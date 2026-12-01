import { createHash, createHmac } from "node:crypto";
import type { SendUnavailable } from "@purss/domain";
import type { App } from "../app.ts";
import { getInstallation, setInstallation } from "../auth/accounts.ts";
import { nowIso } from "../http.ts";
import { ensureSecret, readSecret, seal, unseal } from "../secrets.ts";

/*
 * The key behind Send (secrets/send-key) and what depends on it: an address is remembered as an HMAC of it (so opt-outs, blocks
 * and limits never hold the address itself), and the opt-out and report links are sealed under it, tied to one address and one
 * purpose. A key that goes missing or changes would silently forget every opt-out, so Send fails closed: the key's fingerprint is
 * kept in the database, and a key that is gone or different, or a restore, puts a hold on Send until an administrator clears
 * it. A newer opt-out than the backup being restored is lost with the restore; the hold is the place that says so.
 */

const KEY = "send-key";
const FINGERPRINT = "send_key_fingerprint";
const HOLD = "send_hold";

export type SendHold = { reason: "restore" | "key_missing" | "key_changed"; since: string };

const keys = new WeakMap<App, string>();
const fingerprintOf = (key: string) => createHash("sha256").update(`fingerprint:${key}`).digest("hex").slice(0, 32);

export function sendHold(app: App): SendHold | null {
  const v = getInstallation(app, HOLD);
  if (!v) return null;
  try { return JSON.parse(v) as SendHold; } catch { return { reason: "key_changed", since: nowIso() }; }
}

/** Put Send on hold; a hold already there keeps its first reason and time. */
export function setSendHold(app: App, reason: SendHold["reason"]): void {
  if (!getInstallation(app, HOLD)) setInstallation(app, HOLD, JSON.stringify({ reason, since: nowIso() } satisfies SendHold));
}

/**
 * At startup, after the mail queue's key. Reads the key and compares its fingerprint with the one the database remembers. A key
 * that is missing while a fingerprint or an opt-out exists is never made again (a new one would forget every opt-out): that is a
 * hold. Without any history a first key is made.
 */
export function prepareSend(app: App): void {
  if (!app.config.send.enabled || !app.config.mail) return;
  const stored = getInstallation(app, FINGERPRINT);
  const file = readSecret(app.config.secretsDir, KEY);
  if (file) {
    const fp = fingerprintOf(file);
    if (!stored) setInstallation(app, FINGERPRINT, fp);
    else if (stored !== fp) setSendHold(app, "key_changed");
    return;
  }
  if (stored || app.db.get("SELECT 1 FROM mail_optouts LIMIT 1")) {
    setSendHold(app, "key_missing");
    return;
  }
  setInstallation(app, FINGERPRINT, fingerprintOf(ensureSecret(app.config.secretsDir, KEY)));
}

/** What clearing a hold dropped: the messages waiting (and sends not yet handed on), and the opt-outs and blocks by address that could no longer match. */
export type HoldCleared = { messages: number; suppressions: number };

/**
 * An administrator clears the hold. The key that is there (or a new one, when none is) becomes the one remembered. When it is not the key the
 * opt-outs and the waiting messages were made under (a changed key, a missing one made again), the opt-outs and blocks by address could never
 * match it and the waiting messages carry links sealed under the old key: all of that is dropped, and the answer counts it. With the original key back
 * nothing is dropped, unless the hold came from a restore, which drops what was waiting. Returns null when there was no hold.
 */
export function clearSendHold(app: App): HoldCleared | null {
  const hold = sendHold(app);
  if (!hold) return null;
  const out = app.db.tx((): HoldCleared => {
    const file = readSecret(app.config.secretsDir, KEY);
    const stored = getInstallation(app, FINGERPRINT);
    const original = !!file && !!stored && stored === fingerprintOf(file);
    const messages = hold.reason === "restore" || !original
      ? app.db.run("DELETE FROM send_queue").changes + app.db.run("UPDATE sends SET state = 'dropped', sealed_message = NULL, decided_at = ? WHERE state = 'pending'", new Date().toISOString()).changes
      : 0;
    const suppressions = original ? 0 : app.db.run("DELETE FROM mail_optouts").changes + app.db.run("DELETE FROM send_blocks WHERE recipient_key IS NOT NULL").changes;
    setInstallation(app, FINGERPRINT, fingerprintOf(file ?? ensureSecret(app.config.secretsDir, KEY)));
    app.db.run("DELETE FROM installation WHERE key = ?", HOLD);
    return { messages, suppressions };
  });
  keys.delete(app);
  return out;
}

function key(app: App): string {
  let k = keys.get(app);
  if (!k) {
    k = readSecret(app.config.secretsDir, KEY) ?? "";
    if (!k) throw new Error("Send's key is missing.");
    keys.set(app, k);
  }
  return k;
}

/** Why Send can't be used at all right now (not about any person), or null. */
export function sendOff(app: App): Extract<SendUnavailable, "off" | "no_mail" | "hold"> | null {
  if (!app.config.send.enabled) return "off";
  if (!app.config.mail) return "no_mail";
  if (sendHold(app)) return "hold";
  return null;
}

/** An address as an HMAC: what limits, opt-outs and blocks keep instead of it. */
export function recipientKey(app: App, address: string): string {
  return createHmac("sha256", key(app)).update(`recipient:${address.trim().toLowerCase()}`).digest("hex");
}

/**
 * What a send request looks like to the same request sent again: an HMAC of its normalised parts under the Send key, domain-separated from the
 * address keys, so the stored value says nothing about the address to anyone without the key. Null when there is no key to make it with.
 */
export function requestFingerprint(app: App, parts: readonly string[]): string | null {
  let k: string;
  try { k = key(app); } catch { return null; }
  return createHmac("sha256", k).update(`send-request-v1\n${JSON.stringify(parts)}`).digest("hex");
}

export type ScopedPurpose = "optout" | "report";
export type Scoped = { purpose: ScopedPurpose; recipientKey: string; sendId: string };

/** A link's token for one address and one purpose: opaque, and unreadable and unchangeable without the key. */
export function scopedToken(app: App, purpose: ScopedPurpose, recipient: string, sendId: string): string {
  return seal(`token:${key(app)}`, JSON.stringify([purpose, recipient, sendId]));
}

/** What a scoped token says, or null when it isn't one of this installation's, or is for another purpose. */
export function readScopedToken(app: App, token: string, purpose: ScopedPurpose): Scoped | null {
  if (token.length > 600 || !/^[A-Za-z0-9_.-]+$/.test(token)) return null;
  let k: string;
  try { k = key(app); } catch { return null; }
  const text = unseal(`token:${k}`, token);
  if (!text) return null;
  try {
    const [p, r, s] = JSON.parse(text) as unknown[];
    return p === purpose && typeof r === "string" && typeof s === "string" ? { purpose, recipientKey: r, sendId: s } : null;
  } catch { return null; }
}

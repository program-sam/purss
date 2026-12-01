import type { IncomingMessage, ServerResponse } from "node:http";
import { REPORT_REASONS, REPORT_REASON_LABELS } from "@purss/domain";
import type { App } from "../app.ts";
import { HttpError, SIGNED_OUT_PACE, addressSender, clientAddress, rateLimit, readBody } from "../http.ts";
import { pageShell } from "../services/public-pages.ts";
import { optOut, optOutTarget, reportFromEmail } from "../services/send-public.ts";
import { escapeHtml } from "../services/text-safety.ts";
import { server } from "@purss/translations/server";

/*
 * The pages an email's opt-out and report links open: /send/optout/<token> and /send/report/<token>. They are served before a
 * session is looked up and read no cookie, so a signed-in browser and a mail program's one-click POST (List-Unsubscribe-Post) are
 * treated alike, and they sit outside /api, where the same-origin and CSRF checks belong to a browser's session. What protects them is
 * the token: sealed, for one address and one purpose, and useless without the key. They take only a small form, never redirect, and
 * answer the same for a token that was good and one that wasn't.
 */

const CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const MAX_FORM = 4096;

function page(res: ServerResponse, status: number, title: string, body: string): void {
  const html = pageShell({ title, indexable: false, body });
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow", "content-security-policy": CSP, "content-length": Buffer.byteLength(html),
  });
  res.end(html);
}

/**
 * The fields of a bounded HTML form: urlencoded (a browser's form, a mail program's one-click POST) or multipart. Any other kind of body (JSON,
 * plain text, a JSON string) has no fields, so a request that isn't a form can't ask for anything.
 */
function formFields(contentType: string, body: unknown): URLSearchParams {
  const kind = contentType.split(";")[0]!.trim().toLowerCase();
  if (typeof body !== "string") return new URLSearchParams();
  if (kind === "application/x-www-form-urlencoded") return new URLSearchParams(body);
  const out = new URLSearchParams();
  const boundary = kind === "multipart/form-data" ? /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType) : null;
  if (!boundary) return out;
  const line = `--${boundary[1] ?? boundary[2]}`;
  const text = `\r\n${body}`;
  const end = text.indexOf(`\r\n${line}--`);
  if (end < 0) return out; // cut short: not a form
  for (const part of text.slice(0, end).split(`\r\n${line}\r\n`).slice(1)) {
    const at = part.indexOf("\r\n\r\n");
    const name = at < 0 ? null : /^Content-Disposition:\s*form-data;\s*name="([^"]*)"\s*$/im.exec(part.slice(0, at));
    if (name) out.append(name[1]!, part.slice(at + 4));
  }
  return out;
}

const PATH = /^\/send\/(optout|report)\/([A-Za-z0-9_.-]{1,600})$/;

/** Handle a request for one of these pages; false when the path isn't one of them. */
export async function handleSendPage(app: App, raw: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
  const m = PATH.exec(pathname);
  if (!m) return false;
  const [, which, token] = m as unknown as [string, "optout" | "report", string];
  const method = raw.method ?? "GET";
  if (method !== "GET" && method !== "HEAD" && method !== "POST") throw new HttpError(405, "method", server.api.httpServer.notSupportedHere);
  rateLimit(`send-page:${clientAddress(raw, app.config.trustProxy)}`, 60, 10 * 60_000);
  const action = `/send/${which}/${token}`;
  if (method === "POST") {
    const body = await readBody(raw, MAX_FORM, SIGNED_OUT_PACE, addressSender(clientAddress(raw, app.config.trustProxy)));
    const form = formFields(String(raw.headers["content-type"] ?? ""), body);
    // Only a request that says what it wants does anything: scope=all, scope=sender, or the mail program's one-click form. A token that is not
    // good (another key, another purpose, made up) records nothing either, and every answer is the same.
    if (which === "optout") {
      const scope = form.get("scope");
      optOut(app, token, scope === "sender" ? "sender" : scope === "all" || form.get("List-Unsubscribe") === "One-Click" ? "all" : null);
    } else {
      const reason = form.get("reason") ?? "";
      if ((REPORT_REASONS as readonly string[]).includes(reason)) reportFromEmail(app, token, reason, form.get("details") ?? "");
    }
    if (which === "optout") page(res, 200, server.send.pages.optOutDoneTitle, server.send.pages.optOutDoneBody);
    else page(res, 200, server.send.pages.reportDoneTitle, server.send.pages.reportDoneBody);
    return true;
  }
  if (which === "optout") {
    const target = optOutTarget(app, token);
    const sender = target?.senderName ? server.send.pages.optOutSender(escapeHtml(target.senderName)) : "";
    page(res, 200, server.send.pages.optOutTitle, server.send.pages.optOutBody(escapeHtml(action), sender));
  } else {
    const reasons = REPORT_REASONS.map((r) => `<label class="opt"><input type="radio" name="reason" value="${r}" required> ${escapeHtml(REPORT_REASON_LABELS[r])}</label>`).join("\n");
    page(res, 200, server.send.pages.reportTitle, server.send.pages.reportBody(escapeHtml(action), reasons));
  }
  return true;
}

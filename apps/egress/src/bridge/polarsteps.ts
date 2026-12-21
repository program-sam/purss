import { POLARSTEPS_API_VERSION, polarstepsProfileToRss, polarstepsProfileUrl, safeFetch } from "@purss/connectors";
import type { FetchFn } from "@purss/connectors";
import { retryAfterMs } from "./crossref.ts";
import type { BridgeBackend } from "./router.ts";

/*
 * Polarsteps as a bridge backend: one request per traveller, for the public profile polarsteps.com's own web app reads
 * (the same answer anyone sees without an account), turned into RSS for the router. Requests go one at a time, a second
 * apart, and after a "too many" (429) or "unavailable" (503) nothing is asked for any traveller until the wait Polarsteps
 * names is over; the router meanwhile serves each traveller's last good answer, or its usual failure.
 *
 * The address is made here from a constant origin and the traveller's name (checked against the service's key pattern
 * before it gets here); safeFetch's address rules apply, and no redirect is followed.
 */

export type PolarstepsLimits = {
  /** Time between the start of one request and the next. */
  spacingMs: number;
  /** The shortest wait after a 429 or 503, whatever Retry-After says. */
  minCooldownMs: number;
  /** The longest: a Retry-After further off than this is taken as a mistake. */
  maxCooldownMs: number;
  timeoutMs: number;
  /** A traveller with years of trips is about 1.3 MB. */
  maxBytes: number;
};

export const DEFAULT_POLARSTEPS_LIMITS: PolarstepsLimits = {
  spacingMs: 1000,
  minCooldownMs: 5 * 60_000,
  maxCooldownMs: 24 * 60 * 60_000,
  timeoutMs: 30_000,
  maxBytes: 8 * 1024 * 1024,
};

export function polarstepsBackend(opts: { fetch?: FetchFn; now?: () => number; sleep?: (ms: number) => Promise<void>; limits?: Partial<PolarstepsLimits>; testAllowAddress?: (ip: string) => boolean } = {}): BridgeBackend {
  const fetcher = opts.fetch ?? safeFetch;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const limits = { ...DEFAULT_POLARSTEPS_LIMITS, ...opts.limits };
  let chain: Promise<unknown> = Promise.resolve();
  let lastStart = -Infinity;
  let coolUntil = 0;

  const ask = async (key: string): Promise<Awaited<ReturnType<BridgeBackend["fetch"]>>> => {
    if (now() < coolUntil) return { status: 429, body: Buffer.alloc(0) };
    const wait = lastStart + limits.spacingMs - now();
    if (wait > 0) await sleep(wait);
    lastStart = now();
    const r = await fetcher(polarstepsProfileUrl(key), {
      maxRedirects: 0,
      timeoutMs: limits.timeoutMs,
      maxBytes: limits.maxBytes,
      accept: "application/json",
      headers: { "Polarsteps-Api-Version": POLARSTEPS_API_VERSION },
      testAllowAddress: opts.testAllowAddress,
    });
    if (!r.ok) return { failed: r.reason === "timeout" ? "timeout" : r.reason === "toolarge" ? "too_large" : "unreachable" };
    const { status, headers, body } = r.response;
    if (status === 429 || status === 503) {
      coolUntil = now() + Math.min(Math.max(retryAfterMs(headers["retry-after"], now()), limits.minCooldownMs), limits.maxCooldownMs);
      return { status, body: Buffer.alloc(0) };
    }
    if (status !== 200) return { status, body: Buffer.alloc(0) };
    try {
      return { status: 200, body: Buffer.from(polarstepsProfileToRss(JSON.parse(body.toString("utf8")), key)) };
    } catch {
      // Not a traveller's profile: the router logs it as a parse failure, never as an empty feed.
      return { status: 200, body: Buffer.from("not a feed") };
    }
  };

  return {
    name: "polarsteps",
    kind: "polarsteps",
    fetch(_service, key) {
      // One request at a time, in the order asked.
      const run = chain.then(() => ask(key));
      chain = run.catch(() => {});
      return run;
    },
  };
}

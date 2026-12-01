import { makeCover } from "./image.ts";
import type { CoverResult } from "./image.ts";
import { safeFetch } from "./safe-fetch.ts";
import type { SafeFetchOptions } from "./safe-fetch.ts";

export type { CoverResult } from "./image.ts";

/** Covers are often 3000 px PNGs; the biggest seen in the wild are about 14 MB. */
const COVER_MAX_BYTES = 16 * 1024 * 1024;

/** The address can't be read for now (no answer, a server error): worth another try. */
export class CoverUnavailable extends Error {}

/**
 * An episode's own cover, fetched under the same address rules as every other fetch and made into its small copies
 * (image.ts). `fetch` carries the in-process test allowances of safeFetch.
 */
export async function fetchCover(url: string, showArt: Buffer | null, opts: { signal?: AbortSignal; fetch?: SafeFetchOptions } = {}): Promise<CoverResult> {
  const res = await safeFetch(url, { timeoutMs: 30_000, ...opts.fetch, signal: opts.signal, maxBytes: COVER_MAX_BYTES, accept: "image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9,*/*;q=0.1" });
  if (!res.ok) {
    if (res.reason === "timeout" || res.reason === "unreachable" || res.reason === "aborted") throw new CoverUnavailable(res.reason);
    return { found: false, reason: "unusable" };
  }
  if (res.response.status >= 500 || res.response.status === 429) throw new CoverUnavailable(`http ${res.response.status}`);
  if (res.response.status !== 200) return { found: false, reason: "unusable" };
  return makeCover(res.response.body, showArt);
}

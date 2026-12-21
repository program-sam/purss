import { common } from "@purss/translations/common";

const copy = common.bridgeFailure;

/** What failed, in words, from the bridge router's outcome ("timeout", "http_404", …). */
export function bridgeFailureText(outcome: string): string {
  switch (outcome) {
    case "timeout": return copy.timeout;
    case "unreachable": return copy.unreachable;
    case "too_large": return copy.tooLarge;
    case "parse_error": return copy.parseError;
    case "no_ids": return copy.noIds;
    case "no_posts": return copy.noPosts;
  }
  const status = /^http_(\d{3})$/.exec(outcome)?.[1];
  if (!status) return copy.unknown;
  if (status === "404") return copy.notFound;
  if (status === "401" || status === "403") return copy.refused;
  if (status === "429") return copy.limiting;
  if (status.startsWith("5")) return copy.serverError(status);
  return copy.otherError(status);
}

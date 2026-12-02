import { useSyncExternalStore } from "react";
import { heldSentToken, subscribeSentToken } from "./sent-capture.ts";

/**
 * The token of the link the page is showing, read from the one place it is held and nowhere copied: whatever replays an effect (React's Strict Mode
 * mounts, unmounts and mounts again) can't make the page and the holder disagree, and forgetting the token always reaches the page.
 */
export function useHeldSentToken(): string | null {
  return useSyncExternalStore(subscribeSentToken, heldSentToken, () => null);
}

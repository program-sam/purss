import { registerPlugin } from "@capacitor/core";
import type { PluginListenerHandle } from "@capacitor/core";

/**
 * Android's own player, `app.purss.playback.PurssPlayerPlugin`: the sound, the controls of the lock screen, headsets and cars,
 * and keeping the place, with or without the page. Apps built before it don't have it.
 */
export type NativeNow = {
  item: { itemId: string; title: string; sourceTitle: string; imageUrl: string | null; from: "publisher" | "device" } | null;
  position?: number;
  duration?: number | null;
  playing?: boolean;
  buffering?: boolean;
  ended?: boolean;
  failed?: boolean;
  rate?: number;
  sleepAt?: number | null;
};

export type NativePosition = { accountId: string; itemId: string; positionSeconds: number; durationSeconds: number | null; recordedAt: string };

export interface PurssPlayerPlugin {
  /** `known`: the item had a position, so starting there is not a new one. `queue`: what plays after it. Answers once it is the one loaded. */
  load(o: { itemId: string; title: string; sourceTitle: string; imageUrl: string | null; url: string; startAt: number; known: boolean; duration: number | null; rate: number; autoplay: boolean; workflow: string; workflowRevision: number; queue: readonly string[] }): Promise<NativeNow>;
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(o: { seconds: number }): Promise<void>;
  setRate(o: { rate: number }): Promise<void>;
  setSleep(o: { at: number | null }): Promise<void>;
  workflowChosen(o: { itemId: string }): Promise<void>;
  close(): Promise<void>;
  /** What plays now, whoever started it, and the positions (of any account) the PURSS doesn't have yet. */
  now(): Promise<NativeNow & { waiting: NativePosition[] }>;
  addListener(event: "state", listener: (now: NativeNow) => void): Promise<PluginListenerHandle>;
  /** A position recorded, and one the PURSS has taken. */
  addListener(event: "position" | "sent", listener: (p: NativePosition) => void): Promise<PluginListenerHandle>;
}

export const PurssPlayer = registerPlugin<PurssPlayerPlugin>("PurssPlayer");

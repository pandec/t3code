import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";

import type { SnoozePreset } from "./components/Sidebar.snooze";

type SettleAndAdvance = (threadRef: ScopedThreadRef) => void;

let registeredSettleAndAdvance: SettleAndAdvance | null = null;

export function registerSettleAndAdvance(handler: SettleAndAdvance): () => void {
  registeredSettleAndAdvance = handler;
  return () => {
    if (registeredSettleAndAdvance === handler) registeredSettleAndAdvance = null;
  };
}

/** False means no sidebar is mounted; settle in place. */
export function settleAndAdvance(threadRef: ScopedThreadRef): boolean {
  if (!registeredSettleAndAdvance) return false;
  registeredSettleAndAdvance(threadRef);
  return true;
}

type SnoozeChoice = Pick<SnoozePreset, "snoozedUntil" | "untilDone">;
/** Fork: Park is a snooze that no time ends. */
export const PARK_CHOICE = { snoozedUntil: INDEFINITE_SNOOZE_UNTIL } as const;

type SnoozeAndAdvance = (threadRef: ScopedThreadRef, choice: SnoozeChoice) => void;

let registeredSnoozeAndAdvance: SnoozeAndAdvance | null = null;

export function registerSnoozeAndAdvance(handler: SnoozeAndAdvance): () => void {
  registeredSnoozeAndAdvance = handler;
  return () => {
    if (registeredSnoozeAndAdvance === handler) registeredSnoozeAndAdvance = null;
  };
}

/** False means no sidebar is mounted; snooze in place. */
export function snoozeAndAdvance(threadRef: ScopedThreadRef, choice: SnoozeChoice): boolean {
  if (!registeredSnoozeAndAdvance) return false;
  registeredSnoozeAndAdvance(threadRef, choice);
  return true;
}

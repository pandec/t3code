/** This window's visits, most recent first. Archive and snooze use only the last pair. */
import { scopedThreadKey } from "@t3tools/client-runtime/environment";

import type { ThreadRouteTarget } from "./threadRoutes";

export function threadVisitKey(target: ThreadRouteTarget): string {
  // A scoped server key cannot begin with a colon.
  return target.kind === "server" ? scopedThreadKey(target.threadRef) : `:${target.draftId}`;
}

/**
 * Maps a remembered entry onto what it can open now: a sent draft becomes
 * its server thread, and a discarded draft or an unavailable thread is null.
 */
export type ThreadVisitResolver = (target: ThreadRouteTarget) => ThreadRouteTarget | null;

export interface ThreadVisitHistory {
  read(): readonly ThreadRouteTarget[];
  record(target: ThreadRouteTarget | null, resolve?: ThreadVisitResolver): void;
  /** Most recent openable entry other than the focused one. */
  resolveTarget(
    focused: ThreadRouteTarget | null,
    resolve?: ThreadVisitResolver,
  ): ThreadRouteTarget | null;
}

export function createThreadVisitHistory(): ThreadVisitHistory {
  let visits: readonly ThreadRouteTarget[] = [];
  return {
    read: () => visits,
    record(target, resolve = (entry) => entry) {
      if (target === null) return;
      const key = threadVisitKey(target);
      const current = visits[0];
      if (current && threadVisitKey(current) === key) return;
      // A sent draft and its server route are the same visit.
      const promoted = current?.kind === "draft" ? resolve(current) : null;
      const prior = promoted && threadVisitKey(promoted) === key ? visits.slice(1) : visits;
      visits = [target, ...prior.filter((entry) => threadVisitKey(entry) !== key)];
    },
    resolveTarget(focused, resolve = (entry) => entry) {
      const focusedKey = focused === null ? null : threadVisitKey(focused);
      for (const candidate of visits.slice(0, 2)) {
        const target = resolve(candidate);
        if (target !== null && threadVisitKey(target) !== focusedKey) {
          return target;
        }
      }
      return null;
    },
  };
}

export const threadVisitHistory = createThreadVisitHistory();

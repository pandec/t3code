import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  matchesActiveWorkFilter,
  nextActiveWorkThreadKeys,
  type ThreadWorkFilter,
} from "@t3tools/client-runtime/state/thread-active-work";
import { useEffect, useMemo } from "react";

import { saveMobilePreferences } from "../../state/preferences";
import { liveShellEnvironmentIdsAtom } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { useActiveWorkFilter, useMobilePreferences } from "../../state/use-mobile-preferences";
import { resolveThreadListV2Status, threadHasUnseenCompletion } from "./threadListV2";

const NO_RETAINED_KEYS: readonly string[] = [];

/** Fork: a work filter's row predicate, or null while both filters are off. */
export function useActiveWorkThreadFilter(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly now: string;
  readonly openThreadKey: string | null;
  /** False while the threads are a held snapshot, which must not overwrite live membership. */
  readonly persists: boolean;
}): ((thread: EnvironmentThreadShell) => boolean) | null {
  const { threads, now, openThreadKey } = input;
  const { filter, includeDone } = useActiveWorkFilter();
  const { preferences, hydrated } = useMobilePreferences();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const liveEnvironmentIds = useAtomValue(liveShellEnvironmentIdsAtom);
  // Each filter keeps its own membership, so switching between them starts the new one fresh.
  const nextKeys = (previous: readonly string[] | undefined, own: ThreadWorkFilter) =>
    nextActiveWorkThreadKeys(
      previous ?? NO_RETAINED_KEYS,
      filter === own ? own : null,
      threads,
      now,
      liveEnvironmentIds,
      resolveThreadListV2Status,
    );
  const storedActive = preferences.activeWorkThreadKeys ?? NO_RETAINED_KEYS;
  const storedRunning = preferences.runningThreadKeys ?? NO_RETAINED_KEYS;
  const nextActive = nextKeys(storedActive, "active");
  const nextRunning = nextKeys(storedRunning, "running");
  const changed = nextActive !== storedActive || nextRunning !== storedRunning;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Persist filter membership across launches, like the web sidebar.
  useEffect(() => {
    if (!input.persists || !hydrated || !changed) return;
    void savePreferences({
      transform: (current) => ({
        activeWorkThreadKeys: nextKeys(current.activeWorkThreadKeys, "active"),
        runningThreadKeys: nextKeys(current.runningThreadKeys, "running"),
      }),
    });
  }, [changed, hydrated, input.persists, nextKeys, savePreferences]);
  const next = filter === "running" ? nextRunning : nextActive;
  // The thread list memoizes its layout on this predicate, so keep it stable between renders.
  return useMemo(() => {
    if (filter === null) return null;
    const retainedKeys = new Set(next);
    return (thread: EnvironmentThreadShell) =>
      matchesActiveWorkFilter(thread, {
        filter,
        retainedKeys,
        openThreadKey,
        now,
        status: resolveThreadListV2Status,
        includesDone: includeDone ? threadHasUnseenCompletion : undefined,
      });
  }, [filter, next, openThreadKey, now, includeDone]);
}

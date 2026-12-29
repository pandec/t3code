import { useEffect, useState } from "react";
import * as Schema from "effect/Schema";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  matchesActiveWorkFilter,
  nextActiveWorkThreadKeys as nextSharedActiveWorkThreadKeys,
  type ThreadWorkFilter,
} from "@t3tools/client-runtime/state/thread-active-work";
import { useLocalStorage } from "../../hooks/useLocalStorage";

import type { SidebarThreadSummary } from "../../types";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import { resolveSidebarThreadStatus, resolveThreadLastVisitedAt } from "../Sidebar.logic";

export function nextActiveWorkThreadKeys(
  previous: readonly string[],
  filter: ThreadWorkFilter | null,
  threads: readonly SidebarThreadSummary[],
  now: string,
  liveEnvironmentIds: ReadonlySet<EnvironmentId>,
): readonly string[] {
  return nextSharedActiveWorkThreadKeys(
    previous,
    filter,
    threads,
    now,
    liveEnvironmentIds,
    resolveSidebarThreadStatus,
  );
}

export function matchesSidebarActiveWorkFilter(
  thread: SidebarThreadSummary,
  options: {
    readonly filter: ThreadWorkFilter;
    readonly retainedKeys: ReadonlySet<string>;
    readonly includeDone: boolean;
    readonly routeThreadKey: string | null;
    readonly now: string;
    readonly localLastVisitedAt?: string | undefined;
  },
): boolean {
  return matchesActiveWorkFilter(thread, {
    filter: options.filter,
    retainedKeys: options.retainedKeys,
    openThreadKey: options.routeThreadKey,
    now: options.now,
    status: resolveSidebarThreadStatus,
    includesDone: options.includeDone
      ? (candidate) =>
          hasUnseenCompletion({
            ...candidate,
            lastVisitedAt: resolveThreadLastVisitedAt(
              candidate.lastVisitedAt,
              options.localLastVisitedAt,
            ),
          })
      : undefined,
  });
}

const RETAINED_KEYS_SCHEMA = Schema.Array(Schema.String);
const NO_RETAINED_KEYS: readonly string[] = [];

function useRetainedThreadKeys(
  storageKey: string,
  filter: ThreadWorkFilter | null,
  threads: readonly SidebarThreadSummary[],
  now: string,
  liveEnvironmentIds: ReadonlySet<EnvironmentId>,
): readonly string[] {
  const [stored, setStored] = useLocalStorage(storageKey, NO_RETAINED_KEYS, RETAINED_KEYS_SCHEMA);
  const next = nextActiveWorkThreadKeys(stored, filter, threads, now, liveEnvironmentIds);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Persist filter membership across sidebar remounts and reloads.
  useEffect(() => {
    if (next !== stored) {
      setStored((previous) =>
        nextActiveWorkThreadKeys(previous, filter, threads, now, liveEnvironmentIds),
      );
    }
  }, [filter, liveEnvironmentIds, next, now, setStored, stored, threads]);
  return next;
}

/** Each filter keeps its own membership, so switching between them starts the new one fresh. */
export function useActiveWorkThreadKeys(
  filter: ThreadWorkFilter | null,
  threads: readonly SidebarThreadSummary[],
  now: string,
  liveEnvironmentIds: ReadonlySet<EnvironmentId>,
): ReadonlySet<string> {
  const active = useRetainedThreadKeys(
    "t3code:sidebar:active-work-thread-keys",
    filter === "active" ? filter : null,
    threads,
    now,
    liveEnvironmentIds,
  );
  const running = useRetainedThreadKeys(
    "t3code:sidebar:running-thread-keys",
    filter === "running" ? filter : null,
    threads,
    now,
    liveEnvironmentIds,
  );
  return new Set(filter === "running" ? running : active);
}

const ACTIVE_WORK_FILTER_KEY = "t3code:sidebar-v2:active-work-filter";
const RUNNING_FILTER_KEY = "t3code:sidebar-v2:running-filter";

/** Fork: the bolt and flame filters, remembered per device. */
export function useSidebarWorkFilter() {
  const [activeWorkFilterStored, setActiveWorkFilter] = useLocalStorage(
    ACTIVE_WORK_FILTER_KEY,
    false,
    Schema.Boolean,
  );
  // Fork: the flame and bolt filters exclude each other.
  const [runningFilter, setRunningFilter] = useLocalStorage(
    RUNNING_FILTER_KEY,
    false,
    Schema.Boolean,
  );
  const workFilter: ThreadWorkFilter | null = runningFilter
    ? "running"
    : activeWorkFilterStored
      ? "active"
      : null;
  const toggleWorkFilter = (filter: ThreadWorkFilter) => {
    const enable = workFilter !== filter;
    setActiveWorkFilter(enable && filter === "active");
    setRunningFilter(enable && filter === "running");
  };
  const clearWorkFilter = () => {
    setActiveWorkFilter(false);
    setRunningFilter(false);
  };
  return { workFilter, toggleWorkFilter, clearWorkFilter };
}

export type SidebarShelfKey = "pinned" | "active" | "working" | "snoozed" | "parked" | "settled";

interface ActiveWorkFoldState {
  readonly filter: ThreadWorkFilter | null;
  readonly shelves: ReadonlySet<SidebarShelfKey>;
  readonly groups: ReadonlySet<string>;
}

function toggled<T>(set: ReadonlySet<T>, key: T): ReadonlySet<T> {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
}

function without<T>(set: ReadonlySet<T>, key: T): ReadonlySet<T> {
  if (!set.has(key)) return set;
  const next = new Set(set);
  next.delete(key);
  return next;
}

const NO_FOLDS = new Set<never>();

/** Fork: while a work filter is on, every section opens and folds live in
    memory only, so turning the filter off restores the remembered folds. Switching
    filters starts with every section open again. */
export function useActiveWorkFolds(filter: ThreadWorkFilter | null) {
  const [state, setState] = useState<ActiveWorkFoldState>({
    filter,
    shelves: NO_FOLDS,
    groups: NO_FOLDS,
  });
  const current = state.filter === filter ? state : { filter, shelves: NO_FOLDS, groups: NO_FOLDS };
  if (current !== state) setState(current);
  return {
    folds: current,
    toggleShelf: (key: SidebarShelfKey) =>
      setState((value) => ({ ...value, shelves: toggled(value.shelves, key) })),
    expandShelf: (key: SidebarShelfKey) =>
      setState((value) => ({ ...value, shelves: without(value.shelves, key) })),
    toggleGroup: (id: string) =>
      setState((value) => ({ ...value, groups: toggled(value.groups, id) })),
    expandGroup: (id: string) =>
      setState((value) => ({ ...value, groups: without(value.groups, id) })),
  };
}

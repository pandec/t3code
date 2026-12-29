import { createFoldedAttentionTracker } from "@t3tools/client-runtime/state/thread-inbox";

import type { Preferences } from "../persistence/mobile-preferences";

/**
 * The thread list's collapsible shelves, in the order they render. `working`
 * only renders while the Working section beta is enabled.
 */
export type ThreadShelfId =
  | "pinned"
  | "active"
  | "working"
  | "snoozed"
  | "parked"
  | "settled"
  | "archived";

const SHELF_PREFERENCE_KEYS = {
  pinned: "sidebarPinnedShelfExpanded",
  active: "sidebarActiveShelfExpanded",
  // Upstream's key, as on web: the Working shelf has no fork predecessor.
  working: "threadListWorkingShelfExpanded",
  snoozed: "sidebarSnoozedShelfExpanded",
  parked: "sidebarParkedShelfExpanded",
  settled: "sidebarSettledShelfExpanded",
  archived: "sidebarArchivedShelfExpanded",
} as const satisfies Record<ThreadShelfId, keyof Preferences>;

/**
 * Fold state for one shelf. Pinned, active, and settled start expanded;
 * working, snoozed, parked, and archived start folded. A stored choice overrides these defaults, including
 * while preferences are still loading: `preferences` is empty until they
 * arrive, so an untouched shelf never latches the pre-hydration default.
 */
export function resolveThreadShelfExpanded(input: {
  readonly shelf: ThreadShelfId;
  readonly preferences: Preferences;
}): boolean {
  const stored = input.preferences[SHELF_PREFERENCE_KEYS[input.shelf]];
  if (typeof stored === "boolean") return stored;
  switch (input.shelf) {
    case "pinned":
    case "active":
    case "settled":
      return true;
    default:
      return false;
  }
}

/** Fork: folds reveal threads that started needing the user since their last toggle. */
export const threadListFoldedAttention = createFoldedAttentionTracker();

/** The fold key of a custom group, or of Active for null, matching `ThreadShelfId`. */
export function threadGroupFold(groupId: string | null): string {
  return groupId === null ? "active" : `group:${groupId}`;
}

/** The fold key of a custom group inside Parked, apart from the same group in the main list. */
export function parkedGroupFold(groupId: string): string {
  return `parked:${groupId}`;
}

/** The preference patch a shelf toggle writes. */
export function threadShelfExpandedPatch(
  shelf: ThreadShelfId,
  expanded: boolean,
): Partial<Preferences> {
  return { [SHELF_PREFERENCE_KEYS[shelf]]: expanded };
}

/**
 * Folds or unfolds one custom thread group against the latest stored list.
 * Pass it as a preferences `transform`: building the list from the rendered
 * value lets a quick second tap overwrite the first, reopening that group.
 */
export function toggleCollapsedThreadGroup(
  preferences: Preferences,
  groupId: string,
): Partial<Preferences> {
  const collapsed = preferences.collapsedThreadGroups ?? [];
  return {
    collapsedThreadGroups: collapsed.includes(groupId)
      ? collapsed.filter((id) => id !== groupId)
      : [...collapsed, groupId],
  };
}

/** Opens or folds one group inside Parked; see `toggleCollapsedThreadGroup`. */
export function toggleParkedThreadGroup(
  preferences: Preferences,
  groupId: string,
): Partial<Preferences> {
  const expanded = preferences.expandedParkedThreadGroups ?? [];
  return {
    expandedParkedThreadGroups: expanded.includes(groupId)
      ? expanded.filter((id) => id !== groupId)
      : [...expanded, groupId],
  };
}

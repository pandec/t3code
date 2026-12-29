/**
 * Fork: the sidebar's thread list. Sections, custom groups, foldable shelves, work filters and held
 * drops, in place of upstream's `useSidebarThreads` and `partitionSidebarThreads` in Sidebar.tsx.
 */
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { useThreadGroupCatalog } from "../../hooks/useThreadGroups";
import { customThreadGroupRowsAreOneLine, threadGroupId } from "@t3tools/shared/threadGroups";
import { useAtomValue } from "@effect/atom-react";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { effectiveSnoozed, snoozeWakeSortMs } from "@t3tools/client-runtime/state/thread-settled";
import {
  isThreadParked,
  parkedGroupSections,
  parksThread,
  showsMainGroupHeader,
  sortParkedThreads,
} from "@t3tools/client-runtime/state/thread-parked";
import {
  createFoldedAttentionTracker,
  createInboxReturnTracker,
  isThreadWorking,
} from "@t3tools/client-runtime/state/thread-inbox";
import {
  createMemoizedSettledThreadSorter,
  PROJECT_FOLDER_PREVIEW_COUNT,
  resolveThreadListSection,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
} from "@t3tools/client-runtime/state/thread-list";
import {
  adjacentGroupMembers,
  placePinnedGroups,
} from "@t3tools/client-runtime/state/thread-groups";
import { type EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { type OlderSettledScope } from "@t3tools/client-runtime/state/threads";

import { useState, useSyncExternalStore } from "react";

import { type SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { resolveProjectExpanded, useUiStateStore } from "../../uiStateStore";
import { useClientSettings } from "../../hooks/useSettings";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { readEnvironmentThreadGroupsEnabled } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { pendingSyncThreadKeysAtom } from "../../state/threads";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../../state/olderSettledShelf";
import type { SidebarThreadSummary } from "../../types";
import { forkSidebarDefaultStoredLayout, resolveSidebarRowLayout } from "./sidebarRowLayout";
import type { ThreadWorkFilter } from "@t3tools/client-runtime/state/thread-active-work";
import {
  matchesSidebarActiveWorkFilter,
  useActiveWorkThreadKeys,
  useActiveWorkFolds,
  type SidebarShelfKey,
} from "./sidebarActiveWork";
import {
  applySidebarThreadDrop,
  filterSidebarV2ListedThreads,
  withoutMovedThreadCopies,
  groupSidebarThreadsByProject,
  sidebarFolderExpansionKeys,
  orderItemsByPreferredIds,
  resolveSidebarReorderableThreadKeys,
  shouldReleaseSidebarGroupDrop,
  sortInboxThreadsByReturn,
  sortPinnedThreadsForSidebar,
  sortThreadsForSidebar,
  sortWorkingThreadsBySend,
  useSnoozeWakeClock,
  customGroupActiveSections,
  type SidebarListItem,
  type SidebarSection,
} from "../Sidebar.logic";
import { threadGroupCollapseKey, useSidebarOutlines } from "./SidebarThreadGroup";

// Fork rows and menus need only these capabilities and the active group system.
export const sidebarConfigsAtom = Atom.make(
  (get) =>
    new Map(
      [...get(environmentPresentations.serverConfigsAtom)].map(([id, config]) => {
        const { threadSnoozeUntilDone, threadActiveMark, threadCustomGroups } =
          config.environment.capabilities;
        return [
          id,
          {
            environment: {
              capabilities: {
                threadSnoozeUntilDone,
                threadActiveMark,
                threadCustomGroups: threadCustomGroups === true,
              },
            },
            settings: { threadGroupsEnabled: config.settings.threadGroupsEnabled },
          },
        ] as const;
      }),
    ),
).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("sidebar-configs"));

// Keep the v2 keys so existing shelf preferences survive the v2-to-default rename.
const SETTLED_SHELF_EXPANDED_KEY = "t3code:sidebar-v2:settled-expanded";
const SNOOZED_SHELF_EXPANDED_KEY = "t3code:sidebar-v2:snoozed-expanded";
const PARKED_SHELF_EXPANDED_KEY = "t3code:sidebar:parked-expanded";
/** Groups start folded in Parked, so their open state is what is remembered. */
const EXPANDED_PARKED_GROUPS_KEY = "t3code:sidebar:expanded-parked-groups";
const PINNED_SHELF_EXPANDED_KEY = "t3code:sidebar-v2:pinned-expanded";
// Fork: the built-in Active group has its own header and folds like Pinned.
const ACTIVE_SHELF_EXPANDED_KEY = "t3code:sidebar-v2:active-expanded";
const COLLAPSED_GROUP_IDS_SCHEMA = Schema.Array(Schema.String);
const WORKING_SHELF_EXPANDED_KEY = "t3code:sidebar:working-expanded";
const EMPTY_THREADS: readonly EnvironmentThreadShell[] = [];

const inboxReturns = createInboxReturnTracker();
const sortSettled = createMemoizedSettledThreadSorter<EnvironmentThreadShell>();
export const foldedAttention = createFoldedAttentionTracker();
const customGroupFold = (id: string | null) => (id === null ? "active" : `group:${id}`);
export const threadGroupFold = (section: SidebarSection, id: string) =>
  `thread-group:${threadGroupCollapseKey(section, id)}`;
/** A work filter folds a parked group apart from the same group in the main list. */
const parkedGroupFold = (id: string) => `parked:${id}`;
const projectFolderFold = (group: SidebarProjectSnapshot) => `folder:${group.projectKey}`;

export type SidebarOptimisticDrop = {
  readonly key: string;
  /** Fork: custom group before and after an active drop. */
  readonly sourceCustomGroupId: string | null;
  readonly customGroupId: string | null;
  readonly customGroupSeen: boolean;
  /** Identifies this drop across the customGroupSeen update. */
  readonly token: object;
  readonly sourceSection: SidebarSection;
  readonly section: "pinned" | "active" | "settled";
  readonly occurredAt: string;
  readonly clearsSnooze: boolean;
  readonly order: readonly string[] | null;
  readonly keysAtDrop: ReadonlyMap<string, string | null>;
  readonly assignedKeys: ReadonlyMap<string, string>;
  /** Set when the drop moves the thread to another group (`to`), or out of its group. */
  readonly group?: { readonly from: string | null; readonly to: ThreadGroup | null };
};

interface SidebarThreadPartitionInput {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  /** Tasks linked environments run for a listed thread; they show under it. */
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly serverConfigs: ReadonlySet<EnvironmentId>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly workingShelfEnabled: boolean;
  /** Boring mode: folders list active threads by the user's latest message. */
  readonly sortActiveBySend: boolean;
  /** Fork: retains active or running work for the current filter session. */
  readonly workFilter: ThreadWorkFilter | null;
  readonly activeWorkThreadKeys: ReadonlySet<string>;
  readonly includeDone: boolean;
  readonly threadLastVisitedAtById: Readonly<Record<string, string>>;
  readonly routeRowThreadKey: string | null;
  readonly secondaryRowThreadKey: string | null;
  // Only the work filter needs minute ticks. Snooze and inbox deadlines wake the list directly.
  readonly clockKey: string;
}

/** Same key as upstream's helper in Sidebar.tsx. */
export function threadShellKey(thread: Pick<SidebarThreadSummary, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

// Thread groups list a heading before each group's first listed member. The fork's
// custom-group sections stay in place around them.
export function withThreadGroupOutlines(
  items: readonly SidebarListItem[],
  outlines: ReturnType<typeof useSidebarOutlines>["outlines"],
  keptKeys: ReadonlySet<string>,
): readonly SidebarListItem[] {
  if (outlines.size === 0) return items;
  return items.flatMap((item): SidebarListItem[] => {
    if (item.kind !== "thread") return [item];
    const outline = outlines.get(item.key);
    if (!outline) return [item];
    const group = outline.group.id;
    const first = outline.members[0];
    return [
      ...(first !== undefined && threadShellKey(first) === item.key
        ? [
            {
              kind: "group" as const,
              key: outline.id,
              section: item.section,
              group,
              ...(outline.collapsed ? { collapsed: true as const } : {}),
              ...(item.customGroupId !== undefined ? { customGroupId: item.customGroupId } : {}),
            },
          ]
        : []),
      {
        ...item,
        group,
        // A collapsed group keeps the open threads' rows, so the user can see where they are.
        ...(outline.collapsed && !keptKeys.has(item.key) ? { hidden: true as const } : {}),
      },
    ];
  });
}

const idleWorkClock = { subscribe: () => () => {}, getSnapshot: () => null };
// Fork: the split's secondary thread keeps its row like the routed one.
function routeThreadOnly(
  threads: readonly EnvironmentThreadShell[],
  routeThreadKey: string | null,
  secondaryThreadKey: string | null = null,
): readonly EnvironmentThreadShell[] {
  if (routeThreadKey === null && secondaryThreadKey === null) return EMPTY_THREADS;
  const openThreads = threads.filter((thread) => {
    const key = threadShellKey(thread);
    return key === routeThreadKey || key === secondaryThreadKey;
  });
  return openThreads.length === 0 ? EMPTY_THREADS : openThreads;
}

function partitionSidebarThreads(input: SidebarThreadPartitionInput) {
  const {
    threads,
    scopedProjectKeys,
    delegatedUnderParent,
    serverConfigs,
    optimisticDrop,
    workingShelfEnabled,
    sortActiveBySend,
    workFilter,
    activeWorkThreadKeys,
    includeDone,
    threadLastVisitedAtById,
    routeRowThreadKey,
    secondaryRowThreadKey,
  } = input;
  const preciseNow = new Date().toISOString();
  const admitted: EnvironmentThreadShell[] = [];
  for (const thread of filterSidebarV2ListedThreads(
    threads,
    scopedProjectKeys,
    delegatedUnderParent,
  )) {
    if (
      workFilter !== null &&
      !matchesSidebarActiveWorkFilter(thread, {
        filter: workFilter,
        retainedKeys: activeWorkThreadKeys,
        includeDone,
        routeThreadKey:
          threadShellKey(thread) === secondaryRowThreadKey
            ? secondaryRowThreadKey
            : routeRowThreadKey,
        now: preciseNow,
        localLastVisitedAt: threadLastVisitedAtById[threadShellKey(thread)],
      })
    ) {
      continue;
    }
    admitted.push(thread);
  }
  // After the fork's filters, which can hide the thread a moved copy continues as.
  const visible = withoutMovedThreadCopies(admitted);
  const inboxObservation = inboxReturns.observe(workingShelfEnabled ? threads : null);
  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  // A thread group stays in place while its members work, so its threads never wait in Working.
  const inbox = (thread: EnvironmentThreadShell, manuallyMoved = false) =>
    workingShelfEnabled &&
    !thread.group &&
    (manuallyMoved ? isThreadWorking(thread) : inboxObservation.isWorking(thread))
      ? working
      : active;
  const snoozed: EnvironmentThreadShell[] = [];
  const parked: EnvironmentThreadShell[] = [];
  const settled: EnvironmentThreadShell[] = [];
  const draggableThreadKeys = resolveSidebarReorderableThreadKeys({
    threads: visible,
    serverConfigs,
    connectedEnvironmentIds: input.connectedEnvironmentIds,
  });
  for (const thread of visible) {
    const threadKey = threadShellKey(thread);
    const heldPinKey =
      optimisticDrop !== null &&
      optimisticDrop.key !== threadKey &&
      optimisticDrop.section === "pinned" &&
      thread.pinnedAt == null
        ? optimisticDrop.assignedKeys.get(threadKey)
        : undefined;
    if (heldPinKey !== undefined) {
      // A drop can pin a member of the thread's group. Hold it in Pinned until that lands.
      pinned.push({ ...thread, pinnedAt: optimisticDrop!.occurredAt, pinOrderKey: heldPinKey });
    } else if (optimisticDrop?.key === threadKey) {
      const dropped = applySidebarThreadDrop(
        thread,
        optimisticDrop.section,
        optimisticDrop.occurredAt,
        optimisticDrop.assignedKeys.get(threadKey),
      );
      const grouped = optimisticDrop.group
        ? { ...dropped, group: optimisticDrop.group.to }
        : dropped;
      const projected =
        optimisticDrop.section === "active"
          ? { ...grouped, customGroupId: optimisticDrop.customGroupId }
          : grouped;
      (optimisticDrop.section === "pinned"
        ? pinned
        : optimisticDrop.section === "settled"
          ? settled
          : inbox(projected, true)
      ).push(
        optimisticDrop.clearsSnooze
          ? projected
          : {
              ...projected,
              snoozedAt: thread.snoozedAt,
              snoozedUntil: thread.snoozedUntil,
              snoozedUntilRunId: thread.snoozedUntilRunId ?? null,
            },
      );
    } else {
      const section = resolveThreadListSection({
        snoozed: effectiveSnoozed(thread, { now: preciseNow }),
        parked: parksThread(thread),
        settled: thread.settledOverride === "settled",
        pinned: thread.pinnedAt != null,
      });
      (section === "snoozed"
        ? snoozed
        : section === "parked"
          ? parked
          : section === "settled"
            ? settled
            : section === "pinned"
              ? pinned
              : inbox(thread)
      ).push(thread);
    }
  }
  placePinnedGroups(pinned, active);
  // Availability gates dragging only; sorting must stay consistent across clients.
  const sortedPinned = adjacentGroupMembers(sortPinnedThreadsForSidebar(pinned));
  const sortedActive = adjacentGroupMembers(
    sortActiveBySend
      ? sortWorkingThreadsBySend(active)
      : workingShelfEnabled
        ? sortInboxThreadsByReturn(active, inboxObservation.returnedAt, visible)
        : sortThreadsForSidebar(active, undefined, visible),
    true,
  );
  return {
    pinnedThreads:
      optimisticDrop?.section !== "pinned" || optimisticDrop.order === null
        ? sortedPinned
        : orderItemsByPreferredIds({
            items: sortedPinned,
            preferredIds: optimisticDrop.order,
            getId: threadShellKey,
          }),
    draggableThreadKeys,
    activeThreads:
      optimisticDrop?.section !== "active" || optimisticDrop.order === null
        ? sortedActive
        : orderItemsByPreferredIds({
            items: sortedActive,
            preferredIds: optimisticDrop.order,
            getId: threadShellKey,
          }),
    workingThreads: adjacentGroupMembers(sortWorkingThreadsBySend(working), true),
    snoozedThreads: adjacentGroupMembers(
      snoozed.toSorted((left, right) => snoozeWakeSortMs(left) - snoozeWakeSortMs(right)),
      true,
    ),
    parkedThreads: sortParkedThreads(parked),
    settledThreads: sortSettled(settled),
    visibleThreads: visible,
    snoozeNow: preciseNow,
    inboxReturnAt: inboxObservation.returnedAt,
  };
}

// What the canonical shells say about a held drop: still in flight, landed
// (release it), or (fork) its destination group was observed.
export function resolveOptimisticDropHold(input: {
  readonly optimisticDrop: SidebarOptimisticDrop;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly pinnedKeys: readonly string[];
  readonly activeKeys: readonly string[];
  readonly groups: Parameters<typeof threadGroupId>[1];
  readonly now: string;
}): "hold" | "release" | "group-seen" {
  const { optimisticDrop, threads, pinnedKeys, activeKeys, groups, now } = input;
  const canonicalByKey = new Map(threads.map((thread) => [threadShellKey(thread), thread]));
  const thread = canonicalByKey.get(optimisticDrop.key);
  if (thread === undefined || thread.archivedAt !== null) {
    return "release";
  }
  const canonicalSection = isThreadParked(thread, { now })
    ? "parked"
    : effectiveSnoozed(thread, { now })
      ? "snoozed"
      : thread.settledOverride === "settled"
        ? "settled"
        : thread.pinnedAt != null
          ? "pinned"
          : "active";
  if (
    canonicalSection !== optimisticDrop.sourceSection &&
    canonicalSection !== optimisticDrop.section
  ) {
    return "release";
  }
  // The group write goes last, so the drop holds its place until that write lands.
  // With thread groups off the shells list no group, so the write could never show here.
  if (
    optimisticDrop.group &&
    (thread.group?.id ?? null) === optimisticDrop.group.from &&
    readEnvironmentThreadGroupsEnabled(thread.environmentId)
  )
    return "hold";
  if (optimisticDrop.order === null) {
    // Settle emits unpin/unsnooze too; hold projected fields and sort times until the whole move completes.
    return canonicalSection === optimisticDrop.section &&
      thread.pinnedAt == null &&
      (!optimisticDrop.clearsSnooze || (thread.snoozedUntil == null && thread.snoozedAt == null))
      ? "release"
      : "hold";
  }
  // Fork: a competing group move or a deleted target group releases the hold.
  const currentGroupId = threadGroupId(thread, groups);
  if (
    optimisticDrop.section === "active" &&
    shouldReleaseSidebarGroupDrop({
      sourceGroupId: optimisticDrop.sourceCustomGroupId,
      targetGroupId: optimisticDrop.customGroupId,
      currentGroupId,
      targetExists:
        optimisticDrop.customGroupId === null ||
        groups.some((group) => group.id === optimisticDrop.customGroupId),
      targetSeen: optimisticDrop.customGroupSeen,
    })
  ) {
    return "release";
  }
  if (
    optimisticDrop.section === "active" &&
    !optimisticDrop.customGroupSeen &&
    currentGroupId === optimisticDrop.customGroupId
  ) {
    return "group-seen";
  }
  if (canonicalSection !== optimisticDrop.section) return "hold";
  if (canonicalSection === "active" && currentGroupId !== optimisticDrop.customGroupId) {
    return "hold";
  }
  if (optimisticDrop.clearsSnooze && (thread.snoozedUntil != null || thread.snoozedAt != null)) {
    return "hold";
  }
  // Fork: an active drop is placed among its destination group's rows only.
  const destinationKeys =
    optimisticDrop.section === "pinned"
      ? pinnedKeys
      : activeKeys.filter((key) => {
          const canonical = canonicalByKey.get(key);
          return (
            canonical !== undefined &&
            threadGroupId(canonical, groups) === optimisticDrop.customGroupId
          );
        });
  const canonicalDestination = destinationKeys.flatMap((key) => {
    const canonical = canonicalByKey.get(key);
    return canonical === undefined ? [] : [canonical];
  });
  const keyByThread = new Map(
    canonicalDestination.map((thread) => [
      threadShellKey(thread),
      (optimisticDrop.section === "pinned" ? thread.pinOrderKey : thread.activeOrderKey) ?? null,
    ]),
  );
  const heldOrder = optimisticDrop.order;
  const heldKeys = new Set(heldOrder);
  const membershipChanged =
    destinationKeys.length !== heldOrder.length ||
    destinationKeys.some((key) => !heldKeys.has(key));
  const foreignKeyLanded = destinationKeys.some((threadKey) => {
    const currentKey = keyByThread.get(threadKey) ?? null;
    if (currentKey === (optimisticDrop.keysAtDrop.get(threadKey) ?? null)) return false;
    return currentKey !== optimisticDrop.assignedKeys.get(threadKey);
  });
  const allAssignmentsLanded = [...optimisticDrop.assignedKeys].every(
    ([threadKey, orderKey]) => keyByThread.get(threadKey) === orderKey,
  );
  return membershipChanged || foreignKeyLanded || allAssignmentsLanded ? "release" : "hold";
}

// Separate hooks cache maps independently of later Sidebar hooks and preserve dnd-kit inputs
// and row callbacks. Fork: the environment/project filters, custom groups and the foldable
// Pinned/Active shelves live here too.
const NO_LOCAL_VISITS: Readonly<Record<string, string>> = {};

export function useSidebarThreads(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  /** Threads of every environment, hidden ones included: a parked group counts them all. */
  readonly allThreads: readonly EnvironmentThreadShell[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly serverConfigs: ReadonlySet<EnvironmentId>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly workingShelfEnabled: boolean;
  readonly workFilter: ThreadWorkFilter | null;
  readonly routeRowThreadKey: string | null;
  readonly departingThreadKey: string | null;
  readonly secondaryRowThreadKey: string | null;
  readonly settledResetKey: string;
  readonly isSearchingThreads: boolean;
  readonly groups: ReturnType<typeof useThreadGroupCatalog>["groups"];
  readonly olderSettledScopes: ReadonlyArray<OlderSettledScope>;
  // Set in boring mode: the project groups to fold active threads into, in order.
  readonly folderGroups: readonly SidebarProjectSnapshot[] | null;
  // Keeps folders with no active threads, so a project the user filtered to or pinned can start one.
  readonly keepEmptyFolders: (group: SidebarProjectSnapshot) => boolean;
}) {
  const {
    threads,
    allThreads,
    scopedProjectKeys,
    delegatedUnderParent,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    workingShelfEnabled,
    workFilter,
    routeRowThreadKey,
    departingThreadKey,
    secondaryRowThreadKey,
    settledResetKey,
    isSearchingThreads,
    groups,
    olderSettledScopes,
    folderGroups,
    keepEmptyFolders: keepEmpty,
  } = input;
  const shelfRouteThreadKey = routeRowThreadKey === departingThreadKey ? null : routeRowThreadKey;
  const hasCustomGroups = groups.length > 0;
  const [collapsedGroupIds, setCollapsedGroupIds] = useLocalStorage(
    "t3:collapsed-thread-groups",
    [] as readonly string[],
    COLLAPSED_GROUP_IDS_SCHEMA,
  );
  const inboxReturnsVersion = useSyncExternalStore(
    inboxReturns.subscribe,
    inboxReturns.getSnapshot,
  );
  const workClock = workFilter === null ? idleWorkClock : minuteTick;
  const nowMinute = useSyncExternalStore<string | null>(
    workClock.subscribe,
    workClock.getSnapshot,
    workClock.getSnapshot,
  );
  // Minute-quantized clocks would delay second-precise snooze wakes by up to a minute.
  const snoozeWakeClock = useSnoozeWakeClock(threads);
  // The settled tail restarts whenever a project or environment filter changes.
  const [settledTail, setSettledTail] = useState({
    resetKey: settledResetKey,
    count: THREAD_LIST_SETTLED_INITIAL_COUNT,
  });
  if (settledTail.resetKey !== settledResetKey) {
    setSettledTail({ resetKey: settledResetKey, count: THREAD_LIST_SETTLED_INITIAL_COUNT });
  }
  const [settledShelfExpandedStored, setSettledShelfExpanded] = useLocalStorage(
    SETTLED_SHELF_EXPANDED_KEY,
    true,
    Schema.Boolean,
  );
  const [snoozedShelfExpandedStored, setSnoozedShelfExpanded] = useLocalStorage(
    SNOOZED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [parkedShelfExpandedStored, setParkedShelfExpanded] = useLocalStorage(
    PARKED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [expandedParkedGroupIds, setExpandedParkedGroupIds] = useLocalStorage(
    EXPANDED_PARKED_GROUPS_KEY,
    [] as readonly string[],
    COLLAPSED_GROUP_IDS_SCHEMA,
  );
  const pendingSyncKeys = useAtomValue(pendingSyncThreadKeysAtom);
  // Pinned is the block the user curated to the top, so it starts expanded;
  // folding it is still remembered per device like every other shelf.
  const [pinnedShelfExpandedStored, setPinnedShelfExpanded] = useLocalStorage(
    PINNED_SHELF_EXPANDED_KEY,
    true,
    Schema.Boolean,
  );
  const [workingShelfExpandedStored, setWorkingShelfExpanded] = useLocalStorage(
    WORKING_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  // Fork: the built-in Active group folds like a custom group, open by
  // default and remembered per device under its own key.
  const [activeShelfExpandedStored, setActiveShelfExpanded] = useLocalStorage(
    ACTIVE_SHELF_EXPANDED_KEY,
    true,
    Schema.Boolean,
  );

  const activeWorkFilter = workFilter !== null;
  const activeWorkFolds = useActiveWorkFolds(workFilter);
  const shelfExpanded = (key: SidebarShelfKey, stored: boolean) =>
    activeWorkFilter ? !activeWorkFolds.folds.shelves.has(key) : stored;
  const settledShelfExpanded = shelfExpanded("settled", settledShelfExpandedStored);
  const snoozedShelfExpanded = shelfExpanded("snoozed", snoozedShelfExpandedStored);
  const parkedShelfExpanded = shelfExpanded("parked", parkedShelfExpandedStored);
  const pinnedShelfExpanded = shelfExpanded("pinned", pinnedShelfExpandedStored);
  const workingShelfExpanded = shelfExpanded("working", workingShelfExpandedStored);
  const activeShelfExpanded = shelfExpanded("active", activeShelfExpandedStored);
  // Shared with the old per-project sidebar, so folders keep their open state.
  const projectExpandedById = useUiStateStore((store) => store.projectExpandedById);
  const setProjectExpanded = useUiStateStore((store) => store.setProjectExpanded);
  const [showAllFolderKeys, setShowAllFolderKeys] = useState<ReadonlySet<string>>(() => new Set());
  const toggleShelf = (key: SidebarShelfKey, toggleStored: () => void) =>
    activeWorkFilter ? activeWorkFolds.toggleShelf(key) : toggleStored();

  const collapsedGroups = activeWorkFilter
    ? activeWorkFolds.folds.groups
    : new Set(collapsedGroupIds);
  const includeDone = useClientSettings((s) => s.sidebarActiveFilterIncludeDone);
  const threadLastVisitedAtById = useUiStateStore((s) =>
    workFilter === "active" && includeDone ? s.threadLastVisitedAtById : NO_LOCAL_VISITS,
  );
  const liveShellIds = useAtomValue(liveShellEnvironmentIdsAtom);
  // `threads` leaves out hidden environments, which must not read as deleted threads.
  const liveEnvironmentIds = new Set([...liveShellIds].filter((id) => serverConfigs.has(id)));
  const activeWorkThreadKeys = useActiveWorkThreadKeys(
    workFilter,
    threads,
    new Date(
      Math.max(nowMinute === null ? 0 : Date.parse(`${nowMinute}:00Z`), snoozeWakeClock),
    ).toISOString(),
    liveEnvironmentIds,
  );
  const partition = partitionSidebarThreads({
    threads,
    scopedProjectKeys,
    delegatedUnderParent,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    workingShelfEnabled,
    sortActiveBySend: folderGroups !== null,
    workFilter,
    activeWorkThreadKeys,
    includeDone,
    threadLastVisitedAtById,
    routeRowThreadKey,
    secondaryRowThreadKey,
    clockKey: `${nowMinute}:${snoozeWakeClock}:${inboxReturnsVersion}`,
  });
  const {
    pinnedThreads,
    activeThreads,
    workingThreads,
    snoozedThreads,
    parkedThreads,
    settledThreads,
  } = partition;

  const settledVisibleCount =
    settledTail.resetKey === settledResetKey
      ? settledTail.count
      : THREAD_LIST_SETTLED_INITIAL_COUNT;
  // Older settled threads load in pages; the shelf lists them only as far as they are loaded.
  const olderSettledShelf = useOlderSettledShelf({
    scopes: olderSettledScopes,
    expanded: settledShelfExpanded,
    visibleCount: settledVisibleCount,
  });
  const listedSettledThreads = settledThreads.filter(olderSettledShelf.isListed);
  const olderSettledFailed = useOlderSettledShelfGrowth(olderSettledShelf, listedSettledThreads);
  const settledCount =
    settledThreads.length + olderSettledShelf.unloadedCount(partition.visibleThreads);
  const visibleSettledThreads = (() => {
    const visible = listedSettledThreads.slice(0, settledVisibleCount);
    if (
      shelfRouteThreadKey !== null &&
      !visible.some((thread) => threadShellKey(thread) === shelfRouteThreadKey)
    ) {
      const routeThread = settledThreads.find(
        (thread) => threadShellKey(thread) === shelfRouteThreadKey,
      );
      if (routeThread !== undefined) visible.push(routeThread);
    }
    // Fork: the split's secondary thread keeps its row too.
    if (
      secondaryRowThreadKey !== null &&
      !visible.some((thread) => threadShellKey(thread) === secondaryRowThreadKey)
    ) {
      const secondaryThread = settledThreads.find(
        (thread) => threadShellKey(thread) === secondaryRowThreadKey,
      );
      if (secondaryThread !== undefined) visible.push(secondaryThread);
    }
    return adjacentGroupMembers(
      visible.length === settledThreads.length ? settledThreads : visible,
    );
  })();
  const hiddenSettledCount = Math.max(0, settledCount - visibleSettledThreads.length);
  // A folded group keeps the open thread's row. Fork: it also keeps bolted
  // threads and threads that started needing the user since the last toggle.
  const surfacesAttention = foldedAttention.observe(threads);
  const foldedRows = (list: readonly EnvironmentThreadShell[], fold: string) =>
    list.filter(
      (thread) =>
        threadShellKey(thread) === routeRowThreadKey ||
        threadShellKey(thread) === secondaryRowThreadKey ||
        surfacesAttention(thread, fold),
    );
  const renderedSettledThreads = settledShelfExpanded
    ? visibleSettledThreads
    : routeThreadOnly(visibleSettledThreads, shelfRouteThreadKey, secondaryRowThreadKey);
  const visiblePinnedThreads = pinnedShelfExpanded
    ? pinnedThreads
    : foldedRows(pinnedThreads, "pinned");
  const visibleSnoozedThreads = snoozedShelfExpanded
    ? snoozedThreads
    : routeThreadOnly(snoozedThreads, shelfRouteThreadKey, secondaryRowThreadKey);
  // Fork: Parked lists its threads by custom group. A folded group keeps the open threads.
  const parkedSections = parkedGroupSections({
    rows: parkedThreads,
    threads:
      parkedThreads.length === 0
        ? EMPTY_THREADS
        : withoutMovedThreadCopies(
            filterSidebarV2ListedThreads(allThreads, null, delegatedUnderParent),
          ),
    groups,
    pendingSyncKeys,
    now: partition.snoozeNow,
  }).map((section) => {
    const id = section.group?.id ?? null;
    const expanded =
      id === null ||
      (activeWorkFilter
        ? !activeWorkFolds.folds.groups.has(parkedGroupFold(id))
        : expandedParkedGroupIds.includes(id));
    return {
      ...section,
      expanded,
      visibleRows: expanded
        ? section.rows
        : routeThreadOnly(section.rows, shelfRouteThreadKey, secondaryRowThreadKey),
    };
  });
  const visibleParkedThreads = parkedShelfExpanded
    ? parkedSections.flatMap((section) => section.visibleRows)
    : routeThreadOnly(
        parkedSections.flatMap((section) => section.rows),
        shelfRouteThreadKey,
        secondaryRowThreadKey,
      );
  const visibleWorkingThreads = workingShelfExpanded
    ? workingThreads
    : routeThreadOnly(workingThreads, routeRowThreadKey, secondaryRowThreadKey);
  // Fork: Active split into custom group sections (Active itself is null),
  // in catalog placement order; without groups, Active is the only section.
  // A folded section keeps its foldedRows, and search shows every match.
  // The Active filter leaves out groups it emptied.
  const activeSections = customGroupActiveSections(activeThreads, groups);
  const parkedCountByGroup = new Map(
    parkedSections.map((section) => [section.group?.id ?? null, section.rows.length] as const),
  );
  const activeGroupSections = activeSections
    .filter(
      ({ group, threads }) =>
        group === null ||
        (showsMainGroupHeader({
          listed: threads.length,
          parked: parkedCountByGroup.get(group.id) ?? 0,
        }) &&
          (!activeWorkFilter || threads.length > 0)),
    )
    .map(({ group, threads }) => {
      const id = group?.id ?? null;
      const expanded = id === null ? activeShelfExpanded : !collapsedGroups.has(id);
      return {
        id,
        threads:
          expanded || isSearchingThreads ? threads : foldedRows(threads, customGroupFold(id)),
      };
    });
  // Fork: boring mode's folders replace Active and the custom group sections.
  const projectFolders =
    folderGroups === null
      ? null
      : groupSidebarThreadsByProject(folderGroups, activeThreads, keepEmpty).map((folder) => {
          const collapsed = !resolveProjectExpanded(
            projectExpandedById,
            sidebarFolderExpansionKeys(folder.group),
          );
          const showAll = !collapsed && showAllFolderKeys.has(folder.group.projectKey);
          // A closed folder still shows its foldedRows; an open one previews its first
          // threads. Either way the open threads stay listed, and the rest is hinted at.
          const previewCount = collapsed ? 0 : PROJECT_FOLDER_PREVIEW_COUNT;
          const tail = folder.threads.slice(previewCount);
          const shownTail = collapsed
            ? foldedRows(tail, projectFolderFold(folder.group))
            : routeThreadOnly(tail, routeRowThreadKey, secondaryRowThreadKey);
          const hidden = tail.filter((thread) => !shownTail.includes(thread));
          const listsAll = showAll || hidden.length === 0;
          return {
            group: folder.group,
            collapsed,
            threads: listsAll
              ? folder.threads
              : [...folder.threads.slice(0, previewCount), ...shownTail],
            hiddenThreads: listsAll ? EMPTY_THREADS : hidden,
            canShowLess: showAll && hidden.length > 0,
          };
        });

  const orderedThreads = [
    ...visiblePinnedThreads,
    ...(projectFolders === null
      ? activeGroupSections.flatMap((section) => section.threads)
      : projectFolders.flatMap((folder) => folder.threads)),
    ...visibleWorkingThreads,
    ...visibleSnoozedThreads,
    ...visibleParkedThreads,
    ...renderedSettledThreads,
  ];
  const sidebarListItemsFresh = ((): readonly SidebarListItem[] => {
    const rowsOf = (
      list: readonly EnvironmentThreadShell[],
      section: SidebarSection,
    ): SidebarListItem[] =>
      list.map((thread) => {
        const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
        return hasCustomGroups
          ? {
              kind: "thread",
              key,
              section,
              customGroupId: threadGroupId(thread, groups),
            }
          : { kind: "thread", key, section };
      });
    // Boring mode keeps a pinned open project or one the user filtered to, so it can start a thread.
    if (
      (projectFolders === null || projectFolders.length === 0) &&
      pinnedThreads.length +
        activeThreads.length +
        workingThreads.length +
        snoozedThreads.length +
        parkedThreads.length +
        settledCount +
        groups.length ===
        0
    ) {
      return [];
    }
    const items: SidebarListItem[] = [{ kind: "marker", marker: "pinned-header" }];
    const pinnedRows = rowsOf(visiblePinnedThreads, "pinned");
    items.push(...pinnedRows);
    items.push({ kind: "marker", marker: "pinned-divider" });
    if (projectFolders !== null) {
      items.push({ kind: "marker", marker: "active-placeholder" });
      for (const folder of projectFolders) items.push(...rowsOf(folder.threads, "active"));
    }
    // Fork: Active and each custom group get a header (a drop target even
    // when folded).
    for (const section of projectFolders === null ? activeGroupSections : []) {
      if (section.id !== null) items.push({ kind: "marker", marker: `custom-group:${section.id}` });
      else {
        items.push({ kind: "marker", marker: "active-header" });
        items.push({ kind: "marker", marker: "active-placeholder" });
      }
      items.push(...rowsOf(section.threads, "active"));
    }
    if (workingThreads.length > 0) {
      items.push({ kind: "marker", marker: "working-header" });
      items.push(...rowsOf(visibleWorkingThreads, "working"));
    }
    if (snoozedThreads.length > 0) {
      items.push({ kind: "marker", marker: "snoozed-header" });
      items.push(...rowsOf(visibleSnoozedThreads, "snoozed"));
    }
    if (parkedThreads.length > 0) {
      items.push({ kind: "marker", marker: "parked-header" });
      if (parkedShelfExpanded) {
        for (const section of parkedSections) {
          if (section.group !== null)
            items.push({ kind: "marker", marker: `parked-group:${section.group.id}` });
          items.push(...rowsOf(section.visibleRows, "parked"));
        }
      } else items.push(...rowsOf(visibleParkedThreads, "parked"));
    }
    items.push({ kind: "marker", marker: "settled-header" });
    const settledRows = rowsOf(renderedSettledThreads, "settled");
    items.push({ kind: "marker", marker: "settled-placeholder" });
    items.push(...settledRows);
    return items;
  })();
  const sectionByThreadKey = new Map<string, SidebarSection>();
  for (const [list, section] of [
    [pinnedThreads, "pinned"],
    [activeThreads, "active"],
    [workingThreads, "working"],
    [snoozedThreads, "snoozed"],
    [parkedThreads, "parked"],
    [settledThreads, "settled"],
  ] as const) {
    for (const thread of list) sectionByThreadKey.set(threadShellKey(thread), section);
  }
  return {
    ...partition,
    searchableThreads: [
      ...pinnedThreads,
      ...activeThreads,
      ...workingThreads,
      ...snoozedThreads,
      ...parkedThreads,
      ...settledThreads,
    ],
    collapsedGroups,
    toggleCustomGroup: (id: string) => {
      foldedAttention.acknowledge(customGroupFold(id));
      return activeWorkFilter
        ? activeWorkFolds.toggleGroup(id)
        : setCollapsedGroupIds((current) =>
            current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
          );
    },
    expandCustomGroup: (id: string) =>
      activeWorkFilter
        ? activeWorkFolds.expandGroup(id)
        : setCollapsedGroupIds((current) => current.filter((entry) => entry !== id)),
    settledVisibleCount,
    settledCount,
    olderSettledShelf,
    olderSettledFailed,
    hiddenSettledCount,
    showMoreSettled: () =>
      setSettledTail((current) => ({
        resetKey: current.resetKey,
        count: current.count + THREAD_LIST_SETTLED_PAGE_COUNT,
      })),
    settledShelfExpanded,
    toggleSettledShelf: () =>
      toggleShelf("settled", () => setSettledShelfExpanded((value) => !value)),
    snoozedShelfExpanded,
    toggleSnoozedShelf: () =>
      toggleShelf("snoozed", () => setSnoozedShelfExpanded((value) => !value)),
    parkedShelfExpanded,
    toggleParkedShelf: () => toggleShelf("parked", () => setParkedShelfExpanded((value) => !value)),
    parkedSections,
    toggleParkedGroup: (id: string) =>
      activeWorkFilter
        ? activeWorkFolds.toggleGroup(parkedGroupFold(id))
        : setExpandedParkedGroupIds((current) =>
            current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
          ),
    pinnedShelfExpanded,
    togglePinnedShelf: () => {
      foldedAttention.acknowledge("pinned");
      toggleShelf("pinned", () => setPinnedShelfExpanded((value) => !value));
    },
    workingShelfExpanded,
    toggleWorkingShelf: () =>
      toggleShelf("working", () => setWorkingShelfExpanded((value) => !value)),
    activeShelfExpanded,
    toggleActiveShelf: () => {
      foldedAttention.acknowledge(customGroupFold(null));
      toggleShelf("active", () => setActiveShelfExpanded((value) => !value));
    },
    projectFolders,
    toggleProjectFolder: (group: SidebarProjectSnapshot) => {
      foldedAttention.acknowledge(projectFolderFold(group));
      const keys = sidebarFolderExpansionKeys(group);
      setProjectExpanded(keys, !resolveProjectExpanded(projectExpandedById, keys));
    },
    toggleProjectFolderShowAll: (projectKey: string) =>
      setShowAllFolderKeys((current) => {
        const next = new Set(current);
        if (!next.delete(projectKey)) next.add(projectKey);
        return next;
      }),
    expandActiveShelf: () =>
      activeWorkFilter ? activeWorkFolds.expandShelf("active") : setActiveShelfExpanded(true),
    renderedSettledThreads,
    visiblePinnedThreads,
    visibleSnoozedThreads,
    visibleParkedThreads,
    visibleWorkingThreads,
    sidebarListItemsFresh,
    orderedThreadKeys: orderedThreads.map(threadShellKey),
    threadByKey: new Map(orderedThreads.map((thread) => [threadShellKey(thread), thread] as const)),
    settledThreadKeys: new Set(settledThreads.map(threadShellKey)),
    /** Every thread set aside by a snooze, parked ones included. */
    snoozedThreadKeys: new Set([...snoozedThreads, ...parkedThreads].map(threadShellKey)),
    sectionByThreadKey,
    /** Every active thread by custom group (null: Active), folded or not. */
    customGroupThreads: new Map(
      activeSections.map((section) => [section.group?.id ?? null, section.threads] as const),
    ),
    pinnedKeys: visiblePinnedThreads.map(threadShellKey),
    activeKeys: activeThreads.map(threadShellKey),
    foldedGroupIds: new Set<string | null>(
      activeShelfExpanded ? collapsedGroups : [...collapsedGroups, null],
    ),
  };
}

/** Fork: how rows under each custom group's header look. Its own hook so the compiler caches the
 * map, which the drag strategy and every row read. */
export function useCustomGroupRows(
  groups: ReturnType<typeof useThreadGroupCatalog>["groups"],
  foldedGroupIds: ReadonlySet<string | null>,
) {
  const mode = useClientSettings((settings) => settings.sidebarCustomGroupRows);
  return new Map(
    groups.map((group) => [
      group.id,
      {
        color: group.color?.value ?? null,
        oneLine: customThreadGroupRowsAreOneLine(mode, foldedGroupIds.has(group.id)),
      },
    ]),
  );
}

/** Changes when a row or header moves. Fork: a row's custom group is part of its slot. */
export function sidebarListItemsSignature(items: readonly SidebarListItem[]): string {
  return items
    .map((item) =>
      item.kind === "marker"
        ? item.marker
        : item.section +
          ":" +
          item.key +
          ":" +
          (item.customGroupId ?? "") +
          (item.kind === "thread" && item.group
            ? ":" + item.group + (item.hidden ? ":hidden" : "")
            : item.kind === "group" && item.collapsed
              ? ":collapsed"
              : ""),
    )
    .join("\n");
}

// Fork: until a layout is saved, the Extras card and provider icon settings pick the default.
// Its own hook so the compiler caches the layout every row receives.
export function useSidebarRowLayout() {
  const storedRowLayout = useClientSettings((settings) => settings.sidebarRowLayout);
  const compactCards = useClientSettings((settings) => settings.sidebarV2CompactCards);
  const providerIcon = useClientSettings(
    (settings) => settings.sidebarThreadProviderIconVisibility,
  );
  const defaults = forkSidebarDefaultStoredLayout({ compactCards, providerIcon });
  return resolveSidebarRowLayout(storedRowLayout, defaults);
}

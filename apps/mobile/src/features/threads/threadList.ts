import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import type { CustomThreadGroup } from "@t3tools/contracts/threadGroups";
import {
  customThreadGroupRowsAreOneLine,
  threadGroupId,
  threadGroupSections,
} from "@t3tools/shared/threadGroups";
import { backgroundWorkLiveness } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  adjacentGroupMembers,
  placePinnedGroups,
  threadGroupIcons,
  groupRowsEqual,
  type ThreadGroupRow,
} from "@t3tools/client-runtime/state/thread-groups";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { movedThreadCopyKeys } from "@t3tools/client-runtime/state/threads";
import {
  canSnooze,
  effectiveSnoozed,
  resolveSnoozePresets,
  snoozeWakeLabel,
  snoozeWakeSortMs,
  UNTIL_DONE_SNOOZE_LABEL,
  type SnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  parkedGroupCountLabel,
  parkedGroupSections,
  type ParkedGroupSection,
  parksThread,
  showsMainGroupHeader,
} from "@t3tools/client-runtime/state/thread-parked";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  filterSearchableThreads,
  threadSearchMatchKey,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery } from "@t3tools/shared/paletteSearch";
import {
  buildProjectFolderSections,
  createMemoizedSettledThreadSorter,
  createThreadListTimeLabelResolver,
  deriveThreadListShelves,
  layoutThreadGroupSection,
  createMemoizedSectionThreadSorters,
  resolveThreadListWokeAt,
  resolveThreadListSwipeActions,
  resolveThreadSwipeButtons,
  type ThreadSwipePreferences,
  partitionThreadList,
  threadGroupHeadingsEqual,
  withThreadGroupHeadings,
  type ThreadListSection,
  type ThreadListGroupHeading,
  type ThreadListGroupHeadingPlacement,
  type ThreadListGroupListItem,
  projectFolderListItemsAreEqual,
  resolveProjectFolderDot,
  type ProjectFolderDot,
  resolveThreadListSection,
  searchThreadList,
  spliceProjectFolderListItems,
  THREAD_LIST_SETTLED_PAGE_COUNT,
  type ThreadListMessageMatches,
  type ThreadListProjectFolder,
  type ThreadListProjectFolderListItem,
  type ThreadListProjectFolderMoreListItem,
  type ThreadListProjectFolders,
  type ThreadListVariant,
} from "@t3tools/client-runtime/state/thread-list";
import {
  resolveThreadListRowStatus as resolveSharedRowStatus,
  resolveThreadListStatus as resolveSharedStatus,
  type ThreadListStatus as SharedThreadListStatus,
  type ThreadListStatusInput,
} from "@t3tools/client-runtime/state/thread-status";
import type { CustomThreadGroupRows, SnoozePresetSetting } from "@t3tools/contracts/settings";
import { mSource, msg, part as gtPart, plural } from "gt-react-native";

import { threadGroupFold } from "../../state/thread-shelf-expansion";
import type { ThreadMoveAvailability } from "./threadOrder";

import type { MessageResolver } from "../../i18n/messages";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";

import {
  applyPendingThreadOrder,
  reconcilePendingThreadOrder,
  type PendingThreadOrder,
} from "./threadOrder";

/**
 * Thread List status: the shared list status, plus the fork's Monitoring. Runtime parks at idle
 * while a post-settlement roster remains: live agents or workflows read as working and watch loops
 * alone (dev servers, monitors) as monitoring, never a false Done.
 */
export type ThreadListStatus = SharedThreadListStatus | "monitoring";
export type ThreadListMenuActionId = "archive" | "delete" | "settle" | "unsettle";

export function resolveThreadListSnoozePresetsByEnvironment(
  presetsByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePresetSetting> | undefined>,
  now: string,
  resolve: MessageResolver,
  // Keep the memo keyed to the catalog even if its resolver retains its identity.
  _locale: string,
): ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePreset>> {
  const bySettings = new Map<
    ReadonlyArray<SnoozePresetSetting> | undefined,
    ReadonlyArray<SnoozePreset>
  >();
  const date = new Date(now);
  return new Map(
    Array.from(presetsByEnvironment, ([environmentId, settings]) => {
      let presets = bySettings.get(settings);
      if (!presets) {
        presets = resolveSnoozePresets(date, settings ? { presets: settings } : {}, resolve);
        bySettings.set(settings, presets);
      }
      return [environmentId, presets];
    }),
  );
}

export type ThreadListLeftSwipeAction = "pin" | "unpin" | "fork" | "archive";

export function resolveThreadRowSwipes(input: {
  readonly thread: EnvironmentThreadShell;
  readonly variant: ThreadListVariant;
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozed: boolean;
  readonly pinnable: boolean;
  readonly pinned: boolean;
  readonly forkable: boolean;
  readonly canOperate: boolean;
  readonly preferences?: ThreadSwipePreferences | undefined;
}) {
  const defaults = resolveThreadListSwipeActions({
    ...input,
    snoozable: canSnooze(input.thread),
  });
  const buttons = resolveThreadSwipeButtons(
    defaults,
    input.preferences,
    input.thread,
    input.canOperate,
    input.pinnable,
  );
  // A full swipe right commits the last leading action, even with no swipe-left buttons.
  const left: ThreadListLeftSwipeAction[] = [];
  if (input.canOperate && buttons.primary !== "archive") {
    if (!input.snoozed) {
      if (input.pinnable && input.variant === "card") left.push(input.pinned ? "unpin" : "pin");
      if (input.forkable) left.push("fork");
    }
    left.push("archive");
  }
  return { defaults, buttons, left };
}

export {
  nextSnoozeWakeAfter,
  threadHasUnseenCompletion,
} from "@t3tools/client-runtime/state/thread-list";

// Fork: background work keeps an idle or resting row on Working or Monitoring until it exits.
function withBackgroundWorkLiveness(
  thread: ThreadListStatusInput,
  status: ThreadListStatus,
): ThreadListStatus {
  if (status === "ready" || (status === "waiting" && thread.runtime?.status === "idle")) {
    return backgroundWorkLiveness(thread.pendingBackgroundTasks ?? []) ?? status;
  }
  return status;
}

export function resolveThreadListStatus(thread: ThreadListStatusInput): ThreadListStatus {
  return withBackgroundWorkLiveness(thread, resolveSharedStatus(thread));
}

export function threadListShowMoreAccessibilityLabel(
  hiddenCount: number,
  resolve: MessageResolver = mSource,
): string {
  return resolve(
    msg`${plural(
      { count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) },
      {
        one: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more settled thread`,
        other: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more settled threads`,
      },
    )}`,
  );
}

export function threadListRowAccessibilityLabel(
  input: {
    readonly title: string;
    readonly variant: ThreadListVariant;
    readonly woke: boolean;
    readonly statusLabel: string | undefined;
    readonly timeLabel: string;
    readonly snoozeWakeLabel: string | undefined;
    readonly providerNameLabel: string | null;
    readonly hasQueuedMessages: boolean;
    readonly regeneratingTitle: boolean;
  },
  resolve: MessageResolver = mSource,
): string {
  // Mirrors the row's meta line: a card shows Woke, else its status, else the time.
  const meta =
    input.variant === "slim"
      ? (input.snoozeWakeLabel ?? input.timeLabel)
      : input.woke
        ? resolve(msg({ context: "thread came back from snooze" })`Woke`)
        : (input.statusLabel ?? input.timeLabel);
  // Leaves out empty parts, such as a ready row's time label while its Done is hidden.
  return [
    input.title,
    meta,
    input.providerNameLabel,
    input.hasQueuedMessages ? resolve(msg("messages queued to send")) : null,
    input.regeneratingTitle ? resolve(msg("regenerating title")) : null,
  ]
    .filter(Boolean)
    .join(", ");
}

export function resolveThreadListRowStatus(
  thread: ThreadListStatusInput & Parameters<typeof resolveSharedRowStatus>[0],
): ThreadListStatus {
  return withBackgroundWorkLiveness(thread, resolveSharedRowStatus(thread));
}

export function getThreadListOrderedSection(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly section: "pinned" | "active";
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly now: string;
  readonly delegatedUnderParent?: ReadonlySet<string>;
  readonly queuedThreadKeys?: ReadonlySet<string>;
}): EnvironmentThreadShell[] {
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  // Fork: not `filterVisibleThreadListThreads`, which drops every moved copy; callers already
  // dropped the copies their list hides, and a scoped list can still show one.
  const visible = input.threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      isListedThreadLineage(thread.lineage) &&
      input.delegatedUnderParent?.has(
        threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
      ) !== true,
  );
  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  for (const thread of visible) {
    const snoozed = effectiveSnoozed(thread, { now: input.now });
    const settled =
      thread.settledOverride === "settled" &&
      queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) !== true;
    const section = resolveThreadListSection({
      snoozed,
      parked: parksThread(thread),
      settled,
      pinned: thread.pinnedAt != null,
    });
    if (section === "pinned") pinned.push(thread);
    else if (section === "active") active.push(thread);
  }
  // Unpinned members follow their group into Pinned but have no move position of their own.
  if (input.section === "active") placePinnedGroups(pinned, active);
  const ordered =
    input.section === "pinned"
      ? sortSectionsReusingLast.pinned(pinned)
      : sortSectionsReusingLast.active(active, visible);
  const pending =
    input.pendingOrder?.section === input.section
      ? reconcilePendingThreadOrder(input.pendingOrder, ordered)
      : null;
  // Moves plan against the visible order, which keeps group members together.
  return [
    ...adjacentGroupMembers(
      applyPendingThreadOrder(ordered, input.section, pending),
      input.section !== "pinned",
    ),
  ];
}

export interface ThreadListItem {
  readonly outline?: ThreadGroupRow | undefined;
  /** The last row its group's heading lists. */
  readonly groupEnd?: boolean;
  /** Its group holds the selected thread. */
  readonly groupActive?: boolean;
  readonly thread: EnvironmentThreadShell;
  readonly variant: ThreadListVariant;
  readonly snoozed: boolean;
  /** A snoozed row that lists under Parked. */
  readonly parked?: boolean;
  readonly pinned: boolean;
  /** In the Pinned shelf: a pinned member brings its group's unpinned members along. */
  readonly pinnedShelf?: boolean;
  readonly wokeAt: string | null;
  readonly isLast: boolean;
}

export interface ThreadListParkedGroup extends ParkedGroupSection<EnvironmentThreadShell> {
  readonly group: CustomThreadGroup;
  readonly expanded: boolean;
  /** The group's rows in the layout's `items`; empty while it or the shelf is folded. */
  readonly startIndex: number;
  readonly rowCount: number;
}

export interface ThreadListLayout {
  readonly items: ThreadListItem[];
  readonly projectFolders?: ReadonlyArray<ThreadListProjectFolder> | null;
  readonly hiddenSettledCount: number;
  /** Pinned threads matching the current filters, including rows hidden by
      collapse. */
  readonly pinnedCount: number;
  /** Pinned is always the leading block, so it gets a visibility flag rather than a header
      index. The header steps aside (and the collapse stops applying) while a search is active:
      folding rows the search asked for would answer a different question. */
  readonly pinnedShelfHeaderVisible: boolean;
  /** The settled rows the shelf may list, before its visible limit. */
  readonly listedSettledThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly workingCount: number;
  readonly workingShelfHeaderIndex: number | null;
  readonly snoozedCount: number;
  readonly snoozedShelfHeaderIndex: number | null;
  readonly parkedCount: number;
  readonly parkedShelfHeaderIndex: number | null;
  /** The custom groups with parked rows, in list order, also while the shelf is folded. */
  readonly parkedGroups: ReadonlyArray<ThreadListParkedGroup>;
  /** Every active thread in list order, also those a folded group hides. */
  readonly activeThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly settledCount: number;
  readonly settledShelfHeaderIndex: number | null;
  /** Arm a timeout here to repartition at snooze expiry rather than the next minute tick. */
  readonly nextSnoozeWakeAt: string | null;
  /** Threads listed only because their messages match the search. */
  readonly contentOnlyThreadKeys: ReadonlySet<string>;
  /** In list order. */
  readonly groupHeadings?: ReadonlyArray<ThreadListGroupHeadingPlacement>;
}

export interface ThreadListThreadRow {
  readonly type: "list-thread";
  readonly key: string;
  readonly item: ThreadListItem;
  /** Fork: set under a Thread groups (BD) header; null is a group without a color. */
  readonly customGroupColor?: string | null;
  readonly snoozeWakeLabelText: string | undefined;
  readonly timeLabel: string;
  readonly showTrailingDivider: boolean;
  /** Include queued state in item equality; outbox writes do not update thread shells. */
  readonly hasQueuedMessages: boolean;
  readonly reorderSupported: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

export interface ThreadListPendingListItem {
  readonly type: "list-pending";
  readonly key: string;
  readonly pendingTask: PendingNewTask;
  /** First unsent row after the active block draws the divider. */
  readonly showPendingDivider: boolean;
  readonly showTrailingDivider: boolean;
}

/** Closes the pinned block, matching the web sidebar. The shelf header above
    carries the label, so the divider stays unlabeled. */
export interface ThreadListPinnedDividerListItem {
  readonly type: "list-pinned-divider";
  readonly key: "list-pinned-divider";
}

/** Opens the pinned block: collapsible like the other shelves, expanded by
    default. */
export interface ThreadListPinnedShelfListItem {
  readonly type: "list-pinned-shelf";
  readonly key: "list-pinned-shelf";
  readonly count: number;
  readonly expanded: boolean;
}

export interface ThreadListWorkingShelfListItem {
  readonly type: "list-working-shelf";
  readonly key: "list-working-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListSnoozedShelfListItem {
  readonly type: "list-snoozed-shelf";
  readonly key: "list-snoozed-shelf";
  readonly count: number;
  readonly expanded: boolean;
  /** Include disabled state in item equality; recycled cells ignore render-closure updates. */
  readonly disabled: boolean;
}

export interface ThreadListParkedShelfListItem {
  readonly type: "list-parked-shelf";
  readonly key: "list-parked-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

/** Fork: a custom group's header inside Parked. It folds apart from the group's main header. */
export interface ThreadListParkedGroupListItem {
  readonly type: "list-parked-group";
  readonly key: string;
  readonly groupId: string;
  readonly name: string;
  /** How much of the group is parked. */
  readonly countLabel: string;
  readonly expanded: boolean;
  readonly color: string | null;
}

export interface ThreadListSettledShelfListItem {
  readonly type: "list-settled-shelf";
  readonly key: "list-settled-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

/** Fork: a custom group's header, or the built-in Active header (`groupId`
    null). Every group folds the same way. */
export interface ThreadListCustomGroupListItem {
  readonly type: "list-custom-group";
  readonly key: string;
  readonly groupId: string | null;
  readonly name: string;
  readonly count: number;
  readonly expanded: boolean;
  /** Null draws the neutral header. */
  readonly color: string | null;
  /** The most urgent status inside a folded custom group. */
  readonly dot: ProjectFolderDot | null;
}

export type ThreadListRowItem =
  | ThreadListThreadRow
  | ThreadListGroupListItem
  | ThreadListPendingListItem
  | ThreadListCustomGroupListItem
  | ThreadListPinnedShelfListItem
  | ThreadListPinnedDividerListItem
  | ThreadListProjectFolderListItem
  | ThreadListProjectFolderMoreListItem
  | ThreadListWorkingShelfListItem
  | ThreadListSnoozedShelfListItem
  | ThreadListParkedShelfListItem
  | ThreadListParkedGroupListItem
  | ThreadListSettledShelfListItem;

export function isThreadListRowItem(value: { readonly type: string }): value is ThreadListRowItem {
  return (
    value.type === "list-thread" ||
    value.type === "list-group" ||
    value.type === "list-pending" ||
    value.type === "list-custom-group" ||
    value.type === "list-pinned-shelf" ||
    value.type === "list-pinned-divider" ||
    value.type === "list-project-folder" ||
    value.type === "list-project-folder-more" ||
    value.type === "list-working-shelf" ||
    value.type === "list-snoozed-shelf" ||
    value.type === "list-parked-shelf" ||
    value.type === "list-parked-group" ||
    value.type === "list-settled-shelf"
  );
}

/** Recycling group: rows of one type share a view tree, so switching between them never remounts. */
export function threadListRowRecyclingType(item: ThreadListThreadRow): string {
  const type = `list-thread:${item.item.variant}`;
  return item.customGroupColor === undefined ? type : `${type}:custom-group`;
}

/** Compare rebuilt items by content so minute ticks and partition runs do not re-render every mounted row. */
export function threadListRowsAreEqual(
  previous: ThreadListRowItem,
  item: ThreadListRowItem,
): boolean {
  switch (item.type) {
    case "list-thread":
      return (
        previous.type === "list-thread" &&
        previous.key === item.key &&
        previous.item.thread === item.item.thread &&
        groupRowsEqual(previous.item.outline, item.item.outline) &&
        previous.item.groupEnd === item.item.groupEnd &&
        previous.item.groupActive === item.item.groupActive &&
        previous.item.variant === item.item.variant &&
        previous.customGroupColor === item.customGroupColor &&
        previous.item.snoozed === item.item.snoozed &&
        previous.item.parked === item.item.parked &&
        previous.item.pinned === item.item.pinned &&
        previous.item.wokeAt === item.item.wokeAt &&
        previous.snoozeWakeLabelText === item.snoozeWakeLabelText &&
        previous.timeLabel === item.timeLabel &&
        previous.showTrailingDivider === item.showTrailingDivider &&
        previous.hasQueuedMessages === item.hasQueuedMessages &&
        previous.reorderSupported === item.reorderSupported &&
        previous.canMoveUp === item.canMoveUp &&
        previous.canMoveDown === item.canMoveDown
      );
    case "list-group":
      return (
        previous.type === "list-group" &&
        previous.sharedWakeLabelText === item.sharedWakeLabelText &&
        threadGroupHeadingsEqual(previous.heading, item.heading)
      );
    case "list-pending":
      return (
        previous.type === "list-pending" &&
        previous.key === item.key &&
        previous.pendingTask === item.pendingTask &&
        previous.showPendingDivider === item.showPendingDivider &&
        previous.showTrailingDivider === item.showTrailingDivider
      );
    case "list-pinned-shelf":
      return (
        previous.type === "list-pinned-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded
      );
    case "list-pinned-divider":
      return previous.type === "list-pinned-divider";
    case "list-custom-group":
      return (
        previous.type === "list-custom-group" &&
        previous.groupId === item.groupId &&
        previous.name === item.name &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.color === item.color &&
        previous.dot === item.dot
      );
    case "list-project-folder":
    case "list-project-folder-more":
      return projectFolderListItemsAreEqual(previous, item);
    case "list-working-shelf":
      return (
        previous.type === "list-working-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "list-snoozed-shelf":
      return (
        previous.type === "list-snoozed-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "list-parked-shelf":
      return (
        previous.type === "list-parked-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "list-parked-group":
      return (
        previous.type === "list-parked-group" &&
        previous.groupId === item.groupId &&
        previous.name === item.name &&
        previous.countLabel === item.countLabel &&
        previous.expanded === item.expanded &&
        previous.color === item.color
      );
    case "list-settled-shelf":
      return (
        previous.type === "list-settled-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
  }
}

export function buildThreadListRowItems(input: {
  readonly items: ReadonlyArray<ThreadListItem>;
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  /** Fork: visible custom groups, laid out on the side of Active chosen on
      web or desktop. */
  readonly customGroups?: ReadonlyArray<CustomThreadGroup>;
  readonly collapsedGroupIds?: ReadonlySet<string>;
  /** Fork: which custom group rows are one line; absent keeps full cards. */
  readonly customGroupRows?: CustomThreadGroupRows;
  /** Fork: the Active work filter hides groups it leaves empty. */
  readonly hideEmptyGroups?: boolean;
  /** False folds the built-in Active group; absent or true keeps it open. */
  readonly activeShelfExpanded?: boolean;
  /** `environmentId:threadId` of the open thread, which a folded group keeps. */
  readonly selectedThreadKey?: string | null;
  /** Fork: whether a folded group also keeps this thread (see `threadListFoldedAttention`). */
  readonly surfacesAttention?: (thread: EnvironmentThreadShell, fold: string) => boolean;
  readonly pinnedCount?: number;
  readonly pinnedShelfExpanded?: boolean;
  /** False hides the pinned shelf header (search active) while its rows
      still render. Absent = header whenever anything is
      pinned; callers building from a real layout should always pass the
      layout's flag, or a collapsed shelf leaks into those modes. */
  readonly pinnedShelfHeaderVisible?: boolean;
  readonly projectFolders?: ThreadListLayout["projectFolders"];
  readonly workingCount?: number;
  readonly workingShelfExpanded?: boolean;
  readonly workingShelfHeaderIndex?: number | null;
  readonly snoozedCount?: number;
  readonly snoozedShelfExpanded?: boolean;
  readonly snoozedShelfHeaderIndex?: number | null;
  readonly parkedCount?: number;
  readonly parkedShelfExpanded?: boolean;
  readonly parkedShelfHeaderIndex?: number | null;
  readonly parkedGroups?: ThreadListLayout["parkedGroups"];
  readonly settledCount?: number;
  readonly settledShelfExpanded?: boolean;
  readonly settledShelfHeaderIndex?: number | null;
  readonly snoozeLabelNow?: string;
  readonly pinReorderEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly activeReorderEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly workingShelfEnabled?: boolean;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly moveAvailability?: ReadonlyMap<string, ThreadMoveAvailability>;
  readonly shelfPreferencesLoading?: boolean;
  /** Search results arrive ranked across shelves; grouping them would undo the ranking. */
  readonly searching?: boolean;
  readonly groupHeadings?: ThreadListLayout["groupHeadings"];
  readonly resolve?: MessageResolver;
}): ThreadListRowItem[] {
  const resolve = input.resolve ?? mSource;
  const timeLabel = createThreadListTimeLabelResolver(resolve);
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const headings = input.groupHeadings ?? [];
  // A Snoozed heading that shows one wake time for its rows replaces their own labels.
  const sharedWakeGroups = new Set(
    headings.flatMap(({ heading }) => (heading.sharedWakeAt !== null ? [heading.group.id] : [])),
  );
  const threadItems = input.items.map((item): ThreadListRowItem => {
    const snoozeWakeLabelText =
      item.snoozed &&
      item.parked !== true &&
      item.thread.snoozedUntil != null &&
      input.snoozeLabelNow !== undefined &&
      !(item.thread.group && sharedWakeGroups.has(item.thread.group.id))
        ? snoozeWakeLabel(item.thread.snoozedUntil, { now: input.snoozeLabelNow }, resolve)
        : item.snoozed && item.thread.snoozedUntil == null
          ? UNTIL_DONE_SNOOZE_LABEL
          : undefined;
    const move =
      item.variant === "card"
        ? input.moveAvailability?.get(`${item.thread.environmentId}:${item.thread.id}`)
        : undefined;
    const reorderSupported =
      !item.snoozed &&
      (item.pinned
        ? input.pinReorderEnvironmentIds?.has(item.thread.environmentId) === true
        : input.workingShelfEnabled !== true &&
          input.activeReorderEnvironmentIds?.has(item.thread.environmentId) === true);
    return {
      type: "list-thread",
      key: `list-thread:${item.thread.environmentId}:${item.thread.id}`,
      item,
      snoozeWakeLabelText,
      timeLabel:
        item.variant !== "slim" && item.thread.pendingBackgroundTasks?.length
          ? ""
          : timeLabel(item, snoozeWakeLabelText !== undefined),
      showTrailingDivider: false,
      hasQueuedMessages:
        queuedThreadKeys?.has(`${item.thread.environmentId}:${item.thread.id}`) === true,
      reorderSupported,
      canMoveUp: move?.canMoveUp === true,
      canMoveDown: move?.canMoveDown === true,
    };
  });
  const pendingTasks = [
    ...input.pendingTasks.filter((task) => task.kind === "pending"),
    ...input.pendingTasks.filter((task) => task.kind === "draft"),
  ];
  const pendingItems = pendingTasks.map((pendingTask, index): ThreadListRowItem => ({
    type: "list-pending",
    key: `list-${pendingTask.key}`,
    pendingTask,
    showPendingDivider: index === 0,
    showTrailingDivider: false,
  }));
  const workingCount = input.workingCount ?? 0;
  const workingShelfHeaderIndex = input.workingShelfHeaderIndex ?? null;
  const snoozedCount = input.snoozedCount ?? 0;
  const snoozedShelfHeaderIndex = input.snoozedShelfHeaderIndex ?? null;
  const settledCount = input.settledCount ?? 0;
  const settledShelfHeaderIndex = input.settledShelfHeaderIndex ?? null;
  const parkedCount = input.parkedCount ?? 0;
  const parkedShelfHeaderIndex = input.parkedShelfHeaderIndex ?? null;
  const parkedGroups = input.parkedGroups ?? [];
  const parkedEnd = settledShelfHeaderIndex ?? threadItems.length;
  const snoozedEnd = parkedShelfHeaderIndex ?? parkedEnd;
  const workingEnd = snoozedShelfHeaderIndex ?? snoozedEnd;
  const activeEnd = workingShelfHeaderIndex ?? workingEnd;
  // Unsent drafts and queued tasks lead, as on web; pinned rows follow under their collapsible
  // header and close with the web sidebar's rule. Collapsed, only the open thread renders; during
  // a search the layout hides the header and the rows render unconditionally.
  let pinnedEnd = 0;
  while (pinnedEnd < activeEnd) {
    const item = threadItems[pinnedEnd];
    if (item?.type !== "list-thread" || !(item.item.pinnedShelf ?? item.item.pinned)) break;
    pinnedEnd += 1;
  }
  pinnedEnd = input.projectFolders?.[0]?.startIndex ?? pinnedEnd;
  const pinnedCount = input.pinnedCount ?? pinnedEnd;
  const pinnedShelfHeaderVisible = input.pinnedShelfHeaderVisible ?? true;
  const shelfDisabled = input.shelfPreferencesLoading === true;
  const toGroupItem = (heading: ThreadListGroupHeading): ThreadListGroupListItem => ({
    type: "list-group",
    key: `list-${heading.key}`,
    heading,
    sharedWakeLabelText:
      heading.sharedWakeAt !== null && input.snoozeLabelNow !== undefined
        ? snoozeWakeLabel(heading.sharedWakeAt, { now: input.snoozeLabelNow }, resolve)
        : undefined,
  });
  const section = (start: number, end: number, sections: ReadonlyArray<ThreadListSection>) =>
    withThreadGroupHeadings(threadItems, start, end, headings, sections, toGroupItem);
  const result: ThreadListRowItem[] = [...pendingItems];
  if (input.searching === true) {
    return withTrailingDividers([...result, ...threadItems]);
  }
  if (pinnedShelfHeaderVisible && pinnedCount > 0) {
    result.push({
      type: "list-pinned-shelf",
      key: "list-pinned-shelf",
      count: pinnedCount,
      expanded: input.pinnedShelfExpanded !== false,
    });
  }
  const pinnedRows = section(0, pinnedEnd, ["pinned"]);
  result.push(...pinnedRows);
  if (pinnedRows.length > 0) {
    result.push({ type: "list-pinned-divider", key: "list-pinned-divider" });
  }
  // Upstream's project folders own the active block; the fork's custom groups apply without them.
  if (input.projectFolders != null) {
    result.push(
      ...spliceProjectFolderListItems(
        threadItems,
        activeEnd,
        input.projectFolders,
        shelfDisabled,
      ).slice(pinnedEnd),
    );
  }
  const activeItems = input.projectFolders != null ? [] : section(pinnedEnd, activeEnd, ["active"]);
  const customGroups = input.projectFolders != null ? [] : (input.customGroups ?? []);
  const isSelected = (row: ThreadListRowItem) =>
    row.type === "list-thread" &&
    `${row.item.thread.environmentId}:${row.item.thread.id}` === input.selectedThreadKey;
  // Fork: groups sit on the side of Active chosen on web or desktop. Every
  // group, Active included, folds the same way: rows hide while collapsed,
  // except the open thread. Without custom groups the Active header appears
  // only when it has rows, so an empty list still reads as empty.
  for (const group of threadGroupSections(customGroups)) {
    const id = group?.id ?? null;
    const rows = activeItems.filter((item) =>
      item.type === "list-group"
        ? group === null
        : item.type === "list-thread" && threadGroupId(item.item.thread, customGroups) === id,
    );
    if (
      rows.length === 0 &&
      (input.hideEmptyGroups === true || (group === null && customGroups.length === 0))
    )
      continue;
    if (
      group !== null &&
      !showsMainGroupHeader({
        listed: rows.length,
        parked: parkedGroups.find((parked) => parked.group.id === group.id)?.rows.length ?? 0,
      })
    )
      continue;
    const expanded =
      group === null
        ? input.activeShelfExpanded !== false
        : input.collapsedGroupIds?.has(group.id) !== true;
    result.push({
      type: "list-custom-group",
      key: group === null ? "list-active-header" : `list-custom-group:${group.id}`,
      groupId: id,
      name: group?.name ?? "Active",
      count: rows.reduce((count, row) => {
        if (row.type !== "list-group") return count + 1;
        // A collapsed group still shows its selected thread.
        return row.heading.collapsed
          ? count + row.heading.count - Number(row.heading.active)
          : count;
      }, 0),
      expanded,
      color: group?.color?.value ?? null,
      dot:
        group === null || expanded
          ? null
          : resolveProjectFolderDot(
              rows.flatMap((row) => (row.type === "list-thread" ? [row.item.thread] : [])),
            ),
    });
    const listed = expanded
      ? rows
      : rows.filter(
          (row) =>
            isSelected(row) ||
            (row.type === "list-thread" &&
              input.surfacesAttention?.(row.item.thread, threadGroupFold(id)) === true),
        );
    const oneLine = customThreadGroupRowsAreOneLine(input.customGroupRows ?? "cards", !expanded);
    result.push(
      ...(group === null
        ? listed
        : listed.map((row) =>
            row.type === "list-thread"
              ? {
                  ...row,
                  item: oneLine ? { ...row.item, variant: "folder" as const } : row.item,
                  customGroupColor: group.color?.value ?? null,
                }
              : row,
          )),
    );
  }
  if (workingShelfHeaderIndex !== null && workingCount > 0) {
    result.push({
      type: "list-working-shelf",
      key: "list-working-shelf",
      count: workingCount,
      expanded: input.workingShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...section(workingShelfHeaderIndex, workingEnd, ["working"]));
  }
  if (snoozedShelfHeaderIndex !== null && snoozedCount > 0) {
    result.push({
      type: "list-snoozed-shelf",
      key: "list-snoozed-shelf",
      count: snoozedCount,
      expanded: input.snoozedShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...section(snoozedShelfHeaderIndex, snoozedEnd, ["snoozed"]));
  }
  if (parkedShelfHeaderIndex !== null && parkedCount > 0) {
    const shelfExpanded = input.parkedShelfExpanded === true;
    result.push({
      type: "list-parked-shelf",
      key: "list-parked-shelf",
      count: parkedCount,
      expanded: shelfExpanded,
      disabled: shelfDisabled,
    });
    const listedGroups = shelfExpanded ? parkedGroups : [];
    result.push(
      ...section(parkedShelfHeaderIndex, listedGroups[0]?.startIndex ?? parkedEnd, ["parked"]),
    );
    for (const parked of listedGroups) {
      const { group } = parked;
      const color = group.color?.value ?? null;
      result.push({
        type: "list-parked-group",
        key: `list-parked-group:${group.id}`,
        groupId: group.id,
        name: group.name,
        countLabel: parkedGroupCountLabel(parked),
        expanded: parked.expanded,
        color,
      });
      for (const row of threadItems.slice(parked.startIndex, parked.startIndex + parked.rowCount))
        result.push(row.type === "list-thread" ? { ...row, customGroupColor: color } : row);
    }
  }
  if (settledShelfHeaderIndex !== null && settledCount > 0) {
    result.push({
      type: "list-settled-shelf",
      key: "list-settled-shelf",
      count: settledCount,
      expanded: input.settledShelfExpanded !== false,
      disabled: shelfDisabled,
    });
    result.push(...section(settledShelfHeaderIndex, threadItems.length, ["settled"]));
  }
  return withTrailingDividers(result);
}

function withTrailingDividers(result: ReadonlyArray<ThreadListRowItem>): ThreadListRowItem[] {
  return result.map((entry, index) => {
    if (entry.type !== "list-thread" && entry.type !== "list-pending") return entry;
    const next = result[index + 1];
    const showTrailingDivider =
      next?.type === "list-thread" || (next?.type === "list-pending" && !next.showPendingDivider);
    return showTrailingDivider === entry.showTrailingDivider
      ? entry
      : { ...entry, showTrailingDivider };
  });
}

const NO_CONTENT_ONLY_KEYS: ReadonlySet<string> = new Set();
const NO_KEYS: ReadonlySet<string> = new Set();
const sortSectionsReusingLast = createMemoizedSectionThreadSorters<EnvironmentThreadShell>();
const sortSettledThreadsReusingLast = createMemoizedSettledThreadSorter<EnvironmentThreadShell>();

/** The environment or projects a thread list is filtered to; null lists every one. */
export interface ThreadListScope {
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
}

function threadListScopeThreads<T extends EnvironmentThreadShell>(
  threads: ReadonlyArray<T>,
  scope: ThreadListScope,
): T[] {
  const projectKeys = scope.projectRefs
    ? new Set(scope.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
    : null;
  return threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      isListedThreadLineage(thread.lineage) &&
      (scope.environmentId === null || thread.environmentId === scope.environmentId) &&
      (projectKeys === null || projectKeys.has(`${thread.environmentId}:${thread.projectId}`)),
  );
}

function withoutThreadKeys<T extends EnvironmentThreadShell>(
  threads: ReadonlyArray<T>,
  keys: ReadonlySet<string>,
): ReadonlyArray<T> {
  return keys.size === 0
    ? threads
    : threads.filter(
        (thread) =>
          !keys.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id })),
      );
}

/**
 * Fork: what a move in this list plans against. Every thread stays, so filters do not change a
 * move, except the moved copies the list hides; a copy it shows because its filters hide the
 * continuation stays movable.
 */
export function threadListMovableThreads<T extends EnvironmentThreadShell>(
  threads: ReadonlyArray<T>,
  scope: ThreadListScope,
): ReadonlyArray<T> {
  return withoutThreadKeys(threads, movedThreadCopyKeys(threadListScopeThreads(threads, scope)));
}

/** What the list would show with every filter off. */
function listedWithoutFilters(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly allThreads?: ReadonlyArray<EnvironmentThreadShell>;
  readonly delegatedUnderParent?: ReadonlySet<string>;
}): ReadonlyArray<EnvironmentThreadShell> {
  const threads = input.allThreads ?? input.threads;
  const scope = { environmentId: null } as const;
  return withoutThreadKeys(
    threadListMovableThreads(threadListScopeThreads(threads, scope), scope),
    input.delegatedUnderParent ?? NO_KEYS,
  );
}

export function buildThreadListItems(input: {
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly delegatedUnderParent?: ReadonlySet<string>;
  readonly searchQuery: string;
  readonly messageMatches?: ThreadListMessageMatches;
  readonly projectTitleByKey?: ReadonlyMap<string, string>;
  readonly environmentLabelById?: ReadonlyMap<EnvironmentId, string>;
  readonly settledLimit?: number;
  readonly now: string;
  readonly workingShelfEnabled?: boolean;
  readonly workingShelfExpanded?: boolean;
  readonly projectFolders?: ThreadListProjectFolders | null;
  readonly isWorking?: (thread: EnvironmentThreadShell) => boolean;
  readonly inboxReturnAt?: (thread: EnvironmentThreadShell) => number | undefined;
  readonly snoozedShelfExpanded?: boolean;
  readonly parkedShelfExpanded?: boolean;
  readonly customGroups?: ReadonlyArray<CustomThreadGroup>;
  readonly isParkedGroupExpanded?: (groupId: string) => boolean;
  /** Every loaded thread, before the list's filters; a parked group's count covers them all. */
  readonly allThreads?: ReadonlyArray<EnvironmentThreadShell>;
  /** Scoped keys of threads whose snooze still waits on this device. */
  readonly pendingSyncKeys?: ReadonlySet<string>;
  readonly settledShelfExpanded?: boolean;
  /** Expands the pinned block into rows. Expanded is the default. */
  readonly pinnedShelfExpanded?: boolean;
  readonly selectedThreadKey?: string | null;
  readonly surfacesAttention?: (thread: EnvironmentThreadShell, fold: string) => boolean;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  /** Whether the shelf may list a settled row yet; older settled rows load in pages. */
  readonly isListedSettled?: (thread: EnvironmentThreadShell) => boolean;
  /** Settled threads in scope that are not local (older settled threads not loaded). */
  readonly unloadedSettledCount?: number;
  /** Groups toggled away from how their section starts (see threadGroupCollapseKey). */
  readonly toggledGroupKeys?: ReadonlySet<string>;
}): ThreadListLayout {
  const now = input.now;
  const filteredThreads = threadListScopeThreads(input.threads, input);
  // Only a continuation this list shows hides its moved copy; otherwise both would vanish.
  const movedCopies = movedThreadCopyKeys(filteredThreads);
  const pending =
    input.pendingOrder == null
      ? null
      : reconcilePendingThreadOrder(
          input.pendingOrder,
          getThreadListOrderedSection({
            ...input,
            threads: withoutThreadKeys(input.threads, movedCopies),
            section: input.pendingOrder.section,
            pendingOrder: null,
          }),
        );
  const scopedProjectKeys = input.projectRefs
    ? new Set(input.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
    : null;
  const projectFolders = input.projectFolders ?? null;
  const workingShelfEnabled = input.workingShelfEnabled === true && projectFolders === null;
  const partition = partitionThreadList({
    // Fork: listed lineages only, without the moved copies this list hides.
    threads: withoutThreadKeys(filteredThreads, movedCopies),
    now,
    environmentId: input.environmentId,
    scopedProjectKeys,
    delegatedUnderParent: input.delegatedUnderParent,
    queuedThreadKeys: input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined,
    workingShelfEnabled,
    sortActiveBySend: projectFolders !== null,
    isWorking: input.isWorking,
    inboxReturnAt: input.inboxReturnAt,
    sortSettled: sortSettledThreadsReusingLast,
    sortSections: sortSectionsReusingLast,
  });

  if (foldSearchQuery(input.searchQuery).length > 0) {
    const { results, contentMatches } = searchThreadList(
      filterSearchableThreads(partition.searchableThreads),
      input.searchQuery,
      input.messageMatches,
      Date.parse(now),
      {
        ...(input.projectTitleByKey === undefined
          ? {}
          : {
              projectTitleOf: (thread) =>
                input.projectTitleByKey?.get(`${thread.environmentId}:${thread.projectId}`) ?? null,
            }),
        ...(input.environmentLabelById === undefined
          ? {}
          : {
              environmentLabelOf: (thread) =>
                input.environmentLabelById?.get(thread.environmentId) ?? null,
            }),
      },
    );
    const contentOnlyThreadKeys = new Set(
      contentMatches.map((thread) =>
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
      ),
    );
    const parkedThreads = new Set(partition.parkedThreads);
    const snoozedThreads = new Set([...partition.snoozedThreads, ...parkedThreads]);
    const slim = new Set([...snoozedThreads, ...partition.settledThreads]);
    const pinnedThreads = new Set(partition.pinnedThreads);
    return {
      items: results.map((thread, index) => ({
        thread,
        variant: slim.has(thread) ? "slim" : "card",
        snoozed: snoozedThreads.has(thread),
        ...(parkedThreads.has(thread) ? { parked: true } : {}),
        pinned: pinnedThreads.has(thread),
        wokeAt: slim.has(thread) ? null : resolveThreadListWokeAt(thread, { now }),
        isLast: index === results.length - 1,
      })),
      hiddenSettledCount: 0,
      pinnedCount: partition.pinnedThreads.length,
      pinnedShelfHeaderVisible: false,
      listedSettledThreads: [],
      workingCount: 0,
      workingShelfHeaderIndex: null,
      snoozedCount: 0,
      snoozedShelfHeaderIndex: null,
      parkedCount: 0,
      parkedShelfHeaderIndex: null,
      parkedGroups: [],
      activeThreads: partition.activeThreads,
      settledCount: 0,
      settledShelfHeaderIndex: null,
      nextSnoozeWakeAt: partition.nextSnoozeWakeAt,
      contentOnlyThreadKeys,
    };
  }

  // A pending reorder can split a group, so its members are put back together.
  const orderedPinned = adjacentGroupMembers(
    applyPendingThreadOrder(partition.pinnedThreads, "pinned", pending),
  );
  const orderedActive =
    projectFolders !== null || workingShelfEnabled
      ? partition.activeThreads
      : adjacentGroupMembers(
          applyPendingThreadOrder(partition.activeThreads, "active", pending),
          true,
        );
  const selectedThreadKey = input.selectedThreadKey ?? null;
  const shelves = deriveThreadListShelves({
    workingThreads: partition.workingThreads,
    // Fork: "until it's done" snoozes lead the shelf; each group then takes its earliest member's place.
    snoozedThreads: adjacentGroupMembers(
      [...partition.snoozedThreads].sort(
        (left, right) => snoozeWakeSortMs(left) - snoozeWakeSortMs(right),
      ),
    ),
    parkedThreads: partition.parkedThreads,
    settledThreads: partition.settledThreads,
    workingShelfExpanded: input.workingShelfExpanded === true,
    snoozedShelfExpanded: input.snoozedShelfExpanded === true,
    parkedShelfExpanded: input.parkedShelfExpanded === true,
    settledShelfExpanded: input.settledShelfExpanded !== false,
    workingRouteThreadKey: selectedThreadKey,
    parkedRouteThreadKey: selectedThreadKey,
    settledLimit: input.settledLimit ?? Number.POSITIVE_INFINITY,
    isListedSettled: input.isListedSettled,
    unloadedSettledCount: input.unloadedSettledCount,
  });

  // The collapse must never hide rows a search asked for; searches return above.
  const visiblePinned =
    input.pinnedShelfExpanded !== false
      ? orderedPinned
      : orderedPinned.filter(
          (thread) =>
            `${thread.environmentId}:${thread.id}` === selectedThreadKey ||
            input.surfacesAttention?.(thread, "pinned") === true,
        );

  const items: ThreadListItem[] = [];
  const groupHeadings: ThreadListGroupHeadingPlacement[] = [];
  const groupIcons = threadGroupIcons(input.threads);
  const push = (
    section: ThreadListSection,
    listed: ReadonlyArray<EnvironmentThreadShell>,
    shape: Pick<ThreadListItem, "variant" | "snoozed" | "parked" | "pinned">,
    loaded: ReadonlyArray<EnvironmentThreadShell> | null = listed,
  ) => {
    // Groups cannot expand until their shelf opens.
    const grouped =
      loaded === null || shape.variant === "folder"
        ? { threads: listed, outlines: null, headings: [], ends: null, activeIds: null }
        : layoutThreadGroupSection({
            threads: listed,
            groupIcons,
            loaded,
            section,
            startIndex: items.length,
            toggledGroupKeys: input.toggledGroupKeys,
            selectedThreadKey,
          });
    groupHeadings.push(...grouped.headings);
    for (const thread of grouped.threads) {
      items.push({
        thread,
        outline: grouped.outlines?.get(thread),
        ...(grouped.ends?.has(thread) ? { groupEnd: true } : {}),
        ...(thread.group && grouped.activeIds?.has(thread.group.id) ? { groupActive: true } : {}),
        ...shape,
        // A pinned group brings its unpinned members into Pinned.
        pinned: (shape.pinned || shape.snoozed) && thread.pinnedAt != null,
        ...(shape.pinned ? { pinnedShelf: true } : {}),
        wokeAt: shape.variant !== "slim" ? resolveThreadListWokeAt(thread, { now }) : null,
        isLast: false,
      });
    }
  };
  push(
    "pinned",
    visiblePinned,
    { variant: "card", snoozed: false, pinned: true },
    input.pinnedShelfExpanded !== false ? orderedPinned : null,
  );
  const builtFolders =
    projectFolders === null
      ? null
      : buildProjectFolderSections({
          projectFolders,
          activeThreads: orderedActive,
          startIndex: items.length,
          selectedThreadKey,
        });
  if (builtFolders) {
    push("active", builtFolders.visibleThreads, {
      variant: "folder",
      snoozed: false,
      pinned: false,
    });
  } else {
    push("active", orderedActive, { variant: "card", snoozed: false, pinned: false });
  }
  const workingShelfHeaderIndex = shelves.workingCount > 0 ? items.length : null;
  push(
    "working",
    shelves.visibleWorkingThreads,
    { variant: "card", snoozed: false, pinned: false },
    input.workingShelfExpanded ? partition.workingThreads : null,
  );
  const snoozedShelfHeaderIndex = shelves.snoozedCount > 0 ? items.length : null;
  push(
    "snoozed",
    shelves.visibleSnoozedThreads,
    { variant: "slim", snoozed: true, pinned: false },
    input.snoozedShelfExpanded ? partition.snoozedThreads : null,
  );
  const parkedShelfHeaderIndex = shelves.parkedCount > 0 ? items.length : null;
  const parkedShape = { variant: "slim", snoozed: true, parked: true, pinned: false } as const;
  const parkedGroups: ThreadListParkedGroup[] = [];
  if (input.parkedShelfExpanded !== true)
    push("parked", shelves.visibleParkedThreads, parkedShape, null);
  for (const parkedSection of parkedGroupSections({
    rows: partition.parkedThreads,
    threads: partition.parkedThreads.length === 0 ? [] : listedWithoutFilters(input),
    groups: input.customGroups ?? [],
    pendingSyncKeys: input.pendingSyncKeys ?? NO_KEYS,
    now,
  })) {
    const { group, rows } = parkedSection;
    if (group === null) {
      if (input.parkedShelfExpanded === true) push("parked", rows, parkedShape);
      continue;
    }
    const expanded = input.isParkedGroupExpanded?.(group.id) === true;
    const visible =
      input.parkedShelfExpanded !== true
        ? []
        : expanded
          ? rows
          : rows.filter((row) => `${row.environmentId}:${row.id}` === selectedThreadKey);
    parkedGroups.push({
      ...parkedSection,
      group,
      expanded,
      startIndex: items.length,
      rowCount: visible.length,
    });
    push("parked", visible, parkedShape, null);
  }
  const settledShelfHeaderIndex = shelves.settledCount > 0 ? items.length : null;
  push(
    "settled",
    shelves.renderedSettledThreads,
    { variant: "slim", snoozed: false, pinned: false },
    input.settledShelfExpanded !== false ? partition.settledThreads : null,
  );
  const last = items.at(-1);
  if (last) {
    items[items.length - 1] = { ...last, isLast: true };
  }
  return {
    items,
    projectFolders: builtFolders?.folders ?? null,
    hiddenSettledCount: shelves.hiddenSettledCount,
    pinnedCount: orderedPinned.length,
    pinnedShelfHeaderVisible: orderedPinned.length > 0,
    listedSettledThreads: shelves.listedSettledThreads,
    workingCount: shelves.workingCount,
    workingShelfHeaderIndex,
    snoozedCount: shelves.snoozedCount,
    snoozedShelfHeaderIndex,
    parkedCount: shelves.parkedCount,
    parkedShelfHeaderIndex,
    parkedGroups,
    activeThreads: orderedActive,
    settledCount: shelves.settledCount,
    settledShelfHeaderIndex,
    nextSnoozeWakeAt: partition.nextSnoozeWakeAt,
    contentOnlyThreadKeys: NO_CONTENT_ONLY_KEYS,
    groupHeadings,
  };
}

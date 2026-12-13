import type { CustomThreadGroup } from "@t3tools/contracts";
import { threadGroupId, threadGroupSections } from "@t3tools/shared/threadGroups";
import { backgroundWorkLiveness } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  adjacentGroupMembers,
  groupRowsEqual,
  type ThreadGroupRow,
} from "@t3tools/client-runtime/state/thread-groups";
import { msg, plural, part as gtPart } from "gt-react-native";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { movedThreadCopyKeys } from "@t3tools/client-runtime/state/threads";
import {
  canSnooze,
  effectiveSnoozed,
  pickSnoozePreset,
  resolveSnoozePresets,
  snoozeWakeLabel,
  snoozeWakeSortMs,
  UNTIL_DONE_SNOOZE_LABEL,
  threadWokeAt,
  type SnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveThreadProviderStack } from "@t3tools/client-runtime/state/models";
import {
  filterSearchableThreads,
  threadSearchMatchKey,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery } from "@t3tools/shared/paletteSearch";
import { createInboxReturnTracker } from "@t3tools/client-runtime/state/thread-inbox";
import {
  buildProjectFolderSections,
  createMemoizedSettledThreadSorter,
  deriveThreadListShelves,
  layoutThreadGroupSection,
  layoutThreadListV2RowMenuActions,
  partitionThreadList,
  threadGroupHeadingsEqual,
  withThreadGroupHeadings,
  type ThreadListSection,
  type ThreadListV2GroupHeading,
  type ThreadListV2GroupHeadingPlacement,
  type ThreadListV2GroupListItem,
  projectFolderListItemsAreEqual,
  resolveThreadListSection,
  searchThreadList,
  spliceProjectFolderListItems,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
  type ThreadListV2ProjectFolder,
  type ThreadListV2ProjectFolderListItem,
  type ThreadListV2ProjectFolderMoreListItem,
  type ThreadListV2ProjectFolders,
  type ThreadListV2Variant,
} from "@t3tools/client-runtime/state/thread-list";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  resolveThreadListStatus,
  type ThreadListStatus,
  type ThreadListStatusInput,
} from "@t3tools/client-runtime/state/thread-status";
import {
  sortActiveThreadsByOrderKey,
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
  sortPinnedThreadsByOrderKey,
} from "@t3tools/client-runtime/state/thread-sort";
import { isListedThreadLineage, type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";

import { threadGroupFold } from "../../state/thread-shelf-expansion";
import type { ThreadListProvider } from "../../state/thread-list-environments";
import type { ThreadMoveAvailability } from "./threadOrder";

import { relativeTime } from "../../lib/time";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { m, type MessageResolver } from "../../i18n/messages";

import {
  applyPendingThreadOrder,
  reconcilePendingThreadOrder,
  type PendingThreadOrder,
} from "./threadOrder";

export const threadListInboxReturns = createInboxReturnTracker();

export function resolveThreadListV2ProviderStack(
  thread: Pick<EnvironmentThreadShell, "providerInstanceHistory" | "modelSelection" | "runtime">,
  providers: ReadonlyArray<ThreadListProvider> | undefined,
): ReadonlyArray<ThreadListProvider> {
  if (providers === undefined) return [];
  const stack = resolveThreadProviderStack(thread).flatMap((instanceId) => {
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    return provider === undefined ? [] : [provider];
  });
  const currentInstanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  return stack.at(-1)?.instanceId === currentInstanceId ? stack : [];
}

/**
 * Thread List v2 status: the shared list status, plus the fork's Monitoring. Runtime parks at idle
 * while a post-settlement roster remains: live agents or workflows read as working and watch loops
 * alone (dev servers, monitors) as monitoring, never a false Done.
 */
export type ThreadListV2Status = ThreadListStatus | "monitoring";
export type ThreadListV2MenuActionId = "archive" | "delete" | "settle" | "unsettle";

export type ThreadListV2SwipeAction = "archive" | "settle" | "unsettle" | "snooze" | "unsnooze";

/**
 * Presets for a row's snooze menu, read at the list's minute instead of the
 * clock: the compiler keys a row's memo on its inputs, so a clock read inside
 * it would keep the times from the row's first render.
 */
export function resolveThreadListV2SnoozePresets(
  input: {
    readonly secondary: "snooze" | null;
    readonly now: string;
    readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<SnoozePreset> {
  return input.secondary === "snooze"
    ? resolveSnoozePresets(new Date(input.now), presetOptions(input.presets), resolve)
    : [];
}

export function resolveThreadListV2SnoozePresetsByEnvironment(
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
        presets = resolveSnoozePresets(date, presetOptions(settings), resolve);
        bySettings.set(settings, presets);
      }
      return [environmentId, presets];
    }),
  );
}

function presetOptions(presets: ReadonlyArray<SnoozePresetSetting> | undefined) {
  return presets ? { presets } : {};
}

export function resolveThreadListV2SnoozeMenuSelection(input: {
  readonly event: string;
  readonly displayedPresets: ReadonlyArray<SnoozePreset>;
  readonly now: Date;
  readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
}):
  | { readonly _tag: "selected"; readonly preset: SnoozePreset }
  | { readonly _tag: "expired" }
  | { readonly _tag: "not-snooze" } {
  if (!input.event.startsWith("snooze:")) return { _tag: "not-snooze" };
  const preset = pickSnoozePreset({
    shown: input.displayedPresets,
    id: input.event.slice("snooze:".length),
    now: input.now,
    ...presetOptions(input.presets),
    resolve: m,
  });
  return preset ? { _tag: "selected", preset } : { _tag: "expired" };
}

export type ThreadListV2LeftSwipeAction = "pin" | "unpin" | "fork" | "archive";

export function resolveThreadListV2SwipeActions(input: {
  readonly variant: ThreadListV2Variant;
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozable: boolean;
  readonly snoozed?: boolean;
  /** Server supports pinning. Pinned rows offer Unpin in its place. */
  readonly pinnable?: boolean;
  readonly pinned?: boolean;
  /** Thread's provider and session state allow forking the conversation. */
  readonly forkable?: boolean;
}): {
  readonly primary: Exclude<ThreadListV2SwipeAction, "snooze">;
  readonly secondary: "snooze" | null;
  /** Swipe-right actions, ordered from the screen's leading edge inward. The
      last entry is what a full swipe commits, so archive always stays the
      default. Empty where archive already owns the swipe-left primary
      (pre-settlement servers). */
  readonly left: readonly ThreadListV2LeftSwipeAction[];
} {
  // The snoozed shelf keeps its single archive action: pinning or forking a
  // sleeping thread has no twin in its row menu and no meaning on the shelf.
  if (input.snoozed === true) {
    return { primary: "unsnooze", secondary: null, left: ["archive"] };
  }
  const primary = input.settlementSupported
    ? input.variant === "slim"
      ? "unsettle"
      : "settle"
    : "archive";
  return {
    primary,
    secondary: input.snoozeSupported && input.snoozable ? "snooze" : null,
    left:
      primary === "archive"
        ? []
        : [
            // Only cards offer a pin gesture.
            ...(input.pinnable === true && input.variant === "card"
              ? [input.pinned === true ? ("unpin" as const) : ("pin" as const)]
              : []),
            ...(input.forkable === true ? (["fork"] as const) : []),
            "archive" as const,
          ],
  };
}

export { layoutThreadListV2RowMenuActions };

/** The earliest `snoozedUntil` strictly after `nowMs`, in epoch ms. */
export function nextSnoozeWakeAfter(
  threads: ReadonlyArray<{ readonly snoozedUntil?: string | null }>,
  nowMs: number,
): number | null {
  let next: number | null = null;
  for (const thread of threads) {
    if (thread.snoozedUntil == null) continue;
    const wakeAtMs = Date.parse(thread.snoozedUntil);
    if (wakeAtMs > nowMs && (next === null || wakeAtMs < next)) next = wakeAtMs;
  }
  return next;
}

// Outside search, the clock only changes list membership/order at snooze deadlines.
export function threadListV2LayoutTime(input: {
  readonly threads: ReadonlyArray<{ readonly snoozedUntil?: string | null }>;
  readonly now: string;
  readonly searchQuery: string;
}) {
  if (input.searchQuery !== "") return input.now;
  const nowMs = Date.parse(input.now);
  if (!Number.isFinite(nowMs)) return input.now;
  let previousWakeAt: number | undefined;
  let nextWakeAt: number | undefined;
  for (const thread of input.threads) {
    if (thread.snoozedUntil == null) continue;
    const wakeAt = Date.parse(thread.snoozedUntil);
    if (!Number.isFinite(wakeAt)) continue;
    if (wakeAt <= nowMs) previousWakeAt = Math.max(previousWakeAt ?? wakeAt, wakeAt);
    else nextWakeAt = Math.min(nextWakeAt ?? wakeAt, wakeAt);
  }
  return new Date(previousWakeAt ?? (nextWakeAt === undefined ? 0 : nextWakeAt - 1)).toISOString();
}

export const THREAD_LIST_V2_SETTLED_INITIAL_COUNT = THREAD_LIST_SETTLED_INITIAL_COUNT;
export const THREAD_LIST_V2_SETTLED_PAGE_COUNT = THREAD_LIST_SETTLED_PAGE_COUNT;

export { hasUnseenCompletion as threadHasUnseenCompletion };

export function resolveThreadListV2WokeAt(
  thread: EnvironmentThreadShell,
  options: { readonly now: string },
): string | null {
  // Older servers cannot persist an acknowledgement.
  if (thread.lastVisitedAt === undefined || thread.settledOverride === "settled") return null;
  const wokeAt = threadWokeAt(thread, options);
  const wokeAtMs = Date.parse(wokeAt ?? "");
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt ?? "");
  return !Number.isNaN(wokeAtMs) && (Number.isNaN(lastVisitedAtMs) || lastVisitedAtMs < wokeAtMs)
    ? wokeAt
    : null;
}

// Fork: background work keeps an idle or resting row on Working or Monitoring until it exits.
function withBackgroundWorkLiveness(
  thread: ThreadListStatusInput,
  status: ThreadListStatus,
): ThreadListV2Status {
  if (status === "ready" || (status === "waiting" && thread.runtime?.status === "idle")) {
    return backgroundWorkLiveness(thread.pendingBackgroundTasks ?? []) ?? status;
  }
  return status;
}

export function resolveThreadListV2Status(thread: ThreadListStatusInput): ThreadListV2Status {
  return withBackgroundWorkLiveness(thread, resolveThreadListStatus(thread));
}

export function threadListV2ShowMoreAccessibilityLabel(
  hiddenCount: number,
  resolve: MessageResolver = m,
): string {
  return resolve(
    msg`${plural(
      { count: Math.min(hiddenCount, THREAD_LIST_V2_SETTLED_PAGE_COUNT) },
      {
        one: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_V2_SETTLED_PAGE_COUNT) }} more settled thread`,
        other: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_V2_SETTLED_PAGE_COUNT) }} more settled threads`,
      },
    )}`,
  );
}

export function threadListV2RowAccessibilityLabel(
  input: {
    readonly title: string;
    readonly variant: ThreadListV2Variant;
    readonly woke: boolean;
    readonly statusLabel: string | undefined;
    readonly timeLabel: string;
    readonly snoozeWakeLabel: string | undefined;
    readonly providerNameLabel: string | null;
    readonly hasQueuedMessages: boolean;
    readonly regeneratingTitle: boolean;
  },
  resolve: MessageResolver = m,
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

export function resolveThreadListV2RowStatus(
  thread: ThreadListStatusInput & Parameters<typeof resolveThreadListRowStatus>[0],
): ThreadListV2Status {
  return withBackgroundWorkLiveness(thread, resolveThreadListRowStatus(thread));
}

export function getThreadListV2OrderedSection(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly section: "pinned" | "active";
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly now: string;
  readonly delegatedUnderParent?: ReadonlySet<string>;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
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
  const threads = visible.filter((thread) => {
    const snoozed =
      (input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true) &&
      effectiveSnoozed(thread, { now: input.now });
    const settled =
      (input.settlementEnvironmentIds?.has(thread.environmentId) ?? true) &&
      thread.settledOverride === "settled" &&
      queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) !== true;
    return (
      resolveThreadListSection({ snoozed, settled, pinned: thread.pinnedAt != null }) ===
      input.section
    );
  });
  const ordered =
    input.section === "pinned"
      ? sortPinnedThreadsByOrderKey(threads)
      : sortActiveThreadsByOrderKey(threads, undefined, visible);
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

export interface ThreadListV2Item {
  readonly outline?: ThreadGroupRow | undefined;
  /** The last row its group's heading lists. */
  readonly groupEnd?: boolean;
  /** Its group holds the selected thread. */
  readonly groupActive?: boolean;
  readonly thread: EnvironmentThreadShell;
  readonly variant: ThreadListV2Variant;
  readonly snoozed: boolean;
  readonly pinned: boolean;
  /** In the Pinned shelf: a pinned member brings its group's unpinned members along. */
  readonly pinnedShelf?: boolean;
  readonly wokeAt: string | null;
  readonly isLast: boolean;
}

export interface ThreadListV2Layout {
  readonly items: ThreadListV2Item[];
  readonly projectFolders?: ReadonlyArray<ThreadListV2ProjectFolder> | null;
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
  readonly settledCount: number;
  readonly settledShelfHeaderIndex: number | null;
  /** Arm a timeout here to repartition at snooze expiry rather than the next minute tick. */
  readonly nextSnoozeWakeAt: string | null;
  /** Threads listed only because their messages match the search. */
  readonly contentOnlyThreadKeys: ReadonlySet<string>;
  /** In list order. */
  readonly groupHeadings?: ReadonlyArray<ThreadListV2GroupHeadingPlacement>;
}

export interface ThreadListV2ThreadListItem {
  readonly type: "v2-thread";
  readonly key: string;
  readonly item: ThreadListV2Item;
  readonly snoozeWakeLabelText: string | undefined;
  readonly timeLabel: string;
  readonly snoozePresetMinute: string | undefined;
  readonly showTrailingDivider: boolean;
  /** Include queued state in item equality; outbox writes do not update thread shells. */
  readonly hasQueuedMessages: boolean;
  readonly reorderSupported: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

export interface ThreadListV2PendingListItem {
  readonly type: "v2-pending";
  readonly key: string;
  readonly pendingTask: PendingNewTask;
  /** First unsent row after the active block draws the divider. */
  readonly showPendingDivider: boolean;
  readonly showTrailingDivider: boolean;
}

/** Closes the pinned block, matching the web sidebar. The shelf header above
    carries the label, so the divider stays unlabeled. */
export interface ThreadListV2PinnedDividerListItem {
  readonly type: "v2-pinned-divider";
  readonly key: "v2-pinned-divider";
}

/** Opens the pinned block: collapsible like the other shelves, expanded by
    default. */
export interface ThreadListV2PinnedShelfListItem {
  readonly type: "v2-pinned-shelf";
  readonly key: "v2-pinned-shelf";
  readonly count: number;
  readonly expanded: boolean;
}

export interface ThreadListV2WorkingShelfListItem {
  readonly type: "v2-working-shelf";
  readonly key: "v2-working-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListV2SnoozedShelfListItem {
  readonly type: "v2-snoozed-shelf";
  readonly key: "v2-snoozed-shelf";
  readonly count: number;
  readonly expanded: boolean;
  /** Include disabled state in item equality; recycled cells ignore render-closure updates. */
  readonly disabled: boolean;
}

export interface ThreadListV2SettledShelfListItem {
  readonly type: "v2-settled-shelf";
  readonly key: "v2-settled-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

/** Fork: a custom group's header, or the built-in Active header (`groupId`
    null). Every group folds the same way. */
export interface ThreadListV2CustomGroupListItem {
  readonly type: "v2-custom-group";
  readonly key: string;
  readonly groupId: string | null;
  readonly name: string;
  readonly count: number;
  readonly expanded: boolean;
}

export type ThreadListV2ListItem =
  | ThreadListV2ThreadListItem
  | ThreadListV2GroupListItem
  | ThreadListV2PendingListItem
  | ThreadListV2CustomGroupListItem
  | ThreadListV2PinnedShelfListItem
  | ThreadListV2PinnedDividerListItem
  | ThreadListV2ProjectFolderListItem
  | ThreadListV2ProjectFolderMoreListItem
  | ThreadListV2WorkingShelfListItem
  | ThreadListV2SnoozedShelfListItem
  | ThreadListV2SettledShelfListItem;

export function isThreadListV2ListItem(value: {
  readonly type: string;
}): value is ThreadListV2ListItem {
  return (
    value.type === "v2-thread" ||
    value.type === "v2-group" ||
    value.type === "v2-pending" ||
    value.type === "v2-custom-group" ||
    value.type === "v2-pinned-shelf" ||
    value.type === "v2-pinned-divider" ||
    value.type === "v2-project-folder" ||
    value.type === "v2-project-folder-more" ||
    value.type === "v2-working-shelf" ||
    value.type === "v2-snoozed-shelf" ||
    value.type === "v2-settled-shelf"
  );
}

/** Compare rebuilt items by content so minute ticks and partition runs do not re-render every mounted row. */
export function threadListV2ListItemsAreEqual(
  previous: ThreadListV2ListItem,
  item: ThreadListV2ListItem,
): boolean {
  switch (item.type) {
    case "v2-thread":
      return (
        previous.type === "v2-thread" &&
        previous.key === item.key &&
        previous.item.thread === item.item.thread &&
        groupRowsEqual(previous.item.outline, item.item.outline) &&
        previous.item.groupEnd === item.item.groupEnd &&
        previous.item.groupActive === item.item.groupActive &&
        previous.item.variant === item.item.variant &&
        previous.item.snoozed === item.item.snoozed &&
        previous.item.pinned === item.item.pinned &&
        previous.item.wokeAt === item.item.wokeAt &&
        previous.snoozeWakeLabelText === item.snoozeWakeLabelText &&
        previous.timeLabel === item.timeLabel &&
        previous.snoozePresetMinute === item.snoozePresetMinute &&
        previous.showTrailingDivider === item.showTrailingDivider &&
        previous.hasQueuedMessages === item.hasQueuedMessages &&
        previous.reorderSupported === item.reorderSupported &&
        previous.canMoveUp === item.canMoveUp &&
        previous.canMoveDown === item.canMoveDown
      );
    case "v2-group":
      return (
        previous.type === "v2-group" &&
        previous.sharedWakeLabelText === item.sharedWakeLabelText &&
        threadGroupHeadingsEqual(previous.heading, item.heading)
      );
    case "v2-pending":
      return (
        previous.type === "v2-pending" &&
        previous.key === item.key &&
        previous.pendingTask === item.pendingTask &&
        previous.showPendingDivider === item.showPendingDivider &&
        previous.showTrailingDivider === item.showTrailingDivider
      );
    case "v2-pinned-shelf":
      return (
        previous.type === "v2-pinned-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded
      );
    case "v2-pinned-divider":
      return previous.type === "v2-pinned-divider";
    case "v2-custom-group":
      return (
        previous.type === "v2-custom-group" &&
        previous.groupId === item.groupId &&
        previous.name === item.name &&
        previous.count === item.count &&
        previous.expanded === item.expanded
      );
    case "v2-project-folder":
    case "v2-project-folder-more":
      return projectFolderListItemsAreEqual(previous, item);
    case "v2-working-shelf":
      return (
        previous.type === "v2-working-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-snoozed-shelf":
      return (
        previous.type === "v2-snoozed-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-settled-shelf":
      return (
        previous.type === "v2-settled-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
  }
}

/** The timestamp a row renders when it shows no status label: the settle
    stamp on settled slim rows, otherwise the latest activity. Blank for
    status-labelled or woke cards and snoozed rows with a wake countdown —
    those never draw it, so their minute tick must not invalidate the cell. */
function resolveThreadListV2ItemTimeLabel(
  item: ThreadListV2Item,
  showSnoozeWakeLabel: boolean,
  resolve: MessageResolver,
): string {
  const { thread, variant, snoozed } = item;
  if (showSnoozeWakeLabel) return "";
  if (
    variant !== "slim" &&
    (resolveThreadListV2RowStatus(thread) !== "ready" ||
      item.wokeAt !== null ||
      hasUnseenCompletion(thread))
  )
    return "";
  const settledTimestamp =
    variant === "slim" && !snoozed ? resolveSettledThreadTimestamp(thread) : null;
  return relativeTime(
    settledTimestamp ?? resolveThreadActivityTimestamp(thread) ?? thread.createdAt,
    undefined,
    resolve,
  );
}

/**
 * Builds the shared mobile order: pending creations and drafts, pinned, active (with custom
 * groups), working shelf (beta), snoozed, and settled shelves.
 */
export function buildThreadListV2ListItems(input: {
  readonly items: ReadonlyArray<ThreadListV2Item>;
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  /** Fork: visible custom groups, laid out on the side of Active chosen on
      web or desktop. */
  readonly customGroups?: ReadonlyArray<CustomThreadGroup>;
  readonly collapsedGroupIds?: ReadonlySet<string>;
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
  readonly projectFolders?: ThreadListV2Layout["projectFolders"];
  readonly workingCount?: number;
  readonly workingShelfExpanded?: boolean;
  readonly workingShelfHeaderIndex?: number | null;
  readonly snoozedCount?: number;
  readonly snoozedShelfExpanded?: boolean;
  readonly snoozedShelfHeaderIndex?: number | null;
  readonly settledCount?: number;
  readonly settledShelfExpanded?: boolean;
  readonly settledShelfHeaderIndex?: number | null;
  readonly snoozeLabelNow?: string;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly pinReorderEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly activeReorderEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly workingShelfEnabled?: boolean;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly moveAvailability?: ReadonlyMap<string, ThreadMoveAvailability>;
  readonly shelfPreferencesLoading?: boolean;
  /** Search results arrive ranked across shelves; grouping them would undo the ranking. */
  readonly searching?: boolean;
  readonly groupHeadings?: ThreadListV2Layout["groupHeadings"];
  readonly resolve?: MessageResolver;
}): ThreadListV2ListItem[] {
  const resolve = input.resolve ?? m;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const headings = input.groupHeadings ?? [];
  // A Snoozed heading that shows one wake time for its rows replaces their own labels.
  const sharedWakeGroups = new Set(
    headings.flatMap(({ heading }) => (heading.sharedWakeAt !== null ? [heading.group.id] : [])),
  );
  const threadItems = input.items.map((item): ThreadListV2ListItem => {
    const snoozeWakeLabelText =
      item.snoozed &&
      item.thread.snoozedUntil != null &&
      input.snoozeLabelNow !== undefined &&
      !(item.thread.group && sharedWakeGroups.has(item.thread.group.id))
        ? snoozeWakeLabel(item.thread.snoozedUntil, { now: input.snoozeLabelNow }, resolve)
        : item.snoozed && item.thread.snoozedUntil == null
          ? UNTIL_DONE_SNOOZE_LABEL
          : undefined;
    // Put the clock on items so recycler equality limits ticks to rows displaying snooze preset times.
    const snoozePresetMinute =
      !item.snoozed &&
      input.snoozeLabelNow !== undefined &&
      (input.snoozeEnvironmentIds?.has(item.thread.environmentId) ?? true) &&
      canSnooze(item.thread)
        ? input.snoozeLabelNow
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
      type: "v2-thread",
      key: `v2-thread:${item.thread.environmentId}:${item.thread.id}`,
      item,
      snoozeWakeLabelText,
      timeLabel: resolveThreadListV2ItemTimeLabel(item, snoozeWakeLabelText !== undefined, resolve),
      snoozePresetMinute,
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
  const pendingItems = pendingTasks.map((pendingTask, index): ThreadListV2ListItem => ({
    type: "v2-pending",
    key: `v2-${pendingTask.key}`,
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
  const snoozedEnd = settledShelfHeaderIndex ?? threadItems.length;
  const workingEnd = snoozedShelfHeaderIndex ?? snoozedEnd;
  const activeEnd = workingShelfHeaderIndex ?? workingEnd;
  // Unsent drafts and queued tasks lead, as on web; pinned rows follow under their collapsible
  // header and close with the web sidebar's rule. Collapsed, only the open thread renders; during
  // a search the layout hides the header and the rows render unconditionally.
  let pinnedEnd = 0;
  while (pinnedEnd < activeEnd) {
    const item = threadItems[pinnedEnd];
    if (item?.type !== "v2-thread" || !(item.item.pinnedShelf ?? item.item.pinned)) break;
    pinnedEnd += 1;
  }
  const pinnedCount = input.pinnedCount ?? pinnedEnd;
  const pinnedShelfHeaderVisible = input.pinnedShelfHeaderVisible ?? true;
  const shelfDisabled = input.shelfPreferencesLoading === true;
  const toGroupItem = (heading: ThreadListV2GroupHeading): ThreadListV2GroupListItem => ({
    type: "v2-group",
    key: `v2-${heading.key}`,
    heading,
    sharedWakeLabelText:
      heading.sharedWakeAt !== null && input.snoozeLabelNow !== undefined
        ? snoozeWakeLabel(heading.sharedWakeAt, { now: input.snoozeLabelNow }, resolve)
        : undefined,
  });
  const section = (start: number, end: number, sections: ReadonlyArray<ThreadListSection>) =>
    withThreadGroupHeadings(threadItems, start, end, headings, sections, toGroupItem);
  const result: ThreadListV2ListItem[] = [...pendingItems];
  if (input.searching === true) {
    return withTrailingDividers([...result, ...threadItems]);
  }
  if (pinnedShelfHeaderVisible && pinnedCount > 0) {
    result.push({
      type: "v2-pinned-shelf",
      key: "v2-pinned-shelf",
      count: pinnedCount,
      expanded: input.pinnedShelfExpanded !== false,
    });
  }
  const pinnedRows = section(0, pinnedEnd, ["pinned"]);
  result.push(...pinnedRows);
  if (pinnedRows.length > 0) {
    result.push({ type: "v2-pinned-divider", key: "v2-pinned-divider" });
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
  const isSelected = (row: ThreadListV2ListItem) =>
    row.type === "v2-thread" &&
    `${row.item.thread.environmentId}:${row.item.thread.id}` === input.selectedThreadKey;
  // Fork: groups sit on the side of Active chosen on web or desktop. Every
  // group, Active included, folds the same way: rows hide while collapsed,
  // except the open thread. Without custom groups the Active header appears
  // only when it has rows, so an empty list still reads as empty.
  for (const group of threadGroupSections(customGroups)) {
    const id = group?.id ?? null;
    const rows = activeItems.filter((item) =>
      item.type === "v2-group"
        ? group === null
        : item.type === "v2-thread" && threadGroupId(item.item.thread, customGroups) === id,
    );
    if (
      rows.length === 0 &&
      (input.hideEmptyGroups === true || (group === null && customGroups.length === 0))
    )
      continue;
    const expanded =
      group === null
        ? input.activeShelfExpanded !== false
        : input.collapsedGroupIds?.has(group.id) !== true;
    result.push({
      type: "v2-custom-group",
      key: group === null ? "v2-active-header" : `v2-custom-group:${group.id}`,
      groupId: id,
      name: group?.name ?? "Active",
      count: rows.reduce((count, row) => {
        if (row.type !== "v2-group") return count + 1;
        // A collapsed group still shows its selected thread.
        return row.heading.collapsed
          ? count + row.heading.count - Number(row.heading.active)
          : count;
      }, 0),
      expanded,
    });
    result.push(
      ...(expanded
        ? rows
        : rows.filter(
            (row) =>
              isSelected(row) ||
              (row.type === "v2-thread" &&
                input.surfacesAttention?.(row.item.thread, threadGroupFold(id)) === true),
          )),
    );
  }
  if (workingShelfHeaderIndex !== null && workingCount > 0) {
    result.push({
      type: "v2-working-shelf",
      key: "v2-working-shelf",
      count: workingCount,
      expanded: input.workingShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...section(workingShelfHeaderIndex, workingEnd, ["working"]));
  }
  if (snoozedShelfHeaderIndex !== null && snoozedCount > 0) {
    result.push({
      type: "v2-snoozed-shelf",
      key: "v2-snoozed-shelf",
      count: snoozedCount,
      expanded: input.snoozedShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...section(snoozedShelfHeaderIndex, snoozedEnd, ["snoozed"]));
  }
  if (settledShelfHeaderIndex !== null && settledCount > 0) {
    result.push({
      type: "v2-settled-shelf",
      key: "v2-settled-shelf",
      count: settledCount,
      expanded: input.settledShelfExpanded !== false,
      disabled: shelfDisabled,
    });
    result.push(...section(settledShelfHeaderIndex, threadItems.length, ["settled"]));
  }
  return withTrailingDividers(result);
}

function withTrailingDividers(result: ReadonlyArray<ThreadListV2ListItem>): ThreadListV2ListItem[] {
  return result.map((entry, index) => {
    if (entry.type !== "v2-thread" && entry.type !== "v2-pending") return entry;
    const next = result[index + 1];
    const showTrailingDivider =
      next?.type === "v2-thread" || (next?.type === "v2-pending" && !next.showPendingDivider);
    return showTrailingDivider === entry.showTrailingDivider
      ? entry
      : { ...entry, showTrailingDivider };
  });
}

const sortSettledThreadsReusingLast = createMemoizedSettledThreadSorter<EnvironmentThreadShell>();

/** The environment or projects a thread list is filtered to; null lists every one. */
export interface ThreadListV2Scope {
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
}

function threadListV2ScopeThreads<T extends EnvironmentThreadShell>(
  threads: ReadonlyArray<T>,
  scope: ThreadListV2Scope,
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
export function threadListV2MovableThreads<T extends EnvironmentThreadShell>(
  threads: ReadonlyArray<T>,
  scope: ThreadListV2Scope,
): ReadonlyArray<T> {
  return withoutThreadKeys(threads, movedThreadCopyKeys(threadListV2ScopeThreads(threads, scope)));
}

export function buildThreadListV2Items(input: {
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly delegatedUnderParent?: ReadonlySet<string>;
  readonly searchQuery: string;
  readonly matchedThreadKeys?: ReadonlySet<string>;
  readonly projectTitleByKey?: ReadonlyMap<string, string>;
  readonly environmentLabelById?: ReadonlyMap<EnvironmentId, string>;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly settledLimit?: number;
  readonly now: string;
  readonly workingShelfEnabled?: boolean;
  readonly workingShelfExpanded?: boolean;
  readonly projectFolders?: ThreadListV2ProjectFolders | null;
  readonly isWorking?: (thread: EnvironmentThreadShell) => boolean;
  readonly inboxReturnAt?: (thread: EnvironmentThreadShell) => number | undefined;
  readonly snoozedShelfExpanded?: boolean;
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
}): ThreadListV2Layout {
  const now = input.now;
  const filteredThreads = threadListV2ScopeThreads(input.threads, input);
  // Only a continuation this list shows hides its moved copy; otherwise both would vanish.
  const movedCopies = movedThreadCopyKeys(filteredThreads);
  const pending =
    input.pendingOrder == null
      ? null
      : reconcilePendingThreadOrder(
          input.pendingOrder,
          getThreadListV2OrderedSection({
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
    settlementEnvironmentIds: input.settlementEnvironmentIds,
    snoozeEnvironmentIds: input.snoozeEnvironmentIds,
    queuedThreadKeys: input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined,
    workingShelfEnabled,
    sortActiveBySend: projectFolders !== null,
    isWorking: input.isWorking,
    inboxReturnAt: input.inboxReturnAt,
    sortSettled: sortSettledThreadsReusingLast,
  });

  if (foldSearchQuery(input.searchQuery).length > 0) {
    // Searching lists every match by rank across shelves, as the palette and
    // the web sidebar do, then threads listed for their messages in the
    // server's order. Each row keeps its shelf's look.
    const { titleMatches, contentMatches } = searchThreadList(
      filterSearchableThreads(partition.searchableThreads),
      input.searchQuery,
      input.matchedThreadKeys,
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
    const slim = new Set([...partition.snoozedThreads, ...partition.settledThreads]);
    const snoozedThreads = new Set(partition.snoozedThreads);
    const pinnedThreads = new Set(partition.pinnedThreads);
    const results = [...titleMatches, ...contentMatches];
    return {
      items: results.map((thread, index) => ({
        thread,
        variant: slim.has(thread) ? "slim" : "card",
        snoozed: snoozedThreads.has(thread),
        pinned: pinnedThreads.has(thread),
        wokeAt: slim.has(thread) ? null : resolveThreadListV2WokeAt(thread, { now }),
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
    settledThreads: partition.settledThreads,
    workingShelfExpanded: input.workingShelfExpanded === true,
    snoozedShelfExpanded: input.snoozedShelfExpanded === true,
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

  const items: ThreadListV2Item[] = [];
  const groupHeadings: ThreadListV2GroupHeadingPlacement[] = [];
  const push = (
    section: ThreadListSection,
    listed: ReadonlyArray<EnvironmentThreadShell>,
    shape: Pick<ThreadListV2Item, "variant" | "snoozed" | "pinned">,
    loaded: ReadonlyArray<EnvironmentThreadShell> | null = listed,
  ) => {
    // Groups cannot expand until their shelf opens.
    const grouped =
      loaded === null || shape.variant === "folder"
        ? { threads: listed, outlines: null, headings: [], ends: null, activeIds: null }
        : layoutThreadGroupSection({
            threads: listed,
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
        wokeAt: shape.variant !== "slim" ? resolveThreadListV2WokeAt(thread, { now }) : null,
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
    settledCount: shelves.settledCount,
    settledShelfHeaderIndex,
    nextSnoozeWakeAt: partition.nextSnoozeWakeAt,
    contentOnlyThreadKeys: new Set<string>(),
    groupHeadings,
  };
}

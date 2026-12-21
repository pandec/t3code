import { liveShellEnvironmentIdsAtom } from "../state/shell";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { type M, msg, useGT, useMessages, plural, part } from "gt-react";
import { restoreFocusOnThreadReenter } from "../lib/terminalFocus";
import { textDirection } from "../textDirection";
import { useSearchQueryHistoryStore } from "../searchQueryHistoryStore";
import { attachSidebarTree } from "../lib/sidebarTree";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag as moveThreadContextDragGhost,
} from "./chat/threadContextDrag";
import { useThreadGroupCatalog } from "../hooks/useThreadGroups";
import { customThreadGroupsAvailable, threadGroupId } from "@t3tools/shared/threadGroups";
import { groupMovableThreads, moveThreadsToGroup } from "~/lib/threadGroupMove";
import { openThreadGroupsDialog } from "./sidebar/threadGroupsDialogStore";
import { discardComposerDraft } from "../lib/discardComposerDraft";
import { requestCustomSnooze } from "./customSnoozeDialogStore";
import { useAtomValue } from "@effect/atom-react";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import {
  DndContext,
  useSensor,
  useSensors,
  type AutoScrollOptions,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type Modifier,
} from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  canSnooze,
  effectiveSnoozed,
  canSnoozeUntilDone,
  resolveArchiveToggleAction,
  snoozeWakeSortMs,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  asLaunchingThread,
  createFoldedAttentionTracker,
  createInboxReturnTracker,
  inboxActiveOrder,
  isThreadWorking,
} from "@t3tools/client-runtime/state/thread-inbox";
import {
  createMemoizedSettledThreadSorter,
  PROJECT_FOLDER_PREVIEW_COUNT,
  resolveThreadListSection,
  searchThreadList,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
} from "@t3tools/client-runtime/state/thread-list";
import { activeSortKeys, sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import {
  adjacentGroupMembers,
  placePinnedGroups,
  pinnedThreadsByGroup,
  threadGroupPinTargets,
} from "@t3tools/client-runtime/state/thread-groups";
import {
  filterSearchableThreads,
  nextShownOrder,
  threadSearchMatchKey,
  threadSearchSubject,
  type ShownOrder,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { findForMessageMatch, openThreadFindOnQuery } from "./chat/threadFindStore";
import {
  threadRuntimeCanArchive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  canForkConversation,
  canForkImportedSessionDriver,
} from "@t3tools/client-runtime/state/thread-fork";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedProjectKey,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  type AccentTintIntensityPercent,
  AuthOrchestrationOperateScope,
  type ContextMenuItem,
  type ContextMenuSource,
  type EnvironmentId,
  type ProjectId,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type SidebarProjectAccentColor,
  type ThreadGroup,
  type ThreadId,
} from "@t3tools/contracts";
import {
  resolveListedAncestorThreadRef,
  selectRecentArchivedThreads,
  type OlderSettledScope,
} from "@t3tools/client-runtime/state/threads";

import { clampArchivedSectionVisibleCount } from "@t3tools/contracts/settings";
import {
  ArchiveIcon,
  ChevronDownIcon,
  EyeIcon,
  EyeOffIcon,
  FolderIcon,
  FolderPlusIcon,
  GroupIcon,
  ArrowUpLeftIcon,
  InboxIcon,
  FlameIcon,
  ListFilterIcon,
  ZapIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  SquarePenIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { type AnyRouter, type HistoryState, useMatches, useRouter } from "@tanstack/react-router";

import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { isElectron } from "../env";
import { groupIconColor } from "../projectIconColors";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
  threadTraversalDirectionFromCommand,
} from "../keybindings";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { cn, isMacPlatform } from "~/lib/utils";
import { readLocalApi } from "../localApi";
import { configuredHostedAppUrl } from "../hostedPairing";
import { useSidebarPendingFileDropStore } from "../sidebarPendingFileDropStore";
import { SidebarFolderDrop } from "./sidebar/SidebarFolderDrop";
import {
  groupIconFallbacks,
  isSubfolderOfRepositoryGroup,
  pickableProjectGroups,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  buildSidebarProjectPickerEntries,
  projectGroupsSpanEnvironments,
  scopedNewThreadGroups,
  getSidebarProjectSettingsKey,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import { resolveProjectExpanded, useUiStateStore } from "../uiStateStore";
import {
  getThreadKeysToDeselectAfterDelete,
  useThreadSelectionStore,
} from "../threadSelectionStore";
import {
  canTurnThreadIntoProject,
  useMarkThreadVisited,
  useThreadActions,
} from "../hooks/useThreadActions";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useProjectPin } from "../hooks/useProjectGroupUpdate";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";
import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import { registerAdvanceToNextThread } from "../advanceToNextThread";
import { registerSettleAndAdvance, registerSnoozeAndAdvance } from "../settleAndAdvance";
import {
  PROJECT_DEFAULT_THREAD_GROUP,
  resolveThreadActionProjectRef,
  startNewThreadFromContext,
} from "../lib/chatThreadActions";
import { useAccentTintSettings, useClientSettings } from "../hooks/useSettings";
import {
  useProjectAccentColorByKey,
  useProjectAccentColorMigration,
  useProjectAccentColors,
} from "../hooks/useProjectAccentColors";
import { projectAccentTintStyle } from "../projectAccentTint";
import { namedClipboardTarget, useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { minuteTick } from "@t3tools/client-runtime/clock";
import {
  useEnvironmentIdentities,
  useConnectedEnvironmentIds,
  useEnvironmentMachines,
  useEnvironmentCatalogReady,
  usePrimaryEnvironmentId,
} from "../state/environments";
import {
  readThreadShell,
  useAllEnvironmentShellsBootstrapped,
  useDelegatedUnderParent,
  useProjects,
  useServerConfigEnvironmentIds,
  useSidebarEnvironments,
  useQuietThreadShells,
  readEnvironmentThreadGroupsEnabled,
} from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { primaryServerKeybindingsAtom } from "../state/server";
import { projectIconFallbacksByKeyAtom } from "../state/projects";
import { threadEnvironment } from "../state/threads";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../state/olderSettledShelf";
import { useThreadSearch } from "../state/queries";
import { threadTriagePermitted, useOrchestrationCommand } from "../state/use-orchestration-command";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "../state/session";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { canShareWithGuestAtom } from "./chat/guestShareAvailability";
import { openGuestShareDialog } from "./chat/guestShareDialogState";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import { canMoveThreadWorkspace, openThreadWorkspaceDialog } from "../state/threadWorkspace";
import { openThreadHandoffDialog, readCanMoveThreads } from "../state/threadHandoff";
import {
  buildThreadRouteParams,
  resolveActiveThreadRouteRef,
  resolveThreadRouteTarget,
} from "../threadRoutes";
import { formatCompactRelativeTimeLabel } from "../timestampFormat";
import {
  archivedSnapshotAtom,
  useRecentArchivedThreadSnapshots,
} from "../lib/archivedThreadsState";
import type { SidebarThreadSummary } from "../types";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  forkSidebarDefaultStoredLayout,
  resolveSidebarRowLayout,
} from "./sidebar/sidebarRowLayout";
import { ProjectEnvironmentBadge } from "./ProjectEnvironmentBadge";
import {
  buildDraftActionMenuItems,
  buildGroupMenuItems,
  buildSidebarThreadMenuItems,
  canMarkLatestRunUnread,
  joinMenuGroups,
  isThreadTriageAction,
  threadActionRequiresOperate,
  type ThreadActionMenuId,
} from "./threadActionMenu.logic";
import {
  openDraftInActivePane,
  openThreadInActivePane,
  readActivePaneThreadTarget,
} from "./thread-split/threadOpenTarget";
import { useSplitSecondaryThreadKey } from "./thread-split/SplitPaneMarker";
import { useThreadSplitStore } from "./thread-split/threadSplitStore";
import { SidebarEnvironmentFilterMenu } from "./sidebar/SidebarEnvironmentFilter";
import { resolveSidebarEmptyStateCause } from "./sidebar/sidebarEmptyState";
import type { ThreadWorkFilter } from "@t3tools/client-runtime/state/thread-active-work";
import {
  matchesSidebarActiveWorkFilter,
  useActiveWorkThreadKeys,
  useActiveWorkFolds,
  type SidebarShelfKey,
} from "./sidebar/sidebarActiveWork";
import { useSidebarEnvironmentFilter } from "./sidebar/useSidebarEnvironmentFilter";
import { closeThreadPopout, isThreadPoppedOut, threadPopoutsSupported } from "../threadPopoutStore";
import { popOutThread } from "../threadPopoutActions";
import {
  applySidebarThreadDrop,
  filterSidebarV2ListedThreads,
  filterSidebarV2VisibleThreads,
  withoutMovedThreadCopies,
  groupSidebarThreadsByProject,
  sidebarFolderExpansionKeys,
  buildBulkTitleRegenerationContextMenuItem,
  buildBulkUnpinContextMenuItem,
  deleteSelectedThreadEntries,
  isSidebarNestedLinkClick,
  isSidebarProjectScopeIsolated,
  isTrailingDoubleClick,
  orderItemsByPreferredIds,
  planSidebarGroupMove,
  threadGroupDestinations,
  planSidebarThreadDrop,
  resolveAdjacentThreadId,
  resolveSidebarSweepKeys,
  resolveSidebarDropTarget,
  dropFitsThreadGroupSystem,
  resolveSidebarDropVerb,
  resolveSidebarProjectScope,
  resolveSidebarProjectScopePhysicalKeys,
  resolveSidebarReorderableThreadKeys,
  shouldCreateNewThreadInCurrentProject,
  resolveScopedNewThreadProjectRef,
  shouldNavigateAfterThreadPark,
  shouldReleaseSidebarGroupDrop,
  isSidebarGroupMarker,
  sidebarProjectScopeSignature,
  sidebarListItemId,
  sidebarThreadKeyAtY,
  sortInboxThreadsByReturn,
  sortPinnedThreadsForSidebar,
  sortThreadsForSidebar,
  sortWorkingThreadsBySend,
  toggleSidebarProjectHidden,
  toggleSidebarProjectIsolation,
  toggleSidebarProjectSelection,
  useSnoozeWakeClock,
  threadShortcutContext,
  useThreadJumpHintsVisible,
  customGroupActiveSections,
  type SidebarListItem,
  type SidebarProjectScope,
  type SidebarSection,
} from "./Sidebar.logic";
import {
  createSidebarCollisionDetection,
  createSidebarSortingStrategy,
  restrictBelowSidebarLabel,
  restrictCarriedRowsToScrollContent,
} from "./Sidebar.drag";
import { SidebarPointerSensor } from "./Sidebar.pointer";
import { createSidebarListMotion } from "./Sidebar.motion";
import { createSidebarShiftGuard } from "./Sidebar.shiftGuard";
import { pickSnoozePreset, resolveSnoozePresets, type SnoozePreset } from "./Sidebar.snooze";
import { ProjectFavicon, type ProjectFaviconProject } from "./ProjectFavicon";
import { deriveProviderEntriesByEnvironment } from "../providerInstances";
import { useStableCallback } from "../hooks/useStableCallback";
import {
  pendingSidebarRouteReveal,
  type SidebarRouteReveal,
  useActiveRowReveal,
} from "./sidebar/routeReveal";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { titleRegenerationToast } from "./threadTitleRegenerationToast";
import { copyThreadReference } from "../lib/copyThreadReference";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { Button } from "./ui/button";
import { Menu, MenuCheckboxItem, MenuPopup, MenuTrigger } from "./ui/menu";
import { blockConfirmationShortcut, isInsideKeybindingCapture } from "../shortcuts/dispatcher";
import { SidebarContent, SidebarGroup, SidebarMenuButton, useSidebarMobile } from "./ui/sidebar";
import {
  joinableGroups,
  openThreadGroupDialog,
  ungrouped,
  useSetThreadGroups,
} from "./ThreadGroupDialog";
import {
  outlineGroupId,
  outlineSection,
  SidebarThreadGroup,
  threadGroupCollapseKey,
  useSidebarOutlines,
} from "./sidebar/SidebarThreadGroup";
import { SidebarChromeFooter, SidebarChromeHeader } from "./sidebar/SidebarChrome";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { isSidebarUtilityPage } from "./sidebar/mainAppLocation";
import { onNavigationBlocked } from "../lib/navigationBlockers";
import { DraftId, useComposerDraftStore, usePromotingDraftThreadKeys } from "../composerDraftStore";
import { useComposerHandleContext } from "../composerHandleContext";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import {
  SidebarSearchResultRow,
  SortableThreadRow,
  type SidebarProviderEntry,
  type SidebarSweepAction,
} from "./sidebar/SidebarThreadRow";
import {
  draftCardHeightRem,
  SidebarDraftBlock,
  useDraftsShelfExpanded,
  useDraftTerminalLabels,
  useSidebarDrafts,
} from "./sidebar/SidebarDraftBlock";
import {
  SidebarProjectFolderHeader,
  sidebarFolderRowId,
} from "./sidebar/SidebarProjectFolderHeader";
import {
  SidebarDragBoundary,
  SidebarSectionHeader,
  SidebarSectionPlaceholder,
  SortableSidebarMarker,
} from "./sidebar/SidebarListMarkers";
import { CollapsibleSectionHeader } from "./ui/collapsible-section-header";

declare module "@tanstack/react-router" {
  interface HistoryState {
    sidebarFileDropId?: string;
  }
}

let nextFileDropNavigationId = 0;

function sameSidebarProviderEntries(
  left: ReadonlyMap<string, SidebarProviderEntry>,
  right: ReadonlyMap<string, SidebarProviderEntry>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [instanceId, entry] of right) {
    const other = left.get(instanceId);
    if (
      other === undefined ||
      other.driverKind !== entry.driverKind ||
      other.enabled !== entry.enabled ||
      other.displayName !== entry.displayName ||
      other.accentColor !== entry.accentColor ||
      other.acpRegistryAgentId !== entry.acpRegistryAgentId ||
      other.acpRegistryIconUrl !== entry.acpRegistryIconUrl ||
      other.models !== entry.models
    ) {
      return false;
    }
  }
  return true;
}

// Fork rows and menus need only these capabilities and the active group system.
const sidebarConfigsAtom = Atom.make(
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

// Resolve providers per environment because default instance ids collide across environments.
export const sidebarProviderEntriesAtom = Atom.make((get) => {
  const providersByEnvironment = get(environmentPresentations.providersByEnvironmentAtom);
  const derived = deriveProviderEntriesByEnvironment(
    [...get(environmentPresentations.serverConfigsAtom)].map(
      ([environmentId, config]) =>
        [environmentId, providersByEnvironment.get(environmentId) ?? [], config.settings] as const,
    ),
  );
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<string, ReadonlyMap<string, SidebarProviderEntry>>>(),
  );
  const next = new Map<string, ReadonlyMap<string, SidebarProviderEntry>>();
  let changed = previous === null || previous.size !== derived.size;
  for (const [environmentId, entries] of derived) {
    const prior = previous?.get(environmentId);
    if (prior !== undefined && sameSidebarProviderEntries(prior, entries)) {
      next.set(environmentId, prior);
    } else {
      next.set(environmentId, entries);
      changed = true;
    }
  }
  return !changed && previous !== null ? previous : next;
}).pipe(Atom.withLabel("sidebar-provider-entries"));

// Most sidebar renders, such as each environment's reconnect, leave a row's props unchanged.
const MemoSortableThreadRow = memo(SortableThreadRow);

// Rows call the strategy only while dragging, so between drags one fixed strategy keeps them still.
const IDLE_SORTING_STRATEGY = () => null;

// A new strategy changes SortableContext's value, which re-renders every row. React Compiler can't
// memoize one built in the sidebar body from the derived drag order, but it memoizes one built here.
function SidebarSortableContext({
  children,
  items,
  dragging,
  enabled,
  settledOrder,
  settledExpanded,
  settledVisibleCount,
  routeThreadKey,
  snoozedThreadCount,
  foldedGroupIds,
  keepsFoldedRow,
  cardHeight,
  slimHeight,
}: Required<Parameters<typeof createSidebarSortingStrategy>[0]> & {
  children: ReactNode;
  dragging: boolean;
}) {
  const strategy = dragging
    ? createSidebarSortingStrategy({
        items,
        enabled,
        settledOrder,
        settledExpanded,
        settledVisibleCount,
        routeThreadKey,
        snoozedThreadCount,
        foldedGroupIds,
        keepsFoldedRow,
        cardHeight,
        slimHeight,
      })
    : IDLE_SORTING_STRATEGY;
  return (
    <SortableContext items={items.map(sidebarListItemId)} strategy={strategy}>
      {children}
    </SortableContext>
  );
}

const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();
const EMPTY_THREADS: readonly EnvironmentThreadShell[] = [];
const EMPTY_DRAFT_IDS: readonly DraftId[] = [];

const REVEAL_ROW_CLASS_NAME =
  "flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground aria-disabled:cursor-default";
// Keep the v2 keys so existing shelf preferences survive the v2-to-default rename.
const SETTLED_SHELF_EXPANDED_KEY = "t3code:sidebar-v2:settled-expanded";
const SNOOZED_SHELF_EXPANDED_KEY = "t3code:sidebar-v2:snoozed-expanded";
const PINNED_SHELF_EXPANDED_KEY = "t3code:sidebar-v2:pinned-expanded";
// Fork: the built-in Active group has its own header and folds like Pinned.
const ACTIVE_SHELF_EXPANDED_KEY = "t3code:sidebar-v2:active-expanded";
const COLLAPSED_GROUP_IDS_SCHEMA = Schema.Array(Schema.String);
const WORKING_SHELF_EXPANDED_KEY = "t3code:sidebar:working-expanded";
const ARCHIVED_SHELF_EXPANDED_KEY = "t3code:sidebar-v2:archived-expanded";
const ACTIVE_WORK_FILTER_KEY = "t3code:sidebar-v2:active-work-filter";
const RUNNING_FILTER_KEY = "t3code:sidebar-v2:running-filter";

const inboxReturns = createInboxReturnTracker();
const sortSettled = createMemoizedSettledThreadSorter<EnvironmentThreadShell>();
const foldedAttention = createFoldedAttentionTracker();
const customGroupFold = (id: string | null) => (id === null ? "active" : `group:${id}`);
const threadGroupFold = (section: SidebarSection, id: string) =>
  `thread-group:${threadGroupCollapseKey(section, id)}`;
const projectFolderFold = (group: SidebarProjectSnapshot) => `folder:${group.projectKey}`;

type SidebarOptimisticDrop = {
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
  // Fork: the environment filter and the project scope/hide multi-select.
  readonly environmentScope: ReadonlySet<string> | null;
  readonly environmentScopeActive: boolean;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly hiddenProjectKeys: ReadonlySet<string>;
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

const EMPTY_ORDER_KEYS: ReadonlyMap<string, string | null> = new Map();
const EMPTY_REORDERABLE_KEYS: ReadonlySet<string> = new Set();

function deriveSidebarReorderKeys(input: {
  readonly enabled: boolean;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly visibleThreads: readonly EnvironmentThreadShell[];
  readonly workingShelfEnabled: boolean;
  readonly inboxReturnAt: (thread: EnvironmentThreadShell) => number | undefined;
  readonly draggableThreadKeys: ReadonlySet<string>;
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly operableEnvironments: ReadonlySet<EnvironmentId>;
}) {
  if (!input.enabled) {
    return {
      pinnedKeysById: EMPTY_ORDER_KEYS,
      activeKeysById: EMPTY_ORDER_KEYS,
      reorderableKeys: EMPTY_REORDERABLE_KEYS,
    };
  }
  const pinnedKeysById = new Map(
    input.threads.map((thread) => [threadShellKey(thread), thread.pinOrderKey ?? null] as const),
  );
  const activeKeysById = new Map<string, string | null>(
    input.threads.map((thread) => [threadShellKey(thread), thread.activeOrderKey ?? null] as const),
  );
  for (const [thread, key] of activeSortKeys(
    input.activeThreads,
    input.workingShelfEnabled ? inboxActiveOrder(input.inboxReturnAt) : undefined,
    input.visibleThreads,
  )) {
    activeKeysById.set(threadShellKey(thread), key);
  }
  const reorderableKeys = new Set<string>();
  for (const key of input.draggableThreadKeys) {
    const thread = input.threadByKey.get(key);
    if (thread && input.operableEnvironments.has(thread.environmentId)) {
      reorderableKeys.add(key);
    }
  }
  return { pinnedKeysById, activeKeysById, reorderableKeys };
}

function scrollSidebarToTop(content: HTMLElement | null) {
  content?.closest("[data-slot=scroll-area-viewport]")?.scrollTo({ top: 0 });
}

function threadShellKey(thread: Pick<SidebarThreadSummary, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

// Thread groups list a heading before each group's first listed member. The fork's
// custom-group sections stay in place around them.
function withThreadGroupOutlines(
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
const NO_DRAGGED_ORDER: readonly string[] = [];
function resolveDraggedSettledOrder(
  drag: { readonly activeKey: string; readonly occurredAt: string },
  threadByKey: ReadonlyMap<string, EnvironmentThreadShell>,
  settledThreads: readonly EnvironmentThreadShell[],
) {
  const thread = threadByKey.get(drag.activeKey);
  if (thread === undefined) return NO_DRAGGED_ORDER;
  return sortSettledThreads([
    ...settledThreads.filter((candidate) => threadShellKey(candidate) !== drag.activeKey),
    applySidebarThreadDrop(thread, "settled", drag.occurredAt),
  ]).map(threadShellKey);
}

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

// Fork: the split's secondary thread reveals like the route. Its state rides the
// layout-owned route reveal, so drawer and Settings remounts keep it; closing the
// split forgets it, so reopening the same thread reveals again.
type SidebarRevealState = SidebarRouteReveal & { secondary?: SidebarRouteReveal };
function secondaryRouteReveal(reveal: SidebarRevealState, splitOpen: boolean): SidebarRouteReveal {
  if (!splitOpen) reveal.secondary = { observedKey: null, pendingKey: null };
  return (reveal.secondary ??= { observedKey: null, pendingKey: null });
}

function partitionSidebarThreads(input: SidebarThreadPartitionInput) {
  const {
    threads,
    environmentScope,
    environmentScopeActive,
    scopedProjectKeys,
    hiddenProjectKeys,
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
  // Subagent children live in the parent's Agents surface, not the roster. Each fork
  // filter is evaluated separately so the empty state names the filter whose
  // clearing alone would admit a row, not whichever filters are switched on.
  let admittedWithoutEnvironment = 0;
  let admittedWithoutProjects = 0;
  const admitted: EnvironmentThreadShell[] = [];
  for (const thread of filterSidebarV2ListedThreads(threads, null, delegatedUnderParent)) {
    const projectKey = `${thread.environmentId}:${thread.projectId}`;
    const passesEnvironment =
      environmentScope === null || environmentScope.has(thread.environmentId);
    const passesProjects =
      !hiddenProjectKeys.has(projectKey) &&
      (scopedProjectKeys === null || scopedProjectKeys.has(projectKey));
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
    if (passesProjects) admittedWithoutEnvironment += 1;
    if (passesEnvironment) admittedWithoutProjects += 1;
    if (passesEnvironment && passesProjects) admitted.push(thread);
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
        settled: thread.settledOverride === "settled",
        pinned: thread.pinnedAt != null,
      });
      (section === "snoozed"
        ? snoozed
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
    settledThreads: sortSettled(settled),
    visibleThreads: visible,
    snoozeNow: preciseNow,
    inboxReturnAt: inboxObservation.returnedAt,
    emptyStateCause: resolveSidebarEmptyStateCause({
      environmentScopeActive,
      projectFiltersActive: scopedProjectKeys !== null || hiddenProjectKeys.size > 0,
      admittedWithoutEnvironment,
      admittedWithoutProjects,
    }),
  };
}

// What the canonical shells say about a held drop: still in flight, landed
// (release it), or (fork) its destination group was observed.
function resolveOptimisticDropHold(input: {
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
  const canonicalSection = effectiveSnoozed(thread, { now })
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

// Build maps in a hook so the compiler can prove they are frozen and cache them.
function useSidebarLookups() {
  const projects = useProjects();
  const environments = useEnvironmentIdentities();
  const serverConfigs = useServerConfigEnvironmentIds();
  const providerEntriesByEnvironment = useAtomValue(sidebarProviderEntriesAtom);
  const projectGroups = useSidebarProjectGroups();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const projectIconFallbacksByKey = useAtomValue(projectIconFallbacksByKeyAtom(groupingSettings));
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );
  const projectDisplayNameByKey = new Map(
    projectGroups.flatMap((group) =>
      group.memberProjectRefs.map((ref) => {
        const key = `${ref.environmentId}:${ref.projectId}` as const;
        const project = projectByKey.get(key);
        return [
          key,
          project && isSubfolderOfRepositoryGroup(group.projectKey, project)
            ? project.title
            : group.displayName,
        ] as const;
      }),
    ),
  );
  return {
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
    projectIconFallbacksByKey,
  };
}

function canOperateThreads(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
  triage = false,
): boolean {
  return threads.every((thread) =>
    triage
      ? threadTriagePermitted(thread.environmentId)
      : readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
  );
}

/** Resolves a clicked id back to the shared thread action it came from, if any. */
function findThreadActionMenuId(
  items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
  value: string,
): ThreadActionMenuId | null {
  for (const item of items) {
    if (item.id === value) return item.id;
    const child = item.children?.find((candidate) => candidate.id === value);
    if (child) return child.id;
  }
  return null;
}

function checkThreadOperations(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
  triage = false,
  m: M,
): boolean {
  if (canOperateThreads(threads, triage)) return true;
  toastManager.add({
    type: "error",
    title: m(msg("Thread action unavailable")),
    description: m(msg("This connection cannot change one or more selected threads.")),
  });
  return false;
}

const SIDEBAR_DRAG_DISTANCE = 6;

// dnd-kit's 20% edge zone at full speed runs the list away while the pointer rests near the bottom.
const SIDEBAR_AUTO_SCROLL: AutoScrollOptions = { threshold: { x: 0, y: 0.05 }, acceleration: 3 };

const SIDEBAR_DRAG_LABEL_HEIGHT = 24;

// Fork: a custom group's header, or the built-in Active header. It is a drop
// target even while folded; a context click opens the group editor. Active
// carries an inbox icon and a stronger neutral tone so it never reads as a
// custom group.
function SidebarCustomGroupHeader(props: {
  marker: `custom-group:${string}` | "active-header";
  label: string;
  count: number;
  expanded: boolean;
  dragging: boolean;
  isDropTarget: boolean;
  onToggle: () => void;
  onManage: (() => void) | undefined;
}) {
  const { onManage } = props;
  const isActive = props.marker === "active-header";
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={isActive ? "sidebar-active-header" : undefined}
      className="mx-0.5 h-8"
    >
      <CollapsibleSectionHeader
        onClick={props.onToggle}
        onContextMenu={
          onManage
            ? (event) => {
                event.preventDefault();
                onManage();
              }
            : undefined
        }
        expanded={props.expanded}
        tone={props.isDropTarget ? "accent" : props.dragging || isActive ? "emphasized" : "muted"}
      >
        <span className="flex items-center gap-1.5">
          {isActive ? <InboxIcon aria-hidden className="size-3 shrink-0" /> : null}
          <span className="block max-w-48 truncate">
            {props.label}
            {props.expanded ? "" : ` (${props.count})`}
          </span>
        </span>
      </CollapsibleSectionHeader>
    </SortableSidebarMarker>
  );
}

// Fork: a row of the recent-archive shelf; opening it shows the archived thread.
const SidebarV2ArchivedRow = memo(function SidebarV2ArchivedRow(props: {
  readonly thread: EnvironmentThreadShell;
  readonly project: ProjectFaviconProject | null;
  readonly projectTitle: string | null;
  readonly projectAccentColor: SidebarProjectAccentColor | null;
  readonly accentTintIntensityPercent: AccentTintIntensityPercent;
  readonly isActive: boolean;
  readonly onOpen: (threadRef: ScopedThreadRef) => void;
  readonly onUnarchive: (threadRef: ScopedThreadRef) => void;
  readonly onContextMenu: (
    thread: EnvironmentThreadShell,
    position: { x: number; y: number },
  ) => void;
}) {
  const threadRef = scopeThreadRef(props.thread.environmentId, props.thread.id);
  const canOperateThread = useEnvironmentScope(
    props.thread.environmentId,
    AuthOrchestrationOperateScope,
  );
  return (
    <li
      className="group/v2-archived-row relative list-none"
      onContextMenu={(event) => {
        event.preventDefault();
        props.onContextMenu(props.thread, { x: event.clientX, y: event.clientY });
      }}
    >
      <button
        type="button"
        aria-current={props.isActive ? "page" : undefined}
        className={cn(
          "flex h-10 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-left text-sidebar-muted-foreground/65 outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isActive && "bg-sidebar-row-hover text-sidebar-foreground",
        )}
        style={projectAccentTintStyle(props.projectAccentColor, props.accentTintIntensityPercent)}
        onClick={() => props.onOpen(threadRef)}
      >
        {props.project ? (
          <ProjectFavicon project={props.project} className="size-3.5 shrink-0 opacity-60" />
        ) : null}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-medium">{props.thread.title}</span>
          {props.projectTitle ? (
            <span className="block truncate text-3xs text-muted-foreground/50">
              {props.projectTitle}
            </span>
          ) : null}
        </span>
        <span
          className={cn(
            "text-3xs tabular-nums text-muted-foreground/45",
            canOperateThread &&
              "group-hover/v2-archived-row:hidden group-focus-within/v2-archived-row:hidden",
          )}
        >
          {formatCompactRelativeTimeLabel(
            props.thread.archivedAt ?? props.thread.updatedAt ?? props.thread.createdAt,
          )}
        </span>
      </button>
      {canOperateThread ? (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={`Unarchive ${props.thread.title}`}
              className="pointer-events-none absolute right-1.5 top-1.5 inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 hover:text-foreground focus-visible:opacity-100 group-hover/v2-archived-row:pointer-events-auto group-hover/v2-archived-row:opacity-100 group-focus-within/v2-archived-row:pointer-events-auto group-focus-within/v2-archived-row:opacity-100"
              onClick={() => props.onUnarchive(threadRef)}
            >
              <Undo2Icon className="size-3.5" />
            </button>
          }
          label="Unarchive"
        />
      ) : null}
    </li>
  );
});

// Separate hooks cache maps independently of later Sidebar hooks and preserve dnd-kit inputs
// and row callbacks. Fork: the environment/project filters, custom groups and the foldable
// Pinned/Active shelves live here too.
const NO_LOCAL_VISITS: Readonly<Record<string, string>> = {};

function useSidebarThreads(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly environmentScope: ReadonlySet<string> | null;
  readonly environmentScopeActive: boolean;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly hiddenProjectKeys: ReadonlySet<string>;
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
    environmentScope,
    environmentScopeActive,
    scopedProjectKeys,
    hiddenProjectKeys,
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
  const liveEnvironmentIds = useAtomValue(liveShellEnvironmentIdsAtom);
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
    environmentScope,
    environmentScopeActive,
    scopedProjectKeys,
    hiddenProjectKeys,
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
  const { pinnedThreads, activeThreads, workingThreads, snoozedThreads, settledThreads } =
    partition;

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
  const visibleWorkingThreads = workingShelfExpanded
    ? workingThreads
    : routeThreadOnly(workingThreads, routeRowThreadKey, secondaryRowThreadKey);
  // Fork: Active split into custom group sections (Active itself is null),
  // in catalog placement order; without groups, Active is the only section.
  // A folded section keeps its foldedRows, and search shows every match.
  // The Active filter leaves out groups it emptied.
  const activeGroupSections = customGroupActiveSections(activeThreads, groups)
    .filter(({ group, threads }) => !activeWorkFilter || group === null || threads.length > 0)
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
    visibleWorkingThreads,
    sidebarListItemsFresh,
    orderedThreadKeys: orderedThreads.map(threadShellKey),
    threadByKey: new Map(orderedThreads.map((thread) => [threadShellKey(thread), thread] as const)),
    settledThreadKeys: new Set(settledThreads.map(threadShellKey)),
    snoozedThreadKeys: new Set(snoozedThreads.map(threadShellKey)),
    sectionByThreadKey,
    pinnedKeys: visiblePinnedThreads.map(threadShellKey),
    activeKeys: activeThreads.map(threadShellKey),
    foldedGroupIds: new Set<string | null>(
      activeShelfExpanded ? collapsedGroups : [...collapsedGroups, null],
    ),
  };
}

// Per-environment shelves (recent archive, older settled) follow the filters
// like live rows: the physical project ids left after scoping and hiding, or
// undefined (unrestricted) when no project filter applies.
function filteredProjectIdsByEnvironment(input: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly hiddenProjectKeys: ReadonlySet<string>;
}): ReadonlyMap<EnvironmentId, ProjectId[]> | undefined {
  const { environmentIds, projects, scopedProjectKeys, hiddenProjectKeys } = input;
  if (scopedProjectKeys === null && hiddenProjectKeys.size === 0) return undefined;
  const byEnvironment = new Map<EnvironmentId, ProjectId[]>();
  for (const environmentId of environmentIds) {
    byEnvironment.set(environmentId, []);
  }
  for (const project of projects) {
    const projectKey = `${project.environmentId}:${project.id}`;
    if (hiddenProjectKeys.has(projectKey)) continue;
    if (scopedProjectKeys !== null && !scopedProjectKeys.has(projectKey)) continue;
    byEnvironment.get(project.environmentId)?.push(project.id);
  }
  return byEnvironment;
}

function olderSettledScopes(
  environmentIds: ReadonlyArray<EnvironmentId>,
  projectIdsByEnvironment: ReadonlyMap<EnvironmentId, ProjectId[]> | undefined,
): ReadonlyArray<OlderSettledScope> {
  if (projectIdsByEnvironment === undefined) {
    return environmentIds.map((environmentId) => ({ environmentId, projectIds: null }));
  }
  return environmentIds.flatMap((environmentId) => {
    const projectIds = projectIdsByEnvironment.get(environmentId) ?? [];
    return projectIds.length === 0 ? [] : [{ environmentId, projectIds }];
  });
}

// Fork: the recent-archive shelf, folded by default and remembered per device
// like the snoozed shelf; the open thread keeps its row either way. A hook so
// the route key it reads stays frozen for the rest of Sidebar.
function useSidebarRecentArchive(input: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly projectIdsByEnvironment: ReadonlyMap<EnvironmentId, ProjectId[]> | undefined;
  readonly routeThreadKey: string | null;
}) {
  const { environmentIds, projectIdsByEnvironment, routeThreadKey } = input;
  const visibleCount = useClientSettings((s) =>
    clampArchivedSectionVisibleCount(s.archivedSectionVisibleCount),
  );
  const [expanded, setExpanded] = useLocalStorage(
    ARCHIVED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const { snapshots } = useRecentArchivedThreadSnapshots(
    environmentIds,
    visibleCount,
    projectIdsByEnvironment,
  );
  const recent = selectRecentArchivedThreads(snapshots, visibleCount, routeThreadKey);
  return {
    totalCount: recent.totalCount,
    expanded,
    toggleExpanded: () => setExpanded((value) => !value),
    visibleThreads: expanded
      ? recent.threads
      : recent.threads.filter((thread) => threadShellKey(thread) === routeThreadKey),
  };
}

const scrollRecentSearchIntoView = (node: HTMLElement | null) => {
  node?.scrollIntoView({ block: "nearest" });
};

const threadSearchResultId = (index: number) => `sidebar-thread-search-result-${index}`;

// Continuations that outlive a render read the open thread from the router.
function readRouteThreadKey(router: AnyRouter): string | null {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const draft =
    target?.kind === "draft"
      ? useComposerDraftStore.getState().getDraftSession(target.draftId)
      : null;
  const ref = resolveActiveThreadRouteRef(target, draft);
  return ref === null ? null : scopedThreadKey(ref);
}

// Fork: until a layout is saved, the Extras card and provider icon settings pick the default.
// Its own hook so the compiler caches the layout every row receives.
function useSidebarRowLayout() {
  const storedRowLayout = useClientSettings((settings) => settings.sidebarRowLayout);
  const compactCards = useClientSettings((settings) => settings.sidebarV2CompactCards);
  const providerIcon = useClientSettings(
    (settings) => settings.sidebarThreadProviderIconVisibility,
  );
  const defaults = forkSidebarDefaultStoredLayout({ compactCards, providerIcon });
  return resolveSidebarRowLayout(storedRowLayout, defaults);
}

export default function Sidebar({ routeReveal }: { routeReveal: SidebarRevealState }) {
  const gt = useGT();
  const messages = useMessages();
  const {
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
    projectIconFallbacksByKey,
  } = useSidebarLookups();
  const sidebarConfigs = useAtomValue(sidebarConfigsAtom);
  const delegatedUnderParent = useDelegatedUnderParent();
  const storedProjectScopeKeys = useUiStateStore((store) => store.sidebarProjectScopeKeys);
  const storedHiddenProjectKeys = useUiStateStore((store) => store.sidebarHiddenProjectKeys);
  const updateSidebarProjectFilters = useUiStateStore((store) => store.updateSidebarProjectFilters);
  // Rows read their live shell; arranging from quiet shells keeps a running
  // thread's streaming ticks from re-rendering the whole sidebar.
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const isSearchingThreads = threadSearchQuery.trim().length > 0;
  const clearSearchHistoryRef = useRef<HTMLButtonElement>(null);
  const [searchFocused, setSearchFocused] = useState(false);
  const recentSearches = useSearchQueryHistoryStore((state) => state.queries);
  const showRecentSearches = searchFocused && !isSearchingThreads && recentSearches.length > 0;
  const showThreadList = !isSearchingThreads && !showRecentSearches;
  const threads = useQuietThreadShells(isSearchingThreads);
  const promotingDraftThreadKeys = usePromotingDraftThreadKeys();
  const listedThreads =
    promotingDraftThreadKeys.length === 0
      ? threads
      : threads.map((thread) =>
          promotingDraftThreadKeys.includes(threadShellKey(thread))
            ? asLaunchingThread(thread)
            : thread,
        );
  // Fork: custom thread groups. Headers appear only while the catalog has groups.
  const customGroups = useThreadGroupCatalog();
  const hasCustomGroups = customGroups.groups.length > 0;
  const threadGroupsButton = useClientSettings((s) => s.sidebarThreadGroupsButton);
  const allEnvironmentShellsBootstrapped = useAllEnvironmentShellsBootstrapped();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const composerRef = useComposerHandleContext();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  // Accents are server settings, merged across every connected environment —
  // that is what makes them reach the mobile app and other machines.
  const projectAccentColors = useProjectAccentColors();
  // Whether those accents tint rows, and how strongly, is a per-client choice.
  const accentTint = useAccentTintSettings();
  useProjectAccentColorMigration(projects);
  const hideSettleButton = useClientSettings((s) => s.sidebarHideSettleButton);
  const projectFilterRowRef = useRef<HTMLDivElement>(null);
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
  const activeWorkFilter = workFilter !== null;
  const toggleWorkFilter = (filter: ThreadWorkFilter) => {
    const enable = workFilter !== filter;
    setActiveWorkFilter(enable && filter === "active");
    setRunningFilter(enable && filter === "running");
  };
  const clearWorkFilter = () => {
    setActiveWorkFilter(false);
    setRunningFilter(false);
  };
  const newThreadButtonInProjectRow = useClientSettings(
    (s) => s.sidebarV2NewThreadButtonInProjectRow,
  );
  const providerIconVisibility = useClientSettings((s) => s.sidebarThreadProviderIconVisibility);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const boringSidebarEnabled = useClientSettings((s) => s.boringSidebarEnabled);
  // Folders already separate the work, so boring mode has no Working shelf.
  const workingShelfEnabled =
    useClientSettings((s) => s.sidebarWorkingShelfEnabled) && !boringSidebarEnabled;
  const threadPopoutWindowsEnabled = useClientSettings((s) => s.threadPopoutWindowsEnabled);
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const {
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    confirmAndUnpinThread,
    requestThreadGroupUnpinConfirmation,
    requestThreadsUnpinConfirmation,
    setThreadActiveMark,
    turnThreadIntoProject,
    reorderPinnedThread,
    reorderActiveThread,
    setThreadCustomGroup,
    markThreadUnread,
    attemptArchiveThread,
    deleteThread,
    forkThread,
    unarchiveThread,
    confirmAndDeleteThread,
  } = useThreadActions();
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const regenerateThreadTitle = useOrchestrationCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const setThreadGroup = useOrchestrationCommand(threadEnvironment.setGroup, {
    reportFailure: false,
  });
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard<{ path: string }>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to copy path`,
          description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
        }),
      );
    },
  });
  const { copyToClipboard: copyBranchToClipboard } = useCopyToClipboard<{ branch: string }>({
    target: {
      target: "branch name",
      unavailableMessage: msg("Clipboard API is unavailable while copying branch name."),
      failureMessage: msg("Failed to copy branch name to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to copy branch`,
          description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
        }),
      );
    },
  });
  const { copyToClipboard: copyThreadIdToClipboard } = useCopyToClipboard<{ threadId: ThreadId }>({
    target: namedClipboardTarget("thread ID"),
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to copy thread ID`,
          description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
        }),
      );
    },
  });
  const [projectScopeMenuOpen, setProjectScopeMenuOpen] = useState(false);
  const manualProjectOrder = useClientSettings(
    (settings) => settings.sidebarProjectSortOrder === "manual",
  );
  const folderRowsMultiline = useClientSettings((settings) => settings.boringSidebarMultilineRows);
  const groupTintEnabled = useClientSettings((settings) => settings.sidebarThreadGroupTint);
  const newThreadContext = useHandleNewThread();
  const openAddProjectCommandPalette = () => {
    if (isMobile) setOpenMobile(false);
    openCommandPalette({ open: "add-project" });
  };
  // The environment filter needs the presentation records and catalog readiness.
  const environmentsReady = useEnvironmentCatalogReady();
  const sidebarEnvironments = useSidebarEnvironments();
  // Row callbacks capture only the handler; the rest of the context changes with the route.
  const { handleNewThread } = newThreadContext;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const toggleThreadSelection = useThreadSelectionStore((s) => s.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((s) => s.rangeSelectTo);
  const acknowledgeWoke = useMarkThreadVisited();
  // A Settings or Usage modal keeps the thread behind it current.
  const routeTarget = useShownThreadRouteTarget().shownTarget;
  // Read matches, not location, so this agrees with the params routeTarget reads.
  const routeUtilityPathname = useMatches({
    select: (matches) =>
      matches.find((match) => isSidebarUtilityPage(match.pathname))?.pathname ?? null,
  });
  const routeDraftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const routeDraftRedirect = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getPromotedDraftRedirect(routeTarget.draftId) : null,
  );
  const routeThreadRef = resolveActiveThreadRouteRef(
    routeTarget,
    routeDraftThread,
    routeDraftRedirect,
  );
  // oxlint-disable-next-line typescript/no-unnecessary-template-expression -- The React Compiler needs a primitive key to cache the sorting strategy and row callbacks.
  const routeThreadKey = routeThreadRef ? `${scopedThreadKey(routeThreadRef)}` : null;
  const sidebarContentRef = useRef<HTMLDivElement | null>(null);
  const routeRowThreadKey =
    routeThreadRef === null
      ? null
      : scopedThreadKey(resolveListedAncestorThreadRef(routeThreadRef, threads));
  // The open draft's first send names its thread in place; a finalized draft reached by
  // navigation resolves through its redirect instead, and still reveals.
  const routeKeyInPlace = routeDraftThread?.promotedTo != null;
  // An unsent draft or a utility page such as Pull Requests lists no row but is
  // still a route, so returning to the previous thread counts as a new route;
  // null is left for Settings' gap.
  const routeRevealKey =
    routeRowThreadKey ??
    (routeTarget?.kind === "draft"
      ? `draft:${routeTarget.draftId}`
      : routeUtilityPathname === null
        ? null
        : `page:${routeUtilityPathname}`);
  const splitSecondaryKey = useSplitSecondaryThreadKey();
  const splitOpen = useThreadSplitStore((state) => state.secondaryRef !== null);
  const splitSecondaryRef = useThreadSplitStore((state) =>
    state.splitMounted ? state.secondaryRef : null,
  );
  const focusedSecondaryRef = useThreadSplitStore((state) =>
    state.splitMounted && state.activePaneId === "secondary" ? state.secondaryRef : null,
  );
  const secondaryRowThreadKey =
    splitSecondaryRef === null
      ? null
      : scopedThreadKey(resolveListedAncestorThreadRef(splitSecondaryRef, threads));
  // A secondary sharing the routed row (a side chat beside its parent) reveals through it.
  const secondaryRevealKey =
    secondaryRowThreadKey === routeRowThreadKey ? null : secondaryRowThreadKey;
  const secondaryReveal = secondaryRouteReveal(routeReveal, splitOpen);

  const environmentMachineById = useEnvironmentMachines();
  const projectGroupsRef = useRef(projectGroups);
  const resolvedProjectScopeKeysRef = useRef<SidebarProjectScope>(null);
  const listMotionRef = useRef<ReturnType<typeof createSidebarListMotion> | null>(null);
  const shiftGuardRef = useRef<ReturnType<typeof createSidebarShiftGuard> | null>(null);
  const projectAccentColorByKey = useProjectAccentColorByKey(projectGroups);

  // Project visibility is persisted because /settings routes temporarily unmount
  // the sidebar, and because a reload must not silently widen the view. Scope
  // and hidden keys are mutually exclusive; each interaction writes both lists
  // together so the latest click wins without stale overlap.
  const projectScopeKeys: SidebarProjectScope =
    storedProjectScopeKeys === null ? null : new Set(storedProjectScopeKeys);
  const hiddenProjectKeys = new Set(storedHiddenProjectKeys);
  const showProjectEnvironments = projectGroupsSpanEnvironments(projectGroups);
  const scopeGroups = pickableProjectGroups(projectGroups);
  const scopedProjectGroups =
    projectScopeKeys === null
      ? []
      : projectGroups.filter((project) => projectScopeKeys.has(project.projectKey));
  const singleScopedProjectGroup =
    projectScopeKeys?.size === 1 && scopedProjectGroups.length === 1
      ? scopedProjectGroups[0]!
      : null;
  const resolvedProjectScopeKeys = resolveSidebarProjectScope(projectGroups, projectScopeKeys);
  const chosenScopedProjectKeys = resolveSidebarProjectScopePhysicalKeys(
    projectGroups,
    resolvedProjectScopeKeys,
  );
  const resolvedHiddenProjectKeys =
    resolveSidebarProjectScope(projectGroups, hiddenProjectKeys) ?? new Set<string>();
  const chosenHiddenProjectKeys =
    resolveSidebarProjectScopePhysicalKeys(projectGroups, resolvedHiddenProjectKeys) ??
    new Set<string>();
  // A route reveal clears whichever fork filter (project multi-select, hidden
  // projects, environments) hides the opened thread. Render decides, so the new
  // route's first frame already lists the row; its ref callback scrolls to it.
  const revealPendingKeys = [
    pendingSidebarRouteReveal(routeReveal, routeRevealKey, routeKeyInPlace),
    pendingSidebarRouteReveal(secondaryReveal, secondaryRevealKey),
  ];
  // Search results replace the thread list; the reveal waits for it to return.
  const revealThreads = !showThreadList
    ? []
    : threads.filter(
        (candidate) =>
          revealPendingKeys.includes(threadShellKey(candidate)) &&
          filterSidebarV2VisibleThreads([candidate], null, delegatedUnderParent).length === 1,
      );
  const revealClearsProjects = revealThreads.some((revealThread) => {
    const revealProjectKey = `${revealThread.environmentId}:${revealThread.projectId}`;
    return (
      chosenHiddenProjectKeys.has(revealProjectKey) ||
      (chosenScopedProjectKeys !== null && !chosenScopedProjectKeys.has(revealProjectKey))
    );
  });
  const scopedProjectKeys = revealClearsProjects ? null : chosenScopedProjectKeys;
  // Boring mode folds active threads into the scoped projects' folders, or every project's.
  const folderScope = revealClearsProjects ? null : resolvedProjectScopeKeys;
  const folderProjectGroups =
    folderScope === null
      ? // An archived project keeps a folder for its active threads, below the rest.
        [...scopeGroups, ...projectGroups.filter((project) => project.archived)]
      : projectGroups.filter((project) => folderScope.has(project.projectKey));
  const hiddenPhysicalProjectKeys = revealClearsProjects
    ? new Set<string>()
    : chosenHiddenProjectKeys;
  const environmentFilter = useSidebarEnvironmentFilter({
    environments: sidebarEnvironments,
    environmentsReady,
    primaryEnvironmentId,
    threads,
    hiddenProjectKeys: hiddenPhysicalProjectKeys,
    scopedProjectKeys,
    // Every filter that can independently empty the list belongs here, or the
    // environment message claims a result it did not cause and its button
    // clears the wrong thing.
    shellsBootstrapped: allEnvironmentShellsBootstrapped,
  });
  const revealClearsEnvironment = revealThreads.some(
    (revealThread) =>
      environmentFilter.resolvedScope !== null &&
      !environmentFilter.resolvedScope.has(revealThread.environmentId),
  );
  const environmentScope = revealClearsEnvironment ? null : environmentFilter.resolvedScope;
  const selectAllEnvironments = environmentFilter.selectAll;
  // The widened filters outlive the reveal, so they are written back. Route
  // changes arrive from history, links and the palette, and only this component
  // holds the filters that decide a widening.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the filter widening a route reveal decided during render.
  useEffect(() => {
    if (revealClearsProjects) {
      updateSidebarProjectFilters(() => ({ scopeKeys: null, hiddenProjectKeys: [] }));
    }
    if (revealClearsEnvironment) selectAllEnvironments();
  }, [
    revealClearsEnvironment,
    revealClearsProjects,
    selectAllEnvironments,
    updateSidebarProjectFilters,
  ]);
  const revealActiveRow = useActiveRowReveal(routeReveal, routeRevealKey, routeKeyInPlace);
  const [departingThreadKey, setDepartingThreadKey] = useState<string | null>(null);
  if (departingThreadKey !== null && departingThreadKey !== routeThreadKey) {
    setDepartingThreadKey(null);
  }
  const departRouteThread = (threadKey: string) => setDepartingThreadKey(threadKey);
  const stayOnRouteThread = (threadKey: string) =>
    setDepartingThreadKey((current) => (current === threadKey ? null : current));
  const revealSecondaryRow = useActiveRowReveal(secondaryReveal, secondaryRevealKey);
  const rowLayout = useSidebarRowLayout();
  const projectIdsByEnvironment = filteredProjectIdsByEnvironment({
    environmentIds: environmentFilter.environmentIds,
    projects,
    scopedProjectKeys,
    hiddenProjectKeys: hiddenPhysicalProjectKeys,
  });
  const recentArchive = useSidebarRecentArchive({
    environmentIds: environmentFilter.environmentIds,
    projectIdsByEnvironment,
    routeThreadKey,
  });
  // The viewport outlives the filter and does not anchor, so a new list starts at the top.
  const changeProjectFilters = (update: Parameters<typeof updateSidebarProjectFilters>[0]) => {
    updateSidebarProjectFilters(update);
    scrollSidebarToTop(sidebarContentRef.current);
  };
  const selectProjectScope = (scopeKey: string) => {
    changeProjectFilters((current) => {
      const next = toggleSidebarProjectSelection(
        {
          scope: resolveSidebarProjectScope(
            projectGroups,
            current.scopeKeys === null ? null : new Set(current.scopeKeys),
          ),
          hidden: new Set(current.hiddenProjectKeys),
        },
        scopeKey,
      );
      return {
        scopeKeys: next.scope === null ? null : [...next.scope],
        hiddenProjectKeys: [...next.hidden],
      };
    });
  };
  const toggleProjectHidden = (scopeKey: string) => {
    changeProjectFilters((current) => {
      const storedScope = current.scopeKeys === null ? null : new Set(current.scopeKeys);
      const isHiding = !current.hiddenProjectKeys.includes(scopeKey);
      const next = toggleSidebarProjectHidden(
        {
          scope: isHiding ? resolveSidebarProjectScope(projectGroups, storedScope) : storedScope,
          hidden: new Set(current.hiddenProjectKeys),
        },
        scopeKey,
      );
      return {
        scopeKeys: next.scope === null ? null : [...next.scope],
        hiddenProjectKeys: [...next.hidden],
      };
    });
  };
  const clearProjectFilters = () =>
    changeProjectFilters(() => ({ scopeKeys: null, hiddenProjectKeys: [] }));
  // The thread menu's "Filter by project" over the persisted multi-select:
  // isolate this project, or return to all projects when it is already alone.
  const isolateProjectScope = (scopeKey: string) => {
    changeProjectFilters((current) => {
      const next = toggleSidebarProjectIsolation(
        {
          scope: resolveSidebarProjectScope(
            projectGroups,
            current.scopeKeys === null ? null : new Set(current.scopeKeys),
          ),
          hidden: new Set(current.hiddenProjectKeys),
        },
        scopeKey,
      );
      return {
        scopeKeys: next.scope === null ? null : [...next.scope],
        hiddenProjectKeys: [...next.hidden],
      };
    });
  };
  // Keyed on the stored intent, not the resolved scope: clearing the selection
  // and collapsing the settled tail answer "the user changed the filter", and
  // an environment reconnecting must not wipe staged bulk work. Bulk actions
  // already ignore selected keys whose rows are not rendered.
  const projectFilterSignature = `${sidebarProjectScopeSignature(projectScopeKeys)}|hidden:${JSON.stringify(
    [...hiddenProjectKeys].toSorted(),
  )}`;
  // The menu stays open across clicks now that it multi-selects, and
  // projectGroups is activity-sorted, so a background thread update would
  // reorder rows under the pointer mid-selection. Freeze the order while the
  // popup is open; projects added or removed meanwhile still appear.
  const [openProjectScopeOrder, setOpenProjectScopeOrder] = useState(projectGroups);
  const handleProjectScopeMenuOpenChange = (open: boolean) => {
    if (open) setOpenProjectScopeOrder(projectGroups);
    setProjectScopeMenuOpen(open);
  };
  const menuProjectGroups = (() => {
    if (!projectScopeMenuOpen) return projectGroups;
    const frozenRank = new Map(
      openProjectScopeOrder.map((project, index) => [project.projectKey, index] as const),
    );
    return projectGroups
      .map((project, index) => ({
        project,
        rank: frozenRank.get(project.projectKey) ?? frozenRank.size + index,
      }))
      .toSorted((left, right) => left.rank - right.rank)
      .map((entry) => entry.project);
  })();
  // The trigger has one line of sidebar width, so a multi-project scope shows
  // only a count. The names still have to reach a screen reader and a hover,
  // otherwise the current filter is unreadable without opening the menu.
  const unavailableProjectCount =
    projectScopeKeys === null ? 0 : projectScopeKeys.size - scopedProjectGroups.length;
  const hiddenProjectGroups = projectGroups.filter((project) =>
    hiddenProjectKeys.has(project.projectKey),
  );
  const unavailableHiddenProjectCount = hiddenProjectKeys.size - hiddenProjectGroups.length;
  const projectScopeLabel =
    projectScopeKeys === null
      ? hiddenProjectKeys.size === 0
        ? "All projects"
        : `${hiddenProjectKeys.size} ${hiddenProjectKeys.size === 1 ? "project" : "projects"} hidden`
      : unavailableProjectCount === projectScopeKeys.size
        ? `${projectScopeKeys.size} ${projectScopeKeys.size === 1 ? "project" : "projects"} unavailable`
        : (singleScopedProjectGroup?.displayName ?? `${projectScopeKeys.size} projects`);
  const projectScopeDetailParts = [
    ...scopedProjectGroups.map((project) => project.displayName),
    ...(unavailableProjectCount > 0
      ? [
          `${unavailableProjectCount} ${
            unavailableProjectCount === 1 ? "project" : "projects"
          } unavailable`,
        ]
      : []),
  ];
  const hiddenProjectDetailParts = [
    ...hiddenProjectGroups.map((project) => project.displayName),
    ...(unavailableHiddenProjectCount > 0 ? [`${unavailableHiddenProjectCount} unavailable`] : []),
  ];
  const projectScopeDetail =
    projectScopeKeys === null && hiddenProjectKeys.size > 0
      ? `${projectScopeLabel}: ${hiddenProjectDetailParts.join(", ")}`
      : singleScopedProjectGroup === null &&
          projectScopeKeys !== null &&
          scopedProjectGroups.length > 0
        ? `${projectScopeLabel}: ${projectScopeDetailParts.join(", ")}`
        : projectScopeLabel;
  const routeDraftIdForRows = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const draftTerminalLabels = useDraftTerminalLabels();
  // Project and environment filter changes drop the selection: rows selected
  // under the previous view may now be hidden, and bulk actions must never
  // count or touch invisible rows.
  const selectionFilterSignature = `${environmentFilter.signature}\0${projectFilterSignature}`;
  const clearedSelectionFilterRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the selection store when a project or environment filter changes the listed rows.
  useEffect(() => {
    if (clearedSelectionFilterRef.current === selectionFilterSignature) return;
    clearedSelectionFilterRef.current = selectionFilterSignature;
    clearSelection();
  }, [clearSelection, selectionFilterSignature]);

  const openProjectSettings = useStableCallback(
    (projectGroup: SidebarProjectSnapshot, projectRef?: ScopedProjectRef) => {
      if (isMobile) {
        setOpenMobile(false);
      }
      void router.navigate({
        to: "/projects/$projectKey",
        params: {
          projectKey: getSidebarProjectSettingsKey(
            projectGroup,
            projectGroupingSettings,
            projects,
            projectRef,
          ),
        },
      });
    },
  );
  const { canPinProjectGroup: canPinProject, setProjectGroupPinned } = useProjectPin();
  const handleProjectSettings = useStableCallback(
    (
      event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLElement>,
      projectGroup: SidebarProjectSnapshot,
    ) => {
      event.preventDefault();
      event.stopPropagation();
      setProjectScopeMenuOpen(false);
      openProjectSettings(projectGroup);
    },
  );
  // Fork: never create outside the active project, hidden-project, or environment filters.
  const isProjectRefVisible = (projectRef: ScopedProjectRef) => {
    const projectKey = scopedProjectKey(projectRef);
    return (
      (environmentScope === null || environmentScope.has(projectRef.environmentId)) &&
      (scopedProjectKeys === null || scopedProjectKeys.has(projectKey)) &&
      !hiddenPhysicalProjectKeys.has(projectKey)
    );
  };
  const startThreadInProjectFolder = useStableCallback((group: SidebarProjectSnapshot) => {
    const [entry] = buildSidebarProjectPickerEntries({
      groups: [group],
      isVisible: isProjectRefVisible,
      preferredProjectRef: resolveThreadActionProjectRef({
        ...newThreadContext,
        activeThread: newThreadContext.activeThread ?? undefined,
      }),
    });
    // Archived folders have no picker entry. Keep their representative only when visible.
    const target =
      entry?.targetProject ??
      (isProjectRefVisible(scopeProjectRef(group.environmentId, group.id)) ? group : null);
    if (!target) return;
    if (isMobile) setOpenMobile(false);
    void handleNewThread(scopeProjectRef(target.environmentId, target.id), {
      customGroupId: PROJECT_DEFAULT_THREAD_GROUP,
    });
  });
  const handleProjectFolderContextMenu = useStableCallback(
    (
      group: SidebarProjectSnapshot,
      position: { x: number; y: number },
      source: ContextMenuSource,
    ) => {
      const api = readLocalApi();
      if (!api) return;
      void (async () => {
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              { id: "new-thread", label: gt`New thread` },
              { id: "copy-path", label: gt`Copy path` },
              ...(canPinProject(group)
                ? [
                    group.pinned
                      ? { id: "unpin", label: gt`Unpin project`, icon: "pin-off" }
                      : { id: "pin", label: gt`Pin project`, icon: "pin" },
                  ]
                : []),
              { id: "project-settings", label: gt`Project settings`, icon: "settings" },
            ],
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "new-thread":
            startThreadInProjectFolder(group);
            return;
          case "copy-path":
            copyPathToClipboard(group.workspaceRoot, { path: group.workspaceRoot });
            return;
          case "pin":
          case "unpin":
            setProjectGroupPinned(group, clicked.value === "pin");
            return;
          case "project-settings":
            openProjectSettings(group);
            return;
        }
      })();
    },
  );

  // Keep a dropped row at its destination while its server applies the
  // lifecycle command and any order-key writes. The next pickup waits for
  // this hold so a second drop cannot replace an unconfirmed placement.
  const [optimisticDrop, setOptimisticDrop] = useState<SidebarOptimisticDrop | null>(null);
  const threadSearchInputRef = useRef<HTMLInputElement>(null);
  const [searchHighlightKey, setSearchHighlightKey] = useState<string | null>(null);
  const [scrollActiveSearchResult, setScrollActiveSearchResult] = useState(true);
  const [isKeyboardSearchHighlight, setIsKeyboardSearchHighlight] = useState(false);
  const [renamingThreadRef, setRenamingThreadRef] = useState<ScopedThreadRef | null>(null);
  const canOperateRenamingThread = useEnvironmentScope(
    renamingThreadRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  // Losing operate access cancels the rename without committing the title, so
  // the editor does not return and take focus when access comes back.
  if (renamingThreadRef !== null && !canOperateRenamingThread) setRenamingThreadRef(null);
  const renamingThreadKey =
    renamingThreadRef !== null && canOperateRenamingThread
      ? scopedThreadKey(renamingThreadRef)
      : null;
  const [renamingTitle, setRenamingTitle] = useState("");
  const renamingOriginalTitleRef = useRef("");
  const settlingThreadKeysRef = useRef(new Set<string>());
  const queuePendingFileDrop = useSidebarPendingFileDropStore((s) => s.queuePendingFileDrop);
  const clearPendingFileDrop = useSidebarPendingFileDropStore((s) => s.clearPendingFileDrop);
  const threadListRef = useRef<HTMLUListElement | null>(null);
  const searchResultsListRef = useRef<HTMLUListElement | null>(null);
  // Fork: drag previews size rows in px from the root font size, read when the
  // list mounts.
  const [sidebarRemSize, setSidebarRemSize] = useState(16);
  const dragLabelOffsetRef = useRef(0);
  const dragCarriedRef = useRef<{ height: number; contentHeight: number } | null>(null);
  const [dragState, setDragState] = useState<{
    readonly activeKey: string;
    readonly activeSection: SidebarSection;
    readonly occurredAt: string;
    readonly activationY: number | null;
    readonly targetSection: SidebarSection | null;
    /** The group the dragged thread would join or stay in. */
    readonly targetGroup: string | null;
    /** Fork: custom group under the pointer (null: Active). */
    readonly targetCustomGroupId: string | null;
    readonly contextDrag: boolean;
    /** How far drop hints and a row turning into a card can reach past the list end. */
    readonly reach: number;
  } | null>(null);
  const dragSensorRef = useRef<SidebarPointerSensor | null>(null);
  const contextDragKeyRef = useRef<string | null>(null);
  const folderMoveRowRef = useRef<HTMLElement | null>(null);
  const dragScrollRef = useRef<{
    readonly viewport: Element;
    readonly top: number;
    readonly labelHeight: number;
    outside: boolean;
  } | null>(null);
  const [draggedProjectKey, setDraggedProjectKey] = useState<string | null>(null);
  const draggedProject =
    draggedProjectKey === null
      ? undefined
      : projectGroups.find((group) => group.projectKey === draggedProjectKey);
  const dropProject = useStableCallback((target: SidebarProjectSnapshot) => {
    if (!draggedProject) return;
    useUiStateStore
      .getState()
      .reorderProjects(
        projectGroups,
        projectGroups.indexOf(draggedProject),
        projectGroups.indexOf(target),
      );
    setDraggedProjectKey(null);
  });
  const snoozingThreadKeysRef = useRef(new Set<string>());
  const removeFromSelection = useThreadSelectionStore((s) => s.removeFromSelection);
  const connectedEnvironmentIds = useConnectedEnvironmentIds().filter(
    (id) => environmentScope === null || environmentScope.has(id),
  );
  const searchEnvironmentLabels =
    environmentLabelById.size > 1
      ? Object.fromEntries(
          connectedEnvironmentIds.flatMap((environmentId) => {
            const label = environmentLabelById.get(environmentId);
            return label === undefined ? [] : [[environmentId, label]];
          }),
        )
      : undefined;
  const threadSearch = useThreadSearch(connectedEnvironmentIds, threadSearchQuery, {
    ...(scopedProjectKeys === null || projectIdsByEnvironment === undefined
      ? {}
      : { projectIdsByEnvironment: Object.fromEntries(projectIdsByEnvironment) }),
    ...(searchEnvironmentLabels === undefined
      ? {}
      : { environmentLabels: searchEnvironmentLabels }),
  });
  const {
    pinnedThreads,
    draggableThreadKeys,
    activeThreads,
    workingThreads,
    snoozedThreads,
    settledThreads,
    snoozeNow,
    emptyStateCause,
    searchableThreads,
    collapsedGroups,
    toggleCustomGroup,
    expandCustomGroup,
    settledVisibleCount,
    settledCount,
    olderSettledShelf,
    olderSettledFailed,
    hiddenSettledCount,
    showMoreSettled,
    settledShelfExpanded,
    toggleSettledShelf,
    snoozedShelfExpanded,
    toggleSnoozedShelf,
    pinnedShelfExpanded,
    togglePinnedShelf,
    workingShelfExpanded,
    toggleWorkingShelf,
    activeShelfExpanded,
    toggleActiveShelf,
    expandActiveShelf,
    projectFolders,
    toggleProjectFolder,
    toggleProjectFolderShowAll,
    renderedSettledThreads,
    sidebarListItemsFresh: customGroupListItems,
    visiblePinnedThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
    orderedThreadKeys: allOrderedThreadKeys,
    threadByKey,
    settledThreadKeys,
    snoozedThreadKeys,
    sectionByThreadKey,
    pinnedKeys,
    activeKeys,
    foldedGroupIds,
    visibleThreads,
    inboxReturnAt,
  } = useSidebarThreads({
    threads: listedThreads,
    environmentScope,
    environmentScopeActive: !revealClearsEnvironment && environmentFilter.scope !== null,
    scopedProjectKeys,
    hiddenProjectKeys: hiddenPhysicalProjectKeys,
    delegatedUnderParent,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    workingShelfEnabled,
    workFilter,
    routeRowThreadKey,
    departingThreadKey,
    secondaryRowThreadKey,
    // The settled tail restarts whenever a project or environment filter changes.
    settledResetKey: `${projectFilterSignature}:${environmentFilter.signature}:${workFilter}`,
    isSearchingThreads,
    groups: customGroups.groups,
    // Older settled pages hold no live or marked threads.
    olderSettledScopes: activeWorkFilter
      ? []
      : olderSettledScopes(environmentFilter.environmentIds, projectIdsByEnvironment),
    folderGroups: boringSidebarEnabled ? folderProjectGroups : null,
    keepEmptyFolders: (group) => folderScope !== null || (group.pinned && !group.archived),
  });
  const hasProjectFolders = projectFolders !== null && projectFolders.length > 0;
  const { draftIds, routeDraftComposer } = useSidebarDrafts(
    scopedProjectKeys,
    routeDraftIdForRows,
    draftTerminalLabels,
    {
      scopedEnvironmentIds: environmentFilter.resolvedScope,
      hiddenProjectKeys: hiddenPhysicalProjectKeys,
    },
  );
  const showEmptyState =
    showThreadList &&
    draftIds.length === 0 &&
    !hasProjectFolders &&
    pinnedThreads.length +
      activeThreads.length +
      workingThreads.length +
      snoozedThreads.length +
      settledCount ===
      0 &&
    (activeWorkFilter || recentArchive.totalCount === 0);
  const setThreadGroups = useSetThreadGroups();
  // Fork: a collapsed thread group keeps the rows a folded section keeps: both panes' threads,
  // bolted threads and threads that started needing the user since its last toggle.
  const threadGroupKeptKeys = new Set(
    listedThreads.flatMap((thread) => {
      const key = threadShellKey(thread);
      const section = sectionByThreadKey.get(key);
      return key === routeRowThreadKey ||
        key === secondaryRowThreadKey ||
        (thread.group != null &&
          section !== undefined &&
          foldedAttention.surfaces(thread, threadGroupFold(section, thread.group.id)))
        ? [key]
        : [];
    }),
  );
  const { outlines, groupOutlines, groupOutlinesByGroup, toggleGroup, orderedThreadKeys } =
    useSidebarOutlines({
      sections: [
        ["pinned", visiblePinnedThreads],
        ["active", projectFolders === null ? activeThreads : []],
        ["working", workingShelfExpanded ? visibleWorkingThreads : []],
        ["snoozed", snoozedShelfExpanded ? visibleSnoozedThreads : []],
        ["settled", settledShelfExpanded ? renderedSettledThreads : []],
      ],
      routeKey: routeRowThreadKey,
      keptKeys: threadGroupKeptKeys,
      threadKeys: allOrderedThreadKeys,
      settledThreads,
      loadedThreads: threads,
    });
  const pinnedByGroup = pinnedThreadsByGroup(threads);
  const groupPinTargets = (outline: Parameters<typeof SidebarThreadGroup>[0]["outline"]) =>
    threadGroupPinTargets(
      { section: outline.section, groupId: outline.group.id },
      outline.members,
      pinnedByGroup,
    );
  const sidebarListItemsFresh = withThreadGroupOutlines(
    customGroupListItems,
    outlines,
    threadGroupKeptKeys,
  );
  // Thread shells update on every streamed event without moving rows. Keep the
  // list's identity until its order changes, so the sorting strategy, the
  // sortable context and every sortable row stay memoized meanwhile. Fork: a
  // row's custom group is part of its slot.
  const sidebarListItemsKey = sidebarListItemsFresh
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
  const [sidebarListItemsState, setSidebarListItems] = useState(sidebarListItemsFresh);
  const [sidebarListItemsKeyState, setSidebarListItemsKeyState] = useState(sidebarListItemsKey);
  let sidebarListItems = sidebarListItemsState;
  if (sidebarListItemsKeyState !== sidebarListItemsKey) {
    setSidebarListItemsKeyState(sidebarListItemsKey);
    setSidebarListItems(sidebarListItemsFresh);
    // The rest of this render still runs before React applies the update, and
    // threadByKey already lacks rows that just left, such as a thread settled
    // into the collapsed Settled shelf.
    sidebarListItems = sidebarListItemsFresh;
  }
  const orderedThreadKeysRef = useRef(orderedThreadKeys);
  // Handlers read these through refs: depending on per-update Map/Set
  // identities would give every row a fresh callback prop on each shell
  // event and defeat row memoization during streaming.
  const threadByKeyRef = useRef(threadByKey);
  const settledThreadKeysRef = useRef(settledThreadKeys);
  const snoozedThreadKeysRef = useRef(snoozedThreadKeys);
  const sectionByThreadKeyRef = useRef(sectionByThreadKey);

  // Ranked across environments as the palette ranks them, so one
  // environment's list does not sit above another's better matches; rows
  // lock in place once multi-environment responses settle or the user navigates.
  const searchCandidates = isSearchingThreads
    ? filterSearchableThreads(searchableThreads)
    : searchableThreads;
  const searchProjectTitleOf = (thread: EnvironmentThreadShell) => {
    const project = projectByKey.get(`${thread.environmentId}:${thread.projectId}`);
    return project && !project.isScratch ? project.title : null;
  };
  const searchEnvironmentLabelOf =
    environmentLabelById.size > 1
      ? (thread: EnvironmentThreadShell) => environmentLabelById.get(thread.environmentId) ?? null
      : undefined;
  const threadByMatchKey =
    threadSearch.matches.length === 0
      ? null
      : new Map(
          searchCandidates.map((thread) => [
            threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
            thread,
          ]),
        );
  const rankedServerMatches =
    threadByMatchKey === null
      ? []
      : rankMessageMatches(
          threadSearch.matches,
          (match) => {
            const thread = threadByMatchKey.get(threadSearchMatchKey(match));
            return thread
              ? threadSearchSubject(
                  thread,
                  searchProjectTitleOf(thread),
                  searchEnvironmentLabelOf?.(thread),
                )
              : undefined;
          },
          foldSearchQuery(threadSearchQuery),
          // oxlint-disable-next-line react/purity -- Recency ranking samples the clock when the search matches change; the compiler recomputes it only then.
          Date.now(),
          // A list filter, as on mobile: a pick would move rows unexplained.
          { picks: false },
        );
  const serverMatchByKey = new Map(
    rankedServerMatches.map((match) => [threadSearchMatchKey(match), match] as const),
  );
  const [shownMessageOrder, setShownMessageOrder] = useState<ShownOrder | null>(null);
  const messageOrder = nextShownOrder(
    shownMessageOrder,
    threadSearch.query,
    [...serverMatchByKey.keys()],
    Number.POSITIVE_INFINITY,
    { locked: searchHighlightKey !== null || threadSearch.isSettled },
  );
  if (messageOrder !== shownMessageOrder) setShownMessageOrder(messageOrder);
  const { titleMatches: threadTitleResults, contentMatches: threadContentResults } =
    searchThreadList(searchCandidates, threadSearchQuery, new Set(messageOrder.keys), undefined, {
      projectTitleOf: searchProjectTitleOf,
      ...(searchEnvironmentLabelOf === undefined
        ? {}
        : { environmentLabelOf: searchEnvironmentLabelOf }),
      // Keep the unvirtualized sidebar search list bounded when a query matches a large project name.
      titleLimit: 50,
    });
  const threadSearchResults = [...threadTitleResults, ...threadContentResults];
  // Only rows listed for their messages show one, and open find on it.
  const threadSearchMatchByKey = new Map(
    threadContentResults.flatMap((thread) => {
      const key = threadSearchMatchKey({
        environmentId: thread.environmentId,
        threadId: thread.id,
      });
      const match = serverMatchByKey.get(key);
      return match ? [[key, match] as const] : [];
    }),
  );
  const searchResultKeys = showRecentSearches
    ? recentSearches
    : threadSearchResults.map((thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      );

  // The highlight follows its thread, so rows that arrive late do not move
  // it under Enter; a new query starts at the top.
  const searchHighlightIndex =
    searchHighlightKey === null ? -1 : searchResultKeys.indexOf(searchHighlightKey);
  const activeSearchResultIndex = showRecentSearches
    ? searchHighlightIndex
    : Math.max(0, searchHighlightIndex);
  if (searchHighlightIndex < 0 && !scrollActiveSearchResult) {
    setScrollActiveSearchResult(true);
  }
  const highlightSearchResult = (index: number, keyboard: boolean) => {
    setScrollActiveSearchResult(keyboard);
    setIsKeyboardSearchHighlight(keyboard);
    setSearchHighlightKey(searchResultKeys[index] ?? null);
  };

  const {
    expanded: archivedShelfExpanded,
    toggleExpanded: toggleArchivedShelf,
    visibleThreads: visibleArchivedThreads,
  } = recentArchive;

  const [draftsShelfExpanded] = useDraftsShelfExpanded();
  // Draft rows sit above the threads, so jumps and traversal reach them first.
  // Search hides them, so they drop out while it is open; a folded shelf keeps only the open one.
  const listedDraftIds = !showThreadList
    ? EMPTY_DRAFT_IDS
    : draftsShelfExpanded
      ? draftIds
      : draftIds.filter((id) => id === routeDraftIdForRows);
  const draftIdByRowKey = new Map<string, DraftId>(listedDraftIds.map((id) => [`draft:${id}`, id]));
  const orderedRowKeys = [...draftIdByRowKey.keys(), ...orderedThreadKeys];
  const routeDraftRowKey = `draft:${routeDraftIdForRows}`;
  const routeRowKey = draftIdByRowKey.has(routeDraftRowKey) ? routeDraftRowKey : routeRowThreadKey;

  const jumpLabelByKey = (() => {
    const mapping = new Map<string, string>();
    for (const [index, rowKey] of orderedRowKeys.entries()) {
      const jumpCommand = threadJumpCommandForIndex(index);
      if (!jumpCommand) break;
      const label = shortcutLabelForCommand(keybindings, jumpCommand);
      if (label) mapping.set(rowKey, label);
    }
    return mapping;
  })();

  const navigateToThread = (threadRef: ScopedThreadRef, state?: HistoryState) => {
    if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
      clearSelection();
    }
    if (isMobile) {
      setOpenMobile(false);
    }
    return router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
      ...(state ? { state } : {}),
    });
  };
  // Direct picks land in the active pane; navigation after settle/archive keeps
  // navigateToThread, which always retargets the primary route. The route ref is
  // re-parsed from the latest key: passing the render's routeThreadRef would make
  // the compiler assume the helper mutates it and stop caching route-derived values.
  const openThreadFromSidebar = (threadRef: ScopedThreadRef) => {
    const routeKey = readRouteThreadKey(router);
    const { plan } = openThreadInActivePane({
      targetRef: threadRef,
      routeThreadRef: routeKey === null ? null : parseScopedThreadKey(routeKey),
      navigateToPrimary: () => navigateToThread(threadRef),
    });
    if (plan.kind === "navigate-primary") return;
    if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
      clearSelection();
    }
    if (isMobile) {
      setOpenMobile(false);
    }
  };
  const attemptUnarchive = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unarchiveThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to unarchive thread",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    })();
  };
  const handleArchivedThreadContextMenu = (
    thread: EnvironmentThreadShell,
    position: { x: number; y: number },
  ) => {
    void (async () => {
      const api = readLocalApi();
      if (!api) return;
      const threadRef = scopeThreadRef(thread.environmentId, thread.id);
      const clicked = await api.contextMenu.show(
        [
          { id: "unarchive", label: "Unarchive" },
          { id: "delete", label: "Delete", destructive: true, icon: "trash" },
        ],
        position,
      );
      if (clicked === "unarchive") {
        attemptUnarchive(threadRef);
        return;
      }
      if (clicked !== "delete") return;
      // The recent shelf omits older worktree occupants. Keep the full archive available
      // through the deletion prompt and the final occupancy check.
      const snapshot = thread.worktreePath ? archivedSnapshotAtom(thread.environmentId) : null;
      const release = snapshot ? appAtomRegistry.mount(snapshot) : undefined;
      if (snapshot) {
        await executeAtomQuery(appAtomRegistry, snapshot, { refresh: true, reportFailure: false });
      }
      const result = await confirmAndDeleteThread(threadRef, thread.title).finally(release);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to delete thread",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    })();
  };
  const openAllArchivedThreads = () => {
    if (isMobile) setOpenMobile(false);
    void router.navigate({ to: "/settings/archived" });
  };

  const navigateToDraft = (draftId: DraftId, state?: HistoryState) => {
    clearSelection();
    if (isMobile) {
      setOpenMobile(false);
    }
    return openDraftInActivePane(() =>
      router.navigate({
        to: "/draft/$draftId",
        params: { draftId },
        ...(state ? { state } : {}),
      }),
    );
  };

  const handleFileDrop = async (target: ScopedThreadRef | DraftId, files: File[]) => {
    const location =
      typeof target === "string"
        ? ({ to: "/draft/$draftId", params: { draftId: target } } as const)
        : ({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(target) } as const);
    const landedBefore = router.buildLocation(location).pathname === router.state.location.pathname;
    if (landedBefore) {
      queuePendingFileDrop({ target, files });
      return;
    }

    // Hand files to the composer only once this drop's own history entry commits. Wait on that
    // entry, not navigate: TanStack leaves navigate pending when a blocker declines the push,
    // and settles it early when a later navigation starts.
    const navigationId = `sidebar-file-drop-${(nextFileDropNavigationId += 1)}`;
    const settled = Promise.withResolvers<void>();
    let queuedId: string | null = null;
    const unsubscribeCommit = router.history.subscribe(({ location }) => {
      if (location.state.sidebarFileDropId !== navigationId) return;
      if (queuedId === null) queuedId = queuePendingFileDrop({ target, files });
      settled.resolve();
    });
    const unsubscribeBlocked = onNavigationBlocked(router.history, (state) => {
      if (state.sidebarFileDropId === navigationId) settled.resolve();
    });
    const state = { sidebarFileDropId: navigationId };
    const navigation =
      typeof target === "string" ? navigateToDraft(target, state) : navigateToThread(target, state);
    navigation.catch(() => {
      if (queuedId !== null) clearPendingFileDrop(queuedId);
      settled.resolve();
    });
    await settled.promise;
    unsubscribeCommit();
    unsubscribeBlocked();
  };

  const changeThreadSearch = (query: string) => {
    setThreadSearchQuery(query);
    setScrollActiveSearchResult(true);
    setIsKeyboardSearchHighlight(false);
    setSearchHighlightKey(null);
  };
  const clearThreadSearch = () => {
    useSearchQueryHistoryStore.getState().remember(threadSearchQuery);
    changeThreadSearch("");
  };
  const selectThreadSearchResult = (thread: EnvironmentThreadShell) => {
    useSearchQueryHistoryStore.getState().remember(threadSearchQuery);
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    // A row listed for a message match opens find on it, as the palette does.
    const match = threadSearchMatchByKey.get(
      threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
    );
    const query = threadSearch.query;
    openThreadFromSidebar(ref);
    if (match) openThreadFindOnQuery(scopedThreadKey(ref), findForMessageMatch(match, query));
  };
  const handleThreadSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && !showThreadList) {
      event.preventDefault();
      event.stopPropagation();
      if (isSearchingThreads) clearThreadSearch();
      else event.currentTarget.blur();
      return;
    }
    const count = searchResultKeys.length;
    if (count === 0) {
      if (event.key === "Enter" && isSearchingThreads)
        useSearchQueryHistoryStore.getState().remember(threadSearchQuery);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const from = activeSearchResultIndex < 0 && step < 0 ? 0 : activeSearchResultIndex;
      highlightSearchResult((from + step + count) % count, true);
      return;
    }
    if (event.key === "Enter" && activeSearchResultIndex >= 0) {
      event.preventDefault();
      if (showRecentSearches) {
        changeThreadSearch(recentSearches[activeSearchResultIndex]!);
        return;
      }
      const result = threadSearchResults[activeSearchResultIndex];
      if (result) selectThreadSearchResult(result);
    }
  };

  // The ref write stops the compiler memoizing this, and every row receives it.
  const startThreadRename = useStableCallback((threadRef: ScopedThreadRef, title: string) => {
    if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
    setRenamingThreadRef(threadRef);
    setRenamingTitle(title);
    renamingOriginalTitleRef.current = title;
  });
  const cancelThreadRename = () => setRenamingThreadRef(null);
  const commitThreadRename = (threadRef: ScopedThreadRef, title: string) => {
    const originalTitle = renamingOriginalTitleRef.current;
    void (async () => {
      if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
      const trimmed = title.trim();
      setRenamingThreadRef(null);
      if (trimmed.length === 0) {
        toastManager.add({ type: "warning", title: gt`Thread title cannot be empty` });
        return;
      }
      if (trimmed === originalTitle) return;
      const result = await updateThreadMetadata({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, title: trimmed },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to rename thread`,
            description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
          }),
        );
      }
    })();
  };

  const readOpensPullRequestsInRightPanel = useStableCallback(() => routeThreadRef !== null);
  const handleThreadClick = (event: ReactMouseEvent, threadRef: ScopedThreadRef) => {
    if (isSidebarNestedLinkClick(event.target)) return;
    const isMac = isMacPlatform(navigator.platform);
    const isModClick = isMac ? event.metaKey : event.ctrlKey;
    const threadKey = scopedThreadKey(threadRef);
    // Fork split view: the focused pane's row seeds the selection, not always the routed one.
    const focusedRowThreadKey =
      focusedSecondaryRef === null
        ? routeRowThreadKey
        : scopedThreadKey(resolveListedAncestorThreadRef(focusedSecondaryRef, threads));
    const openThreadKey =
      focusedRowThreadKey !== null && orderedThreadKeysRef.current.includes(focusedRowThreadKey)
        ? focusedRowThreadKey
        : null;
    if (isModClick) {
      event.preventDefault();
      toggleThreadSelection(threadKey, openThreadKey);
      return;
    }
    if (event.shiftKey) {
      event.preventDefault();
      rangeSelectTo(threadKey, orderedThreadKeysRef.current, openThreadKey);
      return;
    }
    // macOS keeps counting quick clicks across rows, so only the open row's trailing click is a double-click.
    const reentering = routeThreadKey === threadKey || splitSecondaryKey === threadKey;
    if (reentering) {
      if (isTrailingDoubleClick(event.detail)) return;
      // Staying on the same route skips the usual thread-entry focus effect.
      if (
        routeThreadKey === threadKey &&
        event.detail === 1 &&
        !isMobile &&
        !window.matchMedia("(pointer: coarse)").matches
      ) {
        const { terminalOpen } = selectThreadTerminalUiState(
          useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
          threadRef,
        );
        if (!terminalOpen) composerRef?.current?.focusAtEnd();
      }
    }
    openThreadFromSidebar(threadRef);
    if (!reentering) return;
    const doc = event.currentTarget.ownerDocument;
    restoreFocusOnThreadReenter(threadRef, doc);
    if (renamingThreadKey === threadKey) return;
    // Focus left the row, so its own F2 rename cannot see the key; honour F2 as the next key.
    const disarm = () => {
      doc.removeEventListener("keydown", onNextKey, true);
      doc.removeEventListener("pointerdown", disarm, true);
    };
    const onNextKey = (keyEvent: KeyboardEvent) => {
      disarm();
      const thread = threadByKeyRef.current.get(threadKey);
      if (keyEvent.key !== "F2" || keyEvent.defaultPrevented || !thread) return;
      // Focus may be back in a terminal, which must not also send F2 to its program.
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      startThreadRename(threadRef, thread.title);
    };
    doc.addEventListener("keydown", onNextKey, true);
    doc.addEventListener("pointerdown", disarm, true);
  };
  const handleThreadClickStable = useStableCallback(handleThreadClick);

  // Snapshot navigation before partition mutation; background parks use a null plan.
  // Send-and-next (`advance`) stops at the end of the list instead of wrapping and,
  // fork: also advances from the split's secondary pane, opening in the active pane;
  // past the end, the new draft closes a focused secondary since only the primary hosts drafts.
  const planForwardNavigation = (
    threadKey: string,
    coParkingKeys?: ReadonlySet<string>,
    advance = false,
  ): (() => void) | null => {
    if (!advance && readRouteThreadKey(router) !== threadKey) return null;
    const shell = threadByKeyRef.current.get(threadKey);
    const orderedKeys = orderedThreadKeysRef.current;
    const settledKeys = settledThreadKeysRef.current;
    const snoozedKeys = snoozedThreadKeysRef.current;
    const anchorKey =
      routeThreadKey === threadKey
        ? routeRowThreadKey
        : splitSecondaryRef !== null && scopedThreadKey(splitSecondaryRef) === threadKey
          ? secondaryRowThreadKey
          : null;
    const currentIndex = orderedKeys.indexOf(anchorKey ?? threadKey);
    const nextCardRefs =
      currentIndex === -1
        ? []
        : [
            ...orderedKeys.slice(currentIndex + 1),
            ...(advance ? [] : orderedKeys.slice(0, currentIndex)),
          ].flatMap((key) => {
            const thread = threadByKeyRef.current.get(key);
            return thread &&
              !settledKeys.has(key) &&
              !snoozedKeys.has(key) &&
              !coParkingKeys?.has(key)
              ? [scopeThreadRef(thread.environmentId, thread.id)]
              : [];
          });
    return () => {
      // Another client can delete, settle or snooze a candidate while the park is pending.
      const now = new Date().toISOString();
      const nextRef = nextCardRefs.find((ref) => {
        const thread = readThreadShell(ref);
        return (
          thread !== null &&
          thread.settledOverride !== "settled" &&
          !effectiveSnoozed(thread, { now })
        );
      });
      if (nextRef && advance) openThreadFromSidebar(nextRef);
      else if (nextRef) navigateToThread(nextRef);
      else if (shell) {
        const openNewDraft = () =>
          handleNewThread(scopeProjectRef(shell.environmentId, shell.projectId));
        void (advance ? openDraftInActivePane(openNewDraft) : openNewDraft());
      } else void router.navigate({ to: "/" });
    };
  };

  const attemptSettle = (
    threadRef: ScopedThreadRef,
    opts: { coSettlingKeys?: ReadonlySet<string> } = {},
  ) => {
    const threadKey = scopedThreadKey(threadRef);
    if (settlingThreadKeysRef.current.has(threadKey)) return;
    settlingThreadKeysRef.current.add(threadKey);
    // Promise.finally, not try/finally: the React Compiler cannot compile the latter.
    void (async () => {
      const navigateAfterSettle = planForwardNavigation(threadKey, opts.coSettlingKeys);
      if (navigateAfterSettle) departRouteThread(threadKey);
      const result = await settleThread(threadRef);
      if (result._tag === "Failure") {
        stayOnRouteThread(threadKey);
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Failed to settle thread`,
              description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
            }),
          );
        }
        return;
      }
      if (
        shouldNavigateAfterThreadPark({
          threadKey,
          currentThreadKey: readRouteThreadKey(router),
          action: "settle",
          now: new Date().toISOString(),
          thread: readThreadShell(threadRef),
        })
      ) {
        navigateAfterSettle?.();
      } else {
        stayOnRouteThread(threadKey);
      }
    })().finally(() => settlingThreadKeysRef.current.delete(threadKey));
  };
  const attemptSettleStable = useStableCallback(attemptSettle);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's settle handler in the module-level settleAndAdvance registry
  useEffect(() => registerSettleAndAdvance(attemptSettleStable), [attemptSettleStable]);
  const planNextThreadStable = useStableCallback(
    (threadRef: ScopedThreadRef) =>
      planForwardNavigation(scopedThreadKey(threadRef), undefined, true) ?? (() => {}),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's list order in the module-level advanceToNextThread registry
  useEffect(() => registerAdvanceToNextThread(planNextThreadStable), [planNextThreadStable]);
  const settleThreads = (threadKeys: readonly string[]) => {
    const coSettlingKeys = new Set(threadKeys);
    for (const threadKey of threadKeys) {
      const thread = threadByKeyRef.current.get(threadKey);
      if (!thread || thread.settledOverride === "settled") continue;
      attemptSettle(scopeThreadRef(thread.environmentId, thread.id), { coSettlingKeys });
    }
  };
  const attemptUnsettle = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unsettleThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to un-settle thread`,
            description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
          }),
        );
      }
    })();
  };
  const attemptFork = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await forkThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to fork conversation",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    })();
  };
  const attemptUnsnooze = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unsnoozeThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to wake thread`,
            description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
          }),
        );
      }
    })();
  };
  const restrictBelowPins: Modifier = (args) =>
    restrictBelowSidebarLabel(args, dragLabelOffsetRef.current);
  const restrictCarriedRows: Modifier = (args) =>
    restrictCarriedRowsToScrollContent(args, dragCarriedRef.current);
  const dndModifiers = [
    restrictToVerticalAxis,
    restrictBelowPins,
    restrictToFirstScrollableAncestor,
    // Last: keeping the heading on screen must not push its members past the content end.
    restrictCarriedRows,
  ];
  const attachListMotionRef = (node: HTMLUListElement) => {
    threadListRef.current = node;
    setSidebarRemSize(
      Number.parseFloat(getComputedStyle(node.ownerDocument.documentElement).fontSize) || 16,
    );
    const motion = createSidebarListMotion(node);
    listMotionRef.current = motion;
    motion.update(false);
    const shiftGuard = createSidebarShiftGuard(node);
    shiftGuardRef.current = shiftGuard;
    return () => {
      // Search replaces this list while the Sidebar stays mounted, and a drag
      // whose rows are gone can never drop. The compiler memoizes this callback
      // with no deps (it reads only refs), so the cleanup runs only on unmount.
      dragSensorRef.current?.cancel();
      motion.dispose();
      shiftGuard.dispose();
      if (listMotionRef.current === motion) listMotionRef.current = null;
      if (shiftGuardRef.current === shiftGuard) shiftGuardRef.current = null;
      if (threadListRef.current === node) threadListRef.current = null;
    };
  };

  const attachTreeRef = (node: HTMLUListElement) => {
    const detachMotion = attachListMotionRef(node);
    const detachTree = attachSidebarTree(node);
    return () => {
      detachTree?.();
      detachMotion();
    };
  };

  // Folder rows drag out to the composer or onto another project's folder. Folders own their
  // order, so nothing sorts in the list.
  const isContextDrag =
    projectFolders !== null ||
    dragState?.contextDrag === true ||
    dragState?.activeSection === "working";
  const dragTargetSection = isContextDrag ? null : (dragState?.targetSection ?? null);
  const finishThreadDrag = (started: boolean) => {
    dragSensorRef.current = null;
    contextDragKeyRef.current = null;
    const scroll = dragScrollRef.current;
    dragScrollRef.current = null;
    endThreadContextDrag();
    showFolderMoveTarget(null);
    if (started) {
      listMotionRef.current?.release(scroll && !scroll.outside ? scroll.labelHeight : 0);
      setDragState(null);
    }
  };
  const attachDragSensor = (sensor: SidebarPointerSensor) => {
    dragSensorRef.current = sensor;
  };
  const cancelThreadDrag = () => {
    dragSensorRef.current?.cancel();
  };
  // A dragged heading carries the listed threads of its group. The callbacks below read refs
  // only: a render value here would stop the compiler from caching them.
  const groupDragThreads = (key: string) => {
    const groupId = outlineGroupId(key);
    const section = outlineSection(key);
    // A group can list in two sections. The heading carries the rows under it only.
    return groupId === undefined
      ? []
      : [...threadByKeyRef.current.values()].filter(
          (thread) =>
            thread.group?.id === groupId &&
            sectionByThreadKeyRef.current.get(threadShellKey(thread)) === section,
        );
  };
  const contextDragThreads = (): ReadonlyArray<ScopedThreadRef> => {
    const key = contextDragKeyRef.current;
    if (key === null) return [];
    const members = groupDragThreads(key);
    if (members.length > 0)
      return members.map((member) => scopeThreadRef(member.environmentId, member.id));
    const selected = useThreadSelectionStore.getState().selectedThreadKeys;
    const keys = selected.has(key) ? [...selected] : [key];
    return keys.flatMap((candidate) => {
      const ref = parseScopedThreadKey(candidate);
      return ref ? [ref] : [];
    });
  };
  // The folder a lone thread would move to, opened in the menu's "Move to project" dialog.
  const resolveFolderMove = (point: { x: number; y: number }) => {
    const key = contextDragKeyRef.current;
    const thread = key === null ? undefined : threadByKeyRef.current.get(key);
    if (
      !thread ||
      contextDragThreads().length !== 1 ||
      !canMoveThreadWorkspace(thread) ||
      !threadRuntimeCanArchive(thread.runtime)
    ) {
      return null;
    }
    const row = document
      .elementFromPoint(point.x, point.y)
      ?.closest<HTMLElement>("[data-project-folder]");
    const group = row
      ? projectGroupsRef.current.find((group) => group.projectKey === row.dataset.projectFolder)
      : undefined;
    const members = group?.memberProjects.filter(
      (member) => member.environmentId === thread.environmentId,
    );
    if (!row || !members || members.some((member) => member.id === thread.projectId)) return null;
    const project = members.find((member) => !member.archivedAt && !member.isScratch);
    return project ? { row, thread, projectId: project.id } : null;
  };
  const showFolderMoveTarget = (row: HTMLElement | null) => {
    if (folderMoveRowRef.current === row) return;
    folderMoveRowRef.current?.removeAttribute("data-thread-move-over");
    row?.setAttribute("data-thread-move-over", "");
    folderMoveRowRef.current = row;
  };
  const pointerOutsideThreadList = (point: { x: number; y: number }) => {
    // Search results replace the thread list, so only one of them is mounted.
    const bounds = (threadListRef.current ?? searchResultsListRef.current)?.getBoundingClientRect();
    return bounds !== undefined && (point.x < bounds.left || point.x > bounds.right);
  };
  // The path out of the list often crosses dnd-kit's edge zone, which autoscrolls the sidebar.
  const restoreDragScroll = () => {
    const scroll = dragScrollRef.current;
    if (!scroll) return;
    scroll.outside = true;
    if (scroll.viewport.scrollTop !== scroll.top) scroll.viewport.scrollTop = scroll.top;
  };
  // The pointer sensor keeps this across a drag and memoizes on its options, so
  // it keeps one identity and reads the latest drag state when called.
  const moveThreadContextDrag = useStableCallback((point: { x: number; y: number }) => {
    // Search results cannot reorder, so their context preview starts inside the list.
    const contextDrag = searchResultsListRef.current !== null || pointerOutsideThreadList(point);
    const scroll = dragScrollRef.current;
    const updateDragState = () =>
      setDragState((current) =>
        current === null || current.contextDrag === contextDrag
          ? current
          : { ...current, contextDrag },
      );
    // The list regains the labels' room before the scroll back, or a short list clamps it.
    if (!contextDrag && scroll?.outside) flushSync(updateDragState);
    else updateDragState();
    const folderMove = contextDrag ? null : resolveFolderMove(point);
    showFolderMoveTarget(folderMove?.row ?? null);
    if (!contextDrag) {
      if (scroll?.outside) {
        scroll.outside = false;
        scroll.viewport.scrollTop = scroll.top + scroll.labelHeight;
      }
      if (folderMove === null) {
        endThreadContextDrag();
        return false;
      }
      moveThreadContextDragGhost(point, {
        title: folderMove.thread.title.trim() || gt`Thread`,
        count: 1,
      });
      return true;
    }
    restoreDragScroll();
    const threads = contextDragThreads();
    const dragKey = contextDragKeyRef.current ?? "";
    const threadRef = parseScopedThreadKey(dragKey);
    const title =
      groupDragThreads(dragKey)[0]?.group?.name ||
      (threadRef && readThreadShell(threadRef)?.title.trim()) ||
      gt`Thread`;
    moveThreadContextDragGhost(point, { title, count: threads.length });
    return true;
  });
  const dropThreadContextDrag = (point: { x: number; y: number }) => {
    const folderMove = resolveFolderMove(point);
    if (folderMove) {
      const { thread, projectId } = folderMove;
      openThreadWorkspaceDialog(
        scopeThreadRef(thread.environmentId, thread.id),
        "project",
        projectId,
      );
      return true;
    }
    if (!pointerOutsideThreadList(point)) return false;
    restoreDragScroll();
    dropThreadContext(point, contextDragThreads());
    return true;
  };
  // useSensor memoizes options identity; fresh options rebuild DndContext and every sortable row.
  const pointerSensorOptions = {
    distance: SIDEBAR_DRAG_DISTANCE,
    onAttach: attachDragSensor,
    onFinish: finishThreadDrag,
    onMove: moveThreadContextDrag,
    onDrop: dropThreadContextDrag,
    commitReleasePosition: true,
  };
  const dndSensors = useSensors(useSensor(SidebarPointerSensor, pointerSensorOptions));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed list data to refs read by stable drag and sweep callbacks
  useLayoutEffect(() => {
    projectGroupsRef.current = projectGroups;
    resolvedProjectScopeKeysRef.current = resolvedProjectScopeKeys;
    orderedThreadKeysRef.current = orderedThreadKeys;
    threadByKeyRef.current = threadByKey;
    settledThreadKeysRef.current = settledThreadKeys;
    snoozedThreadKeysRef.current = snoozedThreadKeys;
    sectionByThreadKeyRef.current = sectionByThreadKey;
  });
  // Fork: the sorting strategy asks during a drag. A stable callback keeps the strategy, and with
  // it every sortable row, from changing on renders that leave the list alone.
  const keepsFoldedRow = useStableCallback(
    (key: string) => threadByKeyRef.current.get(key)?.activeMarkedAt != null,
  );
  const [actionSweep, setActionSweep] = useState<{
    action: SidebarSweepAction;
    keys: ReadonlySet<string>;
  } | null>(null);
  const startActionSweep = useStableCallback(
    (threadRef: ScopedThreadRef, action: SidebarSweepAction, event: PointerEvent) => {
      const originKey = scopedThreadKey(threadRef);
      const originSection = sectionByThreadKeyRef.current.get(originKey);
      const canApply = (key: string) => {
        const thread = threadByKeyRef.current.get(key);
        return (
          thread !== undefined &&
          sectionByThreadKeyRef.current.get(key) === originSection &&
          serverConfigs.has(thread.environmentId)
        );
      };
      let targetKey: string | null = null;
      let sweptKeys: string[] = [];
      const sweepTo = (key: string | null) => {
        if (key === null || key === targetKey) return;
        targetKey = key;
        sweptKeys = resolveSidebarSweepKeys(orderedThreadKeysRef.current, originKey, key, canApply);
        setActionSweep({ action, keys: new Set(sweptKeys) });
      };
      dragSensorRef.current = new SidebarPointerSensor({
        active: originKey,
        event,
        options: {
          distance: SIDEBAR_DRAG_DISTANCE,
          onAttach: () => {},
          onFinish: () => {
            dragSensorRef.current = null;
            setActionSweep(null);
          },
          // Leaving the list backs out of the press: show no sweep, and a release there applies nothing.
          onMove: (point) => {
            if (!pointerOutsideThreadList(point)) return false;
            targetKey = null;
            sweptKeys = [];
            setActionSweep(null);
            return true;
          },
          onDrop: pointerOutsideThreadList,
        },
        onPending: () => {},
        onStart: () => sweepTo(originKey),
        onMove: ({ y }) =>
          sweepTo(threadListRef.current && sidebarThreadKeyAtY(threadListRef.current, y)),
        onEnd: () => {
          const keys = sweptKeys.filter(canApply);
          if (action === "settle") {
            settleThreads(keys);
            return;
          }
          for (const key of keys) {
            const ref = parseScopedThreadKey(key);
            if (ref === null) continue;
            if (action === "unsettle") attemptUnsettle(ref);
            else attemptUnsnooze(ref);
          }
        },
        onCancel: () => {},
        onAbort: () => {},
      });
    },
  );
  const optimisticDropHold =
    optimisticDrop === null
      ? null
      : resolveOptimisticDropHold({
          optimisticDrop,
          threads,
          pinnedKeys,
          activeKeys,
          groups: customGroups.groups,
          now: snoozeNow,
        });
  if (optimisticDrop !== null && optimisticDropHold === "release") {
    setOptimisticDrop(null);
  } else if (optimisticDrop !== null && optimisticDropHold === "group-seen") {
    setOptimisticDrop({ ...optimisticDrop, customGroupSeen: true });
  }
  const attemptPin = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await pinThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to pin thread`,
            description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
          }),
        );
      }
    })();
  };
  const attemptPinStable = useStableCallback(attemptPin);
  const attemptSetActiveMark = (threadRef: ScopedThreadRef, marked: boolean) => {
    void (async () => {
      const result = await setThreadActiveMark(threadRef, marked);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to update the active mark",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    })();
  };
  const attemptUnpin = (
    threadRef: ScopedThreadRef,
    confirmation?: ReturnType<typeof requestThreadGroupUnpinConfirmation>,
  ) => {
    void (async () => {
      const result = await confirmAndUnpinThread(threadRef, confirmation);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to unpin thread`,
            description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
          }),
        );
      }
    })();
  };
  const pinThreadGroup = useStableCallback((outlineId: string) => {
    const outline = groupOutlines.get(outlineId);
    if (!outline) return;
    const targets = groupPinTargets(outline);
    if (!checkThreadOperations(targets, undefined, messages)) return;
    const refs = targets.map((member) => scopeThreadRef(member.environmentId, member.id));
    if (outline.section === "pinned") {
      const confirmation = requestThreadGroupUnpinConfirmation(outline.group.name);
      for (const ref of refs) attemptUnpin(ref, confirmation);
    } else {
      // Each pin goes to the top of Pinned, so pin the last thread first.
      for (const ref of refs.toReversed()) attemptPin(ref);
    }
  });

  // Fork: the Pinned shelf header and the group headers already mark these
  // boundaries, so their drag labels stay hidden and open no space. Any space
  // opened here draws every row below it away from its at-rest drop rect.
  const pinnedDragLabelHeight = pinnedThreads.length > 0 ? 0 : SIDEBAR_DRAG_LABEL_HEIGHT;
  const dividerDragLabelHeight = hasCustomGroups ? 0 : SIDEBAR_DRAG_LABEL_HEIGHT;
  const handleThreadDragStart = (event: DragStartEvent) => {
    const activeKey = String(event.active.id);
    contextDragKeyRef.current = activeKey;
    // A group moves within its section only, so its drag shows no section labels.
    const draggedGroup = groupOutlines.has(activeKey);
    const activeSection =
      sectionByThreadKey.get(activeKey) ?? groupOutlines.get(activeKey)?.section;
    if (activeSection === undefined) return;
    listMotionRef.current?.suspend();
    const list = threadListRef.current;
    const viewport = list?.closest('[data-slot="scroll-area-viewport"]');
    // The labels are sized in rem, and the interface font size setting changes the root size.
    const remScale = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) / 16;
    // dnd-kit compensates for the shown labels above the lifted row once, on pickup.
    dragScrollRef.current =
      viewport && projectFolders === null && activeSection !== "working" && !draggedGroup
        ? {
            viewport,
            top: viewport.scrollTop,
            labelHeight:
              (pinnedDragLabelHeight + (activeSection === "pinned" ? 0 : dividerDragLabelHeight)) *
              remScale,
            outside: false,
          }
        : null;
    // The lifted row stops under the label of the first section it can drop in.
    const header = list?.querySelector<HTMLElement>(
      draggedGroup && activeSection === "active"
        ? '[data-testid="sidebar-pinned-divider"]'
        : '[data-testid="sidebar-pinned-header"]',
    );
    if (list && header) {
      const listRect = list.getBoundingClientRect();
      const scale = list.offsetWidth > 0 ? listRect.width / list.offsetWidth : 1;
      dragLabelOffsetRef.current =
        header.getBoundingClientRect().top -
        listRect.top +
        (draggedGroup ? 0 : pinnedDragLabelHeight * remScale * scale);
    } else {
      dragLabelOffsetRef.current = 0;
    }
    const heading = draggedGroup
      ? list?.querySelector(`[data-sidebar-row="${CSS.escape(activeKey)}"]`)?.closest("li")
      : null;
    let carried = null;
    if (heading && viewport) {
      const members = new Set(groupOutlines.get(activeKey)!.members.map(threadShellKey));
      let last: Element = heading;
      for (
        let row = heading.nextElementSibling;
        row instanceof HTMLElement && members.has(row.dataset.threadItem ?? "");
        row = row.nextElementSibling
      ) {
        last = row;
      }
      carried = {
        height: last.getBoundingClientRect().bottom - heading.getBoundingClientRect().bottom,
        contentHeight: viewport.scrollHeight,
      };
    }
    dragCarriedRef.current = carried;
    const firstShelf = list?.querySelector(
      '[data-testid="sidebar-working-header"], [data-testid="sidebar-snoozed-header"], [data-testid="sidebar-settled-header"]',
    );
    const cardGrowth =
      activeSection === "settled" || activeSection === "snoozed"
        ? (draftCardHeightRem(rowLayout) + 0.25 - 2.25) * sidebarRemSize
        : 0;
    const hints =
      Number(
        activeThreads.length === 0 || (activeSection === "active" && activeThreads.length === 1),
      ) +
      Number(
        renderedSettledThreads.length === 0 ||
          (activeSection === "settled" && renderedSettledThreads.length === 1),
      );
    setDragState({
      activeKey,
      activeSection,
      targetSection: activeSection,
      targetCustomGroupId: threadGroupId(threadByKey.get(activeKey) ?? {}, customGroups.groups),
      targetGroup: outlines.get(activeKey)?.group.id ?? null,
      contextDrag: false,
      // The labels, the hints, and a slim row turning into a card, less the space above the shelves
      // and the room the list gains for the labels.
      reach:
        (pinnedDragLabelHeight + dividerDragLabelHeight) * remScale +
        hints * (36 * remScale + 1) +
        cardGrowth -
        (firstShelf ? Number.parseFloat(getComputedStyle(firstShelf).marginTop) : 0) -
        (viewport && dragScrollRef.current
          ? Math.max(
              0,
              viewport.clientHeight + dragScrollRef.current.labelHeight - viewport.scrollHeight,
            )
          : 0),
      occurredAt: new Date().toISOString(),
      activationY:
        event.activatorEvent instanceof PointerEvent ? event.activatorEvent.clientY : null,
    });
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the dnd-kit drag sensor when the dragged row leaves the list
  useEffect(() => {
    if (
      dragState !== null &&
      !sidebarListItems.some((item) => item.kind !== "marker" && item.key === dragState.activeKey)
    ) {
      cancelThreadDrag();
    }
  }, [cancelThreadDrag, dragState, sidebarListItems]);
  // Only order, section, or draft changes need layout reads and motion.
  const listMotionLayoutKey = [
    sidebarListItemsKey,
    projectFolders
      ?.map(
        (folder) =>
          `${folder.group.projectKey}:${folder.canShowLess}:${folder.threads.map(threadShellKey).join(",")}`,
      )
      .join("\n") ?? "",
    draftIds.join("\n"),
  ].join("\0");
  const listMotionAnimate = dragState === null && sidebarListItems.length + draftIds.length > 0;
  // Cache on both fields so layout-key changes trigger the effect even when animate is unchanged.
  const listMotionPass = { layoutKey: listMotionLayoutKey, animate: listMotionAnimate };
  const shelfLayoutKey = [
    workingShelfExpanded,
    snoozedShelfExpanded,
    settledShelfExpanded,
    showEmptyState,
  ].join(":");
  const previousShelfLayoutKeyRef = useRef(shelfLayoutKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records moved rows and updates list motion after each layout-affecting commit
  useLayoutEffect(() => {
    shiftGuardRef.current?.update();
    // Expanding a shelf or hiding the empty state shifts offsets even for stationary rows.
    const shelvesUnchanged = previousShelfLayoutKeyRef.current === shelfLayoutKey;
    previousShelfLayoutKeyRef.current = shelfLayoutKey;
    listMotionRef.current?.update(listMotionPass.animate && shelvesUnchanged);
  }, [listMotionPass, listMotionRef, shelfLayoutKey]);
  const handleThreadDragOver = (event: DragOverEvent) => {
    const target = event.over
      ? resolveSidebarDropTarget(sidebarListItems, String(event.active.id), String(event.over.id))
      : null;
    const targetSection = target?.section ?? null;
    const targetGroup = target?.group ?? null;
    const targetCustomGroupId = target?.customGroupId ?? null;
    setDragState((current) =>
      current === null ||
      current.activeKey !== String(event.active.id) ||
      (current.targetSection === targetSection &&
        current.targetGroup === targetGroup &&
        current.targetCustomGroupId === targetCustomGroupId)
        ? current
        : { ...current, targetSection, targetGroup, targetCustomGroupId },
    );
  };

  // Keep non-drag orders constant to preserve sorting strategy and row identity during streaming.
  const draggedSettledOrder =
    dragState === null
      ? NO_DRAGGED_ORDER
      : resolveDraggedSettledOrder(dragState, threadByKey, settledThreads);
  const operableEnvironments = useEnvironmentsWithScope(
    connectedEnvironmentIds.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const { pinnedKeysById, activeKeysById, reorderableKeys } = deriveSidebarReorderKeys({
    enabled: dragState !== null,
    threads: listedThreads,
    activeThreads,
    visibleThreads,
    workingShelfEnabled,
    inboxReturnAt,
    draggableThreadKeys,
    threadByKey,
    operableEnvironments,
  });
  const draggedKey = dragState?.activeKey;
  const dragActivationY = dragState?.activationY;
  // What dropping the dragged row on `overId` does. Null when the drop changes nothing.
  const planDrop = (activeKey: string, overId: string) => {
    const target = resolveSidebarDropTarget(sidebarListItems, activeKey, overId);
    if (target === null) return null;
    const outline = groupOutlines.get(activeKey);
    if (outline) {
      const pinned = target.section === "pinned";
      const order = pinned ? target.pinnedOrder : target.activeOrder;
      const current = pinned ? pinnedKeys : activeKeys;
      if (order.every((key, index) => key === current[index])) return null;
      // Unpinned members of a pinned group follow its pinned members and hold no place of their own.
      const members = outline.members.filter((member) => !pinned || member.pinnedAt != null);
      const thread = members[0];
      if (!thread) return null;
      // Fork: a heading moves within its custom group; membership changes go through its rows.
      const activeCustomGroupId = threadGroupId(thread, customGroups.groups);
      if (target.customGroupId !== undefined && target.customGroupId !== activeCustomGroupId)
        return null;
      const assignments = planSidebarGroupMove({
        members: members.map(threadShellKey),
        target,
        keysById: pinned ? pinnedKeysById : activeKeysById,
        reorderableKeys,
      });
      if (!assignments) return null;
      return {
        target,
        thread,
        source: outline.section,
        activeCustomGroupId,
        group: undefined,
        plan: pinned
          ? ({ kind: "reorder-pinned", order, assignments } as const)
          : ({
              kind: "move-active",
              order,
              assignments,
              unpin: false,
              unsettle: false,
              unsnooze: false,
            } as const),
      };
    }
    const thread = threadByKey.get(activeKey);
    const listed = sectionByThreadKey.get(activeKey);
    if (thread === undefined || listed === undefined) return null;
    if (!dropFitsThreadGroupSystem(target, sidebarConfigs.get(thread.environmentId))) return null;
    const activeCustomGroupId = threadGroupId(thread, customGroups.groups);
    // An unpinned member of a pinned group lists under Pinned. A drop there pins it.
    const source = listed === "pinned" && thread.pinnedAt == null ? "active" : listed;
    const plan = planSidebarThreadDrop({
      activeKey,
      activeSection: source,
      activeCustomGroupId,
      activePinned: thread.pinnedAt != null,
      activeSettled: thread.settledOverride === "settled",
      supportsSettlement: serverConfigs.has(thread.environmentId),
      target,
      pinnedOrder: pinnedKeys,
      pinnedKeysById,
      reorderableKeys,
      activeOrder: activeKeys,
      activeKeysById,
    });
    // A pin with no key goes to the top of Pinned, and the thread's group would go with it.
    if (
      (listed === "pinned" || target.group !== null) &&
      plan.kind === "pin" &&
      plan.orderKey === undefined
    )
      return null;
    const from = thread.group?.id ?? null;
    const to = target.group === null ? null : groupOutlinesByGroup.get(target.group)?.group;
    // A thread that comes back from Snoozed or Settled keeps its group wherever it lands.
    const group =
      to === undefined ||
      target.group === from ||
      (listed !== "pinned" && listed !== "active") ||
      !reorderableKeys.has(activeKey) ||
      !readEnvironmentThreadGroupsEnabled(thread.environmentId)
        ? undefined
        : { from, to };
    if (plan.kind === "none") {
      // No plan also means the order could not be written. Only a drop that keeps the order and
      // leaves the group's first place alone can change the group with no key write.
      const order = target.section === "pinned" ? target.pinnedOrder : target.activeOrder;
      const current = target.section === "pinned" ? pinnedKeys : activeKeys;
      if (
        group === undefined ||
        target.section !== source ||
        target.heir !== undefined ||
        order.length !== current.length ||
        order.some((key, index) => key !== current[index])
      )
        return null;
    }
    return { target, thread, source, activeCustomGroupId, group, plan };
  };
  const dndCollisionDetection =
    draggedKey === undefined
      ? createSidebarCollisionDetection(() => true)
      : createSidebarCollisionDetection((id) => planDrop(draggedKey, id) !== null, {
          items: sidebarListItems,
          activationY: dragActivationY ?? null,
        });
  const handleThreadDragEnd = (event: DragEndEvent) => {
    if (projectFolders !== null) return;
    // dnd-kit publishes `over` in an effect, one commit behind the measured collisions.
    const overId = event.collisions?.[0]?.id ?? event.over?.id;
    const planned = overId === undefined ? null : planDrop(String(event.active.id), String(overId));
    if (planned === null) return;
    const { plan, target, thread: activeThread, activeCustomGroupId, group } = planned;
    const activeKey = threadShellKey(activeThread);
    const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    if (plan.kind === "settle" && settlingThreadKeysRef.current.has(activeKey)) return;
    const assignments =
      plan.kind === "pin"
        ? [
            ...(plan.orderKey === undefined ? [] : [{ id: activeKey, orderKey: plan.orderKey }]),
            ...plan.extraAssignments,
          ]
        : plan.kind === "reorder-pinned" || plan.kind === "move-active"
          ? plan.assignments
          : [];
    if (
      !checkThreadOperations(
        [activeKey, ...assignments.map(({ id }) => id)].flatMap((key) => {
          const thread = threadByKey.get(key);
          return thread ? [thread] : [];
        }),
        undefined,
        messages,
      )
    )
      return;
    // Fork: unfold the destination so the dropped row stays in view.
    if (target.customGroupId != null) {
      expandCustomGroup(target.customGroupId);
    } else if (target.section === "active") expandActiveShelf();
    const targetCustomGroupId = target.customGroupId ?? null;
    const drop = {
      key: activeKey,
      sourceCustomGroupId: activeCustomGroupId,
      customGroupId: targetCustomGroupId,
      customGroupSeen: activeCustomGroupId === targetCustomGroupId,
      token: {},
      sourceSection: planned.source,
      section: target.section,
      occurredAt: new Date().toISOString(),
      clearsSnooze:
        plan.kind === "pin" ||
        plan.kind === "settle" ||
        (plan.kind === "move-active" && plan.unsnooze),
      order:
        plan.kind === "settle"
          ? null
          : plan.kind !== "none"
            ? plan.order
            : target.section === "pinned"
              ? target.pinnedOrder
              : target.activeOrder,
      // Stored keys, not sort keys: an unpinned row gaining its implied key is not a foreign write.
      keysAtDrop:
        target.section === "active"
          ? new Map([...threadByKey].map(([key, thread]) => [key, thread.activeOrderKey ?? null]))
          : pinnedKeysById,
      assignedKeys: new Map(assignments.map(({ id, orderKey }) => [id, orderKey])),
      ...(group ? { group } : {}),
    };
    setOptimisticDrop(drop);
    void (async () => {
      const run = async (
        operation: Promise<AtomCommandResult<unknown, unknown>>,
        title: string,
      ) => {
        const result = await operation;
        if (result._tag === "Success") return true;
        setOptimisticDrop((current) => (current?.token === drop.token ? null : current));
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title,
              description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
            }),
          );
        }
        return false;
      };
      switch (plan.kind) {
        case "settle": {
          settlingThreadKeysRef.current.add(activeKey);
          const navigateAfterSettle = planForwardNavigation(activeKey);
          if (navigateAfterSettle) departRouteThread(activeKey);
          const settled = await run(settleThread(threadRef), gt`Failed to settle thread`).finally(
            () => settlingThreadKeysRef.current.delete(activeKey),
          );
          if (
            settled &&
            shouldNavigateAfterThreadPark({
              threadKey: activeKey,
              currentThreadKey: readRouteThreadKey(router),
              action: "settle",
              now: new Date().toISOString(),
              thread: readThreadShell(threadRef),
            })
          )
            navigateAfterSettle?.();
          else stayOnRouteThread(activeKey);
          return;
        }
        case "move-active":
          // Fork: dropping into another group changes membership first.
          if (
            hasCustomGroups &&
            activeCustomGroupId !== targetCustomGroupId &&
            !(await run(
              setThreadCustomGroup(threadRef, targetCustomGroupId),
              "Failed to move thread to group",
            ))
          )
            return;
          if (plan.unpin && !(await run(unpinThread(threadRef), gt`Failed to unpin thread`)))
            return;
          if (
            plan.unsettle &&
            !(await run(unsettleThread(threadRef), gt`Failed to un-settle thread`))
          )
            return;
          if (plan.unsnooze && !(await run(unsnoozeThread(threadRef), gt`Failed to wake thread`)))
            return;
          break;
        case "pin":
          if (
            !(await run(
              pinThread(threadRef, plan.orderKey === undefined ? {} : { orderKey: plan.orderKey }),
              gt`Failed to pin thread`,
            ))
          )
            return;
          break;
        case "reorder-pinned":
        case "none":
          break;
      }
      const keyWrites =
        plan.kind === "pin" ? plan.extraAssignments : plan.kind === "none" ? [] : plan.assignments;
      for (const assignment of keyWrites) {
        const thread = threadByKey.get(assignment.id);
        if (thread === undefined) continue;
        const ref = scopeThreadRef(thread.environmentId, thread.id);
        if (
          !(await run(
            plan.kind === "move-active"
              ? reorderActiveThread(ref, assignment.orderKey)
              : // An unpinned member of a pinned group has no key to reorder. The key pins it.
                thread.pinnedAt == null
                ? pinThread(ref, { orderKey: assignment.orderKey })
                : reorderPinnedThread(ref, assignment.orderKey),
            plan.kind === "move-active"
              ? gt`Failed to reorder active threads`
              : gt`Failed to reorder pinned threads`,
          ))
        )
          return;
      }
      if (group) {
        await run(
          setThreadGroup({
            environmentId: activeThread.environmentId,
            input: {
              threadId: activeThread.id,
              group: group.to,
              expectedGroup: activeThread.group ?? null,
            },
          }),
          gt`Failed to update the thread group`,
        );
      }
    })();
  };
  const performSnooze = async (
    threadRef: ScopedThreadRef,
    preset: Pick<SnoozePreset, "snoozedUntil" | "untilDone">,
    opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
  ) => {
    const threadKey = scopedThreadKey(threadRef);
    if (snoozingThreadKeysRef.current.has(threadKey)) {
      return { status: "skipped" } as const;
    }
    snoozingThreadKeysRef.current.add(threadKey);
    // Promise.finally, not try/finally: the React Compiler cannot compile the latter.
    return (async () => {
      // snoozeThread moves the reader back to their previous thread; with
      // none left, the sidebar moves them forward, same as settle. Planned
      // before the await, while the thread still holds its place.
      const result = await snoozeThread(threadRef, preset.snoozedUntil, {
        untilDone: preset.untilDone === true,
        alsoParking: opts.coSnoozingKeys,
        moveOnFallback: planForwardNavigation(threadKey, opts.coSnoozingKeys),
      });
      if (result._tag === "Failure") {
        return isAtomCommandInterrupted(result)
          ? ({ status: "interrupted" } as const)
          : ({ status: "failure", error: squashAtomCommandFailure(result) } as const);
      }
      return { status: "success" } as const;
    })().finally(() => snoozingThreadKeysRef.current.delete(threadKey));
  };
  const attemptSnooze = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      preset: Pick<SnoozePreset, "snoozedUntil" | "untilDone">,
      opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
    ) => {
      void (async () => {
        const outcome = await performSnooze(threadRef, preset, opts);
        if (outcome.status === "failure") {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Failed to snooze thread`,
              description: thrownErrorMessage(outcome.error, messages) ?? gt`An error occurred.`,
            }),
          );
          return;
        }
      })();
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's snooze handler in the module-level snoozeAndAdvance registry
  useEffect(() => registerSnoozeAndAdvance(attemptSnooze), [attemptSnooze]);

  const snoozeThreads = async (
    selectedThreads: readonly EnvironmentThreadShell[],
    preset: Pick<SnoozePreset, "snoozedUntil" | "untilDone">,
  ) => {
    if (!checkThreadOperations(selectedThreads, true, messages)) return;
    const coSnoozingKeys = new Set(selectedThreads.map(threadShellKey));
    clearSelection();
    const outcomes = await Promise.all(
      selectedThreads.map(async (thread) => {
        const threadRef = scopeThreadRef(thread.environmentId, thread.id);
        const outcome = await performSnooze(threadRef, preset, { coSnoozingKeys });
        return { outcome, threadRef };
      }),
    );
    const snoozedThreadRefs = outcomes.flatMap(({ outcome, threadRef }) =>
      outcome.status === "success" ? [threadRef] : [],
    );
    const failures = outcomes.flatMap(({ outcome }) =>
      outcome.status === "failure" ? [outcome.error] : [],
    );

    if (failures.length > 0) {
      const firstError = failures[0];
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title:
            snoozedThreadRefs.length > 0
              ? gt`${plural(
                  { count: failures.length },
                  {
                    one: part`Failed to snooze ${{ count: failures.length }} thread`,
                    other: part`Failed to snooze ${{ count: failures.length }} threads`,
                  },
                )}`
              : gt`Failed to snooze threads`,
          description: thrownErrorMessage(firstError, messages) ?? gt`An error occurred.`,
        }),
      );
    }
  };

  const handleMultiSelectContextMenu = useStableCallback(
    async (position: { x: number; y: number }, source: ContextMenuSource) => {
      const api = readLocalApi();
      if (!api) return;
      const selectedThreadKeys = [...useThreadSelectionStore.getState().selectedThreadKeys];
      const threadKeys = selectedThreadKeys.filter((threadKey) =>
        threadByKeyRef.current.has(threadKey),
      );
      if (threadKeys.length === 0) return;
      const count = threadKeys.length;
      const selectedThreads = threadKeys.flatMap((threadKey) => {
        const thread = threadByKeyRef.current.get(threadKey);
        return thread ? [thread] : [];
      });
      const settlingThreads = selectedThreads.filter(
        (thread) => thread.settledOverride !== "settled",
      );
      const canSnoozeSelection = selectedThreads.every(
        (thread) => serverConfigs.has(thread.environmentId) && canSnooze(thread),
      );
      const titleRegenerationThreads = selectedThreads.filter((thread) =>
        serverConfigs.has(thread.environmentId),
      );
      const regeneratableTitleThreads = titleRegenerationThreads.filter(
        (thread) => thread.titleRegeneration == null,
      );
      const titleRegenerationMenuItem = buildBulkTitleRegenerationContextMenuItem(
        {
          supportedCount: titleRegenerationThreads.length,
          actionableCount: regeneratableTitleThreads.length,
        },
        messages,
      );
      const pinnedSelectedThreads = selectedThreads.filter(
        (thread) => serverConfigs.has(thread.environmentId) && thread.pinnedAt != null,
      );
      const unpinMenuItem = buildBulkUnpinContextMenuItem(
        {
          pinnedCount: pinnedSelectedThreads.length,
        },
        messages,
      );
      // Same rule as the single-thread menu: only a settled, completed run can be marked unread.
      const markUnreadThreads = selectedThreads.filter(
        (thread) =>
          canMarkLatestRunUnread(thread.latestRun, thread.source) &&
          threadRuntimeCanArchive(thread.runtime),
      );
      // Fork: Move to group (k) counts only rows whose server stores group
      // membership; a mixed selection moves what it can.
      const groupMovableSelectedThreads = hasCustomGroups
        ? groupMovableThreads(selectedThreads, (environmentId) =>
            customThreadGroupsAvailable(sidebarConfigs.get(environmentId)),
          )
        : [];
      const canMoveSelectionToGroup = canOperateThreads(groupMovableSelectedThreads);
      // "Until it's done" needs every selected environment to support it; a
      // mixed selection would half-apply. Presets sync across environments, so
      // the first selected thread's stand for all.
      const snoozePresets = resolveSnoozePresets(
        new Date(),
        timestampFormat,
        selectedThreads[0]!.environmentId,
        {
          untilDone: selectedThreads.every(
            (thread) =>
              sidebarConfigs.get(thread.environmentId)?.environment.capabilities
                .threadSnoozeUntilDone === true && canSnoozeUntilDone(thread),
          ),
        },
        messages,
      );
      const groups = joinableGroups(selectedThreads);
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          // Same groups as the single-thread menu: status, edit and organize, remove.
          joinMenuGroups([
            [
              ...(unpinMenuItem
                ? [{ ...unpinMenuItem, disabled: !canOperateThreads(pinnedSelectedThreads) }]
                : []),
              ...(canSnoozeSelection
                ? [
                    {
                      id: "snooze",
                      label: gt`Snooze (${{ count }})`,
                      disabled: !canOperateThreads(selectedThreads, true),
                      children: [
                        ...snoozePresets.map((preset) => ({
                          id: `snooze:${preset.id}`,
                          label: preset.label,
                          detail: preset.whenLabel,
                          disabled: !canOperateThreads(selectedThreads, true),
                        })),
                        {
                          id: "snooze:custom",
                          label: gt`Custom…`,
                          separatorBefore: snoozePresets.length > 0,
                          disabled: !canOperateThreads(selectedThreads, true),
                        },
                      ],
                    },
                  ]
                : []),
              {
                id: "settle",
                label: gt`Settle (${{ count: settlingThreads.length }})`,
                disabled: settlingThreads.length === 0 || !canOperateThreads(settlingThreads, true),
              },
              ...(markUnreadThreads.length > 0
                ? [
                    {
                      id: "mark-unread",
                      label: gt`Mark unread (${{ count: markUnreadThreads.length }})`,
                    },
                  ]
                : []),
            ],
            [
              ...(titleRegenerationMenuItem
                ? [
                    {
                      ...titleRegenerationMenuItem,
                      disabled:
                        titleRegenerationMenuItem.disabled ||
                        !canOperateThreads(regeneratableTitleThreads),
                    },
                  ]
                : []),
              ...(groupMovableSelectedThreads.length > 0
                ? [
                    {
                      id: "move-to-group",
                      label: `Move to group (BD) (${groupMovableSelectedThreads.length})`,
                      disabled: !canMoveSelectionToGroup,
                      children: [
                        {
                          id: "custom-group:none",
                          label: "Active",
                          disabled: !canMoveSelectionToGroup,
                        },
                        ...customGroups.groups.map((group) => ({
                          id: `custom-group:${group.id}`,
                          label: group.name,
                          disabled: !canMoveSelectionToGroup,
                        })),
                      ],
                    },
                  ]
                : []),
              ...(groups
                ? buildGroupMenuItems(
                    {
                      grouped: selectedThreads.some((thread) => thread.group),
                      groups,
                      disabled: !canOperateThreads(selectedThreads),
                    },
                    messages,
                  )
                : []),
            ],
            [
              {
                id: "delete",
                label: gt`Delete (${{ count }})`,
                destructive: true,
                disabled: !canOperateThreads(selectedThreads),
              },
            ],
          ]),
          position,
          source,
        ),
      );
      if (clicked._tag === "Failure" || clicked.value === null) return;
      if (clicked.value.startsWith("custom-group:")) {
        if (!checkThreadOperations(groupMovableSelectedThreads, undefined, messages)) return;
        // Moved rows leave the selection; failed ones stay so a retry
        // targets exactly what did not move.
        const outcome = await moveThreadsToGroup({
          threads: groupMovableSelectedThreads,
          customGroupId:
            clicked.value === "custom-group:none"
              ? null
              : clicked.value.slice("custom-group:".length),
          move: (threadRef, customGroupId) => setThreadCustomGroup(threadRef, customGroupId),
        });
        removeFromSelection(outcome.movedThreadKeys);
        if (outcome.failedCount > 0) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: `Failed to move ${outcome.failedCount} thread${outcome.failedCount === 1 ? "" : "s"} to group`,
              description:
                outcome.firstError instanceof Error
                  ? outcome.firstError.message
                  : "An error occurred.",
            }),
          );
        }
        return;
      }
      const actionTargets =
        clicked.value === "unpin"
          ? pinnedSelectedThreads
          : clicked.value === "regenerate-title"
            ? regeneratableTitleThreads
            : clicked.value === "settle"
              ? settlingThreads.flatMap((thread) => {
                  const current = threadByKeyRef.current.get(
                    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                  );
                  return current && current.settledOverride !== "settled" ? [current] : [];
                })
              : selectedThreads;
      if (clicked.value === "settle" && actionTargets.length === 0) return;
      if (
        clicked.value !== "mark-unread" &&
        !checkThreadOperations(actionTargets, isThreadTriageAction(clicked.value), messages)
      )
        return;
      // Read again: a group can be renamed or removed while the menu is open.
      const joined = joinableGroups(selectedThreads)?.find(
        (g) => clicked.value === `group:${g.id}`,
      );
      if (joined || clicked.value === "group" || clicked.value === "ungroup") {
        clearSelection();
        if (joined)
          void setThreadGroups(selectedThreads.map((thread) => ({ thread, group: joined })));
        else if (clicked.value === "group")
          openThreadGroupDialog({ kind: "add", threads: selectedThreads });
        else void setThreadGroups(ungrouped(selectedThreads));
        return;
      }
      if (clicked.value?.startsWith("snooze:")) {
        const preset =
          clicked.value === "snooze:custom"
            ? await requestCustomSnooze()
            : pickSnoozePreset(
                snoozePresets,
                clicked.value.slice("snooze:".length),
                timestampFormat,
                selectedThreads[0]!.environmentId,
                messages,
              );
        if (preset) {
          await snoozeThreads(selectedThreads, preset);
        }
        return;
      }
      if (clicked.value === "unpin") {
        const confirmation =
          pinnedSelectedThreads.length > 1
            ? requestThreadsUnpinConfirmation(pinnedSelectedThreads.length)
            : undefined;
        for (const thread of pinnedSelectedThreads) {
          attemptUnpin(scopeThreadRef(thread.environmentId, thread.id), confirmation);
        }
        clearSelection();
        return;
      }
      if (clicked.value === "regenerate-title") {
        clearSelection();
        const toast = titleRegenerationToast(
          await Promise.all(
            regeneratableTitleThreads.map((thread) =>
              regenerateThreadTitle({
                environmentId: thread.environmentId,
                input: { threadId: thread.id },
              }),
            ),
          ),
          messages,
        );
        if (toast) toastManager.add(toast);
        return;
      }
      if (clicked.value === "settle") {
        settleThreads(
          actionTargets.map((thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          ),
        );
        clearSelection();
        return;
      }
      if (clicked.value === "mark-unread") {
        for (const thread of markUnreadThreads) {
          markThreadUnread(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value !== "delete") return;
      if (confirmThreadDelete) {
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            [
              gt`${plural(
                { count },
                {
                  one: part`Delete ${{ count }} thread?`,
                  other: part`Delete ${{ count }} threads?`,
                },
              )}`,
              gt`This permanently clears conversation history for these threads.`,
            ].join("\n"),
            { variant: "destructive" },
          ),
        );
        if (confirmed._tag === "Failure" || !confirmed.value) return;
      }
      if (
        !checkThreadOperations(
          threadKeys.flatMap((threadKey) => {
            const thread = threadByKeyRef.current.get(threadKey);
            return thread ? [thread] : [];
          }),
          undefined,
          messages,
        )
      )
        return;
      const { deletedThreadKeys, firstFailure } = await deleteSelectedThreadEntries({
        entries: threadKeys.map((threadKey) => ({ threadKey })),
        delete: async ({ threadKey }, deletedThreadKeys) => {
          const thread = threadByKeyRef.current.get(threadKey);
          if (!thread) return null;
          return deleteThread(scopeThreadRef(thread.environmentId, thread.id), {
            deletedThreadKeys,
          });
        },
      });
      if (firstFailure !== null) {
        const firstError = squashAtomCommandFailure(firstFailure);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to delete threads`,
            description: thrownErrorMessage(firstError, messages) ?? gt`An error occurred.`,
          }),
        );
      }
      removeFromSelection(
        getThreadKeysToDeselectAfterDelete(selectedThreadKeys, deletedThreadKeys, (threadKey) => {
          const threadRef = parseScopedThreadKey(threadKey);
          return threadRef !== null && readThreadShell(threadRef) !== null;
        }),
      );
    },
  );

  const handleDraftContextMenu = useStableCallback(
    (draftId: DraftId, position: { x: number; y: number }, source: ContextMenuSource) => {
      void (async () => {
        const api = readLocalApi();
        const session = useComposerDraftStore.getState().getDraftSession(draftId);
        if (!api || !session || session.promotedTo) return;
        const projectGroup = projectGroupsRef.current.find((group) =>
          group.memberProjectRefs.some(
            (ref) =>
              ref.environmentId === session.environmentId && ref.projectId === session.projectId,
          ),
        );
        const workspacePath =
          session.worktreePath ??
          projectByKey.get(`${session.environmentId}:${session.projectId}`)?.workspaceRoot;
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildDraftActionMenuItems(
              {
                hasPath: Boolean(workspacePath),
                hasBranch: Boolean(session.branch),
                hasProject: projectGroup != null,
              },
              messages,
            ),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "project-settings":
            if (projectGroup)
              openProjectSettings(projectGroup, {
                environmentId: session.environmentId,
                projectId: session.projectId,
              });
            return;
          case "copy-path":
            if (workspacePath) copyPathToClipboard(workspacePath, { path: workspacePath });
            return;
          case "copy-branch":
            if (session.branch) copyBranchToClipboard(session.branch, { branch: session.branch });
            return;
          case "discard": {
            // The menu may outlive draft promotion; discarding then would strand the send.
            const current = useComposerDraftStore.getState().getDraftSession(draftId);
            if (current && !current.promotedTo) discardComposerDraft(draftId);
            return;
          }
        }
      })();
    },
  );

  const handleThreadContextMenu = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      position: { x: number; y: number },
      source: ContextMenuSource,
      fromSearch = false,
    ) => {
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        const threadKey = scopedThreadKey(threadRef);
        const selectionState = useThreadSelectionStore.getState();
        // Search results are not selectable rows, so they always act on their own thread.
        if (
          !fromSearch &&
          selectionState.hasSelection() &&
          selectionState.selectedThreadKeys.has(threadKey)
        ) {
          await handleMultiSelectContextMenu(position, source);
          return;
        }
        // Search results also reach threads in collapsed shelves, which are not rendered rows.
        const thread =
          threadByKeyRef.current.get(threadKey) ??
          searchableThreads.find((candidate) => threadShellKey(candidate) === threadKey);
        if (!thread) return;
        const threadWorkspacePath =
          thread.worktreePath ??
          projectByKey.get(`${thread.environmentId}:${thread.projectId}`)?.workspaceRoot ??
          null;
        const configLoaded = serverConfigs.has(thread.environmentId);
        const isRegeneratingTitle = thread.titleRegeneration != null;
        const isSettled = settledThreadKeysRef.current.has(threadKey);
        const isSnoozed = snoozedThreadKeysRef.current.has(threadKey);
        const isPinned = thread.pinnedAt != null;
        const snoozePresets = resolveSnoozePresets(
          new Date(),
          timestampFormat,
          thread.environmentId,
          {
            untilDone:
              sidebarConfigs.get(thread.environmentId)?.environment.capabilities
                .threadSnoozeUntilDone === true && canSnoozeUntilDone(thread),
          },
          messages,
        );
        const threadProjectGroup =
          projectGroupsRef.current.find((project) =>
            project.memberProjectRefs.some(
              (projectRef) =>
                projectRef.environmentId === thread.environmentId &&
                projectRef.projectId === thread.projectId,
            ),
          ) ?? null;
        const canOperate = readEnvironmentScope(
          threadRef.environmentId,
          AuthOrchestrationOperateScope,
        );
        // The menu item the user reads decides the action, also when the pop-out closes meanwhile.
        const wasPoppedOut = isThreadPoppedOut(threadRef);
        const activeThreadKey = focusedSecondaryRef
          ? scopedThreadKey(focusedSecondaryRef)
          : routeThreadKey;
        const threadActionItems = buildSidebarThreadMenuItems(
          {
            canOperate,
            canTriage: threadTriagePermitted(threadRef.environmentId),
            ...(readEnvironmentThreadGroupsEnabled(thread.environmentId)
              ? { grouped: !!thread.group }
              : {}),
            branch: thread.branch ?? null,
            // An archived project is not a filter choice.
            projectFilter:
              threadProjectGroup && !threadProjectGroup.archived
                ? {
                    label: threadProjectGroup.displayName,
                    isActive: isSidebarProjectScopeIsolated(
                      resolvedProjectScopeKeysRef.current,
                      threadProjectGroup.projectKey,
                    ),
                  }
                : null,
            isPinned,
            isActiveMarked: thread.activeMarkedAt != null,
            isSettled,
            isSnoozed,
            canSnoozeNow: canSnooze(thread),
            isRegeneratingTitle,
            isRunning: !threadRuntimeCanArchive(thread.runtime),
            hasCompletedRun: canMarkLatestRunUnread(thread.latestRun, thread.source),
            archiveAction: resolveArchiveToggleAction(thread),
            canShareWithGuest: appAtomRegistry.get(canShareWithGuestAtom(threadRef.environmentId)),
            canMoveWorkspace: canMoveThreadWorkspace(thread),
            canContinueElsewhere:
              threadCanStartHandoff(thread.handoff) && readCanMoveThreads(threadRef.environmentId),
            canTurnIntoProject: canTurnThreadIntoProject(threadRef),
            canRename: !fromSearch,
            canPopout: threadPopoutsSupported && (threadPopoutWindowsEnabled || wasPoppedOut),
            isPoppedOut: wasPoppedOut,
            confirmsDelete: confirmThreadDelete,
            ...(!wasPoppedOut && threadKey === activeThreadKey
              ? { shortcutLabel: (command) => shortcutLabelForCommand(keybindings, command) }
              : {}),
            supports: {
              settlement: configLoaded,
              snooze: configLoaded,
              pinning: configLoaded,
              activeMark:
                sidebarConfigs.get(thread.environmentId)?.environment.capabilities
                  .threadActiveMark === true,
              titleRegeneration: configLoaded,
            },
            snoozePresets,
            forkExtras: {
              fork: canForkConversation(thread, {
                canForkImportedSession: canForkImportedSessionDriver(
                  providerEntriesByEnvironment
                    .get(thread.environmentId)
                    ?.get(thread.providerInstanceId)?.driverKind,
                ),
              }),
            },
          },
          messages,
        );
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              ...threadActionItems,
              ...(hasCustomGroups &&
              customThreadGroupsAvailable(sidebarConfigs.get(thread.environmentId))
                ? [
                    {
                      id: "move-to-group",
                      label: "Move to group (BD)",
                      disabled: !canOperate,
                      children: [
                        { id: "custom-group:none", label: "No group", disabled: !canOperate },
                        ...customGroups.groups.map((group) => ({
                          id: `custom-group:${group.id}`,
                          label: group.name,
                          disabled: !canOperate,
                        })),
                      ],
                    },
                  ]
                : []),
            ],
            position,
            source,
            { minWidth: 176 },
          ),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        if (clicked.value.startsWith("custom-group:")) {
          if (!checkThreadOperations([thread], undefined, messages)) return;
          const result = await setThreadCustomGroup(
            threadRef,
            clicked.value === "custom-group:none"
              ? null
              : clicked.value.slice("custom-group:".length),
          );
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Failed to move thread to group",
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            );
          }
          return;
        }
        const threadAction = findThreadActionMenuId(threadActionItems, clicked.value);
        if (
          threadAction !== null &&
          threadActionRequiresOperate(threadAction) &&
          !checkThreadOperations([thread], isThreadTriageAction(threadAction), messages)
        )
          return;
        if (clicked.value?.startsWith("snooze:")) {
          const preset =
            clicked.value === "snooze:custom"
              ? await requestCustomSnooze()
              : pickSnoozePreset(
                  snoozePresets,
                  clicked.value.slice("snooze:".length),
                  timestampFormat,
                  thread.environmentId,
                  messages,
                );
          if (preset) attemptSnooze(threadRef, preset);
          return;
        }
        switch (clicked.value) {
          case "group":
            openThreadGroupDialog({ kind: "add", threads: [thread] });
            return;
          case "ungroup":
            void setThreadGroups(ungrouped([thread]));
            return;
          case "filter-by-project":
            // This item is the only scope control here, so picking the
            // already-isolated project again is the way back to all projects.
            if (threadProjectGroup) isolateProjectScope(threadProjectGroup.projectKey);
            return;
          case "popout":
            if (wasPoppedOut) closeThreadPopout(threadRef);
            else popOutThread(threadRef, messages);
            return;
          case "settle":
            attemptSettle(threadRef);
            return;
          case "unsettle":
            attemptUnsettle(threadRef);
            return;
          case "unsnooze":
            attemptUnsnooze(threadRef);
            return;
          case "pin":
            attemptPin(threadRef);
            return;
          case "unpin":
            attemptUnpin(threadRef);
            return;
          case "mark-active":
          case "unmark-active":
            attemptSetActiveMark(threadRef, clicked.value === "mark-active");
            return;
          case "fork":
            attemptFork(threadRef);
            return;
          case "turn-into-project": {
            const result = await turnThreadIntoProject(threadRef);
            if (result._tag === "Success") {
              toastManager.add({
                type: "success",
                title: gt`Project created`,
                description: thread.title,
              });
            } else if (!isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Could not turn thread into a project`,
                  description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
                }),
              );
            }
            return;
          }
          case "rename":
            startThreadRename(threadRef, thread.title);
            return;
          case "share-guest":
            openGuestShareDialog(threadRef);
            return;
          case "move-workspace":
            openThreadWorkspaceDialog(threadRef, "project");
            return;
          case "continue-elsewhere":
            openThreadHandoffDialog(threadRef);
            return;
          case "regenerate-title": {
            if (isRegeneratingTitle) return;
            const toast = titleRegenerationToast(
              [
                await regenerateThreadTitle({
                  environmentId: threadRef.environmentId,
                  input: { threadId: threadRef.threadId },
                }),
              ],
              messages,
            );
            if (toast) toastManager.add(toast);
            return;
          }
          case "mark-unread":
            markThreadUnread(threadRef);
            return;
          case "copy-path":
            if (!threadWorkspacePath) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Path unavailable`,
                  description: gt`This thread does not have a workspace path to copy.`,
                }),
              );
              return;
            }
            copyPathToClipboard(threadWorkspacePath, { path: threadWorkspacePath });
            return;
          case "copy-branch":
            if (thread.branch) {
              copyBranchToClipboard(thread.branch, { branch: thread.branch });
            }
            return;
          case "copy-thread":
            void copyThreadReference(
              threadChipCopyTarget(threadRef, thread.title, configuredHostedAppUrl(), messages),
            );
            return;
          case "copy-thread-id":
            copyThreadIdToClipboard(thread.id, { threadId: thread.id });
            return;
          case "archive":
          case "archive-when-done":
          case "cancel-archive":
            await attemptArchiveThread(threadRef, {
              expectedAction:
                clicked.value === "archive"
                  ? "archive"
                  : clicked.value === "archive-when-done"
                    ? "schedule"
                    : "cancel",
            });
            return;
          case "delete": {
            if (confirmThreadDelete) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(
                  [
                    gt`Delete thread "${{ title: thread.title }}"?`,
                    gt`This permanently clears conversation history for this thread.`,
                  ].join("\n"),
                  { variant: "destructive" },
                ),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            const result = await deleteThread(threadRef);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Failed to delete thread`,
                  description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
                }),
              );
              return;
            }
            return;
          }
          default:
            return;
        }
      })();
    },
  );
  const handleSearchResultContextMenu = useStableCallback(
    (threadRef: ScopedThreadRef, position: { x: number; y: number }, source: ContextMenuSource) =>
      handleThreadContextMenu(threadRef, position, source, true),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keydown for thread navigation shortcuts using the current thread list
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent, capture: boolean) => {
      if (event.defaultPrevented || event.repeat || isCommandPaletteOpen() || isModelPickerOpen()) {
        return;
      }
      if (isInsideKeybindingCapture(event.target)) return;
      // A focused split secondary is the shortcut context and the traversal origin.
      const secondaryTarget = readActivePaneThreadTarget(null);
      const secondaryRef = secondaryTarget?.kind === "server" ? secondaryTarget.threadRef : null;
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        matchCommand: (candidate) =>
          capture
            ? threadTraversalDirectionFromCommand(candidate) !== null
            : threadJumpIndexFromCommand(candidate) !== null,
        readContext: () => threadShortcutContext(secondaryRef ?? routeThreadRef),
      });
      const navigateToRowKey = (targetRowKey: string | null) => {
        if (!targetRowKey) return false;
        const targetDraftId = draftIdByRowKey.get(targetRowKey);
        const targetThread = threadByKey.get(targetRowKey);
        if (targetDraftId === undefined && !targetThread) return false;
        event.preventDefault();
        event.stopPropagation();
        if (targetDraftId !== undefined) navigateToDraft(targetDraftId);
        else if (targetThread)
          openThreadFromSidebar(scopeThreadRef(targetThread.environmentId, targetThread.id));
        return true;
      };
      // Traversal runs before a focused editor can consume the key. Jumps wait for the
      // bubble phase, because focused widgets (the SSH host suggestions) claim them.
      const traversalDirection = capture ? threadTraversalDirectionFromCommand(command) : null;
      const jumpIndex = capture ? null : threadJumpIndexFromCommand(command ?? "");
      if (traversalDirection === null && jumpIndex === null) return;
      if (blockConfirmationShortcut(event)) return;
      if (traversalDirection !== null) {
        navigateToRowKey(
          resolveAdjacentThreadId({
            threadIds: orderedRowKeys,
            currentThreadId:
              secondaryRef === null
                ? routeRowKey
                : scopedThreadKey(resolveListedAncestorThreadRef(secondaryRef, threads)),
            direction: traversalDirection,
          }),
        );
        return;
      }
      if (jumpIndex === null) return;
      navigateToRowKey(orderedRowKeys[jumpIndex] ?? null);
    };
    const onCaptureKeyDown = (event: KeyboardEvent) => onWindowKeyDown(event, true);
    const onBubbleKeyDown = (event: KeyboardEvent) => onWindowKeyDown(event, false);
    window.addEventListener("keydown", onCaptureKeyDown, true);
    window.addEventListener("keydown", onBubbleKeyDown);
    return () => {
      window.removeEventListener("keydown", onCaptureKeyDown, true);
      window.removeEventListener("keydown", onBubbleKeyDown);
    };
  }, [
    draftIdByRowKey,
    keybindings,
    navigateToDraft,
    openThreadFromSidebar,
    orderedRowKeys,
    routeRowKey,
    routeThreadRef,
    threadByKey,
    threads,
  ]);

  const showJumpHints = useThreadJumpHintsVisible(
    keybindings,
    focusedSecondaryRef ?? routeThreadRef,
  );
  const draftJumpLabelById = showJumpHints
    ? new Map(
        listedDraftIds.flatMap((id) => {
          const label = jumpLabelByKey.get(`draft:${id}`);
          return label ? [[id, label] as const] : [];
        }),
      )
    : null;

  const hasEnvironmentFilter = environmentScope !== null;
  const canReuseCurrentProject = shouldCreateNewThreadInCurrentProject(
    hasEnvironmentFilter,
    scopeGroups.length,
    projectGroups.length,
  );
  const handleNewThreadClick = (event?: ReactMouseEvent) => {
    // The focused split pane's thread gives the project context, as in the New shortcut.
    const secondaryTarget = readActivePaneThreadTarget(null);
    const paneThread =
      secondaryTarget?.kind === "server"
        ? (readThreadShell(secondaryTarget.threadRef) ?? undefined)
        : (newThreadContext.activeThread ?? undefined);
    const paneDraftThread = secondaryTarget ? null : newThreadContext.activeDraftThread;
    const scopedProjectRef = resolveScopedNewThreadProjectRef({
      shiftKey: event?.shiftKey ?? false,
      scopedProjectGroups: scopedNewThreadGroups({
        groups: scopeGroups,
        hasEnvironmentFilter,
        hasProjectScope: scopedProjectKeys !== null,
        boringSidebarEnabled,
        isVisible: isProjectRefVisible,
      }),
      viewed: paneThread ?? paneDraftThread,
    });
    if (scopedProjectRef) {
      if (isMobile) setOpenMobile(false);
      void handleNewThread(scopedProjectRef, { customGroupId: PROJECT_DEFAULT_THREAD_GROUP });
      return;
    }
    const context = {
      activeDraftThread: paneDraftThread,
      activeThread: paneThread,
      defaultProjectRef: newThreadContext.defaultProjectRef,
      handleNewThread,
    };
    const targetProjectRef = resolveThreadActionProjectRef(context);
    const targetIsVisible = targetProjectRef !== null && isProjectRefVisible(targetProjectRef);

    // One project: nothing to pick, create immediately. Shift+click creates
    // directly in the current project even with several projects, skipping
    // the palette picker. If the route resolves to a filtered-out project, use the picker.
    if (targetIsVisible && (event?.shiftKey || canReuseCurrentProject)) {
      if (isMobile) setOpenMobile(false);
      // With no current or open project, such as when every project is archived, pick one.
      void startNewThreadFromContext(context).then((started) => {
        if (!started) openCommandPalette({ open: "new-thread-in" });
      });
      return;
    }
    if (isMobile) setOpenMobile(false);
    openCommandPalette({ open: "new-thread-in" });
  };

  const newThreadShortcutLabel =
    shortcutLabelForCommand(keybindings, "chat.new") ??
    (canReuseCurrentProject ? shortcutLabelForCommand(keybindings, "chat.newLocal") : undefined);
  const newThreadInProjectShortcutLabel = shortcutLabelForCommand(keybindings, "chat.newLocal");
  const newThreadButton = (
    <SharedTooltipTrigger
      side="right"
      render={
        <SidebarMenuButton
          size="icon"
          type="button"
          className="relative shrink-0 not-pointer-fine:overflow-visible"
          onClick={handleNewThreadClick}
          disabled={projects.length === 0}
          aria-label="New thread"
        />
      }
      label={
        <>
          {projectGroups.length > 1 ? (
            <span className="flex flex-col gap-0.5">
              <span>
                {newThreadShortcutLabel ? `New thread (${newThreadShortcutLabel})` : "New thread"}
              </span>
              <span className="text-muted-foreground">
                New thread in current project: Shift+click
                {newThreadInProjectShortcutLabel ? ` (${newThreadInProjectShortcutLabel})` : ""}
              </span>
            </span>
          ) : newThreadShortcutLabel ? (
            `New thread (${newThreadShortcutLabel})`
          ) : (
            "New thread"
          )}
        </>
      }
    >
      <SquarePenIcon />
      <span
        className="absolute left-1/2 top-1/2 -z-10 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
        aria-hidden="true"
      />
    </SharedTooltipTrigger>
  );
  return (
    <SidebarFolderDrop>
      <SidebarChromeHeader isElectron={isElectron} />
      <SidebarContent
        ref={sidebarContentRef}
        className={cn(
          "min-h-full",
          // dnd-kit scrolls by the labels that open above the lifted row; a short list must have that room.
          dragState !== null &&
            !isContextDrag &&
            !groupOutlines.has(dragState.activeKey) &&
            (dragState.activeSection === "pinned"
              ? "min-h-[calc(100%+1.5rem)]"
              : "min-h-[calc(100%+3rem)]"),
        )}
        fixedHeader={
          <SidebarGroup
            className="z-[1]"
            onBlur={(event) => {
              const next = event.relatedTarget;
              if (
                next &&
                (event.currentTarget.contains(next) || next === clearSearchHistoryRef.current)
              ) {
                return;
              }
              setSearchFocused(false);
              if (showRecentSearches) setSearchHighlightKey(null);
            }}
          >
            <div className="isolate flex items-center gap-1">
              <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground">
                <SearchIcon className="size-4 shrink-0 text-sidebar-muted-foreground/80" />
                <input
                  ref={threadSearchInputRef}
                  type="search"
                  dir={textDirection(threadSearchQuery) ?? "auto"}
                  value={threadSearchQuery}
                  onChange={(event) => changeThreadSearch(event.currentTarget.value)}
                  onFocus={() => setSearchFocused(true)}
                  onKeyDown={handleThreadSearchKeyDown}
                  placeholder="Search threads or PRs"
                  aria-label="Search threads"
                  role="combobox"
                  aria-autocomplete="list"
                  aria-expanded={searchResultKeys.length > 0}
                  aria-controls={
                    searchResultKeys.length > 0 ? "sidebar-thread-search-results" : undefined
                  }
                  aria-activedescendant={
                    activeSearchResultIndex >= 0 &&
                    activeSearchResultIndex < searchResultKeys.length
                      ? `sidebar-thread-search-result-${activeSearchResultIndex}`
                      : undefined
                  }
                  className="min-w-0 flex-1 bg-transparent text-sm font-medium text-sidebar-foreground outline-none placeholder:text-sidebar-muted-foreground"
                />
                {isSearchingThreads ? (
                  <Button
                    type="button"
                    size="icon-micro"
                    variant="ghost"
                    className="shrink-0"
                    aria-label="Clear thread search"
                    onClick={() => {
                      clearThreadSearch();
                      threadSearchInputRef.current?.focus();
                    }}
                  >
                    <XIcon className="size-3" />
                  </Button>
                ) : null}
              </div>
              <SidebarEnvironmentFilterMenu
                environments={environmentFilter.environments}
                scope={environmentFilter.menuScope}
                catalogReady={environmentsReady}
                shellsBootstrapped={allEnvironmentShellsBootstrapped}
                onToggleEnvironment={environmentFilter.toggleEnvironment}
                onSelectAll={environmentFilter.selectAll}
                onSelectPrimaryOnly={environmentFilter.selectPrimaryOnly}
                onSelectRemoteOnly={environmentFilter.selectRemoteOnly}
              />
              <SharedTooltipTrigger
                side="right"
                render={
                  <SidebarMenuButton
                    size="icon"
                    className="relative shrink-0 not-pointer-fine:overflow-visible"
                    onClick={openAddProjectCommandPalette}
                    type="button"
                    aria-label="Add project"
                  />
                }
                label="Add project"
              >
                <FolderPlusIcon />
                <span
                  className="absolute left-1/2 top-1/2 -z-10 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
                  aria-hidden="true"
                />
              </SharedTooltipTrigger>
              {threadGroupsButton && customGroups.active ? (
                <SharedTooltipTrigger
                  side="right"
                  render={
                    <SidebarMenuButton
                      size="icon"
                      className="shrink-0"
                      type="button"
                      aria-label="Manage Thread groups (BD)"
                      disabled={!customGroups.canEdit}
                      onClick={() => openThreadGroupsDialog()}
                    />
                  }
                  label="Thread groups (BD)"
                >
                  <GroupIcon />
                </SharedTooltipTrigger>
              ) : null}
              {/* With no projects the project row is absent, so the search row keeps the button. */}
              {!newThreadButtonInProjectRow || projectGroups.length === 0 ? newThreadButton : null}
            </div>
            {projectGroups.length > 0 ? (
              <div ref={projectFilterRowRef} className="isolate flex items-center gap-1">
                <SharedTooltipTrigger
                  side="right"
                  render={
                    <SidebarMenuButton
                      size="icon"
                      className="shrink-0"
                      type="button"
                      isActive={workFilter === "active"}
                      aria-pressed={workFilter === "active"}
                      aria-label="Show only active threads"
                      onClick={() => toggleWorkFilter("active")}
                    />
                  }
                  label={workFilter === "active" ? "Show all threads" : "Show only active threads"}
                >
                  <ZapIcon className={cn(workFilter === "active" && "fill-current")} />
                </SharedTooltipTrigger>
                <SharedTooltipTrigger
                  side="right"
                  render={
                    <SidebarMenuButton
                      size="icon"
                      className="shrink-0"
                      type="button"
                      isActive={workFilter === "running"}
                      aria-pressed={workFilter === "running"}
                      aria-label="Show only running threads"
                      onClick={() => toggleWorkFilter("running")}
                    />
                  }
                  label={
                    workFilter === "running" ? "Show all threads" : "Show only running threads"
                  }
                >
                  <FlameIcon className={cn(workFilter === "running" && "fill-current")} />
                </SharedTooltipTrigger>
                <div className="relative min-w-0 flex-1">
                  <Menu open={projectScopeMenuOpen} onOpenChange={handleProjectScopeMenuOpenChange}>
                    <MenuTrigger
                      render={
                        <SidebarMenuButton
                          aria-label={`Filter threads by project: ${projectScopeDetail}`}
                          title={projectScopeDetail}
                          className="min-w-0 flex-1"
                        />
                      }
                    >
                      {singleScopedProjectGroup ? (
                        <ProjectFavicon
                          project={singleScopedProjectGroup}
                          fallbackProjects={groupIconFallbacks(
                            singleScopedProjectGroup.memberProjects,
                            singleScopedProjectGroup,
                          )}
                          className="size-4 shrink-0"
                        />
                      ) : (
                        <ListFilterIcon className="size-4 shrink-0" />
                      )}
                      <span className="min-w-0 flex-1 truncate">{projectScopeLabel}</span>
                      {singleScopedProjectGroup && showProjectEnvironments ? (
                        <ProjectEnvironmentBadge
                          group={singleScopedProjectGroup}
                          primaryEnvironmentId={primaryEnvironmentId}
                          machineByEnvironmentId={environmentMachineById}
                        />
                      ) : null}
                      {projectScopeKeys !== null || hiddenProjectKeys.size > 0 ? (
                        <span aria-hidden className="size-6 shrink-0" />
                      ) : null}
                      <ChevronDownIcon className="-mr-px size-4 shrink-0" />
                    </MenuTrigger>
                    {/* Anchored to the whole row so the Active toggle leaves the menu full width. */}
                    <MenuPopup
                      align="start"
                      anchor={projectFilterRowRef}
                      className="w-(--anchor-width)"
                    >
                      <MenuCheckboxItem
                        checked={resolvedProjectScopeKeys === null && hiddenProjectKeys.size === 0}
                        closeOnClick
                        onCheckedChange={clearProjectFilters}
                        className="h-8 min-h-8 [&>span:last-child]:flex [&>span:last-child]:min-w-0 [&>span:last-child]:items-center"
                      >
                        <FolderIcon className="size-4 shrink-0" />
                        <span className="ms-2 min-w-0 truncate text-sm">{gt`All projects`}</span>
                      </MenuCheckboxItem>
                      {menuProjectGroups.map((project) => {
                        const scopeKey = project.projectKey;
                        const accentColor = projectAccentColors.resolve(project.memberProjects);
                        const isHidden = resolvedHiddenProjectKeys.has(scopeKey);
                        return (
                          <MenuCheckboxItem
                            key={scopeKey}
                            checked={resolvedProjectScopeKeys?.has(scopeKey) ?? false}
                            onCheckedChange={() => selectProjectScope(scopeKey)}
                            onContextMenu={(event) => {
                              void handleProjectSettings(event, project);
                            }}
                            onKeyDown={(event) => {
                              if (
                                event.target !== event.currentTarget ||
                                event.defaultPrevented ||
                                event.nativeEvent.isComposing ||
                                event.ctrlKey ||
                                event.altKey ||
                                event.metaKey ||
                                (event.key !== "ContextMenu" &&
                                  !(event.shiftKey && event.key === "F10"))
                              ) {
                                return;
                              }
                              void handleProjectSettings(event, project);
                            }}
                            className={cn(
                              "h-8 min-h-8 [&>span:last-child]:flex [&>span:last-child]:min-w-0 [&>span:last-child]:items-center",
                            )}
                          >
                            <ProjectFavicon
                              project={project}
                              fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                              className="size-4 shrink-0"
                            />
                            {/* flex-1 rather than a second ml-auto: two auto
                                margins split the free space between them and
                                would leave the accent dot floating mid-row. */}
                            <span
                              dir={textDirection(project.displayName)}
                              className={cn(
                                "ms-2 min-w-0 flex-1 truncate text-sm",
                                isHidden && "line-through",
                              )}
                            >
                              {project.displayName}
                              {isHidden ? <span className="sr-only"> (hidden)</span> : null}
                            </span>
                            {/* Same 24px slot as the buttons after it so icons space
                                evenly; place-content-center (not flex) keeps the badge's
                                ml-auto from pushing it off-center. */}
                            {showProjectEnvironments ? (
                              <span className="grid size-6 shrink-0 place-content-center empty:hidden">
                                <ProjectEnvironmentBadge
                                  group={project}
                                  primaryEnvironmentId={primaryEnvironmentId}
                                  machineByEnvironmentId={environmentMachineById}
                                />
                              </span>
                            ) : null}
                            {/* Dot after the badge: the badge is only present
                                on some rows, so the dots would otherwise sit
                                in two columns. */}
                            {accentColor ? (
                              <>
                                <span
                                  aria-hidden
                                  className="grid size-6 shrink-0 place-content-center"
                                >
                                  <span
                                    className="size-2.5 rounded-full ring-1 ring-black/10 dark:ring-white/10"
                                    style={{ backgroundColor: accentColor }}
                                  />
                                </span>
                                <span className="sr-only">Accent {accentColor}</span>
                              </>
                            ) : null}
                            <SharedTooltipTrigger
                              render={
                                <button
                                  type="button"
                                  aria-label={`${isHidden ? "Show" : "Hide"} ${project.displayName}`}
                                  className="ml-auto inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground/55 outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                  onPointerDown={(event) => event.stopPropagation()}
                                  onMouseUp={(event) => event.stopPropagation()}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    toggleProjectHidden(scopeKey);
                                  }}
                                >
                                  {isHidden ? (
                                    <EyeIcon className="size-3.5" />
                                  ) : (
                                    <EyeOffIcon className="size-3.5" />
                                  )}
                                </button>
                              }
                              label={`${isHidden ? "Show" : "Hide"} project`}
                            />
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              aria-label={`Project settings for ${project.displayName}`}
                              title={`Project settings for ${project.displayName}`}
                              // No `ml-auto` here: the hide/show button ahead of
                              // it already claims the free space, so adding one
                              // would only split the pair apart.
                              className="size-6 shrink-0"
                              onPointerDown={(event) => event.stopPropagation()}
                              // Menu items synthesize a click on mouseup once the
                              // trigger's press-drag-release window opens, so a
                              // drag onto this button would toggle the scope
                              // instead of opening project settings.
                              onMouseUp={(event) => event.stopPropagation()}
                              onClick={(event) => {
                                void handleProjectSettings(event, project);
                              }}
                            >
                              <SettingsIcon className="size-3.5" />
                            </Button>
                          </MenuCheckboxItem>
                        );
                      })}
                    </MenuPopup>
                  </Menu>
                  {projectScopeKeys !== null || hiddenProjectKeys.size > 0 ? (
                    <SharedTooltipTrigger
                      render={
                        <button
                          type="button"
                          data-testid="sidebar-v2-project-filter-clear"
                          aria-label="Clear project filter"
                          className="absolute right-8 top-1/2 z-10 inline-flex size-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground/70 outline-none transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          onClick={clearProjectFilters}
                        >
                          <XIcon className="size-3.5" />
                        </button>
                      }
                      label="Clear project filter"
                    />
                  ) : null}
                </div>
                {newThreadButtonInProjectRow ? newThreadButton : null}
              </div>
            ) : null}
          </SidebarGroup>
        }
      >
        <SidebarGroup className="flex-1" role="presentation">
          {showRecentSearches ? (
            <>
              <ul
                id="sidebar-thread-search-results"
                role="listbox"
                aria-label={gt`Recent searches`}
                className="flex flex-col gap-px"
              >
                {recentSearches.map((query, index) => (
                  <li
                    key={query}
                    role="presentation"
                    className="group/recent-search"
                    ref={index === 0 ? scrollRecentSearchIntoView : undefined}
                  >
                    <SidebarMenuButton
                      type="button"
                      role="option"
                      tabIndex={-1}
                      id={threadSearchResultId(index)}
                      aria-selected={activeSearchResultIndex === index}
                      isActive={activeSearchResultIndex === index}
                      ref={
                        activeSearchResultIndex === index && isKeyboardSearchHighlight
                          ? scrollRecentSearchIntoView
                          : undefined
                      }
                      onMouseMove={() => {
                        if (activeSearchResultIndex !== index) highlightSearchResult(index, false);
                      }}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => {
                        changeThreadSearch(query);
                        threadSearchInputRef.current?.focus();
                      }}
                    >
                      <span
                        className="min-w-0 flex-1 truncate"
                        dir={textDirection(query) ?? "auto"}
                      >
                        {query}
                      </span>
                      <ArrowUpLeftIcon
                        aria-hidden
                        className={cn(
                          "size-3.5 rtl:-scale-x-100",
                          activeSearchResultIndex !== index &&
                            "opacity-60 group-hover/recent-search:opacity-100",
                        )}
                      />
                    </SidebarMenuButton>
                  </li>
                ))}
              </ul>
              <div className="mt-2 pl-0.5">
                <Button
                  ref={clearSearchHistoryRef}
                  size="xs-multiline"
                  variant="ghost-muted"
                  onPointerDown={(event) => event.preventDefault()}
                  onBlur={() => {
                    setSearchFocused(false);
                    setSearchHighlightKey(null);
                  }}
                  onClick={() => {
                    changeThreadSearch("");
                    useSearchQueryHistoryStore.getState().clear();
                    threadSearchInputRef.current?.focus();
                  }}
                >
                  <span className="text-xs font-normal opacity-75">{gt`Clear search history`}</span>
                </Button>
              </div>
            </>
          ) : null}
          {isSearchingThreads ? (
            threadSearchResults.length > 0 ? (
              <DndContext
                sensors={dndSensors}
                autoScroll={false}
                onDragStart={(event) => {
                  contextDragKeyRef.current = String(event.active.id);
                }}
              >
                <ul
                  ref={searchResultsListRef}
                  id="sidebar-thread-search-results"
                  role="listbox"
                  aria-label={gt`Thread search results`}
                  className="flex flex-col gap-px"
                >
                  {threadSearchResults.map((thread, index) => {
                    const threadKey = scopedThreadKey(
                      scopeThreadRef(thread.environmentId, thread.id),
                    );
                    const isHighlighted = activeSearchResultIndex === index;
                    return (
                      <SidebarSearchResultRow
                        isSettled={settledThreadKeys.has(threadKey)}
                        key={threadKey}
                        thread={thread}
                        project={
                          projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null
                        }
                        projectIconFallbacks={projectIconFallbacksByKey.get(
                          `${thread.environmentId}:${thread.projectId}`,
                        )}
                        projectDisplayName={
                          projectDisplayNameByKey.get(
                            `${thread.environmentId}:${thread.projectId}`,
                          ) ?? null
                        }
                        environmentLabel={environmentLabelById.get(thread.environmentId) ?? null}
                        environmentMachine={
                          environmentMachineById.get(thread.environmentId) ?? "server"
                        }
                        providerEntryByInstanceId={
                          providerEntriesByEnvironment.get(thread.environmentId) ??
                          EMPTY_PROVIDER_ENTRIES
                        }
                        projectAccentColor={
                          projectAccentColorByKey.get(
                            `${thread.environmentId}:${thread.projectId}`,
                          ) ?? null
                        }
                        accentTintIntensityPercent={accentTint.intensityPercent}
                        isHighlighted={isHighlighted}
                        isKeyboardHighlighted={isHighlighted && isKeyboardSearchHighlight}
                        scrollIntoView={isHighlighted && scrollActiveSearchResult}
                        isRouteActive={routeRowThreadKey === threadKey}
                        resultId={threadSearchResultId(index)}
                        searchMatch={
                          threadSearchMatchByKey.get(
                            threadSearchMatchKey({
                              environmentId: thread.environmentId,
                              threadId: thread.id,
                            }),
                          ) ?? null
                        }
                        searchQuery={threadSearchQuery}
                        searchMatchQuery={threadSearch.query}
                        onHighlight={() => {
                          if (activeSearchResultIndex === index) return;
                          highlightSearchResult(index, false);
                        }}
                        onSelect={() => selectThreadSearchResult(thread)}
                        onContextMenu={handleSearchResultContextMenu}
                        onFileDropThreads={handleFileDrop}
                      />
                    );
                  })}
                </ul>
              </DndContext>
            ) : (
              <p
                role="status"
                className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground"
              >
                {threadSearch.isPending
                  ? gt`Searching thread messages…`
                  : threadSearch.failed
                    ? gt`Couldn't search thread messages`
                    : gt`No threads found`}
              </p>
            )
          ) : null}
          {showThreadList ? (
            <DndContext
              sensors={dndSensors}
              autoScroll={isContextDrag ? false : SIDEBAR_AUTO_SCROLL}
              collisionDetection={dndCollisionDetection}
              modifiers={dndModifiers}
              onDragStart={handleThreadDragStart}
              onDragOver={handleThreadDragOver}
              onDragEnd={handleThreadDragEnd}
            >
              <SidebarSortableContext
                items={sidebarListItems}
                dragging={dragState !== null}
                enabled={!isContextDrag}
                settledOrder={draggedSettledOrder}
                settledExpanded={settledShelfExpanded}
                settledVisibleCount={settledVisibleCount}
                routeThreadKey={routeRowThreadKey}
                snoozedThreadCount={snoozedThreads.length}
                foldedGroupIds={foldedGroupIds}
                keepsFoldedRow={keepsFoldedRow}
                // The card plus its py-0.5 list padding.
                cardHeight={(draftCardHeightRem(rowLayout) + 0.25) * sidebarRemSize}
                slimHeight={2.25 * sidebarRemSize}
              >
                <ul
                  ref={attachTreeRef}
                  // Presentation flattens VoiceOver's list interaction boundary while preserving descendant
                  // controls.
                  role="presentation"
                  className={cn(
                    "relative flex flex-col gap-px",
                    sidebarListItems.length > 0 && "flex-1",
                    actionSweep !== null && "**:pointer-events-none",
                    // Projected rows (two boundary labels, two hints) extend the scroll range; a range that
                    // shrinks as the target changes clamps scrollTop and flips the target under a still pointer.
                    // A group drag projects none.
                    dragState !== null &&
                      !isContextDrag &&
                      !groupOutlines.has(dragState.activeKey) &&
                      "after:pointer-events-none after:absolute after:inset-x-0 after:-bottom-(--sidebar-drag-reach) after:h-px after:content-['']",
                  )}
                  style={
                    dragState === null
                      ? undefined
                      : ({ "--sidebar-drag-reach": `${dragState.reach}px` } as CSSProperties)
                  }
                >
                  {(() => {
                    const draggedOutline =
                      dragState === null || isContextDrag
                        ? undefined
                        : groupOutlines.get(dragState.activeKey);
                    const renderThreadRow = (
                      thread: EnvironmentThreadShell,
                      section: SidebarSection,
                      // The tree row of the project folder this row sits in.
                      folderRow?: string,
                    ) => {
                      const threadKey = scopedThreadKey(
                        scopeThreadRef(thread.environmentId, thread.id),
                      );
                      const isCard =
                        section === "active" || section === "pinned" || section === "working";
                      const outline = outlines.get(threadKey);
                      const rowVariant = outline
                        ? "outline"
                        : folderRow
                          ? folderRowsMultiline
                            ? "folder-multiline"
                            : "folder"
                          : isCard
                            ? "card"
                            : "slim";
                      return (
                        <MemoSortableThreadRow
                          key={threadKey}
                          sortableId={threadKey}
                          contextDrag={isContextDrag}
                          sortableDisabled={
                            renamingThreadKey === threadKey ||
                            !draggableThreadKeys.has(threadKey) ||
                            optimisticDrop !== null
                          }
                          thread={thread}
                          variant={rowVariant}
                          lastInGroup={
                            outline?.collapsed === true || outline?.members.at(-1) === thread
                          }
                          followsGroupDrag={outline !== undefined && outline === draggedOutline}
                          dragInGroup={
                            dragState?.activeKey === threadKey && !isContextDrag
                              ? dragState.targetSection !== "settled" &&
                                dragState.targetGroup !== null
                              : null
                          }
                          activeGroup={outline?.active}
                          groupTint={
                            groupTintEnabled ? groupIconColor(outline?.group.icon) : undefined
                          }
                          layout={rowLayout}
                          section={section}
                          navigationParent={
                            outline?.id ??
                            folderRow ??
                            (section === "working" || section === "snoozed" || section === "settled"
                              ? `shelf:${section}`
                              : undefined)
                          }
                          variantAction={
                            section === "snoozed"
                              ? "unsnooze"
                              : section === "settled"
                                ? "unsettle"
                                : "settle"
                          }
                          settlementSupported={serverConfigs.has(thread.environmentId)}
                          snoozeSupported={serverConfigs.has(thread.environmentId)}
                          snoozeUntilDoneSupported={
                            sidebarConfigs.get(thread.environmentId)?.environment.capabilities
                              .threadSnoozeUntilDone === true
                          }
                          pinningSupported={serverConfigs.has(thread.environmentId)}
                          multiplePullRequestsSupported={serverConfigs.has(thread.environmentId)}
                          isPinned={thread.pinnedAt != null}
                          activeMarkSupported={
                            sidebarConfigs.get(thread.environmentId)?.environment.capabilities
                              .threadActiveMark === true
                          }
                          isActiveMarked={thread.activeMarkedAt != null}
                          hideSettleButton={hideSettleButton}
                          dropGroupLabel={
                            hasCustomGroups &&
                            dragState?.activeKey === threadKey &&
                            dragTargetSection === "active" &&
                            dragState.targetCustomGroupId !==
                              threadGroupId(thread, customGroups.groups)
                              ? `Move to ${customGroups.groups.find((group) => group.id === dragState.targetCustomGroupId)?.name ?? "Active"}`
                              : null
                          }
                          dropVerb={
                            dragState?.activeKey === threadKey
                              ? resolveSidebarDropVerb(dragState.activeSection, dragTargetSection)
                              : null
                          }
                          dragOverPinned={
                            dragState?.activeKey === threadKey && dragTargetSection === "pinned"
                          }
                          sweepAction={actionSweep?.keys.has(threadKey) ? actionSweep.action : null}
                          snoozedUntil={
                            section === "snoozed" && !outline?.sharedWakeAt
                              ? (thread.snoozedUntil ?? null)
                              : undefined
                          }
                          wokeAt={threadWokeAt(thread, { now: snoozeNow })}
                          isActive={routeRowThreadKey === threadKey}
                          revealRef={
                            routeRowThreadKey === threadKey
                              ? revealActiveRow
                              : secondaryRowThreadKey === threadKey
                                ? revealSecondaryRow
                                : undefined
                          }
                          isRouteThread={routeThreadKey === threadKey}
                          splitPaneMarker={
                            splitSecondaryKey === null
                              ? null
                              : threadKey === splitSecondaryKey
                                ? "right"
                                : threadKey === routeRowThreadKey
                                  ? "left"
                                  : null
                          }
                          readOpensPullRequestsInRightPanel={readOpensPullRequestsInRightPanel}
                          jumpLabel={showJumpHints ? (jumpLabelByKey.get(threadKey) ?? null) : null}
                          environmentLabel={environmentLabelById.get(thread.environmentId) ?? null}
                          environmentMachine={
                            environmentMachineById.get(thread.environmentId) ?? "server"
                          }
                          project={
                            projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null
                          }
                          projectIconFallbacks={projectIconFallbacksByKey.get(
                            `${thread.environmentId}:${thread.projectId}`,
                          )}
                          projectDisplayName={
                            projectDisplayNameByKey.get(
                              `${thread.environmentId}:${thread.projectId}`,
                            ) ?? null
                          }
                          projectAccentColor={
                            projectAccentColorByKey.get(
                              `${thread.environmentId}:${thread.projectId}`,
                            ) ?? null
                          }
                          accentTintIntensityPercent={accentTint.intensityPercent}
                          providerIconVisibility={providerIconVisibility}
                          providerEntryByInstanceId={
                            providerEntriesByEnvironment.get(thread.environmentId) ??
                            EMPTY_PROVIDER_ENTRIES
                          }
                          timestampFormat={timestampFormat}
                          onThreadClick={handleThreadClickStable}
                          onThreadActivate={openThreadFromSidebar}
                          onStartRename={startThreadRename}
                          onRenameTitleChange={setRenamingTitle}
                          onCommitRename={commitThreadRename}
                          onCancelRename={cancelThreadRename}
                          isRenaming={renamingThreadKey === threadKey}
                          renamingTitle={renamingThreadKey === threadKey ? renamingTitle : ""}
                          onContextMenu={handleThreadContextMenu}
                          onSettle={attemptSettleStable}
                          onActionSweepStart={startActionSweep}
                          onUnsettle={attemptUnsettle}
                          onFork={attemptFork}
                          onArchive={attemptArchiveThread}
                          onSnooze={attemptSnooze}
                          onUnsnooze={attemptUnsnooze}
                          onPin={attemptPinStable}
                          onSetActiveMark={attemptSetActiveMark}
                          onUnpin={attemptUnpin}
                          onAcknowledgeWoke={acknowledgeWoke}
                          onFileDropThreads={handleFileDrop}
                        />
                      );
                    };
                    const from =
                      isContextDrag || draggedOutline ? null : (dragState?.activeSection ?? null);
                    const items: ReactNode[] = [
                      <SidebarDraftBlock
                        key="draft-sessions"
                        draftIds={draftIds}
                        routeDraftComposer={routeDraftComposer}
                        terminalLabels={draftTerminalLabels}
                        jumpLabelByDraftId={draftJumpLabelById}
                        projectByKey={projectByKey}
                        projectIconFallbacksByKey={projectIconFallbacksByKey}
                        projectDisplayNameByKey={projectDisplayNameByKey}
                        routeDraftId={routeDraftIdForRows}
                        layout={rowLayout}
                        onNavigateToDraft={navigateToDraft}
                        onDraftContextMenu={handleDraftContextMenu}
                        onFileDropDraft={handleFileDrop}
                      />,
                      pinnedThreads.length > 0 ? (
                        <li
                          key="pinned-shelf-header"
                          data-thread-selection-safe
                          className="list-none"
                        >
                          <button
                            type="button"
                            onClick={togglePinnedShelf}
                            aria-expanded={pinnedShelfExpanded}
                            data-testid="sidebar-pinned-shelf-toggle"
                            // No mt-3, unlike the sibling shelf headers: this
                            // one leads the list (only the draft block can sit
                            // above it, and it brings its own spacing).
                            className="mb-1 flex w-full cursor-pointer items-center gap-2 px-2.5 text-left"
                          >
                            <span
                              className={cn(
                                "text-xs font-medium",
                                from !== null && dragTargetSection === "pinned"
                                  ? "text-primary"
                                  : "text-muted-foreground/50",
                              )}
                            >
                              {pinnedShelfExpanded ? "Pinned" : `Pinned (${pinnedThreads.length})`}
                            </span>
                            <span className="h-px flex-1 bg-sidebar-border/60" />
                            <ChevronDownIcon
                              aria-hidden
                              className={cn(
                                "size-3 text-muted-foreground/50 transition-transform",
                                pinnedShelfExpanded && "rotate-180",
                              )}
                            />
                          </button>
                        </li>
                      ) : null,
                    ];
                    for (const item of sidebarListItems) {
                      if (item.kind === "group") {
                        const outline = groupOutlines.get(item.key);
                        if (!outline) continue;
                        const pinTargets = groupPinTargets(outline);
                        items.push(
                          <SidebarThreadGroup
                            key={outline.id}
                            outline={outline}
                            tint={groupTintEnabled ? groupIconColor(outline.group.icon) : undefined}
                            canEdit={canOperateThreads(outline.members)}
                            canSettle={canOperateThreads(outline.members, true)}
                            canPin={
                              pinTargets.length > 0 &&
                              pinTargets.every((member) =>
                                serverConfigs.has(member.environmentId),
                              ) &&
                              canOperateThreads(pinTargets)
                            }
                            onPin={pinThreadGroup}
                            contextDrag={isContextDrag}
                            draggable={
                              (item.section === "pinned" || item.section === "active") &&
                              optimisticDrop === null
                            }
                            timestampFormat={timestampFormat}
                            onSnooze={(choice) => void snoozeThreads(outline.members, choice)}
                            onWake={() => {
                              if (!checkThreadOperations(outline.members, true, messages)) return;
                              for (const member of outline.members)
                                attemptUnsnooze(scopeThreadRef(member.environmentId, member.id));
                            }}
                            onToggle={() => {
                              foldedAttention.acknowledge(
                                threadGroupFold(outline.section, outline.group.id),
                              );
                              toggleGroup(outline.section, outline.group.id);
                            }}
                            onSettle={() => {
                              if (!checkThreadOperations(outline.members, true, messages)) return;
                              if (outline.section === "settled") {
                                for (const member of outline.members)
                                  attemptUnsettle(scopeThreadRef(member.environmentId, member.id));
                              } else {
                                settleThreads(outline.members.map(threadShellKey));
                              }
                            }}
                            newThreadDestinations={() =>
                              threadGroupDestinations({
                                members: threads.filter(
                                  (t) => t.group?.id === outline.group.id && t.archivedAt === null,
                                ),
                                projectLabel: (projectRef) => {
                                  const key =
                                    `${projectRef.environmentId}:${projectRef.projectId}` as const;
                                  const project = projectByKey.get(key);
                                  return project &&
                                    project.archivedAt == null &&
                                    connectedEnvironmentIds.includes(projectRef.environmentId) &&
                                    readEnvironmentThreadGroupsEnabled(projectRef.environmentId) &&
                                    readEnvironmentScope(
                                      projectRef.environmentId,
                                      AuthOrchestrationOperateScope,
                                    )
                                    ? (projectDisplayNameByKey.get(key) ?? project.title)
                                    : null;
                                },
                                environmentLabel: (environmentId) =>
                                  environmentLabelById.get(environmentId) ?? null,
                              })
                            }
                            onNewThread={(projectRef) => {
                              if (isMobile) setOpenMobile(false);
                              void handleNewThread(projectRef, { group: outline.group });
                            }}
                            onEdit={(kind) => {
                              const members = threads.filter(
                                (t) => t.group?.id === outline.group.id && t.archivedAt === null,
                              );
                              if (checkThreadOperations(members, undefined, messages))
                                openThreadGroupDialog({
                                  kind,
                                  group: outline.group,
                                  threads: members,
                                });
                            }}
                          />,
                        );
                        continue;
                      }
                      if (item.kind === "thread") {
                        // Folders draw active rows in their own place below.
                        if (projectFolders !== null && item.section === "active") continue;
                        if (!item.hidden)
                          items.push(renderThreadRow(threadByKey.get(item.key)!, item.section));
                        continue;
                      }
                      if (projectFolders !== null && item.marker === "active-placeholder") {
                        for (const folder of projectFolders) {
                          const folderRow = sidebarFolderRowId(folder.group.projectKey);
                          const showMore = !folder.collapsed && folder.hiddenThreads.length > 0;
                          items.push(
                            <SidebarProjectFolderHeader
                              key={`project-folder:${folder.group.projectKey}`}
                              group={folder.group}
                              collapsed={folder.collapsed}
                              hiddenThreads={folder.hiddenThreads}
                              onDragProject={manualProjectOrder ? setDraggedProjectKey : undefined}
                              draggedProject={draggedProject}
                              onDropProject={dropProject}
                              onToggle={toggleProjectFolder}
                              onNewThread={startThreadInProjectFolder}
                              onContextMenu={handleProjectFolderContextMenu}
                            />,
                          );
                          for (const thread of folder.threads) {
                            items.push(renderThreadRow(thread, "active", folderRow));
                          }
                          if (showMore || folder.canShowLess) {
                            items.push(
                              <li
                                key={`project-folder-more:${folder.group.projectKey}`}
                                className="list-none"
                              >
                                <button
                                  type="button"
                                  data-sidebar-row={`${folderRow}:more`}
                                  data-sidebar-parent={folderRow}
                                  onClick={() =>
                                    toggleProjectFolderShowAll(folder.group.projectKey)
                                  }
                                  className={REVEAL_ROW_CLASS_NAME}
                                >
                                  <ChevronDownIcon
                                    aria-hidden
                                    className={cn("size-4 shrink-0", !showMore && "rotate-180")}
                                  />
                                  {showMore
                                    ? gt`${plural(
                                        { count: folder.hiddenThreads.length },
                                        {
                                          one: part`Show ${{ count: folder.hiddenThreads.length }} more`,
                                          other: part`Show ${{ count: folder.hiddenThreads.length }} more`,
                                        },
                                      )}`
                                    : gt`Show less`}
                                </button>
                              </li>,
                            );
                          }
                        }
                        continue;
                      }
                      if (isSidebarGroupMarker(item.marker)) {
                        const group = customGroups.groups.find(
                          (candidate) => `custom-group:${candidate.id}` === item.marker,
                        );
                        const groupId = group?.id ?? null;
                        items.push(
                          <SidebarCustomGroupHeader
                            key={item.marker}
                            marker={item.marker}
                            label={group?.name ?? "Active"}
                            count={
                              activeThreads.filter(
                                (thread) => threadGroupId(thread, customGroups.groups) === groupId,
                              ).length
                            }
                            expanded={group ? !collapsedGroups.has(group.id) : activeShelfExpanded}
                            dragging={from !== null}
                            isDropTarget={
                              dragState !== null &&
                              dragTargetSection === "active" &&
                              dragState.targetCustomGroupId === groupId
                            }
                            onToggle={() => {
                              if (group) toggleCustomGroup(group.id);
                              else toggleActiveShelf();
                            }}
                            onManage={group ? () => openThreadGroupsDialog() : undefined}
                          />,
                        );
                        continue;
                      }
                      switch (item.marker) {
                        case "pinned-header":
                          items.push(
                            <SidebarDragBoundary
                              key="pinned-header"
                              marker="pinned-header"
                              label={gt({ context: "sidebar section" })`Pinned`}
                              visible={from !== null && pinnedDragLabelHeight > 0}
                              isDropTarget={dragTargetSection === "pinned"}
                            />,
                          );
                          break;
                        case "pinned-divider":
                          items.push(
                            // Fork: the Active header carries the label; the
                            // divider's rule is the Pinned/Active boundary.
                            <SidebarDragBoundary
                              key="pinned-divider"
                              marker="pinned-divider"
                              label=""
                              visible={from !== null && dividerDragLabelHeight > 0}
                              isDropTarget={dragTargetSection === "active"}
                            />,
                          );
                          break;
                        case "active-placeholder": {
                          // Fork: custom groups hold active threads too; count
                          // the Active group's own threads only.
                          const activeGroupThreadCount = activeThreads.filter(
                            (thread) => threadGroupId(thread, customGroups.groups) === null,
                          ).length;
                          items.push(
                            <SidebarSectionPlaceholder
                              key="active-placeholder"
                              marker="active-placeholder"
                              label={gt({ context: "sidebar section" })`Active`}
                              // Fork: a folded Active opens no placeholder (see
                              // the sorting strategy), so it shows no hint.
                              showHint={
                                from !== null &&
                                activeShelfExpanded &&
                                (activeGroupThreadCount === 0 ||
                                  (activeGroupThreadCount === 1 &&
                                    dragState?.activeSection === "active" &&
                                    threadGroupId(
                                      threadByKey.get(dragState.activeKey) ?? {},
                                      customGroups.groups,
                                    ) === null &&
                                    dragTargetSection !== null &&
                                    (dragTargetSection !== "active" ||
                                      dragState.targetCustomGroupId !== null)))
                              }
                              isDropTarget={dragTargetSection === "active"}
                            />,
                          );
                          break;
                        }
                        case "working-header":
                          items.push(
                            <SidebarSectionHeader
                              key="working-shelf-header"
                              marker="working-header"
                              className="mt-auto"
                              label={gt({ context: "sidebar section" })`Working`}
                              count={workingThreads.length}
                              toggle={{
                                expanded: workingShelfExpanded,
                                onToggle: toggleWorkingShelf,
                              }}
                            />,
                          );
                          break;
                        case "snoozed-header":
                          items.push(
                            <SidebarSectionHeader
                              key="snoozed-shelf-header"
                              marker="snoozed-header"
                              className={cn(workingThreads.length === 0 && "mt-auto")}
                              label={gt({ context: "sidebar section" })`Snoozed`}
                              count={snoozedThreads.length}
                              toggle={{
                                expanded: snoozedShelfExpanded,
                                onToggle: toggleSnoozedShelf,
                              }}
                            />,
                          );
                          break;
                        case "settled-header":
                          items.push(
                            <SidebarSectionHeader
                              key="settled-shelf-header"
                              marker="settled-header"
                              className={cn(
                                workingThreads.length + snoozedThreads.length === 0 && "mt-auto",
                              )}
                              label={gt({ context: "sidebar section" })`Settled`}
                              count={settledCount}
                              dragging={from !== null}
                              isDropTarget={dragTargetSection === "settled"}
                              toggle={{
                                expanded: settledShelfExpanded,
                                onToggle: toggleSettledShelf,
                              }}
                            />,
                          );
                          break;
                        case "settled-placeholder":
                          items.push(
                            <SidebarSectionPlaceholder
                              key="settled-placeholder"
                              marker="settled-placeholder"
                              label={gt({ context: "sidebar section" })`Settled`}
                              showHint={
                                from !== null &&
                                (renderedSettledThreads.length === 0 ||
                                  (from === "settled" &&
                                    renderedSettledThreads.length === 1 &&
                                    dragTargetSection !== null &&
                                    dragTargetSection !== "settled"))
                              }
                              isDropTarget={dragTargetSection === "settled"}
                            />,
                          );
                          break;
                      }
                    }
                    return items;
                  })()}
                  {settledShelfExpanded && hiddenSettledCount > 0 ? (
                    <li className="list-none">
                      <button
                        type="button"
                        data-sidebar-row="settled:more"
                        data-sidebar-parent="shelf:settled"
                        aria-disabled={olderSettledShelf.loading}
                        onClick={() => {
                          if (olderSettledShelf.loading) return;
                          olderSettledShelf.retry();
                          // A failed page was already counted when it was first asked for.
                          if (!olderSettledFailed) showMoreSettled();
                        }}
                        className={REVEAL_ROW_CLASS_NAME}
                      >
                        {/* Plus means "add", so revealing more uses a chevron. */}
                        <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
                        {olderSettledShelf.loading
                          ? gt`Loading`
                          : olderSettledFailed
                            ? gt`Could not load older threads. Retry`
                            : gt`${plural(
                                {
                                  count: Math.min(
                                    hiddenSettledCount,
                                    THREAD_LIST_SETTLED_PAGE_COUNT,
                                  ),
                                },
                                {
                                  one: part`Show ${{ count: Math.min(hiddenSettledCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more`,
                                  other: part`Show ${{ count: Math.min(hiddenSettledCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more`,
                                },
                              )}`}
                      </button>
                    </li>
                  ) : null}
                  {!activeWorkFilter && recentArchive.totalCount > 0 ? (
                    <>
                      <li
                        key="archived-shelf-header"
                        data-thread-selection-safe
                        className="list-none"
                      >
                        <button
                          type="button"
                          onClick={toggleArchivedShelf}
                          aria-expanded={archivedShelfExpanded}
                          data-testid="sidebar-v2-archived-shelf-toggle"
                          className="mb-1 mt-3 flex w-full cursor-pointer items-center gap-2 px-2.5 text-left"
                        >
                          <span className="text-xs font-medium text-muted-foreground/50">
                            {archivedShelfExpanded
                              ? "Archived"
                              : `Archived (${recentArchive.totalCount})`}
                          </span>
                          <span className="h-px flex-1 bg-sidebar-border/60" />
                          <ChevronDownIcon
                            aria-hidden
                            className={cn(
                              "size-3 text-muted-foreground/50 transition-transform",
                              archivedShelfExpanded && "rotate-180",
                            )}
                          />
                        </button>
                      </li>
                      {visibleArchivedThreads.map((thread) => (
                        <SidebarV2ArchivedRow
                          key={`archived:${thread.environmentId}:${thread.id}`}
                          thread={thread}
                          project={
                            projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null
                          }
                          projectTitle={
                            projectDisplayNameByKey.get(
                              `${thread.environmentId}:${thread.projectId}`,
                            ) ?? null
                          }
                          projectAccentColor={
                            projectAccentColorByKey.get(
                              `${thread.environmentId}:${thread.projectId}`,
                            ) ?? null
                          }
                          accentTintIntensityPercent={accentTint.intensityPercent}
                          isActive={
                            routeThreadKey ===
                            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
                          }
                          onOpen={openThreadFromSidebar}
                          onUnarchive={attemptUnarchive}
                          onContextMenu={handleArchivedThreadContextMenu}
                        />
                      ))}
                      {archivedShelfExpanded ? (
                        <li className="list-none">
                          <button
                            type="button"
                            onClick={openAllArchivedThreads}
                            className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-xs text-sidebar-muted-foreground/55 hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                          >
                            <ArchiveIcon aria-hidden className="size-3.5 shrink-0" />
                            View all archived threads
                          </button>
                        </li>
                      ) : null}
                    </>
                  ) : null}
                </ul>
              </SidebarSortableContext>
            </DndContext>
          ) : null}
          {showEmptyState ? (
            <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground/60">
              {/* A filter appears only when clearing it alone admits a row
                  (`emptyStateCause`). An unavailable environment scope outranks
                  "No projects yet": a project added under it would stay hidden. */}
              {environmentFilter.emptyStateLabel !== null &&
              (emptyStateCause === "environment" || emptyStateCause === "none") ? (
                <>
                  <span>{environmentFilter.emptyStateLabel}</span>
                  <button
                    type="button"
                    onClick={environmentFilter.selectAll}
                    className="inline-flex items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                  >
                    {gt`Show all environments`}
                  </button>
                </>
              ) : projects.length === 0 ? (
                <>
                  <span>No projects yet</span>
                  <button
                    type="button"
                    onClick={openAddProjectCommandPalette}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                  >
                    <PlusIcon className="-mx-0.5 size-3" />
                    Add project
                  </button>
                </>
              ) : activeWorkFilter ? (
                <>
                  <span>
                    {workFilter === "running" ? "No running threads" : "No active threads"}
                  </span>
                  <button
                    type="button"
                    onClick={clearWorkFilter}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                  >
                    Show all threads
                  </button>
                </>
              ) : emptyStateCause === "multiple" ? (
                // Several filters are each hiding rows, so no single button
                // would refill the list and offering one would mislead.
                "No threads match the active filters"
              ) : singleScopedProjectGroup ? (
                `No threads in ${singleScopedProjectGroup.displayName} yet`
              ) : resolvedProjectScopeKeys !== null ? (
                "No threads in the selected projects yet"
              ) : (
                "No threads yet"
              )}
            </div>
          ) : null}
        </SidebarGroup>
      </SidebarContent>
      <SidebarChromeFooter isElectron={isElectron} />
    </SidebarFolderDrop>
  );
}

import {
  gitCommandErrorDetail,
  markedTextEnglish,
  type MarkedText,
  thrownErrorMessage,
} from "@t3tools/client-runtime/errors";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  archiveDiscardedQueuedMessages,
  type ArchiveQueuedMessageDiscard,
  discardExceedsConfirmed,
  type ArchiveToggleAction,
  canSnooze,
  effectiveSnoozed,
  resolveArchiveToggleAction,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import { conversationForkTarget } from "@t3tools/client-runtime/state/thread-fork";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type M, getMessages, useMessages, msg, part, plural } from "gt-react";
import { useRouter } from "@tanstack/react-router";

import {
  getFallbackThreadIdAfterDelete,
  pinOrderKeyBetween,
  shouldNavigateAfterThreadPark,
} from "../components/Sidebar.logic";
import { useComposerDraftStore } from "../composerDraftStore";
import { pauseListeningForThread, stopListeningForThread } from "../state/listeningPlayback";
import { environmentSession, readEnvironmentScope } from "../state/session";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../state/server";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { sessionImportEnvironment } from "../state/sessionImport";
import { orchestrationEnvironment } from "../state/orchestration";
import { projectEnvironment } from "../state/projects";
import { threadEnvironment } from "../state/threads";
import { vcsEnvironment } from "../state/vcs";
import { useNewThreadHandler } from "./useHandleNewThread";
import {
  readArchivedProject,
  readArchivedProjects,
  readArchivedThreadShell,
  readArchivedThreadShells,
  refreshArchivedThreadsForEnvironment,
} from "../lib/archivedThreadsState";
import { releaseComposerDraftUploads } from "../lib/composerDraftUploads";
import { announce } from "../lib/announce";
import { readNewThreadProjectRef } from "../lib/newThreadProject";
import { readLocalApi } from "../localApi";
import {
  readConversationForkOptions,
  readDelegatedUnderParent,
  readEnvironmentServerConfigLoaded,
  readEnvironmentSupportsAutoSettleOptOut,
  readEnvironmentSupportsActiveMark,
  readEnvironmentSupportsCustomGroups,
  readEnvironmentSupportsSnoozeUntilDone,
  readEnvironmentThreadRefs,
  readProject,
  readProjects,
  readThreadShell,
  readThreadShells,
  waitForThreadShell,
} from "../state/entities";
import { useUiStateStore } from "../uiStateStore";
import { useDiffPanelStore } from "../diffPanelStore";
import { usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import { clearThreadPreviewState } from "../previewStateStore";
import { useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { removeThreadDetailsExpanded } from "../threadDetailsExpandedStore";
import { buildThreadRouteParams, resolveThreadRouteRef } from "../threadRoutes";
import { resolveVisitTargetAfterPark } from "../threadVisitTargets";
import { formatWorktreePathForDisplay, getOrphanedWorktreePathForThread } from "../worktreeCleanup";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useClientSettings } from "./useSettings";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { showThreadUndoNotice } from "./showThreadUndoNotice";
import { useAtomCommand } from "../state/use-atom-command";
import { readEmptyNewThreadDraftId } from "../archiveUndo";
import { openThreadInActivePane } from "../components/thread-split/threadOpenTarget";
import {
  foldSplitForParkedThread,
  type ThreadPaneId,
  useThreadSplitStore,
} from "../components/thread-split/threadSplitStore";
import { newThreadId } from "../lib/utils";
import { threadTriagePermitted, useOrchestrationCommand } from "../state/use-orchestration-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";

export class ThreadArchiveBlockedError extends Schema.TaggedError<ThreadArchiveBlockedError>()(
  "ThreadArchiveBlockedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Cannot archive while the provider is active.")];
  }
}

export class ThreadForkUnavailableError extends Schema.TaggedError<ThreadForkUnavailableError>()(
  "ThreadForkUnavailableError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "This conversation cannot be forked right now. Wait for its turn to finish.";
  }
}

export class ThreadForkNotSyncedError extends Schema.TaggedError<ThreadForkNotSyncedError>()(
  "ThreadForkNotSyncedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "The fork was created, but its thread data did not reach this client. Reconnect and open it from the sidebar.";
  }
}

// One fork per source thread at a time, so a double click on any surface
// (hover action, menus, palette) cannot create two copies.
const forkingThreadKeys = new Set<string>();

/** Fork: archive attempts in flight (including an open confirmation), shared
 * by every surface, so the same thread archived from two surfaces at once
 * (menu plus shortcut) runs once. */
const archivingThreadKeys = new Set<string>();

export class ThreadSettlementUnsupportedError extends Schema.TaggedError<ThreadSettlementUnsupportedError>()(
  "ThreadSettlementUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg(
        "This environment's server does not support settling yet. Update the server to use Settle.",
      ),
    ];
  }
}

export class ThreadSnoozeUnsupportedError extends Schema.TaggedError<ThreadSnoozeUnsupportedError>()(
  "ThreadSnoozeUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg(
        "This environment's server does not support snoozing yet. Update the server to use Snooze.",
      ),
    ];
  }
}

export class ThreadSnoozeBlockedError extends Schema.TaggedError<ThreadSnoozeBlockedError>()(
  "ThreadSnoozeBlockedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg("This thread is waiting on you. Respond to the pending request before snoozing it."),
    ];
  }
}

function topOfPinnedRunOrderKey(): string | undefined {
  let firstKey: string | null = null;
  for (const shell of readThreadShells()) {
    if (shell.pinnedAt == null || shell.pinOrderKey == null) continue;
    if (firstKey === null || shell.pinOrderKey < firstKey) firstKey = shell.pinOrderKey;
  }
  return pinOrderKeyBetween(null, firstKey) ?? undefined;
}

export class ThreadAutoSettleOptOutUnsupportedError extends Schema.TaggedError<ThreadAutoSettleOptOutUnsupportedError>()(
  "ThreadAutoSettleOptOutUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg(
        "This environment's server does not support turning auto-settle off per thread yet. Update the server to use it.",
      ),
    ];
  }
}

export class ThreadActiveMarkUnsupportedError extends Schema.TaggedError<ThreadActiveMarkUnsupportedError>()(
  "ThreadActiveMarkUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "This environment's server does not support marking threads as active yet. Update the server to use it.";
  }
}

export class ThreadPinningUnsupportedError extends Schema.TaggedError<ThreadPinningUnsupportedError>()(
  "ThreadPinningUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg("This environment's server does not support pinning yet. Update the server to use Pin."),
    ];
  }
}

export class ThreadPinReorderUnsupportedError extends Schema.TaggedError<ThreadPinReorderUnsupportedError>()(
  "ThreadPinReorderUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg(
        "This environment's server does not support reordering pinned threads yet. Update the server to reorder pins.",
      ),
    ];
  }
}

export class ThreadActiveReorderUnsupportedError extends Schema.TaggedError<ThreadActiveReorderUnsupportedError>()(
  "ThreadActiveReorderUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Update this environment's server to reorder active threads.")];
  }
}

export class ThreadCustomGroupsUnsupportedError extends Schema.TaggedError<ThreadCustomGroupsUnsupportedError>()(
  "ThreadCustomGroupsUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "This environment does not take Thread groups (BD): update its server, or turn off Labs → Thread groups there.";
  }
}

async function requestThreadUnpinConfirmation(input: {
  enabled: boolean;
  message: string;
  confirm: ((message: string) => Promise<boolean>) | null;
}) {
  const { confirm } = input;
  if (!input.enabled || confirm === null) {
    return AsyncResult.success(true);
  }

  return settlePromise(() => confirm(input.message));
}

/** One prompt for a multi-select unpin; the per-thread dialog would stack once per row. */
export async function requestBulkThreadUnpinConfirmation(input: {
  enabled: boolean;
  count: number;
  confirm: ((message: string) => Promise<boolean>) | null;
}) {
  const { confirm } = input;
  if (!input.enabled || confirm === null) {
    return AsyncResult.success(true);
  }

  return settlePromise(() =>
    confirm(
      [
        `Unpin ${input.count} thread${input.count === 1 ? "" : "s"}?`,
        "This will move these threads out of your pinned section.",
      ].join("\n"),
    ),
  );
}

export async function navigateAfterThreadDeletion(navigate: () => Promise<void>) {
  const m = await getMessages();
  const result = await settlePromise(navigate);
  if (result._tag === "Failure") {
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Thread deleted, but navigation failed")),
        description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
      }),
    );
  }
}

function useMarkThreadUnread() {
  const m = useMessages();
  const markThreadUnreadMutation = useAtomCommand(threadEnvironment.markUnread, {
    reportFailure: false,
  });
  const markThreadUnreadLocal = useUiStateStore((state) => state.markThreadUnread);
  return (target: ScopedThreadRef) => {
    const thread = readThreadShell(target);
    if (
      readEnvironmentServerConfigLoaded(target.environmentId) &&
      (thread === null || thread.lastVisitedAt !== undefined)
    ) {
      // The server refuses a read-only client, whose row must not change and then go back.
      if (!readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)) return;
      void markThreadUnreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      }).then((result) => {
        if (result._tag === "Success") return;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not mark thread unread")),
            description:
              thrownErrorMessage(squashAtomCommandFailure(result), m) ??
              m(msg("An error occurred.")),
          }),
        );
      });
      return;
    }
    markThreadUnreadLocal(scopedThreadKey(target), thread?.latestRun?.completedAt);
  };
}

export function useMarkThreadVisited() {
  const visitThreadMutation = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const markThreadVisited = useUiStateStore((state) => state.markThreadVisited);
  return (target: ScopedThreadRef, visitedAt: string) => {
    if (
      readEnvironmentServerConfigLoaded(target.environmentId) &&
      readThreadShell(target)?.lastVisitedAt !== undefined
    ) {
      void visitThreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, visitedAt },
      });
      return;
    }
    markThreadVisited(scopedThreadKey(target), visitedAt);
  };
}

// These Undos restore a thread's place in the list, which archiving or deleting it ends.
const LIST_PLACEMENT_UNDO_KINDS = ["settle", "snooze", "pin"];

function expireThreadUndos(target: ScopedThreadRef, kinds: readonly string[]) {
  for (const kind of kinds) ThreadUndo.invalidate(kind, scopedThreadKey(target));
}

function clearDeletedThreadPanelState(ref: ScopedThreadRef) {
  clearThreadPreviewState(ref);
  useRightPanelStore.getState().removeThread(ref);
  useDiffPanelStore.getState().removeThread(ref);
  usePreviewMiniPlayerStore.getState().removeThread(ref);
  removeThreadDetailsExpanded(ref);
}

/** A No project thread that already has its own folder, on a server that can promote it. */
export function canTurnThreadIntoProject(threadRef: ScopedThreadRef): boolean {
  const thread = readThreadShell(threadRef);
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(threadRef.environmentId);
  if (
    !thread?.worktreePath ||
    thread.lineage.sideChat ||
    config?.environment.capabilities.threadProjectFromScratch !== true
  ) {
    return false;
  }
  const project = readProject({
    environmentId: threadRef.environmentId,
    projectId: thread.projectId,
  });
  return project !== null && isScratchProject(project, config.scratchWorkspaceRoot);
}

function threadOperationFailure(target: ScopedThreadRef, m: M) {
  return readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)
    ? null
    : AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            message: m(msg("This connection cannot change threads.")),
            requiredScope: AuthOrchestrationOperateScope,
          }),
        ),
      );
}

/** Fork: names how many queued messages an archive discards and where they wait. */
function queuedMessageDiscardPrompt(
  title: string,
  action: ArchiveToggleAction,
  discarded: ArchiveQueuedMessageDiscard,
): string {
  const messages = `${discarded.total} queued ${discarded.total === 1 ? "message" : "messages"}`;
  const where =
    discarded.inSideChats === 0
      ? ""
      : discarded.inSideChats === discarded.total
        ? " in its side chats"
        : `, including ${discarded.inSideChats} in its side chats`;
  const question = `Archive "${title}"${action === "schedule" ? " when done" : ""} and discard ${messages}${where}?`;
  return discarded.inSideChats === 0 ? question : `${question}\n\n${SIDE_CHAT_DISCARD_CAVEAT}`;
}

/** Fork: the side chat count is an upper bound the client cannot narrow (see the server cascade). */
const SIDE_CHAT_DISCARD_CAVEAT =
  "A side chat still running a delegated task stays open and keeps its messages.";

export function useThreadActions() {
  const m = useMessages();
  const archiveThreadMutation = useOrchestrationCommand(threadEnvironment.archive, {
    reportFailure: false,
  });
  const unarchiveThreadMutation = useOrchestrationCommand(threadEnvironment.unarchive, {
    reportFailure: false,
  });
  const cancelThreadArchiveMutation = useOrchestrationCommand(threadEnvironment.cancelArchive, {
    reportFailure: false,
  });
  const scheduleThreadArchiveMutation = useOrchestrationCommand(threadEnvironment.scheduleArchive, {
    reportFailure: false,
  });
  const deleteThreadMutation = useOrchestrationCommand(threadEnvironment.delete, {
    reportFailure: false,
  });
  const settleThreadMutation = useOrchestrationCommand(
    threadEnvironment.settle,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const unsettleThreadMutation = useOrchestrationCommand(
    threadEnvironment.unsettle,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const pinThreadMutation = useOrchestrationCommand(threadEnvironment.pin, {
    reportFailure: false,
  });
  const unpinThreadMutation = useOrchestrationCommand(threadEnvironment.unpin, {
    reportFailure: false,
  });
  const setThreadAutoSettleMutation = useOrchestrationCommand(threadEnvironment.setAutoSettle, {
    reportFailure: false,
  });
  const setThreadActiveMarkMutation = useOrchestrationCommand(threadEnvironment.setActiveMark, {
    reportFailure: false,
  });
  const reorderPinnedThreadMutation = useOrchestrationCommand(threadEnvironment.reorderPin, {
    reportFailure: false,
  });
  const reorderActiveThreadMutation = useOrchestrationCommand(threadEnvironment.reorderActive, {
    reportFailure: false,
  });
  const setThreadCustomGroupMutation = useOrchestrationCommand(threadEnvironment.setCustomGroup, {
    reportFailure: false,
  });
  const snoozeThreadMutation = useOrchestrationCommand(
    threadEnvironment.snooze,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const unsnoozeThreadMutation = useOrchestrationCommand(
    threadEnvironment.unsnooze,
    { reportFailure: false },
    threadTriagePermitted,
  );
  const forkThreadMutation = useAtomCommand(threadEnvironment.forkFromRun, {
    reportFailure: false,
  });
  const forkImportedThreadMutation = useAtomCommand(sessionImportEnvironment.forkThread, {
    reportFailure: false,
  });
  const markThreadUnread = useMarkThreadUnread();
  const createProjectFromThread = useAtomCommand(projectEnvironment.createFromThread, {
    reportFailure: false,
  });
  const stopThreadSession = useOrchestrationCommand(threadEnvironment.stopSession);
  const removeDeletedThreadWorktree = useAtomCommand(vcsEnvironment.removeDeletedThreadWorktree, {
    reportFailure: false,
  });
  const loadSessionState = useAtomQueryRunner(environmentSession.sessionStateAtom, {
    reportFailure: false,
  });
  const loadWorktreeThreadIds = useAtomQueryRunner(orchestrationEnvironment.worktreeThreadIds, {
    reportFailure: false,
    refresh: true,
  });
  const loadThreadFamily = useAtomQueryRunner(orchestrationEnvironment.threadFamily, {
    reportFailure: false,
    refresh: true,
  });
  const loadArchivedShellSnapshot = useAtomQueryRunner(
    orchestrationEnvironment.archivedShellSnapshot,
    {
      reportFailure: false,
      refresh: true,
    },
  );
  const refreshVcsStatus = useAtomCommand(vcsEnvironment.refreshStatus, {
    reportFailure: false,
  });
  const sidebarThreadSortOrder = useClientSettings((settings) => settings.sidebarThreadSortOrder);
  const confirmThreadArchive = useClientSettings((settings) => settings.confirmThreadArchive);
  const confirmThreadDelete = useClientSettings((settings) => settings.confirmThreadDelete);
  const confirmThreadUnpin = useClientSettings((settings) => settings.confirmThreadUnpin);
  const returnToPreviousThread = useClientSettings((settings) => settings.returnToPreviousThread);
  const clearComposerDraftForThread = useComposerDraftStore((store) => store.clearDraftThread);
  const clearProjectDraftThreadById = useComposerDraftStore(
    (store) => store.clearProjectDraftThreadById,
  );
  const clearTerminalUiState = useTerminalUiStateStore((state) => state.clearTerminalUiState);
  const markThreadVisited = useUiStateStore((state) => state.markThreadVisited);
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();

  const resolveThreadTarget = (target: ScopedThreadRef) => {
    const thread = readThreadShell(target);
    if (!thread) {
      return null;
    }
    return {
      thread,
      threadRef: target,
    };
  };
  const getCurrentRouteThreadRef = () => {
    const currentRouteParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    return resolveThreadRouteRef(currentRouteParams);
  };

  const unarchiveThread = async (
    target: ScopedThreadRef,
    opts: {
      navigate?: boolean;
      /** The thread archiving moved the reader to; still on it, they return. */
      returnFrom?: string | null;
    } = {},
  ) => {
    ThreadUndo.invalidate("archive", scopedThreadKey(target));
    // Only an empty, unsubmitted draft (or the thread archiving moved the
    // reader to) gets replaced by the restored thread; re-checked after the
    // round trip so a draft the reader started typing into, or a thread
    // they opened, meanwhile stays put.
    const emptyDraftId = opts.navigate ? readEmptyNewThreadDraftId(router) : null;
    const isOnLanding = () => {
      const routeRef = getCurrentRouteThreadRef();
      return (
        opts.returnFrom != null &&
        routeRef !== null &&
        scopedThreadKey(routeRef) === opts.returnFrom
      );
    };
    const wasOnLanding = isOnLanding();
    const result = await unarchiveThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    if (result._tag === "Failure") {
      return result;
    }
    refreshArchivedThreadsForEnvironment(target.environmentId);
    if (emptyDraftId === null && !wasOnLanding) {
      return result;
    }
    // The reply arrives before the shell stream, and the route sends an unlisted thread home.
    await waitForThreadShell(target);
    if (
      (emptyDraftId !== null && readEmptyNewThreadDraftId(router) === emptyDraftId) ||
      (wasOnLanding && isOnLanding())
    ) {
      return settlePromise(() =>
        router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(target),
        }),
      );
    }
    return result;
  };

  const archiveThread = async (target: ScopedThreadRef, opts: { onArchived?: () => void } = {}) => {
    const resolved = resolveThreadTarget(target);
    if (!resolved) return AsyncResult.success(undefined);
    const { thread, threadRef } = resolved;
    if (!threadRuntimeCanArchive(thread.runtime)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadArchiveBlockedError({
            environmentId: threadRef.environmentId,
            threadId: threadRef.threadId,
          }),
        ),
      );
    }

    const currentRouteThreadRef = getCurrentRouteThreadRef();
    const wasOpen =
      currentRouteThreadRef?.threadId === threadRef.threadId &&
      currentRouteThreadRef.environmentId === threadRef.environmentId;
    // The thread the reader moves to below, which Undo leaves again.
    let landedOn: string | null = null;
    let navigatedDuringArchive = false;
    // The missing-thread redirect can replace this entry before the reply arrives; any other
    // history action while the archive is pending is the user's own choice, which must win.
    const stopWatchingHistory = router.history.subscribe(({ action }) => {
      if (action.type !== "REPLACE") navigatedDuringArchive = true;
    });
    const action = ThreadUndo.begin("archive", scopedThreadKey(threadRef));
    const archiveResult = await archiveThreadMutation({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }).finally(stopWatchingHistory);
    if (archiveResult._tag === "Failure") {
      action.finish();
      return archiveResult;
    }
    // Archived rows leave every list surface carrying the pause control,
    // so the thread's audio pauses (but stays loaded and resumable).
    pauseListeningForThread(threadRef.environmentId, threadRef.threadId);
    expireThreadUndos(threadRef, LIST_PLACEMENT_UNDO_KINDS);
    const wokeAt = threadWokeAt(thread, { now: new Date().toISOString() });
    if (wokeAt !== null) {
      markThreadVisited(scopedThreadKey(threadRef), wokeAt);
    }
    refreshArchivedThreadsForEnvironment(threadRef.environmentId);
    opts.onArchived?.();
    showThreadUndoNotice({
      action: "Archived",
      claim: action,
      // Undo also brings the reader back when archiving moved them away.
      undo: () => unarchiveThread(threadRef, { navigate: wasOpen, returnFrom: landedOn }),
      failureTitle: msg("Failed to undo archive"),
    });

    // In a split, the other pane's thread stays on screen. Otherwise a reader still
    // on the archived thread moves to the previously visited thread (Ctrl+Tab) or a
    // new draft, unless that setting is off. Agent and scheduled archives never move
    // the reader (ParkedThreadWatcher).
    const threadKey = scopedThreadKey(threadRef);
    const routeRefAfterArchive = getCurrentRouteThreadRef();
    const routeKeyAfterArchive =
      routeRefAfterArchive === null ? null : scopedThreadKey(routeRefAfterArchive);
    const foldedSplit = foldSplitForParkedThread(threadKey, routeKeyAfterArchive, (ref) =>
      router.navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) }),
    );

    if (
      wasOpen &&
      returnToPreviousThread &&
      !foldedSplit &&
      routeKeyAfterArchive === threadKey &&
      !navigatedDuringArchive
    ) {
      const previous = resolveVisitTargetAfterPark(threadRef);
      if (previous?.kind === "server") landedOn = scopedThreadKey(previous.threadRef);
      const navigationResult = await settlePromise((): Promise<unknown> =>
        previous === null
          ? handleNewThread(
              readNewThreadProjectRef(scopeProjectRef(thread.environmentId, thread.projectId)),
            )
          : previous.kind === "draft"
            ? router.navigate({ to: "/draft/$draftId", params: { draftId: previous.draftId } })
            : router.navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(previous.threadRef),
              }),
      );
      if (navigationResult._tag === "Failure") {
        return navigationResult;
      }
      return archiveResult;
    }

    return archiveResult;
  };

  const deleteThread = async (
    target: ScopedThreadRef,
    opts: { deletedThreadKeys?: ReadonlySet<string> } = {},
  ) => {
    const permissionFailure = threadOperationFailure(target, m);
    if (permissionFailure) return permissionFailure;
    const liveResolved = resolveThreadTarget(target);
    const archivedThread = liveResolved === null ? readArchivedThreadShell(target) : null;
    const resolved =
      liveResolved ?? (archivedThread ? { thread: archivedThread, threadRef: target } : null);
    if (!resolved) {
      let threads = readEnvironmentThreadRefs(target.environmentId).flatMap((ref) => {
        const shell = readThreadShell(ref);
        return shell === null ? [] : [{ id: shell.id, lineage: shell.lineage }];
      });
      if (
        appAtomRegistry.get(environmentServerConfigsAtom).get(target.environmentId)
          ?.shellThreadFamilies
      ) {
        const family = await loadThreadFamily({
          environmentId: target.environmentId,
          input: { threadId: target.threadId },
        });
        if (family._tag === "Success") threads = [...family.value.threads];
      }
      const result = await deleteThreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      });
      if (result._tag === "Success") {
        for (const ref of [
          target,
          ...threads
            .filter(
              (entry) =>
                entry.lineage.sideChat === true && entry.lineage.parentThreadId === target.threadId,
            )
            .map((entry) => scopeThreadRef(target.environmentId, entry.id)),
        ]) {
          releaseComposerDraftUploads(ref);
          clearComposerDraftForThread(ref);
          removeThreadDetailsExpanded(ref);
        }
        expireThreadUndos(target, [...LIST_PLACEMENT_UNDO_KINDS, "archive"]);
        refreshArchivedThreadsForEnvironment(target.environmentId);
        // Audio owned by a deleted thread must not keep playing with no
        // control anywhere.
        stopListeningForThread(target.environmentId, target.threadId);
        clearTerminalUiState(target);
        clearDeletedThreadPanelState(target);
      }
      return result;
    }
    const { thread, threadRef } = resolved;
    const threads = readEnvironmentThreadRefs(threadRef.environmentId).flatMap((ref) => {
      const shell = readThreadShell(ref);
      return shell === null ? [] : [shell];
    });
    const archivedThreads =
      archivedThread !== null ? readArchivedThreadShells(threadRef.environmentId) : [];
    const liveThreadIds = new Set(threads.map((entry) => entry.id));
    const knownThreads = [
      ...threads,
      ...archivedThreads.filter((entry) => !liveThreadIds.has(entry.id)),
    ];
    const threadProject =
      readProject({
        environmentId: threadRef.environmentId,
        projectId: thread.projectId,
      }) ??
      (archivedThread !== null
        ? readArchivedProject({
            environmentId: threadRef.environmentId,
            projectId: thread.projectId,
          })
        : null);
    const deletedIds =
      opts.deletedThreadKeys && opts.deletedThreadKeys.size > 0
        ? new Set<ThreadId>(
            [...opts.deletedThreadKeys].flatMap((threadKey) => {
              const ref = parseScopedThreadKey(threadKey);
              return ref && ref.environmentId === threadRef.environmentId ? [ref.threadId] : [];
            }),
          )
        : undefined;
    const environmentConfig = appAtomRegistry
      .get(environmentServerConfigsAtom)
      .get(threadRef.environmentId);
    const family =
      environmentConfig?.shellThreadFamilies === true && thread.worktreePath !== null
        ? await loadThreadFamily({
            environmentId: threadRef.environmentId,
            input: { threadId: threadRef.threadId },
          })
        : null;
    const entries =
      family?._tag === "Success" ? [...knownThreads, ...family.value.threads] : knownThreads;
    const removedIds = new Set<ThreadId>(deletedIds);
    const visited = new Set<ThreadId>([threadRef.threadId, ...removedIds]);
    // Mirror Orchestrator.liveDeletionCascadeIds: side chats and subagents cascade.
    for (const parentId of visited) {
      for (const { id, lineage } of entries) {
        if (lineage.parentThreadId !== parentId) continue;
        if (lineage.sideChat === true || lineage.relationshipToParent === "subagent") {
          visited.add(id);
          removedIds.add(id);
        }
      }
    }
    const survivingThreads = knownThreads.filter(
      (entry) => entry.id === threadRef.threadId || !removedIds.has(entry.id),
    );
    const readSurvivingLiveThreads = () =>
      readEnvironmentThreadRefs(threadRef.environmentId).flatMap((ref) => {
        const shell = readThreadShell(ref);
        return shell === null || shell.id === threadRef.threadId || removedIds.has(shell.id)
          ? []
          : [shell];
      });
    const findOrphanedWorktreePath = async () => {
      const liveProjects = readProjects().filter(
        (project) => project.environmentId === threadRef.environmentId,
      );
      const archivedProjects =
        archivedThread !== null ? readArchivedProjects(threadRef.environmentId) : [];
      const knownProjects = [...liveProjects, ...archivedProjects];
      const worktreePath = getOrphanedWorktreePathForThread(
        survivingThreads,
        threadRef.threadId,
        knownProjects,
      );
      if (worktreePath === null) {
        return null;
      }
      // A shell that leaves idle subagent children out cannot prove nobody else uses the
      // worktree, so the server's list decides. A failed read keeps the worktree.
      if (environmentConfig?.shellThreadFamilies === true) {
        const occupants = await loadWorktreeThreadIds({
          environmentId: threadRef.environmentId,
          input: { worktreePath },
        });
        return occupants._tag === "Success" &&
          !occupants.value.threadIds.some(
            (threadId) => threadId !== threadRef.threadId && !removedIds.has(threadId),
          )
          ? worktreePath
          : null;
      }
      // Without worktreeThreadIds, deleting an archived thread must re-check a fresh
      // archived snapshot so a concurrent archive on another client keeps its checkout.
      if (archivedThread === null) {
        return worktreePath;
      }
      const freshArchived = await loadArchivedShellSnapshot({
        environmentId: threadRef.environmentId,
        input: {},
      });
      if (freshArchived._tag !== "Success") {
        return null;
      }
      const survivingFreshArchived = freshArchived.value.threads.filter(
        (entry) => entry.id !== threadRef.threadId && !removedIds.has(entry.id),
      );
      const currentLiveProjects = readProjects().filter(
        (project) => project.environmentId === threadRef.environmentId,
      );
      return getOrphanedWorktreePathForThread(
        [...survivingThreads, ...readSurvivingLiveThreads(), ...survivingFreshArchived],
        threadRef.threadId,
        [...knownProjects, ...currentLiveProjects, ...freshArchived.value.projects],
      );
    };
    const orphanedWorktreePath = await findOrphanedWorktreePath();
    const displayWorktreePath = orphanedWorktreePath
      ? formatWorktreePathForDisplay(orphanedWorktreePath)
      : null;
    const localApi = readLocalApi();
    let canDeleteWorktree = false;
    if (
      orphanedWorktreePath !== null &&
      threadProject !== null &&
      !isScratchProject(threadProject, environmentConfig?.scratchWorkspaceRoot) &&
      localApi
    ) {
      const sessionResult = await loadSessionState(threadRef.environmentId);
      const permissionFailure = threadOperationFailure(threadRef, m);
      if (permissionFailure) return permissionFailure;
      canDeleteWorktree =
        sessionResult._tag === "Success" &&
        appAtomRegistry.get(
          vcsEnvironment.removeDeletedThreadWorktree.permissionAtom(threadRef.environmentId),
        );
    }
    let shouldDeleteWorktree = false;
    const environmentSettings = environmentConfig?.settings;
    const automaticWorktreeCleanup = environmentSettings
      ? resolveWorktreeCleanup(environmentSettings, thread.projectId).worktreeOnDelete
      : false;
    if (canDeleteWorktree && localApi && !automaticWorktreeCleanup) {
      const confirmationResult = await settlePromise(() =>
        localApi.dialogs.confirm(
          [
            m(msg("This thread is the only one linked to this worktree:")),
            displayWorktreePath ?? orphanedWorktreePath,
            "",
            m(msg("Delete the worktree too?")),
          ].join("\n"),
          { variant: "destructive" },
        ),
      );
      if (confirmationResult._tag === "Failure") {
        return confirmationResult;
      }
      shouldDeleteWorktree = confirmationResult.value;
    }

    // Not awaited: a thread's commands run in order, and the delete hides the row at once.
    if (thread.runtime !== null) {
      void stopThreadSession({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      });
    }

    const deletedThreadIds = deletedIds ?? new Set<ThreadId>();
    const currentRouteThreadRef = getCurrentRouteThreadRef();
    const shouldNavigateToFallback =
      currentRouteThreadRef?.threadId === threadRef.threadId &&
      currentRouteThreadRef.environmentId === threadRef.environmentId;
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads,
      deletedThreadId: threadRef.threadId,
      deletedThreadIds,
      sortOrder: sidebarThreadSortOrder,
      now: new Date().toISOString(),
      delegatedUnderParent: readDelegatedUnderParent(),
    });
    let navigatedDuringDelete = false;
    // The missing-thread redirect and the index draft replace this entry; any other history
    // action while the delete is pending is the user's own choice, which must win.
    const stopWatchingHistory = router.history.subscribe(({ action }) => {
      if (action.type !== "REPLACE") navigatedDuringDelete = true;
    });
    const deleteResult = await deleteThreadMutation({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }).finally(stopWatchingHistory);
    if (deleteResult._tag === "Failure") {
      return deleteResult;
    }
    expireThreadUndos(threadRef, [...LIST_PLACEMENT_UNDO_KINDS, "archive"]);
    refreshArchivedThreadsForEnvironment(threadRef.environmentId);
    // Audio owned by a deleted thread must not keep playing with no
    // control anywhere.
    stopListeningForThread(threadRef.environmentId, threadRef.threadId);
    releaseComposerDraftUploads(threadRef);
    clearComposerDraftForThread(threadRef);
    // The server deletes the thread's side chats with it.
    const cleanedSideChats = new Set<ThreadId>();
    for (const entry of entries) {
      if (
        entry.lineage.sideChat !== true ||
        entry.lineage.parentThreadId !== threadRef.threadId ||
        cleanedSideChats.has(entry.id)
      ) {
        continue;
      }
      cleanedSideChats.add(entry.id);
      const sideChatRef = scopeThreadRef(threadRef.environmentId, entry.id);
      releaseComposerDraftUploads(sideChatRef);
      clearComposerDraftForThread(sideChatRef);
      removeThreadDetailsExpanded(sideChatRef);
    }
    clearProjectDraftThreadById(
      scopeProjectRef(threadRef.environmentId, thread.projectId),
      threadRef,
    );
    clearTerminalUiState(threadRef);
    clearDeletedThreadPanelState(threadRef);

    if (shouldNavigateToFallback && !navigatedDuringDelete) {
      const fallbackThread = fallbackThreadId
        ? readThreadShell(scopeThreadRef(threadRef.environmentId, fallbackThreadId))
        : null;
      await navigateAfterThreadDeletion(() =>
        fallbackThread
          ? router.navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(
                scopeThreadRef(fallbackThread.environmentId, fallbackThread.id),
              ),
              replace: true,
            })
          : router.navigate({ to: "/", replace: true }),
      );
    }

    if (!shouldDeleteWorktree || !orphanedWorktreePath || !threadProject) {
      return deleteResult;
    }
    const removeResult = appAtomRegistry.get(
      vcsEnvironment.removeDeletedThreadWorktree.permissionAtom(threadRef.environmentId),
    )
      ? await removeDeletedThreadWorktree({
          environmentId: threadRef.environmentId,
          input: {
            cwd: threadProject.workspaceRoot,
            path: orphanedWorktreePath,
            threadId: threadRef.threadId,
          },
        })
      : AsyncResult.failure(
          Cause.fail(
            new EnvironmentAuthorizationError({
              message: m(msg("This connection can no longer remove worktrees.")),
              requiredScope: AuthSourceControlWriteScope,
            }),
          ),
        );
    const refreshResult =
      removeResult._tag === "Success"
        ? await refreshVcsStatus({
            environmentId: threadRef.environmentId,
            input: { cwd: threadProject.workspaceRoot },
          })
        : null;
    const cleanupFailure =
      removeResult._tag === "Failure"
        ? removeResult
        : refreshResult?._tag === "Failure"
          ? refreshResult
          : null;
    if (cleanupFailure) {
      const removalFailed = removeResult._tag === "Failure";
      const error = squashAtomCommandFailure(cleanupFailure);
      const message =
        gitCommandErrorDetail(error) ??
        thrownErrorMessage(error, m) ??
        m(msg("An error occurred."));
      console.error("Worktree cleanup failed after thread deletion", {
        threadId: threadRef.threadId,
        projectCwd: threadProject.workspaceRoot,
        worktreePath: orphanedWorktreePath,
        error,
      });
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: removalFailed
            ? m(msg("Failed to delete worktree"))
            : m(msg("Worktree deleted, but Git status refresh failed")),
          description: removalFailed
            ? m(
                msg`Could not remove ${{ path: displayWorktreePath ?? orphanedWorktreePath }}. ${{ message }}`,
              )
            : message,
        }),
      );
      // Cleanup has its own toast; reporting its failure would falsely imply deletion failed.
    }
    return deleteResult;
  };

  const unsettleThread = async (target: ScopedThreadRef, restoreUnsettledAt?: string | null) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSettlementUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    ThreadUndo.invalidate("settle", scopedThreadKey(target));
    // reason "user" pins active until real activity, suppressing auto-settle.
    return unsettleThreadMutation({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        reason: "user",
        ...(restoreUnsettledAt === undefined ? {} : { restoreUnsettledAt }),
      },
    });
  };

  /**
   * Fork: the one user-facing archive path: archive now, when done, or cancel
   * (`resolveArchiveToggleAction`). A changed `expectedAction` does nothing; archiving now
   * confirms when set, any discard of queued messages confirms, and failures toast. Concurrent
   * attempts collapse into one; `onApplied` runs once the request lands, before navigation.
   */
  const attemptArchiveThread = async (
    target: ScopedThreadRef,
    opts: {
      expectedAction?: ArchiveToggleAction;
      onApplied?: () => void;
    } = {},
  ) => {
    const threadKey = scopedThreadKey(target);
    if (archivingThreadKeys.has(threadKey)) return;
    // Re-reads after a confirmation: a changed action does nothing; a larger discard asks again.
    const run = async (confirmed?: {
      readonly action: ArchiveToggleAction;
      readonly discarded: ArchiveQueuedMessageDiscard;
    }): Promise<void> => {
      const resolved = resolveThreadTarget(target);
      if (!resolved || resolved.thread.archivedAt !== null) return;
      const toggleAction = resolveArchiveToggleAction(resolved.thread);
      if (opts.expectedAction !== undefined && opts.expectedAction !== toggleAction) return;
      if (confirmed !== undefined && confirmed.action !== toggleAction) return;
      // Discarding queued messages, including those of side chats the archive takes, always
      // confirms; otherwise only archiving now does, when set.
      const discarded = archiveDiscardedQueuedMessages(resolved.thread, readThreadShells());
      if (
        confirmed === undefined
          ? discarded.total > 0 || (toggleAction === "archive" && confirmThreadArchive)
          : discardExceedsConfirmed(discarded, confirmed.discarded)
      ) {
        const localApi = readLocalApi();
        if (!localApi) return;
        const answer = await settlePromise(() =>
          localApi.dialogs.confirm(
            discarded.total > 0
              ? queuedMessageDiscardPrompt(resolved.thread.title, toggleAction, discarded)
              : `Archive thread "${resolved.thread.title}"?`,
          ),
        );
        if (answer._tag === "Failure" || !answer.value) return;
        return run({ action: toggleAction, discarded });
      }
      if (toggleAction !== "archive") {
        // Scheduling and cancelling are reversible, so only discards confirm them.
        const input = { threadId: target.threadId };
        const result = await (toggleAction === "cancel"
          ? cancelThreadArchiveMutation({ environmentId: target.environmentId, input })
          : scheduleThreadArchiveMutation({
              environmentId: target.environmentId,
              input: { ...input, afterTurn: true },
            }));
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Unable to update thread archive",
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            );
          }
          return;
        }
        opts.onApplied?.();
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: toggleAction === "cancel" ? "Archive cancelled" : "Archive when done",
            description:
              toggleAction === "cancel"
                ? "This thread will stay open."
                : "Archives when the current turn and background work finish.",
          }),
        );
        return;
      }
      let didArchive = false;
      const result = await archiveThread(target, {
        onArchived: () => {
          didArchive = true;
          opts.onApplied?.();
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: didArchive
              ? "Thread archived, but navigation failed"
              : "Failed to archive thread",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    };
    archivingThreadKeys.add(threadKey);
    await run().finally(() => archivingThreadKeys.delete(threadKey));
  };

  const setThreadAutoSettle = async (target: ScopedThreadRef, enabled: boolean) => {
    if (!readEnvironmentSupportsAutoSettleOptOut(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadAutoSettleOptOutUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    return setThreadAutoSettleMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, enabled },
    });
  };

  const setThreadActiveMark = async (target: ScopedThreadRef, marked: boolean) => {
    if (!readEnvironmentSupportsActiveMark(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadActiveMarkUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    return setThreadActiveMarkMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, marked },
    });
  };

  const sendPin = async (target: ScopedThreadRef, opts: { orderKey?: string | null } = {}) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadPinningUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const orderKey =
      opts.orderKey === undefined ? topOfPinnedRunOrderKey() : (opts.orderKey ?? undefined);
    ThreadUndo.invalidate("pin", scopedThreadKey(target));
    // Pinning clears snooze, so older Settled or Snoozed undos would fight this pin.
    ThreadUndo.invalidate("settle", scopedThreadKey(target));
    ThreadUndo.invalidate("snooze", scopedThreadKey(target));
    return pinThreadMutation({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        ...(orderKey !== undefined ? { orderKey } : {}),
      },
    });
  };

  const pinThread = async (target: ScopedThreadRef, opts: { orderKey?: string } = {}) => {
    const result = await sendPin(target, opts);
    if (result._tag === "Success") announce(m(msg("Pinned 1 thread")));
    return result;
  };

  const unpinThread = async (target: ScopedThreadRef) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadPinningUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const thread = readThreadShell(target);
    const undoPlan = ThreadUndo.planThreadUndo("unpin", thread);
    const action = ThreadUndo.begin("pin", scopedThreadKey(target));
    const result = await unpinThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    if (result._tag === "Success" && action.isCurrent()) {
      showThreadUndoNotice({
        action: "Unpinned",
        claim: action,
        undo: () => runUndoPlan(target, undoPlan),
        failureTitle: msg("Failed to undo unpin"),
      });
    } else {
      action.finish();
    }
    return result;
  };

  const settleThread = async (target: ScopedThreadRef) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSettlementUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const resolved = resolveThreadTarget(target);
    const nowIso = new Date().toISOString();
    const wokeAt = resolved ? threadWokeAt(resolved.thread, { now: nowIso }) : null;
    // Fork: restore only a timed snooze that still held; an expired or
    // raised-hand one had already woken. Settling stops the work an "until
    // it's done" snooze waits on (DECISIONS Q3.1), so that snooze would have
    // woken: never restore it.
    const restoresSnooze =
      resolved !== null &&
      resolved.thread.snoozedUntilRunId == null &&
      effectiveSnoozed(resolved.thread, { now: nowIso });
    const undoPlan = ThreadUndo.planThreadUndo(
      "settle",
      resolved && {
        ...resolved.thread,
        snoozedUntil: restoresSnooze ? resolved.thread.snoozedUntil : null,
      },
    );
    // An older unpin/snooze Undo would re-pin or re-snooze, and the server
    // treats either as a promotion that un-settles; settling supersedes them.
    ThreadUndo.invalidate("pin", scopedThreadKey(target));
    ThreadUndo.invalidate("snooze", scopedThreadKey(target));
    const action = ThreadUndo.begin("settle", scopedThreadKey(target));
    const result = await settleThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    if (result._tag !== "Success") {
      action.finish();
      return result;
    }
    if (wokeAt !== null) {
      markThreadVisited(scopedThreadKey(target), wokeAt);
    }
    showThreadUndoNotice({
      action: "Settled",
      claim: action,
      undo: () => runUndoPlan(target, undoPlan),
      failureTitle: msg("Failed to undo settle"),
    });
    return result;
  };

  const requestUnpinConfirmation = (message: string) => {
    const localApi = readLocalApi();
    return requestThreadUnpinConfirmation({
      enabled: confirmThreadUnpin,
      message,
      confirm: localApi ? (text) => localApi.dialogs.confirm(text) : null,
    });
  };

  /** Asks once for a whole group; pass the result to confirmAndUnpinThread for each member. */
  const requestThreadGroupUnpinConfirmation = (groupName: string) =>
    requestUnpinConfirmation(
      [
        m(msg`Unpin group "${{ name: groupName }}"?`),
        m(msg("This will move the group's threads out of your pinned section.")),
      ].join("\n"),
    );

  const requestThreadsUnpinConfirmation = (count: number) =>
    requestUnpinConfirmation(
      [
        m(
          msg`${plural(
            { count },
            { one: part`Unpin ${{ count }} thread?`, other: part`Unpin ${{ count }} threads?` },
          )}`,
        ),
        m(msg("This will move these threads out of your pinned section.")),
      ].join("\n"),
    );

  const confirmAndUnpinThread = async (
    target: ScopedThreadRef,
    confirmation?: ReturnType<typeof requestUnpinConfirmation>,
  ) => {
    const permissionFailure = threadOperationFailure(target, m);
    if (permissionFailure) return permissionFailure;
    const title = resolveThreadTarget(target)?.thread.title;
    const confirmationResult = await (confirmation ??
      requestUnpinConfirmation(
        [
          title === undefined
            ? m(msg('Unpin thread "this thread"?'))
            : m(msg`Unpin thread "${{ title }}"?`),
          m(msg("This will move the thread out of your pinned section.")),
        ].join("\n"),
      ));
    if (confirmationResult._tag === "Failure") {
      return confirmationResult;
    }
    if (!confirmationResult.value) {
      return AsyncResult.success(undefined);
    }
    return unpinThread(target);
  };

  const reorderPinnedThread = async (target: ScopedThreadRef, orderKey: string) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadPinReorderUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    ThreadUndo.invalidate("pin", scopedThreadKey(target));
    return reorderPinnedThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey },
    });
  };

  const reorderActiveThread = async (target: ScopedThreadRef, orderKey: string) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadActiveReorderUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    return reorderActiveThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey },
    });
  };

  /** Fork: move a thread into a custom group (null: Active). */
  const setThreadCustomGroup = async (target: ScopedThreadRef, customGroupId: string | null) => {
    if (!readEnvironmentSupportsCustomGroups(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadCustomGroupsUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    return setThreadCustomGroupMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, customGroupId },
    });
  };

  const unsnoozeThread = async (target: ScopedThreadRef) => {
    if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSnoozeUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    ThreadUndo.invalidate("snooze", scopedThreadKey(target));
    return unsnoozeThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, reason: "user" },
    });
  };

  const snoozeThread = async (
    target: ScopedThreadRef,
    snoozedUntil: string | null,
    options?: {
      readonly untilDone?: boolean;
      /** Other threads snoozed in the same batch: never a place to land. */
      readonly alsoParking?: ReadonlySet<string> | undefined;
      /** Where to go when the reader was on the thread and no previous one is left. */
      readonly moveOnFallback?: (() => void) | null;
    },
  ) => {
    const untilDone = options?.untilDone === true;
    // Fork: only "until it's done" omits the wake time, and it needs
    // threadSnoozeUntilDone: older servers drop the flag and would park the
    // thread indefinitely.
    if (
      !readEnvironmentServerConfigLoaded(target.environmentId) ||
      (untilDone
        ? snoozedUntil !== null || !readEnvironmentSupportsSnoozeUntilDone(target.environmentId)
        : snoozedUntil === null)
    ) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSnoozeUnsupportedError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const resolved = resolveThreadTarget(target);
    if (resolved && !canSnooze(resolved.thread)) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadSnoozeBlockedError({
            environmentId: resolved.threadRef.environmentId,
            threadId: resolved.threadRef.threadId,
          }),
        ),
      );
    }
    // Read before the snooze replaces it: Undo puts an earlier wake time back.
    const undoPlan = ThreadUndo.planThreadUndo("snooze", resolved?.thread);
    const threadKey = scopedThreadKey(target);
    const routeKeyNow = () => {
      const routeRef = getCurrentRouteThreadRef();
      return routeRef === null ? null : scopedThreadKey(routeRef);
    };
    // Only a reader who had the thread open when snoozing moves on; opening
    // it during the await is a choice to look at it.
    const wasOpen = routeKeyNow() === threadKey;
    const action = ThreadUndo.begin("snooze", threadKey);
    const result = await snoozeThreadMutation({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil, ...(untilDone ? { untilDone } : {}) },
    });
    if (result._tag !== "Success") {
      action.finish();
      return result;
    }
    showThreadUndoNotice({
      action: "Snoozed",
      claim: action,
      undo: () => runUndoPlan(target, undoPlan),
      failureTitle:
        undoPlan[0].action === "snooze"
          ? msg("Failed to undo snooze")
          : msg("Failed to wake thread"),
    });
    // A reader still on the snoozed thread moves back to the thread they
    // visited before it (the Ctrl+Tab target) unless that setting is off; in a
    // split, the other pane takes over instead. A navigation made during the
    // await wins over ours.
    const routeKey = routeKeyNow();
    const navigateToThread = (ref: ScopedThreadRef) =>
      router.navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
    if (
      !foldSplitForParkedThread(threadKey, routeKey, navigateToThread) &&
      wasOpen &&
      returnToPreviousThread &&
      shouldNavigateAfterThreadPark({
        threadKey,
        currentThreadKey: routeKey,
        action: "snooze",
        now: new Date().toISOString(),
        thread: readThreadShell(target),
      })
    ) {
      const previous = resolveVisitTargetAfterPark(target, options?.alsoParking);
      if (previous === null) {
        options?.moveOnFallback?.();
      } else if (previous.kind === "draft") {
        void router
          .navigate({ to: "/draft/$draftId", params: { draftId: previous.draftId } })
          .catch(() => undefined);
      } else {
        void navigateToThread(previous.threadRef).catch(() => undefined);
      }
    }
    return result;
  };

  const runUndoPlan = (target: ScopedThreadRef, plan: ThreadUndo.ThreadUndoPlan) => {
    let cancelledOnDevice = false;
    return ThreadUndo.executeThreadUndo(
      plan,
      async (step) => {
        if (
          cancelledOnDevice &&
          !ThreadUndo.restoresAfterDeviceCancel(step, readThreadShell(target))
        ) {
          return AsyncResult.success(undefined);
        }
        switch (step.action) {
          case "unsettle": {
            const result = await unsettleThread(target, step.restoreUnsettledAt);
            cancelledOnDevice =
              result._tag === "Success" && ThreadUndo.cancelledOnDevice(result.value);
            return result;
          }
          case "unsnooze":
            return unsnoozeThread(target);
          case "pin":
            return sendPin(target, step.orderKey === undefined ? {} : { orderKey: step.orderKey });
          case "reorderActive":
            return reorderActiveThread(target, step.orderKey);
          case "snooze": {
            const result = await ThreadUndo.restoreSnooze(plan, step, () =>
              snoozeThreadMutation({
                environmentId: target.environmentId,
                input: { threadId: target.threadId, snoozedUntil: step.snoozedUntil },
              }),
            );
            if (result === "wake") return unsnoozeThread(target);
            return result === "skip" ? AsyncResult.success(undefined) : result;
          }
        }
      },
      (result) => result._tag === "Success",
    );
  };

  const confirmAndDeleteThread = async (target: ScopedThreadRef, knownTitle?: string) => {
    const permissionFailure = threadOperationFailure(target, m);
    if (permissionFailure) return permissionFailure;
    const localApi = readLocalApi();
    const resolved = resolveThreadTarget(target);

    if (confirmThreadDelete && localApi) {
      const title =
        resolved?.thread.title ?? knownTitle ?? readArchivedThreadShell(target)?.title ?? null;
      const confirmationResult = await settlePromise(() =>
        localApi.dialogs.confirm(
          [
            title === null
              ? m(msg('Delete thread "this thread"?'))
              : m(msg`Delete thread "${{ title }}"?`),
            m(msg("This permanently clears conversation history for this thread.")),
          ].join("\n"),
          { variant: "destructive" },
        ),
      );
      if (confirmationResult._tag === "Failure") {
        return confirmationResult;
      }
      if (!confirmationResult.value) {
        return AsyncResult.success(undefined);
      }
    }

    return deleteThread(target);
  };

  /**
   * Forks the whole conversation into a new thread and opens it in `pane` (default: the
   * active one), unless the reader navigated while the copy was on its way.
   */
  const forkThread = async (target: ScopedThreadRef, opts: { pane?: ThreadPaneId } = {}) => {
    const threadKey = scopedThreadKey(target);
    // Interrupted, not a plain failure: callers treat interrupts as silent
    // no-ops, which is right for a duplicate click.
    if (forkingThreadKeys.has(threadKey)) return AsyncResult.failure(Cause.interrupt());
    const thread = readThreadShell(target);
    const forkTarget =
      thread === null ? null : conversationForkTarget(thread, readConversationForkOptions(thread));
    if (forkTarget === null) {
      return AsyncResult.failure(
        Cause.fail(
          new ThreadForkUnavailableError({
            environmentId: target.environmentId,
            threadId: target.threadId,
          }),
        ),
      );
    }
    const startedSplit = useThreadSplitStore.getState();
    const pane = opts.pane ?? startedSplit.activePaneId;
    const startedHref = router.state.location.href;
    const startedSecondaryRef = startedSplit.secondaryRef;
    const startedSplitMounted = startedSplit.splitMounted;
    const run = async () => {
      let targetThreadId = newThreadId();
      if (forkTarget.type === "run") {
        const result = await forkThreadMutation({
          environmentId: target.environmentId,
          input: { sourceThreadId: target.threadId, targetThreadId, runId: forkTarget.runId },
        });
        if (result._tag === "Failure") return result;
      } else {
        // A runless imported thread forks its native session server-side.
        const result = await forkImportedThreadMutation({
          environmentId: target.environmentId,
          input: { threadId: target.threadId },
        });
        if (result._tag === "Failure") return result;
        targetThreadId = result.value.threadId;
      }
      const targetThreadRef = scopeThreadRef(target.environmentId, targetThreadId);
      if (!(await waitForThreadShell(targetThreadRef))) {
        return AsyncResult.failure(
          Cause.fail(
            new ThreadForkNotSyncedError({
              environmentId: target.environmentId,
              threadId: targetThreadId,
            }),
          ),
        );
      }
      const split = useThreadSplitStore.getState();
      if (
        router.state.location.href !== startedHref ||
        split.secondaryRef !== startedSecondaryRef ||
        split.splitMounted !== startedSplitMounted
      ) {
        return AsyncResult.success(targetThreadId);
      }
      const navigation = await settlePromise(
        async () =>
          openThreadInActivePane({
            targetRef: targetThreadRef,
            routeThreadRef: getCurrentRouteThreadRef(),
            paneOverride: pane,
            navigateToPrimary: () =>
              router.navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(targetThreadRef),
              }),
          }).completion,
      );
      return navigation._tag === "Failure" ? navigation : AsyncResult.success(targetThreadId);
    };
    forkingThreadKeys.add(threadKey);
    return run().finally(() => forkingThreadKeys.delete(threadKey));
  };

  return {
    archiveThread,
    attemptArchiveThread,
    unarchiveThread,
    deleteThread,
    confirmAndDeleteThread,
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    confirmAndUnpinThread,
    requestThreadGroupUnpinConfirmation,
    requestThreadsUnpinConfirmation,
    reorderPinnedThread,
    reorderActiveThread,
    setThreadCustomGroup,
    markThreadUnread,
    setThreadAutoSettle,
    setThreadActiveMark,
    forkThread,
    turnThreadIntoProject: (target: ScopedThreadRef) =>
      createProjectFromThread({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      }),
  };
}

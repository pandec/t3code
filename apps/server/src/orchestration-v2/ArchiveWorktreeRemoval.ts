/**
 * Fork: removes only a clean, attached, linked worktree that is not a project checkout or an SP
 * Labs lab and that no other unarchived thread uses. Never forced (Git also keeps locked
 * worktrees); the branch is always kept. Callers get the reason a worktree was kept instead of an
 * error.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import { mayBeSpLabWorktree } from "../labs/labWorktree.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isLinkedWorktree, linkedAdminDir, undoStoppedRemoval } from "../vcs/worktreeRemoval.ts";
import {
  canonicalWorkspacePath,
  reserveWorkspace,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import { formatArchiveThreadDetails, worktreeRemovalRequest } from "./DeferredArchive.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export const WORKTREE_KEPT_DETAIL = {
  noWorktree: "This thread has no worktree to remove.",
  notWorktree:
    "Only linked Git worktrees can be removed; this path is a main checkout or not a repository.",
  projectCheckout: "Refusing to remove a project checkout.",
  labWorktree: "SP Labs owns this worktree (.sp-lab.json); the worktree was kept.",
  noProject: "The thread's project no longer exists.",
  shared: "Another unarchived thread uses this worktree.",
  pendingMove: "Another thread is waiting to switch into this worktree.",
  detached: "Detached worktrees need manual removal to keep unreferenced commits.",
  dirty: "The worktree has uncommitted or untracked changes.",
  busy: "Another operation is using this worktree. Archive again after it finishes.",
  gitRefused: "Git refused to remove the worktree; it may be locked.",
  reopened: "The thread was unarchived before its worktree was removed; the worktree was kept.",
  sessionStopFailed: "The thread's agent session did not stop; the worktree was kept.",
  sessionStillStopping: "The thread's agent session is still stopping; the worktree was kept.",
} as const;

/** How often and how long removal waits for the archive's queued session and terminal stops. */
const STOP_POLL_INTERVAL = "250 millis";
const STOP_WAIT_TIMEOUT = "30 seconds";

export class ArchiveWorktreeRemoval extends Context.Service<
  ArchiveWorktreeRemoval,
  {
    /**
     * Why `threadId`'s worktree could not be removed, ignoring uncommitted
     * changes (a running turn may still commit them) and the live side chats
     * its archive takes along; null when allowed.
     */
    readonly blocker: (threadId: ThreadId) => Effect.Effect<string | null>;
    /**
     * Waits for the queued session and terminal stops to settle, then removes `worktreePath` if
     * every guard passes and removal is still pending (a message or unarchive can reopen it).
     * Returns why it was kept, or null once it is gone.
     */
    readonly remove: (input: {
      readonly threadId: ThreadId;
      readonly worktreePath: string;
    }) => Effect.Effect<string | null>;
  }
>()("t3/orchestration-v2/ArchiveWorktreeRemoval") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const contains = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };

  /**
   * Guards that hold regardless of the working tree's contents. Before the archive, the thread's
   * live side chats do not count as sharing: its archive takes them along.
   */
  const structuralBlocker = Effect.fn("ArchiveWorktreeRemoval.structuralBlocker")(function* (
    threadId: ThreadId,
    worktreePath: string,
    beforeArchive = false,
  ) {
    const root = yield* canonicalWorkspacePath(worktreePath);
    if (!(yield* isLinkedWorktree(root).pipe(Effect.orElseSucceed(() => false)))) {
      return WORKTREE_KEPT_DETAIL.notWorktree;
    }
    if (yield* mayBeSpLabWorktree(fs, path, root)) return WORKTREE_KEPT_DETAIL.labWorktree;
    const projectShells = yield* projects.listShells();
    for (const project of projectShells) {
      if (contains(root, yield* canonicalWorkspacePath(project.workspaceRoot))) {
        return WORKTREE_KEPT_DETAIL.projectCheckout;
      }
    }
    const active = yield* threads.getShellSnapshot({ location: "active" });
    const sharing: Array<OrchestrationV2ThreadShell> = [];
    const moving: Array<OrchestrationV2ThreadShell> = [];
    for (const thread of active.threads) {
      if (thread.id === threadId || thread.deletedAt !== null) continue;
      const followsArchive =
        beforeArchive &&
        thread.lineage.sideChat === true &&
        thread.lineage.parentThreadId === threadId;
      const cwd =
        thread.worktreePath ??
        projectShells.find((project) => project.id === thread.projectId)?.workspaceRoot;
      if (
        !followsArchive &&
        cwd !== undefined &&
        contains(root, yield* canonicalWorkspacePath(cwd))
      ) {
        sharing.push(thread);
      }
      if (
        thread.worktreeSwitch?.status === "pending" &&
        contains(root, yield* canonicalWorkspacePath(thread.worktreeSwitch.targetPath))
      ) {
        moving.push(thread);
      }
    }
    if (sharing.length > 0 || moving.length > 0) {
      return [
        ...(sharing.length > 0
          ? [`${WORKTREE_KEPT_DETAIL.shared} ${formatArchiveThreadDetails(sharing)}.`]
          : []),
        ...(moving.length > 0
          ? [`${WORKTREE_KEPT_DETAIL.pendingMove} ${formatArchiveThreadDetails(moving)}.`]
          : []),
      ].join(" ");
    }
    // Read the live checkout: thread metadata does not track a detached HEAD.
    const status = yield* git.statusDetailsLocal(root, { includeDivergence: false });
    if (!status.isRepo) return WORKTREE_KEPT_DETAIL.notWorktree;
    if (status.branch === null) return WORKTREE_KEPT_DETAIL.detached;
    return status.hasWorkingTreeChanges ? WORKTREE_KEPT_DETAIL.dirty : null;
  });

  // The workspace lease helpers resolve paths through the platform services.
  const providePlatform = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const describeFailure =
    (operation: "check" | "removal") =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | string, never, R> =>
      effect.pipe(
        Effect.catch((error) =>
          Effect.logWarning(`archive worktree ${operation} failed`, { error }).pipe(
            Effect.as(`The worktree ${operation} failed; the worktree was kept.`),
          ),
        ),
      );

  const blocker = Effect.fn("ArchiveWorktreeRemoval.blocker")(
    function* (threadId: ThreadId) {
      const { thread } = yield* threads.getThreadRecords(threadId, []);
      if (thread.worktreePath === null) return WORKTREE_KEPT_DETAIL.noWorktree;
      if (!(yield* fs.exists(thread.worktreePath))) return null;
      const reason = yield* structuralBlocker(threadId, thread.worktreePath, true);
      return reason === WORKTREE_KEPT_DETAIL.dirty ? null : reason;
    },
    describeFailure("check"),
    providePlatform,
  );

  /**
   * Other archived threads in the checkout; their archive stops may still be running there. The
   * thread's side chats, archived along with it, count as its own.
   */
  const sharingArchivedThreadIds = Effect.fn("ArchiveWorktreeRemoval.sharingArchivedThreadIds")(
    function* (threadId: ThreadId, worktreePath: string) {
      const root = yield* canonicalWorkspacePath(worktreePath);
      const archived = yield* threads.getShellSnapshot({ location: "archive" });
      const sideChats: Array<ThreadId> = [];
      const others: Array<ThreadId> = [];
      for (const thread of archived.archivedThreads) {
        if (thread.id === threadId || thread.worktreePath === null) continue;
        if (!contains(root, yield* canonicalWorkspacePath(thread.worktreePath))) continue;
        const sideChat =
          thread.lineage.sideChat === true && thread.lineage.parentThreadId === threadId;
        (sideChat ? sideChats : others).push(thread.id);
      }
      return { sideChats, others };
    },
  );

  // No process may still run in the checkout when Git removes it; the archive's session and
  // terminal stops run as outbox effects, its side chats' included. Other archived threads' stops
  // count only while in flight, so their failed stops do not block this archive.
  const unsettledStops = (
    ownThreadIds: ReadonlyArray<ThreadId>,
    sharingThreadIds: ReadonlyArray<ThreadId>,
  ) =>
    sql<{ readonly status: string }>`
      SELECT status FROM orchestration_v2_effect_outbox
      WHERE thread_id IN ${sql.in([...ownThreadIds, ...sharingThreadIds])}
        AND effect_type IN ('provider-session.detach', 'terminal.cleanup')
        AND (
          (thread_id IN ${sql.in(ownThreadIds)} AND status NOT IN ('succeeded', 'cancelled'))
          OR status IN ('pending', 'running')
        )
    `;
  /** The same check without waiting, under the reservation: a sharer may have reopened since. */
  const stopBlockerNow = (threadId: ThreadId, worktreePath: string) =>
    sharingArchivedThreadIds(threadId, worktreePath).pipe(
      Effect.flatMap(({ sideChats, others }) => unsettledStops([threadId, ...sideChats], others)),
      Effect.map((rows) =>
        rows.length === 0
          ? null
          : rows.every((row) => row.status === "failed")
            ? WORKTREE_KEPT_DETAIL.sessionStopFailed
            : WORKTREE_KEPT_DETAIL.sessionStillStopping,
      ),
    );
  /** Why the worktree must be kept while those stops are unsettled, or null once they all ran. */
  const lifecycleStopBlocker = (threadId: ThreadId, worktreePath: string) =>
    sharingArchivedThreadIds(threadId, worktreePath).pipe(
      Effect.flatMap(({ sideChats, others }) =>
        unsettledStops([threadId, ...sideChats], others).pipe(
          Effect.repeat({
            schedule: Schedule.spaced(STOP_POLL_INTERVAL),
            until: (rows) => rows.every((row) => row.status === "failed"),
          }),
        ),
      ),
      Effect.timeoutOption(STOP_WAIT_TIMEOUT),
      Effect.map(
        Option.match({
          onNone: () => WORKTREE_KEPT_DETAIL.sessionStillStopping,
          onSome: (rows) => (rows.length === 0 ? null : WORKTREE_KEPT_DETAIL.sessionStopFailed),
        }),
      ),
    );

  const remove = Effect.fn("ArchiveWorktreeRemoval.remove")(
    function* (input: { readonly threadId: ThreadId; readonly worktreePath: string }) {
      const { thread } = yield* threads.getThreadRecords(input.threadId, []);
      const stillPending = (current: typeof thread) =>
        current.worktreePath === input.worktreePath &&
        worktreeRemovalRequest(current)?.worktreePath === input.worktreePath;
      if (!stillPending(thread)) return WORKTREE_KEPT_DETAIL.reopened;
      const stopReason = yield* lifecycleStopBlocker(input.threadId, input.worktreePath);
      if (stopReason !== null) return stopReason;
      const project = yield* projects.getShell(thread.projectId);
      if (Option.isNone(project)) return WORKTREE_KEPT_DETAIL.noProject;
      const projectRoot = project.value.workspaceRoot;
      return yield* withWorkspaceLease(
        input.worktreePath,
        Effect.gen(function* () {
          if (!(yield* reserveWorkspace(input.worktreePath, "removal"))) {
            return WORKTREE_KEPT_DETAIL.busy;
          }
          if (!stillPending((yield* threads.getThreadRecords(input.threadId, [])).thread)) {
            return WORKTREE_KEPT_DETAIL.reopened;
          }
          if (!(yield* fs.exists(input.worktreePath))) return null;
          const adminDir = yield* linkedAdminDir(input.worktreePath);
          if (Option.isSome(adminDir)) {
            yield* undoStoppedRemoval(input.worktreePath, adminDir.value);
          }
          const reason =
            (yield* structuralBlocker(input.threadId, input.worktreePath)) ??
            (yield* stopBlockerNow(input.threadId, input.worktreePath));
          if (reason !== null) return reason;
          return yield* git
            .removeWorktree({ cwd: projectRoot, path: input.worktreePath, force: false })
            .pipe(
              Effect.as(null),
              Effect.catchTags({
                GitCommandError: (error) =>
                  Effect.succeed(`${WORKTREE_KEPT_DETAIL.gitRefused} ${error.detail}`),
              }),
            );
        }).pipe(Effect.scoped),
      );
    },
    describeFailure("removal"),
    providePlatform,
  );

  return ArchiveWorktreeRemoval.of({ blocker, remove });
});

export const layer = Layer.effect(ArchiveWorktreeRemoval, make);

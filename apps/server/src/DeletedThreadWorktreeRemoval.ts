/**
 * Fork: removes the worktree of a thread the user deleted, after they confirmed it. Unlike
 * automatic storage cleanup, which follows upstream's rules, it keeps a checkout that any other
 * thread, session, terminal, queue, pending archive, move or worktree switch still uses, and one
 * with files the project's cleanup setting protects. Never forced over the user's files.
 */
import {
  DeletedThreadWorktreeError,
  type VcsRemoveDeletedThreadWorktreeInput,
} from "@t3tools/contracts/git";
import { resolveWorktreeT3Home } from "@t3tools/shared/devHome";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWslSharePath } from "@t3tools/shared/path";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "./config.ts";
import * as GitManager from "./git/GitManager.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import {
  isLinkedWorktree,
  removeLinkedWorktree,
  WORKTREE_REMOVE_TIMEOUT_MS,
} from "./vcs/worktreeRemoval.ts";
import { isWithinRoot } from "./workspace/KnownWorkspaces.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import {
  canonicalWorkspacePath,
  reserveWorkspace,
  withWorkspaceLease,
} from "./workspace/workspaceLease.ts";
import {
  readLiveProviderSessionCwds,
  readWorktreeThreads,
  worktreeInUse,
} from "./worktreeInUse.ts";
import { isFilesystemRoot, managedWorktreesDirectories } from "./worktreesDirectory.ts";

/** Sequences upstream's cleanup does not check: their state is lost with the checkout. */
const PAUSED_SEQUENCES = ["CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"];

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const refuse = (reason: string, cause?: unknown) =>
  new DeletedThreadWorktreeError({
    reason: sentence(reason),
    ...(cause === undefined ? {} : { cause }),
  });

export class DeletedThreadWorktreeRemoval extends Context.Service<
  DeletedThreadWorktreeRemoval,
  {
    readonly remove: (
      input: VcsRemoveDeletedThreadWorktreeInput & {
        readonly projectCommands: TaskFolders.ProjectCommandsNow;
      },
    ) => Effect.Effect<void, DeletedThreadWorktreeError>;
  }
>()("t3/DeletedThreadWorktreeRemoval") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const storageCleanup = yield* StorageCleanup.StorageCleanup;
  const terminals = yield* TerminalManager.TerminalManager;
  const pendingSettleScripts = yield* PendingSettleScripts.PendingSettleScripts;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const gitManager = yield* GitManager.GitManager;
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const hasPausedSequence = Effect.fnUntraced(function* (cwd: string) {
    const { stdout } = yield* git.execute({
      operation: "DeletedThreadWorktreeRemoval.pausedSequence",
      cwd,
      args: ["rev-parse", ...PAUSED_SEQUENCES.flatMap((name) => ["--git-path", name])],
    });
    for (const state of stdout.trimEnd().split(/\r?\n/))
      if (yield* fs.exists(path.resolve(cwd, state))) return true;
    return false;
  });

  /** A symlinked parent (a linked drive) is fine, a symlinked worktree directory is not. */
  const isSymlinked = Effect.fnUntraced(function* (checkout: string) {
    const parent = yield* fs.realPath(path.dirname(checkout));
    return (yield* fs.realPath(checkout)) !== path.join(parent, path.basename(checkout));
  });

  /** Why a checkout is not T3's to delete, by its location alone. */
  const locationReason = Effect.fnUntraced(function* (checkout: string) {
    if (yield* isSymlinked(checkout)) return "worktree is a symbolic link";
    const realPath = yield* fs.realPath(checkout);
    // A git worktree's dev home is seeded from real data, so its threads and any copied settings
    // can point at the developer's real worktrees.
    const isWorktreeDevHome =
      (yield* resolveWorktreeT3Home(config.baseDir)) === path.resolve(config.baseDir);
    const directories = isWorktreeDevHome
      ? [config.worktreesDir]
      : managedWorktreesDirectories(
          yield* settings.getSettings,
          config.worktreesDir,
          path,
          yield* HostProcess.HomeDirectory,
        );
    for (const directory of directories) {
      const root = yield* canonicalWorkspacePath(directory);
      if (isFilesystemRoot(root, path) || path.relative(root, realPath) === "") continue;
      if (isWithinRoot(path, realPath, root))
        return (yield* isLinkedWorktree(checkout).pipe(
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
        ))
          ? null
          : "not a linked worktree";
    }
    return "outside the managed worktree folder";
  });

  const remove = Effect.fn("DeletedThreadWorktreeRemoval.remove")(
    function* (input: Parameters<DeletedThreadWorktreeRemoval["Service"]["remove"]>[0]) {
      const readThread = projections.getThreadRecords(input.threadId, ["runs"], {
        runStatuses: ["queued"],
      });
      const { thread } = yield* readThread;
      const project = (yield* projectStore.list({ includeDeleted: true })).find(
        (candidate) => candidate.projectId === thread.projectId,
      );
      if (
        thread.deletedAt === null ||
        thread.branch === null ||
        thread.worktreePath !== input.path ||
        project?.workspaceRoot !== input.cwd ||
        isWslSharePath(input.path) ||
        !(yield* fs.exists(input.path))
      )
        return yield* refuse("the deleted thread no longer has the confirmed worktree.");
      const { branch } = thread;
      const recordedPath = path.resolve(input.path);
      const worktreePath = yield* fs.realPath(recordedPath);
      // Lower case on Windows, as every path it is compared with.
      const canonicalPath = yield* canonicalWorkspacePath(recordedPath);
      // Before the lookup: a link could name another thread's task folder.
      if (yield* isSymlinked(recordedPath)) return yield* refuse("worktree is a symbolic link");
      const taskFolder = yield* taskFolders.find(worktreePath);
      // Checked for each checkout of a task folder when it is inspected.
      const location = taskFolder === null ? yield* locationReason(recordedPath) : null;
      if (location !== null) return yield* refuse(location);
      if (
        taskFolder !== null &&
        canonicalPath !== (yield* canonicalWorkspacePath(taskFolder.root)) &&
        canonicalPath !== (yield* canonicalWorkspacePath(taskFolder.projectPath))
      )
        return yield* refuse("worktree belongs to another task folder");
      // A task folder is guarded whole: its root and each checkout recorded outside it.
      const footprint: string[] = [];
      for (const target of taskFolder === null
        ? [worktreePath]
        : [taskFolder.root, ...taskFolder.repositories.map((entry) => entry.worktreePath)]) {
        const canonical = yield* canonicalWorkspacePath(target);
        if (!footprint.some((held) => isWithinRoot(path, canonical, held)))
          footprint.push(canonical);
      }
      const holds = (target: string) =>
        canonicalWorkspacePath(target).pipe(
          Effect.map((canonical) => footprint.some((held) => isWithinRoot(path, canonical, held))),
        );

      /** Why the worktree must stay as things are now, or null. */
      const keepReason = Effect.gen(function* () {
        const { thread: current, runs } = yield* readThread;
        if (
          current.deletedAt === null ||
          // Re-imported and deleted again: that deletion has its own confirmation.
          !Equal.equals(current.deletedAt, thread.deletedAt) ||
          current.projectId !== thread.projectId ||
          current.worktreePath !== thread.worktreePath ||
          current.branch !== branch
        )
          return "deleted thread changed since confirmation";
        if (runs.length > 0) return "thread has pending work";
        const { projects, threads } = yield* readWorktreeThreads();
        for (const { workspaceRoot } of [project, ...projects])
          if (!isWslSharePath(workspaceRoot) && (yield* holds(workspaceRoot)))
            return "contains a project checkout";
        for (const terminal of yield* terminals.listMetadata) {
          if (terminal.status !== "starting" && terminal.status !== "running") continue;
          if (
            (yield* holds(terminal.cwd)) ||
            (terminal.worktreePath !== null && (yield* holds(terminal.worktreePath)))
          )
            return "open terminal";
        }
        if (pendingSettleScripts.has(input.threadId)) return "settle script is queued";
        const sessionCwds = yield* readLiveProviderSessionCwds();
        for (const target of footprint)
          if (
            yield* worktreeInUse({
              worktreePath: target,
              candidateId: input.threadId,
              threads: [...threads, current],
              sessionCwds,
            })
          )
            return "worktree is in use by a thread, a session or a pending archive or move";
        // The deletion's own session and terminal stops must have finished here.
        const pending = yield* sql<{ readonly status: string }>`
          SELECT status FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${input.threadId} AND status NOT IN ('succeeded', 'cancelled')
          LIMIT 1
        `;
        return pending.length > 0 ? "thread deletion is still pending" : null;
      });

      const readRules = settings.getSettings.pipe(
        Effect.map((current) => resolveWorktreeCleanup(current, thread.projectId)),
      );
      const inspect = Effect.fnUntraced(function* (
        checkout: string,
        checkoutBranch: string | undefined,
        phase: "teardown" | "remove",
        nestedCheckouts: ReadonlySet<string> = new Set(),
      ) {
        const rules = yield* readRules;
        const verdict = yield* storageCleanup.inspectConfirmedRemoval({
          worktreePath: checkout,
          branch: checkoutBranch,
          rules,
          phase,
          nestedCheckouts,
        });
        // The inspection takes time: these run again after it and right before the deletion.
        const recheck = Effect.gen(function* () {
          const reason = yield* locationReason(checkout);
          if (reason !== null) return reason;
          if (!Equal.equals(yield* readRules, rules)) return "settings changed since check";
          if (yield* hasPausedSequence(checkout)) return "a Git operation is paused";
          return yield* verdict.recheck;
        }).pipe(
          Effect.catch((error) => Effect.succeed(error.message)),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
        return {
          keep: verdict.keep ?? (yield* recheck),
          force: verdict.force,
          repository: verdict.repository,
          allowUntracked: rules.worktreeKeepWhen === "tracked-changes",
          recheck,
        };
      });

      yield* withWorkspaceLease(
        worktreePath,
        Effect.gen(function* () {
          for (const target of footprint)
            if (!(yield* reserveWorkspace(target, "removal")))
              return yield* refuse("worktree is busy");
          const before = yield* keepReason;
          if (before !== null) return yield* refuse(before);

          if (taskFolder !== null) {
            const { kept } = yield* taskFolders.remove({
              root: taskFolder.root,
              force: false,
              forget: true,
              // The thread's own link still limits it when the deleting session may run commands.
              projectCommands:
                input.projectCommands === "permitted"
                  ? TaskFolders.projectCommandsForLink(thread.linkOrigin)
                  : input.projectCommands,
              guard: keepReason.pipe(
                Effect.catch((error) => Effect.succeed(error.message)),
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
                Effect.provideService(SqlClient.SqlClient, sql),
                Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
                Effect.provideService(ProjectStore.ProjectStoreV2, projectStore),
              ),
              inspect: (checkout, phase) =>
                inspect(
                  checkout.worktreePath,
                  undefined,
                  phase,
                  new Set(
                    taskFolder.repositories
                      .filter(
                        (nested) =>
                          nested.worktreePath !== checkout.worktreePath &&
                          isWithinRoot(path, nested.worktreePath, checkout.worktreePath),
                      )
                      .map((nested) =>
                        path
                          .relative(checkout.worktreePath, nested.worktreePath)
                          .split(path.sep)
                          .join("/"),
                      ),
                  ),
                ).pipe(
                  Effect.catch((error) =>
                    Effect.succeed({ keep: error.message, force: false, allowUntracked: false }),
                  ),
                ),
            });
            if (kept.length > 0) return yield* refuse(kept[0]!.reason);
          } else {
            const { keep, force, repository, allowUntracked, recheck } = yield* inspect(
              recordedPath,
              branch,
              "remove",
            );
            const reason = keep ?? (yield* keepReason) ?? (yield* recheck);
            if (reason !== null) return yield* refuse(reason);
            yield* removeLinkedWorktree({
              operation: "DeletedThreadWorktreeRemoval.remove",
              cwd: repository,
              worktreePath,
              force,
              allowUntracked,
              execute: git.execute,
              run: (args, cwd) =>
                git.execute({
                  operation: "DeletedThreadWorktreeRemoval.remove",
                  cwd,
                  args,
                  timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
                }),
            });
          }
          yield* gitManager.invalidateStatus(input.cwd);
        }).pipe(Effect.scoped),
      );
    },
    Effect.mapError((cause) =>
      cause._tag === "DeletedThreadWorktreeError"
        ? cause
        : refuse(
            cause._tag === "GitCommandError"
              ? cause.detail
              : "could not check the worktree for pending work.",
            cause,
          ),
    ),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
    Effect.provideService(ProjectStore.ProjectStoreV2, projectStore),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );

  return DeletedThreadWorktreeRemoval.of({ remove });
});

export const layer = Layer.effect(DeletedThreadWorktreeRemoval, make);

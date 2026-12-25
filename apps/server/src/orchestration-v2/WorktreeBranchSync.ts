import { CommandId } from "@t3tools/contracts/baseSchemas";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { mayBeSpLabWorktree } from "../labs/labWorktree.ts";
import * as LabsService from "../labs/LabsService.ts";
import { forkParked } from "../serverActivation.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export interface WorktreeBranchSyncDependencies {
  readonly currentBranch: GitWorkflowService.GitWorkflowService["Service"]["currentBranch"];
  readonly labOwner: LabsService.LabsService["Service"]["getWorktreeOwner"];
  readonly branchChanges: Stream.Stream<{ readonly cwd: string; readonly refName: string | null }>;
}

const makeReconcileWith = Effect.fn("WorktreeBranchSync.makeReconcileWith")(function* (
  currentBranch: WorktreeBranchSyncDependencies["currentBranch"],
  labOwner: WorktreeBranchSyncDependencies["labOwner"],
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const opts = { concurrency: 16 };
  return Effect.fn("WorktreeBranchSync.reconcile")(function* (input: {
    readonly cwd: string;
    readonly refName: string | null;
  }) {
    if (input.refName === null) return;
    // A lab can have thousands of past reservations. A shared path does not imply shared work.
    const lab = yield* mayBeSpLabWorktree(fs, path, input.cwd);
    const owner = lab ? yield* labOwner(input.cwd) : null;
    if (lab && owner === null) return;
    const paths =
      owner === null
        ? yield* projections.getThreadWorktreePaths({ includeArchived: true })
        : [{ threadId: owner, worktreePath: input.cwd }];
    const matchingPaths = new Set<string>();
    yield* Effect.forEach(
      new Set(paths.map((thread) => thread.worktreePath)),
      // Per-path loop; reconcile owns the span.
      Effect.fnUntraced(function* (worktreePath) {
        const realPath =
          worktreePath === input.cwd
            ? worktreePath
            : yield* fs.realPath(worktreePath).pipe(Effect.orElseSucceed(() => null));
        if (realPath === input.cwd) matchingPaths.add(worktreePath);
      }),
      opts,
    );
    const matchingThreads = new Map(
      paths
        .filter((thread) => matchingPaths.has(thread.worktreePath))
        .map((thread) => [thread.threadId, thread.worktreePath]),
    );
    if (matchingThreads.size === 0) return;
    const rows = yield* Effect.forEach(matchingThreads.keys(), projections.findThread, opts);
    const live = rows.flatMap((t) => (t !== null && t.deletedAt === null ? [t] : []));
    const sharing = live.filter(
      (thread) =>
        thread.worktreePath === matchingThreads.get(thread.id) && thread.branch !== input.refName,
    );
    // Same order as the shell snapshot: each update stamps updatedAt, so this keeps recency order.
    sharing.sort(
      (a, b) =>
        Number(a.archivedAt !== null) - Number(b.archivedAt !== null) ||
        DateTime.toEpochMillis(a.updatedAt) - DateTime.toEpochMillis(b.updatedAt) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    if (sharing.length === 0) return;
    // Status events may queue behind a generated rename or another checkout.
    if ((yield* currentBranch(input.cwd)) !== input.refName) return;
    for (const thread of sharing) {
      yield* threads
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(yield* randomUuidV4),
          threadId: thread.id,
          branch: input.refName,
          expectedBranch: thread.branch,
          expectedWorktreePath: thread.worktreePath,
        })
        .pipe(
          Effect.catchTags({
            OrchestratorDispatchError: (cause) =>
              Effect.logWarning("Worktree branch update was rejected", {
                threadId: thread.id,
                cause,
              }),
          }),
        );
    }
  });
});

export const makeReconcile = Effect.flatMap(GitWorkflowService.GitWorkflowService, (git) =>
  // Storage cleanup excludes labs and must never rewrite their history.
  makeReconcileWith(
    (cwd) => git.currentBranch(cwd),
    () => Effect.succeed(null),
  ),
);

export const layerWith = (dependencies: WorktreeBranchSyncDependencies) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const reconcile = yield* makeReconcileWith(dependencies.currentBranch, dependencies.labOwner);
      // Each update waits on its thread's lock, so a busy thread delays only its own worktree.
      const worktrees = yield* KeyedLock.makeRunner<string>();
      yield* forkParked(
        Stream.runForEach(dependencies.branchChanges, (input) =>
          worktrees.run(
            input.cwd,
            reconcile(input).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to reconcile worktree branch", { cwd: input.cwd, cause }),
              ),
            ),
          ),
        ),
      );
    }),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const git = yield* GitWorkflowService.GitWorkflowService;
    const labs = yield* LabsService.LabsService;
    return layerWith({
      labOwner: labs.getWorktreeOwner,
      currentBranch: (cwd) => git.currentBranch(cwd),
      branchChanges: broadcaster.streamBranchChanges,
    });
  }),
);

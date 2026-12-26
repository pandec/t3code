/**
 * Fork: who still uses a worktree. Guards every removal the user or an agent asks for: a deleted
 * thread's worktree, a failed launch's rollback, and a settle script. Automatic storage cleanup
 * follows upstream's own checks instead.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2ProviderSessionJson,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { isWslSharePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import { canonicalWorkspacePath } from "./workspace/workspaceLease.ts";

const decodeCleanupSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJson),
);

/** A move waiting to depart, or departing, packs this thread's checkout. */
const handoffPacksCheckout = (thread: Pick<OrchestrationV2ThreadShell, "handoff">) =>
  thread.handoff?.state === "pending" || thread.handoff?.state === "departing";

export type WorktreeUser = Pick<
  OrchestrationV2ThreadShell,
  "id" | "lineage" | "worktreePath" | "archiveRequest" | "handoff" | "worktreeSwitch"
>;

/** Such a move also packs its direct subagents' own checkouts. */
const movePacksCheckout = (thread: WorktreeUser, threads: ReadonlyArray<WorktreeUser>) =>
  handoffPacksCheckout(thread) ||
  (thread.lineage.relationshipToParent === "subagent" &&
    threads.some(
      (parent) => parent.id === thread.lineage.parentThreadId && handoffPacksCheckout(parent),
    ));

/**
 * Whether anything besides `candidateId` (null when deleted) and its subagent family uses
 * canonical `worktreePath`: another thread's checkout (alias or nested path), a pending archive,
 * a linked move packing it, a worktree switch into or out of it, or a live session cwd. Family is
 * exempt only from the checkout check.
 */
export const worktreeInUse = Effect.fn("worktreeInUse")(function* (input: {
  readonly worktreePath: string;
  readonly candidateId: OrchestrationV2ThreadShell["id"] | null;
  readonly familyIds?: ReadonlyArray<OrchestrationV2ThreadShell["id"]>;
  readonly threads: ReadonlyArray<WorktreeUser>;
  readonly sessionCwds: ReadonlyArray<string>;
}) {
  const path = yield* Path.Path;
  const isWindows = yield* HostProcess.isWindows;
  const key = (target: string) => (isWindows ? target.toLowerCase() : target);
  const uses = (cwd: string | null | undefined) =>
    cwd == null
      ? Effect.succeed(false)
      : // Probing a WSL share from Windows goes through WSL; compare it as written.
        (isWslSharePath(cwd)
          ? Effect.succeed(path.resolve(cwd))
          : canonicalWorkspacePath(cwd)
        ).pipe(
          Effect.map((canonical) => {
            const relative = path.relative(key(input.worktreePath), key(canonical));
            return (
              relative === "" ||
              (relative !== ".." &&
                !relative.startsWith(`..${path.sep}`) &&
                !path.isAbsolute(relative))
            );
          }),
        );
  for (const thread of input.threads) {
    if (
      thread.id !== input.candidateId &&
      !(input.familyIds ?? []).includes(thread.id) &&
      (yield* uses(thread.worktreePath))
    )
      return true;
    if (
      (thread.archiveRequest?.status === "pending" || movePacksCheckout(thread, input.threads)) &&
      (yield* uses(thread.worktreePath))
    )
      return true;
    const move = thread.worktreeSwitch;
    if (
      move?.status === "pending" &&
      ((yield* uses(move.targetPath)) || (yield* uses(move.sourceWorktreePath)))
    )
      return true;
  }
  for (const cwd of input.sessionCwds) if (yield* uses(cwd)) return true;
  return false;
});

/**
 * Cwds of provider sessions that are not stopped, for
 * `worktreeInUse`. Sessions can outlive their run and can be
 * shared across app threads.
 */
export const readLiveProviderSessionCwds = Effect.fn("readLiveProviderSessionCwds")(function* (
  exceptThreadId?: ThreadId,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ payload_json: string }>`
    SELECT payload_json FROM orchestration_v2_projection_provider_sessions
    WHERE rowid IN (
      SELECT rowid FROM orchestration_v2_projection_provider_sessions
        INDEXED BY orchestration_v2_projection_provider_sessions_instance_status_idx
      WHERE status <> 'stopped'
    )
      ${exceptThreadId === undefined ? sql`` : sql`AND thread_id IS NOT ${exceptThreadId}`}
  `.pipe(NodeSqliteClient.readOnly);
  return (yield* Effect.forEach(rows, (row) => decodeCleanupSession(row.payload_json))).map(
    (session) => session.cwd,
  );
});

/** Projects plus every active and archived thread shell; archived threads own worktrees too. */
export const readWorktreeThreads = Effect.fn("readWorktreeThreads")(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  // Snapshots take seconds on large databases, so they run on the reader worker.
  const active = yield* projections
    .getShellSnapshot({ location: "active" })
    .pipe(NodeSqliteClient.readOnly);
  // An archive-location snapshot lists its rows under archivedThreads.
  const archived = yield* projections
    .getShellSnapshot({ location: "archive" })
    .pipe(NodeSqliteClient.readOnly);
  const projects = yield* projectStore.listShells();
  return { projects, threads: [...active.threads, ...archived.archivedThreads] };
});

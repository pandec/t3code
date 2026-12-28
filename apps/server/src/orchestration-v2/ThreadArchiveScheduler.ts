/**
 * Fork: deferred archive service (rules in DeferredArchive.ts). `start` re-checks
 * pending requests after a restart. A `removeWorktree` request stays pending until
 * `thread.archive.complete`; a restart continuation and a checkpoint capture are
 * re-checked explicitly because a declined continuation or failed capture emits no event.
 */
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadArchiveRequest,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../serverActivation.ts";
import * as ArchiveWorktreeRemoval from "./ArchiveWorktreeRemoval.ts";
import {
  evaluateDeferredArchive,
  holdRunsAwaitingCapture,
  formatArchiveThreadDetails,
  isThreadPayloadEvent,
  pendingArchiveRequest,
  restartContinuationPending,
  worktreeRemovalRequest,
} from "./DeferredArchive.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export interface ThreadArchiveStatus {
  readonly archivedAt: DateTime.Utc | null;
  readonly request: OrchestrationV2ThreadArchiveRequest | null;
  readonly descendants?: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly title: string;
    readonly state: OrchestrationV2ThreadShell["status"];
    readonly outcome: "archived" | "skipped";
    readonly detail?: string;
  }>;
}

export class ThreadArchiveSchedulerError extends Schema.TaggedError<ThreadArchiveSchedulerError>()(
  "ThreadArchiveSchedulerError",
  {
    operation: Schema.Literals(["schedule", "status", "cancel"]),
    threadId: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ThreadArchiveScheduler extends Context.Service<
  ThreadArchiveScheduler,
  {
    /**
     * Archive now when idle, otherwise after the active run (requires
     * `afterTurn`). `removeWorktree` then removes the thread's clean, unshared
     * worktree, keeping its branch; a worktree that can never qualify is
     * refused up front.
     */
    readonly schedule: (input: {
      readonly threadId: ThreadId;
      readonly afterTurn: boolean;
      readonly includeDescendants?: boolean;
      readonly authorizeDescendant?: (
        thread: OrchestrationV2ThreadShell,
      ) => Effect.Effect<void, { readonly message: string }>;
      readonly removeWorktree?: boolean;
      readonly commandId?: CommandId;
    }) => Effect.Effect<ThreadArchiveStatus, ThreadArchiveSchedulerError>;
    /** Archive state and the latest request; readable after the thread is archived. */
    readonly status: (
      threadId: ThreadId,
    ) => Effect.Effect<ThreadArchiveStatus, ThreadArchiveSchedulerError>;
    /** Cancels a pending request; returns the current state when none is pending. */
    readonly cancel: (input: {
      readonly threadId: ThreadId;
      readonly commandId?: CommandId;
    }) => Effect.Effect<ThreadArchiveStatus, ThreadArchiveSchedulerError>;
    /** Re-checks one thread's pending request. */
    readonly recheck: (threadId: ThreadId) => Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Re-checks every pending request (startup) and waits for the work to finish. */
    readonly reconcilePending: Effect.Effect<void>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadArchiveScheduler") {}

/**
 * Events that can make a tracked request ready or void: run lifecycle,
 * background work ending, and thread changes. Streaming output cannot.
 */
export function eventCanSettleDeferredArchive(event: OrchestrationV2DomainEvent): boolean {
  switch (event.type) {
    case "run.created":
    case "run.updated":
    case "run.background-work-cancelled":
    case "provider-thread.updated":
    case "subagent.updated":
    // A watch ended without a wake (a merge the agent made) releases its hold.
    case "thread.pull-request-link-updated":
      return true;
    case "turn-item.updated":
      return turnItemUpdateCanEndBackgroundWork(event.payload);
    default:
      return isThreadPayloadEvent(event);
  }
}

function errorDetail(cause: unknown): string {
  if (typeof cause === "object" && cause !== null) {
    const nested = (cause as { readonly cause?: unknown }).cause;
    if (typeof nested === "string") return nested;
    const message = (cause as { readonly message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return "The archive request could not be completed.";
}

export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const worktreeRemoval = yield* ArchiveWorktreeRemoval.ArchiveWorktreeRemoval;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const newCommandId = (prefix: string, threadId: ThreadId) =>
    random
      .uuidV4()
      .pipe(Effect.map((uuid) => CommandId.make(`server:${prefix}:${threadId}:${uuid}`)));

  const status = (threadId: ThreadId, operation: ThreadArchiveSchedulerError["operation"]) =>
    threads.getThreadRecords(threadId, []).pipe(
      Effect.map(({ thread }): ThreadArchiveStatus => ({
        archivedAt: thread.archivedAt,
        request: thread.archiveRequest ?? null,
      })),
      Effect.mapError(
        (cause) =>
          new ThreadArchiveSchedulerError({ operation, threadId, detail: errorDetail(cause) }),
      ),
    );

  const dispatch = (
    operation: ThreadArchiveSchedulerError["operation"],
    threadId: ThreadId,
    command: Parameters<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>[0],
  ) =>
    threads
      .dispatch(command)
      .pipe(
        Effect.mapError(
          (cause) =>
            new ThreadArchiveSchedulerError({ operation, threadId, detail: errorDetail(cause) }),
        ),
      );

  // Threads whose latest known state has a pending request; events on other
  // threads never cost a read.
  const tracked = new Set<ThreadId>();
  const queued = new Set<ThreadId>();

  const process = Effect.fn("ThreadArchiveScheduler.process")(function* (threadId: ThreadId) {
    const records = yield* threads.getThreadRecords(threadId, ["runs", "checkpoints"]);
    const { thread, checkpoints } = records;
    const removal = worktreeRemovalRequest(thread);
    if (removal !== null) {
      tracked.delete(threadId);
      // Recovery can resume a removal archived by an older server without a final snapshot.
      const verified =
        evaluateDeferredArchive({
          thread,
          request: removal,
          runs: records.runs,
          checkpoints,
          pendingBackgroundTasks: [],
        }).type === "archive";
      const error =
        thread.worktreePath !== removal.worktreePath || removal.worktreePath === null
          ? "The thread changed workspace before its worktree was removed."
          : !verified
            ? "Could not verify the final checkpoint. The worktree was kept."
            : yield* worktreeRemoval.remove({ threadId, worktreePath: removal.worktreePath });
      yield* threads.dispatch({
        type: "thread.archive.complete",
        commandId: yield* newCommandId("archive-complete", threadId),
        threadId,
        requestId: removal.requestId,
        ...(error === null ? {} : { error }),
      });
      return;
    }
    const request = pendingArchiveRequest(thread);
    if (request === null) {
      tracked.delete(threadId);
      return;
    }
    tracked.add(threadId);
    const shell = yield* threads.getThreadShell(threadId);
    const runs = yield* holdRunsAwaitingCapture(outbox, records.runs);
    const decision = evaluateDeferredArchive({
      thread,
      request,
      runs,
      checkpoints,
      pendingBackgroundTasks: shell?.pendingBackgroundTasks ?? [],
      restartContinuationPending: yield* restartContinuationPending(outbox, runs),
    });
    // The orchestrator records a cancellation or failure.
    if (decision.type === "wait") return;
    yield* threads.dispatch({
      type: "thread.archive.execute",
      commandId: yield* newCommandId("archive-execute", threadId),
      threadId,
      requestId: request.requestId,
    });
  });

  const worker = yield* makeDrainableWorker((threadId: ThreadId) =>
    Effect.sync(() => queued.delete(threadId)).pipe(
      Effect.andThen(process(threadId)),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("deferred archive check failed", {
            threadId,
            cause: Cause.pretty(cause),
          }),
      ),
    ),
  );
  const enqueue = (threadId: ThreadId) =>
    Effect.suspend(() => {
      if (queued.has(threadId)) return Effect.void;
      queued.add(threadId);
      return worker.enqueue(threadId);
    }).pipe(Effect.uninterruptible);

  const onEvent = (event: OrchestrationV2DomainEvent) => {
    if (isThreadPayloadEvent(event)) {
      if (worktreeRemovalRequest(event.payload) !== null) return enqueue(event.threadId);
      if (pendingArchiveRequest(event.payload) === null) {
        tracked.delete(event.threadId);
        return Effect.void;
      }
      tracked.add(event.threadId);
      return enqueue(event.threadId);
    }
    return tracked.has(event.threadId) && eventCanSettleDeferredArchive(event)
      ? enqueue(event.threadId)
      : Effect.void;
  };

  // Pending requests, including archived threads still waiting for their
  // worktree removal; a narrow read instead of two full shell snapshots.
  const reconcilePending = sql<{ readonly thread_id: ThreadId }>`
    SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL
      AND json_extract(payload_json, '$.archiveRequest.status') = 'pending'
  `.pipe(
    Effect.flatMap((rows) =>
      Effect.forEach(rows, (row) => enqueue(row.thread_id), { discard: true }),
    ),
    Effect.catch((cause) => Effect.logWarning("deferred archive recovery failed", { cause })),
    Effect.andThen(worker.drain),
  );

  const archiveDescendants = Effect.fn("ThreadArchiveScheduler.archiveDescendants")(function* (
    input: Parameters<ThreadArchiveScheduler["Service"]["schedule"]>[0],
  ) {
    // Deleted parents retain lineage, but shell snapshots intentionally omit them.
    const family = yield* sql<{
      readonly thread_id: ThreadId;
      readonly parent_thread_id: ThreadId | null;
    }>`
      SELECT thread_id, json_extract(payload_json, '$.lineage.parentThreadId') AS parent_thread_id
      FROM orchestration_v2_projection_threads
      WHERE json_extract(payload_json, '$.lineage.rootThreadId') = (
        SELECT json_extract(payload_json, '$.lineage.rootThreadId')
        FROM orchestration_v2_projection_threads WHERE thread_id = ${input.threadId}
      )
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ThreadArchiveSchedulerError({
            operation: "schedule",
            threadId: input.threadId,
            detail: errorDetail(cause),
          }),
      ),
    );
    const children = new Map<ThreadId, Array<ThreadId>>();
    for (const thread of family) {
      const parent = thread.parent_thread_id;
      if (parent === null) continue;
      const siblings = children.get(parent) ?? [];
      siblings.push(thread.thread_id);
      children.set(parent, siblings);
    }
    const descendants: Array<ThreadId> = [];
    const visited = new Set<ThreadId>([input.threadId]);
    const pending = [input.threadId];
    for (let index = 0; index < pending.length; index++) {
      for (const threadId of children.get(pending[index]!) ?? []) {
        if (visited.has(threadId)) continue;
        visited.add(threadId);
        pending.push(threadId);
        descendants.push(threadId);
      }
    }
    const snapshot = yield* threads
      .getShellSnapshot({ threadIds: [input.threadId, ...descendants], location: "active" })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ThreadArchiveSchedulerError({
              operation: "schedule",
              threadId: input.threadId,
              detail: errorDetail(cause),
            }),
        ),
      );
    const active = new Map(snapshot.threads.map((thread) => [thread.id, thread]));
    const results: Array<NonNullable<ThreadArchiveStatus["descendants"]>[number]> = [];
    // Deepest first, so finished children no longer block their parent's cleanup.
    for (const threadId of descendants.reverse()) {
      const thread = active.get(threadId);
      if (thread === undefined) continue;
      // A side chat of an active thread follows its parent's archive (the orchestrator cascade).
      const parentId = thread.lineage.parentThreadId;
      if (thread.lineage.sideChat === true && parentId !== null && active.has(parentId)) continue;
      const result = yield* (input.authorizeDescendant?.(thread) ?? Effect.void).pipe(
        Effect.andThen(
          dispatch("schedule", thread.id, {
            type: "thread.archive.schedule",
            commandId: yield* newCommandId("archive-descendant", thread.id),
            threadId: thread.id,
            afterTurn: false,
            onlyIfIdle: true,
          }),
        ),
        Effect.match({
          onSuccess: () => ({ outcome: "archived" as const }),
          onFailure: (error) => ({ outcome: "skipped" as const, detail: error.message }),
        }),
      );
      const current =
        result.outcome === "skipped"
          ? yield* threads.getThreadShell(thread.id).pipe(Effect.orElseSucceed(() => null))
          : thread;
      results.push({
        threadId: thread.id,
        title: thread.title,
        state: current?.status ?? thread.status,
        ...result,
      });
    }
    return results;
  });

  return ThreadArchiveScheduler.of({
    schedule: Effect.fn("ThreadArchiveScheduler.schedule")(function* (input) {
      // Verify the root exists before changing any descendants.
      const current =
        input.includeDescendants === true ? yield* status(input.threadId, "schedule") : undefined;
      const descendants =
        input.includeDescendants === true ? yield* archiveDescendants(input) : undefined;
      if (
        current !== undefined &&
        current.archivedAt !== null &&
        descendants !== undefined &&
        input.removeWorktree !== true
      ) {
        return { ...current, descendants };
      }
      return yield* Effect.gen(function* () {
        if (input.removeWorktree === true) {
          const blocker = yield* worktreeRemoval.blocker(input.threadId);
          if (blocker !== null) {
            return yield* new ThreadArchiveSchedulerError({
              operation: "schedule",
              threadId: input.threadId,
              detail: blocker,
            });
          }
        }
        yield* dispatch("schedule", input.threadId, {
          type: "thread.archive.schedule",
          commandId: input.commandId ?? (yield* newCommandId("archive-schedule", input.threadId)),
          threadId: input.threadId,
          afterTurn: input.afterTurn,
          ...(input.removeWorktree === true ? { removeWorktree: true } : {}),
        });
        // After dispatch: a failed read leaves the outcome unknown, not refused.
        return {
          ...(yield* status(input.threadId, "status")),
          ...(descendants === undefined ? {} : { descendants }),
        };
      }).pipe(
        Effect.mapError((error) => {
          if (descendants === undefined) return error;
          const archived = descendants.filter((entry) => entry.outcome === "archived").length;
          const skipped = descendants.filter((entry) => entry.outcome === "skipped");
          return new ThreadArchiveSchedulerError({
            operation: error.operation,
            threadId: error.threadId,
            detail: `${error.detail} Archived ${archived} descendants. Skipped descendants: ${formatArchiveThreadDetails(skipped.map((entry) => ({ id: entry.threadId, title: entry.title, status: entry.state, detail: entry.detail })))}.`,
          });
        }),
      );
    }),
    status: Effect.fn("ThreadArchiveScheduler.status")((threadId) => status(threadId, "status")),
    recheck: enqueue,
    cancel: Effect.fn("ThreadArchiveScheduler.cancel")(function* (input) {
      const current = yield* status(input.threadId, "cancel");
      if (current.archivedAt !== null || current.request?.status !== "pending") return current;
      yield* dispatch("cancel", input.threadId, {
        type: "thread.archive.cancel",
        commandId: input.commandId ?? (yield* newCommandId("archive-cancel", input.threadId)),
        threadId: input.threadId,
      });
      return yield* status(input.threadId, "status");
    }),
    start: Effect.fn("ThreadArchiveScheduler.start")(function* () {
      yield* forkParked(
        Stream.runForEach(threads.streamDomainEvents, onEvent).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("deferred archive event stream failed", { cause }),
          ),
        ),
      );
      yield* forkParked(reconcilePending);
    }),
    reconcilePending,
    drain: worker.drain,
  });
});

export const layer = Layer.effect(ThreadArchiveScheduler, make);

/** Fork: re-checks a thread's deferred archive. A no-op where the scheduler is absent. */
export const recheckDeferredArchive = (threadId: ThreadId) =>
  Effect.serviceOption(ThreadArchiveScheduler).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (scheduler) => scheduler.recheck(threadId),
      }),
    ),
  );

/** Fork: after a restart continuation settles (EffectWorker), re-checks the archive it may have held. */
export const recheckAfterRestartContinuation = (
  effect: Pick<EffectOutbox.OrchestrationEffectV2, "threadId" | "request">,
) =>
  effect.request.type === "provider-runtime.continue"
    ? recheckDeferredArchive(effect.threadId)
    : Effect.void;

/** Starts the deferred archive worker with the server. */
export const workerLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const scheduler = yield* ThreadArchiveScheduler;
    yield* scheduler.start();
  }),
);

/**
 * Fork: a deferred archive waits on its scheduled run, the wakes that continue it, and background
 * work that holds completion (including pending wake results and restart continuations). New work,
 * a stop or failure in the chain, or a workspace change cancels it. Pure apart from
 * `restartContinuationPending`; the orchestrator and `ThreadArchiveScheduler` share these rules.
 */
import type { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Checkpoint,
  OrchestrationV2DomainEvent,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2Run,
  OrchestrationV2ThreadArchiveRequest,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { EffectOutboxV2Shape } from "./EffectOutbox.ts";

const encodeDiagnosticTitle = Schema.encodeSync(Schema.fromJsonString(Schema.String));
const shortenDiagnostic = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit)}…` : text;

/** Error summaries stay small; the bulk archive success result retains every outcome. */
export function formatArchiveThreadDetails(
  threads: ReadonlyArray<
    Pick<OrchestrationV2ThreadShell, "id" | "title" | "status"> & {
      readonly detail?: string | undefined;
    }
  >,
): string {
  if (threads.length === 0) return "none";
  const listed = threads.slice(0, 10).map((thread) => {
    const title = encodeDiagnosticTitle(shortenDiagnostic(thread.title, 80));
    const detail = thread.detail === undefined ? "" : `: ${shortenDiagnostic(thread.detail, 160)}`;
    return `${thread.id} (${title}, ${thread.status})${detail}`;
  });
  const omitted = threads.length - listed.length;
  return `${threads.length} thread${threads.length === 1 ? "" : "s"}: ${listed.join("; ")}${omitted > 0 ? `; and ${omitted} more` : ""}`;
}

export type ArchiveRun = Pick<
  OrchestrationV2Run,
  "id" | "ordinal" | "status" | "requestedAt" | "completedAt" | "checkpointId"
> &
  Partial<
    Pick<
      OrchestrationV2Run,
      | "startedAt"
      | "userMessageId"
      | "permissionDenied"
      | "delegatedCompletion"
      | "restartContinuationOfRunId"
    >
  > & {
    /** The turn-end capture failed or its outbox state could not be read. */
    readonly checkpointCaptureFailed?: true;
  };
export type ArchiveCheckpoint = Pick<
  OrchestrationV2Checkpoint,
  "id" | "runId" | "status" | "captureSizeLimitExceeded"
>;

/** Only actions keeping the checkout can tolerate no Git or a confirmed size refusal. */
export function finalCheckpointFailed(
  run: ArchiveRun,
  checkpoints: ReadonlyArray<ArchiveCheckpoint>,
  checkout: "keep" | "remove",
): boolean {
  if (run.checkpointCaptureFailed === true) return true;
  if (run.checkpointId === null) return checkout === "remove" && run.status === "completed";
  let foundRoot = false;
  for (const checkpoint of checkpoints) {
    if (checkpoint.runId !== run.id) continue;
    if (checkpoint.id === run.checkpointId) foundRoot = true;
    if (checkpoint.status === "ready") continue;
    if (checkout === "remove") return true;
    if (checkpoint.status === "missing") continue;
    if (checkpoint.status !== "error" || checkpoint.captureSizeLimitExceeded !== true) return true;
  }
  return !foundRoot;
}

/**
 * A delegated result is reserved for a wake whose run does not exist yet (the
 * continuation worker will dispatch it), or whose run already finished before
 * the terminal-run listener rewrote the delivery (it may reserve a follow-up
 * for results that arrived meanwhile). Archiving now would drop it.
 */
function undeliveredCompletionPending(runs: ReadonlyArray<ArchiveRun>): boolean {
  return runs.some((run) => {
    const cohort = run.delegatedCompletion;
    const delivery = cohort?.delivery;
    return (
      cohort?.disposition === "open" &&
      delivery != null &&
      delivery.taskIds.length > 0 &&
      !runs.some(
        (candidate) =>
          candidate.userMessageId === delivery.messageId &&
          (candidate.status === "queued" || ACTIVE_RUN_STATUSES.has(candidate.status)),
      )
    );
  });
}

type RestartContinuationRun = Pick<OrchestrationV2Run, "id" | "ordinal" | "status" | "completedAt">;

function latestNonQueuedRun<R extends RestartContinuationRun>(runs: ReadonlyArray<R>) {
  return runs.reduce<R | null>(
    (current, run) =>
      run.status !== "queued" && (current === null || runRanAfter(run, current)) ? run : current,
    null,
  );
}

/**
 * Whether restart recovery's continuation of the latest run (the outbox id
 * `ProviderRuntimeRecoveryService` enqueues, for the run `restartContinuationRun`
 * picks) has not settled yet.
 */
export function restartContinuationPending(
  outbox: Pick<EffectOutboxV2Shape, "get">,
  runs: ReadonlyArray<RestartContinuationRun>,
) {
  const latest = latestNonQueuedRun(runs);
  if (latest === null) return Effect.succeed(false);
  return outbox
    .get(`effect:restart-continuation:${latest.id}`)
    .pipe(
      Effect.map(
        Option.exists((effect) => effect.status === "pending" || effect.status === "running"),
      ),
    );
}

/**
 * Runs complete before their turn-end checkpoint capture commits. Until it does they read as
 * `waiting`, as orchestrator commands see them, so a failed capture can still veto the action.
 * A capture that exhausted its retries without a checkpoint marks the run as failed to capture.
 */
export function holdRunsAwaitingCapture<R extends ArchiveRun>(
  outbox: Pick<EffectOutboxV2Shape, "get">,
  runs: ReadonlyArray<R>,
) {
  return Effect.forEach(runs, (run): Effect.Effect<R> =>
    run.status !== "completed" || run.checkpointId !== null
      ? Effect.succeed(run)
      : outbox.get(`effect:checkpoint.capture:${run.id}`).pipe(
          Effect.map((effect) => {
            const status = Option.getOrUndefined(effect)?.status;
            if (status === "pending" || status === "running") {
              return { ...run, status: "waiting" as const, completedAt: null };
            }
            return status === "failed" ? { ...run, checkpointCaptureFailed: true as const } : run;
          }),
          Effect.orElseSucceed(() => ({ ...run, checkpointCaptureFailed: true as const })),
        ),
  );
}

/** Statuses of a run that is still working toward completion (waiting = capturing its checkpoint). */
const ACTIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);
/** Statuses Stop can interrupt; a waiting run's provider turn already finished. */
export const RUNNING_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "starting",
  "running",
]);
export const STOPPED_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

export const ARCHIVE_CANCEL_DETAIL = {
  user: "Cancelled by user.",
  newWork: "The thread started new work.",
  guestRequest: "A guest asked to send a message.",
  stopped: "The turn was stopped.",
  failed: "The turn failed or was interrupted.",
  permissionDenied: "The provider blocked an action. Open the thread to review it.",
  checkpointFailed: "The final checkpoint failed. The thread was left unarchived.",
  workspace: "The thread changed workspace.",
  manual: "The thread was archived manually.",
  withParent: "The side chat was archived with its main thread.",
  unarchived: "The thread was unarchived before its worktree was removed.",
} as const;

export function pendingArchiveRequest(
  thread: Pick<OrchestrationV2AppThread, "archiveRequest" | "archivedAt" | "deletedAt">,
): OrchestrationV2ThreadArchiveRequest | null {
  const request = thread.archiveRequest;
  return request?.status === "pending" && thread.archivedAt === null && thread.deletedAt === null
    ? request
    : null;
}

export function cancelledArchiveRequest(
  request: OrchestrationV2ThreadArchiveRequest,
  detail: string,
): OrchestrationV2ThreadArchiveRequest {
  return { ...request, status: "cancelled", detail };
}

function completedArchiveRequest(
  request: OrchestrationV2ThreadArchiveRequest,
): OrchestrationV2ThreadArchiveRequest {
  const { detail: _detail, ...rest } = request;
  return { ...rest, status: "completed" };
}

/** The request as recorded when its thread archives: still pending while a worktree removal follows. */
export function archivedArchiveRequest(
  request: OrchestrationV2ThreadArchiveRequest,
): OrchestrationV2ThreadArchiveRequest {
  return request.removeWorktree === true && request.worktreePath !== null
    ? request
    : completedArchiveRequest(request);
}

/** An archived thread's request still waiting for its worktree removal. */
export function worktreeRemovalRequest(
  thread: Pick<OrchestrationV2AppThread, "archiveRequest" | "archivedAt" | "deletedAt">,
): OrchestrationV2ThreadArchiveRequest | null {
  const request = thread.archiveRequest;
  return request?.status === "pending" &&
    request.removeWorktree === true &&
    request.worktreePath !== null &&
    thread.archivedAt !== null &&
    thread.deletedAt === null
    ? request
    : null;
}

/** Records the removal outcome: completed, or an error carrying why the worktree was kept. */
export function finishedWorktreeRemoval(
  request: OrchestrationV2ThreadArchiveRequest,
  error: string | undefined,
): OrchestrationV2ThreadArchiveRequest {
  return error === undefined
    ? completedArchiveRequest(request)
    : { ...request, status: "error", detail: error };
}

function activeRun(runs: ReadonlyArray<ArchiveRun>): ArchiveRun | null {
  return (
    runs
      .filter((run) => ACTIVE_RUN_STATUSES.has(run.status))
      .toSorted((left, right) => right.ordinal - left.ordinal)[0] ?? null
  );
}

/**
 * The thread's highest run ordinal, recorded on a request: runs created after
 * it are new work. Ordinals are creation order, not run order: a reordered
 * queue runs a later message first, and that run is no new work.
 */
export function latestRunOrdinal(runs: ReadonlyArray<Pick<OrchestrationV2Run, "ordinal">>): number {
  return runs.reduce((latest, run) => Math.max(latest, run.ordinal), 0);
}

export type ArchiveSchedulePlan =
  | { readonly type: "reject"; readonly detail: string }
  | { readonly type: "archive"; readonly request: OrchestrationV2ThreadArchiveRequest }
  | { readonly type: "pending"; readonly request: OrchestrationV2ThreadArchiveRequest };

/** Decide a `thread.archive.schedule`: reject, archive now, or record a pending request. */
export function planArchiveSchedule(input: {
  readonly thread: Pick<
    OrchestrationV2AppThread,
    "archiveRequest" | "archivedAt" | "deletedAt" | "worktreePath"
  >;
  readonly runs: ReadonlyArray<ArchiveRun>;
  readonly pendingBackgroundTasks: ReadonlyArray<
    Pick<OrchestrationV2PendingBackgroundTask, "kind" | "awaited">
  >;
  readonly afterTurn: boolean;
  readonly onlyIfIdle?: boolean;
  readonly removeWorktree?: boolean;
  readonly requestId: CommandId;
  readonly now: DateTime.Utc;
}): ArchiveSchedulePlan {
  if (input.thread.archivedAt !== null)
    return { type: "reject", detail: "Thread is already archived." };
  if (pendingArchiveRequest(input.thread) !== null) {
    return {
      type: "reject",
      detail: "An archive is already pending. Cancel it before replacing it.",
    };
  }
  if (input.runs.some((run) => run.status === "queued")) {
    return {
      type: "reject",
      detail: "Queued messages are waiting to run. Archive after they finish or remove them.",
    };
  }
  if (input.removeWorktree === true && input.thread.worktreePath === null) {
    return { type: "reject", detail: "This thread has no worktree to remove." };
  }
  const run = activeRun(input.runs);
  if (run !== null && !input.afterTurn) {
    return { type: "reject", detail: "The thread is running. Archive it after the turn instead." };
  }
  if (
    input.onlyIfIdle === true &&
    (run !== null ||
      input.pendingBackgroundTasks.length > 0 ||
      undeliveredCompletionPending(input.runs))
  ) {
    return { type: "reject", detail: "The thread still has active or pending background work." };
  }
  const request: OrchestrationV2ThreadArchiveRequest = {
    requestId: input.requestId,
    runId: run?.id ?? null,
    worktreePath: input.thread.worktreePath,
    ...(input.removeWorktree === true ? { removeWorktree: true } : {}),
    requestedAt: DateTime.formatIso(input.now),
    latestRunOrdinal: latestRunOrdinal(input.runs),
    status: "pending",
  };
  return run === null &&
    !backgroundWorkHoldsCompletion(input.pendingBackgroundTasks) &&
    !undeliveredCompletionPending(input.runs)
    ? { type: "archive", request: archivedArchiveRequest(request) }
    : { type: "pending", request };
}

export type DeferredArchiveDecision =
  | { readonly type: "wait"; readonly detail: string }
  | { readonly type: "archive" }
  | { readonly type: "cancel"; readonly detail: string }
  | { readonly type: "fail"; readonly detail: string };

/** Whether a pending request can archive now, must keep waiting, is void, or failed. */
export function evaluateDeferredArchive(input: {
  readonly thread: Pick<OrchestrationV2AppThread, "worktreePath"> &
    Partial<Pick<OrchestrationV2AppThread, "lastVisitedAt">>;
  readonly request: OrchestrationV2ThreadArchiveRequest;
  readonly runs: ReadonlyArray<ArchiveRun>;
  readonly checkpoints: ReadonlyArray<ArchiveCheckpoint>;
  readonly pendingBackgroundTasks: ReadonlyArray<
    Pick<OrchestrationV2PendingBackgroundTask, "kind" | "awaited">
  >;
  /**
   * `restartContinuationPending`: the continuation may yet resume the work and
   * take the request over.
   */
  readonly restartContinuationPending?: boolean;
}): DeferredArchiveDecision {
  const { request } = input;
  if (input.thread.worktreePath !== request.worktreePath) {
    return { type: "cancel", detail: ARCHIVE_CANCEL_DETAIL.workspace };
  }
  if (input.restartContinuationPending === true) {
    return { type: "wait", detail: "A restart continuation is waiting to resume the agent." };
  }
  const requestedAtMs = Date.parse(request.requestedAt);
  const captureFailed = (run: ArchiveRun) =>
    finalCheckpointFailed(run, input.checkpoints, request.removeWorktree ? "remove" : "keep");
  if (request.runId !== null) {
    const target = input.runs.find((run) => run.id === request.runId);
    // Runs created after the request, other than the wakes it moved to, are new
    // work. A later-created run that already ran (a reordered queue) is not;
    // scheduling rejects queued runs, so no earlier one can start later.
    const latestOrdinal = request.latestRunOrdinal ?? 0;
    if (
      target === undefined ||
      input.runs.some((run) => run.ordinal > target.ordinal && run.ordinal > latestOrdinal)
    ) {
      return { type: "cancel", detail: ARCHIVE_CANCEL_DETAIL.newWork };
    }
    const awaited = awaitedRun(target, input.runs, request);
    if (awaited === null && request.removeWorktree === true) {
      return { type: "fail", detail: ARCHIVE_CANCEL_DETAIL.checkpointFailed };
    }
    if (awaited !== null) {
      // Every awaited run counts, not only the latest wake: the run the archive
      // was scheduled during, and wakes before the current one.
      const continued = new Set(input.runs.flatMap((run) => run.restartContinuationOfRunId ?? []));
      const chainStopped = input.runs.some(
        (run) =>
          run.ordinal <= target.ordinal &&
          // stopped after the archive was scheduled; the awaited run itself is checked below
          run.completedAt != null &&
          DateTime.toEpochMillis(run.completedAt) > requestedAtMs &&
          STOPPED_RUN_STATUSES.has(run.status) &&
          // restart recovery: the continuation carries this run's work on
          !continued.has(run.id) &&
          // a wake withdrawn before it started never ran
          !(
            run.status === "cancelled" &&
            run.startedAt == null &&
            DateTime.toEpochMillis(run.requestedAt) >= requestedAtMs
          ),
      );
      if (chainStopped || STOPPED_RUN_STATUSES.has(awaited.status)) {
        return { type: "cancel", detail: ARCHIVE_CANCEL_DETAIL.failed };
      }
      if (
        awaited.status === "completed" &&
        awaited.permissionDenied === true &&
        (input.thread.lastVisitedAt == null ||
          awaited.completedAt == null ||
          DateTime.isLessThan(input.thread.lastVisitedAt, awaited.completedAt))
      ) {
        return { type: "cancel", detail: ARCHIVE_CANCEL_DETAIL.permissionDenied };
      }
      const chainCheckpointFailed = input.runs.some(
        (run) =>
          run.ordinal <= target.ordinal &&
          run.completedAt != null &&
          DateTime.toEpochMillis(run.completedAt) > requestedAtMs &&
          captureFailed(run),
      );
      if (chainCheckpointFailed || captureFailed(awaited)) {
        return { type: "fail", detail: ARCHIVE_CANCEL_DETAIL.checkpointFailed };
      }
      if (awaited.status !== "completed") {
        return { type: "wait", detail: "The turn has not finished." };
      }
    }
  } else if (input.runs.some((run) => DateTime.toEpochMillis(run.requestedAt) > requestedAtMs)) {
    return { type: "cancel", detail: ARCHIVE_CANCEL_DETAIL.newWork };
  } else {
    // Background work can outlive the turn, leaving the request without a run id.
    const latest = latestNonQueuedRun(input.runs);
    const neverRan = latest === null && (request.latestRunOrdinal ?? 0) === 0;
    if (
      (request.removeWorktree && !neverRan && latest?.status !== "completed") ||
      (latest !== null && captureFailed(latest))
    ) {
      return { type: "fail", detail: ARCHIVE_CANCEL_DETAIL.checkpointFailed };
    }
  }
  if (backgroundWorkHoldsCompletion(input.pendingBackgroundTasks)) {
    return { type: "wait", detail: "Background work is still running." };
  }
  if (undeliveredCompletionPending(input.runs)) {
    return { type: "wait", detail: "A delegated result is waiting to wake the agent." };
  }
  return { type: "archive" };
}

/**
 * A wake cancelled while queued never ran, so the request falls back to the latest earlier run
 * unsettled at scheduling; null when none. Settled runs are skipped, not stopped at, since a
 * reordered queue can settle a later run first. A target requested at or after the archive is a
 * wake (`>=` keeps same-millisecond wakes).
 */
function awaitedRun(
  target: ArchiveRun,
  runs: ReadonlyArray<ArchiveRun>,
  request: OrchestrationV2ThreadArchiveRequest,
): ArchiveRun | null {
  const requestedAtMs = Date.parse(request.requestedAt);
  let run = target;
  while (
    run.status === "cancelled" &&
    run.startedAt == null &&
    DateTime.toEpochMillis(run.requestedAt) >= requestedAtMs
  ) {
    const ordinal = run.ordinal;
    const previous = runs
      .filter(
        (candidate) =>
          candidate.ordinal < ordinal &&
          !(
            candidate.completedAt != null &&
            DateTime.toEpochMillis(candidate.completedAt) <= requestedAtMs
          ),
      )
      .toSorted((left, right) => right.ordinal - left.ordinal)[0];
    if (previous === undefined) return null;
    run = previous;
  }
  return run;
}

/**
 * The request moved to the run a wake message (`isWakeMessageDispatch`)
 * started, or null when nothing moves: the wake steered into the awaited run
 * or delivered nothing new.
 */
export function wakeRetargetedArchiveRequest(
  request: OrchestrationV2ThreadArchiveRequest,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "userMessageId">>,
  wakeMessageId: MessageId,
): OrchestrationV2ThreadArchiveRequest | null {
  const wakeRun = runs.find((run) => run.userMessageId === wakeMessageId);
  if (wakeRun === undefined || wakeRun.id === request.runId) return null;
  const target = runs.find((run) => run.id === request.runId);
  if (target !== undefined && wakeRun.ordinal <= target.ordinal) return null;
  return { ...request, runId: wakeRun.id };
}

/**
 * Stop cancels a pending archive only while the run it waits on is still
 * running, or the run before the queued wake it was moved to.
 */
export function stopCancelsArchive(
  request: OrchestrationV2ThreadArchiveRequest,
  runs: ReadonlyArray<ArchiveRun>,
  stoppedRunId: RunId,
): boolean {
  if (request.runId === null) return false;
  const run = runs.find((candidate) => candidate.id === stoppedRunId);
  const target = runs.find((candidate) => candidate.id === request.runId);
  return (
    run !== undefined &&
    target !== undefined &&
    run.ordinal <= target.ordinal &&
    RUNNING_RUN_STATUSES.has(run.status)
  );
}

type ThreadPayloadEvent = Extract<
  OrchestrationV2DomainEvent,
  { readonly payload: OrchestrationV2AppThread }
>;

export function isThreadPayloadEvent(
  event: OrchestrationV2DomainEvent,
): event is ThreadPayloadEvent {
  // Only full thread snapshots carry lineage. Visits and link updates carry partial state.
  return event.type.startsWith("thread.") && "lineage" in event.payload;
}

/** The thread as of the last thread event already decided in this command, else `fallback`. */
export function latestThreadState(
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
  threadId: ThreadId,
  fallback: OrchestrationV2AppThread,
): OrchestrationV2AppThread {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.threadId === threadId && isThreadPayloadEvent(event)) return event.payload;
  }
  return fallback;
}

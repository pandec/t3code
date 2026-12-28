import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  backgroundWorkNeedsUserAction,
  derivePendingBackgroundWork,
  snoozeUntilDoneWorkContinues,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  latestUnheldRun,
  usageLimitRunPresentedAsLatest,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

type SnoozeFields = Pick<
  OrchestrationV2AppThread,
  "snoozedUntil" | "snoozedAt" | "snoozedUntilRunId"
>;

type UntilDoneProjection = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "providerThreads" | "turnItems" | "runtimeRequests" | "providerSessions"
>;

/**
 * The run the thread shell presents as latest: a usage-limited run ahead of
 * the queue it blocks, else latestUnheldRun. Needs the run's error items.
 */
function presentedLatestRun(projection: UntilDoneProjection) {
  const sessionError =
    projection.providerSessions
      .filter((session) => session.providerInstanceId === projection.thread.providerInstanceId)
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
      )[0]?.lastError ?? null;
  return (
    usageLimitRunPresentedAsLatest(projection.runs, projection.turnItems, sessionError) ??
    latestUnheldRun(projection.runs)
  );
}

/**
 * Fork: the "until it's done" snooze: no wake time, and the run whose work
 * it waits on. It wakes when that work ends (see snoozeUntilDoneWorkContinues).
 */
export function isSnoozedUntilDone(thread: SnoozeFields): boolean {
  return (
    thread.snoozedUntil == null && thread.snoozedAt != null && thread.snoozedUntilRunId != null
  );
}

/** Spread that drops a stale awaited run without adding the key to rows that never had one. */
export function clearedSnoozeUntilDone(
  thread: Pick<OrchestrationV2AppThread, "snoozedUntilRunId">,
): Pick<OrchestrationV2AppThread, "snoozedUntilRunId"> {
  return thread.snoozedUntilRunId == null ? {} : { snoozedUntilRunId: null };
}

/** Whether work an "until it's done" snooze on `snoozedUntilRunId` waits on goes on. */
function untilDoneWorkContinues(
  projection: UntilDoneProjection,
  snoozedUntilRunId: RunId | null | undefined,
): boolean {
  const latestRun = presentedLatestRun(projection);
  if (latestRun === null) return false;
  return snoozeUntilDoneWorkContinues({
    snoozedUntilRunId,
    latestRunId: latestRun.id,
    latestRunStatus: latestRun.status,
    pendingBackgroundTasks: derivePendingBackgroundWork({
      latestRun,
      providerThreads: projection.providerThreads,
      turnItems: projection.turnItems,
      activeProviderThreadId: projection.thread.activeProviderThreadId,
      runs: projection.runs,
    }),
  });
}

/**
 * Pending requests, unseen permission denials, and waits marked as needing the user
 * all wake "until it's done", even while subagents keep working.
 */
export function untilDoneBlocker(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "providerThreads" | "turnItems" | "runtimeRequests"
  >,
): string | null {
  const pending = projection.runtimeRequests.find((request) => request.status === "pending");
  if (pending) {
    return pending.kind === "user_input" ? "has a pending question" : "has a pending approval";
  }
  const latestRun = latestUnheldRun(projection.runs);
  if (
    latestRun?.status === "completed" &&
    latestRun.permissionDenied === true &&
    (projection.thread.lastVisitedAt == null ||
      latestRun.completedAt == null ||
      DateTime.isLessThan(projection.thread.lastVisitedAt, latestRun.completedAt))
  ) {
    return "has an unseen permission denial";
  }
  return backgroundWorkNeedsUserAction(
    derivePendingBackgroundWork({
      latestRun,
      providerThreads: projection.providerThreads,
      turnItems: projection.turnItems,
      activeProviderThreadId: projection.thread.activeProviderThreadId,
      runs: projection.runs,
    }),
  )
    ? "has background work waiting for user action"
    : null;
}

/**
 * The run an "until it's done" snooze would wait on now: the latest run,
 * while it is live, queued messages wait behind it, or its agent background
 * work runs on. Null when nothing is working, so there is nothing to wait for.
 */
export function snoozeUntilDoneAwaitedRunId(projection: UntilDoneProjection): RunId | null {
  const latestRun = presentedLatestRun(projection);
  return latestRun !== null && untilDoneWorkContinues(projection, latestRun.id)
    ? latestRun.id
    : null;
}

/**
 * Whether the thread's "until it's done" snooze still holds: its work goes
 * on and nothing waits on the user. Clients additionally wake it on a fresh
 * failure, which also ends the work here.
 */
export function snoozeUntilDoneHolds(projection: UntilDoneProjection): boolean {
  return (
    isSnoozedUntilDone(projection.thread) &&
    untilDoneBlocker(projection) === null &&
    untilDoneWorkContinues(projection, projection.thread.snoozedUntilRunId)
  );
}

/**
 * A delegated-completion wake reporting to the awaited run carries its work
 * on, even after the last child's turn item went terminal and the reserved
 * delivery is all that remains of it.
 */
export function delegatedCompletionContinuesUntilDone(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "providerThreads" | "turnItems" | "runtimeRequests"
  >,
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
): boolean {
  const parentRunId = command.delegatedCompletion?.parentRunId;
  if (parentRunId === undefined || !isSnoozedUntilDone(projection.thread)) return false;
  if (projection.thread.snoozedUntilRunId !== parentRunId) return false;
  if (untilDoneBlocker(projection) !== null) return false;
  const latestRun = latestUnheldRun(projection.runs);
  return latestRun?.id === parentRunId && latestRun.status !== "failed";
}

/**
 * A wake: an automatic message that carries on existing work (background
 * notification, delegated task result, restart continuation) rather than
 * starting new work. Mirrors the Orchestrator's wakeWorkStartedAt triggers.
 */
export function isWakeMessageDispatch(
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
): boolean {
  return (
    command.restartContinuationOfRunId !== undefined ||
    (command.createdBy !== "user" &&
      (command.notification !== undefined || command.delegatedCompletion !== undefined))
  );
}

/**
 * After a wake kept an "until it's done" snooze, the run it should wait on
 * next: the wake's run when it started a new one. Null when nothing moves
 * (a steer into the awaited run, or a no-op delivery).
 */
export function snoozeUntilDoneWakeRunId(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
): RunId | null {
  if (!isSnoozedUntilDone(projection.thread)) return null;
  const latestRun = latestUnheldRun(projection.runs);
  return latestRun === null || latestRun.id === projection.thread.snoozedUntilRunId
    ? null
    : latestRun.id;
}

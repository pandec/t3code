import { CommandId, EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { presentThreadShell, type ThreadRuntimeSummary } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  archiveDiscardedQueuedMessages,
  canSnoozeUntilDone,
  discardExceedsConfirmed,
  effectiveSnoozed,
  planBulkArchive,
  resolveArchiveToggleAction,
  threadWokeAt,
  threadWokeOnFinishedWork,
} from "./threadSettled.ts";
import { resolveThreadListRowStatus } from "./threadStatus.ts";

it("wakes until-done for an unseen permission denial while a subagent runs", () => {
  const completedAt = "2026-10-04T10:00:00.000Z";
  const clock = { now: "2026-10-04T10:05:00.000Z" };
  const runId = RunId.make("denied");
  const shell = presentThreadShell(EnvironmentId.make("env"), {
    ...v2ThreadShell,
    status: "completed",
    latestRunId: runId,
    latestRunCompletedAt: DateTime.makeUnsafe(completedAt),
    latestRunPermissionDenied: true,
    pendingBackgroundTasks: [{ kind: "subagent", taskId: "agent-1" }],
    snoozedUntilRunId: runId,
    snoozedAt: DateTime.makeUnsafe("2026-10-04T09:00:00.000Z"),
    lastVisitedAt: DateTime.makeUnsafe("2026-10-04T09:30:00.000Z"),
    updatedAt: DateTime.makeUnsafe(clock.now),
  });
  expect(canSnoozeUntilDone(shell)).toBe(false);
  expect(effectiveSnoozed(shell, clock)).toBe(false);
  expect(threadWokeAt(shell, clock)).toBe(completedAt);
  expect(threadWokeOnFinishedWork(shell)).toBe(false);
  expect(resolveThreadListRowStatus(shell)).toBe("action");

  const seen = { ...shell, lastVisitedAt: completedAt };
  expect(canSnoozeUntilDone(seen)).toBe(true);
  expect(effectiveSnoozed(seen, clock)).toBe(true);
  expect(threadWokeAt(seen, clock)).toBeNull();

  const timed = { ...shell, snoozedUntilRunId: null, snoozedUntil: "2026-10-04T11:00:00.000Z" };
  expect(effectiveSnoozed(timed, clock)).toBe(true);
  expect(threadWokeAt(timed, clock)).toBeNull();
});

function runtime(status: ThreadRuntimeSummary["status"]): ThreadRuntimeSummary {
  return {
    status,
    activeRunId: status === "idle" ? null : RunId.make("run-1"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
    updatedAt: "2026-10-04T10:00:00.000Z",
  };
}

const idle = {
  archivedAt: null,
  archiveRequest: null,
  runtime: runtime("idle"),
  pendingBackgroundTasks: [] as ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
};

describe("resolveArchiveToggleAction", () => {
  it("archives an idle thread now", () => {
    expect(resolveArchiveToggleAction(idle)).toBe("archive");
  });

  it("archives a busy thread when done", () => {
    expect(resolveArchiveToggleAction({ ...idle, runtime: runtime("running") })).toBe("schedule");
    expect(
      resolveArchiveToggleAction({
        ...idle,
        pendingBackgroundTasks: [{ kind: "subagent", taskId: "agent-1" }],
      }),
    ).toBe("schedule");
  });

  it("schedules while the final checkpoint is captured", () => {
    expect(resolveArchiveToggleAction({ ...idle, runtime: runtime("waiting") })).toBe("schedule");
    expect(resolveArchiveToggleAction({ ...idle, runtime: runtime("completed") })).toBe("archive");
  });

  it("does not wait on background commands such as dev servers", () => {
    expect(
      resolveArchiveToggleAction({
        ...idle,
        pendingBackgroundTasks: [{ kind: "command", taskId: "dev-server" }],
      }),
    ).toBe("archive");
  });

  it("cancels a pending archive", () => {
    expect(
      resolveArchiveToggleAction({
        ...idle,
        runtime: runtime("running"),
        archiveRequest: {
          requestId: CommandId.make("archive-1"),
          runId: RunId.make("run-1"),
          worktreePath: null,
          requestedAt: "2026-10-04T10:00:00.000Z",
          status: "pending",
        },
      }),
    ).toBe("cancel");
  });
});

describe("archiveDiscardedQueuedMessages", () => {
  const environmentId = EnvironmentId.make("env");
  const parent = { ...idle, environmentId, id: ThreadId.make("parent") };
  const sideChat = (queuedMessageCount: number, overrides: object = {}) => ({
    environmentId,
    lineage: {
      parentThreadId: parent.id,
      relationshipToParent: "fork" as const,
      rootThreadId: parent.id,
      sideChat: true,
    },
    archivedAt: null,
    queuedMessageCount,
    ...overrides,
  });

  it("counts queued messages, held ones included, only when archiving now", () => {
    // A Stop-held queue presents the interrupted run, so the runtime alone would hide it.
    const held = { ...parent, runtime: runtime("interrupted"), queuedMessageCount: 2 };
    expect(archiveDiscardedQueuedMessages(held)).toEqual({ total: 2, inSideChats: 0 });
    expect(archiveDiscardedQueuedMessages({ ...parent, queuedMessageCount: 0 }).total).toBe(0);
    expect(archiveDiscardedQueuedMessages(parent).total).toBe(0);
    // Archive-when-done on a working thread discards nothing of its own.
    expect(archiveDiscardedQueuedMessages({ ...held, runtime: runtime("running") }).total).toBe(0);
  });

  it("adds the queues of the side chats the archive takes, now or when done", () => {
    const threads = [
      sideChat(1),
      sideChat(2),
      sideChat(4, { archivedAt: "2026-10-04T10:00:00.000Z" }),
      sideChat(8, { environmentId: EnvironmentId.make("other") }),
      sideChat(16, { lineage: { ...sideChat(0).lineage, sideChat: undefined } }),
    ];
    const withQueue = { ...parent, queuedMessageCount: 1 };
    expect(archiveDiscardedQueuedMessages(withQueue, threads)).toEqual({
      total: 4,
      inSideChats: 3,
    });
    expect(
      archiveDiscardedQueuedMessages({ ...withQueue, runtime: runtime("running") }, threads),
    ).toEqual({ total: 3, inSideChats: 3 });
    const pendingArchive = {
      requestId: CommandId.make("archive-1"),
      runId: null,
      worktreePath: null,
      requestedAt: "2026-10-04T10:00:00.000Z",
      status: "pending" as const,
    };
    expect(
      archiveDiscardedQueuedMessages({ ...withQueue, archiveRequest: pendingArchive }, threads),
    ).toEqual({ total: 0, inSideChats: 0 });
  });

  it("asks again when the side chat or the thread's own queue grew past what was confirmed", () => {
    const confirmed = { total: 3, inSideChats: 2 };
    expect(discardExceedsConfirmed({ total: 3, inSideChats: 2 }, confirmed)).toBe(false);
    expect(discardExceedsConfirmed({ total: 1, inSideChats: 0 }, confirmed)).toBe(false);
    // The same total moved to the side chats: the prompt named fewer there.
    expect(discardExceedsConfirmed({ total: 3, inSideChats: 3 }, confirmed)).toBe(true);
    expect(discardExceedsConfirmed({ total: 4, inSideChats: 3 }, confirmed)).toBe(true);
    // The same total moved from a side chat to the thread itself.
    expect(discardExceedsConfirmed({ total: 3, inSideChats: 1 }, confirmed)).toBe(true);
  });

  it("splits a bulk archive into now, when done, and confirm, keeping pending archives", () => {
    const thread = (id: string, overrides: object = {}) => ({
      ...parent,
      id: ThreadId.make(id),
      ...overrides,
    });
    const ready = thread("ready");
    const held = thread("held", { runtime: runtime("running"), queuedMessageCount: 2 });
    const queued = thread("queued", { queuedMessageCount: 1 });
    const heldWithSideChat = thread("held-side-chat", { runtime: runtime("running") });
    const pending = thread("pending", {
      queuedMessageCount: 1,
      archiveRequest: {
        requestId: CommandId.make("archive-1"),
        runId: null,
        worktreePath: null,
        requestedAt: "2026-10-04T10:00:00.000Z",
        status: "pending",
      },
    });
    const threads = [
      sideChat(3, { lineage: { ...sideChat(0).lineage, parentThreadId: heldWithSideChat.id } }),
    ];
    expect(planBulkArchive([ready, held, queued, heldWithSideChat, pending], threads)).toEqual({
      archive: [ready],
      // Like the single toggle, archive-when-done leaves the own queue to the server, which rejects it.
      schedule: [held],
      confirm: [
        { thread: queued, toggle: "archive", discarded: { total: 1, inSideChats: 0 } },
        { thread: heldWithSideChat, toggle: "schedule", discarded: { total: 3, inSideChats: 3 } },
      ],
    });
  });
});

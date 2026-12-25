import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { restartContinuationRun } from "./RestartContinuation.ts";

const threadId = ThreadId.make("thread:restart");

const runId = RunId.make("run:restart");

const instanceId = ProviderInstanceId.make("codex");

const driver = ProviderDriverKind.make("codex");

const providerThreadId = ProviderThreadId.make("provider-thread:restart");

const sessionId = ProviderSessionId.make("session:restart");

const attemptId = RunAttemptId.make("attempt:restart");

const now = DateTime.makeUnsafe("2026-10-03T12:00:00.000Z");

function makeProjection() {
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("restart-project"),
      providerInstanceId: instanceId,
      archivedAt: null,
      deletedAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
    },
    runs: [
      {
        id: runId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-6" },
        providerThreadId,
        activeAttemptId: attemptId,
        status: "running",
        requestedAt: now,
        completedAt: null,
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        status: "active",
      },
    ],
    providerSessions: [
      { id: sessionId, driver, providerInstanceId: instanceId, status: "running" },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("turn:restart"),
        providerThreadId,
        runAttemptId: attemptId,
        status: "running",
      },
    ],
    runtimeRequests: [],
    attempts: [],
    nodes: [],
    subagents: [],
    messages: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
}

it("continues an until-done snooze", () => {
  const live = makeProjection();
  const snoozedAt = DateTime.subtract(now, { minutes: 5 });
  const untilDone = { ...live.thread, snoozedUntil: null, snoozedAt, snoozedUntilRunId: runId };
  assert.equal(restartContinuationRun({ ...live, thread: untilDone }, now)?.id, runId);
});

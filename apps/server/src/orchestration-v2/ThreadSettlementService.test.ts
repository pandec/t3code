import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  CommandId,
  EventId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

type SettlementShell = OrchestrationV2ThreadShell &
  Pick<ProjectionStore.ProjectionSettlementCandidate, "latestResumingMessageAt">;

function shell(overrides: Partial<SettlementShell> = {}): SettlementShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    latestResumingMessageAt: overrides.latestUserMessageAt ?? null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

function persistedLink(
  state: "open" | "merged" | null,
  linkedAt: DateTime.Utc,
): NonNullable<SettlementShell["pullRequests"]>[number] {
  return {
    host: "example.test",
    repository: "owner/repository",
    number: 42,
    url: "https://example.test/owner/repository/pull/42",
    source: "manual",
    linkedAt: DateTime.formatIso(linkedAt),
    snapshot:
      state === null
        ? null
        : {
            state,
            title: "Pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: DateTime.formatIso(linkedAt),
            syncedAt: DateTime.formatIso(linkedAt),
            ...(state === "merged" && { mergedAt: DateTime.formatIso(at(-1_000)) }),
          },
    stack: null,
  };
}

describe("isAutoSettlementCandidate", () => {
  it("settles a thread whose only background work is a command left running", () => {
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "dev", kind: "command", description: "vp run dev --share" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(true);
    // A watch still holds the thread after checks finish.
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("keeps snoozed threads snoozed until a fresh failure or timer wake", () => {
    const snoozed = shell({
      snoozedUntil: at(60 * 60 * 1_000),
      snoozedAt: at(-60 * 60 * 1_000),
    });
    expect(ThreadSettlementService.isSnoozed(snoozed, NOW_MS)).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-30 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-2 * 60 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: snoozed.snoozedAt }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: null }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(shell({ ...snoozed, snoozedUntil: at(-1) }), NOW_MS),
    ).toBe(false);
  });
});

describe("snooze until done settlement (fork)", () => {
  it("settles an until-done snooze once its work ended", () => {
    const runId = RunId.make("run-wake");
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          snoozedUntil: null,
          snoozedAt: at(-60 * 60 * 1_000),
          snoozedUntilRunId: runId,
          latestRunId: runId,
          status: "completed",
          latestRunCompletedAt: at(-30 * 60 * 1_000),
        }),
        NOW_MS,
      ),
    ).toBe(true);
  });
});

describe("resolveAutoSettlementAt", () => {
  it("keeps a planning thread active when the agent merges a PR from another checkout", () => {
    const link = { ...persistedLink("merged", at(-5 * 60_000)), source: "agent" as const };
    const thread = shell({
      branch: "planning",
      latestUserMessageAt: at(-6 * 60_000),
      latestRunCompletedAt: at(-100),
      pullRequests: [link],
    });
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 7,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();

    const review = { ...link, reviewTarget: true };
    const worktree = {
      ...thread,
      branch: "review/pr-42",
      worktreePath: "/reviews/pr-42",
      branchPullRequest: null,
    };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...worktree, pullRequests: [review] },
      }),
    ).toEqual(thread.latestRunCompletedAt);
    const open = { ...persistedLink("open", at(-60_000)), number: 43 };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...worktree, pullRequests: [review, open] },
      }),
    ).toBeNull();

    // A checked-out fork can have a different local branch name.
    const branchPullRequest = { ...link, projectId: thread.projectId };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...thread, branchPullRequest },
      }),
    ).toEqual(thread.latestRunCompletedAt);
  });

  it("keeps threads with a PR from inactivity settlement only when asked", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        linkedPullRequest: {
          projectId: ProjectId.make("project-1"),
          repository: "owner/repo",
          number: 1,
          url: "https://example.test/owner/repo/pull/1",
        },
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: false,
      }),
    ).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
      }),
    ).toEqual(at(-4 * DAY_MS));
  });

  it("settles an idle thread with an open persisted link only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [{ ...persistedLink("open", at(-5 * DAY_MS)), source: "agent" }],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
    // Even a PR from another checkout keeps the thread's own merge from settling it.
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
        autoSettleAfterDays: null,
      }),
    ).toBeNull();
  });

  it("settles an idle thread whose link was never synced only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [persistedLink(null, at(-5 * DAY_MS))],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
  });

  it("uses the latest activity time when the inactivity window elapses", () => {
    const idle = shell({
      latestUserMessageAt: at(-4 * DAY_MS),
      latestRunRequestedAt: at(-4 * DAY_MS),
      latestRunStartedAt: at(-4 * DAY_MS),
      latestRunCompletedAt: at(-3 * DAY_MS),
    });
    const input = {
      thread: idle,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: 5 }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: null }),
    ).toBeNull();
  });

  it("anchors an empty thread's inactivity at its creation time", () => {
    const input = {
      thread: shell({ createdAt: at(-3 * DAY_MS) }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell({ createdAt: at(-DAY_MS) }),
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...input.thread, lastSnoozeWakeAt: at(-DAY_MS) },
      }),
    ).toBeNull();
  });

  it.each(["manual", "timer"])("restarts inactivity on a %s snooze wake", (wake) => {
    const thread = {
      ...shell({ latestRunCompletedAt: at(-4 * DAY_MS) }),
      ...(wake === "manual"
        ? { lastSnoozeWakeAt: at(-1_000) }
        : { snoozedAt: at(-3 * DAY_MS), snoozedUntil: at(-1_000) }),
    };
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 1,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, nowMs: NOW_MS + DAY_MS }),
    ).toEqual(at(-1_000));
  });

  it("settles on merge only after the user's last action and preserves the activity time", () => {
    const thread = shell({
      latestUserMessageAt: at(-2 * 60 * 60 * 1_000),
      latestRunCompletedAt: at(-90 * 60 * 1_000),
    });
    const input = {
      thread,
      pullRequest: {
        state: "merged" as const,
        mergedAt: DateTime.formatIso(at(-60 * 60 * 1_000)),
      },
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-90 * 60 * 1_000));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleOnMerge: false }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * 60 * 60 * 1_000)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell(),
        pullRequest: { state: "closed", closedAt: DateTime.formatIso(at(-1)) },
        autoSettleOnMerge: false,
      }),
    ).toEqual(shell().createdAt);
  });
});

describe("isSnoozed", () => {
  const snoozed = { snoozedAt: at(-2 * DAY_MS), snoozedUntil: at(DAY_MS) };
  it("defers existing input while new questions and approvals wake the thread", () => {
    const request = {
      id: RuntimeRequestId.make("question"),
      kind: "user_input" as const,
      createdAt: snoozed.snoozedAt,
    };
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, createdAt: at(-DAY_MS) } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, kind: "command" } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, snoozedAt: null, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(false);
  });
  it("treats a wait marked as needing the user as a question", () => {
    const wait = (needsUserActionAt: DateTime.Utc) => ({
      taskId: "sign-in",
      kind: "command" as const,
      awaited: true as const,
      needsUserAction: true as const,
      needsUserActionAt: DateTime.formatIso(needsUserActionAt),
    });
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingBackgroundTasks: [wait(at(-3 * DAY_MS))] }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingBackgroundTasks: [wait(at(-DAY_MS))] }),
        NOW_MS,
      ),
    ).toBe(false);
    // Fork: "until it's done" always wakes for a question, even while a subagent works on.
    const runId = RunId.make("run-until-done");
    const untilDone = {
      snoozedUntil: null,
      snoozedAt: at(-2 * DAY_MS),
      snoozedUntilRunId: runId,
      latestRunId: runId,
      status: "completed" as const,
    };
    const subagent = { taskId: "agent", kind: "subagent" as const };
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...untilDone, pendingBackgroundTasks: [subagent] }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...untilDone, pendingBackgroundTasks: [subagent, wait(at(-3 * DAY_MS))] }),
        NOW_MS,
      ),
    ).toBe(false);
  });
  it("keeps a run completed after snoozing parked until the timer or a finished pull request", () => {
    const thread = shell({
      ...snoozed,
      status: "completed",
      latestRunRequestedAt: at(-2 * DAY_MS + 1),
      latestRunStartedAt: at(-DAY_MS - 1),
      latestRunCompletedAt: at(-DAY_MS),
    });

    const input = {
      thread,
      pullRequest: { state: "merged" as const, mergedAt: DateTime.formatIso(at(-1)) },
      nowMs: NOW_MS,
      autoSettleAfterDays: 0,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.isSnoozed(thread, NOW_MS)).toBe(true);
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-DAY_MS));
    const reopened = { ...thread, settledOverride: "active" as const };
    expect(ThreadSettlementService.resolveAutoSettlementAt({ ...input, thread: reopened })).toEqual(
      at(-DAY_MS),
    );
    // A mark or a held queue does not exempt a thread, as in upstream.
    for (const state of [{ activeMarkedAt: at(-1) }, { queuedMessageCount: 1 }]) {
      expect(
        ThreadSettlementService.resolveAutoSettlementAt({
          ...input,
          thread: { ...reopened, ...state },
        }),
      ).toEqual(at(-DAY_MS));
    }
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: reopened,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * DAY_MS)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, pullRequest: null }),
    ).toBeNull();
    const closed = { state: "closed" as const, closedAt: DateTime.formatIso(at(-1)) };
    for (const candidate of [thread, reopened]) {
      expect(
        ThreadSettlementService.resolveAutoSettlementAt({
          ...input,
          thread: candidate,
          autoSettleOnMerge: false,
        }),
      ).toBeNull();
      expect(
        ThreadSettlementService.resolveAutoSettlementAt({
          ...input,
          thread: candidate,
          pullRequest: closed,
          autoSettleOnMerge: false,
        }),
      ).toEqual(at(-DAY_MS));
    }
  });

  // Fork: a stored marker from the removed "until I wake it" snooze reads as awake.
  it("reads a snooze without a wake time or awaited run as awake", () => {
    const legacy = { snoozedAt: at(-2 * DAY_MS), snoozedUntil: null };
    expect(ThreadSettlementService.isSnoozed(shell(legacy), NOW_MS)).toBe(false);
  });

  it("keeps an until-it's-done snooze while the awaited work goes on", () => {
    const runId = RunId.make("run-awaited");
    const untilDone = {
      snoozedAt: at(-2 * DAY_MS),
      snoozedUntil: null,
      snoozedUntilRunId: runId,
      latestRunId: runId,
    };
    const ended = { status: "completed" as const, latestRunCompletedAt: at(-DAY_MS) };
    expect(
      ThreadSettlementService.isSnoozed(shell({ ...untilDone, status: "running" }), NOW_MS),
    ).toBe(true);
    const working = shell({
      ...untilDone,
      ...ended,
      pendingBackgroundTasks: [{ taskId: "agent", description: "Agent", kind: "subagent" }],
    });
    expect(ThreadSettlementService.isSnoozed(working, NOW_MS)).toBe(true);
    const denied = { ...working, latestRunPermissionDenied: true, lastVisitedAt: at(-2 * DAY_MS) };
    expect(ThreadSettlementService.isSnoozed(denied, NOW_MS)).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        { ...denied, lastVisitedAt: ended.latestRunCompletedAt },
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed({ ...working, hasUnseenPermissionDenial: true }, NOW_MS),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed({ ...denied, ...snoozed, snoozedUntilRunId: null }, NOW_MS),
    ).toBe(true);
    expect(ThreadSettlementService.isSnoozed(shell({ ...untilDone, ...ended }), NOW_MS)).toBe(
      false,
    );
    // Fork: the awaited run was cancelled before it started, so an older run is
    // the latest again; nothing ended after the snooze, but its work is over.
    expect(
      ThreadSettlementService.isSnoozed(
        shell({
          ...untilDone,
          latestRunId: RunId.make("run-earlier"),
          status: "completed",
          latestRunCompletedAt: at(-3 * DAY_MS),
        }),
        NOW_MS,
      ),
    ).toBe(false);
    // Queued messages still waiting keep it, whichever run it last followed.
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...untilDone, latestRunId: RunId.make("run-queued"), status: "queued" }),
        NOW_MS,
      ),
    ).toBe(true);
  });
});

describe("readSettleScriptThread", () => {
  const layer = PendingSettleScripts.layer.pipe(
    Layer.provideMerge(makePersistenceLayers().layerStores),
  );

  it.effect.each(["re-engaged", "deleted"] as const)(
    "discards the queued script for a thread %s while its shells close",
    (state) =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const pending = yield* PendingSettleScripts.PendingSettleScripts;
        const threadId = ThreadId.make("stale-thread");
        const thread = makeThread(threadId, at(-2), { worktreePath: "/worktrees/stale" });
        const settledAt = at(-1);
        const settled = { ...thread, settledOverride: "settled" as const, settledAt };
        yield* store.apply(threadCreatedEvent("created", thread));
        yield* store.apply({
          id: EventId.make("settled"),
          type: "thread.settled",
          threadId,
          occurredAt: settledAt,
          payload: settled,
        });
        expect(yield* pending.enqueue(threadId, settledAt)).toBe(true);
        const readCurrent = ThreadSettlementService.readSettleScriptThread(
          store.getThread(threadId),
          pending.settle(threadId, settledAt),
        );
        expect((yield* readCurrent)?.id).toBe(threadId);
        expect(pending.isQueued(threadId, settledAt)).toBe(true);

        yield* store.apply({
          id: EventId.make(state),
          type: state === "re-engaged" ? "thread.unsettled" : "thread.deleted",
          threadId,
          occurredAt: at(0),
          payload:
            state === "re-engaged"
              ? { ...settled, settledOverride: "active" }
              : { ...settled, deletedAt: at(0) },
        });
        expect(yield* readCurrent).toBeNull();
        expect(pending.isQueued(threadId, settledAt)).toBe(false);
        expect(yield* pending.isPersisted(threadId)).toBe(false);
      }).pipe(Effect.provide(layer)),
  );
});

describe("settleScriptWorktree", () => {
  it.effect("shares one teardown only with settled peers at the exact checkout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const worktreePath = path.join(root, "worktree");
      const alias = path.join(root, "alias");
      yield* fs.makeDirectory(worktreePath);
      yield* fs.symlink(worktreePath, alias);
      const owner = shell({ worktreePath, settledOverride: "settled", settledAt: at(-1) });
      const peer = shell({ ...owner, id: ThreadId.make("peer") });
      const check = (
        threads: ReadonlyArray<SettlementShell>,
        sessionCwds: string[] = [],
        terminalOwner?: ThreadId,
      ) =>
        ThreadSettlementService.settleScriptWorktree({
          threadId: owner.id,
          worktreePath,
          threads,
          sessionCwds,
          terminals:
            terminalOwner === undefined
              ? []
              : [{ threadId: terminalOwner, status: "running", cwd: root, worktreePath: alias }],
        });

      expect(yield* check([owner, peer])).toEqual({ status: "ready", peers: [peer] });
      const open = shell({ id: peer.id, worktreePath });
      const child = {
        ...open,
        lineage: {
          rootThreadId: owner.id,
          parentThreadId: owner.id,
          relationshipToParent: "subagent" as const,
        },
      };
      for (const other of [
        open,
        child,
        { ...peer, archivedAt: at(-1) },
        {
          ...peer,
          archiveRequest: {
            requestId: CommandId.make("archive"),
            runId: null,
            worktreePath,
            removeWorktree: true,
            requestedAt: DateTime.formatIso(at(-1)),
            status: "pending" as const,
          },
        },
        { ...peer, worktreePath: alias },
        { ...peer, worktreePath: path.join(worktreePath, "packages", "app") },
      ]) {
        expect((yield* check([owner, other])).status).toBe("held");
      }
      expect((yield* check([owner, peer], [alias])).status).toBe("held");
      expect((yield* check([owner, peer], [], peer.id)).status).toBe("held");
      expect((yield* check([owner, peer], [], owner.id)).status).toBe("ready");
      expect((yield* check([])).status).toBe("skip");
      expect((yield* check([{ ...owner, settledOverride: "active" }])).status).toBe("skip");
      expect((yield* check([{ ...owner, worktreePath: alias }])).status).toBe("skip");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

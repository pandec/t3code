import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { matchesSidebarActiveWorkFilter, nextActiveWorkThreadKeys } from "./sidebarActiveWork";
import { makeThreadFixture } from "../../test-fixtures";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";

describe("active work filter session", () => {
  const now = "2026-10-30T12:00:00.000Z";
  const key = (thread: ReturnType<typeof makeThreadFixture>) =>
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const thread = makeThreadFixture({ runtime: null, activeMarkedAt: now });
  const liveEnvironmentIds = new Set([thread.environmentId]);
  const finished = { ...thread, activeMarkedAt: null };
  const other = { ...thread, environmentId: EnvironmentId.make("other") };
  const runtime = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: now,
  };
  const options = {
    filter: "active" as const,
    retainedKeys: new Set<string>(),
    includeDone: false,
    routeThreadKey: null,
    now,
  };

  it.each([
    { change: { runtime: { ...runtime, status: "running" as const } }, admitted: true },
    { change: { hasPendingApprovals: true }, admitted: true },
    { change: { hasPendingUserInput: true }, admitted: true },
    {
      change: {
        hasPendingUserInput: true,
        pendingBackgroundTasks: [
          { taskId: "work", kind: "command", needsUserAction: true },
        ] as const,
      },
      admitted: true,
    },
    { change: { runtime: { ...runtime, status: "failed" as const } }, admitted: false },
  ])("admits unmarked threads that run or need the user: %o", ({ change, admitted }) => {
    const candidate = { ...finished, ...change };
    for (const filter of ["active", "running"] as const) {
      expect(nextActiveWorkThreadKeys([], filter, [candidate], now, liveEnvironmentIds)).toEqual(
        admitted ? [key(candidate)] : [],
      );
    }
  });

  it("retains activity, admits later activity, and resets on disable", () => {
    const bothLive = new Set([thread.environmentId, other.environmentId]);
    const first = nextActiveWorkThreadKeys([], "active", [thread], now, bothLive);
    expect(first).toEqual([key(thread)]);
    const later = nextActiveWorkThreadKeys(first, "active", [finished, other], now, bothLive);
    expect(later).toEqual([key(thread), key(other)]);
    expect(nextActiveWorkThreadKeys(later, "active", [finished, other], now, bothLive)).toBe(later);
    expect(
      matchesSidebarActiveWorkFilter(finished, {
        ...options,
        retainedKeys: new Set(later),
      }),
    ).toBe(true);
    const disabled = nextActiveWorkThreadKeys(later, null, [finished, other], now, bothLive);
    expect(disabled).toEqual([]);
    expect(nextActiveWorkThreadKeys(disabled, "active", [finished, other], now, bothLive)).toEqual([
      key(other),
    ]);
  });

  it("forgets an archived shell removed by a live environment, but retains disconnected keys", () => {
    const retained = [key(thread), key(other)];
    const afterArchive = nextActiveWorkThreadKeys(retained, "active", [], now, liveEnvironmentIds);
    expect(afterArchive).toEqual([key(other)]);
    expect(
      nextActiveWorkThreadKeys(afterArchive, "active", [finished], now, liveEnvironmentIds),
    ).toBe(afterArchive);
    // A cached active shell from a disconnected environment may already be stale.
    expect(nextActiveWorkThreadKeys([], "active", [other], now, liveEnvironmentIds)).toEqual([]);
  });

  it.each([
    { archivedAt: now },
    { settledOverride: "settled" as const },
    { snoozedAt: now, snoozedUntil: "2026-10-31T12:00:00.000Z" },
  ])("forgets parked threads even when marked, unless open: %o", (parked) => {
    const retained = [key(thread)];
    const hidden = { ...thread, ...parked };
    expect(nextActiveWorkThreadKeys(retained, "active", [hidden], now, liveEnvironmentIds)).toEqual(
      [],
    );
    const parkedOptions = { ...options, retainedKeys: new Set(retained), includeDone: true };
    expect(matchesSidebarActiveWorkFilter(hidden, parkedOptions)).toBe(false);
    expect(
      matchesSidebarActiveWorkFilter(hidden, { ...parkedOptions, routeThreadKey: key(thread) }),
    ).toBe(true);
    expect(nextActiveWorkThreadKeys([], "active", [finished], now, liveEnvironmentIds)).toEqual([]);
  });

  it("includes Done only when enabled and uses the visit watermark", () => {
    const done = makeThreadFixture({
      id: ThreadId.make("done"),
      runtime: null,
      lastVisitedAt: "2026-10-30T10:00:00.000Z",
      latestRun: {
        runId: RunId.make("completed-run"),
        assistantMessageId: null,
        status: "completed",
        requestedAt: "2026-10-30T10:30:00.000Z",
        startedAt: "2026-10-30T10:30:00.000Z",
        completedAt: now,
      },
    });
    expect(matchesSidebarActiveWorkFilter(done, options)).toBe(false);
    expect(matchesSidebarActiveWorkFilter(done, { ...options, includeDone: true })).toBe(true);
    expect(
      matchesSidebarActiveWorkFilter(
        { ...done, lastVisitedAt: now },
        {
          ...options,
          includeDone: true,
        },
      ),
    ).toBe(false);
    const legacyDone = { ...done };
    delete legacyDone.lastVisitedAt;
    expect(
      matchesSidebarActiveWorkFilter(legacyDone, {
        ...options,
        includeDone: true,
        localLastVisitedAt: "2026-10-30T10:00:00.000Z",
      }),
    ).toBe(true);
    expect(nextActiveWorkThreadKeys([], "active", [done], now, liveEnvironmentIds)).toEqual([]);
  });

  it("running includes agent requests but excludes marks and guest messages", () => {
    const named = (id: string, change: object) => ({
      ...finished,
      id: ThreadId.make(id),
      ...change,
    });
    const running = named("running", { runtime });
    const waiting = named("waiting", { runtime, blockedOnThreadWait: true });
    const asking = named("asking", { runtime, hasPendingUserInput: true });
    const guest = named("guest", { pendingGuestMessageCount: 1 });
    expect(
      nextActiveWorkThreadKeys(
        [],
        "running",
        [thread, running, waiting, asking, guest],
        now,
        liveEnvironmentIds,
      ),
    ).toEqual([key(running), key(waiting), key(asking)]);
    const runningOptions = { ...options, filter: "running" as const };
    expect(matchesSidebarActiveWorkFilter(thread, runningOptions)).toBe(false);
    expect(
      matchesSidebarActiveWorkFilter(finished, {
        ...runningOptions,
        retainedKeys: new Set([key(finished)]),
      }),
    ).toBe(true);
  });
});

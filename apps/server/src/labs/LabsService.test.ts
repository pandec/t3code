import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type LabEnvironment,
  type LabLease,
  type LabsSnapshot,
  LabsError,
} from "@t3tools/contracts/labs";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import ForkThreadHiddenNotesMigration from "../persistence/ForkMigrations/007_ForkThreadHiddenNotes.ts";
import * as ThreadHiddenNotes from "../orchestration-v2/ThreadHiddenNotes.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LabsCli from "./LabsCli.ts";
import * as LabsService from "./LabsService.ts";

const DIRECTORY = "/fake/sp-labs";
const SOURCE = "/fake/salespros";
const THREAD = ThreadId.make("thread-lab");
const PROJECT = ProjectId.make("project-salespros");
const LEASE: LabLease = {
  id: "lease-1",
  labId: "sp-lab-1",
  threadId: THREAD,
  purpose: "test",
  acquiredAt: "2026-10-14T00:00:00.000Z",
};

interface FakeLab {
  readonly lease: LabLease | null;
  readonly running: boolean;
  readonly dirty: boolean;
  readonly branch: string;
  readonly gitReadable?: boolean;
  /** A lite lab's WorkOS lender; absent for a full lab. */
  readonly lender?: string;
}

type UpBehaviour =
  | { readonly type: "ok" }
  | { readonly type: "fail"; readonly error: string }
  | { readonly type: "wait"; readonly ready: Deferred.Deferred<void> };

const environment = (id: string, lab: FakeLab | null): LabEnvironment => ({
  id,
  name: id === "staging" ? "Main / Staging" : id,
  kind: lab === null ? "staging" : "lab",
  labKind: lab === null ? null : lab.lender === undefined ? "full" : "lite",
  lender: lab?.lender ?? null,
  phase: lab === null ? "unmanaged" : "ready",
  available: lab === null ? null : lab.lease === null,
  worktree: lab === null ? SOURCE : `/fake/${id}`,
  cdpPort: 9300,
  wxtPort: 3100,
  lease: lab?.lease ?? null,
  hold: null,
  handoff: null,
  recentLeases: [],
  runtime: {
    checkedAt: "2026-10-14T00:00:00.000Z",
    chrome: { state: lab?.running === true ? "up" : "down", detail: "" },
    wxt: { state: lab?.running === true ? "up" : "down", detail: "" },
    backend: { state: "unknown", detail: "" },
    extension: { state: "unverified", detail: "" },
    git:
      lab === null || lab.gitReadable === false
        ? null
        : { branch: lab.branch, commit: "abc", dirty: lab.dirty },
    session: lab?.running === true,
    diagnosis: [],
    operation: null,
  },
  lastActivityAt: null,
});

/** A stand-in for the sp-labs CLI: records every call and keeps lab state across calls. */
const makeFakeCli = Effect.gen(function* () {
  const calls = yield* Queue.unbounded<LabsCli.LabsCliRunInput>();
  const labs = yield* Ref.make<Record<string, FakeLab>>({
    "sp-lab-1": { lease: null, running: false, dirty: false, branch: "Detached HEAD" },
  });
  const up = yield* Ref.make<UpBehaviour>({ type: "ok" });
  /** Fields a newer CLI adds to `acquire`; empty is an older CLI's output. */
  const acquireExtra = yield* Ref.make<Record<string, unknown>>({});
  const statusFails = yield* Ref.make(false);
  /** A host other than the primary: no Main / Staging entry, only `source`. */
  const remoteHost = yield* Ref.make(false);
  /** A lab someone else reserves just before this acquire reaches it. */
  const stolenOnAcquire = yield* Ref.make<string | null>(null);
  const releaseAfterStatus = yield* Ref.make<string | null>(null);
  /** A reservation someone else takes while `down` runs. */
  const leaseAfterDown = yield* Ref.make<LabLease | null | undefined>(undefined);
  const setLab = (id: string, update: (lab: FakeLab) => FakeLab) =>
    Ref.update(labs, (all) => ({ ...all, [id]: update(all[id]!) }));
  const run = (input: LabsCli.LabsCliRunInput): Effect.Effect<unknown, LabsError> =>
    Effect.gen(function* () {
      yield* Queue.offer(calls, input);
      const [command, target = ""] = input.args;
      switch (command) {
        case "status": {
          if (yield* Ref.get(statusFails)) {
            return yield* new LabsError({ reason: "cli_failed", detail: "status broke" });
          }
          const all = yield* Ref.get(labs);
          const release = yield* Ref.get(releaseAfterStatus);
          if (release !== null && all[release]?.lease?.threadId === "someone-else") {
            yield* setLab(release, (lab) => ({ ...lab, lease: null }));
          }
          const labEnvironments = Object.entries(all).map(([id, lab]) => environment(id, lab));
          if (yield* Ref.get(remoteHost)) {
            return {
              checkedAt: "2026-10-14T00:00:00.000Z",
              source: SOURCE,
              environments: labEnvironments,
            };
          }
          return {
            checkedAt: "2026-10-14T00:00:00.000Z",
            environments: [environment("staging", null), ...labEnvironments],
          };
        }
        case "acquire": {
          if ((yield* Ref.get(stolenOnAcquire)) === target) {
            const lease = { ...LEASE, labId: target, threadId: "someone-else" };
            yield* setLab(target, (lab) => ({ ...lab, lease }));
          }
          const holder = (yield* Ref.get(labs))[target]?.lease;
          if (holder && holder.threadId !== input.threadId) {
            return yield* new LabsError({ reason: "cli_failed", detail: `${target} is reserved` });
          }
          const branch = input.args[input.args.indexOf("--branch") + 1]!;
          const lease: LabLease = { ...LEASE, labId: target, threadId: input.threadId ?? null };
          yield* setLab(target, (lab) => ({ ...lab, lease, branch }));
          return { lease, worktree: `/fake/${target}`, branch, ...(yield* Ref.get(acquireExtra)) };
        }
        case "up":
        case "restart-wxt": {
          const behaviour = yield* Ref.get(up);
          if (behaviour.type === "fail") {
            return yield* new LabsError({ reason: "cli_failed", detail: behaviour.error });
          }
          if (behaviour.type === "wait") yield* Deferred.await(behaviour.ready);
          yield* setLab(target, (lab) => ({ ...lab, running: true }));
          return { devReady: true, extension: { ok: true } };
        }
        case "down": {
          const next = yield* Ref.get(leaseAfterDown);
          yield* setLab(target, (lab) => ({
            ...lab,
            running: false,
            lease: next === undefined ? lab.lease : next,
          }));
          return [];
        }
        case "release":
          yield* setLab(target, (lab) => ({ ...lab, lease: null, branch: "Detached HEAD" }));
          return { released: target, phase: "ready", handoff: null };
        default:
          return yield* Effect.die(`unexpected sp-labs ${command}`);
      }
    });
  return {
    calls,
    up,
    acquireExtra,
    statusFails,
    remoteHost,
    leaseAfterDown,
    stolenOnAcquire,
    releaseAfterStatus,
    labs,
    setLab,
    layer: Layer.succeed(LabsCli.LabsCli, LabsCli.LabsCli.of({ run })),
  };
});
type FakeCli = Effect.Success<typeof makeFakeCli>;

const notesLayer = ThreadHiddenNotes.layer.pipe(
  Layer.provideMerge(Layer.effectDiscard(ForkThreadHiddenNotesMigration)),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const withService = <A, E>(
  fake: FakeCli,
  effect: Effect.Effect<
    A,
    E,
    LabsService.LabsService | ThreadHiddenNotes.ThreadHiddenNotes | SqlClient.SqlClient
  >,
) =>
  effect.pipe(
    Effect.provide(
      LabsService.layer.pipe(
        Layer.provideMerge(notesLayer),
        Layer.provide(
          Layer.mergeAll(
            fake.layer,
            ServerSettings.layerTest({
              labs: { spLabsDirectory: DIRECTORY, projectId: PROJECT },
            }),
            Layer.mock(ProjectService.ProjectService)({
              getByWorkspaceRoot: () => Effect.succeedNone,
            }),
            NodeServices.layer,
          ),
        ),
      ),
    ),
  );

/** Drains recorded calls up to and including the next `command`. */
const takeCall = (fake: FakeCli, command: string) =>
  Queue.take(fake.calls).pipe(Effect.repeat({ until: (call) => call.args[0] === command }));

describe("LabsService", () => {
  it.effect("polls status only while someone subscribes, and pushes only changes", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeCli;
      yield* withService(
        fake,
        Effect.gen(function* () {
          const labs = yield* LabsService.LabsService;
          const snapshots = yield* Queue.unbounded<LabsSnapshot>();
          yield* TestClock.adjust("1 minute");
          assert.equal(yield* Queue.size(fake.calls), 0, "no polling without subscribers");

          const subscriber = yield* labs.subscribe.pipe(
            Stream.runForEach((snapshot) => Queue.offer(snapshots, snapshot)),
            Effect.forkChild,
          );
          assert.deepEqual((yield* Queue.take(fake.calls)).args, ["status", "--runtime"]);
          const first = yield* Queue.take(snapshots);
          assert.isTrue(first.configured);
          assert.equal(first.sourceCheckout, SOURCE);
          assert.deepEqual(
            first.environments.map((env) => env.id),
            ["staging", "sp-lab-1"],
          );

          // An unchanged poll pushes nothing; a change does.
          yield* TestClock.adjust(LabsService.LABS_POLL_INTERVAL);
          yield* takeCall(fake, "status");
          assert.equal(yield* Queue.size(snapshots), 0);
          yield* fake.setLab("sp-lab-1", (lab) => ({ ...lab, dirty: true }));
          yield* TestClock.adjust(LabsService.LABS_POLL_INTERVAL);
          yield* takeCall(fake, "status");
          const changed = yield* Queue.take(snapshots);
          assert.isTrue(changed.environments[1]!.runtime.git!.dirty);

          yield* Fiber.interrupt(subscriber);
          yield* TestClock.adjust("5 minutes");
          assert.equal(yield* Queue.size(fake.calls), 0, "polling stops with the last subscriber");
        }),
      );
    }),
  );

  it.effect("reserves a lab without starting it and restores its first-turn note on retry", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeCli;
      yield* withService(
        fake,
        Effect.gen(function* () {
          const labs = yield* LabsService.LabsService;
          const notes = yield* ThreadHiddenNotes.ThreadHiddenNotes;
          const sql = yield* SqlClient.SqlClient;
          const input = {
            threadId: THREAD,
            labId: "sp-lab-1",
            projectId: PROJECT,
            baseRef: "master",
            purpose: "Fix the parser",
          };
          // The reservation lands, but writing its first-turn note fails.
          yield* sql`ALTER TABLE fork_thread_hidden_notes RENAME TO broken_notes`;
          const prepared = yield* labs.prepareAgentThread(input);
          assert.match(prepared.branch, /^t3\/[0-9a-f]{8}$/);
          assert.deepEqual(prepared, {
            labId: "sp-lab-1",
            worktreePath: "/fake/sp-lab-1",
            branch: prepared.branch,
            leaseId: "lease-1",
          });

          const acquire = yield* takeCall(fake, "acquire");
          assert.equal(acquire.threadId, THREAD);
          assert.deepEqual(acquire.args, [
            "acquire",
            "sp-lab-1",
            "--purpose",
            "Fix the parser",
            "--branch",
            prepared.branch,
            "--base",
            "master",
          ]);
          assert.isFalse((yield* Queue.clear(fake.calls)).some((call) => call.args[0] === "up"));
          yield* sql`ALTER TABLE broken_notes RENAME TO fork_thread_hidden_notes`;
          const labTurn = { worktreePath: "/fake/sp-lab-1" };
          assert.deepEqual(yield* notes.pending(THREAD, labTurn), []);

          // A retried launch reuses the reservation and restores the lost note.
          yield* Queue.clear(fake.calls);
          const retried = yield* labs.prepareAgentThread(input);
          assert.equal(retried.leaseId, "lease-1");
          assert.equal(retried.branch, prepared.branch);
          const later = yield* Queue.clear(fake.calls);
          assert.isFalse(later.some((call) => call.args[0] === "acquire" || call.args[0] === "up"));
          const pending = yield* notes.pending(THREAD, labTurn);
          assert.equal(pending.length, 1);
          assert.include(pending[0]!.text, "This thread runs in sp-lab-1");
          assert.include(pending[0]!.text, "full lab");
          assert.include(pending[0]!.text, prepared.branch);
          // An older CLI prints neither a standing note nor persona plans.
          assert.notInclude(pending[0]!.text, "\n");

          // Once the first turn heard it, a retry never queues it again.
          yield* notes.acknowledge(pending.map((note) => note.id));
          yield* labs.prepareAgentThread(input);
          assert.deepEqual(yield* notes.pending(THREAD, labTurn), []);

          yield* fake.setLab(prepared.labId, (lab) => ({ ...lab, gitReadable: false }));
          const unreadable = yield* labs.prepareAgentThread(input).pipe(Effect.flip);
          assert.equal(unreadable.reason, "cli_failed");
          yield* fake.setLab(prepared.labId, (lab) => ({ ...lab, gitReadable: true }));

          // Never act on cached state: a failed status read fails the mutation.
          yield* Ref.set(fake.statusFails, true);
          const failed = yield* labs
            .prepareAgentThread(input)
            .pipe(Effect.match({ onFailure: (error) => error, onSuccess: () => null }));
          assert.equal(failed?.reason, "cli_failed");
        }),
      );
    }),
  );

  it.effect("a host without Main / Staging takes the source checkout from status", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeCli;
      yield* Ref.set(fake.remoteHost, true);
      yield* withService(
        fake,
        Effect.gen(function* () {
          const labs = yield* LabsService.LabsService;
          const snapshot = yield* labs.subscribe.pipe(Stream.take(1), Stream.runHead);
          assert.isTrue(Option.isSome(snapshot));
          const first = Option.getOrThrow(snapshot);
          assert.equal(first.sourceCheckout, SOURCE);
          assert.deepEqual(
            first.environments.map((env) => env.id),
            ["sp-lab-1"],
          );
        }),
      );
    }),
  );

  it.effect("the first-turn note carries the lab's standing note and persona-plan warnings", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeCli;
      const warning =
        "WARN free persona is on Pro (expected Free) via a trial grant until 2026-10-31";
      yield* Ref.set(fake.acquireExtra, {
        handoff: {
          summary: "Pro persona left on a trial grant",
          branch: "t3/old",
          commit: "abc",
          disposition: "usable",
          threadId: null,
          releasedAt: "2026-10-13T00:00:00.000Z",
        },
        personaPlans: {
          checkedAt: "2026-10-14T00:00:00.000Z",
          personas: [
            {
              persona: "free",
              account: "free@example.com",
              expectedPlan: "free",
              actualPlan: "pro",
              via: "a trial grant until 2026-10-31",
            },
          ],
          warnings: [warning],
        },
      });
      yield* withService(
        fake,
        Effect.gen(function* () {
          const labs = yield* LabsService.LabsService;
          const notes = yield* ThreadHiddenNotes.ThreadHiddenNotes;
          yield* labs.prepareAgentThread({
            threadId: THREAD,
            projectId: PROJECT,
            labId: "sp-lab-1",
            branch: "feature/plans",
            purpose: "Check plans",
          });
          const [note] = yield* notes.pending(THREAD, { worktreePath: "/fake/sp-lab-1" });
          assert.deepEqual(note!.text.split("\n").slice(1), [
            "The lab's standing handoff note: Pro persona left on a trial grant",
            warning,
          ]);
        }),
      );
    }),
  );

  it.effect(
    "an agent launch reserves the first free lab of its kind, in the labs project only",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeCli;
        const idle = { lease: null, running: false, dirty: false, branch: "Detached HEAD" };
        yield* Ref.update(fake.labs, (all) => ({
          ...all,
          "sp-lab-6": { ...idle, lender: "sp-lab-1" },
          "sp-lab-7": { ...idle, lender: "sp-lab-2" },
        }));
        yield* withService(
          fake,
          Effect.gen(function* () {
            const labs = yield* LabsService.LabsService;
            const notes = yield* ThreadHiddenNotes.ThreadHiddenNotes;
            const launch = (input: Partial<LabsService.LabsAgentThreadInput>) =>
              labs
                .prepareAgentThread({
                  threadId: THREAD,
                  projectId: PROJECT,
                  purpose: "Fix",
                  ...input,
                })
                .pipe(Effect.match({ onFailure: (error) => error, onSuccess: (result) => result }));

            const elsewhere = yield* launch({ projectId: ProjectId.make("other"), kind: "lite" });
            assert.include(elsewhere, { reason: "invalid_input" });
            assert.include(yield* launch({ kind: "lite", labId: "sp-lab-7" }), {
              reason: "invalid_input",
            });

            assert.include(yield* launch({ kind: "lite" }), { labId: "sp-lab-6" });
            const acquire = yield* takeCall(fake, "acquire");
            assert.deepEqual(acquire.args.slice(0, 2), ["acquire", "sp-lab-6"]);
            assert.deepEqual(acquire.args.slice(-2), ["--base", "origin/master"]);
            const [note] = yield* notes.pending(THREAD, { worktreePath: "/fake/sp-lab-6" });
            assert.include(
              note!.text,
              "sp-lab-6 is a lite lab sharing sp-lab-1's WorkOS environment and personas",
            );

            // A branch alone is continued, so no base is passed.
            const other = ThreadId.make("thread-other");
            assert.include(yield* launch({ threadId: other, kind: "full", branch: "feature/x" }), {
              labId: "sp-lab-1",
            });
            const continued = yield* takeCall(fake, "acquire");
            assert.deepEqual(continued.args.slice(-2), ["--branch", "feature/x"]);
            assert.include(
              yield* launch({ threadId: ThreadId.make("another-thread"), kind: "full" }),
              {
                reason: "not_found",
                detail: "No full lab is free. Free labs: lite sp-lab-7.",
              },
            );

            // A free lab taken between the pick and the acquire is skipped for the next one;
            // a named lab is never swapped.
            const third = ThreadId.make("thread-third");
            yield* Ref.update(fake.labs, (all) => ({
              ...all,
              "sp-lab-8": { ...idle, lender: "sp-lab-3" },
            }));
            yield* Ref.set(fake.stolenOnAcquire, "sp-lab-7");
            assert.include(yield* launch({ threadId: third, labId: "sp-lab-7" }), {
              reason: "cli_failed",
            });
            yield* fake.setLab("sp-lab-7", (lab) => ({ ...lab, lease: null }));
            assert.include(yield* launch({ threadId: third, kind: "lite" }), {
              labId: "sp-lab-8",
            });
            assert.include(
              yield* launch({ threadId: ThreadId.make("thread-no-free"), kind: "lite" }),
              {
                reason: "not_found",
                detail: "No lite lab is free. Free labs: none.",
              },
            );
            yield* fake.setLab("sp-lab-7", (lab) => ({ ...lab, lease: null }));
            yield* Ref.set(fake.releaseAfterStatus, "sp-lab-7");
            assert.include(
              yield* launch({ threadId: ThreadId.make("thread-no-free"), kind: "lite" }),
              {
                reason: "not_found",
                detail: "No lite lab could be reserved. Free labs: lite sp-lab-7.",
              },
            );
          }),
        );
      }),
  );

  it.effect("resolves the current branch owner even when inventory has a previous lease", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeCli;
      yield* withService(
        fake,
        Effect.gen(function* () {
          const labs = yield* LabsService.LabsService;
          const cwd = "/fake/sp-lab-1";
          yield* fake.setLab("sp-lab-1", (lab) => ({ ...lab, lease: LEASE }));
          assert.equal(yield* labs.getWorktreeOwner(cwd), THREAD);
          yield* fake.setLab("sp-lab-1", (lab) => ({
            ...lab,
            lease: { ...LEASE, id: "lease-2", threadId: "new-owner" },
          }));
          assert.equal(yield* labs.getWorktreeOwner(cwd), "new-owner");
          yield* Ref.set(fake.statusFails, true);
          assert.isNull(yield* labs.getWorktreeOwner(cwd));
        }),
      );
    }),
  );

  it.effect("abandoning an unlaunched thread releases its lab, never a newer reservation", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeCli;
      yield* withService(
        fake,
        Effect.gen(function* () {
          const labs = yield* LabsService.LabsService;
          const prepared = yield* labs.prepareAgentThread({
            threadId: THREAD,
            projectId: PROJECT,
            kind: "full",
            purpose: "Fix",
          });
          yield* labs.startThread({ threadId: THREAD, ...prepared });

          // Someone released and took the lab again before the abandon reached it.
          const newer = { ...LEASE, id: "lease-2", threadId: "someone-else" };
          yield* fake.setLab("sp-lab-1", (lab) => ({ ...lab, lease: newer }));
          yield* Queue.clear(fake.calls);
          yield* labs.abandonThread({ labId: prepared.labId, leaseId: prepared.leaseId });
          const untouched = yield* Queue.clear(fake.calls);
          assert.isFalse(untouched.some((call) => ["down", "release"].includes(call.args[0]!)));

          yield* fake.setLab("sp-lab-1", (lab) => ({
            ...lab,
            lease: { ...LEASE, id: prepared.leaseId },
          }));
          yield* labs.abandonThread({ labId: prepared.labId, leaseId: prepared.leaseId });
          const down = yield* takeCall(fake, "down");
          assert.deepEqual(down.args, ["down", "sp-lab-1", "--lease", prepared.leaseId]);
          const release = yield* takeCall(fake, "release");
          assert.deepEqual(release.args, ["release", "sp-lab-1", "--lease", prepared.leaseId]);
        }),
      );
    }),
  );

  it.effect("waits for readiness before notifying the thread and reuses its reservation", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeCli;
      const ready = yield* Deferred.make<void>();
      yield* Ref.set(fake.up, { type: "wait", ready });
      yield* withService(
        fake,
        Effect.gen(function* () {
          const labs = yield* LabsService.LabsService;
          const notes = yield* ThreadHiddenNotes.ThreadHiddenNotes;
          const input = {
            threadId: THREAD,
            projectId: PROJECT,
            kind: "full" as const,
            purpose: "Fix",
          };
          const prepared = yield* labs.prepareAgentThread(input);
          const retried = yield* labs.prepareAgentThread(input);
          assert.equal(retried.leaseId, prepared.leaseId);
          assert.equal(retried.labId, prepared.labId);
          const startup = yield* labs
            .startThread({ threadId: THREAD, ...prepared })
            .pipe(Effect.forkChild);
          const up = yield* takeCall(fake, "up");
          assert.deepEqual(up.args, ["up", "sp-lab-1", "--lease", "lease-1"]);
          const turn = { worktreePath: prepared.worktreePath };
          assert.isFalse(
            (yield* notes.pending(THREAD, turn)).some((note) =>
              note.text.includes("lab sp-lab-1 is ready"),
            ),
          );
          yield* Deferred.succeed(ready, undefined);
          yield* Fiber.join(startup);
          const pending = yield* notes.pending(THREAD, turn);
          assert.isTrue(pending.some((note) => note.text.includes("full lab sp-lab-1 is ready")));
          yield* notes.acknowledge(pending.map((note) => note.id));
          yield* labs.prepareThread({
            threadId: THREAD,
            labId: prepared.labId,
            branch: prepared.branch,
            baseRef: null,
            purpose: "Legacy client retry",
          });
          assert.deepEqual(yield* notes.pending(THREAD, turn), []);
          yield* fake.setLab(prepared.labId, (lab) => ({
            ...lab,
            lease: { ...LEASE, id: "other-lease", threadId: "someone-else" },
          }));
          yield* Queue.clear(fake.calls);
          const lost = yield* labs.startThread({ threadId: THREAD, ...prepared }).pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(lost));
          assert.isFalse((yield* Queue.clear(fake.calls)).some((call) => call.args[0] === "up"));
        }),
      );
    }),
  );

  it.effect(
    "queues a one-line note for the owning thread when up fails, and drops it on success",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeCli;
        yield* fake.setLab("sp-lab-1", (lab) => ({ ...lab, lease: LEASE }));
        yield* Ref.set(fake.up, { type: "fail", error: "Convex did not become ready" });
        yield* withService(
          fake,
          Effect.gen(function* () {
            const labs = yield* LabsService.LabsService;
            const notes = yield* ThreadHiddenNotes.ThreadHiddenNotes;
            const failed = yield* labs.action({ envId: "sp-lab-1", action: "up" });
            assert.deepEqual(failed, {
              envId: "sp-lab-1",
              action: "up",
              ok: false,
              detail: "Convex did not become ready",
            });
            assert.deepEqual(
              (yield* notes.pending(THREAD, null)).map((note) => note.text),
              ["`sp-labs up sp-lab-1` failed: Convex did not become ready"],
            );

            yield* Ref.set(fake.up, { type: "ok" });
            assert.isTrue((yield* labs.action({ envId: "sp-lab-1", action: "up" })).ok);
            assert.deepEqual(yield* notes.pending(THREAD, null), []);

            // A WXT restart runs under the lease and reports like `up`.
            yield* Ref.set(fake.up, { type: "fail", error: "WXT did not rebuild" });
            const restart = yield* labs.action({ envId: "sp-lab-1", action: "restart-wxt" });
            assert.deepEqual(restart, {
              envId: "sp-lab-1",
              action: "restart-wxt",
              ok: false,
              detail: "WXT did not rebuild",
            });
            const call = yield* takeCall(fake, "restart-wxt");
            assert.deepEqual(call.args, ["restart-wxt", "sp-lab-1", "--lease", LEASE.id]);
            assert.deepEqual(
              (yield* notes.pending(THREAD, null)).map((note) => note.text),
              ["`sp-labs restart-wxt sp-lab-1` failed: WXT did not rebuild"],
            );
          }),
        );
      }),
  );

  it.effect("reports release blockers, and stops a running stack first when asked", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeCli;
      yield* fake.setLab("sp-lab-1", (lab) => ({
        ...lab,
        running: true,
        dirty: true,
        lease: LEASE,
      }));
      yield* withService(
        fake,
        Effect.gen(function* () {
          const labs = yield* LabsService.LabsService;
          const blocked = yield* labs.release({ labId: "sp-lab-1", stopFirst: false });
          assert.deepEqual(
            blocked.status === "blocked" ? blocked.blockers.map((blocker) => blocker.kind) : [],
            ["dirty_worktree", "stack_running"],
          );

          yield* fake.setLab("sp-lab-1", (lab) => ({ ...lab, dirty: false }));
          yield* Queue.clear(fake.calls);
          const released = yield* labs.release({ labId: "sp-lab-1", stopFirst: true });
          assert.deepEqual(released, { status: "released", labId: "sp-lab-1", handoff: null });
          const commands = (yield* Queue.clear(fake.calls))
            .map((call) => call.args)
            .filter((args) => args[0] !== "status");
          assert.deepEqual(commands, [
            ["down", "sp-lab-1", "--lease", "lease-1"],
            ["release", "sp-lab-1", "--lease", "lease-1"],
          ]);

          // A reservation taken while the stack stops is never released.
          yield* fake.setLab("sp-lab-1", (lab) => ({ ...lab, running: true, lease: LEASE }));
          yield* Ref.set(fake.leaseAfterDown, { ...LEASE, id: "lease-2", threadId: "other" });
          yield* Queue.clear(fake.calls);
          const raced = yield* labs.release({ labId: "sp-lab-1", stopFirst: true });
          assert.deepEqual(
            raced.status === "blocked" ? raced.blockers.map((blocker) => blocker.kind) : [],
            ["not_reserved"],
          );
          assert.isFalse(
            (yield* Queue.clear(fake.calls)).some((call) => call.args[0] === "release"),
          );
        }),
      );
    }),
  );
});

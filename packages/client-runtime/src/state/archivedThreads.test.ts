import { EnvironmentId, ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ArchivedShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import {
  createArchivedThreadSnapshotsAtomFamily,
  createRecentArchivedThreadsAtoms,
  makeArchivedThreadsEnvironmentKey,
  makeRecentArchivedThreadsKey,
  parseRecentArchivedThreadsKey,
  type RecentArchivedSnapshotEntry,
  selectRecentArchivedThreads,
} from "./archivedThreads.ts";
import { presentThreadShell } from "./models.ts";
import { EMPTY_SHELL_STATE } from "./shell.ts";
import { v2Project, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

describe("recent archive shelf", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const archived = (
    id: string,
    minute: number,
    extra: Partial<OrchestrationV2ThreadShell> = {},
  ) => ({
    ...v2ThreadShell,
    id: ThreadId.make(id),
    archivedAt: DateTime.makeUnsafe(Date.UTC(2026, 5, 20, 0, minute)),
    ...extra,
  });
  const entry = (
    environmentId: EnvironmentId,
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
    totalArchivedCount: number,
  ): RecentArchivedSnapshotEntry => ({
    environmentId,
    threads: threads.map((thread) => presentThreadShell(environmentId, thread)),
    totalArchivedCount,
  });

  it("merges environments newest first, clips, and keeps the open thread's row", () => {
    const snapshots = [
      entry(envA, [archived("a-new", 9), archived("a-old", 1)], 7),
      entry(envB, [archived("b-mid", 5)], 3),
    ];

    const clipped = selectRecentArchivedThreads(snapshots, 2);
    expect(clipped.threads.map((thread) => thread.id)).toEqual(["a-new", "b-mid"]);
    expect(clipped.totalCount).toBe(10);

    const withSelected = selectRecentArchivedThreads(
      snapshots,
      2,
      scopedThreadKey(scopeThreadRef(envA, ThreadId.make("a-old"))),
    );
    expect(withSelected.threads.map((thread) => thread.id)).toEqual(["a-new", "b-mid", "a-old"]);
  });

  it("keys targets in a stable order", () => {
    const projectA = ProjectId.make("project-a");
    const projectB = ProjectId.make("project-b");
    const key = makeRecentArchivedThreadsKey(
      [envB, envA],
      5,
      new Map([[envB, [projectB, projectA]]]),
    );

    expect(parseRecentArchivedThreadsKey(key)).toEqual({
      targets: [{ environmentId: envA }, { environmentId: envB, projectIds: [projectA, projectB] }],
      visibleCount: 5,
    });
  });

  it("never pages the full archive for a filtered shelf, and drops subagents and side chats from the fallback", () => {
    const fallbackReads: EnvironmentId[] = [];
    const hidingAtom = Atom.make(false);
    const runtime = Atom.runtime(
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        {} as EnvironmentRegistry.EnvironmentRegistry["Service"],
      ),
    );
    const atoms = createRecentArchivedThreadsAtoms(runtime, {
      labelPrefix: "test:recent-archive",
      shellStateValueAtom: () => Atom.make(EMPTY_SHELL_STATE),
      // Neither environment's server advertises the bounded query.
      serverConfigsAtom: Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(new Map()),
      hiddenThreadTagsAtom: () => Atom.make((get) => (get(hidingAtom) ? ["private"] : null)),
      hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
      liveThreadRefsAtom: Atom.make((): ReadonlyArray<ScopedThreadRef> => []),
      anyEnvironmentHidingAtom: hidingAtom,
      getFallbackAtom: (environmentId) =>
        Atom.make(() => {
          fallbackReads.push(environmentId);
          return AsyncResult.success<OrchestrationV2ArchivedShellSnapshot, never>({
            schemaVersion: 2,
            snapshotSequence: 1,
            projects: [],
            threads: [
              archived("root", 2, { tags: ["private"] }),
              archived("child", 3, {
                lineage: {
                  rootThreadId: ThreadId.make("root"),
                  parentThreadId: ThreadId.make("root"),
                  relationshipToParent: "subagent",
                },
              }),
              archived("side", 4, {
                lineage: {
                  rootThreadId: ThreadId.make("root"),
                  parentThreadId: ThreadId.make("root"),
                  relationshipToParent: "fork",
                  sideChat: true,
                },
              }),
            ],
          });
        }),
    });
    const registry = AtomRegistry.make();

    const state = registry.get(
      atoms.snapshotsAtom(
        makeRecentArchivedThreadsKey([envA, envB], 5, new Map([[envB, [ProjectId.make("p")]]])),
      ),
    );
    expect(fallbackReads).toEqual([envA]);
    expect(
      state.snapshots.map((snapshot) => [
        snapshot.environmentId,
        snapshot.threads.map((thread) => thread.id),
        snapshot.totalArchivedCount,
      ]),
    ).toEqual([
      [envA, ["root"], 1],
      [envB, [], 0],
    ]);

    registry.set(hidingAtom, true);
    const hidden = registry.get(
      atoms.snapshotsAtom(
        makeRecentArchivedThreadsKey([envA, envB], 5, new Map([[envB, [ProjectId.make("p")]]])),
      ),
    );
    expect(
      hidden.snapshots.map(({ threads, totalArchivedCount }) => [threads, totalArchivedCount]),
    ).toEqual([
      [[], 0],
      [[], 0],
    ]);

    registry.dispose();
  });
});

describe("archived delegated tasks follow their parent on another machine", () => {
  const parentEnvironmentId = EnvironmentId.make("env-parent");
  const taskEnvironmentId = EnvironmentId.make("env-task");
  const parentId = ThreadId.make("thread-parent");
  const page = (
    threads: OrchestrationV2ArchivedShellSnapshot["threads"],
  ): OrchestrationV2ArchivedShellSnapshot => ({
    schemaVersion: 1,
    snapshotSequence: 1,
    projects: [v2Project],
    threads,
  });
  const taskPage = page([
    {
      ...v2ThreadShell,
      id: ThreadId.make("thread-task"),
      delegatedFrom: { environmentId: parentEnvironmentId, threadId: parentId, title: "p" },
    },
  ]);
  const archivedTaggedParent = page([{ ...v2ThreadShell, id: parentId, tags: ["private"] }]);

  it.each([
    { name: "archived tagged parent", parentPage: archivedTaggedParent, live: false, tasks: 0 },
    { name: "live visible parent", parentPage: page([]), live: true, tasks: 1 },
    { name: "parent page not loaded yet", parentPage: null, live: false, tasks: 0 },
    { name: "archive scoped to the task's machine", parentPage: undefined, live: false, tasks: 0 },
    {
      name: "only a third machine hides tags",
      parentPage: page([]),
      live: false,
      tasks: 0,
      parentTags: null,
    },
  ])("$name", ({ parentPage, live, tasks, parentTags = ["private"] }) => {
    const snapshotsAtom = createArchivedThreadSnapshotsAtomFamily<Error>({
      getSnapshotAtom: (environmentId) =>
        Atom.make(
          environmentId === taskEnvironmentId
            ? AsyncResult.success(taskPage)
            : parentPage === null || parentPage === undefined
              ? AsyncResult.initial<OrchestrationV2ArchivedShellSnapshot, Error>(true)
              : AsyncResult.success(parentPage),
        ),
      hiddenThreadTagsAtom: (environmentId) =>
        Atom.make(environmentId === parentEnvironmentId ? parentTags : null),
      hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
      liveThreadRefsAtom: Atom.make((): ReadonlyArray<ScopedThreadRef> =>
        live ? [{ environmentId: parentEnvironmentId, threadId: parentId }] : [],
      ),
      // The parent's machine hides tags; a scoped archive learns that only from this flag.
      anyEnvironmentHidingAtom: Atom.make(true),
      labelPrefix: "test:archived-thread-snapshots",
    });
    const registry = AtomRegistry.make();
    const { snapshots } = registry.get(
      snapshotsAtom(
        makeArchivedThreadsEnvironmentKey(
          parentPage === undefined ? [taskEnvironmentId] : [parentEnvironmentId, taskEnvironmentId],
        ),
      ),
    );
    const taskSnapshot = snapshots.find((entry) => entry.environmentId === taskEnvironmentId);
    expect(taskSnapshot?.snapshot.threads.length).toBe(tasks);
    registry.dispose();
  });
});

it("drops a thread another client unarchived, keeping one with the same id on another machine", () => {
  const environmentId = EnvironmentId.make("env-a");
  const unarchivedId = ThreadId.make("thread-unarchived");
  const archivedId = ThreadId.make("thread-archived");
  const snapshotsAtom = createArchivedThreadSnapshotsAtomFamily<Error>({
    getSnapshotAtom: () =>
      Atom.make(
        AsyncResult.success<OrchestrationV2ArchivedShellSnapshot>({
          schemaVersion: 1,
          snapshotSequence: 1,
          projects: [v2Project],
          threads: [
            { ...v2ThreadShell, id: unarchivedId },
            { ...v2ThreadShell, id: archivedId },
          ],
        }),
      ),
    hiddenThreadTagsAtom: () => Atom.make(null),
    hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
    liveThreadRefsAtom: Atom.make((): ReadonlyArray<ScopedThreadRef> => [
      { environmentId, threadId: unarchivedId },
      { environmentId: EnvironmentId.make("env-b"), threadId: archivedId },
    ]),
    anyEnvironmentHidingAtom: Atom.make(false),
    labelPrefix: "test:archived-thread-snapshots",
  });
  const registry = AtomRegistry.make();
  const { snapshots } = registry.get(
    snapshotsAtom(makeArchivedThreadsEnvironmentKey([environmentId])),
  );
  expect(snapshots[0]?.snapshot.threads.map((thread) => thread.id)).toEqual([archivedId]);
  registry.dispose();
});

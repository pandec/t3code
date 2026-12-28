import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2ThreadShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { REMOVAL_MARK } from "../vcs/worktreeRemoval.ts";
import {
  ArchiveWorktreeRemoval,
  layer as archiveWorktreeRemovalLayer,
  WORKTREE_KEPT_DETAIL,
} from "./ArchiveWorktreeRemoval.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const threadId = ThreadId.make("archive-removal");
const projectId = ProjectId.make("archive-removal-project");

interface Fixture {
  repository: string;
  worktreePath: string | null;
  projects: Array<Pick<OrchestrationProjectShell, "id" | "workspaceRoot">>;
  otherThreads: Array<{
    id: ThreadId;
    projectId: ProjectId;
    worktreePath: string | null;
    worktreeSwitch?: { status: "pending"; targetPath: string };
    lineage?: { sideChat: true; parentThreadId: ThreadId };
    archived?: boolean;
    title?: string;
    status?: string;
  }>;
  /** False once a message or unarchive reopened the thread. */
  archived: boolean;
}
const fixture: Fixture = {
  repository: "",
  worktreePath: null,
  projects: [],
  otherThreads: [],
  archived: true,
};

// Thread and project reads come from the fixture; Git, the file system and the
// effect outbox table are real.
const TestLayer = archiveWorktreeRemovalLayer.pipe(
  Layer.provide(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadRecords: () =>
        Effect.sync(
          () =>
            ({
              thread: {
                id: threadId,
                projectId,
                worktreePath: fixture.worktreePath,
                archivedAt: fixture.archived ? "2026-01-01T00:00:00.000Z" : null,
                deletedAt: null,
                archiveRequest: {
                  status: "pending",
                  removeWorktree: true,
                  worktreePath: fixture.worktreePath,
                },
              },
            }) as never,
        ),
      // Like the projection, an archive-location snapshot lists its rows under archivedThreads.
      getShellSnapshot: (options) =>
        Effect.sync(() => {
          const archive = options?.location === "archive";
          const rows = fixture.otherThreads
            .filter((thread) => (thread.archived === true) === archive)
            .map((thread) => ({
              title: "Test thread",
              status: "idle",
              lineage: {},
              ...thread,
              deletedAt: null,
            }));
          return {
            threads: archive ? [] : rows,
            archivedThreads: archive ? rows : [],
          } as unknown as OrchestrationV2ThreadShellSnapshot;
        }),
    }),
  ),
  Layer.provide(
    Layer.mock(ProjectStore.ProjectStoreV2)({
      listShells: () => Effect.sync(() => fixture.projects as Array<OrchestrationProjectShell>),
      getShell: () =>
        Effect.sync(() =>
          Option.some({
            id: projectId,
            workspaceRoot: fixture.repository,
          } as OrchestrationProjectShell),
        ),
    }),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-archive-removal-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* driver.execute({
      operation: "ArchiveWorktreeRemoval.test.git",
      cwd,
      args,
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });

/** A repository with one commit and a linked worktree on `branch` (detached when null). */
const setup = (branch: string | null) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-archive-removal-" }),
    );
    const repository = path.join(root, "repo");
    const worktreePath = path.join(root, "worktree");
    yield* fs.makeDirectory(repository);
    yield* git(repository, ["init"]);
    yield* git(repository, ["config", "user.email", "test@test.com"]);
    yield* git(repository, ["config", "user.name", "Test"]);
    yield* fs.writeFileString(path.join(repository, "README.md"), "# test\n");
    yield* git(repository, ["add", "."]);
    yield* git(repository, ["commit", "-m", "initial"]);
    yield* git(
      repository,
      branch === null
        ? ["worktree", "add", "--detach", worktreePath]
        : ["worktree", "add", "-b", branch, worktreePath],
    );
    fixture.repository = repository;
    fixture.worktreePath = worktreePath;
    fixture.projects = [{ id: projectId, workspaceRoot: repository }];
    fixture.otherThreads = [];
    fixture.archived = true;
    yield* (yield* SqlClient.SqlClient)`DELETE FROM orchestration_v2_effect_outbox`;
    return { repository, worktreePath };
  });

/** An archive-queued stop of `stoppedThreadId`'s provider session, in `status`. */
const seedSessionStop = (status: "pending" | "failed", stoppedThreadId: ThreadId = threadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-01-01T00:00:00.000Z";
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox
        (effect_id, command_id, thread_id, effect_type, payload_json, status,
          available_at, created_at, updated_at)
      VALUES (${`effect:archive:detach:${stoppedThreadId}`}, 'archive', ${stoppedThreadId},
        'provider-session.detach', '{}', ${status}, ${now}, ${now}, ${now})
    `;
  });

it.layer(TestLayer)("archive worktree removal", (it) => {
  it.effect("reports Git's original diagnostic when a worktree is locked", () =>
    Effect.gen(function* () {
      const removal = yield* ArchiveWorktreeRemoval;
      const { repository, worktreePath } = yield* setup("feature/locked");
      yield* git(repository, ["worktree", "lock", "--reason", "archive test", worktreePath]);
      const reason = yield* removal.remove({ threadId, worktreePath });
      assert.include(reason!, WORKTREE_KEPT_DETAIL.gitRefused);
      assert.include(reason!, "archive test");
      assert.isTrue(yield* (yield* FileSystem.FileSystem).exists(worktreePath));
    }),
  );

  it.effect("removes a clean, unshared worktree and keeps its branch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const removal = yield* ArchiveWorktreeRemoval;
      const { repository, worktreePath } = yield* setup("feature/archive");
      assert.isNull(yield* removal.blocker(threadId));
      assert.isNull(yield* removal.remove({ threadId, worktreePath }));
      assert.isFalse(yield* fs.exists(worktreePath));
      assert.equal(
        yield* git(repository, ["branch", "--list", "feature/archive"]),
        "feature/archive",
      );
      // Already gone: nothing left to remove.
      assert.isNull(yield* removal.remove({ threadId, worktreePath }));
    }).pipe(Effect.scoped),
  );

  it.effect("recovers a stopped removal before checking for local changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const removal = yield* ArchiveWorktreeRemoval;
      const { worktreePath } = yield* setup("feature/interrupted");
      const adminDir = yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"]);
      const aside = `${worktreePath}.removing-abc123`;
      yield* fs.makeDirectory(aside);
      yield* fs.rename(path.join(worktreePath, "README.md"), path.join(aside, "README.md"));
      yield* fs.writeFileString(path.join(adminDir, REMOVAL_MARK), aside);
      assert.isNull(yield* removal.remove({ threadId, worktreePath }));
      assert.isFalse(yield* fs.exists(worktreePath));
      assert.isFalse(yield* fs.exists(aside));
    }).pipe(Effect.scoped),
  );

  it.effect("removes a linked worktree whose .git git-annex replaced with a symlink", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const removal = yield* ArchiveWorktreeRemoval;
      const { worktreePath } = yield* setup("feature/annexed");
      const adminDir = yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"]);
      yield* fs.remove(path.join(worktreePath, ".git"));
      yield* fs.symlink(adminDir, path.join(worktreePath, ".git"));
      assert.isNull(yield* removal.blocker(threadId));
      assert.isNull(yield* removal.remove({ threadId, worktreePath }));
      assert.isFalse(yield* fs.exists(worktreePath));
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a dirty worktree, though a running turn may still clean it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const removal = yield* ArchiveWorktreeRemoval;
      const { worktreePath } = yield* setup("feature/dirty");
      yield* fs.writeFileString(path.join(worktreePath, "notes.txt"), "draft\n");
      assert.isNull(yield* removal.blocker(threadId));
      assert.equal(yield* removal.remove({ threadId, worktreePath }), WORKTREE_KEPT_DETAIL.dirty);
      assert.isTrue(yield* fs.exists(worktreePath));
    }).pipe(Effect.scoped),
  );

  it.effect("refuses shared, project-owned, detached, and main checkouts", () =>
    Effect.gen(function* () {
      const removal = yield* ArchiveWorktreeRemoval;
      const { repository, worktreePath } = yield* setup("feature/shared");
      fixture.otherThreads = [
        {
          id: ThreadId.make("other-thread"),
          projectId,
          worktreePath,
          title: "Reviewer",
          status: "completed",
        },
        {
          id: ThreadId.make("running-thread"),
          projectId,
          worktreePath,
          title: "Worker",
          status: "running",
        },
      ];
      const shared = `${WORKTREE_KEPT_DETAIL.shared} 2 threads: other-thread ("Reviewer", completed); running-thread ("Worker", running).`;
      assert.equal(yield* removal.blocker(threadId), shared);
      assert.equal(yield* removal.remove({ threadId, worktreePath }), shared);

      // The archive takes the thread's side chats along; one still active at removal keeps it.
      fixture.otherThreads = [
        {
          id: ThreadId.make("side-chat"),
          projectId,
          worktreePath,
          lineage: { sideChat: true, parentThreadId: threadId },
        },
      ];
      assert.isNull(yield* removal.blocker(threadId));
      assert.equal(
        yield* removal.remove({ threadId, worktreePath }),
        `${WORKTREE_KEPT_DETAIL.shared} 1 thread: side-chat ("Test thread", idle).`,
      );

      fixture.otherThreads = Array.from({ length: 12 }, (_, index) => ({
        id: ThreadId.make(`blocker-${index}`),
        projectId,
        worktreePath,
        title: "x".repeat(5000),
        status: "running",
      }));
      const crowded = yield* removal.blocker(threadId);
      assert.isBelow(crowded!.length, 2000);
      assert.include(crowded!, "12 threads");
      assert.include(crowded!, "and 2 more");
      assert.notInclude(crowded!, "blocker-10");

      fixture.otherThreads = [];
      fixture.projects.push({ id: ProjectId.make("nested-project"), workspaceRoot: worktreePath });
      assert.equal(
        yield* removal.remove({ threadId, worktreePath }),
        WORKTREE_KEPT_DETAIL.projectCheckout,
      );

      fixture.worktreePath = repository;
      assert.equal(
        yield* removal.remove({ threadId, worktreePath: repository }),
        WORKTREE_KEPT_DETAIL.notWorktree,
      );

      const detached = yield* setup(null);
      assert.equal(
        yield* removal.remove({ threadId, worktreePath: detached.worktreePath }),
        WORKTREE_KEPT_DETAIL.detached,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("never removes a clean SP Labs worktree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const removal = yield* ArchiveWorktreeRemoval;
      const { repository, worktreePath } = yield* setup("feature/lab");
      // sp-labs excludes its marker, so the lab stays clean for Git.
      yield* fs.writeFileString(path.join(repository, ".git", "info", "exclude"), ".sp-lab.json\n");
      yield* fs.writeFileString(path.join(worktreePath, ".sp-lab.json"), "{}\n");
      assert.equal(yield* removal.blocker(threadId), WORKTREE_KEPT_DETAIL.labWorktree);
      assert.equal(
        yield* removal.remove({ threadId, worktreePath }),
        WORKTREE_KEPT_DETAIL.labWorktree,
      );
      assert.isTrue(yield* fs.exists(worktreePath));
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a worktree another thread is switching into, through an alias too", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const removal = yield* ArchiveWorktreeRemoval;
      const { repository, worktreePath } = yield* setup("feature/move-target");
      const alias = path.join(path.dirname(worktreePath), "alias");
      yield* fs.symlink(worktreePath, alias);
      fixture.otherThreads = [
        {
          id: ThreadId.make("moving-thread"),
          projectId,
          worktreePath: repository,
          worktreeSwitch: { status: "pending", targetPath: alias },
        },
      ];
      assert.equal(
        yield* removal.blocker(threadId),
        `${WORKTREE_KEPT_DETAIL.pendingMove} 1 thread: moving-thread ("Test thread", idle).`,
      );
      assert.equal(
        yield* removal.remove({ threadId, worktreePath }),
        `${WORKTREE_KEPT_DETAIL.pendingMove} 1 thread: moving-thread ("Test thread", idle).`,
      );
      assert.isTrue(yield* fs.exists(worktreePath));
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the worktree and its sessions once the thread is reopened", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const removal = yield* ArchiveWorktreeRemoval;
      const { worktreePath } = yield* setup("feature/reopened");
      fixture.archived = false;
      assert.equal(
        yield* removal.remove({ threadId, worktreePath }),
        WORKTREE_KEPT_DETAIL.reopened,
      );
      assert.isTrue(yield* fs.exists(worktreePath));
    }).pipe(Effect.scoped),
  );

  it.effect("waits for the archive's session stop before removing the worktree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const removal = yield* ArchiveWorktreeRemoval;
      const { worktreePath } = yield* setup("feature/stopping");
      yield* seedSessionStop("pending");

      const timingOut = yield* Effect.forkChild(removal.remove({ threadId, worktreePath }));
      yield* TestClock.adjust("31 seconds");
      assert.equal(yield* Fiber.join(timingOut), WORKTREE_KEPT_DETAIL.sessionStillStopping);
      assert.isTrue(yield* fs.exists(worktreePath));

      const removing = yield* Effect.forkChild(removal.remove({ threadId, worktreePath }));
      yield* TestClock.adjust("1 second");
      assert.isTrue(yield* fs.exists(worktreePath));
      yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;
      yield* TestClock.adjust("250 millis");
      assert.isNull(yield* Fiber.join(removing));
      assert.isFalse(yield* fs.exists(worktreePath));
    }).pipe(Effect.scoped),
  );

  it.effect("waits for another archived thread's session stop in the same worktree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const removal = yield* ArchiveWorktreeRemoval;
      const { worktreePath } = yield* setup("feature/shared-archived");
      const sharing = ThreadId.make("archived-sharing-thread");
      fixture.otherThreads = [{ id: sharing, projectId, worktreePath, archived: true }];
      yield* seedSessionStop("pending", sharing);

      const removing = yield* Effect.forkChild(removal.remove({ threadId, worktreePath }));
      yield* TestClock.adjust("31 seconds");
      assert.equal(yield* Fiber.join(removing), WORKTREE_KEPT_DETAIL.sessionStillStopping);
      assert.isTrue(yield* fs.exists(worktreePath));

      yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;
      assert.isNull(yield* removal.remove({ threadId, worktreePath }));
      assert.isFalse(yield* fs.exists(worktreePath));
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the worktree when the archive's session stop failed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const removal = yield* ArchiveWorktreeRemoval;
      const { worktreePath } = yield* setup("feature/stop-failed");
      yield* seedSessionStop("failed");
      assert.equal(
        yield* removal.remove({ threadId, worktreePath }),
        WORKTREE_KEPT_DETAIL.sessionStopFailed,
      );
      assert.isTrue(yield* fs.exists(worktreePath));
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the worktree when a side chat archived with it failed to stop", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const removal = yield* ArchiveWorktreeRemoval;
      const { worktreePath } = yield* setup("feature/side-chat-stop-failed");
      const sideChat = ThreadId.make("archived-side-chat");
      fixture.otherThreads = [
        {
          id: sideChat,
          projectId,
          worktreePath,
          archived: true,
          lineage: { sideChat: true, parentThreadId: threadId },
        },
      ];
      yield* seedSessionStop("failed", sideChat);
      assert.equal(
        yield* removal.remove({ threadId, worktreePath }),
        WORKTREE_KEPT_DETAIL.sessionStopFailed,
      );
      assert.isTrue(yield* fs.exists(worktreePath));
    }).pipe(Effect.scoped),
  );

  it.effect("needs a worktree to remove", () =>
    Effect.gen(function* () {
      const removal = yield* ArchiveWorktreeRemoval;
      yield* setup("feature/none");
      fixture.worktreePath = null;
      assert.equal(yield* removal.blocker(threadId), WORKTREE_KEPT_DETAIL.noWorktree);
    }).pipe(Effect.scoped),
  );
});

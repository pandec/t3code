import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import type { TerminalSummary } from "@t3tools/contracts/terminal";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "./config.ts";
import * as DeletedThreadWorktreeRemoval from "./DeletedThreadWorktreeRemoval.ts";
import * as GitManager from "./git/GitManager.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import { CodexProviderCapabilities } from "./orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import { ServerActivation } from "./serverActivation.ts";
import * as Settings from "./serverSettings.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { REMOVAL_MARK } from "./vcs/worktreeRemoval.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { reserveWorkspace, withWorkspaceLease } from "./workspace/workspaceLease.ts";

const projectId = ProjectId.make("project");
const at = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z");

/** Only the fields the guards read. */
const thread = (overrides: Partial<OrchestrationV2ThreadShell>) =>
  ({
    id: ThreadId.make("deleted"),
    projectId,
    providerInstanceId: ProviderInstanceId.make("codex"),
    branch: "feature",
    worktreePath: null,
    lineage: {
      rootThreadId: ThreadId.make("deleted"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  }) as OrchestrationV2ThreadShell;

const makeFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const repo = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "removal-repo-" }));
  const command = (cwd: string, args: string[]) =>
    git.execute({ operation: "removal-test", cwd, args });
  yield* command(repo, ["init", "-b", "main"]);
  yield* command(repo, ["config", "user.email", "removal@example.test"]);
  yield* command(repo, ["config", "user.name", "Removal test"]);
  yield* fs.writeFileString(`${repo}/tracked.txt`, "original\n");
  yield* fs.writeFileString(`${repo}/.gitignore`, ".env\n");
  yield* command(repo, ["add", "."]);
  yield* command(repo, ["commit", "-m", "initial"]);
  yield* fs.makeDirectory(config.worktreesDir, { recursive: true });
  const worktree = `${yield* fs.realPath(config.worktreesDir)}/feature`;
  yield* command(repo, ["worktree", "add", "-b", "feature", worktree]);

  const deleted = thread({ worktreePath: worktree, deletedAt: at });
  const state = {
    settings: DEFAULT_SERVER_SETTINGS as ServerSettings,
    deleted,
    queuedRuns: 0,
    threads: [] as OrchestrationV2ThreadShell[],
    projectRoots: [repo],
    terminals: [] as Array<Partial<TerminalSummary>>,
    settleScripts: [] as string[],
    sessionCwds: [] as string[],
    pendingEffects: [] as Array<{ status: string }>,
    taskFolders: {
      find: () => Effect.succeed(null),
      remove: () => Effect.die("no task folder"),
    } as Pick<TaskFolders.TaskFolders["Service"], "find" | "remove">,
  };
  const projects = Effect.sync(() =>
    state.projectRoots.map((workspaceRoot, index) => {
      const id = index === 0 ? projectId : ProjectId.make(`project-${index}`);
      return { id, projectId: id, workspaceRoot };
    }),
  );
  const dependencies = Layer.mergeAll(
    Layer.succeed(Settings.ServerSettingsService, {
      getSettings: Effect.sync(() => state.settings),
      subscribeChanges: Effect.succeed(Stream.empty),
    } as unknown as Settings.ServerSettingsService["Service"]),
    Layer.succeed(ProjectStore.ProjectStoreV2, {
      list: () => projects,
      listShells: () => projects,
    } as unknown as ProjectStore.ProjectStoreV2["Service"]),
    Layer.succeed(ProjectionStore.ProjectionStoreV2, {
      getThreadRecords: () =>
        Effect.sync(() => ({
          thread: state.deleted,
          runs: Array.from({ length: state.queuedRuns }, () => ({ status: "queued" })),
        })),
      getShellSnapshot: (input: { location: string }) =>
        Effect.sync(() => ({
          threads:
            input.location === "active"
              ? state.threads.filter((entry) => entry.archivedAt === null)
              : [],
          archivedThreads:
            input.location === "archive"
              ? state.threads.filter((entry) => entry.archivedAt !== null)
              : [],
        })),
    } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
    Layer.succeed(SqlClient.SqlClient, ((strings: TemplateStringsArray) =>
      Effect.sync(() => {
        const query = strings.join("");
        if (query.includes("projection_provider_sessions"))
          return state.sessionCwds.map((cwd) => ({
            payload_json: JSON.stringify({
              id: "session",
              driver: "codex",
              providerInstanceId: "codex",
              status: "ready",
              cwd,
              model: null,
              capabilities: CodexProviderCapabilities,
              createdAt: "2026-06-01T12:00:00.000Z",
              updatedAt: "2026-06-01T12:00:00.000Z",
              lastError: null,
            }),
          }));
        return query.includes("effect_outbox") ? state.pendingEffects : [];
      })) as unknown as SqlClient.SqlClient),
    Layer.succeed(TerminalManager.TerminalManager, {
      listMetadata: Effect.sync(() => state.terminals as TerminalSummary[]),
    } as unknown as TerminalManager.TerminalManager["Service"]),
    Layer.succeed(PendingSettleScripts.PendingSettleScripts, {
      has: (id: string) => state.settleScripts.includes(id),
    } as unknown as PendingSettleScripts.PendingSettleScripts["Service"]),
    Layer.succeed(TaskFolders.TaskFolders, {
      find: (target: string) => state.taskFolders.find(target),
      remove: (input: Parameters<TaskFolders.TaskFolders["Service"]["remove"]>[0]) =>
        state.taskFolders.remove(input),
    } as unknown as TaskFolders.TaskFolders["Service"]),
    Layer.succeed(GitManager.GitManager, {
      invalidateStatus: () => Effect.void,
    } as unknown as GitManager.GitManager["Service"]),
    Layer.succeed(
      GitWorkflowService.GitWorkflowService,
      {} as unknown as GitWorkflowService.GitWorkflowService["Service"],
    ),
    Layer.succeed(
      ThreadManagement.ThreadManagementService,
      {} as unknown as ThreadManagement.ThreadManagementService["Service"],
    ),
    Layer.succeed(
      ProviderSessionManager.ProviderSessionManagerV2,
      {} as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"],
    ),
    Layer.succeed(EventSink.EventSinkV2, {} as unknown as EventSink.EventSinkV2["Service"]),
    Layer.succeed(Orchestrator.OrchestratorV2, {
      streamReactorEvents: () => Stream.empty,
    } as unknown as Orchestrator.OrchestratorV2["Service"]),
    Layer.effect(ThreadCommandExecutor.ThreadCommandExecutor, ThreadCommandExecutor.make),
    IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
    // Never activated: automatic sweeps stay parked.
    Layer.succeed(ServerActivation, Effect.never),
  );
  const services = yield* Layer.build(
    DeletedThreadWorktreeRemoval.layer.pipe(
      Layer.provide(StorageCleanup.layer),
      Layer.provide(dependencies),
    ),
  );
  const service = Context.get(services, DeletedThreadWorktreeRemoval.DeletedThreadWorktreeRemoval);
  const input = {
    threadId: deleted.id,
    cwd: repo,
    path: worktree,
    projectCommands: "permitted" as const,
  };
  return {
    fs,
    repo,
    worktree,
    command,
    deleted,
    state,
    input,
    remove: service.remove(input),
    service,
  };
});

type Fixture = Effect.Success<typeof makeFixture>;

const TestLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(
    Layer.unwrap(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: "deleted-worktree-" });
        return ServerConfig.layerTest(process.cwd(), `${yield* fs.realPath(parent)}/.t3`);
      }),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const other = (fixture: Fixture, overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
  thread({ id: ThreadId.make("other"), worktreePath: fixture.repo, ...overrides });

it.effect("removes a clean confirmed worktree and nothing else", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const wrongPath = yield* Effect.flip(
      fixture.service.remove({ ...fixture.input, path: fixture.repo }),
    );
    assert.include(wrongPath.reason, "confirmed worktree");
    yield* fixture.remove;
    assert.isFalse(yield* fixture.fs.exists(fixture.worktree));
    assert.isTrue(yield* fixture.fs.exists(`${fixture.repo}/tracked.txt`));
    const { stdout } = yield* fixture.command(fixture.repo, ["branch", "--list", "feature"]);
    assert.include(stdout, "feature");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("restores local files only after confirming the branch on retry", () =>
  Effect.gen(function* () {
    const { state, deleted, remove, command, worktree, fs } = yield* makeFixture;
    const { stdout } = yield* command(worktree, ["rev-parse", "--absolute-git-dir"]);
    const aside = `${worktree}.removing-abc123`;
    yield* fs.makeDirectory(aside);
    yield* fs.rename(`${worktree}/tracked.txt`, `${aside}/tracked.txt`);
    yield* fs.writeFileString(`${aside}/.env`, "SECRET=1");
    yield* fs.writeFileString(`${stdout.trim()}/${REMOVAL_MARK}`, aside);

    state.deleted = { ...deleted, branch: "other" };
    assert.include((yield* Effect.flip(remove)).reason, "Repository or branch changed");
    assert.isTrue(yield* fs.exists(`${aside}/tracked.txt`));
    state.deleted = deleted;
    assert.include((yield* Effect.flip(remove)).reason, ".env");
    assert.strictEqual(yield* fs.readFileString(`${worktree}/.env`), "SECRET=1");
    assert.isTrue(yield* fs.exists(`${worktree}/tracked.txt`));
    assert.isFalse(yield* fs.exists(aside));
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("keeps local files the project's cleanup setting protects", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const { fs, worktree, state } = fixture;
    yield* fs.writeFileString(`${worktree}/.env`, "SECRET=1");
    assert.include((yield* Effect.flip(fixture.remove)).reason, ".env");
    yield* fs.writeFileString(`${worktree}/notes.txt`, "notes");
    assert.include((yield* Effect.flip(fixture.remove)).reason, "uncommitted changes");
    assert.strictEqual(yield* fs.readFileString(`${worktree}/.env`), "SECRET=1");
    state.settings = {
      ...state.settings,
      storageCleanup: { ...state.settings.storageCleanup, worktreeKeepWhen: "tracked-changes" },
    };
    yield* fixture.remove;
    assert.isFalse(yield* fs.exists(worktree));
  }).pipe(Effect.provide(TestLayer)),
);

const guards: ReadonlyArray<
  readonly [
    name: string,
    reason: string,
    block: (fixture: Fixture) => Effect.Effect<unknown, never, Path.Path | Scope.Scope>,
  ]
> = [
  [
    "a restored thread",
    "confirmed worktree",
    ({ state, deleted }) => Effect.sync(() => (state.deleted = { ...deleted, deletedAt: null })),
  ],
  [
    "a queue held by Stop",
    "pending work",
    ({ state }) => Effect.sync(() => (state.queuedRuns = 1)),
  ],
  [
    "another thread in a subdirectory",
    "in use",
    (fixture) =>
      Effect.sync(
        () =>
          (fixture.state.threads = [
            other(fixture, { worktreePath: `${fixture.worktree}/packages` }),
          ]),
      ),
  ],
  [
    "an archived thread that reaches it through an alias",
    "in use",
    (fixture) =>
      Effect.gen(function* () {
        const alias = `${yield* fixture.fs.makeTempDirectory()}/alias`;
        yield* fixture.fs.symlink(fixture.worktree, alias);
        fixture.state.threads = [other(fixture, { worktreePath: alias, archivedAt: at })];
      }).pipe(Effect.orDie),
  ],
  [
    "another thread that waits to switch into it",
    "in use",
    (fixture) =>
      Effect.sync(
        () =>
          (fixture.state.threads = [
            other(fixture, {
              worktreeSwitch: { status: "pending", targetPath: fixture.worktree },
            } as never),
          ]),
      ),
  ],
  [
    "its own pending archive",
    "pending archive",
    ({ state, deleted, worktree }) =>
      Effect.sync(
        () =>
          (state.deleted = {
            ...deleted,
            archiveRequest: {
              requestId: CommandId.make("archive"),
              runId: null,
              worktreePath: worktree,
              removeWorktree: true,
              requestedAt: "2026-06-10T11:00:00.000Z",
              status: "pending",
            },
          }),
      ),
  ],
  [
    "a live session",
    "in use",
    ({ state, worktree }) => Effect.sync(() => (state.sessionCwds = [worktree])),
  ],
  [
    "an open terminal",
    "Open terminal",
    ({ state, worktree }) =>
      Effect.sync(
        () => (state.terminals = [{ status: "running", cwd: worktree, worktreePath: null }]),
      ),
  ],
  [
    "a queued settle script",
    "Settle script",
    ({ state, deleted }) => Effect.sync(() => (state.settleScripts = [deleted.id])),
  ],
  [
    "stops that still run",
    "deletion is still pending",
    ({ state }) => Effect.sync(() => (state.pendingEffects = [{ status: "running" }])),
  ],
  [
    "a project checkout inside it",
    "project checkout",
    ({ state, repo, worktree }) =>
      Effect.sync(() => (state.projectRoots = [repo, `${worktree}/nested`])),
  ],
  [
    "the SP Labs marker",
    "SP Labs",
    ({ fs, worktree }) => fs.writeFileString(`${worktree}/.sp-lab.json`, "{}").pipe(Effect.orDie),
  ],
  [
    "a paused cherry-pick",
    "Repository or branch changed",
    ({ command, fs, worktree }) =>
      command(worktree, ["rev-parse", "--absolute-git-dir"]).pipe(
        Effect.flatMap(({ stdout }) =>
          fs.writeFileString(`${stdout.trim()}/CHERRY_PICK_HEAD`, "0".repeat(40)),
        ),
        Effect.orDie,
      ),
  ],
  [
    "another operation in the workspace",
    "Worktree is busy",
    ({ worktree }) => reserveWorkspace(worktree, "claim"),
  ],
];

it.effect.each(guards)("keeps the worktree because of %s", ([, reason, block]) =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    yield* block(fixture);
    assert.include((yield* Effect.flip(fixture.remove)).reason, reason);
    assert.isTrue(yield* fixture.fs.exists(`${fixture.worktree}/tracked.txt`));
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("deletes only inside this instance's managed worktree folders", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const { state, fs, repo, command } = fixture;
    const elsewhere = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "removal-elsewhere-" }),
    );
    const worktree = `${elsewhere}/real`;
    yield* command(repo, ["worktree", "add", "-b", "real", worktree]);
    state.deleted = { ...fixture.deleted, branch: "real", worktreePath: worktree };
    const remove = fixture.service.remove({ ...fixture.input, path: worktree });
    assert.include((yield* Effect.flip(remove)).reason, "Outside the managed worktree folder");
    state.settings = { ...state.settings, worktreesDirectory: elsewhere };
    // A git worktree's dev home holds a copy of real settings, so they do not count there.
    const config = yield* ServerConfig.ServerConfig;
    const gitFile = `${config.baseDir.slice(0, -"/.t3".length)}/.git`;
    yield* fs.writeFileString(gitFile, `gitdir: ${repo}/.git/worktrees/dev\n`);
    assert.include((yield* Effect.flip(remove)).reason, "Outside the managed worktree folder");
    assert.isTrue(yield* fs.exists(`${worktree}/tracked.txt`));
    yield* fs.remove(gitFile);
    yield* remove;
    assert.isFalse(yield* fs.exists(worktree));
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("reports kept checkouts and finishes task folder removal after disconnect", () =>
  Effect.gen(function* () {
    const fixture = yield* makeFixture;
    const { state, worktree, repo, fs } = fixture;
    const { stdout } = yield* fixture.command(worktree, ["rev-parse", "--absolute-git-dir"]);
    const sequencer = `${stdout.trim()}/sequencer`;
    const started = yield* Deferred.make<void>();
    const proceed = yield* Deferred.make<void>();
    const commands: unknown[] = [];
    let kept: ReadonlyArray<{ readonly path: string; readonly reason: string }> = [
      { path: worktree, reason: "has uncommitted changes (1 file)" },
    ];
    state.taskFolders = {
      find: () =>
        Effect.succeed({
          root: worktree,
          projectId,
          projectRoot: repo,
          anchor: repo,
          projectPath: worktree,
          projectIsWorktree: true,
          repositories: [],
        }),
      remove: (input) =>
        Effect.gen(function* () {
          assert.isFalse(input.force);
          commands.push(input.projectCommands);
          assert.isNull(yield* input.guard!);
          for (const phase of ["teardown", "remove"] as const) {
            const checkout = { worktreePath: worktree, repositoryPath: repo };
            const inspected = yield* input.inspect!(checkout, phase);
            assert.isNull(inspected.keep);
            // Written after the inspection, as while another checkout is measured.
            yield* fs.writeFileString(`${worktree}/.env`, "SECRET=1");
            assert.include(yield* inspected.recheck!, ".env");
            yield* fs.remove(`${worktree}/.env`);
            yield* fs.makeDirectory(sequencer);
            assert.strictEqual(yield* inspected.recheck!, "repository or branch changed");
            yield* fs.remove(sequencer, { recursive: true });
            assert.isNull(yield* inspected.recheck!);
          }
          if (kept.length === 0) {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(proceed);
            yield* fs.remove(worktree, { recursive: true });
          }
          return { removed: [], kept };
        }).pipe(Effect.orDie),
    };
    assert.include((yield* Effect.flip(fixture.remove)).reason, "uncommitted changes");
    // The recorded folder replaced by a link to this one: not the deleted thread's to remove.
    const alias = `${worktree}-alias`;
    yield* fs.symlink(worktree, alias);
    state.deleted = { ...state.deleted, worktreePath: alias };
    assert.include(
      (yield* Effect.flip(fixture.service.remove({ ...fixture.input, path: alias }))).reason,
      "symbolic link",
    );
    state.deleted = { ...state.deleted, worktreePath: worktree };
    kept = [];
    // A link below full access started this thread, so the project's commands stay off.
    state.deleted = { ...state.deleted, linkOrigin: { sessionId: "link", label: "Link" } };
    const request = yield* fixture.remove.pipe(Effect.forkScoped);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(request);
    assert.isFalse(yield* reserveWorkspace(worktree, "claim"));
    yield* Deferred.succeed(proceed, undefined);
    yield* withWorkspaceLease(worktree, Effect.void);
    assert.deepEqual(commands, ["permitted", "request-not-permitted"]);
    assert.isFalse(yield* fs.exists(worktree));
  }).pipe(Effect.provide(TestLayer)),
);

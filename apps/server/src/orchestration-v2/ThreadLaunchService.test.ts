import { assert, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CommandId, MessageId, ProjectId, ThreadId, EventId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { GitCommandError } from "@t3tools/contracts/git";
import { LabsError } from "@t3tools/contracts/labs";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { TerminalSummary } from "@t3tools/contracts/terminal";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as LabsService from "../labs/LabsService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { ARCHIVE_CANCEL_DETAIL } from "./DeferredArchive.ts";
import { WORKTREE_SWITCH_DETAIL } from "./DeferredWorktreeSwitch.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import type * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

interface LaunchFixtureOptions {
  readonly prepareLab?: LabsService.LabsService["Service"]["prepareAgentThread"];
  readonly startLab?: LabsService.LabsService["Service"]["startThread"];
  readonly liveTerminals?: ReadonlyArray<TerminalSummary>;
  readonly git?: Partial<GitWorkflow.GitWorkflowService["Service"]>;
  readonly workspaceRoot: string;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  } as const;

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const createCalls: Array<string> = [];
  const removeCalls: Array<string> = [];
  const layerLabs = Layer.effect(
    LabsService.LabsService,
    Effect.map(LabsService.LabsService, (service) =>
      LabsService.LabsService.of({
        ...service,
        prepareAgentThread:
          options.prepareLab ??
          (() =>
            Effect.succeed({
              labId: "sp-lab-1",
              worktreePath: "/labs/sp-lab-1",
              branch: "feature/lab",
              leaseId: "lease-1",
            })),
        startThread: options.startLab ?? (() => Effect.void),
        abandonThread: () => Effect.void,
      }),
    ),
  );
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-launch-test-",
    name: "thread-launch",
    baseDir: options.workspaceRoot,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
    ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
  });
  const overrides = Layer.mergeAll(
    layerLabs,
    Layer.effect(
      GitWorkflow.GitWorkflowService,
      Effect.map(GitWorkflow.GitWorkflowService, (service) =>
        GitWorkflow.GitWorkflowService.of({
          ...service,
          ...options.git,
          createWorktree: (input, config) => {
            createCalls.push(input.cwd);
            return (options.git?.createWorktree ?? service.createWorktree)(input, config);
          },
          removeWorktree: (input) => {
            removeCalls.push(input.path);
            return (options.git?.removeWorktree ?? service.removeWorktree)(input);
          },
        }),
      ),
    ),
    Layer.effect(
      TerminalManager.TerminalManager,
      Effect.map(TerminalManager.TerminalManager, (service) =>
        TerminalManager.TerminalManager.of({
          ...service,
          subscribeMetadata: (listener) =>
            listener({ type: "snapshot", terminals: options.liveTerminals ?? [] }).pipe(
              Effect.as(() => {}),
            ),
        }),
      ),
    ),
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (service) =>
        ProjectService.ProjectService.of({
          ...service,
          getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
          getByWorkspaceRoot: () => Effect.succeedSome(project),
        }),
      ),
    ),
    Layer.succeed(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
        runForThread: (input) => {
          setupCalls.push(input);
          return options.runSetup?.(input) ?? Effect.succeed({ status: "no-script" as const });
        },
      }),
    ),
    Layer.effect(
      TextGeneration.TextGeneration,
      Effect.map(TextGeneration.TextGeneration, (service) =>
        TextGeneration.TextGeneration.of({
          ...service,
          generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
          generateBranchName:
            options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
        }),
      ),
    ),
    options.taskFolders ??
      layerTaskFoldersWithGit({
        workspaceRoot: options.workspaceRoot,
        trackedFolders: [],
        thread: null,
      }).pipe(Layer.orDie),
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (service) =>
        ManagedProjectFolders.ManagedProjectFolders.of({
          ...service,
          scratchRoot: Effect.succeedNone,
          settledScratchRoot: Effect.succeedNone,
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
          namedProjectsRoot: "/projects",
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(base));
  const layerLaunch = Layer.fresh(ThreadLaunch.layer).pipe(Layer.provideMerge(overrides));
  return {
    setupCalls,
    createCalls,
    removeCalls,
    layer: Layer.merge(layerLaunch, EffectOutbox.layer.pipe(Layer.provide(overrides))),
  };
};

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

function launchInput(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const reviewPullRequest = {
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url: "https://github.com/acme/app/pull/42",
        };
        const request = {
          reviewPullRequest,
          ...launchInput({
            command: "command:launch:concurrent",
            message: "Race me",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        };
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        const winner = results.find(Exit.isSuccess);
        assert.isDefined(winner);
        const threadId = winner!.value.threadId;
        for (const result of results) {
          if (Exit.isSuccess(result)) {
            assert.equal(result.value.threadId, threadId);
            continue;
          }
          const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
          assert.equal(error._tag, "ThreadLaunchError");
          const retried = yield* launches.launch(request);
          assert.equal(retried.threadId, threadId);
        }

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.pullRequests, [
          {
            ...reviewPullRequest,
            source: "agent",
            reviewTarget: true,
            linkedAt: DateTime.formatIso(projection.thread.createdAt),
            snapshot: null,
            stack: null,
          },
        ]);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettled(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a client without a base can launch in a plain folder but must choose a branch in a Git repository",
  () =>
    withGitRepo("launch-check-project-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plain = (yield* Path.Path).join(tmp, "plain");
        yield* fs.makeDirectory(plain);
        const request = { projectId, workspaceStrategy: { type: "worktree" } } as const;
        const resolve = Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy(request),
        );
        assert.deepEqual(
          yield* resolve.pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: plain }).layer)),
          { type: "root" },
        );
        const error = yield* resolve.pipe(
          Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer),
          Effect.flip,
        );
        assert.instanceOf(error, ThreadLaunch.ThreadLaunchBaseRefRequiredError);
        const selected = yield* Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              plainProjectBaseRef: "release",
              repositories: [{ path: repo }],
            },
          }),
        ).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: tmp }).layer));
        assert.deepEqual(selected, {
          type: "worktree",
          baseRef: "release",
          repositories: [{ path: repo }],
        });
      }),
    ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
      );
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run.outputSchema, outputSchema);
      assert.isUndefined(next.run.output);

      const unusable = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInput({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettled(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId,
              title: "Asker",
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInput({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal((yield* preparationSettled(below.threadId)).runs[0]?.status, "failed");
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInput({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettled(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal(yield* readRan, "create\n");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal((yield* preparationSettled(limited.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal((yield* preparationSettled(full.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "cancels tracked worktree setup before provider work is released and cleans up the worktree",
  () =>
    withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: () =>
            Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInput({
            command: "command:launch:cancel-setup",
            thread: "thread:cancel-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(setupEntered);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
          assert.isTrue(yield* tracker.cancel(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.runs[0]?.status, "failed");
          assert.isNull(projection.thread.worktreePath);
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
          );
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live.each([
  // The agent already works in the worktree, so its packages must still finish installing.
  {
    name: "leaves a background setup script running",
    holdsAgent: false,
    expected: { phase: "done", script: "done", keepsWorktree: true },
  },
  {
    name: "cancels a setup script the agent waits for",
    holdsAgent: true,
    expected: { phase: "cancelled", script: "skipped", keepsWorktree: false },
  },
])("Stop $name", ({ holdsAgent, expected }) =>
  withGitRepo("launch-stop-setup-", ({ repo }) =>
    Effect.gen(function* () {
      const scriptStarted = yield* Deferred.make<void>();
      const scriptExited = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started" as const,
            scriptId: "install",
            scriptName: "Install",
            scriptCommand: "npm install",
            terminalId: "setup-install",
            cwd: worktreePath,
            async: !holdsAgent,
            completion: Deferred.succeed(scriptStarted, undefined).pipe(
              Effect.andThen(Deferred.await(scriptExited)),
              Effect.as({ exitCode: 0, durationMs: 0 }),
            ),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId, projection } = yield* launches.launch(
          launchInput({
            command: "command:launch:stop-setup",
            thread: "thread:stop-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* Deferred.await(scriptStarted);
        if (!holdsAgent) {
          assert.equal((yield* preparationSettled(threadId)).runs[0]?.status, "starting");
        }
        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:stop-setup"),
          threadId,
          runId: projection.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              (event.payload.status === "interrupted" || event.payload.status === "cancelled"),
          ),
          Stream.runHead,
        );
        if (!holdsAgent) yield* Deferred.succeed(scriptExited, undefined);
        const setup = yield* tracker.stream({ threadId }).pipe(
          Stream.filter((snapshot) => snapshot !== null && snapshot.phase !== "running"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        yield* tracker.awaitWorkspaceRelease(threadId);
        const { thread } = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(
          {
            phase: setup!.phase,
            script: setup!.stages.find((stage) => stage.id === "setup-script")!.status,
            keepsWorktree: thread.worktreePath !== null,
          },
          expected,
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

const launchInExistingTaskFolder = <E>(
  prefix: string,
  run: (folder: {
    readonly projectPath: string;
    readonly api: string;
    readonly branch: string;
    readonly current: (cwd: string) => Effect.Effect<string>;
  }) => Effect.Effect<
    void,
    E,
    ThreadLaunch.ThreadLaunchService | ThreadManagement.ThreadManagementService
  >,
) =>
  withGitRepo(prefix, ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({ operation: "launch-test", cwd: repo, args: ["clone", repo, "api"] });
      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const folders = yield* TaskFolders.TaskFolders;
        const branch = "t3/aaaa1111";
        const plan = yield* folders.plan({ projectId });
        assert(plan !== null);
        const { taskFolder } = yield* folders.create({
          plan,
          branch,
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        const current = (cwd: string) =>
          git.execute({ operation: "launch-test", cwd, args: ["branch", "--show-current"] }).pipe(
            Effect.map(({ stdout }) => stdout.trim()),
            Effect.orDie,
          );
        yield* run({
          projectPath: taskFolder.projectPath,
          api: taskFolder.repositories[0]!.worktreePath,
          branch,
          current,
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

it.live("an existing task folder moves every checkout and its threads to the new branch", () =>
  launchInExistingTaskFolder("launch-existing-folder-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const siblingId = ThreadId.make("thread:api-sibling");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("sibling:create"),
        threadId: siblingId,
        projectId,
        title: "API",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch,
        worktreePath: api,
        createdBy: "user",
        creationSource: "web",
      });
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-folder",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: projectPath, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(projectPath), "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(
        (yield* threads.getThreadProjection(siblingId)).thread.branch,
        "generated-branch",
      );
    }),
  ),
);

it.live("a thread on one checkout of a task folder renames only that checkout", () =>
  launchInExistingTaskFolder("launch-existing-nested-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-nested",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: api, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(yield* current(projectPath), branch);
    }),
  ),
);

it.live("a chosen thread or task title names the branch without asking a model", () =>
  withGitRepo("launch-title-branch-", ({ repo }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const workspace = { type: "worktree", baseRef: "main" } as const;
      const launch = Effect.fnUntraced(function* (name: string, title: string) {
        const launched = yield* launches.launch({
          ...launchInput({
            command: `command:launch:${name}`,
            thread: `thread:${name}`,
            message: "Fix the login redirect",
            workspace,
          }),
          title,
          titleRenamed: true,
        });
        return yield* preparationSettled(launched.threadId);
      });
      const parent = yield* launch("first", "Expired sessions");
      assert.equal(parent.thread.branch, "t3/expired-sessions");
      assert.equal(
        (yield* launch("second", "Expired sessions")).thread.branch,
        "t3/expired-sessions-1",
      );
      // The start of the prompt was not chosen, so the model still names it.
      assert.equal((yield* launch("prompt", "Fix the login")).thread.branch, "generated-branch");

      const delegate = Effect.fnUntraced(function* (name: string, title?: string) {
        const run = parent.runs[0]!;
        const commandId = CommandId.make(`command:delegate:${name}`);
        const { storedEvents } = yield* threads.dispatch({
          type: "delegated_task.request",
          commandId,
          parentThreadId: parent.thread.id,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId!,
          task: "Check how long a session lasts",
          ...(title === undefined ? {} : { title }),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: workspace,
          createdBy: "agent",
          creationSource: "mcp",
        });
        const child = storedEvents.flatMap(({ event }) =>
          event.type === "run.created" ? [event.payload] : [],
        )[0]!;
        yield* launches.prepareRun({ commandId, threadId: child.threadId, runId: child.id });
        return (yield* preparationSettled(child.threadId)).thread.branch;
      });
      assert.equal(yield* delegate("titled", "Session length"), "t3/session-length");
      assert.equal(yield* delegate("untitled"), "generated-branch-1");
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);

it.live("a custom generated branch name that is taken gets a free suffix", () =>
  withGitRepo("launch-custom-taken-", ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({
        operation: "launch-test",
        cwd: repo,
        args: ["branch", "generated-branch"],
      });
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        serverSettings: { branchNamingMode: "custom" },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:custom-taken",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        const settled = yield* preparationSettled(launched.threadId);
        assert.equal(settled.runs[0]?.status, "starting");
        assert.equal(settled.thread.branch, "generated-branch-1");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["remote", "add", "origin", repo]);
      yield* command(["update-ref", "refs/remotes/origin/feature/base", "HEAD"]);
      yield* command(["update-ref", "refs/remotes/upstream/other", "HEAD"]);
      yield* command(["update-ref", "refs/mirror/origin/mirrored", "HEAD"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
        assert.deepEqual(yield* check("feature", "feature/base"), [
          "feature",
          "ThreadLaunchBranchConflictError",
        ]);
        for (const baseRef of ["other", "mirrored", "feature/*"]) {
          assert.deepEqual(yield* check("feature/taken", baseRef), [
            "feature/taken",
            "ThreadLaunchBaseRefError",
          ]);
        }
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

const withLaunchProject = <A, E>(run: (workspaceRoot: string) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launch-project-" });
    return yield* run(workspaceRoot);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("creates the launched thread in the requested custom group", () =>
  withLaunchProject((workspaceRoot) => {
    const fixture = makeLaunchFixture({
      workspaceRoot,
      serverSettings: { threadGroupsEnabled: false },
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch({
        ...launchInput({
          command: "command:launch:grouped",
          thread: "thread:launch:grouped",
          message: "Start in a group",
        }),
        customGroupId: "research",
      });
      const shell = yield* threads.getThreadShell(launched.threadId);
      assert.equal(shell?.customGroupId, "research");
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.effect("does not run the project setup script in an sp-labs lab worktree", () =>
  withLaunchProject((workspaceRoot) => {
    const fixture = makeLaunchFixture({ workspaceRoot });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const lab = `${workspaceRoot}/lab`;
      yield* fs.makeDirectory(lab);
      yield* fs.writeFileString(`${lab}/.sp-lab.json`, "{}");
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:sp-lab",
          thread: "thread:launch:sp-lab",
          message: "Fix it in the lab",
          workspace: { type: "existing_worktree", worktreePath: lab, branch: "feature/lab" },
        }),
      );
      assert.equal((yield* preparationSettled(launched.threadId)).runs[0]?.status, "starting");
      assert.isEmpty(fixture.setupCalls);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("notifies the launcher when fetching the worktree base fails", () =>
  withGitRepo("launch-fetch-", ({ repo }) => {
    const detail = "Git could not authenticate with the remote.";
    const fixture = makeLaunchFixture({
      workspaceRoot: repo,
      git: {
        resolveWorktreeBaseRemote: () =>
          Effect.succeed({ remoteName: "origin", branchName: "main" }),
        fetchWorktreeBaseCommit: () =>
          Effect.fail(
            new GitCommandError({
              operation: "GitVcsDriver.fetchRemote",
              command: "git",
              cwd: repo,
              detail,
              exitCode: 128,
            }),
          ),
      },
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const sender = yield* launches.launch(
        launchInput({ command: "command:launch:sender", thread: "thread:launch:sender" }),
      );
      const failing = launchInput({
        command: "command:launch:fetch-failure",
        thread: "thread:launch:fetch-failure",
        message: "Start from origin",
        workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
      });
      const launched = yield* launches.launch({
        ...failing,
        initialMessage: { ...failing.initialMessage!, senderThreadId: sender.threadId },
      });
      const notice = yield* threads.streamStoredEventsFrom({ threadId: sender.threadId }).pipe(
        Stream.filterMap((stored) =>
          stored.event.type === "message.updated" && stored.event.payload.notification !== undefined
            ? Result.succeed(stored.event.payload)
            : Result.failVoid,
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.equal(notice.notification?.outcome, "failed");
      assert.include(notice.text, launched.threadId);
      assert.include(notice.text, detail);
      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.equal(projection.messages[0]?.text, "Start from origin");
      assert.equal(projection.runs[0]?.status, "failed");
      assert.equal(projection.thread.worktreePath, null);
      assert.equal(
        projection.turnItems.find((item) => item.type === "command_execution")?.status,
        "failed",
      );
      assert.include(
        projection.turnItems.find((item) => item.type === "error")?.failure.message ?? "",
        detail,
      );
      assert.isEmpty(fixture.createCalls);
      assert.isEmpty(fixture.setupCalls);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a retry is new work for a pending archive or worktree switch", () =>
  withGitRepo("launch-retry-", ({ repo }) => {
    let fetchFailures = 1;
    const fixture = makeLaunchFixture({
      workspaceRoot: repo,
      git: {
        resolveWorktreeBaseRemote: () =>
          Effect.succeed({ remoteName: "origin", branchName: "main" }),
        fetchWorktreeBaseCommit: () =>
          fetchFailures-- > 0
            ? Effect.fail(
                new GitCommandError({
                  operation: "GitVcsDriver.fetchRemote",
                  command: "git",
                  cwd: repo,
                  detail: "Git could not update a local reference.",
                  exitCode: 1,
                }),
              )
            : Effect.succeed(null),
      },
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const eventSink = yield* EventSink.EventSinkV2;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:retry-deferred",
          thread: "thread:launch:retry-deferred",
          message: "Retry me",
          workspace: { type: "worktree", baseRef: "main", startFromOrigin: true },
        }),
      );
      const failed = yield* preparationSettled(launched.threadId);
      assert.equal(failed.runs[0]?.status, "failed");
      // Requests recorded after the failed run, which the deciders count as already run.
      const now = yield* DateTime.now;
      const requestedAt = DateTime.formatIso(now);
      yield* eventSink.commitCommand({
        commandId: CommandId.make("command:launch:retry-deferred:requests"),
        threadId: launched.threadId,
        commandType: "thread.metadata.update",
        acceptedAt: now,
        events: [
          {
            id: EventId.make("event:launch:retry-deferred:requests"),
            type: "thread.metadata-updated",
            threadId: launched.threadId,
            occurredAt: now,
            payload: {
              ...failed.thread,
              archiveRequest: {
                requestId: CommandId.make("archive"),
                runId: null,
                worktreePath: failed.thread.worktreePath,
                requestedAt,
                latestRunOrdinal: 1,
                status: "pending",
              },
              worktreeSwitch: {
                requestId: CommandId.make("switch"),
                runId: failed.runs[0]!.id,
                sourceWorktreePath: failed.thread.worktreePath,
                sourceBranch: failed.thread.branch,
                targetPath: "/elsewhere",
                requestedAt,
                latestRunOrdinal: 1,
                status: "pending",
              },
            },
          },
        ],
        effects: [],
      });

      yield* launches.retryPreparation({
        commandId: CommandId.make("command:launch:retry-deferred:1"),
        threadId: launched.threadId,
        runId: failed.runs[0]!.id,
      });
      const { thread } = yield* threads.getThreadProjection(launched.threadId);
      assert.deepInclude(thread.archiveRequest, {
        status: "cancelled",
        detail: ARCHIVE_CANCEL_DETAIL.newWork,
      });
      assert.deepInclude(thread.worktreeSwitch, {
        status: "cancelled",
        detail: WORKTREE_SWITCH_DETAIL.newWork,
      });
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("keeps an unrecorded worktree while another terminal runs in it", () =>
  withGitRepo("launch-partial-", ({ tmp, repo }) => {
    const partial = `${tmp}/partial`;
    const fixture = makeLaunchFixture({
      workspaceRoot: repo,
      git: {
        createWorktree: (_input, config) =>
          (config?.progress?.onWorktreeClaimed?.(partial) ?? Effect.void).pipe(
            Effect.andThen(
              Effect.fail(
                new GitCommandError({
                  operation: "GitVcsDriver.createWorktree",
                  command: "git",
                  cwd: repo,
                  detail: "Checkout failed.",
                }),
              ),
            ),
          ),
        removeWorktree: () => Effect.void,
      },
      liveTerminals: [
        {
          threadId: "another-thread",
          terminalId: "shell",
          cwd: `${partial}/src`,
          worktreePath: null,
          status: "running",
          pid: 4242,
          exitCode: null,
          exitSignal: null,
          hasRunningSubprocess: false,
          label: "zsh",
          updatedAt: "2026-10-06T00:00:00.000Z",
        },
      ],
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:partial-worktree-terminal",
          thread: "thread:launch:partial-worktree-terminal",
          message: "Partial checkout with a terminal",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      assert.equal((yield* preparationSettled(launched.threadId)).runs[0]?.status, "failed");
      assert.deepEqual(fixture.createCalls, [repo]);
      assert.isEmpty(fixture.removeCalls);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live.each([{ adopted: false }, { adopted: true }])(
  "launches into a task folder and cancels its setup (adopted by another thread: $adopted)",
  ({ adopted }) => {
    const state: TaskFoldersTestState = {
      workspaceRoot: "/unset",
      trackedFolders: [],
      thread: null,
    };
    const layerGit = GitVcsDriver.layer.pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-launch-folders-" })),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
      Layer.provide(layerGit),
      Layer.orDie,
    );
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const run = (cwd: string, ...args: ReadonlyArray<string>) =>
        git
          .execute({ operation: "launch-test", cwd, args })
          .pipe(Effect.map((result) => result.stdout.trim()));
      // A project folder that is not a repository, holding two that are.
      const shop = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-folders-" }),
      );
      const repositories = [path.join(shop, "api"), path.join(shop, "web")];
      for (const folder of repositories) {
        yield* fileSystem.makeDirectory(folder);
        yield* run(folder, "init", "-b", "main");
        yield* run(folder, "config", "user.email", "launch@example.test");
        yield* run(folder, "config", "user.name", "Launch");
        yield* fileSystem.writeFileString(path.join(folder, "README.md"), "start\n");
        yield* run(folder, "add", ".");
        yield* run(folder, "commit", "-m", "initial");
      }
      state.workspaceRoot = shop;
      state.trackedFolders = repositories.map((folder) => ({
        path: folder,
        name: path.basename(folder),
      }));
      const entered = yield* Deferred.make<void>();
      const harness = makeLaunchFixture({
        workspaceRoot: shop,
        taskFolders: layerTaskFolders,
        runSetup: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const taskFolders = yield* TaskFolders.TaskFolders;
        const launched = yield* launches.launch(
          launchInput({
            command: "launch:task-folder",
            thread: "thread:task-folder",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main", branch: "feature/launch" },
          }),
        );
        yield* Deferred.await(entered);

        const { thread } = yield* threads.getThreadProjection(launched.threadId);
        const taskFolder = yield* taskFolders.find(thread.worktreePath!);
        assert.equal(thread.worktreePath, taskFolder?.projectPath);
        assert.equal(thread.branch, "feature/launch");
        assert.sameMembers(
          taskFolder!.repositories.map((repository) => repository.repositoryPath),
          repositories,
        );
        for (const repository of taskFolder!.repositories) {
          assert.equal(
            yield* run(repository.worktreePath, "symbolic-ref", "--short", "HEAD"),
            "feature/launch",
          );
        }
        const stages = (yield* tracker.get(launched.threadId))!.stages;
        assert.deepEqual(
          stages.map((stage) => [stage.id, stage.status]),
          [
            ["fetch", "skipped"],
            ["checkout", "done"],
            ["submodules", "skipped"],
            ["setup-script", "running"],
            ["agent", "pending"],
          ],
        );
        assert.match(stages[1]?.detail ?? "", /\(2 of 2\)$/);

        if (adopted) {
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make("command:launch:task-folder-adopter"),
            threadId: ThreadId.make("thread:task-folder-adopter"),
            projectId,
            title: "Adopter",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feature/launch",
            worktreePath: taskFolder!.repositories[0]!.worktreePath,
            createdBy: "user",
            creationSource: "web",
          });
        }

        assert.isTrue(yield* tracker.cancel(launched.threadId));

        if (adopted) {
          assert.isNotNull(yield* taskFolders.find(taskFolder!.root));
          for (const repository of taskFolder!.repositories)
            assert.isTrue(yield* fileSystem.exists(repository.worktreePath));
          return;
        }
        assert.isNull((yield* threads.getThreadProjection(launched.threadId)).thread.worktreePath);
        assert.isNull(yield* taskFolders.find(taskFolder!.root));
        assert.isFalse(yield* fileSystem.exists(taskFolder!.root));
        for (const folder of repositories) {
          assert.equal(yield* run(folder, "branch", "--list", "feature/launch"), "");
          assert.notInclude(
            yield* run(folder, "worktree", "list", "--porcelain"),
            taskFolder!.root,
          );
        }
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(layerGit), Effect.scoped);
  },
);

it.effect("preserves dictated input and attachment claims after a lost launch result", () =>
  withLaunchProject((workspaceRoot) => {
    const fixture = makeLaunchFixture({ workspaceRoot });
    return Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const pendingId = createPendingAttachmentId();
      assert.isNotNull(pendingId);
      const attachment: ChatAttachment = {
        type: "image",
        id: ChatAttachmentId.make(pendingId),
        name: "image.png",
        mimeType: "image/png",
        sizeBytes: 4,
      };
      const pendingPath = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });
      assert.isNotNull(pendingPath);
      yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fs.writeFile(pendingPath, new Uint8Array([1, 2, 3, 4]));
      const input = {
        ...launchInput({ command: "intake-launch" }),
        threadId: ThreadId.make("intake-thread"),
        initialMessage: {
          messageId: MessageId.make("intake-first"),
          text: "First [file](t3-context://v1/file/intake-file)",
          inputOrigin: "voice-transcription" as const,
          context: {
            version: 1 as const,
            records: [
              {
                version: 1 as const,
                contextId: ComposerContextId.make("intake-file"),
                kind: "file" as const,
                label: attachment.name,
                attachmentId: attachment.id,
                name: attachment.name,
                mimeType: attachment.mimeType,
                sizeBytes: attachment.sizeBytes,
              },
            ],
          },
          attachments: [attachment],
        },
      };
      const failed = yield* ThreadMessageIntake.launchThread(input).pipe(
        Effect.provideService(ThreadLaunch.ThreadLaunchService, {
          ...launches,
          launch: (request) =>
            launches.launch(request).pipe(
              Effect.andThen(
                new ThreadLaunch.ThreadLaunchError({
                  operation: "create-thread",
                  commandId: request.commandId,
                  projectId,
                  cause: "lost result after acceptance",
                }),
              ),
            ),
        }),
        Effect.flip,
      );
      assert.equal(failed._tag, "ThreadLaunchError");
      const accepted = yield* threads.getThreadProjection(input.threadId);
      const stored = accepted.messages.find(
        (message) => message.id === input.initialMessage.messageId,
      );
      assert.isDefined(stored);
      assert.notEqual(stored.attachments[0]?.id, attachment.id);
      const record = stored.context?.records[0];
      assert.isDefined(record);
      assert.equal((record as { attachmentId: string }).attachmentId, stored.attachments[0]?.id);
      const userItem = accepted.turnItems.find(
        (item) => item.type === "user_message" && item.messageId === stored.id,
      );
      assert.ok(userItem?.type === "user_message");
      assert.deepEqual(userItem.context, stored.context);
      assert.equal(stored.inputOrigin, "voice-transcription");
      assert.equal(userItem.inputOrigin, "voice-transcription");
      const storedPath = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment: stored.attachments[0]!,
      });
      assert.isNotNull(storedPath);
      assert.deepEqual(yield* fs.readFile(storedPath), new Uint8Array([1, 2, 3, 4]));
      assert.deepEqual(yield* fs.readFile(pendingPath), new Uint8Array([1, 2, 3, 4]));

      const replayed = yield* ThreadMessageIntake.launchThread(input);
      assert.equal(replayed.projection.messages[0]?.id, stored.id);
      assert.deepEqual(replayed.projection.messages[0]?.attachments, stored.attachments);
      const claimedFiles = Effect.map(fs.readDirectory(config.attachmentsDir), (files) =>
        files.filter((name) => !name.startsWith("pending-")),
      );
      assert.equal((yield* claimedFiles).length, 1);
    }).pipe(Effect.provide(DocumentText.layer.pipe(Layer.provideMerge(fixture.layer))));
  }),
);

it.effect("renames only the launching thread in a reused lab", () =>
  withLaunchProject((workspaceRoot) => {
    const worktreePath = "/labs/sp-lab-1";
    const branch = "t3/deadbeef";
    const fixture = makeLaunchFixture({
      workspaceRoot,
      prepareLab: () =>
        Effect.succeed({ labId: "sp-lab-1", worktreePath, branch, leaseId: "lease-2" }),
      git: { renameBranch: ({ newBranch }) => Effect.succeed({ branch: newBranch }) },
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const previous = ThreadId.make("thread:previous-lab");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:previous-lab"),
        threadId: previous,
        projectId,
        title: "Previous reservation",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch,
        worktreePath,
        createdBy: "user",
        creationSource: "web",
      });
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:lab-rename",
          thread: "thread:lab-rename",
          message: "Fix the lab",
          workspace: { type: "lab", kind: "full", purpose: "Fix the lab" },
        }),
      );
      const started = yield* preparationSettled(launched.threadId);
      assert.equal(started.runs[0]?.status, "starting");
      assert.equal(started.thread.branch, "generated-branch");
      assert.equal((yield* threads.getThreadProjection(previous)).thread.branch, branch);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.effect("keeps a lab run preparing until readiness succeeds", () =>
  withLaunchProject((workspaceRoot) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      const harness = makeLaunchFixture({
        workspaceRoot,
        startLab: () =>
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(ready))),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const input = launchInput({
          command: "launch:lab-ready",
          thread: "thread:lab-ready",
          message: "Fix the lab",
          workspace: { type: "lab", kind: "lite", purpose: "Fix the lab" },
        });
        const launched = yield* launches.launch(input);
        yield* Deferred.await(entered);
        const waiting = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(waiting.runs[0]?.status, "preparing");
        assert.equal(waiting.runs[0]?.workspacePreparation?.type, "lab");
        assert.equal(waiting.thread.worktreePath, "/labs/sp-lab-1");
        const setup = yield* tracker.get(launched.threadId);
        assert.equal(setup?.stages.find((stage) => stage.id === "lab-startup")?.status, "running");
        assert.isEmpty(yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)));
        yield* Deferred.succeed(ready, undefined);
        yield* tracker.stream({ threadId: launched.threadId }).pipe(
          Stream.filter((snapshot) => snapshot?.phase === "done"),
          Stream.runHead,
        );
        const started = yield* threads.getThreadProjection(launched.threadId);
        assert.equal(started.runs[0]?.status, "starting");
        assert.isUndefined(started.runs[0]?.workspacePreparation);
        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("lab:stop-after-ready"),
          threadId: launched.threadId,
          runId: started.runs[0]!.id,
        });
        yield* threads.sendToThread({
          projectId,
          commandId: CommandId.make("lab:send-after-stop"),
          threadId: launched.threadId,
          messageId: MessageId.make("lab:send-after-stop"),
          text: "Continue in the ready lab",
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: "web",
        });
        assert.equal(
          (yield* threads.getThreadProjection(launched.threadId)).runs.at(-1)?.status,
          "starting",
        );
        assert.equal(harness.setupCalls.length, 0);
        assert.equal(harness.createCalls.length, 0);
        assert.isNotEmpty(
          yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  ),
);

it.effect.each(["failed", "cancelled", "interrupted"] as const)(
  "holds lab follow-ups after $0 startup and retries in its lab",
  (ending) =>
    withLaunchProject((workspaceRoot) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        const fail = yield* Ref.make(true);
        const startLab = () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(proceed);
            if (yield* Ref.get(fail))
              return yield* new LabsError({
                reason: "cli_failed",
                detail: "Lab did not become ready",
              });
          });
        const harness = makeLaunchFixture({ workspaceRoot, startLab });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const input = launchInput({
            command: `launch:lab-${ending}`,
            thread: `thread:lab-${ending}`,
            message: "Fix the lab",
            workspace: { type: "lab", kind: "full", purpose: "Fix" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(entered);
          yield* threads.sendToThread({
            projectId,
            commandId: CommandId.make(`lab:follow-up:${ending}`),
            threadId: launched.threadId,
            messageId: MessageId.make(`lab:follow-up:${ending}`),
            text: "Also check login",
            attachments: [],
            mode: "queue",
            createdBy: "user",
            creationSource: "web",
          });
          if (ending === "cancelled") assert.isTrue(yield* tracker.cancel(launched.threadId));
          else {
            if (ending === "interrupted") {
              yield* threads.dispatch({
                type: "run.interrupt",
                commandId: CommandId.make("lab:stop-during-preparation"),
                threadId: launched.threadId,
                runId: launched.projection.runs[0]!.id,
                holdQueue: true,
              });
            } else yield* Deferred.succeed(proceed, undefined);
            yield* tracker.stream({ threadId: launched.threadId }).pipe(
              Stream.filter(
                (snapshot) =>
                  snapshot?.phase === (ending === "interrupted" ? "cancelled" : "failed"),
              ),
              Stream.runHead,
            );
            yield* threads
              .streamStoredEventsFrom({
                threadId: launched.threadId,
                afterSequence: 0,
                eventType: "run.updated",
              })
              .pipe(
                Stream.filter(
                  (stored) =>
                    stored.event.type === "run.updated" && stored.event.payload.status === "failed",
                ),
                Stream.runHead,
              );
          }
          yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" && stored.event.payload.queueHeld === true,
            ),
            Stream.runHead,
          );
          const stopped = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(stopped.runs[0]?.status, "failed");
          assert.equal(stopped.runs[1]?.status, "queued");
          assert.isTrue(stopped.runs[1]?.queueHeld);
          assert.equal(harness.removeCalls.length, 0);
          yield* threads.sendToThread({
            projectId,
            commandId: CommandId.make(`lab:auto-after-failure:${ending}`),
            threadId: launched.threadId,
            messageId: MessageId.make(`lab:auto-after-failure:${ending}`),
            text: "Sent normally after startup failed",
            attachments: [],
            mode: "auto",
            createdBy: "user",
            creationSource: "web",
          });
          const late = (yield* threads.getThreadProjection(launched.threadId)).runs.at(-1)!;
          assert.equal(late.status, "queued");
          assert.isTrue(late.queueHeld);
          for (const action of ["queue.resume", "queued-run.start"] as const) {
            const request = {
              commandId: CommandId.make(`lab:explicit-queue:${ending}:${action}`),
              threadId: launched.threadId,
            };
            const command =
              action === "queue.resume"
                ? { ...request, type: action }
                : { ...request, type: action, runId: late.id };
            assert.isTrue(Exit.isFailure(yield* threads.dispatch(command).pipe(Effect.exit)));
          }
          yield* Ref.set(fail, false);
          yield* Deferred.succeed(proceed, undefined);
          yield* launches.retryPreparation({
            commandId: CommandId.make(`lab:retry:${ending}`),
            threadId: launched.threadId,
            runId: stopped.runs[0]!.id,
          });
          yield* tracker.stream({ threadId: launched.threadId }).pipe(
            Stream.filter((snapshot) => snapshot?.phase === "done"),
            Stream.runHead,
          );
          const retried = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(retried.runs[0]?.status, "starting");
          assert.equal(retried.thread.worktreePath, "/labs/sp-lab-1");
        }).pipe(Effect.provide(harness.layer));
      }),
    ),
);

it.live(
  "a worktree child of a thread at the root of a plain folder with more than 8 repositories gets a checkout",
  () =>
    withGitRepo("launch-child-many-repos-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: 9 }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: repositories.map((repository) => ({
            path: repository,
            name: path.basename(repository),
          })),
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-many-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            // delegate_task has no way to name repositories, so a parent at the project root
            // must still get a worktree child that holds some of them.
            const exit = yield* Effect.exit(
              launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
            assert.isTrue(Exit.isSuccess(exit), String(exit));
            assert.deepStrictEqual(
              Exit.isSuccess(exit) ? exit.value?.map((repository) => repository.path) : null,
              repositories,
            );
            // A layout command chooses its own checkouts from an empty selection.
            yield* fs.writeFileString(
              path.join(umbrella, "t3.json"),
              JSON.stringify({ worktreeLayout: { create: "true" } }),
            );
            assert.isUndefined(
              yield* launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.effect("publishes an idle lab thread only after its lab is ready", () =>
  withLaunchProject((workspaceRoot) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      const harness = makeLaunchFixture({
        workspaceRoot,
        startLab: () =>
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(ready))),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const input = launchInput({
          command: "lab:idle",
          thread: "thread:lab-idle",
          workspace: { type: "lab", kind: "full", purpose: "Idle lab" },
        });
        const preparing = yield* launches.launch(input).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        assert.isNull(yield* threads.getThreadShell(input.threadId!));
        yield* Deferred.succeed(ready, undefined);
        const launched = yield* Fiber.join(preparing);
        assert.equal(launched.projection.thread.worktreePath, "/labs/sp-lab-1");
        assert.isEmpty(launched.projection.runs);
      }).pipe(Effect.provide(harness.layer));
    }),
  ),
);

it.effect("rejects an idle lab launch for an existing thread before reserving a lab", () =>
  withLaunchProject((workspaceRoot) => {
    const harness = makeLaunchFixture({
      workspaceRoot,
      prepareLab: () =>
        Effect.fail(
          new LabsError({
            reason: "cli_failed",
            detail: "Must reject the duplicate before reservation",
          }),
        ),
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const input = launchInput({
        command: "lab:existing-root",
        thread: "thread:lab-existing-root",
      });
      yield* launches.launch(input);
      const error = yield* launches
        .launch({
          ...input,
          commandId: CommandId.make("lab:duplicate-idle"),
          workspaceStrategy: { type: "lab", kind: "full", purpose: "Idle" },
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ThreadLaunchError");
      if (error._tag === "ThreadLaunchError") assert.equal(error.operation, "create-thread");
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.live(
  "a worktree child of a root thread with more than 8 discovered repositories skips a broken one",
  () =>
    withGitRepo("launch-child-broken-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const count = 9;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: count }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        // Make one auto-discovered nested repository unable to create a worktree.
        yield* fs.writeFileString(path.join(repositories.at(-1)!, ".git", "worktrees"), "");
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-broken-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const taskFolders = yield* TaskFolders.TaskFolders;
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, taskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const childRepositories = yield* launches.childWorktreeRepositories({
              projectId,
              parentWorktreePath: null,
            });
            const launched = yield* launches.launch({
              ...launchInput({
                command: "launch:child-broken",
                thread: "thread:child-broken",
                message: "Start",
                workspace: {
                  type: "worktree",
                  baseRef: "HEAD",
                  // As delegate_task passes them for a parent at the project root.
                  ...(childRepositories === undefined
                    ? {}
                    : { repositories: childRepositories, discoveredOptional: true }),
                },
              }),
              createdBy: "agent",
              creationSource: "mcp",
            });
            const settled = yield* preparationSettled(launched.threadId);
            assert.equal(settled.runs[0]?.status, "starting");
            const worktreePath = settled.thread.worktreePath;
            assert(worktreePath !== null);
            const createdFolder = yield* taskFolders.find(worktreePath);
            assert.lengthOf(createdFolder?.repositories ?? [], count - 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

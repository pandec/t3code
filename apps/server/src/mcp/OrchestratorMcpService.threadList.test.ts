import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

// Fork: t3_thread_list by worktree path.
const projectA = ProjectId.make("project:list-a");
const projectB = ProjectId.make("project:list-b");
const projectC = ProjectId.make("project:list-c");

const shell = (
  id: string,
  projectId: ProjectId,
  worktreePath: string | null,
  updatedAt: string,
): OrchestrationV2ThreadShell =>
  ({
    id: ThreadId.make(id),
    projectId,
    title: id,
    createdBy: "user",
    creationSource: "web",
    status: "idle",
    activityRunStatus: null,
    latestRunId: null,
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    linkedPullRequest: null,
    settledOverride: null,
    settledAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null },
    visibleItemCount: 0,
    worktreePath,
    snoozedUntil: null,
    snoozedAt: null,
    snoozedUntilRunId: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    archivedAt: null,
    createdAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
    updatedAt: DateTime.makeUnsafe(updatedAt),
  }) as unknown as OrchestrationV2ThreadShell;

const threads = [
  shell("thread:a-root", projectA, null, "2026-10-01T01:00:00Z"),
  shell("thread:a-tree", projectA, "/work/trees/feature", "2026-10-01T02:00:00Z"),
  shell("thread:b-tree", projectB, "/work/trees/feature/", "2026-10-01T03:00:00Z"),
  shell("thread:b-other", projectB, "/work/trees/feature-2", "2026-10-01T04:00:00Z"),
  shell("thread:c-awake", projectC, null, "2026-10-01T05:00:00Z"),
  {
    ...shell("thread:c-until-done", projectC, null, "2026-10-01T06:00:00Z"),
    status: "running",
    latestRunId: "run:c",
    snoozedAt: DateTime.makeUnsafe("2026-10-01T06:00:00Z"),
    snoozedUntilRunId: "run:c",
  } as unknown as OrchestrationV2ThreadShell,
];
const inProject = (projectId: ProjectId | undefined) =>
  projectId === undefined ? threads : threads.filter((thread) => thread.projectId === projectId);

const layer = OrchestratorMcpService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-thread-list-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
      NodeServices.layer,
      ThreadManagementService.layer.pipe(
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            // Like the projection store, a project-scoped read returns only that project.
            listActiveThreads: (projectId) => Effect.succeed(inProject(projectId)),
            listActiveThreadPage: ({ projectId, cursor, limit }) => {
              const sorted = inProject(projectId ?? undefined).toReversed();
              return Effect.succeed({
                total: sorted.length,
                threads: sorted.slice(cursor, cursor + limit),
              });
            },
            readShellSnapshot: (options) =>
              Effect.succeed(
                Effect.succeed({
                  schemaVersion: 1,
                  snapshotSequence: 1,
                  threads:
                    options?.threadIds === undefined
                      ? inProject(options?.projectId)
                      : threads.filter((thread) => options.threadIds?.includes(thread.id)),
                  archivedThreads: [],
                }),
              ),
          }),
        ),
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(CommandReceiptStore.layer),
      ),
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed([]),
      }),
      // `listThreads` validates an explicit projectId before listing.
      Layer.mock(ProjectService.ProjectService)({
        getById: (projectId) => Effect.succeedSome({ id: projectId } as never),
      }),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(RemoteDelegation.RemoteDelegation)({}),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      ServerSettings.layerTest(),
    ),
  ),
  Layer.provide(SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer))),
  Layer.provide(NodeCrypto.layer),
);

// A client signed in from outside a thread, so no calling thread is loaded.
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:list"),
  requestNamespace: "client:list",
  thread: undefined,
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

it.effect("lists the threads bound to a worktree and reports each one's checkout", () =>
  Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;

    const one = yield* service.listThreads(scope, { projectId: projectA });
    expect(one.threads.map((thread) => [thread.threadId, thread.worktreePath])).toEqual([
      ["thread:a-tree", "/work/trees/feature"],
      ["thread:a-root", null],
    ]);

    // Trailing slashes are ignored on both sides; a prefix is not a match.
    // The filter runs before pagination.
    const bound = yield* service.listThreads(scope, {
      allProjects: true,
      worktreePath: "/work/trees/feature/",
      limit: 1,
    });
    expect(bound.total).toBe(2);
    expect(bound.threads.map((thread) => thread.threadId)).toEqual(["thread:b-tree"]);
    expect(bound.nextCursor).toBe(1);
    const inProject = yield* service.listThreads(scope, {
      projectId: projectA,
      worktreePath: "/work/trees/feature",
    });
    expect(inProject.total).toBe(1);
    expect(inProject.threads.map((thread) => thread.threadId)).toEqual(["thread:a-tree"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("lists until-done snoozes, which have no wake time, as snoozed", () =>
  Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const snoozed = yield* service.listThreads(scope, { projectId: projectC, snoozed: true });
    expect(snoozed.threads.map((thread) => [thread.threadId, thread.snoozed])).toEqual([
      ["thread:c-until-done", true],
    ]);
    const agentRow = OrchestratorMcpService.threadListRowFor(
      {
        thread: {
          threadId: ThreadId.make("thread:c-awake"),
          providerSessionId: "session:list",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      },
      projectC,
      snoozed.threads[0]!,
    );
    expect(agentRow).toMatchObject({ snoozed: true, snoozedUntil: null });
    const awake = yield* service.listThreads(scope, { projectId: projectC, snoozed: false });
    expect(awake.threads.map((thread) => thread.threadId)).toEqual(["thread:c-awake"]);
  }).pipe(Effect.provide(layer)),
);

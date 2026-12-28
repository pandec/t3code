import { expect, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";

import * as DocumentText from "../../provider/DocumentText.ts";
import * as ServerConfig from "../../config.ts";
import * as DeviceService from "../../device/DeviceService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as PullRequestSyncReactor from "../../orchestration-v2/PullRequestSyncReactor.ts";
import * as IssueService from "../../issue/IssueService.ts";
import * as ThreadIssueService from "../../orchestration-v2/ThreadIssueService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as PullRequestReviewGuideService from "../../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import * as EnvironmentTheme from "../../environmentTheme.ts";
import * as HomeWidgets from "../../homeWidgets.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as LabsService from "../../labs/LabsService.ts";
import * as VcsStatusBroadcaster from "../../vcs/VcsStatusBroadcaster.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ThreadArchiveScheduler from "../../orchestration-v2/ThreadArchiveScheduler.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as ThreadWorktreeSwitchScheduler from "../../orchestration-v2/ThreadWorktreeSwitchScheduler.ts";
import * as PreviewManager from "../../preview/Manager.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as AgentVoiceReply from "../../voice/AgentVoiceReply.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as LaunchNotices from "../LaunchNotices.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpSignIn from "../../mcpApps/McpSignIn.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import type { McpCapability } from "../McpInvocationContext.ts";
import * as McpSessionRegistry from "../McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../PreviewAutomationBroker.ts";
import * as PreviewBrowser from "../../preview/PreviewBrowser.ts";
import * as FeedbackStore from "../../feedback/FeedbackStore.ts";
import * as MilestoneHub from "../../milestones/MilestoneHub.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as Workflows from "../../workflows/Workflows.ts";
import * as HostResources from "../../resourceTelemetry/HostResources.ts";
import * as HandoffImport from "../../peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../../peer/handoff/ThreadHandoff.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";

const StubServicesLive = Layer.mergeAll(
  McpProviderSessions.layer,
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(GitManager.GitManager)({}),
  // The per-request forge lookup reads the thread shell.
  Layer.mock(ProjectionStore.ProjectionStoreV2)({ getThreadShell: () => Effect.succeed(null) }),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(AssetSigner.AssetSigner)({}),
  // voice_reply acts as the calling thread, so the caller needs a live run.
  Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (id) =>
      Effect.succeed({
        ...McpToolAccessTestkit.liveThreadShell(id),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      }),
  }),
  Layer.mock(ProviderRegistry.ProviderRegistry)({}),
  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
  Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
  ServerSettings.layerTest({}),
  Layer.mock(LabsService.LabsService)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(GitVcsDriver.GitVcsDriver)({}),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(LaunchNotices.LaunchNotices)({}),
  SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer)),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  Layer.mock(ThreadArchiveScheduler.ThreadArchiveScheduler)({}),
  Layer.mock(PeerForwarding.PeerForwarding)({}),
  Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
  Layer.mock(PeerLinks.PeerLinks)({}),
  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
  Layer.mock(ThreadWorktreeSwitchScheduler.ThreadWorktreeSwitchScheduler)({}),
  Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService.PullRequestService)({ pollsChecks: () => false }),
  Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
  Layer.mock(EnvironmentTheme.EnvironmentThemeService)({}),
  FeatureFlags.layerTest({ homeWidgets: true }),
  Layer.mock(HomeWidgets.HomeWidgetService)({}),
  Layer.mock(IssueService.IssueService)({}),
  Layer.mock(ThreadIssueService.ThreadIssueService)({}),
  Layer.mock(FeedbackStore.FeedbackStore)({}),
  MilestoneHub.layer,
  Layer.mock(TaskFolders.TaskFolders)({}),
  Layer.mock(Workflows.Workflows)({}),
  Layer.mock(HostResources.HostResources)({}),
  Layer.mock(HandoffImport.HandoffImport)({}),
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
  Layer.mock(ThreadImportService.ThreadImportService)({}),
  Layer.mock(McpSignIn.McpSignIn)({}),
  Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
  ThreadViewers.layer,
);

const threadId = ThreadId.make("thread-fork-islands-mcp");

/** Speaks JSON-RPC to the island the credential's endpoint names. */
const mcpSession = (
  registry: McpSessionRegistry.McpSessionRegistry["Service"],
  capabilities: ReadonlySet<McpCapability>,
) =>
  Effect.gen(function* () {
    const credential = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      capabilities,
    });
    const path = new URL(credential.config.endpoint).pathname;
    const httpClient = yield* HttpClient.HttpClient;
    const headers = {
      accept: "application/json, text/event-stream",
      authorization: credential.config.authorizationHeader,
    };
    const init = yield* httpClient.post(path, {
      headers,
      body: HttpBody.text(
        `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"fork-islands","version":"1.0.0"}}}`,
        "application/json",
      ),
    });
    const sessionId = init.headers["mcp-session-id"];
    const call = (id: number, method: string, params: unknown) =>
      httpClient
        .post(path, {
          headers: {
            ...headers,
            "mcp-protocol-version": "2025-06-18",
            ...(sessionId ? { "mcp-session-id": sessionId } : {}),
          },
          body: HttpBody.text(
            JSON.stringify({ jsonrpc: "2.0", id, method, params }),
            "application/json",
          ),
        })
        .pipe(Effect.flatMap((response) => response.text));
    return { path, call };
  });

const toolNames = (body: string): ReadonlyArray<string> => {
  const payload = JSON.parse(body.match(/\{.*\}/s)![0]) as {
    readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> };
  };
  return payload.result.tools.map((tool) => tool.name);
};

// Fork: every island lists the common fork tools; only voice islands list voice_reply.
it.effect("fork tools are listed on the islands their capabilities name", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const staged = yield* Ref.make<ReadonlyArray<string>>([]);
      const voiceStub = Layer.mock(AgentVoiceReply.AgentVoiceReply)({
        stage: (input) =>
          Ref.update(staged, (current) => [...current, `${input.threadId}:${input.script}`]).pipe(
            Effect.as({ status: "staged" as const, transcriptChars: 5, audioSizeBytes: 10 }),
          ),
      });
      const layerEnvironment = Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed("environment-fork-islands" as never),
      });
      const registry = Context.get(
        yield* Layer.build(McpSessionRegistry.layer.pipe(Layer.provide(layerEnvironment))),
        McpSessionRegistry.McpSessionRegistry,
      );
      const routes = McpHttpServer.layer.pipe(
        Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry)),
      );
      yield* HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provide(layerEnvironment),
        Layer.provide(PreviewAutomationBroker.layer),
        Layer.provide(PreviewBrowser.layer),
        Layer.provide(Layer.merge(StubServicesLive, voiceStub)),
        Layer.build,
      );

      const paths = new Set<string>();
      for (const capabilities of [
        new Set<McpCapability>(),
        new Set<McpCapability>(["preview"]),
        new Set<McpCapability>(["voice"]),
        new Set<McpCapability>(["preview", "voice"]),
        new Set<McpCapability>(["device"]),
        new Set<McpCapability>(["device", "preview"]),
        new Set<McpCapability>(["device", "voice"]),
        new Set<McpCapability>(["device", "preview", "voice"]),
      ]) {
        const session = yield* mcpSession(registry, capabilities);
        paths.add(session.path);
        const names = toolNames(yield* session.call(2, "tools/list", {}));
        expect(names, session.path).toEqual(
          expect.arrayContaining([
            "t3_widget_set",
            "t3_widget_list",
            "t3_widget_delete",
            "archive_thread",
            "t3_project_actions_upsert",
            "t3_project_actions_remove",
            "t3_thread_drain_status",
            "t3_thread_groups",
          ]),
        );
        expect(names.includes("t3_preview_list"), session.path).toBe(capabilities.has("preview"));
        expect(names.includes("voice_reply"), session.path).toBe(capabilities.has("voice"));
      }
      expect(paths.size).toBe(8);

      // The call stages for the credential's own thread.
      const voice = yield* mcpSession(registry, new Set<McpCapability>(["voice"]));
      const result = yield* voice.call(3, "tools/call", {
        name: "voice_reply",
        arguments: { script: "Hello." },
      });
      expect(result).toContain("staged");
      expect(yield* Ref.get(staged)).toEqual([`${threadId}:Hello.`]);
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeHttpServer.layerTest,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-fork-islands-mcp-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        NodeServices.layer,
        NodeCrypto.layer,
        DocumentText.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  ),
);

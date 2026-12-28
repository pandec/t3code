import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2CheckpointScope,
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentVoiceReply from "../voice/AgentVoiceReply.ts";
import * as CheckpointService from "./CheckpointService.ts";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const mockEventSink = (implementation: Partial<EventSink.EventSinkV2["Service"]>) =>
  Layer.mock(EventSink.EventSinkV2)({
    consumeProviderEvents: (source, process, after) =>
      source.pipe(
        Stream.mapEffect((event) => process(event).pipe(Effect.andThen(after))),
        Stream.takeUntil(Boolean),
        Stream.runDrain,
      ),
    ...implementation,
  });

const driver = ProviderDriverKind.make("codex");

const rootAppThread = (id: ThreadId) =>
  ({
    id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  }) as OrchestrationV2AppThread;

const layerTurnItemPositionsTest = Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
  allocate: () => Effect.succeed(1),
});

it("selects only live background items from non-completed settled prior runs", () => {
  const threadId = ThreadId.make("thread:inherited-background-selection");
  const otherThreadId = ThreadId.make("thread:inherited-background-selection:other");
  const currentProviderThreadId = ProviderThreadId.make(
    "provider-thread:inherited-background-selection:current",
  );
  const foreignProviderThreadId = ProviderThreadId.make(
    "provider-thread:inherited-background-selection:foreign-session",
  );
  const interruptedRunId = RunId.make("run:inherited-background-selection:interrupted");
  const failedRunId = RunId.make("run:inherited-background-selection:failed");
  const cancelledRunId = RunId.make("run:inherited-background-selection:cancelled");
  const completedRunId = RunId.make("run:inherited-background-selection:completed");
  const rolledBackRunId = RunId.make("run:inherited-background-selection:rolled-back");
  const currentRunId = RunId.make("run:inherited-background-selection:current");
  const inheritedItemId = TurnItemId.make("turn-item:inherited-background-selection:live");
  const failedItemId = TurnItemId.make("turn-item:inherited-background-selection:failed");
  const cancelledItemId = TurnItemId.make("turn-item:inherited-background-selection:cancelled");
  const makeRun = (
    id: RunId,
    ordinal: number,
    status: OrchestrationV2Run["status"],
    runThreadId = threadId,
  ) =>
    ({
      id,
      threadId: runThreadId,
      ordinal,
      status,
    }) as OrchestrationV2Run;
  const makeItem = (
    id: TurnItemId,
    runId: RunId,
    status: OrchestrationV2TurnItem["status"],
    type: OrchestrationV2TurnItem["type"] = "subagent",
    itemThreadId = threadId,
    providerThreadId = currentProviderThreadId,
  ) =>
    ({
      id,
      threadId: itemThreadId,
      runId,
      providerThreadId,
      type,
      status,
    }) as OrchestrationV2TurnItem;

  const selected = RunExecutionService.selectInheritedBackgroundTurnItems({
    threadId,
    currentProviderThreadId,
    currentRunOrdinal: 6,
    runs: [
      makeRun(interruptedRunId, 1, "interrupted"),
      makeRun(failedRunId, 2, "failed"),
      makeRun(cancelledRunId, 3, "cancelled"),
      makeRun(completedRunId, 4, "completed"),
      makeRun(rolledBackRunId, 5, "rolled_back"),
      makeRun(currentRunId, 6, "running"),
      makeRun(
        RunId.make("run:inherited-background-selection:other"),
        1,
        "interrupted",
        otherThreadId,
      ),
    ],
    turnItems: [
      makeItem(inheritedItemId, interruptedRunId, "running"),
      makeItem(failedItemId, failedRunId, "running"),
      makeItem(cancelledItemId, cancelledRunId, "running"),
      makeItem(
        TurnItemId.make("turn-item:inherited-background-selection:completed-run"),
        completedRunId,
        "running",
      ),
      makeItem(
        TurnItemId.make("turn-item:inherited-background-selection:terminal"),
        interruptedRunId,
        "completed",
      ),
      makeItem(
        TurnItemId.make("turn-item:inherited-background-selection:ordinary"),
        interruptedRunId,
        "running",
        "reasoning",
      ),
      makeItem(
        TurnItemId.make("turn-item:inherited-background-selection:rolled-back"),
        rolledBackRunId,
        "running",
      ),
      makeItem(
        TurnItemId.make("turn-item:inherited-background-selection:other-thread"),
        interruptedRunId,
        "running",
        "subagent",
        otherThreadId,
      ),
      makeItem(
        TurnItemId.make("turn-item:inherited-background-selection:foreign-provider"),
        interruptedRunId,
        "running",
        "subagent",
        threadId,
        foreignProviderThreadId,
      ),
    ],
  });

  assert.deepEqual(
    selected.map(({ id, runId }) => ({ id, runId })),
    [
      { id: inheritedItemId, runId: interruptedRunId },
      { id: failedItemId, runId: failedRunId },
      { id: cancelledItemId, runId: cancelledRunId },
    ],
  );
});

const makeRecordingVoiceReply = Effect.gen(function* () {
  const calls = yield* Ref.make<ReadonlyArray<string>>([]);
  const staged = yield* Ref.make(true);
  const record = (entry: string) => Ref.update(calls, (current) => [...current, entry]);
  const service: AgentVoiceReply.AgentVoiceReplyShape = {
    available: Effect.succeed(true),
    stage: () => Effect.die("unused"),
    finalizeAttempt: (input) =>
      Effect.gen(function* () {
        yield* record(`finalize:${input.attemptId}:${input.completed}`);
        const hadRecording = yield* Ref.getAndSet(staged, false);
        if (!hadRecording || !input.completed) {
          return { events: [], committed: Effect.void, abandoned: Effect.void };
        }
        const messageId = MessageId.make(`voice-reply:${input.attemptId}`);
        const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            id: yield* input.allocateEventId(),
            type: "message.updated",
            threadId: input.run.threadId,
            runId: input.run.id,
            occurredAt: input.completedAt,
            payload: {
              createdBy: "agent",
              creationSource: "provider",
              id: messageId,
              threadId: input.run.threadId,
              runId: input.run.id,
              nodeId: input.rootNode.id,
              role: "assistant",
              text: "Spoken reply.",
              attachments: [],
              streaming: false,
              createdAt: input.completedAt,
              updatedAt: input.completedAt,
            },
          },
        ];
        return {
          events,
          committed: record("committed"),
          abandoned: record("abandoned"),
        };
      }),
  };
  return { service, calls };
});

it.effect("publishes a staged voice reply with the batch of a normally completed run", () =>
  Effect.gen(function* () {
    const voice = yield* makeRecordingVoiceReply;
    const { observed } = yield* captureRootRunTermination({
      key: "voice-reply-completed",
      shouldFinalizeRun: () => Effect.succeed(true),
      events: (ids) => Stream.make(rootTerminalEvent(ids, "completed")),
      agentVoiceReply: voice.service,
    });
    const ids = backgroundScenarioIds("voice-reply-completed");
    // The fallback message lands in the same batch, ahead of the run update.
    assert.deepEqual(observed, [
      `message:voice-reply:${ids.attemptId}`,
      "run:completed",
      "pull-requests-refreshed",
    ]);
    assert.deepEqual(yield* Ref.get(voice.calls), [`finalize:${ids.attemptId}:true`, "committed"]);
  }),
);

it.effect.each(["interrupted", "failed"] as const)(
  "discards a staged voice reply when the run is %s",
  (status) =>
    Effect.gen(function* () {
      const voice = yield* makeRecordingVoiceReply;
      yield* captureRootRunTermination({
        key: `voice-reply-${status}`,
        shouldFinalizeRun: () => Effect.succeed(true),
        events: (ids) => Stream.make(rootTerminalEvent(ids, status)),
        agentVoiceReply: voice.service,
      });
      const ids = backgroundScenarioIds(`voice-reply-${status}`);
      assert.deepEqual(yield* Ref.get(voice.calls), [`finalize:${ids.attemptId}:false`]);
    }),
);

it.effect("discards a staged voice reply when a steer supersedes the attempt", () =>
  Effect.gen(function* () {
    const voice = yield* makeRecordingVoiceReply;
    const { observed } = yield* captureRootRunTermination({
      key: "voice-reply-superseded",
      shouldFinalizeRun: () => Effect.succeed(false),
      events: (ids) => Stream.make(rootTerminalEvent(ids, "completed")),
      agentVoiceReply: voice.service,
    });
    const ids = backgroundScenarioIds("voice-reply-superseded");
    assert.deepEqual(observed, []);
    assert.deepEqual(yield* Ref.get(voice.calls), [`finalize:${ids.attemptId}:false`]);
  }),
);

it.effect("discards a staged voice reply when the guarded terminal write is rejected", () =>
  Effect.gen(function* () {
    const voice = yield* makeRecordingVoiceReply;
    yield* captureRootRunTermination({
      key: "voice-reply-guard-rejected",
      shouldFinalizeRun: () => Effect.succeed(true),
      rejectTerminalWrite: true,
      events: (ids) => Stream.make(rootTerminalEvent(ids, "completed")),
      agentVoiceReply: voice.service,
    });
    const ids = backgroundScenarioIds("voice-reply-guard-rejected");
    assert.deepEqual(yield* Ref.get(voice.calls), [`finalize:${ids.attemptId}:true`, "abandoned"]);
  }),
);

it.effect("discards a staged voice reply when the guarded terminal write fails", () =>
  Effect.gen(function* () {
    const voice = yield* makeRecordingVoiceReply;
    const cancellations: Array<ReadonlyArray<string> | undefined> = [];
    const { observed } = yield* captureRootRunTermination({
      key: "voice-reply-guard-failed",
      shouldFinalizeRun: () => Effect.succeed(true),
      // Recovery keeps the provider terminal, but the first write consumed the recording.
      beforeTerminalWrite: (request) => {
        cancellations.push(request.cancelUnsettledEffects?.effectTypes);
        return cancellations.length === 1
          ? Effect.fail(new EventSink.EventSinkWriteError({ eventCount: request.events.length }))
          : Effect.succeed(true);
      },
      events: (ids) => Stream.make(rootTerminalEvent(ids, "completed")),
      agentVoiceReply: voice.service,
    });
    const ids = backgroundScenarioIds("voice-reply-guard-failed");
    assert.deepEqual(cancellations, [undefined, undefined]);
    assert.deepEqual(observed, ["run:completed", "pull-requests-refreshed"]);
    assert.deepEqual(yield* Ref.get(voice.calls), [
      `finalize:${ids.attemptId}:true`,
      "abandoned",
      `finalize:${ids.attemptId}:true`,
    ]);
  }),
);

it.effect("ends the open tool calls of a provider stream that closed mid-turn", () =>
  Effect.gen(function* () {
    const finishedItemId = TurnItemId.make("turn-item:closed-stream:finished");
    const { written, observed } = yield* captureRootRunTermination({
      key: "closed-stream-tool-calls",
      shouldFinalizeRun: () => Effect.succeed(true),
      events: (ids) =>
        Stream.fromIterable([
          backgroundTurnItemEvent(ids, "dynamic_tool", "running", 1),
          backgroundTurnItemEvent(ids, "command_execution", "running", 2, finishedItemId),
          backgroundTurnItemEvent(ids, "command_execution", "completed", 3, finishedItemId),
        ]).pipe(
          Stream.concat(
            Stream.fail(
              new ProviderAdapter.ProviderAdapterEventStreamError({
                driver,
                providerSessionId: ProviderSessionId.make("session:detached"),
                cause: "Provider session released: Workspace changed.",
              }),
            ),
          ),
        ),
    });
    assert.deepEqual(observed, ["run:failed", "pull-requests-refreshed"]);
    assert.deepEqual(
      written.map((item) => `${item.type}:${item.status}`),
      ["dynamic_tool:interrupted", "error:failed"],
    );
  }),
);

it.effect(
  "ends an inherited tool call when the provider stream closes before its next update",
  () =>
    Effect.gen(function* () {
      const priorRunId = RunId.make("run:closed-stream-inherited:prior");
      const { written } = yield* captureRootRunTermination({
        key: "closed-stream-inherited",
        shouldFinalizeRun: () => Effect.succeed(true),
        inheritedTurnItems: (ids) =>
          RunExecutionService.selectInheritedBackgroundTurnItems({
            threadId: ids.threadId,
            currentProviderThreadId: ids.providerThreadId,
            currentRunOrdinal: 2,
            runs: [
              {
                id: priorRunId,
                threadId: ids.threadId,
                ordinal: 1,
                status: "failed",
              } as OrchestrationV2Run,
            ],
            turnItems: [
              {
                id: ids.itemId,
                threadId: ids.threadId,
                runId: priorRunId,
                nodeId: null,
                providerThreadId: ids.providerThreadId,
                type: "dynamic_tool",
                status: "running",
              } as OrchestrationV2TurnItem,
            ],
          }),
        events: () =>
          Stream.fail(
            new ProviderAdapter.ProviderAdapterEventStreamError({
              driver,
              providerSessionId: ProviderSessionId.make("session:detached"),
              cause: "Provider session released: Workspace changed.",
            }),
          ),
      });
      const ended = written.find((item) => item.type === "dynamic_tool");
      assert.equal(ended?.status, "interrupted");
      assert.equal(ended?.runId, priorRunId);
    }),
);

it.effect(
  "ends a child thread's open tool call when the stream closes after the root completes",
  () =>
    Effect.gen(function* () {
      const { written, observed } = yield* captureRootRunTermination({
        key: "closed-stream-child-tool",
        shouldFinalizeRun: () => Effect.succeed(true),
        events: (ids) =>
          Stream.fromIterable([
            childThreadCreatedEvent(ids),
            subagentEvent(ids, "running"),
            childBackgroundTurnItemEvent(ids, "running", 1),
            rootTerminalEvent(ids, "completed"),
          ]).pipe(
            Stream.concat(
              Stream.fail(
                new ProviderAdapter.ProviderAdapterEventStreamError({
                  driver,
                  providerSessionId: ProviderSessionId.make("session:detached"),
                  cause: "Provider session released: Workspace changed.",
                }),
              ),
            ),
          ),
      });
      assert.deepEqual(observed, ["run:completed", "pull-requests-refreshed"]);
      assert.deepEqual(
        written.map((item) => `${item.type}:${item.status}`),
        ["command_execution:interrupted"],
      );
    }),
);

it.effect("leaves a transferred child's open tool call to the run that took it over", () =>
  Effect.gen(function* () {
    const { written } = yield* captureRootRunTermination({
      key: "closed-stream-transferred-child-tool",
      shouldFinalizeRun: () => Effect.succeed(true),
      events: (ids) => {
        const running = subagentEvent(ids, "running");
        if (running.type !== "subagent.updated") throw new Error("Missing subagent");
        const linked = {
          ...running,
          subagent: {
            ...running.subagent,
            origin: "provider_native" as const,
            childThreadId: ids.childThreadId,
            providerThreadId: null,
          },
        };
        return Stream.fromIterable([
          childThreadCreatedEvent(ids),
          linked,
          childBackgroundTurnItemEvent(ids, "running", 1),
          // The run's own background tool keeps this stream ingesting.
          backgroundTurnItemEvent(ids, "dynamic_tool", "running", 2),
          rootTerminalEvent(ids, "completed"),
          { ...linked, subagent: { ...linked.subagent, runId: RunId.make("run:replacement") } },
        ]).pipe(
          Stream.concat(
            Stream.fail(
              new ProviderAdapter.ProviderAdapterEventStreamError({
                driver,
                providerSessionId: ProviderSessionId.make("session:detached"),
                cause: "Provider session released: Workspace changed.",
              }),
            ),
          ),
        );
      },
    });
    assert.deepEqual(
      written.map((item) => `${item.type}:${item.status}`),
      ["dynamic_tool:interrupted"],
    );
  }),
);

it.effect("ends the open tool calls of a stream that ends without a root terminal", () =>
  Effect.gen(function* () {
    const voice = yield* makeRecordingVoiceReply;
    const cancellations: Array<ReadonlyArray<string> | undefined> = [];
    const { written, observed } = yield* captureRootRunTermination({
      key: "stream-end-without-terminal:tool-calls",
      shouldFinalizeRun: () => Effect.succeed(true),
      beforeTerminalWrite: (request) => {
        cancellations.push(request.cancelUnsettledEffects?.effectTypes);
        return Effect.succeed(true);
      },
      events: (ids) => Stream.make(backgroundTurnItemEvent(ids, "dynamic_tool", "running", 1)),
      agentVoiceReply: voice.service,
    });
    assert.deepEqual(cancellations, [["provider-turn.steer"]]);
    assert.deepEqual(observed, ["run:failed", "pull-requests-refreshed"]);
    assert.deepEqual(
      written.map((item) => `${item.type}:${item.status}`),
      ["dynamic_tool:interrupted", "error:failed"],
    );
    // The failed attempt never publishes a staged voice reply.
    const ids = backgroundScenarioIds("stream-end-without-terminal:tool-calls");
    assert.deepEqual(yield* Ref.get(voice.calls), [`finalize:${ids.attemptId}:false`]);
  }),
);

it.effect("leaves open tool calls to restart recovery when shutdown interrupts the stream", () =>
  Effect.gen(function* () {
    const { written, observed } = yield* captureRootRunTermination({
      key: "stream-end:shutdown-tool-calls",
      shouldFinalizeRun: () => Effect.succeed(true),
      events: (ids) =>
        Stream.make(backgroundTurnItemEvent(ids, "dynamic_tool", "running", 1)).pipe(
          Stream.concat(Stream.failCause(Cause.interrupt())),
        ),
    });
    assert.deepEqual(written, []);
    assert.deepEqual(observed, []);
  }),
);

function captureRootRunTermination(input: {
  readonly key: string;
  readonly shouldFinalizeRun: () => Effect.Effect<boolean, ProjectionStore.ProjectionStoreV2Error>;
  readonly rejectTerminalWrite?: boolean;
  readonly hasUnpairedRunInterruptRequest?: () => Effect.Effect<boolean, never>;
  readonly hasWorkspaceMoved?: () => Effect.Effect<boolean, never>;
  readonly loadRunInterruptReason?: () => Effect.Effect<string | undefined, never>;
  readonly loadDroppedInlineHandoffs?: RunExecutionService.RunExecutionServiceV2StartRootRunInput["loadDroppedInlineHandoffs"];
  readonly hasPendingBackgroundWorkForThread?: ProviderAdapter.ProviderAdapterSessionRuntime["hasPendingBackgroundWorkForThread"];
  readonly seedOpenSubagent?: boolean;
  readonly events?: (
    ids: BackgroundScenarioIds,
  ) => Stream.Stream<ProviderAdapter.ProviderAdapterEvent, ProviderAdapter.ProviderAdapterError>;
  readonly startTurn?: ProviderAdapter.ProviderAdapterSessionRuntime["startTurn"];
  readonly interruptTurn?: ProviderAdapter.ProviderAdapterSessionRuntime["interruptTurn"];
  readonly messageText?: string;
  readonly initialProviderTurnId?: ProviderTurnId | null;
  readonly onStartFailure?: (
    error: RunExecutionService.RunExecutionServiceV2Error,
  ) => Effect.Effect<void>;
  readonly refreshAfterTurn?: Effect.Effect<void>;
  readonly agentVoiceReply?: AgentVoiceReply.AgentVoiceReplyShape;
  readonly inheritedTurnItems?: (
    ids: BackgroundScenarioIds,
  ) => ReadonlyArray<RunExecutionService.InheritedBackgroundTurnItemRoute>;
  readonly onSubscriptionClose?: Effect.Effect<void>;
  readonly shouldStartProviderTurn?: RunExecutionService.RunExecutionServiceV2StartRootRunInput["shouldStartProviderTurn"];
  readonly appContext?: ReturnType<McpAppModelContext.McpAppModelContext["Service"]["forThread"]>;
  readonly ingestNormalized?: ProviderEventIngestor.ProviderEventIngestorV2["Service"]["ingestNormalized"];
  readonly beforeTerminalWrite?: (
    request: Parameters<EventSink.EventSinkV2["Service"]["writeIfRunCurrent"]>[0],
  ) => Effect.Effect<boolean, EventSink.EventSinkV2Error>;
  readonly afterStart?: (
    closed: Deferred.Deferred<void>,
  ) => Effect.Effect<void, never, PreviewAgentActivity.PreviewAgentActivity>;
  /** Changes the stored rows after the provider reported them, as a concurrent Stop does. */
  readonly settleStored?: (
    work: RunExecutionService.UnsettledWork,
  ) => RunExecutionService.UnsettledWork;
}) {
  return Effect.gen(function* () {
    const ids = backgroundScenarioIds(input.key);
    // The rows the provider's events stored, which the run reads back when its runtime is lost.
    const stored = {
      subagents: new Map<string, OrchestrationV2Subagent>(),
      nodes: new Map<string, OrchestrationV2ExecutionNode>(),
      turnItems: new Map<string, OrchestrationV2TurnItem>(),
    };
    const store = (event: ProviderAdapter.ProviderAdapterEvent) =>
      Effect.sync(() => {
        if (event.type === "subagent.updated")
          stored.subagents.set(event.subagent.id, event.subagent);
        if (event.type === "node.updated") stored.nodes.set(event.node.id, event.node);
        if (event.type === "turn_item.updated")
          stored.turnItems.set(event.turnItem.id, event.turnItem);
      });
    const loadUnsettledWork = (threadId: ThreadId) =>
      Effect.sync(() => {
        const work = {
          subagents: [...stored.subagents.values()].filter((row) => row.threadId === threadId),
          nodes: [...stored.nodes.values()].filter((row) => row.threadId === threadId),
          turnItems: [...stored.turnItems.values()].filter((row) => row.threadId === threadId),
        };
        return input.settleStored?.(work) ?? work;
      });
    const providerInstanceId = ProviderInstanceId.make("codex");
    const runningSubagent = makeRunOwnedSubagentFixture({
      ids,
      providerInstanceId,
      childThreadId: ids.childThreadId,
      driver,
      status: "running",
    });
    const writtenItems = yield* Ref.make<ReadonlyArray<OrchestrationV2TurnItem>>([]);
    const finalEvents = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
    const observed = yield* Ref.make<ReadonlyArray<string>>([]);
    const submittedEffects = yield* Ref.make<ReadonlyArray<PendingOrchestrationEffectV2>>([]);
    const committedEffects = yield* Ref.make<ReadonlyArray<PendingOrchestrationEffectV2>>([]);
    const ingestionDone = yield* Deferred.make<void>();
    const captureTurnItem = (payload: OrchestrationV2TurnItem) =>
      Ref.update(writtenItems, (current) => [...current, payload]);
    const captureFinalEvents = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
      Effect.gen(function* () {
        yield* Ref.update(finalEvents, (current) => [...current, ...events]);
        for (const event of events) {
          if (event.type === "turn-item.updated") {
            yield* captureTurnItem(event.payload);
          }
          if (event.type === "message.updated") {
            yield* Ref.update(observed, (current) => [...current, `message:${event.payload.id}`]);
          }
          if (event.type === "run.updated") {
            yield* Ref.update(observed, (current) => [...current, `run:${event.payload.status}`]);
          }
        }
      });
    const layerTest = RunExecutionService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(McpAppModelContext.McpAppModelContext)({
            forThread: () => input.appContext ?? Effect.succeed([]),
          }),
          Layer.mock(CheckpointService.CheckpointServiceV2)({ captureBaseline: () => Effect.void }),
          DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
          layerTurnItemPositionsTest,
          mockEventSink({
            write: (payload) =>
              Effect.gen(function* () {
                for (const event of payload.events) {
                  if (event.type === "turn-item.updated") {
                    yield* captureTurnItem(event.payload);
                  }
                }
                return [];
              }),
            writeWithEffects: (payload) =>
              Effect.gen(function* () {
                yield* Ref.update(submittedEffects, (current) => [...current, ...payload.effects]);
                yield* Ref.update(committedEffects, (current) => [...current, ...payload.effects]);
                yield* captureFinalEvents(payload.events);
                return [];
              }),
            writeIfRunCurrent: (payload) =>
              Effect.gen(function* () {
                const effects = payload.effects ?? [];
                yield* Ref.update(submittedEffects, (current) => [...current, ...effects]);
                if (
                  input.rejectTerminalWrite === true ||
                  (input.beforeTerminalWrite !== undefined &&
                    !(yield* input.beforeTerminalWrite(payload)))
                ) {
                  return { committed: false, storedEvents: [] };
                }
                yield* Ref.update(committedEffects, (current) => [...current, ...effects]);
                yield* captureFinalEvents(payload.events);
                return { committed: true, storedEvents: [] };
              }),
            // Committed only against the row that was read, as the real conditional writes are.
            writeIfSubagentUnchanged: (payload) =>
              stored.subagents.get(payload.expected.id) === payload.expected
                ? captureFinalEvents(payload.events).pipe(
                    Effect.as({ committed: true, storedEvents: [] }),
                  )
                : Effect.succeed({ committed: false, storedEvents: [] }),
            writeIfTurnItemUnchanged: (payload) =>
              stored.turnItems.get(payload.expected.id) === payload.expected
                ? captureFinalEvents(payload.events).pipe(
                    Effect.as({ committed: true, storedEvents: [] }),
                  )
                : Effect.succeed({ committed: false, storedEvents: [] }),
          }),
          IdAllocator.layer,
          ThreadCommandExecutor.layer,
          Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
            ingestNormalized: (request) =>
              store(request.event).pipe(
                Effect.andThen(input.ingestNormalized?.(request) ?? Effect.succeed([])),
              ),
          }),
          ServerSettings.layerTest(),
          Layer.succeed(RunFinalizationService.RunFinalizationObserver, {
            refresh: () => Effect.void,
            refreshRepositories: () => Effect.void,
            refreshAfterTurn: () =>
              Ref.update(observed, (current) => [...current, "pull-requests-refreshed"]).pipe(
                Effect.andThen(input.refreshAfterTurn ?? Effect.void),
              ),
          }),
          ...(input.agentVoiceReply === undefined
            ? []
            : [Layer.succeed(AgentVoiceReply.AgentVoiceReply, input.agentVoiceReply)]),
        ),
      ),
      Layer.provideMerge(PreviewAgentActivity.layer),
      Layer.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, ThreadViewers.layer)),
    );

    const previewActivityEnded = yield* Effect.gen(function* () {
      const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
      const start = runExecution.startRootRun({
        commandId: CommandId.make(`command:${input.key}`),
        appThread: rootAppThread(ids.threadId),
        providerSessionId: ProviderSessionId.make(`session:${input.key}`),
        session: {
          driver,
          events: Stream.empty,
          providerSession: {
            capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
          },
          subscribeEvents: () =>
            Effect.succeed({
              events:
                input.events?.(ids) ??
                Stream.fromIterable([
                  ...(input.seedOpenSubagent
                    ? [
                        { type: "subagent.updated", driver, subagent: runningSubagent } as const,
                        {
                          type: "node.updated",
                          driver,
                          node: makeRunOwnedSubagentNodeFixture({ ids, status: "running" }),
                        } as const,
                        {
                          type: "turn_item.updated",
                          driver,
                          turnItem: makeRunOwnedSubagentTurnItemFixture({
                            ids,
                            providerInstanceId,
                            childThreadId: ids.childThreadId,
                            driver,
                            status: "running",
                          }),
                        } as const,
                      ]
                    : []),
                  rootTerminalEvent(ids, "interrupted"),
                ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>),
              close: Deferred.succeed(ingestionDone, undefined).pipe(
                Effect.andThen(input.onSubscriptionClose ?? Effect.void),
              ),
            }),
          startTurn: input.startTurn ?? (() => Effect.void),
          interruptTurn: input.interruptTurn ?? (() => Effect.void),
          hasPendingBackgroundWorkForThread: input.hasPendingBackgroundWorkForThread,
        } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
        run: {
          id: ids.runId,
          threadId: ids.threadId,
          ordinal: 1,
          providerInstanceId,
        } as OrchestrationV2Run,
        rootNode: {
          id: ids.rootNodeId,
          providerTurnId: ids.rootProviderTurnId,
        } as OrchestrationV2ExecutionNode,
        checkpointScope: {
          id: CheckpointScopeId.make(`checkpoint-scope:${input.key}`),
        } as OrchestrationV2CheckpointScope,
        providerThread: {
          id: ids.providerThreadId,
          driver,
        } as OrchestrationV2ProviderThread,
        attempt: {
          id: ids.attemptId,
          providerTurnId:
            input.initialProviderTurnId === undefined
              ? ids.rootProviderTurnId
              : input.initialProviderTurnId,
        } as OrchestrationV2RunAttempt,
        attemptId: ids.attemptId,
        providerTurnOrdinal: 1,
        ...(input.inheritedTurnItems === undefined
          ? {}
          : {
              loadInheritedBackgroundTurnItems: () =>
                Effect.succeed(input.inheritedTurnItems?.(ids) ?? []),
            }),
        shouldFinalizeRun: input.shouldFinalizeRun,
        loadUnsettledWork,
        ...(input.loadRunInterruptReason === undefined
          ? {}
          : { loadRunInterruptReason: input.loadRunInterruptReason }),
        ...(input.shouldStartProviderTurn === undefined
          ? {}
          : { shouldStartProviderTurn: input.shouldStartProviderTurn }),
        ...(input.hasUnpairedRunInterruptRequest === undefined
          ? {}
          : {
              hasUnpairedRunInterruptRequest: input.hasUnpairedRunInterruptRequest,
            }),
        ...(input.hasWorkspaceMoved === undefined
          ? {}
          : { hasWorkspaceMoved: input.hasWorkspaceMoved }),
        ...(input.loadDroppedInlineHandoffs === undefined
          ? {}
          : { loadDroppedInlineHandoffs: input.loadDroppedInlineHandoffs }),
        message: {
          messageId: MessageId.make(`message:${input.key}`),
          text: input.messageText ?? "interrupt projection",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
          approvalPolicy: "never",
          sandboxPolicy: {
            type: "readOnly",
            access: { type: "fullAccess" },
            networkAccess: false,
          },
        },
      });
      yield* start.pipe(
        Effect.catch((error) => input.onStartFailure?.(error) ?? Effect.fail(error)),
      );
      yield* input.afterStart?.(ingestionDone) ?? Effect.void;
      yield* Deferred.await(ingestionDone);
      const activity = yield* PreviewAgentActivity.PreviewAgentActivity;
      return !(yield* activity.active(ids.threadId));
    }).pipe(Effect.provide(layerTest));

    return {
      previewActivityEnded,
      written: yield* Ref.get(writtenItems),
      finalEvents: yield* Ref.get(finalEvents),
      observed: yield* Ref.get(observed),
      submittedEffects: yield* Ref.get(submittedEffects),
      committedEffects: yield* Ref.get(committedEffects),
    };
  });
}

interface BackgroundScenarioIds {
  readonly threadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly providerThreadId: ProviderThreadId;
  readonly rootProviderTurnId: ProviderTurnId;
  readonly rootNodeId: NodeId;
  readonly itemId: TurnItemId;
  readonly childItemId: TurnItemId;
  readonly subagentNodeId: NodeId;
}

function backgroundScenarioIds(key: string): BackgroundScenarioIds {
  return {
    threadId: ThreadId.make(`thread:${key}`),
    childThreadId: ThreadId.make(`thread:${key}:child`),
    runId: RunId.make(`run:${key}`),
    attemptId: RunAttemptId.make(`attempt:${key}`),
    providerThreadId: ProviderThreadId.make(`provider-thread:${key}`),
    rootProviderTurnId: ProviderTurnId.make(`provider-turn:${key}`),
    rootNodeId: NodeId.make(`node:${key}`),
    itemId: TurnItemId.make(`turn-item:${key}`),
    childItemId: TurnItemId.make(`turn-item:${key}:child`),
    subagentNodeId: NodeId.make(`node:${key}:subagent`),
  };
}

function childThreadCreatedEvent(ids: BackgroundScenarioIds): ProviderAdapter.ProviderAdapterEvent {
  return {
    type: "app_thread.created",
    driver,
    appThread: {
      id: ids.childThreadId,
      lineage: {
        parentThreadId: ids.threadId,
        relationshipToParent: "subagent",
        rootThreadId: ids.threadId,
      },
    },
  } as ProviderAdapter.ProviderAdapterEvent;
}

function childBackgroundTurnItemEvent(
  ids: BackgroundScenarioIds,
  status: "running" | "completed" | "idle",
  ordinal: number,
): ProviderAdapter.ProviderAdapterEvent {
  return {
    type: "turn_item.updated",
    driver,
    turnItem: {
      id: ids.childItemId,
      threadId: ids.childThreadId,
      runId: null,
      providerTurnId: null,
      ordinal,
      type: "command_execution",
      status,
    },
  } as ProviderAdapter.ProviderAdapterEvent;
}

function backgroundTurnItemEvent(
  ids: BackgroundScenarioIds,
  type: "command_execution" | "dynamic_tool" | "subagent",
  status: "running" | "completed" | "idle",
  ordinal: number,
  itemId?: TurnItemId,
): ProviderAdapter.ProviderAdapterEvent {
  return {
    type: "turn_item.updated",
    driver,
    turnItem: {
      id: itemId ?? ids.itemId,
      threadId: ids.threadId,
      runId: ids.runId,
      providerTurnId: ids.rootProviderTurnId,
      ordinal,
      type,
      status,
    },
  } as ProviderAdapter.ProviderAdapterEvent;
}

function subagentEvent(
  ids: BackgroundScenarioIds,
  status: "running" | "completed" | "idle",
): ProviderAdapter.ProviderAdapterEvent {
  return {
    type: "subagent.updated",
    driver,
    subagent: {
      id: ids.subagentNodeId,
      threadId: ids.threadId,
      runId: ids.runId,
      status,
    },
  } as ProviderAdapter.ProviderAdapterEvent;
}

function makeRunOwnedSubagentFixture(input: {
  readonly ids: BackgroundScenarioIds;
  readonly providerInstanceId: ProviderInstanceId;
  readonly childThreadId: ThreadId;
  readonly driver: typeof driver;
  readonly status: "running" | "interrupted";
}): OrchestrationV2Subagent {
  const now = DateTime.makeUnsafe("2026-07-21T12:00:00.000Z");
  return {
    id: input.ids.subagentNodeId,
    threadId: input.ids.threadId,
    runId: input.ids.runId,
    parentNodeId: input.ids.rootNodeId,
    origin: "provider_native",
    createdBy: "agent",
    driver: input.driver,
    providerInstanceId: input.providerInstanceId,
    providerThreadId: null,
    childThreadId: input.childThreadId,
    nativeTaskRef: {
      driver: input.driver,
      nativeId: `task:${input.ids.subagentNodeId}`,
      strength: "strong",
    },
    prompt: "hold",
    title: "Live-test subagent hold",
    model: null,
    status: input.status,
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  };
}

function makeRunOwnedSubagentTurnItemFixture(input: {
  readonly ids: BackgroundScenarioIds;
  readonly providerInstanceId: ProviderInstanceId;
  readonly childThreadId: ThreadId;
  readonly driver: typeof driver;
  readonly status: "running" | "interrupted";
}): Extract<OrchestrationV2TurnItem, { type: "subagent" }> {
  const now = DateTime.makeUnsafe("2026-07-21T12:00:00.000Z");
  return {
    id: input.ids.itemId,
    threadId: input.ids.threadId,
    runId: input.ids.runId,
    nodeId: input.ids.subagentNodeId,
    providerThreadId: input.ids.providerThreadId,
    providerTurnId: input.ids.rootProviderTurnId,
    nativeItemRef: {
      driver: input.driver,
      nativeId: `task:${input.ids.subagentNodeId}`,
      strength: "strong",
    },
    parentItemId: null,
    ordinal: 3,
    status: input.status,
    title: "Live-test subagent hold",
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    type: "subagent",
    subagentId: input.ids.subagentNodeId,
    origin: "provider_native",
    driver: input.driver,
    providerInstanceId: input.providerInstanceId,
    childThreadId: input.childThreadId,
    prompt: "hold",
    result: null,
  };
}

function makeRunOwnedSubagentNodeFixture(input: {
  readonly ids: BackgroundScenarioIds;
  readonly status: "running" | "interrupted";
}): OrchestrationV2ExecutionNode {
  const now = DateTime.makeUnsafe("2026-07-21T12:00:00.000Z");
  return {
    id: input.ids.subagentNodeId,
    threadId: input.ids.threadId,
    runId: input.ids.runId,
    parentNodeId: input.ids.rootNodeId,
    rootNodeId: input.ids.rootNodeId,
    kind: "subagent",
    status: input.status,
    countsForRun: false,
    providerThreadId: input.ids.providerThreadId,
    providerTurnId: input.ids.rootProviderTurnId,
    nativeItemRef: {
      driver,
      nativeId: `task:${input.ids.subagentNodeId}`,
      strength: "strong",
    },
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: null,
  };
}

function rootTerminalEvent(
  ids: BackgroundScenarioIds,
  status: "completed" | "interrupted" | "cancelled" | "failed",
): ProviderAdapter.ProviderAdapterEvent {
  const common = {
    type: "turn.terminal" as const,
    driver,
    providerThreadId: ids.providerThreadId,
    providerTurnId: ids.rootProviderTurnId,
    runOrdinal: 1,
    threadDisposition: "reusable" as const,
  };
  return status === "failed"
    ? {
        ...common,
        status,
        failureItemOrdinal: 101,
        failure: {
          class: "provider_error",
          message: "Provider failed",
          code: null,
          retryable: null,
        },
      }
    : { ...common, status, failure: null };
}

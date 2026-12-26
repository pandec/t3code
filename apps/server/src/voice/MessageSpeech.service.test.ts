import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, MessageId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { MessageSpeechThreadUpdate } from "@t3tools/contracts/voice";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { make, type MessageSpeechShape } from "./MessageSpeech.ts";
import { seedMessage, setMessageText } from "./testFixtures.ts";

const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

const seed = (suffix: string, text: string) =>
  seedMessage({
    suffix,
    text,
    threadModelSelection: model,
    runModelSelection: model,
    worktreePath: null,
  });

/** Collects a thread's updates as they stream, starting with the whole state. */
const watchThread = Effect.fn("watchThread")(function* (
  stream: Stream.Stream<MessageSpeechThreadUpdate>,
) {
  const updates = yield* Queue.unbounded<MessageSpeechThreadUpdate>();
  yield* stream.pipe(
    Stream.runForEach((update) => Queue.offer(updates, update)),
    Effect.forkScoped,
  );
  return updates;
});

const takeRecordedIds = (updates: Effect.Success<ReturnType<typeof watchThread>>) =>
  Queue.take(updates).pipe(
    Effect.flatMap((update) =>
      update.type === "snapshot"
        ? Effect.succeed(update.state.recordings.map((recording) => recording.messageId))
        : Effect.die(`expected a snapshot, got ${update.type}`),
    ),
  );

/** Stores an audio file and attaches it to the message as the agent's voice reply. */
const attach = Effect.fn("attach")(function* (
  service: MessageSpeechShape,
  message: OrchestrationV2ConversationMessage,
  speechId: string,
) {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
  yield* fileSystem.writeFileString(path.join(attachmentsDir, `${speechId}.wav`), "audio");
  yield* service.attachAgentRecording({
    threadId: message.threadId,
    messageId: message.id,
    recording: {
      speechId,
      transcript: "Agent said it.",
      mimeType: "audio/wav",
      sizeBytes: 5,
      durationMs: null,
      voiceId: "voice",
      ttsModel: "openrouter:router",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  });
});

const TestLayer = Layer.mergeAll(
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-message-speech-test-" }),
  ServerSettings.layerTest(),
).pipe(Layer.provideMerge(NodeServices.layer));

it.layer(TestLayer)("agent voice replies", (it) => {
  it.effect("purges Message listening's recordings and deleted threads, files included", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const service = yield* make;
      const kept = yield* seed("speech-kept", "Kept answer.");
      const listened = yield* seed("speech-listened", "Listened answer.");
      const deleted = yield* seed("speech-deleted", "Deleted answer.");
      yield* attach(service, kept, "speech-agent-kept");
      yield* attach(service, listened, "speech-user-listened");
      yield* attach(service, deleted, "speech-agent-deleted");
      // What a listening version looks like in a database from before its removal.
      yield* sql`
        UPDATE fork_message_speech SET origin = 'user', script_recipe_hash = 'recipe'
        WHERE message_id = ${listened.id}
      `;
      const thread = (yield* store.getThreadProjection(deleted.threadId)).thread;
      const now = yield* DateTime.now;
      yield* store.apply({
        id: EventId.make("event:speech-deleted:deleted"),
        type: "thread.deleted",
        threadId: deleted.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: { ...thread, deletedAt: now, updatedAt: now },
      });
      // Neither shows, even before the purge ran.
      for (const { threadId } of [listened, deleted]) {
        const updates = yield* watchThread(service.streamThread(threadId));
        assert.deepEqual(yield* takeRecordedIds(updates), []);
      }

      // A full directory in the file's place cannot be removed: its row stays for the next pass.
      const blocked = (yield* Path.Path).join(attachmentsDir, "speech-user-listened.wav");
      yield* fileSystem.remove(blocked);
      yield* fileSystem.makeDirectory(`${blocked}/held`, { recursive: true });
      yield* service.purge;
      assert.deepEqual(yield* sql`SELECT speech_id FROM fork_message_speech ORDER BY speech_id`, [
        { speech_id: "speech-agent-kept" },
        { speech_id: "speech-user-listened" },
      ]);
      yield* fileSystem.remove(blocked, { recursive: true });
      yield* fileSystem.writeFileString(blocked, "audio");

      yield* service.purge;
      yield* service.purge;

      assert.deepEqual(yield* sql`SELECT speech_id FROM fork_message_speech`, [
        { speech_id: "speech-agent-kept" },
      ]);
      assert.deepEqual(yield* fileSystem.readDirectory(attachmentsDir), ["speech-agent-kept.wav"]);
      const updates = yield* watchThread(service.streamThread(kept.threadId));
      assert.deepEqual(yield* takeRecordedIds(updates), [kept.id]);
    }),
  );

  it.effect("shows a fork the replies of only the messages it inherited, live", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const service = yield* make;
      const recorded = yield* seed("speech-fork-source", "Inherited answer.");
      const second: OrchestrationV2ConversationMessage = {
        ...recorded,
        id: MessageId.make("message:speech-fork-source:2"),
      };
      yield* setMessageText(second, "Second inherited answer.");
      yield* attach(service, recorded, "speech-fork-1");
      const source = (yield* store.getThreadProjection(recorded.threadId)).thread;
      const forkId = ThreadId.make("thread:speech-fork");
      yield* store.apply({
        id: EventId.make("event:speech-fork:created"),
        type: "thread.created",
        threadId: forkId,
        providerInstanceId: source.providerInstanceId,
        occurredAt: yield* DateTime.now,
        payload: {
          ...source,
          id: forkId,
          lineage: {
            parentThreadId: source.id,
            relationshipToParent: "fork",
            rootThreadId: source.lineage.rootThreadId,
          },
          forkedFrom: {
            type: "run",
            threadId: source.id,
            runId: recorded.runId ?? RunId.make("run:speech-fork-source"),
          },
        },
      });
      // The source's next run comes after the fork point, so the fork never shows its messages.
      const laterRunId = RunId.make("run:speech-fork-source:later");
      const laterNodeId = NodeId.make("node:speech-fork-source:later");
      yield* store.apply({
        id: EventId.make("event:speech-fork-source:later-run"),
        type: "run.created",
        threadId: source.id,
        runId: laterRunId,
        nodeId: laterNodeId,
        providerInstanceId: model.instanceId,
        occurredAt: yield* DateTime.now,
        payload: {
          id: laterRunId,
          threadId: source.id,
          ordinal: 2,
          providerInstanceId: model.instanceId,
          modelSelection: model,
          providerThreadId: null,
          userMessageId: MessageId.make("user-message:speech-fork-source:later"),
          rootNodeId: laterNodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: yield* DateTime.now,
          startedAt: yield* DateTime.now,
          completedAt: yield* DateTime.now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const later: OrchestrationV2ConversationMessage = {
        ...recorded,
        id: MessageId.make("message:speech-fork-source:later"),
        runId: laterRunId,
        nodeId: laterNodeId,
      };
      yield* setMessageText(later, "Later answer.");
      yield* attach(service, later, "speech-fork-later");

      const sourceUpdates = yield* watchThread(service.streamThread(source.id));
      assert.deepEqual(yield* takeRecordedIds(sourceUpdates), [recorded.id, later.id]);
      const updates = yield* watchThread(service.streamThread(forkId));
      assert.deepEqual(yield* takeRecordedIds(updates), [recorded.id]);

      // The later message's change never reaches the fork; the inherited one's does.
      yield* attach(service, later, "speech-fork-later-again");
      yield* attach(service, second, "speech-fork-2");
      const update = yield* Queue.take(updates);
      assert.equal(update.type === "message" ? update.recording?.speechId : null, "speech-fork-2");
    }),
  );
});

// oxlint-disable effecttsgo/node-builtin-import -- the synchronous recipe hash uses SHA-256
import * as NodeCrypto from "node:crypto";

import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  MESSAGE_SPEECH_MAX_SOURCE_CHARS,
  MessageSpeechFailureReason,
  SpeechAudioMimeType,
  type MessageSpeechSynthesisRequest,
  type MessageSpeechSynthesisResult,
  type MessageSpeechThreadState,
  type MessageSpeechThreadUpdate,
  type RecordingVoice,
} from "@t3tools/contracts/voice";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { createAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { messageArtifactTextHash } from "../messageArtifacts/identity.ts";
import { makeMessageArtifactLockCoordinator } from "../messageArtifacts/lock.ts";
import { MessageSpeechScript } from "../messageArtifacts/MessageSpeechScript.ts";
import {
  currentArtifactSourceCondition,
  findMessageArtifactSource,
} from "../messageArtifacts/source.ts";
import { readThreadSummaries } from "../messageArtifacts/threadSummaries.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { estimateSpeechDurationMs } from "./speechDuration.ts";
import {
  RECORDING_MAX_SCRIPT_CHARS,
  RecordingSpeech,
  recordingVoiceIdentity,
  recordingVoiceKey,
} from "./RecordingSpeech.ts";
import { isSpeechAudioMimeType, MP3_MIME_TYPE, speechFileExtension } from "./ttsTypes.ts";

export { makeMessageArtifactLockCoordinator as makeMessageSpeechLockCoordinator };

const SPEECH_SCRIPT_RECIPE_VERSION = 2;

export function messageSpeechRecipeHash(input: {
  readonly modelSelection: ModelSelection;
  readonly instructions?: string | undefined;
}): string {
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify({
        version: SPEECH_SCRIPT_RECIPE_VERSION,
        modelSelection: input.modelSelection,
        instructions: input.instructions?.trim() || null,
      }),
      "utf8",
    )
    .digest("hex");
}

interface MessageSpeechCacheRow {
  readonly messageId: string;
  readonly threadId: string;
  readonly speechId: string;
  readonly transcript: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly durationMs: number | null;
  readonly sourceTextHash: string;
  readonly scriptRecipeHash: string;
  readonly voiceId: string;
  readonly ttsModel: string;
  readonly origin: string;
  readonly createdAt: string;
}

export type MessageSpeechSourceFailureReason = Extract<
  MessageSpeechFailureReason,
  "message_unavailable" | "source_too_long"
>;

export function getMessageSpeechSourceFailureReason(input: {
  readonly role: string;
  readonly isStreaming: boolean;
  readonly text: string;
  readonly maxSourceChars?: number;
}): MessageSpeechSourceFailureReason | null {
  const text = input.text.trim();
  if (input.role !== "assistant" || input.isStreaming || text.length === 0) {
    return "message_unavailable";
  }
  return text.length > (input.maxSourceChars ?? MESSAGE_SPEECH_MAX_SOURCE_CHARS)
    ? "source_too_long"
    : null;
}

export function isMessageSpeechSourceEligible(input: {
  readonly role: string;
  readonly isStreaming: boolean;
  readonly text: string;
  readonly maxSourceChars?: number;
}): boolean {
  return getMessageSpeechSourceFailureReason(input) === null;
}

export function isMessageSpeechCacheReusable(input: {
  readonly cache: Pick<
    MessageSpeechCacheRow,
    "sourceTextHash" | "scriptRecipeHash" | "voiceId" | "ttsModel" | "mimeType"
  >;
  readonly sourceTextHash: string;
  readonly scriptRecipeHash: string;
  readonly voiceId: string;
  readonly ttsModel: string;
}): boolean {
  return (
    input.cache.sourceTextHash === input.sourceTextHash &&
    input.cache.scriptRecipeHash === input.scriptRecipeHash &&
    input.cache.voiceId === input.voiceId &&
    input.cache.ttsModel === input.ttsModel &&
    isSpeechAudioMimeType(input.cache.mimeType)
  );
}

export class MessageSpeechError extends Schema.TaggedError<MessageSpeechError>()(
  "MessageSpeechError",
  {
    reason: MessageSpeechFailureReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** A `fork_message_speech` row; `scriptRecipeHash` is null for agent recordings. */
interface MessageSpeechRow extends Omit<MessageSpeechCacheRow, "scriptRecipeHash"> {
  readonly scriptRecipeHash: string | null;
}

/** A recording the agent made itself (`voice_reply`), with its audio already stored. */
export interface AgentSpeechRecording {
  readonly speechId: string;
  readonly transcript: string;
  readonly mimeType: SpeechAudioMimeType;
  readonly sizeBytes: number;
  readonly durationMs: number | null;
  readonly voiceId: string;
  readonly ttsModel: string;
  readonly createdAt: string;
}

export interface MessageSpeechShape {
  /**
   * Starts the message's listening job, or joins the one already running, and
   * waits for its recording. The job belongs to the server: a caller that
   * goes away does not cancel it, and every thread subscriber sees it pending.
   */
  readonly synthesize: (
    request: MessageSpeechSynthesisRequest,
  ) => Effect.Effect<MessageSpeechSynthesisResult, MessageSpeechError>;
  /**
   * The thread's listening state now, then each changed message's entries.
   * A fork also sees the recordings and summaries of the messages it
   * inherited from the threads it was forked from.
   */
  readonly streamThread: (threadId: ThreadId) => Stream.Stream<MessageSpeechThreadUpdate>;
  /** Re-sends a message's entries to its subscribers, e.g. after its summary was stored. */
  readonly refreshThread: (threadId: ThreadId, messageId: MessageId) => Effect.Effect<void>;
  /**
   * Removes the recordings (audio files included), speech scripts and
   * summaries of every deleted thread. Idempotent; keyed on the projection's
   * deletion mark, so it also catches up after a crash.
   */
  readonly purgeDeletedThreads: Effect.Effect<void, MessageSpeechError>;
  /**
   * Stores the agent's own recording as the message's speech. It replaces a
   * listening version (whose audio is deleted) and is never replaced by one.
   */
  readonly attachAgentRecording: (input: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly recording: AgentSpeechRecording;
  }) => Effect.Effect<void, MessageSpeechError>;
}

/**
 * On-demand listening versions of assistant messages. A job rewrites the
 * message for the ear (`MessageSpeechScript`), synthesizes it, and stores the
 * recording in `fork_message_speech`. Pending jobs live in memory only, so a
 * server restart drops interrupted requests and they can simply be retried.
 */
export class MessageSpeech extends Context.Service<MessageSpeech, MessageSpeechShape>()(
  "t3/voice/MessageSpeech",
) {}

// Room for a longest script; clients wait 330 seconds, so the server still answers first.
const MESSAGE_SPEECH_JOB_TIMEOUT = Duration.minutes(5);

const storageError = () => new MessageSpeechError({ reason: "storage_failed" });

const toSynthesisResult = (row: MessageSpeechRow): MessageSpeechSynthesisResult => ({
  messageId: MessageId.make(row.messageId),
  speechId: row.speechId as MessageSpeechSynthesisResult["speechId"],
  transcript: row.transcript as MessageSpeechSynthesisResult["transcript"],
  // Rows are only written here, so anything unrecognized is a hand edit; MP3
  // is the safe reading of it.
  mimeType: isSpeechAudioMimeType(row.mimeType) ? row.mimeType : MP3_MIME_TYPE,
  sizeBytes: row.sizeBytes as MessageSpeechSynthesisResult["sizeBytes"],
  ...(row.durationMs !== null
    ? { durationMs: row.durationMs as NonNullable<MessageSpeechSynthesisResult["durationMs"]> }
    : {}),
  origin: row.origin === "agent" ? "agent" : "user",
  createdAt: row.createdAt as MessageSpeechSynthesisResult["createdAt"],
});

interface MessageSpeechChange {
  readonly threadId: string;
  readonly messageId: string;
}

// Forks of forks are rare; the bound only guards against a corrupt cycle.
const MAX_FORK_LINEAGE_DEPTH = 32;

/** A thread whose artifacts a subscriber sees; an ancestor's `boundary` ends at the fork point. */
interface LineageThread {
  readonly threadId: ThreadId;
  readonly boundary: {
    readonly runOrdinal: number;
    readonly forkedAt: string;
    /** Whether the ancestor's runless (imported) messages are inherited. */
    readonly runless: boolean;
  } | null;
}

interface MessageSpeechJob {
  readonly threadId: string;
  /** `recordingVoiceKey` of the voice it records with; only matching requests join it. */
  readonly voiceKey: string;
  readonly done: Deferred.Deferred<MessageSpeechSynthesisResult, MessageSpeechError>;
}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettingsService;
  const recordingSpeech = yield* RecordingSpeech;
  const speechScripts = yield* MessageSpeechScript;
  // Jobs outlive the request that started them; they end with the server.
  const jobScope = yield* Scope.Scope;
  const jobs = new Map<string, MessageSpeechJob>();
  // Messages (with their owning thread) whose listening state changed.
  const changes = yield* PubSub.unbounded<MessageSpeechChange>();
  const publishChange = (threadId: string, messageId: string) =>
    PubSub.publish(changes, { threadId, messageId }).pipe(Effect.asVoid);

  const resolveSpeechPath = (speechId: string, mimeType: SpeechAudioMimeType) =>
    resolveAttachmentRelativePath({
      attachmentsDir: serverConfig.attachmentsDir,
      relativePath: `${speechId}${speechFileExtension(mimeType)}`,
    });

  const findSpeechRow = (messageId: string) =>
    sql<MessageSpeechRow>`
      SELECT
        message_id AS "messageId",
        thread_id AS "threadId",
        speech_id AS "speechId",
        transcript,
        mime_type AS "mimeType",
        size_bytes AS "sizeBytes",
        duration_ms AS "durationMs",
        source_text_hash AS "sourceTextHash",
        script_recipe_hash AS "scriptRecipeHash",
        voice_id AS "voiceId",
        tts_model AS "ttsModel",
        origin,
        created_at AS "createdAt"
      FROM fork_message_speech
      WHERE message_id = ${messageId}
    `.pipe(
      Effect.map((rows) => rows[0]),
      Effect.mapError(storageError),
    );

  // Callers only hold the id, so both containers are removed; at most one exists.
  const deleteSpeechFile = (speechId: string) =>
    Effect.forEach(
      SpeechAudioMimeType.literals,
      (mimeType) => {
        const speechPath = resolveSpeechPath(speechId, mimeType);
        return speechPath === null
          ? Effect.void
          : fileSystem.remove(speechPath, { force: true }).pipe(Effect.ignore);
      },
      { discard: true },
    );

  const runJob = Effect.fn("MessageSpeech.runJob")(function* (
    messageId: MessageId,
    voice: RecordingVoice,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) => new MessageSpeechError({ reason: "script_failed", cause })),
    );
    if (!(yield* recordingSpeech.usable(voice))) {
      return yield* new MessageSpeechError({ reason: "unavailable" });
    }
    const { ttsModel, voiceId } = recordingVoiceIdentity(voice);

    const source = yield* findMessageArtifactSource(sql, messageId).pipe(
      Effect.mapError(storageError),
    );
    if (source === undefined) {
      return yield* new MessageSpeechError({ reason: "message_unavailable" });
    }
    const sourceFailure = getMessageSpeechSourceFailureReason({
      role: source.role,
      isStreaming: source.streaming !== 0,
      text: source.text,
    });
    if (sourceFailure !== null) {
      return yield* new MessageSpeechError({ reason: sourceFailure });
    }
    const sourceTextHash = messageArtifactTextHash(source.text.trim());
    const scriptRecipeHash = messageSpeechRecipeHash({
      modelSelection: settings.textGenerationModelSelection,
      instructions: voice.instructions,
    });

    const prior = yield* findSpeechRow(messageId);
    // The agent's own recording already is the spoken form of the message;
    // listening never replaces it.
    if (prior?.origin === "agent") return toSynthesisResult(prior);
    if (
      prior !== undefined &&
      prior.scriptRecipeHash !== null &&
      isMessageSpeechCacheReusable({
        cache: { ...prior, scriptRecipeHash: prior.scriptRecipeHash },
        sourceTextHash,
        scriptRecipeHash,
        voiceId,
        ttsModel,
      })
    ) {
      const priorPath = resolveSpeechPath(
        prior.speechId,
        isSpeechAudioMimeType(prior.mimeType) ? prior.mimeType : MP3_MIME_TYPE,
      );
      if (
        priorPath !== null &&
        (yield* fileSystem.exists(priorPath).pipe(Effect.orElseSucceed(() => false)))
      ) {
        return toSynthesisResult(prior);
      }
    }

    const script = yield* speechScripts.generate({
      messageId,
      maxScriptChars: RECORDING_MAX_SCRIPT_CHARS,
      modelSelection: settings.textGenerationModelSelection,
      instructions: voice.instructions,
    });
    if (script.sourceTextHash !== sourceTextHash) {
      return yield* new MessageSpeechError({ reason: "message_unavailable" });
    }
    const synthesized = yield* recordingSpeech
      .synthesize(voice, script.script)
      .pipe(Effect.mapError((error) => new MessageSpeechError({ reason: error.reason })));

    const speechId = createAttachmentId(source.threadId);
    const speechPath = speechId === null ? null : resolveSpeechPath(speechId, synthesized.mimeType);
    if (speechId === null || speechPath === null) {
      return yield* storageError();
    }
    yield* fileSystem.makeDirectory(serverConfig.attachmentsDir, { recursive: true }).pipe(
      Effect.andThen(fileSystem.writeFile(speechPath, synthesized.bytes)),
      Effect.mapError(storageError),
      Effect.onError(() => deleteSpeechFile(speechId)),
    );
    const row: MessageSpeechRow = {
      messageId,
      threadId: source.threadId,
      speechId,
      transcript: script.script,
      mimeType: synthesized.mimeType,
      sizeBytes: synthesized.bytes.byteLength,
      durationMs: estimateSpeechDurationMs(synthesized.bytes),
      sourceTextHash,
      scriptRecipeHash,
      voiceId,
      ttsModel,
      origin: "user",
      createdAt: DateTime.formatIso(yield* DateTime.now),
    };

    // Synthesis is slow: store only while the message still has the text the
    // script came from, and never over a recording the agent made meanwhile.
    const stored = yield* sql`
      INSERT INTO fork_message_speech (
        message_id,
        thread_id,
        speech_id,
        transcript,
        mime_type,
        size_bytes,
        duration_ms,
        source_text_hash,
        script_recipe_hash,
        voice_id,
        tts_model,
        origin,
        created_at
      )
      SELECT
        ${row.messageId},
        ${row.threadId},
        ${row.speechId},
        ${row.transcript},
        ${row.mimeType},
        ${row.sizeBytes},
        ${row.durationMs},
        ${row.sourceTextHash},
        ${row.scriptRecipeHash},
        ${row.voiceId},
        ${row.ttsModel},
        ${row.origin},
        ${row.createdAt}
      WHERE ${currentArtifactSourceCondition(sql, source)}
      ON CONFLICT(message_id) DO UPDATE SET
        thread_id = excluded.thread_id,
        speech_id = excluded.speech_id,
        transcript = excluded.transcript,
        mime_type = excluded.mime_type,
        size_bytes = excluded.size_bytes,
        duration_ms = excluded.duration_ms,
        source_text_hash = excluded.source_text_hash,
        script_recipe_hash = excluded.script_recipe_hash,
        voice_id = excluded.voice_id,
        tts_model = excluded.tts_model,
        origin = excluded.origin,
        created_at = excluded.created_at
      WHERE fork_message_speech.origin <> 'agent'
      RETURNING message_id
    `.pipe(
      Effect.mapError(storageError),
      Effect.tapError(() => deleteSpeechFile(speechId)),
    );
    if (stored.length === 0) {
      yield* deleteSpeechFile(speechId);
      const current = yield* findSpeechRow(messageId);
      if (current?.origin === "agent") return toSynthesisResult(current);
      return yield* new MessageSpeechError({ reason: "message_unavailable" });
    }
    if (prior !== undefined && prior.speechId !== speechId) {
      yield* deleteSpeechFile(prior.speechId);
    }
    return toSynthesisResult(row);
  });

  const startJob = Effect.fn("MessageSpeech.startJob")(function* (
    messageId: MessageId,
    threadId: string,
    voice: RecordingVoice,
  ) {
    const done = yield* Deferred.make<MessageSpeechSynthesisResult, MessageSpeechError>();
    jobs.set(messageId, { threadId, voiceKey: recordingVoiceKey(voice), done });
    yield* publishChange(threadId, messageId);
    yield* runJob(messageId, voice).pipe(
      Effect.timeoutOrElse({
        duration: MESSAGE_SPEECH_JOB_TIMEOUT,
        orElse: () => Effect.fail(new MessageSpeechError({ reason: "provider_failed" })),
      }),
      Effect.tapError((error) =>
        Effect.logWarning("message speech job failed", {
          messageId,
          threadId,
          reason: error.reason,
        }),
      ),
      Effect.catchDefect((defect) =>
        Effect.logWarning("message speech job died", {
          messageId,
          threadId,
          cause: Cause.pretty(Cause.die(defect)),
        }).pipe(Effect.andThen(Effect.fail(new MessageSpeechError({ reason: "provider_failed" })))),
      ),
      Effect.exit,
      Effect.flatMap((exit) => Deferred.done(done, exit)),
      Effect.onInterrupt(() => Deferred.interrupt(done)),
      // Settled before the job is dropped, so a request arriving in between
      // joins the finished result instead of starting over.
      Effect.ensuring(
        Effect.sync(() => {
          if (jobs.get(messageId)?.done === done) jobs.delete(messageId);
        }).pipe(Effect.andThen(publishChange(threadId, messageId))),
      ),
      Effect.forkIn(jobScope),
    );
    return done;
  });

  const synthesize = Effect.fn("MessageSpeech.synthesize")(function* (
    request: MessageSpeechSynthesisRequest,
  ) {
    const source = yield* findMessageArtifactSource(sql, request.messageId).pipe(
      Effect.mapError(storageError),
    );
    if (source === undefined) {
      return yield* new MessageSpeechError({ reason: "message_unavailable" });
    }
    // Cheap checks first, so an ineligible message never shows as pending.
    const sourceFailure = getMessageSpeechSourceFailureReason({
      role: source.role,
      isStreaming: source.streaming !== 0,
      text: source.text,
    });
    if (sourceFailure !== null) {
      return yield* new MessageSpeechError({ reason: sourceFailure });
    }
    // The requester's voice becomes the reply voice even when it joins a running job.
    if (request.voice !== undefined) yield* recordingSpeech.remember(request.voice);
    const voice = request.voice ?? (yield* recordingSpeech.replyVoice);
    if (voice === null) {
      return yield* new MessageSpeechError({ reason: "unavailable" });
    }
    // A message holds one recording: join a job recording this voice, and let one recording
    // another voice finish before starting over with this one.
    const voiceKey = recordingVoiceKey(voice);
    let running = jobs.get(request.messageId);
    while (running !== undefined) {
      if (running.voiceKey === voiceKey) return yield* Deferred.await(running.done);
      yield* Deferred.await(running.done).pipe(Effect.exit);
      // A finished job may still be listed until its cleanup runs; it is not waited on again.
      const next = jobs.get(request.messageId);
      running = next === running ? undefined : next;
    }
    return yield* Deferred.await(yield* startJob(request.messageId, source.threadId, voice));
  });

  /**
   * The thread and the threads it was forked from, nearest first. A v2 fork
   * keeps showing its source's messages under their original ids and owner,
   * so their artifacts are stored under that owner.
   */
  const readLineage = (threadId: ThreadId) =>
    sql<{
      readonly threadId: string;
      readonly depth: number;
      readonly forkedAt: string | null;
      readonly runOrdinal: number | null;
      readonly historyOrigin: string | null;
    }>`
      WITH RECURSIVE lineage(thread_id, depth, run_id, forked_at) AS (
        SELECT ${threadId}, 0, NULL, NULL
        UNION
        SELECT
          json_extract(thread.payload_json, '$.forkedFrom.threadId'),
          lineage.depth + 1,
          json_extract(thread.payload_json, '$.forkedFrom.runId'),
          thread.created_at
        FROM orchestration_v2_projection_threads AS thread
        INNER JOIN lineage ON thread.thread_id = lineage.thread_id
        WHERE json_extract(thread.payload_json, '$.forkedFrom.type') = 'run'
          AND json_extract(thread.payload_json, '$.lineage.sideChat') IS NOT 1
          AND lineage.depth < ${MAX_FORK_LINEAGE_DEPTH}
      )
      SELECT
        lineage.thread_id AS "threadId",
        lineage.depth,
        lineage.forked_at AS "forkedAt",
        run.ordinal AS "runOrdinal",
        json_extract(source.payload_json, '$.historyOrigin') AS "historyOrigin"
      FROM lineage
      LEFT JOIN orchestration_v2_projection_runs AS run
        ON run.run_id = lineage.run_id AND run.thread_id = lineage.thread_id
      LEFT JOIN orchestration_v2_projection_threads AS source
        ON source.thread_id = lineage.thread_id
      ORDER BY lineage.depth
    `.pipe(
      Effect.map((rows) => {
        const lineage: Array<LineageThread> = [{ threadId, boundary: null }];
        for (const row of rows) {
          if (row.depth === 0 || lineage.some((entry) => entry.threadId === row.threadId)) continue;
          // The timeline inherits nothing past a fork whose run its source no longer has.
          if (row.runOrdinal === null || row.forkedAt === null) break;
          lineage.push({
            threadId: row.threadId as ThreadId,
            boundary: {
              runOrdinal: row.runOrdinal,
              forkedAt: row.forkedAt,
              runless: row.historyOrigin === "v1_import",
            },
          });
        }
        return lineage;
      }),
    );

  /**
   * Holds for a `message` row the lineage's timeline shows, as `ProjectionStore` bounds a fork:
   * an ancestor's runs through the fork's run, less runs rolled back before the fork.
   */
  const inLineage = (lineage: ReadonlyArray<LineageThread>) =>
    sql.or(
      lineage.map(({ threadId, boundary }) =>
        boundary === null
          ? sql`message.thread_id = ${threadId}`
          : sql`(
              message.thread_id = ${threadId}
              AND (
                (${boundary.runless ? 1 : 0} = 1 AND message.run_id IS NULL)
                OR EXISTS (
                  SELECT 1
                  FROM orchestration_v2_projection_runs AS inherited_run
                  WHERE inherited_run.run_id = message.run_id
                    AND inherited_run.thread_id = ${threadId}
                    AND inherited_run.ordinal <= ${boundary.runOrdinal}
                    AND NOT (
                      inherited_run.status = 'rolled_back'
                      AND COALESCE(inherited_run.completed_at < ${boundary.forkedAt}, 0)
                    )
                )
              )
            )`,
      ),
    );

  /** Current recordings (stale listening versions left out) of the lineage, or of one message. */
  const readRecordings = (lineage: ReadonlyArray<LineageThread>, messageId?: MessageId) =>
    sql<MessageSpeechRow & { readonly messageText: string | null }>`
      SELECT
        speech.message_id AS "messageId",
        speech.thread_id AS "threadId",
        speech.speech_id AS "speechId",
        speech.transcript,
        speech.mime_type AS "mimeType",
        speech.size_bytes AS "sizeBytes",
        speech.duration_ms AS "durationMs",
        speech.source_text_hash AS "sourceTextHash",
        speech.script_recipe_hash AS "scriptRecipeHash",
        speech.voice_id AS "voiceId",
        speech.tts_model AS "ttsModel",
        speech.origin,
        speech.created_at AS "createdAt",
        json_extract(message.payload_json, '$.text') AS "messageText"
      FROM fork_message_speech AS speech
      INNER JOIN orchestration_v2_projection_messages AS message
        ON message.message_id = speech.message_id
      INNER JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = speech.thread_id
        AND thread.deleted_at IS NULL
      WHERE speech.thread_id IN ${sql.in(lineage.map((entry) => entry.threadId))}
        AND ${inLineage(lineage)}
        ${messageId === undefined ? sql`` : sql`AND speech.message_id = ${messageId}`}
      ORDER BY speech.created_at, speech.message_id
    `.pipe(
      Effect.map((rows) =>
        rows
          .filter(
            (row) =>
              row.origin === "agent" ||
              (row.messageText !== null &&
                row.sourceTextHash === messageArtifactTextHash(row.messageText.trim())),
          )
          .map(toSynthesisResult),
      ),
    );

  const isPending = (messageId: string, lineage: ReadonlyArray<LineageThread>) => {
    const job = jobs.get(messageId);
    return job !== undefined && lineage.some((entry) => entry.threadId === job.threadId);
  };

  const readThread = Effect.fn("MessageSpeech.readThread")(function* (
    threadId: ThreadId,
    lineage: ReadonlyArray<LineageThread>,
  ) {
    const recordings = yield* readRecordings(lineage);
    const jobMessageIds = [...jobs.keys()].filter((messageId) => isPending(messageId, lineage));
    const pendingMessageIds =
      jobMessageIds.length === 0
        ? []
        : (yield* sql<{ readonly messageId: string }>`
            SELECT message.message_id AS "messageId"
            FROM orchestration_v2_projection_messages AS message
            WHERE message.message_id IN ${sql.in(jobMessageIds)} AND ${inLineage(lineage)}
          `).map((row) => MessageId.make(row.messageId));
    const summaries = yield* readThreadSummaries(
      sql,
      lineage.map((entry) => entry.threadId),
      inLineage(lineage),
    );
    const state: MessageSpeechThreadState = {
      threadId,
      recordings,
      pendingMessageIds,
      summaries,
    };
    return state;
  });

  const readMessage = Effect.fn("MessageSpeech.readMessage")(function* (
    threadId: ThreadId,
    lineage: ReadonlyArray<LineageThread>,
    messageId: MessageId,
  ) {
    // A source's message from after the fork point is not in this thread's timeline.
    const [message] = yield* sql<{ readonly inherited: number }>`
      SELECT ${inLineage(lineage)} AS inherited
      FROM orchestration_v2_projection_messages AS message
      WHERE message.message_id = ${messageId}
    `;
    if (message !== undefined && message.inherited === 0) return null;
    const [recording] = yield* readRecordings(lineage, messageId);
    const [summary] = yield* readThreadSummaries(
      sql,
      lineage.map((entry) => entry.threadId),
      inLineage(lineage),
      messageId,
    );
    const update: MessageSpeechThreadUpdate = {
      type: "message",
      threadId,
      messageId,
      ...(recording === undefined ? {} : { recording }),
      ...(summary === undefined ? {} : { summary }),
      pending: isPending(messageId, lineage),
    };
    return update;
  });

  const streamThread: MessageSpeechShape["streamThread"] = (threadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribed before the first read, so no change can fall in between.
        const subscription = yield* PubSub.subscribe(changes);
        const logFailure = (error: unknown) =>
          Effect.logWarning("message speech state read failed", { threadId, error }).pipe(
            Effect.as(null),
          );
        // Fixed once the fork exists; read once per subscription.
        const lineage = yield* readLineage(threadId).pipe(
          Effect.catch((error) =>
            logFailure(error).pipe(Effect.as([{ threadId, boundary: null } as const])),
          ),
        );
        // The whole state first; every later change is one message's entries.
        // A failed message read is retried by that message's next change, and
        // a reconnect starts again from a fresh whole state.
        const snapshot = readThread(threadId, lineage).pipe(
          Effect.map((state): MessageSpeechThreadUpdate => ({ type: "snapshot", state })),
          Effect.catch(logFailure),
        );
        return Stream.concat(
          Stream.fromEffect(snapshot),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((change) => lineage.some((entry) => entry.threadId === change.threadId)),
            Stream.mapEffect((change) =>
              readMessage(threadId, lineage, MessageId.make(change.messageId)).pipe(
                Effect.catch(logFailure),
              ),
            ),
          ),
        ).pipe(Stream.filter((update): update is MessageSpeechThreadUpdate => update !== null));
      }),
    );

  const attachAgentRecording: MessageSpeechShape["attachAgentRecording"] = Effect.fn(
    "MessageSpeech.attachAgentRecording",
  )(function* ({ threadId, messageId, recording }) {
    const prior = yield* findSpeechRow(messageId);
    // Gated on the message still living in its thread: a recording attached
    // after the thread's deletion (and purge) would otherwise outlive it.
    const stored = yield* sql`
      INSERT INTO fork_message_speech (
        message_id,
        thread_id,
        speech_id,
        transcript,
        mime_type,
        size_bytes,
        duration_ms,
        source_text_hash,
        script_recipe_hash,
        voice_id,
        tts_model,
        origin,
        created_at
      )
      SELECT
        ${messageId},
        ${threadId},
        ${recording.speechId},
        ${recording.transcript},
        ${recording.mimeType},
        ${recording.sizeBytes},
        ${recording.durationMs},
        ${messageArtifactTextHash(recording.transcript.trim())},
        NULL,
        ${recording.voiceId},
        ${recording.ttsModel},
        'agent',
        ${recording.createdAt}
      WHERE EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_messages AS message
        INNER JOIN orchestration_v2_projection_threads AS thread
          ON thread.thread_id = message.thread_id
          AND thread.deleted_at IS NULL
        WHERE message.message_id = ${messageId}
          AND message.thread_id = ${threadId}
      )
      ON CONFLICT(message_id) DO UPDATE SET
        thread_id = excluded.thread_id,
        speech_id = excluded.speech_id,
        transcript = excluded.transcript,
        mime_type = excluded.mime_type,
        size_bytes = excluded.size_bytes,
        duration_ms = excluded.duration_ms,
        source_text_hash = excluded.source_text_hash,
        script_recipe_hash = excluded.script_recipe_hash,
        voice_id = excluded.voice_id,
        tts_model = excluded.tts_model,
        origin = excluded.origin,
        created_at = excluded.created_at
      RETURNING message_id
    `.pipe(Effect.mapError(storageError));
    if (stored.length === 0) {
      return yield* new MessageSpeechError({ reason: "message_unavailable" });
    }
    if (prior !== undefined && prior.speechId !== recording.speechId) {
      yield* deleteSpeechFile(prior.speechId);
    }
    yield* publishChange(threadId, messageId);
  });

  const purgeDeletedThreads = Effect.gen(function* () {
    const speechIds = yield* sql<{ readonly speechId: string }>`
      SELECT speech.speech_id AS "speechId"
      FROM fork_message_speech AS speech
      INNER JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = speech.thread_id
      WHERE thread.deleted_at IS NOT NULL
    `;
    // Files first: a crash in between leaves rows that the next pass retries.
    yield* Effect.forEach(speechIds, (row) => deleteSpeechFile(row.speechId), { discard: true });
    yield* sql`
      DELETE FROM fork_message_speech WHERE thread_id IN (
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL
      )
    `;
    yield* sql`
      DELETE FROM fork_message_speech_scripts WHERE thread_id IN (
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL
      )
    `;
    yield* sql`
      DELETE FROM fork_message_summaries WHERE thread_id IN (
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL
      )
    `;
  }).pipe(Effect.mapError(storageError), Effect.withSpan("MessageSpeech.purgeDeletedThreads"));

  return MessageSpeech.of({
    synthesize,
    streamThread,
    refreshThread: publishChange,
    purgeDeletedThreads,
    attachAgentRecording,
  });
});

export const layer = Layer.effect(MessageSpeech, make);

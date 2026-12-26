import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  SpeechAudioMimeType,
  type MessageSpeechSynthesisResult,
  type MessageSpeechThreadState,
  type MessageSpeechThreadUpdate,
} from "@t3tools/contracts/voice";
import { messageArtifactTextHash } from "@t3tools/shared/messageArtifactIdentity";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import * as ServerConfig from "../config.ts";
import { isSpeechAudioMimeType, MP3_MIME_TYPE, speechFileExtension } from "./ttsTypes.ts";

export class MessageSpeechError extends Schema.TaggedError<MessageSpeechError>()(
  "MessageSpeechError",
  {
    reason: Schema.Literals(["message_unavailable", "storage_failed"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** What clients see of a `fork_message_speech` row. */
interface MessageSpeechRow {
  readonly messageId: string;
  readonly speechId: string;
  readonly transcript: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly durationMs: number | null;
  readonly createdAt: string;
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
   * The thread's voice replies now, then each changed message's recording. A fork also sees the
   * recordings of the messages it inherited from the threads it was forked from.
   */
  readonly streamThread: (threadId: ThreadId) => Stream.Stream<MessageSpeechThreadUpdate>;
  /**
   * Removes the recordings, audio files included, of every deleted thread and those left over
   * from Message listening (origin "user"). Idempotent; keyed on the projection's deletion mark,
   * so it also catches up after a crash.
   */
  readonly purge: Effect.Effect<void, MessageSpeechError>;
  /** Stores the agent's own recording as the message's speech. */
  readonly attachAgentRecording: (input: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly recording: AgentSpeechRecording;
  }) => Effect.Effect<void, MessageSpeechError>;
}

/** Agent voice replies: one recording per message in `fork_message_speech`. */
export class MessageSpeech extends Context.Service<MessageSpeech, MessageSpeechShape>()(
  "t3/voice/MessageSpeech",
) {}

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

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const serverConfig = yield* ServerConfig.ServerConfig;
  // Messages (with their owning thread) whose recording changed.
  const changes = yield* PubSub.unbounded<MessageSpeechChange>();
  const publishChange = (threadId: string, messageId: string) =>
    PubSub.publish(changes, { threadId, messageId }).pipe(Effect.asVoid);

  const resolveSpeechPath = (speechId: string, mimeType: SpeechAudioMimeType) =>
    resolveAttachmentRelativePath({
      attachmentsDir: serverConfig.attachmentsDir,
      relativePath: `${speechId}${speechFileExtension(mimeType)}`,
    });

  // Callers only hold the id, so both containers are removed; at most one exists.
  const deleteSpeechFile = (speechId: string) =>
    Effect.forEach(
      SpeechAudioMimeType.literals,
      (mimeType) => {
        const speechPath = resolveSpeechPath(speechId, mimeType);
        return speechPath === null ? Effect.void : fileSystem.remove(speechPath, { force: true });
      },
      { discard: true },
    );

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
          AND json_extract(thread.payload_json, '$.lineage.detachedSideChat') IS NOT 1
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

  /** Voice replies of the lineage, or of one message. */
  const readRecordings = (lineage: ReadonlyArray<LineageThread>, messageId?: MessageId) =>
    sql<MessageSpeechRow>`
      SELECT
        speech.message_id AS "messageId",
        speech.speech_id AS "speechId",
        speech.transcript,
        speech.mime_type AS "mimeType",
        speech.size_bytes AS "sizeBytes",
        speech.duration_ms AS "durationMs",
        speech.created_at AS "createdAt"
      FROM fork_message_speech AS speech
      INNER JOIN orchestration_v2_projection_messages AS message
        ON message.message_id = speech.message_id
      INNER JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = speech.thread_id
        AND thread.deleted_at IS NULL
      WHERE speech.thread_id IN ${sql.in(lineage.map((entry) => entry.threadId))}
        AND speech.origin = 'agent'
        AND ${inLineage(lineage)}
        ${messageId === undefined ? sql`` : sql`AND speech.message_id = ${messageId}`}
      ORDER BY speech.created_at, speech.message_id
    `.pipe(Effect.map((rows) => rows.map(toSynthesisResult)));

  const readThread = Effect.fn("MessageSpeech.readThread")(function* (
    threadId: ThreadId,
    lineage: ReadonlyArray<LineageThread>,
  ) {
    const state: MessageSpeechThreadState = {
      threadId,
      recordings: yield* readRecordings(lineage),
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
    const update: MessageSpeechThreadUpdate = {
      type: "message",
      threadId,
      messageId,
      ...(recording === undefined ? {} : { recording }),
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
        // The whole state first; every later change is one message's recording.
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
    const [prior] = yield* sql<{ readonly speechId: string }>`
      SELECT speech_id AS "speechId" FROM fork_message_speech WHERE message_id = ${messageId}
    `.pipe(Effect.mapError(storageError));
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
      yield* deleteSpeechFile(prior.speechId).pipe(Effect.ignore);
    }
    yield* publishChange(threadId, messageId);
  });

  const purge = Effect.gen(function* () {
    const expired = sql`(
      origin = 'user'
      OR thread_id IN (
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL
      )
    )`;
    const speechIds = yield* sql<{ readonly speechId: string }>`
      SELECT speech_id AS "speechId" FROM fork_message_speech WHERE ${expired}
    `;
    // File first: a crash or a file that cannot be removed leaves its row for the next pass.
    yield* Effect.forEach(
      speechIds,
      ({ speechId }) =>
        deleteSpeechFile(speechId).pipe(
          Effect.matchEffect({
            onFailure: (error) =>
              Effect.logWarning("message speech file could not be removed", { speechId, error }),
            onSuccess: () => sql`DELETE FROM fork_message_speech WHERE speech_id = ${speechId}`,
          }),
        ),
      { discard: true },
    );
  }).pipe(Effect.mapError(storageError), Effect.withSpan("MessageSpeech.purge"));

  return MessageSpeech.of({ streamThread, purge, attachAgentRecording });
});

export const layer = Layer.effect(MessageSpeech, make);

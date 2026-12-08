import * as Schema from "effect/Schema";

import { SpeechStyleInstructions, SpeechSynthesisProvider } from "./readAloud.ts";
import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const VOICE_TRANSCRIPTION_MAX_DURATION_MS = 3 * 60 * 1_000;
export const VOICE_TRANSCRIPTION_MIN_DURATION_MS = 100;
export const VOICE_TRANSCRIPTION_MAX_BYTES = 6 * 1_024 * 1_024;
const VOICE_TRANSCRIPTION_MAX_DATA_URL_CHARS =
  Math.ceil(VOICE_TRANSCRIPTION_MAX_BYTES / 3) * 4 + 128;

export const VoiceAudioMimeType = Schema.Literals([
  "audio/mp4",
  "audio/webm",
  "audio/ogg",
  "audio/mpeg",
  "audio/wav",
]);
export type VoiceAudioMimeType = typeof VoiceAudioMimeType.Type;

export const VoiceTranscriptionRequest = Schema.Struct({
  mimeType: VoiceAudioMimeType,
  dataUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(VOICE_TRANSCRIPTION_MAX_DATA_URL_CHARS)),
  durationMs: NonNegativeInt.check(
    Schema.isGreaterThanOrEqualTo(VOICE_TRANSCRIPTION_MIN_DURATION_MS),
  ).check(Schema.isLessThanOrEqualTo(VOICE_TRANSCRIPTION_MAX_DURATION_MS)),
  sizeBytes: NonNegativeInt.check(Schema.isLessThanOrEqualTo(VOICE_TRANSCRIPTION_MAX_BYTES)),
});
export type VoiceTranscriptionRequest = typeof VoiceTranscriptionRequest.Type;

export const VoiceTranscriptionResult = Schema.Struct({
  text: TrimmedNonEmptyString,
  languageCode: Schema.optionalKey(TrimmedNonEmptyString),
});
export type VoiceTranscriptionResult = typeof VoiceTranscriptionResult.Type;

/**
 * The voice a server-made recording (message listening, agent voice replies) is
 * synthesized with: a Read aloud choice from Settings → Voice. An empty model or voice
 * means the provider's default.
 */
export const RecordingVoice = Schema.Struct({
  provider: SpeechSynthesisProvider,
  model: Schema.String.check(Schema.isMaxLength(160)),
  voice: Schema.String.check(Schema.isMaxLength(160)),
  language: Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(16)),
  instructions: Schema.optionalKey(SpeechStyleInstructions),
});
export type RecordingVoice = typeof RecordingVoice.Type;

/**
 * Container a recording is stored and served in. New recordings are MP3; older ones from
 * OpenRouter's Gemini route were stored as WAV.
 */
export const SpeechAudioMimeType = Schema.Literals(["audio/mpeg", "audio/wav"]);
export type SpeechAudioMimeType = typeof SpeechAudioMimeType.Type;

/**
 * Extension a recording is stored under and named with in its asset URL.
 * Native players pick the decoder from this suffix, so clients must derive
 * it from the MIME type rather than assume `.mp3`.
 */
export const speechAudioFileExtension = (mimeType: SpeechAudioMimeType): ".mp3" | ".wav" =>
  mimeType === "audio/wav" ? ".wav" : ".mp3";

export const MESSAGE_SPEECH_MAX_SOURCE_CHARS = 40_000;
export const MESSAGE_SPEECH_MAX_SCRIPT_CHARS = 40_000;
export const MESSAGE_SUMMARY_MAX_SOURCE_CHARS = 120_000;
export const MESSAGE_SUMMARY_MAX_TEXT_CHARS = 12_000;

/**
 * Who produced a message's speech artifact. "user" is the on-demand listening
 * version a client requested; "agent" is a recording the agent staged itself
 * through the voice_reply MCP tool. Agent recordings are presented as the
 * primary form of the message; user ones stay an opt-in secondary artifact.
 */
export const MessageSpeechOrigin = Schema.Literals(["user", "agent"]);
export type MessageSpeechOrigin = typeof MessageSpeechOrigin.Type;

export const MessageSpeechFailureReason = Schema.Literals([
  "unavailable",
  "message_unavailable",
  "source_too_long",
  "script_failed",
  "provider_failed",
  // The speech vendor refused the request because the account's character
  // quota is used up; retrying cannot help until credits are added or reset.
  "provider_quota_exceeded",
  "storage_failed",
]);
export type MessageSpeechFailureReason = typeof MessageSpeechFailureReason.Type;

export const MessageSpeechSynthesisRequest = Schema.Struct({
  messageId: MessageId,
  /** The requesting device's Read aloud voice; absent uses the environment's last one. */
  voice: Schema.optionalKey(RecordingVoice),
});
export type MessageSpeechSynthesisRequest = typeof MessageSpeechSynthesisRequest.Type;

export const MessageSpeechSynthesisResult = Schema.Struct({
  messageId: MessageId,
  speechId: TrimmedNonEmptyString,
  transcript: TrimmedNonEmptyString.check(Schema.isMaxLength(MESSAGE_SPEECH_MAX_SCRIPT_CHARS)),
  mimeType: SpeechAudioMimeType,
  sizeBytes: NonNegativeInt,
  // Playable length, so the player can show the total before the audio
  // loads. Optional: recordings persisted before it was recorded have none.
  durationMs: Schema.optional(NonNegativeInt),
  // Optional so payloads persisted before agent voice replies still decode;
  // absent means "user".
  origin: Schema.optional(MessageSpeechOrigin),
  createdAt: IsoDateTime,
});
export type MessageSpeechSynthesisResult = typeof MessageSpeechSynthesisResult.Type;

export const AGENT_VOICE_REPLY_MAX_SCRIPT_CHARS = 10_000;

/**
 * Speech metadata on an assistant-message completion. The audio is written to the attachments
 * directory as `<speechId>.mp3` or `.wav` before the command is dispatched; the event stream only
 * ever sees metadata.
 */
const MessageSpeechAttachmentBase = {
  speechId: TrimmedNonEmptyString,
  transcript: TrimmedNonEmptyString.check(Schema.isMaxLength(MESSAGE_SPEECH_MAX_SCRIPT_CHARS)),
  mimeType: SpeechAudioMimeType,
  sizeBytes: NonNegativeInt,
  // Optional keeps events persisted before the field was recorded replayable.
  durationMs: Schema.optional(NonNegativeInt),
  sourceTextHash: TrimmedNonEmptyString,
  voiceId: TrimmedNonEmptyString,
  ttsModel: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
} as const;

export const MessageSpeechAttachment = Schema.Union([
  Schema.Struct({
    ...MessageSpeechAttachmentBase,
    origin: Schema.Literal("user"),
    scriptRecipeHash: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    ...MessageSpeechAttachmentBase,
    origin: Schema.Literal("agent"),
    // Agent voice replies do not use the listening-version script recipe.
    // Optional keeps their existing persisted events replayable.
    scriptRecipeHash: Schema.optional(TrimmedNonEmptyString),
  }),
]);
export type MessageSpeechAttachment = typeof MessageSpeechAttachment.Type;

export const AgentVoiceReplyInput = Schema.Struct({
  script: TrimmedNonEmptyString.check(Schema.isMaxLength(AGENT_VOICE_REPLY_MAX_SCRIPT_CHARS)),
});
export type AgentVoiceReplyInput = typeof AgentVoiceReplyInput.Type;

export const AgentVoiceReplyResult = Schema.Struct({
  status: Schema.Literal("staged"),
  transcriptChars: NonNegativeInt,
  audioSizeBytes: NonNegativeInt,
});
export type AgentVoiceReplyResult = typeof AgentVoiceReplyResult.Type;

export class AgentVoiceReplyError extends Schema.TaggedError<AgentVoiceReplyError>()(
  "AgentVoiceReplyError",
  {
    // turn_unavailable: the thread has no identifiable active turn, or the
    // active turn changed while the recording was being synthesized (the turn
    // was steered or aborted), so the recording has no turn to attach to.
    reason: Schema.Literals([
      "unavailable",
      "empty_script",
      "script_too_long",
      "turn_unavailable",
      "provider_failed",
      "provider_quota_exceeded",
      "storage_failed",
    ]),
  },
) {
  /** The tool error text the agent sees, so it can tell the user what went wrong. */
  override get message(): string {
    switch (this.reason) {
      case "unavailable":
        return "Voice replies are not configured on this server.";
      case "empty_script":
        return "The script is empty.";
      case "script_too_long":
        return "The script is too long for one recording. Shorten it.";
      case "turn_unavailable":
        return "There is no active turn to attach the recording to.";
      case "provider_failed":
        return "The speech provider could not synthesize the recording. Reply in text instead.";
      case "provider_quota_exceeded":
        return "The speech provider refused the request: the account's quota or credits are used up. Do not retry; tell the user in your written reply.";
      case "storage_failed":
        return "The recording could not be stored on the server.";
    }
  }
}

export const MessageSummaryRequest = Schema.Struct({
  messageId: MessageId,
});
export type MessageSummaryRequest = typeof MessageSummaryRequest.Type;

export const MessageSummaryResult = Schema.Struct({
  messageId: MessageId,
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(MESSAGE_SUMMARY_MAX_TEXT_CHARS)),
  createdAt: IsoDateTime,
});
export type MessageSummaryResult = typeof MessageSummaryResult.Type;

/**
 * A stored summary as thread state carries it. `sourceTextHash` is the
 * messageArtifactTextHash of the trimmed text it summarizes, so a client can
 * drop it as soon as the message text it shows differs.
 */
export const MessageSummaryThreadEntry = Schema.Struct({
  ...MessageSummaryResult.fields,
  sourceTextHash: TrimmedNonEmptyString,
});
export type MessageSummaryThreadEntry = typeof MessageSummaryThreadEntry.Type;

export const MessageSpeechThreadInput = Schema.Struct({
  threadId: ThreadId,
});
export type MessageSpeechThreadInput = typeof MessageSpeechThreadInput.Type;

/**
 * A thread's listening state as the server owns it: every current recording
 * and stored summary (stale ones, whose message text changed since, are left
 * out) and the messages whose listening version is being prepared right now.
 * Every connected client shows the same state.
 */
export const MessageSpeechThreadState = Schema.Struct({
  threadId: ThreadId,
  recordings: Schema.Array(MessageSpeechSynthesisResult),
  pendingMessageIds: Schema.Array(MessageId),
  summaries: Schema.Array(MessageSummaryThreadEntry),
});
export type MessageSpeechThreadState = typeof MessageSpeechThreadState.Type;

/**
 * What a listening-state subscription streams: the whole state first (again
 * after every reconnect), then one message's changed entries at a time. A
 * missing `recording` or `summary` means the message has none now.
 */
export const MessageSpeechThreadUpdate = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    state: MessageSpeechThreadState,
  }),
  Schema.Struct({
    type: Schema.Literal("message"),
    threadId: ThreadId,
    messageId: MessageId,
    recording: Schema.optional(MessageSpeechSynthesisResult),
    summary: Schema.optional(MessageSummaryThreadEntry),
    pending: Schema.Boolean,
  }),
]);
export type MessageSpeechThreadUpdate = typeof MessageSpeechThreadUpdate.Type;

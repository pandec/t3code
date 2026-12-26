import * as Schema from "effect/Schema";

import { SpeechStyleInstructions, SpeechSynthesisProvider } from "./readAloud.ts";
import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/**
 * The voice agent voice replies are synthesized with: a Read aloud choice from Settings → Voice.
 * An empty model or voice means the provider's default.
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

export const MESSAGE_SPEECH_MAX_SCRIPT_CHARS = 40_000;

export const MessageSpeechSynthesisResult = Schema.Struct({
  messageId: MessageId,
  speechId: TrimmedNonEmptyString,
  transcript: TrimmedNonEmptyString.check(Schema.isMaxLength(MESSAGE_SPEECH_MAX_SCRIPT_CHARS)),
  mimeType: SpeechAudioMimeType,
  sizeBytes: NonNegativeInt,
  // Playable length, so the player can show the total before the audio
  // loads. Optional: recordings persisted before it was recorded have none.
  durationMs: Schema.optional(NonNegativeInt),
  createdAt: IsoDateTime,
});
export type MessageSpeechSynthesisResult = typeof MessageSpeechSynthesisResult.Type;

export const AGENT_VOICE_REPLY_MAX_SCRIPT_CHARS = 10_000;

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

export const MessageSpeechThreadInput = Schema.Struct({
  threadId: ThreadId,
});
export type MessageSpeechThreadInput = typeof MessageSpeechThreadInput.Type;

/** A thread's agent voice replies as the server owns them. */
export const MessageSpeechThreadState = Schema.Struct({
  threadId: ThreadId,
  recordings: Schema.Array(MessageSpeechSynthesisResult),
});
export type MessageSpeechThreadState = typeof MessageSpeechThreadState.Type;

/**
 * The whole state first (again after every reconnect), then one changed message at a time. A
 * missing `recording` means the message has none now.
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
  }),
]);
export type MessageSpeechThreadUpdate = typeof MessageSpeechThreadUpdate.Type;

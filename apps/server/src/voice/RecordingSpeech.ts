import type { SpeechSynthesisError } from "@t3tools/contracts/readAloud";
import type {
  ServerSettings,
  ServerSettingsError,
  VoiceSettings,
} from "@t3tools/contracts/settings";
import type { RecordingVoice, SpeechAudioMimeType } from "@t3tools/contracts/voice";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as CloudSpeech from "../speech/CloudSpeech.ts";
import * as LocalSpeechSynthesis from "../speech/LocalSpeechSynthesis.ts";
import { appendSpeechAudio, splitSpeechText } from "./speechChunks.ts";
import { MP3_MIME_TYPE } from "./ttsTypes.ts";

/**
 * How many pieces of one script hosted providers synthesize side by side. The ceiling is the
 * vendor's rate limit; four kept a 3,000-character Gemini script under 30 seconds.
 */
const HOSTED_PIECE_CONCURRENCY = 4;

/**
 * How long a hosted piece may go without audio. Live Read aloud gives up after 30 seconds; a
 * recording has its job's whole budget, and some models send nothing until a piece is spoken.
 */
const RECORDING_STALL_TIMEOUT = "2 minutes";

/** Longest script one recording takes, so a long one still finishes within the job timeout. */
export const RECORDING_MAX_SCRIPT_CHARS = 20_000;

/** The secret store name of the fork's former OpenRouter speech key. */
export const LEGACY_OPENROUTER_TTS_SECRET_NAME = "openrouter-tts-api-key";
/** Where that key stays when Settings → Voice already held a different one. */
export const LEGACY_OPENROUTER_TTS_BACKUP_SECRET_NAME = "openrouter-tts-api-key-unused";

const LEGACY_DEFAULTS = {
  openrouter: { model: "google/gemini-3.1-flash-tts-preview", voice: "Kore" },
  elevenlabs: { model: "eleven_flash_v2_5", voice: "JBFqnCBsd6RMkjVDRZzb" },
} as const;

/** `quota_exceeded`: the provider reports a usage limit, so retrying now cannot help. */
export class RecordingSpeechError extends Schema.TaggedError<RecordingSpeechError>()(
  "RecordingSpeechError",
  { reason: Schema.Literals(["unavailable", "provider_failed", "provider_quota_exceeded"]) },
) {}

const recordingError = (error: SpeechSynthesisError | ServerSettingsError) => {
  if (error._tag === "ServerSettingsError") {
    return new RecordingSpeechError({ reason: "unavailable" });
  }
  switch (error.reason) {
    case "missing-key":
    case "unreadable-key":
    case "model-unavailable":
    case "missing-model":
      return new RecordingSpeechError({ reason: "unavailable" });
    case "rate-limit":
      return new RecordingSpeechError({ reason: "provider_quota_exceeded" });
    default:
      return new RecordingSpeechError({ reason: "provider_failed" });
  }
};

/**
 * How a recording names its voice. The vendor is part of the model so a cache hit for one
 * provider's model never serves another's audio, and a set language is part of the voice.
 */
export const recordingVoiceIdentity = (voice: RecordingVoice) => ({
  ttsModel: `${voice.provider}:${voice.model || "default"}`,
  voiceId: `${voice.voice || "default"}${voice.language === "auto" ? "" : `@${voice.language}`}`,
});

/** Equal for requests that produce the same recording. */
export const recordingVoiceKey = (voice: RecordingVoice) =>
  JSON.stringify([
    voice.provider,
    voice.model,
    voice.voice,
    voice.language,
    voice.instructions?.trim() ?? "",
  ]);

/** The voice a fork profile from before Settings → Voice resolved to. */
const legacyRecordingVoice = (voice: VoiceSettings): RecordingVoice | null => {
  const profile = voice.agentReplyTts ?? voice.tts;
  if (profile === undefined || profile === null) return null;
  const provider = profile.provider === "elevenlabs" ? "elevenlabs" : "openrouter";
  const instructions = profile.instructions?.trim().slice(0, 1_000);
  return {
    provider,
    model: profile.modelId?.trim() || LEGACY_DEFAULTS[provider].model,
    voice: profile.voiceId?.trim() || LEGACY_DEFAULTS[provider].voice,
    language: "auto",
    ...(instructions ? { instructions } : {}),
  };
};

export interface RecordedSpeech {
  readonly bytes: Uint8Array;
  readonly mimeType: SpeechAudioMimeType;
}

export interface RecordingSpeechShape {
  /**
   * Whether listening can run with `settings`: a hosted provider has a key, the last voice is
   * local, or a local model is installed.
   */
  readonly available: (settings: ServerSettings) => Effect.Effect<boolean>;
  /** Emits when `available` may change without a settings change: a local model install. */
  readonly availabilityChanges: Stream.Stream<void>;
  /** The voice agent replies use: that of the last listening request here. */
  readonly replyVoice: Effect.Effect<RecordingVoice | null>;
  /** Whether `voice` can synthesize here: a local model, or a hosted provider with a key. */
  readonly usable: (voice: RecordingVoice) => Effect.Effect<boolean>;
  /** Keeps `voice` for agent replies. */
  readonly remember: (voice: RecordingVoice) => Effect.Effect<void>;
  /** One MP3 recording; long scripts are split and synthesized in parallel. */
  readonly synthesize: (
    voice: RecordingVoice,
    text: string,
  ) => Effect.Effect<RecordedSpeech, RecordingSpeechError>;
}

/**
 * Server-made recordings (message listening, agent voice replies) through the Read aloud
 * providers and keys of Settings → Voice.
 */
export class RecordingSpeech extends Context.Service<RecordingSpeech, RecordingSpeechShape>()(
  "t3/voice/RecordingSpeech",
) {}

export const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const cloud = yield* CloudSpeech.CloudSpeech;
  const local = yield* LocalSpeechSynthesis.LocalSpeechSynthesis;
  const secrets = yield* ServerSecretStore.ServerSecretStore;

  // Once: the fork's own OpenRouter key moves to Settings → Voice unless a key is saved
  // there, and the fork's speech profile becomes the voice agent replies use.
  yield* Effect.gen(function* () {
    const legacyKey = (yield* secrets.get(LEGACY_OPENROUTER_TTS_SECRET_NAME)).pipe(
      Option.map((bytes) => new TextDecoder().decode(bytes).trim()),
      Option.filter((key) => key.length > 0),
    );
    const current = yield* settings.getSettings;
    const saved = current.cloudSpeechCredentials.openrouter;
    if (Option.isSome(legacyKey) && !saved) {
      yield* cloud.setKey("openrouter", Redacted.make(legacyKey.value));
    }
    if (current.voice.speech === null) {
      const seeded =
        legacyRecordingVoice(current.voice) ??
        (Option.isSome(legacyKey)
          ? { provider: "openrouter" as const, ...LEGACY_DEFAULTS.openrouter, language: "auto" }
          : null);
      if (seeded !== null) yield* settings.updateSettings({ voice: { speech: seeded } });
    }
    if (Option.isSome(legacyKey)) {
      // A different key saved there wins; the fork's is kept under a name nothing reads, so it
      // is neither lost nor applied later.
      if (saved && saved !== legacyKey.value) {
        yield* secrets.set(
          LEGACY_OPENROUTER_TTS_BACKUP_SECRET_NAME,
          new TextEncoder().encode(legacyKey.value),
        );
      }
      yield* secrets.remove(LEGACY_OPENROUTER_TTS_SECRET_NAME);
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not migrate the fork's speech settings.", { cause }),
    ),
  );

  const replyVoice = settings.getSettings.pipe(
    Effect.map((value) => value.voice.speech),
    Effect.orElseSucceed(() => null),
  );

  const available = (value: ServerSettings) => {
    const { xai, openrouter, elevenlabs } = value.cloudSpeechCredentials;
    return xai || openrouter || elevenlabs || value.voice.speech?.provider === "local"
      ? Effect.succeed(true)
      : local.catalog.pipe(
          Effect.map((catalog) =>
            catalog.models.some((model) => model.install?.state === "installed"),
          ),
        );
  };

  const usable = ({ provider }: RecordingVoice) =>
    provider === "local"
      ? Effect.succeed(true)
      : settings.getSettings.pipe(
          Effect.map((value) => Boolean(value.cloudSpeechCredentials[provider])),
          Effect.orElseSucceed(() => false),
        );

  const remember = (voice: RecordingVoice) =>
    replyVoice.pipe(
      Effect.flatMap((stored) =>
        stored !== null && recordingVoiceKey(stored) === recordingVoiceKey(voice)
          ? Effect.void
          : settings.updateSettings({ voice: { speech: voice } }).pipe(Effect.asVoid),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not store the voice for agent replies.", { cause }),
      ),
    );

  const synthesize: RecordingSpeechShape["synthesize"] = Effect.fn("RecordingSpeech.synthesize")(
    function* (voice, text) {
      const { provider } = voice;
      const model =
        voice.model ||
        (provider === "local"
          ? (yield* local.catalog).defaultModel
          : (yield* cloud.synthesisModels(provider)).defaultModel);
      const instructions = voice.instructions?.trim();
      const pieces = splitSpeechText(text);
      const recordPiece = (piece: string) => {
        const request = {
          text: piece,
          model,
          voice: voice.voice,
          speed: 1,
          language: voice.language,
          ...(instructions ? { instructions } : {}),
        };
        return (
          provider === "local"
            ? local.stream(request)
            : cloud.stream(provider, request, RECORDING_STALL_TIMEOUT)
        ).pipe(
          Stream.filter((part): part is Uint8Array => part instanceof Uint8Array),
          Stream.runCollect,
          Effect.map(joinBytes),
        );
      };
      // Local models share this machine's CPU, so their pieces gain nothing from running at once.
      const recorded = yield* Effect.forEach(pieces, recordPiece, {
        concurrency: provider === "local" ? 1 : HOSTED_PIECE_CONCURRENCY,
      });
      const bytes = recorded.reduce<Uint8Array>(
        (joined, piece) => (joined.byteLength === 0 ? piece : appendSpeechAudio(joined, piece)),
        new Uint8Array(0),
      );
      if (bytes.byteLength === 0) {
        return yield* new RecordingSpeechError({ reason: "provider_failed" });
      }
      return { bytes, mimeType: MP3_MIME_TYPE };
    },
    Effect.catchTags({
      SpeechSynthesisError: (error) =>
        Effect.logWarning("Recording synthesis failed.", { reason: error.reason }).pipe(
          Effect.andThen(Effect.fail(recordingError(error))),
        ),
      ServerSettingsError: (error) => Effect.fail(recordingError(error)),
    }),
  );

  return RecordingSpeech.of({
    available,
    availabilityChanges: local.installChanges,
    replyVoice,
    usable,
    remember,
    synthesize,
  });
});

function joinBytes(chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  const joined = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.byteLength;
  }
  return joined;
}

export const layer = Layer.effect(RecordingSpeech, make);

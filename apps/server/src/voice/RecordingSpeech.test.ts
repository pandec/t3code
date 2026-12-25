import { assert, it } from "@effect/vitest";
import { EMPTY_SPEECH_SYNTHESIS_CATALOG } from "@t3tools/contracts/readAloud";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as CloudSpeech from "../speech/CloudSpeech.ts";
import * as LocalSpeechSynthesis from "../speech/LocalSpeechSynthesis.ts";
import {
  LEGACY_OPENROUTER_TTS_BACKUP_SECRET_NAME,
  LEGACY_OPENROUTER_TTS_SECRET_NAME,
  make,
} from "./RecordingSpeech.ts";

const makeHarness = Effect.fn("makeHarness")(function* (input: {
  readonly settings: ServerSettings;
  readonly legacyKey?: string;
  readonly localInstalled?: boolean;
}) {
  const settings = yield* Ref.make(input.settings);
  const secrets = yield* Ref.make(
    new Map(
      input.legacyKey === undefined
        ? []
        : [[LEGACY_OPENROUTER_TTS_SECRET_NAME, new TextEncoder().encode(input.legacyKey)]],
    ),
  );
  const keys = yield* Ref.make<ReadonlyArray<string>>([]);
  const stallTimeouts = yield* Ref.make<ReadonlyArray<unknown>>([]);
  const inFlight = yield* Ref.make({ now: 0, max: 0 });
  // The first piece finishes only once another runs beside it, so it also finishes last.
  const overlapped = yield* Deferred.make<void>();
  const layer = Layer.mergeAll(
    Layer.mock(ServerSettingsService)({
      getSettings: Ref.get(settings),
      updateSettings: (patch) =>
        Ref.updateAndGet(settings, (current) => applyServerSettingsPatch(current, patch)),
    }),
    Layer.mock(ServerSecretStore.ServerSecretStore)({
      set: (name, value) =>
        Ref.update(secrets, (map) => new Map(map).set(name, Uint8Array.from(value))),
      get: (name) =>
        Ref.get(secrets).pipe(Effect.map((map) => Option.fromNullishOr(map.get(name)))),
      remove: (name) =>
        Ref.update(secrets, (map) => {
          const next = new Map(map);
          next.delete(name);
          return next;
        }),
    }),
    Layer.mock(CloudSpeech.CloudSpeech)({
      setKey: (provider, key) =>
        Ref.update(keys, (stored) => [
          ...stored,
          `${provider}:${key !== null && Redacted.isRedacted(key) ? Redacted.value(key) : ""}`,
        ]),
      synthesisModels: () => Effect.die("unused"),
      stream: (_provider, request, stallTimeout) =>
        Stream.fromEffect(
          Ref.update(stallTimeouts, (seen) => [...seen, stallTimeout]).pipe(
            Effect.andThen(
              Ref.updateAndGet(inFlight, ({ now, max }) => ({
                now: now + 1,
                max: Math.max(max, now + 1),
              })),
            ),
            Effect.tap(({ now }) =>
              now > 1 ? Deferred.succeed(overlapped, undefined) : Effect.void,
            ),
            Effect.andThen(request.text.startsWith("A") ? Deferred.await(overlapped) : Effect.void),
            Effect.andThen(Ref.update(inFlight, ({ now, max }) => ({ now: now - 1, max }))),
            Effect.as(new TextEncoder().encode(`[${request.text}]`)),
          ),
        ),
    }),
    Layer.mock(LocalSpeechSynthesis.LocalSpeechSynthesis)({
      installChanges: Stream.empty,
      catalog: Effect.succeed({
        ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
        models: [
          {
            id: "local-voice",
            name: "Local voice",
            voices: [],
            install: { state: input.localInstalled ? "installed" : "downloadable", size: 1 },
          },
        ],
      }),
    }),
  );
  const service = yield* make.pipe(Effect.provide(layer));
  return { service, settings, secrets, keys, inFlight, stallTimeouts };
});

it.effect("moves the fork's OpenRouter key and profile to Settings → Voice once", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        voice: {
          ...DEFAULT_SERVER_SETTINGS.voice,
          tts: { provider: "openrouter", voiceId: "Puck" },
        },
      },
      legacyKey: " sk-or-fork ",
    });

    assert.deepEqual(yield* Ref.get(harness.keys), ["openrouter:sk-or-fork"]);
    assert.deepEqual((yield* Ref.get(harness.settings)).voice, {
      speech: {
        provider: "openrouter",
        model: "google/gemini-3.1-flash-tts-preview",
        voice: "Puck",
        language: "auto",
      },
      enableAgentVoiceReplies: true,
    });
    assert.equal((yield* Ref.get(harness.secrets)).size, 0);
  }),
);

it.effect("keeps a different saved key and sets the fork's aside where nothing reads it", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        cloudSpeechCredentials: {
          ...DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials,
          openrouter: "sk-or-upstream",
        },
      },
      legacyKey: "sk-or-fork",
    });

    assert.deepEqual(yield* Ref.get(harness.keys), []);
    assert.equal((yield* Ref.get(harness.settings)).voice.speech?.provider, "openrouter");
    // The fork's key is kept under a name nothing reads, so clearing the saved key later
    // cannot bring it back.
    assert.deepEqual(
      [...(yield* Ref.get(harness.secrets)).entries()].map(([name, value]) => [
        name,
        new TextDecoder().decode(value),
      ]),
      [[LEGACY_OPENROUTER_TTS_BACKUP_SECRET_NAME, "sk-or-fork"]],
    );
  }),
);

it.effect("drops the fork's key when Settings → Voice already holds the same one", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        cloudSpeechCredentials: {
          ...DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials,
          openrouter: "sk-or-same",
        },
      },
      legacyKey: "sk-or-same",
    });

    assert.deepEqual(yield* Ref.get(harness.keys), []);
    assert.equal((yield* Ref.get(harness.secrets)).size, 0);
  }),
);

it.effect("offers listening with an installed local model and no hosted keys", () =>
  Effect.gen(function* () {
    const without = yield* makeHarness({ settings: DEFAULT_SERVER_SETTINGS });
    assert.isFalse(yield* without.service.available(DEFAULT_SERVER_SETTINGS));
    const installed = yield* makeHarness({
      settings: DEFAULT_SERVER_SETTINGS,
      localInstalled: true,
    });
    assert.isTrue(yield* installed.service.available(DEFAULT_SERVER_SETTINGS));
  }),
);

it.effect("synthesizes long scripts in parallel pieces joined in script order", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({ settings: DEFAULT_SERVER_SETTINGS });
    const paragraphs = ["A", "B", "C", "D"].map((letter) => `${letter}${"x".repeat(500)}.`);

    const recorded = yield* harness.service.synthesize(
      { provider: "openrouter", model: "google/gemini-tts", voice: "Kore", language: "auto" },
      paragraphs.join("\n\n"),
    );

    const text = new TextDecoder().decode(recorded.bytes);
    assert.deepEqual(
      [...text.matchAll(/\[([A-D])/g)].map((match) => match[1]),
      ["A", "B", "C", "D"],
    );
    assert.equal(recorded.mimeType, "audio/mpeg");
    assert.isAbove((yield* Ref.get(harness.inFlight)).max, 1);
    // Recordings wait longer for a slow piece than live Read aloud does.
    assert.deepEqual(yield* Ref.get(harness.stallTimeouts), [
      "2 minutes",
      "2 minutes",
      "2 minutes",
      "2 minutes",
    ]);
  }),
);

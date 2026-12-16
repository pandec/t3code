import * as Layer from "effect/Layer";

import * as CloudSpeech from "../src/speech/CloudSpeech.ts";
import * as LocalSpeechSynthesis from "../src/speech/LocalSpeechSynthesis.ts";
import * as SpeechModelStore from "../src/speech/SpeechModelStore.ts";
import * as RecordingSpeech from "../src/voice/RecordingSpeech.ts";

export const layerRecordingSpeech = RecordingSpeech.layer.pipe(
  Layer.provide(CloudSpeech.layer),
  Layer.provide(LocalSpeechSynthesis.layer.pipe(Layer.provide(SpeechModelStore.layer))),
);

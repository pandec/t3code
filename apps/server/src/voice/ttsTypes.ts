import { SpeechAudioMimeType, speechAudioFileExtension } from "@t3tools/contracts/voice";
import * as Schema from "effect/Schema";

export const isSpeechAudioMimeType = Schema.is(SpeechAudioMimeType);

export const MP3_MIME_TYPE: SpeechAudioMimeType = "audio/mpeg";

export const speechFileExtension = speechAudioFileExtension;

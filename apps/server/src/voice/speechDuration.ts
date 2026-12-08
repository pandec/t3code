import { readMp3FrameHeader, stripLeadingId3v2Tag } from "./speechChunks.ts";

/**
 * Bit rate assumed when the first MP3 frame cannot be read. ElevenLabs is
 * asked for `mp3_44100_128` outright, so this only matters for a stream
 * that does not start with a frame header.
 */
const MP3_FALLBACK_BIT_RATE = 128_000;

/**
 * Playable length from the bytes, so clients show it before the audio loads. MP3 assumes
 * constant bit rate from the first frame, as the join helper does. The player corrects the
 * clock once the file loads.
 */
export function estimateSpeechDurationMs(bytes: Uint8Array): number {
  const audio = stripLeadingId3v2Tag(bytes);
  const bitRate = readMp3FrameHeader(audio)?.bitRate ?? MP3_FALLBACK_BIT_RATE;
  return Math.round((audio.byteLength * 8 * 1000) / bitRate);
}

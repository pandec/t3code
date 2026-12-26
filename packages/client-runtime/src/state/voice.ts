import type { MessageId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type {
  MessageSpeechSynthesisResult,
  MessageSpeechThreadUpdate,
} from "@t3tools/contracts/voice";
import * as Stream from "effect/Stream";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcSubscriptionAtomFamily } from "./runtime.ts";

const MESSAGE_SPEECH_THREAD_IDLE_TTL_MS = 30_000;

/** A thread's agent voice replies by message. */
export type MessageSpeechThreadView = ReadonlyMap<MessageId, MessageSpeechSynthesisResult>;

/**
 * Folds one streamed update into the view: a snapshot replaces it, a message
 * update replaces that message's recording. Null until the first snapshot.
 */
export const applyMessageSpeechThreadUpdate = (
  view: MessageSpeechThreadView | null,
  update: MessageSpeechThreadUpdate,
): MessageSpeechThreadView | null => {
  if (update.type === "snapshot") {
    return new Map(update.state.recordings.map((recording) => [recording.messageId, recording]));
  }
  if (view === null) return null;
  const next = new Map(view);
  if (update.recording === undefined) next.delete(update.messageId);
  else next.set(update.messageId, update.recording);
  return next;
};

/**
 * Live voice replies per thread, shared by every row of the thread: one
 * subscription per open thread, kept briefly after the last reader leaves.
 */
export function createMessageSpeechThreadAtomFamily<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:voice:message-speech",
    tag: WS_METHODS.voiceSubscribeMessageSpeech,
    idleTtlMs: MESSAGE_SPEECH_THREAD_IDLE_TTL_MS,
    // Every (re)subscription starts with a snapshot, so the fold cannot fall behind.
    transform: (stream) =>
      stream.pipe(
        Stream.mapAccum(
          (): MessageSpeechThreadView | null => null,
          (view, update) => {
            const next = applyMessageSpeechThreadUpdate(view, update);
            return next === null ? [view, []] : [next, [next]];
          },
        ),
      ),
  });
}

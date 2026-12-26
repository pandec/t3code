import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MessageSpeechSynthesisResult } from "@t3tools/contracts/voice";
import { expect, it } from "vite-plus/test";

import { applyMessageSpeechThreadUpdate } from "./voice.ts";

it("replaces one message's voice reply and starts over at every snapshot", () => {
  const threadId = ThreadId.make("thread");
  const recording = (id: string): MessageSpeechSynthesisResult => ({
    messageId: MessageId.make(id),
    speechId: `speech-${id}`,
    transcript: "Spoken.",
    mimeType: "audio/mpeg",
    sizeBytes: 3,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  const first = recording("first");
  const second = recording("second");
  const added = {
    type: "message",
    threadId,
    messageId: second.messageId,
    recording: second,
  } as const;
  const snapshot = { type: "snapshot", state: { threadId, recordings: [first] } } as const;

  expect(applyMessageSpeechThreadUpdate(null, added)).toBeNull();
  const view = applyMessageSpeechThreadUpdate(null, snapshot);
  const both = applyMessageSpeechThreadUpdate(view, added);
  expect([...(both ?? [])]).toEqual([
    [first.messageId, first],
    [second.messageId, second],
  ]);
  const removed = applyMessageSpeechThreadUpdate(both, {
    type: "message",
    threadId,
    messageId: first.messageId,
  });
  expect([...(removed ?? [])]).toEqual([[second.messageId, second]]);
  expect(applyMessageSpeechThreadUpdate(both, snapshot)).toEqual(view);
});

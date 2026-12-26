import { useAtomValue } from "@effect/atom-react";
import { createMessageSpeechThreadAtomFamily } from "@t3tools/client-runtime/state/voice";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";
import { environmentServerConfigsAtom } from "./server";

const messageSpeechThread = createMessageSpeechThreadAtomFamily(connectionAtomRuntime);

/** The message's agent voice reply, if it has one. */
export function useVoiceReply(threadRef: ScopedThreadRef | null | undefined, messageId: MessageId) {
  const supported = useAtomValue(environmentServerConfigsAtom, (configs) =>
    threadRef
      ? configs.get(threadRef.environmentId)?.environment.capabilities.voiceReplies === true
      : false,
  );
  const replies = useEnvironmentQuery(
    threadRef && supported
      ? messageSpeechThread({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : null,
  ).data;
  return replies?.get(messageId) ?? null;
}

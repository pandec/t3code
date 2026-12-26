import { createMessageSpeechThreadAtomFamily } from "@t3tools/client-runtime/state/voice";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";
import { useEnvironmentServerConfig } from "./entities";

const messageSpeechThread = createMessageSpeechThreadAtomFamily(connectionAtomRuntime);

/** The message's agent voice reply, if it has one. */
export function useVoiceReply({ environmentId, threadId }: ScopedThreadRef, messageId: MessageId) {
  const supported =
    useEnvironmentServerConfig(environmentId)?.environment.capabilities.voiceReplies === true;
  const replies = useEnvironmentQuery(
    supported ? messageSpeechThread({ environmentId, input: { threadId } }) : null,
  ).data;
  return replies?.get(messageId) ?? null;
}

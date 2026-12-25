import {
  displacedCustomAnswer,
  seedUserInputDraftAnswers,
  type ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import * as Atom from "effect/reactivity/Atom";

import {
  buildPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import { appAtomRegistry } from "./atom-registry";

/** Typed answers to pending agent questions, keyed by `userInputDraftKey`, then question id. */
export const userInputDraftsByRequestKeyAtom = Atom.make<
  Record<string, Record<string, PendingUserInputDraftAnswer>>
>({}).pipe(Atom.keepAlive, Atom.withLabel("mobile:user-input-drafts"));

// Writes start from the suggested answer the user was looking at.
function seededDraft(
  drafts: Record<string, PendingUserInputDraftAnswer> | undefined,
  question: ThreadUserInputQuestion,
): PendingUserInputDraftAnswer | undefined {
  return seedUserInputDraftAnswers([question], drafts ?? {})[question.id];
}

/** Returns the typed answer text the option replaced, "" when none. */
export function setUserInputDraftOption(
  requestKey: string,
  question: ThreadUserInputQuestion,
  value: string,
): string {
  const current = appAtomRegistry.get(userInputDraftsByRequestKeyAtom);
  const draft = seededDraft(current[requestKey], question);
  const next = togglePendingUserInputOptionSelection(question, draft, value);
  appAtomRegistry.set(userInputDraftsByRequestKeyAtom, {
    ...current,
    [requestKey]: { ...current[requestKey], [question.id]: next },
  });
  return displacedCustomAnswer(draft, next);
}

export function setUserInputDraftCustomAnswer(
  requestKey: string,
  question: ThreadUserInputQuestion,
  customAnswer: string,
): void {
  const current = appAtomRegistry.get(userInputDraftsByRequestKeyAtom);
  appAtomRegistry.set(userInputDraftsByRequestKeyAtom, {
    ...current,
    [requestKey]: {
      ...current[requestKey],
      [question.id]: setPendingUserInputCustomAnswer(
        question,
        seededDraft(current[requestKey], question),
        customAnswer,
      ),
    },
  });
}

/**
 * Builds the answers to submit from the typed answers as they are now, not as
 * the last render saw them: a submit fired in the same tick as the final
 * keystroke would otherwise send the previous text. Attachment state still
 * comes from the rendered drafts; the submit path re-checks it before sending.
 */
export function readLatestPendingUserInputAnswers(
  requestKey: string,
  questions: ReadonlyArray<ThreadUserInputQuestion>,
  renderedDrafts: Readonly<Record<string, PendingUserInputDraftAnswer>>,
): Record<string, PendingUserInputAnswer> | null {
  const typed = seedUserInputDraftAnswers(
    questions,
    appAtomRegistry.get(userInputDraftsByRequestKeyAtom)[requestKey] ?? {},
  );
  return buildPendingUserInputAnswers(
    questions,
    Object.fromEntries(
      questions.map((question) => {
        const rendered = renderedDrafts[question.id];
        return [
          question.id,
          {
            ...typed[question.id],
            ...(rendered?.attachmentCount !== undefined
              ? { attachmentCount: rendered.attachmentCount }
              : {}),
            ...(rendered?.attachmentsBlocked !== undefined
              ? { attachmentsBlocked: rendered.attachmentsBlocked }
              : {}),
          },
        ];
      }),
    ),
  );
}

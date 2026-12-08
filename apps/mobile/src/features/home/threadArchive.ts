import {
  threadRuntimeCanArchive,
  type ThreadRuntimeSummary,
} from "@t3tools/client-runtime/state/models";

import type {
  ArchiveQueuedMessageDiscard,
  BulkArchiveConfirmation,
} from "@t3tools/client-runtime/state/thread-settled";
import { msg, part, plural } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";

export function threadCanArchive(runtime: ThreadRuntimeSummary | null | undefined): boolean {
  return threadRuntimeCanArchive(runtime);
}

/** Fork: asks before an archive discards queued messages of a thread or its side chats. */
export function confirmQueuedMessageDiscard(input: {
  readonly title: string;
  readonly discarded: ArchiveQueuedMessageDiscard;
  readonly whenDone: boolean;
  readonly onConfirm: () => void;
}): void {
  const { total, inSideChats } = input.discarded;
  const waiting =
    inSideChats === 0
      ? `“${input.title}” has`
      : inSideChats === total
        ? `Side chats of “${input.title}” have`
        : `“${input.title}” and its side chats have`;
  Dialog.confirm({
    title: `Archive${input.whenDone ? " when done" : ""} and discard ${total} queued ${total === 1 ? "message" : "messages"}?`,
    message: `${waiting} messages waiting to run. Archiving discards them.${
      inSideChats === 0
        ? ""
        : " A side chat still running a delegated task stays open and keeps its messages."
    }`,
    confirmText: "Archive",
    destructive: true,
    onConfirm: input.onConfirm,
  });
}

/** Fork: asks once before a bulk archive discards the queued messages of several threads. */
export function confirmBulkQueuedMessageDiscard(input: {
  readonly confirm: ReadonlyArray<BulkArchiveConfirmation<unknown>>;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}): void {
  const count = input.confirm.length;
  let total = 0;
  let inSideChats = 0;
  for (const { discarded } of input.confirm) {
    total += discarded.total;
    inSideChats += discarded.inSideChats;
  }
  const notes = [
    m(
      msg`${plural(
        { count: total },
        {
          one: part`Archiving discards ${{ count: total }} queued message.`,
          other: part`Archiving discards ${{ count: total }} queued messages.`,
        },
      )}`,
    ),
  ];
  if (input.confirm.some(({ toggle }) => toggle === "schedule")) {
    notes.push(m(msg("Threads that are still working archive when done.")));
  }
  if (inSideChats > 0) {
    notes.push(
      m(msg("A side chat still running a delegated task stays open and keeps its messages.")),
    );
  }
  Dialog.confirm({
    title: m(
      msg`${plural(
        { count },
        {
          one: part`Archive ${{ count }} thread with queued messages?`,
          other: part`Archive ${{ count }} threads with queued messages?`,
        },
      )}`,
    ),
    message: notes.join(" "),
    confirmText: m(msg({ context: "verb, thread action" })`Archive`),
    destructive: true,
    onConfirm: input.onConfirm,
    onCancel: input.onCancel,
  });
}

import { withoutVoiceReferences } from "@t3tools/client-runtime/user-message";
import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  type UploadChatAttachment,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "@t3tools/contracts/chatAttachment";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { MessageInputOrigin } from "@t3tools/contracts/orchestrationV2";
import * as Equal from "effect/Equal";
import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  replaceComposerContextReferences,
  stripAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import {
  collectComposerInlineTokens,
  restoreTrailingTokenSpace,
} from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import { collectComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";
import {
  makeQueuedRunEditStore,
  withoutRemovedScreenshots,
  type QueuedRunsAtom,
} from "@t3tools/client-runtime/queued-run-edit";

import { referencedComposerContext, uploadedComposerContext } from "../lib/composerContext";
import { downloadServerAttachmentToDraft } from "../lib/composerContextClipboard";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import {
  abortComposerDraftOperations,
  hasComposerAttachmentImports,
  moveComposerAttachmentImports,
} from "./composerDraftOperations";
import { queuedEditDraftKey } from "./queued-edit-draft-key";
import { setThreadComposerError } from "./thread-composer-error";
import { environmentThreadDetails, environmentThreadShells } from "./threads";
import {
  appendComposerDraftAttachments,
  clearComposerDraft,
  getComposerDraftSnapshot,
  mergeComposerDraftContent,
  removeComposerDraftAttachment,
  setComposerContextImporting,
  setComposerDraftContext,
  setComposerDraftText,
  updateComposerDraftSettings,
} from "./use-composer-drafts";
import { stageThreadSettings } from "./use-thread-staged-settings";

export interface QueuedRunEdit {
  readonly modelSelection?: ModelSelection;
  readonly followsThreadSelection?: boolean;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly originalText: string;
  /** Includes files whose chips the user deleted; read `keptQueuedEditAttachments` instead. */
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext;
  readonly inputOrigin?: MessageInputOrigin;
  /** Removing a server attachment changes the message even when the draft looks untouched. */
  readonly removedExistingAttachment?: true;
}

const queuedRunEdits = makeQueuedRunEditStore<QueuedRunEdit>({
  registry: appAtomRegistry,
  label: "mobile-queued-run-edits",
});

export const queuedRunEditsAtom = queuedRunEdits.atom;

export { queuedEditDraftKey } from "./queued-edit-draft-key";

export const getQueuedRunEdit = queuedRunEdits.get;

/** A paste into an edit reuses these instead of copying them, so a failed copy cannot lose one. */
export function queuedEditAttachmentIds(draftKey: string): ReadonlySet<string> {
  for (const [threadKey, edit] of Object.entries(appAtomRegistry.get(queuedRunEdits.atom))) {
    if (queuedEditDraftKey(threadKey, edit.runId) === draftKey)
      return new Set(edit.existingAttachments.map((attachment) => attachment.id));
  }
  return new Set();
}

export const isQueuedRunEditSaving = (threadKey: string): boolean =>
  appAtomRegistry.get(queuedRunEdits.savingAtom)[threadKey] === true;

/**
 * The draft a sheet opened for `requestedKey` should edit now: a queued edit's
 * draft only while that edit is still open, else the thread's own draft.
 */
export function activeComposerDraftKey(
  threadKey: string,
  requestedKey: string,
  edit: QueuedRunEdit | null,
): string {
  if (requestedKey === threadKey) return threadKey;
  return edit !== null && queuedEditDraftKey(threadKey, edit.runId) === requestedKey
    ? requestedKey
    : threadKey;
}

export function useQueuedRunEdit(threadKey: string | null): QueuedRunEdit | null {
  const edits = useAtomValue(queuedRunEdits.atom);
  return threadKey === null ? null : (edits[threadKey] ?? null);
}

export function useQueuedRunEditSaving(threadKey: string | null): boolean {
  const saving = useAtomValue(queuedRunEdits.savingAtom);
  return threadKey !== null && threadKey in saving;
}

/**
 * The edit's context with records for saved attachments rebound to the draft
 * ids their downloaded copies take when a rescue brings them back.
 */
export function rebindQueuedEditContext(
  context: OrchestrationMessageContext | undefined,
  localIds: ReadonlyMap<string, string>,
): OrchestrationMessageContext | undefined {
  if (context === undefined || localIds.size === 0) return context;
  return {
    ...context,
    records: context.records.map((record) => {
      const localId = "attachmentId" in record ? localIds.get(record.attachmentId) : undefined;
      return localId === undefined ? record : { ...record, attachmentId: localId };
    }),
  };
}

function removeQueuedDraftAttachment(draftKey: string, attachmentId: string): void {
  removeComposerDraftAttachment(draftKey, attachmentId);
  // An annotation can still reference its screenshot after the image chip is gone.
  const { context } = getComposerDraftSnapshot(draftKey);
  if (!context) return;
  const kept = context.records.filter(
    (record) => !("attachmentId" in record) || record.attachmentId !== attachmentId,
  );
  if (kept.length !== context.records.length) {
    setComposerDraftContext(draftKey, { version: 1, records: withoutRemovedScreenshots(kept) });
  }
}

/**
 * Fork: a changed edit is appended to the thread's draft even when that draft
 * has other work, with its kept saved attachments downloaded back, its context and
 * input origin kept, and its edited or run model staged on the thread.
 */
function restoreQueuedRunEdit(
  threadKey: string,
  edit: QueuedRunEdit,
  editDraft: ReturnType<typeof getComposerDraftSnapshot>,
  kept: ReadonlyArray<ChatAttachment>,
): void {
  const ref = parseScopedThreadKey(threadKey);
  // Saved attachments get their draft ids up front so the edit's chips bind to
  // the copies; a failed download takes its chip with it.
  const saved = ref === null ? [] : kept;
  const savedLocalIds = new Map(saved.map((attachment) => [attachment.id, uuidv4()] as const));
  // A chip whose saved attachment is not coming back would point at nothing in the thread's draft.
  const draftIds = new Set(editDraft.attachments.map((attachment) => attachment.id));
  const unresolvedIds = new Set(
    editDraft.context?.records.flatMap((record) =>
      "attachmentId" in record &&
      !savedLocalIds.has(record.attachmentId) &&
      !draftIds.has(record.attachmentId)
        ? [record.contextId]
        : [],
    ),
  );
  const text = replaceComposerContextReferences(editDraft.text, (reference) =>
    unresolvedIds.has(reference.contextId) ? "" : reference.source,
  );
  const context = rebindQueuedEditContext(
    referencedComposerContext(text, editDraft.context),
    savedLocalIds,
  );
  const report = (failedCount: number) => {
    const overLimit =
      getComposerDraftSnapshot(threadKey).attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS;
    setThreadComposerError(
      threadKey,
      [
        failedCount === 0
          ? "That message is no longer queued. Your edit is back in the composer."
          : `That message is no longer queued. Your edit is back in the composer without ${failedCount} saved attachment${failedCount === 1 ? "" : "s"} that could not be downloaded.`,
        ...(overLimit
          ? [
              `Remove attachments until there are at most ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} before sending.`,
            ]
          : []),
      ].join(" "),
    );
  };
  // Attachments may go past the per-message limit here (sending still enforces it) so a rescue never drops one.
  const restoreAttachments = async () => {
    appendComposerDraftAttachments(threadKey, editDraft.attachments, { restore: true });
    if (ref === null || saved.length === 0) return 0;
    const signal = new AbortController().signal;
    const results = await Promise.allSettled(
      saved.map((attachment) =>
        downloadServerAttachmentToDraft(
          {
            attachmentId: attachment.id,
            name: attachment.name,
            mimeType: attachment.mimeType,
            kind: attachment.type === "image" ? "image" : "file",
          },
          ref.environmentId,
          signal,
          savedLocalIds.get(attachment.id),
        ),
      ),
    );
    const downloaded = results.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    appendComposerDraftAttachments(threadKey, downloaded, { restore: true });
    saved.forEach((attachment, index) => {
      const localId = savedLocalIds.get(attachment.id);
      if (results[index]?.status === "rejected" && localId !== undefined) {
        removeQueuedDraftAttachment(threadKey, localId);
      }
    });
    return saved.length - downloaded.length;
  };
  // The import flag holds sending until the downloads land, so they cannot leak into the next draft.
  const restoring = saved.length > 0;
  if (restoring) setComposerContextImporting(threadKey, true);
  void mergeComposerDraftContent(threadKey, {
    text,
    attachments: [],
    ...(context ? { context } : {}),
    ...(editDraft.inputOrigin ? { inputOrigin: editDraft.inputOrigin } : {}),
  })
    .then(restoreAttachments, restoreAttachments)
    .then(report, () => report(saved.length))
    .finally(() => {
      if (restoring) setComposerContextImporting(threadKey, false);
    });
  if (ref === null) return;
  const thread = appAtomRegistry.get(environmentThreadShells.quietThreadShellAtom(ref));
  const modelSelection =
    editDraft.modelSelection ??
    appAtomRegistry
      .get(environmentThreadDetails.quietThreadAtom(ref))
      ?.projection.runs.find((candidate) => candidate.id === edit.runId)?.modelSelection;
  if (thread !== null && modelSelection !== undefined) {
    stageThreadSettings(threadKey, { modelSelection }, thread);
  }
}

/**
 * The run started or was cancelled elsewhere, wherever the user is when it
 * happens. A changed edit goes back into the thread's composer; one cleared
 * to nothing is dropped.
 */
function exitQueuedRunEdit(threadKey: string, edit: QueuedRunEdit): void {
  const editDraftKey = queuedEditDraftKey(threadKey, edit.runId);
  const editDraft = getComposerDraftSnapshot(editDraftKey);
  const kept = keptQueuedEditAttachments(edit, editDraft.context);
  const importing = hasComposerAttachmentImports(editDraftKey);
  const modelChanged =
    editDraft.modelSelection !== undefined &&
    !Equal.equals(editDraft.modelSelection, edit.modelSelection);
  const changed =
    importing ||
    modelChanged ||
    editDraft.text !== edit.originalText ||
    editDraft.attachments.length > 0 ||
    edit.removedExistingAttachment === true;
  const restorable =
    changed &&
    (editDraft.text.trim().length > 0 ||
      editDraft.attachments.length > 0 ||
      kept.length > 0 ||
      importing);
  if (restorable) {
    restoreQueuedRunEdit(threadKey, edit, editDraft, kept);
    moveComposerAttachmentImports(editDraftKey, threadKey);
  }
  clearComposerDraft(editDraftKey, { deferAttachmentCleanup: restorable });
  if (changed && !restorable) {
    setThreadComposerError(
      threadKey,
      "That message is no longer queued, so the edit was discarded.",
    );
  }
}

/** `runs` is the thread's runs; the edit ends when its run leaves the queue. */
export function beginQueuedRunEdit(
  threadKey: string,
  edit: QueuedRunEdit,
  runs: QueuedRunsAtom,
): void {
  if (isQueuedRunEditSaving(threadKey)) return;
  const previous = getQueuedRunEdit(threadKey);
  if (previous !== null && previous.runId !== edit.runId) {
    clearComposerDraft(queuedEditDraftKey(threadKey, previous.runId));
  }
  // The composer moves off the thread draft, so a paste or pick still running for it is dropped.
  abortComposerDraftOperations(threadKey);
  const draftKey = queuedEditDraftKey(threadKey, edit.runId);
  const draftText = stripAttachmentOnlyBootstrapPrompt(edit.originalText);
  const withoutVoice = withoutVoiceReferences(draftText, edit.context, edit.existingAttachments);
  const originalText = restoreTrailingTokenSpace(withoutVoice, (text) => [
    ...collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
    ...collectComposerModelMentions(text).filter((mention) => /\s/u.test(text[mention.end] ?? "")),
  ]);
  clearComposerDraft(draftKey);
  setComposerDraftText(draftKey, originalText, edit.inputOrigin);
  if (edit.modelSelection && !edit.followsThreadSelection)
    updateComposerDraftSettings(draftKey, { modelSelection: edit.modelSelection });
  setComposerDraftContext(
    draftKey,
    withoutVoice === draftText
      ? edit.context
      : referencedComposerContext(originalText, edit.context),
  );
  queuedRunEdits.begin(
    threadKey,
    { ...edit, originalText },
    { runs, onRunLeftQueue: exitQueuedRunEdit },
  );
}

export function removeQueuedRunEditAttachment(threadKey: string, attachmentId: string): void {
  const edit = getQueuedRunEdit(threadKey);
  if (edit === null) return;
  // Its chip goes too, or the saved message keeps a reference to an attachment it no longer has.
  removeQueuedDraftAttachment(queuedEditDraftKey(threadKey, edit.runId), attachmentId);
  queuedRunEdits.update(threadKey, (edit) => ({
    ...edit,
    removedExistingAttachment: true,
    existingAttachments: edit.existingAttachments.filter(
      (attachment) => attachment.id !== attachmentId,
    ),
  }));
}

export function endQueuedRunEdit(
  threadKey: string,
  options?: { readonly deferAttachmentCleanup?: boolean },
): void {
  if (isQueuedRunEditSaving(threadKey)) return;
  const edit = getQueuedRunEdit(threadKey);
  if (edit === null) return;
  clearComposerDraft(queuedEditDraftKey(threadKey, edit.runId), options);
  queuedRunEdits.end(threadKey);
}

/**
 * Claims the open edit for a save; while it runs, the save's result decides the
 * edit's fate. Null when there is no edit or a save is already in flight.
 */
export const startQueuedRunEditSave = queuedRunEdits.startSave;

const attachmentIdsInContext = (context: OrchestrationMessageContext | undefined) =>
  new Set(
    context?.records.flatMap((record) => ("attachmentId" in record ? [record.attachmentId] : [])),
  );

// The composer reads the kept list on every keystroke; the edit's own text never changes.
const startedChipIds = new WeakMap<QueuedRunEdit, ReadonlySet<string>>();

/**
 * A server file that had a chip in the original text is dropped while the draft's context holds
 * no record for it, as a draft drops its own files, and kept again once such a record is back.
 * Images outlive their chips, as in a draft and on web.
 */
export function keptQueuedEditAttachments(
  edit: QueuedRunEdit,
  draftContext: OrchestrationMessageContext | undefined,
): ReadonlyArray<ChatAttachment> {
  let started = startedChipIds.get(edit);
  if (started === undefined) {
    started = attachmentIdsInContext(referencedComposerContext(edit.originalText, edit.context));
    startedChipIds.set(edit, started);
  }
  const live = attachmentIdsInContext(draftContext);
  const kept = edit.existingAttachments.filter(
    (attachment) =>
      attachment.type !== "file" || !started.has(attachment.id) || live.has(attachment.id),
  );
  // Keep the array identity while nothing is dropped so the strip sees no change.
  return kept.length === edit.existingAttachments.length ? edit.existingAttachments : kept;
}

/** Attachments replace wholesale; resend kept server attachments with uploads in composer order. */
export function resolveQueuedEditPayload(input: {
  readonly edit: QueuedRunEdit;
  readonly draftContext: OrchestrationMessageContext | undefined;
  readonly draftAttachments: ReadonlyArray<{ readonly id: string }>;
  readonly uploaded: ReadonlyArray<ChatAttachment | UploadChatAttachment>;
}): {
  readonly attachments: ReadonlyArray<ChatAttachment | UploadChatAttachment>;
  readonly context: OrchestrationMessageContext | undefined;
} {
  const attachments = [
    ...keptQueuedEditAttachments(input.edit, input.draftContext),
    ...input.uploaded,
  ];
  const rebound = uploadedComposerContext(
    input.draftContext,
    input.draftAttachments,
    input.uploaded,
  );
  const liveIds = new Set(
    attachments.flatMap((attachment) =>
      "id" in attachment && attachment.id ? [attachment.id] : [],
    ),
  );
  const records = withoutRemovedScreenshots(
    (rebound?.records ?? []).filter(
      (record) => !("attachmentId" in record) || liveIds.has(record.attachmentId),
    ),
  );
  // An omitted context keeps the message's old records, so clearing the last one is sent explicitly.
  const clearsRecords = records.length === 0 && (input.edit.context?.records.length ?? 0) > 0;
  return {
    attachments,
    context: records.length > 0 || clearsRecords ? { version: 1, records } : undefined,
  };
}

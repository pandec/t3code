import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ChatAttachment,
  ChatFileAttachment,
  ChatImageAttachment,
} from "@t3tools/contracts/chatAttachment";
import type {
  ComposerContextId,
  ComposerContextRecord,
  OrchestrationMessageContext,
  ResponseContextRecord,
} from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Equal from "effect/Equal";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { getMessages, msg } from "gt-react";
import { randomUUID } from "~/lib/utils";
import {
  applyMessageContextRestore,
  draftContextRecords,
  planMessageContextRestore,
  type HydratedMessageContext,
} from "./messageContextRestore";
import { restoreDraftAttachments } from "./restoreDraftAttachments";
import { movePendingKeys } from "./pendingKeys";
import {
  countPreparingComposerImages,
  movePreparingComposerImagesToThread,
} from "./preparingComposerImages";
import { discardComposerDraftContent } from "../../lib/discardComposerDraft";
import {
  attachmentContextRecord,
  isSameComposerContextPayload,
} from "../../lib/composerContextRecords";
import {
  replaceComposerContextReferences,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

export function isQueuedImageAttachment(
  attachment: ChatAttachment,
): attachment is ChatImageAttachment {
  return attachment.type === "image";
}

export function isQueuedFileAttachment(
  attachment: ChatAttachment,
): attachment is ChatFileAttachment {
  return attachment.type === "file";
}

export function attachmentContextIdsForRecord(
  context: OrchestrationMessageContext | undefined,
  attachment: Pick<ChatAttachment, "id" | "type">,
): ComposerContextId[] {
  return (context?.records ?? []).flatMap((record) =>
    record.kind === attachment.type &&
    "attachmentId" in record &&
    record.attachmentId === attachment.id
      ? [record.contextId]
      : [],
  );
}

export function matchRestorableQueuedAttachment(input: {
  readonly environmentId: EnvironmentId;
  readonly sourceEnvironmentId: EnvironmentId | null;
  readonly record: Extract<ComposerContextRecord, { kind: "image" | "file" }>;
  readonly removedQueuedAttachments: ReadonlyArray<{
    readonly attachment: ChatAttachment;
    readonly contextIds: ReadonlyArray<ComposerContextId>;
  }>;
}): { readonly attachment: ChatAttachment; readonly contextId: ComposerContextId } | null {
  if (input.sourceEnvironmentId !== input.environmentId) return null;
  const match = input.removedQueuedAttachments.find(
    ({ attachment, contextIds }) =>
      (isQueuedImageAttachment(attachment) || isQueuedFileAttachment(attachment)) &&
      attachment.type === input.record.kind &&
      contextIds.some((contextId) =>
        isSameComposerContextPayload(
          attachmentContextRecord({
            attachment,
            attachmentId: attachment.id,
            contextId,
          }),
          input.record,
        ),
      ),
  );
  if (!match || match.contextIds.length === 0) return null;
  const contextId =
    match.contextIds.find((candidate) => candidate === input.record.contextId) ??
    match.contextIds[0]!;
  return { attachment: match.attachment, contextId };
}

export function discardQueuedEditDraft(target: ComposerThreadTarget): void {
  discardComposerDraftContent(target);
  useComposerDraftStore.getState().clearDraftThread(target);
}

/**
 * Keep an unsaved edit when its queued run leaves the queue by appending it to
 * the thread's draft, even when that draft has content. Saved attachments must
 * be downloaded, so restoreQueuedEditAttachments restores them separately with
 * the same `savedAttachmentLocalIds`.
 */
export function recoverQueuedMessageEdit(input: {
  readonly editTarget: ComposerThreadTarget;
  readonly threadTarget: ComposerThreadTarget;
  readonly originalText: string;
  readonly originalReplyTo?: ResponseContextRecord | null;
  readonly originalContextRecords?: ReadonlyArray<ComposerContextRecord>;
  /** True when the edit dropped one of the message's saved attachments. */
  readonly removedSavedAttachments?: boolean;
  /** The queued message's model, staged so a resend uses it. */
  readonly modelSelection?: ModelSelection | undefined;
  /** The model the edit opened with; a different pick in the edit draft wins. */
  readonly originalModelSelection?: ModelSelection;
  /** The queued message's own context, which the edit's original chips still point at. */
  readonly original?: {
    readonly context: OrchestrationMessageContext | undefined;
    readonly originalPreviewAnnotations: HydratedMessageContext["originalPreviewAnnotations"];
    /** Saved attachment id to the draft id its downloaded copy will get. */
    readonly savedAttachmentLocalIds: ReadonlyMap<string, string>;
  };
}): { readonly outcome: "kept" | "keys" | "clean"; readonly skippedAttachmentCount: number } {
  const store = useComposerDraftStore.getState();
  const edit = store.getComposerDraft(input.editTarget);
  const editModelSelection = edit?.activeProvider
    ? edit.modelSelectionByProvider[edit.activeProvider]
    : undefined;
  const modelChanged =
    editModelSelection !== undefined &&
    !Equal.equals(editModelSelection, input.originalModelSelection);
  const editKey = composerTargetKey(input.editTarget);
  const hasPreparingImages = countPreparingComposerImages(editKey) > 0;
  const dirty =
    hasPreparingImages ||
    modelChanged ||
    input.removedSavedAttachments === true ||
    !Equal.equals(edit?.replyTo ?? null, input.originalReplyTo ?? null) ||
    !Equal.equals(edit ? draftContextRecords(edit) : [], input.originalContextRecords ?? []) ||
    (edit !== null &&
      (edit.prompt !== input.originalText || edit.images.length > 0 || edit.files.length > 0));
  // An edit emptied to nothing has nothing to append, so it leaves like an unchanged one.
  const hasContent =
    hasPreparingImages ||
    composerDraftHasUserContent(edit) ||
    (input.original?.savedAttachmentLocalIds.size ?? 0) > 0;
  // Keys can join an occupied draft without copying the original queued message back into it.
  const movedKeys = movePendingKeys(editKey, composerTargetKey(input.threadTarget));
  if (!dirty || !hasContent) {
    discardQueuedEditDraft(input.editTarget);
    return { outcome: movedKeys ? "keys" : "clean", skippedAttachmentCount: 0 };
  }
  // Before the edit draft is discarded, which cancels whatever it is still preparing.
  movePreparingComposerImagesToThread(editKey, input.threadTarget);
  if (edit === null) {
    if (input.modelSelection !== undefined) {
      store.setModelSelection(input.threadTarget, input.modelSelection, { replaceOptions: true });
    }
    discardQueuedEditDraft(input.editTarget);
    return { outcome: "kept", skippedAttachmentCount: 0 };
  }
  const destination = store.getComposerDraft(input.threadTarget);
  const restoredContext = planMessageContextRestore({
    text: edit.prompt,
    records: input.original?.context?.records ?? [],
    attachmentLocalIds: input.original?.savedAttachmentLocalIds ?? new Map(),
    source: edit,
    originalPreviewAnnotations: input.original?.originalPreviewAnnotations ?? new Map(),
    destination,
  });
  // A draft holds one reply: the thread draft's wins, and a different one from the edit
  // stays as a quote of that response.
  const destinationReply = destination?.replyTo ?? null;
  const replyQuote =
    edit.replyTo !== null &&
    destinationReply !== null &&
    destinationReply.contextId !== edit.replyTo.contextId
      ? serializeAssistantCitation(edit.replyTo.citation)
      : "";
  const editText = [replyQuote, restoredContext.text]
    .filter((part) => part.trim().length > 0)
    .join(" ");
  const prompt = [destination?.prompt ?? "", editText]
    .filter((part) => part.trim().length > 0)
    .join("\n\n");
  // Attachments may exceed the per-message limit here (sending still enforces
  // it); inline references stay valid because their contexts move too. The
  // merged prompt keeps voice provenance from either side.
  const inputOrigin = edit.inputOrigin ?? destination?.inputOrigin;
  store.moveComposerPromptAndImages(input.editTarget, input.threadTarget, { allowOverflow: true });
  store.setPrompt(input.threadTarget, prompt, inputOrigin);
  if (edit.replyTo !== null && destinationReply === null) {
    store.setReplyTo(input.threadTarget, edit.replyTo);
  }
  applyMessageContextRestore(input.threadTarget, restoredContext);
  if (modelChanged) {
    store.setModelSelection(input.threadTarget, editModelSelection, {
      explicit: true,
      replaceOptions: true,
    });
  } else if (input.modelSelection !== undefined) {
    store.setModelSelection(input.threadTarget, input.modelSelection, { replaceOptions: true });
  }
  const leftover = store.getComposerDraft(input.editTarget);
  const skippedAttachmentCount = (leftover?.images.length ?? 0) + (leftover?.files.length ?? 0);
  discardQueuedEditDraft(input.editTarget);
  return { outcome: "kept", skippedAttachmentCount };
}

/** Adds downloaded copies of a rescued edit's saved attachments to the thread draft. */
export async function restoreQueuedEditAttachments(input: {
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly target: ComposerThreadTarget;
  readonly download: (attachments: ReadonlyArray<ChatAttachment>) => Promise<ReadonlyArray<File>>;
  /** Draft ids chosen up front, so chips already in the prompt bind to these copies. */
  readonly localIds?: ReadonlyMap<string, string>;
}): Promise<{ readonly skippedAttachmentCount: number }> {
  // Each attachment downloads on its own so one failure keeps the rest.
  const results = await Promise.allSettled(
    input.attachments.map(async (source) => {
      const [file] = await input.download([source]);
      if (file === undefined) throw new Error(`Could not restore attachment: ${source.name}`);
      return { source, file };
    }),
  );
  const images: ComposerImageAttachment[] = [];
  const files: ComposerFileAttachment[] = [];
  for (const result of results) {
    if (result.status === "rejected") continue;
    const { source, file } = result.value;
    const attachment = {
      id: input.localIds?.get(source.id) ?? randomUUID(),
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      file,
    };
    if (source.type === "image") {
      images.push({ ...attachment, type: "image", previewUrl: URL.createObjectURL(file) });
    } else {
      files.push({ ...attachment, type: "file" });
    }
  }
  const accepted = restoreDraftAttachments(input.target, images, files);
  if (accepted < input.attachments.length && input.localIds) {
    // A failed download must not leave an unavailable chip in the rescued text.
    const store = useComposerDraftStore.getState();
    const draft = store.getComposerDraft(input.target);
    const present = new Set([...images, ...files].map((attachment) => attachment.id));
    const missing = new Set<string>();
    for (const attachment of input.attachments) {
      const id = input.localIds.get(attachment.id);
      if (id && !present.has(id) && (attachment.type === "image" || attachment.type === "file")) {
        missing.add(toKindScopedComposerContextId(attachment.type, id));
      }
    }
    if (draft && missing.size > 0) {
      store.setPrompt(
        input.target,
        replaceComposerContextReferences(draft.prompt, (chip) =>
          missing.has(chip.contextId) ? chip.label : chip.source,
        ),
      );
    }
  }
  return { skippedAttachmentCount: input.attachments.length - accepted };
}

export async function prepareQueuedEditAttachments(input: {
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly uploadFiles: (
    files: ReadonlyArray<ComposerFileAttachment>,
  ) => Promise<ReadonlyArray<ChatAttachment>>;
  readonly readImage: (file: File) => Promise<string>;
}) {
  const files = input.files.length === 0 ? [] : await input.uploadFiles(input.files);
  if (files.length !== input.files.length)
    throw new Error((await getMessages())(msg("Retry or remove failed uploads before saving.")));
  const images = await Promise.all(
    input.images.map(async (image) => ({
      type: "image" as const,
      id: image.id,
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      dataUrl: await input.readImage(image.file),
      ...(image.source ? { source: image.source } : {}),
    })),
  );
  return [...input.existingAttachments, ...images, ...files];
}

import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ComposerContextRecord,
  EnvironmentContextRecord,
  OrchestrationMessageContext,
  PreviewAnnotationContextRecord,
  ResponseContextRecord,
  ThreadContextRecord,
} from "@t3tools/contracts/composerContext";
import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import { collectComposerPromptInlineTokens } from "@t3tools/client-runtime/composer-editor/mentions";
import {
  collectInlineContextIds,
  formatInlineContextReference,
  producerIdFromComposerContextId,
  removeInlineContextReference,
  type ComposerContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  replaceComposerContextReferences,
  toComposerContextId,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { restoreTrailingTokenSpace } from "@t3tools/shared/composerInlineTokens";
import {
  terminalContextDedupKey,
  useComposerDraftStore,
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import {
  asKnownContextRecord,
  buildMessageContext,
  isResponseContextRecord,
  previewAnnotationContextId,
  previewAnnotationContextRecord,
  previewAnnotationContextReference,
  previewAnnotationFromRecord,
  reviewCommentContextId,
  reviewCommentContextReference,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
  terminalContextReference,
} from "../../lib/composerContextRecords";
import { elementContextToPreviewAnnotation } from "../../lib/elementContext";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import { randomUUID } from "~/lib/utils";

export interface HydratedMessageContext {
  readonly text: string;
  readonly reply: ResponseContextRecord | null;
  readonly threadContexts: ThreadContextRecord[];
  readonly environmentContexts: EnvironmentContextRecord[];
  readonly terminalContexts: TerminalContextDraft[];
  readonly reviewComments: ReviewCommentContext[];
  readonly previewAnnotations: PreviewAnnotationPayload[];
  /** By annotation id. The composer cannot change an annotation, so a save sends these as they were. */
  readonly originalPreviewAnnotations: ReadonlyMap<string, PreviewAnnotationContextRecord>;
  /** Older annotations count elements they hold no details for, which a draft cannot represent. */
  readonly lossyAnnotationIds: ReadonlySet<string>;
  readonly rewrittenChips: ReadonlyMap<string, string>;
}

export function draftContextRecords(draft: DraftContexts): ReadonlyArray<ComposerContextRecord> {
  return (
    buildMessageContext({
      terminalContexts: draft.terminalContexts,
      reviewComments: draft.reviewComments,
      previewAnnotations: draft.previewAnnotations,
      threadContexts: draft.threadContexts,
      environmentContexts: draft.environmentContexts,
    })?.records ?? []
  );
}

/** Two context ids can fold to one draft id; the later record then takes an id of its own. */
function withUniqueId<T extends { readonly id: string }>(
  entry: T,
  existing: ReadonlyArray<{ readonly id: string }>,
  index: number,
): T {
  return existing.some(({ id }) => id === entry.id)
    ? { ...entry, id: `${entry.id}-${index}` }
    : entry;
}

function rewriteChips(text: string, chips: ReadonlyMap<string, string>): string {
  return chips.size === 0
    ? text
    : replaceComposerContextReferences(
        text,
        (occurrence) => chips.get(occurrence.contextId) ?? occurrence.source,
      );
}

export function hydrateMessageContext(input: {
  readonly threadId: ThreadId;
  readonly sentText: string;
  readonly context: OrchestrationMessageContext | undefined;
}): HydratedMessageContext {
  const referenced = new Set(collectInlineContextIds(input.sentText));
  const records = (input.context?.records ?? []).filter((record) =>
    referenced.has(record.contextId),
  );
  // A reply shows above the composer while its message is edited, not as a chip in the text.
  // Only the reply the text still points at: a removed or replaced one stays behind as a record.
  const reply = records.find(isResponseContextRecord) ?? null;
  const threadContexts: ThreadContextRecord[] = [];
  const environmentContexts: EnvironmentContextRecord[] = [];
  const terminalContexts: TerminalContextDraft[] = [];
  const reviewComments: ReviewCommentContext[] = [];
  const previewAnnotations: PreviewAnnotationPayload[] = [];
  const originalPreviewAnnotations = new Map<string, PreviewAnnotationContextRecord>();
  const lossyAnnotationIds = new Set<string>();
  const rewrittenChips = new Map<string, string>();
  const pointChipAt = (record: ComposerContextRecord, reference: ComposerContextReference) => {
    if (reference.contextId !== record.contextId) {
      rewrittenChips.set(record.contextId, formatInlineContextReference(reference));
    }
  };

  for (const [index, candidate] of records.entries()) {
    const record = asKnownContextRecord(candidate);
    switch (record?.kind) {
      case "thread":
        threadContexts.push(record);
        break;
      case "environment":
        environmentContexts.push(record);
        break;
      case "terminal": {
        const imported = terminalContextDraftFromRecord(record, input.threadId);
        const dedupKey = terminalContextDedupKey(imported);
        let context = terminalContexts.find((entry) => terminalContextDedupKey(entry) === dedupKey);
        if (!context) {
          context = withUniqueId(
            { ...imported, id: toComposerContextId(imported.id) },
            terminalContexts,
            index,
          );
          terminalContexts.push(context);
        }
        pointChipAt(record, terminalContextReference(context));
        break;
      }
      case "review-comment": {
        const comment = withUniqueId(reviewCommentFromRecord(record), reviewComments, index);
        reviewComments.push(comment);
        pointChipAt(record, reviewCommentContextReference(comment));
        break;
      }
      case "preview-annotation": {
        const annotation = withUniqueId(
          previewAnnotationFromRecord(record),
          previewAnnotations,
          index,
        );
        previewAnnotations.push(annotation);
        pointChipAt(record, previewAnnotationContextReference(annotation));
        originalPreviewAnnotations.set(annotation.id, {
          ...record,
          contextId: previewAnnotationContextId(annotation.id),
        });
        if (previewAnnotationContextRecord(annotation).targetSummary !== record.targetSummary) {
          lossyAnnotationIds.add(annotation.id);
        }
        break;
      }
      case "element": {
        const id = producerIdFromComposerContextId("element", record.contextId);
        const annotation = withUniqueId(
          elementContextToPreviewAnnotation(record, id, new Date().toISOString()),
          previewAnnotations,
          index,
        );
        previewAnnotations.push(annotation);
        pointChipAt(record, previewAnnotationContextReference(annotation));
        break;
      }
    }
  }

  const withoutReply = reply
    ? removeInlineContextReference(input.sentText, reply.contextId).prompt
    : input.sentText;
  return {
    text: restoreTrailingTokenSpace(
      rewriteChips(withoutReply, rewrittenChips),
      collectComposerPromptInlineTokens,
    ),
    reply,
    threadContexts,
    environmentContexts,
    terminalContexts,
    reviewComments,
    previewAnnotations,
    originalPreviewAnnotations,
    lossyAnnotationIds,
    rewrittenChips,
  };
}

/**
 * An edit saved by an app version that did not load these records holds only their chips. A save
 * drops what the draft does not hold, so the records come back first, except those whose chip the
 * user deleted.
 */
export function backfillResumedQueuedEditDraft(
  target: ComposerThreadTarget,
  hydrated: HydratedMessageContext,
): void {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(target);
  if (!draft) return;
  const prompt = rewriteChips(draft.prompt, hydrated.rewrittenChips);
  if (prompt !== draft.prompt) store.setPrompt(target, prompt);
  const chipIds = new Set<string>(collectInlineContextIds(prompt));
  const missing = <T extends { readonly id: string }>(
    loaded: ReadonlyArray<T>,
    saved: ReadonlyArray<T>,
    contextId: (entry: T) => string,
  ) =>
    loaded.filter(
      (entry) => chipIds.has(contextId(entry)) && !saved.some(({ id }) => id === entry.id),
    );

  const terminals = missing(
    hydrated.terminalContexts,
    draft.terminalContexts,
    (context) => terminalContextReference(context).contextId,
  );
  if (terminals.length > 0) {
    store.setTerminalContexts(target, [...draft.terminalContexts, ...terminals]);
  }
  const comments = missing(hydrated.reviewComments, draft.reviewComments, (comment) =>
    reviewCommentContextId(comment.id),
  );
  if (comments.length > 0) {
    store.setReviewComments(target, [...draft.reviewComments, ...comments]);
  }
  const annotations = missing(hydrated.previewAnnotations, draft.previewAnnotations, (annotation) =>
    previewAnnotationContextId(annotation.id),
  );
  if (annotations.length > 0) {
    store.setPreviewAnnotations(target, [...draft.previewAnnotations, ...annotations]);
  }
}

type DraftContexts = Pick<
  ComposerThreadDraftState,
  | "terminalContexts"
  | "reviewComments"
  | "previewAnnotations"
  | "threadContexts"
  | "environmentContexts"
>;

interface MessageContextRestore extends DraftContexts {
  readonly text: string;
}

/** Merge the live edit or hydrated message, keeping the destination's chip ids intact. */
export function planMessageContextRestore(input: {
  readonly text: string;
  readonly source: DraftContexts;
  readonly destination: Partial<DraftContexts> | null;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  readonly originalPreviewAnnotations: HydratedMessageContext["originalPreviewAnnotations"];
  readonly attachmentLocalIds: ReadonlyMap<string, string>;
  /** Only a rewind needs to label unmatched chips. An edit may have new, local attachments. */
  readonly rewindEnvironmentId?: EnvironmentId;
}): MessageContextRestore {
  const { source, destination, rewindEnvironmentId } = input;
  const ids = new Map<string, string>();
  const terminalContexts: TerminalContextDraft[] = [];
  for (const context of source.terminalContexts) {
    const held = [...(destination?.terminalContexts ?? []), ...terminalContexts];
    const key = terminalContextDedupKey(context);
    const existing = held.find((entry) => terminalContextDedupKey(entry) === key);
    const restored =
      existing ??
      (held.some((entry) => entry.id === context.id) ? { ...context, id: randomUUID() } : context);
    if (!existing) terminalContexts.push(restored);
    ids.set(
      terminalContextReference(context).contextId,
      terminalContextReference(restored).contextId,
    );
  }
  const reviewComments = source.reviewComments.map((comment) => {
    const restored = destination?.reviewComments?.some((entry) => entry.id === comment.id)
      ? { ...comment, id: randomUUID() }
      : comment;
    ids.set(reviewCommentContextId(comment.id), reviewCommentContextId(restored.id));
    return restored;
  });
  const attachmentIds = new Map<string, string>();
  for (const record of input.records) {
    if ((record.kind !== "image" && record.kind !== "file") || !("attachmentId" in record)) {
      continue;
    }
    const localId = input.attachmentLocalIds.get(record.attachmentId);
    if (localId === undefined) continue;
    attachmentIds.set(record.contextId, localId);
    ids.set(record.contextId, toKindScopedComposerContextId(record.kind, localId));
  }
  const previewAnnotations = source.previewAnnotations.map((annotation) => {
    const screenshot = input.originalPreviewAnnotations.get(annotation.id)?.screenshotContextId;
    // A screenshot and its annotation share the same local id on send.
    const id =
      (screenshot && attachmentIds.get(screenshot)) ??
      (destination?.previewAnnotations?.some((entry) => entry.id === annotation.id)
        ? randomUUID()
        : annotation.id);
    ids.set(previewAnnotationContextId(annotation.id), previewAnnotationContextId(id));
    return id === annotation.id ? annotation : { ...annotation, id };
  });
  const threadContexts = source.threadContexts.filter(
    (record) => rewindEnvironmentId === undefined || record.environmentId === rewindEnvironmentId,
  );
  for (const record of [...threadContexts, ...source.environmentContexts]) {
    ids.set(record.contextId, record.contextId);
  }
  const text = replaceComposerContextReferences(input.text, (occurrence) => {
    const contextId = ids.get(occurrence.contextId);
    if (contextId === undefined) {
      return rewindEnvironmentId === undefined ? occurrence.source : occurrence.label;
    }
    return contextId === occurrence.contextId
      ? occurrence.source
      : formatInlineContextReference({ kind: occurrence.kind, contextId, label: occurrence.label });
  });
  return {
    text,
    terminalContexts,
    reviewComments,
    previewAnnotations,
    threadContexts,
    environmentContexts: source.environmentContexts,
  };
}

/** Adds a planned restore's contexts to a draft whose prompt already holds their chips. */
export function applyMessageContextRestore(
  target: ComposerThreadTarget,
  restore: MessageContextRestore,
): void {
  const store = useComposerDraftStore.getState();
  const options = { appendReference: false };
  if (restore.terminalContexts.length > 0) {
    store.addTerminalContexts(target, [...restore.terminalContexts], options);
  }
  for (const comment of restore.reviewComments) store.addReviewComment(target, comment, options);
  for (const annotation of restore.previewAnnotations) {
    store.addPreviewAnnotation(target, annotation, options);
  }
  if (restore.threadContexts.length > 0) {
    store.addThreadContexts(target, restore.threadContexts, options);
  }
  if (restore.environmentContexts.length > 0) {
    store.addEnvironmentContexts(target, restore.environmentContexts, options);
  }
}

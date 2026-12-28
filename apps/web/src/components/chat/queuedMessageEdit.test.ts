import { EnvironmentId, MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import {
  ComposerContextId,
  type ReviewCommentContextRecord,
} from "@t3tools/contracts/composerContext";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  environmentContextRecord,
  collectComposerContextReferences,
  formatComposerContextReference,
  threadContextRecord,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
  composerTargetKey,
  queuedRunEditDraftId,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
} from "../../composerDraftStore";
import { responseContextRecord } from "../../lib/composerContextRecords";
import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
  getPreparingComposerImages,
  movedPreparingImageThread,
} from "./preparingComposerImages";
import {
  backfillResumedQueuedEditDraft,
  draftContextRecords,
  hydrateMessageContext,
} from "./messageContextRestore";
import {
  prepareQueuedEditAttachments,
  recoverQueuedMessageEdit,
  restoreQueuedEditAttachments,
} from "./queuedMessageEdit";

const environmentId = EnvironmentId.make("remote-environment");
const threadTarget = scopeThreadRef(environmentId, ThreadId.make("thread:edit"));
const editTarget = queuedRunEditDraftId(threadTarget, "test");
const originalModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "original-model",
};
const changedModelSelection = { ...originalModelSelection, model: "changed-model" };
const file: ComposerFileAttachment = {
  type: "file",
  id: "file:report",
  name: "report.pdf",
  mimeType: "application/pdf",
  sizeBytes: 6,
  file: new File(["report"], "report.pdf", { type: "application/pdf" }),
};
const image: ComposerImageAttachment = {
  type: "image",
  id: "image:screen",
  name: "screen.png",
  mimeType: "image/png",
  sizeBytes: 5,
  file: new File(["image"], "screen.png", { type: "image/png" }),
  previewUrl: "blob:screen",
};
const reply = responseContextRecord({
  citation: {
    version: 1,
    environmentId,
    threadId: threadTarget.threadId,
    messageId: MessageId.make("message:answer"),
    text: "Done. I added clamp.",
    start: 0,
    end: 20,
    prefix: "",
    suffix: "",
  },
  itemId: TurnItemId.make("item:answer"),
  subagents: [],
});
const uploadedFile = {
  type: "file" as const,
  id: "upload:report",
  name: file.name,
  mimeType: file.mimeType,
  sizeBytes: file.sizeBytes,
};

const comment = (id: string): ReviewCommentContextRecord => ({
  version: 1,
  kind: "review-comment",
  contextId: ComposerContextId.make(`review-comment_${id}`),
  label: "app.ts L4",
  sectionId: "file:src/app.ts",
  sectionTitle: "File comment",
  filePath: "src/app.ts",
  startIndex: 3,
  endIndex: 3,
  rangeLabel: "L4",
  text: id,
  diff: "const x = 1;",
});

describe("queued message file edits", () => {
  beforeEach(() => {
    useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
    cancelPreparingComposerImages(composerTargetKey(editTarget));
    cancelPreparingComposerImages(composerTargetKey(threadTarget));
  });

  it.each([{ images: [image], label: "mixed" }])(
    "preserves a generic file in a $label save",
    async ({ images }) => {
      const attachments = await prepareQueuedEditAttachments({
        existingAttachments: [],
        images,
        files: [file],
        uploadFiles: async () => [uploadedFile],
        readImage: async () => "data:image/png;base64,aW1hZ2U=",
      });
      expect(attachments.at(-1)).toEqual(uploadedFile);
      expect(attachments.length).toBe(images.length + 1);
      if (images.length > 0)
        expect(attachments[0]).toMatchObject({
          type: "image",
          dataUrl: "data:image/png;base64,aW1hZ2U=",
        });
    },
  );

  it("keeps every new edit attachment when the thread draft is already at its limit", () => {
    const store = useComposerDraftStore.getState();
    const atLimit = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) => ({
      ...file,
      id: `file:existing-${index}`,
      // Two different files can have identical metadata. Their chips must both survive.
      name: index === 0 ? file.name : `existing-${index}.pdf`,
    }));
    store.addFiles(threadTarget, atLimit);
    store.addFiles(editTarget, [file]);
    store.addImages(editTarget, [image]);
    expect(recoverQueuedMessageEdit({ editTarget, threadTarget, originalText: "" })).toEqual({
      outcome: "kept",
      skippedAttachmentCount: 0,
    });
    const draft = store.getComposerDraft(threadTarget);
    expect(draft?.files.map((entry) => entry.id)).toEqual([
      ...atLimit.map((entry) => entry.id),
      file.id,
    ]);
    expect(draft?.images.map((entry) => entry.id)).toEqual([image.id]);
  });

  it("appends the edit to a separate draft, with its contexts and model, instead of dropping it", () => {
    const store = useComposerDraftStore.getState();
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-edit" };
    const comment = {
      id: "review:1",
      sectionId: "section:1",
      sectionTitle: "src/a.ts",
      filePath: "src/a.ts",
      startIndex: 0,
      endIndex: 0,
      rangeLabel: "L1",
      text: "Rename this",
      diff: "+const a = 1;",
    };
    store.setPrompt(threadTarget, "Separate draft");
    store.setPrompt(editTarget, "Edited message");
    store.addFiles(editTarget, [file]);
    store.setReviewComments(editTarget, [comment]);
    store.setReplyTo(editTarget, reply);
    expect(
      recoverQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalText: "Original message",
        originalReplyTo: reply,
        modelSelection,
      }).outcome,
    ).toBe("kept");
    const draft = store.getComposerDraft(threadTarget);
    expect(draft?.prompt.startsWith("Separate draft\n\nEdited message")).toBe(true);
    expect(draft?.replyTo).toEqual(reply);
    expect(draft?.files).toEqual([file]);
    expect(draft?.reviewComments.map((entry) => entry.id)).toEqual([comment.id]);
    expect(draft?.modelSelectionByProvider[modelSelection.instanceId]?.model).toBe("gpt-edit");
    expect(store.getComposerDraft(editTarget)).toBeNull();
  });

  it("keeps the edit's reply as a quote when the thread draft already replies elsewhere", () => {
    const store = useComposerDraftStore.getState();
    const draftReply = responseContextRecord({
      citation: { ...reply.citation, messageId: MessageId.make("message:other") },
      itemId: TurnItemId.make("item:other"),
      subagents: [],
    });
    store.setPrompt(threadTarget, "Separate draft");
    store.setReplyTo(threadTarget, draftReply);
    store.setPrompt(editTarget, "Edited message");
    store.setReplyTo(editTarget, reply);
    expect(
      recoverQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalText: "Original message",
        originalReplyTo: reply,
      }).outcome,
    ).toBe("kept");
    const draft = store.getComposerDraft(threadTarget);
    expect(draft?.replyTo).toEqual(draftReply);
    expect(draft?.prompt).toBe(
      `Separate draft\n\n${serializeAssistantCitation(reply.citation)} Edited message`,
    );
  });

  it("brings the queued message's own chips into the thread draft with their payload", async () => {
    const store = useComposerDraftStore.getState();
    const terminalRecord = {
      version: 1 as const,
      kind: "terminal" as const,
      contextId: ComposerContextId.make("terminal_queued"),
      label: "build 2",
      terminalId: "terminal-1",
      terminalLabel: "build",
      lineStart: 2,
      lineEnd: 2,
      text: "error TS2322",
    };
    const imageRecord = {
      version: 1 as const,
      kind: "image" as const,
      contextId: ComposerContextId.make("image_queued"),
      label: "screen.png",
      attachmentId: "saved:image",
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 5,
    };
    const chips = [terminalRecord, imageRecord].map(formatComposerContextReference).join(" ");
    store.setPrompt(threadTarget, "Separate draft");
    const context = { version: 1 as const, records: [terminalRecord, imageRecord] };
    const loaded = hydrateMessageContext({
      threadId: threadTarget.threadId,
      sentText: `Original ${chips}`,
      context,
    });
    store.setPrompt(editTarget, `Edited ${chips}`);
    store.setTerminalContexts(editTarget, loaded.terminalContexts);
    const savedAttachmentLocalIds = new Map([["saved:image", "local:image"]]);
    expect(
      recoverQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalText: loaded.text,
        originalContextRecords: draftContextRecords(loaded),
        original: {
          context,
          savedAttachmentLocalIds,
          originalPreviewAnnotations: loaded.originalPreviewAnnotations,
        },
      }).outcome,
    ).toBe("kept");
    await restoreQueuedEditAttachments({
      attachments: [
        {
          type: "image",
          id: "saved:image",
          name: "screen.png",
          mimeType: "image/png",
          sizeBytes: 5,
        },
      ],
      target: threadTarget,
      localIds: savedAttachmentLocalIds,
      download: async (attachments) =>
        attachments.map(
          (attachment) => new File(["bytes"], attachment.name, { type: attachment.mimeType }),
        ),
    });
    const draft = store.getComposerDraft(threadTarget);
    expect(draft?.terminalContexts.map((context) => context.text)).toEqual(["error TS2322"]);
    expect(draft?.images.map((entry) => entry.id)).toEqual(["local:image"]);
    expect(
      collectComposerContextReferences(draft?.prompt ?? "").map((ref) => ref.contextId),
    ).toEqual([
      toKindScopedComposerContextId("terminal", draft!.terminalContexts[0]!.id),
      toKindScopedComposerContextId("image", "local:image"),
    ]);
    expect(draft?.prompt.startsWith("Separate draft\n\nEdited ")).toBe(true);
  });

  it("keeps the saved attachments that download when another fails", async () => {
    const saved = (id: string) => ({
      type: "file" as const,
      id,
      name: `${id}.txt`,
      mimeType: "text/plain",
      sizeBytes: 5,
    });
    const missing = formatComposerContextReference({
      kind: "file",
      contextId: toKindScopedComposerContextId("file", "local:b"),
      label: "b.txt",
    });
    useComposerDraftStore.getState().setPrompt(threadTarget, `Check ${missing}`);
    const result = await restoreQueuedEditAttachments({
      attachments: [saved("a"), saved("b"), saved("c")],
      target: threadTarget,
      localIds: new Map([
        ["a", "local:a"],
        ["b", "local:b"],
        ["c", "local:c"],
      ]),
      download: async ([attachment]) => {
        if (attachment?.id === "b") throw new Error("404");
        return [new File(["bytes"], attachment!.name, { type: attachment!.mimeType })];
      },
    });
    const draft = useComposerDraftStore.getState().getComposerDraft(threadTarget);
    expect(draft?.files.map((entry) => entry.id)).toEqual(["local:a", "local:c"]);
    expect(result.skippedAttachmentCount).toBe(1);
    expect(draft?.prompt).toBe("Check b.txt");
  });

  it("keeps the mentions and reply of a kept edit in the thread draft", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(editTarget, "Edited message");
    const thread = threadContextRecord(
      scopeThreadRef(environmentId, ThreadId.make("thread:other")),
      "Other",
    );
    const machine = environmentContextRecord(EnvironmentId.make("environment-vps"), "vps");
    store.addThreadContexts(editTarget, [thread]);
    store.addEnvironmentContexts(editTarget, [machine]);
    store.setReplyTo(editTarget, reply);
    const editedPrompt = store.getComposerDraft(editTarget)!.prompt;
    expect(
      recoverQueuedMessageEdit({ editTarget, threadTarget, originalText: "Original message" })
        .outcome,
    ).toBe("kept");
    expect(store.getComposerDraft(editTarget)).toBeNull();
    expect(store.getComposerDraft(threadTarget)).toMatchObject({
      prompt: editedPrompt,
      threadContexts: [thread],
      environmentContexts: [machine],
      replyTo: reply,
    });
  });

  it("keeps an edit that only removed a saved attachment or its reply", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(editTarget, "Original message");
    expect(
      recoverQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalText: "Original message",
        originalReplyTo: reply,
      }).outcome,
    ).toBe("kept");
    store.clearComposerContent(threadTarget);
    store.setPrompt(editTarget, "Original message");
    expect(
      recoverQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalText: "Original message",
        removedSavedAttachments: true,
      }).outcome,
    ).toBe("kept");
    expect(store.getComposerDraft(threadTarget)?.prompt).toBe("Original message");
    store.clearComposerContent(threadTarget);
    // An edit emptied to nothing leaves nothing to append.
    store.setPrompt(editTarget, " ");
    expect(
      recoverQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalText: "Original message",
        removedSavedAttachments: true,
      }).outcome,
    ).toBe("clean");
    expect(store.getComposerDraft(threadTarget)).toBeNull();
    expect(store.getComposerDraft(editTarget)).toBeNull();
  });

  it("keeps a dictated thread draft's voice origin when a typed edit is appended", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadTarget, "Dictated draft", "voice-transcription");
    store.setPrompt(editTarget, "Typed edit");
    expect(
      recoverQueuedMessageEdit({ editTarget, threadTarget, originalText: "Original message" })
        .outcome,
    ).toBe("kept");
    const draft = store.getComposerDraft(threadTarget);
    expect(draft?.prompt).toBe("Dictated draft\n\nTyped edit");
    expect(draft?.inputOrigin).toBe("voice-transcription");
  });

  it("leaves the thread draft alone when the edit had no changes", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadTarget, "Separate draft");
    store.setPrompt(editTarget, "Original message");
    store.setReplyTo(editTarget, structuredClone(reply));
    expect(
      recoverQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalText: "Original message",
        originalReplyTo: reply,
      }).outcome,
    ).toBe("clean");
    expect(store.getComposerDraft(threadTarget)?.prompt).toBe("Separate draft");
    expect(store.getComposerDraft(editTarget)).toBeNull();
  });

  it.each([
    { edit: "untouched", text: "note", result: "clean" },
    { edit: "changed", text: "Edited note", result: "kept" },
  ])("reports $result when the only comment of a queued edit is $edit", ({ text, result }) => {
    const store = useComposerDraftStore.getState();
    const record = comment("note");
    const loaded = hydrateMessageContext({
      threadId: threadTarget.threadId,
      sentText: `${formatComposerContextReference(record)} check this`,
      context: { version: 1, records: [record] },
    });
    store.setPrompt(threadTarget, "Separate draft");
    store.setReviewComments(threadTarget, [
      { ...loaded.reviewComments[0]!, text: "Existing note" },
    ]);
    store.setPrompt(editTarget, loaded.text);
    store.setReviewComments(
      editTarget,
      loaded.reviewComments.map((entry) => ({ ...entry, text })),
    );
    expect(
      recoverQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalText: loaded.text,
        originalContextRecords: draftContextRecords(loaded),
      }).outcome,
    ).toBe(result);
    const draft = store.getComposerDraft(threadTarget)!;
    expect(draft.reviewComments.map((entry) => entry.text)).toEqual(
      result === "kept" ? ["Existing note", text] : ["Existing note"],
    );
    expect(collectComposerContextReferences(draft.prompt).map((chip) => chip.contextId)).toEqual(
      draft.reviewComments.map((entry) =>
        toKindScopedComposerContextId("review-comment", entry.id),
      ),
    );
  });

  it("loads the records an older saved edit lacks, except those whose chip was deleted", () => {
    const store = useComposerDraftStore.getState();
    const records = [comment("kept"), comment("deleted")];
    const [keptChip, deletedChip] = records.map(formatComposerContextReference);
    store.setPrompt(editTarget, `${keptChip} edited`);
    backfillResumedQueuedEditDraft(
      editTarget,
      hydrateMessageContext({
        threadId: threadTarget.threadId,
        sentText: `${keptChip} ${deletedChip} original`,
        context: { version: 1, records },
      }),
    );
    expect(store.getComposerDraft(editTarget)).toMatchObject({
      prompt: `${keptChip} edited`,
      reviewComments: [{ text: "kept" }],
    });
  });

  it.each([
    { edit: "changed", modelSelection: changedModelSelection, outcome: "kept" },
    { edit: "unchanged", modelSelection: originalModelSelection, outcome: "clean" },
  ])("reports $outcome for an edit whose model is $edit", ({ modelSelection, outcome }) => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(editTarget, "Original message");
    store.setModelSelection(editTarget, modelSelection, { explicit: true });
    expect(
      recoverQueuedMessageEdit({
        editTarget,
        threadTarget,
        originalText: "Original message",
        originalModelSelection,
        modelSelection: originalModelSelection,
      }).outcome,
    ).toBe(outcome);
    expect(store.getComposerDraft(editTarget)).toBeNull();
    if (outcome === "kept") {
      expect(
        store.getComposerDraft(threadTarget)?.modelSelectionByProvider[modelSelection.instanceId],
      ).toEqual(changedModelSelection);
    } else {
      expect(store.getComposerDraft(threadTarget)).toBeNull();
    }
  });

  it("restores a rescued edit's saved attachments as draft images and files", async () => {
    const store = useComposerDraftStore.getState();
    const savedImage = {
      type: "image" as const,
      id: "saved:image",
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 5,
    };
    const restored = await restoreQueuedEditAttachments({
      attachments: [savedImage, uploadedFile],
      target: threadTarget,
      download: async (attachments) =>
        attachments.map(
          (attachment) => new File(["bytes"], attachment.name, { type: attachment.mimeType }),
        ),
    });
    expect(restored.skippedAttachmentCount).toBe(0);
    const draft = store.getComposerDraft(threadTarget);
    expect(draft?.images.map((entry) => entry.name)).toEqual(["screen.png"]);
    expect(draft?.files.map((entry) => entry.name)).toEqual(["report.pdf"]);
  });

  it.each([
    { edit: "changed text", prompt: "Edited message", threadPrompt: "Edited message" },
    { edit: "only a screenshot", prompt: "Original message", threadPrompt: "Original message" },
    { edit: "its text cleared", prompt: null, threadPrompt: undefined },
  ])(
    "keeps a screenshot still preparing in a queued edit with $edit",
    ({ prompt, threadPrompt }) => {
      const store = useComposerDraftStore.getState();
      if (prompt !== null) store.setPrompt(editTarget, prompt);
      const preparing = {
        id: "image:preparing",
        name: "shot.png",
        file: image.file,
        hidden: false,
      };
      addPreparingComposerImages(composerTargetKey(editTarget), [preparing]);
      expect(
        recoverQueuedMessageEdit({ editTarget, threadTarget, originalText: "Original message" }),
      ).toEqual({ outcome: "kept", skippedAttachmentCount: 0 });
      expect(store.getComposerDraft(threadTarget)?.prompt).toBe(threadPrompt);
      expect(store.getComposerDraft(editTarget)).toBeNull();
      expect(getPreparingComposerImages(composerTargetKey(editTarget))).toEqual([]);
      expect(getPreparingComposerImages(composerTargetKey(threadTarget))).toEqual([preparing]);
      expect(movedPreparingImageThread(preparing)).toEqual(threadTarget);
    },
  );

  it("appends an edit's text and preparing screenshot to a thread draft preparing its own", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadTarget, "Separate draft");
    store.setPrompt(editTarget, "Edited message");
    const shot = { name: "shot.png", file: image.file, hidden: false };
    const threadShot = { ...shot, id: "image:thread" };
    const editShot = { ...shot, id: "image:edit" };
    addPreparingComposerImages(composerTargetKey(threadTarget), [threadShot]);
    addPreparingComposerImages(composerTargetKey(editTarget), [editShot]);
    expect(
      recoverQueuedMessageEdit({ editTarget, threadTarget, originalText: "Original message" })
        .outcome,
    ).toBe("kept");
    expect(store.getComposerDraft(threadTarget)?.prompt).toBe("Separate draft\n\nEdited message");
    expect(getPreparingComposerImages(composerTargetKey(threadTarget))).toEqual([
      threadShot,
      editShot,
    ]);
  });
});

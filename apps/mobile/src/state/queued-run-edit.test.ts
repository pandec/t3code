import { describe, expect, it, vi } from "vite-plus/test";
import { mSource } from "gt-react-native";
import * as Atom from "effect/reactivity/Atom";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  formatComposerContextReference,
  restoreAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import { MessageId, RunId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  ComposerContextId,
  type ComposerContextRecord,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { startComposerDraftOperation } from "./composerDraftOperations";

const harness = vi.hoisted(() => ({
  shells: new Map<string, unknown>(),
  details: new Map<string, unknown>(),
}));

vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
    list() {
      return [];
    }
  },
  File: class {
    exists = false;
    parentDirectory = null;
    create() {}
    moveSync() {}
    async text() {
      return JSON.stringify({ schemaVersion: 1, drafts: {} });
    }
    write() {}
  },
  Paths: { document: { uri: "file:///documents" } },
}));

vi.mock("../lib/composerContextClipboard", () => ({
  downloadServerAttachmentToDraft: vi.fn(async () => {
    throw new Error("offline");
  }),
}));

vi.mock("../lib/uuid", () => {
  let next = 0;
  return { uuidv4: () => `uuid-${++next}`, randomHex: () => "0000" };
});

vi.mock("./threads", async () => {
  const Atom = await import("effect/reactivity/Atom");
  const key = (ref: { environmentId: string; threadId: string }) =>
    `${ref.environmentId}:${ref.threadId}`;
  return {
    threadEnvironment: { setModelSelection: {} },
    environmentThreadShells: {
      quietThreadShellAtom: (ref: { environmentId: string; threadId: string }) =>
        Atom.make(harness.shells.get(key(ref)) ?? null),
    },
    environmentThreadDetails: {
      quietThreadAtom: (ref: { environmentId: string; threadId: string }) =>
        Atom.make(harness.details.get(key(ref)) ?? null),
    },
  };
});

vi.mock("../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("./session", () => ({ readEnvironmentScope: () => false }));

import { selectThreadModel } from "./thread-model-selection";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import {
  activeComposerDraftKey,
  startQueuedRunEditSave,
  beginQueuedRunEdit,
  getQueuedRunEdit,
  queuedEditDraftKey,
  rebindQueuedEditContext,
  removeQueuedRunEditAttachment,
  resolveQueuedEditPayload,
  type QueuedRunEdit,
} from "./queued-run-edit";
import { threadComposerErrorsAtom } from "./thread-composer-error";
import {
  flushComposerDrafts,
  getComposerDraftSnapshot,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";
import { getStagedThreadSettings } from "./use-thread-staged-settings";

const image = (id: string): ChatAttachment => ({
  type: "image",
  id: ChatAttachmentId.make(id),
  name: `${id}.png`,
  mimeType: "image/png",
  sizeBytes: 10,
});

const file = (id: string): ChatAttachment => ({
  type: "file",
  id: ChatAttachmentId.make(id),
  name: `${id}.txt`,
  mimeType: "text/plain",
  sizeBytes: 10,
});

function edit(attachments: ReadonlyArray<ChatAttachment>): QueuedRunEdit {
  return {
    runId: RunId.make("run-1"),
    messageId: MessageId.make("message-1"),
    originalText: "original",
    existingAttachments: attachments,
  };
}

function record(attachment: ChatAttachment, index: number): ComposerContextRecord {
  const binding = {
    version: 1,
    contextId: ComposerContextId.make(`ctx-${index}`),
    label: attachment.name,
    attachmentId: attachment.id,
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
  } as const;
  return attachment.type === "image" ? { ...binding, kind: "image" } : { ...binding, kind: "file" };
}

function context(attachmentIds: ReadonlyArray<string>): OrchestrationMessageContext {
  return { version: 1, records: attachmentIds.map((id, index) => record(image(id), index)) };
}

function queuedRuns(runId: RunId) {
  return Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
    { id: runId, status: "queued" },
  ]);
}

/** Resolves with the next composer notice set for the thread. */
function nextComposerError(threadKey: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const cancel = appAtomRegistry.subscribe(threadComposerErrorsAtom, (errors) => {
      const message = errors[threadKey]?.message;
      if (message === undefined) return;
      cancel();
      resolve(message);
    });
  });
}

describe("resolveQueuedEditPayload", () => {
  it("resends the kept server attachments ahead of the newly uploaded ones", () => {
    const payload = resolveQueuedEditPayload({
      edit: edit([image("kept")]),
      draftContext: undefined,
      draftAttachments: [{ id: "draft-1" }],
      uploaded: [image("uploaded")],
    });

    expect(payload.attachments.map((attachment) => attachment.id)).toEqual(["kept", "uploaded"]);
  });

  it("rebinds context records from the draft's ids to the uploaded ones", () => {
    const payload = resolveQueuedEditPayload({
      edit: edit([]),
      draftContext: context(["draft-1"]),
      draftAttachments: [{ id: "draft-1" }],
      uploaded: [image("uploaded")],
    });

    expect(payload.context?.records).toEqual([
      expect.objectContaining({ attachmentId: "uploaded" }),
    ]);
  });

  it("drops the record of an attachment the user removed", () => {
    const payload = resolveQueuedEditPayload({
      edit: edit([image("kept")]),
      draftContext: context(["kept", "gone"]),
      draftAttachments: [],
      uploaded: [],
    });

    expect(payload.attachments.map((attachment) => attachment.id)).toEqual(["kept"]);
    expect(payload.context?.records).toEqual([expect.objectContaining({ attachmentId: "kept" })]);
  });

  it("sends an empty context when the user removed the message's only record", () => {
    const notes: ChatAttachment = { ...image("notes"), type: "file", mimeType: "text/plain" };
    const chip = record(notes, 0);
    const originalText = `Summarize ${formatComposerContextReference(chip)}`;
    const payload = resolveQueuedEditPayload({
      edit: { ...edit([notes]), originalText, context: { version: 1, records: [chip] } },
      draftContext: undefined,
      draftAttachments: [],
      uploaded: [],
    });

    expect(payload.attachments).toEqual([]);
    expect(payload.context).toEqual({ version: 1, records: [] });
  });

  it("drops a server file whose chip left the text, and keeps an image as a draft does", () => {
    const attachments = [file("gone"), file("kept"), image("photo"), file("unchipped")];
    const records = attachments.map(record);
    const [gone, kept, photo] = records;
    const payload = resolveQueuedEditPayload({
      edit: {
        ...edit(attachments),
        originalText: [gone!, kept!, photo!].map(formatComposerContextReference).join(" "),
        context: { version: 1, records },
      },
      draftContext: { version: 1, records: [kept!] },
      draftAttachments: [],
      uploaded: [],
    });

    expect(payload.attachments.map((attachment) => attachment.id)).toEqual([
      "kept",
      "photo",
      "unchipped",
    ]);
  });
});

describe("rebindQueuedEditContext", () => {
  it("points saved-attachment chips at the rescued copies and leaves the rest alone", () => {
    const rebound = rebindQueuedEditContext(
      context(["saved-1", "new-draft"]),
      new Map([["saved-1", "local-1"]]),
    );
    expect(
      rebound?.records.map((record) => ("attachmentId" in record ? record.attachmentId : null)),
    ).toEqual(["local-1", "new-draft"]);
    expect(rebindQueuedEditContext(undefined, new Map([["saved-1", "local-1"]]))).toBeUndefined();
  });
});

describe("beginQueuedRunEdit", () => {
  it.each(["", "Ultrathink:\n"])(
    "opens attachment-only edits without the placeholder and treats them as untouched (%j)",
    (prefix) => {
      const threadKey = `env-exit:attachment-only-${prefix.length}`;
      const original = {
        ...edit([image("kept")]),
        originalText: prefix + ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
      };
      const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>(
        [{ id: original.runId, status: "queued" }],
      );
      beginQueuedRunEdit(threadKey, original, runs);
      const draft = getComposerDraftSnapshot(queuedEditDraftKey(threadKey, original.runId));
      expect(draft.text).toBe(prefix.trimEnd());
      expect(
        restoreAttachmentOnlyBootstrapPrompt(draft.text, original.existingAttachments.length > 0),
      ).toBe(original.originalText);
      expect(getQueuedRunEdit(threadKey)).toEqual({ ...original, originalText: prefix.trimEnd() });
      appAtomRegistry.set(runs, [{ id: original.runId, status: "running" }]);
      expect(getQueuedRunEdit(threadKey)).toBeNull();
      expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBeUndefined();
    },
  );

  it.each(["polish it $ui-taste", "ask model:codex/gpt-5"])(
    "keeps a trailing chip and treats the edit as untouched (%j)",
    (sentText) => {
      const threadKey = `env-exit:thread-trailing-${sentText}`;
      const runId = RunId.make("run-1");
      const runs = queuedRuns(runId);
      beginQueuedRunEdit(threadKey, { ...edit([]), originalText: sentText }, runs);

      expect(getComposerDraftSnapshot(queuedEditDraftKey(threadKey, runId)).text).toBe(
        `${sentText} `,
      );
      appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);
      expect(getComposerDraftSnapshot(threadKey).text).toBe("");
      expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBeUndefined();
    },
  );

  it("drops the chip of a saved attachment it could not download", async () => {
    const threadKey = "env-exit:thread-recover-chips";
    const runId = RunId.make("run-1");
    const runs = queuedRuns(runId);
    const withChip = context(["kept"]);
    const chip = formatComposerContextReference(withChip.records[0]!);
    beginQueuedRunEdit(
      threadKey,
      { ...edit([image("kept")]), originalText: `look ${chip}`, context: withChip },
      runs,
    );
    setComposerDraftText(queuedEditDraftKey(threadKey, runId), `look closer ${chip}`);
    const notice = nextComposerError(threadKey);

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);
    await notice;

    const recovered = getComposerDraftSnapshot(threadKey);
    expect(recovered.text).toContain("look closer");
    expect(recovered.text).not.toContain(chip);
    expect(recovered.context).toBeUndefined();
  });

  it("appends an annotation to an occupied draft after its screenshot download fails", async () => {
    const threadKey = "env-exit:thread-annotation";
    const runId = RunId.make("run-1");
    const runs = queuedRuns(runId);
    const screenshot = record(image("shot"), 0);
    const annotation = {
      version: 1,
      kind: "preview-annotation",
      contextId: ComposerContextId.make("annotation"),
      label: "Button",
      annotationId: "button",
      pageUrl: "https://example.com",
      pageTitle: null,
      comment: "Keep the cart",
      targetSummary: "Button",
      styleChanges: [],
    } as const;
    const chip = formatComposerContextReference(annotation);
    setComposerDraftText(threadKey, "other work");
    beginQueuedRunEdit(
      threadKey,
      {
        ...edit([image("shot")]),
        originalText: chip,
        context: {
          version: 1,
          records: [{ ...annotation, screenshotContextId: screenshot.contextId }, screenshot],
        },
      },
      runs,
    );
    setComposerDraftText(queuedEditDraftKey(threadKey, runId), `fix ${chip}`);
    const notice = nextComposerError(threadKey);
    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);
    await notice;

    const recovered = getComposerDraftSnapshot(threadKey);
    expect(recovered.text).toBe(`other work\n\nfix ${chip}`);
    expect(recovered.context?.records).toEqual([annotation]);
    expect(recovered.attachments).toEqual([]);
  });

  it("does not bring back a saved file whose chip the edit removed", async () => {
    const threadKey = "env-exit:thread-unchipped-file";
    const runId = RunId.make("run-1");
    const runs = queuedRuns(runId);
    const gone = record(file("gone"), 0);
    beginQueuedRunEdit(
      threadKey,
      {
        ...edit([file("gone")]),
        originalText: `see ${formatComposerContextReference(gone)}`,
        context: { version: 1, records: [gone] },
      },
      runs,
    );
    setComposerDraftText(queuedEditDraftKey(threadKey, runId), "see nothing");
    const notice = nextComposerError(threadKey);

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);

    expect(await notice).toBe(
      "That message is no longer queued. Your edit is back in the composer.",
    );
  });

  it("appends a changed edit to an occupied draft and stages its model, without the composer mounted", async () => {
    const threadKey = "env-exit:thread-exit";
    const runId = RunId.make("run-1");
    const threadModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const runModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
    harness.shells.set(threadKey, {
      modelSelection: threadModel,
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    harness.details.set(threadKey, {
      projection: { runs: [{ id: runId, modelSelection: runModel }] },
    });
    const runs = queuedRuns(runId);
    setComposerDraftText(threadKey, "other work");
    beginQueuedRunEdit(threadKey, { ...edit([]), inputOrigin: "voice-transcription" }, runs);
    setComposerDraftText(queuedEditDraftKey(threadKey, runId), "changed");
    const notice = nextComposerError(threadKey);

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(await notice).toBe(
      "That message is no longer queued. Your edit is back in the composer.",
    );
    const draft = getComposerDraftSnapshot(threadKey);
    expect(draft.text).toContain("other work");
    expect(draft.text).toContain("changed");
    expect(draft.inputOrigin).toBe("voice-transcription");
    expect(getStagedThreadSettings(threadKey)?.modelSelection).toEqual({
      value: runModel,
      baseline: threadModel,
    });
  });

  it("brings saved attachments back and reports the ones it could not download", async () => {
    const threadKey = "env-exit:thread-saved";
    const runId = RunId.make("run-1");
    const runs = queuedRuns(runId);
    beginQueuedRunEdit(threadKey, edit([image("kept")]), runs);
    setComposerDraftText(queuedEditDraftKey(threadKey, runId), "changed");
    const notice = nextComposerError(threadKey);

    appAtomRegistry.set(runs, [{ id: runId, status: "cancelled" }]);

    expect(await notice).toBe(
      "That message is no longer queued. Your edit is back in the composer without 1 saved attachment that could not be downloaded.",
    );
  });

  it("discards an edit cleared to nothing when the run starts", () => {
    const threadKey = "env-exit:thread-cleared";
    const runId = RunId.make("run-1");
    const runs = queuedRuns(runId);
    beginQueuedRunEdit(threadKey, edit([]), runs);
    setComposerDraftText(queuedEditDraftKey(threadKey, runId), "");

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(getComposerDraftSnapshot(threadKey).text).toBe("");
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBe(
      "That message is no longer queued, so the edit was discarded.",
    );
  });

  it("keeps an edit whose only change is an image still importing, and the image follows", async () => {
    await waitForComposerDraftsLoaded();
    const threadKey = "env-exit:thread-importing";
    const runId = RunId.make("run-1");
    const runs = queuedRuns(runId);
    setComposerDraftText(threadKey, "other work");
    beginQueuedRunEdit(threadKey, edit([]), runs);
    const paste = startComposerDraftOperation(queuedEditDraftKey(threadKey, runId));
    paste.startAttachmentImport();

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);
    await flushComposerDrafts();

    expect(getComposerDraftSnapshot(threadKey).text).toBe("other work\n\noriginal");
    expect(paste.signal.aborted).toBe(false);
    expect(paste.draftKey()).toBe(threadKey);
    paste.finish();
  });

  it("removes a server attachment's chip from the edit text along with its thumbnail", () => {
    const threadKey = "env-exit:thread-removed-chip";
    const runId = RunId.make("run-1");
    const runs = queuedRuns(runId);
    const withChips = context(["kept", "gone"]);
    const [keptRecord, goneRecord] = withChips.records;
    const originalText = `look ${formatComposerContextReference(keptRecord!)} and ${formatComposerContextReference(goneRecord!)}`;
    beginQueuedRunEdit(
      threadKey,
      { ...edit([image("kept"), image("gone")]), originalText, context: withChips },
      runs,
    );

    removeQueuedRunEditAttachment(threadKey, "gone");

    const draft = getComposerDraftSnapshot(queuedEditDraftKey(threadKey, runId));
    expect(draft.text).toContain(formatComposerContextReference(keptRecord!));
    expect(draft.text).not.toContain(formatComposerContextReference(goneRecord!));
    expect(draft.context?.records.map((record) => record.contextId)).toEqual([
      keptRecord!.contextId,
    ]);
  });

  it("closes an untouched edit silently", () => {
    const threadKey = "env-exit:thread-untouched";
    const runId = RunId.make("run-1");
    const runs = queuedRuns(runId);
    beginQueuedRunEdit(threadKey, edit([]), runs);

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]).toBeUndefined();
  });

  it("treats a removed server attachment as a change when the run starts", async () => {
    const threadKey = "env-exit:thread-removed";
    const runId = RunId.make("run-1");
    const runs = queuedRuns(runId);
    beginQueuedRunEdit(threadKey, edit([image("kept"), image("other")]), runs);
    removeQueuedRunEditAttachment(threadKey, "kept");
    const notice = nextComposerError(threadKey);

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(await notice).toContain("Your edit is back in the composer");
  });
});

describe("activeComposerDraftKey", () => {
  const threadKey = "env:thread";
  const editKey = queuedEditDraftKey(threadKey, RunId.make("run-1"));

  it("keeps a queued edit's draft while that edit is open", () => {
    expect(activeComposerDraftKey(threadKey, editKey, edit([]))).toBe(editKey);
  });

  it("falls back to the thread's draft once the edit has ended", () => {
    expect(activeComposerDraftKey(threadKey, editKey, null)).toBe(threadKey);
  });
});

it("blocks model and option picks while a queued edit save is in flight", () => {
  const ref = {
    environmentId: EnvironmentId.make("env-model-save"),
    threadId: ThreadId.make("thread"),
  };
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  const originalSelection = { instanceId: ProviderInstanceId.make("codex"), model: "original" };
  const edited = { ...edit([]), modelSelection: originalSelection };
  const draftKey = queuedEditDraftKey(threadKey, edited.runId);
  const runs = Atom.make([{ id: edited.runId, status: "queued" }]);
  beginQueuedRunEdit(threadKey, edited, runs);
  const finishSave = startQueuedRunEditSave(threadKey)!;
  const changed = {
    ...originalSelection,
    model: "changed",
    options: [{ id: "effort", value: "high" }],
  };
  const thread = {
    modelSelection: originalSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
  } as const;
  selectThreadModel({ ...ref, draftKey }, changed, thread, mSource);
  expect(getComposerDraftSnapshot(draftKey).modelSelection).toEqual(originalSelection);
  finishSave(false);
  selectThreadModel({ ...ref, draftKey }, changed, thread, mSource);
  expect(getComposerDraftSnapshot(draftKey).modelSelection).toEqual(changed);
});

it("stages a confirmed model pick on an existing thread without giving its draft a model", () => {
  const ref = {
    environmentId: EnvironmentId.make("env-model-pick"),
    threadId: ThreadId.make("thread"),
  };
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  const thread = {
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
  } as const;
  const picked = { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-4-1" };

  selectThreadModel(ref, picked, thread, mSource);

  expect(getStagedThreadSettings(threadKey)?.modelSelection).toEqual({
    value: picked,
    baseline: thread.modelSelection,
  });
  expect(getComposerDraftSnapshot(threadKey).modelSelection).toBeUndefined();
});

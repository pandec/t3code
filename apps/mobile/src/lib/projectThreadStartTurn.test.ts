import { ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { serializeComposerMessageForServer } from "./composerContext";

import {
  buildProjectThreadStartTurnInput,
  deriveThreadTitleFromPrompt,
  type ProjectThreadStartTurnSpec,
} from "./projectThreadStartTurn";

describe("project thread title", () => {
  it.each([
    {
      type: "image" as const,
      name: "photo.png",
      mimeType: "image/png",
      text: "![photo.png](t3-context://v1/image/photo)",
      title: "Attached image",
    },
    {
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      text: "",
      title: "File: report.pdf",
    },
    {
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      text: "[report.pdf](t3-context://v1/file/report)",
      title: "report.pdf",
    },
  ])("titles a $type-only message without changing its data", ({ text, title, ...attachment }) => {
    const uploadedAttachments = [{ ...attachment, id: "prepared-attachment", sizeBytes: 3 }];
    const wire = serializeComposerMessageForServer(text, undefined);
    const spec = {
      projectId: ProjectId.make("project"),
      projectCwd: "/workspace",
      threadId: "image-thread",
      commandId: "image-command",
      messageId: "image-message",
      createdAt: "2026-09-04T00:00:00Z",
      ...wire,
      titleText: text,
      uploadedAttachments,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceMode: "local",
      branch: null,
      worktreePath: null,
      startFromOrigin: false,
      worktreeBranchName: "unused",
    } satisfies ProjectThreadStartTurnSpec;
    const input = buildProjectThreadStartTurnInput(spec);

    expect(input.titleSeed).toBe(title);
    expect(input.bootstrap.createThread.title).toBe(input.titleSeed);
    expect(input.message.attachments).toEqual(uploadedAttachments);
    expect(input.message.text).toBe(wire.text);
    const relaunched = buildProjectThreadStartTurnInput({
      ...spec,
      threadId: "local-relaunch",
      text: input.message.text,
      titleText: input.bootstrap.createThread.title,
    });
    expect(relaunched.titleSeed).toBe(title);
    expect(relaunched.message.text).toBe(wire.text);
    expect(relaunched.message.attachments).toEqual(uploadedAttachments);
  });

  it("starts a worktree of a plain project folder from each repository's default branch", () => {
    const input = buildProjectThreadStartTurnInput({
      projectId: ProjectId.make("project"),
      projectCwd: "/workspace",
      threadId: "thread",
      commandId: "command",
      messageId: "message",
      createdAt: "2026-09-04T00:00:00Z",
      text: "Fix the build",
      uploadedAttachments: [],
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceMode: "worktree",
      branch: null,
      worktreePath: null,
      startFromOrigin: false,
      worktreeRepositories: ["/workspace/api"],
      worktreeBranchName: "t3/new",
    });

    expect(input.bootstrap.prepareWorktree).toEqual({
      projectCwd: "/workspace",
      baseBranch: "HEAD",
      branch: "t3/new",
      repositories: [{ path: "/workspace/api" }],
    });
  });

  it("shortens a long prompt without splitting an emoji", () => {
    expect(deriveThreadTitleFromPrompt(`${"a".repeat(68)}😀 and the rest of the prompt`)).toBe(
      `${"a".repeat(68)}...`,
    );
  });

  it("keeps Arabic number signs with their digits at the prompt title cutoff", () => {
    expect(deriveThreadTitleFromPrompt(`${"a".repeat(68)}\u0600\u0661 notes`)).toBe(
      `${"a".repeat(68)}...`,
    );
  });
});

describe("project thread voice origin and group", () => {
  it("forwards a dictated origin and a custom group only when present", () => {
    const spec = {
      projectId: ProjectId.make("project"),
      projectCwd: "/workspace",
      threadId: "voice-thread",
      commandId: "voice-command",
      messageId: "voice-message",
      createdAt: "2026-10-04T00:00:00Z",
      text: "Fix the parser",
      uploadedAttachments: [],
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      workspaceMode: "local" as const,
      branch: null,
      worktreePath: null,
      startFromOrigin: false,
      worktreeBranchName: "unused",
    };
    expect(
      buildProjectThreadStartTurnInput({ ...spec, inputOrigin: "voice-transcription" }).message
        .inputOrigin,
    ).toBe("voice-transcription");
    expect(buildProjectThreadStartTurnInput(spec).message).not.toHaveProperty("inputOrigin");
    expect(
      buildProjectThreadStartTurnInput({ ...spec, customGroupId: "group-work" }).bootstrap
        .createThread.customGroupId,
    ).toBe("group-work");
    expect(
      buildProjectThreadStartTurnInput({ ...spec, customGroupId: null }).bootstrap.createThread,
    ).not.toHaveProperty("customGroupId");
  });
});

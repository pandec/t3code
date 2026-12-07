import { describe, expect, it, vi } from "vite-plus/test";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { SidebarProjectAccentColor } from "@t3tools/contracts/settings";
import { resolveThreadReferenceCopyTarget } from "@t3tools/client-runtime/thread-reference";
import type { Thread } from "../types";
import { makeThreadFixture } from "../test-fixtures";
import {
  buildPullRequestCopyActionItems,
  buildProjectActionItems,
  buildThreadActionItems,
  buildMoveToGroupItems,
  buildRenameThreadViewItems,
  buildSnoozeThreadViewItems,
  enumerateCommandPaletteItems,
  filterCommandPaletteGroups,
  reduceCommandPaletteUiState,
  resolveAddProjectEntry,
  resolveThreadUtilityOpenTarget,
  createCommandPaletteSearchState,
  reduceCommandPaletteSearchState,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
  type CommandPaletteProject,
  type CommandPaletteUiState,
} from "./CommandPalette.logic";

describe("buildPullRequestCopyActionItems", () => {
  const threadRef = scopeThreadRef(
    EnvironmentId.make("environment-local"),
    ThreadId.make("thread-current"),
  );
  const prUrl = "https://github.com/example/repo/pull/42";

  it.each([
    { name: "no PR", linkedPullRequestUrl: null, openPanelPullRequestUrl: undefined, hasPr: false },
    {
      name: "linked PR",
      linkedPullRequestUrl: prUrl,
      openPanelPullRequestUrl: undefined,
      hasPr: true,
    },
    {
      name: "loading PR panel",
      linkedPullRequestUrl: prUrl,
      openPanelPullRequestUrl: null,
      hasPr: false,
    },
    {
      name: "open PR panel",
      linkedPullRequestUrl: null,
      openPanelPullRequestUrl: prUrl,
      hasPr: true,
    },
  ])(
    "offers Copy PR link only for a PR reference with $name",
    async ({ linkedPullRequestUrl, openPanelPullRequestUrl, hasPr }) => {
      const copy = vi.fn(async () => undefined);
      const reference = resolveThreadReferenceCopyTarget({
        threadRef,
        title: "Current thread",
        linkedPullRequestUrl,
        openPanelPullRequestUrl,
      });
      const items = buildPullRequestCopyActionItems({ reference, icon: null, copy });
      expect(items.map((item) => item.title)).toEqual(hasPr ? ["Copy PR link"] : []);
      if (hasPr) {
        await items[0]!.run();
        expect(copy).toHaveBeenLastCalledWith(
          expect.objectContaining({ kind: "pull-request", value: prUrl }),
        );
      }
    },
  );

  it("offers nothing without a reference", () => {
    expect(buildPullRequestCopyActionItems({ reference: null, icon: null, copy: vi.fn() })).toEqual(
      [],
    );
  });
});

describe("resolveThreadUtilityOpenTarget", () => {
  const rename: CommandPaletteSubmenuItem = {
    kind: "submenu",
    value: "rename",
    title: "Rename",
    searchTerms: [],
    icon: null,
    addonIcon: null,
    shortcutCommand: "thread.rename",
    groups: [],
    initialQuery: "Old title",
  };
  const snooze: CommandPaletteSubmenuItem = {
    ...rename,
    value: "snooze",
    shortcutCommand: "thread.snooze",
  };
  const wake: CommandPaletteActionItem = {
    kind: "action",
    value: "wake",
    title: "Wake",
    searchTerms: [],
    icon: null,
    shortcutCommand: "thread.snooze",
    run: async () => undefined,
  };
  const ready = { hasThreadTarget: true, threadLoaded: true, capabilitiesLoaded: true };

  it("waits for the target thread and snooze capability snapshot", () => {
    expect(
      resolveThreadUtilityOpenTarget({
        ...ready,
        kind: "rename-thread",
        items: [],
        threadLoaded: false,
      }),
    ).toBe("wait");
    expect(
      resolveThreadUtilityOpenTarget({
        ...ready,
        kind: "snooze-thread",
        items: [],
        capabilitiesLoaded: false,
      }),
    ).toBe("wait");
    expect(
      resolveThreadUtilityOpenTarget({
        ...ready,
        kind: "rename-thread",
        items: [rename],
        capabilitiesLoaded: false,
      }),
    ).toBe(rename);
    expect(
      resolveThreadUtilityOpenTarget({ ...ready, kind: "snooze-thread", items: [snooze] }),
    ).toBe(snooze);
  });

  it("does not enter disabled or unsupported actions or act without a thread", () => {
    expect(
      resolveThreadUtilityOpenTarget({
        ...ready,
        kind: "snooze-thread",
        items: [{ ...snooze, disabled: true }],
      }),
    ).toBeNull();
    expect(
      resolveThreadUtilityOpenTarget({ ...ready, kind: "snooze-thread", items: [] }),
    ).toBeNull();
    expect(
      resolveThreadUtilityOpenTarget({
        ...ready,
        kind: "rename-thread",
        items: [],
        hasThreadTarget: false,
        threadLoaded: false,
      }),
    ).toBeNull();
  });

  it("resolves the same shortcut to Wake for a snoozed thread", () => {
    expect(
      resolveThreadUtilityOpenTarget({ ...ready, kind: "snooze-thread", items: [rename, wake] }),
    ).toBe(wake);
  });
});

describe("buildMoveToGroupItems", () => {
  it("leads with No group and disables the thread's current group", async () => {
    const move = vi.fn(async () => undefined);
    const items = buildMoveToGroupItems({
      groups: [
        { id: "g1", name: "Backend" },
        { id: "g2", name: "Frontend" },
      ],
      currentGroupId: "g2",
      icon: null,
      move,
    });
    expect(items.map((item) => [item.value, item.disabled ?? false])).toEqual([
      ["group:none", false],
      ["group:g1", false],
      ["group:g2", true],
    ]);
    await items[0]!.run();
    await items[1]!.run();
    expect(move.mock.calls).toEqual([[null], ["g1"]]);
  });
});

describe("buildRenameThreadViewItems", () => {
  const baseInput = {
    currentTitle: "Old title",
    canRegenerateTitle: true,
    isRegeneratingTitle: false,
    renameIcon: null,
    regenerateIcon: null,
    rename: async () => undefined,
    regenerate: async () => undefined,
  };

  it("disables the commit row for blank or unchanged drafts", () => {
    expect(buildRenameThreadViewItems({ ...baseInput, draft: "  " })[0]?.disabled).toBe(true);
    expect(buildRenameThreadViewItems({ ...baseInput, draft: " Old title " })[0]?.disabled).toBe(
      true,
    );
    expect(buildRenameThreadViewItems({ ...baseInput, draft: "New" })[0]?.disabled).toBeUndefined();
  });

  it("commits the trimmed draft and gates regeneration on capability and state", async () => {
    const rename = vi.fn(async () => undefined);
    const items = buildRenameThreadViewItems({ ...baseInput, draft: "  New title ", rename });
    await items[0]!.run();
    expect(rename).toHaveBeenCalledWith("New title");
    expect(items[1]?.value).toBe("rename-thread:regenerate");
    expect(
      buildRenameThreadViewItems({ ...baseInput, draft: "x", isRegeneratingTitle: true })[1]
        ?.disabled,
    ).toBe(true);
    expect(
      buildRenameThreadViewItems({ ...baseInput, draft: "x", canRegenerateTitle: false }),
    ).toHaveLength(1);
  });
});

describe("buildSnoozeThreadViewItems", () => {
  const now = new Date(2026, 8, 16, 10, 30);
  const presets = [
    {
      id: "hour" as const,
      label: "In an hour",
      whenLabel: "11:30",
      snoozedUntil: "2026-09-16T11:30:00.000Z",
    },
    {
      id: "until-done" as const,
      label: "Until it's done",
      whenLabel: "when the work ends",
      snoozedUntil: null,
      untilDone: true as const,
    },
  ];
  const baseInput = {
    now,
    presets,
    timestampFormat: "24-hour" as const,
    icon: null,
    customIcon: null,
    renderWhen: () => null,
    snooze: async () => undefined,
    custom: async () => undefined,
  };

  it("lists presets then Custom when the query is not a time", () => {
    expect(
      buildSnoozeThreadViewItems({ ...baseInput, query: "" }).map((item) => item.value),
    ).toEqual(["snooze:hour", "snooze:until-done", "snooze:custom"]);
  });

  it("prepends a parsed row that snoozes to the typed time and stays searchable", async () => {
    const snooze = vi.fn(async () => undefined);
    const items = buildSnoozeThreadViewItems({ ...baseInput, query: "45m", snooze });
    expect(items[0]?.value).toBe(`snooze:parsed:${new Date(2026, 8, 16, 11, 15).toISOString()}`);
    expect(items[0]?.title).toBe("Snooze for 45 minutes");
    expect(items[0]?.searchTerms).toContain("45m");
    await items[0]!.run();
    expect(snooze).toHaveBeenCalledWith({
      snoozedUntil: new Date(2026, 8, 16, 11, 15).toISOString(),
    });
  });

  it.each(["in 2 hours", "2:30 pm", "  IN   2 HOURS  ", "fri 9am"])(
    "keeps the parsed row after token filtering %s",
    (query) => {
      const items = buildSnoozeThreadViewItems({ ...baseInput, query });
      const groups = filterCommandPaletteGroups({
        activeGroups: [{ value: "snooze-thread", label: "Snooze until", items }],
        query,
        isInSubmenu: true,
        projectSearchItems: [],
        threadSearchItems: [],
      });
      expect(groups[0]?.items[0]?.value).toBe(items[0]?.value);
      expect(groups[0]?.items[0]?.value).toMatch(/^snooze:parsed:/);
    },
  );

  it("passes presets through untouched, including until-done", async () => {
    const snooze = vi.fn(async () => undefined);
    const items = buildSnoozeThreadViewItems({ ...baseInput, query: "", snooze });
    await items[1]!.run();
    expect(snooze).toHaveBeenCalledWith(presets[1]);
  });
});

describe("reduceCommandPaletteUiState", () => {
  it("starts a new session when a shortcut replaces the active mode", () => {
    let state: CommandPaletteUiState = {
      open: false,
      mode: "command",
      openIntent: null,
      session: 0,
    };
    state = reduceCommandPaletteUiState(state, { _tag: "OpenNewThreadIn" });
    expect(state).toMatchObject({ open: true, openIntent: { kind: "new-thread-in" }, session: 1 });
    state = reduceCommandPaletteUiState(state, { _tag: "ToggleMode", mode: "files" });
    expect(state).toMatchObject({ mode: "files", openIntent: null, session: 2 });
    state = reduceCommandPaletteUiState(state, { _tag: "OpenAddProject" });
    expect(state).toMatchObject({
      mode: "command",
      openIntent: { kind: "add-project" },
      session: 3,
    });
  });

  it.each([
    ["OpenInSplit", "open-in-split"],
    ["OpenRenameThread", "rename-thread"],
    ["OpenSnoozeThread", "snooze-thread"],
  ] as const)("starts a new session for the fork's %s intent", (_tag, kind) => {
    const state = reduceCommandPaletteUiState(
      { open: true, mode: "files", openIntent: null, session: 3 },
      { _tag },
    );
    expect(state).toEqual({ open: true, mode: "command", openIntent: { kind }, session: 4 });
  });
});

describe("resolveAddProjectEntry", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");

  it("asks for an environment when there is a choice or no connected default", () => {
    expect(
      resolveAddProjectEntry([{ environmentId: local }, { environmentId: remote }], local),
    ).toEqual({ kind: "choose-environment" });
    expect(resolveAddProjectEntry([{ environmentId: local }], null)).toEqual({
      kind: "choose-environment",
    });
  });
});

const LOCAL_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const PROJECT_ID = ProjectId.make("project-1");

function makeProject(overrides: Partial<CommandPaletteProject> = {}): CommandPaletteProject {
  return {
    id: PROJECT_ID,
    environmentId: LOCAL_ENVIRONMENT_ID,
    title: "Project",
    displayName: "Project",
    workspaceRoot: "/repos/project",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return makeThreadFixture({
    id: ThreadId.make("thread-1"),
    environmentId: LOCAL_ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    messages: [],
    proposedPlans: [],
    createdAt: "2026-03-01T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    updatedAt: "2026-03-01T00:00:00.000Z",
    latestRun: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  });
}

describe("buildProjectActionItems", () => {
  it("carries a resolved project accent onto the row", () => {
    const accent = SidebarProjectAccentColor.make("#0055aa");
    const items = buildProjectActionItems({
      projects: [makeProject()],
      valuePrefix: "new-thread-in",
      icon: () => null,
      projectAccentColor: () => accent,
      runProject: async (_project) => undefined,
    });

    expect(items[0]?.projectAccentColor).toBe(accent);
  });

  it("omits the accent when the project has none or tints are switched off", () => {
    const items = buildProjectActionItems({
      projects: [makeProject()],
      valuePrefix: "new-thread-in",
      icon: () => null,
      projectAccentColor: () => null,
      runProject: async (_project) => undefined,
    });

    expect(items[0]).not.toHaveProperty("projectAccentColor");
  });

  it("disables a project with a reason and leaves the others runnable", () => {
    const items = buildProjectActionItems({
      projects: [
        makeProject({ id: ProjectId.make("blocked") }),
        makeProject({ id: ProjectId.make("ok") }),
      ],
      valuePrefix: "new-thread-in-group:g1",
      icon: () => null,
      runProject: async (_project) => undefined,
      disabledReason: (project) => (project.id === "blocked" ? "Environment cannot" : null),
    });

    expect(items[0]).toMatchObject({ disabled: true, description: "Environment cannot" });
    expect(items[1]).not.toHaveProperty("disabled");
  });

  it("leaves rows accent-free when no resolver is supplied", () => {
    const items = buildProjectActionItems({
      projects: [makeProject()],
      valuePrefix: "project",
      icon: () => null,
      runProject: async (_project) => undefined,
    });

    expect(items[0]).not.toHaveProperty("projectAccentColor");
  });

  it("keeps the accent when positional jump shortcuts are assigned", () => {
    const accent = SidebarProjectAccentColor.make("#0055aa");
    const items = enumerateCommandPaletteItems(
      buildProjectActionItems({
        projects: [makeProject()],
        valuePrefix: "new-thread-in",
        icon: () => null,
        projectAccentColor: () => accent,
        runProject: async (_project) => undefined,
      }),
    );

    expect(items[0]?.shortcutCommand).toBe("thread.jump.1");
    expect(items[0]?.projectAccentColor).toBe(accent);
  });
});

describe("buildThreadActionItems", () => {
  it("orders groups by their best match, so a strong thread is not under a weak action", () => {
    const action = (value: string, title: string) => ({
      kind: "action" as const,
      value,
      searchTerms: [title],
      title,
      icon: null,
      run: async () => undefined,
    });
    const threadSearchItems = buildThreadActionItems({
      threads: [makeThread({ title: "Upgrade to pnpm 12" })],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const labels = (query: string) =>
      filterCommandPaletteGroups({
        activeGroups: [
          { value: "actions", label: "Actions", items: [action("action:upload", "Upload file")] },
        ],
        query,
        isInSubmenu: false,
        projectSearchItems: [],
        threadSearchItems,
      }).map((group) => group.label);

    expect(labels("upgrade")).toEqual(["Threads"]);
    expect(labels("upl")).toEqual(["Actions"]);
    // A short query still finds a command by a keyword it equals.
    const prGroups = filterCommandPaletteGroups({
      activeGroups: [
        {
          value: "actions",
          label: "Actions",
          items: [
            {
              kind: "action",
              value: "action:open-prs",
              searchTerms: ["Open pull requests", "pr", "prs", "review"],
              title: "Open pull requests",
              icon: null,
              run: async () => undefined,
            },
            action("action:project", "Project settings"),
          ],
        },
      ],
      query: "pr",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
    });
    expect(prGroups.flatMap((group) => group.items.map((item) => item.value))).toEqual([
      "action:open-prs",
      "action:project",
    ]);
    expect(labels("up")).toEqual(["Actions", "Threads"]);
    expect(labels("pnpm up")).toEqual(["Threads"]);
  });

  it("hides subagent threads and delegated tasks but keeps forks", () => {
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    const items = buildThreadActionItems({
      threads: [
        makeThread({ id: parentId, title: "Parent" }),
        makeThread({
          id: delegatedId,
          title: "Delegated task",
          delegatedFrom: {
            environmentId: LOCAL_ENVIRONMENT_ID,
            threadId: parentId,
            title: "Parent",
          },
        }),
        makeThread({
          id: ThreadId.make("subagent"),
          title: "Subagent",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThread({
          id: ThreadId.make("fork"),
          title: "Fork",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "fork",
          },
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    expect(items.map((item) => item.value).toSorted()).toEqual([
      "thread:environment-local:fork",
      "thread:environment-local:parent",
    ]);
  });

  it("ranks word-start title matches above newer mid-word matches", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("mid-word"),
          title: "Fix oauth redirect",
          updatedAt: "2026-03-20T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("word-start"),
          title: "Clean up auth tokens",
          updatedAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("branch-word-start"),
          title: "Refactor login",
          branch: "feature/auth-cleanup",
          updatedAt: "2026-03-01T00:00:00.000Z",
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "auth",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });

    expect(groups[0]?.items.map((item) => item.value)).toEqual([
      "thread:environment-local:word-start",
      "thread:environment-local:branch-word-start",
      "thread:environment-local:mid-word",
    ]);
  });

  it("excludes orphan remote delegates and departed handoff copies even outside delegatedUnderParent", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({ id: ThreadId.make("listed"), title: "Deploy fix" }),
        makeThread({
          id: ThreadId.make("orphan-delegate"),
          title: "Deploy fix",
          delegatedFrom: {
            environmentId: EnvironmentId.make("env-remote"),
            threadId: ThreadId.make("archived-parent"),
            title: "Deploy fix",
          },
        }),
        makeThread({
          id: ThreadId.make("departed-copy"),
          title: "Deploy fix",
          handoff: {
            handoffId: "h-1",
            state: "departed",
            environmentId: EnvironmentId.make("env-remote"),
            label: "Remote",
            threadId: ThreadId.make("continued"),
          },
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    expect(items.map((item) => item.value)).toEqual(["thread:environment-local:listed"]);
  });

  it("strips home-directory prefixes from project search terms while preserving description", () => {
    const project = {
      id: PROJECT_ID,
      environmentId: LOCAL_ENVIRONMENT_ID,
      title: "Web App",
      displayName: "Web App",
      workspaceRoot: "/Users/theo/code/web-app",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      scripts: [],
    };
    const [item] = buildProjectActionItems({
      projects: [project],
      valuePrefix: "project",
      icon: () => null,
      runProject: async () => undefined,
    });

    expect(item?.description).toBe("/Users/theo/code/web-app");
    expect(item?.searchTerms).toContain("code/web-app");
    expect(item?.searchTerms.join(" ").toLowerCase()).not.toContain("theo");
    expect(item?.searchTerms.join(" ").toLowerCase()).not.toContain("users");
  });

  it("does not match scratch threads on the 'No project' placeholder title", () => {
    const scratchProjectId = ProjectId.make("scratch");
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("scratch-1"),
          projectId: scratchProjectId,
          title: "Quick investigation",
        }),
      ],
      projectByKey: new Map([
        [`${LOCAL_ENVIRONMENT_ID}:${scratchProjectId}`, { title: "No project", isScratch: true }],
      ]),
      icon: null,
      runThread: async () => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "project",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });

    expect(groups).toEqual([]);
  });
});

it.each(["#10839", "https://github.com/pingdotgg/t3code/pull/10839"])(
  "finds linked threads from PR query %s",
  (query) => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          title: "Implementation",
          pullRequests: [
            {
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 10839,
              url: "https://github.com/pingdotgg/t3code/pull/10839",
              source: "manual",
              linkedAt: "2026-09-08T00:00:00Z",
              snapshot: null,
              stack: null,
            },
          ],
        }),
        makeThread({ id: ThreadId.make("unrelated"), title: "Other work" }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query,
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });
    expect(groups.flatMap((group) => group.items.map((item) => item.title))).toEqual([
      "Implementation",
    ]);
  },
);

describe("command palette search return", () => {
  const picker = { addonIcon: null, groups: [] };

  it("restores each parent query when backing out of nested pickers", () => {
    let state = createCommandPaletteSearchState(">new thread");
    state = reduceCommandPaletteSearchState(state, { type: "push", view: picker });
    expect(state.query).toBe("");
    state = reduceCommandPaletteSearchState(state, { type: "query", query: "remote project" });
    state = reduceCommandPaletteSearchState(state, {
      type: "push",
      view: { ...picker, initialQuery: "~/" },
    });
    expect(state.query).toBe("~/");

    state = reduceCommandPaletteSearchState(state, { type: "query", query: "" });
    state = reduceCommandPaletteSearchState(state, { type: "back" });
    expect(state.query).toBe("remote project");
    expect(state.views).toHaveLength(1);
    state = reduceCommandPaletteSearchState(state, { type: "back" });
    expect(state.query).toBe(">new thread");
    expect(state.views).toHaveLength(0);
  });
});

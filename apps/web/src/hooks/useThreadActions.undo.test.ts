import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useThreadActions } from "./useThreadActions";
import { threadEnvironment } from "../state/threads";
import { toastManager } from "../components/ui/toast";
import { useThreadUndoNotice } from "./showThreadUndoNotice";
import { announce } from "../lib/announce";

const commands = vi.hoisted(() => ({
  pin: vi.fn(),
  unpin: vi.fn(),
  archive: vi.fn(),
  scheduleArchive: vi.fn(),
  unarchive: vi.fn(),
  delete: vi.fn(),
  settle: vi.fn(),
  unsettle: vi.fn(),
  snooze: vi.fn(),
  unsnooze: vi.fn(),
  reorderActive: vi.fn(),
}));
const router = vi.hoisted(() => {
  const listeners = new Set<(event: { action: { type: string } }) => void>();
  return {
    navigate: vi.fn(async () => {}),
    state: { location: { href: "/" }, matches: [{ params: {} as Record<string, string> }] },
    history: {
      listeners,
      subscribe: (listener: (event: { action: { type: string } }) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
});
vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => vi.fn() }));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  readEnvironmentScope: () => true,
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useMemo: (create: () => unknown) => create(),
  useRef: (value: unknown) => ({ current: value }),
}));
vi.mock("@tanstack/react-router", () => ({ useRouter: () => router }));
const clientSettings = vi.hoisted(() => ({
  confirmThreadArchive: false,
  returnToPreviousThread: true,
}));
vi.mock("./useSettings", () => ({
  useClientSettings: (select: (settings: Record<string, unknown>) => unknown) =>
    select(clientSettings) ?? false,
}));
const dialogs = vi.hoisted(() => ({ confirm: vi.fn<(message: string) => Promise<boolean>>() }));
vi.mock("../localApi", async (original) => ({
  ...(await original<typeof import("../localApi")>()),
  readLocalApi: () => ({ dialogs }),
}));
vi.mock("./useHandleNewThread", () => ({
  useNewThreadHandler: () => async () => {
    router.state.location.href = "/draft/project";
  },
}));
vi.mock("../composerDraftStore", () => ({ useComposerDraftStore: () => vi.fn() }));
vi.mock("../lib/composerDraftUploads", () => ({ releaseComposerDraftUploads: vi.fn() }));
vi.mock("../terminalUiStateStore", () => ({ useTerminalUiStateStore: () => vi.fn() }));
vi.mock("../uiStateStore", () => ({ useUiStateStore: () => vi.fn() }));
vi.mock("../lib/announce", () => ({ announce: vi.fn(), cancelAnnouncement: vi.fn() }));
vi.mock("../lib/archivedThreadsState", () => ({
  refreshArchivedThreadsForEnvironment: vi.fn(),
  readArchivedThreadShell: () => null,
  readArchivedThreadShells: () => [],
  readArchivedProject: () => null,
  readArchivedProjects: () => [],
}));
// The draft the reader is looking at when Undo runs; null means the route
// holds a draft they already typed into or sent, or no draft at all.
const emptyDraft = vi.hoisted(() => ({ ids: [] as (string | null)[] }));
vi.mock("../archiveUndo", () => ({
  readEmptyNewThreadDraftId: () => emptyDraft.ids.shift() ?? null,
}));
const threadShell = vi.hoisted(() => ({
  id: "thread",
  title: "Thread",
  archivedAt: null as string | null,
  archiveRequest: null,
  runtime: null,
  pinOrderKey: "a0" as string | null,
  pinnedAt: null as string | null,
  snoozedAt: null as string | null,
  activeOrderKey: null as string | null,
  unsettledAt: null as string | null,
  snoozedUntil: null as string | null,
  snoozedUntilRunId: null as string | null,
  latestRun: null as { runId: string; status: string; completedAt: string | null } | null,
  pendingBackgroundTasks: [] as Array<{ taskId: string; kind: "subagent" }>,
  queuedMessageCount: 0,
  projectId: "project",
  environmentId: "undo-env",
  session: null,
}));
const shellLookup = vi.hoisted(() => ({ missing: false, sideChats: [] as Array<object> }));
const waitForThreadShell = vi.hoisted(() => vi.fn(async (_ref: unknown) => true));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  readEnvironmentServerConfigLoaded: () => true,
  readThreadShell: () => (shellLookup.missing ? null : threadShell),
  readThreadShells: () => shellLookup.sideChats,
  waitForThreadShell,
}));
const visitAfterPark = vi.hoisted(() => ({
  target: null as { kind: "server"; threadRef: { environmentId: string; threadId: string } } | null,
}));
vi.mock("../threadVisitTargets", () => ({
  resolveVisitTargetAfterPark: () => visitAfterPark.target,
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => {
    switch (command) {
      case threadEnvironment.pin:
        return commands.pin;
      case threadEnvironment.unpin:
        return commands.unpin;
      case threadEnvironment.archive:
        return commands.archive;
      case threadEnvironment.scheduleArchive:
        return commands.scheduleArchive;
      case threadEnvironment.unarchive:
        return commands.unarchive;
      case threadEnvironment.delete:
        return commands.delete;
      case threadEnvironment.settle:
        return commands.settle;
      case threadEnvironment.unsettle:
        return commands.unsettle;
      case threadEnvironment.snooze:
        return commands.snooze;
      case threadEnvironment.unsnooze:
        return commands.unsnooze;
      case threadEnvironment.reorderActive:
        return commands.reorderActive;
      default:
        return vi.fn();
    }
  },
}));

const target = {
  environmentId: EnvironmentId.make("undo-env"),
  threadId: ThreadId.make("thread"),
};
function currentUndo() {
  const notice = useThreadUndoNotice.getState().notice;
  expect(notice).not.toBeNull();
  return notice!.undo;
}

beforeEach(() => {
  vi.useFakeTimers();
  for (const command of Object.values(commands)) {
    command.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  }
  router.navigate.mockClear();
  router.state.location.href = "/";
  router.state.matches[0]!.params = {};
  visitAfterPark.target = null;
  emptyDraft.ids = [];
  shellLookup.missing = false;
  shellLookup.sideChats = [];
  threadShell.pinOrderKey = "a0";
  threadShell.pinnedAt = null;
  threadShell.snoozedAt = null;
  threadShell.activeOrderKey = null;
  threadShell.unsettledAt = null;
  threadShell.snoozedUntil = null;
  threadShell.snoozedUntilRunId = null;
  threadShell.latestRun = null;
  threadShell.pendingBackgroundTasks = [];
  threadShell.queuedMessageCount = 0;
  clientSettings.confirmThreadArchive = false;
  clientSettings.returnToPreviousThread = true;
  dialogs.confirm.mockReset();
});
afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("unpin Undo", () => {
  it("restores the original snooze after restoring the pin", async () => {
    threadShell.pinnedAt = "2026-01-01T00:00:00.000Z";
    threadShell.snoozedUntil = "2030-01-01T09:00:00.000Z";
    await useThreadActions().unpinThread(target);
    vi.mocked(announce).mockClear();
    await currentUndo()();
    expect(announce).not.toHaveBeenCalledWith("Pinned 1 thread");
    expect(commands.pin).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey: "a0" },
    });
    expect(commands.snooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil: threadShell.snoozedUntil },
    });
    expect(commands.pin.mock.invocationCallOrder[0]).toBeLessThan(
      commands.snooze.mock.invocationCallOrder[0]!,
    );
  });
});

describe("attemptArchiveThread", () => {
  it("confirms and archives once when two surfaces archive the same thread together", async () => {
    clientSettings.confirmThreadArchive = true;
    let confirm: (confirmed: boolean) => void = () => {};
    dialogs.confirm.mockReturnValue(
      new Promise((resolve) => {
        confirm = resolve;
      }),
    );
    const sidebar = useThreadActions();
    const shortcut = useThreadActions();
    const first = sidebar.attemptArchiveThread(target);
    await shortcut.attemptArchiveThread(target);
    confirm(true);
    await first;
    expect(dialogs.confirm).toHaveBeenCalledOnce();
    expect(commands.archive).toHaveBeenCalledOnce();
    await sidebar.attemptArchiveThread(target);
    expect(commands.archive).toHaveBeenCalledTimes(2);
  });

  it("confirms an idle composer archive, reports it applied and offers Undo", async () => {
    clientSettings.confirmThreadArchive = true;
    dialogs.confirm.mockResolvedValue(true);
    const onApplied = vi.fn();
    await useThreadActions().attemptArchiveThread(target, { onApplied });
    expect(dialogs.confirm).toHaveBeenCalledOnce();
    expect(commands.archive).toHaveBeenCalledOnce();
    expect(onApplied).toHaveBeenCalledOnce();
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Archived" });
  });

  it("runs a composer archive once while a menu archive of the thread is pending", async () => {
    clientSettings.confirmThreadArchive = true;
    let confirm: (confirmed: boolean) => void = () => {};
    dialogs.confirm.mockReturnValue(
      new Promise((resolve) => {
        confirm = resolve;
      }),
    );
    const onApplied = vi.fn();
    const menu = useThreadActions().attemptArchiveThread(target);
    await useThreadActions().attemptArchiveThread(target, { onApplied });
    confirm(true);
    await menu;
    expect(commands.archive).toHaveBeenCalledOnce();
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("does not report a declined composer archive as applied", async () => {
    clientSettings.confirmThreadArchive = true;
    dialogs.confirm.mockResolvedValue(false);
    const onApplied = vi.fn();
    await useThreadActions().attemptArchiveThread(target, { onApplied });
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("asks before discarding queued messages even with confirmation off", async () => {
    threadShell.queuedMessageCount = 2;
    dialogs.confirm.mockResolvedValue(false);
    await useThreadActions().attemptArchiveThread(target);
    expect(dialogs.confirm).toHaveBeenCalledOnce();
    expect(commands.archive).not.toHaveBeenCalled();
  });

  it("asks again when the queue grew while the confirmation was open", async () => {
    threadShell.queuedMessageCount = 1;
    dialogs.confirm
      .mockImplementationOnce(async () => {
        threadShell.queuedMessageCount = 2;
        return true;
      })
      .mockResolvedValueOnce(false);
    await useThreadActions().attemptArchiveThread(target);
    expect(dialogs.confirm).toHaveBeenCalledTimes(2);
    expect(commands.archive).not.toHaveBeenCalled();
  });

  it("counts side chat queues, and confirms an archive when done that discards them", async () => {
    threadShell.pendingBackgroundTasks = [{ taskId: "agent", kind: "subagent" }];
    shellLookup.sideChats = [
      {
        environmentId: "undo-env",
        lineage: { parentThreadId: "thread", sideChat: true },
        archivedAt: null,
        queuedMessageCount: 2,
      },
    ];
    dialogs.confirm.mockResolvedValue(true);
    await useThreadActions().attemptArchiveThread(target);
    expect(dialogs.confirm).toHaveBeenCalledWith(
      expect.stringContaining("2 queued messages in its side chats"),
    );
    expect(commands.scheduleArchive).toHaveBeenCalledOnce();
  });

  it("keeps the thread when the confirmation is declined", async () => {
    clientSettings.confirmThreadArchive = true;
    dialogs.confirm.mockResolvedValue(false);
    await useThreadActions().attemptArchiveThread(target);
    expect(commands.archive).not.toHaveBeenCalled();
  });
});

describe("archive Undo", () => {
  it.each([{ name: "returns to the thread when archiving left it", leaves: false }])(
    "unarchives and $name",
    async ({ leaves }) => {
      const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
      router.state.matches[0]!.params = {
        environmentId: target.environmentId,
        threadId: target.threadId,
      };
      const actions = useThreadActions();
      await actions.archiveThread(target);
      expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Archived", count: 1 });
      expect(add).not.toHaveBeenCalled();
      emptyDraft.ids = ["draft-1", "draft-1"];
      // The unarchive reply arrives before the shell stream lists the thread again.
      let listThread!: () => void;
      waitForThreadShell.mockReturnValueOnce(
        new Promise((resolve) => {
          listThread = () => resolve(true);
        }),
      );
      const undone = currentUndo()();
      await vi.advanceTimersByTimeAsync(0);
      expect(commands.unarchive).toHaveBeenCalledExactlyOnceWith({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      });
      expect(router.navigate).not.toHaveBeenCalled();
      if (leaves) router.state.location.href = "/settings";
      listThread();
      await undone;
      if (leaves) {
        expect(router.navigate).not.toHaveBeenCalled();
      } else {
        expect(router.navigate).toHaveBeenCalledWith(
          expect.objectContaining({
            to: "/$environmentId/$threadId",
            params: { environmentId: target.environmentId, threadId: target.threadId },
          }),
        );
      }
    },
  );

  it("keeps a draft the reader typed into after archiving left the thread", async () => {
    router.state.matches[0]!.params = {
      environmentId: target.environmentId,
      threadId: target.threadId,
    };
    await useThreadActions().archiveThread(target);
    emptyDraft.ids = [null];
    await currentUndo()();
    expect(commands.unarchive).toHaveBeenCalledOnce();
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it("stays put when the draft changed while the unarchive was in flight", async () => {
    router.state.matches[0]!.params = {
      environmentId: target.environmentId,
      threadId: target.threadId,
    };
    await useThreadActions().archiveThread(target);
    emptyDraft.ids = ["draft-1", "draft-2"];
    await currentUndo()();
    expect(commands.unarchive).toHaveBeenCalledOnce();
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it("expires the Undo when the archived thread is deleted", async () => {
    const actions = useThreadActions();
    await actions.archiveThread(target);
    const undo = currentUndo();
    shellLookup.missing = true;
    await actions.deleteThread(target);
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    await undo();
    expect(commands.unarchive).not.toHaveBeenCalled();
  });

  it("returns the reader to the previous thread, and Undo brings them back", async () => {
    const openThread = { environmentId: target.environmentId, threadId: target.threadId };
    const previous = { environmentId: "undo-env", threadId: "previous" };
    router.state.matches[0]!.params = openThread;
    visitAfterPark.target = { kind: "server", threadRef: previous };
    await useThreadActions().archiveThread(target);
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: previous,
    });
    router.navigate.mockClear();
    router.state.matches[0]!.params = previous;
    await currentUndo()();
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: "/$environmentId/$threadId", params: openThread }),
    );
  });

  it("stays on the archived thread when returning to the previous thread is off", async () => {
    clientSettings.returnToPreviousThread = false;
    router.state.matches[0]!.params = {
      environmentId: target.environmentId,
      threadId: target.threadId,
    };
    visitAfterPark.target = {
      kind: "server",
      threadRef: { environmentId: "undo-env", threadId: "previous" },
    };
    await useThreadActions().archiveThread(target);
    expect(commands.archive).toHaveBeenCalledOnce();
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it("leaves a reader who moved off the previous thread there on Undo", async () => {
    router.state.matches[0]!.params = {
      environmentId: target.environmentId,
      threadId: target.threadId,
    };
    visitAfterPark.target = {
      kind: "server",
      threadRef: { environmentId: "undo-env", threadId: "previous" },
    };
    await useThreadActions().archiveThread(target);
    router.navigate.mockClear();
    router.state.matches[0]!.params = { environmentId: "undo-env", threadId: "elsewhere" };
    await currentUndo()();
    expect(commands.unarchive).toHaveBeenCalledOnce();
    expect(router.navigate).not.toHaveBeenCalled();
  });
});

describe("archive navigation", () => {
  it.each([{ type: "REPLACE", destination: "/", expected: "/draft/project" }])(
    "ends at $expected after a $type to $destination while archiving",
    async (route) => {
      router.state.location.href = "/undo-env/thread";
      router.state.matches[0]!.params = {
        environmentId: target.environmentId,
        threadId: target.threadId,
      };
      let finishArchive!: () => void;
      commands.archive.mockReturnValue(
        new Promise((resolve) => {
          finishArchive = () => resolve({ _tag: "Success", value: undefined });
        }),
      );
      const archived = useThreadActions().archiveThread(target);
      router.state.location.href = route.destination;
      for (const listener of router.history.listeners) listener({ action: { type: route.type } });
      finishArchive();
      expect((await archived)._tag).toBe("Success");
      expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Archived" });
      expect(router.state.location.href).toBe(route.expected);
    },
  );
});

describe("delete navigation", () => {
  it.each([{ type: "REPLACE", by: "the app's missing-thread redirect", fallsBack: true }])(
    "falls back: $fallsBack after $by while deleting",
    async ({ type, fallsBack }) => {
      router.state.matches[0]!.params = {
        environmentId: target.environmentId,
        threadId: target.threadId,
      };
      commands.delete.mockImplementation(async () => {
        for (const listener of router.history.listeners) listener({ action: { type } });
        return { _tag: "Success", value: undefined };
      });
      expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
      expect(router.navigate).toHaveBeenCalledTimes(fallsBack ? 1 : 0);
      expect(router.history.listeners.size).toBe(0);
    },
  );
});

describe("settle and snooze Undo", () => {
  it("re-pins and re-snoozes a thread that settling had cleared", async () => {
    const snoozedUntil = "2030-01-01T09:00:00.000Z";
    threadShell.pinnedAt = "2026-01-01T00:00:00.000Z";
    threadShell.snoozedUntil = snoozedUntil;
    const actions = useThreadActions();
    await actions.settleThread(target);
    await currentUndo()();
    expect(commands.unsettle).toHaveBeenCalledOnce();
    expect(commands.pin).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey: "a0" },
    });
    expect(commands.snooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil },
    });
  });

  it("leaves an until-done snooze awake, since settling stopped its work", async () => {
    threadShell.snoozedAt = "2026-01-01T00:00:00.000Z";
    threadShell.snoozedUntilRunId = "run-1";
    threadShell.latestRun = {
      runId: "run-1",
      status: "completed",
      completedAt: "2025-12-31T23:55:00.000Z",
    };
    threadShell.pendingBackgroundTasks = [{ taskId: "task-1", kind: "subagent" }];
    const actions = useThreadActions();
    await actions.settleThread(target);
    await currentUndo()();
    expect(commands.unsettle).toHaveBeenCalledOnce();
    expect(commands.snooze).not.toHaveBeenCalled();
  });

  it("does not restore a snooze that had already woken", async () => {
    threadShell.snoozedAt = "2026-01-01T00:00:00.000Z";
    threadShell.snoozedUntil = "2026-01-01T01:00:00.000Z";
    const actions = useThreadActions();
    await actions.settleThread(target);
    await currentUndo()();
    expect(commands.unsettle).toHaveBeenCalledOnce();
    expect(commands.snooze).not.toHaveBeenCalled();
  });

  // regression: #12972 the sidebar undo notice must reverse a snooze
  it("wakes the thread from the snooze notice", async () => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    const actions = useThreadActions();
    await actions.snoozeThread(target, "2100-01-01T00:00:00.000Z");
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Snoozed", count: 1 });
    expect(add).not.toHaveBeenCalled();
    await currentUndo()();
    expect(commands.unsnooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, reason: "user" },
    });
  });
});

describe("snoozing the open thread", () => {
  const snoozeOpenThread = async (
    options?: { moveOnFallback?: () => void },
    routeDuringSnooze?: Record<string, string>,
    routeAtSnooze: Record<string, string> = {
      environmentId: target.environmentId,
      threadId: target.threadId,
    },
  ) => {
    router.state.matches[0]!.params = routeAtSnooze;
    const snoozedUntil = "2030-01-01T09:00:00.000Z";
    commands.snooze.mockImplementation(async () => {
      threadShell.snoozedUntil = snoozedUntil;
      if (routeDuringSnooze) router.state.matches[0]!.params = routeDuringSnooze;
      return { _tag: "Success", value: undefined };
    });
    await useThreadActions().snoozeThread(target, snoozedUntil, options);
  };

  it("returns the reader to the previously visited thread", async () => {
    visitAfterPark.target = {
      kind: "server",
      threadRef: { environmentId: "undo-env", threadId: "previous" },
    };
    const moveOnFallback = vi.fn();
    await snoozeOpenThread({ moveOnFallback });
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "undo-env", threadId: "previous" },
    });
    expect(moveOnFallback).not.toHaveBeenCalled();
  });

  it("uses the caller's fallback when no previous thread is left", async () => {
    const moveOnFallback = vi.fn();
    await snoozeOpenThread({ moveOnFallback });
    expect(router.navigate).not.toHaveBeenCalled();
    expect(moveOnFallback).toHaveBeenCalledOnce();
  });

  it("stays on the thread when returning to the previous thread is off", async () => {
    clientSettings.returnToPreviousThread = false;
    visitAfterPark.target = {
      kind: "server",
      threadRef: { environmentId: "undo-env", threadId: "previous" },
    };
    const moveOnFallback = vi.fn();
    await snoozeOpenThread({ moveOnFallback });
    expect(router.navigate).not.toHaveBeenCalled();
    expect(moveOnFallback).not.toHaveBeenCalled();
  });

  it("leaves a reader who navigated away during the snooze where they are", async () => {
    visitAfterPark.target = {
      kind: "server",
      threadRef: { environmentId: "undo-env", threadId: "previous" },
    };
    const moveOnFallback = vi.fn();
    await snoozeOpenThread(
      { moveOnFallback },
      { environmentId: "undo-env", threadId: "elsewhere" },
    );
    expect(router.navigate).not.toHaveBeenCalled();
    expect(moveOnFallback).not.toHaveBeenCalled();
  });

  it("leaves a reader who opened the thread during the snooze on it", async () => {
    visitAfterPark.target = {
      kind: "server",
      threadRef: { environmentId: "undo-env", threadId: "previous" },
    };
    const moveOnFallback = vi.fn();
    await snoozeOpenThread(
      { moveOnFallback },
      { environmentId: target.environmentId, threadId: target.threadId },
      { environmentId: "undo-env", threadId: "previous" },
    );
    expect(router.navigate).not.toHaveBeenCalled();
    expect(moveOnFallback).not.toHaveBeenCalled();
  });
});

describe("Undo of a snooze that replaced an earlier wake time", () => {
  const earlierWake = "2100-01-08T00:00:00.000Z";
  const newWake = "2100-01-01T00:00:00.000Z";

  it("restores it, and wakes the selected thread that had none", async () => {
    const awake = { ...target, threadId: ThreadId.make("awake") };
    const { snoozeThread } = useThreadActions();
    threadShell.snoozedUntil = earlierWake;
    await snoozeThread(target, newWake);
    threadShell.snoozedUntil = null;
    await snoozeThread(awake, newWake);
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Snoozed", count: 2 });

    commands.snooze.mockClear();
    await currentUndo()();
    expect(commands.snooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil: earlierWake },
    });
    expect(commands.unsnooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: awake.environmentId,
      input: { threadId: awake.threadId, reason: "user" },
    });
  });

  it("wakes the thread when the server says the earlier time has passed", async () => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    threadShell.snoozedUntil = earlierWake;
    await useThreadActions().snoozeThread(target, newWake);
    commands.snooze.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new Error(`Thread thread snooze wake time ${earlierWake} is not in the future.`),
        ),
      ),
    );
    await currentUndo()();
    expect(commands.unsnooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, reason: "user" },
    });
    expect(add).not.toHaveBeenCalled();
  });
});

import { describe, expect, it } from "vite-plus/test";

import type { ContextMenuItem } from "@t3tools/contracts/ipc";

import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  isParked: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [{ id: "hour", label: "In 1 hour", whenLabel: "3:00 PM" }],
};

function ids(state: ThreadActionMenuState): string[] {
  return buildThreadActionMenuItems(state).map((item) => item.id);
}

function allIds(state: ThreadActionMenuState): string[] {
  const flatten = (items: ReturnType<typeof buildThreadActionMenuItems>): string[] =>
    items.flatMap((item) => [item.id, ...(item.children ? flatten(item.children) : [])]);
  return flatten(buildThreadActionMenuItems(state));
}

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "park",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "park",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("offers a parked thread only the way back, under its own name", () => {
    const parked = ids({ ...baseState, isSnoozed: true, isParked: true });
    expect(parked).toContain("unpark");
    for (const id of ["park", "snooze", "unsnooze"]) expect(parked).not.toContain(id);
  });

  const forkExtras = { fork: true };

  it("omits the fork-only entries for surfaces that pass no extras", () => {
    expect(ids(baseState)).not.toContain("fork");
    expect(allIds(baseState).filter((id) => id === "copy-thread-id")).toHaveLength(1);
  });

  it("adds the fork-only entries when extras are supplied", () => {
    expect(ids({ ...baseState, forkExtras })).toEqual([
      "pin",
      "settle",
      "snooze",
      "park",
      "rename",
      "regenerate-title",
      "mark-unread",
      "fork",
      "auto-settle",
      "copy-thread",
      "copy",
      "project-settings",
      "archive",
      "delete",
    ]);
  });

  it("lists thread identifiers before branch and path copies", () => {
    const copyItem = buildThreadActionMenuItems({
      ...baseState,
      branch: "main",
      forkExtras,
    }).find((item) => item.id === "copy");
    expect(copyItem?.children?.map((child) => child.id)).toEqual([
      "copy-thread-id",
      "copy-branch",
      "copy-path",
    ]);
  });

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });

  it("offers archive when done for a busy thread and cancel for a pending archive", () => {
    const busy = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      archiveAction: "schedule",
    });
    expect(busy.find((item) => item.id === "archive-when-done")?.disabled).toBeUndefined();
    expect(busy.some((item) => item.id === "archive")).toBe(false);
    const pending = ids({ ...baseState, archiveAction: "cancel" });
    expect(pending).toContain("cancel-archive");
    expect(pending).not.toContain("archive");
  });
});

describe("buildSidebarThreadMenuItems", () => {
  it("keeps guest sharing, copying and triage open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      grouped: false,
      branch: "main",
      canShareWithGuest: true,
      canContinueElsewhere: true,
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    const disabled = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [
        ...(item.disabled ? [item.id] : []),
        ...disabled(item.children ?? []),
      ]);
    expect(disabled(items)).toEqual([
      "pin",
      "rename",
      "regenerate-title",
      "organize",
      "group",
      "move-workspace",
      "continue-elsewhere",
      "archive",
      "delete",
    ]);
  });
});

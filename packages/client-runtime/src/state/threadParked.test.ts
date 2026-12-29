import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import type { CustomThreadGroup } from "@t3tools/contracts/threadGroups";
import { describe, expect, it } from "vite-plus/test";

import {
  isThreadParked,
  parkedGroupCountLabel,
  parkedGroupSections,
  parkGroupTargets,
  parkOutcomeMessage,
  planParkThreads,
  showsMainGroupHeader,
} from "./threadParked.ts";

const NOW = "2026-05-10T12:00:00.000Z";
const LATER = "2026-05-12T12:00:00.000Z";
const local = EnvironmentId.make("local");

const thread = (
  id: string,
  customGroupId: string | null,
  overrides: {
    readonly snoozedUntil?: string | null;
    readonly snoozedAt?: string | null;
    readonly settledOverride?: "settled" | "active" | null;
    readonly hasPendingApprovals?: boolean;
  } = {},
) => ({
  environmentId: local,
  id: ThreadId.make(id),
  customGroupId,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  ...overrides,
});
const parked = (id: string, customGroupId: string | null, snoozedAt: string) =>
  thread(id, customGroupId, { snoozedUntil: INDEFINITE_SNOOZE_UNTIL, snoozedAt });
const group = (id: string): CustomThreadGroup => ({
  id,
  name: id,
  orderKey: id,
  revision: "1",
  deleted: false,
});
const NO_KEYS: ReadonlySet<string> = new Set();

it("parks only a snooze without a wake time that still holds", () => {
  const held = parked("held", null, "2026-05-01T00:00:00.000Z");
  expect(isThreadParked(held, { now: NOW })).toBe(true);
  expect(isThreadParked({ ...held, snoozedUntil: LATER }, { now: NOW })).toBe(false);
  // A pending approval brings the thread back, so it no longer counts as parked.
  expect(isThreadParked({ ...held, hasPendingApprovals: true }, { now: NOW })).toBe(false);
});

describe("parkedGroupSections", () => {
  const groups = [group("a"), group("b"), group("c")];
  const oldA = parked("old-a", "a", "2026-05-01T00:00:00.000Z");
  const newA = parked("new-a", "a", "2026-05-09T00:00:00.000Z");
  const inB = parked("in-b", "b", "2026-05-05T00:00:00.000Z");
  const loose = parked("loose", null, "2026-05-02T00:00:00.000Z");
  const deletedGroup = parked("deleted", "gone", "2026-05-03T00:00:00.000Z");
  const all = [
    oldA,
    inB,
    newA,
    loose,
    deletedGroup,
    thread("active-a", "a"),
    thread("timed-a", "a", { snoozedUntil: LATER, snoozedAt: NOW }),
    thread("settled-a", "a", { settledOverride: "settled" }),
    thread("active-c", "c"),
  ];
  const summary = (sections: ReturnType<typeof parkedGroupSections<(typeof all)[number]>>) =>
    sections.map((section) => [
      section.group?.id ?? null,
      section.rows.map((row) => row.id),
      parkedGroupCountLabel(section),
    ]);

  it("lists ungrouped threads first, then groups in catalog order, newest parked first", () => {
    const rows = [oldA, inB, newA, loose, deletedGroup];
    expect(
      summary(
        parkedGroupSections({ rows, threads: all, groups, pendingSyncKeys: NO_KEYS, now: NOW }),
      ),
    ).toEqual([
      [null, ["deleted", "loose"], "all 2"],
      // Settled threads are done, so they do not keep a group from being all parked.
      ["a", ["new-a", "old-a"], "2 of 4"],
      ["b", ["in-b"], "all 1"],
    ]);
  });

  it("counts and unparks the whole group when a filter hides some of its rows", () => {
    const [section] = parkedGroupSections({
      rows: [newA],
      threads: all,
      groups,
      pendingSyncKeys: NO_KEYS,
      now: NOW,
    });
    expect(section?.rows.map((row) => row.id)).toEqual(["new-a"]);
    expect(section?.members.map((row) => row.id)).toEqual(["old-a", "new-a"]);
    expect(parkedGroupCountLabel(section!)).toBe("2 of 4");
  });

  it("does not claim a whole group while a machine has yet to take the change", () => {
    const [section] = parkedGroupSections({
      rows: [inB],
      threads: all,
      groups,
      pendingSyncKeys: new Set(["local:in-b"]),
      now: NOW,
    });
    expect(parkedGroupCountLabel(section!)).toBe("0 of 1");
  });
});

it("hides a group's main header only while its threads are parked instead", () => {
  expect(showsMainGroupHeader({ listed: 0, parked: 2 })).toBe(false);
  expect(showsMainGroupHeader({ listed: 1, parked: 2 })).toBe(true);
  // An empty group stays as a drop target.
  expect(showsMainGroupHeader({ listed: 0, parked: 0 })).toBe(true);
});

it("parks the group's listed threads and leaves out those that wait on the user", () => {
  const waiting = thread("waiting", "a", { hasPendingApprovals: true });
  const targets = parkGroupTargets(
    [thread("one", "a"), waiting, thread("other", "b"), thread("loose", null)],
    "a",
    [group("a"), group("b")],
  );
  const plan = planParkThreads(targets);
  expect(plan.park.map(({ id }) => id)).toEqual(["one"]);
  expect(plan.blocked).toEqual([waiting]);
});

it.each([
  [{ changed: 3, blocked: 0, failed: 0, waiting: 0 }, null],
  [{ changed: 3, blocked: 1, failed: 1, waiting: 0 }, "Parked 3 of 5 threads"],
  [{ changed: 0, blocked: 2, failed: 0, waiting: 0 }, "Could not park 2 threads"],
  [{ changed: 2, blocked: 0, failed: 0, waiting: 1 }, "Parked 2 threads"],
])("reports what %j left out", (outcome, title) => {
  expect(parkOutcomeMessage("park", outcome)?.title ?? null).toBe(title);
});

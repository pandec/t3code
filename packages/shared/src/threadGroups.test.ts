import { describe, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import type { CustomThreadGroup } from "@t3tools/contracts/threadGroups";
import { resolveProjectSettings } from "./projectSettings.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";
import {
  canSyncThreadGroups,
  customThreadGroupsActive,
  customThreadGroupsAvailable,
  customThreadGroupsMode,
  defaultThreadGroupId,
  mergeThreadGroups,
  stampThreadGroupEdit,
  threadGroupsSyncSignature,
  retryThreadGroupSync,
  nextThreadGroupRevision,
  threadGroupId,
  threadGroupSections,
  visibleThreadGroups,
} from "./threadGroups.ts";

const decodeSettings = Schema.decodeSync(ServerSettings);
const decodePatch = Schema.decodeSync(ServerSettingsPatch);

const group = (id: string, revision = "0000000000000001:a"): CustomThreadGroup => ({
  id,
  name: id,
  orderKey: id,
  revision,
  deleted: false,
});

describe("thread group replication", () => {
  it("excludes older servers from catalog writes and repair pushes", () => {
    const decodeCapabilities = Schema.decodeSync(ExecutionEnvironmentCapabilities);
    expect(canSyncThreadGroups(undefined)).toBe(false);
    expect(canSyncThreadGroups(decodeCapabilities({}))).toBe(false);
    expect(canSyncThreadGroups(decodeCapabilities({ threadCustomGroups: true }))).toBe(false);
    expect(
      canSyncThreadGroups(
        decodeCapabilities({ threadCustomGroups: true, threadGroupPlacement: false }),
      ),
    ).toBe(false);
    expect(
      canSyncThreadGroups(
        decodeCapabilities({ threadCustomGroups: true, threadGroupPlacement: true }),
      ),
    ).toBe(true);
  });

  it("retains explicit placement when an older client echoes the same revision without it", () => {
    const stripped = group("a");
    for (const aboveActive of [true, false]) {
      // Exercise both a client-created object and the contract's decoded key order.
      const edited = { ...stripped, aboveActive };
      for (const current of [edited, decodeSettings({ threadGroups: [edited] }).threadGroups[0]!]) {
        expect(mergeThreadGroups([current], [stripped])).toEqual([current]);
        expect(mergeThreadGroups([stripped], [current])).toEqual([current]);
        const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
          threadGroups: [current],
        });
        expect(applyServerSettingsPatch(settings, { threadGroups: [stripped] })).toEqual(settings);
      }
    }
    // A real newer edit still wins, including deletion from an older client.
    const deleted = { ...stripped, revision: "0000000000000002:b", deleted: true };
    expect(mergeThreadGroups([{ ...stripped, aboveActive: true }], [deleted])).toEqual([deleted]);
  });

  it("merges colors on their own revision, in any order, past peers that strip them", () => {
    const at = (tick: number) => `000000000000000${tick}:edit`;
    const base = { ...group("a", at(1)), aboveActive: true };
    const red = { ...base, color: { value: "#ff0000", revision: at(1) } };
    const strippedEcho = base;
    const cleared = { ...base, revision: at(2), color: { value: null, revision: at(2) } };
    const strippedClear = { ...base, revision: at(2) };
    const olderClientRename = { ...base, name: "Renamed", revision: at(3) };
    const permutations = <T>(items: readonly T[]): T[][] =>
      items.length === 0
        ? [[]]
        : items.flatMap((item, index) =>
            permutations(items.filter((_, other) => other !== index)).map((rest) => [
              item,
              ...rest,
            ]),
          );
    for (const [entries, expected] of [
      [[red, strippedEcho], red],
      [[red, olderClientRename], { ...olderClientRename, color: red.color }],
      // The clear sticks although a peer renamed a copy that was still red.
      [
        [red, strippedClear, cleared, olderClientRename],
        { ...olderClientRename, color: cleared.color },
      ],
    ] as const) {
      for (const order of permutations<CustomThreadGroup>(entries)) {
        expect(mergeThreadGroups(...order.map((entry) => [entry]))).toEqual([expected]);
        // Servers fold pairs, then exchange the results.
        const [first, ...rest] = order;
        const partial = mergeThreadGroups([first!], [rest[0]!]);
        const others = mergeThreadGroups(...rest.map((entry) => [entry]));
        expect(mergeThreadGroups(others, partial)).toEqual([expected]);
        const settings = applyServerSettingsPatch(decodeSettings({ threadGroups: partial }), {
          threadGroups: others,
        });
        expect(settings.threadGroups).toEqual([expected]);
      }
    }
  });

  it("keeps a concurrent rename or removal when another client changes only the color", () => {
    const stale = group("a", "0000000000000001:a");
    const colored = stampThreadGroupEdit(
      { ...stale, setColor: "#ff0000", colorOnlyFrom: stale.revision },
      "0000000000000003:c",
    );
    for (const change of [{ name: "Renamed" }, { deleted: true }]) {
      const changed = { ...stale, ...change, revision: "0000000000000002:b" };
      const expected = [{ ...changed, color: colored.color }];
      expect(mergeThreadGroups([changed], [colored])).toEqual(expected);
      expect(mergeThreadGroups([colored], [changed])).toEqual(expected);
    }
    // The next edit is stamped past the color, whose revision can be ahead of the group's.
    expect(nextThreadGroupRevision([colored], 0, "d")).toBe("0000000000000004:d");
  });

  it("stops pushing colors to servers that cannot keep them", () => {
    const colored = [
      { ...group("a"), color: { value: "#ebea25", revision: "0000000000000001:a" } },
    ];
    const stripped = [group("a")];
    expect(threadGroupsSyncSignature(colored, {})).toBe(threadGroupsSyncSignature(stripped, {}));
    const capable = { threadGroupColor: true };
    expect(threadGroupsSyncSignature(colored, capable)).not.toBe(
      threadGroupsSyncSignature(stripped, capable),
    );
  });

  it("defaults old catalogs below Active and syncs placement with each group's revision", () => {
    const original = [group("a"), group("b"), group("c")];
    const legacy = decodeSettings({ threadGroups: original });
    expect(
      threadGroupSections(visibleThreadGroups(legacy.threadGroups)).map((g) => g?.id ?? null),
    ).toEqual([null, "a", "b", "c"]);
    const patch = decodePatch({
      threadGroups: [{ ...original[1]!, aboveActive: true, revision: "0000000000000002:b" }],
    });
    const updated = applyServerSettingsPatch(legacy, patch);
    const reconnected = applyServerSettingsPatch(updated, { threadGroups: original });
    expect(reconnected.threadGroups).toEqual(updated.threadGroups);
    expect(
      threadGroupSections(visibleThreadGroups(reconnected.threadGroups)).map((g) => g?.id ?? null),
    ).toEqual(["b", null, "a", "c"]);
    expect(mergeThreadGroups(original, updated.threadGroups)).toEqual(
      mergeThreadGroups(updated.threadGroups, original),
    );

    const restored = applyServerSettingsPatch(
      updated,
      decodePatch({
        threadGroups: [{ ...original[1]!, aboveActive: false, revision: "0000000000000003:c" }],
      }),
    );
    expect(
      threadGroupSections(visibleThreadGroups(restored.threadGroups)).map((g) => g?.id ?? null),
    ).toEqual([null, "a", "b", "c"]);
    expect(threadGroupSections([])).toEqual([null]);
  });
  it("merges independent edits and converges in either arrival order", () => {
    const left = [group("research"), group("parked")];
    const right = [
      { ...group("research", "0000000000000002:b"), name: "Research renamed" },
      group("blocked"),
    ];
    const merged = mergeThreadGroups(left, right);
    expect(merged).toEqual(mergeThreadGroups(right, left));
    expect(merged).toHaveLength(3);
    expect(mergeThreadGroups(merged, left, right)).toEqual(merged);
    expect(merged.find((entry) => entry.id === "research")?.name).toBe("Research renamed");
  });
  it("retains deletion when a stale server reconnects and releases its threads", () => {
    const original = group("parked");
    const deleted = { ...original, revision: "0000000000000002:b", deleted: true };
    const current = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, { threadGroups: [deleted] });
    const repaired = applyServerSettingsPatch(current, {
      threadGroups: [original, group("research")],
    });
    expect(repaired.threadGroups).toContainEqual(deleted);
    expect(visibleThreadGroups(repaired.threadGroups).map((entry) => entry.id)).toEqual([
      "research",
    ]);
    expect(threadGroupId({ customGroupId: "parked" }, repaired.threadGroups)).toBeNull();
  });
  it("breaks concurrent edit ties deterministically and stamps beyond observed clocks", () => {
    const left = group("research", "0000000000000500:a");
    const right = { ...left, name: "Changed", revision: "0000000000000500:b" };
    expect(mergeThreadGroups([left], [right])).toEqual([right]);
    expect(nextThreadGroupRevision([right], 20, "c")).toBe("0000000000000501:c");
  });
});

it("rejects revisions that cannot participate in the generated revision order", () => {
  for (const revision of ["z", "123:edit", "0000000000000001:"]) {
    const threadGroups = [{ ...group("research"), revision }];
    expect(() => decodeSettings({ threadGroups })).toThrow();
    expect(() => decodePatch({ threadGroups })).toThrow();
  }
  const threadGroups = [
    { ...group("research"), revision: nextThreadGroupRevision([], 123, "edit") },
  ];
  expect(decodePatch({ threadGroups }).threadGroups).toEqual(threadGroups);
});

it("retries transient catalog failures, bounds retries, and cancels stale work", async () => {
  vi.useFakeTimers();
  try {
    const persist = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const controller = new AbortController();
    const recovered = retryThreadGroupSync(persist, controller.signal);
    await vi.runAllTimersAsync();
    await recovered;
    expect(persist).toHaveBeenCalledTimes(2);

    const failing = vi.fn<() => Promise<boolean>>().mockResolvedValue(false);
    const exhausted = retryThreadGroupSync(failing, controller.signal);
    await vi.runAllTimersAsync();
    await exhausted;
    expect(failing).toHaveBeenCalledTimes(3);

    const stale = vi.fn<() => Promise<boolean>>().mockResolvedValue(false);
    const cancelled = retryThreadGroupSync(stale, controller.signal);
    await Promise.resolve();
    controller.abort();
    await cancelled;
    await vi.runAllTimersAsync();
    expect(stale).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

describe("defaultThreadGroupId", () => {
  it("returns the configured group only while it is visible", () => {
    const deleted = { ...group("old"), deleted: true };
    const threadGroups = [group("work"), deleted];
    expect(defaultThreadGroupId({ defaultThreadGroupId: null, threadGroups })).toBeNull();
    expect(defaultThreadGroupId({ defaultThreadGroupId: "work", threadGroups })).toBe("work");
    expect(defaultThreadGroupId({ defaultThreadGroupId: "old", threadGroups })).toBeNull();
    expect(defaultThreadGroupId({ defaultThreadGroupId: "missing", threadGroups })).toBeNull();
  });

  it("lets a project choose Active over an environment default", () => {
    const settings = decodeSettings({
      defaultThreadGroupId: "work",
      threadGroups: [group("work")],
      projectSettingsFolded: true,
      projectSettingsOverrides: { "project-active": { defaultThreadGroupId: null } },
    });
    const resolve = (projectId: string) =>
      defaultThreadGroupId(resolveProjectSettings(settings, ProjectId.make(projectId)).settings);
    expect(resolve("project-inherits")).toBe("work");
    expect(resolve("project-active")).toBeNull();
  });
});

it("switches Thread groups (BD) off while Labs Thread groups is on", () => {
  const config = (threadCustomGroups: boolean, threadGroupsEnabled: boolean) => ({
    environment: { capabilities: threadCustomGroups ? { threadCustomGroups } : {} },
    settings: { threadGroupsEnabled },
  });
  expect(customThreadGroupsActive(undefined)).toBe(true);
  expect(customThreadGroupsActive(DEFAULT_SERVER_SETTINGS)).toBe(true);
  expect(customThreadGroupsActive({ threadGroupsEnabled: true })).toBe(false);
  expect(customThreadGroupsAvailable(config(true, false))).toBe(true);
  expect(customThreadGroupsAvailable(config(true, true))).toBe(false);
  expect(customThreadGroupsAvailable(config(false, false))).toBe(false);
  expect(customThreadGroupsAvailable(undefined)).toBe(false);
  expect(customThreadGroupsMode([config(true, true), config(true, false)])).toEqual({
    active: true,
    switchedOff: false,
  });
  expect(customThreadGroupsMode([config(true, true), undefined])).toEqual({
    active: false,
    switchedOff: true,
  });
  expect(customThreadGroupsMode([config(false, false), undefined])).toEqual({
    active: false,
    switchedOff: false,
  });
});

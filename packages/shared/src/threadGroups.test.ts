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

  it("keeps a color that older peers strip, and lets a clear stick", () => {
    const original = { ...group("a"), aboveActive: true };
    const colored = { ...original, color: "#11246a", revision: "0000000000000002:b" };
    const strippedEcho = { ...original, revision: colored.revision };
    const olderClientRename = { ...original, name: "Renamed", revision: "0000000000000003:c" };
    const cleared = { ...colored, color: null, revision: "0000000000000004:d" };
    for (const [older, newer, expected] of [
      [strippedEcho, colored, colored],
      [colored, olderClientRename, { ...olderClientRename, color: "#11246a" }],
      [colored, cleared, cleared],
      [{ ...cleared, color: undefined }, cleared, cleared],
    ] as const) {
      // Settings files and the wire carry a stripped field as a missing key.
      const [a, b] = decodeSettings({
        threadGroups: [older, newer].map((entry) => JSON.parse(JSON.stringify(entry))),
      }).threadGroups as [CustomThreadGroup, CustomThreadGroup];
      expect(mergeThreadGroups([a], [b])).toEqual([expected]);
      expect(mergeThreadGroups([b], [a])).toEqual([expected]);
    }
    // An older client that never saw the clear cannot bring the color back.
    expect(mergeThreadGroups([cleared], [colored, strippedEcho])).toEqual([cleared]);
  });

  it("stops pushing colors to servers that cannot keep them", () => {
    const colored = [{ ...group("a"), color: "#ebea25" }];
    const stripped = [group("a")];
    const signature = threadGroupsSyncSignature;
    expect(signature(colored, {})).toBe(signature(stripped, {}));
    const capable = { threadGroupColor: true };
    expect(signature(colored, capable)).not.toBe(signature(stripped, capable));
    expect(signature([{ ...colored[0]!, color: null }], capable)).not.toBe(
      signature(stripped, capable),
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

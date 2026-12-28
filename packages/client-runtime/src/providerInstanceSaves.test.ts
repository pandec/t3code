import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  finishProviderInstanceSave,
  observeProviderInstance,
  observeProviderInstances,
  rebaseProviderInstance,
  savedProviderInstanceRow,
  startProviderInstanceSave,
  trackProviderInstance,
} from "./providerInstanceSaves.ts";

describe("provider instance saves", () => {
  const driver = ProviderDriverKind.make("codex");
  const instanceId = ProviderInstanceId.make("codex");
  const row = {
    instanceId,
    driver,
    isDefault: true,
    explicitInstance: undefined,
  };
  // A fresh object each time: the reply and the stream never share identity.
  const version = (displayName: string): ProviderInstanceConfig => ({ driver, displayName });
  const shown = (saves: ReturnType<typeof trackProviderInstance>) =>
    savedProviderInstanceRow(saves, row)?.explicitInstance?.displayName;

  it("keeps the newest save through late stream updates and never brings one back", () => {
    let saves = trackProviderInstance(undefined);
    saves = finishProviderInstanceSave(startProviderInstanceSave(saves), {
      instance: version("B"),
    });
    expect(shown(saves)).toBe("B");

    // The stream shows B only while C is being saved.
    saves = observeProviderInstance(startProviderInstanceSave(saves), version("B"));
    saves = finishProviderInstanceSave(saves, { instance: version("C") });
    expect(shown(saves)).toBe("C");
    saves = observeProviderInstance(saves, version("C"));

    // Another client resets the instance to the entry the first save replaced.
    saves = observeProviderInstance(saves, undefined);
    expect(shown(saves)).toBeUndefined();
  });

  it("follows the stream when it already passed the save before the reply arrived", () => {
    let saves = startProviderInstanceSave(trackProviderInstance(version("A")));
    saves = observeProviderInstance(saves, version("B"));
    saves = observeProviderInstance(saves, version("A"));
    saves = finishProviderInstanceSave(saves, { instance: version("B") });
    expect(shown(observeProviderInstance(saves, version("A")))).toBe("A");
  });

  it("keeps a redacted reply through a late enable and a failed write, then retires it", () => {
    const usageSource = { kind: "cliproxyapi", managementKey: "" };
    const enabled = { driver, usageSource };
    const redacted = { driver, usageSource: { ...usageSource, managementKeyRedacted: true } };
    let saves = trackProviderInstance(undefined);
    saves = finishProviderInstanceSave(startProviderInstanceSave(saves), { instance: enabled });
    saves = finishProviderInstanceSave(startProviderInstanceSave(saves), { instance: redacted });
    saves = finishProviderInstanceSave(startProviderInstanceSave(saves), null);
    const late = observeProviderInstances(new Map([[instanceId, saves]]), {
      [instanceId]: enabled,
    });
    expect(late.instances[instanceId]).toEqual(redacted);
    const echoed = observeProviderInstances(late.saves, { [instanceId]: redacted });
    expect(echoed.saves.size).toBe(0);
    // Replacing a stored key has no visible echo.
    const replacement = finishProviderInstanceSave(
      startProviderInstanceSave(trackProviderInstance(redacted)),
      { instance: redacted },
    );
    expect(replacement.reply).toBeNull();

    // A restore can look identical, but a rename may still echo in between.
    const renamed = { ...redacted, displayName: "Work" };
    saves = finishProviderInstanceSave(startProviderInstanceSave(replacement), {
      instance: renamed,
    });
    saves = finishProviderInstanceSave(startProviderInstanceSave(saves), { instance: redacted });
    expect(observeProviderInstance(saves, renamed).reply?.instance).toEqual(redacted);
  });

  it("merges separate icon edits and keeps a redacted gateway key on a queued URL edit", () => {
    const usageSource = { kind: "cliproxyapi", managementKey: "" };
    const base = { driver, usageSource, config: { customModelIcons: { a: "codex" } } };
    const latest = {
      driver,
      usageSource: { ...usageSource, managementKeyRedacted: true },
      config: { customModelIcons: { a: "codex", b: "claudeAgent" } },
    };
    const managementUrl = "https://gateway.example";
    expect(
      rebaseProviderInstance(
        base,
        { driver, config: {}, usageSource: { ...usageSource, managementUrl } },
        latest,
      ),
    ).toEqual({
      driver,
      config: { customModelIcons: { b: "claudeAgent" } },
      usageSource: { ...latest.usageSource, managementUrl },
    });
    expect(
      rebaseProviderInstance(
        latest,
        { ...latest, usageSource: { ...usageSource, managementKey: "replacement" } },
        { ...latest, usageSource: { ...usageSource, managementUrl } },
      ).usageSource,
    ).toEqual({ ...usageSource, managementUrl, managementKey: "replacement" });
  });

  it("carries an edit made before the previous save landed over to what it saved", () => {
    const key = { name: "KEY", value: "", sensitive: true, valueRedacted: true };
    const old = { name: "OLD", value: "1", sensitive: false };
    const base = { driver, config: { binaryPath: "a" }, environment: [old] };
    const latest = {
      driver,
      displayName: "Work",
      config: { binaryPath: "b" },
      environment: [old, key],
    };
    const added = { name: "NEW", value: "2", sensitive: false };
    expect(
      rebaseProviderInstance(
        base,
        { driver, accentColor: "#fff", config: { homePath: "h" }, environment: [added] },
        latest,
      ),
    ).toEqual({
      driver,
      displayName: "Work",
      accentColor: "#fff",
      config: { homePath: "h" },
      environment: [key, added],
    });
    expect(rebaseProviderInstance(base, { ...base, displayName: "Home" }, latest)).toEqual({
      ...latest,
      displayName: "Home",
    });
  });
});

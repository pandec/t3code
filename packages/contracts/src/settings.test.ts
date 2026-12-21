import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { DEFAULT_READ_ALOUD_SETTINGS } from "./readAloud.ts";
import { type CommandId, ProjectId } from "./baseSchemas.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "./providerInstance.ts";
import {
  clampAccentTintIntensityPercent,
  clampProviderUsageAlertPercent,
  clampSteerGraceWindowMs,
  ClientSettingsSchema,
  ClaudeSettings,
  DEFAULT_SERVER_SETTINGS,
  requiredScopesForProjectMutation,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  resolveReportedProviderEnabled,
  ServerSettings,
  ServerSettingsPatch,
  withIdleCompaction,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
const decodeClientSettingsPatch = Schema.decodeUnknownSync(
  ClientSettingsSchema.mapFields(Struct.map(Schema.toType)).mapFields(
    Struct.map(Schema.optionalKey),
  ),
);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const encodeProviderInstanceEnvironment = Schema.encodeSync(ProviderInstanceEnvironment);
const decodeProviderInstanceEnvironment = Schema.decodeSync(ProviderInstanceEnvironment);
// The environment variable shape builds released before secret references decode.
const decodeStringOnlyEnvironment = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({ name: Schema.String, value: Schema.String, sensitive: Schema.Boolean }),
  ),
);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

describe("storage cleanup settings", () => {
  it("keeps cleanup disabled for existing installations", () => {
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    // Fork policy: `any-local-files` keeps checkouts with ignored files such as `.env`.
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "any-local-files",
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    });
  });

  it("decodes older custom rules with the default local-file policy", () => {
    const settings = decodeServerSettings({
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeAfterDays: 8,
          worktreeOnMerge: false,
          worktreeOnDelete: false,
          worktreeUnchanged: false,
        },
      },
    });
    expect(settings.worktreeCleanup).toMatchObject({
      rules: { worktreeKeepWhen: "any-local-files" },
    });
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } }),
    ).toEqual({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } });
    expect(() =>
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "unknown" } }),
    ).toThrow();
  });
});

describe("ServerSettings snooze presets", () => {
  it("defaults the fork's day presets to wake at 06:00", () => {
    expect(decodeServerSettings({}).snoozePresets).toEqual([
      { kind: "after", minutes: 60 },
      { kind: "after", minutes: 180 },
      { kind: "at", day: "today", time: "18:00" },
      { kind: "at", day: "tomorrow", time: "06:00" },
      { kind: "at", day: "monday", time: "06:00" },
    ]);
  });
});

describe("ServerSettings secret providers", () => {
  it("stores a provider environment secret reference in a layout older builds still decode", () => {
    const providerInstances = (secret: unknown) => ({
      codex: {
        driver: "codex",
        environment: [
          { name: "OPENAI_API_KEY", sensitive: true, value: "", secret },
          { name: "BASE_URL", value: "https://example.test" },
        ],
      },
    });
    const secret = { provider: "personal", reference: "op://Private/OpenAI/credential" };
    const environment = decodeServerSettings({ providerInstances: providerInstances(secret) })
      .providerInstances[ProviderInstanceId.make("codex")]?.environment;
    expect(environment).toEqual([
      { name: "OPENAI_API_KEY", value: secret, sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    const encoded = encodeProviderInstanceEnvironment(environment ?? []);
    expect(encoded).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true, secret },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);
    expect(decodeProviderInstanceEnvironment(encoded)).toEqual(environment);
    expect(decodeStringOnlyEnvironment(encoded)).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    for (const invalid of [
      { provider: "My Vault", reference: "op://a/b/c" },
      { provider: "personal", reference: " " },
      { provider: "personal", reference: "op://Private/OpenAI\n/credential" },
      { provider: "personal", reference: "x".repeat(1025) },
    ]) {
      expect(() =>
        decodeServerSettings({ providerInstances: providerInstances(invalid) }),
      ).toThrow();
    }
  });
});

describe("custom model settings", () => {
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
      },
    ],
  };

  it("accepts legacy bare slugs alongside full entries", () => {
    const decoded = decodeClaudeSettings({
      customModels: ["bare-slug", { slug: "named", name: "Named", capabilities }],
    });
    expect(decoded.customModels).toEqual([
      "bare-slug",
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("resolveIdleCompaction", () => {
  it("lets a Claude instance override the global default", () => {
    const settings = decodeServerSettings({
      idleCompaction: "off",
      providerInstances: {
        claude_work: { driver: "claudeAgent", config: { idleCompaction: "onReturn" } },
        claude_personal: { driver: "claudeAgent" },
      },
    });
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_work"))).toBe(
      "onReturn",
    );
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_personal"))).toBe("off");
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claudeAgent"))).toBe("off");
  });

  it("keeps the legacy switch a boolean, as shipped clients decode it", () => {
    const encode = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
    for (const mode of ["onReturn", "beforeCacheExpires", "off"] as const) {
      const encoded = encode(withIdleCompaction(DEFAULT_SERVER_SETTINGS, mode)) as {
        readonly compactIdleThreads: unknown;
        readonly idleCompaction: unknown;
      };
      expect(encoded.compactIdleThreads).toBe(mode === "beforeCacheExpires");
      expect(encoded.idleCompaction).toBe(mode);
    }
  });
});

describe("ClientSettings quit confirmation", () => {
  it.each([
    [true, "hold"],
    [false, "direct"],
  ] as const)("migrates the legacy %s value to %s", (legacyValue, mode) => {
    const settings = decodeClientSettings({ confirmQuit: legacyValue });

    expect(settings.confirmQuit).toBe(mode);
    expect(encodeClientSettings(settings).confirmQuit).toBe(mode);
  });
});

describe("ClientSettings sidebar", () => {
  it("keeps Done inclusion opt-in through stored settings and patches", () => {
    expect(decodeClientSettings({}).sidebarActiveFilterIncludeDone).toBe(false);
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("sidebarActiveFilterIncludeDone");
    const patch = { sidebarActiveFilterIncludeDone: true };
    expect(decodeClientSettingsPatch(patch)).toEqual(patch);
    expect(
      decodeClientSettings(encodeClientSettings(decodeClientSettings(patch)))
        .sidebarActiveFilterIncludeDone,
    ).toBe(true);
  });
  it("accepts opting into the project-row new-thread button", () => {
    expect(
      decodeClientSettingsPatch({
        sidebarV2NewThreadButtonInProjectRow: true,
      }).sidebarV2NewThreadButtonInProjectRow,
    ).toBe(true);
  });

  it("discards retired Older section settings without changing other preferences", () => {
    const preferences = { sidebarV2CompactCards: true };
    const stored = {
      ...preferences,
      sidebarOlderSectionEnabled: true,
      sidebarOlderSectionAfterDays: 14,
      sidebarOlderSectionCollapsedByDefault: false,
    };
    expect(decodeClientSettings(stored)).toEqual(decodeClientSettings(preferences));
    expect(decodeClientSettingsPatch(stored)).toEqual(preferences);
  });
});

describe("ClientSettings archived section", () => {
  it("defaults to ten visible threads", () => {
    expect(decodeClientSettings({}).archivedSectionVisibleCount).toBe(10);
  });

  it.each([0, 51, 1.5])("rejects invalid visible count %s", (value) => {
    expect(() => decodeClientSettings({ archivedSectionVisibleCount: value })).toThrow();
    expect(() => decodeClientSettingsPatch({ archivedSectionVisibleCount: value })).toThrow();
  });

  it.each([1, 10, 50])("accepts visible count %s", (value) => {
    expect(
      decodeClientSettings({ archivedSectionVisibleCount: value }).archivedSectionVisibleCount,
    ).toBe(value);
    expect(
      decodeClientSettingsPatch({ archivedSectionVisibleCount: value }).archivedSectionVisibleCount,
    ).toBe(value);
  });
});

describe("ClientSettings sidebar project accents", () => {
  it("defaults to no project accents", () => {
    expect(decodeClientSettings({}).sidebarProjectAccentColors).toEqual({});
  });

  it("accepts arbitrary six-digit hex colors in settings and patches", () => {
    const accents = {
      "environment-local:/work/project-a": "#12AbEf",
      "environment-remote:/work/project-b": "#00ff00",
    };

    expect(
      decodeClientSettings({ sidebarProjectAccentColors: accents }).sidebarProjectAccentColors,
    ).toEqual(accents);
    expect(
      decodeClientSettingsPatch({ sidebarProjectAccentColors: accents }).sidebarProjectAccentColors,
    ).toEqual(accents);
  });

  it.each(["red", "#12345", "#12345g", "#12345678"])(
    "rejects an invalid project accent: %s",
    (color) => {
      const accents = { "environment-local:/work/project": color };
      expect(() => decodeClientSettings({ sidebarProjectAccentColors: accents })).toThrow();
      expect(() => decodeClientSettingsPatch({ sidebarProjectAccentColors: accents })).toThrow();
    },
  );
});

describe("ServerSettings project accents", () => {
  it("decodes an absent map to empty, so older servers stay readable", () => {
    expect(decodeServerSettings({}).projectAccentColors).toEqual({});
    expect(DEFAULT_SERVER_SETTINGS.projectAccentColors).toEqual({});
  });

  it("accepts machine-independent keys in settings and replacement or fill patches", () => {
    const accents = {
      "github.com/t3tools/t3code": "#12AbEf",
      "/work/not-a-repo": "#00ff00",
    };

    expect(decodeServerSettings({ projectAccentColors: accents }).projectAccentColors).toEqual(
      accents,
    );
    expect(decodeServerSettingsPatch({ projectAccentColors: accents }).projectAccentColors).toEqual(
      accents,
    );
    expect(
      decodeServerSettingsPatch({ projectAccentColorsFill: accents }).projectAccentColorsFill,
    ).toEqual(accents);
    expect(
      decodeServerSettingsPatch({
        projectAccentColors: {},
        projectAccentColorsFill: accents,
      }),
    ).toEqual({
      projectAccentColors: {},
      projectAccentColorsFill: accents,
    });
  });

  it.each(["red", "#12345", "#12345g", "#12345678"])(
    "rejects an invalid project accent: %s",
    (color) => {
      const accents = { "github.com/t3tools/t3code": color };
      expect(() => decodeServerSettings({ projectAccentColors: accents })).toThrow();
      expect(() => decodeServerSettingsPatch({ projectAccentColors: accents })).toThrow();
      expect(() => decodeServerSettingsPatch({ projectAccentColorsFill: accents })).toThrow();
    },
  );
});

describe("ClientSettings sidebar provider icon visibility", () => {
  it("preserves the existing hover-only behavior by default", () => {
    expect(decodeClientSettings({}).sidebarThreadProviderIconVisibility).toBe("hover");
  });

  it.each(["hover", "always", "never"] as const)("accepts %s visibility in patches", (value) => {
    expect(
      decodeClientSettingsPatch({
        sidebarThreadProviderIconVisibility: value,
      }).sidebarThreadProviderIconVisibility,
    ).toBe(value);
  });

  it("rejects unsupported visibility values", () => {
    expect(() =>
      decodeClientSettingsPatch({
        sidebarThreadProviderIconVisibility: "sometimes",
      }),
    ).toThrow();
  });
});

describe("ClientSettings pull request merge methods", () => {
  it("defaults to no project overrides and accepts supported methods", () => {
    expect(decodeClientSettings({}).pullRequestMergeMethodOverrides).toEqual({});
    expect(
      decodeClientSettingsPatch({
        pullRequestMergeMethodOverrides: { project: "squash" },
      }).pullRequestMergeMethodOverrides,
    ).toEqual({ project: "squash" });
  });

  it("rejects unsupported project merge methods", () => {
    expect(() =>
      decodeClientSettingsPatch({
        pullRequestMergeMethodOverrides: { project: "octopus" },
      }),
    ).toThrow();
  });
});

describe("ClientSettings extras", () => {
  it("keeps prior behaviour by default", () => {
    const settings = decodeClientSettings({});
    expect(settings.steerGraceWindowMs).toBe(5_000);
    expect(settings.providerUsageWarningPercent).toBe(80);
    expect(settings.providerUsageCriticalPercent).toBe(95);
    expect(settings.maskProviderUsageEmails).toBe(false);
    expect(settings.openRouterCreditsBudgetUsd).toBeNull();
    expect(settings.accentTintsEnabled).toBe(true);
    expect(settings.accentTintIntensityPercent).toBe(12);
  });

  it("drops the removed Attention filter key from stored settings", () => {
    const settings = decodeClientSettings({ sidebarAlwaysShowPinnedInAttention: true });
    expect(settings).not.toHaveProperty("sidebarAlwaysShowPinnedInAttention");
  });

  it("accepts in-range values in patches", () => {
    expect(
      decodeClientSettingsPatch({
        steerGraceWindowMs: 0,
        providerUsageWarningPercent: 1,
        providerUsageCriticalPercent: 100,
        maskProviderUsageEmails: true,
        openRouterCreditsBudgetUsd: 50,
        accentTintsEnabled: false,
        accentTintIntensityPercent: 30,
      }),
    ).toEqual({
      steerGraceWindowMs: 0,
      providerUsageWarningPercent: 1,
      providerUsageCriticalPercent: 100,
      maskProviderUsageEmails: true,
      openRouterCreditsBudgetUsd: 50,
      accentTintsEnabled: false,
      accentTintIntensityPercent: 30,
    });
  });

  it("clears and round-trips the OpenRouter budget", () => {
    expect(decodeClientSettingsPatch({ openRouterCreditsBudgetUsd: null })).toEqual({
      openRouterCreditsBudgetUsd: null,
    });
    for (const budget of [12.5, null]) {
      const encoded = encodeClientSettings(
        decodeClientSettings({ openRouterCreditsBudgetUsd: budget }),
      );
      expect(decodeClientSettings(encoded).openRouterCreditsBudgetUsd).toBe(budget);
    }
  });

  it.each([
    { steerGraceWindowMs: 15_001 },
    { steerGraceWindowMs: -1 },
    { providerUsageWarningPercent: 0 },
    { providerUsageCriticalPercent: 101 },
    { openRouterCreditsBudgetUsd: 0 },
    { openRouterCreditsBudgetUsd: -5 },
    { openRouterCreditsBudgetUsd: 1_000_001 },
    { accentTintIntensityPercent: 3 },
    { accentTintIntensityPercent: 31 },
  ])("rejects out-of-range %o", (patch) => {
    expect(() => decodeClientSettingsPatch(patch)).toThrow();
  });

  it("clamps hand-edited values on read", () => {
    expect(clampSteerGraceWindowMs(99_999)).toBe(15_000);
    expect(clampSteerGraceWindowMs(Number.NaN)).toBe(5_000);
    expect(clampProviderUsageAlertPercent(0, 80)).toBe(1);
    expect(clampProviderUsageAlertPercent(Number.NaN, 80)).toBe(80);
    expect(clampAccentTintIntensityPercent(1)).toBe(4);
    expect(clampAccentTintIntensityPercent(99)).toBe(30);
  });
});

describe("ServerSettings.voice", () => {
  it("has no reply voice until one is recorded with", () => {
    expect(DEFAULT_SERVER_SETTINGS.voice).toEqual({ speech: null, enableAgentVoiceReplies: true });
  });

  it("still reads the fork's legacy profile, which seeds the reply voice", () => {
    expect(
      decodeServerSettings({ voice: { tts: { provider: "elevenlabs", modelId: "eleven_v3" } } })
        .voice,
    ).toEqual({
      speech: null,
      tts: { provider: "elevenlabs", modelId: "eleven_v3" },
      enableAgentVoiceReplies: true,
    });
  });

  it("round-trips the agent voice replies toggle through the patch", () => {
    expect(
      decodeServerSettings({ voice: { enableAgentVoiceReplies: false } }).voice
        .enableAgentVoiceReplies,
    ).toBe(false);
    expect(decodeServerSettingsPatch({ voice: { enableAgentVoiceReplies: false } })).toEqual({
      voice: { enableAgentVoiceReplies: false },
    });
  });
});

describe("provider enabled defaults", () => {
  it("resolves instance enabled state with explicit false winning", () => {
    const cursor = ProviderDriverKind.make("cursor");
    const codex = ProviderDriverKind.make("codex");
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: {} })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: codex, config: {} })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: ProviderDriverKind.make("ollama"), config: {} }),
    ).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: {} })).toBe(
      true,
    );
    expect(resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: {} })).toBe(
      false,
    );
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: { enabled: true } })).toBe(
      true,
    );
    expect(
      resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: { enabled: false } }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: { enabled: true } }),
    ).toBe(false);
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    {
      legacy: "  Prefer concise wording.\nKeep issue references.  ",
      mode: "custom",
      customInstructions: "Prefer concise wording.\nKeep issue references.",
    },
  ])("normalizes legacy writing style $legacy in snapshots only", ({ legacy, ...expected }) => {
    const style = { ...expected, followChangeRequestTemplates: true };
    for (const [input, normalized] of [
      [{ sourceControlWritingStyle: legacy }, { sourceControlWritingStyle: style }],
      [
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: legacy } } },
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: style } } },
      ],
    ] as const) {
      const settings = decodeServerSettings(input);
      expect(settings).toMatchObject(normalized);
      expect(encodeServerSettings(settings)).toMatchObject(normalized);
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });
});

const decodeDeviceHostSettings = Schema.decodeSync(ServerSettings);

it("validates remote device hosts and rejects ambiguous host ids", () => {
  const host = { id: "mini", label: "Mac mini", target: "user@mini", port: 2222 };
  // Hosts saved before Expo hosts existed have no `kind`; they are SSH hosts.
  expect(decodeDeviceHostSettings({ deviceHosts: [host] }).deviceHosts).toEqual([
    { kind: "ssh", ...host },
  ]);
  expect(() => decodeDeviceHostSettings({ deviceHosts: [host, host] })).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, id: "local" }] })).toThrow();
  expect(() =>
    decodeDeviceHostSettings({ deviceHosts: [{ ...host, target: "-oProxyCommand=bad" }] }),
  ).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, port: 0 }] })).toThrow();
});

describe("ServerSettings project overrides across versions", () => {
  it("sends back an override key from a newer server when an older client edits the entry", () => {
    const projectId = ProjectId.make("project-a");
    // As an older client reads a newer server's settings, with one key it does not know.
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, addedByNewerServer: { mode: "kept" } },
      },
    }).projectSettingsOverrides[projectId];

    const sent = encodeServerSettingsPatch({
      projectSettingsOverrides: { [projectId]: { ...entry, defaultAutoPull: false } },
    });

    expect(decodeServerSettingsPatch(sent).projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: false,
      addedByNewerServer: { mode: "kept" },
    });
  });
});

describe("resolveReportedProviderEnabled", () => {
  const instanceId = ProviderInstanceId.make("grok");
  const projectId = ProjectId.make("project-a");
  const grok = { driver: ProviderDriverKind.make("grok"), enabled: true };
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: { [instanceId]: grok },
  };
  // Older servers omit `availability`.
  const live = {
    instanceId,
    driver: "grok",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
  };

  it("keeps a legacy Grok an older server still runs selectable", () => {
    expect(resolveReportedProviderEnabled(settings, null, live)).toBe(true);
    expect(
      resolveReportedProviderEnabled(settings, null, { ...live, auth: { status: "unknown" } }),
    ).toBe(true);
    expect(
      resolveReportedProviderEnabled(settings, null, {
        ...live,
        auth: { status: "unauthenticated" },
      }),
    ).toBe(false);
    expect(
      resolveReportedProviderEnabled(settings, null, {
        ...live,
        installed: false,
        availability: "unavailable",
      }),
    ).toBe(false);
  });

  it("still honors every off switch for a live legacy Grok", () => {
    const off = (instance: ServerSettings["providerInstances"][ProviderInstanceId]) =>
      resolveReportedProviderEnabled(
        { ...settings, providerInstances: { [instanceId]: instance } },
        null,
        live,
      );
    expect(off({ ...grok, enabled: false })).toBe(false);
    expect(off({ driver: grok.driver, config: { enabled: false } })).toBe(false);
    expect(
      resolveReportedProviderEnabled(
        {
          ...settings,
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
          },
        },
        projectId,
        live,
      ),
    ).toBe(false);
  });
});

describe("resolveProjectProviderInstanceEnabled", () => {
  const projectId = "project-a" as ProjectId;
  const instanceId = ProviderInstanceId.make("codex_work");

  it("lets a project disable an instance the machine enabled", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    };
    expect(resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)).toBe(false);
  });
});

describe("requiredScopesForProjectMutation", () => {
  it("adds the settings scope only when a mutation carries scripts", () => {
    const projectId = "project-1" as ProjectId;
    const commandId = "command-1" as CommandId;
    expect(
      requiredScopesForProjectMutation({ type: "project.update", commandId, projectId }),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({
        type: "project.update",
        commandId,
        projectId,
        scripts: [],
      }),
    ).toEqual(["orchestration:operate", "settings:write"]);
  });
});

describe("server model preferences", () => {
  it("distinguishes unmigrated lists from deliberately cleared lists", () => {
    expect(decodeServerSettings({})).toMatchObject({
      favorites: null,
      providerModelPreferences: null,
    });
    const input = { favorites: [], providerModelPreferences: {} };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });
});

it.each(["chatgpt", "openai"])(
  "disables retired %s read aloud without resetting other preferences",
  (provider) => {
    const settings = decodeClientSettings({
      speechCorrectionWord: "correct",
      readAloud: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider,
        speed: 1.25,
        backgroundPlayback: false,
      },
    });
    expect(settings.readAloud).toEqual({
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "off",
      speed: 1.25,
      backgroundPlayback: false,
    });
    expect(settings.speechCorrectionWord).toBe("correct");
  },
);

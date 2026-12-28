import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceMutation,
  PROVIDER_USAGE_SOURCE_CLIPROXYAPI,
} from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  providers: null as unknown as Atom.Writable<ReadonlyArray<ServerProvider>>,
  providerAuthQuery: null as unknown,
  providerAuth: null as ProviderAuthState | null,
  settings: null as unknown as UnifiedSettings,
  canManageProviders: true,
  canWriteSettings: true,
  searchTargetId: null as string | null,
  readEnvironmentIds: [] as string[],
  updateEnvironmentIds: [] as string[],
  mutationEnvironmentIds: [] as string[],
  refresh: vi.fn(),
  updateProvider: vi.fn(),
  uninstall: vi.fn(),
  acceptUrlAuth: vi.fn(),
  updateSettings: vi.fn(),
  updateModelPreferences: vi.fn(),
  mutateProviderInstance: vi.fn(),
  confirm: vi.fn<() => Promise<boolean>>(),
  openInstance: vi.fn(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const providers = Atom.make<ReadonlyArray<ServerProvider>>([]).pipe(Atom.keepAlive);
  state.providers = providers;
  const config = Atom.make(null);
  const providerAuth = Atom.make(null);
  state.providerAuthQuery = providerAuth;
  const commandLabels = {
    refreshProviders: "refresh",
    updateProvider: "update",
    uninstallAcpRegistryManagedBinary: "uninstall",
    acceptAcpRegistryUrlAuth: "accept-url-auth",
  } as const;
  const labelled = Object.fromEntries(
    Object.entries(commandLabels).map(([key, label]) => [
      key,
      { ...actual.serverEnvironment[key as keyof typeof commandLabels], label },
    ]),
  );
  return {
    ...actual,
    providersIgnoringCheckedAtAtom: (() => providers) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      ...labelled,
      configValueAtom: (() => config) as never,
      providerAuthState: (() => providerAuth) as never,
      providersValueAtom: (() => providers) as never,
    } as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label?: string }) =>
    ({
      refresh: state.refresh,
      update: state.updateProvider,
      uninstall: state.uninstall,
      "accept-url-auth": state.acceptUrlAuth,
    })[command.label ?? ""] ?? vi.fn()) as never,
}));
vi.mock(import("~/localApi"), async (original) => {
  const api = { dialogs: { confirm: state.confirm } };
  return {
    ...(await original()),
    readLocalApi: (() => api) as never,
    ensureLocalApi: (() => api) as never,
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => ({
    data: query === state.providerAuthQuery ? state.providerAuth : null,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: ((environmentId: string) => {
    state.readEnvironmentIds.push(environmentId);
    return state.settings;
  }) as never,
  useUpdateEnvironmentSettings: ((environmentId: string) => {
    state.updateEnvironmentIds.push(environmentId);
    return state.updateSettings;
  }) as never,
  useUpdateEnvironmentModelPreferences: (() => state.updateModelPreferences) as never,
  usePersistEnvironmentProviderInstanceMutation: ((environmentId: string) => {
    state.mutationEnvironmentIds.push(environmentId);
    return state.mutateProviderInstance;
  }) as never,
}));
vi.mock(import("../../state/session"), async (original) => {
  const scope = (environmentId: string, requested: string) =>
    environmentId === "remote-device" &&
    (requested === "providers:manage"
      ? state.canManageProviders
      : requested === "settings:write"
        ? state.canWriteSettings
        : requested === "orchestration:read");
  return {
    ...(await original()),
    useEnvironmentScope: scope as never,
    readEnvironmentScope: scope as never,
  };
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => []) as never,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  useSettingsSearchTargetId: () => state.searchTargetId,
  SettingsRow: (({
    id,
    title,
    description,
    status,
    control,
    children,
  }: {
    id?: string;
    title: ReactNode;
    description?: ReactNode;
    status?: ReactNode;
    control?: ReactNode;
    children?: ReactNode;
  }) => (
    <div id={id}>
      <h4>{title}</h4>
      {description}
      {status}
      {control}
      {children}
    </div>
  )) as never,
}));
vi.mock(import("./UsageProviderSettings"), async (original) => ({
  ...(await original()),
  UsageProviderSettings: (() => null) as never,
}));
vi.mock(import("../ProviderUpdatesAction"), async (original) => ({
  ...(await original()),
  ProviderUpdatesAction: (() => null) as never,
  UncheckedProvidersNote: (() => null) as never,
}));

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { providerManualRefreshStampAtom } from "../../state/server";
import { EnvironmentProviderSettings } from "./ProviderSettingsPanel";

const environmentId = EnvironmentId.make("remote-device");
const codexId = ProviderInstanceId.make("codex");
const customId = ProviderInstanceId.make("codex_work");

function provider(): ServerProvider {
  return {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-07-24T12:00:00.000Z",
    models: [{ slug: "chosen", name: "Chosen", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      updateCommand: "pnpm add -g @openai/codex@latest",
      canUpdate: true,
      checkedAt: "2026-07-24T12:00:00.000Z",
      message: "Update available.",
    },
  };
}

const setProviders = (providers: ReadonlyArray<ServerProvider>) =>
  act(async () => appAtomRegistry.set(state.providers, providers));

function panel(options?: {
  readonly readOnly?: boolean;
  readonly openInstanceId?: ProviderInstanceId;
}) {
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <div className="@container/providers">
        <EnvironmentProviderSettings
          environmentId={environmentId}
          environmentLabel="Remote device"
          {...(options?.readOnly === undefined ? {} : { readOnly: options.readOnly })}
          openInstanceId={options?.openInstanceId}
          onOpenInstance={state.openInstance}
        />
      </div>
    </RegistryContext.Provider>
  );
}

const button = (name: string) => page.getByRole("button", { name, exact: true });
const menuItem = (name: string) => page.getByRole("menuitem", { name, exact: true });

async function commitDisplayName(
  container: HTMLElement,
  instanceId: ProviderInstanceId,
  value: string,
) {
  const input = container.querySelector<HTMLInputElement>(
    `#provider-instance-${instanceId}-display-name`,
  )!;
  await userEvent.fill(input, value);
  await userEvent.keyboard("{Enter}");
}

function lastUpsertedInstance(): unknown {
  const [mutation] = state.mutateProviderInstance.mock.lastCall ?? [];
  expect(mutation).toMatchObject({ operation: "upsert" });
  return (mutation as { readonly instance?: unknown } | undefined)?.instance;
}

async function setup() {
  await page.viewport(1280, 900);
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.canManageProviders = true;
  state.canWriteSettings = true;
  state.searchTargetId = null;
  state.providerAuth = null;
  state.readEnvironmentIds = [];
  state.updateEnvironmentIds = [];
  state.mutationEnvironmentIds = [];
  state.updateSettings.mockReset();
  state.updateModelPreferences.mockReset();
  // Return the server's reply without pushing it to the settings stream.
  state.mutateProviderInstance
    .mockReset()
    .mockImplementation(async (mutation: ProviderInstanceMutation) => {
      if (mutation.operation === "remove") return AsyncResult.success({ providerInstances: {} });
      const { instance, instanceId } = mutation;
      const source = instance.usageSource;
      const saved = source?.managementKey
        ? {
            ...instance,
            usageSource: { ...source, managementKey: "", managementKeyRedacted: true },
          }
        : instance;
      return AsyncResult.success({ providerInstances: { [instanceId]: saved } });
    });
  state.confirm.mockReset().mockResolvedValue(false);
  state.openInstance.mockReset();
  state.refresh.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.updateProvider.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.uninstall.mockReset().mockResolvedValue(AsyncResult.success({}));
  state.acceptUrlAuth.mockReset().mockResolvedValue(AsyncResult.success({ accepted: true }));
  await setProviders([]);
}

describe("EnvironmentProviderSettings routing", () => {
  it("does not substitute another account when the requested instance was removed", async () => {
    await setup();
    await setProviders([provider()]);
    await using _screen = await render(panel({ openInstanceId: customId }));
    await expect
      .element(page.getByText("This provider is no longer available on this device."))
      .toBeVisible();
    expect(state.updateSettings).not.toHaveBeenCalled();
  });

  it("keeps model and usage-source editors read only", async () => {
    await setup();
    state.canWriteSettings = false;
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          config: {
            customModels: ["gpt-custom=Custom label"],
            customModelIcons: { "gpt-custom": "claudeAgent" },
          },
          usageSource: {
            kind: PROVIDER_USAGE_SOURCE_CLIPROXYAPI,
            managementKey: "",
            managementKeyRedacted: true,
          },
        },
      },
    };
    await setProviders([provider()]);
    await using screen = await render(panel({ readOnly: true }));

    // Custom models stay listed with their icon override, but read only.
    await expect.element(page.getByText("Custom label").first()).toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: /^Icon for Custom label: Claude/ }))
      .toBeDisabled();
    const inert = Array.from(screen.container.querySelectorAll("[inert]"));
    expect(
      inert.some(
        (element) =>
          element.querySelector('[aria-label="Meter usage from a CLIProxyAPI gateway"]') !== null,
      ),
    ).toBe(true);
  });

  it("shows the saved name in the list and keeps it when disabling the provider", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          config: { approvalPolicy: "on-request" },
        },
      },
    };
    await setProviders([provider()]);
    await using screen = await render(panel());

    await commitDisplayName(screen.container, codexId, "Work");
    await expect.element(page.getByRole("navigation").getByText("Work")).toBeVisible();
    await userEvent.click(page.getByRole("switch", { name: "Enable Work" }).first());

    expect(lastUpsertedInstance()).toEqual({
      driver: ProviderDriverKind.make("codex"),
      enabled: false,
      displayName: "Work",
      config: { approvalPolicy: "on-request" },
    });
  });

  it("uses the redacted reply for later edits after saving a gateway key", async () => {
    await setup();
    const usageSource = { kind: PROVIDER_USAGE_SOURCE_CLIPROXYAPI, managementKey: "" };
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: { [codexId]: { driver: ProviderDriverKind.make("codex"), usageSource } },
    };
    await using screen = await render(panel({ openInstanceId: codexId }));
    const key = page.getByLabelText("CLIProxyAPI management key");
    await userEvent.fill(key, "replacement");
    await userEvent.keyboard("{Enter}");
    expect(lastUpsertedInstance()).toMatchObject({
      usageSource: { managementKey: "replacement" },
    });
    await expect.element(key).toHaveValue("");
    await screen.rerender(panel({ openInstanceId: ProviderInstanceId.make("claudeAgent") }));
    await screen.rerender(panel({ openInstanceId: codexId }));
    await commitDisplayName(screen.container, codexId, "New name");
    expect(lastUpsertedInstance()).toMatchObject({
      displayName: "New name",
      usageSource: { ...usageSource, managementKeyRedacted: true },
    });
  });

  it("does not let a rejected write resurface in the next edit", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          displayName: "Work",
        },
      },
    };
    state.mutateProviderInstance.mockResolvedValueOnce(AsyncResult.fail(new Error("Rejected")));
    await using screen = await render(panel({ openInstanceId: customId }));

    await commitDisplayName(screen.container, customId, "Rejected");
    await vi.waitFor(() => expect(state.mutateProviderInstance).toHaveBeenCalledTimes(1));
    await userEvent.click(page.getByRole("switch", { name: "Enable Work" }).first());

    expect(lastUpsertedInstance()).toEqual({
      driver: ProviderDriverKind.make("codex"),
      enabled: false,
      displayName: "Work",
    });
  });

  it("retires an unechoed save once another writer changes the instance", async () => {
    await setup();
    const codex = ProviderDriverKind.make("codex");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: { [customId]: { driver: codex, enabled: true, displayName: "Work" } },
    };
    await using screen = await render(panel({ openInstanceId: customId }));
    await commitDisplayName(screen.container, customId, "Mine");

    // Another device's edit arrives instead of this save's echo.
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: { driver: codex, enabled: true, displayName: "Theirs", accentColor: "#ff0000" },
      },
    };
    await screen.rerender(panel({ openInstanceId: customId }));
    await userEvent.click(page.getByRole("switch", { name: "Enable Theirs" }).first());

    expect(lastUpsertedInstance()).toEqual({
      driver: codex,
      enabled: false,
      displayName: "Theirs",
      accentColor: "#ff0000",
    });
  });

  it("bases an edit made right after a reset on the provider defaults", async () => {
    await setup();
    state.confirm.mockResolvedValue(true);
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          displayName: "Old",
          config: { binaryPath: "/opt/old/codex" },
        },
      },
    };
    await using screen = await render(panel({ openInstanceId: codexId }));
    await userEvent.click(button("More actions for Old"));
    await userEvent.click(menuItem("Reset to defaults"));
    expect(state.mutateProviderInstance).toHaveBeenLastCalledWith({
      operation: "remove",
      instanceId: codexId,
    });

    // The reset has not echoed; the edit must not resurrect the old envelope.
    await commitDisplayName(screen.container, codexId, "Fresh");
    expect(lastUpsertedInstance()).toEqual({
      driver: ProviderDriverKind.make("codex"),
      displayName: "Fresh",
    });

    // The reset's echo lands first; the later rename must stay pending.
    state.settings = DEFAULT_UNIFIED_SETTINGS;
    await screen.rerender(panel({ openInstanceId: codexId }));
    await userEvent.click(page.getByRole("switch", { name: "Enable Fresh" }).first());
    expect(lastUpsertedInstance()).toMatchObject({ displayName: "Fresh", enabled: false });
  });

  it("drops a reset's pending envelope once its row is gone", async () => {
    await setup();
    state.confirm.mockResolvedValue(true);
    const kiroId = ProviderInstanceId.make("kiro");
    const kiro = ProviderDriverKind.make("kiro");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: { [kiroId]: { driver: kiro, enabled: true, displayName: "Old" } },
    };
    await using screen = await render(panel({ openInstanceId: kiroId }));
    await userEvent.click(button("More actions for Old"));
    await userEvent.click(menuItem("Reset to defaults"));

    // The reset hides this default-off slot while its editor is unmounted.
    state.settings = DEFAULT_UNIFIED_SETTINGS;
    await screen.rerender(panel());
    await expect.element(page.getByRole("navigation").getByText("Old")).not.toBeInTheDocument();

    // Re-added through Add provider, then edited.
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [kiroId]: { driver: kiro, enabled: true, config: { binaryPath: "/opt/kiro" } },
      },
    };
    await screen.rerender(panel({ openInstanceId: kiroId }));
    await commitDisplayName(screen.container, kiroId, "Kiro");
    expect(lastUpsertedInstance()).toEqual({
      driver: kiro,
      enabled: true,
      displayName: "Kiro",
      config: { binaryPath: "/opt/kiro" },
    });
  });

  it("keeps an unechoed custom model rename when its options change after a remount", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          config: { customModels: [{ slug: "gpt-custom", name: "Old" }] },
        },
      },
    };
    await setProviders([provider()]);
    await using screen = await render(panel({ openInstanceId: codexId }));

    await userEvent.click(button("More actions for Old"));
    await userEvent.click(menuItem("Edit name and options"));
    await userEvent.fill(page.getByPlaceholder("gpt-custom"), "New");
    await userEvent.click(button("Save"));
    expect(lastUpsertedInstance()).toMatchObject({
      config: { customModels: [{ slug: "gpt-custom", name: "New" }] },
    });

    // The stream still has the old definition when the editor remounts.
    await screen.rerender(panel({ openInstanceId: ProviderInstanceId.make("claudeAgent") }));
    await screen.rerender(panel({ openInstanceId: codexId }));
    await userEvent.click(button("More actions for New"));
    await userEvent.click(menuItem("Edit name and options"));
    await userEvent.click(button("Reasoning"));
    await userEvent.click(button("Save"));

    expect(lastUpsertedInstance()).toMatchObject({
      config: {
        customModels: [
          {
            slug: "gpt-custom",
            name: "New",
            capabilities: {
              optionDescriptors: [expect.objectContaining({ id: "reasoningEffort" })],
            },
          },
        ],
      },
    });
  });

  it("updates one provider instance without sending a stale whole map", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          displayName: "Work",
        },
      },
    };
    await using _screen = await render(panel({ openInstanceId: customId }));
    await userEvent.click(page.getByRole("switch", { name: "Enable Work" }).first());

    expect(state.mutateProviderInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId: customId,
        instance: { driver: ProviderDriverKind.make("codex"), enabled: false, displayName: "Work" },
      },
      {},
    );
  });

  it("routes explicit ACP browser authentication consent to the selected environment", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("acpRegistry_antigravity");
    const action = {
      elicitationId: "google-login-1",
      url: "https://accounts.google.com/login",
      message: "Continue with Google",
    };
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          config: { agentId: "antigravity" },
        },
      },
    };
    await setProviders([
      {
        ...provider(),
        instanceId,
        driver: ProviderDriverKind.make("acpRegistry"),
        auth: { status: "unauthenticated", action },
      },
    ]);
    await using _screen = await render(panel({ openInstanceId: instanceId }));
    const link = page.getByRole("link", { name: "Continue authentication" });
    link.element().addEventListener("click", (event) => event.preventDefault());
    await userEvent.click(link);

    expect(state.acceptUrlAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, elicitationId: action.elicitationId },
    });
  });

  it("lists an ACP instance once when its id is a built-in driver's default id", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("antigravity");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "Antigravity",
          config: { source: "local", commandPath: "/path/to/acp-agent", commandArgs: ["acp"] },
        },
      },
    };
    await setProviders([
      {
        ...provider(),
        instanceId,
        driver: ProviderDriverKind.make("acpRegistry"),
        displayName: "Antigravity",
      },
    ]);
    await using _screen = await render(panel());
    const rows = page.getByRole("navigation").getByRole("button", { name: /Antigravity/ });
    await expect.element(rows.first()).toBeVisible();

    expect(rows.elements()).toHaveLength(1);
  });

  it("lets a signed-out managed Codex account switch to the existing CLI", async () => {
    await setup();
    const codex = ProviderDriverKind.make("codex");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: codex,
          enabled: true,
          config: { enabled: true, setupMode: "managed" },
        },
      },
    };
    state.providerAuth = {
      instanceId: codexId,
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
      methods: [{ id: "chatgpt-profile:work", name: "Work", description: null, type: "agent" }],
    };
    await setProviders([
      {
        ...provider(),
        auth: { status: "unauthenticated" },
        setup: { canAuthenticate: true, canInstall: true },
      },
    ]);
    await using _screen = await render(panel({ openInstanceId: codexId }));
    await expect.element(page.getByRole("button", { name: "Reconnect account" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Use existing CLI" }).element());

    expect(state.mutateProviderInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId: codexId,
        instance: {
          driver: codex,
          enabled: true,
          config: { enabled: true, setupMode: "existing" },
        },
      },
      {},
    );
  });
});

describe("EnvironmentProviderSettings instance removal", () => {
  it("offers delete for an ACP instance whose id is a built-in driver's default id", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("antigravity");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "Antigravity",
          config: { source: "local", commandPath: "/path/to/acp-agent", commandArgs: ["acp"] },
        },
      },
    };
    await using _screen = await render(panel({ openInstanceId: instanceId }));

    await userEvent.click(page.getByRole("button", { name: "More actions for Antigravity" }));
    await expect.element(page.getByRole("menuitem", { name: "Remove provider" })).toBeVisible();
  });

  it("deletes a custom instance only once the user confirms", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    };
    await using _screen = await render(panel({ openInstanceId: customId }));
    const remove = async () => {
      await userEvent.click(page.getByRole("button", { name: "More actions for Codex" }));
      await userEvent.click(page.getByRole("menuitem", { name: "Remove provider" }));
    };
    await remove();

    expect(state.mutateProviderInstance).not.toHaveBeenCalled();
    expect(state.confirm).toHaveBeenCalledOnce();

    state.confirm.mockResolvedValue(true);
    await remove();
    await vi.waitFor(() =>
      expect(state.mutateProviderInstance).toHaveBeenCalledWith({
        operation: "remove",
        instanceId: customId,
      }),
    );
    await vi.waitFor(() => expect(state.openInstance).toHaveBeenCalledWith(null));
  });
  it("keeps an edit made while the previous one is still saving", async () => {
    await setup();
    const driver = ProviderDriverKind.make("codex");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: { [customId]: { driver, displayName: "Work" } },
    };
    const finish: Array<() => void> = [];
    state.mutateProviderInstance.mockImplementation(
      ({ instance }) =>
        new Promise((resolve) => {
          finish.push(() =>
            resolve(AsyncResult.success({ providerInstances: { [customId]: instance } })),
          );
        }),
    );
    await using screen = await render(panel({ openInstanceId: customId }));

    await commitDisplayName(screen.container, customId, "Home");
    await screen.rerender(panel({ openInstanceId: codexId }));
    await screen.rerender(panel({ openInstanceId: customId }));
    await userEvent.click(page.getByRole("switch", { name: /in Usage/ }));
    await vi.waitFor(() => expect(finish).toHaveLength(1));
    finish[0]!();
    await vi.waitFor(() => expect(finish).toHaveLength(2));
    finish[1]!();

    expect(state.mutateProviderInstance).toHaveBeenLastCalledWith(
      {
        operation: "upsert",
        instanceId: customId,
        instance: { driver, displayName: "Home", usageAccess: "allowed" },
      },
      {},
    );
  });

  it("lets a provider manager without settings access turn on automatic CLI updates", async () => {
    await setup();
    state.canWriteSettings = false;
    await using _screen = await render(panel());
    await userEvent.click(page.getByRole("switch", { name: "Automatically update provider CLIs" }));

    expect(state.updateSettings).toHaveBeenCalledWith({ autoUpdateProviders: true });
  });

  it("records the latest server checkedAt on refresh completion after a concurrent provider push", async () => {
    await setup();
    const initial = provider();
    await setProviders([initial]);
    let resolveRefresh!: (value: AsyncResult.AsyncResult<undefined>) => void;
    state.refresh.mockImplementationOnce(
      () =>
        new Promise<AsyncResult.AsyncResult<undefined>>((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    await using _screen = await render(panel());
    await userEvent.click(page.getByRole("button", { name: /Refresh provider status/ }));
    expect(state.refresh).toHaveBeenCalledTimes(1);

    // A concurrent provider push advances checkedAt before the refresh RPC resolves.
    const concurrentCheckedAt = "2026-07-24T12:01:00.000Z";
    await setProviders([{ ...initial, checkedAt: concurrentCheckedAt }]);

    await act(async () => {
      resolveRefresh(AsyncResult.success(undefined));
    });

    await expect
      .poll(
        () => appAtomRegistry.get(providerManualRefreshStampAtom(environmentId))?.serverCheckedAt,
      )
      .toBe(concurrentCheckedAt);
  });
});

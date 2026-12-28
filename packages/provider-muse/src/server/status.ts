import { withUsageAccess } from "@t3tools/provider-core/server/usageLimits";
import { ServerProviderModel } from "@t3tools/contracts/server";
import { MuseSettings } from "../settings.ts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";

import { createMuseSdkHost, makeMuseEnvironment } from "./sdk.ts";
import { parseMuseVersion } from "./maintenance.ts";
import { isMuseUsageIdle, museUsageOutputToLimits } from "./usageLimits.ts";
import {
  discoverMuseModels,
  museModelCapabilities,
  resolveMuseProbeTimeoutMs,
  resolveMuseStartupTimeoutMs,
} from "./modelCatalog.ts";
import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  spawnAndCollect,
  type ProviderProbeResult,
} from "@t3tools/provider-core/server/snapshotProbe";

const MUSE_PRESENTATION = {
  displayName: "Muse Code",
  showInteractionModeToggle: false,
  reportsContextWindow: true,
  // Muse has no accept-edits mode.
  supportedRuntimeModes: ["approval-required", "auto", "full-access"],
} as const;

const FALLBACK_CAPABILITIES = museModelCapabilities();
// One Meta session window: a working poke keeps usage readable this long, and a
// poke that cannot recover the meter is not repeated every refresh.
const MUSE_POKE_COOLDOWN_MS = 5 * 60 * 60 * 1000;

export const makePendingMuseProvider = Effect.fn("makePendingMuseProvider")(function* (
  settings: MuseSettings,
) {
  return buildServerProvider({
    presentation: MUSE_PRESENTATION,
    enabled: settings.enabled,
    checkedAt: DateTime.formatIso(yield* DateTime.now),
    models: providerModelsFromSettings([], settings.customModels, FALLBACK_CAPABILITIES),
    slashCommands: settings.enabled ? [COMPACT_SLASH_COMMAND] : [],
    probe: {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: settings.enabled
        ? "Checking Muse Code CLI availability..."
        : "Muse Code is disabled in T3 Code settings.",
    },
  });
});

export const checkMuseProviderStatus = Effect.fn("checkMuseProviderStatus")(function* (
  settings: MuseSettings,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
  createHost: typeof createMuseSdkHost = createMuseSdkHost,
  pokeNotBeforeMs?: Ref.Ref<number>,
  usageAccess: Effect.Effect<boolean> = Effect.succeed(false),
) {
  if (!settings.enabled) return yield* makePendingMuseProvider(settings);
  const platform = yield* HostProcess.Platform;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const museEnvironment = providerProbeEnvironment(environment ?? makeMuseEnvironment());
  const snapshot = (probe: ProviderProbeResult, models: ReadonlyArray<ServerProviderModel> = []) =>
    buildServerProvider({
      presentation: MUSE_PRESENTATION,
      enabled: true,
      checkedAt,
      models: providerModelsFromSettings(models, settings.customModels, FALLBACK_CAPABILITIES),
      slashCommands: [COMPACT_SLASH_COMMAND],
      probe,
    });
  const runMuse = Effect.fn("checkMuseProviderStatus.runMuse")(function* (
    args: ReadonlyArray<string>,
  ) {
    const spawnCommand = yield* resolveSpawnCommand(settings.binaryPath, [...args], {
      env: museEnvironment,
    });
    return yield* spawnAndCollect(
      settings.binaryPath,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: museEnvironment,
        shell: spawnCommand.shell,
        // A child that ignores SIGTERM would otherwise hold a timed-out probe open forever.
        forceKillAfter: "2 seconds",
        ...(cwd ? { cwd } : {}),
      }),
    );
  });
  const versionResult = yield* runMuse(["--version"]).pipe(
    Effect.timeoutOption(resolveMuseProbeTimeoutMs(DEFAULT_TIMEOUT_MS, platform, museEnvironment)),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const missing = isCommandMissingCause(versionResult.failure);
    return snapshot({
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "Muse Code CLI (`muse`) was not found. Install Muse Code and run `muse login` on this T3 server host."
        : "Could not start Muse Code CLI. Check Settings → Providers → Muse Code → Command.",
    });
  }
  if (Option.isNone(versionResult.success)) {
    return snapshot({
      installed: true,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "Muse Code CLI version check timed out.",
    });
  }
  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput, parseMuseVersion);
  if (versionOutput.code !== 0) {
    return snapshot({
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      // T3 runs Muse with MUSE_NO_AUTO_UPDATE=1, so a launcher whose runtime was never fetched
      // (common after a mise upgrade) refuses to install it; a manual run completes setup.
      message: versionOutput.stderr.includes("installed binary is missing")
        ? "Muse Code has not finished installing. Run `muse --version` on this T3 server host, then refresh its status."
        : "Muse Code CLI is installed but failed to run.",
    });
  }

  const readUsage = runMuse(["usage", "--json"]).pipe(
    Effect.timeout(15_000),
    Effect.map((output) => (output.code === 0 ? output.stdout : "")),
  );
  // An idle window has no allowance to read; one tiny unlogged turn opens it.
  const pokeUsage = runMuse([
    "exec",
    "--no-session-log",
    "--preset",
    "empty",
    "--model",
    "muse-spark-1.3",
    "--reasoning-effort",
    "minimal",
    "Reply with: hi",
  ]).pipe(Effect.timeout(60_000));
  // Claimed before the turn so failed or unrecoverable pokes back off too.
  const claimPoke =
    pokeNotBeforeMs === undefined
      ? Effect.succeed(true)
      : Clock.currentTimeMillis.pipe(
          Effect.flatMap((nowMs) =>
            Ref.modify(pokeNotBeforeMs, (notBeforeMs) =>
              nowMs >= notBeforeMs ? [true, nowMs + MUSE_POKE_COOLDOWN_MS] : [false, notBeforeMs],
            ),
          ),
        );

  const [catalog, usageLimits] = yield* Effect.all(
    [
      discoverMuseModels(settings, museEnvironment, cwd, createHost).pipe(
        Effect.scoped,
        // Startup shares the override, so the catalog keeps its 4 seconds on top of it.
        Effect.timeoutOption(resolveMuseStartupTimeoutMs(platform, museEnvironment) + 4_000),
        Effect.result,
      ),
      // `muse usage` and the poke read the Muse sign-in, so both wait for usage access.
      withUsageAccess(
        usageAccess,
        readUsage.pipe(
          Effect.filterOrElse(
            (stdout) => !isMuseUsageIdle(stdout),
            (idle) =>
              claimPoke.pipe(
                Effect.flatMap((claimed) =>
                  claimed ? pokeUsage.pipe(Effect.andThen(readUsage)) : Effect.succeed(idle),
                ),
              ),
          ),
          Effect.map((stdout) => museUsageOutputToLimits(stdout, checkedAt)),
          Effect.orElseSucceed(() => museUsageOutputToLimits("", checkedAt)),
        ),
      ),
    ],
    { concurrency: "unbounded" },
  );
  if (Result.isFailure(catalog) || Option.isNone(catalog.success)) {
    return snapshot({
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      message:
        "Muse Code SDK could not read the model catalog. Check your Muse installation and run `muse login` on this T3 server host.",
    });
  }
  const models = catalog.success.value;
  // MSP has no auth signal and serves cached models while logged out; failures surface on first turn.
  const ready = snapshot(
    {
      installed: true,
      version,
      auth: { status: "unknown" },
      ...(models.length > 0
        ? { status: "ready" }
        : {
            status: "warning",
            message:
              "Muse Code returned no models. Run `muse login` on this T3 server host and refresh its status.",
          }),
    },
    models,
  );
  return { ...ready, usageLimits };
});

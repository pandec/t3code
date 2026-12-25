#!/usr/bin/env node
/**
 * Private fork: build this host's t3 server archive from the checkout into a local release folder
 * and switch the background service to it. Versions are `<version>-pandec.<YYYYMMDD>.<n>`.
 */
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers -- The release CLI spawns builds and waits for the service switch with a deadline.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CLI_RELEASE_BASE_URL_ENV,
  CLI_RELEASE_CHECKSUMS_FILE,
  cliArchiveFileName,
  cliArchivePlatformKey,
  type CliArchivePlatformKey,
  FORK_RELEASE_PRERELEASE_ID,
} from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import {
  defaultT3Home,
  installedBackgroundService,
  serviceOwnsHome,
} from "./lib/background-service.ts";
import { resolveMacDevSigningIdentity } from "./lib/mac-dev-signing.ts";
import { loadRepoEnv } from "./lib/public-config.ts";
import { releasePackageFiles } from "./update-release-package-versions.ts";

const KEEP_RELEASES = 3;
// Covers the launcher's database backup and the new server's migrations.
const SERVICE_SWITCH_TIMEOUT_MS = 120_000;
const repoRoot = NodePath.resolve(import.meta.dirname, "..");
const t3Home = defaultT3Home();
const releaseRoot = NodePath.join(t3Home, "fork-releases");
const releaseDirPattern = new RegExp(
  `^v\\d+\\.\\d+\\.\\d+-${FORK_RELEASE_PRERELEASE_ID}\\.\\d{8}\\.(\\d+)$`,
);

// Default handlers kill Node and skip the manifest restore; forward to the step and fail it instead.
let interrupted: NodeJS.Signals | undefined;
let activeChild: NodeChildProcess.ChildProcess | undefined;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    interrupted = signal;
    activeChild?.kill(signal);
  });
}

async function run(command: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) {
  if (interrupted !== undefined) throw new Error(`Interrupted by ${interrupted}.`);
  console.log(`\n$ ${[command, ...args].join(" ")}`);
  const child = NodeChildProcess.spawn(command, args, {
    cwd: repoRoot,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  activeChild = child;
  try {
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>(
      (resolve, reject) => {
        child.once("error", reject);
        child.once("close", (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
      },
    );
    if (code !== 0 || interrupted !== undefined) {
      throw new Error(
        `${command} ${args.join(" ")} failed (${interrupted ?? signal ?? `exit ${String(code)}`}).`,
      );
    }
  } finally {
    activeChild = undefined;
  }
}

interface HostTarget {
  readonly platform: "linux" | "mac";
  readonly arch: "x64" | "arm64";
  readonly platformKey: CliArchivePlatformKey;
}

function hostTarget(hostPlatform: NodeJS.Platform, hostArch: string): HostTarget {
  const platform =
    hostPlatform === "linux" ? "linux" : hostPlatform === "darwin" ? "mac" : undefined;
  const arch = hostArch === "x64" || hostArch === "arm64" ? hostArch : undefined;
  const platformKey = cliArchivePlatformKey(hostPlatform, hostArch);
  if (platform === undefined || arch === undefined || platformKey === undefined) {
    throw new Error(`No t3 archive for ${hostPlatform}-${hostArch}.`);
  }
  return { platform, arch, platformKey };
}

function nextVersion(): string {
  const { version } = JSON.parse(
    NodeFS.readFileSync(NodePath.join(repoRoot, "apps/server/package.json"), "utf8"),
  ) as { version: string };
  const base = version.split(/[-+]/, 1)[0];
  const now = new Date();
  const date = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
  const used = NodeFS.existsSync(releaseRoot)
    ? NodeFS.readdirSync(releaseRoot)
        .filter((name) => name.includes(`-${FORK_RELEASE_PRERELEASE_ID}.${date}.`))
        .map((name) => Number(releaseDirPattern.exec(name)?.[1] ?? 0))
    : [];
  return `${base}-${FORK_RELEASE_PRERELEASE_ID}.${date}.${String(Math.max(0, ...used) + 1)}`;
}

function pinnedNodeVersion(): string {
  const { engines } = JSON.parse(
    NodeFS.readFileSync(NodePath.join(repoRoot, "package.json"), "utf8"),
  ) as { engines: { node: string } };
  return engines.node;
}

async function buildArchive(
  target: HostTarget,
  version: string,
  releaseDir: string,
  signingEnv: NodeJS.ProcessEnv,
) {
  const { platform, arch } = target;
  const resourceMonitorDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-monitor-"));
  // Archive versions come from these manifests; restore them so the checkout stays clean.
  const manifests = releasePackageFiles.map((file) => {
    const filePath = NodePath.join(repoRoot, file);
    return [filePath, NodeFS.readFileSync(filePath)] as const;
  });
  try {
    await run("node", ["scripts/update-release-package-versions.ts", version]);
    await run("vp", ["run", "--filter", "t3", "build"]);
    await run("vp", ["run", "build:resource-monitor"]);
    NodeFS.copyFileSync(
      NodePath.join(repoRoot, "native/resource-monitor/target/release/t3-resource-monitor"),
      NodePath.join(resourceMonitorDir, "t3-resource-monitor"),
    );
    // The native build accepts only the pinned Node. `vp env exec` needs the global `vp`, which
    // `pnpm run` shadows and some hosts lack.
    await run("pnpm", [
      "dlx",
      `node@runtime:${pinnedNodeVersion()}`,
      "apps/server/scripts/cli.ts",
      "build-exe",
    ]);
    await run(
      "node",
      [
        "scripts/build-cli-archive.ts",
        "--platform",
        platform,
        "--arch",
        arch,
        "--version",
        version,
        "--output-dir",
        releaseDir,
        "--resource-monitor-dir",
        resourceMonitorDir,
      ],
      signingEnv,
    );
  } finally {
    for (const [filePath, contents] of manifests) NodeFS.writeFileSync(filePath, contents);
    NodeFS.rmSync(resourceMonitorDir, { recursive: true, force: true });
  }
  const fileName = cliArchiveFileName(version, target.platformKey);
  const archivePath = NodePath.join(releaseDir, fileName);
  await run("node", [
    "scripts/smoke-cli-archive.ts",
    "--archive",
    archivePath,
    "--expect-version",
    version,
  ]);
  const digest = NodeCrypto.createHash("sha256")
    .update(NodeFS.readFileSync(archivePath))
    .digest("hex");
  NodeFS.writeFileSync(
    NodePath.join(releaseDir, CLI_RELEASE_CHECKSUMS_FILE),
    `${digest}  ${fileName}\n`,
  );
}

interface ServerRuntime {
  readonly pid?: number;
  readonly serverVersion?: string;
  readonly serviceManaged?: boolean;
}

interface ServiceUpdate {
  readonly targetVersion?: string;
  readonly status?: string;
  readonly reason?: string;
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(NodeFS.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function isAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// `t3 update` reports the restart, not whether the new server came up: another server that owns
// the T3 home leaves the service idle.
async function verifyServiceServes(version: string, restartCommand: string) {
  const runtimeFile = NodePath.join(t3Home, "userdata/server-runtime.json");
  const stateFile = NodePath.join(t3Home, "runtime/service-state.json");
  const deadline = Date.now() + SERVICE_SWITCH_TIMEOUT_MS;
  for (;;) {
    const runtime = readJson<ServerRuntime>(runtimeFile);
    const alive = isAlive(runtime?.pid);
    if (alive && runtime?.serviceManaged === true && runtime.serverVersion === version) {
      console.log(`Background service serves t3@${version}.`);
      return;
    }
    const update = readJson<{ readonly update?: ServiceUpdate }>(stateFile)?.update;
    const failed =
      update?.targetVersion === version &&
      (update.status === "failed" || update.status === "rolled-back");
    if (failed || Date.now() > deadline || interrupted !== undefined) {
      const owner =
        alive && runtime?.serviceManaged !== true
          ? ` PID ${String(runtime?.pid)} (t3@${runtime?.serverVersion ?? "unknown"}) owns ${t3Home} outside the service; stop it, then run \`${restartCommand}\`.`
          : "";
      throw new Error(
        `The background service is not serving t3@${version}${failed ? ` (update ${String(update.status)}: ${update.reason ?? "no reason"})` : ""}.${owner}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

function pruneReleases() {
  const releases = NodeFS.readdirSync(releaseRoot)
    .filter((name) => releaseDirPattern.test(name))
    .map((name) => ({ name, mtime: NodeFS.statSync(NodePath.join(releaseRoot, name)).mtimeMs }))
    .toSorted((a, b) => b.mtime - a.mtime);
  for (const { name } of releases.slice(KEEP_RELEASES)) {
    NodeFS.rmSync(NodePath.join(releaseRoot, name), { recursive: true, force: true });
  }
}

const [hostPlatform, hostArch] = await Effect.runPromise(
  Effect.all([HostProcess.Platform, HostProcess.Architecture]),
);
const target = hostTarget(hostPlatform, hostArch);
const requireService = process.env["T3CODE_REQUIRE_SERVICE"] === "1";
const requiredService = requireService ? installedBackgroundService(hostPlatform) : undefined;
if (requireService && (!requiredService || !serviceOwnsHome(requiredService, t3Home))) {
  throw new Error(`No background service installed for ${t3Home}.`);
}
// build-cli-archive needs it only at the end, after the long build.
if (target.platform === "linux" && NodeChildProcess.spawnSync("patchelf", ["--version"]).error) {
  throw new Error("patchelf is missing; install it with `sudo apt install patchelf`.");
}
const onDev = NodeChildProcess.spawnSync("git", ["merge-base", "--is-ancestor", "dev", "HEAD"], {
  cwd: repoRoot,
});
if (onDev.status !== 0)
  throw new Error("Fork releases build only from dev or a branch based on it.");
// Ad hoc signatures change every build, so macOS privacy settings would list each build as a new app.
const signingEnv: NodeJS.ProcessEnv =
  target.platform === "mac"
    ? {
        T3CODE_CLI_MAC_SIGN_IDENTITY: await Effect.runPromise(
          resolveMacDevSigningIdentity(loadRepoEnv({ repoRoot })).pipe(
            Effect.provide(NodeServices.layer),
          ),
        ),
      }
    : {};
const version = nextVersion();
const releaseDir = NodePath.join(releaseRoot, `v${version}`);
console.log(`Building t3@${version} into ${releaseDir}`);
try {
  await buildArchive(target, version, releaseDir, signingEnv);
} catch (error) {
  NodeFS.rmSync(releaseDir, { recursive: true, force: true });
  throw error;
}
// The new executable is already on this version, so `update` only moves the background service.
// --allow-downgrade covers the first switch, since `x.y.z-pandec.*` sorts below upstream `x.y.z`.
await run("apps/server/dist-exe/t3", ["update", version, "--yes", "--allow-downgrade"], {
  [CLI_RELEASE_BASE_URL_ENV]: NodeURL.pathToFileURL(releaseRoot).href,
});
const service = requiredService ?? installedBackgroundService(hostPlatform);
if (service !== undefined) {
  // `update` leaves a service that serves another home alone.
  if (requireService || service.home === t3Home) {
    await verifyServiceServes(version, service.restartCommand);
  } else {
    console.log(
      `${service.name} serves ${service.home ?? "an unknown home"}, not ${t3Home}; not verified.`,
    );
  }
}
pruneReleases();

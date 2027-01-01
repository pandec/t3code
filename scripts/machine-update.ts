#!/usr/bin/env node

// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers -- The update CLI timestamps runs, streams progress and manages child process deadlines.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { collectSshConfigAliasesFromFile } from "@t3tools/ssh/config";
import * as Effect from "effect/Effect";

import { installedBackgroundService } from "./lib/background-service.ts";
import {
  type NitroRelease,
  encodeNitroRelease,
  parseNitroRelease,
} from "./lib/nitro-release-result.ts";

const DESKTOP_FLEET = ["space-mac", "grey-mac", "ubuntu-dell"] as const;
const SERVICE_FLEET = ["hermes-coding", "brain-station"] as const;
export const FLEET = [...DESKTOP_FLEET, ...SERVICE_FLEET] as const;
// The Windows laptops are found by SSH alias, because their full names don't belong in a public repo.
type NitroMachine = `${string}-nitropc`;
export type Machine = (typeof FLEET)[number] | NitroMachine;
const FLEET_HINT = [...FLEET, "<name>-nitropc"];
export type UpdateStage =
  | "transport"
  | "preflight"
  | "checkout"
  | "pull"
  | "dependencies"
  | "build"
  | "desktop"
  | "service"
  | "ios"
  | "remote";

const PREP_STAGES = ["checkout", "pull", "dependencies"] as const;
const REMOTE_EXIT_CODES = {
  checkout: 41,
  pull: 42,
  dependencies: 43,
  desktop: 44,
  service: 47,
  build: 48,
} as const;

type RemoteStage = keyof typeof REMOTE_EXIT_CODES;

function isNitro(host: string): host is NitroMachine {
  return /^[a-z0-9][a-z0-9-]*-nitropc$/u.test(host);
}

function isMachine(host: string): host is Machine {
  return FLEET.some((machine) => machine === host) || isNitro(host);
}

function remoteSurface(target: Machine) {
  return isNitro(target) || SERVICE_FLEET.some((host) => host === target) ? "service" : "desktop";
}

function remoteStages(target: Machine): ReadonlyArray<RemoteStage> {
  return isNitro(target) ? ["build", "service"] : [...PREP_STAGES, remoteSurface(target)];
}

const REMOTE_PREFLIGHT_EXIT_CODE = 46;
const PREFLIGHT_MARKER = "__T3_PREFLIGHT_V1__";
const OUTPUT_TAIL_CHARS = 8_192;
// Names match `xcrun devicectl list devices`; Expo resolves `--device` by name.
export const LOCAL_IOS_DEVICES = {
  iphone: { label: "iPhone", name: "Bartosz Dec’s iPhone" },
  ipad: { label: "iPad", name: "Bartosz’s iPad" },
} as const;
export type LocalIosDevice = keyof typeof LOCAL_IOS_DEVICES;
const LOCAL_IOS_DEVICE_IDS = Object.keys(LOCAL_IOS_DEVICES) as ReadonlyArray<LocalIosDevice>;
const STAGE_MARKER_TAIL_CHARS = 64;
const SSH_OPTIONS = [
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=10",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=3",
] as const;
const NITRO_BUILD_SCRIPT = NodePath.join(import.meta.dirname, "nitro-release.ts");
const NITRO_SCRIPT = NodePath.join(import.meta.dirname, "nitro-update.ps1");

export interface CliOptions {
  readonly hosts: ReadonlyArray<string>;
  readonly includeLocalDesktop: boolean;
  readonly excludeLocalDesktop: boolean;
  readonly includeLocalIos: ReadonlyArray<LocalIosDevice>;
  readonly excludeLocalIos: boolean;
  readonly localMachine?: string | undefined;
  readonly dryRun: boolean;
  readonly simulatedFailures: ReadonlyArray<string>;
  readonly showFailureLogs: boolean;
  readonly help: boolean;
  readonly explicitSelection: boolean;
}

export interface SimulatedFailure {
  readonly target: Machine;
  readonly stage: Exclude<UpdateStage, "remote">;
}

export interface PreflightResult {
  readonly target: Machine;
  readonly local: boolean;
  readonly checkout?: string | undefined;
  readonly branch?: string | undefined;
  readonly dirty?: boolean | undefined;
  /** Short commit that a NitroPC runs. */
  readonly release?: string | undefined;
  readonly stage: StageResult;
  readonly logPath?: string | undefined;
  readonly hasLog?: boolean | undefined;
}

export interface PreflightDecision {
  readonly preflight: PreflightResult;
  readonly approved: boolean;
  readonly skipDetail?: string | undefined;
}

export interface SelectorState {
  readonly cursor: number;
  readonly selected: ReadonlySet<number>;
}

export type SelectorKey = "up" | "down" | "toggle" | "confirm" | "cancel" | "interrupt" | "ignore";

export interface SelectionChoice {
  readonly id: string;
  readonly target: Machine;
  readonly kind: "remote" | "local-desktop" | "local-ios";
  readonly label: string;
  readonly iosDevice?: LocalIosDevice | undefined;
}

export interface RunRequest {
  readonly target: Machine;
  readonly stage: UpdateStage;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly logPath?: string | undefined;
  readonly interactiveTerminal?: boolean | undefined;
  /** Text for the command's stdin, which is closed after it. */
  readonly stdin?: string | undefined;
  readonly onOutput?: ((chunk: string) => void) | undefined;
}

export interface CommandResult {
  readonly exitCode: number;
  readonly stdoutTail: string;
  readonly stderrTail: string;
  readonly cancelled: boolean;
  readonly error?: string | undefined;
}

export interface CommandRunner {
  readonly dryRun: boolean;
  readonly run: (request: RunRequest) => Promise<CommandResult>;
  readonly cancel: (force?: boolean) => void;
  readonly hasLog?: (path: string) => boolean;
  readonly simulatedFailure?: (target: Machine, stage: Exclude<UpdateStage, "remote">) => boolean;
}

export type StageStatus = "OK" | "FAILED" | "SKIPPED" | "CANCELLED";

export interface StageResult {
  readonly stage: UpdateStage;
  readonly status: StageStatus;
  readonly detail?: string | undefined;
  readonly tail?: string | undefined;
}

export interface TargetResult {
  readonly target: Machine;
  readonly label: string;
  readonly stages: ReadonlyArray<StageResult>;
  readonly logPath?: string | undefined;
  readonly hasLog?: boolean | undefined;
}

export interface LocalUpdatePlan {
  readonly machine: Machine;
  readonly desktop: boolean;
  readonly ios: ReadonlyArray<LocalIosDevice>;
}

export interface UpdatePlan {
  readonly remoteTargets: ReadonlyArray<Machine>;
  readonly local?: LocalUpdatePlan | undefined;
}

export interface ProgressReporter {
  readonly start: (jobId: string, label: string, stage: string) => void;
  readonly stage: (jobId: string, stage: string) => void;
  readonly finish: (jobId: string, status: "OK" | "FAILED" | "SKIPPED" | "CANCELLED") => void;
  readonly suspend: () => void;
  readonly resume: () => void;
  readonly close: () => void;
}

export interface UpdateDependencies {
  readonly runner: CommandRunner;
  readonly homeDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly pathExists: (path: string) => boolean;
  /** Whether this machine runs a background service, whose pinned runtime the desktop install skips. */
  readonly hasLocalService?: (() => boolean) | undefined;
  readonly log: (line: string) => void;
  readonly progress?: ProgressReporter | undefined;
  readonly logRoot?: string | undefined;
  readonly runId?: string | undefined;
  readonly input?: TerminalInput | undefined;
  readonly output?: TerminalOutput | undefined;
  readonly inspectPlan?:
    | ((
        plan: UpdatePlan,
        dependencies: UpdateDependencies,
      ) => Promise<ReadonlyArray<PreflightResult>>)
    | undefined;
  readonly defensiveRevalidation?: boolean | undefined;
}

export interface ExecutionResult {
  readonly results: ReadonlyArray<TargetResult>;
  readonly cancelled: boolean;
}

export interface PreparedUpdatePlan {
  readonly plan: UpdatePlan;
  readonly decisions: ReadonlyArray<PreflightDecision>;
}

export interface TerminalInput {
  readonly isTTY?: boolean | undefined;
  readonly setRawMode?: ((mode: boolean) => void) | undefined;
  readonly resume: () => void;
  readonly pause: () => void;
  readonly on: (event: "data", listener: (data: Buffer) => void) => void;
  readonly off: (event: "data", listener: (data: Buffer) => void) => void;
}

export interface TerminalOutput {
  readonly isTTY?: boolean | undefined;
  readonly write: (value: string) => void;
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- CLI exit error carrying the process exit code.
export class MachineUpdateError extends Error {
  readonly exitCode: 2 | 130;

  constructor(message: string, exitCode: 2 | 130 = 2) {
    super(message);
    this.name = "MachineUpdateError";
    this.exitCode = exitCode;
  }
}

export class CancellationController {
  private listeners = new Set<() => void>();
  cancelled = false;

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    for (const listener of this.listeners) listener();
  }

  onCancel(listener: () => void): () => void {
    if (this.cancelled) {
      listener();
      return () => undefined;
    }
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export function normalizeHostname(hostname: string): string {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/\.local$/u, "");
  // macOS appends "-<n>" to the local hostname when another device claims the same name.
  return normalized
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "")
    .replace(/-\d+$/u, "");
}

export function resolveLocalMachine(
  hostname: string,
  override?: string,
  fallbackHostnames: ReadonlyArray<string> = [],
): Machine {
  const aliases: Readonly<Record<string, Machine>> = {
    spacemac: "space-mac",
    "space-mac": "space-mac",
    greymac: "grey-mac",
    "grey-mac": "grey-mac",
    "ubuntu-dell": "ubuntu-dell",
    ubuntudell: "ubuntu-dell",
  };
  const candidates = override === undefined ? [hostname, ...fallbackHostnames] : [override];
  for (const candidate of candidates) {
    const normalized = normalizeHostname(candidate);
    const machine = Object.hasOwn(aliases, normalized) ? aliases[normalized] : undefined;
    if (machine !== undefined) return machine;
  }
  throw new MachineUpdateError(
    `Unknown local machine "${override ?? hostname}". Use --local-machine ${DESKTOP_FLEET.join("|")} to override.`,
  );
}

function readMacLocalHostname(): string | undefined {
  const result = NodeChildProcess.spawnSync("/usr/sbin/scutil", ["--get", "LocalHostName"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const hostname = result.status === 0 ? result.stdout.trim() : "";
  return hostname.length > 0 ? hostname : undefined;
}

export function getEligibleRemoteTargets(
  localMachine: Machine,
  sshAliases: ReadonlyArray<string>,
): ReadonlyArray<Machine> {
  const aliases = new Set(sshAliases);
  return [...FLEET, ...[...aliases].filter(isNitro).toSorted()].filter(
    (machine) => machine !== localMachine && aliases.has(machine),
  );
}

function readFlagValue(args: ReadonlyArray<string>, index: number, name: string): [string, number] {
  const arg = args[index]!;
  const equalsPrefix = `${name}=`;
  if (arg.startsWith(equalsPrefix)) {
    const value = arg.slice(equalsPrefix.length);
    if (value.length === 0) throw new MachineUpdateError(`${name} requires a value.`);
    return [value, index];
  }
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new MachineUpdateError(`${name} requires a value.`);
  }
  return [value, index + 1];
}

export function parseCliArgs(args: ReadonlyArray<string>): CliOptions {
  const hosts: string[] = [];
  const simulatedFailures: string[] = [];
  let includeLocalDesktop = false;
  let excludeLocalDesktop = false;
  const includeLocalIos = new Set<LocalIosDevice>();
  let excludeLocalIos = false;
  let localMachine: string | undefined;
  let dryRun = false;
  let showFailureLogs = false;
  let help = false;
  let explicitSelection = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--" && index === 0) continue;
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--include-local-desktop") {
      includeLocalDesktop = true;
      explicitSelection = true;
    } else if (arg === "--no-local-desktop") {
      excludeLocalDesktop = true;
      explicitSelection = true;
    } else if (arg === "--include-local-ios" || arg === "--include-local-ipad") {
      includeLocalIos.add(arg === "--include-local-ios" ? "iphone" : "ipad");
      explicitSelection = true;
    } else if (arg === "--no-local-ios") {
      excludeLocalIos = true;
      explicitSelection = true;
    } else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--show-failure-logs") showFailureLogs = true;
    else if (arg === "--host" || arg.startsWith("--host=")) {
      const [value, nextIndex] = readFlagValue(args, index, "--host");
      hosts.push(value);
      explicitSelection = true;
      index = nextIndex;
    } else if (arg === "--local-machine" || arg.startsWith("--local-machine=")) {
      [localMachine, index] = readFlagValue(args, index, "--local-machine");
    } else if (arg === "--fail" || arg.startsWith("--fail=")) {
      const [value, nextIndex] = readFlagValue(args, index, "--fail");
      simulatedFailures.push(value);
      index = nextIndex;
    } else throw new MachineUpdateError(`Unknown option "${arg}".`);
  }

  if (includeLocalDesktop && excludeLocalDesktop) {
    throw new MachineUpdateError(
      "--include-local-desktop and --no-local-desktop cannot be combined.",
    );
  }
  if (includeLocalIos.size > 0 && excludeLocalIos) {
    throw new MachineUpdateError(
      "--include-local-ios/--include-local-ipad and --no-local-ios cannot be combined.",
    );
  }
  if (simulatedFailures.length > 0 && !dryRun) {
    throw new MachineUpdateError("--fail may only be used with --dry-run.");
  }

  return {
    hosts,
    includeLocalDesktop,
    excludeLocalDesktop,
    includeLocalIos: LOCAL_IOS_DEVICE_IDS.filter((device) => includeLocalIos.has(device)),
    excludeLocalIos,
    localMachine,
    dryRun,
    simulatedFailures,
    showFailureLogs,
    help,
    explicitSelection,
  };
}

export function parseSimulatedFailures(
  values: ReadonlyArray<string>,
): ReadonlyArray<SimulatedFailure> {
  const stages = new Set<Exclude<UpdateStage, "remote">>([
    "transport",
    "preflight",
    "checkout",
    "pull",
    "dependencies",
    "build",
    "desktop",
    "service",
    "ios",
  ]);
  return values.map((value) => {
    const match = /^([^:]+):([^:]+)$/u.exec(value);
    const target = match?.[1];
    const stage = match?.[2];
    if (
      !target ||
      !stage ||
      !isMachine(target) ||
      !stages.has(stage as Exclude<UpdateStage, "remote">)
    ) {
      throw new MachineUpdateError(
        `Invalid --fail "${value}". Expected <${FLEET_HINT.join("|")}>:<${[...stages].join("|")}>.`,
      );
    }
    return { target, stage: stage as Exclude<UpdateStage, "remote"> };
  });
}

export function validateSimulatedFailures(
  failures: ReadonlyArray<SimulatedFailure>,
  plan: UpdatePlan,
): void {
  const remoteTargets = new Set(plan.remoteTargets);
  for (const failure of failures) {
    if (
      failure.stage in REMOTE_EXIT_CODES &&
      !remoteStages(failure.target).some((stage) => stage === failure.stage)
    ) {
      throw new MachineUpdateError(
        `Invalid --fail "${failure.target}:${failure.stage}": this target has no ${failure.stage} stage.`,
      );
    }
    if (remoteTargets.has(failure.target)) {
      if (failure.stage === "ios") {
        throw new MachineUpdateError(
          `Invalid --fail "${failure.target}:${failure.stage}": remote targets do not run iOS installs.`,
        );
      }
      continue;
    }
    if (plan.local?.machine === failure.target) {
      if (failure.stage === "transport") {
        throw new MachineUpdateError(
          `Invalid --fail "${failure.target}:${failure.stage}": the local target has no SSH transport.`,
        );
      }
      if (failure.stage === "desktop" && !plan.local.desktop) {
        throw new MachineUpdateError(
          `Invalid --fail "${failure.target}:${failure.stage}": local desktop is not selected.`,
        );
      }
      if (failure.stage === "ios" && plan.local.ios.length === 0) {
        throw new MachineUpdateError(
          `Invalid --fail "${failure.target}:${failure.stage}": local iOS is not selected.`,
        );
      }
      continue;
    }
    throw new MachineUpdateError(
      `Invalid --fail "${failure.target}:${failure.stage}": the target is not selected.`,
    );
  }
}

export function selectorKey(data: Buffer | string): SelectorKey {
  const value = typeof data === "string" ? data : data.toString("utf8");
  if (value === "") return "interrupt";
  if (value === "" || value.toLowerCase() === "q") return "cancel";
  if (value === "[A") return "up";
  if (value === "[B") return "down";
  if (value === " ") return "toggle";
  if (value === "\r" || value === "\n") return "confirm";
  return "ignore";
}

export function reduceSelector(
  state: SelectorState,
  key: SelectorKey,
  itemCount: number,
): SelectorState {
  if (itemCount === 0) return state;
  if (key === "up" || key === "down") {
    const delta = key === "up" ? -1 : 1;
    return { ...state, cursor: (state.cursor + delta + itemCount) % itemCount };
  }
  if (key === "toggle") {
    const selected = new Set(state.selected);
    if (selected.has(state.cursor)) selected.delete(state.cursor);
    else selected.add(state.cursor);
    return { ...state, selected };
  }
  return state;
}

function runRawPrompt<T>(
  input: TerminalInput,
  output: TerminalOutput,
  render: () => string,
  handle: (key: SelectorKey, raw: string) => T | undefined,
  cancelResult?: T,
  cancellation?: CancellationController,
): Promise<T> {
  if (!input.isTTY || !output.isTTY || input.setRawMode === undefined) {
    return Promise.reject(new MachineUpdateError("Interactive selection requires a TTY."));
  }

  const setRawMode = input.setRawMode.bind(input);
  return new Promise<T>((resolve, reject) => {
    let renderedLines = 0;
    let rendered = false;
    let settled = false;
    let unsubscribe: () => void = () => undefined;
    const redraw = () => {
      if (renderedLines > 0) output.write(`[${String(renderedLines)}A[J`);
      else if (rendered) output.write("\r[2K");
      const view = render();
      output.write(view);
      renderedLines = view.split("\n").length - 1;
      rendered = true;
    };
    const cleanup = () => {
      input.off("data", onData);
      unsubscribe();
      setRawMode(false);
      input.pause();
      output.write("[?25h");
    };
    const cancel = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new MachineUpdateError("Cancelled.", 130));
    };
    const onData = (data: Buffer) => {
      const raw = data.toString("utf8");
      const key = selectorKey(raw);
      if (key === "interrupt" || key === "cancel") {
        if (key === "cancel" && cancelResult !== undefined) {
          settled = true;
          cleanup();
          output.write("\n");
          resolve(cancelResult);
        } else cancel();
        return;
      }
      const result = handle(key, raw);
      if (result !== undefined) {
        settled = true;
        cleanup();
        output.write("\n");
        resolve(result);
      } else redraw();
    };

    output.write("[?25l");
    setRawMode(true);
    input.resume();
    input.on("data", onData);
    unsubscribe = cancellation?.onCancel(cancel) ?? (() => undefined);
    if (!settled) redraw();
  });
}

export function buildSelectionChoices(
  remoteTargets: ReadonlyArray<Machine>,
  localMachine: Machine,
  platform: NodeJS.Platform,
): ReadonlyArray<SelectionChoice> {
  return [
    ...remoteTargets.map((target): SelectionChoice => ({
      id: `remote:${target}`,
      target,
      kind: "remote",
      label: `${target} ${remoteSurface(target)} (remote)`,
    })),
    {
      id: "local:desktop",
      target: localMachine,
      kind: "local-desktop",
      label: `${localMachine} desktop (local)`,
    } satisfies SelectionChoice,
    ...(platform === "darwin"
      ? LOCAL_IOS_DEVICE_IDS.map((device): SelectionChoice => ({
          id: `local:${device}`,
          target: localMachine,
          kind: "local-ios",
          label: `${localMachine} ${LOCAL_IOS_DEVICES[device].label} (local)`,
          iosDevice: device,
        }))
      : []),
  ];
}

export function planFromChoices(
  choices: ReadonlyArray<SelectionChoice>,
  selectedIds: ReadonlySet<string>,
): UpdatePlan {
  const selected = choices.filter((choice) => selectedIds.has(choice.id));
  const remoteTargets = selected
    .filter((choice) => choice.kind === "remote")
    .map((choice) => choice.target);
  const localDesktop = selected.some((choice) => choice.kind === "local-desktop");
  const localIos = selected.flatMap((choice) => (choice.iosDevice ? [choice.iosDevice] : []));
  const localChoice = selected.find((choice) => choice.kind !== "remote");
  return {
    remoteTargets,
    ...(localChoice
      ? { local: { machine: localChoice.target, desktop: localDesktop, ios: localIos } }
      : {}),
  };
}

export async function selectUpdatePlan(
  choices: ReadonlyArray<SelectionChoice>,
  input: TerminalInput = process.stdin,
  output: TerminalOutput = process.stdout,
): Promise<UpdatePlan> {
  let state: SelectorState = { cursor: 0, selected: new Set() };
  const selectedIds = await runRawPrompt(
    input,
    output,
    () => {
      const rows = choices.map((choice, index) => {
        const pointer = index === state.cursor ? ">" : " ";
        const selected = state.selected.has(index) ? "[x]" : "[ ]";
        return `${pointer} ${selected} ${choice.label}`;
      });
      return [`Select updates (Space toggles, Enter confirms):`, ...rows].join("\n") + "\n";
    },
    (key) => {
      if (key === "confirm") {
        return new Set(
          choices.filter((_, index) => state.selected.has(index)).map((choice) => choice.id),
        );
      }
      state = reduceSelector(state, key, choices.length);
      return undefined;
    },
  );
  return planFromChoices(choices, selectedIds);
}

export function createExplicitPlan(
  options: CliOptions,
  localMachine: Machine,
  platform: NodeJS.Platform,
  eligibleTargets: ReadonlyArray<Machine>,
): UpdatePlan {
  const remoteTargets = validateSelectedHosts(options.hosts, eligibleTargets);
  if (options.includeLocalIos.length > 0 && platform !== "darwin") {
    throw new MachineUpdateError(
      "--include-local-ios and --include-local-ipad are only available on macOS.",
    );
  }
  const desktop = options.includeLocalDesktop;
  const ios = options.includeLocalIos;
  return {
    remoteTargets,
    ...(desktop || ios.length > 0 ? { local: { machine: localMachine, desktop, ios } } : {}),
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function remoteCheckoutScript(): ReadonlyArray<string> {
  return [
    'repo=""',
    'if [[ -n "${T3CODE_REPO:-}" && -e "$T3CODE_REPO/.git" ]]; then',
    '  repo="$T3CODE_REPO"',
    'elif [[ -e "$HOME/SynologyDrive/AIMac/repos/t3code/.git" ]]; then',
    '  repo="$HOME/SynologyDrive/AIMac/repos/t3code"',
    "elif command -v zoxide >/dev/null 2>&1; then",
    '  repo="$(zoxide query t3code 2>/dev/null || true)"',
    "fi",
    '[[ -n "$repo" && -e "$repo/.git" ]] || { printf "T3 Code checkout not found.\\n" >&2; exit 41; }',
    'cd "$repo" || exit 41',
  ];
}

export function buildRemotePreflightScript(): string {
  return [
    "set -u",
    ...remoteCheckoutScript(),
    'branch="$(git symbolic-ref --quiet --short HEAD 2>/dev/null)"',
    "branch_status=$?",
    'if [[ "$branch_status" -eq 1 ]]; then branch="DETACHED"; elif [[ "$branch_status" -ne 0 ]]; then exit 46; fi',
    'dirty="$(git status --porcelain=v1 --untracked-files=all 2>/dev/null)" || exit 46',
    `printf '\\0${PREFLIGHT_MARKER}\\0%s\\0%s\\0%s\\0' "$repo" "$branch" "$([[ -n "$dirty" ]] && printf 1 || printf 0)"`,
  ].join("\n");
}

export function buildRemoteScript(
  checkout?: string,
  expectedBranch = "dev",
  surface: "desktop" | "service" = "desktop",
): string {
  return [
    "set -u",
    'printf "__T3_STAGE__ checkout\\n"',
    ...(checkout
      ? [`repo=${shellQuote(checkout)}`, 'cd "$repo" || exit 41']
      : remoteCheckoutScript()),
    `expected=${shellQuote(expectedBranch)}`,
    'branch="$(git symbolic-ref --quiet --short HEAD 2>/dev/null)"',
    "branch_status=$?",
    'if [[ "$branch_status" -eq 1 ]]; then branch="DETACHED"; elif [[ "$branch_status" -ne 0 ]]; then exit 46; fi',
    'git_state="$(git status --porcelain=v1 --untracked-files=all)" || exit 46',
    '[[ -z "$git_state" && "$branch" == "$expected" ]] || { printf "Checkout changed after preflight.\\n" >&2; exit 46; }',
    'if [[ "$branch" != dev ]]; then',
    "  git switch dev || exit 46",
    '  branch="$(git symbolic-ref --quiet --short HEAD 2>/dev/null)" || exit 46',
    '  git_state="$(git status --porcelain=v1 --untracked-files=all)" || exit 46',
    '  [[ "$branch" == dev && -z "$git_state" ]] || { printf "Expected clean dev checkout.\\n" >&2; exit 46; }',
    "fi",
    'printf "checkout: %s\\n" "$repo"',
    'printf "__T3_STAGE__ pull\\n"',
    "git pull --ff-only || exit 42",
    'printf "__T3_STAGE__ dependencies\\n"',
    "pnpm install --frozen-lockfile --config.confirmModulesPurge=false || exit 43",
    `printf "__T3_STAGE__ ${surface}\\n"`,
    ...(surface === "service"
      ? [
          "T3CODE_REQUIRE_SERVICE=1 pnpm run release:fork || exit 47",
          // The standalone Linux launcher can still point at the previous upstream binary.
          'runtime="${T3CODE_HOME:-$HOME/.t3}/runtime"',
          'version="$(node -p \'require(process.argv[1]).activeVersion\' "$runtime/service-state.json")" || exit 47',
          '[[ "$version" =~ ^[0-9]+[.][0-9]+[.][0-9]+-pandec[.][0-9]{8}[.][0-9]+$ ]] || exit 47',
          '"$runtime/versions/$version/t3" install || exit 47',
          '[[ "$("$HOME/.local/bin/t3" --version)" == "t3 v$version" ]] || exit 47',
        ]
      : [
          "pnpm run install:desktop:dev || exit 44",
          // A background service (systemd or launchd) runs its own pinned runtime, not the desktop app.
          'if { [[ "$(uname -s)" == Linux ]] && systemctl --user cat t3code.service >/dev/null 2>&1; } ||',
          '  { [[ "$(uname -s)" == Darwin ]] && [[ -f ~/Library/LaunchAgents/com.t3tools.t3code.service.plist ]]; }; then',
          "  pnpm run release:fork || exit 44",
          "fi",
        ]),
  ].join("\n");
}

export function buildRemotePreflightCommand(target: Machine): RunRequest {
  return {
    target,
    stage: "preflight",
    command: "ssh",
    args: [
      "-n",
      ...SSH_OPTIONS,
      target,
      remoteSurface(target) === "service" ? "bash" : "zsh",
      "-lc",
      shellQuote(buildRemotePreflightScript()),
    ],
  };
}

export function buildRemoteCommand(
  target: Machine,
  logPath?: string,
  checkout?: string,
  expectedBranch = "dev",
): RunRequest {
  return {
    target,
    stage: "remote",
    command: "ssh",
    args: [
      "-n",
      ...SSH_OPTIONS,
      target,
      remoteSurface(target) === "service" ? "bash" : "zsh",
      "-lc",
      shellQuote(buildRemoteScript(checkout, expectedBranch, remoteSurface(target))),
    ],
    logPath,
  };
}

function buildNitroCommand(
  target: NitroMachine,
  stage: "preflight" | "remote",
  args: ReadonlyArray<string>,
): RunRequest {
  return {
    target,
    stage,
    command: "ssh",
    args: [
      ...SSH_OPTIONS,
      target,
      // PowerShell reads a redirected stdin into $input by itself. Reading [Console]::In as well races
      // with that and hangs about one run in ten.
      `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create(@($input) -join [char]10)) ${args.join(" ")}"`,
    ],
    stdin: NodeFS.readFileSync(NITRO_SCRIPT, "utf8"),
  };
}

export function classifyRemoteExit(
  exitCode: number,
  stages: ReadonlyArray<RemoteStage> = [...PREP_STAGES, "desktop", "service"],
) {
  if (exitCode === 0) return undefined;
  if (exitCode === 255) return "transport";
  if (exitCode === REMOTE_PREFLIGHT_EXIT_CODE) return "preflight";
  for (const stage of stages) {
    if (REMOTE_EXIT_CODES[stage] === exitCode) return stage;
  }
  return "remote";
}

function resultTail(result: CommandResult): string | undefined {
  const combined = [result.stderrTail.trim(), result.stdoutTail.trim()].filter(Boolean).join("\n");
  return combined || result.error;
}

function remoteResults(target: Machine, result: CommandResult): ReadonlyArray<StageResult> {
  const stages = remoteStages(target);
  if (result.cancelled) return [{ stage: "remote", status: "CANCELLED" }];
  const failure = classifyRemoteExit(result.exitCode, stages);
  if (failure === undefined) return stages.map((stage) => ({ stage, status: "OK" }));
  if (failure === "transport" || failure === "preflight" || failure === "remote") {
    return [
      {
        stage: failure,
        status: "FAILED",
        detail: result.error ?? `exit ${String(result.exitCode)}`,
        tail: resultTail(result),
      },
      ...stages.map((stage): StageResult => ({ stage, status: "SKIPPED" })),
    ];
  }
  const failedIndex = stages.indexOf(failure);
  return stages.map((stage, index): StageResult => ({
    stage,
    status: index < failedIndex ? "OK" : index === failedIndex ? "FAILED" : "SKIPPED",
    detail: index === failedIndex ? `exit ${String(result.exitCode)}` : undefined,
    tail: index === failedIndex ? resultTail(result) : undefined,
  }));
}

function appendTail(current: string, chunk: Buffer): string {
  const next = current + chunk.toString("utf8");
  return next.length <= OUTPUT_TAIL_CHARS ? next : next.slice(-OUTPUT_TAIL_CHARS);
}

function terminateChild(
  child: NodeChildProcess.ChildProcess,
  signal: NodeJS.Signals,
  platform: NodeJS.Platform,
): void {
  if (child.pid === undefined) return;
  try {
    if (platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // The process already exited.
    }
  }
}

export function createRealRunner(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
): CommandRunner {
  const children = new Set<NodeChildProcess.ChildProcess>();
  let cancelled = false;
  let escalationTimer: NodeJS.Timeout | undefined;

  const killChildren = (signal: NodeJS.Signals) => {
    for (const child of children) terminateChild(child, signal, platform);
  };
  const cancel = (force = false) => {
    if (force) {
      cancelled = true;
      if (escalationTimer !== undefined) clearTimeout(escalationTimer);
      killChildren("SIGKILL");
      return;
    }
    if (cancelled) return;
    cancelled = true;
    killChildren("SIGTERM");
    escalationTimer = setTimeout(() => killChildren("SIGKILL"), 2_000);
    escalationTimer.unref();
  };

  return {
    dryRun: false,
    cancel,
    hasLog: NodeFS.existsSync,
    run: (request) =>
      new Promise<CommandResult>((resolve) => {
        if (cancelled) {
          resolve({ exitCode: 130, stdoutTail: "", stderrTail: "", cancelled: true });
          return;
        }
        let stdoutTail = "";
        let stderrTail = "";
        let settled = false;
        let spawnError: string | undefined;
        let logStream: NodeFS.WriteStream | undefined;
        if (request.logPath) {
          try {
            NodeFS.mkdirSync(NodePath.dirname(request.logPath), { recursive: true, mode: 0o700 });
            const fd = NodeFS.openSync(
              request.logPath,
              NodeFS.constants.O_WRONLY |
                NodeFS.constants.O_CREAT |
                NodeFS.constants.O_APPEND |
                NodeFS.constants.O_NOFOLLOW,
              0o600,
            );
            logStream = NodeFS.createWriteStream(request.logPath, { fd, autoClose: true });
            logStream.on("error", () => undefined);
            logStream.write(
              `\n$ ${[request.command, ...request.args].map(shellQuote).join(" ")}${request.cwd ? ` (cwd: ${request.cwd})` : ""}\n`,
            );
          } catch {
            // Updating should continue even when failure logging is unavailable.
          }
        }
        const child = NodeChildProcess.spawn(request.command, request.args, {
          cwd: request.cwd,
          env,
          detached: platform !== "win32",
          stdio: request.interactiveTerminal
            ? ["inherit", "inherit", "inherit"]
            : [request.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        });
        children.add(child);
        // A command that exits early closes the pipe; its exit code tells why.
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(request.stdin);
        child.stdout?.on("data", (chunk: Buffer) => {
          stdoutTail = appendTail(stdoutTail, chunk);
          if (logStream && !logStream.write(chunk)) {
            child.stdout?.pause();
            logStream.once("drain", () => child.stdout?.resume());
          }
          request.onOutput?.(chunk.toString("utf8"));
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          stderrTail = appendTail(stderrTail, chunk);
          if (logStream && !logStream.write(chunk)) {
            child.stderr?.pause();
            logStream.once("drain", () => child.stderr?.resume());
          }
        });
        child.once("error", (error) => {
          spawnError = error.message;
          stderrTail = appendTail(stderrTail, Buffer.from(`${error.message}\n`));
          logStream?.write(`${error.message}\n`);
        });
        child.once("close", (code) => {
          if (settled) return;
          settled = true;
          children.delete(child);
          if (children.size === 0 && escalationTimer !== undefined) {
            clearTimeout(escalationTimer);
            escalationTimer = undefined;
          }
          const wasCancelled = cancelled;
          const finish = () =>
            resolve({
              exitCode: wasCancelled ? 130 : (code ?? 1),
              stdoutTail,
              stderrTail,
              cancelled: wasCancelled,
              error: spawnError,
            });
          if (logStream) logStream.end(finish);
          else finish();
        });
      }),
  };
}

function failureCode(stage: Exclude<UpdateStage, "remote">): number {
  if (stage === "transport") return 255;
  if (stage === "preflight") return 46;
  if (stage === "ios") return 45;
  return REMOTE_EXIT_CODES[stage];
}

export function createDryRunRunner(
  failures: ReadonlyArray<SimulatedFailure>,
  log: (line: string) => void = console.log,
): CommandRunner {
  const simulatedFailure = (target: Machine, stage: Exclude<UpdateStage, "remote">): boolean =>
    failures.some((failure) => failure.target === target && failure.stage === stage);
  let cancelled = false;
  return {
    dryRun: true,
    simulatedFailure,
    cancel: () => {
      cancelled = true;
    },
    run: async (request) => {
      const cwd = request.cwd === undefined ? "" : ` (cwd: ${request.cwd})`;
      log(`$ ${[request.command, ...request.args].map(shellQuote).join(" ")}${cwd}`);
      if (cancelled) {
        return { exitCode: 130, stdoutTail: "", stderrTail: "", cancelled: true };
      }
      if (request.stage === "preflight" && request.command === "ssh") {
        const failure = failures.find(
          (candidate) => candidate.target === request.target && candidate.stage === "preflight",
        );
        return {
          exitCode: failure === undefined ? 0 : failureCode(failure.stage),
          stdoutTail:
            failure === undefined
              ? ["", PREFLIGHT_MARKER, "/synthetic/t3code", "dev", "0", ""].join("\0")
              : "",
          stderrTail: failure === undefined ? "" : "Simulated preflight failure.",
          cancelled: false,
        };
      }
      if (request.stage !== "remote") {
        const failure = failures.find(
          (candidate) => candidate.target === request.target && candidate.stage === request.stage,
        );
        const syntheticStdout =
          request.command === "zoxide"
            ? "/synthetic/t3code\n"
            : request.command === "git" && request.args.includes("symbolic-ref")
              ? "dev\n"
              : request.args[0] === "ls-remote"
                ? `${"0".repeat(40)}\trefs/heads/dev\n`
                : request.args[0] === NITRO_BUILD_SCRIPT
                  ? encodeNitroRelease({
                      archive: "/synthetic/nitro.tgz",
                      digest: "0".repeat(64),
                      nodeVersion: "0.0.0",
                    })
                  : "";
        return {
          exitCode: failure === undefined ? 0 : failureCode(failure.stage),
          stdoutTail: failure === undefined ? syntheticStdout : "",
          stderrTail: failure === undefined ? "" : `Simulated ${failure.stage} failure.`,
          cancelled: false,
        };
      }
      const candidates = failures.filter(
        (candidate) => candidate.target === request.target && candidate.stage !== "ios",
      );
      const order = (failure: SimulatedFailure): number => {
        if (failure.stage === "transport") return -1;
        return remoteStages(request.target).findIndex((stage) => stage === failure.stage);
      };
      const failure = candidates.reduce<SimulatedFailure | undefined>(
        (earliest, candidate) =>
          earliest === undefined || order(candidate) < order(earliest) ? candidate : earliest,
        undefined,
      );
      return {
        exitCode: failure === undefined ? 0 : failureCode(failure.stage),
        stdoutTail: "",
        stderrTail: failure === undefined ? "" : `Simulated ${failure.stage} failure.`,
        cancelled: false,
      };
    },
  };
}

function commandFailure(stage: UpdateStage, result: CommandResult): StageResult {
  return result.cancelled
    ? { stage, status: "CANCELLED" }
    : {
        stage,
        status: "FAILED",
        detail: result.error ?? `exit ${String(result.exitCode)}`,
        tail: resultTail(result),
      };
}

async function resolveLocalCheckout(
  dependencies: UpdateDependencies,
  target: Machine,
  logPath: string | undefined,
): Promise<{ readonly checkout?: string; readonly result: StageResult }> {
  if (dependencies.runner.simulatedFailure?.(target, "checkout")) {
    const simulated = await dependencies.runner.run({
      target,
      stage: "checkout",
      command: "zoxide",
      args: ["query", "t3code"],
      logPath,
    });
    return { result: commandFailure("checkout", simulated) };
  }
  if (dependencies.runner.dryRun) {
    return {
      checkout: "/synthetic/t3code",
      result: { stage: "checkout", status: "OK" },
    };
  }
  const candidates = [
    dependencies.env.T3CODE_REPO,
    NodePath.join(dependencies.homeDir, "SynologyDrive", "AIMac", "repos", "t3code"),
  ];
  for (const candidate of candidates) {
    if (candidate && dependencies.pathExists(NodePath.join(candidate, ".git"))) {
      return { checkout: NodePath.resolve(candidate), result: { stage: "checkout", status: "OK" } };
    }
  }

  const result = await dependencies.runner.run({
    target,
    stage: "checkout",
    command: "zoxide",
    args: ["query", "t3code"],
    logPath,
  });
  const checkout = result.stdoutTail.trim();
  if (
    result.exitCode === 0 &&
    checkout.length > 0 &&
    (dependencies.runner.dryRun || dependencies.pathExists(NodePath.join(checkout, ".git")))
  ) {
    return { checkout: NodePath.resolve(checkout), result: { stage: "checkout", status: "OK" } };
  }
  const failed = commandFailure("checkout", result);
  return {
    result:
      result.exitCode === 0 && !result.cancelled
        ? {
            ...failed,
            detail:
              "T3 Code checkout not found via T3CODE_REPO, standard path, or zoxide query t3code.",
          }
        : failed,
  };
}

async function inspectLocalCheckout(
  target: Machine,
  dependencies: UpdateDependencies,
): Promise<PreflightResult> {
  const logPath = jobLogPath(dependencies, `local-${target}`);
  const checkoutResult = await resolveLocalCheckout(dependencies, target, logPath);
  if (checkoutResult.result.status !== "OK" || checkoutResult.checkout === undefined) {
    return {
      target,
      local: true,
      stage: commandFailure("preflight", {
        exitCode: 46,
        stdoutTail: "",
        stderrTail:
          checkoutResult.result.detail ?? checkoutResult.result.tail ?? "Checkout unavailable.",
        cancelled: checkoutResult.result.status === "CANCELLED",
      }),
      logPath,
      hasLog: logPath !== undefined && (dependencies.runner.hasLog?.(logPath) ?? false),
    };
  }
  const checkout = checkoutResult.checkout;
  const branchResult = await dependencies.runner.run({
    target,
    stage: "preflight",
    command: "git",
    args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
    cwd: checkout,
    logPath,
  });
  if (branchResult.cancelled || (branchResult.exitCode !== 0 && branchResult.exitCode !== 1)) {
    return {
      target,
      local: true,
      checkout,
      stage: commandFailure("preflight", branchResult),
      logPath,
      hasLog: logPath !== undefined && (dependencies.runner.hasLog?.(logPath) ?? false),
    };
  }
  const branch = branchResult.exitCode === 0 ? branchResult.stdoutTail.trim() : "DETACHED";
  const statusResult = await dependencies.runner.run({
    target,
    stage: "preflight",
    command: "git",
    args: ["status", "--porcelain=v1", "--untracked-files=all"],
    cwd: checkout,
    logPath,
  });
  if (statusResult.exitCode !== 0 || statusResult.cancelled) {
    return {
      target,
      local: true,
      checkout,
      branch,
      stage: commandFailure("preflight", statusResult),
      logPath,
      hasLog: logPath !== undefined && (dependencies.runner.hasLog?.(logPath) ?? false),
    };
  }
  const dirty = statusResult.stdoutTail.length > 0;
  return {
    target,
    local: true,
    checkout,
    branch,
    dirty,
    stage: dirty
      ? { stage: "preflight", status: "FAILED", detail: "checkout is dirty" }
      : { stage: "preflight", status: "OK", detail: branch },
    logPath,
    hasLog: logPath !== undefined && (dependencies.runner.hasLog?.(logPath) ?? false),
  };
}

function parseRemotePreflight(target: Machine, result: CommandResult): PreflightResult {
  if (result.exitCode !== 0 || result.cancelled) {
    const stage = result.exitCode === 255 && !result.cancelled ? "transport" : "preflight";
    return { target, local: false, stage: commandFailure(stage, result) };
  }
  const marker = `\0${PREFLIGHT_MARKER}\0`;
  const markerIndex = result.stdoutTail.lastIndexOf(marker);
  const fields =
    markerIndex < 0 ? [] : result.stdoutTail.slice(markerIndex + marker.length).split("\0");
  const checkout = fields[0];
  const branch = fields[1];
  const dirtyValue = fields[2];
  if (markerIndex < 0 || !checkout || !branch || (dirtyValue !== "0" && dirtyValue !== "1")) {
    return {
      target,
      local: false,
      stage: { stage: "preflight", status: "FAILED", detail: "invalid preflight response" },
    };
  }
  const dirty = dirtyValue === "1";
  return {
    target,
    local: false,
    checkout,
    branch,
    dirty,
    ...(fields[3] ? { release: fields[3] } : {}),
    stage: dirty
      ? { stage: "preflight", status: "FAILED", detail: "checkout is dirty" }
      : { stage: "preflight", status: "OK", detail: branch },
  };
}

async function inspectRemoteCheckout(
  target: Machine,
  dependencies: UpdateDependencies,
): Promise<PreflightResult> {
  const logPath = jobLogPath(dependencies, `remote-${target}`);
  const parsed = parseRemotePreflight(
    target,
    await dependencies.runner.run({
      ...(isNitro(target)
        ? buildNitroCommand(target, "preflight", ["-Mode", "Preflight"])
        : buildRemotePreflightCommand(target)),
      logPath,
    }),
  );
  return {
    ...parsed,
    logPath,
    hasLog: logPath !== undefined && (dependencies.runner.hasLog?.(logPath) ?? false),
  };
}

export async function preflightUpdatePlan(
  plan: UpdatePlan,
  dependencies: UpdateDependencies,
): Promise<ReadonlyArray<PreflightResult>> {
  const inspections: Array<Promise<PreflightResult>> = plan.remoteTargets.map((target) =>
    inspectRemoteCheckout(target, dependencies),
  );
  if (plan.local) inspections.push(inspectLocalCheckout(plan.local.machine, dependencies));
  return Promise.all(inspections);
}

function hasInteractiveTerminal(input: TerminalInput, output: TerminalOutput): boolean {
  return input.isTTY === true && output.isTTY === true && input.setRawMode !== undefined;
}

function localSurfacesLabel(plan: LocalUpdatePlan): string {
  return [
    ...(plan.desktop ? ["desktop"] : []),
    ...plan.ios.map((device) => LOCAL_IOS_DEVICES[device].label),
  ].join(" + ");
}

function selectedTargetLabel(plan: UpdatePlan, target: Machine): string {
  const local = plan.local?.machine === target ? plan.local : undefined;
  return `${target} ${local ? localSurfacesLabel(local) : remoteSurface(target)}`;
}

function preflightIssueDetail(preflight: PreflightResult): string {
  return preflight.stage.detail ?? preflight.stage.status.toLowerCase();
}

function reportPreflightIssues(
  plan: UpdatePlan,
  preflights: ReadonlyArray<PreflightResult>,
  interactive: boolean,
  log: (line: string) => void,
): void {
  const issues = preflights.flatMap((preflight): ReadonlyArray<string> => {
    const label = selectedTargetLabel(plan, preflight.target);
    if (preflight.stage.status !== "OK") {
      return [`  BLOCKED ${label} — ${preflightIssueDetail(preflight)}`];
    }
    if (preflight.branch !== "dev") {
      const branch = preflight.branch ?? "unknown";
      return interactive
        ? [`  SWITCH  ${label} — ${branch} → dev`]
        : [`  SKIP    ${label} — ${branch} (non-dev, non-TTY)`];
    }
    return [];
  });
  if (issues.length === 0) return;
  log("\nPreflight issues");
  for (const issue of issues) log(issue);
}

export async function selectBranchSwitches(
  preflights: ReadonlyArray<PreflightResult>,
  input: TerminalInput,
  output: TerminalOutput,
  cancellation?: CancellationController,
): Promise<ReadonlySet<Machine>> {
  const candidates = preflights.filter(
    (preflight) => preflight.stage.status === "OK" && preflight.branch !== "dev",
  );
  if (candidates.length === 0) return new Set();
  let state: SelectorState = { cursor: 0, selected: new Set() };
  return runRawPrompt(
    input,
    output,
    () =>
      [
        "Switch clean targets to dev? (Space toggles, Enter confirms):",
        ...candidates.map((preflight, index) => {
          const pointer = index === state.cursor ? ">" : " ";
          const selected = state.selected.has(index) ? "[x]" : "[ ]";
          return `${pointer} ${selected} ${preflight.target} (${preflight.branch} → dev)`;
        }),
      ].join("\n") + "\n",
    (key) => {
      if (key === "confirm") {
        return new Set(
          candidates
            .filter((_, index) => state.selected.has(index))
            .map((preflight) => preflight.target),
        );
      }
      state = reduceSelector(state, key, candidates.length);
      return undefined;
    },
    undefined,
    cancellation,
  );
}

export async function decidePreflights(
  preflights: ReadonlyArray<PreflightResult>,
  input: TerminalInput,
  output: TerminalOutput,
  cancellation?: CancellationController,
): Promise<ReadonlyArray<PreflightDecision>> {
  const switchable = preflights.filter(
    (preflight) => preflight.stage.status === "OK" && preflight.branch !== "dev",
  );
  const approved =
    switchable.length === 0
      ? new Set<Machine>()
      : hasInteractiveTerminal(input, output)
        ? await selectBranchSwitches(preflights, input, output, cancellation)
        : new Set<Machine>();
  return preflights.map((preflight) => {
    if (preflight.stage.status !== "OK") return { preflight, approved: false };
    if (preflight.branch === "dev" || approved.has(preflight.target)) {
      return { preflight, approved: true };
    }
    return {
      preflight,
      approved: false,
      skipDetail: hasInteractiveTerminal(input, output)
        ? "dev switch declined"
        : "non-TTY non-dev target",
    };
  });
}

function reportPartialUpdatePlan(
  plan: UpdatePlan,
  decisions: ReadonlyArray<PreflightDecision>,
  log: (line: string) => void,
): void {
  const approved = decisions.filter((decision) => decision.approved);
  const excluded = decisions.filter((decision) => !decision.approved);
  log("\nPartial update plan");
  for (const decision of approved) {
    const branchAction =
      decision.preflight.branch === "dev"
        ? ""
        : ` — switch ${decision.preflight.branch ?? "unknown"} → dev, then update`;
    log(`  RUN   ${selectedTargetLabel(plan, decision.preflight.target)}${branchAction}`);
  }
  for (const decision of excluded) {
    const detail = decision.skipDetail ?? preflightIssueDetail(decision.preflight);
    log(`  SKIP  ${selectedTargetLabel(plan, decision.preflight.target)} — ${detail}`);
  }
}

async function promptContinuePartialUpdate(
  remainingCount: number,
  input: TerminalInput,
  output: TerminalOutput,
  cancellation?: CancellationController,
): Promise<boolean> {
  const noun = remainingCount === 1 ? "environment" : "environments";
  return runRawPrompt(
    input,
    output,
    () => `Continue with the ${String(remainingCount)} remaining ${noun}? [y/N] `,
    (key, raw) => {
      if (key === "confirm") return false;
      if (raw.toLowerCase() === "y") return true;
      if (raw.toLowerCase() === "n") return false;
      return undefined;
    },
    false,
    cancellation,
  );
}

function developmentLogRoot(homeDir: string, env: NodeJS.ProcessEnv): string {
  const configuredT3Home = env.T3CODE_HOME?.trim();
  const t3Home = NodePath.resolve(configuredT3Home || NodePath.join(homeDir, ".t3"));
  return NodePath.join(t3Home, configuredT3Home ? "userdata" : "dev", "logs", "machine-update");
}

export function createDefaultDependencies(
  runner: CommandRunner,
  log: (line: string) => void = console.log,
  progress?: ProgressReporter,
): UpdateDependencies {
  const homeDir = NodeOS.homedir();
  return {
    runner,
    homeDir,
    env: process.env,
    pathExists: NodeFS.existsSync,
    log,
    progress,
    ...(runner.dryRun
      ? {}
      : {
          logRoot: developmentLogRoot(homeDir, process.env),
          runId: `${new Date().toISOString().replaceAll(/[:.]/gu, "-")}-${String(process.pid)}`,
        }),
  };
}

function jobLogPath(dependencies: UpdateDependencies, jobId: string): string | undefined {
  return dependencies.logRoot && dependencies.runId
    ? NodePath.join(dependencies.logRoot, dependencies.runId, `${jobId}.log`)
    : undefined;
}

function targetStatus(result: TargetResult): "OK" | "FAILED" | "SKIPPED" | "CANCELLED" {
  if (result.stages.some((stage) => stage.status === "CANCELLED")) return "CANCELLED";
  if (result.stages.some((stage) => stage.status === "FAILED")) return "FAILED";
  if (result.stages.length > 0 && result.stages.every((stage) => stage.status === "SKIPPED")) {
    return "SKIPPED";
  }
  return "OK";
}

export async function runRemoteTarget(
  target: Machine,
  dependencies: UpdateDependencies,
  preflight?: PreflightResult,
): Promise<TargetResult> {
  const jobId = `remote-${target}`;
  const label = `${target} ${remoteSurface(target)}`;
  const logPath = jobLogPath(dependencies, jobId);
  dependencies.progress?.start(jobId, label, "checkout");
  let stageBuffer = "";
  const request = buildRemoteCommand(target, logPath, preflight?.checkout, preflight?.branch);
  const result = await dependencies.runner.run({
    ...request,
    onOutput: (chunk) => {
      stageBuffer = (stageBuffer + chunk).slice(-STAGE_MARKER_TAIL_CHARS);
      const lines = stageBuffer.split(/[\r\n]/u);
      stageBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const stage = /^__T3_STAGE__ (checkout|pull|dependencies|desktop|service)$/u.exec(
          line,
        )?.[1];
        if (stage) dependencies.progress?.stage(jobId, stage);
      }
    },
  });
  const targetResult = {
    target,
    label,
    stages: [
      ...(preflight
        ? ([{ stage: "preflight", status: "OK" }] satisfies ReadonlyArray<StageResult>)
        : []),
      ...remoteResults(target, result),
    ],
    logPath,
    hasLog: logPath !== undefined && (dependencies.runner.hasLog?.(logPath) ?? false),
  };
  dependencies.progress?.finish(jobId, targetStatus(targetResult));
  return targetResult;
}

type NitroBuild =
  | { readonly status: "current" }
  | { readonly status: "built"; readonly revision: string; readonly release: NitroRelease }
  | { readonly status: "failed"; readonly revision?: string; readonly stage: StageResult };

/** One build serves every NitroPC in the run. Nothing is built when all of them run dev already. */
async function buildNitroRelease(
  preflights: ReadonlyArray<PreflightResult>,
  outputDir: string,
  dependencies: UpdateDependencies,
  logPath: string | undefined,
): Promise<NitroBuild> {
  // A dry run simulates failures per target, and any NitroPC's build failure fails the shared build.
  const { target } =
    preflights.find((preflight) =>
      dependencies.runner.simulatedFailure?.(preflight.target, "build"),
    ) ?? preflights[0]!;
  const request = { target, stage: "build", logPath } as const;
  const remote = await dependencies.runner.run({
    ...request,
    command: "git",
    args: ["ls-remote", "--exit-code", "origin", "refs/heads/dev"],
    cwd: import.meta.dirname,
  });
  if (remote.exitCode !== 0 || remote.cancelled) {
    return { status: "failed", stage: commandFailure("build", remote) };
  }
  const revision = remote.stdoutTail.slice(0, 40);
  if (preflights.every((preflight) => preflight.release === revision.slice(0, 8))) {
    return { status: "current" };
  }
  const build = await dependencies.runner.run({
    ...request,
    command: "node",
    args: [NITRO_BUILD_SCRIPT, "--revision", revision, "--output-dir", outputDir],
  });
  const release = parseNitroRelease(build.stdoutTail);
  if (build.exitCode !== 0 || build.cancelled || release === undefined) {
    return { status: "failed", revision, stage: commandFailure("build", build) };
  }
  return { status: "built", revision, release };
}

async function runNitroTarget(
  target: NitroMachine,
  dependencies: UpdateDependencies,
  preflight: PreflightResult,
  build: Promise<NitroBuild>,
  buildLogPath: string | undefined,
): Promise<TargetResult> {
  const jobId = `remote-${target}`;
  const label = `${target} ${remoteSurface(target)}`;
  const logPath = jobLogPath(dependencies, jobId);
  const finish = (stages: ReadonlyArray<StageResult>, path = logPath): TargetResult => {
    const result = {
      target,
      label,
      stages: [{ stage: "preflight", status: "OK" } satisfies StageResult, ...stages],
      logPath: path,
      hasLog: path !== undefined && (dependencies.runner.hasLog?.(path) ?? false),
    };
    dependencies.progress?.finish(jobId, targetStatus(result));
    return result;
  };
  dependencies.progress?.start(jobId, label, "build");
  const built = await build;
  if (
    built.status === "current" ||
    (preflight.release !== undefined && preflight.release === built.revision?.slice(0, 8))
  ) {
    return finish([
      { stage: "build", status: "SKIPPED", detail: `already runs ${preflight.release ?? "dev"}` },
      { stage: "service", status: "SKIPPED" },
    ]);
  }
  if (built.status === "failed") {
    return finish(
      [
        built.stage,
        {
          stage: "service",
          status: built.stage.status === "CANCELLED" ? "CANCELLED" : "SKIPPED",
        },
      ],
      buildLogPath,
    );
  }
  dependencies.progress?.stage(jobId, "service");
  const { archive, digest, nodeVersion } = built.release;
  const upload = await dependencies.runner.run({
    target,
    stage: "remote",
    command: "scp",
    args: [
      "-q",
      ...SSH_OPTIONS,
      archive,
      `${target}:AppData/Local/Programs/NitroDev/downloads/nitro-${built.revision.slice(0, 8)}-${digest.slice(0, 8)}.tgz`,
    ],
    logPath,
  });
  const serviceResult = (result: CommandResult): TargetResult =>
    finish([
      { stage: "build", status: "OK" },
      result.exitCode === 0 && !result.cancelled
        ? { stage: "service", status: "OK" }
        : commandFailure("service", result),
    ]);
  if (upload.exitCode !== 0 || upload.cancelled) return serviceResult(upload);
  const deploy = buildNitroCommand(target, "remote", [
    "-Mode",
    "Deploy",
    "-Revision",
    built.revision,
    "-Digest",
    digest,
    "-NodeVersion",
    nodeVersion,
  ]);
  return serviceResult(await dependencies.runner.run({ ...deploy, logPath }));
}

function remainingLocalStages(
  plan: LocalUpdatePlan,
  fromPrepIndex: number,
): ReadonlyArray<UpdateStage> {
  return [
    ...PREP_STAGES.slice(fromPrepIndex),
    ...(plan.desktop ? (["desktop"] as const) : []),
    ...(plan.ios.length > 0 ? (["ios"] as const) : []),
  ];
}

export async function runLocalTarget(
  plan: LocalUpdatePlan,
  dependencies: UpdateDependencies,
  preflight?: PreflightResult,
): Promise<TargetResult> {
  const jobId = `local-${plan.machine}`;
  const label = `${plan.machine} ${localSurfacesLabel(plan)}`;
  const logPath = jobLogPath(dependencies, jobId);
  const stages: StageResult[] = preflight
    ? [{ stage: "preflight", status: "OK" } satisfies StageResult]
    : [];
  dependencies.progress?.start(jobId, label, "checkout");

  const checkoutResult = preflight?.checkout
    ? {
        checkout: preflight.checkout,
        result: { stage: "checkout", status: "OK" } satisfies StageResult,
      }
    : await resolveLocalCheckout(dependencies, plan.machine, logPath);
  stages.push(checkoutResult.result);
  if (checkoutResult.result.status !== "OK" || checkoutResult.checkout === undefined) {
    const status = checkoutResult.result.status === "CANCELLED" ? "CANCELLED" : "SKIPPED";
    stages.push(...remainingLocalStages(plan, 1).map((stage): StageResult => ({ stage, status })));
    const result = {
      target: plan.machine,
      label,
      stages,
      logPath,
      hasLog: logPath !== undefined && (dependencies.runner.hasLog?.(logPath) ?? false),
    };
    dependencies.progress?.finish(jobId, targetStatus(result));
    return result;
  }

  const checkout = checkoutResult.checkout;
  if (preflight && dependencies.defensiveRevalidation !== false) {
    const expectedBranch = preflight.branch ?? "dev";
    const [status, branch] = await Promise.all([
      dependencies.runner.run({
        target: plan.machine,
        stage: "checkout",
        command: "git",
        args: ["status", "--porcelain=v1", "--untracked-files=all"],
        cwd: checkout,
        logPath,
      }),
      dependencies.runner.run({
        target: plan.machine,
        stage: "checkout",
        command: "git",
        args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
        cwd: checkout,
        logPath,
      }),
    ]);
    if (status.cancelled || branch.cancelled) {
      stages.push({ stage: "preflight", status: "CANCELLED" });
      stages.push(
        ...remainingLocalStages(plan, 1).map((stage): StageResult => ({
          stage,
          status: "CANCELLED",
        })),
      );
      const result = {
        target: plan.machine,
        label,
        stages,
        logPath,
        hasLog: logPath !== undefined && (dependencies.runner.hasLog?.(logPath) ?? false),
      };
      dependencies.progress?.finish(jobId, targetStatus(result));
      return result;
    }
    const branchReadable = branch.exitCode === 0 || branch.exitCode === 1;
    const actualBranch = branch.exitCode === 0 ? branch.stdoutTail.trim() : "DETACHED";
    if (
      status.exitCode !== 0 ||
      !branchReadable ||
      status.stdoutTail.length > 0 ||
      actualBranch !== expectedBranch
    ) {
      stages.push({
        stage: "preflight",
        status: "FAILED",
        detail: "checkout changed after preflight",
      });
      stages.push(
        ...remainingLocalStages(plan, 1).map((stage): StageResult => ({
          stage,
          status: "SKIPPED",
        })),
      );
      const result = {
        target: plan.machine,
        label,
        stages,
        logPath,
        hasLog: logPath !== undefined && (dependencies.runner.hasLog?.(logPath) ?? false),
      };
      dependencies.progress?.finish(jobId, targetStatus(result));
      return result;
    }
    if (actualBranch !== "dev") {
      const switched = await dependencies.runner.run({
        target: plan.machine,
        stage: "checkout",
        command: "git",
        args: ["switch", "dev"],
        cwd: checkout,
        logPath,
      });
      if (switched.exitCode !== 0 || switched.cancelled) {
        stages.push(commandFailure("preflight", switched));
        stages.push(
          ...remainingLocalStages(plan, 1).map((stage): StageResult => ({
            stage,
            status: "SKIPPED",
          })),
        );
        const result = {
          target: plan.machine,
          label,
          stages,
          logPath,
          hasLog: logPath !== undefined && (dependencies.runner.hasLog?.(logPath) ?? false),
        };
        dependencies.progress?.finish(jobId, targetStatus(result));
        return result;
      }
    }
    const cleanDev =
      actualBranch === "dev"
        ? undefined
        : await Promise.all([
            dependencies.runner.run({
              target: plan.machine,
              stage: "checkout",
              command: "git",
              args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
              cwd: checkout,
              logPath,
            }),
            dependencies.runner.run({
              target: plan.machine,
              stage: "checkout",
              command: "git",
              args: ["status", "--porcelain=v1", "--untracked-files=all"],
              cwd: checkout,
              logPath,
            }),
          ]);
    if (cleanDev?.some((result) => result.cancelled)) {
      stages.push({ stage: "preflight", status: "CANCELLED" });
      stages.push(
        ...remainingLocalStages(plan, 1).map((stage): StageResult => ({
          stage,
          status: "CANCELLED",
        })),
      );
      const result = {
        target: plan.machine,
        label,
        stages,
        logPath,
        hasLog: logPath !== undefined && (dependencies.runner.hasLog?.(logPath) ?? false),
      };
      dependencies.progress?.finish(jobId, targetStatus(result));
      return result;
    }
    if (
      cleanDev !== undefined &&
      (cleanDev[0].exitCode !== 0 ||
        cleanDev[0].stdoutTail.trim() !== "dev" ||
        cleanDev[1].exitCode !== 0 ||
        cleanDev[1].stdoutTail.length > 0)
    ) {
      stages.push({ stage: "preflight", status: "FAILED", detail: "expected clean dev checkout" });
      stages.push(
        ...remainingLocalStages(plan, 1).map((stage): StageResult => ({
          stage,
          status: "SKIPPED",
        })),
      );
      const result = {
        target: plan.machine,
        label,
        stages,
        logPath,
        hasLog: logPath !== undefined && (dependencies.runner.hasLog?.(logPath) ?? false),
      };
      dependencies.progress?.finish(jobId, targetStatus(result));
      return result;
    }
  }
  for (const [index, stage, command, args] of [
    [1, "pull", "git", ["pull", "--ff-only"]],
    [
      2,
      "dependencies",
      "pnpm",
      ["install", "--frozen-lockfile", "--config.confirmModulesPurge=false"],
    ],
  ] as const) {
    dependencies.progress?.stage(jobId, stage);
    const commandResult = await dependencies.runner.run({
      target: plan.machine,
      stage,
      command,
      args,
      cwd: checkout,
      logPath,
    });
    if (commandResult.exitCode === 0 && !commandResult.cancelled) {
      stages.push({ stage, status: "OK" });
      continue;
    }
    stages.push(commandFailure(stage, commandResult));
    const status = commandResult.cancelled ? "CANCELLED" : "SKIPPED";
    stages.push(
      ...remainingLocalStages(plan, index + 1).map((remainingStage): StageResult => ({
        stage: remainingStage,
        status,
      })),
    );
    const result = {
      target: plan.machine,
      label,
      stages,
      logPath,
      hasLog: logPath !== undefined && (dependencies.runner.hasLog?.(logPath) ?? false),
    };
    dependencies.progress?.finish(jobId, targetStatus(result));
    return result;
  }

  type Step = readonly [command: string, args: ReadonlyArray<string>];
  // A background service runs its own pinned runtime, not the desktop app, so it needs its own build.
  const desktopSteps: readonly [Step, ...Step[]] = [
    ["pnpm", ["run", "install:desktop:dev"]],
    ...(dependencies.hasLocalService?.() === true
      ? ([["pnpm", ["run", "release:fork"]]] as const)
      : []),
  ];
  // One prebuild serves every device; later installs reuse the Release build products.
  const iosSteps: readonly [Step, ...Step[]] = [
    ["pnpm", ["run", "ios:local:prebuild"]],
    ...plan.ios.map((device): Step => [
      "env",
      [`T3CODE_IOS_DEVICE=${LOCAL_IOS_DEVICES[device].name}`, "pnpm", "run", "ios:local:install"],
    ]),
  ];
  const surfaces: ReadonlyArray<readonly ["desktop" | "ios", readonly [Step, ...Step[]]]> = [
    ...(plan.desktop ? ([["desktop", desktopSteps]] as const) : []),
    ...(plan.ios.length > 0 ? ([["ios", iosSteps]] as const) : []),
  ];
  if (surfaces.length > 0) {
    dependencies.progress?.stage(jobId, surfaces.map(([stage]) => stage).join(" + "));
    // The desktop install never reads stdin, so it runs alongside the iOS build
    // instead of after it. Only iOS is handed the terminal, because Expo needs a
    // real TTY to offer its device-unlock prompt.
    const interactiveTerminal =
      plan.ios.length > 0 &&
      !dependencies.runner.dryRun &&
      dependencies.input?.isTTY === true &&
      dependencies.input.setRawMode !== undefined &&
      dependencies.output?.isTTY === true;
    if (interactiveTerminal) dependencies.progress?.suspend();
    let surfaceResults: ReadonlyArray<readonly ["desktop" | "ios", CommandResult]>;
    try {
      surfaceResults = await Promise.all(
        surfaces.map(async ([stage, [first, ...rest]]) => {
          const runStep = ([command, args]: Step) =>
            dependencies.runner.run({
              target: plan.machine,
              stage,
              command,
              args,
              cwd: checkout,
              logPath,
              ...(interactiveTerminal && stage === "ios" ? { interactiveTerminal: true } : {}),
            });
          let result = await runStep(first);
          for (const step of rest) {
            if (result.exitCode !== 0 || result.cancelled) break;
            result = await runStep(step);
          }
          return [stage, result] as const;
        }),
      );
    } finally {
      if (interactiveTerminal) {
        try {
          dependencies.input.setRawMode(false);
        } catch {
          // Expo may already have released or closed terminal input.
        }
        dependencies.progress?.resume();
      }
    }
    for (const [stage, commandResult] of surfaceResults) {
      stages.push(
        commandResult.exitCode === 0 && !commandResult.cancelled
          ? { stage, status: "OK" }
          : commandFailure(stage, commandResult),
      );
    }
  }

  const result = {
    target: plan.machine,
    label,
    stages,
    logPath,
    hasLog: logPath !== undefined && (dependencies.runner.hasLog?.(logPath) ?? false),
  };
  dependencies.progress?.finish(jobId, targetStatus(result));
  return result;
}

function cleanupLogPaths(paths: ReadonlyArray<string>): void {
  for (const path of paths) {
    try {
      NodeFS.rmSync(path, { force: true });
    } catch {
      // Failure logging is best-effort and must not change the update result.
    }
  }
  for (const runDir of new Set(paths.map(NodePath.dirname))) {
    try {
      if (NodeFS.readdirSync(runDir).length === 0) NodeFS.rmdirSync(runDir);
    } catch {
      // A concurrent cleanup or absent log directory needs no action.
    }
  }
}

function cleanupSuccessfulLogs(results: ReadonlyArray<TargetResult>): void {
  cleanupLogPaths(
    results.flatMap((result) =>
      targetStatus(result) !== "FAILED" && result.logPath ? [result.logPath] : [],
    ),
  );
}

function skippedPreflightTarget(plan: UpdatePlan, decision: PreflightDecision): TargetResult {
  const local = plan.local?.machine === decision.preflight.target ? plan.local : undefined;
  const remaining = local
    ? remainingLocalStages(local, 0)
    : remoteStages(decision.preflight.target);
  return {
    target: decision.preflight.target,
    label: selectedTargetLabel(plan, decision.preflight.target),
    logPath: decision.preflight.logPath,
    hasLog: decision.preflight.hasLog,
    stages:
      decision.preflight.stage.status === "FAILED" ||
      decision.preflight.stage.status === "CANCELLED"
        ? [
            decision.preflight.stage,
            ...remaining.map((stage): StageResult => ({ stage, status: "SKIPPED" })),
          ]
        : [
            {
              stage: "preflight",
              status: "SKIPPED",
              detail: decision.skipDetail,
            },
            ...remaining.map((stage): StageResult => ({ stage, status: "SKIPPED" })),
          ],
  };
}

export async function prepareUpdatePlan(
  plan: UpdatePlan,
  dependencies: UpdateDependencies,
  cancellation = new CancellationController(),
): Promise<PreparedUpdatePlan> {
  const unsubscribe = cancellation.onCancel(dependencies.runner.cancel);
  try {
    const preflights = await (dependencies.inspectPlan ?? preflightUpdatePlan)(plan, dependencies);
    if (cancellation.cancelled) {
      return {
        plan,
        decisions: preflights.map((preflight) => ({
          approved: false,
          preflight: {
            ...preflight,
            stage: { stage: "preflight", status: "CANCELLED" },
          },
        })),
      };
    }
    const input = dependencies.input ?? ({ isTTY: false } as TerminalInput);
    const output =
      dependencies.output ?? ({ isTTY: false, write: () => undefined } as TerminalOutput);
    reportPreflightIssues(
      plan,
      preflights,
      hasInteractiveTerminal(input, output),
      dependencies.log,
    );
    const decisions = await decidePreflights(preflights, input, output, cancellation);
    const approvedCount = decisions.filter((decision) => decision.approved).length;
    const excludedCount = decisions.length - approvedCount;
    if (hasInteractiveTerminal(input, output) && approvedCount > 0 && excludedCount > 0) {
      reportPartialUpdatePlan(plan, decisions, dependencies.log);
      if (!(await promptContinuePartialUpdate(approvedCount, input, output, cancellation))) {
        cleanupLogPaths(
          preflights.flatMap((preflight) => (preflight.logPath ? [preflight.logPath] : [])),
        );
        throw new MachineUpdateError("Cancelled before updates.", 130);
      }
    }
    return { plan, decisions };
  } finally {
    unsubscribe();
  }
}

export function buildProgressRows(
  prepared: PreparedUpdatePlan,
): ReadonlyArray<readonly [string, string]> {
  return prepared.decisions.flatMap((decision): ReadonlyArray<readonly [string, string]> => {
    if (!decision.approved) return [];
    const local = prepared.plan.local?.machine === decision.preflight.target;
    return [
      [
        `${local ? "local" : "remote"}-${decision.preflight.target}`,
        selectedTargetLabel(prepared.plan, decision.preflight.target),
      ],
    ];
  });
}

export async function executePreparedUpdatePlan(
  prepared: PreparedUpdatePlan,
  dependencies: UpdateDependencies,
  cancellation = new CancellationController(),
): Promise<ExecutionResult> {
  const { plan, decisions } = prepared;
  if (cancellation.cancelled) {
    const results = decisions.map((decision) =>
      skippedPreflightTarget(plan, {
        ...decision,
        preflight: {
          ...decision.preflight,
          stage: { stage: "preflight", status: "CANCELLED" },
        },
      }),
    );
    return { results, cancelled: true };
  }
  const unsubscribe = cancellation.onCancel(dependencies.runner.cancel);
  const nitroPreflights = decisions.flatMap(({ approved, preflight }) =>
    approved && isNitro(preflight.target) ? [preflight] : [],
  );
  const nitroLogPath = jobLogPath(dependencies, "nitro-build");
  const nitroDir =
    nitroPreflights.length === 0
      ? undefined
      : dependencies.runner.dryRun
        ? "/synthetic/nitro"
        : NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-nitro-release-"));
  try {
    const nitroBuild =
      nitroDir === undefined
        ? undefined
        : buildNitroRelease(nitroPreflights, nitroDir, dependencies, nitroLogPath);
    const byTarget = new Map(decisions.map((decision) => [decision.preflight.target, decision]));
    const jobs: Array<Promise<TargetResult>> = plan.remoteTargets.map((target) => {
      const decision = byTarget.get(target)!;
      if (!decision.approved) return Promise.resolve(skippedPreflightTarget(plan, decision));
      return isNitro(target)
        ? runNitroTarget(target, dependencies, decision.preflight, nitroBuild!, nitroLogPath)
        : runRemoteTarget(target, dependencies, decision.preflight);
    });
    if (plan.local) {
      const decision = byTarget.get(plan.local.machine)!;
      jobs.push(
        decision.approved
          ? runLocalTarget(plan.local, dependencies, decision.preflight)
          : Promise.resolve(skippedPreflightTarget(plan, decision)),
      );
    }
    const results = await Promise.all(jobs);
    cleanupSuccessfulLogs(results);
    if (nitroBuild && nitroLogPath && (await nitroBuild).status !== "failed") {
      cleanupLogPaths([nitroLogPath]);
    }
    return { results, cancelled: cancellation.cancelled };
  } catch (error) {
    dependencies.runner.cancel();
    throw error;
  } finally {
    if (nitroDir !== undefined && !dependencies.runner.dryRun) {
      NodeFS.rmSync(nitroDir, { recursive: true, force: true });
    }
    unsubscribe();
  }
}

export async function executeUpdatePlan(
  plan: UpdatePlan,
  dependencies: UpdateDependencies,
  cancellation = new CancellationController(),
): Promise<ExecutionResult> {
  const prepared = await prepareUpdatePlan(plan, dependencies, cancellation);
  return executePreparedUpdatePlan(prepared, dependencies, cancellation);
}

export function printSummary(
  results: ReadonlyArray<TargetResult>,
  log: (line: string) => void = console.log,
): void {
  log("\nSummary");
  if (results.length === 0) {
    log("No updates selected.");
    return;
  }
  for (const result of results) {
    log(result.label);
    for (const stage of result.stages) {
      log(`  ${stage.status.padEnd(9)} ${stage.stage}${stage.detail ? ` (${stage.detail})` : ""}`);
      const headline = stage.tail?.split("\n").find((line) => line.trim().length > 0);
      if (headline) log(`    ${headline.slice(0, 160)}`);
    }
    if (targetStatus(result) === "FAILED" && result.hasLog && result.logPath)
      log(`  Log: ${result.logPath}`);
  }
}

export function failureLogPaths(results: ReadonlyArray<TargetResult>): ReadonlyArray<string> {
  return results.flatMap((result) =>
    targetStatus(result) === "FAILED" && result.hasLog && result.logPath ? [result.logPath] : [],
  );
}

export function resultExitCode(execution: ExecutionResult): 0 | 1 | 130 {
  if (
    execution.cancelled ||
    execution.results.some((result) => targetStatus(result) === "CANCELLED")
  ) {
    return 130;
  }
  return execution.results.some((target) =>
    target.stages.some((stage) => stage.status === "FAILED"),
  )
    ? 1
    : 0;
}

export function validateSelectedHosts(
  hosts: ReadonlyArray<string>,
  eligibleTargets: ReadonlyArray<Machine>,
): ReadonlyArray<Machine> {
  const eligible = new Set(eligibleTargets);
  const selected: Machine[] = [];
  for (const host of hosts) {
    if (!isMachine(host)) {
      throw new MachineUpdateError(
        `Unknown fleet host "${host}". Expected one of: ${FLEET_HINT.join(", ")}.`,
      );
    }
    const target = host;
    if (!eligible.has(target)) {
      throw new MachineUpdateError(
        `Host "${target}" is not eligible: it is local or has no literal alias in ~/.ssh/config.`,
      );
    }
    if (!selected.includes(target)) selected.push(target);
  }
  return selected;
}

export function createProgressReporter(
  rows: ReadonlyArray<readonly [string, string]>,
  output: TerminalOutput,
): ProgressReporter {
  type ProgressStatus = "RUNNING" | "OK" | "FAILED" | "SKIPPED" | "CANCELLED";
  interface ProgressState {
    readonly label: string;
    readonly stage: string;
    readonly status: ProgressStatus;
  }
  const state = new Map<string, ProgressState>(
    rows.map(([id, label]) => [id, { label, stage: "waiting", status: "RUNNING" }]),
  );
  if (!output.isTTY) {
    return {
      start: (jobId, label, stage) => {
        state.set(jobId, { label, stage, status: "RUNNING" });
        output.write(`[start] ${label}: ${stage}\n`);
      },
      stage: (jobId, stage) => {
        const current = state.get(jobId);
        if (current) state.set(jobId, { ...current, stage });
      },
      finish: (jobId, status) => {
        const current = state.get(jobId);
        const label = current?.label ?? jobId;
        if (current) state.set(jobId, { ...current, status });
        output.write(`[finish] ${label}: ${status}\n`);
      },
      suspend: () => undefined,
      resume: () => undefined,
      close: () => undefined,
    };
  }

  let rendered = false;
  let suspended = false;
  let closed = false;
  const render = () => {
    if (closed || suspended) return;
    if (rendered) output.write(`[${String(rows.length)}A`);
    for (const [id, fallbackLabel] of rows) {
      const current = state.get(id);
      const label = current?.label ?? fallbackLabel;
      const status = current?.status ?? "RUNNING";
      output.write(`[2K${status} ${label} — ${status === "RUNNING" ? current?.stage : status}\n`);
    }
    rendered = true;
  };
  const clear = () => {
    if (!rendered) return;
    if (rows.length > 0) output.write(`[${String(rows.length)}A`);
    output.write("[J");
    rendered = false;
  };
  output.write("[?25l");
  render();
  return {
    start: (jobId, label, stage) => {
      state.set(jobId, { label, stage, status: "RUNNING" });
      render();
    },
    stage: (jobId, stage) => {
      const current = state.get(jobId);
      if (current) {
        state.set(jobId, { ...current, stage });
        render();
      }
    },
    finish: (jobId, status) => {
      const current = state.get(jobId);
      if (current) state.set(jobId, { ...current, status });
      render();
    },
    suspend: () => {
      if (closed || suspended) return;
      clear();
      suspended = true;
      output.write("[?25h");
    },
    resume: () => {
      if (closed || !suspended) return;
      suspended = false;
      output.write("\n[?25l");
      render();
    },
    close: () => {
      if (closed) return;
      closed = true;
      output.write("[?25h");
    },
  };
}

export function shouldPromptForFailureLogs(
  results: ReadonlyArray<TargetResult>,
  inputIsTty: boolean,
  outputIsTty: boolean,
  showFailureLogs: boolean,
): boolean {
  return !showFailureLogs && inputIsTty && outputIsTty && failureLogPaths(results).length > 0;
}

export async function promptShowFailureLogs(
  input: TerminalInput,
  output: TerminalOutput,
): Promise<boolean> {
  return runRawPrompt(
    input,
    output,
    () => "Show full logs for failed jobs? [y/N] ",
    (key, raw) => {
      if (key === "confirm") return false;
      if (raw.toLowerCase() === "y") return true;
      if (raw.toLowerCase() === "n") return false;
      return undefined;
    },
    false,
  );
}

export async function showLogs(
  paths: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  output: TerminalOutput,
): Promise<void> {
  if (paths.length === 0) return;
  const contents = paths
    .map((path) => {
      try {
        return `===== ${path} =====\n${NodeFS.readFileSync(path, "utf8")}`;
      } catch (error) {
        return `===== ${path} =====\n(unreadable: ${String(error)})`;
      }
    })
    .join("\n");
  const configuredPager = env.PAGER?.trim();
  const pager = configuredPager ? configuredPager.split(/\s+/u) : ["less", "-R"];
  const [command, ...args] = pager;
  if (!command) {
    output.write(`${contents}\n`);
    return;
  }
  const displayed = await new Promise<boolean>((resolve) => {
    const child = NodeChildProcess.spawn(command, args, {
      stdio: ["pipe", "inherit", "inherit"],
    });
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(contents);
  });
  if (!displayed) output.write(`${contents}\n`);
}

async function readSshAliases(homeDir: string): Promise<ReadonlyArray<string>> {
  return Effect.runPromise(
    collectSshConfigAliasesFromFile(
      NodePath.join(homeDir, ".ssh", "config"),
      new Set<string>(),
      homeDir,
    ).pipe(Effect.provide(NodeServices.layer)),
  );
}

export const HELP = `Usage: pnpm update:machines [options]

With no selection flags, the arrow/Space selector lists configured remote desktops and service hosts, the local desktop and, on macOS, the local iPhone and iPad. Every row starts unchecked. Any explicit selection flag defines the complete plan and suppresses the selector. All selected checkouts are inspected concurrently and dirty, uninspectable, or non-dev states are shown before mutation. A NitroPC must also be idle and reach CLIProxyAPI through Claude Code and Codex; the same check runs again after its update, and a failure rolls it back. Clean non-dev targets can be approved in one unchecked batch to switch to dev. When some selected targets are eligible and others are excluded, interactive runs ask (default No) before continuing with the eligible remainder; non-TTY runs skip non-dev targets while dirty or uninspectable targets fail.

Options:
  --host <alias>              Select a remote desktop or service host (${[...SERVICE_FLEET, "<name>-nitropc"].join(", ")}); repeatable
  --include-local-desktop     Update the desktop on this machine
  --no-local-desktop          Explicitly omit this machine's desktop
  --include-local-ios         Build and install iOS on the connected iPhone
  --include-local-ipad        Build and install iOS on the connected iPad
  --no-local-ios              Explicitly omit local iPhone and iPad
  --local-machine <name>      Override normalized hostname detection
  --dry-run                   Print synthetic commands; never spawn update processes
  --fail <target:stage>       Simulate a dry-run failure; repeatable
  --show-failure-logs         Show retained failure logs without prompting
  -h, --help                  Show help

Examples:
  pnpm update:machines
  pnpm update:machines -- --host brain-station --dry-run
  pnpm update:machines -- --host grey-mac --include-local-desktop
  pnpm update:machines -- --include-local-desktop --include-local-ios
  pnpm update:machines -- --include-local-ios --include-local-ipad
  pnpm update:machines -- --host grey-mac --dry-run --fail grey-mac:pull`;

export async function main(
  args: ReadonlyArray<string>,
  input: TerminalInput,
  output: TerminalOutput,
  platform: NodeJS.Platform,
): Promise<number> {
  const options = parseCliArgs(args);
  if (options.help) {
    output.write(`${HELP}\n`);
    return 0;
  }
  if (!input.isTTY && !options.explicitSelection) {
    throw new MachineUpdateError(
      "Non-TTY use requires --host or an explicit local desktop/iOS selection flag.",
    );
  }

  const homeDir = NodeOS.homedir();
  const hostname = NodeOS.hostname();
  const macLocalHostname =
    options.localMachine === undefined && platform === "darwin"
      ? readMacLocalHostname()
      : undefined;
  const localMachine = resolveLocalMachine(
    hostname,
    options.localMachine,
    macLocalHostname === undefined ? [] : [macLocalHostname],
  );
  const needsRemoteChoices = !options.explicitSelection || options.hosts.length > 0;
  const eligibleTargets = needsRemoteChoices
    ? getEligibleRemoteTargets(localMachine, await readSshAliases(homeDir))
    : [];
  const plan = options.explicitSelection
    ? createExplicitPlan(options, localMachine, platform, eligibleTargets)
    : await selectUpdatePlan(
        buildSelectionChoices(eligibleTargets, localMachine, platform),
        input,
        output,
      );
  const failures = parseSimulatedFailures(options.simulatedFailures);
  validateSimulatedFailures(failures, plan);

  const lineLog = (line: string) => output.write(`${line}\n`);
  const runner = options.dryRun
    ? createDryRunRunner(failures, lineLog)
    : createRealRunner(platform);
  const baseDependencies = {
    ...createDefaultDependencies(runner, lineLog),
    hasLocalService: () => installedBackgroundService(platform) !== undefined,
    input,
    output,
  };
  const cancellation = new CancellationController();
  let interrupts = 0;
  const onSigint = () => {
    interrupts += 1;
    if (interrupts === 1) cancellation.cancel();
    else runner.cancel(true);
  };
  const onTerminate = () => {
    cancellation.cancel();
    runner.cancel(true);
  };
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onTerminate);
  process.on("SIGHUP", onTerminate);
  let execution: ExecutionResult;
  let progress: ProgressReporter | undefined;
  try {
    const prepared = await prepareUpdatePlan(plan, baseDependencies, cancellation);
    progress = createProgressReporter(
      buildProgressRows(prepared),
      runner.dryRun ? { isTTY: false, write: () => undefined } : output,
    );
    execution = await executePreparedUpdatePlan(
      prepared,
      { ...baseDependencies, progress },
      cancellation,
    );
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onTerminate);
    process.off("SIGHUP", onTerminate);
    progress?.close();
  }

  printSummary(execution.results, lineLog);
  const paths = failureLogPaths(execution.results);
  const showFailureLogs =
    options.showFailureLogs ||
    (shouldPromptForFailureLogs(
      execution.results,
      Boolean(input.isTTY && input.setRawMode !== undefined),
      Boolean(output.isTTY),
      options.showFailureLogs,
    ) &&
      (await promptShowFailureLogs(input, output)));
  if (showFailureLogs) await showLogs(paths, process.env, output);
  return resultExitCode(execution);
}

if (import.meta.main) {
  Effect.runPromise(
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      return yield* Effect.promise(() =>
        main(process.argv.slice(2), process.stdin, process.stdout, platform),
      );
    }),
  ).then(
    (exitCode) => {
      process.exitCode = exitCode;
    },
    (error: unknown) => {
      const known =
        error instanceof MachineUpdateError ? error : new MachineUpdateError(String(error));
      console.error(`machine-update: ${known.message}`);
      process.exitCode = known.exitCode;
    },
  );
}

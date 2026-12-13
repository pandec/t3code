// oxlint-disable effecttsgo/node-builtin-import -- The sync scripts run Git and inspect the checkout synchronously.
// Private fork: shared helpers for the sync-upstream skill's scripts (sync-test.ts, sync-upstream.ts).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const SKILL_DIR = ".agents/skills/sync-upstream";

/** Variables that leak the host agent's setup into tests (LEDGER.md). */
export const TEST_ENV_UNSET = [
  "CLAUDE_CONFIG_DIR",
  "ELECTRON_RUN_AS_NODE",
  "ELEVENLABS_API_KEY",
  "ANTHROPIC_BASE_URL",
] as const;

export function cleanTestEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env };
  for (const name of TEST_ENV_UNSET) delete next[name];
  return next;
}

export interface CommandResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function run(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): CommandResult {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- plain CLI error, printed once by main.
export class SyncScriptError extends Error {}

export function git(cwd: string, args: ReadonlyArray<string>): CommandResult {
  return run("git", args, cwd);
}

/** Runs git and returns trimmed stdout, or throws with git's message. */
export function gitOut(cwd: string, args: ReadonlyArray<string>): string {
  const result = git(cwd, args);
  if (result.status !== 0) {
    throw new SyncScriptError(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

export function repoRoot(cwd = process.cwd()): string {
  return gitOut(cwd, ["rev-parse", "--show-toplevel"]);
}

/**
 * State and logs live in the shared Git directory: outside every working tree, so test
 * discovery, formatting and `git status` never see them, and shared by all worktrees.
 */
export function syncStateDir(root: string): string {
  const commonDir = gitOut(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const dir = NodePath.join(commonDir, "sync-upstream");
  NodeFS.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Matches `text` against `pattern`, where `*` stands for any text (including `/`). */
export function wildcardMatch(pattern: string, text: string): boolean {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`, "s").test(text);
}

export function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

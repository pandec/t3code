#!/usr/bin/env node
// Private fork: the sync-upstream skill's test runner. Runs each package's test or typecheck task
// alone, continues past failures, and compares failures with the skill's baseline-failures.tsv.
// Usage: node scripts/sync-test.ts --help
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalTimers:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  cleanTestEnv,
  formatDuration,
  git,
  gitOut,
  repoRoot,
  run,
  SKILL_DIR,
  stripAnsi,
  syncStateDir,
  SyncScriptError,
  wildcardMatch,
} from "./lib/sync-upstream.ts";

const BASELINE_FILE = `${SKILL_DIR}/baseline-failures.tsv`;
const KILL_GRACE_MS = 10_000;

export interface ParsedFailure {
  /** The test file as vitest printed it, relative to the vitest root. */
  readonly file: string;
  /** `describe > test` path; undefined when the whole file failed. */
  readonly name: string | undefined;
  readonly unhandled: boolean;
}

const FAIL_LINE =
  /^\s*FAIL\s+(?:\|[^|]*\|\s+)?(\S+?\.(?:test|spec)\.[cm]?[jt]sx?)(?:\s+\[[^\]]*\])?(?:\s+>\s+(.+?))?\s*$/;
const UNHANDLED_LINE = /This error originated in "([^"]+)" test file/;

export function parseVitestFailures(output: string): ParsedFailure[] {
  const seen = new Set<string>();
  const failures: ParsedFailure[] = [];
  const add = (failure: ParsedFailure) => {
    const key = `${failure.file}\0${failure.name ?? ""}\0${failure.unhandled}`;
    if (seen.has(key)) return;
    seen.add(key);
    failures.push(failure);
  };
  for (const line of stripAnsi(output).split(/\r?\n/)) {
    const fail = FAIL_LINE.exec(line);
    if (fail?.[1]) {
      add({ file: fail[1], name: fail[2], unhandled: false });
      continue;
    }
    const unhandled = UNHANDLED_LINE.exec(line);
    if (unhandled?.[1]) add({ file: unhandled[1], name: undefined, unhandled: true });
  }
  return failures;
}

/** The baseline ID of a failure, given its file relative to the repository root. */
export function failureId(repoFile: string, failure: ParsedFailure): string {
  if (failure.unhandled) return `${repoFile} (unhandled error)`;
  return failure.name === undefined ? repoFile : `${repoFile} > ${failure.name}`;
}

export interface BaselineRow {
  readonly id: string;
  readonly cause: string;
  readonly added: string;
  readonly proof: string;
  readonly note: string;
}

export function parseBaseline(text: string): BaselineRow[] {
  const rows: BaselineRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "" || line.startsWith("#") || line.startsWith("id\t")) continue;
    const [id = "", cause = "", added = "", proof = "", note = ""] = line.split("\t");
    if (id.trim() === "") continue;
    rows.push({ id: id.trim(), cause, added, proof, note });
  }
  return rows;
}

/** The workspace package whose directory holds `id`'s file (longest matching directory). */
export function owningPackage(id: string, packageDirs: Iterable<string>): string | undefined {
  let best: string | undefined;
  for (const dir of packageDirs) {
    if (id.startsWith(`${dir}/`) && (best === undefined || dir.length > best.length)) best = dir;
  }
  return best;
}

export interface BaselineComparison {
  readonly newFailures: ReadonlyArray<string>;
  readonly nowPassing: ReadonlyArray<BaselineRow>;
  readonly stillFailing: ReadonlyArray<{ readonly row: BaselineRow; readonly ids: string[] }>;
}

/**
 * `completedPackages` holds the packages whose run finished (passed or failed, not killed): only
 * their baseline rows can be reported as passing.
 */
export function compareWithBaseline(
  failures: ReadonlyArray<string>,
  rows: ReadonlyArray<BaselineRow>,
  packageDirs: ReadonlyArray<string>,
  completedPackages: ReadonlySet<string>,
): BaselineComparison {
  const matched = new Set<string>();
  const stillFailing: Array<{ row: BaselineRow; ids: string[] }> = [];
  const nowPassing: BaselineRow[] = [];
  for (const row of rows) {
    const ids = failures.filter((id) => wildcardMatch(row.id, id));
    for (const id of ids) matched.add(id);
    if (ids.length > 0) {
      stillFailing.push({ row, ids });
      continue;
    }
    const owner = owningPackage(row.id, packageDirs);
    if (owner !== undefined && completedPackages.has(owner)) nowPassing.push(row);
  }
  return { newFailures: failures.filter((id) => !matched.has(id)), nowPassing, stillFailing };
}

export function parseTypecheckErrors(output: string): string[] {
  return stripAnsi(output)
    .split(/\r?\n/)
    .filter((line) => /\berror TS\d+\b/.test(line))
    .map((line) => line.trim());
}

interface WorkspaceTask {
  readonly dir: string;
  readonly name: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function listWorkspaceTasks(root: string, task: string): WorkspaceTask[] {
  const result = run("vp", ["run", "--json"], root);
  if (result.status !== 0) throw new SyncScriptError(`vp run --json failed: ${result.stderr}`);
  const parsed: unknown = JSON.parse(result.stdout);
  if (!isRecord(parsed) || !isRecord(parsed.tasks) || !isRecord(parsed.packages)) {
    throw new SyncScriptError("vp run --json returned an unexpected shape");
  }
  const packages = parsed.packages;
  const tasks: WorkspaceTask[] = [];
  for (const entry of Object.values(parsed.tasks)) {
    if (!isRecord(entry) || entry.name !== task) continue;
    const dir = entry.package;
    if (typeof dir !== "string" || dir === "" || dir === ".") continue;
    const info = packages[dir];
    if (isRecord(info) && typeof info.name === "string") tasks.push({ dir, name: info.name });
  }
  return tasks.toSorted((a, b) => a.dir.localeCompare(b.dir));
}

type Outcome = "pass" | "fail" | "timeout" | "stalled";

interface TaskResult {
  readonly outcome: Outcome;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly output: string;
}

const liveGroups = new Set<number>();

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group already exited.
  }
}

function runTask(options: {
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly logPath: string;
  readonly timeoutMs: number;
  readonly stallMs: number;
}): Promise<TaskResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const log = NodeFS.createWriteStream(options.logPath);
    log.write(`$ vp ${options.args.join(" ")}  (cwd: ${options.cwd})\n`);
    const chunks: string[] = [];
    let killedFor: "timeout" | "stalled" | undefined;
    let settled = false;
    const child = NodeChildProcess.spawn("vp", options.args, {
      cwd: options.cwd,
      env: options.env,
      // Its own process group, so a timeout stops vp and everything it started, and nothing else.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pid = child.pid;
    if (pid !== undefined) liveGroups.add(pid);

    const stop = (reason: "timeout" | "stalled") => {
      if (killedFor !== undefined || pid === undefined) return;
      killedFor = reason;
      const message = `\n[sync-test] ${reason}: stopping process group ${pid}\n`;
      chunks.push(message);
      log.write(message);
      killGroup(pid, "SIGTERM");
      setTimeout(() => killGroup(pid, "SIGKILL"), KILL_GRACE_MS).unref();
    };
    const overall = setTimeout(() => stop("timeout"), options.timeoutMs);
    let stall = setTimeout(() => stop("stalled"), options.stallMs);
    const onData = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      chunks.push(text);
      log.write(text);
      clearTimeout(stall);
      stall = setTimeout(() => stop("stalled"), options.stallMs);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(overall);
      clearTimeout(stall);
      if (pid !== undefined) liveGroups.delete(pid);
      log.end();
      const outcome: Outcome = killedFor ?? (exitCode === 0 ? "pass" : "fail");
      resolve({ outcome, exitCode, durationMs: Date.now() - started, output: chunks.join("") });
    };
    child.once("error", (error) => {
      chunks.push(`${error.message}\n`);
      finish(null);
    });
    child.once("close", (code) => finish(code));
    // A grandchild outside the group can keep the pipes open after vp exits; do not wait on it.
    child.once("exit", (code) => {
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code);
      }, KILL_GRACE_MS).unref();
    });
  });
}

async function runPool<T, R>(
  items: ReadonlyArray<T>,
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next++;
      const item = items[index];
      if (item !== undefined) results[index] = await worker(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}

interface PackageRun extends TaskResult {
  readonly task: WorkspaceTask;
  readonly logPath: string;
}

function selectTasks(all: WorkspaceTask[], filters: ReadonlyArray<string>): WorkspaceTask[] {
  if (filters.length === 0) return all;
  const selected = all.filter((task) => filters.includes(task.dir) || filters.includes(task.name));
  const unknown = filters.filter((f) => !all.some((task) => task.dir === f || task.name === f));
  if (unknown.length > 0) throw new SyncScriptError(`Unknown package(s): ${unknown.join(", ")}`);
  return selected;
}

async function runAll(
  root: string,
  tasks: ReadonlyArray<WorkspaceTask>,
  taskName: "test" | "typecheck",
  options: { concurrency: number; timeoutMs: number; stallMs: number; logDir: string },
): Promise<PackageRun[]> {
  const env = cleanTestEnv(process.env);
  return runPool(tasks, options.concurrency, async (task) => {
    const logPath = NodePath.join(options.logDir, `${task.dir.replaceAll("/", "__")}.log`);
    const args =
      taskName === "typecheck"
        ? ["run", "--cache", `${task.name}#typecheck`]
        : ["run", `${task.name}#test`];
    const result = await runTask({ cwd: root, args, env, logPath, ...options });
    const label = (result.outcome === "pass" ? "pass" : result.outcome.toUpperCase()).padEnd(7);
    console.log(`  ${label} ${task.dir.padEnd(44)} ${formatDuration(result.durationMs)}`);
    return { ...result, task, logPath };
  });
}

function repoFileFor(root: string, dir: string, printed: string): string {
  // Packages whose test script points vitest at the root config print root-relative paths.
  if (NodeFS.existsSync(NodePath.join(root, dir, printed))) return `${dir}/${printed}`;
  if (NodeFS.existsSync(NodePath.join(root, printed))) return printed;
  return `${dir}/${printed}`;
}

interface CollectedFailure {
  readonly id: string;
  readonly dir: string;
  readonly repoFile: string | undefined;
}

function collectFailures(root: string, runs: ReadonlyArray<PackageRun>): CollectedFailure[] {
  const failures: CollectedFailure[] = [];
  for (const packageRun of runs) {
    const { dir } = packageRun.task;
    const parsed = parseVitestFailures(packageRun.output);
    for (const failure of parsed) {
      const repoFile = repoFileFor(root, dir, failure.file);
      failures.push({ id: failureId(repoFile, failure), dir, repoFile });
    }
    if (packageRun.outcome === "timeout" || packageRun.outcome === "stalled") {
      failures.push({ id: `${dir} (${packageRun.outcome})`, dir, repoFile: undefined });
    } else if (packageRun.outcome === "fail" && parsed.length === 0) {
      failures.push({ id: `${dir} (exit ${packageRun.exitCode})`, dir, repoFile: undefined });
    }
  }
  return failures;
}

interface CompareResult {
  readonly id: string;
  readonly atRef: "fails" | "passes" | "file absent" | "not rerun";
}

async function compareAtRef(
  root: string,
  ref: string,
  failures: ReadonlyArray<CollectedFailure>,
  tasks: ReadonlyArray<WorkspaceTask>,
  logDir: string,
  timeouts: { timeoutMs: number; stallMs: number },
): Promise<CompareResult[]> {
  const sha = gitOut(root, ["rev-parse", "--verify", `${ref}^{commit}`]);
  const parent = NodePath.dirname(root);
  const worktreeName = `${NodePath.basename(root)}-sync-compare-${sha.slice(0, 10)}`;
  const worktree = NodePath.join(parent, worktreeName);
  if (NodeFS.existsSync(worktree)) throw new SyncScriptError(`${worktree} already exists`);
  console.log(`\nComparing ${failures.length} new failure(s) at ${ref} (${sha.slice(0, 10)})`);
  console.log(`  worktree: ${worktree}`);
  gitOut(root, ["worktree", "add", "--detach", worktree, sha]);
  try {
    const install = run("vp", ["install", "--frozen-lockfile"], worktree);
    NodeFS.writeFileSync(
      NodePath.join(logDir, "compare-install.log"),
      install.stdout + install.stderr,
    );
    if (install.status !== 0)
      throw new SyncScriptError("vp install failed in the compare worktree");
    const results: CompareResult[] = [];
    const env = cleanTestEnv(process.env);
    for (const dir of new Set(failures.map((failure) => failure.dir))) {
      const task = tasks.find((candidate) => candidate.dir === dir);
      const inPackage = failures.filter((failure) => failure.dir === dir);
      const files = [...new Set(inPackage.flatMap((failure) => failure.repoFile ?? []))];
      const present = files.filter((file) => NodeFS.existsSync(NodePath.join(worktree, file)));
      if (task === undefined || present.length === 0) {
        for (const failure of inPackage) {
          results.push({ id: failure.id, atRef: failure.repoFile ? "file absent" : "not rerun" });
        }
        continue;
      }
      const rerun = await runTask({
        cwd: worktree,
        args: ["run", `${task.name}#test`, ...present.map((file) => NodePath.join(worktree, file))],
        env,
        logPath: NodePath.join(logDir, `compare__${dir.replaceAll("/", "__")}.log`),
        ...timeouts,
      });
      const failingAtRef = new Set(
        parseVitestFailures(rerun.output).map((failure) =>
          failureId(repoFileFor(worktree, dir, failure.file), failure),
        ),
      );
      for (const failure of inPackage) {
        const atRef =
          failure.repoFile === undefined
            ? "not rerun"
            : !present.includes(failure.repoFile)
              ? "file absent"
              : failingAtRef.has(failure.id)
                ? "fails"
                : "passes";
        results.push({ id: failure.id, atRef });
      }
    }
    return results;
  } finally {
    // Only ever remove the sibling worktree this run created.
    if (NodePath.dirname(worktree) === parent && worktreeName.includes("-sync-compare-")) {
      const removed = git(root, ["worktree", "remove", "--force", worktree]);
      if (removed.status !== 0)
        console.error(`  could not remove ${worktree}: ${removed.stderr.trim()}`);
    }
  }
}

function printRows(title: string, lines: ReadonlyArray<string>): void {
  console.log(`\n${title} (${lines.length})`);
  for (const line of lines) console.log(`  ${line}`);
}

function describeRow(row: BaselineRow): string {
  return `${row.id}  [${row.cause}, ${row.added}, ${row.proof}]`;
}

function makeLogDir(root: string, kind: string): string {
  const stamp = new Date().toISOString().replaceAll(":", "-");
  const dir = NodePath.join(syncStateDir(root), `${kind}-runs`, stamp);
  NodeFS.mkdirSync(dir, { recursive: true });
  return dir;
}

async function testCommand(root: string, options: CliOptions): Promise<number> {
  const all = listWorkspaceTasks(root, "test");
  const tasks = selectTasks(all, options.packages);
  const logDir = makeLogDir(root, "test");
  console.log(
    `Testing ${tasks.length} package(s), concurrency ${options.concurrency}, logs in ${logDir}`,
  );
  const runs = await runAll(root, tasks, "test", { ...options, logDir });
  const failures = collectFailures(root, runs);
  const rows = parseBaseline(NodeFS.readFileSync(NodePath.join(root, BASELINE_FILE), "utf8"));
  const completed = new Set(
    runs.filter((r) => r.outcome === "pass" || r.outcome === "fail").map((r) => r.task.dir),
  );
  const comparison = compareWithBaseline(
    failures.map((failure) => failure.id),
    rows,
    all.map((task) => task.dir),
    completed,
  );

  const newFailures = failures.filter((failure) => comparison.newFailures.includes(failure.id));
  printRows("New failures", comparison.newFailures);
  printRows("Baselines that now pass (prune candidates)", comparison.nowPassing.map(describeRow));
  printRows(
    "Baselines that still fail",
    comparison.stillFailing.map(({ row, ids }) => `${describeRow(row)}  ${ids.length} test(s)`),
  );
  const killed = runs.filter((r) => r.outcome === "timeout" || r.outcome === "stalled");
  for (const r of killed) console.log(`\n${r.task.dir} ${r.outcome}; see ${r.logPath}`);

  let compared: CompareResult[] | undefined;
  if (options.compare !== undefined && newFailures.length > 0) {
    compared = await compareAtRef(root, options.compare, newFailures, all, logDir, options);
    printRows(
      `New failures at ${options.compare}`,
      compared.map((result) => `${result.atRef.padEnd(11)} ${result.id}`),
    );
  }

  NodeFS.writeFileSync(
    NodePath.join(logDir, "summary.json"),
    `${JSON.stringify(
      {
        packages: runs.map((r) => ({
          dir: r.task.dir,
          outcome: r.outcome,
          exitCode: r.exitCode,
          durationMs: r.durationMs,
          log: r.logPath,
        })),
        ...comparison,
        compare: compared,
      },
      null,
      2,
    )}\n`,
  );
  console.log(`\nSummary: ${NodePath.join(logDir, "summary.json")}`);
  return comparison.newFailures.length > 0 ? 1 : 0;
}

async function typecheckCommand(root: string, options: CliOptions): Promise<number> {
  const tasks = selectTasks(listWorkspaceTasks(root, "typecheck"), options.packages);
  const logDir = makeLogDir(root, "typecheck");
  console.log(`Typechecking ${tasks.length} package(s), logs in ${logDir}`);
  const runs = await runAll(root, tasks, "typecheck", {
    ...options,
    // A typecheck prints nothing until it ends, so only the overall timeout applies.
    stallMs: options.timeoutMs,
    logDir,
  });
  let failed = 0;
  for (const r of runs.filter((candidate) => candidate.outcome !== "pass")) {
    failed++;
    const errors = parseTypecheckErrors(r.output);
    console.log(`\n${r.task.dir}: ${r.outcome}, ${errors.length} error(s)  (${r.logPath})`);
    const shown = errors.length > 0 ? errors : stripAnsi(r.output).trim().split("\n").slice(-15);
    for (const line of shown.slice(0, 40)) console.log(`  ${line}`);
    if (shown.length > 40) console.log(`  … ${shown.length - 40} more in the log`);
  }
  console.log(failed === 0 ? "\nEvery package typechecks." : `\n${failed} package(s) failed.`);
  return failed === 0 ? 0 : 1;
}

interface CliOptions {
  readonly packages: ReadonlyArray<string>;
  readonly concurrency: number;
  readonly timeoutMs: number;
  readonly stallMs: number;
  readonly compare: string | undefined;
}

function positiveNumber(value: string | undefined, fallback: number, flag: string): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new SyncScriptError(`${flag} needs a number`);
  return parsed;
}

async function main(argv: ReadonlyArray<string>): Promise<number> {
  const { values, positionals } = NodeUtil.parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      package: { type: "string", multiple: true },
      concurrency: { type: "string" },
      timeout: { type: "string" },
      stall: { type: "string" },
      compare: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const mode = positionals[0] ?? "test";
  if (values.help || (mode !== "test" && mode !== "typecheck")) {
    console.log(
      [
        "Usage: node scripts/sync-test.ts [test] [--package <dir|name>]... [--concurrency <n>]",
        "                                 [--timeout <min>] [--stall <min>] [--compare <ref>]",
        "       node scripts/sync-test.ts typecheck [--package <dir|name>]... [--concurrency <n>] [--timeout <min>]",
        "",
        "test: runs each package's test task with agent variables unset, compares failures with",
        `      ${BASELINE_FILE}, and with --compare reruns new failures at <ref>.`,
        "typecheck: runs each package's typecheck task to the end and lists every error.",
        "Defaults: concurrency 3 (typecheck 4), timeout 30 min per package, stall 10 min without output.",
      ].join("\n"),
    );
    return values.help ? 0 : 2;
  }
  const root = repoRoot();
  const options: CliOptions = {
    packages: values.package ?? [],
    concurrency: positiveNumber(values.concurrency, mode === "typecheck" ? 4 : 3, "--concurrency"),
    timeoutMs: positiveNumber(values.timeout, 30, "--timeout") * 60_000,
    stallMs: positiveNumber(values.stall, 10, "--stall") * 60_000,
    compare: values.compare,
  };
  return mode === "typecheck" ? typecheckCommand(root, options) : testCommand(root, options);
}

if (import.meta.main) {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      for (const pid of liveGroups) killGroup(pid, "SIGKILL");
      process.exit(130);
    });
  }
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(`sync-test: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    },
  );
}

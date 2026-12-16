#!/usr/bin/env node
// Private fork: preflight, gate and fixup helper for the sync-upstream skill. It never commits,
// pushes or moves a branch. State lives in `<git common dir>/sync-upstream/`; watchpoint and gate
// globs in `.agents/skills/sync-upstream/sync-paths.json`. Usage: node scripts/sync-upstream.ts --help
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-fetch -- The standalone sync CLI runs Git, checks registry dates and prints progress.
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

const PATHS_FILE = `${SKILL_DIR}/sync-paths.json`;
const UPSTREAM_REF = "upstream-sync/main";
const MIGRATIONS_DIR = "apps/server/src/persistence/Migrations/";
const BUDGET_FILE = "apps/server/src/provider/agentContextBudget.json";
const BUDGET_TEST = "src/provider/AgentContextBudget.test.ts";
const I18N_APPS = ["apps/web", "apps/mobile", "apps/desktop"] as const;
const FALLBACK_RELEASE_AGE_MINUTES = 1440;
const EXPECTED_REMOTES = { origin: "pandec/t3code", "upstream-sync": "pingdotgg/t3code" } as const;
const TRACKED_TIPS = ["main", "origin/main", "dev", "origin/dev", UPSTREAM_REF] as const;

export interface PathRule {
  readonly name: string;
  readonly paths: ReadonlyArray<string>;
  readonly question?: string;
  readonly run?: string;
}

export interface SyncPaths {
  readonly watchpoints: ReadonlyArray<PathRule>;
  readonly gates: ReadonlyArray<PathRule>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseRules(value: unknown, key: string): PathRule[] {
  if (!Array.isArray(value)) throw new SyncScriptError(`${PATHS_FILE}: "${key}" must be a list`);
  return value.map((entry: unknown) => {
    if (
      !isRecord(entry) ||
      typeof entry.name !== "string" ||
      !Array.isArray(entry.paths) ||
      !entry.paths.every((p: unknown) => typeof p === "string")
    ) {
      throw new SyncScriptError(`${PATHS_FILE}: each "${key}" entry needs a name and paths`);
    }
    return {
      name: entry.name,
      paths: entry.paths,
      ...(typeof entry.question === "string" ? { question: entry.question } : {}),
      ...(typeof entry.run === "string" ? { run: entry.run } : {}),
    };
  });
}

export function parseSyncPaths(text: string): SyncPaths {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new SyncScriptError(`${PATHS_FILE} must hold an object`);
  return {
    watchpoints: parseRules(parsed.watchpoints, "watchpoints"),
    gates: parseRules(parsed.gates, "gates"),
  };
}

export function filesMatching(rule: PathRule, files: ReadonlyArray<string>): string[] {
  return files.filter((file) => rule.paths.some((glob) => NodePath.matchesGlob(file, glob)));
}

export interface RuleHit {
  readonly rule: PathRule;
  readonly upstream: ReadonlyArray<string>;
  readonly fork: ReadonlyArray<string>;
}

/** Watchpoints whose paths both upstream and the fork changed. */
export function triggeredWatchpoints(
  watchpoints: ReadonlyArray<PathRule>,
  upstreamFiles: ReadonlyArray<string>,
  forkFiles: ReadonlyArray<string>,
): RuleHit[] {
  return watchpoints.flatMap((rule) => {
    const upstream = filesMatching(rule, upstreamFiles);
    const fork = filesMatching(rule, forkFiles);
    return upstream.length > 0 && fork.length > 0 ? [{ rule, upstream, fork }] : [];
  });
}

export interface GateHit {
  readonly name: string;
  readonly run: string | undefined;
  readonly because: ReadonlyArray<string>;
}

/** Conditional gates the upstream range makes necessary. */
export function requiredGates(
  gates: ReadonlyArray<PathRule>,
  upstreamFiles: ReadonlyArray<string>,
  nodeEngine: { readonly before: string | undefined; readonly after: string | undefined },
): GateHit[] {
  const hits: GateHit[] = gates.flatMap((rule) => {
    const because = filesMatching(rule, upstreamFiles);
    return because.length > 0 ? [{ name: rule.name, run: rule.run, because }] : [];
  });
  if (nodeEngine.before !== nodeEngine.after) {
    hits.push({
      name: "SEA executable",
      run: `verify the SEA build with the exact official Node ${nodeEngine.after ?? "?"}`,
      because: [`engines.node ${nodeEngine.before ?? "unset"} → ${nodeEngine.after ?? "unset"}`],
    });
  }
  return hits;
}

/** `name@version` keys of registry packages in a pnpm lockfile (every `packages:` section). */
export function parseLockfilePackages(text: string): Set<string> {
  const keys = new Set<string>();
  let inPackages = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      inPackages = line === "packages:";
      continue;
    }
    if (!inPackages) continue;
    const match = /^ {2}'?((?:@[^@/'\s]+\/)?[^@'\s]+)@(\d+\.\d+\.\d+[^':\s]*)'?:\s*$/.exec(line);
    if (match) keys.add(`${match[1]}@${match[2]}`);
  }
  return keys;
}

/** pnpm `minimumReleaseAgeExclude` semantics: a name (with `*`), optionally `@v1 || v2`. */
export function isReleaseAgeExcluded(
  name: string,
  version: string,
  excludes: ReadonlyArray<string>,
): boolean {
  return excludes.some((entry) => {
    const at = entry.lastIndexOf("@");
    const pattern = at > 0 ? entry.slice(0, at) : entry;
    const versions =
      at > 0
        ? entry
            .slice(at + 1)
            .split("||")
            .map((v) => v.trim())
        : undefined;
    return wildcardMatch(pattern, name) && (versions === undefined || versions.includes(version));
  });
}

/** Consult pnpm's effective setting only when the workspace omits the release age. */
export function parseReleaseAgeConfig(
  text: string,
  readPnpmAge?: () => string,
): { minutes: number; excludes: string[] } {
  const excludes: string[] = [];
  let minutes: number | undefined;
  let inExcludes = false;
  for (const line of text.split(/\r?\n/)) {
    const age = /^minimumReleaseAge:\s*(\d+)/.exec(line);
    if (age?.[1]) minutes = Number(age[1]);
    if (/^\S/.test(line)) {
      inExcludes = line.startsWith("minimumReleaseAgeExclude:");
      continue;
    }
    const item = inExcludes ? /^\s+-\s+["']?(.+?)["']?\s*$/.exec(line) : null;
    if (item?.[1]) excludes.push(item[1]);
  }
  if (minutes === undefined) {
    const value = readPnpmAge?.().trim() ?? "";
    if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value))) minutes = Number(value);
  }
  return { minutes: minutes ?? FALLBACK_RELEASE_AGE_MINUTES, excludes };
}

/** Measured values from vitest's `toEqual` diff in AgentContextBudget.test.ts ("+" = received). */
export function parseBudgetDiff(output: string): Record<string, number> | undefined {
  const measured: Record<string, number> = {};
  let sawReceived = false;
  for (const line of stripAnsi(output).split(/\r?\n/)) {
    const match = /^\s*([+-]?)\s*"?(\w+)"?: (\d+),?\s*$/.exec(line);
    if (!match?.[2] || match[3] === undefined) continue;
    if (match[1] === "-") continue;
    if (match[1] === "+") sawReceived = true;
    measured[match[2]] = Number(match[3]);
  }
  return sawReceived ? measured : undefined;
}

interface PhaseMark {
  readonly name: string;
  readonly at: string;
}

interface SyncState {
  readonly startedAt: string;
  readonly target: string;
  readonly oldTips: Record<string, string | null>;
  readonly stashes: ReadonlyArray<string>;
  readonly phases: PhaseMark[];
  completedAt?: string;
}

const statePath = (root: string) => NodePath.join(syncStateDir(root), "state.json");

function readState(root: string): SyncState | undefined {
  const file = statePath(root);
  if (!NodeFS.existsSync(file)) return undefined;
  const parsed: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  if (!isRecord(parsed) || typeof parsed.target !== "string" || !Array.isArray(parsed.phases)) {
    throw new SyncScriptError(`${file} is not a sync state file`);
  }
  // The file is only ever written by this script.
  return parsed as unknown as SyncState;
}

function writeState(root: string, state: SyncState): void {
  NodeFS.writeFileSync(statePath(root), `${JSON.stringify(state, null, 2)}\n`);
}

function revOrNull(root: string, ref: string): string | null {
  const result = git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return result.status === 0 ? result.stdout.trim() : null;
}

function isAncestor(root: string, ancestor: string, descendant: string): boolean {
  return git(root, ["merge-base", "--is-ancestor", ancestor, descendant]).status === 0;
}

function changedFiles(root: string, from: string, to: string): string[] {
  return gitOut(root, ["diff", "--name-only", "--no-renames", from, to])
    .split("\n")
    .filter(Boolean);
}

function stashList(root: string): string[] {
  return gitOut(root, ["stash", "list", "--format=%H %gs"]).split("\n").filter(Boolean);
}

function inProgressOperations(root: string): string[] {
  const markers = [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "REBASE_HEAD",
    "rebase-merge",
    "rebase-apply",
    "BISECT_LOG",
  ];
  return markers.filter((marker) =>
    NodeFS.existsSync(NodePath.resolve(root, gitOut(root, ["rev-parse", "--git-path", marker]))),
  );
}

function nodeEngineAt(root: string, ref: string): string | undefined {
  const result = git(root, ["show", `${ref}:package.json`]);
  if (result.status !== 0) return undefined;
  const parsed: unknown = JSON.parse(result.stdout);
  return isRecord(parsed) && isRecord(parsed.engines) && typeof parsed.engines.node === "string"
    ? parsed.engines.node
    : undefined;
}

class Checks {
  failures = 0;
  ok(label: string): void {
    console.log(`  ok    ${label}`);
  }
  fail(label: string, details: ReadonlyArray<string> = []): void {
    this.failures++;
    console.log(`  FAIL  ${label}`);
    for (const line of details) console.log(`          ${line}`);
  }
  check(condition: boolean, label: string, details: ReadonlyArray<string> = []): void {
    if (condition) this.ok(label);
    else this.fail(label, details);
  }
}

function list(title: string, items: ReadonlyArray<string>, limit = 40): void {
  console.log(`\n${title} (${items.length})`);
  for (const item of items.slice(0, limit)) console.log(`  ${item}`);
  if (items.length > limit) console.log(`  … ${items.length - limit} more`);
}

function preflight(root: string, dryRun: boolean): number {
  const checks = new Checks();
  console.log("Preflight");
  for (const [remote, expected] of Object.entries(EXPECTED_REMOTES)) {
    const url = git(root, ["remote", "get-url", remote]);
    checks.check(
      url.status === 0 && url.stdout.includes(expected),
      `remote ${remote} is ${expected}`,
      [url.stdout.trim() || "missing"],
    );
  }
  for (const branch of ["main", "dev"]) {
    checks.check(revOrNull(root, `refs/heads/${branch}`) !== null, `local branch ${branch} exists`);
  }
  const branch = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim();
  if (branch !== "dev") {
    console.log(
      `  note  checked out: ${branch || "detached HEAD"}; merge in a sibling worktree on dev`,
    );
  }
  const dirty = gitOut(root, ["status", "--porcelain"]).split("\n").filter(Boolean);
  checks.check(dirty.length === 0, "working tree is clean", dirty.slice(0, 10));
  const operations = inProgressOperations(root);
  checks.check(operations.length === 0, "no Git operation in progress", operations);
  const stashes = stashList(root);
  console.log(`  info  ${stashes.length} stash entr${stashes.length === 1 ? "y" : "ies"} recorded`);

  const startedAt = new Date().toISOString();
  const oldTips = Object.fromEntries(TRACKED_TIPS.map((ref) => [ref, revOrNull(root, ref)]));
  if (dryRun) {
    console.log("  info  --dry-run: not fetching, not writing state");
  } else {
    if (checks.failures > 0) return reportFailures(checks);
    for (const remote of ["origin", "upstream-sync"]) gitOut(root, ["fetch", "--prune", remote]);
  }
  const target = revOrNull(root, UPSTREAM_REF);
  if (target === null) throw new SyncScriptError(`${UPSTREAM_REF} is missing`);
  const oldMain = oldTips.main ?? null;
  if (oldMain === null) throw new SyncScriptError("main is missing");

  const previous = readState(root);
  if (previous && previous.completedAt === undefined) {
    console.log(`  note  the sync started ${previous.startedAt} never ran verify --pushed`);
  }
  if (!dryRun) {
    writeState(root, {
      startedAt,
      target,
      oldTips,
      stashes,
      phases: [{ name: "preflight", at: startedAt }],
    });
    console.log(`  info  state written to ${statePath(root)}`);
  }

  console.log("\nTips");
  for (const ref of TRACKED_TIPS)
    console.log(`  ${ref.padEnd(20)} ${oldTips[ref]?.slice(0, 10) ?? "missing"}`);
  console.log(
    `  ${"target".padEnd(20)} ${target.slice(0, 10)}${dryRun ? " (not pinned)" : " (pinned)"}`,
  );

  const originMain = revOrNull(root, "origin/main");
  checks.check(isAncestor(root, oldMain, target), "main is an ancestor of the target");
  if (originMain)
    checks.check(isAncestor(root, originMain, target), "origin/main is an ancestor of the target");

  const count = gitOut(root, ["rev-list", "--count", `${oldMain}..${target}`]);
  const upstreamFiles = changedFiles(root, oldMain, target);
  const mergeBase = gitOut(root, ["merge-base", "dev", target]);
  const forkFiles = changedFiles(root, mergeBase, "dev");
  console.log(
    `\nUpstream range: ${count} commit(s), ${upstreamFiles.length} file(s); fork carries ${forkFiles.length} file(s)`,
  );

  const forecast = git(root, [
    "merge-tree",
    "--write-tree",
    "--no-messages",
    "--name-only",
    "dev",
    target,
  ]);
  if (forecast.status === 0) {
    console.log("\nPredicted conflicts: none");
  } else if (forecast.status === 1) {
    const paths = [...new Set(forecast.stdout.split("\n").slice(1).filter(Boolean))];
    list(`Predicted conflicts${paths.length >= 15 ? " — broad merge" : ""}`, paths);
  } else {
    console.log(`\nPredicted conflicts: merge-tree failed (${forecast.stderr.trim()})`);
  }

  const paths = parseSyncPaths(NodeFS.readFileSync(NodePath.join(root, PATHS_FILE), "utf8"));
  const watchpoints = triggeredWatchpoints(paths.watchpoints, upstreamFiles, forkFiles);
  console.log(
    `\nWatchpoints changed on both sides (${watchpoints.length} of ${paths.watchpoints.length})`,
  );
  for (const hit of watchpoints) {
    console.log(
      `  ${hit.rule.name}: ${hit.upstream.length} upstream, ${hit.fork.length} fork file(s)`,
    );
    if (hit.rule.question) console.log(`    ${hit.rule.question}`);
  }

  const gates = requiredGates(paths.gates, upstreamFiles, {
    before: nodeEngineAt(root, oldMain),
    after: nodeEngineAt(root, target),
  });
  console.log(`\nRequired conditional gates (${gates.length})`);
  for (const gate of gates) {
    console.log(`  ${gate.name}${gate.run ? `: ${gate.run}` : ""}`);
    console.log(
      `    because ${gate.because.slice(0, 3).join(", ")}${gate.because.length > 3 ? `, +${gate.because.length - 3}` : ""}`,
    );
  }
  return reportFailures(checks);
}

function reportFailures(checks: Checks): number {
  if (checks.failures === 0) return 0;
  console.log(`\n${checks.failures} check(s) failed.`);
  return 1;
}

function phase(root: string, name: string): number {
  const state = readState(root);
  if (!state) throw new SyncScriptError("no sync state; run preflight first");
  state.phases.push({ name, at: new Date().toISOString() });
  writeState(root, state);
  console.log(`Phase "${name}" started at ${state.phases.at(-1)?.at}`);
  return 0;
}

function printDurations(state: SyncState): void {
  const now = Date.now();
  console.log("\nPhase durations");
  state.phases.forEach((mark, index) => {
    const end = state.phases[index + 1]?.at ?? state.completedAt;
    const ms = (end ? Date.parse(end) : now) - Date.parse(mark.at);
    console.log(`  ${mark.name.padEnd(24)} ${formatDuration(ms)}${end ? "" : " (running)"}`);
  });
  const total =
    (state.completedAt ? Date.parse(state.completedAt) : now) - Date.parse(state.startedAt);
  console.log(`  ${"total".padEnd(24)} ${formatDuration(total)}`);
}

function conflictMarkers(root: string): string[] {
  const staged = gitOut(root, ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"])
    .split("\0")
    .filter(Boolean);
  const hits: string[] = [];
  for (const file of staged) {
    const absolute = NodePath.join(root, file);
    if (!NodeFS.existsSync(absolute) || !NodeFS.statSync(absolute).isFile()) continue;
    const content = NodeFS.readFileSync(absolute);
    if (content.includes(0)) continue;
    content
      .toString("utf8")
      .split("\n")
      .forEach((line, index) => {
        if (/^(<<<<<<<|=======|>>>>>>>)/.test(line)) hits.push(`${file}:${index + 1}`);
      });
  }
  return hits;
}

function resolveTarget(root: string, explicit: string | undefined): string {
  const ref = explicit ?? readState(root)?.target;
  if (ref === undefined)
    throw new SyncScriptError("no pinned target; run preflight or pass --target");
  return gitOut(root, ["rev-parse", "--verify", `${ref}^{commit}`]);
}

function assertMerge(root: string, targetRef: string | undefined): number {
  const checks = new Checks();
  const target = resolveTarget(root, targetRef);
  console.log(`Merge-state assertions (target ${target.slice(0, 10)})`);
  const mergeHead = revOrNull(root, "MERGE_HEAD");
  checks.check(mergeHead !== null, "a merge is in progress");
  if (mergeHead === null) return reportFailures(checks);
  checks.check(mergeHead === target, "MERGE_HEAD is the pinned target", [
    `MERGE_HEAD ${mergeHead}`,
  ]);

  const markers = conflictMarkers(root);
  checks.check(markers.length === 0, "no conflict markers in staged files", markers.slice(0, 20));

  const unmerged = gitOut(root, ["diff", "--name-only", "--diff-filter=U"])
    .split("\n")
    .filter(Boolean);
  checks.check(unmerged.length === 0, "no unmerged paths", unmerged.slice(0, 20));

  // A clean three-way merge of package.json must match the staged file exactly.
  const merged = git(root, [
    "merge-tree",
    "--write-tree",
    "--no-messages",
    "--name-only",
    "HEAD",
    "MERGE_HEAD",
  ]);
  const [tree, ...conflicted] = merged.stdout.split("\n").filter(Boolean);
  if (tree === undefined || merged.status > 1) {
    checks.fail("root package.json: merge-tree failed", [merged.stderr.trim()]);
  } else if (conflicted.includes("package.json")) {
    console.log(
      "  note  root package.json conflicted; review: git diff --cached MERGE_HEAD -- package.json",
    );
  } else {
    const expected = gitOut(root, ["rev-parse", `${tree}:package.json`]);
    const staged = gitOut(root, ["rev-parse", ":package.json"]);
    checks.check(expected === staged, "root package.json is the clean merge of both sides", [
      `see: git diff --cached ${tree.slice(0, 10)} -- package.json`,
    ]);
  }

  const migrations = gitOut(root, [
    "diff",
    "--cached",
    "--name-status",
    "MERGE_HEAD",
    "--",
    MIGRATIONS_DIR,
  ])
    .split("\n")
    .filter(Boolean);
  checks.check(migrations.length === 0, `${MIGRATIONS_DIR} matches upstream`, migrations);
  return reportFailures(checks);
}

function verify(
  root: string,
  options: { pushed: boolean; fetch: boolean; target: string | undefined },
): number {
  const checks = new Checks();
  const state = readState(root);
  const target = resolveTarget(root, options.target);
  console.log(`Verify (target ${target.slice(0, 10)})`);
  const parents = gitOut(root, ["rev-list", "--parents", "-n", "1", "dev"]).split(" ").length - 1;
  checks.check(parents === 2, "dev's tip is a merge commit (two parents)", [
    `${parents} parent(s)`,
  ]);
  checks.check(isAncestor(root, target, "dev"), "the target is merged into dev");
  const operations = inProgressOperations(root);
  checks.check(operations.length === 0, "no Git operation in progress", operations);
  const dirty = gitOut(root, ["status", "--porcelain"]).split("\n").filter(Boolean);
  checks.check(dirty.length === 0, "working tree is clean", dirty.slice(0, 10));
  if (state) {
    const now = stashList(root);
    const same =
      now.length === state.stashes.length && now.every((entry, i) => entry === state.stashes[i]);
    checks.check(same, "stash list unchanged since preflight", [
      `${state.stashes.length} → ${now.length} entries`,
    ]);
  } else {
    console.log("  note  no sync state; stash list not compared");
  }

  if (options.pushed) {
    if (options.fetch) gitOut(root, ["fetch", "--prune", "origin"]);
    const tip = (ref: string) => revOrNull(root, ref);
    checks.check(tip("dev") === tip("origin/dev"), "dev equals origin/dev");
    checks.check(tip("main") === target, "main is the target");
    checks.check(tip("origin/main") === target, "origin/main is the target");
    const upstream = tip(UPSTREAM_REF);
    if (upstream && upstream !== target) {
      const ahead = gitOut(root, ["rev-list", "--count", `${target}..${upstream}`]);
      console.log(`  note  ${UPSTREAM_REF} is ${ahead} commit(s) past the target (next sync)`);
    }
  }

  if (state) {
    if (options.pushed && checks.failures === 0 && options.fetch) {
      state.completedAt = new Date().toISOString();
      writeState(root, state);
    }
    printDurations(state);
  }
  return reportFailures(checks);
}

function fixBudget(root: string): number {
  console.log("\nagentContextBudget.json");
  const server = NodePath.join(root, "apps/server");
  const env = cleanTestEnv(process.env);
  const first = run("vp", ["test", "run", BUDGET_TEST], server, env);
  if (first.status === 0) {
    console.log("  matches the measured values");
    return 0;
  }
  const output = first.stdout + first.stderr;
  const measured = parseBudgetDiff(output);
  const file = NodePath.join(root, BUDGET_FILE);
  const current: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  if (!measured || !isRecord(current) || Object.keys(current).some((key) => !(key in measured))) {
    console.log("  the test failed without a readable budget diff; output tail:");
    for (const line of stripAnsi(output).trim().split("\n").slice(-20)) console.log(`    ${line}`);
    return 1;
  }
  for (const [key, value] of Object.entries(measured)) {
    if (current[key] !== value) console.log(`  ${key}: ${String(current[key])} → ${value}`);
  }
  const ordered = Object.fromEntries(Object.keys(current).map((key) => [key, measured[key]]));
  NodeFS.writeFileSync(file, `${JSON.stringify(ordered, null, 2)}\n`);
  const second = run("vp", ["test", "run", BUDGET_TEST], server, env);
  console.log(
    second.status === 0
      ? "  regenerated; the test passes"
      : "  regenerated, but the test still fails",
  );
  console.log("  Raised values need the evals that cover the text (evals/README.md).");
  return second.status === 0 ? 0 : 1;
}

function fixI18n(root: string): number {
  console.log("\ni18n catalogs");
  let failed = 0;
  for (const app of I18N_APPS) {
    const result = run("vp", ["run", "i18n:generate"], NodePath.join(root, app));
    console.log(`  ${result.status === 0 ? "ok  " : "FAIL"}  ${app}: i18n:generate`);
    if (result.status !== 0) {
      failed++;
      for (const line of stripAnsi(result.stdout + result.stderr)
        .trim()
        .split("\n")
        .slice(-10)) {
        console.log(`        ${line}`);
      }
    }
  }
  const catalogs = I18N_APPS.map((app) => `${app}/src/i18n/translations`);
  const fmt = run("vp", ["fmt", ...catalogs], root);
  console.log(`  ${fmt.status === 0 ? "ok  " : "FAIL"}  vp fmt ${catalogs.join(" ")}`);
  const check = run("vp", ["run", "i18n:check"], root);
  console.log(`  ${check.status === 0 ? "ok  " : "FAIL"}  i18n:check`);
  if (check.status !== 0) {
    for (const line of stripAnsi(check.stdout + check.stderr)
      .trim()
      .split("\n")
      .slice(-15)) {
      console.log(`        ${line}`);
    }
  }
  return failed > 0 || fmt.status !== 0 || check.status !== 0 ? 1 : 0;
}

async function publishedAt(name: string, version: string): Promise<number | undefined> {
  const response = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2f")}`);
  if (!response.ok) return undefined;
  const body: unknown = await response.json();
  const time = isRecord(body) && isRecord(body.time) ? body.time[version] : undefined;
  return typeof time === "string" ? Date.parse(time) : undefined;
}

async function listReleaseAge(root: string, base: string): Promise<number> {
  const config = parseReleaseAgeConfig(
    NodeFS.readFileSync(NodePath.join(root, "pnpm-workspace.yaml"), "utf8"),
    () => {
      try {
        const result = run("pnpm", ["config", "get", "minimumReleaseAge"], root);
        return result.status === 0 ? result.stdout : "";
      } catch {
        return "";
      }
    },
  );
  console.log(
    `\nLockfile packages inside the ${config.minutes}-minute release-age window (new since ${base})`,
  );
  const current = parseLockfilePackages(
    NodeFS.readFileSync(NodePath.join(root, "pnpm-lock.yaml"), "utf8"),
  );
  const before = parseLockfilePackages(gitOut(root, ["show", `${base}:pnpm-lock.yaml`]));
  const added = [...current].filter((key) => !before.has(key));
  const cutoff = Date.now() - config.minutes * 60_000;
  const rows: string[] = [];
  let missing = 0;
  let next = 0;
  const lane = async () => {
    while (next < added.length) {
      const key = added[next++] ?? "";
      const at = key.lastIndexOf("@");
      const name = key.slice(0, at);
      const version = key.slice(at + 1);
      const published = await publishedAt(name, version).catch(() => undefined);
      if (published === undefined) {
        rows.push(`?        ${key} (publish time unavailable)`);
      } else if (published > cutoff) {
        const excluded = isReleaseAgeExcluded(name, version, config.excludes);
        if (!excluded) missing++;
        rows.push(
          `${excluded ? "excluded" : "ADD     "} ${key} (published ${new Date(published).toISOString()})`,
        );
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, lane));
  console.log(`  ${added.length} new package version(s) checked`);
  if (rows.length === 0) console.log("  none inside the window");
  for (const row of rows.toSorted()) console.log(`  ${row}`);
  if (missing > 0) console.log(`  Add the ADD rows to minimumReleaseAgeExclude, as upstream does.`);
  return 0;
}

async function fixups(root: string, pieces: ReadonlyArray<string>, base: string): Promise<number> {
  const all = ["budget", "i18n", "release-age"];
  const unknown = pieces.filter((piece) => !all.includes(piece));
  if (unknown.length > 0) throw new SyncScriptError(`Unknown fixup(s): ${unknown.join(", ")}`);
  const selected = pieces.length > 0 ? pieces : all;
  let status = 0;
  if (selected.includes("budget")) status |= fixBudget(root);
  if (selected.includes("i18n")) status |= fixI18n(root);
  if (selected.includes("release-age")) status |= await listReleaseAge(root, base);
  console.log("\nNothing was committed; review `git diff`.");
  return status;
}

const USAGE = `Usage:
  node scripts/sync-upstream.ts preflight [--dry-run]
  node scripts/sync-upstream.ts phase <name>
  node scripts/sync-upstream.ts assert [--target <ref>]
  node scripts/sync-upstream.ts verify [--pushed] [--no-fetch] [--target <ref>]
  node scripts/sync-upstream.ts fixups [budget] [i18n] [release-age] [--base <ref>]`;

async function main(argv: ReadonlyArray<string>): Promise<number> {
  const { values, positionals } = NodeUtil.parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      "dry-run": { type: "boolean" },
      pushed: { type: "boolean" },
      "no-fetch": { type: "boolean" },
      target: { type: "string" },
      base: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;
  const root = repoRoot();
  switch (command) {
    case "preflight":
      return preflight(root, values["dry-run"] ?? false);
    case "phase":
      if (!rest[0]) break;
      return phase(root, rest.join(" "));
    case "assert":
      return assertMerge(root, values.target);
    case "verify":
      return verify(root, {
        pushed: values.pushed ?? false,
        fetch: !(values["no-fetch"] ?? false),
        target: values.target,
      });
    case "fixups":
      return fixups(root, rest, values.base ?? "HEAD");
  }
  console.log(USAGE);
  return values.help ? 0 : 2;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(`sync-upstream: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    },
  );
}

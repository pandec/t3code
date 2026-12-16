// oxlint-disable effecttsgo/node-builtin-import -- reads the committed sync-paths.json.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";

import {
  isReleaseAgeExcluded,
  parseBudgetDiff,
  parseLockfilePackages,
  parseReleaseAgeConfig,
  parseSyncPaths,
  requiredGates,
  triggeredWatchpoints,
} from "./sync-upstream.ts";

const syncPaths = parseSyncPaths(
  NodeFS.readFileSync(
    NodePath.join(import.meta.dirname, "../.agents/skills/sync-upstream/sync-paths.json"),
    "utf8",
  ),
);

it("triggers a watchpoint only when upstream and the fork both changed its paths", () => {
  const hits = triggeredWatchpoints(
    syncPaths.watchpoints,
    ["apps/server/src/storageCleanup.ts", "apps/server/src/usage/UsageService.ts"],
    ["apps/server/src/usage/scanCache.ts", "README.md"],
  );
  assert.deepStrictEqual(
    hits.map((hit) => [hit.rule.name, hit.upstream, hit.fork]),
    [["usage", ["apps/server/src/usage/UsageService.ts"], ["apps/server/src/usage/scanCache.ts"]]],
  );
});

it("derives conditional gates from upstream paths and the Node engine", () => {
  const names = (files: string[], before = "26.13.1", after = before) =>
    requiredGates(syncPaths.gates, files, { before, after }).map((gate) => gate.name);
  assert.deepStrictEqual(names(["apps/web/src/main.tsx"]), []);
  assert.deepStrictEqual(names(["apps/mobile/modules/t3-terminal/ios/Terminal.swift"]), [
    "lint:mobile",
  ]);
  assert.deepStrictEqual(names(["patches/electron-updater@6.8.9.patch"]), [
    "lint:mobile",
    "desktop build and smoke",
  ]);
  assert.deepStrictEqual(names(["apps/server/src/mcp/McpGateway.ts"]), [
    "MCP tool audit (SKILL step 5.5)",
  ]);
  assert.deepStrictEqual(names(["apps/server/src/persistence/Migrations/070_X.ts"]), [
    "migrations",
  ]);
  assert.deepStrictEqual(names(["apps/mobile-nitro/src/App.tsx"]), ["mobile-nitro"]);
  assert.deepStrictEqual(names(["package.json"], "26.13.1", "26.14.0"), ["SEA executable"]);
});

it("lists registry packages from every lockfile packages section", () => {
  const lockfile = [
    "---",
    "packages:",
    "",
    "  '@pnpm/exe@12.14.0':",
    "    resolution: {integrity: sha512-x}",
    "snapshots:",
    "  ignored@1.0.0:",
    "---",
    "packages:",
    "  '@scope/name@1.2.3-beta.4':",
    "  plain@4.5.6:",
    "  '@pierre/words@file:apps/web/deps/words.tgz':",
  ].join("\n");
  assert.deepStrictEqual(
    [...parseLockfilePackages(lockfile)],
    ["@pnpm/exe@12.14.0", "@scope/name@1.2.3-beta.4", "plain@4.5.6"],
  );
});

it("applies minimumReleaseAgeExclude entries like pnpm", () => {
  const config = parseReleaseAgeConfig(
    [
      "minimumReleaseAge: 2880",
      "minimumReleaseAgeExclude:",
      "  - tinybench@6.2.5",
      '  - "@effect/tsgo-*@0.67.1"',
      "  - webpack",
      "  - nx@21.6.5 || 21.6.6",
      "other: true",
      "  - not-an-exclude",
    ].join("\n"),
  );
  assert.strictEqual(config.minutes, 2880);
  assert.strictEqual(config.excludes.length, 4);
  const excluded = (name: string, version: string) =>
    isReleaseAgeExcluded(name, version, config.excludes);
  assert.isTrue(excluded("tinybench", "6.2.5"));
  assert.isFalse(excluded("tinybench", "6.2.6"));
  assert.isTrue(excluded("@effect/tsgo-darwin-arm64", "0.67.1"));
  assert.isTrue(excluded("webpack", "9.9.9"));
  assert.isTrue(excluded("nx", "21.6.6"));
  assert.isFalse(excluded("not-an-exclude", "1.0.0"));
});

it("uses pnpm's effective release age only when the workspace omits it", () => {
  const workspace = "packages:\n  - apps/*";
  const readAge = () => "2880\n";
  assert.strictEqual(parseReleaseAgeConfig(workspace, readAge).minutes, 2880);
  assert.strictEqual(parseReleaseAgeConfig("minimumReleaseAge: 0", readAge).minutes, 0);
  assert.strictEqual(parseReleaseAgeConfig(workspace, () => "0").minutes, 0);
  assert.strictEqual(parseReleaseAgeConfig(workspace, () => "undefined").minutes, 1440);
  assert.strictEqual(parseReleaseAgeConfig(workspace, () => "").minutes, 1440);
});

it("reads measured budget values from vitest's toEqual diff", () => {
  const output = [
    "- Expected",
    "+ Received",
    "",
    "  {",
    '-   "claudeSystemAppendBytes": 6431,',
    '+   "claudeSystemAppendBytes": 6500,',
    '    "codexAdditionalContextBytes": 8019,',
    '    "mcpToolListJsonBytes": 74477,',
    "  }",
  ].join("\n");
  assert.deepStrictEqual(parseBudgetDiff(output), {
    claudeSystemAppendBytes: 6500,
    codexAdditionalContextBytes: 8019,
    mcpToolListJsonBytes: 74477,
  });
  assert.isUndefined(parseBudgetDiff("Tests  1 failed"));
});

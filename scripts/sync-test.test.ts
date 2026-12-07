import { assert, it } from "@effect/vitest";

import {
  compareWithBaseline,
  failureId,
  parseBaseline,
  parseTypecheckErrors,
  parseVitestFailures,
} from "./sync-test.ts";

it("parses failing test IDs from vitest output, with project labels, colors and unhandled errors", () => {
  const output = [
    " \u001b[31mFAIL\u001b[39m  src/storageCleanup.test.ts > storage cleanup > aggregates expired artifacts",
    " FAIL  |browser (chromium)| src/components/ChatView.browser.test.tsx > opens the panel",
    " FAIL  |unit| src/state/a.test.ts > a > b",
    " FAIL  |unit| src/state/a.test.ts > a > b",
    " FAIL  src/broken.test.ts [ src/broken.test.ts ]",
    "     × aggregates expired artifacts 87ms",
    'This error originated in "src/preview/LoopbackTunnel.test.ts" test file.',
  ].join("\n");
  const ids = parseVitestFailures(output).map((failure) =>
    failureId(`pkg/${failure.file}`, failure),
  );
  assert.deepStrictEqual(ids, [
    "pkg/src/storageCleanup.test.ts > storage cleanup > aggregates expired artifacts",
    "pkg/src/components/ChatView.browser.test.tsx > opens the panel",
    "pkg/src/state/a.test.ts > a > b",
    "pkg/src/broken.test.ts",
    "pkg/src/preview/LoopbackTunnel.test.ts (unhandled error)",
  ]);
});

it("splits failures into new, still-failing baselines and baselines to prune", () => {
  const rows = parseBaseline(
    [
      "# comment",
      "id\tcause\tadded\tproof\tnote",
      "apps/server/src/a.test.ts > *flaky*\ttiming\t2026-12-01\thost\t",
      "apps/server/src/b.test.ts > gone\tapfs-case\t2026-11-01\tupstream\tremoved",
      "apps/web/src/c.test.ts > skipped package\ttiming\t2026-11-01\thost\t",
      "apps/mobile-nitro/src/d.test.ts > nitro\ttiming\t2026-11-01\thost\t",
    ].join("\n"),
  );
  assert.strictEqual(rows.length, 4);
  assert.strictEqual(rows[1]?.note, "removed");

  const result = compareWithBaseline(
    [
      "apps/server/src/a.test.ts > suite > a flaky case",
      "apps/server/src/a.test.ts > suite > a real regression",
      "apps/server (exit 1)",
    ],
    rows,
    ["apps/server", "apps/web", "apps/mobile", "apps/mobile-nitro"],
    // apps/web timed out, so its baseline row proves nothing; apps/mobile ran but owns no row.
    new Set(["apps/server", "apps/mobile"]),
  );
  assert.deepStrictEqual(result.newFailures, [
    "apps/server/src/a.test.ts > suite > a real regression",
    "apps/server (exit 1)",
  ]);
  assert.deepStrictEqual(
    result.stillFailing.map(({ row, ids }) => [row.id, ids.length]),
    [["apps/server/src/a.test.ts > *flaky*", 1]],
  );
  assert.deepStrictEqual(
    result.nowPassing.map((row) => row.id),
    ["apps/server/src/b.test.ts > gone"],
  );
});

it("collects every TypeScript error line", () => {
  const output = [
    "src/a.ts:3:7 - error TS2322: Type 'string' is not assignable to type 'number'.",
    "  3 const x: number = 'a';",
    "src/b.ts(1,1): error TS2589: Type instantiation is excessively deep.",
  ].join("\n");
  assert.deepStrictEqual(parseTypecheckErrors(output), [
    "src/a.ts:3:7 - error TS2322: Type 'string' is not assignable to type 'number'.",
    "src/b.ts(1,1): error TS2589: Type instantiation is excessively deep.",
  ]);
});

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { initialCodexScanState } from "../provider/Drivers/codexUsage.ts";
import { convertForkUsageHistory, usageHistoryDirectory } from "./forkUsageHistory.ts";
import { decodeScanCache } from "./usageScanCache.ts";
import { TEST_FORMAT_MAP } from "./usageTestFormats.ts";

const TIME = 1_785_578_400_000;
type Cell = string | number | null;

/** A fork row: twelve shared columns, then provisional, one-hour writes, turn and model calls. */
const row = (key: string, output: number, ...forkColumns: Cell[]): Cell[] => [
  TIME,
  0,
  0,
  10,
  20,
  30,
  output,
  4,
  key,
  null,
  0,
  null,
  ...forkColumns,
];
const file = (provider: string, rows: Cell[][], extra: object = {}) => ({
  s: 100,
  m: TIME,
  p: provider,
  r: rows,
  x: 0,
  t: [],
  tx: 0,
  o: 100,
  gl: 0,
  gh: 0,
  cs: null,
  ...extra,
});
const document = (version: number, files: object, extra: object = {}) =>
  JSON.stringify({
    version,
    grokTurnFallback: true,
    piCacheWrite1h: true,
    baseId: "base",
    models: ["model-a"],
    sessions: ["session-a"],
    files,
    ...extra,
  });

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "fork-usage-history-" });
  const history = usageHistoryDirectory(path, stateDir);
  const readJson = (name: string) =>
    Effect.map(fs.readFileString(path.join(history, name)), (raw): unknown => JSON.parse(raw));
  return {
    save: (name: string, contents: string) =>
      fs.writeFileString(path.join(stateDir, name), contents),
    saved: (name: string) => fs.readFileString(path.join(stateDir, name)),
    converted: (name: string) => fs.readFileString(path.join(history, name)),
    decoded: (name: string) =>
      Effect.map(readJson(name), (value) => decodeScanCache(value, TEST_FORMAT_MAP)),
    seedHistory: (name: string, contents: string) =>
      Effect.andThen(
        fs.makeDirectory(history, { recursive: true }),
        fs.writeFileString(path.join(history, name), contents),
      ),
    convert: convertForkUsageHistory(stateDir),
  };
});

describe("convertForkUsageHistory", () => {
  it.effect("converts fork rows so upstream's decoder keeps every token", () =>
    Effect.gen(function* () {
      const { save, saved, converted, decoded, convert } = yield* setup;
      const snapshot = document(23, {
        "/claude.jsonl": file(
          "claude",
          [
            row("hour", 1, 0, 25),
            row("answered", 0, 1),
            row("unanswered", 0, 1),
            row("tier", 2, 0, 0, "turn-1", 3),
          ],
          { x: 7, tx: 1 },
        ),
        "/codex.jsonl": file("codex", [row("codex", 5)], {
          xd: [TIME],
          txd: [TIME + 1],
          cs: { ...initialCodexScanState(), deliberateSkips: 2 },
        }),
        "/undated.jsonl": file("codex", [row("undated", 6)], { x: 1, cs: initialCodexScanState() }),
        "/migrated.jsonl": file("claude", [row("migrated", 8)], { reparse: true }),
      });
      const changes = document(23, { "/later.jsonl": file("claude", [row("answered", 9)]) });
      yield* save("usage-scan-cache-v23.json", snapshot);
      yield* save("usage-scan-cache-v23.json.changes", changes);
      yield* convert;

      const files = yield* decoded("usage-scan-cache-v22.json");
      const claude = files.get("/claude.jsonl")!;
      // The estimate goes only where the changes file holds the same response's real usage.
      assert.deepStrictEqual(
        claude.records.map((record) => record.dedupeKey),
        ["hour", "unanswered", "tier"],
      );
      assert.strictEqual(claude.records[0]?.cacheCreation1hTokens, 25);
      assert.strictEqual(claude.records[2]?.unresolvedServiceTierTurnId, "turn-1");
      assert.strictEqual(claude.records[2]?.modelCalls, 3);
      assert.deepStrictEqual(claude.records[1]?.totals, {
        uncachedInputTokens: 10,
        cachedInputTokens: 20,
        cacheCreationTokens: 30,
        outputTokens: 0,
        reasoningTokens: 4,
      });
      assert.strictEqual(claude.size, 100);
      assert.deepStrictEqual(files.get("/codex.jsonl")?.malformedRecords, [TIME, TIME + 1]);
      assert.strictEqual(files.get("/codex.jsonl")?.position.resumeOffset, 100);
      // Outdated entries keep their rows, but a transcript that still exists is read again.
      for (const [name, output] of [
        ["/undated.jsonl", 6],
        ["/migrated.jsonl", 8],
      ] as const) {
        assert.strictEqual(files.get(name)?.size, -1);
        assert.strictEqual(files.get(name)?.records[0]?.totals.outputTokens, output);
      }
      const later = yield* decoded("usage-scan-cache-v22.json.changes");
      assert.strictEqual(later.get("/later.jsonl")?.records[0]?.totals.outputTokens, 9);

      for (const [name, contents] of [
        ["usage-scan-cache-v23.json", snapshot],
        ["usage-scan-cache-v23.json.changes", changes],
      ] as const) {
        assert.strictEqual(yield* saved(name), contents);
        assert.strictEqual(yield* converted(`fork-backup/${name}`), contents);
      }

      // A later run, after an older build saved again, leaves the converted history alone.
      const first = yield* converted("usage-scan-cache-v22.json");
      yield* save("usage-scan-cache-v23.json", document(23, {}));
      yield* convert;
      assert.strictEqual(yield* converted("usage-scan-cache-v22.json"), first);
      assert.strictEqual(yield* converted("fork-backup/usage-scan-cache-v23.json"), snapshot);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("falls back past a damaged file and finishes an interrupted run", () =>
    Effect.gen(function* () {
      const { save, seedHistory, decoded, convert } = yield* setup;
      yield* save("usage-scan-cache-v23.json", "{");
      yield* save(
        "usage-scan-cache-v18.json",
        document(18, { "/a.jsonl": file("claude", [row("a", 3), row("estimate", 0, 1)]) }),
      );
      // Changes to another snapshot must not cost this one its estimate.
      yield* save(
        "usage-scan-cache-v18.json.changes",
        document(18, { "/b.jsonl": file("claude", [row("estimate", 9)]) }, { baseId: "older" }),
      );
      // The changes file is written before the snapshot that marks the history as converted.
      yield* seedHistory("usage-scan-cache-v22.json.changes", "partial");
      yield* convert;
      const files = yield* decoded("usage-scan-cache-v22.json");
      assert.strictEqual(files.get("/a.jsonl")?.records[0]?.totals.outputTokens, 3);
      assert.strictEqual(files.get("/a.jsonl")?.records.length, 2);
      assert.strictEqual(files.get("/a.jsonl")?.size, -1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("hands an upstream build's own history over unchanged", () =>
    Effect.gen(function* () {
      const { save, converted, convert } = yield* setup;
      const { x: _x, tx: _tx, ...entry } = file("claude", [row("a", 3)]);
      const upstream = document(21, { "/a.jsonl": { ...entry, mr: 0 } });
      yield* save("usage-scan-cache-v21.json", upstream);
      yield* convert;
      assert.deepStrictEqual(
        JSON.parse(yield* converted("usage-scan-cache-v21.json")),
        JSON.parse(upstream),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

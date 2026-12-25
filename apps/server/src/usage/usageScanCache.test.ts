import { describe, expect, it } from "@effect/vitest";

import {
  decodeScanCache,
  dedupeWithinFile,
  makeScanCacheWriter,
  scanCacheBase,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";

import type { CodexScanState } from "../provider/Drivers/codexUsage.ts";
import { parseRateTable, priceUsageWithCacheSavings } from "./usagePricing.ts";
import { TEST_FORMAT_MAP } from "./usageTestFormats.ts";
import { initialCodexScanState, parseCodexLine } from "../provider/Drivers/codexUsage.ts";

const parse = (parts: Iterable<string>) => JSON.parse([...parts].join(""));

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    timestampMs: 1_786_000_000_000,
    model: "claude-fable-5",
    sessionId: "session-a",
    totals: {
      uncachedInputTokens: 2,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: "msg_1:",
    ...overrides,
  };
}

function position(overrides: Partial<CachedFile["position"]> = {}): CachedFile["position"] {
  return {
    resumeOffset: 120,
    guardLength: 64,
    guardHash: 0xdeadbeef,
    state: null,
    ...overrides,
  };
}

const MIGRATED_POSITION: CachedFile["position"] = {
  resumeOffset: 0,
  guardLength: 0,
  guardHash: 0,
  state: null,
};

function codexState(): CodexScanState {
  return {
    ...initialCodexScanState(),
    model: "gpt-6-astra",
    speed: "ultrafast",
    sessionId: "session-c",
    sawSessionMeta: true,
    deliberateSkips: 1,
  };
}

/** The Codex state fork v6 and v7 wrote, before counters were reconciled. */
function forkV7CodexState() {
  return {
    model: "gpt-6-astra",
    speed: "ultrafast",
    sessionId: "session-c",
    lastUsageSignature: null,
    sawSessionMeta: true,
    suppressingForkCopies: false,
    forkCopyAnchorMs: 0,
    deliberateSkips: 1,
  };
}

interface EncodedScanCacheFile {
  readonly p: string;
  readonly x: number;
  readonly tx: number;
  readonly r: ReadonlyArray<ReadonlyArray<unknown>>;
  readonly t: ReadonlyArray<ReadonlyArray<unknown>>;
}

/** The written document, typed for fixtures that rewrite it into older layouts. */
function encodeScanCache(cache: ScanCache): {
  readonly version: number;
  readonly files: Readonly<Record<string, EncodedScanCacheFile>>;
} {
  return parse(makeScanCacheWriter()(cache, {}));
}

function cacheWith(
  entries: readonly [
    path: string,
    mtimeMs: number,
    records: readonly UsageRecord[],
    undatedMalformedRecords?: number,
    tailUndatedMalformedRecords?: number,
  ][],
): ScanCache {
  const cache: ScanCache = new Map();
  for (const [path, mtimeMs, records, undated, tailUndated] of entries) {
    cache.set(path, {
      size: records.length * 10,
      mtimeMs,
      provider: "claude",
      records,
      malformedRecords: [],
      undatedMalformedRecords: undated ?? 0,
      tailRecords: [],
      tailMalformedRecords: [],
      tailUndatedMalformedRecords: tailUndated ?? 0,
      position: position(),
    });
  }
  return cache;
}

describe("scan cache round trip", () => {
  it("migrates fork v4 rows without losing completed or tail history", () => {
    const original = cacheWith([["/deleted/session.jsonl", 100, [record()], 2, 3]]);
    const entry = original.get("/deleted/session.jsonl")!;
    original.set("/deleted/session.jsonl", {
      ...entry,
      tailRecords: [record({ dedupeKey: "tail" })],
    });
    const encoded = encodeScanCache(original);
    const files = Object.fromEntries(
      Object.entries(encoded.files).map(([path, file]) => [
        path,
        {
          ...file,
          r: file.r.map((row) => row.slice(0, 10)),
          t: file.t.map((row) => row.slice(0, 10)),
        },
      ]),
    );
    const migrated = decodeScanCache({ ...encoded, version: 4, files }, TEST_FORMAT_MAP);
    const expected = new Map(
      [...original].map(([path, file]) => [
        path,
        { ...file, requiresReparse: true, position: MIGRATED_POSITION },
      ]),
    );
    expect(migrated).toEqual(expected);
    expect(migrated.get("/deleted/session.jsonl")?.records[0]?.speed).toBe("standard");
    expect(encodeScanCache(migrated).version).toBe(23);
    expect(decodeScanCache(encodeScanCache(migrated), TEST_FORMAT_MAP)).toEqual(expected);
  });

  it("migrates fork v5 with retained totals, re-parsing Claude and Codex", () => {
    const original = cacheWith([["/deleted/claude.jsonl", 100, [record({ speed: "fast" })], 2, 1]]);
    original.set("cursor-account:one", {
      ...original.get("/deleted/claude.jsonl")!,
      provider: "cursor",
      records: [record({ provider: "cursor", model: "display-name", rateModel: "tier" })],
      undatedMalformedRecords: 0,
      tailUndatedMalformedRecords: 0,
    });
    original.set("/codex.jsonl", {
      ...original.get("/deleted/claude.jsonl")!,
      provider: "codex",
      records: [record({ provider: "codex", model: "gpt-6-astra", dedupeKey: null })],
      position: position({ state: codexState() }),
    });
    const encoded = encodeScanCache(original);
    // Fork v5 wrote the same rows (its `fast` flag is speed index 0 or 1), but
    // its Codex state had no service tier.
    const { speed: _speed, ...forkCodexState } = codexState();
    const forkV5 = {
      ...encoded,
      version: 5,
      files: {
        ...encoded.files,
        "/codex.jsonl": { ...encoded.files["/codex.jsonl"]!, cs: forkCodexState },
      },
    };

    const migrated = decodeScanCache(JSON.parse(JSON.stringify(forkV5)), TEST_FORMAT_MAP);

    expect(migrated.get("/deleted/claude.jsonl")).toEqual({
      ...original.get("/deleted/claude.jsonl")!,
      requiresReparse: true,
      position: MIGRATED_POSITION,
    });
    expect(migrated.get("cursor-account:one")).toEqual(original.get("cursor-account:one"));
    expect(migrated.get("/codex.jsonl")).toEqual({
      ...original.get("/codex.jsonl")!,
      requiresReparse: true,
      position: MIGRATED_POSITION,
    });
    expect(decodeScanCache(encodeScanCache(migrated), TEST_FORMAT_MAP)).toEqual(migrated);
  });

  it("migrates fork v6, re-parsing Claude and Codex but resuming other entries", () => {
    // v6 Claude entries kept a proxied message's placeholder over its real usage.
    const original = cacheWith([["/claude.jsonl", 100, [record()], 2, 1]]);
    original.set("/codex.jsonl", {
      ...original.get("/claude.jsonl")!,
      provider: "codex",
      records: [record({ provider: "codex", model: "gpt-6-astra", dedupeKey: null })],
      position: position({ state: codexState() }),
    });
    original.set("/pi.jsonl", {
      ...original.get("/claude.jsonl")!,
      provider: "pi",
      records: [record({ provider: "pi", model: "anthropic/claude-fable-5" })],
      position: position({ state: { sessionId: "session-a" } }),
    });
    const encoded = encodeScanCache(original);
    const forkV6 = {
      ...encoded,
      version: 6,
      files: {
        ...encoded.files,
        "/codex.jsonl": { ...encoded.files["/codex.jsonl"]!, cs: forkV7CodexState() },
      },
    };

    const migrated = decodeScanCache(JSON.parse(JSON.stringify(forkV6)), TEST_FORMAT_MAP);

    expect(migrated.get("/claude.jsonl")).toEqual({
      ...original.get("/claude.jsonl")!,
      requiresReparse: true,
      position: MIGRATED_POSITION,
    });
    // The pre-reconciliation Codex state cannot resume, but a deleted rollout keeps its records.
    expect(migrated.get("/codex.jsonl")).toEqual({
      ...original.get("/codex.jsonl")!,
      requiresReparse: true,
      position: MIGRATED_POSITION,
    });
    expect(migrated.get("/pi.jsonl")).toEqual(original.get("/pi.jsonl"));
  });

  it("migrates fork v7 provisional and one-hour columns, re-parsing Claude and Codex", () => {
    const provisional = record({
      totals: { ...record().totals, uncachedInputTokens: 0, outputTokens: 0 },
      provisional: true,
    });
    const oneHour = record({ dedupeKey: "b", cacheCreation1hTokens: 7 });
    const original = cacheWith([["/claude.jsonl", 100, [provisional, oneHour], 2, 1]]);
    original.set("/deleted/codex.jsonl", {
      ...original.get("/claude.jsonl")!,
      provider: "codex",
      records: [record({ provider: "codex", model: "gpt-6-astra", dedupeKey: null })],
      position: position({ state: codexState() }),
    });
    const encoded = encodeScanCache(original);
    // Fork v7 wrote the same columns, with `provisional` at index 12.
    expect(encoded.files["/claude.jsonl"]!.r.map((row) => row.slice(12))).toEqual([[1], [0, 7]]);
    const forkV7 = {
      ...encoded,
      version: 7,
      files: {
        ...encoded.files,
        "/deleted/codex.jsonl": {
          ...encoded.files["/deleted/codex.jsonl"]!,
          cs: forkV7CodexState(),
        },
      },
    };

    const migrated = decodeScanCache(JSON.parse(JSON.stringify(forkV7)), TEST_FORMAT_MAP);

    expect(migrated.get("/claude.jsonl")).toEqual({
      ...original.get("/claude.jsonl")!,
      requiresReparse: true,
      position: MIGRATED_POSITION,
    });
    expect(migrated.get("/deleted/codex.jsonl")).toEqual({
      ...original.get("/deleted/codex.jsonl")!,
      requiresReparse: true,
      position: MIGRATED_POSITION,
    });
  });

  it("migrates fork v8, re-parsing Claude for advisors and Codex for compaction and resume markers", () => {
    const provisional = record({
      totals: { ...record().totals, uncachedInputTokens: 0, outputTokens: 0 },
      provisional: true,
    });
    const original = cacheWith([["/claude.jsonl", 100, [provisional], 2, 1]]);
    original.set("/deleted/codex.jsonl", {
      ...original.get("/claude.jsonl")!,
      provider: "codex",
      records: [
        record({
          provider: "codex",
          model: "gpt-6-astra",
          dedupeKey: null,
          unresolvedServiceTierTurnId: "turn-1",
        }),
      ],
      position: position({ state: codexState() }),
    });
    original.set("/pi.jsonl", {
      ...original.get("/claude.jsonl")!,
      provider: "pi",
      records: [record({ provider: "pi", model: "anthropic/claude-fable-5" })],
      position: position({ state: { sessionId: "session-a" } }),
    });
    // Fork v8 wrote the current layout, tier turn at index 14.
    const forkV8 = { ...encodeScanCache(original), version: 8 };
    expect(forkV8.files["/deleted/codex.jsonl"]!.r[0]![14]).toBe("turn-1");

    const migrated = decodeScanCache(JSON.parse(JSON.stringify(forkV8)), TEST_FORMAT_MAP);

    expect(migrated.get("/claude.jsonl")).toEqual({
      ...original.get("/claude.jsonl")!,
      requiresReparse: true,
      position: MIGRATED_POSITION,
    });
    expect(migrated.get("/pi.jsonl")).toEqual(original.get("/pi.jsonl"));
    expect(migrated.get("/deleted/codex.jsonl")).toEqual({
      ...original.get("/deleted/codex.jsonl")!,
      requiresReparse: true,
      position: MIGRATED_POSITION,
    });
  });

  it("migrates fork v9, re-parsing Claude and every Codex entry", () => {
    const codexRecord = record({ provider: "codex", model: "gpt-6-astra", dedupeKey: null });
    const original = cacheWith([["/claude.jsonl", 100, [record()], 2, 1]]);
    const codexEntry = (undatedMalformedRecords: number, tailUndatedMalformedRecords: number) => ({
      ...original.get("/claude.jsonl")!,
      provider: "codex" as const,
      records: [codexRecord],
      undatedMalformedRecords,
      tailUndatedMalformedRecords,
      position: position({ state: codexState() }),
    });
    original.set("/clean/codex.jsonl", codexEntry(0, 0));
    original.set("/malformed/codex.jsonl", codexEntry(1, 0));
    original.set("/tail-malformed/codex.jsonl", codexEntry(0, 1));
    const forkV9 = { ...encodeScanCache(original), version: 9 };

    const migrated = decodeScanCache(JSON.parse(JSON.stringify(forkV9)), TEST_FORMAT_MAP);

    for (const path of [
      "/claude.jsonl",
      "/clean/codex.jsonl",
      "/malformed/codex.jsonl",
      "/tail-malformed/codex.jsonl",
    ]) {
      expect(migrated.get(path)).toEqual({
        ...original.get(path)!,
        requiresReparse: true,
        position: MIGRATED_POSITION,
      });
    }
  });

  it("round-trips provisional records and one-hour cache writes", () => {
    const provisional = record({
      totals: { ...record().totals, uncachedInputTokens: 0, outputTokens: 0 },
      provisional: true,
    });
    const oneHour = record({ dedupeKey: "b", cacheCreation1hTokens: 7 });
    const original = cacheWith([
      ["/claude.jsonl", 100, [provisional, oneHour, record({ dedupeKey: "c" })]],
    ]);
    // Tier provenance follows the fork's columns, whichever of them are set.
    original.set("/codex.jsonl", {
      ...original.get("/claude.jsonl")!,
      provider: "codex",
      records: [
        record({ provider: "codex", dedupeKey: null, unresolvedServiceTierTurnId: "turn-1" }),
        record({
          provider: "codex",
          dedupeKey: null,
          cacheCreation1hTokens: 3,
          unresolvedServiceTierTurnId: "turn-2",
        }),
      ],
      position: position({ state: codexState() }),
    });
    const encoded = JSON.parse(JSON.stringify(encodeScanCache(original)));

    expect(encoded.files["/codex.jsonl"].r.map((row: unknown[]) => row.slice(12))).toEqual([
      [0, 0, "turn-1"],
      [0, 3, "turn-2"],
    ]);
    expect(decodeScanCache(encoded, TEST_FORMAT_MAP)).toEqual(original);
  });

  it("migrates upstream v5 rows with their speed, re-parsing for malformed counts", () => {
    const original = cacheWith([["/deleted/claude.jsonl", 100, [record({ speed: "fast" })]]]);
    original.set("/codex.jsonl", {
      ...original.get("/deleted/claude.jsonl")!,
      provider: "codex",
      records: [
        record({ provider: "codex", model: "gpt-6-astra", dedupeKey: null, speed: "ultrafast" }),
      ],
      position: position({ state: codexState() }),
    });
    const encoded = encodeScanCache(original);
    const { deliberateSkips: _skips, ...upstreamCodexState } = codexState();
    const upstreamV5 = {
      ...encoded,
      version: 5,
      files: Object.fromEntries(
        Object.entries(encoded.files).map(([path, { x: _x, tx: _tx, ...file }]) => [
          path,
          {
            ...file,
            r: file.r.map((row) => row.slice(0, 11)),
            t: file.t.map((row) => row.slice(0, 11)),
            cs: file.p === "codex" ? upstreamCodexState : null,
          },
        ]),
      ),
    };

    const migrated = decodeScanCache(JSON.parse(JSON.stringify(upstreamV5)), TEST_FORMAT_MAP);

    expect(migrated).toEqual(
      new Map(
        [...original].map(([path, file]) => [
          path,
          { ...file, requiresReparse: true, position: MIGRATED_POSITION },
        ]),
      ),
    );
    expect(migrated.get("/codex.jsonl")?.records[0]?.speed).toBe("ultrafast");
    expect(migrated.get("/deleted/claude.jsonl")?.records[0]?.speed).toBe("fast");
  });

  it("migrates upstream v4 rows whose speed is a fast flag", () => {
    const original = cacheWith([["/deleted/claude.jsonl", 100, [record({ speed: "fast" })]]]);
    const encoded = encodeScanCache(original);
    const upstreamV4 = {
      ...encoded,
      version: 4,
      files: Object.fromEntries(
        Object.entries(encoded.files).map(([path, { x: _x, tx: _tx, ...file }]) => [
          path,
          { ...file, r: file.r.map((row) => row.slice(0, 11)), t: [] },
        ]),
      ),
    };

    const migrated = decodeScanCache(JSON.parse(JSON.stringify(upstreamV4)), TEST_FORMAT_MAP);

    expect(migrated.get("/deleted/claude.jsonl")?.records).toEqual(
      original.get("/deleted/claude.jsonl")?.records,
    );
    expect(migrated.get("/deleted/claude.jsonl")?.requiresReparse).toBe(true);
  });

  it("preserves Cursor tier pricing and cache savings after serialization", () => {
    const cursor = record({ provider: "cursor", model: "display-name", rateModel: "tiered-rate" });
    const original = cacheWith([["cursor-account:one", 100, [cursor]]]);
    original.set("cursor-account:one", {
      ...original.get("cursor-account:one")!,
      provider: "cursor",
    });
    const restored = decodeScanCache(encodeScanCache(original), TEST_FORMAT_MAP).get(
      "cursor-account:one",
    )!.records[0]!;
    const rates = parseRateTable({
      "tiered-rate": {
        input_cost_per_token: 0.001,
        output_cost_per_token: 0.002,
        cache_read_input_token_cost: 0.0001,
      },
    });
    expect(restored).toEqual(cursor);
    const priced = priceUsageWithCacheSavings(rates, restored);
    expect(priced).toEqual(priceUsageWithCacheSavings(rates, cursor));
    expect(priced.cacheSavingsUsd).toBeGreaterThan(0);
  });

  it("compacts when removals reach a quarter of the snapshot rows", () => {
    const files = cacheWith([
      ["/small", 100, []],
      ["/large", 100, [record(), record()]],
      ["/kept", 100, Array.from({ length: 11 }, () => record())],
    ]);
    const base = scanCacheBase("base", files);
    files.delete("/small");
    expect(base.changes(files)?.files.size).toBe(0);
    const large = files.get("/large")!;
    files.delete("/large");
    files.set("/new", { ...large });
    files.set("/large", large);
    const delta = base.changes(files);
    expect([...delta!.files.keys()]).toEqual(["/new"]);
    expect(delta!.order).toEqual([
      [2, 2],
      [1, 1],
    ]);
    files.delete("/large");
    expect(base.changes(files)).toBeUndefined();
  });

  it("restores the saved file order and rejects one that does not fit the base", () => {
    const files = cacheWith([
      ["/a", 100, [record(), record()]],
      ["/b", 100, []],
      ["/c", 100, [record(), record()]],
    ]);
    const base = scanCacheBase("base", files);
    const added = cacheWith([["/new", 200, []]]);
    const overlaid = new Map([...files, ...added]);
    const current = new Map([...added, ["/c", files.get("/c")!], ["/a", files.get("/a")!]]);
    const delta = base.changes(current)!;
    const paths = [...delta.files.keys()];
    expect([...base.restoreOrder(overlaid, { ...delta, paths })!]).toEqual([...current]);
    expect(base.changes(overlaid)!.order).toBeUndefined();
    expect(base.restoreOrder(overlaid, { paths, order: [[3, 2]] })).toBeUndefined();
    expect(base.restoreOrder(overlaid, { paths, order: "damaged" })).toBeUndefined();
  });

  it("restores cached history unchanged except for synthetic rows", () => {
    const original = cacheWith([
      [
        "/a.jsonl",
        100,
        [
          record(),
          record({
            dedupeKey: "msg_2:",
            model: "claude-opus-5-5",
            speed: "fast",
            cacheCreation1hTokens: 8,
          }),
        ],
      ],
      [
        "/b.jsonl",
        200,
        [
          record({
            sessionId: "session-b",
            reportedCostUsd: 1.5,
            totals: {
              uncachedInputTokens: 0,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 0,
              reasoningTokens: 0,
            },
          }),
        ],
      ],
    ]);
    original.set("/grok.jsonl", {
      size: 40,
      malformedRecords: [1, 2],
      undatedMalformedRecords: 0,
      mtimeMs: 300,
      provider: "grok",
      records: [
        record({
          provider: "grok",
          model: "grok-4.5-build",
          modelCalls: 8,
          dedupeKey: "s:p:grok-4.5-build",
        }),
        record({ provider: "grok", model: "<synthetic>", dedupeKey: "s:p:<synthetic>" }),
      ],
      tailRecords: [record({ provider: "grok", model: "<synthetic>", dedupeKey: null })],
      tailMalformedRecords: [],
      tailUndatedMalformedRecords: 1,
      position: position({ fileId: "2049:131", resumeOffset: 30, guardLength: 30, guardHash: 123 }),
    });
    const state = initialCodexScanState();
    for (const line of [
      { type: "session_meta", payload: { id: "session-c", model_provider: "openai" } },
      { type: "turn_context", payload: { model: "gpt-6-astra", turn_id: "native-turn" } },
      {
        type: "event_msg",
        timestamp: "2026-08-01T10:00:00Z",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: 1, output_tokens: 2 } },
        },
      },
    ])
      parseCodexLine(JSON.stringify(line), state);
    const pending = {
      ...record({
        provider: "codex",
        model: "gpt-6-astra",
        sessionId: "session-c",
        dedupeKey: null,
      }),
      unresolvedServiceTierTurnId: "native-turn",
    };
    const pendingTail = { ...pending, unresolvedServiceTierTurnId: "native-tail" };
    original.set("/codex.jsonl", {
      size: 80,
      malformedRecords: [1, 2, 3],
      undatedMalformedRecords: 2,
      mtimeMs: 400,
      provider: "codex",
      records: [
        record({
          provider: "codex",
          model: "gpt-6-astra",
          rateModel: "gpt-6",
          dedupeKey: null,
          speed: "ultrafast",
        }),
        pending,
      ],
      tailRecords: [pendingTail],
      tailMalformedRecords: [4],
      tailUndatedMalformedRecords: 1,
      position: position({ state }),
    });

    original.set("/a.jsonl", {
      ...original.get("/a.jsonl")!,
      tailRecords: [record({ dedupeKey: "msg_tail:" })],
    });
    original.set("/pi.jsonl", {
      ...original.get("/a.jsonl")!,
      provider: "pi",
      records: [record({ provider: "pi", model: "Tools/summaries" })],
      tailRecords: [],
      position: position({ state: { sessionId: "session-a" } }),
    });
    const claude = original.get("/a.jsonl")!;
    const pi = original.get("/pi.jsonl")!;
    const cached = new Map(original);
    cached.set("/pi.jsonl", {
      ...pi,
      records: [...pi.records, record({ provider: "pi", model: "faux/faux-1" })],
    });
    cached.set("/a.jsonl", {
      ...claude,
      records: [...claude.records, record({ model: "<synthetic>" })],
      tailRecords: [
        ...claude.tailRecords,
        record({ model: "<synthetic>", dedupeKey: "msg_tail:" }),
      ],
    });
    const restored = decodeScanCache(parse(makeScanCacheWriter()(cached, {})), TEST_FORMAT_MAP);

    expect(restored.size).toBe(5);
    expect(restored).toEqual(original);
  });

  it.each([6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22])(
    "migrates upstream v%s by shape, keeping history and diagnostics but re-parsing",
    (version) => {
      // Upstream v6–v13 and v18–v22 share the fork's file names and versions. Its entries carry a whole-file
      // `mr` instead of `x`/`tx`, its v7+ rows put a nullable tier turn at index 12, where the fork
      // marks provisional records, and its v13+ rows put one-hour cache writes after it.
      const pending = record({
        provider: "codex",
        model: "gpt-6-astra",
        dedupeKey: null,
        ...(version >= 7 ? { unresolvedServiceTierTurnId: "native-turn" } : {}),
      });
      const original = cacheWith([
        [
          "/gone.jsonl",
          100,
          [
            record({ speed: "fast" }),
            ...(version >= 13 ? [record({ dedupeKey: "b", cacheCreation1hTokens: 7 })] : []),
          ],
        ],
      ]);
      original.set("/gone-codex.jsonl", {
        ...original.get("/gone.jsonl")!,
        provider: "codex",
        records: [pending],
        undatedMalformedRecords: 2,
        position: position({ state: codexState() }),
      });
      original.set("/gone-pi.jsonl", {
        ...original.get("/gone.jsonl")!,
        provider: "pi",
        records: [record({ provider: "pi", model: "anthropic/claude-fable-5" })],
        undatedMalformedRecords: 3,
        position: position({ state: { sessionId: "session-a" } }),
      });
      const cleanCodex = {
        ...original.get("/gone-codex.jsonl")!,
        undatedMalformedRecords: 0,
      };
      original.set("/clean-codex.jsonl", cleanCodex);
      const encoded = encodeScanCache(original);
      const upstream = {
        ...encoded,
        version,
        files: Object.fromEntries(
          Object.entries(encoded.files).map(([path, { x, tx: _tx, ...file }]) => {
            const upstreamRow = (row: readonly unknown[]) =>
              typeof row[13] === "number" && row[13] > 0
                ? [...row.slice(0, 12), row[14] ?? null, row[13]]
                : typeof row[14] === "string"
                  ? [...row.slice(0, 12), row[14]]
                  : row.slice(0, 12);
            return [
              path,
              { ...file, mr: x, r: file.r.map(upstreamRow), t: file.t.map(upstreamRow) },
            ];
          }),
        ),
      };
      if (version >= 7) {
        expect(upstream.files["/gone-codex.jsonl"]!.r[0]![12]).toBe("native-turn");
      }
      if (version >= 13) {
        expect(upstream.files["/gone.jsonl"]!.r[1]!.slice(12)).toEqual([null, 7]);
      }

      const restored = decodeScanCache(JSON.parse(JSON.stringify(upstream)), TEST_FORMAT_MAP);

      expect(restored).toEqual(
        new Map(
          [...original].map(([path, file]) => [
            path,
            { ...file, requiresReparse: true, position: MIGRATED_POSITION },
          ]),
        ),
      );
    },
  );

  it.each([10, 11, 12, 13])(
    "migrates fork v%s, re-parsing Claude and Codex under the current reducers",
    (version) => {
      const original = cacheWith([
        [
          "/claude.jsonl",
          100,
          [record(), record({ dedupeKey: "b", cacheCreation1hTokens: 7 })],
          2,
          1,
        ],
      ]);
      original.set("/codex.jsonl", {
        ...original.get("/claude.jsonl")!,
        provider: "codex",
        records: [
          record({
            provider: "codex",
            model: "gpt-6-astra",
            dedupeKey: null,
            unresolvedServiceTierTurnId: "turn-1",
          }),
        ],
        position: position({ state: codexState() }),
      });
      original.set("/pi.jsonl", {
        ...original.get("/claude.jsonl")!,
        provider: "pi",
        records: [record({ provider: "pi", model: "anthropic/claude-fable-5" })],
        position: position({ state: { sessionId: "session-a" } }),
      });
      original.set("/clean-codex.jsonl", {
        ...original.get("/codex.jsonl")!,
        undatedMalformedRecords: 0,
        tailUndatedMalformedRecords: 0,
      });
      const legacy = { ...encodeScanCache(original), version };

      const migrated = decodeScanCache(JSON.parse(JSON.stringify(legacy)), TEST_FORMAT_MAP);

      expect(migrated.get("/claude.jsonl")).toEqual({
        ...original.get("/claude.jsonl")!,
        requiresReparse: true,
        position: MIGRATED_POSITION,
      });
      // Older Codex state lacks request ledgers and dated baselines, so even clean entries re-parse.
      for (const path of ["/codex.jsonl", "/clean-codex.jsonl"]) {
        expect(migrated.get(path)).toEqual({
          ...original.get(path)!,
          requiresReparse: true,
          position: MIGRATED_POSITION,
        });
      }
      expect(migrated.get("/pi.jsonl")).toEqual(original.get("/pi.jsonl"));
    },
  );

  it.each([
    ["upstream v16", "s:p:grok-4.5"],
    ["upstream v16", "s:p:1786000000000:grok-4.5"],
    ["fork v13", "s:p:grok-4.5"],
  ])("re-parses %s Grok transcripts with key %s", (layout, dedupeKey) => {
    const original = cacheWith([
      ["/grok/updates.jsonl", 100, [record({ provider: "grok", model: "grok-4.5", dedupeKey })]],
    ]);
    original.set("/grok/updates.jsonl", {
      ...original.get("/grok/updates.jsonl")!,
      provider: "grok",
    });
    const encoded = encodeScanCache(original);
    const legacy =
      layout === "fork v13"
        ? { ...encoded, version: 13 }
        : {
            ...encoded,
            version: 16,
            files: Object.fromEntries(
              Object.entries(encoded.files).map(([path, { x, tx: _tx, ...file }]) => [
                path,
                { ...file, mr: x },
              ]),
            ),
          };
    const restored = decodeScanCache(JSON.parse(JSON.stringify(legacy)), TEST_FORMAT_MAP);
    expect(restored.get("/grok/updates.jsonl")).toEqual({
      ...original.get("/grok/updates.jsonl"),
      requiresReparse: true,
      position: MIGRATED_POSITION,
      records: [
        record({ provider: "grok", model: "grok-4.5", dedupeKey: "s:p:1786000000000:grok-4.5" }),
      ],
    });
  });

  it("ignores fork-shaped entries at versions only upstream wrote", () => {
    const encoded = encodeScanCache(cacheWith([["/claude.jsonl", 100, [record()]]]));
    expect(decodeScanCache({ ...encoded, version: 17 }, TEST_FORMAT_MAP).size).toBe(0);
  });

  it("serves fork v18 entries, re-parsing live Codex files whose counts lack dates", () => {
    const original = cacheWith([["/claude.jsonl", 100, [record()], 2, 1]]);
    const codexEntry = (undated: number): CachedFile => ({
      ...original.get("/claude.jsonl")!,
      provider: "codex",
      records: [record({ provider: "codex", model: "gpt-6-astra", dedupeKey: null })],
      undatedMalformedRecords: undated,
      tailUndatedMalformedRecords: 0,
      position: position({ state: codexState() }),
    });
    original.set("/skipped-codex.jsonl", codexEntry(1));
    original.set("/clean-codex.jsonl", codexEntry(0));
    // v18 wrote every diagnostic as an undated `x`/`tx` count.
    const v18 = { ...encodeScanCache(original), version: 18 };

    const restored = decodeScanCache(JSON.parse(JSON.stringify(v18)), TEST_FORMAT_MAP);

    expect(restored.get("/claude.jsonl")).toEqual({
      ...original.get("/claude.jsonl"),
      requiresReparse: true,
      position: MIGRATED_POSITION,
    });
    expect(restored.get("/clean-codex.jsonl")).toEqual(original.get("/clean-codex.jsonl"));
    // A deleted rollout keeps its records and count; a live one re-parses to date them.
    expect(restored.get("/skipped-codex.jsonl")).toEqual({
      ...codexEntry(1),
      requiresReparse: true,
      position: MIGRATED_POSITION,
    });
    expect(decodeScanCache(encodeScanCache(restored), TEST_FORMAT_MAP)).toEqual(restored);
  });

  it.each([19, 20, 21, 22])(
    "migrates fork v%s estimates, diagnostics and model calls",
    (version) => {
      const original = cacheWith([["/claude.jsonl", 100, [record({ provisional: true })]]]);
      const claude = {
        ...original.get("/claude.jsonl")!,
        malformedRecords: [5, 6],
        tailMalformedRecords: [7],
      };
      original.set("/claude.jsonl", claude);
      const grok = {
        ...claude,
        provider: "grok" as const,
        records: [
          record({
            provider: "grok",
            dedupeKey: "s:1786000000000:claude-fable-5",
            ...(version >= 20 ? { modelCalls: 8 } : {}),
          }),
        ],
      };
      original.set("/grok.jsonl", grok);
      const codex = {
        ...claude,
        provider: "codex" as const,
        records: [record({ provider: "codex", unresolvedServiceTierTurnId: "native-turn" })],
        position: position({ state: codexState() }),
      };
      original.set("/codex.jsonl", codex);
      const legacy = { ...encodeScanCache(original), version };
      const restored = decodeScanCache(legacy, TEST_FORMAT_MAP);
      const reparse = { requiresReparse: true, position: MIGRATED_POSITION };
      expect(restored.get("/claude.jsonl")).toEqual(
        version < 21 ? { ...claude, ...reparse } : claude,
      );
      expect(restored.get("/grok.jsonl")).toEqual(version < 22 ? { ...grok, ...reparse } : grok);
      expect(restored.get("/codex.jsonl")).toEqual(codex);
      expect(decodeScanCache(encodeScanCache(restored), TEST_FORMAT_MAP)).toEqual(restored);
    },
  );

  it.each([18, 19, 20, 21, 22])(
    "reads upstream v%s model calls at the fork tier index",
    (version) => {
      const encoded = encodeScanCache(cacheWith([["/gone.jsonl", 100, [record()]]]));
      const { x: _x, tx: _tx, ...file } = encoded.files["/gone.jsonl"]!;
      const upstream = {
        ...encoded,
        version,
        files: { "/gone.jsonl": { ...file, mr: 1, mt: [6], r: [[...file.r[0]!, null, 0, 8]] } },
      };

      const restored = decodeScanCache(upstream, TEST_FORMAT_MAP);
      expect(restored.get("/gone.jsonl")?.records).toEqual([{ ...record(), modelCalls: 8 }]);
      expect(restored.get("/gone.jsonl")?.malformedRecords).toEqual([6]);
      expect(restored.get("/gone.jsonl")?.requiresReparse).toBe(true);
    },
  );

  it("retains fork v22 Pi history and reparses it until one-hour writes are accounted for", () => {
    const cache = cacheWith([["/pi", 100, []]]);
    const pi = {
      ...cache.get("/pi")!,
      provider: "pi" as const,
      records: [record({ provider: "pi", model: "anthropic/claude-fable-5" })],
    };
    cache.set("/pi", pi);
    const legacy = { ...encodeScanCache(cache), version: 22, piCacheWrite1h: undefined };
    const restored = decodeScanCache(legacy, TEST_FORMAT_MAP);
    expect(restored.get("/pi")).toEqual({
      ...pi,
      requiresReparse: true,
      position: MIGRATED_POSITION,
    });
    expect(decodeScanCache(encodeScanCache(restored), TEST_FORMAT_MAP)).toEqual(restored);
    expect(decodeScanCache(encodeScanCache(cache), TEST_FORMAT_MAP)).toEqual(cache);
  });

  it("keeps upstream v17 malformed timestamps and drops ones that disagree with the count", () => {
    const original = cacheWith([["/gone.jsonl", 100, [record()]]]);
    const encoded = encodeScanCache(original);
    const file = encoded.files["/gone.jsonl"]!;
    const { x: _x, tx: _tx, ...upstreamFile } = file;
    const upstreamV17 = {
      ...encoded,
      version: 17,
      files: {
        "/dated.jsonl": { ...upstreamFile, mr: 2, mt: [5, 6] },
        "/undated.jsonl": { ...upstreamFile, mr: 2 },
        "/mismatched.jsonl": { ...upstreamFile, mr: 3, mt: [5, 6] },
      },
    };

    const restored = decodeScanCache(JSON.parse(JSON.stringify(upstreamV17)), TEST_FORMAT_MAP);

    const migrated = {
      ...original.get("/gone.jsonl")!,
      requiresReparse: true,
      position: MIGRATED_POSITION,
    };
    expect(restored.get("/dated.jsonl")).toEqual({ ...migrated, malformedRecords: [5, 6] });
    expect(restored.get("/undated.jsonl")).toEqual({ ...migrated, undatedMalformedRecords: 2 });
    expect(restored.has("/mismatched.jsonl")).toBe(false);
  });

  it("keeps upstream v21 Grok usage for deleted transcripts and reparses live ones", () => {
    const original = cacheWith([["/grok/updates.jsonl", 100, []]]);
    const grok = {
      ...original.get("/grok/updates.jsonl")!,
      provider: "grok" as const,
      records: [record({ provider: "grok", model: "grok-4.5", modelCalls: 3 })],
    };
    original.set("/grok/updates.jsonl", grok);
    const encoded = encodeScanCache(original);
    const { x: _x, tx: _tx, ...file } = encoded.files["/grok/updates.jsonl"]!;
    const upstream = {
      ...encoded,
      version: 21,
      grokTurnFallback: undefined,
      files: {
        "/grok/updates.jsonl": { ...file, mr: 0, r: [[...file.r[0]!.slice(0, 12), null, 0, 3]] },
      },
    };
    const restored = decodeScanCache(upstream, TEST_FORMAT_MAP);
    expect(restored.get("/grok/updates.jsonl")).toEqual({
      ...grok,
      requiresReparse: true,
      position: MIGRATED_POSITION,
    });
    expect(decodeScanCache(encodeScanCache(restored), TEST_FORMAT_MAP)).toEqual(restored);
    expect(decodeScanCache(encoded, TEST_FORMAT_MAP)).toEqual(original);
  });

  it("rewrites only changed entries and still restores the whole cache", () => {
    const write = makeScanCacheWriter();
    const cache = cacheWith([
      ["/a.jsonl", 100, [record()]],
      ["/b.jsonl", 200, [record({ sessionId: "session-b" })]],
    ]);
    cache.set("/b.jsonl", { ...cache.get("/b.jsonl")!, malformedRecords: [1, 2] });
    const sources = { "claude\u0000/projects": { dir: "/projects", volumeId: "1:2" } };
    expect(decodeScanCache(parse(write(cache, { sources })), TEST_FORMAT_MAP)).toEqual(cache);

    cache.set("/b.jsonl", {
      ...cache.get("/b.jsonl")!,
      size: 30,
      malformedRecords: [1, 2, 3, 4],
      records: [record({ sessionId: "session-c", model: "claude-opus-5-5", dedupeKey: "msg_3:" })],
    });
    const document = parse(write(cache, { sources }));
    expect(decodeScanCache(document, TEST_FORMAT_MAP)).toEqual(cache);
    expect(document.sources).toEqual(sources);
  });

  it("treats a corrupt or foreign document as an empty cache", () => {
    expect(decodeScanCache(null, TEST_FORMAT_MAP).size).toBe(0);
    expect(decodeScanCache("nonsense", TEST_FORMAT_MAP).size).toBe(0);
    expect(
      decodeScanCache({ version: 999, models: [], sessions: [], files: {} }, TEST_FORMAT_MAP).size,
    ).toBe(0);
  });

  it("carries completed and tail malformed counts across a round trip", () => {
    // The tail is re-read on resume, so its count must stay separate from
    // completed lines rather than being accumulated again on every scan.
    const original = cacheWith([["/a.jsonl", 100, [record()], 3, 2]]);
    original.set("/a.jsonl", {
      ...original.get("/a.jsonl")!,
      malformedRecords: [1_786_000_000_000],
      tailMalformedRecords: [1_786_000_000_001, 1_786_000_000_002],
    });

    const restored = decodeScanCache(
      JSON.parse(JSON.stringify(encodeScanCache(original))),
      TEST_FORMAT_MAP,
    );

    expect(restored.get("/a.jsonl")).toEqual(original.get("/a.jsonl"));
  });

  it("rejects a cache written before entries carried a malformed count", () => {
    // A v1 entry cannot say how many of its lines failed to parse, and
    // reporting those files as clean is worse than one cold re-parse.
    const encoded = encodeScanCache(cacheWith([["/a.jsonl", 100, [record()], 2]]));
    const previousVersion = { ...encoded, version: 1 };

    expect(decodeScanCache(JSON.parse(JSON.stringify(previousVersion)), TEST_FORMAT_MAP).size).toBe(
      0,
    );
  });

  it("drops an entry whose malformed counts are missing or nonsensical", () => {
    const encoded = encodeScanCache(cacheWith([["/good.jsonl", 100, [record()], 1]]));
    const good = encoded.files["/good.jsonl"]!;
    const withBadCounts = {
      ...encoded,
      files: {
        ...encoded.files,
        "/missing.jsonl": { ...good, x: undefined },
        "/negative.jsonl": { ...good, x: -1 },
        "/negative-tail.jsonl": { ...good, tx: -1 },
        "/bad-dates.jsonl": { ...good, xd: ["yesterday"] },
        "/bad-tail-dates.jsonl": { ...good, txd: 1 },
      },
    };

    const restored = decodeScanCache(JSON.parse(JSON.stringify(withBadCounts)), TEST_FORMAT_MAP);
    expect([...restored.keys()]).toEqual(["/good.jsonl"]);
  });
});

describe("dedupeWithinFile", () => {
  it("merges a key's copies by channel maximum, at its first position", () => {
    // Native records repeat the input split, but only the last has full output.
    const kept = dedupeWithinFile([
      record({ totals: { ...record().totals, outputTokens: 6 } }),
      record({ dedupeKey: "msg_2:" }),
      record({
        totals: { ...record().totals, outputTokens: 999 },
        cacheCreation1hTokens: 7,
        speed: "fast",
      }),
      record({ totals: { ...record().totals, outputTokens: 6 } }),
    ]);

    expect(
      kept.map((r) => [r.dedupeKey, r.totals.outputTokens, r.cacheCreation1hTokens, r.speed]),
    ).toEqual([
      ["msg_1:", 999, 7, "standard"],
      ["msg_2:", 50, undefined, "standard"],
    ]);
  });

  it("replaces a provisional record with real usage, at its position", () => {
    const placeholder = record({
      totals: { ...record().totals, uncachedInputTokens: 0, outputTokens: 0 },
      provisional: true,
    });
    const final = record({ totals: { ...record().totals, outputTokens: 312 } });
    const other = record({ dedupeKey: "msg_2:" });

    expect(dedupeWithinFile([placeholder, placeholder, other, final])).toEqual([final, other]);
    // A later placeholder never replaces real usage.
    expect(dedupeWithinFile([final, placeholder])).toEqual([final]);
    // Without real usage, the first placeholder stays.
    expect(dedupeWithinFile([placeholder, other])).toEqual([placeholder, other]);
  });
});

import { UsageProviderKind } from "@t3tools/contracts/usage";
import type {
  TranscriptUsageFormat,
  UsageRecord,
  UsageSpeed,
} from "@t3tools/provider-core/server/usage";
import { PI_FAUX_PROVIDER } from "@t3tools/provider-pi/server/usage";
import * as Schema from "effect/Schema";

import { CLAUDE_SYNTHETIC_MODEL } from "../provider/Drivers/claudeUsage.ts";
import { mergeUsageCopies } from "./usageAggregation.ts";
import { GUARD_LENGTH, type TranscriptParsePosition } from "./usageTranscriptReader.ts";

// Fork and upstream v4-v13 and v18-v22 share versions with different layouts, identified by `x`/`tx`.
const USAGE_SCAN_CACHE_VERSION = 23 as const;
const OLDEST_MIGRATED_VERSION = 4;

/**
 * Each cache version writes its own file, so an older server sharing the state dir cannot replace a
 * newer cache and drop saved usage. Without its own file, this server migrates older builds' files:
 * fork v4/v5 and upstream v4 share the unversioned name, upstream v5 has its own, v6-v13 and v18-v22 share theirs.
 */
export const SCAN_CACHE_FILE_NAME = `usage-scan-cache-v${USAGE_SCAN_CACHE_VERSION}.json`;
export const LEGACY_SCAN_CACHE_FILE_NAMES = [
  "usage-scan-cache-v22.json",
  "usage-scan-cache-v21.json",
  "usage-scan-cache-v20.json",
  "usage-scan-cache-v19.json",
  "usage-scan-cache-v18.json",
  "usage-scan-cache-v17.json",
  "usage-scan-cache-v16.json",
  "usage-scan-cache-v15.json",
  "usage-scan-cache-v14.json",
  "usage-scan-cache-v13.json",
  "usage-scan-cache-v12.json",
  "usage-scan-cache-v11.json",
  "usage-scan-cache.json",
  "usage-scan-cache-v5.json",
  "usage-scan-cache-v6.json",
  "usage-scan-cache-v7.json",
  "usage-scan-cache-v8.json",
  "usage-scan-cache-v9.json",
  "usage-scan-cache-v10.json",
] as const;

/** Serialised as the index into this list. Index 0 and 1 match the legacy `fast` flag. */
const SPEEDS: readonly UsageSpeed[] = ["standard", "fast", "ultrafast"];

export interface CachedFile {
  readonly size: number;
  readonly mtimeMs: number;
  readonly provider: UsageProviderKind;
  readonly records: readonly UsageRecord[];
  /** Timestamps of malformed records up to the resume offset. */
  readonly malformedRecords: readonly number[];
  /** Malformed usage-bearing lines up to the resume offset that carry no timestamp. */
  readonly undatedMalformedRecords: number;
  /** Unterminated tail records stay separate because incremental parsing rereads them. */
  readonly tailRecords: readonly UsageRecord[];
  /** The unconsumed trailing segment's diagnostics, likewise dated and undated. */
  readonly tailMalformedRecords: readonly number[];
  readonly tailUndatedMalformedRecords: number;
  readonly position: TranscriptParsePosition;
  /** Migrated history is a fallback until its transcript can be parsed in full. */
  readonly requiresReparse?: true;
}

export type ScanCache = Map<string, CachedFile>;

type SerializedRecord = readonly [
  timestampMs: number,
  modelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null,
  reportedCostUsd: number | null,
  speed: number,
  rateModelIndex: number | null,
  /** `1` for a provisional record. Trailing unset columns are omitted. */
  provisional?: 0 | 1,
  cacheCreation1hTokens?: number,
  unresolvedServiceTierTurnId?: string | null,
  modelCalls?: number,
];

interface SerializedFile {
  readonly reparse?: true;
  readonly s: number;
  readonly m: number;
  readonly p: UsageProviderKind;
  readonly r: readonly SerializedRecord[];
  /** Completed and trailing undated malformed counts; through v18 they counted every malformed record. */
  readonly x: number;
  readonly tx: number;
  /** Completed and trailing malformed record timestamps (v19+), omitted when empty. */
  readonly xd?: readonly number[];
  readonly txd?: readonly number[];
  readonly t: readonly SerializedRecord[];
  /** Upstream's whole-file malformed count and optional timestamps since v17. */
  readonly mr?: number;
  readonly mt?: readonly number[];
  readonly fi?: string;
  readonly o: number;
  readonly gl: number;
  readonly gh: number;
  readonly cs: unknown;
}

interface SerializedCache {
  readonly grokTurnFallback?: boolean;
  readonly piCacheWrite1h?: boolean;
  readonly version: number;
  readonly models: readonly string[];
  readonly sessions: readonly string[];
  readonly files: Readonly<Record<string, SerializedFile>>;
}

interface InternTables {
  readonly models: string[];
  readonly sessions: string[];
  readonly modelIndex: Map<string, number>;
  readonly sessionIndex: Map<string, number>;
}

function makeInternTables(): InternTables {
  return { models: [], sessions: [], modelIndex: new Map(), sessionIndex: new Map() };
}

function intern(table: string[], index: Map<string, number>, value: string): number {
  const existing = index.get(value);
  if (existing !== undefined) return existing;
  const next = table.length;
  table.push(value);
  index.set(value, next);
  return next;
}

function serializeFile(entry: CachedFile, tables: InternTables): SerializedFile {
  const serializeRecord = (record: UsageRecord): SerializedRecord => {
    const row: [...SerializedRecord] = [
      record.timestampMs,
      intern(tables.models, tables.modelIndex, record.model),
      intern(tables.sessions, tables.sessionIndex, record.sessionId),
      record.totals.uncachedInputTokens,
      record.totals.cachedInputTokens,
      record.totals.cacheCreationTokens,
      record.totals.outputTokens,
      record.totals.reasoningTokens,
      record.dedupeKey,
      record.reportedCostUsd,
      SPEEDS.indexOf(record.speed),
      record.rateModel === undefined
        ? null
        : intern(tables.models, tables.modelIndex, record.rateModel),
    ];
    const oneHour = record.cacheCreation1hTokens ?? 0;
    const turnId = record.unresolvedServiceTierTurnId;
    const modelCalls = (record.modelCalls ?? 1) > 1 ? record.modelCalls : undefined;
    const hasTurnColumn = turnId !== undefined || modelCalls !== undefined;
    if (record.provisional || oneHour > 0 || hasTurnColumn) {
      row.push(record.provisional ? 1 : 0);
    }
    if (oneHour > 0 || hasTurnColumn) row.push(oneHour);
    if (hasTurnColumn) row.push(turnId ?? null);
    if (modelCalls !== undefined) row.push(modelCalls);
    return row;
  };
  return {
    ...(entry.requiresReparse ? { reparse: true as const } : {}),
    s: entry.size,
    m: entry.mtimeMs,
    p: entry.provider,
    r: entry.records.map(serializeRecord),
    x: entry.undatedMalformedRecords,
    ...(entry.malformedRecords.length === 0 ? {} : { xd: entry.malformedRecords }),
    t: entry.tailRecords.map(serializeRecord),
    tx: entry.tailUndatedMalformedRecords,
    ...(entry.tailMalformedRecords.length === 0 ? {} : { txd: entry.tailMalformedRecords }),
    ...(entry.position.fileId === undefined ? {} : { fi: entry.position.fileId }),
    o: entry.position.resumeOffset,
    gl: entry.position.guardLength,
    gh: entry.position.guardHash,
    cs: entry.position.state,
  };
}

/** Yields the document in pieces so large caches never become one string; growing intern tables preserve indexes, retaining unused strings until restart. */
export function makeScanCacheWriter(): (
  cache: ScanCache,
  extra: Readonly<Record<string, unknown>>,
) => Iterable<string> {
  const tables = makeInternTables();
  function* encode(entries: readonly (readonly [string, CachedFile])[], extra: object) {
    yield '{"files":{';
    for (const [index, [path, entry]] of entries.entries()) {
      yield `${index === 0 ? "" : ","}${JSON.stringify(path)}:${JSON.stringify(serializeFile(entry, tables))}`;
    }
    // Encoded after the files, which may have added to the intern tables.
    const tail = JSON.stringify({
      ...extra,
      version: USAGE_SCAN_CACHE_VERSION,
      grokTurnFallback: true,
      piCacheWrite1h: true,
      models: tables.models,
      sessions: tables.sessions,
    });
    yield `},${tail.slice(1)}`;
  }
  // Snapshot now: the encoding runs later, while the file is written.
  return (cache, extra) => encode([...cache], extra);
}

type PathRange = [start: number, count: number];
const isPathOrder = Schema.is(Schema.Array(Schema.Tuple([Schema.Int, Schema.Int])));

function rowCount(entry: CachedFile) {
  return (
    1 +
    entry.records.length +
    entry.tailRecords.length +
    entry.malformedRecords.length +
    entry.tailMalformedRecords.length
  );
}

/**
 * File order carries dedupe precedence, so a changes file saves it as ranges over the base paths
 * followed by the paths the changes add. A path in no range was removed.
 */
export function scanCacheBase(id: string, files: ScanCache, paths = [...files.keys()]) {
  const indexes = new Map(paths.map((path, index) => [path, index]));
  const entries = new WeakSet(files.values());
  let baseRows = 0;
  for (const entry of files.values()) baseRows += rowCount(entry);
  return {
    id,
    /** Undefined when the base must be rewritten: a quarter of either side is new or obsolete. */
    changes(current: ScanCache) {
      const changes: ScanCache = new Map();
      const order: PathRange[] = [];
      let next = indexes.size;
      let totalRows = 0;
      let unchangedRows = 0;
      for (const [path, entry] of current) {
        const baseIndex = indexes.get(path);
        const index = baseIndex ?? next++;
        const last = order.at(-1);
        if (last !== undefined && last[0] + last[1] === index) last[1] += 1;
        else order.push([index, 1]);
        const rows = rowCount(entry);
        totalRows += rows;
        if (baseIndex !== undefined && entries.has(entry)) unchangedRows += rows;
        else changes.set(path, entry);
      }
      if (
        (totalRows - unchangedRows) * 4 >= totalRows ||
        (baseRows - unchangedRows) * 4 >= baseRows
      ) {
        return undefined;
      }
      const appendOnly = order.length === 1 && current.size === next;
      return { files: changes, order: appendOnly ? undefined : order };
    },
    /** Undefined when the saved order does not fit this base. */
    restoreOrder(
      overlaid: ScanCache,
      patch: { readonly paths: readonly string[]; readonly order?: unknown },
    ): ScanCache | undefined {
      if (patch.order === undefined) return overlaid;
      if (!isPathOrder(patch.order)) return undefined;
      const ordered = [...paths, ...patch.paths.filter((path) => !indexes.has(path))];
      const restored: ScanCache = new Map();
      for (const [start, count] of patch.order) {
        if (start < 0 || count <= 0 || start + count > ordered.length) return undefined;
        for (const path of ordered.slice(start, start + count)) {
          const entry = overlaid.get(path);
          if (entry !== undefined) restored.set(path, entry);
        }
      }
      return restored;
    },
  };
}

function isRecordArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

const isProviderKind = Schema.is(UsageProviderKind);

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Absent is no timestamps; anything else must be a list of finite times. */
function decodeTimestamps(value: unknown): readonly number[] | null {
  if (value === undefined) return [];
  return Array.isArray(value) && value.every(Number.isFinite) ? (value as number[]) : null;
}

/**
 * The entry layouts this build reads, named for the build that wrote them.
 * Fork entries always carry malformed counts (`x`, `tx`); upstream's never do.
 */
type EntryLayout =
  | "current"
  | "forkV22"
  | "forkV21"
  | "forkV20"
  | "forkV19"
  | "forkV18"
  | "forkV13"
  | "forkV12"
  | "forkV11"
  | "forkV10"
  | "forkV9"
  | "forkV8"
  | "forkV7"
  | "forkV6"
  | "forkV5"
  | "forkV4"
  | "upstreamV22"
  | "upstreamV21"
  | "upstreamV20"
  | "upstreamV19"
  | "upstreamV18"
  | "upstreamV17"
  | "upstreamV16"
  | "upstreamV15"
  | "upstreamV14"
  | "upstreamV13"
  | "upstreamV12"
  | "upstreamV11"
  | "upstreamV10"
  | "upstreamV9"
  | "upstreamV8"
  | "upstreamV7"
  | "upstreamV6"
  | "upstreamV5"
  | "upstreamV4";

function entryLayout(version: number, entry: Partial<SerializedFile>): EntryLayout | null {
  if (version === USAGE_SCAN_CACHE_VERSION) return "current";
  const fork = entry.x !== undefined || entry.tx !== undefined;
  if (version === 22) return fork ? "forkV22" : "upstreamV22";
  if (version === 21) return fork ? "forkV21" : "upstreamV21";
  if (version === 20) return fork ? "forkV20" : "upstreamV20";
  if (version === 19) return fork ? "forkV19" : "upstreamV19";
  if (version === 18) return fork ? "forkV18" : "upstreamV18";
  if (version === 17) return fork ? null : "upstreamV17";
  if (version === 16) return fork ? null : "upstreamV16";
  if (version === 15) return fork ? null : "upstreamV15";
  if (version === 14) return fork ? null : "upstreamV14";
  if (version === 13) return fork ? "forkV13" : "upstreamV13";
  if (version === 12) return fork ? "forkV12" : "upstreamV12";
  if (version === 11) return fork ? "forkV11" : "upstreamV11";
  if (version === 10) return fork ? "forkV10" : "upstreamV10";
  if (version === 9) return fork ? "forkV9" : "upstreamV9";
  if (version === 8) return fork ? "forkV8" : "upstreamV8";
  if (version === 7) return fork ? "forkV7" : "upstreamV7";
  if (version === 6) return fork ? "forkV6" : "upstreamV6";
  if (version === 5) return fork ? "forkV5" : "upstreamV5";
  if (version === 4) return fork ? "forkV4" : "upstreamV4";
  return null;
}

/** Shortest row each layout writes; the columns after it are absent. */
const ROW_LENGTH: Record<EntryLayout, number> = {
  current: 12,
  forkV22: 12,
  forkV21: 12,
  forkV20: 12,
  forkV19: 12,
  forkV18: 12,
  forkV13: 12,
  forkV12: 12,
  forkV11: 12,
  forkV10: 12,
  forkV9: 12,
  forkV8: 12,
  forkV7: 12,
  forkV6: 12,
  forkV5: 12,
  forkV4: 10,
  upstreamV22: 11,
  upstreamV21: 11,
  upstreamV20: 11,
  upstreamV19: 11,
  upstreamV18: 11,
  upstreamV17: 11,
  upstreamV16: 11,
  upstreamV15: 11,
  upstreamV14: 11,
  upstreamV13: 11,
  upstreamV12: 11,
  upstreamV11: 11,
  upstreamV10: 11,
  upstreamV9: 11,
  upstreamV8: 11,
  upstreamV7: 11,
  upstreamV6: 11,
  upstreamV5: 11,
  upstreamV4: 11,
};

/** Layouts whose speed column may hold ultrafast, not just the legacy `fast` flag. */
const ULTRAFAST_LAYOUTS: ReadonlySet<EntryLayout> = new Set([
  "current",
  "forkV22",
  "forkV21",
  "forkV20",
  "forkV19",
  "forkV18",
  "forkV13",
  "forkV12",
  "forkV11",
  "forkV10",
  "forkV9",
  "forkV8",
  "forkV7",
  "forkV6",
  "upstreamV22",
  "upstreamV21",
  "upstreamV20",
  "upstreamV19",
  "upstreamV18",
  "upstreamV17",
  "upstreamV16",
  "upstreamV15",
  "upstreamV14",
  "upstreamV13",
  "upstreamV12",
  "upstreamV11",
  "upstreamV10",
  "upstreamV9",
  "upstreamV8",
  "upstreamV7",
  "upstreamV6",
  "upstreamV5",
]);

/** Layouts whose rows always carry `rateModel`; upstream's may append it. */
const RATE_MODEL_LAYOUTS: ReadonlySet<EntryLayout> = new Set([
  "current",
  "forkV22",
  "forkV21",
  "forkV20",
  "forkV19",
  "forkV18",
  "forkV13",
  "forkV12",
  "forkV11",
  "forkV10",
  "forkV9",
  "forkV8",
  "forkV7",
  "forkV6",
  "forkV5",
]);

/**
 * Rebuilds the cache, migrating older layouts. Migrated entries keep their records (the transcript
 * may be gone) but mark incompatible entries for reparsing.
 */
export function decodeScanCache(
  document: unknown,
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
): ScanCache {
  const cache: ScanCache = new Map();
  const isValidState = makeStateValidator(formats);
  if (typeof document !== "object" || document === null) return cache;

  const root = document as Partial<SerializedCache>;
  const version = root.version;
  if (
    typeof version !== "number" ||
    version < OLDEST_MIGRATED_VERSION ||
    version > USAGE_SCAN_CACHE_VERSION
  ) {
    return cache;
  }
  if (!isRecordArray(root.models) || !isRecordArray(root.sessions)) return cache;
  if (typeof root.files !== "object" || root.files === null) return cache;

  if (!root.models.every((value) => typeof value === "string")) return cache;
  if (!root.sessions.every((value) => typeof value === "string")) return cache;
  const models = root.models as readonly string[];
  const sessions = root.sessions as readonly string[];

  // Reject entire corrupt entries; partial survivors would appear warm and hide usage until the file changes.
  const decodeRecords = (
    rows: readonly unknown[],
    provider: UsageProviderKind,
    layout: EntryLayout,
  ): UsageRecord[] | null => {
    const records: UsageRecord[] = [];
    // Fork v7+ layouts append provisional and one-hour columns, v8+ a tier turn, and v20+ model
    // calls; upstream v7+ put a nullable tier turn where the fork's provisional flag sits, v13+
    // their one-hour count after it, and v18+ model calls where the fork's tier turn sits.
    const forkModelCalls =
      layout === "current" || layout === "forkV22" || layout === "forkV21" || layout === "forkV20";
    const upstreamModelCalls =
      layout === "upstreamV22" ||
      layout === "upstreamV21" ||
      layout === "upstreamV20" ||
      layout === "upstreamV19" ||
      layout === "upstreamV18";
    const forkTurnColumn =
      forkModelCalls ||
      layout === "forkV19" ||
      layout === "forkV18" ||
      layout === "forkV13" ||
      layout === "forkV12" ||
      layout === "forkV11" ||
      layout === "forkV10" ||
      layout === "forkV9" ||
      layout === "forkV8";
    const forkColumns = forkTurnColumn || layout === "forkV7";
    const upstreamOneHourColumn =
      upstreamModelCalls ||
      layout === "upstreamV17" ||
      layout === "upstreamV16" ||
      layout === "upstreamV15" ||
      layout === "upstreamV14" ||
      layout === "upstreamV13";
    const upstreamTurnColumn =
      upstreamOneHourColumn ||
      layout === "upstreamV12" ||
      layout === "upstreamV11" ||
      layout === "upstreamV10" ||
      layout === "upstreamV9" ||
      layout === "upstreamV8" ||
      layout === "upstreamV7";
    const modelCallsColumn = forkModelCalls ? 15 : upstreamModelCalls ? 14 : undefined;
    const minimumRowLength = ROW_LENGTH[layout];
    const alwaysHasRateModel = RATE_MODEL_LAYOUTS.has(layout);
    const isUpstreamLayout = layout.startsWith("upstream");
    const recordsUltrafast = ULTRAFAST_LAYOUTS.has(layout);
    const isClaude = provider === "claude";
    const isPi = provider === "pi";
    const isLegacyGrok =
      provider === "grok" &&
      !forkModelCalls &&
      layout !== "forkV19" &&
      layout !== "forkV18" &&
      !upstreamModelCalls &&
      layout !== "upstreamV17";
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!Array.isArray(row) || row.length < minimumRowLength) return null;
      const timestampMs = row[0];
      const modelIndex = row[1];
      const sessionIndex = row[2];
      const uncached = row[3];
      const cached = row[4];
      const cacheCreation = row[5];
      const output = row[6];
      const reasoning = row[7];
      const dedupeKey = row[8];
      const reportedCostUsd = row[9];
      const speedIndex = row[10];
      const rateModelIndex = row[11];
      const provisional = forkColumns ? row[12] : undefined;
      const cacheCreation1hTokens = forkColumns || upstreamOneHourColumn ? row[13] : undefined;
      const turnColumn = forkTurnColumn ? row[14] : upstreamTurnColumn ? row[12] : undefined;
      const unresolvedServiceTierTurnId = turnColumn === null ? undefined : turnColumn;
      const modelCalls = modelCallsColumn === undefined ? undefined : row[modelCallsColumn];

      // Fork v4 predates fast mode. A legacy `fast` flag (0 or 1) is the
      // speed index it maps to; only later tier-aware layouts record ultrafast.
      const speed =
        layout === "forkV4"
          ? "standard"
          : typeof speedIndex === "number" && (speedIndex <= 1 || recordsUltrafast)
            ? SPEEDS[speedIndex]
            : undefined;
      const hasRateModel =
        alwaysHasRateModel || (isUpstreamLayout && row.length > minimumRowLength);
      const rateModel =
        hasRateModel && typeof rateModelIndex === "number" ? models[rateModelIndex] : undefined;
      if (hasRateModel && rateModelIndex != null && rateModel === undefined) return null;
      const model = typeof modelIndex === "number" ? models[modelIndex] : undefined;
      if (
        typeof timestampMs !== "number" ||
        !Number.isFinite(timestampMs) ||
        model === undefined ||
        typeof uncached !== "number" ||
        !Number.isFinite(uncached) ||
        typeof cached !== "number" ||
        !Number.isFinite(cached) ||
        typeof cacheCreation !== "number" ||
        !Number.isFinite(cacheCreation) ||
        typeof output !== "number" ||
        !Number.isFinite(output) ||
        typeof reasoning !== "number" ||
        !Number.isFinite(reasoning) ||
        speed === undefined ||
        (provisional !== undefined && provisional !== 0 && provisional !== 1) ||
        (cacheCreation1hTokens !== undefined && !isCount(cacheCreation1hTokens)) ||
        (unresolvedServiceTierTurnId !== undefined &&
          typeof unresolvedServiceTierTurnId !== "string") ||
        (modelCalls !== undefined && !isCount(modelCalls))
      ) {
        return null;
      }

      // Unchanged and deleted transcripts may only exist in the cache, so the
      // parser cannot remove their previously saved synthetic rows.
      if (isClaude && model === CLAUDE_SYNTHETIC_MODEL) continue;
      if (isPi && model.startsWith(`${PI_FAUX_PROVIDER}/`)) continue;

      const record: { -readonly [K in keyof UsageRecord]: UsageRecord[K] } = {
        provider,
        timestampMs,
        model,
        sessionId: (typeof sessionIndex === "number" ? sessions[sessionIndex] : undefined) ?? "",
        totals: {
          uncachedInputTokens: uncached,
          cachedInputTokens: cached,
          cacheCreationTokens: cacheCreation,
          outputTokens: output,
          reasoningTokens: reasoning,
        },
        reportedCostUsd: typeof reportedCostUsd === "number" ? reportedCostUsd : null,
        speed,
        dedupeKey:
          typeof dedupeKey !== "string"
            ? null
            : // Saved copies of moved transcripts must still match the re-parsed v17 key.
              isLegacyGrok &&
                dedupeKey.endsWith(`:${model}`) &&
                !dedupeKey.endsWith(`:${timestampMs}:${model}`)
              ? `${dedupeKey.slice(0, -model.length)}${timestampMs}:${model}`
              : dedupeKey,
      };
      if (rateModel !== undefined) record.rateModel = rateModel;
      if (cacheCreation1hTokens) record.cacheCreation1hTokens = cacheCreation1hTokens;
      if (modelCalls !== undefined && modelCalls > 1) record.modelCalls = modelCalls;
      if (unresolvedServiceTierTurnId !== undefined) {
        record.unresolvedServiceTierTurnId = unresolvedServiceTierTurnId;
      }
      if (provisional === 1) record.provisional = true;
      records.push(record);
    }
    return records;
  };

  for (const [path, raw] of Object.entries(root.files)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Partial<SerializedFile>;
    const layout = entryLayout(version, entry);
    if (layout === null) continue;
    if (typeof entry.s !== "number" || typeof entry.m !== "number") continue;
    if (!isProviderKind(entry.p)) continue;
    if (!isRecordArray(entry.r) || !isRecordArray(entry.t)) continue;
    const countsMalformed = !layout.startsWith("upstream");
    if (countsMalformed && (!isCount(entry.x) || !isCount(entry.tx))) continue;
    // Upstream's whole-file count is kept for deleted transcripts; a live one re-parses.
    if (!countsMalformed && entry.mr !== undefined && !isCount(entry.mr)) continue;
    // Fork counts are undated through v18; upstream v17+ may date its whole-file count.
    const forkDated = countsMalformed && version >= 19;
    const malformedRecords = decodeTimestamps(
      forkDated ? entry.xd : countsMalformed ? undefined : entry.mt,
    );
    const tailMalformedRecords = decodeTimestamps(forkDated ? entry.txd : undefined);
    if (malformedRecords === null || tailMalformedRecords === null) continue;
    const upstreamDated = !countsMalformed && entry.mt !== undefined;
    if (upstreamDated && malformedRecords.length !== entry.mr) continue;
    const undatedMalformedRecords = countsMalformed
      ? (entry.x ?? 0)
      : upstreamDated
        ? 0
        : (entry.mr ?? 0);
    const tailUndatedMalformedRecords = countsMalformed ? (entry.tx ?? 0) : 0;
    // Position fields feed byte offsets and a Buffer allocation in the reader,
    // so anything outside their real ranges must reject the entry: a bogus
    // guard length would otherwise fail every parse of the file, silently
    // dropping its usage instead of costing the documented cold re-parse.
    if (
      typeof entry.o !== "number" ||
      !Number.isSafeInteger(entry.o) ||
      entry.o < 0 ||
      typeof entry.gl !== "number" ||
      !Number.isSafeInteger(entry.gl) ||
      entry.gl < 0 ||
      entry.gl > GUARD_LENGTH ||
      entry.gl > entry.o ||
      typeof entry.gh !== "number" ||
      !Number.isFinite(entry.gh)
    ) {
      continue;
    }
    const requiresReparse =
      entry.reparse === true ||
      !countsMalformed ||
      layout === "forkV4" ||
      (entry.p === "pi" && root.piCacheWrite1h !== true) ||
      // Older Codex reducers lack request ledgers, rewind repair, and dated baselines.
      (entry.p === "codex" && version < 18) ||
      // Fork caches through v20 did not count advisor thinking tokens.
      (entry.p === "claude" && version < 21) ||
      // Older Grok reducers missed negative model costs and the all-zero turn fallback.
      (entry.p === "grok" && (version < 22 || root.grokTurnFallback !== true)) ||
      // v18 counts cannot be limited to a window where the reducer can date its diagnostics.
      (layout === "forkV18" &&
        formats.get(entry.p)?.readMalformedRecords !== undefined &&
        undatedMalformedRecords + tailUndatedMalformedRecords > 0);
    const migrated = layout !== "current" && requiresReparse;
    // A corrupt state must not attribute appended usage to another model or replay copied history.
    if (!migrated && !isValidState(entry.p, entry.cs)) continue;
    const resumable = !requiresReparse;

    const provider = entry.p;
    const records = decodeRecords(entry.r, provider, layout);
    const tailRecords = decodeRecords(entry.t, provider, layout);
    if (records === null || tailRecords === null) continue;

    cache.set(path, {
      ...(requiresReparse ? { requiresReparse: true as const } : {}),
      size: entry.s,
      mtimeMs: entry.m,
      provider,
      records,
      malformedRecords,
      undatedMalformedRecords,
      tailRecords,
      tailMalformedRecords,
      tailUndatedMalformedRecords,
      position: resumable
        ? {
            ...(typeof entry.fi === "string" ? { fileId: entry.fi } : {}),
            resumeOffset: entry.o,
            guardLength: entry.gl,
            guardHash: entry.gh,
            state: entry.cs,
          }
        : { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
    });
  }

  return cache;
}

/**
 * Whether a persisted reducer state is valid for its provider: `null`, or one
 * the provider's transcript format schema accepts. Providers without a
 * transcript format (scan readers such as OpenCode and Cursor) keep their
 * retained records but never carry state.
 */
function makeStateValidator(
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
): (provider: UsageProviderKind, value: unknown) => boolean {
  const validators = new Map(
    [...formats].flatMap(([provider, format]) =>
      format.state === undefined ? [] : [[provider, Schema.is(format.state.schema)] as const],
    ),
  );
  return (provider, value) => value === null || (validators.get(provider)?.(value) ?? false);
}

/** Pass only newline-terminated records: an unterminated tail can still change, so the aggregator merges it per scan. */
export function dedupeWithinFile(records: readonly UsageRecord[]): readonly UsageRecord[] {
  const kept: UsageRecord[] = [];
  const firstIndex = new Map<string, number>();
  for (const record of records) {
    if (record.dedupeKey !== null) {
      const index = firstIndex.get(record.dedupeKey);
      if (index !== undefined) {
        kept[index] = mergeUsageCopies(kept[index]!, record);
        continue;
      }
      firstIndex.set(record.dedupeKey, kept.length);
    }
    kept.push(record);
  }
  return kept;
}

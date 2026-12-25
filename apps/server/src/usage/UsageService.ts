/**
 * Reads every driver's usage history into priced buckets. Transcripts are memoised per file by
 * `(size, mtime)` and grown files resume from their cached parse position; slow scan readers may
 * answer from cache while `refreshing` (`awaitRefresh` waits). Local scan sources' records stay in
 * the scan cache, so history survives a source losing rows or disappearing.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest inside the pure usage summary builder.
import * as NodeCrypto from "node:crypto";
import {
  defaultInstanceIdForDriver,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import {
  providerInstanceConfigEnabledFlag,
  resolveProviderInstanceEnabled,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import {
  type UsageAccessRequest,
  type UsageProviderKind,
  type UsageSource,
  type UsagePricing,
  type UsageSummaryInput,
  USAGE_CONTRACT_VERSION,
  UsageSummary,
  UsageReadError,
} from "@t3tools/contracts/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { ATOMIC_WRITE_TEMP_PREFIX, writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { formatMalformedUsageWarning } from "@t3tools/shared/usageFormat";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BUILT_IN_USAGE_DRIVERS, type BuiltInUsageReadersEnv } from "../provider/builtInDrivers.ts";
import type { ProviderDriver } from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type {
  ProviderUsageInstance,
  ProviderUsageScan,
  TranscriptUsageFormat,
  UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { grokSessionsDirectory, grokUsageFormat } from "./grokTranscriptUsage.ts";
import {
  canonicalModelFilter,
  makeUsageDayFormatter,
  preAggregateFileRecords,
  resolveModelAliases,
  usageTimestampFilter,
  UsageAggregator,
  type PreAggregatedFileRollup,
} from "./usageAggregation.ts";
import {
  createOverrideRateTable,
  isUnlistedModel,
  parseRateTable,
  type RateTable,
  sameRateTable,
} from "./usagePricing.ts";
import { piLaunchSessionDir } from "@t3tools/provider-pi/server/usage";
import {
  DESKTOP_HOST_SCOPE_ENV,
  hashCacheDiscriminator,
  listTranscriptFiles,
  readDirectoryVolumeId,
  readPhysicalSourceId,
  readTranscriptRecords,
} from "./usageTranscriptReader.ts";
import {
  decodeScanCache,
  dedupeWithinFile,
  LEGACY_SCAN_CACHE_FILE_NAMES,
  makeScanCacheWriter,
  SCAN_CACHE_FILE_NAME,
  scanCacheBase,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";

const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const LITELLM_RATES_API_URL =
  "https://api.github.com/repos/BerriAI/litellm/contents/model_prices_and_context_window.json?ref=main";

const RATES_TTL_MS = 24 * 60 * 60 * 1000;

const RATES_REFRESH_FLOOR_MS = 60 * 1000;

// mtime slack includes writes just before local midnight on the window's first day.
const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;
const MAX_HOURLY_WINDOW_MS = 24 * 60 * 60 * 1000;

const STALE_TEMP_DIRECTORY_MS = 60 * 60 * 1000;

const TRANSCRIPT_READ_CONCURRENCY = 4;
const PERSIST_DEBOUNCE_MS = 2_000;
const SUMMARY_CACHE_CAPACITY = 16;
const PERSISTED_SUMMARY_LIMIT = 6;
const SUMMARY_DISK_CACHE_FILE_NAME = "usage-summary-cache-v1.json";
const FILE_ROLLUP_CONTEXT_LIMIT = 2;

const transcriptReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "transcripts" ? [{ driver, reader: driver.usage }] : [],
);

const scanReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "scan" ? [{ driver, reader: driver.usage }] : [],
);

const providerRateModels = new Map(
  BUILT_IN_USAGE_DRIVERS.flatMap(({ usage }) =>
    usage?.rateModel === undefined ? [] : [[usage.provider, usage.rateModel] as const],
  ),
);

const transcriptFormats = new Map(
  transcriptReaders.map(({ reader }) => [reader.provider, reader.format] as const),
);
transcriptFormats.set("grok", grokUsageFormat);

interface TranscriptSource {
  readonly provider: UsageProviderKind;
  readonly format: TranscriptUsageFormat<unknown>;
  readonly dir: string;
  readonly volumeId: string;
  readonly transcriptDirs: readonly string[];
  readonly physicalSourceId?: string;
  readonly fileName?: string;
}

const RatesCacheFile = Schema.Struct({
  fetchedAtMs: Schema.Number,
  document: Schema.Unknown,
});
const decodeRatesCache = Schema.decodeUnknownEffect(Schema.fromJsonString(RatesCacheFile));
const encodeRatesCache = Schema.encodeEffect(Schema.fromJsonString(RatesCacheFile));

const PersistedSummaryCacheFile = Schema.Struct({
  version: Schema.Literal(1),
  contractVersion: Schema.Number,
  fingerprint: Schema.String,
  entries: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      summary: UsageSummary,
    }),
  ),
});
const decodePersistedSummaryCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedSummaryCacheFile),
);
const encodePersistedSummaryCache = Schema.encodeEffect(
  Schema.fromJsonString(PersistedSummaryCacheFile),
);

const ScanCacheJson = Schema.fromJsonString(Schema.Unknown);
const decodeScanCacheFile = Schema.decodeUnknownEffect(ScanCacheJson);

function decodeSnapshot(document: unknown) {
  const files = decodeScanCache(document, transcriptFormats);
  const saved = document as {
    readonly baseId?: unknown;
    readonly files?: unknown;
    readonly order?: unknown;
  } | null;
  const paths =
    typeof saved?.files === "object" && saved.files !== null ? Object.keys(saved.files) : undefined;
  return {
    files,
    paths: paths ?? [],
    order: saved?.order,
    id: typeof saved?.baseId === "string" ? saved.baseId : undefined,
    complete: paths?.length === files.size,
  };
}

const encodeUsageRecordKey = Schema.encodeSync(ScanCacheJson);
const CachedSource = Schema.Struct({
  dir: Schema.String,
  volumeId: Schema.String,
  // Keep canonical roots when a symlink disappears, so its cached files still belong here.
  transcriptDirs: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const NO_MALFORMED = { malformedRecords: [], undatedMalformedRecords: 0 } as const;

/** A saved file's committed and tentative-tail diagnostics together. */
function savedMalformed(entry: CachedFile) {
  return {
    malformedRecords:
      entry.tailMalformedRecords.length === 0
        ? entry.malformedRecords
        : [...entry.malformedRecords, ...entry.tailMalformedRecords],
    undatedMalformedRecords: entry.undatedMalformedRecords + entry.tailUndatedMalformedRecords,
  };
}

function countMalformed(entry: CachedFile): number {
  return (
    entry.malformedRecords.length +
    entry.tailMalformedRecords.length +
    entry.undatedMalformedRecords +
    entry.tailUndatedMalformedRecords
  );
}

// The retired Grok driver always resolves as disabled, so its usage follows the saved flags instead.
function grokInstanceEnabled(
  instance: Pick<ProviderInstanceConfig, "enabled" | "config">,
): boolean {
  const configEnabled = providerInstanceConfigEnabledFlag(instance.config);
  return (
    instance.enabled !== false &&
    configEnabled !== false &&
    (instance.enabled === true || configEnabled === true)
  );
}

function usageInstanceEnabled(
  instance: Pick<ProviderInstanceConfig, "driver" | "enabled" | "config">,
): boolean {
  return instance.driver === "grok"
    ? grokInstanceEnabled(instance)
    : resolveProviderInstanceEnabled(instance);
}

function isLaterRead(a: CachedFile, b: CachedFile): boolean {
  return a.mtimeMs > b.mtimeMs || (a.mtimeMs === b.mtimeMs && a.size > b.size);
}

const sharedSessionProviders: ReadonlySet<UsageProviderKind> = new Set(
  transcriptReaders.flatMap(({ reader }) =>
    reader.format.sharedSessionsAcrossFiles ? [reader.provider] : [],
  ),
);

interface FileMeta {
  readonly minTimestampMs: number;
  readonly maxTimestampMs: number;
  readonly uniqueDedupeKeys: readonly string[];
  readonly hasDedupeKey: boolean;
  readonly allHaveDedupeKey: boolean;
  readonly hasInternalDuplicateKey: boolean;
  readonly hasUnresolvedTier: boolean;
  readonly models: readonly { readonly model: string; readonly rateModel?: string }[];
  readonly sessionIds: readonly string[];
  isolatedAtCollisionVersion: number;
  isolated: boolean;
}

const fileMetaCache = new WeakMap<CachedFile, FileMeta>();

function getFileMeta(entry: CachedFile): FileMeta {
  let meta = fileMetaCache.get(entry);
  if (meta !== undefined) return meta;
  let minTimestampMs = Number.POSITIVE_INFINITY;
  let maxTimestampMs = Number.NEGATIVE_INFINITY;
  let hasUnresolvedTier = false;
  let allHaveDedupeKey = true;
  let hasInternalDuplicateKey = false;
  const dedupeKeys = new Set<string>();
  const sessionIds = new Set<string>();
  const modelSeen = new Set<string>();
  const models: Array<{ readonly model: string; readonly rateModel?: string }> = [];
  const visit = (records: readonly UsageRecord[]) => {
    for (const record of records) {
      if (record.timestampMs < minTimestampMs) minTimestampMs = record.timestampMs;
      if (record.timestampMs > maxTimestampMs) maxTimestampMs = record.timestampMs;
      if (record.dedupeKey !== null) {
        if (dedupeKeys.has(record.dedupeKey)) hasInternalDuplicateKey = true;
        else dedupeKeys.add(record.dedupeKey);
      } else {
        allHaveDedupeKey = false;
      }
      if (record.unresolvedServiceTierTurnId !== undefined) hasUnresolvedTier = true;
      if (record.sessionId.length > 0) sessionIds.add(record.sessionId);
      const modelKey =
        record.rateModel === undefined ? record.model : `${record.model}\0${record.rateModel}`;
      if (!modelSeen.has(modelKey)) {
        modelSeen.add(modelKey);
        models.push(
          record.rateModel === undefined
            ? { model: record.model }
            : { model: record.model, rateModel: record.rateModel },
        );
      }
    }
  };
  visit(entry.records);
  visit(entry.tailRecords);
  const uniqueDedupeKeys = [...dedupeKeys];
  meta = {
    minTimestampMs,
    maxTimestampMs,
    uniqueDedupeKeys,
    hasDedupeKey: uniqueDedupeKeys.length > 0,
    allHaveDedupeKey,
    hasInternalDuplicateKey,
    hasUnresolvedTier,
    models,
    sessionIds: [...sessionIds],
    isolatedAtCollisionVersion: -1,
    isolated: false,
  };
  fileMetaCache.set(entry, meta);
  return meta;
}

// Only shared sessions need cross-file dedupe; per-file occurrence counts make other keys unique.
function sharedSessions(
  files: readonly {
    readonly records: readonly UsageRecord[];
    readonly cached?: CachedFile;
  }[],
): ReadonlySet<string> {
  const firstFile = new Map<string, number>();
  const shared = new Set<string>();
  for (const [index, file] of files.entries()) {
    if (file.cached !== undefined) {
      if (!sharedSessionProviders.has(file.cached.provider)) continue;
      for (const sessionId of getFileMeta(file.cached).sessionIds) {
        const first = firstFile.get(sessionId);
        if (first === undefined) firstFile.set(sessionId, index);
        else if (first !== index) shared.add(sessionId);
      }
      continue;
    }
    let previous = "";
    for (const { provider, sessionId } of file.records) {
      if (!sharedSessionProviders.has(provider) || sessionId === previous || sessionId.length === 0)
        continue;
      previous = sessionId;
      const first = firstFile.get(sessionId);
      if (first === undefined) firstFile.set(sessionId, index);
      else if (first !== index) shared.add(sessionId);
    }
  }
  return shared;
}
const decodeCachedSources = Schema.decodeUnknownOption(
  Schema.Struct({
    sources: Schema.Record(Schema.String, CachedSource),
    coveredSince: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  }),
);

export class UsageService extends Context.Service<
  UsageService,
  {
    readonly readSummary: (input: UsageSummaryInput) => Effect.Effect<UsageSummary, UsageReadError>;
    readonly refreshRates: Effect.Effect<UsagePricing>;
  }
>()("t3/usage/UsageService") {}

export const make = Effect.gen(function* () {
  const serviceScope = yield* Effect.scope;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const hostScope = hostEnvironment[DESKTOP_HOST_SCOPE_ENV]?.trim();
  // A mount or a directory's on-disk name does not change under a running server.
  // A miss is not cached: the directory may not exist yet.
  const physicalSourceIds = new Map<string, Promise<string | undefined>>();
  const physicalSourceId = (dir: string) =>
    Effect.promise(() => {
      const cached = physicalSourceIds.get(dir);
      if (cached !== undefined) return cached;
      const id = readPhysicalSourceId(dir, hostScope, hostPlatform);
      physicalSourceIds.set(dir, id);
      void id.then((resolved) => {
        if (resolved === undefined && physicalSourceIds.get(dir) === id) {
          physicalSourceIds.delete(dir);
        }
      });
      return id;
    });
  const hostname = yield* HostProcess.Hostname;
  const readerContext = yield* Effect.context<BuiltInUsageReadersEnv>();

  const fileCache: ScanCache = new Map();
  let fileCacheVersion = 0;
  let persistedFileCacheVersion = -1;
  let dedupeCollisionVersion = 0;
  const dedupeKeyCounts = new Map<string, number>();
  const fileRollupCache = new WeakMap<CachedFile, Map<string, PreAggregatedFileRollup>>();

  const removeDedupeCounts = (entry: CachedFile) => {
    for (const key of getFileMeta(entry).uniqueDedupeKeys) {
      const count = dedupeKeyCounts.get(key);
      if (count === undefined) continue;
      if (count <= 1) dedupeKeyCounts.delete(key);
      else {
        dedupeKeyCounts.set(key, count - 1);
        if (count === 2) dedupeCollisionVersion += 1;
      }
    }
  };
  const addDedupeCounts = (entry: CachedFile) => {
    for (const key of getFileMeta(entry).uniqueDedupeKeys) {
      const next = (dedupeKeyCounts.get(key) ?? 0) + 1;
      dedupeKeyCounts.set(key, next);
      if (next === 2) dedupeCollisionVersion += 1;
    }
  };
  const setFileCache = (filePath: string, entry: CachedFile) => {
    const previous = fileCache.get(filePath);
    if (previous !== undefined) {
      removeDedupeCounts(previous);
      if (previous.provider !== entry.provider) {
        // Another provider took over this path in fileCache; invalidate the old provider's
        // freshness markers for enclosing directories so maxStaleMs cannot reuse empty cache.
        const prevPrefix = `${previous.provider}\0`;
        for (const key of lastFullScans.keys()) {
          if (
            key.startsWith(prevPrefix) &&
            key
              .slice(prevPrefix.length)
              .split("\0")
              .some((root) => isWithinDirectory(filePath, root))
          ) {
            lastFullScans.delete(key);
          }
        }
      }
    }
    addDedupeCounts(entry);
    fileCache.set(filePath, entry);
    fileCacheVersion += 1;
    if (scanCacheLoaded) scanCacheChangedSinceBoot = true;
  };
  const deleteFileCache = (filePath: string): boolean => {
    const previous = fileCache.get(filePath);
    if (previous === undefined) return false;
    removeDedupeCounts(previous);
    fileCache.delete(filePath);
    fileCacheVersion += 1;
    if (scanCacheLoaded) scanCacheChangedSinceBoot = true;
    return true;
  };
  const isIsolatedCachedFile = (entry: CachedFile): boolean => {
    if (entry.tailRecords.length > 0) return false;
    const meta = getFileMeta(entry);
    if (meta.hasUnresolvedTier || meta.hasInternalDuplicateKey) return false;
    if (meta.isolatedAtCollisionVersion === dedupeCollisionVersion) return meta.isolated;
    let isolated = true;
    for (const key of meta.uniqueDedupeKeys) {
      if (dedupeKeyCounts.get(key) !== 1) {
        isolated = false;
        break;
      }
    }
    meta.isolated = isolated;
    meta.isolatedAtCollisionVersion = dedupeCollisionVersion;
    return isolated;
  };

  // File lists and older cache entries can still hold a record after its tier is corrected.
  const resolvedRecords = new WeakMap<UsageRecord, UsageRecord>();
  const correctedRecord = (record: UsageRecord) => resolvedRecords.get(record) ?? record;
  const correctedBatch = (records: readonly UsageRecord[]) =>
    records.some((record) => resolvedRecords.has(record)) ? records.map(correctedRecord) : records;
  const sourceCache = new Map<string, typeof CachedSource.Type>();
  // Earliest window start a complete scan read each transcript directory from.
  const coveredSince = new Map<string, number>();
  // Recent completed disk scans per transcript directory (widest + latest) for `maxStaleMs` reuse.
  const lastFullScans = new Map<
    string,
    Array<{ readonly scannedAtMs: number; readonly windowStartMs: number }>
  >();
  let lastScanReaderFreshAtMs = 0;
  const coverageKey = (source: TranscriptSource) =>
    source.transcriptDirs.length === 1 && source.transcriptDirs[0] === source.dir
      ? `${source.provider}\0${source.dir}`
      : `${source.provider}\0${source.dir}\0${source.transcriptDirs.join("\0")}`;
  let cacheDirty = false;
  /**
   * One scan at a time: the caches and `cacheDirty` are shared mutable state, and concurrent scans
   * would re-parse the files the other is populating. Background refreshes and cache writes run
   * detached without this lock, so a scan awaiting a refresh cannot deadlock on it.
   */
  const scanMutex = yield* Semaphore.make(1);
  const cover = (source: TranscriptSource, windowStartMs: number) => {
    if ((coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs) return;
    coveredSince.set(coverageKey(source), windowStartMs);
    cacheDirty = true;
  };
  const recordFullScan = (source: TranscriptSource, windowStartMs: number, scannedAtMs: number) => {
    const key = coverageKey(source);
    const current = lastFullScans.get(key) ?? [];
    // Drop entries superseded by this scan (narrower or equal window, older timestamp) and cap history.
    const kept = current.filter((entry) => entry.windowStartMs < windowStartMs).slice(-31);
    kept.push({ scannedAtMs, windowStartMs });
    lastFullScans.set(key, kept);
  };
  const freshFullScanAtMs = (
    source: TranscriptSource,
    windowStartMs: number,
    nowMs: number,
    maxStaleMs: number,
  ): number | undefined => {
    const entries = lastFullScans.get(coverageKey(source));
    if (entries === undefined) return undefined;
    let newest: number | undefined;
    for (const entry of entries) {
      if (entry.windowStartMs <= windowStartMs && nowMs - entry.scannedAtMs <= maxStaleMs) {
        if (newest === undefined || entry.scannedAtMs > newest) newest = entry.scannedAtMs;
      }
    }
    return newest;
  };
  const isWithinDirectory = (filePath: string, dir: string) => {
    const relative = path.relative(dir, filePath);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };

  const ratesCachePath = path.join(config.stateDir, "usage-model-rates.json");
  const scanCachePath = path.join(config.stateDir, SCAN_CACHE_FILE_NAME);
  const legacyScanCachePaths = LEGACY_SCAN_CACHE_FILE_NAMES.map((name) =>
    path.join(config.stateDir, name),
  );
  const changesPath = `${scanCachePath}.changes`;
  const summaryCachePath = path.join(config.stateDir, SUMMARY_DISK_CACHE_FILE_NAME);
  const statFingerprint = (filePath: string) =>
    fileSystem.stat(filePath).pipe(
      Effect.map((info) => ({
        size: Number(info.size),
        mtimeMs: Option.getOrUndefined(info.mtime)?.getTime() ?? 0,
      })),
      Effect.catchCause(() => Effect.succeed({ size: 0, mtimeMs: 0 })),
    );
  const writeCacheFile = (filePath: string, contents: string | Iterable<string>) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const hostIdPath = path.join(config.baseDir, "usage-host-id");
  const explicitHostId = hostEnvironment["T3CODE_HOST_ID"]?.trim();
  const hostId =
    explicitHostId ||
    (yield* fileSystem.readFileString(hostIdPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* fileSystem.makeDirectory(config.baseDir, { recursive: true });
              const tempDirectory = yield* fileSystem.makeTempDirectoryScoped({
                directory: config.baseDir,
                prefix: "usage-host-id.",
              });
              const tempFile = path.join(tempDirectory, "identity");
              yield* fileSystem.writeFileString(tempFile, `${hostname}\n`);
              // Publish complete contents without replacing another initializer's identity.
              yield* fileSystem.link(tempFile, hostIdPath).pipe(
                Effect.catchIf(
                  (error) => error.reason._tag === "AlreadyExists",
                  () => Effect.void,
                ),
              );
              return yield* fileSystem.readFileString(hostIdPath);
            }),
          ),
      ),
      Effect.map((value) => value.trim() || hostname),
      Effect.orElseSucceed(() => hostname),
    ));
  let rates: RateTable = new Map();
  let ratesVersion = 0;
  // Keys daily file rollups; unlike ratesVersion it skips refreshes that leave every price unchanged.
  let rollupRatesVersion = 0;
  let persistedRatesVersion = 0;
  let ratesFileUpdatedSinceBoot = false;
  let ratesFetchedAtMs: number | null = null;
  let ratesLastFailedAtMs: number | null = null;
  let ratesStatus: UsagePricing["status"] = "unavailable";
  let backgroundRatesRefreshRunning = false;
  const ratesLock = yield* Semaphore.make(1);

  const pricing = (): UsagePricing => ({
    status: ratesStatus,
    source: LITELLM_RATES_URL,
    fetchedAt:
      ratesFetchedAtMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ratesFetchedAtMs)),
    knownModels: rates.size,
  });

  const fetchRates = (url: string, accept = "application/json") =>
    httpClient.get(url, { headers: { accept } }).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.map((document) => {
        const parsed = parseRateTable(document);
        return parsed.size > 0 ? { document, parsed } : null;
      }),
      Effect.timeout(10_000),
      Effect.catchCause(() => Effect.succeed(null)),
    );

  // Outside ratesLock, which a slow fetch holds: a provisional answer prices with these.
  const loadSavedRates = yield* Effect.cached(
    fileSystem.readFileString(ratesCachePath).pipe(
      Effect.flatMap((raw) => decodeRatesCache(raw)),
      Effect.map((saved) => {
        const parsed = parseRateTable(saved.document);
        if (parsed.size === 0) return;
        if (!sameRateTable(rates, parsed)) rollupRatesVersion += 1;
        rates = parsed;
        ratesVersion += 1;
        persistedRatesVersion = ratesVersion;
        ratesFetchedAtMs = saved.fetchedAtMs;
        ratesStatus = "cached";
      }),
      Effect.ignoreCause,
    ),
  );

  const fetchAndSaveRates = Effect.fn("UsageService.fetchAndSaveRates")(function* () {
    const now = yield* Clock.currentTimeMillis;
    let fetched = yield* fetchRates(LITELLM_RATES_URL);
    if (fetched === null) {
      fetched = yield* fetchRates(LITELLM_RATES_API_URL, "application/vnd.github.raw+json");
    }
    if (fetched === null) {
      ratesLastFailedAtMs = yield* Clock.currentTimeMillis;
      if (rates.size > 0) ratesStatus = "cached";
      return;
    }

    if (!sameRateTable(rates, fetched.parsed)) rollupRatesVersion += 1;
    rates = fetched.parsed;
    ratesVersion += 1;
    ratesFileUpdatedSinceBoot = true;
    ratesFetchedAtMs = now;
    ratesLastFailedAtMs = null;
    ratesStatus = "fresh";

    const savedRatesVersion = ratesVersion;
    yield* encodeRatesCache({ fetchedAtMs: now, document: fetched.document }).pipe(
      Effect.flatMap((contents) => writeCacheFile(ratesCachePath, contents)),
      Effect.tap(() =>
        Effect.sync(() => {
          persistedRatesVersion = savedRatesVersion;
        }),
      ),
      Effect.ignoreCause,
    );
  });

  const ensureRates = Effect.fn("UsageService.ensureRates")(function* (force: boolean) {
    yield* loadSavedRates;
    const now = yield* Clock.currentTimeMillis;
    const maxAgeMs = force ? RATES_REFRESH_FLOOR_MS : RATES_TTL_MS;
    if (ratesFetchedAtMs !== null && now - ratesFetchedAtMs < maxAgeMs) return;
    if (ratesLastFailedAtMs !== null && now - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS) return;

    // When cached rates are already available, refresh stale tables in the background so a slow
    // GitHub fetch never stalls Usage tab loads; forced refreshes and cold starts still await.
    if (!force && rates.size > 0) {
      ratesStatus = "cached";
      yield* Effect.uninterruptible(
        Effect.suspend(() => {
          if (backgroundRatesRefreshRunning) return Effect.void;
          backgroundRatesRefreshRunning = true;
          return ratesLock
            .withPermit(
              Effect.gen(function* () {
                const insideNow = yield* Clock.currentTimeMillis;
                if (ratesFetchedAtMs !== null && insideNow - ratesFetchedAtMs < RATES_TTL_MS) {
                  return;
                }
                if (
                  ratesLastFailedAtMs !== null &&
                  insideNow - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS
                ) {
                  return;
                }
                yield* fetchAndSaveRates();
              }),
            )
            .pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  backgroundRatesRefreshRunning = false;
                }),
              ),
              Effect.forkDetach,
              Effect.asVoid,
            );
        }),
      );
      return;
    }

    yield* ratesLock.withPermit(
      Effect.gen(function* () {
        const insideNow = yield* Clock.currentTimeMillis;
        if (ratesFetchedAtMs !== null && insideNow - ratesFetchedAtMs < maxAgeMs) return;
        if (
          ratesLastFailedAtMs !== null &&
          insideNow - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS
        ) {
          return;
        }
        yield* fetchAndSaveRates();
      }),
    );
  });

  // Rates are kept for RATES_TTL_MS, so a model released after the table was fetched would stay unpriced
  // that long. A scan that meets a model the table does not list refetches early: once per model against
  // a fresh table, with loadRates keeping RATES_REFRESH_FLOOR_MS between attempts.
  const checkedUnlistedModels = new Set<string>();
  const refreshForUnlistedModels = Effect.fn("UsageService.refreshForUnlistedModels")(function* (
    models: ReadonlySet<string>,
  ) {
    const unlisted = [...models].filter(
      (model) => !checkedUnlistedModels.has(model) && isUnlistedModel(rates, model),
    );
    if (unlisted.length === 0) return;
    yield* ensureRates(true);
    const now = yield* Clock.currentTimeMillis;
    // A failed fetch leaves the models unchecked, so a later scan tries again.
    if (ratesFetchedAtMs === null || now - ratesFetchedAtMs >= RATES_REFRESH_FLOOR_MS) return;
    for (const model of unlisted) checkedUnlistedModels.add(model);
  });

  const refreshRates = ensureRates(true).pipe(
    Effect.map(pricing),
    Effect.withSpan("UsageService.refreshRates"),
  );

  const readSettings = settingsService.getSettings.pipe(
    Effect.catchCause(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Server settings could not be read.",
          cause: Cause.squash(cause),
        }),
    ),
  );

  // Only enabled instances, and only those the user allowed; the rest are never read.
  const usageInstances = Effect.fn("UsageService.usageInstances")(function* <Config>(
    driver: ProviderDriver<Config, unknown, unknown>,
    settings: ServerSettingsValue,
    access: "allowed" | "unasked" = "allowed",
  ) {
    const entries = Object.entries(settings.providerInstances).filter(
      ([, instance]) => instance.driver === driver.driverKind,
    );
    const defaultId = defaultInstanceIdForDriver(driver.driverKind);
    if (
      driver.metadata.hasDefaultInstance !== false &&
      !Object.hasOwn(settings.providerInstances, defaultId)
    ) {
      entries.push([defaultId, { driver: driver.driverKind }]);
    }
    const decodeConfig = Schema.decodeUnknownOption(driver.configSchema);
    return yield* Effect.forEach(
      entries.filter(
        ([, instance]) =>
          usageInstanceEnabled(instance) &&
          (access === "allowed"
            ? instance.usageAccess === "allowed"
            : instance.usageAccess === undefined),
      ),
      Effect.fnUntraced(function* ([id, instance]) {
        const instanceConfig: ProviderUsageInstance<Config> = {
          instanceId: ProviderInstanceId.make(id),
          config: Option.getOrUndefined(decodeConfig(instance.config ?? {})),
          environment: yield* mergeProviderInstanceEnvironment(
            instance.environment,
            hostEnvironment,
          ),
          configured: Object.hasOwn(settings.providerInstances, id),
        };
        return instanceConfig;
      }),
    );
  });

  // Enabled instances nobody has answered for yet. Discovery can read provider settings to locate folders, but never transcripts.
  const accessRequests = Effect.fn("UsageService.accessRequests")(function* (
    settings: ServerSettingsValue,
  ) {
    const requests: Array<UsageAccessRequest> = [];
    for (const driver of BUILT_IN_USAGE_DRIVERS) {
      const reader = driver.usage;
      if (reader === undefined) continue;
      for (const instance of yield* usageInstances(driver, settings, "unasked")) {
        const paths =
          reader.kind === "transcripts"
            ? (yield* reader.directories(instance, { awaitRefresh: false })).flatMap((entry) =>
                entry.refreshing ? [] : (entry.transcriptDirs ?? [entry.dir]),
              )
            : [];
        requests.push({
          instanceId: instance.instanceId,
          driver: driver.driverKind,
          provider: reader.provider,
          paths,
        });
      }
    }
    return requests;
  });

  const resolveTranscriptDirs = Effect.fn("UsageService.resolveTranscriptDirs")(function* (
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
  ) {
    const dirs: Array<TranscriptSource> = [];
    const pending: Array<ScannedDir> = [];
    const seen = new Set<string>();
    const seenRoots = new Set<string>();
    const sourceIndexByKey = new Map<string, number>();
    const resolvePathWithFallback = (targetPath: string, cachedPath: string | undefined) =>
      fileSystem.realPath(targetPath).pipe(
        Effect.catch(() => {
          if (cachedPath !== undefined) return Effect.succeed(cachedPath);
          const parent = path.dirname(targetPath);
          if (parent === targetPath) return Effect.succeed(targetPath);
          return fileSystem.realPath(parent).pipe(
            Effect.map((realParent) => path.join(realParent, path.basename(targetPath))),
            Effect.orElseSucceed(() => targetPath),
          );
        }),
      );
    const sources = yield* Effect.forEach(transcriptReaders, ({ driver, reader }) =>
      Effect.gen(function* () {
        const directories = yield* Effect.forEach(
          yield* usageInstances(driver, settings),
          (instance) => reader.directories(instance, { awaitRefresh }),
        );
        return {
          provider: reader.provider,
          format: reader.format,
          directories: directories.flat(),
        };
      }),
    );
    // The retired ACP driver still has transcripts on disk. Honor existing usage grants.
    const grokDirectories = yield* Effect.forEach(
      Object.values(settings.providerInstances).filter(
        (instance) =>
          instance.driver === "grok" &&
          instance.usageAccess === "allowed" &&
          usageInstanceEnabled(instance),
      ),
      (instance) =>
        Effect.gen(function* () {
          const environment = yield* mergeProviderInstanceEnvironment(
            instance.environment?.filter(({ name }) =>
              ["GROK_HOME", "HOME"].includes(name.toUpperCase()),
            ),
            hostEnvironment,
          );
          return { dir: yield* grokSessionsDirectory(environment), fileName: "updates.jsonl" };
        }),
    );
    sources.push({ provider: "grok", format: grokUsageFormat, directories: grokDirectories });
    for (const { provider, format, directories } of sources) {
      for (const { dir: directory, transcriptDirs, fileName, refreshing } of directories) {
        if (refreshing) {
          const key = `${provider}\0${directory}`;
          if (seen.has(key)) continue;
          seen.add(key);
          pending.push({ provider, dir: directory, volumeId: "", files: [], refreshing });
          continue;
        }
        const sourceKey = provider + "\0" + directory;
        const previous = sourceCache.get(sourceKey);
        const dir = yield* resolvePathWithFallback(directory, previous?.dir);
        const requestedRoots =
          transcriptDirs !== undefined && transcriptDirs.length > 0 ? transcriptDirs : [directory];
        const resolvedRoots = Object.fromEntries(
          yield* Effect.forEach(
            requestedRoots,
            Effect.fnUntraced(function* (root) {
              const canonical =
                root === directory
                  ? dir
                  : yield* resolvePathWithFallback(root, previous?.transcriptDirs?.[root]);
              return [root, canonical] as const;
            }),
          ),
        );
        const roots = [...new Set(Object.values(resolvedRoots))];
        const currentVolumeId = yield* Effect.promise(() => readDirectoryVolumeId(dir));
        const needsHistoryCheck =
          previous?.dir === dir &&
          previous.volumeId !== "" &&
          currentVolumeId !== "" &&
          previous.volumeId !== currentVolumeId;
        const hasRetainedHistory =
          needsHistoryCheck &&
          fileCache
            .entries()
            .some(
              ([filePath, entry]) =>
                entry.provider === provider &&
                entry.mtimeMs >= retentionCutoffMs &&
                (entry.records.length + entry.tailRecords.length > 0 ||
                  countMalformed(entry) > 0) &&
                roots.some((root) => isWithinDirectory(filePath, root)),
            );
        const volumeId =
          previous?.dir === dir && (hasRetainedHistory || !currentVolumeId)
            ? previous.volumeId || currentVolumeId
            : currentVolumeId;
        const storedRoots = transcriptDirs === undefined ? undefined : resolvedRoots;
        const previousRoots = previous?.transcriptDirs;
        const rootsChanged =
          storedRoots === undefined
            ? previousRoots !== undefined
            : previousRoots === undefined ||
              Object.keys(previousRoots).length !== Object.keys(storedRoots).length ||
              Object.entries(storedRoots).some(
                ([root, canonical]) => previousRoots[root] !== canonical,
              );
        if (previous?.dir !== dir || previous.volumeId !== volumeId || rootsChanged) {
          sourceCache.set(sourceKey, {
            dir,
            volumeId,
            ...(storedRoots === undefined ? {} : { transcriptDirs: storedRoots }),
          });
          cacheDirty = true;
        }
        const key = `${provider}\0${dir}`;
        const uniqueRoots = roots.filter((root) => {
          const rootKey = `${provider}\0${root}`;
          if (seenRoots.has(rootKey)) return false;
          seenRoots.add(rootKey);
          return true;
        });
        // Homes can share an active directory yet keep separate archives; fold those into one source.
        const sharedIndex = sourceIndexByKey.get(key);
        if (sharedIndex !== undefined) {
          const shared = dirs[sharedIndex];
          if (shared !== undefined && uniqueRoots.length > 0) {
            dirs[sharedIndex] = {
              ...shared,
              transcriptDirs: [...shared.transcriptDirs, ...uniqueRoots],
            };
          }
          continue;
        }
        if (seen.has(key) || uniqueRoots.length === 0) continue;
        seen.add(key);
        const sourceId = yield* physicalSourceId(dir);
        sourceIndexByKey.set(key, dirs.length);
        dirs.push({
          provider,
          format,
          dir,
          volumeId,
          transcriptDirs: uniqueRoots,
          ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
          ...(fileName === undefined ? {} : { fileName }),
        });
      }
    }
    return { dirs, pending };
  });

  let base: ReturnType<typeof scanCacheBase> | undefined;
  let scanCacheLoaded = false;
  // Share first loads so concurrent readers cannot scan against a still-empty cache.
  const ensureScanCacheLoaded = yield* Effect.cached(
    Effect.gen(function* () {
      const readDocument = (filePath: string) =>
        fileSystem.readFileString(filePath).pipe(
          Effect.flatMap((raw) => decodeScanCacheFile(raw)),
          Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
          Effect.catchCause(() => Effect.succeed(null)),
        );
      // Merge older builds' snapshots only when our own is absent. A matching delta supersedes
      // its base entries even if a transcript shrank or its timestamp moved backwards.
      let current = false;
      for (const filePath of [scanCachePath, ...legacyScanCachePaths]) {
        let document = yield* readDocument(filePath);
        if (document === undefined) continue;
        if (document === null) {
          // A damaged current cache must not bring back obsolete pre-compression paths.
          if (filePath === scanCachePath) break;
          continue;
        }
        current = filePath === scanCachePath;
        if (!current) cacheDirty = true;
        const snapshot = decodeSnapshot(document);
        let decoded = snapshot.files;
        let complete = snapshot.complete;
        if (snapshot.id !== undefined) {
          const loaded = scanCacheBase(snapshot.id, decoded, snapshot.paths);
          if (current && complete) base = loaded;
          const changes = yield* readDocument(`${filePath}.changes`);
          if (changes != null) {
            const patch = decodeSnapshot(changes);
            if (patch.id === snapshot.id) {
              for (const [path, entry] of patch.files) decoded.set(path, entry);
              const restored = loaded.restoreOrder(decoded, patch);
              complete = complete && patch.complete && restored !== undefined;
              decoded = restored ?? decoded;
              document = changes;
            }
          }
        }
        for (const [path, entry] of decoded) {
          const existing = fileCache.get(path);
          if (existing === undefined || isLaterRead(entry, existing)) setFileCache(path, entry);
        }
        const sources = decodeCachedSources(document);
        if (Option.isSome(sources)) {
          for (const [key, source] of Object.entries(sources.value.sources))
            if (!sourceCache.has(key)) sourceCache.set(key, source);
          // Coverage describes the saved files, so it needs every one, in this version's format.
          if (current && complete && decoded.size > 0) {
            for (const [key, since] of Object.entries(sources.value.coveredSince ?? {}))
              coveredSince.set(key, since);
          }
        }
        if (current) break;
      }
      if (current && !cacheDirty) persistedFileCacheVersion = fileCacheVersion;
      scanCacheLoaded = true;
    }),
  );

  interface PersistedSummaryEntry {
    readonly summary: UsageSummary;
    readonly ratesVersion: number;
    readonly fileCacheVersion: number;
    readonly fromDisk?: boolean;
  }

  const persistedSummaries = new Map<string, PersistedSummaryEntry>();
  let summaryCacheDirty = false;
  let scanCacheChangedSinceBoot = false;
  let persistedFingerprint: string | undefined;
  const summaryFingerprint = Effect.gen(function* () {
    const [scan, changes, rates] = yield* Effect.all([
      statFingerprint(scanCachePath),
      statFingerprint(changesPath),
      statFingerprint(ratesCachePath),
    ]);
    return scan.size > 0
      ? [scan, changes, rates].map(({ size, mtimeMs }) => `${size}:${mtimeMs}`).join("/")
      : undefined;
  });

  const SAFE_USAGE_ENV_KEYS = new Set([
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "COPILOT_HOME",
    "HOME",
    "USERPROFILE",
    "PI_CODING_AGENT_DIR",
    "PI_CODING_AGENT_SESSION_DIR",
    "GROK_HOME",
    "OPENCODE_DATA_DIR",
    "XDG_DATA_HOME",
    "ANTIGRAVITY_DATA_DIR",
    "MUSE_HOME",
  ]);

  const persistedSummarySettings = (settings: ServerSettingsValue) => ({
    usageHistoryRetentionDays: settings.usageHistoryRetentionDays,
    usagePriceOverrides: settings.usagePriceOverrides,
    usageModelAliases: settings.usageModelAliases,
    providerInstances: Object.entries(settings.providerInstances)
      .map(([id, instance]) => {
        const instanceConfig =
          typeof instance.config === "object" && instance.config !== null
            ? (instance.config as Record<string, unknown>)
            : undefined;
        const normalizeEnvName = (name: string) =>
          hostPlatform === "win32" ? name.toUpperCase() : name;
        const safeEnvMap = new Map<string, string | null>();
        if (instance.driver === "githubCopilot" && hostEnvironment.COPILOT_HOME) {
          safeEnvMap.set(
            "COPILOT_HOME",
            `sha256:${hashCacheDiscriminator(hostEnvironment.COPILOT_HOME)}`,
          );
        }
        for (const variable of instance.environment ?? []) {
          const normalizedName = normalizeEnvName(variable.name);
          if (!SAFE_USAGE_ENV_KEYS.has(normalizedName)) continue;
          // Like mergeProviderInstanceEnvironment, an unresolved secret reference unsets the name.
          if (typeof variable.value !== "string") {
            safeEnvMap.set(normalizedName, null);
            continue;
          }
          const encodedValue = variable.sensitive
            ? `sha256:${hashCacheDiscriminator(variable.value)}`
            : variable.value;
          safeEnvMap.set(normalizedName, encodedValue);
        }
        const safeEnv = [...safeEnvMap.entries()].sort(([a], [b]) => a.localeCompare(b));
        const piSessionDir =
          instance.driver === "pi" && typeof instanceConfig?.["launchArgs"] === "string"
            ? (piLaunchSessionDir(instanceConfig["launchArgs"]) ?? null)
            : null;
        const cursorKeyVar =
          instance.driver === "cursor"
            ? instance.environment?.findLast(
                (variable) => normalizeEnvName(variable.name) === "CURSOR_API_KEY",
              )
            : undefined;
        const cursorKey = typeof cursorKeyVar?.value === "string" ? cursorKeyVar.value.trim() : "";
        // An unresolved secret unsets the name instead of inheriting it, so it needs its own key.
        const cursorAccountDiscriminator =
          cursorKeyVar !== undefined && typeof cursorKeyVar.value !== "string"
            ? "unresolved"
            : cursorKey.length > 0
              ? `sha256:${hashCacheDiscriminator(cursorKey)}`
              : null;
        return [
          id,
          instance.driver,
          usageInstanceEnabled(instance),
          instance.usageAccess ?? null,
          typeof instanceConfig?.["setupMode"] === "string" ? instanceConfig["setupMode"] : null,
          typeof instanceConfig?.["homePath"] === "string" ? instanceConfig["homePath"] : null,
          typeof instanceConfig?.["binaryPath"] === "string" ? instanceConfig["binaryPath"] : null,
          piSessionDir,
          cursorAccountDiscriminator,
          safeEnv,
        ] as const;
      })
      .sort(([a], [b]) => a.localeCompare(b)),
  });

  const persistedSummaryKey = (input: UsageSummaryInput, settings: ServerSettingsValue) =>
    JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.modelFilter ?? null,
      persistedSummarySettings(settings),
    ]);

  const rememberPersistedSummary = (
    key: string,
    summary: UsageSummary,
    entryRatesVersion: number,
    entryFileCacheVersion: number,
  ) => {
    if (persistedSummaries.has(key)) persistedSummaries.delete(key);
    persistedSummaries.set(key, {
      summary,
      ratesVersion: entryRatesVersion,
      fileCacheVersion: entryFileCacheVersion,
    });
    if (persistedSummaries.size > PERSISTED_SUMMARY_LIMIT) {
      const oldest = persistedSummaries.keys().next().value;
      if (oldest !== undefined) persistedSummaries.delete(oldest);
    }
    summaryCacheDirty = true;
  };

  const ensurePersistedSummariesLoaded = yield* Effect.cached(
    Effect.gen(function* () {
      const raw = yield* fileSystem.readFileString(summaryCachePath);
      const saved = yield* decodePersistedSummaryCache(raw);
      if (saved.contractVersion !== USAGE_CONTRACT_VERSION) return;
      if (saved.fingerprint !== (yield* summaryFingerprint)) return;
      persistedFingerprint = saved.fingerprint;
      for (const entry of saved.entries) {
        if (!persistedSummaries.has(entry.key)) {
          persistedSummaries.set(entry.key, {
            summary: entry.summary,
            ratesVersion: -1,
            fileCacheVersion: -1,
            fromDisk: true,
          });
        }
      }
    }).pipe(Effect.ignoreCause),
  );

  // Serialize writes so concurrently finished window scans cannot overwrite newer snapshots.
  const persistLock = yield* Semaphore.make(1);

  // Older builds may still share this state dir, so their cache files stay. Temp folders an aborted
  // write left behind are removed once idle for an hour, so a write in progress from another server survives.
  let staleTempDirectoriesRemoved = false;
  const removeStaleTempDirectories = Effect.gen(function* () {
    // Atomic writes share the state dir with settings saves; the idle threshold spares live ones.
    const tempPrefixes = [
      ATOMIC_WRITE_TEMP_PREFIX,
      ...[SCAN_CACHE_FILE_NAME, ...LEGACY_SCAN_CACHE_FILE_NAMES].map((fileName) => `${fileName}.`),
    ];
    const staleBeforeMs = (yield* Clock.currentTimeMillis) - STALE_TEMP_DIRECTORY_MS;
    for (const name of yield* fileSystem.readDirectory(config.stateDir)) {
      if (!tempPrefixes.some((prefix) => name.startsWith(prefix))) continue;
      const tempPath = path.join(config.stateDir, name);
      yield* fileSystem.stat(tempPath).pipe(
        Effect.flatMap((info) => {
          const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
          return info.type === "Directory" && mtimeMs !== undefined && mtimeMs <= staleBeforeMs
            ? fileSystem.remove(tempPath, { recursive: true })
            : Effect.void;
        }),
        Effect.ignore,
      );
    }
  }).pipe(Effect.ignore);

  // Clear dirty before encoding to retain concurrent changes; restore it on failure for retry.
  const persistCaches = Effect.gen(function* () {
    if (cacheDirty) {
      cacheDirty = false;
      const snapshotFileCacheVersion = fileCacheVersion;
      yield* Effect.gen(function* () {
        const changes = base?.changes(fileCache);
        const snapshot =
          changes === undefined ? scanCacheBase(NodeCrypto.randomUUID(), fileCache) : base!;
        const contents = makeScanCacheWriter()(changes?.files ?? fileCache, {
          order: changes?.order,
          baseId: snapshot.id,
          sources: Object.fromEntries(sourceCache),
          coveredSince: Object.fromEntries(coveredSince),
        });
        yield* writeCacheFile(changes === undefined ? scanCachePath : changesPath, contents);
        base = snapshot;
        persistedFileCacheVersion = snapshotFileCacheVersion;
        if (changes === undefined) yield* fileSystem.remove(changesPath).pipe(Effect.ignore);
      }).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (staleTempDirectoriesRemoved) return Effect.void;
            staleTempDirectoriesRemoved = true;
            return removeStaleTempDirectories;
          }),
        ),
        Effect.catchCause(() =>
          Effect.sync(() => {
            cacheDirty = true;
          }),
        ),
      );
    }
    if (
      summaryCacheDirty &&
      persistedSummaries.size > 0 &&
      !cacheDirty &&
      persistedFileCacheVersion === fileCacheVersion &&
      persistedRatesVersion === ratesVersion
    ) {
      const fingerprint = yield* summaryFingerprint;
      // Keep summaryCacheDirty set if the scan cache snapshot is not on disk yet or drifted from
      // in-memory state, so the next flush writes both together.
      if (
        !cacheDirty &&
        persistedFileCacheVersion === fileCacheVersion &&
        persistedRatesVersion === ratesVersion &&
        fingerprint !== undefined
      ) {
        summaryCacheDirty = false;
        const matchingEntries: Array<{ readonly key: string; readonly summary: UsageSummary }> = [];
        for (const [key, entry] of persistedSummaries) {
          const matches = entry.fromDisk
            ? !ratesFileUpdatedSinceBoot && !scanCacheChangedSinceBoot
            : entry.ratesVersion === ratesVersion && entry.fileCacheVersion === fileCacheVersion;
          if (matches) {
            matchingEntries.push({ key, summary: entry.summary });
          } else {
            persistedSummaries.delete(key);
          }
        }
        if (matchingEntries.length > 0) {
          const payload = {
            version: 1 as const,
            contractVersion: USAGE_CONTRACT_VERSION,
            fingerprint,
            entries: matchingEntries,
          };
          yield* encodePersistedSummaryCache(payload).pipe(
            Effect.flatMap((contents) => writeCacheFile(summaryCachePath, contents)),
            Effect.catchCause(() =>
              Effect.sync(() => {
                summaryCacheDirty = true;
              }),
            ),
          );
        }
      }
    }
  }).pipe(persistLock.withPermit, Effect.withSpan("UsageService.persistCaches"));

  let persistDebounceFiber: Fiber.Fiber<void> | undefined;
  const pendingPersists = new Set<Fiber.Fiber<void>>();
  const trackPersist = (effect: Effect.Effect<void>) =>
    Effect.forkDetach(effect).pipe(
      Effect.map((fiber) => {
        pendingPersists.add(fiber);
        fiber.addObserver(() => pendingPersists.delete(fiber));
        return fiber;
      }),
    );
  const schedulePersist = Effect.suspend(() => {
    if ((!cacheDirty && !summaryCacheDirty) || persistDebounceFiber !== undefined)
      return Effect.void;
    return Effect.forkDetach(
      Effect.sleep(Duration.millis(PERSIST_DEBOUNCE_MS)).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            persistDebounceFiber = undefined;
          }),
        ),
        Effect.andThen(trackPersist(persistCaches)),
        Effect.asVoid,
      ),
    ).pipe(
      Effect.map((fiber) => {
        persistDebounceFiber = fiber;
      }),
    );
  });
  const awaitPersisted = Effect.suspend(() => {
    const waiting = persistDebounceFiber;
    persistDebounceFiber = undefined;
    return (waiting !== undefined ? Fiber.interrupt(waiting) : Effect.void).pipe(
      Effect.andThen(Fiber.awaitAll([...pendingPersists])),
      Effect.andThen(
        Effect.suspend(() =>
          cacheDirty || summaryCacheDirty
            ? trackPersist(persistCaches).pipe(Effect.flatMap(Fiber.await))
            : Effect.void,
        ),
      ),
      Effect.andThen(
        Effect.forEach(
          scanReaders,
          ({ reader }) =>
            reader.awaitPersisted === undefined
              ? Effect.void
              : reader.awaitPersisted(config.stateDir).pipe(Effect.provideContext(readerContext)),
          { concurrency: "unbounded", discard: true },
        ),
      ),
      Effect.asVoid,
    );
  });
  yield* Effect.addFinalizer(() => awaitPersisted);

  /** What one transcript contributed to the scan. */
  interface FileScanResult {
    readonly records: readonly UsageRecord[];
    /** Timestamps of malformed records, so a window counts only its own. */
    readonly malformedRecords: readonly number[];
    /** Malformed records without a timestamp, counted wherever the file is. */
    readonly undatedMalformedRecords: number;
    /**
     * The file exists but could not be read. Distinct from an empty result:
     * the scan is understated by however much this file held, and the source
     * has to report that rather than call it "no usage".
     */
    readonly unreadable: boolean;
  }

  /**
   * Reads run concurrently, and the caller stores updates in walk order rather
   * than completion order: saved records of deleted transcripts aggregate in
   * cache order, where the first copy of a duplicate decides its bucket. Untraced: a scan
   * reads thousands of files, so scanTranscriptDir records the counts instead.
   */
  const readFileRecords = Effect.fnUntraced(function* (
    filePath: string,
    size: number,
    mtimeMs: number,
    provider: UsageProviderKind,
    format: TranscriptUsageFormat<unknown>,
  ): Effect.fn.Return<
    FileScanResult & {
      readonly cached?: CachedFile;
      readonly update?: { readonly entry: CachedFile; readonly replaces: CachedFile | undefined };
    }
  > {
    const cached = fileCache.get(filePath);
    // Provider is part of the identity: if both providers were ever pointed
    // at one directory, a hit parsed by the other parser must not be reused.
    if (
      cached &&
      !cached.requiresReparse &&
      cached.size === size &&
      cached.mtimeMs === mtimeMs &&
      cached.provider === provider
    ) {
      return {
        records:
          cached.tailRecords.length === 0
            ? cached.records
            : [...cached.records, ...cached.tailRecords],
        ...savedMalformed(cached),
        unreadable: false,
        cached,
      };
    }

    // Only a strictly grown file may resume. Same size with a new mtime, or
    // a shrunken file, means rewritten content; re-parse it whole.
    const resumeFrom =
      cached !== undefined &&
      !cached.requiresReparse &&
      cached.provider === provider &&
      size > cached.size
        ? cached.position
        : undefined;

    const parsed = yield* Effect.promise(() => readTranscriptRecords(filePath, format, resumeFrom));
    // A read failure is not an empty transcript: caching it under this
    // (size, mtime) would silently drop the file's usage until it changes.
    // Migrated history (requiresReparse) is exactly this fallback; the flag
    // only stops it from serving warm hits or resuming a parse.
    if (parsed === null) {
      return {
        records: cached?.provider === provider ? [...cached.records, ...cached.tailRecords] : [],
        ...(cached?.provider === provider ? savedMalformed(cached) : NO_MALFORMED),
        unreadable: true,
      };
    }

    const resumedFromCache = parsed.resumed && cached !== undefined;
    const identity = (record: UsageRecord) =>
      encodeUsageRecordKey([
        record.provider,
        record.sessionId,
        record.timestampMs,
        record.model,
        record.rateModel,
        record.totals,
        record.reportedCostUsd,
        record.dedupeKey,
      ]);
    if (!parsed.resumed && cached !== undefined && cached.provider === provider) {
      // A whole-file re-parse re-emits saved requests unresolved. Keep their saved tier
      // corrections, since the history that resolved them may no longer be available.
      // Equal requests keep their own corrections by matching occurrences in order.
      const saved = new Map<string, UsageRecord[]>();
      for (const previous of [...cached.records, ...cached.tailRecords]) {
        const corrected = correctedRecord(previous);
        const key = identity(corrected);
        const occurrences = saved.get(key);
        if (occurrences === undefined) saved.set(key, [corrected]);
        else occurrences.push(corrected);
      }
      for (const record of [...parsed.records, ...parsed.tailRecords]) {
        const corrected = saved.get(identity(record))?.shift();
        if (
          record.unresolvedServiceTierTurnId !== undefined &&
          corrected !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    if (resumedFromCache && cached.tailRecords.length > 0) {
      // Completing a tentative line reparses it. Reuse its saved correction only when the
      // same usage is emitted again, without putting inferred tiers in the parser state.
      const reparsed = [...parsed.records, ...parsed.tailRecords];
      for (const [index, previous] of cached.tailRecords.entries()) {
        const record = reparsed[index];
        const corrected = correctedRecord(previous);
        if (
          record?.unresolvedServiceTierTurnId !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined &&
          identity(record) === identity(corrected)
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    const base = resumedFromCache ? cached.records : [];
    const records = dedupeWithinFile([...base, ...parsed.records]);
    const tailRecords = parsed.tailRecords;
    const entry: CachedFile = {
      size,
      mtimeMs,
      provider,
      records,
      malformedRecords: resumedFromCache
        ? [...cached.malformedRecords, ...parsed.malformedRecords]
        : parsed.malformedRecords,
      undatedMalformedRecords:
        (resumedFromCache ? cached.undatedMalformedRecords : 0) + parsed.undatedMalformedRecords,
      tailRecords,
      tailMalformedRecords: parsed.tailMalformedRecords,
      tailUndatedMalformedRecords: parsed.tailUndatedMalformedRecords,
      position: parsed.position,
    };

    return {
      records: tailRecords.length === 0 ? records : [...records, ...tailRecords],
      ...savedMalformed(entry),
      unreadable: false,
      update: { entry, replaces: cached },
    };
  });

  interface ScannedFile extends FileScanResult {
    readonly path: string;
    readonly cached?: CachedFile;
  }

  interface ScannedDir {
    readonly provider: UsageProviderKind;
    readonly dir: string;
    readonly volumeId: string;
    readonly transcriptDirs?: readonly string[];
    readonly physicalSourceId?: string;
    readonly hostId?: string;
    readonly status?: UsageSource["status"];
    readonly message?: string;
    readonly files: readonly ScannedFile[] | null;
    /** Directories and files the walk could not list or stat. */
    readonly unreadablePaths?: number;
    /** Every transcript path the walk listed, in walk order, whatever its mtime. */
    readonly walked?: readonly string[];
    readonly refreshing?: true;
    /** Answered from saved files without walking the directory. */
    readonly fromMemory?: true;
  }

  // Reader entries without their expired cache-only records, saved once retention is confirmed unchanged.
  const readerRetentionPrunes = new Map<string, readonly UsageRecord[]>();

  /**
   * Merges a local scan source's read into the scan cache. Records it no longer returns stay
   * until retention; a reader keys copies like their originals (OpenCode keys forks by lineage).
   * These readers report read errors, not malformed counts.
   */
  const cacheReaderFiles = (
    provider: UsageProviderKind,
    files: NonNullable<ProviderUsageScan["files"]>,
    unreadable: boolean,
    retentionCutoffMs: number,
  ): ScannedFile[] =>
    files.map((file) => {
      const cached = fileCache.get(file.path);
      const keyOf = (record: UsageRecord) => record.dedupeKey ?? encodeUsageRecordKey(record);
      const recordsByKey = new Map<string, UsageRecord>();
      const expired = new Set<string>();
      for (const record of cached?.provider === provider
        ? [...cached.records, ...cached.tailRecords]
        : []) {
        const key = keyOf(record);
        if (record.timestampMs < retentionCutoffMs) expired.add(key);
        recordsByKey.set(key, record);
      }
      for (const record of file.records) {
        const key = keyOf(record);
        expired.delete(key);
        recordsByKey.set(key, record);
      }
      const saved = [...recordsByKey.values()];
      const records =
        expired.size === 0 ? saved : saved.filter((record) => !expired.has(keyOf(record)));
      if (records.length === saved.length) readerRetentionPrunes.delete(file.path);
      else readerRetentionPrunes.set(file.path, records);
      // An unchanged read keeps the entry, so upstream's summary cache stays valid between scans.
      if (
        cached?.provider === provider &&
        cached.tailRecords.length === 0 &&
        cached.records.length === saved.length &&
        cached.records.every((record, index) => record === saved[index])
      ) {
        return { path: file.path, records, ...NO_MALFORMED, unreadable };
      }
      setFileCache(file.path, {
        provider,
        size: 0,
        // The newest record, as a transcript's mtime, so retention ages out a removed source's entry.
        mtimeMs: saved.reduce((newest, record) => Math.max(newest, record.timestampMs), 0),
        records: saved,
        malformedRecords: [],
        undatedMalformedRecords: 0,
        tailRecords: [],
        tailMalformedRecords: [],
        tailUndatedMalformedRecords: 0,
        position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
      });
      cacheDirty = true;
      return { path: file.path, records, ...NO_MALFORMED, unreadable };
    });

  /**
   * The canonical form of a path that may no longer exist: a removed directory
   * resolves through its parent, as readers canonicalize it while it exists.
   */
  const canonicalPath = (target: string) =>
    fileSystem.realPath(target).pipe(
      Effect.catch(() =>
        fileSystem
          .realPath(path.dirname(target))
          .pipe(Effect.map((parent) => path.join(parent, path.basename(target)))),
      ),
      Effect.orElseSucceed(() => target),
    );

  /**
   * The stable identity of a local scan source: its canonical directory and
   * filesystem identity, kept after the directory is removed so its retained
   * history reports under the same fingerprint.
   */
  const readerSource = Effect.fnUntraced(function* (provider: UsageProviderKind, root: string) {
    const key = `${provider}\0${root}`;
    const previous = sourceCache.get(key);
    const dir = yield* fileSystem
      .realPath(root)
      .pipe(Effect.orElseSucceed(() => previous?.dir ?? root));
    const currentVolumeId = yield* Effect.promise(() => readDirectoryVolumeId(dir));
    const volumeId =
      previous !== undefined && previous.dir === dir
        ? previous.volumeId || currentVolumeId
        : currentVolumeId;
    if (previous === undefined || previous.dir !== dir || previous.volumeId !== volumeId) {
      sourceCache.set(key, { dir, volumeId });
      cacheDirty = true;
    }
    return { dir, volumeId };
  });

  /**
   * Walks and parses one transcript directory. Returns `null` when another
   * directory already claimed the same filesystem identity (`seenRootIdentities`).
   */
  const scanTranscriptDir = Effect.fn("UsageService.scanTranscriptDir")(function* (
    source: TranscriptSource,
    windowStartMs: number,
    seenRootIdentities: Set<string>,
    fromMemory: boolean,
  ) {
    const { provider, format, dir, volumeId, transcriptDirs, physicalSourceId, fileName } = source;
    const identity = {
      provider,
      dir,
      volumeId,
      transcriptDirs,
      ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
    };
    const rootPresence = yield* Effect.forEach(
      transcriptDirs,
      Effect.fnUntraced(function* (root) {
        // Treat existence-check errors (e.g. permission failures) as present so the walk reports unread paths.
        const exists = yield* fileSystem.exists(root).pipe(Effect.orElseSucceed(() => true));
        return { root, exists };
      }),
    );
    const presentRoots = rootPresence.filter((entry) => entry.exists);
    if (presentRoots.length === 0) {
      if (!fromMemory) {
        cover(source, windowStartMs);
        recordFullScan(source, windowStartMs, yield* Clock.currentTimeMillis);
      }
      return { ...identity, files: null } satisfies ScannedDir;
    }
    if (volumeId.length > 0) {
      const rootIdentity = `${provider}\0${volumeId}`;
      if (seenRootIdentities.has(rootIdentity)) return null;
      seenRootIdentities.add(rootIdentity);
    }
    // scanSummary aggregates the saved files, as it does for a deleted directory.
    if (fromMemory) return { ...identity, files: [], fromMemory: true } satisfies ScannedDir;
    const { files, walked, failedPaths } = yield* Effect.promise(() =>
      listTranscriptFiles(
        presentRoots.map(({ root }) => root),
        windowStartMs,
        fileName === undefined ? undefined : { fileName },
      ),
    );
    const read = yield* Effect.forEach(
      files,
      (file) =>
        readFileRecords(file.path, file.size, file.mtimeMs, provider, format).pipe(
          Effect.map((result) => ({ path: file.path, ...result })),
        ),
      { concurrency: TRANSCRIPT_READ_CONCURRENCY },
    );
    const parsedFiles = read.map(({ update, ...file }): ScannedFile => {
      if (update === undefined) return file;
      // A scan of another window may have cached its own read of this file
      // meanwhile. Then keep whichever read saw the later file, so a slower
      // scan never replaces newer usage with older.
      const current = fileCache.get(file.path);
      if (
        current === update.replaces ||
        current === undefined ||
        isLaterRead(update.entry, current)
      ) {
        const stored: CachedFile = {
          ...update.entry,
          records: correctedBatch(update.entry.records),
          tailRecords: correctedBatch(update.entry.tailRecords),
        };
        setFileCache(file.path, stored);
        cacheDirty = true;
        return { ...file, cached: stored };
      }
      return file;
    });
    const livePaths = new Set(files.map((file) => file.path));
    for (const file of read) {
      if (file.unreadable || !file.path.endsWith(".jsonl.zst")) continue;
      const originalPath = file.path.slice(0, -4);
      // A successfully read archive replaces the original's saved records and diagnostics.
      if (!livePaths.has(originalPath) && deleteFileCache(originalPath)) cacheDirty = true;
    }
    // The first root holds active transcripts; without it, other roots alone are not complete.
    const primaryMissing = rootPresence[0]?.exists === false;
    if (!primaryMissing && failedPaths === 0 && read.every((file) => !file.unreadable)) {
      cover(source, windowStartMs);
      recordFullScan(source, windowStartMs, yield* Clock.currentTimeMillis);
    }
    yield* Effect.annotateCurrentSpan({
      "usage.files": files.length,
      "usage.files_parsed": read.filter((file) => file.update !== undefined).length,
    });
    return {
      ...identity,
      files: parsedFiles,
      walked,
      ...(failedPaths > 0 ? { unreadablePaths: failedPaths } : {}),
      ...(primaryMissing
        ? {
            status: "partial",
            message: "Active transcript directory is missing; usage may be incomplete.",
          }
        : {}),
    } satisfies ScannedDir;
  });

  /**
   * Turns one scan reader's source into a scanned directory, or `null` when another source already
   * claimed its identity. Local sources (no own `hostId`/`volumeId`) keep a stable identity and are
   * kept in the scan cache; account-wide sources persist their own history.
   */
  const resolveScanSource = Effect.fn("UsageService.resolveScanSource")(function* (
    provider: UsageProviderKind,
    source: ProviderUsageScan,
    retentionCutoffMs: number,
    seenRootIdentities: Set<string>,
  ) {
    const { volumeId: explicitVolumeId, files, ...rest } = source;
    if (source.hostId !== undefined || explicitVolumeId !== undefined) {
      // A reader's own volumeId names a remote account, not a local directory.
      const sourceId =
        explicitVolumeId === undefined ? yield* physicalSourceId(source.dir) : undefined;
      return {
        ...rest,
        provider,
        volumeId:
          explicitVolumeId ?? (yield* Effect.promise(() => readDirectoryVolumeId(source.dir))),
        ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
        files:
          files === null
            ? null
            : files.map((file) => ({ ...file, ...NO_MALFORMED, unreadable: false })),
      } satisfies ScannedDir;
    }
    // Only a source that was read records its identity. One that is missing
    // or still refreshing reuses a remembered identity without replacing it.
    const live = files !== null && source.refreshing !== true;
    let dir = source.dir;
    let volumeId: string;
    if (live) {
      ({ dir, volumeId } = yield* readerSource(provider, source.dir));
    } else {
      // Readers canonicalize only what exists; match the identity a removed
      // source was remembered under, by its configured path (as caches written
      // before driver-owned readers keyed it) or its canonical one, and keep
      // the remembered directory so retained files still fall inside it.
      const canonicalDir = yield* canonicalPath(dir);
      const previous =
        sourceCache.get(`${provider}\0${dir}`) ?? sourceCache.get(`${provider}\0${canonicalDir}`);
      dir = previous?.dir ?? canonicalDir;
      const currentVolumeId = yield* Effect.promise(() => readDirectoryVolumeId(dir));
      volumeId = previous === undefined ? currentVolumeId : previous.volumeId || currentVolumeId;
    }
    const identity = `${provider}\0${volumeId || dir}`;
    if (seenRootIdentities.has(identity)) return null;
    seenRootIdentities.add(identity);
    const sourceId = yield* physicalSourceId(dir);
    return {
      ...rest,
      provider,
      dir,
      volumeId,
      ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
      files:
        files === null
          ? null
          : live
            ? cacheReaderFiles(provider, files, source.status === "partial", retentionCutoffMs)
            : files.map((file) => ({ ...file, ...NO_MALFORMED, unreadable: false })),
    } satisfies ScannedDir;
  });

  const collectDirs = Effect.fn("UsageService.collectDirs")(function* (
    { dirs, pending }: Effect.Success<ReturnType<typeof resolveTranscriptDirs>>,
    windowStartMs: number,
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
    transcriptsFromMemory: boolean,
    scansFromMemory: boolean,
    startedAtMs: number,
    maxStaleMs: number | undefined,
  ) {
    // Shared by every source kind; identities are provider-scoped.
    const seenRootIdentities = new Set<string>();
    // Prunes belong to the scan that computed them; a failed scan's must not apply under later settings.
    readerRetentionPrunes.clear();
    let oldestReusedScanAtMs = startedAtMs;
    const scanReadersCouldReuse =
      !scansFromMemory &&
      maxStaleMs !== undefined &&
      maxStaleMs > 0 &&
      lastScanReaderFreshAtMs > 0 &&
      startedAtMs - lastScanReaderFreshAtMs <= maxStaleMs;
    if (scanReadersCouldReuse && lastScanReaderFreshAtMs < oldestReusedScanAtMs) {
      oldestReusedScanAtMs = lastScanReaderFreshAtMs;
    }

    const scans = Effect.forEach(
      scanReaders,
      ({ driver, reader }) =>
        usageInstances(driver, settings).pipe(
          Effect.flatMap((instances) =>
            reader.scan({
              instances,
              settings,
              windowStartMs,
              retentionCutoffMs,
              awaitRefresh,
              fromMemory: scansFromMemory,
              ...(scanReadersCouldReuse && maxStaleMs !== undefined ? { maxStaleMs } : {}),
              stateDir: config.stateDir,
            }),
          ),
          Effect.map((sources) => ({ provider: reader.provider, sources })),
          Effect.provideContext(readerContext),
        ),
      { concurrency: "unbounded" },
    );

    // Fork: directories scan in order, since the first claim of a filesystem root wins.
    const transcripts = Effect.gen(function* () {
      const scanned: ScannedDir[] = [];
      for (const dir of dirs) {
        const freshAt =
          !transcriptsFromMemory &&
          maxStaleMs !== undefined &&
          maxStaleMs > 0 &&
          !dirs.some(
            (other) =>
              other.provider !== dir.provider &&
              other.transcriptDirs.some((otherRoot) =>
                dir.transcriptDirs.some(
                  (root) =>
                    isWithinDirectory(otherRoot, root) || isWithinDirectory(root, otherRoot),
                ),
              ),
          )
            ? freshFullScanAtMs(dir, windowStartMs, startedAtMs, maxStaleMs)
            : undefined;
        if (freshAt !== undefined && freshAt < oldestReusedScanAtMs) {
          oldestReusedScanAtMs = freshAt;
        }
        const result = yield* scanTranscriptDir(
          dir,
          windowStartMs,
          seenRootIdentities,
          transcriptsFromMemory || freshAt !== undefined,
        );
        if (result !== null) scanned.push(result);
      }
      return scanned;
    });

    // Scan independent sources together; keep order, since the first copy decides a duplicate's bucket.
    const [transcriptDirs, readerScans] = yield* Effect.all([transcripts, scans], {
      concurrency: "unbounded",
    });
    if (
      !scansFromMemory &&
      !scanReadersCouldReuse &&
      !readerScans.some(({ sources }) =>
        sources.some(
          (source) =>
            source.refreshing === true || source.status === "partial" || source.status === "failed",
        ),
      )
    ) {
      lastScanReaderFreshAtMs = Math.max(lastScanReaderFreshAtMs, startedAtMs);
    }
    const scanned: ScannedDir[] = [...transcriptDirs, ...pending];
    for (const { provider, sources } of readerScans) {
      for (const source of sources) {
        const result = yield* resolveScanSource(
          provider,
          source,
          retentionCutoffMs,
          seenRootIdentities,
        );
        if (result !== null) scanned.push(result);
      }
    }
    return { scanned, effectiveScannedAtMs: oldestReusedScanAtMs };
  });

  const summaryCache = new Map<
    string,
    { readonly summary: UsageSummary; readonly scannedAtMs: number }
  >();

  const summaryCacheKey = (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    ratesVer: number,
    cacheVer: number,
  ) =>
    JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.sinceTime ?? null,
      input.untilTime ?? null,
      input.modelFilter ?? null,
      settings,
      ratesVer,
      cacheVer,
    ]);

  const rememberSummary = (key: string, summary: UsageSummary, scannedAtMs: number) => {
    if (summaryCache.has(key)) summaryCache.delete(key);
    summaryCache.set(key, { summary, scannedAtMs });
    if (summaryCache.size > SUMMARY_CACHE_CAPACITY) {
      const oldest = summaryCache.keys().next().value;
      if (oldest !== undefined) summaryCache.delete(oldest);
    }
  };

  const scanSummary = Effect.fn("UsageService.scanSummary")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ) {
    if (input.sinceDay > input.untilDay) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
      });
    }

    let hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null = null;
    if (input.resolution === "hour") {
      const sinceTime =
        input.sinceTime === undefined ? Option.none() : DateTime.make(input.sinceTime);
      const untilTime =
        input.untilTime === undefined ? Option.none() : DateTime.make(input.untilTime);
      if (Option.isNone(sinceTime) || Option.isNone(untilTime)) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage requires valid sinceTime and untilTime instants",
        });
      }
      const sinceTimeMs = DateTime.toEpochMillis(sinceTime.value);
      const untilTimeMs = DateTime.toEpochMillis(untilTime.value);
      const durationMs = untilTimeMs - sinceTimeMs;
      if (durationMs <= 0 || durationMs > MAX_HOURLY_WINDOW_MS) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage window must be greater than zero and at most 24 hours",
        });
      }
      hourlyWindow = { sinceTimeMs, untilTimeMs };
    }

    const startedAtMs = yield* Clock.currentTimeMillis;

    const windowStart = DateTime.make(`${input.sinceDay}T00:00:00Z`);
    if (Option.isNone(windowStart)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is not a valid date`,
      });
    }

    // On a restarted server before the large scan cache is parsed, answer a provisional daily
    // read straight from the persisted summary snapshot (validated against scan/rates cache stat)
    // and warm the raw caches in the background for the follow-up exact scan.
    if (provisional && input.resolution !== "hour" && !scanCacheLoaded) {
      yield* ensurePersistedSummariesLoaded;
      const saved = persistedSummaries.get(persistedSummaryKey(input, settings))?.summary;
      if (saved !== undefined && persistedFingerprint !== undefined) {
        if (persistedFingerprint === (yield* summaryFingerprint)) {
          const countedSources = new Set<string>();
          for (const bucket of saved.buckets) {
            countedSources.add(`${bucket.provider}\0${bucket.sourcePath ?? ""}`);
          }
          let markedRefreshing = false;
          const markedSources = saved.sources.map((source) => {
            const hasBuckets =
              countedSources.has(
                `${source.fingerprint.provider}\0${source.fingerprint.resolvedHomePath}`,
              ) || countedSources.has(`${source.fingerprint.provider}\0`);
            if (hasBuckets) {
              markedRefreshing = true;
              return { ...source, refreshing: true as const };
            }
            return source;
          });
          if (markedRefreshing) {
            yield* Effect.all([ensureScanCacheLoaded, loadSavedRates], { concurrency: 2 }).pipe(
              Effect.forkIn(serviceScope),
            );
            const finishedAtMs = yield* Clock.currentTimeMillis;
            // readAt stays the scan time: clients let the newest read win when two servers share a directory.
            return {
              summary: {
                ...saved,
                sources: markedSources,
                scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
                revision: saved.revision ?? computeUsageSummaryRevision(input, saved.buckets),
              },
              fromMemory: true,
            };
          }
        }
      }
    }

    yield* ensureScanCacheLoaded;
    const maxStaleMs = provisional ? undefined : input.maxStaleMs;
    if (maxStaleMs !== undefined && maxStaleMs > 0) {
      yield* loadSavedRates;
      const cachedSummary = summaryCache.get(
        summaryCacheKey(input, settings, ratesVersion, fileCacheVersion),
      );
      if (cachedSummary !== undefined && startedAtMs - cachedSummary.scannedAtMs <= maxStaleMs) {
        return {
          summary: { ...cachedSummary.summary, scanDurationMs: 0 },
          fromMemory: false,
        };
      }
    }

    const windowStartMs =
      (hourlyWindow?.sinceTimeMs ?? DateTime.toEpochMillis(windowStart.value)) - MTIME_SLACK_MS;

    const retentionCutoffMs =
      settings.usageHistoryRetentionDays === "unlimited"
        ? 0
        : Math.max(0, startedAtMs - settings.usageHistoryRetentionDays * 24 * 60 * 60 * 1000);

    const inWindow = usageTimestampFilter({ ...input, ...hourlyWindow });
    const windowEndMs =
      hourlyWindow?.untilTimeMs ??
      Date.parse(`${input.untilDay}T00:00:00Z`) + 86400000 + MTIME_SLACK_MS;
    const strictTzMarginMs = 15 * 60 * 60 * 1000;
    const strictWindowMinMs =
      hourlyWindow?.sinceTimeMs ?? Date.parse(`${input.sinceDay}T00:00:00Z`) + strictTzMarginMs;
    const strictWindowMaxMs =
      hourlyWindow !== null
        ? hourlyWindow.untilTimeMs - 1
        : Date.parse(`${input.untilDay}T00:00:00Z`) + 86400000 - strictTzMarginMs;

    const awaitRefresh = input.awaitRefresh === true;
    const collect = Effect.gen(function* () {
      const resolved = yield* resolveTranscriptDirs(settings, retentionCutoffMs, awaitRefresh).pipe(
        Effect.provideContext(readerContext),
      );
      // A window no complete scan has read would show partial totals, so every directory must cover it.
      // Saved files are keyed by path, so two providers reading one directory keep only one parse.
      const allTranscriptDirs = resolved.dirs.flatMap((source) => source.transcriptDirs);
      const fromMemory =
        provisional &&
        resolved.dirs.length > 0 &&
        new Set(allTranscriptDirs).size === allTranscriptDirs.length &&
        resolved.dirs.every(
          (source) => (coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs,
        );
      // With no enabled usage grant, no reader can return history, so a cold provisional answer
      // skips the remote pricing fetch while still loading saved rates and their background refresh.
      const hasAllowedUsageInstance = Object.values(settings.providerInstances).some(
        (instance) => instance.usageAccess === "allowed" && usageInstanceEnabled(instance),
      );
      const skipsPricing = provisional && !fromMemory && !hasAllowedUsageInstance;
      const [, collected] = yield* Effect.all(
        [
          fromMemory
            ? loadSavedRates
            : skipsPricing
              ? loadSavedRates.pipe(
                  Effect.andThen(
                    Effect.suspend(() => (rates.size > 0 ? ensureRates(false) : Effect.void)),
                  ),
                )
              : provisional
                ? ensureRates(false)
                : Effect.void,
          collectDirs(
            resolved,
            windowStartMs,
            settings,
            retentionCutoffMs,
            awaitRefresh,
            fromMemory,
            provisional,
            startedAtMs,
            maxStaleMs,
          ),
        ],
        { concurrency: 2 },
      );
      return {
        scannedDirs: collected.scanned,
        effectiveScannedAtMs: collected.effectiveScannedAtMs,
        fromMemory,
        skipsPricing,
      };
    });
    const [{ scannedDirs, effectiveScannedAtMs, fromMemory, skipsPricing }] = yield* Effect.all(
      [collect, provisional ? Effect.void : ensureRates(false)],
      { concurrency: 2 },
    );

    const priceOverrides = createOverrideRateTable(settings.usagePriceOverrides);
    const modelAliases = resolveModelAliases(settings.usageModelAliases);
    const sources: UsageSource[] = [];
    // Lexically distinct configured paths can still resolve to one directory
    // through symlinks. Keep only one source per provider and filesystem root.
    const seenRootIdentities = new Set<string>();
    const isDaily = input.resolution !== "hour";

    // Deleted transcripts' saved usage still aggregates and deduplicates normally.
    const retainedSinceMs = Math.max(windowStartMs, retentionCutoffMs);
    // Saved paths are files below a scanned root, so their folder decides; folders repeat thousands of times.
    const withinDir = (dir: string) => {
      const foldersWithin = new Map<string, boolean>();
      return (filePath: string) => {
        const folder = path.dirname(filePath);
        let within = foldersWithin.get(folder);
        if (within === undefined) {
          within = isWithinDirectory(folder, dir);
          foldersWithin.set(folder, within);
        }
        return within;
      };
    };

    const withinDirs = (roots: readonly string[]) => {
      const checks = roots.map(withinDir);
      return (filePath: string) => checks.some((check) => check(filePath));
    };

    interface DirFileEntry extends ScannedFile {
      readonly preFiltered: boolean;
    }

    const filesByDir = scannedDirs.map(
      ({ provider, dir, volumeId, transcriptDirs, files, fromMemory: dirFromMemory }) => {
        if (volumeId.length > 0) {
          const rootIdentity = `${provider}\0${volumeId}`;
          if (seenRootIdentities.has(rootIdentity)) return null;
          seenRootIdentities.add(rootIdentity);
        }
        const retainedFiles: ScannedFile[] = [...(files ?? [])];
        const livePaths = new Set(retainedFiles.map((file) => file.path));
        const isRetained = withinDirs(transcriptDirs ?? [dir]);
        const transcriptProvider = transcriptFormats.has(provider);
        // A saved answer did not walk an existing directory, so its saved files are not missing.
        const listed = !(
          (fromMemory || dirFromMemory === true) &&
          files !== null &&
          transcriptProvider
        );
        let retainedMissingFiles = 0;
        for (const [filePath, entry] of fileCache) {
          if (
            entry.provider !== provider ||
            entry.mtimeMs < retainedSinceMs ||
            livePaths.has(filePath) ||
            !isRetained(filePath)
          )
            continue;
          if (listed) retainedMissingFiles += 1;
          retainedFiles.push({
            path: filePath,
            records:
              entry.tailRecords.length === 0
                ? entry.records
                : [...entry.records, ...entry.tailRecords],
            ...savedMalformed(entry),
            unreadable: false,
            ...(transcriptProvider ? { cached: entry } : {}),
          });
        }
        const kept: DirFileEntry[] = [];
        for (const file of retainedFiles) {
          if (isDaily && file.cached !== undefined) {
            const meta = getFileMeta(file.cached);
            if (
              !meta.hasDedupeKey &&
              (meta.maxTimestampMs < windowStartMs || meta.minTimestampMs > windowEndMs)
            ) {
              const malformed =
                file.malformedRecords.length === 0 ? [] : file.malformedRecords.filter(inWindow);
              if (malformed.length > 0 || file.undatedMalformedRecords > 0) {
                kept.push({
                  path: file.path,
                  records: [],
                  malformedRecords: malformed,
                  undatedMalformedRecords: file.undatedMalformedRecords,
                  unreadable: file.unreadable,
                  preFiltered: true,
                });
              }
              continue;
            }
            if (isIsolatedCachedFile(file.cached)) {
              kept.push({ ...file, preFiltered: false });
              continue;
            }
          }
          // A keyed copy outside the window still claims its key, so a later copy is not counted.
          const records = file.records.filter(
            (record) => record.dedupeKey !== null || inWindow(record.timestampMs),
          );
          const malformedRecords =
            file.malformedRecords.length === 0 ? [] : file.malformedRecords.filter(inWindow);
          if (
            records.length > 0 ||
            malformedRecords.length > 0 ||
            file.undatedMalformedRecords > 0 ||
            file.unreadable
          ) {
            kept.push({ ...file, records, malformedRecords, preFiltered: true });
          }
        }
        return { files: kept, retainedMissingFiles };
      },
    );
    // Usage two transcripts share counts in the first one, so saved files take the order an exact
    // scan reads them in: walked files in walk order, then the directory's deleted files.
    for (const { provider, dir, transcriptDirs, walked } of fromMemory ? [] : scannedDirs) {
      if (walked === undefined) continue;
      const within = withinDirs(transcriptDirs ?? [dir]);
      const saved = [...fileCache.keys()];
      const members = new Set(
        saved.filter(
          (filePath) => fileCache.get(filePath)!.provider === provider && within(filePath),
        ),
      );
      if (members.size < 2) continue;
      const listed = new Set(walked);
      const target = [
        ...walked.filter((filePath) => members.has(filePath)),
        ...saved.filter((filePath) => members.has(filePath) && !listed.has(filePath)),
      ];
      let next = 0;
      const ordered = saved.map((filePath) => (members.has(filePath) ? target[next++]! : filePath));
      if (ordered.every((filePath, index) => filePath === saved[index])) continue;
      const entries = new Map(fileCache);
      fileCache.clear();
      for (const filePath of ordered) fileCache.set(filePath, entries.get(filePath)!);
      fileCacheVersion += 1;
      if (scanCacheLoaded) scanCacheChangedSinceBoot = true;
      cacheDirty = true;
    }

    // The models priced below, as UsageAggregator resolves them: an alias replaces rateModel.
    const rateModels = new Set<string>();
    const addRateModel = (rawModel: string, rateModel: string | undefined) => {
      const alias = modelAliases.get(rawModel);
      const model = alias ?? rawModel;
      if (priceOverrides.has(model.trim())) return;
      rateModels.add(alias === undefined ? (rateModel ?? model) : model);
    };
    for (const retained of filesByDir) {
      for (const file of retained?.files ?? []) {
        if (
          file.cached !== undefined &&
          !file.preFiltered &&
          !getFileMeta(file.cached).hasUnresolvedTier
        ) {
          const meta = getFileMeta(file.cached);
          if (
            meta.allHaveDedupeKey ||
            (meta.minTimestampMs >= strictWindowMinMs && meta.maxTimestampMs <= strictWindowMaxMs)
          ) {
            for (const item of meta.models) addRateModel(item.model, item.rateModel);
            continue;
          }
          for (const record of file.records) {
            if (record.dedupeKey !== null || inWindow(record.timestampMs)) {
              addRateModel(record.model, record.rateModel);
            }
          }
          continue;
        }
        for (const record of file.records) addRateModel(record.model, record.rateModel);
      }
    }
    // Capture fileCacheVersion before refreshForUnlistedModels or resolveServiceTiers can yield
    // to concurrent scans that replace collected file snapshots.
    let scanFileCacheVersion = fileCacheVersion;
    let pricingSkipped = skipsPricing;
    if (
      pricingSkipped &&
      filesByDir.some((retained) => retained?.files.some((file) => file.records.length > 0))
    ) {
      yield* ensureRates(false);
      pricingSkipped = false;
    }
    // A saved answer prices with saved rates and the full scan after it refetches.
    if (!fromMemory) yield* refreshForUnlistedModels(rateModels);

    // Snapshot rates and pricing metadata together before resolveServiceTiers can yield to a concurrent refresh.
    const scanRates = rates;
    const scanRatesVersion = ratesVersion;
    const scanRollupRatesVersion = rollupRatesVersion;
    const summaryPricing = pricing();
    const rateModelResolver = (provider: UsageProviderKind, model: string) =>
      providerRateModels.get(provider)?.(model);

    const aggregator = new UsageAggregator({
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      resolution: input.resolution ?? "day",
      ...hourlyWindow,
      rates: scanRates,
      priceOverrides,
      modelAliases,
      rateModel: rateModelResolver,
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
    });
    let resolvedAny = false;
    for (const { reader } of transcriptReaders) {
      if (reader.resolveServiceTiers === undefined || fromMemory) continue;
      const pending = new Set<UsageRecord>();
      for (const [index, retained] of filesByDir.entries()) {
        if (retained === null || scannedDirs[index]?.provider !== reader.provider) continue;
        for (const file of retained.files) {
          if (file.cached !== undefined && !getFileMeta(file.cached).hasUnresolvedTier) continue;
          for (const raw of file.records) {
            const record = correctedRecord(raw);
            if (
              record.provider === reader.provider &&
              record.unresolvedServiceTierTurnId !== undefined &&
              record.timestampMs >= windowStartMs &&
              record.timestampMs < windowEndMs
            ) {
              pending.add(record);
            }
          }
        }
      }
      if (pending.size === 0) continue;
      const resolved = yield* reader
        .resolveServiceTiers([...pending])
        .pipe(Effect.provideContext(readerContext));
      for (const [record, speed] of resolved) {
        const { unresolvedServiceTierTurnId: _turnId, ...rest } = record;
        resolvedRecords.set(record, { ...rest, speed });
        resolvedAny = true;
      }
    }
    const replacedCachedEntries = new Map<CachedFile, CachedFile>();
    if (resolvedAny) {
      for (const [filePath, entry] of fileCache) {
        const records = correctedBatch(entry.records);
        const tailRecords = correctedBatch(entry.tailRecords);
        if (records === entry.records && tailRecords === entry.tailRecords) continue;
        // Update the current entry by identity; a slow resolver cannot restore an older file.
        const updated: CachedFile = { ...entry, records, tailRecords };
        setFileCache(filePath, updated);
        scanFileCacheVersion += 1;
        replacedCachedEntries.set(entry, updated);
        cacheDirty = true;
      }
    }

    const allFiles: DirFileEntry[] = [];
    const activeCachedFiles = new Map<DirFileEntry, CachedFile>();
    const seenCachedFiles = new Set<CachedFile>();
    const duplicateCachedFiles = new Set<CachedFile>();
    const externalCollisions = new Set<string>();
    let staleFileSnapshot = false;
    for (const [dirIndex, retained] of filesByDir.entries()) {
      if (retained === null) continue;
      const dirProvider = scannedDirs[dirIndex]!.provider;
      const isTranscriptProvider = transcriptFormats.has(dirProvider);
      for (const file of retained.files) {
        allFiles.push(file);
        const resolvedCached =
          file.cached === undefined
            ? undefined
            : (replacedCachedEntries.get(file.cached) ?? file.cached);
        const currentCached = fileCache.get(file.path);
        // If a concurrent scan replaced or removed this file in fileCache while yields ran,
        // treat this snapshot as uncached so dedupe keys collide safely and skip summary caching.
        const activeCached =
          resolvedCached !== undefined && currentCached === resolvedCached
            ? resolvedCached
            : undefined;
        if (activeCached !== undefined) {
          activeCachedFiles.set(file, activeCached);
          if (seenCachedFiles.has(activeCached)) duplicateCachedFiles.add(activeCached);
          else seenCachedFiles.add(activeCached);
        } else {
          const overwrittenBySameProvider =
            currentCached === undefined || currentCached.provider === dirProvider;
          if (
            (resolvedCached !== undefined && overwrittenBySameProvider) ||
            (isTranscriptProvider && file.records.length > 0 && overwrittenBySameProvider)
          ) {
            staleFileSnapshot = true;
          }
          for (const record of file.records) {
            if (record.dedupeKey !== null && dedupeKeyCounts.has(record.dedupeKey)) {
              externalCollisions.add(record.dedupeKey);
            }
          }
        }
      }
    }
    const crossFileSessions = sharedSessions(allFiles);

    const rollupContextKey = isDaily
      ? encodeUsageRecordKey([
          input.timeZone,
          scanRollupRatesVersion,
          settings.usagePriceOverrides,
          settings.usageModelAliases,
          input.modelFilter ?? null,
        ])
      : "";
    const rollupDayFormatter = isDaily ? makeUsageDayFormatter(input.timeZone) : undefined;
    let rollupsBuilt = 0;
    const getOrBuildRollup = (entry: CachedFile): PreAggregatedFileRollup => {
      let byContext = fileRollupCache.get(entry);
      const existing = byContext?.get(rollupContextKey);
      if (existing !== undefined) return existing;
      rollupsBuilt += 1;
      const rollup = preAggregateFileRecords(
        entry.records,
        {
          timeZone: input.timeZone,
          rates: scanRates,
          priceOverrides,
          modelAliases,
          rateModel: rateModelResolver,
          ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
        },
        rollupDayFormatter,
      );
      if (byContext === undefined) {
        byContext = new Map();
        fileRollupCache.set(entry, byContext);
      } else if (byContext.size >= FILE_ROLLUP_CONTEXT_LIMIT) {
        const oldestKey = byContext.keys().next().value;
        if (oldestKey !== undefined) byContext.delete(oldestKey);
      }
      byContext.set(rollupContextKey, rollup);
      return rollup;
    };

    for (const [
      index,
      {
        provider,
        dir,
        volumeId,
        physicalSourceId,
        files,
        status,
        message,
        refreshing,
        hostId: sourceHostId,
        unreadablePaths = 0,
      },
    ] of scannedDirs.entries()) {
      const retained = filesByDir[index];
      if (!retained) continue;
      const { retainedMissingFiles } = retained;
      let scannedFiles = 0;
      let skippedFiles = 0;
      let unreadableFiles = unreadablePaths;
      let malformedRecords = 0;
      // Distinct per source. Buckets carry per-cell session counts, but a
      // session spans days and models, so clients total this figure instead.
      const sessionIds = new Set<string>();
      let counted = false;

      for (const file of retained.files) {
        if (file.unreadable) unreadableFiles += 1;
        const cached = activeCachedFiles.get(file);
        const canUseRollup =
          isDaily &&
          cached !== undefined &&
          isIsolatedCachedFile(cached) &&
          !duplicateCachedFiles.has(cached) &&
          (externalCollisions.size === 0 ||
            !getFileMeta(cached).uniqueDedupeKeys.some((key) => externalCollisions.has(key))) &&
          !(
            sharedSessionProviders.has(provider) &&
            getFileMeta(cached).sessionIds.some((id) => crossFileSessions.has(id))
          );

        if (canUseRollup) {
          const rollup = getOrBuildRollup(cached);
          const malformedInWindow =
            file.undatedMalformedRecords +
            (file.preFiltered
              ? file.malformedRecords.length
              : file.malformedRecords.length === 0
                ? 0
                : file.malformedRecords.filter(inWindow).length);
          const hasRelevant =
            getFileMeta(cached).hasDedupeKey ||
            rollup.rawDays.some((day) => day >= input.sinceDay && day <= input.untilDay);
          if (!hasRelevant && malformedInWindow === 0) continue;
          malformedRecords += malformedInWindow;
          if (!hasRelevant) {
            skippedFiles += 1;
            continue;
          }
          scannedFiles += 1;
          for (const bucket of rollup.buckets) {
            if (aggregator.addPreAggregated(bucket, dir)) {
              counted = true;
              for (const sessionId of bucket.sessionIds) sessionIds.add(sessionId);
            }
          }
          continue;
        }

        const records = file.preFiltered
          ? file.records
          : file.records.filter(
              (record) => record.dedupeKey !== null || inWindow(record.timestampMs),
            );
        const fileMalformed = file.preFiltered
          ? file.malformedRecords
          : file.malformedRecords.length === 0
            ? []
            : file.malformedRecords.filter(inWindow);
        if (
          records.length === 0 &&
          fileMalformed.length === 0 &&
          file.undatedMalformedRecords === 0 &&
          !file.unreadable
        )
          continue;

        malformedRecords += fileMalformed.length + file.undatedMalformedRecords;
        if (records.length === 0) {
          skippedFiles += 1;
          continue;
        }
        scannedFiles += 1;
        const eventOccurrences = new Map<string, number>();
        for (const rawRecord of records) {
          const record = correctedRecord(rawRecord);
          let usageRecord = record;
          if (
            sharedSessionProviders.has(record.provider) &&
            crossFileSessions.has(record.sessionId)
          ) {
            // Dedupe moved copies but retain repeated equal events within a file, including second-precision timestamps.
            const key = encodeUsageRecordKey([
              record.provider,
              record.sessionId,
              record.timestampMs,
              record.model,
              record.totals,
            ]);
            const occurrence = (eventOccurrences.get(key) ?? 0) + 1;
            eventOccurrences.set(key, occurrence);
            usageRecord = { ...record, dedupeKey: key + ":" + occurrence };
          }
          if (aggregator.add(usageRecord, dir)) {
            counted = true;
            if (record.sessionId.length > 0) sessionIds.add(record.sessionId);
          }
        }
      }

      // A source still refreshing has its final answer pending; its retained
      // history is not yet a sign of anything missing.
      const retainedMissing = retainedMissingFiles > 0 && refreshing !== true;
      // Retained diagnostics alone do not make an absent directory available.
      const absent = files === null && scannedFiles === 0;
      const sourceMessage =
        message ??
        (unreadableFiles > 0
          ? `${unreadableFiles} transcript ${unreadableFiles === 1 ? "file" : "files"} could not be read; saved usage is retained, but newer usage may be missing.`
          : retainedMissing && !absent
            ? "Some history is no longer available. Retained usage is shown from cache."
            : files === null
              ? "No transcript directory on this environment."
              : null);
      sources.push({
        fingerprint: {
          hostId: sourceHostId ?? hostId,
          provider,
          resolvedHomePath: dir,
          volumeId,
          ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
        },
        // Files that exist but would not open mean the totals below are a
        // floor, not a figure. Saying "ok" here would present an undercount as
        // a complete answer. Clients exclude missing sources, so saved records
        // remain an available source.
        status:
          unreadableFiles > 0 || status === "partial" || (retainedMissing && !absent)
            ? "partial"
            : absent
              ? "missing"
              : malformedRecords > 0 && (status === undefined || status === "ok")
                ? "partial"
                : (status ?? "ok"),
        scannedFiles,
        skippedFiles,
        malformedRecords,
        distinctSessions: sessionIds.size,
        message:
          malformedRecords > 0
            ? [sourceMessage, formatMalformedUsageWarning(malformedRecords)]
                .filter(Boolean)
                .join(" ")
            : sourceMessage,
        // A saved answer misses what changed since its scan, so the client must ask again. An
        // empty source stays unmarked: it would only flash a loading row.
        ...(refreshing || (fromMemory && counted && transcriptFormats.has(provider))
          ? { refreshing: true }
          : {}),
      });
    }

    yield* settingsService
      .withSettingsSnapshot((currentSettings) =>
        Effect.sync(() => {
          if (settings.usageHistoryRetentionDays === currentSettings.usageHistoryRetentionDays) {
            for (const [filePath, records] of readerRetentionPrunes) {
              const entry = fileCache.get(filePath);
              if (entry === undefined) continue;
              setFileCache(filePath, { ...entry, records });
              scanFileCacheVersion += 1;
              cacheDirty = true;
            }
            let pruned = 0;
            for (const [filePath, entry] of fileCache) {
              if (entry.mtimeMs < retentionCutoffMs && deleteFileCache(filePath)) {
                pruned += 1;
                scanFileCacheVersion += 1;
              }
            }
            if (pruned > 0) {
              cacheDirty = true;
              // Pruned files are no longer saved, so nothing before the cutoff stays covered.
              for (const [key, since] of coveredSince) {
                if (since < retentionCutoffMs) coveredSince.set(key, retentionCutoffMs);
              }
              for (const [key, entries] of lastFullScans) {
                lastFullScans.set(
                  key,
                  entries.map((entry) =>
                    entry.windowStartMs < retentionCutoffMs
                      ? { ...entry, windowStartMs: retentionCutoffMs }
                      : entry,
                  ),
                );
              }
            }
          }
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to read settings before pruning the usage cache", { cause }),
        ),
      );

    const aggregated = aggregator.finish();
    // Reused scans keep their scan time: clients let the newest read win when two servers share a directory.
    const readAt =
      effectiveScannedAtMs < startedAtMs
        ? DateTime.makeUnsafe(effectiveScannedAtMs)
        : yield* DateTime.now;
    const finishedAtMs = yield* Clock.currentTimeMillis;
    const pendingAccessRequests = yield* accessRequests(settings).pipe(
      Effect.provideContext(readerContext),
    );
    const revision = computeUsageSummaryRevision(input, aggregated.buckets);

    const summary = {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: DateTime.formatIso(readAt),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      buckets: aggregated.buckets,
      sources,
      pricing: summaryPricing,
      scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
      accessRequests: pendingAccessRequests,
      revision,
    } satisfies UsageSummary;

    const isSettledSummary =
      !fromMemory &&
      !pricingSkipped &&
      !staleFileSnapshot &&
      scanFileCacheVersion === fileCacheVersion &&
      pendingAccessRequests.length === 0 &&
      !sources.some(
        (source) =>
          source.refreshing === true || source.status === "partial" || source.status === "failed",
      );
    if (isSettledSummary) {
      rememberSummary(
        summaryCacheKey(input, settings, scanRatesVersion, scanFileCacheVersion),
        summary,
        effectiveScannedAtMs,
      );
      if (isDaily) {
        rememberPersistedSummary(
          persistedSummaryKey(input, settings),
          summary,
          scanRatesVersion,
          scanFileCacheVersion,
        );
      }
    }

    yield* Effect.annotateCurrentSpan({ "usage.rollups_built": rollupsBuilt });
    return { summary, fromMemory };
  });

  const readWindow = Effect.fn("UsageService.readWindow")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ) {
    const { summary, fromMemory } = yield* scanSummary(input, settings, provisional);
    // With nothing marked refreshing the client would keep a saved answer as final.
    return fromMemory && !summary.sources.some((source) => source.refreshing === true)
      ? (yield* scanSummary(input, settings, false)).summary
      : summary;
  });

  /**
   * In-flight scans by window and settings snapshot, so identical concurrent requests (two clients on
   * the usage page) share one scan. `scanMutex` still serializes scans of different keys.
   */
  const inflightScans = new Map<string, Deferred.Deferred<UsageSummary, UsageReadError>>();

  const scanKey = (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ): string =>
    JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.sinceTime ?? null,
      input.untilTime ?? null,
      settings,
      input.awaitRefresh === true,
      provisional,
      input.modelFilter ?? null,
      !provisional ? (input.maxStaleMs ?? 0) : 0,
    ]);

  const readSummary = Effect.fn("UsageService.readSummary")(function* (
    requested: UsageSummaryInput,
  ) {
    const { modelFilter: requestedFilter, ifRevision, ...unfiltered } = requested;
    const modelFilter = canonicalModelFilter(requestedFilter);
    const input = modelFilter === undefined ? unfiltered : { ...unfiltered, modelFilter };
    const settings = yield* readSettings;
    const provisional = input.provisional === true && input.awaitRefresh !== true;
    const key = scanKey(input, settings, provisional);
    const deferred = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const existing = inflightScans.get(key);
        if (existing !== undefined) return existing;

        // Register and fork atomically so cancellation cannot leave a Deferred without a scan.
        const created = Deferred.makeUnsafe<UsageSummary, UsageReadError>();
        inflightScans.set(key, created);
        // Detach so caller departure cannot cancel shared scans; finished scans warm the cache.
        // Register writes before releasing waiters, but start writing after delivering their summary.
        yield* scanMutex
          .withPermits(1)(readWindow(input, settings, provisional))
          .pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => inflightScans.delete(key)).pipe(
                Effect.andThen(Exit.isSuccess(exit) ? schedulePersist : Effect.void),
                Effect.andThen(Deferred.done(created, exit)),
              ),
            ),
            Effect.forkDetach,
          );
        return created;
      }),
    );
    const summary = yield* Deferred.await(deferred);
    if (
      ifRevision !== undefined &&
      summary.revision !== undefined &&
      ifRevision === summary.revision
    ) {
      return { ...summary, buckets: [], notModified: true } satisfies UsageSummary;
    }
    return summary;
  });

  return { readSummary, refreshRates, awaitPersisted } as const;
});

const encodeRevisionPayload = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function computeUsageSummaryRevision(input: UsageSummaryInput, buckets: unknown): string {
  return NodeCrypto.createHash("sha256")
    .update(
      encodeRevisionPayload([
        USAGE_CONTRACT_VERSION,
        input.timeZone,
        input.sinceDay,
        input.untilDay,
        input.resolution ?? "day",
        input.sinceTime ?? null,
        input.untilTime ?? null,
        input.modelFilter ?? null,
        buckets,
      ]),
    )
    .digest("base64url");
}

export const layer = Layer.effect(UsageService, make);

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  USAGE_MERGE_COMPATIBLE_SINCE,
  type UsageBucket,
  type UsageProviderKind,
  type UsageSource,
  type UsageSourceFingerprint,
  type UsageSummary,
  type UsageTokenTotals,
} from "@t3tools/contracts/usage";

export interface EnvironmentUsage {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly summary: UsageSummary;
}

export interface ProviderTotals {
  readonly provider: UsageProviderKind;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly records: number;
  readonly sessions: number;
  readonly costShare: number;
  readonly tokenShare: number;
}

export interface ModelTotals {
  readonly model: string;
  readonly provider: UsageProviderKind;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly tokens: UsageTokenTotals;
  readonly records: number;
  readonly unpricedRecords: number;
  readonly unpricedTokens: number;
  readonly costShare: number;
  readonly tokenShare: number;
}

/** When every record lacks rates, costUsd is unknown and must not be displayed as a dollar figure. */
export function isModelCostUnknown(model: ModelTotals): boolean {
  return model.records > 0 && model.unpricedRecords >= model.records;
}

export function splitOutputTokens({ outputTokens, reasoningTokens }: UsageTokenTotals) {
  const thinking = Math.min(outputTokens, reasoningTokens);
  return { thinking, otherOutput: outputTokens - thinking };
}

export interface DailyTotals {
  readonly day: string;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly byProvider: ReadonlyMap<UsageProviderKind, { costUsd: number; totalTokens: number }>;
}

export interface HourlyTotals {
  readonly day: string;
  readonly hourStart: string;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly byProvider: ReadonlyMap<UsageProviderKind, { costUsd: number; totalTokens: number }>;
}

export interface CostQuality {
  readonly providerReportedShare: number;
  readonly modelPricedShare: number;
  readonly unpricedShare: number;
  readonly cacheSavingsUsd: number;
  readonly cacheSavingsStatus: "complete" | "partial" | "unavailable";
}

export class CacheSavings {
  #hasRecords = false;
  #hasPriced = false;
  #hasUnknown = false;
  amount = 0;

  add(bucket: UsageBucket): void {
    this.#hasRecords ||= bucket.records > 0;
    const cached = bucket.totals.cachedInputTokens;
    if (cached === 0) return;
    this.amount += bucket.cacheSavingsUsd;
    const priced = bucket.pricedCachedInputTokens;
    if (priced !== undefined) {
      this.#hasPriced ||= priced > 0;
      this.#hasUnknown ||= priced < cached;
      return;
    }
    // Older summaries only price savings for records split by category, so any unsplit cost is unknown.
    const category = bucket.categoryCostUsd;
    const known =
      bucket.unpricedRecords === 0 &&
      (category === undefined
        ? bucket.costSource === "modelPriced"
        : bucket.costUsd -
            (category.input + category.cacheRead + category.cacheWrite + category.output) <
          1e-5);
    this.#hasPriced ||= known || bucket.cacheSavingsUsd !== 0;
    this.#hasUnknown ||= !known;
  }

  get status(): CostQuality["cacheSavingsStatus"] {
    if (!this.#hasRecords) return "unavailable";
    if (!this.#hasUnknown) return "complete";
    return this.#hasPriced ? "partial" : "unavailable";
  }
}

export interface PartialUsageSource {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly provider: UsageProviderKind;
  readonly resolvedHomePath: string;
  readonly message: string | null;
}

export interface CategoryCost {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly unsplit: number;
}

export interface SpeedCost {
  readonly standard: number;
  readonly fast: number;
  readonly ultrafast: number;
  readonly premium: number;
}

export interface UsageContractMismatch {
  readonly environmentId: EnvironmentId;
  readonly direction: "serverBehind" | "clientBehind";
  readonly contractVersion: number;
}

export interface MergedUsage {
  readonly costUsd: number;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly records: number;
  readonly sessions: number;
  readonly providers: readonly ProviderTotals[];
  readonly models: readonly ModelTotals[];
  readonly daily: readonly DailyTotals[];
  readonly hourly: readonly HourlyTotals[];
  readonly costQuality: CostQuality;
  /** Owned transcript sources whose scan could not include every file. */
  readonly partialSources: readonly PartialUsageSource[];
  readonly categoryCost: CategoryCost;
  readonly speedCost: SpeedCost;
  readonly duplicateSources: readonly string[];
  readonly contributingEnvironments: readonly EnvironmentId[];
  readonly contractMismatches: readonly UsageContractMismatch[];
}

// volumeId distinguishes machines sharing a hostname and home path.
function fingerprintKey(fingerprint: UsageSourceFingerprint): string {
  return [
    fingerprint.hostId,
    fingerprint.provider,
    fingerprint.resolvedHomePath,
    fingerprint.volumeId,
  ].join(" ");
}

// Sources are one directory when either their legacy key or their physicalSourceId matches.
// physicalSourceId joins a directory read natively by Windows and through a WSL mount (path
// and dev:ino both differ); the legacy key still joins installs whose host scopes differ.
export function sourceIdentity(
  fingerprints: Iterable<UsageSourceFingerprint>,
): (fingerprint: UsageSourceFingerprint) => string {
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    const next = parent.get(key);
    if (next === undefined || next === key) return key;
    const root = find(next);
    parent.set(key, root);
    return root;
  };
  for (const fingerprint of fingerprints) {
    if (fingerprint.physicalSourceId === undefined) continue;
    const legacy = find(fingerprintKey(fingerprint));
    const physical = find(`\u0000${fingerprint.provider}\u0000${fingerprint.physicalSourceId}`);
    if (legacy !== physical) parent.set(legacy, physical);
  }
  return (fingerprint) => find(fingerprintKey(fingerprint));
}

/**
 * Decides which source reading owns each physical transcript directory, so environments resolving
 * one provider home (worktree servers, for instance) don't double count. The most recently read
 * summary claims a directory, the rest drop its buckets; environment ids break read-time ties. By
 * source, not environment: one server can reach a directory through two mounts.
 */
function claimSources(
  environments: readonly EnvironmentUsage[],
  sourceKey: (fingerprint: UsageSourceFingerprint) => string,
): {
  readonly ownerByFingerprint: ReadonlyMap<string, UsageSource>;
  readonly duplicates: readonly string[];
} {
  const ownerByFingerprint = new Map<string, UsageSource>();
  const duplicates: string[] = [];

  const ordered = [...environments].sort(
    (a, b) =>
      (Date.parse(b.summary.readAt) || 0) - (Date.parse(a.summary.readAt) || 0) ||
      a.environmentId.localeCompare(b.environmentId),
  );

  for (const environment of ordered) {
    for (const source of environment.summary.sources) {
      if (source.status === "missing") continue;
      const key = sourceKey(source.fingerprint);
      if (ownerByFingerprint.has(key)) {
        duplicates.push(`${environment.label}: ${source.fingerprint.resolvedHomePath}`);
        continue;
      }
      ownerByFingerprint.set(key, source);
    }
  }

  return { ownerByFingerprint, duplicates };
}

function ownedContribution(
  environment: EnvironmentUsage,
  ownerByFingerprint: ReadonlyMap<string, UsageSource>,
  sourceKey: (fingerprint: UsageSourceFingerprint) => string,
): {
  readonly buckets: readonly UsageBucket[];
  readonly unattributedProviders: ReadonlySet<UsageProviderKind>;
  readonly sessionsByProvider: ReadonlyMap<UsageProviderKind, number>;
} {
  const unownedProviders = new Set<UsageProviderKind>();
  const ownedProviders = new Set<UsageProviderKind>();
  const ownedSources = new Set<string>();
  const sessionsByProvider = new Map<UsageProviderKind, number>();
  for (const source of environment.summary.sources) {
    if (source.status === "missing") continue;
    if (ownerByFingerprint.get(sourceKey(source.fingerprint)) === source) {
      const provider = source.fingerprint.provider;
      ownedProviders.add(provider);
      ownedSources.add(`${provider}\u0000${source.fingerprint.resolvedHomePath}`);
      // Count distinct sessions per directory; bucket sums overcount sessions spanning days/models.
      sessionsByProvider.set(
        provider,
        (sessionsByProvider.get(provider) ?? 0) + source.distinctSessions,
      );
    } else {
      unownedProviders.add(source.fingerprint.provider);
    }
  }
  // A legacy provider-wide bucket cannot be divided between directory owners.
  const unattributedProviders = new Set(
    environment.summary.buckets
      .filter(
        (bucket) =>
          bucket.sourcePath === undefined &&
          ownedProviders.has(bucket.provider) &&
          unownedProviders.has(bucket.provider),
      )
      .map((bucket) => bucket.provider),
  );
  return {
    unattributedProviders,
    buckets: environment.summary.buckets.filter((bucket) =>
      bucket.sourcePath === undefined
        ? ownedProviders.has(bucket.provider) && !unattributedProviders.has(bucket.provider)
        : ownedSources.has(`${bucket.provider}\u0000${bucket.sourcePath}`),
    ),
    sessionsByProvider,
  };
}

function bucketTokens(bucket: UsageBucket): number {
  // reasoningTokens is a subset of outputTokens and must not be added again.
  return (
    bucket.totals.uncachedInputTokens +
    bucket.totals.cachedInputTokens +
    bucket.totals.cacheCreationTokens +
    bucket.totals.outputTokens
  );
}

export function isCompatibleUsageContractVersion(version: number, expected: number): boolean {
  return version >= USAGE_MERGE_COMPATIBLE_SINCE && version <= expected;
}

interface ProviderSpend {
  readonly usd: number;
  readonly t3Usd: number;
}

/** What one computer's own history adds up to. Environments that read the same folder are one. */
export interface ComputerUsage {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  /** Only providers whose history could be read, even if there was none, and the part T3 Code ran. */
  readonly spend: ReadonlyMap<UsageProviderKind, ProviderSpend>;
}

/** Each computer's cost by provider, counting every folder once as `mergeUsage` does. */
export function usageByComputer(
  environments: readonly EnvironmentUsage[],
  expectedContractVersion: number,
): ReadonlyArray<ComputerUsage> {
  const current = environments.filter(({ summary }) =>
    isCompatibleUsageContractVersion(summary.contractVersion, expectedContractVersion),
  );
  const sourceKey = sourceIdentity(
    current.flatMap(({ summary }) => summary.sources.map(({ fingerprint }) => fingerprint)),
  );
  const { ownerByFingerprint } = claimSources(current, sourceKey);
  let computers: Array<{
    readonly environmentIds: EnvironmentId[];
    readonly folders: Set<string>;
    readonly spend: Map<UsageProviderKind, ProviderSpend>;
  }> = [];
  const add = (
    spend: Map<UsageProviderKind, ProviderSpend>,
    provider: UsageProviderKind,
    more: ProviderSpend,
  ) => {
    const known = spend.get(provider) ?? { usd: 0, t3Usd: 0 };
    spend.set(provider, { usd: known.usd + more.usd, t3Usd: known.t3Usd + more.t3Usd });
  };
  for (const environment of current) {
    const read = environment.summary.sources.filter(({ status }) => status !== "failed");
    const computer = {
      environmentIds: [environment.environmentId],
      // Cursor's usage belongs to an account, which several computers can share.
      folders: new Set(
        read.flatMap(({ fingerprint }) =>
          fingerprint.provider === "cursor" ? [] : [sourceKey(fingerprint)],
        ),
      ),
      spend: new Map<UsageProviderKind, ProviderSpend>(
        read.map(({ fingerprint }) => [fingerprint.provider, { usd: 0, t3Usd: 0 }]),
      ),
    };
    const { buckets } = ownedContribution(environment, ownerByFingerprint, sourceKey);
    for (const { provider, costUsd, t3CostUsd = 0 } of buckets) {
      add(computer.spend, provider, { usd: costUsd, t3Usd: t3CostUsd });
    }
    const shared = computers.filter(({ folders }) =>
      [...folders].some((folder) => computer.folders.has(folder)),
    );
    computers = computers.filter((known) => !shared.includes(known));
    for (const known of shared) {
      computer.environmentIds.unshift(...known.environmentIds);
      for (const folder of known.folders) computer.folders.add(folder);
      for (const [provider, spend] of known.spend) add(computer.spend, provider, spend);
    }
    computers.push(computer);
  }
  return computers;
}

const EMPTY_MERGED: MergedUsage = {
  costUsd: 0,
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  records: 0,
  sessions: 0,
  providers: [],
  models: [],
  daily: [],
  hourly: [],
  costQuality: {
    providerReportedShare: 0,
    modelPricedShare: 0,
    unpricedShare: 0,
    cacheSavingsUsd: 0,
    cacheSavingsStatus: "unavailable",
  },
  partialSources: [],
  categoryCost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, unsplit: 0 },
  speedCost: { standard: 0, fast: 0, ultrafast: 0, premium: 0 },
  duplicateSources: [],
  contributingEnvironments: [],
  contractMismatches: [],
};

export function mergeUsage(
  environments: readonly EnvironmentUsage[],
  expectedContractVersion: number,
): MergedUsage {
  if (environments.length === 0) return EMPTY_MERGED;

  const current: EnvironmentUsage[] = [];
  const contractMismatches: UsageContractMismatch[] = [];
  for (const environment of environments) {
    if (
      isCompatibleUsageContractVersion(environment.summary.contractVersion, expectedContractVersion)
    ) {
      current.push(environment);
    } else {
      contractMismatches.push({
        environmentId: environment.environmentId,
        direction:
          environment.summary.contractVersion < expectedContractVersion
            ? "serverBehind"
            : "clientBehind",
        contractVersion: environment.summary.contractVersion,
      });
    }
  }

  const sourceKey = sourceIdentity(
    current.flatMap((environment) =>
      environment.summary.sources.map((source) => source.fingerprint),
    ),
  );
  const { ownerByFingerprint, duplicates } = claimSources(current, sourceKey);
  const partialSources: PartialUsageSource[] = [];
  for (const environment of current) {
    for (const source of environment.summary.sources) {
      if (
        source.status === "partial" &&
        ownerByFingerprint.get(sourceKey(source.fingerprint)) === source
      ) {
        partialSources.push({
          environmentId: environment.environmentId,
          label: environment.label,
          provider: source.fingerprint.provider,
          resolvedHomePath: source.fingerprint.resolvedHomePath,
          message: source.message,
        });
      }
    }
  }

  let costUsd = 0;
  let uncachedInputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let records = 0;
  let sessions = 0;
  const savings = new CacheSavings();
  let providerReportedRecords = 0;
  let unpricedRecords = 0;
  const categoryCost = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  const speedCost = { fast: 0, ultrafast: 0, premium: 0 };

  const providerAccumulator = new Map<
    UsageProviderKind,
    { costUsd: number; totalTokens: number; records: number; sessions: number }
  >();
  const modelAccumulator = new Map<
    string,
    {
      provider: UsageProviderKind;
      costUsd: number;
      totalTokens: number;
      tokens: UsageTokenTotals;
      records: number;
      unpricedRecords: number;
      unpricedTokens: number;
    }
  >();
  const dailyAccumulator = new Map<
    string,
    {
      costUsd: number;
      totalTokens: number;
      byProvider: Map<UsageProviderKind, { costUsd: number; totalTokens: number }>;
    }
  >();
  const hourlyAccumulator = new Map<
    string,
    {
      day: string;
      hourStart: string;
      costUsd: number;
      totalTokens: number;
      byProvider: Map<UsageProviderKind, { costUsd: number; totalTokens: number }>;
    }
  >();
  const contributingEnvironments: EnvironmentId[] = [];

  for (const environment of current) {
    const { buckets, sessionsByProvider, unattributedProviders } = ownedContribution(
      environment,
      ownerByFingerprint,
      sourceKey,
    );
    for (const source of environment.summary.sources) {
      if (
        !unattributedProviders.has(source.fingerprint.provider) ||
        ownerByFingerprint.get(sourceKey(source.fingerprint)) !== source
      )
        continue;
      const message =
        "This server combines usage across directories owned by different environments. Its overlapping totals are excluded; update the server for complete coverage.";
      const existing = partialSources.find(
        (entry) =>
          entry.environmentId === environment.environmentId &&
          entry.provider === source.fingerprint.provider &&
          entry.resolvedHomePath === source.fingerprint.resolvedHomePath,
      );
      if (existing !== undefined) continue;
      partialSources.push({
        environmentId: environment.environmentId,
        label: environment.label,
        provider: source.fingerprint.provider,
        resolvedHomePath: source.fingerprint.resolvedHomePath,
        message,
      });
    }
    if (buckets.length > 0) contributingEnvironments.push(environment.environmentId);

    for (const [providerKind, providerSessions] of sessionsByProvider) {
      sessions += providerSessions;
      if (providerSessions === 0) continue;
      const provider = providerAccumulator.get(providerKind) ?? {
        costUsd: 0,
        totalTokens: 0,
        records: 0,
        sessions: 0,
      };
      provider.sessions += providerSessions;
      providerAccumulator.set(providerKind, provider);
    }

    for (const bucket of buckets) {
      const tokens = bucketTokens(bucket);

      costUsd += bucket.costUsd;
      savings.add(bucket);
      uncachedInputTokens += bucket.totals.uncachedInputTokens;
      cachedInputTokens += bucket.totals.cachedInputTokens;
      cacheCreationTokens += bucket.totals.cacheCreationTokens;
      outputTokens += bucket.totals.outputTokens;
      reasoningTokens += bucket.totals.reasoningTokens;
      records += bucket.records;
      unpricedRecords += bucket.unpricedRecords;
      if (bucket.costSource === "providerReported") providerReportedRecords += bucket.records;
      if (bucket.categoryCostUsd !== undefined) {
        categoryCost.input += bucket.categoryCostUsd.input;
        categoryCost.cacheRead += bucket.categoryCostUsd.cacheRead;
        categoryCost.cacheWrite += bucket.categoryCostUsd.cacheWrite;
        categoryCost.output += bucket.categoryCostUsd.output;
      }
      speedCost.fast += bucket.fastCostUsd ?? 0;
      speedCost.ultrafast += bucket.ultrafastCostUsd ?? 0;
      speedCost.premium += bucket.speedPremiumUsd ?? 0;

      const provider = providerAccumulator.get(bucket.provider) ?? {
        costUsd: 0,
        totalTokens: 0,
        records: 0,
        sessions: 0,
      };
      provider.costUsd += bucket.costUsd;
      provider.totalTokens += tokens;
      provider.records += bucket.records;
      providerAccumulator.set(bucket.provider, provider);

      const modelKey = `${bucket.provider} ${bucket.model}`;
      const model = modelAccumulator.get(modelKey) ?? {
        provider: bucket.provider,
        costUsd: 0,
        totalTokens: 0,
        tokens: {
          uncachedInputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        records: 0,
        unpricedRecords: 0,
        unpricedTokens: 0,
      };
      model.costUsd += bucket.costUsd;
      model.totalTokens += tokens;
      model.tokens = {
        uncachedInputTokens: model.tokens.uncachedInputTokens + bucket.totals.uncachedInputTokens,
        cachedInputTokens: model.tokens.cachedInputTokens + bucket.totals.cachedInputTokens,
        cacheCreationTokens: model.tokens.cacheCreationTokens + bucket.totals.cacheCreationTokens,
        outputTokens: model.tokens.outputTokens + bucket.totals.outputTokens,
        reasoningTokens: model.tokens.reasoningTokens + bucket.totals.reasoningTokens,
      };
      model.records += bucket.records;
      model.unpricedRecords += bucket.unpricedRecords;
      if (bucket.unpricedTokens !== undefined) {
        model.unpricedTokens += bucket.unpricedTokens;
      } else if (bucket.records > 0) {
        model.unpricedTokens += (tokens * bucket.unpricedRecords) / bucket.records;
      }
      modelAccumulator.set(modelKey, model);

      const day = dailyAccumulator.get(bucket.day) ?? {
        costUsd: 0,
        totalTokens: 0,
        byProvider: new Map<UsageProviderKind, { costUsd: number; totalTokens: number }>(),
      };
      day.costUsd += bucket.costUsd;
      day.totalTokens += tokens;
      const dayProvider = day.byProvider.get(bucket.provider) ?? { costUsd: 0, totalTokens: 0 };
      dayProvider.costUsd += bucket.costUsd;
      dayProvider.totalTokens += tokens;
      day.byProvider.set(bucket.provider, dayProvider);
      dailyAccumulator.set(bucket.day, day);

      if (bucket.hourStart !== undefined) {
        const hour = hourlyAccumulator.get(bucket.hourStart) ?? {
          day: bucket.day,
          hourStart: bucket.hourStart,
          costUsd: 0,
          totalTokens: 0,
          byProvider: new Map<UsageProviderKind, { costUsd: number; totalTokens: number }>(),
        };
        hour.costUsd += bucket.costUsd;
        hour.totalTokens += tokens;
        const hourProvider = hour.byProvider.get(bucket.provider) ?? {
          costUsd: 0,
          totalTokens: 0,
        };
        hourProvider.costUsd += bucket.costUsd;
        hourProvider.totalTokens += tokens;
        hour.byProvider.set(bucket.provider, hourProvider);
        hourlyAccumulator.set(bucket.hourStart, hour);
      }
    }
  }

  const totalTokens = uncachedInputTokens + cachedInputTokens + cacheCreationTokens + outputTokens;

  const providers: ProviderTotals[] = [...providerAccumulator.entries()]
    .map(([provider, totals]) => ({
      provider,
      costUsd: totals.costUsd,
      totalTokens: totals.totalTokens,
      records: totals.records,
      sessions: totals.sessions,
      costShare: costUsd === 0 ? 0 : totals.costUsd / costUsd,
      tokenShare: totalTokens === 0 ? 0 : totals.totalTokens / totalTokens,
    }))
    .sort((a, b) => b.costUsd - a.costUsd);

  const models: ModelTotals[] = [...modelAccumulator.entries()]
    .map(([key, totals]) => ({
      model: key.slice(key.indexOf(" ") + 1),
      provider: totals.provider,
      costUsd: totals.costUsd,
      totalTokens: totals.totalTokens,
      tokens: totals.tokens,
      records: totals.records,
      unpricedRecords: totals.unpricedRecords,
      unpricedTokens: totals.unpricedTokens,
      costShare: costUsd === 0 ? 0 : totals.costUsd / costUsd,
      tokenShare: totalTokens === 0 ? 0 : totals.totalTokens / totalTokens,
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  const daily: DailyTotals[] = [...dailyAccumulator.entries()]
    .map(([day, totals]) => ({
      day,
      costUsd: totals.costUsd,
      totalTokens: totals.totalTokens,
      byProvider: totals.byProvider,
    }))
    .sort((a, b) => a.day.localeCompare(b.day));

  const hourly: HourlyTotals[] = [...hourlyAccumulator.values()].sort((a, b) =>
    a.hourStart.localeCompare(b.hourStart),
  );

  return {
    costUsd,
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    records,
    sessions,
    providers,
    models,
    daily,
    hourly,
    costQuality: {
      providerReportedShare: records === 0 ? 0 : providerReportedRecords / records,
      unpricedShare: records === 0 ? 0 : unpricedRecords / records,
      modelPricedShare:
        records === 0 ? 0 : (records - providerReportedRecords - unpricedRecords) / records,
      cacheSavingsUsd: savings.amount,
      cacheSavingsStatus: savings.status,
    },
    partialSources,
    categoryCost: {
      ...categoryCost,
      unsplit: Math.max(
        0,
        costUsd -
          categoryCost.input -
          categoryCost.cacheRead -
          categoryCost.cacheWrite -
          categoryCost.output,
      ),
    },
    speedCost: {
      ...speedCost,
      standard: Math.max(0, costUsd - speedCost.fast - speedCost.ultrafast),
    },
    duplicateSources: duplicates,
    contributingEnvironments,
    contractMismatches,
  };
}

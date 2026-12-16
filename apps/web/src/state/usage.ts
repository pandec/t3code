import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  AuthDiagnosticsReadScope,
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type UsageBucket,
  type UsageAccessRequest,
  type UsageSummary,
  type UsageProviderKind,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { refreshUsage, usageSummaryInput } from "@t3tools/client-runtime/state/usage";
import {
  resolveUsageAccess,
  unansweredUsageAccessRequests,
} from "@t3tools/client-runtime/state/usage-access";
import {
  attributeGatewayBucket,
  mergeUsage,
  type EnvironmentUsage,
  type MergedUsage,
  type UsageAttribution,
} from "@t3tools/shared/usageMerge";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, mSource, useMessages, useLocale, type M } from "gt-react";
import { useState } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  classifyEnvironmentUsage,
  usageProgress,
  type EnvironmentUsageState,
} from "../usage/usageCoverage";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "./session";

export interface EnvironmentUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pinned: boolean;
  readonly isPending: boolean;
  readonly canReadDiagnostics: boolean;
  /** Agents still waiting for a usage access answer that this session may save. */
  readonly accessRequests: readonly UsageAccessRequest[];
  readonly isConnected: boolean;
  readonly error: string | null;
  readonly summary: UsageSummary | null;
  /** Rich coverage classification layered over upstream's progressive status fields. */
  readonly state?: EnvironmentUsageState;
}

function environmentUsageState(environment: EnvironmentUsageStatus): EnvironmentUsageState {
  if (environment.state !== undefined) return environment.state;
  if (environment.summary !== null) return { kind: "reported", summary: environment.summary };
  return environment.error === null ? { kind: "reporting" } : { kind: "failed" };
}

/**
 * Keyed by the serialised window so switching ranges does not thrash the atom cache and
 * readers of one window share each query. A never-connected environment's query stays
 * pending forever, so the connection phase, not the query result, decides whether it is
 * still reporting or terminally unreachable.
 */
const usageByWindowAtom = Atom.family((windowKey: string) =>
  Atom.make((get): readonly EnvironmentUsageStatus[] => {
    const input = JSON.parse(windowKey) as UsageSummaryInput;
    const presentations = get(environmentPresentations.presentationsAtom);

    const statuses: EnvironmentUsageStatus[] = [];
    for (const [environmentId, presentation] of presentations) {
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const session = AsyncResult.getOrElse(sessionResult, () => null);
      const hasSessionError = sessionResult._tag === "Failure";
      const access = resolveUsageAccess(
        { connectionPhase: presentation.connection.phase, session, hasSessionError },
        mSource,
      );
      if (!access.canReadDiagnostics) {
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          pinned: presentation.entry.pinned === true,
          isConnected,
          ...access,
          accessRequests: [],
          summary: null,
          // A known denial is terminal; an unchecked session waits like any
          // other unanswered environment, or reads as not connected.
          state: classifyEnvironmentUsage({
            phase: presentation.connection.phase,
            failed: session !== null || hasSessionError,
            summary: null,
          }),
        });
        continue;
      }
      const result = get(
        serverEnvironment.usageSummary({
          environmentId,
          input: usageSummaryInput(
            input,
            get(serverEnvironment.usageModelFilterAtom(environmentId)),
          ),
        }),
      );
      const summary = AsyncResult.getOrElse(result, () => null);
      const state = classifyEnvironmentUsage({
        phase: presentation.connection.phase,
        failed: result._tag === "Failure",
        summary,
      });
      statuses.push({
        environmentId,
        label: presentation.entry.target.label,
        pinned: presentation.entry.pinned === true,
        isPending: result.waiting,
        canReadDiagnostics: true,
        accessRequests:
          (summary?.accessRequests?.length ?? 0) === 0
            ? []
            : unansweredUsageAccessRequests({
                canAnswer: sessionHasScope(sessionResult, AuthProvidersManageScope),
                summary,
                config: get(serverEnvironment.configValueAtom(environmentId)),
              }),
        isConnected,
        error: state.kind === "failed" ? msg("This environment could not report usage.") : null,
        summary,
        state,
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`web-usage:window:${windowKey}`)),
);

export interface UsageView {
  readonly merged: MergedUsage;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly isPending: boolean;
  /**
   * The usage to draw: this window's once a selected environment answers,
   * until then the last window answered for the same selection and grouping.
   * Null while nothing has answered and something still could.
   */
  readonly shown: {
    readonly window: UsageSummaryInput;
    readonly merged: MergedUsage;
    /** The visible environments behind `merged`, so a model's detail merges the same data. */
    readonly environments: readonly EnvironmentUsageStatus[];
  } | null;
  /**
   * The selected environments with hidden providers' buckets and sources
   * removed, for any further merge (a model's detail) that must match `merged`.
   */
  readonly visibleEnvironments: readonly EnvironmentUsageStatus[];
  /**
   * True while selected environments that can still answer are answering.
   * Failed and not-connected environments are reported through their own
   * coverage rows: totals will not improve by waiting on them, so they must not
   * read as "still reporting".
   */
  readonly isPartial: boolean;
  readonly refresh: (input?: UsageSummaryInput) => Promise<void>;
}

/**
 * `keepBucket` narrows the merge (e.g. to one model) with source ownership still applied,
 * so the result matches that slice of the full merge; session counts are not narrowed.
 * `attribution` must match the full merge's so a slice credits gateway buckets alike.
 */
function mergeAnsweredUsage(
  environments: readonly EnvironmentUsageStatus[],
  keepBucket?: (bucket: UsageBucket) => boolean,
  attribution: UsageAttribution = "pool",
): MergedUsage {
  const answered: EnvironmentUsage[] = environments.flatMap((environment) => {
    const state = environmentUsageState(environment);
    if (state.kind !== "reported") return [];
    const { summary } = state;
    return [
      {
        environmentId: environment.environmentId,
        label: environment.label,
        summary:
          keepBucket === undefined
            ? summary
            : { ...summary, buckets: summary.buckets.filter(keepBucket) },
      },
    ];
  });
  return mergeUsage(answered, USAGE_CONTRACT_VERSION, { attribution });
}

/**
 * Pool attribution can credit a model's buckets to a provider other than the scanning
 * harness, so narrow by model name first: if every merged row for it lands on the row's
 * provider, that is the row. Otherwise the scanned provider decides.
 */
export function mergeModelUsage(
  environments: readonly EnvironmentUsageStatus[],
  model: { readonly provider: UsageBucket["provider"]; readonly model: string },
  attribution: UsageAttribution = "pool",
): MergedUsage {
  const byName = mergeAnsweredUsage(
    environments,
    (bucket) => bucket.model === model.model,
    attribution,
  );
  if (byName.models.every((row) => row.provider === model.provider)) return byName;
  return mergeAnsweredUsage(
    environments,
    (bucket) => bucket.provider === model.provider && bucket.model === model.model,
    attribution,
  );
}

const NO_HIDDEN_PROVIDERS: ReadonlySet<UsageProviderKind> = new Set();

function sameSet<T>(a: ReadonlySet<T> | null, b: ReadonlySet<T> | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

/**
 * Filters the summary the merge reads so totals, shares, and session counts cover only visible
 * providers. Under `"pool"` a bucket drops only when its credited pool is hidden and every source
 * stays (hidden apps' sessions zeroed), since sources decide ownership; removing a bucket never
 * changes another's, so this matches filtering after ownership and attribution.
 */
function withoutProviders(
  environments: readonly EnvironmentUsageStatus[],
  hiddenProviders: ReadonlySet<UsageProviderKind>,
  attribution: UsageAttribution,
): readonly EnvironmentUsageStatus[] {
  if (hiddenProviders.size === 0) return environments;
  const visible = (summary: UsageSummary): UsageSummary => ({
    ...summary,
    buckets: summary.buckets.filter(
      (bucket) =>
        !hiddenProviders.has(
          attribution === "pool" ? attributeGatewayBucket(bucket).provider : bucket.provider,
        ),
    ),
    sources:
      attribution === "pool"
        ? summary.sources.map((source) =>
            hiddenProviders.has(source.fingerprint.provider)
              ? { ...source, distinctSessions: 0 }
              : source,
          )
        : summary.sources.filter((source) => !hiddenProviders.has(source.fingerprint.provider)),
  });
  return environments.map((environment) => {
    const state = environmentUsageState(environment);
    const summary = environment.summary === null ? null : visible(environment.summary);
    return {
      ...environment,
      summary,
      state:
        state.kind !== "reported"
          ? state
          : {
              kind: "reported",
              summary:
                summary !== null && state.summary === environment.summary
                  ? summary
                  : visible(state.summary),
            },
    };
  });
}

export interface UsageOptions {
  /** Gateway grouping; must match any further merge of the same view. */
  readonly attribution?: UsageAttribution;
  readonly hiddenProviders?: ReadonlySet<UsageProviderKind>;
}

function deriveSelection(
  marked: readonly EnvironmentUsageStatus[],
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: ReadonlySet<UsageProviderKind>,
  attribution: UsageAttribution,
  locale: string,
  m: M,
) {
  const environments = marked.map((environment) =>
    environment.error === null ? environment : { ...environment, error: m(environment.error) },
  );
  const selectedEnvironments =
    selectedEnvironmentIds === null
      ? environments
      : environments.filter((environment) => selectedEnvironmentIds.has(environment.environmentId));
  const visibleEnvironments = withoutProviders(selectedEnvironments, hiddenProviders, attribution);
  return {
    marked,
    locale,
    environments,
    selectedEnvironmentIds,
    hiddenProviders,
    attribution,
    selectedEnvironments,
    visibleEnvironments,
    merged: mergeAnsweredUsage(visibleEnvironments, undefined, attribution),
  };
}

export function useUsage(
  input: UsageSummaryInput,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  { attribution = "pool", hiddenProviders = NO_HIDDEN_PROVIDERS }: UsageOptions = {},
): UsageView {
  const windowKey = JSON.stringify({
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    timeZone: input.timeZone,
    resolution: input.resolution,
    sinceTime: input.sinceTime,
    untilTime: input.untilTime,
  });
  const atom = usageByWindowAtom(windowKey);
  const marked = useAtomValue(atom);
  const m = useMessages();
  const locale = useLocale();
  // Identity-based render sync needs a derivation retained by inputs across renders.
  const [derived, setDerived] = useState(() =>
    deriveSelection(marked, selectedEnvironmentIds, hiddenProviders, attribution, locale, m),
  );
  let current = derived;
  if (
    derived.marked !== marked ||
    derived.locale !== locale ||
    !sameSet(derived.selectedEnvironmentIds, selectedEnvironmentIds) ||
    !sameSet(derived.hiddenProviders, hiddenProviders) ||
    derived.attribution !== attribution
  ) {
    current = deriveSelection(
      marked,
      selectedEnvironmentIds,
      hiddenProviders,
      attribution,
      locale,
      m,
    );
    setDerived(current);
  }
  const { environments, selectedEnvironments, visibleEnvironments, merged } = current;

  const refresh = (nextInput?: UsageSummaryInput) =>
    refreshUsage({
      registry: appAtomRegistry,
      server: serverEnvironment,
      presentations: environmentPresentations,
      environmentIds: selectedEnvironments
        .filter(
          (environment) =>
            environment.canReadDiagnostics &&
            readEnvironmentScope(environment.environmentId, AuthDiagnosticsReadScope),
        )
        .map(({ environmentId }) => environmentId),
      input: nextInput ?? (JSON.parse(windowKey) as UsageSummaryInput),
    });

  const progress = usageProgress(selectedEnvironments.map(environmentUsageState));
  const answered = selectedEnvironments.some(
    (environment) => environmentUsageState(environment).kind === "reported",
  );

  const [lastAnswered, setLastAnswered] = useState<
    | (NonNullable<UsageView["shown"]> & {
        readonly selection: typeof selectedEnvironmentIds;
        readonly hidden: typeof hiddenProviders;
        readonly attribution: UsageAttribution;
      })
    | null
  >(null);
  if (
    answered &&
    (lastAnswered?.merged !== merged ||
      lastAnswered.window !== input ||
      !sameSet(lastAnswered.selection, selectedEnvironmentIds) ||
      !sameSet(lastAnswered.hidden, hiddenProviders) ||
      lastAnswered.attribution !== attribution)
  ) {
    setLastAnswered({
      window: input,
      merged,
      environments: visibleEnvironments,
      selection: selectedEnvironmentIds,
      hidden: hiddenProviders,
      attribution,
    });
  }
  // Kept usage only stands in for the same environments, provider filter and
  // grouping.
  const kept =
    lastAnswered !== null &&
    sameSet(lastAnswered.selection, selectedEnvironmentIds) &&
    sameSet(lastAnswered.hidden, hiddenProviders) &&
    lastAnswered.attribution === attribution
      ? lastAnswered
      : null;
  const fresh = { window: input, merged, environments: visibleEnvironments };
  const shown = progress.isPending ? kept : fresh;

  return {
    merged,
    environments,
    selectedEnvironments,
    visibleEnvironments,
    isPending: progress.isPending,
    shown,
    isPartial: progress.isPartial,
    refresh,
  };
}

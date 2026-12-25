import { AuthProvidersManageScope, AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  USAGE_CONTRACT_VERSION,
  type UsageAccessRequest,
  type UsageProviderKind,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  refreshUsage,
  usageSummaryInput,
  withoutUsageProviders,
} from "@t3tools/client-runtime/state/usage";
import {
  resolveUsageAccess,
  unansweredUsageAccessRequests,
} from "@t3tools/client-runtime/state/usage-access";
import { mergeUsage, type EnvironmentUsage, type MergedUsage } from "@t3tools/shared/usageMerge";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { mSource, useMessages } from "gt-react-native";
import { use, useCallback, useMemo } from "react";

import { useAtomValueWhileVisible } from "../features/home/home-route-visibility";
import {
  classifyEnvironmentUsage,
  usageProgress,
  type EnvironmentUsageState,
} from "../lib/usageCoverage";
import { NativeWorkspaceTabActivityContext } from "../native/v5-workspace-context";
import { appAtomRegistry } from "./atom-registry";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "./session";

export interface EnvironmentUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly queryPending: boolean;
  readonly state: EnvironmentUsageState;
  /** Whether this connection holds the diagnostics grant usage needs. */
  readonly canReadDiagnostics: boolean;
  /**
   * Why a `failed` environment cannot report: a denied grant or a failed
   * access check need different fixes than a failed scan. Null otherwise.
   */
  readonly accessError: string | null;
  /** Agents still waiting for a usage access answer that this session may save. */
  readonly accessRequests: readonly UsageAccessRequest[];
}

const usageByWindowAtom = Atom.family((windowKey: string) =>
  Atom.make((get): readonly EnvironmentUsageStatus[] => {
    const input = JSON.parse(windowKey) as UsageSummaryInput;
    const presentations = get(environmentPresentations.presentationsAtom);

    const statuses: EnvironmentUsageStatus[] = [];
    for (const [environmentId, presentation] of presentations) {
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const session = AsyncResult.getOrElse(sessionResult, () => null);
      const hasSessionError = sessionResult._tag === "Failure";
      const access = resolveUsageAccess(
        {
          connectionPhase: presentation.connection.phase,
          session,
          hasSessionError,
        },
        // English: the screen resolves it, and this atom outlives a language switch.
        mSource,
      );
      if (!access.canReadDiagnostics) {
        // Map upstream's access check onto the fork's coverage states: a check
        // still running is reporting, an offline connection that never
        // prepared a session is unreachable, and a denial or failed check is
        // a terminal failure carrying its reason.
        const state: EnvironmentUsageState = access.isPending
          ? { kind: "reporting" }
          : session === null && !hasSessionError
            ? { kind: "unreachable" }
            : { kind: "failed" };
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          queryPending: false,
          state,
          canReadDiagnostics: false,
          accessError: state.kind === "failed" ? access.error : null,
          accessRequests: [],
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
        queryPending: result.waiting,
        state,
        canReadDiagnostics: true,
        accessError: null,
        accessRequests:
          (summary?.accessRequests?.length ?? 0) === 0
            ? []
            : unansweredUsageAccessRequests({
                canAnswer: sessionHasScope(sessionResult, AuthProvidersManageScope),
                summary,
                config: get(serverEnvironment.configValueAtom(environmentId)),
              }),
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`mobile-usage:window:${windowKey}`)),
);

/** Every environment usage can come from, without asking any of them for usage. */
const usageEnvironmentsAtom = Atom.make((get): readonly EnvironmentUsageStatus[] =>
  [...get(environmentPresentations.presentationsAtom)].map(([environmentId, presentation]) => ({
    environmentId,
    label: presentation.entry.target.label,
    queryPending: false,
    state: classifyEnvironmentUsage({
      phase: presentation.connection.phase,
      failed: false,
      summary: null,
    }),
    canReadDiagnostics: false,
    accessError: null,
    accessRequests: [],
  })),
).pipe(Atom.withLabel("mobile-usage:environments"));

export interface UsageView {
  readonly merged: MergedUsage;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];

  readonly isPending: boolean;
  /**
   * True while environments that can still answer are answering. Failed and
   * unreachable environments are terminal and reported through coverage rows:
   * totals will not improve by waiting on them, so they must not read as
   * "still reporting".
   */
  readonly isPartial: boolean;
  readonly refresh: (input?: UsageSummaryInput) => Promise<void>;
}

export function useUsage(
  input: UsageSummaryInput,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: ReadonlySet<UsageProviderKind>,
  /** Off, it lists the environments without loading their usage. */
  load = true,
): UsageView {
  const windowKey = useMemo(
    () =>
      JSON.stringify({
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        timeZone: input.timeZone,
        resolution: input.resolution,
        sinceTime: input.sinceTime,
        untilTime: input.untilTime,
      }),
    [
      input.sinceDay,
      input.untilDay,
      input.timeZone,
      input.resolution,
      input.sinceTime,
      input.untilTime,
    ],
  );
  const messages = useMessages();
  // Reads each environment's config, which every provider check rewrites; a retained, hidden
  // Usage tab holds its last value until shown.
  const markedEnvironments = useAtomValueWhileVisible(
    load ? usageByWindowAtom(windowKey) : usageEnvironmentsAtom,
    use(NativeWorkspaceTabActivityContext)?.active ?? true,
  );
  const environments = useMemo(
    () =>
      markedEnvironments.map((environment) =>
        environment.accessError === null
          ? environment
          : { ...environment, accessError: messages(environment.accessError) },
      ),
    [markedEnvironments, messages],
  );
  const selectedEnvironments = useMemo(() => {
    const selected =
      selectedEnvironmentIds === null
        ? environments
        : environments.filter(({ environmentId }) => selectedEnvironmentIds.has(environmentId));
    if (hiddenProviders.size === 0) return selected;
    return selected.map((environment) =>
      environment.state.kind === "reported"
        ? { ...environment, state: withoutUsageProviders([environment.state], hiddenProviders)[0]! }
        : environment,
    );
  }, [environments, selectedEnvironmentIds, hiddenProviders]);

  // The shared helper refetches model pricing, then rescans each selected
  // environment's transcripts, so a model released since the last daily fetch
  // gets priced by the rescan.
  const refresh = useCallback(
    (nextInput?: UsageSummaryInput) => {
      const environmentIds = selectedEnvironments.map(({ environmentId }) => environmentId);
      // The Limits section on the same screen reads provider quota snapshots,
      // which the transcript rescan never touches (web refreshes them
      // explicitly on its Limits tab).
      for (const environmentId of environmentIds) {
        void runAtomCommand(
          appAtomRegistry,
          serverEnvironment.refreshProviders,
          { environmentId, input: {} },
          { reportFailure: false },
        );
      }
      return refreshUsage({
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
    },
    [selectedEnvironments, windowKey],
  );

  const merged = useMemo(() => {
    const answered: EnvironmentUsage[] = selectedEnvironments.flatMap((environment) =>
      environment.state.kind === "reported"
        ? [
            {
              environmentId: environment.environmentId,
              label: environment.label,
              summary: environment.state.summary,
            },
          ]
        : [],
    );
    return mergeUsage(answered, USAGE_CONTRACT_VERSION);
  }, [selectedEnvironments]);

  const progress = usageProgress(selectedEnvironments.map((environment) => environment.state));

  return {
    merged,
    environments,
    selectedEnvironments,
    isPending: progress.isPending,
    isPartial: progress.isPartial,
    refresh,
  };
}

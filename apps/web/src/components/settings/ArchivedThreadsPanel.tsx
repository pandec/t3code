import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ContextMenuSource } from "@t3tools/contracts";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { m as resolveMessage } from "~/i18n/messages";
import { settingsScopeEnvironmentLabels } from "./settingsScopeAxis";
import { Spinner } from "~/components/ui/spinner";
import {
  ArchiveIcon,
  ArchiveX,
  BotIcon,
  CheckCheckIcon,
  SearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { type EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useSettingsScope } from "./SettingsScopeContext";
import { useThreadActions } from "../../hooks/useThreadActions";
import { readLocalApi } from "../../localApi";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { PageEmptyState, PageEmptyTile, PageEmptyTiles } from "../PageEmptyState";
import { ProjectFavicon } from "../ProjectFavicon";
import {
  archivedThreadGroupMatchesScope,
  archivedThreadMatchesScope,
  resolveArchivedThreadScopeFilter,
  shouldDeferArchivedEmptyState,
} from "../../archivedProjectFilter";
import { archivedThreadMatchesSearch } from "./SettingsPanels.logic";
import { buildArchivedThreadGroups } from "../../archivedThreadGrouping";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { projectAccentTintStyle } from "../../projectAccentTint";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { serverEnvironment } from "../../state/server";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useAccentTintSettings, useClientSettings } from "../../hooks/useSettings";
import { useAllEnvironmentShellsBootstrapped, useProjects } from "../../state/entities";
import { useAtomValue } from "@effect/atom-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { observeIntersection } from "~/lib/observeIntersection";
import { useEnvironments, usePrimaryEnvironment } from "../../state/environments";
import { useProjectAccentColors } from "../../hooks/useProjectAccentColors";

import { msg, T, useGT, useMessages, Var } from "gt-react";
import { textDirection } from "~/textDirection";

function ArchivedThreadModelIcon({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(thread.environmentId));
  const providerInstance = deriveProviderInstanceEntries(serverConfig?.providers ?? []).find(
    (entry) => entry.instanceId === thread.modelSelection.instanceId,
  );
  const label = providerInstance
    ? `${providerInstance.displayName}, ${thread.modelSelection.model}`
    : `Model ${thread.modelSelection.model}`;

  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          tabIndex={0}
          aria-label={label}
          className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={label}
    >
      {providerInstance ? (
        <ProviderInstanceIcon
          driverKind={providerInstance.driverKind}
          displayName={providerInstance.displayName}
          accentColor={providerInstance.accentColor}
          iconClassName="size-3.5"
        />
      ) : (
        <BotIcon className="size-3.5" aria-hidden />
      )}
    </SharedTooltipTrigger>
  );
}

const ARCHIVE_ACTIONS = [
  {
    action: "unarchive",
    label: msg("Unarchive"),
    threadLabel: ({ title }: { title: string }) => msg`Unarchive ${{ title }}`,
    failureTitle: msg("Failed to unarchive thread"),
    Icon: ArchiveX,
  },
  {
    action: "delete",
    label: msg({ context: "verb, deletes a thread" })`Delete`,
    threadLabel: ({ title }: { title: string }) => msg`Delete ${{ title }}`,
    failureTitle: msg("Failed to delete thread"),
    Icon: Trash2Icon,
  },
] as const;
type ArchiveAction = (typeof ARCHIVE_ACTIONS)[number]["action"];

const ARCHIVED_ROW_CHUNK_SIZE = 50;
const ESTIMATED_ARCHIVED_ROW_PX = 67;

// Thousands of archived threads would mount at once, so each chunk of rows mounts only near the
// visible part of the settings scroller and otherwise keeps its last measured height.
function ArchivedThreadChunk(props: {
  readonly rowCount: number;
  readonly initiallyMounted: boolean;
  readonly renderRows: () => ReactNode;
}) {
  const { rowCount } = props;
  const [view, setView] = useState({
    near: props.initiallyMounted,
    rowHeight: ESTIMATED_ARCHIVED_ROW_PX,
  });
  return (
    <div
      ref={(node) => {
        if (!node) return;
        return observeIntersection(
          node,
          (entry) =>
            setView({
              near: entry.isIntersecting,
              rowHeight: entry.boundingClientRect.height / rowCount,
            }),
          { root: node.closest("[data-settings-page-scroll]"), rootMargin: "1200px 0px" },
        );
      }}
      className="*:not-first:border-t *:not-first:border-border/50"
      style={view.near ? undefined : { height: view.rowHeight * rowCount }}
    >
      {view.near ? props.renderRows() : null}
    </div>
  );
}

export function ArchivedThreadsPanel() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const { scope } = useSettingsScope();
  const { environments, isReady: environmentsReady } = useEnvironments();
  const environmentShellsBootstrapped = useAllEnvironmentShellsBootstrapped();
  const primaryEnvironment = usePrimaryEnvironment();
  const projects = useProjects();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const projectAccentColors = useProjectAccentColors();
  const accentTint = useAccentTintSettings();
  const { unarchiveThread, confirmAndDeleteThread } = useThreadActions();
  const [searchQuery, setSearchQuery] = useState("");
  const [collapsedProjectKeys, setCollapsedProjectKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const searchInputRef = useRef<HTMLInputElement>(null);
  const scopeFilter = resolveArchivedThreadScopeFilter(scope);
  const selectedProjectLabel = scopeFilter?.label ?? "selected project";
  // A scope pinned to one environment only asks that environment, so another
  // machine's outage or slow load cannot mark this view failed or pending.
  const scopedEnvironmentId = scopeFilter?.environmentId ?? null;
  const environmentIds =
    scopedEnvironmentId === null
      ? environments.map((environment) => environment.environmentId)
      : [scopedEnvironmentId];
  const environmentLabelById = new Map(
    environments.map((environment) => {
      const { primary, secondary } = settingsScopeEnvironmentLabels(environment, environments);
      return [
        environment.environmentId,
        secondary ? `${primary} (${secondary})` : primary,
      ] as const;
    }),
  );
  const pendingActionsRef = useRef(new Set<string>());
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const {
    snapshots: archivedSnapshots,
    error: archiveError,
    isLoading: isLoadingArchive,
    refresh: refreshArchivedThreads,
  } = useArchivedThreadSnapshots(environmentIds);

  const primaryEnvironmentId = primaryEnvironment?.environmentId ?? null;
  const archivedGroups = buildArchivedThreadGroups({
    groupingSettings,
    primaryEnvironmentId,
    projects,
    resolveEnvironmentLabel: (environmentId) =>
      environmentLabelById.get(environmentId) ??
      (environmentId === primaryEnvironmentId ? "Local" : "Remote"),
    snapshots: archivedSnapshots,
  });
  const filteredArchivedGroups = archivedGroups.flatMap((group) => {
    if (!archivedThreadGroupMatchesScope(group, scopeFilter)) {
      return [];
    }
    const matchingThreads = group.threads.filter(
      ({ environmentLabel, project, thread }) =>
        archivedThreadMatchesScope({ project, thread }, scopeFilter) &&
        archivedThreadMatchesSearch(
          {
            environmentLabel,
            modelName: thread.modelSelection.model,
            projectName: `${group.displayName} ${project.title}`,
            projectCwd: project.workspaceRoot,
            threadTitle: thread.title,
          },
          searchQuery,
        ),
    );
    return matchingThreads.length > 0 ? [{ ...group, threads: matchingThreads }] : [];
  });
  const matchingThreadCount = filteredArchivedGroups.reduce(
    (count, group) => count + group.threads.length,
    0,
  );
  const hasSearchQuery = searchQuery.trim().length > 0;
  const hasProjectFilter = scopeFilter !== null;
  const hasActiveFilter = hasSearchQuery || hasProjectFilter;
  const archiveSourcesReady = environmentsReady && environmentShellsBootstrapped;
  const isLoadingArchiveSources = !archiveSourcesReady || isLoadingArchive;
  const shouldDeferEmptyState = shouldDeferArchivedEmptyState({
    hasMatchingGroups: filteredArchivedGroups.length > 0,
    isLoading: isLoadingArchiveSources,
    hasError: archiveError !== null,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window Mod+F focuses the search
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const isMod = event.metaKey || event.ctrlKey;
      if (event.defaultPrevented || !isMod || event.altKey || event.key.toLowerCase() !== "f") {
        return;
      }

      const target = event.target;
      if (
        target !== searchInputRef.current &&
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }

      event.preventDefault();
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  type ArchivedThread = EnvironmentThreadShell;

  const reportFailure = (result: AtomCommandResult<unknown, unknown> | null, title: string) => {
    if (result?._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, resolveMessage) ?? error.message)
            : gt`An error occurred.`,
      }),
    );
  };

  const handleThreadAction = async (action: ArchiveAction, thread: ArchivedThread) => {
    const target = scopeThreadRef(thread.environmentId, thread.id);
    const key = scopedThreadKey(target);
    // Context menus can outlive their render, so checks and cleanup use the live set.
    const pending = pendingActionsRef.current;
    if (pending.has(key)) return;
    pending.add(key);
    setPendingKeys(new Set(pending));
    const result = await settlePromise(async () => {
      const result = await (action === "unarchive"
        ? unarchiveThread(target)
        : confirmAndDeleteThread(target, thread.title));
      if (result._tag === "Success") refreshArchivedThreads();
      return result;
    }).finally(() => {
      pending.delete(key);
      setPendingKeys(new Set(pending));
    });
    reportFailure(
      result._tag === "Failure" ? result : result.value,
      m(ARCHIVE_ACTIONS.find((entry) => entry.action === action)!.failureTitle),
    );
  };

  const handleContextMenu = async (
    thread: ArchivedThread,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => {
    const pending = pendingActionsRef.current;
    if (pending.has(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)))) return;
    const result = await settlePromise(async () => {
      const clicked = await readLocalApi()?.contextMenu.show(
        ARCHIVE_ACTIONS.map(({ action, label }) => ({
          id: action,
          label: m(label),
          destructive: action === "delete",
        })),
        position,
        source,
      );
      if (clicked === "unarchive" || clicked === "delete")
        await handleThreadAction(clicked, thread);
    });
    reportFailure(result, gt`Archived thread action failed`);
  };

  const renderRow = (
    { environmentLabel, thread }: { environmentLabel: string; thread: ArchivedThread },
    accentStyle: ReturnType<typeof projectAccentTintStyle> | undefined,
  ) => {
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    return (
      <SettingsRow
        key={`${thread.environmentId}:${thread.id}`}
        className="rounded-none"
        style={accentStyle}
        onContextMenu={(event) => {
          event.preventDefault();
          void handleContextMenu(
            thread,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        title={
          <span className="inline-flex min-w-0 items-center gap-2">
            <ArchivedThreadModelIcon thread={thread} />
            <span className="truncate" dir={textDirection(thread.title)}>
              {thread.title}
            </span>
          </span>
        }
        description={
          <>
            {environmentLabel}
            {" \u00b7 "}
            {thread.modelSelection.model}
            {" \u00b7 "}
            <T>
              Archived{" "}
              <Var>
                <RelativeTime timestamp={thread.archivedAt ?? thread.createdAt} />
              </Var>
              {" \u00b7 Created "}
              <Var>
                <RelativeTime timestamp={thread.createdAt} />
              </Var>
            </T>
          </>
        }
        control={
          <div className="flex shrink-0 items-center gap-2">
            {ARCHIVE_ACTIONS.map(({ action, label, threadLabel, Icon }) => (
              <SharedTooltipTrigger
                key={action}
                render={
                  <Button
                    type="button"
                    variant={action === "delete" ? "destructive-outline" : "outline"}
                    size="icon-sm"
                    aria-label={m(threadLabel({ title: thread.title }))}
                    disabled={pendingKeys.has(threadKey)}
                    onClick={() => void handleThreadAction(action, thread)}
                  />
                }
                label={m(label)}
              >
                <Icon className="size-3.5" />
              </SharedTooltipTrigger>
            ))}
          </div>
        }
      />
    );
  };
  const groupFirstRows: number[] = [];
  let rowsBefore = 0;
  for (const group of filteredArchivedGroups) {
    groupFirstRows.push(rowsBefore);
    rowsBefore += group.threads.length;
  }

  const empty = archivedGroups.length === 0 && !isLoadingArchiveSources && !archiveError;
  return (
    <SettingsPageContainer className={empty ? "min-h-full" : ""}>
      <div className="space-y-1.5">
        <div className="relative">
          <SearchIcon
            className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <input
            ref={searchInputRef}
            type="search"
            dir={textDirection(searchQuery) ?? "auto"}
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && searchQuery.length > 0) {
                event.preventDefault();
                event.stopPropagation();
                setSearchQuery("");
              }
            }}
            placeholder="Search archived threads"
            aria-label="Search archived threads"
            aria-describedby="archived-thread-search-status"
            className="h-9 w-full rounded-lg border border-input bg-background pr-9 pl-9 text-sm text-foreground shadow-xs/5 outline-none placeholder:text-muted-foreground/72 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring/24 [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none"
          />
          {searchQuery.length > 0 ? (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              className="absolute top-1/2 right-2 size-6 -translate-y-1/2"
              onClick={() => {
                setSearchQuery("");
                searchInputRef.current?.focus({ preventScroll: true });
              }}
              aria-label="Clear archived thread search"
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>
        <p
          id="archived-thread-search-status"
          className="min-h-4 px-1 text-2xs text-muted-foreground"
          aria-live={isLoadingArchiveSources || archiveError !== null ? "off" : "polite"}
        >
          {isLoadingArchiveSources
            ? `Loading archived threads${hasProjectFilter ? ` in ${selectedProjectLabel}` : ""}…`
            : archiveError !== null && filteredArchivedGroups.length === 0
              ? `Archived thread results${hasProjectFilter ? ` in ${selectedProjectLabel}` : ""} may be incomplete`
              : hasActiveFilter
                ? `${matchingThreadCount} ${matchingThreadCount === 1 ? "thread" : "threads"}${
                    hasSearchQuery ? " found" : ""
                  }${hasProjectFilter ? ` in ${selectedProjectLabel}` : ""}`
                : "Press Command+F or Ctrl+F to focus search."}
        </p>
      </div>

      {archiveError && archivedGroups.length > 0 ? (
        <SettingsSection title="Archive availability" role="status">
          <SettingsRow
            title="Some archived threads could not be loaded"
            description="One or more environments are unavailable. The results below may be incomplete."
          />
        </SettingsSection>
      ) : null}

      {empty ? (
        <SettingsSection
          id={searchableSetting("archive").id}
          title={searchableSetting("archive").title}
          hideTitle
          variant="plain"
          className="flex flex-1 flex-col justify-center pt-20"
        >
          <PageEmptyState
            icon={<ArchiveIcon />}
            title={gt`No archived threads`}
            description={gt`Threads you archive stay here and can be restored at any time.`}
          >
            <PageEmptyTiles>
              <PageEmptyTile
                icon={<ArchiveIcon />}
                title={gt`Archive a thread`}
                description={gt`From its menu in the sidebar.`}
              />
              <PageEmptyTile
                icon={<CheckCheckIcon />}
                title={gt`Settled threads`}
                description={gt`Cleared from Settled.`}
              />
            </PageEmptyTiles>
          </PageEmptyState>
        </SettingsSection>
      ) : archivedGroups.length === 0 ? (
        <SettingsSection
          id={isLoadingArchiveSources ? undefined : searchableSetting("archive").id}
          title={searchableSetting("archive").title}
          role={archiveError ? "alert" : "status"}
        >
          <SettingsRow
            title={
              <span className="inline-flex items-center gap-2">
                {isLoadingArchiveSources ? (
                  <Spinner size="sm" tone="muted" />
                ) : (
                  <ArchiveIcon className="size-3.5 text-muted-foreground" />
                )}
                {isLoadingArchiveSources
                  ? gt`Loading archived threads`
                  : gt`Could not load archived threads`}
              </span>
            }
            description={
              isLoadingArchiveSources ? gt`Checking connected environments.` : archiveError
            }
          />
        </SettingsSection>
      ) : shouldDeferEmptyState ? (
        <SettingsSection
          title="Archived threads"
          role={archiveError === null ? "status" : undefined}
        >
          <SettingsRow
            title={
              <span className="inline-flex items-center gap-2">
                {isLoadingArchiveSources ? (
                  <Spinner size="sm" tone="muted" />
                ) : (
                  <ArchiveIcon className="size-3.5 text-muted-foreground" />
                )}
                {isLoadingArchiveSources
                  ? `Loading archived threads${hasProjectFilter ? ` in ${selectedProjectLabel}` : ""}`
                  : `Archived threads${hasProjectFilter ? ` in ${selectedProjectLabel}` : ""} may be unavailable`}
              </span>
            }
            description={
              isLoadingArchiveSources
                ? "Checking connected environments."
                : "One or more environments could not be loaded, so this result may be incomplete."
            }
          />
        </SettingsSection>
      ) : filteredArchivedGroups.length === 0 ? (
        <SettingsSection title="Archived threads">
          <SettingsRow
            title={
              hasProjectFilter
                ? `No archived threads in ${selectedProjectLabel}`
                : "No matching archived threads"
            }
            description={
              hasProjectFilter && !hasSearchQuery
                ? "Widen the scope above or choose another project or environment."
                : "Try a different thread title, project, or workspace path."
            }
          />
        </SettingsSection>
      ) : (
        filteredArchivedGroups.map((group, index) => {
          const isCollapsed = !hasActiveFilter && collapsedProjectKeys.has(group.key);
          const accentStyle = accentTint.enabled
            ? projectAccentTintStyle(
                projectAccentColors.resolve(group.projects),
                accentTint.intensityPercent,
              )
            : undefined;
          const firstRow = groupFirstRows[index] ?? 0;
          return (
            <SettingsSection
              key={group.key}
              id={index === 0 ? searchableSetting("archive").id : undefined}
              title={group.displayName}
              collapsed={isCollapsed}
              onToggleCollapsed={
                hasActiveFilter
                  ? undefined
                  : () => {
                      setCollapsedProjectKeys((current) => {
                        const next = new Set(current);
                        if (next.has(group.key)) {
                          next.delete(group.key);
                        } else {
                          next.add(group.key);
                        }
                        return next;
                      });
                    }
              }
              icon={<ProjectFavicon project={group.representativeProject} />}
            >
              {Array.from(
                { length: Math.ceil(group.threads.length / ARCHIVED_ROW_CHUNK_SIZE) },
                (_, chunkIndex) => {
                  const start = chunkIndex * ARCHIVED_ROW_CHUNK_SIZE;
                  const rows = group.threads.slice(start, start + ARCHIVED_ROW_CHUNK_SIZE);
                  return (
                    <ArchivedThreadChunk
                      key={chunkIndex}
                      rowCount={rows.length}
                      initiallyMounted={firstRow + start < ARCHIVED_ROW_CHUNK_SIZE}
                      renderRows={() => rows.map((row) => renderRow(row, accentStyle))}
                    />
                  );
                },
              )}
            </SettingsSection>
          );
        })
      )}
    </SettingsPageContainer>
  );
}

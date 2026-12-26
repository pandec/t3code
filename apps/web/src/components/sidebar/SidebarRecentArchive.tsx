import * as Schema from "effect/Schema";
import { resolveOlderSettledScopes } from "@t3tools/client-runtime/state/thread-list";
import { type EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  AccentTintIntensityPercent,
  SidebarProjectAccentColor,
} from "@t3tools/contracts/settings";
import { selectRecentArchivedThreads } from "@t3tools/client-runtime/state/threads";

import { clampArchivedSectionVisibleCount } from "@t3tools/contracts/settings";
import { ArchiveIcon, ChevronDownIcon, Undo2Icon } from "lucide-react";
import { memo } from "react";

import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { cn } from "~/lib/utils";
import { readLocalApi } from "../../localApi";
import { useThreadActions } from "../../hooks/useThreadActions";
import { useClientSettings } from "../../hooks/useSettings";
import { projectAccentTintStyle } from "../../projectAccentTint";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useEnvironmentScope } from "../../state/session";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { formatCompactRelativeTimeLabel } from "../../timestampFormat";
import {
  archivedSnapshotAtom,
  useRecentArchivedThreadSnapshots,
} from "../../lib/archivedThreadsState";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { threadShellKey } from "./forkSidebarThreads";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const ARCHIVED_SHELF_EXPANDED_KEY = "t3code:sidebar-v2:archived-expanded";

// Fork: a row of the recent-archive shelf; opening it shows the archived thread.
const SidebarV2ArchivedRow = memo(function SidebarV2ArchivedRow(props: {
  readonly thread: EnvironmentThreadShell;
  readonly project: ProjectFaviconProject | null;
  readonly projectTitle: string | null;
  readonly projectAccentColor: SidebarProjectAccentColor | null;
  readonly accentTintIntensityPercent: AccentTintIntensityPercent;
  readonly isActive: boolean;
  readonly onOpen: (threadRef: ScopedThreadRef) => void;
  readonly onUnarchive: (threadRef: ScopedThreadRef) => void;
  readonly onContextMenu: (
    thread: EnvironmentThreadShell,
    position: { x: number; y: number },
  ) => void;
}) {
  const threadRef = scopeThreadRef(props.thread.environmentId, props.thread.id);
  const canOperateThread = useEnvironmentScope(
    props.thread.environmentId,
    AuthOrchestrationOperateScope,
  );
  return (
    <li
      className="group/v2-archived-row relative list-none"
      onContextMenu={(event) => {
        event.preventDefault();
        props.onContextMenu(props.thread, { x: event.clientX, y: event.clientY });
      }}
    >
      <button
        type="button"
        aria-current={props.isActive ? "page" : undefined}
        className={cn(
          "flex h-10 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-left text-sidebar-muted-foreground/65 outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isActive && "bg-sidebar-row-hover text-sidebar-foreground",
        )}
        style={projectAccentTintStyle(props.projectAccentColor, props.accentTintIntensityPercent)}
        onClick={() => props.onOpen(threadRef)}
      >
        {props.project ? (
          <ProjectFavicon project={props.project} className="size-3.5 shrink-0 opacity-60" />
        ) : null}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-medium">{props.thread.title}</span>
          {props.projectTitle ? (
            <span className="block truncate text-3xs text-muted-foreground/50">
              {props.projectTitle}
            </span>
          ) : null}
        </span>
        <span
          className={cn(
            "text-3xs tabular-nums text-muted-foreground/45",
            canOperateThread &&
              "group-hover/v2-archived-row:hidden group-focus-within/v2-archived-row:hidden",
          )}
        >
          {formatCompactRelativeTimeLabel(
            props.thread.archivedAt ?? props.thread.updatedAt ?? props.thread.createdAt,
          )}
        </span>
      </button>
      {canOperateThread ? (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={`Unarchive ${props.thread.title}`}
              className="pointer-events-none absolute right-1.5 top-1.5 inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 hover:text-foreground focus-visible:opacity-100 group-hover/v2-archived-row:pointer-events-auto group-hover/v2-archived-row:opacity-100 group-focus-within/v2-archived-row:pointer-events-auto group-focus-within/v2-archived-row:opacity-100"
              onClick={() => props.onUnarchive(threadRef)}
            >
              <Undo2Icon className="size-3.5" />
            </button>
          }
          label="Unarchive"
        />
      ) : null}
    </li>
  );
});

// Fork: the recent-archive shelf, folded by default and remembered per device
// like the snoozed shelf; the open thread keeps its row either way. A hook so
// the route key it reads stays frozen for the rest of Sidebar.
export function useSidebarRecentArchive(input: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly routeThreadKey: string | null;
}) {
  const { environmentIds, scopedProjectKeys, routeThreadKey } = input;
  const projectIdsByEnvironment =
    scopedProjectKeys === null
      ? undefined
      : new Map([
          // An environment without an entry would list every project.
          ...environmentIds.map((id) => [id, [] as readonly ProjectId[]] as const),
          ...resolveOlderSettledScopes({ environmentIds, scopedProjectKeys }).map(
            (scope) => [scope.environmentId, scope.projectIds ?? []] as const,
          ),
        ]);
  const visibleCount = useClientSettings((s) =>
    clampArchivedSectionVisibleCount(s.archivedSectionVisibleCount),
  );
  const [expanded, setExpanded] = useLocalStorage(
    ARCHIVED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const { snapshots } = useRecentArchivedThreadSnapshots(
    environmentIds,
    visibleCount,
    projectIdsByEnvironment,
  );
  const recent = selectRecentArchivedThreads(snapshots, visibleCount, routeThreadKey);
  return {
    totalCount: recent.totalCount,
    expanded,
    toggleExpanded: () => setExpanded((value) => !value),
    visibleThreads: expanded
      ? recent.threads
      : recent.threads.filter((thread) => threadShellKey(thread) === routeThreadKey),
  };
}

type ThreadActions = ReturnType<typeof useThreadActions>;

/** Fork: the recently archived threads at the end of the list. */
export function SidebarRecentArchiveShelf(props: {
  readonly archive: ReturnType<typeof useSidebarRecentArchive>;
  readonly projectByKey: ReadonlyMap<string, ProjectFaviconProject>;
  readonly projectDisplayNameByKey: ReadonlyMap<string, string>;
  readonly projectAccentColorByKey: ReadonlyMap<string, SidebarProjectAccentColor>;
  readonly accentTintIntensityPercent: AccentTintIntensityPercent;
  readonly routeThreadKey: string | null;
  readonly onOpen: (threadRef: ScopedThreadRef) => void;
  readonly onOpenAll: () => void;
  readonly unarchiveThread: ThreadActions["unarchiveThread"];
  readonly confirmAndDeleteThread: ThreadActions["confirmAndDeleteThread"];
}) {
  const { archive, unarchiveThread, confirmAndDeleteThread } = props;
  const attemptUnarchive = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unarchiveThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to unarchive thread",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    })();
  };
  const handleArchivedThreadContextMenu = (
    thread: EnvironmentThreadShell,
    position: { x: number; y: number },
  ) => {
    void (async () => {
      const api = readLocalApi();
      if (!api) return;
      const threadRef = scopeThreadRef(thread.environmentId, thread.id);
      const clicked = await api.contextMenu.show(
        [
          { id: "unarchive", label: "Unarchive" },
          { id: "delete", label: "Delete", destructive: true, icon: "trash" },
        ],
        position,
      );
      if (clicked === "unarchive") {
        attemptUnarchive(threadRef);
        return;
      }
      if (clicked !== "delete") return;
      // The recent shelf omits older worktree occupants. Keep the full archive available
      // through the deletion prompt and the final occupancy check.
      const snapshot = thread.worktreePath ? archivedSnapshotAtom(thread.environmentId) : null;
      const release = snapshot ? appAtomRegistry.mount(snapshot) : undefined;
      if (snapshot) {
        await executeAtomQuery(appAtomRegistry, snapshot, { refresh: true, reportFailure: false });
      }
      const result = await confirmAndDeleteThread(threadRef, thread.title).finally(release);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to delete thread",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    })();
  };
  return (
    <>
      <li data-thread-selection-safe className="list-none">
        <button
          type="button"
          onClick={archive.toggleExpanded}
          aria-expanded={archive.expanded}
          data-testid="sidebar-v2-archived-shelf-toggle"
          className="mb-1 mt-3 flex w-full cursor-pointer items-center gap-2 px-2.5 text-left"
        >
          <span className="text-xs font-medium text-muted-foreground/50">
            {archive.expanded ? "Archived" : `Archived (${archive.totalCount})`}
          </span>
          <span className="h-px flex-1 bg-sidebar-border/60" />
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3 text-muted-foreground/50 transition-transform",
              archive.expanded && "rotate-180",
            )}
          />
        </button>
      </li>
      {archive.visibleThreads.map((thread) => (
        <SidebarV2ArchivedRow
          key={`archived:${thread.environmentId}:${thread.id}`}
          thread={thread}
          project={props.projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null}
          projectTitle={
            props.projectDisplayNameByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null
          }
          projectAccentColor={
            props.projectAccentColorByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null
          }
          accentTintIntensityPercent={props.accentTintIntensityPercent}
          isActive={
            props.routeThreadKey ===
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
          }
          onOpen={props.onOpen}
          onUnarchive={attemptUnarchive}
          onContextMenu={handleArchivedThreadContextMenu}
        />
      ))}
      {archive.expanded ? (
        <li className="list-none">
          <button
            type="button"
            onClick={props.onOpenAll}
            className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-xs text-sidebar-muted-foreground/55 hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
          >
            <ArchiveIcon aria-hidden className="size-3.5 shrink-0" />
            View all archived threads
          </button>
        </li>
      ) : null}
    </>
  );
}

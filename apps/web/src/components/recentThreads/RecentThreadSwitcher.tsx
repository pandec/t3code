import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadSearchRecency } from "@t3tools/client-runtime/state/thread-search";
import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { movedThreadCopyKeys } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { threadRecentUse } from "@t3tools/shared/paletteSearch";
import { useRouter, type AnyRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { use, useId, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { hasOpenArchiveUndoBlockingLayer } from "../../archiveUndo";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { threadVisitHistory, threadVisitKey } from "../../threadLastVisited";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import {
  readOffShellVisits,
  rememberDraftThreadRef,
  resolveDraftVisit,
  trackVisitedThreadShell,
} from "../../threadVisitTargets";
import {
  openDraftInActivePane,
  openThreadInActivePane,
  readActivePaneThreadTarget,
} from "../thread-split/threadOpenTarget";
import { useThreadSplitStore } from "../thread-split/threadSplitStore";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { resolveShortcutCommand } from "../../keybindings";
import { isEditableFocused } from "../../lib/editableFocus";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { registerCommands } from "../../shortcuts/dispatcher";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentIdentities, useEnvironmentMachines } from "../../state/environments";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams, resolveThreadRouteTarget } from "../../threadRoutes";
import { textDirection } from "~/textDirection";
import { useUiStateStore } from "../../uiStateStore";
import { useProjectLookups } from "../CommandPaletteLookups";
import { ProjectFavicon } from "../ProjectFavicon";
import { sidebarProviderEntriesAtom } from "../Sidebar";
import { resolveThreadLastVisitedAt, threadShortcutContext } from "../Sidebar.logic";
import {
  RelativeTimeLabel,
  resolveSidebarThreadStatus,
  SidebarProviderStack,
  ThreadTopStatusLabel,
  type SidebarProviderEntry,
} from "../sidebar/SidebarThreadRow";
import { CommandFooter, CommandListHeading, CommandOverlayPopup } from "../ui/command";
import { Kbd, KbdGroup } from "../ui/kbd";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import {
  openSwitcher,
  switcherKeyEvent,
  tapTarget,
  updateSwitcher,
  type SwitcherEvent,
  type SwitcherOpen,
  type SwitcherResult,
} from "./recentThreadSwitcher.logic";
import { recentThreadList } from "./recentThreadVisits.logic";
import { readThreadVisits, setRecentThreadSwitcherOpen } from "./recentThreadVisitsStore";

const SHOW_DELAY_MS = 200;
const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();

interface SwitcherView {
  readonly open: SwitcherOpen;
  readonly offShell: ReadonlyMap<string, EnvironmentThreadShell>;
  // Read once, when the switcher opens.
  readonly now: string;
}

type Dispatch = (event: SwitcherEvent) => void;

const threadKeyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

const draftIdOf = (key: string) => (key.startsWith(":") ? DraftId.make(key.slice(1)) : null);
const releaseKey = (event: KeyboardEvent) => event.code || event.key.toLowerCase();
// Window listeners added after the dispatcher's, such as the chat's while the terminal is
// focused, act on handled keys too.
function takeEvent(event: KeyboardEvent) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

function createRecentThreadSwitcher(router: AnyRouter, registry: AtomRegistry.AtomRegistry) {
  let view: SwitcherView | null = null;
  let showTimer: ReturnType<typeof setTimeout> | null = null;
  let releaseKeys: (() => void) | null = null;
  let stop: (() => void) | null = null;
  const listeners = new Set<() => void>();

  let routeTarget = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const focusedTarget = () => readActivePaneThreadTarget(routeTarget);
  const shortcutContext = () => {
    const target = focusedTarget();
    return threadShortcutContext(target?.kind === "server" ? target.threadRef : null);
  };
  // Ghostty forwards key releases to Kitty sessions, even after Ctrl committed a switch.
  const pendingReleases = new Set<string>();
  const takePress = (event: KeyboardEvent) => {
    pendingReleases.add(releaseKey(event));
    takeEvent(event);
  };

  const openableThreadKeys = () => {
    const active = registry
      .get(environmentThreadShells.visibleThreadShellsAtom)
      .filter((t) => t.archivedAt === null && isListedThreadLineage(t.lineage));
    const moved = movedThreadCopyKeys(active);
    const keys = new Set(
      active
        .filter((t) => !moved.has(threadKey(scopeThreadRef(t.environmentId, t.id))))
        .map(threadKeyOf),
    );
    for (const key of readOffShellVisits().keys()) keys.add(key);
    return keys;
  };

  const navigateTo = (key: string) => {
    const draftId = draftIdOf(key);
    const threadRef = parseScopedThreadKey(key);
    const target =
      draftId !== null
        ? resolveDraftVisit({ kind: "draft", draftId })
        : threadRef && { kind: "server" as const, threadRef };
    if (!target) return;
    if (target.kind === "server" && !openableThreadKeys().has(scopedThreadKey(target.threadRef))) {
      return;
    }
    useThreadSelectionStore.getState().clearSelection();
    const completion =
      target.kind === "draft"
        ? openDraftInActivePane(() =>
            router.navigate({ to: "/draft/$draftId", params: { draftId: target.draftId } }),
          )
        : openThreadInActivePane({
            targetRef: target.threadRef,
            routeThreadRef: routeTarget?.kind === "server" ? routeTarget.threadRef : null,
            navigateToPrimary: () =>
              router.navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(target.threadRef),
              }),
          }).completion;
    completion?.catch(() =>
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not open the previous thread",
          description: "Navigation to the thread failed.",
        }),
      ),
    );
  };

  const apply = (result: SwitcherResult, now = view?.now ?? "") => {
    view =
      result.state === null
        ? null
        : {
            open: result.state,
            now,
            offShell: view?.offShell ?? readOffShellVisits(),
          };
    setRecentThreadSwitcherOpen(view !== null);
    for (const listener of listeners) listener();
    if (view === null) {
      clearTimeout(showTimer ?? undefined);
      showTimer = null;
      releaseKeys?.();
      releaseKeys = null;
    }
    // A thread archived or deleted while the list was open is not opened.
    if (result.switchTo !== null) navigateTo(result.switchTo);
  };

  const dispatch: Dispatch = (event) => {
    if (view !== null) apply(updateSwitcher(view.open, event));
  };

  const readList = (backwards: boolean) => {
    const visits = readThreadVisits(resolveDraftVisit);
    const openable = openableThreadKeys();
    for (const key of visits) {
      if (draftIdOf(key) !== null) openable.add(key);
    }
    const { keys, ownCount } = recentThreadList(visits, openable, () =>
      registry.get(environmentThreadShells.liveNavigationThreadShellsAtom).map((thread) => ({
        key: threadKeyOf(thread),
        // Not `threadSearchSubject`: its cache holds one subject per shell, the palette's.
        recentUse: threadRecentUse(threadSearchRecency(thread)),
      })),
    );
    const focus = focusedTarget();
    const covered = focus === null || threadVisitKey(focus) !== keys[0];
    return { keys, options: { backwards, covered, ownCount } };
  };

  const onKeyDown = (event: KeyboardEvent) => {
    takePress(event);
    const command = resolveShortcutCommand(event, registry.get(primaryServerKeybindingsAtom), {
      matchCommand: (candidate) =>
        candidate === "thread.recent.next" ||
        candidate === "thread.lastVisited" ||
        candidate === "thread.recent.previous",
      readContext: () => ({
        ...shortcutContext(),
        editableFocus: isEditableFocused(event.target),
      }),
    });
    const switcherEvent = switcherKeyEvent(event, command);
    if (switcherEvent !== null) dispatch(switcherEvent);
    return true;
  };

  const open = (event: KeyboardEvent, backwards: boolean) => {
    takePress(event);
    if (
      event.repeat ||
      isCommandPaletteOpen() ||
      isModelPickerOpen() ||
      hasOpenArchiveUndoBlockingLayer()
    ) {
      return;
    }
    const list = readList(backwards);
    // Only Ctrl is held for the list; any other binding switches at once.
    if (!event.ctrlKey) {
      const target = tapTarget(list.keys, list.options);
      if (target !== null) navigateTo(target);
      return;
    }
    apply(openSwitcher(list.keys, list.options), new Date().toISOString());
    if (view === null) return;
    // Capture scopes run newest first, so this one beats any a component (the composer's stash)
    // registered since mount.
    releaseKeys = registerCommands({}, { capture: true, onKeyDown });
    showTimer = setTimeout(() => dispatch({ type: "show" }), SHOW_DELAY_MS);
  };

  const onKeyUp = (event: KeyboardEvent) => {
    if (pendingReleases.delete(releaseKey(event))) takeEvent(event);
    if (event.key === "Control") dispatch({ type: "commit" });
  };
  const onBlur = () => dispatch({ type: "cancel" });
  // Once shown, the list's own backdrop takes outside presses.
  const onPointerDown = () => {
    if (view !== null && !view.open.shown) dispatch({ type: "cancel" });
  };
  const start = () => {
    let releaseShell: (() => void) | undefined;
    let trackedKey: string | null = null;
    const recordVisit = () => {
      const target = focusedTarget();
      const key = target ? threadVisitKey(target) : null;
      if (target?.kind === "draft") rememberDraftThreadRef(target.draftId);
      if (key === trackedKey) return;
      trackedKey = key;
      releaseShell?.();
      releaseShell =
        target?.kind === "server" ? trackVisitedThreadShell(target.threadRef) : undefined;
      threadVisitHistory.record(target, resolveDraftVisit);
    };
    routeTarget = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
    recordVisit();
    const forward = (event: KeyboardEvent) => open(event, false);
    const disposers = [
      // Count pending navigation immediately so two quick taps return to the start.
      router.subscribe("onBeforeLoad", ({ toLocation }) => {
        routeTarget = resolveThreadRouteTarget(router.matchRoutes(toLocation).at(-1)?.params ?? {});
        recordVisit();
      }),
      useThreadSplitStore.subscribe(recordVisit),
      useComposerDraftStore.subscribe((state, previous) => {
        if (state.draftThreadsByThreadKey !== previous.draftThreadsByThreadKey) recordVisit();
      }),
      registerCommands(
        {
          "thread.lastVisited": forward,
          "thread.recent.next": forward,
          "thread.recent.previous": (event) => open(event, true),
        },
        {
          capture: true,
          onKeyDown: (event) => {
            // A fresh press owns its release if the previous one was lost on blur.
            if (!event.repeat) pendingReleases.delete(releaseKey(event));
            return false;
          },
          context: shortcutContext,
          keybindings: () => registry.get(primaryServerKeybindingsAtom),
        },
      ),
    ];
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      for (const dispose of disposers) dispose();
      releaseShell?.();
      pendingReleases.clear();
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pointerdown", onPointerDown, true);
      onBlur();
    };
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    if (listeners.size === 1) stop = start();
    return () => {
      listeners.delete(listener);
      if (listeners.size > 0) return;
      stop?.();
      stop = null;
    };
  };

  return { subscribe, getSnapshot: () => view, dispatch };
}

/** With a Ctrl shortcut, a tap switches threads and a hold shows the list. */
export function RecentThreadSwitcher() {
  const router = useRouter();
  const registry = use(RegistryContext);
  const [liveRegion, setLiveRegion] = useState<HTMLElement | null>(null);
  const [switcher] = useState(() => createRecentThreadSwitcher(router, registry));
  const view = useSyncExternalStore(switcher.subscribe, switcher.getSnapshot, switcher.getSnapshot);

  return (
    <>
      {/* Focus stays where it was, so the highlighted row is read out here. Mounted while closed:
          screen readers often skip a live region that arrives already holding text. */}
      <div ref={setLiveRegion} aria-live="polite" aria-atomic="true" className="sr-only" />
      {view?.open.shown ? (
        <RecentThreadList view={view} liveRegion={liveRegion} dispatch={switcher.dispatch} />
      ) : null}
    </>
  );
}

const scrollIntoView = (node: HTMLElement | null) => node?.scrollIntoView({ block: "nearest" });

function RecentThreadList(props: {
  readonly view: SwitcherView;
  readonly liveRegion: HTMLElement | null;
  readonly dispatch: Dispatch;
}) {
  const { open } = props.view;
  const headingId = useId();
  const projectLookups = useProjectLookups();
  const providerEntriesByEnvironment = useAtomValue(sidebarProviderEntriesAtom);
  const environmentMachineById = useEnvironmentMachines();
  const environmentLabelById = new Map(
    useEnvironmentIdentities().map((environment) => [environment.environmentId, environment.label]),
  );

  return (
    <div
      className="fixed inset-0 z-[130] [-webkit-app-region:no-drag]"
      onPointerDown={(event) => {
        event.preventDefault();
        props.dispatch({ type: "cancel" });
      }}
    >
      {/* Pressing on the list keeps focus where it was. */}
      <CommandOverlayPopup
        onPointerDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <div className="flex min-h-0 flex-col p-2">
          <CommandListHeading id={headingId}>
            <T>Recent threads</T>
          </CommandListHeading>
          <div
            role="listbox"
            aria-labelledby={headingId}
            className="min-h-0 overflow-y-auto overscroll-contain"
          >
            {open.order.map((key, index) => (
              <RecentThreadRow
                key={key}
                threadKey={key}
                index={index}
                view={props.view}
                projectLookups={projectLookups}
                environmentLabelById={environmentLabelById}
                environmentMachineById={environmentMachineById}
                providerEntriesByEnvironment={providerEntriesByEnvironment}
                liveRegion={props.liveRegion}
                dispatch={props.dispatch}
              />
            ))}
          </div>
        </div>
        <CommandFooter>
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
            <KbdGroup>
              <Kbd>{isMacPlatform(navigator.platform) ? "⌃" : "Ctrl"}</Kbd>
              <span>
                <T>Release to open</T>
              </span>
            </KbdGroup>
            <KbdGroup>
              <Kbd>Esc</Kbd>
              <span>
                <T>Cancel</T>
              </span>
            </KbdGroup>
          </div>
        </CommandFooter>
      </CommandOverlayPopup>
    </div>
  );
}

function RecentThreadRow(props: {
  readonly threadKey: string;
  readonly index: number;
  readonly view: SwitcherView;
  readonly projectLookups: ReturnType<typeof useProjectLookups>;
  readonly environmentLabelById: ReadonlyMap<string, string>;
  readonly environmentMachineById: ReadonlyMap<string, EnvironmentMachineKind>;
  readonly providerEntriesByEnvironment: ReadonlyMap<
    string,
    ReadonlyMap<string, SidebarProviderEntry>
  >;
  readonly liveRegion: HTMLElement | null;
  readonly dispatch: Dispatch;
}) {
  const { threadKey, index, view, dispatch } = props;
  const thread =
    useQuietThreadShell(parseScopedThreadKey(threadKey)) ?? view.offShell.get(threadKey);
  const draftId = draftIdOf(threadKey);
  const draft = useComposerDraftStore((state) =>
    draftId === null ? null : state.getDraftSession(draftId),
  );
  const prompt = useComposerDraftStore((state) =>
    draftId === null ? null : state.getComposerDraft(draftId)?.prompt,
  );
  const gt = useGT();
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const item = thread ?? draft;
  if (!item || thread?.archivedAt != null) return null;
  const title = thread?.title ?? (prompt?.trim().split("\n", 1)[0] || gt`New thread`);
  const current = index === 0 && !view.open.covered;
  const selected = index === view.open.highlight;
  const projectKey = `${item.environmentId}:${item.projectId}`;
  const project = props.projectLookups.projectByKey.get(projectKey) ?? null;
  const environmentLabel = props.environmentLabelById.get(item.environmentId) ?? null;
  const status = thread
    ? resolveSidebarThreadStatus(
        thread,
        resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt),
        threadWokeAt(thread, { now: view.now }),
        gt,
      )
    : null;
  const spoken = [
    title,
    project?.title,
    environmentLabel,
    draft ? gt`Draft` : status?.topStatus?.label,
    current ? gt({ context: "the thread you are on now" })`current` : null,
    gt`${{ position: index + 1 }} of ${{ count: view.open.order.length }}`,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <div
      ref={selected ? scrollIntoView : undefined}
      role="option"
      aria-selected={selected}
      aria-label={spoken}
      className="flex cursor-default select-none items-center gap-2.5 rounded-sm px-2 py-1.5 text-sm aria-selected:bg-accent aria-selected:text-accent-foreground"
      onClick={() => dispatch({ type: "choose", index })}
      // On macOS a primary click with Ctrl held, as the list is, is a context menu.
      onContextMenu={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        dispatch({ type: "choose", index });
      }}
    >
      {project ? (
        <ProjectFavicon
          project={project}
          fallbackProjects={props.projectLookups.projectIconFallbacksByKey.get(projectKey) ?? []}
          className="size-4 shrink-0"
        />
      ) : null}
      <span aria-hidden="true" className="flex min-w-0 flex-1 flex-col">
        <span className="flex h-5 min-w-0 items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate font-medium" dir={textDirection(title)}>
            {title}
          </span>
          <span className="flex shrink-0 items-center text-muted-foreground text-xs tabular-nums">
            {!thread ? (
              gt`Draft`
            ) : status?.topStatus ? (
              <ThreadTopStatusLabel
                topStatus={status.topStatus}
                status={status.status}
                thread={thread}
              />
            ) : current ? (
              gt({ context: "the thread you are on now" })`Current`
            ) : (
              <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
            )}
          </span>
        </span>
        <span className="flex h-4 min-w-0 items-center gap-1.5 text-secondary-label text-xs">
          {project ? (
            <span className="max-w-[40%] shrink-0 truncate" dir={textDirection(project.title)}>
              {project.title}
            </span>
          ) : null}
          {environmentLabel !== null ? (
            <>
              {project ? <span className="shrink-0 text-muted-foreground/70">·</span> : null}
              <EnvironmentMachineIcon
                aria-hidden
                kind={props.environmentMachineById.get(item.environmentId) ?? "server"}
                className="size-3.5 shrink-0 text-icon-muted"
              />
              <span className="min-w-0 flex-1 truncate" dir={textDirection(environmentLabel)}>
                {environmentLabel}
              </span>
            </>
          ) : (
            <span className="flex-1" />
          )}
          {thread ? (
            <span className="inline-flex shrink-0 items-center gap-1">
              <SidebarProviderStack
                thread={thread}
                providerEntryByInstanceId={
                  props.providerEntriesByEnvironment.get(thread.environmentId) ??
                  EMPTY_PROVIDER_ENTRIES
                }
              />
            </span>
          ) : null}
        </span>
      </span>
      {selected && props.liveRegion ? createPortal(spoken, props.liveRegion) : null}
    </div>
  );
}

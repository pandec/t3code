import { type EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveListedAncestorThreadRef } from "@t3tools/client-runtime/state/threads";

import { useSplitSecondaryThreadKey } from "../thread-split/SplitPaneMarker";
import { useThreadSplitStore } from "../thread-split/threadSplitStore";
import { resolveSidebarRouteReveal, type SidebarRouteReveal } from "./routeReveal";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";

// Fork: the split's secondary thread reveals like the route. Its state rides the
// layout-owned route reveal, so drawer and Settings remounts keep it; closing the
// split forgets it, so reopening the same thread reveals again.
export type SidebarRevealState = SidebarRouteReveal & { secondary?: SidebarRouteReveal };
function secondaryRouteReveal(reveal: SidebarRevealState, splitOpen: boolean): SidebarRouteReveal {
  if (!splitOpen) reveal.secondary = { observedKey: null, pendingKey: null };
  return (reveal.secondary ??= { observedKey: null, pendingKey: null });
}

/** Fork: the split pane's secondary thread, as the sidebar lists and reveals it. */
export function useSidebarSplitRow(input: {
  readonly routeReveal: SidebarRevealState;
  readonly routeRowThreadKey: string | null;
  readonly threads: readonly EnvironmentThreadShell[];
}) {
  const { routeReveal, routeRowThreadKey, threads } = input;
  const splitSecondaryKey = useSplitSecondaryThreadKey();
  const splitOpen = useThreadSplitStore((state) => state.secondaryRef !== null);
  const splitSecondaryRef = useThreadSplitStore((state) =>
    state.splitMounted ? state.secondaryRef : null,
  );
  const focusedSecondaryRef = useThreadSplitStore((state) =>
    state.splitMounted && state.activePaneId === "secondary" ? state.secondaryRef : null,
  );
  const secondaryRowThreadKey =
    splitSecondaryRef === null
      ? null
      : scopedThreadKey(resolveListedAncestorThreadRef(splitSecondaryRef, threads));
  // A secondary sharing the routed row (a side chat beside its parent) reveals through it.
  const secondaryRevealKey =
    secondaryRowThreadKey === routeRowThreadKey ? null : secondaryRowThreadKey;
  const secondaryReveal = secondaryRouteReveal(routeReveal, splitOpen);
  return {
    splitSecondaryKey,
    splitSecondaryRef,
    focusedSecondaryRef,
    secondaryRowThreadKey,
    secondaryRevealKey,
    secondaryReveal,
  };
}

/** Fork: adds the secondary thread's project to the scope that hides it, as the route does. */
export function widenScopeForSecondaryRow(input: {
  readonly widened: readonly string[] | null;
  readonly persisted: readonly string[];
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly reveal: SidebarRouteReveal;
  readonly rowThreadKey: string | null;
  readonly routeKey: string | null;
  readonly isSearching: boolean;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly threads: readonly EnvironmentThreadShell[];
}): readonly string[] | null {
  const { widened, persisted, scopeGroups, rowThreadKey, threads } = input;
  const { hiddenThread } = resolveSidebarRouteReveal({
    reveal: input.reveal,
    routeKey: input.routeKey,
    routeKeyInPlace: false,
    isSearching: input.isSearching,
    scopedProjectKeys: input.scopedProjectKeys,
    delegatedUnderParent: input.delegatedUnderParent,
    findThread: (key) =>
      key === rowThreadKey
        ? threads.find(
            (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === key,
          )
        : undefined,
  });
  // An empty scope already shows all projects.
  if (hiddenThread === null || widened?.length === 0) return widened;
  const group = scopeGroups.find((candidate) =>
    candidate.memberProjectRefs.some(
      (ref) =>
        ref.environmentId === hiddenThread.environmentId &&
        ref.projectId === hiddenThread.projectId,
    ),
  );
  return group === undefined ? [] : [...(widened ?? persisted), group.projectKey];
}

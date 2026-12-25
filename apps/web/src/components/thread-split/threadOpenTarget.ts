import type { ThreadRouteTarget } from "../../threadRoutes";
/**
 * Active-pane-aware thread opening (fork feature). The sidebar and the
 * command palette both funnel plain thread picks through here so the picked
 * thread lands in the pane the user is working in, instead of always
 * replacing the primary route.
 */
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";

import type { PendingPaneSwap, ThreadPaneId } from "./threadSplitStore";
import {
  activateThreadPane,
  paletteOwnerPane,
  requestThreadPaneFocus,
  useThreadSplitStore,
} from "./threadSplitStore";

export type ThreadOpenPlan =
  | { kind: "navigate-primary" }
  | { kind: "open-secondary" }
  | { kind: "focus-pane"; paneId: ThreadPaneId };

/**
 * 1. No rendered split: primary navigation (covers a parked secondaryRef when narrow).
 * 2. Already routed, or an in-flight swap's destination: focus primary, never navigate.
 * 3. Already the secondary: focus it; navigating would trip the duplicate guard.
 * 4. Otherwise the active pane (or the caller's snapshot of it) receives it.
 */
export function planThreadOpen(input: {
  targetRef: ScopedThreadRef;
  routeThreadRef: ScopedThreadRef | null;
  splitMounted: boolean;
  activePaneId: ThreadPaneId;
  secondaryRef: ScopedThreadRef | null;
  pendingSwap?: PendingPaneSwap | null;
  paneOverride?: ThreadPaneId;
}): ThreadOpenPlan {
  if (!input.splitMounted) {
    return { kind: "navigate-primary" };
  }
  const targetKey = scopedThreadKey(input.targetRef);
  if (input.routeThreadRef !== null && scopedThreadKey(input.routeThreadRef) === targetKey) {
    return { kind: "focus-pane", paneId: "primary" };
  }
  if (input.pendingSwap != null && input.pendingSwap.expectedRouteKey === targetKey) {
    return { kind: "focus-pane", paneId: "primary" };
  }
  if (input.secondaryRef !== null && scopedThreadKey(input.secondaryRef) === targetKey) {
    return { kind: "focus-pane", paneId: "secondary" };
  }
  if ((input.paneOverride ?? input.activePaneId) === "primary") {
    return { kind: "navigate-primary" };
  }
  return { kind: "open-secondary" };
}

export interface ThreadOpenResult {
  /** Which branch executed — callers key follow-up work off this. */
  plan: ThreadOpenPlan;
  /**
   * The primary navigation's promise when the plan navigated, so callers
   * that awaited navigation before (the command palette's error handling)
   * still see rejections. Null for the store-only branches.
   */
  completion: Promise<unknown> | null;
}

/**
 * Execute a thread pick against the live split state. `paneOverride` is for
 * the command palette, which must use the pane snapshotted at open time
 * rather than the live value.
 */
export function openThreadInActivePane(input: {
  targetRef: ScopedThreadRef;
  routeThreadRef: ScopedThreadRef | null;
  paneOverride?: ThreadPaneId;
  navigateToPrimary: () => void | Promise<unknown>;
}): ThreadOpenResult {
  const state = useThreadSplitStore.getState();
  const plan = planThreadOpen({
    targetRef: input.targetRef,
    routeThreadRef: input.routeThreadRef,
    splitMounted: state.splitMounted,
    activePaneId: state.activePaneId,
    secondaryRef: state.secondaryRef,
    pendingSwap: state.pendingSwap,
    ...(input.paneOverride ? { paneOverride: input.paneOverride } : {}),
  });
  switch (plan.kind) {
    case "navigate-primary": {
      const navigation = input.navigateToPrimary();
      return { plan, completion: navigation instanceof Promise ? navigation : null };
    }
    case "open-secondary":
      state.openSecondaryThread(input.targetRef);
      return { plan, completion: null };
    case "focus-pane":
      activateThreadPane(plan.paneId);
      return { plan, completion: null };
  }
}

/**
 * A command palette pick: lands in the pane the palette opened from, and bounces the
 * closing palette's focus restore into a newly opened secondary. Resolves with the
 * primary navigation, so rejections reach the palette's run-command error handling.
 */
export async function openThreadFromPalette(input: {
  targetRef: ScopedThreadRef;
  routeThreadRef: ScopedThreadRef | null;
  navigateToPrimary: () => Promise<unknown>;
}): Promise<void> {
  const { plan, completion } = openThreadInActivePane({
    ...input,
    paneOverride: paletteOwnerPane(),
  });
  if (plan.kind === "open-secondary") requestThreadPaneFocus("secondary");
  if (completion) await completion;
}

/**
 * A draft lives only on the primary route, so a pick from a focused secondary closes the
 * split before navigating: the draft opens where the user is working.
 */
export function openDraftInActivePane(navigateToDraft: () => Promise<unknown>): Promise<unknown> {
  const split = useThreadSplitStore.getState();
  if (split.splitMounted && split.activePaneId === "secondary") split.closeSplit();
  return navigateToDraft();
}

/**
 * Both panes share one URL and each ChatView acts only on a hash for its own thread, so
 * a thread opening in or focusing the secondary keeps the primary route plus the hash. A
 * primary landing (including a swap destination) uses the target's route. Null: no route.
 */
export function threadOpenHashRouteRef(input: {
  plan: ThreadOpenPlan;
  targetRef: ScopedThreadRef;
  routeThreadRef: ScopedThreadRef | null;
}): ScopedThreadRef | null {
  if (
    input.plan.kind === "navigate-primary" ||
    (input.plan.kind === "focus-pane" && input.plan.paneId === "primary")
  ) {
    return input.targetRef;
  }
  return input.routeThreadRef;
}

/**
 * The duplicate-thread guard's decision: the primary route landing on the
 * secondary's thread normally folds the split ("the thread moved there"),
 * except while a fresh pane swap is in flight — mid-swap the route briefly
 * equals the new secondary by construction.
 */
export function shouldCloseSplitForRoute(input: {
  routeThreadKey: string | null;
  secondaryKey: string | null;
  pendingSwap: PendingPaneSwap | null;
  now: number;
}): boolean {
  if (input.routeThreadKey === null || input.secondaryKey === null) {
    return false;
  }
  if (input.routeThreadKey !== input.secondaryKey) {
    return false;
  }
  return input.pendingSwap === null || input.now > input.pendingSwap.expiresAt;
}

export function readActivePaneThreadTarget(
  routeTarget: ThreadRouteTarget | null,
): ThreadRouteTarget | null {
  const split = useThreadSplitStore.getState();
  return split.splitMounted && split.activePaneId === "secondary" && split.secondaryRef
    ? { kind: "server", threadRef: split.secondaryRef }
    : routeTarget;
}

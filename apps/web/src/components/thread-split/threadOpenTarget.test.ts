import { beforeEach, describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";

import {
  openDraftInActivePane,
  openThreadFromPalette,
  openThreadInActivePane,
  planThreadOpen,
  readActivePaneThreadTarget,
  shouldCloseSplitForRoute,
  threadOpenHashRouteRef,
} from "./threadOpenTarget";
import {
  capturePaletteOwnerPane,
  useThreadSplitStore,
  type PendingPaneSwap,
} from "./threadSplitStore";

const threadRef = (environmentId: string, threadId: string) => ({
  environmentId: EnvironmentId.make(environmentId),
  threadId: ThreadId.make(threadId),
});

const ROUTE_REF = threadRef("env-a", "thread-route");
const SECONDARY_REF = threadRef("env-a", "thread-secondary");
const OTHER_REF = threadRef("env-b", "thread-other");

beforeEach(() => {
  useThreadSplitStore.setState({
    secondaryRef: null,
    splitMounted: false,
    activePaneId: "primary",
    splitRatio: 0.5,
    pendingSwap: null,
  });
});

describe("planThreadOpen", () => {
  const mountedSplit = {
    routeThreadRef: ROUTE_REF,
    splitMounted: true,
    activePaneId: "primary" as const,
    secondaryRef: SECONDARY_REF,
  };

  it("navigates the primary route while no split is rendered", () => {
    // Also covers a parked secondaryRef on a too-narrow viewport.
    expect(
      planThreadOpen({
        targetRef: OTHER_REF,
        routeThreadRef: ROUTE_REF,
        splitMounted: false,
        activePaneId: "secondary",
        secondaryRef: SECONDARY_REF,
      }),
    ).toEqual({ kind: "navigate-primary" });
  });

  it("focuses the primary pane when the target is already routed", () => {
    expect(planThreadOpen({ ...mountedSplit, targetRef: ROUTE_REF })).toEqual({
      kind: "focus-pane",
      paneId: "primary",
    });
  });

  it("focuses the secondary pane when the target is already open there", () => {
    // The reported bug: navigating instead would trip the duplicate-thread
    // guard and fold the split.
    expect(
      planThreadOpen({ ...mountedSplit, targetRef: SECONDARY_REF, activePaneId: "secondary" }),
    ).toEqual({ kind: "focus-pane", paneId: "secondary" });
  });

  it("focuses the secondary pane even with a draft primary", () => {
    expect(
      planThreadOpen({
        targetRef: SECONDARY_REF,
        routeThreadRef: null,
        splitMounted: true,
        activePaneId: "secondary",
        secondaryRef: SECONDARY_REF,
      }),
    ).toEqual({ kind: "focus-pane", paneId: "secondary" });
  });

  it("focuses primary when the target is an in-flight swap's destination", () => {
    // Mid-swap the route still shows the old primary while heading to the
    // old secondary; picking that destination must not reopen it in the
    // secondary pane, or the arrival becomes a duplicate and folds the split.
    expect(
      planThreadOpen({
        ...mountedSplit,
        targetRef: OTHER_REF,
        activePaneId: "secondary",
        pendingSwap: {
          expectedRouteKey: scopedThreadKey(OTHER_REF),
          startedRouteKey: scopedThreadKey(ROUTE_REF),
          restoreSecondaryRef: OTHER_REF,
          expiresAt: 10_000,
        },
      }),
    ).toEqual({ kind: "focus-pane", paneId: "primary" });
  });

  it("routes a fresh target to the active pane", () => {
    expect(planThreadOpen({ ...mountedSplit, targetRef: OTHER_REF })).toEqual({
      kind: "navigate-primary",
    });
    expect(
      planThreadOpen({ ...mountedSplit, targetRef: OTHER_REF, activePaneId: "secondary" }),
    ).toEqual({ kind: "open-secondary" });
  });

  it("lets a pane override beat the live active pane", () => {
    expect(
      planThreadOpen({
        ...mountedSplit,
        targetRef: OTHER_REF,
        activePaneId: "primary",
        paneOverride: "secondary",
      }),
    ).toEqual({ kind: "open-secondary" });
  });
});

describe("readActivePaneThreadTarget", () => {
  it("targets the focused split pane and falls back when it is parked", () => {
    const route = { kind: "server" as const, threadRef: ROUTE_REF };
    useThreadSplitStore.getState().openSecondaryThread(SECONDARY_REF);
    useThreadSplitStore.getState().setSplitMounted(true);
    expect(readActivePaneThreadTarget(route)).toEqual({ kind: "server", threadRef: SECONDARY_REF });
    useThreadSplitStore.getState().setSplitMounted(false);
    expect(readActivePaneThreadTarget(route)).toEqual(route);
  });
});

describe("openThreadInActivePane", () => {
  it("replaces the secondary thread when the secondary pane is active", () => {
    useThreadSplitStore.getState().openSecondaryThread(SECONDARY_REF);
    useThreadSplitStore.getState().setSplitMounted(true);

    let navigated = 0;
    openThreadInActivePane({
      targetRef: OTHER_REF,
      routeThreadRef: ROUTE_REF,
      navigateToPrimary: () => {
        navigated += 1;
      },
    });
    expect(navigated).toBe(0);
    expect(useThreadSplitStore.getState().secondaryRef).toEqual(OTHER_REF);
  });

  it("activates the pane already showing the target instead of navigating", () => {
    useThreadSplitStore.getState().openSecondaryThread(SECONDARY_REF);
    useThreadSplitStore.getState().setSplitMounted(true);

    let navigated = 0;
    openThreadInActivePane({
      targetRef: SECONDARY_REF,
      routeThreadRef: ROUTE_REF,
      paneOverride: "primary",
      navigateToPrimary: () => {
        navigated += 1;
      },
    });
    expect(navigated).toBe(0);
    expect(useThreadSplitStore.getState().secondaryRef).toEqual(SECONDARY_REF);
    expect(useThreadSplitStore.getState().activePaneId).toBe("secondary");
  });

  it("navigates the primary route when the primary pane is active", () => {
    useThreadSplitStore.getState().openSecondaryThread(SECONDARY_REF);
    useThreadSplitStore.getState().setSplitMounted(true);
    useThreadSplitStore.getState().setActivePane("primary");

    let navigated = 0;
    openThreadInActivePane({
      targetRef: OTHER_REF,
      routeThreadRef: ROUTE_REF,
      navigateToPrimary: () => {
        navigated += 1;
      },
    });
    expect(navigated).toBe(1);
    expect(useThreadSplitStore.getState().secondaryRef).toEqual(SECONDARY_REF);
  });

  it("reports the executed plan and surfaces the navigation promise", async () => {
    // The command palette awaited navigation before the split routing landed;
    // a rejection must still reach its run-command error handling.
    const failure = new Error("navigation rejected");
    const navigated = openThreadInActivePane({
      targetRef: OTHER_REF,
      routeThreadRef: ROUTE_REF,
      navigateToPrimary: () => Promise.reject(failure),
    });
    expect(navigated.plan).toEqual({ kind: "navigate-primary" });
    await expect(navigated.completion).rejects.toBe(failure);

    useThreadSplitStore.getState().openSecondaryThread(SECONDARY_REF);
    useThreadSplitStore.getState().setSplitMounted(true);
    const opened = openThreadInActivePane({
      targetRef: OTHER_REF,
      routeThreadRef: ROUTE_REF,
      navigateToPrimary: () => undefined,
    });
    expect(opened.plan).toEqual({ kind: "open-secondary" });
    expect(opened.completion).toBeNull();
  });
});

describe("openThreadFromPalette", () => {
  it("opens in the pane the palette opened from, not the live one", async () => {
    useThreadSplitStore.getState().openSecondaryThread(SECONDARY_REF);
    useThreadSplitStore.getState().setSplitMounted(true);
    capturePaletteOwnerPane();
    useThreadSplitStore.getState().setActivePane("primary");

    let navigated = 0;
    await openThreadFromPalette({
      targetRef: OTHER_REF,
      routeThreadRef: ROUTE_REF,
      navigateToPrimary: async () => {
        navigated += 1;
      },
    });
    expect(navigated).toBe(0);
    expect(useThreadSplitStore.getState().secondaryRef).toEqual(OTHER_REF);
  });
});

describe("openDraftInActivePane", () => {
  it("closes a focused secondary, and keeps the split when the primary is focused", async () => {
    useThreadSplitStore.getState().openSecondaryThread(SECONDARY_REF);
    useThreadSplitStore.getState().setSplitMounted(true);
    useThreadSplitStore.getState().setActivePane("primary");
    let navigated = 0;
    const navigateToDraft = async () => {
      navigated += 1;
    };

    await openDraftInActivePane(navigateToDraft);
    expect(useThreadSplitStore.getState().secondaryRef).toEqual(SECONDARY_REF);

    useThreadSplitStore.getState().setActivePane("secondary");
    await openDraftInActivePane(navigateToDraft);
    expect(useThreadSplitStore.getState().secondaryRef).toBeNull();
    expect(navigated).toBe(2);
  });
});

describe("threadOpenHashRouteRef", () => {
  it("puts the hash on the target's route when it lands in the primary", () => {
    for (const plan of [
      { kind: "navigate-primary" as const },
      // Also an in-flight swap's destination, which the route is about to become.
      { kind: "focus-pane" as const, paneId: "primary" as const },
    ]) {
      expect(
        threadOpenHashRouteRef({ plan, targetRef: OTHER_REF, routeThreadRef: ROUTE_REF }),
      ).toBe(OTHER_REF);
    }
  });

  it("keeps the primary route when the target lands in the secondary", () => {
    for (const plan of [
      { kind: "open-secondary" as const },
      { kind: "focus-pane" as const, paneId: "secondary" as const },
    ]) {
      expect(
        threadOpenHashRouteRef({ plan, targetRef: SECONDARY_REF, routeThreadRef: ROUTE_REF }),
      ).toBe(ROUTE_REF);
      // A draft primary has no thread route to carry the hash.
      expect(
        threadOpenHashRouteRef({ plan, targetRef: SECONDARY_REF, routeThreadRef: null }),
      ).toBeNull();
    }
  });
});

describe("shouldCloseSplitForRoute", () => {
  const duplicateKey = scopedThreadKey(SECONDARY_REF);
  const freshSwap: PendingPaneSwap = {
    expectedRouteKey: scopedThreadKey(OTHER_REF),
    startedRouteKey: duplicateKey,
    restoreSecondaryRef: OTHER_REF,
    expiresAt: 10_000,
  };

  it("closes on a plain duplicate and stays quiet otherwise", () => {
    expect(
      shouldCloseSplitForRoute({
        routeThreadKey: duplicateKey,
        secondaryKey: duplicateKey,
        pendingSwap: null,
        now: 0,
      }),
    ).toBe(true);
    expect(
      shouldCloseSplitForRoute({
        routeThreadKey: scopedThreadKey(ROUTE_REF),
        secondaryKey: duplicateKey,
        pendingSwap: null,
        now: 0,
      }),
    ).toBe(false);
    expect(
      shouldCloseSplitForRoute({
        routeThreadKey: null,
        secondaryKey: duplicateKey,
        pendingSwap: null,
        now: 0,
      }),
    ).toBe(false);
  });

  it("holds off while a fresh swap latch vouches for the duplicate", () => {
    expect(
      shouldCloseSplitForRoute({
        routeThreadKey: duplicateKey,
        secondaryKey: duplicateKey,
        pendingSwap: freshSwap,
        now: 5_000,
      }),
    ).toBe(false);
  });

  it("treats an expired latch as no latch", () => {
    expect(
      shouldCloseSplitForRoute({
        routeThreadKey: duplicateKey,
        secondaryKey: duplicateKey,
        pendingSwap: freshSwap,
        now: 10_001,
      }),
    ).toBe(true);
  });
});

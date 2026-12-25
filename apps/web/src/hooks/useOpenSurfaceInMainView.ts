import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";

import { type LinkedThreadSurface, linkedThreadRouteParams } from "../linkedThreadSurface";
import { type ThreadSurface, useRightPanelStore } from "../rightPanelStore";
import { useOpenThreadInPane } from "../components/thread-split/useOpenThreadInPane";
import { readEnvironment } from "../state/environments";

/**
 * Moves a side thread's tab from `panelRef`'s panel to its pane's main view. The tab closes,
 * without the cleanup Close does, so the way back does not show the thread beside itself.
 */
export function useOpenSurfaceInMainView(panelRef: ScopedThreadRef | null) {
  const navigate = useNavigate();
  const openThreadInPane = useOpenThreadInPane();
  return (surface: ThreadSurface | LinkedThreadSurface) => {
    if (panelRef === null) return;
    useRightPanelStore.getState().closeSurface(panelRef, surface.id);
    // A linked thread this client reaches directly opens in the pane, like useLinkedThreadOpener;
    // a read-only view through another environment has only the primary route.
    if (
      surface.kind === "linked-thread" &&
      readEnvironment(surface.environmentId)?.connection.phase !== "connected"
    ) {
      void navigate({
        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        params: linkedThreadRouteParams(surface),
      });
      return;
    }
    openThreadInPane(
      surface.kind === "linked-thread"
        ? scopeThreadRef(surface.environmentId, surface.threadId)
        : scopeThreadRef(panelRef.environmentId, surface.threadId),
    );
  };
}

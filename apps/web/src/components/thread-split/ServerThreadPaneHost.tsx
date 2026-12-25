import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import ChatView from "../ChatView";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { PoppedOutThreadState } from "../ThreadPopoutHost";
import { Button } from "~/components/ui/button";
import { openCommandPalette } from "../../commandPaletteBus";
import {
  useThreadProjection,
  useThreadShell,
  useThreadStatus,
  useThreadHiddenByTags,
} from "../../state/entities";
import { useEnvironment, useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { environmentShell } from "../../state/shell";
import { useThreadPopout } from "../../threadPopoutStore";
import { resolveArchivedThreadRouteState, resolveThreadRouteRenderState } from "../../threadRoutes";
import { useThreadSplitStore } from "./threadSplitStore";

/**
 * Mirrors the server branch of ThreadRouteView's render rules, except that a missing or
 * deleted thread renders an in-pane unavailable state: navigating the router would move
 * the primary pane.
 */
export function ServerThreadPaneHost({ threadRef }: { threadRef: ScopedThreadRef }) {
  const shell = useEnvironmentQuery(environmentShell.stateAtom(threadRef.environmentId));
  const bootstrapComplete = shell.data?.snapshot._tag === "Some";
  const serverThreadShell = useThreadShell(threadRef);
  const archivedLookupRef = bootstrapComplete && serverThreadShell === null ? threadRef : null;
  useOpenThreadFamily(threadRef, archivedLookupRef !== null);
  const archivedLookupThread = useThreadProjection(archivedLookupRef)?.projection.thread ?? null;
  const archivedLookupStatus = useThreadStatus(archivedLookupRef);
  const hiddenByTags = useThreadHiddenByTags(
    threadRef,
    serverThreadShell !== null,
    archivedLookupThread,
  );
  const renderState = resolveThreadRouteRenderState({
    bootstrapComplete,
    serverThreadExists: serverThreadShell !== null,
    serverThreadDeleted: serverThreadShell?.deletedAt != null,
    draftThreadExists: false,
    ...(archivedLookupRef === null
      ? {}
      : {
          archivedThread: resolveArchivedThreadRouteState({
            detail:
              archivedLookupThread === null
                ? null
                : {
                    archived: archivedLookupThread.archivedAt !== null,
                    deleted: archivedLookupThread.deletedAt !== null,
                  },
            status: archivedLookupStatus,
          }),
        }),
  });

  const { isReady: environmentCatalogReady } = useEnvironments();
  const environment = useEnvironment(threadRef.environmentId);
  // One view per thread: its own window has the chat, so this pane offers the way back.
  const poppedOut = useThreadPopout(threadRef) !== undefined;

  if (hiddenByTags) {
    return (
      <ThreadPaneNotice
        title="Thread hidden"
        description="Turn off hiding tagged threads to open this conversation."
      />
    );
  }

  if (renderState === "missing" || (environmentCatalogReady && environment === null)) {
    return (
      <ThreadPaneNotice
        title="Thread unavailable"
        description="This thread was deleted or its environment is gone."
      />
    );
  }

  // The route can lean on the sidebar's connection indicators; this pane has
  // no chrome of its own, so a never-bootstrapping environment must say so
  // instead of staying blank forever.
  if (
    renderState === "loading" &&
    environment !== null &&
    environment.connection.phase !== "connected"
  ) {
    return (
      <ThreadPaneNotice
        title="Environment not connected"
        description={`Waiting for ${environment.label} to connect.`}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background text-foreground">
      {poppedOut ? (
        <PoppedOutThreadState threadRef={threadRef} />
      ) : renderState === "ready" ||
        (renderState === "loading" &&
          (serverThreadShell !== null || archivedLookupThread !== null)) ? (
        <ChatView
          key={scopedThreadKey(threadRef)}
          environmentId={threadRef.environmentId}
          threadId={threadRef.threadId}
          routeKind="server"
        />
      ) : null}
    </div>
  );
}

function ThreadPaneNotice({ title, description }: { title: string; description: string }) {
  const closeSplit = useThreadSplitStore((state) => state.closeSplit);
  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 bg-background p-6 text-center">
      <div className="text-sm font-medium text-foreground">{title}</div>
      <div className="max-w-64 text-sm text-muted-foreground">{description}</div>
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => openCommandPalette({ open: "open-in-split" })}
        >
          Choose thread...
        </Button>
        <Button size="sm" variant="ghost" onClick={closeSplit}>
          Close split
        </Button>
      </div>
    </div>
  );
}

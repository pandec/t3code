import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { DETACH_FAILED } from "@t3tools/client-runtime/side-thread";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useRouter } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { useRef } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { readThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadPaneId } from "../thread-split/threadPaneContext";
import { useThreadSplitStore } from "../thread-split/threadSplitStore";
import { useOpenThreadInPane } from "../thread-split/useOpenThreadInPane";

/**
 * `/detach`: turns the side chat into a full thread, closes its tab in the parent's panel and shows
 * it in the main view. Returns undefined where the command is not offered.
 */
export function useDetachSideChat(input: {
  readonly threadRef: ScopedThreadRef;
  /** The thread whose panel shows the side chat; null when it fills the main view. */
  readonly hostRef: ScopedThreadRef | null;
  readonly offered: boolean;
  readonly onError: (message: string) => void;
}): (() => void) | undefined {
  const m = useMessages();
  const router = useRouter();
  const isSecondaryPane = useThreadPaneId() === "secondary";
  const openThreadInPane = useOpenThreadInPane();
  const detachSideChat = useAtomCommand(threadEnvironment.detachSideChat, { reportFailure: false });
  const pendingRef = useRef(false);
  const detach = useStableCallback(async () => {
    if (pendingRef.current) return;
    const { threadRef, hostRef, onError } = input;
    const parentThreadId = readThreadShell(threadRef)?.lineage.parentThreadId ?? null;
    const sourcePathname = router.latestLocation.pathname;
    pendingRef.current = true;
    const result = await detachSideChat({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    pendingRef.current = false;
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        onError(thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(DETACH_FAILED));
      }
      return;
    }
    const panelRef =
      hostRef ??
      (parentThreadId === null ? null : scopeThreadRef(threadRef.environmentId, parentThreadId));
    const surfaceId = `thread:${threadRef.threadId}`;
    const panel = useRightPanelStore.getState();
    const stillShown = selectActiveRightPanelSurface(panel.byThreadKey, hostRef)?.id === surfaceId;
    if (panelRef !== null) panel.closeSurface(panelRef, surfaceId);
    if (hostRef === null || !stillShown) return;
    // The user went elsewhere meanwhile, so the thread waits in the sidebar.
    if (isSecondaryPane) {
      const { secondaryRef } = useThreadSplitStore.getState();
      if (secondaryRef === null || scopedThreadKey(secondaryRef) !== scopedThreadKey(hostRef)) {
        return;
      }
    } else if (router.latestLocation.pathname !== sourcePathname) {
      return;
    }
    openThreadInPane(threadRef);
  });
  return input.offered ? detach : undefined;
}

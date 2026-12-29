import { readActivePaneThreadTarget } from "../components/thread-split/threadOpenTarget";
import { registerCommands } from "../shortcuts/dispatcher";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { KeybindingCommand } from "@t3tools/contracts/keybindings";
import { Outlet, createFileRoute, redirect, useRouter } from "@tanstack/react-router";
import { useEffect, useEffectEvent } from "react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  canSnooze,
  canSnoozeUntilDone,
  effectiveSnoozed,
} from "@t3tools/client-runtime/state/thread-settled";

import { isThreadParked } from "@t3tools/client-runtime/state/thread-parked";
import { isCommandPaletteOpen } from "../commandPaletteBus";
import { ThreadRouteView } from "../components/ThreadRouteView";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { useThreadActions } from "../hooks/useThreadActions";
import { toastThreadActionFailure } from "../components/sidebar/forkThreadActions";
import { PARK_CHOICE } from "../settleAndAdvance";
import { getClientSettings } from "../hooks/useSettings";
import { openCommandPalette } from "../commandPaletteBus";
import { readEnvironmentSupportsSnoozeUntilDone, readThreadShell } from "../state/entities";
import { readEnvironmentScope } from "../state/session";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { selectActiveRightPanel, useRightPanelStore } from "../rightPanelStore";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { SplitThreadLayout } from "~/components/thread-split/SplitThreadLayout";
import { canSwapThreadPanes, swapThreadPanes } from "~/components/thread-split/swapThreadPanes";
import { focusOtherThreadPane } from "~/components/thread-split/threadSplitStore";
import { hasOpenArchiveUndoBlockingLayer } from "../archiveUndo";
import { buildThreadRouteParams, resolveThreadRouteTarget } from "../threadRoutes";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";

function ChatRouteGlobalShortcuts() {
  const router = useRouter();
  const { attemptArchiveThread, snoozeThread, unparkThread } = useThreadActions();
  const runThreadCommand = useEffectEvent((command: KeybindingCommand, event: KeyboardEvent) => {
    const target = readActivePaneThreadTarget(
      resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {}),
    );
    const threadRef = target?.kind === "server" ? target.threadRef : null;
    if (command === "threadPane.focusOther") {
      if (!focusOtherThreadPane()) return false;
    } else if (command === "threadPane.swap") {
      const routeTarget = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
      const routeThreadRef = routeTarget?.kind === "server" ? routeTarget.threadRef : null;
      if (!canSwapThreadPanes(routeThreadRef)) return false;
      void swapThreadPanes({
        routeThreadRef,
        navigateToThread: (ref) =>
          router.navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(ref),
          }),
      });
    } else {
      if (!threadRef) return false;
      const shell = readThreadShell(threadRef);
      if (shell?.archivedAt != null) return false;
      if (command === "thread.archive") {
        if (hasOpenArchiveUndoBlockingLayer()) return false;
        if (shell?.archivedAt !== null) return false;
        void attemptArchiveThread(threadRef);
      } else {
        event.preventDefault();
        event.stopPropagation();
        if (command === "thread.park") {
          // A held key would toggle back on every repeat.
          if (event.repeat || shell === null) return;
          if (isThreadParked(shell, { now: new Date().toISOString() }))
            void toastThreadActionFailure("Failed to unpark thread", unparkThread(threadRef));
          else
            void toastThreadActionFailure(
              "Failed to park thread",
              snoozeThread(threadRef, PARK_CHOICE.snoozedUntil),
            );
          return;
        }
        if (command === "thread.snoozeUntilDone" && event.repeat) return;
        if (
          command === "thread.snoozeUntilDone" &&
          getClientSettings().snoozeShortcutUntilDone &&
          shell != null &&
          readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope) &&
          readEnvironmentSupportsSnoozeUntilDone(threadRef.environmentId) &&
          !effectiveSnoozed(shell, { now: new Date().toISOString() }) &&
          canSnooze(shell) &&
          canSnoozeUntilDone(shell)
        ) {
          void snoozeThread(threadRef, null, { untilDone: true }).then((result) => {
            if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Failed to snooze thread",
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            );
          });
          return;
        }
        openCommandPalette({
          open: command === "thread.rename" ? "rename-thread" : "snooze-thread",
        });
        return;
      }
    }
    event.preventDefault();
    event.stopPropagation();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers global shortcuts for the visible chat route
  useEffect(() => {
    const readRouteTarget = () =>
      resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
    const readFocusedTarget = () => readActivePaneThreadTarget(readRouteTarget());
    const readContext = () => {
      const target = readFocusedTarget();
      const threadRef = target?.kind === "server" ? target.threadRef : null;
      return {
        terminalOpen: threadRef
          ? selectThreadTerminalUiState(
              useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
              threadRef,
            ).terminalOpen
          : false,
        previewOpen: threadRef
          ? selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, threadRef) ===
            "preview"
          : false,
      };
    };
    return registerCommands(
      {
        "threadPane.focusOther": (event) => runThreadCommand("threadPane.focusOther", event),
        "threadPane.swap": (event) => runThreadCommand("threadPane.swap", event),
        "thread.rename": (event) => runThreadCommand("thread.rename", event),
        "thread.snooze": (event) => runThreadCommand("thread.snooze", event),
        "thread.snoozeUntilDone": (event) => runThreadCommand("thread.snoozeUntilDone", event),
        "thread.park": (event) => runThreadCommand("thread.park", event),
        "thread.archive": (event) => runThreadCommand("thread.archive", event),
      },
      { when: () => !isCommandPaletteOpen(), context: readContext },
    );
  }, [router]);
  return null;
}

function ChatRouteLayout() {
  // Render both routes here so draft promotion keeps the same ChatView mounted.
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  return (
    <>
      {!modalOpen ? <ChatRouteGlobalShortcuts /> : null}
      {shownTarget?.kind === "server" && !modalOpen ? (
        <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
      ) : null}
      <SplitThreadLayout background={modalOpen}>
        {shownTarget ? (
          <ThreadRouteView target={shownTarget} background={modalOpen} />
        ) : modalOpen ? (
          <SidebarInset className="h-dvh" />
        ) : (
          <Outlet />
        )}
      </SplitThreadLayout>
      {modalOpen ? <Outlet /> : null}
      <GlobalVoiceInputIndicator hidden={modalOpen} />
    </>
  );
}

export const Route = createFileRoute("/_chat")({
  beforeLoad: async ({ context, location }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
    return { appModalPage: isAppModalPage(location.pathname) };
  },
  component: ChatRouteLayout,
  // Every match carries the whole location's params, so this layout sees the thread route's too.
  onEnter: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onStay: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onLeave: () => retainThreadFindForRoute({ modalPage: false, threadRef: null }),
});

function retainThreadFindForRouteMatch(
  modalPage: boolean,
  params: Partial<Record<"environmentId" | "threadId", string>>,
) {
  const target = resolveThreadRouteTarget(params);
  retainThreadFindForRoute({
    modalPage,
    threadRef: target?.kind === "server" ? target.threadRef : null,
  });
}

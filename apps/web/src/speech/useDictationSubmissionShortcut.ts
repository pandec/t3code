import { useEffect, useRef } from "react";

import { isCommandPaletteOpen } from "../commandPaletteBus";
import { shouldRedirectInputToComposer } from "../components/chat/composerFocusRedirect";
import { useThreadPaneId } from "../components/thread-split/threadPaneContext";
import { isThreadPaneActive } from "../components/thread-split/threadSplitStore";
import { isElementOfAnyWindow, useOwnerWindow } from "../lib/ownerWindow";

/** The focused editor handles its own keys, including Enter in a mention menu. */
export function useDictationSubmissionShortcut(input: {
  enabled: boolean;
  onKeyDown(event: KeyboardEvent): void;
}) {
  const view = useOwnerWindow();
  const threadPaneId = useThreadPaneId();
  const latest = useRef(input);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed inputs to the window keydown listener
  useEffect(() => {
    latest.current = input;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keydown while dictation owns submission
  useEffect(() => {
    if (!input.enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (view === window && !isThreadPaneActive(threadPaneId)) return;
      if (event.defaultPrevented || isCommandPaletteOpen(view)) return;
      const target = event.target;
      if (!isElementOfAnyWindow(target)) return;
      if (
        target !== view.document.body &&
        target !== view.document.documentElement &&
        // Focus parked on the chat itself, such as the timeline, belongs to the composer.
        !shouldRedirectInputToComposer(event)
      )
        return;
      latest.current.onKeyDown(event);
    };
    view.addEventListener("keydown", onKeyDown, true);
    return () => view.removeEventListener("keydown", onKeyDown, true);
  }, [input.enabled, threadPaneId, view]);
}

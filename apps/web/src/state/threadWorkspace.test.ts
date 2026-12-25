import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { useThreadSplitStore } from "~/components/thread-split/threadSplitStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { openThreadWorkspaceDialog, threadWorkspaceDialogAtom } from "./threadWorkspace";

it("closes the workspace dialog when its split pane moves to another thread or closes", () => {
  appAtomRegistry.reset();
  const ref = (threadId: string) => ({
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make(threadId),
  });
  const split = useThreadSplitStore.getState();
  split.openSecondaryThread(ref("secondary"));

  openThreadWorkspaceDialog(ref("primary"), "project");
  split.openSecondaryThread(ref("next"));
  expect(appAtomRegistry.get(threadWorkspaceDialogAtom)).not.toBeNull();

  openThreadWorkspaceDialog(ref("next"), "project");
  split.openSecondaryThread(ref("after"));
  expect(appAtomRegistry.get(threadWorkspaceDialogAtom)).toBeNull();

  openThreadWorkspaceDialog(ref("after"), "project");
  split.closeSplit();
  expect(appAtomRegistry.get(threadWorkspaceDialogAtom)).toBeNull();
  appAtomRegistry.reset();
});

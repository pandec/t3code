import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { useThreadSplitStore } from "~/components/thread-split/threadSplitStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  closeThreadWorkspaceDialog,
  openThreadWorkspaceDialog,
  threadWorkspaceDialogAtom,
} from "./threadWorkspace";

it("closes the workspace dialog only while it still shows the request that asks", () => {
  appAtomRegistry.reset();
  const thread = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  openThreadWorkspaceDialog(thread, "project");
  const first = appAtomRegistry.get(threadWorkspaceDialogAtom);
  openThreadWorkspaceDialog(thread, "project");
  const second = appAtomRegistry.get(threadWorkspaceDialogAtom);
  if (first === null || second === null) throw new Error("dialog did not open");

  closeThreadWorkspaceDialog(first);
  expect(appAtomRegistry.get(threadWorkspaceDialogAtom)).toBe(second);

  closeThreadWorkspaceDialog(second);
  expect(appAtomRegistry.get(threadWorkspaceDialogAtom)).toBeNull();
  appAtomRegistry.reset();
});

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

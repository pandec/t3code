import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "../../index.css";

import { render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { ThreadPaneContext } from "../thread-split/threadPaneContext";
import { FilePreviewDialogHost, openFileLinkFromChat } from "./FilePreviewDialog";

const primary = scopeThreadRef(EnvironmentId.make("laptop"), ThreadId.make("primary"));
const secondary = scopeThreadRef(EnvironmentId.make("server"), ThreadId.make("secondary"));

const host = (threadRef: ScopedThreadRef, workspaceRoot: string) => (
  <FilePreviewDialogHost
    threadRef={threadRef}
    workspaceRoot={workspaceRoot}
    projectName="project"
    projectId={undefined}
    composerDraftTarget={threadRef}
    keybindings={[]}
    availableEditors={[]}
    pendingSurfaceIds={new Set()}
    onPendingChange={() => {}}
    workspaceMutationId={null}
  />
);

it("opens a secondary split pane's file link on that pane's thread", async () => {
  await using _screen = await render(
    <AppAtomRegistryProvider>
      {host(primary, "/laptop/repo")}
      <ThreadPaneContext value="secondary">{host(secondary, "/server/repo")}</ThreadPaneContext>
    </AppAtomRegistryProvider>,
  );
  openFileLinkFromChat(secondary, "src/index.ts", 3);
  const dialog = page.getByRole("dialog", { name: "src/index.ts" });
  await expect.element(dialog).toBeVisible();

  await dialog.getByRole("button", { name: "Open in panel" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  const panels = useRightPanelStore.getState().byThreadKey;
  expect(panels[scopedThreadKey(secondary)]?.isOpen).toBe(true);
  expect(panels[scopedThreadKey(primary)]).toBeUndefined();
});

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import {
  mapAtomCommandResult,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";

import { resolveDiscoveredServerUrl } from "~/browser/browserTargetResolver";
import type { BrowserSettingsReadError, OpenPreviewMutation } from "~/browser/openFileInPreview";
import { recordVisitForThread } from "~/browserHistoryStore";
import { startPanelOpen, useRightPanelStore } from "~/rightPanelStore";
import { openPreviewSession } from "./openPreviewSession";
import { previewRuntimeFor } from "~/browser/previewRuntime";

/**
 * The URL a preview tab should load for a server discovered on the
 * environment. A server tab runs on the environment, where loopback is already
 * right; a client-hosted tab rewrites loopback to the environment's host.
 */
export function resolveDiscoveredPreviewUrl(environmentId: EnvironmentId, rawUrl: string): string {
  return previewRuntimeFor(environmentId) === "server"
    ? rawUrl
    : resolveDiscoveredServerUrl(environmentId, rawUrl);
}

export async function openDiscoveredPort<E>(input: {
  readonly threadRef: ScopedThreadRef;
  readonly port: DiscoveredLocalServer;
  readonly openPreview: OpenPreviewMutation<E>;
}): Promise<AtomCommandResult<void, E | BrowserSettingsReadError>> {
  const openPanel = startPanelOpen();
  const resolvedUrl = resolveDiscoveredPreviewUrl(input.threadRef.environmentId, input.port.url);
  const result = await openPreviewSession({
    openPreview: input.openPreview,
    threadRef: input.threadRef,
    url: resolvedUrl,
  });
  return mapAtomCommandResult(result, (snapshot) => {
    recordVisitForThread(input.threadRef, input.port.url);
    openPanel(() => useRightPanelStore.getState().openBrowser(input.threadRef, snapshot.tabId));
  });
}

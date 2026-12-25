import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "./atom-registry";
import { modelSelectionsEqual } from "./thread-outbox-model";

export interface StagedSetting<T> {
  readonly value: T;
  readonly baseline: T;
}

export interface StagedThreadSettings {
  readonly modelSelection?: StagedSetting<ModelSelection>;
  readonly runtimeMode?: StagedSetting<RuntimeMode>;
  readonly interactionMode?: StagedSetting<ProviderInteractionMode>;
}

export interface ThreadSettings {
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export const threadStagedSettingsAtom = Atom.make<Record<string, StagedThreadSettings>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:thread-staged-settings"),
);

export function stageThreadSettings(
  threadKey: string,
  patch: Partial<ThreadSettings>,
  baselines: ThreadSettings,
): void {
  const current = appAtomRegistry.get(threadStagedSettingsAtom);
  const existing = current[threadKey] ?? {};
  const staged: StagedThreadSettings = {
    ...existing,
    ...(patch.modelSelection !== undefined
      ? { modelSelection: { value: patch.modelSelection, baseline: baselines.modelSelection } }
      : {}),
    ...(patch.runtimeMode !== undefined
      ? { runtimeMode: { value: patch.runtimeMode, baseline: baselines.runtimeMode } }
      : {}),
    ...(patch.interactionMode !== undefined
      ? { interactionMode: { value: patch.interactionMode, baseline: baselines.interactionMode } }
      : {}),
  };
  if (Object.keys(staged).length === 0) {
    return;
  }
  appAtomRegistry.set(threadStagedSettingsAtom, { ...current, [threadKey]: staged });
}

/** Drops a staged model pick once the thread accepted it, unless a newer pick replaced it. */
export function releaseStagedModelSelection(
  threadKey: string,
  modelSelection: ModelSelection,
): void {
  const current = appAtomRegistry.get(threadStagedSettingsAtom);
  const staged = current[threadKey];
  // A newer pick, even of the same model, is still waiting for its own reply.
  if (staged?.modelSelection?.value !== modelSelection) return;
  const { modelSelection: _released, ...rest } = staged;
  const next = { ...current };
  if (Object.keys(rest).length === 0) delete next[threadKey];
  else next[threadKey] = rest;
  appAtomRegistry.set(threadStagedSettingsAtom, next);
}

export function getStagedThreadSettings(threadKey: string): StagedThreadSettings | undefined {
  return appAtomRegistry.get(threadStagedSettingsAtom)[threadKey];
}

export function useStagedThreadSettings(
  threadKey: string | null,
): StagedThreadSettings | undefined {
  const stagedByThreadKey = useAtomValue(threadStagedSettingsAtom);
  return threadKey ? stagedByThreadKey[threadKey] : undefined;
}

export function clearStagedThreadSettings(threadKey: string): void {
  const current = appAtomRegistry.get(threadStagedSettingsAtom);
  if (!current[threadKey]) {
    return;
  }
  const next = { ...current };
  delete next[threadKey];
  appAtomRegistry.set(threadStagedSettingsAtom, next);
}

export function removeStagedThreadSettingsForEnvironment(environmentId: EnvironmentId): void {
  const current = appAtomRegistry.get(threadStagedSettingsAtom);
  const environmentPrefix = `${environmentId}:`;
  const next = Object.fromEntries(
    Object.entries(current).filter(([threadKey]) => !threadKey.startsWith(environmentPrefix)),
  );
  if (Object.keys(next).length !== Object.keys(current).length) {
    appAtomRegistry.set(threadStagedSettingsAtom, next);
  }
}

/**
 * Latches expiry: once a field's baseline no longer matches the thread, the
 * staged entry is removed so a later return to the baseline value (another
 * client's pick, a plan follow-up flipping modes back) cannot revive it.
 */
export function pruneExpiredStagedThreadSettings(threadKey: string, thread: ThreadSettings): void {
  const current = appAtomRegistry.get(threadStagedSettingsAtom);
  const staged = current[threadKey];
  if (!staged) {
    return;
  }
  const next: StagedThreadSettings = {
    ...(staged.modelSelection &&
    modelSelectionsEqual(thread.modelSelection, staged.modelSelection.baseline)
      ? { modelSelection: staged.modelSelection }
      : {}),
    ...(staged.runtimeMode && thread.runtimeMode === staged.runtimeMode.baseline
      ? { runtimeMode: staged.runtimeMode }
      : {}),
    ...(staged.interactionMode && thread.interactionMode === staged.interactionMode.baseline
      ? { interactionMode: staged.interactionMode }
      : {}),
  };
  if (Object.keys(next).length === Object.keys(staged).length) {
    return;
  }
  const updated = { ...current };
  if (Object.keys(next).length === 0) {
    delete updated[threadKey];
  } else {
    updated[threadKey] = next;
  }
  appAtomRegistry.set(threadStagedSettingsAtom, updated);
}

export function resolveStagedThreadSettings(
  staged: StagedThreadSettings | undefined,
  thread: ThreadSettings,
): ThreadSettings {
  return {
    modelSelection:
      staged?.modelSelection &&
      modelSelectionsEqual(thread.modelSelection, staged.modelSelection.baseline)
        ? staged.modelSelection.value
        : thread.modelSelection,
    runtimeMode:
      staged?.runtimeMode && thread.runtimeMode === staged.runtimeMode.baseline
        ? staged.runtimeMode.value
        : thread.runtimeMode,
    interactionMode:
      staged?.interactionMode && thread.interactionMode === staged.interactionMode.baseline
        ? staged.interactionMode.value
        : thread.interactionMode,
  };
}

import { useAtomValue } from "@effect/atom-react";
import {
  presentThreadShell,
  scopeProject,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  type ArchivedSnapshotEntry,
  createArchivedThreadSnapshotsAtomFamily,
  createRecentArchivedThreadsAtoms,
  makeArchivedThreadsEnvironmentKey,
  makeRecentArchivedThreadsKey,
  type RecentArchivedThreadSnapshotsState,
} from "@t3tools/client-runtime/state/threads";
import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { serverEnvironment } from "../state/server";
import { environmentThreadShells } from "../state/threads";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../state/server";
import { environmentShell } from "../state/shell";

// Fork: Settings, SP Labs, desktop links, and the recent-shelf fallback share this archive
// query. It refetches on archive changes, unarchives included, and on snapshots that may hide
// changes made meanwhile.
const archiveRefreshAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const state = get(environmentShell.stateValueAtom(environmentId));
    return `${state.archiveInvalidationSequence ?? 0}:${state.generation}`;
  }),
);

const archivedShellSnapshot = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:archived-shell-snapshot",
  tag: ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot,
  refreshTrigger: ({ environmentId }) => archiveRefreshAtom(environmentId),
});

export function archivedSnapshotAtom(environmentId: EnvironmentId) {
  return archivedShellSnapshot({
    environmentId,
    input: {},
  });
}

const archivedSnapshotsAtom = createArchivedThreadSnapshotsAtomFamily({
  getSnapshotAtom: archivedSnapshotAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  liveThreadRefsAtom: environmentThreadShells.threadRefsAtom,
  anyEnvironmentHidingAtom: environmentThreadShells.anyEnvironmentHidingAtom,
  labelPrefix: "web:archived-thread-snapshots",
});

export function refreshArchivedThreadsForEnvironment(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
}

function readArchivedSnapshot(environmentId: EnvironmentId) {
  return AsyncResult.getOrElse(
    appAtomRegistry.get(archivedSnapshotAtom(environmentId)),
    () => null,
  );
}

export function readArchivedThreadShell(target: ScopedThreadRef): EnvironmentThreadShell | null {
  const snapshot = readArchivedSnapshot(target.environmentId);
  const thread = snapshot?.threads.find((entry) => entry.id === target.threadId);
  return thread ? presentThreadShell(target.environmentId, thread) : null;
}

export function readArchivedThreadShells(
  environmentId: EnvironmentId,
): ReadonlyArray<EnvironmentThreadShell> {
  const snapshot = readArchivedSnapshot(environmentId);
  return snapshot
    ? snapshot.threads.map((thread) => presentThreadShell(environmentId, thread))
    : [];
}

export function readArchivedProject(ref: ScopedProjectRef): EnvironmentProject | null {
  const snapshot = readArchivedSnapshot(ref.environmentId);
  const project = snapshot?.projects.find((entry) => entry.id === ref.projectId);
  return project ? scopeProject(ref.environmentId, project) : null;
}

export function readArchivedProjects(
  environmentId: EnvironmentId,
): ReadonlyArray<EnvironmentProject> {
  const snapshot = readArchivedSnapshot(environmentId);
  return snapshot ? snapshot.projects.map((project) => scopeProject(environmentId, project)) : [];
}

export function useArchivedThreadSnapshots(environmentIds: ReadonlyArray<EnvironmentId>): {
  readonly snapshots: ReadonlyArray<ArchivedSnapshotEntry>;
  readonly error: string | null;
  readonly isLoading: boolean;
  readonly refresh: () => void;
} {
  const environmentKey = makeArchivedThreadsEnvironmentKey(environmentIds);
  const result = useAtomValue(archivedSnapshotsAtom(environmentKey));
  const refresh = () => {
    for (const environmentId of environmentIds) {
      appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
    }
  };

  return {
    ...result,
    refresh,
  };
}

// Fork: the sidebar's recent-archive shelf, refetched on shell archive changes.
const recentArchivedThreads = createRecentArchivedThreadsAtoms(connectionAtomRuntime, {
  labelPrefix: "web:recent-archived-threads",
  shellStateValueAtom: environmentShell.stateValueAtom,
  serverConfigsAtom: environmentServerConfigsAtom,
  getFallbackAtom: archivedSnapshotAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  liveThreadRefsAtom: environmentThreadShells.threadRefsAtom,
  anyEnvironmentHidingAtom: environmentThreadShells.anyEnvironmentHidingAtom,
});

export function useRecentArchivedThreadSnapshots(
  environmentIds: ReadonlyArray<EnvironmentId>,
  visibleCount: number,
  projectIdsByEnvironment?: ReadonlyMap<EnvironmentId, ReadonlyArray<ProjectId>>,
): RecentArchivedThreadSnapshotsState {
  const key = makeRecentArchivedThreadsKey(environmentIds, visibleCount, projectIdsByEnvironment);
  return useAtomValue(recentArchivedThreads.snapshotsAtom(key));
}

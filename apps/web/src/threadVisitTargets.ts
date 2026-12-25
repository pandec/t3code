/** Resolves remembered thread visits against live state (see threadLastVisited). */
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { type DraftId, useComposerDraftStore } from "./composerDraftStore";
import { environmentCatalog } from "./connection/catalog";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { readThreadShell } from "./state/entities";
import { environmentShell } from "./state/shell";
import { environmentThreadShells } from "./state/threads";
import { threadVisitHistory } from "./threadLastVisited";
import type { ThreadRouteTarget } from "./threadRoutes";

// A stale entry must not open: the thread may be gone or archived, and
// point shell reads still serve cached snapshots for a removed or disabled
// environment, so the catalog is checked explicitly.
function isThreadOpenable(ref: ScopedThreadRef): boolean {
  if (
    appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(ref.environmentId)
      ?.enabled !== true
  ) {
    return false;
  }
  if (appAtomRegistry.get(environmentThreadShells.hiddenThreadKeysAtom).has(threadKey(ref))) {
    return false;
  }
  const shell = readThreadShell(ref);
  const state = Option.getOrNull(
    AsyncResult.value(appAtomRegistry.get(environmentShell.stateAtom(ref.environmentId))),
  );
  const key = scopedThreadKey(ref);
  if (shell !== null) {
    if (shell.archivedAt !== null || !isListedThreadLineage(shell.lineage)) return false;
    if (state !== null) noteShellSeen(key, state.generation, shell);
    return true;
  }
  // A shell that omits older settled threads holds one only while it is open or paged in. Within
  // the snapshot it was seen in, only a streamed removal proves it gone; a newer snapshot cleared
  // those, so it no longer can.
  return (
    !appAtomRegistry.get(environmentThreadShells.anyEnvironmentHidingAtom) &&
    state !== null &&
    recentShells.get(key)?.generation === state.generation &&
    Option.exists(state.snapshot, (snapshot) => snapshot.olderSettled !== undefined) &&
    !state.removedAt.has(ref.threadId)
  );
}

// Retain a few recent rows for settled threads that leave the shell when closed.
const recentShells = new Map<string, { generation: number; shell: EnvironmentThreadShell }>();
const SHELL_SEEN_LIMIT = 4;

function noteShellSeen(key: string, generation: number, shell: EnvironmentThreadShell): void {
  recentShells.delete(key);
  recentShells.set(key, { generation, shell });
  if (recentShells.size > SHELL_SEEN_LIMIT) {
    const oldest = recentShells.keys().next();
    if (oldest.done !== true) recentShells.delete(oldest.value);
  }
}

export function readOffShellVisits(): ReadonlyMap<string, EnvironmentThreadShell> {
  const available = new Map<string, EnvironmentThreadShell>();
  for (const [key, { shell }] of recentShells) {
    const ref = scopeThreadRef(shell.environmentId, shell.id);
    if (readThreadShell(ref) === null && isThreadOpenable(ref)) available.set(key, shell);
  }
  return available;
}

/** Notes the focused thread's shell while it is open: an older settled one loses it on leaving. */
export function trackVisitedThreadShell(ref: ScopedThreadRef): () => void {
  return appAtomRegistry.subscribe(
    environmentThreadShells.threadShellAtom(ref),
    () => void isThreadOpenable(ref),
    { immediate: true },
  );
}

// The server thread each remembered draft becomes once sent. Promotion
// cleanup deletes the draft session, possibly before the next visit is
// recorded, so the ref is captured while the draft is open.
const draftVisitThreadRefs = new Map<DraftId, ScopedThreadRef>();

export function rememberDraftThreadRef(draftId: DraftId): void {
  const session = useComposerDraftStore.getState().getDraftSession(draftId);
  if (session === null) return;
  draftVisitThreadRefs.set(
    draftId,
    session.promotedTo ?? scopeThreadRef(session.environmentId, session.threadId),
  );
}

// Promotion can precede the first shell update. Coalesce the visit immediately and
// let the caller check availability against its own snapshot.
export function resolveDraftVisit(target: ThreadRouteTarget): ThreadRouteTarget | null {
  if (target.kind === "server") return target;
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(target.draftId);
  if (session !== null && session.promotedTo == null) return target;
  const threadRef =
    session?.promotedTo ??
    store.getPromotedDraftRedirect(target.draftId) ??
    draftVisitThreadRefs.get(target.draftId);
  return threadRef ? { kind: "server", threadRef } : null;
}

export function resolveVisitTarget(target: ThreadRouteTarget): ThreadRouteTarget | null {
  const visit = resolveDraftVisit(target);
  return visit?.kind === "server" && !isThreadOpenable(visit.threadRef) ? null : visit;
}

/**
 * Where snoozing or archiving the open thread takes the reader: the thread
 * visited before it (the Ctrl+Tab target), unless that one is snoozed or
 * archived too, or is among `alsoParking` (a bulk snooze in flight).
 */
export function resolveVisitTargetAfterPark(
  parked: ScopedThreadRef,
  alsoParking?: ReadonlySet<string>,
): ThreadRouteTarget | null {
  const now = new Date().toISOString();
  return threadVisitHistory.resolveTarget({ kind: "server", threadRef: parked }, (entry) => {
    const target = resolveVisitTarget(entry);
    if (target?.kind !== "server") return target;
    if (alsoParking?.has(scopedThreadKey(target.threadRef))) return null;
    const shell = readThreadShell(target.threadRef);
    return shell === null || !effectiveSnoozed(shell, { now }) ? target : null;
  });
}

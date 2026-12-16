import {
  threadVisitHistory,
  threadVisitKey,
  type ThreadVisitResolver,
} from "../../threadLastVisited";

export function readThreadVisits(resolve?: ThreadVisitResolver): readonly string[] {
  const keys = new Set<string>();
  for (const visit of threadVisitHistory.read()) {
    const target = resolve ? resolve(visit) : visit;
    if (target) keys.add(threadVisitKey(target));
  }
  return [...keys];
}

let switcherOpen = false;
const switcherOpenListeners = new Set<() => void>();

export function isRecentThreadSwitcherOpen(): boolean {
  return switcherOpen;
}

export function setRecentThreadSwitcherOpen(open: boolean): void {
  if (open === switcherOpen) return;
  switcherOpen = open;
  for (const listener of switcherOpenListeners) listener();
}

export function subscribeToRecentThreadSwitcherOpen(listener: () => void): () => void {
  switcherOpenListeners.add(listener);
  return () => switcherOpenListeners.delete(listener);
}

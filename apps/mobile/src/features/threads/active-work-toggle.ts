/** Fork: the work filters' bolt and flame toggles, the same on every thread list surface. */
export const ACTIVE_WORK_TOGGLE_LABEL = "Show only active threads";
export const RUNNING_TOGGLE_LABEL = "Show only running threads";

export function activeWorkToggleIcon(enabled: boolean) {
  return enabled ? ("bolt.fill" as const) : ("bolt" as const);
}

export function runningToggleIcon(enabled: boolean) {
  return enabled ? ("flame.fill" as const) : ("flame" as const);
}

import * as Effect from "effect/Effect";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { CustomThreadGroupRows, ServerSettings } from "@t3tools/contracts/settings";
import type { CustomThreadGroup } from "@t3tools/contracts/threadGroups";

/** Only write catalogs where placement survives decoding, including repair pushes. */
export function canSyncThreadGroups(
  capabilities:
    | Pick<ExecutionEnvironmentCapabilities, "threadCustomGroups" | "threadGroupPlacement">
    | undefined,
): boolean {
  return capabilities?.threadCustomGroups === true && capabilities.threadGroupPlacement === true;
}

/** One group system runs per environment: Labs → Thread groups switches off Thread groups (BD).
 * Stored catalogs, memberships and project defaults stay, so switching back restores them. */
export function customThreadGroupsActive(
  settings: Pick<ServerSettings, "threadGroupsEnabled"> | undefined,
): boolean {
  return settings?.threadGroupsEnabled !== true;
}

/** A thread as its environment's group mode shows it: the other system's membership is hidden. */
export function withThreadGroupMode<
  T extends { readonly group?: unknown; readonly customGroupId?: string | null | undefined },
>(thread: T, threadGroupsEnabled: boolean): T {
  if (threadGroupsEnabled)
    return thread.customGroupId == null ? thread : { ...thread, customGroupId: null };
  return thread.group ? { ...thread, group: null } : thread;
}

interface CustomThreadGroupsConfig {
  readonly environment: {
    readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "threadCustomGroups">;
  };
  readonly settings: Pick<ServerSettings, "threadGroupsEnabled">;
}

/** Whether an environment stores Thread groups (BD) membership and has them switched on. */
export function customThreadGroupsAvailable(config: CustomThreadGroupsConfig | undefined): boolean {
  return (
    config?.environment.capabilities.threadCustomGroups === true &&
    customThreadGroupsActive(config.settings)
  );
}

/** Clients show the catalog while any environment has Thread groups (BD) on. `switchedOff`
 * marks the case where Labs → Thread groups, not missing support, hides them. */
export function customThreadGroupsMode(
  configs: ReadonlyArray<CustomThreadGroupsConfig | undefined>,
): { readonly active: boolean; readonly switchedOff: boolean } {
  const active = configs.some(customThreadGroupsAvailable);
  return {
    active,
    switchedOff:
      !active &&
      configs.some((config) => config !== undefined && !customThreadGroupsActive(config.settings)),
  };
}

/** Every field but the color, in a fixed order: object key order differs between a decoded group
 * and one a client just built. */
const groupFields = (group: CustomThreadGroup) => [
  group.id,
  group.name,
  group.orderKey,
  group.aboveActive,
  group.revision,
  group.deleted,
];

/** The part of a catalog a server can hold, as a comparable string. A server without
 * `threadGroupColor` never returns colors, so comparing them would push to it forever. */
export function threadGroupsSyncSignature(
  catalog: ReadonlyArray<CustomThreadGroup>,
  capabilities: Pick<ExecutionEnvironmentCapabilities, "threadGroupColor"> | undefined,
): string {
  const colors = capabilities?.threadGroupColor === true;
  return JSON.stringify(
    catalog.map((group) => [
      ...groupFields(group),
      ...(colors ? [group.color?.revision, group.color?.value] : []),
    ]),
  );
}

function supersedes(group: CustomThreadGroup, previous: CustomThreadGroup): boolean {
  if (group.revision !== previous.revision) return group.revision > previous.revision;
  // Older clients can echo the same revision with placement stripped.
  if ((group.aboveActive === undefined) !== (previous.aboveActive === undefined))
    return group.aboveActive !== undefined;
  return JSON.stringify(groupFields(group)) > JSON.stringify(groupFields(previous));
}

function newerColor(
  left: CustomThreadGroup["color"],
  right: CustomThreadGroup["color"],
): CustomThreadGroup["color"] {
  if (left === undefined || right === undefined) return left ?? right;
  if (left.revision !== right.revision) return left.revision > right.revision ? left : right;
  return (left.value ?? "") >= (right.value ?? "") ? left : right;
}

/** Merge per group so edits on disconnected servers preserve unrelated groups.
 * Deleted entries remain in the catalog to prevent resurrection on reconnect. */
export function mergeThreadGroups(
  ...catalogs: ReadonlyArray<ReadonlyArray<CustomThreadGroup>>
): CustomThreadGroup[] {
  const groups = new Map<string, CustomThreadGroup>();
  for (const catalog of catalogs) {
    for (const group of catalog) {
      const previous = groups.get(group.id);
      if (!previous) {
        groups.set(group.id, group);
        continue;
      }
      const newer = supersedes(group, previous) ? group : previous;
      const color = newerColor(previous.color, group.color);
      groups.set(group.id, color === newer.color || !color ? newer : { ...newer, color });
    }
  }
  return [...groups.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function visibleThreadGroups(
  catalog: ReadonlyArray<CustomThreadGroup>,
): CustomThreadGroup[] {
  return catalog
    .filter((group) => !group.deleted)
    .sort(
      (a, b) =>
        Number(b.aboveActive === true) - Number(a.aboveActive === true) ||
        (a.orderKey < b.orderKey ? -1 : a.orderKey > b.orderKey ? 1 : a.id < b.id ? -1 : 1),
    );
}

/** Insert Active into the visible, sorted catalog for every client's list and editor. */
export function threadGroupSections(
  groups: readonly CustomThreadGroup[],
): Array<CustomThreadGroup | null> {
  return [
    ...groups.filter((group) => group.aboveActive === true),
    null,
    ...groups.filter((group) => group.aboveActive !== true),
  ];
}

/** Whether a group's rows are one line under the client's row setting. */
export function customThreadGroupRowsAreOneLine(
  mode: CustomThreadGroupRows,
  folded: boolean,
): boolean {
  return mode === "one-line" || (mode === "one-line-folded" && folded);
}

export function nextThreadGroupRevision(
  catalog: ReadonlyArray<CustomThreadGroup>,
  now: number,
  editId: string,
): string {
  const latest = catalog
    .flatMap((group) => [group.revision, ...(group.color ? [group.color.revision] : [])])
    .reduce((max, revision) => Math.max(max, Number(revision.split(":")[0]) || 0), 0);
  return `${String(Math.max(now, latest + 1)).padStart(16, "0")}:${editId}`;
}

export type ThreadGroupEdit = Omit<CustomThreadGroup, "revision"> & {
  /** Changes the color; null clears it. Without it the color stays. */
  readonly setColor?: string | null;
  /** The revision the edit started from, when it changes only the color. */
  readonly colorOnlyFrom?: string;
};

/** A color-only edit keeps the group's revision, so it cannot undo a rename, move or removal that
 * another client made meanwhile. */
export function stampThreadGroupEdit(edit: ThreadGroupEdit, revision: string): CustomThreadGroup {
  const { setColor, colorOnlyFrom, ...group } = edit;
  return {
    ...group,
    revision: colorOnlyFrom ?? revision,
    ...(setColor === undefined ? {} : { color: { value: setColor, revision } }),
  };
}

export function threadGroupId(
  thread: { readonly customGroupId?: string | null | undefined },
  groups: ReadonlyArray<CustomThreadGroup>,
): string | null {
  return groups.some((group) => !group.deleted && group.id === thread.customGroupId)
    ? (thread.customGroupId ?? null)
    : null;
}

/** The group a new thread starts in under project-resolved settings; null (Active) when unset or
 * deleted. Clients pass their merged catalog, since a new group may not have replicated yet. */
export function defaultThreadGroupId(
  settings: Pick<ServerSettings, "defaultThreadGroupId" | "threadGroups">,
  catalog: ReadonlyArray<CustomThreadGroup> = settings.threadGroups,
): string | null {
  return threadGroupId({ customGroupId: settings.defaultThreadGroupId }, catalog);
}

/** Retry transient replication failures twice, stopping when superseded or disconnected. */
export async function retryThreadGroupSync(
  persist: () => Promise<boolean>,
  signal: AbortSignal,
): Promise<void> {
  for (const delay of [0, 1_000, 2_000]) {
    if (signal.aborted) return;
    if (delay > 0) {
      await Effect.runPromiseExit(Effect.sleep(delay), { signal });
    }
    if (signal.aborted || (await persist())) return;
  }
}

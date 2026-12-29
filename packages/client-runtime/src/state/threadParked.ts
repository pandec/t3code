/**
 * Fork: parked threads. Parked is the indefinite snooze under its own name, so it needs no server
 * state. The rules live here; each app only draws them.
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CustomThreadGroup } from "@t3tools/contracts/threadGroups";
import { threadGroupId } from "@t3tools/shared/threadGroups";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";

import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import {
  canSnooze,
  effectiveSnoozed,
  isIndefiniteSnooze,
  type ThreadSnoozeShell,
} from "./threadSettled.ts";
import { adjacentGroupMembers } from "./threadGroups.ts";

type SnoozeMark = Pick<ThreadSnoozeShell, "snoozedUntil" | "snoozedAt">;

/** Whether a snoozed thread is parked. Callers that hold an unchecked shell use `isThreadParked`. */
export function parksThread(thread: Pick<SnoozeMark, "snoozedUntil">): boolean {
  return thread.snoozedUntil != null && isIndefiniteSnooze(thread.snoozedUntil);
}

export function isThreadParked(
  thread: ThreadSnoozeShell,
  options: { readonly now: string },
): boolean {
  return parksThread(thread) && effectiveSnoozed(thread, options);
}

/** Newest parked first. */
export function sortParkedThreads<T extends SnoozeMark>(threads: readonly T[]): T[] {
  if (threads.length < 2) return [...threads];
  return threads
    .map((thread) => ({ thread, parkedAt: Date.parse(thread.snoozedAt ?? "") || 0 }))
    .sort((left, right) => right.parkedAt - left.parkedAt)
    .map(({ thread }) => thread);
}

export interface ParkedGroupSection<T> {
  /** Null holds the parked threads without a group, which come first and get no header. */
  readonly group: CustomThreadGroup | null;
  /** The rows the list's filters leave, newest parked first. */
  readonly rows: readonly T[];
  /** Every parked thread of the group, also those a filter hides. Unpark group acts on these. */
  readonly members: readonly T[];
  /** The members their server holds as parked: a change waiting on this device is left out. */
  readonly parked: number;
  /** The group's threads in every section but Settled, parked ones included. */
  readonly total: number;
}

type Grouped = { readonly customGroupId?: string | null | undefined };
type Identified = { readonly environmentId: EnvironmentId; readonly id: ThreadId };

/** Threads, by scoped key, whose settle or snooze waits on this device for their machine. */
export function createPendingSyncThreadKeysAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly pendingSyncAtom: (environmentId: EnvironmentId) => Atom.Atom<ReadonlySet<ThreadId>>;
}) {
  return Atom.make(
    (get): ReadonlySet<string> =>
      new Set(
        [...get(input.catalogValueAtom).entries.keys()].flatMap((environmentId) =>
          [...get(input.pendingSyncAtom(environmentId))].map((threadId) =>
            scopedThreadKey(scopeThreadRef(environmentId, threadId)),
          ),
        ),
      ),
  ).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("pending-sync-thread-keys"));
}

/**
 * Parked rows by Thread groups (BD) group, in catalog order. Groups with none are left out. The
 * counts describe the whole group, so a filter never makes a split group read as all parked.
 */
export function parkedGroupSections<
  T extends ThreadSnoozeShell &
    Grouped &
    Identified & { readonly settledOverride?: "settled" | "active" | null } & Parameters<
      typeof adjacentGroupMembers
    >[0][number],
>(input: {
  readonly rows: readonly T[];
  /** Every thread a list without filters would show. */
  readonly threads: readonly T[];
  readonly groups: readonly CustomThreadGroup[];
  readonly pendingSyncKeys: ReadonlySet<string>;
  readonly now: string;
}): ParkedGroupSection<T>[] {
  const { groups, now, pendingSyncKeys } = input;
  if (input.rows.length === 0) return [];
  const rows = new Map<string | null, T[]>();
  for (const thread of sortParkedThreads(input.rows)) {
    const id = threadGroupId(thread, groups);
    const listed = rows.get(id);
    if (listed) listed.push(thread);
    else rows.set(id, [thread]);
  }
  const counts = new Map([...rows.keys()].map((id) => [id, newGroupCount<T>()] as const));
  for (const thread of input.threads) {
    const count = counts.get(threadGroupId(thread, groups));
    if (!count) continue;
    if (isThreadParked(thread, { now })) {
      count.members.push(thread);
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      if (!pendingSyncKeys.has(key)) count.parked += 1;
    } else if (thread.settledOverride === "settled" && !effectiveSnoozed(thread, { now })) {
      continue;
    }
    count.total += 1;
  }
  return [null, ...groups].flatMap((group) => {
    const id = group?.id ?? null;
    const listed = rows.get(id);
    if (!listed) return [];
    return [
      {
        ...counts.get(id)!,
        group,
        // Labs → Thread groups can be on for another machine; its groups keep their members together.
        rows: group === null ? adjacentGroupMembers(listed, true) : listed,
      },
    ];
  });
}

function newGroupCount<T>(): { members: T[]; parked: number; total: number } {
  return { members: [], parked: 0, total: 0 };
}

/** How much of a group is parked: "6 of 9", or "all 6" once nothing else of it is left. */
export function parkedGroupCountLabel(count: {
  readonly parked: number;
  readonly total: number;
}): string {
  return count.parked >= count.total ? `all ${count.parked}` : `${count.parked} of ${count.total}`;
}

/**
 * Whether a group keeps its header in the main list. An empty group keeps it as a drop target; one
 * whose threads are all elsewhere because some are parked is found under Parked instead.
 */
export function showsMainGroupHeader(count: {
  readonly listed: number;
  readonly parked: number;
}): boolean {
  return count.listed > 0 || count.parked === 0;
}

/**
 * What Park group acts on: the threads listed under the group's main-list header, folded or not.
 * Pinned threads and threads snoozed until a time or until done list elsewhere and stay there.
 */
export function parkGroupTargets<T extends Grouped>(
  activeThreads: readonly T[],
  groupId: string,
  groups: readonly CustomThreadGroup[],
): T[] {
  return activeThreads.filter((thread) => threadGroupId(thread, groups) === groupId);
}

/** Splits a Park's targets by whether each thread can be parked now. */
export function planParkThreads<T extends Parameters<typeof canSnooze>[0]>(threads: readonly T[]) {
  const park: T[] = [];
  const blocked: T[] = [];
  for (const thread of threads) (canSnooze(thread) ? park : blocked).push(thread);
  return { park, blocked };
}

/** What a Park or Unpark of several threads did to them. */
export interface ParkOutcome {
  /** Threads the action changed, those waiting on this device included. */
  readonly changed: number;
  /** Threads `canSnooze` refuses. Unpark has none. */
  readonly blocked: number;
  /** Threads whose machine refused the change or could not be reached. */
  readonly failed: number;
  /** The part of `changed` that waits on this device for its machine to reconnect. */
  readonly waiting: number;
}

/** What to tell the user when Park or Unpark did not reach every thread. Null when it did. */
export function parkOutcomeMessage(
  action: "park" | "unpark",
  outcome: ParkOutcome,
): { readonly title: string; readonly description: string; readonly failed: boolean } | null {
  const { changed, blocked, failed, waiting } = outcome;
  const left = blocked + failed;
  if (left + waiting === 0) return null;
  const threads = (count: number) => `${count} thread${count === 1 ? "" : "s"}`;
  const done = action === "park" ? "Parked" : "Unparked";
  return {
    title:
      changed === 0
        ? `Could not ${action} ${threads(left)}`
        : left === 0
          ? `${done} ${threads(changed)}`
          : `${done} ${changed} of ${threads(changed + left)}`,
    description: [
      ...(blocked > 0
        ? [`${threads(blocked)} cannot be parked yet: waiting on you, or still starting.`]
        : []),
      ...(failed > 0 ? [`${threads(failed)} could not be changed. Try again.`] : []),
      ...(waiting > 0
        ? [`${threads(waiting)} will be ${done.toLowerCase()} once the machine is back online.`]
        : []),
    ].join(" "),
    failed: left > 0,
  };
}

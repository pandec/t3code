import * as DateTime from "effect/DateTime";

import type {
  PinThreadInput,
  ReorderActiveThreadInput,
  ReorderPinnedThreadInput,
  SetThreadAutoSettleInput,
  SetThreadActiveMarkInput,
  SetThreadCustomGroupInput,
  SnoozeThreadInput,
  UnsettleThreadInput,
  UpdateThreadMetadataInput,
} from "../operations/commands.ts";
import type { ThreadShellUpdate } from "./threadCommandQueue.ts";

/** What each thread command does to the thread's shell row, shown before the server answers. */

// Until accepted, a thread with work or a question in progress stays: the server may refuse it.
export const settle: ThreadShellUpdate = (thread, now, accepted) =>
  !accepted &&
  (thread.pendingRuntimeRequest !== null ||
    ["preparing", "queued", "starting", "running", "waiting"].includes(thread.status))
    ? thread
    : {
        ...thread,
        pendingRuntimeRequest: null,
        settledOverride: "settled",
        settledAt: thread.settledOverride === "settled" ? (thread.settledAt ?? now) : now,
        unsettledAt: thread.activeOrderKey == null ? thread.unsettledAt : null,
        activeOrderKey: null,
        activeMarkedAt: null,
        activeOrderAt: null,
        pinnedAt: null,
        pinOrderKey: null,
        snoozedAt: null,
        snoozedUntil: null,
        ...(thread.snoozedUntilRunId == null ? {} : { snoozedUntilRunId: null }),
      };

export const unsettle =
  (input: Pick<UnsettleThreadInput, "reason" | "restoreUnsettledAt">): ThreadShellUpdate =>
  (thread, now) => ({
    ...thread,
    settledOverride: input.reason === "user" ? "active" : null,
    settledAt: null,
    unsettledAt:
      thread.settledOverride === "active"
        ? (thread.unsettledAt ?? null)
        : input.restoreUnsettledAt === undefined
          ? now
          : input.restoreUnsettledAt === null
            ? null
            : DateTime.makeUnsafe(input.restoreUnsettledAt),
  });

export const snooze =
  (input: Pick<SnoozeThreadInput, "snoozedUntil" | "untilDone">): ThreadShellUpdate =>
  (thread, now, accepted) =>
    (!accepted &&
      ((thread.pendingRuntimeRequest !== null &&
        (input.untilDone === true || thread.pendingRuntimeRequest.kind !== "user_input")) ||
        ["preparing", "queued", "starting"].includes(thread.status))) ||
    (input.snoozedUntil !== null &&
      !(Date.parse(input.snoozedUntil) > DateTime.toEpochMillis(now))) ||
    (input.untilDone === true && thread.latestRunId === null)
      ? thread
      : {
          ...thread,
          snoozedUntil:
            input.snoozedUntil === null ? null : DateTime.makeUnsafe(input.snoozedUntil),
          ...(input.untilDone === true
            ? { snoozedUntilRunId: thread.latestRunId }
            : thread.snoozedUntilRunId == null
              ? {}
              : { snoozedUntilRunId: null }),
          // Repeating until-done on the same run keeps its original wake boundary.
          snoozedAt:
            input.untilDone === true && thread.snoozedUntilRunId === thread.latestRunId
              ? (thread.snoozedAt ?? now)
              : now,
        };

export const unsnooze: ThreadShellUpdate = (thread) => ({
  ...thread,
  snoozedUntil: null,
  snoozedAt: null,
  ...(thread.snoozedUntilRunId == null ? {} : { snoozedUntilRunId: null }),
});

export const setAutoSettle =
  (input: Pick<SetThreadAutoSettleInput, "enabled">): ThreadShellUpdate =>
  (thread, now) => ({
    ...thread,
    autoSettleDisabledAt: input.enabled ? null : (thread.autoSettleDisabledAt ?? now),
  });

export const setActiveMark =
  (input: Pick<SetThreadActiveMarkInput, "marked">): ThreadShellUpdate =>
  (thread, now) => ({
    ...thread,
    activeMarkedAt: input.marked ? (thread.activeMarkedAt ?? now) : null,
    ...(input.marked && thread.settledOverride === "settled"
      ? { settledOverride: "active" as const, settledAt: null, unsettledAt: now }
      : {}),
  });

export const setCustomGroup =
  (input: Pick<SetThreadCustomGroupInput, "customGroupId">): ThreadShellUpdate =>
  (thread) => {
    const { customGroupId: _previous, ...rest } = thread;
    return {
      ...rest,
      ...(input.customGroupId === null ? {} : { customGroupId: input.customGroupId }),
    };
  };

export const pin =
  (input: Pick<PinThreadInput, "orderKey">): ThreadShellUpdate =>
  (thread, now) => ({
    ...thread,
    pinnedAt: thread.pinnedAt ?? now,
    pinOrderKey: thread.pinnedAt == null ? (input.orderKey ?? null) : thread.pinOrderKey,
    ...(thread.settledOverride === "settled"
      ? { settledOverride: "active" as const, settledAt: null, unsettledAt: now }
      : {}),
    snoozedUntil: null,
    snoozedAt: null,
    ...(thread.snoozedUntilRunId == null ? {} : { snoozedUntilRunId: null }),
  });

export const unpin: ThreadShellUpdate = (thread) => ({
  ...thread,
  pinnedAt: null,
  pinOrderKey: null,
});

export const reorderPin =
  (input: Pick<ReorderPinnedThreadInput, "orderKey">): ThreadShellUpdate =>
  (thread) => ({ ...thread, pinOrderKey: input.orderKey });

export const reorderActive =
  (input: Pick<ReorderActiveThreadInput, "orderKey">): ThreadShellUpdate =>
  (thread, now) => ({ ...thread, activeOrderKey: input.orderKey, activeOrderAt: now });

// Shown at once, so a composer that releases its accepted pick keeps showing it.
export const setModelSelection =
  (input: Required<Pick<UpdateThreadMetadataInput, "modelSelection">>): ThreadShellUpdate =>
  (thread) => ({ ...thread, modelSelection: input.modelSelection });

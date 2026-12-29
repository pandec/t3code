import { parkGroupTargets } from "@t3tools/client-runtime/state/thread-parked";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import type { CustomThreadGroup } from "@t3tools/contracts/threadGroups";

import { useStableCallback } from "../../lib/useStableCallback";
import type { BulkThreadListHandlers } from "./ThreadListSelectionBar";
import type { ThreadListLayout } from "./threadList";

/**
 * Fork: Park group and Unpark group. Recycled headers keep the callbacks of the render that drew
 * them, so these read the current rows when they run.
 */
export function useCustomGroupActions(input: {
  readonly layout: Pick<ThreadListLayout, "activeThreads" | "parkedGroups">;
  readonly customGroups: ReadonlyArray<CustomThreadGroup>;
  readonly actions: Pick<BulkThreadListHandlers, "snoozeThreads" | "unsnoozeThreads">;
}) {
  const { layout, customGroups, actions } = input;
  return {
    parkGroup: useStableCallback((groupId: string) => {
      void actions.snoozeThreads(
        parkGroupTargets(layout.activeThreads, groupId, customGroups),
        INDEFINITE_SNOOZE_UNTIL,
      );
    }),
    unparkGroup: useStableCallback((groupId: string) => {
      const parked = layout.parkedGroups.find(({ group }) => group.id === groupId);
      if (parked) void actions.unsnoozeThreads(parked.members);
    }),
  };
}

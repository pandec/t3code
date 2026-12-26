import { useThreadGroupCatalog } from "../../hooks/useThreadGroups";
import { moveThreadsToGroup } from "~/lib/threadGroupMove";

import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Fork: runs a thread action and says why it failed. */
export async function toastThreadActionFailure(
  title: string,
  action: Promise<AtomCommandResult<unknown, unknown>>,
): Promise<void> {
  const result = await action;
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: error instanceof Error ? error.message : "An error occurred.",
    }),
  );
}

/** Fork: the custom groups as a submenu; `customGroupIdFromMenu` reads the clicked id. */
export function customGroupMenuItem(input: {
  readonly label: string;
  readonly noGroupLabel: string;
  readonly groups: ReturnType<typeof useThreadGroupCatalog>["groups"];
  readonly disabled: boolean;
}) {
  const { label, noGroupLabel, groups, disabled } = input;
  return {
    id: "move-to-group",
    label,
    disabled,
    children: [
      { id: "custom-group:none", label: noGroupLabel, disabled },
      ...groups.map((group) => ({ id: `custom-group:${group.id}`, label: group.name, disabled })),
    ],
  };
}

export const customGroupIdFromMenu = (menuId: string): string | null =>
  menuId === "custom-group:none" ? null : menuId.slice("custom-group:".length);

/** Fork: moves the selection to a custom group and returns the keys of the threads that moved. */
export async function moveSelectionToCustomGroup(
  threads: Parameters<typeof moveThreadsToGroup>[0]["threads"],
  customGroupId: string | null,
  move: Parameters<typeof moveThreadsToGroup>[0]["move"],
) {
  const outcome = await moveThreadsToGroup({ threads, customGroupId, move });
  if (outcome.failedCount > 0) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: `Failed to move ${outcome.failedCount} thread${outcome.failedCount === 1 ? "" : "s"} to group`,
        description:
          outcome.firstError instanceof Error ? outcome.firstError.message : "An error occurred.",
      }),
    );
  }
  return outcome.movedThreadKeys;
}

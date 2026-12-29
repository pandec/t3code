import { toggleThreadGroupCollapse } from "@t3tools/client-runtime/state/thread-groups";
import type { ThreadListGroupHeading } from "@t3tools/client-runtime/state/thread-list";
import { useMemo } from "react";

import { saveMobilePreferences } from "../../state/preferences";
import {
  useCollapsedThreadGroups,
  useMobilePreferences,
  useThreadListProjectFolderPreferences,
  useThreadShelfExpansion,
  useWorkingShelfEnabled,
} from "../../state/use-mobile-preferences";
import { useThreadGroups } from "../../state/use-thread-groups";
import { useAtomCommand } from "../../state/use-atom-command";

export function useThreadListShelfPreferences() {
  const { preferences, hydrated: loaded } = useMobilePreferences();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const { expanded: snoozedShelfExpanded, toggle: toggleSnoozedShelf } =
    useThreadShelfExpansion("snoozed");
  const { expanded: settledShelfExpanded, toggle: toggleSettledShelf } =
    useThreadShelfExpansion("settled");
  const { expanded: pinnedShelfExpanded, toggle: togglePinnedShelf } =
    useThreadShelfExpansion("pinned");
  const workingShelfEnabled = useWorkingShelfEnabled();
  const { expanded: workingShelfExpanded, toggle: toggleWorkingShelf } =
    useThreadShelfExpansion("working");
  const { groups: customGroups } = useThreadGroups();
  const collapsedThreadGroups = useCollapsedThreadGroups();
  const { expanded: activeShelfExpanded, toggle: toggleActiveShelf } =
    useThreadShelfExpansion("active");
  const { boringSidebarEnabled, collapsedProjectFolderKeys, toggleProjectFolder } =
    useThreadListProjectFolderPreferences();
  const toggledGroups = preferences.threadListToggledGroups;
  const toggledGroupKeys = useMemo(() => new Set(toggledGroups ?? []), [toggledGroups]);

  const toggleThreadGroup = ({ section, group }: ThreadListGroupHeading) => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListToggledGroups: toggleThreadGroupCollapse(
          current.threadListToggledGroups ?? [],
          section,
          group.id,
        ),
      }),
    });
  };

  return {
    loaded,
    pinnedShelfExpanded,
    togglePinnedShelf,
    activeShelfExpanded,
    toggleActiveShelf,
    customGroups,
    customGroupRows: preferences.sidebarCustomGroupRows ?? "cards",
    collapsedThreadGroups,
    settledShelfExpanded,
    snoozedShelfExpanded,
    workingShelfEnabled,
    workingShelfExpanded,
    boringSidebarEnabled,
    collapsedProjectFolderKeys,
    toggledGroupKeys,
    toggleThreadGroup,
    toggleSettledShelf,
    toggleSnoozedShelf,
    toggleWorkingShelf,
    toggleProjectFolder,
  } as const;
}

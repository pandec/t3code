import type { ThreadWorkFilter } from "@t3tools/client-runtime/state/thread-active-work";
import { FlameIcon, GroupIcon, ZapIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

/** Fork: the thread groups button and the active and running filters, before upstream's project menu. */
export function SidebarHeaderExtras({
  workFilter,
  onToggleWorkFilter,
  threadGroups,
}: {
  workFilter: ThreadWorkFilter | null;
  onToggleWorkFilter: (filter: ThreadWorkFilter) => void;
  threadGroups: { readonly canEdit: boolean; readonly onOpen: () => void } | null;
}) {
  return (
    <>
      {threadGroups ? (
        <SidebarHeaderIconButton
          label="Manage Thread groups (BD)"
          tooltip="Thread groups (BD)"
          disabled={!threadGroups.canEdit}
          onClick={threadGroups.onOpen}
        >
          <GroupIcon />
        </SidebarHeaderIconButton>
      ) : null}
      <WorkFilterButton filter="active" current={workFilter} onToggle={onToggleWorkFilter} />
      <WorkFilterButton filter="running" current={workFilter} onToggle={onToggleWorkFilter} />
    </>
  );
}

function WorkFilterButton({
  filter,
  current,
  onToggle,
}: {
  filter: ThreadWorkFilter;
  current: ThreadWorkFilter | null;
  onToggle: (filter: ThreadWorkFilter) => void;
}) {
  const pressed = current === filter;
  const label = filter === "active" ? "Show only active threads" : "Show only running threads";
  const Icon = filter === "active" ? ZapIcon : FlameIcon;
  return (
    <SidebarHeaderIconButton
      label={label}
      tooltip={pressed ? "Show all threads" : label}
      aria-pressed={pressed}
      data-active={pressed}
      onClick={() => onToggle(filter)}
    >
      <Icon className={cn(pressed && "fill-current")} />
    </SidebarHeaderIconButton>
  );
}

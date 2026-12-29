import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveProjectFolderDot } from "@t3tools/client-runtime/state/thread-list";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import type { CustomThreadGroup } from "@t3tools/contracts/threadGroups";
import { ChevronDownIcon, InboxIcon } from "lucide-react";
import type { MouseEvent } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { SidebarStatusDot } from "./SidebarProjectFolderHeader";
import { ThreadGroupRail, threadGroupFill } from "./ThreadGroupRail";
import { SortableSidebarMarker } from "./SidebarListMarkers";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";

/** Fork: the built-in Active header. The inbox icon, the rule and the missing fill keep it from
 * reading as a custom group. It is a drop target even while folded. */
export function SidebarActiveGroupHeader(props: {
  count: number;
  expanded: boolean;
  isDropTarget: boolean;
  onToggle: () => void;
}) {
  return (
    <SortableSidebarMarker
      marker="active-header"
      data-testid="sidebar-active-header"
      className="mx-0.5 h-8"
    >
      <CollapsibleSectionHeader
        onClick={props.onToggle}
        expanded={props.expanded}
        tone={props.isDropTarget ? "accent" : "emphasized"}
      >
        <span className="flex items-center gap-1.5">
          <InboxIcon aria-hidden className="size-3 shrink-0" />
          <span className="block max-w-48 truncate">
            Active
            {props.expanded ? "" : ` (${props.count})`}
          </span>
        </span>
      </CollapsibleSectionHeader>
    </SortableSidebarMarker>
  );
}

/** Fork: opens a group header's menu at the pointer, or at the header for the keyboard. */
type OpenGroupMenu = (position: { x: number; y: number }, source: ContextMenuSource) => void;

function groupMenuHandler(onMenu: OpenGroupMenu) {
  return (event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    const bounds = event.currentTarget.getBoundingClientRect();
    onMenu(
      event.clientX === 0 && event.clientY === 0
        ? { x: bounds.left, y: bounds.bottom }
        : { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
  };
}

/** Fork: a custom group's header, the strongest element of its block. It is a drop target even
 * while folded; a context click opens its menu. */
export function SidebarCustomGroupHeader(props: {
  group: CustomThreadGroup;
  /** Every thread of the group, whether or not the fold lists it. */
  threads: readonly EnvironmentThreadShell[];
  expanded: boolean;
  isDropTarget: boolean;
  onToggle: () => void;
  onMenu: OpenGroupMenu;
}) {
  const { group } = props;
  const color = group.color?.value ?? null;
  const fill = threadGroupFill(color);
  return (
    // The gap above is padding: the drag preview sums row heights and ignores margins.
    <SortableSidebarMarker marker={`custom-group:${group.id}`} className="h-9 pt-1">
      <button
        type="button"
        data-testid="sidebar-custom-group-header"
        aria-expanded={props.expanded}
        onClick={props.onToggle}
        onContextMenu={groupMenuHandler(props.onMenu)}
        className={cn(
          "relative flex size-full cursor-pointer items-center gap-2 overflow-hidden rounded-md ps-3 pe-2 text-left text-sm font-semibold text-sidebar-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          fill.className,
          props.isDropTarget && "ring-1 ring-inset ring-primary",
        )}
        style={fill.style}
      >
        <ThreadGroupRail color={color} className="inset-y-0 start-0 w-0.75" />
        <span className="min-w-0 flex-1 truncate" dir={textDirection(group.name)}>
          {group.name}
        </span>
        {props.expanded ? null : (
          <SidebarStatusDot threads={props.threads} resolveDot={resolveProjectFolderDot} />
        )}
        <span className="shrink-0 text-xs font-normal text-sidebar-foreground/70 tabular-nums">
          {props.threads.length}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-foreground/70 transition-transform",
            !props.expanded && "-rotate-90",
          )}
        />
      </button>
    </SortableSidebarMarker>
  );
}

/** Fork: a custom group's header inside Parked: the same color and rail as in the main list, but
 * without the fill, so the shelf stays in the background. It takes no drops. */
export function SidebarParkedGroupHeader(props: {
  group: CustomThreadGroup;
  /** How much of the group is parked. */
  countLabel: string;
  expanded: boolean;
  onToggle: () => void;
  onMenu: OpenGroupMenu;
}) {
  const { group } = props;
  const color = group.color?.value ?? null;
  const fill = threadGroupFill(color, true);
  return (
    <SortableSidebarMarker marker={`parked-group:${group.id}`} className="h-9 pt-1">
      <button
        type="button"
        data-testid="sidebar-parked-group-header"
        data-sidebar-row={parkedGroupRowId(group.id)}
        data-sidebar-parent="shelf:parked"
        aria-expanded={props.expanded}
        onClick={props.onToggle}
        onContextMenu={groupMenuHandler(props.onMenu)}
        className={cn(
          "relative flex size-full cursor-pointer items-center gap-2 overflow-hidden rounded-md ps-3 pe-2 text-left text-sm font-medium text-sidebar-foreground/75 outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          fill.className,
        )}
        style={fill.style}
      >
        <ThreadGroupRail color={color} className="inset-y-0 start-0 w-0.75 opacity-60" />
        <span className="min-w-0 flex-1 truncate" dir={textDirection(group.name)}>
          {group.name}
        </span>
        <span className="shrink-0 text-xs font-normal text-sidebar-foreground/60 tabular-nums">
          {props.countLabel}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-foreground/60 transition-transform",
            !props.expanded && "-rotate-90",
          )}
        />
      </button>
    </SortableSidebarMarker>
  );
}

/** The sidebar tree row of a group header inside Parked; its thread rows name it as their parent. */
export function parkedGroupRowId(groupId: string) {
  return `parked-group:${groupId}`;
}

/** Fork: Pinned has a header that folds it. */
export function SidebarPinnedShelfHeader(props: {
  count: number;
  expanded: boolean;
  isDropTarget: boolean;
  onToggle: () => void;
}) {
  return (
    <li data-thread-selection-safe className="list-none">
      <button
        type="button"
        onClick={props.onToggle}
        aria-expanded={props.expanded}
        data-testid="sidebar-pinned-shelf-toggle"
        // No mt-3, unlike the sibling shelf headers: this
        // one leads the list (only the draft block can sit
        // above it, and it brings its own spacing).
        className="mb-1 flex w-full cursor-pointer items-center gap-2 px-2.5 text-left"
      >
        <span
          className={cn(
            "text-xs font-medium",
            props.isDropTarget ? "text-primary" : "text-muted-foreground/50",
          )}
        >
          {props.expanded ? "Pinned" : `Pinned (${props.count})`}
        </span>
        <span className="h-px flex-1 bg-sidebar-border/60" />
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 text-muted-foreground/50 transition-transform",
            props.expanded && "rotate-180",
          )}
        />
      </button>
    </li>
  );
}

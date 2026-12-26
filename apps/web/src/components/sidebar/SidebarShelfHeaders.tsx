import { ChevronDownIcon, InboxIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { SortableSidebarMarker } from "./SidebarListMarkers";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";

// Fork: a custom group's header, or the built-in Active header. It is a drop
// target even while folded; a context click opens the group editor. Active
// carries an inbox icon and a stronger neutral tone so it never reads as a
// custom group.
export function SidebarCustomGroupHeader(props: {
  marker: `custom-group:${string}` | "active-header";
  label: string;
  count: number;
  expanded: boolean;
  dragging: boolean;
  isDropTarget: boolean;
  onToggle: () => void;
  onManage: (() => void) | undefined;
}) {
  const { onManage } = props;
  const isActive = props.marker === "active-header";
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={isActive ? "sidebar-active-header" : undefined}
      className="mx-0.5 h-8"
    >
      <CollapsibleSectionHeader
        onClick={props.onToggle}
        onContextMenu={
          onManage
            ? (event) => {
                event.preventDefault();
                onManage();
              }
            : undefined
        }
        expanded={props.expanded}
        tone={props.isDropTarget ? "accent" : props.dragging || isActive ? "emphasized" : "muted"}
      >
        <span className="flex items-center gap-1.5">
          {isActive ? <InboxIcon aria-hidden className="size-3 shrink-0" /> : null}
          <span className="block max-w-48 truncate">
            {props.label}
            {props.expanded ? "" : ` (${props.count})`}
          </span>
        </span>
      </CollapsibleSectionHeader>
    </SortableSidebarMarker>
  );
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

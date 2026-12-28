import { createPortal } from "react-dom";
import {
  resolveTimelineMinimapAriaLabel,
  resolveTimelineMinimapItemIndexFromPointer,
  resolveTimelineMinimapScrollOffset,
  resolveTimelineMinimapSpacing,
  resolveTimelineMinimapStripTop,
  resolveTimelineMinimapTooltipTranslate,
  type TimelineMinimapItem,
} from "./MessagesTimeline.minimap";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  memo,
  useImperativeHandle,
  useRef,
  useState,
  type ComponentProps,
  type SyntheticEvent,
  type MouseEvent,
  type Ref,
} from "react";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { Button } from "../ui/button";
import {
  resolveTimelineMinimapHasPersistentGutter,
  resolveTimelineMinimapHeightStyle,
  TIMELINE_MINIMAP_MIN_ITEMS,
} from "./MessagesTimeline.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { cn } from "~/lib/utils";
import { observeResize } from "~/lib/observeResize";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";

// A release outside the window can skip `mouseup`, so the next button-free
// `mousemove` also counts.
function onMouseButtonsReleased(target: HTMLElement, onRelease: () => void): () => void {
  const view = target.ownerDocument.defaultView ?? window;
  const check = (event: globalThis.MouseEvent) => {
    if (event.buttons !== 0) return;
    stop();
    onRelease();
  };
  const stop = () => {
    view.removeEventListener("mouseup", check);
    view.removeEventListener("mousemove", check);
  };
  view.addEventListener("mouseup", check);
  view.addEventListener("mousemove", check);
  return stop;
}

type MinimapControl = "rail" | "previous" | "next";

export const TimelineMinimap = memo(function TimelineMinimap({
  ref,
  gutter,
  items,
  pinnedIds,
  side,
  stripMap,
  testId,
  timestampFormat,
  scrollNode,
  onSelect,
}: {
  gutter: number;
  ref: Ref<{
    setAnchorIndex(index: number | null): void;
    setCurrentIndex(index: number | null): void;
    setAtEnd(atEnd: boolean): void;
    step(direction: "previous" | "next"): boolean;
  }>;
  items: ReadonlyArray<TimelineMinimapItem>;
  pinnedIds: ReadonlyArray<string>;
  side: "left" | "right";
  stripMap: Map<string, HTMLSpanElement>;
  testId: string;
  timestampFormat: TimestampFormat;
  scrollNode: HTMLElement;
  onSelect: (item: TimelineMinimapItem) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const pinnedIdSet = new Set(pinnedIds);
  // Owned here, not by the timeline, so scroll and streaming re-render only the minimap.
  const [anchorIndex, setAnchorIndex] = useState<number | null>(null);
  const [currentIndex, setCurrentIndex] = useState<number | null>(null);
  const [atEnd, setAtEnd] = useState(false);
  const pressedOnStripRef = useRef(false);
  const [passThrough, setPassThrough] = useState(false);
  // The painted layer is not a descendant of the hit targets, so CSS :hover and :focus can't reach it.
  const [hoveredControl, setHoveredControl] = useState<MinimapControl | null>(null);
  const [focus, setFocus] = useState<{ control: MinimapControl; visible: boolean } | null>(null);
  const trackControl = (control: MinimapControl) => {
    const updateFocus = (event: SyntheticEvent<HTMLElement>) =>
      setFocus({
        control,
        visible: event.currentTarget.matches(":focus-visible, :has(:focus-visible)"),
      });
    return {
      onMouseEnter: () => setHoveredControl(control),
      onMouseLeave: () => setHoveredControl(null),
      onFocus: updateFocus,
      // A key press makes a mouse-focused control :focus-visible without another focus event.
      onKeyDown: updateFocus,
      onBlur: () => setFocus(null),
    };
  };

  const [keyboardNavigating, setKeyboardNavigating] = useState(false);
  const [railHeight, setRailHeight] = useState(0);
  const [railRef] = useState(() => (node: HTMLDivElement | null) => {
    if (!node) return;
    setRailHeight(node.getBoundingClientRect().height);
    return observeResize(node, ([entry]) => {
      if (entry) setRailHeight(entry.contentRect.height);
    });
  });

  const resolvedActiveIndex =
    activeIndex !== null && activeIndex < items.length ? activeIndex : null;
  const activeItem = resolvedActiveIndex === null ? null : (items[resolvedActiveIndex] ?? null);
  const hasPersistentGutter = resolveTimelineMinimapHasPersistentGutter(gutter);
  // The arrows fit at 46px, even when the rail still needs hover to appear.
  const hasNavigationRoom = gutter >= 46;
  const navigationInteractive = hasNavigationRoom && !passThrough;
  const activeTooltipTranslate =
    resolvedActiveIndex === null
      ? "-50%"
      : resolveTimelineMinimapTooltipTranslate(resolvedActiveIndex, items.length);
  const resolvedCurrentIndex =
    currentIndex !== null && currentIndex >= 0 && currentIndex < items.length ? currentIndex : null;
  const spacing = resolveTimelineMinimapSpacing(items.length, railHeight);
  // Pointer hover must not move the rail under the cursor; only keyboard focus leads it.
  const readingScrollOffset = resolveTimelineMinimapScrollOffset({
    anchorIndex,
    itemCount: items.length,
    railHeight,
    spacing,
  });
  const scrollOffset =
    keyboardNavigating && resolvedActiveIndex !== null
      ? resolveTimelineMinimapScrollOffset({
          anchorIndex: resolvedActiveIndex,
          itemCount: items.length,
          railHeight,
          spacing,
        })
      : readingScrollOffset;
  const maxScrollOffset = resolveTimelineMinimapScrollOffset({
    anchorIndex: null,
    itemCount: items.length,
    railHeight,
    spacing,
  });
  const railFadeMask =
    maxScrollOffset > 0
      ? `linear-gradient(to bottom, ${scrollOffset > 0 ? "transparent, black 1rem" : "black"}, ${
          scrollOffset < maxScrollOffset ? "black calc(100% - 1rem), transparent" : "black"
        })`
      : undefined;
  const previousItem =
    resolvedCurrentIndex === null ? null : (items[resolvedCurrentIndex - 1] ?? null);
  const nextItem =
    resolvedCurrentIndex === null || atEnd ? null : (items[resolvedCurrentIndex + 1] ?? null);

  // A focused button that becomes disabled loses focus without a blur event.
  if (
    (focus?.control === "previous" && previousItem === null) ||
    (focus?.control === "next" && nextItem === null)
  ) {
    setFocus(null);
  }
  useImperativeHandle(ref, () => ({
    setAnchorIndex,
    setCurrentIndex,
    setAtEnd,
    step: (direction) => {
      const item = direction === "previous" ? previousItem : nextItem;
      if (item) onSelect(item);
      return item !== null;
    },
  }));

  const resolveActiveIndexFromPointer = (
    event: MouseEvent<HTMLElement>,
    offset: number = scrollOffset,
  ) => {
    return resolveTimelineMinimapItemIndexFromPointer({
      itemCount: items.length,
      railTop: event.currentTarget.getBoundingClientRect().top,
      scrollOffset: offset,
      spacing,
      pointerY: event.clientY,
    });
  };

  const moveActiveIndex = (delta: number) => {
    setActiveIndex((current) => {
      const base = current ?? resolvedCurrentIndex ?? 0;
      return Math.max(0, Math.min(items.length - 1, base + delta));
    });
  };

  if (items.length < TIMELINE_MINIMAP_MIN_ITEMS) {
    return null;
  }

  const railControl = trackControl("rail");
  const gridClassName = cn(
    "grid h-full w-full grid-rows-[minmax(0,1fr)] items-center select-none",
    hasNavigationRoom &&
      (side === "left"
        ? "grid-cols-[minmax(0,max-content)_minmax(1rem,1fr)]"
        : "grid-cols-[minmax(1rem,1fr)_minmax(0,max-content)]"),
  );
  const spacer = hasNavigationRoom ? (
    <span
      className={
        side === "left"
          ? cn(
              "pl-(--workspace-gutter-start) [[data-panel-animations=true]_&]:motion-safe:transition-[padding-left] [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-out",
              COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
            )
          : "order-last pr-(--workspace-gutter-end)"
      }
    />
  ) : null;
  const railClassName = cn(
    "relative max-h-full w-full",
    side === "right" && "justify-self-end",
    hasNavigationRoom ? "max-w-10" : "max-w-2",
  );
  const railStyle = { height: resolveTimelineMinimapHeightStyle(items.length) };
  const hitArea = (
    <div
      className={cn(
        "pointer-events-none absolute bottom-0 h-[calc(100cqh+var(--chat-header-height,0px))]",
        side === "left"
          ? "left-[calc(50%-var(--chat-viewport-width)/2+(var(--chat-lane-inset-end,0px)-var(--chat-lane-inset-start,0px))/2)]"
          : "right-[calc(50%-var(--chat-viewport-width)/2+(var(--chat-lane-inset-start,0px)-var(--chat-lane-inset-end,0px))/2)]",
        !hasPersistentGutter && "hidden [@media(pointer:fine)]:block",
      )}
      data-minimap-side={side}
      data-testid={testId}
      style={{ width: gutter }}
      data-persistent-gutter={hasPersistentGutter ? "true" : "false"}
    >
      <div className={gridClassName}>
        {spacer}
        <div
          className={cn(
            railClassName,
            gutter > 0 && !passThrough ? "pointer-events-auto" : "pointer-events-none",
          )}
          ref={railRef}
          onMouseDown={(event) => {
            if (pressedOnStripRef.current) return;
            pressedOnStripRef.current = true;
            onMouseButtonsReleased(event.currentTarget, () => {
              pressedOnStripRef.current = false;
            });
          }}
          onMouseMove={(event) => {
            if (event.buttons === 0 || pressedOnStripRef.current || passThrough) return;
            setPassThrough(true);
            onMouseButtonsReleased(event.currentTarget, () => setPassThrough(false));
          }}
          style={railStyle}
        >
          {side === "left" ? (
            <TimelineMinimapNavigationButton
              direction="previous"
              controlProps={trackControl("previous")}
              disabled={previousItem === null}
              interactive={navigationInteractive}
              onClick={() => {
                if (previousItem) onSelect(previousItem);
              }}
            />
          ) : null}
          <button
            aria-label={resolveTimelineMinimapAriaLabel({
              activeIndex: resolvedActiveIndex,
              itemCount: items.length,
              primaryText: activeItem?.primaryText ?? null,
              side,
            })}
            className="absolute inset-y-0 left-0 w-full cursor-pointer bg-transparent before:absolute before:inset-x-0 before:-inset-y-1 before:content-[''] focus-visible:outline-none"
            onBlur={() => {
              railControl.onBlur();
              setActiveIndex(null);
              setKeyboardNavigating(false);
            }}
            onClick={(event) => {
              const withoutPointer = event.detail === 0;
              const nextIndex = withoutPointer
                ? (resolvedActiveIndex ?? resolvedCurrentIndex ?? anchorIndex ?? 0)
                : resolveActiveIndexFromPointer(event);
              const selectedItem = nextIndex === null ? null : (items[nextIndex] ?? null);
              if (selectedItem) {
                onSelect(selectedItem);
              }
              if (!withoutPointer) event.currentTarget.blur();
            }}
            onFocus={(event) => {
              railControl.onFocus(event);
              setActiveIndex((current) => current ?? resolvedCurrentIndex ?? anchorIndex ?? 0);
            }}
            // Capture so Escape dismisses the preview before embedded side-chat bubble listeners.
            onKeyDownCapture={(event) => {
              if (event.key !== "Escape" || activeItem === null || event.defaultPrevented) return;
              if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
              event.preventDefault();
              event.stopPropagation();
              setActiveIndex(null);
            }}
            onKeyDown={(event) => {
              railControl.onKeyDown(event);
              if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
                setKeyboardNavigating(true);
              }
              if (event.key === "ArrowDown") {
                event.preventDefault();
                moveActiveIndex(1);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                moveActiveIndex(-1);
              } else if (event.key === "Home") {
                event.preventDefault();
                setActiveIndex(0);
              } else if (event.key === "End") {
                event.preventDefault();
                setActiveIndex(items.length - 1);
              }
            }}
            onMouseEnter={railControl.onMouseEnter}
            onMouseLeave={() => {
              railControl.onMouseLeave();
              setActiveIndex(null);
            }}
            onMouseMove={(event) => {
              if (event.buttons !== 0 && !pressedOnStripRef.current) return;
              // The pointer ends keyboard leading, so hit-test against the reading offset it restores.
              setKeyboardNavigating(false);
              setActiveIndex(resolveActiveIndexFromPointer(event, readingScrollOffset));
            }}
            onMouseDown={(event) => event.preventDefault()}
            type="button"
          />
          {side === "left" ? (
            <TimelineMinimapNavigationButton
              direction="next"
              controlProps={trackControl("next")}
              disabled={nextItem === null}
              interactive={navigationInteractive}
              onClick={() => {
                if (nextItem) onSelect(nextItem);
              }}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
  return (
    <>
      {createPortal(
        <div
          data-timeline-minimap-portal
          className="pointer-events-none visible sticky bottom-0 z-40 h-0"
        >
          {hitArea}
        </div>,
        scrollNode,
      )}
      {/* macOS scroll bounce moves the hit targets with the messages. Paint both rails outside. */}
      <div
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute bottom-0 top-[calc(-1*var(--chat-header-height,0px))] z-40 select-none",
          side === "left" ? "left-0" : "right-0",
          !hasPersistentGutter &&
            "hidden transition-opacity duration-150 [@media(pointer:fine)]:block",
          !hasPersistentGutter && hoveredControl === null && focus === null && "opacity-0",
        )}
        style={{ width: gutter }}
      >
        <div className={gridClassName}>
          {spacer}
          <div className={railClassName} style={railStyle}>
            {focus?.control === "rail" && focus.visible ? (
              <span className="absolute inset-0 ring-2 ring-inset ring-ring/70" />
            ) : null}
            {side === "left" &&
              (["previous", "next"] as const).map((direction) => (
                <TimelineMinimapNavigationIcon
                  key={direction}
                  direction={direction}
                  disabled={(direction === "previous" ? previousItem : nextItem) === null}
                  hovered={hoveredControl === direction}
                  focused={focus?.control === direction}
                  focusVisible={focus?.control === direction && focus.visible}
                />
              ))}
            <div
              className="absolute -inset-y-1 inset-x-0 overflow-y-clip"
              style={{ maskImage: railFadeMask }}
            >
              <div
                className="absolute inset-x-0 top-1"
                style={{ transform: `translateY(${-scrollOffset}px)` }}
              >
                {items.map((item, index) => {
                  const activeDistance =
                    resolvedActiveIndex === null ? null : Math.abs(index - resolvedActiveIndex);
                  const pinned = pinnedIdSet.has(item.id);
                  return (
                    // Compositor-friendly on purpose: in-view state and the hover
                    // fisheye animate constantly (every scroll tick and streaming
                    // update flips a band of strips), so the strip animates only
                    // transform and opacity.
                    <span
                      aria-hidden="true"
                      className={cn(
                        "pointer-events-none absolute h-0.5 w-6 -translate-y-1/2 rounded-full transition-transform duration-150 after:absolute after:inset-0 after:rounded-full after:opacity-0 after:transition-opacity after:duration-150 data-[in-view=true]:after:opacity-100",
                        hasNavigationRoom && "max-w-full",
                        side === "left" ? "left-0 origin-left" : "right-0 origin-right",
                        pinned
                          ? activeDistance === 0
                            ? "bg-warning-foreground"
                            : "bg-warning-foreground/60"
                          : item.fromAgent
                            ? activeDistance === 0
                              ? "bg-info-foreground"
                              : "bg-info-foreground/45"
                            : activeDistance === 0
                              ? "bg-muted-foreground/60"
                              : "bg-muted-foreground/25",
                        pinned
                          ? "after:bg-warning-foreground"
                          : item.fromAgent
                            ? "after:bg-info-foreground"
                            : "after:bg-foreground/55",
                        activeDistance === 0
                          ? "scale-x-100"
                          : activeDistance === 1
                            ? "scale-x-[0.667]"
                            : activeDistance === 2
                              ? "scale-x-[0.417]"
                              : "scale-x-[0.333]",
                      )}
                      data-in-view="false"
                      data-minimap-strip
                      key={item.id}
                      ref={(node) => {
                        if (!node) return;
                        stripMap.set(item.id, node);
                        return () => {
                          if (stripMap.get(item.id) === node) stripMap.delete(item.id);
                        };
                      }}
                      style={{ top: resolveTimelineMinimapStripTop(index, spacing) }}
                    />
                  );
                })}
              </div>
            </div>
            {activeItem ? (
              // Display-only: it overlaps the message column, and the strip keeps tracking beneath it.
              <span
                className={cn(
                  "pointer-events-none absolute w-80",
                  side === "left" ? "left-8" : "right-8",
                )}
                style={{
                  top:
                    resolveTimelineMinimapStripTop(resolvedActiveIndex ?? 0, spacing) -
                    scrollOffset,
                  transform: `translateY(${activeTooltipTranslate})`,
                }}
              >
                <span className="block rounded-xl border bg-popover p-3 text-left text-popover-foreground shadow-xl shadow-black/25">
                  <span className="mb-1 block text-muted-foreground text-xs leading-4">
                    {activeItem.fromAgent ? "From an agent · " : null}
                    {formatDayAwareTimestamp(
                      activeItem.timestamp,
                      timestampFormat,
                      undefined,
                      undefined,
                      m,
                    )}
                  </span>
                  <span
                    dir="auto"
                    className="block max-w-full truncate text-sm font-medium leading-5"
                  >
                    {activeItem.primaryText ??
                      (side === "left" ? gt`User message` : "Agent response")}
                  </span>
                  {activeItem.secondaryText ? (
                    <span
                      dir="auto"
                      className="mt-1 line-clamp-3 max-h-[3.75rem] text-muted-foreground text-sm leading-5"
                    >
                      {activeItem.secondaryText}
                    </span>
                  ) : null}
                </span>
              </span>
            ) : null}
          </div>
        </div>
      </div>
    </>
  );
});

const NAVIGATION_PLACEMENT = {
  previous: "absolute left-1 z-10 inline-flex -translate-x-1/2 bottom-[calc(100%+6px)]",
  next: "absolute left-1 z-10 inline-flex -translate-x-1/2 top-[calc(100%+6px)]",
};

/** The invisible hit target; `TimelineMinimapNavigationIcon` paints it. */
function TimelineMinimapNavigationButton({
  direction,
  disabled,
  interactive,
  controlProps,
  onClick,
}: {
  direction: "previous" | "next";
  disabled: boolean;
  interactive: boolean;
  controlProps: ComponentProps<"span">;
  onClick: () => void;
}) {
  const gt = useGT();
  const previous = direction === "previous";
  const label = previous ? gt`Previous turn` : gt`Next turn`;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            {...controlProps}
            className={cn(
              NAVIGATION_PLACEMENT[direction],
              "opacity-0",
              interactive ? "pointer-events-auto" : "pointer-events-none",
            )}
          />
        }
      >
        <Button
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
          size="icon-micro"
          type="button"
          variant="ghost-muted"
        />
      </TooltipTrigger>
      <TooltipPopup side={previous ? "top" : "bottom"}>{label}</TooltipPopup>
    </Tooltip>
  );
}

function TimelineMinimapNavigationIcon({
  direction,
  disabled,
  hovered,
  focused,
  focusVisible,
}: {
  direction: "previous" | "next";
  disabled: boolean;
  hovered: boolean;
  focused: boolean;
  focusVisible: boolean;
}) {
  const Icon = direction === "previous" ? ChevronUpIcon : ChevronDownIcon;
  return (
    <span
      aria-hidden="true"
      className={cn(
        NAVIGATION_PLACEMENT[direction],
        "rounded-sm transition-opacity duration-150",
        focusVisible && "ring-2 ring-inset ring-ring",
        hovered || focused ? "opacity-100" : "opacity-0",
      )}
      data-minimap-navigation-icon={direction}
    >
      <Button
        aria-disabled={disabled}
        data-pressed={hovered && !disabled ? "" : undefined}
        render={<span />}
        size="icon-micro"
        variant="ghost-muted"
      >
        <Icon className="size-4 text-foreground/90" />
      </Button>
    </span>
  );
}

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
import { memo, useImperativeHandle, useRef, useState, type MouseEvent, type Ref } from "react";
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

  const minimap = (
    <div
      className={cn(
        "pointer-events-none absolute bottom-0 h-[calc(100cqh+var(--chat-header-height,0px))]",
        side === "left"
          ? "left-[calc(50%-var(--chat-viewport-width)/2+(var(--chat-lane-inset-end,0px)-var(--chat-lane-inset-start,0px))/2)]"
          : "right-[calc(50%-var(--chat-viewport-width)/2+(var(--chat-lane-inset-start,0px)-var(--chat-lane-inset-end,0px))/2)]",
        hasPersistentGutter
          ? "opacity-100"
          : "hidden opacity-0 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100 [@media(pointer:fine)]:block",
      )}
      data-minimap-side={side}
      data-testid={testId}
      style={{ width: gutter }}
      data-persistent-gutter={hasPersistentGutter ? "true" : "false"}
    >
      <div
        className={cn(
          "grid h-full w-full grid-rows-[minmax(0,1fr)] items-center select-none",
          hasNavigationRoom &&
            (side === "left"
              ? "grid-cols-[minmax(0,max-content)_minmax(1rem,1fr)]"
              : "grid-cols-[minmax(1rem,1fr)_minmax(0,max-content)]"),
        )}
      >
        {hasNavigationRoom ? (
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
        ) : null}
        <div
          className={cn(
            "relative max-h-full w-full",
            side === "right" && "justify-self-end",
            hasNavigationRoom ? "max-w-10" : "max-w-2",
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
          style={{ height: resolveTimelineMinimapHeightStyle(items.length) }}
        >
          {side === "left" ? (
            <TimelineMinimapNavigationButton
              direction="previous"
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
            className="absolute inset-y-0 left-0 w-full cursor-pointer bg-transparent before:absolute before:inset-x-0 before:-inset-y-1 before:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
            onBlur={() => {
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
            onFocus={() =>
              setActiveIndex((current) => current ?? resolvedCurrentIndex ?? anchorIndex ?? 0)
            }
            // Capture so Escape dismisses the preview before embedded side-chat bubble listeners.
            onKeyDownCapture={(event) => {
              if (event.key !== "Escape" || activeItem === null || event.defaultPrevented) return;
              if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
              event.preventDefault();
              event.stopPropagation();
              setActiveIndex(null);
            }}
            onKeyDown={(event) => {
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
            onMouseLeave={() => setActiveIndex(null)}
            onMouseMove={(event) => {
              if (event.buttons !== 0 && !pressedOnStripRef.current) return;
              // The pointer ends keyboard leading, so hit-test against the reading offset it restores.
              setKeyboardNavigating(false);
              setActiveIndex(resolveActiveIndexFromPointer(event, readingScrollOffset));
            }}
            onMouseDown={(event) => event.preventDefault()}
            type="button"
          >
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
                  <span className="block max-w-full overflow-hidden text-ellipsis whitespace-nowrap text-sm font-medium leading-5">
                    {activeItem.primaryText ??
                      (side === "left" ? gt`User message` : "Agent response")}
                  </span>
                  {activeItem.secondaryText ? (
                    <span
                      className="mt-1 max-h-[3.75rem] overflow-hidden text-muted-foreground text-sm leading-5"
                      style={{
                        display: "-webkit-box",
                        WebkitBoxOrient: "vertical",
                        WebkitLineClamp: 3,
                      }}
                    >
                      {activeItem.secondaryText}
                    </span>
                  ) : null}
                </span>
              </span>
            ) : null}
          </button>
          {side === "left" ? (
            <TimelineMinimapNavigationButton
              direction="next"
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
  return createPortal(
    <div className="pointer-events-none visible sticky bottom-0 z-40 h-0">{minimap}</div>,
    scrollNode,
  );
});

function TimelineMinimapNavigationButton({
  direction,
  disabled,
  interactive,
  onClick,
}: {
  direction: "previous" | "next";
  disabled: boolean;
  interactive: boolean;
  onClick: () => void;
}) {
  const gt = useGT();
  const previous = direction === "previous";
  const label = previous ? gt`Previous turn` : gt`Next turn`;
  const Icon = previous ? ChevronUpIcon : ChevronDownIcon;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className={cn(
              "absolute left-1 z-10 inline-flex -translate-x-1/2 opacity-0 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100",
              interactive ? "pointer-events-auto" : "pointer-events-none",
              previous ? "bottom-[calc(100%+6px)]" : "top-[calc(100%+6px)]",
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
        >
          <Icon className="size-4 text-foreground/90" />
        </Button>
      </TooltipTrigger>
      <TooltipPopup side={previous ? "top" : "bottom"}>{label}</TooltipPopup>
    </Tooltip>
  );
}

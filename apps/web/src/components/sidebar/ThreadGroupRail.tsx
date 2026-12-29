import { threadGroupAccent } from "@t3tools/client-runtime/thread-group-color";
import type { CSSProperties } from "react";

import { cn } from "~/lib/utils";

const styles = new Map<string, CSSProperties>();

/** A group's color as variables. Cached, so every row of a group shares one style object. */
function threadGroupColorStyle(color: string): CSSProperties {
  let style = styles.get(color);
  if (style === undefined) {
    const { light, dark } = threadGroupAccent(color);
    const accent = `light-dark(${light}, ${dark})`;
    style = {
      "--thread-group-rail": accent,
      "--thread-group-fill": `color-mix(in srgb, ${accent} 18%, transparent)`,
      "--thread-group-fill-hover": `color-mix(in srgb, ${accent} 26%, transparent)`,
    } as CSSProperties;
    styles.set(color, style);
  }
  return style;
}

/** Fork: a Thread groups (BD) header's fill. Null is a group without a color. `quiet` shows it on
 * hover only, for a group inside Parked. */
export function threadGroupFill(color: string | null, quiet = false) {
  if (quiet)
    return color === null
      ? { className: "hover:bg-sidebar-foreground/8", style: undefined }
      : { className: "hover:bg-(--thread-group-fill)", style: threadGroupColorStyle(color) };
  return color === null
    ? { className: "bg-sidebar-foreground/8 hover:bg-sidebar-foreground/12", style: undefined }
    : {
        className: "bg-(--thread-group-fill) hover:bg-(--thread-group-fill-hover)",
        style: threadGroupColorStyle(color),
      };
}

/** Fork: the strip that marks a header and its rows as one group. */
export function ThreadGroupRail(props: { color: string | null; className: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "pointer-events-none absolute",
        props.color === null ? "bg-sidebar-foreground/30" : "bg-(--thread-group-rail)",
        props.className,
      )}
      style={props.color === null ? undefined : threadGroupColorStyle(props.color)}
    />
  );
}

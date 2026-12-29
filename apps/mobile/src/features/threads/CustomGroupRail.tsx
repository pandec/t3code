import { threadGroupAccent } from "@t3tools/client-runtime/thread-group-color";
import type { ReactNode } from "react";
import { Platform, View } from "react-native";

import { useControlTheme } from "../../components/ui/useControlTheme";
import { cn } from "../../lib/cn";

/** Where a Thread groups (BD) header starts: in line with the sidebar's rounded rows, or inset on
 * the edge-to-edge compact list. */
export function customGroupInset(pane: "screen" | "sidebar" | undefined): number {
  if (pane !== "sidebar") return 12;
  return Platform.OS === "android" ? 8 : 0;
}

/** The group's color as this theme can show it; null is a group without a color. */
export function useCustomGroupAccent(color: string | null): string | null {
  const { colorScheme } = useControlTheme();
  return color === null
    ? null
    : threadGroupAccent(color)[colorScheme === "dark" ? "dark" : "light"];
}

/** Indents a row under its group's header and draws the header's rail beside it. */
export function CustomGroupRowFrame(props: {
  readonly color: string | null;
  /** Inside Parked, whose groups stay in the background. */
  readonly quiet?: boolean;
  readonly pane?: "screen" | "sidebar" | undefined;
  readonly children: ReactNode;
}) {
  const accent = useCustomGroupAccent(props.color);
  return (
    // The rail sits in this padding, clear of the row's own fill.
    <View style={{ paddingLeft: props.pane === "sidebar" ? 10 : 20 }}>
      <View
        pointerEvents="none"
        className={cn(
          "absolute inset-y-0 w-0.5",
          accent === null && "bg-foreground/30",
          props.quiet && "opacity-60",
        )}
        style={{
          left: customGroupInset(props.pane) + 4,
          ...(accent === null ? {} : { backgroundColor: accent }),
        }}
      />
      {props.children}
    </View>
  );
}

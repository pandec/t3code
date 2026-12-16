import type {
  NativeStackHeaderItem,
  NativeStackHeaderItemMenu,
} from "@react-navigation/native-stack";
import { mSource, msg } from "gt-react-native";

import type { AppBarMenuItem } from "../../../components/ui/AppBar.types";
import type { MessageResolver } from "../../../i18n/messages";
import type { ThreadWorkFilter } from "@t3tools/client-runtime/state/thread-active-work";
import {
  ACTIVE_WORK_TOGGLE_LABEL,
  RUNNING_TOGGLE_LABEL,
  activeWorkToggleIcon,
  runningToggleIcon,
} from "../../threads/active-work-toggle";
import { withNativeGlassHeaderItem } from "../native-glass-header-items";

type NativeHeaderMenuItems = NativeStackHeaderItemMenu["menu"]["items"];
type NativeHeaderIcon = NonNullable<Extract<NativeStackHeaderItem, { type: "button" }>["icon"]>;

function sfSymbolIcon(name: string): NativeHeaderIcon {
  return { type: "sfSymbol", name: name as never };
}

function toNativeHeaderMenuItems(items: ReadonlyArray<AppBarMenuItem>): NativeHeaderMenuItems {
  return items.map((item) =>
    "items" in item
      ? {
          type: "submenu" as const,
          label: item.title ?? "",
          items: toNativeHeaderMenuItems(item.items),
        }
      : {
          type: "action" as const,
          label: item.title,
          icon: item.icon ? sfSymbolIcon(item.icon) : undefined,
          description: item.subtitle,
          onPress: item.onPress,
          state: item.selected ? ("on" as const) : undefined,
        },
  );
}

/** The sidebar column's bar items, as native header items so the title can size around them. */
export function createWorkspaceListHeaderItems(input: {
  readonly filter: {
    readonly accessibilityLabel: string;
    readonly icon: string;
    readonly title: string;
    readonly items: ReadonlyArray<AppBarMenuItem>;
  };
  /** Fork: the work filter toggles (bolt and flame), beside the filter menu. */
  readonly activeWork?: {
    readonly filter: ThreadWorkFilter | null;
    readonly onToggle: (filter: ThreadWorkFilter) => void;
  };
  readonly onOpenSettings?: () => void;
  readonly resolve?: MessageResolver;
}): NativeStackHeaderItem[] {
  const resolve = input.resolve ?? mSource;
  const { activeWork } = input;
  return [
    withNativeGlassHeaderItem({
      type: "menu",
      axisBehavior: "horizontalOnly",
      label: "",
      accessibilityLabel: input.filter.accessibilityLabel,
      icon: sfSymbolIcon(input.filter.icon),
      menu: {
        title: input.filter.title,
        items: toNativeHeaderMenuItems(input.filter.items),
      },
    }),
    ...(activeWork
      ? [
          withNativeGlassHeaderItem({
            type: "button",
            axisBehavior: "horizontalOnly",
            label: "",
            accessibilityLabel: ACTIVE_WORK_TOGGLE_LABEL,
            icon: sfSymbolIcon(activeWorkToggleIcon(activeWork.filter === "active")),
            selected: activeWork.filter === "active",
            onPress: () => activeWork.onToggle("active"),
          }),
          withNativeGlassHeaderItem({
            type: "button",
            axisBehavior: "horizontalOnly",
            label: "",
            accessibilityLabel: RUNNING_TOGGLE_LABEL,
            icon: sfSymbolIcon(runningToggleIcon(activeWork.filter === "running")),
            selected: activeWork.filter === "running",
            onPress: () => activeWork.onToggle("running"),
          }),
        ]
      : []),
    ...(input.onOpenSettings
      ? [
          withNativeGlassHeaderItem({
            type: "button",
            axisBehavior: "horizontalOnly",
            label: resolve(msg("Settings")),
            accessibilityLabel: resolve(msg("Open settings")),
            icon: sfSymbolIcon("gearshape"),
            onPress: input.onOpenSettings,
          }),
        ]
      : []),
  ];
}

import type { ProjectFolderDot } from "@t3tools/client-runtime/state/thread-list";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { withAccentAlpha } from "../../lib/accentTint";
import { cn } from "../../lib/cn";
import { customGroupInset, useCustomGroupAccent } from "./CustomGroupRail";
import { FOLDER_DOT_CLASS_NAME, folderDotLabel } from "./thread-list-items";

interface HeaderProps {
  readonly name: string;
  readonly count: number;
  readonly expanded: boolean;
  readonly color: string | null;
  /** The most urgent status inside, while folded. */
  readonly dot: ProjectFolderDot | null;
  readonly pane: "screen" | "sidebar";
  readonly onToggle: () => void;
}

/** Fork: what a long press on a group's header offers. */
interface GroupMenu {
  readonly title: string;
  readonly image: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}

export function ThreadCustomGroupHeader(
  props: HeaderProps & {
    /** The built-in Active group: tray icon and a rule instead of a filled block. */
    readonly builtIn: boolean;
    readonly onPark: () => void;
  },
) {
  return props.builtIn ? (
    <ActiveHeader {...props} />
  ) : (
    <GroupHeader
      {...props}
      countLabel={String(props.count)}
      menu={{
        title: "Park group",
        image: "parkingsign.circle",
        disabled: props.count === 0,
        onPress: props.onPark,
      }}
    />
  );
}

/** Fork: a custom group's header inside Parked: its color and rail without the fill. */
export function ThreadParkedGroupHeader(
  props: Omit<HeaderProps, "count" | "dot"> & {
    readonly countLabel: string;
    readonly onUnpark: () => void;
  },
) {
  return (
    <GroupHeader
      {...props}
      dot={null}
      quiet
      menu={{
        title: "Unpark group",
        image: "arrow.uturn.backward",
        disabled: false,
        onPress: props.onUnpark,
      }}
    />
  );
}

function GroupHeader(
  props: Omit<HeaderProps, "count"> & {
    readonly countLabel: string;
    readonly quiet?: boolean;
    readonly menu: GroupMenu;
  },
) {
  const gt = useGT();
  const accent = useCustomGroupAccent(props.color);
  const { menu, quiet } = props;
  const label = `${folderDotLabel(gt, props.name, props.dot)}, ${props.countLabel}`;
  return (
    <Menu
      accessibilityLabel={label}
      actions={[
        {
          id: "group-action",
          title: menu.title,
          image: menu.image,
          attributes: { disabled: menu.disabled },
        },
      ]}
      onPressAction={menu.onPress}
      shouldOpenOnLongPress
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded: props.expanded }}
        onPress={props.onToggle}
        className={cn(
          "mt-2 min-h-11 flex-row items-center gap-2 overflow-hidden rounded-lg pr-3 pl-4 active:opacity-70",
          accent === null && !quiet && "bg-foreground/10",
        )}
        style={{
          marginHorizontal: customGroupInset(props.pane),
          ...(accent === null || quiet ? {} : { backgroundColor: withAccentAlpha(accent, 0.18) }),
        }}
      >
        <View
          className={cn(
            "absolute inset-y-0 left-0 w-1",
            accent === null && "bg-foreground/30",
            quiet && "opacity-60",
          )}
          style={accent === null ? undefined : { backgroundColor: accent }}
        />
        <Text
          numberOfLines={1}
          className={cn(
            "min-w-0 flex-1 text-base",
            quiet ? "font-t3-medium text-foreground-secondary" : "font-t3-bold text-foreground",
          )}
        >
          {props.name}
        </Text>
        {props.dot ? (
          <View className={cn("size-2 rounded-full", FOLDER_DOT_CLASS_NAME[props.dot])} />
        ) : null}
        <Text className="shrink-0 text-sm tabular-nums text-foreground-secondary">
          {props.countLabel}
        </Text>
        <SymbolView
          name={props.expanded ? "chevron.up" : "chevron.down"}
          size={12}
          tintColorClassName="accent-foreground-secondary"
        />
      </Pressable>
    </Menu>
  );
}

function ActiveHeader(props: HeaderProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.name}
      accessibilityState={{ expanded: props.expanded }}
      onPress={props.onToggle}
      className="mx-4 mt-3 mb-1 flex-row items-center gap-2 py-2"
    >
      <SymbolView name="tray" size={12} tintColorClassName="accent-foreground-secondary" />
      <Text
        numberOfLines={1}
        style={{ flexShrink: 1 }}
        className="text-sm font-t3-medium text-foreground-secondary"
      >
        {props.name}
        {!props.expanded ? ` (${props.count})` : ""}
      </Text>
      <View className="h-px flex-1 bg-border" />
      <SymbolView
        name={props.expanded ? "chevron.up" : "chevron.down"}
        size={12}
        tintColorClassName="accent-foreground-muted"
      />
    </Pressable>
  );
}

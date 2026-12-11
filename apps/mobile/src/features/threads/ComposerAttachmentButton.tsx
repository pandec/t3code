import type { MenuAction } from "@react-native-menu/menu";
import { msg, useGT, useMessages } from "gt-react-native";
import { useCallback, useRef } from "react";
import { Pressable } from "react-native";

import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import type { ComposerMediaSource } from "../../lib/composerImages";

const MEDIA_MENU_ACTIONS: MenuAction[] = [
  { id: "camera", title: msg("Take Photo"), image: "camera" },
  { id: "photos", title: msg("Photo Library"), image: "photo" },
];
const FILES_MENU_ACTION: MenuAction = { id: "files", title: msg("Choose Files"), image: "folder" };

export function ComposerAttachmentButton(props: {
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly supportsFiles: boolean;
  readonly onPickMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onPickFiles: () => Promise<void>;
  readonly onOverlayVisibilityChange?: (visible: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { disabled, onOverlayVisibilityChange } = props;
  const pickerActiveRef = useRef(false);
  const runPicker = useCallback(
    async (pick: () => Promise<void>) => {
      if (disabled) return;
      pickerActiveRef.current = true;
      onOverlayVisibilityChange?.(true);
      try {
        await pick();
      } finally {
        pickerActiveRef.current = false;
        onOverlayVisibilityChange?.(false);
      }
    },
    [disabled, onOverlayVisibilityChange],
  );
  const markMenuVisible = useCallback(
    () => onOverlayVisibilityChange?.(true),
    [onOverlayVisibilityChange],
  );
  const handleMenuClosed = useCallback(() => {
    if (!pickerActiveRef.current) onOverlayVisibilityChange?.(false);
  }, [onOverlayVisibilityChange]);
  const { scale } = useAndroidControlSizing();
  const button = (
    <Pressable
      accessibilityLabel={gt`Add attachment`}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70 disabled:opacity-50"
      disabled={props.disabled}
    >
      <SymbolView
        name="plus"
        size={Math.round((props.size === "large" ? 26 : 20) * scale)}
        weight="regular"
        tintColorClassName="accent-icon"
        type="monochrome"
      />
    </Pressable>
  );

  if (props.disabled) {
    return button;
  }
  const actions = props.supportsFiles
    ? [...MEDIA_MENU_ACTIONS, FILES_MENU_ACTION]
    : MEDIA_MENU_ACTIONS;

  return (
    <Menu
      accessible
      accessibilityLabel={gt`Add attachment`}
      accessibilityRole="button"
      actions={actions.map((action) => ({ ...action, title: m(action.title) }))}
      onMenuInteractionStart={markMenuVisible}
      onOpenMenu={markMenuVisible}
      onCloseMenu={handleMenuClosed}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "camera") {
          void runPicker(() => props.onPickMedia("camera"));
        } else if (nativeEvent.event === "photos") {
          void runPicker(() => props.onPickMedia("library"));
        } else if (nativeEvent.event === "files") {
          void runPicker(props.onPickFiles);
        }
      }}
    >
      {button}
    </Menu>
  );
}

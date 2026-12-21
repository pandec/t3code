import type { MenuAction } from "@react-native-menu/menu";
import { msg, useGT, useMessages } from "gt-react-native";
import { useCallback, useLayoutEffect, useRef, type ReactNode } from "react";
import { Pressable } from "react-native";

import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import type { ComposerMediaSource } from "../../lib/composerImages";
import { useComposerCamera } from "./ComposerCamera";

const MEDIA_MENU_ACTIONS: MenuAction[] = [
  { id: "camera", title: msg("Take Photo"), image: "camera" },
  { id: "photos", title: msg("Photo Library"), image: "photo" },
];
const FILES_MENU_ACTION: MenuAction = { id: "files", title: msg("Choose Files"), image: "folder" };
const SECRET_MENU_ACTION: MenuAction = { id: "secret", title: msg("Add Secret"), image: "lock" };

export function ComposerAttachmentButton(props: {
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly supportsFiles?: boolean;
  readonly children?: ReactNode;
  readonly onPickMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onPickFiles?: () => Promise<void>;
  readonly onOverlayVisibilityChange?: (visible: boolean) => void;
  /** Present when the environment can keep a key out of chat. */
  readonly onAddSecret?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { disabled, onOverlayVisibilityChange } = props;
  const pickerActiveRef = useRef(false);
  const runPicker = useCallback(
    async (pick: () => Promise<void>) => {
      if (disabled || pickerActiveRef.current) return;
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
  const { camera, captureMedia } = useComposerCamera();
  const activeCapture = useRef<typeof captureMedia | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a camera request can outlive focus or unmount while another picker dismisses
  useLayoutEffect(() => {
    activeCapture.current = captureMedia;
    return () => {
      activeCapture.current = null;
    };
  }, [captureMedia]);
  const captureWhenReady = (maxVideoBytes: number) =>
    activeCapture.current?.(maxVideoBytes) ?? Promise.resolve(null);
  const label = props.children ? gt`Add image` : gt`Add attachment`;
  const button = props.children ?? (
    <Pressable
      accessibilityLabel={label}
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

  const actions = [
    ...MEDIA_MENU_ACTIONS,
    ...(props.supportsFiles && props.onPickFiles ? [FILES_MENU_ACTION] : []),
    ...(props.onAddSecret ? [SECRET_MENU_ACTION] : []),
  ];

  return (
    <>
      {camera}
      {props.disabled ? (
        button
      ) : (
        <Menu
          accessible
          accessibilityLabel={label}
          accessibilityRole="button"
          actions={actions.map((action) => ({
            ...action,
            title: m(
              action.id === "camera" && props.supportsFiles
                ? msg("Take Photo or Video")
                : action.title,
            ),
          }))}
          onMenuInteractionStart={markMenuVisible}
          onOpenMenu={markMenuVisible}
          onCloseMenu={handleMenuClosed}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "camera") {
              void runPicker(() => props.onPickMedia({ captureMedia: captureWhenReady }));
            } else if (nativeEvent.event === "photos") {
              void runPicker(() => props.onPickMedia("library"));
            } else if (nativeEvent.event === "files" && props.onPickFiles) {
              void runPicker(props.onPickFiles);
            } else if (nativeEvent.event === "secret") {
              props.onAddSecret?.();
            }
          }}
        >
          {button}
        </Menu>
      )}
    </>
  );
}

import { useAtomValue } from "@effect/atom-react";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { buildRemoteOpenUrl, EditorId } from "@t3tools/contracts/editor";
import { mSource, T, useGT, useMessages } from "gt-react";
import { memo, use, useRef, useState } from "react";
import { BackgroundThreadContext } from "./backgroundThread";
import type { FileManagerAction } from "./OpenInPicker.logic";
import { OPEN_FAVORITE_EDITOR_ATTRIBUTE } from "./OpenInPickerShortcut";
import { usePreferredEditor } from "../../editorPreferences";
import { editorLabelForPlatform } from "../../editorLabels";
import type { MessageResolver } from "../../i18n/messages";
import {
  openRemoteEditorUrl,
  useRemoteCapableEditors,
  useRemoteOpenHint,
  useRemoteOpenState,
} from "../../remoteOpen";
import { environmentCatalog } from "../../connection/catalog";
import {
  AppWindowIcon,
  ChevronDownIcon,
  CopyIcon,
  FolderClosedIcon,
  SquareArrowOutUpRightIcon,
} from "lucide-react";

import { Group, GroupSeparator } from "../ui/group";
import {
  Menu,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { FileExplorerIcon, FinderIcon } from "../Icons";
import { type EditorIconOption, editorIconOptions } from "../editorIcons";
import {
  type FileContextMenuAction,
  type FileContextMenuTarget,
  useFileContextMenu,
} from "../../fileContextMenu";
import { useShiftHeld } from "~/shortcutModifierState";
import { announce } from "~/lib/announce";
import { cn, isMacPlatform, isWindowsPlatform } from "~/lib/utils";
import { shellEnvironment } from "~/state/shell";
import { useAtomCommand } from "~/state/use-atom-command";
import { useThreadPaneId } from "../thread-split/threadPaneContext";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./threadDetailsPanelStyles";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useComposerMenuState } from "./useComposerMenuState";

type OpenInOption = EditorIconOption & { label: string };

/** The file context menu's actions the picker shows; open and open-with are the editor list. */
const FILE_PICKER_ACTIONS: ReadonlySet<FileContextMenuAction> = new Set<FileContextMenuAction>([
  "reveal-in-folder",
  "copy-relative-path",
  "copy-full-path",
  "copy-file",
]);

/**
 * The file-manager editor opens its target with the OS: a folder lands in
 * Finder, a file in whatever app owns its type. The option is labelled for
 * what the user gets, so a file surface calls it "Default app".
 */
export const resolveOpenInOptions = (
  platform: string,
  availableEditors: ReadonlyArray<EditorId>,
  target: "directory" | "file" = "directory",
  resolve: MessageResolver = mSource,
  shiftHeld = false,
): ReadonlyArray<OpenInOption> => {
  const availableEditorSet = new Set(availableEditors);
  return editorIconOptions(platform)
    .filter((option) => availableEditorSet.has(option.value))
    .map((option) => ({
      ...option,
      ...(target === "file" && option.value === "file-manager"
        ? { Icon: AppWindowIcon, kind: "generic" as const }
        : {}),
      label:
        target === "file" && option.value === "file-manager"
          ? "Default app"
          : editorLabelForPlatform(option.value, platform, resolve, shiftHeld),
    }));
};

// A component of its own: the compiler lint rejects an icon component picked in render.
function RevealInFolderIcon() {
  const platform = navigator.platform;
  if (isMacPlatform(platform)) {
    return <FinderIcon aria-hidden="true" className={getOpenInIconClass("brand")} />;
  }
  if (isWindowsPlatform(platform)) {
    return <FileExplorerIcon aria-hidden="true" className={getOpenInIconClass("brand")} />;
  }
  return <FolderClosedIcon aria-hidden="true" className={getOpenInIconClass("generic")} />;
}

function getOpenInIconClass(kind: OpenInOption["kind"]) {
  return cn(kind === "brand" ? "text-foreground opacity-100" : "text-muted-foreground");
}

export const OpenInPicker = memo(function OpenInPicker({
  environmentId,
  openFavoriteEditorShortcutLabel,
  availableEditors,
  openInCwd,
  fileRelativePath,
  openInCwdIsFile = false,
  compact = false,
  enableShortcut = true,
  displayMode = "toolbar",
  fileManagerAction = "open",
}: {
  environmentId: EnvironmentId;
  openFavoriteEditorShortcutLabel: string | null;
  availableEditors: ReadonlyArray<EditorId>;
  openInCwd: string | null;
  /**
   * Set when `openInCwd` is a file rather than a folder: relabels the
   * file-manager entry and appends reveal and copy actions for it. A
   * string, so the memoized picker still skips renders with unchanged props.
   */
  fileRelativePath?: string | undefined;
  /** Whether a remote editor link should open `openInCwd` as a file. */
  openInCwdIsFile?: boolean;
  compact?: boolean;
  enableShortcut?: boolean;
  displayMode?: "toolbar" | "panel";
  fileManagerAction?: FileManagerAction;
}) {
  const gt = useGT();
  const messages = useMessages();
  const isPanel = displayMode === "panel";
  const ActionGroup = isPanel ? "div" : Group;
  const panelAnchorRef = useRef<HTMLDivElement | null>(null);
  const openInEditorMutation = useAtomCommand(shellEnvironment.openInEditor, "open in editor");
  const remote = useRemoteOpenState(environmentId);
  const canOperateHost = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const isHostEditorDenied = remote.mode === "local-exec" && !canOperateHost;
  const canOpenEditor = remote.mode !== "remote-unavailable" && !isHostEditorDenied;
  const [menuOpen, setMenuOpen] = useComposerMenuState(isHostEditorDenied);
  const remoteCapableEditors = useRemoteCapableEditors();
  const [remoteHintSeen, markRemoteHintSeen] = useRemoteOpenHint();
  const environmentLabel = useAtomValue(
    environmentCatalog.catalogValueAtom,
    (catalog) => catalog.entries.get(environmentId)?.target.label ?? null,
  );
  // Remote editors run on the viewing machine; only desktop can probe that PATH.
  const effectiveEditors = remote.mode === "local-exec" ? availableEditors : remoteCapableEditors;
  const [preferredEditor, setPreferredEditor] = usePreferredEditor(effectiveEditors);
  const isFile = fileRelativePath !== undefined;
  // Reveal and copy act on the environment host, so they take the file's
  // resolved path as is; the picker never guesses it from a workspace root.
  const fileContextMenu = useFileContextMenu(isFile ? environmentId : null);
  const fileTarget: FileContextMenuTarget | null =
    fileRelativePath !== undefined && openInCwd
      ? {
          environmentId,
          filePath: fileRelativePath,
          workspaceRoot: undefined,
          absolutePath: openInCwd,
        }
      : null;
  const isEditorUnavailable = (editor: EditorId | null) =>
    editor === "file-manager" && fileManagerAction === "unavailable";

  const openInEditor = async (editorId: EditorId | null): Promise<boolean> => {
    if (!openInCwd) return false;
    const editor = editorId ?? preferredEditor;
    if (!editor || isEditorUnavailable(editor)) return false;
    if (remote.mode === "remote-unavailable") return false;
    if (remote.mode === "remote-links") {
      const url = buildRemoteOpenUrl({
        editor,
        ...remote.host,
        absolutePath: openInCwd,
        isFile: openInCwdIsFile,
      });
      if (url === undefined) return false;
      // Only record hint-seen/preferred when the shell actually accepted
      // the URL (an older desktop build can refuse the editor scheme).
      const opened = await openRemoteEditorUrl(url);
      if (!opened) return false;
      markRemoteHintSeen();
      setPreferredEditor(editor);
      return true;
    }
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return false;
    const result = openInEditorMutation({
      environmentId,
      input: {
        cwd: openInCwd,
        editor,
        position: {},
        ...(fileManagerAction === "reveal" && editor === "file-manager" ? { reveal: true } : {}),
      },
    });
    setPreferredEditor(editor);
    return (await result)._tag === "Success";
  };

  const threadPaneId = useThreadPaneId();
  const backgroundThread = use(BackgroundThreadContext);
  const [hovered, setHovered] = useState(false);
  const [keyboardFocused, setKeyboardFocused] = useState(false);
  const shiftHeld = useShiftHeld(
    (hovered || keyboardFocused || menuOpen) && effectiveEditors.includes("cursor"),
  );
  const options = resolveOpenInOptions(
    navigator.platform,
    effectiveEditors,
    isFile ? "file" : "directory",
    messages,
    shiftHeld,
  );
  const primaryOption = options.find(({ value }) => value === preferredEditor) ?? null;
  const primaryLabel = isPanel
    ? primaryOption
      ? gt`Open in ${{ editor: primaryOption.label }}`
      : gt`Open in editor`
    : gt({ context: "verb, opens the project in the preferred editor" })`Open`;

  const unavailableReason =
    remote.mode === "remote-unavailable"
      ? environmentLabel !== null
        ? gt`No SSH route to ${{ environment: environmentLabel }}`
        : gt`No SSH route to this machine`
      : remote.mode === "remote-links" && options.length === 0
        ? environmentLabel !== null
          ? gt`Open from a computer to edit on ${{ environment: environmentLabel }}`
          : gt`Open from a computer to edit on this machine`
        : null;

  const editorItems = (
    <>
      {unavailableReason !== null ? (
        <MenuItem disabled>{unavailableReason}</MenuItem>
      ) : (
        <>
          {options.length === 0 && (
            <MenuItem disabled>
              <T>No installed editors found</T>
            </MenuItem>
          )}
          {options.map(({ label, Icon, value, kind }) => (
            <MenuItem
              disabled={!openInCwd || !canOpenEditor}
              key={value}
              onClick={() => setPreferredEditor(value)}
            >
              <Icon aria-hidden="true" className={getOpenInIconClass(kind)} />
              <MenuItemLabel>{label}</MenuItemLabel>
              {value === preferredEditor && openFavoriteEditorShortcutLabel && (
                <MenuShortcut>{openFavoriteEditorShortcutLabel}</MenuShortcut>
              )}
            </MenuItem>
          ))}
          {remote.mode === "remote-links" && !remoteHintSeen && (
            <MenuItem disabled>
              {environmentLabel !== null
                ? gt`Opens over SSH. Needs your key on ${{ environment: environmentLabel }}`
                : gt`Opens over SSH. Needs your key on this machine`}
            </MenuItem>
          )}
        </>
      )}
    </>
  );
  // The shared builder decides which file actions apply (reveal only on the
  // host, no relative path for a host file); the picker only adds icons.
  const fileMenuItems = fileTarget
    ? fileContextMenu.buildItems(fileTarget).filter((item) => FILE_PICKER_ACTIONS.has(item.id))
    : [];
  const fileItems =
    fileTarget && fileMenuItems.length > 0 ? (
      <>
        <MenuSeparator />
        {fileMenuItems.map((item) => (
          <MenuItem
            key={item.id}
            onClick={() => void fileContextMenu.activate(item.id, fileTarget)}
          >
            {item.id === "reveal-in-folder" ? (
              <RevealInFolderIcon />
            ) : (
              <CopyIcon aria-hidden="true" className={getOpenInIconClass("generic")} />
            )}
            <MenuItemLabel>{item.label}</MenuItemLabel>
          </MenuItem>
        ))}
      </>
    ) : null;

  const primaryControlLabel = compact ? gt`Open file in preferred editor` : primaryLabel;
  const primaryControl = (
    <ThreadDetailsControl
      aria-label={primaryControlLabel}
      // Tooltip replaces the button data-slot, so toolbar theming needs a separate hook.
      data-toolbar-control=""
      size={isPanel ? "sm" : "xs"}
      variant={isPanel ? "ghost" : "outline"}
      part="primary"
      panel={isPanel}
      disabled={
        !preferredEditor || !openInCwd || !canOpenEditor || isEditorUnavailable(preferredEditor)
      }
      {...(enableShortcut && !backgroundThread
        ? { [OPEN_FAVORITE_EDITOR_ATTRIBUTE]: threadPaneId }
        : {})}
      onClick={() => {
        if (!primaryOption) return;
        void openInEditor(primaryOption.value).then((opened) => {
          if (opened) announce(gt`Opened in ${{ editor: primaryOption.label }}`);
        });
      }}
    >
      {primaryOption?.Icon ? (
        <primaryOption.Icon
          aria-hidden="true"
          className={cn(
            isPanel ? THREAD_DETAILS_PANEL_ICON_CLASS : "size-3.5",
            getOpenInIconClass(primaryOption.kind),
          )}
        />
      ) : (
        <SquareArrowOutUpRightIcon
          aria-hidden="true"
          className={isPanel ? THREAD_DETAILS_PANEL_ICON_CLASS : "size-3.5"}
        />
      )}
      <span
        className={cn(
          compact
            ? "sr-only"
            : "sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5",
          isPanel && cn("not-sr-only ml-0 min-w-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS),
        )}
      >
        {primaryLabel}
      </span>
    </ThreadDetailsControl>
  );

  return (
    <ActionGroup
      aria-label={gt`Open in editor`}
      role="group"
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch") setHovered(true);
      }}
      onPointerLeave={() => setHovered(false)}
      onFocus={(event) => setKeyboardFocused(event.target.matches(":focus-visible"))}
      onBlur={() => setKeyboardFocused(false)}
      {...(isPanel
        ? { className: THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS, ref: panelAnchorRef }
        : {})}
    >
      <SharedTooltipTrigger render={primaryControl} label={primaryControlLabel} />
      {isPanel ? (
        <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
      ) : (
        <GroupSeparator {...(!compact ? { className: "hidden @3xl/header-actions:block" } : {})} />
      )}
      <Menu open={menuOpen} onOpenChange={setMenuOpen}>
        <SharedTooltipTrigger
          render={
            <MenuTrigger
              disabled={isHostEditorDenied}
              render={
                <ThreadDetailsControl
                  aria-label={gt`Choose editor`}
                  data-toolbar-control=""
                  size={isPanel ? "sm" : "icon-xs"}
                  variant={isPanel ? "ghost" : "outline"}
                  part="secondary"
                  panel={isPanel}
                />
              }
            />
          }
          label={
            <>
              <T>Choose editor</T>
            </>
          }
        >
          <ChevronDownIcon
            aria-hidden="true"
            className={isPanel ? THREAD_DETAILS_PANEL_CHEVRON_CLASS : "size-4"}
          />
        </SharedTooltipTrigger>
        <MenuPopup
          align="end"
          {...(isPanel ? { anchor: panelAnchorRef } : {})}
          className={isPanel ? "w-(--anchor-width)" : undefined}
        >
          {editorItems}
          {fileItems}
        </MenuPopup>
      </Menu>
    </ActionGroup>
  );
});

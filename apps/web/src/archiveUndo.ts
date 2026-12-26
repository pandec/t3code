const ARCHIVE_UNDO_BLOCKING_LAYER_SELECTOR = [
  '[data-slot="dialog-popup"]',
  '[data-slot="media-dialog-popup"]',
  '[data-slot="alert-dialog-popup"]',
  '[data-slot="sheet-popup"]',
  '[data-slot="menu-popup"]',
  '[data-slot="popover-popup"]',
  '[data-slot="select-popup"]',
  '[data-slot="combobox-popup"]',
  '[data-slot="autocomplete-popup"]',
  '[data-slot="command-dialog-popup"]',
  "[data-model-picker-content]",
  '[aria-modal="true"]',
].join(", ");

/** Thread archive and undo shortcuts stay inert while a floating layer owns
 *  the interaction, so a chord meant for a dialog never flips a thread. */
export function hasOpenArchiveUndoBlockingLayer(
  root: Pick<Document, "querySelectorAll"> | null = typeof document === "undefined"
    ? null
    : document,
): boolean {
  if (root === null) return false;
  // Header menus and some panels stay mounted while closed. Their DOM
  // presence alone must not disable thread shortcuts.
  return Array.from(root.querySelectorAll(ARCHIVE_UNDO_BLOCKING_LAYER_SELECTOR)).some(
    (layer) => layer.closest("[data-closed], [hidden], [inert]") === null,
  );
}

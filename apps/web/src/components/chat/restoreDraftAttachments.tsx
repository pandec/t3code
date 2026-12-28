import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";

/** A recovered draft may exceed the attachment limit until the user sends it. */
export function restoreDraftAttachments(
  target: ComposerThreadTarget,
  images: ComposerImageAttachment[],
  files: ComposerFileAttachment[],
): number {
  const store = useComposerDraftStore.getState();
  const options = { allowDuplicates: true, allowOverflow: true };
  return (
    store.addImages(target, images, options).length +
    store.addFiles(target, files, options).addedIds.length
  );
}

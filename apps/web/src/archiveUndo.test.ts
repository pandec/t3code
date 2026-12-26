import { describe, expect, it } from "vite-plus/test";

import { hasOpenArchiveUndoBlockingLayer } from "./archiveUndo";

describe("archive undo guards", () => {
  it("blocks archive undo while a floating interaction layer is open", () => {
    const openRoot = {
      querySelectorAll: () => [{ closest: () => null }],
    } as unknown as Pick<Document, "querySelectorAll">;
    const closedRoot = {
      querySelectorAll: () => [],
    } as unknown as Pick<Document, "querySelectorAll">;

    expect(hasOpenArchiveUndoBlockingLayer(openRoot)).toBe(true);
    expect(hasOpenArchiveUndoBlockingLayer(closedRoot)).toBe(false);
    expect(hasOpenArchiveUndoBlockingLayer(null)).toBe(false);
  });

  it("ignores retained closed layers but still blocks on another open layer", () => {
    const closedLayer = { closest: (): object | null => ({}) };
    const layers = [closedLayer];
    const root = {
      querySelectorAll: () => layers,
    } as unknown as Pick<Document, "querySelectorAll">;

    expect(hasOpenArchiveUndoBlockingLayer(root)).toBe(false);
    layers.push({ closest: () => null });
    expect(hasOpenArchiveUndoBlockingLayer(root)).toBe(true);
  });

  it("blocks generic aria-modal dialogs", () => {
    let queriedSelector = "";
    const root = {
      querySelectorAll: (selector: string) => {
        queriedSelector = selector;
        return [];
      },
    } as unknown as Pick<Document, "querySelectorAll">;

    hasOpenArchiveUndoBlockingLayer(root);

    expect(queriedSelector).toContain('[aria-modal="true"]');
  });
});

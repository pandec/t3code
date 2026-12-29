import { themeAccentWithContrast, themeColorWithContrast } from "@t3tools/shared/mobileTheme";

// Slightly inside white and near-black, so header fills and themed sidebars keep the contrast too.
const SURFACES = { light: ["#f4f4f5"], dark: ["#27272a"] } as const;
const MINIMUM_CONTRAST = 3;

export interface ThreadGroupAccent {
  readonly light: string;
  readonly dark: string;
}

/** Finding contrast in OKLCH takes the most chroma it can, which paints a gray or black pick in a
 * color the user never chose. Those blend toward white or black instead. */
function readable(color: string, surfaces: readonly string[]): string {
  const channels = [1, 3, 5].map((start) => Number.parseInt(color.slice(start, start + 2), 16));
  const muted = Math.max(...channels) - Math.min(...channels) < 64;
  return (muted ? themeColorWithContrast : themeAccentWithContrast)(
    color,
    surfaces,
    MINIMUM_CONTRAST,
  );
}

const accents = new Map<string, ThreadGroupAccent>();

/** A group's color as its rail and header fill draw it: the user can pick any color, and a navy
 * on a dark sidebar or a yellow on a light one would not show. Memoized, since every row asks. */
export function threadGroupAccent(color: string): ThreadGroupAccent {
  let accent = accents.get(color);
  if (accent === undefined) {
    accent = {
      light: readable(color, SURFACES.light),
      dark: readable(color, SURFACES.dark),
    };
    accents.set(color, accent);
  }
  return accent;
}

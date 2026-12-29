import { themeAccentWithContrast } from "@t3tools/shared/mobileTheme";

// Slightly inside white and near-black, so header fills and themed sidebars keep the contrast too.
const SURFACES = { light: ["#f4f4f5"], dark: ["#27272a"] } as const;
const MINIMUM_CONTRAST = 3;

export interface ThreadGroupAccent {
  readonly light: string;
  readonly dark: string;
}

const accents = new Map<string, ThreadGroupAccent>();

/** A group's color as its rail and header fill draw it: the user can pick any color, and a navy
 * on a dark sidebar or a yellow on a light one would not show. Memoized, since every row asks. */
export function threadGroupAccent(color: string): ThreadGroupAccent {
  let accent = accents.get(color);
  if (accent === undefined) {
    accent = {
      light: themeAccentWithContrast(color, SURFACES.light, MINIMUM_CONTRAST),
      dark: themeAccentWithContrast(color, SURFACES.dark, MINIMUM_CONTRAST),
    };
    accents.set(color, accent);
  }
  return accent;
}

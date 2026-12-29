import { themeColorContrastRatio } from "@t3tools/shared/mobileTheme";
import { expect, it } from "vite-plus/test";

import { threadGroupAccent } from "./threadGroupColor.ts";

it.each(["#11246a", "#ebea25", "#000000", "#ffffff"])(
  "keeps %s visible on light and dark sidebars",
  (color) => {
    const accent = threadGroupAccent(color);
    for (const surface of ["#ffffff", "#f4f4f5"])
      expect(themeColorContrastRatio(accent.light, surface)).toBeGreaterThanOrEqual(3);
    for (const surface of ["#0b0b0c", "#27272a"])
      expect(themeColorContrastRatio(accent.dark, surface)).toBeGreaterThanOrEqual(3);
  },
);

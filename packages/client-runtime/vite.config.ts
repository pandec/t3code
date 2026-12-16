import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

import { sharedTestDefaults } from "../../scripts/lib/vitest-shared.ts";

export default defineConfig({
  test: {
    ...sharedTestDefaults,
    environment: "node",
    include: ["src/**/*.test.ts", "stories/**/*.story.ts", "benchmarks/**/*.test.ts"],
    setupFiles: [
      "../shared/src/testing/i18n.ts",
      "../shared/src/testing/longTempDir.ts",
      "../shared/src/testing/providerEnv.ts",
      "../shared/src/testing/gitEnv.ts",
    ],
  },
});

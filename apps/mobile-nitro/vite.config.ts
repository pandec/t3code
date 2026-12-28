import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

import { testWorkerLimit } from "../../packages/shared/src/testing/workerLimit.ts";
import { localTestWorkerLimit } from "../../scripts/lib/vitest-shared.ts";

export default defineConfig({
  run: {
    tasks: {
      test: {
        command: "vp test run",
        cache: {
          // Vitest reads and rewrites these caches while running otherwise unchanged tests.
          input: [{ auto: true }, "!**/node_modules/.vite/**", "!**/node_modules/.vitest-cache/**"],
          output: [],
        },
      },
    },
  },
  test: {
    ...testWorkerLimit(),
    ...localTestWorkerLimit,
    environment: "node",
    setupFiles: [
      "../../packages/shared/src/testing/i18n.ts",
      "../../packages/shared/src/testing/gitEnv.ts",
    ],
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
  },
});

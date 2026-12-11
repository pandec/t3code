# Desktop build and release

- Keep the Dev DMG artwork and volume title release-style while keeping the Dev app identity (`scripts/build-desktop-artifact.ts`).
- Verify the SEA executable with the exact official Node version in root `package.json` → `engines.node`; `apps/server/vite.config.ts` enforces that version for native builds. `vp` resolves the newest installed Node for `apps/server`, so build with `vp env exec --node <engines.node> node apps/server/scripts/cli.ts build-exe`.
- Every pinned-runtime asset read (upstream's `publishedArchive` included) goes through the fork's `readReleaseAsset` for `file:` release folders, and `isUnpublishedRelease` also counts a `PlatformError` NotFound.

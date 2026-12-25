# Providers

- Provider packages never import `apps/server`: when upstream moves a provider out, move the fork helpers it needs into `packages/provider-core` and take T3 paths from `host.paths`.
- New provider packages and launch paths (including fork launches and client terminals) apply `providerThreadEnvironment` at spawn. Upstream packages set `T3CODE_THREAD_ID` as a literal: grep for it after each sync. The Cursor SDK's shared worker has no per-thread environment, so it cannot apply there.
- Muse replay fixtures embed the runtime instructions verbatim in `turn/start` frames: rebuild conflicting lines from the merged `runtimeInstructions.ts`.

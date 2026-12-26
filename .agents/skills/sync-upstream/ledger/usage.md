# Usage

- Usage history uses upstream's reader, cache format and tests. Take upstream's side in `UsageService.ts`, `usageScanCache.ts`, `usageTranscriptReader.ts`, `usageAggregation.ts` and the provider usage readers, then reapply only the fork's lines below.
- The cache lives in `userdata/usage/history` (`usageHistoryDirectory`), not in `userdata`. Older fork builds left files in `userdata` under upstream's names (through v23) with another layout, so never point upstream's reader back at that folder. Upstream's tests need the same folder change.
- `forkUsageHistory.ts` fills that folder once, pinned to upstream's v22 layout. Upstream migrates v22 itself after a version bump, so do not bump it here. Remove it with its test once every machine has converted.
- `directories()` in `claudeUsage.ts` and `codexUsage.ts` keeps the fork's home resolution.
- `usageMerge.ts` keeps the fork's source coverage (`partialSources`). It credits usage to the app that recorded it, as upstream does.
- Muse quota combines the fork's `muse usage --json` probe and real `refreshUsage` with upstream's pushed `usage/changed` reports: the newer reading wins, and window ids are upstream's `session`/`weekly`. The tier is not a plan label.
- Upstream's usage consent (`usageAccess`) also gates fork readers: the gateway probe, `threadGatewayAccount`, and Muse's `usage --json` and idle poke.
- Legacy Grok usage keeps the fork's home rule in `grokSessionsDirectory`.

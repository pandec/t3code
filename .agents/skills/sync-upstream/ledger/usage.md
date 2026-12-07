# Usage

- Usage parsing is driver-owned (`Drivers/*Usage.ts`, provider `usage.ts`): port fork usage behavior there and keep the global scan mutex (adapt upstream tests that assume concurrent scans).
- Keep the fork's cache wire format with its legacy decoders, and its malformed-line accounting under upstream's byte gate. Upstream bumps its own cache version independently: when both sides reach one version with incompatible formats, assign a fresh `USAGE_SCAN_CACHE_VERSION` above upstream's and decode the shared versions by shape (`usageScanCache.ts` `entryLayout`).
- Preserve retained history, re-parse pre-v11 fork Claude entries for advisor records, and do not resume pre-v12 Codex state past dropped interrupted requests. Legacy cache files stay on disk; upstream's post-migration deletion is not adopted.
- Duplicate records merge by upstream's per-channel maxima, but real usage still replaces a provisional estimate. One-hour cache accounting is upstream's.
- Muse quota combines the fork's `muse usage --json` probe and real `refreshUsage` with upstream's pushed `usage/changed` reports: the newer reading wins, and window ids are upstream's `session`/`weekly`.
- Upstream's usage consent (`usageAccess`) also gates fork readers: the gateway probe, `threadGatewayAccount`, and Muse's `usage --json` and idle poke.
- Legacy Grok usage keeps the fork's home rule in `grokSessionsDirectory`.

# MCP capabilities

- Keep per-capability MCP islands: transport options belong in `makeMcpTransport`, stateful services outside fresh islands, and compact schemas in shared registrations.
- `layerTools` measures common plus every optional fork toolkit for the context budget, without creating transports.
- Checks that run under a thread lock (`environmentCheck`, `recheck`) read the caller without waiting for a live run, which would need that lock to start.
- Upstream's `PendingUploadOwners` is one shared instance outside the islands.

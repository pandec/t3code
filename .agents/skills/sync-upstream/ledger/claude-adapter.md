# Claude adapter

- On macOS, keep the detached CLI's POSIX session check alongside its environment marker. Protected executables can hide the marker from `ps -E`. Both paths must spare LaunchServices app trees and unknown launchd roots.
- `ClaudeAdapter` can read history in-process only when the effective Claude config directory matches the server's. Use the worker for other homes, including shadow homes that share the server's `projects` directory.
- Claude Stop bounds SDK acknowledgement at upstream's 10 seconds, then allows the fork's 3-second transcript settle grace before the interrupt-timeout error and Force stop. Upstream's retry-budget failure stands beside user Stop.
- Upstream Claude tests that interrupt a turn the harness never settles hang on that grace: run `passInterruptSettleGrace` after forking the interrupt.
- Custom Claude models expose the fork's gateway effort ladder, not declared effort descriptors (`isCustomClaudeCatalogModel`); adapt upstream tests that expect the declared ones. Upstream's explicit thinking pass-through also covers custom models.
- The fork's `contextMeter` window outranks upstream's `claudeContextWindow` closure, whose reported-window lookup compiles against the instance `modelCatalog`. Upstream's result-time re-emit (`resultsReportingNewContextWindow`) stays dropped.
- Turns compile from upstream's downloaded catalog (`input.modelCatalog`; the bundled `claudeModelCatalogForSettings` is only the fallback). Upstream's Ultracode toggle applies to native models only.
- Upstream background compaction (Labs, off by default) and the fork's idle compaction coexist: idle `/compact` goes through upstream's compaction command, which applies a ready background copy instead of compacting twice.

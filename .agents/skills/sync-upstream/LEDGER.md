# Sync Ledger

Rules that change how a future sync resolves or verifies a merge. This file holds the cross-cutting rules, the watchpoints, and the due dates. Area rules live in `ledger/<area>.md`. The sync owner reads every area file before merging. A watchpoint reviewer reads only its own area file.

## Entry rules

- An entry earns its place only if a capable agent with the code in front of it would plausibly get the merge wrong without it.
- Prefer a test or a code comment beside the code. When a test can assert the rule, add the test instead of the entry.
- One bullet per rule. No dates, commit hashes, or "decided/adopted" history unless the date itself matters; git keeps the history.
- Put an area rule in its area file. Only rules that every sync needs stay here.
- Remove an entry when its code is gone or a test enforces it. Remove a watchpoint after two syncs that left its paths untouched.

## Cross-cutting rules

- Resolve `README.md` conflicts with the fork version and port useful upstream text deliberately. `docs/user` pages follow upstream's structure and voice, with fork sections re-added.
- Take `.github/workflows/` unchanged from upstream and run fork verification locally. Upstream's `github.repository` guards keep the Release, AUR and Mobile EAS Production workflows inert here; do not delete them.
- Fork schema goes only through fork-owned tables and `ForkMigrations`; upstream migrations keep their ids.
- When upstream's lockfile pins packages inside the release-age window, add those exact versions to `minimumReleaseAgeExclude` as upstream does.
- `ws.ts` builds its handler map (`makeWsRpcHandlers`) and its layer (upstream's two-group `toHandlers` split) in separate statements to stay under tsc-rs's TS2589 budget; keep that split when upstream edits the handler block. Add services that new upstream handlers need to the explicit `WsRpcServices` union, and follow upstream renames there: a stale name resolves to `any` and leaks into the CLI's requirements (`binCli.ts` errors).
- Upstream API migrations skip fork-only call sites, upstream dead-code sweeps delete helpers that fork code still imports (use upstream's replacement), and fork test layers miss services upstream adds to shared layers (past `pipe`'s 20-argument cap, pair mocks with `Layer.merge`). Typecheck finds these, but grep fork files for the old form first.
- Upstream's `@effect/tsgo` rules flag fork code: use `Schema.TaggedError` with `Schema.is`, `HostProcess.Environment` for env reads, and `globalJsonInEffect:off` beside an existing `preferSchemaOverJson:off`.
- New upstream tests mock modules without the fork imports reached through them (for example `BootService.status`, read by fork `update.ts`): extend the mocks, not fork code. When upstream test sweeps delete tests, keep fork-added tests and base tests the fork extended with fork behavior, drop ones it only adapted, and restore helpers the kept tests need.
- `apps/mobile-nitro` has no typecheck script: after a fork API change, grep its call sites by hand.
- Upstream's comment rule (`no-low-value-comments`, 4-line cap): keep fork code and fork-edited comments, drop only whole comment blocks upstream deleted unchanged, and cut fork comments the rule flags (comment-only edits). Empty `{}` JSX leftovers are upstream's.
- Treat fork-only unused-export findings from `knip:check` as advisory. Never add fork files to upstream's closed lists: convert fork test polling loops (`no-polling-loop-in-tests`), and give each fork React effect an inline `oxlint-disable-next-line t3code/no-unreasoned-state-sync -- <why>`.
- The fork downgrades `t3code/no-untranslated-copy` to warn (root `vite.config.ts`). In conflicts take upstream's wrapped strings and keep fork copy as plain English. Never hand-edit `i18n/translations` catalogs: resolve their conflicts, and the stale keys that fork wording leaves, by running `vp run i18n:generate` in apps/web and apps/mobile until `vp run i18n:check` passes.
- Every `apps/web/src` file must compile under the React Compiler (`reactCompilerCoverage.test.ts`, `t3code/no-manual-memo`): convert fork code like upstream (no `useMemo`/`useCallback`, no render-time ref access, `try/finally` → promise `.finally`), then check the generated output still caches values passed to rows and dnd-kit sensors. Fork mobile bailouts go in mobile's `KNOWN_BAILOUTS`. React-rendering web tests are `*.browser.test.tsx`: port fork cases into upstream's browser files.

## Running checks

These entries move to sync tooling; keep them until then.

- A TS2589 (or patched-package test failure) seen in only one checkout is stale install state: delete every `node_modules` and run `vp install --frozen-lockfile` before restructuring (`--force` adds other platforms' optional packages, which break mobile license checks).
- `vp run typecheck` cancels siblings (exit 137) after the first failure, so typecheck packages one at a time to collect every error.
- A cold first browser run can fail on Vite's dependency re-optimization, so rerun before debugging.
- Known macOS baseline failures: Antigravity missing-parent `/var` path tests, GitVcsDriverCore's short worktree-folder `/private/var` path, `build-npm-launcher.test.ts`'s `/private/var` launcher path (fails the scripts task, so `vp run test` stops early and `--filter '!pkg'` does not skip it: run each package's `test` script separately), storage cleanup's expired-artifacts aggregation, SessionWorkspaceFollow's completed-switch restart timeout, CheckpointRollbackService's cleanup-first lock order (intermittent), DesktopLinuxUrlHandler's two-spelling theme icons and AntigravityInstallation's `agy.CMD` PATHEXT case (case-insensitive APFS), CommandPalette.focus's Ctrl+P file picker (`mod` is Meta), CodexInstallation's `.bunx`/`.shim` launcher cases, provider-fx's linked `~/.fx/skills` and `/private/var` skill-path cases, ClaudeSkills' plugin-enablement merge and `pstack`/`PSTACK` collision, ssh `tunnel.test.ts`'s concurrent remote-home launches and archive-launch cases that find no `node` on the script PATH, ManagedProjectFolders' symlinked Scratch (`/private/var`), pinnedRuntime's symlinked-home prune, CLI `triage.test.ts`'s `/private/var` prompt paths, desktop `LoopbackTunnel.test.ts`'s over-limit ECONNRESET (unhandled error; its tests pass), ExpandedImageDialog's wheel-pan sign check (upstream 046efd791e), and these that also fail on upstream (2026-11-16): PortScanner's job-group stop, ServerBrowser's title-change session, SpawnWorker's descriptor case, ProjectSetupScriptRunner's syntax-error completion, GitVcsDriver's checkpoint pack/rename cases, ChatMarkdown's native-menu and ChatView's `rightPanelOpen` shortcut browser tests, shared `shell.test.ts`'s DEBUG trap, ssh's no-gzip case, and (2026-11-25) environmentTheme's restored-grandparent link, GitVcsDriverCore's background-lane case, and watchDirectoryReplacements' stopped-watch backoff for plain and linked directories (timing), and (2026-11-28, upstream-identical files) shared Net's wildcard LAN-listener port cases, threadLinks' deeply nested quotes (stack overflow), and AntigravityInstallation's 16 KiB-kernel abort case, and (2026-12-01, also failing pre-merge or upstream-identical) externalLauncher's Kiro `.CMD` PATHEXT case, serverSettings' symlinked-settings reload, VcsStatusBroadcaster's reftable refresh, environmentTheme's vanished linked tree, ClaudeSkills' synced-namespace plugin case, CommandPalette's repeated-Escape file search, and contextMenuFallback's Escape-before-dialog (intermittent), and (2026-12-04, timing) VcsStatusBroadcaster's HEAD-watch cases when vcs, terminal and git test files run in parallel (the fork drops upstream's `fileParallelism: false`) and keybindings' symlinked-file reload and retarget cases., and (2026-12-07) ClaudeAgentSdkQueryRunner's detached-job session close (also on upstream), WorkflowRuntime's missing-helper import paths (`/private/var`), ClaudeAuth's localhost callback (intermittent under the full suite), and AntigravityDriver/AntigravityRuntimeHealth PATH cases while a real `agy` sits in `~/.local/bin`. The desktop smoke test's Electron can ignore its 8s SIGTERM on macOS: kill the spawned Electron child by PID; the result line still prints. Run suites with `ANTHROPIC_BASE_URL` unset. Compare against pre-merge before blaming the merge.

## Watchpoints

When the upstream range touches a watchpoint's paths, spawn one reviewer for its question and give it `ledger/<name>.md`. Globs are repo-relative; `**` crosses directories.

<!-- watchpoints:begin — one bullet each: - `name`: `glob`, `glob` — question -->

- `desktop-build`: `scripts/build-desktop-artifact.ts`, `apps/desktop/vite.config.ts` — Does the Dev flavor still reach runtime identity, helper names, and update suppression?
- `thread-lifecycle`: `apps/server/src/orchestration-v2/ProjectionStore.ts` — Do all SQL and in-memory reads preserve custom groups, recent archives, active marks in shell trims (`listActiveShellIndex`), held queues as pending work, and history-page `runStatuses`?
- `claude-adapter`: `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts`, `apps/server/src/**/claudeHistory*.ts` — Are Stop grace, the parent-only cursor, context/history fixes, gateway models, and worktree-follow intact?
- `mcp`: `apps/server/src/orchestration-v2/ProviderSessionManager.ts`, `apps/server/src/mcp/**`, `apps/server/src/orchestration-v2/Adapters/*AdapterV2.ts`, `packages/provider-*/src/server/adapter.ts` — Does every path respect per-thread capabilities and voice tool timeouts?
- `providers`: `apps/server/src/provider/Drivers/Codex*`, `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts`, `apps/server/src/project/AgentSessionScanner.ts` — Do runtime and discovery resolve the Codex home from the same merged environment?
- `usage`: `apps/server/src/usage/**`, `apps/server/src/provider/Drivers/*Usage*`, `packages/provider-*/src/server/usage*.ts` — Do fork usage semantics (homes, malformed vs deliberate skips, retained history, the gateway probe's Claude headers in `cliproxyApi.ts`) and the fork cache version survive?
- `storage-cleanup`: `apps/server/src/storageCleanup.ts` — Do canonical ownership, Stop-held queue, pending archive/move guards and the final removal reservation still wrap removal?
- `native-patches`: `patches/**`, `pnpm-workspace.yaml`, `apps/mobile/package.json` — Does each fork-carried native patch still apply, remain needed, and match the SDK's exact version?

<!-- watchpoints:end -->

Areas without a watchpoint: `ledger/clients.md` (web and mobile thread lists, sidebar, palette, voice, settings secrets).

## Due dates

- **Full audit** next due **2026-12-21** (last run 2026-11-21, all areas). Scope: fork hooks rebuilt in upstream v2 paths, especially lifecycle/worktree ownership, upstream thread actions that bypass split-pane targeting or archive-when-done, and reasoning propagation into voice and client caches.
- **Ledger prune** next due **2026-12-21**. Procedure: verify each entry here and in `ledger/` against the code and tests, remove stale ones, convert testable ones into tests, then set the next date 14 days out.

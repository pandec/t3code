# Sync Ledger

Rules that change how a future sync resolves or verifies a merge. This file holds the cross-cutting rules, the watchpoints, and the due dates. Area rules live in `ledger/<area>.md`. The sync owner reads every area file before merging. A watchpoint reviewer reads only its own area file.

## Entry rules

- An entry earns its place only if a capable agent with the code in front of it would plausibly get the merge wrong without it.
- Prefer a test or a code comment beside the code. When a test can assert the rule, add the test instead of the entry.
- One bullet per rule. No dates, commit hashes, or "decided/adopted" history unless the date itself matters; git keeps the history.
- Put an area rule in its area file. Only rules that every sync needs stay here.
- Remove an entry when its code is gone or a test enforces it. Remove a watchpoint when its reviewer found nothing actionable in the last four syncs that ran it.

## Cross-cutting rules

- Resolve `README.md` conflicts with the fork version and port useful upstream text deliberately. `docs/user` pages follow upstream's structure and voice, with fork sections re-added.
- Take `.github/workflows/` unchanged from upstream and run fork verification locally. Upstream's `github.repository` guards keep the Release, AUR and Mobile EAS Production workflows inert here; do not delete them.
- `@t3tools/contracts` has no barrel: give each fork module its own subpath export in `packages/contracts/package.json` and import from the module. When upstream rewrites imports repo-wide, apply the same rewrite to the base and fork versions before the three-way merge; most conflicts disappear.
- Fork schema goes only through fork-owned tables and `ForkMigrations`; upstream migrations keep their ids.
- When upstream's lockfile pins packages inside the release-age window, add those exact versions to `minimumReleaseAgeExclude` as upstream does.
- `ws.ts` builds its handler map (`makeWsRpcHandlers`) and its layer (upstream's two-group `toHandlers` split) in separate statements to stay under tsc-rs's TS2589 budget; keep that split when upstream edits the handler block. Add services that new upstream handlers need to the explicit `WsRpcServices` union, and follow upstream renames there: a stale name resolves to `any` and leaks into the CLI's requirements (`binCli.ts` errors).
- Upstream API migrations skip fork-only call sites, upstream dead-code sweeps delete helpers that fork code still imports (use upstream's replacement), and fork test layers miss services upstream adds to shared layers (past `pipe`'s 20-argument cap, pair mocks with `Layer.merge`). `vp run check` finds these, but grep fork files for the old form first.
- Upstream's Effect rules run inside Oxlint (`effecttsgo/*`) and flag fork code: use `Schema.TaggedError` with `Schema.is` and `HostProcess.Environment` for env reads. Suppress with `// oxlint-disable-next-line <rule> -- <reason>`; the old `@effect-diagnostics` comments no longer apply.
- New upstream tests mock modules without the fork imports reached through them (for example `BootService.status`, read by fork `update.ts`): extend the mocks, not fork code. When upstream test sweeps delete tests, keep fork-added tests and base tests the fork extended with fork behavior, drop ones it only adapted, and restore helpers the kept tests need.
- Upstream's comment rule (`no-low-value-comments`, 4-line cap): keep fork code and fork-edited comments, drop only whole comment blocks upstream deleted unchanged, and cut fork comments the rule flags (comment-only edits). Empty `{}` JSX leftovers are upstream's.
- Never add fork files to upstream's closed lists: convert fork test polling loops (`no-polling-loop-in-tests`), list fork-only suites that still use `Layer.mock`/`vi.mock` in `oxlint-plugin-t3code/fork-mock-soup-allowlist.json` (never upstream's legacy list; fork cases added to upstream test files must drop the mocks), and give each fork React effect an inline `oxlint-disable-next-line t3code/no-unreasoned-state-sync -- <why>`.
- The fork downgrades `t3code/no-untranslated-copy` to warn (root `vite.config.ts`). In conflicts take upstream's wrapped strings and keep fork copy as plain English. Never hand-edit `i18n/translations` catalogs: resolve their conflicts as a JSON key union of both sides (upstream wins on shared keys), then fix the stale keys that fork wording leaves, by running `vp run i18n:generate` in apps/web and apps/mobile until `vp run i18n:check` passes.
- Every `apps/web/src` file must compile under the React Compiler (`reactCompilerCoverage.test.ts`, `t3code/no-manual-memo`): convert fork code like upstream (no `useMemo`/`useCallback`, no render-time ref access, `try/finally` → promise `.finally`), then check the generated output still caches values passed to rows and dnd-kit sensors. Fork mobile bailouts go in mobile's `KNOWN_BAILOUTS`. React-rendering web tests are `*.browser.test.tsx`: port fork cases into upstream's browser files.

## Running checks

Run the suite with `node scripts/sync-test.ts` and static checks with `vp run check`; known failures live in `baseline-failures.tsv`.

- `vp run knip:check` must pass, including for fork-only exports. Remove unused code or make local helpers private. Allow an exception only for a specific symbol with a verified consumer Knip cannot detect. Document that consumer and the reason beside the narrow suppression. Never ignore a whole file or workspace to clear an export finding.
- A TS2589 (or patched-package test failure) seen in only one checkout is stale install state: delete every `node_modules` and run `vp install --frozen-lockfile` before restructuring (`--force` adds other platforms' optional packages, which break mobile license checks).
- A web browser run that stops early ("optimized dependencies changed. reloading", an iframe that never becomes ready, fewer files run than listed) met a dependency Vite had not pre-bundled: add it to `optimizeDeps.include` in the browser project of `apps/web/vite.config.ts`.
- The suite runner disables the task cache. A failure seen only through a cached `vp run test` can come from its file tracing.
- The desktop smoke test's Electron can ignore its 8s SIGTERM on macOS: kill the spawned Electron child by PID; the result line still prints. It needs `--executable <App>.app/Contents/MacOS/<binary>`, and it exits 130 before DevTools while an installed Dev app runs (shared macOS profile): report it blocked rather than stopping the user's app.

## Watchpoints

Watchpoints, with their path globs and reviewer questions, live in `sync-paths.json`; each has the area file `ledger/<name>.md`. `node scripts/sync-upstream.ts preflight` lists the ones whose paths both upstream and the fork changed. Areas without a watchpoint: `ledger/clients.md` (web and mobile thread lists, sidebar, palette, voice, settings secrets).

## Due dates

- **Full audit** next due **2026-12-21** (last run 2026-11-21, all areas). Scope: fork hooks rebuilt in upstream v2 paths, especially lifecycle/worktree ownership, upstream thread actions that bypass split-pane targeting or archive-when-done, and reasoning propagation into voice and client caches.
- **Ledger prune** next due **2027-01-08**. Procedure: verify each entry here and in `ledger/` against the code and tests, remove stale ones, convert testable ones into tests, then set the next date 14 days out.

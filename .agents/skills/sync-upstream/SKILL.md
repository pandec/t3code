---
name: sync-upstream
description: Synchronize this T3 Code private fork by fast-forwarding mirror-only main from upstream-sync/main, pushing origin/main, reconciling fork behavior with upstream, merging main into dev, running required checks, and pushing origin/dev. Use only when explicitly invoked in this repository; never trigger proactively.
---

# Sync T3 Code From Upstream

Synchronize this private fork while making deliberate choices about fork behavior that upstream overlaps or supersedes. Explicit invocation authorizes fetching both remotes, updating and pushing `main`, merging into and pushing `dev`, and running required checks. Read the current `AGENTS.md` first.

Two helpers carry the mechanical parts; run them from the repo root:

- `node scripts/sync-upstream.ts` handles preflight, phase marks, merge assertions, fixups, and verification. Run it with `--help` for usage. It never commits, pushes, or moves a branch.
- `node scripts/sync-test.ts` runs the full suite and compares failures with `baseline-failures.tsv` beside this skill.

## Fixed topology

- `origin`: `pandec/t3code`, the writable private fork
- `upstream-sync`: `pingdotgg/t3code`, fetch-only upstream
- `main`: clean mirror of `upstream-sync/main`
- `dev`: fork integration and build branch

Verify these from live Git state and stop if they no longer match; never rewrite configuration to make them true.

## Models

Never use Sol in this workflow. Read-only reviews (step 3 watchpoints and the step 5 integration audit) run on Opus at high effort through `delegate_task` on a `claudeAgent` provider. Editing work (conflict-resolution sets, check and test fixes) runs on Astra at high reasoning through `delegate_task` on `codex_cyproxy`. Report an unavailable model instead of substituting.

## Safety rules

- `main` only ever fast-forwards to upstream; `dev` receives `main` through a merge commit (no rebase, no squash).
- Push normally; a rejected push means fetch and re-prove, never force.
- Leave pre-existing changes, unrelated worktrees, and stashes untouched; stop instead of stashing, committing, or discarding them.
- Resolve mechanical conflicts autonomously. When upstream and fork need different behavior, or intent is uncertain, stop and ask.

## 1. Preflight

Run `node scripts/sync-upstream.ts preflight`. It checks topology, status, in-progress operations, and stashes, records the old tips and the time, fetches both remotes with pruning, and pins the fetched `upstream-sync/main` tip as this sync's **target**. Every later step synchronizes to the target and `upstream-sync` is not fetched again: chasing a moving upstream once stretched a sync to six hours, and anything newer is the next sync's range. It also prints the predicted conflicts, the watchpoints to review, and the conditional gates step 5 must run; keep that output for later steps. Stop on any failed check.

At each later phase boundary, run `node scripts/sync-upstream.ts phase <name>` so `verify` can report durations. If `dev` is not checked out, use a temporary sibling worktree and remove it once the sync completes cleanly.

## 2. Fast-forward main

Prove local `main` and `origin/main` are both ancestors of the target (stop and report fork-only commits if not), fast-forward `main` to it, push `main:main`, and verify both identify the target.

## 3. Review behavioral overlap

Read `LEDGER.md` and every `ledger/*.md` file beside this skill, and apply their rules. For each watchpoint the preflight listed, launch one read-only reviewer. Give it the watchpoint's question from `sync-paths.json` and its `ledger/<name>.md`. Launch them in waves up to the concurrency limit. Reviewers inspect committed objects only, spawn nothing, and must all return before the merge starts. Each reviewer also returns a short note for each notable upstream feature in its area: where it is, what it does, and whether it needs a setting. The report page uses these notes.

Compare upstream's range (old `main` → target) with the fork's changes since the merge base. A clean textual merge does not prove behavioral compatibility. Classify every overlap:

- **Complementary:** both provide distinct value and coexist. Continue.
- **Superseding:** upstream now implements the same goal or competes with the fork's approach. Collect all of these into one decision batch, with fork trimming as an explicit option, and present it as [DECISIONS.md](DECISIONS.md) describes. For each decision, list the files it touches, including files that merge cleanly. Then start step 4 under "Early merge" without waiting for the answer.

The same gate applies when a conflict during the merge reveals an overlap the review missed.

## 4. Merge into dev

One agent owns the merge state through the push: only the owner runs Git commands that touch refs, the index, or the worktree. On broad merges (roughly 15+ conflicted files) the owner may hand disjoint file sets, coupled files together, to sub-agents that only edit and report; files outside their set are reported, not edited.

1. Run `git merge --no-ff --no-commit main`.
2. Resolve mechanical conflicts. Treat conflicts in behavior, control flow, state, persistence, APIs, schemas, security, failure semantics, feature removal, or test expectations as semantic: never pick `ours`/`theirs` or invent a hybrid to finish. Leave the merge recoverable and report each file's upstream intent, fork intent, and realistic options.
3. Run `node scripts/sync-upstream.ts fixups` to regenerate the context budget and i18n catalogs and list release-age pins. Stage through the real `.agents/...` paths, never the `.claude/...` symlinks.
4. Run `node scripts/sync-upstream.ts assert`. It must pass before validation: no conflict markers, `MERGE_HEAD` at the target, no unrelated root `package.json` change, and no fork file under `apps/server/src/persistence/Migrations/`.

### Early merge

While decisions are open, the merge owner may start the merge and resolve files that no open decision touches.

1. Before merging, write the waiting list: every file an open decision touches, its tests and docs, and any contract, schema or persistence file whose shape depends on the answer. Include files that merge cleanly.
2. Run `git merge --no-ff --no-commit main`. Tell the user that the checkout is in an open merge.
3. Resolve generated files first, then packages/contracts, packages/shared and packages/client-runtime, then the rest.
4. Resolve a file early only if it is generated, conflicts only in imports, is settled by a ledger rule, or keeps both sides without a behavior choice. If you are unsure, add it to the waiting list.
5. If a conflict reveals a new overlap, add its files to the waiting list and send the user the new decision.
6. Do not edit files on the waiting list, commit, push or run the full suite before the user answers.
7. If the free files are done first, report what waits and end the turn. Leave the merge open. Never run `git merge --abort` without the user's approval, because it discards the early work.
8. After the answer, resolve the waiting list, recheck early files that the answer affects, run `fixups` and `assert` from step 4, and continue with step 5, "Validate and publish".

## 5. Validate and publish

1. Re-read the merged `AGENTS.md`, then run `vp install --frozen-lockfile`, `vp run check` (format, lint and type errors in one pass), `vp run knip:check`, and focused tests for conflict resolutions and risky overlap. Knip must pass before committing the merge. Follow the [ledger](LEDGER.md#running-checks) for individual exceptions. Run focused tests from inside the package (`(cd apps/web && vp test run <files>)`) so package-local plugins resolve and nested worktrees are not discovered.
2. Audit the complete staged merge, including cleanly merged overlap, for integration defects. Fix confirmed defects and rerun the checks they touch; report anything that needs a product or architecture choice. Wait for the audit to finish before the full suite.
3. Run the full suite once with `node scripts/sync-test.ts`. Every new failure is either fixed or proven pre-existing with `--compare <old dev tip>`; add proven ones to `baseline-failures.tsv` and delete the rows the runner lists as now passing. Run every conditional gate the preflight listed.
4. Skip browser, simulator, device, and installed-app verification unless the user asks; this workflow is the authorized exception to `AGENTS.md`'s integrated-verification guidance.
5. If the preflight listed the MCP tool audit, confirm the fork's MCP tools still behave as their tests expect and are not superseded by upstream. Align them where needed; report upstream equivalents as trim candidates rather than removing them mid-sync.
6. Update `LEDGER.md` and `ledger/*.md` under the ledger's entry rules.
7. Run `vp staged`, the same fmt and lint the pre-commit hook runs, then commit the merge once every applicable gate passes. Run `node scripts/sync-upstream.ts verify`: two parents, no merge in progress, clean tree, stash list unchanged. Judge the result from Git state, not hook output.
8. Fetch `origin`. If `origin/dev` moved, merge it with `--no-ff --no-commit` under the same conflict rules, rerun the gates the new delta invalidates (source changes need at least `vp run check`, `vp run knip:check`, and the full suite), commit, and repeat until `origin/dev` is an ancestor of `dev`. This loop never widens the target. Then push `dev:dev`.
9. Run `node scripts/sync-upstream.ts verify --pushed`: `dev` equals `origin/dev`, `main` equals `origin/main` at the target, the tree is clean, and per-phase durations print.

## Report

Deliver as soon as the sync is verified; follow-up work is a separate task. If stopped, separate completed safe work from the pending decision and say whether a merge is in progress.

After a completed sync, read [REPORT-PAGE.md](REPORT-PAGE.md) and publish the page it describes. It carries what the fork gained, the fork decisions, what to test, and the follow-ups. Keep the chat report short:

- old tips, target, the `main` and `dev` pushes, and per-phase durations
- whether any conflict resolution could change behavior (one sentence when all were mechanical)
- checks run, and the MCP tool audit result with any trim candidates
- a rollout note: whether installed desktop and iOS apps can update one at a time against the new server or must update together, and anything needing a reinstall or data migration
- one line if the final fetch shows upstream already past the target
- the page URL

Then check the due dates in `LEDGER.md`:

- **Full audit:** only if its date has passed, ask whether to run the cross-feature fork-vs-upstream audit now or postpone, and record a new date.
- **Ledger prune:** if its date has passed, run the prune procedure written there as a separate commit, rerun the checks its test changes touch, and push `dev`.

# Storage cleanup, worktree ownership, thread moves

## Cleanup

- Cleanup's single Git-state probe returns `paused` for upstream's rebase, merge/autostash and bisect states plus the fork's cherry-pick, revert and sequencer states, on every branch; keep the fork states when upstream edits that probe. It keeps the fork's full rechecks (active+archived snapshot; every non-stopped stored session protects): restate upstream tests that count snapshot reads or use `isLive` in those terms instead of adopting upstream's lighter rechecks. Fork test projection mocks need `getThreadShell`.
- Parent→subagent families are removable through the canonical family recheck, including a deleted parent that owns its survivors' worktree. Unrelated sharers and `.sp-lab.json` worktrees always keep theirs.
- Upstream's task-folder sharer count (`threadsElsewhereInFolder`, "shared by N threads" at check and recheck) runs before the fork's `storageCleanupWorktreeInUse` check, which still keeps the checkout for sessions, pending archives, moves and worktree switches.
- Upstream's inherited parent settlement (`worktreeSettlementChain`) passes through `withoutHeldAncestors` at check and recheck.
- Upstream's merged/unchanged task-folder cleanup runs `unshippedReason` inside the fork `recheck`. Upstream task-folder removal (`TaskFolders.remove`) takes the same guard: lease, footprint reservation, and full rechecks after measurement, before each deletion. Checkout inspection stays read-only.
- Upstream's package freeing in kept worktrees (`keepAndFree`) takes the lease, a scoped footprint reservation and `keepReasonNow`, skips lab, paused, locked and moved checkouts, and never runs for a confirmed removal: a refused removal must leave `node_modules` alone.
- Upstream's path cache and concurrency serve the first grouping and screening only. Rechecks under the lease resolve every path afresh.
- Workspace leases are non-reentrant. Use the same upstream path resolution for reservations and ownership checks as for leases. A startup or rollback that already holds the lease must call the leased operation directly. For multiple checkouts, acquire all keys in canonical order.

## Thread moves

- Upstream's linked handoff (`ThreadHandoff`) checks `forkWorkBlockingMove` (archive-when-done, PR-watch hold, deferred worktree switch) at propose, at start, and under the lock on entering `pending`/`departing`; `settle` fails an accepted move it refuses, including a refused locked transition, through upstream's `failMove` so the waiting agent wakes. Cleanup treats those states as pending work for the thread's checkout and its direct subagents' own, packing holds the checkout's `withWorkspaceLease`, and the restart sweep in `start_` reads archived threads too.
- Threads with inherited fork history (`forkedFrom.type === "run"`, not side chats) never move; clients say why (`threadHandoffInheritsForkHistory`).
- Upstream's same-machine move (`thread.workspace.move`) checks `forkWorkspaceMoveRefusal` at preflight and under the lock, only when it relocates; project-folder repair (same-place detach, `adopt-folder`) skips it.
- Moves carry only off `toolOverrides` (`offThreadToolOverrides`) through the optional `t3_thread_import` field, sent only to peers with `threadImportToolOverrides`.

# Storage cleanup, worktree ownership, thread moves

## Cleanup

- Automatic cleanup follows upstream. `storageCleanup.ts` carries two fork additions only: the SP Labs check (`mayBeSpLabWorktree` at screening, in `blockedSinceCheck` and in `inspectCheckout`) and `inspectConfirmedRemoval`, which the delete path uses. Take upstream's version of everything else. The default for local changes stays `any-local-files`, so upstream tests with an ignored `dist/` need `uncommitted-changes`.
- Removals a user or agent asks for keep the fork's guards: `DeletedThreadWorktreeRemoval.ts` (delete) and `ArchiveWorktreeRemoval.ts` (archive, with its own checks). Delete, a failed launch's rollback and settle scripts share `worktreeInUse.ts`: other threads through canonical paths, live sessions, pending archives, moves and worktree switches.
- The delete path repeats what upstream's sweep checks inside `cleanWorktrees`, because that code is not exported: only managed worktree folders (in a git worktree's dev home only its own), the link origin's limit on project commands, and `recheck` right before each deletion. When upstream adds such a check to the sweep, add it to `DeletedThreadWorktreeRemoval.ts`.
- Task folders of a deleted thread go through `TaskFolders.remove` with the fork's `guard`, which runs before the layout command and before each deletion.
- Workspace leases are non-reentrant. Use the same upstream path resolution for reservations and ownership checks as for leases. A startup or rollback that already holds the lease must call the leased operation directly. For multiple checkouts, acquire all keys in canonical order.

## Thread moves

- Upstream's linked handoff (`ThreadHandoff`) checks `forkWorkBlockingMove` (archive-when-done, PR-watch hold, deferred worktree switch) at propose, at start, and under the lock on entering `pending`/`departing`; `settle` fails an accepted move it refuses, including a refused locked transition, through upstream's `failMove` so the waiting agent wakes. `worktreeInUse` treats those states as pending work for the thread's checkout and its direct subagents' own, packing holds the checkout's `withWorkspaceLease`, and the restart sweep in `start_` reads archived threads too.
- Threads with inherited fork history (`forkedFrom.type === "run"`, not side chats) never move; clients say why (`threadHandoffInheritsForkHistory`).
- Upstream's same-machine move (`thread.workspace.move`) checks `forkWorkspaceMoveRefusal` at preflight and under the lock, only when it relocates; project-folder repair (same-place detach, `adopt-folder`) skips it.
- Moves carry only off `toolOverrides` (`offThreadToolOverrides`) through the optional `t3_thread_import` field, sent only to peers with `threadImportToolOverrides`.

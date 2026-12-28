# Thread lifecycle: snoozes, holds, runs, side chats

## Snoozes

- Timed snoozes follow upstream's wake rules, and settling clears every snooze. Automatic settling follows upstream: marks and queued automatic wakes give no extra protection, and a queued user message still blocks settling. The fork adds one condition, that the last run's checkpoint capture has finished.
- The fork owns "Until it's done", beside upstream's "Indefinitely"; it is not one of upstream's configurable presets. It ignores upstream's `awaited` flag, as do "agents" drains: commands and monitors never hold them. Archive-when-done and worktree switches follow `awaited` like upstream.
- Upstream's pending-question snooze covers timed snoozes only: until-done rejects any pending request and always wakes for a question. Cardless `needsUserAction` waits and unseen permission denials also wake it, even while subagents keep working (`untilDoneBlocker`).

## Holds and PR watches

- Every PR watch holds completion (`orchestrationV2PendingBackgroundWork.ts`) until `PullRequestWatchReactor`'s merge wake or upstream's wakeless end of a merge the agent made. Upstream's post-CI release is not adopted: `until` never releases a completion hold (upstream also reads it to pause goals), and the model-facing text says so. Adapt upstream tests that settle on merge or wait for Stop.
- A watch sync matches the duplicate link whose watch has its `startedAt`, the watch commands fold duplicate links (`foldDuplicatesInto`), and `PullRequestWatchReactor` reads one watch per thread and pull request, so a merge ends a watch held under an older link form with one wake.
- A Codex process exit ends its background commands at once.
- An agent archiving its own thread stays on the fork's `ThreadArchiveScheduler` (persisted, cancellable, removes worktrees); upstream's in-memory `closeThread` serves settle only.
- Upstream refuses sends to archived threads; the fork exempts plain user sends (`reopensArchivedThread`), which reopen the thread and its side chats atomically. Agent, scheduled and maintenance sends stay refused with `archivedThreadSendRefusal`, which MCP paths share.
- For deferred archives and switches, the run’s `checkpoint-too-large` signal can come from another scope or an earlier capture. Require proof on the final checkpoint itself before allowing a size-only skip. Never use that exception for worktree removal.
- Mobile bulk archive splits threads with `planBulkArchive` like the single archive toggle: ready ones archive, held ones archive when done, running ones stay out, a pending archive stays, and threads whose archive discards queued messages share one confirm. Route upstream edits of `archiveThreads` through it.
- Keep upstream's general unattended queue release out of the fork. Route compaction recovery through `releaseCompactionRestartHolds` separately from user sends.
- Treat upstream's early steers (`steerWhenReadyRunId`) as steering for queue holds and model inheritance.
- Pass `preserveQueueHold` from question cards through the fork's `dispatchMessage` wrapper into `dispatchMessageCore`.

## Runs and projections

- Fork run presentation (`latestUnheldRun`, SQL `presentedShellRunId`) ranks a cancelled-before-start run last: route upstream shell and snapshot run selection through it, and restate upstream tests that expect that run as the shell's latest.
- On a failed stream, `endOrphanedToolTurnItems` leaves root tool calls to upstream's lost-tool-call path and the releaser; ending them races upstream's `ProviderCommitBatch`.
- Upstream's message pruning (`threadHistoryPaging`) keeps the presented run's messages. Fork thread fields that settlement reads must be listed in `ProjectionStore`'s `SweepThread`; a missing optional field compiles and is silently stripped. Every fork shell field needs a `keep` entry in `orchestrationV2ShellWire.ts` and in the shell patch schema.

## Forks and side chats

- With `threadGroupsEnabled` on, `thread.create` drops `customGroupId` (explicit and project default) and `ThreadGroupsMcpService` refuses every call; with it off, upstream drops `group`. Keep both gates when upstream edits thread creation. Forks still inherit the source's stored custom group in either mode.
- `/detach` (`thread.side-chat.detach`) turns a side chat into a listed thread in place: `lineage.detachedSideChat` replaces `lineage.sideChat`, and `forkedFrom` stays because provider switches read the parent's history from it. When upstream adds a "side chats show only their own rows" check, use `startedAsSideChat`, or add `detachedSideChat` beside `sideChat` in SQL; checks for hidden or cascading side chats stay on `sideChat`. The agent's note is a handoff with `sideChatDetached`, delivered in `ProviderTurnStartService` and never shown.
- Forks keep `formatForkedThreadTitle` through their first message, beside upstream's `titleRenamed`; side chats get generated titles.
- Upstream's side-chat archive cascade and lock wrapper live in the fork's `cascadeSideChatLifecycle`/`withSideChatLocks`: port upstream edits of that loop there. `dispatchCascade` runs on top of `dispatchWith` and `withArchiveRemovalClaim`, or an unarchive races worktree removal.

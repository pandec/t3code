# Working with threads

Use a separate thread for each task. Choose **New worktree** when a task needs its own Git branch and working directory; threads sharing a checkout share its branch, so T3 Code blocks branch switches while one is running.

## Start a thread

- **Web and desktop**: **New thread** opens the project picker when you have multiple open projects (unless the sidebar is filtered to one project). `Shift`-click to start in the current project. To reuse an existing worktree, choose **New thread in this worktree** from the branch toolbar.
- **Mobile**: **New thread** uses the current, filtered, or last-opened project. Disable **Settings → General → Use last project** to pick every time.
- **Defaults**: New threads inherit your last model and mode unless the project sets its own model default.

### Start without a project

Threads don't require a project. Pick **No project** (or press `mod+alt+n` on web/desktop) to start a scratch thread in `~/.t3/scratch/<date>-<slug>-<id>`.

- Deleting a scratch thread leaves its folder on disk.
- Git branch, worktree, and diff controls are hidden (and scratch threads are unavailable if your T3 data directory itself is inside a Git repo).
- Choose **Turn into project** from the thread menu to promote the folder into a real project in place, then **Initialize Git** if needed.

### Start in the background and multi-model runs

- **Background start** (web/desktop): Press `Cmd+Enter` or `Cmd+Option+Enter` (macOS), or `Ctrl+Enter` or `Ctrl+Alt+Enter` (Windows/Linux), in a new thread to submit it and immediately open another draft with the same workspace mode and base branch. With **New worktree**, each submission creates its own worktree.
- **Send and go to next** (web/desktop): Press `Cmd+Enter` (macOS) or `Ctrl+Enter` (Windows/Linux) in an existing idle thread to send and open the next thread in the list. After the last thread, it opens a new thread. If your send shortcut already requires `Cmd/Ctrl+Enter`, add `Shift`.
- **Same prompt, multiple models** (web/desktop, Git projects): `Shift`-click models in a new thread's model picker to select several. Sending starts a separate thread and worktree for each model.

### Move a Codex thread to a worktree

Ask Codex to create a worktree and switch this thread to it (`switch_worktree`). T3 Code waits for the current turn and its checkpoint, subagents, and commands or monitors the agent waits on, then moves the thread's checkout. Your next message continues the same conversation there.

- The move survives a server restart. Ask the agent to inspect or cancel it (`worktree_switch_status`, `cancel_worktree_switch`).
- A failed or stopped turn, a new message, archiving, or changing the thread's checkout cancels the move.
- The target must be an existing checkout of the same repository on the connected server; if it is gone when the move applies, the thread stays and the status explains why. To move back, ask the agent to switch to the project checkout.

## Move a thread on the same machine

Choose **Move to project…** from an idle thread's menu or the command palette. The thread keeps its conversation and link. The next message runs in the destination project folder. Files stay in the folder where you left them.

If a turn fails because its workspace folder is missing, T3 pauses sending and shows recovery options at the end of the conversation. If you restore the folder yourself, use **Check again** to re-enable sending.

- **Change project folder** opens the folder picker on the thread's machine. Threads that use the project folder pick up the new path. For a thread in a missing worktree, **Choose folder** changes that thread's workspace.
- **Continue without project** moves only this thread to an empty folder managed by T3 Code. Use **Move to project…** when you want to attach it to a project again.

## Sidebar layout and organization

- **Resize or hide** (web/desktop): Drag the sidebar's right edge past its minimum width to hide it; hover the left window edge and click or drag the handle to bring it back.
- **Drop files onto a thread** (web/desktop): Drag files from your computer onto any thread row to open it and attach them to its composer.
- **Pin and reorder**: Pin a thread from its menu (on web and desktop, also from the pin button that appears when you hover or focus its card, or `Cmd/Ctrl+Shift+P` for the open thread), or drag threads between **Pinned**, **Active**, and **Settled** (or drag out of **Snoozed** to wake). On mobile, use **Arrange threads** or **Move up / Move down** in the thread menu. Custom order syncs across devices (requires an up-to-date server). Pinned threads don't settle automatically; settling removes the pin.
- **Fold sections**: **Pinned** and **Active** fold to a thread count; each device remembers the fold state and keeps the open thread visible. On web and desktop, unsent drafts get their own foldable **Drafts** section at the top.
- **Undo** (web/desktop): Unpinning, settling, snoozing, archiving, or discarding a draft shows a 5-second **Undo** toast (`mod+z`). Undo also restores a snooze that settling cleared, but a thread snoozed **Until it's done** stays awake, because settling stopped its work. With **Archive confirmation** on, every archive path (menus, command palette, shortcut) asks first.
- **Return to previous thread** (web/desktop): Snoozing or archiving the open thread yourself takes you to the thread you viewed before it (the one `Ctrl+Tab` opens on desktop). Turn this off with **Return to previous thread** in **Settings → Extras**.
- **Row layout** (web/desktop): Arrange what each thread card shows in **Settings → Appearance → Sidebar row layout**. Until you save a layout, the **Compact thread cards** and **Provider icon** choices in **Settings → Extras** pick the default; **Hover** shows a placed provider icon only while you hover the row.
- **Titles**: Choose **Regenerate title** from a thread's menu, or customize title style in **Settings → Threads → Text generation → Thread title instructions** (global or per-project).

### Working section (beta)

Enabled by default (**Settings → General → Working section**, per device). Unpinned threads that are actively running—or waiting on subagents, watched PRs, or monitors—collapse into a **Working** section below Active, and return to the top of Active when they finish, fail, or need input.

On web and desktop, drag a thread in **Active** to change its position. When a thread returns from **Working**, it goes to the top of **Active**. The other threads keep their order.

### Group threads by project (beta)

Enable **Settings → Labs → Boring sidebar (group by project)** on web, desktop, or mobile (per device) to group active threads into collapsible project folders. Pinned threads stay above; Snoozed and Settled stay below. In this mode, the Working section, custom thread groups, and active thread reordering are disabled (dragging a thread onto the composer on web/desktop still works); grouped threads appear in their project's folder.

### Custom thread groups

Organize threads from any project or connected environment into named groups.

- **Manage** (web/desktop): Choose **New thread group** or **Manage thread groups** in the command palette, or add a **Thread groups** toolbar button in **Settings → Extras → Sidebar**. Each group gets its own foldable header. In the dialog, drag a group across the Active divider (or use the arrows) to place it above or below Active; new groups start below.
- **Move threads**: Drag a thread onto a group header or between its rows, or use **Move to group** from the thread menu or **Move current thread to group** in the palette. Cmd/Ctrl-click several threads to move them together; failed threads stay selected so you can retry.
- **New threads**: Start in Active. Pick a group below the new-thread heading, or use **New thread in group…** in the palette. Forks join their source thread's group.
- **State**: Each thread belongs to one group, saved on its server so every connected device sees it. Pinned, snoozed, settled, and archived threads remember their group and return to it. Grouped threads still auto-settle. Removing a group returns its active threads to Active. Requires an updated server.
- **Mobile**: Shows the same groups and order. Use **Arrange threads** to move threads between groups; **Move up** and **Move down** stay within the current group. Create and manage groups on web or desktop.

## Filter threads

- **Projects**: Use the project menu beside search to show selected projects or hide projects. The filter persists while you navigate; **Clear project filter** shows all projects again.
- **Environments**: With more than one environment connected, pick any combination (shortcuts select this environment, remote environments, or all). The device remembers the selection. A selected environment that stops responding stays in the filter, marked disconnected; one removed from Connections is marked unavailable.
- **Active work**: The bolt button (beside the project filter on web and desktop, before the filters on iPhone, beside the filter button on iPad and Android) shows only threads that are working, monitoring, waiting, need you, or are marked active. Threads stay listed after their work stops until you turn the filter off; snoozing, archiving, or settling removes them. **Include Done threads in active filter** (**Settings → Extras** on web and desktop, **Settings → General** on mobile) adds threads with unread completed replies. On mobile, long-press a thread to mark or unmark it as active.

## Settle, snooze, and archive

| Action      | When to use          | Effect                                                                                                                                                                                                               |
| ----------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Settle**  | Task is done for now | Moves to **Settled**; stays searchable; any new message reactivates it. Closes idle terminals (and stops actions with `stopOnSettle: true`).                                                                         |
| **Snooze**  | Defer until later    | Hides until wake time (thread keeps working in the background). Wakes early on approvals, questions, errors, or new messages.                                                                                        |
| **Archive** | Out of the way       | Leaves the active list and search; lives in the sidebar's **Archived** shelf and **Settings → Archive**. A message you send unarchives it first; agents and scheduled tasks can't post to it until you unarchive it. |

> Tip: If a scheduled task targets a thread, settle it instead of archiving—archiving causes scheduled runs to fail.

### Settlement rules and hooks

- **Automatic settlement**: By default, environments settle threads after 7 days of inactivity or when their linked PR merges/closes (even while your apps are closed). Active work, queued messages, pending questions/approvals, waited-on background work, and unsynced PR links block auto-settlement; an open PR blocks it only with **Keep threads with a PR**. Configure rules in **Settings → Threads** (per environment or **All environments**; select a project to override its rules).
- **Per-thread override**: Open a thread's menu → **Auto-settle behavior → Never** to exempt a single thread. **Follow settings** returns it to the environment and project rules.
- **Drag-to-settle** (web/desktop): Press and drag down/up from a thread's **Settle**, **Un-settle**, or **Wake** button to act on a contiguous range (`Esc` cancels).
- **Offline settle/snooze**: Queues locally (**Pending** / **Waiting to sync**) and syncs on reconnect; remote changes take precedence if the thread changed in the meantime.
- **Worktree cleanup on settle**: Enable **Run in the thread's worktree when the thread settles** on a project action (or `"runOnSettle": true` in `t3.json`), e.g. `cargo clean`, to reclaim disk space automatically in worktree threads.

![Dragging down from one thread's Settle button selects the threads below it; releasing settles all of them and the Settled count goes up](./images/drag-to-settle.webp)

### Snooze options

Customize presets in **Settings → Threads → Snooze options** (durations like `3 hours` or times like `9:00 PM tomorrow`), or pick **Snooze → Custom…** for an exact date/time or duration. **Snooze → Indefinitely** keeps a thread snoozed until you wake it (it still wakes early on approvals, questions, errors, or new messages). Choose **Wake thread** to bring a thread back early.

- **Until it's done**: While the agent is mid-turn or its subagents still work, **Snooze → Until it's done** hides the thread until that work finishes, including the agent's follow-up on subagent results. Watch loops such as a dev server or a monitor don't hold it. These threads sit at the top of **Snoozed** and come back on their own, or earlier if they need attention (web, desktop, and mobile; requires server support).
- **Queued messages**: You can snooze a thread with queued messages; **Until it's done** waits for the last one. Removing, reordering, editing, or resuming queued messages wakes the thread.
- **Leaving the thread** (web/desktop): Snoozing the open thread returns you to the previous thread. If there is none or it is snoozed too, a sidebar snooze moves to the next thread in the list.

### Archive when done

Archiving a working thread schedules the archive for when it is done. Thread menus (and swipe-right on mobile), the row's hover archive button, the command palette, and the archive keybinding offer **Archive when done** while a turn runs. An agent can also schedule it for its own thread ("archive this thread when you're done") or another thread.

- **What it waits for**: The turn and its checkpoint, subagents, and commands or monitors the agent waits on. Other background commands, such as dev servers, keep running after the thread archives. An idle thread archives right away.
- **Queued messages**: Archiving discards the thread's queued messages when it archives right away, and its side chats' queued messages either way. It asks first and names the count.
- **Cancel**: A pending archive shows an archive icon in its row. Choose **Cancel pending archive** from the menu or hover button, or press the archive keybinding again. A new message, Stop, a failed turn, or a workspace change also cancels it; automatic follow-ups such as subagent results don't. If the final checkpoint fails, the thread stays unarchived and the archive status shows the error. A pending archive survives a server restart.
- **Where you land** (web/desktop): Archiving the open thread yourself returns you to the previous thread (or a new thread), and **Undo** brings you back. An archive the agent requested or that ran when done leaves the thread on screen so you can read its final message.
- **Remove the worktree**: Ask the agent to remove the worktree when the thread archives. The branch is always kept. Removal needs a clean worktree on a branch that is not a project checkout, unused by other unarchived threads, and not the target of a pending worktree switch. If it is dirty at archive time, the thread archives and the worktree stays; the archive status gives the reason. Unarchiving or messaging the thread before removal finishes keeps the worktree.

### Find recently archived threads

The thread list ends with an **Archived** shelf of recently archived threads, folded to a count by default. Open one to read it; sending a message or choosing **Unarchive** restores it. Unarchive a row directly, or delete it from its context menu (long-press on mobile). **View all archived threads** opens the full archive in Settings. Neither lists archived subagent threads.

- On web and desktop, the full archive groups threads like sidebar projects and follows the Settings scope. Search by title, project, path, environment, or model (`Cmd/Ctrl+F`).
- The shelf follows the sidebar's environment and project filters on web and desktop, and hides during a search or filter on mobile. Set its size with **Recent archived threads** in **Settings → Extras** (web and desktop) or **Settings → General** (mobile).

## Link a pull request

The server automatically links open PRs matching an unsettled thread's branch. On web/desktop, right-click any PR link in a thread and choose **Link to thread** or **Unlink from thread** to override it. Linked PRs participate in auto-settlement.

## Find and reference work

- **Command palette** (`Cmd/Ctrl+K`): Searches threads across connected environments by title, branch, PR, project, and message contents (use `"exact phrase"` for exact matches). On mobile, use the thread list search (or `Cmd+K` on iPad with a keyboard).
- **Copy reference**: Copies the linked PR URL if one exists, otherwise a thread link that pastes into any composer as a thread chip. Use **Copy → Thread** (or **Copy thread** on mobile) to force a thread link, or **Thread ID** for scripts and the `t3` CLI.

## View two threads side by side

In a wide web or desktop window, choose **Open split view** in the thread header, or **Open thread in split view…** in the command palette. Threads you pick from the sidebar or palette then open in the pane you are working in. Drag the divider to resize, or hover it to swap threads, switch the second thread, or close the split. `mod+\` focuses the other pane and `mod+shift+\` swaps them. With no right-panel tab open, `mod+w` closes the active pane's thread and keeps the other; snoozing a thread in either pane, or archiving it yourself, does the same.

## Usage limits, subagents, and thread details

- **Usage limits**: When a provider hits a rate/usage limit (**Limited**), press **Resume** in an empty composer after reset (or send a message). If the provider reports a reset time, choose **Resume at reset** or **Snooze until reset**—or enable defaults in **Settings → Threads** (**Resume after usage limits** / **Snooze until limits reset**).
- **Subagents**: Follow delegated work from the conversation card or **Agents**. Stopping a parent thread also stops its delegated subagents; archiving it while they run [archives it when they finish](#archive-when-done). Subagents started internally by the provider are read-only; message the parent thread instead.
- **Working and Monitoring**: When a turn ends while work it started keeps running, the thread list shows **Working** for live subagents and workflows, and **Monitoring** when only watch loops remain (a monitor, a PR watch, or a command left running such as a test run or dev server). Such work still lets the thread complete and notify unless the agent says it waits on it. The conversation lists it with a **Stop** button; settling or archiving also stops it.
- **Running dev servers** (web/desktop): The thread details card lists local servers started by the thread's terminals or Claude agent with their ports. Click one to open it in the browser panel, or **Stop** to end it (macOS/Linux only).
- **Customize thread details**: Right-click the thread details card or open **Settings → Appearance → Thread details** to show/hide rows.

## Identify environments

Development and Nightly environments can show artwork at the top of the sidebar and in the send button. Under environment identification in Settings, choose the running channel's artwork, the other channel's artwork, **Version pill**, or **None**. Packaged Dev builds show Dev artwork only when you choose it. Custom themes use the version pill because T3 Code cannot recolor their palette safely.

## Open a thread beside the one you are in

On web and desktop, subagents, side chats, and [threads on linked machines](./remote-access.md#read-a-linked-machines-threads) open as a tab in the right panel by default so your main thread stays visible.

![The right panel, highlighted, open beside a thread. Its + button opens a new tab: Browser, Terminal, Files, Diff, Pull request, Linked items, Device, or Side chat](./images/right-panel.webp)

- Hold `Cmd`/`Ctrl` while clicking (or middle-click) to open in the main view instead.
- Change the default in **Settings → Chat → Open subagents and side chats in**.
- From a right-panel tab, choose **Open in main view** to promote it.
- On mobile, they open in the inspector where available, or full screen otherwise.

## Side chats

Ask a quick side question about a thread without polluting its history. A side chat starts with the parent thread's context, folder, model, and permissions while the parent keeps working.

- **Start** (web/desktop): Send `/side <question>` or `/btw <question>`, or choose **Side chat** from the right panel's **+** menu.
- **Find later**: Listed under **Side chats** in thread details (web/desktop) or above the composer (mobile); hidden from the main sidebar.
- **Bring results back**: Click **Add to chat** in the side chat, or `@`-mention its title in the parent composer (not readable by external OpenCode servers).
- **Lifecycle**: Closing an unused side chat deletes it. Deleting or archiving the parent thread deletes or archives its side chats.

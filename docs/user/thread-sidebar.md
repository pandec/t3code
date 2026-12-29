# Working with threads

Use a separate thread for each task. Choose **New worktree** when a task needs its own Git branch and working directory; threads sharing a checkout share its branch, so T3 Code blocks branch switches while one is running.

## Start a thread

- **Web and desktop**: **New thread** opens the project picker when you have multiple open projects (unless the sidebar is filtered to one project). `Shift`-click to start in the current project. To reuse an existing worktree, choose **New thread in this worktree** from the branch toolbar.
- **Mobile**: **New thread** uses the current, filtered, or last-opened project. Disable **Settings → General → Use last project** to pick every time.
- **Defaults**: New threads inherit your last mode. See [how T3 Code chooses the model](composer.md#custom-models-and-defaults).

### Start without a project

Threads don't require a project. Pick **No project** (or press `mod+alt+n` on web/desktop) to start a scratch thread in `~/.t3/scratch/<date>-<slug>-<id>`.

- Deleting a scratch thread leaves its folder on disk.
- Git branch, worktree, and diff controls are hidden (and scratch threads are unavailable if your T3 data directory itself is inside a Git repo).
- Choose **Turn into project** from the thread menu to make the folder a project in place. To start a repository, choose **Initialize Git** in [Git actions](./source-control.md#show-git-actions).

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
- **Pin and reorder**: Pin a thread from its menu (on web and desktop, also from the pin button that appears when you hover or focus its card, or `Cmd/Ctrl+Shift+P` for the open thread), or drag threads between **Pinned**, **Active**, and **Settled** (or drag out of **Snoozed** or **Parked** to wake). On mobile, use **Arrange threads** or **Move up / Move down** in the thread menu. Custom order syncs across devices (requires an up-to-date server). Pinned threads don't settle automatically; settling removes the pin.
- **Fold sections**: **Pinned** and **Active** fold to a thread count; each device remembers the fold state and keeps the open thread visible. On web and desktop, unsent drafts get their own foldable **Drafts** section at the top.
- **Undo** (web/desktop): Unpinning, settling, snoozing, parking, unparking, archiving, or discarding a draft shows a 5-second **Undo** toast (`mod+z`). Undo also restores a snooze that settling cleared, but a thread snoozed **Until it's done** stays awake, because settling stopped its work. With **Archive confirmation** on, every archive path (menus, command palette, shortcut) asks first.
- **Mobile swipes** — Customize the left swipe in **Settings → Thread rows → Swipe actions**. Swipe right for Pin or Unpin, Fork, and Archive. A full swipe right triggers the [archive action](#archive-when-done) regardless of your left-swipe settings.
- **Row layout** (web/desktop): Arrange what each thread card shows in **Settings → Appearance → Sidebar row layout**. Until you save a layout, the **Compact thread cards** and **Provider icon** choices in **Settings → Extras** pick the default; **Hover** shows a placed provider icon only while you hover the row.
- **Titles**: Choose **Regenerate title** from a thread's menu, or customize title style in **Settings → Threads → Text generation → Thread title instructions** (global or per-project).

### Working section (beta)

Enabled by default (**Settings → General → Working section**, per device). Unpinned threads that are actively running—or waiting on subagents, watched PRs, or monitors—collapse into a **Working** section below Active, and return to the top of Active when they finish, fail, or need input. Threads in a group (beta) stay with their group in Active or Pinned.

On web and desktop, drag a thread in **Active** to change its position. When a thread returns from **Working**, it goes to the top of **Active**. The other threads keep their order.

### Thread groups (beta)

Enable **Settings → Labs → Thread groups** for each machine. The setting belongs to the machine, so web, desktop, and mobile all follow it. Turning it on switches off [Thread groups (BD)](#thread-groups-bd) on that machine. A group keeps threads with a shared goal together in the sidebar. Its threads can be in different projects and on different machines.

**Add to group** and **Move to group** hide a group once all its threads are settled. Reopen a thread to list the group again. Typing a listed group's name joins it. Typing a settled group's name creates a separate group.

- **Add threads** (web/desktop): Open a thread's sidebar menu and choose **Add to group…**. When the menu has more organize actions, it is under **Organize**. In the dialog, pick a group, or type a name and click **Create group**. **Remove from group** takes a thread out.
- **Add threads** (mobile): Long press a thread and open **More** (iOS) or **More → Organize** (Android). **Add to group** lists the groups to join and **New group…**, which asks for a name. When there is no group to join, **Add to group…** asks for a name right away. For a thread already in a group, **More → Group** (iOS) lists the other groups, **New group…**, and **Remove from group**; on Android, **Move to group** and **Remove from group** show.
- **Add several threads** (web/desktop): Select the threads and right-click one of them. Choose **Add to group**, then pick a group or **New group…**. When there is no group to join, **Add to group…** opens the same dialog. In both menus, **Add** becomes **Move** when the thread, or any selected thread, is already in a group.
- **Start a thread in a group**: Choose **New thread in group** in the group's **⋯** menu. It opens a draft that joins the group when you send it. When the group's threads are in more than one project or on more than one machine, pick where the thread starts. The draft is separate from the project's normal new-thread draft.
- **Drag** (web/desktop): In **Pinned** and **Active**, drop a thread on a group's heading or between its threads to add it. Drag a thread out of the group to remove it. Drag the heading to move the whole group. In **Active**, groups list above ungrouped threads.
- **Threads an agent starts**: When a thread starts another thread, the new thread joins its group. If the first thread has no group, both join a new group named after it. This also applies to a thread started on a linked machine when both machines have the setting on. A fork joins the group of the thread you forked, and a thread with no group joins a new group with its first fork. Subagents, side chats, delegated tasks, and workflow steps do not join groups, and a thread one of them starts gets no new group. A thread you take out of a group stays out. If you take the first thread out, the next thread it starts joins a new group with it.
- **Ask an agent**: Agents can read each thread's group and add or remove threads, on this machine and on linked machines. Ask one to organize your threads, or schedule a task that keeps them organized. Agents can also choose an icon for a group.
- **What each row shows**: On web and desktop, grouped rows follow your sidebar row settings and show the provider icon without the model name. On mobile, rows show only the details that differ between the group's threads.
- **Collapse a group**: Click or tap its heading. Groups in **Snoozed**, **Parked**, and **Settled** start collapsed. On web and desktop, a collapsed group shows its most urgent thread status in place of the count. Mobile shows a status dot. Working and waiting threads take priority over unread results. The thread you have open stays visible. Each device remembers which groups you opened or closed.
- **Act on the group**: Right-click the group's heading or open its **⋯** menu (web/desktop), or long press the heading or tap its **⋯** (mobile). It ungroups the group's threads, or opens **Edit group** to change its name and icon. Pin, settle, reopen, snooze, and wake act on the threads under that heading. **Unpin group** in **Pinned** unpins every pinned thread in the group, also threads in other projects and snoozed threads. Snoozed threads stay snoozed. A group with threads in more than one section has a heading in each. Each thread still has its own menu and hover controls. **Settled** lists a large group one page at a time: a count such as **10+** means more of the group's settled threads are below **Show more**.
- **Order**: A group stays in place while its threads run, ask for input, or finish, also with the **Working** section on. The first thread in the group lists first, and new threads join below the others. Snoozed and settled threads stay in their sections.
- **Snoozed groups**: A thread you add to a group whose open threads on that machine are all snoozed is snoozed with them, until the latest wake time set when it joins. Settled and archived threads do not count, and a thread that waits on you stays awake.

While the setting is off for a machine, its threads use [Thread groups (BD)](#thread-groups-bd). Its agents cannot see or change Labs groups. The threads keep their groups, which show again when you turn the setting on. A group with threads on several machines shows only the threads from machines that have it on.

Use web or desktop to drag threads into or out of a group or to add several selected threads at once. On mobile, **Arrange threads** shows unpinned members of a pinned group under its pins. Only the pinned threads have drag handles you can use there. Threads on a machine with an older server cannot join a group until you update it. Rename and ungroup do not reach archived threads, or older settled threads this device has not loaded.

### Group threads by project (beta)

Enable **Settings → Labs → Boring sidebar (group by project)** on web, desktop, or mobile (per device) to group active threads into collapsible project folders. Pinned threads stay above. Snoozed, Parked, and Settled stay below. In this mode, the Working section, Thread groups (BD) outside **Parked**, and active thread reordering are disabled (dragging a thread onto the composer on web/desktop still works). Grouped threads appear in their project's folder. On web and desktop, drop one idle thread on another project's folder on the same machine to open **Move to project…** with that project first.

On web and desktop, set **Settings → General → Project order** to **Manual**, then drag a project heading onto another heading to move the folder and its threads. Pinned projects stay above unpinned projects.

### Thread groups (BD)

Organize threads from any project or connected environment into named groups. Only one group system runs on a machine: turning on **Settings → Labs → Thread groups** switches Thread groups (BD) off there. Its threads then list as if they had no group, and its project's default group does not apply to new threads. The groups, memberships, and defaults stay saved and come back when you turn the Labs setting off.

- **Manage** (web/desktop): Choose **New thread group (BD)** or **Manage Thread groups (BD)** in the command palette, or add a **Thread groups (BD)** toolbar button in **Settings → Extras → Sidebar**. Each group gets its own foldable header. In the dialog, drag a group across the Active divider (or use the arrows) to place it above or below Active; new groups start below.
- **Color**: In the dialog, pick a color beside a group's name, or clear it there. It marks the group's header and a rail beside its threads. The fill of a thread still shows its project's accent. If the color button is missing, update the server. Connected servers that are not updated keep syncing groups without colors.
- **Park a group**: Right-click its header (long press on mobile) and choose **Park group**. See [Park threads](#park-threads).
- **Status**: A folded group shows a dot for its most urgent thread: needs you, failed, working, or done and unread.
- **Row height**: Threads in groups show as full cards by default. In **Settings → Extras → Sidebar → Thread groups (BD) rows** (**Settings → Thread rows** on mobile), choose one-line rows for folded groups or for all groups. Each device has its own setting. On one-line rows, hover shows snooze, settle, mark as active, and archive; pin and fork are in the thread menu.
- **Move threads**: Drag a thread onto a group header or between its rows, or use **Move to group (BD)** from the thread menu or **Move current thread to group (BD)** in the palette. Cmd/Ctrl-click several threads to move them together; failed threads stay selected so you can retry.
- **New threads**: Start in Active. Pick a group below the new-thread heading, or use **New thread in group (BD)…** in the palette. Forks join their source thread's group.
- **State**: Each thread belongs to one group, saved on its server so every connected device sees it. Pinned, snoozed, settled, and archived threads remember their group and return to it. Grouped threads still auto-settle. Removing a group returns its active threads to Active. Requires an updated server.
- **Mobile**: Shows the same groups, colors, and order. Use **Arrange threads** to move threads between groups; **Move up** and **Move down** stay within the current group. Create and manage groups on web or desktop.

## Filter threads

- **Projects**: On web and desktop, open **Projects** beside Search and pick a project. `Shift`-click to pick several. **All projects** shows everything again. You can also right-click a thread and choose **Filter by** its project.
- **Environments**: If you have multiple environments, expand **All environments** in the same menu and uncheck the ones you want to hide. This also hides their drafts and search results. Check **All environments** to show everything again. New environments appear by default. If you hide the last environment that contains your selected project, the filter switches to **All projects**. If you uncheck every environment, the app remembers the project and restores it when you select an environment that contains it.
- **Active work**: The bolt button (beside the **Projects** menu on web and desktop, before the filters on iPhone, beside the filter button on iPad and Android) shows only threads that are working, monitoring, waiting, need you, or are marked active. Threads stay listed after their work stops until you turn the filter off; snoozing, archiving, or settling removes them. **Include Done threads in active filter** (**Settings → Extras** on web and desktop, **Settings → General** on mobile) adds threads with unread completed replies. On mobile, long-press a thread to mark or unmark it as active.

## Settle, snooze, and archive

| Action      | When to use          | Effect                                                                                                                                                                                                               |
| ----------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Settle**  | Task is done for now | Moves to **Settled**; stays searchable; any new message reactivates it. Closes idle terminals (and stops actions with `stopOnSettle: true`).                                                                         |
| **Snooze**  | Defer until later    | Hides until wake time (thread keeps working in the background). Wakes early on approvals, questions, errors, or new messages.                                                                                        |
| **Archive** | Out of the way       | Leaves the active list and search; lives in the sidebar's **Archived** shelf and **Settings → Archive**. A message you send unarchives it first; agents and scheduled tasks can't post to it until you unarchive it. |

> Tip: If a scheduled task targets a thread, settle it instead of archiving—archiving causes scheduled runs to fail.

### Settlement rules and hooks

- **Automatic settlement** runs even while your apps are closed. By default, the server settles a thread after 7 days of inactivity or when [its PR](#link-a-pull-request) merges or closes. Active work, pending questions or approvals, and background work the agent is waiting for block automatic settlement. Configure rules in **Settings → Threads** (per environment or **All environments**), including **Keep threads with a PR**. When an agent merges a PR or is woken by its merge or close, it can keep the thread open if work or a question for you is left.
- **Per-thread override**: Click the thread's title above the chat → **Auto-settle behavior → Never** to exempt a single thread. **Follow settings** returns it to the environment and project rules.
- **Drag-to-settle** (web/desktop): Press and drag down/up from a thread's **Settle**, **Un-settle**, or **Wake** button to act on a contiguous range (press `Esc` or release outside the list to cancel).
- **Offline settle/snooze**: Queues locally (**Pending** / **Waiting to sync**) and syncs on reconnect; remote changes take precedence if the thread changed in the meantime.
- **Worktree cleanup on settle**: Enable **Run in the thread's worktree when the thread settles** on a project action (or `"runOnSettle": true` in `t3.json`), e.g. `cargo clean`, to reclaim disk space automatically in worktree threads. If another thread is using the worktree, cleanup waits and retries. Threads that settle together in the same worktree share one cleanup run.

![Dragging down from one thread's Settle button selects the threads below it; releasing settles all of them and the Settled count goes up](./images/drag-to-settle.webp)

### Snooze options

Customize presets in **Settings → Threads → Snooze options** (durations like `3 hours` or times like `9:00 PM tomorrow`), or pick **Snooze → Custom…** for an exact date/time or duration. To put a thread away with no date, [park it](#park-threads) instead. Choose **Wake thread** to bring a thread back early.

- **Until it's done**: While the agent is mid-turn or its subagents still work, **Snooze → Until it's done** hides the thread until that work finishes, including the agent's follow-up on subagent results. Watch loops such as a dev server or a monitor don't hold it. These threads sit at the top of **Snoozed** and come back on their own, or earlier if they need attention (web, desktop, and mobile; requires server support).
- **Queued messages**: You can snooze a thread with queued messages; **Until it's done** waits for the last one. Removing, reordering, editing, or resuming queued messages wakes the thread.
- **Woke** (web/desktop) is green when work finishes and orange when a timer expires. Click **Woke** to dismiss it without opening the thread, or choose **Dismiss Woke notification** from the snooze menu.
- **Leaving the thread** (web/desktop): Snoozing the open thread leaves it on screen.

### Park threads

Park a thread that matters again in some weeks, not now. Parked threads move to a **Parked** section between Snoozed and Settled, which starts folded. They stay there until you bring them back.

- **Park and unpark**: Choose **Park** from the thread menu, the menu for several selected threads, or the command palette. A parked thread offers **Unpark** instead. You can also assign a shortcut to **Thread: Park**, which does both.
- **Browse by group**: Inside Parked, threads sit under their [Thread groups (BD)](#thread-groups-bd) group. Threads without a group come first. Each header shows how much of the group is parked, such as **6 of 9** or **all 6**; settled threads do not count. Each row shows how long ago you parked it. A group with some parked threads shows in both places. When all its listed threads are parked, only Parked shows it.
- **Park a group**: Right-click a group's header (long press on mobile) and choose **Park group**. It parks the threads listed under that header, folded or not. With a project, environment, or work filter on, that means the threads the filter shows. Pinned threads stay in Pinned. Threads snoozed until a set time or until they're done keep that and come back on their own.
- **Threads that stay**: A thread that waits on you or is still starting cannot be parked. T3 Code tells you how many stayed. If a machine is offline, its threads are parked when it reconnects, and the header does not count them as parked until then.
- **Unpark a group**: Open the same menu on the group's header in Parked and choose **Unpark group**. It brings back every parked thread of the group, also ones a filter hides.
- **Coming back**: A parked thread returns to its group when you send it a message, or when it asks a question, needs an approval, or fails. Opening it to read does not unpark it, and search still finds it. **Undo** reverses a park or unpark, a whole group in one step.

### Archive when done

Archiving a working thread schedules the archive for when it is done. Thread menus (and swipe-right on mobile), the row's hover archive button, the command palette, and the archive keybinding offer **Archive when done** while a turn runs. An agent can also schedule it for its own thread ("archive this thread when you're done") or another thread.

- **What it waits for**: The turn and its checkpoint, subagents, and commands or monitors the agent waits on. Other background commands, such as dev servers, keep running after the thread archives. An idle thread archives right away.
- **Queued messages**: Archiving discards the thread's queued messages when it archives right away, and its side chats' queued messages either way. It asks first and names the count.
- **Cancel**: A pending archive shows an archive icon in its row. Choose **Cancel pending archive** from the menu or hover button, or press the archive keybinding again. A new message, Stop, a failed turn, or a workspace change also cancels it; automatic follow-ups such as subagent results don't. If the final checkpoint fails, the thread stays unarchived and the archive status shows the error. A pending archive survives a server restart.
- **Where you land** (web/desktop): An archived thread stays on screen so you can read its final message. If you archived it yourself and opened another thread, **Undo** brings you back.
- **Remove the worktree**: Ask the agent to remove the worktree when the thread archives. The branch is always kept. Removal needs a clean worktree on a branch that is not a project checkout, unused by other unarchived threads, and not the target of a pending worktree switch. If it is dirty at archive time, the thread archives and the worktree stays; the archive status gives the reason. Unarchiving or messaging the thread before removal finishes keeps the worktree.

### Find recently archived threads

The thread list ends with an **Archived** shelf of recently archived threads, folded to a count by default. Open one to read it; sending a message or choosing **Unarchive** restores it. Unarchive a row directly, or delete it from its context menu (long-press on mobile). **View all archived threads** opens the full archive in Settings. Neither lists archived subagent threads.

- On web and desktop, the full archive groups threads like sidebar projects and follows the Settings scope. Use `Cmd/Ctrl+F` for fuzzy search by title, project, path, environment, or model. If an environment is unavailable, you can still search the others.
- The shelf follows the sidebar's environment and project filters on web and desktop, and hides during a search or filter on mobile. Set its size with **Recent archived threads** in **Settings → Extras** (web and desktop) or **Settings → General** (mobile).

## Link a pull request

The server automatically links open PRs matching an unsettled thread's branch. On web/desktop, right-click any PR link in a thread and choose **Link to thread** or **Unlink from thread** to override it.

Merging or closing a PR can settle the thread if you opened it there, checked it out there, or linked it yourself. This also applies to other PRs in the same stack. While any linked PR is open, merging or closing another PR cannot settle the thread.

An agent can also designate a PR for review when it launches a dedicated thread. That PR can settle the review thread even in a separate worktree. A fork keeps the PR link but loses the review designation. Asking for a review in an existing thread or having the agent link a PR for context doesn’t give it that designation.

## Find and reference work

- **Command palette** (`Cmd/Ctrl+K`): Searches threads across connected environments by title, branch, PR, project, and message contents (use `"exact phrase"` for exact matches). On mobile, use the thread list search (or `Cmd+K` on iPad with a keyboard).
- **Copy reference**: Copies the linked PR URL if one exists, otherwise a thread link that pastes into any composer as a thread chip. Use **Copy link** in the thread menu (or **Copy thread** on mobile) to force a thread link, or **Copy other → Thread ID** for scripts and the `t3` CLI.

## View two threads side by side

In a wide web or desktop window, choose **Open split view** in the thread header, or **Open thread in split view…** in the command palette. Threads you pick from the sidebar or palette then open in the pane you are working in. Drag the divider to resize, or hover it to swap threads, switch the second thread, or close the split. `mod+\` focuses the other pane and `mod+shift+\` swaps them. With no right-panel tab open, `mod+w` closes the active pane's thread and keeps the other; snoozing a thread in either pane, or archiving it yourself, does the same.

## Usage limits, subagents, and thread details

- **Usage limits**: When a provider hits a rate/usage limit (**Limited**), press **Resume** in an empty composer after reset (or send a message). If the provider reports a reset time, choose **Resume at reset** or **Snooze until reset**—or enable defaults in **Settings → Threads** (**Resume after usage limits** / **Snooze until limits reset**). If the provider refuses a scheduled resume without giving a new reset time, T3 Code retries after 2, 5, and 15 minutes. Choose **Cancel auto-resume** or stop the thread to cancel the next retry.
- **Subagents**: Follow delegated work in the conversation or tap the agent count beside the collapsed work duration on mobile. On web and desktop, you can also use **Lineage** or the right panel's **Subagents** tab. With proactive panels enabled, the tab opens automatically when a new subagent starts. After you dismiss it, it stays closed until another subagent starts or you reopen it. Stopping a parent thread also stops its delegated subagents. Archiving it while they run [archives it when they finish](#archive-when-done). Subagents started internally by the provider are read-only. Message the parent thread instead.
- **Working and Monitoring**: When a turn ends while work it started keeps running, the thread list shows **Working** for live subagents and workflows, and **Monitoring** when only watch loops remain (a monitor, a PR watch, or a command left running such as a test run or dev server). A PR watch holds completion until the PR merges or closes, or the agent stops watching. Other commands and monitors hold completion only if the agent waits for them. The conversation lists it with a **Stop** button; settling or archiving also stops it.
- **Running dev servers** (web/desktop): The thread details card lists local servers started by the thread's terminals or Claude agent with their ports. Click one to open it in the browser panel, or **Stop** to end it (macOS/Linux only).
- **Customize thread details**: Right-click the thread details card or open **Settings → Appearance → Thread details** to show or hide rows. [Git actions](./source-control.md#show-git-actions) is hidden by default on web and desktop.

## Identify environments

Development and Nightly environments can show artwork at the top of the sidebar and in the send button. Under environment identification in Settings, choose the running channel's artwork, the other channel's artwork, **Version pill**, or **None**. Packaged Dev builds show Dev artwork only when you choose it. Custom themes use the version pill because T3 Code cannot recolor their palette safely.

## Open a thread beside the one you are in

On web and desktop, subagents, side chats, and [threads on linked machines](./remote-access.md#read-a-linked-machines-threads) open as a tab in the right panel by default so your main thread stays visible.

![The right panel, highlighted, open beside a thread. Its + button opens a new tab: Browser, Terminal, Files, Diff, Pull request, Linked items, Device, or Side chat](./images/right-panel.webp)

- Hold `Cmd`/`Ctrl` while clicking (or middle-click) to open in the main view instead.
- Change the default in **Settings → Chat → Open subagents and side chats in**.
- From a right-panel tab, choose **Open in main view** to promote it.
- On mobile, they open in the inspector where available, or full screen otherwise.

## Pop a thread out into its own window (beta)

In the desktop app, enable **Settings → Labs → Thread pop-out windows**. Then choose **Pop out into window** from the thread's title menu, its right-click menu in the sidebar, or the command palette. You can also bind a key to `thread.popout`. The thread opens in its own window, so you can keep it on another screen while you work in the main window.

- A pop-out shows one thread with its thread details, terminal, and right panel. Files, diffs, pull requests, and commands you open or run there stay in that window. It has no thread list.
- To bring a thread back, choose **Return to main window** from the pop-out's title menu, or **Bring back here** in the main window. Closing the pop-out also returns the thread, and leaves the main window where it is. A running turn and open terminals continue.
- When you follow a link to another thread from a pop-out, its own window comes forward if it has one. Otherwise, the thread opens in the main window. A quote takes you to the quoted text in the window that shows it.
- New threads, Settings, and the command palette open in the main window. The pop-out stays open.
- A browser tab that the desktop app hosts stays in the main window. Its tab in the pop-out offers **Return to main window to view browser**. Side chats and other threads opened as right-panel tabs show again when the thread returns.
- Pop-outs close with the main window.

## Side chats

Ask a quick side question about a thread without polluting its history. A side chat starts with the parent thread's context, folder, model, and permissions while the parent keeps working.

- **Start** (web/desktop): Send `/side <question>` or `/btw <question>`, or choose **Side chat** from the right panel's **+** menu.
- **Ask about a passage** (web/desktop): Select text in an assistant message or an HTML preview in the chat and click **Ask in side chat**. A new side chat opens with the selection quoted in its composer. Nothing is sent until you send it, and the parent thread's draft stays as it is. The action shows once the thread's worktree is set up, and needs a server that supports side chats.
- Side chats stay in their original project. To continue in another project, choose **Fork from this response** under a reply, then move the new thread. On web and desktop, **Context from** links back to the thread that supplied the side chat's context.
- **Turn into a full thread**: Send `/detach` in the side chat. The same conversation moves to the thread list and no longer follows its parent. Your next message also tells the agent that it can now do any work, including changing files. This cannot be undone.
- **Find later**: Listed under **Side chats** in thread details (web/desktop) or above the composer (mobile); hidden from the main sidebar.
- **Bring results back**: Click **Add to chat** in the side chat, or `@`-mention its title in the parent composer (not readable by external OpenCode servers).
- **Lifecycle**: Closing an unused side chat deletes it. Deleting or archiving the parent thread deletes or archives its side chats.

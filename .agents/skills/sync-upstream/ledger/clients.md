# Clients: panes, sidebar, mobile, voice, settings

No watchpoint covers this area; the sync owner applies it while resolving conflicts.

## Panes, palette, links

- Desktop pop-outs are upstream's full single-thread workspace with their own router and key scope; the fork's split-pane gate (`isThreadPaneActive`) applies only in the main window, and pop-out listeners bind to the owner window. Gate new pane-local keyboard handlers with `isThreadPaneActive`, and route thread navigation through `openThreadInActivePane`/`useThreadLinkClick`. Palette and thread actions, new upstream ones included, target the active pane's thread (`currentThreadRef`), not the routed one.
- Desktop app links (`t3code*://new|threads`) accept only the running build's scheme (`DesktopClerk.openAppLink`); `pair` links stay scheme-agnostic.
- Ctrl+Tab stays on the fork's recent threads: drop upstream's `thread.next`/`thread.previous` Ctrl+Tab defaults, their late migrations and the tests for them.
- `RecentThreadSwitcher` handles both recent-thread commands and the legacy `thread.lastVisited` binding. Keep recording focused-pane visits, including drafts, for the fork's return after archive or snooze even on web, where Ctrl+Tab is unbound.
- The fork keeps its palette submenus, accents, actions and row spacing over upstream's palette; current-thread rows come from upstream's `CommandPaletteThreadActions`.
- Linear links in web messages (linear.app URLs, bare team keys) open the fork Linear panel; upstream's issue tracker owns every other issue link.
- Queued-edit recovery keeps the fork's append-and-rescue (`queuedMessageEdit.ts`) over upstream's discard-on-occupied-draft rules.

## Thread lists and sidebar

- The Working section uses client-runtime's `isThreadWorking`, which carries the fork's Monitoring rule.
- One group system runs per environment: `threadGroupsEnabled` on selects upstream groups, off selects Thread groups (BD). `environmentThreadsAtom` strips the inactive system's membership (`group` or `customGroupId`); fork group UI and defaults gate through `customThreadGroups{Active,Available,Mode}` (`@t3tools/shared/threadGroups`), never raw capability or setting reads.
- The fork keeps the context meter that upstream removed: `contextWindowMeterEnabled` and its Labs `LegacyFeaturesSection` row.
- Fork lists and counts (groups, archives, prewarm, offline overlay, Ctrl+Tab) filter with `isListedThreadLineage`. Upstream tag hiding also covers fork lists and open split panes; adopt its off-shell archive blocking only while it is enabled.
- Web keeps the fork's project allowlist, hidden projects and environment filter; upstream's last-used new-thread project applies only when they show it (`readSidebarProjectFilter`). Upstream's multi-project select stays dropped: delete upstream files only it uses, such as `ProjectComboboxRow.tsx`.
- Opening a thread that a project filter hides adds that project to the scope, or unhides only that project, in either pane. An archived or missing project clears the project filters. The environment filter still clears.
- Cards pin from the fork's hover action (upstream's card pin button stays dropped), and the fork keeps its two-rail minimap.
- Upstream's `threadRowLayout.ts` is the only row renderer on web and mobile. Fork Extras settings only seed its default (`forkSidebarDefaultStoredLayout`); a saved layout wins.
- Web `Sidebar.tsx` keeps the fork's `partitionSidebarThreads` and shelves (upstream's `deriveThreadListShelves` has no secondary-pane route key): port upstream Sidebar edits onto the fork file instead of resolving its hunks.

## Mobile

- The mobile list runs on upstream's partition, shelves and search, plus the fork lineage filter, pinned shelf, until-done order and Monitoring. Upstream project folders own Active when on. Otherwise the machine's group system groups Active (BD groups with `threadGroupsEnabled` off, upstream groups with it on, which also group the other shelves).
- The RN app keeps the fork's `threadList.ts` builder although upstream moved it to client-runtime (`buildThreadListRowItems`), so client-runtime must keep exporting the layout helpers it imports. Port upstream edits of the shared builder into it until the two merge.
- App-store rating prompts and the rating row stay off in both mobile apps (`storeRatingsEnabled`).
- Fork row-menu items ride upstream's `layoutThreadListRowMenuActions`, with the archive toggle and Delete in every branch.
- Existing-thread drafts carry no model (staged settings), so upstream's draft-model reconciliation stays inert: drop its tests that need a pick on an existing-thread draft.
- Mobile Settings is a workspace tab: open pages with `openSettings(navigation, page)`; typecheck does not catch stale `SettingsSheet` routes.
- Android icons live in `AppSymbol.android.tsx`: port fork `AppSymbolName`s there.

## Voice

- Fork message listening owns the `messageSpeech` HttpApi group, so upstream owns `voice`.
- Fork speech scripts and summaries go through `TextGeneration`'s `generate(...)` router.
- Voice input pauses listening while recording (`setListeningRecordingActive` in web `voiceInputSession.ts` and RN `VoiceInputProvider.tsx`). Scope dictation shortcuts and Escape to the owner window and focused split pane (`targetRef`). Keep the recording keyed to the original draft across edits and focus changes.
- Upstream's Read aloud and fork Message listening coexist on assistant rows but share one speech setup: listening and voice replies synthesize through `CloudSpeech`/`LocalSpeechSynthesis` (`voice/RecordingSpeech.ts`) with the keys in `cloudSpeechCredentials`. Clients send their `readAloud` choice with each listening request (`readAloudRecordingVoice`); the server keeps the last one in `voice.speech` for voice replies.
- Fork OpenRouter style instructions ride upstream's speech path: `instructions` on `ReadAloudSettings` and `SpeechSynthesisRequest`, applied in `CloudSpeech`'s OpenRouter request (`openRouterStyle`). Recordings also pass `CloudSpeech.stream` a longer `stallTimeout` than Read aloud's 30 seconds. `LocalSpeechSynthesis.installChanges` (published by `download`, `link`, `remove`) refreshes listening availability in `ws.ts`. Keep them when upstream edits that request or the Read aloud settings UI (web `ReadAloudSettingsSection`, mobile `ReadAloudSection`).

## Settings secrets

- The fork's usage-source key goes through `mapForkSecrets` after upstream's `mapSecretFieldGroups` (`settingsSecrets.ts`), under its existing store name. A sent value wins over a stale redaction flag.

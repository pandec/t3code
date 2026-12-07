# Clients: panes, sidebar, mobile, voice, settings

No watchpoint covers this area; the sync owner applies it while resolving conflicts.

## Panes, palette, links

- Gate new pane-local keyboard handlers with `isThreadPaneActive`, and route thread navigation through `openThreadInActivePane`/`useThreadLinkClick`. Palette and thread actions, new upstream ones included, target the active pane's thread (`currentThreadRef`), not the routed one.
- Desktop app links (`t3code*://new|threads`) accept only the running build's scheme (`DesktopClerk.openAppLink`); `pair` links stay scheme-agnostic.
- The fork keeps its palette submenus, accents, actions and row spacing over upstream's palette; current-thread rows come from upstream's `CommandPaletteThreadActions`.
- Linear links in web messages (linear.app URLs, bare team keys) open the fork Linear panel; upstream's issue tracker owns every other issue link.
- Queued-edit recovery keeps the fork's append-and-rescue (`queuedMessageEdit.ts`) over upstream's discard-on-occupied-draft rules.

## Thread lists and sidebar

- The Working section uses client-runtime's `isThreadWorking`, which carries the fork's Monitoring rule.
- The fork keeps the context meter that upstream removed: `contextWindowMeterEnabled` and its Labs `LegacyFeaturesSection` row.
- Fork lists and counts (groups, archives, prewarm, offline overlay, Ctrl+Tab) filter with `isListedThreadLineage`. Upstream tag hiding also covers fork lists and open split panes; adopt its off-shell archive blocking only while it is enabled.
- Web keeps the fork's project allowlist, hidden projects and environment filter; upstream's last-used new-thread project applies only when they show it (`readSidebarProjectFilter`). Upstream's multi-project select stays dropped: delete upstream files only it uses, such as `ProjectComboboxRow.tsx`.
- The route reveal clears whichever fork filter hides the opened thread.
- Cards pin from the fork's hover action (upstream's card pin button stays dropped), and the fork keeps its two-rail minimap.
- Upstream's `threadRowLayout.ts` is the only row renderer on web and mobile. Fork Extras settings only seed its default (`forkSidebarDefaultStoredLayout`); a saved layout wins.
- Web `Sidebar.tsx` keeps the fork's `partitionSidebarThreads` and shelves (upstream's `deriveThreadListShelves` has no secondary-pane route key): port upstream Sidebar edits onto the fork file instead of resolving its hunks.

## Mobile

- The mobile list runs on upstream's partition, shelves and search, plus the fork lineage filter, pinned shelf, until-done order and Monitoring. Upstream project folders own Active when on, custom groups otherwise.
- Fork row-menu items ride upstream's `layoutThreadListV2RowMenuActions`, with the archive toggle and Delete in every branch.
- Existing-thread drafts carry no model (staged settings), so upstream's draft-model reconciliation stays inert: drop its tests that need a pick on an existing-thread draft.
- Mobile Settings is a workspace tab: open pages with `openSettings(navigation, page)`; typecheck does not catch stale `SettingsSheet` routes.
- Android icons live in `AppSymbol.android.tsx`: port fork `AppSymbolName`s there.

## Voice

- Fork message listening owns the `messageSpeech` HttpApi group, so upstream owns `voice`. Server `VoiceTranscription` stays for Telegram voice notes, and `ServerConfig.speechToText` stays on the wire for older clients.
- Fork speech scripts and summaries go through `TextGeneration`'s `generate(...)` router.
- `useEnvironmentSpeechInput` pauses listening while recording (`setListeningRecordingActive`), and split-mounted composers bind the chord with `targetRef`.
- Upstream's Read aloud and fork Message listening coexist on assistant rows with separate settings.

## Settings secrets

- Fork secrets (usage-source key, Telegram token) go through `mapForkSecrets` after upstream's `mapSecretFieldGroups` (`settingsSecrets.ts`), under their existing store names. A sent value wins over a stale redaction flag. The Telegram link code is a client-only redaction in `serverSettings.ts`.

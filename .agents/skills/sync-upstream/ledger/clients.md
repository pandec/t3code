# Clients: panes, sidebar, mobile, voice, settings

No watchpoint covers this area; the sync owner applies it while resolving conflicts.

## Panes, palette, links

- Desktop pop-outs are upstream's full single-thread workspace with their own router and key scope; the fork's split-pane gate (`isThreadPaneActive`) applies only in the main window, and pop-out listeners bind to the owner window. Gate new pane-local keyboard handlers with `isThreadPaneActive`, and route thread navigation through `openThreadInActivePane`/`useThreadLinkClick`. Palette and thread actions, new upstream ones included, target the active pane's thread (`currentThreadRef`), not the routed one.
- Desktop app links (`t3code*://new|threads`) accept only the running build's scheme (`DesktopClerk.openAppLink`); `pair` links stay scheme-agnostic.
- Ctrl+Tab uses upstream's defaults and upstream's `RecentThreadSwitcher`. The fork adds two things: the switcher records and opens threads in the focused split pane, and saved history shortcuts survive. Leave out upstream's late migrations that turn `thread.recent.*` into sidebar order, and keep the alias for the old `thread.lastVisited` name in the contracts `keybindings.ts`.
- Snoozing or archiving the open thread leaves the reader on it: drop upstream's forward navigation (snooze) and new draft (archive).
- The fork keeps its palette submenus, accents, actions and row spacing over upstream's palette; current-thread rows come from upstream's `CommandPaletteThreadActions`.
- Linear links belong to upstream's issue tracker; the fork's Linear panel, link previews and API are removed.
- Queued-edit recovery keeps the fork's append-and-rescue (`queuedMessageEdit.ts`) over upstream's discard-on-occupied-draft rules.

## Thread lists and sidebar

- The Working section uses client-runtime's `isThreadWorking`, which carries the fork's Monitoring rule.
- One group system runs per environment: `threadGroupsEnabled` on selects upstream groups, off selects Thread groups (BD). `environmentThreadsAtom` strips the inactive system's membership (`group` or `customGroupId`); fork group UI and defaults gate through `customThreadGroups{Active,Available,Mode}` (`@t3tools/shared/threadGroups`), never raw capability or setting reads.
- The fork keeps the context meter that upstream removed: `contextWindowMeterEnabled` and its Labs `LegacyFeaturesSection` row.
- Fork lists and counts (groups, archives, prewarm, offline overlay) filter with `isListedThreadLineage`. Upstream tag hiding also covers fork lists and open split panes; adopt its off-shell archive blocking only while it is enabled.
- Web uses upstream's project scope, environment filter, header and `Projects` menu (`SidebarThreadHeader`, `SidebarProjectScopeMenu`). The fork adds its work filter and thread group buttons through the header's `projectScope` slot (`SidebarHeaderExtras.tsx`), a **Filter by** project item in the thread menu, and a second `resolveSidebarRouteReveal` call for the other split pane. The recent-archive shelf follows the same scope.
- Cards pin from the fork's hover action (upstream's card pin button stays dropped), and the fork keeps its two-rail minimap.
- Upstream's `threadRowLayout.ts` is the only row renderer on web and mobile. Fork Extras settings only seed its default (`forkSidebarDefaultStoredLayout`); a saved layout wins.
- Web `Sidebar.tsx` is upstream's file with fork hooks. Resolve its conflicts hunk by hunk. Fork code lives in `apps/web/src/components/sidebar/`; put new fork code there too:
  - `forkSidebarThreads.ts` replaces upstream's `useSidebarThreads` and `partitionSidebarThreads` (custom groups, foldable shelves, work filters, held drops; upstream's `deriveThreadListShelves` has no secondary-pane route key). When upstream changes those two functions in `Sidebar.tsx`, port the change there.
  - `sidebarSplitRow.ts` (split pane row and reveal), `SidebarRecentArchive.tsx`, `SidebarShelfHeaders.tsx`, `SidebarHeaderExtras.tsx`, `sidebarActiveWork.ts` and `forkThreadActions.ts` (custom group menus, action errors).

## Mobile

- The mobile list runs on upstream's partition, shelves and search, plus the fork lineage filter, pinned shelf, until-done order and Monitoring. Upstream project folders own Active when on. Otherwise the machine's group system groups Active (BD groups with `threadGroupsEnabled` off, upstream groups with it on, which also group the other shelves).
- The RN app keeps the fork's `threadList.ts` builder although upstream moved it to client-runtime (`buildThreadListRowItems`), so client-runtime must keep exporting the layout helpers it imports. Port upstream edits of the shared builder into it until the two merge.
- App-store rating prompts and the rating row stay off in both mobile apps (`storeRatingsEnabled`).
- Fork row-menu items ride upstream's `layoutThreadListRowMenuActions`, with the archive toggle and Delete in every branch.
- Existing-thread drafts carry no model (staged settings), so upstream's draft-model reconciliation stays inert: drop its tests that need a pick on an existing-thread draft.
- Mobile Settings is a workspace tab: open pages with `openSettings(navigation, page)`; typecheck does not catch stale `SettingsSheet` routes.
- Android icons live in `AppSymbol.android.tsx`: port fork `AppSymbolName`s there.

## Voice

- Message listening and message summaries are removed; `messageSpeech` code now serves agent voice replies only. `RecordingSpeech` synthesizes them through `CloudSpeech`/`LocalSpeechSynthesis` with the keys in `cloudSpeechCredentials`, in the voice stored in `voice.speech` (set in Settings → Extras). Clients subscribe only where the `voiceReplies` capability is on.
- Voice input pauses voice replies while recording (`setListeningRecordingActive` in web `voiceInputSession.ts` and RN `VoiceInputProvider.tsx`), and Read aloud and voice replies pause each other. Scope dictation shortcuts and Escape to the owner window and focused split pane (`targetRef`). Keep the recording keyed to the original draft across edits and focus changes.
- Fork OpenRouter style instructions ride upstream's speech path: `instructions` on `ReadAloudSettings` and `SpeechSynthesisRequest`, applied in `CloudSpeech`'s OpenRouter request (`openRouterStyle`). Recordings also pass `CloudSpeech.stream` a longer `stallTimeout` than Read aloud's 30 seconds. Keep them when upstream edits that request or the Read aloud settings UI (web `ReadAloudSettingsSection`, mobile `ReadAloudSection`).

## Settings secrets

- The fork's usage-source key goes through `mapForkSecrets` after upstream's `mapSecretFieldGroups` (`settingsSecrets.ts`), under its existing store name. A sent value wins over a stale redaction flag.

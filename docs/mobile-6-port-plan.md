# Vega Desktop · Mobile 6 feature port

Planning baseline — mobile 6.0.0 at `286dbef3` and desktop 2.4.0 at `6845a57`. Desktop 3.0 is a proposed milestone. This plan makes no version or release changes.

## What users should be able to do

1. Open Feed, discover a show, inspect it, and update a connected list without installing a provider.
2. Import a list, find a title in Library, link it to a provider the user installed, test a stream, and play it. Removing that link leaves the list entry intact.
3. Watch an episode in the built-in player or MPV, confirm an ambiguous episode once, and see the correct progress on each connected list. Recover from one service being offline without repeating successful updates.
4. Upgrade an existing desktop profile and keep its library, local media, history, settings, providers and sources.

## Boundaries

- Exclude all download and followed-show work, including their UI, storage, automation, backups and migrations. Preserve existing desktop behavior. Shared identity or playback changes need regression coverage for existing callers.
- Never install, seed or recover providers or provider repositories automatically. Only explicit user addition or requested import/restore may add them. Feed rows and external metadata are independent of provider installation. A missing provider stays missing.
- Target installed Tauri desktop on Windows, macOS and Linux. Keep the shared web and TV builds working. Expose features there only where the host supports them. Full browser and TV account parity is a separate decision.
- Keep desktop's updater, player engines, torrent consent, proxy controls, ambient mode and navigation. Exclude mobile distribution, purchases, Android services, package migration, mobile OTA and phone-specific layout changes.
- Prefer portable TypeScript from mobile with desktop adapters for networking, storage, OAuth, native IPC and notifications. Build React desktop controls with existing CSS, dialogs, focus handling and settings search. Avoid a new cross-repository dependency for the initial port.

## Delivery order

Each numbered group is a proposed reviewable change. Land tests with the implementation. Keep incomplete entry points hidden until the corresponding user flow works.

### 1. Baseline and provider contracts

**1A · Inventory and fixtures**

- Compare mobile `src/lib/{providers,tracking,feed,library,localContent}` and settings against desktop. Record each behavior as present, missing, partial, platform-specific or excluded. Include mobile test cases and defaults in the comparison.
- Capture a synthetic 2.4 profile, an empty profile, an old backup, a legacy provider response, a filtered catalog, a sequel split across seasons and a local series. Use test-only fixtures outside packaged assets.
- Record baseline desktop tests, web build, startup time and memory, Library scrolling and player behavior before changing shared code.

**1B · Provider compatibility**

- Extend desktop `src/lib/providers/types.ts`, its provider bridge and sandbox serialization together. Support optional external IDs, capability detection, catalog filters, custom options and provider-defined link identities. Verify filter values reach the provider, cancellation works and legacy providers still receive compatible calls.
- Scope identity to provider and title. Retain season and episode where links repeat. Read older history keys as a fallback and avoid merging unrelated titles by name. Scope new identity use to metadata, history, linking and tracking.
- Audit Extensions for multi-source selection, manifest display names, array metadata and direct removal of deprecated providers. Reuse existing support. Require explicit selection and confirmation for changes.

**Exit** — Old and new provider fixtures pass. Empty install, upgrade, failed restore and opening Feed add zero providers or sources. Existing configured sources remain unchanged.

### 2. Accounts and service access

**2A · Desktop adapters and early sign-in test**

- Extend the existing Tauri deep-link setup and `src/lib/services/sourceIntent.ts` with separate dispatch for source links and tracker callbacks. Test an already running app, cold launch, second instance, cancellation, timeout, duplicate callback, wrong state and unrelated links.
- Verify registered callback URLs, client IDs, API access and branding requirements for each service before building the full UI. Validate AniList fragment delivery and MAL authorization code exchange on packaged builds. Confirm Trakt device authorization and QR flow. Document any service registration still required.
- Route requests through trusted app networking in `src/platform`. Keep account authorization outside provider code and provider proxies. Store tokens in an OS-backed credential store, isolate accounts and redact logs. Never export tokens, OAuth state, verifiers or private credentials through backup or sync.

**2B · Social & Tracking settings**

- Add a searchable subpage in `src/pages/SettingsPage.tsx`. Port the tracker registry and account lifecycle for Trakt, AniList and MyAnimeList. Include connect, cancel, retry, session refresh, account name and disconnect.
- Show a content-sized confirmation before opening MAL or AniList in the system browser. Keep Trakt device code, QR, expiry and retry. Handle revoked access without looping on sign-in.
- Separate connected account state from automatic tracking consent. On disconnect stop pending sends, clear account-specific caches and prevent old updates from reaching a different account.

**Exit** — Each service can connect, survive restart and disconnect. Invalid callbacks have no side effects. Provider links still work. No secrets appear in backup, sync, logs or provider context.

### 3. Manual tracking and anime mapping

**3A · Matching and mapping**

- Port mobile `src/lib/tracking/{types,episode,anime,combined,mappings,registry,storage}.ts` and service adapters as needed. Prefer known service IDs and mapped IMDb/TMDB IDs. Offer search, inspect, manual match, rematch and unlink for uncertain matches.
- Consume the existing mobile mapping manifest on `main`. Validate the pinned database, size, checksum and structure before replacing the last good copy. Support mapping enablement, automatic refresh, manual refresh and clear. Keep matching usable offline or after a failed update.
- Cover split seasons, sequels, specials, unknown totals, mismatched IDs and manual overrides. Keep source-independent tracking separate from provider-specific matches.

**3B · Track dialog**

- Add Track to `MetaPage.tsx` for provider and local titles. Reuse it in Library and Feed. Match mobile's entry-point visibility. In Info show setup choices with no accounts, open a single eligible tracker directly, and show a picker for multiple eligible trackers. Respect anime-only filtering and explain an empty eligible set.
- Support watched state, season and episode selection, earlier episodes where supported, list status, rating, lowering anime progress and confirmed deletion. Distinguish deleting an online entry from unlinking a local match.
- Combine MAL and AniList only when both are connected and the option is enabled. Display each service's progress, highlight discrepancies and report partial failure per service. Retry only the failed write. Show loading on the pressed action and prevent duplicate submission.

**Exit** — A user can manage a provider title, a local title and a standalone external title. Tests cover zero, one and multiple accounts, partial success, account switching and unavailable mapping data.

### 4. Library and local media

**4A · External lists**

- Port mobile `externalListTypes`, `externalListParser`, `externalListApi`, search and view logic into desktop `src/lib/library`. Support mobile's accepted Trakt, MAL and AniList list URLs, account lists, pagination, refresh, invalid or private lists and cached offline views.
- Extend `LibraryPage.tsx` with searchable local and imported tabs, tab management and counts. Preserve collections, selected tab, filters and scroll on navigation. Removing an imported tab must leave the remote list untouched.

**4B · Shared title actions**

- Build one external title menu for Library and Feed. Include metadata, source-independent Track, provider search, base and alternate title suggestions, stream test, link, change link and unlink. Omit the text-only Share action.
- Prefer the originating tracker for external titles. Allow manual tracking with zero installed providers. Show an explicit route to manage providers when playback needs one. Test streams without adding history, triggering scrobbles or changing list status.
- Reuse desktop local file access. Port missing import management, metadata correction, local watched progress and removal actions. Separate forgetting an entry from deleting files, with explicit confirmation for filesystem deletion. Handle missing drives and inaccessible paths.

**Exit** — Import → find → track works without a source. Link → test → play → unlink works with a user-installed provider. Local and remote entries with the same name remain distinct.

### 5. Feed and discovery

**5A · Data and configuration**

- Port mobile `src/lib/feed` types, catalog adapters, defaults, cache, hero artwork and store. Cover TMDB presets and lists, Trakt discovery and lists, AniList discovery, seasonal and sequel rows, MAL discovery and lists, local/imported Library rows and user-installed provider catalogs.
- Implement supported filters per catalog, including type, genre, language, year, sort, period, current season and custom provider options. Include service, account, filters and page in cache keys. Cancel stale requests, deduplicate pages, limit concurrency and isolate row failures.
- Keep private rows account-scoped. Respect hidden content and provider availability. Never create a provider from a default row, imported catalog or stale link.

**5B · Desktop UI**

- Register a lazy Feed route in `src/App.tsx` and sidebar entry. Keep Home and its startup behavior. Reuse `CatalogPage.tsx`, shared title actions and Search suggestions where compatible.
- Add configurable hero and search, artwork fallbacks, horizontal rows, expanded catalogs and a row editor with add, reorder, hide, configure and remove. Include required TMDB attribution. Preserve focus and scroll after opening details or returning from playback.
- Test mouse wheel, horizontal drag, keyboard, remote focus, narrow windows, high DPI, empty results, long titles and slow connections. Load visible rows first and avoid fetching hidden catalogs.

**Exit** — Feed remains navigable with zero providers, a disconnected account, one failed API and offline cached data. Custom ordering survives restart. Opening a title uses the same actions as Library.

### 6. Automatic playback tracking

**6A · Session and queue**

- Port mobile `playback.ts`, `queue.ts` and rating prefetch. Connect one session per title, episode and account set to `PlayerPage.tsx`, the built-in HTML/libmedia engines and `useMpvPlayer.ts`. Reuse desktop's watched percentage setting. Keep local history independent of network success.
- Handle start, pause, resume, seek, completion, replay, stream switch, next episode and player teardown. Ignore invalid duration, trailers, stream tests and unsupported live playback. For VLC or external launchers without reliable progress use manual tracking only.
- Persist pending writes per account, deduplicate completion, preserve order and handle rate limits, offline retry, expired credentials and permanent errors. Ensure a queued automatic update cannot overwrite a newer manual correction. Provide pending count and manual retry.

**6B · Prompts and preferences**

- Port automatic tracking, per-title opt-in, guessed episode confirmation, always-confirm, mark earlier episodes, anime-only, combined preferences and optional post-watch ratings. Match mobile defaults and precedence with tests.
- Keep confirmation compact in small windows and fullscreen. Coordinate with up-next, player exit and focus restoration. Skip must suppress that update. Enable optional success toast only for acknowledged automatic writes, once per successful service, including delayed retries.

**Exit** — Run the same playback sequence against each engine. Verify pause → resume sends a new start, completion sends once, skip sends nothing, and offline → restart → retry updates only the intended account. Confirm MPV overlays remain usable in fullscreen.

### 7. Desktop integrations and remaining parity

- Implement opt-in Discord Rich Presence through local desktop Discord IPC. Separate generic activity from sharing the current title. Clear presence on stop, logout or disabling it. Handle missing Discord and reconnection. Exclude provider URLs, tokens and file paths.
- Compare control opacity, metadata artwork, local import shortcuts, search suggestions, settings layout and TV focus with mobile. Implement missing desktop equivalents and verify contrast, scaling and keyboard shortcuts.
- Compare desktop proxy routing, DNS behavior and torrent privacy controls with mobile. Address confirmed desktop gaps using existing native services. Test failed connections and process ownership. Keep existing P2P consent and seeding choices.
- Audit desktop update policy separately. Require a desktop-specific version policy and supported distribution path before enabling enforcement. Never apply Android version codes or store rules to desktop. Test offline startup and invalid policy data.

**Exit** — Unsupported host features degrade cleanly. No Discord activity without consent. Existing update, proxy and playback paths still pass regression tests.

### 8. Backup, compatibility and release

- Define versioned storage keys during each phase. Extend `src/lib/backup.ts`, backup dialogs and validation for Feed configuration, list definitions, links and eligible preferences. Keep account caches, pending updates and credentials device-local. Explicitly review the sync allowlist.
- Test desktop 2.4 restore, selected mobile 6 sections, merge, replace, malformed files, duplicate import and missing providers. Show unsupported sections in the preview. A Feed or Library restore must never install a referenced provider. Preserve existing user-configured providers and sources.
- Run TypeScript, desktop and web builds, Node regressions, browser tests, Rust checks and packaged smoke tests. Existing entry points include `npm run build`, `npm run test:platform`, `npm run test:security`, `npm run test:libmedia`, `npm run test:proxy` and `npm run test:web`. Add targeted tests for the new modules. Run relevant TV builds when shared navigation or host code changes.
- Compare cold startup, idle memory, long Feed scrolling, large libraries and repeated playback against phase 1. Review regressions before release. Test upgrade with a copy of a real profile and rollback with the pre-upgrade backup.
- Publish a platform checklist covering packaged Windows, macOS and Linux sign-in, credential storage, MPV, Discord, external players and restart recovery. Record untested combinations explicitly. Use mocks for automated writes and dedicated test accounts for live changes.

**Exit** — Release candidate passes the four user journeys, preserves old data and passes security and provider-empty checks. Record remaining platform limitations and decide the release number before tagging.

## Dependencies and parallel work

| Work | Needs | Can overlap |
| --- | --- | --- |
| Accounts and OAuth proof | Baseline | Provider contract work |
| Manual tracking | Accounts and title identity | Library parser and fixtures |
| Library title actions | Manual tracking | Feed catalog adapters |
| Feed UI | Shared title actions and catalog adapters | Playback session and queue |
| Playback automation | Manual tracking and stable identity | Feed UI and Discord IPC |
| Backup and tests | Each new data model | Every phase, with final cross-version tests |

The first usable milestone is a packaged desktop build that connects a tracker and updates a title manually with no provider installed. The second adds Library and Feed discovery. The third adds automated playback and desktop integrations. Release follows compatibility testing.

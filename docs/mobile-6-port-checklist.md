# Vega Desktop · Mobile 6 Feature Port Checklist

Baseline: Vega Desktop `2.4.0` (kept unchanged — version bump and release tagging deferred until manual/packaged sign-off).

All changes are local in `vega-desktop`. No providers or provider sources are bundled, preinstalled, or seeded. Downloads and followed shows are excluded.

## Phase status

| Phase | Scope | Status |
| --- | --- | --- |
| 1 | Baseline, provider contracts, catalog filters, optional external IDs, capabilities, stable link identity | Implemented & unit-tested |
| 2 | OAuth deep links, OS keyring credentials, Trakt/AniList/MAL accounts, Social & Tracking settings | Implemented & unit-tested |
| 3 | Manual tracking, AniBridge anime mapping cache with verification, Track dialog, combined MAL & AniList | Implemented & unit-tested |
| 4 | Library external list imports (Trakt/MAL/AniList), shared title actions, stream testing, local media management | Implemented & unit-tested |
| 5 | Feed discovery (TMDB/Trakt/AniList/MAL/Library/Providers), filters, hero, caching, row editor | Implemented & unit-tested |
| 6 | Automatic playback tracking, persistent per-account queue, rating prefetch, compact player prompts & preferences | Implemented & unit-tested |
| 7 | Opt-in Discord Rich Presence (local IPC), player control opacity, empty Home shortcuts, proxy crash recovery, desktop-only update policy | Implemented & unit-tested |
| 8 | Cross-version backup & restore (Feed, External Lists, eligible preferences, unsupported section preview), regression suites & builds | Implemented & verified |

## Core user journeys

1. **Zero-provider discovery & manual tracking**: Empty Home offers **Open Feed**, **Open Extensions**, and **Import local media**. Feed opens and navigates with zero installed providers; TMDB/tracker discovery works independently of provider installation.
2. **Import → Link → Test → Play → Unlink**: External lists import from Trakt/MAL/AniList URLs or usernames, attach to user-installed providers or local files, test streams without affecting history/trackers, and unlink without removing list entries.
3. **Playback automation & recovery**. Built-in HTML, Libmedia, and MPV share one session per `(title, episode, account set)`. Pause → resume emits a new start, completion sends once, and skipping a confirmation sends nothing. Pending updates stay with their original service and account. Rate-limited writes retry automatically after the delay if that account is still connected. Manual progress corrections supersede older automatic writes. Rating edits keep pending progress. VLC and external launchers remain manual-only.
4. **Upgrade compatibility**. Desktop `2.4` backups restore cleanly. Mobile `6` backups display `followedShows` as skipped. Restoring Feed or External Lists never installs referenced providers. Merging providers preserves existing source URLs, modules and enabled states. Invalid provider records stop the restore before other sections change.

## Storage key & privacy inventory

| Key / Prefix | Stored in | Backed up? | Synced? | Notes |
| --- | --- | --- | --- | --- |
| `feed-config-v1` | `mainStorage` | Yes (`feed`) | No | Catalog rows, ordering, filters, hero/search toggles |
| `library-imported-lists` | `mainStorage` | Yes (`externalLists`) | No | Imported list definitions (no caches or tokens) |
| `library-external-attachments` | `mainStorage` | Non-local only | No | Provider links only; `provider === "local"` kept device-local |
| `discordPresenceEnabled`, `discordPresenceDetails` | `mainStorage` | Yes (`settings`) | No | Both default `false` (strictly opt-in) |
| `tracking:anime-only:anilist`, `tracking:anime-only:myanimelist` | `mainStorage` | Yes (`settings`) | No | Non-secret service filters |
| `tracking:mapping-enabled`, `tracking:mapping-auto-update`, `tracking:auto-update-toast-v1` | `mainStorage` | Yes (`settings`) | No | Non-secret tracking toggles |
| `playerControlStyle` (`controlOpacity`, `backgroundOpacity`) | `mainStorage` | Yes (`settings`) | No | Defaults `1` / `0`; legacy saves upgrade cleanly |
| `tracking:pending-v1:*` | `mainStorage` | **No** | **No** | Device-local per-account offline queue |
| `tracking:match-v1:*`, `tracking:title-enabled-v1:*`, `tracking:manual-edit-v1:*`, `tracking:auto-enabled-v1:*`, `tracking:combine-anime` | `mainStorage` | **No** | **No** | Account-scoped state stays device-local |
| Tracker OAuth tokens & client secrets | OS keyring (`tracker_credentials.rs`) | **No** | **No** | Never written to WebView storage, backups, sync, or logs |
| Feed / external list / AniBridge caches | `cacheStorage` / app cache | **No** | **No** | Rebuilt on demand |

`syncService.ts` allowlist was checked via automated test: contains no tracker credentials, tracking queues, manual matches, external attachments, or Feed configuration.

## Automated verification executed

The review ran on Windows in `vega-desktop`. The browser suites use synthetic media and isolated test storage.

| Suite | Result | Coverage |
| --- | --- | --- |
| Node | 305/305 passed | All `tests/*.test.mjs` except the separate webOS browser check, plus `scripts/tests/provider-axios-redirects.test.mjs`. Includes tracking, backup, Feed, Library, Discord privacy, provider updates and required app updates. |
| `npm run test:libmedia:browser` | 28/28 passed | Explicit provider installation, player, sandbox, consent, gamepad and TV navigation through Feed |
| Isolated provider playback | 3/3 passed | Delayed title metadata, separate watched marks and resume targets for episodes sharing an ID, actual playback of the selected episode |
| `npm run test:web` | 14/14 passed | Production startup, empty providers and sources after opening Feed, removed sources with cached titles, responsive layout and playback |
| `npm run test:webos:compat` | 1/1 passed | Production webOS UI in Chromium, empty startup, isolated provider execution, MKV playback, seeking, subtitles and audio switching |

### Rust checks and unit tests

  - `cargo check --manifest-path src-tauri/Cargo.toml --tests` — exit 0 (1 pre-existing dead-code warning in `src/stream_server.rs`: `parse_ffmpeg_source_video_pts`)
  - `discord_rpc::imp::tests` — **4/4 passed** (wire framing, text normalization, URL validation, activity JSON)
  - `anime_mapping::tests` — **2/2 passed** (TMDB reverse lookup, integrity-checked DB replacement)
  - `local_content::tests` — **4/4 passed** (folder listings, missing paths and confined video deletion in a temporary fixture)
  - Windows tracker credential tests — **4/4 passed** with a mock store. Covered legacy entries, long sessions, interrupted replacements and deletion.
  - The Windows test binaries needed a temporary Common Controls v6 manifest. Live credentials were untouched.

### Builds

`npm run build`, `npm run build:web`, `npm run build:webos`, `npm run build:tizen` and `npm run build:amazon-vega` passed. Vite reported large chunks and modules that are imported both statically and dynamically. The review did not run MSIX or TV packaging. Physical TV testing remains pending.

## Pending packaged-build & manual platform checklist

Record results before tagging a release:

| Check | Windows | macOS | Linux |
| --- | --- | --- | --- |
| Fresh install starts with zero providers and zero sources | Pending | Pending | Pending |
| Trakt device code + QR sign-in, restart persistence, disconnect | Pending | Pending | Pending |
| AniList OAuth fragment deep link (`vega://anilist/callback`), restart, disconnect | Pending | Pending | Pending |
| MAL OAuth PKCE code exchange (`vega://myanimelist/callback`), restart, disconnect | Pending | Pending | Pending |
| OS credential store isolation (Windows Credential Manager / Keychain / Secret Service) | Pending | Pending | Pending |
| Live manual & automatic tracking writes against dedicated test accounts | Pending | Pending | Pending |
| Offline → restart → reconnect → retry updates only the intended account | Pending | Pending | Pending |
| MPV fullscreen playback confirmation/rating prompt overlay & keyboard/TV focus | Pending | N/A | N/A |
| Built-in HTML / Libmedia playback prompt overlay & focus restoration | Pending | Pending | Pending |
| Discord local IPC (standard, Flatpak/Snap on Linux, missing Discord, reconnect, NSFW suppression) | Pending | Pending | Pending |
| VLC external player launch pauses in-app session and stays manual-only | Pending | Pending | Pending |
| ByeDPI / WARP kill, unexpected crash detection, and clean shutdown | Pending | Pending | Pending |
| Upgrade copy of real `2.4` profile + rollback using pre-upgrade backup | Pending | Pending | Pending |
| Cold startup, idle memory, long Feed scroll, large library, repeated playback profiling | Pending | Pending | Pending |

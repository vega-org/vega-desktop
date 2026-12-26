import { mainStorage } from "./storage/StorageService";

export type SettingsSubspaceId =
  | "account"
  | "player"
  | "subtitles"
  | "downloads"
  | "network"
  | "content"
  | "tracking"
  | "data"
  | "advanced";

export const SETTINGS_SUBSPACE_IDS: readonly SettingsSubspaceId[] = [
  "account",
  "player",
  "subtitles",
  "downloads",
  "network",
  "content",
  "tracking",
  "data",
  "advanced",
];

export function isValidSettingsSubspace(
  value?: string,
): value is SettingsSubspaceId {
  return Boolean(
    value && (SETTINGS_SUBSPACE_IDS as readonly string[]).includes(value),
  );
}

export interface SettingsSearchEntry {
  label: string;
  section: string;
  subspace?: SettingsSubspaceId;
  target?: string;
  targets?: string[];
  keywords?: string;
  tauriOnly?: boolean;
  requiresUpdater?: boolean;
  hideOnTvHost?: boolean;
}

const HISTORY_KEY = "settingsSearchHistory";
const MAX_HISTORY = 6;

export const SETTINGS_SEARCH_ENTRIES: SettingsSearchEntry[] = [
  // Account & Sync
  { label: "Vega Account & Sync", subspace: "account", section: "Account & Sync", keywords: "login sign in cloud sync account qr backup" },
  { label: "Cloud sync", subspace: "account", section: "Account & Sync", keywords: "sync settings history continue watching library feed providers" },
  { label: "Profile picture on Settings icon", section: "Appearance", keywords: "avatar profile icon sidebar settings" },

  // Main: Appearance
  { label: "UI Scale", section: "Appearance", keywords: "zoom size text menus controls" },
  { label: "Accent Color", section: "Appearance", keywords: "theme primary color" },
  { label: "Dynamic Info Page Theme", section: "Appearance", keywords: "artwork palette colors" },
  { label: "Continue Watching", section: "Appearance", keywords: "home row history resume" },

  // Main: Playback
  { label: "Player Engine", section: "Playback", hideOnTvHost: true, keywords: "builtin libmedia mpv playback" },
  { label: "Hardware Acceleration", targets: ["Hardware Acceleration", "Player Engine"], section: "Playback", hideOnTvHost: true, keywords: "gpu decoding mpv" },

  // Main: General
  { label: "TV / Controller Mode", section: "General", keywords: "spatial navigation gamepad remote" },
  { label: "Auto update providers", section: "General", keywords: "extensions automatic updates" },
  { label: "Provider verification windows", section: "General", keywords: "waf cloudflare block ask allow" },
  { label: "Browser Extension", section: "General", keywords: "chrome extension web browser" },

  // Main: About
  { label: "Check for Updates", targets: ["Check for Updates", "Vega Desktop", "Vega"], section: "About", requiresUpdater: true, keywords: "version update release notes" },

  // Subspace: Player Controls
  { label: "Mark as watched at", subspace: "player", section: "Player Controls", keywords: "watched percent threshold resume 85" },
  { label: "Seek Buttons", subspace: "player", section: "Player Controls", keywords: "10s rewind forward buttons" },
  { label: "Episode List Button", subspace: "player", section: "Player Controls", keywords: "sidebar drawer edge button" },
  { label: "Split Player Control Row", subspace: "player", section: "Player Controls", keywords: "bottom bar split unified controls" },
  { label: "Player Controls Alignment", subspace: "player", section: "Player Controls", keywords: "alignment distributed center left right" },
  { label: "Left Controls Labels", subspace: "player", targets: ["Left Controls Labels", "Control Labels"], section: "Player Controls", keywords: "full short hidden icon labels" },
  { label: "Right Controls Labels", subspace: "player", targets: ["Right Controls Labels", "Split Player Control Row"], section: "Player Controls", keywords: "full short hidden icon labels split" },
  { label: "Controls Opacity", subspace: "player", section: "Player Controls", keywords: "opacity transparency fade buttons timeline" },
  { label: "Controls Backdrop Opacity", subspace: "player", section: "Player Controls", keywords: "background opacity backdrop bar contrast" },
  { label: "Ambient lighting", subspace: "player", section: "Player Controls", keywords: "ambient glow light black bars letterbox mpv builtin" },
  { label: "Ambient intensity", subspace: "player", targets: ["Ambient intensity", "Ambient lighting"], section: "Player Controls", keywords: "ambient brightness glow strength" },
  { label: "Ambient spread", subspace: "player", targets: ["Ambient spread", "Ambient lighting"], section: "Player Controls", keywords: "ambient edge spread glow radius" },
  { label: "Ambient responsiveness", subspace: "player", targets: ["Ambient responsiveness", "Ambient lighting"], section: "Player Controls", keywords: "ambient speed smooth latency ms" },
  { label: "VLC Player", subspace: "player", section: "Player Controls", tauriOnly: true, keywords: "external player vlc" },
  { label: "VLC Path", subspace: "player", targets: ["VLC Path", "VLC Player"], section: "Player Controls", tauriOnly: true, keywords: "external player vlc executable path" },
  { label: "External Player", subspace: "player", section: "Player Controls", tauriOnly: true, keywords: "android app chooser" },
  { label: "Enable P2P Torrents", subspace: "player", section: "Player Controls", tauriOnly: true, keywords: "torrent p2p magnet ip privacy" },
  { label: "Allow Torrent Seeding", subspace: "player", section: "Player Controls", tauriOnly: true, keywords: "torrent seed leech upload p2p" },

  // Subspace: Subtitles
  { label: "Font Family", subspace: "subtitles", section: "Subtitles", keywords: "subtitle captions font" },
  { label: "Font Size", subspace: "subtitles", section: "Subtitles", keywords: "subtitle captions text size" },
  { label: "Font Weight", subspace: "subtitles", section: "Subtitles", keywords: "subtitle captions bold weight" },
  { label: "Text Color", subspace: "subtitles", target: "Subtitle Color", section: "Subtitles", keywords: "subtitle color" },
  { label: "Outline & Shadow", subspace: "subtitles", targets: ["Outline Size", "Outline Color", "Shadow Style"], section: "Subtitles", keywords: "subtitle edge shadow outline" },
  { label: "Bottom Padding", subspace: "subtitles", section: "Subtitles", keywords: "subtitle position margin offset" },
  { label: "Character Encoding", subspace: "subtitles", section: "Subtitles", keywords: "subtitle charset encoding utf8 bengali bangla mojibake" },

  // Subspace: Downloads
  { label: "Download Directory", subspace: "downloads", section: "Downloads", tauriOnly: true, keywords: "download folder location path" },
  { label: "Concurrent Downloads", subspace: "downloads", section: "Downloads", tauriOnly: true, keywords: "queue parallel downloads" },
  { label: "Connections per Download", subspace: "downloads", section: "Downloads", tauriOnly: true, keywords: "multi connection speed" },

  // Subspace: Network & Proxy
  { label: "DNS over HTTPS", subspace: "network", section: "Network & Proxy", tauriOnly: true, keywords: "doh cloudflare google adguard isp" },
  { label: "Cloudflare WARP Mode", subspace: "network", section: "Network & Proxy", tauriOnly: true, keywords: "warp cloudflare masque proxy vpn isp" },
  { label: "Anti-DPI Mode (ByeDPI)", subspace: "network", section: "Network & Proxy", tauriOnly: true, keywords: "byedpi anti dpi proxy packet split isp" },

  // Subspace: Content & Privacy
  { label: "Hide NSFW providers", subspace: "content", section: "Content & Privacy", keywords: "adult 18+ nsfw hide extensions" },
  { label: "Hide NSFW from Continue Watching", subspace: "content", section: "Content & Privacy", keywords: "adult 18+ nsfw history privacy" },
  { label: "Excluded Qualities", subspace: "content", section: "Content & Privacy", keywords: "hide 360p 480p 720p 1080p 4k uhd" },
  { label: "TMDB API Key", subspace: "content", section: "Content & Privacy", keywords: "story metadata key" },
  { label: "Trakt", subspace: "tracking", section: "Social & Tracking", tauriOnly: true, keywords: "connect account device code" },
  { label: "AniList", subspace: "tracking", section: "Social & Tracking", tauriOnly: true, keywords: "connect account anime" },
  { label: "MyAnimeList", subspace: "tracking", section: "Social & Tracking", tauriOnly: true, keywords: "connect account mal anime" },
  { label: "Combine MAL & AniList", subspace: "tracking", section: "Social & Tracking", tauriOnly: true, keywords: "combined anime tracking sync" },
  { label: "Playback tracking", subspace: "tracking", section: "Social & Tracking", tauriOnly: true, keywords: "automatic scrobble watched playback" },
  { label: "Automatic tracking", subspace: "tracking", targets: ["Playback tracking", "Social & Tracking"], section: "Social & Tracking", tauriOnly: true, keywords: "auto scrobble trakt anilist mal" },
  { label: "Require per-title opt-in", subspace: "tracking", targets: ["Playback tracking", "Social & Tracking"], section: "Social & Tracking", tauriOnly: true, keywords: "opt in info page enable" },
  { label: "Confirm guessed episodes", subspace: "tracking", targets: ["Playback tracking", "Social & Tracking"], section: "Social & Tracking", tauriOnly: true, keywords: "guess confirm episode prompt" },
  { label: "Always confirm episodes", subspace: "tracking", targets: ["Playback tracking", "Social & Tracking"], section: "Social & Tracking", tauriOnly: true, keywords: "always ask confirm episode" },
  { label: "Mark earlier episodes", subspace: "tracking", targets: ["Playback tracking", "Social & Tracking"], section: "Social & Tracking", tauriOnly: true, keywords: "trakt catch up earlier episodes" },
  { label: "Show toast on automatic update", subspace: "tracking", targets: ["Playback tracking", "Social & Tracking"], section: "Social & Tracking", tauriOnly: true, keywords: "toast notification auto update" },
  { label: "Discord activity", subspace: "tracking", section: "Social & Tracking", tauriOnly: true, keywords: "discord rich presence rpc status" },
  { label: "Show what I'm watching", subspace: "tracking", targets: ["Discord activity", "Discord Rich Presence"], section: "Social & Tracking", tauriOnly: true, keywords: "discord details title episode poster" },
  { label: "Anime episode mapping", subspace: "tracking", section: "Social & Tracking", tauriOnly: true, keywords: "anibridge match database episodes seasons" },

  // Subspace: Data & Storage
  { label: "Backup", subspace: "data", section: "Data & Storage", tauriOnly: true, keywords: "export import restore backup json" },
  { label: "Clear Watch Progress", subspace: "data", section: "Data & Storage", keywords: "clear resume positions sync" },
  { label: "Clear WebView Data", subspace: "data", section: "Data & Storage", keywords: "cookies site storage verification clear" },
  { label: "Clear App Cache", subspace: "data", section: "Data & Storage", keywords: "clear cache metadata catalog" },

  // Subspace: Updates & Diagnostics
  { label: "Download Updates in Vega", subspace: "advanced", section: "Updates & Diagnostics", requiresUpdater: true, keywords: "auto install app updates" },
  { label: "Auto Check for Updates", subspace: "advanced", section: "Updates & Diagnostics", requiresUpdater: true, keywords: "startup update check" },
  { label: "Update Channel", subspace: "advanced", section: "Updates & Diagnostics", requiresUpdater: true, keywords: "stable beta internal prerelease channel" },
  { label: "OTA Updates", subspace: "advanced", section: "Updates & Diagnostics", tauriOnly: true, requiresUpdater: true, keywords: "js ui over the air bundle" },
  { label: "Check for OTA Updates", subspace: "advanced", section: "Updates & Diagnostics", tauriOnly: true, requiresUpdater: true, keywords: "ota manifest github check" },
  { label: "Current Bundle", subspace: "advanced", section: "Updates & Diagnostics", tauriOnly: true, requiresUpdater: true, keywords: "ota reset built-in sha256 verified" },
  { label: "Developer Tools Shortcuts", subspace: "advanced", section: "Updates & Diagnostics", tauriOnly: true, keywords: "devtools f12 inspector" },
  { label: "Detailed Logging", subspace: "advanced", section: "Updates & Diagnostics", tauriOnly: true, keywords: "debug bug report logs" },
  { label: "Export Logs", subspace: "advanced", section: "Updates & Diagnostics", tauriOnly: true, keywords: "save logs bug report" },
];

export function searchDesktopSettings(query: string): SettingsSearchEntry[] {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  return SETTINGS_SEARCH_ENTRIES.filter((entry) => {
    const searchable = `${entry.label} ${entry.section} ${entry.keywords ?? ""}`.toLowerCase();
    return terms.every((term) => searchable.includes(term));
  });
}

export function getRecentSettingsSearches(): string[] {
  return mainStorage.getArray<string>(HISTORY_KEY) || [];
}

export function recordSettingsSearch(query: string): string[] {
  const trimmed = query.trim();
  if (!trimmed) return getRecentSettingsSearches();
  const next = [
    trimmed,
    ...getRecentSettingsSearches().filter(
      (item) => item.toLowerCase() !== trimmed.toLowerCase(),
    ),
  ].slice(0, MAX_HISTORY);
  mainStorage.setArray(HISTORY_KEY, next);
  return next;
}

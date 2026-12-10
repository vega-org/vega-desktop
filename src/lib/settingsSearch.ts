import { mainStorage } from "./storage/StorageService";

export interface SettingsSearchEntry {
  label: string;
  section: string;
  target?: string;
  targets?: string[];
  keywords?: string;
}

const HISTORY_KEY = "settingsSearchHistory";
const MAX_HISTORY = 6;

export const SETTINGS_SEARCH_ENTRIES: SettingsSearchEntry[] = [
  { label: "UI Scale", section: "Appearance", keywords: "zoom size text menus controls" },
  { label: "Accent Color", section: "Appearance", keywords: "theme primary color" },
  { label: "Dynamic Info Page Theme", section: "Appearance", keywords: "artwork palette colors" },
  { label: "Continue Watching", section: "Appearance", keywords: "home row history resume" },

  { label: "Seek Buttons", section: "Player", keywords: "10s rewind forward buttons" },
  { label: "Episode List Button", section: "Player", keywords: "sidebar drawer edge button" },
  { label: "Mark as watched at", section: "Player", keywords: "watched percent threshold resume 85" },
  { label: "Split Player Control Row", section: "Player", keywords: "bottom bar split unified controls" },
  { label: "Player Controls Alignment", section: "Player", keywords: "alignment distributed center left right" },
  { label: "Left Controls Labels", targets: ["Left Controls Labels", "Control Labels"], section: "Player", keywords: "full short hidden icon labels" },
  { label: "Right Controls Labels", section: "Player", keywords: "full short hidden icon labels split" },
  { label: "Player Engine", section: "Player", keywords: "builtin libmedia mpv playback" },
  { label: "Hardware Acceleration", section: "Player", keywords: "gpu decoding mpv" },
  { label: "VLC Player", section: "Player", keywords: "external player vlc" },
  { label: "External Player", section: "Player", keywords: "android app chooser" },

  { label: "Font Size", section: "Subtitles", keywords: "subtitle captions text size" },
  { label: "Font Family", section: "Subtitles", keywords: "subtitle captions font" },
  { label: "Text Color", target: "Subtitle Color", section: "Subtitles", keywords: "subtitle color" },
  { label: "Outline & Shadow", targets: ["Outline Size", "Outline Color", "Shadow Style"], section: "Subtitles", keywords: "subtitle edge shadow outline" },
  { label: "Character Encoding", section: "Subtitles", keywords: "subtitle charset encoding utf8 bengali bangla mojibake" },

  { label: "Download Directory", section: "Preferences", keywords: "download folder location path" },
  { label: "Concurrent Downloads", section: "Preferences", keywords: "queue parallel downloads" },
  { label: "Connections per Download", section: "Preferences", keywords: "multi connection speed" },
  { label: "Download Updates in Vega", section: "Preferences", keywords: "auto install app updates" },
  { label: "Auto Check for Updates", section: "Preferences", keywords: "startup update check" },
  { label: "Hide NSFW providers", section: "Preferences", keywords: "adult 18+ nsfw hide extensions" },
  { label: "Hide NSFW from Continue Watching", section: "Preferences", keywords: "adult 18+ nsfw history privacy" },
  { label: "Auto update providers", section: "Preferences", keywords: "extensions automatic updates" },
  { label: "Provider verification windows", section: "Preferences", keywords: "waf cloudflare block ask allow" },
  { label: "TV / Controller Mode", section: "Preferences", keywords: "spatial navigation gamepad remote" },
  { label: "Developer Tools Shortcuts", section: "Preferences", keywords: "devtools f12 inspector" },
  { label: "TMDB API Key", section: "Preferences", keywords: "story metadata key" },
  { label: "DNS over HTTPS", section: "Preferences", keywords: "doh cloudflare google adguard isp" },
  { label: "Excluded Qualities", section: "Preferences", keywords: "hide 360p 480p 720p 1080p 4k uhd" },
  { label: "Clear Watch Progress", section: "Preferences", keywords: "clear resume positions sync" },
  { label: "Clear WebView Data", section: "Preferences", keywords: "cookies site storage verification clear" },
  { label: "Clear App Cache", section: "Preferences", keywords: "clear cache metadata catalog" },

  { label: "Check for Updates", targets: ["Check for Updates", "Vega Desktop", "Vega"], section: "About", keywords: "version update release notes" },
  { label: "Update Channel", section: "About", keywords: "stable beta internal prerelease channel" },
  { label: "Detailed Logging", section: "About", keywords: "debug bug report logs" },
  { label: "Export Logs", section: "About", keywords: "save logs bug report" },
  { label: "Backup", section: "About", keywords: "export import restore backup json" },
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

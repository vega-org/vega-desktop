export type SidebarStyle = "glass" | "classic";
import { invoke } from "@tauri-apps/api/core";
import {isTauriRuntime} from "../../platform/host";
import {isTelevisionDevice} from "../../platform/deviceLayout";
import { mainStorage } from "./StorageService";
import {
  normalizePlayerControlStyle,
  type PlayerControlStyle,
} from "../player/controlStyle";

export type UpdateChannel = "stable" | "beta" | "internal";

/**
 * Storage keys for settings
 */
export type PlayerEngineKind = "builtin" | "mpv" | "libmedia";
export type VerificationWindowPolicy = "block" | "ask" | "allow";

/** Connections one download may open; servers that refuse extra ones lower it. */
export const MIN_DOWNLOAD_CONNECTIONS = 1;
export const MAX_DOWNLOAD_CONNECTIONS = 16;
const DEFAULT_DOWNLOAD_CONNECTIONS = 4;

const isValidConnectionCount = (value: number | undefined): value is number =>
  Number.isInteger(value) &&
  (value as number) >= MIN_DOWNLOAD_CONNECTIONS &&
  (value as number) <= MAX_DOWNLOAD_CONNECTIONS;

export enum SettingsKeys {
  // UI preferences
  PRIMARY_COLOR = "primaryColor",
  IS_CUSTOM_THEME = "isCustomTheme",
  SHOW_TAB_BAR_LABELS = "showTabBarLabels",
  CUSTOM_COLOR = "customColor",
  TV_MODE_ENABLED = "tvModeEnabled",
  UI_SCALE = "uiScale",
  VERIFICATION_WINDOWS = "verificationWindows",
  INFO_PAGE_DYNAMIC_THEME = "infoPageDynamicTheme",
  SIDEBAR_STYLE = "sidebarStyle",
  SHOW_PROFILE_IN_SETTINGS_ICON = "showProfileInSettingsIcon",
  SHOW_CONTINUE_WATCHING = "showContinueWatching",
  HIDE_ADULT_PROVIDERS = "hideAdultProviders",
  HIDE_ADULT_FROM_CONTINUE_WATCHING = "hideAdultFromContinueWatching",
  // Feedback settings
  HAPTIC_FEEDBACK = "hapticFeedback",
  NOTIFICATIONS_ENABLED = "notificationsEnabled",

  // Update settings
  AUTO_CHECK_UPDATE = "autoCheckUpdate",
  AUTO_DOWNLOAD = "autoDownload",
  AUTO_UPDATE_PROVIDERS = "autoUpdateProviders",
  UPDATE_CHANNEL = "updateChannel",
  INTERNAL_CHANNEL_UNLOCKED = "internalChannelUnlocked",
  SKIPPED_UPDATE_VERSION = "skippedUpdateVersion",
  OTA_UPDATES_ENABLED = "otaUpdatesEnabled",
  SKIPPED_OTA_ID = "skippedOtaId",

  // Player settings
  SHOW_MEDIA_CONTROLS = "showMediaControls",
  SHOW_HAMBURGER_MENU = "showHamburgerMenu",
  HIDE_SEEK_BUTTONS = "hideSeekButtons",
  SHOW_PLAYER_EPISODE_SIDEBAR = "showPlayerEpisodeSidebar",
  ENABLE_2X_GESTURE = "enable2xGesture",
  ENABLE_SWIPE_GESTURE = "enableSwipeGesture",
  WATCHED_PERCENT = "watchedPercent",
  PLAYER_CONTROL_STYLE = "playerControlStyle",
  AMBIENT_VIDEO = "ambientVideo",
  AMBIENT_INTENSITY = "ambientIntensity",
  AMBIENT_SPREAD = "ambientSpread",
  AMBIENT_RESPONSE = "ambientResponseMs",
  DISCORD_PRESENCE_ENABLED = "discordPresenceEnabled",
  DISCORD_PRESENCE_DETAILS = "discordPresenceDetails",

  // Quality settings
  EXCLUDED_QUALITIES = "excludedQualities",

  // Download settings
  DOWNLOAD_LOCATION = "downloadLocation",
  DOWNLOAD_CONCURRENCY = "downloadConcurrency",
  DOWNLOAD_CONNECTIONS = "downloadConnections",

  // Subtitle settings
  SUBTITLE_FONT_SIZE = "subtitleFontSize",
  SUBTITLE_FONT_FAMILY = "subtitleFontFamily",
  SUBTITLE_FONT_WEIGHT = "subtitleFontWeight",
  SUBTITLE_OUTLINE_SIZE = "subtitleOutlineSize",
  SUBTITLE_BOTTOM_PADDING = "subtitleBottomPadding",
  SUBTITLE_TEXT_COLOR = "subtitleTextColor",
  SUBTITLE_OUTLINE_COLOR = "subtitleOutlineColor",
  SUBTITLE_SHADOW_COLOR = "subtitleShadowColor",
  SUBTITLE_SHADOW_SIZE = "subtitleShadowSize",
  SUBTITLE_SHADOW_STYLE = "subtitleShadowStyle",
  SUBTITLE_ENCODING = "subtitleEncoding",

  LIST_VIEW_TYPE = "viewType",

  // Telemetry (privacy)
  TELEMETRY_OPT_IN = "telemetryOptIn",

  // Advanced settings
  HARDWARE_ACCELERATION = "hardwareAcceleration",
  DEVTOOLS_SHORTCUTS_ENABLED = "devtoolsShortcutsEnabled",
  TMDB_API_KEY = "tmdbApiKey",
  TMDB_API_KEY_REVISION = "tmdbApiKeyRevision",
  EXTERNAL_PLAYER_ENABLED = "externalPlayerEnabled",
  VLC_ENABLED = "vlcEnabled",
  VLC_PATH = "vlcPath",
  PLAYER_ZOOM = "playerZoom",
  PLAYER_ENGINE = "playerEngine",
  TORRENT_ENABLED = "torrentEnabled",
  TORRENT_SEEDING_ENABLED = "torrentSeedingEnabled",
  WARP_ENABLED = "warpEnabled",
  BYEDPI_ENABLED = "byedpiEnabled",
  BYEDPI_CMD_ARGS = "byedpiCmdArgs",
}

/**
 * Settings storage manager
 */
export class SettingsStorage {
  getUiScale(): number {
    const value = mainStorage.getNumber(SettingsKeys.UI_SCALE);
    return typeof value === 'number' && Number.isFinite(value) ? Math.max(75, Math.min(200, value)) : 100;
  }

  setUiScale(value: number): void {
    const scale = Number.isFinite(value) ? Math.max(75, Math.min(200, value)) : 100;
    mainStorage.setNumber(SettingsKeys.UI_SCALE, scale);
    window.dispatchEvent(new Event('vega-ui-scale-change'));
  }

  getVerificationWindowPolicy(): VerificationWindowPolicy {
    const value = mainStorage.getString(SettingsKeys.VERIFICATION_WINDOWS);
    return value === 'block' || value === 'allow' ? value : 'ask';
  }

  setVerificationWindowPolicy(value: VerificationWindowPolicy): void {
    if (!['block', 'ask', 'allow'].includes(value)) throw new Error('Invalid verification-window policy');
    mainStorage.setString(SettingsKeys.VERIFICATION_WINDOWS, value);
    window.dispatchEvent(new Event('vega-verification-policy-change'));
  }

  // Theme settings
  getPrimaryColor(): string {
    return mainStorage.getString(SettingsKeys.PRIMARY_COLOR) || "#FFFFFF";
  }

  setPrimaryColor(color: string): void {
    mainStorage.setString(SettingsKeys.PRIMARY_COLOR, color);
  }

  isCustomTheme(): boolean {
    return mainStorage.getBool(SettingsKeys.IS_CUSTOM_THEME);
  }

  setCustomTheme(isCustom: boolean): void {
    mainStorage.setBool(SettingsKeys.IS_CUSTOM_THEME, isCustom);
  }

  getCustomColor(): string {
    return mainStorage.getString(SettingsKeys.CUSTOM_COLOR) || "#FF6347";
  }

  setCustomColor(color: string): void {
    mainStorage.setString(SettingsKeys.CUSTOM_COLOR, color);
  }

  // UI preferences
  showTabBarLabels(): boolean {
    return mainStorage.getBool(SettingsKeys.SHOW_TAB_BAR_LABELS, false);
  }

  setShowTabBarLabels(show: boolean): void {
    mainStorage.setBool(SettingsKeys.SHOW_TAB_BAR_LABELS, show);
  }

  isTvModeEnabled(): boolean {
    const isTv = typeof navigator !== "undefined" && isTelevisionDevice();
    return mainStorage.getBool(SettingsKeys.TV_MODE_ENABLED, isTv);
  }

  setTvModeEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.TV_MODE_ENABLED, enabled);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("vega_tv_mode_changed"));
    }
  }

  /** Desktop navigation look. Glass (floating, vertically centered) is the default. */
  getSidebarStyle(): SidebarStyle {
    return mainStorage.getString(SettingsKeys.SIDEBAR_STYLE) === "classic" ? "classic" : "glass";
  }

  setSidebarStyle(style: SidebarStyle): void {
    mainStorage.setString(SettingsKeys.SIDEBAR_STYLE, style);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("vega_sidebar_style_changed"));
    }
  }
  isInfoPageDynamicThemeEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.INFO_PAGE_DYNAMIC_THEME, true);
  }

  setInfoPageDynamicThemeEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.INFO_PAGE_DYNAMIC_THEME, enabled);
  }

  /** Continue Watching row on Home. Playback positions are saved either way. */
  showContinueWatching(): boolean {
    return mainStorage.getBool(SettingsKeys.SHOW_CONTINUE_WATCHING, true);
  }

  setShowContinueWatching(show: boolean): void {
    mainStorage.setBool(SettingsKeys.SHOW_CONTINUE_WATCHING, show);
  }

  hideAdultProviders(): boolean {
    return mainStorage.getBool(SettingsKeys.HIDE_ADULT_PROVIDERS, false);
  }

  setHideAdultProviders(hide: boolean): void {
    mainStorage.setBool(SettingsKeys.HIDE_ADULT_PROVIDERS, hide);
  }

  hideAdultFromContinueWatching(): boolean {
    return mainStorage.getBool(
      SettingsKeys.HIDE_ADULT_FROM_CONTINUE_WATCHING,
      true,
    );
  }

  setHideAdultFromContinueWatching(hide: boolean): void {
    mainStorage.setBool(SettingsKeys.HIDE_ADULT_FROM_CONTINUE_WATCHING, hide);
  }

  areDevtoolsShortcutsEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.DEVTOOLS_SHORTCUTS_ENABLED, false);
  }

  setDevtoolsShortcutsEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.DEVTOOLS_SHORTCUTS_ENABLED, enabled);
  }

  getTmdbApiKey(): string {
    return (mainStorage.getString(SettingsKeys.TMDB_API_KEY) || "").trim();
  }

  setTmdbApiKey(apiKey: string): void {
    mainStorage.setString(SettingsKeys.TMDB_API_KEY, apiKey.trim());
    mainStorage.setNumber(
      SettingsKeys.TMDB_API_KEY_REVISION,
      this.getTmdbApiKeyRevision() + 1,
    );
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("vega-tmdb-key-change"));
    }
  }

  getDefaultVlcPath(): string {
    const userAgent = navigator.userAgent.toLowerCase();
    if (userAgent.includes("windows")) {
      return "C:\\Program Files\\VideoLAN\\VLC\\vlc.exe";
    }
    if (userAgent.includes("mac")) {
      return "/Applications/VLC.app/Contents/MacOS/VLC";
    }
    return "/usr/bin/vlc";
  }

  getVlcPath(): string {
    return mainStorage.getString(SettingsKeys.VLC_PATH) || this.getDefaultVlcPath();
  }

  isVlcEnabled(): boolean {
    if (!isTauriRuntime()) return false;
    return mainStorage.getBool(SettingsKeys.VLC_ENABLED, false);
  }


  isExternalPlayerEnabled(): boolean {
    if (!isTauriRuntime()) return false;
    return mainStorage.getBool(SettingsKeys.EXTERNAL_PLAYER_ENABLED, false);
  }

  setExternalPlayerEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.EXTERNAL_PLAYER_ENABLED, enabled);
  }

  setVlcEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.VLC_ENABLED, enabled);
  }

  setVlcPath(path: string): void {
    mainStorage.setString(SettingsKeys.VLC_PATH, path.trim());
  }

  resetVlcPath(): void {
    mainStorage.delete(SettingsKeys.VLC_PATH);
  }

  getTmdbApiKeyRevision(): number {
    return mainStorage.getNumber(SettingsKeys.TMDB_API_KEY_REVISION) || 0;
  }

  isHapticFeedbackEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.HAPTIC_FEEDBACK, true);
  }
  setHapticFeedbackEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.HAPTIC_FEEDBACK, enabled);
  }

  isNotificationsEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.NOTIFICATIONS_ENABLED, true);
  }

  setNotificationsEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.NOTIFICATIONS_ENABLED, enabled);
  }

  // Update settings
  isAutoCheckUpdateEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.AUTO_CHECK_UPDATE, true);
  }

  isProviderAutoUpdateEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.AUTO_UPDATE_PROVIDERS, true);
  }

  setProviderAutoUpdateEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.AUTO_UPDATE_PROVIDERS, enabled);
  }

  setAutoCheckUpdateEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.AUTO_CHECK_UPDATE, enabled);
  }

  isAutoDownloadEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.AUTO_DOWNLOAD, true);
  }

  setAutoDownloadEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.AUTO_DOWNLOAD, enabled);
  }

  isInternalChannelUnlocked(): boolean {
    return mainStorage.getBool(SettingsKeys.INTERNAL_CHANNEL_UNLOCKED, false);
  }

  unlockInternalChannel(): void {
    mainStorage.setBool(SettingsKeys.INTERNAL_CHANNEL_UNLOCKED, true);
  }

  getUpdateChannel(): UpdateChannel {
    const channel = mainStorage.getString(SettingsKeys.UPDATE_CHANNEL);
    if (channel === "beta") return "beta";
    if (channel === "internal" && this.isInternalChannelUnlocked()) {
      return "internal";
    }
    return "stable";
  }

  setUpdateChannel(channel: UpdateChannel): void {
    if (channel === "internal" && !this.isInternalChannelUnlocked()) {
      return;
    }
    const next =
      channel === "beta" || channel === "internal" ? channel : "stable";
    mainStorage.setString(SettingsKeys.UPDATE_CHANNEL, next);
  }

  getSkippedUpdateVersion(): string {
    return mainStorage.getString(SettingsKeys.SKIPPED_UPDATE_VERSION) || "";
  }

  setSkippedUpdateVersion(version: string): void {
    const normalized = version.trim();
    if (!normalized) {
      mainStorage.delete(SettingsKeys.SKIPPED_UPDATE_VERSION);
      return;
    }
    mainStorage.setString(SettingsKeys.SKIPPED_UPDATE_VERSION, normalized);
  }

  isOtaUpdatesEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.OTA_UPDATES_ENABLED, true);
  }

  setOtaUpdatesEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.OTA_UPDATES_ENABLED, enabled);
  }

  getSkippedOtaId(): string {
    return mainStorage.getString(SettingsKeys.SKIPPED_OTA_ID) || "";
  }

  setSkippedOtaId(id: string): void {
    const normalized = id.trim();
    if (!normalized) {
      mainStorage.delete(SettingsKeys.SKIPPED_OTA_ID);
      return;
    }
    mainStorage.setString(SettingsKeys.SKIPPED_OTA_ID, normalized);
  }

  // Player settings
  showMediaControls(): boolean {
    return mainStorage.getBool(SettingsKeys.SHOW_MEDIA_CONTROLS, true);
  }

  setShowMediaControls(show: boolean): void {
    mainStorage.setBool(SettingsKeys.SHOW_MEDIA_CONTROLS, show);
  }

  showHamburgerMenu(): boolean {
    return mainStorage.getBool(SettingsKeys.SHOW_HAMBURGER_MENU) === null
      ? true
      : mainStorage.getBool(SettingsKeys.SHOW_HAMBURGER_MENU);
  }

  setShowHamburgerMenu(show: boolean): void {
    mainStorage.setBool(SettingsKeys.SHOW_HAMBURGER_MENU, show);
  }

  hideSeekButtons(): boolean {
    return mainStorage.getBool(SettingsKeys.HIDE_SEEK_BUTTONS);
  }

  setHideSeekButtons(hide: boolean): void {
    mainStorage.setBool(SettingsKeys.HIDE_SEEK_BUTTONS, hide);
  }

  showPlayerEpisodeSidebar(): boolean {
    return mainStorage.getBool(SettingsKeys.SHOW_PLAYER_EPISODE_SIDEBAR, true);
  }

  setShowPlayerEpisodeSidebar(show: boolean): void {
    mainStorage.setBool(SettingsKeys.SHOW_PLAYER_EPISODE_SIDEBAR, show);
  }

  isEnable2xGestureEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.ENABLE_2X_GESTURE);
  }

  setEnable2xGesture(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.ENABLE_2X_GESTURE, enabled);
  }

  isSwipeGestureEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.ENABLE_SWIPE_GESTURE, true) === null
      ? true
      : mainStorage.getBool(SettingsKeys.ENABLE_SWIPE_GESTURE, true);
  }

  setSwipeGestureEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.ENABLE_SWIPE_GESTURE, enabled);
  }

  /** Percent of an episode after which it counts as watched (50-95). */
  getWatchedPercent(): number {
    const value = mainStorage.getNumber(SettingsKeys.WATCHED_PERCENT);
    return typeof value === "number" && Number.isFinite(value)
      ? Math.max(50, Math.min(95, Math.round(value)))
      : 85;
  }

  setWatchedPercent(value: number): void {
    if (Number.isFinite(value)) {
      mainStorage.setNumber(
        SettingsKeys.WATCHED_PERCENT,
        Math.max(50, Math.min(95, Math.round(value))),
      );
    }
  }

  getWatchedFraction(): number {
    return this.getWatchedPercent() / 100;
  }

  getPlayerControlStyle(): PlayerControlStyle {
    return normalizePlayerControlStyle(
      mainStorage.getObject<Partial<PlayerControlStyle>>(
        SettingsKeys.PLAYER_CONTROL_STYLE,
      ),
    );
  }

  setPlayerControlStyle(style: PlayerControlStyle): void {
    mainStorage.setObject(SettingsKeys.PLAYER_CONTROL_STYLE, style);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("vega-player-control-style-change"));
    }
  }

  // Quality settings
  getExcludedQualities(): string[] {
    return mainStorage.getArray<string>(SettingsKeys.EXCLUDED_QUALITIES) || [];
  }

  setExcludedQualities(qualities: string[]): void {
    mainStorage.setArray(SettingsKeys.EXCLUDED_QUALITIES, qualities);
  }

  getDownloadLocation(): string {
    return mainStorage.getString(SettingsKeys.DOWNLOAD_LOCATION) || "vega";
  }

  setDownloadLocation(location: string): void {
    mainStorage.setString(SettingsKeys.DOWNLOAD_LOCATION, location);
  }

  resetDownloadLocation(): void {
    mainStorage.setString(SettingsKeys.DOWNLOAD_LOCATION, "vega");
  }

  getDownloadConcurrency(): number {
    const value = mainStorage.getNumber(SettingsKeys.DOWNLOAD_CONCURRENCY);
    return typeof value === "number" && Number.isFinite(value)
      ? Math.min(Math.max(Math.round(value), 1), 5)
      : 2;
  }

  setDownloadConcurrency(value: number): void {
    mainStorage.setNumber(
      SettingsKeys.DOWNLOAD_CONCURRENCY,
      Math.min(Math.max(Math.round(value), 1), 5),
    );
  }

  getDownloadConnections(): number {
    const value = mainStorage.getNumber(SettingsKeys.DOWNLOAD_CONNECTIONS);
    return isValidConnectionCount(value)
      ? value
      : DEFAULT_DOWNLOAD_CONNECTIONS;
  }

  setDownloadConnections(value: number): void {
    if (isValidConnectionCount(value)) {
      mainStorage.setNumber(SettingsKeys.DOWNLOAD_CONNECTIONS, value);
    }
  }

  // Subtitle settings
  getSubtitleFontSize(): number {
    return mainStorage.getNumber(SettingsKeys.SUBTITLE_FONT_SIZE) || 16;
  }

  setSubtitleFontSize(size: number): void {
    mainStorage.setNumber(SettingsKeys.SUBTITLE_FONT_SIZE, size);
    this.notifySubtitleSettingsChanged();
  }

  getSubtitleFontFamily(): string {
    return (
      mainStorage.getString(SettingsKeys.SUBTITLE_FONT_FAMILY) || "sans-serif"
    );
  }

  setSubtitleFontFamily(family: string): void {
    mainStorage.setString(SettingsKeys.SUBTITLE_FONT_FAMILY, family);
    this.notifySubtitleSettingsChanged();
  }

  getSubtitleFontWeight(): number {
    return mainStorage.getNumber(SettingsKeys.SUBTITLE_FONT_WEIGHT) || 400;
  }

  setSubtitleFontWeight(weight: number): void {
    mainStorage.setNumber(SettingsKeys.SUBTITLE_FONT_WEIGHT, weight);
    this.notifySubtitleSettingsChanged();
  }

  getSubtitleOutlineSize(): number {
    return mainStorage.getNumber(SettingsKeys.SUBTITLE_OUTLINE_SIZE) ?? 2;
  }

  setSubtitleOutlineSize(size: number): void {
    mainStorage.setNumber(SettingsKeys.SUBTITLE_OUTLINE_SIZE, size);
    this.notifySubtitleSettingsChanged();
  }

  getSubtitleBottomPadding(): number {
    return mainStorage.getNumber(SettingsKeys.SUBTITLE_BOTTOM_PADDING) ?? 10;
  }

  setSubtitleBottomPadding(padding: number): void {
    mainStorage.setNumber(SettingsKeys.SUBTITLE_BOTTOM_PADDING, padding);
    this.notifySubtitleSettingsChanged();
  }

  getSubtitleTextColor(): string {
    return (
      mainStorage.getString(SettingsKeys.SUBTITLE_TEXT_COLOR) || "#FFFFFF"
    );
  }

  setSubtitleTextColor(color: string): void {
    mainStorage.setString(SettingsKeys.SUBTITLE_TEXT_COLOR, color);
    this.notifySubtitleSettingsChanged();
  }

  getSubtitleOutlineColor(): string {
    return (
      mainStorage.getString(SettingsKeys.SUBTITLE_OUTLINE_COLOR) || "#000000"
    );
  }

  setSubtitleOutlineColor(color: string): void {
    mainStorage.setString(SettingsKeys.SUBTITLE_OUTLINE_COLOR, color);
    this.notifySubtitleSettingsChanged();
  }

  getSubtitleShadowColor(): string {
    return (
      mainStorage.getString(SettingsKeys.SUBTITLE_SHADOW_COLOR) || "#000000"
    );
  }

  setSubtitleShadowColor(color: string): void {
    mainStorage.setString(SettingsKeys.SUBTITLE_SHADOW_COLOR, color);
    this.notifySubtitleSettingsChanged();
  }

  getSubtitleShadowSize(): number {
    return mainStorage.getNumber(SettingsKeys.SUBTITLE_SHADOW_SIZE) ?? 2;
  }

  setSubtitleShadowSize(size: number): void {
    mainStorage.setNumber(SettingsKeys.SUBTITLE_SHADOW_SIZE, size);
    this.notifySubtitleSettingsChanged();
  }

  getSubtitleShadowStyle(): string {
    return (
      mainStorage.getString(SettingsKeys.SUBTITLE_SHADOW_STYLE) || "drop"
    );
  }

  setSubtitleShadowStyle(style: string): void {
    mainStorage.setString(SettingsKeys.SUBTITLE_SHADOW_STYLE, style);
    this.notifySubtitleSettingsChanged();
  }

  getSubtitleEncoding(): string {
    return mainStorage.getString(SettingsKeys.SUBTITLE_ENCODING) || "auto";
  }

  setSubtitleEncoding(encoding: string): void {
    mainStorage.setString(SettingsKeys.SUBTITLE_ENCODING, encoding || "auto");
    this.notifySubtitleSettingsChanged();
  }

  notifySubtitleSettingsChanged(): void {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("vega_subtitle_settings_changed"));
    }
  }

  getListViewType(): number {
    return parseInt(
      mainStorage.getString(SettingsKeys.LIST_VIEW_TYPE) || "1",
      10,
    );
  }

  setListViewType(type: number): void {
    mainStorage.setString(SettingsKeys.LIST_VIEW_TYPE, type.toString());
  }

  // Telemetry / Privacy
  isTelemetryOptIn(): boolean {
    const val = mainStorage.getBool(SettingsKeys.TELEMETRY_OPT_IN);
    // Default to true (opted in) unless explicitly disabled
    return val === null ? true : (val as boolean);
  }

  setTelemetryOptIn(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.TELEMETRY_OPT_IN, enabled);
  }

  // Advanced Settings
  // Hardware decoding for the mpv player engine.
  isHardwareAccelerationEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.HARDWARE_ACCELERATION, true);
  }

  setHardwareAccelerationEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.HARDWARE_ACCELERATION, enabled);
  }

  /** True where the mpv player engine is available (Windows desktop). */
  isMpvEngineSupported(): boolean {
    if (!isTauriRuntime()) return false;
    const ua = navigator.userAgent.toLowerCase();
    return ua.includes("windows") && !ua.includes("android");
  }

  /**
   * "builtin": HTML5 video + FFmpeg remux/transcode (all platforms).
   * "mpv": libmpv rendered under the transparent webview (Windows only).
   */
  getPlayerEngine(): PlayerEngineKind {
    if(import.meta.env.VITE_LEGACY_WEBOS)return 'libmedia';
    if (!isTauriRuntime()) return "libmedia";
    // Android uses the shared in-app libmedia player by default. The explicit
    // external-player preference is handled separately by the playback route.
    if (navigator.userAgent.toLowerCase().includes("android")) return "libmedia";
    const saved = mainStorage.getString(SettingsKeys.PLAYER_ENGINE);
    if (saved === "libmedia") return "libmedia";
    return saved === "mpv" && this.isMpvEngineSupported() ? "mpv" : "builtin";
  }

  setPlayerEngine(engine: PlayerEngineKind): void {
    mainStorage.setString(SettingsKeys.PLAYER_ENGINE, engine);
  }

  // Generic get/set methods for settings not covered by specific methods
  getBool(key: string, defaultValue = false): boolean {
    return mainStorage.getBool(key, defaultValue);
  }

  setBool(key: string, value: boolean): void {
    mainStorage.setBool(key, value);
  }

  // DNS over HTTPS (DoH) settings
  isDohEnabled(): boolean {
    // Default to true as in mobile app
    return mainStorage.getBool("dohEnabled", true);
  }

  setDohEnabled(enabled: boolean): void {
    mainStorage.setBool("dohEnabled", enabled);
    this.syncStreamDoh();
  }

  getDohProvider(): string {
    return mainStorage.getString("dohProvider") || "cloudflare";
  }

  setDohProvider(provider: string): void {
    mainStorage.setString("dohProvider", provider);
    this.syncStreamDoh();
  }

  getDohCustomUrl(): string {
    return mainStorage.getString("dohCustomUrl") || "";
  }

  setDohCustomUrl(url: string): void {
    mainStorage.setString("dohCustomUrl", url);
    this.syncStreamDoh();
  }

  syncStreamDoh(): void {
    if (!isTauriRuntime()) return;
    try {
      invoke("set_stream_doh", {
        provider: this.getDohProvider(),
        customUrl: this.getDohCustomUrl() || null,
        enabled: this.isDohEnabled(),
      }).catch((err) => console.warn("[SettingsStorage] Failed to sync stream DoH:", err));
    } catch (e) {
      console.warn("[SettingsStorage] Could not invoke set_stream_doh:", e);
    }
  }

  // Player Zoom level
  getPlayerZoom(): number {
    const val = mainStorage.getNumber(SettingsKeys.PLAYER_ZOOM);
    return val && val >= 50 && val <= 300 ? val : 100;
  }

  setPlayerZoom(zoom: number): void {
    mainStorage.setNumber(SettingsKeys.PLAYER_ZOOM, zoom);
  }

  // Anti-DPI & Proxy settings
  isWarpEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.WARP_ENABLED, false);
  }

  setWarpEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.WARP_ENABLED, enabled);
  }

  isByeDpiEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.BYEDPI_ENABLED, false);
  }

  setByeDpiEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.BYEDPI_ENABLED, enabled);
  }

  getByeDpiCmdArgs(): string {
    const raw = mainStorage.getString(SettingsKeys.BYEDPI_CMD_ARGS)?.trim();
    if (!raw || raw === "--split 1 --disorder 1 --auto=torst") {
      return "--split 1 --auto=torst --disorder 1 --auto=torst --tlsrec 1+s";
    }
    if (raw === "-s 1 -q 1 -Y") {
      return "-s 1 --auto=torst -o 1 --auto=torst -q 1";
    }
    return raw;
  }

  setByeDpiCmdArgs(args: string): void {
    mainStorage.setString(SettingsKeys.BYEDPI_CMD_ARGS, args);
  }

  private notifyTorrentSettingsChanged(): void {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("vega-torrent-settings-change"));
    }
  }

  /** P2P torrenting is opt-in (off by default) to avoid exposing the user's IP. */
  isTorrentEnabled(): boolean {
    if (!isTauriRuntime()) return false;
    return mainStorage.getBool(SettingsKeys.TORRENT_ENABLED, false);
  }

  setTorrentEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.TORRENT_ENABLED, enabled);
    this.notifyTorrentSettingsChanged();
  }

  isTorrentSeedingEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.TORRENT_SEEDING_ENABLED, true);
  }

  setTorrentSeedingEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.TORRENT_SEEDING_ENABLED, enabled);
    this.notifyTorrentSettingsChanged();
  }

  private notifyAmbientSettingsChanged(): void {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("vega-ambient-settings-change"));
    }
  }

  isAmbientVideoEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.AMBIENT_VIDEO, false);
  }

  setAmbientVideoEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.AMBIENT_VIDEO, enabled);
    this.notifyAmbientSettingsChanged();
  }

  getAmbientIntensity(): number {
    const value = mainStorage.getNumber(SettingsKeys.AMBIENT_INTENSITY);
    return typeof value === "number" && Number.isFinite(value)
      ? Math.max(0, Math.min(1, value))
      : 0.35;
  }

  setAmbientIntensity(value: number): void {
    if (!Number.isFinite(value)) return;
    mainStorage.setNumber(
      SettingsKeys.AMBIENT_INTENSITY,
      Math.max(0, Math.min(1, value)),
    );
    this.notifyAmbientSettingsChanged();
  }

  getAmbientSpread(): number {
    const value = mainStorage.getNumber(SettingsKeys.AMBIENT_SPREAD);
    return typeof value === "number" && Number.isFinite(value)
      ? Math.max(0.1, Math.min(3, value))
      : 1;
  }

  setAmbientSpread(value: number): void {
    if (!Number.isFinite(value)) return;
    mainStorage.setNumber(
      SettingsKeys.AMBIENT_SPREAD,
      Math.max(0.1, Math.min(3, value)),
    );
    this.notifyAmbientSettingsChanged();
  }

  getAmbientResponseMs(): number {
    const value = mainStorage.getNumber(SettingsKeys.AMBIENT_RESPONSE);
    return typeof value === "number" && Number.isFinite(value)
      ? Math.round(Math.max(16, Math.min(1000, value)))
      : 220;
  }

  setAmbientResponseMs(value: number): void {
    if (!Number.isFinite(value)) return;
    mainStorage.setNumber(
      SettingsKeys.AMBIENT_RESPONSE,
      Math.round(Math.max(16, Math.min(1000, value))),
    );
    this.notifyAmbientSettingsChanged();
  }

  private notifyDiscordSettingsChanged(): void {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("vega-discord-settings-change"));
    }
  }

  isDiscordPresenceEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.DISCORD_PRESENCE_ENABLED, false);
  }

  setDiscordPresenceEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.DISCORD_PRESENCE_ENABLED, enabled);
    this.notifyDiscordSettingsChanged();
  }

  isDiscordPresenceDetailsEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.DISCORD_PRESENCE_DETAILS, false);
  }

  setDiscordPresenceDetailsEnabled(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.DISCORD_PRESENCE_DETAILS, enabled);
    this.notifyDiscordSettingsChanged();
  }

  isShowProfileInSettingsIconEnabled(): boolean {
    return mainStorage.getBool(SettingsKeys.SHOW_PROFILE_IN_SETTINGS_ICON, false);
  }

  setShowProfileInSettingsIcon(enabled: boolean): void {
    mainStorage.setBool(SettingsKeys.SHOW_PROFILE_IN_SETTINGS_ICON, enabled);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("vega_settings_icon_profile_changed"));
    }
  }
}

// Export a singleton instance
export const settingsStorage = new SettingsStorage();

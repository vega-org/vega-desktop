import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../../platform/host";
import { publicHttpUrl } from "../../platform/publicNetworkPolicy";
import { parseEpisodeName } from "../localContent/model";
import { isAdultProvider } from "../providers/adultProvider";
import { settingsStorage } from "../storage";

export const DISCORD_LARGE_IMAGE =
  "https://cdn.discordapp.com/app-icons/1583006561654022216/4c017bf292adf95ef593352622d5b655.png?size=512";

export const DISCORD_BUTTON_LABEL = "Get Vega";
export const DISCORD_BUTTON_URL = "https://vega-app.in";

export type DiscordPresencePayload = {
  details: string;
  state: string | null;
  largeImage: string;
  largeText: string | null;
  smallImage: string | null;
  smallText: string | null;
  buttonLabel: string | null;
  buttonUrl: string | null;
  startSeconds: number | null;
  endSeconds: number | null;
};

export type WatchingPresence = {
  providerValue?: string;
  title?: string;
  seasonTitle?: string;
  episodeTitle?: string;
  posterUrl?: string;
  mediaType?: string;
  isLive?: boolean;
  paused?: boolean;
  positionSeconds?: number;
  durationSeconds?: number;
  playbackRate?: number;
};

type DiscordTransport = {
  setActivity: (payload: DiscordPresencePayload) => Promise<boolean>;
  clearActivity: () => Promise<boolean>;
};

const defaultTransport: DiscordTransport = {
  setActivity: payload => invoke<boolean>("discord_set_activity", { payload }),
  clearActivity: () => invoke<boolean>("discord_clear_activity"),
};

let transport: DiscordTransport = defaultTransport;
let supportedOverride: boolean | undefined;

export function configureDiscordPresenceTransport(
  custom?: Partial<DiscordTransport>,
  supported?: boolean,
): void {
  transport = custom ? { ...defaultTransport, ...custom } : defaultTransport;
  supportedOverride = supported;
}

export const isDiscordPresenceSupported = (): boolean => {
  if (supportedOverride !== undefined) return supportedOverride;
  return (
    isTauriRuntime() &&
    !import.meta.env.VITE_TV_HOST &&
    !/android|iphone|ipad/i.test(navigator.userAgent)
  );
};

const MAX_DISCORD_TEXT = 128;
const MAX_DISCORD_IMAGE = 300;
const BARE_LEADING_NUMBER_PATTERN = /^\s*(\d{1,4})(?:\s*$|[ .:_-](?!\d))/;
const SEASON_PATTERN = /(?:^|[^a-z0-9])(?:season[ ._-]*|s)(\d{1,3})(?!\d)/i;
const SEASON_ONLY_PATTERN = /^\s*(\d{1,3})\s*$/;
const EPISODE_PREFIX_PATTERN =
  /^(?:(?:season[ ._-]*\d{1,3}[ ._-]+)?(?:s\d{1,3}[ ._-]*e\d{1,4}|\d{1,3}x\d{1,4}|(?:episode|ep\.?|e)[ ._-]*\d{1,4})|\d{1,4})(?:\s*[.\s·•:\-–—]+\s*|\s+|$)/i;
const VIDEO_EXT_PATTERN = /\.(?:mkv|mp4|m4v|avi|mov|webm|ts|m2ts|mpeg|mpg|3gp|wmv|flv)$/i;

let playerActive = false;
let lastStaticKey = "";
let lastEndSeconds: number | null = null;

export function sanitizeMediaLabel(value?: string | null): string | null {
  if (!value) return null;
  let cleaned = value.trim();
  if (!cleaned) return null;
  // Drop raw URLs or file URIs so provider links and local paths never leave the device.
  if (/\b(?:[a-z][a-z0-9+.-]*:\/\/|magnet:\?|data:|file:)/i.test(cleaned)) return null;
  if (/^[a-zA-Z]:[\\/]/.test(cleaned) || cleaned.startsWith("\\\\") || cleaned.startsWith("/")) {
    const parts = cleaned.split(/[\\/]/).filter(Boolean);
    cleaned = parts[parts.length - 1] ?? "";
  }
  if (/(?:[a-z]:[\\/]|\\\\|(?:^|\s)\/[^/\s]+\/|\b(?:access_token|token|authorization|api[_-]?key)\s*[:=])/i.test(cleaned)) return null;
  cleaned = cleaned.replace(VIDEO_EXT_PATTERN, "").trim();
  return cleaned || null;
}

export function normalizeDiscordText(value?: string | null): string | null {
  const sanitized = sanitizeMediaLabel(value);
  if (!sanitized) return null;
  const bounded =
    sanitized.length > MAX_DISCORD_TEXT
      ? `${sanitized.slice(0, MAX_DISCORD_TEXT - 1).trimEnd()}…`
      : sanitized;
  return bounded.length === 1 ? `${bounded}\u200b` : bounded;
}

export function resolvePosterImage(posterUrl?: string | null): string {
  const trimmed = posterUrl?.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_DISCORD_IMAGE ||
    !/^https:\/\//i.test(trimmed) ||
    /^https:\/\/placehold\.jp\//i.test(trimmed)
  ) {
    return DISCORD_LARGE_IMAGE;
  }
  try {
    const parsed = publicHttpUrl(trimmed);
    // Signed artwork can use arbitrary query keys or fragment tokens.
    if (parsed.search || parsed.hash) return DISCORD_LARGE_IMAGE;
    return parsed.href;
  } catch {
    return DISCORD_LARGE_IMAGE;
  }
}

export function parseWatchingEpisode(
  episodeTitle?: string,
  seasonTitle?: string,
  mediaType?: string,
): { state: string | null; largeText: string | null } {
  if (mediaType === "movie") {
    return { state: "Movie", largeText: null };
  }
  const rawEpisode = sanitizeMediaLabel(episodeTitle) || "";
  const rawSeason = sanitizeMediaLabel(seasonTitle) || "";
  const parsed = parseEpisodeName(rawEpisode, rawSeason);

  let season = parsed.season;
  if (season === undefined && rawSeason) {
    const seasonMatch = rawSeason.match(SEASON_PATTERN) || rawSeason.match(SEASON_ONLY_PATTERN);
    if (seasonMatch) season = Number(seasonMatch[1]);
  }
  if (season === undefined && rawEpisode) {
    const episodeSeasonMatch = rawEpisode.match(SEASON_PATTERN);
    if (episodeSeasonMatch) season = Number(episodeSeasonMatch[1]);
  }

  let episode = parsed.episode;
  if (episode === undefined && rawEpisode) {
    const bareMatch = rawEpisode.match(BARE_LEADING_NUMBER_PATTERN);
    if (bareMatch) episode = Number(bareMatch[1]);
  }

  const episodeCode =
    season !== undefined && episode !== undefined
      ? `S${season}E${episode}`
      : episode !== undefined
        ? `Episode ${episode}`
        : season !== undefined
          ? `Season ${season}`
          : null;

  const cleanName = rawEpisode ? rawEpisode.replace(EPISODE_PREFIX_PATTERN, "").trim() : "";

  if (cleanName && episodeCode) return { state: cleanName, largeText: episodeCode };
  if (cleanName) return { state: cleanName, largeText: null };
  if (episodeCode) return { state: episodeCode, largeText: null };
  return { state: rawEpisode || null, largeText: null };
}

export function buildExploringPayload(): DiscordPresencePayload {
  return {
    details: "Exploring",
    state: null,
    largeImage: DISCORD_LARGE_IMAGE,
    largeText: null,
    smallImage: null,
    smallText: null,
    buttonLabel: DISCORD_BUTTON_LABEL,
    buttonUrl: DISCORD_BUTTON_URL,
    startSeconds: null,
    endSeconds: null,
  };
}

export function buildWatchingPayload(
  input: WatchingPresence,
  showDetails: boolean,
  nowSeconds = Math.floor(Date.now() / 1000),
): DiscordPresencePayload {
  if (!showDetails) {
    return {
      details: "Watching",
      state: null,
      largeImage: DISCORD_LARGE_IMAGE,
      largeText: null,
      smallImage: null,
      smallText: null,
      buttonLabel: DISCORD_BUTTON_LABEL,
      buttonUrl: DISCORD_BUTTON_URL,
      startSeconds: null,
      endSeconds: null,
    };
  }

  const parsed = parseWatchingEpisode(input.episodeTitle, input.seasonTitle, input.mediaType);
  const rawState = input.paused
    ? parsed.state
      ? `Paused · ${parsed.state}`
      : "Paused"
    : parsed.state;

  const largeImage = resolvePosterImage(input.posterUrl);
  const hasPoster = largeImage !== DISCORD_LARGE_IMAGE;

  const payload: DiscordPresencePayload = {
    details: normalizeDiscordText(input.title) ?? "Watching Vega",
    state: normalizeDiscordText(rawState),
    largeImage,
    largeText: normalizeDiscordText(parsed.largeText),
    smallImage: hasPoster ? DISCORD_LARGE_IMAGE : null,
    smallText: hasPoster ? "Vega" : null,
    buttonLabel: DISCORD_BUTTON_LABEL,
    buttonUrl: DISCORD_BUTTON_URL,
    startSeconds: null,
    endSeconds: null,
  };

  if (input.paused) return payload;
  if (input.isLive) {
    payload.startSeconds = nowSeconds;
    return payload;
  }

  const duration = input.durationSeconds ?? 0;
  const position = input.positionSeconds ?? 0;
  const rate = input.playbackRate && input.playbackRate > 0 ? input.playbackRate : 1;
  if (duration > 0 && position >= 0 && position < duration) {
    payload.startSeconds = Math.floor(nowSeconds - position / rate);
    payload.endSeconds = Math.floor(nowSeconds + (duration - position) / rate);
  }
  return payload;
}

async function publishPayload(payload: DiscordPresencePayload): Promise<void> {
  if (!isDiscordPresenceSupported()) return;
  const staticKey = JSON.stringify([
    payload.details,
    payload.state,
    payload.largeImage,
    payload.largeText,
    payload.smallImage,
    payload.smallText,
    payload.buttonLabel,
    payload.buttonUrl,
    payload.startSeconds !== null,
    payload.endSeconds !== null,
  ]);
  const endSeconds = typeof payload.endSeconds === "number" ? payload.endSeconds : null;
  if (
    staticKey === lastStaticKey &&
    (endSeconds === null || (lastEndSeconds !== null && Math.abs(endSeconds - lastEndSeconds) <= 3))
  ) {
    return;
  }
  lastStaticKey = staticKey;
  lastEndSeconds = endSeconds;
  try {
    const ok = await transport.setActivity(payload);
    if (!ok) {
      lastStaticKey = "";
      lastEndSeconds = null;
    }
  } catch {
    lastStaticKey = "";
    lastEndSeconds = null;
  }
}

export async function clearDiscordPresence(): Promise<void> {
  if (!isDiscordPresenceSupported() || !lastStaticKey) return;
  lastStaticKey = "";
  lastEndSeconds = null;
  try {
    await transport.clearActivity();
  } catch { /* Ignore missing Discord client. */ }
}

export async function setExploringPresence(): Promise<void> {
  if (!isDiscordPresenceSupported() || playerActive) return;
  if (!settingsStorage.isDiscordPresenceEnabled()) {
    await clearDiscordPresence();
    return;
  }
  await publishPayload(buildExploringPayload());
}

export async function setWatchingPresence(input: WatchingPresence): Promise<void> {
  playerActive = true;
  if (!isDiscordPresenceSupported()) return;
  if (!settingsStorage.isDiscordPresenceEnabled() || isAdultProvider(input.providerValue)) {
    await clearDiscordPresence();
    return;
  }
  const payload = buildWatchingPayload(input, settingsStorage.isDiscordPresenceDetailsEnabled());
  await publishPayload(payload);
}

export async function leavePlayerPresence(appActive = true): Promise<void> {
  playerActive = false;
  if (!isDiscordPresenceSupported()) return;
  if (appActive && settingsStorage.isDiscordPresenceEnabled()) {
    await setExploringPresence();
    return;
  }
  await clearDiscordPresence();
}

export function __resetDiscordPresenceForTests(): void {
  playerActive = false;
  lastStaticKey = "";
  lastEndSeconds = null;
}

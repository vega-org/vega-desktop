import { fetch } from "@tauri-apps/plugin-http";
import { authorizeInBrowser, trackerRedirect, type BrowserTracker } from "./browserAuthorization";

export type TrackerId = "trakt" | BrowserTracker;
export type TrackerClient = { id: string; secret?: string };
export type TrackerTokens = { accessToken: string; refreshToken?: string; expiresAt: number };
export type TrackerDeviceCode = { code: string; url: string };

export const TRACKER_SERVICES = [
  { id: "trakt", name: "Trakt", helpUrl: "https://trakt.tv/oauth/applications" },
  { id: "anilist", name: "AniList", helpUrl: "https://anilist.co/settings/developer" },
  { id: "myanimelist", name: "MyAnimeList", helpUrl: "https://myanimelist.net/apiconfig" },
] as const;

const TRAKT_AUTH = "https://auth.trakt.tv";
const TRAKT_API = "https://api.trakt.tv";
const MAL_TOKEN = "https://myanimelist.net/v1/oauth2/token";
const REQUEST_TIMEOUT = 20_000;

export class TrackerHttpError extends Error {
  constructor(readonly status: number, readonly retryAfterMs?: number) {
    super(status === 429 ? "The service is busy. Try again shortly." : `Tracker request failed (${status}).`);
  }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000));
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return undefined;
}

export class TrackerReconnectError extends Error {
  constructor() {
    super("Reconnect this account in Social & Tracking.");
  }
}

/**
 * Account requests go straight through the installed app's HTTP client.
 * Disable redirects so a service response cannot forward a token to another host.
 */
export async function requestTrackerJson<T>(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
  expectJson = true,
): Promise<T> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
      maxRedirections: 0,
      redirect: "error",
      credentials: "omit",
    });
    if (!response.ok) throw new TrackerHttpError(response.status, parseRetryAfter(response.headers?.get?.("retry-after") ?? null));
    return expectJson ? await response.json() : undefined as T;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof TrackerHttpError) throw error;
    if (controller.signal.aborted) throw new Error("Tracker request timed out.");
    throw new Error("Unable to reach the tracker. Try again.");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function traktRequest<T>(
  path: "/oauth/device/code" | "/oauth/device/token" | "/oauth/token" | "/oauth/revoke" | "/users/settings",
  client: TrackerClient,
  options: { body?: object; token?: string; signal?: AbortSignal; expectJson?: boolean } = {},
): Promise<T> {
  const { body, token, signal, expectJson } = options;
  return requestTrackerJson<T>((path === "/users/settings" ? TRAKT_API : TRAKT_AUTH) + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      "trakt-api-key": client.id,
      "trakt-api-version": "2",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  }, signal, expectJson);
}

type TokenResponse = {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  created_at?: unknown;
};

function readTokens(value: TokenResponse, previousRefreshToken?: string): TrackerTokens {
  const token = value?.access_token;
  if (typeof token !== "string" || !token.trim() || token.length > 8192) {
    throw new Error("The service returned an invalid sign-in response.");
  }
  const lifetime = value.expires_in;
  if (typeof lifetime !== "number" || !Number.isSafeInteger(lifetime) || lifetime <= 0 || lifetime > 63_072_000) {
    throw new Error("The service returned an invalid token expiration.");
  }
  const issuedAt = typeof value.created_at === "number" && value.created_at > 0
    ? Math.min(Date.now(), value.created_at * 1000)
    : Date.now();
  const refreshToken = typeof value.refresh_token === "string" && value.refresh_token
    ? value.refresh_token
    : previousRefreshToken;
  if (refreshToken && refreshToken.length > 8192) throw new Error("The service returned an invalid refresh token.");
  return { accessToken: token, refreshToken, expiresAt: issuedAt + lifetime * 1000 };
}

function randomVerifier(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

function traktClientFields(client: TrackerClient) {
  return { client_id: client.id, ...(client.secret ? { client_secret: client.secret } : {}) };
}

function malExchange(values: Record<string, string>, signal?: AbortSignal) {
  return requestTrackerJson<TokenResponse>(MAL_TOKEN, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values).toString(),
  }, signal);
}

async function connectTrakt(
  client: TrackerClient,
  showCode: (device: TrackerDeviceCode) => void,
  signal: AbortSignal,
): Promise<TrackerTokens> {
  const device = await traktRequest<{
    device_code: string;
    user_code: string;
    verification_url?: string;
    expires_in: number;
    interval: number;
  }>("/oauth/device/code", client, { body: { client_id: client.id }, signal });
  if (
    !device || typeof device.device_code !== "string" || !device.device_code ||
    typeof device.user_code !== "string" || !/^[a-z0-9-]{4,32}$/i.test(device.user_code) ||
    !Number.isFinite(device.expires_in) || device.expires_in <= 0 || device.expires_in > 3600 ||
    !Number.isFinite(device.interval) || device.interval <= 0
  ) throw new Error("Trakt returned an invalid activation code.");
  const expiresAt = Date.now() + device.expires_in * 1000;
  const verificationUrl = device.verification_url === "https://trakt.tv/activate"
    ? device.verification_url
    : `${TRAKT_AUTH}/activate`;
  showCode({ code: device.user_code, url: verificationUrl });
  let delay = Math.max(1, device.interval) * 1000;
  while (Date.now() < expiresAt) {
    await wait(Math.min(delay, expiresAt - Date.now()), signal);
    if (Date.now() >= expiresAt) break;
    try {
      const tokens = await traktRequest<TokenResponse>("/oauth/device/token", client, {
        body: { ...traktClientFields(client), code: device.device_code },
        signal,
      });
      return readTokens(tokens);
    } catch (error) {
      if (!(error instanceof TrackerHttpError)) throw error;
      if (error.status === 400) continue;
      if (error.status === 429) {
        delay += 5000;
        continue;
      }
      if (error.status === 410) break;
      if (error.status === 403 || error.status === 418) throw new Error("Authorization declined.");
      throw error;
    }
  }
  throw new Error("The activation code expired. Try again for a new code.");
}

export async function connectTracker(
  service: TrackerId,
  client: TrackerClient,
  showCode: (device: TrackerDeviceCode) => void,
  signal: AbortSignal,
): Promise<TrackerTokens> {
  if (service === "trakt") return connectTrakt(client, showCode, signal);

  const state = randomVerifier();
  const redirect = trackerRedirect(service);
  const isAniList = service === "anilist";
  const verifier = isAniList ? undefined : randomVerifier();
  const url = new URL(isAniList
    ? "https://anilist.co/api/v2/oauth/authorize"
    : "https://myanimelist.net/v1/oauth2/authorize");
  url.search = new URLSearchParams({
    client_id: client.id,
    state,
    // AniList's implicit grant rejects redirect_uri; it uses the app's registered URL.
    ...(isAniList ? {} : { redirect_uri: redirect }),
    response_type: isAniList ? "token" : "code",
    // MyAnimeList requires the plain PKCE method.
    ...(verifier ? { code_challenge: verifier, code_challenge_method: "plain" } : {}),
  }).toString();
  const params = await authorizeInBrowser(url.href, service, state, signal);
  if (!verifier) {
    return readTokens({
      access_token: params.get("access_token"),
      expires_in: Number(params.get("expires_in")) || 31_536_000,
    });
  }
  return readTokens(await malExchange({
    client_id: client.id,
    code: params.get("code")!,
    code_verifier: verifier,
    redirect_uri: redirect,
    grant_type: "authorization_code",
  }, signal));
}

export async function trackerProfile(
  service: TrackerId,
  client: TrackerClient,
  token: string,
  signal?: AbortSignal,
): Promise<string> {
  let name: string | undefined;
  try {
    switch (service) {
      case "trakt": {
        const profile = await traktRequest<{ user?: { username?: string; ids?: { slug?: string } } }>(
          "/users/settings", client, { token, signal },
        );
        name = profile?.user?.username || profile?.user?.ids?.slug;
        break;
      }
      case "anilist": {
        const profile = await requestTrackerJson<{ data?: { Viewer?: { name?: string } } }>("https://graphql.anilist.co", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ query: "{ Viewer { name } }" }),
        }, signal);
        name = profile?.data?.Viewer?.name;
        break;
      }
      case "myanimelist": {
        const profile = await requestTrackerJson<{ name?: string }>("https://api.myanimelist.net/v2/users/@me", {
          headers: { Authorization: `Bearer ${token}` },
        }, signal);
        name = profile?.name;
        break;
      }
    }
  } catch (error) {
    if (error instanceof TrackerHttpError && error.status === 401) throw new TrackerReconnectError();
    throw error;
  }
  if (typeof name !== "string" || !name.trim()) throw new Error("Unable to load the connected account.");
  return name.trim().slice(0, 256);
}

export async function refreshTracker(
  service: TrackerId,
  client: TrackerClient,
  refreshToken: string | undefined,
  signal?: AbortSignal,
): Promise<TrackerTokens> {
  if (service === "anilist" || !refreshToken) throw new TrackerReconnectError();
  try {
    const fields = { refresh_token: refreshToken, grant_type: "refresh_token" };
    const response = service === "trakt"
      ? await traktRequest<TokenResponse>("/oauth/token", client, {
        signal,
        body: {
          ...fields,
          ...traktClientFields(client),
          ...(client.secret ? { redirect_uri: "vega://trakt/callback" } : {}),
        },
      })
      : await malExchange({ ...fields, client_id: client.id }, signal);
    return readTokens(response, refreshToken);
  } catch (error) {
    if (error instanceof TrackerHttpError && (error.status === 400 || error.status === 401)) {
      throw new TrackerReconnectError();
    }
    throw error;
  }
}

export async function revokeTrakt(client: TrackerClient, token: string): Promise<void> {
  await traktRequest("/oauth/revoke", client, {
    body: { ...traktClientFields(client), token },
    expectJson: false,
  });
}

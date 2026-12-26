import { accountBackendEnabled, normalizeServerUrl } from './config';
import {
  getAccountSession,
  getActiveAccountKey,
  removeAccountSession,
  updateAccountTokens,
} from './secureStore';
import {
  API_VERSION,
  type AuthSessionResponse,
  type DeviceGrantStartResponse,
  type DeviceInfo,
  type MediaBundle,
  type MeResponse,
  type PlatformKind,
  type ProfileIconSelection,
  type ProfileSummary,
  type RefreshTokenResponse,
  type ServerHealth,
  type ServerMeta,
  type SessionInfo,
  type StoredAccountSession,
  type SyncCategory,
  type SyncOperation,
  type SyncPullResponse,
  type SyncPushResponse,
  type SyncSummaryResponse,
} from './types';

export { getDefaultAccountUrls, normalizeServerUrl } from './config';

export class AccountApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'AccountApiError';
  }
}

export function requireAccountBackend(): void {
  if (!accountBackendEnabled) {
    throw new AccountApiError(0, 'accounts_disabled', 'Vega accounts are disabled in this build');
  }
}

export type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

let customFetchImpl: FetchImpl | undefined;
let onSessionRevoked: ((scopeKey: string, reason: string) => void) | undefined;
const refreshFlights = new Map<string, Promise<StoredAccountSession>>();

export function setAccountFetchForTests(impl: FetchImpl | undefined): void {
  customFetchImpl = impl;
}

export function setSessionRevokedHandler(
  handler: ((scopeKey: string, reason: string) => void) | undefined,
): void {
  onSessionRevoked = handler;
}

function getFetch(): FetchImpl {
  return customFetchImpl ?? ((url, init) => globalThis.fetch(url, init));
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000));
  }
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts)) {
    return Math.max(0, ts - Date.now());
  }
  return undefined;
}

async function rawRequestJson<T>(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<T> {
  requireAccountBackend();
  const timeoutMs = init.timeoutMs ?? 15_000;
  const controller = new AbortController();
  const externalSignal = init.signal;
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new AccountApiError(0, 'aborted', 'Request cancelled');
    }
    externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await getFetch()(url, {
      ...init,
      signal: controller.signal,
    });
  } catch (err) {
    if (externalSignal?.aborted) {
      throw new AccountApiError(0, 'aborted', 'Request cancelled');
    }
    if (controller.signal.aborted) {
      throw new AccountApiError(0, 'timeout', 'Request timed out');
    }
    throw new AccountApiError(
      0,
      'network_error',
      err instanceof Error ? err.message : 'Network request failed',
    );
  } finally {
    window.clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onAbort);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    const errObj =
      obj && typeof obj.error === 'object' && obj.error !== null
        ? (obj.error as Record<string, unknown>)
        : null;
    const code =
      (errObj && typeof errObj.code === 'string' && errObj.code) ||
      (obj && typeof obj.error === 'string' && obj.error) ||
      `http_${response.status}`;
    const message =
      (errObj && typeof errObj.message === 'string' && errObj.message) ||
      (obj && typeof obj.message === 'string' && obj.message) ||
      `Request failed (${response.status})`;
    throw new AccountApiError(
      response.status,
      code,
      message,
      errObj?.details ?? obj?.details,
      parseRetryAfter(response.headers.get('retry-after')),
    );
  }

  return parsed as T;
}

export async function checkServerHealth(serverUrl: string): Promise<ServerHealth> {
  const base = normalizeServerUrl(serverUrl);
  return rawRequestJson<ServerHealth>(`${base}/v1/health`, { method: 'GET' });
}

export async function fetchServerMeta(serverUrl: string): Promise<ServerMeta> {
  const base = normalizeServerUrl(serverUrl);
  return rawRequestJson<ServerMeta>(`${base}/v1/meta`, { method: 'GET' });
}

export async function verifyServerCompatibility(
  serverUrl: string,
): Promise<{ serverUrl: string; health: ServerHealth; meta: ServerMeta }> {
  const normalized = normalizeServerUrl(serverUrl);
  const [health, meta] = await Promise.all([
    checkServerHealth(normalized),
    fetchServerMeta(normalized),
  ]);
  if (!health.ok) {
    throw new AccountApiError(503, 'server_unhealthy', 'Sync server reported unhealthy status');
  }
  if (meta.apiVersion !== API_VERSION) {
    throw new AccountApiError(
      400,
      'unsupported_api_version',
      `Server API v${meta.apiVersion} is not supported by this version of Vega`,
    );
  }
  return { serverUrl: normalized, health, meta };
}

export type NativeSignInResponse =
  | (AuthSessionResponse & { twoFactorRequired?: false })
  | { twoFactorRequired: true; twoFactorToken: string };

export async function nativeSignIn(
  serverUrl: string,
  params: {
    email: string;
    password: string;
    deviceName: string;
    platform: PlatformKind;
  },
): Promise<NativeSignInResponse> {
  const base = normalizeServerUrl(serverUrl);
  return rawRequestJson<NativeSignInResponse>(`${base}/v1/auth/native/sign-in`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
}

export async function nativeSignUp(
  serverUrl: string,
  params: {
    name: string;
    email: string;
    password: string;
    deviceName: string;
    platform: PlatformKind;
  },
): Promise<AuthSessionResponse> {
  const base = normalizeServerUrl(serverUrl);
  return rawRequestJson<AuthSessionResponse>(`${base}/v1/auth/native/sign-up`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
}

export async function nativeVerifyTwoFactor(
  serverUrl: string,
  params: {
    twoFactorToken: string;
    code: string;
    useBackup?: boolean;
    deviceName: string;
    platform: PlatformKind;
  },
): Promise<AuthSessionResponse> {
  const base = normalizeServerUrl(serverUrl);
  return rawRequestJson<AuthSessionResponse>(`${base}/v1/auth/native/verify-2fa`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
}

export async function exchangeAuthCode(
  serverUrl: string,
  params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    deviceName: string;
    platform: PlatformKind;
  },
): Promise<AuthSessionResponse> {
  const base = normalizeServerUrl(serverUrl);
  return rawRequestJson<AuthSessionResponse>(`${base}/v1/auth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
}

export async function startDeviceGrant(
  serverUrl: string,
  params: { deviceName: string; platform: PlatformKind },
): Promise<DeviceGrantStartResponse> {
  const base = normalizeServerUrl(serverUrl);
  return rawRequestJson<DeviceGrantStartResponse>(`${base}/v1/auth/device/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
}

export async function pollDeviceGrant(
  serverUrl: string,
  deviceCode: string,
  signal?: AbortSignal,
): Promise<
  | { status: 'pending' }
  | { status: 'denied' }
  | { status: 'expired' }
  | { status: 'approved'; session: AuthSessionResponse }
> {
  const base = normalizeServerUrl(serverUrl);
  try {
    const res = await rawRequestJson<AuthSessionResponse>(`${base}/v1/auth/device/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceCode }),
      signal,
    });
    return { status: 'approved', session: res };
  } catch (err) {
    if (err instanceof AccountApiError) {
      if (err.code === 'authorization_pending' || err.code === 'slow_down') {
        return { status: 'pending' };
      }
      if (err.code === 'access_denied') {
        return { status: 'denied' };
      }
      if (err.code === 'expired_token' || err.status === 410) {
        return { status: 'expired' };
      }
    }
    throw err;
  }
}

async function refreshSessionTokens(scopeKey: string): Promise<StoredAccountSession> {
  const existingFlight = refreshFlights.get(scopeKey);
  if (existingFlight) {
    return existingFlight;
  }

  const flight = (async () => {
    const session = getAccountSession(scopeKey);
    if (!session) {
      throw new AccountApiError(401, 'not_signed_in', 'No active account session');
    }
    const base = normalizeServerUrl(session.serverUrl);
    try {
      const refreshed = await rawRequestJson<RefreshTokenResponse>(`${base}/v1/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: session.refreshToken }),
      });
      const updated = updateAccountTokens(scopeKey, {
        accessToken: refreshed.accessToken,
        accessTokenExpiresAtMs: refreshed.accessTokenExpiresAtMs,
        refreshToken: refreshed.refreshToken,
        refreshTokenExpiresAtMs: refreshed.refreshTokenExpiresAtMs,
      });
      if (!updated) {
        throw new AccountApiError(401, 'session_removed', 'Account session was removed');
      }
      return updated;
    } catch (err) {
      if (err instanceof AccountApiError && (err.status === 401 || err.status === 403)) {
        removeAccountSession(scopeKey);
        onSessionRevoked?.(scopeKey, err.code);
      }
      throw err;
    }
  })().finally(() => {
    refreshFlights.delete(scopeKey);
  });

  refreshFlights.set(scopeKey, flight);
  return flight;
}

export async function ensureFreshSession(
  scopeKey?: string | null,
  forceRefresh = false,
): Promise<{ scopeKey: string; session: StoredAccountSession }> {
  const resolvedScope = scopeKey ?? getActiveAccountKey();
  if (!resolvedScope) {
    throw new AccountApiError(401, 'not_signed_in', 'Sign in to continue');
  }
  const session = getAccountSession(resolvedScope);
  if (!session) {
    throw new AccountApiError(401, 'not_signed_in', 'Sign in to continue');
  }
  const needsRefresh =
    forceRefresh || session.accessTokenExpiresAtMs - Date.now() < 60_000;
  if (needsRefresh) {
    const updated = await refreshSessionTokens(resolvedScope);
    return { scopeKey: resolvedScope, session: updated };
  }
  return { scopeKey: resolvedScope, session };
}

async function authedRequest<T>(
  path: string,
  init: RequestInit & { timeoutMs?: number } = {},
  scopeKey?: string | null,
): Promise<T> {
  const { scopeKey: activeScope, session } = await ensureFreshSession(scopeKey);
  const base = normalizeServerUrl(session.serverUrl);
  const makeHeaders = (token: string) => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    return headers;
  };

  try {
    return await rawRequestJson<T>(`${base}${path}`, {
      ...init,
      headers: makeHeaders(session.accessToken),
    });
  } catch (err) {
    if (err instanceof AccountApiError && err.status === 401) {
      const refreshed = await refreshSessionTokens(activeScope);
      return rawRequestJson<T>(`${base}${path}`, {
        ...init,
        headers: makeHeaders(refreshed.accessToken),
      });
    }
    throw err;
  }
}

export async function fetchMe(scopeKey?: string | null): Promise<MeResponse> {
  return authedRequest<MeResponse>('/v1/me', { method: 'GET' }, scopeKey);
}

export async function updateProfile(
  profileId: string,
  patch: { displayName?: string; icon?: ProfileIconSelection },
  scopeKey?: string | null,
): Promise<ProfileSummary> {
  const res = await authedRequest<{ profile: ProfileSummary }>(
    `/v1/profiles/${encodeURIComponent(profileId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
    scopeKey,
  );
  return res.profile;
}

export async function approveDeviceGrant(
  userCode: string,
  scopeKey?: string | null,
): Promise<{ ok: boolean }> {
  return authedRequest<{ ok: boolean }>(
    '/v1/auth/device/approve',
    {
      method: 'POST',
      body: JSON.stringify({ userCode }),
    },
    scopeKey,
  );
}

export async function listDevices(scopeKey?: string | null): Promise<DeviceInfo[]> {
  const res = await authedRequest<{ devices: DeviceInfo[] }>(
    '/v1/devices',
    { method: 'GET' },
    scopeKey,
  );
  return res.devices ?? [];
}

export async function renameDevice(
  deviceId: string,
  name: string,
  scopeKey?: string | null,
): Promise<DeviceInfo> {
  const res = await authedRequest<{ device: DeviceInfo }>(
    `/v1/devices/${encodeURIComponent(deviceId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    },
    scopeKey,
  );
  return res.device;
}

export async function revokeDevice(
  deviceId: string,
  scopeKey?: string | null,
): Promise<void> {
  await authedRequest<void>(
    `/v1/devices/${encodeURIComponent(deviceId)}`,
    { method: 'DELETE' },
    scopeKey,
  );
}

export async function listSessions(scopeKey?: string | null): Promise<SessionInfo[]> {
  const res = await authedRequest<{ sessions: SessionInfo[] }>(
    '/v1/sessions',
    { method: 'GET' },
    scopeKey,
  );
  return res.sessions ?? [];
}

export async function revokeSession(
  sessionId: string,
  scopeKey?: string | null,
): Promise<void> {
  await authedRequest<void>(
    `/v1/sessions/${encodeURIComponent(sessionId)}`,
    { method: 'DELETE' },
    scopeKey,
  );
}

export async function revokeOtherSessions(scopeKey?: string | null): Promise<void> {
  await authedRequest<void>('/v1/sessions/revoke-others', { method: 'POST' }, scopeKey);
}

export async function logoutCurrentSession(scopeKey?: string | null): Promise<void> {
  const resolvedScope = scopeKey ?? getActiveAccountKey();
  const session = getAccountSession(resolvedScope);
  if (!session) return;
  try {
    await authedRequest<void>(
      '/v1/auth/logout',
      {
        method: 'POST',
        body: JSON.stringify({ refreshToken: session.refreshToken }),
      },
      resolvedScope,
    );
  } catch {
    // Ignore network/already-revoked errors on local sign-out
  }
}

export async function fetchSyncSummary(
  profileId: string,
  scopeKey?: string | null,
): Promise<SyncSummaryResponse> {
  return authedRequest<SyncSummaryResponse>(
    `/v1/profiles/${encodeURIComponent(profileId)}/sync/summary`,
    { method: 'GET' },
    scopeKey,
  );
}

export async function updateCategoryPreference(
  profileId: string,
  category: SyncCategory,
  enabled: boolean,
  scopeKey?: string | null,
): Promise<void> {
  return updateSyncSelection(profileId, { [category]: enabled }, scopeKey);
}

export async function updateSyncSelection(
  profileId: string,
  categories: Partial<Record<SyncCategory, boolean>>,
  scopeKey?: string | null,
): Promise<void> {
  await authedRequest<void>(
    `/v1/profiles/${encodeURIComponent(profileId)}/sync/selection`,
    {
      method: 'PUT',
      body: JSON.stringify({ categories }),
    },
    scopeKey,
  );
}

export async function acknowledgeSync(
  profileId: string, category: SyncCategory, generation: number, cursor: number, scopeKey: string,
): Promise<void> {
  await authedRequest<void>(
    `/v1/profiles/${encodeURIComponent(profileId)}/sync/ack`,
    { method: 'POST', body: JSON.stringify({ category, generation, cursor }) },
    scopeKey,
  );
}

export async function pullSyncCategory(
  profileId: string,
  category: SyncCategory,
  cursor: number,
  generation?: number,
  limit = 200,
  scopeKey?: string | null,
): Promise<SyncPullResponse> {
  const qs = new URLSearchParams({
    category,
    since: String(Math.max(0, cursor)),
    limit: String(limit),
  });
  if (typeof generation === 'number' && generation > 0) {
    qs.set('generation', String(generation));
  }
  return authedRequest<SyncPullResponse>(
    `/v1/profiles/${encodeURIComponent(profileId)}/sync/pull?${qs.toString()}`,
    { method: 'GET' },
    scopeKey,
  );
}

export async function fetchSyncSnapshot(
  profileId: string,
  category: SyncCategory,
  afterRecordId?: string,
  limit = 200,
  scopeKey?: string | null,
): Promise<SyncPullResponse> {
  const qs = new URLSearchParams({
    category,
    limit: String(limit),
  });
  if (afterRecordId) {
    qs.set('after', afterRecordId);
  }
  return authedRequest<SyncPullResponse>(
    `/v1/profiles/${encodeURIComponent(profileId)}/sync/snapshot?${qs.toString()}`,
    { method: 'GET' },
    scopeKey,
  );
}

export async function pushSyncOperations(
  profileId: string,
  ops: SyncOperation[],
  media?: MediaBundle,
  scopeKey?: string | null,
): Promise<SyncPushResponse> {
  const body: Record<string, unknown> = { operations: ops };
  if (
    media &&
    (media.titles.length > 0 || media.aliases.length > 0 || media.episodes.length > 0)
  ) {
    body.media = media;
  }
  return authedRequest<SyncPushResponse>(
    `/v1/profiles/${encodeURIComponent(profileId)}/sync/push`,
    {
      method: 'POST',
      body: JSON.stringify(body),
      timeoutMs: 25_000,
    },
    scopeKey,
  );
}

export async function clearSyncCategory(
  profileId: string,
  category: SyncCategory,
  scopeKey?: string | null,
): Promise<{ generation: number; head: number }> {
  return authedRequest<{ generation: number; head: number }>(
    `/v1/profiles/${encodeURIComponent(profileId)}/sync/categories/${encodeURIComponent(category)}`,
    { method: 'DELETE' },
    scopeKey,
  );
}

export async function requestLiveTicket(
  profileId: string,
  scopeKey?: string | null,
): Promise<{ ticket: string; expiresAtMs: number; wsUrl: string }> {
  const { session } = await ensureFreshSession(scopeKey);
  const res = await authedRequest<{ ticket: string; expiresAtMs: number }>(
    `/v1/profiles/${encodeURIComponent(profileId)}/sync/live-ticket`,
    { method: 'POST' },
    scopeKey,
  );
  const wsBase = normalizeServerUrl(session.serverUrl)
    .replace(/^https:\/\//i, 'wss://')
    .replace(/^http:\/\//i, 'ws://');
  return {
    ...res,
    wsUrl: `${wsBase}/v1/profiles/${encodeURIComponent(profileId)}/sync/live`,
  };
}

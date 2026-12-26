import { onOpenUrl } from '@tauri-apps/plugin-deep-link';
import { openExternalUrl } from '../../platform/externalLinks';
import { isTauriRuntime } from '../../platform/host';
import {
  approveDeviceGrant,
  exchangeAuthCode,
  nativeSignIn,
  nativeSignUp,
  nativeVerifyTwoFactor,
  pollDeviceGrant,
  startDeviceGrant,
  verifyServerCompatibility,
} from './apiClient';
import {
  getAppPlatform,
  getDefaultAccountUrls,
  getDefaultDeviceName,
  normalizeServerUrl,
} from './config';
import { saveAccountSession } from './secureStore';
import { cacheProfileForScope } from './syncStateStore';
import type {
  AuthSessionResponse,
  DeviceGrantStartResponse,
  StoredAccountSession,
} from './types';

const WEB_PKCE_STORAGE_KEY = 'vega_account_web_pkce_v1';

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function generateRandomBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function createPkcePair(): Promise<{
  codeVerifier: string;
  codeChallenge: string;
}> {
  const codeVerifier = generateRandomBase64Url(32);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(codeVerifier),
  );
  const codeChallenge = base64UrlEncode(new Uint8Array(digest));
  return { codeVerifier, codeChallenge };
}

function persistSignedInSession(
  serverUrl: string,
  serverId: string,
  webOrigin: string,
  deviceName: string,
  auth: AuthSessionResponse,
): { scopeKey: string; session: StoredAccountSession } {
  const account = auth.account;
  if (!account) {
    throw new Error('Server did not return account details');
  }
  const primaryProfileId = auth.primaryProfile?.id ?? account.primaryProfileId;
  const session: StoredAccountSession = {
    serverUrl,
    serverId,
    webOrigin,
    accountId: account.id,
    username: account.username,
    primaryProfileId,
    deviceId: auth.device.id,
    deviceName: auth.device.name || deviceName,
    platform: auth.device.platform || getAppPlatform(),
    accessToken: auth.accessToken,
    accessTokenExpiresAtMs: auth.accessTokenExpiresAtMs,
    refreshToken: auth.refreshToken,
    refreshTokenExpiresAtMs: auth.refreshTokenExpiresAtMs,
  };
  const scopeKey = saveAccountSession(session, true);
  if (auth.primaryProfile) {
    cacheProfileForScope(scopeKey, { profile: auth.primaryProfile });
  }
  return { scopeKey, session };
}

export type CredentialSignInResult =
  | { status: 'signed_in'; scopeKey: string; session: StoredAccountSession }
  | {
      status: 'two_factor_required';
      twoFactorToken: string;
      serverUrl: string;
      deviceName: string;
    };

export async function signInWithCredentials(params: {
  email: string;
  password: string;
  serverUrl?: string;
  deviceName?: string;
}): Promise<CredentialSignInResult> {
  const defaults = getDefaultAccountUrls();
  const targetServer = normalizeServerUrl(params.serverUrl || defaults.serverUrl);
  const deviceName = (params.deviceName || getDefaultDeviceName()).trim();
  const { serverUrl, meta } = await verifyServerCompatibility(targetServer);
  const webOrigin = meta.webOrigin || defaults.webOrigin || serverUrl;

  const response = await nativeSignIn(serverUrl, {
    email: params.email.trim(),
    password: params.password,
    deviceName,
    platform: getAppPlatform(),
  });

  if ('twoFactorRequired' in response && response.twoFactorRequired) {
    return {
      status: 'two_factor_required',
      twoFactorToken: response.twoFactorToken,
      serverUrl,
      deviceName,
    };
  }

  const saved = persistSignedInSession(
    serverUrl,
    meta.serverId,
    webOrigin,
    deviceName,
    response as AuthSessionResponse,
  );
  return { status: 'signed_in', ...saved };
}

export async function signUpWithCredentials(params: {
  name: string;
  email: string;
  password: string;
  serverUrl?: string;
  deviceName?: string;
}): Promise<{ scopeKey: string; session: StoredAccountSession }> {
  const defaults = getDefaultAccountUrls();
  const targetServer = normalizeServerUrl(params.serverUrl || defaults.serverUrl);
  const deviceName = (params.deviceName || getDefaultDeviceName()).trim();
  const { serverUrl, meta } = await verifyServerCompatibility(targetServer);
  const webOrigin = meta.webOrigin || defaults.webOrigin || serverUrl;

  const response = await nativeSignUp(serverUrl, {
    name: params.name.trim(),
    email: params.email.trim(),
    password: params.password,
    deviceName,
    platform: getAppPlatform(),
  });

  return persistSignedInSession(serverUrl, meta.serverId, webOrigin, deviceName, response);
}

export async function verifyTwoFactorSignIn(params: {
  twoFactorToken: string;
  code: string;
  useBackup?: boolean;
  serverUrl?: string;
  deviceName?: string;
}): Promise<{ scopeKey: string; session: StoredAccountSession }> {
  const defaults = getDefaultAccountUrls();
  const targetServer = normalizeServerUrl(params.serverUrl || defaults.serverUrl);
  const deviceName = (params.deviceName || getDefaultDeviceName()).trim();
  const { serverUrl, meta } = await verifyServerCompatibility(targetServer);
  const webOrigin = meta.webOrigin || defaults.webOrigin || serverUrl;

  const response = await nativeVerifyTwoFactor(serverUrl, {
    twoFactorToken: params.twoFactorToken,
    code: params.code.trim(),
    useBackup: params.useBackup,
    deviceName,
    platform: getAppPlatform(),
  });

  return persistSignedInSession(serverUrl, meta.serverId, webOrigin, deviceName, response);
}

export interface QrDeviceLoginHandle {
  serverUrl: string;
  serverId: string;
  webOrigin: string;
  deviceName: string;
  grant: DeviceGrantStartResponse;
}

export async function startQrDeviceSignIn(params?: {
  serverUrl?: string;
  deviceName?: string;
}): Promise<QrDeviceLoginHandle> {
  const defaults = getDefaultAccountUrls();
  const targetServer = normalizeServerUrl(params?.serverUrl || defaults.serverUrl);
  const deviceName = (params?.deviceName || getDefaultDeviceName()).trim();
  const { serverUrl, meta } = await verifyServerCompatibility(targetServer);
  const webOrigin = meta.webOrigin || defaults.webOrigin || serverUrl;

  const grant = await startDeviceGrant(serverUrl, {
    deviceName,
    platform: getAppPlatform(),
  });

  return {
    serverUrl,
    serverId: meta.serverId,
    webOrigin,
    deviceName,
    grant,
  };
}

export async function pollQrDeviceSignInOnce(
  handle: QrDeviceLoginHandle,
  signal?: AbortSignal,
): Promise<
  | { status: 'pending' }
  | { status: 'denied' }
  | { status: 'expired' }
  | { status: 'approved'; scopeKey: string; session: StoredAccountSession }
> {
  const result = await pollDeviceGrant(handle.serverUrl, handle.grant.deviceCode, signal);
  if (result.status !== 'approved') {
    return result;
  }
  const saved = persistSignedInSession(
    handle.serverUrl,
    handle.serverId,
    handle.webOrigin,
    handle.deviceName,
    result.session,
  );
  return { status: 'approved', ...saved };
}

function parseDesktopAuthCallback(link: string, expectedState: string): string | null {
  try {
    const parsed = new URL(link);
    if (
      parsed.protocol !== 'vega:' ||
      parsed.host !== 'auth' ||
      parsed.pathname !== '/callback'
    ) {
      return null;
    }
    const state = parsed.searchParams.get('state');
    if (!state || state !== expectedState) return null;
    const error = parsed.searchParams.get('error');
    if (error) {
      throw new Error(parsed.searchParams.get('error_description') || 'Sign-in cancelled');
    }
    return parsed.searchParams.get('code');
  } catch (err) {
    if (err instanceof Error && err.message !== 'Invalid URL') {
      throw err;
    }
    return null;
  }
}

export async function startBrowserSignIn(params?: {
  serverUrl?: string;
  deviceName?: string;
  signal?: AbortSignal;
}): Promise<{ status: 'signed_in'; scopeKey: string; session: StoredAccountSession } | { status: 'redirected' }> {
  const defaults = getDefaultAccountUrls();
  const targetServer = normalizeServerUrl(params?.serverUrl || defaults.serverUrl);
  const deviceName = (params?.deviceName || getDefaultDeviceName()).trim();
  const { serverUrl, meta } = await verifyServerCompatibility(targetServer);
  const webOrigin = (meta.webOrigin || defaults.webOrigin || serverUrl).replace(/\/+$/, '');
  const { codeVerifier, codeChallenge } = await createPkcePair();
  const state = generateRandomBase64Url(20);

  if (!isTauriRuntime()) {
    const redirectUri = `${window.location.origin}/auth/callback`;
    window.sessionStorage.setItem(
      WEB_PKCE_STORAGE_KEY,
      JSON.stringify({
        serverUrl,
        serverId: meta.serverId,
        webOrigin,
        deviceName,
        codeVerifier,
        state,
        redirectUri,
        createdAt: Date.now(),
      }),
    );
    const authorizeUrl = new URL(`${webOrigin}/login`);
    authorizeUrl.searchParams.set('app_auth', '1');
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    authorizeUrl.searchParams.set('code_challenge', codeChallenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('state', state);
    authorizeUrl.searchParams.set('device_name', deviceName);
    authorizeUrl.searchParams.set('platform', getAppPlatform());
    window.location.assign(authorizeUrl.toString());
    return { status: 'redirected' };
  }

  const redirectUri = 'vega://auth/callback';
  const authorizeUrl = new URL(`${webOrigin}/login`);
  authorizeUrl.searchParams.set('app_auth', '1');
  authorizeUrl.searchParams.set('redirect_uri', redirectUri);
  authorizeUrl.searchParams.set('code_challenge', codeChallenge);
  authorizeUrl.searchParams.set('code_challenge_method', 'S256');
  authorizeUrl.searchParams.set('state', state);
  authorizeUrl.searchParams.set('device_name', deviceName);
  authorizeUrl.searchParams.set('platform', getAppPlatform());

  const code = await new Promise<string>((resolve, reject) => {
    let stopListening: (() => void) | undefined;
    let finished = false;
    const signal = params?.signal;
    const finish = (outcome: string | Error) => {
      if (finished) return;
      finished = true;
      window.clearTimeout(timer);
      stopListening?.();
      signal?.removeEventListener('abort', onAbort);
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };
    const onAbort = () => finish(new Error('Sign-in cancelled'));
    const timer = window.setTimeout(
      () => finish(new Error('Browser sign-in timed out. Try again.')),
      300_000,
    );
    signal?.addEventListener('abort', onAbort, { once: true });

    void onOpenUrl((links) => {
      for (const link of links) {
        try {
          const matchedCode = parseDesktopAuthCallback(link, state);
          if (matchedCode) {
            finish(matchedCode);
            break;
          }
        } catch (err) {
          finish(err instanceof Error ? err : new Error('Browser sign-in failed'));
          break;
        }
      }
    })
      .then(async (stop) => {
        if (finished) {
          stop();
          return;
        }
        stopListening = stop;
        try {
          await openExternalUrl(authorizeUrl.toString());
        } catch {
          finish(new Error('Unable to open the browser sign-in page'));
        }
      })
      .catch(() => finish(new Error('Unable to listen for browser sign-in callback')));
  });

  const response = await exchangeAuthCode(serverUrl, {
    code,
    codeVerifier,
    redirectUri,
    deviceName,
    platform: getAppPlatform(),
  });
  const saved = persistSignedInSession(serverUrl, meta.serverId, webOrigin, deviceName, response);
  return { status: 'signed_in', ...saved };
}

export async function completeWebBrowserSignIn(
  search: string,
): Promise<{ scopeKey: string; session: StoredAccountSession }> {
  const raw = window.sessionStorage.getItem(WEB_PKCE_STORAGE_KEY);
  window.sessionStorage.removeItem(WEB_PKCE_STORAGE_KEY);
  if (!raw) {
    throw new Error('No pending browser sign-in found');
  }
  const pending = JSON.parse(raw) as {
    serverUrl: string;
    serverId: string;
    webOrigin: string;
    deviceName: string;
    codeVerifier: string;
    state: string;
    redirectUri: string;
  };
  const params = new URLSearchParams(search);
  const error = params.get('error');
  if (error) {
    throw new Error(params.get('error_description') || 'Sign-in cancelled');
  }
  const state = params.get('state');
  const code = params.get('code');
  if (!state || state !== pending.state || !code) {
    throw new Error('Invalid sign-in callback parameters');
  }
  const response = await exchangeAuthCode(pending.serverUrl, {
    code,
    codeVerifier: pending.codeVerifier,
    redirectUri: pending.redirectUri,
    deviceName: pending.deviceName,
    platform: getAppPlatform(),
  });
  return persistSignedInSession(
    pending.serverUrl,
    pending.serverId,
    pending.webOrigin,
    pending.deviceName,
    response,
  );
}

export async function approveQrUserCode(
  userCode: string,
  scopeKey?: string | null,
): Promise<void> {
  const cleaned = userCode.trim().toUpperCase();
  if (!cleaned) {
    throw new Error('Enter the 8-character code shown on the other device');
  }
  await approveDeviceGrant(cleaned, scopeKey);
}

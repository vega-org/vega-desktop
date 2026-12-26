import { isTauriRuntime } from '../../platform/host';
import type { PlatformKind } from './types';

function readEnvUrl(raw: string | undefined): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || trimmed === 'disabled' || trimmed === 'off') {
    return '';
  }
  return trimmed.replace(/\/+$/, '');
}

const DEFAULT_API_URL = readEnvUrl(import.meta.env?.VITE_ACCOUNT_API_URL);
const DEFAULT_WEB_URL = readEnvUrl(import.meta.env?.VITE_ACCOUNT_WEB_URL);

export const accountBackendEnabled = DEFAULT_API_URL.length > 0;

export function getDefaultAccountUrls(): { serverUrl: string; webOrigin: string } {
  return {
    serverUrl: DEFAULT_API_URL,
    webOrigin: DEFAULT_WEB_URL,
  };
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('Enter a Vega sync server URL');
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error('Invalid server URL');
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error('Sync server URL must use HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Server URL must not include credentials');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function getAppPlatform(): PlatformKind {
  if (import.meta.env?.VITE_TV_HOST) {
    return 'tv';
  }
  return isTauriRuntime() ? 'desktop' : 'web';
}

export function getDefaultDeviceName(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (import.meta.env?.VITE_TV_HOST) {
    return `Vega TV (${String(import.meta.env.VITE_TV_HOST)})`;
  }
  if (isTauriRuntime()) {
    if (/windows/i.test(ua)) return 'Vega Desktop (Windows)';
    if (/macintosh|mac os/i.test(ua)) return 'Vega Desktop (macOS)';
    if (/linux/i.test(ua)) return 'Vega Desktop (Linux)';
    return 'Vega Desktop';
  }
  if (/edg\//i.test(ua)) return 'Vega Web (Edge)';
  if (/firefox/i.test(ua)) return 'Vega Web (Firefox)';
  if (/chrome|crios/i.test(ua)) return 'Vega Web (Chrome)';
  if (/safari/i.test(ua)) return 'Vega Web (Safari)';
  return 'Vega Web';
}

export function getAppVersion(): string {
  return String(import.meta.env?.VITE_APP_VERSION || '3.1.0');
}

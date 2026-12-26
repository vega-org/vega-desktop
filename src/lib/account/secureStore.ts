import { mainStorage } from '../storage/StorageService';
import type { SavedAccountSummary, StoredAccountSession } from './types';

const SESSIONS_KEY = 'vega_account_sessions_v1';
const ACTIVE_SCOPE_KEY = 'vega_account_active_scope_v1';

export function makeAccountScopeKey(
  serverId: string,
  accountId: string,
  primaryProfileId: string,
): string {
  return `${serverId}:${accountId}:${primaryProfileId}`;
}

function readSessionsMap(): Record<string, StoredAccountSession> {
  const raw = mainStorage.getObject<Record<string, StoredAccountSession>>(SESSIONS_KEY);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  return raw;
}

function writeSessionsMap(map: Record<string, StoredAccountSession>): void {
  mainStorage.setObject(SESSIONS_KEY, map);
}

export function getActiveAccountKey(): string | null {
  const key = mainStorage.getString(ACTIVE_SCOPE_KEY);
  return key && key.trim().length > 0 ? key.trim() : null;
}

export function setActiveAccountKey(scopeKey: string | null): void {
  if (!scopeKey) {
    mainStorage.delete(ACTIVE_SCOPE_KEY);
    return;
  }
  mainStorage.setString(ACTIVE_SCOPE_KEY, scopeKey);
}

export function getAccountSession(scopeKey?: string | null): StoredAccountSession | null {
  const target = scopeKey ?? getActiveAccountKey();
  if (!target) return null;
  const map = readSessionsMap();
  return map[target] ?? null;
}

export function saveAccountSession(
  session: StoredAccountSession,
  makeActive = true,
): string {
  const scopeKey = makeAccountScopeKey(
    session.serverId,
    session.accountId,
    session.primaryProfileId,
  );
  const map = readSessionsMap();
  map[scopeKey] = session;
  writeSessionsMap(map);
  if (makeActive) {
    setActiveAccountKey(scopeKey);
  }
  return scopeKey;
}

export function updateAccountTokens(
  scopeKey: string,
  patch: Partial<
    Pick<
      StoredAccountSession,
      | 'accessToken'
      | 'accessTokenExpiresAtMs'
      | 'refreshToken'
      | 'refreshTokenExpiresAtMs'
      | 'username'
      | 'primaryProfileId'
      | 'deviceName'
    >
  >,
): StoredAccountSession | null {
  const map = readSessionsMap();
  const existing = map[scopeKey];
  if (!existing) return null;
  const updated: StoredAccountSession = { ...existing, ...patch };
  map[scopeKey] = updated;
  writeSessionsMap(map);
  return updated;
}

export function removeAccountSession(scopeKey: string): void {
  const map = readSessionsMap();
  if (scopeKey in map) {
    delete map[scopeKey];
    writeSessionsMap(map);
  }
  if (getActiveAccountKey() === scopeKey) {
    const remaining = Object.keys(map);
    setActiveAccountKey(remaining[0] ?? null);
  }
}

export function listSavedAccounts(): SavedAccountSummary[] {
  const map = readSessionsMap();
  return Object.entries(map).map(([scopeKey, session]) => ({
    scopeKey,
    serverUrl: session.serverUrl,
    serverId: session.serverId,
    accountId: session.accountId,
    username: session.username,
    primaryProfileId: session.primaryProfileId,
    deviceId: session.deviceId,
    deviceName: session.deviceName,
  }));
}

export function clearAllAccountSessions(): void {
  mainStorage.delete(SESSIONS_KEY);
  mainStorage.delete(ACTIVE_SCOPE_KEY);
}

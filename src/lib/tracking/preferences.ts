import { mainStorage } from "../storage";
import { animeOnly, registerLocalTrackingCleanup } from "./manualTracking";
import type { TrackerId } from "./trackerAuth";
import type { TrackingTitle } from "./types";

const TITLE_ENABLED_PREFIX = "tracking:title-enabled-v1:";
const MANUAL_EDIT_PREFIX = "tracking:manual-edit-v1:";
const AUTO_TOAST_KEY = "tracking:auto-update-toast-v1";

const listeners = new Set<() => void>();

export function subscribeTrackingPreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notify() {
  for (const listener of listeners) {
    try { listener(); } catch { /* Ignore subscriber errors. */ }
  }
}

export const accountScope = (service: TrackerId, accountName: string) =>
  JSON.stringify([service, accountName]);

const accountPrefKey = (name: string, service: TrackerId, accountName: string) =>
  `tracking:${name}-v1:${accountScope(service, accountName)}`;

const titleKey = (prefix: string, service: TrackerId, accountName: string, title: TrackingTitle) =>
  prefix + JSON.stringify([service, accountName, title.kind, title.scope]);

const getBool = (name: string, service: TrackerId, accountName: string, fallback: boolean) =>
  mainStorage.getBool(accountPrefKey(name, service, accountName), fallback);

const setBool = (name: string, service: TrackerId, accountName: string, enabled: boolean) => {
  mainStorage.setBool(accountPrefKey(name, service, accountName), enabled);
  notify();
};

export const automaticEnabled = (service: TrackerId, accountName: string) =>
  getBool("auto-enabled", service, accountName, true);
export const setAutomaticEnabled = (service: TrackerId, accountName: string, enabled: boolean) =>
  setBool("auto-enabled", service, accountName, enabled);

export const requireOptIn = (service: TrackerId, accountName: string) =>
  getBool("require-opt-in", service, accountName, true);
export const setRequireOptIn = (service: TrackerId, accountName: string, enabled: boolean) =>
  setBool("require-opt-in", service, accountName, enabled);

export const confirmGuesses = (service: TrackerId, accountName: string) =>
  getBool("confirm-guesses", service, accountName, true);
export const setConfirmGuesses = (service: TrackerId, accountName: string, enabled: boolean) =>
  setBool("confirm-guesses", service, accountName, enabled);

export const alwaysConfirm = (service: TrackerId, accountName: string) =>
  getBool("always-confirm", service, accountName, false);
export const setAlwaysConfirm = (service: TrackerId, accountName: string, enabled: boolean) =>
  setBool("always-confirm", service, accountName, enabled);

export const markEarlier = (service: TrackerId, accountName: string) =>
  service === "trakt" && getBool("mark-earlier", service, accountName, false);
export const setMarkEarlier = (service: TrackerId, accountName: string, enabled: boolean) =>
  setBool("mark-earlier", service, accountName, enabled);

export const autoUpdateToast = () => mainStorage.getBool(AUTO_TOAST_KEY, false);
export const setAutoUpdateToast = (enabled: boolean) => {
  mainStorage.setBool(AUTO_TOAST_KEY, enabled);
  notify();
};

export function savedTitleEnabled(
  service: TrackerId,
  accountName: string,
  title: TrackingTitle,
): boolean | undefined {
  const key = titleKey(TITLE_ENABLED_PREFIX, service, accountName, title);
  return mainStorage.getObject<boolean>(key);
}

export function titleEnabled(
  service: TrackerId,
  accountName: string,
  title: TrackingTitle,
): boolean {
  const saved = savedTitleEnabled(service, accountName, title);
  return saved !== undefined ? saved : !requireOptIn(service, accountName);
}

export function setTitleEnabled(
  service: TrackerId,
  accountName: string,
  title: TrackingTitle,
  enabled: boolean,
): void {
  mainStorage.setObject(titleKey(TITLE_ENABLED_PREFIX, service, accountName, title), enabled);
  notify();
}

export function visibleFor(
  service: TrackerId,
  accountName: string,
  title: TrackingTitle,
  isAnime: boolean,
): boolean {
  if (service === "trakt") return true;
  return isAnime || !animeOnly(service) || savedTitleEnabled(service, accountName, title) === true;
}

export function recordManualCorrection(
  service: TrackerId,
  accountName: string,
  title: TrackingTitle,
  at = Date.now(),
): void {
  mainStorage.setNumber(titleKey(MANUAL_EDIT_PREFIX, service, accountName, title), at);
}

export function manualCorrectionAt(
  service: TrackerId,
  accountName: string,
  title: TrackingTitle,
): number {
  const value = mainStorage.getNumber(titleKey(MANUAL_EDIT_PREFIX, service, accountName, title));
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isLocalScopeString(scopeValue: string, localIds: ReadonlySet<string>): boolean {
  let scope: unknown;
  try {
    scope = JSON.parse(scopeValue);
  } catch {
    return false;
  }
  if (!Array.isArray(scope)) return false;
  if (scope[0] === "local" && typeof scope[1] === "string") {
    return localIds.has(scope[1]);
  }
  if (scope[0] === "mapping-override" && typeof scope[1] === "string") {
    return isLocalScopeString(scope[1], localIds);
  }
  return false;
}

export function forgetLocalTrackingPreferences(localIds: ReadonlySet<string>): void {
  if (!localIds.size) return;
  for (const key of mainStorage.getKeys()) {
    const prefix = key.startsWith(TITLE_ENABLED_PREFIX)
      ? TITLE_ENABLED_PREFIX
      : key.startsWith(MANUAL_EDIT_PREFIX)
        ? MANUAL_EDIT_PREFIX
        : undefined;
    if (!prefix) continue;
    let parts: unknown;
    try {
      parts = JSON.parse(key.slice(prefix.length));
    } catch {
      continue;
    }
    if (!Array.isArray(parts) || typeof parts[3] !== "string") continue;
    if (isLocalScopeString(parts[3], localIds)) {
      mainStorage.delete(key);
    }
  }
}

registerLocalTrackingCleanup(forgetLocalTrackingPreferences);

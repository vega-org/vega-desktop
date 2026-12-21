import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../../platform/host";
import {
  connectTracker,
  refreshTracker,
  revokeTrakt,
  trackerProfile,
  TrackerHttpError,
  TrackerReconnectError,
  type TrackerClient,
  type TrackerDeviceCode,
  type TrackerId,
  type TrackerTokens,
} from "./trackerAuth";

type Slot = "client" | "session";
type Session = TrackerTokens & { name: string; clientId: string };

export interface TrackerAccount {
  name?: string;
  configured: boolean;
  hasCustomClient: boolean;
  needsReconnect: boolean;
}

export interface TrackerConnection {
  service: TrackerId;
  name: string;
  revision: number;
}

const publicClientIds: Record<TrackerId, string | undefined> = {
  trakt: import.meta.env.VITE_TRAKT_CLIENT_ID,
  anilist: import.meta.env.VITE_ANILIST_CLIENT_ID,
  myanimelist: import.meta.env.VITE_MAL_CLIENT_ID,
};

const accountListeners = new Set<() => void>();
const disconnectHooks = new Set<(tracker: TrackerId) => void>();

export function subscribeTrackerAccounts(listener: () => void): () => void {
  accountListeners.add(listener);
  return () => { accountListeners.delete(listener); };
}

export function registerTrackerDisconnectHook(listener: (tracker: TrackerId) => void): () => void {
  disconnectHooks.add(listener);
  return () => { disconnectHooks.delete(listener); };
}

function notifyTrackerAccounts() {
  for (const listener of accountListeners) {
    try { listener(); } catch { /* Ignore subscriber errors. */ }
  }
}

export function supportsTrackerAccounts(): boolean {
  return isTauriRuntime() && !import.meta.env.VITE_TV_HOST &&
    !/android|iphone|ipad/i.test(navigator.userAgent);
}

async function vault<T>(command: string, tracker: TrackerId, slot: Slot, value?: string): Promise<T> {
  if (!supportsTrackerAccounts()) throw new Error("Tracker accounts require the installed desktop app.");
  try {
    return await invoke<T>(command, { tracker, slot, ...(value === undefined ? {} : { value }) });
  } catch (error) {
    throw new Error(typeof error === "string" ? error : "Unable to access the system credential store.");
  }
}

async function readVault<T>(tracker: TrackerId, slot: Slot): Promise<T | undefined> {
  const stored = await vault<string | null>("read_tracker_credential", tracker, slot);
  if (!stored) return;
  try {
    return JSON.parse(stored) as T;
  } catch {
    // A saved credential from an incompatible format can be replaced by signing in again.
  }
}

const writeVault = (tracker: TrackerId, slot: Slot, value: TrackerClient | Session) =>
  vault<void>("write_tracker_credential", tracker, slot, JSON.stringify(value));

const deleteVault = (tracker: TrackerId, slot: Slot) =>
  vault<void>("delete_tracker_credential", tracker, slot);

async function readClient(tracker: TrackerId): Promise<TrackerClient | undefined> {
  const custom = await readVault<TrackerClient>(tracker, "client");
  return typeof custom?.id === "string" && custom.id ? custom : undefined;
}

function buildClient(tracker: TrackerId): TrackerClient | undefined {
  const id = publicClientIds[tracker]?.trim();
  return id ? { id } : undefined;
}

export async function getTrackerPublicClientId(tracker: TrackerId): Promise<string | undefined> {
  if (supportsTrackerAccounts()) {
    const custom = await readClient(tracker);
    if (custom?.id) return custom.id;
  }
  return buildClient(tracker)?.id;
}

async function readSession(tracker: TrackerId): Promise<Session | undefined> {
  const saved = await readVault<Session>(tracker, "session");
  if (
    typeof saved?.name === "string" && saved.name &&
    typeof saved.clientId === "string" && saved.clientId &&
    typeof saved.accessToken === "string" && saved.accessToken &&
    Number.isFinite(saved.expiresAt)
  ) return saved;
}

interface AccountOperations {
  revision: number;
  accountSignal: AbortController;
  pendingWrite: Promise<void>;
  refresh?: { revision: number; result: Promise<Session> };
}

const newOperations = (): AccountOperations => ({
  revision: 0, accountSignal: new AbortController(), pendingWrite: Promise.resolve(),
});
const operations: Record<TrackerId, AccountOperations> = {
  trakt: newOperations(),
  anilist: newOperations(),
  myanimelist: newOperations(),
};

function mutate<T>(tracker: TrackerId, action: () => Promise<T>): Promise<T> {
  const state = operations[tracker];
  const result = state.pendingWrite.then(action);
  state.pendingWrite = result.then(() => {}, () => {});
  return result;
}

function requireRevision(tracker: TrackerId, revision: number) {
  if (operations[tracker].revision !== revision) throw new Error("The tracker account changed. Try again.");
}

function changeRevision(tracker: TrackerId): number {
  const state = operations[tracker];
  state.accountSignal.abort(new Error("The tracker account changed. Reopen tracking."));
  state.accountSignal = new AbortController();
  return ++state.revision;
}

export async function getTrackerConnection(service: TrackerId): Promise<TrackerConnection | undefined> {
  const revision = operations[service].revision;
  await operations[service].pendingWrite;
  const session = await readSession(service);
  requireRevision(service, revision);
  return session ? { service, name: session.name, revision } : undefined;
}

export async function getTrackerAccount(tracker: TrackerId): Promise<TrackerAccount> {
  await operations[tracker].pendingWrite;
  const [session, custom] = await Promise.all([readSession(tracker), readClient(tracker)]);
  return {
    name: session?.name,
    configured: Boolean(custom || buildClient(tracker)),
    hasCustomClient: Boolean(custom),
    needsReconnect: Boolean(session && session.expiresAt <= Date.now() &&
      (tracker === "anilist" || !session.refreshToken)),
  };
}

export async function saveTrackerClient(tracker: TrackerId, value: string, secretValue?: string) {
  const id = value.trim();
  const secret = tracker === "trakt" ? secretValue?.trim() : undefined;
  const validId = tracker === "anilist" ? /^\d{1,64}$/.test(id) : /^[a-z0-9_-]{1,256}$/i.test(id);
  if (!validId) throw new Error("Enter a valid client ID.");
  if (secret && !/^[a-z0-9_-]{1,256}$/i.test(secret)) throw new Error("Enter a valid Trakt client secret.");
  await mutate(tracker, async () => {
    if (await readSession(tracker)) throw new Error("Disconnect the account before changing its client credentials.");
    changeRevision(tracker);
    await writeVault(tracker, "client", { id, secret });
  });
  notifyTrackerAccounts();
}

export async function clearTrackerClient(tracker: TrackerId) {
  await mutate(tracker, async () => {
    if (await readSession(tracker)) throw new Error("Disconnect the account before changing its client credentials.");
    changeRevision(tracker);
    await deleteVault(tracker, "client");
  });
  notifyTrackerAccounts();
}

export async function signInTracker(
  tracker: TrackerId,
  showCode: (device: TrackerDeviceCode) => void,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const revision = changeRevision(tracker);
  await operations[tracker].pendingWrite;
  const client = await readClient(tracker) ?? buildClient(tracker);
  requireRevision(tracker, revision);
  signal.throwIfAborted();
  if (!client) throw new Error("Enter a client ID first.");
  const tokens = await connectTracker(tracker, client, showCode, signal);
  requireRevision(tracker, revision);
  signal.throwIfAborted();
  const name = await trackerProfile(tracker, client, tokens.accessToken, signal);
  await mutate(tracker, async () => {
    const previous = await readSession(tracker);
    signal.throwIfAborted();
    requireRevision(tracker, revision);
    await writeVault(tracker, "session", { ...tokens, name, clientId: client.id });
    // Cancel can arrive while the OS store is writing. Restore the prior
    // session before another mutation can begin.
    if (signal.aborted) {
      if (previous) await writeVault(tracker, "session", previous);
      else await deleteVault(tracker, "session");
      signal.throwIfAborted();
    }
  });
  notifyTrackerAccounts();
}

async function clientForSession(tracker: TrackerId, session: Session): Promise<TrackerClient> {
  const custom = await readClient(tracker);
  // Keep using the client that authorized the session even if a later build
  // ships a different public client ID.
  return custom?.id === session.clientId ? custom : { id: session.clientId };
}

async function sessionForRequest(tracker: TrackerId, rejectedToken?: string): Promise<Session> {
  const state = operations[tracker];
  const revision = state.revision;
  await state.pendingWrite;
  const session = await readSession(tracker);
  requireRevision(tracker, revision);
  if (!session) throw new TrackerReconnectError();
  const earlyRefreshMs = session.refreshToken && tracker !== "anilist" ? 60_000 : 0;
  if (session.expiresAt > Date.now() + earlyRefreshMs && rejectedToken !== session.accessToken) return session;
  if (!state.refresh || state.refresh.revision !== revision) {
    const signal = state.accountSignal.signal;
    const result = (async () => {
      const client = await clientForSession(tracker, session);
      requireRevision(tracker, revision);
      const tokens = await refreshTracker(tracker, client, session.refreshToken, signal);
      const updated = { ...session, ...tokens };
      await mutate(tracker, async () => {
        requireRevision(tracker, revision);
        await writeVault(tracker, "session", updated);
      });
      requireRevision(tracker, revision);
      return updated;
    })().finally(() => {
      if (state.refresh?.result === result) state.refresh = undefined;
    });
    state.refresh = { revision, result };
  }
  return state.refresh.result;
}

export async function withTrackerConnection<T>(
  connection: TrackerConnection,
  send: (access: { token: string; clientId: string; signal: AbortSignal }) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const { service, revision, name } = connection;
  requireRevision(service, revision);
  const accountSignal = operations[service].accountSignal.signal;
  const controller = new AbortController();
  const cancel = () => controller.abort(accountSignal.aborted ? accountSignal.reason : signal?.reason);
  if (signal?.aborted || accountSignal.aborted) cancel();
  signal?.addEventListener("abort", cancel, { once: true });
  accountSignal.addEventListener("abort", cancel, { once: true });
  try {
    let lastToken: string | undefined;
    const attempt = async (rejectedToken?: string) => {
      controller.signal.throwIfAborted();
      const session = await sessionForRequest(service, rejectedToken);
      controller.signal.throwIfAborted();
      requireRevision(service, revision);
      if (session.name !== name) throw new Error("The tracker account changed. Reopen tracking.");
      lastToken = session.accessToken;
      const value = await send({ token: session.accessToken, clientId: session.clientId, signal: controller.signal });
      controller.signal.throwIfAborted();
      return value;
    };
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof TrackerHttpError) || error.status !== 401) throw error;
      controller.signal.throwIfAborted();
      // Retry only account authorization failures. Replaying an unacknowledged
      // write after a transport failure could duplicate activity.
    }
    if (!lastToken) throw new TrackerReconnectError();
    try {
      return await attempt(lastToken);
    } catch (error) {
      if (error instanceof TrackerHttpError && error.status === 401) throw new TrackerReconnectError();
      throw error;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    accountSignal.removeEventListener("abort", cancel);
  }
}

export async function verifyTrackerAccount(tracker: TrackerId): Promise<void> {
  const revision = operations[tracker].revision;
  const session = await sessionForRequest(tracker);
  const client = await clientForSession(tracker, session);
  requireRevision(tracker, revision);
  try {
    await trackerProfile(tracker, client, session.accessToken);
  } catch (error) {
    if (!(error instanceof TrackerReconnectError)) throw error;
    requireRevision(tracker, revision);
    const fresh = await sessionForRequest(tracker, session.accessToken);
    requireRevision(tracker, revision);
    await trackerProfile(tracker, client, fresh.accessToken);
  }
  requireRevision(tracker, revision);
}

export async function disconnectTracker(tracker: TrackerId): Promise<{ revoked: boolean }> {
  changeRevision(tracker);
  const session = await mutate(tracker, async () => {
    const previous = await readSession(tracker);
    await deleteVault(tracker, "session");
    return previous;
  });
  for (const hook of disconnectHooks) {
    try { hook(tracker); } catch { /* Ignore cleanup hook errors. */ }
  }
  notifyTrackerAccounts();
  if (tracker === "trakt" && session) {
    try {
      const client = await clientForSession(tracker, session);
      await revokeTrakt(client, session.accessToken);
    } catch {
      return { revoked: false };
    }
  }
  return { revoked: true };
}

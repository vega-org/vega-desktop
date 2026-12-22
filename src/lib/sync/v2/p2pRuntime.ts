import {
  dispatchP2pRequest,
  getDesktopP2pRoomDescriptor,
  setDesktopInternetP2pEnabled,
} from './lanHost';
import { readDesktopLanSyncSettings, resolveDesktopInternetSettings } from './lanSettings';
import {
  decodeP2pFrame,
  encodeP2pFrame,
  filterDirectOnlyIceServers,
  P2P_CONTROL_CHANNEL_LABEL,
  P2P_HIGH_WATERMARK_BYTES,
  P2pFrameReassembler,
  splitPayloadIntoFrames,
  validateSignalingUrl,
  type IceServerEntry,
} from './p2pCrypto';
import { createDesktopSyncRepository } from './repository';

export interface DesktopP2pSessionHandle {
  peerDeviceId: string;
  roomId: string;
  close(): void;
}

interface P2pRpcWireRequest {
  id: string;
  method: 'GET' | 'POST';
  path: string;
  headers?: Record<string, string>;
  bodyBase64?: string;
}

const activeHosts = new Map<string, DesktopP2pSessionHandle>();

async function waitForChannelDrain(channel: RTCDataChannel, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (channel.bufferedAmount > P2P_HIGH_WATERMARK_BYTES) {
    if (channel.readyState !== 'open') {
      throw new Error('Data channel closed');
    }
    if (Date.now() > deadline) {
      throw new Error('Data channel backpressure timeout');
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (channel.readyState !== 'open') {
    throw new Error('Data channel closed');
  }
}

async function sendChunkedResponse(
  channel: RTCDataChannel,
  kind: 'rpc' | 'file',
  seq: number,
  responsePayload: Record<string, unknown>,
): Promise<void> {
  const frames = splitPayloadIntoFrames(
    `${kind}-res-${seq}-${Date.now()}`,
    kind,
    seq,
    JSON.stringify(responsePayload),
  );
  for (const frame of frames) {
    await waitForChannelDrain(channel);
    channel.send(encodeP2pFrame(frame));
  }
}

async function fetchDesktopTurnCredentials(
  signalingUrl: string,
  roomId: string,
  signalToken: string,
): Promise<IceServerEntry[]> {
  try {
    const httpBase = validateSignalingUrl(signalingUrl)
      .replace(/^wss:/i, 'https:')
      .replace(/^ws:/i, 'http:');
    const resp = await fetch(`${httpBase}/v2/rooms/${roomId}/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ signalToken }),
    });
    if (!resp.ok) return [];
    const data = (await resp.json()) as { iceServers?: IceServerEntry[] };
    return Array.isArray(data.iceServers) ? data.iceServers : [];
  } catch {
    return [];
  }
}

function bindDesktopDataChannel(
  dc: RTCDataChannel,
  channel: 'control',
): void {
  if (dc.label !== P2P_CONTROL_CHANNEL_LABEL) {
    try { dc.close(); } catch {}
    return;
  }
  const reassembler = new P2pFrameReassembler();
  const kind: 'rpc' = 'rpc';
  dc.onmessage = event => {
    const frame = decodeP2pFrame(String(event.data ?? ''));
    if (!frame) return;
    const full = reassembler.push(frame);
    if (!full) return;
    void (async () => {
      const liveSettings = readDesktopLanSyncSettings();
      const liveInternet = resolveDesktopInternetSettings(liveSettings.internet);
      if (!liveInternet.enabled || liveSettings.syncWriterMode !== 'builtin_lan') {
        try { dc.close(); } catch {}
        return;
      }
      let req: P2pRpcWireRequest;
      try {
        req = JSON.parse(full.payload) as P2pRpcWireRequest;
      } catch {
        return;
      }
      if (!req?.id || (req.method !== 'GET' && req.method !== 'POST') || typeof req.path !== 'string') {
        return;
      }
      if (req.path.startsWith('/vega-sync/v2/files/')) {
        await sendChunkedResponse(dc, kind, full.seq, {
          id: req.id,
          status: 403,
          headers: { 'content-type': 'application/json' },
          bodyBase64: btoa(JSON.stringify({ code: 'wifi_only_transfers', error: 'File transfers run over local Wi-Fi only' })),
        }).catch(() => undefined);
        return;
      }
      try {
        const res = await dispatchP2pRequest({
          channel,
          method: req.method,
          path: req.path,
          headers: req.headers,
          bodyBase64: req.bodyBase64,
        });
        await sendChunkedResponse(dc, kind, full.seq, {
          id: req.id,
          status: res.status,
          headers: res.headers,
          bodyBase64: res.bodyBase64,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'P2P dispatch error';
        await sendChunkedResponse(dc, kind, full.seq, {
          id: req.id,
          status: 502,
          headers: { 'content-type': 'application/json' },
          bodyBase64: btoa(JSON.stringify({ code: 'p2p_dispatch_error', error: message })),
        }).catch(() => undefined);
      }
    })();
  };
  dc.onclose = () => {
    reassembler.clear();
  };
}

export function listActiveDesktopP2pPeers(): string[] {
  return [...activeHosts.keys()];
}

const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function stopDesktopP2pHost(peerDeviceId?: string): void {
  if (peerDeviceId) {
    const timer = reconnectTimers.get(peerDeviceId);
    if (timer) {
      clearTimeout(timer);
      reconnectTimers.delete(peerDeviceId);
    }
    const existing = activeHosts.get(peerDeviceId);
    if (existing) {
      activeHosts.delete(peerDeviceId);
      existing.close();
    }
    if (activeHosts.size === 0) {
      void setDesktopInternetP2pEnabled(false).catch(() => undefined);
    }
    return;
  }
  void setDesktopInternetP2pEnabled(false).catch(() => undefined);
  for (const timer of reconnectTimers.values()) {
    clearTimeout(timer);
  }
  reconnectTimers.clear();
  for (const handle of activeHosts.values()) {
    handle.close();
  }
  activeHosts.clear();
}

export async function startDesktopP2pHost(
  peerDeviceId: string,
  options?: { turnIceServers?: IceServerEntry[]; reconnectAttempt?: number },
): Promise<DesktopP2pSessionHandle> {
  const settings = readDesktopLanSyncSettings();
  const internet = resolveDesktopInternetSettings(settings.internet);
  if (!internet.enabled || settings.syncWriterMode !== 'builtin_lan') {
    throw new Error('Internet P2P sync is disabled on desktop');
  }
  const baseUrl = validateSignalingUrl(internet.signalingUrl);
  // Pair key stays exclusively inside Rust OS keyring; WebView receives only derived room identifiers.
  const desc = await getDesktopP2pRoomDescriptor(peerDeviceId);
  stopDesktopP2pHost(peerDeviceId);
  await setDesktopInternetP2pEnabled(true).catch(() => undefined);

  const wsUrl = `${baseUrl}/v2/rooms/${desc.roomId}/ws`;
  const ws = new WebSocket(wsUrl);
  const stunOnly = filterDirectOnlyIceServers(internet.stunUrls.map(urls => ({ urls })));
  const turnServers =
    options?.turnIceServers !== undefined
      ? options.turnIceServers
      : internet.relayPolicy === 'library_only'
        ? await fetchDesktopTurnCredentials(internet.signalingUrl, desc.roomId, desc.signalToken)
        : [];
  const controlIce =
    internet.relayPolicy === 'library_only' && turnServers.length > 0
      ? [...stunOnly, ...turnServers]
      : stunOnly;

  let controlPc: RTCPeerConnection | null = null;
  const pendingControlIce: RTCIceCandidateInit[] = [];
  let closed = false;
  const attempt = options?.reconnectAttempt ?? 0;

  const makeNonce = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(12)))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');

  const sendSignal = (payload: Record<string, unknown>) => {
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        ...payload,
        deviceId: desc.desktopDeviceId,
        tsMs: Date.now(),
        nonce: makeNonce(),
      }),
    );
  };

  const closePeerConnections = () => {
    try { controlPc?.close(); } catch {}
    controlPc = null;
    pendingControlIce.length = 0;
  };

  const ensurePeerConnections = () => {
    if (controlPc) return;
    // Internet P2P carries library metadata only; file transfers remain on local Wi-Fi/LAN.
    controlPc = new RTCPeerConnection({ iceServers: controlIce });
    controlPc.ondatachannel = ev => bindDesktopDataChannel(ev.channel, 'control');
    controlPc.onicecandidate = ev => {
      if (ev.candidate?.candidate) {
        sendSignal({
          type: 'ice',
          channel: 'control',
          targetDeviceId: peerDeviceId,
          candidate: ev.candidate.toJSON(),
        });
      }
    };
  };

  const handle: DesktopP2pSessionHandle = {
    peerDeviceId,
    roomId: desc.roomId,
    close() {
      if (closed) return;
      closed = true;
      const timer = reconnectTimers.get(peerDeviceId);
      if (timer) {
        clearTimeout(timer);
        reconnectTimers.delete(peerDeviceId);
      }
      closePeerConnections();
      try { ws.close(); } catch {}
      if (activeHosts.get(peerDeviceId) === handle) {
        activeHosts.delete(peerDeviceId);
      }
      if (activeHosts.size === 0) {
        void setDesktopInternetP2pEnabled(false).catch(() => undefined);
      }
    },
  };

  ws.onopen = () => {
    sendSignal({ type: 'join', signalToken: desc.signalToken });
  };
  ws.onmessage = async event => {
    if (closed) return;
    let msg: any;
    try {
      msg = JSON.parse(String(event.data ?? ''));
    } catch {
      return;
    }
    if (msg.type === 'peer_left') {
      closePeerConnections();
      return;
    }
    if (msg.type === 'offer' && msg.sdp && msg.channel === 'control') {
      ensurePeerConnections();
      const pc = controlPc!;
      await pc.setRemoteDescription(msg.sdp);
      while (pendingControlIce.length > 0) {
        await pc.addIceCandidate(pendingControlIce.shift()!).catch(() => undefined);
      }
      const answer = await pc.createAnswer();
      const safeAnswer = { type: answer.type, sdp: answer.sdp };
      await pc.setLocalDescription(safeAnswer);
      sendSignal({
        type: 'answer',
        channel: 'control',
        targetDeviceId: peerDeviceId,
        sdp: safeAnswer,
      });
    } else if (msg.type === 'ice' && msg.candidate && msg.channel === 'control') {
      if (controlPc?.remoteDescription) {
        await controlPc.addIceCandidate(msg.candidate).catch(() => undefined);
      } else if (pendingControlIce.length < 64) {
        pendingControlIce.push(msg.candidate);
      }
    }
  };
  ws.onclose = () => {
    if (!closed) {
      handle.close();
      const live = resolveDesktopInternetSettings(readDesktopLanSyncSettings().internet);
      if (live.enabled && live.signalingUrl && readDesktopLanSyncSettings().syncWriterMode === 'builtin_lan') {
        const delayMs = Math.min(30_000, 1000 * Math.pow(2, Math.min(attempt, 5)));
        const timer = setTimeout(() => {
          reconnectTimers.delete(peerDeviceId);
          void startDesktopP2pHost(peerDeviceId, { reconnectAttempt: attempt + 1 }).catch(() => undefined);
        }, delayMs);
        reconnectTimers.set(peerDeviceId, timer);
      }
    }
  };

  activeHosts.set(peerDeviceId, handle);
  return handle;
}

export async function syncDesktopP2pHosts(): Promise<string[]> {
  const settings = readDesktopLanSyncSettings();
  const internet = resolveDesktopInternetSettings(settings.internet);
  if (!internet.enabled || !internet.signalingUrl || settings.syncWriterMode !== 'builtin_lan') {
    stopDesktopP2pHost();
    return [];
  }
  const repo = createDesktopSyncRepository();
  const devices = await repo.listDevices();
  const trustedIds = new Set(
    devices.filter(d => d.pairingState === 'trusted').map(d => d.deviceId),
  );
  for (const activeId of listActiveDesktopP2pPeers()) {
    if (!trustedIds.has(activeId)) {
      stopDesktopP2pHost(activeId);
    }
  }
  for (const id of trustedIds) {
    if (!activeHosts.has(id)) {
      await startDesktopP2pHost(id).catch(err => {
        console.warn('[VegaSyncV2] Failed starting P2P host for peer:', err);
      });
    }
  }
  return listActiveDesktopP2pPeers();
}

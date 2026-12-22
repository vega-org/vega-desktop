import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from '../../../platform/host';
import { getEnabledDesktopCategories, readDesktopLanSyncSettings } from './lanSettings';
import type { DeviceRecord } from './types';

export interface PairingInviteView {
  inviteId: string;
  inviteSecret: string;
  desktopDeviceId: string;
  desktopName: string;
  desktopFingerprint: string;
  tlsFingerprint: string;
  endpoints: string[];
  expiresAtMs: number;
  qrUri: string;
}

export interface PendingPairingView {
  requestId: string;
  inviteId: string;
  phoneDeviceId: string;
  phoneName: string;
  confirmationCode: string;
  requestedCategories: string[];
  expiresAtMs: number;
}

export interface LanSyncStatus {
  running: boolean;
  deviceId: string;
  displayName: string;
  localAddr: string | null;
  tlsFingerprint: string | null;
  endpoints: string[];
  pendingPairings: PendingPairingView[];
}

function assertDesktopRuntime(): void {
  if (!isTauriRuntime()) {
    throw new Error('LAN sync host requires Vega Desktop');
  }
}

export async function startLanSyncHost(options?: {
  displayName?: string;
  port?: number;
  downloadRoot?: string;
}): Promise<LanSyncStatus> {
  assertDesktopRuntime();
  return invoke('sync_v2_lan_start', {
    displayName: options?.displayName,
    port: options?.port,
    enabledCategories: getEnabledDesktopCategories(readDesktopLanSyncSettings()),
    downloadRoot: options?.downloadRoot,
  });
}

export async function setLanSyncCategories(categories: string[]): Promise<void> {
  assertDesktopRuntime();
  return invoke('sync_v2_lan_set_categories', { categories });
}

export async function setLanSyncDownloadRoot(downloadRoot: string): Promise<void> {
  assertDesktopRuntime();
  return invoke('sync_v2_lan_set_download_root', { downloadRoot });
}

export async function stopLanSyncHost(): Promise<LanSyncStatus> {
  assertDesktopRuntime();
  return invoke('sync_v2_lan_stop');
}

export async function getLanSyncHostStatus(): Promise<LanSyncStatus> {
  assertDesktopRuntime();
  return invoke('sync_v2_lan_status');
}

export async function createLanPairingInvite(): Promise<PairingInviteView> {
  assertDesktopRuntime();
  return invoke('sync_v2_lan_create_pairing_invite');
}

export async function listPendingLanPairings(): Promise<PendingPairingView[]> {
  assertDesktopRuntime();
  return invoke('sync_v2_lan_list_pending_pairings');
}

export async function approveLanPairing(
  requestId: string,
  allowedCategories?: string[],
): Promise<DeviceRecord> {
  assertDesktopRuntime();
  return invoke('sync_v2_lan_approve_pairing', {
    requestId,
    allowedCategories,
  });
}

export async function rejectLanPairing(requestId: string): Promise<void> {
  assertDesktopRuntime();
  return invoke('sync_v2_lan_reject_pairing', { requestId });
}

export async function unpairLanDevice(deviceId: string): Promise<void> {
  assertDesktopRuntime();
  return invoke('sync_v2_lan_unpair_device', { deviceId });
}

export async function updateLanDeviceCategories(
  deviceId: string,
  allowedCategories: string[],
): Promise<DeviceRecord> {
  assertDesktopRuntime();
  return invoke('sync_v2_lan_update_device_categories', {
    deviceId,
    allowedCategories,
  });
}

export interface P2pRoomDescriptor {
  desktopDeviceId: string;
  peerDeviceId: string;
  roomId: string;
  signalToken: string;
}

export async function getDesktopP2pRoomDescriptor(deviceId: string): Promise<P2pRoomDescriptor> {
  assertDesktopRuntime();
  return invoke('sync_v2_lan_get_p2p_room_descriptor', { deviceId });
}

export interface P2pDispatchResponse {
  status: number;
  headers: Record<string, string>;
  bodyBase64: string;
}

export async function setDesktopInternetP2pEnabled(enabled: boolean): Promise<void> {
  assertDesktopRuntime();
  return invoke('sync_v2_lan_set_internet_enabled', { enabled });
}

export async function dispatchP2pRequest(params: {
  channel: 'control' | 'files';
  method: 'GET' | 'POST';
  path: string;
  headers?: Record<string, string>;
  bodyBase64?: string;
}): Promise<P2pDispatchResponse> {
  assertDesktopRuntime();
  return invoke('sync_v2_lan_dispatch_p2p', {
    channel: params.channel,
    method: params.method,
    path: params.path,
    headers: params.headers,
    bodyBase64: params.bodyBase64,
  });
}

export async function cancelLanTransfer(transferId: string): Promise<void> {
  assertDesktopRuntime();
  return invoke('sync_v2_lan_cancel_transfer', { transferId });
}

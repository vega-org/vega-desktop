import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { LuTrash2, LuX } from 'react-icons/lu';
import {
  listDevices,
  listSessions,
  revokeDevice,
  revokeOtherSessions,
  revokeSession,
} from '../../lib/account/apiClient';
import { useAccountSyncStore } from '../../lib/account/syncStateStore';
import type { DeviceInfo, SessionInfo } from '../../lib/account/types';

interface DevicesSessionsDialogProps {
  open: boolean;
  initialTab?: 'devices' | 'diagnostics';
  onOpenChange: (open: boolean) => void;
}

export const DevicesSessionsDialog: React.FC<DevicesSessionsDialogProps> = ({
  open,
  initialTab = 'devices',
  onOpenChange,
}) => {
  const [tab, setTab] = React.useState<'devices' | 'diagnostics'>(initialTab);
  const [devices, setDevices] = React.useState<DeviceInfo[]>([]);
  const [sessions, setSessions] = React.useState<SessionInfo[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const diagnostics = useAccountSyncStore((s) => s.diagnostics);
  const clearDiagnostics = useAccountSyncStore((s) => s.clearDiagnostics);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [devs, sess] = await Promise.all([listDevices(), listSessions()]);
      setDevices(devs);
      setSessions(sess);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load devices');
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (open) {
      setTab(initialTab);
      void load();
    }
  }, [open, initialTab, load]);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="vega-acct-dialog-overlay" />
        <Dialog.Content className="vega-acct-dialog-content wide">
          <div className="vega-acct-dialog-header">
            <Dialog.Title className="vega-acct-dialog-title">
              Devices &amp; Diagnostics
            </Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="vega-acct-icon-btn" aria-label="Close">
                <LuX size={18} />
              </button>
            </Dialog.Close>
          </div>

          <div className="vega-acct-tabs" role="tablist">
            <button
              type="button"
              className={`vega-acct-tab ${tab === 'devices' ? 'active' : ''}`}
              onClick={() => setTab('devices')}
            >
              Devices &amp; sessions
            </button>
            <button
              type="button"
              className={`vega-acct-tab ${tab === 'diagnostics' ? 'active' : ''}`}
              onClick={() => setTab('diagnostics')}
            >
              Sync logs ({diagnostics.length})
            </button>
          </div>

          {error && <div className="vega-acct-error">{error}</div>}

          {tab === 'devices' ? (
            <div className="vega-acct-list">
              {loading && <p className="vega-acct-muted">Loading devices…</p>}
              {!loading && devices.length === 0 && (
                <p className="vega-acct-muted">No registered devices found.</p>
              )}
              {devices.map((device) => (
                <div key={device.id} className="vega-acct-toggle-row">
                  <div>
                    <div className="vega-acct-row-title">
                      {device.name} {device.current ? '(This device)' : ''}
                    </div>
                    <div className="vega-acct-row-sub">
                      {device.platform}
                      {device.lastSeenAt
                        ? ` · Last seen ${new Date(device.lastSeenAt).toLocaleString()}`
                        : ''}
                    </div>
                  </div>
                  {!device.current && (
                    <button
                      type="button"
                      className="vega-acct-btn danger small"
                      onClick={async () => {
                        await revokeDevice(device.id);
                        await load();
                      }}
                    >
                      <LuTrash2 size={14} />
                      <span>Revoke</span>
                    </button>
                  )}
                </div>
              ))}

              {sessions.length > 1 && (
                <div style={{ marginTop: 12, display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="vega-acct-btn danger"
                    onClick={async () => {
                      await revokeOtherSessions();
                      await load();
                    }}
                  >
                    Sign out all other devices
                  </button>
                </div>
              )}

              {sessions
                .filter((s) => !s.current && !s.revokedAt)
                .map((sess) => (
                  <div key={sess.id} className="vega-acct-toggle-row">
                    <div>
                      <div className="vega-acct-row-title">
                        {sess.deviceName || 'Active session'}
                      </div>
                      <div className="vega-acct-row-sub">
                        Expires {new Date(sess.expiresAt).toLocaleDateString()}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="vega-acct-btn secondary small"
                      onClick={async () => {
                        await revokeSession(sess.id);
                        await load();
                      }}
                    >
                      Revoke
                    </button>
                  </div>
                ))}
            </div>
          ) : (
            <div className="vega-acct-list">
              {diagnostics.length === 0 ? (
                <p className="vega-acct-muted">No sync events recorded yet.</p>
              ) : (
                [...diagnostics].reverse().map((entry) => (
                  <div key={entry.id} className="vega-acct-diag-row">
                    <span className={`vega-acct-diag-badge ${entry.level}`}>{entry.level}</span>
                    <div style={{ flex: 1 }}>
                      <div className="vega-acct-row-title">{entry.message}</div>
                      <div className="vega-acct-row-sub">
                        {entry.code} · {new Date(entry.atMs).toLocaleTimeString()}
                      </div>
                    </div>
                  </div>
                ))
              )}
              {diagnostics.length > 0 && (
                <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
                  <button
                    type="button"
                    className="vega-acct-btn secondary small"
                    onClick={clearDiagnostics}
                  >
                    Clear logs
                  </button>
                </div>
              )}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

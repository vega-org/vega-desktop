import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import qrcode from 'qrcode-generator';
import { LuExternalLink, LuX } from 'react-icons/lu';
import {
  approveQrUserCode,
  pollQrDeviceSignInOnce,
  startQrDeviceSignIn,
  type QrDeviceLoginHandle,
} from '../../lib/account/authFlow';
import { accountSyncEngine } from '../../lib/account/syncEngine';
import { openExternalUrl } from '../../platform/externalLinks';

interface QrLoginDialogProps {
  open: boolean;
  mode: 'login' | 'approve';
  serverUrl?: string;
  onOpenChange: (open: boolean) => void;
  onSignedIn?: (result: { needsOnboarding: boolean }) => void;
  onApproved?: () => void;
}

function QrSvg({ value }: { value: string }) {
  const { path, size } = React.useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(value);
    qr.make();
    const count = qr.getModuleCount();
    let d = '';
    for (let r = 0; r < count; r += 1) {
      for (let c = 0; c < count; c += 1) {
        if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
      }
    }
    return { path: d, size: count + 8 };
  }, [value]);

  return (
    <svg
      className="vega-acct-qr-svg"
      viewBox={`-4 -4 ${size} ${size}`}
      role="img"
      aria-label="Vega device activation QR code"
    >
      <rect x={-4} y={-4} width={size} height={size} fill="#ffffff" rx={2} />
      <path d={path} fill="#000000" />
    </svg>
  );
}

export const QrLoginDialog: React.FC<QrLoginDialogProps> = ({
  open,
  mode,
  serverUrl,
  onOpenChange,
  onSignedIn,
  onApproved,
}) => {
  const [handle, setHandle] = React.useState<QrDeviceLoginHandle | null>(null);
  const [statusText, setStatusText] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);
  const [approveCode, setApproveCode] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);

  React.useEffect(() => {
    if (!open || mode !== 'login') {
      setHandle(null);
      return;
    }

    let cancelled = false;
    const abort = new AbortController();
    let timer: number | null = null;

    setError(null);
    setStatusText('Generating sign-in code…');

    void (async () => {
      try {
        const started = await startQrDeviceSignIn({ serverUrl });
        if (cancelled) return;
        setHandle(started);
        setStatusText('Waiting for approval…');

        const intervalMs = Math.max(2000, (started.grant.interval || 5) * 1000);
        const poll = async () => {
          if (cancelled) return;
          try {
            const res = await pollQrDeviceSignInOnce(started, abort.signal);
            if (cancelled) return;
            if (res.status === 'approved') {
              const status = await accountSyncEngine.onSignedIn(res.scopeKey);
              onOpenChange(false);
              onSignedIn?.(status);
              return;
            }
            if (res.status === 'denied') {
              setError('Sign-in request was denied on the other device.');
              return;
            }
            if (res.status === 'expired') {
              setError('Code expired. Close and open again for a new code.');
              return;
            }
            timer = window.setTimeout(poll, intervalMs);
          } catch (err) {
            if (!cancelled) {
              setError(err instanceof Error ? err.message : 'Polling failed');
            }
          }
        };

        timer = window.setTimeout(poll, intervalMs);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Unable to start QR sign-in');
        }
      }
    })();

    return () => {
      cancelled = true;
      abort.abort();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [open, mode, serverUrl, onOpenChange, onSignedIn]);

  const handleApprove = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      await approveQrUserCode(approveCode);
      setApproveCode('');
      onOpenChange(false);
      onApproved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not approve device');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="vega-acct-dialog-overlay" />
        <Dialog.Content className="vega-acct-dialog-content">
          <div className="vega-acct-dialog-header">
            <Dialog.Title className="vega-acct-dialog-title">
              {mode === 'login' ? 'Sign in with QR code' : 'Approve another device'}
            </Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="vega-acct-icon-btn" aria-label="Close">
                <LuX size={18} />
              </button>
            </Dialog.Close>
          </div>

          {error && <div className="vega-acct-error">{error}</div>}

          {mode === 'login' ? (
            <div className="vega-acct-qr-box">
              {handle ? (
                <>
                  <QrSvg
                    value={`${handle.grant.verificationUri}?code=${encodeURIComponent(
                      handle.grant.userCode,
                    )}`}
                  />
                  <div className="vega-acct-qr-code">{handle.grant.userCode}</div>
                  <p className="vega-acct-muted">
                    Scan the QR code or enter this code on a signed-in device.
                  </p>
                  <button
                    type="button"
                    className="vega-acct-btn secondary"
                    onClick={() =>
                      void openExternalUrl(
                        `${handle.grant.verificationUri}?code=${encodeURIComponent(
                          handle.grant.userCode,
                        )}`,
                      )
                    }
                  >
                    <LuExternalLink size={15} />
                    <span>Open activation page</span>
                  </button>
                  <span className="vega-acct-status-note">{statusText}</span>
                </>
              ) : (
                <p className="vega-acct-muted">{statusText || 'Loading…'}</p>
              )}
            </div>
          ) : (
            <form className="vega-acct-form" onSubmit={handleApprove}>
              <p className="vega-acct-muted">
                Enter the 8-character code displayed on your TV, phone, or other Vega device.
              </p>
              <label className="vega-acct-field">
                <span>Device code</span>
                <input
                  type="text"
                  value={approveCode}
                  onChange={(e) => setApproveCode(e.target.value.toUpperCase())}
                  placeholder="ABCD-1234"
                  autoFocus
                  required
                />
              </label>
              <div className="vega-acct-dialog-actions">
                <Dialog.Close asChild>
                  <button type="button" className="vega-acct-btn secondary" disabled={submitting}>
                    Cancel
                  </button>
                </Dialog.Close>
                <button type="submit" className="vega-acct-btn primary" disabled={submitting}>
                  {submitting ? 'Approving…' : 'Approve device'}
                </button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

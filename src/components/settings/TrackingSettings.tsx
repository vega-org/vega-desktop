import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import qrcode from "qrcode-generator";
import { useSearchParams } from "react-router-dom";
import { LuExternalLink, LuListChecks } from "react-icons/lu";
import { useDialogFocusBoundary } from "../../lib/hooks/useDialogFocusBoundary";
import { trackerRedirect } from "../../lib/tracking/browserAuthorization";
import {
  clearTrackerClient,
  disconnectTracker,
  getTrackerAccount,
  saveTrackerClient,
  signInTracker,
  verifyTrackerAccount,
  type TrackerAccount,
} from "../../lib/tracking/trackerAccounts";
import { drain, pendingCount, subscribePendingQueue } from "../../lib/tracking/queue";
import { TRACKER_SERVICES, TrackerReconnectError, type TrackerDeviceCode } from "../../lib/tracking/trackerAuth";
import { openExternalUrl } from "../../platform/externalLinks";
import { FocusableButton } from "../layout/FocusableButton";
import { DiscordPresenceSection } from "./DiscordPresenceSection";
import { TrackingPreferences } from "./TrackingPreferences";
import { TrackerLogo } from "../tracking/TrackerLogo";
import "./TrackingSettings.css";

type TrackerService = typeof TRACKER_SERVICES[number];
type DialogMode = "connect" | "client" | "disconnect";
const messageOf = (error: unknown) => error instanceof Error ? error.message : "The action failed. Try again.";

function ActivationQr({ url }: { url: string }) {
  const { path, size } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(url);
    qr.make();
    const count = qr.getModuleCount();
    let path = "";
    for (let row = 0; row < count; row++) {
      for (let column = 0; column < count; column++) {
        if (qr.isDark(row, column)) path += `M${column} ${row}h1v1h-1z`;
      }
    }
    return { path, size: count + 8 };
  }, [url]);
  return (
    <svg className="tracking-qr" viewBox={`-4 -4 ${size} ${size}`} role="img" aria-label="Trakt activation page QR code">
      <path d={path} fill="black" />
    </svg>
  );
}

function AccountDialog({
  service, account, mode, focus, onClose, onChanged,
}: {
  service: TrackerService;
  account: TrackerAccount;
  mode: DialogMode;
  focus: ReturnType<typeof useDialogFocusBoundary>;
  onClose: () => void;
  onChanged: (notice?: string, keepOpen?: boolean) => void;
}) {
  const id = service.id;
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [device, setDevice] = useState<TrackerDeviceCode>();
  const [connecting, setConnecting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const attempt = useRef<AbortController | null>(null);
  const savingRef = useRef(false);
  const needsClient = mode === "client" || (mode === "connect" && !account.configured);
  const focusKey = `TRACKER_${id}`;
  const { ref, DialogFocusProvider } = focus;

  useEffect(() => () => attempt.current?.abort(), []);

  const close = () => {
    if (savingRef.current) return;
    attempt.current?.abort();
    onClose();
  };

  const start = async () => {
    if (attempt.current) return;
    const controller = new AbortController();
    attempt.current = controller;
    setError("");
    setDevice(undefined);
    setCopied(false);
    setConnecting(true);
    try {
      await signInTracker(id, code => {
        if (!controller.signal.aborted) setDevice(code);
      }, controller.signal);
      if (!controller.signal.aborted) onChanged(`Connected to ${service.name}.`);
    } catch (error) {
      if (!controller.signal.aborted) setError(messageOf(error));
    } finally {
      if (attempt.current === controller) attempt.current = null;
      if (!controller.signal.aborted) {
        setConnecting(false);
        setDevice(undefined);
      }
    }
  };

  const saveClient = async (clear: boolean) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      if (clear) await clearTrackerClient(id);
      else await saveTrackerClient(id, clientId, clientSecret);
      setClientId("");
      setClientSecret("");
      onChanged(undefined, mode === "connect");
    } catch (error) {
      setError(messageOf(error));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const disconnect = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      const { revoked } = await disconnectTracker(id);
      onChanged(revoked
        ? `Disconnected from ${service.name}.`
        : "Trakt was disconnected on this device. You can revoke Vega’s access in Trakt settings.");
    } catch (error) {
      setError(messageOf(error));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const openPage = (url: string) => {
    setError("");
    void openExternalUrl(url).catch(() => setError("Unable to open the page in your browser."));
  };
  const copyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      setError("Copy the activation code by selecting it above.");
    }
  };
  const title = mode === "disconnect" ? `Disconnect ${service.name}?`
    : mode === "client" ? `${service.name} client settings`
    : `Connect ${service.name}`;
  const description = mode === "disconnect" ? "Remove this account from Vega on this device."
    : needsClient ? "Enter the client ID from your tracker’s developer settings."
    : id === "trakt" ? "Use the activation code to approve access on Trakt."
    : `Vega will open ${service.name} in your browser. After you approve access, return to Vega.`;

  return (
    <Dialog.Root open onOpenChange={open => { if (!open) close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="extensions-dialog-overlay" />
        <DialogFocusProvider>
          <Dialog.Content ref={ref as React.Ref<HTMLDivElement>} className="extensions-dialog-content tracking-dialog">
            <div className="extensions-dialog-header">
              <div>
                <Dialog.Title>{title}</Dialog.Title>
                <Dialog.Description>{description}</Dialog.Description>
              </div>
            </div>
            {needsClient && (
              <div className="tracking-client">
                {id !== "trakt" && <p>Register this redirect URI in your app settings <code>{trackerRedirect(id)}</code></p>}
                <label>
                  Client ID
                  <input value={clientId} onChange={event => setClientId(event.target.value)}
                    autoComplete="off" spellCheck={false} maxLength={256} disabled={saving} />
                </label>
                {id === "trakt" && (
                  <label>
                    Client secret (optional)
                    <input type="password" value={clientSecret} onChange={event => setClientSecret(event.target.value)}
                      autoComplete="off" maxLength={256} disabled={saving} />
                  </label>
                )}
                <div className="tracking-actions">
                  <FocusableButton className="theme-toggle-btn" disabled={saving} onClick={() => openPage(service.helpUrl)}>
                    Open developer settings <LuExternalLink size={15} />
                  </FocusableButton>
                  {account.hasCustomClient && (
                    <FocusableButton className="theme-toggle-btn" disabled={saving} onClick={() => void saveClient(true)}>
                      Clear custom client
                    </FocusableButton>
                  )}
                </div>
              </div>
            )}
            {connecting && !device && (
              <p role="status">{id === "trakt" ? "Requesting an activation code…" : "Waiting for browser approval…"}</p>
            )}
            {device && (
              <div className="tracking-activation">
                <ActivationQr url={device.url} />
                <code>{device.code}</code>
                <p className="text-muted">Scan the QR code or open the activation page, then enter this code.</p>
                <div className="tracking-actions">
                  <FocusableButton className="theme-toggle-btn" onClick={() => void copyCode(device.code)}>
                    {copied ? "Copied" : "Copy code"}
                  </FocusableButton>
                  <FocusableButton className="theme-toggle-btn active" onClick={() => openPage(device.url)}>
                    Open activation page <LuExternalLink size={15} />
                  </FocusableButton>
                </div>
              </div>
            )}
            {error && <p className="tracking-error" role="alert">{error}</p>}
            <div className="tracking-actions tracking-dialog-footer">
              <FocusableButton className="theme-toggle-btn" focusKey={`${focusKey}_CANCEL`} disabled={saving} onClick={close}>
                Cancel
              </FocusableButton>
              {mode === "disconnect" ? (
                <FocusableButton className="theme-toggle-btn active" disabled={saving} onClick={() => void disconnect()}>
                  {saving ? "Disconnecting…" : "Disconnect"}
                </FocusableButton>
              ) : needsClient ? (
                <FocusableButton className="theme-toggle-btn active" disabled={saving || !clientId.trim()}
                  onClick={() => void saveClient(false)}>
                  {saving ? "Saving…" : "Save client"}
                </FocusableButton>
              ) : !connecting && (
                <FocusableButton className="theme-toggle-btn active" onClick={() => void start()}>
                  {error ? "Try again" : id === "trakt" ? "Get activation code" : "Open sign-in page"}
                </FocusableButton>
              )}
            </div>
          </Dialog.Content>
        </DialogFocusProvider>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function AccountRow({ service, openConnect, onAccountChanged }: {
  service: TrackerService; openConnect: boolean; onAccountChanged: () => void;
}) {
  const [account, setAccount] = useState<TrackerAccount>();
  const [mode, setMode] = useState<DialogMode>();
  const [checking, setChecking] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [queueVersion, setQueueVersion] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const openedFromTitle = useRef(false);
  const focusKey = `TRACKER_${service.id}`;
  const focus = useDialogFocusBoundary({
    isOpen: Boolean(mode),
    focusKey: `${focusKey}_DIALOG`,
    preferredChildFocusKey: `${focusKey}_CANCEL`,
    restoreFocusKey: `${focusKey}_ACTION`,
  });
  const refresh = useCallback(async () => {
    try {
      setAccount(await getTrackerAccount(service.id));
    } catch (error) {
      setError(messageOf(error));
    }
  }, [service.id]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => subscribePendingQueue(() => setQueueVersion(value => value + 1)), []);
  const pending = account?.name && queueVersion >= 0 ? pendingCount(service.id, account.name) : 0;
  useEffect(() => {
    if (openConnect && account && !account.name && !openedFromTitle.current) {
      openedFromTitle.current = true;
      setMode("connect");
    }
  }, [openConnect, account]);

  const verify = async () => {
    setChecking(true);
    setError("");
    setNotice("");
    try {
      await verifyTrackerAccount(service.id);
      setNotice("Connection verified.");
      void drain(service.id, { ignoreBackoff: true }).catch(() => {});
    } catch (error) {
      if (error instanceof TrackerReconnectError) {
        setAccount(previous => previous && { ...previous, needsReconnect: true });
      }
      setError(messageOf(error));
    } finally {
      setChecking(false);
    }
  };

  const retryPending = async () => {
    setRetrying(true);
    setError("");
    setNotice("");
    try {
      await drain(service.id, { ignoreBackoff: true });
      const remaining = account?.name ? pendingCount(service.id, account.name) : 0;
      setNotice(remaining > 0 ? `${remaining} update${remaining === 1 ? "" : "s"} still pending.` : "Pending updates sent.");
    } catch (reason) {
      setError(messageOf(reason));
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div className="settings-row tracking-account">
      <div className="settings-info">
        <h3 className="label-lg tracking-account-title"><TrackerLogo id={service.id} size={20} />{service.name}</h3>
        <p className="body-md text-muted">
          {account?.name ? account.needsReconnect ? `Reconnect @${account.name}` : `Connected as @${account.name}`
            : account ? "Disconnected" : error ? "Account unavailable" : "Checking account…"}
        </p>
        {service.id === "trakt" && <p className="body-md text-muted">Vega uses Trakt. Trakt does not endorse or certify Vega.</p>}
        {pending > 0 && (
          <p className="body-md text-muted">{pending} pending {pending === 1 ? "update" : "updates"}</p>
        )}
        {error && <p className="tracking-error" role="alert">{error}</p>}
        {notice && <p className="body-md" role="status">{notice}</p>}
      </div>
      {account ? (
        <div className="tracking-actions">
          {account.name && pending > 0 && !account.needsReconnect && (
            <FocusableButton className="theme-toggle-btn" disabled={retrying || checking} onClick={() => void retryPending()}>
              {retrying ? "Retrying…" : "Retry pending updates"}
            </FocusableButton>
          )}
          {account.name ? (
            <FocusableButton className="theme-toggle-btn" disabled={checking}
              onClick={account.needsReconnect ? () => setMode("connect") : () => void verify()}>
              {checking ? "Checking…" : account.needsReconnect ? "Reconnect" : "Verify connection"}
            </FocusableButton>
          ) : account.configured && (
            <FocusableButton className="theme-toggle-btn" onClick={() => setMode("client")}>
              Client settings
            </FocusableButton>
          )}
          <FocusableButton className={`theme-toggle-btn${account.name ? "" : " active"}`}
            focusKey={`TRACKER_${service.id}_ACTION`} disabled={checking}
            onClick={() => { setError(""); setNotice(""); setMode(account.name ? "disconnect" : "connect"); }}>
            {account.name ? "Disconnect" : "Connect"}
          </FocusableButton>
        </div>
      ) : error && (
        <FocusableButton className="theme-toggle-btn" onClick={() => { setError(""); void refresh(); }}>
          Retry
        </FocusableButton>
      )}
      {mode && account && (
        <AccountDialog service={service} account={account} mode={mode} focus={focus}
          onClose={() => { setMode(undefined); void refresh(); }}
          onChanged={(notice, keepOpen) => {
            if (!keepOpen) setMode(undefined);
            setError("");
            setNotice(notice ?? "");
            void refresh();
            if (mode === "connect" && !keepOpen) {
              void drain(service.id, { ignoreBackoff: true }).catch(() => {});
            }
            onAccountChanged();
          }} />
      )}
    </div>
  );
}

export function TrackingSettings() {
  const [params] = useSearchParams();
  const [accountVersion, setAccountVersion] = useState(0);
  return (
    <>
      <section className="settings-group">
        <h2><LuListChecks size={20} /> Tracking accounts</h2>
        <div className="settings-card">
          {TRACKER_SERVICES.map(service => <AccountRow key={service.id} service={service}
            openConnect={params.get("tracker") === service.id} onAccountChanged={() => setAccountVersion(value => value + 1)} />)}
        </div>
      </section>
      <TrackingPreferences accountVersion={accountVersion} />
      <DiscordPresenceSection />
    </>
  );
}

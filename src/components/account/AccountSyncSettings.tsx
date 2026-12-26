import React from 'react';
import {
  LuCircleCheck,
  LuChevronDown,
  LuChevronUp,
  LuCloud,
  LuExternalLink,
  LuGlobe,
  LuLaptop,
  LuLogOut,
  LuPackagePlus,
  LuPencil,
  LuQrCode,
  LuRefreshCw,
  LuServer,
  LuTerminal,
} from 'react-icons/lu';
import { verifyServerCompatibility } from '../../lib/account/apiClient';
import { startBrowserSignIn } from '../../lib/account/authFlow';
import { accountBackendEnabled, getDefaultAccountUrls } from '../../lib/account/config';
import { getAccountSession, getActiveAccountKey } from '../../lib/account/secureStore';
import { accountSyncEngine } from '../../lib/account/syncEngine';
import { useAccountSyncStore } from '../../lib/account/syncStateStore';
import { VISIBLE_SYNC_CATEGORIES } from '../../lib/account/types';
import { settingsStorage } from '../../lib/storage';
import { toast } from '../../lib/zustand/toastStore';
import { openExternalUrl } from '../../platform/externalLinks';
import { Switch } from '../ui/switch';
import { AccountAuthDialog } from './AccountAuthDialog';
import { DevicesSessionsDialog } from './DevicesSessionsDialog';
import { ProfileAvatar } from './ProfileAvatar';
import { ProfileIconPickerDialog } from './ProfileIconPickerDialog';
import { ProviderRestoreReviewDialog } from './ProviderRestoreReviewDialog';
import { QrLoginDialog } from './QrLoginDialog';
import { CATEGORY_LABELS, SyncOnboardingDialog } from './SyncOnboardingDialog';
import './AccountSyncSettings.css';

export const AccountSyncSettings: React.FC = () => {
  const [, setAccountTick] = React.useState(0);
  const cachedProfile = useAccountSyncStore((s) => s.cachedProfile);
  const cachedVerifiedEmail = useAccountSyncStore((s) => s.cachedVerifiedEmail);
  const onboardingComplete = useAccountSyncStore((s) => s.onboardingComplete);
  const syncAllEnabled = useAccountSyncStore((s) => s.syncAllEnabled);
  const categories = useAccountSyncStore((s) => s.categories);
  const outboxCount = useAccountSyncStore((s) => s.outbox.length);
  const syncing = useAccountSyncStore((s) => s.syncing);
  const liveConnected = useAccountSyncStore((s) => s.liveConnected);
  const lastError = useAccountSyncStore((s) => s.lastError);
  const storageFull = useAccountSyncStore((s) => s.storageFull);
  const lastFullSyncAt = useAccountSyncStore((s) => s.lastFullSyncAt);
  const pendingInventory = useAccountSyncStore((s) => s.pendingProviderInventory);

  const [authDialogMode, setAuthDialogMode] = React.useState<'signin' | 'signup' | null>(null);
  const [qrMode, setQrMode] = React.useState<'login' | 'approve' | null>(null);
  const [moreOpen, setMoreOpen] = React.useState(false);
  const [serverInput, setServerInput] = React.useState(
    () => getDefaultAccountUrls().serverUrl,
  );
  const [serverStatus, setServerStatus] = React.useState<string | null>(null);
  const [verifyingServer, setVerifyingServer] = React.useState(false);
  const [browserSigningIn, setBrowserSigningIn] = React.useState(false);
  const [onboardingOpen, setOnboardingOpen] = React.useState(false);
  const [profileDialogOpen, setProfileDialogOpen] = React.useState(false);
  const [restoreDialogOpen, setRestoreDialogOpen] = React.useState(false);
  const [devicesTab, setDevicesTab] = React.useState<'devices' | 'diagnostics' | null>(null);
  const [showProfileIcon, setShowProfileIcon] = React.useState(() =>
    settingsStorage.isShowProfileInSettingsIconEnabled(),
  );

  React.useEffect(() => {
    const onAccountChange = () => setAccountTick((n) => n + 1);
    const onProfileIconChange = () =>
      setShowProfileIcon(settingsStorage.isShowProfileInSettingsIconEnabled());
    window.addEventListener('vega-account-changed', onAccountChange);
    window.addEventListener('vega_settings_icon_profile_changed', onProfileIconChange);
    return () => {
      window.removeEventListener('vega-account-changed', onAccountChange);
      window.removeEventListener('vega_settings_icon_profile_changed', onProfileIconChange);
    };
  }, []);

  if (!accountBackendEnabled) {
    return (
      <div className="settings-card">
        <p className="vega-acct-muted">
          Vega Account &amp; Cloud Sync is disabled in this build.
        </p>
      </div>
    );
  }

  const scopeKey = getActiveAccountKey();
  const session = getAccountSession(scopeKey);
  const signedIn = Boolean(session);

  const missingSourcesCount = pendingInventory.sources.filter((s) => !s.alreadyConfigured).length;
  const missingProvidersCount = pendingInventory.providers.filter(
    (p) => !p.alreadyInstalled,
  ).length;
  const hasPendingRestore = missingSourcesCount > 0 || missingProvidersCount > 0;

  const handleSignedIn = (result: { needsOnboarding: boolean }) => {
    setAccountTick((n) => n + 1);
    toast({ message: 'Signed in to Vega Account', type: 'success' });
    if (result.needsOnboarding) {
      setOnboardingOpen(true);
    }
  };

  const handleVerifyServer = async () => {
    if (verifyingServer) return;
    setVerifyingServer(true);
    setServerStatus(null);
    try {
      const res = await verifyServerCompatibility(serverInput);
      setServerInput(res.serverUrl);
      setServerStatus(`Connected to ${res.meta.serverId} (API v${res.meta.apiVersion})`);
      toast({ message: 'Sync server verified', type: 'success' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Server check failed';
      setServerStatus(msg);
      toast({ message: msg, type: 'error' });
    } finally {
      setVerifyingServer(false);
    }
  };

  const handleBrowserSignIn = async () => {
    if (browserSigningIn) return;
    setBrowserSigningIn(true);
    try {
      const res = await startBrowserSignIn({ serverUrl: serverInput });
      if (res.status === 'signed_in') {
        const status = await accountSyncEngine.onSignedIn(res.scopeKey);
        handleSignedIn(status);
      }
    } catch (err) {
      toast({ message: err instanceof Error ? err.message : 'Browser sign-in failed', type: 'error' });
    } finally {
      setBrowserSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    await accountSyncEngine.onSignedOut();
    setAccountTick((n) => n + 1);
    toast({ message: 'Signed out', type: 'info' });
  };

  return (
    <div className="vega-acct-page">
      {!signedIn ? (
        <div className="vega-acct-hero-card">
          <div className="vega-acct-hero-badge">
            <LuCloud size={24} />
          </div>
          <h2 className="vega-acct-hero-title">Sync Vega across your devices</h2>
          <p className="vega-acct-hero-sub">
            Keep your watch history, Continue Watching, library, Feed, and settings in sync across
            mobile, desktop, and web.
          </p>

          <div className="vega-acct-hero-chips">
            <span>Continue Watching</span>
            <span>Library &amp; Feed</span>
            <span>Settings &amp; History</span>
          </div>

          <div className="vega-acct-hero-actions">
            <button
              type="button"
              className="vega-acct-btn primary"
              onClick={() => setAuthDialogMode('signin')}
            >
              Sign in
            </button>
            <button
              type="button"
              className="vega-acct-btn secondary"
              onClick={() => setAuthDialogMode('signup')}
            >
              Create account
            </button>
          </div>

          <div className="vega-acct-more-wrap">
            <button
              type="button"
              className="vega-acct-more-toggle"
              onClick={() => setMoreOpen((v) => !v)}
            >
              <span>More sign-in options</span>
              {moreOpen ? <LuChevronUp size={16} /> : <LuChevronDown size={16} />}
            </button>

            {moreOpen && (
              <div className="vega-acct-more-body">
                <div className="vega-acct-more-actions">
                  <button
                    type="button"
                    className="vega-acct-btn secondary"
                    disabled={browserSigningIn}
                    onClick={handleBrowserSignIn}
                  >
                    <LuGlobe size={15} />
                    <span>{browserSigningIn ? 'Waiting for browser…' : 'Sign in in browser'}</span>
                  </button>
                  <button
                    type="button"
                    className="vega-acct-btn secondary"
                    onClick={() => setQrMode('login')}
                  >
                    <LuQrCode size={15} />
                    <span>Sign in with QR code</span>
                  </button>
                </div>

                <div className="vega-acct-server-box">
                  <label className="vega-acct-field" style={{ flex: 1 }}>
                    <span>
                      <LuServer size={13} style={{ display: 'inline', marginRight: 6 }} />
                      Sync server
                    </span>
                    <input
                      type="url"
                      value={serverInput}
                      onChange={(e) => setServerInput(e.target.value)}
                      placeholder="https://api.vega-app.in"
                    />
                  </label>
                  <button
                    type="button"
                    className="vega-acct-btn secondary"
                    disabled={verifyingServer}
                    onClick={handleVerifyServer}
                  >
                    {verifyingServer ? 'Checking…' : 'Verify server'}
                  </button>
                </div>
                {serverStatus && <div className="vega-acct-status-note">{serverStatus}</div>}
              </div>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="vega-acct-profile-card">
            <div className="vega-acct-profile-left">
              {cachedProfile ? (
                <ProfileAvatar icon={cachedProfile.icon} size={56} />
              ) : (
                <div className="vega-acct-avatar-placeholder large" aria-hidden="true" />
              )}
              <div>
                <div className="vega-acct-profile-name">
                  {cachedProfile?.displayName || session?.username}
                </div>
                <div className="vega-acct-profile-meta">
                  @{session?.username}
                  {cachedVerifiedEmail ? ` · ${cachedVerifiedEmail}` : ''}
                </div>
                <div className="vega-acct-profile-status">
                  <span className={`vega-acct-dot ${liveConnected ? 'live' : ''}`} />
                  <span>
                    {syncing
                      ? 'Syncing…'
                      : liveConnected
                        ? 'Live sync connected'
                        : 'Connected'}
                  </span>
                  {lastFullSyncAt && (
                    <span>
                      · Updated{' '}
                      {new Date(lastFullSyncAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="vega-acct-profile-actions">
              {cachedProfile && (
                <button
                  type="button"
                  className="vega-acct-btn secondary"
                  onClick={() => setProfileDialogOpen(true)}
                >
                  <LuPencil size={15} />
                  <span>Edit profile</span>
                </button>
              )}
              <button
                type="button"
                className="vega-acct-btn secondary"
                onClick={() =>
                  void openExternalUrl(`${session?.webOrigin || 'https://vega-app.in'}/dashboard`)
                }
              >
                <LuExternalLink size={15} />
                <span>Dashboard</span>
              </button>
              <button type="button" className="vega-acct-btn danger" onClick={handleSignOut}>
                <LuLogOut size={15} />
                <span>Sign out</span>
              </button>
            </div>
          </div>

          {!onboardingComplete && (
            <div className="vega-acct-banner info">
              <div>
                <div className="vega-acct-row-title">Finish sync setup</div>
                <div className="vega-acct-row-sub">
                  Choose which categories to sync on this device to start syncing.
                </div>
              </div>
              <button
                type="button"
                className="vega-acct-btn primary"
                onClick={() => setOnboardingOpen(true)}
              >
                Choose categories
              </button>
            </div>
          )}

          {hasPendingRestore && (
            <div className="vega-acct-banner accent">
              <div>
                <div className="vega-acct-row-title">Synced sources &amp; providers available</div>
                <div className="vega-acct-row-sub">
                  {missingSourcesCount} source{missingSourcesCount === 1 ? '' : 's'} and{' '}
                  {missingProvidersCount} provider{missingProvidersCount === 1 ? '' : 's'} in your
                  account inventory are not on this device yet.
                </div>
              </div>
              <button
                type="button"
                className="vega-acct-btn primary"
                onClick={() => setRestoreDialogOpen(true)}
              >
                <LuPackagePlus size={15} />
                <span>Review &amp; restore</span>
              </button>
            </div>
          )}

          {storageFull && (
            <div className="vega-acct-banner info" role="alert">
              <div>
                <div className="vega-acct-row-title">Sync storage is full</div>
                <div className="vega-acct-row-sub">
                  Clear old synced data in your Vega dashboard to keep syncing across devices.
                </div>
              </div>
              <button
                type="button"
                className="vega-acct-btn secondary"
                onClick={() =>
                  void openExternalUrl(
                    `${session?.webOrigin || 'https://vega-app.in'}/dashboard/data`,
                  )
                }
              >
                <LuExternalLink size={15} />
                <span>Manage data</span>
              </button>
            </div>
          )}

          {lastError && <div className="vega-acct-error">{lastError}</div>}

          <div className="settings-card vega-acct-card">
            <div className="vega-acct-card-header">
              <div>
                <h3>Cloud sync</h3>
                <p className="vega-acct-row-sub">
                  Pending uploads: {outboxCount}
                  {liveConnected ? ' · Real-time updates active' : ''}
                </p>
              </div>
              <button
                type="button"
                className="vega-acct-btn primary"
                disabled={syncing || !onboardingComplete}
                onClick={() => void accountSyncEngine.syncNow('manual_button')}
              >
                <LuRefreshCw size={15} className={syncing ? 'spin' : ''} />
                <span>{syncing ? 'Syncing…' : 'Sync now'}</span>
              </button>
            </div>

            <div className="vega-acct-toggle-row highlight">
              <div>
                <div className="vega-acct-row-title">Sync all categories</div>
                <div className="vega-acct-row-sub">
                  Toggle all app sync categories on or off together
                </div>
              </div>
              <Switch
                checked={syncAllEnabled}
                onCheckedChange={(checked) => void accountSyncEngine.toggleSyncAll(checked)}
              />
            </div>

            {VISIBLE_SYNC_CATEGORIES.map((cat) => {
              const info = CATEGORY_LABELS[cat];
              const state = categories[cat];
              return (
                <div key={cat} className="vega-acct-toggle-row">
                  <div>
                    <div className="vega-acct-row-title">{info.title}</div>
                    <div className="vega-acct-row-sub">
                      {info.subtitle}
                      {state.recordCount > 0 ? ` · ${state.recordCount} in cloud` : ''}
                    </div>
                  </div>
                  <Switch
                    checked={Boolean(state.enabled)}
                    onCheckedChange={(checked) =>
                      void accountSyncEngine.setCategoryEnabled(cat, checked)
                    }
                  />
                </div>
              );
            })}
          </div>

          <div className="settings-card vega-acct-card">
            <div className="vega-acct-toggle-row">
              <div>
                <div className="vega-acct-row-title">Profile picture on Settings icon</div>
                <div className="vega-acct-row-sub">
                  Show your Vega profile avatar instead of the Settings gear in the sidebar
                </div>
              </div>
              <Switch
                checked={showProfileIcon}
                onCheckedChange={(checked) => {
                  settingsStorage.setShowProfileInSettingsIcon(checked);
                  setShowProfileIcon(checked);
                }}
              />
            </div>
          </div>

          <div className="vega-acct-utility-row">
            <button
              type="button"
              className="vega-acct-btn secondary"
              onClick={() => setQrMode('approve')}
            >
              <LuQrCode size={15} />
              <span>Approve another device</span>
            </button>
            <button
              type="button"
              className="vega-acct-btn secondary"
              onClick={() => setDevicesTab('devices')}
            >
              <LuLaptop size={15} />
              <span>Devices &amp; sessions</span>
            </button>
            <button
              type="button"
              className="vega-acct-btn secondary"
              onClick={() => setDevicesTab('diagnostics')}
            >
              <LuTerminal size={15} />
              <span>Sync diagnostics</span>
            </button>
          </div>
        </>
      )}

      {authDialogMode && (
        <AccountAuthDialog
          open={Boolean(authDialogMode)}
          initialMode={authDialogMode}
          serverUrl={serverInput}
          onOpenChange={(open) => {
            if (!open) setAuthDialogMode(null);
          }}
          onSignedIn={handleSignedIn}
        />
      )}

      {qrMode && (
        <QrLoginDialog
          open={Boolean(qrMode)}
          mode={qrMode}
          serverUrl={serverInput}
          onOpenChange={(open) => {
            if (!open) setQrMode(null);
          }}
          onSignedIn={handleSignedIn}
          onApproved={() => toast({ message: 'Device approved', type: 'success' })}
        />
      )}

      {onboardingOpen && (
        <SyncOnboardingDialog
          open={onboardingOpen}
          onOpenChange={setOnboardingOpen}
          onComplete={() => toast({ message: 'Sync setup complete', type: 'success' })}
        />
      )}

      {profileDialogOpen && cachedProfile && (
        <ProfileIconPickerDialog
          open={profileDialogOpen}
          profile={cachedProfile}
          verifiedEmail={cachedVerifiedEmail}
          onOpenChange={setProfileDialogOpen}
          onSaved={() => toast({ message: 'Profile updated', type: 'success' })}
        />
      )}

      {restoreDialogOpen && (
        <ProviderRestoreReviewDialog
          open={restoreDialogOpen}
          onOpenChange={setRestoreDialogOpen}
          onRestored={(summary) => {
            if (summary.errors.length === 0) {
              toast({
                message: `Restored ${summary.addedSources} source(s) and ${summary.installedProviders} provider(s)`,
                type: 'success',
              });
            }
          }}
        />
      )}

      {devicesTab && (
        <DevicesSessionsDialog
          open={Boolean(devicesTab)}
          initialTab={devicesTab}
          onOpenChange={(open) => {
            if (!open) setDevicesTab(null);
          }}
        />
      )}

      {signedIn && onboardingComplete && !lastError && (
        <div className="vega-acct-footer-ok">
          <LuCircleCheck size={14} />
          <span>Synced with {session?.serverUrl}</span>
        </div>
      )}
    </div>
  );
};

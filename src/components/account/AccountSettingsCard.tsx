import React from 'react';
import { LuChevronRight, LuCloud, LuRefreshCw, LuUser } from 'react-icons/lu';
import { useNavigate } from 'react-router-dom';
import { accountBackendEnabled } from '../../lib/account/config';
import { getAccountSession, getActiveAccountKey } from '../../lib/account/secureStore';
import { useAccountSyncStore } from '../../lib/account/syncStateStore';
import { FocusableButton } from '../layout/FocusableButton';
import { ProfileAvatar } from './ProfileAvatar';
import './AccountSyncSettings.css';

export const AccountSettingsCard: React.FC = React.memo(() => {
  const navigate = useNavigate();
  const [, setTick] = React.useState(0);
  const cachedProfile = useAccountSyncStore((s) => s.cachedProfile);
  const syncing = useAccountSyncStore((s) => s.syncing);
  const onboardingComplete = useAccountSyncStore((s) => s.onboardingComplete);
  const lastFullSyncAt = useAccountSyncStore((s) => s.lastFullSyncAt);
  const outboxCount = useAccountSyncStore((s) => s.outbox.length);

  React.useEffect(() => {
    const onChange = () => setTick((n) => n + 1);
    window.addEventListener('vega-account-changed', onChange);
    return () => window.removeEventListener('vega-account-changed', onChange);
  }, []);

  if (!accountBackendEnabled) {
    return null;
  }

  const scopeKey = getActiveAccountKey();
  const session = getAccountSession(scopeKey);
  const signedIn = Boolean(session);

  const subtitle = !signedIn
    ? 'Sign in to sync settings, watch history, library, and Feed across devices'
    : syncing
      ? 'Syncing with Vega Cloud…'
      : !onboardingComplete
        ? 'Signed in · Finish sync setup'
        : outboxCount > 0
          ? `${outboxCount} pending upload${outboxCount === 1 ? '' : 's'}`
          : lastFullSyncAt
            ? `Synced · ${new Date(lastFullSyncAt).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
              })}`
            : 'Connected to Vega Cloud';

  return (
    <section className="settings-section vega-acct-overview-section">
      <FocusableButton
        className="vega-acct-overview-card"
        onClick={() => navigate('/settings/account')}
      >
        <div className="vega-acct-overview-left">
          {signedIn ? (
            cachedProfile ? (
              <ProfileAvatar icon={cachedProfile.icon} size={48} />
            ) : (
              <div className="vega-acct-avatar-placeholder" aria-hidden="true" />
            )
          ) : (
            <div className="vega-acct-overview-icon">
              <LuUser size={22} />
            </div>
          )}
          <div className="vega-acct-overview-copy">
            <div className="vega-acct-overview-title">
              {signedIn ? cachedProfile?.displayName || session?.username || 'Vega Account' : 'Vega Account & Sync'}
            </div>
            <div className="vega-acct-overview-sub">
              {signedIn && session?.username ? `@${session.username} · ` : ''}
              {subtitle}
            </div>
          </div>
        </div>
        <div className="vega-acct-overview-right">
          {signedIn && (
            <span className={`vega-acct-pill ${syncing ? 'syncing' : ''}`}>
              {syncing ? <LuRefreshCw size={13} className="spin" /> : <LuCloud size={13} />}
              <span>{syncing ? 'Syncing' : 'Account'}</span>
            </span>
          )}
          <LuChevronRight size={18} />
        </div>
      </FocusableButton>
    </section>
  );
});

AccountSettingsCard.displayName = 'AccountSettingsCard';

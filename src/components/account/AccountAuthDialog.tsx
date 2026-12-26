import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { LuEye, LuEyeOff, LuX } from 'react-icons/lu';
import {
  signInWithCredentials,
  signUpWithCredentials,
  verifyTwoFactorSignIn,
} from '../../lib/account/authFlow';
import { accountSyncEngine } from '../../lib/account/syncEngine';

interface AccountAuthDialogProps {
  open: boolean;
  initialMode?: 'signin' | 'signup';
  serverUrl?: string;
  onOpenChange: (open: boolean) => void;
  onSignedIn: (result: { needsOnboarding: boolean }) => void;
}

export const AccountAuthDialog: React.FC<AccountAuthDialogProps> = ({
  open,
  initialMode = 'signin',
  serverUrl,
  onOpenChange,
  onSignedIn,
}) => {
  const [mode, setMode] = React.useState<'signin' | 'signup'>(initialMode);
  const [name, setName] = React.useState('');
  const [email, setEmail] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [showPassword, setShowPassword] = React.useState(false);
  const [twoFaState, setTwoFaState] = React.useState<{
    token: string;
    serverUrl: string;
    deviceName: string;
  } | null>(null);
  const [twoFaCode, setTwoFaCode] = React.useState('');
  const [useBackupCode, setUseBackupCode] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (open) {
      setMode(initialMode);
      setError(null);
      setTwoFaState(null);
      setTwoFaCode('');
      setUseBackupCode(false);
    }
  }, [open, initialMode]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setError(null);
    setSubmitting(true);

    try {
      if (twoFaState) {
        if (!twoFaCode.trim()) {
          setError('Enter your verification code');
          return;
        }
        const saved = await verifyTwoFactorSignIn({
          twoFactorToken: twoFaState.token,
          code: twoFaCode,
          useBackup: useBackupCode,
          serverUrl: twoFaState.serverUrl,
          deviceName: twoFaState.deviceName,
        });
        const status = await accountSyncEngine.onSignedIn(saved.scopeKey);
        onOpenChange(false);
        onSignedIn(status);
        return;
      }

      if (mode === 'signup') {
        if (!name.trim()) {
          setError('Enter your display name');
          return;
        }
        if (password.length < 8) {
          setError('Password must be at least 8 characters');
          return;
        }
        const saved = await signUpWithCredentials({
          name,
          email,
          password,
          serverUrl,
        });
        const status = await accountSyncEngine.onSignedIn(saved.scopeKey);
        onOpenChange(false);
        onSignedIn(status);
      } else {
        const result = await signInWithCredentials({
          email,
          password,
          serverUrl,
        });
        if (result.status === 'two_factor_required') {
          setTwoFaState({
            token: result.twoFactorToken,
            serverUrl: result.serverUrl,
            deviceName: result.deviceName,
          });
          setTwoFaCode('');
          return;
        }
        const status = await accountSyncEngine.onSignedIn(result.scopeKey);
        onOpenChange(false);
        onSignedIn(status);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed');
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
              {twoFaState
                ? 'Two-factor verification'
                : mode === 'signin'
                  ? 'Sign in to Vega'
                  : 'Create Vega account'}
            </Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="vega-acct-icon-btn" aria-label="Close">
                <LuX size={18} />
              </button>
            </Dialog.Close>
          </div>

          {!twoFaState && (
            <div className="vega-acct-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'signin'}
                className={`vega-acct-tab ${mode === 'signin' ? 'active' : ''}`}
                onClick={() => {
                  setMode('signin');
                  setError(null);
                }}
              >
                Sign in
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'signup'}
                className={`vega-acct-tab ${mode === 'signup' ? 'active' : ''}`}
                onClick={() => {
                  setMode('signup');
                  setError(null);
                }}
              >
                Create account
              </button>
            </div>
          )}

          {error && <div className="vega-acct-error">{error}</div>}

          <form className="vega-acct-form" onSubmit={handleSubmit}>
            {twoFaState ? (
              <>
                <p className="vega-acct-muted">
                  Enter the {useBackupCode ? 'backup code' : '6-digit authenticator code'} for
                  your account.
                </p>
                <label className="vega-acct-field">
                  <span>{useBackupCode ? 'Backup code' : 'Authenticator code'}</span>
                  <input
                    type="text"
                    value={twoFaCode}
                    onChange={(e) => setTwoFaCode(e.target.value)}
                    placeholder={useBackupCode ? 'xxxx-xxxx' : '123456'}
                    autoFocus
                    autoComplete="one-time-code"
                  />
                </label>
                <button
                  type="button"
                  className="vega-acct-link-btn"
                  onClick={() => setUseBackupCode((v) => !v)}
                >
                  {useBackupCode ? 'Use authenticator code instead' : 'Use a backup code'}
                </button>
              </>
            ) : (
              <>
                {mode === 'signup' && (
                  <label className="vega-acct-field">
                    <span>Display name</span>
                    <input
                      type="text"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="Your name"
                      required
                      autoFocus
                    />
                  </label>
                )}

                <label className="vega-acct-field">
                  <span>Email</span>
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                    required
                    autoFocus={mode === 'signin'}
                    autoComplete="email"
                  />
                </label>

                <label className="vega-acct-field">
                  <span>Password</span>
                  <div className="vega-acct-password-wrap">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={mode === 'signup' ? 'At least 8 characters' : 'Password'}
                      required
                      autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                    />
                    <button
                      type="button"
                      className="vega-acct-password-toggle"
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      onClick={() => setShowPassword((v) => !v)}
                    >
                      {showPassword ? <LuEyeOff size={16} /> : <LuEye size={16} />}
                    </button>
                  </div>
                </label>
              </>
            )}

            <div className="vega-acct-dialog-actions">
              <Dialog.Close asChild>
                <button type="button" className="vega-acct-btn secondary" disabled={submitting}>
                  Cancel
                </button>
              </Dialog.Close>
              <button type="submit" className="vega-acct-btn primary" disabled={submitting}>
                {submitting
                  ? 'Please wait…'
                  : twoFaState
                    ? 'Verify'
                    : mode === 'signin'
                      ? 'Sign in'
                      : 'Create account'}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

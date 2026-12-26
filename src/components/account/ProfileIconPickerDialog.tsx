import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { LuShuffle, LuX } from 'react-icons/lu';
import {
  DICEBEAR_STYLE_OPTIONS,
  PRESET_ICONS,
  buildGravatarUrl,
  makeDiceBearPresetId,
  parseDiceBearPresetId,
  validateCustomAvatarUrl,
} from '../../lib/account/iconPresets';
import { updateProfile } from '../../lib/account/apiClient';
import { cacheProfileForScope } from '../../lib/account/syncStateStore';
import { getActiveAccountKey } from '../../lib/account/secureStore';
import type {
  DiceBearStyleId,
  ProfileIconDisplay,
  ProfileIconSelection,
  ProfileSummary,
} from '../../lib/account/types';
import { ProfileAvatar } from './ProfileAvatar';

interface ProfileIconPickerDialogProps {
  open: boolean;
  profile: ProfileSummary;
  verifiedEmail: string | null;
  onOpenChange: (open: boolean) => void;
  onSaved: (profile: ProfileSummary) => void;
}

const RANDOM_SEEDS = [
  'orbit',
  'nova',
  'luna',
  'vega',
  'spark',
  'prism',
  'echo',
  'atlas',
  'kairo',
  'zephyr',
  'comet',
  'sunny',
];

export const ProfileIconPickerDialog: React.FC<ProfileIconPickerDialogProps> = ({
  open,
  profile,
  verifiedEmail,
  onOpenChange,
  onSaved,
}) => {
  const initialParsed = parseDiceBearPresetId(profile.icon.presetId || profile.icon.fallbackPresetId);
  const [tab, setTab] = React.useState<'presets' | 'dicebear' | 'url' | 'gravatar'>('presets');
  const [displayName, setDisplayName] = React.useState(profile.displayName);
  const [selectedStyle, setSelectedStyle] = React.useState<DiceBearStyleId>(initialParsed.style);
  const [seed, setSeed] = React.useState(initialParsed.seed);
  const [customUrl, setCustomUrl] = React.useState(profile.icon.url || '');
  const [gravatarPreview, setGravatarPreview] = React.useState<string | null>(
    profile.icon.gravatarUrl,
  );
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) return;
    const parsed = parseDiceBearPresetId(profile.icon.presetId || profile.icon.fallbackPresetId);
    setDisplayName(profile.displayName);
    setSelectedStyle(parsed.style);
    setSeed(parsed.seed);
    setCustomUrl(profile.icon.url || '');
    setTab(
      profile.icon.iconType === 'url'
        ? 'url'
        : profile.icon.iconType === 'gravatar'
          ? 'gravatar'
          : 'presets',
    );
    setError(null);
    if (verifiedEmail) {
      void buildGravatarUrl(verifiedEmail).then(setGravatarPreview).catch(() => {});
    }
  }, [open, profile, verifiedEmail]);

  const currentPresetId = makeDiceBearPresetId(selectedStyle, seed);

  const previewIcon: ProfileIconDisplay = React.useMemo(() => {
    if (tab === 'url') {
      const checked = validateCustomAvatarUrl(customUrl);
      return {
        iconType: 'url',
        presetId: null,
        url: checked.ok ? checked.url ?? null : null,
        gravatarUrl: null,
        fallbackPresetId: currentPresetId,
      };
    }
    if (tab === 'gravatar') {
      return {
        iconType: 'gravatar',
        presetId: null,
        url: null,
        gravatarUrl: gravatarPreview,
        fallbackPresetId: currentPresetId,
      };
    }
    return {
      iconType: 'preset',
      presetId: currentPresetId,
      url: null,
      gravatarUrl: null,
      fallbackPresetId: currentPresetId,
    };
  }, [tab, customUrl, gravatarPreview, currentPresetId]);

  const handleSave = async () => {
    if (saving) return;
    setError(null);
    const trimmedName = displayName.trim();
    if (!trimmedName) {
      setError('Display name cannot be empty');
      return;
    }

    let iconSelection: ProfileIconSelection;
    if (tab === 'url') {
      const checked = validateCustomAvatarUrl(customUrl);
      if (!checked.ok || !checked.url) {
        setError(checked.error || 'Enter a valid HTTPS image URL');
        return;
      }
      iconSelection = { iconType: 'url', iconValue: checked.url };
    } else if (tab === 'gravatar') {
      if (!verifiedEmail) {
        setError('A verified email is required for Gravatar');
        return;
      }
      iconSelection = { iconType: 'gravatar', iconValue: null };
    } else {
      iconSelection = { iconType: 'preset', iconValue: currentPresetId };
    }

    setSaving(true);
    try {
      const updated = await updateProfile(profile.id, {
        displayName: trimmedName,
        icon: iconSelection,
      });
      const scope = getActiveAccountKey();
      if (scope) {
        cacheProfileForScope(scope, { profile: updated });
      }
      window.dispatchEvent(new Event('vega-account-changed'));
      onSaved(updated);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update profile');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="vega-acct-dialog-overlay" />
        <Dialog.Content className="vega-acct-dialog-content wide">
          <div className="vega-acct-dialog-header">
            <Dialog.Title className="vega-acct-dialog-title">Edit profile</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="vega-acct-icon-btn" aria-label="Close">
                <LuX size={18} />
              </button>
            </Dialog.Close>
          </div>

          <div className="vega-acct-profile-preview-row">
            <ProfileAvatar icon={previewIcon} size={64} />
            <label className="vega-acct-field" style={{ flex: 1 }}>
              <span>Display name</span>
              <input
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                maxLength={60}
              />
            </label>
          </div>

          <div className="vega-acct-tabs" role="tablist">
            <button
              type="button"
              className={`vega-acct-tab ${tab === 'presets' ? 'active' : ''}`}
              onClick={() => setTab('presets')}
            >
              Presets
            </button>
            <button
              type="button"
              className={`vega-acct-tab ${tab === 'dicebear' ? 'active' : ''}`}
              onClick={() => setTab('dicebear')}
            >
              DiceBear
            </button>
            <button
              type="button"
              className={`vega-acct-tab ${tab === 'url' ? 'active' : ''}`}
              onClick={() => setTab('url')}
            >
              Image URL
            </button>
            {verifiedEmail && (
              <button
                type="button"
                className={`vega-acct-tab ${tab === 'gravatar' ? 'active' : ''}`}
                onClick={() => setTab('gravatar')}
              >
                Gravatar
              </button>
            )}
          </div>

          {error && <div className="vega-acct-error">{error}</div>}

          {tab === 'presets' && (
            <div className="vega-acct-preset-grid">
              {PRESET_ICONS.map((preset) => {
                const active = currentPresetId === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={`vega-acct-preset-tile ${active ? 'active' : ''}`}
                    onClick={() => {
                      setSelectedStyle(preset.style);
                      setSeed(preset.seed);
                    }}
                  >
                    <ProfileAvatar presetId={preset.id} size={44} />
                    <span>{preset.label}</span>
                  </button>
                );
              })}
            </div>
          )}

          {tab === 'dicebear' && (
            <div className="vega-acct-dicebear-panel">
              <div className="vega-acct-style-chips">
                {DICEBEAR_STYLE_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`vega-acct-chip ${selectedStyle === opt.id ? 'active' : ''}`}
                    onClick={() => setSelectedStyle(opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <div className="vega-acct-seed-row">
                <label className="vega-acct-field" style={{ flex: 1 }}>
                  <span>Seed</span>
                  <input
                    type="text"
                    value={seed}
                    onChange={(e) => setSeed(e.target.value)}
                    maxLength={48}
                  />
                </label>
                <button
                  type="button"
                  className="vega-acct-btn secondary"
                  onClick={() =>
                    setSeed(
                      `${RANDOM_SEEDS[Math.floor(Math.random() * RANDOM_SEEDS.length)]}-${Math.floor(
                        10 + Math.random() * 89,
                      )}`,
                    )
                  }
                >
                  <LuShuffle size={15} />
                  <span>Random</span>
                </button>
              </div>
            </div>
          )}

          {tab === 'url' && (
            <label className="vega-acct-field">
              <span>Public HTTPS image URL</span>
              <input
                type="url"
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                placeholder="https://example.com/avatar.png"
              />
            </label>
          )}

          {tab === 'gravatar' && (
            <p className="vega-acct-muted">
              Uses your verified email ({verifiedEmail}) with Gravatar. Falls back to DiceBear if no
              Gravatar exists.
            </p>
          )}

          <div className="vega-acct-dialog-actions">
            <Dialog.Close asChild>
              <button type="button" className="vega-acct-btn secondary" disabled={saving}>
                Cancel
              </button>
            </Dialog.Close>
            <button
              type="button"
              className="vega-acct-btn primary"
              onClick={handleSave}
              disabled={saving}
            >
              {saving ? 'Saving…' : 'Save profile'}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

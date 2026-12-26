import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { LuX } from 'react-icons/lu';
import { Switch } from '../ui/switch';
import { getLocalCategoryCounts } from '../../lib/account/categoryAdapters';
import { accountSyncEngine } from '../../lib/account/syncEngine';
import { useAccountSyncStore } from '../../lib/account/syncStateStore';
import { VISIBLE_SYNC_CATEGORIES, type SyncCategory } from '../../lib/account/types';

export const CATEGORY_LABELS: Record<SyncCategory, { title: string; subtitle: string }> = {
  settings: { title: 'Settings', subtitle: 'Theme, subtitle style, and playback preferences' },
  history: { title: 'Watch history', subtitle: 'Watched movies and episodes' },
  progress: { title: 'Continue Watching', subtitle: 'Playback position across devices' },
  library: { title: 'Library & collections', subtitle: 'Saved titles and custom collections' },
  imports: { title: 'Imported lists', subtitle: 'Public Trakt, AniList, and MAL lists' },
  sources: {
    title: 'Provider sources (inventory)',
    subtitle: 'Backup source list only — never added automatically',
  },
  providers: {
    title: 'Installed providers (inventory)',
    subtitle: 'Backup provider list only — never installed automatically',
  },
  feed: { title: 'Feed tab', subtitle: 'Custom Feed catalogs, visibility, and order' },
  follows: { title: 'Followed shows', subtitle: 'Synced across mobile devices' },
  status: { title: 'Watch status', subtitle: 'Personal watch status' },
  ratings: { title: 'Ratings', subtitle: 'Personal ratings' },
  lists: { title: 'Lists', subtitle: 'Personal lists' },
  notes: { title: 'Notes', subtitle: 'Personal notes' },
};

interface SyncOnboardingDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onComplete?: () => void;
}

export const SyncOnboardingDialog: React.FC<SyncOnboardingDialogProps> = ({
  open,
  onOpenChange,
  onComplete,
}) => {
  const categories = useAccountSyncStore((s) => s.categories);
  const [mergeLocalData, setMergeLocalData] = React.useState(true);
  const [selected, setSelected] = React.useState<Record<SyncCategory, boolean>>(() => {
    const map = {} as Record<SyncCategory, boolean>;
    for (const cat of VISIBLE_SYNC_CATEGORIES) {
      map[cat] = true;
    }
    return map;
  });
  const [saving, setSaving] = React.useState(false);

  const localCounts = React.useMemo(() => (open ? getLocalCategoryCounts() : {}), [open]);

  const handleConfirm = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const enabledCategories = VISIBLE_SYNC_CATEGORIES.filter((cat) => selected[cat]);
      await accountSyncEngine.completeOnboarding({
        enabledCategories,
        mergeLocalData,
      });
      onOpenChange(false);
      onComplete?.();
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
            <Dialog.Title className="vega-acct-dialog-title">Choose what to sync</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="vega-acct-icon-btn" aria-label="Close">
                <LuX size={18} />
              </button>
            </Dialog.Close>
          </div>

          <p className="vega-acct-muted">
            Select which categories to sync with your Vega account. Syncing provider inventory
            never adds a source or installs a provider automatically.
          </p>

          <div className="vega-acct-list">
            <div className="vega-acct-toggle-row highlight">
              <div>
                <div className="vega-acct-row-title">Merge local data</div>
                <div className="vega-acct-row-sub">
                  Upload existing local items for the categories you enable below.
                </div>
              </div>
              <Switch checked={mergeLocalData} onCheckedChange={setMergeLocalData} />
            </div>

            {VISIBLE_SYNC_CATEGORIES.map((cat) => {
              const info = CATEGORY_LABELS[cat];
              const localCount = localCounts[cat] ?? 0;
              const cloudCount = categories[cat]?.recordCount ?? 0;
              return (
                <div key={cat} className="vega-acct-toggle-row">
                  <div>
                    <div className="vega-acct-row-title">{info.title}</div>
                    <div className="vega-acct-row-sub">
                      Local: {localCount} · Cloud: {cloudCount}
                    </div>
                  </div>
                  <Switch
                    checked={Boolean(selected[cat])}
                    onCheckedChange={(checked) =>
                      setSelected((prev) => ({ ...prev, [cat]: checked }))
                    }
                  />
                </div>
              );
            })}
          </div>

          <div className="vega-acct-dialog-actions">
            <Dialog.Close asChild>
              <button type="button" className="vega-acct-btn secondary" disabled={saving}>
                Later
              </button>
            </Dialog.Close>
            <button
              type="button"
              className="vega-acct-btn primary"
              onClick={handleConfirm}
              disabled={saving}
            >
              {saving ? 'Starting sync…' : 'Start syncing'}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

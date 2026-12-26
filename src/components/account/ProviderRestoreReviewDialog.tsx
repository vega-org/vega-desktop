import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { LuX } from 'react-icons/lu';
import { Switch } from '../ui/switch';
import { accountSyncEngine } from '../../lib/account/syncEngine';
import { useAccountSyncStore } from '../../lib/account/syncStateStore';

interface ProviderRestoreReviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRestored?: (summary: { addedSources: number; installedProviders: number; errors: string[] }) => void;
}

export const ProviderRestoreReviewDialog: React.FC<ProviderRestoreReviewDialogProps> = ({
  open,
  onOpenChange,
  onRestored,
}) => {
  const inventory = useAccountSyncStore((s) => s.pendingProviderInventory);
  const [selectedSourceIds, setSelectedSourceIds] = React.useState<Set<string>>(new Set());
  const [selectedProviderIds, setSelectedProviderIds] = React.useState<Set<string>>(new Set());
  const [restoring, setRestoring] = React.useState(false);
  const [errors, setErrors] = React.useState<string[]>([]);

  const missingSources = React.useMemo(
    () => inventory.sources.filter((s) => !s.alreadyConfigured),
    [inventory.sources],
  );
  const missingProviders = React.useMemo(
    () => inventory.providers.filter((p) => !p.alreadyInstalled),
    [inventory.providers],
  );

  React.useEffect(() => {
    if (!open) return;
    setSelectedSourceIds(new Set(missingSources.map((s) => s.recordId)));
    setSelectedProviderIds(new Set(missingProviders.map((p) => p.recordId)));
    setErrors([]);
  }, [open, missingSources, missingProviders]);

  const handleRestore = async () => {
    if (restoring) return;
    setRestoring(true);
    setErrors([]);
    try {
      const chosenSources = missingSources.filter((s) => selectedSourceIds.has(s.recordId));
      const chosenProviders = missingProviders.filter((p) =>
        selectedProviderIds.has(p.recordId),
      );
      const summary = await accountSyncEngine.restorePendingInventory({
        sources: chosenSources,
        providers: chosenProviders,
      });
      if (summary.errors.length > 0) {
        setErrors(summary.errors);
      } else {
        onOpenChange(false);
      }
      onRestored?.(summary);
    } finally {
      setRestoring(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="vega-acct-dialog-overlay" />
        <Dialog.Content className="vega-acct-dialog-content wide">
          <div className="vega-acct-dialog-header">
            <Dialog.Title className="vega-acct-dialog-title">
              Review synced sources &amp; providers
            </Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="vega-acct-icon-btn" aria-label="Close">
                <LuX size={18} />
              </button>
            </Dialog.Close>
          </div>

          <p className="vega-acct-muted">
            Vega never adds sources or installs providers automatically. Choose which items from
            your synced inventory to restore on this device.
          </p>

          {errors.length > 0 && (
            <div className="vega-acct-error">
              {errors.map((err, i) => (
                <div key={i}>{err}</div>
              ))}
            </div>
          )}

          <div className="vega-acct-list">
            {missingSources.length > 0 && (
              <>
                <div className="vega-acct-section-label">
                  Provider sources ({missingSources.length})
                </div>
                {missingSources.map((source) => (
                  <div key={source.recordId} className="vega-acct-toggle-row">
                    <div>
                      <div className="vega-acct-row-title">{source.displayName}</div>
                      <div className="vega-acct-row-sub">{source.manifestUrl}</div>
                    </div>
                    <Switch
                      checked={selectedSourceIds.has(source.recordId)}
                      onCheckedChange={(checked) => {
                        setSelectedSourceIds((prev) => {
                          const next = new Set(prev);
                          if (checked) next.add(source.recordId);
                          else next.delete(source.recordId);
                          return next;
                        });
                      }}
                    />
                  </div>
                ))}
              </>
            )}

            {missingProviders.length > 0 && (
              <>
                <div className="vega-acct-section-label">
                  Providers ({missingProviders.length})
                </div>
                {missingProviders.map((provider) => (
                  <div key={provider.recordId} className="vega-acct-toggle-row">
                    <div>
                      <div className="vega-acct-row-title">
                        {provider.displayName || provider.providerValue}
                      </div>
                      <div className="vega-acct-row-sub">
                        Source: {provider.sourceRef}
                        {provider.versionHint ? ` · v${provider.versionHint}` : ''}
                      </div>
                    </div>
                    <Switch
                      checked={selectedProviderIds.has(provider.recordId)}
                      onCheckedChange={(checked) => {
                        setSelectedProviderIds((prev) => {
                          const next = new Set(prev);
                          if (checked) next.add(provider.recordId);
                          else next.delete(provider.recordId);
                          return next;
                        });
                      }}
                    />
                  </div>
                ))}
              </>
            )}

            {missingSources.length === 0 && missingProviders.length === 0 && (
              <p className="vega-acct-muted">
                All synced sources and providers are already present on this device.
              </p>
            )}
          </div>

          <div className="vega-acct-dialog-actions">
            <Dialog.Close asChild>
              <button type="button" className="vega-acct-btn secondary" disabled={restoring}>
                Close
              </button>
            </Dialog.Close>
            <button
              type="button"
              className="vega-acct-btn primary"
              onClick={handleRestore}
              disabled={
                restoring || (selectedSourceIds.size === 0 && selectedProviderIds.size === 0)
              }
            >
              {restoring ? 'Restoring…' : 'Restore selected'}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

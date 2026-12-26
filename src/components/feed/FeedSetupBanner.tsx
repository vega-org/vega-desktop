import React from 'react';
import { useNavigate } from 'react-router-dom';
import { resolveLocalFeedDependencies } from '../../lib/account/categoryAdapters';
import { useAccountSyncStore } from '../../lib/account/syncStateStore';
import { supportsTrackerAccounts } from '../../lib/tracking/trackerAccounts';
import type { FeedCatalog } from '../../lib/feed/feedTypes';
import '../account/AccountSyncSettings.css';

interface FeedSetupBannerProps {
  catalogs: readonly FeedCatalog[];
}

export const FeedSetupBanner: React.FC<FeedSetupBannerProps> = ({ catalogs }) => {
  const navigate = useNavigate();
  const pendingInventory = useAccountSyncStore((s) => s.pendingProviderInventory);
  const trackerSupported = supportsTrackerAccounts();

  const missingDeps = React.useMemo(() => {
    const resolved = resolveLocalFeedDependencies(catalogs);
    return resolved.filter((entry) => {
      if (entry.status === 'ready') return false;
      if (!trackerSupported && entry.status === 'account_disconnected') return false;
      return true;
    });
  }, [catalogs, trackerSupported]);

  if (missingDeps.length === 0) return null;

  const missingProviderCount = missingDeps.filter(
    (d) => d.status === 'provider_missing' || d.status === 'provider_disabled',
  ).length;
  const hasTrackerIssue = missingDeps.some((d) => d.status === 'account_disconnected');
  const hasPendingRestore =
    pendingInventory.sources.some((s) => !s.alreadyConfigured) ||
    pendingInventory.providers.some((p) => !p.alreadyInstalled);

  return (
    <div className="vega-acct-feed-banner">
      <div>
        <div className="vega-acct-row-title">
          {missingDeps.length} Feed catalog{missingDeps.length === 1 ? '' : 's'} need setup
        </div>
        <div className="vega-acct-row-sub">
          {missingProviderCount > 0
            ? 'Some synced catalogs depend on providers that are not installed or enabled on this device.'
            : hasTrackerIssue
              ? 'Some synced catalogs reference a disconnected tracker account.'
              : 'Some synced catalogs reference a library collection or imported list not on this device.'}
        </div>
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        {hasPendingRestore && (
          <button
            type="button"
            className="vega-acct-btn primary small"
            onClick={() => navigate('/settings/account')}
          >
            Review synced providers
          </button>
        )}
        {missingProviderCount > 0 ? (
          <button
            type="button"
            className="vega-acct-btn secondary small"
            onClick={() => navigate('/extensions')}
          >
            Open Extensions
          </button>
        ) : hasTrackerIssue && trackerSupported ? (
          <button
            type="button"
            className="vega-acct-btn secondary small"
            onClick={() => navigate('/settings/tracking')}
          >
            Open Tracking
          </button>
        ) : null}
      </div>
    </div>
  );
};

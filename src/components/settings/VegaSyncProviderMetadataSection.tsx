import React, { useCallback, useEffect, useState } from "react";
import { LuPackage as Package } from "react-icons/lu";
import { createDesktopSyncRepository, type ProviderStateRecord } from "../../lib/sync/v2";

interface Props {
  enabled: boolean;
}

export const VegaSyncProviderMetadataSection: React.FC<Props> = ({ enabled }) => {
  const [rows, setRows] = useState<ProviderStateRecord[]>([]);

  const loadRows = useCallback(async () => {
    if (!enabled) {
      setRows([]);
      return;
    }
    try {
      const repo = createDesktopSyncRepository();
      setRows(await repo.readProviderStates());
    } catch {
      setRows([]);
    }
  }, [enabled]);

  useEffect(() => {
    void loadRows();
  }, [loadRows]);

  if (!enabled) return null;

  return (
    <section className="settings-group">
      <h2>
        <Package /> Synced Provider Status (Read-only)
      </h2>
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-info">
            <h3 className="label-lg">Advisory metadata only</h3>
            <p className="body-md text-muted">
              Shows author, provider ID, and installed status from paired devices. Vega Sync never
              adds sources or installs or uninstalls providers automatically.
            </p>
          </div>
        </div>
        {rows.length === 0 ? (
          <>
            <div className="settings-divider" />
            <div className="settings-row">
              <div className="settings-info">
                <p className="body-md text-muted">No provider metadata synced yet.</p>
              </div>
            </div>
          </>
        ) : (
          rows.map((row) => (
            <React.Fragment key={`${row.sourceAuthor}::${row.providerValue}`}>
              <div className="settings-divider" />
              <div className="settings-row">
                <div className="settings-info">
                  <h3 className="label-lg">{row.providerValue}</h3>
                  <p className="body-md text-muted">Author: {row.sourceAuthor}</p>
                </div>
                <span className="body-sm text-muted">
                  {row.installed ? "Installed on peer" : "Uninstalled on peer"}
                </span>
              </div>
            </React.Fragment>
          ))
        )}
      </div>
    </section>
  );
};

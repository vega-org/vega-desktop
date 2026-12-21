import { useEffect, useState } from "react";
import { LuPlay } from "react-icons/lu";
import { serviceName, type Connections } from "../../lib/tracking/manualTracking";
import {
  alwaysConfirm,
  automaticEnabled,
  autoUpdateToast,
  confirmGuesses,
  markEarlier,
  requireOptIn,
  setAlwaysConfirm,
  setAutomaticEnabled,
  setAutoUpdateToast,
  setConfirmGuesses,
  setMarkEarlier,
  setRequireOptIn,
  subscribeTrackingPreferences,
} from "../../lib/tracking/preferences";
import { TRACKER_SERVICES } from "../../lib/tracking/trackerAuth";
import { Switch } from "../ui/switch";

function PlaybackSwitch({ title, description, enabled, disabled, onChange }: {
  title: string; description?: string; enabled: boolean; disabled?: boolean; onChange: (value: boolean) => void;
}) {
  return (
    <div className="settings-row">
      <div className="settings-info">
        <h3 className="label-lg">{title}</h3>
        {description && <p className="body-md text-muted">{description}</p>}
      </div>
      <Switch aria-label={title} checked={enabled} disabled={disabled} onCheckedChange={onChange} />
    </div>
  );
}

export function PlaybackTrackingPreferences({ accounts }: { accounts: Connections }) {
  const [, setVersion] = useState(0);

  useEffect(() => subscribeTrackingPreferences(() => setVersion(v => v + 1)), []);

  const connected = TRACKER_SERVICES.filter(({ id }) => Boolean(accounts[id]));
  if (!connected.length) return null;

  return (
    <section className="settings-group">
      <h2><LuPlay size={20} /> Playback tracking</h2>
      <div className="settings-card">
        <PlaybackSwitch
          title="Show toast on automatic update"
          description="Show a notification when Vega automatically updates a tracker."
          enabled={autoUpdateToast()}
          onChange={setAutoUpdateToast}
        />
      </div>
      {connected.map(({ id }) => {
        const connection = accounts[id]!;
        const auto = automaticEnabled(id, connection.name);
        const name = serviceName(id);
        return (
          <div key={id} className="settings-card" style={{ marginTop: 12 }}>
            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">{name}</h3>
                <p className="body-md text-muted">@{connection.name}</p>
              </div>
            </div>
            <PlaybackSwitch
              title={`Automatic tracking on ${name}`}
              description="Scrobble and mark episodes watched during playback."
              enabled={auto}
              onChange={value => setAutomaticEnabled(id, connection.name, value)}
            />
            <PlaybackSwitch
              title="Require per-title opt-in"
              description="Only track titles where automatic tracking is enabled on the Info page."
              enabled={requireOptIn(id, connection.name)}
              disabled={!auto}
              onChange={value => setRequireOptIn(id, connection.name, value)}
            />
            <PlaybackSwitch
              title="Confirm guessed episodes"
              description="Ask before updating episodes inferred from titles."
              enabled={confirmGuesses(id, connection.name)}
              disabled={!auto}
              onChange={value => setConfirmGuesses(id, connection.name, value)}
            />
            <PlaybackSwitch
              title="Always confirm episodes"
              description="Ask before every automatic update, even when episode numbers are exact."
              enabled={alwaysConfirm(id, connection.name)}
              disabled={!auto}
              onChange={value => setAlwaysConfirm(id, connection.name, value)}
            />
            {id === "trakt" && (
              <PlaybackSwitch
                title="Mark earlier episodes"
                description="Also mark earlier unwatched regular episodes on Trakt."
                enabled={markEarlier(id, connection.name)}
                disabled={!auto}
                onChange={value => setMarkEarlier(id, connection.name, value)}
              />
            )}
          </div>
        );
      })}
    </section>
  );
}

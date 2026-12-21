import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { LuListChecks, LuMap } from "react-icons/lu";
import {
  animeCombined, animeOnly, animeServices, setAnimeCombined, setAnimeOnly, serviceName, trackingConnections,
  type Connections,
} from "../../lib/tracking/manualTracking";
import {
  alwaysConfirm, automaticEnabled, confirmGuesses, requireOptIn, setAlwaysConfirm, setAutomaticEnabled,
  setConfirmGuesses, setRequireOptIn, subscribeTrackingPreferences,
} from "../../lib/tracking/preferences";
import type { TrackerId } from "../../lib/tracking/trackerAuth";
import {
  clearMappings, mappingEnabled, mappingStatus, mappingUpdates, refreshMappings,
  setMappingEnabled, setMappingUpdates, type MappingStatus,
} from "../../lib/tracking/mappings";
import { FocusableButton } from "../layout/FocusableButton";
import { Switch } from "../ui/switch";
import { PlaybackTrackingPreferences } from "./PlaybackTrackingPreferences";

function TrackingSwitch({ title, description, enabled, disabled, onChange }: {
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

/** Shared settings for MAL and AniList once they are combined. Each switch writes both accounts. */
function CombinedAnimeSettings({ accounts, onChange }: { accounts: Connections; onChange: () => void }) {
  const [, setVersion] = useState(0);
  useEffect(() => subscribeTrackingPreferences(() => setVersion(version => version + 1)), []);
  const pair = animeServices.flatMap(service => accounts[service] ? [{ service, name: accounts[service]!.name }] : []);
  const every = (read: (service: TrackerId, name: string) => boolean) => pair.every(({ service, name }) => read(service, name));
  const writeBoth = (write: (service: TrackerId, name: string, value: boolean) => void) => (value: boolean) => {
    for (const { service, name } of pair) write(service, name, value);
    onChange();
  };
  const auto = every(automaticEnabled);
  return (
    <>
      <TrackingSwitch title="Only show tracking for anime"
        description="Show MAL & AniList for anime identified by providers or episode mappings."
        enabled={animeServices.every(service => animeOnly(service))}
        onChange={value => {
          for (const service of animeServices) setAnimeOnly(service, value);
          onChange();
        }} />
      <TrackingSwitch title="Automatic tracking" description="Update MAL & AniList automatically during playback."
        enabled={auto} onChange={writeBoth(setAutomaticEnabled)} />
      <TrackingSwitch title="Require per-title opt-in" description="Only track titles you enable on their Info page."
        enabled={every(requireOptIn)} disabled={!auto} onChange={writeBoth(setRequireOptIn)} />
      <TrackingSwitch title="Confirm guessed episodes" description="Ask before updating episodes inferred from titles."
        enabled={every(confirmGuesses)} disabled={!auto} onChange={writeBoth(setConfirmGuesses)} />
      <TrackingSwitch title="Always confirm episodes"
        description="Ask before every automatic update, even when episode numbers are exact."
        enabled={every(alwaysConfirm)} disabled={!auto} onChange={writeBoth(setAlwaysConfirm)} />
    </>
  );
}

export function TrackingPreferences({ accountVersion }: { accountVersion: number }) {
  const { data: accounts } = useQuery({
    queryKey: ["tracking-preferences-accounts", accountVersion],
    queryFn: trackingConnections,
    refetchOnWindowFocus: false,
    gcTime: 0,
    retry: false,
  });
  const hasAnime = Boolean(accounts?.anilist || accounts?.myanimelist);
  const [, setPreferenceVersion] = useState(0);
  const [enabled, setEnabled] = useState(mappingEnabled);
  const [autoUpdate, setAutoUpdate] = useState(mappingUpdates);
  const [cache, setCache] = useState<MappingStatus | null>();
  const [pending, setPending] = useState<"refresh" | "clear">();
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    const task = enabled && autoUpdate && hasAnime ? refreshMappings() : mappingStatus();
    void task.then(status => { if (active) setCache(status); }).catch(() => {
      void mappingStatus().then(status => { if (active) setCache(status); }).catch(() => {});
    });
    return () => { active = false; };
  }, [enabled, autoUpdate, hasAnime]);

  const run = async (action: "refresh" | "clear") => {
    if (pending) return;
    setPending(action);
    setError("");
    try {
      if (action === "refresh") setCache(await refreshMappings(true));
      else {
        await clearMappings();
        setCache(null);
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not update the anime mapping cache.");
    } finally {
      setPending(undefined);
    }
  };

  const connectedPair = Boolean(accounts?.myanimelist && accounts?.anilist);
  const combined = Boolean(accounts && animeCombined(accounts));
  return (
    <>
      {accounts && hasAnime && (
        <section className="settings-group">
          <h2><LuListChecks size={20} /> Anime tracking</h2>
          <div className="settings-card">
            {connectedPair && (
              <TrackingSwitch title="Combine MAL & AniList" description="Match once and update both lists with shared tracking settings."
                enabled={combined} onChange={value => {
                  setAnimeCombined(accounts, value);
                  setPreferenceVersion(version => version + 1);
                }} />
            )}
            {combined ? (
              <CombinedAnimeSettings accounts={accounts} onChange={() => setPreferenceVersion(version => version + 1)} />
            ) : animeServices.filter(service => accounts[service]).map(service => (
              <TrackingSwitch key={service} title={`Only show ${serviceName(service)} for anime`}
                enabled={animeOnly(service)} onChange={value => {
                  setAnimeOnly(service, value);
                  setPreferenceVersion(version => version + 1);
                }} />
            ))}
          </div>
        </section>
      )}
      {accounts && <PlaybackTrackingPreferences accounts={accounts} combinedAnime={combined} />}
      <section className="settings-group">
        <h2><LuMap size={20} /> Anime episode mapping</h2>
        <div className="settings-card">
          <TrackingSwitch title="Anime episode mapping" description="Match seasons and episodes to AniList and MyAnimeList entries using AniBridge mappings."
            enabled={enabled} disabled={Boolean(pending)} onChange={value => { setMappingEnabled(value); setEnabled(value); }} />
          <TrackingSwitch title="Update mappings automatically" enabled={autoUpdate} disabled={!enabled || Boolean(pending)}
            onChange={value => { setMappingUpdates(value); setAutoUpdate(value); }} />
          <div className="settings-row tracking-account">
            <div className="settings-info">
              <h3 className="label-lg">Mapping database</h3>
              <p className="body-md text-muted">
                {cache ? `${cache.rows.toLocaleString()} mappings · Checked ${new Date(cache.checkedAt).toLocaleDateString()}`
                  : cache === undefined ? "Checking for a saved copy…" : "No downloaded mappings"}
              </p>
              {error && <p className="tracking-error" role="alert">{error}</p>}
            </div>
            <div className="tracking-actions">
              <FocusableButton className="theme-toggle-btn" disabled={!enabled || Boolean(pending)}
                onClick={() => void run("refresh")}>{pending === "refresh" ? "Refreshing…" : "Refresh mappings"}</FocusableButton>
              <FocusableButton className="theme-toggle-btn" disabled={Boolean(pending)}
                onClick={() => void run("clear")}>{pending === "clear" ? "Clearing…" : "Clear mappings"}</FocusableButton>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}

import { useEffect, useState } from "react";
import { LuRadio } from "react-icons/lu";
import {
  clearDiscordPresence,
  isDiscordPresenceSupported,
  setExploringPresence,
} from "../../lib/discord/discordPresence";
import { settingsStorage } from "../../lib/storage";
import { Switch } from "../ui/switch";

export function DiscordPresenceSection() {
  const [enabled, setEnabled] = useState(() => settingsStorage.isDiscordPresenceEnabled());
  const [details, setDetails] = useState(() => settingsStorage.isDiscordPresenceDetailsEnabled());

  useEffect(() => {
    const sync = () => {
      setEnabled(settingsStorage.isDiscordPresenceEnabled());
      setDetails(settingsStorage.isDiscordPresenceDetailsEnabled());
    };
    window.addEventListener("vega-discord-settings-change", sync);
    return () => window.removeEventListener("vega-discord-settings-change", sync);
  }, []);

  if (!isDiscordPresenceSupported()) return null;

  return (
    <section className="settings-group">
      <h2><LuRadio size={20} /> Discord Rich Presence</h2>
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-info">
            <h3 className="label-lg">Discord activity</h3>
            <p className="body-md text-muted">
              Show Exploring or what you are watching on Discord. Titles from NSFW providers are never shared.
            </p>
          </div>
          <Switch
            aria-label="Discord activity"
            checked={enabled}
            onCheckedChange={value => {
              setEnabled(value);
              settingsStorage.setDiscordPresenceEnabled(value);
              if (value) void setExploringPresence();
              else void clearDiscordPresence();
            }}
          />
        </div>
        {enabled && (
          <>
            <div className="settings-divider" />
            <div className="settings-row">
              <div className="settings-info">
                <h3 className="label-lg">Show what I&apos;m watching</h3>
                <p className="body-md text-muted">
                  Share the title, episode, poster, and playback progress
                </p>
              </div>
              <Switch
                aria-label="Show what I'm watching"
                checked={details}
                onCheckedChange={value => {
                  setDetails(value);
                  settingsStorage.setDiscordPresenceDetailsEnabled(value);
                }}
              />
            </div>
          </>
        )}
      </div>
    </section>
  );
}

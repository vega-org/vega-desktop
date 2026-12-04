import React, { useState, useEffect } from "react";
import {isTauriRuntime} from "../../platform/host";
import { settingsStorage } from "../../lib/storage";
import type { PlayerEngineKind } from "../../lib/storage/SettingsStorage";
import type {
  PlayerControlAlignment,
  PlayerControlLabels,
  PlayerControlStyle,
} from "../../lib/player/controlStyle";
import { open } from "@tauri-apps/plugin-dialog";
import { LuFolderOpen as FolderOpen } from "react-icons/lu";
import { FocusableButton } from "../layout/FocusableButton";
import { Switch } from "../ui/switch";
import { FocusableSlider } from "./SubtitleSettings";

export const PlayerSettings: React.FC = () => {
  const [showSeekButtons, setShowSeekButtons] = useState<boolean>(true);
  const [showEpisodeSidebarButton, setShowEpisodeSidebarButton] =
    useState<boolean>(true);
  const [watchedPercent, setWatchedPercent] = useState<number>(() =>
    settingsStorage.getWatchedPercent(),
  );
  const [controlStyle, setControlStyle] = useState<PlayerControlStyle>(() =>
    settingsStorage.getPlayerControlStyle(),
  );
  const updateControlStyle = (patch: Partial<PlayerControlStyle>) => {
    const next = { ...controlStyle, ...patch };
    settingsStorage.setPlayerControlStyle(next);
    setControlStyle(settingsStorage.getPlayerControlStyle());
  };
  const [hwAccelEnabled, setHwAccelEnabled] = useState<boolean>(false);
  const [externalPlayerEnabled, setExternalPlayerEnabled] = useState(false);
  const [vlcEnabled, setVlcEnabled] = useState(false);
  const [vlcPath, setVlcPath] = useState("");
  const [playerEngine, setPlayerEngine] = useState<PlayerEngineKind>(() =>
    settingsStorage.getPlayerEngine(),
  );
  const mpvSupported = settingsStorage.isMpvEngineSupported();

  const isAndroid = navigator.userAgent.toLowerCase().includes("android");

  useEffect(() => {
    setShowSeekButtons(!settingsStorage.hideSeekButtons());
    setShowEpisodeSidebarButton(settingsStorage.showPlayerEpisodeSidebar());
    setHwAccelEnabled(settingsStorage.isHardwareAccelerationEnabled());
    setExternalPlayerEnabled(settingsStorage.isExternalPlayerEnabled());
    setVlcEnabled(settingsStorage.isVlcEnabled());
    setVlcPath(settingsStorage.getVlcPath());
  }, []);

  const handleToggleSeekButtons = (enabled: boolean) => {
    setShowSeekButtons(enabled);
    settingsStorage.setHideSeekButtons(!enabled);
  };

  const handleToggleEpisodeSidebarButton = (enabled: boolean) => {
    setShowEpisodeSidebarButton(enabled);
    settingsStorage.setShowPlayerEpisodeSidebar(enabled);
  };

  const handleSelectEngine = (engine: PlayerEngineKind) => {
    setPlayerEngine(engine);
    settingsStorage.setPlayerEngine(engine);
  };

  const handleToggleHwAccel = () => {
    const nextState = !hwAccelEnabled;
    setHwAccelEnabled(nextState);
    settingsStorage.setHardwareAccelerationEnabled(nextState);
  };

  const handleChangeVlcPath = async () => {
    try {
      const selected = await open({
        directory: false,
        multiple: false,
        filters: navigator.userAgent.toLowerCase().includes("windows")
          ? [{ name: "VLC executable", extensions: ["exe"] }]
          : undefined,
      });
      if (selected && typeof selected === "string") {
        setVlcPath(selected);
        settingsStorage.setVlcPath(selected);
      }
    } catch (err) {
      console.error("Failed to select VLC executable:", err);
    }
  };

  const handleResetVlcPath = () => {
    settingsStorage.resetVlcPath();
    setVlcPath(settingsStorage.getVlcPath());
  };

  const handleToggleVlc = (enabled: boolean) => {
    setVlcEnabled(enabled);
    settingsStorage.setVlcEnabled(enabled);
  };

  const handleToggleExternalPlayer = (enabled: boolean) => {
    setExternalPlayerEnabled(enabled);
    settingsStorage.setExternalPlayerEnabled(enabled);
  };

  return (
    <div className="player-settings">
      {/* Player Seek Buttons */}
      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Seek Buttons</h3>
          <p className="body-md text-muted">
            Show 10-second rewind and forward buttons in the player
          </p>
        </div>
        <Switch
          checked={showSeekButtons}
          onCheckedChange={handleToggleSeekButtons}
          aria-label="Show player seek buttons"
        />
      </div>

      <div className="settings-divider" />

      {/* Episode Sidebar Button */}
      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Episode List Button</h3>
          <p className="body-md text-muted">
            Show button on the right edge to quickly open the episode list sidebar
          </p>
        </div>
        <Switch
          checked={showEpisodeSidebarButton}
          onCheckedChange={handleToggleEpisodeSidebarButton}
          aria-label="Show player episode list button"
        />
      </div>

      <div className="settings-divider" />

      {/* Mark as watched at */}
      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Mark as watched at</h3>
          <p className="body-md text-muted">
            Episodes past this point count as watched and Resume moves to the next one
          </p>
        </div>
        <div className="slider-control">
          <FocusableSlider
            min={50}
            max={95}
            step={5}
            value={watchedPercent}
            aria-label="Mark as watched percent"
            onChange={(event: { target: { value: string | number } }) => {
              const next = Number(event.target.value);
              settingsStorage.setWatchedPercent(next);
              setWatchedPercent(settingsStorage.getWatchedPercent());
            }}
          />
          <span className="slider-value">{watchedPercent}%</span>
        </div>
      </div>

      <div className="settings-divider" />

      {/* Split Bottom Controls */}
      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Split Player Control Row</h3>
          <p className="body-md text-muted">
            Group bottom player actions into left and right clusters
          </p>
        </div>
        <Switch
          checked={controlStyle.splitBottomBar}
          onCheckedChange={(splitBottomBar) =>
            updateControlStyle({ splitBottomBar })
          }
          aria-label="Split player control row"
        />
      </div>

      <div className="settings-divider" />

      {/* Bottom Controls Alignment */}
      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Player Controls Alignment</h3>
          <p className="body-md text-muted">
            Arrange how bottom controls align across the player bar
          </p>
        </div>
        <div className="theme-toggle-group">
          {(
            [
              ["distributed", "Split"],
              ["center", "Center"],
              ["left", "Left"],
              ["right", "Right"],
            ] as Array<[PlayerControlAlignment, string]>
          ).map(([value, label]) => (
            <FocusableButton
              key={value}
              className={`theme-toggle-btn ${controlStyle.alignment === value ? "active" : ""}`}
              onClick={() => updateControlStyle({ alignment: value })}
            >
              {label}
            </FocusableButton>
          ))}
        </div>
      </div>

      <div className="settings-divider" />

      {/* Bottom Left Control Labels */}
      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">
            {controlStyle.splitBottomBar
              ? "Left Controls Labels"
              : "Control Labels"}
          </h3>
          <p className="body-md text-muted">
            Choose full text, compact labels, or icon-only buttons
          </p>
        </div>
        <div className="theme-toggle-group">
          {(
            [
              ["full", "Full"],
              ["short", "Short"],
              ["hidden", "Hidden"],
            ] as Array<[PlayerControlLabels, string]>
          ).map(([value, label]) => (
            <FocusableButton
              key={value}
              className={`theme-toggle-btn ${controlStyle.labels === value ? "active" : ""}`}
              onClick={() => updateControlStyle({ labels: value })}
            >
              {label}
            </FocusableButton>
          ))}
        </div>
      </div>

      {controlStyle.splitBottomBar && (
        <>
          <div className="settings-divider" />
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Right Controls Labels</h3>
              <p className="body-md text-muted">
                Separate label style for the right-side player controls
              </p>
            </div>
            <div className="theme-toggle-group">
              {(
                [
                  ["full", "Full"],
                  ["short", "Short"],
                  ["hidden", "Hidden"],
                ] as Array<[PlayerControlLabels, string]>
              ).map(([value, label]) => (
                <FocusableButton
                  key={value}
                  className={`theme-toggle-btn ${controlStyle.rightLabels === value ? "active" : ""}`}
                  onClick={() => updateControlStyle({ rightLabels: value })}
                >
                  {label}
                </FocusableButton>
              ))}
            </div>
          </div>
        </>
      )}

      <div className="settings-divider" />

      {!import.meta.env.VITE_TV_HOST && (
        <>
          {/* Playback engines share the desktop controls. */}
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Player Engine</h3>
              <p className="body-md text-muted">
                {playerEngine === "mpv"
                  ? "mpv: plays HEVC, 4K and HDR with GPU decoding and low CPU use."
                  : playerEngine === "libmedia" ? "Libmedia: MKV, MP4 and HLS playback in the desktop player." : "Built-in: browser video with FFmpeg conversion for unsupported formats."}{" "}
                Applies the next time the player opens.
              </p>
            </div>
            <div className="theme-toggle-group">
              {isTauriRuntime() && <FocusableButton
                className={`theme-toggle-btn ${playerEngine === "builtin" ? "active" : ""}`}
                onClick={() => handleSelectEngine("builtin")}
              >
                Built-in
              </FocusableButton>}
              <FocusableButton className={`theme-toggle-btn ${playerEngine === "libmedia" ? "active" : ""}`} onClick={() => handleSelectEngine("libmedia")}>Libmedia</FocusableButton>
              {mpvSupported && <FocusableButton
                className={`theme-toggle-btn ${playerEngine === "mpv" ? "active" : ""}`}
                onClick={() => handleSelectEngine("mpv")}
              >
                mpv
              </FocusableButton>}
            </div>
          </div>

          <div className="settings-divider" />
        </>
      )}

      {playerEngine === "mpv" && (
        <>
          {/* Hardware Acceleration (mpv only) */}
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Hardware Acceleration</h3>
              <p className="body-md text-muted">
                Use GPU to decode video. Turn off if you experience playback issues.
              </p>
            </div>
            <Switch
              checked={hwAccelEnabled}
              onCheckedChange={() => handleToggleHwAccel()}
              aria-label="Enable hardware acceleration"
            />
          </div>

          <div className="settings-divider" />
        </>
      )}

      {/* External Player / VLC */}
      {isTauriRuntime() && (isAndroid ? (
        <div className="settings-row">
          <div className="settings-info">
            <h3 className="label-lg">External Player</h3>
            <p className="body-md text-muted">
              Show Android&apos;s app chooser for network streams instead of
              playing them inside Vega.
            </p>
          </div>
          <Switch
            checked={externalPlayerEnabled}
            onCheckedChange={handleToggleExternalPlayer}
            aria-label="Use an external player"
          />
        </div>
      ) : (
        <>
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">VLC Player</h3>
              <p className="body-md text-muted">
                Open the selected server directly in VLC instead of Vega&apos;s
                player.
              </p>
            </div>
            <Switch
              checked={vlcEnabled}
              onCheckedChange={handleToggleVlc}
              aria-label="Use VLC as the external player"
            />
          </div>
          {vlcEnabled && (
            <>
              <div className="settings-divider" />
              <div className="settings-row">
                <div className="settings-info">
                  <h3 className="label-lg">VLC Path</h3>
                  <p
                    className="body-md text-muted"
                    style={{ wordBreak: "break-all" }}
                  >
                    {vlcPath}
                  </p>
                </div>
                <div style={{ display: "flex", gap: "8px" }}>
                  <FocusableButton
                    className="theme-toggle-btn active"
                    onClick={handleChangeVlcPath}
                  >
                    <FolderOpen size={16} /> Change
                  </FocusableButton>
                  {vlcPath !== settingsStorage.getDefaultVlcPath() && (
                    <FocusableButton
                      className="theme-toggle-btn"
                      onClick={handleResetVlcPath}
                    >
                      Reset
                    </FocusableButton>
                  )}
                </div>
              </div>
            </>
          )}
        </>
      ))}
    </div>
  );
};

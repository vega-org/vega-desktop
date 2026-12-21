import React, { useState, useEffect } from "react";
import { isTauriRuntime } from "../../platform/host";
import { settingsStorage } from "../../lib/storage";
import type { PlayerEngineKind } from "../../lib/storage/SettingsStorage";
import type {
  PlayerControlAlignment,
  PlayerControlLabels,
  PlayerControlStyle,
} from "../../lib/player/controlStyle";
import {
  CONTROL_OPACITY_MAX,
  CONTROL_OPACITY_MIN,
} from "../../lib/player/controlStyle";
import { open } from "@tauri-apps/plugin-dialog";
import {
  LuFolderOpen as FolderOpen,
  LuPlay as Play,
  LuSlidersHorizontal as Sliders,
  LuExternalLink as ExternalLink,
  LuSun as Sun,
  LuMagnet as Magnet,
} from "react-icons/lu";
import { syncTorrentConfig } from "../../lib/services/torrentStreamService";
import {
  startTorrentPolling,
  useDownloadStore,
} from "../../lib/zustand/downloadStore";
import { FocusableButton } from "../layout/FocusableButton";
import { Switch } from "../ui/switch";
import { FocusableSlider } from "./SubtitleSettings";

export const PlayerEngineSettings: React.FC = () => {
  const [hwAccelEnabled, setHwAccelEnabled] = useState<boolean>(() =>
    settingsStorage.isHardwareAccelerationEnabled(),
  );
  const [playerEngine, setPlayerEngine] = useState<PlayerEngineKind>(() =>
    settingsStorage.getPlayerEngine(),
  );
  const mpvSupported = settingsStorage.isMpvEngineSupported();

  if (import.meta.env.VITE_TV_HOST) {
    return null;
  }

  const handleSelectEngine = (engine: PlayerEngineKind) => {
    setPlayerEngine(engine);
    settingsStorage.setPlayerEngine(engine);
  };

  const handleToggleHwAccel = () => {
    const nextState = !hwAccelEnabled;
    setHwAccelEnabled(nextState);
    settingsStorage.setHardwareAccelerationEnabled(nextState);
  };

  return (
    <>
      {/* Playback engines share the desktop controls. */}
      <div className="settings-row">
        <div className="settings-info">
          <h3 className="label-lg">Player Engine</h3>
          <p className="body-md text-muted">
            {playerEngine === "mpv"
              ? "mpv: plays HEVC, 4K and HDR with GPU decoding and low CPU use."
              : playerEngine === "libmedia"
                ? "Libmedia: MKV, MP4 and HLS playback in the desktop player."
                : "Built-in: browser video with FFmpeg conversion for unsupported formats."}{" "}
            Applies the next time the player opens.
          </p>
        </div>
        <div className="theme-toggle-group">
          {isTauriRuntime() && (
            <FocusableButton
              className={`theme-toggle-btn ${playerEngine === "builtin" ? "active" : ""}`}
              onClick={() => handleSelectEngine("builtin")}
            >
              Built-in
            </FocusableButton>
          )}
          <FocusableButton
            className={`theme-toggle-btn ${playerEngine === "libmedia" ? "active" : ""}`}
            onClick={() => handleSelectEngine("libmedia")}
          >
            Libmedia
          </FocusableButton>
          {mpvSupported && (
            <FocusableButton
              className={`theme-toggle-btn ${playerEngine === "mpv" ? "active" : ""}`}
              onClick={() => handleSelectEngine("mpv")}
            >
              mpv
            </FocusableButton>
          )}
        </div>
      </div>

      {playerEngine === "mpv" && (
        <>
          <div className="settings-divider" />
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
        </>
      )}
    </>
  );
};

export const PlayerControlsSettings: React.FC = () => {
  const [showSeekButtons, setShowSeekButtons] = useState<boolean>(() =>
    !settingsStorage.hideSeekButtons(),
  );
  const [showEpisodeSidebarButton, setShowEpisodeSidebarButton] =
    useState<boolean>(() => settingsStorage.showPlayerEpisodeSidebar());
  const [watchedPercent, setWatchedPercent] = useState<number>(() =>
    settingsStorage.getWatchedPercent(),
  );
  const [controlStyle, setControlStyle] = useState<PlayerControlStyle>(() =>
    settingsStorage.getPlayerControlStyle(),
  );
  const [externalPlayerEnabled, setExternalPlayerEnabled] = useState<boolean>(() =>
    settingsStorage.isExternalPlayerEnabled(),
  );
  const [vlcEnabled, setVlcEnabled] = useState<boolean>(() =>
    settingsStorage.isVlcEnabled(),
  );
  const [vlcPath, setVlcPath] = useState<string>(() =>
    settingsStorage.getVlcPath(),
  );
  const [ambientEnabled, setAmbientEnabled] = useState<boolean>(() =>
    settingsStorage.isAmbientVideoEnabled(),
  );
  const [ambientIntensity, setAmbientIntensity] = useState<number>(() =>
    Math.round(settingsStorage.getAmbientIntensity() * 100),
  );
  const [ambientSpread, setAmbientSpread] = useState<number>(() =>
    Math.round(settingsStorage.getAmbientSpread() * 100),
  );
  const [ambientResponseMs, setAmbientResponseMs] = useState<number>(() =>
    settingsStorage.getAmbientResponseMs(),
  );
  const [torrentEnabled, setTorrentEnabled] = useState<boolean>(() =>
    settingsStorage.isTorrentEnabled(),
  );
  const [torrentSeedingEnabled, setTorrentSeedingEnabled] = useState<boolean>(
    () => settingsStorage.isTorrentSeedingEnabled(),
  );

  const isAndroid = navigator.userAgent.toLowerCase().includes("android");

  useEffect(() => {
    setShowSeekButtons(!settingsStorage.hideSeekButtons());
    setShowEpisodeSidebarButton(settingsStorage.showPlayerEpisodeSidebar());
    setExternalPlayerEnabled(settingsStorage.isExternalPlayerEnabled());
    setVlcEnabled(settingsStorage.isVlcEnabled());
    setVlcPath(settingsStorage.getVlcPath());
    const syncAmbient = () => {
      setAmbientEnabled(settingsStorage.isAmbientVideoEnabled());
      setAmbientIntensity(Math.round(settingsStorage.getAmbientIntensity() * 100));
      setAmbientSpread(Math.round(settingsStorage.getAmbientSpread() * 100));
      setAmbientResponseMs(settingsStorage.getAmbientResponseMs());
    };
    const syncTorrent = () => {
      setTorrentEnabled(settingsStorage.isTorrentEnabled());
      setTorrentSeedingEnabled(settingsStorage.isTorrentSeedingEnabled());
    };
    window.addEventListener("vega-ambient-settings-change", syncAmbient);
    window.addEventListener("vega-torrent-settings-change", syncTorrent);
    return () => {
      window.removeEventListener("vega-ambient-settings-change", syncAmbient);
      window.removeEventListener("vega-torrent-settings-change", syncTorrent);
    };
  }, []);

  const handleToggleTorrentEnabled = (next: boolean) => {
    setTorrentEnabled(next);
    settingsStorage.setTorrentEnabled(next);
    const store = useDownloadStore.getState();
    if (!next) {
      const activeTorrents = Object.values(store.downloads).filter(
        (item) => item.isTorrent && item.status === "downloading",
      );
      void Promise.all(
        activeTorrents.map((item) => store.pauseDownload(item.id)),
      )
        .catch((err) => {
          console.error("Failed to pause active torrent downloads:", err);
        })
        .finally(() => {
          syncTorrentConfig().catch((err) => {
            console.error("Failed to sync torrent config:", err);
          });
        });
    } else {
      syncTorrentConfig()
        .then(() => {
          startTorrentPolling();
          useDownloadStore.getState().scheduleDownloads();
        })
        .catch((err) => {
          console.error("Failed to sync torrent config:", err);
        });
    }
  };

  const handleToggleTorrentSeeding = (next: boolean) => {
    setTorrentSeedingEnabled(next);
    settingsStorage.setTorrentSeedingEnabled(next);
    syncTorrentConfig()
      .then(() => {
        if (!settingsStorage.isTorrentEnabled()) return;
        let requeued = false;
        useDownloadStore.setState((state) => {
          let downloads: typeof state.downloads | null = null;
          for (const [id, current] of Object.entries(state.downloads)) {
            if (current.isTorrent && current.status === "downloading") {
              if (!downloads) downloads = { ...state.downloads };
              downloads[id] = {
                ...current,
                status: "queued",
                torrentInfoHash: undefined,
              };
              requeued = true;
            }
          }
          return downloads ? { downloads } : state;
        });
        if (requeued) {
          startTorrentPolling();
          useDownloadStore.getState().scheduleDownloads();
        }
      })
      .catch((err) => {
        console.error("Failed to sync torrent config:", err);
      });
  };

  const updateControlStyle = (patch: Partial<PlayerControlStyle>) => {
    const next = { ...controlStyle, ...patch };
    settingsStorage.setPlayerControlStyle(next);
    setControlStyle(settingsStorage.getPlayerControlStyle());
  };

  const handleToggleSeekButtons = (enabled: boolean) => {
    setShowSeekButtons(enabled);
    settingsStorage.setHideSeekButtons(!enabled);
  };

  const handleToggleEpisodeSidebarButton = (enabled: boolean) => {
    setShowEpisodeSidebarButton(enabled);
    settingsStorage.setShowPlayerEpisodeSidebar(enabled);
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
    <div className="player-settings settings-subspace-sections">
      <section className="settings-group">
        <h2>
          <Play /> Playback Behavior
        </h2>
        <div className="settings-card">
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
        </div>
      </section>

      <section className="settings-group">
        <h2>
          <Sliders /> Control Bar Layout
        </h2>
        <div className="settings-card">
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
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Controls Opacity</h3>
              <p className="body-md text-muted">
                Adjust transparency of player buttons and timeline
              </p>
            </div>
            <div className="slider-control">
              <FocusableSlider
                min={Math.round(CONTROL_OPACITY_MIN * 100)}
                max={Math.round(CONTROL_OPACITY_MAX * 100)}
                step={5}
                value={Math.round(controlStyle.controlOpacity * 100)}
                aria-label="Controls opacity"
                onChange={(event: { target: { value: string | number } }) =>
                  updateControlStyle({ controlOpacity: Number(event.target.value) / 100 })
                }
              />
              <span className="slider-value">{Math.round(controlStyle.controlOpacity * 100)}%</span>
            </div>
          </div>

          <div className="settings-divider" />
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Controls Backdrop Opacity</h3>
              <p className="body-md text-muted">
                Add a darker backdrop behind the top and bottom control bars
              </p>
            </div>
            <div className="slider-control">
              <FocusableSlider
                min={0}
                max={100}
                step={5}
                value={Math.round(controlStyle.backgroundOpacity * 100)}
                aria-label="Controls backdrop opacity"
                onChange={(event: { target: { value: string | number } }) =>
                  updateControlStyle({ backgroundOpacity: Number(event.target.value) / 100 })
                }
              />
              <span className="slider-value">{Math.round(controlStyle.backgroundOpacity * 100)}%</span>
            </div>
          </div>
        </div>
      </section>

      <section className="settings-group">
        <h2>
          <Sun /> Ambient Lighting
        </h2>
        <div className="settings-card">
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Ambient lighting</h3>
              <p className="body-md text-muted">
                Soft video colors in the black bars around the picture (Built-in
                &amp; mpv players)
              </p>
            </div>
            <Switch
              checked={ambientEnabled}
              onCheckedChange={(next) => {
                setAmbientEnabled(next);
                settingsStorage.setAmbientVideoEnabled(next);
              }}
              aria-label="Enable ambient lighting"
            />
          </div>

          {ambientEnabled && (
            <>
              <div className="settings-divider" />
              <div className="settings-row">
                <div className="settings-info">
                  <h3 className="label-lg">Ambient intensity</h3>
                  <p className="body-md text-muted">
                    Controls brightness of ambient colors in the black bars
                  </p>
                </div>
                <div className="slider-control">
                  <FocusableSlider
                    min={0}
                    max={100}
                    step={5}
                    value={ambientIntensity}
                    aria-label="Ambient intensity"
                    onChange={(event: { target: { value: string | number } }) => {
                      const next = Number(event.target.value);
                      setAmbientIntensity(next);
                      settingsStorage.setAmbientIntensity(next / 100);
                    }}
                  />
                  <span className="slider-value">{ambientIntensity}%</span>
                </div>
              </div>

              <div className="settings-divider" />
              <div className="settings-row">
                <div className="settings-info">
                  <h3 className="label-lg">Ambient spread</h3>
                  <p className="body-md text-muted">
                    Above 100%, the glow retains more color at the screen edges
                  </p>
                </div>
                <div className="slider-control">
                  <FocusableSlider
                    min={10}
                    max={300}
                    step={5}
                    value={ambientSpread}
                    aria-label="Ambient spread"
                    onChange={(event: { target: { value: string | number } }) => {
                      const next = Number(event.target.value);
                      setAmbientSpread(next);
                      settingsStorage.setAmbientSpread(next / 100);
                    }}
                  />
                  <span className="slider-value">{ambientSpread}%</span>
                </div>
              </div>

              <div className="settings-divider" />
              <div className="settings-row">
                <div className="settings-info">
                  <h3 className="label-lg">Ambient responsiveness</h3>
                  <p className="body-md text-muted">
                    Lower values follow the video faster and use more power.
                    Higher values are smoother and use less power. Applies to
                    Built-in player.
                  </p>
                </div>
                <div className="slider-control">
                  <FocusableSlider
                    min={16}
                    max={1000}
                    step={4}
                    value={ambientResponseMs}
                    aria-label="Ambient responsiveness"
                    onChange={(event: { target: { value: string | number } }) => {
                      const next = Number(event.target.value);
                      setAmbientResponseMs(next);
                      settingsStorage.setAmbientResponseMs(next);
                    }}
                  />
                  <span className="slider-value">{ambientResponseMs} ms</span>
                </div>
              </div>
            </>
          )}

          <div className="settings-divider" />
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Controls Opacity</h3>
              <p className="body-md text-muted">
                Adjust transparency of player buttons and timeline
              </p>
            </div>
            <div className="slider-control">
              <FocusableSlider
                min={Math.round(CONTROL_OPACITY_MIN * 100)}
                max={Math.round(CONTROL_OPACITY_MAX * 100)}
                step={5}
                value={Math.round(controlStyle.controlOpacity * 100)}
                aria-label="Controls opacity"
                onChange={(event: { target: { value: string | number } }) =>
                  updateControlStyle({ controlOpacity: Number(event.target.value) / 100 })
                }
              />
              <span className="slider-value">{Math.round(controlStyle.controlOpacity * 100)}%</span>
            </div>
          </div>

          <div className="settings-divider" />
          <div className="settings-row">
            <div className="settings-info">
              <h3 className="label-lg">Controls Backdrop Opacity</h3>
              <p className="body-md text-muted">
                Add a darker backdrop behind the top and bottom control bars
              </p>
            </div>
            <div className="slider-control">
              <FocusableSlider
                min={0}
                max={100}
                step={5}
                value={Math.round(controlStyle.backgroundOpacity * 100)}
                aria-label="Controls backdrop opacity"
                onChange={(event: { target: { value: string | number } }) =>
                  updateControlStyle({ backgroundOpacity: Number(event.target.value) / 100 })
                }
              />
              <span className="slider-value">{Math.round(controlStyle.backgroundOpacity * 100)}%</span>
            </div>
          </div>
        </div>
      </section>

      {isTauriRuntime() && (
        <>
          <section className="settings-group">
            <h2>
              <Magnet /> Torrents (P2P)
            </h2>
            <div className="settings-card">
              <div className="settings-row">
                <div className="settings-info">
                  <h3 className="label-lg">Enable P2P Torrents</h3>
                  <p className="body-md text-muted">
                    Stream and download magnet links &amp; .torrent files using
                    peer-to-peer networking. Exposes your IP address to peers
                    unless you use a system VPN (Cloudflare WARP in Vega does
                    not cover desktop torrents).
                  </p>
                </div>
                <Switch
                  checked={torrentEnabled}
                  onCheckedChange={handleToggleTorrentEnabled}
                  aria-label="Enable P2P Torrents"
                />
              </div>

              <div className="settings-divider" />
              <div className="settings-row">
                <div className="settings-info">
                  <h3 className="label-lg">Allow Torrent Seeding</h3>
                  <p className="body-md text-muted">
                    Upload pieces to other peers while a torrent stream or
                    download is active. Turn off to block uploads.
                  </p>
                </div>
                <Switch
                  checked={torrentSeedingEnabled}
                  onCheckedChange={handleToggleTorrentSeeding}
                  aria-label="Allow Torrent Seeding"
                />
              </div>
            </div>
          </section>

          <section className="settings-group">
            <h2>
              <ExternalLink /> External Player
            </h2>
          <div className="settings-card">
            {isAndroid ? (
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
                      <div className="settings-row-actions">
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
            )}
          </div>
        </section>
        </>
      )}
    </div>
  );
};

export const PlayerSettings = PlayerControlsSettings;

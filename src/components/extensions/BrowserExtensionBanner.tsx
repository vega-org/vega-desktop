import { useEffect, useState } from "react";
import { LuTriangleAlert, LuX } from "react-icons/lu";
import {
  isBrowserExtensionInstalled,
  isTauriRuntime,
  waitForPlatformHost,
} from "../../platform/host";
import { BROWSER_EXTENSION_STORE_URL } from "./BrowserExtensionPrompt";
import "./BrowserExtensionBanner.css";

const DISMISS_STORAGE_KEY = "vega_extension_banner_dismissed";

function readDismissed(): boolean {
  try {
    return localStorage.getItem(DISMISS_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function persistDismissed(value: boolean): void {
  try {
    if (value) localStorage.setItem(DISMISS_STORAGE_KEY, "true");
    else localStorage.removeItem(DISMISS_STORAGE_KEY);
  } catch {
    // Ignore storage errors (e.g. restricted browsing contexts).
  }
}

function isWebExtensionMissing(): boolean {
  return (
    !isTauriRuntime() &&
    !import.meta.env.VITE_TV_HOST &&
    !isBrowserExtensionInstalled()
  );
}

interface BrowserExtensionBannerProps {
  variant?: "top" | "inline";
  dismissible?: boolean;
}

export function BrowserExtensionBanner({
  variant = "top",
  dismissible = true,
}: BrowserExtensionBannerProps = {}) {
  const [missing, setMissing] = useState(isWebExtensionMissing);
  const [dismissed, setDismissed] = useState(() =>
    dismissible ? readDismissed() : false,
  );

  useEffect(() => {
    if (isTauriRuntime() || import.meta.env.VITE_TV_HOST) return;
    let active = true;
    const sync = () => {
      if (!active) return;
      const nextMissing = isWebExtensionMissing();
      setMissing(nextMissing);
      if (!nextMissing) {
        persistDismissed(false);
        setDismissed(false);
      }
    };

    void waitForPlatformHost().then(sync);
    window.addEventListener("vega-platform-host-change", sync);
    window.addEventListener("focus", sync);
    return () => {
      active = false;
      window.removeEventListener("vega-platform-host-change", sync);
      window.removeEventListener("focus", sync);
    };
  }, []);

  if (!missing || (dismissible && dismissed)) {
    return null;
  }

  return (
    <div
      className={`browser-extension-banner${variant === "inline" ? " browser-extension-banner--inline" : ""}`}
      role="status"
    >
      <div className="browser-extension-banner-content">
        <LuTriangleAlert
          size={16}
          className="browser-extension-banner-icon"
          aria-hidden="true"
        />
        <span className="browser-extension-banner-text">
          Vega extension is not installed. Install it for full compatibility.
        </span>
      </div>
      <div className="browser-extension-banner-actions">
        <button
          type="button"
          className="browser-extension-banner-btn"
          onClick={() =>
            window.open(
              BROWSER_EXTENSION_STORE_URL,
              "_blank",
              "noopener,noreferrer",
            )
          }
        >
          Install extension
        </button>
        {dismissible && (
          <button
            type="button"
            className="browser-extension-banner-dismiss"
            aria-label="Dismiss extension warning"
            onClick={() => {
              persistDismissed(true);
              setDismissed(true);
            }}
          >
            <LuX size={15} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}

import { useEffect, useState } from "react";
import { LuTriangleAlert, LuX } from "react-icons/lu";
import {
  isBrowserExtensionInstalled,
  isTauriRuntime,
  waitForPlatformHost,
} from "../../platform/host";
import { BROWSER_EXTENSION_STORE_URL } from "./BrowserExtensionPrompt";
import "./BrowserExtensionBanner.css";

function isWebExtensionMissing(): boolean {
  return (
    !isTauriRuntime() &&
    !import.meta.env.VITE_TV_HOST &&
    !isBrowserExtensionInstalled()
  );
}

export function BrowserExtensionBanner() {
  const [missing, setMissing] = useState(isWebExtensionMissing);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (isTauriRuntime() || import.meta.env.VITE_TV_HOST) return;
    let active = true;
    const sync = () => {
      if (!active) return;
      const nextMissing = isWebExtensionMissing();
      setMissing(nextMissing);
      if (!nextMissing) {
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

  if (!missing || dismissed) {
    return null;
  }

  return (
    <div className="browser-extension-banner" role="status">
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
        <button
          type="button"
          className="browser-extension-banner-dismiss"
          aria-label="Dismiss extension warning"
          onClick={() => setDismissed(true)}
        >
          <LuX size={15} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

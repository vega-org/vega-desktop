import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../platform/host";

const PROVIDER_COOKIE_PREFIX = "vega_provider_cookies:";
const VERIFICATION_IDENTITY_PREFIX = "vega_verification_identity:";

export const clearWebViewData = async (): Promise<void> => {
  if (isTauriRuntime()) {
    await invoke("clear_webview_data").catch((err) =>
      console.warn("[clearWebViewData] Failed to clear native webview cookies:", err),
    );
  }
  if (typeof localStorage !== "undefined") {
    const keysToDelete: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (
        key &&
        (key.startsWith(PROVIDER_COOKIE_PREFIX) ||
          key.startsWith(VERIFICATION_IDENTITY_PREFIX))
      ) {
        keysToDelete.push(key);
      }
    }
    keysToDelete.forEach((key) => localStorage.removeItem(key));
  }
};

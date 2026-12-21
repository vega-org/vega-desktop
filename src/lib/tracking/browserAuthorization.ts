import { onOpenUrl } from "@tauri-apps/plugin-deep-link";
import { openExternalUrl } from "../../platform/externalLinks";

export type BrowserTracker = "anilist" | "myanimelist";

export function trackerRedirect(service: BrowserTracker): string {
  return `vega://${service}/callback`;
}

export function parseTrackerCallback(
  link: string,
  service: BrowserTracker,
  state: string,
): URLSearchParams | undefined {
  if (link.length > 8192) return;
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return;
  }
  if (
    url.protocol !== "vega:" || url.host !== service || url.pathname !== "/callback" ||
    url.username || url.password
  ) return;

  const tokenCallback = service === "anilist";
  const params = tokenCallback && url.hash
    ? new URLSearchParams(url.hash.slice(1))
    : url.searchParams;
  if (params.getAll("state").length !== 1 || params.get("state") !== state) return;
  if (params.has("error")) return params;
  const field = tokenCallback ? "access_token" : "code";
  if ((tokenCallback && !url.hash) || params.getAll(field).length !== 1 || !params.get(field)) return;
  return params;
}

export function authorizeInBrowser(
  url: string,
  service: BrowserTracker,
  state: string,
  signal: AbortSignal,
): Promise<URLSearchParams> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let stopListening: (() => void) | undefined;
    let finished = false;
    const cancel = () => finish(new DOMException("Sign-in cancelled.", "AbortError"));
    const timer = window.setTimeout(() => finish(new Error("Sign-in timed out. Try again.")), 300_000);

    function finish(result: URLSearchParams | Error) {
      if (finished) return;
      finished = true;
      window.clearTimeout(timer);
      stopListening?.();
      signal.removeEventListener("abort", cancel);
      if (result instanceof Error) reject(result);
      else resolve(result);
    }

    signal.addEventListener("abort", cancel, { once: true });
    // Only callbacks for a live sign-in are accepted. A link that launches a
    // fresh process has no matching state or PKCE verifier in that process.
    void onOpenUrl(links => {
      for (const link of links) {
        const params = parseTrackerCallback(link, service, state);
        if (!params) continue;
        finish(params.has("error") ? new Error("Authorization declined.") : params);
        break;
      }
    }).then(async stop => {
      if (finished) {
        stop();
        return;
      }
      stopListening = stop;
      try {
        await openExternalUrl(url);
      } catch {
        finish(new Error("Unable to open the sign-in page."));
      }
    }).catch(() => finish(new Error("Unable to listen for the sign-in response.")));
  });
}

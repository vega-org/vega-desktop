// Safe to send to another origin: they identify the page/client, not the user.
const CROSS_ORIGIN_HEADERS = new Set(["referer", "origin", "user-agent"]);

/**
 * Headers for fetching a subtitle that belongs to a media source. Same-origin
 * requests get every media header. Cross-origin requests get only Referer,
 * Origin and User-Agent, so cookies and credentials never leak to a third
 * party host.
 */
export function subtitleHeadersForUrl(
  subtitleUrl: string,
  mediaSourceUrl: string | undefined,
  mediaHeaders?: Record<string, string>,
): Record<string, string> | undefined {
  if (!mediaHeaders || Object.keys(mediaHeaders).length === 0 || !mediaSourceUrl) {
    return undefined;
  }
  try {
    const sub = new URL(subtitleUrl);
    const media = new URL(mediaSourceUrl);
    if (!/^https?:$/i.test(sub.protocol) || !/^https?:$/i.test(media.protocol)) {
      return undefined;
    }
    if (sub.origin === media.origin) return { ...mediaHeaders };
    const forwarded: Record<string, string> = {};
    for (const [name, value] of Object.entries(mediaHeaders)) {
      if (CROSS_ORIGIN_HEADERS.has(name.toLowerCase())) forwarded[name] = value;
    }
    return Object.keys(forwarded).length > 0 ? forwarded : undefined;
  } catch {
    return undefined;
  }
}

/** decodeURIComponent, keeping the input when it has a literal "%" (100%.srt). */
function safeDecodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    // Decode the valid escape runs only; a lone "%" stays literal.
    return path.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  }
}

export function normalizeLocalFilePath(rawUrl: string): string {
  if (!/^file:\/\//i.test(rawUrl)) return rawUrl;
  let path: string;
  try {
    path = safeDecodePath(new URL(rawUrl).pathname);
  } catch {
    path = safeDecodePath(rawUrl.replace(/^file:\/\//i, ""));
  }
  return path.replace(/^\/([A-Za-z]:[\\/])/, "$1");
}

export function detectSubtitleExtension(
  source: string,
  title?: string,
  content?: string,
): string {
  const fromSource = /\.(srt|vtt|ass|ssa|ttml)(?:[?#]|$)/i.exec(source)?.[1];
  if (fromSource) return fromSource.toLowerCase();
  const fromTitle = /\.(srt|vtt|ass|ssa|ttml)$/i.exec(title || "")?.[1];
  if (fromTitle) return fromTitle.toLowerCase();
  if (content) {
    const head = content.replace(/^\ufeff/, "").trimStart().slice(0, 512);
    if (/^WEBVTT\b/i.test(head)) return "vtt";
    if (head.includes("[Script Info]") || /^Dialogue:/m.test(head)) return "ass";
    if (/^<\?xml|^<tt[\s>]/i.test(head)) return "ttml";
  }
  return "srt";
}

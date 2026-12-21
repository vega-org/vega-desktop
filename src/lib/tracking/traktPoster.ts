export function traktPoster(media: { ids?: { imdb?: string }; images?: { poster?: string[] } }): string | undefined {
  const poster = media.images?.poster?.[0]?.trim();
  if (poster) {
    const candidate = `https://${poster.replace(/^https?:\/\//i, "")}`;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "https:") return parsed.href;
    } catch {
      // Fall through to metahub poster.
    }
  }
  if (media.ids?.imdb && /^tt\d+$/.test(media.ids.imdb)) {
    return `https://images.metahub.space/poster/small/${media.ids.imdb}/img`;
  }
  return undefined;
}

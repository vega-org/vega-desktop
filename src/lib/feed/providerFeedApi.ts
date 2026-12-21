import {
  externalItemKey,
  type ExternalListItem,
} from "../library/externalListTypes";
import { deduplicatePosts } from "../providers/deduplicatePosts";
import {
  hasProviderCapability,
  isCatalogOnlyProvider,
} from "../providers/providerSources";
import { providerManager } from "../services/ProviderManager";
import { settingsStorage } from "../storage";
import type { ProviderExtension } from "../storage/extensionStorage";
import useContentStore from "../zustand/contentStore";
import {
  effectiveProviderFilters,
  type FeedCatalogFilters,
  type FeedCatalogSource,
  type FeedItem,
  type FeedPageResult,
} from "./feedTypes";

export function providerCatalogError(
  source: Extract<FeedCatalogSource, { kind: "provider-catalog" }>,
  installed: ProviderExtension | undefined,
  hideAdult: boolean,
): string | undefined {
  if (!installed || installed.installed === false || installed.disabled) {
    return `Install or enable ${source.providerName} in Extensions to load this catalog.`;
  }
  if (hideAdult && installed.adult === true) {
    return "This provider is hidden by Content & Privacy settings.";
  }
  if (!hasProviderCapability(installed, "catalog")) {
    return `${installed.display_name || source.providerName} does not provide catalogs.`;
  }
}

export async function fetchProviderCatalogPage(
  source: Extract<FeedCatalogSource, { kind: "provider-catalog" }>,
  page: number,
  signal?: AbortSignal,
  filters?: FeedCatalogFilters,
): Promise<FeedPageResult> {
  const installed = useContentStore
    .getState()
    .installedProviders.find((item) => item.value === source.providerValue);
  const error = providerCatalogError(source, installed, settingsStorage.hideAdultProviders());
  if (error || !installed) throw new Error(error);

  const normalizedFilters = effectiveProviderFilters(source.customFilters, filters);
  const posts = await providerManager.getPosts({
    filter: source.filter,
    page,
    providerValue: source.providerValue,
    filters: normalizedFilters as Record<string, unknown> | undefined,
    signal: signal ?? new AbortController().signal,
  });

  const catalogOnly = Boolean(source.catalogOnly || isCatalogOnlyProvider(installed));
  const seen = new Set<string>();
  const items: FeedItem[] = [];
  for (const post of catalogOnly ? posts : deduplicatePosts(posts)) {
    if (!post?.title) continue;
    const postProvider = post.provider || source.providerValue;
    const kind = post.type === "movie" ? "movie" : "series";
    const remoteId = `${postProvider}:${post.id || post.link || post.title}`;
    const key = catalogOnly
      ? externalItemKey("provider", kind, remoteId)
      : ["provider", postProvider, post.link].join(":");
    if (seen.has(key)) continue;
    seen.add(key);

    const externalItem: ExternalListItem = {
      key,
      service: "provider",
      remoteId,
      kind,
      title: post.title,
      poster: post.image || undefined,
      year: typeof post.year === "number" ? post.year : undefined,
      rating: typeof post.rating === "number" ? post.rating : undefined,
      imdbId: post.ids?.imdb || undefined,
      tmdbId:
        typeof post.ids?.tmdb === "number" && Number.isFinite(post.ids.tmdb)
          ? post.ids.tmdb
          : undefined,
      anilistId:
        typeof post.ids?.anilist === "number" && Number.isFinite(post.ids.anilist)
          ? post.ids.anilist
          : undefined,
      malId:
        typeof post.ids?.mal === "number" && Number.isFinite(post.ids.mal)
          ? post.ids.mal
          : undefined,
      background: post.background || undefined,
      logo: post.logo || undefined,
      description: post.description || undefined,
      genres: Array.isArray(post.genres) ? post.genres : undefined,
      directProvider: !catalogOnly,
      providerValue: postProvider,
      providerName: installed.display_name || source.providerName,
      providerLink: post.link || undefined,
      providerItemId: post.id || undefined,
    };

    if (catalogOnly) {
      items.push({ kind: "external", key, item: externalItem });
    } else {
      items.push({
        kind: "provider",
        key,
        heroItem: externalItem,
        title: post.title,
        poster: externalItem.poster,
        link: post.link,
        provider: postProvider,
        aspectRatio: post.aspectRatio,
        borderRadius: post.borderRadius,
        cornerTag: post.cornerTag || post.tag,
      });
    }
  }

  return {
    items,
    page,
    hasNextPage: items.length > 0,
  };
}

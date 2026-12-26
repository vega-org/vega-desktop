import { mainStorage } from '../storage/StorageService';
import type {
  AliasNamespace,
  EpisodeInput,
  MediaAliasInput,
  MediaBundle,
  MediaItemInput,
  MediaKind,
  SyncOperation,
} from './types';

export interface LocalMediaTitle {
  id: string;
  kind: MediaKind;
  title: string;
  releaseYear: number | null;
  edition: string | null;
  poster?: string | null;
  aliases: MediaAliasInput[];
}

export interface LocalProviderLink {
  titleId: string;
  provider: string;
  link: string;
  poster?: string | null;
  updatedAt: number;
}

interface MediaRegistryData {
  titles: Record<string, LocalMediaTitle>;
  episodes: Record<string, EpisodeInput>;
  providerLinks: Record<string, LocalProviderLink>;
}

const REGISTRY_PREFIX = 'vega_account_media_registry_v1:';
let currentScope = 'guest';

function registryKey(scope: string): string {
  return `${REGISTRY_PREFIX}${scope || 'guest'}`;
}

function readRegistry(scope = currentScope): MediaRegistryData {
  const raw = mainStorage.getObject<Partial<MediaRegistryData>>(registryKey(scope));
  return {
    titles: raw?.titles && typeof raw.titles === 'object' ? raw.titles : {},
    episodes: raw?.episodes && typeof raw.episodes === 'object' ? raw.episodes : {},
    providerLinks:
      raw?.providerLinks && typeof raw.providerLinks === 'object' ? raw.providerLinks : {},
  };
}

function writeRegistry(data: MediaRegistryData, scope = currentScope): void {
  mainStorage.setObject(registryKey(scope), data);
}

export function setMediaRegistryScope(scope: string): void {
  currentScope = scope || 'guest';
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function makeStableTitleId(seed: string): string {
  return `vg_${fnv1aHex(seed)}${fnv1aHex(`${seed}:vega`)}`;
}

function normalizeTitleText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function extractExternalIds(input: {
  imdbId?: string | null;
  tmdbId?: string | number | null;
  anilistId?: string | number | null;
  malId?: string | number | null;
  link?: string | null;
}): Partial<Record<Exclude<AliasNamespace, 'provider'>, string>> {
  const out: Partial<Record<Exclude<AliasNamespace, 'provider'>, string>> = {};
  const imdb = typeof input.imdbId === 'string' ? input.imdbId.trim() : '';
  if (/^tt\d{5,12}$/i.test(imdb)) {
    out.imdb = imdb.toLowerCase();
  } else if (typeof input.link === 'string') {
    const match = input.link.match(/\b(tt\d{5,12})\b/i);
    if (match) out.imdb = match[1].toLowerCase();
  }
  if (input.tmdbId !== undefined && input.tmdbId !== null && String(input.tmdbId).trim()) {
    const cleaned = String(input.tmdbId).trim();
    if (/^\d{1,10}$/.test(cleaned)) out.tmdb = cleaned;
  }
  if (input.anilistId !== undefined && input.anilistId !== null && String(input.anilistId).trim()) {
    const cleaned = String(input.anilistId).trim();
    if (/^\d{1,10}$/.test(cleaned)) out.anilist = cleaned;
  }
  if (input.malId !== undefined && input.malId !== null && String(input.malId).trim()) {
    const cleaned = String(input.malId).trim();
    if (/^\d{1,10}$/.test(cleaned)) out.mal = cleaned;
  }
  return out;
}

export function resolveOrCreateTitle(input: {
  title: string;
  kind?: MediaKind;
  releaseYear?: number | null;
  poster?: string | null;
  provider?: string | null;
  link?: string | null;
  imdbId?: string | null;
  tmdbId?: string | number | null;
  anilistId?: string | number | null;
  malId?: string | number | null;
}): LocalMediaTitle {
  const registry = readRegistry();
  const kind: MediaKind = input.kind === 'series' ? 'series' : 'movie';
  const titleName = input.title.trim() || 'Untitled';
  const externalIds = extractExternalIds(input);
  const provider = input.provider?.trim() || '';
  const link = input.link?.trim() || '';
  const providerKey = provider && link ? `${provider}::${link}` : '';

  let existing: LocalMediaTitle | undefined;
  if (providerKey && registry.providerLinks[providerKey]) {
    existing = registry.titles[registry.providerLinks[providerKey].titleId];
  }

  if (!existing && externalIds.imdb) {
    existing = Object.values(registry.titles).find((t) =>
      t.aliases.some((a) => a.namespace === 'imdb' && a.externalId === externalIds.imdb),
    );
  }
  if (!existing && externalIds.tmdb) {
    existing = Object.values(registry.titles).find((t) =>
      t.aliases.some(
        (a) => a.namespace === 'tmdb' && a.externalId === externalIds.tmdb && t.kind === kind,
      ),
    );
  }

  const normalized = normalizeTitleText(titleName);
  if (!existing && normalized) {
    existing = Object.values(registry.titles).find(
      (t) => normalizeTitleText(t.title) === normalized,
    );
  }

  if (!existing) {
    const seed =
      externalIds.imdb ||
      (externalIds.tmdb ? `tmdb:${kind}:${externalIds.tmdb}` : '') ||
      (providerKey ? `prov:${providerKey}` : `title:${kind}:${normalized}`);
    const id = makeStableTitleId(seed);
    existing = {
      id,
      kind,
      title: titleName,
      releaseYear: input.releaseYear ?? null,
      edition: null,
      poster: input.poster ?? null,
      aliases: [],
    };
  }

  // One-way promotion: if a title is ever seen as a series, promote from movie -> series.
  if (existing.kind === 'movie' && kind === 'series') {
    existing = { ...existing, kind: 'series' };
  }
  if (!existing.poster && input.poster) {
    existing = { ...existing, poster: input.poster };
  }

  const aliases = [...existing.aliases];
  const pushAlias = (alias: MediaAliasInput) => {
    const exists = aliases.some(
      (a) =>
        a.namespace === alias.namespace &&
        a.externalId === alias.externalId &&
        (a.providerRef || '') === (alias.providerRef || ''),
    );
    if (!exists) aliases.push(alias);
  };
  if (externalIds.imdb) {
    pushAlias({ namespace: 'imdb', externalId: externalIds.imdb, origin: 'verified' });
  }
  if (externalIds.tmdb) {
    pushAlias({ namespace: 'tmdb', externalId: externalIds.tmdb, origin: 'verified' });
  }
  if (externalIds.anilist) {
    pushAlias({ namespace: 'anilist', externalId: externalIds.anilist, origin: 'verified' });
  }
  if (externalIds.mal) {
    pushAlias({ namespace: 'mal', externalId: externalIds.mal, origin: 'verified' });
  }

  const updated: LocalMediaTitle = { ...existing, aliases };
  registry.titles[updated.id] = updated;

  if (providerKey) {
    registry.providerLinks[providerKey] = {
      titleId: updated.id,
      provider,
      link,
      poster: input.poster ?? existing.poster ?? null,
      updatedAt: Date.now(),
    };
  }

  writeRegistry(registry);
  return updated;
}

export function promoteTitleToSeries(titleId: string): LocalMediaTitle | null {
  const registry = readRegistry();
  const title = registry.titles[titleId];
  if (!title) return null;
  if (title.kind === 'series') return title;
  const promoted: LocalMediaTitle = { ...title, kind: 'series' };
  registry.titles[titleId] = promoted;
  writeRegistry(registry);
  return promoted;
}

export function makeEpisodeId(
  seriesId: string,
  seasonNumber?: number | null,
  episodeNumber?: number | null,
  label?: string | null,
): string {
  const s = typeof seasonNumber === 'number' && Number.isFinite(seasonNumber) ? seasonNumber : 0;
  const e = typeof episodeNumber === 'number' && Number.isFinite(episodeNumber) ? episodeNumber : 0;
  if (s > 0 || e > 0) {
    return `${seriesId}:s${s}e${e}`;
  }
  const slug = fnv1aHex((label || 'ep').toLowerCase().trim());
  return `${seriesId}:ep_${slug}`;
}

export function upsertLocalEpisode(input: {
  seriesId: string;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
  label?: string | null;
  id?: string;
}): EpisodeInput {
  const registry = readRegistry();
  const title = registry.titles[input.seriesId];
  if (title && title.kind !== 'series') {
    registry.titles[input.seriesId] = { ...title, kind: 'series' };
  }
  const id =
    input.id ||
    makeEpisodeId(input.seriesId, input.seasonNumber, input.episodeNumber, input.label);
  const episode: EpisodeInput = {
    id,
    seriesId: input.seriesId,
    seasonNumber: input.seasonNumber ?? null,
    episodeNumber: input.episodeNumber ?? null,
    label: input.label ?? null,
  };
  registry.episodes[id] = episode;
  writeRegistry(registry);
  return episode;
}

export function ingestRemoteMediaBundle(bundle?: MediaBundle | null): void {
  if (!bundle) return;
  const registry = readRegistry();

  for (const item of bundle.titles ?? []) {
    const existing = registry.titles[item.id];
    const kind: MediaKind =
      existing?.kind === 'series' || item.kind === 'series' ? 'series' : 'movie';
    registry.titles[item.id] = {
      id: item.id,
      kind,
      title: item.title || existing?.title || 'Untitled',
      releaseYear: item.releaseYear ?? existing?.releaseYear ?? null,
      edition: item.edition ?? existing?.edition ?? null,
      poster: existing?.poster ?? null,
      aliases: existing?.aliases ?? [],
    };
  }

  for (const alias of bundle.aliases ?? []) {
    const target = registry.titles[alias.titleId];
    if (!target) continue;
    const exists = target.aliases.some(
      (a) =>
        a.namespace === alias.namespace &&
        a.externalId === alias.externalId &&
        (a.providerRef || '') === (alias.providerRef || ''),
    );
    if (!exists) {
      target.aliases = [
        ...target.aliases,
        {
          namespace: alias.namespace,
          sourceRef: alias.sourceRef,
          providerRef: alias.providerRef,
          externalId: alias.externalId,
          editionKey: alias.editionKey,
          origin: alias.origin,
        },
      ];
    }
  }

  for (const ep of bundle.episodes ?? []) {
    registry.episodes[ep.id] = ep;
    const series = registry.titles[ep.seriesId];
    if (series && series.kind !== 'series') {
      registry.titles[ep.seriesId] = { ...series, kind: 'series' };
    }
  }

  writeRegistry(registry);
}

export function getTitleById(titleId: string): LocalMediaTitle | null {
  return readRegistry().titles[titleId] ?? null;
}

export function getEpisodeById(episodeId: string): EpisodeInput | null {
  return readRegistry().episodes[episodeId] ?? null;
}

export function rememberProviderLink(titleId: string, provider: string, link: string) {
  const registry = readRegistry();
  if (!registry.titles[titleId] || !provider || provider === 'local' || !link || /^(vega-sync|vega-local|local|file|content):/i.test(link)) return;
  registry.providerLinks[provider + '::' + link] = {titleId, provider, link, updatedAt: Date.now()};
  writeRegistry(registry);
}

export function getProviderLinkForTitle(titleId: string): LocalProviderLink | null {
  const links = Object.values(readRegistry().providerLinks).filter(
    (entry) => entry.titleId === titleId && entry.provider !== 'local' && !/^(vega-sync|vega-local|local|file|content):/i.test(entry.link),
  );
  if (links.length === 0) return null;
  links.sort((a, b) => b.updatedAt - a.updatedAt);
  return links[0];
}

export function buildMediaBundleForOps(ops: SyncOperation[]): MediaBundle {
  const registry = readRegistry();
  const titleMap = new Map<string, MediaItemInput>();
  const aliases: Array<MediaAliasInput & { titleId: string }> = [];
  const aliasSeen = new Set<string>();
  const episodeMap = new Map<string, EpisodeInput>();

  for (const op of ops) {
    if (op.deleted) continue;
    const titleId = op.titleId || undefined;
    const episodeId = op.episodeId || undefined;

    if (episodeId) {
      const ep = registry.episodes[episodeId];
      if (ep) {
        episodeMap.set(ep.id, ep);
        const parent = registry.titles[ep.seriesId];
        if (parent) {
          titleMap.set(parent.id, {
            id: parent.id,
            kind: 'series',
            title: parent.title,
            releaseYear: parent.releaseYear,
            edition: parent.edition,
          });
        }
      } else if (titleId) {
        episodeMap.set(episodeId, {
          id: episodeId,
          seriesId: titleId,
          seasonNumber: null,
          episodeNumber: null,
          label: null,
        });
      }
    }

    if (titleId) {
      const local = registry.titles[titleId];
      const payloadTitle =
        op.payload && typeof op.payload.title === 'string' ? op.payload.title : 'Untitled';
      const inferredKind: MediaKind =
        episodeId || local?.kind === 'series' ? 'series' : 'movie';
      if (!titleMap.has(titleId)) {
        titleMap.set(titleId, {
          id: titleId,
          kind: inferredKind,
          title: local?.title || payloadTitle,
          releaseYear: local?.releaseYear ?? null,
          edition: local?.edition ?? null,
        });
      } else if (inferredKind === 'series') {
        titleMap.get(titleId)!.kind = 'series';
      }

      if (local) {
        for (const alias of local.aliases) {
          const key = `${titleId}:${alias.namespace}:${alias.externalId}:${alias.providerRef || ''}`;
          if (aliasSeen.has(key)) continue;
          aliasSeen.add(key);
          aliases.push({ ...alias, titleId });
        }
      }
    }
  }

  return {
    titles: Array.from(titleMap.values()),
    aliases,
    episodes: Array.from(episodeMap.values()),
  };
}

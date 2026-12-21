import { extensionStorage } from "../storage/extensionStorage";
import { parseLinkIdentity, type LinkIdentity } from "./providerSources";

interface EpisodeIdentity {
  id?: string;
  link?: string;
  sourceLink?: string;
  seasonNumber?: number;
  episodeNumber?: number;
}

interface HistoryIdentity {
  id?: string;
  link: string;
  provider?: string;
  seasonTitle?: string;
  episode?: EpisodeIdentity;
}

export function installedLinkIdentity(providerValue: string): LinkIdentity | undefined {
  if (!providerValue) return;
  const matches = extensionStorage.getInstalledProviders().filter(provider =>
    provider.value === providerValue,
  );
  // Old history records only store the provider value. A rule would be
  // ambiguous when two installed sources use the same value.
  if (matches.length === 1) return parseLinkIdentity(matches[0].linkIdentity);
}

function readLinkField(link: string | undefined, field: string): string | undefined {
  if (!link?.startsWith("{")) return;
  try {
    const data = JSON.parse(link);
    if (!Object.prototype.hasOwnProperty.call(data, field)) return;
    const id = data[field];
    if (typeof id === "number" && Number.isSafeInteger(id)) return String(id);
    if (typeof id === "string" && id.trim()) return id;
  } catch {
    // A provider may also use opaque links.
  }
}

function titleId(link: string, rule: LinkIdentity) {
  return link.startsWith(rule.titlePrefix)
    ? link.slice(rule.titlePrefix.length)
    : readLinkField(link, rule.titleField);
}

export function providerTitleIdentity(link: string, rule?: LinkIdentity): readonly [string, string] {
  const id = rule && titleId(link, rule);
  return id ? ["id", id] : ["link", link];
}

export function sameProviderTitle(a: string, b: string, rule?: LinkIdentity): boolean {
  if (a === b) return true;
  if (!rule) return false;
  const first = titleId(a, rule);
  return Boolean(first && first === titleId(b, rule));
}

function episodeId(episode: EpisodeIdentity, rule?: LinkIdentity): string | undefined {
  if (!rule?.episodeField || !rule.episodePrefix) return;
  const id = readLinkField(episode.sourceLink || episode.link, rule.episodeField);
  if (!id?.startsWith(rule.episodePrefix) || id.length === rule.episodePrefix.length) return;
  if (rule.seriesSeparator) {
    const value = id.slice(rule.episodePrefix.length);
    const separator = value.lastIndexOf(rule.seriesSeparator);
    if (separator <= 0 || separator === value.length - 1) return;
  }
  return id;
}

export function sameProviderEpisode(
  a: EpisodeIdentity,
  b: EpisodeIdentity,
  rule?: LinkIdentity,
): boolean {
  if (a.seasonNumber !== undefined && b.seasonNumber !== undefined && a.seasonNumber !== b.seasonNumber) return false;
  if (a.episodeNumber !== undefined && b.episodeNumber !== undefined && a.episodeNumber !== b.episodeNumber) return false;
  const first = episodeId(a, rule);
  const second = episodeId(b, rule);
  if (first && second) return first === second;
  const legacyKeys = [b.id, b.sourceLink, b.link];
  return [a.id, a.sourceLink, a.link].some(key => key && legacyKeys.includes(key));
}

export function findProviderHistory<T extends HistoryIdentity>(
  history: readonly T[],
  target: HistoryIdentity,
): T | undefined {
  const rule = installedLinkIdentity(target.provider ?? "");
  const matches = (item: T, identity?: LinkIdentity) => {
    if (!sameProviderTitle(item.link, target.link, identity)) return false;
    if (item.seasonTitle && target.seasonTitle && item.seasonTitle !== target.seasonTitle) return false;
    if (!item.episode || !target.episode) return Boolean(target.id && item.id === target.id);
    // Older entries may still carry the shared ID. Only migrate progress
    // when the original episode link also matches.
    if (!identity && (!target.id || item.id !== target.id)) {
      const link = target.episode.sourceLink || target.episode.link;
      if (!link || target.id !== link || link !== (item.episode.sourceLink || item.episode.link)) return false;
    }
    return sameProviderEpisode(item.episode, target.episode, identity);
  };
  return history.find(item => item.provider === target.provider && matches(item, rule))
    ?? history.find(item => !item.provider && matches(item));
}

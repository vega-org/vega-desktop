import type {MediaSourceDescriptor} from '@vega/libmedia-engine/core/media';
import {isTorrentSource} from '@vega/libmedia-engine/torrent-source';
import {assertBrowserHeaders, getPlatformHost, isTauriRuntime, PlatformAccessError, waitForPlatformHost, requirePublicDestinationChecks, type PlatformHost} from './host';
import {proxyHost} from './proxyHost';

const owners = new WeakMap<MediaSourceDescriptor, (id: string) => Promise<void>>();
const EXTENSION_LIMIT_FALLBACK_RE = /live hls needs a streaming transport|exceeds the current \d+-resource limit|extension media rule capacity reached|too many nested hls playlists|variable, steering and low-latency hls are not supported|more complex regex than allowed/i;

function requiresLegacyCrossOriginOriginWorkaround(host: PlatformHost, source: MediaSourceDescriptor): boolean {
  if (typeof source.source !== 'string' || host.kind !== 'browser-extension' || host.capabilities.crossOriginMediaOrigin || import.meta.env?.VITE_TV_HOST || !/^https:/i.test(source.source)) {
    return false;
  }
  const hls = /hls|m3u8|mpegurl/i.test(source.format || '') || /\.m3u8(?:[?#]|$)/i.test(source.source);
  if (!hls) return false;
  const headerKeys = Object.keys(source.headers || {});
  const hasOrigin = headerKeys.some(key => key.toLowerCase() === 'origin');
  const hasCookie = headerKeys.some(key => key.toLowerCase() === 'cookie');
  return hasOrigin && !hasCookie;
}

export async function releaseMediaSource(source?: MediaSourceDescriptor): Promise<void> {
  if (!source) return;
  const release = owners.get(source); owners.delete(source);
  if (release) await release(source.id);
}

/** Source preparation belongs to the host, not the shared decoding engine. */
export async function prepareMediaSource(source: MediaSourceDescriptor): Promise<MediaSourceDescriptor> {
  if (isTorrentSource(source.source,source.format)) {
    if (!isTauriRuntime()) return {...source,headers:undefined};
    const {resolveTorrentStream, deleteTorrentStream} = await import('../lib/services/torrentStreamService');
    const result = await resolveTorrentStream(source.source, source.torrentEpisode);
    const delivered: MediaSourceDescriptor = {...source,source:result.streamUrl,format:undefined,headers:undefined};
    if (result.infoHash) owners.set(delivered, async () => { await deleteTorrentStream(result.infoHash); });
    return delivered;
  }
  if (isTauriRuntime()) {
    const {prepareTauriMediaSource} = await import('./tauri/mediaDelivery');
    const delivered = await prepareTauriMediaSource(source);
    if (
      typeof source.source === 'string' &&
      !/^(https?:|blob:|asset:|local:)/i.test(source.source) &&
      typeof delivered.source === 'string' &&
      delivered.source.includes('/local/')
    ) {
      const token = delivered.source;
      owners.set(delivered, async () => {
        const {invoke} = await import('@tauri-apps/api/core');
        await invoke('unregister_local_stream_file', {token}).catch(() => {});
      });
    }
    return delivered;
  }
  if (typeof source.source !== 'string' || /^(blob:|data:)/i.test(source.source)) return {...source, headers: undefined};
  await waitForPlatformHost();
  const host = getPlatformHost();
  if (host?.capabilities.mediaDelivery && host.prepareMediaSource) {
    requirePublicDestinationChecks(host);
    if (requiresLegacyCrossOriginOriginWorkaround(host, source) && proxyHost.prepareMediaSource) {
      try {
        return await proxyHost.prepareMediaSource({...source, headers: {...source.headers}});
      } catch {
        // Fall through to extension host if the hosted proxy is unavailable (e.g., local dev).
      }
    }
    try {
      const delivered = await host.prepareMediaSource({...source, headers: {...source.headers}});
      if (host.releaseMediaSource) owners.set(delivered, host.releaseMediaSource.bind(host));
      return delivered;
    } catch (error) {
      if (
        host.kind === 'browser-extension' &&
        !import.meta.env?.VITE_TV_HOST &&
        /^https:/i.test(source.source) &&
        error instanceof Error &&
        EXTENSION_LIMIT_FALLBACK_RE.test(error.message) &&
        proxyHost.prepareMediaSource
      ) {
        try {
          return await proxyHost.prepareMediaSource({...source, headers: {...source.headers}});
        } catch (proxyError) {
          if (proxyError instanceof Error && /proxy is unavailable/i.test(proxyError.message)) throw error;
          throw proxyError;
        }
      }
      throw error;
    }
  }
  assertBrowserHeaders(new Headers(source.headers));
  if (typeof source.source === 'string' && !/^(https?:|blob:|data:)/i.test(source.source)) {
    throw new PlatformAccessError('HOST_REQUIRED', 'This media source requires an installed app host or a browser-selected file.');
  }
  return {...source};
}

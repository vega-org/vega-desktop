import type {MediaSourceDescriptor} from '@vega/libmedia-engine/core/media';
import {isTorrentSource} from '@vega/libmedia-engine/torrent-source';
import {assertBrowserHeaders, getPlatformHost, isTauriRuntime, PlatformAccessError, waitForPlatformHost, requirePublicDestinationChecks} from './host';

const owners = new WeakMap<MediaSourceDescriptor, (id: string) => Promise<void>>();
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
    const delivered = await host.prepareMediaSource({...source, headers: {...source.headers}}, host.kind === 'browser-extension' && !!host.readHls);
    if (host.kind === 'browser-extension' && host.readHls && 'extensionHls' in delivered) {
      try {
        const {openHls} = await import('./extensionHls');
        const close = await openHls(delivered, host.readHls);
        owners.set(delivered, async id => {close(); await host.releaseMediaSource?.(id);});
        return delivered;
      } catch (error) {
        await host.releaseMediaSource?.(delivered.id);
        throw error;
      }
    }
    if (host.releaseMediaSource) owners.set(delivered, host.releaseMediaSource.bind(host));
    return delivered;
  }
  assertBrowserHeaders(new Headers(source.headers));
  if (typeof source.source === 'string' && !/^(https?:|blob:|data:)/i.test(source.source)) {
    throw new PlatformAccessError('HOST_REQUIRED', 'This media source requires an installed app host or a browser-selected file.');
  }
  return {...source};
}

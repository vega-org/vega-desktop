import type {MediaSourceDescriptor} from '@vega/libmedia-engine/core/media';
import type {PlatformHost} from './host';

async function clientId(): Promise<string> {
  const workers = navigator.serviceWorker;
  if (!workers) throw new Error('Extension HLS requires browser service workers.');
  await workers.register('/vega-hls-worker.js');
  await workers.ready;
  if (!workers.controller) await new Promise<void>(resolve =>
    workers.addEventListener('controllerchange', () => resolve(), {once:true}));
  const {port1, port2} = new MessageChannel();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {port1.close(); reject(new Error('HLS worker unavailable.'));}, 5000);
    port1.onmessage = event => {clearTimeout(timer); port1.close(); resolve(event.data);};
    workers.controller!.postMessage('vega-hls-client', [port2]);
  });
}

export async function openHls(
  source: MediaSourceDescriptor & {extensionHls: unknown},
  read: NonNullable<PlatformHost['readHls']>,
) {
  const owner = await clientId();
  const {source:key, playlist} = source.extensionHls as {source:string; playlist:string};
  source.source = new URL('/_vega_hls/' + owner + '/' + source.id + '/' + key, location.origin).href;
  const controller = new AbortController();
  const {signal} = controller;
  let initial = true;
  async function respond(event: MessageEvent) {
    const data = event.data;
    if (event.source !== navigator.serviceWorker.controller || data?.type !== 'vega-hls' || data.id !== source.id) return;
    const port = event.ports[0];
    try {
      const first = initial && data.key === key;
      if (first) initial = false;
      const result = first ? {playlist} : await read(source.id, data.key, signal);
      if (!result.url) {
        port.postMessage({body:result.playlist ?? result.text, headers:{
          'Content-Type':result.playlist ? 'application/vnd.apple.mpegurl' : 'text/vtt',
          'Cache-Control':'no-store',
        }});
        return;
      }
      const response = await fetch(result.url, {
        signal, credentials:'omit', redirect:'error', cache:'no-store',
        headers:data.range ? {Range:data.range} : {},
      });
      const headers = new Headers({'Cache-Control':'no-store'});
      for (const name of ['content-type','content-range','content-length','accept-ranges']) {
        const value = response.headers.get(name);
        if (value) headers.set(name, value);
      }
      const body = response.body;
      port.postMessage({status:response.status, headers:Array.from(headers.entries()), body}, body ? [body] : []);
    } catch (error) {
      if (!signal.aborted) console.warn('Extension HLS request failed', error);
      port.postMessage({error:true});
    } finally {
      port.close();
    }
  }
  navigator.serviceWorker.addEventListener('message', respond);
  return () => {
    navigator.serviceWorker.removeEventListener('message', respond);
    controller.abort();
  };
}

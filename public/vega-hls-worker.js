// Libmedia can request a playlist from a dedicated worker. Route only local
// HLS session paths back to the owning window, where tab-scoped rules apply.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('message', event => {
  if (event.data === 'vega-hls-client') event.ports[0].postMessage(event.source.id);
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith('/_vega_hls/')) return;
  event.respondWith(serve(event.request, url).catch(() => Response.error()));
});

async function serve(request, url) {
  const [, , clientId, id, key] = url.pathname.split('/');
  const client = await self.clients.get(clientId);
  if (!client || client.type !== 'window' || !['GET', 'HEAD'].includes(request.method)) {
    return new Response(null, {status:410});
  }
  const {port1, port2} = new MessageChannel();
  let timer;
  try {
    const result = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('HLS request timed out')), 45000);
      port1.onmessage = event => resolve(event.data);
      client.postMessage({type:'vega-hls', id, key, range:request.headers.get('range')}, [port2]);
    });
    if (result.error) return new Response(null, {status:502});
    if (request.method === 'HEAD') await result.body?.cancel?.();
    return new Response(request.method === 'HEAD' ? null : result.body, result);
  } finally {
    clearTimeout(timer);
    port1.close();
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';

let sequence = 0;

function setupExtensionEnv(handler) {
  let sessionRules = [];
  let sessionLeases = {};
  const listeners = {};
  let dnsCount = 0;

  globalThis.chrome = {
    runtime: {id: 'test-ext', getURL: () => 'https://test-ext.chromiumapp.org/'},
    webRequest: {
      onBeforeRequest: {addListener: cb => {listeners.onBeforeRequest = cb;}},
      onHeadersReceived: {addListener: cb => {listeners.onHeadersReceived = cb;}},
      onBeforeRedirect: {addListener: cb => {listeners.onBeforeRedirect = cb;}},
    },
    declarativeNetRequest: {
      getSessionRules: async () => sessionRules,
      updateSessionRules: async ({removeRuleIds = [], addRules = []}) => {
        const drop = new Set(removeRuleIds);
        sessionRules = sessionRules.filter(rule => !drop.has(rule.id)).concat(addRules);
      },
    },
    storage: {
      session: {
        get: async key => (key === 'leases' ? {leases: structuredClone(sessionLeases)} : {}),
        set: async values => {
          if ('leases' in values) sessionLeases = structuredClone(values.leases);
        },
      },
    },
  };

  globalThis.fetch = async (url, init) => {
    const value = String(url);
    if (value.startsWith('https://cloudflare-dns.com/dns-query')) {
      dnsCount++;
      return Response.json({
        Status: 0,
        Answer: [{type: value.includes('type=AAAA') ? 28 : 1, data: value.includes('type=AAAA') ? '2606:4700:4700::1111' : '1.1.1.1'}],
      });
    }
    const headersRule = sessionRules.find(rule => rule.id === 1);
    const activeHeaders = new Headers();
    for (const mod of headersRule?.action?.requestHeaders || []) {
      if (mod.operation === 'set') activeHeaders.set(mod.header, mod.value);
    }
    return handler(value, init, activeHeaders);
  };

  return {
    getSessionRules: () => sessionRules,
    getDnsCount: () => dnsCount,
    loadMedia: () => import(`../browser-extension/media.mjs?run=${++sequence}`),
  };
}

test('1200-segment HLS keeps credential and response rules scoped to exact URLs', async () => {
  const segments = Array.from({length: 1200}, (_, i) => `seg-${i}.ts?tok=${'x'.repeat(200)}`).join('\n');
  const env = setupExtensionEnv(url => {
    if (url.endsWith('/index.m3u8')) {
      return new Response(`#EXTM3U\n#EXT-X-TARGETDURATION:6\n${segments}\n#EXT-X-ENDLIST`, {
        status: 200,
        headers: {'Content-Type': 'application/vnd.apple.mpegurl'},
      });
    }
    return new Response('ok');
  });
  const {prepare} = await env.loadMedia();
  const owner = {tabId: 10, documentId: 'doc-1', origin: 'https://web.vega-app.in'};
  const result = await prepare({
    id: 'movie-1',
    source: 'https://cdn.example/hls/movie/index.m3u8',
    format: 'hls',
    headers: {Referer: 'https://provider.example/', Cookie: 'session=fixture'},
  }, owner, new AbortController().signal);

  assert.equal(result.playlists.length, 1);
  assert.equal(env.getDnsCount(), 4);
  const rules = env.getSessionRules();
  assert.equal(rules.length, 1200);
  assert.ok(rules.every(rule => rule.condition.urlFilter.endsWith('|')));
  assert.equal(rules[0].condition.urlFilter, `|https://cdn.example/hls/movie/seg-0.ts?tok=${'x'.repeat(200)}|`);
  assert.ok(rules[0].action.requestHeaders.some(header => header.header === 'cookie' && header.value === 'session=fixture'));
  assert.equal(rules[0].condition.regexFilter, undefined);
  const respHeaders = rules[0].action.responseHeaders;
  assert.ok(respHeaders.some(h => h.header === 'cross-origin-resource-policy' && h.operation === 'remove'));
  assert.ok(respHeaders.some(h => h.header === 'set-cookie' && h.operation === 'remove'));
  assert.ok(respHeaders.some(h => h.header === 'location' && h.operation === 'remove'));
  assert.ok(respHeaders.some(h => h.header === 'access-control-allow-origin' && h.value === 'https://web.vega-app.in'));
});

test('disguised HLS handles 416 on Range bytes=0-63 and sniffs #EXTM3U without .m3u8 extension', async () => {
  const env = setupExtensionEnv((url, _init, activeHeaders) => {
    if (url === 'https://cdn.example/watch/abc') {
      if (activeHeaders.get('range') === 'bytes=0-63') {
        return new Response('Range Not Satisfiable', {status: 416});
      }
      return new Response(
        '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="En",URI="/subs/en.vtt"\n#EXT-X-STREAM-INF:BANDWIDTH=800000\n/stream/chunklist.png\n',
        {status: 200, headers: {'Content-Type': 'text/plain'}},
      );
    }
    if (url === 'https://cdn.example/stream/chunklist.png') {
      return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:6\n/seg/001.jpg\n#EXT-X-ENDLIST', {
        status: 200,
        headers: {'Content-Type': 'application/octet-stream'},
      });
    }
    if (url === 'https://cdn.example/subs/en.vtt') {
      return new Response('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi', {
        status: 200,
        headers: {'Content-Type': 'text/vtt'},
      });
    }
    return new Response('ok');
  });

  const {prepare} = await env.loadMedia();
  const owner = {tabId: 11, documentId: 'doc-2', origin: 'https://web.vega-app.in'};
  const result = await prepare({
    id: 'disguised-1',
    source: 'https://cdn.example/watch/abc',
    headers: {Referer: 'https://provider.example/'},
  }, owner, new AbortController().signal);

  assert.equal(result.playlists.length, 2);
  assert.ok(result.playlists.some(p => p.text.includes('https://cdn.example/subs/en.vtt')));
  assert.ok(result.playlists.some(p => p.text.includes('https://cdn.example/seg/001.jpg')));
});

test('same-document re-preparation replaces prior lease cleanly while cross-document conflict still rejects', async () => {
  const env = setupExtensionEnv(() => new Response(new Uint8Array([0, 0, 0, 24]), {status: 206, headers: {'Content-Type': 'video/mp4'}}));
  const {prepare} = await env.loadMedia();
  const doc1 = {tabId: 12, documentId: 'doc-a', origin: 'https://web.vega-app.in'};
  const doc2 = {tabId: 12, documentId: 'doc-b', origin: 'https://web.vega-app.in'};

  await prepare({id: 'first', source: 'https://cdn.example/video.mp4'}, doc1, new AbortController().signal);
  assert.equal(env.getSessionRules().length, 1);

  await prepare({id: 'retry', source: 'https://cdn.example/video.mp4'}, doc1, new AbortController().signal);
  assert.equal(env.getSessionRules().length, 1);

  await assert.rejects(
    prepare({id: 'other-doc', source: 'https://cdn.example/video.mp4'}, doc2, new AbortController().signal),
    /already has a media lease/,
  );
});

test('cross-origin HLS segments receive Origin and Referer DNR rules while stripping Authorization and Cookie', async () => {
  const segsA = Array.from({length: 200}, (_, i) => `//st1.cdn-a.example/video/${String(i).padStart(3, '0')}.jpg`);
  const segsB = Array.from({length: 200}, (_, i) => `//st2.cdn-b.example/video/${String(i + 200).padStart(3, '0')}.jpg`);
  const env = setupExtensionEnv(url => {
    if (url === 'https://hls.provider.example/master.m3u8') {
      return new Response(
        `#EXTM3U\n#EXT-X-TARGETDURATION:6\n${[...segsA, ...segsB].join('\n')}\n#EXT-X-ENDLIST`,
        {status: 200, headers: {'Content-Type': 'application/vnd.apple.mpegurl'}},
      );
    }
    return new Response('ok');
  });
  const {prepare} = await env.loadMedia();
  const owner = {tabId: 15, documentId: 'doc-cross', origin: 'https://web.vega-app.in'};
  const result = await prepare({
    id: 'cross-origin-hls',
    source: 'https://hls.provider.example/master.m3u8',
    format: 'hls',
    headers: {
      Origin: 'https://player.example',
      Referer: 'https://player.example/embed',
      Authorization: 'secret',
      Cookie: 'session=1',
    },
  }, owner, new AbortController().signal);

  assert.equal(result.playlists.length, 1);
  assert.ok(result.playlists[0].text.includes('https://st1.cdn-a.example/video/000.jpg'));
  assert.ok(result.playlists[0].text.includes('https://st2.cdn-b.example/video/200.jpg'));
  const rules = env.getSessionRules();
  const expectedUrls = [...segsA, ...segsB].map(url => `|https:${url}|`);
  assert.deepEqual(rules.map(rule => rule.condition.urlFilter), expectedUrls);
  for (const rule of rules) {
    const reqHeaders = rule.action.requestHeaders;
    assert.deepEqual(reqHeaders.find(h => h.header === 'origin'), {header: 'origin', operation: 'set', value: 'https://player.example'});
    assert.deepEqual(reqHeaders.find(h => h.header === 'referer'), {header: 'referer', operation: 'set', value: 'https://player.example/embed'});
    assert.deepEqual(reqHeaders.find(h => h.header === 'authorization'), {header: 'authorization', operation: 'remove'});
    assert.deepEqual(reqHeaders.find(h => h.header === 'cookie'), {header: 'cookie', operation: 'remove'});
  }
});

test('a short partial response is retried before classifying a disguised playlist', async () => {
  const env = setupExtensionEnv((url, _init, headers) => headers.has('range')
    ? new Response('#', {status: 206, headers: {'Content-Range': 'bytes 0-0/30'}})
    : new Response('#EXTM3U\nsegment.ts\n#EXT-X-ENDLIST'));
  const {prepare} = await env.loadMedia();
  const owner = {tabId: 20, documentId: 'doc-short', origin: 'https://web.vega-app.in'};
  const result = await prepare({id: 'short', source: 'https://cdn.example/hidden'}, owner, new AbortController().signal);
  assert.equal(result.playlists.length, 1);
  assert.equal(env.getSessionRules()[0].condition.urlFilter, '|https://cdn.example/segment.ts|');
});

test('failed lease storage removes the newly installed media rules', async () => {
  const env = setupExtensionEnv(() => new Response('media', {status: 206}));
  const {prepare} = await env.loadMedia();
  chrome.storage.session.set = async () => {throw new Error('Storage write failed');};
  const owner = {tabId: 21, documentId: 'doc-storage', origin: 'https://web.vega-app.in'};
  await assert.rejects(
    prepare({id: 'failed', source: 'https://cdn.example/movie.mp4'}, owner, new AbortController().signal),
    /Storage write failed/,
  );
  assert.deepEqual(env.getSessionRules(), []);
});

test('streaming HLS opens only the requested variant and bounds exact rules across seeks', async () => {
  const fetched = [];
  const env = setupExtensionEnv(url => {
    fetched.push(url);
    if (url.endsWith('/master.m3u8')) return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=10,RESOLUTION=1920x1080\nhigh.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1\nbroken.m3u8');
    if (url.endsWith('/high.m3u8')) return new Response('#EXTM3U\n' + Array.from({length:12000}, (_,i) => i+'.ts').join('\n') + '\n#EXT-X-ENDLIST');
    throw new Error('Unexpected request');
  });
  const {prepare, readHls, release} = await env.loadMedia();
  const owner = {tabId:22, documentId:'doc', origin:'https://web.vega-app.in'};
  const signal = new AbortController().signal;
  const id = 'large';
  const root = await prepare({id, source:'https://cdn.example/master.m3u8', streaming:true}, owner, signal);
  assert.equal(fetched.length, 1);
  const read = key => readHls({id,key}, owner, signal);
  const variant = await read(root.playlist.split('\n')[2]);
  assert.equal(fetched.length, 2);
  const keys = variant.playlist.split('\n').slice(1,-1);
  assert.equal(env.getSessionRules().length, 0);
  await assert.rejects(readHls({id,key:keys[0]}, {...owner,tabId:23}, signal), /Expired/);
  for (const key of keys.slice(0,40)) await read(key);
  assert.equal((await read(keys.at(-1))).url, 'https://cdn.example/11999.ts');
  assert.equal(env.getSessionRules().length, 32);
  assert.equal((await read(keys[0])).url, 'https://cdn.example/0.ts');
  await release(id,owner);
  assert.equal(env.getSessionRules().length, 0);
  await assert.rejects(read(keys[0]), /Expired/);
});

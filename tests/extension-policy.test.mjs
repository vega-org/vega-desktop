import test from 'node:test';
import assert from 'node:assert/strict';
import {httpUrl, headersOf, exactUrl, exactUrlCondition, prefixUrlCondition, redirectHeaders, requestChanges, validateRequest} from '../browser-extension/policy.mjs';
import {APP_MATCHES, appOrigin} from '../browser-extension/app-policy.mjs';
import {readFileSync} from 'node:fs';

test('automatic bridge activation is restricted to Vega and local development pages', () => {
  for (const url of ['https://web.vega-app.in/', 'https://web.vega-app.in/settings', 'https://vega-app.in/', 'https://vega-app.in/watch?next=https://other.example', 'http://localhost:5173/', 'https://localhost:4443/', 'http://127.0.0.1:1427/']) assert.equal(appOrigin(url), new URL(url).origin);
  for (const url of ['https://web.vega-app.in.evil.example/', 'https://sub.web.vega-app.in/', 'http://web.vega-app.in/', 'https://web.vega-app.in:8443/', 'https://other.example/', 'https://vega-app.in.evil.example/', 'https://evilvega-app.in/', 'https://localhost.evil.example/', 'https://sub.vega-app.in/', 'http://vega-app.in/', 'https://vega-app.in:8443/', 'file:///vega-app.in', 'https://vega-app.in@evil.example/']) assert.equal(appOrigin(url), undefined, url);
  const manifest = JSON.parse(readFileSync(new URL('../browser-extension/manifest.json', import.meta.url)));
  for (const script of manifest.content_scripts) {assert.deepEqual(script.matches, APP_MATCHES); assert.equal(script.all_frames, false);}
  assert.equal(manifest.permissions.includes('activeTab'), false);
  assert.deepEqual(manifest.host_permissions, APP_MATCHES);
  assert.deepEqual(manifest.optional_host_permissions, ['http://*/*','https://*/*']);
});

test('extension permits only valid HTTP requests and safely escaped exact URLs', () => {
  for (const url of ['file:///etc/passwd', 'data:text/plain,a', 'https://user:pass@example.com/']) assert.throws(() => httpUrl(url));
  for (const name of ['Host', 'Content-Length', 'Proxy-Authorization', 'Sec-WebSocket-Key', 'Sec-Unknown-Protocol']) assert.throws(() => headersOf([[name, 'value']]));
  assert.throws(() => headersOf([['referer', 'value\r\nInjected:1']]));
  const url = 'https://example.com/a+b.mp4?token=a.b&n=1';
  const regex = new RegExp(exactUrl(url));
  assert.equal(regex.test(url), true); assert.equal(regex.test(`${url}0`), false); assert.equal(regex.test(url.replace('a+b', 'aaab')), false);
  assert.throws(() => validateRequest({url, method: 'CONNECT', redirect: 'follow', credentials: 'omit'}));
  assert.throws(() => validateRequest({url, method: 'POST', redirect: 'follow', credentials: 'omit', body: [256]}));
});

test('provider client hints and fetch metadata reach DNR and survive redirects', () => {
  const identity = headersOf([
    ['Sec-CH-UA', '"Chromium";v="137"'], ['sec-ch-ua-mobile', '?0'], ['Sec-Ch-Ua-Platform', '"Windows"'],
    ['Sec-CH-UA-Full-Version-List', '"Chromium";v="137.0.0.0"'],
    ['Sec-Fetch-Site', 'none'], ['Sec-Fetch-Mode', 'navigate'], ['Sec-Fetch-Dest', 'document'], ['Sec-Fetch-User', '?1'],
  ]);
  const redirected = redirectHeaders([...identity, ['cookie', 'secret=1'], ['authorization', 'secret']], 'https://a.example/', 'https://b.example/');
  assert.deepEqual(redirected, identity);
  for (const [header, value] of identity) assert.ok(requestChanges(identity).some(change => change.header === header && change.value === value && change.operation === 'set'));
  assert.throws(() => headersOf([['Sec-CH-UA', 'value\r\nConnection: close']]));
});

test('cross-origin redirects strip credentials and custom secrets while preserving origin, referer and XMLHttpRequest; profile credentials are removed', () => {
  const headers = headersOf([['Cookie', 'secret=1'], ['Authorization', 'secret'], ['X-Api-Key', 'secret'], ['Origin', 'https://source.example'], ['Referer', 'https://source.example/'], ['X-Requested-With', 'XMLHttpRequest']]);
  assert.deepEqual(redirectHeaders(headers, 'https://a.example/one', 'https://a.example/two'), headers);
  assert.deepEqual(redirectHeaders(headers, 'https://a.example/', 'https://b.example/'), [['origin', 'https://source.example'], ['referer', 'https://source.example/'], ['x-requested-with', 'XMLHttpRequest']]);
  assert.deepEqual(redirectHeaders(headersOf([['X-Requested-With', 'custom-secret'], ['Referer', 'https://source.example/']]), 'https://a.example/', 'https://b.example/'), [['referer', 'https://source.example/']]);
  assert.deepEqual(requestChanges([]), ['cookie', 'authorization', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user'].map(header => ({header, operation: 'remove'})));
  const supplied = requestChanges([['sec-fetch-site', 'same-origin']]);
  assert.ok(!supplied.some(change => change.header === 'sec-fetch-site' && change.operation === 'remove'));
  assert.ok(supplied.some(change => change.header === 'sec-fetch-site' && change.operation === 'set' && change.value === 'same-origin'));
});

test('DNR URL conditions avoid regexFilter on long signed URLs unless wildcards require it', () => {
  const longSigned = `https://cdn.example/streams/token/${'a'.repeat(1100)}/master.m3u8?sig=${'b'.repeat(200)}&e=1800000000`;
  const cond = exactUrlCondition(longSigned);
  assert.equal(cond.urlFilter, `|${longSigned}|`);
  assert.equal(cond.isUrlFilterCaseSensitive, true);
  assert.equal(cond.regexFilter, undefined);

  const withWildcard = exactUrlCondition('https://cdn.example/play?filter=a*b');
  assert.ok(withWildcard.regexFilter?.startsWith('^https://'));
  assert.equal(withWildcard.urlFilter, undefined);

  const prefixCond = prefixUrlCondition('https://cdn.example/hls/123/');
  assert.deepEqual(prefixCond, {urlFilter: '|https://cdn.example/hls/123/', isUrlFilterCaseSensitive: true});
});

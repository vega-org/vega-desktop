import {request} from './http.mjs';
import {exactUrlCondition, prefixUrlCondition, headersOf, httpUrl, redirectHeaders, requestChanges} from './policy.mjs';
import {cookieHeader, responseCookies, suppliedCookies} from './cookieRules.mjs';
import {assertPublicDestination} from './network-guard.mjs';

const MAX_RESOURCES = 10_000;
const MAX_PLAYLISTS = 48;
const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;
const MAX_SESSION_RULES = 4000;
const EXACT_RULE_THRESHOLD = 300;

let mutation = Promise.resolve();
function locked(task) {const value = mutation.then(task); mutation = value.catch(() => {}); return value;}
async function leases() {return (await chrome.storage.session.get('leases')).leases || {};}
const owned = (lease, owner) => lease.tabId === owner.tabId && lease.documentId === owner.documentId;

function buildRuleEntries(urls, headersFor, hasPlaylists) {
  if (!hasPlaylists || urls.length <= EXACT_RULE_THRESHOLD) {
    return urls.map(url => ({key: url, isPrefix: false, condition: exactUrlCondition(url), headers: headersFor(url)}));
  }
  const groups = new Map();
  for (const url of urls) {
    const parsed = new URL(url);
    const slash = parsed.pathname.lastIndexOf('/');
    const prefix = `${parsed.origin}${parsed.pathname.slice(0, slash + 1)}`;
    const headers = headersFor(url);
    const signature = `${prefix}\0${JSON.stringify(headers)}`;
    let group = groups.get(signature);
    if (!group) {group = {prefix, headers, urls: []}; groups.set(signature, group);}
    group.urls.push(url);
  }
  const entries = [];
  for (const group of groups.values()) {
    if (group.urls.length === 1) {
      entries.push({key: group.urls[0], isPrefix: false, condition: exactUrlCondition(group.urls[0]), headers: group.headers});
    } else {
      entries.push({key: group.prefix, isPrefix: true, condition: prefixUrlCondition(group.prefix), headers: group.headers});
    }
  }
  return entries;
}

function overlapsLease(lease, exactSet, prefixSet) {
  const leaseUrls = lease.urls || [];
  const leasePrefixes = lease.prefixes || [];
  for (const url of leaseUrls) {
    if (exactSet.has(url)) return true;
    for (const prefix of prefixSet) if (url.startsWith(prefix)) return true;
  }
  for (const prefix of leasePrefixes) {
    if (prefixSet.has(prefix)) return true;
    for (const url of exactSet) if (url.startsWith(prefix)) return true;
    for (const other of prefixSet) if (prefix.startsWith(other) || other.startsWith(prefix)) return true;
  }
  return false;
}

export function release(id, owner) {return locked(async () => {
  const values = await leases(); const lease = values[id];
  if (!lease || !owned(lease, owner)) return;
  await chrome.declarativeNetRequest.updateSessionRules({removeRuleIds: lease.ruleIds});
  delete values[id]; await chrome.storage.session.set({leases: values});
});}
export function cleanOwner(owner) {return locked(async () => {
  const values = await leases(); const ids = [];
  for (const [key, lease] of Object.entries(values)) if (lease.tabId === owner.tabId && (!owner.documentId || lease.documentId === owner.documentId)) {ids.push(...lease.ruleIds); delete values[key];}
  if (ids.length) await chrome.declarativeNetRequest.updateSessionRules({removeRuleIds: ids});
  await chrome.storage.session.set({leases: values});
});}
export function renew(owner) {return locked(async () => {
  const values = await leases(); let changed = false;
  for (const lease of Object.values(values)) if (owned(lease, owner)) {lease.expires = Date.now() + 120_000; changed = true;}
  if (changed) await chrome.storage.session.set({leases: values});
});}
export function expire() {return locked(async () => {
  const values = await leases(), ids = [];
  for (const [id, lease] of Object.entries(values)) if (lease.expires < Date.now()) {ids.push(...lease.ruleIds); delete values[id];}
  if (ids.length) await chrome.declarativeNetRequest.updateSessionRules({removeRuleIds: ids});
  await chrome.storage.session.set({leases: values});
});}

export async function prepare(input, owner, signal) {
  if (!input || typeof input.id !== 'string' || input.id.length > 100) throw new Error('Invalid media descriptor.');
  const source = httpUrl(input.source), headers = headersOf(Object.entries(input.headers || {}));
  let jar = suppliedCookies([], source, new Map(headers).get('cookie') || '');
  const headersFor = url => {
    const values = redirectHeaders(headers, source, url).filter(([name]) => name !== 'cookie');
    const cookie = cookieHeader(jar, url); if (cookie) values.push(['cookie', cookie]);
    return values;
  };
  const fetchSource = async (url, probe = false, useRange = true) => {
    const values = headersFor(url);
    if (probe && useRange) {const range = values.findIndex(([name]) => name === 'range'); if (range >= 0) values.splice(range, 1); values.push(['range', 'bytes=0-0']);}
    const result = await request({url, method: 'GET', headers: values, redirect: 'follow', credentials: 'omit'}, signal, {cookies: jar, headersOnly: false, peekBytes: probe ? 64 : 0});
    for (const update of result.cookieUpdates || []) jar = responseCookies(jar, update.url, update.headers);
    jar = responseCookies(jar, result.url, result.headers.filter(([name]) => name.toLowerCase() === 'set-cookie').map(([, value]) => value));
    return result;
  };
  const resources = new Map(), playlists = [], visited = new Map();
  const resource = url => {
    const normalized = httpUrl(url);
    resources.set(normalized, null);
    if (resources.size > MAX_RESOURCES) throw new Error(`This media source exceeds the current ${MAX_RESOURCES}-resource limit.`);
    return normalized;
  };
  const playlist = async (url, depth = 0) => {
    if (depth > 4 || visited.size >= MAX_PLAYLISTS) throw new Error('Too many nested HLS playlists.');
    const normalized = httpUrl(url);
    if (visited.has(normalized)) {
      const previous = visited.get(normalized); if (!previous.done) throw new Error('Cyclic HLS playlist.');
      return previous.target;
    }
    const entry = {key: `vega-playlist:${crypto.randomUUID()}`, target: '', done: false}; entry.target = entry.key; visited.set(normalized, entry);
    const response = await fetchSource(normalized);
    if (response.status !== 200) throw new Error(`HLS playlist returned HTTP ${response.status}.`);
    const text = new TextDecoder().decode(Uint8Array.from(response.body));
    if (text.length > MAX_PLAYLIST_BYTES) throw new Error('Invalid HLS playlist.');
    const trimmed = text.replace(/^\uFEFF/, '').trimStart();
    if (!trimmed.startsWith('#EXTM3U')) {
      if (depth > 0) {
        entry.target = resource(response.url);
        entry.done = true;
        return entry.target;
      }
      throw new Error('Invalid HLS playlist.');
    }
    if (/\{\$|#EXT-X-(?:CONTENT-STEERING|DEFINE|PART:|PRELOAD-HINT:)/.test(trimmed)) throw new Error('Variable, steering and low-latency HLS are not supported by this extension yet.');
    const master = /#EXT-X-(?:STREAM-INF|MEDIA:|I-FRAME-STREAM-INF)/.test(trimmed);
    if (!master && !trimmed.includes('#EXT-X-ENDLIST')) throw new Error('Live HLS needs a streaming transport; this extension currently supports on-demand HLS.');
    const lines = []; let nextPlaylist = false;
    for (const line of trimmed.split(/\r?\n/)) {
      signal.throwIfAborted();
      if (/KEYFORMAT="(?!identity")/.test(line)) throw new Error('DRM HLS keys are not supported.');
      if (!line.trim() || line.startsWith('#')) {
        let replaced = line;
        for (const match of line.matchAll(/URI="([^"]+)"/g)) {
          const nextUrl = new URL(match[1], response.url).href;
          const nested = /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF):/.test(line);
          const target = nested ? await playlist(nextUrl, depth + 1) : resource(nextUrl);
          replaced = replaced.replace(match[0], `URI="${target}"`);
        }
        lines.push(replaced); nextPlaylist = /^#EXT-X-STREAM-INF:/.test(line) || nextPlaylist;
      } else {
        const nextUrl = new URL(line.trim(), response.url).href;
        lines.push(nextPlaylist ? await playlist(nextUrl, depth + 1) : resource(nextUrl)); nextPlaylist = false;
      }
    }
    playlists.push({key: entry.key, text: lines.join('\n')}); entry.done = true; return entry.key;
  };
  const hls = /hls|m3u8|mpegurl/i.test(input.format || '') || /\.m3u8(?:[?#]|$)/i.test(source);
  let resultSource;
  if (hls) resultSource = await playlist(source);
  else {
    // Resolve authentication/redirects and sniff disguised playlists with a
    // bounded probe. Video bytes still go directly to the player.
    let response = await fetchSource(source, true, true);
    if ([400, 416, 501].includes(response.status)) response = await fetchSource(source, true, false);
    const contentType = response.headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1] || '';
    const prefix = new TextDecoder().decode(Uint8Array.from(response.body || [])).replace(/^\uFEFF/, '').trimStart();
    if ([200, 206].includes(response.status) && (/mpegurl/i.test(contentType) || /\.m3u8(?:[?#]|$)/i.test(response.url) || prefix.startsWith('#EXTM3U'))) {
      resultSource = await playlist(response.url);
    } else {
      if (![200, 206].includes(response.status)) throw new Error(`Media source returned HTTP ${response.status}.`);
      resultSource = resource(response.url);
    }
  }
  const checkedHosts = new Set();
  for (const url of resources.keys()) {
    const hostname = new URL(url).hostname;
    if (!checkedHosts.has(hostname)) {await assertPublicDestination(url, signal); checkedHosts.add(hostname);}
  }
  const ruleEntries = buildRuleEntries([...resources.keys()], headersFor, playlists.length > 0);
  await locked(async () => {
    signal.throwIfAborted();
    const existing = await leases();
    const exactSet = new Set(ruleEntries.filter(entry => !entry.isPrefix).map(entry => entry.key));
    const prefixSet = new Set(ruleEntries.filter(entry => entry.isPrefix).map(entry => entry.key));
    const staleRuleIds = [];
    for (const [leaseId, lease] of Object.entries(existing)) {
      if (lease.tabId !== owner.tabId) continue;
      const matchesId = leaseId === input.id && owned(lease, owner);
      const conflicts = overlapsLease(lease, exactSet, prefixSet);
      if (matchesId || (owned(lease, owner) && conflicts)) {
        staleRuleIds.push(...(lease.ruleIds || []));
        delete existing[leaseId];
      } else if (conflicts) {
        // Different credentials for the same tab/URL from another document cannot safely share DNR rules.
        throw new Error('This tab already has a media lease for one of these URLs.');
      }
    }
    const staleSet = new Set(staleRuleIds);
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    const activeRuleCount = rules.filter(rule => !staleSet.has(rule.id)).length;
    let id = Math.max(1, ...rules.map(rule => rule.id)) + 1;
    if (id + ruleEntries.length > 2_147_483_647 || activeRuleCount + ruleEntries.length > MAX_SESSION_RULES) throw new Error('Extension media rule capacity reached.');
    const added = ruleEntries.map(entry => ({
      id: id++, priority: 1,
      condition: {...entry.condition, tabIds: [owner.tabId], initiatorDomains: [new URL(owner.origin).hostname], resourceTypes: ['xmlhttprequest', 'media']},
      action: {type: 'modifyHeaders', requestHeaders: requestChanges(entry.headers), responseHeaders: [
        {header: 'access-control-allow-origin', operation: 'set', value: owner.origin},
        {header: 'access-control-allow-methods', operation: 'set', value: 'GET, HEAD, OPTIONS'},
        {header: 'access-control-allow-headers', operation: 'set', value: 'Range, If-Range'},
        {header: 'access-control-expose-headers', operation: 'set', value: 'Content-Length, X-Content-Length, Content-Range, Accept-Ranges'},
        {header: 'cross-origin-resource-policy', operation: 'remove'},
        {header: 'set-cookie', operation: 'remove'},
        // Follow redirects only through host HTTP, where credentials are scoped.
        {header: 'location', operation: 'remove'},
      ]},
    }));
    await chrome.declarativeNetRequest.updateSessionRules({
      ...(staleRuleIds.length ? {removeRuleIds: staleRuleIds} : {}),
      addRules: added,
    });
    existing[input.id] = {...owner, urls: [...exactSet], prefixes: [...prefixSet], ruleIds: added.map(rule => rule.id), expires: Date.now() + 120_000};
    await chrome.storage.session.set({leases: existing});
  });
  return {source: resultSource, playlists};
}

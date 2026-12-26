import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const moduleUrl = (source) =>
  `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;

async function compileModule(relative, imports = {}) {
  const source = await readFile(new URL(relative, import.meta.url), 'utf8');
  let js = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  }).outputText;
  for (const [name, value] of Object.entries(imports)) {
    js = js
      .replaceAll(`'${name}'`, JSON.stringify(value))
      .replaceAll(`"${name}"`, JSON.stringify(value));
  }
  return moduleUrl(js);
}

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => {
    store.set(String(k), String(v));
  },
  removeItem: (k) => {
    store.delete(String(k));
  },
  clear: () => store.clear(),
  key: (i) => Array.from(store.keys())[i] ?? null,
  get length() {
    return store.size;
  },
};
globalThis.window = {
  localStorage: globalThis.localStorage,
  dispatchEvent: () => true,
  addEventListener: () => {},
  removeEventListener: () => {},
  location: { origin: 'https://web.vega-app.in', search: '' },
};

const dicebearStyles = [
  'critters',
  'cats',
  'dogs',
  'planets',
  'voxel-bot',
  'moods',
  'thumbs',
  'shapes',
  'bottts-neutral',
  'fun-emoji',
  'dylan',
  'lorelei-neutral',
  'micah',
  'pixel-art',
];
const dicebearImports = Object.fromEntries([
  ['@dicebear/core/lite', import.meta.resolve('@dicebear/core/lite')],
  ...dicebearStyles.map((s) => [
    `@dicebear/styles/${s}.json`,
    import.meta.resolve(`@dicebear/styles/${s}.json`),
  ]),
]);

const typesUrl = await compileModule('../src/lib/account/types.ts');
const iconPresetsUrl = await compileModule('../src/lib/account/iconPresets.ts', {
  './types': typesUrl,
  ...dicebearImports,
});
const {
  parseDiceBearPresetId,
  renderDiceBearDataUri,
  validateCustomAvatarUrl,
} = await import(iconPresetsUrl);

const storageUrl = moduleUrl(`
  export const mainStorage = {
    getString: (k) => globalThis.localStorage.getItem(k),
    setString: (k, v) => globalThis.localStorage.setItem(k, v),
    getObject: (k) => { const v = globalThis.localStorage.getItem(k); return v ? JSON.parse(v) : null; },
    setObject: (k, v) => globalThis.localStorage.setItem(k, JSON.stringify(v)),
    getArray: (k) => { const v = globalThis.localStorage.getItem(k); return v ? JSON.parse(v) : []; },
    setArray: (k, v) => globalThis.localStorage.setItem(k, JSON.stringify(v)),
    delete: (k) => globalThis.localStorage.removeItem(k),
  };
`);

const syncStateUrl = await compileModule('../src/lib/account/syncStateStore.ts', {
  zustand: import.meta.resolve('zustand'),
  '../storage/StorageService': storageUrl,
  './types': typesUrl,
});
const secureStoreUrl = await compileModule('../src/lib/account/secureStore.ts', {
  '../storage/StorageService': storageUrl,
  './types': typesUrl,
});
const mediaRegistryUrl = await compileModule('../src/lib/account/mediaRegistry.ts', {
  '../storage/StorageService': storageUrl,
  './types': typesUrl,
});

const { useAccountSyncStore, cacheProfileForScope } = await import(syncStateUrl);
const { saveAccountSession, getAccountSession, getActiveAccountKey, removeAccountSession } =
  await import(secureStoreUrl);
const { resolveOrCreateTitle, upsertLocalEpisode, buildMediaBundleForOps } =
  await import(mediaRegistryUrl);

test('DiceBear presets and custom avatar URL validation', () => {
  assert.deepEqual(parseDiceBearPresetId('vega-orbit'), {
    style: 'thumbs',
    seed: 'orbit',
  });
  assert.deepEqual(parseDiceBearPresetId('cats:luna'), {
    style: 'cats',
    seed: 'luna',
  });
  const uri = renderDiceBearDataUri('cats:luna');
  assert.ok(uri.startsWith('data:image/svg+xml;charset=utf-8,'));
  assert.ok(decodeURIComponent(uri).includes('<svg'));

  assert.equal(validateCustomAvatarUrl('https://cdn.example.com/a.png').ok, true);
  assert.equal(validateCustomAvatarUrl('http://cdn.example.com/a.png').ok, false);
  assert.equal(validateCustomAvatarUrl('https://127.0.0.1/a.png').ok, false);
  assert.equal(validateCustomAvatarUrl('https://localhost/a.png').ok, false);
  assert.equal(validateCustomAvatarUrl('https://user:pass@cdn.example.com/a.png').ok, false);
});

test('account session storage and cached profile rehydration', () => {
  store.clear();
  const scopeKey = saveAccountSession({
    serverUrl: 'https://api.vega-app.in',
    serverId: 'vega-prod',
    webOrigin: 'https://vega-app.in',
    accountId: 'acc_1',
    username: 'vegauser',
    primaryProfileId: 'prof_1',
    deviceId: 'dev_1',
    deviceName: 'Vega Web',
    platform: 'web',
    accessToken: 'at_1',
    accessTokenExpiresAtMs: Date.now() + 60_000,
    refreshToken: 'rt_1',
    refreshTokenExpiresAtMs: Date.now() + 86_400_000,
  });

  assert.equal(getActiveAccountKey(), scopeKey);
  assert.equal(getAccountSession(scopeKey)?.username, 'vegauser');

  cacheProfileForScope(scopeKey, {
    profile: {
      id: 'prof_1',
      displayName: 'Luna',
      icon: {
        iconType: 'preset',
        presetId: 'cats:luna',
        url: null,
        gravatarUrl: null,
        fallbackPresetId: 'cats:luna',
      },
      restricted: false,
      revision: 1,
      createdAt: 1000,
    },
    verifiedEmail: 'luna@example.com',
    twoFactorEnabled: false,
  });

  useAccountSyncStore.getState().switchProfileScope(scopeKey);
  assert.equal(useAccountSyncStore.getState().cachedProfile?.displayName, 'Luna');
  assert.equal(useAccountSyncStore.getState().cachedProfile?.icon.presetId, 'cats:luna');

  removeAccountSession(scopeKey);
  assert.equal(getActiveAccountKey(), null);
});

test('media registry promotes movie to series when episode is registered', () => {
  store.clear();
  const title = resolveOrCreateTitle({
    title: 'Dark',
    kind: 'movie',
    provider: 'demo',
    link: 'https://example.com/dark',
  });
  assert.equal(title.kind, 'movie');

  const ep = upsertLocalEpisode({
    seriesId: title.id,
    seasonNumber: 1,
    episodeNumber: 1,
    label: 'Secrets',
  });

  const bundle = buildMediaBundleForOps([
    {
      opId: 'op_1',
      category: 'progress',
      generation: 1,
      cursor: 0,
      kind: 'resume',
      recordId: `resume_${title.id}`,
      baseRevision: 0,
      titleId: title.id,
      episodeId: ep.id,
      payload: { title: 'Dark', positionMs: 12000, durationMs: 60000 },
    },
  ]);

  assert.equal(bundle.titles.length, 1);
  assert.equal(bundle.titles[0].kind, 'series');
  assert.equal(bundle.episodes.length, 1);
  assert.equal(bundle.episodes[0].seriesId, title.id);
});

test('web sends operations, selection and cursor fields expected by the sync API', async () => {
  Object.assign(window, { setTimeout, clearTimeout });
  const api = await import(await compileModule('../src/lib/account/apiClient.ts', {
    './config': moduleUrl('export const accountBackendEnabled=true, normalizeServerUrl=x=>x, getDefaultAccountUrls=()=>({})'),
    './secureStore': secureStoreUrl,
    './types': typesUrl,
  }));
  const scope = saveAccountSession({
    serverUrl:'https://example.org',serverId:'test',accountId:'a',primaryProfileId:'p',
    username:'test',deviceId:'dev',accessToken:'test',refreshToken:'test',
    accessTokenExpiresAtMs:Date.now()+3600000, refreshTokenExpiresAtMs:Date.now()+7200000,
  });
  const requests=[];
  api.setAccountFetchForTests(async (url,init)=>{
    requests.push({url:new URL(url),body:init.body && JSON.parse(init.body)});
    return Response.json({});
  });
  await api.pushSyncOperations('p',[{opId:'1'}],undefined,scope);
  await api.updateCategoryPreference('p','progress',true,scope);
  await api.pullSyncCategory('p','progress',12,1,200,scope);
  assert.deepEqual(requests[0].body,{operations:[{opId:'1'}]});
  assert.equal(requests[1].url.pathname,'/v1/profiles/p/sync/selection');
  assert.deepEqual(requests[1].body,{categories:{progress:true}});
  assert.equal(requests[2].url.searchParams.get('since'),'12');
});

test('mobile checkpoints survive resume pointers, reversed order, old episodes and local import filtering', async () => {
  store.clear();
  const progressUrl = await compileModule('../src/lib/account/progressRecords.ts');
  const storage = await import(storageUrl);
  const adapters = await import(await compileModule('../src/lib/account/categoryAdapters.ts',{
    './resumeCard':await compileModule('../src/lib/account/resumeCard.ts'),'./progressRecords':progressUrl,'./mediaRegistry':mediaRegistryUrl,'./types':typesUrl,
    './syncStateStore':syncStateUrl,'../storage/StorageService':storageUrl,
    '../storage':moduleUrl(`import {mainStorage} from '${storageUrl}';
      export const watchHistoryStorage={getWatchHistory:()=>mainStorage.getArray('watchHistory')||[]},
      watchListStorage={getWatchList:()=>[],getCollections:()=>[]},settingsStorage={},extensionStorage={};`),
    '../storage/sourceTokenStorage':moduleUrl('export const sourceTokenStorage={}'),
    '../storage/WatchListStorage':moduleUrl("export const DEFAULT_COLLECTION_ID='default'"),
    '../tracking/trackerAccounts':moduleUrl('export const getTrackerConnection=()=>{},supportsTrackerAccounts=false;'),
    '../feed/feedTypes':moduleUrl("export const FEED_CONFIG_KEY='feed',FEED_CONFIG_VERSION=1,unwrapFeedCatalogSource=x=>x;"),
    ...Object.fromEntries(['themeStore','watchHistrory','watchListStore','feedStore','externalListStore'].map(name=>['../zustand/'+name,moduleUrl('export default {setState:()=>{}}')])),
  }));
  const {ingestRemoteMediaBundle}=await import(mediaRegistryUrl);
  const titles=['a','b'].map(id=>({id,title:id,kind:'series'}));
  ingestRemoteMediaBundle({titles,aliases:[],episodes:titles.map(t=>({id:'ep'+t.id,seriesId:t.id,label:'Episode'}))});
  storage.mainStorage.setArray('watchHistory',[{id:'l',link:'vega-local:one',title:'Private',provider:'local',duration:50,progress:12}]);
  const records=titles.flatMap(({id},i)=>[
    {kind:'resume',titleId:id,recordId:id,episodeId:'ep'+id,payload:{checkpointId:'cp'+id}},
    {kind:'checkpoint',titleId:id,recordId:'cp'+id,episodeId:'ep'+id,payload:{updatedAtMs:100,positionMs:i?0:99000,durationMs:100000}},
    {kind:'checkpoint',titleId:id,recordId:'old'+id,payload:{positionMs:3000}},
  ]);
  for(const rows of [records,records.slice().reverse()]){
    adapters.applyRemoteCategoryRecords('progress',rows);
    const history=storage.mainStorage.getArray('watchHistory');
    assert.equal(history.length,3);
    assert.equal(history.find(h=>h.title==='a').progress,99);
    assert.equal(history.find(h=>h.title==='b').episode.id,'epb');
    assert.equal(history.find(h=>h.title==='Private').progress,12);
    assert.deepEqual(adapters.exportLocalCategoryRecords('history'),[]);
    assert.deepEqual(adapters.exportLocalCategoryRecords('progress'),[]);
  }

  const {buildPostContentUrl}=await import(await compileModule('../src/lib/searchCache.ts'));
  const card={provider:'original',title:'Dexter',link:'https://example.org/show',poster:'https://example.org/art.jpg',seasonNumber:2,episodeNumber:8};
  records[0].payload.card=card;
  adapters.applyRemoteCategoryRecords('progress',records);
  const entries=storage.mainStorage.getArray('watchHistory');
  assert.equal(entries.length,3);
  const entry=entries.find(h=>h.syncedTitleId==='a');
  assert.equal(entry.poster,card.poster);
  assert.equal(entry.progress,99);
  assert.equal(entry.episode.episodeNumber,8);
  assert.equal(entry.episode.seasonNumber,2);
  assert.equal(buildPostContentUrl({...entry,providerValue:entry.provider},'wrong'),'/content/https%3A%2F%2Fexample.org%2Fshow?provider=original');
});

test('resume cards exclude local, temporary and signed links',async()=>{
  const {resumeCard}=await import(await compileModule('../src/lib/account/resumeCard.ts'));
  for(const link of ['file:///x','content://video','https://example.org/show?token=abc','https://example.org/play.m3u8'])
    assert.equal(resumeCard('Title','p',link),undefined);
  assert.equal(resumeCard('Title','p','https://example.org/title').link,'https://example.org/title');
});

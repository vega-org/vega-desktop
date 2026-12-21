import {test, expect} from '@playwright/test';

test('Feed ignores cached titles after the provider or imported list is removed', async ({page}) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const catalogs = [
      { id: 'missing%', name: 'Unavailable catalog', service: 'provider', source: {
        categoryType: 'catalog', filter: 'all', hero: true, kind: 'provider-catalog',
        providerName: 'Removed', providerValue: 'removed',
      } },
      { id: 'removed-list', name: 'Old list', service: 'library', source: {
        importedListId: 'missing', kind: 'library-imported',
      } },
    ];
    localStorage.setItem('feed-config-v1', JSON.stringify({ version: 1, catalogs, showHero: true }));
    for (const {id, service, source} of catalogs) {
      const key = `cache_feed-cache:v1:pub:${id}:${service}:${JSON.stringify(source)}:public:default:p1`;
      const item = { key: id, title: 'Stale title', service: 'anilist', kind: 'series', remoteId: '42' };
      localStorage.setItem(key, JSON.stringify({
        updatedAt: Date.now(), items: [{ kind: 'external', key: id, item }], hasNextPage: false,
      }));
    }
  });
  await page.goto('/feed');
  await expect(page.getByText(/Install or enable Removed in Extensions/)).toBeVisible();
  await expect(page.getByText('This imported list was removed from Library.')).toBeVisible();
  await expect(page.getByText('Stale title')).toHaveCount(0);
  await page.getByRole('region', {name: 'Unavailable catalog'}).getByText('View all').click();
  await expect(page.getByRole('heading', {name: 'Could not load catalog'})).toBeVisible();
  await expect(page.getByText('Stale title')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('production web build boots and serves shared routes without native APIs', async ({page}) => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  await expect(page.getByRole('heading', {name: 'Welcome to Vega'})).toBeVisible();
  const policy=await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  expect(policy).toContain("script-src 'self' 'wasm-unsafe-eval'");
  expect(policy).toContain("object-src 'none'");
  // Match libmedia's blob worker plus importScripts bootstrap, rather than
  // checking only that a worker can be constructed.
  expect(await page.evaluate(() => new Promise((resolve, reject) => {
    const imported=URL.createObjectURL(new Blob(['self.postMessage("imported")'],{type:'text/javascript'}));
    const bootstrap=URL.createObjectURL(new Blob([`importScripts(${JSON.stringify(imported)})`],{type:'text/javascript'}));
    const worker=new Worker(bootstrap);
    const timer=setTimeout(()=>finish(new Error('Worker import timed out')),5000);
    function finish(error,value){clearTimeout(timer);worker.terminate();URL.revokeObjectURL(imported);URL.revokeObjectURL(bootstrap);error?reject(error):resolve(value);}
    worker.onmessage=event=>finish(null,event.data);
    worker.onerror=event=>finish(new Error(event.message));
  }))).toBe('imported');
  expect(await page.evaluate(() => {
    window.inlineProbe=false; const script=document.createElement('script'); script.textContent='window.inlineProbe=true'; document.head.append(script); script.remove();
    return window.inlineProbe;
  })).toBe(false);
  // DevTools evaluation itself bypasses CSP's eval restriction. Test from an
  // ordinary allowed script, served only by this controlled test route.
  await page.route('**/csp-probe.js', route => route.fulfill({contentType:'application/javascript',body:"window.evalBlocked=false;try{Function('return 1')();}catch{window.evalBlocked=true;}"}));
  await page.evaluate(() => new Promise((resolve,reject) => {const script=document.createElement('script');script.src='/csp-probe.js';script.onload=resolve;script.onerror=reject;document.head.append(script);}));
  expect(await page.evaluate(()=>window.evalBlocked)).toBe(true);
  const navigation = page.getByRole('navigation', {name: 'Main navigation'});
  await expect(navigation.getByRole('button', {name: 'Downloads', exact: true})).toHaveCount(0);
  await navigation.getByRole('button', {name: 'Feed', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Feed', exact: true})).toBeVisible();
  expect(await page.evaluate(() => ['installedProviders', 'providerSources'].map(key =>
    JSON.parse(localStorage.getItem(key) || '[]')))).toEqual([[], []]);
  await page.getByRole('button', {name: 'Manage', exact: true}).click();
  await page.getByRole('button', {name: 'Add catalog', exact: true}).click();
  const addDialog = page.getByRole('dialog');
  await expect(addDialog).toBeVisible();
  for (const tabName of ['Trakt', 'MAL', 'AniList']) {
    await addDialog.getByRole('tab', {name: tabName, exact: true}).click();
    await expect(addDialog.getByText('My Lists', {exact: true})).toHaveCount(0);
    await expect(addDialog.getByRole('button', {name: /Connect (Trakt|MyAnimeList|AniList)/})).toHaveCount(0);
  }
  await page.keyboard.press('Escape');
  await expect(addDialog).toHaveCount(0);
  await navigation.getByRole('button', {name: 'Settings', exact: true}).click();
  await expect(page.getByRole('button', {name: 'Libmedia', exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Built-in', exact: true})).toHaveCount(0);
  await expect(page.getByText('Social & Tracking', {exact: true})).toHaveCount(0);
  await page.getByRole('button', {name: '100% (Default)', exact: true}).click();
  await page.getByRole('option', {name: '125%', exact: true}).click();
  await expect.poll(() => page.evaluate(() => document.documentElement.style.zoom)).toBe('1.25');
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Settings', exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: '125%', exact: true})).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.style.zoom)).toBe('1.25');
  await page.getByRole('button', {name: '125%', exact: true}).click();
  await page.getByRole('option', {name: '100% (Default)', exact: true}).click();
  await navigation.getByRole('button', {name: 'Library', exact: true}).click();
  await expect(page.getByRole('button', {name: 'Import folder', exact: true})).toHaveCount(0);
  await page.getByRole('button', {name: /Library source:.*Switch source/}).click();
  const sourcePicker = page.getByRole('dialog');
  await expect(sourcePicker).toBeVisible();
  await expect(sourcePicker.getByRole('button', {name: 'Connect accounts', exact: true})).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(sourcePicker).toHaveCount(0);
  await page.goto('/settings/tracking');
  await expect(page.getByRole('heading', {name: 'Settings', exact: true})).toBeVisible();
  await expect(page.getByText('Social & Tracking', {exact: true})).toHaveCount(0);
  await expect(page.getByRole('button', {name: /^Connect\b/})).toHaveCount(0);
  await page.goto('/downloads');
  await expect(page).toHaveURL(/\/watchlist$/);
  await page.goto('/extensions');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await expect(page.getByRole('heading', {name: 'No providers available'})).toBeVisible();
  expect(errors).toEqual([]);
});

async function mockTmdbHostedProxy(page) {
  const proxiedUrls = [];
  await page.route('https://api.themoviedb.org/**', route => route.abort('timedout'));
  await page.route('**/api/proxy/session', route =>
    route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({ok: true})}),
  );
  await page.route('**/api/proxy/request', route => {
    const req = route.request().postDataJSON();
    proxiedUrls.push(req.url);
    const isDetail = /\/3\/(movie|tv)\/99901/.test(req.url);
    const payload = isDetail
      ? {
          id: 99901,
          title: 'Proxy Trending Film',
          overview: 'Loaded through hosted proxy',
          genres: [{name: 'Action'}],
        }
      : {
          page: 1,
          total_pages: 1,
          results: [
            {
              id: 99901,
              media_type: 'movie',
              title: 'Proxy Trending Film',
              release_date: '2026-01-01',
              vote_average: 8.1,
            },
          ],
        };
    const body = [...new TextEncoder().encode(JSON.stringify(payload))];
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        url: req.url,
        status: 200,
        headers: [['content-type', 'application/json']],
        body,
      }),
    });
  });
  return proxiedUrls;
}

test('Feed loads TMDB catalogs through the hosted web proxy when direct TMDB access fails', async ({page}) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const proxiedUrls = await mockTmdbHostedProxy(page);
  await page.goto('/feed');
  await expect(page.getByText('Proxy Trending Film').first()).toBeVisible();
  await expect(page.getByText('Failed to fetch')).toHaveCount(0);
  await expect(page.getByText('Request timed out. Try again.')).toHaveCount(0);
  expect(proxiedUrls.some(url => url.startsWith('https://api.themoviedb.org/3/'))).toBe(true);
  expect(errors).toEqual([]);
});

test('Feed loads TMDB catalogs through the hosted web proxy even when an extension host fails on TMDB', async ({page}) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.__vegaBrowserBridge = true;
    window.vegaPlatformHost = {
      version: 1,
      kind: 'browser-extension',
      capabilities: {
        publicDestinationChecks: true,
        restrictedHeaders: true,
        isolatedCookies: true,
        manualRedirects: true,
        mediaDelivery: true,
      },
      request: async () => {
        throw new TypeError('Failed to fetch');
      },
      prepareMediaSource: async source => source,
    };
  });
  const proxiedUrls = await mockTmdbHostedProxy(page);
  await page.goto('/feed');
  await expect(page.getByText('Proxy Trending Film').first()).toBeVisible();
  await expect(page.getByText('Failed to fetch')).toHaveCount(0);
  await expect(page.getByText('Request timed out. Try again.')).toHaveCount(0);
  expect(proxiedUrls.some(url => url.startsWith('https://api.themoviedb.org/3/'))).toBe(true);
  expect(errors).toEqual([]);
});

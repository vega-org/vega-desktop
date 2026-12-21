import {test, expect} from '@playwright/test';
import {connectTestBrowserExtension} from '../helpers/browser-extension.mjs';
test.beforeEach(async ({page}) => connectTestBrowserExtension(page));
import {existsSync, mkdirSync, readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

// This provider exists only inside the test server's intercepted responses.
// Nothing is seeded into app storage: installation uses the normal user flow.
const base = 'https://fixture.vega.example';
const modules = {
  catalog: 'exports.catalog=[{title:"Test series",filter:"series"}];exports.genres=[];',
  posts: `exports.getPosts=async({providerContext})=>(await providerContext.axios.get('${base}/api/posts')).data;exports.getSearchPosts=exports.getPosts;`,
  meta: `exports.getMeta=async({providerContext})=>(await providerContext.axios.get('${base}/api/meta')).data;`,
  episodes: `exports.getEpisodes=async({providerContext})=>(await providerContext.axios.get('${base}/api/episodes')).data;`,
  stream: `exports.getStream=async({providerContext,link})=>(await providerContext.axios.get('${base}/api/stream?episode='+encodeURIComponent(link))).data;`,
  settings: 'exports.getSettingsSchema=async()=>[];',
};

for (const downloadOnly of [false,true]) {
test(downloadOnly ? 'browser downloads open the selected source in a new tab without queuing native downloads' : 'explicit provider installation reaches posts, metadata, episodes and actual shared-player playback', async ({page}, testInfo) => {
  test.setTimeout(60_000);
  const ffmpeg = fileURLToPath(new URL('../../src-tauri/resources/ffmpeg-sidecar/ffmpeg.exe', import.meta.url));
  test.skip(!existsSync(ffmpeg), 'Existing desktop fixture tool is required to generate a synthetic test video.');
  const videoPath = testInfo.outputPath('synthetic.mp4');
  mkdirSync(path.dirname(videoPath), {recursive: true});
  const fixture = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24', '-t', '8', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', videoPath], {encoding: 'utf8'});
  expect(fixture.status, fixture.stderr).toBe(0);
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const reached = new Set();
  const requestedEpisodes = [];
  // Exercise a cold title page even if Home starts prefetching metadata.
  let releaseMetadata;
  const metadataReady = new Promise(resolve => { releaseMetadata = resolve; });
  let releaseSpanishSub;
  const spanishSubReady = new Promise(resolve => { releaseSpanishSub = resolve; });
  await page.route(`${base}/**`, async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (!downloadOnly && path === '/api/meta') await metadataReady;
    if (!downloadOnly && path === '/es.srt') await spanishSubReady;
    let value;
    if (path === '/manifest.json') value = [{value: 'fixture', display_name: 'Browser Test Provider', version: '1.0.0', type: 'global'}];
    else if (path.startsWith('/dist/fixture/')) {
      const name = path.split('/').pop().replace('.js', '');
      await route.fulfill({contentType: 'application/javascript', headers: {'Access-Control-Allow-Origin': '*'}, body: modules[name]}); return;
    } else if (path === '/api/posts') value = [{title: 'Browser Test Series', link: `${base}/series`, image: `${base}/poster.svg`}];
    else if (path === '/api/meta') value = {title: 'Browser Test Series', image: '', synopsis: 'Shared browser provider test.', type: 'series', imdbId: '', linkList: [{title: 'Season 1', episodesLink: `${base}/season/1`}]};
    else if (path === '/api/episodes') value = [
      {id: 'shared', title: 'Episode 1: Browser Playback', link: `${base}/episode/1`, type: 'series'},
      {id: 'shared', title: 'Episode 2: Reused ID', link: `${base}/episode/2`, type: 'series'},
    ];
    else if (path === '/api/stream') {
      requestedEpisodes.push(url.searchParams.get('episode'));
      value = [{
        server: 'Browser fixture',
        type: 'mp4',
        link: `${base}/video.mp4`,
        subtitles: downloadOnly ? [] : [
          {title: 'English', language: 'en', uri: `${base}/en.srt`},
          {title: 'Spanish', language: 'es', uri: `${base}/es.srt`},
        ],
      }];
    } else if (path === '/en.srt') {
      await route.fulfill({contentType: 'text/plain', headers: {'Access-Control-Allow-Origin': '*'}, body: '1\n00:00:00,000 --> 00:00:10,000\nHello\n\n'}); return;
    } else if (path === '/es.srt') {
      await route.fulfill({contentType: 'text/plain', headers: {'Access-Control-Allow-Origin': '*'}, body: '1\n00:00:00,000 --> 00:00:10,000\nHola\n\n'}); return;
    }
    else if (path === '/video.mp4') {
      await route.fulfill({contentType: 'video/mp4', headers: {'Access-Control-Allow-Origin': '*'}, body: readFileSync(videoPath)}); return;
    } else if (path === '/poster.svg') {
      await route.fulfill({contentType: 'image/svg+xml', headers: {'Access-Control-Allow-Origin': '*'}, body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="180"><rect width="120" height="180" fill="#456"/></svg>'}); return;
    } else {await route.fulfill({status: 404, headers: {'Access-Control-Allow-Origin': '*'}, body: 'No fixture video'}); return;}
    reached.add(path);
    await route.fulfill({contentType: 'application/json', headers: {'Access-Control-Allow-Origin': '*'}, body: JSON.stringify(value)});
  });
  await page.goto('/extensions');
  const sourceDialog = page.getByRole('dialog');
  await expect(sourceDialog).toBeVisible();
  await sourceDialog.getByRole('textbox').first().click();
  await sourceDialog.getByRole('textbox').first().fill(`${base}/manifest.json`);
  await sourceDialog.getByRole('button', {name: 'Add source', exact: true}).click();
  await expect(page.getByText('Browser Test Provider', {exact: true})).toBeVisible();
  // Adding a source lists providers but must not install them.
  await expect(page.getByRole('button', {name:'Install', exact:true})).toHaveCount(1);
  await expect(page.getByText('In use', {exact:true})).toHaveCount(0);
  await page.getByRole('button', {name: 'Install', exact: true}).click();
  await expect(page.getByText('In use', {exact: true})).toBeVisible();
  await page.getByRole('navigation', {name: 'Main navigation'}).getByRole('button', {name: 'Home', exact: true}).click();
  await expect(page.getByRole('button', {name: 'Open Browser Test Series', exact: true}).first()).toBeVisible({timeout: 15_000});
  await page.getByRole('button', {name: 'Open Browser Test Series', exact: true}).first().click();
  await expect(page).toHaveURL(/\/content\//);
  if (!downloadOnly) {
    try {
      await expect(page.getByRole('main', {name: 'Loading content details'})).toBeVisible();
    } finally {
      releaseMetadata();
    }
  }
  await expect(page.locator('.content-hero').getByRole('heading', {name: 'Browser Test Series', exact: true, level: 1})).toBeVisible();
  const episode = page.locator('.content-episode-row').filter({hasText: 'Episode 1: Browser Playback'});
  await expect(episode).toBeVisible();
  await expect(episode.locator('.content-episode-download')).toHaveCount(1);
  await page.evaluate(()=>{
    window.originalOpen=window.open;window.openedDownloads=[];
    window.open=(...args)=>{window.openedDownloads.push(args);return null;};
  });
  await episode.getByTitle('Download (Ctrl+Click to choose server)',{exact:true}).click();
  await expect(page.getByRole('heading',{name:'Choose a download source',exact:true})).toBeVisible();
  await page.locator('.download-dialog-content .stream-item').filter({hasText:'Browser fixture'}).click();
  await expect.poll(()=>page.evaluate(()=>window.openedDownloads)).toEqual([[`${base}/video.mp4`,'_blank','noopener,noreferrer']]);
  expect(await page.evaluate(()=>{
    window.open=window.originalOpen;
    const persisted=JSON.parse(localStorage.getItem('vega-downloads-storage')||'null');
    return Object.keys(persisted?.state?.downloads||{});
  })).toEqual([]);
  if(downloadOnly){expect(errors).toEqual([]);return;}
  const secondEpisode = page.locator('.content-episode-row').filter({hasText: 'Episode 2: Reused ID'});
  await episode.getByTitle('Mark as watched', {exact: true}).click();
  await expect(episode.getByTitle('Mark as unwatched', {exact: true})).toHaveCount(1);
  await expect(secondEpisode.getByTitle('Mark as watched', {exact: true})).toHaveCount(1);
  await expect(page.locator('.content-resume-button')).toContainText('Episode 2: Reused ID');
  await secondEpisode.locator('.episode-play-area').click();
  await expect(page).toHaveURL(/\/player$/);
  await expect.poll(() => requestedEpisodes.at(-1)).toBe(`${base}/episode/2`);
  await expect(page.locator('.libmedia-surface')).toHaveCount(1);
  await expect(page.locator('.libmedia-surface canvas').first()).toBeVisible();
  await expect.poll(async () => Number((await page.locator('.timeline-time').first().textContent()).split(':').at(-1))).toBeGreaterThan(1);
  await page.keyboard.press('f');
  await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(true);
  await page.keyboard.press('f');
  await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(false);
  await expect(page.getByRole('button', {name: 'PIP', exact: true})).toHaveCount(0);
  if (!await page.locator('.player-controls-wrapper.visible').count()) {
    await page.locator('.player-video-wrapper').click();
  }
  const subtitlesBtn = page.getByRole('button', {name: 'Subtitles', exact: true});
  await expect(subtitlesBtn).toBeVisible();
  await expect(subtitlesBtn).not.toHaveAttribute('aria-busy', 'true');
  try {
    await subtitlesBtn.click();
    await page.locator('.inline-menu').getByRole('button', {name: /Spanish/}).click();
    await expect(page.locator('.player-toast')).toContainText('Loading subtitles: Spanish');
    await expect(page.locator('.player-toast .player-toast-spinner')).toBeVisible();
    await expect(subtitlesBtn).toHaveAttribute('aria-busy', 'true');
    await expect(subtitlesBtn.locator('.player-action-spinner')).toBeVisible();
    await subtitlesBtn.click();
    const spanishRow = page.locator('.inline-menu').getByRole('button', {name: /Spanish/});
    await expect(spanishRow).toHaveAttribute('aria-busy', 'true');
    await expect(spanishRow.locator('.inline-menu-spinner')).toBeVisible();
  } finally {
    releaseSpanishSub();
  }
  await expect(page.locator('.player-toast')).toContainText('Subtitles: Spanish');
  await expect(page.locator('.player-toast .player-toast-spinner')).toHaveCount(0);
  await expect(subtitlesBtn).not.toHaveAttribute('aria-busy', 'true');
  const spanishRowDone = page.locator('.inline-menu').getByRole('button', {name: /Spanish/});
  await expect(spanishRowDone).toHaveClass(/selected/);
  await expect(spanishRowDone.locator('.inline-menu-spinner')).toHaveCount(0);
  await page.goto('/settings');
  await expect(page.getByRole('heading', {name: 'Settings', exact: true})).toBeVisible();
  for (const path of ['/manifest.json', '/api/posts', '/api/meta', '/api/episodes', '/api/stream']) expect(reached.has(path), path).toBe(true);
  expect(errors).toEqual([]);
});

}

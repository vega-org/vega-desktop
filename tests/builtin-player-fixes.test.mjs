import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');
const dataUrl = (code) => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;

function loadTs(relPath, mocks = {}) {
  const source = fs.readFileSync(path.join(root, relPath), 'utf8');
  let js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  for (const [key, val] of Object.entries(mocks)) {
    js = js.replaceAll(`'${key}'`, JSON.stringify(val)).replaceAll(`"${key}"`, JSON.stringify(val));
  }
  return import(dataUrl(js));
}

const engineSource = fs.readFileSync(path.join(root, 'src/lib/player/HtmlVideoEngine.ts'), 'utf8');

/** UTF-8 text misread as Windows-1252, the way broken subtitle files arrive. */
function mojibake(text) {
  return new TextDecoder('windows-1252').decode(new TextEncoder().encode(text));
}

test('repairMojibake repairs Cyrillic, Greek and Arabic double-encoded text', async () => {
  const { repairMojibake, decodeSubtitleBytes } = await loadTs('src/lib/player/subtitleEncoding.ts');
  for (const original of ['Да, конечно', 'Hello Добрый день', 'Для тебя', 'مرحبا بالعالم', 'Καλημέρα']) {
    const broken = mojibake(original);
    assert.notEqual(broken, original);
    assert.equal(repairMojibake(broken), original, `repairs ${original}`);
    assert.equal(decodeSubtitleBytes(new TextEncoder().encode(broken)), original);
  }
});

test('repairMojibake leaves valid Latin UTF-8 with typography untouched', async () => {
  const { repairMojibake } = await loadTs('src/lib/player/subtitleEncoding.ts');
  for (const sample of ['Straße…', 'CAFÉ”', 'OÙ…', 'SÍ…', 'ß”', 'ß…', 'déjà vu']) {
    assert.equal(repairMojibake(sample), sample, `preserves ${sample}`);
  }
});

test('convertSubToAss maps decoded newlines/control chars and neutralizes braces', async () => {
  const storageMock = dataUrl('export const settingsStorage = {};');
  const { convertSubToAss } = await loadTs('src/lib/player/subUtils.ts', { '../storage': storageMock });
  const ass = convertSubToAss(
    '1\n00:00:01,000 --> 00:00:03,000\nOne&#10;Two&#x0D;Three&#9;Tab&#7;Bell &#123;\\pos(1,1)&#125; &#x7b;x&#x7D;\n',
  );
  const dialogue = ass.split('\n').find((line) => line.startsWith('Dialogue:'));
  assert.ok(dialogue);
  assert.ok(dialogue.includes('One\\NTwo\\NThree Tab Bell'), dialogue);
  assert.doesNotMatch(dialogue, /[\u0000-\u0008\u000a-\u001f]/);
  assert.ok(!dialogue.includes('{\\pos'), 'decoded braces must not open an override block');
  assert.ok(dialogue.includes('\uff5b\\pos(1,1)\uff5d \uff5bx\uff5d'), dialogue);
});

test('subtitleHeadersForUrl forwards only non-credential headers cross-origin', async () => {
  const { subtitleHeadersForUrl } = await loadTs('src/lib/player/subtitleHeaders.ts');
  const mediaHeaders = {
    Cookie: 's=1',
    Authorization: 'Bearer x',
    'X-Api-Key': 'k',
    Referer: 'https://media.example/',
    origin: 'https://media.example',
    'User-Agent': 'Vega',
  };
  assert.deepEqual(
    subtitleHeadersForUrl('https://media.example/subs/en.srt', 'https://media.example/video.mkv', mediaHeaders),
    mediaHeaders,
  );
  assert.deepEqual(
    subtitleHeadersForUrl('https://opensubs.example/en.srt', 'https://media.example/video.mkv', mediaHeaders),
    { Referer: 'https://media.example/', origin: 'https://media.example', 'User-Agent': 'Vega' },
  );
  assert.equal(
    subtitleHeadersForUrl('https://opensubs.example/en.srt', 'https://media.example/video.mkv', { Cookie: 's=1' }),
    undefined,
  );
});

test('normalizeLocalFilePath keeps a literal percent sign', async () => {
  const { normalizeLocalFilePath } = await loadTs('src/lib/player/subtitleHeaders.ts');
  assert.equal(normalizeLocalFilePath('file:///C:/subs/100%.srt'), 'C:/subs/100%.srt');
  assert.equal(normalizeLocalFilePath('file:///C:/My%20Subs/100%.srt'), 'C:/My Subs/100%.srt');
  assert.equal(normalizeLocalFilePath('file:///C:/My%20Videos/sub.srt'), 'C:/My Videos/sub.srt');
});

test('JassubManager keeps an explicit buffering hold through element ready events', async () => {
  const jassubMock = dataUrl('export default class {}');
  const deviceMock = dataUrl('export const isLowEndDevice = () => false;');
  const subUtilsMock = dataUrl('export const convertSubToAss = (s) => s;');
  const { JassubManager } = await loadTs('src/lib/player/jassubManager.ts', {
    jassub: jassubMock,
    './deviceProfile': deviceMock,
    './subUtils': subUtilsMock,
  });
  const listeners = new Map();
  const video = {
    addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) || []), fn]); },
    removeEventListener() {},
  };
  const fire = (type) => (listeners.get(type) || []).forEach((fn) => fn());
  const manager = new JassubManager(video);
  manager.setBuffering(true);
  for (const type of ['canplay', 'canplaythrough', 'loadeddata', 'seeked', 'playing']) fire(type);
  assert.equal(manager.isBuffering, true, 'engine hold survives element events');
  manager.setBuffering(false);
  fire('waiting');
  assert.equal(manager.isBuffering, true);
  fire('canplay');
  assert.equal(manager.isBuffering, false, 'element events clear buffering without a hold');
});

test('remux URL sends no_audio=true and never audio_index for placeholder tracks', () => {
  assert.match(engineSource, /params\.set\("no_audio", "true"\)/);
  assert.doesNotMatch(engineSource, /params\.set\("no_audio", "1"\)/);
  assert.match(engineSource, /this\.selectedAudioIndex !== null && this\.hasProbedAudioTracks/);
  assert.match(engineSource, /Placeholder track[^\n]*\n\s*this\.selectedAudioIndex = null;/);
});

test('embedded subtitle windows are deduplicated and kept per track', () => {
  assert.match(engineSource, /subtitleFetchedRanges: Map<number, Array<\[number, number\]>>/);
  assert.match(engineSource, /Math\.abs\(startTime - pending\.start\) <= SUBTITLE_WINDOW_REUSE_SECONDS/);
  assert.match(engineSource, /return pending\.promise;/);
  const refresh = engineSource.slice(
    engineSource.indexOf('private refreshEmbeddedSubtitleWindow('),
    engineSource.indexOf('private isRemoteSource('),
  );
  assert.doesNotMatch(refresh.split('try {')[0], /subtitleRollingRetryAt = 0/);
  assert.match(refresh, /subtitleRollingRetryAt = Date\.now\(\) \+ 10_000/);
  assert.match(engineSource, /alreadyFetched[\s\S]{0,200}findSubtitleFetchedRange\(trackId/);
});

test('HLS manifest failures retry with loadSource and then reject load()', () => {
  assert.match(engineSource, /hls\.loadSource\(hlsUrl\);\n\s*\}, 1000 \* manifestRetries\)/);
  assert.match(engineSource, /rejectManifest\(new HlsManifestError\(message\)\);\n\s*\}\n\s*hls\.destroy\(\);/);
  assert.match(engineSource, /if \(err instanceof HlsManifestError\) throw err;/);
  assert.doesNotMatch(engineSource, /rejectManifest\(new Error\(data\.details/);
});

test('playback recovery respects pause, tries remux before transcode, and stops on MSE failure', () => {
  assert.match(engineSource, /resumeAfterPrepare = !this\.state\.isPaused && !this\.desiredPaused/);
  assert.match(engineSource, /resumeAfterPrepare && !this\.desiredPaused\) await this\.play\(\)/);
  assert.match(engineSource, /this\.playbackMode === "direct" && this\.probedVideoSupported && !this\.hasTriedRemuxFallback/);
  assert.match(engineSource, /if \(mseStopped\(\)\) throw new Error\("MSE stream superseded"\)/);
  assert.match(engineSource, /Promise\.race\(\[this\.finishRemuxPreroll\(gen, mseStopped\), mseFailure\]\)/);
});

test('non-HLS video track selection updates track state', () => {
  const block = engineSource.slice(engineSource.indexOf('this.selectedVideoIndex = id;'));
  assert.match(block.slice(0, 500), /selected: t\.id === id/);
  assert.match(block.slice(0, 500), /this\.updateState\(\{\s*videoTracks: updatedVideoTracks,/);
});

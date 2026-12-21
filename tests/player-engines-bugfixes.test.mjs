import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');

function loadTs(relPath, mocks = {}) {
  const source = fs.readFileSync(path.join(root, relPath), 'utf8');
  let js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  for (const [key, val] of Object.entries(mocks)) {
    js = js.replaceAll(`'${key}'`, JSON.stringify(val)).replaceAll(`"${key}"`, JSON.stringify(val));
  }
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
}

const dataUrl = (code) => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;

test('subtitleEncoding leaves valid German, French, and Spanish UTF-8 intact and honors explicit utf-8', async () => {
  const { repairMojibake, decodeSubtitleBytes } = await loadTs('src/lib/player/subtitleEncoding.ts');
  for (const sample of ['ß…', 'ß”', 'OÙ…', 'CAFÉ”', 'SÍ…']) {
    assert.equal(repairMojibake(sample), sample, `should preserve ${sample}`);
  }
  assert.equal(decodeSubtitleBytes(new TextEncoder().encode('à¦•à§€'), 'utf-8'), 'à¦•à§€');
  assert.equal(decodeSubtitleBytes(new TextEncoder().encode('à¦•à§€'), 'auto'), 'কী');
  assert.equal(repairMojibake('dÃ©jÃ\u00a0'), 'déjà');
  assert.equal(repairMojibake('ÐŸÑ€Ð¸Ð²ÐµÑ‚'), 'Привет');
});

test('subUtils unescapes HTML entities in a single pass after stripping tags', async () => {
  const storageMock = dataUrl('export const settingsStorage = {};');
  const { convertSubToAss } = await loadTs('src/lib/player/subUtils.ts', { '../storage': storageMock });
  const ass = convertSubToAss('1\n00:00:01,000 --> 00:00:03,000\n<b>Tom &amp; Jerry</b> &quot;Hi&quot; &#39;yo&#39; &amp;lt;ok&amp;gt;\n');
  assert.match(ass, /\{\\b1\}Tom & Jerry\{\\b0\} "Hi" 'yo' &lt;ok&gt;/);
});

test('episodeFile avoids picking movie files from title digits like 1080p or 2049', async () => {
  const { episodeTargetFromMetadata, pickVideoFileIndex } = await loadTs('src/lib/player/episodeFile.ts');
  assert.equal(episodeTargetFromMetadata(undefined, 'Blade Runner 2049 1080p x265'), undefined);
  assert.deepEqual(episodeTargetFromMetadata(undefined, 'Episode 3', 'Season 1'), { season: 1, episode: 3 });
  assert.deepEqual(episodeTargetFromMetadata(undefined, '12'), { season: undefined, episode: 12 });
  const files = [
    { index: 0, name: 'Featurette.1080p.mkv', size: 100 },
    { index: 1, name: 'Movie.2049.2160p.mkv', size: 9000 },
  ];
  assert.equal(pickVideoFileIndex(files, undefined), 1);
  assert.equal(pickVideoFileIndex(files, { episode: 99 }), 1);
});

test('subtitleHeaders strips cross-origin credentials and normalizes Windows file URLs', async () => {
  const { subtitleHeadersForUrl, normalizeLocalFilePath, detectSubtitleExtension } = await loadTs(
    'src/lib/player/subtitleHeaders.ts',
  );
  const mediaHeaders = { Cookie: 's=1', Authorization: 'Bearer x', Referer: 'https://media.example/' };
  assert.deepEqual(
    subtitleHeadersForUrl('https://media.example/subs/en.srt', 'https://media.example/video.mkv', mediaHeaders),
    mediaHeaders,
  );
  assert.deepEqual(
    subtitleHeadersForUrl('https://opensubs.example/en.srt', 'https://media.example/video.mkv', mediaHeaders),
    { Referer: 'https://media.example/' },
  );
  assert.equal(
    subtitleHeadersForUrl('https://opensubs.example/en.srt', 'https://media.example/video.mkv', { Cookie: 's=1' }),
    undefined,
  );
  assert.equal(normalizeLocalFilePath('file:///C:/My%20Videos/sub.srt'), 'C:/My Videos/sub.srt');
  assert.equal(detectSubtitleExtension('https://cdn.example/SUB.ASS?token=1'), 'ass');
  assert.equal(detectSubtitleExtension('https://cdn.example/sub', undefined, 'WEBVTT\n\n00:00.000 --> 00:01.000\nHi'), 'vtt');
  assert.equal(detectSubtitleExtension('https://cdn.example/sub', undefined, '<?xml version="1.0"?><tt></tt>'), 'ttml');
});

test('useMpvPlayer uses change-list for http-header-fields and passes raw=true for legacy codepages', () => {
  const mpvSource = fs.readFileSync(path.join(root, 'src/lib/hooks/useMpvPlayer.ts'), 'utf8');
  assert.match(mpvSource, /change-list",\s*\["http-header-fields",\s*"clr",\s*""\]/);
  assert.match(mpvSource, /change-list",\s*\["http-header-fields",\s*"append",\s*field\]/);
  assert.doesNotMatch(mpvSource, /setProperty\("http-header-fields",\s*headerList\.join/);
  assert.match(mpvSource, /params\.set\("raw",\s*"true"\)/);
  assert.match(mpvSource, /command\("sub-add",\s*\[resolvedUrl,\s*"select"/);
});

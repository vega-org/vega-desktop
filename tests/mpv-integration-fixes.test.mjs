import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');
const read = (relPath) => fs.readFileSync(path.join(root, relPath), 'utf8');

function loadTs(relPath) {
  const js = ts.transpileModule(read(relPath), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
}

const mpvSource = read('src/lib/hooks/useMpvPlayer.ts');
const engineHookSource = read('src/lib/hooks/usePlayerEngine.ts');
const playerPageSource = read('src/pages/PlayerPage.tsx');

const sliceBetween = (source, start, end) => {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `missing ${start}`);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `missing ${end} after ${start}`);
  return source.slice(from, to);
};

test('episode fallback accepts punctuated numbers only with a season title', async () => {
  const { episodeTargetFromMetadata } = await loadTs('src/lib/player/episodeFile.ts');
  assert.deepEqual(episodeTargetFromMetadata(undefined, '1. Pilot', 'Season 1'), { season: 1, episode: 1 });
  assert.deepEqual(episodeTargetFromMetadata(undefined, '10.', 'Season 1'), { season: 1, episode: 10 });
  assert.deepEqual(episodeTargetFromMetadata(undefined, 'Chapter 3: The Return', 'Season 1'), { season: 1, episode: 3 });
  assert.deepEqual(episodeTargetFromMetadata(undefined, 'Part 4) Finale', 'Season 2'), { season: 2, episode: 4 });
  assert.deepEqual(episodeTargetFromMetadata(undefined, '10.'), { season: undefined, episode: 10 });

  // Without a season title, titles that are not just a number stay movie-safe.
  assert.equal(episodeTargetFromMetadata(undefined, '1. Pilot'), undefined);
  assert.equal(episodeTargetFromMetadata(undefined, 'Chapter 3: The Return'), undefined);
  assert.equal(episodeTargetFromMetadata(undefined, '300: Rise of an Empire'), undefined);
});

test('episode fallback ignores resolution, codec, year and decimal tokens', async () => {
  const { episodeTargetFromMetadata } = await loadTs('src/lib/player/episodeFile.ts');
  for (const title of [
    'Pilot 1080p',
    'Pilot 720p.',
    'Pilot x264',
    'Blade Runner 2049',
    'Pilot 2049.',
    'Pilot 5.1',
    'Pilot 1080i',
    'Pilot 108p',
  ]) {
    assert.equal(episodeTargetFromMetadata(undefined, title, 'Season 1'), undefined, title);
  }
  assert.deepEqual(episodeTargetFromMetadata(undefined, 'Pilot 1080p 7', 'Season 1'), { season: 1, episode: 7 });
});

test('mergeExternalSubtitles keeps the first entry per URL and drops URL-less entries', async () => {
  const { mergeExternalSubtitles } = await loadTs('src/lib/player/PlayerEngine.ts');
  const merged = mergeExternalSubtitles(
    [{ url: 'a.srt', language: 'en' }, { title: 'no url' }],
    null,
    [{ uri: 'a.srt', language: 'fr' }, { uri: 'b.srt' }],
    undefined,
  );
  assert.deepEqual(merged, [{ url: 'a.srt', language: 'en' }, { uri: 'b.srt' }]);
});

test('mpv subtitle proxy requests raw bytes with raw=true', () => {
  assert.match(mpvSource, /params\.set\("raw",\s*"true"\)/);
  assert.doesNotMatch(mpvSource, /params\.set\("raw",\s*"1"\)/);
});

test('mpv torrent catch keeps the torrent on abort and releases it only for the current failed load', () => {
  const torrentCatch = sliceBetween(mpvSource, 'const aborted =', '} else if (localBaseDir)');
  const abortBranch = sliceBetween(torrentCatch, 'if (aborted) {', 'throw e;');
  assert.doesNotMatch(abortBranch, /deleteTorrentStream|releaseActiveTorrent|currentActiveTorrentInfoHash\s*=/);
  assert.match(torrentCatch, /isStale\(\)/);
  assert.match(
    torrentCatch,
    /currentActiveTorrentInfoHash === loadTorrentHash &&\s*currentActiveTorrentUrl === url\s*\)\s*\{\s*releaseActiveTorrent\(\)/,
  );
});

test('mpv tracks a newly added torrent before bailing on a stale load', () => {
  const addBlock = sliceBetween(mpvSource, 'const addData = await addRes.json();', 'loadTorrentHash = infoHash;');
  const trackAt = addBlock.indexOf('trackAddedTorrent(infoHash, url)');
  const staleAt = addBlock.indexOf('if (isStale())');
  assert.ok(trackAt >= 0 && staleAt > trackAt, 'torrent must be tracked before the stale check');
  const postCall = sliceBetween(mpvSource, '/torrents?overwrite=true`', ');');
  assert.doesNotMatch(postCall, /signal/, 'the add request must not be abortable mid-flight');

  const tracker = sliceBetween(mpvSource, 'const trackAddedTorrent =', '\n};');
  assert.match(tracker, /acquireTorrentConsumer\(infoHash\)/);
  assert.match(tracker, /latestRequestedMpvUrl !== url[\s\S]*deleteTorrentStream\(infoHash\)/);
});

test('mpv stats poll rethrows non-network errors such as "Torrent error"', () => {
  const poll = sliceBetween(mpvSource, '/stats/v1`', 'await new Promise((r) => setTimeout(r, 500));');
  assert.match(poll, /throw new Error\(`Torrent error: /);
  assert.match(poll, /if \(!\(err instanceof TypeError \|\| err instanceof SyntaxError\)\)\s*throw err;/);
});

test('mpv ignores file-loaded and end-file errors until the current load issued loadfile', () => {
  const issue = sliceBetween(mpvSource, 'issuedLoadSeqRef.current = myLoadSeq;', '} catch (err: any) {');
  assert.match(issue, /^issuedLoadSeqRef\.current = myLoadSeq;\s*await command\("loadfile"/);
  const fileLoaded = sliceBetween(mpvSource, 'if (event.event === "file-loaded") {', 'if (event.event === "seek")');
  const guardAt = fileLoaded.indexOf('if (issuedLoadSeqRef.current !== loadedSeq)');
  assert.ok(guardAt >= 0);
  for (const marker of ['isLoadingNewFileRef.current = false', 'onFileLoaded', 'fileLoadedRef.current = true', 'pendingSubsRef.current']) {
    assert.ok(fileLoaded.indexOf(marker) > guardAt, `${marker} must come after the guard`);
  }
  assert.match(fileLoaded, /void fetchTracks\(\)/);
  const endFile = sliceBetween(mpvSource, 'if (event.event === "end-file") {', 'setCurrentTime(0);');
  assert.match(endFile, /reason === "error" &&\s*issuedLoadSeqRef\.current === loadSeqRef\.current/);
});

test('mpv loadFile resets per-file state before its first await', () => {
  const start = sliceBetween(mpvSource, 'latestRequestedMpvUrl = url;', 'let loadTorrentHash');
  const firstAwait = start.search(/^\s*await /m);
  assert.ok(firstAwait > 0);
  const beforeAwait = start.slice(0, firstAwait);
  for (const marker of [
    'fileLoadedRef.current = false',
    'trackFetchSeqRef.current++',
    'chapterFetchSeqRef.current++',
    'pendingSubsRef.current = ',
    'addedSubUrlsRef.current = new Set()',
    'thumbnailSourceRef.current = null',
    'setTracks([])',
    'setVideoHeight(0)',
    'isLoadingNewFileRef.current = true',
  ]) {
    assert.ok(beforeAwait.includes(marker), `${marker} must run synchronously`);
  }
  const fetchTracks = sliceBetween(mpvSource, 'const fetchTracks = useCallback', 'const fetchChapters');
  assert.match(fetchTracks, /seq !== trackFetchSeqRef\.current \|\| isLoadingNewFileRef\.current/);
  const setExternal = sliceBetween(mpvSource, 'const setExternalSubtitles = useCallback', 'const updateSubtitleSettings');
  assert.match(setExternal, /const seq = loadSeqRef\.current;[\s\S]*addExternalSubs\(subs, seq\)/);
  assert.match(mpvSource, /async \(subs: ExternalSubtitle\[\], expectedSeq: number = loadSeqRef\.current\)/);
});

test('mpv loadFile reports errors only for the current load and resets torrent cache options', () => {
  const outerCatch = sliceBetween(mpvSource, 'await command("loadfile", [finalUrl, "replace"]);', 'const requestThumbnail');
  const staleAt = outerCatch.indexOf('if (myLoadSeq !== loadSeqRef.current) return;');
  assert.ok(staleAt >= 0 && staleAt < outerCatch.indexOf('setPlaybackError('));
  const nonTorrent = sliceBetween(mpvSource, '// Reset every torrent-only option', 'const thumbnailHeaders');
  for (const prop of ['cache', 'cache-pause-wait', 'cache-secs', 'demuxer-max-bytes', 'demuxer-readahead-secs', 'stream-lavf-o']) {
    assert.ok(nonTorrent.includes(`setProperty("${prop}"`), `${prop} must be reset`);
  }
  const finalStage = sliceBetween(mpvSource, 'await new Promise((r) => setTimeout(r, 400));', 'await command("loadfile"');
  assert.ok(finalStage.indexOf('if (isStale()) return;') < finalStage.indexOf('thumbnailSourceRef.current = {'));
});

test('usePlayerEngine merges queued subs into a queued load and destroy clears every queue', () => {
  const setup = sliceBetween(engineHookSource, 'const queuedExternalSubs', 'if (pendingAudioDelayRef.current !== null)');
  assert.match(setup, /subtitles: mergeExternalSubtitles\(\s*pendingLoadRef\.current\.subtitles,\s*queuedExternalSubs/);
  const destroy = sliceBetween(engineHookSource, 'destroyPlayer: async () => {', 'setProperty: async');
  for (const ref of ['pendingVolumeRef', 'pendingExternalSubsRef', 'pendingAudioDelayRef', 'pendingSubtitleDelayRef', 'pendingLoadRef']) {
    assert.match(destroy, new RegExp(`${ref}\\.current = null`));
  }
  assert.match(destroy, /pendingPropertiesRef\.current = \{\}/);
});

test('PlayerPage reapplies the saved rate on engine change and skips episode data for movies', () => {
  assert.match(playerPageSource, /prevEngineSpeedRef\.current = null;\s*\}, \[activeEngine\]\);/);
  assert.match(playerPageSource, /\}, \[activeEngine, mpv\.isInitialized, mpv\.speed\]\);/);
  const torrentCalls = playerPageSource.match(/resolveTorrentStreamUrl\(playUrl,[^;]*;/g) || [];
  assert.equal(torrentCalls.length, 2);
  for (const call of torrentCalls) {
    assert.match(call, /state\.type !== "movie"[\s\S]*: undefined\)/);
  }
});

test('PlayerPage applies track preferences only to tracks reported after the load started', () => {
  assert.match(playerPageSource, /tracksAtLoadStartRef\.current = mpvRef\.current\.tracks;\s*setActiveLoadKey\(loadKey\);/);
  assert.match(
    playerPageSource,
    /if \(mpv\.tracks\.length === 0 \|\| mpv\.tracks === tracksAtLoadStartRef\.current\) return;/,
  );
});

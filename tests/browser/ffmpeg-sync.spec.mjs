import {test, expect} from '@playwright/test';
import {existsSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const ffmpeg = fileURLToPath(new URL('../../src-tauri/resources/ffmpeg-sidecar/ffmpeg.exe', import.meta.url));

test.beforeEach(async ({page}) => {
  await page.route('**/sync.html', route => route.fulfill({
    contentType: 'text/html',
    body: '<body style="margin:0;background:black"><video width="640" height="360"></video></body>',
  }));
  await page.goto('/sync.html');
  await page.evaluate(async () => {
    const {HtmlVideoEngine} = await import('/src/lib/player/HtmlVideoEngine.ts');
    window.video = document.querySelector('video');
    window.engine = new HtmlVideoEngine(video);
  });
});

test('manual sync shifts every native cue, leaves metadata alone and resets without drift', async ({page}) => {
  const starts = await page.evaluate(() => {
    const captions = video.addTextTrack('captions');
    const metadata = video.addTextTrack('metadata');
    captions.mode = metadata.mode = 'hidden';
    const cues = [1, 2, 3].map(t => new VTTCue(t, t + 0.5, String(t)));
    cues.forEach(cue => captions.addCue(cue));
    metadata.addCue(new VTTCue(1, 2, 'chapter'));
    return [3000, -500, 0].map(delay => {
      engine.setSubtitleDelay(delay);
      return [...cues.map(cue => cue.startTime), metadata.cues[0].startTime];
    });
  });
  expect(starts).toEqual([[4, 5, 6, 1], [0.5, 1.5, 2.5, 1], [1, 2, 3, 1]]);
});

test('negative native delay collapses expired cues to zero instead of piling them at 0.05s', async ({page}) => {
  const ranges = await page.evaluate(() => {
    const captions = video.addTextTrack('captions');
    captions.mode = 'hidden';
    const cue = new VTTCue(1, 2, 'Early');
    captions.addCue(cue);
    engine.setSubtitleDelay(-5000);
    const collapsed = [cue.startTime, cue.endTime];
    engine.setSubtitleDelay(0);
    return { collapsed, restored: [cue.startTime, cue.endTime] };
  });
  expect(ranges).toEqual({ collapsed: [0, 0], restored: [1, 2] });
});

test('remote subtitle delay forward and back refetches skipped gaps', async ({page}) => {
  const windows = await page.evaluate(async () => {
    const starts = [];
    const fmt = (sec) => {
      const h = String(Math.floor(sec / 3600)).padStart(2, '0');
      const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
      const s = String(Math.floor(sec % 60)).padStart(2, '0');
      return `${h}:${m}:${s},000`;
    };
    window.__TAURI_INTERNALS__ = {
      invoke: async (command, args) => {
        if (command !== 'extract_subtitle_window') throw new Error(command);
        starts.push(args.startTime);
        return `1\n${fmt(args.startTime)} --> ${fmt(args.startTime + 60)}\nCue\n`;
      },
    };
    engine.queueSubtitleRender = async () => {};
    engine.currentSource = 'https://media.example/gap.mkv';
    engine.updateState({ currentTime: 120 });
    await engine.selectTrack('sid', 2);
    engine.setSubtitleDelay(-180000);
    await new Promise((r) => setTimeout(r, 0));
    engine.setSubtitleDelay(-100000);
    await new Promise((r) => setTimeout(r, 0));
    engine.setSubtitleDelay(0);
    await new Promise((r) => setTimeout(r, 0));
    engine.setSubtitleDelay(60000);
    await new Promise((r) => setTimeout(r, 0));
    return starts;
  });
  expect(windows).toEqual([120, 300, 220, 60]);
});

test('remote subtitle windows use the adjusted clock, including after a backward seek', async ({page}) => {
  const windows = await page.evaluate(async () => {
    const starts = [];
    window.__TAURI_INTERNALS__ = {
      invoke: async (command, args) => {
        if (command !== 'extract_subtitle_window') throw new Error(command);
        starts.push(args.startTime);
        return '1\n00:02:10,000 --> 00:02:12,000\nMarker\n';
      },
    };
    engine.queueSubtitleRender = async () => {};
    engine.currentSource = 'https://media.example/test.mkv';
    engine.updateState({currentTime: 120});
    engine.setSubtitleDelay(1500);
    await engine.selectTrack('sid', 2);
    engine.setSubtitleDelay(12000);
    await Promise.resolve();
    engine.usesRemuxClock = true;
    engine.timelineOffset = 50;
    video.dispatchEvent(new Event('seeked'));
    return starts;
  });
  expect(windows).toEqual([118.5, 108, 38]);
});

test('FFmpeg restart preserves position and subtitle delay in paused and playing MSE video', async ({page}) => {
  test.skip(!existsSync(ffmpeg), 'Requires the desktop FFmpeg sidecar');
  const movie = execFileSync(ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=25:d=6',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=6',
    '-c:v', 'libx264', '-bf', '2', '-c:a', 'aac', '-avoid_negative_ts', 'make_zero',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1',
  ], {windowsHide: true});
  const requests = [];
  await page.route('**/remux**', route => {
    const {pathname, searchParams} = new URL(route.request().url());
    const headers = {'Access-Control-Allow-Origin': '*'};
    if (pathname === '/remux/info') {
      const request = requests.find(r => r.session_id === searchParams.get('session_id'));
      if (!request) return route.fulfill({headers, status: 204});
      return route.fulfill({headers, json: {
        session_id: searchParams.get('session_id'), generation: Number(searchParams.get('generation')),
        requested_start: Number(request.start), source_reference_pts: 5, output_reference_pts: 0.08,
      }});
    }
    if (pathname === '/remux/cancel') return route.fulfill({headers, status: 204});
    requests.push(Object.fromEntries(searchParams));
    return route.fulfill({headers, contentType: 'video/mp4', body: movie});
  });
  await page.evaluate(async () => {
    engine.currentSource = 'test.mkv';
    engine.proxyPort = 1427;
    engine.playbackMode = 'remux';
    engine.updateState({audioTracks: [{id: 1, codec: 'aac'}]});
    await engine.startStream(7.3, false);
    await engine.jassub.setTrackContent('1\n00:00:07,100 --> 00:00:07,600\nSubtitle marker\n');
  });
  const visible = async () => {
    // The JASSUB canvas is owned by a worker. Check its composited pixels
    // over the black video, including while frame callbacks are paused.
    const png = await page.screenshot({clip: {x: 0, y: 0, width: 640, height: 360}});
    return page.evaluate(async bytes => {
      const bitmap = await createImageBitmap(new Blob([bytes], {type: 'image/png'}));
      const ctx = new OffscreenCanvas(640, 360).getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      return ctx.getImageData(0, 0, 640, 360).data.some((v, i) => i % 4 === 0 && v > 160);
    }, new Uint8Array(png));
  };
  expect(await page.evaluate(() => video.currentTime)).toBeCloseTo(2.38, 2);
  await expect.poll(visible).toBe(true);
  await page.evaluate(() => video.dispatchEvent(new Event('waiting')));
  for (const delay of [500, 0, -500]) {
    await page.evaluate(ms => engine.setSubtitleDelay(ms), delay);
    await expect.poll(visible).toBe(delay === 0);
  }
  await page.evaluate(() => engine.setAudioDelay(-500));
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1]).toMatchObject({start: '7.300', audio_delay: '-500'});
  await page.waitForFunction(() => !engine.isPreparingRemuxPreroll && video.readyState >= 2);
  expect(await page.evaluate(() => video.paused)).toBe(true);
  expect(await page.evaluate(() => video.currentTime)).toBeCloseTo(2.38, 2);
  await expect.poll(visible).toBe(false);
  await page.evaluate(async () => {
    engine.setSubtitleDelay(1000);
    await engine.play();
  });
  await expect.poll(visible, {intervals: [50]}).toBe(true);
  await expect.poll(visible).toBe(false);
  const before = await page.evaluate(() => {
    engine.setAudioDelay(500);
    return video.currentTime;
  });
  await expect.poll(() => requests.length).toBe(3);
  expect(requests[2].audio_delay).toBe('500');
  await page.waitForFunction(() => !engine.isPreparingRemuxPreroll && !video.paused);
  expect(await page.evaluate(() => video.currentTime)).toBeGreaterThanOrEqual(before);
  expect(await page.evaluate(() => engine.state.subtitleDelay)).toBe(1000);
});

async function captureRemuxRequest(page, setup) {
  const captured = [];
  await page.route('**/remux**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/remux') captured.push(Object.fromEntries(url.searchParams));
    return route.fulfill({headers: {'Access-Control-Allow-Origin': '*'}, status: 204});
  });
  await page.evaluate(async body => {
    engine.currentSource = 'https://media.example/movie.mkv';
    engine.proxyPort = 1427;
    engine.playbackMode = 'remux';
    new Function('engine', body)(engine);
    await engine.startStream(0, false).catch(() => {});
  }, setup);
  await expect.poll(() => captured.length).toBeGreaterThan(0);
  return captured[0];
}

test('silent video remux sends no_audio=true without an audio index', async ({page}) => {
  const query = await captureRemuxRequest(page, 'engine.probedAudioCount = 0; engine.hasProbedAudioTracks = false; engine.selectedAudioIndex = null;');
  expect(query.no_audio).toBe('true');
  expect(query.audio_index).toBeUndefined();
});

test('placeholder audio track after a failed probe sends no audio index', async ({page}) => {
  const query = await captureRemuxRequest(page, 'engine.probedAudioCount = null; engine.hasProbedAudioTracks = false; engine.updateState({audioTracks: [{id: 0, codec: "aac"}]});');
  expect(query.no_audio).toBeUndefined();
  expect(query.audio_index).toBeUndefined();
});

test('repeated timeupdates reuse the in-flight subtitle window instead of restarting it', async ({page}) => {
  const starts = await page.evaluate(async () => {
    const starts = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    window.__TAURI_INTERNALS__ = {
      invoke: async (command, args) => {
        if (command !== 'extract_subtitle_window') throw new Error(command);
        starts.push(args.startTime);
        await gate;
        return '1\n00:10:00,000 --> 00:10:02,000\nLate\n';
      },
    };
    engine.queueSubtitleRender = async () => {};
    engine.currentSource = 'https://media.example/storm.mkv';
    engine.updateState({currentTime: 300});
    const selecting = engine.selectTrack('sid', 2);
    for (let t = 300.25; t < 302; t += 0.25) {
      engine.updateState({currentTime: t});
      await engine.maybeExtendSubtitleWindow(t);
    }
    release();
    await selecting;
    return starts;
  });
  expect(starts).toHaveLength(1);
  expect(starts[0]).toBeGreaterThanOrEqual(300);
  expect(starts[0]).toBeLessThan(302);
});
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('../src/lib/player/mseBufferPump.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;
const { pumpMseStream } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);

function createReader(chunks) {
  let index = 0;
  let cancelled = false;
  return {
    get cancelled() { return cancelled; },
    async read() {
      if (index >= chunks.length) return { done: true, value: undefined };
      return { done: false, value: chunks[index++] };
    },
    async cancel() { cancelled = true; },
    releaseLock() {},
  };
}

function ranges(list) {
  return {
    get length() { return list.length; },
    start: (i) => list[i][0],
    end: (i) => list[i][1],
  };
}

function createBuffer(onAppend) {
  const listeners = new Map();
  const buffer = {
    updating: false,
    buffered: ranges([]),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    appendBuffer(part) {
      onAppend(part, buffer);
      queueMicrotask(() => {
        for (const fn of [...(listeners.get('updateend') || [])]) fn();
      });
    },
    remove() {
      queueMicrotask(() => {
        for (const fn of [...(listeners.get('updateend') || [])]) fn();
      });
    },
  };
  return buffer;
}

const limits = { aheadSeconds: 60, behindSeconds: 15, maxBytes: 512 * 1024, pollMs: 5 };

test('a fragment larger than the byte budget is appended to completion instead of failing', async () => {
  let appendedBytes = 0;
  let ended = false;
  const video = { currentTime: 0, paused: false };
  let playback = null;
  const buffer = createBuffer((part, buf) => {
    appendedBytes += part.byteLength;
    // The fragment only becomes playable once all of it is appended.
    if (appendedBytes >= 600 * 1024) {
      buf.buffered = ranges([[0, 10]]);
      playback = setInterval(() => { video.currentTime = Math.min(10, video.currentTime + 1); }, 5);
    }
  });
  try {
    await pumpMseStream({
      reader: createReader([new Uint8Array(600 * 1024)]),
      buffer,
      mediaSource: { readyState: 'open', endOfStream() { ended = true; } },
      video,
      signal: new AbortController().signal,
      limits,
    });
  } finally {
    clearInterval(playback);
  }
  assert.equal(appendedBytes, 600 * 1024);
  assert.equal(ended, true);
});

test('an oversized fragment split across reads keeps reading until it completes', async () => {
  let appendedBytes = 0;
  const chunk = () => new Uint8Array(300 * 1024);
  const buffer = createBuffer((part, buf) => {
    appendedBytes += part.byteLength;
    if (appendedBytes >= 900 * 1024) buf.buffered = ranges([[0, 4]]);
  });
  const controller = new AbortController();
  const run = pumpMseStream({
    reader: createReader([chunk(), chunk(), chunk(), chunk()]),
    buffer,
    mediaSource: { readyState: 'open', endOfStream() {} },
    video: { currentTime: 0, paused: true },
    signal: controller.signal,
    limits,
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  // Paused with a complete, over-budget fragment: reading stops after it.
  assert.equal(appendedBytes, 900 * 1024);
  controller.abort();
  await assert.rejects(run, (error) => error.name === 'AbortError');
});
test('completed bytes over budget still pause reads while enough is buffered', async () => {
  let appends = 0;
  const buffer = createBuffer((part, buf) => {
    appends += 1;
    buf.buffered = ranges([[0, appends * 5]]);
  });
  const controller = new AbortController();
  const reader = createReader(Array.from({ length: 10 }, () => new Uint8Array(256 * 1024)));
  const run = pumpMseStream({
    reader,
    buffer,
    mediaSource: { readyState: 'open', endOfStream() {} },
    video: { currentTime: 0, paused: true },
    signal: controller.signal,
    limits,
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(appends, 2, 'waits once 512 KiB of complete fragments are buffered');
  controller.abort();
  await assert.rejects(run, (error) => error.name === 'AbortError');
});

test('QuotaExceededError while paused waits for a seek instead of killing the stream', async () => {
  const video = { currentTime: 0, paused: true };
  let quotaErrors = 0;
  const buffer = createBuffer((part, buf) => {
    if (video.currentTime === 0) {
      quotaErrors += 1;
      throw new DOMException('Quota full', 'QuotaExceededError');
    }
    buf.buffered = ranges([[5, 20]]);
  });
  let ended = false;
  setTimeout(() => { video.currentTime = 5; }, 400);
  await pumpMseStream({
    reader: createReader([new Uint8Array(64 * 1024)]),
    buffer,
    mediaSource: { readyState: 'open', endOfStream() { ended = true; } },
    video,
    signal: new AbortController().signal,
    limits: { ...limits, maxBytes: 1024 * 1024 },
  });
  assert.ok(quotaErrors > 10, `retried past the old limit (${quotaErrors})`);
  assert.equal(ended, true);
});

test('paused quota wait still honors abort', async () => {
  const controller = new AbortController();
  const reader = createReader([new Uint8Array(64 * 1024)]);
  const buffer = createBuffer(() => {
    throw new DOMException('Quota full', 'QuotaExceededError');
  });
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(
    pumpMseStream({
      reader,
      buffer,
      mediaSource: { readyState: 'open', endOfStream() {} },
      video: { currentTime: 0, paused: true },
      signal: controller.signal,
      limits: { ...limits, maxBytes: 1024 * 1024 },
    }),
    (error) => error.name === 'AbortError',
  );
  assert.equal(reader.cancelled, true);
});

test('repeated QuotaExceededError while playing and starved still terminates', async () => {
  const buffer = createBuffer(() => {
    throw new DOMException('Quota full', 'QuotaExceededError');
  });
  await assert.rejects(
    pumpMseStream({
      reader: createReader([new Uint8Array(64 * 1024)]),
      buffer,
      mediaSource: { readyState: 'open', endOfStream() {} },
      video: { currentTime: 0, paused: false },
      signal: new AbortController().signal,
      limits: { ...limits, maxBytes: 1024 * 1024 },
    }),
    /quota exceeded/i,
  );
});

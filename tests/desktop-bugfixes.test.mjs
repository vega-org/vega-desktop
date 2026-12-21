import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');

function loadTsModule(relPath) {
  const fullPath = path.join(root, relPath);
  const source = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const encoded = Buffer.from(transpiled, 'utf8').toString('base64');
  return import(`data:text/javascript;base64,${encoded}`);
}

test('Issue #22: repairs Bengali Windows-1252 double-encoded UTF-8 mojibake including C1 pass-through bytes', async () => {
  const { repairMojibake, decodeSubtitleBytes, getMpvSubtitleCodepage } = await loadTsModule(
    'src/lib/player/subtitleEncoding.ts',
  );

  // Exact mojibake patterns observed in Issue #22 screenshot:
  // "কী করব, বলো।" and "এটা" (contains U+008F / 0x8F undefined Win-1252 byte and Ÿ / 0x9F)
  const mojibake1 = '1\n00:00:01,000 --> 00:00:05,000\nà¦•à§€ à¦•à¦°à¦¬, à¦¬à¦²à§‹à¥¤';
  assert.equal(repairMojibake(mojibake1), '1\n00:00:01,000 --> 00:00:05,000\nকী করব, বলো।');

  const mojibake2 = 'à¦\u008fà¦Ÿà¦¾ à¦¬à¦¾à¦‚à¦²à¦¾';
  assert.equal(repairMojibake(mojibake2), 'এটা বাংলা');

  // UTF-8 bytes of the mojibake string decoded through decodeSubtitleBytes("auto")
  const bytes = new TextEncoder().encode(mojibake1);
  assert.equal(
    decodeSubtitleBytes(bytes, 'auto', 'text/plain; charset=utf-8'),
    '1\n00:00:01,000 --> 00:00:05,000\nকী করব, বলো।',
  );

  // Valid UTF-8 Bengali & European accented text must remain untouched
  const validBengali = 'আমি বাংলা দেখতে পাচ্ছি।';
  assert.equal(repairMojibake(validBengali), validBengali);

  const validFrench = "À la maison, c'est déjà l'été !";
  assert.equal(repairMojibake(validFrench), validFrench);

  // UTF-16 LE BOM subtitle decoding
  const utf16Sample = '1\n00:00:01,000 --> 00:00:02,000\nবাংলা';
  const utf16Buf = new Uint8Array(2 + utf16Sample.length * 2);
  utf16Buf[0] = 0xff;
  utf16Buf[1] = 0xfe;
  for (let i = 0; i < utf16Sample.length; i++) {
    const code = utf16Sample.charCodeAt(i);
    utf16Buf[2 + i * 2] = code & 0xff;
    utf16Buf[2 + i * 2 + 1] = code >> 8;
  }
  assert.equal(decodeSubtitleBytes(utf16Buf, 'auto'), utf16Sample);

  // MPV codepage mapping
  assert.equal(getMpvSubtitleCodepage('auto'), 'auto');
  assert.equal(getMpvSubtitleCodepage('utf-8'), 'utf8');
  assert.equal(getMpvSubtitleCodepage('windows-1252'), 'cp1252');
});

test('Issue #32: Sidebar marks restored sub-routes and MetaPage/CatalogPage honor sidebarRestoreRoot', () => {
  const sidebar = fs.readFileSync(path.join(root, 'src/components/layout/Sidebar.tsx'), 'utf8');
  const meta = fs.readFileSync(path.join(root, 'src/pages/MetaPage.tsx'), 'utf8');
  const catalog = fs.readFileSync(path.join(root, 'src/pages/CatalogPage.tsx'), 'utf8');

  assert.match(sidebar, /sidebarRestoreRoot:\s*destinationRoot/);
  assert.match(meta, /sidebarRestoreRoot/);
  assert.match(catalog, /sidebarRestoreRoot/);
  // Also verify double-decode bug is gone in MetaPage & DownloadsSeriesPage
  assert.doesNotMatch(meta, /decodeURIComponent\(url \|\| ""\)/);
  const series = fs.readFileSync(path.join(root, 'src/pages/DownloadsSeriesPage.tsx'), 'utf8');
  assert.doesNotMatch(series, /decodeURIComponent\(showName \|\| ""\)/);
});

test('Issue #13: HtmlVideoEngine preserves buffered cache on in-range seek and VLC uses local proxy + safe Rust launcher', () => {
  const engine = fs.readFileSync(path.join(root, 'src/lib/player/HtmlVideoEngine.ts'), 'utf8');
  const player = fs.readFileSync(path.join(root, 'src/pages/PlayerPage.tsx'), 'utf8');
  const libRs = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
  const guardRs = fs.readFileSync(path.join(root, 'src-tauri/src/process_guard.rs'), 'utf8');

  // Direct play with headers uses /source proxy instead of spawning FFmpeg remux
  assert.match(engine, /\/source\?\$\{directParams\.toString\(\)\}/);
  // In-range seek inside remux buffered ranges avoids startStream
  assert.match(engine, /const mediaTarget = clamped - this\.timelineOffset;/);
  // VLC prepares proxy URL for streams with headers / HLS
  assert.match(player, /prepareVlcPlaybackTarget/);
  // Rust VLC launcher strips \\?\ prefix, passes -- option terminator, and breaks away from Job Object
  assert.match(libRs, /strip_prefix\(r"\\\\\?\\"\)/);
  assert.match(libRs, /(?:command\.arg\("--"\)|args\.push\("--"\.to_string\(\)\))/);
  assert.match(libRs, /CREATE_BREAKAWAY_FROM_JOB/);
  assert.match(guardRs, /JOB_OBJECT_LIMIT_BREAKAWAY_OK/);
});

test('Rust backend safety checks: main-window teardown guard, NAT64, loopback ffmpeg_input_url, UTF-8 safe log slice', () => {
  const libRs = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
  const publicNetRs = fs.readFileSync(path.join(root, 'src-tauri/src/public_network.rs'), 'utf8');
  const streamRs = fs.readFileSync(path.join(root, 'src-tauri/src/stream_server.rs'), 'utf8');
  const probeRs = fs.readFileSync(path.join(root, 'src-tauri/src/media_probe.rs'), 'utf8');

  assert.match(libRs, /if window\.label\(\) == "main"/);
  assert.match(publicNetRs, /0x00, 0x64, 0xff, 0x9b/);
  assert.match(streamRs, /is_loopback/);
  assert.match(streamRs, /route\("\/subtitle"/);
  assert.match(streamRs, /parse_ffmpeg_source_video_pts\(&text, seek_start\.unwrap_or\(0\.0\)\)/);
  assert.match(probeRs, /\.arg\("-copyts"\)\s*\.arg\("-start_at_zero"\)/);
  assert.doesNotMatch(probeRs, /&clean_source\[\.\.clean_source\.len\(\)\.min\(80\)\]/);
  assert.match(probeRs, /kill_on_drop\(true\)/);

  const engine = fs.readFileSync(path.join(root, 'src/lib/player/HtmlVideoEngine.ts'), 'utf8');
  assert.match(engine, /applyNativeTextTrackDelay/);
  assert.match(engine, /SUBTITLE_FRAG_PROCESSED/);
});

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const COLLECT_SCRIPT = path.resolve(import.meta.dirname, '../collect-action-build.cjs');
const updateActionBuildRelease = require('../update-action-build-release.cjs');

const SHA = 'a'.repeat(40);

const PLATFORM_FIXTURES = {
  macos: [
    {dir: 'src-tauri/target/universal-apple-darwin/release/bundle/dmg', file: 'Vega_3.0.0_universal.dmg', kind: 'macos-dmg'},
    {dir: 'src-tauri/target/universal-apple-darwin/release/bundle/macos', file: 'Vega_universal.app.tar.gz', kind: 'macos-app-tar-gz', requiresSig: true},
  ],
  linux: [
    {dir: 'src-tauri/target/release/bundle/appimage', file: 'Vega_3.0.0_amd64.AppImage', kind: 'linux-appimage', requiresSig: true},
    {dir: 'src-tauri/target/release/bundle/deb', file: 'Vega_3.0.0_amd64.deb', kind: 'linux-deb', requiresSig: true},
    {dir: 'src-tauri/target/release/bundle/rpm', file: 'Vega-3.0.0-1.x86_64.rpm', kind: 'linux-rpm', requiresSig: true},
  ],
  'windows-x64': [
    {dir: 'src-tauri/target/release/bundle/nsis', file: 'Vega_3.0.0_x64-setup.exe', kind: 'windows-x64-nsis', requiresSig: true},
  ],
  'windows-arm64': [
    {dir: 'src-tauri/target/aarch64-pc-windows-msvc/release/bundle/nsis', file: 'Vega_3.0.0_arm64-setup.exe', kind: 'windows-arm64-nsis', requiresSig: true},
  ],
  'windows-store': [
    {dir: 'store-bundle', file: 'Vega_3.0.0_x64_arm64.msixbundle', kind: 'windows-msixbundle'},
  ],
};

const expectedFilesFor = entries =>
  entries.flatMap(entry =>
    entry.requiresSig
      ? [
          {kind: entry.kind, name: entry.file, content: `bytes:${entry.file}`},
          {kind: `${entry.kind}-sig`, name: `${entry.file}.sig`, content: `sig:${entry.file}`},
        ]
      : [{kind: entry.kind, name: entry.file, content: `bytes:${entry.file}`}],
  );

const ALL_PLATFORM_ASSETS = [
  {id: 1, name: 'Vega_2.4.0_universal.dmg'},
  {id: 2, name: 'Vega_universal.app.tar.gz'},
  {id: 3, name: 'Vega_universal.app.tar.gz.sig'},
  {id: 4, name: 'Vega_2.4.0_amd64.AppImage'},
  {id: 5, name: 'Vega_2.4.0_amd64.AppImage.sig'},
  {id: 6, name: 'Vega_2.4.0_amd64.deb'},
  {id: 7, name: 'Vega_2.4.0_amd64.deb.sig'},
  {id: 8, name: 'Vega-2.4.0-1.x86_64.rpm'},
  {id: 9, name: 'Vega-2.4.0-1.x86_64.rpm.sig'},
  {id: 10, name: 'Vega_2.4.0_x64-setup.exe'},
  {id: 11, name: 'Vega_2.4.0_x64-setup.exe.sig'},
  {id: 12, name: 'Vega_2.4.0_arm64-setup.exe'},
  {id: 13, name: 'Vega_2.4.0_arm64-setup.exe.sig'},
  {id: 14, name: 'Vega_2.4.0_x64_arm64.msixbundle'},
];

const withTempDir = async fn => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-action-build-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
};

const writeBundleFixture = (root, entries, version = '3.0.0') => {
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({version}));
  for (const entry of entries) {
    const dirPath = path.join(root, entry.dir);
    fs.mkdirSync(dirPath, {recursive: true});
    fs.writeFileSync(path.join(dirPath, entry.file), entry.content ?? `bytes:${entry.file}`);
    if (entry.requiresSig && !entry.skipSig) {
      fs.writeFileSync(path.join(dirPath, `${entry.file}.sig`), entry.sigContent ?? `sig:${entry.file}`);
    }
  }
};

const runCollector = (cwd, platform, outDir) =>
  spawnSync(process.execPath, [COLLECT_SCRIPT, platform, outDir], {cwd, encoding: 'utf8'});

const writeCollectedDir = (root, platform, version = '3.0.0') => {
  const outDir = path.join(root, `out-${platform}`);
  fs.mkdirSync(outDir, {recursive: true});
  const files = expectedFilesFor(PLATFORM_FIXTURES[platform]).map(({kind, name, content}) => {
    fs.writeFileSync(path.join(outDir, name), content);
    return {kind, name};
  });
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify({platform, version, files}, null, 2));
  return outDir;
};

const createMockGithub = ({
  mainSha = SHA,
  releases = [{id: 100, tag_name: 'action-build', draft: true}],
  releasePages,
  createdRelease = {id: 202, tag_name: 'action-build', draft: true},
  existingAssets = ALL_PLATFORM_ASSETS,
  failUploads = 0,
  tagExists = false,
} = {}) => {
  const calls = [];
  let assets = [...existingAssets];
  let listReleasesCall = 0;
  let uploadFailuresLeft = failUploads;
  let nextAssetId = 1000;

  const github = {
    paginate: async method => method(),
    rest: {
      git: {
        getRef: async args => {
          calls.push(['getRef', args]);
          if (args.ref === 'tags/action-build' && !tagExists) {
            const error = new Error('Not Found');
            error.status = 404;
            throw error;
          }
          return {data: {object: {sha: args.ref === 'heads/main' ? mainSha : '0'.repeat(40)}}};
        },
        updateRef: async args => {
          calls.push(['updateRef', args]);
          return {data: {}};
        },
      },
      repos: {
        listReleases: async () => {
          calls.push(['listReleases']);
          if (releasePages) {
            const page = releasePages[Math.min(listReleasesCall, releasePages.length - 1)];
            listReleasesCall += 1;
            return page;
          }
          return releases;
        },
        createRelease: async args => {
          calls.push(['createRelease', args]);
          return {data: createdRelease};
        },
        deleteRelease: async args => {
          calls.push(['deleteRelease', args]);
          return {};
        },
        listReleaseAssets: async () => {
          calls.push(['listReleaseAssets']);
          return [...assets];
        },
        deleteReleaseAsset: async args => {
          calls.push(['deleteReleaseAsset', args]);
          assets = assets.filter(item => item.id !== args.asset_id);
          return {};
        },
        uploadReleaseAsset: async args => {
          calls.push(['uploadReleaseAsset', args]);
          if (uploadFailuresLeft > 0) {
            uploadFailuresLeft -= 1;
            assets.push({id: nextAssetId++, name: args.name});
            const error = new Error('Transient upload error');
            error.status = 502;
            throw error;
          }
          assets.push({id: nextAssetId++, name: args.name});
          return {data: {}};
        },
        updateRelease: async args => {
          calls.push(['updateRelease', args]);
          return {data: {}};
        },
      },
    },
  };

  return {github, calls, getAssets: () => assets};
};

const createContext = (sha = SHA) => ({
  repo: {owner: 'vega-org', repo: 'vega-desktop'},
  sha,
  serverUrl: 'https://github.com',
  runId: 77,
});

for (const [platform, entries] of Object.entries(PLATFORM_FIXTURES)) {
  test(`collector collects ${platform} bundles and required .sig files and writes manifest.json`, () =>
    withTempDir(root => {
      writeBundleFixture(root, entries);
      const outDir = path.join(root, 'collected');
      const result = runCollector(root, platform, outDir);
      assert.equal(result.status, 0, result.stderr);
      const expected = expectedFilesFor(entries);
      const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
      assert.deepEqual(manifest, {
        platform,
        version: '3.0.0',
        files: expected.map(({kind, name}) => ({kind, name})),
      });
      for (const file of expected) {
        assert.equal(fs.readFileSync(path.join(outDir, file.name), 'utf8'), file.content);
      }
      for (const entry of entries.filter(item => !item.requiresSig)) {
        assert.equal(fs.existsSync(path.join(outDir, `${entry.file}.sig`)), false);
      }
    }));
}

test('collector renames the Tauri bundler macOS updater archive to Vega_universal.app.tar.gz', () =>
  withTempDir(root => {
    writeBundleFixture(root, [
      {dir: 'src-tauri/target/universal-apple-darwin/release/bundle/dmg', file: 'Vega_3.0.0_universal.dmg'},
      {dir: 'src-tauri/target/universal-apple-darwin/release/bundle/macos', file: 'Vega.app.tar.gz', requiresSig: true},
    ]);
    const outDir = path.join(root, 'collected');
    const result = runCollector(root, 'macos', outDir);
    assert.equal(result.status, 0, result.stderr);
    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.files, [
      {kind: 'macos-dmg', name: 'Vega_3.0.0_universal.dmg'},
      {kind: 'macos-app-tar-gz', name: 'Vega_universal.app.tar.gz'},
      {kind: 'macos-app-tar-gz-sig', name: 'Vega_universal.app.tar.gz.sig'},
    ]);
    assert.equal(fs.readFileSync(path.join(outDir, 'Vega_universal.app.tar.gz'), 'utf8'), 'bytes:Vega.app.tar.gz');
    assert.equal(fs.readFileSync(path.join(outDir, 'Vega_universal.app.tar.gz.sig'), 'utf8'), 'sig:Vega.app.tar.gz');
  }));

test('collector rejects missing, empty, and ambiguous bundles and missing or empty .sig files', () =>
  withTempDir(root => {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({version: '3.0.0'}));
    const outDir = path.join(root, 'collected');

    const missing = runCollector(root, 'macos', outDir);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /Missing bundle directory/);

    writeBundleFixture(root, [
      {dir: 'src-tauri/target/universal-apple-darwin/release/bundle/dmg', file: 'Vega_3.0.0_universal.dmg', content: ''},
    ]);
    const empty = runCollector(root, 'macos', outDir);
    assert.notEqual(empty.status, 0);
    assert.match(empty.stderr, /Empty macos-dmg bundle/);

    writeBundleFixture(root, [
      {dir: 'src-tauri/target/universal-apple-darwin/release/bundle/dmg', file: 'Vega_3.0.0_universal.dmg'},
      {dir: 'src-tauri/target/universal-apple-darwin/release/bundle/dmg', file: 'Vega_3.0.1_universal.dmg'},
    ]);
    const ambiguous = runCollector(root, 'macos', outDir);
    assert.notEqual(ambiguous.status, 0);
    assert.match(ambiguous.stderr, /found 2/);

    writeBundleFixture(root, [
      {dir: 'src-tauri/target/release/bundle/nsis', file: 'Vega_3.0.0_x64-setup.exe', requiresSig: true, skipSig: true},
    ]);
    const missingSig = runCollector(root, 'windows-x64', outDir);
    assert.notEqual(missingSig.status, 0);
    assert.match(missingSig.stderr, /Missing windows-x64-nsis signature/);

    writeBundleFixture(root, [
      {dir: 'src-tauri/target/release/bundle/nsis', file: 'Vega_3.0.0_x64-setup.exe', requiresSig: true, sigContent: ''},
    ]);
    const emptySig = runCollector(root, 'windows-x64', outDir);
    assert.notEqual(emptySig.status, 0);
    assert.match(emptySig.stderr, /Empty windows-x64-nsis signature/);
  }));

for (const [platform, entries] of Object.entries(PLATFORM_FIXTURES)) {
  test(`updater replaces only ${platform} assets and preserves all other platforms`, () =>
    withTempDir(async root => {
      const artifactDirectory = writeCollectedDir(root, platform);
      const {github, calls, getAssets} = createMockGithub({tagExists: true});
      const expectedFiles = expectedFilesFor(entries);
      const expectedDeleted = ALL_PLATFORM_ASSETS
        .filter(asset => expectedFiles.some(file => file.name.replace('3.0.0', '2.4.0') === asset.name))
        .map(asset => asset.id);
      const expectedPreserved = ALL_PLATFORM_ASSETS
        .filter(asset => !expectedDeleted.includes(asset.id))
        .map(asset => asset.name);

      await updateActionBuildRelease({
        github,
        context: createContext(),
        core: {info() {}},
        artifactDirectory,
        platform,
        retryDelayMs: 0,
      });

      assert.equal(calls.filter(([name]) => name === 'createRelease').length, 0);
      assert.deepEqual(
        calls.filter(([name]) => name === 'deleteReleaseAsset').map(([, args]) => args.asset_id),
        expectedDeleted,
      );
      const uploads = calls.filter(([name]) => name === 'uploadReleaseAsset').map(([, args]) => args);
      assert.deepEqual(
        uploads.map(args => args.name),
        expectedFiles.map(file => file.name),
      );
      for (const upload of uploads) {
        if (upload.name.endsWith('.sig')) {
          assert.equal(upload.headers['content-type'], 'application/octet-stream');
        } else if (upload.name.endsWith('.app.tar.gz')) {
          assert.equal(upload.headers['content-type'], 'application/gzip');
        }
      }
      for (const preserved of expectedPreserved) {
        assert.ok(getAssets().some(item => item.name === preserved), `Expected preserved asset ${preserved}`);
      }
      const updateCall = calls.find(([name]) => name === 'updateRelease');
      assert.equal(updateCall[1].draft, true);
      assert.equal(updateCall[1].prerelease, true);
      assert.equal(updateCall[1].name, 'Action build');
      assert.equal(updateCall[1].target_commitish, SHA);
      assert.equal(calls.filter(([name]) => name === 'updateRef').length, 1);
    }));
}

test('updater creates the fixed action-build draft on first use', () =>
  withTempDir(async root => {
    const artifactDirectory = writeCollectedDir(root, 'macos');
    const {github, calls} = createMockGithub({releases: [], existingAssets: []});

    await updateActionBuildRelease({
      github,
      context: createContext(),
      core: {info() {}},
      artifactDirectory,
      platform: 'macos',
      retryDelayMs: 0,
    });

    const created = calls.filter(([name]) => name === 'createRelease');
    assert.equal(created.length, 1);
    assert.equal(created[0][1].tag_name, 'action-build');
    assert.equal(created[0][1].name, 'Action build');
    assert.equal(created[0][1].draft, true);
    assert.equal(created[0][1].prerelease, true);
  }));

test('updater resolves concurrent draft creation races in favor of the lowest release ID', () =>
  withTempDir(async root => {
    const artifactDirectory = writeCollectedDir(root, 'macos');
    const {github, calls} = createMockGithub({
      releasePages: [
        [],
        [
          {id: 202, tag_name: 'action-build', draft: true},
          {id: 101, tag_name: 'action-build', draft: true},
        ],
      ],
      createdRelease: {id: 202, tag_name: 'action-build', draft: true},
      existingAssets: [],
    });

    await updateActionBuildRelease({
      github,
      context: createContext(),
      core: {info() {}},
      artifactDirectory,
      platform: 'macos',
      retryDelayMs: 0,
    });

    assert.deepEqual(calls.find(([name]) => name === 'deleteRelease')[1], {
      owner: 'vega-org',
      repo: 'vega-desktop',
      release_id: 202,
    });
    assert.equal(calls.find(([name]) => name === 'uploadReleaseAsset')[1].release_id, 101);
    assert.equal(calls.find(([name]) => name === 'updateRelease')[1].release_id, 101);
  }));

test('updater refuses to upload to a published action-build release', () =>
  withTempDir(async root => {
    const artifactDirectory = writeCollectedDir(root, 'macos');
    const {github, calls} = createMockGithub({
      releases: [{id: 100, tag_name: 'action-build', draft: false}],
    });

    await assert.rejects(
      updateActionBuildRelease({
        github,
        context: createContext(),
        core: {info() {}},
        artifactDirectory,
        platform: 'macos',
        retryDelayMs: 0,
      }),
      /action-build is published/,
    );
    assert.equal(calls.some(([name]) => ['uploadReleaseAsset', 'deleteReleaseAsset', 'updateRelease'].includes(name)), false);
  }));

test('updater refuses to replace draft when main has moved past context.sha', () =>
  withTempDir(async root => {
    const artifactDirectory = writeCollectedDir(root, 'macos');
    const {github, calls} = createMockGithub({mainSha: 'b'.repeat(40)});

    await assert.rejects(
      updateActionBuildRelease({
        github,
        context: createContext(SHA),
        core: {info() {}},
        artifactDirectory,
        platform: 'macos',
        retryDelayMs: 0,
      }),
      /newer main commit/,
    );
    assert.equal(calls.some(([name]) => ['uploadReleaseAsset', 'deleteReleaseAsset', 'updateRelease'].includes(name)), false);
  }));

test('updater rejects missing or empty files before mutating existing draft assets', () =>
  withTempDir(async root => {
    const missingDir = path.join(root, 'missing');
    fs.mkdirSync(missingDir, {recursive: true});
    fs.writeFileSync(path.join(missingDir, 'manifest.json'), JSON.stringify({
      platform: 'linux',
      version: '3.0.0',
      files: [
        {kind: 'linux-appimage', name: 'Vega_3.0.0_amd64.AppImage'},
        {kind: 'linux-appimage-sig', name: 'Vega_3.0.0_amd64.AppImage.sig'},
        {kind: 'linux-deb', name: 'Vega_3.0.0_amd64.deb'},
        {kind: 'linux-deb-sig', name: 'Vega_3.0.0_amd64.deb.sig'},
        {kind: 'linux-rpm', name: 'Vega-3.0.0-1.x86_64.rpm'},
        {kind: 'linux-rpm-sig', name: 'Vega-3.0.0-1.x86_64.rpm.sig'},
      ],
    }));
    fs.writeFileSync(path.join(missingDir, 'Vega_3.0.0_amd64.AppImage'), 'ok');
    fs.writeFileSync(path.join(missingDir, 'Vega_3.0.0_amd64.AppImage.sig'), 'sig');
    fs.writeFileSync(path.join(missingDir, 'Vega_3.0.0_amd64.deb'), 'ok');
    fs.writeFileSync(path.join(missingDir, 'Vega_3.0.0_amd64.deb.sig'), 'sig');
    fs.writeFileSync(path.join(missingDir, 'Vega-3.0.0-1.x86_64.rpm.sig'), 'sig');

    const {github, calls} = createMockGithub();
    await assert.rejects(
      updateActionBuildRelease({
        github,
        context: createContext(),
        core: {info() {}},
        artifactDirectory: missingDir,
        platform: 'linux',
        retryDelayMs: 0,
      }),
      /ENOENT/,
    );
    assert.deepEqual(calls, []);

    fs.writeFileSync(path.join(missingDir, 'Vega-3.0.0-1.x86_64.rpm'), '');
    await assert.rejects(
      updateActionBuildRelease({
        github,
        context: createContext(),
        core: {info() {}},
        artifactDirectory: missingDir,
        platform: 'linux',
        retryDelayMs: 0,
      }),
      /Empty build/,
    );
    assert.deepEqual(calls, []);
  }));

test('updater retries transient upload failures and cleans up partial assets', () =>
  withTempDir(async root => {
    const artifactDirectory = writeCollectedDir(root, 'windows-x64');
    const {github, calls, getAssets} = createMockGithub({failUploads: 1});

    await updateActionBuildRelease({
      github,
      context: createContext(),
      core: {info() {}},
      artifactDirectory,
      platform: 'windows-x64',
      retryDelayMs: 0,
    });

    assert.equal(calls.filter(([name]) => name === 'uploadReleaseAsset').length, 3);
    assert.deepEqual(
      calls.filter(([name]) => name === 'deleteReleaseAsset').map(([, args]) => args.asset_id),
      [10, 1000, 11],
    );
    assert.equal(getAssets().filter(item => item.name === 'Vega_3.0.0_x64-setup.exe').length, 1);
    assert.equal(getAssets().filter(item => item.name === 'Vega_3.0.0_x64-setup.exe.sig').length, 1);
  }));

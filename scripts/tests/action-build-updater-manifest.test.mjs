import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const updateUpdaterManifest = require('../update-action-build-updater-manifest.cjs');

const SHA = 'a'.repeat(40);
const FIXED_DATE = new Date('2026-12-23T12:00:00.000Z');

const withTempPackage = async (version, fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-updater-manifest-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({version}));
    return await fn(dir);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
};

const buildDraftAssets = (version = '3.0.1') => {
  const artifacts = [
    'Vega_universal.app.tar.gz',
    `Vega_${version}_x64-setup.exe`,
    `Vega_${version}_arm64-setup.exe`,
    `Vega_${version}_amd64.AppImage`,
    `Vega_${version}_amd64.deb`,
    `Vega-${version}-1.x86_64.rpm`,
  ];
  const assets = [];
  let id = 1;
  for (const name of artifacts) {
    assets.push({id: id++, name});
    assets.push({id: id++, name: `${name}.sig`, sigContent: `sig-for-${name}\n`});
  }
  assets.push({id: id++, name: 'latest.json'});
  return assets;
};

const createMockGithub = ({
  mainSha = SHA,
  releases = [{id: 100, tag_name: 'action-build', draft: true, body: 'Latest successful main build.'}],
  assets = buildDraftAssets('3.0.1'),
} = {}) => {
  const calls = [];
  let currentAssets = [...assets];
  let nextId = 1000;

  const github = {
    paginate: async method => method(),
    rest: {
      git: {
        getRef: async args => {
          calls.push(['getRef', args]);
          return {data: {object: {sha: args.ref === 'heads/main' ? mainSha : '0'.repeat(40)}}};
        },
      },
      repos: {
        listReleases: async () => {
          calls.push(['listReleases']);
          return releases;
        },
        listReleaseAssets: async () => {
          calls.push(['listReleaseAssets']);
          return [...currentAssets];
        },
        getReleaseAsset: async args => {
          calls.push(['getReleaseAsset', args]);
          const found = currentAssets.find(item => item.id === args.asset_id);
          return {data: Buffer.from(found?.sigContent ?? '', 'utf8')};
        },
        deleteReleaseAsset: async args => {
          calls.push(['deleteReleaseAsset', args]);
          currentAssets = currentAssets.filter(item => item.id !== args.asset_id);
          return {};
        },
        uploadReleaseAsset: async args => {
          calls.push(['uploadReleaseAsset', args]);
          currentAssets.push({id: nextId++, name: args.name, data: args.data});
          return {data: {}};
        },
      },
    },
  };

  return {github, calls, getAssets: () => currentAssets};
};

const createContext = (sha = SHA) => ({
  repo: {owner: 'vega-org', repo: 'vega-desktop'},
  sha,
  serverUrl: 'https://github.com',
  runId: 88,
});

test('builds latest.json with all expected platform keys and v<version> URLs', () =>
  withTempPackage('3.0.1', async cwd => {
    const {github, calls, getAssets} = createMockGithub();
    const manifest = await updateUpdaterManifest({
      github,
      context: createContext(),
      core: {info() {}},
      cwd,
      now: () => FIXED_DATE,
      retryDelayMs: 0,
    });

    assert.equal(manifest.version, '3.0.1');
    assert.equal(manifest.pub_date, '2026-12-23T12:00:00.000Z');
    assert.equal(manifest.notes, 'Latest successful main build.');

    const expectedAssets = {
      'darwin-aarch64': 'Vega_universal.app.tar.gz',
      'darwin-x86_64': 'Vega_universal.app.tar.gz',
      'darwin-aarch64-app': 'Vega_universal.app.tar.gz',
      'darwin-x86_64-app': 'Vega_universal.app.tar.gz',
      'windows-x86_64': 'Vega_3.0.1_x64-setup.exe',
      'windows-x86_64-nsis': 'Vega_3.0.1_x64-setup.exe',
      'windows-aarch64': 'Vega_3.0.1_arm64-setup.exe',
      'windows-aarch64-nsis': 'Vega_3.0.1_arm64-setup.exe',
      'linux-x86_64': 'Vega_3.0.1_amd64.AppImage',
      'linux-x86_64-appimage': 'Vega_3.0.1_amd64.AppImage',
      'linux-x86_64-deb': 'Vega_3.0.1_amd64.deb',
      'linux-x86_64-rpm': 'Vega-3.0.1-1.x86_64.rpm',
    };

    assert.deepEqual(Object.keys(manifest.platforms).sort(), Object.keys(expectedAssets).sort());
    for (const [key, assetName] of Object.entries(expectedAssets)) {
      assert.deepEqual(manifest.platforms[key], {
        signature: `sig-for-${assetName}`,
        url: `https://github.com/vega-org/vega-desktop/releases/download/v3.0.1/${assetName}`,
      });
    }

    const uploads = calls.filter(([name]) => name === 'uploadReleaseAsset').map(([, args]) => args);
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].name, 'latest.json');
    assert.equal(uploads[0].headers['content-type'], 'application/json');
    assert.equal(getAssets().filter(item => item.name === 'latest.json').length, 1);
  }));

test('falls back to short notes when draft release body is empty', () =>
  withTempPackage('3.0.1', async cwd => {
    const {github} = createMockGithub({
      releases: [{id: 100, tag_name: 'action-build', draft: true, body: ''}],
    });
    const manifest = await updateUpdaterManifest({
      github,
      context: createContext(),
      core: {info() {}},
      cwd,
      now: () => FIXED_DATE,
      retryDelayMs: 0,
    });
    assert.equal(manifest.notes, 'Vega v3.0.1');
  }));

for (const missingSig of [
  'Vega_universal.app.tar.gz.sig',
  'Vega_3.0.1_x64-setup.exe.sig',
  'Vega_3.0.1_arm64-setup.exe.sig',
  'Vega_3.0.1_amd64.AppImage.sig',
  'Vega_3.0.1_amd64.deb.sig',
  'Vega-3.0.1-1.x86_64.rpm.sig',
]) {
  test(`refuses when ${missingSig} is missing from draft assets`, () =>
    withTempPackage('3.0.1', async cwd => {
      const assets = buildDraftAssets('3.0.1').filter(item => item.name !== missingSig);
      const {github, calls} = createMockGithub({assets});
      await assert.rejects(
        updateUpdaterManifest({
          github,
          context: createContext(),
          core: {info() {}},
          cwd,
          retryDelayMs: 0,
        }),
        /Missing required updater signature/,
      );
      assert.equal(calls.some(([name]) => name === 'uploadReleaseAsset'), false);
    }));
}

test('refuses when a signature asset is empty', () =>
  withTempPackage('3.0.1', async cwd => {
    const assets = buildDraftAssets('3.0.1').map(item =>
      item.name === 'Vega_3.0.1_amd64.deb.sig' ? {...item, sigContent: '   \n'} : item,
    );
    const {github, calls} = createMockGithub({assets});
    await assert.rejects(
      updateUpdaterManifest({
        github,
        context: createContext(),
        core: {info() {}},
        cwd,
        retryDelayMs: 0,
      }),
      /Empty updater signature asset/,
    );
    assert.equal(calls.some(([name]) => name === 'uploadReleaseAsset'), false);
  }));

test('refuses when action-build is published or main has moved past context.sha', () =>
  withTempPackage('3.0.1', async cwd => {
    const published = createMockGithub({
      releases: [{id: 100, tag_name: 'action-build', draft: false}],
    });
    await assert.rejects(
      updateUpdaterManifest({
        github: published.github,
        context: createContext(),
        core: {info() {}},
        cwd,
        retryDelayMs: 0,
      }),
      /action-build is published/,
    );
    assert.equal(published.calls.some(([name]) => name === 'uploadReleaseAsset'), false);

    const stale = createMockGithub({mainSha: 'b'.repeat(40)});
    await assert.rejects(
      updateUpdaterManifest({
        github: stale.github,
        context: createContext(SHA),
        core: {info() {}},
        cwd,
        retryDelayMs: 0,
      }),
      /newer main commit/,
    );
    assert.equal(stale.calls.some(([name]) => name === 'uploadReleaseAsset'), false);
  }));

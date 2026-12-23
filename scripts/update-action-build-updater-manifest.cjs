const {readPackageVersion} = require('./collect-action-build.cjs');
const {
  assertLatest,
  listMatchingReleases,
  replaceAssetWithRetry,
  PUBLISHED_RELEASE_ERROR,
} = require('./update-action-build-release.cjs');

const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const buildUpdaterTargets = version => {
  const escaped = escapeRegex(version);
  return [
    {
      id: 'macos-universal',
      sigPattern: /^Vega_universal\.app\.tar\.gz\.sig$/,
      keys: ['darwin-aarch64', 'darwin-x86_64', 'darwin-aarch64-app', 'darwin-x86_64-app'],
    },
    {
      id: 'windows-x64-nsis',
      sigPattern: new RegExp(`^Vega_${escaped}_x64-setup\\.exe\\.sig$`),
      keys: ['windows-x86_64', 'windows-x86_64-nsis'],
    },
    {
      id: 'windows-arm64-nsis',
      sigPattern: new RegExp(`^Vega_${escaped}_arm64-setup\\.exe\\.sig$`),
      keys: ['windows-aarch64', 'windows-aarch64-nsis'],
    },
    {
      id: 'linux-appimage',
      sigPattern: new RegExp(`^Vega_${escaped}_(?:amd64|x86_64)\\.AppImage\\.sig$`),
      keys: ['linux-x86_64', 'linux-x86_64-appimage'],
    },
    {
      id: 'linux-deb',
      sigPattern: new RegExp(`^Vega_${escaped}_(?:amd64|x86_64)\\.deb\\.sig$`),
      keys: ['linux-x86_64-deb'],
    },
    {
      id: 'linux-rpm',
      sigPattern: new RegExp(`^Vega-${escaped}(?:-[0-9]+)?\\.x86_64\\.rpm\\.sig$`),
      keys: ['linux-x86_64-rpm'],
    },
  ];
};

const decodeAssetText = data => {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  throw new Error('Unsupported release asset response format.');
};

const findSingleReleaseAsset = (assets, pattern, label) => {
  const matches = assets.filter(item => pattern.test(item.name));
  if (matches.length === 0) {
    throw new Error(`Missing required updater signature for ${label}.`);
  }
  if (matches.length > 1) {
    throw new Error(`Ambiguous updater signatures for ${label}: ${matches.map(item => item.name).join(', ')}`);
  }
  return matches[0];
};

const updateActionBuildUpdaterManifest = async ({
  github,
  context,
  core,
  cwd = process.cwd(),
  now = () => new Date(),
  maxUploadAttempts = 3,
  retryDelayMs = 5000,
}) => {
  const repo = context.repo;
  const tag = 'action-build';
  const version = readPackageVersion(cwd);
  const assertLatestFn = () => assertLatest(github, repo, context.sha);
  await assertLatestFn();

  const matching = await listMatchingReleases(github, repo, tag);
  if (matching.some(item => !item.draft)) {
    throw new Error(PUBLISHED_RELEASE_ERROR);
  }
  if (matching.length === 0) {
    throw new Error('Missing action-build draft release.');
  }
  const release = matching[0];

  const releaseAssets = await github.paginate(github.rest.repos.listReleaseAssets, {
    ...repo,
    release_id: release.id,
    per_page: 100,
  });

  const serverUrl = (context.serverUrl || 'https://github.com').replace(/\/+$/, '');
  // The draft is created under the `action-build` tag, but latest.json must
  // point at the tag the release is finally published under. That tag is
  // `v<version>` by convention; publishing the draft under any other tag
  // breaks every updater download URL below.
  const releaseTag = `v${version}`;
  const baseDownloadUrl = `${serverUrl}/${repo.owner}/${repo.repo}/releases/download/${releaseTag}`;
  (core.notice || core.info).call(
    core,
    `latest.json download URLs point at tag ${releaseTag}. Publish the action-build draft with tag ${releaseTag}, or in-app updates will fail to download.`,
  );
  const platforms = {};

  for (const target of buildUpdaterTargets(version)) {
    const sigAsset = findSingleReleaseAsset(releaseAssets, target.sigPattern, target.id);
    const assetName = sigAsset.name.slice(0, -4);
    if (!releaseAssets.some(item => item.name === assetName)) {
      throw new Error(`Missing updater artifact ${assetName} for ${sigAsset.name}.`);
    }
    const response = await github.rest.repos.getReleaseAsset({
      ...repo,
      asset_id: sigAsset.id,
      headers: {accept: 'application/octet-stream'},
    });
    const signature = decodeAssetText(response.data).trim();
    if (!signature) {
      throw new Error(`Empty updater signature asset: ${sigAsset.name}`);
    }
    const entry = {signature, url: `${baseDownloadUrl}/${assetName}`};
    for (const key of target.keys) {
      platforms[key] = {...entry};
    }
  }

  const manifest = {
    version,
    pub_date: now().toISOString(),
    notes: (release.body || '').trim() || `Vega v${version}`,
    platforms,
  };
  const data = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  await replaceAssetWithRetry({
    github,
    repo,
    releaseId: release.id,
    asset: {
      name: 'latest.json',
      data,
      size: data.length,
      contentType: 'application/json',
      isPrevious: item => item.name === 'latest.json',
    },
    assertLatestFn,
    maxAttempts: maxUploadAttempts,
    retryDelayMs,
  });

  await assertLatestFn();
  core.info(`Updated latest.json on the Action build draft for v${version}.`);
  return manifest;
};

module.exports = updateActionBuildUpdaterManifest;

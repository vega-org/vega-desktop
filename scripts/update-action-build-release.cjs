const {readFileSync, statSync} = require('node:fs');
const path = require('node:path');

const PUBLISHED_RELEASE_ERROR =
  'action-build is published. Refusing to upload private build assets to a public release.';
const NEWER_COMMIT_ERROR =
  'A newer main commit exists; refusing to replace its draft build.';

const BASE_ASSET_SPECS = {
  'macos-dmg': {
    contentType: 'application/x-apple-diskimage',
    pattern: /^Vega_[0-9][a-zA-Z0-9.+_-]*_universal\.dmg$/,
    isPrevious: item => /^Vega_.*_universal\.dmg$/i.test(item.name),
  },
  'macos-app-tar-gz': {
    contentType: 'application/gzip',
    pattern: /^Vega_universal\.app\.tar\.gz$/,
    isPrevious: item => /^Vega_universal\.app\.tar\.gz$/i.test(item.name),
    signed: true,
  },
  'linux-appimage': {
    contentType: 'application/octet-stream',
    pattern: /^Vega_[0-9][a-zA-Z0-9.+_-]*_(?:amd64|x86_64)\.AppImage$/,
    isPrevious: item => /^Vega_.*_(?:amd64|x86_64)\.AppImage$/i.test(item.name),
    signed: true,
  },
  'linux-deb': {
    contentType: 'application/vnd.debian.binary-package',
    pattern: /^Vega_[0-9][a-zA-Z0-9.+_-]*_(?:amd64|x86_64)\.deb$/,
    isPrevious: item => /^Vega_.*_(?:amd64|x86_64)\.deb$/i.test(item.name),
    signed: true,
  },
  'linux-rpm': {
    contentType: 'application/x-rpm',
    pattern: /^Vega-[0-9][a-zA-Z0-9.+_-]*\.x86_64\.rpm$/,
    isPrevious: item => /^Vega-.*\.x86_64\.rpm$/i.test(item.name),
    signed: true,
  },
  'windows-x64-nsis': {
    contentType: 'application/vnd.microsoft.portable-executable',
    pattern: /^Vega_[0-9][a-zA-Z0-9.+_-]*_x64-setup\.exe$/,
    isPrevious: item => /^Vega_.*_x64-setup\.exe$/i.test(item.name),
    signed: true,
  },
  'windows-arm64-nsis': {
    contentType: 'application/vnd.microsoft.portable-executable',
    pattern: /^Vega_[0-9][a-zA-Z0-9.+_-]*_arm64-setup\.exe$/,
    isPrevious: item => /^Vega_.*_arm64-setup\.exe$/i.test(item.name),
    signed: true,
  },
  'windows-msixbundle': {
    contentType: 'application/octet-stream',
    pattern: /^Vega_[0-9][a-zA-Z0-9.+_-]*_x64_arm64\.msixbundle$/,
    isPrevious: item => /^Vega_.*_x64_arm64\.msixbundle$/i.test(item.name),
  },
};

const ASSET_SPECS = {...BASE_ASSET_SPECS};
for (const [kind, spec] of Object.entries(BASE_ASSET_SPECS)) {
  if (!spec.signed) continue;
  ASSET_SPECS[`${kind}-sig`] = {
    contentType: 'application/octet-stream',
    pattern: new RegExp(spec.pattern.source.replace(/\$$/, '\\.sig$')),
    isPrevious: item => item.name.toLowerCase().endsWith('.sig') && spec.isPrevious({name: item.name.slice(0, -4)}),
  };
}

const PLATFORM_KINDS = {
  macos: ['macos-dmg', 'macos-app-tar-gz', 'macos-app-tar-gz-sig'],
  linux: [
    'linux-appimage',
    'linux-appimage-sig',
    'linux-deb',
    'linux-deb-sig',
    'linux-rpm',
    'linux-rpm-sig',
  ],
  'windows-x64': ['windows-x64-nsis', 'windows-x64-nsis-sig'],
  'windows-arm64': ['windows-arm64-nsis', 'windows-arm64-nsis-sig'],
  'windows-store': ['windows-msixbundle'],
};

const PLATFORM_LABELS = {
  macos: 'macOS DMG',
  linux: 'Linux packages',
  'windows-x64': 'Windows x64 installer',
  'windows-arm64': 'Windows ARM64 installer',
  'windows-store': 'Windows Store MSIX bundle',
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const loadPlatformAssets = (artifactDirectory, platform) => {
  const expectedKinds = PLATFORM_KINDS[platform];
  if (!expectedKinds) {
    throw new Error(`Unsupported platform: ${platform}`);
  }
  const manifestPath = path.join(artifactDirectory, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.platform !== platform) {
    throw new Error(`Manifest platform mismatch: expected ${platform}, found ${manifest.platform}`);
  }
  if (!Array.isArray(manifest.files)) {
    throw new Error('Invalid manifest: files must be an array');
  }
  const entriesByKind = new Map();
  for (const entry of manifest.files) {
    const spec = ASSET_SPECS[entry?.kind];
    if (!spec || !expectedKinds.includes(entry.kind)) {
      throw new Error(`Unexpected asset kind for ${platform}: ${entry?.kind}`);
    }
    if (entriesByKind.has(entry.kind)) {
      throw new Error(`Duplicate asset kind in manifest: ${entry.kind}`);
    }
    if (typeof entry.name !== 'string' || path.basename(entry.name) !== entry.name || !spec.pattern.test(entry.name)) {
      throw new Error(`Invalid asset name for ${entry.kind}: ${entry.name}`);
    }
    const filePath = path.join(artifactDirectory, entry.name);
    const size = statSync(filePath).size;
    if (!size) {
      throw new Error(`Empty build: ${entry.name}`);
    }
    entriesByKind.set(entry.kind, {
      kind: entry.kind,
      name: entry.name,
      filePath,
      size,
      contentType: spec.contentType,
      isPrevious: spec.isPrevious,
    });
  }
  const missingKinds = expectedKinds.filter(kind => !entriesByKind.has(kind));
  if (missingKinds.length > 0) {
    throw new Error(`Missing required assets for ${platform}: ${missingKinds.join(', ')}`);
  }
  return expectedKinds.map(kind => entriesByKind.get(kind));
};

const assertLatest = async (github, repo, sha) => {
  const {data} = await github.rest.git.getRef({...repo, ref: 'heads/main'});
  if (data.object.sha !== sha) {
    throw new Error(NEWER_COMMIT_ERROR);
  }
};

const listMatchingReleases = async (github, repo, tag) => {
  const releases = await github.paginate(github.rest.repos.listReleases, {...repo, per_page: 100});
  return releases.filter(item => item.tag_name === tag).sort((a, b) => a.id - b.id);
};

const findOrCreateDraftRelease = async (github, repo, tag, metadata) => {
  const matching = await listMatchingReleases(github, repo, tag);
  if (matching.some(item => !item.draft)) throw new Error(PUBLISHED_RELEASE_ERROR);
  if (matching.length > 0) return matching[0];

  let created = null;
  try {
    created = (await github.rest.repos.createRelease(metadata)).data;
  } catch (error) {
    if (error.status !== 422) throw error;
  }
  const afterCreate = await listMatchingReleases(github, repo, tag);
  if (afterCreate.some(item => !item.draft)) throw new Error(PUBLISHED_RELEASE_ERROR);
  const canonical = afterCreate[0] || created;
  if (!canonical) {
    throw new Error(`Failed to find or create draft release for tag ${tag}.`);
  }
  if (created && canonical.id !== created.id) {
    try {
      await github.rest.repos.deleteRelease({...repo, release_id: created.id});
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  return canonical;
};

const deletePreviousAssets = async (github, repo, releaseId, asset) => {
  const currentAssets = await github.paginate(github.rest.repos.listReleaseAssets, {
    ...repo,
    release_id: releaseId,
    per_page: 100,
  });
  for (const previous of currentAssets.filter(item => asset.isPrevious(item) || item.name === asset.name)) {
    try {
      await github.rest.repos.deleteReleaseAsset({...repo, asset_id: previous.id});
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
};

const replaceAssetWithRetry = async ({
  github,
  repo,
  releaseId,
  asset,
  assertLatestFn,
  maxAttempts = 3,
  retryDelayMs = 5000,
}) => {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await assertLatestFn();
      await deletePreviousAssets(github, repo, releaseId, asset);
      await github.rest.repos.uploadReleaseAsset({
        ...repo,
        release_id: releaseId,
        name: asset.name,
        data: asset.data ?? readFileSync(asset.filePath),
        headers: {
          'content-type': asset.contentType,
          'content-length': asset.size,
        },
      });
      return;
    } catch (error) {
      lastError = error;
      if (error?.message === NEWER_COMMIT_ERROR || attempt === maxAttempts) {
        throw error;
      }
      if (retryDelayMs > 0) {
        await sleep(retryDelayMs);
      }
    }
  }
  throw lastError;
};

const syncActionBuildTag = async (github, repo, tag, sha) => {
  try {
    const {data} = await github.rest.git.getRef({...repo, ref: `tags/${tag}`});
    if (data.object.sha === sha) return;
    try {
      await github.rest.git.updateRef({...repo, ref: `tags/${tag}`, sha, force: true});
    } catch (error) {
      if (error.status !== 422) throw error;
      const {data: latest} = await github.rest.git.getRef({...repo, ref: `tags/${tag}`});
      if (latest.object.sha !== sha) throw error;
    }
  } catch (error) {
    if (error.status !== 404) throw error;
  }
};

const updateActionBuildRelease = async ({
  github,
  context,
  core,
  artifactDirectory,
  platform,
  maxUploadAttempts = 3,
  retryDelayMs = 5000,
}) => {
  const repo = context.repo;
  const tag = 'action-build';
  // Validate every platform file before mutating the existing draft release.
  const assets = loadPlatformAssets(artifactDirectory, platform);
  const assertLatestFn = () => assertLatest(github, repo, context.sha);
  await assertLatestFn();
  const metadata = {
    ...repo,
    tag_name: tag,
    name: 'Action build',
    draft: true,
    prerelease: true,
    target_commitish: context.sha,
    body: `Latest successful main build.\n\nCommit: ${context.sha}\nRun: ${context.serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}\n`,
  };
  const release = await findOrCreateDraftRelease(github, repo, tag, metadata);
  for (const asset of assets) {
    await replaceAssetWithRetry({
      github,
      repo,
      releaseId: release.id,
      asset,
      assertLatestFn,
      maxAttempts: maxUploadAttempts,
      retryDelayMs,
    });
  }
  await assertLatestFn();
  await syncActionBuildTag(github, repo, tag, context.sha);
  await github.rest.repos.updateRelease({...metadata, release_id: release.id});
  core.info(`Updated the Action build draft with ${PLATFORM_LABELS[platform]}.`);
};

Object.assign(updateActionBuildRelease, {
  assertLatest,
  listMatchingReleases,
  replaceAssetWithRetry,
  PUBLISHED_RELEASE_ERROR,
  NEWER_COMMIT_ERROR,
});

module.exports = updateActionBuildRelease;

#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SOURCE_REPO_URL = 'https://github.com/vega-org/vega-desktop';
const OTA_REPO_URL = 'https://github.com/vega-org/vega-ota';
const ALLOWED_CHANNELS = new Set(['stable', 'beta', 'internal']);
const RUNTIME_VERSION_PATTERN = /^[0-9A-Za-z._-]{1,64}$/;
const TAURI_CLI_PATH = path.resolve('node_modules/@tauri-apps/cli/tauri.js');

function readTrimmedFile(filePath) {
  return fs.readFileSync(filePath, 'utf8').trim();
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function signFileWithTauri({ filePath, privateKey, privateKeyPath, password = '' }) {
  if (!fs.existsSync(TAURI_CLI_PATH)) {
    throw new Error(`Missing Tauri CLI at ${TAURI_CLI_PATH}`);
  }
  const args = [TAURI_CLI_PATH, 'signer', 'sign'];
  const env = { ...process.env };
  if (privateKeyPath) {
    args.push('-f', path.resolve(privateKeyPath));
    delete env.TAURI_SIGNING_PRIVATE_KEY;
  } else if (privateKey) {
    env.TAURI_SIGNING_PRIVATE_KEY = privateKey;
  } else {
    throw new Error('Missing signing private key (provide privateKey or privateKeyPath).');
  }
  env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = password;
  args.push(filePath);

  const result = spawnSync(process.execPath, args, {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) {
    throw new Error(
      `tauri signer sign failed for ${path.basename(filePath)} (exit ${result.status}): ${result.stderr || result.stdout}`,
    );
  }

  const sigPath = `${filePath}.sig`;
  if (!fs.existsSync(sigPath)) {
    throw new Error(`Expected signature file was not created: ${sigPath}`);
  }
  const signature = fs.readFileSync(sigPath, 'utf8').trim();
  if (!signature) {
    throw new Error(`Empty signature generated: ${sigPath}`);
  }
  return { sigPath, signature };
}

export function buildDesktopOtaRelease({
  distDir = path.resolve('dist'),
  outDir = path.resolve('dist-ota-release'),
  releaseTag,
  runtimeVersion,
  appVersion,
  minBinaryVersion,
  channel = 'stable',
  sequence,
  commitSha,
  runId = '',
  releaseNotes = '',
  privateKey,
  privateKeyPath,
  password = '',
}) {
  const resolvedDistDir = path.resolve(distDir);
  const resolvedOutDir = path.resolve(outDir);
  const resolvedRuntime = String(
    runtimeVersion || readTrimmedFile(path.resolve('src-tauri/ota-runtime-version.txt')),
  ).trim();
  const resolvedAppVersion = String(
    appVersion || JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version,
  ).trim();
  const resolvedMinBinary = String(minBinaryVersion || resolvedAppVersion).trim();
  const normalizedChannel = String(channel || '').trim().toLowerCase();
  const resolvedSequence = Number(sequence);
  const resolvedCommitSha = String(commitSha || '').trim();

  if (!fs.existsSync(path.join(resolvedDistDir, 'index.html'))) {
    throw new Error(`Missing index.html in distDir: ${resolvedDistDir}`);
  }
  if (!releaseTag || !String(releaseTag).trim()) {
    throw new Error('releaseTag is required');
  }
  if (!RUNTIME_VERSION_PATTERN.test(resolvedRuntime)) {
    throw new Error(`Invalid runtimeVersion: ${resolvedRuntime}`);
  }
  if (!ALLOWED_CHANNELS.has(normalizedChannel)) {
    throw new Error(
      `Invalid channel "${normalizedChannel}". Expected "stable", "beta", or "internal".`,
    );
  }
  if (!Number.isInteger(resolvedSequence) || resolvedSequence <= 0) {
    throw new Error(`sequence must be a positive integer, got: ${sequence}`);
  }
  if (!resolvedCommitSha) {
    throw new Error('commitSha is required');
  }

  fs.mkdirSync(resolvedOutDir, { recursive: true });

  const shortSha = resolvedCommitSha.slice(0, 7);
  const bundleName = `vega-desktop-ota-${shortSha}.tar.gz`;
  const bundlePath = path.join(resolvedOutDir, bundleName);
  if (fs.existsSync(bundlePath)) {
    fs.unlinkSync(bundlePath);
  }

  // Run tar with cwd=outDir and a relative archive name so Windows BSD tar
  // does not misinterpret drive letters (e.g. C:) as remote hosts.
  const tarResult = spawnSync('tar', ['-czf', bundleName, '-C', resolvedDistDir, '.'], {
    cwd: resolvedOutDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (tarResult.status !== 0) {
    throw new Error(
      `tar failed (exit ${tarResult.status}): ${tarResult.stderr || tarResult.stdout}`,
    );
  }

  const bundleBytes = fs.readFileSync(bundlePath);
  const bundleSha256 = sha256Hex(bundleBytes);
  const bundleSize = bundleBytes.length;
  if (bundleSize === 0) {
    throw new Error('Created OTA bundle archive is empty');
  }

  const { signature: bundleSignature } = signFileWithTauri({
    filePath: bundlePath,
    privateKey,
    privateKeyPath,
    password,
  });

  const encodedTag = encodeURIComponent(releaseTag);
  const manifest = {
    schema: 1,
    id: crypto.randomUUID(),
    version: `${resolvedAppVersion}-ota.${resolvedSequence}`,
    sequence: resolvedSequence,
    runtimeVersion: resolvedRuntime,
    minBinaryVersion: resolvedMinBinary,
    appVersion: resolvedAppVersion,
    channel: normalizedChannel,
    createdAt: new Date().toISOString(),
    bundleUrl: `${OTA_REPO_URL}/releases/download/${encodedTag}/${bundleName}`,
    bundleSignature,
    bundleSha256,
    bundleSize,
    commitSha: resolvedCommitSha,
    shortSha,
    commitUrl: `${SOURCE_REPO_URL}/commit/${resolvedCommitSha}`,
    runId: String(runId || ''),
    runUrl: runId
      ? `${SOURCE_REPO_URL}/actions/runs/${runId}`
      : `${SOURCE_REPO_URL}/actions`,
    releaseTag,
    releaseUrl: `${OTA_REPO_URL}/releases/tag/${encodedTag}`,
    releaseNotes: String(releaseNotes || '').trim(),
  };

  const manifestJson = JSON.stringify(manifest, null, 2) + '\n';
  const manifestPath = path.join(resolvedOutDir, 'ota-manifest.json');
  fs.writeFileSync(manifestPath, manifestJson, 'utf8');

  const { signature: manifestSignature } = signFileWithTauri({
    filePath: manifestPath,
    privateKey,
    privateKeyPath,
    password,
  });

  const manifestSha256 = sha256Hex(Buffer.from(manifestJson, 'utf8'));
  const pointerPayload = {
    schema: 1,
    manifest: manifestJson,
    signature: manifestSignature,
    manifestSha256,
  };
  fs.writeFileSync(
    path.join(resolvedOutDir, 'pointer-desktop.json'),
    JSON.stringify(pointerPayload, null, 2) + '\n',
    'utf8',
  );

  const summary = {
    id: manifest.id,
    version: manifest.version,
    sequence: manifest.sequence,
    channel: manifest.channel,
    runtimeVersion: manifest.runtimeVersion,
    minBinaryVersion: manifest.minBinaryVersion,
    releaseTag,
    bundleName,
    bundleSha256,
    bundleSize,
    manifestSha256,
    commitSha: resolvedCommitSha,
    shortSha,
  };
  fs.writeFileSync(
    path.join(resolvedOutDir, 'release-summary.json'),
    JSON.stringify(summary, null, 2) + '\n',
    'utf8',
  );

  return summary;
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      args[key] = next;
      i++;
    } else {
      args[key] = 'true';
    }
  }
  return args;
}

if (
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const args = parseCliArgs(process.argv.slice(2));
  const summary = buildDesktopOtaRelease({
    distDir: args['dist-dir'] || 'dist',
    outDir: args['out-dir'] || 'dist-ota-release',
    releaseTag: args['release-tag'] || process.env.OTA_RELEASE_TAG,
    runtimeVersion: args['runtime-version'] || process.env.OTA_RUNTIME_VERSION,
    appVersion: args['app-version'] || process.env.OTA_APP_VERSION,
    minBinaryVersion: args['min-binary-version'] || process.env.OTA_MIN_BINARY_VERSION,
    channel: args.channel || process.env.OTA_CHANNEL || 'stable',
    sequence: args.sequence || process.env.OTA_SEQUENCE || process.env.GITHUB_RUN_NUMBER,
    commitSha: args['commit-sha'] || process.env.GITHUB_SHA,
    runId: args['run-id'] || process.env.GITHUB_RUN_ID || '',
    releaseNotes: args['release-notes'] ?? process.env.OTA_RELEASE_NOTES ?? '',
    privateKey: process.env.TAURI_SIGNING_PRIVATE_KEY,
    privateKeyPath: args['private-key-path'] || process.env.TAURI_SIGNING_PRIVATE_KEY_PATH,
    password: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '',
  });
  console.log('Built signed desktop OTA release:', JSON.stringify(summary, null, 2));
}

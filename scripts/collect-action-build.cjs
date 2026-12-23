const fs = require('node:fs');
const path = require('node:path');

const VERSION_PATTERN = /^[0-9][a-zA-Z0-9.+_-]*$/;

const PLATFORM_SPECS = {
  macos: [
    {
      kind: 'macos-dmg',
      dir: 'src-tauri/target/universal-apple-darwin/release/bundle/dmg',
      pattern: /^Vega_[0-9][a-zA-Z0-9.+_-]*_universal\.dmg$/,
    },
    {
      kind: 'macos-app-tar-gz',
      dir: 'src-tauri/target/universal-apple-darwin/release/bundle/macos',
      // The Tauri bundler writes `Vega.app.tar.gz`; tauri-action only adds
      // `_universal` when it uploads. Accept both and publish one stable name.
      pattern: /^Vega(?:_universal)?\.app\.tar\.gz$/,
      outputName: 'Vega_universal.app.tar.gz',
      requiresSig: true,
    },
  ],
  linux: [
    {
      kind: 'linux-appimage',
      dir: 'src-tauri/target/release/bundle/appimage',
      pattern: /^Vega_[0-9][a-zA-Z0-9.+_-]*_(?:amd64|x86_64)\.AppImage$/,
      requiresSig: true,
    },
    {
      kind: 'linux-deb',
      dir: 'src-tauri/target/release/bundle/deb',
      pattern: /^Vega_[0-9][a-zA-Z0-9.+_-]*_(?:amd64|x86_64)\.deb$/,
      requiresSig: true,
    },
    {
      kind: 'linux-rpm',
      dir: 'src-tauri/target/release/bundle/rpm',
      pattern: /^Vega-[0-9][a-zA-Z0-9.+_-]*\.x86_64\.rpm$/,
      requiresSig: true,
    },
  ],
  'windows-x64': [
    {
      kind: 'windows-x64-nsis',
      dir: 'src-tauri/target/release/bundle/nsis',
      pattern: /^Vega_[0-9][a-zA-Z0-9.+_-]*_x64-setup\.exe$/,
      requiresSig: true,
    },
  ],
  'windows-arm64': [
    {
      kind: 'windows-arm64-nsis',
      dir: 'src-tauri/target/aarch64-pc-windows-msvc/release/bundle/nsis',
      pattern: /^Vega_[0-9][a-zA-Z0-9.+_-]*_arm64-setup\.exe$/,
      requiresSig: true,
    },
  ],
  'windows-store': [
    {
      kind: 'windows-msixbundle',
      dir: 'store-bundle',
      pattern: /^Vega_[0-9][a-zA-Z0-9.+_-]*_x64_arm64\.msixbundle$/,
    },
  ],
};

const readPackageVersion = (cwd = process.cwd()) => {
  const pkgPath = path.join(cwd, 'package.json');
  const {version} = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const value = String(version || '');
  if (!VERSION_PATTERN.test(value)) {
    throw new Error(`Invalid package.json version: ${version}`);
  }
  return value;
};

const findSingleAsset = (cwd, spec) => {
  const dirPath = path.join(cwd, spec.dir);
  if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
    throw new Error(`Missing bundle directory for ${spec.kind}: ${spec.dir}`);
  }
  const matches = fs.readdirSync(dirPath).filter(name => {
    if (!spec.pattern.test(name)) return false;
    return fs.statSync(path.join(dirPath, name)).isFile();
  });
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one ${spec.kind} bundle in ${spec.dir}, found ${matches.length}`
      + (matches.length ? ` (${matches.join(', ')})` : ''),
    );
  }
  const source = path.join(dirPath, matches[0]);
  if (!fs.statSync(source).size) {
    throw new Error(`Empty ${spec.kind} bundle: ${path.join(spec.dir, matches[0])}`);
  }
  return {kind: spec.kind, name: spec.outputName || matches[0], sourceName: matches[0], source};
};

const findSignatureAsset = (cwd, spec, bundle) => {
  const sourceSigName = `${bundle.sourceName}.sig`;
  const sigName = `${bundle.name}.sig`;
  const sigSource = path.join(cwd, spec.dir, sourceSigName);
  if (!fs.existsSync(sigSource) || !fs.statSync(sigSource).isFile()) {
    throw new Error(`Missing ${spec.kind} signature: ${path.join(spec.dir, sourceSigName)}`);
  }
  if (!fs.statSync(sigSource).size || !fs.readFileSync(sigSource, 'utf8').trim()) {
    throw new Error(`Empty ${spec.kind} signature: ${path.join(spec.dir, sourceSigName)}`);
  }
  return {kind: `${spec.kind}-sig`, name: sigName, source: sigSource};
};

const collectActionBuild = (platform, destinationDir, cwd = process.cwd()) => {
  const specs = PLATFORM_SPECS[platform];
  if (!specs) {
    throw new Error(
      `Unsupported platform: ${platform}. Expected one of: ${Object.keys(PLATFORM_SPECS).join(', ')}`,
    );
  }
  const version = readPackageVersion(cwd);
  const assets = [];
  for (const spec of specs) {
    const asset = findSingleAsset(cwd, spec);
    assets.push(asset);
    if (spec.requiresSig) {
      assets.push(findSignatureAsset(cwd, spec, asset));
    }
  }
  fs.mkdirSync(destinationDir, {recursive: true});
  const files = assets.map(asset => {
    fs.copyFileSync(asset.source, path.join(destinationDir, asset.name));
    return {kind: asset.kind, name: asset.name};
  });
  const manifest = {platform, version, files};
  fs.writeFileSync(path.join(destinationDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifest;
};

if (require.main === module) {
  const [platform, destinationDir] = process.argv.slice(2);
  if (!platform || !destinationDir) {
    throw new Error(
      `Usage: collect-action-build.cjs <${Object.keys(PLATFORM_SPECS).join('|')}> <destinationDir>`,
    );
  }
  const manifest = collectActionBuild(platform, destinationDir);
  console.log(`Prepared ${manifest.platform} (${manifest.version}): ${manifest.files.map(file => file.name).join(', ')}`);
}

module.exports = {PLATFORM_SPECS, collectActionBuild, readPackageVersion, findSingleAsset};

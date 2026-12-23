import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { buildDesktopOtaRelease } from "../ota/build-desktop-ota.mjs";

const TAURI_CLI = path.resolve("node_modules/@tauri-apps/cli/tauri.js");

function generateTempKeypair(dir) {
  const keyPath = path.join(dir, "test-ota.key");
  const result = spawnSync(
    process.execPath,
    [TAURI_CLI, "signer", "generate", "--ci", "-f", "-w", keyPath],
    {
      env: { ...process.env, CI: "1" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  assert.equal(
    result.status,
    0,
    `tauri signer generate failed: ${result.stderr || result.stdout}`,
  );
  return {
    privateKeyPath: keyPath,
    publicKeyPath: `${keyPath}.pub`,
  };
}

test("buildDesktopOtaRelease packages dist, signs bundle and manifest, and emits vega-ota metadata", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vega-desktop-ota-test-"));
  try {
    const distDir = path.join(tempRoot, "dist");
    const outDir = path.join(tempRoot, "out");
    fs.mkdirSync(path.join(distDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><html><body>Vega OTA</body></html>");
    fs.writeFileSync(path.join(distDir, "assets", "app.js"), "console.log('ota');");

    const { privateKeyPath } = generateTempKeypair(tempRoot);
    const commitSha = "1234567890abcdef1234567890abcdef12345678";
    const releaseTag = "ota-desktop-beta-desktop-native-1-1234567-9";

    const summary = buildDesktopOtaRelease({
      distDir,
      outDir,
      releaseTag,
      runtimeVersion: "desktop-native-1",
      appVersion: "3.0.2",
      minBinaryVersion: "3.0.2",
      channel: "beta",
      sequence: 9,
      commitSha,
      runId: "999",
      releaseNotes: "- Test OTA release",
      privateKeyPath,
      password: "",
    });

    const bundlePath = path.join(outDir, summary.bundleName);
    const bundleSigPath = `${bundlePath}.sig`;
    const manifestPath = path.join(outDir, "ota-manifest.json");
    const manifestSigPath = path.join(outDir, "ota-manifest.json.sig");
    const pointerPath = path.join(outDir, "pointer-desktop.json");

    assert.equal(fs.existsSync(bundlePath), true);
    assert.equal(fs.existsSync(bundleSigPath), true);
    assert.equal(fs.existsSync(manifestPath), true);
    assert.equal(fs.existsSync(manifestSigPath), true);
    assert.equal(fs.existsSync(pointerPath), true);

    const actualSha = crypto
      .createHash("sha256")
      .update(fs.readFileSync(bundlePath))
      .digest("hex");
    assert.equal(summary.bundleSha256, actualSha);

    const manifestRaw = fs.readFileSync(manifestPath, "utf8");
    const manifest = JSON.parse(manifestRaw);
    assert.equal(manifest.schema, 1);
    assert.equal(manifest.version, "3.0.2-ota.9");
    assert.equal(manifest.sequence, 9);
    assert.equal(manifest.runtimeVersion, "desktop-native-1");
    assert.equal(manifest.minBinaryVersion, "3.0.2");
    assert.equal(manifest.channel, "beta");
    assert.equal(manifest.bundleSha256, actualSha);
    assert.equal(manifest.bundleSignature, fs.readFileSync(bundleSigPath, "utf8").trim());
    assert.ok(
      manifest.bundleUrl.startsWith(
        `https://github.com/vega-org/vega-ota/releases/download/${releaseTag}/vega-desktop-ota-1234567.tar.gz`,
      ),
    );
    assert.equal(
      manifest.releaseUrl,
      `https://github.com/vega-org/vega-ota/releases/tag/${releaseTag}`,
    );
    assert.equal(
      manifest.commitUrl,
      `https://github.com/vega-org/vega-desktop/commit/${commitSha}`,
    );
    assert.equal(
      manifest.runUrl,
      "https://github.com/vega-org/vega-desktop/actions/runs/999",
    );

    const pointer = JSON.parse(fs.readFileSync(pointerPath, "utf8"));
    assert.equal(pointer.schema, 1);
    assert.equal(pointer.manifest, manifestRaw);
    assert.equal(pointer.signature, fs.readFileSync(manifestSigPath, "utf8").trim());

    const listResult = spawnSync("tar", ["-tzf", summary.bundleName], {
      cwd: outDir,
      encoding: "utf8",
    });
    assert.equal(listResult.status, 0, listResult.stderr);
    assert.match(listResult.stdout, /index\.html/);
    assert.match(listResult.stdout, /assets\/app\.js/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("buildDesktopOtaRelease rejects missing index.html and invalid channels", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vega-desktop-ota-bad-"));
  try {
    const emptyDist = path.join(tempRoot, "dist");
    fs.mkdirSync(emptyDist, { recursive: true });
    assert.throws(
      () =>
        buildDesktopOtaRelease({
          distDir: emptyDist,
          outDir: path.join(tempRoot, "out"),
          releaseTag: "ota-desktop-stable-desktop-native-1-1234567-1",
          runtimeVersion: "desktop-native-1",
          appVersion: "3.0.2",
          channel: "stable",
          sequence: 1,
          commitSha: "1234567890abcdef1234567890abcdef12345678",
          privateKey: "unused",
        }),
      /Missing index\.html/,
    );

    fs.writeFileSync(path.join(emptyDist, "index.html"), "<html></html>");
    assert.throws(
      () =>
        buildDesktopOtaRelease({
          distDir: emptyDist,
          outDir: path.join(tempRoot, "out"),
          releaseTag: "ota-desktop-nightly-desktop-native-1-1234567-1",
          runtimeVersion: "desktop-native-1",
          appVersion: "3.0.2",
          channel: "nightly",
          sequence: 1,
          commitSha: "1234567890abcdef1234567890abcdef12345678",
          privateKey: "unused",
        }),
      /Invalid channel/,
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

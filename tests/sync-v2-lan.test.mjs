import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const moduleUrl = (source) =>
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;

async function compileModule(relative) {
  const source = await readFile(new URL(relative, import.meta.url), "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  }).outputText;
  return moduleUrl(js);
}

const fixtures = JSON.parse(
  await readFile(new URL("./fixtures/sync-v2-lan-fixtures.json", import.meta.url), "utf8"),
);
const lanCrypto = await import(await compileModule("../src/lib/sync/v2/lanCrypto.ts"));

test("desktop lanCrypto matches shared golden vectors byte-for-byte", async () => {
  const { invite, pairing, session, envelopes } = fixtures;

  const fp = lanCrypto.computeDesktopFingerprint(invite.desktopDeviceId, invite.inviteSecret);
  assert.equal(fp, invite.desktopFingerprint);

  const uri = lanCrypto.buildPairingUri({
    inviteId: invite.inviteId,
    inviteSecret: invite.inviteSecret,
    desktopDeviceId: invite.desktopDeviceId,
    desktopFingerprint: fp,
    desktopName: invite.desktopName,
    endpoints: invite.endpoints,
    expiresAtMs: invite.expiresAtMs,
  });
  assert.equal(uri, invite.qrUri);

  const parsed = lanCrypto.parsePairingUri(uri);
  assert.equal(parsed.inviteId, invite.inviteId);
  assert.equal(parsed.desktopName, invite.desktopName);
  assert.deepEqual(parsed.endpoints, invite.endpoints);

  const proof = lanCrypto.computePairProof(
    invite.inviteSecret,
    invite.inviteId,
    pairing.phoneDeviceId,
    pairing.phoneNonce,
  );
  assert.equal(proof, pairing.pairProof);

  const pairKey = lanCrypto.derivePairKey(
    invite.inviteSecret,
    invite.desktopDeviceId,
    pairing.phoneDeviceId,
    invite.inviteId,
    pairing.phoneNonce,
  );
  assert.equal(lanCrypto.bytesToHex(pairKey), pairing.pairKeyHex);

  const sas = lanCrypto.computeConfirmationCode(
    pairKey,
    invite.desktopDeviceId,
    pairing.phoneDeviceId,
    invite.inviteId,
  );
  assert.equal(sas, pairing.confirmationCode);
  assert.equal(lanCrypto.computeKeyFingerprint(pairKey), pairing.keyFingerprint);

  const helloKey = lanCrypto.deriveHelloKey(
    pairKey,
    pairing.phoneDeviceId,
    invite.desktopDeviceId,
    session.clientNonce,
  );
  assert.equal(lanCrypto.bytesToHex(helloKey), session.helloKeyHex);

  const sessionKey = lanCrypto.deriveSessionKey(
    pairKey,
    session.sessionId,
    pairing.phoneDeviceId,
    invite.desktopDeviceId,
    session.clientNonce,
    session.serverNonce,
  );
  assert.equal(lanCrypto.bytesToHex(sessionKey), session.sessionKeyHex);

  const provider = lanCrypto.createWebCryptoAesGcmProvider();
  const checkEnv = async (key, node, aad) => {
    assert.equal(lanCrypto.bytesToUtf8(aad), node.aad);
    const sealed = await lanCrypto.sealJsonWithIv(
      provider,
      key,
      lanCrypto.hexToBytes(node.ivHex),
      aad,
      node.payload,
    );
    assert.deepEqual(sealed, node.envelope);
    const opened = await lanCrypto.openJson(provider, key, aad, node.envelope);
    assert.deepEqual(opened, node.payload);
  };

  await checkEnv(
    helloKey,
    envelopes.clientHello,
    lanCrypto.helloC2sAad(pairing.phoneDeviceId, session.clientNonce),
  );
  await checkEnv(
    helloKey,
    envelopes.serverHello,
    lanCrypto.helloS2cAad(pairing.phoneDeviceId, session.clientNonce, session.serverNonce),
  );
  await checkEnv(
    sessionKey,
    envelopes.rpcRequest,
    lanCrypto.rpcC2sAad(session.sessionId, session.seq),
  );
  await checkEnv(
    sessionKey,
    envelopes.rpcResponse,
    lanCrypto.rpcS2cAad(session.sessionId, session.seq),
  );

  await assert.rejects(() =>
    lanCrypto.openJson(
      provider,
      sessionKey,
      lanCrypto.rpcC2sAad(session.sessionId, session.seq + 1),
      envelopes.rpcRequest.envelope,
    ),
  );
});

test("parsePairingUri rejects invalid scheme, version, and tampered fingerprint", () => {
  assert.throws(() => lanCrypto.parsePairingUri("https://example.com"), /Unsupported pairing URI/);
  assert.throws(
    () => lanCrypto.parsePairingUri(fixtures.invite.qrUri.replace("v=2", "v=1")),
    /Unsupported pairing protocol version/,
  );
  assert.throws(
    () =>
      lanCrypto.parsePairingUri(
        fixtures.invite.qrUri.replace(
          fixtures.invite.desktopFingerprint,
          "0".repeat(32),
        ),
      ),
    /fingerprint mismatch/,
  );
});

test("streaming Sha256Hasher and binary frame crypto roundtrip and reject tampering", async () => {
  const full = new Uint8Array(130_000);
  for (let i = 0; i < full.length; i += 1) {
    full[i] = (i * 29 + 3) % 256;
  }
  const oneShot = lanCrypto.bytesToHex(lanCrypto.sha256(full));
  const hasher = new lanCrypto.Sha256Hasher();
  for (let offset = 0; offset < full.length; offset += 1024) {
    hasher.update(full.subarray(offset, Math.min(full.length, offset + 1024)));
  }
  assert.equal(hasher.digestHex(), oneShot);

  const provider = lanCrypto.createWebCryptoAesGcmProvider();
  const key = lanCrypto.hexToBytes(
    "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20",
  );
  const iv = lanCrypto.hexToBytes("a1b2c3d4e5f60708090a0b0c");
  const chunk = full.subarray(0, 4096);
  const chunkSha = lanCrypto.bytesToHex(lanCrypto.sha256(chunk));
  const aad = lanCrypto.fileS2cAad("sess-1", 4, "vid:1", 0, chunk.length, chunkSha);
  const frame = await lanCrypto.sealBinaryFrameWithIv(provider, key, iv, aad, chunk);
  assert.equal(frame.length, 12 + chunk.length + 16);
  const opened = await lanCrypto.openBinaryFrame(provider, key, aad, frame);
  assert.deepEqual(opened, chunk);

  const badAad = lanCrypto.fileS2cAad("sess-1", 4, "vid:1", 1, chunk.length, chunkSha);
  await assert.rejects(() => lanCrypto.openBinaryFrame(provider, key, badAad, frame));
});

test("buildPairingUri and parsePairingUri round-trip optional tls pin and reject invalid pins", () => {
  const pin = "a".repeat(64);
  const uri = lanCrypto.buildPairingUri({
    inviteId: fixtures.invite.inviteId,
    inviteSecret: fixtures.invite.inviteSecret,
    desktopDeviceId: fixtures.invite.desktopDeviceId,
    desktopFingerprint: fixtures.invite.desktopFingerprint,
    desktopName: fixtures.invite.desktopName,
    endpoints: ["https://192.168.1.42:47832"],
    expiresAtMs: fixtures.invite.expiresAtMs,
    tlsFingerprint: pin.toUpperCase(),
  });
  const parsed = lanCrypto.parsePairingUri(uri);
  assert.equal(parsed.tlsFingerprint, pin);
  assert.deepEqual(parsed.endpoints, ["https://192.168.1.42:47832"]);
  assert.throws(
    () => lanCrypto.parsePairingUri(uri.replace(`tls=${pin}`, "tls=not-a-pin")),
    /Invalid TLS certificate fingerprint/,
  );
});

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

async function loadModules() {
  const lanSrc = await readFile(new URL("../src/lib/sync/v2/lanCrypto.ts", import.meta.url), "utf8");
  const lanJs = ts.transpileModule(lanSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const lanUrl = `data:text/javascript;base64,${Buffer.from(lanJs).toString("base64")}`;
  const lan = await import(lanUrl);

  const p2pSrc = await readFile(new URL("../src/lib/sync/v2/p2pCrypto.ts", import.meta.url), "utf8");
  const p2pJs = ts
    .transpileModule(p2pSrc, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    })
    .outputText.replace("'./lanCrypto'", JSON.stringify(lanUrl));
  const p2p = await import(`data:text/javascript;base64,${Buffer.from(p2pJs).toString("base64")}`);
  return { lan, p2p };
}

test("signal key, roomId, and signalToken are symmetric and isolated from session keys", async () => {
  const { lan, p2p } = await loadModules();
  const pairKey = lan.hexToBytes("11".repeat(32));
  const k1 = p2p.deriveSignalKey(pairKey, "phone-a", "desk-b");
  const k2 = p2p.deriveSignalKey(pairKey, "desk-b", "phone-a");
  assert.equal(lan.bytesToHex(k1), lan.bytesToHex(k2));

  const helloKey = lan.deriveHelloKey(pairKey, "phone-a", "desk-b", "cn-1");
  assert.notEqual(lan.bytesToHex(k1), lan.bytesToHex(helloKey));

  const roomId = p2p.deriveRoomId(k1);
  const token = p2p.deriveSignalToken(k1);
  assert.match(roomId, /^[0-9a-f]{64}$/);
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.notEqual(roomId, token);
  assert.notEqual(token, lan.bytesToHex(k1));
  assert.notEqual(token, lan.bytesToHex(pairKey));
});

test("filterDirectOnlyIceServers strips TURN and validateSignalingUrl enforces wss://", async () => {
  const { p2p } = await loadModules();
  const filtered = p2p.filterDirectOnlyIceServers([
    { urls: ["stun:stun.example:3478", "turn:relay.example:3478", "turns:relay.example:5349"], username: "u", credential: "c" },
    { urls: "turn:only-relay.example:3478" },
  ]);
  assert.deepEqual(filtered, [{ urls: "stun:stun.example:3478" }]);
  assert.equal(p2p.isRelayIceCandidate("candidate:1 1 UDP 1 1.2.3.4 5555 typ relay raddr 0.0.0.0 rport 0"), true);
  assert.equal(p2p.isRelayIceCandidate("candidate:1 1 UDP 1 192.168.1.2 5555 typ host"), false);

  assert.equal(p2p.validateSignalingUrl("https://sig.vega.example/"), "wss://sig.vega.example");
  assert.equal(p2p.validateSignalingUrl("ws://127.0.0.1:8787/"), "ws://127.0.0.1:8787");
  assert.throws(() => p2p.validateSignalingUrl("ws://sig.vega.example"));
  assert.throws(() => p2p.validateSignalingUrl("wss://user:pass@sig.vega.example"));
});

test("P2pFrameReassembler splits and reassembles large payloads out of order", async () => {
  const { p2p } = await loadModules();
  const payload = "A".repeat(40_000) + "END";
  const frames = p2p.splitPayloadIntoFrames("stream-1", "file", 9, payload);
  assert.ok(frames.length >= 3);
  const reassembler = new p2p.P2pFrameReassembler();
  let result = null;
  for (const frame of [...frames].reverse()) {
    const decoded = p2p.decodeP2pFrame(p2p.encodeP2pFrame(frame));
    assert.ok(decoded);
    const out = reassembler.push(decoded);
    if (out) result = out;
  }
  assert.ok(result);
  assert.equal(result.kind, "file");
  assert.equal(result.seq, 9);
  assert.equal(result.payload, payload);
});

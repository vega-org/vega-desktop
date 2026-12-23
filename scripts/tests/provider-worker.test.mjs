import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from "node:path";
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const read = path => readFileSync(new URL('../../src/lib/services/' + path, import.meta.url), 'utf8');
const sdk = read('generated/providerSdk.js');
const engineModule = new WebAssembly.Module(readFileSync(require.resolve('@jitl/quickjs-ng-wasmfile-release-sync/wasm')));
const worker = ts.transpileModule(read('providerSandbox.worker.ts'), {
  compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS},
}).outputText;

// Run the shipped worker and WASM engine. Only the browser message port and
// bundler asset imports are replaced. No live providers or network required.
const RUNTIME_FAILURE = /interrupted|out of memory|memory limit exceeded|stack overflow|job limit|Provider module does not export|Unsupported provider operation|Provider request limit exceeded|response memory limit exceeded|serialization limit|result is too large|ReferenceError|\bis not defined\b/i;

function invoke(moduleCode, respond, args = {}, clock = performance, exportName = 'getStream') {
  return new Promise((resolve, reject) => {
    let receive;
    const self = {
      addEventListener: (_, handler) => {receive = handler;},
      postMessage(message) {
        if (message.type === 'result') return resolve(message);
        queueMicrotask(async () => {
          try {
            const result = await respond(message);
            await receive({data: {type:'rpc-result', token:'test', id:message.id, result}});
          } catch (error) {reject(error);}
        });
      },
    };
    const load = name => {
      if (name.endsWith('?raw')) return {__esModule:true,default:sdk};
      if (name.endsWith('?url')) return {};
      if (name === '../../platform/crypto') return {Crypto:{digestStringAsync: async (alg, text) =>
        Buffer.from(await crypto.subtle.digest(alg, new TextEncoder().encode(text))).toString('hex')}};
      return require(name);
    };
    new Function('require','exports','self','performance',worker)(load,{},self,clock);
    receive({data:{type:'invoke', token:'test', engineModule, moduleCode, exportName, args, state:{}}}).catch(reject);
  });
}

function isCompileFailure(response) {
  return response?.error !== 'Provider module does not export __compileCheck';
}

function classifySweepFailure(response) {
  if (!response?.error) return false;
  return Boolean(response.limitExceeded) || RUNTIME_FAILURE.test(response.error);
}

function loadDisabledProviders(distDir) {
  const manifestPath = join(distDir, '..', 'manifest.json');
  if (!existsSync(manifestPath)) return new Set();
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  return new Set(manifest.filter(entry => entry?.disabled).map(entry => entry.value));
}

test('stream worker handles large binary and UTF-8 responses in one invocation', async () => {
  const text = 'x'.repeat(1023 * 1024 - 1) + '\u{1F3AC}';
  const result = await invoke(`exports.getStream = async ({providerContext:{axios}}) => {
    const binary = await axios.get('https://example.org/a', {responseType:'arraybuffer'});
    await axios.get('https://example.org/a', {responseType:'arraybuffer'});
    const page = await axios.get('https://example.org/b', {responseType:'text'});
    return [binary.data.byteLength, new Uint8Array(binary.data)[0], page.data.length, page.data.slice(-2)];
  }`, ({args}) => ({
    url:args.url, status:200, headers:[], data:args.url.endsWith('/a')
      ? new Uint8Array(2 * 1024 * 1024).fill(255).buffer : new TextEncoder().encode(text).buffer,
  }));
  assert.equal(result.error, undefined);
  assert.deepEqual(result.result,[2097152,255,text.length,'\u{1F3AC}']);
});

test('stream worker allows sequential discarded 8 MiB buffers and caps live WASM memory at 256 MiB', async () => {
  const chunk = new Uint8Array(8 * 1024 * 1024);
  const sequential = await invoke(`exports.getStream = async ({providerContext:{axios}}) => {
    let last = 0;
    for (let i = 0; i < 12; i++) {
      const res = await axios.get('https://example.org/seq/' + i, {responseType:'arraybuffer'});
      last = res.data.byteLength;
    }
    return last;
  }`, ({args}) => ({url:args.url, status:200, headers:[], data:chunk.slice().buffer}));
  assert.equal(sequential.error, undefined);
  assert.equal(sequential.result, 8 * 1024 * 1024);

  const vmHeapCap = await invoke(`exports.getStream = () => {
    const chunks = [];
    for (let i = 0; i < 300; i++) chunks.push(new Uint8Array(1024 * 1024));
    return chunks.length;
  }`, null);
  assert.equal(vmHeapCap.limitExceeded, true);
  assert.match(vmHeapCap.error, /out of memory/i);

  const retainedBuffers = await invoke(`exports.getStream = async ({providerContext:{axios}}) => {
    const held = [];
    for (let i = 0; i < 36; i++) {
      held.push(await axios.get('https://example.org/bin/' + i, {responseType:'arraybuffer'}));
    }
    return held.length;
  }`, ({args}) => ({url:args.url, status:200, headers:[], data:chunk.slice().buffer}));
  assert.equal(retainedBuffers.limitExceeded, true);
  assert.match(retainedBuffers.error, /out of memory|memory limit exceeded/i);
});

test('worker classifies request limits as limitExceeded and leaves provider text errors ordinary', async () => {
  const sdkLimit = await invoke(`exports.getStream = async ({providerContext:{axios}}) => {
    for (let i = 0; i < 260; i++) {
      await axios.get('https://example.org/req/' + i);
    }
    return [];
  }`, ({args}) => ({url:args.url, status:200, headers:[], data:new ArrayBuffer(0)}));
  assert.equal(sdkLimit.limitExceeded, true);
  assert.match(sdkLimit.error, /Provider request limit exceeded/i);

  const directLimit = await invoke(`exports.getStream = async () => {
    for (let i = 0; i < 20; i++) {
      __hostSend(JSON.stringify({id: i + 1, operation: 'kvGet', args: {key: 'k'}}));
    }
    return new Promise(() => {});
  }`, () => null);
  assert.equal(directLimit.limitExceeded, true);
  assert.match(directLimit.error, /Provider request limit exceeded/i);

  const providerText = await invoke(`exports.getStream = () => {
    throw new Error('interrupted by server');
  }`, null);
  assert.equal(providerText.limitExceeded, false);
  assert.equal(providerText.error, 'interrupted by server');
});

test('stream budget allows >5s cumulative active work while enforcing 20s stream and 5s non-stream caps', async () => {
  // Busy-wait slices keep the deterministic mock clock advancing through idle waits.
  let idleNow = 0;
  let calls = 0;
  const idleOk = await invoke(
    `exports.getStream = async ({providerContext:{axios}}) => {
      for (let i = 0; i < 3; i++) {
        await axios.get('https://example.org/slice/' + i);
      }
      return ['ok'];
    }`,
    ({args}) => {
      calls++;
      idleNow += 30_000;
      return {url:args.url, status:200, headers:[], data:new ArrayBuffer(0)};
    },
    {},
    {now: () => idleNow},
  );
  assert.equal(idleOk.error, undefined);
  assert.deepEqual(idleOk.result, ['ok']);
  assert.equal(calls, 3);

  // Measure runaway active CPU caps explicitly for getStream (20s) vs getPosts (5s).
  let streamNow = 0;
  const streamStopped = await invoke(
    'exports.getStream = () => {while(true){}}',
    null,
    {},
    {now: () => (streamNow += 100)},
  );
  assert.equal(streamStopped.limitExceeded, true);
  assert.match(streamStopped.error, /active execution time limit/);
  assert.ok(streamNow >= 20_000 && streamNow < 22_000, `Expected ~20s stream budget, got ${streamNow}ms`);

  let postNow = 0;
  const postStopped = await invoke(
    'exports.getPosts = () => {while(true){}}',
    null,
    {},
    {now: () => (postNow += 100)},
    'getPosts',
  );
  assert.equal(postStopped.limitExceeded, true);
  assert.match(postStopped.error, /active execution time limit/);
  assert.ok(postNow >= 5_000 && postNow < 7_000, `Expected ~5s non-stream budget, got ${postNow}ms`);

  // Cumulative carryover: active time spent in slice 1 is subtracted before slice 2 runs.
  let cumNow = 0;
  let beforeFetch = 0;
  let afterFetch = 0;
  let fetched = false;
  const cumStopped = await invoke(
    `exports.getStream = async ({providerContext:{axios}}) => {
      for (let i = 0; i < 20000; i++) { Math.imul(i, 31); }
      await axios.get('https://example.org/p/1');
      while (true) {}
    }`,
    ({args}) => {
      beforeFetch = cumNow;
      fetched = true;
      cumNow += 15_000; // idle wait must NOT count against CPU budget
      afterFetch = cumNow;
      return {url:args.url, status:200, headers:[], data:new ArrayBuffer(0)};
    },
    {},
    {now: () => (cumNow += 100)},
  );
  assert.equal(cumStopped.limitExceeded, true);
  assert.match(cumStopped.error, /active execution time limit/);
  const activeElapsed = beforeFetch + (cumNow - afterFetch);
  assert.ok(beforeFetch > 0, `Expected measurable CPU time in slice 1, got ${beforeFetch}ms`);
  assert.ok(
    activeElapsed >= 20_000 && activeElapsed < 22_000,
    `Expected cumulative active CPU ~20s across slices (slice1=${beforeFetch}ms, slice2=${cumNow - afterFetch}ms), got ${activeElapsed}ms`,
  );

  // Confirm the 120s wall-clock deadline still interrupts slow invocations.
  // Advancing the clock per now() call ensures a missing deadline fails fast on
  // the active-CPU assertion instead of hanging inside synchronous WASM.
  let wallNow = 0;
  const wallStopped = await invoke(
    `exports.getStream = async ({providerContext:{axios}}) => {
      await axios.get('https://example.org/a');
      await axios.get('https://example.org/b');
      while (true) {}
    }`,
    ({args}) => {
      wallNow += 65_000;
      return {url:args.url, status:200, headers:[], data:new ArrayBuffer(0)};
    },
    {},
    {now: () => (wallNow += 100)},
  );
  assert.equal(wallStopped.limitExceeded, true);
  assert.match(wallStopped.error, /120 second time limit/);
});

test('sweep failure classifier flags missing exports, compile errors, and ReferenceErrors', async () => {
  const missing = await invoke('exports.mpGetStream = () => [];', null);
  assert.equal(classifySweepFailure(missing), true);
  assert.match(missing.error, /does not export getStream/i);

  const syntaxErr = await invoke('const = ;', null, {}, performance, '__compileCheck');
  assert.equal(isCompileFailure(syntaxErr), true);

  const topLevelRefErr = await invoke('missingGlobal.foo(); exports.getStream = () => [];', null, {}, performance, '__compileCheck');
  assert.equal(isCompileFailure(topLevelRefErr), true);

  const compileOk = await invoke('exports.getStream = () => [];', null, {}, performance, '__compileCheck');
  assert.equal(isCompileFailure(compileOk), false);

  assert.equal(classifySweepFailure({error: 'ReferenceError: Buffer is not defined'}), true);
  assert.equal(classifySweepFailure({error: 'Buffer is not defined'}), true);
  assert.equal(classifySweepFailure({error: 'Request failed with status code 404'}), false);
  assert.equal(classifySweepFailure({error: "unexpected token: 'https'"}), false);
});

test('parallel replies preserve headers, binary data and non-fetch values', async () => {
  const response = await invoke(`exports.getStream = async ({providerContext:{axios,kvStore}}) => {
    const [a,b,c] = await Promise.all([
      axios.get('https://example.org/a'),
      axios.get('https://example.org/b', {responseType:'arraybuffer'}),
      kvStore.get('key'),
    ]);
    return [a.data.title,a.headers['x-test'],new Uint8Array(b.data)[1],c];
  }`, ({operation,args}) => operation === 'kvGet' ? 'stored' : ({
    status:200, url:args.url, headers:[['x-test','yes']],
    data:args.url.endsWith('/a') ? new TextEncoder().encode('{"title":"\u{1F3AC}"}').buffer : new Uint8Array([0,201]).buffer,
  }));
  assert.equal(response.error,undefined);
  assert.deepEqual(response.result,['\u{1F3AC}','yes',201,'stored']);
});

// Opt in with a local build directory. Synthetic failures are expected here.
// This checks runtime health, not whether a particular site is available.
const directory = process.env.VEGA_PROVIDER_TEST_DIR;
test('local stream modules run without sandbox resource failures', {skip: !directory && 'VEGA_PROVIDER_TEST_DIR not set'}, async t => {
  const disabled = loadDisabledProviders(directory);
  const failures = [];
  let total = 0;
  let returned = 0;
  const stubRespond = ({operation,args}) => {
    if (operation === 'getBaseUrl') return 'https://example.org';
    if (operation !== 'fetch') return null;
    return {url:args.url, status:404, headers:[], data:new TextEncoder().encode('{}').buffer};
  };
  for (const name of readdirSync(directory)) {
    const path = join(directory, name, 'stream.js');
    if (!existsSync(path)) continue;
    total++;
    const code = readFileSync(path, 'utf8');
    const compileCheck = await invoke(code, stubRespond, {}, performance, '__compileCheck');
    if (isCompileFailure(compileCheck)) {
      const msg = compileCheck?.error || 'compile check failed';
      if (disabled.has(name)) t.diagnostic(`${name} (disabled): ${msg}`);
      else failures.push(`${name}: compile failure: ${msg}`);
      continue;
    }
    const response = await invoke(code, stubRespond, {link:'https://example.org/movie/1', type:'movie', isDownload:false});
    if (!response.error) returned++;
    else if (classifySweepFailure(response)) {
      if (disabled.has(name)) t.diagnostic(`${name} (disabled): ${response.error}`);
      else failures.push(`${name}: ${response.error}`);
    } else t.diagnostic(name + ': ' + response.error.slice(0,120));
  }
  t.diagnostic(`${total} modules, ${returned} returned, ${total-returned} reported errors with synthetic input`);
  assert.ok(total > 0, 'Expected at least one stream.js');
  assert.deepEqual(failures, []);
});

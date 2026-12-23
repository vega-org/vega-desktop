import {newQuickJSWASMModuleFromVariant, newVariant, type QuickJSContext, type QuickJSRuntime} from 'quickjs-emscripten';
import variant from '@jitl/quickjs-ng-wasmfile-release-sync';
import wasmUrl from '@jitl/quickjs-ng-wasmfile-release-sync/wasm?url';
import sdk from './generated/providerSdk.js?raw';
import {Crypto} from '../../platform/crypto';

const WASM_INITIAL_PAGES = 256; // 16 MiB
const WASM_MAX_PAGES = 4096; // 256 MiB hard cap for QuickJS heap, SDK, and imported buffers
const MAX_WASM_MEMORY_BYTES = WASM_MAX_PAGES * 65536;
const MAX_SERIALIZED_REPLY_BYTES = 40 * 1024 * 1024;
const LIMIT_ERROR_PATTERN =
  /out of memory|memory limit exceeded|stack overflow|interrupted|job limit|request limit exceeded|result is too large|serialization limit/i;
const FINISH_LIMIT_ERRORS = new Set([
  'out of memory',
  'Provider request limit exceeded',
  'Provider random budget exceeded',
  'Provider result is too large',
]);

// Trusted transport only. All provider code and SDK objects live in a separate
// WASM heap. No browser objects or JS functions cross that boundary.
let vm: QuickJSContext | undefined;
let runtime: QuickJSRuntime | undefined;
let wasmMemory: WebAssembly.Memory | undefined;
let token = '';
let completed = false;
let totalRequests = 0;
const active = new Set<number>();
// Stream resolution can process several mirrors in one invocation.
let cpuRemaining = 5_000;
let limitError: string | undefined;
let startedAt = 0;
const deadline = performance.now() + 120_000;

function isWasmMemoryTrap(error: unknown): boolean {
  return (
    error instanceof WebAssembly.RuntimeError ||
    (error instanceof RangeError && /out of bounds/i.test(error.message))
  );
}

function fail(error: unknown) {
  if (completed) return;
  completed = true;
  const trapped = isWasmMemoryTrap(error);
  const message = trapped
    ? limitError ?? 'Provider memory limit exceeded'
    : limitError ?? (error instanceof Error ? error.message : String(error));
  const limitExceeded = trapped || Boolean(limitError) || LIMIT_ERROR_PATTERN.test(message);
  self.postMessage({type:'result', token, limitExceeded, error:message});
}
function deliver(context: QuickJSContext, message: string, data?: ArrayBuffer) {
  // Copy bytes directly into the isolated WASM heap. Compiling each byte as
  // a numeric literal used to exhaust the VM on ordinary media probes.
  let callback: ReturnType<QuickJSContext['getProp']> | undefined;
  let json: ReturnType<QuickJSContext['newString']> | undefined;
  let body: ReturnType<QuickJSContext['newArrayBuffer']> | undefined;
  let wasmTrapped = false;
  try {
    callback = context.getProp(context.global, '__providerReply');
    json = context.newString(message);
    body = data ? context.newArrayBuffer(data) : context.undefined;
    return context.callFunction(callback, context.undefined, json, body);
  } catch (error) {
    if (isWasmMemoryTrap(error)) {
      wasmTrapped = true;
      limitError = 'Provider memory limit exceeded';
      throw new Error(limitError);
    }
    throw error;
  } finally {
    if (!wasmTrapped) {
      body?.dispose();
      json?.dispose();
      callback?.dispose();
    }
  }
}

function evaluate(code: string, replyMessage = false, data?: ArrayBuffer) {
  if (!vm || !runtime || completed) return;
  startedAt = performance.now();
  try {
    const result = replyMessage ? deliver(vm, code, data) : vm.evalCode(code);
    if (result.error) {const error = vm.dump(result.error); result.error.dispose(); throw new Error(error?.message || 'Provider execution failed');}
    result.value.dispose();
    let jobs = 0;
    while (runtime.hasPendingJob() && !completed) {
      if (++jobs > 10_000) throw new Error('Provider job limit exceeded');
      const pending = runtime.executePendingJobs(32);
      if (pending.error) {const error = vm.dump(pending.error); pending.error.dispose(); throw new Error(error?.message || 'Provider job failed');}
    }
  } finally {cpuRemaining -= performance.now() - startedAt;}
}
function reply(id: number, result?: unknown, error?: string) {
  if (!active.delete(id) || completed) return;
  let data: ArrayBuffer | undefined;
  if (result && typeof result === 'object' && 'data' in result && result.data instanceof ArrayBuffer) {
    data = result.data;
    result = {...result, data: undefined};
  }
  const message = JSON.stringify({id, result, error});
  if (message.length > MAX_SERIALIZED_REPLY_BYTES) {
    limitError = 'Provider response exceeds serialization limit';
    fail(limitError);
    return;
  }
  try {evaluate(message, true, data);} catch (failure) {fail(failure);}
}
async function request(message: string) {
  let id: number | undefined;
  try {
    if (message.length > 12 * 1024 * 1024) throw new Error('Provider request is too large');
    const parsed = JSON.parse(message); id = parsed.id;
    if (!Number.isSafeInteger(id) || active.has(id!) || active.size >= 16 || ++totalRequests > 256) {
      limitError = 'Provider request limit exceeded';
      fail(limitError);
      return;
    }
    active.add(id!);
    if (parsed.operation === '__sleep') {
      const ms = parsed.args?.ms;
      if (!Number.isFinite(ms) || ms < 0 || ms > 30_000) throw new Error('Invalid provider timer');
      setTimeout(() => reply(id!), ms); return;
    }
    if (parsed.operation === '__digest') {
      if (typeof parsed.args?.data !== 'string' || parsed.args.data.length > 2_000_000 || !['SHA-1','SHA-256','SHA-384','SHA-512'].includes(parsed.args?.algorithm)) throw new Error('Invalid provider digest');
      reply(id!, await Crypto.digestStringAsync(parsed.args.algorithm, parsed.args.data)); return;
    }
    if (!['fetch','getBaseUrl','openWebView','getCookies','kvGet','kvSet','kvDelete','kvKeys','kvClear'].includes(parsed.operation)) throw new Error('Unsupported provider operation');
    self.postMessage({type:'rpc', token, id, operation:parsed.operation, args:parsed.args});
  } catch (error) {if (id !== undefined && active.has(id)) reply(id, undefined, error instanceof Error ? error.message : String(error)); else fail(error);}
}
self.addEventListener('message', async event => {
  const message = event.data;
  if (message?.type === 'rpc-result' && message.token === token) {reply(message.id, message.result, message.error); return;}
  if (message?.type !== 'invoke' || token) return;
  token = message.token;
  try {
    if (typeof message.moduleCode !== 'string' || message.moduleCode.length > 2_000_000) throw new Error('Invalid provider module');
    wasmMemory = new WebAssembly.Memory({initial: WASM_INITIAL_PAGES, maximum: WASM_MAX_PAGES});
    const engine = await newQuickJSWASMModuleFromVariant(newVariant(variant,
      message.engineModule instanceof WebAssembly.Module
        ? {wasmModule: message.engineModule, wasmMemory}
        : {wasmLocation: wasmUrl, wasmMemory}));
    runtime = engine.newRuntime();
    runtime.setMemoryLimit(128 * 1024 * 1024);
    runtime.setMaxStackSize(512 * 1024);
    if (message.exportName === 'getStream') cpuRemaining = 20_000;
    runtime.setInterruptHandler(() => {
      const now = performance.now();
      if (now >= deadline) limitError = 'Provider exceeded the 120 second time limit';
      else if (now - startedAt >= cpuRemaining) limitError = 'Provider exceeded its active execution time limit';
      return Boolean(limitError);
    });
    vm = runtime.newContext(); // No loader: imports cannot access host or remote modules.
    const send = vm.newFunction('__hostSend', value => {const text = vm!.getString(value); queueMicrotask(() => {if (!completed) void request(text);});});
    vm.setProp(vm.global, '__hostSend', send); send.dispose();
    const finish = vm.newFunction('__hostFinish', value => {
      if (completed) return;
      if (limitError) {fail(limitError); return;}
      const text = vm!.getString(value);
      if (text.length > 8 * 1024 * 1024) {
        limitError = 'Provider result is too large';
        fail(limitError);
        return;
      }
      const result = JSON.parse(text); completed = true;
      const isNearWasmCap =
        Boolean(wasmMemory) &&
        wasmMemory!.buffer.byteLength >= MAX_WASM_MEMORY_BYTES - 16 * 1024 * 1024;
      const limitExceeded =
        typeof result.error === 'string' &&
        (FINISH_LIMIT_ERRORS.has(result.error) ||
          (isNearWasmCap && /out of memory/i.test(result.error)));
      self.postMessage({type:'result', token, limitExceeded, result:result.result, state:result.state, error:result.error});
    });
    vm.setProp(vm.global, '__hostFinish', finish); finish.dispose();
    const random = Array.from(crypto.getRandomValues(new Uint8Array(4096)));
    evaluate(`const __randomBytes=${JSON.stringify(random)};\n${sdk}\n__providerStart(${JSON.stringify(message)})`);
  } catch (error) {fail(error);}
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

/**
 * Minimal React hooks harness to mount `useGamepadNavigation` in isolation
 * and observe every call to `navigator.getGamepads`, `window.addEventListener`,
 * `requestAnimationFrame`, and dispatched `KeyboardEvent`s.
 */
function mountGamepadHook({ ua, tvMode = true, gamepads = [] }) {
  const source = readFileSync(
    new URL('../src/lib/hooks/useGamepadNavigation.ts', import.meta.url),
    'utf8',
  );
  const code = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
  }).outputText;

  let currentTvMode = tvMode;
  const windowListeners = new Map();
  const documentListeners = new Map();
  const dispatchedKeyEvents = [];
  const dispatchedCustomEvents = [];
  let getGamepadsCalls = 0;
  let rafId = 0;
  const rafQueue = new Map();
  let cancelledRafs = 0;
  let nowMs = 1000;

  const addListener = (map, type, fn) => {
    if (!map.has(type)) map.set(type, new Set());
    map.get(type).add(fn);
  };
  const removeListener = (map, type, fn) => {
    map.get(type)?.delete(fn);
  };

  const activeElement = {
    dispatchEvent(event) {
      dispatchedKeyEvents.push(event);
      return true;
    },
  };

  const windowObj = {
    addEventListener(type, fn) {
      addListener(windowListeners, type, fn);
    },
    removeEventListener(type, fn) {
      removeListener(windowListeners, type, fn);
    },
    dispatchEvent(event) {
      dispatchedCustomEvents.push(event);
      for (const fn of windowListeners.get(event.type) ?? []) fn(event);
      return true;
    },
  };

  const documentObj = {
    visibilityState: 'visible',
    activeElement,
    body: activeElement,
    addEventListener(type, fn) {
      addListener(documentListeners, type, fn);
    },
    removeEventListener(type, fn) {
      removeListener(documentListeners, type, fn);
    },
  };

  const navigatorObj = {
    userAgent: ua,
    getGamepads() {
      getGamepadsCalls += 1;
      return gamepads;
    },
  };

  // Minimal React hook state machine (supports re-render on setState)
  let stateIndex = 0;
  let refIndex = 0;
  let effectIndex = 0;
  const states = [];
  const refs = [];
  const effects = [];

  const reactMock = {
    useState(init) {
      const idx = stateIndex++;
      if (!(idx in states)) {
        states[idx] = typeof init === 'function' ? init() : init;
      }
      const setState = (next) => {
        const value = typeof next === 'function' ? next(states[idx]) : next;
        if (!Object.is(value, states[idx])) {
          states[idx] = value;
          render();
        }
      };
      return [states[idx], setState];
    },
    useRef(init) {
      const idx = refIndex++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    },
    useEffect(fn, deps) {
      const idx = effectIndex++;
      const prev = effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        prev?.cleanup?.();
        const cleanup = fn();
        effects[idx] = { deps, cleanup };
      }
    },
  };

  class FakeKeyboardEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.key = init.key;
      this.code = init.code;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
    }
  }
  class FakeCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const sandbox = {
    window: windowObj,
    document: documentObj,
    navigator: navigatorObj,
    performance: { now: () => nowMs },
    KeyboardEvent: FakeKeyboardEvent,
    CustomEvent: FakeCustomEvent,
    requestAnimationFrame(cb) {
      const id = ++rafId;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      if (rafQueue.delete(id)) cancelledRafs += 1;
    },
    setTimeout(cb) {
      // Execute keyup immediately in tests so assertions stay synchronous
      cb();
      return 1;
    },
  };

  const module = { exports: {} };
  const factory = runInNewContext(
    `(function(require,module,exports){${code}\n})`,
    sandbox,
  );
  factory(
    (id) => {
      if (id === 'react') return reactMock;
      if (id === '../storage/SettingsStorage') {
        return {
          settingsStorage: {
            isTvModeEnabled: () => currentTvMode,
          },
        };
      }
      throw new Error(`Unexpected import: ${id}`);
    },
    module,
    module.exports,
  );

  function render() {
    stateIndex = 0;
    refIndex = 0;
    effectIndex = 0;
    module.exports.useGamepadNavigation();
  }

  render();

  return {
    exports: module.exports,
    getGamepadsCalls: () => getGamepadsCalls,
    windowListeners,
    dispatchedKeyEvents,
    dispatchedCustomEvents,
    rafQueue,
    cancelledRafs: () => cancelledRafs,
    stepFrame(dtMs = 16) {
      nowMs += dtMs;
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) cb();
    },
    setTvMode(next) {
      currentTvMode = next;
      windowObj.dispatchEvent({ type: 'vega_tv_mode_changed' });
    },
    unmount() {
      for (const e of effects) e?.cleanup?.();
    },
  };
}

test('Android TV / Sony Bravia never activates Chromium Gamepad API', () => {
  const androidUserAgents = [
    'Mozilla/5.0 (Linux; Android 12; BRAVIA 4K VH22 Build/STT2.230505.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Linux; Android 14; Google TV Streamer; wv) AppleWebKit/537.36',
    'Mozilla/5.0 (Linux; Android 11; Android TV) AppleWebKit/537.36',
  ];

  for (const ua of androidUserAgents) {
    const h = mountGamepadHook({ ua, tvMode: true });
    assert.equal(h.exports.isGamepadApiSafe(), false, `expected unsafe for ${ua}`);
    assert.equal(h.getGamepadsCalls(), 0, 'navigator.getGamepads must never be called on Android');
    assert.equal(
      h.windowListeners.get('gamepadconnected')?.size ?? 0,
      0,
      'gamepadconnected listener must never be attached on Android',
    );
    assert.equal(
      h.windowListeners.get('gamepaddisconnected')?.size ?? 0,
      0,
      'gamepaddisconnected listener must never be attached on Android',
    );
    assert.equal(h.rafQueue.size, 0, 'no rAF polling loop should start on Android');

    // Toggling TV mode off and back on must still never touch the Gamepad API
    h.setTvMode(false);
    h.setTvMode(true);
    assert.equal(h.getGamepadsCalls(), 0);
    assert.equal(h.windowListeners.get('gamepadconnected')?.size ?? 0, 0);
    h.unmount();
  }
});

test('Desktop and non-Android TV hosts still support gamepad navigation', () => {
  const makeGamepad = (pressedIndices = []) => ({
    connected: true,
    axes: [0, 0],
    buttons: Array.from({ length: 16 }, (_, i) => ({
      pressed: pressedIndices.includes(i),
    })),
  });

  const gamepads = [makeGamepad([])];
  const h = mountGamepadHook({
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    tvMode: true,
    gamepads,
  });

  assert.equal(h.exports.isGamepadApiSafe(), true);
  assert.ok(h.getGamepadsCalls() >= 1, 'desktop polls getGamepads when TV mode is enabled');
  assert.equal(h.windowListeners.get('gamepadconnected')?.size, 1);

  // Press D-pad Down (button 13) -> dispatches exactly one ArrowDown keydown + keyup
  gamepads[0] = makeGamepad([13]);
  h.stepFrame(16);
  const downKeydowns = h.dispatchedKeyEvents.filter(
    (e) => e.type === 'keydown' && e.key === 'ArrowDown' && e.code === 'ArrowDown',
  );
  assert.equal(downKeydowns.length, 1);

  // Release D-pad, press A (button 0) -> dispatches Enter
  gamepads[0] = makeGamepad([0]);
  h.stepFrame(16);
  const enterKeydowns = h.dispatchedKeyEvents.filter(
    (e) => e.type === 'keydown' && e.key === 'Enter' && e.code === 'Enter',
  );
  assert.equal(enterKeydowns.length, 1);

  // Disabling TV mode cleans up listeners and stops rAF polling
  h.setTvMode(false);
  assert.equal(h.windowListeners.get('gamepadconnected')?.size, 0);
  assert.equal(h.rafQueue.size, 0);
  h.unmount();
});

test('usePlayerEngine keeps screen awake via VegaScreen native bridge on Android WebView', () => {
  const source = readFileSync(
    new URL('../src/lib/hooks/usePlayerEngine.ts', import.meta.url),
    'utf8',
  );
  // Extract the wake-lock effect to verify Android WebView fallback behavior directly
  assert.match(source, /VegaScreen\?:\s*\{\s*setKeepScreenOn:\s*\(keepOn:\s*boolean\)\s*=>\s*void\s*\}/);
  assert.match(source, /screenBridge\?\.setKeepScreenOn\(true\)/);
  assert.match(source, /screenBridge\?\.setKeepScreenOn\(false\)/);
  assert.match(source, /if\s*\(!screenBridge && !supportsWakeLock\)\s*return;/);
});

test('MainActivity wires VegaScreen bridge and maps controller A/B to native OK/Back keys', () => {
  const kt = readFileSync(
    new URL(
      '../src-tauri/gen/android/app/src/main/java/com/vega/desktop/MainActivity.kt',
      import.meta.url,
    ),
    'utf8',
  );
  assert.match(kt, /webView\.addJavascriptInterface\(ScreenBridge\(\),\s*"VegaScreen"\)/);
  assert.match(kt, /fun setKeepScreenOn\(keepOn: Boolean\)/);
  assert.match(kt, /FLAG_KEEP_SCREEN_ON/);
  assert.match(kt, /override fun dispatchKeyEvent\(event: KeyEvent\): Boolean/);
  assert.match(kt, /KeyEvent\.KEYCODE_BUTTON_A\s*->\s*KeyEvent\.KEYCODE_DPAD_CENTER/);
  assert.match(kt, /KeyEvent\.KEYCODE_BUTTON_B\s*->\s*KeyEvent\.KEYCODE_BACK/);
});

test('MetaPage calls all React hooks before any early return (prevents black screen Error #310)', () => {
  const src = readFileSync(
    new URL('../src/pages/MetaPage.tsx', import.meta.url),
    'utf8',
  );
  const firstEarlyReturn = src.indexOf('return <ContentDetailSkeleton />');
  assert.ok(firstEarlyReturn > 0, 'expected ContentDetailSkeleton early return');
  const afterEarlyReturn = src.slice(firstEarlyReturn);
  const hookAfterReturn = afterEarlyReturn.match(
    /\buse(?:State|Effect|Memo|Callback|Ref|LayoutEffect|Context|Reducer)\s*\(/,
  );
  assert.equal(
    hookAfterReturn,
    null,
    `found React hook called after early return in MetaPage.tsx: ${hookAfterReturn?.[0]}`,
  );
});

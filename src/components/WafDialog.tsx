import React, { useCallback, useEffect, useRef, useState } from 'react';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { invoke } from '@tauri-apps/api/core';
import { useWafStore, WafRequest } from '../lib/zustand/wafStore';
import { OpenWebViewResult } from '../lib/providers/types';
import { storeJarCookies, storeVerificationUserAgent } from '../lib/providers/providerCookieJar';
import './WafDialog.css';

interface CookieInfo {
  name: string;
  value: string;
  domain: string;
  path: string;
  http_only: boolean;
  secure: boolean;
  expires?: number;
}

const WAF_WEBVIEW_LABEL = 'waf-solver';
const labelFor = (request: WafRequest) => `${WAF_WEBVIEW_LABEL}-${request.id}`;

async function getCookiesForUrl(url: string, label: string): Promise<Record<string, string>> {
  try {
    const cookies = await invoke<CookieInfo[]>('get_cookies_for_url', {
      webviewLabel: label,
      url,
    });
    const map: Record<string, string> = {};
    for (const c of cookies) {
      map[c.name] = c.value;
    }
    return map;
  } catch {
    return {};
  }
}

/**
 * Runs JavaScript in the solver window (Rust command waf_eval) and returns
 * the parsed result. Undefined if the window is gone or the script fails.
 */
async function wafEval<T>(script: string, label: string): Promise<T | undefined> {
  try {
    const raw = await invoke<string>('waf_eval', { script, webviewLabel:label });
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

const GRAB_HTML_JS = '(function(){try{return document.documentElement.outerHTML;}catch(e){return "";}})()';
const GRAB_UA_JS = '(function(){try{return navigator.userAgent;}catch(e){return "";}})()';

/**
 * Script for OpenWebViewOptions.injectedJavaScript, same contract as mobile.
 * Runs once per document: a navigation drops the marker, so the next poll
 * injects again. The page posts through window.ReactNativeWebView.postMessage;
 * messages are queued and drained by each poll.
 */
function buildInjectPollScript(userScript: string): string {
  return `(function(){
  try {
    if (!window.__vegaWaf) {
      var state = { queue: [] };
      window.__vegaWaf = state;
      window.ReactNativeWebView = {
        postMessage: function (message) {
          state.queue.push(typeof message === 'string' ? message : JSON.stringify(message));
        }
      };
      try {
        (function(){
${userScript}
        })();
      } catch (e) {
        console.warn('[WAF] injected script failed', e);
      }
    }
    return JSON.stringify(window.__vegaWaf.queue.splice(0));
  } catch (e) {
    return '[]';
  }
})()`;
}

function buildCookieString(map: Record<string, string>): string {
  return Object.entries(map)
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

export const WafDialog: React.FC = () => {
  const request = useWafStore(state => state.requests[0]);
  const remove = useWafStore(state => state.remove);

  const [visible, setVisible] = useState(false);

  const settledRef = useRef(false);
  const webviewRef = useRef<WebviewWindow | null>(null);
  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const initialCookiesRef = useRef<Set<string>>(new Set());
  const webviewReadyRef = useRef(false);

  useEffect(() => {
    settledRef.current = false;
    webviewReadyRef.current = false;
    initialCookiesRef.current = new Set();
  }, [request?.id]);

  const cleanup = useCallback(() => {
    if (pollIntervalRef.current) {
      clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const closeWebview = useCallback(async () => {
    const opened = webviewRef.current;
    webviewRef.current = null;
    if (opened) {
      try {
        await opened.destroy();
      } catch {
        // already closed
      }
    }
    setVisible(false);
  }, []);

  const finalizeResolve = useCallback(
    async (req: WafRequest, data?: string, dismissed = false) => {
      cleanup();
      try {
        req.signal?.throwIfAborted();
        // Page response like mobile: the injected script's payload, else the
        // rendered HTML of the page.
        const pageData = dismissed ? '' : data ?? (await wafEval<string>(GRAB_HTML_JS, labelFor(req))) ?? '';
        // cf_clearance is bound to the solving browser's User-Agent; retries must reuse it.
        const realUserAgent = dismissed ? undefined : await wafEval<string>(GRAB_UA_JS, labelFor(req));
        const cookiesRaw = await invoke<CookieInfo[]>('get_cookies_for_url', {
          webviewLabel: labelFor(req),
          url: req.url,
        });
        req.signal?.throwIfAborted();

        const cookieMap: Record<string, string> = {};
        let expiresAt: number | null = null;

        for (const c of cookiesRaw) {
          cookieMap[c.name] = c.value;
          // Use the specific cookie we were waiting for to determine the session expiry,
          if (req.waitForCookie && c.name === req.waitForCookie && c.expires) {
            expiresAt = c.expires;
          }
        }

        storeJarCookies(
          req.author,
          req.url,
          cookiesRaw.map(c => ({
            name: c.name,
            value: c.value,
            domain: c.name.startsWith('__Host-') ? undefined : c.domain || undefined,
            path: c.path,
            secure: c.secure,
            expiresAt: c.expires ? c.expires * 1000 : null,
          })),
        );

        const cookies = buildCookieString(cookieMap);

        const resolvedUserAgent =
          (typeof realUserAgent === 'string' && realUserAgent) ||
          req.headers?.['User-Agent'] ||
          '';
        if (!dismissed && resolvedUserAgent) {
          storeVerificationUserAgent(req.author, req.url, resolvedUserAgent);
        }

        const result: OpenWebViewResult = {
          data: typeof pageData === 'string' ? pageData : '',
          cookies,
          cookieMap,
          url: req.url,
          userAgent: resolvedUserAgent,
          expires: expiresAt || undefined,
        };
        if (dismissed) req.reject(new Error('WAF_DIALOG_CANCELLED'));
        else req.resolve(result);
      } catch (e) {
        req.reject(
          dismissed ? new Error('WAF_DIALOG_CANCELLED') :
          e instanceof Error ? e : new Error('Failed to read cookies'),
        );
      } finally {
        remove(req.id);
        if (webviewRef.current?.label === labelFor(req)) closeWebview();
      }
    },
    [remove, closeWebview, cleanup],
  );

  const cancel = useCallback(() => {
    if (!request || settledRef.current) return;
    settledRef.current = true;
    void finalizeResolve(request, undefined, true);
  }, [request, finalizeResolve]);

  const resolveWithPage = useCallback(() => {
    if (!request || settledRef.current) return;
    settledRef.current = true;
    finalizeResolve(request);
  }, [request, finalizeResolve]);

  // Open the webview when a new request arrives
  useEffect(() => {
    if (!request) {
      setVisible(false);
      return;
    }

    let disposed = false;
    const openWebview = async () => {
      // Close any existing webview first
      const existing = await WebviewWindow.getByLabel(labelFor(request));
      if (existing) {
        try { await existing.destroy(); } catch { }
      }
      if (disposed || request.signal?.aborted) return;

      // Keep WebView2's own User-Agent. A spoofed one (e.g. the Mac Chrome
      // default) contradicts the engine's client hints and navigator.platform,
      // and Turnstile then never clears.
      const webview = new WebviewWindow(labelFor(request), {
        url: request.url,
        title: request.title || 'Security Check - Please complete the challenge',
        width: 800,
        height: 600,
        center: true,
        // A private session per solve: no cookies from earlier solves (maybe
        // another author's) and none left behind. The solved cookies are
        // read before the window closes and saved to the author's jar.
        incognito: true,
      });

      webviewRef.current = webview;

      webview.once('tauri://created', async () => {
        if (disposed || request.signal?.aborted) {void webview.destroy().catch(() => {}); return;}
        setVisible(true);
        // Snapshot existing cookies so we only auto-resolve on NEW ones
        try {
          const existing = await getCookiesForUrl(request.url, labelFor(request));
          if (disposed || request.signal?.aborted) return;
          initialCookiesRef.current = new Set(Object.keys(existing));
        } catch { }
        webviewReadyRef.current = true;
      });

      webview.once('tauri://error', (e: any) => {
        if (disposed || request.signal?.aborted) return;
        console.error('WafDialog webview error:', e.payload);
        if (!settledRef.current) {
          settledRef.current = true;
          cleanup();
          request.reject(new Error(`WAF dialog failed: ${e.payload || 'Unknown'}`));
          remove(request.id);
        }
        setVisible(false);
      });

      // Closing the popup = cancel, like mobile's close button
      webview.onCloseRequested(event => {
        if (disposed || request.signal?.aborted) return;
        if (!settledRef.current) {
          event.preventDefault();
          cancel();
        }
      });
    };

    void openWebview().catch(error => {
      if (disposed) return;
      cleanup(); request.reject(error instanceof Error ? error : new Error('Failed to open verification window')); remove(request.id);
    });

    return () => {
      disposed = true;
      cleanup();
      const opened = webviewRef.current;
      webviewRef.current = null;
      if (opened) void opened.destroy().catch(() => {});
    };
  }, [request?.id]);

  // Injected script (OpenWebViewOptions.injectedJavaScript), like mobile.
  // A message {__waf: true, data} or {__waf: true, token} resolves the
  // request with that payload.
  useEffect(() => {
    const userScript = request?.injectedJavaScript;
    if (!request || !userScript) return;

    const req = request;
    const script = buildInjectPollScript(userScript);
    let cancelled = false;
    let running = false;

    const poll = async () => {
      if (cancelled || running || settledRef.current || !webviewReadyRef.current) return;
      running = true;
      try {
        const queued = JSON.parse((await wafEval<string>(script, labelFor(req))) || '[]') as string[];
        for (const raw of queued) {
          let msg: any;
          try {
            msg = JSON.parse(raw);
          } catch {
            continue;
          }
          if (!msg?.__waf || (msg.data === undefined && msg.token === undefined)) continue;
          if (cancelled || settledRef.current) return;
          settledRef.current = true;
          const payload = msg.data !== undefined ? msg.data : msg.token;
          finalizeResolve(req, typeof payload === 'string' ? payload : JSON.stringify(payload));
          return;
        }
      } catch {
        // Page still loading or mid-navigation; retry on the next tick.
      } finally {
        running = false;
      }
    };

    const interval = setInterval(poll, 700);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [request?.id, request?.injectedJavaScript, finalizeResolve]);

  // Poll for the waitForCookie - exactly like mobile
  useEffect(() => {
    const cookieName = request?.waitForCookie;
    const url = request?.url;
    if (!cookieName || !url) return;

    let cancelled = false;

    const poll = async () => {
      if (cancelled || settledRef.current || !webviewReadyRef.current) return;
      const cookieMap = await getCookiesForUrl(url, labelFor(request!));
      if (cancelled || request?.signal?.aborted || settledRef.current) return;
      if (
        cookieMap[cookieName] &&
        !initialCookiesRef.current.has(cookieName)
      ) {
        resolveWithPage();
      }
    };

    // Delay first poll to let webview load
    pollIntervalRef.current = setInterval(poll, 1000);
    return () => {
      cancelled = true;
      if (pollIntervalRef.current) {
        clearInterval(pollIntervalRef.current);
        pollIntervalRef.current = null;
      }
    };
  }, [request?.id, request?.waitForCookie, request?.url, resolveWithPage]);

  // Timeout
  useEffect(() => {
    if (!request?.timeoutMs) return;
    timeoutRef.current = setTimeout(() => cancel(), request.timeoutMs);
    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
    };
  }, [request, cancel]);

  if (!request || !visible) return null;

  // Return null because the WAF solver uses an OS-level WebviewWindow
  // We don't need to show an overlay in the main application UI.
  return null;
};

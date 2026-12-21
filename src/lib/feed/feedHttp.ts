import { isTauriRuntime } from "../../platform/host";
import { platformFetch } from "../../platform/network";

export const MAX_FEED_CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 20_000;

export interface FeedJsonResponse<T> {
  ok: boolean;
  status: number;
  headers: Headers;
  data?: T;
}

function abortError(signal?: AbortSignal): unknown {
  if (signal?.reason !== undefined) return signal.reason;
  return new DOMException("Aborted", "AbortError");
}

export function createConcurrencyLimiter(limit: number) {
  const max = Math.max(1, Math.floor(limit));
  let active = 0;
  const queue: Array<() => void> = [];

  const next = () => {
    while (active < max && queue.length > 0) {
      const start = queue.shift();
      start?.();
    }
  };

  return function runWithSlot<T>(
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(abortError(signal));
    }

    return new Promise<T>((resolve, reject) => {
      let started = false;
      let settled = false;

      const onAbort = () => {
        if (started || settled) return;
        settled = true;
        const idx = queue.indexOf(start);
        if (idx >= 0) queue.splice(idx, 1);
        reject(abortError(signal));
      };

      const start = () => {
        if (settled) return;
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) {
          settled = true;
          reject(abortError(signal));
          next();
          return;
        }
        started = true;
        active += 1;
        Promise.resolve()
          .then(task)
          .then(
            (value) => {
              settled = true;
              resolve(value);
            },
            (error) => {
              settled = true;
              reject(error);
            },
          )
          .finally(() => {
            active -= 1;
            next();
          });
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      if (active < max) {
        start();
      } else {
        queue.push(start);
      }
    });
  };
}

export const runWithFeedSlot = createConcurrencyLimiter(MAX_FEED_CONCURRENCY);

export async function feedRequestJson<T>(
  url: string,
  init: RequestInit = {},
  signal?: AbortSignal,
): Promise<FeedJsonResponse<T>> {
  return runWithFeedSlot(async () => {
    signal?.throwIfAborted();
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, REQUEST_TIMEOUT_MS);

    try {
      const requestInit: RequestInit = {
        ...init,
        signal: controller.signal,
        credentials: "omit",
        redirect: "error",
      };
      const response = isTauriRuntime()
        ? await (await import("@tauri-apps/plugin-http")).fetch(url, {
            ...requestInit,
            maxRedirections: 0,
          })
        : await platformFetch(url, requestInit);

      const text = await response.text();
      let data: T | undefined;
      if (text) {
        try {
          data = JSON.parse(text) as T;
        } catch {
          data = undefined;
        }
      }
      return {
        ok: response.ok,
        status: response.status,
        headers: response.headers,
        data,
      };
    } catch (error) {
      if (signal?.aborted) {
        throw abortError(signal);
      }
      if (timedOut) {
        throw new Error("Request timed out. Try again.");
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }, signal);
}

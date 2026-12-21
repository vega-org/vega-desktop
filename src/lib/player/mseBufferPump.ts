export interface MseBufferLimits {
  aheadSeconds: number;
  behindSeconds: number;
  maxBytes: number;
  pollMs?: number;
}

const aborted = () => new DOMException("MSE stream superseded", "AbortError");

function wait(signal: AbortSignal, milliseconds: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(aborted());
      return;
    }
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    };
    const cancel = () => {
      cleanup();
      reject(aborted());
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

function update(
  buffer: SourceBuffer,
  signal: AbortSignal,
  operation: () => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(aborted());
      return;
    }
    const cleanup = () => {
      buffer.removeEventListener("updateend", done);
      buffer.removeEventListener("error", failed);
      buffer.removeEventListener("abort", failed);
      signal.removeEventListener("abort", cancel);
    };
    const done = () => {
      cleanup();
      resolve();
    };
    const failed = () => {
      cleanup();
      reject(new Error("Media buffer update failed"));
    };
    const cancel = () => {
      cleanup();
      reject(aborted());
    };
    buffer.addEventListener("updateend", done);
    buffer.addEventListener("error", failed);
    buffer.addEventListener("abort", failed);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      operation();
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

/** One read/append at a time: no accumulating queue of downloaded movie bytes. */
export async function pumpMseStream({
  reader,
  buffer,
  mediaSource,
  video,
  signal,
  limits,
}: {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  buffer: SourceBuffer;
  mediaSource: MediaSource;
  video: Pick<HTMLVideoElement, "currentTime"> & Partial<Pick<HTMLVideoElement, "paused">>;
  signal: AbortSignal;
  limits: MseBufferLimits;
}): Promise<void> {
  const retained: { end: number; bytes: number }[] = [];
  let aheadBytes = 0;
  let removedThrough = 0;
  const cancelReader = () => {
    reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancelReader, { once: true });
  const end = () =>
    buffer.buffered.length
      ? buffer.buffered.end(buffer.buffered.length - 1)
      : 0;
  const ahead = () => {
    if (!buffer.buffered.length) return 0;
    // Remux timestamps can start above zero during a seek/preroll.
    return Math.max(
      0,
      end() - Math.max(video.currentTime, buffer.buffered.start(0)),
    );
  };
  // Bytes of a fragment whose end is not yet known (buffered end has not
  // advanced). They must be appended to complete the fragment, so they never
  // count against the byte budget: holding them back would deadlock.
  const incompleteBytes = () => {
    let total = 0;
    for (const entry of retained) if (!Number.isFinite(entry.end)) total += entry.bytes;
    return total;
  };
  // Wait for playback before reading more? Never while playback is starving,
  // or nothing could advance the playhead and free the budget.
  const overBudget = () => {
    const bufferedAhead = ahead();
    if (bufferedAhead < 0.5) return false;
    return (
      bufferedAhead >= limits.aheadSeconds ||
      aheadBytes - incompleteBytes() >= limits.maxBytes
    );
  };
  const prune = async () => {
    while (retained.length && retained[0].end <= video.currentTime)
      aheadBytes -= retained.shift()!.bytes;
    const cutoff = Math.max(0, video.currentTime - limits.behindSeconds);
    if (
      !buffer.buffered.length ||
      buffer.updating ||
      cutoff <= removedThrough + 1 ||
      buffer.buffered.start(0) >= cutoff
    )
      return;
    await update(buffer, signal, () => buffer.remove(0, cutoff));
    removedThrough = cutoff;
  };
  try {
    while (!signal.aborted && mediaSource.readyState === "open") {
      await prune();
      // The byte budget counts unplayed data; otherwise a high-bitrate stream
      // could stall before reaching the normal back-buffer eviction boundary.
      // Pausing stops reads once either budget is filled. TCP backpressure
      // then slows the local proxy and FFmpeg instead of filling JS memory.
      if (overBudget()) {
        await wait(signal, limits.pollMs || 200);
        continue;
      }
      const { done, value } = await reader.read();
      if (signal.aborted) throw aborted();
      if (done) {
        if (mediaSource.readyState === "open") mediaSource.endOfStream();
        return;
      }
      if (!value?.byteLength) continue;
      // Limit each append even if a fetch implementation returns a large read.
      for (let offset = 0; offset < value.byteLength; offset += 256 * 1024) {
        const part = value.subarray(
          offset,
          Math.min(value.byteLength, offset + 256 * 1024),
        );
        const previousEnd = end();
        let appended = false;
        let stalledQuotaRetries = 0;
        let pausedQuotaWaits = 0;
        let lastQuotaTime = video.currentTime;
        while (!appended) {
          if (signal.aborted) throw aborted();
          if (mediaSource.readyState !== "open")
            throw new Error("Media buffer closed");
          await prune();
          // Only wait between fragments: the rest of a read must be appended
          // before the fragment can complete and the playhead can use it.
          if (!retained.some((entry) => !Number.isFinite(entry.end)) && overBudget()) {
            await wait(signal, limits.pollMs || 200);
            continue;
          }
          try {
            await update(buffer, signal, () =>
              buffer.appendBuffer(part as unknown as BufferSource),
            );
            appended = true;
          } catch (error) {
            if (
              !(error instanceof DOMException) ||
              error.name !== "QuotaExceededError"
            )
              throw error;
            const beforeRemove = removedThrough;
            await prune();
            if (removedThrough === beforeRemove && buffer.buffered.length && !buffer.updating) {
              const emergencyCutoff = Math.max(0, video.currentTime - 1);
              if (emergencyCutoff > buffer.buffered.start(0) + 0.5) {
                try {
                  await update(buffer, signal, () =>
                    buffer.remove(buffer.buffered.start(0), emergencyCutoff),
                  );
                  removedThrough = Math.max(removedThrough, emergencyCutoff);
                } catch {}
              }
            }
            const freed = removedThrough > beforeRemove;
            // A seek moves the playhead either way; both make room to retry.
            const moved = Math.abs(video.currentTime - lastQuotaTime) > 0.05;
            if (freed || moved) {
              stalledQuotaRetries = 0;
              pausedQuotaWaits = 0;
              lastQuotaTime = video.currentTime;
            } else if (video.paused) {
              // Paused with a full buffer is normal: wait for play or a seek
              // (abort still ends the wait), backing off up to 1s per poll.
              stalledQuotaRetries = 0;
              pausedQuotaWaits += 1;
              const poll = limits.pollMs || 200;
              await wait(signal, Math.min(1000, poll * Math.min(pausedQuotaWaits, 5)));
              continue;
            } else {
              stalledQuotaRetries += 1;
              const maxRetries = ahead() < 0.5 ? 10 : 40;
              if (stalledQuotaRetries >= maxRetries) {
                throw new Error("Media buffer quota exceeded");
              }
            }
            await wait(signal, limits.pollMs || 200);
          }
        }
        const bufferedEnd = end();
        if (bufferedEnd > previousEnd) {
          for (const entry of retained)
            if (!Number.isFinite(entry.end)) entry.end = bufferedEnd;
        }
        retained.push({
          end: bufferedEnd > previousEnd ? bufferedEnd : Infinity,
          bytes: part.byteLength,
        });
        aheadBytes += part.byteLength;
      }
    }
  } finally {
    signal.removeEventListener("abort", cancelReader);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    retained.length = 0;
  }
}

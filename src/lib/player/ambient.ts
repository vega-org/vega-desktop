export type AmbientColors = [string, string, string, string];

export type AmbientBars = {
  top: number;
  bottom: number;
  left: number;
  right: number;
};

export interface AmbientConfig {
  enabled: boolean;
  intensity: number;
  spread: number;
  responseMs: number;
}

const EMPTY_BARS: AmbientBars = { top: 0, bottom: 0, left: 0, right: 0 };

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

export function getAmbientBars(
  width: number,
  height: number,
  videoWidth: number,
  videoHeight: number,
  cropped = false,
  zoomLevel = 100,
): AmbientBars {
  if (
    ![width, height, videoWidth, videoHeight, zoomLevel].every(
      (n) => Number.isFinite(n) && n > 0,
    )
  ) {
    return { ...EMPTY_BARS };
  }
  const baseRatio = cropped
    ? Math.max(width / videoWidth, height / videoHeight)
    : Math.min(width / videoWidth, height / videoHeight);
  const scale = zoomLevel / 100;
  const fittedW = videoWidth * baseRatio * scale;
  const fittedH = videoHeight * baseRatio * scale;
  const vertical = Math.max(0, Math.floor((height - fittedH) / 2));
  const horizontal = Math.max(0, Math.floor((width - fittedW) / 2));
  return {
    top: vertical,
    bottom: vertical,
    left: horizontal,
    right: horizontal,
  };
}

export function hasAmbientBars(bars: AmbientBars): boolean {
  return bars.top > 0 || bars.bottom > 0 || bars.left > 0 || bars.right > 0;
}

export function validAmbientColors(value: unknown): value is AmbientColors {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every(
      (color) => typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color),
    )
  );
}

export function validAmbientBars(value: unknown): value is AmbientBars {
  if (!value || typeof value !== "object") return false;
  const bars = value as AmbientBars;
  return [bars.top, bars.bottom, bars.left, bars.right].every(
    (n) => typeof n === "number" && Number.isFinite(n) && n >= 0,
  );
}

// Keep only two tiny palettes; favor the current frame to avoid trailing cuts.
export function blendAmbientHistory(
  previous: AmbientColors | null,
  sampled: AmbientColors,
): AmbientColors {
  if (!previous) return sampled;
  return sampled.map(
    (color, index) =>
      "#" +
      [1, 3, 5]
        .map((offset) => {
          const before = parseInt(previous[index].slice(offset, offset + 2), 16);
          const current = parseInt(color.slice(offset, offset + 2), 16);
          return Math.round(current * 0.8 + before * 0.2)
            .toString(16)
            .padStart(2, "0");
        })
        .join(""),
  ) as AmbientColors;
}

/** Match sampling to smoothing; retain the 250ms cadence at the 220ms default. */
export function getAmbientSampleInterval(responseMs: number): number {
  const response = clampNumber(responseMs, 16, 1000, 220);
  return Math.max(33, Math.min(1000, Math.round((response * 250) / 220)));
}

export function extractAmbientColorsFromPixels(
  pixels: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): AmbientColors {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    pixels.length < width * height * 4
  ) {
    return ["#000000", "#000000", "#000000", "#000000"];
  }

  const halfX = Math.max(1, Math.floor(width / 2));
  const halfY = Math.max(1, Math.floor(height / 2));
  const sums = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const counts = [0, 0, 0, 0];

  for (let y = 0; y < height; y++) {
    const qy = y < halfY ? 0 : 1;
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x++) {
      const qx = x < halfX ? 0 : 1;
      const q = qy * 2 + qx;
      const idx = rowOffset + x * 4;
      sums[q * 3] += pixels[idx];
      sums[q * 3 + 1] += pixels[idx + 1];
      sums[q * 3 + 2] += pixels[idx + 2];
      counts[q] += 1;
    }
  }

  const result: string[] = [];
  for (let q = 0; q < 4; q++) {
    const c = counts[q];
    if (c <= 0) {
      result.push("#000000");
      continue;
    }
    const r = Math.round(sums[q * 3] / c)
      .toString(16)
      .padStart(2, "0");
    const g = Math.round(sums[q * 3 + 1] / c)
      .toString(16)
      .padStart(2, "0");
    const b = Math.round(sums[q * 3 + 2] / c)
      .toString(16)
      .padStart(2, "0");
    result.push(`#${r}${g}${b}`);
  }
  return result as AmbientColors;
}

export function parseAmbientPaletteRgb(colors: AmbientColors): Float32Array {
  const out = new Float32Array(12);
  for (let i = 0; i < 4; i++) {
    const hex = colors[i];
    if (!/^#[0-9a-f]{6}$/i.test(hex)) continue;
    out[i * 3] = parseInt(hex.slice(1, 3), 16);
    out[i * 3 + 1] = parseInt(hex.slice(3, 5), 16);
    out[i * 3 + 2] = parseInt(hex.slice(5, 7), 16);
  }
  return out;
}

/** Ignore tiny compression/noise changes instead of chasing them. */
export function applyAmbientNoiseGate(
  target: Float32Array,
  next: Float32Array,
): void {
  const len = Math.min(target.length, next.length);
  for (let i = 0; i < len; i++) {
    if (Math.abs(target[i] - next[i]) > 2) {
      target[i] = next[i];
    }
  }
}

export function stepAmbientRgb(
  current: Float32Array,
  target: Float32Array,
  elapsedMs: number,
  responseMs: number,
): boolean {
  const clampedElapsed = clampNumber(elapsedMs, 0, 64, 16.7);
  const clampedResponse = clampNumber(responseMs, 16, 1000, 220);
  const weight = 1 - Math.exp(-clampedElapsed / clampedResponse);
  let moving = false;
  const len = Math.min(current.length, target.length);
  for (let i = 0; i < len; i++) {
    const diff = target[i] - current[i];
    if (Math.abs(diff) > 0.6) {
      current[i] += diff * weight;
      moving = true;
    } else {
      current[i] = target[i];
    }
  }
  return moving;
}

export function buildMpvAmbientShaderOptions(params: {
  intensity: number;
  spread: number;
  videoAspect: number;
  zoom: number;
}): string {
  const intensity = clampNumber(params.intensity, 0, 1, 0.35).toFixed(4);
  const spread = clampNumber(params.spread, 0.1, 3, 1).toFixed(4);
  const videoAspect = clampNumber(params.videoAspect, 0.1, 10, 16 / 9).toFixed(4);
  const zoom = clampNumber(params.zoom, 0.5, 3, 1).toFixed(4);
  return `ambient/intensity=${intensity},ambient/spread=${spread},ambient/video_aspect=${videoAspect},ambient/zoom=${zoom}`;
}

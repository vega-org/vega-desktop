import React, { memo, useEffect, useRef, useState } from "react";
import {
  applyAmbientNoiseGate,
  blendAmbientHistory,
  extractAmbientColorsFromPixels,
  getAmbientBars,
  getAmbientSampleInterval,
  hasAmbientBars,
  parseAmbientPaletteRgb,
  stepAmbientRgb,
  type AmbientBars,
  type AmbientColors,
} from "../../lib/player/ambient";

interface AmbientBackgroundProps {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  cropped: boolean;
  zoomLevel: number;
  paused: boolean;
  sourceKey: string;
  intensity: number;
  spread: number;
  responseMs: number;
}

const VERTEX_SHADER_SOURCE = `
attribute vec2 a_pos;
void main() {
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_SOURCE = `
precision mediump float;
uniform vec2 u_viewport;
uniform vec4 u_bars;
uniform float u_spread;
uniform float u_strength;
uniform vec3 u_tl;
uniform vec3 u_tr;
uniform vec3 u_bl;
uniform vec3 u_br;

void main() {
  vec2 p = vec2(gl_FragCoord.x, u_viewport.y - gl_FragCoord.y);
  vec2 uv = clamp(p / max(u_viewport, vec2(1.0)), 0.0, 1.0);
  float vertical = max(
    max((u_bars.x - p.y) / max(u_bars.x, 1.0), (p.y - u_viewport.y + u_bars.y) / max(u_bars.y, 1.0)),
    0.0
  );
  float horizontal = max(
    max((u_bars.z - p.x) / max(u_bars.z, 1.0), (p.x - u_viewport.x + u_bars.w) / max(u_bars.w, 1.0)),
    0.0
  );
  float fade = clamp(1.0 - max(vertical, horizontal) / max(u_spread, 0.1), 0.0, 1.0);
  vec3 color = mix(mix(u_tl, u_tr, uv.x), mix(u_bl, u_br, uv.x), uv.y) * u_strength * fade;
  float noise = fract(52.9829189 * fract(dot(floor(p), vec2(0.06711056, 0.00583715)))) - 0.5;
  color = clamp(color + noise / 255.0, 0.0, 1.0);
  gl_FragColor = vec4(color, 1.0);
}
`;

type GlState = {
  gl: WebGLRenderingContext;
  program: WebGLProgram;
  buffer: WebGLBuffer;
  posLoc: number;
  viewportLoc: WebGLUniformLocation | null;
  barsLoc: WebGLUniformLocation | null;
  spreadLoc: WebGLUniformLocation | null;
  strengthLoc: WebGLUniformLocation | null;
  tlLoc: WebGLUniformLocation | null;
  trLoc: WebGLUniformLocation | null;
  blLoc: WebGLUniformLocation | null;
  brLoc: WebGLUniformLocation | null;
};

type Fallback2dState = {
  ctx: CanvasRenderingContext2D;
  fieldCanvas: HTMLCanvasElement;
  fieldCtx: CanvasRenderingContext2D;
  imageData: ImageData;
};

function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function initGlState(canvas: HTMLCanvasElement): GlState | null {
  const gl = canvas.getContext("webgl", {
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: false,
  });
  if (!gl) return null;

  const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SOURCE);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SOURCE);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }

  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }

  const buffer = gl.createBuffer();
  if (!buffer) {
    gl.deleteProgram(program);
    return null;
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW,
  );

  const posLoc = gl.getAttribLocation(program, "a_pos");
  return {
    gl,
    program,
    buffer,
    posLoc,
    viewportLoc: gl.getUniformLocation(program, "u_viewport"),
    barsLoc: gl.getUniformLocation(program, "u_bars"),
    spreadLoc: gl.getUniformLocation(program, "u_spread"),
    strengthLoc: gl.getUniformLocation(program, "u_strength"),
    tlLoc: gl.getUniformLocation(program, "u_tl"),
    trLoc: gl.getUniformLocation(program, "u_tr"),
    blLoc: gl.getUniformLocation(program, "u_bl"),
    brLoc: gl.getUniformLocation(program, "u_br"),
  };
}

function init2dState(canvas: HTMLCanvasElement): Fallback2dState | null {
  const ctx = canvas.getContext("2d");
  const fieldCanvas = document.createElement("canvas");
  fieldCanvas.width = 32;
  fieldCanvas.height = 24;
  const fieldCtx = fieldCanvas.getContext("2d");
  if (!ctx || !fieldCtx) return null;
  return {
    ctx,
    fieldCanvas,
    fieldCtx,
    imageData: fieldCtx.createImageData(32, 24),
  };
}

const ZERO_BARS: AmbientBars = { top: 0, bottom: 0, left: 0, right: 0 };

function AmbientBackgroundInner({
  videoRef,
  cropped,
  zoomLevel,
  paused,
  sourceKey,
  intensity,
  spread,
  responseMs,
}: AmbientBackgroundProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [videoSize, setVideoSize] = useState({ width: 0, height: 0 });
  const [tabVisible, setTabVisible] = useState(() =>
    typeof document === "undefined" ? true : document.visibilityState === "visible",
  );
  const [tainted, setTainted] = useState(false);

  const currentRgbRef = useRef(new Float32Array(12));
  const targetRgbRef = useRef(new Float32Array(12));
  const previousSampleRef = useRef<AmbientColors | null>(null);
  const sampleCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const glStateRef = useRef<GlState | null>(null);
  const fallback2dRef = useRef<Fallback2dState | null>(null);
  const rendererKindRef = useRef<"uninitialized" | "webgl" | "2d">("uninitialized");

  const configRef = useRef({ intensity, spread, responseMs });
  configRef.current = { intensity, spread, responseMs };

  const rafRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number>(0);

  const bars = getAmbientBars(
    viewport.width,
    viewport.height,
    videoSize.width,
    videoSize.height,
    cropped,
    zoomLevel,
  );
  const barsRef = useRef<AmbientBars>(ZERO_BARS);
  barsRef.current = bars;

  const scheduleDrawRef = useRef<() => void>(() => {});

  useEffect(() => {
    setTainted(false);
    previousSampleRef.current = null;
  }, [sourceKey]);

  useEffect(() => {
    const onVisibilityChange = () => {
      setTabVisible(document.visibilityState === "visible");
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const updateSize = () => {
      const rect = canvas.getBoundingClientRect();
      setViewport((prev) =>
        prev.width === rect.width && prev.height === rect.height
          ? prev
          : { width: rect.width, height: rect.height },
      );
    };
    updateSize();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateSize);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const syncVideoSize = () => {
      const w = video.videoWidth || 0;
      const h = video.videoHeight || 0;
      setVideoSize((prev) =>
        prev.width === w && prev.height === h ? prev : { width: w, height: h },
      );
    };
    syncVideoSize();
    video.addEventListener("loadedmetadata", syncVideoSize);
    video.addEventListener("loadeddata", syncVideoSize);
    video.addEventListener("resize", syncVideoSize);
    return () => {
      video.removeEventListener("loadedmetadata", syncVideoSize);
      video.removeEventListener("loadeddata", syncVideoSize);
      video.removeEventListener("resize", syncVideoSize);
    };
  }, [videoRef, sourceKey]);

  useEffect(() => {
    const drawFrame = (now: number) => {
      rafRef.current = null;
      const canvas = canvasRef.current;
      if (!canvas) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = Math.max(0, Math.round(viewport.width));
      const cssH = Math.max(0, Math.round(viewport.height));
      const physW = Math.max(1, Math.round(cssW * dpr));
      const physH = Math.max(1, Math.round(cssH * dpr));

      if (canvas.width !== physW || canvas.height !== physH) {
        canvas.width = physW;
        canvas.height = physH;
      }

      if (rendererKindRef.current === "uninitialized") {
        const glState = initGlState(canvas);
        if (glState) {
          glStateRef.current = glState;
          rendererKindRef.current = "webgl";
        } else {
          const f2d = init2dState(canvas);
          if (f2d) {
            fallback2dRef.current = f2d;
            rendererKindRef.current = "2d";
          }
        }
      }

      const elapsedMs =
        lastFrameTimeRef.current === 0
          ? 16.7
          : Math.min(64, Math.max(0, now - lastFrameTimeRef.current));
      lastFrameTimeRef.current = now;

      const { intensity: strength, spread: spreadVal, responseMs: respMs } =
        configRef.current;
      const moving = stepAmbientRgb(
        currentRgbRef.current,
        targetRgbRef.current,
        elapsedMs,
        respMs,
      );

      const cur = currentRgbRef.current;
      const b = barsRef.current;
      const top = Math.min(physH / 2, Math.max(0, b.top * dpr));
      const bottom = Math.min(physH / 2, Math.max(0, b.bottom * dpr));
      const left = Math.min(physW / 2, Math.max(0, b.left * dpr));
      const right = Math.min(physW / 2, Math.max(0, b.right * dpr));
      const coverage = Math.min(Math.max(spreadVal, 0.1), 1);

      if (rendererKindRef.current === "webgl" && glStateRef.current) {
        const st = glStateRef.current;
        const { gl } = st;
        gl.viewport(0, 0, physW, physH);
        gl.disable(gl.SCISSOR_TEST);
        gl.disable(gl.BLEND);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);

        if (
          strength > 0 &&
          cssW > 0 &&
          cssH > 0 &&
          (top > 0 || bottom > 0 || left > 0 || right > 0)
        ) {
          gl.useProgram(st.program);
          gl.bindBuffer(gl.ARRAY_BUFFER, st.buffer);
          gl.enableVertexAttribArray(st.posLoc);
          gl.vertexAttribPointer(st.posLoc, 2, gl.FLOAT, false, 0, 0);

          gl.uniform2f(st.viewportLoc, physW, physH);
          gl.uniform4f(st.barsLoc, top, bottom, left, right);
          gl.uniform1f(st.spreadLoc, Math.max(0.1, Math.min(3, spreadVal)));
          gl.uniform1f(st.strengthLoc, Math.max(0, Math.min(1, strength)));
          gl.uniform3f(st.tlLoc, cur[0] / 255, cur[1] / 255, cur[2] / 255);
          gl.uniform3f(st.trLoc, cur[3] / 255, cur[4] / 255, cur[5] / 255);
          gl.uniform3f(st.blLoc, cur[6] / 255, cur[7] / 255, cur[8] / 255);
          gl.uniform3f(st.brLoc, cur[9] / 255, cur[10] / 255, cur[11] / 255);

          gl.enable(gl.SCISSOR_TEST);
          const drawBarScissor = (x: number, yTop: number, w: number, h: number) => {
            if (w <= 0 || h <= 0) return;
            const sx = Math.max(0, Math.floor(x));
            const ex = Math.min(physW, Math.ceil(x + w));
            const syTop = Math.max(0, Math.floor(yTop));
            const eyBottom = Math.min(physH, Math.ceil(yTop + h));
            const sw = ex - sx;
            const sh = eyBottom - syTop;
            if (sw <= 0 || sh <= 0) return;
            gl.scissor(sx, physH - eyBottom, sw, sh);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
          };

          if (top > 0) drawBarScissor(0, top * (1 - coverage), physW, top * coverage);
          if (bottom > 0) drawBarScissor(0, physH - bottom, physW, bottom * coverage);
          if (left > 0) drawBarScissor(left * (1 - coverage), 0, left * coverage, physH);
          if (right > 0) drawBarScissor(physW - right, 0, right * coverage, physH);
          gl.disable(gl.SCISSOR_TEST);
        }
      } else if (rendererKindRef.current === "2d" && fallback2dRef.current) {
        const fb = fallback2dRef.current;
        const { ctx, fieldCanvas, fieldCtx, imageData } = fb;
        ctx.clearRect(0, 0, physW, physH);

        if (
          strength > 0 &&
          physW > 0 &&
          physH > 0 &&
          (top > 0 || bottom > 0 || left > 0 || right > 0)
        ) {
          const data = imageData.data;
          const clampedSpread = Math.max(0.1, Math.min(3, spreadVal));
          const clampedStrength = Math.max(0, Math.min(1, strength));
          for (let y = 0; y < 24; y++) {
            const fy = (y + 0.5) / 24;
            const py = fy * physH;
            const vertical =
              py < top && top > 0
                ? (top - py) / top
                : py > physH - bottom && bottom > 0
                  ? (py - physH + bottom) / bottom
                  : 0;
            for (let x = 0; x < 32; x++) {
              const fx = (x + 0.5) / 32;
              const px = fx * physW;
              const horizontal =
                px < left && left > 0
                  ? (left - px) / left
                  : px > physW - right && right > 0
                    ? (px - physW + right) / right
                    : 0;
              const brightness = Math.max(
                0,
                Math.min(1, 1 - Math.max(horizontal, vertical) / clampedSpread),
              );
              const idx = (y * 32 + x) * 4;
              for (let c = 0; c < 3; c++) {
                const upper = cur[c] * (1 - fx) + cur[3 + c] * fx;
                const lower = cur[6 + c] * (1 - fx) + cur[9 + c] * fx;
                data[idx + c] = Math.min(
                  255,
                  Math.max(
                    0,
                    Math.round((upper * (1 - fy) + lower * fy) * clampedStrength * brightness),
                  ),
                );
              }
              data[idx + 3] = 255;
            }
          }
          fieldCtx.putImageData(imageData, 0, 0);
          ctx.imageSmoothingEnabled = true;

          const drawRegion = (dx: number, dy: number, dw: number, dh: number) => {
            if (dw <= 0 || dh <= 0) return;
            ctx.drawImage(
              fieldCanvas,
              (dx / physW) * 32,
              (dy / physH) * 24,
              (dw / physW) * 32,
              (dh / physH) * 24,
              dx,
              dy,
              dw,
              dh,
            );
          };

          if (top > 0) drawRegion(0, top * (1 - coverage), physW, top * coverage);
          if (bottom > 0) drawRegion(0, physH - bottom, physW, bottom * coverage);
          if (left > 0) drawRegion(left * (1 - coverage), 0, left * coverage, physH);
          if (right > 0) drawRegion(physW - right, 0, right * coverage, physH);
        }
      }

      if (moving) {
        rafRef.current = window.requestAnimationFrame(drawFrame);
      } else {
        lastFrameTimeRef.current = 0;
      }
    };

    scheduleDrawRef.current = () => {
      if (rafRef.current === null) {
        rafRef.current = window.requestAnimationFrame(drawFrame);
      }
    };

    scheduleDrawRef.current();

    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastFrameTimeRef.current = 0;
    };
  }, [viewport.width, viewport.height, videoSize.width, videoSize.height, cropped, zoomLevel, intensity, spread, responseMs]);

  useEffect(() => {
    const canSample =
      tabVisible &&
      !paused &&
      intensity > 0 &&
      !tainted &&
      hasAmbientBars(bars);
    if (!canSample) return;

    if (!sampleCanvasRef.current) {
      const c = document.createElement("canvas");
      c.width = 16;
      c.height = 12;
      sampleCanvasRef.current = c;
    }
    const sampleCanvas = sampleCanvasRef.current;
    const sampleCtx = sampleCanvas.getContext("2d", { willReadFrequently: true });
    if (!sampleCtx) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const runSample = () => {
      if (cancelled) return;
      const video = videoRef.current;
      let nextDelay = getAmbientSampleInterval(configRef.current.responseMs);
      if (video && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        const started = performance.now();
        try {
          sampleCtx.drawImage(video, 0, 0, 16, 12);
          const { data } = sampleCtx.getImageData(0, 0, 16, 12);
          const durationMs = performance.now() - started;
          const sampled = extractAmbientColorsFromPixels(data, 16, 12);
          const targetPalette = blendAmbientHistory(previousSampleRef.current, sampled);
          previousSampleRef.current = sampled;
          applyAmbientNoiseGate(targetRgbRef.current, parseAmbientPaletteRgb(targetPalette));
          scheduleDrawRef.current();
          nextDelay = Math.max(nextDelay, Math.min(1500, Math.round(durationMs * 3)));
          if (durationMs > 24) nextDelay = 1500;
        } catch {
          // Cross-origin unproxied web stream or unavailable frame: fail safely.
          setTainted(true);
          return;
        }
      }
      if (!cancelled) {
        timer = setTimeout(runSample, nextDelay);
      }
    };

    timer = setTimeout(runSample, 120);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [tabVisible, paused, intensity, tainted, bars.top, bars.bottom, bars.left, bars.right, videoRef]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const handleContextLost = (event: Event) => {
      event.preventDefault();
      glStateRef.current = null;
      const fallback = init2dState(canvas);
      if (fallback) {
        fallback2dRef.current = fallback;
        rendererKindRef.current = "2d";
      } else {
        rendererKindRef.current = "uninitialized";
      }
      scheduleDrawRef.current();
    };
    const handleContextRestored = () => {
      const glState = initGlState(canvas);
      if (glState) {
        glStateRef.current = glState;
        fallback2dRef.current = null;
        rendererKindRef.current = "webgl";
        scheduleDrawRef.current();
      }
    };
    canvas.addEventListener("webglcontextlost", handleContextLost);
    canvas.addEventListener("webglcontextrestored", handleContextRestored);
    return () => {
      canvas.removeEventListener("webglcontextlost", handleContextLost);
      canvas.removeEventListener("webglcontextrestored", handleContextRestored);
      if (glStateRef.current) {
        const { gl, program, buffer } = glStateRef.current;
        gl.deleteBuffer(buffer);
        gl.deleteProgram(program);
        glStateRef.current = null;
      }
    };
  }, []);

  return <canvas ref={canvasRef} className="player-ambient-canvas" aria-hidden="true" />;
}

export const AmbientBackground = memo(AmbientBackgroundInner);

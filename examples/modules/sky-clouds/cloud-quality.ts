import type { PerspectiveCamera, Renderer } from "../../../engine/src/index.ts";

/**
 * Cloud image-quality measurement for the Sky & Clouds example.
 *
 * Reads the presented canvas right after each submitted frame (same task, so
 * the WebGPU swap-chain texture is still valid) and reports, over cloud pixels:
 *
 * - 闪烁 flicker: per-pixel temporal standard deviation with the camera still
 *   and cloud time frozen. A converged renderer gives ~0; anything above
 *   ~1/255 is visible shimmer.
 * - 抖动 jitter: mean |L(t+1) − 2L(t) + L(t−1)|. Smooth wind drift has a small
 *   second difference; temporal noise or popping makes it large.
 * - 糊 blur: detail energy per spatial band (1 / 2 / 4 px box differences) and
 *   mean gradient. The cloud grid is 1/4 of the internal resolution, so a
 *   blurry image has almost no 1–2 px energy compared with its 4 px band.
 *
 * All luminance values are display-referred sRGB code values in 0–255.
 */

export interface CloudQualityHost {
  renderer: () => Renderer | undefined;
  canvas: HTMLCanvasElement;
  camera: PerspectiveCamera;
  /** Called after every frame that actually submitted a render. */
  afterRender: Set<() => void>;
  setCloudClock: (state: { frozen: boolean; speed: number; playing?: boolean }) => void;
  cloudClock: () => { frozen: boolean; speed: number; playing?: boolean };
  setCameraView: (view: "sky" | "template") => void;
  cameraView: () => "sky" | "template";
  quality: () => { fsr3: boolean; jitter: boolean; renderScale: number };
  setQuality: (state: { fsr3: boolean; jitter: boolean; renderScale: number }) => void;
  /** GPU timestamp capture (shared performance capture). */
  gpu?: (frames: number) => Promise<unknown>;
  /** Orbit the camera by this yaw (radians) every frame; 0 stops. */
  setSpin?: (radiansPerFrame: number) => void;
  /** Advance cloud time by a fixed step per frame (seconds; 0 = wall clock). */
  setFixedCloudStep?: (seconds: number) => void;
}

export interface CloudQualityOptions {
  /** Zoomed field of view for the sky camera; default 25° (≈2.2× zoom). */
  fovDegrees?: number;
  /** Frames rendered before measuring, so cloud history converges. */
  settleFrames?: number;
  /** Frames captured per scenario. */
  frames?: number;
  /** Run the FSR3 / camera-jitter ablations. */
  ablations?: boolean;
  /** Run wind-animation ablations (FSR3 off / camera jitter off) to split
   * cloud temporal artefacts from upscaler artefacts. */
  windAblations?: boolean;
  /** Run motion scenarios: fixed-step wind and slow / medium camera orbit. */
  motion?: boolean;
  /** Only run scenarios whose name is listed (after building the list). */
  only?: string[];
  /** Camera view to measure ("sky" default). fovDegrees 0 keeps the view's own FOV. */
  view?: "sky" | "template";
  /** Capture GPU timestamps for cloud passes. */
  gpu?: boolean;
  /** Return PNG data URLs (frame, flicker heat map, 4× zoom). */
  images?: boolean;
}

interface Capture {
  width: number;
  height: number;
  luma: Float32Array[];
  first: Uint8ClampedArray;
}

export interface CloudScenarioResult {
  name: string;
  label: string;
  frames: number;
  cloudCoverage: number;
  flicker: { mean: number; p95: number; max: number };
  frameDelta: { mean: number; p95: number };
  jitter: { mean: number; p95: number };
  sharpness: {
    gradient: number;
    band1px: number;
    band2px: number;
    band4px: number;
    /** band1px / band4px: near 0 means fine detail is missing (blurry). */
    fineToCoarse: number;
  };
  /** Horizontal banding: mean |row-coherent second difference| (luma/255 units ×255).
   * sky = non-cloud pixels, cloud = cloud-mask pixels. Noise averages out along a
   * row; only full-width stripes survive. */
  stripes: { sky: number; cloud: number };
  fps: number;
  images?: { frame: string; flicker: string; zoom: string };
}

const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));

function cropRect(canvas: HTMLCanvasElement) {
  const width = Math.min(768, canvas.width);
  const height = Math.min(432, canvas.height);
  return {
    x: Math.floor((canvas.width - width) / 2),
    y: Math.floor((canvas.height - height) / 2),
    width,
    height
  };
}

/** Wait for `count` rendered frames, optionally reading the canvas after each. */
function rendered(host: CloudQualityHost, count: number, read: boolean): Promise<Capture & { fps: number }> {
  const rect = cropRect(host.canvas);
  const scratch = document.createElement("canvas");
  scratch.width = rect.width;
  scratch.height = rect.height;
  const context = scratch.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("2D canvas unavailable for cloud capture");
  const luma: Float32Array[] = [];
  let first: Uint8ClampedArray | null = null;
  let seen = 0;
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      host.afterRender.delete(hook);
      reject(new Error(`Cloud capture timed out after ${seen}/${count} frames`));
    }, 120_000);
    const hook = () => {
      seen++;
      if (read) {
        context.drawImage(host.canvas, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
        const pixels = context.getImageData(0, 0, rect.width, rect.height).data;
        if (!first) first = new Uint8ClampedArray(pixels);
        const values = new Float32Array(rect.width * rect.height);
        for (let i = 0, p = 0; i < values.length; i++, p += 4) {
          values[i] = 0.2126 * pixels[p]! + 0.7152 * pixels[p + 1]! + 0.0722 * pixels[p + 2]!;
        }
        luma.push(values);
      }
      if (seen >= count) {
        clearTimeout(timeout);
        host.afterRender.delete(hook);
        const seconds = (performance.now() - started) / 1000;
        resolve({
          width: rect.width,
          height: rect.height,
          luma,
          first: first ?? new Uint8ClampedArray(rect.width * rect.height * 4),
          fps: count / Math.max(seconds, 1e-6)
        });
      }
    };
    host.afterRender.add(hook);
  });
}

function boxBlur(source: Float32Array, width: number, height: number, radius: number): Float32Array {
  const horizontal = new Float32Array(source.length);
  const output = new Float32Array(source.length);
  const size = radius * 2 + 1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sum = 0;
    for (let k = -radius; k <= radius; k++) sum += source[row + Math.min(width - 1, Math.max(0, k))]!;
    for (let x = 0; x < width; x++) {
      horizontal[row + x] = sum / size;
      sum += source[row + Math.min(width - 1, x + radius + 1)]! - source[row + Math.max(0, x - radius)]!;
    }
  }
  for (let x = 0; x < width; x++) {
    let sum = 0;
    for (let k = -radius; k <= radius; k++) sum += horizontal[Math.min(height - 1, Math.max(0, k)) * width + x]!;
    for (let y = 0; y < height; y++) {
      output[y * width + x] = sum / size;
      sum +=
        horizontal[Math.min(height - 1, y + radius + 1) * width + x]! -
        horizontal[Math.max(0, y - radius) * width + x]!;
    }
  }
  return output;
}

function percentile(values: number[], q: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
}

const round = (value: number, digits = 3) => Number(value.toFixed(digits));

/** Cloud pixels: bright and close to neutral (blue sky is strongly chromatic). */
function cloudMask(rgb: Uint8ClampedArray, pixels: number): Uint8Array {
  const mask = new Uint8Array(pixels);
  for (let i = 0, p = 0; i < pixels; i++, p += 4) {
    const r = rgb[p]!,
      g = rgb[p + 1]!,
      b = rgb[p + 2]!;
    const high = Math.max(r, g, b),
      low = Math.min(r, g, b);
    mask[i] = high > 100 && low / Math.max(high, 1) > 0.8 ? 1 : 0;
  }
  return mask;
}

function dilate(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  if (!width || !height) return mask;
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      let hit = 0;
      for (let dy = -radius; dy <= radius && !hit; dy++)
        for (let dx = -radius; dx <= radius && !hit; dx++) {
          const yy = y + dy,
            xx = x + dx;
          if (yy >= 0 && yy < height && xx >= 0 && xx < width && mask[yy * width + xx]) hit = 1;
        }
      out[y * width + x] = hit;
    }
  return out;
}

function analyse(name: string, label: string, capture: Capture & { fps: number }, images: boolean): CloudScenarioResult {
  const { width, height, luma } = capture;
  const pixels = width * height;
  const count = luma.length;
  // Grow the mask by 2 px so the soft cloud edges (where blur and flicker live) count.
  const mask = dilate(cloudMask(capture.first, pixels), width, height, 2);
  const indices: number[] = [];
  for (let i = 0; i < pixels; i++) if (mask[i]) indices.push(i);
  const mean = new Float32Array(pixels);
  for (const frame of luma) for (let i = 0; i < pixels; i++) mean[i]! += frame[i]! / count;
  const deviation = new Float32Array(pixels);
  for (const frame of luma)
    for (let i = 0; i < pixels; i++) {
      const d = frame[i]! - mean[i]!;
      deviation[i]! += (d * d) / count;
    }
  for (let i = 0; i < pixels; i++) deviation[i] = Math.sqrt(deviation[i]!);
  const flickers = indices.map((i) => deviation[i]!);
  const deltas: number[] = [];
  const accelerations: number[] = [];
  for (const i of indices) {
    let delta = 0,
      accel = 0;
    for (let t = 1; t < count; t++) delta += Math.abs(luma[t]![i]! - luma[t - 1]![i]!);
    for (let t = 1; t + 1 < count; t++) accel += Math.abs(luma[t + 1]![i]! - 2 * luma[t]![i]! + luma[t - 1]![i]!);
    deltas.push(delta / Math.max(1, count - 1));
    accelerations.push(accel / Math.max(1, count - 2));
  }
  const frame = luma[0]!;
  const b1 = boxBlur(frame, width, height, 1);
  const b2 = boxBlur(frame, width, height, 2);
  const b4 = boxBlur(frame, width, height, 4);
  let e1 = 0,
    e2 = 0,
    e4 = 0,
    gradient = 0;
  for (const i of indices) {
    e1 += (frame[i]! - b1[i]!) ** 2;
    e2 += (b1[i]! - b2[i]!) ** 2;
    e4 += (b2[i]! - b4[i]!) ** 2;
    const x = i % width,
      y = (i / width) | 0;
    const gx = frame[y * width + Math.min(width - 1, x + 1)]! - frame[y * width + Math.max(0, x - 1)]!;
    const gy = frame[Math.min(height - 1, y + 1) * width + x]! - frame[Math.max(0, y - 1) * width + x]!;
    gradient += 0.5 * Math.hypot(gx, gy);
  }
  const n = Math.max(1, indices.length);
  // Row banding: per row, average the vertical second difference over the
  // masked pixels; random noise cancels, horizontal stripes do not.
  const stripeOf = (cloud: boolean) => {
    let total = 0,
      rows = 0;
    for (let y = 1; y + 1 < height; y++) {
      let sum = 0,
        k = 0;
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (Boolean(mask[i]) !== cloud) continue;
        sum += frame[i]! - 0.5 * (frame[i - width]! + frame[i + width]!);
        k++;
      }
      if (k >= width / 8) {
        total += Math.abs(sum / k);
        rows++;
      }
    }
    return rows ? total / rows : 0;
  };
  const band1 = Math.sqrt(e1 / n),
    band2 = Math.sqrt(e2 / n),
    band4 = Math.sqrt(e4 / n);
  const result: CloudScenarioResult = {
    name,
    label,
    frames: count,
    cloudCoverage: round(indices.length / pixels),
    flicker: {
      mean: round(flickers.reduce((a, b) => a + b, 0) / n),
      p95: round(percentile(flickers, 0.95)),
      max: round(flickers.reduce((a, b) => Math.max(a, b), 0))
    },
    frameDelta: {
      mean: round(deltas.reduce((a, b) => a + b, 0) / n),
      p95: round(percentile(deltas, 0.95))
    },
    jitter: {
      mean: round(accelerations.reduce((a, b) => a + b, 0) / n),
      p95: round(percentile(accelerations, 0.95))
    },
    sharpness: {
      gradient: round(gradient / n),
      band1px: round(band1),
      band2px: round(band2),
      band4px: round(band4),
      fineToCoarse: round(band1 / Math.max(band4, 1e-6))
    },
    stripes: { sky: round(stripeOf(false)), cloud: round(stripeOf(true)) },
    fps: round(capture.fps, 1)
  };
  if (images) result.images = renderImages(capture, deviation, mask);
  return result;
}

function renderImages(capture: Capture, deviation: Float32Array, mask: ArrayLike<number | boolean>) {
  const { width, height } = capture;
  const toUrl = (data: Uint8ClampedArray<ArrayBuffer>, w: number, h: number) => {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    canvas.getContext("2d")!.putImageData(new ImageData(data, w, h), 0, 0);
    return canvas.toDataURL("image/png");
  };
  const frame = new Uint8ClampedArray(capture.first);
  // Flicker heat map: black = stable, yellow/white = ≥ 4/255 temporal deviation.
  const heat = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const v = Math.min(1, deviation[i]! / 4);
    heat[i * 4] = 255 * Math.min(1, v * 2);
    heat[i * 4 + 1] = 255 * Math.max(0, v * 2 - 1);
    heat[i * 4 + 2] = 255 * Math.max(0, v * 3 - 2);
    heat[i * 4 + 3] = 255;
  }
  // 4× nearest-neighbour zoom centred on the cloud mask (the crop centre is
  // often empty sky), to inspect stair steps and banding on cloud edges.
  const zw = Math.floor(width / 4),
    zh = Math.floor(height / 4);
  let cx = 0,
    cy = 0,
    cn = 0;
  for (let i = 0; i < width * height; i++)
    if (mask[i]) {
      cx += i % width;
      cy += (i / width) | 0;
      cn++;
    }
  const centreX = cn ? cx / cn : width / 2,
    centreY = cn ? cy / cn : height / 2;
  const zx = Math.max(0, Math.min(width - zw, Math.round(centreX - zw / 2))),
    zy = Math.max(0, Math.min(height - zh, Math.round(centreY - zh / 2)));
  const zoom = new Uint8ClampedArray(zw * 4 * zh * 4 * 4);
  for (let y = 0; y < zh * 4; y++)
    for (let x = 0; x < zw * 4; x++) {
      const s = ((zy + (y >> 2)) * width + zx + (x >> 2)) * 4;
      const d = (y * zw * 4 + x) * 4;
      zoom[d] = frame[s]!;
      zoom[d + 1] = frame[s + 1]!;
      zoom[d + 2] = frame[s + 2]!;
      zoom[d + 3] = 255;
    }
  return {
    frame: toUrl(frame, width, height),
    flicker: toUrl(heat, width, height),
    zoom: toUrl(zoom, zw * 4, zh * 4)
  };
}

interface Scenario {
  name: string;
  label: string;
  clock: { frozen: boolean; speed: number };
  quality?: Partial<{ fsr3: boolean; jitter: boolean; renderScale: number }>;
  /** Camera orbit yaw per frame (radians). */
  spin?: number;
  /** Fixed cloud time step per frame (seconds). */
  fixedStep?: number;
}

export async function measureCloudQuality(host: CloudQualityHost, options: CloudQualityOptions = {}) {
  const renderer = host.renderer();
  if (!renderer) throw new Error("Renderer is not ready");
  const settle = options.settleFrames ?? 90;
  const frames = options.frames ?? 48;
  const restore = {
    view: host.cameraView(),
    fov: host.camera.fovDegrees,
    clock: host.cloudClock(),
    quality: host.quality()
  };
  const scenarios: Scenario[] = [
    { name: "static", label: "静止（相机不动，云时间冻结）", clock: { frozen: true, speed: 0 } },
    { name: "wind", label: "风动画 ×1", clock: { frozen: false, speed: 1 } },
    { name: "wind4", label: "风动画 ×4", clock: { frozen: false, speed: 4 } }
  ];
  if (options.ablations ?? true) {
    scenarios.push(
      {
        name: "static-no-jitter",
        label: "静止 · 关闭相机抖动",
        clock: { frozen: true, speed: 0 },
        quality: { jitter: false }
      },
      {
        name: "static-no-fsr3",
        label: "静止 · 关闭 FSR3（原生分辨率）",
        clock: { frozen: true, speed: 0 },
        quality: { fsr3: false, jitter: false, renderScale: 1 }
      }
    );
  }
  if (options.motion) {
    const deg = Math.PI / 180;
    const native = { fsr3: false, jitter: false, renderScale: 1 };
    scenarios.push(
      { name: "wind-fixed", label: "风动画 ×1 · 固定步长", clock: { frozen: false, speed: 1 }, fixedStep: 1 / 60 },
      { name: "wind-fixed-native", label: "风动画 ×1 · 固定步长 · 关 FSR3", clock: { frozen: false, speed: 1 }, fixedStep: 1 / 60, quality: native },
      { name: "spin-slow", label: "相机慢转 0.02°/帧", clock: { frozen: true, speed: 0 }, spin: 0.02 * deg },
      { name: "spin-slow-native", label: "相机慢转 · 关 FSR3", clock: { frozen: true, speed: 0 }, spin: 0.02 * deg, quality: native },
      { name: "spin-med", label: "相机转动 0.1°/帧", clock: { frozen: true, speed: 0 }, spin: 0.1 * deg },
      { name: "spin-med-native", label: "相机转动 · 关 FSR3", clock: { frozen: true, speed: 0 }, spin: 0.1 * deg, quality: native }
    );
  }
  if (options.windAblations) {
    scenarios.push(
      {
        name: "wind-no-jitter",
        label: "风动画 ×1 · 关闭相机抖动",
        clock: { frozen: false, speed: 1 },
        quality: { jitter: false }
      },
      {
        name: "wind-no-fsr3",
        label: "风动画 ×1 · 关闭 FSR3（原生分辨率）",
        clock: { frozen: false, speed: 1 },
        quality: { fsr3: false, jitter: false, renderScale: 1 }
      },
      {
        name: "static-no-fsr3b",
        label: "静止 · 关闭 FSR3（原生分辨率）",
        clock: { frozen: true, speed: 0 },
        quality: { fsr3: false, jitter: false, renderScale: 1 }
      }
    );
  }
  if (options.only?.length) {
    const keep = new Set(options.only);
    for (let i = scenarios.length - 1; i >= 0; i--) if (!keep.has(scenarios[i]!.name)) scenarios.splice(i, 1);
  }
  const results: CloudScenarioResult[] = [];
  let gpu: unknown = null;
  try {
    for (const scenario of scenarios) {
      host.setQuality({ ...restore.quality, ...scenario.quality });
      host.setCloudClock(scenario.clock);
      host.setFixedCloudStep?.(scenario.fixedStep ?? 0);
      host.setSpin?.(0);
      host.setCameraView(options.view ?? "sky");
      host.camera.fovDegrees = options.fovDegrees === 0 ? restore.fov : (options.fovDegrees ?? 25);
      host.camera.update();
      renderer.invalidateTemporalHistory();
      await rendered(host, settle, false);
      // Motion starts after convergence so the measured frames see steady motion.
      host.setSpin?.(scenario.spin ?? 0);
      if (scenario.spin) await rendered(host, 20, false);
      results.push(analyse(scenario.name, scenario.label, await rendered(host, frames, true), options.images ?? false));
      host.setSpin?.(0);
      if (scenario.name === "static" && (options.gpu ?? true) && host.gpu) {
        gpu = summariseGpu(await host.gpu(60));
      }
    }
  } finally {
    host.setSpin?.(0);
    host.setFixedCloudStep?.(0);
    host.setQuality(restore.quality);
    host.setCloudClock(restore.clock);
    host.camera.fovDegrees = restore.fov;
    host.camera.update();
    host.setCameraView(restore.view);
    renderer.invalidateTemporalHistory();
    await nextFrame();
  }
  const output = renderer.resolutionEvidence();
  return {
    measuredAt: new Date().toISOString(),
    output,
    crop: cropRect(host.canvas),
    fovDegrees: options.fovDegrees ?? 25,
    settleFrames: settle,
    framesPerScenario: frames,
    scenarios: results,
    gpu
  };
}

function summariseGpu(result: unknown) {
  const value = result as {
    total?: { allCommand?: { mean: number | null; p95: number | null } };
    host?: { fps?: number };
    rows?: { owner: string; mean: number | null; p95: number | null; frequency: number }[];
  } | null;
  if (!value) return null;
  return {
    commandMs: value.total?.allCommand ?? null,
    hostFps: value.host?.fps ?? null,
    passes: (value.rows ?? [])
      .filter((row) => /cloud|environment|resolve|weather|fog|sky/i.test(row.owner))
      .map((row) => ({
        pass: row.owner,
        meanMs: row.mean === null ? null : round(row.mean),
        p95Ms: row.p95 === null ? null : round(row.p95),
        frequency: round(row.frequency, 2)
      })),
    topPasses: (value.rows ?? []).slice(0, 8).map((row) => ({
      pass: row.owner,
      meanMs: row.mean === null ? null : round(row.mean)
    }))
  };
}

/** One-line Chinese summary for the panel / console. */
export function summariseCloudQuality(report: Awaited<ReturnType<typeof measureCloudQuality>>): string {
  return report.scenarios
    .map(
      (s) =>
        `${s.label}: 闪烁 ${s.flicker.mean}/255 (p95 ${s.flicker.p95}) · 抖动 ${s.jitter.mean} · 细节比 ${s.sharpness.fineToCoarse} · ${s.fps} FPS`
    )
    .join("\n");
}

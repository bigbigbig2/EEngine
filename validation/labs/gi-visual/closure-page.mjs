// Page half of the GI closure session (closure.mjs): GPU pass timing through the
// renderer's own devtools capture while frames are stepped by window.giVisual, and
// reprojected D flicker (engine/tests/oracle/reference/gi-reprojection.mjs).
import { prepareRendererProfile } from "../../../engine/src/devtools/RendererInstrumentation.ts";
import { gpuFrameIntervals } from "../../../engine/src/devtools/FrameQueries.ts";
import { flickerDetail, reprojectedFlicker, viewOf } from "../../../engine/tests/oracle/reference/gi-reprojection.mjs";

function decodeHalf(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  return e === 0 ? s * 2 ** -14 * (m / 1024) : e === 31 ? (m ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + m / 1024);
}

async function readD(device, texture) {
  const bytesPerRow = Math.ceil((texture.width * 8) / 256) * 256;
  const buffer = device.createBuffer({ size: bytesPerRow * texture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [texture.width, texture.height]);
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const halves = new Uint16Array(buffer.getMappedRange().slice(0));
  buffer.unmap();
  buffer.destroy();
  const rowHalves = bytesPerRow / 2, n = texture.width * texture.height;
  const color = new Float32Array(n * 3), depth = new Float32Array(n);
  for (let y = 0; y < texture.height; y++) {
    for (let x = 0; x < texture.width; x++) {
      const at = y * rowHalves + x * 4, k = y * texture.width + x;
      depth[k] = decodeHalf(halves[at + 3]);
      for (let c = 0; c < 3; c++) color[k * 3 + c] = decodeHalf(halves[at + c]);
    }
  }
  return { width: texture.width, height: texture.height, color, depth };
}

function distribution(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return { n: sorted.length, p50: sorted[Math.ceil(sorted.length * 0.5) - 1] ?? null,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null, max: sorted.at(-1) ?? null };
}

/** Summed duration of one scope in a captured frame (same rule as architecture-reconstruction/analyze.mjs). */
function scopeTime(frame, id) {
  const command = frame.timings.find((timing) => timing.scopeId === 227 && timing.status === "available");
  const timings = frame.timings.filter((timing) => timing.scopeId === id);
  if (!command || !timings.length || !timings.every((timing) =>
    timing.status === "available" && timing.clockDomain === command.clockDomain)) {
    return null;
  }
  return timings.reduce((sum, timing) => sum + timing.durationMs, 0);
}

export function installClosure() {
  const host = window.rendererDevTools;
  const renderer = host.inspectRenderer();
  const gv = window.giVisual;
  if (!gv) throw new Error("install gi-visual/page.mjs first");
  const screen = () => [...renderer.worldStates.values()].filter((state) => state?.gi)
    .flatMap((state) => [...state.gi.views.values()].map((view) => view.screen)).find(Boolean) ?? null;
  // Camera of the last submitted frame (the example passes it to renderer.render).
  let camera = null;
  const render = renderer.render;
  renderer.render = function (...args) {
    camera = args[1] ?? camera;
    return render.apply(this, args);
  };
  let previous = null, previousView = null;
  const api = {
    reprojectReset() {
      previous = null;
      previousView = null;
    },
    /** Reprojected D flicker of the frame just stepped against the previous call, and
     * its source split (flickerDetail counts of this frame). */
    async reprojectFrame() {
      const current = screen();
      if (!current || !camera) return null;
      const d = await readD(renderer.device, current.diffuse);
      const view = viewOf(camera.viewProjectionMatrix, [camera.position.x, camera.position.y, camera.position.z],
        [camera.forward.x, camera.forward.y, camera.forward.z]);
      const detail = flickerDetail();
      const value = reprojectedFlicker(previous, previousView, d, view, current.width, current.height, 3, detail);
      previous = d;
      previousView = view;
      return { value, detail };
    },
    /** GPU timestamps of `frames` stepped frames: command span, production union and per-scope p50/p95. */
    async timing(frames = 128, timeoutMs = 240000) {
      const runtime = renderer.devtools;
      if (frames > runtime.capacities.captureFrameSlots) throw new Error("timing window exceeds capture capacity");
      runtime.startCapture({ profileId: prepareRendererProfile(runtime, {
        mode: "capture", commandSpan: true, timestampEveryAttempts: 1, producerGroups: ["work"], vsmHeaders: false }),
        warmupSuccessfulFrames: 0, limits: { maxFrames: frames, maxBytes: 512 * 1024 * 1024,
          maxSpansPerFrame: runtime.capacities.spansPerFrame, maxMetricSamplesPerFrame: 128,
          maxJobs: runtime.capacities.maxJobs, maxTopologyVersions: runtime.capacities.maxTopologies,
          prepareTimeoutMs: timeoutMs, warmupTimeoutMs: timeoutMs, maxRecordDurationMs: timeoutMs, drainTimeoutMs: 10000 } });
      runtime.capturePrepared();
      const started = performance.now();
      try {
        while (!["finalized", "partial"].includes(runtime.captureState)) {
          if (performance.now() - started > timeoutMs) throw new Error(`timing window timeout (${runtime.captureState})`);
          await gv.step(1);
        }
        const complete = runtime.captureState === "finalized";
        const document = runtime.captureDocument();
        const intervals = document.frames.map((frame) => gpuFrameIntervals(runtime.catalog, frame));
        const ids = [...new Set(document.frames.flatMap((frame) =>
          frame.timings.filter((timing) => timing.status === "available").map((timing) => timing.scopeId)))];
        const scopes = Object.fromEntries(ids.map((id) => {
          const d = distribution(document.frames.map((frame) => scopeTime(frame, id)));
          return [id, { p50: d.p50, p95: d.p95 }];
        }));
        runtime.releaseCapture();
        return { complete, frames: document.frames.length,
          commandMs: distribution(intervals.map((interval) => interval.commandMs)),
          unionMs: distribution(intervals.map((interval) => interval.productionUnionMs)), scopes };
      } finally {
        if (!["finalized", "partial", null, undefined].includes(runtime.captureState)) runtime.stopCapture("closure-timing-failed");
        runtime.setMode("off");
      }
    }
  };
  window.giClosure = api;
  return { policy: screen()?.policy ?? null };
}

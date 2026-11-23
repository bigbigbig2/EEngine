import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { boxMesh, matte, constantEnvironment, worldEvidence, readD } from "./reference/gi-scene-reference.mjs";
import { reprojectedFlicker, viewOf } from "./reference/gi-reprojection.mjs";
import { COLONNADE_BOXES, ROOM_POSE, ROOM_SUN, ROOM_SKY } from "./fixtures/gi-screen-room.mjs";

/*
 * GI screen-probe motion stability (module check, no real scene; docs/VALIDATION.md).
 *
 * The synthetic room of gi-screen-equivalence plus a colonnade and floor clutter (many
 * depth / normal edges, like the Sponza arcade), one static window and two camera
 * paths with the angular / linear speed of the Sponza closure paths (pan: yaw
 * amplitude 0.45 rad over 150 frames; dolly: 1.5 m towards the wall over 150
 * frames). Per frame:
 *   historyReset  fraction of the probes traced this frame whose accumulated trace
 *                 count is 1 (no compatible previous probe was found)
 *   flicker       fraction of D texels whose luminance changes by more than 20 %
 *                 against the previous frame at the same depth (the closure metric;
 *                 under motion it also counts the scene's own spatial variation,
 *                 because the same texel shows another surface point)
 *   reprojected   the same test against the previous frame's D at the reprojected
 *                 position of the same surface point (what a viewer sees as flicker)
 * The static window also reports the per-texel temporal CV of D luminance and the
 * mean D luminance (an energy check when the sampling changes).
 * The values are relative: they compare two versions of the screen code on the
 * same scene; absolute effect is judged in the Sponza closure. historyReset counts
 * probes left at one trace, so with the W7 probe prior it is the share of probes
 * with neither a history nor a prior.
 */

const WIDTH = 1920;
const HEIGHT = 1080;
const FRAMES = 150;
const PROBE_FLOATS = 44; // GiProbe: sh[9] vec4, position vec4, normal vec4

const percentile = (values, p) => {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  return v.length ? v[Math.min(v.length - 1, Math.floor(p * v.length))] : null;
};
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;


async function readFloats(device, buffer, size) {
  const staging = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const encoder = device.createCommandEncoder();
  encoder.copyBufferToBuffer(buffer, 0, staging, 0, size);
  device.queue.submit([encoder.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const words = new Float32Array(staging.getMappedRange().slice(0));
  staging.unmap();
  staging.destroy();
  return words;
}

export async function runGiScreenMotionGpu() {
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    imageTextureKernels: await evaluationImageKernels(),
    globalIllumination: { enabled: true, profile: "performance" }
  });
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("webgpu");
  const geometry = new BoxGeometry();
  const camera = new PerspectiveCamera();
  const errors = [];
  const scene = new Scene();
  try {
    await renderer.initialize({ context });
    renderer.resize(WIDTH, HEIGHT);
    renderer.devtools.setMode("off");
    const device = renderer.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    scene.lights.environment = constantEnvironment(ROOM_SKY);
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(true);
    scene.physical_environment.setSun(ROOM_SUN.direction, ROOM_SUN.irradiance);
    for (const box of COLONNADE_BOXES) scene.add(boxMesh(geometry, matte(box.albedo), box.min, box.max));
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 60;
    camera.near = 0.03;
    camera.far = 200;
    const place = (position, target) => {
      camera.position.set(...position);
      camera.lookAt({ x: target[0], y: target[1], z: target[2] });
      camera.update();
    };
    place(...ROOM_POSE);
    const frame = async () => {
      const before = renderer.frame_count;
      for (let i = 0; i < 4000 && renderer.frame_count === before; i++) {
        if (renderer.deviceLost || errors.length) throw new Error(`frame failed: ${errors.join("\n")}`);
        renderer.render(scene, camera, 1 / 60);
        if (renderer.frame_count === before) await new Promise((resolve) => setTimeout(resolve, 2));
      }
      if (renderer.frame_count === before) throw new Error("frame was never submitted");
      await device.queue.onSubmittedWorkDone();
    };
    const started = performance.now();
    for (;;) {
      await frame();
      const gi = renderer.globalIlluminationEvidence(scene);
      if (gi?.worldReady && gi.screens > 0 && (await worldEvidence(renderer, scene))?.lookup.unknown === 0) break;
      if (performance.now() - started > 120000) throw new Error(`GI never became live and known ${JSON.stringify(gi)}`);
    }
    for (let i = 0; i < 128; i++) await frame();
    const screen = [...renderer.worldStates.get(scene).gi.views.values()][0].screen;
    const probeCount = screen.capacity.probeColumns * screen.capacity.probeRows;

    /** Probes traced on the last frame: the highest trace serial in the raw grid. */
    const traced = async () => {
      // W8: two raw grids written in turn; the latest is screen.rawGridRegion.
      const f = await readFloats(device, screen.diagnosticResources.probes, 2 * probeCount * PROBE_FLOATS * 4);
      const base = screen.rawGridRegion * probeCount * PROBE_FLOATS;
      let latest = -1;
      for (let k = 0; k < probeCount; k++) if (f[base + k * PROBE_FLOATS + 39] > 0) latest = Math.max(latest, f[base + k * PROBE_FLOATS + 43]);
      let count = 0, reset = 0;
      for (let k = 0; k < probeCount; k++) {
        const o = base + k * PROBE_FLOATS;
        if (!(f[o + 39] > 0) || f[o + 43] !== latest) continue;
        count++;
        if (f[o + 3] <= 1) reset++;
      }
      return { count, reset };
    };
    let previous = null;
    let previousView = null;
    const reprojectedOf = (d, view) => reprojectedFlicker(previous, previousView, d, view, WIDTH, HEIGHT);
    const flickerOf = (d) => {
      let compared = 0, flicker = 0;
      if (previous && previous.width === d.width) {
        let mean = 0, n = 0;
        for (let k = 0; k < d.depth.length; k++) if (d.depth[k] > 0) { mean += lum(d.color[k * 3], d.color[k * 3 + 1], d.color[k * 3 + 2]); n++; }
        mean /= Math.max(1, n);
        for (let k = 0; k < d.depth.length; k++) {
          const a = d.depth[k], b = previous.depth[k];
          if (!(a > 0 && b > 0) || Math.abs(a - b) > 0.02 * a + 0.02) continue;
          const la = lum(d.color[k * 3], d.color[k * 3 + 1], d.color[k * 3 + 2]);
          const lb = lum(previous.color[k * 3], previous.color[k * 3 + 1], previous.color[k * 3 + 2]);
          compared++;
          if (Math.abs(la - lb) / Math.max(la, lb, 0.02 * mean, 1e-6) > 0.2) flicker++;
        }
      }
      return compared ? flicker / compared : null;
    };
    const window = async (name, poseAt) => {
      previous = null;
      previousView = null;
      const resets = [], flickers = [], reprojected = [];
      // Static window only: per-texel temporal statistics of D luminance.
      const still = name === "static" ? { sum: null, sq: null, n: null } : null;
      let tracedTotal = 0, resetTotal = 0;
      for (let i = 0; i < FRAMES; i++) {
        place(...poseAt(i / (FRAMES - 1)));
        await frame();
        const t = await traced();
        tracedTotal += t.count;
        resetTotal += t.reset;
        resets.push(t.reset / Math.max(1, t.count));
        const d = await readD(device, screen.diffuse);
        const [position, target] = poseAt(i / (FRAMES - 1));
        const view = viewOf(camera.viewProjectionMatrix, position, target.map((v, a) => v - position[a]));
        if (still) {
          still.sum ??= new Float64Array(d.depth.length);
          still.sq ??= new Float64Array(d.depth.length);
          still.n ??= new Uint16Array(d.depth.length);
          for (let k = 0; k < d.depth.length; k++) {
            if (!(d.depth[k] > 0)) continue;
            const l = lum(d.color[k * 3], d.color[k * 3 + 1], d.color[k * 3 + 2]);
            still.sum[k] += l;
            still.sq[k] += l * l;
            still.n[k]++;
          }
        }
        const f = flickerOf(d);
        if (f !== null) flickers.push(f);
        const r = reprojectedOf(d, view);
        if (r !== null) reprojected.push(r);
        previous = d;
        previousView = view;
      }
      let temporalCv = null, meanLuminance = null;
      if (still) {
        let cvSum = 0, pixels = 0, lumSum = 0;
        for (let k = 0; k < still.n.length; k++) {
          if (still.n[k] !== FRAMES) continue;
          const mean = still.sum[k] / FRAMES;
          if (!(mean > 1e-6)) continue;
          cvSum += Math.sqrt(Math.max(0, still.sq[k] / FRAMES - mean * mean)) / mean;
          lumSum += mean;
          pixels++;
        }
        temporalCv = cvSum / Math.max(1, pixels);
        meanLuminance = lumSum / Math.max(1, pixels);
      }
      return { name, ...(still ? { temporalCv, meanLuminance } : {}), historyReset: resetTotal / Math.max(1, tracedTotal), historyResetP95: percentile(resets, 0.95),
        flickerMean: flickers.reduce((a, b) => a + b, 0) / Math.max(1, flickers.length), flickerP95: percentile(flickers, 0.95),
        reprojectedMean: reprojected.reduce((a, b) => a + b, 0) / Math.max(1, reprojected.length), reprojectedP95: percentile(reprojected, 0.95) };
    };
    const [p0, q0] = ROOM_POSE;
    const forward = q0.map((v, a) => v - p0[a]);
    const towards = (() => { const l = Math.hypot(forward[0], forward[2]); return [forward[0] / l, 0, forward[2] / l]; })();
    const results = [];
    results.push(await window("static", () => ROOM_POSE));
    results.push(await window("pan", (t) => {
      const angle = 0.45 * Math.sin(2 * Math.PI * t);
      const c = Math.cos(angle), s = Math.sin(angle);
      return [p0, [p0[0] + forward[0] * c - forward[2] * s, p0[1] + forward[1], p0[2] + forward[0] * s + forward[2] * c]];
    }));
    place(...ROOM_POSE);
    for (let i = 0; i < 64; i++) await frame();
    results.push(await window("dolly", (t) => {
      const position = p0.map((v, a) => v + towards[a] * 1.5 * t);
      return [position, position.map((v, a) => v + forward[a])];
    }));
    if (errors.length) throw new Error(`GPU errors: ${errors.join("; ")}`);
    return { frames: FRAMES, windows: results.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "number" ? Number(v.toFixed(4)) : v]))) };
  } finally {
    try {
      await renderer.releaseScene(scene);
    } catch (error) {
      console.warn("GI screen motion teardown", String(error?.stack ?? error));
    }
    renderer.destroy();
  }
}

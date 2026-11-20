import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { boxMesh, matte, constantEnvironment, worldEvidence, readD } from "./reference/gi-scene-reference.mjs";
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
 * The values are relative: they compare two versions of the screen code on the
 * same scene; absolute effect is judged in the Sponza closure.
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

function invert(m) {
  const inv = new Float64Array(16);
  inv[0] = m[5] * m[10] * m[15] - m[5] * m[11] * m[14] - m[9] * m[6] * m[15] + m[9] * m[7] * m[14] + m[13] * m[6] * m[11] - m[13] * m[7] * m[10];
  inv[4] = -m[4] * m[10] * m[15] + m[4] * m[11] * m[14] + m[8] * m[6] * m[15] - m[8] * m[7] * m[14] - m[12] * m[6] * m[11] + m[12] * m[7] * m[10];
  inv[8] = m[4] * m[9] * m[15] - m[4] * m[11] * m[13] - m[8] * m[5] * m[15] + m[8] * m[7] * m[13] + m[12] * m[5] * m[11] - m[12] * m[7] * m[9];
  inv[12] = -m[4] * m[9] * m[14] + m[4] * m[10] * m[13] + m[8] * m[5] * m[14] - m[8] * m[6] * m[13] - m[12] * m[5] * m[10] + m[12] * m[6] * m[9];
  inv[1] = -m[1] * m[10] * m[15] + m[1] * m[11] * m[14] + m[9] * m[2] * m[15] - m[9] * m[3] * m[14] - m[13] * m[2] * m[11] + m[13] * m[3] * m[10];
  inv[5] = m[0] * m[10] * m[15] - m[0] * m[11] * m[14] - m[8] * m[2] * m[15] + m[8] * m[3] * m[14] + m[12] * m[2] * m[11] - m[12] * m[3] * m[10];
  inv[9] = -m[0] * m[9] * m[15] + m[0] * m[11] * m[13] + m[8] * m[1] * m[15] - m[8] * m[3] * m[13] - m[12] * m[1] * m[11] + m[12] * m[3] * m[9];
  inv[13] = m[0] * m[9] * m[14] - m[0] * m[10] * m[13] - m[8] * m[1] * m[14] + m[8] * m[2] * m[13] + m[12] * m[1] * m[10] - m[12] * m[2] * m[9];
  inv[2] = m[1] * m[6] * m[15] - m[1] * m[7] * m[14] - m[5] * m[2] * m[15] + m[5] * m[3] * m[14] + m[13] * m[2] * m[7] - m[13] * m[3] * m[6];
  inv[6] = -m[0] * m[6] * m[15] + m[0] * m[7] * m[14] + m[4] * m[2] * m[15] - m[4] * m[3] * m[14] - m[12] * m[2] * m[7] + m[12] * m[3] * m[6];
  inv[10] = m[0] * m[5] * m[15] - m[0] * m[7] * m[13] - m[4] * m[1] * m[15] + m[4] * m[3] * m[13] + m[12] * m[1] * m[7] - m[12] * m[3] * m[5];
  inv[14] = -m[0] * m[5] * m[14] + m[0] * m[6] * m[13] + m[4] * m[1] * m[14] - m[4] * m[2] * m[13] - m[12] * m[1] * m[6] + m[12] * m[2] * m[5];
  inv[3] = -m[1] * m[6] * m[11] + m[1] * m[7] * m[10] + m[5] * m[2] * m[11] - m[5] * m[3] * m[10] - m[9] * m[2] * m[7] + m[9] * m[3] * m[6];
  inv[7] = m[0] * m[6] * m[11] - m[0] * m[7] * m[10] - m[4] * m[2] * m[11] + m[4] * m[3] * m[10] + m[8] * m[2] * m[7] - m[8] * m[3] * m[6];
  inv[11] = -m[0] * m[5] * m[11] + m[0] * m[7] * m[9] + m[4] * m[1] * m[11] - m[4] * m[3] * m[9] - m[8] * m[1] * m[7] + m[8] * m[3] * m[5];
  inv[15] = m[0] * m[5] * m[10] - m[0] * m[6] * m[9] - m[4] * m[1] * m[10] + m[4] * m[2] * m[9] + m[8] * m[1] * m[6] - m[8] * m[2] * m[5];
  const det = m[0] * inv[0] + m[1] * inv[4] + m[2] * inv[8] + m[3] * inv[12];
  return inv.map((v) => v / det);
}
const transform = (m, v) => [0, 1, 2, 3].map((r) => m[r] * v[0] + m[4 + r] * v[1] + m[8 + r] * v[2] + m[12 + r] * v[3]);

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
      const f = await readFloats(device, screen.diagnosticResources.probes, probeCount * PROBE_FLOATS * 4);
      let latest = -1;
      for (let k = 0; k < probeCount; k++) if (f[k * PROBE_FLOATS + 39] > 0) latest = Math.max(latest, f[k * PROBE_FLOATS + 43]);
      let count = 0, reset = 0;
      for (let k = 0; k < probeCount; k++) {
        const o = k * PROBE_FLOATS;
        if (!(f[o + 39] > 0) || f[o + 43] !== latest) continue;
        count++;
        if (f[o + 3] <= 1) reset++;
      }
      return { count, reset };
    };
    let previous = null;
    let previousView = null;
    /** Reprojected flicker: the same surface point in the previous frame's D. */
    const reprojectedOf = (d, view) => {
      if (!previousView || !previous || previous.width !== d.width) return null;
      const shift = WIDTH / d.width;
      let mean = 0, n = 0;
      for (let k = 0; k < d.depth.length; k++) if (d.depth[k] > 0) { mean += lum(d.color[k * 3], d.color[k * 3 + 1], d.color[k * 3 + 2]); n++; }
      mean /= Math.max(1, n);
      let compared = 0, flicker = 0;
      for (let k = 0; k < d.depth.length; k += 3) {
        const depth = d.depth[k];
        if (!(depth > 0)) continue;
        const x = k % d.width, y = Math.floor(k / d.width);
        const ndc = [((x * shift + 0.5) / WIDTH) * 2 - 1, 1 - ((y * shift + 0.5) / HEIGHT) * 2];
        const far = transform(view.inverse, [ndc[0], ndc[1], 0.5, 1]);
        const point = [far[0] / far[3], far[1] / far[3], far[2] / far[3]];
        const ray = point.map((v, a) => v - view.position[a]);
        const along = ray[0] * view.forward[0] + ray[1] * view.forward[1] + ray[2] * view.forward[2];
        const world = view.position.map((v, a) => v + (ray[a] * depth) / along);
        const clip = transform(previousView.vp, [...world, 1]);
        if (!(clip[3] > 0)) continue;
        const u = (clip[0] / clip[3]) * 0.5 + 0.5, v = (clip[1] / clip[3]) * -0.5 + 0.5;
        const px = Math.round((u * WIDTH - 0.5) / shift), py = Math.round((v * HEIGHT - 0.5) / shift);
        if (px < 0 || py < 0 || px >= d.width || py >= d.height) continue;
        const j = py * d.width + px;
        const expected = world.reduce((sum, c, a) => sum + (c - previousView.position[a]) * previousView.forward[a], 0);
        if (!(previous.depth[j] > 0) || Math.abs(previous.depth[j] - expected) > 0.02 * expected + 0.02) continue;
        const la = lum(d.color[k * 3], d.color[k * 3 + 1], d.color[k * 3 + 2]);
        const lb = lum(previous.color[j * 3], previous.color[j * 3 + 1], previous.color[j * 3 + 2]);
        compared++;
        if (Math.abs(la - lb) / Math.max(la, lb, 0.02 * mean, 1e-6) > 0.2) flicker++;
      }
      return compared ? flicker / compared : null;
    };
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
        const forwardRaw = target.map((v, a) => v - position[a]);
        const length = Math.hypot(...forwardRaw);
        const vp = Float64Array.from(camera.viewProjectionMatrix);
        const view = { vp, inverse: invert(vp), position, forward: forwardRaw.map((v) => v / length) };
        const f = flickerOf(d);
        if (f !== null) flickers.push(f);
        const r = reprojectedOf(d, view);
        if (r !== null) reprojected.push(r);
        previous = d;
        previousView = view;
      }
      return { name, historyReset: resetTotal / Math.max(1, tracedTotal), historyResetP95: percentile(resets, 0.95),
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

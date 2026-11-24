import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { GI_SCREEN_RAY_CLASS } from "../../.test-dist/shaders/gi/gi_screen.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import {
  luminance,
  referenceAt,
  readD,
  texelPositions,
  worldEvidence,
  boxMesh,
  matte,
  constantEnvironment,
  region,
  dPreview
} from "./reference/gi-scene-reference.mjs";

/*
 * GI effect test: the Sponza arcade situation (W6 handoff 1, W7). A roofed arcade
 * behind a colonnade faces a sunlit courtyard and a sunlit facade across it; the
 * arcade itself is in sun shadow and lit only by sun bounce entering between the
 * columns plus sky. Production Renderer, performance profile, 1080p, real VSM.
 *
 *   static  converged D in the arcade (floor, back wall) vs an RGB CPU path
 *           tracer at the measured texels, sun-only and sun + sky.
 *   walk    sun + sky: walk 3 m along the arcade and back at 1.4 m/s, then
 *           compare D at the start pose on arrival with the same pose held
 *           still (arrival / settled, per region), three loops. Also the settle
 *           curve after arrival and the screen-ray classes while walking.
 */

const WIDTH = 1920;
const HEIGHT = 1080;
const SUN_WARM = [3.0, 2.7, 2.25];
const SKY_BLUE = [0.25, 0.4, 0.8];
const SANDSTONE = [0.6, 0.5, 0.4];
const normalize = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l); };
const round = (v, digits = 4) => (v === null || v === undefined || !Number.isFinite(v) ? null : Number(v.toFixed(digits)));
const roundRgb = (c) => (c ? c.map((v) => round(v)) : null);

const THRESHOLDS = Object.freeze({
  energy: 0.25,   // |lum(D) / lum(ref) - 1| in the shadowed arcade (as gi-sun-bounce)
  walk: 0.1       // |arrival / settled - 1| after walking
});

// Arcade along z: back wall at x = 0, roof at y = 3, colonnade at x = 2..2.4 with a
// lintel above 2.4 m (openings 1.0 m x 2.4 m), closed ends; courtyard to +x and a
// facade at x = 8 facing the arcade. The sun comes over the arcade roof from -x,
// lights the courtyard floor beyond the roof shadow and the facade.
const ARCADE_BOXES = Object.freeze([
  { min: [-20, -0.2, -20], max: [20, 0, 20], albedo: 0.5 },
  { min: [-0.3, 0, -6.3], max: [0, 3.25, 6.3], albedo: SANDSTONE },
  { min: [-0.3, 3, -6.3], max: [2.4, 3.25, 6.3], albedo: SANDSTONE },
  { min: [-0.3, 0, -6.3], max: [2.4, 3, -6], albedo: SANDSTONE },
  { min: [-0.3, 0, 6], max: [2.4, 3, 6.3], albedo: SANDSTONE },
  { min: [2, 2.4, -6], max: [2.4, 3, 6], albedo: SANDSTONE },
  ...Array.from({ length: 9 }, (_, i) => ({ min: [2, 0, -6 + i * 1.4], max: [2.4, 2.4, -5.6 + i * 1.4], albedo: SANDSTONE })),
  { min: [8, 0, -8], max: [8.4, 7, 8], albedo: SANDSTONE }
]);
const SUN = normalize([-0.35, 0.9, 0.25]);
const POSE = Object.freeze([[1.3, 1.5, -4.2], [0, 1.0, 1.2]]);
const REGIONS = Object.freeze([
  { name: "arcade floor (sun shadow)", normal: [0, 1, 0],
    test: (p) => Math.abs(p[1]) < 0.03 && p[0] > 0.1 && p[0] < 1.7 && p[2] > -3.6 && p[2] < 4.5 },
  { name: "arcade back wall (sun shadow)", normal: [1, 0, 0],
    test: (p) => Math.abs(p[0]) < 0.03 && p[1] > 0.3 && p[1] < 2.6 && p[2] > -3.6 && p[2] < 4.5 }
]);
const WALK = Object.freeze({ metres: 3, speed: 1.4, loops: 3, settleFrames: [0, 30, 100, 300] });

const RAY_NAMES = Object.fromEntries(Object.entries(GI_SCREEN_RAY_CLASS).map(([k, v]) => [v, k]));

export async function runGiArcadeGpu() {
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
  let active = null;

  const frame = async (scene) => {
    const before = renderer.frame_count;
    for (let i = 0; i < 4000 && renderer.frame_count === before; i++) {
      if (renderer.deviceLost || errors.length) throw new Error(`frame failed: ${errors.join("\n")}`);
      renderer.render(scene, camera, 1 / 60);
      if (renderer.frame_count === before) await new Promise((resolve) => setTimeout(resolve, 2));
    }
    if (renderer.frame_count === before) throw new Error("frame was never submitted");
    await renderer.device.queue.onSubmittedWorkDone();
  };
  const place = ([position, target]) => {
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 60;
    camera.near = 0.03;
    camera.far = 200;
    camera.position.set(...position);
    camera.lookAt({ x: target[0], y: target[1], z: target[2] });
    camera.update();
  };
  const screenOf = (scene) => [...renderer.worldStates.get(scene).gi.views.values()][0].screen;
  const known = async (scene) => (await worldEvidence(renderer, scene))?.lookup.pending === 0;

  const open = async (light) => {
    if (active) await renderer.releaseScene(active);
    const scene = new Scene();
    scene.lights.environment = constantEnvironment(light.sky ?? 0);
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(!!light.sun);
    if (light.sun) scene.physical_environment.setSun(light.sun.direction, light.sun.irradiance);
    for (const box of ARCADE_BOXES) scene.add(boxMesh(geometry, matte(box.albedo), box.min, box.max));
    active = scene;
    place(POSE);
    const started = performance.now();
    for (;;) {
      await frame(scene);
      const gi = renderer.globalIlluminationEvidence(scene);
      if (gi?.worldReady && gi.screens > 0 && (await known(scene))) break;
      if (performance.now() - started > 120000) throw new Error(`GI never became live and known ${JSON.stringify(gi)}`);
    }
    for (let i = 0; i < 600; i++) await frame(scene);
    return { scene, settleMs: Math.round(performance.now() - started) };
  };
  /** Mean D over `frames` frames (texels supported in every frame). */
  const sampleD = async (scene, frames) => {
    const sum = { color: null, n: null };
    let last = null;
    for (let i = 0; i < frames; i++) {
      await frame(scene);
      last = await readD(renderer.device, screenOf(scene).diffuse);
      sum.color ??= new Float64Array(last.color.length);
      sum.n ??= new Uint8Array(last.depth.length);
      for (let k = 0; k < last.depth.length; k++) {
        if (!(last.depth[k] > 0)) continue;
        sum.n[k]++;
        for (let c = 0; c < 3; c++) sum.color[k * 3 + c] += last.color[k * 3 + c];
      }
    }
    const color = new Float32Array(sum.color.length).fill(NaN);
    const depth = new Float32Array(last.depth);
    for (let k = 0; k < depth.length; k++) {
      if (sum.n[k] === frames) for (let c = 0; c < 3; c++) color[k * 3 + c] = sum.color[k * 3 + c] / frames;
      else depth[k] = 0;
    }
    return { width: last.width, height: last.height, color, depth };
  };
  const regionsOf = (d) => {
    const positions = texelPositions(d, camera, WIDTH, HEIGHT);
    return REGIONS.map((r) => region(d, positions, r.test));
  };
  /** Screen-ray classes of the last frame (result half of rays[] only). */
  const rayClasses = async (scene) => {
    const screen = screenOf(scene);
    const buffer = screen.diagnosticResources.rays;
    const bytes = Math.min(buffer.size, screen.tracedRays * 16);
    const staging = renderer.device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = renderer.device.createCommandEncoder();
    encoder.copyBufferToBuffer(buffer, 0, staging, 0, bytes);
    renderer.device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const f = new Float32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    const classes = {};
    let traced = 0;
    for (let i = 0; i < f.length / 4; i++) {
      const w = Math.round(f[i * 4 + 3]);
      if (w <= 0) continue;
      traced++;
      const entry = (classes[RAY_NAMES[w] ?? `class${w}`] ??= { count: 0, luminance: 0 });
      entry.count++;
      entry.luminance += luminance([f[i * 4], f[i * 4 + 1], f[i * 4 + 2]]);
    }
    let energy = 0;
    for (const e of Object.values(classes)) energy += e.luminance;
    return Object.fromEntries(Object.entries(classes).map(([k, e]) => [k, { fraction: round(e.count / traced), energyShare: round(e.luminance / Math.max(energy, 1e-12)) }]));
  };
  /** Share of supported reconstructed texels served by the world fallback (a = 0.5). */
  const fallbackShare = async (scene) => {
    const r = await readD(renderer.device, screenOf(scene).diagnosticResources.reconstructed);
    let world = 0, supported = 0;
    for (const a of r.depth) {
      if (!(a > 0)) continue;
      supported++;
      if (a < 0.75) world++;
    }
    return round(world / Math.max(supported, 1));
  };
  const walkPose = (t) => {
    // t in [0, 1]: out and back along +z, eye height bob and a slow view swing.
    const s = t < 0.5 ? t * 2 : 2 - t * 2;
    const [p0, q0] = POSE;
    const position = [p0[0], p0[1] + 0.02 * Math.sin(2 * Math.PI * t * 4), p0[2] + WALK.metres * s];
    const swing = 0.25 * Math.sin(2 * Math.PI * t);
    const f = q0.map((v, a) => v - p0[a]);
    const c = Math.cos(swing), sn = Math.sin(swing);
    const forward = [f[0] * c - f[2] * sn, f[1], f[0] * sn + f[2] * c];
    return [position, position.map((v, a) => v + forward[a])];
  };

  const result = {
    scope: "GI effect: Sponza-like arcade behind a colonnade, sunlit courtyard and facade (production Renderer, performance profile, 1080p, real VSM)",
    reference: "independent RGB CPU path tracer (16 bounces, sun next-event estimation) at the measured D texel positions; D = indirect E/pi",
    thresholds: THRESHOLDS,
    cases: {},
    walk: null,
    images: {},
    failures: []
  };
  const fail = (message) => result.failures.push(message);
  try {
    await renderer.initialize({ context });
    renderer.resize(WIDTH, HEIGHT);
    renderer.devtools.setMode("off");
    renderer.device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    const lights = {
      sun: { sky: [0, 0, 0], sun: { direction: SUN, irradiance: SUN_WARM } },
      both: { sky: SKY_BLUE, sun: { direction: SUN, irradiance: SUN_WARM } }
    };
    for (const [caseName, light] of Object.entries(lights)) {
      const { scene, settleMs } = await open(light);
      const d = await sampleD(scene, 32);
      const measured = regionsOf(d);
      const entry = { settleMs, world: await worldEvidence(renderer, scene), rays: await rayClasses(scene), regions: [] };
      for (const [index, r] of REGIONS.entries()) {
        const m = measured[index];
        const reference = referenceAt(ARCADE_BOXES, m.points, r.normal, light, 32768, 31 + index);
        const ratio = m.rgb && reference ? luminance(m.rgb) / luminance(reference) : null;
        entry.regions.push({ name: r.name, texels: m.texels, measured: roundRgb(m.rgb), reference: roundRgb(reference), energyRatio: round(ratio) });
        if (!(m.texels > 2000)) fail(`${caseName} / ${r.name}: only ${m.texels} texels visible`);
        else if (!(Math.abs(ratio - 1) <= THRESHOLDS.energy)) fail(`${caseName} / ${r.name}: energy ${round(ratio)} x reference (limit ±${THRESHOLDS.energy})`);
      }
      result.cases[caseName] = entry;
      const scale = 0.8 / Math.max(1e-6, ...entry.regions.map((r) => (r.reference ? luminance(r.reference) : 0)));
      result.images[`arcade-${caseName}-D`] = await dPreview(d, scale);

      if (caseName !== "both") continue;
      // Walk loops: arrival vs settled at the start pose.
      const frames = Math.round((2 * WALK.metres / WALK.speed) * 60);
      const loops = [];
      for (let loop = 0; loop < WALK.loops; loop++) {
        let movingRays = null;
        let movingFallback = null;
        for (let i = 1; i <= frames; i++) {
          place(walkPose(i / frames));
          await frame(scene);
          if (i === Math.round(frames * 0.75)) {
            movingRays = await rayClasses(scene);
            movingFallback = await fallbackShare(scene);
          }
        }
        place(POSE);
        const curve = [];
        let held = 0;
        for (const at of WALK.settleFrames) {
          for (; held < at; held++) await frame(scene);
          const d1 = await sampleD(scene, 1);
          held++;
          curve.push({ frame: at, regions: regionsOf(d1).map((m) => round(m.rgb ? luminance(m.rgb) : null)) });
        }
        const settled = regionsOf(await sampleD(scene, 16)).map((m) => (m.rgb ? luminance(m.rgb) : null));
        loops.push({
          movingRays,
          movingFallback,
          settledFallback: await fallbackShare(scene),
          settled: settled.map((v) => round(v)),
          arrival: curve[0].regions.map((v, k) => round(v / settled[k])),
          curve: curve.map((c) => ({ frame: c.frame, ratio: c.regions.map((v, k) => round(v / settled[k])) }))
        });
      }
      const meanArrival = REGIONS.map((_, k) => round(loops.reduce((a, l) => a + l.arrival[k], 0) / loops.length));
      result.walk = { frames, loops, meanArrival, world: await worldEvidence(renderer, scene) };
      for (const [k, r] of REGIONS.entries()) {
        if (!(Math.abs(meanArrival[k] - 1) <= THRESHOLDS.walk)) fail(`walk / ${r.name}: arrival ${meanArrival[k]} x settled (limit ±${THRESHOLDS.walk})`);
      }
    }
    if (errors.length) fail(`GPU errors: ${errors.join("; ")}`);
    result.passed = result.failures.length === 0;
    if (!result.passed) {
      const error = new Error(`GI arcade effect test failed (${result.failures.length}):\n- ${result.failures.join("\n- ")}`);
      error.oracleSummary = result;
      throw error;
    }
    return result;
  } finally {
    try {
      if (active) await renderer.releaseScene(active);
    } catch (error) {
      console.warn("GI arcade teardown", String(error?.stack ?? error));
    }
    renderer.destroy();
  }
}

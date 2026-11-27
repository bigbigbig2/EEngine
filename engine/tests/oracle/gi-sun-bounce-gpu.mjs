import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import {
  luminance,
  referenceAt,
  readD,
  texelPositions,
  worldEvidence,
  rayClasses,
  boxMesh,
  matte,
  constantEnvironment,
  region,
  dPreview,
  framePreview
} from "./reference/gi-scene-reference.mjs";

/*
 * GI effect test, layer 1: sun bounce and colour in analytic scenes through the
 * production Renderer (performance profile, 1080p, real VSM). Every case is run
 * as sun-only (black sky), sky-only (sun off) and both, so a wrong result points
 * at one term. The reference is an independent RGB CPU path tracer with sun
 * next-event estimation evaluated at the measured D texel positions.
 *
 * Scenes
 *   red-wall   sunlit red wall beside a neutral floor: floor D must turn red
 *              (colour bleeding), wall D must be neutral (floor bounce).
 *   gallery    neutral sandstone back wall and an opaque roof over the floor;
 *              the floor under the roof is in sun shadow and sees a warm sun
 *              bounce plus a blue sky. This is the Sponza arcade situation: if
 *              the sun bounce is lost the shadow turns sky-blue.
 */

const WIDTH = 1920;
const HEIGHT = 1080;
const SUN_WARM = [3.0, 2.7, 2.25];
const SKY_BLUE = [0.25, 0.4, 0.8];
const normalize = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l); };

const THRESHOLDS = Object.freeze({
  energy: 0.25,       // |lum(D) / lum(ref) - 1| for sun-driven regions
  skyEnergy: 0.15,    // sky-only cases (open sky calibration is 0.949)
  chroma: 0.15,       // |ln((R/B)_D / (R/B)_ref)|, also G/B
  additivity: 0.1     // |D(both) - D(sun) - D(sky)| / D(both), luminance
});

const round = (v, digits = 4) => (v === null || v === undefined || !Number.isFinite(v) ? null : Number(v.toFixed(digits)));
const roundRgb = (c) => (c ? c.map((v) => round(v)) : null);

export async function runGiSunBounceGpu() {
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
  const screenOf = (scene) => [...renderer.worldStates.get(scene).gi.views.values()][0].gather;
  const known = async (scene) => (await worldEvidence(renderer, scene))?.lookup.unknown === 0;

  /** Scene with the given lighting, settled until the GI world is fully known. */
  const open = async (meshes, light, pose) => {
    if (active) await renderer.releaseScene(active);
    const scene = new Scene();
    scene.lights.environment = constantEnvironment(light.sky ?? 0);
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(!!light.sun);
    if (light.sun) scene.physical_environment.setSun(light.sun.direction, light.sun.irradiance);
    for (const mesh of meshes) scene.add(mesh);
    active = scene;
    place(pose);
    const started = performance.now();
    for (;;) {
      await frame(scene);
      const gi = renderer.globalIlluminationEvidence(scene);
      if (gi?.worldReady && gi.screens > 0 && (await known(scene))) break;
      if (performance.now() - started > 120000) throw new Error(`GI never became live and known ${JSON.stringify(gi)}`);
    }
    for (let i = 0; i < 128; i++) await frame(scene);
    return { scene, settleMs: Math.round(performance.now() - started) };
  };
  /** 16-frame mean D, rejecting windows in which any brick fell back to Unknown. */
  const sampleD = async (scene) => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const sum = { color: null, n: null };
      let last = null;
      for (let i = 0; i < 16; i++) {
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
      if (!(await known(scene))) continue;
      const color = new Float32Array(sum.color.length).fill(NaN);
      const depth = new Float32Array(last.depth);
      for (let k = 0; k < depth.length; k++) {
        if (sum.n[k] === 16) for (let c = 0; c < 3; c++) color[k * 3 + c] = sum.color[k * 3 + c] / 16;
        else depth[k] = 0;
      }
      return { width: last.width, height: last.height, color, depth, attempts: attempt + 1 };
    }
    throw new Error("GI world never stayed fully known for a sampling window");
  };

  // TEMP diagnostic: per-corner gather weights at the gallery back wall, from the live snapshot.
  const probeDiagnostic = async (scene, points = [[0.01, 1.2, 0], [0.01, 0.6, 0], [0.01, 1.9, 0]], n = [1, 0, 0]) => {
    const gi = renderer.worldStates.get(scene).gi;
    const field = gi.worldOwner;
    const command = renderer.device.createCommandEncoder();
    const committed = field.publication.committed;
    const snap = committed ? { product: committed.product } : null;
    if (!snap) return { error: "no snapshot" };
    const names = ["field", "moments", "placement"];
    const reads = names.map((n) => {
      const b = renderer.device.createBuffer({ size: snap.product[n].size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      command.copyBufferToBuffer(snap.product[n], 0, b, 0, b.size);
      return b;
    });
    renderer.device.queue.submit([command.finish()]);
    const data = {};
    for (let i = 0; i < names.length; i++) {
      await reads[i].mapAsync(GPUMapMode.READ);
      data[names[i]] = new Float32Array(reads[i].getMappedRange().slice(0));
      reads[i].unmap(); reads[i].destroy();
    }
    const G = 8, L = 4, SIDE = 6, BINS = 36;
    const lattice = [...gi.lattice];
    const spacing = (l) => lattice[3] * 2 ** l;
    const origin = (l) => lattice.slice(0, 3).map((v) => v + (G - 1) * 0.5 * lattice[3] - (G - 1) * 0.5 * spacing(l));
    const encode = (d) => { const s = Math.abs(d[0]) + Math.abs(d[1]) + Math.abs(d[2]); let p = [d[0] / s, d[1] / s]; if (d[2] < 0) p = [(1 - Math.abs(p[1])) * Math.sign(p[0] || 1), (1 - Math.abs(p[0])) * Math.sign(p[1] || 1)]; return p; };
    const bin = (d) => { const p = encode(d).map((v) => Math.min(Math.max((v * 0.5 + 0.5) * SIDE, 0), SIDE - 0.001) | 0); return p[1] * SIDE + p[0]; };
    const out = [];
    for (const point of points) {
      let level = 0;
      for (; level < L; level++) { const g = point.map((v, a) => (v - origin(level)[a]) / spacing(level)); if (g.every((x) => x >= 0 && x <= G - 1)) break; }
      if (level >= L) { out.push({ point, lattice, miss: true }); continue; }
      const grid = point.map((v, a) => (v - origin(level)[a]) / spacing(level));
      const cell = grid.map((x) => Math.min(Math.max(Math.floor(x), 0), G - 2));
      const corners = [];
      for (let c = 0; c < 8; c++) {
        const off = [c & 1, (c >> 1) & 1, (c >> 2) & 1];
        const co = cell.map((v, a) => v + off[a]);
        const probe = level * G ** 3 + (co[2] * G + co[1]) * G + co[0];
        const pl = data.placement.slice(probe * 4, probe * 4 + 4);
        const lat = co.map((v, a) => origin(level)[a] + v * spacing(level));
        const po = pl[3] === 1 ? [...pl.slice(0, 3)] : lat;
        const nb = bin(n);
        const value = [...data.field.slice((probe * BINS + nb) * 4, (probe * BINS + nb) * 4 + 4)].map((v) => +v.toFixed(3));
        const biased = point.map((v, a) => v + n[a] * 0.25 * spacing(level) - po[a]);
        const len = Math.hypot(...biased);
        const m = data.moments.slice((probe * BINS + bin(biased.map((v) => v / len))) * 4, (probe * BINS + bin(biased.map((v) => v / len))) * 4 + 4);
        const variance = Math.max(m[1] - m[0] * m[0], 0.0001 * spacing(level));
        const excess = len - m[0];
        const vis = excess > 0 ? (variance / (variance + excess * excess)) ** 3 : 1;
        corners.push({ probe, origin: po.map((v) => +v.toFixed(2)), side: +((point[0] - po[0])).toFixed(2), value, toPoint: +len.toFixed(2), mean: +(m[0] ?? NaN).toFixed(2), cycles: m[2], sd: +Math.sqrt(variance).toFixed(2), vis: +vis.toFixed(3) });
      }
      out.push({ point, level, spacing: spacing(level), corners });
    }
    return out;
  };

  const floorBox = { min: [-20, -0.2, -20], max: [20, 0, 20], albedo: 0.5 };
  const scenes = [
    {
      name: "red-wall",
      boxes: [floorBox, { min: [-0.3, 0, -3], max: [0, 3, 3], albedo: [0.75, 0.06, 0.05] }],
      sun: normalize([0.75, 0.55, 0.25]),
      pose: [[3.2, 1.6, 0.6], [-0.3, 0.7, 0]],
      regions: [
        { name: "floor beside the red wall", normal: [0, 1, 0], test: (p) => Math.abs(p[1]) < 0.03 && p[0] > 0.05 && p[0] < 0.7 && Math.abs(p[2]) < 1.5 },
        { name: "floor 0.7-1.6 m from the wall", normal: [0, 1, 0], test: (p) => Math.abs(p[1]) < 0.03 && p[0] > 0.7 && p[0] < 1.6 && Math.abs(p[2]) < 1.5 },
        { name: "red wall face", normal: [1, 0, 0], test: (p) => Math.abs(p[0]) < 0.03 && p[1] > 0.3 && p[1] < 2.4 && Math.abs(p[2]) < 2 }
      ]
    },
    {
      name: "gallery",
      boxes: [floorBox, { min: [-0.3, 0, -4], max: [0, 4, 4], albedo: [0.6, 0.5, 0.4] }, { min: [0, 2.4, -4], max: [2, 2.6, 4], albedo: [0.6, 0.5, 0.4] }],
      sun: normalize([0.25, 0.95, 0.2]),
      pose: [[4.6, 1.2, 1.0], [0, 0.9, 0]],
      regions: [
        { name: "floor under the roof (sun shadow)", normal: [0, 1, 0], test: (p) => Math.abs(p[1]) < 0.03 && p[0] > 0.1 && p[0] < 1.0 && Math.abs(p[2]) < 2.5 },
        { name: "back wall under the roof (sun shadow)", normal: [1, 0, 0], test: (p) => Math.abs(p[0]) < 0.03 && p[1] > 0.3 && p[1] < 2.2 && Math.abs(p[2]) < 2.5 },
        { name: "open floor in sun", normal: [0, 1, 0], test: (p) => Math.abs(p[1]) < 0.03 && p[0] > 2.8 && p[0] < 4.0 && Math.abs(p[2]) < 2.5 }
      ]
    }
  ];
  const lights = (scene) => ({
    sun: { sky: [0, 0, 0], sun: { direction: scene.sun, irradiance: SUN_WARM } },
    sky: { sky: SKY_BLUE, sun: null },
    both: { sky: SKY_BLUE, sun: { direction: scene.sun, irradiance: SUN_WARM } }
  });

  const result = {
    scope: "GI effect layer 1: analytic sun bounce and colour (production Renderer, performance profile, 1080p, real VSM)",
    reference: "independent RGB CPU path tracer (16 bounces, sun next-event estimation) at the measured D texel positions; D = indirect E/pi",
    lighting: { sun: SUN_WARM, sky: SKY_BLUE },
    thresholds: THRESHOLDS,
    scenes: [],
    images: {},
    failures: []
  };
  const fail = (message) => result.failures.push(message);

  try {
    await renderer.initialize({ context });
    renderer.resize(WIDTH, HEIGHT);
    renderer.devtools.setMode("off");
    renderer.device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    for (const spec of scenes) {
      const entry = { name: spec.name, cases: {} };
      for (const [caseName, light] of Object.entries(lights(spec))) {
        const meshes = spec.boxes.map((box) => boxMesh(geometry, matte(box.albedo), box.min, box.max));
        const { scene, settleMs } = await open(meshes, light, spec.pose);
        const d = await sampleD(scene);
        if (spec.name === "gallery" && caseName === "sky") result.diagnostic = await probeDiagnostic(scene); // TEMP
        const positions = texelPositions(d, camera, WIDTH, HEIGHT);
        const rays = await rayClasses(renderer.device, screenOf(scene));
        const regions = spec.regions.map((r, index) => {
          const measured = region(d, positions, r.test);
          const reference = referenceAt(spec.boxes, measured.points, r.normal, light, 24576, 17 + index);
          return { name: r.name, texels: measured.texels, measured: measured.rgb, reference };
        });
        entry.cases[caseName] = {
          settleMs,
          attempts: d.attempts,
          world: await worldEvidence(renderer, scene),
          rays: Object.fromEntries(Object.entries(rays.classes).map(([k, v]) => [k, { fraction: round(v.fraction), energyShare: round(v.energyShare), meanRgb: roundRgb(v.meanRgb) }])),
          regions: regions.map((r) => {
            const lm = r.measured ? luminance(r.measured) : null, lr = r.reference ? luminance(r.reference) : null;
            return {
              name: r.name,
              texels: r.texels,
              measured: roundRgb(r.measured),
              reference: roundRgb(r.reference),
              energyRatio: round(lm !== null && lr > 0 ? lm / lr : null),
              redOverBlue: { measured: round(r.measured ? r.measured[0] / r.measured[2] : null), reference: round(r.reference ? r.reference[0] / r.reference[2] : null) },
              greenOverBlue: { measured: round(r.measured ? r.measured[1] / r.measured[2] : null), reference: round(r.reference ? r.reference[1] / r.reference[2] : null) }
            };
          })
        };
        const scale = 0.8 / Math.max(1e-6, Math.max(...regions.map((r) => (r.reference ? luminance(r.reference) : 0))));
        result.images[`${spec.name}-${caseName}-D`] = await dPreview(d, scale);
        result.images[`${spec.name}-${caseName}-frame`] = await framePreview(canvas);
      }
      // Verdicts per region: energy and colour for every case, additivity of terms.
      for (const [index, region] of spec.regions.entries()) {
        for (const caseName of ["sun", "sky", "both"]) {
          const r = entry.cases[caseName].regions[index];
          const label = `${spec.name} / ${region.name} / ${caseName}`;
          if (!(r.texels > 2000)) { fail(`${label}: only ${r.texels} texels visible`); continue; }
          const energyLimit = caseName === "sky" ? THRESHOLDS.skyEnergy : THRESHOLDS.energy;
          if (!(Math.abs(r.energyRatio - 1) <= energyLimit)) fail(`${label}: energy ${r.energyRatio} x reference (limit ±${energyLimit})`);
          for (const [key, ratio] of [["R/B", r.redOverBlue], ["G/B", r.greenOverBlue]]) {
            const error = Math.abs(Math.log(ratio.measured / ratio.reference));
            if (!(error <= THRESHOLDS.chroma)) fail(`${label}: ${key} ${ratio.measured} vs reference ${ratio.reference}`);
          }
        }
        const [sun, sky, both] = ["sun", "sky", "both"].map((c) => entry.cases[c].regions[index].measured);
        if (sun && sky && both) {
          const residual = Math.abs(luminance(both) - luminance(sun) - luminance(sky)) / Math.max(1e-6, luminance(both));
          entry.cases.both.regions[index].additivityResidual = round(residual);
          if (!(residual <= THRESHOLDS.additivity)) fail(`${spec.name} / ${region.name}: D(both) - D(sun) - D(sky) = ${round(residual)} of D(both)`);
          const sunShare = { measured: round(luminance(sun) / luminance(both)), reference: round(luminance(entry.cases.sun.regions[index].reference) / luminance(entry.cases.both.regions[index].reference)) };
          entry.cases.both.regions[index].sunShare = sunShare;
        }
      }
      result.scenes.push(entry);
    }
    if (errors.length) fail(`GPU errors: ${errors.join("; ")}`);
    result.passed = result.failures.length === 0;
    if (!result.passed) {
      const error = new Error(`GI sun-bounce effect test failed (${result.failures.length}):\n- ${result.failures.join("\n- ")}`);
      error.oracleSummary = result;
      throw error;
    }
    return result;
  } finally {
    try {
      if (active) await renderer.releaseScene(active);
    } catch (error) {
      console.warn("GI sun-bounce teardown", String(error?.stack ?? error));
    }
    renderer.destroy();
  }
}

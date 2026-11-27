import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { boxMesh, matte, constantEnvironment } from "./reference/gi-scene-reference.mjs";
import { worldEvidence, readD, giCost } from "./reference/gi-b1-evidence.mjs";
import { reprojectedFlicker, viewOf } from "./reference/gi-reprojection.mjs";
import { COLONNADE_BOXES, ROOM_POSE, ROOM_SUN, ROOM_SKY } from "./fixtures/gi-screen-room.mjs";

/*
 * B1 GI camera-motion contract (module check, no real scene; docs/VALIDATION.md).
 *
 * The synthetic room plus a colonnade and floor clutter, one static window and two
 * camera paths with the speed of the Sponza closure paths (pan: yaw amplitude
 * 0.45 rad over 150 frames; dolly: 1.5 m towards the wall over 150 frames, crossing
 * several 0.5 m level-0 snaps), then a camera cut (teleport + invalidateTemporalHistory).
 * Asserted (GiRenderer B1 contract, GiRenderer.ts epoch key / prepareFrame):
 *   - pan / dolly / static: `cost.worldEpoch` and `cost.leaseGeneration` do not change
 *     (the lattice is fixed per epoch; a 0.5 m snap must not restart the World field)
 *     and no frame passes `resetHistory` to the View gather;
 *   - cut: exactly one frame (the first) passes `resetHistory`, the following frames
 *     do not, and D recovers to the static window's mean luminance.
 * Reported (relative, compared across versions): D flicker against the previous frame
 * at the same depth and at the reprojected surface point; static temporal CV.
 * The GiScreen probe history-reset fraction retired with GiScreen.
 */

const WIDTH = 1920;
const HEIGHT = 1080;
const FRAMES = 150;
const CUT_RECOVERY_FRAMES = 48;
const SNAP = 0.5; // GiRenderer level-0 probe spacing
const CUT_RECOVERY_TOLERANCE = 0.15;

const percentile = (values, p) => {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  return v.length ? v[Math.min(v.length - 1, Math.floor(p * v.length))] : null;
};
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const snapKey = (p) => p.map((v) => Math.round(v / SNAP)).join(",");

/** Mean D luminance over supported texels and their count. */
function meanOf(d) {
  let sum = 0, n = 0;
  for (let k = 0; k < d.depth.length; k++) {
    if (!(d.depth[k] > 0)) continue;
    const l = lum(d.color[k * 3], d.color[k * 3 + 1], d.color[k * 3 + 2]);
    if (!Number.isFinite(l)) continue;
    sum += l;
    n++;
  }
  return { mean: n ? sum / n : NaN, texels: n };
}

/** World-transaction state of the scene's GiRenderer. */
function worldState(renderer, scene) {
  const cost = giCost(renderer, scene);
  return { worldEpoch: cost?.worldEpoch ?? 0, leaseGeneration: cost?.leaseGeneration ?? 0, worldUpdates: cost?.worldUpdates ?? 0 };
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
      if (gi?.worldReady && gi.screens > 0 && (await worldEvidence(renderer, scene))?.lookup.pending === 0) break;
      if (performance.now() - started > 120000) throw new Error(`GI never became live and known ${JSON.stringify(gi)}`);
    }
    for (let i = 0; i < 128; i++) await frame();
    const owner = renderer.worldStates.get(scene).gi;
    const gatherOf = () => [...owner.views.values()][0].gather;
    // Test-side spy on the B1 owner (engine untouched): the history flags each frame hands
    // to the View gather, keyed by frame index so retried/aborted submissions count once.
    const flags = new Map();
    const prepareFrame = owner.prepareFrame.bind(owner);
    owner.prepareFrame = (input) => {
      const bound = prepareFrame(input);
      flags.set(input.frameIndex, { resetHistory: bound.resetHistory, lightingResponse: bound.lightingResponse, active: bound.active });
      return bound;
    };
    const takeFlags = () => {
      const out = [...flags.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
      flags.clear();
      return out;
    };
    let previous = null;
    let previousView = null;
    const reprojectedOf = (d, view) => reprojectedFlicker(previous, previousView, d, view, WIDTH, HEIGHT);
    const flickerOf = (d) => {
      let compared = 0, flicker = 0;
      if (previous && previous.width === d.width) {
        const { mean } = meanOf(d);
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
      takeFlags();
      const flickers = [], reprojected = [], snaps = new Set();
      const still = name === "static" ? { sum: null, sq: null, n: null } : null;
      const worldBefore = worldState(renderer, scene);
      let epochChanges = 0, lastEpoch = worldBefore.worldEpoch, d = null;
      for (let i = 0; i < FRAMES; i++) {
        const [position, target] = poseAt(i / (FRAMES - 1));
        place(position, target);
        snaps.add(snapKey(position));
        await frame();
        const epoch = worldState(renderer, scene).worldEpoch;
        if (epoch !== lastEpoch) epochChanges++;
        lastEpoch = epoch;
        d = await readD(device, gatherOf().diffuse);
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
      const worldAfter = worldState(renderer, scene);
      const history = takeFlags();
      return { name, ...(still ? { temporalCv, meanLuminance } : {}),
        snapCells: snaps.size, epochChanges, worldEpochDelta: worldAfter.worldEpoch - worldBefore.worldEpoch,
        leaseGenerationDelta: worldAfter.leaseGeneration - worldBefore.leaseGeneration,
        worldUpdatesDelta: worldAfter.worldUpdates - worldBefore.worldUpdates,
        gatherFrames: history.length, historyResets: history.filter((h) => h.resetHistory || h.lightingResponse).length,
        finalMean: meanOf(d).mean,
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
    // Camera cut: from the end of the dolly straight back to the room pose, with the
    // renderer's explicit history invalidation (RendererCore: resetPending -> resetHistory).
    takeFlags();
    place(...ROOM_POSE);
    renderer.invalidateTemporalHistory();
    const cutWorldBefore = worldState(renderer, scene);
    for (let i = 0; i < CUT_RECOVERY_FRAMES; i++) await frame();
    const cutHistory = takeFlags();
    const cutD = meanOf(await readD(device, gatherOf().diffuse));
    const staticMean = results[0].finalMean;
    const cut = { name: "cut", gatherFrames: cutHistory.length,
      resetFrames: cutHistory.map((h, i) => (h.resetHistory ? i : -1)).filter((i) => i >= 0),
      worldEpochDelta: worldState(renderer, scene).worldEpoch - cutWorldBefore.worldEpoch,
      recoveredMean: cutD.mean, staticMean, recoveryError: (cutD.mean - staticMean) / staticMean };
    delete owner.prepareFrame;
    if (errors.length) throw new Error(`GPU errors: ${errors.join("; ")}`);
    const report = { frames: FRAMES, windows: results.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "number" ? Number(v.toFixed(4)) : v]))), cut };
    console.log("GI_SCREEN_MOTION_RESULT " + JSON.stringify(report));
    for (const r of results) {
      assert.ok(r.gatherFrames >= FRAMES, `${r.name}: every frame bound the View gather (${r.gatherFrames})`);
      // 0.5 m snaps (dolly crosses several) keep the epoch lattice and the scene lease.
      assert.equal(r.worldEpochDelta, 0, `${r.name}: camera motion keeps cost.worldEpoch (${r.snapCells} snap cells, ${r.epochChanges} changes)`);
      assert.equal(r.leaseGenerationDelta, 0, `${r.name}: camera motion inside the lease inner box keeps the scene lease`);
      assert.equal(r.historyResets, 0, `${r.name}: ordinary camera motion never resets the gather history`);
      assert.ok(Number.isFinite(r.finalMean) && r.finalMean > 0, `${r.name}: D stays finite and lit (${r.finalMean})`);
    }
    assert.ok(results[2].snapCells > 1, `dolly crosses a 0.5 m snap (${results[2].snapCells} cells)`);
    assert.deepEqual(cut.resetFrames, [0], `camera cut resets the gather history exactly once, on its first frame (${JSON.stringify(cut.resetFrames)})`);
    assert.ok(cut.gatherFrames >= CUT_RECOVERY_FRAMES, `cut: every frame bound the View gather (${cut.gatherFrames})`);
    assert.equal(cut.worldEpochDelta, 0, "camera cut inside the lease keeps the World epoch (only View history resets)");
    assert.ok(Math.abs(cut.recoveryError) <= CUT_RECOVERY_TOLERANCE,
      `cut: D recovers to the static mean within ${CUT_RECOVERY_FRAMES} frames (${cut.recoveryError})`);
    return report;
  } finally {
    try {
      await renderer.releaseScene(scene);
    } catch (error) {
      console.warn("GI screen motion teardown", String(error?.stack ?? error));
    }
    renderer.destroy();
  }
}

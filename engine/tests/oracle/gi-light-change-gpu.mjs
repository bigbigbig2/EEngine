import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { boxMesh, matte, constantEnvironment } from "./reference/gi-scene-reference.mjs";
import { worldEvidence, readD } from "./reference/gi-b1-evidence.mjs";
import { ROOM_BOXES, ROOM_POSE, ROOM_SUN, ROOM_SKY } from "./fixtures/gi-screen-room.mjs";

/*
 * GI response to a lighting change (module check, no real scene; W6 S6).
 *
 * The synthetic room of gi-screen-equivalence settles under one sun, then the sun
 * drops by 30 degrees towards the open side in one frame (it then reaches under
 * the half roof, so D changes strongly; an azimuth turn changes D by only 3 %). D is read every frame; the new steady
 * state is the mean of frames 200..231 after the jump. Error per frame: relative
 * difference of 8x8 block means of D luminance against that steady state (bias and
 * lag, not per-texel noise). Recovery = first frame after which the remaining error
 * stays within 10 % of the jump itself (the error just before the change) for the
 * rest of the window. (An absolute 10 % of the steady state would pass trivially
 * for a jump that changes D by only 12 %.)
 *
 * B1 graded gate (approved revision, 2026-11-26): the World field relights at a fixed
 * probe budget, so recovery is graded instead of the W6 30-frame target: a first
 * response (at least 10 % of the jump removed) within 0.5 s and recovery within 2 s,
 * at 60 frames per second. The W6 target stays reported as `targetMet`.
 */

const WIDTH = 1920;
const HEIGHT = 1080;
const WINDOW = 232;
const STEADY_FROM = 200;
const TOLERANCE = 0.1;
const TARGET_FRAMES = 30;
const FIRST_RESPONSE_FRAMES = 30;
const REGRESSION_FRAMES = 120;
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

const rotateZ = (v, angle) => {
  const c = Math.cos(angle), s = Math.sin(angle);
  return [v[0] * c - v[1] * s, v[0] * s + v[1] * c, v[2]];
};

function blocks(d) {
  const bw = Math.ceil(d.width / 8), bh = Math.ceil(d.height / 8);
  const sum = new Float64Array(bw * bh), count = new Uint32Array(bw * bh);
  for (let y = 0; y < d.height; y++) {
    for (let x = 0; x < d.width; x++) {
      const k = y * d.width + x;
      if (!(d.depth[k] > 0)) continue;
      const b = Math.floor(y / 8) * bw + Math.floor(x / 8);
      sum[b] += lum(d.color[k * 3], d.color[k * 3 + 1], d.color[k * 3 + 2]);
      count[b]++;
    }
  }
  return { sum, count };
}

export async function runGiLightChangeGpu() {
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
    for (const box of ROOM_BOXES) scene.add(boxMesh(geometry, matte(box.albedo), box.min, box.max));
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 60;
    camera.near = 0.03;
    camera.far = 200;
    camera.position.set(...ROOM_POSE[0]);
    camera.lookAt({ x: ROOM_POSE[1][0], y: ROOM_POSE[1][1], z: ROOM_POSE[1][2] });
    camera.update();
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
    for (let i = 0; i < 240; i++) await frame();
    const screen = [...renderer.worldStates.get(scene).gi.views.values()][0].gather;
    const before = blocks(await readD(device, screen.diffuse));

    scene.physical_environment.setSun(rotateZ(ROOM_SUN.direction, -Math.PI / 6), ROOM_SUN.irradiance);
    const series = [];
    for (let i = 0; i < WINDOW; i++) {
      await frame();
      series.push(blocks(await readD(device, screen.diffuse)));
    }
    const n = series[0].sum.length;
    const steady = new Float64Array(n), valid = new Uint8Array(n);
    for (let b = 0; b < n; b++) {
      let s = 0, ok = true;
      for (let f = STEADY_FROM; f < WINDOW; f++) {
        if (series[f].count[b] !== 64) { ok = false; break; }
        s += series[f].sum[b] / 64;
      }
      if (ok) { steady[b] = s / (WINDOW - STEADY_FROM); valid[b] = 1; }
    }
    const error = (blk) => {
      let diff = 0, weight = 0;
      for (let b = 0; b < n; b++) {
        if (!valid[b] || blk.count[b] !== 64) continue;
        diff += Math.abs(blk.sum[b] / 64 - steady[b]);
        weight += steady[b];
      }
      return diff / Math.max(weight, 1e-9);
    };
    const curve = series.map(error);
    const change = error(before);
    let recovery = null;
    const limit = TOLERANCE * change + 2 * (curve.slice(STEADY_FROM).reduce((a, b) => a + b, 0) / (WINDOW - STEADY_FROM));
    for (let f = 0; f < STEADY_FROM; f++) {
      if (curve.slice(f, STEADY_FROM).every((e) => e <= limit)) { recovery = f + 1; break; }
    }
    const summary = {
      jump: "sun elevation -30 deg (towards +x) in one frame",
      // Fraction of the jump still present at frame 30 (1 = no response, 0 = recovered).
      residualAt30: Number((curve[29] / Math.max(change, 1e-9)).toFixed(4)), tolerance: TOLERANCE, targetFrames: TARGET_FRAMES,
      changeBeforeJump: Number(change.toFixed(4)), recoveryFrames: recovery,
      firstResponseFrames: curve.findIndex((e) => e <= 0.9 * change) + 1 || null,
      targetMet: recovery !== null && recovery <= TARGET_FRAMES, regressionFrames: REGRESSION_FRAMES,
      errorAt: Object.fromEntries([1, 4, 8, 16, 24, 30, 45, 60, 90, 120].map((f) => [f, Number(curve[f - 1].toFixed(4))])),
      steadyNoise: Number((curve.slice(STEADY_FROM).reduce((a, b) => a + b, 0) / (WINDOW - STEADY_FROM)).toFixed(4)),
      evidence: renderer.globalIlluminationEvidence(scene), errors
    };
    const failures = [];
    if (errors.length) failures.push(`GPU errors: ${errors.join("; ")}`);
    if (!(change > 0.05)) {
      const covered = before.count.reduce((a, b) => a + b, 0);
      failures.push(`the sun jump changes D by only ${change.toFixed(3)}: fixture does not test recovery ` +
        `(steady blocks ${valid.reduce((a, b) => a + b, 0)}/${n}, covered tiles before ${covered}/${n * 64}, ` +
        `last ${series.at(-1).count.reduce((a, b) => a + b, 0)}; evidence ${JSON.stringify(renderer.globalIlluminationEvidence(scene))})`);
    }
    const firstResponse = curve.findIndex((e) => e <= 0.9 * change);
    if (!(firstResponse >= 0 && firstResponse < FIRST_RESPONSE_FRAMES)) {
      failures.push(`D shows no first response within ${FIRST_RESPONSE_FRAMES} frames (0.5 s): ${firstResponse + 1}`);
    }
    if (!(recovery !== null && recovery <= REGRESSION_FRAMES)) failures.push(`D recovers within ${REGRESSION_FRAMES} frames (${recovery}; target ${TARGET_FRAMES})`);
    if (failures.length) {
      const failure = new Error(`GI light change failed:\n- ${failures.join("\n- ")}`);
      failure.oracleSummary = summary;
      throw failure;
    }
    return summary;
  } finally {
    try {
      await renderer.releaseScene(scene);
    } catch (error) {
      console.warn("GI light change teardown", String(error?.stack ?? error));
    }
    renderer.destroy();
  }
}

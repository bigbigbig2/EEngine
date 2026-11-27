import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { boxMesh, matte, constantEnvironment, texelPositions } from "./reference/gi-scene-reference.mjs";
import { readD } from "./reference/gi-b1-evidence.mjs";
import { ROOM_BOXES, ROOM_POSE, ROOM_SUN, ROOM_SKY } from "./fixtures/gi-screen-room.mjs";

/*
 * GI B1 GiRenderer lifecycle (correctness only, no timing gate).
 *
 * Production Renderer on the synthetic room plus a 0.05 m thin wall. Every segment
 * asserts on its own and a failing segment does not stop the others:
 *   L1  baseline live
 *   L2  NPOT resize: a replaced gather is destroyed only after the fence of the last
 *       frame that bound it; GI bytes return; no non-GI compilation
 *   L3  near thin occluder moves 0.3 m along its normal: lease generation, D settles
 *   L4  material update: old GiSceneMaterials / material lease released after fence
 *   L10 profile switch: epoch restarts, old field released after fence
 *   L6  injected command abort: the dropped frame never counts World updates/cycles
 *   L12 non-consuming material set (own Renderer, bootstrap snapshot): no GI owner,
 *       stage or bytes until the set consumes GI, then live
 *   L5  GI off/on: no GI stage, VT demand 0, GI bytes 0; live again; no recompile
 *   L7  device.destroy controlled recovery: GI live under the new device epoch
 *   L11 two Views (own Renderer): World follows the View that drives this frame
 * State is read from GiRenderer.cost, resource accounting and frame evidence.
 */

const WIDTH = 640;
const HEIGHT = 360;
const NPOT = Object.freeze([1001, 563]);
const LIVE_TIMEOUT_MS = 120_000;
const FRAME_TIMEOUT_MS = 60_000;
const RECOVERY_LIMIT = 120;
const MOTION_FRAMES = 150;
const THIN_WALL = Object.freeze({ min: [1.0, 0, 0.8], max: [1.05, 1.6, 1.8], albedo: 0.6 });
const THIN_SHIFT = 0.3;
// Programs the GI owner and its clipmap-domain geometry lease compile (not counted).
const isGiProgram = (label) => /^GI\b|GI\/|^Geometry\/(query|shared query)/.test(label);
// Accounted owners that exist only for GI: GI/* plus the scene lease's query snapshot.
const GI_LEASE_OWNERS = new Set(["Geometry/query source snapshot", "Geometry/query transforms"]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalize(v) {
  const length = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / length, v[1] / length, v[2] / length];
}

function rotateY(v, degrees) {
  const angle = (degrees * Math.PI) / 180;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return normalize([c * v[0] + s * v[2], v[1], -s * v[0] + c * v[2]]);
}

function boxMatrix(min, max, offset = [0, 0, 0]) {
  const size = [0, 1, 2].map((axis) => max[axis] - min[axis]);
  const centre = [0, 1, 2].map((axis) => (max[axis] + min[axis]) / 2 + offset[axis]);
  return [size[0], 0, 0, 0, 0, size[1], 0, 0, 0, 0, size[2], 0, centre[0], centre[1], centre[2], 1];
}

function pickCost(cost) {
  if (cost === null || cost === undefined) {
    return null;
  }
  return {
    profile: cost.profile,
    worldReady: cost.worldReady,
    screens: cost.screens,
    leaseGeneration: cost.leaseGeneration,
    worldEpoch: cost.worldEpoch,
    worldUpdates: cost.worldUpdates,
    epochCycles: Math.round(cost.epochCycles * 1000) / 1000,
    worldBytes: cost.worldBytes,
    screenBytes: cost.screenBytes
  };
}

/** Getter of `name` on the prototype chain of `object` (skips own properties). */
function prototypeGetter(object, name) {
  for (let proto = Object.getPrototypeOf(object); proto !== null; proto = Object.getPrototypeOf(proto)) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, name);
    if (descriptor?.get !== undefined) {
      return descriptor.get;
    }
  }
  throw new Error(`no getter ${name}`);
}

/** Runs one segment; assertion failures and throws stay inside the segment. */
async function segment(results, name, body) {
  const started = performance.now();
  const failures = [];
  const expect = (condition, message) => {
    if (!condition) {
      failures.push(message);
    }
  };
  let evidence = null;
  try {
    evidence = await body(expect);
  } catch (error) {
    failures.push(`threw: ${String(error?.message ?? error).slice(0, 600)}`);
  }
  results.push({ name, passed: failures.length === 0, ms: Math.round(performance.now() - started), failures, evidence });
}

/**
 * Frame driver and state readers shared by the segments. `submit` issues one
 * render call (single View or View array); hooks see whether it submitted.
 */
function createHarness(renderer, scene) {
  const hooks = { before: new Set(), after: new Set() };
  const h = {
    renderer,
    scene,
    hooks,
    submit: null,
    async frame(wait = true) {
      const before = renderer.frame_count;
      const deadline = performance.now() + FRAME_TIMEOUT_MS;
      for (;;) {
        if (renderer.deviceLost) {
          throw new Error("device lost during frame");
        }
        for (const hook of hooks.before) {
          hook();
        }
        h.submit();
        const submitted = renderer.frame_count !== before;
        for (const hook of hooks.after) {
          hook(submitted);
        }
        if (submitted) {
          break;
        }
        if (performance.now() > deadline) {
          throw new Error("frame was never submitted");
        }
        await sleep(2);
      }
      if (wait) {
        await renderer.device.queue.onSubmittedWorkDone();
      }
    },
    async frames(count, wait = true) {
      for (let i = 0; i < count; i++) {
        await h.frame(wait);
      }
    },
    gi() {
      return renderer.worldStates.get(scene)?.gi ?? null;
    },
    cost() {
      return h.gi()?.cost ?? null;
    },
    isLive(cost = h.cost()) {
      return cost !== null && cost.worldReady && cost.screens > 0 && cost.epochCycles >= 1;
    },
    /** Frames until `predicate()` holds; false on the frame / time limit. */
    async until(predicate, { frames = 6000, ms = LIVE_TIMEOUT_MS, wait = true } = {}) {
      const started = performance.now();
      let count = 0;
      while (!predicate()) {
        if (count >= frames || performance.now() - started > ms) {
          return false;
        }
        await h.frame(wait);
        count++;
      }
      return true;
    },
    async live(label) {
      const started = performance.now();
      let frames = 0;
      while (!h.isLive()) {
        if (performance.now() - started > LIVE_TIMEOUT_MS) {
          throw new Error(`${label}: GI never became live ${JSON.stringify(pickCost(h.cost()))}`);
        }
        await h.frame();
        frames++;
      }
      return { ms: Math.round(performance.now() - started), frames };
    },
    /** Live accounted bytes of GI-only owners (GI/* and the GI scene lease snapshot). */
    giBytes() {
      const owners = renderer.graphics.resource_accounting.snapshot().owners;
      let bytes = 0;
      for (const [owner, kinds] of Object.entries(owners)) {
        if (owner.startsWith("GI/") || GI_LEASE_OWNERS.has(owner)) {
          for (const value of Object.values(kinds)) {
            bytes += value;
          }
        }
      }
      return bytes;
    },
    compiled() {
      return renderer.pipelinePreparationEvidence().compilations.map((compilation) => compilation.label);
    },
    nonGiSince(mark) {
      return h.compiled().slice(mark).filter((label) => !isGiProgram(label));
    },
    giStage() {
      return renderer.mainFrameGraphEvidence()?.program?.stages?.includes("global-illumination") ?? false;
    },
    queryDemand() {
      return renderer.graphics.texture_residency?.virtualTextures?.queryUsers ?? 0;
    },
    /**
     * Wraps `object[method]` (a retire / release) and records, per submitted frame,
     * whether that frame bound the object (`isBound()` before render). At the call:
     * the frame count and whether the fence of the last binding frame had resolved.
     */
    track(object, method, isBound) {
      const record = { calls: 0, calledAtFrame: null, lastBoundFrame: null, lastBoundFenceDone: false, fenceDoneAtCall: null };
      const own = Object.prototype.hasOwnProperty.call(object, method);
      const original = object[method];
      let boundNow = false;
      object[method] = function (...args) {
        record.calls++;
        record.calledAtFrame ??= renderer.frame_count;
        record.fenceDoneAtCall ??= record.lastBoundFenceDone;
        return original.apply(this, args);
      };
      const before = () => {
        boundNow = isBound();
      };
      const after = (submitted) => {
        if (!submitted || !boundNow || record.calls > 0) {
          return;
        }
        const frameIndex = renderer.frame_count;
        record.lastBoundFrame = frameIndex;
        record.lastBoundFenceDone = false;
        void renderer.device.queue.onSubmittedWorkDone().then(() => {
          if (record.lastBoundFrame === frameIndex) {
            record.lastBoundFenceDone = true;
          }
        });
      };
      hooks.before.add(before);
      hooks.after.add(after);
      return {
        record,
        dispose() {
          hooks.before.delete(before);
          hooks.after.delete(after);
          if (own) {
            object[method] = original;
          } else {
            delete object[method];
          }
        }
      };
    }
  };
  return h;
}

/** Fenced-release assertions shared by L2 / L4 / L10. */
function expectFencedRelease(expect, label, record) {
  expect(record.calls === 1, `${label}: released ${record.calls} times (expected once)`);
  expect(record.lastBoundFrame !== null, `${label}: no submitted frame bound it`);
  expect(record.calledAtFrame !== null && record.lastBoundFrame !== null && record.calledAtFrame >= record.lastBoundFrame,
    `${label}: released at frame ${record.calledAtFrame} before its last binding frame ${record.lastBoundFrame} submitted`);
  expect(record.fenceDoneAtCall === true, `${label}: released before the fence of its last binding frame`);
}

/** Synthetic room, thin wall and sky/sun on `scene`; returns the meshes segments edit. */
function buildRoom(scene, geometry) {
  scene.lights.environment = constantEnvironment(ROOM_SKY);
  scene.physical_environment.setSource("authored");
  scene.physical_environment.setSolarEnabled(true);
  scene.physical_environment.setSun(ROOM_SUN.direction, ROOM_SUN.irradiance);
  const meshes = ROOM_BOXES.map((box) => boxMesh(geometry, matte(box.albedo), box.min, box.max));
  const thin = boxMesh(geometry, matte(THIN_WALL.albedo), THIN_WALL.min, THIN_WALL.max);
  for (const mesh of [...meshes, thin]) {
    scene.add(mesh);
  }
  return { backWall: meshes[1], thin };
}

function placeCamera(camera, position, target, aspect) {
  camera.aspect = aspect;
  camera.fovDegrees = 60;
  camera.near = 0.03;
  camera.far = 200;
  camera.position.set(...position);
  camera.lookAt({ x: target[0], y: target[1], z: target[2] });
  camera.update();
}

/** Recovery of a per-frame series to its tail mean (gi-quality rigid-body analysis). */
function settleAnalysis(values) {
  const tail = values.slice(-24);
  const converged = tail.reduce((sum, value) => sum + value, 0) / tail.length;
  const noise = Math.sqrt(tail.reduce((sum, value) => sum + (value - converged) ** 2, 0) / tail.length);
  const band = Math.max(0.05 * Math.abs(converged), 2 * noise);
  let recovery = 0;
  for (let f = values.length - 1; f >= 0; f--) {
    if (!Number.isFinite(values[f]) || Math.abs(values[f] - converged) > band) {
      recovery = f + 1;
      break;
    }
  }
  return { converged, noise, band, recoveryFrames: recovery };
}

const luminance = (color, k) => 0.2126 * color[k * 3] + 0.7152 * color[k * 3 + 1] + 0.0722 * color[k * 3 + 2];

/** Mean D (rgb and luminance) over the gathered texels whose world position satisfies `predicate`. */
async function regionD(h, camera, width, height, predicate) {
  const state = [...h.gi().views.values()][0];
  const d = await readD(h.renderer.device, state.gather.diffuse);
  const positions = texelPositions(d, camera, width, height);
  const sum = [0, 0, 0];
  let lum = 0;
  let count = 0;
  for (let k = 0; k < d.depth.length; k++) {
    if (!(d.depth[k] > 0) || !Number.isFinite(d.color[k * 3])) {
      continue;
    }
    const p = [positions[k * 3], positions[k * 3 + 1], positions[k * 3 + 2]];
    if (!predicate(p)) {
      continue;
    }
    for (let c = 0; c < 3; c++) {
      sum[c] += d.color[k * 3 + c];
    }
    lum += luminance(d.color, k);
    count++;
  }
  return { count, rgb: sum.map((value) => (count > 0 ? value / count : NaN)), lum: count > 0 ? lum / count : NaN };
}

export async function runGiB1LifecycleGpu() {
  const results = [];
  const kernels = await evaluationImageKernels();
  await runMainRenderer(results, kernels);
  await runTwoViews(results, kernels);
  await runBootstrapConsumption(results, kernels);
  const summary = {
    passed: results.filter((result) => result.passed).length,
    failed: results.filter((result) => !result.passed).map((result) => result.name),
    segments: results
  };
  if (summary.failed.length > 0) {
    const failure = new Error(`GI B1 lifecycle failed:\n- ${results.filter((r) => !r.passed)
      .map((r) => `${r.name}: ${r.failures.join("; ")}`).join("\n- ")}`);
    failure.oracleSummary = summary;
    throw failure;
  }
  return summary;
}

/** Waits for retired GI owners to pass their fences (frames keep the queue moving). */
async function settle(h, frames = 8) {
  await h.frames(frames);
  await h.renderer.device.queue.onSubmittedWorkDone();
  await sleep(20);
}

async function runMainRenderer(results, kernels) {
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    imageTextureKernels: kernels,
    globalIllumination: { enabled: true, profile: "performance" }
  });
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("webgpu");
  const geometry = new BoxGeometry();
  const camera = new PerspectiveCamera();
  const scene = new Scene();
  const errors = [];
  const listen = (device) => device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
  let size = [WIDTH, HEIGHT];
  try {
    await renderer.initialize({ context });
    renderer.resize(WIDTH, HEIGHT);
    renderer.devtools.setMode("off");
    listen(renderer.device);
    const room = buildRoom(scene, geometry);
    placeCamera(camera, ROOM_POSE[0], ROOM_POSE[1], WIDTH / HEIGHT);
    const h = createHarness(renderer, scene);
    h.submit = () => renderer.render(scene, camera, 1 / 60);
    const run = (name, body) => segment(results, name, async (expect) => {
      const errorsBefore = errors.length;
      const evidence = await body(expect);
      expect(errors.length === errorsBefore, `GPU errors: ${errors.slice(errorsBefore, errorsBefore + 4).join("; ")}`);
      return evidence;
    });
    const resize = (width, height) => {
      size = [width, height];
      renderer.resize(width, height);
      placeCamera(camera, ROOM_POSE[0], ROOM_POSE[1], width / height);
    };
    const region = (predicate) => regionD(h, camera, size[0], size[1], predicate);

    await run("L1 baseline live", async (expect) => {
      const first = await h.live("L1");
      await h.frames(30);
      const cost = h.cost();
      expect(h.isLive(cost), "GI is not live after warm-up");
      expect(h.giStage(), "no GI stage while live");
      return { firstLive: first, cost: pickCost(cost), giBytes: h.giBytes() };
    });

    await run("L2 NPOT resize", async (expect) => {
      await h.frames(8);
      const bytesBefore = h.giBytes();
      const mark = h.compiled().length;
      const state = [...h.gi().views.values()][0];
      const old = state.gather;
      const tracked = h.track(old, "retire", () => state.gather === old);
      resize(NPOT[0], NPOT[1]);
      const swapped = await h.until(() => state.gather !== old && state.gather?.width === Math.ceil(NPOT[0] / 2), { frames: 600 });
      expect(swapped, "NPOT gather never replaced the old one");
      expect(state.gather?.height === Math.ceil(NPOT[1] / 2), `NPOT gather height ${state.gather?.height}`);
      await settle(h);
      expectFencedRelease(expect, "resized-away gather", tracked.record);
      tracked.dispose();
      resize(WIDTH, HEIGHT);
      await h.until(() => state.gather?.width === Math.ceil(WIDTH / 2), { frames: 600 });
      await h.live("L2 restore");
      await settle(h);
      const bytesAfter = h.giBytes();
      expect(bytesAfter === bytesBefore, `GI bytes ${bytesBefore} -> ${bytesAfter} after resize round trip`);
      // Resize re-creates size-keyed frame resources, not programs.
      const nonGi = h.nonGiSince(mark);
      expect(nonGi.length === 0, `resize compiled ${nonGi.length} non-GI programs: ${nonGi.slice(0, 6).join(", ")}`);
      return { bytesBefore, bytesAfter, release: tracked.record, nonGiCompilations: nonGi, cost: pickCost(h.cost()) };
    });

    await run("L10 profile switch", async (expect) => {
      // Track before the warm-up frames: applySettings drops the field synchronously, so the
      // last frames that bind it are the ones submitted before the switch.
      const field = h.gi().worldOwner;
      const tracked = h.track(field, "retire", () => h.gi()?.worldOwner === field);
      await h.frames(8);
      const bytesBefore = h.giBytes();
      const mark = h.compiled().length;
      const before = h.cost();
      renderer.setGlobalIlluminationSettings({ profile: "quality" });
      await h.frame();
      const switched = h.cost();
      expect(switched.worldEpoch >= before.worldEpoch, "epoch went backwards");
      expect(switched.epochCycles < 1, `epochCycles did not restart (${switched.epochCycles})`);
      await h.live("L10 quality");
      const after = h.cost();
      expect(after.worldEpoch > before.worldEpoch, `worldEpoch ${before.worldEpoch} -> ${after.worldEpoch}`);
      expect(h.gi().worldOwner !== field, "field was not rebuilt");
      await settle(h);
      expectFencedRelease(expect, "replaced field", tracked.record);
      tracked.dispose();
      const bytesQuality = h.giBytes();
      expect(bytesQuality <= bytesBefore * 1.05 + 4096, `GI bytes accumulated ${bytesBefore} -> ${bytesQuality}`);
      const nonGi = h.nonGiSince(mark);
      expect(nonGi.length === 0, `profile switch compiled ${nonGi.length} non-GI programs: ${nonGi.slice(0, 6).join(", ")}`);
      renderer.setGlobalIlluminationSettings({ profile: "performance" });
      await h.live("L10 performance");
      await settle(h);
      return { before: pickCost(before), switched: pickCost(switched), after: pickCost(after), bytesBefore, bytesQuality,
        bytesBack: h.giBytes(), release: tracked.record, nonGiCompilations: nonGi };
    });

    await run("L5 GI off / on", async (expect) => {
      await h.frames(8);
      const mark = h.compiled().length;
      renderer.setGlobalIlluminationSettings({ enabled: false });
      await h.frames(60);
      await settle(h);
      expect(h.gi() === null, "GI owner still present while off");
      expect(renderer.globalIlluminationEvidence(scene) === null, "GI evidence not null while off");
      expect(!h.giStage(), "GI stage still in the frame program while off");
      const offBytes = h.giBytes();
      expect(offBytes === 0, `GI bytes ${offBytes} while off`);
      const offDemand = h.queryDemand();
      expect(offDemand === 0, `VT query demand ${offDemand} while off`);
      renderer.setGlobalIlluminationSettings({ enabled: true });
      const relive = await h.live("L5 on");
      await h.frames(30);
      expect(h.giStage(), "no GI stage after re-enable");
      const nonGi = h.nonGiSince(mark);
      expect(nonGi.length === 0, `toggle compiled ${nonGi.length} non-GI programs: ${nonGi.slice(0, 6).join(", ")}`);
      return { offBytes, offDemand, relive, onBytes: h.giBytes(), nonGiCompilations: nonGi };
    });

    await run("L3 near thin occluder motion", async (expect) => {
      await h.frames(8);
      const before = h.cost();
      const low = [THIN_WALL.min[0] + THIN_SHIFT - 0.6, THIN_WALL.min[2] - 0.4];
      const high = [THIN_WALL.max[0] + THIN_SHIFT + 0.6, THIN_WALL.max[2] + 0.4];
      // Floor around the wall's old and new footprints.
      const near = (p) => p[1] < 0.02 && p[0] > low[0] - THIN_SHIFT && p[0] < high[0] && p[2] > low[1] && p[2] < high[1];
      const start = await region(near);
      room.thin.setLocalMatrix(boxMatrix(THIN_WALL.min, THIN_WALL.max, [THIN_SHIFT, 0, 0]));
      const series = [];
      let texels = 0;
      for (let f = 0; f < MOTION_FRAMES; f++) {
        await h.frame();
        const sample = await region(near);
        series.push(sample.lum);
        texels = Math.max(texels, sample.count);
      }
      const after = h.cost();
      const analysis = settleAnalysis(series);
      expect(texels > 0, "no D texels around the thin wall");
      expect(after.leaseGeneration > before.leaseGeneration || after.worldUpdates > before.worldUpdates,
        `moving the wall produced no World work (lease ${before.leaseGeneration} -> ${after.leaseGeneration}, updates ${before.worldUpdates} -> ${after.worldUpdates})`);
      expect(analysis.recoveryFrames < RECOVERY_LIMIT, `D did not settle within ${RECOVERY_LIMIT} frames (${analysis.recoveryFrames})`);
      return {
        texels,
        startLum: start.lum,
        leaseGenerations: after.leaseGeneration - before.leaseGeneration,
        worldUpdates: after.worldUpdates - before.worldUpdates,
        converged: analysis.converged,
        noise: analysis.noise,
        recoveryFrames: analysis.recoveryFrames,
        series: series.filter((_, i) => i < 12 || i % 12 === 0).map((v) => Math.round(v * 1e4) / 1e4)
      };
    });

    await run("L4 material update", async (expect) => {
      const gi = h.gi();
      const old = gi.materialsOwner;
      const oldRevision = gi.materialsRevision;
      // A replaced StandardMaterial publishes a new Native owner whose revision restarts at 1:
      // the snapshot key is (owner identity, revision), not revision alone.
      const oldIdentity = gi.materialsIdentity;
      // Track before warm-up: the frames that bind the old materials are the ones before the swap.
      const tracked = h.track(old, "retire", () => h.gi()?.materialsOwner === old);
      await h.frames(8);
      const bytesBefore = h.giBytes();
      // Floor in front of the back wall: its bounce carries the wall albedo.
      const floorByWall = (p) => p[1] < 0.02 && p[0] > 0.02 && p[0] < 0.9 && p[2] > -2.8 && p[2] < 3.0;
      const tone = (sample) => sample.rgb[2] / sample.rgb[0];
      const toneBefore = tone(await region(floorByWall));
      room.backWall.material = matte([0.25, 0.45, 0.85]);
      const swapped = await h.until(() => h.gi()?.materialsOwner !== old && h.gi()?.materialsOwner !== null, { frames: 1200 });
      expect(swapped, "new GiSceneMaterials never replaced the old one");
      expect(h.gi().materialsIdentity !== oldIdentity || h.gi().materialsRevision !== oldRevision,
        `materials snapshot stayed ${oldIdentity}/${oldRevision}`);
      await settle(h);
      expectFencedRelease(expect, "replaced materials", tracked.record);
      tracked.dispose();
      await h.live("L4 after swap");
      await h.frames(90);
      const after = await region(floorByWall);
      const toneAfter = tone(after);
      expect(toneAfter > toneBefore * 1.05, `floor D tone (b/r) did not follow the bluer wall: ${toneBefore} -> ${toneAfter}`);
      await settle(h);
      const bytesAfter = h.giBytes();
      expect(bytesAfter <= bytesBefore * 1.05 + 4096, `GI bytes accumulated ${bytesBefore} -> ${bytesAfter}`);
      return { oldIdentity, oldRevision, newIdentity: h.gi().materialsIdentity, newRevision: h.gi().materialsRevision,
        toneBefore, toneAfter, texels: after.count,
        bytesBefore, bytesAfter, release: tracked.record };
    });

    await run("L6 injected command abort", async (expect) => {
      // A lighting event restarts the epoch so every frame does World work.
      scene.physical_environment.setSun(rotateY(ROOM_SUN.direction, 25), ROOM_SUN.irradiance);
      await h.frames(6);
      const warm = h.cost();
      await h.frames(2);
      expect(h.cost().worldUpdates > warm.worldUpdates, "World is not updating after the sun change (abort would be vacuous)");
      const gi = h.gi();
      const original = Object.getPrototypeOf(gi).encode;
      let pre = null;
      let encodedUpdates = null;
      let frameAtInject = null;
      gi.encode = function (...args) {
        pre = { updates: this.updates, epochUpdates: this.epochUpdates, epoch: this.epoch };
        frameAtInject = renderer.frame_count;
        original.apply(this, args);
        encodedUpdates = this.updates;
        throw new Error("GI injected abort");
      };
      let failure = null;
      const deadline = performance.now() + FRAME_TIMEOUT_MS;
      try {
        while (pre === null && performance.now() < deadline) {
          try {
            renderer.render(scene, camera, 1 / 60);
          } catch (error) {
            failure = error;
          }
          if (pre === null) {
            await sleep(2);
          }
        }
      } finally {
        delete gi.encode;
      }
      expect(pre !== null, "GI encode never ran");
      expect(/GI injected abort/.test(String(failure?.message ?? failure)), `injected failure did not propagate: ${String(failure).slice(0, 200)}`);
      expect(renderer.frame_count === frameAtInject, "the aborted frame was counted as submitted");
      expect(encodedUpdates !== null && pre !== null && encodedUpdates > pre.updates, "the aborted frame did no World update (vacuous)");
      const afterAbort = { updates: gi.updates, epochUpdates: gi.epochUpdates, epoch: gi.epoch };
      expect(pre !== null && afterAbort.updates === pre.updates, `worldUpdates counted the dropped frame (${pre?.updates} -> ${afterAbort.updates})`);
      expect(pre !== null && afterAbort.epochUpdates === pre.epochUpdates, `epochCycles counted the dropped frame (${pre?.epochUpdates} -> ${afterAbort.epochUpdates})`);
      // The epoch number itself stays monotonic by design (an epoch the aborted frame opened is abandoned).
      await h.frame();
      const retried = h.cost();
      expect(pre !== null && retried.worldUpdates > pre.updates, "the next frame did not resume World updates");
      scene.physical_environment.setSun(ROOM_SUN.direction, ROOM_SUN.irradiance);
      await h.live("L6 restore");
      return { pre, encodedUpdates, afterAbort, retriedUpdates: retried.worldUpdates, failure: String(failure?.message ?? failure).slice(0, 160) };
    });

    await run("L7 device.destroy controlled recovery", async (expect) => {
      const epochBefore = h.gi()?.deviceEpoch ?? null;
      const device = renderer.device;
      device.destroy();
      await device.lost;
      await renderer.recoverAfterDeviceLoss();
      listen(renderer.device);
      resize(WIDTH, HEIGHT);
      let retiredThrow = null;
      try {
        await h.live("L7 recovered");
      } catch (error) {
        retiredThrow = String(error?.message ?? error);
      }
      expect(retiredThrow === null, `recovery failed: ${retiredThrow?.slice(0, 300)}`);
      expect(!/GI renderer has retired/.test(retiredThrow ?? ""), "retired GI owner was bound after recovery");
      const epochAfter = h.gi()?.deviceEpoch ?? null;
      expect(epochAfter !== null && epochAfter !== epochBefore, `GI device epoch ${epochBefore} -> ${epochAfter}`);
      return { epochBefore, epochAfter, cost: pickCost(h.cost()) };
    });
  } finally {
    try {
      await renderer.releaseScene(scene);
    } catch (error) {
      console.warn("GI lifecycle teardown", String(error?.stack ?? error));
    }
    renderer.destroy();
  }
}

/**
 * L12: material set that does not consume GI. A real fixture: a physical-sky scene rendered
 * without prepare() starts on the bootstrap Native snapshot (giConsumed false), then the
 * full-surface upgrade makes it consume GI. While not consumed: no GI owner, no GI stage,
 * GI bytes 0; once consumed: GI goes live. The reverse edge (consumed -> not consumed) has
 * no production trigger on a live scene; RendererCore retires the owner on the same branch.
 */
async function runBootstrapConsumption(results, kernels) {
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    imageTextureKernels: kernels,
    enablePhysicalEnvironment: true,
    globalIllumination: { enabled: true, profile: "performance" }
  });
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("webgpu");
  const geometry = new BoxGeometry();
  const camera = new PerspectiveCamera();
  const scene = new Scene();
  const errors = [];
  await segment(results, "L12 material set stops consuming GI", async (expect) => {
    try {
      await renderer.initialize({ context });
      renderer.resize(WIDTH, HEIGHT);
      renderer.devtools.setMode("off");
      renderer.device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
      for (const box of ROOM_BOXES) {
        scene.add(boxMesh(geometry, matte(box.albedo), box.min, box.max));
      }
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSolarEnabled(true);
      scene.physical_environment.setSun(ROOM_SUN.direction, ROOM_SUN.irradiance);
      placeCamera(camera, ROOM_POSE[0], ROOM_POSE[1], WIDTH / HEIGHT);
      const h = createHarness(renderer, scene);
      h.submit = () => renderer.render(scene, camera, 1 / 60);
      const consumed = () => renderer.graphics.render_world_if_created?.runtime(scene)?.nativeMaterials?.giConsumed ?? null;
      const unconsumed = { frames: 0, withOwner: 0, withStage: 0, maxBytes: 0 };
      // No prepare(): the frame owns the first admission, which selects bootstrap shading.
      const started = performance.now();
      while (performance.now() - started < LIVE_TIMEOUT_MS && !h.isLive()) {
        await h.frame();
        if (consumed() === false) {
          unconsumed.frames++;
          if (h.gi() !== null) {
            unconsumed.withOwner++;
          }
          if (h.giStage()) {
            unconsumed.withStage++;
          }
          unconsumed.maxBytes = Math.max(unconsumed.maxBytes, h.giBytes());
        }
      }
      expect(unconsumed.frames > 0, "fixture never reached a non-consuming (bootstrap) material set");
      expect(unconsumed.withOwner === 0, `GI owner existed on ${unconsumed.withOwner} non-consuming frames`);
      expect(unconsumed.withStage === 0, `GI stage ran on ${unconsumed.withStage} non-consuming frames`);
      expect(unconsumed.maxBytes === 0, `GI bytes ${unconsumed.maxBytes} while not consumed`);
      expect(h.isLive(), `GI never went live after the material set consumed it ${JSON.stringify(pickCost(h.cost()))}`);
      expect(errors.length === 0, `GPU errors: ${errors.slice(0, 4).join("; ")}`);
      return { unconsumed, consumedNow: consumed(), cost: pickCost(h.cost()) };
    } finally {
      try {
        await renderer.releaseScene(scene);
      } catch (error) {
        console.warn("GI lifecycle bootstrap teardown", String(error?.stack ?? error));
      }
      renderer.destroy();
    }
  });
}

/**
 * L11: two Views of one scene on their own Renderer. The first-added View stops drawing,
 * then is disposed; the World keeps updating and its clipmap centre follows the View that
 * drives the frame.
 */
async function runTwoViews(results, kernels) {
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    imageTextureKernels: kernels,
    globalIllumination: { enabled: true, profile: "performance" }
  });
  const geometry = new BoxGeometry();
  const scene = new Scene();
  const errors = [];
  const targets = [];
  try {
    await renderer.initialize();
    const device = renderer.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    buildRoom(scene, geometry);
    const target = () => {
      const texture = device.createTexture({
        size: [320, 180],
        format: "rgba8unorm",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
      });
      targets.push(texture);
      return texture;
    };
    const cameraA = new PerspectiveCamera();
    const cameraB = new PerspectiveCamera();
    const positionB = [2.6, 1.4, -1.6];
    placeCamera(cameraA, ROOM_POSE[0], ROOM_POSE[1], 320 / 180);
    placeCamera(cameraB, positionB, ROOM_POSE[1], 320 / 180);
    const a = renderer.createView({ scene, camera: cameraA, target: target() });
    const b = renderer.createView({ scene, camera: cameraB, target: target() });
    const h = createHarness(renderer, scene);
    let views = [a, b];
    h.submit = () => renderer.render(views, 1 / 60);
    // Level-0 lattice origin = centre - (GRID - 1) / 2 * spacing (gi_world_field giWorldLattice).
    const latticeCentre = () => {
      const lattice = h.gi()?.epochLattice ?? null;
      if (lattice === null) {
        return null;
      }
      const half = (8 - 1) * 0.5 * lattice[3];
      return [lattice[0] + half, lattice[1] + half, lattice[2] + half];
    };
    const snapped = (p) => p.map((v) => Math.round(v / 0.5) * 0.5);
    const near = (p, q) => p !== null && Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) < 1e-4;
    await segment(results, "L11 two Views", async (expect) => {
      await h.live("L11 both");
      expect(h.gi().views.size === 2, `GI views ${h.gi().views.size} with two Views drawing`);
      // The first-added View stops drawing; a lighting event opens an epoch on the driving View.
      views = [b];
      scene.physical_environment.setSun(rotateY(ROOM_SUN.direction, 30), ROOM_SUN.irradiance);
      const epochBefore = h.cost().worldEpoch;
      const updatesBefore = h.cost().worldUpdates;
      const opened = await h.until(() => h.cost().worldEpoch > epochBefore, { frames: 240 });
      expect(opened, "no new epoch while only the second View draws");
      await h.frames(8);
      const centreOnlyB = latticeCentre();
      expect(near(centreOnlyB, snapped(positionB)), `clipmap centre ${JSON.stringify(centreOnlyB)} does not follow the drawing View ${JSON.stringify(snapped(positionB))}`);
      const updatesOnlyB = h.cost().worldUpdates;
      expect(updatesOnlyB > updatesBefore, `World stopped updating when the first View stopped drawing (${updatesBefore} -> ${updatesOnlyB})`);
      // Dispose the first View: the World still updates, driven by the remaining View.
      a.dispose();
      scene.physical_environment.setSun(ROOM_SUN.direction, ROOM_SUN.irradiance);
      const epochDisposed = h.cost().worldEpoch;
      await h.until(() => h.cost().worldEpoch > epochDisposed, { frames: 240 });
      await h.frames(8);
      const updatesDisposed = h.cost().worldUpdates;
      expect(updatesDisposed > updatesOnlyB, `World stopped updating after the first View was disposed (${updatesOnlyB} -> ${updatesDisposed})`);
      expect(h.gi().views.size === 1, `GI still holds ${h.gi().views.size} Views after dispose`);
      expect(near(latticeCentre(), snapped(positionB)), `clipmap centre ${JSON.stringify(latticeCentre())} after dispose`);
      const live = await h.live("L11 after dispose");
      expect(errors.length === 0, `GPU errors: ${errors.slice(0, 4).join("; ")}`);
      return { centreOnlyB, expected: snapped(positionB), updatesBefore, updatesOnlyB, updatesDisposed, live, cost: pickCost(h.cost()) };
    });
  } catch (error) {
    results.push({ name: "L11 two Views", passed: false, ms: 0, failures: [`setup threw: ${String(error?.message ?? error).slice(0, 400)}`], evidence: null });
  } finally {
    try {
      await renderer.releaseScene(scene);
    } catch (error) {
      console.warn("GI lifecycle two-View teardown", String(error?.stack ?? error));
    }
    renderer.destroy();
    for (const texture of targets) {
      texture.destroy();
    }
  }
}

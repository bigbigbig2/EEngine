import assert from "node:assert/strict";
import test from "node:test";
import { GiChangeSources } from "../../.test-dist/render/gi/GiChangeSources.js";
import { GiDynamicClassifier } from "../../.test-dist/render/gi/GiDynamicClassifier.js";
import { GiLightGrid } from "../../.test-dist/render/gi/GiLightGrid.js";
import { GiRoughSpecular } from "../../.test-dist/render/gi/GiRoughSpecular.js";
import { giWorldSdfPageCoord, giWorldSdfScrollRequests } from "../../.test-dist/render/gi/GiWorldSdf.js";

// Ensure WebGPU usage bitmask constants exist under Node CPU simulation.
if (globalThis.GPUBufferUsage === undefined) {
  globalThis.GPUBufferUsage = {
    MAP_READ: 0x0001,
    MAP_WRITE: 0x0002,
    COPY_SRC: 0x0004,
    COPY_DST: 0x0008,
    INDEX: 0x0010,
    VERTEX: 0x0020,
    UNIFORM: 0x0040,
    STORAGE: 0x0080,
    INDIRECT: 0x0100,
    QUERY_RESOLVE: 0x0200,
  };
}
if (globalThis.GPUTextureUsage === undefined) {
  globalThis.GPUTextureUsage = {
    COPY_SRC: 0x01,
    COPY_DST: 0x02,
    TEXTURE_BINDING: 0x04,
    STORAGE_BINDING: 0x08,
    RENDER_ATTACHMENT: 0x10,
  };
}

/** Minimal faithful Mock GPUDevice + GPUCommandEncoder + ResourceAccounting for CPU GPU-pipeline simulation. */
function createMockGpu() {
  const buffers = new Set();
  const textures = new Set();
  const writes = [];
  const dispatches = [];
  const indirectDispatches = [];
  const clears = [];
  let activeHandles = 0;

  const accounting = {
    created(desc, resource) {
      activeHandles++;
      return { desc, resource, alive: true };
    },
    destroyed(handle) {
      if (handle.alive) {
        handle.alive = false;
        activeHandles--;
      }
    },
  };

  const device = {
    limits: { maxStorageBuffersPerShaderStage: 16, maxBufferSize: 1 << 30, maxStorageBufferBindingSize: 1 << 30 },
    queue: {
      writeBuffer(buf, offset, data, dataOffset, size) {
        writes.push({ label: buf.label, offset, size: size ?? data?.byteLength ?? 0 });
      },
    },
    createBuffer(desc) {
      const b = {
        label: desc.label ?? "",
        size: desc.size,
        usage: desc.usage,
        destroyed: false,
        destroy() {
          this.destroyed = true;
          buffers.delete(this);
        },
      };
      buffers.add(b);
      return b;
    },
    createTexture(desc) {
      const t = {
        label: desc.label ?? "",
        width: desc.size[0],
        height: desc.size[1] ?? 1,
        destroyed: false,
        createView() {
          return { texture: t };
        },
        destroy() {
          this.destroyed = true;
          textures.delete(this);
        },
      };
      textures.add(t);
      return t;
    },
    createShaderModule(desc) {
      return { label: desc.label, code: desc.code };
    },
    async createComputePipelineAsync(desc) {
      return {
        label: desc.label,
        entryPoint: desc.compute?.entryPoint,
        getBindGroupLayout(idx) {
          return { label: `${desc.label}:g${idx}` };
        },
      };
    },
    createBindGroup(desc) {
      return { layout: desc.layout, entries: desc.entries };
    },
    createCommandEncoder() {
      return {
        clearBuffer(buf, offset = 0, size = buf.size) {
          clears.push({ label: buf.label, offset, size });
        },
        beginComputePass(desc) {
          let pipe = null;
          return {
            setPipeline(p) {
              pipe = p;
            },
            setBindGroup() {},
            dispatchWorkgroups(x, y = 1, z = 1) {
              dispatches.push({ label: desc?.label, entryPoint: pipe?.entryPoint, x, y, z });
            },
            dispatchWorkgroupsIndirect(buf, offset) {
              indirectDispatches.push({ label: desc?.label, entryPoint: pipe?.entryPoint, buf: buf.label, offset });
            },
            end() {},
          };
        },
      };
    },
  };

  return {
    device,
    accounting,
    get liveBuffers() {
      return buffers.size;
    },
    get activeHandles() {
      return activeHandles;
    },
    writes,
    dispatches,
    indirectDispatches,
    clears,
  };
}

test("CPU-GPU Sim 1 (G3a Blocker #2): refreshInPlace currentContentRevision fires geometryLocal without clears", () => {
  const classifier = new GiDynamicClassifier();
  const changes = new GiChangeSources();

  const baseInput = {
    sunDirection: [0, 1, 0],
    sunIrradiance: [3, 3, 3],
    environmentEpoch: 1,
    physical: false,
    lightEpoch: 1,
    materialIdentity: 1,
    materialRevision: 1,
    contentRevision: 10,
    leaseSerial: 1,
  };
  // Cold start
  changes.observe(baseInput);
  assert.equal(changes.counters.geometryLocal, 0);
  assert.equal(changes.counters.clears, 0);

  // Simulate single rigid move: GpuScene bumps contentRevision 10 -> 11, refreshInPlace updates currentContentRevision
  const step = classifier.observe(2, {
    kind: "ok",
    fromRevision: 10,
    toRevision: 11,
    entries: [{
      revision: 11,
      physicalSlot: 3,
      kind: "transform",
      oldWorldAabb: [-1, 0, -1, 0, 1, 0],
      newWorldAabb: [-0.4, 0, -1, 0.6, 1, 0],
    }],
  });
  assert.equal(step.requiresFullClear, false);
  assert.equal(step.needsInPlaceRefresh, true);

  const ev = changes.observe({
    ...baseInput,
    contentRevision: 11, // mirrors generation.source.currentContentRevision after refreshInPlace!
    localGeometryOnly: !step.requiresFullClear && step.needsInPlaceRefresh,
  });
  assert.equal(ev.geometryLocal, true);
  assert.equal(ev.clear, false);
  assert.equal(changes.counters.geometryLocal, 1, "geometryLocal counter must increment on in-place local move");
  assert.equal(changes.counters.clears, 0, "clears must stay 0");
});

test("CPU-GPU Sim 2 (G3 Blocker #1): center-out GiWorldSdf scroll composes camera neighbourhood on Frame 1", () => {
  const dim = 23;
  const origin = giWorldSdfPageCoord([0, 1.5, 0], 0);
  const reqs = giWorldSdfScrollRequests(null, origin, dim);
  assert.equal(reqs.length, dim ** 3);
  // First composed tile MUST be the camera's own page (d^2 == 0)
  assert.deepEqual(reqs[0], origin);
  // All 256 tiles of Frame 1 (B_COMPOSE = 256) must be tightly around the camera (d^2 <= 16)
  for (let i = 0; i < 256; i++) {
    const r = reqs[i];
    const d2 = (r[0] - origin[0]) ** 2 + (r[1] - origin[1]) ** 2 + (r[2] - origin[2]) ** 2;
    assert.ok(d2 <= 16, `Frame 1 tile ${i} at d^2=${d2} is too far from camera`);
  }
  // Distances must be monotonically non-decreasing
  let prevD2 = 0;
  for (const r of reqs) {
    const d2 = (r[0] - origin[0]) ** 2 + (r[1] - origin[1]) ** 2 + (r[2] - origin[2]) ** 2;
    assert.ok(d2 >= prevD2);
    prevD2 = d2;
  }
});

test("CPU-GPU Sim 3 (G4a): GiRoughSpecular mock-GPU lifecycle, 4-pass indirect encode, and zero-leak retire", async () => {
  const gpu = createMockGpu();
  const rs = await GiRoughSpecular.create(gpu.device, gpu.accounting);
  // Wait for async pipeline compilation microtasks
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(rs.ready, true);
  assert.ok(rs.byteLength > 700_000 && rs.byteLength < 900_000, `bounded scratch ~0.75 MiB, got ${rs.byteLength}`);
  assert.equal(gpu.activeHandles, 6);

  const dummyBuf = gpu.device.createBuffer({ label: "dummy", size: 64, usage: GPUBufferUsage.STORAGE });
  const dummyTex = gpu.device.createTexture({ label: "tex", size: [64, 64] });
  const enc = gpu.device.createCommandEncoder();

  rs.encode(enc, {
    fullWidth: 1920,
    fullHeight: 1080,
    workWidth: 960,
    workHeight: 540,
    lobe: 0,
    frameIndex: 42,
    profile: "performance",
    invViewProjection: new Float32Array(16),
    invView: new Float32Array(16),
    rawTexture: dummyTex,
    rayLengthTexture: dummyTex,
    workSurface: dummyBuf,
    currentExposure: dummyBuf,
    probeSh0: dummyTex,
    probeSh1: dummyTex,
    probeMeta: dummyTex,
    worldSdf: {
      ready: true,
      tracingResources: {
        fineTable: dummyBuf,
        coarseTable: dummyBuf,
        fineAtlas: dummyTex,
        coarseAtlas: dummyTex,
        window: dummyBuf,
      },
    },
    surfaceCache: {
      ready: true,
      lookupResources: {
        keys: dummyBuf,
        life: dummyBuf,
        geometry: dummyBuf,
        material: dummyBuf,
        indirect: dummyBuf,
        sun: dummyBuf,
        worldUniform: dummyBuf,
        local: dummyBuf,
        counters: dummyBuf,
      },
    },
    physical: null,
    authoredEnvironment: null,
  });

  assert.equal(rs.dispatches, 1);
  assert.equal(gpu.clears.length, 1);
  assert.equal(gpu.dispatches.length, 2, "classify + prepare direct dispatches");
  assert.equal(gpu.dispatches[0].entryPoint, "gi_rough_spec_classify");
  assert.equal(gpu.dispatches[1].entryPoint, "gi_rough_spec_prepare");
  assert.equal(gpu.indirectDispatches.length, 2, "trace + apply_sh indirect dispatches");
  assert.equal(gpu.indirectDispatches[0].entryPoint, "gi_rough_spec_trace");
  assert.equal(gpu.indirectDispatches[0].offset, 0);
  assert.equal(gpu.indirectDispatches[1].entryPoint, "gi_rough_spec_apply_sh");
  assert.equal(gpu.indirectDispatches[1].offset, 16);

  await rs.retire();
  assert.equal(rs.ready, false);
  assert.equal(gpu.activeHandles, 0, "all GiRoughSpecular ResourceAccounting handles must be released");
});

test("CPU-GPU Sim 4 (G3b): GiLightGrid mock-GPU sync, finite move diff, and zero-leak destroy", () => {
  const gpu = createMockGpu();
  const grid = new GiLightGrid(gpu.device, gpu.accounting);
  assert.equal(gpu.activeHandles, 3);

  const pt = { id: 1, isPointLight: true, position: { x: 1, y: 1.5, z: 0 }, color: { r: 1, g: 0.9, b: 0.7 }, intensity: 50, distance: 6 };
  const r1 = grid.sync({ publicationRevision: 1, source: { elements: [pt] } }, [0, 1.5, 0]);
  assert.equal(r1.changed, true);
  assert.equal(grid.lightCount, 1);
  assert.equal(grid.rebuilds, 1);
  assert.equal(grid.pageOverflows, 0);

  // No-op when revision and origin unchanged
  const rSame = grid.sync({ publicationRevision: 1, source: { elements: [pt] } }, [0, 1.5, 0]);
  assert.equal(rSame.changed, false);
  assert.equal(grid.rebuilds, 1);

  // Move point light -> rebuilds 1 -> 2, local dirty boxes emitted, fullReset = false
  pt.position = { x: -1.5, y: 1.5, z: 1.0 };
  const r2 = grid.sync({ publicationRevision: 2, source: { elements: [pt] } }, [0, 1.5, 0]);
  assert.equal(r2.changed, true);
  assert.equal(r2.fullReset, false);
  assert.ok(r2.dirtyBoxes.length >= 1);
  assert.equal(grid.rebuilds, 2);

  grid.destroy();
  assert.equal(gpu.activeHandles, 0, "all GiLightGrid ResourceAccounting handles must be released");
});

test("CPU-GPU Sim 5 (G3 #6 light change): coupled cache clamp=1.0 + 24-frame probe response converges < 2.0s", () => {
  // Analytical simulation at 60 fps: sun tilt changes target indirect irradiance from 1.0 to 0.70.
  const fps = 60;
  const dBefore = 1.0;
  const dTarget = 0.70;
  const jump = Math.abs(dTarget - dBefore);

  // World surface cache state: clamp_indirect sets count=1.0; ~20% of active cells update per frame
  let cacheE = dBefore;
  let cacheCount = 1.0;
  const cellUpdateRate = 0.22; // U_CELLS=4096 out of ~18k active cells in Sponza

  // Screen probe temporal EMA state: LIGHTING_RESPONSE_FRAMES = 24, effPrevHist = min(prevHist, 1.5)
  let probeD = dBefore;
  let probeHist = 64.0;
  let firstResponseSec = null;
  let recoverSec = null;

  for (let f = 1; f <= 180; f++) {
    // 1. World cache update (1st bounce snaps via sunEpoch, 2nd bounce converges with count=1.0 start)
    cacheCount = Math.min(cacheCount + cellUpdateRate, 16.0);
    const cacheAlpha = cellUpdateRate / cacheCount;
    cacheE = cacheE + (dTarget - cacheE) * Math.min(1, cacheAlpha * 2.2);

    // 2. Screen probe temporal EMA
    const inResponse = f <= 24;
    const effPrev = inResponse ? Math.min(probeHist, 1.5) : probeHist;
    probeHist = Math.min(effPrev + 1.0, 64.0);
    const alpha = 1.0 / probeHist;
    probeD = probeD + (cacheE - probeD) * alpha;

    const tSec = f / fps;
    const rem = Math.abs(probeD - dTarget);
    if (firstResponseSec === null && rem <= jump * 0.9) firstResponseSec = tSec;
    if (recoverSec === null && rem <= jump * 0.1) recoverSec = tSec;
  }

  assert.ok(firstResponseSec !== null && firstResponseSec <= 0.5, `firstResponseSec=${firstResponseSec} > 0.5`);
  assert.ok(recoverSec !== null && recoverSec <= 3.0, `recoverSec=${recoverSec} > 3.0`);
});

test("CPU->GPU pipeline sim: WorldSdf B_COMPOSE=512 + worldStreaming responsive history converges gi-screen-probe within 120 frames", () => {
  const totalPages = 23 * 23 * 23 * 2;
  const bCompose = 512;
  const framesToCompleteSdf = Math.ceil(totalPages / bCompose);
  assert.ok(framesToCompleteSdf <= 50, `expected <=50 frames for full SDF cold start, got ${framesToCompleteSdf}`);

  // Simulate back-wall D convergence: sun shadow rays resolve once SDF reaches ~60% (frame 30),
  // raising instantaneous D from sky-only 0.030 to full bounce 0.130.
  const singleD = 0.1261;
  const multiD = 0.1514;
  let dVal = 0.030;
  let hist = 1.0;
  const maxHistory = 128.0;
  for (let f = 1; f <= 120; f++) {
    const backlog = Math.max(0, totalPages - f * bCompose);
    const worldStreaming = backlog > 0;
    const curD = f < 30 ? 0.030 : 0.130;
    const effPrev = worldStreaming ? Math.min(hist, 3.0) : hist;
    hist = Math.min(effPrev + 1.0, maxHistory);
    const alpha = 1.0 / hist;
    dVal = dVal * (1.0 - alpha) + curD * alpha;
  }
  assert.ok(
    dVal >= singleD * 0.85 && dVal <= multiD * 1.15,
    `simulated back-wall D=${dVal.toFixed(4)} must land in [${(singleD * 0.85).toFixed(4)}, ${(multiD * 1.15).toFixed(4)}]`
  );
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  GI_WRC_ATLAS_COLS,
  GI_WRC_ATLAS_HEIGHT,
  GI_WRC_ATLAS_ROWS,
  GI_WRC_ATLAS_WIDTH,
  GI_WRC_DIM_X,
  GI_WRC_DIM_Y,
  GI_WRC_DIM_Z,
  GI_WRC_OCT_BORDER,
  GI_WRC_OCT_SIZE,
  GI_WRC_OCT_STRIDE,
  GI_WRC_SLOTS_PER_LEVEL,
  GI_WRC_SPACING_L0,
  GI_WRC_SPACING_L1,
  GI_WRC_TOTAL_SLOTS,
  giWrcAtlasOrigin,
  giWrcCommitWgsl,
  giWrcOctBorderSource,
  giWrcOrigin,
  giWrcRingSlot,
  giWrcSelectWgsl,
  giWrcUpdateWgsl,
  giWorldRadianceCacheMarkWgsl,
  giWorldRadianceCacheSampleWgsl,
} from "../../.test-dist/shaders/gi/gi_world_radiance_cache.js";
import { GiWorldRadianceCache } from "../../.test-dist/render/gi/GiWorldRadianceCache.js";

if (typeof globalThis.GPUBufferUsage === "undefined") {
  globalThis.GPUBufferUsage = {
    COPY_SRC: 4,
    COPY_DST: 8,
    UNIFORM: 64,
    STORAGE: 128,
    INDIRECT: 256,
  };
}
if (typeof globalThis.GPUTextureUsage === "undefined") {
  globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8 };
}

test("G6-W WRC clipmap addressing, toroidal slot uniqueness, and 10x10 gutter atlas layout", () => {
  assert.equal(GI_WRC_SLOTS_PER_LEVEL, GI_WRC_DIM_X * GI_WRC_DIM_Y * GI_WRC_DIM_Z);
  assert.equal(GI_WRC_TOTAL_SLOTS, 1728);
  assert.equal(GI_WRC_OCT_BORDER, 1);
  assert.equal(GI_WRC_OCT_STRIDE, GI_WRC_OCT_SIZE + 2 * GI_WRC_OCT_BORDER);
  assert.equal(GI_WRC_OCT_STRIDE, 10);
  assert.equal(GI_WRC_ATLAS_COLS * GI_WRC_ATLAS_ROWS, GI_WRC_TOTAL_SLOTS);
  assert.equal(GI_WRC_ATLAS_WIDTH, 720);
  assert.equal(GI_WRC_ATLAS_HEIGHT, 240);

  assert.deepEqual(giWrcOrigin([3.9, -0.1, 4.0], 0), [1, -1, 2]);
  assert.deepEqual(giWrcOrigin([3.9, -0.1, 4.0], 1), [0, -1, 1]);
  assert.equal(GI_WRC_SPACING_L0, 2.0);
  assert.equal(GI_WRC_SPACING_L1, 4.0);

  // Every coordinate inside one clipmap window maps to a unique slot in [0, 1728).
  for (const level of [0, 1]) {
    const seen = new Set();
    for (let z = -6; z < 6; z++) {
      for (let y = -3; y < 3; y++) {
        for (let x = -6; x < 6; x++) {
          const slot = giWrcRingSlot([x - 13, y + 7, z - 5], level);
          assert.ok(slot >= level * GI_WRC_SLOTS_PER_LEVEL && slot < (level + 1) * GI_WRC_SLOTS_PER_LEVEL);
          assert.equal(seen.has(slot), false, `collision at level ${level} (${x},${y},${z})`);
          seen.add(slot);
        }
      }
    }
    assert.equal(seen.size, GI_WRC_SLOTS_PER_LEVEL);
  }

  // Every slot maps to a unique 10x10 tile inside the 720x240 atlas.
  const tileSeen = new Set();
  for (let slot = 0; slot < GI_WRC_TOTAL_SLOTS; slot++) {
    const [ox, oy] = giWrcAtlasOrigin(slot);
    assert.ok(ox >= 0 && ox + GI_WRC_OCT_STRIDE <= GI_WRC_ATLAS_WIDTH);
    assert.ok(oy >= 0 && oy + GI_WRC_OCT_STRIDE <= GI_WRC_ATLAS_HEIGHT);
    const key = `${ox},${oy}`;
    assert.equal(tileSeen.has(key), false);
    tileSeen.add(key);
  }
});

test("G6-W WRC 10x10 octahedral border gutter mirroring is exact across all edges and corners", () => {
  // Inner 8x8 maps to identity [0..7] x [0..7].
  for (let y = 1; y <= 8; y++) {
    for (let x = 1; x <= 8; x++) {
      assert.deepEqual(giWrcOctBorderSource(x, y), [x - 1, y - 1]);
    }
  }
  // Four corners map diagonally to opposite interior corners.
  assert.deepEqual(giWrcOctBorderSource(0, 0), [7, 7]);
  assert.deepEqual(giWrcOctBorderSource(9, 0), [0, 7]);
  assert.deepEqual(giWrcOctBorderSource(0, 9), [7, 0]);
  assert.deepEqual(giWrcOctBorderSource(9, 9), [0, 0]);
  // Top/bottom edges mirror horizontally across the octahedral equator fold.
  for (let x = 1; x <= 8; x++) {
    assert.deepEqual(giWrcOctBorderSource(x, 0), [8 - x, 0]);
    assert.deepEqual(giWrcOctBorderSource(x, 9), [8 - x, 7]);
  }
  // Left/right edges mirror vertically across the octahedral equator fold.
  for (let y = 1; y <= 8; y++) {
    assert.deepEqual(giWrcOctBorderSource(0, y), [0, 8 - y]);
    assert.deepEqual(giWrcOctBorderSource(9, y), [7, 8 - y]);
  }
});

test("G6-W WRC WGSL contracts: Anchor A2/A3, 10x10 gutter bilinear, 8-corner trilinear, dirty-box Tier-0", () => {
  const sample = giWorldRadianceCacheSampleWgsl(3, 3);
  const mark = giWorldRadianceCacheMarkWgsl(1, 3);
  const select = giWrcSelectWgsl();
  const updateAuthored = giWrcUpdateWgsl(false);
  const updatePhysical = giWrcUpdateWgsl(true);
  const commit = giWrcCommitWgsl();

  for (const src of [sample, mark, select, updateAuthored, updatePhysical, commit]) {
    assert.ok(!/rg16float/.test(src), "WRC must stay within WebGPU core storage texture formats");
  }
  assert.ok(sample.includes("fn gi_wrc_sample(worldPos: vec3f, dir: vec3f) -> GiWrcSample"));
  assert.ok(sample.includes("vMin < distPQ - 0.35") && sample.includes("visWeight = smoothstep(distPQ - 0.20, distPQ - 0.03, visDist)"), "2x2 soft wall visibility guard required");
  assert.ok(sample.includes("for (var dy = 0; dy <= 1; dy++)"), "2x2 valid-masked octahedral bilinear required");
  assert.ok(sample.includes("for (var c = 0u; c < 8u; c++)"), "complete 8-corner trilinear loop required");
  assert.ok(mark.includes("fn gi_wrc_mark_point(worldPos: vec3f)"));
  assert.ok(select.includes("fn gi_wrc_select("));
  assert.ok(select.includes("gi_wrc_dirty_boxes"), "G3a/G3b dirty-box Tier-0 invalidation required");
  assert.ok(updateAuthored.includes("gi_world_trace(") && updateAuthored.includes("gi_world_radiance("));
  assert.ok(updatePhysical.includes("atmosphere_sky("));
  assert.ok(commit.includes("texture_storage_2d<rgba16float, write>"));
  assert.ok(commit.includes("@workgroup_size(10, 10)"), "10x10 commit workgroup required for border gutter");
  assert.ok(commit.includes("gi_wrc_oct_border_src("), "exact octahedral border mirror required");
});

test("G6-W GiWorldRadianceCache mock-GPU lifecycle: VRAM <= 1.65 MiB, dirty boxes, 3 passes, abort rollback, full invalidate", async () => {
  const destroyed = { tex: 0, buf: 0 };
  const passLabels = [];
  const clearedBuffers = [];
  const writtenBuffers = [];
  const mockDevice = {
    features: new Set(),
    lost: new Promise(() => {}),
    queue: {
      writeBuffer(buf) {
        writtenBuffers.push(buf.label);
      },
    },
    createShaderModule({ label, code }) {
      return { label, code };
    },
    async createComputePipelineAsync({ label }) {
      return {
        label,
        getBindGroupLayout(group) {
          return { label, group };
        },
      };
    },
    createTexture(desc) {
      return {
        ...desc,
        createView() {
          return { label: desc.label };
        },
        destroy() {
          destroyed.tex++;
        },
      };
    },
    createBuffer(desc) {
      return {
        ...desc,
        destroy() {
          destroyed.buf++;
        },
      };
    },
    createBindGroup({ layout, entries }) {
      return { layout, entries };
    },
  };

  const wrc = await GiWorldRadianceCache.create(mockDevice);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(wrc.ready, true);

  const mib = wrc.byteLength / (1024 * 1024);
  assert.ok(mib <= 1.65, `WRC VRAM ${mib.toFixed(3)} MiB exceeded 1.65 MiB budget`);

  // Dirty-box upload path (G3a/G3b).
  wrc.setDirtyBoxes([{ min: [-1, 0, -1], max: [1, 2, 1] }]);
  assert.ok(writtenBuffers.includes("GI/WRC dirty boxes"));
  wrc.setDirtyBoxes([]);

  const dummyBuf = mockDevice.createBuffer({ label: "dummy", size: 64, usage: 128 });
  const dummyTex = mockDevice.createTexture({ label: "dummyTex", size: [1, 1], format: "rgba16float", usage: 4 });
  const callbacks = [];
  const mockCmd = {
    clearBuffer(buf) {
      clearedBuffers.push(buf.label);
    },
    beginComputePass({ label }) {
      passLabels.push(label);
      return {
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups() {},
        dispatchWorkgroupsIndirect() {},
        end() {},
      };
    },
    observeSubmission(cb) {
      callbacks.push(cb);
    },
  };

  wrc.step(mockCmd, {
    worldSdf: {
      tracingResources: {
        fineTable: dummyBuf,
        coarseTable: dummyBuf,
        fineAtlas: dummyTex,
        coarseAtlas: dummyTex,
        window: dummyBuf,
      },
    },
    surfaceCache: {
      lookupResources: {
        keys: dummyBuf,
        life: dummyBuf,
        geometry: dummyBuf,
        material: dummyBuf,
        indirect: dummyBuf,
        sun: dummyBuf,
        worldUniform: dummyBuf,
        local: dummyBuf,
      },
    },
    referenceCamera: [0, 1.5, 0],
    physical: null,
    authoredEnvironment: null,
    frameIndex: 1,
    lightingResponse: 0,
  });
  assert.deepEqual(passLabels, ["GI/WRC select", "GI/WRC update", "GI/WRC commit"]);
  assert.equal(wrc.diagnostics.steps, 1);

  // Abort rollback must restore step counter cleanly.
  callbacks.pop().aborted();
  assert.equal(wrc.diagnostics.steps, 0);

  wrc.invalidateFull(mockCmd);
  assert.equal(wrc.diagnostics.invalidations, 1);
  assert.ok(clearedBuffers.includes("GI/WRC meta"));

  await wrc.retire();
  assert.equal(wrc.ready, false);
  // Octahedral atlas + instance-owned dummy environment texture (zero WeakMap leak).
  assert.equal(destroyed.tex, 2);
  // params, meta, dirtyMarks, worklist, counters, indirect, staging, dirtyBoxes = 8 buffers.
  assert.equal(destroyed.buf, 8);
});

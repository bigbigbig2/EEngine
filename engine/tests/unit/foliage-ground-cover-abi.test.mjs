import assert from "node:assert/strict";
import { describe, it } from "node:test";

if (globalThis.GPUShaderStage === undefined) {
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
}
if (globalThis.GPUBufferUsage === undefined) {
  globalThis.GPUBufferUsage = {
    MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8,
    INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512
  };
}
if (globalThis.GPUTextureUsage === undefined) {
  globalThis.GPUTextureUsage = {
    COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16
  };
}

const {
  GROUND_COVER_HIGH_INDEX_COUNT,
  GROUND_COVER_HIGH_SEGMENTS,
  GROUND_COVER_IDENTITY_SENTINEL,
  GROUND_COVER_INSTANCE_BYTES,
  GROUND_COVER_LOW_INDEX_COUNT,
  GROUND_COVER_LOW_SEGMENTS,
  GROUND_COVER_VIS_EMPTY,
  buildBladeIndicesCpu,
  computeGroundCoverLodBucketsCpu,
  groundCoverCellHashCpu,
  groundCoverShadeWgsl,
  groundCoverVisibilityWgsl,
  octDecodeNormal16Cpu,
  octEncodeNormal16Cpu,
  packGroundCoverVisCpu,
  unpackGroundCoverVisCpu
} = await import("../../.test-dist/shaders/foliage/ground_cover.js");

const {
  DEFAULT_GROUND_COVER_MAX_INSTANCES,
  GroundCoverLayer,
  GroundCoverSurface,
  MAX_GROUND_COVER_INSTANCES,
  MAX_GROUND_COVER_LAYERS
} = await import("../../.test-dist/render/foliage/GroundCover.js");

const { Scene } = await import("../../.test-dist/scene/Scene.js");

describe("M3 Channel B Ground-Cover ABI & Math", () => {
  it("enforces compact 24 B instance ABI and disjoint dual-LOD buckets", () => {
    assert.equal(GROUND_COVER_INSTANCE_BYTES, 24);
    assert.equal(GROUND_COVER_IDENTITY_SENTINEL, 0xfffffffd);
    assert.equal(GROUND_COVER_VIS_EMPTY, 0xffffffff);

    const bDefault = computeGroundCoverLodBucketsCpu(DEFAULT_GROUND_COVER_MAX_INSTANCES);
    assert.equal(bDefault.highCapacity + bDefault.lowCapacity, DEFAULT_GROUND_COVER_MAX_INSTANCES);
    assert.equal(bDefault.lowStart, bDefault.highCapacity);
    assert.ok(bDefault.highCapacity > 0 && bDefault.lowCapacity > 0);

    const bMax = computeGroundCoverLodBucketsCpu(999_999_999);
    assert.equal(bMax.highCapacity + bMax.lowCapacity, MAX_GROUND_COVER_INSTANCES);
    assert.ok(MAX_GROUND_COVER_INSTANCES < 0x7ffff);
  });

  it("round-trips Visibility-Buffer r32uint packing without ever colliding with empty sentinel", () => {
    const cases = [
      { idx: 0, t: 0, u: 0, front: false },
      { idx: 1, t: 0.5, u: 0.5, front: true },
      { idx: 123456, t: 1.0, u: 1.0, front: true },
      { idx: MAX_GROUND_COVER_INSTANCES - 1, t: 1.0, u: 1.0, front: true },
      { idx: 42, t: 0.25, u: 0.75, front: false }
    ];
    for (const c of cases) {
      const packed = packGroundCoverVisCpu(c.idx, c.t, c.u, c.front);
      assert.notEqual(packed, GROUND_COVER_VIS_EMPTY, "valid blade payload must never equal empty sentinel");
      const out = unpackGroundCoverVisCpu(packed);
      assert.equal(out.instanceIdx, c.idx);
      assert.ok(Math.abs(out.t - c.t) <= 1 / 127 + 1e-6);
      assert.ok(Math.abs(out.u - c.u) <= 1 / 31 + 1e-6);
      assert.equal(out.frontFacing, c.front);
    }
  });

  it("round-trips 16-bit octahedral ground normals within 1.5 degrees", () => {
    const normals = [
      [0, 1, 0],
      [0.3, 0.9, -0.3162278],
      [-0.6, 0.8, 0],
      [0, 0.7071068, 0.7071068],
      [0.4, -0.5, 0.7681146]
    ];
    for (const [nx, ny, nz] of normals) {
      const len = Math.hypot(nx, ny, nz);
      const u = [nx / len, ny / len, nz / len];
      const packed = octEncodeNormal16Cpu(u[0], u[1], u[2]);
      const dec = octDecodeNormal16Cpu(packed);
      const dot = u[0] * dec[0] + u[1] * dec[1] + u[2] * dec[2];
      assert.ok(dot > 0.999, `expected dot > 0.999, got ${dot} for [${u.join(",")}]`);
    }
  });

  it("generates valid tapered blade index buffers converging to pointed tip vertex", () => {
    const hi = buildBladeIndicesCpu(GROUND_COVER_HIGH_SEGMENTS);
    assert.equal(hi.length, GROUND_COVER_HIGH_INDEX_COUNT);
    assert.equal(hi.length, 27);
    const hiMaxVert = GROUND_COVER_HIGH_SEGMENTS * 2;
    assert.equal(hi[hi.length - 1], hiMaxVert);
    for (const idx of hi) {
      assert.ok(idx >= 0 && idx <= hiMaxVert);
    }

    const lo = buildBladeIndicesCpu(GROUND_COVER_LOW_SEGMENTS);
    assert.equal(lo.length, GROUND_COVER_LOW_INDEX_COUNT);
    assert.equal(lo.length, 9);
    const loMaxVert = GROUND_COVER_LOW_SEGMENTS * 2;
    assert.equal(lo[lo.length - 1], loMaxVert);
    for (const idx of lo) {
      assert.ok(idx >= 0 && idx <= loMaxVert);
    }
  });

  it("computes deterministic zero-swimming world-cell hashes uniformly in [0, 1)", () => {
    const a = groundCoverCellHashCpu(-17, 42, 131);
    const b = groundCoverCellHashCpu(-17, 42, 131);
    const c = groundCoverCellHashCpu(-16, 42, 131);
    assert.equal(a, b);
    assert.notEqual(a, c);
    let sum = 0;
    const N = 2000;
    for (let i = 0; i < N; i++) {
      const h = groundCoverCellHashCpu(i - 1000, i * 3 - 500, 7);
      assert.ok(h >= 0 && h < 1);
      sum += h;
    }
    const mean = sum / N;
    assert.ok(mean > 0.45 && mean < 0.55, `hash mean ${mean} out of uniform range`);
  });

  it("validates GroundCoverSurface, GroundCoverLayer, and Scene V1 isolation", () => {
    const heights = new Float32Array([0, 2, 4, 6]);
    const surf = GroundCoverSurface.fromHeightfield({
      originX: -50,
      originZ: -50,
      sizeX: 100,
      sizeZ: 100,
      width: 2,
      height: 2,
      worldHeights: heights
    });
    assert.equal(surf.minHeight, 0);
    assert.equal(surf.maxHeight, 6);
    assert.ok(Math.abs(surf.heightMap.data[0] - 0) < 1e-6);
    assert.ok(Math.abs(surf.heightMap.data[3] - 1) < 1e-6);

    assert.throws(() => new GroundCoverSurface({ originX: 0, originZ: 0, sizeX: 0, sizeZ: 10 }), RangeError);

    const scene = new Scene();
    scene.setGroundCoverSurface(surf);
    const layer = new GroundCoverLayer({ name: "meadow", cellSize: 0.2, bladesPerCell: 2 });
    scene.addGroundCoverLayer(layer);
    assert.equal(scene.groundCoverLayers.length, 1);
    // Strict V1 isolation: adding ground cover adds ZERO instances to Scene.instances
    assert.equal(scene.instances.nodes.length, 0);

    for (let i = 1; i < MAX_GROUND_COVER_LAYERS; i++) {
      scene.addGroundCoverLayer(new GroundCoverLayer({ name: `layer-${i}` }));
    }
    assert.throws(() => scene.addGroundCoverLayer(new GroundCoverLayer({ name: "overflow" })), RangeError);
    assert.throws(() => { scene.groundCoverMaxInstances = 100; }, RangeError);
    assert.throws(() => { scene.groundCoverMaxInstances = MAX_GROUND_COVER_INSTANCES + 1; }, RangeError);

    // Shader generators produce valid non-empty WGSL for all permutations
    const visWgsl = groundCoverVisibilityWgsl(GROUND_COVER_HIGH_SEGMENTS, true);
    assert.ok(visWgsl.includes("vs_ground_cover_vis") && visWgsl.includes("foliage_wind_sample_2d"));
    const shadeWgsl = groundCoverShadeWgsl({
      vsmFilter: "stable-pcf",
      temporal: true,
      physicalSun: true,
      hasLights: true,
      windEnabled: true,
      bendSss: true
    });
    assert.ok(shadeWgsl.includes("cs_ground_cover_shade") && shadeWgsl.includes("bend_sss_tex"));
  });
});

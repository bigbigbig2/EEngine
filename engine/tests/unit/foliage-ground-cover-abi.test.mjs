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
  GROUND_COVER_MESH_INDIRECT_BYTES,
  GROUND_COVER_MESH_SLOT_CAPACITY,
  GROUND_COVER_MESH_VERTEX_STRIDE,
  GROUND_COVER_SCATTER_WGSL,
  GROUND_COVER_VIS_EMPTY,
  GROUND_COVER_VIS_MESH_PIXEL,
  buildBladeIndicesCpu,
  computeGroundCoverLodBucketsCpu,
  groundCoverCellHashCpu,
  groundCoverMeshPrepassWgsl,
  groundCoverMeshShadeWgsl,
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
  MAX_GROUND_COVER_LAYERS,
  MAX_MESH_GROUND_COVER_LAYERS,
  buildCoveragePreservingMipChain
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
      sunShadowMask: true
    });
    assert.ok(shadeWgsl.includes("cs_ground_cover_shade") && shadeWgsl.includes("sun_shadow_mask"));
  });

  it("enforces authored 3D mesh-prototype ABI, disjoint vis sentinel, and mesh WGSL shaders", () => {
    assert.equal(MAX_MESH_GROUND_COVER_LAYERS, 8);
    assert.equal(GROUND_COVER_MESH_INDIRECT_BYTES, 160);
    assert.equal(GROUND_COVER_MESH_SLOT_CAPACITY, 16_384);
    assert.equal(GROUND_COVER_MESH_VERTEX_STRIDE, 32);
    assert.equal(GROUND_COVER_VIS_MESH_PIXEL, 0x0007ffff);
    assert.notEqual(GROUND_COVER_VIS_MESH_PIXEL, GROUND_COVER_VIS_EMPTY);

    // Must never collide with ANY valid blade vis payload (max idx = MAX_GROUND_COVER_INSTANCES - 1 < 0x7ffff)
    const maxBladePacked = packGroundCoverVisCpu(MAX_GROUND_COVER_INSTANCES - 1, 1.0, 1.0, true);
    assert.notEqual(maxBladePacked & 0x7ffff, GROUND_COVER_VIS_MESH_PIXEL);
    assert.notEqual(maxBladePacked, GROUND_COVER_VIS_MESH_PIXEL);

    // Validate GroundCoverLayer with authored mesh prototype & V1 isolation
    const meshProto = {
      positions: new Float32Array([0, 0, 0, 0.2, 0, 0, 0.1, 0.3, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      uvs: new Float32Array([0, 1, 1, 1, 0.5, 0]),
      indices: new Uint32Array([0, 1, 2]),
      albedoMap: { width: 2, height: 2, data: new Uint8Array(2 * 2 * 4).fill(255) },
      alphaCutoff: 0.35
    };
    const defaultSlope = new GroundCoverLayer({ name: "fern-default", mesh: meshProto });
    assert.equal(defaultSlope.mesh, meshProto);
    assert.equal(defaultSlope.slopeAlign, 0.45);
    assert.deepEqual(defaultSlope.baseColor, [1, 1, 1]);
    assert.equal(defaultSlope.bladeHeight, 1.0);

    const customSlope = new GroundCoverLayer({ name: "moss-hugging", mesh: meshProto, slopeAlign: 0.92 });
    assert.equal(customSlope.slopeAlign, 0.92);

    const scene = new Scene();
    scene.addGroundCoverLayer(defaultSlope);
    scene.addGroundCoverLayer(customSlope);
    assert.equal(scene.groundCoverLayers.length, 2);
    assert.equal(scene.instances.nodes.length, 0, "mesh ground cover must stay 100% outside GpuScene (V1)");

    // Validate scatter + mesh prepass + mesh shade WGSL generation
    assert.ok(GROUND_COVER_SCATTER_WGSL.includes("cs_ground_cover_mesh_scatter"));
    assert.ok(GROUND_COVER_SCATTER_WGSL.includes("cs_ground_cover_mesh_clamp"));

    const prepassWind = groundCoverMeshPrepassWgsl(true);
    assert.ok(
      prepassWind.includes("vs_ground_cover_mesh_prepass") &&
      prepassWind.includes("fs_ground_cover_mesh_prepass") &&
      prepassWind.includes("GC_VIS_MESH_PIXEL") &&
      prepassWind.includes("foliage_wind_sample_2d") &&
      prepassWind.includes("y8 << 23u")
    );
    const prepassStatic = groundCoverMeshPrepassWgsl(false);
    assert.ok(!prepassStatic.includes("foliage_wind_sample_2d"));

    // Temporal ground-cover shade must emit cross-frame stable identity (never random atomicAdd inst_idx)
    // and real dual-frame wind motion for 3D ground-cover meshes.
    const shadeTemporal = groundCoverShadeWgsl({
      vsmFilter: "stable-pcf",
      temporal: true,
      physicalSun: true,
      hasLights: true,
      windEnabled: true,
      sunShadowMask: true
    });
    assert.ok(shadeTemporal.includes("textureStore(out_identity, pixel_i, vec4u(GC_IDENTITY_SENTINEL, 0u, 0u, 0u))"));
    assert.ok(!shadeTemporal.includes("vec4u(GC_IDENTITY_SENTINEL, inst_idx"));
    assert.ok(shadeTemporal.includes("if ((packed & 0x7ffffu) == GC_VIS_MESH_PIXEL)"));
    assert.ok(shadeTemporal.includes("let delta_wind = (mw_prev - mw_curr)"));

    const meshShade = groundCoverMeshShadeWgsl({
      vsmFilter: "stable-pcf",
      physicalSun: true,
      hasLights: true,
      windEnabled: true,
      sunShadowMask: true
    });
    assert.ok(
      meshShade.includes("vs_ground_cover_mesh_shade") &&
      meshShade.includes("fs_ground_cover_mesh_shade") &&
      meshShade.includes("sun_shadow_mask") &&
      meshShade.includes("foliage_wind_sample_2d")
    );
  });

  it("builds Castano/NVTT coverage-preserving mipmaps without black-halo bleed or coverage collapse", () => {
    // 16x16 texture with thin 1-pixel green fern fronds (R=60,G=170,B=40,A=255) over black transparent (0,0,0,0)
    const w = 16;
    const h = 16;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if ((x % 2 === 0 && y % 2 === 0) || (x % 4 === 1 && y % 2 === 1)) {
          rgba[i] = 60;
          rgba[i + 1] = 170;
          rgba[i + 2] = 40;
          rgba[i + 3] = 255;
        } else {
          rgba[i] = 0;
          rgba[i + 1] = 0;
          rgba[i + 2] = 0;
          rgba[i + 3] = 0;
        }
      }
    }

    const cutoff = 0.4;
    const mips = buildCoveragePreservingMipChain(rgba, w, h, cutoff);
    assert.equal(mips.length, 5); // 16, 8, 4, 2, 1
    assert.equal(mips[0].width, 16);
    assert.equal(mips[1].width, 8);
    assert.equal(mips[4].width, 1);

    // Mip 0 coverage fraction = (64 + 32) / 256 = 0.375
    const covOf = (mip) => {
      let pass = 0;
      const n = mip.width * mip.height;
      for (let p = 0; p < n; p++) {
        if (mip.data[p * 4 + 3] / 255 >= cutoff) pass++;
      }
      return pass / n;
    };
    const cov0 = covOf(mips[0]);
    const cov1 = covOf(mips[1]);
    const cov2 = covOf(mips[2]);
    assert.ok(cov0 > 0.35 && cov0 < 0.40);
    // Coverage preservation prevents mip1/mip2 alpha from collapsing below cutoff!
    assert.ok(cov1 >= cov0 * 0.65, `mip1 coverage ${cov1} collapsed relative to mip0 ${cov0}`);
    assert.ok(cov2 >= cov0 * 0.5, `mip2 coverage ${cov2} collapsed relative to mip0 ${cov0}`);

    // Alpha-weighted RGB downsampling: opaque/non-zero texels at mip1 must stay pure green (~60,170,40), NOT darkened to (~22,64,15)
    for (let p = 0; p < mips[1].width * mips[1].height; p++) {
      const a = mips[1].data[p * 4 + 3];
      if (a > 0) {
        assert.ok(mips[1].data[p * 4 + 1] >= 165, `mip1 green darkened by black bleed: ${mips[1].data[p * 4 + 1]}`);
      }
    }

    // Invalid dimensions/buffer throw RangeError
    assert.throws(() => buildCoveragePreservingMipChain(new Uint8Array(12), 2, 2), RangeError);
    assert.throws(() => buildCoveragePreservingMipChain(new Uint8Array(0), 0, 2), RangeError);
  });
});

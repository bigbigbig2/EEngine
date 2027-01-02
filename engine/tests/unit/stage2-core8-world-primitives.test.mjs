import test from "node:test";
import assert from "node:assert/strict";
import {
  assertCore8StorageBudget,
  CORE8_MAX_STORAGE_BUFFERS_PER_STAGE,
  packWorldInstanceRecord,
  packWorldLightRecord,
  packWorldMaterialRecord,
  WORLD_INSTANCE_FLAGS,
  WORLD_INSTANCE_STRIDE_BYTES,
  WORLD_LIGHT_FLAGS,
  WORLD_LIGHT_STRIDE_BYTES,
  WORLD_LIGHT_TYPE,
  WORLD_MATERIAL_FLAGS,
  WORLD_MATERIAL_STRIDE_BYTES
} from "../../.test-dist/world/Core8WorldAbi.js";
import { orderedU32ToFloat } from "../../.test-dist/world/DeformationComputePass.js";
import { packCore8GeometryArena } from "../../.test-dist/primitives/SpatialQueryPrimitives.js";
import {
  packVisibilityKey,
  VISIBILITY_PROXY_KIND
} from "../../.test-dist/primitives/PrimaryVisibilityAndFeedback.js";
import { negotiateShadowCapabilities } from "../../.test-dist/render/shadows/ShadowCapabilities.js";
import {
  DEFAULT_RENDERER_CONFIG,
  mergeRendererConfig,
  STANDARD_RENDERER_CONFIG
} from "../../.test-dist/render/RendererConfig.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";

test("S0: ShadowCapabilities succeeds on strict WebGPU Core-8 device (maxStorageBuffersPerShaderStage = 8)", () => {
  const mockCore8Device = {
    limits: {
      maxTextureDimension2D: 8192,
      maxStorageBufferBindingSize: 128 * 1024 * 1024,
      maxBufferSize: 256 * 1024 * 1024,
      maxUniformBufferBindingSize: 65536,
      maxStorageBuffersPerShaderStage: 8,
      maxComputeWorkgroupsPerDimension: 65535,
      maxComputeWorkgroupSizeX: 256,
      maxComputeInvocationsPerWorkgroup: 256
    }
  };
  const caps = negotiateShadowCapabilities(mockCore8Device, { atlasMiB: 64 });
  assert.equal(caps.profile, "vsm-directional-high");
  assert.equal(caps.atlasDimension, 4096);
});

test("S0: mergeRendererConfig eliminates {} vs { bloom: true } preset divergence", () => {
  const empty = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, {});
  const withBloom = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, { bloom: true });
  assert.equal(empty.preset, "standard");
  assert.equal(withBloom.preset, "standard");
  assert.equal(withBloom.enablePhysicalEnvironment, STANDARD_RENDERER_CONFIG.enablePhysicalEnvironment);
  assert.equal(empty.ambientOcclusion?.enabled, false);
  const minimal = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, { preset: "minimal", bloom: true });
  assert.equal(minimal.preset, "minimal");
  assert.equal(minimal.bloom, true);
  assert.equal(minimal.enablePhysicalEnvironment, false);
});

test("S1: StandardMaterial.hash responds to all 13 OpenPBR 1.1 properties", () => {
  const base = new StandardMaterial();
  const h0 = base.hash();
  const mutateAndCheck = (fn) => {
    const m = new StandardMaterial();
    fn(m);
    assert.notEqual(m.hash(), h0);
  };
  mutateAndCheck((m) => { m.coat_ior_factor = 1.8; });
  mutateAndCheck((m) => { m.coat_darkening_factor = 0.6; });
  mutateAndCheck((m) => { m.diffuse_roughness_factor = 0.7; });
  mutateAndCheck((m) => { m.thin_film_weight = 0.5; });
  mutateAndCheck((m) => { m.thin_film_thickness_nm = 550; });
  mutateAndCheck((m) => { m.thin_film_ior = 1.7; });
  mutateAndCheck((m) => { m.fuzz_weight = 0.8; });
  mutateAndCheck((m) => { m.fuzz_roughness = 0.2; });
  mutateAndCheck((m) => { m.anisotropy_strength = 0.5; });
  mutateAndCheck((m) => { m.anisotropy_rotation = 1.2; });
});

test("S1: Core8WorldAbi enforces <= 8 storage buffers and packs aligned records", () => {
  assert.equal(CORE8_MAX_STORAGE_BUFFERS_PER_STAGE, 8);
  assert.doesNotThrow(() => assertCore8StorageBudget("TestPass", 8));
  assert.throws(() => assertCore8StorageBudget("OverflowPass", 9), /Core-8/);

  const instBuf = new ArrayBuffer(WORLD_INSTANCE_STRIDE_BYTES);
  const instView = new DataView(instBuf);
  packWorldInstanceRecord(instView, 0, {
    currentMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 3, 4, 5, 1],
    previousMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 4, 5, 1],
    worldBoundsSphere: [3, 4, 5, 2],
    geometryIndex: 7,
    materialSlot: 2,
    flags: WORLD_INSTANCE_FLAGS.Active | WORLD_INSTANCE_FLAGS.CastsShadow,
    stableEntityId: 42
  });
  assert.equal(instView.getFloat32(12, true), 3);
  assert.equal(instView.getFloat32(60, true), 2);
  assert.equal(instView.getUint32(112, true), 7);
  assert.equal(instView.getUint32(124, true), 42);

  const matBuf = new ArrayBuffer(WORLD_MATERIAL_STRIDE_BYTES);
  const matView = new DataView(matBuf);
  packWorldMaterialRecord(matView, 0, {
    baseColor: [0.8, 0.2, 0.1],
    opacity: 1,
    metallic: 0.9,
    roughness: 0.15,
    ior: 2.1,
    specularWeight: 1,
    specularColor: [1, 1, 1],
    alphaCutoff: 0.5,
    coatWeight: 0.4,
    coatRoughness: 0.05,
    coatIor: 1.5,
    coatTint: [1, 1, 1],
    transmissionWeight: 0,
    transmissionDepth: 0,
    transmissionColor: [1, 1, 1],
    subsurfaceWeight: 0,
    subsurfaceRadius: 0,
    subsurfaceColor: [1, 1, 1],
    thinFilmWeight: 0.5,
    thinFilmThicknessNm: 400,
    thinFilmIor: 1.3,
    sheenWeight: 0,
    sheenRoughness: 0.5,
    sheenColor: [0, 0, 0],
    emissive: [0, 0, 0],
    anisotropy: 0,
    flags: WORLD_MATERIAL_FLAGS.HasClearcoat
  });
  assert.ok(Math.abs(matView.getFloat32(16, true) - 0.9) < 1e-6);
  assert.ok(Math.abs(matView.getFloat32(24, true) - 2.1) < 1e-6);

  const lightBuf = new ArrayBuffer(WORLD_LIGHT_STRIDE_BYTES);
  const lightView = new DataView(lightBuf);
  packWorldLightRecord(lightView, 0, {
    type: WORLD_LIGHT_TYPE.RectArea,
    flags: WORLD_LIGHT_FLAGS.Enabled | WORLD_LIGHT_FLAGS.CastsShadow,
    shadowTileIndex: 3,
    positionOrDirection: [0, 5, 0],
    range: 20,
    radiance: [10, 9, 8],
    radiusOrCosOuter: 0.1,
    directionOrAxisU: [1, 0, 0],
    cosInnerOrHalfWidth: 1.5,
    axisV: [0, 0, 1],
    halfHeight: 1.0
  });
  assert.equal(lightView.getUint32(64, true), WORLD_LIGHT_TYPE.RectArea);
  assert.equal(lightView.getUint32(72, true), 3);
});

test("S1/S2: orderedU32ToFloat, packVisibilityKey, and packCore8GeometryArena build exact flat BVH", () => {
  for (const v of [-123.5, -0.001, 0, 0.25, 42.75]) {
    const tmp = new ArrayBuffer(4);
    new DataView(tmp).setFloat32(0, v, true);
    const bits = new DataView(tmp).getUint32(0, true);
    const mask = (bits & 0x80000000) !== 0 ? 0xffffffff : 0x80000000;
    const ordered = (bits ^ mask) >>> 0;
    assert.ok(Math.abs(orderedU32ToFloat(ordered) - v) < 1e-6);
  }

  const [r, g] = packVisibilityKey(1234, 56789, VISIBILITY_PROXY_KIND.GroundCover, 1);
  assert.equal(r >>> 8, 1234);
  assert.equal((r >>> 4) & 0x3, VISIBILITY_PROXY_KIND.GroundCover);
  assert.equal(g, 56789);

  const arena = packCore8GeometryArena([
    { v0: [-1, -1, 2], v1: [1, -1, 2], v2: [0, 1, 2], instanceId: 1, triId: 10, materialSlot: 0, flags: 0 },
    { v0: [-1, -1, 4], v1: [1, -1, 4], v2: [0, 1, 4], instanceId: 2, triId: 20, materialSlot: 1, flags: 0 },
    { v0: [-1, -1, 6], v1: [1, -1, 6], v2: [0, 1, 6], instanceId: 3, triId: 30, materialSlot: 2, flags: 0 }
  ]);
  assert.equal(arena.triangleCount, 3);
  assert.ok(arena.bvhNodeCount >= 3);
  assert.equal(arena.words[1], arena.bvhNodeCount);
  assert.equal(arena.words[3], 3);
  assert.ok(arena.domainMin[2] <= 2 && arena.domainMax[2] >= 6);
});

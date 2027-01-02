import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import { negotiateShadowCapabilities } from "../../.test-dist/render/shadows/ShadowCapabilities.js";
import { DEFAULT_RENDERER_CONFIG, STANDARD_RENDERER_CONFIG, mergeRendererConfig } from "../../.test-dist/render/RendererConfig.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import {
  CORE8_MAX_STORAGE_BUFFERS_PER_STAGE,
  TRANSPORT_STATUS,
  WORLD_HEADER_BYTES,
  WORLD_INSTANCE_STRIDE_BYTES,
  WORLD_LIGHT_STRIDE_BYTES,
  WORLD_LIGHT_TYPE,
  WORLD_MATERIAL_STRIDE_BYTES,
  assertCore8StorageBudget,
  packWorldInstanceRecord,
  packWorldLightRecord,
  packWorldMaterialRecord
} from "../../.test-dist/world/Core8WorldAbi.js";
import { orderedU32ToFloat } from "../../.test-dist/world/DeformationComputePass.js";
import {
  assertFragmentShaderEarlyZCompliant,
  packVisibilityKey,
  VISIBILITY_PROXY_KIND
} from "../../.test-dist/primitives/PrimaryVisibilityAndFeedback.js";
import { mapCwbvhShadowStatusToTransport } from "../../.test-dist/primitives/SpatialQueryPrimitives.js";
import {
  GI_CWBVH8_SHADOW_ALPHA_FALLBACK,
  GI_CWBVH8_SHADOW_CLEAR,
  GI_CWBVH8_SHADOW_OCCLUDED,
  GI_CWBVH8_SHADOW_TRANSMISSIVE,
  GI_CWBVH8_SHADOW_UNKNOWN
} from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import { buildPackedGltfSource } from "../../.test-dist/loaders/load_gltf.js";

test("S0: ShadowCapabilities succeeds on strict WebGPU Core-8 device (maxStorageBuffersPerShaderStage = 8)", () => {
  const core8Device = {
    limits: {
      maxTextureDimension2D: 8192,
      maxStorageBufferBindingSize: 134217728,
      maxBufferSize: 268435456,
      maxUniformBufferBindingSize: 65536,
      maxStorageBuffersPerShaderStage: 8,
      maxComputeWorkgroupsPerDimension: 65535,
      maxComputeWorkgroupSizeX: 256,
      maxComputeInvocationsPerWorkgroup: 256
    }
  };
  const caps = negotiateShadowCapabilities(core8Device);
  assert.equal(caps.profile, "vsm-directional-high");
  assert.equal(caps.atlasDimension, 4096);
  assert.equal(caps.limits.maxStorageBuffersPerShaderStage, 8);
});

test("S0: mergeRendererConfig eliminates {} vs { bloom: true } preset divergence", () => {
  const empty = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, {});
  const standard = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, { preset: "standard" });
  const withBloom = mergeRendererConfig(DEFAULT_RENDERER_CONFIG, { bloom: true });
  assert.deepEqual(empty, standard);
  assert.deepEqual(withBloom, standard);
  assert.equal(empty.preset, STANDARD_RENDERER_CONFIG.preset);
  assert.equal(empty.globalIllumination?.enabled, true);
});

test("S1: StandardMaterial.hash responds to all 13 OpenPBR 1.1 properties", () => {
  const baseline = new StandardMaterial();
  const baseHash = baseline.hash();
  const mutations = [
    (m) => { m.diffuse_roughness_factor = 0.65; },
    (m) => { m.f82_tint.set(0.8, 0.7, 0.6, 1); },
    (m) => { m.coat_tint.set(0.9, 0.5, 0.4, 1); },
    (m) => { m.coat_ior_factor = 1.75; },
    (m) => { m.coat_darkening_factor = 0.4; },
    (m) => { m.thin_film_weight = 0.6; },
    (m) => { m.thin_film_thickness_nm = 520; },
    (m) => { m.thin_film_ior = 1.45; },
    (m) => { m.fuzz_weight = 0.5; },
    (m) => { m.fuzz_roughness = 0.8; },
    (m) => { m.fuzz_color.set(0.9, 0.8, 0.7, 1); },
    (m) => { m.anisotropy_strength = 0.6; },
    (m) => { m.anisotropy_rotation = 1.1; }
  ];
  for (const mutate of mutations) {
    const m = new StandardMaterial();
    mutate(m);
    assert.notEqual(m.hash(), baseHash);
  }
});

test("S1: Core8WorldAbi enforces <= 8 storage buffers and packs aligned records", () => {
  assert.equal(CORE8_MAX_STORAGE_BUFFERS_PER_STAGE, 8);
  assert.equal(WORLD_HEADER_BYTES % 16, 0);
  assert.equal(WORLD_INSTANCE_STRIDE_BYTES, 128);
  assert.equal(WORLD_MATERIAL_STRIDE_BYTES, 144);
  assert.equal(WORLD_LIGHT_STRIDE_BYTES, 80);
  assert.doesNotThrow(() => assertCore8StorageBudget("ok", 8));
  assert.throws(() => assertCore8StorageBudget("overflow", 9), RangeError);

  const instBuf = new ArrayBuffer(WORLD_INSTANCE_STRIDE_BYTES);
  const id = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 3, 4, 5, 1]);
  packWorldInstanceRecord(new DataView(instBuf), 0, {
    currentMatrix: id,
    previousMatrix: id,
    worldBoundsSphere: [3, 4, 5, 2],
    geometryIndex: 7,
    materialSlot: 11,
    flags: 1,
    stableEntityId: 42
  });
  const instView = new DataView(instBuf);
  assert.equal(instView.getUint32(112, true), 7);
  assert.equal(instView.getUint32(116, true), 11);
  assert.equal(instView.getUint32(124, true), 42);

  const matBuf = new ArrayBuffer(WORLD_MATERIAL_STRIDE_BYTES);
  packWorldMaterialRecord(new DataView(matBuf), 0, {
    baseColor: [0.8, 0.2, 0.1],
    opacity: 0.9,
    metallic: 0.25,
    roughness: 0.4,
    ior: 1.52,
    specularWeight: 0.9,
    specularColor: [1, 1, 1],
    alphaCutoff: 0.5,
    coatWeight: 0.5,
    coatRoughness: 0.1,
    coatIor: 1.6,
    coatTint: [1, 0.9, 0.8],
    transmissionWeight: 0.2,
    transmissionDepth: 1.5,
    transmissionColor: [0.7, 0.9, 1],
    subsurfaceWeight: 0.1,
    subsurfaceRadius: 0.3,
    subsurfaceColor: [1, 0.4, 0.3],
    thinFilmWeight: 0.2,
    thinFilmThicknessNm: 450,
    thinFilmIor: 1.38,
    sheenWeight: 0.15,
    sheenRoughness: 0.6,
    sheenColor: [0.9, 0.9, 0.9],
    emissive: [0.1, 0.2, 0.3],
    anisotropy: 0.25,
    flags: 0x15
  });
  const matView = new DataView(matBuf);
  assert.ok(Math.abs(matView.getFloat32(16, true) - 0.25) < 1e-6);
  assert.ok(Math.abs(matView.getFloat32(24, true) - 1.52) < 1e-6);

  const lightBuf = new ArrayBuffer(WORLD_LIGHT_STRIDE_BYTES);
  packWorldLightRecord(new DataView(lightBuf), 0, {
    type: WORLD_LIGHT_TYPE.RectArea,
    flags: 3,
    shadowTileIndex: 2,
    positionOrDirection: [0, 5, 0],
    range: 25,
    radiance: [10, 9, 8],
    radiusOrCosOuter: 0.1,
    directionOrAxisU: [1, 0, 0],
    cosInnerOrHalfWidth: 2,
    axisV: [0, 0, 1],
    halfHeight: 1
  });
  assert.equal(new DataView(lightBuf).getUint32(64, true), WORLD_LIGHT_TYPE.RectArea);
});

test("S1/S2: real Early-Z guard, CWBVH-8 3-state mapping, orderedU32 bounds, and glTF skin+morph loading", () => {
  for (const val of [-123.5, -0.001, 0, 0.001, 42.25]) {
    const tmp = new ArrayBuffer(4);
    new DataView(tmp).setFloat32(0, val, true);
    const bits = new DataView(tmp).getUint32(0, true);
    const mask = (bits & 0x80000000) !== 0 ? 0xffffffff : 0x80000000;
    const ordered = (bits ^ mask) >>> 0;
    assert.ok(Math.abs(orderedU32ToFloat(ordered) - val) < 1e-6);
  }

  // Primary visibility Early-Z rule #1: reject any fragment shader declaring storage read_write UAVs!
  assert.doesNotThrow(() => assertFragmentShaderEarlyZCompliant("clean", "@fragment fn fs() -> @location(0) vec2u { return vec2u(0u); }"));
  assert.throws(() => assertFragmentShaderEarlyZCompliant("uav", "var<storage, read_write> bad: array<u32>;"));

  const [r, g] = packVisibilityKey(12, 345, VISIBILITY_PROXY_KIND.GroundCover, 1);
  assert.equal(r >>> 8, 12);
  assert.equal((r >>> 4) & 3, VISIBILITY_PROXY_KIND.GroundCover);
  assert.equal(g, 345);

  // Real CWBVH-8 Three-State Transport Contract (UNKNOWN/ALPHA_FALLBACK must NEVER become sky/clear!)
  assert.equal(mapCwbvhShadowStatusToTransport(GI_CWBVH8_SHADOW_CLEAR), TRANSPORT_STATUS.Resolved);
  assert.equal(mapCwbvhShadowStatusToTransport(GI_CWBVH8_SHADOW_OCCLUDED), TRANSPORT_STATUS.Resolved);
  assert.equal(mapCwbvhShadowStatusToTransport(GI_CWBVH8_SHADOW_TRANSMISSIVE), TRANSPORT_STATUS.Transparent);
  assert.equal(mapCwbvhShadowStatusToTransport(GI_CWBVH8_SHADOW_UNKNOWN), TRANSPORT_STATUS.Unresolved);
  assert.equal(mapCwbvhShadowStatusToTransport(GI_CWBVH8_SHADOW_ALPHA_FALLBACK), TRANSPORT_STATUS.Unresolved);

  // Real glTF skinning + morph target loading (no longer throws on node.skin!)
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const nrm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const idx = new Uint16Array([0, 1, 2]);
  const joints = new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const weights = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
  const morphPos = new Float32Array([0, 0.5, 0, 0, 0.5, 0, 0, 0.5, 0]);
  const ibm = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const parts = [pos, nrm, idx, joints, weights, morphPos, ibm];
  let totalBytes = 0;
  const offsets = parts.map((p) => {
    const off = (totalBytes + 3) & ~3;
    totalBytes = off + p.byteLength;
    return off;
  });
  const bin = new ArrayBuffer(totalBytes);
  parts.forEach((p, i) => new Uint8Array(bin, offsets[i], p.byteLength).set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength)));
  const doc = {
    buffers: [bin],
    bufferViews: parts.map((p, i) => ({ buffer: 0, byteOffset: offsets[i], byteLength: p.byteLength })),
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 2, componentType: 5123, count: 3, type: "SCALAR" },
      { bufferView: 3, componentType: 5123, count: 3, type: "VEC4" },
      { bufferView: 4, componentType: 5126, count: 3, type: "VEC4" },
      { bufferView: 5, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 6, componentType: 5126, count: 1, type: "MAT4" }
    ],
    meshes: [{
      name: "SkinnedTri",
      weights: [0.5],
      primitives: [{
        attributes: { POSITION: 0, NORMAL: 1, JOINTS_0: 3, WEIGHTS_0: 4 },
        indices: 2,
        targets: [{ POSITION: 5 }]
      }]
    }],
    skins: [{ joints: [1], inverseBindMatrices: 6 }],
    nodes: [
      { name: "Character", mesh: 0, skin: 0, worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) },
      { name: "RootBone", worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1]) }
    ]
  };
  const packed = buildPackedGltfSource(doc);
  assert.equal(packed.deformations?.length, 1);
  const d = packed.deformations[0];
  assert.equal(d.enableSkinning, true);
  assert.equal(d.enableMorph, true);
  assert.equal(d.vertexCount, 3);
  assert.equal(d.boneMatrices[12], 2);
  assert.equal(d.morphWeights[0], 0.5);
  assert.equal(d.morphDeltas[1], 0.5);
});

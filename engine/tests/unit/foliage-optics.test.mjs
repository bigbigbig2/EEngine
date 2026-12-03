import test from "node:test";
import assert from "node:assert/strict";

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 };
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };

const {
  NATIVE_CANOPY_VOLUME_BINDING,
  CANOPY_VOLUME_GRID_DIM,
  CANOPY_VOLUME_WORDS_PER_LAYER,
  CANOPY_VOLUME_BYTES_PER_LAYER,
  CANOPY_VOLUME_HEADER_WORDS,
  FOLIAGE_OPTICS_COMMON_WGSL,
  nativeCanopyVolumeLayoutEntries,
  nativeCanopyVolumeWgsl,
  foliageWorldSeedCpu,
  foliageInstanceTintCpu,
  packCanopyVoxelPairCpu
} = await import("../../.test-dist/shaders/foliage/foliage_optics.js");
const {
  IMPOSTOR_RAYTRACE_AO_WGSL,
  IMPOSTOR_CANOPY_VOLUME_WGSL,
  IMPOSTOR_VISIBILITY_RASTER_WGSL,
  octahedralImpostorShadeWgsl
} = await import("../../.test-dist/shaders/foliage/octahedral_impostor.js");
const { nativeSurfaceBindingGroups } = await import("../../.test-dist/shaders/native/native_surface.js");
const { OctahedralImpostorAtlas } = await import("../../.test-dist/render/foliage/OctahedralImpostorAtlas.js");
const { ResourceAccounting } = await import("../../.test-dist/gpu/ResourceAccounting.js");

test("P0 foliageWorldSeedCpu is deterministic and invariant within 2 cm quantization cell (trunk/canopy/impostor match)", () => {
  const s0 = foliageWorldSeedCpu(12.34, -45.68);
  const s0Near = foliageWorldSeedCpu(12.344, -45.676);
  const s0Again = foliageWorldSeedCpu(12.34, -45.68);
  assert.equal(s0, s0Again);
  assert.equal(s0, s0Near, "2 cm quantization must yield bit-identical seed across trunk/canopy/impostor slots");

  const s1 = foliageWorldSeedCpu(12.40, -45.68);
  const s2 = foliageWorldSeedCpu(12.34, -45.60);
  assert.notEqual(s0, s1);
  assert.notEqual(s0, s2);
});

test("P0 foliageInstanceTintCpu stays within natural botanical bounds and delivers genuine forest variance", () => {
  const rs = [];
  const gs = [];
  const bs = [];
  for (let i = 0; i < 200; i++) {
    const seed = foliageWorldSeedCpu(i * 3.17 - 120, i * 2.41 - 95);
    const [r, g, b] = foliageInstanceTintCpu(seed);
    assert.ok(Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b));
    assert.ok(r >= 0.58 && r <= 1.55, `R out of botanical range: ${r}`);
    assert.ok(g >= 0.60 && g <= 1.45, `G out of botanical range: ${g}`);
    assert.ok(b >= 0.40 && b <= 1.50, `B out of botanical range: ${b}`);
    rs.push(r);
    gs.push(g);
    bs.push(b);
  }
  const std = (arr) => {
    const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
    return Math.sqrt(arr.reduce((a, v) => a + (v - mean) ** 2, 0) / arr.length);
  };
  assert.ok(std(rs) > 0.04, `Expected R botanical variance > 0.04, got ${std(rs)}`);
  assert.ok(std(gs) > 0.03, `Expected G botanical variance > 0.03, got ${std(gs)}`);
  assert.ok(std(bs) > 0.03, `Expected B botanical variance > 0.03, got ${std(bs)}`);
});

test("P1 packCanopyVoxelPairCpu packs two (canopy_ao, sky_vis) voxels per u32 and clamps safely", () => {
  assert.equal(CANOPY_VOLUME_GRID_DIM, 16);
  assert.equal(CANOPY_VOLUME_WORDS_PER_LAYER, 2048);
  assert.equal(CANOPY_VOLUME_BYTES_PER_LAYER, 8192);
  assert.equal(CANOPY_VOLUME_HEADER_WORDS, 4);

  const w = packCanopyVoxelPairCpu(0.25, 0.75, 1.0, 0.0);
  assert.equal(w & 0xff, Math.round(0.25 * 255));
  assert.equal((w >>> 8) & 0xff, Math.round(0.75 * 255));
  assert.equal((w >>> 16) & 0xff, 255);
  assert.equal((w >>> 24) & 0xff, 0);

  const clamped = packCanopyVoxelPairCpu(-0.5, 1.8, 2.0, -1.0);
  assert.equal(clamped & 0xff, 0);
  assert.equal((clamped >>> 8) & 0xff, 255);
  assert.equal((clamped >>> 16) & 0xff, 255);
  assert.equal((clamped >>> 24) & 0xff, 0);
});

test("P1 NativeSurface Group 1 @binding(25) adds 0 sampled textures and stays <= 16 storage buffers", () => {
  const entries = nativeCanopyVolumeLayoutEntries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].binding, NATIVE_CANOPY_VOLUME_BINDING);
  assert.equal(entries[0].buffer.type, "read-only-storage");

  const fullProfile = {
    compact: true,
    productGeometry: true,
    unlit: false,
    reactive: true,
    physicalSun: true,
    finalPixel: true,
    reflections: "base-coat",
    ambientOcclusion: "directional"
  };
  const groups = nativeSurfaceBindingGroups([], fullProfile);
  const g1 = groups[1];
  assert.ok(g1.some((e) => e.binding === NATIVE_CANOPY_VOLUME_BINDING && e.buffer?.type === "read-only-storage"));

  const storageCount = groups
    .flat()
    .filter((e) => e.buffer?.type === "storage" || e.buffer?.type === "read-only-storage").length;
  assert.ok(storageCount <= 16, `Storage buffer bindings must stay <= 16, got ${storageCount}`);

  for (const excluded of [
    { ...fullProfile, unlit: true },
    { compact: false, unlit: false, reactive: false, finalPixel: false, physicalSun: true, forward: true },
    { ...fullProfile, bootstrap: true }
  ]) {
    const g = nativeSurfaceBindingGroups([], excluded)[1] ?? [];
    assert.ok(
      !g.some((e) => e.binding === NATIVE_CANOPY_VOLUME_BINDING),
      `Excluded profile ${JSON.stringify(excluded)} must not bind canopy volume`
    );
  }
});

test("P0+P1 WGSL modules emit volumetric depth-shell ray-marching, 64-ray AO, 16^3 canopy volume, and normal spread", () => {
  assert.ok(FOLIAGE_OPTICS_COMMON_WGSL.includes("fn foliage_world_seed"));
  assert.ok(FOLIAGE_OPTICS_COMMON_WGSL.includes("fn foliage_instance_tint"));
  assert.ok(FOLIAGE_OPTICS_COMMON_WGSL.includes("fn foliage_leaf_micro_tint"));
  assert.ok(FOLIAGE_OPTICS_COMMON_WGSL.includes("fn foliage_spread_ndl"));
  assert.ok(FOLIAGE_OPTICS_COMMON_WGSL.includes("fn foliage_crown_fresnel_sheen"));

  const nativeVolWgsl = nativeCanopyVolumeWgsl();
  assert.ok(nativeVolWgsl.includes(`@group(1) @binding(${NATIVE_CANOPY_VOLUME_BINDING})`));
  assert.ok(nativeVolWgsl.includes("fn native_sample_canopy_volume"));
  assert.ok(nativeVolWgsl.includes("fn native_apply_foliage_optics"));

  assert.ok(IMPOSTOR_RAYTRACE_AO_WGSL.includes("canopy_ao"));
  assert.ok(IMPOSTOR_RAYTRACE_AO_WGSL.includes("spread0"));
  assert.ok(IMPOSTOR_CANOPY_VOLUME_WGSL.includes("out_voxels"));
  assert.ok(IMPOSTOR_VISIBILITY_RASTER_WGSL.includes("fn impostor_march_sphere"));

  const shadeWgsl = octahedralImpostorShadeWgsl({ physicalSun: true, clouds: false });
  assert.ok(shadeWgsl.includes("@group(2) @binding(8) var impostor_canopy_vis"));
  assert.ok(shadeWgsl.includes("fn impostor_march_sphere"));
  assert.ok(shadeWgsl.includes("foliage_spread_ndl"));
  assert.ok(shadeWgsl.includes("foliage_crown_fresnel_sheen"));
});

test("P1 OctahedralImpostorAtlas preserves V5 0-byte lazy allocation before first bake (including canopyVis & canopyVolume)", () => {
  const fakeDevice = {
    limits: { maxTextureDimension2D: 8192, maxTextureArrayLayers: 256 }
  };
  const atlas = new OctahedralImpostorAtlas(fakeDevice, new ResourceAccounting());
  assert.equal(atlas.hasLayers, false);
  assert.equal(atlas.layerCount, 0);
  assert.equal(atlas.bindings, null);
  assert.equal(atlas.canopyVolumeBuffer, null);
  assert.equal(atlas.allocatedBytes, 0);
  atlas.destroy();
});

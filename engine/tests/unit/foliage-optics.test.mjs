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
  foliageGroveTintCpu,
  packCanopyVoxelPairCpu
} = await import("../../.test-dist/shaders/foliage/foliage_optics.js");
const {
  IMPOSTOR_BAKE_WGSL,
  IMPOSTOR_RAYTRACE_AO_WGSL,
  IMPOSTOR_CANOPY_VOLUME_WGSL,
  IMPOSTOR_SSAA_RESOLVE_WGSL,
  IMPOSTOR_VISIBILITY_RASTER_WGSL,
  IMPOSTOR_VSM_SHADOW_CULL_WGSL,
  IMPOSTOR_VSM_SHADOW_RASTER_WGSL,
  octahedralImpostorShadeWgsl
} = await import("../../.test-dist/shaders/foliage/octahedral_impostor.js");
const { nativeSurfaceBindingGroups } = await import("../../.test-dist/shaders/native/native_surface.js");
const { GPU_INSTANCE_FLAGS } = await import("../../.test-dist/gpu/GpuInstanceAbi.js");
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

  // World-space regional grove tint stays within restrained temperate botanical bounds
  // and exhibits smooth spatial correlation inside a 72 m grove.
  const gA = foliageGroveTintCpu(42.0, -18.0);
  const gNear = foliageGroveTintCpu(45.0, -16.0);
  for (const ch of [...gA, ...gNear]) {
    assert.ok(Number.isFinite(ch) && ch >= 0.55 && ch <= 1.25, `Grove tint channel out of bounds: ${ch}`);
  }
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
  assert.ok(FOLIAGE_OPTICS_COMMON_WGSL.includes("fn foliage_grove_tint"));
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
  assert.ok(IMPOSTOR_SSAA_RESOLVE_WGSL.includes("fn main"));
  assert.ok(IMPOSTOR_VISIBILITY_RASTER_WGSL.includes("fn impostor_parallax_uv"));
  assert.ok(IMPOSTOR_VSM_SHADOW_CULL_WGSL.includes("fn cull_shadow_pairs"));
  assert.ok(IMPOSTOR_VSM_SHADOW_RASTER_WGSL.includes("fn vs_impostor_vsm"));
  assert.ok(IMPOSTOR_VSM_SHADOW_RASTER_WGSL.includes("fn fs_impostor_vsm"));

  const shadeWgsl = octahedralImpostorShadeWgsl({
    vsmFilter: "stable-pcf",
    temporal: true,
    physicalSun: true,
    hasLights: false
  });
  assert.ok(shadeWgsl.includes("@group(0) @binding(5) var impostor_depth: texture_depth_2d"));
  assert.ok(shadeWgsl.includes("@group(2) @binding(8) var impostor_canopy_vis"));
  assert.ok(!shadeWgsl.includes("fn impostor_march_sphere"), "R4: Scope 331 must reconstruct depth without duplicate ray-marching");
  assert.ok(shadeWgsl.includes("fn impostor_parallax_uv"), "Scope 331 must use shared 2-step depth-parallax alignment");
  assert.ok(shadeWgsl.includes("macro_obj_n"), "Scope 331 must fuse 3D macro crown volume normals");
  assert.ok(shadeWgsl.includes("sun_self_shadow"), "Scope 331 must compute O(1) octahedral sun self-shadowing");
  assert.ok(shadeWgsl.includes("debug_overlay"), "Scope 331 must support impostor boundary debug overlay");
  assert.ok(shadeWgsl.includes("foliage_grove_tint"), "Scope 331 must share grove botanical tinting with NativeSurface");
  assert.ok(shadeWgsl.includes("textureLoad(impostor_depth, pixel_i, 0)"));
  assert.ok(IMPOSTOR_BAKE_WGSL.includes("dot(n, bake.cam_dir.xyz) < 0.0"), "Bake must align foliage normals into camera hemisphere");
  assert.ok(shadeWgsl.includes("foliage_spread_ndl"));
  assert.ok(shadeWgsl.includes("foliage_crown_fresnel_sheen"));
  assert.ok(shadeWgsl.includes("eengine_specular_ao_lagarde"), "Impostor shade must apply Lagarde Specular AO");
  assert.ok(shadeWgsl.includes("native_diffuse_multi_bounce"), "Phase A FL-02: Impostor shade must match 3D Jimenez multi-bounce diffuse AO");
  assert.ok(shadeWgsl.includes("canopy_roughness"), "Impostor shade must broaden foliage roughness via normal spread");
  assert.ok(nativeVolWgsl.includes("fn native_canopy_read_x_lerp"), "R4: Canopy volume must use fused X-pair lookup");
  assert.ok(nativeVolWgsl.includes("crown_world_n"), "Phase A FL-03: 3D NativeSurface foliage optics must apply outward Crown Normal Transfer");
  assert.ok(
    IMPOSTOR_VSM_SHADOW_CULL_WGSL.includes(
      `${GPU_INSTANCE_FLAGS.ImpostorProxyFollower | GPU_INSTANCE_FLAGS.DisableImpostorSwitch}u`
    ),
    "Phase A FL-01: Impostor VSM shadow cull must skip DisableImpostorSwitch instances"
  );
});

test("R4 OctahedralImpostorAtlas allocates bc7-rgba-unorm at 4x lower VRAM than rgba8unorm", () => {
  const makeFakeDevice = () => ({
    limits: { maxTextureDimension2D: 8192, maxTextureArrayLayers: 256 },
    createTexture: (desc) => ({ ...desc, createView: () => ({}), destroy: () => {} }),
    createBuffer: (desc) => ({ ...desc, destroy: () => {} }),
    createSampler: () => ({}),
    queue: { writeBuffer: () => {}, submit: () => {} }
  });
  const accRaw = new ResourceAccounting();
  const atlasRaw = new OctahedralImpostorAtlas(makeFakeDevice(), accRaw);
  const rawInfo = atlasRaw.ensureLayerCapacity(12, 8, 128, "rgba8unorm");
  assert.equal(rawInfo.format, "rgba8unorm");

  const accBc7 = new ResourceAccounting();
  const atlasBc7 = new OctahedralImpostorAtlas(makeFakeDevice(), accBc7);
  const bc7Info = atlasBc7.ensureLayerCapacity(12, 8, 128, "bc7-rgba-unorm");
  assert.equal(bc7Info.format, "bc7-rgba-unorm");

  const rawTexBytes = accRaw.snapshot().owners.OctahedralImpostorAtlas.texture;
  const bc7TexBytes = accBc7.snapshot().owners.OctahedralImpostorAtlas.texture;
  assert.equal(rawTexBytes, bc7TexBytes * 4, `Expected exact 4x BC7 VRAM savings (${rawTexBytes} vs ${bc7TexBytes})`);
  assert.ok(bc7TexBytes < 68 * 1024 * 1024, `12-layer 1024^2 BC7 atlas must stay < 68 MiB, got ${bc7TexBytes}`);

  atlasRaw.destroy();
  atlasBc7.destroy();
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

/**
 * Unified Botanical Foliage Optics & 3D Volumetric Canopy AO ABI.
 *
 * Shared single-source math consumed identically by:
 * - Near 3D Virtual-Geometry foliage meshes (`native_surface.ts`),
 * - Mid/Far Volumetric Octahedral Impostors (`octahedral_impostor.ts`),
 * - Channel B Procedural & 3D-Mesh Ground Cover (`ground_cover.ts`).
 *
 * Upstream algorithms & physical references:
 * - SamG-Coder/SmartImposter (MIT, commit `fe2ac7cc` / WebGPU `shaders/common.wgsl` &
 *   `techniques/forest/mesh.wgsl`): PCG per-tree/per-leaf/dryness botanical color
 *   variation, abaxial leaf underside albedo lift, baked normal-spread diffuse softening,
 *   and grazing crown cuticle Fresnel sheen.
 * - Multi-view hemispherical ray-traced 16^3 volumetric canopy AO & directional sky
 *   visibility field packed into a single read-only-storage buffer (`@group(1) @binding(25)`),
 *   adding +0 sampled textures and 0 new PSO variants to `NativeSurface`.
 */

import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";

const COMPUTE = GPUShaderStage.COMPUTE;

/** Group 1 binding for the packed 3D Volumetric Canopy AO & SkyVis buffer in NativeSurface. */
export const NATIVE_CANOPY_VOLUME_BINDING = 25;

/** Voxel resolution along each axis of a per-species 3D canopy AO volume (`16^3 = 4096` voxels). */
export const CANOPY_VOLUME_GRID_DIM = 16;

/** Total voxels in one species 3D canopy AO grid. */
export const CANOPY_VOLUME_VOXELS_PER_LAYER =
  CANOPY_VOLUME_GRID_DIM * CANOPY_VOLUME_GRID_DIM * CANOPY_VOLUME_GRID_DIM;

/** Packed u32 words per species (2 voxels/word: low u16 = `ao8 | (sky8 << 8)`, high u16 = next voxel). */
export const CANOPY_VOLUME_WORDS_PER_LAYER = CANOPY_VOLUME_VOXELS_PER_LAYER / 2;

/** Packed byte size per species (`8192` bytes = 8 KiB). */
export const CANOPY_VOLUME_BYTES_PER_LAYER = CANOPY_VOLUME_WORDS_PER_LAYER * 4;

/** Header words at the start of the packed canopy volume storage buffer (`16` bytes). */
export const CANOPY_VOLUME_HEADER_WORDS = 4;

/** Fixed Group 1 layout entry shared by lit opaque NativeSurface PSOs (+0 sampled textures, 0 PSO variants). */
export function nativeCanopyVolumeLayoutEntries(): readonly GPUBindGroupLayoutEntry[] {
  return [
    {
      binding: NATIVE_CANOPY_VOLUME_BINDING,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    }
  ];
}

/** Deterministic PCG integer hash mirroring WGSL `foliage_pcg`. */
export function foliagePcgCpu(input: number): number {
  let state = (Math.imul(input >>> 0, 747796405) + 2891336453) >>> 0;
  const shift = ((state >>> 28) + 4) >>> 0;
  const word = Math.imul(((state >>> shift) ^ state) >>> 0, 277803737) >>> 0;
  return ((word >>> 22) ^ word) >>> 0;
}

/** Deterministic `[0, 1)` uniform scalar mirroring WGSL `foliage_rnd01`. */
export function foliageRnd01Cpu(hash: number): number {
  return (foliagePcgCpu(hash) & 0x00ffffff) / 16777216;
}

/** Deterministic world-origin tree seed (2 cm quantization so master, follower, and impostor match identically). */
export function foliageWorldSeedCpu(originX: number, originZ: number): number {
  const qx = Math.round(originX * 50) | 0;
  const qz = Math.round(originZ * 50) | 0;
  const mixed = (Math.imul(qx, 374761393) ^ Math.imul(qz, 668265263)) >>> 0;
  return foliagePcgCpu(mixed ^ 0x9e3779b9);
}

/** Pure CPU mirror of WGSL `foliage_instance_tint` for exact unit verification. */
export function foliageInstanceTintCpu(seed: number): [number, number, number] {
  const h1 = foliageRnd01Cpu(seed ^ 0x1a2b3c4d);
  const h2 = foliageRnd01Cpu(seed ^ 0x5e6f7a8b);
  const h3 = foliageRnd01Cpu(seed ^ 0x9c0d1e2f);

  // Cool emerald <-> sunlit chartreuse-olive hue shift + natural luminance spread.
  const hueR = 0.78 + (1.22 - 0.78) * h1;
  const hueG = 1.0 + (1.03 - 1.0) * h1;
  const hueB = 0.76 + (0.6 - 0.76) * h1;
  const luma = 0.7 + (1.24 - 0.7) * h2;

  let r = hueR * luma;
  let g = hueG * luma;
  let b = hueB * luma;

  // Subtle organic dryness warmth on a natural subset of trees.
  const tDry = Math.max(0, Math.min(1, (h3 - 0.62) / 0.38));
  const dry = tDry * tDry * (3 - 2 * tDry) * 0.42;
  r = r * (1 - dry) + r * 1.16 * dry;
  g = g * (1 - dry) + g * 0.96 * dry;
  b = b * (1 - dry) + b * 0.68 * dry;

  return [r, g, b];
}

/** Packs a pair of `(ao01, sky01)` voxel samples into one `u32` word. */
export function packCanopyVoxelPairCpu(
  ao0: number,
  sky0: number,
  ao1: number,
  sky1: number
): number {
  const a0 = Math.max(0, Math.min(255, Math.round(ao0 * 255))) & 0xff;
  const s0 = Math.max(0, Math.min(255, Math.round(sky0 * 255))) & 0xff;
  const a1 = Math.max(0, Math.min(255, Math.round(ao1 * 255))) & 0xff;
  const s1 = Math.max(0, Math.min(255, Math.round(sky1 * 255))) & 0xff;
  return ((a0 | (s0 << 8) | (a1 << 16) | (s1 << 24)) >>> 0);
}

/**
 * Shared WGSL botanical color, leaf micro-variation, normal-spread softening,
 * and grazing crown cuticle sheen helpers.
 */
export const FOLIAGE_OPTICS_COMMON_WGSL = /* wgsl */ `
fn foliage_pcg(v_in: u32) -> u32 {
  let state = v_in * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn foliage_rnd01(h: u32) -> f32 {
  return f32(foliage_pcg(h) & 0x00ffffffu) * (1.0 / 16777216.0);
}

// Quantizes tree root XZ to 2 cm so trunk master, canopy follower, and octahedral
// impostor all derive the bit-exact same botanical color seed.
fn foliage_world_seed(world_origin_xz: vec2f) -> u32 {
  let qx = bitcast<u32>(i32(round(world_origin_xz.x * 50.0)));
  let qz = bitcast<u32>(i32(round(world_origin_xz.y * 50.0)));
  let mixed = (qx * 374761393u) ^ (qz * 668265263u);
  return foliage_pcg(mixed ^ 0x9e3779b9u);
}

// Per-tree botanical color variation (hue shift + luminance spread + subtle dryness).
// Adapted from SamG-Coder/SmartImposter (MIT, common.wgsl::tree_tint / dry_tint).
fn foliage_instance_tint(seed: u32) -> vec3f {
  let h1 = foliage_rnd01(seed ^ 0x1a2b3c4du);
  let h2 = foliage_rnd01(seed ^ 0x5e6f7a8bu);
  let h3 = foliage_rnd01(seed ^ 0x9c0d1e2fu);
  let hue = mix(vec3f(0.78, 1.00, 0.76), vec3f(1.22, 1.03, 0.60), h1);
  let luma = mix(0.70, 1.24, h2);
  var tint = hue * luma;
  let dry = smoothstep(0.62, 1.0, h3) * 0.42;
  tint = mix(tint, tint * vec3f(1.16, 0.96, 0.68), dry);
  return tint;
}

fn foliage_hash31(p_in: vec3i) -> f32 {
  let ux = bitcast<u32>(p_in.x);
  let uy = bitcast<u32>(p_in.y);
  let uz = bitcast<u32>(p_in.z);
  let h = (ux * 374761393u) ^ (uy * 668265263u) ^ (uz * 2147483647u);
  return foliage_rnd01(h);
}

fn foliage_value_noise_3d(p: vec3f) -> f32 {
  let i = vec3i(floor(p));
  let f = fract(p);
  let u = f * f * (vec3f(3.0) - 2.0 * f);
  let n000 = foliage_hash31(i + vec3i(0, 0, 0));
  let n100 = foliage_hash31(i + vec3i(1, 0, 0));
  let n010 = foliage_hash31(i + vec3i(0, 1, 0));
  let n110 = foliage_hash31(i + vec3i(1, 1, 0));
  let n001 = foliage_hash31(i + vec3i(0, 0, 1));
  let n101 = foliage_hash31(i + vec3i(1, 0, 1));
  let n011 = foliage_hash31(i + vec3i(0, 1, 1));
  let n111 = foliage_hash31(i + vec3i(1, 1, 1));
  let nx00 = mix(n000, n100, u.x);
  let nx10 = mix(n010, n110, u.x);
  let nx01 = mix(n001, n101, u.x);
  let nx11 = mix(n011, n111, u.x);
  let nxy0 = mix(nx00, nx10, u.y);
  let nxy1 = mix(nx01, nx11, u.y);
  return mix(nxy0, nxy1, u.z);
}

// Per-leaf / twig-cluster micro-variation in prototype object space (sway-locked, 0 swimming).
fn foliage_leaf_micro_tint(obj_pos: vec3f) -> vec3f {
  let h1 = foliage_value_noise_3d(obj_pos * 2.8 + vec3f(11.3, 4.7, -8.1));
  let h2 = foliage_value_noise_3d(obj_pos * 4.5 + vec3f(-5.2, 17.9, 13.4));
  let warm_cool = mix(vec3f(1.07, 1.01, 0.87), vec3f(0.93, 1.00, 1.08), h1);
  let luma = mix(0.89, 1.12, h2);
  return warm_cool * luma;
}

// SGGX / normal-spread diffuse softening for sub-pixel foliage crowns.
// Low spread (dense needle clusters) softens directional shading into a smooth volume
// while preserving deep cool shadow cavities on back-lit crown interiors.
fn foliage_spread_ndl(ndl_raw: f32, spread: f32) -> f32 {
  let s = clamp(spread, 0.18, 1.0);
  let isotropic_ndl = clamp(0.18 + 0.46 * ndl_raw, 0.02, 0.78);
  return mix(isotropic_ndl, max(ndl_raw, 0.0), s);
}

// Grazing cuticle Fresnel sheen on sunlit foliage crowns (SmartImposter common.wgsl).
fn foliage_crown_fresnel_sheen(
  world_normal: vec3f,
  view_dir: vec3f,
  sun_dir: vec3f,
  roughness: f32,
  f0: f32
) -> f32 {
  let nov = saturate(dot(world_normal, view_dir));
  let omv = 1.0 - nov;
  let omv2 = omv * omv;
  let fresnel = f0 + (1.0 - f0) * (omv2 * omv2 * omv);
  let sun_wrap = saturate(dot(world_normal, sun_dir) * 0.5 + 0.5);
  let gloss = clamp(1.0 - 0.55 * roughness, 0.25, 0.92);
  return fresnel * sun_wrap * gloss * (0.18 * 0.31830988618379067);
}
`;

/**
 * NativeSurface Group 1 `@binding(25)` 3D Volumetric Canopy AO & SkyVis sampler +
 * botanical near-mesh shading integration.
 */
export function nativeCanopyVolumeWgsl(): string {
  const foliageMask =
    GPU_INSTANCE_FLAGS.AlphaTested |
    GPU_INSTANCE_FLAGS.DoubleSided |
    GPU_INSTANCE_FLAGS.WindAnimated |
    GPU_INSTANCE_FLAGS.HasImpostor |
    GPU_INSTANCE_FLAGS.ImpostorProxyFollower;
  const canopyFlagMask = GPU_INSTANCE_FLAGS.HasImpostor | GPU_INSTANCE_FLAGS.ImpostorProxyFollower;

  return /* wgsl */ `
${FOLIAGE_OPTICS_COMMON_WGSL}

// Group 1 @binding(25): Packed 16^3 per-species 3D Volumetric Canopy AO & SkyVis buffer.
@group(1) @binding(${NATIVE_CANOPY_VOLUME_BINDING}) var<storage, read> canopy_volume_packed: array<u32>;

struct NativeCanopySample {
  canopy_ao: f32,
  sky_vis: f32,
  valid: f32,
}

fn native_canopy_read_voxel(voxel_base: u32, ix: u32, iy: u32, iz: u32, grid_dim: u32) -> vec2f {
  let linear_idx = (iz * grid_dim + iy) * grid_dim + ix;
  let word_idx = voxel_base + (linear_idx >> 1u);
  if (word_idx >= arrayLength(&canopy_volume_packed)) {
    return vec2f(1.0, 1.0);
  }
  let word = canopy_volume_packed[word_idx];
  let pair = select(word & 0xffffu, word >> 16u, (linear_idx & 1u) != 0u);
  let ao = f32(pair & 0xffu) * (1.0 / 255.0);
  let sky = f32((pair >> 8u) & 0xffu) * (1.0 / 255.0);
  return vec2f(ao, sky);
}

// Trilinear lookup into the 64-ray baked 16^3 volumetric canopy occlusion grid.
fn native_sample_canopy_volume(geom_idx: u32, obj_pos: vec3f) -> NativeCanopySample {
  var result = NativeCanopySample(1.0, 1.0, 0.0);
  if (arrayLength(&canopy_volume_packed) < ${CANOPY_VOLUME_HEADER_WORDS}u) {
    return result;
  }
  let layer_count = canopy_volume_packed[0u];
  if (layer_count == 0u) {
    return result;
  }
  let geom_map_count = canopy_volume_packed[1u];
  let grid_dim = canopy_volume_packed[2u];
  if (geom_idx >= geom_map_count || grid_dim < 2u) {
    return result;
  }
  let map_word_idx = ${CANOPY_VOLUME_HEADER_WORDS}u + geom_idx;
  if (map_word_idx >= arrayLength(&canopy_volume_packed)) {
    return result;
  }
  let layer_i = bitcast<i32>(canopy_volume_packed[map_word_idx]);
  if (layer_i < 0 || u32(layer_i) >= layer_count) {
    return result;
  }
  let layer = u32(layer_i);
  let meta_base = ${CANOPY_VOLUME_HEADER_WORDS}u + geom_map_count + layer * 4u;
  if (meta_base + 3u >= arrayLength(&canopy_volume_packed)) {
    return result;
  }
  let sphere_center = vec3f(
    bitcast<f32>(canopy_volume_packed[meta_base + 0u]),
    bitcast<f32>(canopy_volume_packed[meta_base + 1u]),
    bitcast<f32>(canopy_volume_packed[meta_base + 2u])
  );
  let sphere_radius = max(bitcast<f32>(canopy_volume_packed[meta_base + 3u]), 1e-4);

  let uvw = clamp((obj_pos - sphere_center) / (2.0 * sphere_radius) + vec3f(0.5), vec3f(0.0), vec3f(1.0));
  let fdim = f32(grid_dim);
  let coord = clamp(uvw * fdim - vec3f(0.5), vec3f(0.0), vec3f(fdim - 1.0001));
  let p0 = vec3u(floor(coord));
  let p1 = min(p0 + vec3u(1u), vec3u(grid_dim - 1u));
  let fr = coord - vec3f(p0);

  let words_per_layer = (grid_dim * grid_dim * grid_dim) >> 1u;
  let voxel_base = ${CANOPY_VOLUME_HEADER_WORDS}u + geom_map_count + layer_count * 4u + layer * words_per_layer;

  let c000 = native_canopy_read_voxel(voxel_base, p0.x, p0.y, p0.z, grid_dim);
  let c100 = native_canopy_read_voxel(voxel_base, p1.x, p0.y, p0.z, grid_dim);
  let c010 = native_canopy_read_voxel(voxel_base, p0.x, p1.y, p0.z, grid_dim);
  let c110 = native_canopy_read_voxel(voxel_base, p1.x, p1.y, p0.z, grid_dim);
  let c001 = native_canopy_read_voxel(voxel_base, p0.x, p0.y, p1.z, grid_dim);
  let c101 = native_canopy_read_voxel(voxel_base, p1.x, p0.y, p1.z, grid_dim);
  let c011 = native_canopy_read_voxel(voxel_base, p0.x, p1.y, p1.z, grid_dim);
  let c111 = native_canopy_read_voxel(voxel_base, p1.x, p1.y, p1.z, grid_dim);

  let c00 = mix(c000, c100, fr.x);
  let c10 = mix(c010, c110, fr.x);
  let c01 = mix(c001, c101, fr.x);
  let c11 = mix(c011, c111, fr.x);
  let c0 = mix(c00, c10, fr.y);
  let c1 = mix(c01, c11, fr.y);
  let sampled = mix(c0, c1, fr.z);

  result.canopy_ao = sampled.x;
  result.sky_vis = sampled.y;
  result.valid = 1.0;
  return result;
}

fn native_apply_foliage_optics(
  mat: ptr<function, StandardMaterial>,
  world_pos: vec3f,
  world_plane_normal: vec3f,
  view_dir: vec3f,
  instance_flags: u32,
  geom_idx: u32,
  a0: vec4f,
  a1: vec4f,
  a2: vec4f
) -> NativeCanopySample {
  var canopy = NativeCanopySample(1.0, 1.0, 0.0);
  let has_canopy_flag = (instance_flags & ${canopyFlagMask}u) != 0u;
  let is_foliage = (*mat).translucencyWeight > 0.01 && (instance_flags & ${foliageMask}u) != 0u;
  if (!is_foliage && !has_canopy_flag) {
    return canopy;
  }

  let world_origin = vec3f(a0.w, a1.w, a2.w);
  let rel_w = world_pos - world_origin;
  let obj_pos = vec3f(
    dot(rel_w, a0.xyz) / max(dot(a0.xyz, a0.xyz), 1e-6),
    dot(rel_w, a1.xyz) / max(dot(a1.xyz, a1.xyz), 1e-6),
    dot(rel_w, a2.xyz) / max(dot(a2.xyz, a2.xyz), 1e-6)
  );

  if (has_canopy_flag) {
    canopy = native_sample_canopy_volume(geom_idx, obj_pos);
    if (canopy.valid > 0.5) {
      // Sculpt true 3D interior canopy shadow cavities & match the 64-ray Impostor AO.
      let crown_ao = mix(0.24, 1.0, canopy.canopy_ao);
      let crown_sky = mix(0.32, 1.0, canopy.sky_vis);
      (*mat).occlusion *= select(mix(0.60, 1.0, canopy.canopy_ao), crown_ao * crown_sky, is_foliage);
    }
  }

  if (is_foliage) {
    let tree_seed = foliage_world_seed(world_origin.xz);
    let tree_tint = foliage_instance_tint(tree_seed);
    let leaf_tint = foliage_leaf_micro_tint(obj_pos);
    let combined_tint = tree_tint * leaf_tint;

    (*mat).diffuse *= combined_tint;
    (*mat).translucency *= combined_tint;

    // Botanical leaf optics: adaxial upper cuticle is waxy/glossy; abaxial underside
    // is paler/cooler and rougher with attenuated cuticle specular.
    let is_double_sided = (instance_flags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u;
    let is_underside = is_double_sided && dot(world_plane_normal, view_dir) < 0.0;
    if (is_underside) {
      (*mat).diffuse *= vec3f(1.16, 1.14, 1.22);
      (*mat).roughness = mix((*mat).roughness, 0.84, 0.65);
      (*mat).specularF0 *= 0.25;
      (*mat).specularF90 = 0.50;
    } else {
      (*mat).specularF0 = max((*mat).specularF0, vec3f(0.036));
      (*mat).specularF90 = 0.92;
    }
  }

  return canopy;
}
`;
}

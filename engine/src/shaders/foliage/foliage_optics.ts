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

/** Pure CPU mirror of WGSL `foliage_grove_tint` (world-space 72 m biome coherence + restrained per-tree variance). */
export function foliageGroveTintCpu(originX: number, originZ: number): [number, number, number] {
  const seed = foliageWorldSeedCpu(originX, originZ);
  const px = originX / 72;
  const pz = originZ / 72;
  const ix = Math.floor(px) | 0;
  const iz = Math.floor(pz) | 0;
  const fx = px - ix;
  const fz = pz - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const cell = (cx: number, cz: number): [number, number] => {
    const h = foliagePcgCpu(((Math.imul(cx, 374761393) ^ Math.imul(cz, 668265263)) ^ 0x517cc1b7) >>> 0);
    return [(h & 0xffff) / 65535, ((h >>> 16) & 0xffff) / 65535];
  };
  const c00 = cell(ix, iz);
  const c10 = cell(ix + 1, iz);
  const c01 = cell(ix, iz + 1);
  const c11 = cell(ix + 1, iz + 1);
  const g0 = (c00[0] + (c10[0] - c00[0]) * ux) * (1 - uz) + (c01[0] + (c11[0] - c01[0]) * ux) * uz;
  const g1 = (c00[1] + (c10[1] - c00[1]) * ux) * (1 - uz) + (c01[1] + (c11[1] - c01[1]) * ux) * uz;

  const h1 = foliageRnd01Cpu(seed ^ 0x1a2b3c4d);
  const h2 = foliageRnd01Cpu(seed ^ 0x5e6f7a8b);
  const h3 = foliageRnd01Cpu(seed ^ 0x9c0d1e2f);

  const hueT = g0 * 0.72 + h1 * 0.28;
  const lumaT = g1 * 0.55 + h2 * 0.45;
  const dryT = g0 * 0.65 + h3 * 0.35;

  const hueR = 0.84 + (1.06 - 0.84) * hueT;
  const hueG = 0.95 + (0.99 - 0.95) * hueT;
  const hueB = 0.88 + (0.78 - 0.88) * hueT;
  const luma = 0.76 + (1.08 - 0.76) * lumaT;

  let r = hueR * luma;
  let g = hueG * luma;
  let b = hueB * luma;

  const tDry = Math.max(0, Math.min(1, (dryT - 0.66) / 0.34));
  const dry = tDry * tDry * (3 - 2 * tDry) * 0.34;
  r = r * (1 - dry) + r * 1.12 * dry;
  g = g * (1 - dry) + g * 0.96 * dry;
  b = b * (1 - dry) + b * 0.74 * dry;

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

fn foliage_grove_cell(c: vec2i) -> vec2f {
  let ux = bitcast<u32>(c.x);
  let uz = bitcast<u32>(c.y);
  let h = foliage_pcg(((ux * 374761393u) ^ (uz * 668265263u)) ^ 0x517cc1b7u);
  return vec2f(f32(h & 0xffffu), f32((h >> 16u) & 0xffffu)) * (1.0 / 65535.0);
}

// World-space 72 m regional grove biome palette blended with restrained per-tree micro-variance:
// produces coherent natural temperate forest stands instead of neon per-tree polka-dot noise.
fn foliage_grove_tint(world_origin_xz: vec2f, seed: u32) -> vec3f {
  let p = world_origin_xz * (1.0 / 72.0);
  let i = vec2i(floor(p));
  let f = fract(p);
  let u = f * f * (vec2f(3.0) - 2.0 * f);
  let g00 = foliage_grove_cell(i + vec2i(0, 0));
  let g10 = foliage_grove_cell(i + vec2i(1, 0));
  let g01 = foliage_grove_cell(i + vec2i(0, 1));
  let g11 = foliage_grove_cell(i + vec2i(1, 1));
  let g = mix(mix(g00, g10, u.x), mix(g01, g11, u.x), u.y);

  let h1 = foliage_rnd01(seed ^ 0x1a2b3c4du);
  let h2 = foliage_rnd01(seed ^ 0x5e6f7a8bu);
  let h3 = foliage_rnd01(seed ^ 0x9c0d1e2fu);
  let hue_t = g.x * 0.72 + h1 * 0.28;
  let luma_t = g.y * 0.55 + h2 * 0.45;
  let dry_t = g.x * 0.65 + h3 * 0.35;

  let hue = mix(vec3f(0.84, 0.95, 0.88), vec3f(1.06, 0.99, 0.78), hue_t);
  let luma = mix(0.76, 1.08, luma_t);
  var tint = hue * luma;
  let dry = smoothstep(0.66, 1.0, dry_t) * 0.34;
  tint = mix(tint, tint * vec3f(1.12, 0.96, 0.74), dry);
  return tint;
}

fn foliage_hash32_pair(p_in: vec3i) -> vec2f {
  let ux = bitcast<u32>(p_in.x);
  let uy = bitcast<u32>(p_in.y);
  let uz = bitcast<u32>(p_in.z);
  let h = foliage_pcg((ux * 374761393u) ^ (uy * 668265263u) ^ (uz * 2147483647u));
  let lo = f32(h & 0xffffu) * (1.0 / 65535.0);
  let hi = f32((h >> 16u) & 0xffffu) * (1.0 / 65535.0);
  return vec2f(lo, hi);
}

fn foliage_value_noise_3d_pair(p: vec3f) -> vec2f {
  let i = vec3i(floor(p));
  let f = fract(p);
  let u = f * f * (vec3f(3.0) - 2.0 * f);
  let n000 = foliage_hash32_pair(i + vec3i(0, 0, 0));
  let n100 = foliage_hash32_pair(i + vec3i(1, 0, 0));
  let n010 = foliage_hash32_pair(i + vec3i(0, 1, 0));
  let n110 = foliage_hash32_pair(i + vec3i(1, 1, 0));
  let n001 = foliage_hash32_pair(i + vec3i(0, 0, 1));
  let n101 = foliage_hash32_pair(i + vec3i(1, 0, 1));
  let n011 = foliage_hash32_pair(i + vec3i(0, 1, 1));
  let n111 = foliage_hash32_pair(i + vec3i(1, 1, 1));
  let nx00 = mix(n000, n100, u.x);
  let nx10 = mix(n010, n110, u.x);
  let nx01 = mix(n001, n101, u.x);
  let nx11 = mix(n011, n111, u.x);
  let nxy0 = mix(nx00, nx10, u.y);
  let nxy1 = mix(nx01, nx11, u.y);
  return mix(nxy0, nxy1, u.z);
}

// Per-leaf / twig-cluster micro-variation in prototype object space (sway-locked, 0 swimming).
// R4: extracts both warm/cool hue and luma from a single dual-channel 3D lattice pass (4x less ALU).
fn foliage_leaf_micro_tint(obj_pos: vec3f) -> vec3f {
  let h = foliage_value_noise_3d_pair(obj_pos * 3.4 + vec3f(11.3, 4.7, -8.1));
  let warm_cool = mix(vec3f(1.07, 1.01, 0.87), vec3f(0.93, 1.00, 1.08), h.x);
  let luma = mix(0.89, 1.12, h.y);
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
  sphere_center: vec3f,
  sphere_radius: f32,
}

fn native_canopy_unpack_half(pair: u32) -> vec2f {
  let ao = f32(pair & 0xffu) * (1.0 / 255.0);
  let sky = f32((pair >> 8u) & 0xffu) * (1.0 / 255.0);
  return vec2f(ao, sky);
}

// R4: Fused X-pair voxel fetch. Two adjacent X voxels (2k, 2k+1) share one u32 word,
// halving storage reads whenever x0 is even (or x0 == x1) with 0 extra sampled textures.
fn native_canopy_read_x_lerp(
  voxel_base: u32,
  x0: u32,
  x1: u32,
  iy: u32,
  iz: u32,
  grid_dim: u32,
  fx: f32
) -> vec2f {
  let row_base = (iz * grid_dim + iy) * grid_dim;
  let w0 = voxel_base + ((row_base + x0) >> 1u);
  let word0 = canopy_volume_packed[w0];
  if ((x0 & 1u) == 0u) {
    let v0 = native_canopy_unpack_half(word0 & 0xffffu);
    let v1 = select(native_canopy_unpack_half(word0 >> 16u), v0, x1 == x0);
    return mix(v0, v1, fx);
  }
  let v0 = native_canopy_unpack_half(word0 >> 16u);
  if (x1 == x0) {
    return v0;
  }
  let word1 = canopy_volume_packed[w0 + 1u];
  let v1 = native_canopy_unpack_half(word1 & 0xffffu);
  return mix(v0, v1, fx);
}

// Trilinear lookup into the 64-ray baked 16^3 volumetric canopy occlusion grid.
fn native_sample_canopy_volume(geom_idx: u32, obj_pos: vec3f) -> NativeCanopySample {
  var result = NativeCanopySample(1.0, 1.0, 0.0, vec3f(0.0), 1.0);
  let total_words = arrayLength(&canopy_volume_packed);
  if (total_words < ${CANOPY_VOLUME_HEADER_WORDS}u) {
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
  if (map_word_idx >= total_words) {
    return result;
  }
  let layer_i = bitcast<i32>(canopy_volume_packed[map_word_idx]);
  if (layer_i < 0 || u32(layer_i) >= layer_count) {
    return result;
  }
  let layer = u32(layer_i);
  let meta_base = ${CANOPY_VOLUME_HEADER_WORDS}u + geom_map_count + layer * 4u;
  if (meta_base + 3u >= total_words) {
    return result;
  }
  let words_per_layer = (grid_dim * grid_dim * grid_dim) >> 1u;
  let voxel_base = ${CANOPY_VOLUME_HEADER_WORDS}u + geom_map_count + layer_count * 4u + layer * words_per_layer;
  if (voxel_base + words_per_layer > total_words) {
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

  let c00 = native_canopy_read_x_lerp(voxel_base, p0.x, p1.x, p0.y, p0.z, grid_dim, fr.x);
  let c10 = native_canopy_read_x_lerp(voxel_base, p0.x, p1.x, p1.y, p0.z, grid_dim, fr.x);
  let c01 = native_canopy_read_x_lerp(voxel_base, p0.x, p1.x, p0.y, p1.z, grid_dim, fr.x);
  let c11 = native_canopy_read_x_lerp(voxel_base, p0.x, p1.x, p1.y, p1.z, grid_dim, fr.x);

  let c0 = mix(c00, c10, fr.y);
  let c1 = mix(c01, c11, fr.y);
  let sampled = mix(c0, c1, fr.z);

  result.canopy_ao = sampled.x;
  result.sky_vis = sampled.y;
  result.valid = 1.0;
  result.sphere_center = sphere_center;
  result.sphere_radius = sphere_radius;
  return result;
}

fn native_apply_foliage_optics(
  mat: ptr<function, StandardMaterial>,
  mapped_normal: ptr<function, vec3f>,
  world_pos: vec3f,
  world_plane_normal: vec3f,
  view_dir: vec3f,
  cam_dist: f32,
  instance_flags: u32,
  geom_idx: u32,
  a0: vec4f,
  a1: vec4f,
  a2: vec4f
) -> NativeCanopySample {
  var canopy = NativeCanopySample(1.0, 1.0, 0.0, vec3f(0.0), 1.0);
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
      // Deep botanical interior canopy shadow envelope (matching octahedral_impostor.ts 1:1)
      // carves crisp shadow crevices inside crowns while preserving multi-scattered volume depth.
      let crown_ao = mix(0.24, 1.0, pow(canopy.canopy_ao, 1.15));
      let crown_sky = mix(0.32, 1.0, canopy.sky_vis);
      (*mat).occlusion *= select(mix(0.60, 1.0, canopy.canopy_ao), crown_ao * crown_sky, is_foliage);

      if (is_foliage) {
        // Restrained 18% outward crown normal transfer softens planar card seams while preserving
        // crisp leaf-cluster normal relief and exact 1:1 parity with Octahedral Impostors.
        let rel_obj_n = (obj_pos - canopy.sphere_center) / max(canopy.sphere_radius, 1e-4);
        let crown_vec = rel_obj_n - vec3f(0.0, -0.10, 0.0);
        let crown_len = length(crown_vec);
        if (crown_len > 1e-3) {
          let crown_obj_n = normalize(crown_vec / crown_len + vec3f(0.0, 0.14, 0.0));
          let crown_w_raw = vec3f(dot(a0.xyz, crown_obj_n), dot(a1.xyz, crown_obj_n), dot(a2.xyz, crown_obj_n));
          let crown_w_len = length(crown_w_raw);
          if (crown_w_len > 1e-4) {
            let crown_world_n = crown_w_raw / crown_w_len;
            let blended = normalize(mix(*mapped_normal, crown_world_n, 0.18));
            let is_ds = (instance_flags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u;
            *mapped_normal = select(
              blended,
              normalize(mix(*mapped_normal, crown_world_n, 0.10)),
              is_ds && dot(blended, view_dir) < 0.05
            );
          }
        }
      }
    }
  }

  if (is_foliage) {
    let tree_seed = foliage_world_seed(world_origin.xz);
    let tree_tint = foliage_grove_tint(world_origin.xz, tree_seed);
    let leaf_tint = foliage_leaf_micro_tint(obj_pos);
    let combined_tint = tree_tint * leaf_tint;

    (*mat).diffuse *= combined_tint;
    (*mat).translucency *= combined_tint;

    // Distance-aware SGGX/Toksvig canopy microflake roughness broadening (aligned with
    // octahedral_impostor.ts & ground_cover.ts): preserves crisp waxy cuticle detail up close
    // while preventing mid/far backlit 3D crowns from frosting into white grazing sun glare.
    let dist_aa = smoothstep(18.0, 140.0, cam_dist);
    let microflake_var = mix(0.10, 0.44, dist_aa);
    let broadened_rough = sqrt(clamp((*mat).roughness * (*mat).roughness + microflake_var, 0.42, 0.88));
    (*mat).roughness = max((*mat).roughness, broadened_rough);

    // Botanical leaf optics: adaxial upper cuticle has restrained waxy F0/F90 (porous leaves
    // never approach 92% mirror reflection at grazing backlit angles); abaxial underside is
    // paler/cooler and rougher with attenuated cuticle specular.
    let is_double_sided = (instance_flags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u;
    let is_underside = is_double_sided && dot(world_plane_normal, view_dir) < 0.0;
    if (is_underside) {
      (*mat).diffuse *= vec3f(1.16, 1.14, 1.22);
      (*mat).roughness = max((*mat).roughness, 0.82);
      (*mat).specularF0 *= 0.22;
      (*mat).specularF90 = 0.36;
    } else {
      let leaf_f0 = mix(0.028, 0.020, dist_aa);
      (*mat).specularF0 = min((*mat).specularF0, vec3f(leaf_f0));
      (*mat).specularF90 = mix(0.50, 0.36, dist_aa);
    }
  }

  return canopy;
}
`;
}

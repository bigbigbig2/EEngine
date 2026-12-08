/**
 * Hemi-octahedral impostor math, GPU baker shaders (GBuffer + cell-clamped edge
 * dilation + AlphaCoverage mipmaps), GPU indirect preparation, and single-draw
 * forward MRT renderer with Filament PBR/SSS, VSM shadows, IBL, and temporal seed.
 *
 * Upstream algorithms faithfully ported under permissive MIT/Apache-2.0 licenses:
 * - Godot-Octahedral-Impostors (MIT, commit 706e9a55): hemi-octahedral mapping,
 *   3-frame barycentric parallax blend, and edge dilation.
 * - SamG-Coder/SmartImposter (MIT, commit fe2ac7cc): cell-clamped half-texel mip
 *   padding (atlasUV) and footprint mip selection.
 * - WickedEngine (MIT, commit 0c97cfcd): geometry-indexed atlas table and
 *   GPU-driven drawIndexedIndirect impostor batching.
 * - Google Filament (Apache-2.0, commit 41f996de8f): direct + IBL subsurface BRDF.
 */

import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { LOCAL_LIGHT_TYPES_WGSL } from "../../gpu/GpuLocalLightWorkAbi.js";
import { DIRECTIONAL_LIGHT_DESCRIPTOR, LIGHT_DATABASE_READ_CHUNK } from "../../gpu/LightDatabase.js";
import {
  FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL,
  TEMPORAL_SEED_CODEC_WGSL
} from "../../gpu/FinalPixelAbi.js";
import type { VsmFilterMode } from "../../gpu/GpuVsmFilterAbi.js";
import { atmosphereRuntimeWgsl } from "../atmosphere/runtime.js";
import { LIGHTING_BRDF_MATH_WGSL, LIGHTING_BRDF_TYPES_WGSL } from "../lighting_brdf.js";
import { ENVIRONMENT_BRDF_WGSL } from "../native/native_environment_brdf.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "../native/native_environment_sample.js";
import { nativeLightingCoreWgsl } from "../native/native_local_lighting.js";
import { PRIMARY_SURFACE_MOTION_WGSL } from "../primary_surface_motion.js";
import { SPECULAR_AMBIENT_OCCLUSION_WGSL } from "../specular_ambient_occlusion.js";
import { vsmSamplingWgsl } from "../vsm/vsm_sampling.js";
import { LINEAR_REC709_TO_REC2020_WGSL } from "../working_color.js";
import {
  CANOPY_VOLUME_GRID_DIM,
  FOLIAGE_OPTICS_COMMON_WGSL
} from "./foliage_optics.js";

export const IMPOSTOR_META_STRIDE = 64;
export const IMPOSTOR_VIEW_UNIFORM_BYTES = 432;
export const IMPOSTOR_VIEW_EXPOSURE_OFFSET = 396;
export const IMPOSTOR_IDENTITY_SENTINEL = 0xfffffffe;

export interface Vec3Tuple {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/**
 * Hemi-octahedral direction -> [0, 1]^2 grid coordinate.
 * Faithful port of Godot-Octahedral-Impostors `VecToHemiSphereOct` (commit 706e9a55).
 */
export function octaHemiEncodeCpu(dx: number, dy: number, dz: number): [number, number] {
  const cy = Math.max(dy, 1e-4);
  const len = Math.hypot(dx, cy, dz);
  const nx = len > 1e-8 ? dx / len : 0;
  const ny = len > 1e-8 ? cy / len : 1;
  const nz = len > 1e-8 ? dz / len : 0;
  const sum = Math.abs(nx) + Math.abs(ny) + Math.abs(nz);
  const ox = nx / sum;
  const oz = nz / sum;
  const gx = ox + oz;
  const gy = oz - ox;
  return [
    Math.max(0, Math.min(1, gx * 0.5 + 0.5)),
    Math.max(0, Math.min(1, gy * 0.5 + 0.5))
  ];
}

/**
 * [0, 1]^2 grid coordinate -> unit upper-hemisphere direction (from center to camera).
 * Faithful port of Godot-Octahedral-Impostors `octa_hemisphere_enc` (commit 706e9a55).
 */
export function octaHemiDecodeCpu(u: number, v: number): [number, number, number] {
  const x = u - v;
  const z = -1 + u + v;
  const y = Math.max(0, 1 - Math.abs(x) - Math.abs(z));
  const len = Math.hypot(x, y, z);
  if (len <= 1e-8) return [0, 1, 0];
  return [x / len, y / len, z / len];
}

/**
 * Right-handed orthographic camera basis (right, up, forward-to-camera) for a cell direction.
 * Identical on CPU (baker) and WGSL (runtime virtual plane projection).
 */
export function computeImpostorFrameBasisCpu(
  dx: number,
  dy: number,
  dz: number
): {
  readonly right: readonly [number, number, number];
  readonly up: readonly [number, number, number];
  readonly dir: readonly [number, number, number];
} {
  const len = Math.hypot(dx, dy, dz);
  const fx = len > 1e-8 ? dx / len : 0;
  const fy = len > 1e-8 ? dy / len : 1;
  const fz = len > 1e-8 ? dz / len : 0;
  // Choose a stable reference up vector near the zenith pole.
  const ux = 0;
  const uy = Math.abs(fy) > 0.999 ? 0 : 1;
  const uz = Math.abs(fy) > 0.999 ? -1 : 0;
  // right = normalize(cross(refUp, dir))
  let rx = uy * fz - uz * fy;
  let ry = uz * fx - ux * fz;
  let rz = ux * fy - uy * fx;
  const rLen = Math.hypot(rx, ry, rz);
  rx /= rLen;
  ry /= rLen;
  rz /= rLen;
  // camUp = normalize(cross(dir, right))
  let vx = fy * rz - fz * ry;
  let vy = fz * rx - fx * rz;
  let vz = fx * ry - fy * rx;
  const vLen = Math.hypot(vx, vy, vz);
  vx /= vLen;
  vy /= vLen;
  vz /= vLen;
  return {
    right: [rx, ry, rz],
    up: [vx, vy, vz],
    dir: [fx, fy, fz]
  };
}

/**
 * Computes the 3 hemi-octahedral grid cells and exact barycentric weights
 * (summing to 1.0) surrounding a direction on an N x N grid.
 */
export function computeImpostorTriangleCpu(
  dx: number,
  dy: number,
  dz: number,
  gridSize: number
): {
  readonly f0: readonly [number, number];
  readonly f1: readonly [number, number];
  readonly f2: readonly [number, number];
  readonly weights: readonly [number, number, number];
} {
  if (!Number.isInteger(gridSize) || gridSize < 2) {
    throw new RangeError(`Impostor gridSize must be an integer >= 2; got ${gridSize}`);
  }
  const [u, v] = octaHemiEncodeCpu(dx, dy, dz);
  const maxIdx = gridSize - 1;
  const gx = Math.max(0, Math.min(maxIdx, u * maxIdx));
  const gy = Math.max(0, Math.min(maxIdx, v * maxIdx));
  const bx = Math.min(Math.floor(gx), maxIdx - 1);
  const by = Math.min(Math.floor(gy), maxIdx - 1);
  const fx = gx - bx;
  const fy = gy - by;
  const w0 = Math.min(1 - fx, 1 - fy);
  const w1 = Math.abs(fx - fy);
  const w2 = Math.min(fx, fy);
  const diag = fx > fy ? 1 : 0;
  return {
    f0: [bx, by],
    f1: [bx + diag, by + (1 - diag)],
    f2: [bx + 1, by + 1],
    weights: [w0, w1, w2]
  };
}

/**
 * Pure deterministic stateful hysteresis decision matching `view_geometry_cull.ts`.
 * Returns true if the instance should route to the Impostor track instead of VG.
 */
export function decideImpostorTrackCpu(
  projectedHeightPx: number,
  thresholdPx: number,
  hysteresis: number,
  wasImpostor: boolean
): boolean {
  if (!(thresholdPx > 0) || !Number.isFinite(projectedHeightPx)) {
    return false;
  }
  const h = Math.max(0, Math.min(0.45, hysteresis));
  const low = thresholdPx * (1 - h);
  const high = thresholdPx * (1 + h);
  return wasImpostor ? projectedHeightPx <= high : projectedHeightPx < low;
}

/** Shared WGSL hemi-octahedral encoding, basis, and SmartImposter half-texel atlasUV. */
export const OCTAHEDRAL_IMPOSTOR_MATH_WGSL = /* wgsl */ `
fn octa_hemi_encode(dir_in: vec3f) -> vec2f {
  let d = normalize(vec3f(dir_in.x, max(dir_in.y, 1e-4), dir_in.z));
  let sum = abs(d.x) + abs(d.y) + abs(d.z);
  let o = d / max(sum, 1e-6);
  let g = vec2f(o.x + o.z, o.z - o.x);
  return clamp(g * 0.5 + vec2f(0.5), vec2f(0.0), vec2f(1.0));
}

fn octa_hemi_decode(grid01: vec2f) -> vec3f {
  let x = grid01.x - grid01.y;
  let z = -1.0 + grid01.x + grid01.y;
  let y = max(0.0, 1.0 - abs(x) - abs(z));
  return normalize(vec3f(x, y, z));
}

struct ImpostorBasis {
  right: vec3f,
  up: vec3f,
  dir: vec3f,
}

fn impostor_frame_basis(dir_in: vec3f) -> ImpostorBasis {
  let dir = normalize(dir_in);
  let ref_up = select(vec3f(0.0, 1.0, 0.0), vec3f(0.0, 0.0, -1.0), abs(dir.y) > 0.999);
  let right = normalize(cross(ref_up, dir));
  let up = normalize(cross(dir, right));
  return ImpostorBasis(right, up, dir);
}

// SmartImposter (commit fe2ac7cc) half-texel cell clamp preventing cross-cell bleed at any mip.
fn impostor_atlas_uv(cell: vec2f, local_uv: vec2f, grid_size: f32, cell_res: f32, mip_lod: f32) -> vec2f {
  let pad = min(exp2(mip_lod) * 0.5 / max(cell_res, 1.0), 0.49);
  let clamped = clamp(local_uv, vec2f(pad), vec2f(1.0 - pad));
  return (cell + clamped) / grid_size;
}
`;

/** GPU baker shader: renders mesh submeshes into orthographic 3-MRT GBuffer cells. */
export const IMPOSTOR_BAKE_WGSL = /* wgsl */ `
struct BakeUniform {
  // Ortho basis (xyz = axis, w = unused)
  cam_right: vec4f,
  cam_up: vec4f,
  cam_dir: vec4f,
  // xyz = sphere center in prototype space, w = sphere radius
  sphere: vec4f,
  // rgb = baseColorFactor (linear), a = alphaFactor
  base_color: vec4f,
  // x = roughness, y = metallic, z = ao, w = translucencyWeight
  orm_sss: vec4f,
  // x = alphaCutoff, y = hasBaseTex (0/1), z = isAlphaMasked (0/1), w = reserved
  flags: vec4f,
  // Local submesh transform (model -> prototype space)
  model_0: vec4f,
  model_1: vec4f,
  model_2: vec4f,
  model_3: vec4f,
}

@group(0) @binding(0) var<uniform> bake: BakeUniform;
@group(0) @binding(1) var base_tex: texture_2d<f32>;
@group(0) @binding(2) var base_sampler: sampler;

struct BakeVsIn {
  @location(0) position: vec3f,
  @location(1) normal: vec3f,
  @location(2) uv: vec2f,
}

struct BakeVsOut {
  @builtin(position) clip_pos: vec4f,
  @location(0) obj_normal: vec3f,
  @location(1) uv: vec2f,
  @location(2) linear_depth: f32,
  @location(3) canopy_ao: f32,
}

struct BakeFsOut {
  @location(0) albedo_alpha: vec4f,
  @location(1) normal_depth: vec4f,
  @location(2) orm_sss: vec4f,
}

@vertex
fn vs_bake(in: BakeVsIn) -> BakeVsOut {
  let model = mat4x4f(bake.model_0, bake.model_1, bake.model_2, bake.model_3);
  let p = (model * vec4f(in.position, 1.0)).xyz;
  let n_mat = mat3x3f(bake.model_0.xyz, bake.model_1.xyz, bake.model_2.xyz);
  let obj_n = normalize(n_mat * in.normal);
  let rel = p - bake.sphere.xyz;
  let inv_r = 1.0 / max(bake.sphere.w, 1e-5);
  let x_ndc = dot(rel, bake.cam_right.xyz) * inv_r;
  let y_ndc = dot(rel, bake.cam_up.xyz) * inv_r;
  // 0.0 at front of sphere (+cam_dir * r), 0.5 at center, 1.0 at back (-cam_dir * r)
  let z_lin = 0.5 - dot(rel, bake.cam_dir.xyz) * (0.5 * inv_r);
  var out: BakeVsOut;
  out.clip_pos = vec4f(x_ndc, y_ndc, clamp(z_lin, 0.0, 1.0), 1.0);
  out.obj_normal = obj_n;
  out.uv = in.uv;
  out.linear_depth = clamp(z_lin, 0.0, 1.0);
  // True multi-view hemispherical canopy AO & sky visibility are ray-traced in
  // IMPOSTOR_RAYTRACE_AO_WGSL immediately after cell rasterization.
  out.canopy_ao = 1.0;
  return out;
}

@fragment
fn fs_bake(in: BakeVsOut, @builtin(front_facing) front_facing: bool) -> BakeFsOut {
  var albedo = bake.base_color.rgb;
  var alpha = bake.base_color.a;
  if (bake.flags.y > 0.5) {
    let texel = textureSample(base_tex, base_sampler, in.uv);
    albedo *= texel.rgb;
    alpha *= texel.a;
  }
  if (bake.flags.z > 0.5 && alpha < bake.flags.x) {
    discard;
  }
  let is_foliage = bake.orm_sss.w > 0.0 || bake.flags.z > 0.5;
  var n = normalize(in.obj_normal);
  if (is_foliage) {
    // Double-sided foliage cards frequently carry spherical/dome transferred vertex normals
    // that already point toward the orthographic bake camera even when an arched card's
    // triangle is geometrically back-facing. Aligning into the bake camera hemisphere avoids
    // inverting transferred crown normals downward into the ground.
    if (dot(n, bake.cam_dir.xyz) < 0.0) {
      n = -n;
    }
  } else if (!front_facing) {
    n = -n;
  }
  // Botanical abaxial leaf underside lift during bake so undersides in the atlas
  // match near 3D mesh optics seamlessly.
  if (!front_facing && is_foliage) {
    albedo *= vec3f(1.16, 1.14, 1.22);
  }
  var out: BakeFsOut;
  // Store linear RGB encoded as sRGB-friendly unorm (sRGB encode for rgba8unorm precision)
  let srgb = pow(clamp(albedo, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2));
  out.albedo_alpha = vec4f(srgb, saturate(alpha));
  out.normal_depth = vec4f(n * 0.5 + vec3f(0.5), saturate(in.linear_depth));
  out.orm_sss = vec4f(
    saturate(bake.orm_sss.z * in.canopy_ao),
    saturate(bake.orm_sss.x),
    saturate(bake.orm_sss.y),
    saturate(bake.orm_sss.w)
  );
  return out;
}
`;

/**
 * Multi-view hemispherical ray-traced canopy AO, directional sky visibility,
 * bent vertical sky bias, and 3x3 local normal spread compute pass.
 *
 * Reconstructs each valid texel's exact 3D object-space position inside the
 * prototype bounding sphere and marches rays against all N x N baked
 * orthographic depth maps (e.g. 64 rays on 8x8, 144 rays on 12x12).
 */
export const IMPOSTOR_RAYTRACE_AO_WGSL = /* wgsl */ `
${OCTAHEDRAL_IMPOSTOR_MATH_WGSL}

struct RaytraceAoUniform {
  atlas_size: u32,
  grid_size: u32,
  cell_size: u32,
  alpha_cutoff_bits: u32,
}

@group(0) @binding(0) var<uniform> cfg: RaytraceAoUniform;
@group(0) @binding(1) var in_albedo: texture_2d<f32>;
@group(0) @binding(2) var in_normal_depth: texture_2d<f32>;
@group(0) @binding(3) var in_orm: texture_2d<f32>;
@group(0) @binding(4) var out_orm: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(5) var out_vis: texture_storage_2d<rgba8unorm, write>;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= cfg.atlas_size || id.y >= cfg.atlas_size) {
    return;
  }
  let p = vec2i(id.xy);
  let alb = textureLoad(in_albedo, p, 0);
  let nd = textureLoad(in_normal_depth, p, 0);
  let orm = textureLoad(in_orm, p, 0);

  if (alb.a <= 0.01) {
    textureStore(out_orm, p, orm);
    textureStore(out_vis, p, vec4f(1.0, 1.0, 1.0, 0.5));
    return;
  }

  let grid_f = f32(cfg.grid_size);
  let max_idx = max(grid_f - 1.0, 1.0);
  let cell_i = vec2i(id.xy / cfg.cell_size);
  let local_i = vec2i(id.xy % cfg.cell_size);
  let cell_f = f32(cfg.cell_size);
  let uv = (vec2f(local_i) + vec2f(0.5)) / cell_f;

  let self_dir = octa_hemi_decode(vec2f(cell_i) / max_idx);
  let self_b = impostor_frame_basis(self_dir);
  let z_lin = nd.w;
  // Exact normalized position relative to sphere center in [-1, 1]^3.
  let rel_n =
    self_b.right * (uv.x * 2.0 - 1.0) +
    self_b.up * (1.0 - uv.y * 2.0) +
    self_b.dir * (1.0 - 2.0 * z_lin);
  let obj_n = normalize(nd.xyz * 2.0 - vec3f(1.0));

  let cutoff = max(bitcast<f32>(cfg.alpha_cutoff_bits), 0.12);
  let bias = max(1.6 / cell_f, 0.018);
  let is_foliage = orm.w > 0.01;

  var ao_sum = 0.0;
  var ao_w = 0.0;
  var sky_sum = 0.0;
  var sky_w = 0.0;
  var up_sum = 0.0;
  var up_w = 0.0;

  let n_cells = i32(cfg.grid_size);
  let max_local = i32(cfg.cell_size) - 1;
  for (var ky = 0; ky < n_cells; ky++) {
    for (var kx = 0; kx < n_cells; kx++) {
      let d_k = octa_hemi_decode(vec2f(f32(kx), f32(ky)) / max_idx);
      let bk = impostor_frame_basis(d_k);
      let uk = dot(rel_n, bk.right) * 0.5 + 0.5;
      let vk = 0.5 - dot(rel_n, bk.up) * 0.5;
      let zk = 0.5 - dot(rel_n, bk.dir) * 0.5;

      var trans = 1.0;
      if (uk >= 0.0 && uk <= 1.0 && vk >= 0.0 && vk <= 1.0) {
        let cell_base = vec2i(kx, ky) * i32(cfg.cell_size);
        let tex_coord = vec2i(clamp(vec2i(floor(vec2f(uk, vk) * cell_f)), vec2i(0), vec2i(max_local)));
        let q = cell_base + tex_coord;
        let occ_a = textureLoad(in_albedo, q, 0).a;
        let occ_z = textureLoad(in_normal_depth, q, 0).w;
        if (occ_a >= cutoff && occ_z < zk - bias) {
          let pen = zk - occ_z - bias;
          trans = exp(-pen * 18.0 * occ_a);
        }
      }

      // Foliage uses 35% isotropic + 65% cosine hemisphere weighting; opaque trunks use standard cosine.
      let ndd = saturate(dot(obj_n, d_k));
      let w_hemi = select(max(ndd, 0.08), 0.35 + 0.65 * ndd, is_foliage);
      let w_sky = max(d_k.y, 0.06);
      ao_sum += trans * w_hemi;
      ao_w += w_hemi;
      sky_sum += trans * w_sky;
      sky_w += w_sky;
      up_sum += trans * d_k.y;
      up_w += trans;
    }
  }

  let canopy_ao = saturate(ao_sum / max(ao_w, 1e-4));
  let sky_vis = saturate(sky_sum / max(sky_w, 1e-4));
  let bent_up = saturate(select(0.5, up_sum / max(up_w, 1e-4), up_w > 1e-4));

  // Local 3x3 mip-0 normal coherence -> initial directional normal spread.
  let lo = cell_i * i32(cfg.cell_size);
  let hi = lo + vec2i(max_local);
  var n_acc = vec3f(0.0);
  var n_cnt = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let q = clamp(p + vec2i(dx, dy), lo, hi);
      let qa = textureLoad(in_albedo, q, 0).a;
      if (qa > 0.02) {
        let qn = normalize(textureLoad(in_normal_depth, q, 0).xyz * 2.0 - vec3f(1.0));
        n_acc += qn * qa;
        n_cnt += qa;
      }
    }
  }
  let spread0 = clamp(length(n_acc) / max(n_cnt, 1e-4), 0.22, 1.0);

  let ao_floor = select(0.55, 0.24, is_foliage);
  let baked_ao = saturate(orm.x * mix(ao_floor, 1.0, canopy_ao));
  textureStore(out_orm, p, vec4f(baked_ao, orm.y, orm.z, orm.w));
  textureStore(out_vis, p, vec4f(canopy_ao, sky_vis, spread0, bent_up));
}
`;

/**
 * Bakes a 16^3 volumetric canopy AO & sky-visibility voxel grid per tree prototype
 * from the exact same N x N orthographic depth maps used by the Impostor atlas.
 *
 * Output: 2048 packed u32 words (2 voxels/word: `ao8 | (sky8 << 8)`), consumed in O(1)
 * by NativeSurface for view-independent, flicker-free interior crown AO on near 3D trees.
 */
export const IMPOSTOR_CANOPY_VOLUME_WGSL = /* wgsl */ `
${OCTAHEDRAL_IMPOSTOR_MATH_WGSL}

struct CanopyVolumeBakeUniform {
  atlas_size: u32,
  grid_size: u32,
  cell_size: u32,
  alpha_cutoff_bits: u32,
  layer_word_offset: u32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
}

@group(0) @binding(0) var<uniform> cfg: CanopyVolumeBakeUniform;
@group(0) @binding(1) var in_albedo: texture_2d<f32>;
@group(0) @binding(2) var in_normal_depth: texture_2d<f32>;
@group(0) @binding(3) var<storage, read_write> out_voxels: array<u32>;

fn eval_canopy_voxel(linear_idx: u32) -> vec2f {
  let dim = ${CANOPY_VOLUME_GRID_DIM}u;
  let ix = linear_idx % dim;
  let iy = (linear_idx / dim) % dim;
  let iz = linear_idx / (dim * dim);

  let rel_n = ((vec3f(f32(ix), f32(iy), f32(iz)) + vec3f(0.5)) / f32(dim)) * 2.0 - vec3f(1.0);
  let grid_f = f32(cfg.grid_size);
  let max_idx = max(grid_f - 1.0, 1.0);
  let cell_f = f32(cfg.cell_size);
  let max_local = i32(cfg.cell_size) - 1;
  let cutoff = max(bitcast<f32>(cfg.alpha_cutoff_bits), 0.12);
  let bias = max(2.0 / cell_f, 0.025);

  var ao_sum = 0.0;
  var ao_w = 0.0;
  var sky_sum = 0.0;
  var sky_w = 0.0;

  let n_cells = i32(cfg.grid_size);
  for (var ky = 0; ky < n_cells; ky++) {
    for (var kx = 0; kx < n_cells; kx++) {
      let d_k = octa_hemi_decode(vec2f(f32(kx), f32(ky)) / max_idx);
      let bk = impostor_frame_basis(d_k);
      let uk = dot(rel_n, bk.right) * 0.5 + 0.5;
      let vk = 0.5 - dot(rel_n, bk.up) * 0.5;
      let zk = 0.5 - dot(rel_n, bk.dir) * 0.5;

      var trans = 1.0;
      if (uk >= 0.0 && uk <= 1.0 && vk >= 0.0 && vk <= 1.0) {
        let cell_base = vec2i(kx, ky) * i32(cfg.cell_size);
        let fcoord = vec2f(uk, vk) * cell_f - vec2f(0.5);
        let p0 = vec2i(floor(fcoord));
        // 2x2 filtered occlusion tap keeps the 16^3 volume smooth with zero aliasing.
        var t_acc = 0.0;
        for (var oy = 0; oy <= 1; oy++) {
          for (var ox = 0; ox <= 1; ox++) {
            let local = clamp(p0 + vec2i(ox, oy), vec2i(0), vec2i(max_local));
            let q = cell_base + local;
            let occ_a = textureLoad(in_albedo, q, 0).a;
            let occ_z = textureLoad(in_normal_depth, q, 0).w;
            var tap = 1.0;
            if (occ_a >= cutoff && occ_z < zk - bias) {
              let pen = zk - occ_z - bias;
              tap = exp(-pen * 15.0 * occ_a);
            }
            t_acc += tap;
          }
        }
        trans = t_acc * 0.25;
      }

      let w_sky = max(d_k.y, 0.06);
      ao_sum += trans;
      ao_w += 1.0;
      sky_sum += trans * w_sky;
      sky_w += w_sky;
    }
  }

  return vec2f(saturate(ao_sum / max(ao_w, 1e-4)), saturate(sky_sum / max(sky_w, 1e-4)));
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let word_count = (${CANOPY_VOLUME_GRID_DIM}u * ${CANOPY_VOLUME_GRID_DIM}u * ${CANOPY_VOLUME_GRID_DIM}u) >> 1u;
  if (id.x >= word_count) {
    return;
  }
  let v0 = eval_canopy_voxel(id.x * 2u);
  let v1 = eval_canopy_voxel(id.x * 2u + 1u);
  let a0 = u32(round(v0.x * 255.0)) & 0xffu;
  let s0 = u32(round(v0.y * 255.0)) & 0xffu;
  let a1 = u32(round(v1.x * 255.0)) & 0xffu;
  let s1 = u32(round(v1.y * 255.0)) & 0xffu;
  let dst_idx = cfg.layer_word_offset + id.x;
  if (dst_idx < arrayLength(&out_voxels)) {
    out_voxels[dst_idx] = a0 | (s0 << 8u) | (a1 << 16u) | (s1 << 24u);
  }
}
`;

/**
 * Cell-clamped edge dilation compute shader (Godot dilatate_pipeline port).
 * Bleeds RGB albedo, normal+depth, ORM, and canopyVis into transparent neighbors
 * strictly within each octahedral cell so bilinear filtering never creates dark halos.
 */
export const IMPOSTOR_DILATE_WGSL = /* wgsl */ `
struct DilateUniform {
  atlas_size: u32,
  cell_size: u32,
  _pad0: u32,
  _pad1: u32,
}

@group(0) @binding(0) var<uniform> cfg: DilateUniform;
@group(0) @binding(1) var in_albedo: texture_2d<f32>;
@group(0) @binding(2) var in_normal_depth: texture_2d<f32>;
@group(0) @binding(3) var in_orm: texture_2d<f32>;
@group(0) @binding(4) var in_vis: texture_2d<f32>;
@group(0) @binding(5) var out_albedo: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(6) var out_normal_depth: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(7) var out_orm: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(8) var out_vis: texture_storage_2d<rgba8unorm, write>;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= cfg.atlas_size || id.y >= cfg.atlas_size) {
    return;
  }
  let p = vec2i(id.xy);
  let c_alb = textureLoad(in_albedo, p, 0);
  let c_nd = textureLoad(in_normal_depth, p, 0);
  let c_orm = textureLoad(in_orm, p, 0);
  let c_vis = textureLoad(in_vis, p, 0);
  if (c_alb.a > 0.01) {
    textureStore(out_albedo, p, c_alb);
    textureStore(out_normal_depth, p, c_nd);
    textureStore(out_orm, p, c_orm);
    textureStore(out_vis, p, c_vis);
    return;
  }
  let cell = vec2i(id.xy / cfg.cell_size);
  let lo = cell * i32(cfg.cell_size);
  let hi = lo + vec2i(i32(cfg.cell_size) - 1);
  var sum_alb = vec3f(0.0);
  var sum_nd = vec4f(0.0);
  var sum_orm = vec4f(0.0);
  var sum_vis = vec4f(0.0);
  var weight = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      if (dx == 0 && dy == 0) {
        continue;
      }
      let q = clamp(p + vec2i(dx, dy), lo, hi);
      let n_alb = textureLoad(in_albedo, q, 0);
      if (n_alb.a > 0.01 || any(n_alb.rgb > vec3f(0.002))) {
        let w = select(0.7, 1.0, dx == 0 || dy == 0);
        sum_alb += n_alb.rgb * w;
        sum_nd += textureLoad(in_normal_depth, q, 0) * w;
        sum_orm += textureLoad(in_orm, q, 0) * w;
        sum_vis += textureLoad(in_vis, q, 0) * w;
        weight += w;
      }
    }
  }
  if (weight > 0.0) {
    let inv_w = 1.0 / weight;
    textureStore(out_albedo, p, vec4f(sum_alb * inv_w, 0.0));
    textureStore(out_normal_depth, p, sum_nd * inv_w);
    textureStore(out_orm, p, sum_orm * inv_w);
    textureStore(out_vis, p, sum_vis * inv_w);
  } else {
    textureStore(out_albedo, p, c_alb);
    textureStore(out_normal_depth, p, c_nd);
    textureStore(out_orm, p, c_orm);
    textureStore(out_vis, p, c_vis);
  }
}
`;

/**
 * Cell-clamped AlphaCoverage-preserving mip downsample compute pass.
 * Downsamples strictly within each octahedral cell, weighting RGB/Normal/ORM/CanopyVis
 * by valid coverage, boosting mip alpha to preserve silhouette density at distance,
 * and propagating true Toksvig/SmartImposter vector-averaged normal spread.
 */
export const IMPOSTOR_MIP_WGSL = /* wgsl */ `
struct MipUniform {
  dst_size: u32,
  dst_cell_size: u32,
  src_size: u32,
  _pad: u32,
}

@group(0) @binding(0) var<uniform> cfg: MipUniform;
@group(0) @binding(1) var src_albedo: texture_2d<f32>;
@group(0) @binding(2) var src_normal_depth: texture_2d<f32>;
@group(0) @binding(3) var src_orm: texture_2d<f32>;
@group(0) @binding(4) var src_vis: texture_2d<f32>;
@group(0) @binding(5) var dst_albedo: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(6) var dst_normal_depth: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(7) var dst_orm: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(8) var dst_vis: texture_storage_2d<rgba8unorm, write>;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= cfg.dst_size || id.y >= cfg.dst_size) {
    return;
  }
  let p = vec2i(id.xy);
  let base = p * 2;
  let max_coord = vec2i(i32(cfg.src_size) - 1);
  var sum_rgb = vec3f(0.0);
  var sum_n = vec3f(0.0);
  var sum_d = 0.0;
  var sum_orm = vec4f(0.0);
  var sum_vis = vec4f(0.0);
  var cov_w = 0.0;
  var alpha_sum = 0.0;
  var pass_count = 0.0;
  var fallback_rgb = vec3f(0.0);
  var fallback_nd = vec4f(0.0);
  var fallback_orm = vec4f(0.0);
  var fallback_vis = vec4f(0.0);
  for (var dy = 0; dy < 2; dy++) {
    for (var dx = 0; dx < 2; dx++) {
      let q = min(base + vec2i(dx, dy), max_coord);
      let a = textureLoad(src_albedo, q, 0);
      let nd = textureLoad(src_normal_depth, q, 0);
      let o = textureLoad(src_orm, q, 0);
      let v = textureLoad(src_vis, q, 0);
      alpha_sum += a.a;
      if (a.a >= 0.40) {
        pass_count += 1.0;
      }
      fallback_rgb += a.rgb * 0.25;
      fallback_nd += nd * 0.25;
      fallback_orm += o * 0.25;
      fallback_vis += v * 0.25;
      if (a.a > 0.02) {
        let src_spread = clamp(v.z, 0.18, 1.0);
        let raw_n = normalize(nd.xyz * 2.0 - vec3f(1.0));
        sum_rgb += a.rgb * a.a;
        // Scale by child spread so vector length accumulates true hierarchical normal variance.
        sum_n += raw_n * (a.a * src_spread);
        sum_d += nd.w * a.a;
        sum_orm += o * a.a;
        sum_vis += v * a.a;
        cov_w += a.a;
      }
    }
  }
  // AlphaCoverage preservation: keep thin leafy crowns visually dense across distant mips.
  let avg_alpha = alpha_sum * 0.25;
  let cov_boost = mix(avg_alpha, max(avg_alpha, pass_count * 0.30), 0.42);
  let out_alpha = saturate(cov_boost);
  if (cov_w > 1e-4) {
    let inv_w = 1.0 / cov_w;
    let avg_n_vec = sum_n * inv_w;
    let n_len = length(avg_n_vec);
    let out_n = select(vec3f(0.0, 1.0, 0.0), avg_n_vec / n_len, n_len > 1e-5);
    let out_spread = clamp(n_len, 0.18, 1.0);
    let avg_vis = sum_vis * inv_w;
    textureStore(dst_albedo, p, vec4f(sum_rgb * inv_w, out_alpha));
    textureStore(dst_normal_depth, p, vec4f(out_n * 0.5 + vec3f(0.5), saturate(sum_d * inv_w)));
    textureStore(dst_orm, p, sum_orm * inv_w);
    textureStore(dst_vis, p, vec4f(avg_vis.x, avg_vis.y, out_spread, avg_vis.w));
  } else {
    textureStore(dst_albedo, p, vec4f(fallback_rgb, 0.0));
    textureStore(dst_normal_depth, p, fallback_nd);
    textureStore(dst_orm, p, fallback_orm);
    textureStore(dst_vis, p, fallback_vis);
  }
}
`;

/**
 * Prepares `drawIndexedIndirect` arguments (6 indices × visible impostor count)
 * and updates the 1-bit `impostor_next_bitmap` for next frame's hysteresis.
 */
export const IMPOSTOR_PREPARE_INDIRECT_WGSL = /* wgsl */ `
struct VisibleIndexListRead {
  count: u32,
  items: array<u32>,
}

struct ImpostorPrepareUniform {
  max_instances: u32,
  bitmap_words: u32,
  _pad0: u32,
  _pad1: u32,
}

@group(0) @binding(0) var<uniform> prep: ImpostorPrepareUniform;
@group(0) @binding(1) var<storage, read> visible_impostors: VisibleIndexListRead;
@group(0) @binding(2) var<storage, read_write> indirect_args: array<u32>;
@group(0) @binding(3) var<storage, read_write> next_bitmap: array<atomic<u32>>;

@compute @workgroup_size(64)
fn write_args(@builtin(global_invocation_id) id: vec3u) {
  if (id.x == 0u) {
    let count = min(visible_impostors.count, prep.max_instances);
    indirect_args[0] = 18u;    // indexCount (6 triangles forming a tight circumscribed octagon)
    indirect_args[1] = count;  // instanceCount
    indirect_args[2] = 0u;     // firstIndex
    indirect_args[3] = 0u;     // baseVertex
    indirect_args[4] = 0u;     // firstInstance
  }
}

@compute @workgroup_size(64)
fn stamp_bitmap(@builtin(global_invocation_id) id: vec3u) {
  let count = min(visible_impostors.count, prep.max_instances);
  if (id.x >= count || id.x >= arrayLength(&visible_impostors.items)) {
    return;
  }
  let slot = visible_impostors.items[id.x];
  let word = slot >> 5u;
  let bit = 1u << (slot & 31u);
  if (word < prep.bitmap_words && word < arrayLength(&next_bitmap)) {
    atomicOr(&next_bitmap[word], bit);
  }
}
`;

/**
 * Shared ImpostorViewUniform (432 bytes), OctahedralImpostorMeta (64 bytes), and
 * virtual-plane UV + parallax helper shared by Visibility Raster (Scope 329) and
 * 1x Deferred Compute Shade (Scope 331).
 */
const IMPOSTOR_COMMON_STRUCTS_WGSL = /* wgsl */ `
struct ImpostorViewUniform {
  view_matrix: mat4x4f,
  projection_matrix: mat4x4f,
  view_projection: mat4x4f,
  inverse_view_projection: mat4x4f,
  previous_view: mat4x4f,
  previous_projection: mat4x4f,
  // xyz: camera world pos, w: preExposure
  camera_pos_exposure: vec4f,
  // xy: viewport width/height, z: alphaCutoff, w: depthParallaxScale
  viewport_params: vec4f,
  // x: worldToUnit, y: frameIndex, z: hasPreviousCamera (0/1), w: mipBias
  options: vec4f,
}

struct OctahedralImpostorMeta {
  // xyz: local sphere center, w: local sphere radius
  sphere: vec4f,
  // x: gridSize, y: cellSize, z: mipCount, w: alphaCutoff
  grid: vec4f,
  // rgb: subsurfaceColor (linear), a: translucencyWeight multiplier
  subsurface_color: vec4f,
  // x: subsurfacePower, y: subsurfaceThickness, z: depthScale, w: reserved
  subsurface_params: vec4f,
}

fn impostor_virtual_plane_uv(
  b: ImpostorBasis,
  rel_plane_obj: vec3f,
  ray_obj: vec3f,
  radius: f32
) -> vec4f {
  let denom = dot(ray_obj, b.dir);
  var hit_plane = rel_plane_obj;
  if (abs(denom) > 1e-4) {
    let t = -dot(rel_plane_obj, b.dir) / denom;
    hit_plane = rel_plane_obj + ray_obj * t;
  }
  let inv_diam = 0.5 / max(radius, 1e-5);
  let uv = vec2f(
    dot(hit_plane, b.right) * inv_diam + 0.5,
    0.5 - dot(hit_plane, b.up) * inv_diam
  );
  let ray_n = normalize(ray_obj);
  let proj_n = max(dot(ray_n, -b.dir), 0.25);
  let par = vec2f(
    dot(ray_n, b.right) / proj_n,
    -dot(ray_n, b.up) / proj_n
  );
  return vec4f(uv, par);
}
`;

/**
 * Volumetric depth-shell ray-marching inside the prototype bounding sphere.
 * Used exclusively by Scope 329 (`fs_impostor_vis`); Scope 331 (`cs_impostor_shade`)
 * reconstructs the exact marched surface directly from hardware reverse-Z depth
 * with zero duplicate ray-marching.
 */
const IMPOSTOR_SPHERE_MARCH_WGSL = /* wgsl */ `
struct ImpostorMarchHit {
  hit: bool,
  t: f32,
  p_n: vec3f,
}

const IMPOSTOR_DEPTH_SHELL: f32 = 0.14;

fn impostor_march_in_frame(uv: vec2f) -> bool {
  return all(uv >= vec2f(0.0)) && all(uv <= vec2f(1.0));
}

// Volumetric depth-shell ray-march inside the prototype bounding sphere.
// Adapted from SamG-Coder/SmartImposter (MIT, forest/march.wgsl::march_frame)
// with adaptive stepping and 6-iteration binary surface refinement.
fn impostor_march_sphere(
  o_n: vec3f,
  d_n: vec3f,
  cell: vec2f,
  grid_n: f32,
  cell_res: f32,
  mip_lod: f32,
  layer: i32,
  cutoff: f32
) -> ImpostorMarchHit {
  let b_dot = dot(o_n, d_n);
  let c_val = dot(o_n, o_n) - 1.0;
  let disc = b_dot * b_dot - c_val;
  if (disc <= 0.0) {
    return ImpostorMarchHit(false, 0.0, vec3f(0.0));
  }
  let sq = sqrt(disc);
  let t0 = max(-b_dot - sq, 0.0);
  let t1 = -b_dot + sq;
  if (!(t0 < t1)) {
    return ImpostorMarchHit(false, 0.0, vec3f(0.0));
  }

  let max_idx = max(grid_n - 1.0, 1.0);
  let b = impostor_frame_basis(octa_hemi_decode(cell / max_idx));
  let A = vec3f(
    dot(o_n, b.right) * 0.5 + 0.5,
    0.5 - dot(o_n, b.up) * 0.5,
    0.5 - dot(o_n, b.dir) * 0.5
  );
  let B = vec3f(
    dot(d_n, b.right) * 0.5,
    -dot(d_n, b.up) * 0.5,
    -dot(d_n, b.dir) * 0.5
  );

  let march_lod = floor(mip_lod + 0.5);
  let depth_span = abs(B.z) * (t1 - t0);
  let steps = clamp(i32(ceil(depth_span / (1.05 * IMPOSTOR_DEPTH_SHELL))), 6, 12);
  let dt = (t1 - t0) / f32(steps);
  let solid_alpha_floor = max(cutoff * 0.45, 0.04);

  var t_prev = t0;
  var inside = false;
  for (var i = 0; i <= steps; i++) {
    let t = t0 + dt * f32(i);
    let s = A + B * t;
    var sol = false;
    var sample_a = 0.0;
    if (impostor_march_in_frame(s.xy)) {
      let auv = impostor_atlas_uv(cell, s.xy, grid_n, cell_res, march_lod);
      sample_a = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, auv, layer, march_lod).a;
      if (sample_a > solid_alpha_floor) {
        let z_surf = textureSampleLevel(impostor_normal_depth, impostor_sampler, auv, layer, march_lod).w;
        sol = s.z >= z_surf && s.z <= z_surf + IMPOSTOR_DEPTH_SHELL;
      }
    }
    if (i == 0) {
      if (sol && sample_a >= cutoff) {
        return ImpostorMarchHit(true, t, o_n + d_n * t);
      }
      inside = sol;
      t_prev = t;
      continue;
    }
    if (inside) {
      inside = sol;
      t_prev = t;
      continue;
    }
    if (sol) {
      var lo = t_prev;
      var hi = t;
      for (var k = 0; k < 4; k++) {
        let mid = 0.5 * (lo + hi);
        let sm = A + B * mid;
        var mid_sol = false;
        if (impostor_march_in_frame(sm.xy)) {
          let muv = impostor_atlas_uv(cell, sm.xy, grid_n, cell_res, march_lod);
          let ma = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, muv, layer, march_lod).a;
          if (ma > solid_alpha_floor) {
            let mz = textureSampleLevel(impostor_normal_depth, impostor_sampler, muv, layer, march_lod).w;
            mid_sol = sm.z >= mz && sm.z <= mz + IMPOSTOR_DEPTH_SHELL;
          }
        }
        if (mid_sol) {
          hi = mid;
        } else {
          lo = mid;
        }
      }
      let sh = A + B * hi;
      if (impostor_march_in_frame(sh.xy)) {
        let huv = impostor_atlas_uv(cell, sh.xy, grid_n, cell_res, mip_lod);
        let ha = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, huv, layer, mip_lod).a;
        if (ha >= cutoff) {
          return ImpostorMarchHit(true, hi, o_n + d_n * hi);
        }
      }
      inside = true;
    }
    t_prev = t;
  }
  return ImpostorMarchHit(false, 0.0, vec3f(0.0));
}
`;

/**
 * Scope 329: Ultra-light single drawIndexedIndirect Visibility Raster pass.
 * Writes ONLY r32uint (instance_slot + 1u, 4 B/sample <= 32 B) + reverse-Z frag_depth,
 * eliminating 15-25x overdraw on VSM, IBL, Filament SSS, and TemporalSeed.
 */
export const IMPOSTOR_VISIBILITY_RASTER_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${OCTAHEDRAL_IMPOSTOR_MATH_WGSL}
${IMPOSTOR_COMMON_STRUCTS_WGSL}
${IMPOSTOR_SPHERE_MARCH_WGSL}

struct VisibleIndexListRead {
  count: u32,
  items: array<u32>,
}

// Group 0: View + Instance & Prototype Metadata (4 storage buffers in VS <= 8)
@group(0) @binding(0) var<uniform> imp_view: ImpostorViewUniform;
@group(0) @binding(1) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage, read> visible_impostors: VisibleIndexListRead;
@group(0) @binding(3) var<storage, read> geometry_to_impostor: array<i32>;
@group(0) @binding(4) var<storage, read> impostor_metas: array<OctahedralImpostorMeta>;

// Group 1: Albedo+Alpha and Normal+Depth 2D Array Atlases (2 textures + 1 sampler)
@group(1) @binding(0) var impostor_albedo_alpha: texture_2d_array<f32>;
@group(1) @binding(1) var impostor_normal_depth: texture_2d_array<f32>;
@group(1) @binding(2) var impostor_sampler: sampler;

struct VsOut {
  @builtin(position) clip_pos: vec4f,
  @location(0) @interpolate(flat) instance_slot: u32,
  @location(1) @interpolate(flat) layer_index: u32,
  @location(2) @interpolate(flat) frame01: vec4f,
  @location(3) @interpolate(flat) frame2_mip: vec4f,
  @location(4) @interpolate(flat) weights: vec3f,
  @location(5) uv01: vec4f,
  @location(6) uv2_rad: vec4f,
  @location(7) par01: vec4f,
  @location(8) par2_scale: vec4f,
  @location(9) world_pos: vec3f,
  @location(10) @interpolate(flat) ray_o_n: vec3f,
  @location(11) ray_p_n: vec3f,
}

@vertex
fn vs_impostor_vis(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) inst_idx: u32
) -> VsOut {
  var out: VsOut;
  out.clip_pos = vec4f(0.0, 0.0, 0.0, 0.0);
  if (inst_idx >= visible_impostors.count || inst_idx >= arrayLength(&visible_impostors.items)) {
    return out;
  }
  let slot = visible_impostors.items[inst_idx];
  if (slot >= arrayLength(&source_instances)) {
    return out;
  }
  let instance = source_instances[slot];
  let geom_idx = instance.geometry_record_index;
  if (geom_idx >= arrayLength(&geometry_to_impostor)) {
    return out;
  }
  let layer_i = geometry_to_impostor[geom_idx];
  if (layer_i < 0 || u32(layer_i) >= arrayLength(&impostor_metas)) {
    return out;
  }
  let layer = u32(layer_i);
  let imp_meta = impostor_metas[layer];

  let m = eengine_instance_current_object_to_world(instance);
  let sx = length(m[0].xyz);
  let sy = length(m[1].xyz);
  let sz = length(m[2].xyz);
  let world_scale = max(max(sx, sy), max(sz, 1e-5));
  let world_center = (m * vec4f(imp_meta.sphere.xyz, 1.0)).xyz;
  let world_radius = imp_meta.sphere.w * world_scale;

  let cam_pos = imp_view.camera_pos_exposure.xyz;
  let to_cam = cam_pos - world_center;
  let dist = length(to_cam);
  if (dist <= 1e-4) {
    return out;
  }
  let to_cam_dir = to_cam / dist;

  let safe_denom = sqrt(max(dist * dist - world_radius * world_radius, world_radius * world_radius * 0.25));
  let half_extent = world_radius * (dist / safe_denom);

  let q_basis = impostor_frame_basis(to_cam_dir);
  // Tight circumscribed regular octagon around the projected bounding sphere disk
  // (tan(22.5 deg) ~= 0.4142, padded slightly to 0.422 for zero silhouette clipping)
  // eliminates ~17.2% guaranteed-empty square billboard corner fragment launches.
  var oct_corners = array<vec2f, 8>(
    vec2f(-0.422, -1.004),
    vec2f( 0.422, -1.004),
    vec2f( 1.004, -0.422),
    vec2f( 1.004,  0.422),
    vec2f( 0.422,  1.004),
    vec2f(-0.422,  1.004),
    vec2f(-1.004,  0.422),
    vec2f(-1.004, -0.422)
  );
  let oct_c = oct_corners[vid & 7u];
  let quad_offset_world = (q_basis.right * oct_c.x + q_basis.up * oct_c.y) * half_extent;
  let quad_world = world_center + quad_offset_world;

  let r0 = m[0].xyz / max(sx, 1e-6);
  let r1 = m[1].xyz / max(sy, 1e-6);
  let r2 = m[2].xyz / max(sz, 1e-6);
  let inv_rot = transpose(mat3x3f(r0, r1, r2));
  let view_dir_obj = normalize(inv_rot * to_cam_dir);
  let rel_corner_obj = (inv_rot * quad_offset_world) / world_scale;
  let ray_world = quad_world - cam_pos;
  let ray_obj = inv_rot * ray_world;

  let grid_n = imp_meta.grid.x;
  let max_idx = grid_n - 1.0;
  let g01 = octa_hemi_encode(view_dir_obj);
  let g = clamp(g01 * max_idx, vec2f(0.0), vec2f(max_idx));
  let base = min(floor(g), vec2f(max_idx - 1.0));
  let fr = g - base;
  let w0 = min(1.0 - fr.x, 1.0 - fr.y);
  let w1 = abs(fr.x - fr.y);
  let w2 = min(fr.x, fr.y);
  let diag = select(0.0, 1.0, fr.x > fr.y);
  let f0 = base;
  let f1 = base + vec2f(diag, 1.0 - diag);
  let f2 = base + vec2f(1.0, 1.0);

  let b0 = impostor_frame_basis(octa_hemi_decode(f0 / max_idx));
  let b1 = impostor_frame_basis(octa_hemi_decode(f1 / max_idx));
  let b2 = impostor_frame_basis(octa_hemi_decode(f2 / max_idx));
  let vp0 = impostor_virtual_plane_uv(b0, rel_corner_obj, ray_obj, imp_meta.sphere.w);
  let vp1 = impostor_virtual_plane_uv(b1, rel_corner_obj, ray_obj, imp_meta.sphere.w);
  let vp2 = impostor_virtual_plane_uv(b2, rel_corner_obj, ray_obj, imp_meta.sphere.w);

  let proj_px = (world_radius * 2.0) * (imp_view.viewport_params.y * abs(imp_view.projection_matrix[1][1]) * 0.5) / max(dist, 0.01);
  let cell_res = imp_meta.grid.y;
  let mip_exact = log2(max(cell_res / max(proj_px, 1.0), 1.0));
  let mip_lod = clamp(mip_exact + imp_view.options.w, 0.0, max(imp_meta.grid.z - 1.0, 0.0));

  out.clip_pos = imp_view.view_projection * vec4f(quad_world, 1.0);
  out.instance_slot = slot;
  out.layer_index = layer;
  out.frame01 = vec4f(f0, f1);
  out.frame2_mip = vec4f(f2, mip_lod, cell_res);
  out.weights = vec3f(w0, w1, w2);
  out.uv01 = vec4f(vp0.xy, vp1.xy);
  out.uv2_rad = vec4f(vp2.xy, world_radius, grid_n);
  out.par01 = vec4f(vp0.zw, vp1.zw);
  out.par2_scale = vec4f(vp2.zw, imp_meta.subsurface_params.z, world_scale);
  out.world_pos = quad_world;
  out.ray_o_n = (inv_rot * to_cam) / max(world_radius, 1e-5);
  out.ray_p_n = (inv_rot * quad_offset_world) / max(world_radius, 1e-5);
  return out;
}

struct VisFsOut {
  @builtin(frag_depth) depth: f32,
  @location(0) vis: u32,
}

@fragment
fn fs_impostor_vis(in: VsOut) -> VisFsOut {
  let layer = i32(in.layer_index);
  let grid_n = in.uv2_rad.w;
  let cell_res = in.frame2_mip.w;
  let mip_lod = in.frame2_mip.z;
  let imp_meta = impostor_metas[in.layer_index];
  let cutoff = max(imp_meta.grid.w, imp_view.viewport_params.z);
  let w = in.weights;
  let cam_pos = imp_view.camera_pos_exposure.xyz;

  var dom_frame = in.frame01.xy;
  var dom_uv = in.uv01.xy;
  if (w.y >= w.x && w.y >= w.z) {
    dom_frame = in.frame01.zw;
    dom_uv = in.uv01.zw;
  } else if (w.z >= w.x && w.z >= w.y) {
    dom_frame = in.frame2_mip.xy;
    dom_uv = in.uv2_rad.xy;
  }

  let depth_scale = in.par2_scale.z * imp_view.viewport_params.w;
  var p_world = in.world_pos;
  var depth_norm = 0.5;
  var marched = false;

  if (mip_lod >= 2.2) {
    // Distant impostor (< 28 px): 1-frame dominant alpha-first reject (1 texture tap on sky corners!)
    let uv = impostor_atlas_uv(dom_frame, dom_uv, grid_n, cell_res, mip_lod);
    let a = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, uv, layer, mip_lod).a;
    if (a < cutoff) {
      discard;
    }
    depth_norm = textureSampleLevel(impostor_normal_depth, impostor_sampler, uv, layer, mip_lod).w;
  } else if (mip_lod < 0.85 && depth_scale > 0.01) {
    // Close / near-mid impostor (> ~72 px): adaptive volumetric depth-shell ray-marching
    // inside the bounding sphere with 4-step binary surface refinement.
    let d_n = normalize(in.ray_p_n - in.ray_o_n);
    let hit = impostor_march_sphere(in.ray_o_n, d_n, dom_frame, grid_n, cell_res, mip_lod, layer, cutoff);
    if (!hit.hit) {
      discard;
    }
    let ray_world_dir = normalize(in.world_pos - cam_pos);
    p_world = cam_pos + ray_world_dir * (hit.t * in.uv2_rad.z);
    marched = true;
  } else {
    // Mid-distance impostor (28..50 px): alpha-first 3-frame reject before depth fetch
    let uv0 = impostor_atlas_uv(in.frame01.xy, in.uv01.xy, grid_n, cell_res, mip_lod);
    let uv1 = impostor_atlas_uv(in.frame01.zw, in.uv01.zw, grid_n, cell_res, mip_lod);
    let uv2 = impostor_atlas_uv(in.frame2_mip.xy, in.uv2_rad.xy, grid_n, cell_res, mip_lod);
    var a0 = 0.0;
    var a1 = 0.0;
    var a2 = 0.0;
    if (w.x > 0.01) { a0 = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, uv0, layer, mip_lod).a; }
    if (w.y > 0.01) { a1 = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, uv1, layer, mip_lod).a; }
    if (w.z > 0.01) { a2 = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, uv2, layer, mip_lod).a; }
    let alpha = a0 * w.x + a1 * w.y + a2 * w.z;
    if (alpha < cutoff) {
      discard;
    }
    var d0 = 0.5;
    var d1 = 0.5;
    var d2 = 0.5;
    if (w.x > 0.01) { d0 = textureSampleLevel(impostor_normal_depth, impostor_sampler, uv0, layer, mip_lod).w; }
    if (w.y > 0.01) { d1 = textureSampleLevel(impostor_normal_depth, impostor_sampler, uv1, layer, mip_lod).w; }
    if (w.z > 0.01) { d2 = textureSampleLevel(impostor_normal_depth, impostor_sampler, uv2, layer, mip_lod).w; }
    let cw = vec3f(w.x * max(a0, 1e-4), w.y * max(a1, 1e-4), w.z * max(a2, 1e-4));
    let bw = cw / max(cw.x + cw.y + cw.z, 1e-5);
    depth_norm = saturate(d0 * bw.x + d1 * bw.y + d2 * bw.z);
  }

  if (!marched) {
    let view_dir = normalize(cam_pos - in.world_pos);
    p_world = in.world_pos + view_dir * ((0.5 - depth_norm) * (2.0 * in.uv2_rad.z));
  }
  let clip = imp_view.view_projection * vec4f(p_world, 1.0);
  var out: VisFsOut;
  out.depth = clamp(clip.z / max(clip.w, 1e-6), 0.0, 1.0);
  out.vis = in.instance_slot + 1u;
  return out;
}
`;

/**
 * Scope 331: 1x full-rate Deferred Compute Shade pass for surviving impostor pixels.
 * Zero overdraw on VSM 13-tap, Takram Sun, 4-tap IBL, Filament SSS, TemporalSeed,
 * and direct identity write (4/4 storage textures, 5/8 storage buffers).
 */
export function octahedralImpostorShadeWgsl(options: {
  readonly vsmFilter: VsmFilterMode | null;
  readonly temporal: boolean;
  readonly physicalSun: boolean;
  readonly hasLights: boolean;
}): string {
  const useVsm = options.vsmFilter !== null;
  const useTemporal = options.temporal;
  const useSun = options.physicalSun;
  const useLights = options.hasLights;
  const lightingCore = useLights
    ? `const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_CHUNK.compile().text}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}`
    : nativeLightingCoreWgsl();
  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${OCTAHEDRAL_IMPOSTOR_MATH_WGSL}
${IMPOSTOR_COMMON_STRUCTS_WGSL}
${FOLIAGE_OPTICS_COMMON_WGSL}
${lightingCore}
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
${ENVIRONMENT_BRDF_WGSL}
${SPECULAR_AMBIENT_OCCLUSION_WGSL}
${LINEAR_REC709_TO_REC2020_WGSL}
${useTemporal ? `${PRIMARY_SURFACE_MOTION_WGSL}\n${TEMPORAL_SEED_CODEC_WGSL}` : ""}
${useVsm ? `${FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL}\n${vsmSamplingWgsl(true, options.vsmFilter!)}` : ""}
${useSun ? atmosphereRuntimeWgsl() : ""}

// Group 0: View + Instance/Atlas Metadata + Visibility & Depth Buffers (3 storage buffers)
@group(0) @binding(0) var<uniform> imp_view: ImpostorViewUniform;
@group(0) @binding(1) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage, read> geometry_to_impostor: array<i32>;
@group(0) @binding(3) var<storage, read> impostor_metas: array<OctahedralImpostorMeta>;
@group(0) @binding(4) var impostor_vis: texture_2d<u32>;
@group(0) @binding(5) var impostor_depth: texture_depth_2d;

// Group 1: Shared Physical Lighting / VSM / IBL (<= 2 storage buffers -> total 5 <= 8)
${useLights ? `@group(1) @binding(0) var<storage, read> node: array<u32>;` : ""}
@group(1) @binding(5) var environment_diffuse: texture_2d<f32>;
@group(1) @binding(6) var environment_specular: texture_2d<f32>;
@group(1) @binding(7) var environment_dfg: texture_2d<f32>;
@group(1) @binding(15) var environment_sampler: sampler;
${
  useVsm
    ? `@group(1) @binding(8) var<uniform> vsm_constants: VsmSamplingConstants;
@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(16) var vsm_atlas_sampler: sampler;`
    : ""
}
${
  useSun
    ? `@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;
@group(1) @binding(14) var solar_transmittance: texture_2d<f32>;
@group(1) @binding(20) var solar_sampler: sampler;`
    : ""
}

// Group 2: Impostor 2D Array Atlases + Output Storage Targets (4 storage textures <= 4)
@group(2) @binding(0) var impostor_albedo_alpha: texture_2d_array<f32>;
@group(2) @binding(1) var impostor_normal_depth: texture_2d_array<f32>;
@group(2) @binding(2) var impostor_orm_sss: texture_2d_array<f32>;
@group(2) @binding(3) var impostor_sampler: sampler;
@group(2) @binding(4) var out_hdr: texture_storage_2d<rgba16float, write>;
${
  useTemporal
    ? `@group(2) @binding(5) var out_seed: texture_storage_2d<rg32uint, write>;
@group(2) @binding(6) var out_response: texture_storage_2d<rgba8unorm, write>;
@group(2) @binding(7) var out_identity: texture_storage_2d<r32uint, write>;`
    : ""
}
@group(2) @binding(8) var impostor_canopy_vis: texture_2d_array<f32>;

@compute @workgroup_size(8, 8)
fn cs_impostor_shade(@builtin(global_invocation_id) id: vec3u) {
  let extent = vec2u(imp_view.viewport_params.xy);
  if (id.x >= extent.x || id.y >= extent.y) {
    return;
  }
  let pixel_i = vec2i(id.xy);
  let raw_vis = textureLoad(impostor_vis, pixel_i, 0).x;
  if (raw_vis == 0u) {
    return;
  }
  let slot = raw_vis - 1u;
  if (slot >= arrayLength(&source_instances)) {
    return;
  }
  let instance = source_instances[slot];
  let geom_idx = instance.geometry_record_index;
  if (geom_idx >= arrayLength(&geometry_to_impostor)) {
    return;
  }
  let layer_i = geometry_to_impostor[geom_idx];
  if (layer_i < 0 || u32(layer_i) >= arrayLength(&impostor_metas)) {
    return;
  }
  let layer = u32(layer_i);
  let imp_meta = impostor_metas[layer];

  let m = eengine_instance_current_object_to_world(instance);
  let sx = length(m[0].xyz);
  let sy = length(m[1].xyz);
  let sz = length(m[2].xyz);
  let world_scale = max(max(sx, sy), max(sz, 1e-5));
  let world_center = (m * vec4f(imp_meta.sphere.xyz, 1.0)).xyz;
  let world_radius = imp_meta.sphere.w * world_scale;

  // Reconstruct exact camera ray through pixel center (reverse-Z near=1, mid=0.5)
  let cam_pos = imp_view.camera_pos_exposure.xyz;
  let uv_screen = (vec2f(id.xy) + vec2f(0.5)) / imp_view.viewport_params.xy;
  let ndc = vec2f(uv_screen.x * 2.0 - 1.0, 1.0 - uv_screen.y * 2.0);
  let p_near = imp_view.inverse_view_projection * vec4f(ndc, 1.0, 1.0);
  let p_far = imp_view.inverse_view_projection * vec4f(ndc, 0.5, 1.0);
  let near_w = p_near.xyz / max(abs(p_near.w), 1e-6);
  let far_w = p_far.xyz / max(abs(p_far.w), 1e-6);
  let ray_dir_world = normalize(far_w - near_w);

  let to_cam = cam_pos - world_center;
  let dist = max(length(to_cam), 1e-4);
  let to_cam_dir = to_cam / dist;
  let denom_q = dot(ray_dir_world, to_cam_dir);
  let t_q = dot(world_center - cam_pos, to_cam_dir) / select(denom_q, -1.0, abs(denom_q) < 1e-5);
  let quad_world = cam_pos + ray_dir_world * t_q;
  let quad_offset_world = quad_world - world_center;

  let r0 = m[0].xyz / max(sx, 1e-6);
  let r1 = m[1].xyz / max(sy, 1e-6);
  let r2 = m[2].xyz / max(sz, 1e-6);
  let r_mat = mat3x3f(r0, r1, r2);
  let inv_rot = transpose(r_mat);
  let view_dir_obj = normalize(inv_rot * to_cam_dir);
  let rel_corner_obj = (inv_rot * quad_offset_world) / world_scale;
  let ray_obj = inv_rot * ray_dir_world;

  let grid_n = imp_meta.grid.x;
  let max_idx = grid_n - 1.0;
  let g01 = octa_hemi_encode(view_dir_obj);
  let g = clamp(g01 * max_idx, vec2f(0.0), vec2f(max_idx));
  let base = min(floor(g), vec2f(max_idx - 1.0));
  let fr = g - base;
  let w = vec3f(min(1.0 - fr.x, 1.0 - fr.y), abs(fr.x - fr.y), min(fr.x, fr.y));
  let diag = select(0.0, 1.0, fr.x > fr.y);
  let f0 = base;
  let f1 = base + vec2f(diag, 1.0 - diag);
  let f2 = base + vec2f(1.0, 1.0);

  let b0 = impostor_frame_basis(octa_hemi_decode(f0 / max_idx));
  let b1 = impostor_frame_basis(octa_hemi_decode(f1 / max_idx));
  let b2 = impostor_frame_basis(octa_hemi_decode(f2 / max_idx));
  let vp0 = impostor_virtual_plane_uv(b0, rel_corner_obj, ray_obj, imp_meta.sphere.w);
  let vp1 = impostor_virtual_plane_uv(b1, rel_corner_obj, ray_obj, imp_meta.sphere.w);
  let vp2 = impostor_virtual_plane_uv(b2, rel_corner_obj, ray_obj, imp_meta.sphere.w);

  let proj_px = (world_radius * 2.0) * (imp_view.viewport_params.y * abs(imp_view.projection_matrix[1][1]) * 0.5) / max(dist, 0.01);
  let cell_res = imp_meta.grid.y;
  let mip_exact = log2(max(cell_res / max(proj_px, 1.0), 1.0));
  let mip_lod = clamp(mip_exact + imp_view.options.w, 0.0, max(imp_meta.grid.z - 1.0, 0.0));

  let depth_scale = imp_meta.subsurface_params.z * imp_view.viewport_params.w;
  let layer_i32 = i32(layer);
  var uv0_p = impostor_atlas_uv(f0, vp0.xy, grid_n, cell_res, mip_lod);
  var uv1_p = impostor_atlas_uv(f1, vp1.xy, grid_n, cell_res, mip_lod);
  var uv2_p = impostor_atlas_uv(f2, vp2.xy, grid_n, cell_res, mip_lod);
  var marched_hit = false;
  var p_world = quad_world;

  // R4: Reconstruct exact marched surface position directly from Scope 329 reverse-Z depth
  // instead of re-executing the volumetric sphere march a second time.
  if (mip_lod < 0.85 && depth_scale > 0.01) {
    let z_ndc = textureLoad(impostor_depth, pixel_i, 0);
    if (z_ndc > 0.0) {
      let clip_hit = imp_view.inverse_view_projection * vec4f(ndc, z_ndc, 1.0);
      let hit_world = clip_hit.xyz / max(abs(clip_hit.w), 1e-6);
      let hit_n_raw = (inv_rot * (hit_world - world_center)) / max(world_radius, 1e-5);
      let hit_n_len = length(hit_n_raw);
      let p_n = select(hit_n_raw, hit_n_raw / hit_n_len, hit_n_len > 1.02);
      marched_hit = true;
      p_world = hit_world;
      let u0 = vec2f(dot(p_n, b0.right) * 0.5 + 0.5, 0.5 - dot(p_n, b0.up) * 0.5);
      let u1 = vec2f(dot(p_n, b1.right) * 0.5 + 0.5, 0.5 - dot(p_n, b1.up) * 0.5);
      let u2 = vec2f(dot(p_n, b2.right) * 0.5 + 0.5, 0.5 - dot(p_n, b2.up) * 0.5);
      uv0_p = impostor_atlas_uv(f0, u0, grid_n, cell_res, mip_lod);
      uv1_p = impostor_atlas_uv(f1, u1, grid_n, cell_res, mip_lod);
      uv2_p = impostor_atlas_uv(f2, u2, grid_n, cell_res, mip_lod);
    }
  }

  var srgb_alb = vec3f(0.0);
  var obj_n_raw = vec3f(0.0, 1.0, 0.0);
  var depth_norm = 0.5;
  var orm = vec4f(1.0, 0.7, 0.0, 0.0);
  var canopy_vis = vec4f(1.0, 1.0, 1.0, 0.5);

  if (mip_lod >= 2.2) {
    // Distant impostor (< 28 px): match Scope 329 dominant-frame 1x lookup (4 taps instead of 12).
    var dom_uv_p = uv0_p;
    if (w.y >= w.x && w.y >= w.z) {
      dom_uv_p = uv1_p;
    } else if (w.z >= w.x && w.z >= w.y) {
      dom_uv_p = uv2_p;
    }
    let a_dom = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, dom_uv_p, layer_i32, mip_lod);
    let nd_dom = textureSampleLevel(impostor_normal_depth, impostor_sampler, dom_uv_p, layer_i32, mip_lod);
    orm = textureSampleLevel(impostor_orm_sss, impostor_sampler, dom_uv_p, layer_i32, mip_lod);
    canopy_vis = textureSampleLevel(impostor_canopy_vis, impostor_sampler, dom_uv_p, layer_i32, mip_lod);
    srgb_alb = a_dom.rgb;
    obj_n_raw = nd_dom.xyz * 2.0 - vec3f(1.0);
    depth_norm = saturate(nd_dom.w);
  } else {
    var a0 = vec4f(0.0);
    var a1 = vec4f(0.0);
    var a2 = vec4f(0.0);
    var nd0 = vec4f(0.5, 1.0, 0.5, 0.5);
    var nd1 = vec4f(0.5, 1.0, 0.5, 0.5);
    var nd2 = vec4f(0.5, 1.0, 0.5, 0.5);
    var o0 = vec4f(1.0, 0.7, 0.0, 0.0);
    var o1 = vec4f(1.0, 0.7, 0.0, 0.0);
    var o2 = vec4f(1.0, 0.7, 0.0, 0.0);
    var v0 = vec4f(1.0, 1.0, 1.0, 0.5);
    var v1 = vec4f(1.0, 1.0, 1.0, 0.5);
    var v2 = vec4f(1.0, 1.0, 1.0, 0.5);
    if (w.x > 0.01) {
      a0 = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, uv0_p, layer_i32, mip_lod);
      nd0 = textureSampleLevel(impostor_normal_depth, impostor_sampler, uv0_p, layer_i32, mip_lod);
      o0 = textureSampleLevel(impostor_orm_sss, impostor_sampler, uv0_p, layer_i32, mip_lod);
      v0 = textureSampleLevel(impostor_canopy_vis, impostor_sampler, uv0_p, layer_i32, mip_lod);
    }
    if (w.y > 0.01) {
      a1 = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, uv1_p, layer_i32, mip_lod);
      nd1 = textureSampleLevel(impostor_normal_depth, impostor_sampler, uv1_p, layer_i32, mip_lod);
      o1 = textureSampleLevel(impostor_orm_sss, impostor_sampler, uv1_p, layer_i32, mip_lod);
      v1 = textureSampleLevel(impostor_canopy_vis, impostor_sampler, uv1_p, layer_i32, mip_lod);
    }
    if (w.z > 0.01) {
      a2 = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, uv2_p, layer_i32, mip_lod);
      nd2 = textureSampleLevel(impostor_normal_depth, impostor_sampler, uv2_p, layer_i32, mip_lod);
      o2 = textureSampleLevel(impostor_orm_sss, impostor_sampler, uv2_p, layer_i32, mip_lod);
      v2 = textureSampleLevel(impostor_canopy_vis, impostor_sampler, uv2_p, layer_i32, mip_lod);
    }
    let cw = vec3f(w.x * max(a0.a, 1e-4), w.y * max(a1.a, 1e-4), w.z * max(a2.a, 1e-4));
    let bw = cw / max(cw.x + cw.y + cw.z, 1e-5);

    srgb_alb = a0.rgb * bw.x + a1.rgb * bw.y + a2.rgb * bw.z;
    obj_n_raw =
      (nd0.xyz * 2.0 - vec3f(1.0)) * bw.x +
      (nd1.xyz * 2.0 - vec3f(1.0)) * bw.y +
      (nd2.xyz * 2.0 - vec3f(1.0)) * bw.z;
    depth_norm = saturate(nd0.w * bw.x + nd1.w * bw.y + nd2.w * bw.z);
    orm = o0 * bw.x + o1 * bw.y + o2 * bw.z;
    canopy_vis = v0 * bw.x + v1 * bw.y + v2 * bw.z;
  }

  var albedo = pow(max(srgb_alb, vec3f(0.0)), vec3f(2.2));
  let obj_n_len = length(obj_n_raw);
  let obj_normal = select(vec3f(0.0, 1.0, 0.0), obj_n_raw / obj_n_len, obj_n_len > 1e-4);

  let world_normal = normalize(r_mat * obj_normal);
  let view_dir = -ray_dir_world;
  if (!marched_hit) {
    p_world = quad_world + view_dir * ((0.5 - depth_norm) * (2.0 * world_radius));
  }

  let canopy_ao = saturate(canopy_vis.x);
  let sky_vis = saturate(canopy_vis.y);
  let normal_spread = clamp(canopy_vis.z, 0.18, 1.0);
  let bent_up = saturate(canopy_vis.w);

  let raw_roughness = clamp(orm.y, 0.08, 1.0);
  let metallic = saturate(orm.z);
  let trans_weight = saturate(orm.w * imp_meta.subsurface_color.w);
  let is_foliage = trans_weight > 0.01;

  // Front-hemisphere normal safety for double-sided foliage prevents inverted/grazing
  // crown texels from triggering F90 mirror sky-reflection whiteouts.
  let raw_ndv = dot(world_normal, view_dir);
  let shade_normal = select(world_normal, -world_normal, is_foliage && raw_ndv < -0.25);
  let shade_ndv = dot(shade_normal, view_dir);
  let refl_normal = select(
    shade_normal,
    normalize(shade_normal + view_dir * max(0.0, 0.14 - shade_ndv)),
    is_foliage && shade_ndv < 0.14
  );

  // Aggregate canopy microflake roughness (Toksvig / SGGX normal-variance broadening):
  // each impostor texel integrates dozens of randomly oriented 3D leaves and undersides,
  // preventing smooth dome-averaged crowns from blasting white plastic GGX sun glint.
  let spread_var = (1.0 - normal_spread) * 0.65 + 0.28;
  let canopy_roughness = sqrt(clamp(raw_roughness * raw_roughness + spread_var, 0.56, 0.88));
  let roughness = select(raw_roughness, canopy_roughness, is_foliage);

  // Per-tree botanical color variation keyed to quantized root XZ (bit-exact with NativeSurface).
  if (is_foliage) {
    let tree_seed = foliage_world_seed(vec2f(m[3].x, m[3].z));
    albedo *= foliage_instance_tint(tree_seed);
  }

  // Combine baked 64-ray canopy AO & upward sky visibility to match NativeSurface + XeGTAO depth.
  let foliage_ao = orm.x * mix(0.24, 0.86, sky_vis) * mix(0.68, 1.0, canopy_ao);
  let ao = saturate(select(orm.x, foliage_ao, is_foliage));
  let diffuse_color = albedo * (1.0 - metallic);
  let dielectric_f0 = select(0.04, 0.022, is_foliage);
  let spec_f0 = mix(vec3f(dielectric_f0), albedo, metallic);

  let no_v = select(saturate(shade_ndv), max(shade_ndv, 0.14), is_foliage);
  let dfg = sample_environment_dfg(environment_dfg, environment_sampler, no_v, roughness);

  var mat: StandardMaterial;
  mat.diffuse = diffuse_color;
  mat.roughness = roughness;
  mat.occlusion = ao;
  mat.specularF0 = spec_f0;
  mat.specularF90 = select(1.0, 0.32, is_foliage);
  mat.energyCompensation = vec3f(1.0);
  mat.emissive = vec3f(0.0);
  mat.translucency = albedo * imp_meta.subsurface_color.rgb;
  mat.translucencyWeight = trans_weight;
  mat.subsurfacePower = max(imp_meta.subsurface_params.x, 0.5);
  mat.subsurfaceThickness = saturate(imp_meta.subsurface_params.y);
  mat.opacity = 1.0;
  mat.coatNormal = shade_normal;
  mat.coatRoughness = 0.04;
  mat.coatFactor = 0.0;

  var geom: SurfaceGeometry;
  geom.position = p_world;
  geom.shading_normal = shade_normal;
  geom.geometric_normal = shade_normal;
  geom.view_direction = view_dir;

  var reflected = ReflectedLight(vec3f(0.0), vec3f(0.0));
  ${
    useLights
      ? `{
    var directional_mask = directional_lights_iteration_mask(&node);
    while (directional_mask != 0u) {
      let dslot = countTrailingZeros(directional_mask);
      directional_mask &= ~(1u << dslot);
      let dsource = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, dslot);
      let dinc = get_directional_light_info(dsource);
      re_direct_physical(dinc, geom, mat, &reflected);
    }
  }`
      : ""
  }
  ${
    useSun
      ? `{
    let sun_dir = normalize(native_physical_sun.sun_direction_world);
    let response = prepare_direct_physical(sun_dir, geom, mat);
    if (direct_physical_can_contribute(response) || is_foliage) {
      let sun_irr = atmosphere_sun_irradiance(p_world, native_physical_sun, solar_transmittance, solar_sampler);
      var sun_vis = 1.0;
      ${
        useVsm
          ? `if ((instance.flags & 4u) != 0u) {
        var inc: GpuPrimitiveTypeTable;
        inc.direction = sun_dir;
        inc.color = vec3f(1.0);
        inc.radius = 0.0;
        inc.distance = 0.0;
        let bias_dir = normalize(shade_normal + sun_dir + vec3f(1e-5));
        let shadow_pos = p_world + bias_dir * min(world_radius * 0.08, 0.45);
        sun_vis = vsm_sample_directional(shadow_pos, shade_normal, inc, id.xy);
      }`
          : ""
      }
      if (ao < 0.999) {
        // Match NativeSurface micro-shadowing + true 64-ray crown internal self-shadowing.
        let micro_aperture = inverseSqrt(1.0000001 - ao);
        let micro_vis = clamp((saturate(dot(shade_normal, sun_dir)) + 0.1) * micro_aperture, 0.0, 1.0);
        let crown_self_vis = select(1.0, mix(0.22, 0.92, canopy_ao * canopy_ao), is_foliage);
        sun_vis = min(sun_vis, micro_vis) * crown_self_vis;
      }
      apply_direct_physical_visible(sun_irr, sun_vis, response, &reflected);
      if (is_foliage) {
        // Normal-spread diffuse softening for sub-pixel foliage clusters (SmartImposter/SGGX):
        // applies strictly to the Lambertian diffuse lobe so GGX V_Smith stays exact & finite!
        let ndl_raw = dot(shade_normal, sun_dir);
        let ndl_soft = foliage_spread_ndl(ndl_raw, normal_spread);
        let diff_delta = (ndl_soft - response.no_l) * sun_vis * RECIPROCAL_PI;
        reflected.diffuse = max(reflected.diffuse + sun_irr * mat.diffuse * diff_delta, vec3f(0.0));
        // Subtle albedo-tinted grazing crown rim sheen (broadened roughness prevents white glare).
        let sheen = foliage_crown_fresnel_sheen(shade_normal, view_dir, sun_dir, roughness, dielectric_f0);
        reflected.specular += sun_irr * sun_vis * canopy_ao * sheen * (albedo * 0.45);
      }
    }
  }`
      : ""
  }

  // Bent vertical sky bias lifts diffuse IBL lookup slightly toward unobstructed zenith sky.
  let ibl_dir = select(
    shade_normal,
    normalize(mix(shade_normal, vec3f(0.0, 1.0, 0.0), bent_up * (1.0 - normal_spread) * 0.45)),
    is_foliage
  );
  let irr_env = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, ibl_dir, 0u);
  let refl_dir = reflect(-view_dir, refl_normal);
  let rad_env = sample_native_environment_atlas(environment_specular, environment_sampler, refl_dir, roughness);
  let spec_ao = eengine_specular_ao_lagarde(no_v, ao, roughness);
  let spec_dfg = select(
    environment_dfg_multi_scatter(dfg, spec_f0),
    spec_f0 * dfg.y + (vec3f(mat.specularF90) - spec_f0) * dfg.x,
    is_foliage
  );
  let diff_energy = environment_ibl_diffuse_energy(spec_dfg);
  var indirect_diffuse = irr_env * diffuse_color * diff_energy * RECIPROCAL_PI * ao;
  if (trans_weight > 0.0) {
    let back_env = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, -shade_normal, 0u);
    let back_rough = saturate(roughness + mat.subsurfaceThickness * 0.5);
    let view_dep = sample_native_environment_atlas(environment_specular, environment_sampler, -view_dir, back_rough);
    let sss_att = (1.0 - mat.subsurfaceThickness) * (0.5 * RECIPROCAL_PI);
    indirect_diffuse += mat.translucency * trans_weight * (back_env + view_dep) * sss_att * ao;
  }
  let indirect_specular = rad_env * spec_dfg * spec_ao;
  let linear_rgb = reflected.diffuse + reflected.specular + indirect_diffuse + indirect_specular;
  let rec2020 = clamp(
    eengine_linear_rec709_to_rec2020_fp16_safe(linear_rgb) * imp_view.camera_pos_exposure.w,
    vec3f(0.0),
    vec3f(65504.0)
  );

  textureStore(out_hdr, pixel_i, vec4f(rec2020, 1.0));
  ${
    useTemporal
      ? `{
    let prev_world = (eengine_instance_previous_from_current(instance) * vec4f(p_world, 1.0)).xyz;
    let pm = primary_surface_motion(
      p_world,
      prev_world,
      id.xy,
      extent,
      imp_view.view_matrix,
      imp_view.previous_view,
      imp_view.previous_projection,
      imp_view.options.z > 0.5 && eengine_instance_motion_valid(instance)
    );
    let packed_seed = pack_temporal_seed(select(vec2f(0.0), pm.motion, pm.valid), pm.expected_depth);
    textureStore(out_seed, pixel_i, vec4u(packed_seed, 0u, 0u));
    textureStore(out_response, pixel_i, vec4f(0.0, select(0.0, 1.0, pm.valid), 1.0, select(16.0 / 255.0, 0.0, pm.valid)));
    textureStore(out_identity, pixel_i, vec4u(${IMPOSTOR_IDENTITY_SENTINEL}u, 0u, 0u, 0u));
  }`
      : ""
  }
}
`;
}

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

import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { LOCAL_LIGHT_TYPES_WGSL } from "../../gpu/GpuLocalLightWorkAbi.js";
import { DIRECTIONAL_LIGHT_DESCRIPTOR, LIGHT_DATABASE_READ_CHUNK } from "../../gpu/LightDatabase.js";
import {
  FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL,
  TEMPORAL_SEED_CODEC_WGSL
} from "../../gpu/FinalPixelAbi.js";
import { VSM_PAGE_WORK_WGSL } from "../../gpu/GpuVsmAdmissionAbi.js";
import type { VsmFilterMode } from "../../gpu/GpuVsmFilterAbi.js";
import { NATIVE_DIFFUSE_AO_WGSL } from "../ambient_occlusion_composition.js";
import { atmosphereRuntimeWgsl } from "../atmosphere/runtime.js";
import { LIGHTING_BRDF_MATH_WGSL, LIGHTING_BRDF_TYPES_WGSL } from "../lighting_brdf.js";
import { ENVIRONMENT_BRDF_WGSL } from "../native/native_environment_brdf.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "../native/native_environment_sample.js";
import { nativeLightingCoreWgsl } from "../native/native_local_lighting.js";
import { PRIMARY_SURFACE_MOTION_WGSL } from "../primary_surface_motion.js";
import { SPECULAR_AMBIENT_OCCLUSION_WGSL } from "../specular_ambient_occlusion.js";
import { VSM_PAGE_FLAG_DYNAMIC_ONLY } from "../vsm/vsm_foliage_wpo.js";
import { VSM_GEOMETRY_CONSTANTS_WGSL } from "../vsm/vsm_geometry.js";
import { vsmSamplingWgsl } from "../vsm/vsm_sampling.js";
import { LINEAR_REC709_TO_REC2020_WGSL } from "../working_color.js";
import {
  CANOPY_VOLUME_GRID_DIM,
  FOLIAGE_OPTICS_COMMON_WGSL
} from "./foliage_optics.js";
import { foliageWeatherWgsl } from "./foliage_weather.js";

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

/** Canonical species alpha cutoff shared identically by bake, mip coverage calibration, main vis, VSM, and canopy self-shadow. */
export function effectiveImpostorCutoffCpu(metaCutoff: number): number {
  const c = Number.isFinite(metaCutoff) ? metaCutoff : 0.45;
  return Math.max(0.05, Math.min(0.95, c));
}

/**
 * Exact 4x4 bilinear quadrature coverage of one cell inside the hardware clamped
 * texel-center domain [0, cellSize - 1]^2 (matches `impostor_atlas_uv` clamp and
 * NVTT FloatImage::alphaTestCoverage 8-bit quantized contract).
 */
export function measureImpostorCellCoverageCpu(
  alpha01: ArrayLike<number>,
  cellSize: number,
  cutoff: number,
  scale = 1.0,
  quantized = true
): number {
  const tau = effectiveImpostorCutoffCpu(cutoff);
  const q = (raw: number): number => {
    const v = Math.max(0, Math.min(1, raw * scale));
    return quantized ? Math.floor(v * 255 + 0.5) / 255 : v;
  };
  if (cellSize <= 1) {
    return q(alpha01[0] ?? 0) >= tau ? 1 : 0;
  }
  const quads = cellSize - 1;
  let covered = 0;
  for (let y = 0; y < quads; y++) {
    for (let x = 0; x < quads; x++) {
      const a00 = q(alpha01[y * cellSize + x] ?? 0);
      const a10 = q(alpha01[y * cellSize + x + 1] ?? 0);
      const a01 = q(alpha01[(y + 1) * cellSize + x] ?? 0);
      const a11 = q(alpha01[(y + 1) * cellSize + x + 1] ?? 0);
      const lo = Math.min(a00, a10, a01, a11);
      if (lo >= tau) {
        covered += 16;
        continue;
      }
      const hi = Math.max(a00, a10, a01, a11);
      if (hi < tau) {
        continue;
      }
      for (let sy = 0; sy < 4; sy++) {
        const fy = (sy + 0.5) * 0.25;
        const iy = 1 - fy;
        for (let sx = 0; sx < 4; sx++) {
          const fx = (sx + 0.5) * 0.25;
          const v = (a00 * (1 - fx) + a10 * fx) * iy + (a01 * (1 - fx) + a11 * fx) * fy;
          if (v >= tau) {
            covered++;
          }
        }
      }
    }
  }
  return covered / (quads * quads * 16);
}

/** Pure physical 2x2 area-averaged alpha downsample (zero uncalibrated local boost). */
export function downsampleImpostorCellAlphaCpu(
  srcAlpha01: ArrayLike<number>,
  srcCellSize: number
): Float32Array {
  const dstSize = Math.max(1, srcCellSize >> 1);
  const out = new Float32Array(dstSize * dstSize);
  for (let y = 0; y < dstSize; y++) {
    const sy0 = Math.min(y * 2, srcCellSize - 1);
    const sy1 = Math.min(y * 2 + 1, srcCellSize - 1);
    for (let x = 0; x < dstSize; x++) {
      const sx0 = Math.min(x * 2, srcCellSize - 1);
      const sx1 = Math.min(x * 2 + 1, srcCellSize - 1);
      const sum =
        (srcAlpha01[sy0 * srcCellSize + sx0] ?? 0) +
        (srcAlpha01[sy0 * srcCellSize + sx1] ?? 0) +
        (srcAlpha01[sy1 * srcCellSize + sx0] ?? 0) +
        (srcAlpha01[sy1 * srcCellSize + sx1] ?? 0);
      out[y * dstSize + x] = Math.max(0, Math.min(1, sum * 0.25));
    }
  }
  return out;
}

/**
 * Per-species, per-octahedral-view-cell 12-step quantized bisection matching
 * `IMPOSTOR_CELL_COVERAGE_CALIBRATE_WGSL` identically.
 */
export function calibrateImpostorCellMipCpu(
  rawMipAlpha01: ArrayLike<number>,
  cellSize: number,
  targetCoverage: number,
  cutoff: number
): {
  readonly alpha: Float32Array;
  readonly scale: number;
  readonly beforeCoverage: number;
  readonly afterCoverage: number;
} {
  const tau = effectiveImpostorCutoffCpu(cutoff);
  const count = cellSize * cellSize;
  const beforeCoverage = measureImpostorCellCoverageCpu(rawMipAlpha01, cellSize, tau, 1.0, true);
  let maxA = 0;
  for (let i = 0; i < count; i++) {
    const a = rawMipAlpha01[i] ?? 0;
    if (a > maxA) maxA = a;
  }
  let bestScale = 1.0;
  if (targetCoverage > 1e-6 && targetCoverage < 0.99999 && maxA > 0.002) {
    let lo = 0.0;
    let hi = Math.max(4.0, Math.min(16.0, (tau / Math.max(maxA, 1 / 255)) * 2.0));
    let bestErr = Math.abs(beforeCoverage - targetCoverage);
    for (let iter = 0; iter < 12; iter++) {
      const mid = 0.5 * (lo + hi);
      const cur = measureImpostorCellCoverageCpu(rawMipAlpha01, cellSize, tau, mid, true);
      const err = Math.abs(cur - targetCoverage);
      if (err < bestErr) {
        bestErr = err;
        bestScale = mid;
      }
      if (cur < targetCoverage) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
  }
  const alpha = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const v = Math.max(0, Math.min(1, (rawMipAlpha01[i] ?? 0) * bestScale));
    alpha[i] = Math.floor(v * 255 + 0.5) / 255;
  }
  const afterCoverage = measureImpostorCellCoverageCpu(alpha, cellSize, tau, 1.0, true);
  return { alpha, scale: bestScale, beforeCoverage, afterCoverage };
}

/** Species-calibrated Beer-Lambert canopy transmission matching `impostor_canopy_transmission` in WGSL. */
export function evaluateImpostorCanopyTransmissionCpu(
  penetration: number,
  occCoverage: number,
  subsurfaceThickness: number,
  canopyAo: number
): number {
  const pen = Math.max(0, penetration);
  const cov = Math.max(0, Math.min(1, occCoverage));
  const thick = Math.max(0, Math.min(1, subsurfaceThickness));
  const ao = Math.max(0, Math.min(1, canopyAo));
  const sigmaT = (2.5 + (10.0 - 2.5) * thick) * (1.35 + (0.65 - 1.35) * ao);
  return Math.exp(-pen * sigmaT * cov);
}

/** Shared WGSL hemi-octahedral encoding, basis, SmartImposter half-texel atlasUV, and species coverage/transmission helpers. */
export const OCTAHEDRAL_IMPOSTOR_MATH_WGSL = /* wgsl */ `
fn impostor_effective_cutoff(meta_cutoff: f32) -> f32 {
  return clamp(meta_cutoff, 0.05, 0.95);
}

fn impostor_parallax_fade(mip_lod: f32) -> f32 {
  return 1.0 - smoothstep(1.6, 2.5, mip_lod);
}

fn impostor_blend_sharpness(mip_lod: f32) -> f32 {
  return mix(5.5, 28.0, smoothstep(1.8, 2.5, mip_lod));
}

// Max-normalized power sharpening: dominant entry is always 1^p = 1, preventing
// f32 underflow when sharpness -> 28 near mip_lod = 2.5 (e.g. w=(0.45,0.45,0.10)).
fn impostor_sharpen_weights(w_raw: vec3f, mip_lod: f32) -> vec3f {
  let wn = max(w_raw, vec3f(0.0));
  let w_max = max(max(wn.x, wn.y), max(wn.z, 1e-6));
  let wp = pow(wn / w_max, vec3f(impostor_blend_sharpness(mip_lod)));
  return wp / max(wp.x + wp.y + wp.z, 1.0);
}

fn impostor_canopy_transmission(pen: f32, occ_cov: f32, thickness: f32, canopy_ao: f32) -> f32 {
  let sigma_t = mix(2.5, 10.0, saturate(thickness)) * mix(1.35, 0.65, saturate(canopy_ao));
  return exp(-max(pen, 0.0) * sigma_t * saturate(occ_cov));
}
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
  // x = alphaCutoff, y = hasBaseTex (0/1), z = isAlphaMasked (0/1), w = hasOrmTex (0/1)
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
@group(0) @binding(3) var orm_tex: texture_2d<f32>;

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
  // Subtle abaxial leaf underside lift during bake without washing out impostor luminance vs 3D meshes.
  if (!front_facing && is_foliage) {
    albedo *= vec3f(1.04, 1.03, 1.05);
  }
  var tex_ao = 1.0;
  var tex_rough = 1.0;
  var tex_metal = 1.0;
  if (bake.flags.w > 0.5) {
    let orm_texel = textureSample(orm_tex, base_sampler, in.uv);
    tex_ao = orm_texel.r;
    tex_rough = orm_texel.g;
    tex_metal = orm_texel.b;
  }
  var out: BakeFsOut;
  // Store linear RGB encoded as sRGB-friendly unorm (sRGB encode for rgba8unorm precision)
  let srgb = pow(clamp(albedo, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2));
  out.albedo_alpha = vec4f(srgb, saturate(alpha));
  out.normal_depth = vec4f(n * 0.5 + vec3f(0.5), saturate(in.linear_depth));
  out.orm_sss = vec4f(
    saturate(bake.orm_sss.z * in.canopy_ao * tex_ao),
    saturate(bake.orm_sss.x * tex_rough),
    saturate(bake.orm_sss.y * tex_metal),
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

  let cutoff = impostor_effective_cutoff(bitcast<f32>(cfg.alpha_cutoff_bits));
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
  let cutoff = impostor_effective_cutoff(bitcast<f32>(cfg.alpha_cutoff_bits));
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
 * Cell-clamped physical mip downsample compute pass (R1.08):
 * Downsamples strictly within each octahedral cell with pure linear area-averaged alpha
 * (zero uncalibrated local boost), linear-light coverage-weighted RGB/Normal/ORM/CanopyVis,
 * and true hierarchical Toksvig/SmartImposter normal spread. Per-cell coverage conservation
 * is applied separately by `IMPOSTOR_CELL_COVERAGE_CALIBRATE_WGSL` against mip-0 target coverage.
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
      fallback_rgb += a.rgb * 0.25;
      fallback_nd += nd * 0.25;
      fallback_orm += o * 0.25;
      fallback_vis += v * 0.25;
      if (a.a > 0.02) {
        let src_spread = clamp(v.z, 0.18, 1.0);
        let raw_n = normalize(nd.xyz * 2.0 - vec3f(1.0));
        let lin_rgb = pow(max(a.rgb, vec3f(0.0)), vec3f(2.2));
        sum_rgb += lin_rgb * a.a;
        // Scale by child spread so vector length accumulates true hierarchical normal variance.
        sum_n += raw_n * (a.a * src_spread);
        sum_d += nd.w * a.a;
        sum_orm += o * a.a;
        sum_vis += v * a.a;
        cov_w += a.a;
      }
    }
  }
  let out_alpha = saturate(alpha_sum * 0.25);
  if (cov_w > 1e-4) {
    let inv_w = 1.0 / cov_w;
    let avg_n_vec = sum_n * inv_w;
    let n_len = length(avg_n_vec);
    let out_n = select(vec3f(0.0, 1.0, 0.0), avg_n_vec / n_len, n_len > 1e-5);
    let out_spread = clamp(n_len, 0.18, 1.0);
    let avg_vis = sum_vis * inv_w;
    let out_srgb = pow(clamp(sum_rgb * inv_w, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2));
    textureStore(dst_albedo, p, vec4f(out_srgb, out_alpha));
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

const IMPOSTOR_BILINEAR_CELL_QUAD_WGSL = /* wgsl */ `
fn impostor_quantize_alpha8(raw: f32, scale: f32) -> f32 {
  let v = clamp(raw * scale, 0.0, 1.0);
  return floor(v * 255.0 + 0.5) * (1.0 / 255.0);
}

fn impostor_quad_coverage16(a00: f32, a10: f32, a01: f32, a11: f32, cutoff: f32) -> u32 {
  let lo = min(min(a00, a10), min(a01, a11));
  if (lo >= cutoff) {
    return 16u;
  }
  let hi = max(max(a00, a10), max(a01, a11));
  if (hi < cutoff) {
    return 0u;
  }
  var count = 0u;
  for (var sy = 0u; sy < 4u; sy = sy + 1u) {
    let fy = (f32(sy) + 0.5) * 0.25;
    let iy = 1.0 - fy;
    for (var sx = 0u; sx < 4u; sx = sx + 1u) {
      let fx = (f32(sx) + 0.5) * 0.25;
      let val = (a00 * (1.0 - fx) + a10 * fx) * iy + (a01 * (1.0 - fx) + a11 * fx) * fy;
      if (val >= cutoff) {
        count = count + 1u;
      }
    }
  }
  return count;
}
`;

/**
 * R1.08: Measures exact mip-0 bilinear alpha-test coverage per octahedral view cell
 * (1 workgroup per cell `(gx, gy)`), writing target coverage into `cell_targets[gy * grid + gx]`.
 */
export const IMPOSTOR_CELL_COVERAGE_TARGET_WGSL = /* wgsl */ `
${OCTAHEDRAL_IMPOSTOR_MATH_WGSL}
${IMPOSTOR_BILINEAR_CELL_QUAD_WGSL}

struct CellCoverageTargetUniform {
  grid_size: u32,
  cell_size: u32,
  cutoff_bits: u32,
  _pad: u32,
}

@group(0) @binding(0) var<uniform> cfg: CellCoverageTargetUniform;
@group(0) @binding(1) var src_albedo: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> cell_targets: array<f32>;

var<workgroup> wg_sum: array<u32, 64>;

@compute @workgroup_size(64, 1, 1)
fn main(
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (wg_id.x >= cfg.grid_size || wg_id.y >= cfg.grid_size) {
    return;
  }
  let cutoff = impostor_effective_cutoff(bitcast<f32>(cfg.cutoff_bits));
  let cell_dim = max(cfg.cell_size, 1u);
  let origin = vec2i(i32(wg_id.x * cell_dim), i32(wg_id.y * cell_dim));
  let quads = max(cell_dim - 1u, 1u);
  let total_quads = quads * quads;
  var local_cov = 0u;
  if (cell_dim == 1u) {
    if (lid == 0u) {
      let a = impostor_quantize_alpha8(textureLoad(src_albedo, origin, 0).a, 1.0);
      local_cov = select(0u, 16u, a >= cutoff);
    }
  } else {
    var idx = lid;
    while (idx < total_quads) {
      let x = i32(idx % quads);
      let y = i32(idx / quads);
      let p = origin + vec2i(x, y);
      let a00 = impostor_quantize_alpha8(textureLoad(src_albedo, p, 0).a, 1.0);
      let a10 = impostor_quantize_alpha8(textureLoad(src_albedo, p + vec2i(1, 0), 0).a, 1.0);
      let a01 = impostor_quantize_alpha8(textureLoad(src_albedo, p + vec2i(0, 1), 0).a, 1.0);
      let a11 = impostor_quantize_alpha8(textureLoad(src_albedo, p + vec2i(1, 1), 0).a, 1.0);
      local_cov = local_cov + impostor_quad_coverage16(a00, a10, a01, a11, cutoff);
      idx = idx + 64u;
    }
  }
  wg_sum[lid] = local_cov;
  workgroupBarrier();
  for (var stride = 32u; stride > 0u; stride = stride >> 1u) {
    if (lid < stride) {
      wg_sum[lid] = wg_sum[lid] + wg_sum[lid + stride];
    }
    workgroupBarrier();
  }
  if (lid == 0u) {
    let cell_idx = wg_id.y * cfg.grid_size + wg_id.x;
    cell_targets[cell_idx] = f32(wg_sum[0]) / f32(total_quads * 16u);
  }
}
`;

/**
 * R1.08: Per-species, per-view-cell 12-step quantized bisection calibrating mip `m >= 1`
 * alpha so each octahedral view cell conserves mip-0 bilinear alpha-test coverage at
 * `impostor_effective_cutoff(alphaCutoff)` without inflating solid/dense regions or dropping
 * single 1/0/0/0 leaves. RGB is preserved bit-for-bit.
 */
export const IMPOSTOR_CELL_COVERAGE_CALIBRATE_WGSL = /* wgsl */ `
${OCTAHEDRAL_IMPOSTOR_MATH_WGSL}
${IMPOSTOR_BILINEAR_CELL_QUAD_WGSL}

struct CellCoverageCalibrateUniform {
  grid_size: u32,
  cell_size: u32,
  cutoff_bits: u32,
  _pad: u32,
}

@group(0) @binding(0) var<uniform> cfg: CellCoverageCalibrateUniform;
@group(0) @binding(1) var src_albedo: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> cell_targets: array<f32>;
@group(0) @binding(3) var dst_albedo: texture_storage_2d<rgba8unorm, write>;

var<workgroup> wg_sum: array<u32, 64>;
var<workgroup> wg_max_a: array<f32, 64>;

@compute @workgroup_size(64, 1, 1)
fn main(
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (wg_id.x >= cfg.grid_size || wg_id.y >= cfg.grid_size) {
    return;
  }
  let cutoff = impostor_effective_cutoff(bitcast<f32>(cfg.cutoff_bits));
  let cell_dim = max(cfg.cell_size, 1u);
  let origin = vec2i(i32(wg_id.x * cell_dim), i32(wg_id.y * cell_dim));
  let total_px = cell_dim * cell_dim;
  let quads = max(cell_dim - 1u, 1u);
  let total_quads = quads * quads;
  let denom = f32(total_quads * 16u);
  let cell_idx = wg_id.y * cfg.grid_size + wg_id.x;
  let desired = cell_targets[cell_idx];

  // Pass 1: workgroup max raw alpha inside this view cell.
  var local_max = 0.0;
  var px_i = lid;
  while (px_i < total_px) {
    let p = origin + vec2i(i32(px_i % cell_dim), i32(px_i / cell_dim));
    local_max = max(local_max, textureLoad(src_albedo, p, 0).a);
    px_i = px_i + 64u;
  }
  wg_max_a[lid] = local_max;
  workgroupBarrier();
  for (var stride = 32u; stride > 0u; stride = stride >> 1u) {
    if (lid < stride) {
      wg_max_a[lid] = max(wg_max_a[lid], wg_max_a[lid + stride]);
    }
    workgroupBarrier();
  }
  let max_a = wg_max_a[0];

  // Uniform baseline coverage at scale = 1.0 (matches CPU bisection initial best_err).
  var base_cov = 0u;
  if (cell_dim == 1u) {
    if (lid == 0u) {
      let a = impostor_quantize_alpha8(textureLoad(src_albedo, origin, 0).a, 1.0);
      base_cov = select(0u, 16u, a >= cutoff);
    }
  } else {
    var qi = lid;
    while (qi < total_quads) {
      let p = origin + vec2i(i32(qi % quads), i32(qi / quads));
      let a00 = impostor_quantize_alpha8(textureLoad(src_albedo, p, 0).a, 1.0);
      let a10 = impostor_quantize_alpha8(textureLoad(src_albedo, p + vec2i(1, 0), 0).a, 1.0);
      let a01 = impostor_quantize_alpha8(textureLoad(src_albedo, p + vec2i(0, 1), 0).a, 1.0);
      let a11 = impostor_quantize_alpha8(textureLoad(src_albedo, p + vec2i(1, 1), 0).a, 1.0);
      base_cov = base_cov + impostor_quad_coverage16(a00, a10, a01, a11, cutoff);
      qi = qi + 64u;
    }
  }
  wg_sum[lid] = base_cov;
  workgroupBarrier();
  for (var stride = 32u; stride > 0u; stride = stride >> 1u) {
    if (lid < stride) {
      wg_sum[lid] = wg_sum[lid] + wg_sum[lid + stride];
    }
    workgroupBarrier();
  }

  var best_scale = 1.0;
  let needs_fit = desired > 1e-6 && desired < 0.99999 && max_a > 0.002;
  var lo = 0.0;
  var hi = clamp(max(4.0, (cutoff / max(max_a, 1.0 / 255.0)) * 2.0), 4.0, 16.0);
  var best_err = abs(f32(wg_sum[0]) / denom - desired);
  // Loop count is uniform across all lanes so workgroupBarrier() remains strictly in uniform control flow.
  for (var iter = 0u; iter < 12u; iter = iter + 1u) {
    let mid = 0.5 * (lo + hi);
    var iter_cov = 0u;
    if (needs_fit) {
      if (cell_dim == 1u) {
        if (lid == 0u) {
          let a = impostor_quantize_alpha8(textureLoad(src_albedo, origin, 0).a, mid);
          iter_cov = select(0u, 16u, a >= cutoff);
        }
      } else {
        var qi = lid;
        while (qi < total_quads) {
          let p = origin + vec2i(i32(qi % quads), i32(qi / quads));
          let a00 = impostor_quantize_alpha8(textureLoad(src_albedo, p, 0).a, mid);
          let a10 = impostor_quantize_alpha8(textureLoad(src_albedo, p + vec2i(1, 0), 0).a, mid);
          let a01 = impostor_quantize_alpha8(textureLoad(src_albedo, p + vec2i(0, 1), 0).a, mid);
          let a11 = impostor_quantize_alpha8(textureLoad(src_albedo, p + vec2i(1, 1), 0).a, mid);
          iter_cov = iter_cov + impostor_quad_coverage16(a00, a10, a01, a11, cutoff);
          qi = qi + 64u;
        }
      }
    }
    wg_sum[lid] = iter_cov;
    workgroupBarrier();
    for (var stride = 32u; stride > 0u; stride = stride >> 1u) {
      if (lid < stride) {
        wg_sum[lid] = wg_sum[lid] + wg_sum[lid + stride];
      }
      workgroupBarrier();
    }
    if (needs_fit) {
      let cur = f32(wg_sum[0]) / denom;
      let err = abs(cur - desired);
      if (err < best_err) {
        best_err = err;
        best_scale = mid;
      }
      if (cur < desired) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
  }

  // Write calibrated alpha while preserving RGB verbatim (empty alpha == 0 remains strictly 0).
  px_i = lid;
  while (px_i < total_px) {
    let p = origin + vec2i(i32(px_i % cell_dim), i32(px_i / cell_dim));
    let src = textureLoad(src_albedo, p, 0);
    let cal_a = impostor_quantize_alpha8(src.a, best_scale);
    textureStore(dst_albedo, p, vec4f(src.rgb, cal_a));
    px_i = px_i + 64u;
  }
}
`;

/**
 * 2x2 Coverage-Weighted Supersample (SSAA) resolve shader executed right after 2x bake
 * rasterization, before multi-view ray-traced canopy AO and edge dilation.
 * Eliminates 1-pixel binary alpha-test aliasing on thin twigs, needles, and birch leaves
 * while averaging albedo in linear light and keeping normals/depths strictly weighted by
 * covered samples (zero background bleed).
 */
export const IMPOSTOR_SSAA_RESOLVE_WGSL = /* wgsl */ `
struct SsaaUniform {
  dst_size: u32,
  src_size: u32,
  _pad0: u32,
  _pad1: u32,
}

@group(0) @binding(0) var<uniform> cfg: SsaaUniform;
@group(0) @binding(1) var src_albedo: texture_2d<f32>;
@group(0) @binding(2) var src_normal_depth: texture_2d<f32>;
@group(0) @binding(3) var src_orm: texture_2d<f32>;
@group(0) @binding(4) var dst_albedo: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(5) var dst_normal_depth: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(6) var dst_orm: texture_storage_2d<rgba8unorm, write>;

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
  var cov_w = 0.0;
  var alpha_sum = 0.0;
  for (var dy = 0; dy < 2; dy++) {
    for (var dx = 0; dx < 2; dx++) {
      let q = min(base + vec2i(dx, dy), max_coord);
      let a = textureLoad(src_albedo, q, 0);
      let nd = textureLoad(src_normal_depth, q, 0);
      let o = textureLoad(src_orm, q, 0);
      if (a.a > 0.01) {
        // Every surviving subpixel passed alpha-test in fs_bake; record exact 1/4 geometric coverage.
        alpha_sum += 1.0;
        let lin_rgb = pow(max(a.rgb, vec3f(0.0)), vec3f(2.2));
        let raw_n = normalize(nd.xyz * 2.0 - vec3f(1.0));
        sum_rgb += lin_rgb * a.a;
        sum_n += raw_n * a.a;
        sum_d += nd.w * a.a;
        sum_orm += o * a.a;
        cov_w += a.a;
      }
    }
  }
  let out_alpha = saturate(alpha_sum * 0.25);
  if (cov_w > 1e-4) {
    let inv_w = 1.0 / cov_w;
    let avg_n = sum_n * inv_w;
    let n_len = length(avg_n);
    let out_n = select(vec3f(0.0, 1.0, 0.0), avg_n / n_len, n_len > 1e-5);
    let out_srgb = pow(clamp(sum_rgb * inv_w, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2));
    textureStore(dst_albedo, p, vec4f(out_srgb, out_alpha));
    textureStore(dst_normal_depth, p, vec4f(out_n * 0.5 + vec3f(0.5), saturate(sum_d * inv_w)));
    textureStore(dst_orm, p, sum_orm * inv_w);
  } else {
    textureStore(dst_albedo, p, vec4f(0.0, 0.0, 0.0, 0.0));
    textureStore(dst_normal_depth, p, vec4f(0.5, 1.0, 0.5, 1.0));
    textureStore(dst_orm, p, vec4f(1.0, 0.7, 0.0, 0.0));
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
 * Shared 2-step iterative depth-parallax UV alignment (Ryan Brucks / Godot Octahedral):
 * Shifts each octahedral frame onto the exact 3D canopy surface depth so all 3 blended
 * frames register cleanly without triple-exposure ghosting, cell-boundary snapping, or
 * empty-border halo pulling. Shared identically by Scope 329 and Scope 331.
 */
const IMPOSTOR_PARALLAX_UV_WGSL = /* wgsl */ `
fn impostor_parallax_uv(
  cell: vec2f,
  uv: vec2f,
  par: vec2f,
  grid_n: f32,
  cell_res: f32,
  mip_lod: f32,
  layer: i32,
  depth_scale: f32
) -> vec2f {
  let auv0 = impostor_atlas_uv(cell, uv, grid_n, cell_res, mip_lod);
  if (depth_scale <= 0.01) {
    return auv0;
  }
  let d0 = textureSampleLevel(impostor_normal_depth, impostor_sampler, auv0, layer, mip_lod).w;
  // Clear background outside the 10-texel dilation margin carries d == 1.0; clamp to
  // mid-plane (0.5) so empty sky corners never pull ghost canopy texels inward.
  let d0_safe = select(d0, 0.5, d0 > 0.98);
  let uv1 = uv - par * ((0.5 - d0_safe) * depth_scale);
  let auv1 = impostor_atlas_uv(cell, uv1, grid_n, cell_res, mip_lod);
  let d1 = textureSampleLevel(impostor_normal_depth, impostor_sampler, auv1, layer, mip_lod).w;
  let d1_safe = select(d1, d0_safe, d1 > 0.98);
  let d_ref = mix(d0_safe, d1_safe, 0.65);
  let uv2 = uv - par * ((0.5 - d_ref) * depth_scale);
  return impostor_atlas_uv(cell, uv2, grid_n, cell_res, mip_lod);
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

${IMPOSTOR_PARALLAX_UV_WGSL}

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
  // R1.08: Shared species cutoff synchronized identically with mip coverage calibration, VSM shadow raster, and self-shadow.
  let base_cutoff = impostor_effective_cutoff(imp_meta.grid.w);
  let cutoff = select(base_cutoff, impostor_effective_cutoff(imp_view.viewport_params.z), imp_view.viewport_params.z > 0.0);
  let w_raw = in.weights;
  // Continuous C1 weight sharpening + parallax fade toward mip_lod=2.5 eliminates any hard LOD pop.
  let w = impostor_sharpen_weights(w_raw, mip_lod);
  let cam_pos = imp_view.camera_pos_exposure.xyz;

  let depth_scale = in.par2_scale.z * imp_view.viewport_params.w * impostor_parallax_fade(mip_lod);
  var depth_norm = 0.5;

  if (mip_lod >= 2.5) {
    // Ultra-distant impostor (< 22 px): 1-frame dominant alpha-first reject
    var dom_frame = in.frame01.xy;
    var dom_uv = in.uv01.xy;
    if (w_raw.y >= w_raw.x && w_raw.y >= w_raw.z) {
      dom_frame = in.frame01.zw;
      dom_uv = in.uv01.zw;
    } else if (w_raw.z >= w_raw.x && w_raw.z >= w_raw.y) {
      dom_frame = in.frame2_mip.xy;
      dom_uv = in.uv2_rad.xy;
    }
    let uv = impostor_atlas_uv(dom_frame, dom_uv, grid_n, cell_res, mip_lod);
    let a = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, uv, layer, mip_lod).a;
    if (a < cutoff) {
      discard;
    }
    depth_norm = textureSampleLevel(impostor_normal_depth, impostor_sampler, uv, layer, mip_lod).w;
  } else {
    // Unified C1-continuous depth-parallax aligned 3-frame silhouette & depth (0 snapping, 0 ghosting!)
    var a0 = 0.0;
    var a1 = 0.0;
    var a2 = 0.0;
    var d0 = 0.5;
    var d1 = 0.5;
    var d2 = 0.5;
    if (w.x > 0.01) {
      let uv0 = impostor_parallax_uv(in.frame01.xy, in.uv01.xy, in.par01.xy, grid_n, cell_res, mip_lod, layer, depth_scale);
      a0 = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, uv0, layer, mip_lod).a;
      if (a0 > 0.02) { d0 = textureSampleLevel(impostor_normal_depth, impostor_sampler, uv0, layer, mip_lod).w; }
    }
    if (w.y > 0.01) {
      let uv1 = impostor_parallax_uv(in.frame01.zw, in.uv01.zw, in.par01.zw, grid_n, cell_res, mip_lod, layer, depth_scale);
      a1 = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, uv1, layer, mip_lod).a;
      if (a1 > 0.02) { d1 = textureSampleLevel(impostor_normal_depth, impostor_sampler, uv1, layer, mip_lod).w; }
    }
    if (w.z > 0.01) {
      let uv2 = impostor_parallax_uv(in.frame2_mip.xy, in.uv2_rad.xy, in.par2_scale.xy, grid_n, cell_res, mip_lod, layer, depth_scale);
      a2 = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, uv2, layer, mip_lod).a;
      if (a2 > 0.02) { d2 = textureSampleLevel(impostor_normal_depth, impostor_sampler, uv2, layer, mip_lod).w; }
    }
    let alpha = a0 * w.x + a1 * w.y + a2 * w.z;
    if (alpha < cutoff) {
      discard;
    }
    let cw = vec3f(w.x * max(a0, 1e-4), w.y * max(a1, 1e-4), w.z * max(a2, 1e-4));
    let bw = cw / max(cw.x + cw.y + cw.z, 1e-5);
    depth_norm = saturate(d0 * bw.x + d1 * bw.y + d2 * bw.z);
  }

  let view_dir = normalize(cam_pos - in.world_pos);
  let p_world = in.world_pos + view_dir * ((0.5 - depth_norm) * (2.0 * in.uv2_rad.z));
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
  readonly surfaceWeather?: boolean;
}): string {
  const useVsm = options.vsmFilter !== null;
  const useTemporal = options.temporal;
  const useSun = options.physicalSun;
  const useLights = options.hasLights;
  const useWeather = options.surfaceWeather === true;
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
${NATIVE_DIFFUSE_AO_WGSL}
${SPECULAR_AMBIENT_OCCLUSION_WGSL}
${LINEAR_REC709_TO_REC2020_WGSL}
${useTemporal ? `${PRIMARY_SURFACE_MOTION_WGSL}\n${TEMPORAL_SEED_CODEC_WGSL}` : ""}
${useVsm ? `${FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL}\n${vsmSamplingWgsl(true, options.vsmFilter!)}` : ""}
${useSun ? atmosphereRuntimeWgsl() : ""}
${useWeather ? foliageWeatherWgsl() : ""}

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

${IMPOSTOR_PARALLAX_UV_WGSL}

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

  let depth_scale = imp_meta.subsurface_params.z * imp_view.viewport_params.w * impostor_parallax_fade(mip_lod);
  let layer_i32 = i32(layer);
  let ws = impostor_sharpen_weights(w, mip_lod);
  var p_world = quad_world;

  var srgb_alb = vec3f(0.0);
  var obj_n_raw = vec3f(0.0, 1.0, 0.0);
  var depth_norm = 0.5;
  var orm = vec4f(1.0, 0.7, 0.0, 0.0);
  var canopy_vis = vec4f(1.0, 1.0, 1.0, 0.5);

  if (mip_lod >= 2.5) {
    // Ultra-distant impostor (< 22 px): match Scope 329 dominant-frame 1x lookup
    var dom_f = f0;
    var dom_u = vp0.xy;
    if (w.y >= w.x && w.y >= w.z) {
      dom_f = f1;
      dom_u = vp1.xy;
    } else if (w.z >= w.x && w.z >= w.y) {
      dom_f = f2;
      dom_u = vp2.xy;
    }
    let dom_uv_p = impostor_atlas_uv(dom_f, dom_u, grid_n, cell_res, mip_lod);
    let a_dom = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, dom_uv_p, layer_i32, mip_lod);
    let nd_dom = textureSampleLevel(impostor_normal_depth, impostor_sampler, dom_uv_p, layer_i32, mip_lod);
    orm = textureSampleLevel(impostor_orm_sss, impostor_sampler, dom_uv_p, layer_i32, mip_lod);
    canopy_vis = textureSampleLevel(impostor_canopy_vis, impostor_sampler, dom_uv_p, layer_i32, mip_lod);
    srgb_alb = a_dom.rgb;
    obj_n_raw = nd_dom.xyz * 2.0 - vec3f(1.0);
    depth_norm = saturate(nd_dom.w);
  } else {
    // Match Scope 329 exact 2-step depth-parallax aligned 3-frame sampling with sharpened C1 weights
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
    if (ws.x > 0.01) {
      let uv0_p = impostor_parallax_uv(f0, vp0.xy, vp0.zw, grid_n, cell_res, mip_lod, layer_i32, depth_scale);
      a0 = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, uv0_p, layer_i32, mip_lod);
      nd0 = textureSampleLevel(impostor_normal_depth, impostor_sampler, uv0_p, layer_i32, mip_lod);
      o0 = textureSampleLevel(impostor_orm_sss, impostor_sampler, uv0_p, layer_i32, mip_lod);
      v0 = textureSampleLevel(impostor_canopy_vis, impostor_sampler, uv0_p, layer_i32, mip_lod);
    }
    if (ws.y > 0.01) {
      let uv1_p = impostor_parallax_uv(f1, vp1.xy, vp1.zw, grid_n, cell_res, mip_lod, layer_i32, depth_scale);
      a1 = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, uv1_p, layer_i32, mip_lod);
      nd1 = textureSampleLevel(impostor_normal_depth, impostor_sampler, uv1_p, layer_i32, mip_lod);
      o1 = textureSampleLevel(impostor_orm_sss, impostor_sampler, uv1_p, layer_i32, mip_lod);
      v1 = textureSampleLevel(impostor_canopy_vis, impostor_sampler, uv1_p, layer_i32, mip_lod);
    }
    if (ws.z > 0.01) {
      let uv2_p = impostor_parallax_uv(f2, vp2.xy, vp2.zw, grid_n, cell_res, mip_lod, layer_i32, depth_scale);
      a2 = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, uv2_p, layer_i32, mip_lod);
      nd2 = textureSampleLevel(impostor_normal_depth, impostor_sampler, uv2_p, layer_i32, mip_lod);
      o2 = textureSampleLevel(impostor_orm_sss, impostor_sampler, uv2_p, layer_i32, mip_lod);
      v2 = textureSampleLevel(impostor_canopy_vis, impostor_sampler, uv2_p, layer_i32, mip_lod);
    }
    let cw = vec3f(ws.x * max(a0.a, 1e-4), ws.y * max(a1.a, 1e-4), ws.z * max(a2.a, 1e-4));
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

  let view_dir = -ray_dir_world;
  let d_hw = textureLoad(impostor_depth, pixel_i, 0);
  if (d_hw > 1e-6) {
    let p_clip = imp_view.inverse_view_projection * vec4f(ndc, d_hw, 1.0);
    p_world = p_clip.xyz / max(abs(p_clip.w), 1e-6);
  } else {
    p_world = quad_world + view_dir * ((0.5 - depth_norm) * (2.0 * world_radius));
  }

  let canopy_ao = saturate(canopy_vis.x);
  let sky_vis = saturate(canopy_vis.y);
  let normal_spread = clamp(canopy_vis.z, 0.18, 1.0);
  let bent_up = saturate(canopy_vis.w);

  let raw_roughness = clamp(orm.y, 0.08, 1.0);
  let metallic = saturate(orm.z);
  var trans_weight = saturate(orm.w * imp_meta.subsurface_color.w);
  let is_foliage = trans_weight > 0.01;

  // Normalized 3D position inside prototype bounding sphere [-1, 1]^3.
  let rel_obj_n = (inv_rot * (p_world - world_center)) / max(world_radius, 1e-4);
  // Exact 1:1 parity with 3D foliage_optics.ts (18% outward crown normal transfer keeps
  // real branch-clump light/shadow relief instead of smoothing crowns into spherical clay balls).
  let crown_vec = rel_obj_n - vec3f(0.0, -0.10, 0.0);
  let crown_len = length(crown_vec);
  let clump_h = foliage_value_noise_3d_pair(rel_obj_n * 7.2 + vec3f(3.1, -1.7, 7.4)) - vec2f(0.5);
  let clump_jitter = vec3f(clump_h.x, (clump_h.x + clump_h.y) * 0.35, clump_h.y) * 0.38;
  let macro_obj_n = select(
    vec3f(0.0, 1.0, 0.0),
    normalize(crown_vec / max(crown_len, 1e-4) + vec3f(0.0, 0.14, 0.0) + clump_jitter),
    crown_len > 1e-3
  );
  let fused_obj_n = select(
    obj_normal,
    normalize(mix(obj_normal, macro_obj_n, 0.18)),
    is_foliage
  );
  let world_normal = normalize(r_mat * fused_obj_n);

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
  // preserves subtle sunlit cuticle micro-glint while preventing mirror plastic glare.
  let spread_var = (1.0 - normal_spread) * 0.52 + 0.18;
  let canopy_roughness = sqrt(clamp(raw_roughness * raw_roughness + spread_var, 0.42, 0.86));
  var roughness = select(raw_roughness, canopy_roughness, is_foliage);

  // Regional grove + per-tree + per-clump botanical color variation (bit-exact with NativeSurface).
  var tree_tint = vec3f(1.0);
  if (is_foliage) {
    let tree_origin_xz = vec2f(m[3].x, m[3].z);
    let tree_seed = foliage_world_seed(tree_origin_xz);
    tree_tint = foliage_grove_tint(tree_origin_xz, tree_seed);
    let leaf_tint = foliage_leaf_micro_tint(rel_obj_n * world_radius);
    albedo *= tree_tint * leaf_tint;
  }

  // Exact 1:1 parity with 3D foliage_optics.ts deep botanical interior shadow cavities
  // while preserving baked material ORM occlusion (tex_ao) recovered from orm.x.
  let baked_ao_floor = select(0.55, 0.24, is_foliage);
  let tex_ao = clamp(orm.x / max(mix(baked_ao_floor, 1.0, canopy_ao), 0.24), 0.22, 1.0);
  let crown_ao = mix(0.20, 1.0, pow(canopy_ao, 1.22));
  let crown_sky = mix(0.28, 1.0, sky_vis);
  let trunk_ao = mix(0.55, 1.0, canopy_ao);
  let ground_contact = mix(0.42, 1.0, smoothstep(-0.98, -0.32, rel_obj_n.y));
  var ao = saturate(tex_ao * select(trunk_ao, crown_ao * crown_sky, is_foliage) * ground_contact);
  let dielectric_f0 = select(0.04, 0.024, is_foliage);
  var spec_f0 = mix(vec3f(dielectric_f0), albedo, metallic);
  ${
    useWeather
      ? `{
    let weather_m = max(imp_view.options.x * 1000.0, 1.0e-4);
    let fw = foliage_apply_impostor_weather(
      albedo,
      roughness,
      spec_f0,
      ao,
      trans_weight,
      p_world * weather_m,
      shade_normal,
      sky_vis,
      rel_obj_n.y,
      is_foliage
    );
    albedo = fw.albedo;
    roughness = fw.roughness;
    spec_f0 = fw.spec_f0;
    ao = fw.ao;
    trans_weight = fw.trans_weight;
  }`
      : ""
  }
  let diffuse_color = albedo * (1.0 - metallic);

  let no_v = select(saturate(shade_ndv), max(shade_ndv, 0.14), is_foliage);
  let dfg = sample_environment_dfg(environment_dfg, environment_sampler, no_v, roughness);

  var mat: StandardMaterial;
  mat.diffuse = diffuse_color;
  mat.roughness = roughness;
  mat.occlusion = ao;
  mat.specularF0 = spec_f0;
  mat.specularF90 = select(1.0, 0.42, is_foliage);
  mat.energyCompensation = vec3f(1.0);
  mat.emissive = vec3f(0.0);
  // Exact 1:1 translucency parity with StandardAppearanceGraph.ts:107 + foliage_optics.ts:384
  // (StandardAppearanceGraph multiplies translucency_color * baseColor; albedo already includes tree_tint).
  mat.translucency = albedo * imp_meta.subsurface_color.rgb;
  mat.translucencyWeight = trans_weight;
  mat.subsurfacePower = max(imp_meta.subsurface_params.x, 0.5);
  mat.subsurfaceThickness = saturate(imp_meta.subsurface_params.y);
  mat.opacity = 1.0;
  mat.coatNormal = shade_normal;
  mat.coatRoughness = 0.04;
  mat.coatFactor = 0.0;
  mat.diffuseRoughness = 0.0;
  mat.f82Tint = vec3f(1.0);
  mat.coatTint = vec3f(1.0);
  mat.coatIor = 1.5;
  mat.coatDarkening = 1.0;
  mat.thinFilmWeight = 0.0;
  mat.thinFilmThicknessNm = 0.0;
  mat.thinFilmIor = 1.3;
  mat.fuzzWeight = 0.0;
  mat.fuzzRoughness = 0.5;
  mat.fuzzColor = vec3f(1.0);
  mat.anisotropyStrength = 0.0;
  mat.anisoTangent = vec3f(0.0);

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
        let vsm_bias = select(min(world_radius * 0.025, 0.10), min(world_radius * 0.05, 0.24), is_foliage);
        let shadow_pos = p_world + sun_dir * vsm_bias;
        sun_vis = vsm_sample_qualified_directional(shadow_pos, select(shade_normal, sun_dir, is_foliage), inc, id.xy).visibility;
      }`
          : ""
      }
      // Crisp 3-tap PCF directional canopy self-shadowing from the sun-facing octahedral cell:
      // separates external shadow visibility (vsm_vis) from internal canopy penetration (pen_avg)
      // using the same species cutoff (impostor_effective_cutoff) and capped mip depth so distant
      // canopies neither self-blackout nor flash white, while keeping backlit transmission physically calibrated.
      let vsm_vis = sun_vis;
      var sun_self_shadow = 1.0;
      var canopy_pen_avg = 0.0;
      var canopy_occ_cov = 0.0;
      let occ_cutoff = impostor_effective_cutoff(imp_meta.grid.w);
      let sun_dir_obj = normalize(inv_rot * sun_dir);
      if (sun_dir_obj.y > 0.02) {
        let sg = clamp(octa_hemi_encode(sun_dir_obj) * max_idx, vec2f(0.0), vec2f(max_idx));
        let s_cell = round(sg);
        let sb = impostor_frame_basis(octa_hemi_decode(s_cell / max_idx));
        let su = dot(rel_obj_n, sb.right) * 0.5 + 0.5;
        let sv = 0.5 - dot(rel_obj_n, sb.up) * 0.5;
        let sz = 0.5 - dot(rel_obj_n, sb.dir) * 0.5;
        if (su >= 0.0 && su <= 1.0 && sv >= 0.0 && sv <= 1.0) {
          let sun_mip = min(max(mip_lod, 0.25), 2.0);
          let dt = 1.25 / max(cell_res, 32.0);
          let self_bias = select(0.010, 0.014, is_foliage);
          var offs = array<vec2f, 3>(
            vec2f(0.0, 0.0),
            vec2f(dt, dt * 0.45),
            vec2f(-dt * 0.6, -dt * 0.8)
          );
          var acc_vis = 0.0;
          var acc_pen = 0.0;
          var acc_cov = 0.0;
          for (var ti = 0u; ti < 3u; ti = ti + 1u) {
            let suv = clamp(vec2f(su, sv) + offs[ti], vec2f(0.0), vec2f(1.0));
            let sun_auv = impostor_atlas_uv(s_cell, suv, grid_n, cell_res, sun_mip);
            let occ_a = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, sun_auv, layer_i32, sun_mip).a;
            let occ_z = textureSampleLevel(impostor_normal_depth, impostor_sampler, sun_auv, layer_i32, sun_mip).w;
            var tap_vis = 1.0;
            if (occ_a >= occ_cutoff && occ_z < sz - self_bias) {
              let pen = sz - occ_z - self_bias;
              let beer = exp(-pen * 26.0 * saturate(occ_a));
              tap_vis = select(beer, 0.0, beer < 0.04);
              acc_pen += pen;
              acc_cov += saturate(occ_a);
            }
            acc_vis += tap_vis;
          }
          sun_self_shadow = acc_vis * (1.0 / 3.0);
          canopy_pen_avg = acc_pen * (1.0 / 3.0);
          canopy_occ_cov = acc_cov * (1.0 / 3.0);
          if (sun_self_shadow < 0.03) {
            sun_self_shadow = 0.0;
          }
        }
      }
      // Card G.5: Mutually exclusive VSM vs octahedral canopy self-shadowing (min, never vsm * self)
      // eliminates double shadow extinction when the same tree transitions across near 3D VSM and far impostors.
      if (ao < 0.999) {
        // Exact 1:1 parity with native_surface_lighting.ts: backlit translucent foliage uses abs(N.L)
        // for micro-aperture so sunlit reverse-facing leaves transmit SSS instead of crushing to 12%.
        let micro_aperture = inverseSqrt(1.0000001 - ao);
        let ndl_micro = select(saturate(dot(shade_normal, sun_dir)), abs(dot(shade_normal, sun_dir)), is_foliage);
        let micro_vis = clamp((ndl_micro + 0.1) * micro_aperture, 0.0, 1.0);
        sun_vis = min(vsm_vis, min(micro_vis, sun_self_shadow));
      } else {
        sun_vis = min(vsm_vis, sun_self_shadow);
      }
      // Exact 1:1 parity with 3D native_surface.ts: evaluate direct BRDF/SSS with geometric shadow
      // visibility ONLY, then carve deep sunlit-vs-shaded interior crown contrast via canopy_ao.
      let crown_self_vis = select(1.0, mix(0.26, 1.0, canopy_ao), is_foliage);
      var sun_reflected = ReflectedLight(vec3f(0.0), vec3f(0.0));
      apply_direct_physical_visible(sun_irr, sun_vis, response, &sun_reflected);
      reflected.diffuse += sun_reflected.diffuse * crown_self_vis;
      reflected.specular += sun_reflected.specular * crown_self_vis;
      if (is_foliage && response.has_subsurface && canopy_pen_avg > 0.0) {
        // R1.08: Evaluate external VSM occlusion at the sun-facing canopy entry plane along the pixel's
        // sun ray so the tree's own VSM depth never self-extinguishes through-canopy backlit SSS,
        // while external walls/caves/neighbors still drive entry_vis -> 0 (strictly zero cave glow).
        var entry_vis = vsm_vis;
        ${
          useVsm
            ? `if ((instance.flags & 4u) != 0u && vsm_vis < 0.99) {
          var inc_entry: GpuPrimitiveTypeTable;
          inc_entry.direction = sun_dir;
          inc_entry.color = vec3f(1.0);
          inc_entry.radius = 0.0;
          inc_entry.distance = 0.0;
          let entry_step = max(world_radius * 1.08 - dot(p_world - world_center, sun_dir), min(world_radius * 0.05, 0.24));
          let canopy_entry_pos = p_world + sun_dir * entry_step;
          entry_vis = vsm_sample_qualified_directional(canopy_entry_pos, sun_dir, inc_entry, id.xy).visibility;
        }`
            : ""
        }
        if (entry_vis > 0.0) {
          let canopy_trans = impostor_canopy_transmission(canopy_pen_avg, canopy_occ_cov, mat.subsurfaceThickness, canopy_ao);
          let trans_vis_canopy = entry_vis * canopy_trans;
          let trans_vis_refl = select(
            0.0,
            mix(sun_vis, 1.0, 0.15 * (1.0 - response.subsurface_thickness)),
            sun_vis > 0.0
          );
          let extra_trans_vis = max(trans_vis_canopy - trans_vis_refl, 0.0);
          if (extra_trans_vis > 1e-4) {
            let scattered = response.translucency * (response.subsurface * RECIPROCAL_PI);
            reflected.diffuse += sun_irr * scattered * extra_trans_vis * response.base_attenuation * crown_self_vis;
          }
        }
      }
      if (is_foliage && sun_vis>=0.0) {
        // Restrained sub-pixel wrap only for very far mips so mid/far mountain forests retain
        // deep dramatic shadow contrast instead of washing out into flat light-green blobs.
        let dist_wrap = smoothstep(1.2, 3.0, mip_lod) * (1.0 - normal_spread) * 0.06;
        if (dist_wrap > 0.005) {
          let ndl_raw = dot(shade_normal, sun_dir);
          let ndl_soft = mix(response.no_l, clamp(0.02 + 0.52 * ndl_raw, 0.0, 0.72), dist_wrap);
          let diff_delta = (ndl_soft - response.no_l) * sun_vis * crown_self_vis * RECIPROCAL_PI;
          reflected.diffuse = max(reflected.diffuse + sun_irr * mat.diffuse * diff_delta, vec3f(0.0));
        }
        // Subtle albedo-tinted grazing crown rim sheen attenuated by hierarchical normal coherence (no distant flash).
        let sheen = foliage_crown_fresnel_sheen(shade_normal, view_dir, sun_dir, roughness, dielectric_f0);
        let sheen_coherence = 0.35 + 0.65 * normal_spread;
        reflected.specular += sun_irr * sun_vis * crown_self_vis * canopy_ao * sheen * sheen_coherence * (albedo * 0.52);
      }
    }
  }`
      : ""
  }

  // Bent vertical sky bias lifts diffuse IBL lookup slightly toward unobstructed zenith sky.
  let ibl_dir = select(
    shade_normal,
    normalize(mix(shade_normal, vec3f(0.0, 1.0, 0.0), bent_up * (1.0 - normal_spread) * 0.28)),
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
  let diffuse_ao = native_diffuse_multi_bounce(ao, diffuse_color);
  var indirect_diffuse = irr_env * diffuse_color * diff_energy * RECIPROCAL_PI * diffuse_ao;
  if (trans_weight > 0.0) {
    let back_env = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, -shade_normal, 0u);
    let back_rough = saturate(roughness + mat.subsurfaceThickness * 0.5);
    let view_dep = sample_native_environment_atlas(environment_specular, environment_sampler, -view_dir, back_rough);
    let sss_att = (1.0 - mat.subsurfaceThickness) * (0.5 * RECIPROCAL_PI);
    let sss_vis = mix(0.16, 1.0, ao);
    indirect_diffuse += mat.translucency * trans_weight * (back_env + view_dep) * sss_att * sss_vis;
  }
  let indirect_specular = rad_env * spec_dfg * spec_ao;
  let opt_flags = u32(round(imp_view.options.z));
  let has_prev_cam = (opt_flags & 1u) != 0u;
  let debug_overlay = (opt_flags & 2u) != 0u;
  var linear_rgb = reflected.diffuse + reflected.specular + indirect_diffuse + indirect_specular;
  if (debug_overlay) {
    linear_rgb = mix(linear_rgb, vec3f(0.06, 0.78, 1.35), 0.56);
  }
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
      has_prev_cam && eengine_instance_motion_valid(instance)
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

/**
 * GPU-driven Impostor VSM shadow page culling compute shader.
 * Tests active HasImpostor master tree instances against only this frame's static-dirty
 * VSM pages (cached in workgroup shared memory) and emits bounded (instance_slot, page_index)
 * pairs for single-pass sun-aligned depth rasterization into VSM staticAtlasDepth / atlasDepth.
 */
export const IMPOSTOR_VSM_SHADOW_CULL_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${OCTAHEDRAL_IMPOSTOR_MATH_WGSL}
${VSM_PAGE_WORK_WGSL}
${VSM_GEOMETRY_CONSTANTS_WGSL}
${IMPOSTOR_COMMON_STRUCTS_WGSL}

struct ImpostorVsmShadowConfig {
  // xyz: camera world pos, w: alphaTestedShadowMaxDistance (meters; 0 = unbounded 3D foliage shadows)
  cam_pos_max_at_dist: vec4f,
  // x: instanceCount, y: maxPairs, z: separatedMode (1 = skip DYNAMIC_ONLY pages), w: reserved
  counts: vec4u,
}

@group(0) @binding(0) var<uniform> constants: VsmGeometryConstants;
@group(0) @binding(1) var<uniform> shadow_cfg: ImpostorVsmShadowConfig;
@group(0) @binding(2) var<storage, read> allocation: VsmAllocation;
@group(0) @binding(3) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(0) @binding(4) var<storage, read> geometry_to_impostor: array<i32>;
@group(0) @binding(5) var<storage, read> impostor_metas: array<OctahedralImpostorMeta>;
@group(0) @binding(6) var<storage, read_write> shadow_pairs: array<vec2u>;
@group(0) @binding(7) var<storage, read_write> shadow_indirect: array<atomic<u32>>;
@group(0) @binding(8) var<storage, read> active_slots: array<u32>;

var<workgroup> wg_page_count: atomic<u32>;
var<workgroup> wg_page_indices: array<u32, 64>;
var<workgroup> wg_page_rects: array<vec4f, 64>;
var<workgroup> wg_page_texel: array<f32, 64>;

@compute @workgroup_size(64)
fn cull_shadow_pairs(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let written = min(allocation.written, constants.control.w);
  if (written == 0u) {
    return;
  }

  let active_idx = gid.x;
  var slot = 0u;
  var has_tree = false;
  var is_forced_imp = false;
  var light_xy = vec2f(0.0);
  var world_radius = 0.0;
  var cam_dist = 0.0;

  if (active_idx < shadow_cfg.counts.x && active_idx < arrayLength(&active_slots)) {
    slot = active_slots[active_idx];
  }
  if (slot > 0u && slot < arrayLength(&source_instances)) {
    let instance = source_instances[slot];
    let want_flags = ${GPU_INSTANCE_FLAGS.HasImpostor | GPU_INSTANCE_FLAGS.CastsShadow}u;
    let skip_flags = ${GPU_INSTANCE_FLAGS.ImpostorProxyFollower | GPU_INSTANCE_FLAGS.DisableImpostorSwitch}u;
    if (
      eengine_instance_active(instance) &&
      (instance.flags & want_flags) == want_flags &&
      (instance.flags & skip_flags) == 0u
    ) {
      let geom_idx = instance.geometry_record_index;
      if (geom_idx < arrayLength(&geometry_to_impostor)) {
        let layer_i = geometry_to_impostor[geom_idx];
        if (layer_i >= 0 && u32(layer_i) < arrayLength(&impostor_metas)) {
          let imp_meta = impostor_metas[u32(layer_i)];
          let m = eengine_instance_current_object_to_world(instance);
          let sx = length(m[0].xyz);
          let sy = length(m[1].xyz);
          let sz = length(m[2].xyz);
          let world_scale = max(max(sx, sy), max(sz, 1e-5));
          let world_center = (m * vec4f(imp_meta.sphere.xyz, 1.0)).xyz;
          world_radius = imp_meta.sphere.w * world_scale;
          if (world_radius > 0.25) {
            light_xy = (constants.light_view * vec4f(world_center, 1.0)).xy;
            cam_dist = max(length(world_center - shadow_cfg.cam_pos_max_at_dist.xyz) - world_radius, 0.0);
            is_forced_imp = (instance.flags & ${GPU_INSTANCE_FLAGS.ForceImpostor}u) != 0u;
            has_tree = true;
          }
        }
      }
    }
  }

  let page_px = max(f32(constants.dimensions.y), 1.0);
  let border_ratio = f32(constants.dimensions.z) / page_px;
  let max_at_dist = shadow_cfg.cam_pos_max_at_dist.w;
  let max_pairs = min(shadow_cfg.counts.y, arrayLength(&shadow_pairs));
  let skip_dyn_only = shadow_cfg.counts.z != 0u;

  var page_base = 0u;
  while (page_base < written) {
    if (lid == 0u) {
      atomicStore(&wg_page_count, 0u);
    }
    workgroupBarrier();

    let rec_idx = page_base + lid;
    if (rec_idx < written) {
      let rec = allocation.records[rec_idx];
      let valid_static =
        rec.generation == constants.control.x &&
        (rec.flags & 2u) != 0u &&
        rec.slot < constants.control.w &&
        (!skip_dyn_only || (rec.flags & ${VSM_PAGE_FLAG_DYNAMIC_ONLY}u) == 0u);
      if (valid_static) {
        let dst = atomicAdd(&wg_page_count, 1u);
        if (dst < 64u) {
          let gutter = rec.cell * border_ratio;
          wg_page_indices[dst] = rec_idx;
          wg_page_rects[dst] = vec4f(
            vec2f(rec.world) * rec.cell - vec2f(gutter),
            vec2f(rec.world + vec2i(1)) * rec.cell + vec2f(gutter)
          );
          wg_page_texel[dst] = rec.cell / page_px;
        }
      }
    }
    workgroupBarrier();

    let batch_pages = min(atomicLoad(&wg_page_count), 64u);
    if (has_tree && batch_pages > 0u) {
      let diam = world_radius * 2.0;
      for (var i = 0u; i < batch_pages; i++) {
        let texel = wg_page_texel[i];
        // Skip sub-texel distant trees that cannot resolve on ultra-coarse guard pages.
        if (diam < texel * 0.75) {
          continue;
        }
        // Seamless 3D-to-Impostor VSM shadow handoff:
        // fine pages within alphaTestedShadowMaxDistance use 3D foliage triangles;
        // beyond alphaTestedShadowMaxDistance OR on coarse >= 35cm/texel pages, Impostors cast shadows.
        let use_impostor_shadow = is_forced_imp || (max_at_dist > 0.0 && cam_dist > max_at_dist) || (texel >= 0.35);
        if (!use_impostor_shadow) {
          continue;
        }
        let rect = wg_page_rects[i];
        if (
          light_xy.x + world_radius >= rect.x &&
          light_xy.x - world_radius <= rect.z &&
          light_xy.y + world_radius >= rect.y &&
          light_xy.y - world_radius <= rect.w
        ) {
          let out_idx = atomicAdd(&shadow_indirect[1], 1u);
          if (out_idx < max_pairs) {
            shadow_pairs[out_idx] = vec2u(slot, wg_page_indices[i]);
          }
        }
      }
    }
    workgroupBarrier();
    page_base += 64u;
  }
}

@compute @workgroup_size(1)
fn clamp_shadow_args() {
  let max_pairs = min(shadow_cfg.counts.y, arrayLength(&shadow_pairs));
  let emitted = atomicLoad(&shadow_indirect[1]);
  atomicStore(&shadow_indirect[0], 18u);
  atomicStore(&shadow_indirect[1], min(emitted, max_pairs));
  atomicStore(&shadow_indirect[2], 0u);
  atomicStore(&shadow_indirect[3], 0u);
  atomicStore(&shadow_indirect[4], 0u);
}
`;

/**
 * Single-pass depth-only sun-aligned Octahedral Impostor VSM shadow caster shader.
 * Projects each (tree_slot, dirty_page) pair as a tight 8-vertex circumscribed octagon
 * aligned to the sun's nearest octahedral cell, strictly page-confined to the physical
 * VSM tile + PCF gutter border, writing exact 1-tap alpha-tested reverse-Z surface depth.
 */
export const IMPOSTOR_VSM_SHADOW_RASTER_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${OCTAHEDRAL_IMPOSTOR_MATH_WGSL}
${VSM_PAGE_WORK_WGSL}
${VSM_GEOMETRY_CONSTANTS_WGSL}
${IMPOSTOR_COMMON_STRUCTS_WGSL}

@group(0) @binding(0) var<uniform> constants: VsmGeometryConstants;
@group(0) @binding(1) var<storage, read> allocation: VsmAllocation;
@group(0) @binding(2) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(0) @binding(3) var<storage, read> geometry_to_impostor: array<i32>;
@group(0) @binding(4) var<storage, read> impostor_metas: array<OctahedralImpostorMeta>;
@group(0) @binding(5) var<storage, read> shadow_pairs: array<vec2u>;

@group(1) @binding(0) var impostor_albedo_alpha: texture_2d_array<f32>;
@group(1) @binding(1) var impostor_normal_depth: texture_2d_array<f32>;
@group(1) @binding(2) var impostor_sampler: sampler;

struct ShadowVsOut {
  @builtin(position) clip_pos: vec4f,
  @location(0) local_uv: vec2f,
  @location(1) @interpolate(flat) layer_index: u32,
  @location(2) @interpolate(flat) cell_grid: vec4f,
  @location(3) @interpolate(flat) tile_bounds: vec4f,
  @location(4) @interpolate(flat) depth_params: vec4f,
}

@vertex
fn vs_impostor_vsm(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) inst_idx: u32
) -> ShadowVsOut {
  var out: ShadowVsOut;
  out.clip_pos = vec4f(2.0, 2.0, 0.0, 1.0);
  if (inst_idx >= arrayLength(&shadow_pairs)) {
    return out;
  }
  let pair = shadow_pairs[inst_idx];
  let slot = pair.x;
  let rec_idx = pair.y;
  if (slot >= arrayLength(&source_instances) || rec_idx >= constants.control.w) {
    return out;
  }
  let rec = allocation.records[rec_idx];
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

  let r0 = m[0].xyz / max(sx, 1e-6);
  let r1 = m[1].xyz / max(sy, 1e-6);
  let r2 = m[2].xyz / max(sz, 1e-6);
  let r_mat = mat3x3f(r0, r1, r2);
  let inv_rot = transpose(r_mat);

  // Row 2 of light_view is travel = -sun_dir_world.
  let travel_world = normalize(vec3f(
    constants.light_view[0][2],
    constants.light_view[1][2],
    constants.light_view[2][2]
  ));
  let sun_dir_obj = normalize(inv_rot * (-travel_world));
  let grid_n = imp_meta.grid.x;
  let max_idx = max(grid_n - 1.0, 1.0);
  let s_cell = round(clamp(octa_hemi_encode(sun_dir_obj) * max_idx, vec2f(0.0), vec2f(max_idx)));
  let sb = impostor_frame_basis(octa_hemi_decode(s_cell / max_idx));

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
  let quad_world = world_center + (r_mat * (sb.right * oct_c.x + sb.up * oct_c.y)) * world_radius;
  let light_pos = (constants.light_view * vec4f(quad_world, 1.0)).xyz;
  let light_center = (constants.light_view * vec4f(world_center, 1.0)).xyz;

  let page_px = f32(constants.dimensions.y);
  let border_px = f32(constants.dimensions.z);
  let atlas_w = f32(constants.dimensions.w);
  let atlas_h = f32(select(constants.dimensions.w, constants.control.z, constants.control.z != 0u));
  let atlas_origin = vec2f(f32(rec.atlas_origin & 0xffffu), f32(rec.atlas_origin >> 16u));
  let page_uv = light_pos.xy / rec.cell - vec2f(rec.world);
  let texel = atlas_origin + page_uv * page_px;
  let ndc_x = texel.x / atlas_w * 2.0 - 1.0;
  let ndc_y = 1.0 - texel.y / atlas_h * 2.0;
  let ndc_z = clamp((constants.depth_range.y - light_center.z) * constants.depth_range.z, 0.0, 1.0);

  let texel_size = rec.cell / max(page_px, 1.0);
  let cell_res = imp_meta.grid.y;
  let proj_texels = (world_radius * 2.0) / max(texel_size, 1e-4);
  let mip_lod = clamp(log2(max(cell_res / max(proj_texels, 1.0), 1.0)), 0.0, max(imp_meta.grid.z - 1.0, 0.0));

  out.clip_pos = vec4f(ndc_x, ndc_y, ndc_z, 1.0);
  out.local_uv = vec2f(oct_c.x * 0.5 + 0.5, 0.5 - oct_c.y * 0.5);
  out.layer_index = layer;
  out.cell_grid = vec4f(s_cell, grid_n, cell_res);
  out.tile_bounds = vec4f(
    atlas_origin.x - border_px,
    atlas_origin.y - border_px,
    atlas_origin.x + page_px + border_px,
    atlas_origin.y + page_px + border_px
  );
  out.depth_params = vec4f(light_center.z, world_radius, impostor_effective_cutoff(imp_meta.grid.w), mip_lod);
  return out;
}

@fragment
fn fs_impostor_vsm(in: ShadowVsOut) -> @builtin(frag_depth) f32 {
  // Exact physical VSM tile + PCF gutter confinement (zero cross-page bleed).
  if (
    in.clip_pos.x < in.tile_bounds.x ||
    in.clip_pos.x >= in.tile_bounds.z ||
    in.clip_pos.y < in.tile_bounds.y ||
    in.clip_pos.y >= in.tile_bounds.w
  ) {
    discard;
  }
  if (any(in.local_uv < vec2f(0.0)) || any(in.local_uv > vec2f(1.0))) {
    discard;
  }
  let mip_lod = in.depth_params.w;
  let auv = impostor_atlas_uv(in.cell_grid.xy, in.local_uv, in.cell_grid.z, in.cell_grid.w, mip_lod);
  let layer = i32(in.layer_index);
  let alpha = textureSampleLevel(impostor_albedo_alpha, impostor_sampler, auv, layer, mip_lod).a;
  if (alpha < in.depth_params.z) {
    discard;
  }
  let z_lin = textureSampleLevel(impostor_normal_depth, impostor_sampler, auv, layer, mip_lod).w;
  // Offset slightly behind outer leaf shell (+0.12*R) so coarse VSM pages never self-acne
  // the tree's own sunlit crown while casting solid crisp shadows onto terrain & neighbors.
  let light_z_surf = in.depth_params.x - (0.5 - z_lin) * (2.0 * in.depth_params.y) + in.depth_params.y * 0.12;
  return clamp((constants.depth_range.y - light_z_surf) * constants.depth_range.z, 0.0, 1.0);
}
`;

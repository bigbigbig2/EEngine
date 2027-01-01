import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import {
  GI_LIGHT_GRID_COARSE_SPAN, GI_LIGHT_GRID_COUNTS_OFFSET,
  GI_LIGHT_GRID_INDICES_OFFSET, GI_LIGHT_GRID_TAIL_META_OFFSET, GI_LIGHT_GRID_TAIL_POOL_OFFSET,
} from "../../gpu/GiLightGridAbi.js";
import { DEFERRED_OCT_CODEC_WGSL, DEFERRED_RECONSTRUCT_POSITION_WGSL } from "../deferred_surface_read.js";
import { LIGHT_ATTENUATION_WGSL } from "../light_attenuation.js";
import { PACKED_CAMERA_TYPE } from "../packed_camera.js";
import { VSM_SAMPLING_TYPES_WGSL } from "../vsm/vsm_sampling.js";
import { giCwbvh8RefractTraceCore8InlineWgsl } from "./gi_cwbvh8.js";
import { giWorldEnvironmentAtlasWgsl, giWorldEnvironmentWgsl } from "./gi_world_environment.js";

/**
 * Unified 3-Cascade 6-Face World Radiance Field (`WorldRadianceField`).
 *
 * Replaces the deadlocking SHaRC hash cache and multi-cascade software CWBVH-8 GI tracing
 * with a single world-space 3-cascade toroidal clipmap of 6-directional surface voxels:
 *   - Cascade 0: 64 x 32 x 64 @ 0.25 m/voxel (16 x 8 x 16 m near field)
 *   - Cascade 1: 64 x 32 x 64 @ 0.75 m/voxel (48 x 24 x 48 m mid field)
 *   - Cascade 2: 64 x 32 x 64 @ 2.25 m/voxel (144 x 72 x 144 m far field)
 *
 * Each occupied voxel stores 6 directional faces (+X, -X, +Y, -Y, +Z, -Z) to distinguish facing sides.
 * Voxel discretization and unresolved directional support still require validation. Direct sun + local lighting is injected
 * immediately on Frame 0 (zero PENDING deadlock), followed by 2-level occupancy-mip DDA
 * iterative multi-bounce propagation; convergence needs separate evidence.
 */

export const WRF_CASCADES = 3;
export const WRF_DIM_X = 64;
export const WRF_DIM_Y = 32;
export const WRF_DIM_Z = 64;
export const WRF_CASCADE_VOXELS = WRF_DIM_X * WRF_DIM_Y * WRF_DIM_Z; // 131,072
export const WRF_TOTAL_VOXELS = WRF_CASCADES * WRF_CASCADE_VOXELS; // 393,216

export const WRF_MASK_X = WRF_DIM_X / 4; // 16
export const WRF_MASK_Y = WRF_DIM_Y / 2; // 16
export const WRF_MASK_Z = WRF_DIM_Z / 4; // 16
export const WRF_CASCADE_MASK = WRF_MASK_X * WRF_MASK_Y * WRF_MASK_Z; // 4,096 words = 16 KiB (1 bit/voxel in 4x2x4 blocks)
export const WRF_TOTAL_MASK = WRF_CASCADES * WRF_CASCADE_MASK; // 12,288 words = 49.15 KiB

export const WRF_COARSE_X = WRF_DIM_X / 8; // 8
export const WRF_COARSE_Y = WRF_DIM_Y / 4; // 8
export const WRF_COARSE_Z = WRF_DIM_Z / 8; // 8
export const WRF_CASCADE_COARSE_WORDS = (WRF_COARSE_X * WRF_COARSE_Y * WRF_COARSE_Z) / 32; // 16 words = 64 B (8x4x8 blocks)
export const WRF_TOTAL_COARSE_WORDS = WRF_CASCADES * WRF_CASCADE_COARSE_WORDS; // 48 words = 192 B

export const WRF_OCC_MIP0_OFFSET = 0;
export const WRF_OCC_MASK_OFFSET = WRF_TOTAL_VOXELS;
export const WRF_OCC_COARSE_OFFSET = WRF_TOTAL_VOXELS + WRF_TOTAL_MASK;
export const WRF_OCC_ARENA_WORDS = WRF_OCC_COARSE_OFFSET + WRF_TOTAL_COARSE_WORDS; // 405,552 words = 1.62 MB (49.3 KiB DDA working set!)

export const WRF_FACES = 6;
/** Fast compact-list capacity, not a limit on represented faces. */
export const WRF_MAX_ACTIVE_FACES = 262144;
export const WRF_TOTAL_FACES = WRF_TOTAL_VOXELS * WRF_FACES;
export const WRF_ACTIVE_DENSE_FLAG = 0x80000000;
/** A monotonic ray crosses at most dimX+dimY+dimZ planes per cascade, plus cascade transitions. */
export const WRF_DDA_MAX_STEPS = WRF_CASCADES * (WRF_DIM_X + WRF_DIM_Y + WRF_DIM_Z + 2);
export const WRF_VOXEL_SIZES: readonly [number, number, number] = [0.25, 0.75, 2.25];
export const WRF_PARAMS_BYTES = 160; // 10 x vec4

/**
 * Shared WGSL struct, rgb9e5 codec, 6-face helpers, and watertight 3-cascade
 * 2-level-mipmap-accelerated occupancy DDA. Reused by WorldRadianceField direct/bounce
 * passes, ScreenProbeGi, and future unified reflections/glass.
 */
export const WRF_COMMON_WGSL = /* wgsl */ `
const WRF_PI: f32 = 3.14159265358979323846;
const WRF_INV_PI: f32 = 0.31830988618379067154;
const WRF_CASCADES: u32 = ${WRF_CASCADES}u;
const WRF_DIM_X: u32 = ${WRF_DIM_X}u;
const WRF_DIM_Y: u32 = ${WRF_DIM_Y}u;
const WRF_DIM_Z: u32 = ${WRF_DIM_Z}u;
const WRF_CASCADE_VOXELS: u32 = ${WRF_CASCADE_VOXELS}u;
const WRF_MASK_X: u32 = ${WRF_MASK_X}u;
const WRF_MASK_Y: u32 = ${WRF_MASK_Y}u;
const WRF_MASK_Z: u32 = ${WRF_MASK_Z}u;
const WRF_CASCADE_MASK: u32 = ${WRF_CASCADE_MASK}u;
const WRF_CASCADE_COARSE_WORDS: u32 = ${WRF_CASCADE_COARSE_WORDS}u;
const WRF_OCC_MASK_OFF: u32 = ${WRF_OCC_MASK_OFFSET}u;
const WRF_OCC_COARSE_OFF: u32 = ${WRF_OCC_COARSE_OFFSET}u;
const WRF_SOLID_BIT: u32 = 64u;

struct WrfParams {
  // Per-cascade world origin (min corner in world meters) and voxel size in w.
  cascade0: vec4f,
  cascade1: vec4f,
  cascade2: vec4f,
  sunDirection: vec4f,   // xyz = unit dir TO sun, w = hasSun (1 or 0)
  sunIrradiance: vec4f,  // rgb = W/m^2 linear Rec.709, w = bounceAlpha (0..1)
  cameraWorld: vec4f,    // xyz = camera position, w = activeCascadeMask / misc
  ctrl: vec4u,           // x = frameIndex, y = bouncePassIdx, z = dirtyCascadeMask, w = lightCount
  extra: vec4u,          // x = gbufWidth, y = gbufHeight, z = gbufFrameIndex, w = flags
  pad0: vec4u,
  pad1: vec4u,
}

fn wrf_voxel_index(c: u32, vx: u32, vy: u32, vz: u32) -> u32 {
  return c * WRF_CASCADE_VOXELS + ((vz * WRF_DIM_Y + vy) * WRF_DIM_X + vx);
}

fn wrf_mask_word(c: u32, bx: u32, by: u32, bz: u32) -> u32 {
  return WRF_OCC_MASK_OFF + c * WRF_CASCADE_MASK + ((bz * WRF_MASK_Y + by) * WRF_MASK_X + bx);
}

fn wrf_mask_bit(vx: u32, vy: u32, vz: u32) -> u32 {
  return (vx & 3u) | ((vy & 1u) << 2u) | ((vz & 3u) << 3u);
}

fn wrf_coarse_bit_index(cx: u32, cy: u32, cz: u32) -> u32 {
  return (cz * 8u + cy) * 8u + cx;
}

fn wrf_face_normal(face: u32) -> vec3f {
  switch (face) {
    case 0u: { return vec3f(1.0, 0.0, 0.0); }
    case 1u: { return vec3f(-1.0, 0.0, 0.0); }
    case 2u: { return vec3f(0.0, 1.0, 0.0); }
    case 3u: { return vec3f(0.0, -1.0, 0.0); }
    case 4u: { return vec3f(0.0, 0.0, 1.0); }
    default: { return vec3f(0.0, 0.0, -1.0); }
  }
}

fn wrf_pack_rgb9e5(rgbIn: vec3f) -> u32 {
  let rgb = clamp(max(rgbIn, vec3f(0.0)), vec3f(0.0), vec3f(65408.0));
  let maxC = max(rgb.r, max(rgb.g, rgb.b));
  if (!(maxC > 1.0e-7)) {
    return 0u;
  }
  // Zero-SFU IEEE-754 bit-extract shared exponent (0 log2, 0 exp2, 0 div).
  let expShared = u32(clamp(i32((bitcast<u32>(maxC) >> 23u) & 0xffu) - 111, 0, 31));
  let invDenom = bitcast<f32>((151u - expShared) << 23u);
  var r = u32(fma(rgb.r, invDenom, 0.5));
  var g = u32(fma(rgb.g, invDenom, 0.5));
  var b = u32(fma(rgb.b, invDenom, 0.5));
  var e = expShared;
  if (r > 511u || g > 511u || b > 511u) {
    if (e < 31u) {
      e += 1u;
      r = min(r >> 1u, 511u);
      g = min(g >> 1u, 511u);
      b = min(b >> 1u, 511u);
    } else {
      r = min(r, 511u);
      g = min(g, 511u);
      b = min(b, 511u);
    }
  }
  return r | (g << 9u) | (b << 18u) | (e << 27u);
}

fn wrf_unpack_rgb9e5(p: u32) -> vec3f {
  if (p == 0u) {
    return vec3f(0.0);
  }
  let e = (p >> 27u) & 31u;
  let scale = bitcast<f32>((e + 103u) << 23u);
  return vec3f(f32(p & 511u), f32((p >> 9u) & 511u), f32((p >> 18u) & 511u)) * scale;
}

fn wrf_hash32(vIn: u32) -> u32 {
  var v = vIn * 747796405u + 2891336453u;
  let word = ((v >> ((v >> 28u) + 4u)) ^ v) * 277803737u;
  return (word >> 22u) ^ word;
}

fn wrf_cosine_dir(n: vec3f, xi: vec2f) -> vec3f {
  let r = sqrt(clamp(xi.x, 0.0, 1.0));
  let phi = 2.0 * WRF_PI * xi.y;
  let z = sqrt(max(0.0, 1.0 - xi.x));
  let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(n.z) < 0.99);
  let t = normalize(cross(up, n));
  let b = cross(n, t);
  return normalize(t * (r * cos(phi)) + b * (r * sin(phi)) + n * z);
}
`;

/**
 * Minimal surface radiance lookup helpers (no DDA loop) for shaders that only perform point
 * queries into `WorldRadianceField` (e.g. `Refl/TraceCwbvh8` exact mirror shading).
 */
const WRF_CASCADE_INFO_WGSL = /* wgsl */ `
fn wrf_cascade_info(c: u32) -> vec4f {
  if (c == 0u) {
    return wrf_params.cascade0;
  }
  if (c == 1u) {
    return wrf_params.cascade1;
  }
  return wrf_params.cascade2;
}

`;

function wrfFaceSampleHelpersWgsl(occBuf: string, radBuf: string, radIsAtomic = false, directRadBuf?:string): string {
  const loadRad = (idxExpr: string): string =>
    radIsAtomic ? `atomicLoad(&${radBuf}[${idxExpr}])` : `${radBuf}[${idxExpr}]`;
  return /* wgsl */ `
fn wrf_is_solid_fast(c: u32, vx: u32, vy: u32, vz: u32) -> bool {
  let mw = ${occBuf}[wrf_mask_word(c, vx >> 2u, vy >> 1u, vz >> 2u)];
  return (mw & (1u << wrf_mask_bit(vx, vy, vz))) != 0u;
}

fn wrf_face_radiance_for_component(idx:u32,indirectOnly:bool)->vec3f {
  let total=wrf_unpack_rgb9e5(${loadRad("idx")});
  ${directRadBuf!==undefined?`if indirectOnly {return max(total-wrf_unpack_rgb9e5(${directRadBuf}[idx]),vec3f(0.0));}`:""}
  return total;
}
fn wrf_sample_voxel_component(vIdx:u32,occ:u32,outDir:vec3f,indirectOnly:bool)->vec3f {
  let fx = select(1u, 0u, outDir.x >= 0.0);
  let fy = select(3u, 2u, outDir.y >= 0.0);
  let fz = select(5u, 4u, outDir.z >= 0.0);
  let wRaw = outDir * outDir;
  let base = vIdx * 6u;
  var sum = vec3f(0.0);
  var wSum = 0.0;
  if ((occ & (1u << fx)) != 0u && wRaw.x > 1.0e-5) {
    sum += wrf_face_radiance_for_component(base + fx,indirectOnly) * wRaw.x;
    wSum += wRaw.x;
  }
  if ((occ & (1u << fy)) != 0u && wRaw.y > 1.0e-5) {
    sum += wrf_face_radiance_for_component(base + fy,indirectOnly) * wRaw.y;
    wSum += wRaw.y;
  }
  if ((occ & (1u << fz)) != 0u && wRaw.z > 1.0e-5) {
    sum += wrf_face_radiance_for_component(base + fz,indirectOnly) * wRaw.z;
    wSum += wRaw.z;
  }
  if (wSum > 1.0e-5) {
    return sum / wSum;
  }
  var anySum = vec3f(0.0);
  var anyCount = 0.0;
  for (var f = 0u; f < 6u; f++) {
    if ((occ & (1u << f)) != 0u) {
      anySum += wrf_face_radiance_for_component(base + f,indirectOnly);
      anyCount += 1.0;
    }
  }
  return select(vec3f(0.0), anySum / max(anyCount, 1.0), anyCount > 0.0);
}
fn wrf_sample_voxel_dir(vIdx:u32,occ:u32,outDir:vec3f)->vec3f{return wrf_sample_voxel_component(vIdx,occ,outDir,false);}
`;
}

export function wrfSurfaceLookupHelpersWgsl(occBuf: string, radBuf: string): string {
  return WRF_CASCADE_INFO_WGSL + wrfFaceSampleHelpersWgsl(occBuf, radBuf);
}

/**
 * Generates read-only hierarchical 3-cascade DDA functions bound to `occBuf` and optional `radBuf`.
 * Keeps the shader modular so `wrfInjectDirect` (shadow-only), `wrfPropagateBounce`, and `ScreenProbeGi`
 * share the exact same watertight traversal math.
 */
export function wrfDdaHelpersWgsl(
  occBuf: string,
  radBuf: string | null,
  radIsAtomic = false,directRadBuf?:string
): string {
  const sampleFaceFn = radBuf !== null
    ? wrfFaceSampleHelpersWgsl(occBuf, radBuf, radIsAtomic,directRadBuf) + /* wgsl */ `
fn wrf_voxel_size_at(worldPos: vec3f) -> f32 {
  let dimF = vec3f(f32(WRF_DIM_X), f32(WRF_DIM_Y), f32(WRF_DIM_Z));
  for (var c = 0u; c < WRF_CASCADES; c++) {
    let info = wrf_cascade_info(c);
    let rel = (worldPos - info.xyz) / info.w;
    if (all(rel >= vec3f(0.0)) && all(rel < dimF)) {
      return info.w;
    }
  }
  return wrf_cascade_info(WRF_CASCADES - 1u).w;
}

fn wrf_safe_dda_base(p0: vec3f, n0: vec3f) -> vec4f {
  let dimF = vec3f(f32(WRF_DIM_X), f32(WRF_DIM_Y), f32(WRF_DIM_Z));
  var cFound = WRF_CASCADES - 1u;
  for (var c = 0u; c < WRF_CASCADES; c++) {
    let info = wrf_cascade_info(c);
    let rel = (p0 - info.xyz) / info.w;
    if (all(rel >= vec3f(0.0)) && all(rel < dimF)) {
      cFound = c;
      break;
    }
  }
  let info = wrf_cascade_info(cFound);
  let s = info.w;
  // Compute exact distance along n0 to exit the voxel containing p0 (matching wrf_voxelize consistent stamp).
  let pIn = p0 + vec3f(1.0e-4);
  let vMin = info.xyz + floor((pIn - info.xyz) / s) * s;
  let vMax = vMin + vec3f(s);
  let bx = select(vMin.x, vMax.x, n0.x > 0.0);
  let by = select(vMin.y, vMax.y, n0.y > 0.0);
  let bz = select(vMin.z, vMax.z, n0.z > 0.0);
  let tx = select(1.0e9, (bx - p0.x) / n0.x, abs(n0.x) > 0.05);
  let ty = select(1.0e9, (by - p0.y) / n0.y, abs(n0.y) > 0.05);
  let tz = select(1.0e9, (bz - p0.z) / n0.z, abs(n0.z) > 0.05);
  let exitN = clamp(min(tx, min(ty, tz)), 0.0, s) + 0.08 * s;
  var pOut = p0 + n0 * exitN;
  // Guard against sub-millimeter reverse-Z depth error at far distances using L1-resident 1-bit bitmask.
  let viOut = vec3i(floor((pOut - info.xyz) / s));
  if (
    viOut.x >= 0 && viOut.x < i32(WRF_DIM_X) &&
    viOut.y >= 0 && viOut.y < i32(WRF_DIM_Y) &&
    viOut.z >= 0 && viOut.z < i32(WRF_DIM_Z)
  ) {
    if (wrf_is_solid_fast(cFound, u32(viOut.x), u32(viOut.y), u32(viOut.z))) {
      pOut += n0 * s;
    }
  }
  return vec4f(pOut, s);
}

fn wrf_safe_dda_origin(p0: vec3f, n0: vec3f, dir: vec3f, tSafe: f32) -> vec3f {
  let b = wrf_safe_dda_base(p0, n0);
  return b.xyz + dir * max(0.06 * b.w, tSafe);
}

fn wrf_lookup_surface_component(worldPos:vec3f,normal:vec3f,indirectOnly:bool)->vec4f {
  // Query finest cascade containing worldPos using L1-cached 1-bit mask before reading wrf_occ/wrf_total.
  for (var c = 0u; c < WRF_CASCADES; c++) {
    let info = wrf_cascade_info(c);
    let s = info.w;
    let invS = 1.0 / s;
    let offsets = array<f32, 3>(-0.05, -0.55, 0.25);
    for (var k = 0u; k < 3u; k++) {
      let rel = (worldPos + normal * (offsets[k] * s) - info.xyz) * invS;
      let vi = vec3i(floor(rel));
      if (vi.x >= 0 && vi.x < i32(WRF_DIM_X) && vi.y >= 0 && vi.y < i32(WRF_DIM_Y) && vi.z >= 0 && vi.z < i32(WRF_DIM_Z)) {
        let ux = u32(vi.x);
        let uy = u32(vi.y);
        let uz = u32(vi.z);
        if (wrf_is_solid_fast(c, ux, uy, uz)) {
          let vIdx = wrf_voxel_index(c, ux, uy, uz);
          let occ = ${occBuf}[vIdx];
          return vec4f(wrf_sample_voxel_component(vIdx,occ,normal,indirectOnly),1.0);
        }
      }
    }
  }
  return vec4f(0.0);
}
fn wrf_lookup_surface_radiance(worldPos:vec3f,normal:vec3f)->vec4f{return wrf_lookup_surface_component(worldPos,normal,false);}
${directRadBuf!==undefined?`fn wrf_lookup_surface_indirect(worldPos:vec3f,normal:vec3f)->vec4f{return wrf_lookup_surface_component(worldPos,normal,true);}`:""}
`
    : "";

  return /* wgsl */ `
${WRF_CASCADE_INFO_WGSL}
${sampleFaceFn}

struct WrfDdaHit {
  hit: bool,
  t: f32,
  radiance: vec3f,
}

fn wrf_step_out_of_block3_u(posLocal: vec3f, vi: vec3u, invDir: vec3f, dirPos: vec3<bool>, blockMask: vec3u, blockSize: vec3f) -> f32 {
  let bMin = vec3f(vi & blockMask);
  let nextBound = select(bMin, bMin + blockSize, dirPos);
  let dt = (nextBound - posLocal) * invDir;
  return max(min(dt.x, min(dt.y, dt.z)), 0.0) + 0.002;
}

fn wrf_trace_dda(
  origin: vec3f,
  dirIn: vec3f,
  tMin: f32,
  tMax: f32,
  startCascade: u32,
  shadowOnly: bool,
  skipStartVoxel: bool
) -> WrfDdaHit {
  var result: WrfDdaHit;
  result.hit = false;
  result.t = tMax;
  result.radiance = vec3f(0.0);

  let dir = normalize(dirIn);
  let safeDir = vec3f(
    select(dir.x, select(-1.0e-6, 1.0e-6, dir.x >= 0.0), abs(dir.x) < 1.0e-6),
    select(dir.y, select(-1.0e-6, 1.0e-6, dir.y >= 0.0), abs(dir.y) < 1.0e-6),
    select(dir.z, select(-1.0e-6, 1.0e-6, dir.z >= 0.0), abs(dir.z) < 1.0e-6)
  );
  let invDir = vec3f(1.0) / safeDir;
  let dirPos = safeDir > vec3f(0.0);
  let dimF = vec3f(f32(WRF_DIM_X), f32(WRF_DIM_Y), f32(WRF_DIM_Z));

  var t = max(tMin, 0.0);
  var c = startCascade;
  var skippedSelf = !skipStartVoxel;
  // Hoist cascade transform out of the bounded, monotonic grid traversal.
  var curC = 0xffffffffu;
  var s = 0.25;
  var baseLocal = vec3f(0.0);
  var dirLocal = vec3f(0.0);
  // L1/L2-resident 2-level bitmask DDA (192 B coarse 8x4x8 + 49.15 KiB exact 4x2x4 1-bit mask -> 0 mip0 loads on empty/shadow!).
  for (var iter = 0u; iter < ${WRF_DDA_MAX_STEPS}u; iter++) {
    if (t >= tMax || c >= WRF_CASCADES) {
      break;
    }
    if (c != curC) {
      let info = wrf_cascade_info(c);
      s = info.w;
      let invS = 1.0 / s;
      baseLocal = (origin - info.xyz) * invS;
      dirLocal = dir * invS;
      curC = c;
    }
    let pLocal = fma(dirLocal, vec3f(t), baseLocal);
    if (any(pLocal < vec3f(0.0)) || any(pLocal >= dimF)) {
      c += 1u;
      continue;
    }
    let vi = vec3u(clamp(vec3i(pLocal), vec3i(0), vec3i(i32(WRF_DIM_X) - 1, i32(WRF_DIM_Y) - 1, i32(WRF_DIM_Z) - 1)));
    // Level 2 (192 B): 8x4x8 coarse 1-bit empty-space skip
    let cBitIdx = wrf_coarse_bit_index(vi.x >> 3u, vi.y >> 2u, vi.z >> 3u);
    let cWord = ${occBuf}[WRF_OCC_COARSE_OFF + c * WRF_CASCADE_COARSE_WORDS + (cBitIdx >> 5u)];
    if ((cWord & (1u << (cBitIdx & 31u))) == 0u) {
      skippedSelf = true;
      t += wrf_step_out_of_block3_u(pLocal, vi, invDir, dirPos, vec3u(0xfffffff8u, 0xfffffffcu, 0xfffffff8u), vec3f(8.0, 4.0, 8.0)) * s;
      continue;
    }
    // Level 1+0 (49.15 KiB): 4x2x4 exact 1-bit solid occupancy bitmask with 0-load 2x2x2 register sub-mask skip!
    let maskWord = ${occBuf}[wrf_mask_word(c, vi.x >> 2u, vi.y >> 1u, vi.z >> 2u)];
    if (maskWord == 0u) {
      skippedSelf = true;
      t += wrf_step_out_of_block3_u(pLocal, vi, invDir, dirPos, vec3u(0xfffffffcu, 0xfffffffeu, 0xfffffffcu), vec3f(4.0, 2.0, 4.0)) * s;
      continue;
    }
    let sub2x2Mask = select(0x33333333u, 0xccccccccu, (vi.x & 2u) != 0u) &
      select(0x0000ffffu, 0xffff0000u, (vi.z & 2u) != 0u);
    if ((maskWord & sub2x2Mask) == 0u) {
      skippedSelf = true;
      t += wrf_step_out_of_block3_u(pLocal, vi, invDir, dirPos, vec3u(0xfffffffeu, 0xfffffffeu, 0xfffffffeu), vec3f(2.0, 2.0, 2.0)) * s;
      continue;
    }
    if ((maskWord & (1u << wrf_mask_bit(vi.x, vi.y, vi.z))) != 0u) {
      if (!skippedSelf) {
        skippedSelf = true;
        t += wrf_step_out_of_block3_u(pLocal, vi, invDir, dirPos, vec3u(0xffffffffu), vec3f(1.0)) * s;
        continue;
      }
      result.hit = true;
      result.t = t;
      ${radBuf !== null ? `if (!shadowOnly) { let vIdx = wrf_voxel_index(c, vi.x, vi.y, vi.z); result.radiance = wrf_sample_voxel_dir(vIdx, ${occBuf}[vIdx], -dir); }` : ""}
      return result;
    }
    skippedSelf = true;
    t += wrf_step_out_of_block3_u(pLocal, vi, invDir, dirPos, vec3u(0xffffffffu), vec3f(1.0)) * s;
  }
  return result;
}
`;
}

/**
 * Pass W0: sample the current proxy with centered six-axis multi-hit columns.
 * Full cascade: 16,384 rays. A dirty subregion traces only its projected columns
 * and only the finite interval inside that region; it does not re-stamp neighbors.
 */
// Reuse existing parameter padding for one clipped integer box (exclusive max).
// The full-build fast domain uses the original dimensions by default.
const WRF_REGION_WGSL = /* wgsl */ `
fn wrf_region_min() -> vec3u {
  return select(vec3u(0u), wrf_params.pad0.yzw, wrf_params.pad1.w != 0u);
}
fn wrf_region_max() -> vec3u {
  return select(vec3u(WRF_DIM_X, WRF_DIM_Y, WRF_DIM_Z), wrf_params.pad1.xyz, wrf_params.pad1.w != 0u);
}
`;

/** Reset every field whose ownership changes in one local geometry refresh. */
export function wrfClearRegionWgsl(): string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}
@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage, read_write> occ: array<u32>;
@group(0) @binding(2) var<storage, read_write> albedo: array<u32>;
@group(0) @binding(3) var<storage, read_write> emission: array<u32>;
@group(0) @binding(4) var<storage, read_write> direct: array<u32>;
@group(0) @binding(5) var<storage, read_write> total: array<u32>;
${WRF_REGION_WGSL}
@compute @workgroup_size(64)
fn wrf_clear_region(@builtin(global_invocation_id) gid: vec3u) {
  let lo = wrf_region_min();
  let n = wrf_region_max() - lo;
  let i = gid.x;
  if (i >= n.x * n.y * n.z) { return; }
  let xyz = lo + vec3u(i % n.x, (i / n.x) % n.y, i / (n.x * n.y));
  let v = wrf_voxel_index(wrf_params.ctrl.z, xyz.x, xyz.y, xyz.z);
  occ[v] = 0u;
  emission[v] = 0u;
  for (var f = 0u; f < 6u; f++) {
    let j = v * 6u + f;
    albedo[j] = 0u;
    direct[j] = 0u;
    total[j] = 0u;
  }
}
`;
}

export function wrfVoxelizeWgsl(withWpo = false): string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}
${giCwbvh8RefractTraceCore8InlineWgsl(64, 1, 16, false, withWpo, false, false, 1, false, 0)}

@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage, read_write> wrf_occ: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> wrf_albedo: array<u32>;
@group(0) @binding(3) var<storage, read_write> wrf_emissive: array<u32>;

${WRF_CASCADE_INFO_WGSL}
${WRF_REGION_WGSL}

fn wrf_stamp_hit(c: u32, pHit: vec3f, nOut: vec3f, albedo: vec3f, roughness: f32, emissive: vec3f) {
  let info = wrf_cascade_info(c);
  let s = info.w;
  // Use a normal-independent tie-break so double-sided or thin floors/roofs lying on exact voxel
  // planes stamp both opposing faces into the SAME voxel instead of sandwiching two adjacent voxels!
  let pStamp = pHit + vec3f(1.0e-4);
  let rel = (pStamp - info.xyz) / s;
  let vi = vec3i(floor(rel));
  if (vi.x < 0 || vi.x >= i32(WRF_DIM_X) || vi.y < 0 || vi.y >= i32(WRF_DIM_Y) || vi.z < 0 || vi.z >= i32(WRF_DIM_Z)) {
    return;
  }
  let coord = vec3u(vi);
  if (any(coord < wrf_region_min()) || any(coord >= wrf_region_max())) { return; }
  let vIdx = wrf_voxel_index(c, coord.x, coord.y, coord.z);
  // Alpha 0.25 marks untextured fallback albedo from voxelizer; wrf_inject_gbuf writes alpha 1.0 (255u).
  // Preserve already-stamped textured albedos across world-aligned cascade shifts!
  let packedAlb = pack4x8unorm(vec4f(clamp(albedo, vec3f(0.0), vec3f(1.0)), 0.25));
  var faceMask = WRF_SOLID_BIT;
  for (var f = 0u; f < 6u; f++) {
    if (dot(wrf_face_normal(f), nOut) > 0.30) {
      faceMask |= (1u << f);
      let fIdx = vIdx * 6u + f;
      if ((wrf_albedo[fIdx] >> 24u) < 200u) {
        wrf_albedo[fIdx] = packedAlb;
      }
    }
  }
  // Ensure at least the dominant cardinal face is stamped.
  if ((faceMask & 63u) == 0u) {
    let an = abs(nOut);
    var df = 2u;
    if (an.x >= an.y && an.x >= an.z) {
      df = select(1u, 0u, nOut.x >= 0.0);
    } else if (an.y >= an.z) {
      df = select(3u, 2u, nOut.y >= 0.0);
    } else {
      df = select(5u, 4u, nOut.z >= 0.0);
    }
    faceMask |= (1u << df);
    let fIdx = vIdx * 6u + df;
    if ((wrf_albedo[fIdx] >> 24u) < 200u) {
      wrf_albedo[fIdx] = packedAlb;
    }
  }
  atomicOr(&wrf_occ[vIdx], faceMask);
  if (any(emissive > vec3f(1.0e-4))) {
    wrf_emissive[vIdx] = wrf_pack_rgb9e5(emissive);
  }
}

@compute @workgroup_size(64)
fn wrf_voxelize(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let c = wrf_params.ctrl.z;
  if (c >= WRF_CASCADES) {
    return;
  }
  let extent = wrf_region_max() - wrf_region_min();
  let axisX = 2u * extent.y * extent.z;
  let axisY = 2u * extent.x * extent.z;
  let axisZ = 2u * extent.x * extent.y;
  let tid = gid.x;
  if (tid >= axisX + axisY + axisZ) { return; }
  let info = wrf_cascade_info(c);
  let s = info.w;
  let boxMin = info.xyz + vec3f(wrf_region_min()) * s;
  let boxSize = vec3f(extent) * s;

  var ro = vec3f(0.0);
  var rd = vec3f(0.0);
  var tMax = 0.0;
  if (tid < axisX) {
    let neg = tid & 1u;
    let col = tid >> 1u;
    let y = boxMin.y + (f32(col % extent.y) + 0.5) * s;
    let z = boxMin.z + (f32(col / extent.y) + 0.5) * s;
    ro = vec3f(select(boxMin.x - 0.05 * s, boxMin.x + boxSize.x + 0.05 * s, neg != 0u), y, z);
    rd = vec3f(select(1.0, -1.0, neg != 0u), 0.0, 0.0);
    tMax = boxSize.x + 0.10 * s;
  } else if (tid < axisX + axisY) {
    let local = tid - axisX;
    let neg = local & 1u;
    let col = local >> 1u;
    let x = boxMin.x + (f32(col % extent.x) + 0.5) * s;
    let z = boxMin.z + (f32(col / extent.x) + 0.5) * s;
    ro = vec3f(x, select(boxMin.y - 0.05 * s, boxMin.y + boxSize.y + 0.05 * s, neg != 0u), z);
    rd = vec3f(0.0, select(1.0, -1.0, neg != 0u), 0.0);
    tMax = boxSize.y + 0.10 * s;
  } else {
    let local = tid - axisX - axisY;
    let neg = local & 1u;
    let col = local >> 1u;
    let x = boxMin.x + (f32(col % extent.x) + 0.5) * s;
    let y = boxMin.y + (f32(col / extent.x) + 0.5) * s;
    ro = vec3f(x, y, select(boxMin.z - 0.05 * s, boxMin.z + boxSize.z + 0.05 * s, neg != 0u));
    rd = vec3f(0.0, 0.0, select(1.0, -1.0, neg != 0u));
    tMax = boxSize.z + 0.10 * s;
  }

  // Voxelize strictly opaque geometry (mask = 1u): skips massive alpha-tested foliage clouds
  // (10x faster voxelization on Barcelona trees) and prevents alpha cutouts from sealing openings solid.
  // Use up to 16 surface layers so multi-row interiors (Classroom desks/blinds) and deep atriums
  // (behind kinetic sculptures) never exhaust layers before reaching sunlit walls/window portals.
  let opaqueMask = 1u;
  var tCur = 0.0;
  let layerStep = max(0.006, s * 0.02);
  for (var layer = 0u; layer < 16u; layer++) {
    if (tCur >= tMax) {
      break;
    }
    let q = rfr_trace_with_alpha_candidate(ro, rd, tCur, tMax, opaqueMask, 0xffffffffu, false, false, false, lid, vec3u(0u));
    if (q.status != RFR_QUERY_HIT && q.status != RFR_QUERY_ALPHA) {
      break;
    }
    let ord = q.key.y;
    if (ord >= 0xfffffffeu) {
      break;
    }
    let hitT = bitcast<f32>(q.key.x);
    let triIdx = q.key.z;
    let bestClusterIdx = triIdx >> 7u;
    let bestOrigLane = triIdx & 127u;
    let hitTri = shi_core_load_cluster_tri(bestClusterIdx, bestOrigLane);
    if (!hitTri.valid) {
      tCur = hitT + layerStep;
      continue;
    }
    let ordFlags = shi_inst_flags(ord);
    let bestLocalN = cross(hitTri.v1 - hitTri.v0, hitTri.v2 - hitTri.v0);
    let m0 = vec3f(shi_w2o_elem(ord, 0u), shi_w2o_elem(ord, 1u), shi_w2o_elem(ord, 2u));
    let m1 = vec3f(shi_w2o_elem(ord, 4u), shi_w2o_elem(ord, 5u), shi_w2o_elem(ord, 6u));
    let m2 = vec3f(shi_w2o_elem(ord, 8u), shi_w2o_elem(ord, 9u), shi_w2o_elem(ord, 10u));
    var wgn = vec3f(dot(m0, bestLocalN), dot(m1, bestLocalN), dot(m2, bestLocalN));
    if ((ordFlags & ${GPU_INSTANCE_FLAGS.MirrorHandedness}u) != 0u) {
      wgn = -wgn;
    }
    let wgLen2 = dot(wgn, wgn);
    let worldGeomN = select(vec3f(0.0, 1.0, 0.0), wgn * inverseSqrt(wgLen2), wgLen2 > 1.0e-18);
    let isDoubleSided = (ordFlags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u;
    let frontFacing = isDoubleSided || dot(worldGeomN, rd) <= 0.0;
    if (frontFacing) {
      let nOut = select(worldGeomN, -worldGeomN, dot(worldGeomN, rd) > 0.0);
      let matSlot = shi_inst_mat_slot(ord);
      var albedo = vec3f(0.5);
      var emissive = vec3f(0.0);
      var roughness = 0.8;
      if (matSlot < shi_optics_count()) {
        let opt = shi_load_optics(matSlot);
        let alb4 = unpack4x8unorm(opt.surfaceMeta.x);
        let spec4 = unpack4x8unorm(opt.surfaceMeta.z);
        let f0 = spec4.rgb * spec4.rgb;
        roughness = max(0.04, spec4.a * spec4.a);
        // Preserve total energy-conserving bounce reflectance (diffuse albedo + conductor/dielectric F0).
        albedo = min(alb4.rgb + f0 * 0.65, vec3f(0.98));
        emissive = wrf_unpack_rgb9e5(opt.surfaceMeta.y);
      }
      let pHit = ro + rd * hitT;
      wrf_stamp_hit(c, pHit, nOut, albedo, roughness, emissive);
    }
    tCur = hitT + layerStep;
  }
}
`;
}

/**
 * Pass W0-Shift: World-aligned cascade reprojection before revoxelizing a shifted cascade.
 * Shifts overlapping voxels of ONE 6-face buffer (`src_buf -> dst_buf`) by `(newOrigin - oldOrigin)`
 * and zeroes newly-entered border slices so single-buffer WRF needs zero extra 9.44 MB ping-pong buffer.
 */
export function wrfShiftCascadeWgsl(): string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}

@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage, read> src_buf: array<u32>;
@group(0) @binding(2) var<storage, read_write> dst_buf: array<u32>;

@compute @workgroup_size(64)
fn wrf_shift_cascade(@builtin(global_invocation_id) gid: vec3u) {
  let localIdx = gid.x;
  if (localIdx >= WRF_CASCADE_VOXELS) {
    return;
  }
  let c = wrf_params.pad0.x;
  if (c >= WRF_CASCADES) {
    return;
  }
  let dx = bitcast<i32>(wrf_params.pad0.y);
  let dy = bitcast<i32>(wrf_params.pad0.z);
  let dz = bitcast<i32>(wrf_params.pad0.w);

  let vx = i32(localIdx % WRF_DIM_X);
  let vy = i32((localIdx / WRF_DIM_X) % WRF_DIM_Y);
  let vz = i32(localIdx / (WRF_DIM_X * WRF_DIM_Y));

  let ox = vx + dx;
  let oy = vy + dy;
  let oz = vz + dz;
  let dstBase = (c * WRF_CASCADE_VOXELS + localIdx) * 6u;

  if (
    ox >= 0 && ox < i32(WRF_DIM_X) &&
    oy >= 0 && oy < i32(WRF_DIM_Y) &&
    oz >= 0 && oz < i32(WRF_DIM_Z)
  ) {
    let srcBase = wrf_voxel_index(c, u32(ox), u32(oy), u32(oz)) * 6u;
    for (var f = 0u; f < 6u; f++) {
      dst_buf[dstBase + f] = src_buf[srcBase + f];
    }
  } else {
    for (var f = 0u; f < 6u; f++) {
      dst_buf[dstBase + f] = 0u;
    }
  }
}
`;
}

/**
 * Pass W1: Build 2-level occupancy mips + compact occupied voxels into `activeVoxels[]` + indirect args.
 */
export function wrfBuildMipsAndCompactWgsl(): string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}

@group(0) @binding(0) var<storage, read_write> wrf_occ: array<u32>;
@group(0) @binding(1) var<storage, read_write> wrf_active: array<u32>;
@group(0) @binding(2) var<storage, read_write> wrf_active_args: array<atomic<u32>>;

@compute @workgroup_size(64)
fn wrf_build_mip1(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= ${WRF_TOTAL_MASK}u) {
    return;
  }
  let c = idx / WRF_CASCADE_MASK;
  let rem = idx - c * WRF_CASCADE_MASK;
  let bx = rem % WRF_MASK_X;
  let by = (rem / WRF_MASK_X) % WRF_MASK_Y;
  let bz = rem / (WRF_MASK_X * WRF_MASK_Y);
  let ox = bx * 4u;
  let oy = by * 2u;
  let oz = bz * 4u;
  var bits = 0u;
  for (var dz = 0u; dz < 4u; dz++) {
    for (var dy = 0u; dy < 2u; dy++) {
      let rowBase = wrf_voxel_index(c, ox, oy + dy, oz + dz);
      for (var dx = 0u; dx < 4u; dx++) {
        if ((wrf_occ[rowBase + dx] & WRF_SOLID_BIT) != 0u) {
          bits |= 1u << (dx | (dy << 2u) | (dz << 3u));
        }
      }
    }
  }
  wrf_occ[WRF_OCC_MASK_OFF + idx] = bits;
}

@compute @workgroup_size(64)
fn wrf_build_mip2(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= ${WRF_TOTAL_COARSE_WORDS}u) {
    return;
  }
  let c = idx / WRF_CASCADE_COARSE_WORDS;
  let w = idx - c * WRF_CASCADE_COARSE_WORDS;
  let baseBit = w * 32u;
  var wordBits = 0u;
  for (var b = 0u; b < 32u; b++) {
    let ci = baseBit + b;
    let cx = ci & 7u;
    let cy = (ci >> 3u) & 7u;
    let cz = ci >> 6u;
    let bx = cx * 2u;
    let by = cy * 2u;
    let bz = cz * 2u;
    var anyMask = 0u;
    for (var dz = 0u; dz < 2u; dz++) {
      for (var dy = 0u; dy < 2u; dy++) {
        let mBase = wrf_mask_word(c, bx, by + dy, bz + dz);
        anyMask |= wrf_occ[mBase] | wrf_occ[mBase + 1u];
      }
    }
    if (anyMask != 0u) {
      wordBits |= 1u << b;
    }
  }
  wrf_occ[WRF_OCC_COARSE_OFF + idx] = wordBits;
}

@compute @workgroup_size(64)
fn wrf_compact_active(@builtin(global_invocation_id) gid: vec3u) {
  let vIdx = gid.x;
  if (vIdx >= ${WRF_TOTAL_VOXELS}u) {
    return;
  }
  let occ = wrf_occ[vIdx];
  let faceMask = occ & 63u;
  if ((occ & WRF_SOLID_BIT) == 0u || faceMask == 0u) {
    return;
  }
  let fCnt = countOneBits(faceMask);
  let baseSlot = atomicAdd(&wrf_active_args[3u], fCnt);
  var slot = baseSlot;
  for (var f = 0u; f < 6u; f++) {
    if ((faceMask & (1u << f)) != 0u) {
      if (slot < ${WRF_MAX_ACTIVE_FACES}u) {
        wrf_active[slot + 1u] = (vIdx << 3u) | f;
      }
      slot += 1u;
    }
  }
}

@compute @workgroup_size(1)
fn wrf_finalize_active_args() {
  let rawCount = atomicLoad(&wrf_active_args[3u]);
  let dense = rawCount > ${WRF_MAX_ACTIVE_FACES}u;
  let count = select(rawCount, ${WRF_TOTAL_FACES}u, dense);
  // Preserve demand in args[3]. Capacity only selects a traversal representation.
  wrf_active[0u] = count | select(0u, ${WRF_ACTIVE_DENSE_FLAG}u, dense);
  // Overflow walks every represented face, culling empty slots before heavy work.
  atomicStore(&wrf_active_args[0u], (count + 63u) >> 6u);
  atomicStore(&wrf_active_args[1u], 1u);
  atomicStore(&wrf_active_args[2u], 1u);
  // Offset 16 B (words 4..6): 100%-SIMD quarter-slice active-face dispatch for steady frames!
  let qCount = (count + 3u) >> 2u;
  atomicStore(&wrf_active_args[4u], (qCount + 63u) >> 6u);
  atomicStore(&wrf_active_args[5u], 1u);
  atomicStore(&wrf_active_args[6u], 1u);
  atomicStore(&wrf_active_args[7u], 0u);
}
`;
}

export const WRF_ACTIVE_FACE_WGSL = /* wgsl */ `
fn wrf_active_face(work: u32) -> u32 {
  let header = wrf_active[0u];
  let count = header & 0x7fffffffu;
  let idx = select((work << 2u) | (wrf_params.ctrl.x & 3u), work, wrf_params.extra.w != 0u);
  if (idx >= count) {
    return 0xffffffffu;
  }
  if ((header & ${WRF_ACTIVE_DENSE_FLAG}u) != 0u) {
    let voxel = idx / 6u;
    let face = idx % 6u;
    let need = WRF_SOLID_BIT | (1u << face);
    return select(0xffffffffu, (voxel << 3u) | face, (wrf_occ[voxel] & need) == need);
  }
  return wrf_active[idx + 1u];
}
`;

/**
 * Pass W2 (Optional lightweight live G-Buffer albedo refinement, <= 0.06 ms):
 * Stamps visible on-screen textured diffuse albedo directly into Cascade 0/1/2 voxel faces
 * so textured walls, wood floors, and paintings immediately reflect true per-texel albedo.
 */
export function wrfInjectGbufWgsl(): string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${PACKED_CAMERA_TYPE.wgsl_declaration}

@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<uniform> wrf_camera: CommandEncoder;
@group(0) @binding(2) var gbuf_depth: texture_depth_2d;
@group(0) @binding(3) var gbuf_rt0: texture_2d<f32>;
@group(0) @binding(4) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(5) var<storage, read> wrf_occ: array<u32>;
@group(0) @binding(6) var<storage, read_write> wrf_albedo: array<u32>;

${WRF_CASCADE_INFO_WGSL}

@compute @workgroup_size(8, 8)
fn wrf_inject_gbuf(@builtin(global_invocation_id) gid: vec3u) {
  // Stride 4 pixels in X and Y (1/16 screen pixels = ~130k samples at 1080p, < 0.06 ms).
  let dims = vec2u(wrf_params.extra.xy);
  let jitter = vec2u((wrf_params.ctrl.x & 3u), (wrf_params.ctrl.x >> 2u) & 3u);
  let px = gid.xy * 4u + jitter;
  if (any(px >= dims)) {
    return;
  }
  let rz = textureLoad(gbuf_depth, vec2i(px), 0);
  if (!(rz > 0.0 && rz <= 1.0)) {
    return;
  }
  let rt2 = textureLoad(gbuf_rt2, vec2i(px), 0).xy;
  if (!deferred_is_valid_pixel(rt2.y, wrf_params.extra.z)) {
    return;
  }
  let geoN = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
  let rt0 = textureLoad(gbuf_rt0, vec2i(px), 0);
  let linAlb = rt0.rgb * rt0.rgb;
  let worldPos = deferred_reconstruct_position(px, dims, rz, wrf_camera.view_projection_matrix_inverse);

  // Refine textured diffuse albedo ONLY in near-field Cascade 0 (0.25 m) with smooth EMA blending.
  // Coarse cascades C1 (0.75 m) and C2 (2.25 m) aggregate multiple disparate objects per voxel;
  // overwriting them with single-pixel screen samples causes permanent parallax darkening when
  // camera strafes/whip-pans reveal dark clutter behind bright walls/columns.
  let info = wrf_params.cascade0;
  let s = info.w;
  let rel = (worldPos + vec3f(1.0e-4) - info.xyz) / s;
  let vi = vec3i(floor(rel));
  if (vi.x < 0 || vi.x >= i32(WRF_DIM_X) || vi.y < 0 || vi.y >= i32(WRF_DIM_Y) || vi.z < 0 || vi.z >= i32(WRF_DIM_Z)) {
    return;
  }
  let vIdx = wrf_voxel_index(0u, u32(vi.x), u32(vi.y), u32(vi.z));
  let occ = wrf_occ[vIdx];
  if ((occ & WRF_SOLID_BIT) == 0u) {
    return;
  }
  let clampedAlb = clamp(linAlb, vec3f(0.0), vec3f(0.98));
  for (var f = 0u; f < 6u; f++) {
    if ((occ & (1u << f)) != 0u && dot(wrf_face_normal(f), geoN) > 0.65) {
      let fIdx = vIdx * 6u + f;
      let prevWord = wrf_albedo[fIdx];
      var outAlb = clampedAlb;
      if ((prevWord >> 24u) >= 200u) {
        outAlb = mix(unpack4x8unorm(prevWord).rgb, clampedAlb, 0.20);
      }
      wrf_albedo[fIdx] = pack4x8unorm(vec4f(outAlb, 1.0));
    }
  }
}
`;
}

/**
 * Pass W3: Deadlock-free Direct Sun + Local Light + Emissive injection into all active voxel faces.
 * Evaluates exact physical Sun + Point + Spot + 4-sample stratified RectAreaLight direct irradiance
 * with fast 3-cascade hierarchical occupancy DDA shadow rays -> instant F0 outgoing radiance L_direct!
 */
export function wrfInjectDirectWgsl(): string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}
${LIGHT_ATTENUATION_WGSL}
${VSM_SAMPLING_TYPES_WGSL}

struct WrfLightGridUniform {
  origin: vec4i,
  counts: vec4u,
}

struct WrfLightRecord {
  posOrDirType: vec4f,
  colorRange: vec4f,
  spotDirCone: vec4f,
  penumbraRadius: vec4f,
}

@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage, read> wrf_occ: array<u32>;
@group(0) @binding(2) var<storage, read> wrf_albedo: array<u32>;
@group(0) @binding(3) var<storage, read> wrf_emissive: array<u32>;
@group(0) @binding(4) var<storage, read> wrf_active: array<u32>;
@group(0) @binding(5) var<storage, read_write> wrf_direct: array<u32>;
@group(0) @binding(6) var<storage, read_write> wrf_total: array<u32>;

@group(1) @binding(0) var<uniform> wrf_light_uniform: WrfLightGridUniform;
@group(1) @binding(1) var<storage, read> wrf_lights: array<WrfLightRecord>;
@group(1) @binding(2) var<storage, read> wrf_light_grid_data: array<u32>;
@group(1) @binding(3) var<uniform> wrf_sun_csm: VsmSamplingConstants;
@group(1) @binding(4) var wrf_sun_atlas: texture_depth_2d;
@group(1) @binding(5) var wrf_sun_compare_sampler: sampler_comparison;

${wrfDdaHelpersWgsl("wrf_occ", null)}
${WRF_ACTIVE_FACE_WGSL}

fn wrf_csm_texel_world(c: u32) -> f32 {
  let v = wrf_sun_csm.cascade_texel_world;
  return select(select(v.x, v.y, c == 1u), select(v.z, v.w, c == 3u), c >= 2u);
}

fn wrf_sample_sun_csm(worldPos: vec3f, normal: vec3f, sunDir: vec3f, voxelSize: f32) -> f32 {
  if (wrf_sun_csm.atlas_and_control.z < 0.5) {
    return -1.0;
  }
  let ndl = clamp(dot(normal, sunDir), 0.0, 1.0);
  for (var c = 0u; c < 4u; c++) {
    let texel = wrf_csm_texel_world(c);
    let bias = texel * (2.5 + 1.5 * (1.0 - ndl));
    let p = worldPos + normal * bias;
    let clip = wrf_sun_csm.cascade_vp[c] * vec4f(p, 1.0);
    if (max(abs(clip.x), abs(clip.y)) < 0.98 && clip.z > 0.002 && clip.z < 0.998) {
      let rect = wrf_sun_csm.cascade_atlas[c];
      let invAtlas = wrf_sun_csm.atlas_and_control.xy;
      let uv = vec2f(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5);
      let baseUv = rect.xy + uv * rect.zw;
      let pad = invAtlas * 1.5;
      let uvMin = rect.xy + pad;
      let uvMax = rect.xy + rect.zw - pad;
      let refZ = clamp(clip.z + 2.0e-5, 0.0, 1.0);
      let rUv = invAtlas * clamp((0.20 * voxelSize) / max(texel, 1.0e-4), 1.0, 2.25);
      // Deterministic 4-tap rotated cross PCF: zero stochastic oscillation in wrf_direct
      // (prevents max(prevTotal - loDirect, 0) rectifier energy pumping in multi-bounce!).
      let v0 = textureSampleCompareLevel(wrf_sun_atlas, wrf_sun_compare_sampler, clamp(baseUv + vec2f(rUv.x, 0.0), uvMin, uvMax), refZ);
      let v1 = textureSampleCompareLevel(wrf_sun_atlas, wrf_sun_compare_sampler, clamp(baseUv - vec2f(rUv.x, 0.0), uvMin, uvMax), refZ);
      let v2 = textureSampleCompareLevel(wrf_sun_atlas, wrf_sun_compare_sampler, clamp(baseUv + vec2f(0.0, rUv.y), uvMin, uvMax), refZ);
      let v3 = textureSampleCompareLevel(wrf_sun_atlas, wrf_sun_compare_sampler, clamp(baseUv - vec2f(0.0, rUv.y), uvMin, uvMax), refZ);
      return 0.25 * (v0 + v1 + v2 + v3);
    }
  }
  return -1.0;
}

fn wrf_eval_local_light_irr(
  rec: WrfLightRecord,
  pos: vec3f,
  normal: vec3f,
  voxelSize: f32,
  startCascade: u32
) -> vec3f {
  let rawTag = light_grid_decode_tag(rec.posOrDirType.w);
  let castsShadow = light_grid_casts_shadow(rec.posOrDirType.w);
  let ltype = rawTag & 3u;
  let smoothM2 = light_grid_quadratic_smooth(&wrf_light_grid_data, rec.posOrDirType.w);
  let range = rec.colorRange.w;
  let normalBias = 0.22 * voxelSize;
  let dirBias = 0.18 * voxelSize;

  if (ltype == 2u) {
    // Non-sun directional light
    let toLight = normalize(rec.posOrDirType.xyz);
    let ndl = max(dot(normal, toLight), 0.0);
    if (ndl <= 0.0) {
      return vec3f(0.0);
    }
    if (castsShadow) {
      let sh = wrf_trace_dda(pos + normal * normalBias + toLight * dirBias, toLight, 0.0, 120.0, startCascade, true, false);
      if (sh.hit) {
        return vec3f(0.0);
      }
    }
    return rec.colorRange.xyz * ndl;
  }

  if (ltype == 3u) {
    // RectAreaLight: 4-tap stratified (2x2) integration for noise-free area direct & soft shadow.
    let dir = rec.spotDirCone.xyz;
    let twoSided = rec.spotDirCone.w < 0.0;
    let halfW = abs(rec.spotDirCone.w);
    let halfH = rec.penumbraRadius.w;
    let right = rec.penumbraRadius.xyz;
    let up = cross(dir, right);
    let toPoint = pos - rec.posOrDirType.xyz;
    if (!twoSided && dot(toPoint, dir) <= 0.0) {
      return vec3f(0.0);
    }
    var rangeWin = 1.0;
    if (range > 0.0 && range < 1.0e18) {
      let cu = clamp(dot(toPoint, right), -halfW, halfW);
      let cv = clamp(dot(toPoint, up), -halfH, halfH);
      let closest = rec.posOrDirType.xyz + right * cu + up * cv;
      let distToRect = length(closest - pos);
      if (distToRect >= range) {
        return vec3f(0.0);
      }
      let ratio = distToRect / range;
      let r2 = ratio * ratio;
      let win = max(1.0 - r2 * r2, 0.0);
      rangeWin = win * win;
    }
    let sides = select(1.0, 2.0, twoSided);
    let hasAuthoredSky = light_grid_has_authored_sky(rec.posOrDirType.w);
    var irrSum = vec3f(0.0);
    let offs = array<vec2f, 4>(
      vec2f(-0.5, -0.5),
      vec2f(0.5, -0.5),
      vec2f(-0.5, 0.5),
      vec2f(0.5, 0.5)
    );
    for (var sIdx = 0u; sIdx < 4u; sIdx++) {
      let o = offs[sIdx];
      let samplePos = rec.posOrDirType.xyz + right * (o.x * halfW) + up * (o.y * halfH);
      let delta = samplePos - pos;
      let dist2 = dot(delta, delta);
      if (dist2 <= 1.0e-5) {
        continue;
      }
      let dist = sqrt(dist2);
      let toLight = delta / dist;
      let ndl = max(dot(normal, toLight), 0.0);
      if (ndl <= 0.0) {
        continue;
      }
      let rawCosL = dot(-toLight, dir);
      let cosL = select(max(rawCosL, 0.0), abs(rawCosL), twoSided);
      if (cosL <= 0.0) {
        continue;
      }
      let shadowLen = dist - dirBias - 0.55 * voxelSize;
      if (castsShadow && shadowLen > 0.1 * voxelSize) {
        let sh = wrf_trace_dda(pos + normal * normalBias + toLight * dirBias, toLight, 0.0, shadowLen, startCascade, true, false);
        if (sh.hit) {
          continue;
        }
      }
      let qSmooth = light_quadratic_smooth_factor(dist2, smoothM2);
      if (hasAuthoredSky) {
        let le = light_grid_authored_sky_le(&wrf_light_grid_data, rec.posOrDirType.w, -toLight, dir);
        irrSum += le * (4.0 * halfW * halfH * cosL * ndl * rangeWin * qSmooth / max(dist2, 0.04));
      } else {
        let atten = (cosL * ndl * rangeWin * qSmooth) / (WRF_PI * sides * max(dist2, 0.04));
        irrSum += rec.colorRange.xyz * atten;
      }
    }
    return irrSum * 0.25;
  }

  // Point (0) or Spot (1)
  let delta = rec.posOrDirType.xyz - pos;
  let dist2 = dot(delta, delta);
  if (dist2 <= 1.0e-5) {
    return vec3f(0.0);
  }
  let dist = sqrt(dist2);
  let radius = max(rec.penumbraRadius.y, 0.0);
  let cutoff = select(0.0, range, range > 0.0 && range < 1.0e18);
  if (cutoff > 0.0 && dist >= radius + cutoff) {
    return vec3f(0.0);
  }
  let toLight = delta / dist;
  let ndl = max(dot(normal, toLight), 0.0);
  if (ndl <= 0.0) {
    return vec3f(0.0);
  }
  var atten = light_sphere_distance_attenuation(dist, radius, cutoff) * light_quadratic_smooth_factor(dist2, smoothM2);
  if (ltype == 1u) {
    atten *= light_get_sphere_spot_attenuation(
      rec.spotDirCone.w,
      rec.penumbraRadius.x,
      dot(-toLight, rec.spotDirCone.xyz),
      radius / max(dist, max(radius, 0.01))
    );
  }
  if (atten <= 0.0) {
    return vec3f(0.0);
  }
  let shadowLen = dist - dirBias - max(radius, 0.55 * voxelSize);
  if (castsShadow && shadowLen > 0.1 * voxelSize) {
    let sh = wrf_trace_dda(pos + normal * normalBias + toLight * dirBias, toLight, 0.0, shadowLen, startCascade, true, false);
    if (sh.hit) {
      return vec3f(0.0);
    }
  }
  return rec.colorRange.xyz * (atten * ndl);
}

@compute @workgroup_size(64)
fn wrf_inject_direct(@builtin(global_invocation_id) gid: vec3u) {
  let packedFace = wrf_active_face(gid.x);
  if (packedFace == 0xffffffffu) { return; }
  let vIdx = packedFace >> 3u;
  let f = packedFace & 7u;

  let c = vIdx / WRF_CASCADE_VOXELS;
  let rem = vIdx - c * WRF_CASCADE_VOXELS;
  let vx = rem % WRF_DIM_X;
  let vy = (rem / WRF_DIM_X) % WRF_DIM_Y;
  let vz = rem / (WRF_DIM_X * WRF_DIM_Y);
  let info = wrf_cascade_info(c);
  let s = info.w;
  let center = info.xyz + (vec3f(f32(vx), f32(vy), f32(vz)) + vec3f(0.5)) * s;

  let emissive = wrf_unpack_rgb9e5(wrf_emissive[vIdx]);
  let hasSun = wrf_params.sunDirection.w > 0.5;
  let sunDir = wrf_params.sunDirection.xyz;
  let sunIrr = wrf_params.sunIrradiance.xyz;
  let totalLights = min(wrf_light_uniform.counts.x, arrayLength(&wrf_lights));
  let faceIdx = vIdx * 6u + f;
  let fnrm = wrf_face_normal(f);
  let fpos = center + fnrm * (0.52 * s);

  // The grid's primary and overflow lists are disjoint. Query at the actual
  // face receiver, and use the full light list outside the spatial grid.
  let dim = wrf_light_uniform.counts.w;
  let kLight = wrf_light_uniform.counts.z;
  let globalCount = wrf_light_uniform.counts.y;
  let globalTailCount = light_grid_global_tail_count(wrf_light_uniform.origin.w);
  var useGrid = totalLights > 16u && dim > 0u;
  var pageCount = 0u;
  var pageSlot = 0u;
  var pageTailOffset = 0u;
  var pageTailCount = 0u;
  if (useGrid) {
    let halfDim = i32(dim / 2u);
    let cCoord = vec3i(floor(fpos / ${GI_LIGHT_GRID_COARSE_SPAN}));
    let deltaC = cCoord - wrf_light_uniform.origin.xyz;
    if (all(deltaC >= vec3i(-halfDim)) && all(deltaC <= vec3i(i32(dim) - 1 - halfDim))) {
      let wx = u32(((cCoord.x % i32(dim)) + i32(dim)) % i32(dim));
      let wy = u32(((cCoord.y % i32(dim)) + i32(dim)) % i32(dim));
      let wz = u32(((cCoord.z % i32(dim)) + i32(dim)) % i32(dim));
      pageSlot = (wz * dim + wy) * dim + wx;
      pageCount = wrf_light_grid_data[${GI_LIGHT_GRID_COUNTS_OFFSET}u + pageSlot];
      pageTailOffset = wrf_light_grid_data[${GI_LIGHT_GRID_TAIL_META_OFFSET}u + pageSlot * 2u];
      pageTailCount = wrf_light_grid_data[${GI_LIGHT_GRID_TAIL_META_OFFSET}u + pageSlot * 2u + 1u];
    } else {
      useGrid = false;
    }
  }

  let albedo = unpack4x8unorm(wrf_albedo[faceIdx]).rgb;
  var irr = vec3f(0.0);

  if (hasSun) {
    let ndl = dot(fnrm, sunDir);
    if (ndl > 0.0) {
      let csmVis = wrf_sample_sun_csm(center + fnrm * (0.15 * s), fnrm, sunDir, s);
      if (csmVis >= 0.0) {
        irr += sunIrr * (ndl * csmVis);
      } else {
        let sh = wrf_trace_dda(center + fnrm * (0.72 * s) + sunDir * (0.20 * s), sunDir, 0.0, 120.0, c, true, false);
        if (!sh.hit) {
          irr += sunIrr * ndl;
        }
      }
    }
  }

  if (totalLights > 0u) {
    if (!useGrid) {
      for (var li = 0u; li < totalLights; li++) {
        irr += wrf_eval_local_light_irr(wrf_lights[li], fpos, fnrm, s, c);
      }
    } else {
      for (var m = 0u; m < pageCount; m++) {
        let li = wrf_light_grid_data[${GI_LIGHT_GRID_INDICES_OFFSET}u + pageSlot * kLight + m];
        irr += wrf_eval_local_light_irr(wrf_lights[li], fpos, fnrm, s, c);
      }
      for (var m = 0u; m < globalCount; m++) {
        let li = wrf_light_grid_data[m];
        irr += wrf_eval_local_light_irr(wrf_lights[li], fpos, fnrm, s, c);
      }
      for (var m = 0u; m < pageTailCount; m++) {
        let li = wrf_light_grid_data[${GI_LIGHT_GRID_TAIL_POOL_OFFSET}u + pageTailOffset + m];
        irr += wrf_eval_local_light_irr(wrf_lights[li], fpos, fnrm, s, c);
      }
      for (var m = 0u; m < globalTailCount; m++) {
        let li = wrf_light_grid_data[${GI_LIGHT_GRID_TAIL_POOL_OFFSET}u + m];
        irr += wrf_eval_local_light_irr(wrf_lights[li], fpos, fnrm, s, c);
      }
    }
  }

  let loDirect = max(emissive + (albedo * WRF_INV_PI) * irr, vec3f(0.0));
  // Rebase against the OLD direct field before replacing it.
  let previousIndirect = max(wrf_unpack_rgb9e5(wrf_total[faceIdx]) - wrf_unpack_rgb9e5(wrf_direct[faceIdx]), vec3f(0.0));
  wrf_direct[faceIdx] = wrf_pack_rgb9e5(loDirect);
  wrf_total[faceIdx] = wrf_pack_rgb9e5(loDirect + previousIndirect);
}
`;
}

/**
 * Pass W4: immutable previous-sweep snapshot, one writer per destination face.
 * Cross-workgroup in-place sampling has no defined global Gauss-Seidel order.
 * Quarter-slice updates preserve destination faces not selected for this sweep.
 */
export function wrfPropagateBounceWgsl(mode: "atlas" | "phys-fallback" | boolean): string {
  const envWgsl =
    mode === "atlas"
      ? giWorldEnvironmentAtlasWgsl(2)
      : giWorldEnvironmentWgsl(mode === true || mode === "phys-fallback");
  return /* wgsl */ `
${WRF_COMMON_WGSL}
${envWgsl}

@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage, read> wrf_occ: array<u32>;
@group(0) @binding(2) var<storage, read> wrf_albedo: array<u32>;
@group(0) @binding(3) var<storage, read> wrf_active: array<u32>;
@group(0) @binding(4) var<storage, read> wrf_direct: array<u32>;
@group(0) @binding(5) var<storage, read_write> wrf_total: array<u32>;
@group(0) @binding(6) var<storage, read> wrf_previous_total: array<u32>;

${wrfDdaHelpersWgsl("wrf_occ", "wrf_previous_total")}
${WRF_ACTIVE_FACE_WGSL}

@compute @workgroup_size(64)
fn wrf_propagate_bounce(@builtin(global_invocation_id) gid: vec3u) {
  let packedFace = wrf_active_face(gid.x);
  if (packedFace == 0xffffffffu) { return; }
  let vIdx = packedFace >> 3u;
  let f = packedFace & 7u;
  let faceIdx = vIdx * 6u + f;

  let c = vIdx / WRF_CASCADE_VOXELS;
  let rem = vIdx - c * WRF_CASCADE_VOXELS;
  let vx = rem % WRF_DIM_X;
  let vy = (rem / WRF_DIM_X) % WRF_DIM_Y;
  let vz = rem / (WRF_DIM_X * WRF_DIM_Y);
  let info = wrf_cascade_info(c);
  let s = info.w;
  let center = info.xyz + (vec3f(f32(vx), f32(vy), f32(vz)) + vec3f(0.5)) * s;

  let alpha = clamp(wrf_params.sunIrradiance.w, 0.05, 1.0);
  let frameSeed = wrf_params.ctrl.x * 1664525u + wrf_params.ctrl.y * 1013904223u;

  let fnrm = wrf_face_normal(f);
  let fpos = center + fnrm * (0.55 * s);
  let albedo = unpack4x8unorm(wrf_albedo[faceIdx]).rgb;
  let loDirect = wrf_unpack_rgb9e5(wrf_direct[faceIdx]);
  let rawPrevTotal = wrf_previous_total[faceIdx];
  let prevTotal = wrf_unpack_rgb9e5(rawPrevTotal);
  let prevInd = max(prevTotal - loDirect, vec3f(0.0));
  let effAlpha = select(alpha, 1.0, rawPrevTotal == 0u);

  let h0 = wrf_hash32(vIdx * 7u + f * 31u + frameSeed);
  let h1 = wrf_hash32(h0 ^ 0x9e3779b9u);
  let r2Base = vec2f(f32(h0 & 0xffffu), f32(h1 & 0xffffu)) * (1.0 / 65536.0);

  var radSum = vec3f(0.0);
  // 8 stratified cosine-hemisphere rays (4 azimuth sectors x 2 elevation bands) — matches bootstrap quality!
  for (var r = 0u; r < 8u; r++) {
    let strat = vec2f(
      (f32(r & 1u) + fract(r2Base.x + f32(r) * 0.7548776662)) * 0.5,
      (f32(r >> 1u) + fract(r2Base.y + f32(r) * 0.5698402910)) * 0.25
    );
    let rayDir = wrf_cosine_dir(fnrm, strat);
    let rayOrigin = center + fnrm * (0.72 * s) + rayDir * (0.20 * s);
    let hit = wrf_trace_dda(rayOrigin, rayDir, 0.0, 90.0, c, false, false);
    if (hit.hit) {
      radSum += hit.radiance;
    } else {
      radSum += max(gi_environment(fpos, rayDir), vec3f(0.0));
    }
  }
  // Cosine-weighted estimator: E = pi * mean(L_in); Lambertian Lo_ind = (albedo / pi) * E = albedo * mean(L_in).
  let indNew = clamp(albedo * (radSum * 0.125), vec3f(0.0), vec3f(65000.0));
  let indFinal = mix(prevInd, indNew, effAlpha);
  wrf_total[faceIdx] = wrf_pack_rgb9e5(loDirect + indFinal);
}
`;
}

import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { DEFERRED_OCT_CODEC_WGSL, DEFERRED_RECONSTRUCT_POSITION_WGSL } from "../deferred_surface_read.js";
import { LIGHT_ATTENUATION_WGSL } from "../light_attenuation.js";
import { PACKED_CAMERA_TYPE } from "../packed_camera.js";
import { VSM_SAMPLING_TYPES_WGSL } from "../vsm/vsm_sampling.js";
import { giCwbvh8RefractTraceCore8InlineWgsl } from "./gi_cwbvh8.js";
import { giWorldEnvironmentWgsl } from "./gi_world_environment.js";

/**
 * Unified 3-Cascade 6-Face World Radiance Field (`WorldRadianceField`).
 *
 * Replaces the deadlocking SHaRC hash cache and multi-cascade software CWBVH-8 GI tracing
 * with a single world-space 3-cascade toroidal clipmap of 6-directional surface voxels:
 *   - Cascade 0: 64 x 32 x 64 @ 0.20 m/voxel (12.8 x 6.4 x 12.8 m near field)
 *   - Cascade 1: 64 x 32 x 64 @ 0.60 m/voxel (38.4 x 19.2 x 38.4 m mid field)
 *   - Cascade 2: 64 x 32 x 64 @ 1.80 m/voxel (115.2 x 57.6 x 115.2 m far field)
 *
 * Each occupied voxel stores 6 directional faces (+X, -X, +Y, -Y, +Z, -Z) so thin walls
 * never bleed exterior sunlight to interior rooms. Direct sun + local lighting is injected
 * immediately on Frame 0 (zero PENDING deadlock), followed by 2-level occupancy-mip DDA
 * multi-bounce propagation (3 sweeps on F0 -> instant 3-bounce GI).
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
export const WRF_MAX_ACTIVE_FACES = 262144;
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
  let expRaw = i32(floor(log2(maxC))) + 16;
  let expShared = clamp(expRaw, 0, 31);
  let denom = exp2(f32(expShared - 24));
  var r = u32(floor(rgb.r / denom + 0.5));
  var g = u32(floor(rgb.g / denom + 0.5));
  var b = u32(floor(rgb.b / denom + 0.5));
  var e = u32(expShared);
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
  let e = i32((p >> 27u) & 31u);
  let scale = exp2(f32(e - 24));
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
export function wrfSurfaceLookupHelpersWgsl(occBuf: string, radBuf: string): string {
  return /* wgsl */ `
fn wrf_cascade_info(c: u32) -> vec4f {
  if (c == 0u) {
    return wrf_params.cascade0;
  }
  if (c == 1u) {
    return wrf_params.cascade1;
  }
  return wrf_params.cascade2;
}

fn wrf_is_solid_fast(c: u32, vx: u32, vy: u32, vz: u32) -> bool {
  let mw = ${occBuf}[wrf_mask_word(c, vx >> 2u, vy >> 1u, vz >> 2u)];
  return (mw & (1u << wrf_mask_bit(vx, vy, vz))) != 0u;
}

fn wrf_sample_voxel_dir(vIdx: u32, occ: u32, outDir: vec3f) -> vec3f {
  let fx = select(1u, 0u, outDir.x >= 0.0);
  let fy = select(3u, 2u, outDir.y >= 0.0);
  let fz = select(5u, 4u, outDir.z >= 0.0);
  let wRaw = outDir * outDir;
  let base = vIdx * 6u;
  var sum = vec3f(0.0);
  var wSum = 0.0;
  if ((occ & (1u << fx)) != 0u && wRaw.x > 1.0e-5) {
    sum += wrf_unpack_rgb9e5(${radBuf}[base + fx]) * wRaw.x;
    wSum += wRaw.x;
  }
  if ((occ & (1u << fy)) != 0u && wRaw.y > 1.0e-5) {
    sum += wrf_unpack_rgb9e5(${radBuf}[base + fy]) * wRaw.y;
    wSum += wRaw.y;
  }
  if ((occ & (1u << fz)) != 0u && wRaw.z > 1.0e-5) {
    sum += wrf_unpack_rgb9e5(${radBuf}[base + fz]) * wRaw.z;
    wSum += wRaw.z;
  }
  if (wSum > 1.0e-5) {
    return sum / wSum;
  }
  var anySum = vec3f(0.0);
  var anyCount = 0.0;
  for (var f = 0u; f < 6u; f++) {
    if ((occ & (1u << f)) != 0u) {
      anySum += wrf_unpack_rgb9e5(${radBuf}[base + f]);
      anyCount += 1.0;
    }
  }
  return select(vec3f(0.0), anySum / max(anyCount, 1.0), anyCount > 0.0);
}
`;
}

/**
 * Generates read-only hierarchical 3-cascade DDA functions bound to `occBuf` and optional `radBuf`.
 * Keeps the shader modular so `wrfInjectDirect` (shadow-only), `wrfPropagateBounce`, and `ScreenProbeGi`
 * share the exact same watertight traversal math.
 */
export function wrfDdaHelpersWgsl(
  occBuf: string,
  radBuf: string | null,
  radIsAtomic = false
): string {
  const loadRad = (idxExpr: string): string =>
    radIsAtomic ? `atomicLoad(&${radBuf}[${idxExpr}])` : `${radBuf}[${idxExpr}]`;
  const sampleFaceFn = radBuf !== null
    ? /* wgsl */ `
fn wrf_is_solid_fast(c: u32, vx: u32, vy: u32, vz: u32) -> bool {
  let mw = ${occBuf}[wrf_mask_word(c, vx >> 2u, vy >> 1u, vz >> 2u)];
  return (mw & (1u << wrf_mask_bit(vx, vy, vz))) != 0u;
}

fn wrf_sample_voxel_dir(vIdx: u32, occ: u32, outDir: vec3f) -> vec3f {
  // Sample the 3 cardinal faces aligned with outDir (opposing incoming rayDir).
  let fx = select(1u, 0u, outDir.x >= 0.0);
  let fy = select(3u, 2u, outDir.y >= 0.0);
  let fz = select(5u, 4u, outDir.z >= 0.0);
  let wRaw = outDir * outDir;
  let base = vIdx * 6u;
  var sum = vec3f(0.0);
  var wSum = 0.0;
  if ((occ & (1u << fx)) != 0u && wRaw.x > 1.0e-5) {
    sum += wrf_unpack_rgb9e5(${loadRad("base + fx")}) * wRaw.x;
    wSum += wRaw.x;
  }
  if ((occ & (1u << fy)) != 0u && wRaw.y > 1.0e-5) {
    sum += wrf_unpack_rgb9e5(${loadRad("base + fy")}) * wRaw.y;
    wSum += wRaw.y;
  }
  if ((occ & (1u << fz)) != 0u && wRaw.z > 1.0e-5) {
    sum += wrf_unpack_rgb9e5(${loadRad("base + fz")}) * wRaw.z;
    wSum += wRaw.z;
  }
  if (wSum > 1.0e-5) {
    return sum / wSum;
  }
  // Grazing corner fallback: average any present face on this voxel rather than returning black.
  var anySum = vec3f(0.0);
  var anyCount = 0.0;
  for (var f = 0u; f < 6u; f++) {
    if ((occ & (1u << f)) != 0u) {
      anySum += wrf_unpack_rgb9e5(${loadRad("base + f")});
      anyCount += 1.0;
    }
  }
  return select(vec3f(0.0), anySum / max(anyCount, 1.0), anyCount > 0.0);
}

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

fn wrf_lookup_surface_radiance(worldPos: vec3f, normal: vec3f) -> vec4f {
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
          return vec4f(wrf_sample_voxel_dir(vIdx, occ, normal), 1.0);
        }
      }
    }
  }
  return vec4f(0.0);
}
`
    : "";

  return /* wgsl */ `
fn wrf_cascade_info(c: u32) -> vec4f {
  if (c == 0u) {
    return wrf_params.cascade0;
  }
  if (c == 1u) {
    return wrf_params.cascade1;
  }
  return wrf_params.cascade2;
}
${sampleFaceFn}

struct WrfDdaHit {
  hit: bool,
  t: f32,
  radiance: vec3f,
}

fn wrf_step_out_of_block3(posLocal: vec3f, invDir: vec3f, dirSign: vec3f, blockSize: vec3f, invBlock: vec3f) -> f32 {
  let bMin = floor(posLocal * invBlock) * blockSize;
  let bMax = bMin + blockSize;
  let nextBound = select(bMin, bMax, dirSign > vec3f(0.0));
  let dt = (nextBound - posLocal) * invDir;
  let tStep = min(dt.x, min(dt.y, dt.z));
  return max(tStep, 0.0) + 0.002;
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
  let dirSign = sign(safeDir);
  let dimF = vec3f(f32(WRF_DIM_X), f32(WRF_DIM_Y), f32(WRF_DIM_Z));

  var t = max(tMin, 0.0);
  var c = startCascade;
  var skippedSelf = !skipStartVoxel;
  // Hoist cascade transform (origin, s, invS, baseLocal, dirLocal) out of the 24-step inner loop:
  // eliminates 24x uniform switch + 24x FP32 div + 24x origin subtract per ray across GI/WRF/Refl!
  var curC = 0xffffffffu;
  var s = 0.25;
  var baseLocal = vec3f(0.0);
  var dirLocal = vec3f(0.0);
  // L1/L2-resident 2-level bitmask DDA (192 B coarse 8x4x8 + 49.15 KiB exact 4x2x4 1-bit mask -> 0 mip0 loads on empty/shadow!).
  for (var iter = 0u; iter < 24u; iter++) {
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
    let vi = vec3u(clamp(vec3i(floor(pLocal)), vec3i(0), vec3i(i32(WRF_DIM_X) - 1, i32(WRF_DIM_Y) - 1, i32(WRF_DIM_Z) - 1)));
    // Level 2 (192 B): 8x4x8 coarse 1-bit empty-space skip
    let cBitIdx = wrf_coarse_bit_index(vi.x >> 3u, vi.y >> 2u, vi.z >> 3u);
    let cWord = ${occBuf}[WRF_OCC_COARSE_OFF + c * WRF_CASCADE_COARSE_WORDS + (cBitIdx >> 5u)];
    if ((cWord & (1u << (cBitIdx & 31u))) == 0u) {
      skippedSelf = true;
      t += wrf_step_out_of_block3(pLocal, invDir, dirSign, vec3f(8.0, 4.0, 8.0), vec3f(0.125, 0.25, 0.125)) * s;
      continue;
    }
    // Level 1+0 (49.15 KiB): 4x2x4 exact 1-bit solid occupancy bitmask with 0-load 2x2x2 register sub-mask skip!
    let maskWord = ${occBuf}[wrf_mask_word(c, vi.x >> 2u, vi.y >> 1u, vi.z >> 2u)];
    if (maskWord == 0u) {
      skippedSelf = true;
      t += wrf_step_out_of_block3(pLocal, invDir, dirSign, vec3f(4.0, 2.0, 4.0), vec3f(0.25, 0.5, 0.25)) * s;
      continue;
    }
    let sub2x2Mask = select(0x33333333u, 0xccccccccu, (vi.x & 2u) != 0u) &
      select(0x0000ffffu, 0xffff0000u, (vi.z & 2u) != 0u);
    if ((maskWord & sub2x2Mask) == 0u) {
      skippedSelf = true;
      t += wrf_step_out_of_block3(pLocal, invDir, dirSign, vec3f(2.0, 2.0, 2.0), vec3f(0.5, 0.5, 0.5)) * s;
      continue;
    }
    if ((maskWord & (1u << wrf_mask_bit(vi.x, vi.y, vi.z))) != 0u) {
      if (!skippedSelf) {
        skippedSelf = true;
        t += wrf_step_out_of_block3(pLocal, invDir, dirSign, vec3f(1.0), vec3f(1.0)) * s;
        continue;
      }
      result.hit = true;
      result.t = t;
      ${radBuf !== null ? `if (!shadowOnly) { let vIdx = wrf_voxel_index(c, vi.x, vi.y, vi.z); result.radiance = wrf_sample_voxel_dir(vIdx, ${occBuf}[vIdx], -dir); }` : ""}
      return result;
    }
    skippedSelf = true;
    t += wrf_step_out_of_block3(pLocal, invDir, dirSign, vec3f(1.0), vec3f(1.0)) * s;
  }
  return result;
}
`;
}

/**
 * Pass W0: 6-axis coherent multi-hit Core8 triangle voxelizer.
 * Dispatched once per dirty cascade with 3 axis pairs x 2 directions x 2 diagonal sub-rays:
 *   - Axis 0 (±X): 32 x 64 = 2,048 columns
 *   - Axis 1 (±Y): 64 x 64 = 4,096 columns
 *   - Axis 2 (±Z): 64 x 32 = 2,048 columns
 * Total = 8,192 columns x 4 (2 dirs x 2 sub-rays) = 32,768 coherent rays per cascade.
 */
export function wrfVoxelizeWgsl(withWpo = false): string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}
${giCwbvh8RefractTraceCore8InlineWgsl(64, 1, 16, false, withWpo, false, false, 1, false, 0)}

@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage, read_write> wrf_occ: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> wrf_albedo: array<u32>;
@group(0) @binding(3) var<storage, read_write> wrf_emissive: array<u32>;

fn wrf_cascade_info(c: u32) -> vec4f {
  if (c == 0u) {
    return wrf_params.cascade0;
  }
  if (c == 1u) {
    return wrf_params.cascade1;
  }
  return wrf_params.cascade2;
}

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
  let vIdx = wrf_voxel_index(c, u32(vi.x), u32(vi.y), u32(vi.z));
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
  // Dispatch layout: 16,384 coherent rays per cascade (1 centered ray per voxel column x 2 directions):
  //   [0 .. 4095]      : Axis X (2048 cols x 2 dirs)
  //   [4096 .. 12287]  : Axis Y (4096 cols x 2 dirs)
  //   [12288 .. 16383] : Axis Z (2048 cols x 2 dirs)
  let tid = gid.x;
  if (tid >= 16384u) {
    return;
  }
  let info = wrf_cascade_info(c);
  let s = info.w;
  let boxMin = info.xyz;
  let boxSize = vec3f(f32(WRF_DIM_X), f32(WRF_DIM_Y), f32(WRF_DIM_Z)) * s;

  var ro = vec3f(0.0);
  var rd = vec3f(0.0);
  var tMax = 0.0;
  if (tid < 4096u) {
    let neg = tid & 1u;
    let col = tid >> 1u;
    let vy = col & 31u;
    let vz = col >> 5u;
    let y = boxMin.y + (f32(vy) + 0.5) * s;
    let z = boxMin.z + (f32(vz) + 0.5) * s;
    ro = vec3f(select(boxMin.x - 0.05 * s, boxMin.x + boxSize.x + 0.05 * s, neg != 0u), y, z);
    rd = vec3f(select(1.0, -1.0, neg != 0u), 0.0, 0.0);
    tMax = boxSize.x + 0.10 * s;
  } else if (tid < 12288u) {
    let local = tid - 4096u;
    let neg = local & 1u;
    let col = local >> 1u;
    let vx = col & 63u;
    let vz = col >> 6u;
    let x = boxMin.x + (f32(vx) + 0.5) * s;
    let z = boxMin.z + (f32(vz) + 0.5) * s;
    ro = vec3f(x, select(boxMin.y - 0.05 * s, boxMin.y + boxSize.y + 0.05 * s, neg != 0u), z);
    rd = vec3f(0.0, select(1.0, -1.0, neg != 0u), 0.0);
    tMax = boxSize.y + 0.10 * s;
  } else {
    let local = tid - 12288u;
    let neg = local & 1u;
    let col = local >> 1u;
    let vx = col & 63u;
    let vy = col >> 6u;
    let x = boxMin.x + (f32(vx) + 0.5) * s;
    let y = boxMin.y + (f32(vy) + 0.5) * s;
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
 * Shifts overlapping voxels of BOTH `totalRadiance` and `albedo` by (newOrigin - oldOrigin)
 * and zeroes newly-entered border slices so camera motion never teleports stale GI radiance
 * or wipes screen-refined textured albedos.
 */
export function wrfShiftCascadeWgsl(): string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}

@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage, read> src_total: array<u32>;
@group(0) @binding(2) var<storage, read_write> dst_total: array<u32>;
@group(0) @binding(3) var<storage, read> src_albedo: array<u32>;
@group(0) @binding(4) var<storage, read_write> dst_albedo: array<u32>;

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
      dst_total[dstBase + f] = src_total[srcBase + f];
      dst_albedo[dstBase + f] = src_albedo[srcBase + f];
    }
  } else {
    for (var f = 0u; f < 6u; f++) {
      dst_total[dstBase + f] = 0u;
      dst_albedo[dstBase + f] = 0u;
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
  let clamped = min(rawCount, ${WRF_MAX_ACTIVE_FACES}u);
  atomicStore(&wrf_active_args[3u], clamped);
  wrf_active[0u] = clamped;
  // Offset 0: full active-face dispatch (bootstrap / revoxelize).
  atomicStore(&wrf_active_args[0u], (clamped + 63u) >> 6u);
  atomicStore(&wrf_active_args[1u], 1u);
  atomicStore(&wrf_active_args[2u], 1u);
  // Offset 16 B (words 4..6): 100%-SIMD quarter-slice active-face dispatch for steady frames!
  let qCount = (clamped + 3u) >> 2u;
  atomicStore(&wrf_active_args[4u], (qCount + 63u) >> 6u);
  atomicStore(&wrf_active_args[5u], 1u);
  atomicStore(&wrf_active_args[6u], 1u);
  atomicStore(&wrf_active_args[7u], 0u);
}
`;
}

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

fn wrf_cascade_info(c: u32) -> vec4f {
  if (c == 0u) {
    return wrf_params.cascade0;
  }
  if (c == 1u) {
    return wrf_params.cascade1;
  }
  return wrf_params.cascade2;
}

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

@group(1) @binding(0) var<uniform> wrf_light_uniform: WrfLightGridUniform;
@group(1) @binding(1) var<storage, read> wrf_lights: array<WrfLightRecord>;
@group(1) @binding(2) var<storage, read> wrf_light_grid_data: array<u32>;
@group(1) @binding(3) var<uniform> wrf_sun_csm: VsmSamplingConstants;
@group(1) @binding(4) var wrf_sun_atlas: texture_depth_2d;
@group(1) @binding(5) var wrf_sun_compare_sampler: sampler_comparison;

${wrfDdaHelpersWgsl("wrf_occ", null)}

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
      // 4-tap rotated cross with hardware 2x2 bilinear PCF captures sub-voxel foliage/louver filtration
      // while clamping radius to <= 2.25 texels so window frames/thin walls never leak exterior sun.
      let rUv = invAtlas * clamp((0.20 * voxelSize) / max(texel, 1.0e-4), 1.0, 2.25);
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
  let activeCount = wrf_active[0u];
  // 1 thread = 1 active (vIdx, face) pair: eliminates 6x intra-warp face-count divergence!
  // Steady state (extra.w == 0): 100%-SIMD balanced stride-4 quarter-slice across all cascades.
  let idx = select((gid.x << 2u) | (wrf_params.ctrl.x & 3u), gid.x, wrf_params.extra.w != 0u);
  if (idx >= activeCount || idx + 1u >= arrayLength(&wrf_active)) {
    return;
  }
  let packedFace = wrf_active[idx + 1u];
  let vIdx = packedFace >> 3u;
  let f = packedFace & 7u;
  if (f >= 6u) {
    return;
  }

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
  let totalLights = min(wrf_light_uniform.counts.x, min(arrayLength(&wrf_lights), 32u));

  // Query page + global lights from GiLightGrid if > 16 lights; otherwise iterate all directly.
  let dim = wrf_light_uniform.counts.w;
  let slots = dim * dim * dim;
  let kLight = wrf_light_uniform.counts.z;
  let globalCount = wrf_light_uniform.counts.y;
  var useGrid = totalLights > 16u && dim > 0u;
  var pageCount = 0u;
  var pageSlot = 0u;
  if (useGrid) {
    let halfDim = i32(dim / 2u);
    let cCoord = vec3i(floor(center / 3.5));
    let deltaC = cCoord - wrf_light_uniform.origin.xyz;
    if (all(deltaC >= vec3i(-halfDim)) && all(deltaC <= vec3i(i32(dim) - 1 - halfDim))) {
      let wx = u32(((cCoord.x % i32(dim)) + i32(dim)) % i32(dim));
      let wy = u32(((cCoord.y % i32(dim)) + i32(dim)) % i32(dim));
      let wz = u32(((cCoord.z % i32(dim)) + i32(dim)) % i32(dim));
      pageSlot = (wz * dim + wy) * dim + wx;
      pageCount = min(wrf_light_grid_data[64u + pageSlot], kLight);
    } else {
      useGrid = false;
    }
  }

  let faceIdx = vIdx * 6u + f;
  let fnrm = wrf_face_normal(f);
  let fpos = center + fnrm * (0.52 * s);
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
      let count = min(pageCount + globalCount, 24u);
      for (var m = 0u; m < count; m++) {
        var lIdx = 0u;
        if (m < pageCount) {
          lIdx = wrf_light_grid_data[64u + slots + pageSlot * kLight + m];
        } else {
          lIdx = wrf_light_grid_data[m - pageCount];
        }
        if (lIdx < arrayLength(&wrf_lights)) {
          irr += wrf_eval_local_light_irr(wrf_lights[lIdx], fpos, fnrm, s, c);
        }
      }
    }
  }

  let loDirect = max(emissive + (albedo * WRF_INV_PI) * irr, vec3f(0.0));
  wrf_direct[faceIdx] = wrf_pack_rgb9e5(loDirect);
}
`;
}

/**
 * Pass W4: Multi-Bounce Radiance Propagation across compacted active voxel faces.
 * Reads L1-cached read-only `wrf_total_prev` (SRV) and writes `wrf_total_cur` (UAV),
 * tracing 8 stratified cosine-hemisphere bitmask DDA rays per active face at 100% SIMD!
 */
export function wrfPropagateBounceWgsl(physical: boolean): string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}
${giWorldEnvironmentWgsl(physical)}

@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage, read> wrf_occ: array<u32>;
@group(0) @binding(2) var<storage, read> wrf_albedo: array<u32>;
@group(0) @binding(3) var<storage, read> wrf_active: array<u32>;
@group(0) @binding(4) var<storage, read> wrf_direct: array<u32>;
@group(0) @binding(5) var<storage, read> wrf_total_prev: array<u32>;
@group(0) @binding(6) var<storage, read_write> wrf_total_cur: array<u32>;

${wrfDdaHelpersWgsl("wrf_occ", "wrf_total_prev", false)}

@compute @workgroup_size(64)
fn wrf_propagate_bounce(@builtin(global_invocation_id) gid: vec3u) {
  let activeCount = wrf_active[0u];
  // 1 thread = 1 active (vIdx, face) pair across all active faces (eliminates 9.44 MB/frame DMA copy!).
  // On steady frames (extra.w == 0), 3/4 of workgroups copy only their active face (~100 KB total)
  // and exit uniformly with zero warp divergence, while 1/4 trace 8 DDA rays at 100% SIMD!
  let idx = gid.x;
  if (idx >= activeCount || idx + 1u >= arrayLength(&wrf_active)) {
    return;
  }
  let packedFace = wrf_active[idx + 1u];
  let vIdx = packedFace >> 3u;
  let f = packedFace & 7u;
  if (f >= 6u) {
    return;
  }
  let faceIdx = vIdx * 6u + f;
  if (wrf_params.extra.w == 0u && (((gid.x >> 6u) & 3u) != (wrf_params.ctrl.x & 3u))) {
    wrf_total_cur[faceIdx] = wrf_total_prev[faceIdx];
    return;
  }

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
  let rawPrevTotal = wrf_total_prev[faceIdx];
  let prevTotal = wrf_unpack_rgb9e5(rawPrevTotal);
  let prevInd = max(prevTotal - loDirect, vec3f(0.0));
  let effAlpha = select(alpha, 1.0, rawPrevTotal == 0u);

  let h0 = wrf_hash32(vIdx * 7u + f * 31u + frameSeed);
  let h1 = wrf_hash32(h0 ^ 0x9e3779b9u);
  let r2Base = vec2f(f32(h0 & 0xffffu), f32(h1 & 0xffffu)) * (1.0 / 65536.0);

  var radSum = vec3f(0.0);
  // 8 stratified cosine-hemisphere rays (4 azimuth sectors x 2 elevation bands)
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
  wrf_total_cur[faceIdx] = wrf_pack_rgb9e5(loDirect + indFinal);
}
`;
}

import type { GlobalIlluminationProfile } from "../../render/gi/GlobalIlluminationSettings.js";
import { PACKED_CAMERA_TYPE } from "../packed_camera.js";
import {
  DEFERRED_OCT_CODEC_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL,
} from "../deferred_surface_read.js";
import { GI_SCREEN_TRACE_WGSL } from "./gi_screen_trace.js";
import { GI_SURFACE_CACHE_FEEDBACK_WGSL, GI_SURFACE_CACHE_LOOKUP_WGSL } from "./gi_surface_cache.js";
import { giWorldEnvironmentWgsl } from "./gi_world_environment.js";
import { GI_WORLD_TRACE_KIND, GI_WORLD_TRACE_WGSL } from "./gi_world_trace.js";

/** G6-P screen probe tile size in internal pixels (16x16 grid, 120x68 at 1080p, no checkerboard holes). */
export const GI_SCREEN_PROBE_TILE = 16;
/** G6-P per-probe hemisphere octahedral atlas resolution (8x8 = 64 directional cells per probe). */
export const GI_SCREEN_PROBE_OCT_SIZE = 8;
export const GI_SCREEN_PROBE_OCT_CELLS = GI_SCREEN_PROBE_OCT_SIZE * GI_SCREEN_PROBE_OCT_SIZE;
export const GI_SCREEN_PROBE_GEOMETRY_BYTES = 32; // positionDepth vec4f + normalValid vec4f
export const GI_SCREEN_PROBE_RAY_SAMPLE_BYTES = 8; // vec2u: f16(r*E_pre, g*E_pre), f16(b*E_pre, encodedHitDist)
export const GI_SCREEN_PROBE_RAY_DIR_BYTES = 4; // u32: low 6b octCell, bit6 valid, hi 16b f16(startT)
export const GI_SCREEN_PROBE_QUEUE_ITEM_BYTES = 32; // pos/origin vec3f + rayIndex u32, dir/normal vec3f + flags u32
export const GI_SCREEN_PROBE_PARAMS_BYTES = 208; // dims, cfg, flags, prevDims, two mat4x4f, exposureScale vec4f
export const GI_PIXEL_DENOISE_PARAMS_BYTES = 144; // dims, pixelGrid, flags, prevGrid, mat4x4f, exposureScale vec4f

/** Packed u32 word count for continuous per-cell octahedral sky visibility (`pack4x8unorm`, 1 B/cell = 0.50 MiB @ 1080p 8x8). */
export function giScreenProbeOctSkyWords(probeCount: number, octSize: 4 | 8): number {
  return Math.max(1, probeCount) * ((octSize * octSize) >> 2);
}

/** Zero-V5-decode Split Unified MRT RT2 + Depth receiver reader (Wave 3: replaces gi_view_receiver.ts). */
const GI_VIEW_GBUF_READER_WGSL = /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}

struct GiViewReceiver {
  positionDepth: vec4f,
  normalPlane: vec4f,
  key: vec2u,
  pixel: vec2u,
}

${PACKED_CAMERA_TYPE.wgsl_declaration}
@group(0) @binding(0) var<uniform> gi_view_camera: CommandEncoder;
@group(0) @binding(1) var gi_view_gbuf_rt2: texture_2d<u32>;
@group(0) @binding(2) var gi_view_depth: texture_depth_2d;
@group(0) @binding(3) var gi_view_instance_id: texture_2d<u32>;
@group(0) @binding(4) var<uniform> gi_view_gbuf_ctrl: vec4u; // x=gbufFrameIndex, y=hasGbufRt2, z=0, w=0

fn gi_view_finite3(v: vec3f) -> bool {
  return all(v == v) && all(abs(v) < vec3f(1e20));
}

fn gi_view_fast_key(pixel: vec2u) -> vec2u {
  let id = textureLoad(gi_view_instance_id, vec2i(pixel), 0).x;
  if (gi_view_gbuf_ctrl.y != 0u) {
    let rt2 = textureLoad(gi_view_gbuf_rt2, vec2i(pixel), 0).xy;
    if (deferred_is_valid_pixel(rt2.y, gi_view_gbuf_ctrl.x)) {
      return vec2u(id, (rt2.y >> 8u) & 0xffffu);
    }
  }
  return vec2u(id, 0xffffffffu);
}

fn gi_view_depth_normal_fallback(pixel: vec2u, extent: vec2u, centerPos: vec3f, centerDepth: f32) -> vec3f {
  let maxP = vec2i(extent) - vec2i(1);
  let ip = vec2i(pixel);
  let pL = vec2u(clamp(ip + vec2i(-1, 0), vec2i(0), maxP));
  let pR = vec2u(clamp(ip + vec2i(1, 0), vec2i(0), maxP));
  let pU = vec2u(clamp(ip + vec2i(0, -1), vec2i(0), maxP));
  let pD = vec2u(clamp(ip + vec2i(0, 1), vec2i(0), maxP));
  let dL = textureLoad(gi_view_depth, vec2i(pL), 0);
  let dR = textureLoad(gi_view_depth, vec2i(pR), 0);
  let dU = textureLoad(gi_view_depth, vec2i(pU), 0);
  let dD = textureLoad(gi_view_depth, vec2i(pD), 0);
  let useR = (dR > 0.0) && (!(dL > 0.0) || abs(dR - centerDepth) < abs(dL - centerDepth));
  let useD = (dD > 0.0) && (!(dU > 0.0) || abs(dD - centerDepth) < abs(dU - centerDepth));
  let invVp = gi_view_camera.view_projection_matrix_inverse;
  var dx = vec3f(0.0);
  if (useR && dR > 0.0) {
    dx = deferred_reconstruct_position(pR, extent, dR, invVp) - centerPos;
  } else if (dL > 0.0) {
    dx = centerPos - deferred_reconstruct_position(pL, extent, dL, invVp);
  }
  var dy = vec3f(0.0);
  if (useD && dD > 0.0) {
    dy = deferred_reconstruct_position(pD, extent, dD, invVp) - centerPos;
  } else if (dU > 0.0) {
    dy = centerPos - deferred_reconstruct_position(pU, extent, dU, invVp);
  }
  let nRaw = cross(dy, dx);
  let len2 = dot(nRaw, nRaw);
  if (len2 > 1.0e-12) {
    return nRaw * inverseSqrt(len2);
  }
  let toCam = gi_view_camera.view_matrix_inverse[3].xyz - centerPos;
  let camLen2 = dot(toCam, toCam);
  return select(vec3f(0.0, 1.0, 0.0), toCam * inverseSqrt(camLen2), camLen2 > 1.0e-12);
}

fn gi_view_read_winner(pixel: vec2u) -> GiViewReceiver {
  var invalid: GiViewReceiver;
  let extent = textureDimensions(gi_view_depth);
  if any(pixel >= extent) {
    return invalid;
  }
  let depth = textureLoad(gi_view_depth, vec2i(pixel), 0);
  if !(depth > 0.0 && depth <= 1.0) {
    return invalid;
  }
  let instId = textureLoad(gi_view_instance_id, vec2i(pixel), 0).x;
  let position = deferred_reconstruct_position(pixel, extent, depth, gi_view_camera.view_projection_matrix_inverse);
  let viewDepth = -(gi_view_camera.view_matrix * vec4f(position, 1.0)).z;
  if !gi_view_finite3(position) || !(viewDepth > 0.0 && viewDepth < 1.0e12) {
    return invalid;
  }
  var geomN = vec3f(0.0);
  var keyNorm = 0xffffffffu;
  if (gi_view_gbuf_ctrl.y != 0u) {
    let rt2 = textureLoad(gi_view_gbuf_rt2, vec2i(pixel), 0).xy;
    if (deferred_is_valid_pixel(rt2.y, gi_view_gbuf_ctrl.x)) {
      keyNorm = (rt2.y >> 8u) & 0xffffu;
      geomN = deferred_unpack_oct8(keyNorm);
    }
  }
  if (dot(geomN, geomN) < 0.5) {
    geomN = gi_view_depth_normal_fallback(pixel, extent, position, depth);
  }
  let camPos = gi_view_camera.view_matrix_inverse[3].xyz;
  let n = select(geomN, -geomN, dot(geomN, camPos - position) < 0.0);
  let plane = vec4f(n, -dot(n, position));
  return GiViewReceiver(vec4f(position, viewDepth), plane, vec2u(instId, keyNorm), pixel);
}
`;

/** Encoded hitDist thresholds in raySamples & octHistory.a (f16-exact). */
export const GI_OCT_DIST_UNKNOWN = -1.0;
export const GI_OCT_DIST_MAX_HIT = 2048.0;
export const GI_OCT_DIST_SKY_THRESHOLD = 4096.0;
export const GI_OCT_DIST_SKY_VALUE = 8192.0;

export interface GiScreenProbeGrid {
  readonly width: number;
  readonly height: number;
  readonly count: number;
}

export function giScreenProbeGrid(internalWidth: number, internalHeight: number): GiScreenProbeGrid {
  const width = Math.max(1, Math.ceil(internalWidth / GI_SCREEN_PROBE_TILE));
  const height = Math.max(1, Math.ceil(internalHeight / GI_SCREEN_PROBE_TILE));
  return { width, height, count: width * height };
}

/** Pixel-level edge-preserving resolve divisor: 4 (quarter-res) in performance, 2 (half-res) in quality. */
export function giPixelDenoiseDiv(profile: GlobalIlluminationProfile): number {
  return profile === "quality" ? 2 : 4;
}

export function giPixelDenoiseGrid(
  internalWidth: number,
  internalHeight: number,
  profile: GlobalIlluminationProfile
): GiScreenProbeGrid {
  const div = giPixelDenoiseDiv(profile);
  const width = Math.max(1, Math.ceil(internalWidth / div));
  const height = Math.max(1, Math.ceil(internalHeight / div));
  return { width, height, count: width * height };
}

/** Structured octahedral rays per probe per frame: 8 (perf, paired with G6-W WRC & 3x3 reuse) / 32 (quality). */
export function giScreenProbeRaysPerProbe(profile: GlobalIlluminationProfile): number {
  return profile === "quality" ? 32 : 8;
}

/** Profile-adaptive hemisphere octahedral resolution:
 * - performance (8 spp): 4x4 = 16 cells -> 2-frame complete hemisphere refresh (eliminates 8-14 frame crawling blotches)
 * - quality (32 spp): 8x8 = 64 cells -> 2-frame complete hemisphere refresh */
export function giScreenProbeOctSize(profile: GlobalIlluminationProfile): 4 | 8 {
  return profile === "quality" ? 8 : 4;
}

/** Number of probes packed into one 64-thread workgroup for octahedral temporal/spatial passes. */
export function giScreenProbeOctProbesPerWg(octSize: 4 | 8): 1 | 4 {
  return octSize === 4 ? 4 : 1;
}

/** Active rays traced per frame (all probes active every frame; no checkerboard holes). */
export function giScreenProbeRayBudget(
  internalWidth: number,
  internalHeight: number,
  profile: GlobalIlluminationProfile
): number {
  const grid = giScreenProbeGrid(internalWidth, internalHeight);
  return grid.count * giScreenProbeRaysPerProbe(profile);
}

/** Pure CPU mirror of `gi_probe_oct_encode` / `native_gi_oct_decode` (full-sphere normal encoding). */
export function giScreenProbeOctEncode(n: readonly [number, number, number]): readonly [number, number] {
  const sum = Math.abs(n[0]) + Math.abs(n[1]) + Math.abs(n[2]);
  if (sum <= 1e-8) return [0, 0];
  let x = n[0] / sum;
  let y = n[1] / sum;
  if (n[2] < 0) {
    const ox = (1 - Math.abs(y)) * (x >= 0 ? 1 : -1);
    const oy = (1 - Math.abs(x)) * (y >= 0 ? 1 : -1);
    x = ox;
    y = oy;
  }
  return [x, y];
}

export function giScreenProbeOctDecode(e: readonly [number, number]): readonly [number, number, number] {
  let x = e[0];
  let y = e[1];
  const z = 1 - Math.abs(x) - Math.abs(y);
  if (z < 0) {
    const ox = (1 - Math.abs(y)) * (x >= 0 ? 1 : -1);
    const oy = (1 - Math.abs(x)) * (y >= 0 ? 1 : -1);
    x = ox;
    y = oy;
  }
  const len = Math.hypot(x, y, z);
  return len > 1e-8 ? [x / len, y / len, z / len] : [0, 1, 0];
}

/** Pure CPU mirror of `gi_hemi_oct_encode` / `gi_hemi_oct_decode` ([-1, 1]^2 <-> upper hemisphere z >= 0). */
export function giScreenProbeHemiOctEncode(v: readonly [number, number, number]): readonly [number, number] {
  const vz = Math.max(v[2], 0);
  const sum = Math.max(Math.abs(v[0]) + Math.abs(v[1]) + vz, 1e-7);
  const px = v[0] / sum;
  const py = v[1] / sum;
  return [px + py, px - py];
}

export function giScreenProbeHemiOctDecode(e: readonly [number, number]): readonly [number, number, number] {
  const tx = (e[0] + e[1]) * 0.5;
  const ty = (e[0] - e[1]) * 0.5;
  const z = Math.max(1 - Math.abs(tx) - Math.abs(ty), 0);
  const len = Math.hypot(tx, ty, z);
  return len > 1e-8 ? [tx / len, ty / len, z / len] : [0, 0, 1];
}

/** Exact solid angle Jacobian dOmega for a hemisphere octahedral cell at center `e in [-1, 1]^2`. */
export function giScreenProbeHemiOctCellSolidAngle(e: readonly [number, number], octSize = GI_SCREEN_PROBE_OCT_SIZE): number {
  const tx = (e[0] + e[1]) * 0.5;
  const ty = (e[0] - e[1]) * 0.5;
  const z = Math.max(1 - Math.abs(tx) - Math.abs(ty), 0);
  const vLen = Math.hypot(tx, ty, z);
  const cellStep = 2 / octSize;
  const cellArea = cellStep * cellStep;
  return (0.5 * cellArea) / Math.max(vLen * vLen * vLen, 1e-6);
}

function sharedStructsWgsl(octSize: 4 | 8 = GI_SCREEN_PROBE_OCT_SIZE): string {
  const cellArea = (2.0 / octSize) * (2.0 / octSize);
  return /* wgsl */ `
struct GiScreenProbeParams {
  dims: vec4u,      // x=internalW, y=internalH, z=gridW, w=gridH
  cfg: vec4u,       // x=tileSize, y=spp, z=frameIndex, w=maxMip
  flags: vec4u,     // x=resetHistory, y=lightingResponse, z=hasNoiseTables, w=maxHistory
  prevDims: vec4u,  // x=prevGridW, y=prevGridH, z=lit history valid, w=probe mode/revert bitmask
  prevViewProjection: mat4x4f,
  prevLitViewProjection: mat4x4f,
  exposureScale: vec4f, // x=curPreExposure, y=prevPreExposure, z=0, w=0 (GPU-driven camera pre-exposure)
}

struct GiScreenProbeGeometry {
  positionDepth: vec4f, // xyz=worldPos, w=linearViewDepth
  normalValid: vec4f,   // xyz=geometricNormal, w=1.0 if valid else 0.0
}

struct GiScreenProbeQueueItem {
  point: vec3f,         // worldOrigin (miss) or hitWorldPos (screen hit)
  rayIndex: u32,
  vector: vec3f,        // rayDir (miss) or hitNormal (screen hit)
  flags: u32,           // missReason (1/2/3) for miss, bitcast<u32>(hitDist) for screen hit
}

// USGRF Pillar 2: camera pre-exposure scale replaces fixed 1024x multiplier (recovers 65504/E_pre outdoor headroom
// and eliminates f16 subnormal banding in dim interiors; temporal history rescales by curScale / prevScale).
fn gi_probe_scale_cur(expVec: vec4f) -> f32 {
  return clamp(select(1.0, expVec.x, expVec.x > 0.0), 1.0e-4, 1.0e4);
}

fn gi_probe_scale_prev(expVec: vec4f) -> f32 {
  let cur = gi_probe_scale_cur(expVec);
  return clamp(select(cur, expVec.y, expVec.y > 0.0), 1.0e-4, 1.0e4);
}

const GI_OCT_SIZE: u32 = ${octSize}u;
const GI_OCT_CELLS: u32 = ${octSize * octSize}u;
const GI_OCT_SKY_WORDS_PER_PROBE: u32 = ${(octSize * octSize) >> 2}u;
const GI_OCT_CELL_AREA: f32 = ${cellArea};
const GI_OCT_DIST_UNKNOWN: f32 = ${GI_OCT_DIST_UNKNOWN};
const GI_OCT_DIST_MAX_HIT: f32 = ${GI_OCT_DIST_MAX_HIT};
const GI_OCT_DIST_SKY_THRESHOLD: f32 = ${GI_OCT_DIST_SKY_THRESHOLD};
const GI_OCT_DIST_SKY_VALUE: f32 = ${GI_OCT_DIST_SKY_VALUE};

fn gi_probe_oct_encode(n: vec3f) -> vec2f {
  let denom = abs(n.x) + abs(n.y) + abs(n.z);
  if denom <= 1e-7 { return vec2f(0.0); }
  var e = n.xy / denom;
  if n.z < 0.0 {
    let s = select(vec2f(-1.0), vec2f(1.0), e >= vec2f(0.0));
    e = (1.0 - abs(e.yx)) * s;
  }
  return e;
}

fn gi_probe_oct_decode(e: vec2f) -> vec3f {
  var v = vec3f(e.xy, 1.0 - abs(e.x) - abs(e.y));
  if v.z < 0.0 {
    let s = select(vec2f(-1.0), vec2f(1.0), v.xy >= vec2f(0.0));
    v = vec3f((1.0 - abs(v.yx)) * s, v.z);
  }
  return normalize(v);
}

fn gi_probe_dir_bin64(dir: vec3f) -> u32 {
  let oct = gi_probe_oct_encode(dir) * 0.5 + vec2f(0.5);
  let bx = min(u32(clamp(oct.x, 0.0, 0.9999) * 8.0), 7u);
  let by = min(u32(clamp(oct.y, 0.0, 0.9999) * 8.0), 7u);
  return by * 8u + bx;
}

// Branchless orthonormal tangent basis (Duff et al. 2017) for hemisphere octahedral mapping.
fn gi_probe_basis(n: vec3f) -> mat3x3f {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bit = vec3f(b, s + n.y * n.y * a, -n.y);
  return mat3x3f(t, bit, n);
}

// Bijection between [-1, 1]^2 and upper hemisphere local unit vectors (z >= 0).
fn gi_hemi_oct_encode(v: vec3f) -> vec2f {
  let vz = max(v.z, 0.0);
  let p = v.xy / max(abs(v.x) + abs(v.y) + vz, 1e-7);
  return vec2f(p.x + p.y, p.x - p.y);
}

fn gi_hemi_oct_decode(e: vec2f) -> vec3f {
  let t = vec2f(e.x + e.y, e.x - e.y) * 0.5;
  let z = max(1.0 - abs(t.x) - abs(t.y), 0.0);
  return normalize(vec3f(t.x, t.y, z));
}

// Exact differential solid angle dOmega = 0.5 * dEx * dEy / |v|^3 for hemisphere octahedral cell.
fn gi_hemi_oct_cell_solid_angle(e: vec2f) -> f32 {
  let t = vec2f(e.x + e.y, e.x - e.y) * 0.5;
  let z = max(1.0 - abs(t.x) - abs(t.y), 0.0);
  let vLen = length(vec3f(t.x, t.y, z));
  return (0.5 * GI_OCT_CELL_AREA) / max(vLen * vLen * vLen, 1e-6);
}

// 2x2 sub-cell spherical quadrature returning vec4f(int_cell localDir dOmega, int_cell dOmega).
// Eliminates the -4.12% midpoint dipole bias on 4x4 performance probes (r = 0.4998 vs exact 0.5000,
// strictly conservative <= 1.0000 with zero LUT arrays or extra registers).
fn gi_hemi_oct_cell_moments(cellCenterE: vec2f) -> vec4f {
  let qOff = 0.5 / f32(GI_OCT_SIZE);
  let subArea = 0.25 * GI_OCT_CELL_AREA;
  var accMom = vec3f(0.0);
  var accOm = 0.0;
  for (var sy = 0u; sy < 2u; sy++) {
    let ey = cellCenterE.y + select(-qOff, qOff, sy == 1u);
    for (var sx = 0u; sx < 2u; sx++) {
      let ex = cellCenterE.x + select(-qOff, qOff, sx == 1u);
      let t = vec2f(ex + ey, ex - ey) * 0.5;
      let z = max(1.0 - abs(t.x) - abs(t.y), 0.0);
      let v = vec3f(t.x, t.y, z);
      let vLen = max(length(v), 1e-6);
      let dOm = (0.5 * subArea) / (vLen * vLen * vLen);
      accMom += (v / vLen) * dOm;
      accOm += dOm;
    }
  }
  return vec4f(accMom, accOm);
}

fn gi_probe_mix32(v: u32) -> u32 {
  var x = v;
  x = x ^ (x >> 16u);
  x = x * 0x7feb352du;
  x = x ^ (x >> 15u);
  x = x * 0x846ca68bu;
  x = x ^ (x >> 16u);
  return x;
}

fn gi_probe_pack_ray_sample(radLinear: vec3f, encodedDist: f32, scale: f32) -> vec2u {
  let clean = select(vec3f(0.0), max(radLinear, vec3f(0.0)), all(radLinear == radLinear) && all(abs(radLinear) <= vec3f(3.402823e38)));
  let scaled = clamp(clean * scale, vec3f(0.0), vec3f(65000.0));
  return vec2u(
    pack2x16float(scaled.rg),
    pack2x16float(vec2f(scaled.b, encodedDist))
  );
}

fn gi_probe_pack_unknown_sample() -> vec2u {
  return vec2u(0u, pack2x16float(vec2f(0.0, GI_OCT_DIST_UNKNOWN)));
}

fn gi_probe_pack_sh0(sh_r: vec4f, sh_g: vec4f) -> vec4u {
  let r = clamp(sh_r, vec4f(-65000.0), vec4f(65000.0));
  let g = clamp(sh_g, vec4f(-65000.0), vec4f(65000.0));
  return vec4u(
    pack2x16float(r.xy),
    pack2x16float(r.zw),
    pack2x16float(g.xy),
    pack2x16float(g.zw)
  );
}

fn gi_probe_pack_sh1(sh_b: vec4f, skyVis: f32, confidence: f32, reactivity: f32, historyNorm: f32) -> vec4u {
  let b = clamp(sh_b, vec4f(-65000.0), vec4f(65000.0));
  return vec4u(
    pack2x16float(b.xy),
    pack2x16float(b.zw),
    pack2x16float(vec2f(clamp(skyVis, 0.0, 1.0), clamp(confidence, 0.0, 1.0))),
    pack2x16float(vec2f(clamp(reactivity, 0.0, 1.0), clamp(historyNorm, 0.0, 1.0)))
  );
}
`;
}

const SHARED_STRUCTS_WGSL = sharedStructsWgsl(GI_SCREEN_PROBE_OCT_SIZE);

/** Pass 1: Probe Placement (scope 241).
 * Picks one valid winner pixel per 16x16 tile with R2 interior jitter + coplanar majority vote
 * near depth silhouettes or 90-degree normal creases, writing immutable geometry & metadata. */
export function giScreenProbePlaceWgsl(): string {
  return /* wgsl */ `
${GI_VIEW_GBUF_READER_WGSL}
${SHARED_STRUCTS_WGSL}

@group(1) @binding(0) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(1) @binding(1) var<storage, read_write> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(1) @binding(2) var gi_probe_meta_out: texture_storage_2d<rgba16float, write>;
@group(1) @binding(3) var<storage, read_write> gi_probe_counters: array<u32>;

fn gi_probe_dominant_axis(n: vec3f) -> u32 {
  let a = abs(n);
  if a.x >= a.y && a.x >= a.z {
    return select(1u, 0u, n.x >= 0.0);
  }
  if a.y >= a.z {
    return select(3u, 2u, n.y >= 0.0);
  }
  return select(5u, 4u, n.z >= 0.0);
}

fn gi_probe_neighbor_coplanar(px: vec2u, center: GiViewReceiver, cN: vec3f) -> bool {
  let r = gi_view_read_winner(px);
  if !(r.positionDepth.w > 0.0) {
    return false;
  }
  let cD = center.positionDepth.w;
  let relD = abs(r.positionDepth.w - cD) / max(cD, 0.1);
  let rN = normalize(r.normalPlane.xyz);
  let planeDist = abs(dot(r.positionDepth.xyz - center.positionDepth.xyz, cN));
  return relD <= 0.08 && dot(rN, cN) >= 0.90 && planeDist <= max(0.04, cD * 0.02);
}

fn gi_probe_quad_offset(k: u32, span: i32) -> vec2i {
  let sx = select(span, -span, (k & 1u) == 0u);
  let sy = select(span, -span, (k & 2u) == 0u);
  return vec2i(sx, sy);
}

fn gi_probe_sample_offset(k: u32, q1: u32, q2: u32, q3: u32) -> vec2u {
  // 0:(q2,q2), 1:(q1,q2), 2:(q3,q2), 3:(q2,q1), 4:(q2,q3), 5:(q1,q1), 6:(q3,q1), 7:(q1,q3), 8:(q3,q3)
  let x = select(
    select(q2, q3, k == 2u || k == 6u || k == 8u),
    q1,
    k == 1u || k == 5u || k == 7u
  );
  let y = select(
    select(q2, q3, k == 4u || k == 7u || k == 8u),
    q1,
    k == 3u || k == 5u || k == 6u
  );
  return vec2u(x, y);
}

// Wide-span tile interior coplanarity check: verifies all 4 quadrant centers (4,4)..(12,12)
// agree in 3D plane & normal with tile center (8,8), preventing split tiles from short-circuiting.
fn gi_probe_surface_smooth(px: vec2u, ext: vec2u, center: GiViewReceiver) -> bool {
  let c = textureLoad(gi_view_depth, vec2i(px), 0);
  if !(c > 0.0 && c <= 1.0) {
    return false;
  }
  let cN = normalize(center.normalPlane.xyz);
  let ip = vec2i(px);
  let maxP = vec2i(ext) - vec2i(1);
  let span = 4;
  for (var k = 0u; k < 4u; k++) {
    let np = vec2u(clamp(ip + gi_probe_quad_offset(k, span), vec2i(0), maxP));
    if !gi_probe_neighbor_coplanar(np, center, cN) {
      return false;
    }
  }
  return true;
}

@compute @workgroup_size(8, 8)
fn gi_screen_probe_place(@builtin(global_invocation_id) id: vec3u) {
  if id.x < 8u && id.y < 8u {
    let clid = id.y * 8u + id.x;
    if clid < 4u {
      gi_probe_counters[clid] = 0u;
    }
    gi_probe_counters[4u + clid] = 0u;
  }
  let grid = gi_probe_params.dims.zw;
  if any(id.xy >= grid) {
    return;
  }
  let ext = gi_probe_params.dims.xy;
  let tileSize = gi_probe_params.cfg.x;
  let probeIdx = id.y * grid.x + id.x;

  let tileBase = id.xy * tileSize;
  let frame = gi_probe_params.cfg.z;
  // Deterministic tile-center anchor (zero frame-dependent R2 jumping during motion so split
  // edge/corner tiles never ping-pong between bright and dark surfaces on consecutive frames).
  let halfTile = tileSize / 2u;
  let primary = min(tileBase + vec2u(halfTile), ext - vec2u(1u));
  var receiver = gi_view_read_winner(primary);

  if !(receiver.positionDepth.w > 0.0 && gi_probe_surface_smooth(primary, ext, receiver)) && tileSize >= 8u {
    let q1 = tileSize / 4u;
    let q2 = halfTile;
    let q3 = tileSize - q1;
    // Zero-scratch streaming 3x3 candidate reduction (eliminates 592 B private cands[9]+norms[9] spill;
    // executes only on non-smooth edge tiles and hits L1 cache on the 9 tile pixels).
    var validCnt = 0u;
    var bestSupport = 0u;
    var bestDepth = 1e30;
    var bestAxis = 7u;
    var bestCand = receiver;
    var bestNorm = vec3f(0.0, 1.0, 0.0);
    for (var i = 0u; i < 9u; i++) {
      let candI = min(tileBase + gi_probe_sample_offset(i, q1, q2, q3), ext - vec2u(1u));
      let ri = gi_view_read_winner(candI);
      if !(ri.positionDepth.w > 0.0) {
        continue;
      }
      validCnt += 1u;
      let di = ri.positionDepth.w;
      let pi = ri.positionDepth.xyz;
      let ni = normalize(ri.normalPlane.xyz);
      let maxPlane = max(0.05, di * 0.02);
      var support = 0u;
      for (var j = 0u; j < 9u; j++) {
        let candJ = min(tileBase + gi_probe_sample_offset(j, q1, q2, q3), ext - vec2u(1u));
        let rj = gi_view_read_winner(candJ);
        if !(rj.positionDepth.w > 0.0) {
          continue;
        }
        let relD = abs(rj.positionDepth.w - di) / max(di, 0.1);
        let nj = normalize(rj.normalPlane.xyz);
        let planeDist = abs(dot(rj.positionDepth.xyz - pi, ni));
        if relD <= 0.08 && dot(nj, ni) >= 0.88 && planeDist <= maxPlane {
          support += 1u;
        }
      }
      let ax = gi_probe_dominant_axis(ni);
      let depthGap = abs(di - bestDepth) > 0.02 * min(di, bestDepth);
      let tieWin = select(ax < bestAxis, di < bestDepth, depthGap);
      if support > bestSupport || (support == bestSupport && tieWin) {
        bestSupport = support;
        bestDepth = di;
        bestAxis = ax;
        bestCand = ri;
        bestNorm = ni;
      }
    }
    if bestSupport >= 1u {
      var centerMatchesWinner = false;
      if receiver.positionDepth.w > 0.0 {
        let cD = receiver.positionDepth.w;
        let cN = normalize(receiver.normalPlane.xyz);
        let winD = bestCand.positionDepth.w;
        let pDist = abs(dot(receiver.positionDepth.xyz - bestCand.positionDepth.xyz, bestNorm));
        centerMatchesWinner = abs(cD - winD) / max(winD, 0.1) <= 0.08 && dot(cN, bestNorm) >= 0.88 && pDist <= max(0.05, winD * 0.02);
      }
      if !centerMatchesWinner {
        receiver = bestCand;
      }
      // UE5 Lumen foliage / high-frequency canopy stabilization: when >= 5 samples in a 16x16 tile
      // share tight depth (<= 8%) yet have no >= 3 coplanar cluster (bestSupport <= 2), the tile is
      // dense micro-leaf foliage/hedge. Anchor the probe on the shallowest outer-shell leaf with
      // the outward-averaged macro canopy normal so rays trace out of the canopy instead of
      // self-intersecting interior leaves (eliminates 16x16 black/white polka-dot boiling).
      if validCnt >= 5u && bestSupport <= 2u {
        let camPos = gi_view_camera.view_matrix_inverse[3].xyz;
        var sameDepthCnt = 0u;
        var outerCand = bestCand;
        var outerDepth = bestCand.positionDepth.w;
        var avgN = vec3f(0.0);
        for (var i = 0u; i < 9u; i++) {
          let candI = min(tileBase + gi_probe_sample_offset(i, q1, q2, q3), ext - vec2u(1u));
          let ri = gi_view_read_winner(candI);
          let di = ri.positionDepth.w;
          if di > 0.0 && abs(di - bestDepth) / max(bestDepth, 0.1) <= 0.08 {
            sameDepthCnt += 1u;
            let niRaw = normalize(ri.normalPlane.xyz);
            let toCam = camPos - ri.positionDepth.xyz;
            let ni = select(-niRaw, niRaw, dot(niRaw, toCam) >= 0.0);
            avgN += ni;
            if di < outerDepth {
              outerDepth = di;
              outerCand = ri;
            }
          }
        }
        if sameDepthCnt >= 4u && dot(avgN, avgN) > 1e-4 {
          receiver = outerCand;
          receiver.normalPlane = vec4f(normalize(avgN), receiver.normalPlane.w);
        }
      }
    }
  }

  if !(receiver.positionDepth.w > 0.0) {
    let stepPx = max(1u, tileSize / 4u);
    var found = false;
    for (var sy = 0u; sy < 4u && !found; sy++) {
      for (var sx = 0u; sx < 4u && !found; sx++) {
        let cand = min(tileBase + vec2u(sx * stepPx + stepPx / 2u, sy * stepPx + stepPx / 2u), ext - vec2u(1u));
        let r = gi_view_read_winner(cand);
        if r.positionDepth.w > 0.0 {
          receiver = r;
          found = true;
        }
      }
    }
  }

  if receiver.positionDepth.w > 0.0 {
    let n = normalize(receiver.normalPlane.xyz);
    let subPx = min(max(vec2i(receiver.pixel) - vec2i(tileBase), vec2i(0)), vec2i(15));
    let encodedSub = f32(1 + subPx.y * 16 + subPx.x);
    gi_probe_geometry[probeIdx] = GiScreenProbeGeometry(receiver.positionDepth, vec4f(n, encodedSub));
    textureStore(gi_probe_meta_out, vec2i(id.xy), vec4f(gi_probe_oct_encode(n), receiver.positionDepth.w, encodedSub));
  } else {
    gi_probe_geometry[probeIdx] = GiScreenProbeGeometry(vec4f(0.0), vec4f(0.0));
    textureStore(gi_probe_meta_out, vec2i(id.xy), vec4f(0.0));
  }
}
`;
}

/** Pass 2A: Structured 8x8 Hemisphere Octahedral Sampling + Screen HiZ Trace + Bidirectional Compact (scope 232).
 * Zero SDF or Surface Cache bindings (minimal VGPR footprint). Every valid probe traces `spp`
 * rays stratified over 4x4 coarse 2x2 blocks of the 8x8 hemisphere octahedral atlas:
 *   - performance (16 spp): 1 ray per 2x2 block, rotating through all 4 fine cells over 4 frames;
 *   - quality (32 spp): 2 complementary fine cells per 2x2 block, rotating over 2 frames.
 * Emits misses to `rayQueue[0..missCount-1]` and screen hits to `rayQueue[qLen-1..qLen-hitCount]`. */
export function giScreenProbeScreenTraceWgsl(subgroups: boolean, octSize: 4 | 8 = GI_SCREEN_PROBE_OCT_SIZE): string {
  const is4x4 = octSize === 4;
  const compactEmit = subgroups
    ? /* wgsl */ `
  let qLen = arrayLength(&gi_probe_ray_queue);
  let missCount = subgroupAdd(select(0u, 1u, isMiss));
  let missOff = subgroupExclusiveAdd(select(0u, 1u, isMiss));
  var missBase = 0u;
  if subgroupElect() && missCount > 0u {
    missBase = atomicAdd(&gi_probe_counters[0], missCount);
  }
  let missSlot = subgroupBroadcastFirst(missBase) + missOff;
  if isMiss && missSlot < qLen {
    gi_probe_ray_queue[missSlot] = GiScreenProbeQueueItem(safeOrigin, rayBufIdx, rayDir, missReason);
    atomicAdd(&wg_bin_counts[gi_probe_dir_bin64(rayDir)], 1u);
  }

  let hitCount = subgroupAdd(select(0u, 1u, isScreenHit));
  let hitOff = subgroupExclusiveAdd(select(0u, 1u, isScreenHit));
  var hitBase = 0u;
  if subgroupElect() && hitCount > 0u {
    hitBase = atomicAdd(&gi_probe_counters[1], hitCount);
  }
  let hitSlot = subgroupBroadcastFirst(hitBase) + hitOff;
  if isScreenHit && hitSlot < qLen {
    gi_probe_ray_queue[qLen - 1u - hitSlot] = GiScreenProbeQueueItem(hitWorld, rayBufIdx, hitNormal, bitcast<u32>(screenHitDist));
  }
  workgroupBarrier();
  let binCnt = atomicLoad(&wg_bin_counts[lid]);
  if binCnt > 0u {
    atomicAdd(&gi_probe_counters[4u + lid], binCnt);
  }
`
    : /* wgsl */ `
  let qLen = arrayLength(&gi_probe_ray_queue);
  if isMiss {
    let missSlot = atomicAdd(&gi_probe_counters[0], 1u);
    if missSlot < qLen {
      gi_probe_ray_queue[missSlot] = GiScreenProbeQueueItem(safeOrigin, rayBufIdx, rayDir, missReason);
      atomicAdd(&wg_bin_counts[gi_probe_dir_bin64(rayDir)], 1u);
    }
  }
  if isScreenHit {
    let hitSlot = atomicAdd(&gi_probe_counters[1], 1u);
    if hitSlot < qLen {
      gi_probe_ray_queue[qLen - 1u - hitSlot] = GiScreenProbeQueueItem(hitWorld, rayBufIdx, hitNormal, bitcast<u32>(screenHitDist));
    }
  }
  workgroupBarrier();
  let binCnt = atomicLoad(&wg_bin_counts[lid]);
  if binCnt > 0u {
    atomicAdd(&gi_probe_counters[4u + lid], binCnt);
  }
`;

  return /* wgsl */ `
${subgroups ? "enable subgroups;" : ""}
${PACKED_CAMERA_TYPE.wgsl_declaration}
${GI_SCREEN_TRACE_WGSL}
${sharedStructsWgsl(octSize)}

@group(0) @binding(0) var<uniform> gi_cam: CommandEncoder;
@group(0) @binding(1) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(2) var gi_full_depth: texture_depth_2d;
@group(0) @binding(3) var gi_nearest_depth: texture_2d<f32>;
@group(0) @binding(4) var<storage, read> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(0) @binding(5) var<storage, read> gi_noise_tables: array<u32>;
@group(0) @binding(6) var gi_oct_prev: texture_2d<f32>;
@group(0) @binding(7) var gi_prev_meta: texture_2d<f32>;

@group(1) @binding(0) var<storage, read_write> gi_probe_ray_samples: array<vec2u>;
@group(1) @binding(1) var<storage, read_write> gi_probe_ray_dirs: array<u32>;
@group(1) @binding(2) var<storage, read_write> gi_probe_ray_queue: array<GiScreenProbeQueueItem>;
@group(1) @binding(3) var<storage, read_write> gi_probe_counters: array<atomic<u32>>;

var<workgroup> wg_block_lum: array<f32, 128>;
var<workgroup> wg_top_blocks: array<vec4u, 8>;
var<workgroup> wg_prev_tap: array<vec2i, 40>;
var<workgroup> wg_bin_counts: array<atomic<u32>, 64>;

fn gi_probe_blue_noise(probeCoord: vec2u, rayIdx: u32, frame: u32) -> vec2f {
  // Roberts R2 2D low-discrepancy temporal stratification over fixed spatial blue-noise seeds:
  // keeps neighboring probes spatially decorrelated (blue noise) while stratifying each 40 deg oct cell
  // maximally across consecutive frames (zero scrolling spatial correlation wave).
  let tIdx = (frame * 17u + rayIdx) & 4095u;
  let r2 = fract(vec2f(f32(tIdx) * 0.7548776662, f32(tIdx) * 0.5698402910));
  if gi_probe_params.flags.z != 0u {
    let p = probeCoord & vec2u(127u);
    let idx = (p.x + p.y * 128u) * 8u + ((rayIdx & 3u) * 2u);
    let a = (f32(gi_noise_tables[0] ^ gi_noise_tables[65536u + (idx & 65535u)]) + 0.5) * (1.0 / 256.0);
    let b = (f32(gi_noise_tables[1] ^ gi_noise_tables[65537u + (idx & 65535u)]) + 0.5) * (1.0 / 256.0);
    return fract(vec2f(a, b) + r2);
  }
  let h = gi_probe_mix32(
    (probeCoord.x * 747796405u) ^
    (probeCoord.y * 2891336453u) ^
    (rayIdx * 1664525u)
  );
  let base = vec2f(f32(h & 0xffffu) * (1.0 / 65536.0), f32(h >> 16u) * (1.0 / 65536.0));
  return fract(base + r2);
}

// 64 threads = 2 full 32-lane warps, evenly divisible by 8 (8 probes), 16 (4 probes), and 32 (2 probes).
@compute @workgroup_size(64)
fn gi_screen_probe_screen_trace(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let grid = gi_probe_params.dims.zw;
  let spp = gi_probe_params.cfg.y;
  let frame = gi_probe_params.cfg.z;
  let checkerboard = (gi_probe_params.prevDims.w & 2u) != 0u;
  let probeFrame = select(frame, frame >> 1u, checkerboard);
  let halfW = (grid.x + 1u) >> 1u;
  let activeProbes = select(grid.x * grid.y, halfW * grid.y, checkerboard);
  let totalRays = activeProbes * spp;
  let idx = id.x;

  atomicStore(&wg_bin_counts[lid], 0u);
  if lid < 40u {
    wg_prev_tap[lid] = vec2i(-1);
  }

  let safeSpp = max(spp, 1u);
  let slotInWg = lid / safeSpp;
  let localRay = lid % safeSpp;
  let inBounds = idx < totalRays;
  let slot = select(0u, idx / safeSpp, inBounds);
  var probeCoord = vec2u(slot % grid.x, slot / grid.x);
  if checkerboard {
    let py = slot / halfW;
    let px = (slot % halfW) * 2u + ((py ^ frame) & 1u);
    probeCoord = vec2u(px, py);
  }
  let inGrid = inBounds && probeCoord.x < grid.x && probeCoord.y < grid.y;
  let probeIdx = select(0u, probeCoord.y * grid.x + probeCoord.x, inGrid);
  let rayBufIdx = probeIdx * safeSpp + localRay;
  var geom = GiScreenProbeGeometry(vec4f(0.0), vec4f(0.0));
  if inGrid {
    geom = gi_probe_geometry[probeIdx];
  }
  let probeValid = inGrid && geom.normalValid.w > 0.5;

  // Step 1A: Hoist 5-tap gi_prev_meta coplanar validity into WG LDS (80 -> 5 loads per probe!).
  let prevGrid = gi_probe_params.prevDims.xy;
  if slotInWg < 8u && localRay < 5u {
    if probeValid && gi_probe_params.flags.x == 0u && prevGrid.x >= 1u && prevGrid.y >= 1u {
      let prevClip = gi_probe_params.prevViewProjection * vec4f(geom.positionDepth.xyz, 1.0);
      if prevClip.w > 0.0 {
        let prevNdc = prevClip.xyz / prevClip.w;
        let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
        if all(prevUv >= vec2f(0.0)) && all(prevUv <= vec2f(1.0)) {
          let pCenter = clamp(vec2i(prevUv * vec2f(prevGrid)), vec2i(0), vec2i(prevGrid) - vec2i(1));
          let off5 = vec2i(
            select(0, select(-1, 1, localRay == 2u), localRay == 1u || localRay == 2u),
            select(0, select(-1, 1, localRay == 4u), localRay == 3u || localRay == 4u)
          );
          let rawCoord = pCenter + off5;
          if all(rawCoord >= vec2i(0)) && all(rawCoord < vec2i(prevGrid)) {
            let pm = textureLoad(gi_prev_meta, rawCoord, 0);
            if pm.a > 0.0 && pm.b > 0.0 {
              let relD = abs(pm.b - prevClip.w) / max(prevClip.w, 0.1);
              let pn = gi_probe_oct_decode(pm.xy);
              if relD <= 0.20 && dot(pn, geom.normalValid.xyz) >= 0.85 && ((pn.z >= 0.0) == (geom.normalValid.z >= 0.0)) {
                wg_prev_tap[slotInWg * 5u + localRay] = rawCoord;
              }
            }
          }
        }
      }
    }
  }
  workgroupBarrier();

  // Step 1B: Zero-firefly octahedral priority refresh using cached coplanar taps.
  if slotInWg < 8u && localRay < 16u {
    let tapBase = slotInWg * 5u;
    for (var bIdx = localRay; bIdx < 16u; bIdx += safeSpp) {
      var bLum = 0.0;
      if probeValid {
        let bx = i32(bIdx & 3u) * ${is4x4 ? "1" : "2"};
        let by = i32(bIdx >> 2u) * ${is4x4 ? "1" : "2"};
        var lSum = 0.0;
        var lCnt = 0.0;
        for (var tap = 0u; tap < 5u; tap++) {
          let rawCoord = wg_prev_tap[tapBase + tap];
          if rawCoord.x < 0 {
            continue;
          }
          let baseTex = rawCoord * i32(GI_OCT_SIZE) + vec2i(bx, by);
          let v00 = textureLoad(gi_oct_prev, baseTex, 0);
          if v00.a >= 0.0 {
            lSum += dot(max(v00.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) + select(0.0, 0.5, v00.a >= GI_OCT_DIST_SKY_THRESHOLD);
            lCnt += 1.0;
          }${is4x4 ? "" : `
          let v10 = textureLoad(gi_oct_prev, baseTex + vec2i(1, 0), 0);
          if v10.a >= 0.0 {
            lSum += dot(max(v10.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) + select(0.0, 0.5, v10.a >= GI_OCT_DIST_SKY_THRESHOLD);
            lCnt += 1.0;
          }
          let v01 = textureLoad(gi_oct_prev, baseTex + vec2i(0, 1), 0);
          if v01.a >= 0.0 {
            lSum += dot(max(v01.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) + select(0.0, 0.5, v01.a >= GI_OCT_DIST_SKY_THRESHOLD);
            lCnt += 1.0;
          }
          let v11 = textureLoad(gi_oct_prev, baseTex + vec2i(1, 1), 0);
          if v11.a >= 0.0 {
            lSum += dot(max(v11.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) + select(0.0, 0.5, v11.a >= GI_OCT_DIST_SKY_THRESHOLD);
            lCnt += 1.0;
          }`}
        }
        if lCnt > 0.0 {
          bLum = lSum / lCnt;
        }
      }
      let bCenterE = ((vec2f(f32(bIdx & 3u), f32(bIdx >> 2u)) + vec2f(0.5)) / 4.0) * 2.0 - vec2f(1.0);
      let bCosTheta = max(gi_hemi_oct_decode(bCenterE).z, 0.12);
      wg_block_lum[slotInWg * 16u + bIdx] = bLum * bCosTheta;
    }
  }
  workgroupBarrier();

  // Step 2: Rank top-4 cosine-weighted 2x2 coarse blocks per probe for structured importance
  // ray allocation (zero 1/pdf firefly blowup; exact solid-angle integration in Pass 3B).
  if localRay == 0u && slotInWg < 8u {
    let base = slotInWg * 16u;
    var top0 = 0u;
    var top1 = 1u;
    var top2 = 2u;
    var top3 = 3u;
    var best0 = -1.0;
    var best1 = -1.0;
    var best2 = -1.0;
    var best3 = -1.0;
    var sumW = 0.0;
    for (var b = 0u; b < 16u; b++) {
      let w = wg_block_lum[base + b];
      sumW += w;
      if w > best0 {
        best3 = best2; top3 = top2;
        best2 = best1; top2 = top1;
        best1 = best0; top1 = top0;
        best0 = w; top0 = b;
      } else if w > best1 {
        best3 = best2; top3 = top2;
        best2 = best1; top2 = top1;
        best1 = w; top1 = b;
      } else if w > best2 {
        best3 = best2; top3 = top2;
        best2 = w; top2 = b;
      } else if w > best3 {
        best3 = w; top3 = b;
      }
    }
    let avgW = sumW * (1.0 / 16.0);
    let usePrio = select(0u, 1u, best0 > 1e-3 && best0 > avgW * 1.25 && top0 != top1);
    let packedTop4 = top0 | (top1 << 4u) | (top2 << 8u) | (top3 << 12u);
    wg_top_blocks[slotInWg] = vec4u(top0, top1, usePrio, packedTop4);
  }
  workgroupBarrier();

  var isMiss = false;
  var isScreenHit = false;
  var missReason = 0u;
  var safeOrigin = vec3f(0.0);
  var rayDir = vec3f(0.0, 1.0, 0.0);
  var hitWorld = vec3f(0.0);
  var hitNormal = vec3f(0.0, 1.0, 0.0);
  var screenHitDist = 0.0;

  if inGrid {
    gi_probe_ray_samples[rayBufIdx] = gi_probe_pack_unknown_sample();

    if probeValid {
      let n = geom.normalValid.xyz;
      let prio = select(vec4u(0u, 1u, 0u, 0u), wg_top_blocks[slotInWg], slotInWg < 8u);
      var blockIdx = localRay & 15u;
      var subIdx = 0u;
      var prioBits = 0u;
      if prio.z != 0u {
        let top0 = prio.w & 15u;
        let top1 = (prio.w >> 4u) & 15u;
        let top2 = (prio.w >> 8u) & 15u;
        let top3 = (prio.w >> 12u) & 15u;
        if spp >= 16u {
          if localRay < 16u {
            let tier = localRay >> 2u;
            blockIdx = select(select(top0, top1, tier == 1u), select(top2, top3, tier == 3u), tier >= 2u);
            subIdx = localRay & 3u;
            prioBits = 128u;
          } else {
            var s0 = min(top0, top1);
            var s1 = max(top0, top1);
            var s2 = min(top2, top3);
            var s3 = max(top2, top3);
            let a0 = min(s0, s2);
            let a3 = max(s1, s3);
            let m0 = max(s0, s2);
            let m1 = min(s1, s3);
            let a1 = min(m0, m1);
            let a2 = max(m0, m1);
            let remRays = max(spp - 16u, 1u);
            let remIdx = localRay - 16u;
            let probePhase = gi_probe_mix32((probeCoord.x * 73856093u) ^ (probeCoord.y * 19349663u)) % 12u;
            let linearSlot = probeFrame * remRays + probePhase + remIdx;
            var rawB = linearSlot % 12u;
            if rawB >= a0 { rawB += 1u; }
            if rawB >= a1 { rawB += 1u; }
            if rawB >= a2 { rawB += 1u; }
            if rawB >= a3 { rawB += 1u; }
            blockIdx = rawB;
            let cycle = linearSlot / 12u;
            let bHash = gi_probe_mix32((probeCoord.x * 19349663u) ^ (probeCoord.y * 83492791u) ^ (blockIdx * 2654435761u));
            subIdx = (cycle + (bHash & 3u)) & 3u;
            prioBits = 256u;
          }
        } else {
          if localRay < 4u {
            ${is4x4 ? `
            blockIdx = select(select(top0, top1, localRay == 1u), select(top2, top3, localRay == 3u), localRay >= 2u);
            subIdx = 0u;
            ` : `
            let isSecond = localRay >= 2u;
            let subRay = localRay & 1u;
            blockIdx = select(top0, top1, isSecond);
            let diagParity = (probeFrame + probeCoord.x + probeCoord.y + select(0u, 1u, isSecond)) & 1u;
            subIdx = select(select(1u, 2u, subRay == 1u), select(0u, 3u, subRay == 1u), diagParity == 0u);
            `}
            prioBits = 128u;
          } else {
            ${is4x4 ? `
            var s0 = min(top0, top1);
            var s1 = max(top0, top1);
            var s2 = min(top2, top3);
            var s3 = max(top2, top3);
            let a0 = min(s0, s2);
            let a3 = max(s1, s3);
            let m0 = max(s0, s2);
            let m1 = min(s1, s3);
            let a1 = min(m0, m1);
            let a2 = max(m0, m1);
            let remRays = max(spp - 4u, 1u);
            let remIdx = localRay - 4u;
            let probePhase = gi_probe_mix32((probeCoord.x * 73856093u) ^ (probeCoord.y * 19349663u)) % 12u;
            let linearSlot = probeFrame * remRays + probePhase + remIdx;
            var rawB = linearSlot % 12u;
            if rawB >= a0 { rawB += 1u; }
            if rawB >= a1 { rawB += 1u; }
            if rawB >= a2 { rawB += 1u; }
            if rawB >= a3 { rawB += 1u; }
            blockIdx = rawB;
            subIdx = 0u;
            ` : `
            let lo = min(top0, top1);
            let hi = max(top0, top1);
            let remRays = max(spp - 4u, 1u);
            let remIdx = localRay - 4u;
            let probePhase = gi_probe_mix32((probeCoord.x * 73856093u) ^ (probeCoord.y * 19349663u)) % 14u;
            let linearSlot = probeFrame * remRays + probePhase + remIdx;
            var rawB = linearSlot % 14u;
            if rawB >= lo { rawB += 1u; }
            if rawB >= hi { rawB += 1u; }
            blockIdx = rawB;
            let cycle = linearSlot / 14u;
            let bHash = gi_probe_mix32((probeCoord.x * 19349663u) ^ (probeCoord.y * 83492791u) ^ (blockIdx * 2654435761u));
            subIdx = (cycle + (bHash & 3u)) & 3u;
            `}
            prioBits = 256u;
          }
        }
      } else if spp >= 16u {
        // Deterministic 2x2 sub-quadrant complementarity across adjacent probes so every 2x2 block
        // covers 100% of 8x8 fine octahedral directions on Frame 1 of rapid camera whips.
        let spatialQuad = (probeCoord.x & 1u) | ((probeCoord.y & 1u) << 1u);
        let subStride = select(0u, 2u, localRay >= 16u);
        subIdx = (probeFrame + spatialQuad + subStride) & 3u;
      } else {
        // Deterministic 2D checkerboard 4x4 stratification (branchless 2-op bitwise formula,
        // 0 B scratch): every orthogonal probe pair covers all 16/16 hemisphere directions on Frame 1.
        let probePhase = gi_probe_mix32((probeCoord.x * 73856093u) ^ (probeCoord.y * 19349663u));
        let halfParity = ((probeCoord.x ^ probeCoord.y) & 1u) * 8u;
        let intraShift = (probePhase >> 1u) & 7u;
        let linearSlot = probeFrame * spp + halfParity + localRay;
        let halfIdx = (linearSlot >> 3u) & 1u;
        let slotInHalf = ((linearSlot & 7u) + intraShift) & 7u;
        let sRow = slotInHalf >> 1u;
        let sCol = ((slotInHalf & 1u) << 1u) | ((sRow ^ halfIdx) & 1u);
        blockIdx = (sRow << 2u) | sCol;
        let cycle = linearSlot >> 4u;
        let bHash = gi_probe_mix32((probeCoord.x * 19349663u) ^ (probeCoord.y * 83492791u) ^ (blockIdx * 2654435761u));
        subIdx = (cycle + (bHash & 3u)) & 3u;
      }
      let bx = blockIdx & 3u;
      let by = blockIdx >> 2u;
      let ox = ${is4x4 ? "bx" : "bx * 2u + (subIdx & 1u)"};
      let oy = ${is4x4 ? "by" : "by * 2u + (subIdx >> 1u)"};
      let cellIdx = oy * GI_OCT_SIZE + ox;

      let jitter = gi_probe_blue_noise(probeCoord, cellIdx, probeFrame);
      let subPos = clamp(jitter, vec2f(0.08), vec2f(0.92));
      let octE = ((vec2f(f32(ox), f32(oy)) + subPos) / f32(GI_OCT_SIZE)) * 2.0 - vec2f(1.0);
      var localDir = gi_hemi_oct_decode(octE);
      if localDir.z < 0.03 {
        localDir = normalize(vec3f(localDir.xy, 0.03));
      }
      let basis = gi_probe_basis(n);
      rayDir = normalize(basis * localDir);

      // G7 Layer 2 two-stage safe ray origin:
      // 1) Screen HiZ trace uses tight depth-adaptive bias (0.010..0.030 m; gi_screen_trace already requires
      //    deltaPx >= 2 px against self-hit) so low 8 cm curbs/metallic ramp rims stay visible to floor probes.
      // 2) On immediate near-field screen miss (lastClearScreenT == 0), SDF handoff uses 0.072 m
      //    normal bias + 0.015 m ray advance (strictly > 0.06 m fine SDF hit threshold to prevent
      //    t=0 self-intersection while 28% tighter than 0.10 m against thin-corner punching).
      let screenBias = clamp(0.010 + 0.002 * geom.positionDepth.w, 0.010, 0.030);
      let screenOrigin = geom.positionDepth.xyz + n * screenBias;
      let hit = gi_screen_trace(
        screenOrigin,
        rayDir,
        48.0,
        gi_probe_params.dims.xy,
        i32(gi_probe_params.cfg.w),
        gi_cam.view_matrix,
        gi_cam.view_projection_matrix,
        gi_cam.view_projection_matrix_inverse,
        gi_cam.projection_matrix_inverse,
        gi_full_depth,
        gi_nearest_depth
      );
      var startT = 0.0;
      if hit.hit {
        let uv = (vec2f(hit.hitPixel) + vec2f(0.5)) / vec2f(gi_probe_params.dims.xy);
        hitWorld = gi_screen_unproject(uv, hit.hitZ, gi_cam.view_projection_matrix_inverse);
        hitNormal = gi_screen_surface_normal(
          hit.hitPixel,
          hit.hitZ,
          hitWorld,
          vec2i(gi_probe_params.dims.xy),
          gi_cam.view_projection_matrix_inverse,
          gi_cam.view_matrix_inverse[3].xyz,
          gi_full_depth
        );
        screenHitDist = min(length(hitWorld - geom.positionDepth.xyz), GI_OCT_DIST_MAX_HIT);
        isScreenHit = true;
      } else {
        let screenAdvanced = length(hit.safeWorldOrigin - screenOrigin) > 0.06;
        let handoffNormalDist = dot(hit.safeWorldOrigin - geom.positionDepth.xyz, n);
        // Inside fine SDF (+-8.05 m, 0.10 m voxel, hitEps=0.06 m): tight 0.095 m bias avoids thin-corner punch.
        // Outside fine SDF (> 7.5 m, coarse 0.50 m voxel, hitEps=0.17 m): 0.21 m bias prevents step-0 self-hit without closing arches.
        let outsideFine = geom.positionDepth.w > 7.5;
        let clearBias = select(0.085, 0.20, outsideFine);
        let minBias = select(0.095, 0.21, outsideFine);
        let clearSafeOrigin = hit.safeWorldOrigin + n * max(0.0, clearBias - handoffNormalDist);
        safeOrigin = select(geom.positionDepth.xyz + n * minBias + rayDir * 0.025, clearSafeOrigin, screenAdvanced);
        missReason = hit.missReason;
        startT = min(length(safeOrigin - geom.positionDepth.xyz), GI_OCT_DIST_MAX_HIT);
        isMiss = true;
      }
      let packedStartT = pack2x16float(vec2f(0.0, startT)) & 0xffff0000u;
      gi_probe_ray_dirs[rayBufIdx] = cellIdx | 64u | prioBits | packedStartT;
    } else {
      gi_probe_ray_dirs[rayBufIdx] = 0u;
    }
  }
${compactEmit}
}
`;
}

/** Pass 2-Prep: 1-workgroup 64-bin direction prefix sum + indirect dispatch builder. */
export function giScreenProbePrepareWgsl(): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> gi_probe_counters: array<u32>;
@group(0) @binding(1) var<storage, read_write> gi_probe_indirect: array<u32>;

var<workgroup> wg_scan: array<u32, 64>;

@compute @workgroup_size(64)
fn gi_screen_probe_prepare(@builtin(local_invocation_index) lid: u32) {
  let count = gi_probe_counters[4u + lid];
  wg_scan[lid] = count;
  workgroupBarrier();
  for (var stride = 1u; stride < 64u; stride <<= 1u) {
    let add = select(0u, wg_scan[lid - stride], lid >= stride);
    workgroupBarrier();
    wg_scan[lid] += add;
    workgroupBarrier();
  }
  gi_probe_counters[68u + lid] = wg_scan[lid] - count;

  if lid == 0u {
    let missCount = gi_probe_counters[0];
    let hitCount = gi_probe_counters[1];
    // Indirect args 0 (offset 0): miss sort & world trace (workgroup_size 64)
    gi_probe_indirect[0] = (missCount + 63u) / 64u;
    gi_probe_indirect[1] = 1u;
    gi_probe_indirect[2] = 1u;
    gi_probe_indirect[3] = missCount;
    // Indirect args 1 (offset 16 B): screen hit resolve (workgroup_size 64)
    gi_probe_indirect[4] = (hitCount + 63u) / 64u;
    gi_probe_indirect[5] = 1u;
    gi_probe_indirect[6] = 1u;
    gi_probe_indirect[7] = hitCount;
  }
}
`;
}

/** Pass 2-Sort (V2-W3): 64-bin octahedral world-ray direction scatter for L1-coherent SDF marching. */
export function giScreenProbeSortMissesWgsl(): string {
  return /* wgsl */ `
${SHARED_STRUCTS_WGSL}

@group(0) @binding(0) var<storage, read> gi_probe_ray_queue: array<GiScreenProbeQueueItem>;
@group(0) @binding(1) var<storage, read_write> gi_probe_counters: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> gi_probe_sorted_miss_queue: array<GiScreenProbeQueueItem>;

var<workgroup> wg_bin_cnt: array<atomic<u32>, 64>;
var<workgroup> wg_bin_base: array<u32, 64>;

@compute @workgroup_size(64)
fn gi_screen_probe_sort_misses(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  atomicStore(&wg_bin_cnt[lid], 0u);
  workgroupBarrier();

  let missCount = atomicLoad(&gi_probe_counters[0]);
  let qLen = arrayLength(&gi_probe_ray_queue);
  let valid = id.x < missCount && id.x < qLen;
  var item = GiScreenProbeQueueItem(vec3f(0.0), 0u, vec3f(0.0, 1.0, 0.0), 0u);
  var bin = 0u;
  var localOff = 0u;
  if valid {
    item = gi_probe_ray_queue[id.x];
    bin = gi_probe_dir_bin64(item.vector);
    localOff = atomicAdd(&wg_bin_cnt[bin], 1u);
  }
  workgroupBarrier();

  let c = atomicLoad(&wg_bin_cnt[lid]);
  if c > 0u {
    wg_bin_base[lid] = atomicAdd(&gi_probe_counters[68u + lid], c);
  }
  workgroupBarrier();

  if valid {
    let dst = wg_bin_base[bin] + localOff;
    if dst < qLen {
      gi_probe_sorted_miss_queue[dst] = item;
    }
  }
}
`;
}

/** Pass 2B1: Indirect World SDF Trace (64-bin direction-sorted + 4.0 m fine-to-coarse cone) + Surface Cache Lookup (scope 242).
 * USGRF Pillar 2: ESCAPE rays pack (0, GI_OCT_DIST_SKY_VALUE) so sky/cloud/lightning radiance never enters
 * temporally accumulated local bounce (`octHistory.rgb`) and is evaluated at 0-frame latency in Pass 3B. */
export function giScreenProbeWorldTraceWgsl(_physical = true): string {
  return /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${SHARED_STRUCTS_WGSL}

@group(2) @binding(0) var<storage, read> gi_probe_ray_queue: array<GiScreenProbeQueueItem>;
@group(2) @binding(1) var<storage, read> gi_probe_counters: array<u32>;
@group(2) @binding(2) var<storage, read_write> gi_probe_ray_samples: array<vec2u>;
@group(2) @binding(3) var<uniform> gi_probe_params: GiScreenProbeParams;

@compute @workgroup_size(64)
fn gi_screen_probe_world_trace(@builtin(global_invocation_id) id: vec3u) {
  let count = gi_probe_counters[0];
  if id.x >= count || id.x >= arrayLength(&gi_probe_ray_queue) {
    return;
  }
  let item = gi_probe_ray_queue[id.x];
  let curScale = gi_probe_scale_cur(gi_probe_params.exposureScale);
  // Exceed the full L2 clipmap diagonal (472.5 m) so unobstructed sky rays starting anywhere
  // inside L1/L2 reach OUT_OF_WINDOW and return ESCAPE instead of stopping early as CLEAR_TO_END.
  let hit = gi_world_trace_cone(item.point, item.vector, 512.0, GI_WORLD_TRACE_FINE_RADIUS);
  if hit.kind == ${GI_WORLD_TRACE_KIND.hit}u {
    // R4a + Card F5: create the SurfaceCache cell on projected static surfaces only.
    // Dynamic rigid OBB/mip0 hits (bit 3 = 8u) are rejected as VOID by static birth_apply, so skip
    // cell creation and always commit a valid finite occluder sample (never UNKNOWN) so closed
    // dynamic shutters drive V_oct_sky -> 0 on frame 0 instead of leaking sky.
    let hitN = gi_world_hit_facing_normal(hit, item.vector);
    let isDynamicHit = (u32(hit.reserved3) & 8u) != 0u;
    if isDynamicHit {
      let rad = gi_world_radiance_bilinear_lookup(hit.position, hitN);
      var sampleLo = vec3f(0.0);
      if rad.ready {
        sampleLo = rad.Lo;
      } else {
        // Dynamic rigid bodies lack static SurfaceCache cells: approximate their diffuse bounce from
        // local ambient irradiance so moving boxes do not stamp pitch-black occluder smears on nearby floors
        // (closed overhead shutters still see dim interior bounce and drive V_oct_sky -> 0 cleanly).
        let amb = gi_world_irradiance(hit.position, hitN);
        if amb.ready {
          sampleLo = max(amb.diffuse, vec3f(0.0)) * 0.35;
        }
      }
      gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(
        sampleLo,
        min(max(hit.t, 0.0), GI_OCT_DIST_MAX_HIT),
        curScale
      );
    } else {
      let cacheP = gi_world_hit_cache_point(hit, item.vector);
      let probeSunSpec = (gi_probe_params.prevDims.w & 512u) == 0u;
      let viewDir = -item.vector;
      var rad: GiWorldRadianceResult;
      if probeSunSpec {
        rad = gi_world_radiance_probe_ex(cacheP.xyz, hitN, viewDir, 0.32, u32(cacheP.w + 0.5));
        if !rad.ready {
          rad = gi_world_radiance_probe_ex(hit.position, hitN, viewDir, 0.32, 0u);
        }
        if !rad.ready && (gi_probe_params.prevDims.w & 128u) == 0u {
          rad = gi_world_radiance_probe_bilinear_lookup(cacheP.xyz, hitN, viewDir, 0.32);
        }
      } else {
        rad = gi_world_radiance_ex(cacheP.xyz, hitN, u32(cacheP.w + 0.5));
        if !rad.ready {
          rad = gi_world_radiance_lookup(hit.position, hitN);
        }
        // M1 2026-12-11 (H27): a hit whose own cell is not ready (new / pending / void) used to drop the ray, and Pass 3B
        // renormalised the probe over the remaining directions, i.e. filled it with the other directions' mean, biased
        // bright in concave corners whose near (dark) hits are the unready ones. Read the coplanar 2x2 ready neighbours
        // of the hit surface instead. prevDims.w bit 128 (revert.gi-hit-neighbor) = old drop.
        if !rad.ready && (gi_probe_params.prevDims.w & 128u) == 0u {
          rad = gi_world_radiance_bilinear_lookup(cacheP.xyz, hitN);
        }
      }
      if rad.ready {
        gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(
          rad.Lo,
          min(max(hit.t, 0.0), GI_OCT_DIST_MAX_HIT),
          curScale
        );
      } else {
        gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_unknown_sample();
      }
    }
  } else if hit.kind == ${GI_WORLD_TRACE_KIND.escape}u {
    // USGRF Pillar 2: record pure sky-escape visibility marker; zero sky radiance enters local bounce.
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(vec3f(0.0), GI_OCT_DIST_SKY_VALUE, curScale);
  } else {
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_unknown_sample();
  }
}
`;
}

/** Pass 2B2: Reproject screen hits into shared prev_lit_hdr_half + prev_depth_half with inline
 * Lumen C1 soft-knee firefly compression and far-field (dist > 32 m) SurfaceCache LOD 3/4 injection. */
export function giScreenProbeScreenResolveWgsl(): string {
  return /* wgsl */ `
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${SHARED_STRUCTS_WGSL}

@group(0) @binding(0) var<storage, read> gi_probe_ray_queue: array<GiScreenProbeQueueItem>;
@group(0) @binding(1) var<storage, read> gi_probe_counters: array<u32>;
@group(0) @binding(2) var<storage, read_write> gi_probe_ray_samples: array<vec2u>;
@group(0) @binding(3) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(4) var gi_prev_lit_hdr: texture_2d<f32>;
@group(0) @binding(5) var gi_prev_lit_depth: texture_2d<f32>;
@group(0) @binding(6) var<storage, read> gi_probe_geometry: array<GiScreenProbeGeometry>;

fn gi_lumen_soft_knee(rgb_in: vec3f) -> vec3f {
  var rgb = max(rgb_in, vec3f(0.0));
  let lum = dot(rgb, vec3f(0.2126, 0.7152, 0.0722));
  let peak = max(rgb.r, max(rgb.g, rgb.b));
  let energy = max(lum, peak * 0.65);
  let knee = 8.0;
  let cap = 24.0;
  if energy > knee {
    let excess = energy - knee;
    let cEnergy = knee + (cap - knee) * (excess / (excess + (cap - knee)));
    rgb *= cEnergy / max(energy, 1e-6);
  }
  return rgb;
}

@compute @workgroup_size(64)
fn gi_screen_probe_screen_resolve(@builtin(global_invocation_id) id: vec3u) {
  let count = gi_probe_counters[1];
  let qLen = arrayLength(&gi_probe_ray_queue);
  if id.x >= count || id.x >= qLen {
    return;
  }
  let item = gi_probe_ray_queue[qLen - 1u - id.x];
  let dist = clamp(bitcast<f32>(item.flags), 0.0, GI_OCT_DIST_MAX_HIT);
  let curScale = gi_probe_scale_cur(gi_probe_params.exposureScale);
  let useH31Bias = (gi_probe_params.prevDims.w & 256u) != 0u;
  let probeSunSpec = (gi_probe_params.prevDims.w & 512u) == 0u;
  let safeSpp = max(gi_probe_params.cfg.y, 1u);
  let probeIdx = item.rayIndex / safeSpp;
  var viewDir = item.vector;
  if probeIdx < arrayLength(&gi_probe_geometry) {
    let toProbe = gi_probe_geometry[probeIdx].positionDepth.xyz - item.point;
    let toProbeLen2 = dot(toProbe, toProbe);
    if toProbeLen2 > 1.0e-8 {
      viewDir = toProbe * inverseSqrt(toProbeLen2);
    }
  }

  let frontFacingHit = dot(item.vector, viewDir) > 0.02;
  let hitQueryN = select(-item.vector, item.vector, frontFacingHit);

  var fallbackPrevLit = vec3f(0.0);
  var hasFallbackPrevLit = false;
  let hasPrevLit = frontFacingHit && gi_probe_params.prevDims.z != 0u && gi_probe_params.flags.x == 0u && gi_probe_params.flags.y != 1u;
  if hasPrevLit {
    let prevClip = gi_probe_params.prevLitViewProjection * vec4f(item.point, 1.0);
    if prevClip.w > 0.05 {
      let prevNdc = prevClip.xyz / prevClip.w;
      let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
      if all(prevUv >= vec2f(0.0)) && all(prevUv < vec2f(1.0)) && prevNdc.z > 0.0 && prevNdc.z <= 1.0 {
        let litDims = textureDimensions(gi_prev_lit_hdr, 0);
        let litPos = prevUv * vec2f(litDims);
        let baseCell = vec2i(floor(litPos - vec2f(0.5)));
        let maxCell = vec2i(litDims) - vec2i(1);
        // relErr is already dimensionless relative linear-depth error |dz|/max(z); compare directly
        // against a distance-scaled relative tolerance with 2x2 half-res texel disambiguation.
        let relTol = clamp(0.025 + 0.001 * prevClip.w, 0.025, 0.08);
        var bestErr = 1e9;
        var bestCell = clamp(vec2i(litPos), vec2i(0), maxCell);
        for (var dy = 0; dy <= 1; dy++) {
          for (var dx = 0; dx <= 1; dx++) {
            let c = clamp(baseCell + vec2i(dx, dy), vec2i(0), maxCell);
            let pz = textureLoad(gi_prev_lit_depth, c, 0).x;
            if pz > 0.0 {
              let err = abs(pz - prevNdc.z) / max(pz, prevNdc.z);
              if err < bestErr {
                bestErr = err;
                bestCell = c;
              }
            }
          }
        }
        if bestErr <= relTol {
          let sample = textureLoad(gi_prev_lit_hdr, bestCell, 0);
          if sample.a > 0.5 {
            // prev-lit is the shaded colour toward the CAMERA; a diffuse bounce needs the radiance toward this
            // probe. Keep only the view-independent part (alpha = 1 + fraction, PrevLitHistory capture): the
            // camera's sun glint / reflections otherwise enter the bounce (M1 H17: 12-38 % of screen luminance).
            let viewIndependent = select(1.0, saturate(sample.a - 1.0), (gi_probe_params.prevDims.w & 4u) != 0u);
            let rawRad = max(sample.rgb * viewIndependent, vec3f(0.0));
            // Card E H31: unbiased expectation by default (no 8/24 soft-knee darkening on sunlit bounce);
            // prevDims.w bit 256 (revert.gi-h31-bias) restores legacy gi_lumen_soft_knee for A/B.
            let cleanRad = select(vec3f(0.0), clamp(rawRad, vec3f(0.0), vec3f(65000.0)), all(rawRad == rawRad) && all(abs(rawRad) <= vec3f(3.402823e38)));
            let radiance = select(cleanRad, gi_lumen_soft_knee(rawRad), useH31Bias);
            // Card H/M5 V3 energy conservation: for predominantly diffuse hits (viewIndependent >= 0.85),
            // use PrevLitHistory directly; for specular-bearing metals or grazing/glossy dielectrics
            // (viewIndependent < 0.85), route to SHaRC Surface Cache (view-independent hemispherical
            // bounce albedo = 1.000, zero camera sun-glint leak), keeping PrevLit as dynamic fallback.
            if viewIndependent >= 0.85 {
              var outRad = radiance;
              if probeSunSpec {
                outRad += gi_world_sun_spec_readonly(item.point, item.vector, viewDir, 0.32);
              }
              if dist > 32.0 {
                gi_surface_cache_inject_far_hit(item.point, item.vector, radiance);
              }
              gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(outRad, dist, curScale);
              return;
            }
            if viewIndependent >= 0.02 {
              fallbackPrevLit = radiance;
              hasFallbackPrevLit = true;
            }
          }
        }
      }
    }
  }

  // Fallback path: off-screen in previous frame, disoccluded, back-facing thin wall, specular-bearing, or cold-start -> Surface Cache.
  // item.point is the screen hit (on the surface); snap-back retries are read-only (R4a).
  var rad: GiWorldRadianceResult;
  if probeSunSpec {
    rad = gi_world_radiance_probe_ex(item.point, hitQueryN, viewDir, 0.32, 1u);
    if !rad.ready {
      rad = gi_world_radiance_probe_ex(item.point + hitQueryN * 0.06, hitQueryN, viewDir, 0.32, 0u);
    }
    if !rad.ready {
      rad = gi_world_radiance_probe_ex(item.point - hitQueryN * 0.06, hitQueryN, viewDir, 0.32, 0u);
    }
    if !rad.ready && (gi_probe_params.prevDims.w & 128u) == 0u {
      rad = gi_world_radiance_probe_bilinear_lookup(item.point, hitQueryN, viewDir, 0.32);
    }
  } else {
    rad = gi_world_radiance(item.point, item.vector);
    if !rad.ready {
      rad = gi_world_radiance_lookup(item.point - item.vector * 0.06, item.vector);
    }
    if !rad.ready && (gi_probe_params.prevDims.w & 128u) == 0u {
      rad = gi_world_radiance_bilinear_lookup(item.point, item.vector);
    }
  }
  if rad.ready {
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(rad.Lo, dist, curScale);
  } else if hasFallbackPrevLit {
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(fallbackPrevLit, dist, curScale);
  } else {
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_unknown_sample();
  }
}
`;
}

/** Pass 3A: 8x8 Octahedral Directional Temporal Update (scope 237).
 * 1 workgroup (8x8 = 64 threads) = 1 screen probe, 1 thread = 1 hemisphere octahedral cell.
 * Reprojects previous probe's 8x8 directional atlas, merges this frame's `spp` traced rays into
 * their corresponding directional cells (preserving hit distance & Anchor A3 Unknown semantics),
 * and retires stale probe history after consecutive unresolved frames. */
export function giScreenProbeOctTemporalWgsl(octSize: 4 | 8 = GI_SCREEN_PROBE_OCT_SIZE): string {
  const octCells = octSize * octSize;
  const probesPerWg = giScreenProbeOctProbesPerWg(octSize);
  const totalCells = octCells * probesPerWg;
  const is4x4 = octSize === 4;
  return /* wgsl */ `
${sharedStructsWgsl(octSize)}

@group(0) @binding(0) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(1) var<storage, read> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(0) @binding(2) var<storage, read> gi_probe_ray_samples: array<vec2u>;
@group(0) @binding(3) var<storage, read> gi_probe_ray_dirs: array<u32>;
@group(0) @binding(4) var gi_oct_prev: texture_2d<f32>;
@group(0) @binding(5) var gi_prev_meta: texture_2d<f32>;
@group(0) @binding(6) var gi_prev_age: texture_2d<u32>;
@group(0) @binding(7) var gi_oct_cur: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var gi_cur_age: texture_storage_2d<r32uint, write>;
@group(0) @binding(9) var<storage, read> gi_oct_sky_prev: array<u32>;
@group(0) @binding(10) var<storage, read_write> gi_oct_sky_cur: array<u32>;

var<workgroup> wg_new_rad: array<vec3f, ${totalCells}>;
var<workgroup> wg_new_dist: array<f32, ${totalCells}>;
var<workgroup> wg_new_prio: array<u32, ${totalCells}>;
var<workgroup> wg_out_sky: array<f32, ${totalCells}>;
var<workgroup> wg_valid_rays: array<atomic<u32>, ${probesPerWg}>;
var<workgroup> wg_prev_coords: array<vec2i, ${probesPerWg * 4}>;
var<workgroup> wg_prev_normals: array<vec3f, ${probesPerWg * 4}>;
var<workgroup> wg_prev_weights: array<f32, ${probesPerWg * 4}>;
var<workgroup> wg_prev_count: array<u32, ${probesPerWg}>;
var<workgroup> wg_prev_valid: array<u32, ${probesPerWg}>;
var<workgroup> wg_prev_hist: array<f32, ${probesPerWg}>;
var<workgroup> wg_out_hist: array<f32, ${probesPerWg}>;
var<workgroup> wg_out_stale: array<f32, ${probesPerWg}>;
var<workgroup> wg_expire_all: array<u32, ${probesPerWg}>;

fn gi_oct_sky_read_prev(pCoord: vec2i, prevGridX: u32, cx: i32, cy: i32) -> f32 {
  let pIdx = u32(pCoord.y) * prevGridX + u32(pCoord.x);
  let cell = u32(cy) * GI_OCT_SIZE + u32(cx);
  let wIdx = pIdx * GI_OCT_SKY_WORDS_PER_PROBE + (cell >> 2u);
  if wIdx >= arrayLength(&gi_oct_sky_prev) {
    return 0.0;
  }
  return unpack4x8unorm(gi_oct_sky_prev[wIdx])[cell & 3u];
}

@compute @workgroup_size(${octSize}, ${octSize}, ${probesPerWg})
fn gi_screen_probe_oct_temporal(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u
) {
  let grid = gi_probe_params.dims.zw;
  let pSlot = localId.z;
  let cellLid = localId.y * ${octSize}u + localId.x;
  let pBaseCell = pSlot * ${octCells}u;
  let flatCell = pBaseCell + cellLid;
  let pBase4 = pSlot * 4u;
  let probeCoord = vec2u(wgId.x * ${probesPerWg}u + pSlot, wgId.y);
  let inBounds = all(probeCoord < grid);
  let probeIdx = select(0u, probeCoord.y * grid.x + probeCoord.x, inBounds);
  let geom = gi_probe_geometry[probeIdx];
  let octPixel = vec2i(probeCoord * GI_OCT_SIZE + localId.xy);
  let probeValid = inBounds && geom.normalValid.w > 0.5;

  // 1. Initialize shared incoming-ray slots and ingest this frame's spp rays.
  wg_new_rad[flatCell] = vec3f(0.0);
  wg_new_dist[flatCell] = GI_OCT_DIST_UNKNOWN;
  wg_new_prio[flatCell] = 0u;
  wg_out_sky[flatCell] = 0.0;
  let curScale = gi_probe_scale_cur(gi_probe_params.exposureScale);
  let prevScale = gi_probe_scale_prev(gi_probe_params.exposureScale);
  let expRatio = clamp(curScale / prevScale, 1.0e-3, 1.0e3);
  let useH31Bias = (gi_probe_params.prevDims.w & 256u) != 0u;
  if cellLid == 0u {
    atomicStore(&wg_valid_rays[pSlot], 0u);
    wg_prev_valid[pSlot] = 0u;
    wg_prev_count[pSlot] = 0u;
    wg_prev_hist[pSlot] = 0.0;
    wg_out_hist[pSlot] = 0.0;
    wg_out_stale[pSlot] = 0.0;
    wg_expire_all[pSlot] = 0u;
  }
  workgroupBarrier();

  let spp = gi_probe_params.cfg.y;
  let checkerboard = (gi_probe_params.prevDims.w & 2u) != 0u;
  let probeTraced = !checkerboard || (((probeCoord.x ^ probeCoord.y ^ gi_probe_params.cfg.z) & 1u) == 0u);
  let baseRay = probeIdx * spp;
  if probeValid && probeTraced {
    for (var rayIdx = cellLid; rayIdx < spp; rayIdx += ${octCells}u) {
      let dirInfo = gi_probe_ray_dirs[baseRay + rayIdx];
      if (dirInfo & 64u) != 0u {
        let cellIdx = dirInfo & 63u;
        if cellIdx < ${octCells}u {
          let startT = unpack2x16float(dirInfo).y;
          let packed = gi_probe_ray_samples[baseRay + rayIdx];
          let rg = unpack2x16float(packed.x);
          let bd = unpack2x16float(packed.y);
          let rawDist = bd.y;
          if rawDist >= 0.0 {
            var rad = max(vec3f(rg.x, rg.y, bd.x), vec3f(0.0));
            // Card E H31: 24.0 ray luminance clamp biases bright bounce dark; gated behind revert.gi-h31-bias (bit 256).
            if useH31Bias {
              let rayLum = dot(rad, vec3f(0.2126, 0.7152, 0.0722));
              let maxLum = 24.0 * curScale;
              if rayLum > maxLum {
                rad *= maxLum / rayLum;
              }
            }
            let totalDist = select(
              min(rawDist + startT, GI_OCT_DIST_MAX_HIT),
              GI_OCT_DIST_SKY_VALUE,
              rawDist >= GI_OCT_DIST_SKY_THRESHOLD
            );
            wg_new_rad[pBaseCell + cellIdx] = select(rad, vec3f(0.0), rawDist >= GI_OCT_DIST_SKY_THRESHOLD);
            wg_new_dist[pBaseCell + cellIdx] = totalDist;
            wg_new_prio[pBaseCell + cellIdx] = dirInfo & 384u;
            atomicAdd(&wg_valid_rays[pSlot], 1u);
          }
        }
      }
    }
  }
  workgroupBarrier();

  let curN = select(vec3f(0.0, 1.0, 0.0), geom.normalValid.xyz, probeValid);
  let resetHistory = gi_probe_params.flags.x != 0u;
  let lightingResponseStage = gi_probe_params.flags.y;
  let lightingResponse = lightingResponseStage != 0u;
  let maxHistory = f32(max(gi_probe_params.flags.w, 1u));

  // 2. Lane 0 of each probe reprojects into previous frame's grid & computes history/retirement state.
  if inBounds && cellLid == 0u {
    if !probeValid {
      wg_expire_all[pSlot] = 1u;
      textureStore(gi_cur_age, vec2i(probeCoord), vec4u(0u));
    } else {
      let prevGrid = gi_probe_params.prevDims.xy;
      if !resetHistory && prevGrid.x >= 1u && prevGrid.y >= 1u {
        let prevClip = gi_probe_params.prevViewProjection * vec4f(geom.positionDepth.xyz, 1.0);
        if prevClip.w > 0.0 {
          let prevNdc = prevClip.xyz / prevClip.w;
          let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
          if all(prevUv >= vec2f(0.0)) && all(prevUv <= vec2f(1.0)) {
            let tileU = max(gi_probe_params.cfg.x, 1u);
            let tileF = f32(tileU);
            let anchorOff = f32(tileU / 2u) + 0.5;
            let prevPx = prevUv * vec2f(gi_probe_params.dims.xy);
            let curSubCode = u32(max(i32(round(geom.normalValid.w)) - 1, 0));
            let curSubOff = vec2f(f32(curSubCode & 15u), f32((curSubCode >> 4u) & 15u));
            let curPxF = vec2f(probeCoord) * tileF + curSubOff + vec2f(0.5);
            var pGridF = (prevPx - vec2f(anchorOff)) / tileF;
            let isStatic = (gi_probe_params.prevDims.w & 1u) != 0u || all(abs(prevPx - curPxF) < vec2f(0.75));
            if isStatic {
              pGridF = vec2f(probeCoord);
            }
            let prevExpectedDepth = prevClip.w;
            var cnt = 0u;
            var wSum = 0.0;
            var histSum = 0.0;

            if isStatic {
              let at = clamp(vec2i(probeCoord), vec2i(0), vec2i(prevGrid) - vec2i(1));
              let pm = textureLoad(gi_prev_meta, at, 0);
              if pm.a > 0.0 && pm.b > 0.0 {
                let relD = abs(pm.b - prevExpectedDepth) / max(prevExpectedDepth, 0.1);
                let pn = gi_probe_oct_decode(pm.xy);
                let nd = dot(pn, curN);
                let age = unpack2x16float(textureLoad(gi_prev_age, at, 0).x);
                if relD <= 0.14 && nd >= 0.75 && age.x > 0.0 {
                  wg_prev_coords[pBase4] = at;
                  wg_prev_normals[pBase4] = pn;
                  wg_prev_weights[pBase4] = 1.0;
                  cnt = 1u;
                  wSum = 1.0;
                  histSum = age.x;
                }
              }
            }
            if cnt == 0u {
              // Full 2x2 bilinear grazing-aware plane/normal-weighted previous-probe reprojection:
              // preserves temporal history on grazing walls rotating at high yaw speeds while still
              // strictly rejecting foreground-pillar vs background-wall depth jumps.
              let prevFwdRaw = vec3f(
                gi_probe_params.prevViewProjection[0].w,
                gi_probe_params.prevViewProjection[1].w,
                gi_probe_params.prevViewProjection[2].w
              );
              let prevFwdLen = length(prevFwdRaw);
              let cosViewN = select(1.0, abs(dot(curN, prevFwdRaw / prevFwdLen)), prevFwdLen > 1e-5);
              let coplanarMaxRel = clamp(0.09 / max(cosViewN, 0.36), 0.10, 0.25);
              let pBase = vec2i(floor(pGridF));
              let frac = pGridF - floor(pGridF);
              for (var dy = 0; dy <= 1; dy++) {
                for (var dx = 0; dx <= 1; dx++) {
                  let rawAt = pBase + vec2i(dx, dy);
                  if any(rawAt < vec2i(0)) || any(rawAt >= vec2i(prevGrid)) {
                    continue;
                  }
                  let pm = textureLoad(gi_prev_meta, rawAt, 0);
                  if pm.a <= 0.0 || pm.b <= 0.0 {
                    continue;
                  }
                  let pn = gi_probe_oct_decode(pm.xy);
                  let nd = dot(pn, curN);
                  let maxRel = select(0.06, coplanarMaxRel, nd >= 0.92);
                  let relD = abs(pm.b - prevExpectedDepth) / max(prevExpectedDepth, 0.1);
                  if relD >= maxRel || nd <= 0.78 {
                    continue;
                  }
                  let age = unpack2x16float(textureLoad(gi_prev_age, rawAt, 0).x);
                  if age.x <= 0.0 {
                    continue;
                  }
                  let prevSub = u32(max(i32(round(pm.a)) - 1, 0));
                  let prevProbePx = vec2f(vec2u(rawAt) * tileU + vec2u(prevSub & 15u, (prevSub >> 4u) & 15u)) + vec2f(0.5);
                  let distTiles = length(prevPx - prevProbePx) / tileF;
                  let tDist = saturate(1.0 - distTiles * (1.0 / 1.40));
                  let wDist = tDist * tDist * (3.0 - 2.0 * tDist);
                  let wDepth = smoothstep(maxRel, 0.01, relD);
                  let tNorm = saturate((nd - 0.78) * (1.0 / 0.22));
                  let w = wDist * wDepth * (tNorm * tNorm) * pow(nd, 6.0);
                  if w > 1e-4 && cnt < 4u {
                    wg_prev_coords[pBase4 + cnt] = rawAt;
                    wg_prev_normals[pBase4 + cnt] = pn;
                    wg_prev_weights[pBase4 + cnt] = w;
                    wSum += w;
                    histSum += age.x * w;
                    cnt += 1u;
                  }
                }
              }
            }
            if cnt > 0u && wSum > 1e-4 {
              wg_prev_valid[pSlot] = 1u;
              wg_prev_count[pSlot] = cnt;
              // Attenuate preserved history when only weak/barely-accepted taps matched.
              wg_prev_hist[pSlot] = histSum / max(wSum, 0.35);
            }
          }
        }
      }

      let validCount = atomicLoad(&wg_valid_rays[pSlot]);
      let hasPrev = wg_prev_valid[pSlot] != 0u;
      if !probeTraced {
        if hasPrev {
          wg_out_hist[pSlot] = wg_prev_hist[pSlot];
          wg_out_stale[pSlot] = 0.0;
        } else {
          wg_out_hist[pSlot] = 0.0;
          wg_out_stale[pSlot] = 0.0;
          wg_expire_all[pSlot] = 1u;
        }
      } else if validCount > 0u {
        let responseCap = select(1.5, 6.0, lightingResponseStage >= 2u);
        let effPrev = select(wg_prev_hist[pSlot], min(wg_prev_hist[pSlot], responseCap), lightingResponse);
        wg_out_hist[pSlot] = min(select(0.0, effPrev, hasPrev) + 1.0, maxHistory);
        wg_out_stale[pSlot] = 0.0;
      } else if hasPrev {
        let decayRate = select(0.75, 0.50, lightingResponseStage == 1u);
        let rem = wg_prev_hist[pSlot] * decayRate - select(1.0, 0.25, lightingResponseStage == 1u);
        if rem >= 1.0 {
          wg_out_hist[pSlot] = rem;
          wg_out_stale[pSlot] = 1.0;
        } else {
          wg_out_hist[pSlot] = 0.0;
          wg_out_stale[pSlot] = 0.0;
          wg_expire_all[pSlot] = 1u;
        }
      } else {
        wg_out_hist[pSlot] = 0.0;
        wg_out_stale[pSlot] = 0.0;
        wg_expire_all[pSlot] = 1u;
      }
      textureStore(gi_cur_age, vec2i(probeCoord), vec4u(pack2x16float(vec2f(wg_out_hist[pSlot], wg_out_stale[pSlot])), 0u, 0u, 0u));
    }
  }
  workgroupBarrier();

  let octValid = inBounds && probeValid && wg_expire_all[pSlot] == 0u;
  var outRad = vec3f(0.0);
  var outSky = 0.0;
  var outDist = GI_OCT_DIST_UNKNOWN;

  if octValid {
    // 3. Per-cell 2x2 probe bilinear + 2x2 valid-masked octahedral bilinear history gather
    //    (local bounce radiance rescaled by curScale/prevScale + continuous sky visibility V_oct_sky).
    var prevRad = vec3f(0.0);
    var prevSky = 0.0;
    var prevDist = GI_OCT_DIST_UNKNOWN;
    let prevGridX = max(gi_probe_params.prevDims.x, 1u);
    if wg_prev_valid[pSlot] != 0u {
      let cellE = ((vec2f(localId.xy) + vec2f(0.5)) / f32(GI_OCT_SIZE)) * 2.0 - vec2f(1.0);
      let curBasis = gi_probe_basis(curN);
      let worldDir = normalize(curBasis * gi_hemi_oct_decode(cellE));
      let octMax = i32(GI_OCT_SIZE) - 1;
      var accRad = vec3f(0.0);
      var accSky = 0.0;
      var accFiniteDist = 0.0;
      var accFiniteW = 0.0;
      var accSkyW = 0.0;
      var accW = 0.0;
      let pCnt = wg_prev_count[pSlot];
      for (var k = 0u; k < pCnt; k++) {
        let pw = wg_prev_weights[pBase4 + k];
        let pCoord = wg_prev_coords[pBase4 + k];
        let prevN = wg_prev_normals[pBase4 + k];
        let baseTex = pCoord * i32(GI_OCT_SIZE);
        if dot(curN, prevN) >= 0.998 && ((curN.z >= 0.0) == (prevN.z >= 0.0)) {
          let pv = textureLoad(gi_oct_prev, baseTex + vec2i(localId.xy), 0);
          if pv.a >= 0.0 {
            let ps = gi_oct_sky_read_prev(pCoord, prevGridX, i32(localId.x), i32(localId.y));
            accRad += max(pv.rgb, vec3f(0.0)) * pw;
            accSky += ps * pw;
            if pv.a >= GI_OCT_DIST_SKY_THRESHOLD {
              accSkyW += pw;
            } else {
              accFiniteDist += pv.a * pw;
              accFiniteW += pw;
            }
            accW += pw;
          }
        } else {
          let prevBasis = gi_probe_basis(prevN);
          let prevLocal = vec3f(dot(worldDir, prevBasis[0]), dot(worldDir, prevBasis[1]), dot(worldDir, prevBasis[2]));
          if prevLocal.z > 0.01 {
            let pOctUv = gi_hemi_oct_encode(prevLocal) * 0.5 + vec2f(0.5);
            let fCoord = pOctUv * f32(GI_OCT_SIZE) - vec2f(0.5);
            let c0 = vec2i(floor(fCoord));
            let ff = fCoord - floor(fCoord);
            var cRad = vec3f(0.0);
            var cSky = 0.0;
            var cFiniteDist = 0.0;
            var cFiniteW = 0.0;
            var cSkyW = 0.0;
            var cW = 0.0;
            for (var oy = 0; oy <= 1; oy++) {
              for (var ox = 0; ox <= 1; ox++) {
                let tc = clamp(c0 + vec2i(ox, oy), vec2i(0), vec2i(octMax));
                let bw = select(1.0 - ff.x, ff.x, ox == 1) * select(1.0 - ff.y, ff.y, oy == 1);
                let pv = textureLoad(gi_oct_prev, baseTex + tc, 0);
                if pv.a >= 0.0 && bw > 1e-5 {
                  let ps = gi_oct_sky_read_prev(pCoord, prevGridX, tc.x, tc.y);
                  cRad += max(pv.rgb, vec3f(0.0)) * bw;
                  cSky += ps * bw;
                  if pv.a >= GI_OCT_DIST_SKY_THRESHOLD {
                    cSkyW += bw;
                  } else {
                    cFiniteDist += pv.a * bw;
                    cFiniteW += bw;
                  }
                  cW += bw;
                }
              }
            }
            if cW > 1e-5 {
              accRad += (cRad / cW) * pw;
              accSky += (cSky / cW) * pw;
              if cFiniteW >= cSkyW && cFiniteW > 1e-5 {
                accFiniteDist += (cFiniteDist / cFiniteW) * pw;
                accFiniteW += pw;
              } else {
                accSkyW += pw;
              }
              accW += pw;
            }
          }
        }
      }
      if accW > 1e-5 {
        prevRad = (accRad / accW) * expRatio;
        prevSky = saturate(accSky / accW);
        prevDist = select(GI_OCT_DIST_SKY_VALUE, accFiniteDist / accFiniteW, accFiniteW >= accSkyW && accFiniteW > 1e-5);
      }
    }

    let hasPrevCell = prevDist >= 0.0;
    let newRad = wg_new_rad[flatCell];
    let newDist = wg_new_dist[flatCell];
    let hasNew = newDist >= 0.0;
    let newSky = select(0.0, 1.0, newDist >= GI_OCT_DIST_SKY_THRESHOLD);

    if hasNew && hasPrevCell {
      let pMode = wg_new_prio[flatCell];
      let prioPeriod = ${is4x4 ? "1.0" : "select(2.0, 1.0, spp >= 16u)"};
      let bgCells = ${is4x4 ? "12.0" : "select(56.0, 48.0, spp >= 16u)"};
      let bgRays = ${is4x4 ? "f32(max(spp - 4u, 1u))" : "select(f32(max(spp - 4u, 1u)), f32(max(spp - 16u, 1u)), spp >= 16u)"};
      let cellPeriod = select(
        select(max(f32(GI_OCT_CELLS) / f32(max(spp, 1u)), 1.0), prioPeriod, pMode == 128u),
        max(bgCells / bgRays, 1.0),
        pMode == 256u
      );
      let isStaticFrame = (gi_probe_params.prevDims.w & 1u) != 0u;
      // M1 probe lag fix (prevDims.w bit 16; revert.gi-probe-lag): with 50 % checkerboard, prio / bg cells receive a
      // sample every 2 / 6 real frames; minAlpha 0.03..0.0375 gave open-loop tau = 67..102 frames (~111 frames closed-
      // loop via prev-lit). Raise static minAlpha to [0.08, 0.18] (tau_prio = 25 f, tau_bg = 38 f).
      let fastProbeSettle = (gi_probe_params.prevDims.w & 16u) != 0u;
      let staticAlpha = select(
        clamp(cellPeriod / 80.0, 0.03, 0.08),
        ${is4x4 ? "clamp(cellPeriod / 48.0, 0.045, 0.10)" : "clamp(cellPeriod / 24.0, 0.09, 0.18)"},
        fastProbeSettle
      );
      let minAlpha = select(
        clamp(cellPeriod / 40.0, 0.05, 0.15),
        staticAlpha,
        isStaticFrame
      );
      let cellHits = 1.0 + wg_out_hist[pSlot] / cellPeriod;
      let steadyAlpha = clamp(1.0 / cellHits, minAlpha, 1.0);
      // Discrete lighting steps (stage 1) snap immediately (0.85); continuous dynamic-mesh / smooth-orbit
      // frames (stage 2) settle briskly (~3 frames at 0.35) without resetting the whole room into 1-spp boiling.
      let respAlpha = select(0.85, 0.35, lightingResponseStage >= 2u);
      let alpha = select(steadyAlpha, respAlpha, lightingResponse);
      var blendedNew = newRad;
      // Static-frame spike cap: biased (a sunlit patch is legitimately >> 5x a shadowed one). Off since M1
      // 2026-12-11; prevDims.w bit 8 (revert.gi-probe-clamps) restores it.
      if (gi_probe_params.prevDims.w & 8u) != 0u && !lightingResponse && isStaticFrame && wg_out_hist[pSlot] >= 8.0 {
        let prevLum = dot(prevRad, vec3f(0.2126, 0.7152, 0.0722));
        let newLum = dot(newRad, vec3f(0.2126, 0.7152, 0.0722));
        let spikeCap = max(prevLum * 5.0, 0.12 * curScale);
        if newLum > spikeCap {
          blendedNew *= spikeCap / max(newLum, 1e-6);
        }
      }
      outRad = mix(prevRad, blendedNew, alpha);
      outSky = mix(prevSky, newSky, alpha);
      let prevFinite = prevDist < GI_OCT_DIST_SKY_THRESHOLD;
      let newFinite = newDist < GI_OCT_DIST_SKY_THRESHOLD;
      if prevFinite && newFinite {
        outDist = mix(prevDist, newDist, max(alpha, 0.35));
      } else if newFinite {
        outDist = newDist;
      } else if prevFinite && outSky < 0.75 {
        outDist = prevDist;
      } else {
        outDist = GI_OCT_DIST_SKY_VALUE;
      }
    } else if hasNew {
      outRad = newRad;
      outSky = newSky;
      outDist = newDist;
    } else if hasPrevCell {
      outRad = prevRad;
      outSky = prevSky;
      outDist = prevDist;
    }
  }

  wg_out_sky[flatCell] = saturate(outSky);
  if inBounds {
    textureStore(gi_oct_cur, octPixel, vec4f(clamp(outRad, vec3f(0.0), vec3f(65000.0)), outDist));
  }
  workgroupBarrier();
  if inBounds && cellLid < GI_OCT_SKY_WORDS_PER_PROBE {
    let cBase = pBaseCell + cellLid * 4u;
    let packedSky = pack4x8unorm(vec4f(
      wg_out_sky[cBase],
      wg_out_sky[cBase + 1u],
      wg_out_sky[cBase + 2u],
      wg_out_sky[cBase + 3u]
    ));
    let dstIdx = probeIdx * GI_OCT_SKY_WORDS_PER_PROBE + cellLid;
    if dstIdx < arrayLength(&gi_oct_sky_cur) {
      gi_oct_sky_cur[dstIdx] = packedSky;
    }
  }
}
`;
}

/** Pass 3B: Workgroup Shared-Memory 3x3 Parallax-Corrected Directional Reuse + Exact SH-L1/SH-L2 Integration (scope 241).
 * Always launches 64-thread workgroups: 4x4x4 (4 probes/WG) in performance, 8x8x1 (1 probe/WG) in quality.
 * When `worldFeedback` is enabled, reduces 9-coefficient SH-L2 Clamped-Cosine irradiance (A0=pi, A1=2*pi/3, A2=pi/4)
 * and deterministically feeds converged screen probes back into existing READY world surface-cache cells. */
export function giScreenProbeOctSpatialShWgsl(
  octSize: 4 | 8 = GI_SCREEN_PROBE_OCT_SIZE,
  worldFeedback = false,
  physical: boolean | null = null
): string {
  const octCells = octSize * octSize;
  const probesPerWg = giScreenProbeOctProbesPerWg(octSize);
  const totalCells = octCells * probesPerWg;
  const reduceStart = octCells >> 1;
  const envWgsl =
    physical === null
      ? "fn gi_environment(_position: vec3f, _direction: vec3f) -> vec3f { return vec3f(0.0); }"
      : giWorldEnvironmentWgsl(physical);
  return /* wgsl */ `
${sharedStructsWgsl(octSize)}
${worldFeedback ? `${GI_SURFACE_CACHE_LOOKUP_WGSL}\n${GI_SURFACE_CACHE_FEEDBACK_WGSL}` : ""}
${envWgsl}

@group(0) @binding(0) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(1) var<storage, read> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(0) @binding(2) var gi_oct_cur: texture_2d<f32>;
@group(0) @binding(3) var gi_cur_meta: texture_2d<f32>;
@group(0) @binding(4) var gi_cur_age: texture_2d<u32>;
@group(0) @binding(5) var gi_out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(6) var gi_out_sh1: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(7) var gi_out_meta: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var gi_out_oct: texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var<storage, read> gi_oct_sky_cur: array<u32>;
// Storage buffer (2 x vec4u = 32 B/probe) keeps octSpatialSh strictly at 4 storage textures <= WebGPU Core limit!
@group(0) @binding(10) var<storage, read_write> gi_out_env_sh: array<vec4u>;

var<workgroup> wg_nbr_pos: array<vec3f, ${probesPerWg * 9}>;
var<workgroup> wg_nbr_norm: array<vec3f, ${probesPerWg * 9}>;
var<workgroup> wg_nbr_t: array<vec3f, ${probesPerWg * 9}>;
var<workgroup> wg_nbr_b: array<vec3f, ${probesPerWg * 9}>;
var<workgroup> wg_nbr_weight: array<f32, ${probesPerWg * 9}>;
var<workgroup> wg_nbr_iso_weight: array<f32, ${probesPerWg * 9}>;
var<workgroup> wg_nbr_coord: array<vec2i, ${probesPerWg * 9}>;
var<workgroup> wg_center_hist: array<f32, ${probesPerWg}>;
var<workgroup> wg_center_stale: array<f32, ${probesPerWg}>;
var<workgroup> wg_center_meta: array<vec4f, ${probesPerWg}>;
var<workgroup> wg_coplanar_cnt: array<atomic<u32>, ${probesPerWg}>;

var<workgroup> wg_sh_r: array<vec4f, ${totalCells}>;
var<workgroup> wg_sh_g: array<vec4f, ${totalCells}>;
var<workgroup> wg_sh_b: array<vec4f, ${totalCells}>;
var<workgroup> wg_sh2_r: array<vec4f, ${totalCells}>;
var<workgroup> wg_sh2_g: array<vec4f, ${totalCells}>;
var<workgroup> wg_sh2_b: array<vec4f, ${totalCells}>;
var<workgroup> wg_sh2_c: array<vec3f, ${totalCells}>;
var<workgroup> wg_aux: array<vec2f, ${totalCells}>; // x=skyWeightedOmega, y=validOmega

fn gi_oct_sky_read_cur(pCoord: vec2i, gridX: u32, cx: i32, cy: i32) -> f32 {
  let pIdx = u32(pCoord.y) * gridX + u32(pCoord.x);
  let cell = u32(cy) * GI_OCT_SIZE + u32(cx);
  let wIdx = pIdx * GI_OCT_SKY_WORDS_PER_PROBE + (cell >> 2u);
  if wIdx >= arrayLength(&gi_oct_sky_cur) {
    return 0.0;
  }
  return unpack4x8unorm(gi_oct_sky_cur[wIdx])[cell & 3u];
}

// 3x3 coplanar directional gather footprint (+-16 px) paired with R2 QMC SurfaceCache.
const GI_OCT_REUSE_OFFS = array<vec2i, 9>(
  vec2i(0, 0),
  vec2i(-1, 0), vec2i(1, 0), vec2i(0, -1), vec2i(0, 1),
  vec2i(-1, -1), vec2i(1, -1), vec2i(-1, 1), vec2i(1, 1)
);

@compute @workgroup_size(${octSize}, ${octSize}, ${probesPerWg})
fn gi_screen_probe_oct_spatial_sh(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u
) {
  let grid = gi_probe_params.dims.zw;
  let pSlot = localId.z;
  let cellLid = localId.y * ${octSize}u + localId.x;
  let pBaseCell = pSlot * ${octCells}u;
  let flatCell = pBaseCell + cellLid;
  let pBase9 = pSlot * 9u;
  let probeCoordU = vec2u(wgId.x * ${probesPerWg}u + pSlot, wgId.y);
  let inBounds = all(probeCoordU < grid);
  let probeCoord = vec2i(probeCoordU);
  let centerIdx = select(0u, probeCoordU.y * grid.x + probeCoordU.x, inBounds);
  let cGeom = gi_probe_geometry[centerIdx];

  // Lanes 0..8 of each probe cooperatively load the 9-tap neighbor geometries with plane-distance guards.
  if cellLid == 0u {
    atomicStore(&wg_coplanar_cnt[pSlot], 0u);
    if inBounds {
      wg_center_meta[pSlot] = textureLoad(gi_cur_meta, probeCoord, 0);
      let age = unpack2x16float(textureLoad(gi_cur_age, probeCoord, 0).x);
      wg_center_hist[pSlot] = age.x;
      wg_center_stale[pSlot] = age.y;
    } else {
      wg_center_meta[pSlot] = vec4f(0.0);
      wg_center_hist[pSlot] = 0.0;
      wg_center_stale[pSlot] = 0.0;
    }
  }
  workgroupBarrier();
  if cellLid < 9u {
    let nSlot = pBase9 + cellLid;
    let off = GI_OCT_REUSE_OFFS[cellLid];
    let at = probeCoord + off;
    wg_nbr_coord[nSlot] = at;
    wg_nbr_pos[nSlot] = vec3f(0.0);
    wg_nbr_norm[nSlot] = vec3f(0.0, 1.0, 0.0);
    wg_nbr_weight[nSlot] = 0.0;
    wg_nbr_iso_weight[nSlot] = 0.0;
    if inBounds && cGeom.normalValid.w > 0.5 && all(at >= vec2i(0)) && all(at < vec2i(grid)) {
      let nIdx = u32(at.y) * grid.x + u32(at.x);
      let nGeom = gi_probe_geometry[nIdx];
      if nGeom.normalValid.w > 0.5 {
        if cellLid == 0u {
          let cb = gi_probe_basis(nGeom.normalValid.xyz);
          wg_nbr_pos[nSlot] = nGeom.positionDepth.xyz;
          wg_nbr_norm[nSlot] = nGeom.normalValid.xyz;
          wg_nbr_t[nSlot] = cb[0];
          wg_nbr_b[nSlot] = cb[1];
          wg_nbr_weight[nSlot] = 1.0;
        } else {
          let cPos = cGeom.positionDepth.xyz;
          let cDepth = cGeom.positionDepth.w;
          let cN = cGeom.normalValid.xyz;
          let nPos = nGeom.positionDepth.xyz;
          let nN = nGeom.normalValid.xyz;
          let nDot = dot(nN, cN);
          let relD = abs(nGeom.positionDepth.w - cDepth) / max(cDepth, 0.1);
          let planeDist = abs(dot(nPos - cPos, cN));
          let maxPlane = max(0.12, cDepth * 0.025);
          let d2 = f32(off.x * off.x + off.y * off.y);
          let spatial = exp(-d2 * 0.12);
          if nDot >= 0.78 && relD <= 0.22 && planeDist <= maxPlane {
            let w = spatial * exp(-planeDist / max(maxPlane * 0.5, 0.04)) * pow(nDot, 6.0);
            let nb = gi_probe_basis(nN);
            wg_nbr_pos[nSlot] = nPos;
            wg_nbr_norm[nSlot] = nN;
            wg_nbr_t[nSlot] = nb[0];
            wg_nbr_b[nSlot] = nb[1];
            wg_nbr_weight[nSlot] = w;
            atomicAdd(&wg_coplanar_cnt[pSlot], 1u);
          } else if nDot >= 0.25 && relD <= 0.075 && length(nPos - cPos) <= max(0.45, cDepth * 0.06) {
            let isoW = spatial * exp(-relD * 28.0) * (nDot * nDot);
            let nb = gi_probe_basis(nN);
            wg_nbr_pos[nSlot] = nPos;
            wg_nbr_norm[nSlot] = nN;
            wg_nbr_t[nSlot] = nb[0];
            wg_nbr_b[nSlot] = nb[1];
            wg_nbr_iso_weight[nSlot] = isoW;
          }
        }
      }
    }
  }
  workgroupBarrier();

  let probeValid = inBounds && cGeom.normalValid.w > 0.5 && wg_center_meta[pSlot].a > 0.0 && wg_center_meta[pSlot].b > 0.0;

  wg_sh_r[flatCell] = vec4f(0.0);
  wg_sh_g[flatCell] = vec4f(0.0);
  wg_sh_b[flatCell] = vec4f(0.0);
  wg_sh2_r[flatCell] = vec4f(0.0);
  wg_sh2_g[flatCell] = vec4f(0.0);
  wg_sh2_b[flatCell] = vec4f(0.0);
  wg_sh2_c[flatCell] = vec3f(0.0);
  wg_aux[flatCell] = vec2f(0.0);

  let curScale = gi_probe_scale_cur(gi_probe_params.exposureScale);
  let invCurScale = 1.0 / curScale;
  let octOutCoord = probeCoord * i32(GI_OCT_SIZE) + vec2i(localId.xy);
  var octOutVal = vec4f(0.0, 0.0, 0.0, GI_OCT_DIST_UNKNOWN);
  var octCellHasVal = false;
  var myEnvRad = vec3f(0.0);
  var myEnvDir = vec3f(0.0);
  var myEnvOmega = 0.0;
  var myNearVisCos = 0.0;
  var myNearCosOmega = 0.0;

  if probeValid {
    let cPos = cGeom.positionDepth.xyz;
    let cN = cGeom.normalValid.xyz;

    let cellE = ((vec2f(localId.xy) + vec2f(0.5)) / f32(GI_OCT_SIZE)) * 2.0 - vec2f(1.0);
    let localDir = gi_hemi_oct_decode(cellE);
    let dCenter = normalize(wg_nbr_t[pBase9] * localDir.x + wg_nbr_b[pBase9] * localDir.y + cN * localDir.z);
    let cellMom = gi_hemi_oct_cell_moments(cellE);
    let dOmega = cellMom.w;
    let worldMom = wg_nbr_t[pBase9] * cellMom.x + wg_nbr_b[pBase9] * cellMom.y + cN * cellMom.z;

    let cVal = textureLoad(gi_oct_cur, probeCoord * i32(GI_OCT_SIZE) + vec2i(localId.xy), 0);
    let cValid = cVal.a >= 0.0;
    let cIsSky = cVal.a >= GI_OCT_DIST_SKY_THRESHOLD;
    let cHitDist = cVal.a;
    let cSkyFrac = select(0.0, gi_oct_sky_read_cur(probeCoord, grid.x, i32(localId.x), i32(localId.y)), cValid);

    let cNearVis = select(smoothstep(0.18, 0.35, cHitDist), 1.0, cIsSky);
    var radAcc = select(vec3f(0.0), max(cVal.rgb, vec3f(0.0)), cValid);
    var skyAcc = select(0.0, cSkyFrac, cValid);
    var nearVisAcc = select(0.0, cNearVis, cValid);
    var wAcc = select(0.0, 1.0, cValid);
    var tapCount = select(0u, 1u, cValid);
    var maxTapLum = select(0.0, dot(max(cVal.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)), cValid);
    var maxTapRad = select(vec3f(0.0), max(cVal.rgb, vec3f(0.0)), cValid);
    var maxTapSky = select(0.0, cSkyFrac, cValid);
    var maxTapW = select(0.0, 1.0, cValid);

    let useIsoReuse = atomicLoad(&wg_coplanar_cnt[pSlot]) < 2u;
    for (var k = 1u; k < 9u; k++) {
      let nSlot = pBase9 + k;
      let strictW = wg_nbr_weight[nSlot];
      let isIsoNbr = strictW <= 1e-4;
      let nw = select(strictW, select(0.0, wg_nbr_iso_weight[nSlot] * 0.75, useIsoReuse), isIsoNbr);
      if nw <= 1e-4 {
        continue;
      }
      let nPos = wg_nbr_pos[nSlot];
      let nN = wg_nbr_norm[nSlot];
      let nCoord = wg_nbr_coord[nSlot];

      var dFromNbr = dCenter;
      if cValid && !cIsSky && cHitDist > 0.05 {
        let pHit = cPos + dCenter * cHitDist;
        let toHit = pHit - nPos;
        let toLen = length(toHit);
        if toLen <= 0.05 {
          continue;
        }
        dFromNbr = toHit / toLen;
      }
      if dot(dFromNbr, nN) <= 0.02 {
        continue;
      }

      var nVal = vec4f(0.0, 0.0, 0.0, GI_OCT_DIST_UNKNOWN);
      var nSkyFrac = 0.0;
      let sameFrame = dot(nN, cN) >= 0.998 && ((nN.z >= 0.0) == (cN.z >= 0.0)) && dot(dFromNbr, dCenter) >= 0.998;
      let nBaseTex = nCoord * i32(GI_OCT_SIZE);
      if sameFrame {
        nVal = textureLoad(gi_oct_cur, nBaseTex + vec2i(localId.xy), 0);
        if nVal.a >= 0.0 {
          nSkyFrac = gi_oct_sky_read_cur(nCoord, grid.x, i32(localId.x), i32(localId.y));
        }
      } else {
        let nLocal = vec3f(dot(dFromNbr, wg_nbr_t[nSlot]), dot(dFromNbr, wg_nbr_b[nSlot]), dot(dFromNbr, nN));
        if nLocal.z <= 0.01 {
          continue;
        }
        let nOctUv = gi_hemi_oct_encode(nLocal) * 0.5 + vec2f(0.5);
        let fCoord = nOctUv * f32(GI_OCT_SIZE) - vec2f(0.5);
        let c0 = vec2i(floor(fCoord));
        let ff = fCoord - floor(fCoord);
        let octMax = i32(GI_OCT_SIZE) - 1;
        var bRad = vec3f(0.0);
        var bSky = 0.0;
        var bFiniteDist = 0.0;
        var bFiniteW = 0.0;
        var bSkyW = 0.0;
        var bW = 0.0;
        for (var oy = 0; oy <= 1; oy++) {
          for (var ox = 0; ox <= 1; ox++) {
            let tc = clamp(c0 + vec2i(ox, oy), vec2i(0), vec2i(octMax));
            let bw = select(1.0 - ff.x, ff.x, ox == 1) * select(1.0 - ff.y, ff.y, oy == 1);
            if bw <= 1e-5 { continue; }
            let pv = textureLoad(gi_oct_cur, nBaseTex + tc, 0);
            if pv.a >= 0.0 {
              bRad += max(pv.rgb, vec3f(0.0)) * bw;
              bSky += gi_oct_sky_read_cur(nCoord, grid.x, tc.x, tc.y) * bw;
              if pv.a >= GI_OCT_DIST_SKY_THRESHOLD {
                bSkyW += bw;
              } else {
                bFiniteDist += pv.a * bw;
                bFiniteW += bw;
              }
              bW += bw;
            }
          }
        }
        if bW > 1e-5 {
          let bDist = select(GI_OCT_DIST_SKY_VALUE, bFiniteDist / bFiniteW, bFiniteW >= bSkyW && bFiniteW > 1e-5);
          nVal = vec4f(bRad / bW, bDist);
          nSkyFrac = saturate(bSky / bW);
        }
      }
      if nVal.a < 0.0 {
        continue;
      }
      var parallaxW = 1.0;
      var nNearVis = 1.0;
      if nVal.a < GI_OCT_DIST_SKY_THRESHOLD {
        let pHitN = nPos + dFromNbr * nVal.a;
        let fromCenter = pHitN - cPos;
        let fcLen = length(fromCenter);
        if !isIsoNbr {
          if fcLen <= 0.03 || dot(fromCenter, cN) <= 0.0 {
            continue;
          }
          let cosAng = dot(fromCenter / fcLen, dCenter);
          // When filling an untraced Frame-1 empty cell (!cValid), relax the parallax cone to 0.45.
          // For 4x4 performance oct cells (~40 deg wide), use 0.68 (~47 deg) so coplanar 3x3 peers share
          // cleanly instead of rejecting valid neighbor cells and leaving low-frequency wall clouds.
          let minCos = select(${octSize === 4 ? "0.68" : "0.80"}, 0.45, !cValid);
          if cosAng < minCos {
            continue;
          }
          let angNorm = saturate((cosAng - minCos) / max(1.0 - minCos, 1e-4));
          parallaxW = angNorm * angNorm;
        } else if fcLen <= 0.08 {
          continue;
        }
        nNearVis = smoothstep(0.18, 0.35, fcLen);
      }

      let w = nw * parallaxW;
      let tapRad = max(nVal.rgb, vec3f(0.0));
      let tapSky = nSkyFrac;
      let tapLum = dot(tapRad, vec3f(0.2126, 0.7152, 0.0722));
      if tapLum > maxTapLum {
        maxTapLum = tapLum;
        maxTapRad = tapRad;
        maxTapSky = tapSky;
        maxTapW = w;
      }
      radAcc += tapRad * w;
      skyAcc += tapSky * w;
      nearVisAcc += nNearVis * w;
      wAcc += w;
      tapCount += 1u;
    }

    // Brightest-tap rejection (> 6x the rest): biased, off since M1 2026-12-11; bit 8 restores it.
    if (gi_probe_params.prevDims.w & 8u) != 0u && tapCount >= 5u && wAcc > maxTapW + 1e-4 {
      let remW = wAcc - maxTapW;
      let remMeanLum = dot(max(radAcc - maxTapRad * maxTapW, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) / remW;
      if maxTapLum > remMeanLum * 6.0 + 0.002 * curScale {
        radAcc -= maxTapRad * maxTapW;
        skyAcc -= maxTapSky * maxTapW;
        wAcc = remW;
      }
    }

    if wAcc > 1e-4 {
      let cellRad = radAcc / wAcc;
      let cellSky = clamp(skyAcc / wAcc, 0.0, 1.0);
      // USGRF Pillar 2: octFiltered.rgb = pure finite-distance local bounce (E_pre scaled),
      // octFiltered.a = smooth directional sky visibility V_oct_sky in [0, 1].
      octOutVal = vec4f(clamp(cellRad, vec3f(0.0), vec3f(65000.0)), cellSky);
      octCellHasVal = true;
      // 0-frame SkyCloudField / physical environment evaluation weighted by directional sky visibility.
      // Explicit branch (NOT WGSL select) avoids sampling SkyCloudField on 95%+ sealed indoor cells.
      var envRad = vec3f(0.0);
      if cellSky > 1.0e-4 {
        envRad = max(gi_environment(cPos, dCenter), vec3f(0.0)) * (cellSky * curScale);
      }
      myEnvRad = envRad;
      myEnvDir = worldMom;
      myEnvOmega = dOmega;
      let cellNearVis = clamp(nearVisAcc / wAcc, 0.0, 1.0);
      let cosW = max(cellMom.z, 0.0);
      myNearVisCos = cellNearVis * cosW;
      myNearCosOmega = cosW;
      let totalRad = cellRad + envRad;
      wg_sh_r[flatCell] = vec4f(cellRad.r * dOmega, cellRad.r * worldMom);
      wg_sh_g[flatCell] = vec4f(cellRad.g * dOmega, cellRad.g * worldMom);
      wg_sh_b[flatCell] = vec4f(cellRad.b * dOmega, cellRad.b * worldMom);
      let sh2Basis = vec4f(
        dCenter.x * dCenter.y,
        dCenter.y * dCenter.z,
        dCenter.x * dCenter.z,
        3.0 * dCenter.z * dCenter.z - 1.0
      ) * dOmega;
      let sh2Cos2 = (dCenter.x * dCenter.x - dCenter.y * dCenter.y) * dOmega;
      wg_sh2_r[flatCell] = sh2Basis * totalRad.r;
      wg_sh2_g[flatCell] = sh2Basis * totalRad.g;
      wg_sh2_b[flatCell] = sh2Basis * totalRad.b;
      wg_sh2_c[flatCell] = totalRad * sh2Cos2;
      wg_aux[flatCell] = vec2f(cellSky * dOmega, dOmega);
    }
  }
  workgroupBarrier();

  // Pass A tree reduction: local SH-L1, total SH-L2 feedback & solid-angle aux (64->1 or 16->1).
  for (var stride = ${reduceStart}u; stride > 0u; stride >>= 1u) {
    if cellLid < stride {
      wg_sh_r[flatCell] += wg_sh_r[flatCell + stride];
      wg_sh_g[flatCell] += wg_sh_g[flatCell + stride];
      wg_sh_b[flatCell] += wg_sh_b[flatCell + stride];
      wg_sh2_r[flatCell] += wg_sh2_r[flatCell + stride];
      wg_sh2_g[flatCell] += wg_sh2_g[flatCell + stride];
      wg_sh2_b[flatCell] += wg_sh2_b[flatCell + stride];
      wg_sh2_c[flatCell] += wg_sh2_c[flatCell + stride];
      wg_aux[flatCell] += wg_aux[flatCell + stride];
    }
    workgroupBarrier();
  }

  let coplanarNbrs = atomicLoad(&wg_coplanar_cnt[pSlot]);
  let hasProbeData = wg_center_hist[pSlot] > 0.0 || coplanarNbrs > 0u;
  if inBounds {
    if probeValid && !octCellHasVal && wg_aux[pBaseCell].y > 1e-4 && hasProbeData {
      let invMean = 1.0 / wg_aux[pBaseCell].y;
      let meanRad = vec3f(wg_sh_r[pBaseCell].x, wg_sh_g[pBaseCell].x, wg_sh_b[pBaseCell].x) * invMean;
      let meanSky = clamp(wg_aux[pBaseCell].x * invMean, 0.0, 1.0);
      octOutVal = vec4f(clamp(meanRad, vec3f(0.0), vec3f(65000.0)), meanSky);
    }
    textureStore(gi_out_oct, octOutCoord, octOutVal);
  }

  // Save reduced local SH-L1 and solid-angle aux in lane 0 before reusing wg_sh_r/g/b & wg_aux
  // for Pass B env SH + near-range visibility V_probe_<0.35 reduction (0 B extra LDS, 0 extra barriers).
  let local_sh_r_sum = wg_sh_r[pBaseCell];
  let local_sh_g_sum = wg_sh_g[pBaseCell];
  let local_sh_b_sum = wg_sh_b[pBaseCell];
  let saved_aux = wg_aux[pBaseCell];
  workgroupBarrier();

  wg_sh_r[flatCell] = vec4f(myEnvRad.r * myEnvOmega, myEnvRad.r * myEnvDir);
  wg_sh_g[flatCell] = vec4f(myEnvRad.g * myEnvOmega, myEnvRad.g * myEnvDir);
  wg_sh_b[flatCell] = vec4f(myEnvRad.b * myEnvOmega, myEnvRad.b * myEnvDir);
  wg_aux[flatCell] = vec2f(myNearVisCos, myNearCosOmega);
  workgroupBarrier();

  // Pass B tree reduction: 0-frame directional SkyCloudField SH-L1 + cosine-weighted V_probe_<0.35.
  for (var stride = ${reduceStart}u; stride > 0u; stride >>= 1u) {
    if cellLid < stride {
      wg_sh_r[flatCell] += wg_sh_r[flatCell + stride];
      wg_sh_g[flatCell] += wg_sh_g[flatCell + stride];
      wg_sh_b[flatCell] += wg_sh_b[flatCell + stride];
      wg_aux[flatCell] += wg_aux[flatCell + stride];
    }
    workgroupBarrier();
  }

  if !inBounds {
    return;
  }

  if cellLid == 0u {
    let omegaSum = saved_aux.y;
    if probeValid && omegaSum > 1e-4 && hasProbeData {
      let hasCenterHist = wg_center_hist[pSlot] > 0.0;
      let effHist = select(0.5, wg_center_hist[pSlot], hasCenterHist);
      let isFreshIsolated = coplanarNbrs < 2u && effHist < 3.0;
      // Cap missing-solid-angle renormalization: <= 2.85x on coplanar walls, <= 1.57x on fresh isolated
      // edges, keeping skyVis unbiased so newly revealed whip borders never shift color temperature.
      let effOmegaRad = select(max(omegaSum, 2.2), max(omegaSum, 4.0), isFreshIsolated);
      let effOmegaSky = select(max(omegaSum, 2.2), max(omegaSum, 4.0), isFreshIsolated);
      let invOmega = 0.5 / effOmegaRad;
      let sh_r = local_sh_r_sum * invOmega;
      let sh_g = local_sh_g_sum * invOmega;
      let sh_b = local_sh_b_sum * invOmega;
      let env_r = wg_sh_r[pBaseCell] * invOmega;
      let env_g = wg_sh_g[pBaseCell] * invOmega;
      let env_b = wg_sh_b[pBaseCell] * invOmega;
      let skyVis = clamp(saved_aux.x / effOmegaSky, 0.0, 1.0);
      let nearCosDenom = wg_aux[pBaseCell].y;
      let probeNearVis = select(1.0, clamp(wg_aux[pBaseCell].x / nearCosDenom, 0.0, 1.0), nearCosDenom > 1e-4);
      let coverage = saturate(omegaSum / 6.28318530718);
      let maxHistory = f32(max(gi_probe_params.flags.w, 1u));
      let histNorm = saturate(effHist / maxHistory);
      let staleAtten = select(1.0, 0.5, wg_center_stale[pSlot] > 0.5);
      let isolatedAtten = select(1.0, 0.55, coplanarNbrs < 2u && effHist < 4.0);
      let nbrFillAtten = select(0.65, 1.0, hasCenterHist);
      let confidence = saturate(
        coverage * max(saturate(effHist / 3.0), 0.50) * staleAtten * isolatedAtten * nbrFillAtten
      );
      let reactivity = select(0.0, 0.5, gi_probe_params.flags.y != 0u);
      textureStore(gi_out_sh0, probeCoord, gi_probe_pack_sh0(sh_r, sh_g));
      textureStore(gi_out_sh1, probeCoord, gi_probe_pack_sh1(sh_b, skyVis, confidence, reactivity, histNorm));
      let envShIdx = centerIdx * 2u;
      if envShIdx + 1u < arrayLength(&gi_out_env_sh) {
        gi_out_env_sh[envShIdx] = gi_probe_pack_sh0(env_r, env_g);
        // Card H/M5 zero-VRAM transport: store V_probe_<0.35 in unused 4th scalar (reactivity slot).
        gi_out_env_sh[envShIdx + 1u] = gi_probe_pack_sh1(env_b, skyVis, confidence, probeNearVis, histNorm);
      }
      textureStore(gi_out_meta, probeCoord, wg_center_meta[pSlot]);
      ${
        worldFeedback
          ? `if !isFreshIsolated &&
        gi_probe_params.flags.x == 0u &&
        effHist >= 4.0 &&
        omegaSum >= 4.2 &&
        confidence >= 0.55 {
        let cPos = cGeom.positionDepth.xyz;
        let cN = cGeom.normalValid.xyz;
        let distance = length(cPos - gi_surface_cache_world.referenceCamera.xyz);
        let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
        let lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
        let axis = gi_surface_cache_axis(cN);
        let slot = gi_surface_cache_find_ready_readonly_at_lod(cPos, axis, lod);
        if slot >= 0 {
          let cellGeom = gi_surface_cache_read_geometry(u32(slot));
          let cellSize = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
          let deltaCell = cellGeom.position - cPos;
          // View-independent coplanarity & cell-footprint proximity guard (works on both static and
          // moving cameras; FEEDBACK_BIT atomicOr guarantees at most 1 probe writes each cell per frame).
          if dot(cellGeom.normal, cN) >= 0.80 &&
            abs(dot(deltaCell, cN)) <= 0.35 * cellSize &&
            dot(deltaCell, deltaCell) <= (0.85 * cellSize) * (0.85 * cellSize) {
            let normScale = (6.28318530718 / max(omegaSum, 4.2)) * invCurScale;
            gi_surface_cache_apply_sh2_feedback(
              u32(slot),
              local_sh_r_sum + wg_sh_r[pBaseCell],
              local_sh_g_sum + wg_sh_g[pBaseCell],
              local_sh_b_sum + wg_sh_b[pBaseCell],
              wg_sh2_r[pBaseCell],
              wg_sh2_g[pBaseCell],
              wg_sh2_b[pBaseCell],
              wg_sh2_c[pBaseCell],
              normScale,
              confidence
            );
          }
        }
      }`
          : ""
      }
    } else {
      textureStore(gi_out_sh0, probeCoord, vec4u(0u));
      textureStore(gi_out_sh1, probeCoord, vec4u(0u));
      let envShIdx = centerIdx * 2u;
      if envShIdx + 1u < arrayLength(&gi_out_env_sh) {
        gi_out_env_sh[envShIdx] = vec4u(0u);
        gi_out_env_sh[envShIdx + 1u] = vec4u(0u);
      }
      // Preserve geometry meta (a=1) for valid surface probes even if Frame-1 rays returned Unknown,
      // signaling missing radiance via confidence=0 so wide À-Trous disocclusion passes can heal them
      // from coplanar converged peers instead of dropping to unoccluded blue sky IBL on fast whips.
      textureStore(gi_out_meta, probeCoord, select(vec4f(wg_center_meta[pSlot].xyz, 0.0), wg_center_meta[pSlot], probeValid));
    }
  }
}
`;
}

/** Pass 3C / 3D / 3E / 3F: Multi-Scale Coplanar Probe-Space SH-L1 À-Trous Filter (120x68 probes, ~0.02 ms/pass).
 * - step 1 & step 2 (maxGateAge == 0): monotonic B3-spline/Gaussian filter on all probes.
 * - step 4 & step 8 (maxGateAge > 0): strictly history-gated disocclusion scales (0% blur pass-through
 *   on converged probes, expanding to +-240 px strictly inside the coplanar wall barrier on Frame 1 whips). */
export function giScreenProbeShSpatialWgsl(step: number, maxGateAge = 0, envBufferIn = false): string {
  const stepI = Math.max(1, Math.floor(step));
  const gateAgeF = Math.max(0, Math.floor(maxGateAge));
  const isWideDisocc = gateAgeF > 0;
  const loadSh0 = (c: string) =>
    envBufferIn
      ? `gi_in_env_sh[(u32((${c}).y) * gridU.x + u32((${c}).x)) * 2u]`
      : `textureLoad(gi_in_sh0, ${c}, 0)`;
  const loadSh1 = (c: string) =>
    envBufferIn
      ? `gi_in_env_sh[(u32((${c}).y) * gridU.x + u32((${c}).x)) * 2u + 1u]`
      : `textureLoad(gi_in_sh1, ${c}, 0)`;
  return /* wgsl */ `
${SHARED_STRUCTS_WGSL}

@group(0) @binding(0) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(1) var<storage, read> gi_probe_geometry: array<GiScreenProbeGeometry>;
${
  envBufferIn
    ? `@group(0) @binding(2) var<storage, read> gi_in_env_sh: array<vec4u>;`
    : `@group(0) @binding(2) var gi_in_sh0: texture_2d<u32>;
@group(0) @binding(3) var gi_in_sh1: texture_2d<u32>;`
}
@group(0) @binding(4) var gi_in_meta: texture_2d<f32>;
@group(0) @binding(5) var gi_out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(6) var gi_out_sh1: texture_storage_2d<rgba32uint, write>;

fn gi_probe_coplanar_ok(coord: vec2i, grid: vec2i, cPos: vec3f, cN: vec3f, cDepth: f32, maxPlane: f32) -> f32 {
  if any(coord < vec2i(0)) || any(coord >= grid) {
    return 0.0;
  }
  let m = textureLoad(gi_in_meta, coord, 0);
  if m.a <= 0.0 || m.b <= 0.0 {
    return 0.0;
  }
  let idx = u32(coord.y) * u32(grid.x) + u32(coord.x);
  let g = gi_probe_geometry[idx];
  if g.normalValid.w <= 0.5 {
    return 0.0;
  }
  let nDot = dot(g.normalValid.xyz, cN);
  if nDot < 0.90 {
    return 0.0;
  }
  let relD = abs(m.b - cDepth) / max(cDepth, 0.1);
  if relD > 0.32 {
    return 0.0;
  }
  let deltaP = g.positionDepth.xyz - cPos;
  let worldDist = length(deltaP);
  if worldDist > ${isWideDisocc ? "max(2.8, cDepth * 0.65)" : "max(1.2, cDepth * 0.40)"} {
    return 0.0;
  }
  let planeDist = abs(dot(deltaP, cN));
  if planeDist > maxPlane {
    return 0.0;
  }
  return exp(-planeDist / max(maxPlane * 0.5, 1e-3)) * pow(nDot, 8.0);
}

@compute @workgroup_size(8, 8)
fn gi_screen_probe_sh_spatial(@builtin(global_invocation_id) id: vec3u) {
  let gridU = gi_probe_params.dims.zw;
  if any(id.xy >= gridU) {
    return;
  }
  let grid = vec2i(gridU);
  let center = vec2i(id.xy);
  let cMeta = textureLoad(gi_in_meta, center, 0);
  let cRaw0 = ${loadSh0("center")};
  let cRaw1 = ${loadSh1("center")};
  if !(cMeta.a > 0.0 && cMeta.b > 0.0) {
    textureStore(gi_out_sh0, center, cRaw0);
    textureStore(gi_out_sh1, center, cRaw1);
    return;
  }
  let cIdx = id.y * gridU.x + id.x;
  let cGeom = gi_probe_geometry[cIdx];
  if cGeom.normalValid.w <= 0.5 {
    textureStore(gi_out_sh0, center, cRaw0);
    textureStore(gi_out_sh1, center, cRaw1);
    return;
  }
  let cSc = unpack2x16float(cRaw1.z);
  let cHasOwn = cSc.y > 1e-4;

  let cPos = cGeom.positionDepth.xyz;
  let cN = cGeom.normalValid.xyz;
  let cDepth = cMeta.b;
  let maxPlane = max(0.04, cDepth * 0.02);
  let cRh = unpack2x16float(cRaw1.w);
  let maxHistory = f32(max(gi_probe_params.flags.w, 1u));
  let cAge = select(0.0, cRh.y * maxHistory, cHasOwn);
  ${
    isWideDisocc
      ? stepI === 4
        ? `// Step-4 coplanar probe-space smooth (strict midpoint barriers m=1..3 prevent any corner/thin-wall bleed):
  // full strength on freshly disoccluded walls (cAge < ${gateAgeF}); retain the 0.35 steady-state floor only
  // for low-spp performance mode (spp <= 8), while high-spp quality mode (spp >= 16) passes through once
  // converged so +-64 px blur never smears localized caustics, contact bounce, or wall-shadow boundaries.
  let isLowSpp = gi_probe_params.cfg.y <= 8u;
  if !isLowSpp && cHasOwn && cAge >= ${gateAgeF}.0 {
    textureStore(gi_out_sh0, center, cRaw0);
    textureStore(gi_out_sh1, center, cRaw1);
    return;
  }
  let steadyFloor = select(0.0, 0.35, isLowSpp);
  let disoccGate = select(1.0, max(saturate((${gateAgeF}.0 - cAge) * (1.0 / ${Math.max(1, gateAgeF - 1)}.0)), steadyFloor), cHasOwn);`
        : `// Wide disocclusion scale (step ${stepI}): strict pass-through once probe age reaches ${gateAgeF} frames.
  if cHasOwn && cAge >= ${gateAgeF}.0 {
    textureStore(gi_out_sh0, center, cRaw0);
    textureStore(gi_out_sh1, center, cRaw1);
    return;
  }
  let disoccGate = select(1.0, saturate((${gateAgeF}.0 - cAge) * (1.0 / ${Math.max(1, gateAgeF - 1)}.0)), cHasOwn);`
      : `let disoccBoost = select(1.0, saturate((8.0 - cAge) * (1.0 / 7.0)), cHasOwn);`
  }

  let cW = select(0.0, max(cSc.y, 0.15), cHasOwn);
  var sh_r = select(vec4f(0.0), vec4f(unpack2x16float(cRaw0.x), unpack2x16float(cRaw0.y)) * cW, cHasOwn);
  var sh_g = select(vec4f(0.0), vec4f(unpack2x16float(cRaw0.z), unpack2x16float(cRaw0.w)) * cW, cHasOwn);
  var sh_b = select(vec4f(0.0), vec4f(unpack2x16float(cRaw1.x), unpack2x16float(cRaw1.y)) * cW, cHasOwn);
  var skyAcc = select(0.0, cSc.x * cW, cHasOwn);
  var confAcc = select(0.0, cSc.y * cW, cHasOwn);
  var totalW = cW;
  var tapCnt = select(0u, 1u, cHasOwn);
  let cUnweightedR = select(vec4f(0.0), vec4f(unpack2x16float(cRaw0.x), unpack2x16float(cRaw0.y)), cHasOwn);
  let cUnweightedG = select(vec4f(0.0), vec4f(unpack2x16float(cRaw0.z), unpack2x16float(cRaw0.w)), cHasOwn);
  let cUnweightedB = select(vec4f(0.0), vec4f(unpack2x16float(cRaw1.x), unpack2x16float(cRaw1.y)), cHasOwn);
  var maxTapLum = select(0.0, dot(max(vec3f(cUnweightedR.x, cUnweightedG.x, cUnweightedB.x), vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)), cHasOwn);
  var maxTapR = cUnweightedR;
  var maxTapG = cUnweightedG;
  var maxTapB = cUnweightedB;
  var maxTapSky = select(0.0, cSc.x, cHasOwn);
  var maxTapConf = select(0.0, cSc.y, cHasOwn);
  var maxTapW = cW;

  let stepI = ${stepI};
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      if dx == 0 && dy == 0 {
        continue;
      }
      // Midpoint coplanarity barrier: rejects jumping over thin walls, pillars, or doorways.
      var pathClear = true;
      for (var m = 1; m < stepI; m++) {
        let midCoord = center + vec2i(dx * m, dy * m);
        if gi_probe_coplanar_ok(midCoord, grid, cPos, cN, cDepth, maxPlane) <= 1e-4 {
          pathClear = false;
          break;
        }
      }
      if !pathClear {
        continue;
      }
      let nCoord = center + vec2i(dx * stepI, dy * stepI);
      let geoW = gi_probe_coplanar_ok(nCoord, grid, cPos, cN, cDepth, maxPlane);
      if geoW <= 1e-4 {
        continue;
      }
      let r1 = ${loadSh1("nCoord")};
      let sc = unpack2x16float(r1.z);
      if sc.y <= 1e-4 {
        continue;
      }
      let r0 = ${loadSh0("nCoord")};
      let nGeom = gi_probe_geometry[u32(nCoord.y) * gridU.x + u32(nCoord.x)];
      let dn = cN - nGeom.normalValid.xyz;
      let nrRaw = vec4f(unpack2x16float(r0.x), unpack2x16float(r0.y));
      let ngRaw = vec4f(unpack2x16float(r0.z), unpack2x16float(r0.w));
      let nbRaw = vec4f(unpack2x16float(r1.x), unpack2x16float(r1.y));
      // Card H/M5 V3 hemispherical-window dipole transport across curved-surface À-Trous peers
      // (flat wall: dn == 0 -> exact 0 change; curved sphere white furnace: preserves exact 1.000 L1).
      let nr = vec4f(nrRaw.x, nrRaw.yzw + (0.5 * nrRaw.x) * dn);
      let ng = vec4f(ngRaw.x, ngRaw.yzw + (0.5 * ngRaw.x) * dn);
      let nb = vec4f(nbRaw.x, nbRaw.yzw + (0.5 * nbRaw.x) * dn);
      let nRh = unpack2x16float(r1.w);
      let nAge = nRh.y * maxHistory;
      // Prefer already-converged coplanar peers when filling freshly disoccluded walls,
      // and shield converged walls from noisy age-1 whipped border probes.
      let ageW = select(
        0.20 + 0.80 * saturate(nAge * 0.25),
        1.0 + saturate(nAge * (1.0 / 8.0)) * 3.0,
        cAge < 8.0
      );
      ${
        isWideDisocc
          ? `let axisW = 0.85 * disoccGate;
      let diagW = 0.60 * disoccGate;`
          : stepI === 2
            ? `let isHighSpp = gi_probe_params.cfg.y >= 16u;
      let axisW = mix(select(0.50, 0.20, isHighSpp), 0.85, disoccBoost);
      let diagW = mix(select(0.25, 0.08, isHighSpp), 0.60, disoccBoost);`
            : `let axisW = mix(0.50, 0.85, disoccBoost);
      let diagW = mix(0.25, 0.60, disoccBoost);`
      }
      // Symmetric geometry-only sky-visibility edge-stopper (w(i,j) == w(j,i), == 1.0 in White Furnace &
      // uniform flat walls, == 1.0 during disocclusion): prevents open-sky caustic probes from bleeding
      // across shadow/overhang visibility boundaries into occluded under-wall or under-sphere shadows.
      let skyVisW = select(1.0, exp(-abs(sc.x - cSc.x) * 2.5), cHasOwn && cAge >= 4.0 && nAge >= 4.0);
      let spatialW = select(diagW, axisW, dx == 0 || dy == 0);
      let w = spatialW * geoW * skyVisW * max(sc.y, 0.05) * ageW;
      let nLum = dot(max(vec3f(nr.x, ng.x, nb.x), vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
      if nLum > maxTapLum {
        maxTapLum = nLum;
        maxTapR = nr;
        maxTapG = ng;
        maxTapB = nb;
        maxTapSky = sc.x;
        maxTapConf = sc.y;
        maxTapW = w;
      }
      sh_r += nr * w;
      sh_g += ng * w;
      sh_b += nb * w;
      skyAcc += sc.x * w;
      confAcc += sc.y * w;
      totalW += w;
      tapCnt += 1u;
    }
  }

  // Card E H31: asymmetric brightest-tap outlier rejection biases bright variance regions downward;
  // off by default for unbiased expectation conservation, prevDims.w bit 256 (revert.gi-h31-bias) restores it.
  if (gi_probe_params.prevDims.w & 256u) != 0u && tapCnt >= 4u && totalW > maxTapW + 1e-4 {
    let curScale = gi_probe_scale_cur(gi_probe_params.exposureScale);
    let remW = totalW - maxTapW;
    let remR = max(sh_r.x - maxTapR.x * maxTapW, 0.0);
    let remG = max(sh_g.x - maxTapG.x * maxTapW, 0.0);
    let remB = max(sh_b.x - maxTapB.x * maxTapW, 0.0);
    let remMeanLum = dot(vec3f(remR, remG, remB), vec3f(0.2126, 0.7152, 0.0722)) / remW;
    let outlierRatio = select(8.0, 5.0, cAge < 4.0);
    let capLum = remMeanLum * outlierRatio + 0.005 * curScale;
    if maxTapLum > capLum {
      if (gi_probe_params.prevDims.w & 16u) != 0u {
        // Continuous C0 soft-clamp to capLum instead of discontinuous full-tap deletion (which dropped an 8.01x
        // sunlit-border probe to 1.0x and biased atrium / floor dark in proportion to temporal variance; H31/H32).
        let excess = 1.0 - capLum / max(maxTapLum, 1e-5);
        sh_r -= maxTapR * (maxTapW * excess);
        sh_g -= maxTapG * (maxTapW * excess);
        sh_b -= maxTapB * (maxTapW * excess);
      } else {
        sh_r -= maxTapR * maxTapW;
        sh_g -= maxTapG * maxTapW;
        sh_b -= maxTapB * maxTapW;
        skyAcc -= maxTapSky * maxTapW;
        confAcc -= maxTapConf * maxTapW;
        totalW = remW;
      }
    }
  }

  if totalW <= 1e-5 {
    textureStore(gi_out_sh0, center, vec4u(0u));
    textureStore(gi_out_sh1, center, vec4u(0u));
    return;
  }
  let inv = 1.0 / totalW;
  let outConf = select(max(confAcc * inv * 0.75, 0.25), confAcc * inv, cHasOwn);
  let outReact = select(0.35, cRh.x, cHasOwn);
  let outHistNorm = select(0.0, cRh.y, cHasOwn);
  textureStore(gi_out_sh0, center, gi_probe_pack_sh0(sh_r * inv, sh_g * inv));
  textureStore(gi_out_sh1, center, gi_probe_pack_sh1(sh_b * inv, skyAcc * inv, outConf, outReact, outHistNorm));
}
`;
}

/** Pass 5 (Wave 3): 1-Pass Zero-V5-Decode Edge Stabilizer (16x16 WG = 256 threads, 14x14 interior,
 * 10,240 B LDS <= 16 KiB Core). Replaces retired World Brick SH-L1 + 3-Pass SVGF Pixel Denoiser.
 *
 * Adapted from AMD GPUOpen Capsaicin GI-1.0 (`914b9159`, MIT) disocclusion-only spatial polish:
 *   1) O(1) UnifiedDepthPyramid (`rg32float` minZ/maxZ) sky & flat-cell fast path;
 *   2) C1 3x3 tangent-plane screen-probe gather + read-only `SurfaceCache` `gi_world_irradiance`
 *      disocclusion anchor (0 atomics, 0.25-0.50 m near-field);
 *   3) Short-window temporal reprojection directly against previous Anchor A6 `outSh0/1/Meta`;
 *   4) In-LDS 3x3 bilateral polish gated strictly by `polishW = saturate((6.0 - outHist) / 5.0)`
 *      so converged pixels (`outHist >= 6`) accumulate zero multi-frame blur while newly
 *      disoccluded edges heal in 1 frame with zero 16x16 blocky leaks. */
export function giEdgeStabilizeWgsl(): string {
  return /* wgsl */ `
${GI_VIEW_GBUF_READER_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${SHARED_STRUCTS_WGSL}

struct GiPixelDenoiseParams {
  dims: vec4u,       // x=internalW, y=internalH, z=probeW, w=probeH
  pixelGrid: vec4u,  // x=pixelW, y=pixelH, z=div, w=probeTile
  flags: vec4u,      // x=resetHistory, y=lightingResponse, z=maxPixelHist, w=frameIndex
  prevGrid: vec4u,   // x=prevPixelW, y=prevPixelH, z=hasDepthPyramid, w=revertMask
  prevViewProjection: mat4x4f,
  exposureScale: vec4f, // x=curPreExposure, y=prevPreExposure, z=0, w=0
}

@group(2) @binding(0) var<uniform> gi_px_params: GiPixelDenoiseParams;
@group(2) @binding(1) var gi_probe_sh0: texture_2d<u32>;
@group(2) @binding(2) var gi_probe_sh1: texture_2d<u32>;
@group(2) @binding(3) var gi_probe_meta: texture_2d<f32>;
@group(2) @binding(4) var gi_prev_out_sh0: texture_2d<u32>;
@group(2) @binding(5) var gi_prev_out_sh1: texture_2d<u32>;
@group(2) @binding(6) var gi_prev_out_meta: texture_2d<f32>;
@group(2) @binding(7) var gi_depth_pyramid: texture_2d<f32>;
@group(2) @binding(8) var gi_out_sh0: texture_storage_2d<rgba32uint, write>;
@group(2) @binding(9) var gi_out_sh1: texture_storage_2d<rgba32uint, write>;
@group(2) @binding(10) var gi_out_meta: texture_storage_2d<rgba16float, write>;

// 256 threads * (16 + 16 + 8) B = 10,240 B + 4x4 probe tile cache (16 * 80 B = 1,280 B) = 11,520 B <= 16 KiB Core.
var<workgroup> wg_sh0: array<vec4u, 256>;
var<workgroup> wg_sh1: array<vec4u, 256>;
var<workgroup> wg_meta: array<vec2u, 256>;
var<workgroup> wg_p_meta: array<vec4f, 16>;
var<workgroup> wg_p_sh0: array<vec4u, 16>;
var<workgroup> wg_p_sh1: array<vec4u, 16>;
var<workgroup> wg_p_pos_fx: array<vec4f, 16>;
var<workgroup> wg_p_norm_fy: array<vec4f, 16>;

fn gi_edge_axis(n: vec3f) -> u32 {
  let a = abs(n);
  if a.x >= a.y && a.x >= a.z { return select(1u, 0u, n.x >= 0.0); }
  if a.y >= a.z { return select(3u, 2u, n.y >= 0.0); }
  return select(5u, 4u, n.z >= 0.0);
}

fn gi_px_probe_full_px(probeTile: vec2i, pm: vec4f, tileU: u32, ext: vec2u) -> vec2f {
  let subCode = u32(max(i32(round(pm.a)) - 1, 0));
  let subPx = vec2u(subCode & 15u, (subCode >> 4u) & 15u);
  let pPx = min(vec2u(max(probeTile, vec2i(0))) * tileU + subPx, max(ext, vec2u(1u)) - vec2u(1u));
  return vec2f(pPx) + vec2f(0.5);
}

fn gi_px_reconstruct_probe_world_pos(pFullCenter: vec2f, pViewDepth: f32, ext: vec2u) -> vec3f {
  let uv = pFullCenter / max(vec2f(ext), vec2f(1.0));
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let h = gi_view_camera.projection_matrix_inverse * vec4f(ndc, 0.5, 1.0);
  let scale = pViewDepth / max(-h.z, 1e-6);
  let viewPos = vec3f(h.x * scale, h.y * scale, -pViewDepth);
  return (gi_view_camera.view_matrix_inverse * vec4f(viewPos, 1.0)).xyz;
}

@compute @workgroup_size(16, 16)
fn gi_edge_stabilize(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let pxGrid = gi_px_params.pixelGrid.xy;
  let pxGridI = vec2i(pxGrid);
  let outCoord = vec2i(wgId.xy * 16u + localId.xy);
  let inBounds = all(outCoord >= vec2i(0)) && all(outCoord < pxGridI);

  let curScale = gi_probe_scale_cur(gi_px_params.exposureScale);
  let invCurScale = 1.0 / curScale;
  let ext = gi_px_params.dims.xy;
  let div = max(gi_px_params.pixelGrid.z, 1u);
  let maxHist = f32(max(gi_px_params.flags.z, 1u));
  let probeGridU = gi_px_params.dims.zw;
  let probeGrid = vec2i(probeGridU);
  let tileU = max(gi_px_params.pixelGrid.w, 1u);
  let useProbeLds = (div * 16u) <= (tileU * 2u);
  let wgProbeBase = vec2i((wgId.xy * (16u * div)) / tileU) - vec2i(1);

  // Cooperatively preload 4x4 screen probes into LDS (144x fewer textureLoads & matrix multiplies!).
  if useProbeLds && lid < 16u {
    let at = wgProbeBase + vec2i(i32(lid & 3u), i32(lid >> 2u));
    var pm = vec4f(0.0);
    var raw0 = vec4u(0u);
    var raw1 = vec4u(0u);
    var posFx = vec4f(0.0);
    var normFy = vec4f(0.0, 1.0, 0.0, 0.0);
    if all(at >= vec2i(0)) && all(at < probeGrid) {
      pm = textureLoad(gi_probe_meta, at, 0);
      if pm.a > 0.0 && pm.b > 0.0 {
        raw1 = textureLoad(gi_probe_sh1, at, 0);
        if unpack2x16float(raw1.z).y > 1e-4 {
          raw0 = textureLoad(gi_probe_sh0, at, 0);
          let pfc = gi_px_probe_full_px(at, pm, tileU, ext);
          let pwp = gi_px_reconstruct_probe_world_pos(pfc, pm.b, ext);
          let pn = gi_probe_oct_decode(pm.xy);
          posFx = vec4f(pwp, pfc.x);
          normFy = vec4f(pn, pfc.y);
        } else {
          pm.a = 0.0;
        }
      }
    }
    wg_p_meta[lid] = pm;
    wg_p_sh0[lid] = raw0;
    wg_p_sh1[lid] = raw1;
    wg_p_pos_fx[lid] = posFx;
    wg_p_norm_fy[lid] = normFy;
  }
  workgroupBarrier();

  // Default invalid sentinel in LDS for OOB/sky lanes.
  wg_sh0[lid] = vec4u(0u);
  wg_sh1[lid] = vec4u(0u);
  wg_meta[lid] = vec2u(0u);

  var hasValidReceiver = false;
  var receiver: GiViewReceiver;
  var outOct = vec2f(0.0);
  var outViewDepth = 0.0;

  if inBounds {
    let cellU = vec2u(outCoord);
    var skipSky = false;
    var flatCell = false;

    // Stage 0: O(1) UnifiedDepthPyramid (rg32float: .r = minReverseZ, .g = maxReverseZ) fast path.
    if gi_px_params.prevGrid.z != 0u && div >= 2u {
      let maxMip = max(i32(textureNumLevels(gi_depth_pyramid)) - 1, 0);
      let pyrMip = min(select(0, 1, div >= 4u), maxMip);
      let pyrDims = vec2i(textureDimensions(gi_depth_pyramid, pyrMip));
      let pyrCoord = clamp(outCoord, vec2i(0), max(pyrDims - vec2i(1), vec2i(0)));
      let mm = textureLoad(gi_depth_pyramid, pyrCoord, pyrMip).xy;
      if mm.y <= 0.0 {
        skipSky = true;
      } else if mm.x > 0.0 && (mm.y - mm.x) <= mm.y * 0.02 {
        flatCell = true;
      }
    }

    if !skipSky {
      if div >= 2u {
        let basePx = cellU * div;
        let q0 = (div - 2u) / 2u;
        let p0 = min(basePx + vec2u(q0, q0), ext - vec2u(1u));
        // Depth-continuous 90-degree corners have (mm.y - mm.x) <= 2% yet jump normals by 90 deg:
        // verify opposing cell corner shares the same geometry normal before taking the 1-tap shortcut.
        if flatCell {
          let pEnd = min(basePx + vec2u(div - 1u, div - 1u), ext - vec2u(1u));
          let kStart = gi_view_fast_key(p0);
          let kEnd = gi_view_fast_key(pEnd);
          let cornerNormalSame = kStart.y != 0xffffffffu && kStart.y == kEnd.y;
          if !cornerNormalSame {
            let nStart = select(vec3f(0.0), deferred_unpack_oct8(kStart.y), kStart.y != 0xffffffffu);
            let nEnd = select(vec3f(0.0), deferred_unpack_oct8(kEnd.y), kEnd.y != 0xffffffffu);
            if dot(nStart, nEnd) < 0.92 {
              flatCell = false;
            }
          }
        }
        if flatCell {
          receiver = gi_view_read_winner(p0);
        } else {
          let q1 = q0 + 1u;
          let p1 = min(basePx + vec2u(q1, q0), ext - vec2u(1u));
          let p2 = min(basePx + vec2u(q0, q1), ext - vec2u(1u));
          let p3 = min(basePx + vec2u(q1, q1), ext - vec2u(1u));
          let k0 = gi_view_fast_key(p0);
          let k1 = gi_view_fast_key(p1);
          let k2 = gi_view_fast_key(p2);
          let k3 = gi_view_fast_key(p3);
          let d0 = textureLoad(gi_view_depth, vec2i(p0), 0);
          let d1 = textureLoad(gi_view_depth, vec2i(p1), 0);
          let d2 = textureLoad(gi_view_depth, vec2i(p2), 0);
          let d3 = textureLoad(gi_view_depth, vec2i(p3), 0);
          let sameKey = k0.x != 0xffffffffu && k0.y != 0xffffffffu && all(k0 == k1) && all(k0 == k2) && all(k0 == k3);
          let sameDepth = d0 > 0.0 && abs(d1 - d0) <= d0 * 0.02 && abs(d2 - d0) <= d0 * 0.02 && abs(d3 - d0) <= d0 * 0.02;
          if sameKey && sameDepth {
            receiver = gi_view_read_winner(p0);
          } else {
            let pArr = array<vec2u, 4>(p0, p1, p2, p3);
            var rArr: array<GiViewReceiver, 4>;
            var nArr: array<vec3f, 4>;
            for (var m = 0u; m < 4u; m++) {
              rArr[m] = gi_view_read_winner(pArr[m]);
              if rArr[m].positionDepth.w > 0.0 {
                nArr[m] = normalize(rArr[m].normalPlane.xyz);
              }
            }
            var bestIdx = 0u;
            var bestSup = 0u;
            var bestDepth = 1e30;
            var bestAxis = 7u;
            for (var i = 0u; i < 4u; i++) {
              if !(rArr[i].positionDepth.w > 0.0) { continue; }
              let di = rArr[i].positionDepth.w;
              let pi = rArr[i].positionDepth.xyz;
              var sup = 0u;
              for (var j = 0u; j < 4u; j++) {
                if !(rArr[j].positionDepth.w > 0.0) { continue; }
                let rel = abs(rArr[j].positionDepth.w - di) / max(di, 0.1);
                let pDist = abs(dot(rArr[j].positionDepth.xyz - pi, nArr[i]));
                if rel <= 0.06 && dot(nArr[j], nArr[i]) >= 0.88 && pDist <= max(0.04, di * 0.015) {
                  sup += 1u;
                }
              }
              let ax = gi_edge_axis(nArr[i]);
              let depthGap = abs(di - bestDepth) > 0.02 * min(di, bestDepth);
              let tieWin = select(ax < bestAxis, di < bestDepth, depthGap);
              if sup > bestSup || (sup == bestSup && tieWin) {
                bestSup = sup;
                bestDepth = di;
                bestAxis = ax;
                bestIdx = i;
              }
            }
            if bestSup > 0u {
              receiver = rArr[bestIdx];
            }
          }
        }
      } else {
        receiver = gi_view_read_winner(min(cellU, ext - vec2u(1u)));
      }
    }

    if receiver.positionDepth.w > 0.0 {
      hasValidReceiver = true;
      let fullPx = receiver.pixel;
      let fullCenter = vec2f(fullPx) + vec2f(0.5);
      let worldPos = receiver.positionDepth.xyz;
      let viewDepth = receiver.positionDepth.w;
      let geoN = normalize(receiver.normalPlane.xyz);
      outOct = gi_probe_oct_encode(geoN);
      outViewDepth = viewDepth;

      // Stage 1: C1 3x3 3D tangent-plane gather over 16x16 Screen Probes + quadratic-outlier-immune relief backup.
      let tileF = f32(tileU);
      let pCenter = clamp(vec2i(fullPx / tileU), vec2i(0), probeGrid - vec2i(1));
      let maxPlane = max(0.06, viewDepth * 0.022);

      var cur_r = vec4f(0.0);
      var cur_g = vec4f(0.0);
      var cur_b = vec4f(0.0);
      var curSky = 0.0;
      var curConf = 0.0;
      var curHistNorm = 0.0;
      var curW = 0.0;

      var lumSum = 0.0;
      var lumSqSum = 0.0;
      var minTapL = 1e30;
      var maxTapL = 0.0;
      var statCnt = 0u;

      var relDc = vec3f(0.0);
      var relSky = 0.0;
      var relConf = 0.0;
      var relW = 0.0;

      var rimDc = vec3f(0.0);
      var rimSky = 0.0;
      var rimConf = 0.0;
      var rimW = 0.0;

      for (var dy = -1; dy <= 1; dy++) {
        for (var dx = -1; dx <= 1; dx++) {
          let at = pCenter + vec2i(dx, dy);
          if any(at < vec2i(0)) || any(at >= probeGrid) { continue; }
          let lxy = at - wgProbeBase;
          let inProbeLds = useProbeLds && all(lxy >= vec2i(0)) && all(lxy < vec2i(4));
          var pm = vec4f(0.0);
          var raw0 = vec4u(0u);
          var raw1 = vec4u(0u);
          var pFullCenter = vec2f(0.0);
          var pWorldPos = vec3f(0.0);
          var pN = vec3f(0.0, 1.0, 0.0);
          var skyConf = vec2f(0.0);
          var relD = 0.0;
          var absDeltaPx = vec2f(0.0);
          var wRelSpat = 0.0;
          if inProbeLds {
            let pSlot = u32(lxy.y) * 4u + u32(lxy.x);
            pm = wg_p_meta[pSlot];
            if pm.a <= 0.0 || pm.b <= 0.0 { continue; }
            relD = abs(pm.b - viewDepth) / max(viewDepth, 0.1);
            if relD >= 0.18 { continue; }
            let posFx = wg_p_pos_fx[pSlot];
            let normFy = wg_p_norm_fy[pSlot];
            pFullCenter = vec2f(posFx.w, normFy.w);
            absDeltaPx = abs(pFullCenter - fullCenter);
            let dRel = absDeltaPx * (1.0 / (tileF * 1.95));
            if any(dRel >= vec2f(1.0)) { continue; }
            let tr2 = vec2f(1.0) - dRel;
            let sr2 = tr2 * tr2 * (vec2f(3.0) - 2.0 * tr2);
            wRelSpat = sr2.x * sr2.y;
            raw0 = wg_p_sh0[pSlot];
            raw1 = wg_p_sh1[pSlot];
            skyConf = unpack2x16float(raw1.z);
            pWorldPos = posFx.xyz;
            pN = normFy.xyz;
          } else {
            pm = textureLoad(gi_probe_meta, at, 0);
            if pm.a <= 0.0 || pm.b <= 0.0 { continue; }
            relD = abs(pm.b - viewDepth) / max(viewDepth, 0.1);
            if relD >= 0.18 { continue; }
            pFullCenter = gi_px_probe_full_px(at, pm, tileU, ext);
            absDeltaPx = abs(pFullCenter - fullCenter);
            let dRel = absDeltaPx * (1.0 / (tileF * 1.95));
            if any(dRel >= vec2f(1.0)) { continue; }
            let tr2 = vec2f(1.0) - dRel;
            let sr2 = tr2 * tr2 * (vec2f(3.0) - 2.0 * tr2);
            wRelSpat = sr2.x * sr2.y;
            raw1 = textureLoad(gi_probe_sh1, at, 0);
            skyConf = unpack2x16float(raw1.z);
            if skyConf.y <= 1e-4 { continue; }
            raw0 = textureLoad(gi_probe_sh0, at, 0);
            pN = gi_probe_oct_decode(pm.xy);
            pWorldPos = gi_px_reconstruct_probe_world_pos(pFullCenter, pm.b, ext);
          }
          let pr = vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y));
          let pg = vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w));
          let pb = vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y));
          let nDot = dot(pN, geoN);
          let deltaP = pWorldPos - worldPos;
          let planeDist = max(abs(dot(deltaP, geoN)), abs(dot(deltaP, pN)));

          // Co-depth relief gather (unbiased geometry-only weight, no quadratic inv-luminance dark bias)
          // and emergency same-object-depth perpendicular rim fallback for <16 px lintels/bevels/slits.
          if relD < 0.14 {
            let pDc = max(vec3f(pr.x, pg.x, pb.x), vec3f(0.0));
            let wRelD = smoothstep(0.14, 0.01, relD) * exp(-relD * 12.0);
            if nDot > 0.35 {
              let tRelN = saturate((nDot - 0.35) * (1.0 / 0.65));
              let wRelN = tRelN * tRelN;
              let wRelPlane = exp(-planeDist / max(maxPlane * 2.5, 0.12));
              let rw = wRelSpat * wRelD * wRelN * wRelPlane * max(skyConf.y, 0.05);
              relDc += pDc * rw;
              relSky += skyConf.x * (0.5 * rw);
              relConf += skyConf.y * rw;
              relW += rw;
            } else if nDot > -0.25 && planeDist <= max(0.35, viewDepth * 0.06) {
              let wRimPlane = exp(-planeDist / max(maxPlane * 4.0, 0.20));
              let rmw = wRelSpat * wRelD * wRimPlane * max(skyConf.y, 0.05);
              rimDc += pDc * rmw;
              rimSky += skyConf.x * (0.35 * rmw);
              rimConf += skyConf.y * rmw;
              rimW += rmw;
            }
          }

          let dTile = absDeltaPx * (1.0 / (tileF * 1.32));
          if any(dTile >= vec2f(1.0)) || nDot <= 0.60 || relD >= 0.14 { continue; }
          if planeDist >= maxPlane { continue; }
          let t2 = vec2f(1.0) - dTile;
          let s2 = t2 * t2 * (vec2f(3.0) - 2.0 * t2);
          let wSpat = s2.x * s2.y;
          let wPlane = smoothstep(maxPlane, maxPlane * 0.15, planeDist);
          let wDepth = smoothstep(0.14, 0.015, relD);
          let tNorm = saturate((nDot - 0.60) * 2.5);
          let wNorm = tNorm * tNorm * tNorm;
          let geoQ = wSpat * wPlane * wDepth * wNorm;
          let w = geoQ * max(skyConf.y, 0.05);
          if w <= 1e-6 { continue; }

          let probeRh = unpack2x16float(raw1.w);
          // Card H/M5 V3 exact first-order hemispherical-window dipole transport:
          // shifts the isotropic hemisphere carrier from neighbor normal pN to receiver geoN.
          // Flat wall (geoN == pN): exact 0 delta; curved sphere white furnace: exact 1.000 * L0.
          let dn = geoN - pN;
          cur_r += vec4f(pr.x, pr.yzw + (0.5 * pr.x) * dn) * w;
          cur_g += vec4f(pg.x, pg.yzw + (0.5 * pg.x) * dn) * w;
          cur_b += vec4f(pb.x, pb.yzw + (0.5 * pb.x) * dn) * w;
          curSky += skyConf.x * w;
          curConf += skyConf.y * w;
          curHistNorm += probeRh.y * w;
          curW += w;
          if geoQ >= 0.05 {
            let lum = dot(max(vec3f(pr.x, pg.x, pb.x), vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
            lumSum += lum;
            lumSqSum += lum * lum;
            minTapL = min(minTapL, lum);
            maxTapL = max(maxTapL, lum);
            statCnt += 1u;
          }
        }
      }

      let probeCover = smoothstep(0.0, 0.12, curW);
      var hasCur = curW > 1e-6;
      if hasCur {
        let inv = 1.0 / curW;
        cur_r *= inv;
        cur_g *= inv;
        cur_b *= inv;
        curSky *= inv;
        curConf *= inv;
        curHistNorm *= inv;
      }

      // Stage 1B: On-screen co-depth relief gather BEFORE any 3D SurfaceCache voxel fallback so thin
      // creases, arch seams, and corbels inherit clean screen-probe GI instead of through-wall voxels.
      if (!hasCur || probeCover < 0.65) && relW > 1e-9 {
        let invR = 1.0 / relW;
        let dc = relDc * invR;
        // M1 2026-12-11: dc is the neighbours' SH l0 (= mean hemisphere radiance / 2), not irradiance. Encode it as
        // the uniform-hemisphere SH (l0, l0 / 2 * n), which reconstructs to 2 l0 = irradiance / pi for both the
        // Geomerics and the exact-at-normal evaluation; the old (l0, 0) read back as l0, half the irradiance (and 0
        // under the exact evaluation). revert.gi-relief-dc (pixel params prevGrid.w bit 0) = old encoding.
        let reliefL1 = select(0.5 * geoN, vec3f(0.0), (gi_px_params.prevGrid.w & 1u) != 0u);
        let rr = vec4f(dc.r, dc.r * reliefL1);
        let rg = vec4f(dc.g, dc.g * reliefL1);
        let rb = vec4f(dc.b, dc.b * reliefL1);
        let rSky = relSky * invR;
        let rConf = clamp((relConf * invR) * 0.65, 0.25, 0.65);
        if !hasCur {
          cur_r = rr;
          cur_g = rg;
          cur_b = rb;
          curSky = rSky;
          curConf = rConf;
          hasCur = true;
        } else {
          let wRel = saturate((0.65 - probeCover) * (1.0 / 0.65));
          cur_r = mix(cur_r, rr, wRel);
          cur_g = mix(cur_g, rg, wRel);
          cur_b = mix(cur_b, rb, wRel);
          curSky = mix(curSky, rSky, wRel);
          curConf = max(curConf, rConf * wRel);
        }
      }

      // Stage 2: Read-only SurfaceCache last-resort blind-spot anchor strictly when BOTH coplanar
      // screen probes AND co-depth relief gather have zero coverage (!hasCur). Never overwrite or
      // spike-clamp probe-covered moving walls with coarse 0.25-0.50 m SurfaceCache voxels (which
      // project to 150-250 px cyan/black blobs and bleed exterior light through thin vaults/corbels).
      var usedWorldFallback = false;
      if !hasCur {
        let worldIrr = gi_world_irradiance(worldPos, geoN);
        if worldIrr.ready {
          let wDc = worldIrr.diffuse * curScale;
          cur_r = vec4f(wDc.r * 0.5, wDc.r * 0.25 * geoN);
          cur_g = vec4f(wDc.g * 0.5, wDc.g * 0.25 * geoN);
          cur_b = vec4f(wDc.b * 0.5, wDc.b * 0.25 * geoN);
          curSky = 0.0;
          curConf = 0.45 * worldIrr.coverage;
          hasCur = true;
          usedWorldFallback = true;
        } else if rimW > 1e-6 {
          // Stage 2B last-resort co-depth perpendicular rim healer for <16 px lintels, bevels, and slits
          // when neither coplanar probes nor SurfaceCache have coverage (prevents 0.002 pure-black blocks).
          let invRm = 1.0 / rimW;
          let dc = rimDc * invRm;
          let rimL1 = select(0.5 * geoN, vec3f(0.0), (gi_px_params.prevGrid.w & 1u) != 0u);
          cur_r = vec4f(dc.r, dc.r * rimL1);
          cur_g = vec4f(dc.g, dc.g * rimL1);
          cur_b = vec4f(dc.b, dc.b * rimL1);
          curSky = rimSky * invRm;
          curConf = clamp((rimConf * invRm) * 0.45, 0.20, 0.45);
          hasCur = true;
        }
      }

      // Stage 3: Short-window temporal reprojection directly against previous Anchor A6 outSh0/1/Meta.
      let resetHistory = gi_px_params.flags.x != 0u;
      let lightingResponseStage = gi_px_params.flags.y;
      let lightingResponse = lightingResponseStage != 0u;
      let prevGrid = gi_px_params.prevGrid.xy;

      var prev_r = vec4f(0.0);
      var prev_g = vec4f(0.0);
      var prev_b = vec4f(0.0);
      var prevSky = 0.0;
      var prevHist = 0.0;
      var prevW = 0.0;

      if !resetHistory && prevGrid.x >= 1u && prevGrid.y >= 1u {
        let prevClip = gi_px_params.prevViewProjection * vec4f(worldPos, 1.0);
        if prevClip.w > 0.0 {
          let prevNdc = prevClip.xyz / prevClip.w;
          let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
          if all(prevUv >= vec2f(0.0)) && all(prevUv <= vec2f(1.0)) {
            var prevPxF = prevUv * vec2f(prevGrid) - vec2f(0.5);
            if all(abs(prevPxF - vec2f(cellU)) < vec2f(0.15)) {
              prevPxF = vec2f(cellU);
            }
            let pb = vec2i(floor(prevPxF));
            let pf = prevPxF - floor(prevPxF);
            let prevExpectedDepth = prevClip.w;
            let toCamDelta = gi_view_camera.view_matrix_inverse[3].xyz - worldPos;
            let toCamLen = length(toCamDelta);
            let cosViewN = select(1.0, abs(dot(geoN, toCamDelta / toCamLen)), toCamLen > 1e-5);
            let coplanarMaxRel = clamp(0.09 / max(cosViewN, 0.36), 0.10, 0.25);
            for (var dy = 0; dy <= 1; dy++) {
              for (var dx = 0; dx <= 1; dx++) {
                let bilin = select(1.0 - pf.x, pf.x, dx == 1) * select(1.0 - pf.y, pf.y, dy == 1);
                if bilin <= 1e-4 { continue; }
                let at = clamp(pb + vec2i(dx, dy), vec2i(0), vec2i(prevGrid) - vec2i(1));
                let pm = textureLoad(gi_prev_out_meta, at, 0);
                if pm.a <= 0.0 || pm.b <= 0.0 { continue; }
                let nDot = dot(gi_probe_oct_decode(pm.xy), geoN);
                let maxRel = select(0.06, coplanarMaxRel, nDot >= 0.92);
                let relD = abs(pm.b - prevExpectedDepth) / max(prevExpectedDepth, 0.1);
                if relD > maxRel || nDot < 0.78 { continue; }
                let raw1 = textureLoad(gi_prev_out_sh1, at, 0);
                let sc = unpack2x16float(raw1.z);
                let rh = unpack2x16float(raw1.w);
                if sc.y <= 0.0 && rh.y <= 0.0 { continue; }
                let w = bilin * exp(-relD * 24.0) * pow(nDot, 6.0);
                let raw0 = textureLoad(gi_prev_out_sh0, at, 0);
                prev_r += vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y)) * (curScale * w);
                prev_g += vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w)) * (curScale * w);
                prev_b += vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y)) * (curScale * w);
                prevSky += sc.x * w;
                prevHist += (rh.y * maxHist) * w;
                prevW += w;
              }
            }
            if prevW > 1e-4 {
              let inv = 1.0 / prevW;
              prev_r *= inv;
              prev_g *= inv;
              prev_b *= inv;
              prevSky *= inv;
              // Attenuate preserved history when only weak/partial taps matched (eliminates 94% ghost locks).
              prevHist = prevHist / max(prevW, 0.35);
            }
          }
        }
      }

      let hasPrev = prevW > 1e-4;
      var out_r = cur_r;
      var out_g = cur_g;
      var out_b = cur_b;
      var outSky = curSky;
      var outHist = 0.0;
      var outConf = curConf;
      var reactivity = 0.0;

      if hasCur && hasPrev {
        if !lightingResponse && statCnt >= 3u && probeCover >= 0.50 {
          let meanL = lumSum / f32(statCnt);
          let varL = max(lumSqSum / f32(statCnt) - meanL * meanL, 0.0);
          let sigmaL = sqrt(varL);
          let loL = min(max(meanL - 2.5 * sigmaL, meanL * 0.35), minTapL * 0.65);
          let hiL = max(meanL + 2.5 * sigmaL, maxTapL * 1.65 + 1e-3);
          let prevL = dot(max(vec3f(prev_r.x, prev_g.x, prev_b.x), vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
          if prevL > 1e-4 {
            let clampedL = clamp(prevL, loL, hiL);
            let s = clampedL / prevL;
            prev_r *= s;
            prev_g *= s;
            prev_b *= s;
          }
        }
        let responseCap = select(1.0, 2.0, lightingResponseStage >= 2u);
        let effPrevHist = select(prevHist, min(prevHist, responseCap), lightingResponse);
        let histCap = select(maxHist, 2.0, usedWorldFallback && lightingResponse);
        outHist = min(effPrevHist + 1.0, histCap);
        let alpha = 1.0 / max(outHist, 1.0);
        out_r = mix(prev_r, cur_r, alpha);
        out_g = mix(prev_g, cur_g, alpha);
        out_b = mix(prev_b, cur_b, alpha);
        outSky = mix(prevSky, curSky, alpha);
        outConf = select(max(curConf, saturate(outHist / 3.0)), max(curConf, saturate(outHist / 5.0) * 0.85), usedWorldFallback);
        // Gentle convergence reactivity while newly disoccluded GI settles (decays cleanly to 0 by outHist >= 4).
        let convReact = saturate((4.0 - outHist) / 3.0) * select(0.25, 0.50, usedWorldFallback);
        reactivity = max(select(0.0, 0.55, lightingResponse), convReact);
      } else if hasCur {
        outHist = 1.0;
        reactivity = max(select(0.0, 0.45, lightingResponse), 0.40);
      } else if hasPrev {
        let decayRate = select(0.75, 0.50, lightingResponseStage == 1u);
        let rem = prevHist * decayRate - select(1.0, 0.25, lightingResponseStage == 1u);
        if rem >= 0.5 {
          out_r = prev_r;
          out_g = prev_g;
          out_b = prev_b;
          outSky = prevSky;
          outHist = rem;
          outConf = saturate(rem / 3.0) * 0.75;
        } else {
          outConf = 0.0;
        }
      } else {
        outConf = 0.0;
      }

      let histNorm = saturate(outHist / maxHist);
      wg_sh0[lid] = gi_probe_pack_sh0(out_r, out_g);
      wg_sh1[lid] = gi_probe_pack_sh1(out_b, outSky, outConf, reactivity, histNorm);
      wg_meta[lid] = vec2u(
        pack2x16snorm(clamp(outOct, vec2f(-1.0), vec2f(1.0))),
        bitcast<u32>(select(0.0, viewDepth, outConf > 1e-4))
      );
    }
  }

  workgroupBarrier();

  if !inBounds {
    return;
  }
  if !hasValidReceiver {
    textureStore(gi_out_sh0, outCoord, vec4u(0u));
    textureStore(gi_out_sh1, outCoord, vec4u(0u));
    textureStore(gi_out_meta, outCoord, vec4f(0.0));
    return;
  }

  // Stage 4: Zero-Blur In-LDS 3x3 Disocclusion Bilateral Polish (Capsaicin GI-1.0 weighting).
  // Converged pixels (outHist >= 6) have polishW = 0 -> zero multi-frame temporal blur!
  // Newly disoccluded pixels (outHist < 6) get instant 3x3 bilateral healing with zero extra passes.
  let c0 = wg_sh0[lid];
  let c1 = wg_sh1[lid];
  let cMeta = wg_meta[lid];
  let cDepth = bitcast<f32>(cMeta.y);
  let cSc = unpack2x16float(c1.z);
  let cRh = unpack2x16float(c1.w);
  let cHist = cRh.y * maxHist;
  let cValid = cDepth > 0.0 && cSc.y > 1e-4;

  var final_r = vec4f(unpack2x16float(c0.x), unpack2x16float(c0.y));
  var final_g = vec4f(unpack2x16float(c0.z), unpack2x16float(c0.w));
  var final_b = vec4f(unpack2x16float(c1.x), unpack2x16float(c1.y));
  var finalSky = cSc.x;
  var finalConf = cSc.y;
  var finalReact = cRh.x;
  var finalHistNorm = cRh.y;

  let polishW = select(1.0, saturate((6.0 - cHist) / 5.0), cValid);
  if polishW > 1e-3 {
    let cN = gi_probe_oct_decode(outOct);
    let invDepth = 1.0 / max(outViewDepth, 0.1);
    var acc_r = select(vec4f(0.0), final_r, cValid);
    var acc_g = select(vec4f(0.0), final_g, cValid);
    var acc_b = select(vec4f(0.0), final_b, cValid);
    var accSky = select(0.0, finalSky, cValid);
    var accConf = select(0.0, finalConf, cValid);
    var accW = select(0.0, 1.0, cValid);

    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        if dx == 0 && dy == 0 { continue; }
        let nx = i32(localId.x) + dx;
        let ny = i32(localId.y) + dy;
        // Strictly stay within current-frame LDS workgroup neighbors; NEVER read unreprojected
        // previous-frame screen coordinates along 16x16 workgroup borders (eliminates 64x64 grid boxes).
        if nx < 0 || nx > 15 || ny < 0 || ny > 15 {
          continue;
        }
        let nIdx = u32(ny * 16 + nx);
        let nm = wg_meta[nIdx];
        let nDepth = bitcast<f32>(nm.y);
        if nDepth <= 0.0 { continue; }
        let nN = gi_probe_oct_decode(unpack2x16snorm(nm.x));
        let nr0 = wg_sh0[nIdx];
        let nr1 = wg_sh1[nIdx];
        let nScale = 1.0;
        let relD = abs(nDepth - outViewDepth) * invDepth;
        if relD >= 0.055 { continue; }
        let nDot = dot(nN, cN);
        if nDot < 0.80 { continue; }
        let nSc = unpack2x16float(nr1.z);
        if nSc.y <= 1e-4 { continue; }
        let kSpat = select(0.35, 0.65, dx == 0 || dy == 0);
        let geoW = smoothstep(0.055, 0.008, relD) * exp(-relD * 28.0) * pow(nDot, 8.0);
        let w = kSpat * geoW * max(nSc.y, 0.1);
        if w <= 1e-5 { continue; }
        acc_r += vec4f(unpack2x16float(nr0.x), unpack2x16float(nr0.y)) * (w * nScale);
        acc_g += vec4f(unpack2x16float(nr0.z), unpack2x16float(nr0.w)) * (w * nScale);
        acc_b += vec4f(unpack2x16float(nr1.x), unpack2x16float(nr1.y)) * (w * nScale);
        accSky += nSc.x * w;
        accConf += nSc.y * w;
        accW += w;
      }
    }
    if accW <= 1e-5 && !cValid {
      // Last-resort same-depth LDS neighbor copy for unresolved thin perpendicular rims.
      for (var dy = -1; dy <= 1; dy++) {
        for (var dx = -1; dx <= 1; dx++) {
          if dx == 0 && dy == 0 { continue; }
          let nx = i32(localId.x) + dx;
          let ny = i32(localId.y) + dy;
          if nx < 0 || nx > 15 || ny < 0 || ny > 15 { continue; }
          let nIdx = u32(ny * 16 + nx);
          let nm = wg_meta[nIdx];
          let nDepth = bitcast<f32>(nm.y);
          if nDepth <= 0.0 { continue; }
          let relD = abs(nDepth - outViewDepth) * invDepth;
          if relD >= 0.045 { continue; }
          let nN = gi_probe_oct_decode(unpack2x16snorm(nm.x));
          if dot(nN, cN) < -0.15 { continue; }
          let nr1 = wg_sh1[nIdx];
          let nSc = unpack2x16float(nr1.z);
          if nSc.y <= 1e-4 { continue; }
          let nr0 = wg_sh0[nIdx];
          let w = select(0.35, 0.65, dx == 0 || dy == 0) * smoothstep(0.045, 0.005, relD) * max(nSc.y, 0.1);
          let nDc = max(vec3f(unpack2x16float(nr0.x).x, unpack2x16float(nr0.z).x, unpack2x16float(nr1.x).x), vec3f(0.0));
          acc_r += vec4f(nDc.r, nDc.r * (0.5 * cN)) * w;
          acc_g += vec4f(nDc.g, nDc.g * (0.5 * cN)) * w;
          acc_b += vec4f(nDc.b, nDc.b * (0.5 * cN)) * w;
          accSky += nSc.x * (0.35 * w);
          accConf += nSc.y * w;
          accW += w;
        }
      }
    }
    if accW > 1e-5 {
      let invA = 1.0 / accW;
      if cValid {
        final_r = mix(final_r, acc_r * invA, polishW);
        final_g = mix(final_g, acc_g * invA, polishW);
        final_b = mix(final_b, acc_b * invA, polishW);
        finalSky = mix(finalSky, accSky * invA, polishW);
        finalConf = max(finalConf, accConf * invA * polishW);
      } else {
        final_r = acc_r * invA;
        final_g = acc_g * invA;
        final_b = acc_b * invA;
        finalSky = accSky * invA;
        finalConf = accConf * invA * 0.75;
        finalHistNorm = 1.0 / maxHist;
      }
    }
  }

  if finalConf > 1e-4 {
    textureStore(
      gi_out_sh0,
      outCoord,
      gi_probe_pack_sh0(final_r * invCurScale, final_g * invCurScale)
    );
    textureStore(
      gi_out_sh1,
      outCoord,
      gi_probe_pack_sh1(
        final_b * invCurScale,
        finalSky,
        finalConf,
        finalReact,
        finalHistNorm
      )
    );
    textureStore(gi_out_meta, outCoord, vec4f(outOct, outViewDepth, 1.0));
  } else {
    textureStore(gi_out_sh0, outCoord, vec4u(0u));
    textureStore(gi_out_sh1, outCoord, vec4u(0u));
    textureStore(gi_out_meta, outCoord, vec4f(outOct, outViewDepth, 0.0));
  }
}
`;
}

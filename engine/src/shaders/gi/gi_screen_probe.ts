import type { GlobalIlluminationProfile } from "../../render/gi/GlobalIlluminationSettings.js";
import { PACKED_CAMERA_TYPE } from "../packed_camera.js";
import { GI_SCREEN_TRACE_WGSL } from "./gi_screen_trace.js";
import { GI_SURFACE_CACHE_LOOKUP_WGSL } from "./gi_surface_cache.js";
import { GI_VIEW_WINNER_READER_WGSL } from "./gi_view_receiver.js";
import { giWorldEnvironmentWgsl } from "./gi_world_environment.js";
import {
  giWorldRadianceCacheMarkWgsl,
  giWorldRadianceCacheSampleWgsl,
} from "./gi_world_radiance_cache.js";
import { GI_WORLD_TRACE_KIND, GI_WORLD_TRACE_WGSL } from "./gi_world_trace.js";

/** G6-P screen probe tile size in internal pixels (16x16 grid, 120x68 at 1080p, no checkerboard holes). */
export const GI_SCREEN_PROBE_TILE = 16;
/** G6-P per-probe hemisphere octahedral atlas resolution (8x8 = 64 directional cells per probe). */
export const GI_SCREEN_PROBE_OCT_SIZE = 8;
export const GI_SCREEN_PROBE_OCT_CELLS = GI_SCREEN_PROBE_OCT_SIZE * GI_SCREEN_PROBE_OCT_SIZE;
export const GI_SCREEN_PROBE_GEOMETRY_BYTES = 32; // positionDepth vec4f + normalValid vec4f
export const GI_SCREEN_PROBE_RAY_SAMPLE_BYTES = 8; // vec2u: f16(r*1024, g*1024), f16(b*1024, encodedHitDist)
export const GI_SCREEN_PROBE_RAY_DIR_BYTES = 4; // u32: low 6b octCell, bit6 valid, hi 16b f16(startT)
export const GI_SCREEN_PROBE_QUEUE_ITEM_BYTES = 32; // pos/origin vec3f + rayIndex u32, dir/normal vec3f + flags u32
export const GI_SCREEN_PROBE_PARAMS_BYTES = 128; // dims, cfg, flags, prevDims + prevViewProjection mat4x4f
export const GI_PIXEL_DENOISE_PARAMS_BYTES = 128; // dims, pixelGrid, flags, prevGrid + prevViewProjection mat4x4f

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

const SHARED_STRUCTS_WGSL = /* wgsl */ `
struct GiScreenProbeParams {
  dims: vec4u,      // x=internalW, y=internalH, z=gridW, w=gridH
  cfg: vec4u,       // x=tileSize, y=spp, z=frameIndex, w=maxMip
  flags: vec4u,     // x=resetHistory, y=lightingResponse, z=hasNoiseTables, w=maxHistory
  prevDims: vec4u,  // x=prevGridW, y=prevGridH, z=0, w=0
  prevViewProjection: mat4x4f,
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

const GI_PROBE_INTERNAL_SCALE: f32 = 1024.0;
const GI_PROBE_INTERNAL_INV_SCALE: f32 = 1.0 / 1024.0;
const GI_OCT_SIZE: u32 = ${GI_SCREEN_PROBE_OCT_SIZE}u;
const GI_OCT_CELL_AREA: f32 = ${(2.0 / GI_SCREEN_PROBE_OCT_SIZE) * (2.0 / GI_SCREEN_PROBE_OCT_SIZE)};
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

fn gi_probe_mix32(v: u32) -> u32 {
  var x = v;
  x = x ^ (x >> 16u);
  x = x * 0x7feb352du;
  x = x ^ (x >> 15u);
  x = x * 0x846ca68bu;
  x = x ^ (x >> 16u);
  return x;
}

fn gi_probe_pack_ray_sample(radLinear: vec3f, encodedDist: f32) -> vec2u {
  let scaled = clamp(max(radLinear, vec3f(0.0)) * GI_PROBE_INTERNAL_SCALE, vec3f(0.0), vec3f(65000.0));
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

/** Pass 1: Probe Placement (scope 241).
 * Picks one valid winner pixel per 16x16 tile with R2 interior jitter + coplanar majority vote
 * near depth silhouettes or 90-degree normal creases, writing immutable geometry & metadata. */
export function giScreenProbePlaceWgsl(): string {
  return /* wgsl */ `
${GI_VIEW_WINNER_READER_WGSL}
${SHARED_STRUCTS_WGSL}
${giWorldRadianceCacheMarkWgsl(1, 3)}

@group(1) @binding(0) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(1) @binding(1) var<storage, read_write> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(1) @binding(2) var gi_probe_meta_out: texture_storage_2d<rgba16float, write>;

fn gi_probe_neighbor_coplanar(px: vec2u, center: GiViewReceiver, centerDepth: f32) -> bool {
  let d = textureLoad(gi_view_depth, vec2i(px), 0);
  if !(d > 0.0 && d <= 1.0) || abs(d - centerDepth) > centerDepth * 0.06 {
    return false;
  }
  let nKey = textureLoad(gi_view_keys, vec2i(px), 0).xy;
  if all(nKey == center.key) {
    return true;
  }
  let r = gi_view_read_winner(px);
  if !(r.positionDepth.w > 0.0) {
    return false;
  }
  let relD = abs(r.positionDepth.w - center.positionDepth.w) / max(center.positionDepth.w, 0.1);
  return relD <= 0.08 && dot(normalize(r.normalPlane.xyz), normalize(center.normalPlane.xyz)) >= 0.85;
}

fn gi_probe_surface_smooth(px: vec2u, ext: vec2u, center: GiViewReceiver) -> bool {
  let c = textureLoad(gi_view_depth, vec2i(px), 0);
  if !(c > 0.0 && c <= 1.0) {
    return false;
  }
  let ip = vec2i(px);
  let maxP = vec2i(ext) - vec2i(1);
  let offs = array<vec2i, 4>(
    vec2i(-1, 0), vec2i(1, 0), vec2i(0, -1), vec2i(0, 1)
  );
  for (var k = 0u; k < 4u; k++) {
    let np = vec2u(clamp(ip + offs[k], vec2i(0), maxP));
    if !gi_probe_neighbor_coplanar(np, center, c) {
      return false;
    }
  }
  return true;
}

@compute @workgroup_size(8, 8)
fn gi_screen_probe_place(@builtin(global_invocation_id) id: vec3u) {
  let grid = gi_probe_params.dims.zw;
  if any(id.xy >= grid) {
    return;
  }
  let ext = gi_probe_params.dims.xy;
  let tileSize = gi_probe_params.cfg.x;
  let probeIdx = id.y * grid.x + id.x;

  let tileBase = id.xy * tileSize;
  let frame = gi_probe_params.cfg.z;
  // Mild R2 quasi-random jitter in center quarter of the 16x16 tile (prevents static aliasing
  // on thin pillars/railings while keeping temporal probe reprojection rock-solid).
  let r2x = fract(0.5 + f32(frame) * 0.7548776662 + f32((id.x ^ (id.y * 3u)) & 7u) * 0.125);
  let r2y = fract(0.5 + f32(frame) * 0.5698402910 + f32(((id.x * 5u) ^ id.y) & 7u) * 0.125);
  let jitCore = max(tileSize / 4u, 1u);
  let jitMargin = (tileSize - jitCore) / 2u;
  let jitterOff = vec2u(
    jitMargin + min(u32(r2x * f32(jitCore)), jitCore - 1u),
    jitMargin + min(u32(r2y * f32(jitCore)), jitCore - 1u)
  );
  let primary = min(tileBase + jitterOff, ext - vec2u(1u));
  var receiver = gi_view_read_winner(primary);

  if receiver.positionDepth.w > 0.0 && !gi_probe_surface_smooth(primary, ext, receiver) && tileSize >= 8u {
    let q1 = tileSize / 4u;
    let q3 = tileSize - q1;
    let samples = array<vec2u, 4>(
      vec2u(q1, q1), vec2u(q3, q1), vec2u(q1, q3), vec2u(q3, q3)
    );
    var cands: array<GiViewReceiver, 4>;
    var norms: array<vec3f, 4>;
    var validCnt = 0u;
    for (var k = 0u; k < 4u; k++) {
      let cand = min(tileBase + samples[k], ext - vec2u(1u));
      let r = gi_view_read_winner(cand);
      if r.positionDepth.w > 0.0 {
        cands[validCnt] = r;
        norms[validCnt] = normalize(r.normalPlane.xyz);
        validCnt += 1u;
      }
    }
    var bestIdx = 0u;
    var bestSupport = 0u;
    var bestDepth = 1e30;
    for (var i = 0u; i < validCnt; i++) {
      let di = cands[i].positionDepth.w;
      var support = 0u;
      let ni = norms[i];
      for (var j = 0u; j < validCnt; j++) {
        let relD = abs(cands[j].positionDepth.w - di) / max(di, 0.1);
        if relD <= 0.10 && dot(norms[j], ni) >= 0.85 {
          support += 1u;
        }
      }
      if support > bestSupport || (support == bestSupport && di < bestDepth) {
        bestSupport = support;
        bestDepth = di;
        bestIdx = i;
      }
    }
    if bestSupport >= 1u {
      let cD = receiver.positionDepth.w;
      let cN = normalize(receiver.normalPlane.xyz);
      let winD = cands[bestIdx].positionDepth.w;
      let winN = norms[bestIdx];
      let centerMatchesWinner = abs(cD - winD) / max(winD, 0.1) <= 0.10 && dot(cN, winN) >= 0.85;
      if !centerMatchesWinner {
        receiver = cands[bestIdx];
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
    gi_probe_geometry[probeIdx] = GiScreenProbeGeometry(receiver.positionDepth, vec4f(n, 1.0));
    textureStore(gi_probe_meta_out, vec2i(id.xy), vec4f(gi_probe_oct_encode(n), receiver.positionDepth.w, 1.0));
    // Demand-mark surrounding 2x2x2 WRC probes ~2 m in front of visible surfaces (throttled
    // 1/4 per frame across 16-px probes so Pass 1 stays lean while keeping WRC warm).
    if (((id.x + id.y * 3u + frame) & 3u) == 0u) {
      gi_wrc_mark_point(receiver.positionDepth.xyz + n * 2.0);
    }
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
export function giScreenProbeScreenTraceWgsl(subgroups: boolean): string {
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
    gi_probe_ray_queue[missSlot] = GiScreenProbeQueueItem(safeOrigin, idx, rayDir, missReason);
  }

  let hitCount = subgroupAdd(select(0u, 1u, isScreenHit));
  let hitOff = subgroupExclusiveAdd(select(0u, 1u, isScreenHit));
  var hitBase = 0u;
  if subgroupElect() && hitCount > 0u {
    hitBase = atomicAdd(&gi_probe_counters[1], hitCount);
  }
  let hitSlot = subgroupBroadcastFirst(hitBase) + hitOff;
  if isScreenHit && hitSlot < qLen {
    gi_probe_ray_queue[qLen - 1u - hitSlot] = GiScreenProbeQueueItem(hitWorld, idx, hitNormal, bitcast<u32>(screenHitDist));
  }
`
    : /* wgsl */ `
  let qLen = arrayLength(&gi_probe_ray_queue);
  if isMiss {
    let missSlot = atomicAdd(&gi_probe_counters[0], 1u);
    if missSlot < qLen {
      gi_probe_ray_queue[missSlot] = GiScreenProbeQueueItem(safeOrigin, idx, rayDir, missReason);
    }
  }
  if isScreenHit {
    let hitSlot = atomicAdd(&gi_probe_counters[1], 1u);
    if hitSlot < qLen {
      gi_probe_ray_queue[qLen - 1u - hitSlot] = GiScreenProbeQueueItem(hitWorld, idx, hitNormal, bitcast<u32>(screenHitDist));
    }
  }
`;

  return /* wgsl */ `
${subgroups ? "enable subgroups;" : ""}
${PACKED_CAMERA_TYPE.wgsl_declaration}
${GI_SCREEN_TRACE_WGSL}
${SHARED_STRUCTS_WGSL}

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

fn gi_probe_blue_noise(probeCoord: vec2u, rayIdx: u32, frame: u32) -> vec2f {
  if gi_probe_params.flags.z != 0u {
    let p = (probeCoord + vec2u(frame * 13u, frame * 7u)) & vec2u(127u);
    let idx = (p.y * 128u + p.x) * 4u + (rayIdx & 3u);
    let sobolBase = (rayIdx & 7u) * 2u;
    let a = f32((gi_noise_tables[sobolBase] ^ gi_noise_tables[65536u + (idx & 65535u)]) & 255u);
    let b = f32((gi_noise_tables[sobolBase + 1u] ^ gi_noise_tables[65537u + (idx & 65535u)]) & 255u);
    return (vec2f(a, b) + vec2f(0.5)) * (1.0 / 256.0);
  }
  let h = gi_probe_mix32(
    (probeCoord.x * 747796405u) ^
    (probeCoord.y * 2891336453u) ^
    (rayIdx * 1664525u + frame * 1013904223u)
  );
  return vec2f(f32(h & 0xffffu) * (1.0 / 65536.0), f32(h >> 16u) * (1.0 / 65536.0));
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
  let totalRays = grid.x * grid.y * spp;
  let idx = id.x;

  let safeSpp = max(spp, 1u);
  let slotInWg = lid / safeSpp;
  let localRay = lid % safeSpp;
  let inBounds = idx < totalRays;
  let probeIdx = select(0u, idx / safeSpp, inBounds);
  let probeCoord = vec2u(probeIdx % grid.x, probeIdx / grid.x);
  var geom = GiScreenProbeGeometry(vec4f(0.0), vec4f(0.0));
  if inBounds {
    geom = gi_probe_geometry[probeIdx];
  }
  let probeValid = inBounds && geom.normalValid.w > 0.5;

  // Step 1: Zero-firefly octahedral priority refresh — read 5-tap coplanar cross average of
  // previous 8x8 coarse 2x2 block luminances so adjacent probes agree without selection bias.
  if slotInWg < 8u && localRay < 16u {
    let prevGrid = gi_probe_params.prevDims.xy;
    var hasPrevGrid = false;
    var pCenter = vec2i(0);
    var prevClipW = 1.0;
    if probeValid && gi_probe_params.flags.x == 0u && prevGrid.x >= 1u && prevGrid.y >= 1u {
      let prevClip = gi_probe_params.prevViewProjection * vec4f(geom.positionDepth.xyz, 1.0);
      if prevClip.w > 0.0 {
        let prevNdc = prevClip.xyz / prevClip.w;
        let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
        if all(prevUv >= vec2f(0.0)) && all(prevUv <= vec2f(1.0)) {
          pCenter = clamp(vec2i(prevUv * vec2f(prevGrid)), vec2i(0), vec2i(prevGrid) - vec2i(1));
          prevClipW = prevClip.w;
          hasPrevGrid = true;
        }
      }
    }
    let hAxis = (frame & 1u) == 0u;
    let offs3 = array<vec2i, 3>(
      vec2i(0, 0),
      select(vec2i(0, -1), vec2i(-1, 0), hAxis),
      select(vec2i(0, 1), vec2i(1, 0), hAxis)
    );
    for (var bIdx = localRay; bIdx < 16u; bIdx += safeSpp) {
      var bLum = 0.0;
      if hasPrevGrid {
        let bx = i32(bIdx & 3u) * 2;
        let by = i32(bIdx >> 2u) * 2;
        var lSum = 0.0;
        var lCnt = 0.0;
        for (var tap = 0u; tap < 3u; tap++) {
          let pCoord = clamp(pCenter + offs3[tap], vec2i(0), vec2i(prevGrid) - vec2i(1));
          let pm = textureLoad(gi_prev_meta, pCoord, 0);
          if pm.a <= 0.0 || pm.b <= 0.0 { continue; }
          let relD = abs(pm.b - prevClipW) / max(prevClipW, 0.1);
          let pn = gi_probe_oct_decode(pm.xy);
          if relD > 0.20 || dot(pn, geom.normalValid.xyz) < 0.85 || ((pn.z >= 0.0) != (geom.normalValid.z >= 0.0)) {
            continue;
          }
          let baseTex = pCoord * i32(GI_OCT_SIZE) + vec2i(bx, by);
          let v0 = textureLoad(gi_oct_prev, baseTex, 0);
          if v0.a >= 0.0 {
            lSum += dot(max(v0.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
            lCnt += 1.0;
          }
          let v1 = textureLoad(gi_oct_prev, baseTex + vec2i(1, 1), 0);
          if v1.a >= 0.0 {
            lSum += dot(max(v1.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
            lCnt += 1.0;
          }
        }
        if lCnt > 0.0 {
          bLum = lSum / lCnt;
        }
      }
      wg_block_lum[slotInWg * 16u + bIdx] = bLum;
    }
  }
  workgroupBarrier();

  // Step 2: Rank top-2 brightest 2x2 coarse blocks per probe (no 1/pdf weights, zero fireflies).
  if localRay == 0u && slotInWg < 8u {
    let base = slotInWg * 16u;
    var top0 = 0u;
    var top1 = 1u;
    var best0 = -1.0;
    var best1 = -1.0;
    var sumL = 0.0;
    for (var b = 0u; b < 16u; b++) {
      let l = wg_block_lum[base + b];
      sumL += l;
      if l > best0 {
        best1 = best0;
        top1 = top0;
        best0 = l;
        top0 = b;
      } else if l > best1 {
        best1 = l;
        top1 = b;
      }
    }
    let avgL = sumL * (1.0 / 16.0);
    let usePrio = select(0u, 1u, best0 > 1e-3 && best0 > avgL * 1.5 && top0 != top1);
    wg_top_blocks[slotInWg] = vec4u(top0, top1, usePrio, 0u);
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

  if inBounds {
    gi_probe_ray_samples[idx] = gi_probe_pack_unknown_sample();

    if probeValid {
      let n = geom.normalValid.xyz;
      let prio = select(vec4u(0u, 1u, 0u, 0u), wg_top_blocks[slotInWg], slotInWg < 8u);
      var blockIdx = localRay & 15u;
      var subIdx = 0u;
      var prioBits = 0u;
      if prio.z != 0u {
        let top0 = prio.x;
        let top1 = prio.y;
        if spp >= 16u {
          let lo = min(top0, top1);
          let hi = max(top0, top1);
          if localRay < 4u {
            blockIdx = top0;
            subIdx = localRay;
            prioBits = 128u;
          } else if localRay < 8u {
            blockIdx = top1;
            subIdx = localRay - 4u;
            prioBits = 128u;
          } else {
            let remRays = max(spp - 8u, 1u);
            let remIdx = localRay - 8u;
            let probePhase = gi_probe_mix32((probeCoord.x * 73856093u) ^ (probeCoord.y * 19349663u)) % 14u;
            let linearSlot = frame * remRays + probePhase + remIdx;
            var rawB = linearSlot % 14u;
            if rawB >= lo { rawB += 1u; }
            if rawB >= hi { rawB += 1u; }
            blockIdx = rawB;
            let cycle = linearSlot / 14u;
            let bHash = gi_probe_mix32((probeCoord.x * 19349663u) ^ (probeCoord.y * 83492791u) ^ (blockIdx * 2654435761u));
            subIdx = (cycle + (bHash & 3u)) & 3u;
            prioBits = 256u;
          }
        } else {
          // 8 spp performance path: top-1 brightest 2x2 block gets 2 diagonal rays/frame (2-frame
          // full refresh), while the other 6 rays rotate across the remaining 15 blocks (10-frame period).
          if localRay < 2u {
            blockIdx = top0;
            let diagParity = (frame + probeCoord.x + probeCoord.y) & 1u;
            subIdx = select(select(1u, 2u, localRay == 1u), select(0u, 3u, localRay == 1u), diagParity == 0u);
            prioBits = 128u;
          } else {
            let remRays = max(spp - 2u, 1u);
            let remIdx = localRay - 2u;
            let probePhase = gi_probe_mix32((probeCoord.x * 73856093u) ^ (probeCoord.y * 19349663u)) % 15u;
            let linearSlot = frame * remRays + probePhase + remIdx;
            var rawB = linearSlot % 15u;
            if rawB >= top0 { rawB += 1u; }
            blockIdx = rawB;
            let cycle = linearSlot / 15u;
            let bHash = gi_probe_mix32((probeCoord.x * 19349663u) ^ (probeCoord.y * 83492791u) ^ (blockIdx * 2654435761u));
            subIdx = (cycle + (bHash & 3u)) & 3u;
            prioBits = 256u;
          }
        }
      } else if spp >= 16u {
        let phaseHash = gi_probe_mix32(
          (probeCoord.x * 73856093u) ^ (probeCoord.y * 19349663u) ^ (blockIdx * 83492791u)
        );
        let subStride = select(0u, 2u, localRay >= 16u);
        subIdx = (frame + (phaseHash & 3u) + subStride) & 3u;
      } else {
        // Uniform rotation across all 16 coarse blocks (zero collisions; 8 spp -> 8-frame full refresh).
        let probePhase = gi_probe_mix32((probeCoord.x * 73856093u) ^ (probeCoord.y * 19349663u)) & 15u;
        let linearSlot = frame * spp + probePhase + localRay;
        blockIdx = linearSlot & 15u;
        let cycle = linearSlot >> 4u;
        let bHash = gi_probe_mix32((probeCoord.x * 19349663u) ^ (probeCoord.y * 83492791u) ^ (blockIdx * 2654435761u));
        subIdx = (cycle + (bHash & 3u)) & 3u;
      }
      let bx = blockIdx & 3u;
      let by = blockIdx >> 2u;
      let ox = bx * 2u + (subIdx & 1u);
      let oy = by * 2u + (subIdx >> 1u);
      let cellIdx = oy * GI_OCT_SIZE + ox;

      let jitter = gi_probe_blue_noise(probeCoord, cellIdx, frame);
      let subPos = clamp(jitter, vec2f(0.08), vec2f(0.92));
      let octE = ((vec2f(f32(ox), f32(oy)) + subPos) / f32(GI_OCT_SIZE)) * 2.0 - vec2f(1.0);
      var localDir = gi_hemi_oct_decode(octE);
      if localDir.z < 0.03 {
        localDir = normalize(vec3f(localDir.xy, 0.03));
      }
      let basis = gi_probe_basis(n);
      rayDir = normalize(basis * localDir);

      // Bias 1 fine voxel (0.1 m) along geometric normal (design §3.3).
      let origin = geom.positionDepth.xyz + n * 0.1;
      let hit = gi_screen_trace(
        origin,
        rayDir,
        32.0,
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
        safeOrigin = hit.safeWorldOrigin;
        missReason = hit.missReason;
        startT = min(length(safeOrigin - geom.positionDepth.xyz), GI_OCT_DIST_MAX_HIT);
        isMiss = true;
      }
      let packedStartT = pack2x16float(vec2f(0.0, startT)) & 0xffff0000u;
      gi_probe_ray_dirs[idx] = cellIdx | 64u | prioBits | packedStartT;
    } else {
      gi_probe_ray_dirs[idx] = 0u;
    }
  }
${compactEmit}
}
`;
}

/** Pass 2-Prep: 1-workgroup indirect dispatch argument builder (0.003 ms). */
export function giScreenProbePrepareWgsl(): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read> gi_probe_counters: array<u32>;
@group(0) @binding(1) var<storage, read_write> gi_probe_indirect: array<u32>;

@compute @workgroup_size(1)
fn gi_screen_probe_prepare() {
  let missCount = gi_probe_counters[0];
  let hitCount = gi_probe_counters[1];
  // Indirect args 0 (offset 0): world trace (workgroup_size 64)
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
`;
}

/** Pass 2B1: Indirect World SDF Trace + WRC Far-Field Truncation + Surface Cache Lookup (scope 242).
 * Only dispatched for screen-miss rays; traces near-field SDF up to `wrcNear` (8.5 m), queries
 * `gi_wrc_sample` O(1) beyond `R_near`, and falls back to continuing SDF trace when WRC corners
 * are unready or wall-occluded (strict Anchor A2/A3 semantics). */
export function giScreenProbeWorldTraceWgsl(physical: boolean): string {
  return /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${giWorldEnvironmentWgsl(physical)}
${SHARED_STRUCTS_WGSL}
${giWorldRadianceCacheSampleWgsl(3, 3)}

@group(3) @binding(0) var<storage, read> gi_probe_ray_queue: array<GiScreenProbeQueueItem>;
@group(3) @binding(1) var<storage, read> gi_probe_counters: array<u32>;
@group(3) @binding(2) var<storage, read_write> gi_probe_ray_samples: array<vec2u>;

@compute @workgroup_size(64)
fn gi_screen_probe_world_trace(@builtin(global_invocation_id) id: vec3u) {
  let count = gi_probe_counters[0];
  if id.x >= count || id.x >= arrayLength(&gi_probe_ray_queue) {
    return;
  }
  let item = gi_probe_ray_queue[id.x];
  // Check upfront whether WRC is ready at R_near (kept active across lighting-change events too:
  // WRC refreshes nearby L0 probes with 64 rays on frame 0 so radiance transitions monotonically
  // with zero bypass dip). Near-wall corners that fail WRC visibility fall back to continuing SDF.
  let wrcActive = gi_wrc_params.origin0.w != 0;
  let wrcNear = max(gi_wrc_params.cfg.z, 1.0);
  let wrcPos = item.point + item.vector * wrcNear;
  let useWrc = wrcActive && gi_wrc_has_ready(wrcPos);
  let traceMax = select(64.0, wrcNear, useWrc);
  var hit = gi_world_trace(item.point, item.vector, traceMax);
  var distOffset = 0.0;
  if useWrc && hit.kind == ${GI_WORLD_TRACE_KIND.unknown}u && hit.t >= wrcNear - 0.01 {
    let wrc = gi_wrc_sample(wrcPos, item.vector);
    if wrc.ready {
      let outDist = select(
        min(hit.t + wrc.hitDist, GI_OCT_DIST_MAX_HIT),
        GI_OCT_DIST_SKY_VALUE,
        wrc.skyFrac >= 0.5
      );
      gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(wrc.radiance, outDist);
      return;
    }
    distOffset = hit.t;
    hit = gi_world_trace(wrcPos, item.vector, max(64.0 - distOffset, 0.1));
  }
  if hit.kind == ${GI_WORLD_TRACE_KIND.hit}u {
    let rad = gi_world_radiance(hit.position, hit.normal);
    if rad.ready {
      gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(
        rad.Lo,
        min(max(distOffset + hit.t, 0.0), GI_OCT_DIST_MAX_HIT)
      );
    } else {
      gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_unknown_sample();
    }
  } else if hit.kind == ${GI_WORLD_TRACE_KIND.escape}u {
    let sky = max(gi_environment(item.point, item.vector), vec3f(0.0));
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(sky, GI_OCT_DIST_SKY_VALUE);
  } else {
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_unknown_sample();
  }
}
`;
}

/** Pass 2B2: Indirect Screen-Hit Surface Cache Lookup (scope 243).
 * Zero SDF bindings; resolves screen-space hits stored at the tail of `rayQueue`. */
export function giScreenProbeScreenResolveWgsl(): string {
  return /* wgsl */ `
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${SHARED_STRUCTS_WGSL}

@group(0) @binding(0) var<storage, read> gi_probe_ray_queue: array<GiScreenProbeQueueItem>;
@group(0) @binding(1) var<storage, read> gi_probe_counters: array<u32>;
@group(0) @binding(2) var<storage, read_write> gi_probe_ray_samples: array<vec2u>;

@compute @workgroup_size(64)
fn gi_screen_probe_screen_resolve(@builtin(global_invocation_id) id: vec3u) {
  let count = gi_probe_counters[1];
  let qLen = arrayLength(&gi_probe_ray_queue);
  if id.x >= count || id.x >= qLen {
    return;
  }
  let item = gi_probe_ray_queue[qLen - 1u - id.x];
  let rad = gi_world_radiance(item.point, item.vector);
  if rad.ready {
    let dist = clamp(bitcast<f32>(item.flags), 0.0, GI_OCT_DIST_MAX_HIT);
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(rad.Lo, dist);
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
export function giScreenProbeOctTemporalWgsl(): string {
  return /* wgsl */ `
${SHARED_STRUCTS_WGSL}

@group(0) @binding(0) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(1) var<storage, read> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(0) @binding(2) var<storage, read> gi_probe_ray_samples: array<vec2u>;
@group(0) @binding(3) var<storage, read> gi_probe_ray_dirs: array<u32>;
@group(0) @binding(4) var gi_oct_prev: texture_2d<f32>;
@group(0) @binding(5) var gi_prev_meta: texture_2d<f32>;
@group(0) @binding(6) var gi_prev_age: texture_2d<u32>;
@group(0) @binding(7) var gi_oct_cur: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var gi_cur_age: texture_storage_2d<r32uint, write>;

var<workgroup> wg_new_rad: array<vec3f, 64>;
var<workgroup> wg_new_dist: array<f32, 64>;
var<workgroup> wg_new_prio: array<u32, 64>;
var<workgroup> wg_valid_rays: atomic<u32>;
var<workgroup> wg_prev_coord: vec2i;
var<workgroup> wg_prev_valid: u32;
var<workgroup> wg_prev_normal: vec3f;
var<workgroup> wg_prev_hist: f32;
var<workgroup> wg_out_hist: f32;
var<workgroup> wg_out_stale: f32;
var<workgroup> wg_expire_all: u32;

@compute @workgroup_size(8, 8)
fn gi_screen_probe_oct_temporal(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let grid = gi_probe_params.dims.zw;
  let probeCoord = wgId.xy;
  if any(probeCoord >= grid) {
    return;
  }
  let probeIdx = probeCoord.y * grid.x + probeCoord.x;
  let geom = gi_probe_geometry[probeIdx];
  let octPixel = vec2i(probeCoord * GI_OCT_SIZE + localId.xy);
  let probeValid = geom.normalValid.w > 0.5;

  // 1. Initialize shared incoming-ray slots and ingest this frame's spp rays.
  wg_new_rad[lid] = vec3f(0.0);
  wg_new_dist[lid] = GI_OCT_DIST_UNKNOWN;
  wg_new_prio[lid] = 0u;
  if lid == 0u {
    atomicStore(&wg_valid_rays, 0u);
    wg_prev_valid = 0u;
    wg_prev_coord = vec2i(0);
    wg_prev_normal = vec3f(0.0, 1.0, 0.0);
    wg_prev_hist = 0.0;
    wg_out_hist = 0.0;
    wg_out_stale = 0.0;
    wg_expire_all = 0u;
  }
  workgroupBarrier();

  let spp = gi_probe_params.cfg.y;
  let baseRay = probeIdx * spp;
  if probeValid && lid < spp {
    let dirInfo = gi_probe_ray_dirs[baseRay + lid];
    if (dirInfo & 64u) != 0u {
      let cellIdx = dirInfo & 63u;
      let startT = unpack2x16float(dirInfo).y;
      let packed = gi_probe_ray_samples[baseRay + lid];
      let rg = unpack2x16float(packed.x);
      let bd = unpack2x16float(packed.y);
      let rawDist = bd.y;
      if rawDist >= 0.0 {
        var rad = max(vec3f(rg.x, rg.y, bd.x), vec3f(0.0));
        // Soft firefly luminance clamp in internal 1024x units (24.0 linear).
        let rayLum = dot(rad, vec3f(0.2126, 0.7152, 0.0722));
        let maxLum = 24.0 * GI_PROBE_INTERNAL_SCALE;
        if rayLum > maxLum {
          rad *= maxLum / rayLum;
        }
        let totalDist = select(
          min(rawDist + startT, GI_OCT_DIST_MAX_HIT),
          GI_OCT_DIST_SKY_VALUE,
          rawDist >= GI_OCT_DIST_SKY_THRESHOLD
        );
        wg_new_rad[cellIdx] = rad;
        wg_new_dist[cellIdx] = totalDist;
        wg_new_prio[cellIdx] = dirInfo & 384u;
        atomicAdd(&wg_valid_rays, 1u);
      }
    }
  }
  workgroupBarrier();

  let curN = select(vec3f(0.0, 1.0, 0.0), geom.normalValid.xyz, probeValid);
  let resetHistory = gi_probe_params.flags.x != 0u;
  let lightingResponseStage = gi_probe_params.flags.y;
  let lightingResponse = lightingResponseStage != 0u;
  let maxHistory = f32(max(gi_probe_params.flags.w, 1u));

  // 2. Thread 0 reprojects probe into previous frame's grid & computes history/retirement state.
  if lid == 0u {
    if !probeValid {
      wg_expire_all = 1u;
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
            let frame = gi_probe_params.cfg.z;
            let r2x = fract(0.5 + f32(frame) * 0.7548776662 + f32((probeCoord.x ^ (probeCoord.y * 3u)) & 7u) * 0.125);
            let r2y = fract(0.5 + f32(frame) * 0.5698402910 + f32(((probeCoord.x * 5u) ^ probeCoord.y) & 7u) * 0.125);
            let jitCore = max(tileU / 4u, 1u);
            let jitMargin = (tileU - jitCore) / 2u;
            let curJitOff = vec2f(
              f32(jitMargin + min(u32(r2x * f32(jitCore)), jitCore - 1u)),
              f32(jitMargin + min(u32(r2y * f32(jitCore)), jitCore - 1u))
            );
            let curPxF = vec2f(probeCoord) * tileF + curJitOff + vec2f(0.5);
            var pGridF = (prevPx - vec2f(anchorOff)) / tileF;
            let isStatic = all(abs(prevPx - curPxF) < vec2f(0.75));
            if isStatic {
              pGridF = vec2f(probeCoord);
            }
            let prevExpectedDepth = prevClip.w;
            var bestScore = -1.0;
            var bestAt = vec2i(0);
            var bestN = curN;
            var bestHist = 0.0;

            if isStatic {
              let at = clamp(vec2i(probeCoord), vec2i(0), vec2i(prevGrid) - vec2i(1));
              let pm = textureLoad(gi_prev_meta, at, 0);
              if pm.a > 0.0 && pm.b > 0.0 {
                let relD = abs(pm.b - prevExpectedDepth) / max(prevExpectedDepth, 0.1);
                let pn = gi_probe_oct_decode(pm.xy);
                let nd = dot(pn, curN);
                let age = unpack2x16float(textureLoad(gi_prev_age, at, 0).x);
                if relD <= 0.18 && nd >= 0.72 && age.x > 0.0 {
                  bestScore = 10.0;
                  bestAt = at;
                  bestN = pn;
                  bestHist = age.x;
                }
              }
            }
            if bestScore < 0.0 {
              let pBase = vec2i(floor(pGridF));
              let frac = pGridF - floor(pGridF);
              for (var dy = 0; dy <= 1; dy++) {
                for (var dx = 0; dx <= 1; dx++) {
                  let at = clamp(pBase + vec2i(dx, dy), vec2i(0), vec2i(prevGrid) - vec2i(1));
                  let pm = textureLoad(gi_prev_meta, at, 0);
                  if pm.a <= 0.0 || pm.b <= 0.0 {
                    continue;
                  }
                  let pn = gi_probe_oct_decode(pm.xy);
                  let nd = dot(pn, curN);
                  let maxRel = select(0.14, 0.22, nd >= 0.85);
                  let relD = abs(pm.b - prevExpectedDepth) / max(prevExpectedDepth, 0.1);
                  if relD > maxRel || nd < 0.72 {
                    continue;
                  }
                  let age = unpack2x16float(textureLoad(gi_prev_age, at, 0).x);
                  if age.x <= 0.0 {
                    continue;
                  }
                  let bilin = select(1.0 - frac.x, frac.x, dx == 1) * select(1.0 - frac.y, frac.y, dy == 1);
                  let score = max(bilin, 0.05) * exp(-relD * 18.0) * pow(nd, 6.0);
                  if score > bestScore {
                    bestScore = score;
                    bestAt = at;
                    bestN = pn;
                    bestHist = age.x;
                  }
                }
              }
            }
            if bestScore > 0.0 {
              wg_prev_valid = 1u;
              wg_prev_coord = bestAt;
              wg_prev_normal = bestN;
              wg_prev_hist = bestHist;
            }
          }
        }
      }

      let validCount = atomicLoad(&wg_valid_rays);
      let hasPrev = wg_prev_valid != 0u;
      if validCount > 0u {
        let responseCap = select(1.5, 6.0, lightingResponseStage >= 2u);
        let effPrev = select(wg_prev_hist, min(wg_prev_hist, responseCap), lightingResponse);
        wg_out_hist = min(select(0.0, effPrev, hasPrev) + 1.0, maxHistory);
        wg_out_stale = 0.0;
      } else if hasPrev && lightingResponseStage != 1u {
        let rem = wg_prev_hist * 0.75 - 1.0;
        if rem >= 1.0 {
          wg_out_hist = rem;
          wg_out_stale = 1.0;
        } else {
          wg_out_hist = 0.0;
          wg_out_stale = 0.0;
          wg_expire_all = 1u;
        }
      } else {
        wg_out_hist = 0.0;
        wg_out_stale = 0.0;
        wg_expire_all = 1u;
      }
      textureStore(gi_cur_age, vec2i(probeCoord), vec4u(pack2x16float(vec2f(wg_out_hist, wg_out_stale)), 0u, 0u, 0u));
    }
  }
  workgroupBarrier();

  if !probeValid || wg_expire_all != 0u {
    textureStore(gi_oct_cur, octPixel, vec4f(0.0, 0.0, 0.0, GI_OCT_DIST_UNKNOWN));
    return;
  }

  // 3. Per-cell temporal merge across all 64 hemisphere directions in parallel.
  var prevRad = vec3f(0.0);
  var prevDist = GI_OCT_DIST_UNKNOWN;
  if wg_prev_valid != 0u {
    var prevCell = vec2i(localId.xy);
    let prevN = wg_prev_normal;
    if dot(curN, prevN) < 0.998 || ((curN.z >= 0.0) != (prevN.z >= 0.0)) {
      let cellE = ((vec2f(localId.xy) + vec2f(0.5)) / f32(GI_OCT_SIZE)) * 2.0 - vec2f(1.0);
      let curBasis = gi_probe_basis(curN);
      let worldDir = normalize(curBasis * gi_hemi_oct_decode(cellE));
      let prevBasis = gi_probe_basis(prevN);
      let prevLocal = vec3f(dot(worldDir, prevBasis[0]), dot(worldDir, prevBasis[1]), dot(worldDir, prevBasis[2]));
      if prevLocal.z > 0.01 {
        let pOctUv = gi_hemi_oct_encode(prevLocal) * 0.5 + vec2f(0.5);
        prevCell = clamp(vec2i(floor(pOctUv * f32(GI_OCT_SIZE))), vec2i(0), vec2i(i32(GI_OCT_SIZE) - 1));
      } else {
        prevCell = vec2i(-1);
      }
    }
    if prevCell.x >= 0 {
      let pv = textureLoad(gi_oct_prev, wg_prev_coord * i32(GI_OCT_SIZE) + prevCell, 0);
      if pv.a >= 0.0 {
        prevRad = max(pv.rgb, vec3f(0.0));
        prevDist = pv.a;
      }
    }
  }

  let newRad = wg_new_rad[lid];
  let newDist = wg_new_dist[lid];
  let hasNew = newDist >= 0.0;
  let hasPrevCell = prevDist >= 0.0;

  var outRad = vec3f(0.0);
  var outDist = GI_OCT_DIST_UNKNOWN;
  if hasNew && hasPrevCell {
    // Match wall-clock EMA time constant (~25-80 frames) across priority (2/1-frame refresh),
    // uniform (8/2-frame refresh), and background (10/7-frame refresh) cells -> low static variance
    // with zero asymmetric EMA bias (disocclusion starts at alpha=1, lightingResponse overrides to 0.80/0.45).
    let pMode = wg_new_prio[lid];
    let prioPeriod = select(2.0, 1.0, spp >= 16u);
    let bgCells = select(60.0, 56.0, spp >= 16u);
    let bgRays = select(f32(max(spp - 2u, 1u)), f32(max(spp - 8u, 1u)), spp >= 16u);
    let cellPeriod = select(
      select(max(64.0 / f32(max(spp, 1u)), 1.0), prioPeriod, pMode == 128u),
      max(bgCells / bgRays, 1.0),
      pMode == 256u
    );
    let minAlpha = clamp(cellPeriod / 64.0, 0.04, 0.15);
    let cellHits = 1.0 + wg_out_hist / cellPeriod;
    let steadyAlpha = clamp(1.0 / cellHits, minAlpha, 1.0);
    let respAlpha = select(0.80, 0.45, lightingResponseStage >= 2u);
    let alpha = select(steadyAlpha, respAlpha, lightingResponse);
    outRad = mix(prevRad, newRad, alpha);
    let bothFinite = prevDist < GI_OCT_DIST_SKY_THRESHOLD && newDist < GI_OCT_DIST_SKY_THRESHOLD;
    outDist = select(newDist, mix(prevDist, newDist, max(alpha, 0.35)), bothFinite);
  } else if hasNew {
    outRad = newRad;
    outDist = newDist;
  } else if hasPrevCell {
    outRad = prevRad;
    outDist = prevDist;
  }

  textureStore(gi_oct_cur, octPixel, vec4f(clamp(outRad, vec3f(0.0), vec3f(65000.0)), outDist));
}
`;
}

/** Pass 3B: Workgroup Shared-Memory 3x3 Parallax-Corrected Directional Reuse + Exact SH-L1 Integration (scope 234).
 * 1 workgroup (8x8 = 64 threads) = 1 probe. Each thread gathers its hemisphere octahedral direction
 * across 3x3 coplanar neighbors with hit-point parallax reprojection and back-face leak rejection,
 * then reduces all 64 solid-angle-weighted cells in shared memory directly into UnifSH-L1.
 * Eliminates the 64-px À-Trous scalar SH blur passes completely. */
export function giScreenProbeOctSpatialShWgsl(): string {
  return /* wgsl */ `
${SHARED_STRUCTS_WGSL}

@group(0) @binding(0) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(1) var<storage, read> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(0) @binding(2) var gi_oct_cur: texture_2d<f32>;
@group(0) @binding(3) var gi_cur_meta: texture_2d<f32>;
@group(0) @binding(4) var gi_cur_age: texture_2d<u32>;
@group(0) @binding(5) var gi_out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(6) var gi_out_sh1: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(7) var gi_out_meta: texture_storage_2d<rgba16float, write>;

var<workgroup> wg_nbr_pos: array<vec3f, 9>;
var<workgroup> wg_nbr_norm: array<vec3f, 9>;
var<workgroup> wg_nbr_t: array<vec3f, 9>;
var<workgroup> wg_nbr_b: array<vec3f, 9>;
var<workgroup> wg_nbr_weight: array<f32, 9>;
var<workgroup> wg_nbr_coord: array<vec2i, 9>;
var<workgroup> wg_center_hist: f32;
var<workgroup> wg_center_stale: f32;
var<workgroup> wg_center_meta: vec4f;

var<workgroup> wg_sh_r: array<vec4f, 64>;
var<workgroup> wg_sh_g: array<vec4f, 64>;
var<workgroup> wg_sh_b: array<vec4f, 64>;
var<workgroup> wg_aux: array<vec2f, 64>; // x=skyWeightedOmega, y=validOmega

// 3x3 coplanar directional gather footprint (+-16 px) paired with R2 QMC SurfaceCache & G6-W WRC.
const GI_OCT_REUSE_OFFS = array<vec2i, 9>(
  vec2i(0, 0),
  vec2i(-1, 0), vec2i(1, 0), vec2i(0, -1), vec2i(0, 1),
  vec2i(-1, -1), vec2i(1, -1), vec2i(-1, 1), vec2i(1, 1)
);

@compute @workgroup_size(8, 8)
fn gi_screen_probe_oct_spatial_sh(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let grid = gi_probe_params.dims.zw;
  let probeCoord = vec2i(wgId.xy);
  if any(wgId.xy >= grid) {
    return;
  }
  let centerIdx = wgId.y * grid.x + wgId.x;
  let cGeom = gi_probe_geometry[centerIdx];

  // Threads 0..8 cooperatively load the 9-tap wide neighbor geometries with plane-distance & midpoint guards.
  if lid == 0u {
    wg_center_meta = textureLoad(gi_cur_meta, probeCoord, 0);
    let age = unpack2x16float(textureLoad(gi_cur_age, probeCoord, 0).x);
    wg_center_hist = age.x;
    wg_center_stale = age.y;
  }
  if lid < 9u {
    let off = GI_OCT_REUSE_OFFS[lid];
    let at = probeCoord + off;
    wg_nbr_coord[lid] = at;
    wg_nbr_pos[lid] = vec3f(0.0);
    wg_nbr_norm[lid] = vec3f(0.0, 1.0, 0.0);
    wg_nbr_weight[lid] = 0.0;
    if cGeom.normalValid.w > 0.5 && all(at >= vec2i(0)) && all(at < vec2i(grid)) {
      let nIdx = u32(at.y) * grid.x + u32(at.x);
      let nGeom = gi_probe_geometry[nIdx];
      if nGeom.normalValid.w > 0.5 {
        if lid == 0u {
          let cb = gi_probe_basis(nGeom.normalValid.xyz);
          wg_nbr_pos[lid] = nGeom.positionDepth.xyz;
          wg_nbr_norm[lid] = nGeom.normalValid.xyz;
          wg_nbr_t[lid] = cb[0];
          wg_nbr_b[lid] = cb[1];
          wg_nbr_weight[lid] = 1.0;
        } else {
          let cPos = cGeom.positionDepth.xyz;
          let cDepth = cGeom.positionDepth.w;
          let cN = cGeom.normalValid.xyz;
          let nPos = nGeom.positionDepth.xyz;
          let nN = nGeom.normalValid.xyz;
          let nDot = dot(nN, cN);
          let relD = abs(nGeom.positionDepth.w - cDepth) / max(cDepth, 0.1);
          // Plane-distance gate preserves grazing coplanar walls while blocking 0.22 m thin walls & steps.
          let planeDist = abs(dot(nPos - cPos, cN));
          let maxPlane = max(0.12, cDepth * 0.025);
          if nDot >= 0.78 && relD <= 0.22 && planeDist <= maxPlane {
            let d2 = f32(off.x * off.x + off.y * off.y);
            let spatial = exp(-d2 * 0.12);
            let w = spatial * exp(-planeDist / max(maxPlane * 0.5, 0.04)) * pow(nDot, 6.0);
            let nb = gi_probe_basis(nN);
            wg_nbr_pos[lid] = nPos;
            wg_nbr_norm[lid] = nN;
            wg_nbr_t[lid] = nb[0];
            wg_nbr_b[lid] = nb[1];
            wg_nbr_weight[lid] = w;
          }
        }
      }
    }
  }
  workgroupBarrier();

  let probeValid = cGeom.normalValid.w > 0.5 && wg_center_meta.a > 0.0 && wg_center_meta.b > 0.0;

  wg_sh_r[lid] = vec4f(0.0);
  wg_sh_g[lid] = vec4f(0.0);
  wg_sh_b[lid] = vec4f(0.0);
  wg_aux[lid] = vec2f(0.0);

  if probeValid {
    let cPos = cGeom.positionDepth.xyz;
    let cN = cGeom.normalValid.xyz;

    // Direction & exact solid angle of this thread's hemisphere octahedral cell.
    let cellE = ((vec2f(localId.xy) + vec2f(0.5)) / f32(GI_OCT_SIZE)) * 2.0 - vec2f(1.0);
    let localDir = gi_hemi_oct_decode(cellE);
    let dCenter = normalize(wg_nbr_t[0] * localDir.x + wg_nbr_b[0] * localDir.y + cN * localDir.z);
    let dOmega = gi_hemi_oct_cell_solid_angle(cellE);

    let cVal = textureLoad(gi_oct_cur, probeCoord * i32(GI_OCT_SIZE) + vec2i(localId.xy), 0);
    let cValid = cVal.a >= 0.0;
    let cIsSky = cVal.a >= GI_OCT_DIST_SKY_THRESHOLD;
    let cHitDist = cVal.a;

    var radAcc = select(vec3f(0.0), max(cVal.rgb, vec3f(0.0)), cValid);
    var skyAcc = select(0.0, select(0.0, 1.0, cIsSky), cValid);
    var wAcc = select(0.0, 1.0, cValid);
    var tapCount = select(0u, 1u, cValid);
    var maxTapLum = select(0.0, dot(max(cVal.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)), cValid);
    var maxTapRad = select(vec3f(0.0), max(cVal.rgb, vec3f(0.0)), cValid);
    var maxTapSky = select(0.0, select(0.0, 1.0, cIsSky), cValid);
    var maxTapW = select(0.0, 1.0, cValid);

    // Parallax-corrected directional gather across 3x3 coplanar neighbors.
    for (var k = 1u; k < 9u; k++) {
      let nw = wg_nbr_weight[k];
      if nw <= 1e-4 {
        continue;
      }
      let nPos = wg_nbr_pos[k];
      let nN = wg_nbr_norm[k];
      let nCoord = wg_nbr_coord[k];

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

      var nCell = vec2i(localId.xy);
      let sameFrame = dot(nN, cN) >= 0.998 && ((nN.z >= 0.0) == (cN.z >= 0.0)) && dot(dFromNbr, dCenter) >= 0.998;
      if !sameFrame {
        let nLocal = vec3f(dot(dFromNbr, wg_nbr_t[k]), dot(dFromNbr, wg_nbr_b[k]), dot(dFromNbr, nN));
        if nLocal.z <= 0.01 {
          continue;
        }
        let nOctUv = gi_hemi_oct_encode(nLocal) * 0.5 + vec2f(0.5);
        nCell = clamp(vec2i(floor(nOctUv * f32(GI_OCT_SIZE))), vec2i(0), vec2i(i32(GI_OCT_SIZE) - 1));
      }

      let nVal = textureLoad(gi_oct_cur, nCoord * i32(GI_OCT_SIZE) + nCell, 0);
      if nVal.a < 0.0 {
        continue;
      }
      var parallaxW = 1.0;
      if nVal.a < GI_OCT_DIST_SKY_THRESHOLD {
        // Back-projection leak guard: verify neighbor's hit point lies in front of center's surface
        // and agrees angularly with dCenter (isolates tight contact corners without leaking).
        let pHitN = nPos + dFromNbr * nVal.a;
        let fromCenter = pHitN - cPos;
        let fcLen = length(fromCenter);
        if fcLen <= 0.03 || dot(fromCenter, cN) <= 0.0 {
          continue;
        }
        let cosAng = dot(fromCenter / fcLen, dCenter);
        if cosAng < 0.80 {
          continue;
        }
        let angNorm = saturate((cosAng - 0.80) * 5.0);
        parallaxW = angNorm * angNorm;
      }

      let w = nw * parallaxW;
      let tapRad = max(nVal.rgb, vec3f(0.0));
      let tapSky = select(0.0, 1.0, nVal.a >= GI_OCT_DIST_SKY_THRESHOLD);
      let tapLum = dot(tapRad, vec3f(0.2126, 0.7152, 0.0722));
      if tapLum > maxTapLum {
        maxTapLum = tapLum;
        maxTapRad = tapRad;
        maxTapSky = tapSky;
        maxTapW = w;
      }
      radAcc += tapRad * w;
      skyAcc += tapSky * w;
      wAcc += w;
      tapCount += 1u;
    }

    // Single-outlier firefly trim: only reject genuine high-energy spikes (> 0.5 linear radiance
    // in 1024x internal units AND > 8x coplanar neighbors) so low-luminance corridor bounces are
    // never biased down when temporal history is low (e.g. during lightingResponse or roaming).
    if tapCount >= 6u && wAcc > maxTapW + 1e-4 {
      let remW = wAcc - maxTapW;
      let remMeanLum = dot(max(radAcc - maxTapRad * maxTapW, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) / remW;
      if maxTapLum > max(remMeanLum * 8.0, 0.5 * GI_PROBE_INTERNAL_SCALE) {
        radAcc -= maxTapRad * maxTapW;
        skyAcc -= maxTapSky * maxTapW;
        wAcc = remW;
      }
    }

    // Write solid-angle-weighted SH-L1 cell contributions to shared memory.
    if wAcc > 1e-4 {
      let cellRad = radAcc / wAcc;
      let cellSky = skyAcc / wAcc;
      wg_sh_r[lid] = vec4f(cellRad.r, cellRad.r * dCenter) * dOmega;
      wg_sh_g[lid] = vec4f(cellRad.g, cellRad.g * dCenter) * dOmega;
      wg_sh_b[lid] = vec4f(cellRad.b, cellRad.b * dCenter) * dOmega;
      wg_aux[lid] = vec2f(cellSky * dOmega, dOmega);
    }
  }
  workgroupBarrier();

  // 6-step parallel tree reduction (64 -> 1) inside workgroup shared memory.
  for (var stride = 32u; stride > 0u; stride >>= 1u) {
    if lid < stride {
      wg_sh_r[lid] += wg_sh_r[lid + stride];
      wg_sh_g[lid] += wg_sh_g[lid + stride];
      wg_sh_b[lid] += wg_sh_b[lid + stride];
      wg_aux[lid] += wg_aux[lid + stride];
    }
    workgroupBarrier();
  }

  if lid == 0u {
    let omegaSum = wg_aux[0].y;
    if probeValid && omegaSum > 1e-4 && wg_center_hist > 0.0 {
      let invOmega = 0.5 / omegaSum;
      let sh_r = wg_sh_r[0] * invOmega;
      let sh_g = wg_sh_g[0] * invOmega;
      let sh_b = wg_sh_b[0] * invOmega;
      let skyVis = clamp(wg_aux[0].x / omegaSum, 0.0, 1.0);
      let coverage = saturate(omegaSum / 6.28318530718);
      let maxHistory = f32(max(gi_probe_params.flags.w, 1u));
      let histNorm = saturate(wg_center_hist / maxHistory);
      let staleAtten = select(1.0, 0.5, wg_center_stale > 0.5);
      let confidence = saturate(coverage * max(saturate(wg_center_hist / 3.0), 0.50) * staleAtten);
      let reactivity = select(0.0, 0.5, gi_probe_params.flags.y != 0u);
      textureStore(gi_out_sh0, probeCoord, gi_probe_pack_sh0(sh_r, sh_g));
      textureStore(gi_out_sh1, probeCoord, gi_probe_pack_sh1(sh_b, skyVis, confidence, reactivity, histNorm));
      textureStore(gi_out_meta, probeCoord, wg_center_meta);
    } else {
      textureStore(gi_out_sh0, probeCoord, vec4u(0u));
      textureStore(gi_out_sh1, probeCoord, vec4u(0u));
      textureStore(gi_out_meta, probeCoord, vec4f(wg_center_meta.xyz, 0.0));
    }
  }
}
`;
}

/** Pass 3C / 3D: Coplanar Probe-Space SH-L1 Spatial Filter (120x68 probes, ~0.04 ms/pass).
 * Widens coplanar flat-surface sample sharing past Pass 3B's 3x3 directional footprint without
 * bleeding across corners, thin walls, or doorways via exact 3D plane distance + normal gate +
 * midpoint coplanarity barrier along every step >= 2 offset. */
export function giScreenProbeShSpatialWgsl(step: number): string {
  const stepI = Math.max(1, Math.floor(step));
  return /* wgsl */ `
${SHARED_STRUCTS_WGSL}

@group(0) @binding(0) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(1) var<storage, read> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(0) @binding(2) var gi_in_sh0: texture_2d<u32>;
@group(0) @binding(3) var gi_in_sh1: texture_2d<u32>;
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
  if worldDist > max(1.2, cDepth * 0.40) {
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
  let cRaw0 = textureLoad(gi_in_sh0, center, 0);
  let cRaw1 = textureLoad(gi_in_sh1, center, 0);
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
  if cSc.y <= 1e-4 {
    textureStore(gi_out_sh0, center, cRaw0);
    textureStore(gi_out_sh1, center, cRaw1);
    return;
  }

  let cPos = cGeom.positionDepth.xyz;
  let cN = cGeom.normalValid.xyz;
  let cDepth = cMeta.b;
  let maxPlane = max(0.05, cDepth * 0.025);
  let cRh = unpack2x16float(cRaw1.w);

  var sh_r = vec4f(unpack2x16float(cRaw0.x), unpack2x16float(cRaw0.y));
  var sh_g = vec4f(unpack2x16float(cRaw0.z), unpack2x16float(cRaw0.w));
  var sh_b = vec4f(unpack2x16float(cRaw1.x), unpack2x16float(cRaw1.y));
  var skyAcc = cSc.x;
  var confAcc = cSc.y;
  var totalW = 1.0;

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
      let r1 = textureLoad(gi_in_sh1, nCoord, 0);
      let sc = unpack2x16float(r1.z);
      if sc.y <= 1e-4 {
        continue;
      }
      let r0 = textureLoad(gi_in_sh0, nCoord, 0);
      let spatialW = select(0.55, 0.80, dx == 0 || dy == 0);
      let w = spatialW * geoW * max(sc.y, 0.05);
      sh_r += vec4f(unpack2x16float(r0.x), unpack2x16float(r0.y)) * w;
      sh_g += vec4f(unpack2x16float(r0.z), unpack2x16float(r0.w)) * w;
      sh_b += vec4f(unpack2x16float(r1.x), unpack2x16float(r1.y)) * w;
      skyAcc += sc.x * w;
      confAcc += sc.y * w;
      totalW += w;
    }
  }

  let inv = 1.0 / totalW;
  textureStore(gi_out_sh0, center, gi_probe_pack_sh0(sh_r * inv, sh_g * inv));
  textureStore(gi_out_sh1, center, gi_probe_pack_sh1(sh_b * inv, skyAcc * inv, confAcc * inv, cRh.x, cRh.y));
}
`;
}

/** Pass 5A: Lightweight Pixel-Level Edge Resolve + Short Temporal Stabilization + World Cache Fallback.
 * Consumes Pass 3B's clean directional-reused 16x16 SH-L1 probes directly (no 64 px À-Trous blur),
 * preserves sub-16px thin pillars/creases via exact receiver depth/normal bilateral upsampling,
 * and falls back to read-only 2x2 tangent-plane `gi_world_irradiance` only on true coverage gaps. */
export function giPixelTemporalResolveWgsl(): string {
  return /* wgsl */ `
${GI_VIEW_WINNER_READER_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${SHARED_STRUCTS_WGSL}

struct GiPixelDenoiseParams {
  dims: vec4u,       // x=internalW, y=internalH, z=probeW, w=probeH
  pixelGrid: vec4u,  // x=pixelW, y=pixelH, z=div, w=probeTile
  flags: vec4u,      // x=resetHistory, y=lightingResponse, z=maxPixelHist, w=frameIndex
  prevGrid: vec4u,   // x=prevPixelW, y=prevPixelH, z=0, w=0
  prevViewProjection: mat4x4f,
}

@group(2) @binding(0) var<uniform> gi_px_params: GiPixelDenoiseParams;
@group(2) @binding(1) var gi_probe_sh0: texture_2d<u32>;
@group(2) @binding(2) var gi_probe_sh1: texture_2d<u32>;
@group(2) @binding(3) var gi_probe_meta: texture_2d<f32>;
@group(2) @binding(4) var gi_prev_px_sh0: texture_2d<u32>;
@group(2) @binding(5) var gi_prev_px_sh1: texture_2d<u32>;
@group(2) @binding(6) var gi_prev_px_meta: texture_2d<f32>;
@group(2) @binding(7) var gi_cur_px_sh0: texture_storage_2d<rgba32uint, write>;
@group(2) @binding(8) var gi_cur_px_sh1: texture_storage_2d<rgba32uint, write>;
@group(2) @binding(9) var gi_cur_px_meta: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn gi_pixel_temporal_resolve(@builtin(global_invocation_id) id: vec3u) {
  let pxGrid = gi_px_params.pixelGrid.xy;
  if any(id.xy >= pxGrid) {
    return;
  }
  let outCoord = vec2i(id.xy);
  let ext = gi_px_params.dims.xy;
  let div = max(gi_px_params.pixelGrid.z, 1u);
  let fullPx = min(id.xy * div + vec2u(div / 2u), ext - vec2u(1u));
  let receiver = gi_view_read_winner(fullPx);
  if !(receiver.positionDepth.w > 0.0) {
    textureStore(gi_cur_px_sh0, outCoord, vec4u(0u));
    textureStore(gi_cur_px_sh1, outCoord, vec4u(0u));
    textureStore(gi_cur_px_meta, outCoord, vec4f(0.0));
    return;
  }

  let worldPos = receiver.positionDepth.xyz;
  let viewDepth = receiver.positionDepth.w;
  let geoN = normalize(receiver.normalPlane.xyz);
  let outMeta = vec4f(gi_probe_oct_encode(geoN), viewDepth, 1.0);

  // 1. Bilateral spatial resolve from 16x16 probe grid + neighborhood luminance bounds.
  let probeGrid = vec2i(gi_px_params.dims.zw);
  let tileF = f32(max(gi_px_params.pixelGrid.w, 1u));
  let pGridF = (vec2f(fullPx) + vec2f(0.5)) / tileF - vec2f(0.5);
  let pBase = vec2i(floor(pGridF));
  let frac = pGridF - floor(pGridF);

  var cur_r = vec4f(0.0);
  var cur_g = vec4f(0.0);
  var cur_b = vec4f(0.0);
  var curSky = 0.0;
  var curConf = 0.0;
  var curW = 0.0;

  var lumSum = 0.0;
  var lumSqSum = 0.0;
  var statCnt = 0u;

  for (var dy = 0; dy <= 1; dy++) {
    for (var dx = 0; dx <= 1; dx++) {
      let at = clamp(pBase + vec2i(dx, dy), vec2i(0), probeGrid - vec2i(1));
      let pm = textureLoad(gi_probe_meta, at, 0);
      if pm.a <= 0.0 || pm.b <= 0.0 {
        continue;
      }
      let relD = abs(pm.b - viewDepth) / max(viewDepth, 0.1);
      if relD > 0.16 {
        continue;
      }
      let nDot = dot(gi_probe_oct_decode(pm.xy), geoN);
      if nDot < 0.65 {
        continue;
      }
      let raw1 = textureLoad(gi_probe_sh1, at, 0);
      let skyConf = unpack2x16float(raw1.z);
      if skyConf.y <= 1e-4 {
        continue;
      }
      let bilin = select(1.0 - frac.x, frac.x, dx == 1) * select(1.0 - frac.y, frac.y, dy == 1);
      let w = max(bilin, 0.01) * exp(-relD * 20.0) * pow(nDot, 4.0) * max(skyConf.y, 0.05);
      let raw0 = textureLoad(gi_probe_sh0, at, 0);
      let pr = vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y));
      let pg = vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w));
      let pb = vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y));
      cur_r += pr * w;
      cur_g += pg * w;
      cur_b += pb * w;
      curSky += skyConf.x * w;
      curConf += skyConf.y * w;
      curW += w;
      let lum = dot(max(vec3f(pr.x, pg.x, pb.x), vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
      lumSum += lum;
      lumSqSum += lum * lum;
      statCnt += 1u;
    }
  }

  // Nearest 3x3 ring fallback if 2x2 missed (e.g. thin pillar / doorframe / curved molding).
  if curW <= 1e-4 {
    let pCenter = clamp(vec2i(round(pGridF)), vec2i(0), probeGrid - vec2i(1));
    var curve_r = vec4f(0.0);
    var curve_g = vec4f(0.0);
    var curve_b = vec4f(0.0);
    var curveSky = 0.0;
    var curveConf = 0.0;
    var curveW = 0.0;
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        let at = pCenter + vec2i(dx, dy);
        if any(at < vec2i(0)) || any(at >= probeGrid) {
          continue;
        }
        let pm = textureLoad(gi_probe_meta, at, 0);
        if pm.a <= 0.0 || pm.b <= 0.0 {
          continue;
        }
        let relD = abs(pm.b - viewDepth) / max(viewDepth, 0.1);
        if relD > 0.14 {
          continue;
        }
        let nDot = dot(gi_probe_oct_decode(pm.xy), geoN);
        if nDot < 0.15 {
          continue;
        }
        let raw1 = textureLoad(gi_probe_sh1, at, 0);
        let skyConf = unpack2x16float(raw1.z);
        if skyConf.y <= 1e-4 {
          continue;
        }
        let raw0 = textureLoad(gi_probe_sh0, at, 0);
        let pr = vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y));
        let pg = vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w));
        let pb = vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y));
        if nDot >= 0.65 {
          let w = exp(-relD * 18.0) * pow(nDot, 4.0) * max(skyConf.y, 0.05);
          cur_r += pr * w;
          cur_g += pg * w;
          cur_b += pb * w;
          curSky += skyConf.x * w;
          curConf += skyConf.y * w;
          curW += w;
        } else {
          // Same-depth curved-molding fallback (0.15 <= nDot < 0.65): rejects perpendicular walls
          // (0.0), opposite faces (-1.0), and far silhouettes (relD > 0.14) while preventing black
          // specks on curved column capitals & carved stone reliefs.
          let cw = exp(-relD * 22.0) * pow(nDot, 2.0) * max(skyConf.y, 0.05);
          curve_r += pr * cw;
          curve_g += pg * cw;
          curve_b += pb * cw;
          curveSky += skyConf.x * cw;
          curveConf += skyConf.y * cw;
          curveW += cw;
        }
      }
    }
    if curW <= 1e-4 && curveW > 1e-4 {
      cur_r = curve_r;
      cur_g = curve_g;
      cur_b = curve_b;
      curSky = curveSky;
      curConf = curveConf * 0.65;
      curW = curveW;
    }
  }

  var hasCur = curW > 1e-4;
  if hasCur {
    let inv = 1.0 / curW;
    cur_r *= inv;
    cur_g *= inv;
    cur_b *= inv;
    curSky *= inv;
    curConf *= inv;
  }

  // 2. Read-only bilinear world-space irradiance anchor reserved strictly for true coverage gaps.
  var usedWorldFallback = false;
  if !hasCur || curConf < 0.20 {
    let worldIrr = gi_world_irradiance(worldPos, geoN);
    if worldIrr.ready {
      let wDc = worldIrr.diffuse * GI_PROBE_INTERNAL_SCALE;
      let wr = vec4f(wDc.r * 0.5, wDc.r * 0.25 * geoN);
      let wg = vec4f(wDc.g * 0.5, wDc.g * 0.25 * geoN);
      let wb = vec4f(wDc.b * 0.5, wDc.b * 0.25 * geoN);
      if !hasCur {
        cur_r = wr;
        cur_g = wg;
        cur_b = wb;
        curSky = 0.0;
        curConf = 0.30;
        hasCur = true;
        usedWorldFallback = true;
      } else {
        let blendWorld = saturate((0.20 - curConf) / 0.20) * 0.60;
        cur_r = mix(cur_r, wr, blendWorld);
        cur_g = mix(cur_g, wg, blendWorld);
        cur_b = mix(cur_b, wb, blendWorld);
        curConf = max(curConf, 0.20);
      }
    }
  }

  // 3. Short-window pixel temporal stabilization with neighborhood variance clamping.
  let resetHistory = gi_px_params.flags.x != 0u;
  let lightingResponseStage = gi_px_params.flags.y;
  let lightingResponse = lightingResponseStage != 0u;
  let maxHist = f32(max(gi_px_params.flags.z, 1u));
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
        if all(abs(prevPxF - vec2f(id.xy)) < vec2f(0.15)) {
          prevPxF = vec2f(id.xy);
        }
        let pb = vec2i(floor(prevPxF));
        let pf = prevPxF - floor(prevPxF);
        let prevExpectedDepth = prevClip.w;
        for (var dy = 0; dy <= 1; dy++) {
          for (var dx = 0; dx <= 1; dx++) {
            let bilin = select(1.0 - pf.x, pf.x, dx == 1) * select(1.0 - pf.y, pf.y, dy == 1);
            if bilin <= 1e-4 {
              continue;
            }
            let at = clamp(pb + vec2i(dx, dy), vec2i(0), vec2i(prevGrid) - vec2i(1));
            let pm = textureLoad(gi_prev_px_meta, at, 0);
            if pm.a <= 0.0 || pm.b <= 0.0 {
              continue;
            }
            let nDot = dot(gi_probe_oct_decode(pm.xy), geoN);
            let maxRel = select(0.10, 0.16, nDot >= 0.85);
            let relD = abs(pm.b - prevExpectedDepth) / max(prevExpectedDepth, 0.1);
            if relD > maxRel || nDot < 0.72 {
              continue;
            }
            let raw1 = textureLoad(gi_prev_px_sh1, at, 0);
            let sc = unpack2x16float(raw1.z);
            let rh = unpack2x16float(raw1.w);
            if sc.y <= 0.0 && rh.y <= 0.0 {
              continue;
            }
            let w = bilin * exp(-relD * 24.0) * pow(nDot, 6.0);
            let raw0 = textureLoad(gi_prev_px_sh0, at, 0);
            prev_r += vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y)) * w;
            prev_g += vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w)) * w;
            prev_b += vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y)) * w;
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
          prevHist *= inv;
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
    if !lightingResponse && statCnt >= 3u {
      let meanL = lumSum / f32(statCnt);
      let varL = max(lumSqSum / f32(statCnt) - meanL * meanL, 0.0);
      let sigmaL = sqrt(varL);
      let loL = max(meanL - 1.5 * sigmaL, meanL * 0.55);
      let hiL = max(meanL + 1.5 * sigmaL, meanL * 1.65 + 1e-3);
      let prevL = dot(max(vec3f(prev_r.x, prev_g.x, prev_b.x), vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
      if prevL > 1e-4 {
        let clampedL = clamp(prevL, loL, hiL);
        let s = clampedL / prevL;
        prev_r *= s;
        prev_g *= s;
        prev_b *= s;
      }
    }
    let responseCap = select(1.5, 4.0, lightingResponseStage >= 2u);
    let effPrevHist = select(prevHist, min(prevHist, responseCap), lightingResponse);
    let histCap = select(maxHist, 2.0, usedWorldFallback);
    outHist = min(effPrevHist + 1.0, histCap);
    let alpha = 1.0 / max(outHist, 1.0);
    out_r = mix(prev_r, cur_r, alpha);
    out_g = mix(prev_g, cur_g, alpha);
    out_b = mix(prev_b, cur_b, alpha);
    outSky = mix(prevSky, curSky, alpha);
    outConf = select(max(curConf, saturate(outHist / 3.0)), curConf, usedWorldFallback);
    reactivity = select(select(0.0, 0.45, lightingResponse), 0.35, usedWorldFallback);
  } else if hasCur {
    outHist = 1.0;
    reactivity = 0.5;
  } else if hasPrev && lightingResponseStage != 1u {
    let rem = prevHist * 0.75 - 1.0;
    if rem >= 1.0 {
      out_r = prev_r;
      out_g = prev_g;
      out_b = prev_b;
      outSky = prevSky;
      outHist = rem;
      outConf = saturate(rem / 3.0) * 0.75;
      reactivity = 0.25;
    } else {
      outConf = 0.0;
    }
  } else {
    outConf = 0.0;
  }

  let histNorm = saturate(outHist / maxHist);
  textureStore(gi_cur_px_sh0, outCoord, gi_probe_pack_sh0(out_r, out_g));
  textureStore(gi_cur_px_sh1, outCoord, gi_probe_pack_sh1(out_b, outSky, outConf, reactivity, histNorm));
  textureStore(gi_cur_px_meta, outCoord, select(vec4f(outMeta.xyz, 0.0), outMeta, outConf > 1e-4));
}
`;
}

/** Pass 5B: 5-Tap Cross Edge-Preserving Spatial Polish with 10x10 workgroup shared-memory tile.
 * Unscales internal 1024x SH-L1 and writes directly into Anchor A6 output bindings 17/18/19. */
export function giPixelSpatialFilterWgsl(): string {
  return /* wgsl */ `
${SHARED_STRUCTS_WGSL}

struct GiPixelDenoiseParams {
  dims: vec4u,
  pixelGrid: vec4u,
  flags: vec4u,
  prevGrid: vec4u,
  prevViewProjection: mat4x4f,
}

@group(0) @binding(0) var<uniform> gi_px_params: GiPixelDenoiseParams;
@group(0) @binding(1) var gi_in_sh0: texture_2d<u32>;
@group(0) @binding(2) var gi_in_sh1: texture_2d<u32>;
@group(0) @binding(3) var gi_in_meta: texture_2d<f32>;
@group(0) @binding(4) var gi_out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(5) var gi_out_sh1: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(6) var gi_out_meta: texture_storage_2d<rgba16float, write>;

var<workgroup> wg_px_meta: array<vec4f, 100>;
var<workgroup> wg_px_sh0: array<vec4u, 100>;
var<workgroup> wg_px_sh1: array<vec4u, 100>;

fn gi_px_load_tile_cell(slot: u32, wgBase: vec2i, gridI: vec2i) {
  let lx = i32(slot % 10u);
  let ly = i32(slot / 10u);
  let p = wgBase + vec2i(lx, ly);
  if any(p < vec2i(0)) || any(p >= gridI) {
    wg_px_meta[slot] = vec4f(0.0);
    return;
  }
  let m = textureLoad(gi_in_meta, p, 0);
  wg_px_meta[slot] = m;
  if m.a > 0.0 && m.b > 0.0 {
    wg_px_sh0[slot] = textureLoad(gi_in_sh0, p, 0);
    wg_px_sh1[slot] = textureLoad(gi_in_sh1, p, 0);
  }
}

@compute @workgroup_size(8, 8)
fn gi_pixel_spatial_filter(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_id) localId: vec3u,
  @builtin(workgroup_id) wgId: vec3u
) {
  let grid = gi_px_params.pixelGrid.xy;
  let gridI = vec2i(grid);
  let wgBase = vec2i(wgId.xy * 8u) - vec2i(1, 1);
  let lid = localId.y * 8u + localId.x;

  gi_px_load_tile_cell(lid, wgBase, gridI);
  if lid < 36u {
    gi_px_load_tile_cell(lid + 64u, wgBase, gridI);
  }
  workgroupBarrier();

  if any(id.xy >= grid) {
    return;
  }
  let center = vec2i(id.xy);
  let cSlot = (localId.y + 1u) * 10u + (localId.x + 1u);
  let cMeta = wg_px_meta[cSlot];
  if !(cMeta.a > 0.0 && cMeta.b > 0.0) {
    textureStore(gi_out_sh0, center, vec4u(0u));
    textureStore(gi_out_sh1, center, vec4u(0u));
    textureStore(gi_out_meta, center, vec4f(cMeta.xyz, 0.0));
    return;
  }

  let cN = gi_probe_oct_decode(cMeta.xy);
  let cDepth = cMeta.b;
  let invDepth = 1.0 / max(cDepth, 0.1);

  var sh_r = vec4f(0.0);
  var sh_g = vec4f(0.0);
  var sh_b = vec4f(0.0);
  var skyAcc = 0.0;
  var confAcc = 0.0;
  var reactAcc = 0.0;
  var histAcc = 0.0;
  var totalW = 0.0;

  let cr1 = wg_px_sh1[cSlot];
  let csc = unpack2x16float(cr1.z);
  if csc.y > 1e-4 {
    let crh = unpack2x16float(cr1.w);
    let cr0 = wg_px_sh0[cSlot];
    sh_r = vec4f(unpack2x16float(cr0.x), unpack2x16float(cr0.y));
    sh_g = vec4f(unpack2x16float(cr0.z), unpack2x16float(cr0.w));
    sh_b = vec4f(unpack2x16float(cr1.x), unpack2x16float(cr1.y));
    skyAcc = csc.x;
    confAcc = csc.y;
    reactAcc = crh.x;
    histAcc = crh.y;
    totalW = 1.0;
  }

  let nbrSlots = array<u32, 4>(cSlot - 1u, cSlot + 1u, cSlot - 10u, cSlot + 10u);
  for (var tap = 0u; tap < 4u; tap++) {
    let nSlot = nbrSlots[tap];
    let m = wg_px_meta[nSlot];
    if m.a <= 0.0 || m.b <= 0.0 {
      continue;
    }
    let relD = abs(m.b - cDepth) * invDepth;
    let nDot = max(dot(gi_probe_oct_decode(m.xy), cN), 0.0);
    if relD > 0.08 || nDot < 0.82 {
      continue;
    }
    let r1 = wg_px_sh1[nSlot];
    let sc = unpack2x16float(r1.z);
    if sc.y <= 1e-4 {
      continue;
    }
    let w = 0.70 * exp(-relD * 26.0) * pow(nDot, 8.0);
    if w <= 1e-5 {
      continue;
    }
    let rh = unpack2x16float(r1.w);
    let r0 = wg_px_sh0[nSlot];
    sh_r += vec4f(unpack2x16float(r0.x), unpack2x16float(r0.y)) * w;
    sh_g += vec4f(unpack2x16float(r0.z), unpack2x16float(r0.w)) * w;
    sh_b += vec4f(unpack2x16float(r1.x), unpack2x16float(r1.y)) * w;
    skyAcc += sc.x * w;
    confAcc += sc.y * w;
    reactAcc += rh.x * w;
    histAcc += rh.y * w;
    totalW += w;
  }

  if totalW > 1e-5 {
    let inv = 1.0 / totalW;
    let invOut = inv * GI_PROBE_INTERNAL_INV_SCALE;
    textureStore(gi_out_sh0, center, gi_probe_pack_sh0(sh_r * invOut, sh_g * invOut));
    textureStore(gi_out_sh1, center, gi_probe_pack_sh1(sh_b * invOut, skyAcc * inv, confAcc * inv, reactAcc * inv, histAcc * inv));
    textureStore(gi_out_meta, center, cMeta);
    return;
  }

  textureStore(gi_out_sh0, center, vec4u(0u));
  textureStore(gi_out_sh1, center, vec4u(0u));
  textureStore(gi_out_meta, center, vec4f(cMeta.xyz, 0.0));
}
`;
}

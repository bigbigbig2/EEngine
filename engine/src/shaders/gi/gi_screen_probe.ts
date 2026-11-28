import type { GlobalIlluminationProfile } from "../../render/gi/GlobalIlluminationSettings.js";
import { PACKED_CAMERA_TYPE } from "../packed_camera.js";
import { GI_SCREEN_TRACE_WGSL } from "./gi_screen_trace.js";
import { GI_SURFACE_CACHE_LOOKUP_WGSL } from "./gi_surface_cache.js";
import { GI_VIEW_WINNER_READER_WGSL } from "./gi_view_receiver.js";
import { giWorldEnvironmentWgsl } from "./gi_world_environment.js";
import { GI_WORLD_TRACE_KIND, GI_WORLD_TRACE_WGSL } from "./gi_world_trace.js";

/** Screen probe tile size in internal pixels (both profiles calibrated to 16 px via G2 prep exp A). */
export const GI_SCREEN_PROBE_TILE = 16;
export const GI_SCREEN_PROBE_GEOMETRY_BYTES = 32; // positionDepth vec4f + normalValid vec4f
export const GI_SCREEN_PROBE_RAY_SAMPLE_BYTES = 16; // radiance rgb + status (1=hit, 2=sky, -1=unknown)
export const GI_SCREEN_PROBE_RAY_DIR_BYTES = 16; // direction xyz + pad
export const GI_SCREEN_PROBE_QUEUE_ITEM_BYTES = 32; // pos/origin vec3f + rayIndex u32, dir/normal vec3f + pad u32
export const GI_SCREEN_PROBE_PARAMS_BYTES = 128; // dims, cfg, flags, pad + prevViewProjection mat4x4f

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

export function giScreenProbeRaysPerProbe(profile: GlobalIlluminationProfile): number {
  return profile === "quality" ? 8 : 4;
}

export function giScreenProbeRayBudget(
  internalWidth: number,
  internalHeight: number,
  profile: GlobalIlluminationProfile
): number {
  return giScreenProbeGrid(internalWidth, internalHeight).count * giScreenProbeRaysPerProbe(profile);
}

/** Pure CPU mirror of `gi_probe_oct_encode` / `native_gi_oct_decode` for unit tests. */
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
  flags: u32,
}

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

fn gi_probe_mix32(v: u32) -> u32 {
  var x = v;
  x = x ^ (x >> 16u);
  x = x * 0x7feb352du;
  x = x ^ (x >> 15u);
  x = x * 0x846ca68bu;
  x = x ^ (x >> 16u);
  return x;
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
 * Picks one valid winner pixel per 16x16 tile with per-frame rotating jitter, recovers
 * exact world position & geometric normal via `gi_view_read_winner`, and writes probe
 * geometry + metadata texture (binding 19 layout). */
export function giScreenProbePlaceWgsl(): string {
  return /* wgsl */ `
${GI_VIEW_WINNER_READER_WGSL}
${SHARED_STRUCTS_WGSL}

@group(1) @binding(0) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(1) @binding(1) var<storage, read_write> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(1) @binding(2) var gi_probe_meta_out: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn gi_screen_probe_place(@builtin(global_invocation_id) id: vec3u) {
  let grid = gi_probe_params.dims.zw;
  if any(id.xy >= grid) {
    return;
  }
  let ext = gi_probe_params.dims.xy;
  let tileSize = gi_probe_params.cfg.x;
  let frame = gi_probe_params.cfg.z;
  let probeIdx = id.y * grid.x + id.x;

  // Deterministic per-frame rotating jitter inside the tile (design §3.3).
  let jx = (frame * 5u + id.y * 3u + id.x * 11u) % tileSize;
  let jy = (frame * 7u + id.x * 5u + id.y * 13u) % tileSize;
  let primary = min(id.xy * tileSize + vec2u(jx, jy), ext - vec2u(1u));
  var receiver = gi_view_read_winner(primary);

  if !(receiver.positionDepth.w > 0.0) {
    let stepPx = max(1u, tileSize / 4u);
    var found = false;
    for (var sy = 0u; sy < 4u && !found; sy++) {
      for (var sx = 0u; sx < 4u && !found; sx++) {
        let cand = min(id.xy * tileSize + vec2u(sx * stepPx + stepPx / 2u, sy * stepPx + stepPx / 2u), ext - vec2u(1u));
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
  } else {
    gi_probe_geometry[probeIdx] = GiScreenProbeGeometry(vec4f(0.0), vec4f(0.0));
    textureStore(gi_probe_meta_out, vec2i(id.xy), vec4f(0.0));
  }
}
`;
}

/** Pass 2A: Screen HiZ Trace + Subgroup Compact (scope 232).
 * Zero SDF or Surface Cache bindings — keeps VGPR footprint minimal (2.55x-2.62x faster
 * than inline on 1650 Ti, experiment A). Emits two compact queues:
 *   counters[0] -> miss_queue (for Indirect Pass 2B1: gi_world_trace + gi_world_radiance)
 *   counters[1] -> screen_hit_queue (for Indirect Pass 2B2: gi_world_radiance only) */
export function giScreenProbeScreenTraceWgsl(subgroups: boolean): string {
  const compactMiss = subgroups
    ? /* wgsl */ `
  let missCount = subgroupAdd(select(0u, 1u, isMiss));
  let missOff = subgroupExclusiveAdd(select(0u, 1u, isMiss));
  var missBase = 0u;
  if subgroupElect() && missCount > 0u {
    missBase = atomicAdd(&gi_probe_counters[0], missCount);
  }
  let missSlot = subgroupBroadcastFirst(missBase) + missOff;
  if isMiss && missSlot < arrayLength(&gi_probe_miss_queue) {
    gi_probe_miss_queue[missSlot] = GiScreenProbeQueueItem(safeOrigin, idx, rayDir, missReason);
  }

  let hitCount = subgroupAdd(select(0u, 1u, isScreenHit));
  let hitOff = subgroupExclusiveAdd(select(0u, 1u, isScreenHit));
  var hitBase = 0u;
  if subgroupElect() && hitCount > 0u {
    hitBase = atomicAdd(&gi_probe_counters[1], hitCount);
  }
  let hitSlot = subgroupBroadcastFirst(hitBase) + hitOff;
  if isScreenHit && hitSlot < arrayLength(&gi_probe_hit_queue) {
    gi_probe_hit_queue[hitSlot] = GiScreenProbeQueueItem(hitWorld, idx, hitNormal, 0u);
  }
`
    : /* wgsl */ `
  if isMiss {
    let missSlot = atomicAdd(&gi_probe_counters[0], 1u);
    if missSlot < arrayLength(&gi_probe_miss_queue) {
      gi_probe_miss_queue[missSlot] = GiScreenProbeQueueItem(safeOrigin, idx, rayDir, missReason);
    }
  }
  if isScreenHit {
    let hitSlot = atomicAdd(&gi_probe_counters[1], 1u);
    if hitSlot < arrayLength(&gi_probe_hit_queue) {
      gi_probe_hit_queue[hitSlot] = GiScreenProbeQueueItem(hitWorld, idx, hitNormal, 0u);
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

@group(1) @binding(0) var<storage, read_write> gi_probe_ray_samples: array<vec4f>;
@group(1) @binding(1) var<storage, read_write> gi_probe_ray_dirs: array<vec4f>;
@group(1) @binding(2) var<storage, read_write> gi_probe_miss_queue: array<GiScreenProbeQueueItem>;
@group(1) @binding(3) var<storage, read_write> gi_probe_hit_queue: array<GiScreenProbeQueueItem>;
@group(1) @binding(4) var<storage, read_write> gi_probe_counters: array<atomic<u32>>;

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

/** Uniform hemisphere stratified direction (2x2 for 4 spp, 2x4 for 8 spp) matching
 * UnifSH + Geomerics projection (design §3.3). */
fn gi_probe_uniform_hemi_dir(n: vec3f, probeCoord: vec2u, localRay: u32, spp: u32, frame: u32) -> vec3f {
  let jitter = gi_probe_blue_noise(probeCoord, localRay, frame);
  let cols = select(2u, 4u, spp > 4u);
  let rows = max(1u, spp / cols);
  let u = clamp((f32(localRay / cols) + jitter.x) / f32(rows), 0.001, 0.999);
  let v = (f32(localRay % cols) + jitter.y) / f32(cols);
  let z = u;
  let sinT = sqrt(max(0.0, 1.0 - z * z));
  let phi = 6.28318530718 * v;
  let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(n.z) < 0.999);
  let t = normalize(cross(up, n));
  let b = cross(n, t);
  return normalize(sinT * cos(phi) * t + sinT * sin(phi) * b + z * n);
}

@compute @workgroup_size(64)
fn gi_screen_probe_screen_trace(@builtin(global_invocation_id) id: vec3u) {
  let grid = gi_probe_params.dims.zw;
  let spp = gi_probe_params.cfg.y;
  let totalRays = grid.x * grid.y * spp;
  let idx = id.x;

  var isMiss = false;
  var isScreenHit = false;
  var missReason = 0u;
  var safeOrigin = vec3f(0.0);
  var rayDir = vec3f(0.0, 1.0, 0.0);
  var hitWorld = vec3f(0.0);
  var hitNormal = vec3f(0.0, 1.0, 0.0);

  if idx < totalRays {
    let probeIdx = idx / spp;
    let localRay = idx % spp;
    let probeCoord = vec2u(probeIdx % grid.x, probeIdx / grid.x);
    let geom = gi_probe_geometry[probeIdx];
    gi_probe_ray_samples[idx] = vec4f(0.0, 0.0, 0.0, -1.0);

    if geom.normalValid.w > 0.5 {
      let n = geom.normalValid.xyz;
      rayDir = gi_probe_uniform_hemi_dir(n, probeCoord, localRay, spp, gi_probe_params.cfg.z);
      gi_probe_ray_dirs[idx] = vec4f(rayDir, 0.0);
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
        isScreenHit = true;
      } else {
        safeOrigin = hit.safeWorldOrigin;
        missReason = hit.missReason;
        isMiss = true;
      }
    } else {
      gi_probe_ray_dirs[idx] = vec4f(0.0);
    }
  }
${compactMiss}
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

/** Pass 2B1: Indirect World SDF Trace + Surface Cache Lookup (scope 242).
 * Only dispatched for screen-miss rays; uses anchor A2 entries (`gi_world_trace` and
 * `gi_world_radiance`) exclusively. */
export function giScreenProbeWorldTraceWgsl(physical: boolean): string {
  return /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${giWorldEnvironmentWgsl(physical)}
${SHARED_STRUCTS_WGSL}

@group(3) @binding(0) var<storage, read> gi_probe_miss_queue: array<GiScreenProbeQueueItem>;
@group(3) @binding(1) var<storage, read> gi_probe_counters: array<u32>;
@group(3) @binding(2) var<storage, read_write> gi_probe_ray_samples: array<vec4f>;

@compute @workgroup_size(64)
fn gi_screen_probe_world_trace(@builtin(global_invocation_id) id: vec3u) {
  let count = gi_probe_counters[0];
  if id.x >= count || id.x >= arrayLength(&gi_probe_miss_queue) {
    return;
  }
  let item = gi_probe_miss_queue[id.x];
  let hit = gi_world_trace(item.point, item.vector, 64.0);
  if hit.kind == ${GI_WORLD_TRACE_KIND.hit}u {
    let rad = gi_world_radiance(hit.position, hit.normal);
    if rad.ready {
      gi_probe_ray_samples[item.rayIndex] = vec4f(max(rad.Lo, vec3f(0.0)), 1.0);
    } else {
      gi_probe_ray_samples[item.rayIndex] = vec4f(0.0, 0.0, 0.0, -1.0);
    }
  } else if hit.kind == ${GI_WORLD_TRACE_KIND.escape}u {
    let sky = max(gi_environment(item.point, item.vector), vec3f(0.0));
    gi_probe_ray_samples[item.rayIndex] = vec4f(sky, 2.0);
  } else {
    gi_probe_ray_samples[item.rayIndex] = vec4f(0.0, 0.0, 0.0, -1.0);
  }
}
`;
}

/** Pass 2B2: Indirect Screen-Hit Surface Cache Lookup (scope 243).
 * Zero SDF bindings; resolves screen-space hits via `gi_world_radiance` (design §7). */
export function giScreenProbeScreenResolveWgsl(): string {
  return /* wgsl */ `
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${SHARED_STRUCTS_WGSL}

@group(0) @binding(0) var<storage, read> gi_probe_hit_queue: array<GiScreenProbeQueueItem>;
@group(0) @binding(1) var<storage, read> gi_probe_counters: array<u32>;
@group(0) @binding(2) var<storage, read_write> gi_probe_ray_samples: array<vec4f>;

@compute @workgroup_size(64)
fn gi_screen_probe_screen_resolve(@builtin(global_invocation_id) id: vec3u) {
  let count = gi_probe_counters[1];
  if id.x >= count || id.x >= arrayLength(&gi_probe_hit_queue) {
    return;
  }
  let item = gi_probe_hit_queue[id.x];
  let rad = gi_world_radiance(item.point, item.vector);
  if rad.ready {
    gi_probe_ray_samples[item.rayIndex] = vec4f(max(rad.Lo, vec3f(0.0)), 1.0);
  } else {
    gi_probe_ray_samples[item.rayIndex] = vec4f(0.0, 0.0, 0.0, -1.0);
  }
}
`;
}

/** Pass 3: SH-L1 Projection + Temporal Reprojection (scope 237).
 * Projects each probe's `spp` uniform-hemisphere samples into UnifSH-L1 (`L0 = 0.5*mean(L)`,
 * `L1 = 0.5*mean(L*d)`), reprojects world position into the previous frame's probe grid
 * with plane/normal rejection, and writes temporal SH0/SH1 for both next-frame history
 * and the spatial filter pass. */
export function giScreenProbeProjectTemporalWgsl(): string {
  return /* wgsl */ `
${SHARED_STRUCTS_WGSL}

@group(0) @binding(0) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(1) var<storage, read> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(0) @binding(2) var<storage, read> gi_probe_ray_samples: array<vec4f>;
@group(0) @binding(3) var<storage, read> gi_probe_ray_dirs: array<vec4f>;
@group(0) @binding(4) var gi_prev_sh0: texture_2d<u32>;
@group(0) @binding(5) var gi_prev_sh1: texture_2d<u32>;
@group(0) @binding(6) var gi_prev_meta: texture_2d<f32>;
@group(0) @binding(7) var gi_temp_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(8) var gi_temp_sh1: texture_storage_2d<rgba32uint, write>;

@compute @workgroup_size(8, 8)
fn gi_screen_probe_project_temporal(@builtin(global_invocation_id) id: vec3u) {
  let grid = gi_probe_params.dims.zw;
  if any(id.xy >= grid) {
    return;
  }
  let probeIdx = id.y * grid.x + id.x;
  let geom = gi_probe_geometry[probeIdx];
  if geom.normalValid.w <= 0.5 {
    textureStore(gi_temp_sh0, vec2i(id.xy), vec4u(0u));
    textureStore(gi_temp_sh1, vec2i(id.xy), vec4u(0u));
    return;
  }

  let spp = gi_probe_params.cfg.y;
  let baseRay = probeIdx * spp;
  var cur_r = vec4f(0.0);
  var cur_g = vec4f(0.0);
  var cur_b = vec4f(0.0);
  var validCount = 0.0;
  var skyCount = 0.0;

  for (var r = 0u; r < spp; r++) {
    let s = gi_probe_ray_samples[baseRay + r];
    if s.w < 0.0 {
      continue;
    }
    let dir = gi_probe_ray_dirs[baseRay + r].xyz;
    let rad = s.xyz;
    cur_r += vec4f(rad.r, rad.r * dir);
    cur_g += vec4f(rad.g, rad.g * dir);
    cur_b += vec4f(rad.b, rad.b * dir);
    validCount += 1.0;
    if s.w > 1.5 {
      skyCount += 1.0;
    }
  }

  let hasCur = validCount > 0.0;
  var curSky = 1.0;
  if hasCur {
    let scale = 0.5 / validCount;
    cur_r *= scale;
    cur_g *= scale;
    cur_b *= scale;
    curSky = skyCount / validCount;
  }

  // Temporal reprojection into previous frame's probe grid.
  var prev_r = vec4f(0.0);
  var prev_g = vec4f(0.0);
  var prev_b = vec4f(0.0);
  var prevSky = 1.0;
  var prevHist = 0.0;
  var prevWeightSum = 0.0;

  let resetHistory = gi_probe_params.flags.x != 0u;
  let lightingResponse = gi_probe_params.flags.y != 0u;
  let maxHistory = f32(max(gi_probe_params.flags.w, 1u));
  let prevGrid = gi_probe_params.prevDims.xy;

  if !resetHistory && prevGrid.x > 1u && prevGrid.y > 1u {
    let prevClip = gi_probe_params.prevViewProjection * vec4f(geom.positionDepth.xyz, 1.0);
    if prevClip.w > 0.0 {
      let prevNdc = prevClip.xyz / prevClip.w;
      let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
      if all(prevUv >= vec2f(0.0)) && all(prevUv <= vec2f(1.0)) {
        let pGridF = prevUv * vec2f(prevGrid) - vec2f(0.5);
        let pBase = vec2i(floor(pGridF));
        let frac = pGridF - floor(pGridF);
        let curN = geom.normalValid.xyz;
        let curDepth = geom.positionDepth.w;
        var skyAcc = 0.0;
        var histAcc = 0.0;

        for (var dy = 0; dy <= 1; dy++) {
          for (var dx = 0; dx <= 1; dx++) {
            let at = clamp(pBase + vec2i(dx, dy), vec2i(0), vec2i(prevGrid) - vec2i(1));
            let prevMeta = textureLoad(gi_prev_meta, at, 0);
            if prevMeta.a <= 0.0 || prevMeta.b <= 0.0 {
              continue;
            }
            let relDepth = abs(prevMeta.b - curDepth) / max(curDepth, 0.1);
            if relDepth > 0.10 {
              continue;
            }
            let prevN = gi_probe_oct_decode(prevMeta.xy);
            let nDot = dot(prevN, curN);
            if nDot < 0.75 {
              continue;
            }
            let bilin = select(1.0 - frac.x, frac.x, dx == 1) * select(1.0 - frac.y, frac.y, dy == 1);
            let w = max(bilin, 0.01) * exp(-relDepth * 25.0) * pow(nDot, 4.0);
            let raw0 = textureLoad(gi_prev_sh0, at, 0);
            let raw1 = textureLoad(gi_prev_sh1, at, 0);
            let p_r = vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y));
            let p_g = vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w));
            let p_b = vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y));
            let skyConf = unpack2x16float(raw1.z);
            let reactHist = unpack2x16float(raw1.w);
            if skyConf.y <= 0.0 && reactHist.y <= 0.0 {
              continue;
            }
            prev_r += p_r * w;
            prev_g += p_g * w;
            prev_b += p_b * w;
            skyAcc += skyConf.x * w;
            histAcc += (reactHist.y * maxHistory) * w;
            prevWeightSum += w;
          }
        }
        if prevWeightSum > 1e-4 {
          let inv = 1.0 / prevWeightSum;
          prev_r *= inv;
          prev_g *= inv;
          prev_b *= inv;
          prevSky = skyAcc * inv;
          prevHist = histAcc * inv;
        }
      }
    }
  }

  let hasPrev = prevWeightSum > 1e-4;
  var out_r = cur_r;
  var out_g = cur_g;
  var out_b = cur_b;
  var outSky = curSky;
  var outHist = 0.0;
  var reactivity = 0.0;

  if hasCur && hasPrev {
    let effPrevHist = select(prevHist, min(prevHist, 1.5), lightingResponse);
    outHist = min(effPrevHist + 1.0, maxHistory);
    let alpha = 1.0 / max(outHist, 1.0);
    out_r = mix(prev_r, cur_r, alpha);
    out_g = mix(prev_g, cur_g, alpha);
    out_b = mix(prev_b, cur_b, alpha);
    outSky = mix(prevSky, curSky, alpha);
    reactivity = select(0.0, 0.5, lightingResponse);
  } else if hasCur {
    outHist = 1.0;
    reactivity = 1.0;
  } else if hasPrev {
    out_r = prev_r;
    out_g = prev_g;
    out_b = prev_b;
    outSky = prevSky;
    outHist = max(prevHist * 0.9, 0.5);
    reactivity = 0.25;
  }

  let validFrac = select(select(0.0, 0.5, hasPrev), validCount / f32(spp), hasCur);
  let histFullness = saturate(outHist / 4.0);
  let confidence = saturate(validFrac * histFullness);
  let historyNorm = saturate(outHist / maxHistory);

  textureStore(gi_temp_sh0, vec2i(id.xy), gi_probe_pack_sh0(out_r, out_g));
  textureStore(gi_temp_sh1, vec2i(id.xy), gi_probe_pack_sh1(out_b, outSky, confidence, reactivity, historyNorm));
}
`;
}

/** Pass 4: 3x3 Bilateral Spatial Filter + Hole-Fill (scope 234).
 * Filters valid probes with depth/normal bilateral weights and fills invalid/edge probes
 * from valid 3x3 neighbours so `NativeSurface` never needs a 4x4 fallback loop. */
export function giScreenProbeSpatialFilterWgsl(): string {
  return /* wgsl */ `
${SHARED_STRUCTS_WGSL}

@group(0) @binding(0) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(1) var gi_in_sh0: texture_2d<u32>;
@group(0) @binding(2) var gi_in_sh1: texture_2d<u32>;
@group(0) @binding(3) var gi_in_meta: texture_2d<f32>;
@group(0) @binding(4) var gi_out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(5) var gi_out_sh1: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(6) var gi_out_meta: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn gi_screen_probe_spatial_filter(@builtin(global_invocation_id) id: vec3u) {
  let grid = gi_probe_params.dims.zw;
  if any(id.xy >= grid) {
    return;
  }
  let center = vec2i(id.xy);
  let cMeta = textureLoad(gi_in_meta, center, 0);
  let cValid = cMeta.a > 0.0 && cMeta.b > 0.0;

  if cValid {
    let cN = gi_probe_oct_decode(cMeta.xy);
    let cDepth = cMeta.b;
    var sh_r = vec4f(0.0);
    var sh_g = vec4f(0.0);
    var sh_b = vec4f(0.0);
    var skyAcc = 0.0;
    var confAcc = 0.0;
    var reactAcc = 0.0;
    var histAcc = 0.0;
    var totalW = 0.0;

    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        let at = center + vec2i(dx, dy);
        if any(at < vec2i(0)) || any(at >= vec2i(grid)) {
          continue;
        }
        let m = textureLoad(gi_in_meta, at, 0);
        if m.a <= 0.0 || m.b <= 0.0 {
          continue;
        }
        let raw1 = textureLoad(gi_in_sh1, at, 0);
        let skyConf = unpack2x16float(raw1.z);
        let reactHist = unpack2x16float(raw1.w);
        if skyConf.y <= 1e-4 && (dx != 0 || dy != 0) {
          continue;
        }
        let relDepth = abs(m.b - cDepth) / max(cDepth, 0.1);
        let nDot = max(dot(gi_probe_oct_decode(m.xy), cN), 0.0);
        let spatial = select(select(0.25, 0.5, dx == 0 || dy == 0), 1.0, dx == 0 && dy == 0);
        let w = spatial * exp(-relDepth * 20.0) * pow(nDot, 8.0) * (0.25 + 0.75 * skyConf.y);
        if w <= 1e-5 {
          continue;
        }
        let raw0 = textureLoad(gi_in_sh0, at, 0);
        sh_r += vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y)) * w;
        sh_g += vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w)) * w;
        sh_b += vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y)) * w;
        skyAcc += skyConf.x * w;
        confAcc += skyConf.y * w;
        reactAcc += reactHist.x * w;
        histAcc += reactHist.y * w;
        totalW += w;
      }
    }
    if totalW > 1e-5 {
      let inv = 1.0 / totalW;
      textureStore(gi_out_sh0, center, gi_probe_pack_sh0(sh_r * inv, sh_g * inv));
      textureStore(gi_out_sh1, center, gi_probe_pack_sh1(sh_b * inv, skyAcc * inv, confAcc * inv, reactAcc * inv, histAcc * inv));
      textureStore(gi_out_meta, center, cMeta);
      return;
    }
    textureStore(gi_out_sh0, center, textureLoad(gi_in_sh0, center, 0));
    textureStore(gi_out_sh1, center, textureLoad(gi_in_sh1, center, 0));
    textureStore(gi_out_meta, center, cMeta);
    return;
  }

  // Invalid / sky tile: leave meta.a = 0 so NativeSurface rejects it cleanly (sky pixels
  // don't shade via opaque GI; geometry edges next to sky match their own valid neighbour).
  textureStore(gi_out_sh0, center, vec4u(0u));
  textureStore(gi_out_sh1, center, vec4u(0u));
  textureStore(gi_out_meta, center, vec4f(0.0));
}
`;
}

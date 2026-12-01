import { GI_SURFACE_CACHE_LOOKUP_WGSL } from "./gi_surface_cache.js";
import { giWorldEnvironmentWgsl } from "./gi_world_environment.js";
import { GI_WORLD_TRACE_KIND, GI_WORLD_TRACE_WGSL } from "./gi_world_trace.js";

/**
 * G6-W Sparse World Radiance Cache (WRC): 2-level camera-centered toroidal clipmap of
 * full-sphere 8x8 octahedral world probes (12x6x12 x 2 = 1,728 slots, ~0.97 MiB total).
 *
 * Strictly serves far-field radiance (> R_near = 8.5 m) for screen-probe world traces —
 * never shades primary surfaces directly (unlike retired B1 volumetric field) and never feeds
 * SurfaceCache bounce rays (avoiding circular dark-lock). Enforces Anchor A2 (shared read-only
 * `gi_wrc_sample`), Anchor A3 (strict UNKNOWN state on clipmap scroll, unready corners, or
 * wall-occluded probes), and Anchor A5/A7 (zero CPU readback, bounded updates per serial).
 */
export const GI_WRC_DIM_X = 12;
export const GI_WRC_DIM_Y = 6;
export const GI_WRC_DIM_Z = 12;
export const GI_WRC_SLOTS_PER_LEVEL = GI_WRC_DIM_X * GI_WRC_DIM_Y * GI_WRC_DIM_Z; // 864
export const GI_WRC_LEVELS = 2;
export const GI_WRC_TOTAL_SLOTS = GI_WRC_SLOTS_PER_LEVEL * GI_WRC_LEVELS; // 1,728

export const GI_WRC_OCT_SIZE = 8;
/** 1-texel octahedral mirror gutter on each side (8x8 -> 10x10) for seam-free bilinear sampling. */
export const GI_WRC_OCT_BORDER = 1;
export const GI_WRC_OCT_STRIDE = GI_WRC_OCT_SIZE + 2 * GI_WRC_OCT_BORDER; // 10
export const GI_WRC_OCT_CELLS = GI_WRC_OCT_SIZE * GI_WRC_OCT_SIZE; // 64
export const GI_WRC_ATLAS_COLS = 72; // 72 * 24 = 1,728
export const GI_WRC_ATLAS_ROWS = 24;
export const GI_WRC_ATLAS_WIDTH = GI_WRC_ATLAS_COLS * GI_WRC_OCT_STRIDE; // 720
export const GI_WRC_ATLAS_HEIGHT = GI_WRC_ATLAS_ROWS * GI_WRC_OCT_STRIDE; // 240

export const GI_WRC_SPACING_L0 = 2.0; // 24 x 12 x 24 m
export const GI_WRC_SPACING_L1 = 4.0; // 48 x 24 x 48 m
export const GI_WRC_NEAR_RADIUS = 8.5; // near-field SDF radius (exact rooms/arches <= 8.5 m; far-field > 8.5 m -> WRC)
export const GI_WRC_MAX_UPDATES = 128; // max staging capacity (cold-start / lighting response)
export const GI_WRC_STEADY_UPDATES = 16; // strict steady-state refresh cap (~1k SDF rays, ~0.11 ms, zero P95 scroll spikes)

export const GI_WRC_PARAMS_BYTES = 64; // 4 x vec4
export const GI_WRC_META_BYTES = 32; // coordAndFlags vec4i + offsetAndState vec4f
export const GI_WRC_QUEUE_ITEM_BYTES = 16; // coordAndSlot vec4i
export const GI_WRC_STAGING_CELL_BYTES = 8; // vec2u packed rgba16f

export const GI_WRC_INTERNAL_SCALE = 1024.0;
export const GI_WRC_DIST_UNKNOWN = -1.0;
export const GI_WRC_DIST_MAX_HIT = 2048.0;
export const GI_WRC_DIST_SKY_THRESHOLD = 4096.0;
export const GI_WRC_DIST_SKY_VALUE = 8192.0;

/** Pure CPU mirror of toroidal clipmap origin for `level` (0 = 2m, 1 = 4m). */
export function giWrcOrigin(
  cameraWorld: readonly [number, number, number],
  level: 0 | 1
): readonly [number, number, number] {
  const spacing = level === 0 ? GI_WRC_SPACING_L0 : GI_WRC_SPACING_L1;
  return [
    Math.floor(cameraWorld[0] / spacing),
    Math.floor(cameraWorld[1] / spacing),
    Math.floor(cameraWorld[2] / spacing),
  ];
}

/** Pure CPU mirror of toroidal ring slot in [0, GI_WRC_TOTAL_SLOTS). */
export function giWrcRingSlot(coord: readonly [number, number, number], level: 0 | 1): number {
  const wx = ((coord[0] % GI_WRC_DIM_X) + GI_WRC_DIM_X) % GI_WRC_DIM_X;
  const wy = ((coord[1] % GI_WRC_DIM_Y) + GI_WRC_DIM_Y) % GI_WRC_DIM_Y;
  const wz = ((coord[2] % GI_WRC_DIM_Z) + GI_WRC_DIM_Z) % GI_WRC_DIM_Z;
  return level * GI_WRC_SLOTS_PER_LEVEL + (wz * GI_WRC_DIM_Y + wy) * GI_WRC_DIM_X + wx;
}

/** Pure CPU mirror of atlas pixel origin (x, y) of the 10x10 bordered tile for `slot`. */
export function giWrcAtlasOrigin(slot: number): readonly [number, number] {
  const col = slot % GI_WRC_ATLAS_COLS;
  const row = Math.floor(slot / GI_WRC_ATLAS_COLS);
  return [col * GI_WRC_OCT_STRIDE, row * GI_WRC_OCT_STRIDE];
}

/** Exact octahedral mirror border mapping for a 10x10 tile (1 px gutter around 8x8 interior):
 *  - Interior [1..8]x[1..8] -> (tx-1, ty-1)
 *  - Top/bottom edges -> mirror X across center, clamp Y to edge
 *  - Left/right edges -> mirror Y across center, clamp X to edge
 *  - 4 corners -> opposite diagonal inner corner */
export function giWrcOctBorderSource(tx: number, ty: number): readonly [number, number] {
  const n = GI_WRC_OCT_SIZE;
  const outX = tx === 0 || tx === n + 1;
  const outY = ty === 0 || ty === n + 1;
  if (outX && outY) {
    return [tx === 0 ? n - 1 : 0, ty === 0 ? n - 1 : 0];
  }
  if (outX) {
    return [tx === 0 ? 0 : n - 1, (n - 1) - (ty - 1)];
  }
  if (outY) {
    return [(n - 1) - (tx - 1), ty === 0 ? 0 : n - 1];
  }
  return [tx - 1, ty - 1];
}

const WRC_COMMON_WGSL = /* wgsl */ `
const GI_WRC_DIM_X: i32 = ${GI_WRC_DIM_X};
const GI_WRC_DIM_Y: i32 = ${GI_WRC_DIM_Y};
const GI_WRC_DIM_Z: i32 = ${GI_WRC_DIM_Z};
const GI_WRC_SLOTS_PER_LEVEL: u32 = ${GI_WRC_SLOTS_PER_LEVEL}u;
const GI_WRC_TOTAL_SLOTS: u32 = ${GI_WRC_TOTAL_SLOTS}u;
const GI_WRC_OCT_SIZE: u32 = ${GI_WRC_OCT_SIZE}u;
const GI_WRC_OCT_BORDER: i32 = ${GI_WRC_OCT_BORDER};
const GI_WRC_OCT_STRIDE: i32 = ${GI_WRC_OCT_STRIDE};
const GI_WRC_ATLAS_COLS: u32 = ${GI_WRC_ATLAS_COLS}u;
const GI_WRC_INTERNAL_SCALE: f32 = ${GI_WRC_INTERNAL_SCALE};
const GI_WRC_INTERNAL_INV_SCALE: f32 = ${1.0 / GI_WRC_INTERNAL_SCALE};
const GI_WRC_DIST_UNKNOWN: f32 = ${GI_WRC_DIST_UNKNOWN};
const GI_WRC_DIST_MAX_HIT: f32 = ${GI_WRC_DIST_MAX_HIT};
const GI_WRC_DIST_SKY_THRESHOLD: f32 = ${GI_WRC_DIST_SKY_THRESHOLD};
const GI_WRC_DIST_SKY_VALUE: f32 = ${GI_WRC_DIST_SKY_VALUE};

struct GiWrcParams {
  origin0: vec4i, // xyz = L0 integer origin, w = enabled (1 or 0)
  origin1: vec4i, // xyz = L1 integer origin, w = bitcast<i32>(frameIndex)
  cfg: vec4f,     // x = spacing0, y = spacing1, z = nearRadius, w = lightingResponseStage
  ctrl: vec4u,    // x = maxUpdates, y = rrOffset, z = resetAll, w = 0
}

struct GiWrcMeta {
  // xyz = integer cell coord stored in slot
  // w = bit0 valid, bits[1..15] updateCount, bits[16..31] lastUpdateFrameLow16
  coordAndFlags: vec4i,
  // xyz = SDF push-out offset (meters), w = readyFraction [0..1]
  offsetAndState: vec4f,
}

struct GiWrcQueueItem {
  // xyz = target integer coord, w = slot (bits 0..15) | (level << 16) | (isFresh << 24)
  coordAndSlot: vec4i,
}

fn gi_wrc_wrap(v: i32, dim: i32) -> i32 {
  return ((v % dim) + dim) % dim;
}

fn gi_wrc_ring_slot(coord: vec3i, level: u32) -> u32 {
  let wx = gi_wrc_wrap(coord.x, GI_WRC_DIM_X);
  let wy = gi_wrc_wrap(coord.y, GI_WRC_DIM_Y);
  let wz = gi_wrc_wrap(coord.z, GI_WRC_DIM_Z);
  return level * GI_WRC_SLOTS_PER_LEVEL + u32((wz * GI_WRC_DIM_Y + wy) * GI_WRC_DIM_X + wx);
}

fn gi_wrc_in_window(coord: vec3i, origin: vec3i) -> bool {
  let d = coord - origin;
  let hx = GI_WRC_DIM_X / 2;
  let hy = GI_WRC_DIM_Y / 2;
  let hz = GI_WRC_DIM_Z / 2;
  return d.x >= -hx && d.x < GI_WRC_DIM_X - hx &&
    d.y >= -hy && d.y < GI_WRC_DIM_Y - hy &&
    d.z >= -hz && d.z < GI_WRC_DIM_Z - hz;
}

fn gi_wrc_atlas_origin(slot: u32) -> vec2i {
  let col = i32(slot % GI_WRC_ATLAS_COLS);
  let row = i32(slot / GI_WRC_ATLAS_COLS);
  return vec2i(col * GI_WRC_OCT_STRIDE, row * GI_WRC_OCT_STRIDE);
}

fn gi_wrc_oct_encode(n: vec3f) -> vec2f {
  let denom = abs(n.x) + abs(n.y) + abs(n.z);
  if denom <= 1e-7 { return vec2f(0.0); }
  var e = n.xy / denom;
  if n.z < 0.0 {
    let s = select(vec2f(-1.0), vec2f(1.0), e >= vec2f(0.0));
    e = (vec2f(1.0) - abs(e.yx)) * s;
  }
  return clamp(e, vec2f(-1.0), vec2f(1.0));
}

fn gi_wrc_oct_decode(e: vec2f) -> vec3f {
  var v = vec3f(e.xy, 1.0 - abs(e.x) - abs(e.y));
  if v.z < 0.0 {
    let s = select(vec2f(-1.0), vec2f(1.0), v.xy >= vec2f(0.0));
    v = vec3f((vec2f(1.0) - abs(v.yx)) * s, v.z);
  }
  return normalize(v);
}

fn gi_wrc_oct_cell(dir: vec3f) -> vec2i {
  let uv = gi_wrc_oct_encode(dir) * 0.5 + vec2f(0.5);
  return clamp(vec2i(floor(uv * f32(GI_WRC_OCT_SIZE))), vec2i(0), vec2i(i32(GI_WRC_OCT_SIZE) - 1)) + vec2i(GI_WRC_OCT_BORDER);
}

fn gi_wrc_oct_border_src(tx: i32, ty: i32) -> vec2i {
  let n = i32(GI_WRC_OCT_SIZE);
  let outX = tx == 0 || tx == n + 1;
  let outY = ty == 0 || ty == n + 1;
  if outX && outY {
    return vec2i(select(0, n - 1, tx == 0), select(0, n - 1, ty == 0));
  }
  if outX {
    return vec2i(select(n - 1, 0, tx == 0), (n - 1) - (ty - 1));
  }
  if outY {
    return vec2i((n - 1) - (tx - 1), select(n - 1, 0, ty == 0));
  }
  return vec2i(tx - 1, ty - 1);
}

fn gi_wrc_mix32(v: u32) -> u32 {
  var x = v;
  x = x ^ (x >> 16u);
  x = x * 0x7feb352du;
  x = x ^ (x >> 15u);
  x = x * 0x846ca68bu;
  x = x ^ (x >> 16u);
  return x;
}
`;

/**
 * Shared read-only WRC lookup module (Anchor A2/A3) parameterized by `(group, baseBinding)`:
 *   - `baseBinding + 0`: `gi_wrc_params` (`var<uniform> GiWrcParams`)
 *   - `baseBinding + 1`: `gi_wrc_meta` (`var<storage, read> array<GiWrcMeta>`)
 *   - `baseBinding + 2`: `gi_wrc_atlas` (`texture_2d<f32>`)
 */
export function giWorldRadianceCacheSampleWgsl(group: number, baseBinding: number): string {
  return /* wgsl */ `
${WRC_COMMON_WGSL}

@group(${group}) @binding(${baseBinding}) var<uniform> gi_wrc_params: GiWrcParams;
@group(${group}) @binding(${baseBinding + 1}) var<storage, read> gi_wrc_meta: array<GiWrcMeta>;
@group(${group}) @binding(${baseBinding + 2}) var gi_wrc_atlas: texture_2d<f32>;

struct GiWrcSample {
  radiance: vec3f,
  hitDist: f32,
  skyFrac: f32,
  visWeight: f32,
  ready: bool,
}

fn gi_wrc_try_corner(
  worldPos: vec3f,
  dir: vec3f,
  coord: vec3i,
  level: u32,
  winOrigin: vec3i,
  spacing: f32,
  metaLen: u32
) -> GiWrcSample {
  var out: GiWrcSample;
  out.radiance = vec3f(0.0);
  out.hitDist = 0.0;
  out.skyFrac = 0.0;
  out.visWeight = 0.0;
  out.ready = false;

  if !gi_wrc_in_window(coord, winOrigin) {
    return out;
  }
  let slot = gi_wrc_ring_slot(coord, level);
  if slot >= metaLen {
    return out;
  }
  let m = gi_wrc_meta[slot];
  let mFlags = bitcast<u32>(m.coordAndFlags.w);
  let updateCnt = (mFlags >> 2u) & 0x3fffu;
  if !all(m.coordAndFlags.xyz == coord) || (mFlags & 1u) == 0u || updateCnt < 2u || m.offsetAndState.w < 0.50 {
    return out;
  }
  let probePos = (vec3f(coord) + vec3f(0.5)) * spacing + m.offsetAndState.xyz;
  let atlasOrigin = gi_wrc_atlas_origin(slot);

  // Wall visibility & proximity guard: reject far opposite-cube corners (> 1.45 * spacing)
  // and cross-wall corners (including 0.22 m thin walls) using the probe's stored hitDist.
  let toQuery = worldPos - probePos;
  let distPQ = length(toQuery);
  if distPQ > spacing * 1.45 {
    return out;
  }
  var visWeight = 1.0;
  if distPQ > 0.12 {
    // 2x2 bilinear + conservative min-depth visibility guard over the 10x10 guttered atlas:
    // eliminates binary popping near wall edges while strictly blocking cross-wall leaks.
    let visUv = gi_wrc_oct_encode(toQuery / distPQ) * 0.5 + vec2f(0.5);
    let vg = clamp(visUv * f32(GI_WRC_OCT_SIZE) + vec2f(0.5), vec2f(0.5), vec2f(f32(GI_WRC_OCT_SIZE) + 0.5));
    let vb = vec2i(floor(vg));
    let vf = vg - vec2f(vb);
    var vMean = 0.0;
    var vW = 0.0;
    var vMin = 1e9;
    for (var vy = 0; vy <= 1; vy++) {
      for (var vx = 0; vx <= 1; vx++) {
        let vd = textureLoad(gi_wrc_atlas, atlasOrigin + vb + vec2i(vx, vy), 0).a;
        if vd < 0.0 {
          continue;
        }
        let bw = select(1.0 - vf.x, vf.x, vx == 1) * select(1.0 - vf.y, vf.y, vy == 1);
        vMean += vd * bw;
        vW += bw;
        vMin = min(vMin, vd);
      }
    }
    // G7 Layer 2: tightened cross-wall depth guard prevents 2 m WRC corners across arches/thin walls
    // from leaking sunlit courtyard or sky radiance into shaded corridors.
    if vW <= 1e-5 || vMin < distPQ - 0.35 {
      return out;
    }
    let visDist = vMean / vW;
    if visDist < distPQ - 0.20 {
      return out;
    }
    visWeight = smoothstep(distPQ - 0.20, distPQ - 0.03, visDist);
    if visWeight <= 1e-4 {
      return out;
    }
  }

  // Seam-free valid-masked 2x2 bilinear octahedral sampling over the 10x10 guttered tile
  // (Anchor A3: UNKNOWN texels with a < 0 are excluded rather than leaking 0 into radiance).
  let uv = gi_wrc_oct_encode(dir) * 0.5 + vec2f(0.5);
  let g = clamp(uv * f32(GI_WRC_OCT_SIZE) + vec2f(0.5), vec2f(0.5), vec2f(f32(GI_WRC_OCT_SIZE) + 0.5));
  let b = vec2i(floor(g));
  let f = g - vec2f(b);
  var rSum = vec3f(0.0);
  var dSum = 0.0;
  var dW = 0.0;
  var sSum = 0.0;
  var wSum = 0.0;
  for (var dy = 0; dy <= 1; dy++) {
    for (var dx = 0; dx <= 1; dx++) {
      let tap = textureLoad(gi_wrc_atlas, atlasOrigin + b + vec2i(dx, dy), 0);
      if tap.a < 0.0 {
        continue;
      }
      let bw = select(1.0 - f.x, f.x, dx == 1) * select(1.0 - f.y, f.y, dy == 1);
      if bw <= 1e-5 {
        continue;
      }
      rSum += max(tap.rgb, vec3f(0.0)) * bw;
      if tap.a >= GI_WRC_DIST_SKY_THRESHOLD {
        sSum += bw;
      } else {
        dSum += tap.a * bw;
        dW += bw;
      }
      wSum += bw;
    }
  }
  if wSum <= 1e-5 {
    return out;
  }
  out.radiance = (rSum / wSum) * GI_WRC_INTERNAL_INV_SCALE;
  out.skyFrac = sSum / wSum;
  out.hitDist = select(64.0, dSum / dW, dW > 1e-5);
  out.visWeight = visWeight;
  out.ready = true;
  return out;
}

fn gi_wrc_sample_level(worldPos: vec3f, dir: vec3f, level: u32) -> GiWrcSample {
  var out: GiWrcSample;
  out.radiance = vec3f(0.0);
  out.hitDist = 0.0;
  out.skyFrac = 0.0;
  out.visWeight = 0.0;
  out.ready = false;

  if gi_wrc_params.origin0.w == 0 {
    return out;
  }
  let winOrigin = select(gi_wrc_params.origin1.xyz, gi_wrc_params.origin0.xyz, level == 0u);
  let spacing = select(gi_wrc_params.cfg.y, gi_wrc_params.cfg.x, level == 0u);
  let gridF = worldPos / spacing - vec3f(0.5);
  let base = vec3i(floor(gridF));
  let frac = gridF - vec3f(base);

  // Quick reject if even the closest corner is outside the active toroidal clipmap window.
  let nearCoord = base + vec3i(select(0, 1, frac.x >= 0.5), select(0, 1, frac.y >= 0.5), select(0, 1, frac.z >= 0.5));
  if !gi_wrc_in_window(nearCoord, winOrigin) {
    return out;
  }

  let metaLen = arrayLength(&gi_wrc_meta);
  // Complete 8-corner trilinear interpolation (eliminates discrete corner switching across frac=0.5).
  var radAcc = vec3f(0.0);
  var finiteDistAcc = 0.0;
  var finiteW = 0.0;
  var skyW = 0.0;
  var wAcc = 0.0;

  for (var c = 0u; c < 8u; c++) {
    let dx = i32(c & 1u);
    let dy = i32((c >> 1u) & 1u);
    let dz = i32((c >> 2u) & 1u);
    let coord = base + vec3i(dx, dy, dz);
    let res = gi_wrc_try_corner(worldPos, dir, coord, level, winOrigin, spacing, metaLen);
    if !res.ready {
      continue;
    }
    let triW =
      select(1.0 - frac.x, frac.x, dx == 1) *
      select(1.0 - frac.y, frac.y, dy == 1) *
      select(1.0 - frac.z, frac.z, dz == 1) *
      res.visWeight;
    let w = max(triW, 0.01);
    radAcc += res.radiance * w;
    if res.skyFrac >= 0.5 {
      skyW += w;
    } else {
      finiteDistAcc += res.hitDist * w;
      finiteW += w;
    }
    wAcc += w;
  }
  if wAcc > 1e-4 {
    out.radiance = radAcc / wAcc;
    out.skyFrac = skyW / wAcc;
    out.hitDist = select(64.0, finiteDistAcc / finiteW, finiteW > 1e-4);
    out.ready = true;
  }
  return out;
}

fn gi_wrc_has_ready_level(worldPos: vec3f, level: u32) -> bool {
  let winOrigin = select(gi_wrc_params.origin1.xyz, gi_wrc_params.origin0.xyz, level == 0u);
  let spacing = select(gi_wrc_params.cfg.y, gi_wrc_params.cfg.x, level == 0u);
  let coord = vec3i(floor(worldPos / spacing));
  if !gi_wrc_in_window(coord, winOrigin) {
    return false;
  }
  let slot = gi_wrc_ring_slot(coord, level);
  if slot >= arrayLength(&gi_wrc_meta) {
    return false;
  }
  let m = gi_wrc_meta[slot];
  let mFlags = bitcast<u32>(m.coordAndFlags.w);
  let updateCnt = (mFlags >> 2u) & 0x3fffu;
  return all(m.coordAndFlags.xyz == coord) && (mFlags & 1u) != 0u && updateCnt >= 2u && m.offsetAndState.w >= 0.50;
}

fn gi_wrc_has_ready(worldPos: vec3f) -> bool {
  if gi_wrc_params.origin0.w == 0 {
    return false;
  }
  return gi_wrc_has_ready_level(worldPos, 0u) || gi_wrc_has_ready_level(worldPos, 1u);
}

fn gi_wrc_sample(worldPos: vec3f, dir: vec3f) -> GiWrcSample {
  let l0 = gi_wrc_sample_level(worldPos, dir, 0u);
  if l0.ready {
    return l0;
  }
  return gi_wrc_sample_level(worldPos, dir, 1u);
}
`;
}

/**
 * Shared demand-marking helper for Pass 1 (`gi_screen_probe_place`):
 *   - `baseBinding + 0`: `gi_wrc_mark_params` (`var<uniform> GiWrcParams`)
 *   - `baseBinding + 1`: `gi_wrc_marks` (`var<storage, read_write> array<atomic<u32>>`)
 */
export function giWorldRadianceCacheMarkWgsl(group: number, baseBinding: number): string {
  return /* wgsl */ `
${WRC_COMMON_WGSL}

@group(${group}) @binding(${baseBinding}) var<uniform> gi_wrc_mark_params: GiWrcParams;
@group(${group}) @binding(${baseBinding + 1}) var<storage, read_write> gi_wrc_marks: array<atomic<u32>>;

fn gi_wrc_mark_point(worldPos: vec3f) {
  if gi_wrc_mark_params.origin0.w == 0 {
    return;
  }
  let frameTag = bitcast<u32>(gi_wrc_mark_params.origin1.w) + 1u;
  let marksLen = arrayLength(&gi_wrc_marks);
  for (var level = 0u; level < 2u; level++) {
    let winOrigin = select(gi_wrc_mark_params.origin1.xyz, gi_wrc_mark_params.origin0.xyz, level == 0u);
    let spacing = select(gi_wrc_mark_params.cfg.y, gi_wrc_mark_params.cfg.x, level == 0u);
    let base = vec3i(floor(worldPos / spacing - vec3f(0.5)));
    for (var c = 0u; c < 8u; c++) {
      let coord = base + vec3i(i32(c & 1u), i32((c >> 1u) & 1u), i32((c >> 2u) & 1u));
      if !gi_wrc_in_window(coord, winOrigin) {
        continue;
      }
      let slot = gi_wrc_ring_slot(coord, level);
      if slot < marksLen && atomicLoad(&gi_wrc_marks[slot]) != frameTag {
        atomicStore(&gi_wrc_marks[slot], frameTag);
      }
    }
  }
}
`;
}

/**
 * WRC Pass 1 (`gi_wrc_select`): single-workgroup (256 threads) strict priority scheduler.
 * Scans all 1,728 toroidal clipmap slots in 4 priority tiers:
 *   - Tier 0: screen-marked slots that are uninitialized/scrolled (instant visibility response)
 *   - Tier 1a/1b: proactive 360-degree camera-sphere uninitialized L0/L1 slots (pre-warms behind camera!)
 *   - Tier 2: round-robin steady refresh of screen-marked and nearby active slots
 * Writes `wrcQueue[0..count-1]` and `wrcIndirectArgs` directly (no separate prepare pass).
 */
export function giWrcSelectWgsl(): string {
  return /* wgsl */ `
${WRC_COMMON_WGSL}

@group(0) @binding(0) var<uniform> gi_wrc_params: GiWrcParams;
@group(0) @binding(1) var<storage, read> gi_wrc_meta: array<GiWrcMeta>;
@group(0) @binding(2) var<storage, read> gi_wrc_marks: array<u32>;
@group(0) @binding(3) var<storage, read_write> gi_wrc_queue: array<GiWrcQueueItem>;
@group(0) @binding(4) var<storage, read_write> gi_wrc_indirect: array<u32>;
@group(0) @binding(5) var<storage, read> gi_wrc_dirty_boxes: array<vec4f>;

fn gi_wrc_hits_dirty_box(pos: vec3f, pad: f32) -> bool {
  let count = bitcast<u32>(gi_wrc_dirty_boxes[0].x);
  if count == 0u {
    return false;
  }
  let limit = min(count, 64u);
  for (var i = 0u; i < limit; i++) {
    let bMin = gi_wrc_dirty_boxes[1u + i * 2u].xyz - vec3f(pad);
    let bMax = gi_wrc_dirty_boxes[2u + i * 2u].xyz + vec3f(pad);
    if all(pos >= bMin) && all(pos <= bMax) {
      return true;
    }
  }
  return false;
}

var<workgroup> wg_count: atomic<u32>;

fn gi_wrc_slot_coord(slot: u32, level: u32, origin: vec3i) -> vec3i {
  let local = slot - level * GI_WRC_SLOTS_PER_LEVEL;
  let wx = i32(local % u32(GI_WRC_DIM_X));
  let wy = i32((local / u32(GI_WRC_DIM_X)) % u32(GI_WRC_DIM_Y));
  let wz = i32(local / u32(GI_WRC_DIM_X * GI_WRC_DIM_Y));

  let hx = GI_WRC_DIM_X / 2;
  let hy = GI_WRC_DIM_Y / 2;
  let hz = GI_WRC_DIM_Z / 2;

  let ox = gi_wrc_wrap(origin.x - hx, GI_WRC_DIM_X);
  let oy = gi_wrc_wrap(origin.y - hy, GI_WRC_DIM_Y);
  let oz = gi_wrc_wrap(origin.z - hz, GI_WRC_DIM_Z);

  let dx = gi_wrc_wrap(wx - ox, GI_WRC_DIM_X) - hx;
  let dy = gi_wrc_wrap(wy - oy, GI_WRC_DIM_Y) - hy;
  let dz = gi_wrc_wrap(wz - oz, GI_WRC_DIM_Z) - hz;
  return origin + vec3i(dx, dy, dz);
}

@compute @workgroup_size(256)
fn gi_wrc_select(@builtin(local_invocation_index) lid: u32) {
  if lid == 0u {
    atomicStore(&wg_count, 0u);
  }
  workgroupBarrier();

  let enabled = gi_wrc_params.origin0.w != 0;
  let frameIndex = bitcast<u32>(gi_wrc_params.origin1.w);
  let frameTag = frameIndex + 1u;
  let maxFreshUpdates = min(gi_wrc_params.ctrl.x, arrayLength(&gi_wrc_queue));
  let maxSteadyUpdates = min(gi_wrc_params.ctrl.w, maxFreshUpdates);
  let rrOffset = gi_wrc_params.ctrl.y;
  let resetAll = gi_wrc_params.ctrl.z != 0u;
  let lightingResponse = gi_wrc_params.cfg.w > 0.5;

  // 5 strict priority passes over all 1,728 slots (7 iterations per thread).
  for (var tier = 0u; tier < 5u; tier++) {
    let tierLimit = select(maxFreshUpdates, maxSteadyUpdates, tier >= 3u);
    if enabled && tierLimit > 0u {
      for (var iter = 0u; iter < 7u; iter++) {
        let rawIdx = iter * 256u + lid;
        if rawIdx >= GI_WRC_TOTAL_SLOTS {
          continue;
        }
        let slot = (rawIdx + rrOffset) % GI_WRC_TOTAL_SLOTS;
        let level = select(1u, 0u, slot < GI_WRC_SLOTS_PER_LEVEL);
        let origin = select(gi_wrc_params.origin1.xyz, gi_wrc_params.origin0.xyz, level == 0u);
        let targetCoord = gi_wrc_slot_coord(slot, level, origin);
        let delta = targetCoord - origin;
        let dist2 = delta.x * delta.x + delta.y * delta.y * 2 + delta.z * delta.z;

        let m = gi_wrc_meta[slot];
        let metaFlags = bitcast<u32>(m.coordAndFlags.w);
        let coordMatches = all(m.coordAndFlags.xyz == targetCoord);
        let isValid = (metaFlags & 1u) != 0u;
        let isSolid = (metaFlags & 2u) != 0u;
        let updateCnt = (metaFlags >> 2u) & 0x3fffu;
        let lastLow16 = (metaFlags >> 16u) & 0xffffu;
        let curLow16 = frameIndex & 0xffffu;
        let ageFrames = (curLow16 - lastLow16) & 0xffffu;
        // Proven-solid slots wait 64 frames; uncomposed/low-coverage invalid slots wait 16 frames
        // so out-of-SDF-window probes do not starve active probes every frame.
        let cooldown = select(16u, 64u, isSolid);
        let inCooldown = coordMatches && !isValid && (metaFlags != 0u) && ageFrames < cooldown;
        let spacing = select(gi_wrc_params.cfg.y, gi_wrc_params.cfg.x, level == 0u);
        let nominalPos = (vec3f(targetCoord) + vec3f(0.5)) * spacing;
        let inDirtyBox = gi_wrc_hits_dirty_box(nominalPos, spacing * 1.5);
        let isFresh = resetAll || inDirtyBox || !coordMatches || (!isValid && !inCooldown);

        let markTag = gi_wrc_marks[slot];
        let isMarkedRecent = markTag != 0u && frameTag >= markTag && (frameTag - markTag) <= 5u;
        let isMarkedWarm = markTag != 0u && frameTag >= markTag && (frameTag - markTag) <= 16u;

        var take = false;
        if tier == 0u {
          // Tier 0: dirty-box invalidated probes or freshly marked visible probes -> trace immediately!
          take = inDirtyBox || (isFresh && isMarkedRecent);
        } else if tier == 1u {
          // Tier 1: proactive 360-degree inner L0 sphere pre-warm (within ~7 m of camera).
          take = isFresh && !isMarkedRecent && level == 0u && dist2 <= 12;
        } else if tier == 2u {
          // Tier 2: proactive 360-degree outer L0 + full L1 pre-warm (covers whole room & distant wings).
          take = isFresh && !isMarkedRecent && ((level == 0u && dist2 > 12 && dist2 <= 36) || (level == 1u && dist2 <= 36));
        } else if tier == 3u {
          // Tier 3: lighting-response urgent refresh of screen-visible probes FIRST (frame 0 response),
          // with a 2-frame cooldown so distant L0/L1 probes in Tier 4 also complete multiple smooth sweeps.
          take = lightingResponse && !isFresh && isValid && isMarkedRecent && ageFrames >= 2u;
        } else {
          // Tier 4: steady refresh of already-initialized visible/nearby probes, or remaining L0/L1
          // probes during lightingResponse (capped to maxSteadyUpdates).
          let inScope = (lightingResponse && !isMarkedRecent) || (!lightingResponse && (isMarkedWarm || (level == 0u && dist2 <= 16) || (level == 1u && dist2 <= 12)));
          if !isFresh && isValid && inScope {
            take = ageFrames >= 2u;
          }
        }

        if take {
          let curCnt = atomicLoad(&wg_count);
          if curCnt < tierLimit {
            let q = atomicAdd(&wg_count, 1u);
            if q < tierLimit {
              let packed = (slot & 0xffffu) | (level << 16u) | (select(0u, 1u, isFresh) << 24u);
              gi_wrc_queue[q] = GiWrcQueueItem(vec4i(targetCoord, bitcast<i32>(packed)));
            }
          }
        }
      }
    }
    workgroupBarrier();
    if lid == 0u && atomicLoad(&wg_count) > tierLimit {
      atomicStore(&wg_count, tierLimit);
    }
    workgroupBarrier();
  }

  if lid == 0u {
    let total = min(atomicLoad(&wg_count), maxFreshUpdates);
    gi_wrc_indirect[0] = total;
    gi_wrc_indirect[1] = 1u;
    gi_wrc_indirect[2] = 1u;
    gi_wrc_indirect[3] = total;
  }
}
`;
}

/**
 * WRC Pass 2 (`gi_wrc_update`): `dispatchWorkgroupsIndirect(wrcIndirect, 0)`, 1 WG (64 threads) = 1 probe.
 * Each thread traces 1 stratified full-sphere 8x8 octahedral direction using Anchor A2
 * (`gi_world_trace` + `gi_world_radiance` + `gi_environment`), blends EMA with read-only `wrcAtlas`,
 * and writes updated cells + metadata to compact staging buffers (128 KiB).
 */
export function giWrcUpdateWgsl(physical: boolean): string {
  return /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${giWorldEnvironmentWgsl(physical)}
${WRC_COMMON_WGSL}

@group(3) @binding(0) var<uniform> gi_wrc_params: GiWrcParams;
@group(3) @binding(1) var<storage, read> gi_wrc_queue: array<GiWrcQueueItem>;
@group(3) @binding(2) var<storage, read> gi_wrc_meta: array<GiWrcMeta>;
@group(3) @binding(3) var gi_wrc_atlas_read: texture_2d<f32>;
@group(3) @binding(4) var<storage, read_write> gi_wrc_staging: array<vec2u>;
@group(3) @binding(5) var<storage, read_write> gi_wrc_staging_meta: array<GiWrcMeta>;

var<workgroup> wg_probe_pos: vec3f;
var<workgroup> wg_probe_offset: vec3f;
var<workgroup> wg_probe_valid: u32;
var<workgroup> wg_probe_solid: u32;
var<workgroup> wg_prev_count: u32;
var<workgroup> wg_valid_cells: atomic<u32>;

fn gi_wrc_sdf_dist(p: vec3f, fine: bool) -> f32 {
  let d = gi_world_trace_sample(p, fine);
  if d >= 0.0 {
    return d;
  }
  return gi_world_trace_sample(p, !fine);
}

@compute @workgroup_size(64)
fn gi_wrc_update(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let qIdx = wgId.x;
  if qIdx >= arrayLength(&gi_wrc_queue) {
    return;
  }
  let item = gi_wrc_queue[qIdx];
  let coord = item.coordAndSlot.xyz;
  let packed = bitcast<u32>(item.coordAndSlot.w);
  let slot = packed & 0xffffu;
  let level = (packed >> 16u) & 1u;
  let isFresh = ((packed >> 24u) & 1u) != 0u;
  let spacing = select(gi_wrc_params.cfg.y, gi_wrc_params.cfg.x, level == 0u);
  let nominalPos = (vec3f(coord) + vec3f(0.5)) * spacing;

  if lid == 0u {
    atomicStore(&wg_valid_cells, 0u);
    var offset = vec3f(0.0);
    var valid = 1u;
    var solid = 0u;
    var prevCount = 0u;
    let prevMeta = gi_wrc_meta[slot];
    let prevFlags = bitcast<u32>(prevMeta.coordAndFlags.w);
    let reusePrev = !isFresh && all(prevMeta.coordAndFlags.xyz == coord) && (prevFlags & 1u) != 0u;
    if reusePrev {
      offset = prevMeta.offsetAndState.xyz;
      prevCount = (prevFlags >> 2u) & 0x3fffu;
    } else {
      // Push probe out of nearby walls along SDF gradient so it never sits inside solid geometry.
      let fine = level == 0u;
      let voxel = select(0.4, 0.1, fine);
      let d0 = gi_wrc_sdf_dist(nominalPos, fine);
      if d0 < 0.0 {
        valid = 0u;
      } else if d0 < 0.30 {
        let e = voxel * 1.5;
        let dx = gi_wrc_sdf_dist(nominalPos + vec3f(e, 0.0, 0.0), fine) - gi_wrc_sdf_dist(nominalPos - vec3f(e, 0.0, 0.0), fine);
        let dy = gi_wrc_sdf_dist(nominalPos + vec3f(0.0, e, 0.0), fine) - gi_wrc_sdf_dist(nominalPos - vec3f(0.0, e, 0.0), fine);
        let dz = gi_wrc_sdf_dist(nominalPos + vec3f(0.0, 0.0, e), fine) - gi_wrc_sdf_dist(nominalPos - vec3f(0.0, 0.0, e), fine);
        let g = vec3f(dx, dy, dz);
        let gLen = length(g);
        if gLen > 1e-4 {
          offset = (g / gLen) * clamp(0.35 - d0, 0.10, 0.45);
          let d1 = gi_wrc_sdf_dist(nominalPos + offset, fine);
          if d1 >= 0.0 && d1 < 0.08 {
            offset += (g / gLen) * 0.30;
          }
        }
        let dFinal = gi_wrc_sdf_dist(nominalPos + offset, fine);
        if dFinal < 0.04 {
          valid = 0u;
          solid = select(0u, 1u, dFinal >= 0.0);
        }
      }
    }
    wg_probe_offset = offset;
    wg_probe_pos = nominalPos + offset;
    wg_probe_valid = valid;
    wg_probe_solid = solid;
    wg_prev_count = prevCount;
  }
  workgroupBarrier();

  // Full 64-direction update on fresh probes or lighting-response events; 32 alternating directions on steady refresh.
  let fullRefresh = isFresh || (gi_wrc_params.cfg.w > 0.5);
  let parity = wg_prev_count & 1u;
  var cellId = lid;
  var shouldTrace = true;
  if !fullRefresh {
    if lid < 32u {
      cellId = lid * 2u + (((lid >> 2u) + parity) & 1u);
      shouldTrace = true;
    } else {
      let k = lid - 32u;
      cellId = k * 2u + (((k >> 2u) + (parity ^ 1u)) & 1u);
      shouldTrace = false;
    }
  }
  let ox = cellId & 7u;
  let oy = cellId >> 3u;
  let stagingIdx = qIdx * 64u + cellId;
  let frameIndex = bitcast<u32>(gi_wrc_params.origin1.w);

  if wg_probe_valid != 0u {
    var prevRad = vec3f(0.0);
    var prevDist = GI_WRC_DIST_UNKNOWN;
    if !isFresh {
      let atlasOrigin = gi_wrc_atlas_origin(slot);
      let pv = textureLoad(gi_wrc_atlas_read, atlasOrigin + vec2i(i32(ox) + GI_WRC_OCT_BORDER, i32(oy) + GI_WRC_OCT_BORDER), 0);
      if pv.a >= 0.0 {
        prevRad = max(pv.rgb, vec3f(0.0));
        prevDist = pv.a;
      }
    }

    var newRad = vec3f(0.0);
    var newDist = GI_WRC_DIST_UNKNOWN;
    if shouldTrace {
      let h = gi_wrc_mix32((slot * 747796405u) ^ (cellId * 2891336453u) ^ (frameIndex * 1664525u));
      let jx = 0.15 + 0.70 * (f32(h & 0xffffu) * (1.0 / 65536.0));
      let jy = 0.15 + 0.70 * (f32(h >> 16u) * (1.0 / 65536.0));
      let e = ((vec2f(f32(ox) + jx, f32(oy) + jy)) / f32(GI_WRC_OCT_SIZE)) * 2.0 - vec2f(1.0);
      let dir = gi_wrc_oct_decode(e);

      let hit = gi_world_trace(wg_probe_pos, dir, 64.0);
      if hit.kind == ${GI_WORLD_TRACE_KIND.hit}u {
        let rad = gi_world_radiance(hit.position, hit.normal);
        if rad.ready {
          newRad = max(rad.Lo, vec3f(0.0)) * GI_WRC_INTERNAL_SCALE;
          newDist = min(max(hit.t, 0.0), GI_WRC_DIST_MAX_HIT);
        }
      } else if hit.kind == ${GI_WORLD_TRACE_KIND.escape}u {
        newRad = max(gi_environment(wg_probe_pos, dir), vec3f(0.0)) * GI_WRC_INTERNAL_SCALE;
        newDist = GI_WRC_DIST_SKY_VALUE;
      }

      if newDist >= 0.0 {
        let rayLum = dot(newRad, vec3f(0.2126, 0.7152, 0.0722));
        let maxLum = 24.0 * GI_WRC_INTERNAL_SCALE;
        if rayLum > maxLum {
          newRad *= maxLum / rayLum;
        }
      }
    }

    var outRad = vec3f(0.0);
    var outDist = GI_WRC_DIST_UNKNOWN;
    let hasNew = newDist >= 0.0;
    let hasPrev = prevDist >= 0.0;
    if hasNew && hasPrev {
      let lightingResp = gi_wrc_params.cfg.w;
      let steadyAlpha = select(0.22, 0.50, wg_prev_count < 4u);
      // Fast lighting-response overwrite (0.85 stage 1 wipes stale sun, 0.45 stage 2 settles variance)
      // so every L0/L1 WRC probe converges cleanly before steady handoff.
      let alpha = select(steadyAlpha, select(0.85, 0.45, lightingResp >= 1.5), lightingResp > 0.5);
      outRad = mix(prevRad, newRad, alpha);
      let bothFinite = prevDist < GI_WRC_DIST_SKY_THRESHOLD && newDist < GI_WRC_DIST_SKY_THRESHOLD;
      outDist = select(newDist, mix(prevDist, newDist, max(alpha, 0.35)), bothFinite);
    } else if hasNew {
      outRad = newRad;
      outDist = newDist;
    } else if hasPrev {
      outRad = prevRad;
      outDist = prevDist;
    }

    if outDist >= 0.0 {
      atomicAdd(&wg_valid_cells, 1u);
    }
    let clamped = clamp(outRad, vec3f(0.0), vec3f(65000.0));
    gi_wrc_staging[stagingIdx] = vec2u(
      pack2x16float(clamped.rg),
      pack2x16float(vec2f(clamped.b, outDist))
    );
  } else {
    gi_wrc_staging[stagingIdx] = vec2u(0u, pack2x16float(vec2f(0.0, GI_WRC_DIST_UNKNOWN)));
  }
  workgroupBarrier();

  if lid == 0u {
    let validCells = atomicLoad(&wg_valid_cells);
    let readyFrac = f32(validCells) * (1.0 / 64.0);
    let nextCount = min(wg_prev_count + 1u, 16383u);
    let flagWord = select(0u, 1u, wg_probe_valid != 0u && validCells >= 8u) |
      select(0u, 2u, wg_probe_solid != 0u) |
      ((nextCount & 0x3fffu) << 2u) |
      ((frameIndex & 0xffffu) << 16u);
    gi_wrc_staging_meta[qIdx] = GiWrcMeta(
      vec4i(coord, bitcast<i32>(flagWord)),
      vec4f(wg_probe_offset, readyFrac)
    );
  }
}
`;
}

/**
 * WRC Pass 3 (`gi_wrc_commit`): copies staged probes into `wrcAtlas` + `wrcMeta` (~0.005 ms).
 */
export function giWrcCommitWgsl(): string {
  return /* wgsl */ `
${WRC_COMMON_WGSL}

@group(0) @binding(0) var<storage, read> gi_wrc_queue: array<GiWrcQueueItem>;
@group(0) @binding(1) var<storage, read> gi_wrc_staging: array<vec2u>;
@group(0) @binding(2) var<storage, read> gi_wrc_staging_meta: array<GiWrcMeta>;
@group(0) @binding(3) var<storage, read_write> gi_wrc_meta: array<GiWrcMeta>;
@group(0) @binding(4) var gi_wrc_atlas_write: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(10, 10)
fn gi_wrc_commit(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let qIdx = wgId.x;
  if qIdx >= arrayLength(&gi_wrc_queue) {
    return;
  }
  let item = gi_wrc_queue[qIdx];
  let slot = bitcast<u32>(item.coordAndSlot.w) & 0xffffu;
  if slot >= arrayLength(&gi_wrc_meta) {
    return;
  }
  let tx = i32(localId.x);
  let ty = i32(localId.y);
  let srcCell = gi_wrc_oct_border_src(tx, ty);
  let cellIdx = u32(srcCell.y) * GI_WRC_OCT_SIZE + u32(srcCell.x);
  let packed = gi_wrc_staging[qIdx * 64u + cellIdx];
  let rg = unpack2x16float(packed.x);
  let bd = unpack2x16float(packed.y);
  let atlasOrigin = gi_wrc_atlas_origin(slot);
  textureStore(gi_wrc_atlas_write, atlasOrigin + vec2i(tx, ty), vec4f(rg.x, rg.y, bd.x, bd.y));
  if lid == 0u {
    gi_wrc_meta[slot] = gi_wrc_staging_meta[qIdx];
  }
}
`;
}

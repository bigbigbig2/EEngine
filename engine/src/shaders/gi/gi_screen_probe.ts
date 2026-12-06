import type { GlobalIlluminationProfile } from "../../render/gi/GlobalIlluminationSettings.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../../gpu/GpuVisibilityKeyAbi.js";
import { PACKED_CAMERA_TYPE } from "../packed_camera.js";
import { LINEAR_REC2020_TO_REC709_WGSL } from "../working_color.js";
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
export const GI_SCREEN_PROBE_PARAMS_BYTES = 192; // dims, cfg, flags, prevDims + two mat4x4f reprojection matrices
export const GI_PIXEL_DENOISE_PARAMS_BYTES = 128;
export const GI_SCREEN_PROBE_LIT_MAX_FOOTPRINT = 4;

/** G7 Layer 1 (Brixelizer GI-style 6-Face Oriented Near-Field World-Space Brick SH-L1 Cache):
 * 24x12x24 toroidal clipmap x 6 principal-axis faces (+-X/+-Y/+-Z) at 0.75 m spacing = 18 x 9 x 18 m
 * around camera (6,912 bricks x 6 faces = 41,472 face-slots, 4.11 MiB total). Orthogonal corbels,
 * doorframes, and arch ribs never get overwritten by adjacent flat corridor wall normals. */
export const GI_BRICK_SH_DIM_X = 24;
export const GI_BRICK_SH_DIM_Y = 12;
export const GI_BRICK_SH_DIM_Z = 24;
export const GI_BRICK_SH_FACES = 6;
export const GI_BRICK_SH_CELLS = GI_BRICK_SH_DIM_X * GI_BRICK_SH_DIM_Y * GI_BRICK_SH_DIM_Z;
export const GI_BRICK_SH_SLOTS = GI_BRICK_SH_CELLS * GI_BRICK_SH_FACES;
export const GI_BRICK_SH_SPACING = 0.75;
export const GI_BRICK_SH_PARAMS_BYTES = 32; // origin vec4i + cfg vec4u
export const GI_BRICK_SH_ACCUM_WORDS = 14;  // 12 SH-L1 i32 + 1 skyVis i32 + 1 weightSum i32

/** Pure CPU mirror of WGSL `gi_brick_axis` (6-way dominant axis: 0=+X, 1=-X, 2=+Y, 3=-Y, 4=+Z, 5=-Z). */
export function giBrickShAxis(normal: readonly [number, number, number]): number {
  const [x, y, z] = normal;
  const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
  if (ax >= ay && ax >= az) return x >= 0 ? 0 : 1;
  if (ay >= az) return y >= 0 ? 2 : 3;
  return z >= 0 ? 4 : 5;
}

/** Pure CPU mirror of WGSL `gi_brick_face_slot` (toroidal 24x12x24x6 face-slot index). */
export function giBrickShFaceSlot(coord: readonly [number, number, number], axis: number): number {
  const rx = ((coord[0] % GI_BRICK_SH_DIM_X) + GI_BRICK_SH_DIM_X) % GI_BRICK_SH_DIM_X;
  const ry = ((coord[1] % GI_BRICK_SH_DIM_Y) + GI_BRICK_SH_DIM_Y) % GI_BRICK_SH_DIM_Y;
  const rz = ((coord[2] % GI_BRICK_SH_DIM_Z) + GI_BRICK_SH_DIM_Z) % GI_BRICK_SH_DIM_Z;
  return ((rz * GI_BRICK_SH_DIM_Y + ry) * GI_BRICK_SH_DIM_X + rx) * GI_BRICK_SH_FACES + (axis % GI_BRICK_SH_FACES);
}

/** Pure CPU mirror of Pass 5A Ambient-Cube 6-face basis weights (`geoN^2`, sum === 1.0 for unit normal). */
export function giBrickShAmbientCubeWeights(
  normal: readonly [number, number, number]
): readonly { readonly axis: number; readonly weight: number }[] {
  const [nx, ny, nz] = normal;
  const candidates = [
    { axis: nx >= 0 ? 0 : 1, weight: nx * nx },
    { axis: ny >= 0 ? 2 : 3, weight: ny * ny },
    { axis: nz >= 0 ? 4 : 5, weight: nz * nz },
  ];
  return candidates.filter((c) => c.weight >= 0.02);
}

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
  prevDims: vec4u,  // x=prevGridW, y=prevGridH, z=lit history valid, w=static probe placement
  prevViewProjection: mat4x4f,
  prevLitViewProjection: mat4x4f,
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
const GI_OCT_SIZE: u32 = ${octSize}u;
const GI_OCT_CELLS: u32 = ${octSize * octSize}u;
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
}

const SHARED_STRUCTS_WGSL = sharedStructsWgsl(GI_SCREEN_PROBE_OCT_SIZE);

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
  let nKey = textureLoad(gi_view_keys, vec2i(px), 0).xy;
  if all(nKey == center.key) {
    let d = textureLoad(gi_view_depth, vec2i(px), 0);
    return d > 0.0 && d <= 1.0;
  }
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
  let offs = array<vec2i, 4>(
    vec2i(-span, -span), vec2i(span, -span), vec2i(-span, span), vec2i(span, span)
  );
  for (var k = 0u; k < 4u; k++) {
    let np = vec2u(clamp(ip + offs[k], vec2i(0), maxP));
    if !gi_probe_neighbor_coplanar(np, center, cN) {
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
  // Deterministic tile-center anchor (zero frame-dependent R2 jumping during motion so split
  // edge/corner tiles never ping-pong between bright and dark surfaces on consecutive frames).
  let halfTile = tileSize / 2u;
  let primary = min(tileBase + vec2u(halfTile), ext - vec2u(1u));
  var receiver = gi_view_read_winner(primary);

  if !(receiver.positionDepth.w > 0.0 && gi_probe_surface_smooth(primary, ext, receiver)) && tileSize >= 8u {
    let q1 = tileSize / 4u;
    let q2 = halfTile;
    let q3 = tileSize - q1;
    let samples = array<vec2u, 9>(
      vec2u(q2, q2),
      vec2u(q1, q2), vec2u(q3, q2), vec2u(q2, q1), vec2u(q2, q3),
      vec2u(q1, q1), vec2u(q3, q1), vec2u(q1, q3), vec2u(q3, q3)
    );
    var cands: array<GiViewReceiver, 9>;
    var norms: array<vec3f, 9>;
    var validCnt = 0u;
    for (var k = 0u; k < 9u; k++) {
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
    var bestAxis = 7u;
    for (var i = 0u; i < validCnt; i++) {
      let di = cands[i].positionDepth.w;
      let pi = cands[i].positionDepth.xyz;
      let ni = norms[i];
      let maxPlane = max(0.05, di * 0.02);
      var support = 0u;
      for (var j = 0u; j < validCnt; j++) {
        let relD = abs(cands[j].positionDepth.w - di) / max(di, 0.1);
        let planeDist = abs(dot(cands[j].positionDepth.xyz - pi, ni));
        if relD <= 0.08 && dot(norms[j], ni) >= 0.88 && planeDist <= maxPlane {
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
        bestIdx = i;
      }
    }
    if bestSupport >= 1u {
      var centerMatchesWinner = false;
      if receiver.positionDepth.w > 0.0 {
        let cD = receiver.positionDepth.w;
        let cN = normalize(receiver.normalPlane.xyz);
        let winD = cands[bestIdx].positionDepth.w;
        let winN = norms[bestIdx];
        let pDist = abs(dot(receiver.positionDepth.xyz - cands[bestIdx].positionDepth.xyz, winN));
        centerMatchesWinner = abs(cD - winD) / max(winD, 0.1) <= 0.08 && dot(cN, winN) >= 0.88 && pDist <= max(0.05, winD * 0.02);
      }
      if !centerMatchesWinner {
        receiver = cands[bestIdx];
      }
      // UE5 Lumen foliage / high-frequency canopy stabilization: when >= 5 samples in a 16x16 tile
      // share tight depth (<= 8%) yet have no >= 3 coplanar cluster (bestSupport <= 2), the tile is
      // dense micro-leaf foliage/hedge. Anchor the probe on the shallowest outer-shell leaf with
      // the outward-averaged macro canopy normal so rays trace out of the canopy instead of
      // self-intersecting interior leaves (eliminates 16x16 black/white polka-dot boiling).
      if validCnt >= 5u && bestSupport <= 2u {
        let camPos = gi_view_camera.view_matrix_inverse[3].xyz;
        var sameDepthCnt = 0u;
        var outerIdx = bestIdx;
        var outerDepth = cands[bestIdx].positionDepth.w;
        var avgN = vec3f(0.0);
        for (var i = 0u; i < validCnt; i++) {
          let di = cands[i].positionDepth.w;
          if abs(di - bestDepth) / max(bestDepth, 0.1) <= 0.08 {
            sameDepthCnt += 1u;
            let toCam = camPos - cands[i].positionDepth.xyz;
            let ni = select(-norms[i], norms[i], dot(norms[i], toCam) >= 0.0);
            avgN += ni;
            if di < outerDepth {
              outerDepth = di;
              outerIdx = i;
            }
          }
        }
        if sameDepthCnt >= 4u && dot(avgN, avgN) > 1e-4 {
          receiver = cands[outerIdx];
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
    // Deterministic 5-tap coplanar cross + full 4-cell (2x2) coarse block mean:
    // eliminates odd/even frame top0/top1 jumping and covers all 4 fine cells per block.
    let offs5 = array<vec2i, 5>(
      vec2i(0, 0),
      vec2i(-1, 0),
      vec2i(1, 0),
      vec2i(0, -1),
      vec2i(0, 1)
    );
    for (var bIdx = localRay; bIdx < 16u; bIdx += safeSpp) {
      var bLum = 0.0;
      if hasPrevGrid {
        let bx = i32(bIdx & 3u) * ${is4x4 ? "1" : "2"};
        let by = i32(bIdx >> 2u) * ${is4x4 ? "1" : "2"};
        var lSum = 0.0;
        var lCnt = 0.0;
        for (var tap = 0u; tap < 5u; tap++) {
          let rawCoord = pCenter + offs5[tap];
          if any(rawCoord < vec2i(0)) || any(rawCoord >= vec2i(prevGrid)) {
            continue;
          }
          let pm = textureLoad(gi_prev_meta, rawCoord, 0);
          if pm.a <= 0.0 || pm.b <= 0.0 { continue; }
          let relD = abs(pm.b - prevClipW) / max(prevClipW, 0.1);
          let pn = gi_probe_oct_decode(pm.xy);
          if relD > 0.20 || dot(pn, geom.normalValid.xyz) < 0.85 || ((pn.z >= 0.0) != (geom.normalValid.z >= 0.0)) {
            continue;
          }
          let baseTex = rawCoord * i32(GI_OCT_SIZE) + vec2i(bx, by);
          let v00 = textureLoad(gi_oct_prev, baseTex, 0);
          if v00.a >= 0.0 {
            lSum += dot(max(v00.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
            lCnt += 1.0;
          }${is4x4 ? "" : `
          let v10 = textureLoad(gi_oct_prev, baseTex + vec2i(1, 0), 0);
          if v10.a >= 0.0 {
            lSum += dot(max(v10.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
            lCnt += 1.0;
          }
          let v01 = textureLoad(gi_oct_prev, baseTex + vec2i(0, 1), 0);
          if v01.a >= 0.0 {
            lSum += dot(max(v01.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
            lCnt += 1.0;
          }
          let v11 = textureLoad(gi_oct_prev, baseTex + vec2i(1, 1), 0);
          if v11.a >= 0.0 {
            lSum += dot(max(v11.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
            lCnt += 1.0;
          }`}
        }
        if lCnt > 0.0 {
          bLum = lSum / lCnt;
        }
      }
      // Weight incoming block radiance by the exact hemisphere BRDF cosine lobe cos(theta)
      // (Lumen-style 2D structured importance PDF = L(omega) * cos(theta)).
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

  if inBounds {
    gi_probe_ray_samples[idx] = gi_probe_pack_unknown_sample();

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
          // Quality 32 spp structured importance allocation: top-4 cosine-weighted blocks receive
          // full 2x2 (4 rays/frame, 1-frame refresh); remaining 12 blocks share the other 16 rays
          // (3-frame full refresh, zero collisions).
          if localRay < 16u {
            let tier = localRay >> 2u;
            blockIdx = select(select(top0, top1, tier == 1u), select(top2, top3, tier == 3u), tier >= 2u);
            subIdx = localRay & 3u;
            prioBits = 128u;
          } else {
            // Sort top-4 indices to map [0..11] cleanly into the 12 non-priority coarse blocks.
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
            let linearSlot = frame * remRays + probePhase + remIdx;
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
          // Performance 8 spp structured importance allocation:
          // On 4x4 (16 cells): top-4 cosine-weighted cells refresh every frame (1-frame period),
          // remaining 12 cells rotate across 4 rays (3-frame complete refresh, zero crawling!).
          // On 8x8 fallback: top-2 blocks get 2 diagonal rays/frame, remaining 14 rotate.
          if localRay < 4u {
            ${is4x4 ? `
            blockIdx = select(select(top0, top1, localRay == 1u), select(top2, top3, localRay == 3u), localRay >= 2u);
            subIdx = 0u;
            ` : `
            let isSecond = localRay >= 2u;
            let subRay = localRay & 1u;
            blockIdx = select(top0, top1, isSecond);
            let diagParity = (frame + probeCoord.x + probeCoord.y + select(0u, 1u, isSecond)) & 1u;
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
            let linearSlot = frame * remRays + probePhase + remIdx;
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
            let linearSlot = frame * remRays + probePhase + remIdx;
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
        let phaseHash = gi_probe_mix32(
          (probeCoord.x * 73856093u) ^ (probeCoord.y * 19349663u) ^ (blockIdx * 83492791u)
        );
        let subStride = select(0u, 2u, localRay >= 16u);
        subIdx = (frame + (phaseHash & 3u) + subStride) & 3u;
      } else {
        // Uniform full-hemisphere stratification (Brixelizer GI fill for disoccluded/uniform probes):
        // On 4x4 (16 cells), 8 spp completes a 100% hemisphere sweep every 2 frames with zero clustering.
        let probePhase = gi_probe_mix32((probeCoord.x * 73856093u) ^ (probeCoord.y * 19349663u)) & 15u;
        let linearSlot = frame * spp + probePhase + localRay;
        blockIdx = linearSlot & 15u;
        let cycle = linearSlot >> 4u;
        let bHash = gi_probe_mix32((probeCoord.x * 19349663u) ^ (probeCoord.y * 83492791u) ^ (blockIdx * 2654435761u));
        subIdx = (cycle + (bHash & 3u)) & 3u;
      }
      let bx = blockIdx & 3u;
      let by = blockIdx >> 2u;
      let ox = ${is4x4 ? "bx" : "bx * 2u + (subIdx & 1u)"};
      let oy = ${is4x4 ? "by" : "by * 2u + (subIdx >> 1u)"};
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

      // G7 Layer 2 two-stage safe ray origin:
      // 1) Screen HiZ trace uses tight depth-adaptive bias (0.02..0.045 m) so near corbels/doorframes
      //    never push ray origins out through adjacent stone blocks.
      // 2) On immediate near-field screen miss (lastClearScreenT == 0), SDF handoff uses 0.072 m
      //    normal bias + 0.015 m ray advance (strictly > 0.06 m fine SDF hit threshold to prevent
      //    t=0 self-intersection while 28% tighter than 0.10 m against thin-corner punching).
      let screenBias = clamp(0.02 + 0.005 * geom.positionDepth.w, 0.02, 0.045);
      let screenOrigin = geom.positionDepth.xyz + n * screenBias;
      let hit = gi_screen_trace(
        screenOrigin,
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
        let screenAdvanced = length(hit.safeWorldOrigin - screenOrigin) > 0.06;
        let handoffNormalDist = dot(hit.safeWorldOrigin - geom.positionDepth.xyz, n);
        let clearSafeOrigin = hit.safeWorldOrigin + n * max(0.0, 0.085 - handoffNormalDist);
        safeOrigin = select(geom.positionDepth.xyz + n * 0.095 + rayDir * 0.025, clearSafeOrigin, screenAdvanced);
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

const GI_LIT_HISTORY_WGSL = /* wgsl */ `
const GI_LIT_FOOTPRINT_ROW: u32 = ${GI_SCREEN_PROBE_LIT_MAX_FOOTPRINT}u;

fn gi_lit_footprint_start(coord: vec2u, fullDims: vec2u, historyDims: vec2u) -> vec2u {
  return coord * fullDims / historyDims;
}

fn gi_lit_footprint_bit(offset: vec2u) -> u32 {
  return 1u << (offset.y * GI_LIT_FOOTPRINT_ROW + offset.x);
}

fn gi_lit_history_matches(record: vec4u, bit: u32, offset: vec2f, clipW: f32, reverseDepth: f32) -> bool {
  if ((record.y >> 16u) & bit) == 0u || reverseDepth <= 0.0 || reverseDepth > 1.0 {
    return false;
  }
  let anchorZ = bitcast<f32>(record.z);
  let gradient = unpack2x16float(record.w);
  let historyZ = anchorZ * (1.0 + dot(gradient, offset));
  let relativeDepthError = abs(historyZ - reverseDepth) / max(historyZ, reverseDepth);
  let tolerance = clamp(clipW * 0.002, 0.015, 0.04);
  return historyZ > 0.0 && relativeDepthError * clipW <= tolerance;
}
`;

/** Pass 2B2: reproject a screen hit into the previous lit footprint. Its triangle coverage
 * and reverse-depth plane must support the hit; otherwise use the world Surface Cache. */
export function giScreenProbeScreenResolveWgsl(): string {
  return /* wgsl */ `
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${SHARED_STRUCTS_WGSL}
${GI_LIT_HISTORY_WGSL}

@group(0) @binding(0) var<storage, read> gi_probe_ray_queue: array<GiScreenProbeQueueItem>;
@group(0) @binding(1) var<storage, read> gi_probe_counters: array<u32>;
@group(0) @binding(2) var<storage, read_write> gi_probe_ray_samples: array<vec2u>;
@group(0) @binding(3) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(4) var gi_prev_lit: texture_2d<u32>;

@compute @workgroup_size(64)
fn gi_screen_probe_screen_resolve(@builtin(global_invocation_id) id: vec3u) {
  let count = gi_probe_counters[1];
  let qLen = arrayLength(&gi_probe_ray_queue);
  if id.x >= count || id.x >= qLen {
    return;
  }
  let item = gi_probe_ray_queue[qLen - 1u - id.x];
  let dist = clamp(bitcast<f32>(item.flags), 0.0, GI_OCT_DIST_MAX_HIT);

  let hasPrevLit = gi_probe_params.prevDims.z != 0u && gi_probe_params.flags.x == 0u && gi_probe_params.flags.y != 1u;
  if hasPrevLit {
    let prevClip = gi_probe_params.prevLitViewProjection * vec4f(item.point, 1.0);
    if prevClip.w > 0.05 {
      let prevNdc = prevClip.xyz / prevClip.w;
      let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
      if all(prevUv >= vec2f(0.0)) && all(prevUv < vec2f(1.0)) {
        let fullDims = gi_probe_params.dims.xy;
        let litDims = textureDimensions(gi_prev_lit, 0);
        let prevPxF = prevUv * vec2f(fullDims);
        let prevPx = min(vec2u(prevPxF), fullDims - 1u);
        let cell = ((prevPx + 1u) * litDims - 1u) / fullDims;
        let first = gi_lit_footprint_start(cell, fullDims, litDims);
        let end = gi_lit_footprint_start(cell + 1u, fullDims, litDims);
        let anchor = (first + end) / 2u;
        let record = textureLoad(gi_prev_lit, vec2i(cell), 0);
        let bit = gi_lit_footprint_bit(prevPx - first);
        let offset = prevPxF - (vec2f(anchor) + 0.5);
        if gi_lit_history_matches(record, bit, offset, prevClip.w, prevNdc.z) {
          let radiance = vec3f(unpack2x16float(record.x), unpack2x16float(record.y & 0xffffu).x);
          gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(radiance, dist);
          return;
        }
      }
    }
  }

  // 2. Fallback path: off-screen in previous frame, disoccluded, or cold-start -> Surface Cache.
  let rad = gi_world_radiance(item.point, item.vector);
  if rad.ready {
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(rad.Lo, dist);
  } else {
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_unknown_sample();
  }
}
`;
}

/** Post-NativeSurface capture: one triangle per footprint, with a coverage mask and reverse-depth plane. */
export function giScreenProbeCaptureLitWgsl(): string {
  return /* wgsl */ `
${GPU_VISIBILITY_KEY_WGSL}
${LINEAR_REC2020_TO_REC709_WGSL}
${GI_LIT_HISTORY_WGSL}

@group(0) @binding(0) var gi_cap_visibility: texture_2d<u32>;
@group(0) @binding(1) var gi_cap_hdr: texture_2d<f32>;
@group(0) @binding(2) var gi_cap_depth: texture_depth_2d;
@group(0) @binding(3) var<storage, read> gi_cap_pre_exposure: array<f32>;
@group(0) @binding(4) var gi_cap_out: texture_storage_2d<rgba32uint, write>;

@compute @workgroup_size(8, 8)
fn gi_screen_probe_capture_lit(@builtin(global_invocation_id) id: vec3u) {
  let outDims = textureDimensions(gi_cap_out);
  if any(id.xy >= outDims) {
    return;
  }
  let inDims = textureDimensions(gi_cap_hdr, 0);
  let first = gi_lit_footprint_start(id.xy, inDims, outDims);
  let end = gi_lit_footprint_start(id.xy + 1u, inDims, outDims);
  let anchor = vec2i((first + end) / 2u);
  let anchorKey = textureLoad(gi_cap_visibility, anchor, 0).xy;
  let anchorZ = textureLoad(gi_cap_depth, anchor, 0);
  if !eengine_visibility_key_is_valid(anchorKey) || !(anchorZ > 0.0 && anchorZ <= 1.0) {
    textureStore(gi_cap_out, id.xy, vec4u(0u));
    return;
  }
  let preExp = max(gi_cap_pre_exposure[0], 1e-4);
  let invPreExp = 1.0 / preExp;
  var loSum = vec3f(0.0);
  var coverage = 0u;
  var pixCount = 0u;
  var maxPixRgb = vec3f(0.0);
  var maxPixLum = 0.0;
  var gradient = vec2f(0.0);
  var firstOffset = vec2f(0.0);
  var firstRise = 0.0;
  var hasDirection = false;
  var hasPlane = false;
  for (var row = first.y; row < end.y; row++) {
    for (var column = first.x; column < end.x; column++) {
      let pixel = vec2i(i32(column), i32(row));
      let visKey = textureLoad(gi_cap_visibility, pixel, 0).xy;
      if !eengine_visibility_key_is_valid(visKey) {
        continue;
      }
      let reverseZ = textureLoad(gi_cap_depth, pixel, 0);
      if !(reverseZ > 0.0 && reverseZ <= 1.0) {
        continue;
      }
      // Accept micro-triangles on the same continuous surface plane (<= 2.5% reverse-Z delta)
      // in addition to exact anchorKey matches so high-density VG meshes maintain full 4x4 coverage
      // without mixing foreground silhouettes and background walls.
      let sameTri = all(visKey == anchorKey);
      if !sameTri && abs(reverseZ - anchorZ) > anchorZ * 0.025 {
        continue;
      }
      var rgb = max(eengine_linear_rec2020_to_rec709(textureLoad(gi_cap_hdr, pixel, 0).rgb * invPreExp), vec3f(0.0));
      let lum = dot(rgb, vec3f(0.2126, 0.7152, 0.0722));
      let peak = max(rgb.r, max(rgb.g, rgb.b));
      let energy = max(lum, peak * 0.65);
      if !(energy >= 0.0 && energy < 1e20) {
        continue;
      }
      // UE5 Lumen-style C1 soft-knee firefly compression using max(lum, peak*0.65):
      // leaves physical diffuse bounce (<= 3.0) 100% linear while compressing both white glints
      // and highly saturated blue/green/red emissive bulbs (which otherwise evade Rec.709 lum by 14x).
      let knee = 3.0;
      let cap = 6.0;
      var cEnergy = energy;
      if energy > knee {
        let excess = energy - knee;
        cEnergy = knee + (cap - knee) * (excess / (excess + (cap - knee)));
        rgb *= cEnergy / energy;
      }
      if cEnergy > maxPixLum {
        maxPixLum = cEnergy;
        maxPixRgb = rgb;
      }
      loSum += rgb;
      pixCount += 1u;
      coverage |= gi_lit_footprint_bit(vec2u(column, row) - first);
      if !hasPlane && any(pixel != anchor) {
        let offset = vec2f(pixel - anchor);
        let rise = (reverseZ - anchorZ) / anchorZ;
        if !hasDirection {
          firstOffset = offset;
          firstRise = rise;
          gradient = rise * offset / dot(offset, offset);
          hasDirection = true;
        } else {
          let determinant = firstOffset.x * offset.y - firstOffset.y * offset.x;
          if abs(determinant) >= 1.0 {
            gradient = vec2f(firstRise * offset.y - rise * firstOffset.y,
              firstOffset.x * rise - offset.x * firstRise) / determinant;
            hasPlane = true;
          }
        }
      }
    }
  }
  // Reject an isolated 1-pixel specular/emissive spike (> 4x remaining mean) inside a >= 4 px cell.
  var outCount = max(pixCount, 1u);
  if pixCount >= 4u {
    let remMean = max(loSum - maxPixRgb, vec3f(0.0)) / f32(pixCount - 1u);
    let remMeanEnergy = max(dot(remMean, vec3f(0.2126, 0.7152, 0.0722)), max(remMean.r, max(remMean.g, remMean.b)) * 0.65);
    if maxPixLum > remMeanEnergy * 4.0 + 0.5 {
      loSum = max(loSum - maxPixRgb, vec3f(0.0));
      outCount = pixCount - 1u;
    }
  }
  let radiance = loSum / f32(outCount);
  textureStore(gi_cap_out, id.xy, vec4u(
    pack2x16float(radiance.rg), pack2x16float(vec2f(radiance.b, 0.0)) | (coverage << 16u),
    bitcast<u32>(anchorZ), pack2x16float(gradient)));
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

var<workgroup> wg_new_rad: array<vec3f, ${octCells}>;
var<workgroup> wg_new_dist: array<f32, ${octCells}>;
var<workgroup> wg_new_prio: array<u32, ${octCells}>;
var<workgroup> wg_valid_rays: atomic<u32>;
var<workgroup> wg_prev_coords: array<vec2i, 4>;
var<workgroup> wg_prev_normals: array<vec3f, 4>;
var<workgroup> wg_prev_weights: array<f32, 4>;
var<workgroup> wg_prev_count: u32;
var<workgroup> wg_prev_valid: u32;
var<workgroup> wg_prev_hist: f32;
var<workgroup> wg_out_hist: f32;
var<workgroup> wg_out_stale: f32;
var<workgroup> wg_expire_all: u32;

@compute @workgroup_size(${octSize}, ${octSize})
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
    wg_prev_count = 0u;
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
            let curSubCode = u32(max(i32(round(geom.normalValid.w)) - 1, 0));
            let curSubOff = vec2f(f32(curSubCode & 15u), f32((curSubCode >> 4u) & 15u));
            let curPxF = vec2f(probeCoord) * tileF + curSubOff + vec2f(0.5);
            var pGridF = (prevPx - vec2f(anchorOff)) / tileF;
            let isStatic = gi_probe_params.prevDims.w != 0u || all(abs(prevPx - curPxF) < vec2f(0.75));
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
                if relD <= 0.08 && nd >= 0.82 && age.x > 0.0 {
                  wg_prev_coords[0] = at;
                  wg_prev_normals[0] = pn;
                  wg_prev_weights[0] = 1.0;
                  cnt = 1u;
                  wSum = 1.0;
                  histSum = age.x;
                }
              }
            }
            if cnt == 0u {
              // Full 2x2 bilinear plane/normal-weighted previous-probe reprojection with tightened
              // C1 depth taper so foreground dark columns never steal sunlit history from background pillars.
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
                  let maxRel = select(0.06, 0.10, nd >= 0.90);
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
                  let wDist = max(tDist * tDist * (3.0 - 2.0 * tDist), 0.02 * select(1.0 - frac.x, frac.x, dx == 1) * select(1.0 - frac.y, frac.y, dy == 1));
                  let wDepth = smoothstep(maxRel, 0.01, relD);
                  let tNorm = saturate((nd - 0.78) * (1.0 / 0.22));
                  let w = wDist * wDepth * (tNorm * tNorm) * pow(nd, 6.0);
                  if w > 1e-5 && cnt < 4u {
                    wg_prev_coords[cnt] = rawAt;
                    wg_prev_normals[cnt] = pn;
                    wg_prev_weights[cnt] = w;
                    wSum += w;
                    histSum += age.x * w;
                    cnt += 1u;
                  }
                }
              }
            }
            if cnt > 0u && wSum > 1e-5 {
              wg_prev_valid = 1u;
              wg_prev_count = cnt;
              wg_prev_hist = histSum / wSum;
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

  let octValid = probeValid && wg_expire_all == 0u;
  if !octValid {
    textureStore(gi_oct_cur, octPixel, vec4f(0.0, 0.0, 0.0, GI_OCT_DIST_UNKNOWN));
  }

  // 3. Per-cell 2x2 probe bilinear + 2x2 valid-masked octahedral bilinear history gather.
  var prevRad = vec3f(0.0);
  var prevDist = GI_OCT_DIST_UNKNOWN;
  if wg_prev_valid != 0u {
    let cellE = ((vec2f(localId.xy) + vec2f(0.5)) / f32(GI_OCT_SIZE)) * 2.0 - vec2f(1.0);
    let curBasis = gi_probe_basis(curN);
    let worldDir = normalize(curBasis * gi_hemi_oct_decode(cellE));
    let octMax = i32(GI_OCT_SIZE) - 1;
    var accRad = vec3f(0.0);
    var accFiniteDist = 0.0;
    var accFiniteW = 0.0;
    var accSkyW = 0.0;
    var accW = 0.0;
    for (var k = 0u; k < wg_prev_count; k++) {
      let pw = wg_prev_weights[k];
      let pCoord = wg_prev_coords[k];
      let prevN = wg_prev_normals[k];
      let baseTex = pCoord * i32(GI_OCT_SIZE);
      if dot(curN, prevN) >= 0.998 && ((curN.z >= 0.0) == (prevN.z >= 0.0)) {
        let pv = textureLoad(gi_oct_prev, baseTex + vec2i(localId.xy), 0);
        if pv.a >= 0.0 {
          accRad += max(pv.rgb, vec3f(0.0)) * pw;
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
                cRad += max(pv.rgb, vec3f(0.0)) * bw;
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
      prevRad = accRad / accW;
      prevDist = select(GI_OCT_DIST_SKY_VALUE, accFiniteDist / accFiniteW, accFiniteW >= accSkyW && accFiniteW > 1e-5);
    }
  }

  // Do NOT clamp a directional cell against other hemisphere directions (3x3 in 4x4 covers 56% of
  // the hemisphere and exponentially crushes real arch/window openings down to 0.0001 linear!).
  // Single-ray outliers are capped at 24.0 linear above and spatially trimmed across coplanar
  // same-direction neighbor probes in Pass 3B without biasing directional openings.
  let hasPrevCell = prevDist >= 0.0;
  let newRad = wg_new_rad[lid];
  let newDist = wg_new_dist[lid];
  let hasNew = newDist >= 0.0;

  var outRad = vec3f(0.0);
  var outDist = GI_OCT_DIST_UNKNOWN;
  if hasNew && hasPrevCell {
    // Match wall-clock EMA time constant (~25-80 frames) across priority (2/1-frame refresh),
    // uniform (8/2-frame refresh), and background (10/7-frame refresh) cells -> low static variance
    // with zero asymmetric EMA bias (disocclusion starts at alpha=1, lightingResponse overrides to 0.80/0.45).
    let pMode = wg_new_prio[lid];
    let prioPeriod = ${is4x4 ? "1.0" : "select(2.0, 1.0, spp >= 16u)"};
    let bgCells = ${is4x4 ? "12.0" : "select(56.0, 48.0, spp >= 16u)"};
    let bgRays = ${is4x4 ? "f32(max(spp - 4u, 1u))" : "select(f32(max(spp - 4u, 1u)), f32(max(spp - 16u, 1u)), spp >= 16u)"};
    let cellPeriod = select(
      select(max(f32(GI_OCT_CELLS) / f32(max(spp, 1u)), 1.0), prioPeriod, pMode == 128u),
      max(bgCells / bgRays, 1.0),
      pMode == 256u
    );
    let minAlpha = clamp(cellPeriod / 40.0, 0.05, 0.15);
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

  if octValid {
    textureStore(gi_oct_cur, octPixel, vec4f(clamp(outRad, vec3f(0.0), vec3f(65000.0)), outDist));
  }
}
`;
}

/** Pass 3B: Workgroup Shared-Memory 3x3 Parallax-Corrected Directional Reuse + Exact SH-L1 Integration (scope 234).
 * 1 workgroup (8x8 = 64 threads) = 1 probe. Each thread gathers its hemisphere octahedral direction
 * across 3x3 coplanar neighbors with hit-point parallax reprojection and back-face leak rejection,
 * then reduces all 64 solid-angle-weighted cells in shared memory directly into UnifSH-L1.
 * Eliminates the 64-px À-Trous scalar SH blur passes completely. */
export function giScreenProbeOctSpatialShWgsl(octSize: 4 | 8 = GI_SCREEN_PROBE_OCT_SIZE): string {
  const octCells = octSize * octSize;
  const reduceStart = octCells >> 1;
  return /* wgsl */ `
${sharedStructsWgsl(octSize)}

@group(0) @binding(0) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(1) var<storage, read> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(0) @binding(2) var gi_oct_cur: texture_2d<f32>;
@group(0) @binding(3) var gi_cur_meta: texture_2d<f32>;
@group(0) @binding(4) var gi_cur_age: texture_2d<u32>;
@group(0) @binding(5) var gi_out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(6) var gi_out_sh1: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(7) var gi_out_meta: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var gi_out_oct: texture_storage_2d<rgba16float, write>;

var<workgroup> wg_nbr_pos: array<vec3f, 9>;
var<workgroup> wg_nbr_norm: array<vec3f, 9>;
var<workgroup> wg_nbr_t: array<vec3f, 9>;
var<workgroup> wg_nbr_b: array<vec3f, 9>;
var<workgroup> wg_nbr_weight: array<f32, 9>;
var<workgroup> wg_nbr_iso_weight: array<f32, 9>;
var<workgroup> wg_nbr_coord: array<vec2i, 9>;
var<workgroup> wg_center_hist: f32;
var<workgroup> wg_center_stale: f32;
var<workgroup> wg_center_meta: vec4f;
var<workgroup> wg_coplanar_cnt: atomic<u32>;

var<workgroup> wg_sh_r: array<vec4f, ${octCells}>;
var<workgroup> wg_sh_g: array<vec4f, ${octCells}>;
var<workgroup> wg_sh_b: array<vec4f, ${octCells}>;
var<workgroup> wg_aux: array<vec2f, ${octCells}>; // x=skyWeightedOmega, y=validOmega

// 3x3 coplanar directional gather footprint (+-16 px) paired with R2 QMC SurfaceCache & G6-W WRC.
const GI_OCT_REUSE_OFFS = array<vec2i, 9>(
  vec2i(0, 0),
  vec2i(-1, 0), vec2i(1, 0), vec2i(0, -1), vec2i(0, 1),
  vec2i(-1, -1), vec2i(1, -1), vec2i(-1, 1), vec2i(1, 1)
);

@compute @workgroup_size(${octSize}, ${octSize})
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
    atomicStore(&wg_coplanar_cnt, 0u);
    wg_center_meta = textureLoad(gi_cur_meta, probeCoord, 0);
    let age = unpack2x16float(textureLoad(gi_cur_age, probeCoord, 0).x);
    wg_center_hist = age.x;
    wg_center_stale = age.y;
  }
  workgroupBarrier();
  if lid < 9u {
    let off = GI_OCT_REUSE_OFFS[lid];
    let at = probeCoord + off;
    wg_nbr_coord[lid] = at;
    wg_nbr_pos[lid] = vec3f(0.0);
    wg_nbr_norm[lid] = vec3f(0.0, 1.0, 0.0);
    wg_nbr_weight[lid] = 0.0;
    wg_nbr_iso_weight[lid] = 0.0;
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
          let d2 = f32(off.x * off.x + off.y * off.y);
          let spatial = exp(-d2 * 0.12);
          if nDot >= 0.78 && relD <= 0.22 && planeDist <= maxPlane {
            let w = spatial * exp(-planeDist / max(maxPlane * 0.5, 0.04)) * pow(nDot, 6.0);
            let nb = gi_probe_basis(nN);
            wg_nbr_pos[lid] = nPos;
            wg_nbr_norm[lid] = nN;
            wg_nbr_t[lid] = nb[0];
            wg_nbr_b[lid] = nb[1];
            wg_nbr_weight[lid] = w;
            atomicAdd(&wg_coplanar_cnt, 1u);
          } else if relD <= 0.075 && length(nPos - cPos) <= max(0.45, cDepth * 0.06) {
            // UE5 Lumen foliage / high-frequency micro-geometry fallback: share hemisphere radiance
            // across same-depth leaf/railing clusters ONLY when strict coplanar neighbors < 2.
            let isoW = spatial * exp(-relD * 28.0) * (0.20 + 0.80 * max(nDot, 0.0));
            let nb = gi_probe_basis(nN);
            wg_nbr_pos[lid] = nPos;
            wg_nbr_norm[lid] = nN;
            wg_nbr_t[lid] = nb[0];
            wg_nbr_b[lid] = nb[1];
            wg_nbr_iso_weight[lid] = isoW;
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

  let octOutCoord = probeCoord * i32(GI_OCT_SIZE) + vec2i(localId.xy);
  var octOutVal = vec4f(0.0, 0.0, 0.0, GI_OCT_DIST_UNKNOWN);
  var octCellHasVal = false;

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

    // Parallax-corrected directional gather across 3x3 coplanar neighbors (plus same-depth foliage
    // isotropic reuse when coplanarNbrs < 2 to eliminate 16x16 polka-dot boiling on hedges/leaves).
    let useIsoReuse = atomicLoad(&wg_coplanar_cnt) < 2u;
    for (var k = 1u; k < 9u; k++) {
      let strictW = wg_nbr_weight[k];
      let isIsoNbr = strictW <= 1e-4;
      let nw = select(strictW, select(0.0, wg_nbr_iso_weight[k] * 0.75, useIsoReuse), isIsoNbr);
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

      var nVal = vec4f(0.0, 0.0, 0.0, GI_OCT_DIST_UNKNOWN);
      let sameFrame = dot(nN, cN) >= 0.998 && ((nN.z >= 0.0) == (cN.z >= 0.0)) && dot(dFromNbr, dCenter) >= 0.998;
      let nBaseTex = nCoord * i32(GI_OCT_SIZE);
      if sameFrame {
        nVal = textureLoad(gi_oct_cur, nBaseTex + vec2i(localId.xy), 0);
      } else {
        // Valid-masked 2x2 bilinear octahedral lookup across parallax-reprojected neighbor probes
        // (eliminates discrete cell snapping as normal/parallax angle shifts smoothly).
        let nLocal = vec3f(dot(dFromNbr, wg_nbr_t[k]), dot(dFromNbr, wg_nbr_b[k]), dot(dFromNbr, nN));
        if nLocal.z <= 0.01 {
          continue;
        }
        let nOctUv = gi_hemi_oct_encode(nLocal) * 0.5 + vec2f(0.5);
        let fCoord = nOctUv * f32(GI_OCT_SIZE) - vec2f(0.5);
        let c0 = vec2i(floor(fCoord));
        let ff = fCoord - floor(fCoord);
        let octMax = i32(GI_OCT_SIZE) - 1;
        var bRad = vec3f(0.0);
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
        }
      }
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
        if !isIsoNbr {
          if fcLen <= 0.03 || dot(fromCenter, cN) <= 0.0 {
            continue;
          }
          let cosAng = dot(fromCenter / fcLen, dCenter);
          if cosAng < 0.80 {
            continue;
          }
          let angNorm = saturate((cosAng - 0.80) * 5.0);
          parallaxW = angNorm * angNorm;
        } else if fcLen <= 0.08 {
          continue;
        }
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

    // Single-outlier firefly trim: only reject an isolated 1-probe freak spike (> 6x of >= 4
    // coplanar same-direction peers AND > 0.002 linear) so real arch openings and shadow
    // boundaries are never eroded.
    if tapCount >= 5u && wAcc > maxTapW + 1e-4 {
      let remW = wAcc - maxTapW;
      let remMeanLum = dot(max(radAcc - maxTapRad * maxTapW, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) / remW;
      if maxTapLum > remMeanLum * 6.0 + 0.002 * GI_PROBE_INTERNAL_SCALE {
        radAcc -= maxTapRad * maxTapW;
        skyAcc -= maxTapSky * maxTapW;
        wAcc = remW;
      }
    }

    // Write solid-angle-weighted SH-L1 cell contributions to shared memory,
    // and stage spatially-filtered octahedral radiance (1024x linear Rec.709, a = skyVis)
    // for downstream hardware-filtered directional specular consumers (0 extra rays).
    if wAcc > 1e-4 {
      let cellRad = radAcc / wAcc;
      let cellSky = skyAcc / wAcc;
      octOutVal = vec4f(clamp(cellRad, vec3f(0.0), vec3f(65000.0)), clamp(cellSky, 0.0, 1.0));
      octCellHasVal = true;
      wg_sh_r[lid] = vec4f(cellRad.r, cellRad.r * dCenter) * dOmega;
      wg_sh_g[lid] = vec4f(cellRad.g, cellRad.g * dCenter) * dOmega;
      wg_sh_b[lid] = vec4f(cellRad.b, cellRad.b * dCenter) * dOmega;
      wg_aux[lid] = vec2f(cellSky * dOmega, dOmega);
    }
  }
  workgroupBarrier();

  // 6-step parallel tree reduction (64 -> 1) inside workgroup shared memory.
  for (var stride = ${reduceStart}u; stride > 0u; stride >>= 1u) {
    if lid < stride {
      wg_sh_r[lid] += wg_sh_r[lid + stride];
      wg_sh_g[lid] += wg_sh_g[lid + stride];
      wg_sh_b[lid] += wg_sh_b[lid + stride];
      wg_aux[lid] += wg_aux[lid + stride];
    }
    workgroupBarrier();
  }

  // Publish hole-free probe octahedral tile: any sparse unknown cell on a valid probe is
  // filled with the probe's reduced hemisphere mean so Pass 2B can use 1-tap hardware bilinear
  // filtering clamped within each probe tile with zero black seams or cross-probe bleeding.
  if probeValid && !octCellHasVal && wg_aux[0].y > 1e-4 && wg_center_hist > 0.0 {
    let invMean = 1.0 / wg_aux[0].y;
    let meanRad = vec3f(wg_sh_r[0].x, wg_sh_g[0].x, wg_sh_b[0].x) * invMean;
    let meanSky = clamp(wg_aux[0].x * invMean, 0.0, 1.0);
    octOutVal = vec4f(clamp(meanRad, vec3f(0.0), vec3f(65000.0)), meanSky);
  }
  textureStore(gi_out_oct, octOutCoord, octOutVal);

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
      // G7 Layer 1: isolated thin-feature probes (< 2 coplanar neighbors & low history) carry
      // reduced confidence (0.55x) so Pass 3E1 avoids polluting world bricks and Pass 5A anchors
      // them strongly to the 6-face oriented world brick cache.
      let coplanarNbrs = atomicLoad(&wg_coplanar_cnt);
      let isolatedAtten = select(1.0, 0.55, coplanarNbrs < 2u && wg_center_hist < 4.0);
      let confidence = saturate(coverage * max(saturate(wg_center_hist / 3.0), 0.50) * staleAtten * isolatedAtten);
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
  var tapCnt = 1u;
  var maxTapLum = dot(max(vec3f(sh_r.x, sh_g.x, sh_b.x), vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
  var maxTapR = sh_r;
  var maxTapG = sh_g;
  var maxTapB = sh_b;
  var maxTapSky = cSc.x;
  var maxTapConf = cSc.y;
  var maxTapW = 1.0;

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
      let nr = vec4f(unpack2x16float(r0.x), unpack2x16float(r0.y));
      let ng = vec4f(unpack2x16float(r0.z), unpack2x16float(r0.w));
      let nb = vec4f(unpack2x16float(r1.x), unpack2x16float(r1.y));
      let spatialW = select(0.55, 0.80, dx == 0 || dy == 0);
      let w = spatialW * geoW * max(sc.y, 0.05);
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

  // Scale-invariant single-outlier probe rejection across 32-48 px coplanar spans: require >= 4
  // agreeing peers and > 6x + 0.005 linear so real doorway/arch illumination gradients survive.
  if tapCnt >= 5u && totalW > maxTapW + 1e-4 {
    let remW = totalW - maxTapW;
    let remR = max(sh_r.x - maxTapR.x * maxTapW, 0.0);
    let remG = max(sh_g.x - maxTapG.x * maxTapW, 0.0);
    let remB = max(sh_b.x - maxTapB.x * maxTapW, 0.0);
    let remMeanLum = dot(vec3f(remR, remG, remB), vec3f(0.2126, 0.7152, 0.0722)) / remW;
    if maxTapLum > remMeanLum * 6.0 + 0.005 * GI_PROBE_INTERNAL_SCALE {
      sh_r -= maxTapR * maxTapW;
      sh_g -= maxTapG * maxTapW;
      sh_b -= maxTapB * maxTapW;
      skyAcc -= maxTapSky * maxTapW;
      confAcc -= maxTapConf * maxTapW;
      totalW = remW;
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
const GI_BRICK_SH_COMMON_WGSL = /* wgsl */ `
struct GiBrickShParams {
  origin: vec4i, // xyz = floor(camPos / spacing), w = validFlag
  cfg: vec4u,    // x = lightingResponse, y = resetHistory, z = probeGridW, w = probeGridH
}

const GI_BRICK_DIM_X: i32 = ${GI_BRICK_SH_DIM_X};
const GI_BRICK_DIM_Y: i32 = ${GI_BRICK_SH_DIM_Y};
const GI_BRICK_DIM_Z: i32 = ${GI_BRICK_SH_DIM_Z};
const GI_BRICK_FACES: u32 = ${GI_BRICK_SH_FACES}u;
const GI_BRICK_SLOTS: u32 = ${GI_BRICK_SH_SLOTS}u;
const GI_BRICK_SPACING: f32 = ${GI_BRICK_SH_SPACING};
const GI_BRICK_ACCUM_WORDS: u32 = ${GI_BRICK_SH_ACCUM_WORDS}u;

fn gi_brick_axis(n: vec3f) -> u32 {
  let a = abs(n);
  if a.x >= a.y && a.x >= a.z { return select(1u, 0u, n.x >= 0.0); }
  if a.y >= a.z { return select(3u, 2u, n.y >= 0.0); }
  return select(5u, 4u, n.z >= 0.0);
}

fn gi_brick_face_slot(c: vec3i, axis: u32) -> u32 {
  let rx = u32(((c.x % GI_BRICK_DIM_X) + GI_BRICK_DIM_X) % GI_BRICK_DIM_X);
  let ry = u32(((c.y % GI_BRICK_DIM_Y) + GI_BRICK_DIM_Y) % GI_BRICK_DIM_Y);
  let rz = u32(((c.z % GI_BRICK_DIM_Z) + GI_BRICK_DIM_Z) % GI_BRICK_DIM_Z);
  let cellSlot = (rz * u32(GI_BRICK_DIM_Y) + ry) * u32(GI_BRICK_DIM_X) + rx;
  return cellSlot * GI_BRICK_FACES + axis;
}

fn gi_brick_in_window(c: vec3i, origin: vec3i) -> bool {
  let d = c - origin;
  return d.x >= -(GI_BRICK_DIM_X / 2) && d.x < (GI_BRICK_DIM_X / 2) &&
         d.y >= -(GI_BRICK_DIM_Y / 2) && d.y < (GI_BRICK_DIM_Y / 2) &&
         d.z >= -(GI_BRICK_DIM_Z / 2) && d.z < (GI_BRICK_DIM_Z / 2);
}
`;

/** Pass 3E1: Inject converged screen-probe SH-L1 into near-field world-space toroidal bricks
 * (Brixelizer GI Emit Irradiance Cache). Race-free signed i32 fixed-point atomic accumulation. */
export function giBrickShInjectWgsl(): string {
  return /* wgsl */ `
${SHARED_STRUCTS_WGSL}
${GI_BRICK_SH_COMMON_WGSL}

@group(0) @binding(0) var<uniform> gi_brick_params: GiBrickShParams;
@group(0) @binding(1) var<storage, read> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(0) @binding(2) var gi_probe_sh0: texture_2d<u32>;
@group(0) @binding(3) var gi_probe_sh1: texture_2d<u32>;
@group(0) @binding(4) var gi_probe_meta: texture_2d<f32>;
@group(0) @binding(5) var<storage, read_write> gi_brick_accum: array<atomic<i32>>;

@compute @workgroup_size(8, 8)
fn gi_brick_sh_inject(@builtin(global_invocation_id) id: vec3u) {
  let grid = gi_brick_params.cfg.zw;
  if gi_brick_params.origin.w == 0 || any(id.xy >= grid) {
    return;
  }
  let pCoord = vec2i(id.xy);
  let pm = textureLoad(gi_probe_meta, pCoord, 0);
  if pm.a <= 0.0 || pm.b <= 0.0 {
    return;
  }
  let raw1 = textureLoad(gi_probe_sh1, pCoord, 0);
  let sc = unpack2x16float(raw1.z);
  let rh = unpack2x16float(raw1.w);
  if sc.y < 0.35 || rh.y < 0.01 {
    return;
  }
  let probeIdx = id.y * grid.x + id.x;
  let geom = gi_probe_geometry[probeIdx];
  if geom.normalValid.w <= 0.5 {
    return;
  }
  let gn = geom.normalValid.xyz;
  let worldPos = geom.positionDepth.xyz + gn * 0.12;
  let bCoord = vec3i(floor(worldPos / GI_BRICK_SPACING));
  if !gi_brick_in_window(bCoord, gi_brick_params.origin.xyz) {
    return;
  }
  let raw0 = textureLoad(gi_probe_sh0, pCoord, 0);
  // Clamp SH to [-4096, 4096] (= 4.0 linear indirect irradiance) with max wInt=16 and
  // scale=64*wF -> max per-probe atomic add is 4,194,304 (> 511 saturated probes/face-slot
  // without signed i32 overflow) while preserving 32x finer dark-corridor quantization (~4.8e-7).
  let sh_r = clamp(vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y)), vec4f(-4096.0), vec4f(4096.0));
  let sh_g = clamp(vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w)), vec4f(-4096.0), vec4f(4096.0));
  let sh_b = clamp(vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y)), vec4f(-4096.0), vec4f(4096.0));

  let axis = gi_brick_axis(gn);
  let slot = gi_brick_face_slot(bCoord, axis);
  let base = slot * GI_BRICK_ACCUM_WORDS;
  let isConverged = sc.y >= 0.45 && rh.y >= 0.03;
  let wInt = select(1, clamp(i32(round(sc.y * saturate(rh.y * 16.0) * 16.0)), 2, 16), isConverged);
  let wF = f32(wInt);
  let scale = 64.0 * wF;
  atomicAdd(&gi_brick_accum[base + 0u], i32(round(sh_r.x * scale)));
  atomicAdd(&gi_brick_accum[base + 1u], i32(round(sh_r.y * scale)));
  atomicAdd(&gi_brick_accum[base + 2u], i32(round(sh_r.z * scale)));
  atomicAdd(&gi_brick_accum[base + 3u], i32(round(sh_r.w * scale)));
  atomicAdd(&gi_brick_accum[base + 4u], i32(round(sh_g.x * scale)));
  atomicAdd(&gi_brick_accum[base + 5u], i32(round(sh_g.y * scale)));
  atomicAdd(&gi_brick_accum[base + 6u], i32(round(sh_g.z * scale)));
  atomicAdd(&gi_brick_accum[base + 7u], i32(round(sh_g.w * scale)));
  atomicAdd(&gi_brick_accum[base + 8u], i32(round(sh_b.x * scale)));
  atomicAdd(&gi_brick_accum[base + 9u], i32(round(sh_b.y * scale)));
  atomicAdd(&gi_brick_accum[base + 10u], i32(round(sh_b.z * scale)));
  atomicAdd(&gi_brick_accum[base + 11u], i32(round(sh_b.w * scale)));
  atomicAdd(&gi_brick_accum[base + 12u], i32(round(clamp(sc.x, 0.0, 1.0) * 1024.0 * wF)));
  atomicAdd(&gi_brick_accum[base + 13u], wInt);
}
`;
}

/** Pass 3E2: Resolve atomic brick SH-L1 sums into resident toroidal clipmap with EMA stabilization. */
export function giBrickShResolveWgsl(): string {
  return /* wgsl */ `
${SHARED_STRUCTS_WGSL}
${GI_BRICK_SH_COMMON_WGSL}

@group(0) @binding(0) var<uniform> gi_brick_params: GiBrickShParams;
@group(0) @binding(1) var<storage, read> gi_brick_accum: array<i32>;
@group(0) @binding(2) var<storage, read_write> gi_brick_meta: array<vec4i>;
@group(0) @binding(3) var<storage, read_write> gi_brick_sh0: array<vec4u>;
@group(0) @binding(4) var<storage, read_write> gi_brick_sh1: array<vec4u>;

@compute @workgroup_size(64)
fn gi_brick_sh_resolve(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  if slot >= GI_BRICK_SLOTS || gi_brick_params.origin.w == 0 {
    return;
  }
  let base = slot * GI_BRICK_ACCUM_WORDS;
  let cnt = gi_brick_accum[base + 13u];
  if cnt <= 0 {
    if gi_brick_params.cfg.y != 0u {
      gi_brick_meta[slot] = vec4i(0);
    }
    return;
  }

  let cellSlot = slot / GI_BRICK_FACES;
  let rx = i32(cellSlot % u32(GI_BRICK_DIM_X));
  let ry = i32((cellSlot / u32(GI_BRICK_DIM_X)) % u32(GI_BRICK_DIM_Y));
  let rz = i32(cellSlot / u32(GI_BRICK_DIM_X * GI_BRICK_DIM_Y));
  let minC = gi_brick_params.origin.xyz - vec3i(GI_BRICK_DIM_X / 2, GI_BRICK_DIM_Y / 2, GI_BRICK_DIM_Z / 2);
  let dx = (((rx - minC.x) % GI_BRICK_DIM_X) + GI_BRICK_DIM_X) % GI_BRICK_DIM_X;
  let dy = (((ry - minC.y) % GI_BRICK_DIM_Y) + GI_BRICK_DIM_Y) % GI_BRICK_DIM_Y;
  let dz = (((rz - minC.z) % GI_BRICK_DIM_Z) + GI_BRICK_DIM_Z) % GI_BRICK_DIM_Z;
  let bCoord = minC + vec3i(dx, dy, dz);

  let invScale = 1.0 / (f32(cnt) * 64.0);
  let new_r = vec4f(
    f32(gi_brick_accum[base + 0u]),
    f32(gi_brick_accum[base + 1u]),
    f32(gi_brick_accum[base + 2u]),
    f32(gi_brick_accum[base + 3u])
  ) * invScale;
  let new_g = vec4f(
    f32(gi_brick_accum[base + 4u]),
    f32(gi_brick_accum[base + 5u]),
    f32(gi_brick_accum[base + 6u]),
    f32(gi_brick_accum[base + 7u])
  ) * invScale;
  let new_b = vec4f(
    f32(gi_brick_accum[base + 8u]),
    f32(gi_brick_accum[base + 9u]),
    f32(gi_brick_accum[base + 10u]),
    f32(gi_brick_accum[base + 11u])
  ) * invScale;
  let newSky = clamp(f32(gi_brick_accum[base + 12u]) / (f32(cnt) * 1024.0), 0.0, 1.0);

  let prevMeta = gi_brick_meta[slot];
  let sameBrick = prevMeta.w > 0 && all(prevMeta.xyz == bCoord) && gi_brick_params.cfg.y == 0u;
  var out_r = new_r;
  var out_g = new_g;
  var out_b = new_b;
  var outSky = newSky;
  var outAge = 1;
  if sameBrick {
    let p0 = gi_brick_sh0[slot];
    let p1 = gi_brick_sh1[slot];
    let prev_r = vec4f(unpack2x16float(p0.x), unpack2x16float(p0.y));
    let prev_g = vec4f(unpack2x16float(p0.z), unpack2x16float(p0.w));
    let prev_b = vec4f(unpack2x16float(p1.x), unpack2x16float(p1.y));
    let prevSky = unpack2x16float(p1.z).x;
    let alpha = select(0.16, 0.70, gi_brick_params.cfg.x != 0u);
    out_r = mix(prev_r, new_r, alpha);
    out_g = mix(prev_g, new_g, alpha);
    out_b = mix(prev_b, new_b, alpha);
    outSky = mix(prevSky, newSky, alpha);
    outAge = min(prevMeta.w + 1, 64);
  }
  gi_brick_sh0[slot] = gi_probe_pack_sh0(out_r, out_g);
  gi_brick_sh1[slot] = vec4u(
    pack2x16float(clamp(out_b.xy, vec2f(-65000.0), vec2f(65000.0))),
    pack2x16float(clamp(out_b.zw, vec2f(-65000.0), vec2f(65000.0))),
    pack2x16float(vec2f(clamp(outSky, 0.0, 1.0), 1.0)),
    0u
  );
  gi_brick_meta[slot] = vec4i(bCoord, outAge);
}
`;
}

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
@group(2) @binding(7) var gi_prev_px_moments: texture_2d<f32>;
@group(2) @binding(8) var gi_cur_px_sh0: texture_storage_2d<rgba32uint, write>;
@group(2) @binding(9) var gi_cur_px_sh1: texture_storage_2d<rgba32uint, write>;
@group(2) @binding(10) var gi_cur_px_meta: texture_storage_2d<rgba16float, write>;
@group(2) @binding(11) var gi_cur_px_moments: texture_storage_2d<rgba16float, write>;
${GI_BRICK_SH_COMMON_WGSL}
@group(2) @binding(12) var<uniform> gi_brick_params: GiBrickShParams;
@group(2) @binding(13) var<storage, read> gi_brick_meta: array<vec4i>;
@group(2) @binding(14) var<storage, read> gi_brick_sh0: array<vec4u>;
@group(2) @binding(15) var<storage, read> gi_brick_sh1: array<vec4u>;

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

@compute @workgroup_size(8, 8)
fn gi_pixel_temporal_resolve(@builtin(global_invocation_id) id: vec3u) {
  let pxGrid = gi_px_params.pixelGrid.xy;
  if any(id.xy >= pxGrid) {
    return;
  }
  let outCoord = vec2i(id.xy);
  let ext = gi_px_params.dims.xy;
  let div = max(gi_px_params.pixelGrid.z, 1u);

  // Symmetric 2x2 interior sub-block coplanar majority representative in rasterized pixel space
  // (eliminates 4x4 single-pixel point-sampling aliasing on thin rims with zero .0 unjitter flips).
  var receiver: GiViewReceiver;
  if div >= 2u {
    let basePx = id.xy * div;
    let q0 = (div - 2u) / 2u;
    let q1 = q0 + 1u;
    let p0 = min(basePx + vec2u(q0, q0), ext - vec2u(1u));
    let p1 = min(basePx + vec2u(q1, q0), ext - vec2u(1u));
    let p2 = min(basePx + vec2u(q0, q1), ext - vec2u(1u));
    let p3 = min(basePx + vec2u(q1, q1), ext - vec2u(1u));
    let k0 = textureLoad(gi_view_keys, vec2i(p0), 0).xy;
    let k1 = textureLoad(gi_view_keys, vec2i(p1), 0).xy;
    let k2 = textureLoad(gi_view_keys, vec2i(p2), 0).xy;
    let k3 = textureLoad(gi_view_keys, vec2i(p3), 0).xy;
    if all(k0 == k1) && all(k0 == k2) && all(k0 == k3) {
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
        if !(rArr[i].positionDepth.w > 0.0) {
          continue;
        }
        let di = rArr[i].positionDepth.w;
        let pi = rArr[i].positionDepth.xyz;
        var sup = 0u;
        for (var j = 0u; j < 4u; j++) {
          if !(rArr[j].positionDepth.w > 0.0) {
            continue;
          }
          let rel = abs(rArr[j].positionDepth.w - di) / max(di, 0.1);
          let pDist = abs(dot(rArr[j].positionDepth.xyz - pi, nArr[i]));
          if rel <= 0.06 && dot(nArr[j], nArr[i]) >= 0.88 && pDist <= max(0.04, di * 0.015) {
            sup += 1u;
          }
        }
        let ax = gi_brick_axis(nArr[i]);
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
  } else {
    receiver = gi_view_read_winner(min(id.xy, ext - vec2u(1u)));
  }

  if !(receiver.positionDepth.w > 0.0) {
    textureStore(gi_cur_px_sh0, outCoord, vec4u(0u));
    textureStore(gi_cur_px_sh1, outCoord, vec4u(0u));
    textureStore(gi_cur_px_meta, outCoord, vec4f(0.0));
    textureStore(gi_cur_px_moments, outCoord, vec4f(0.0));
    return;
  }

  let fullPx = receiver.pixel;
  let fullCenter = vec2f(fullPx) + vec2f(0.5);
  let worldPos = receiver.positionDepth.xyz;
  let viewDepth = receiver.positionDepth.w;
  let geoN = normalize(receiver.normalPlane.xyz);
  let outMeta = vec4f(gi_probe_oct_encode(geoN), viewDepth, 1.0);

  // 1. Unified C1-continuous 3x3 3D tangent-plane gather (zero extra storage buffers) +
  // outlier-immune inverse-luminance isotropic relief backup (eliminates 2x2->3x3 step jumps
  // and 81.4-deg sunlit jamb leaks onto dark corridor pillars/corbels while keeping 0 magenta holes).
  let probeGrid = vec2i(gi_px_params.dims.zw);
  let tileU = max(gi_px_params.pixelGrid.w, 1u);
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
      if relD >= 0.18 {
        continue;
      }
      let pFullCenter = gi_px_probe_full_px(at, pm, tileU, ext);
      let absDeltaPx = abs(pFullCenter - fullCenter);
      let dRel = absDeltaPx * (1.0 / (tileF * 1.95));
      if any(dRel >= vec2f(1.0)) {
        continue;
      }
      let tr2 = vec2f(1.0) - dRel;
      let sr2 = tr2 * tr2 * (vec2f(3.0) - 2.0 * tr2);
      let wRelSpat = sr2.x * sr2.y;

      let raw1 = textureLoad(gi_probe_sh1, at, 0);
      let skyConf = unpack2x16float(raw1.z);
      if skyConf.y <= 1e-4 {
        continue;
      }
      let raw0 = textureLoad(gi_probe_sh0, at, 0);
      let pr = vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y));
      let pg = vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w));
      let pb = vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y));

      let pN = gi_probe_oct_decode(pm.xy);
      let nDot = dot(pN, geoN);

      // Same-depth quadratic-outlier-immune relief backup for split tiles & distant (>14 m)
      // uncached carved shields/capitals/thin moldings: reaches adjacent tile probes (<= 1.95 * tile)
      // so split edge tiles never drop to outMeta.a = 0 while rejecting isolated 250x sunlit jambs.
      if relD < 0.18 && nDot > -0.20 {
        let pDc = max(vec3f(pr.x, pg.x, pb.x), vec3f(0.0));
        let pLumLin = dot(pDc, vec3f(0.2126, 0.7152, 0.0722)) * GI_PROBE_INTERNAL_INV_SCALE;
        let lumDen = pLumLin + 0.0005;
        let invLumW = 1.0 / (lumDen * lumDen);
        let wRelD = smoothstep(0.18, 0.01, relD) * exp(-relD * 10.0);
        let wRelN = 0.15 + 0.85 * saturate((nDot + 0.20) * (1.0 / 1.20));
        let rw = wRelSpat * wRelD * wRelN * max(skyConf.y, 0.05) * invLumW;
        relDc += pDc * (0.85 * rw);
        relSky += skyConf.x * (0.5 * rw);
        relConf += skyConf.y * rw;
        relW += rw;
      }

      let dTile = absDeltaPx * (1.0 / (tileF * 1.32));
      if any(dTile >= vec2f(1.0)) || nDot <= 0.60 || relD >= 0.14 {
        continue;
      }
      let pWorldPos = gi_px_reconstruct_probe_world_pos(pFullCenter, pm.b, ext);
      let deltaP = pWorldPos - worldPos;
      let planeDist = max(abs(dot(deltaP, geoN)), abs(dot(deltaP, pN)));
      if planeDist >= maxPlane {
        continue;
      }
      let t2 = vec2f(1.0) - dTile;
      let s2 = t2 * t2 * (vec2f(3.0) - 2.0 * t2);
      let wSpat = s2.x * s2.y;
      let wPlane = smoothstep(maxPlane, maxPlane * 0.15, planeDist);
      let wDepth = smoothstep(0.14, 0.015, relD);
      let tNorm = saturate((nDot - 0.60) * 2.5);
      let wNorm = tNorm * tNorm * tNorm;
      let geoQ = wSpat * wPlane * wDepth * wNorm;
      let w = geoQ * max(skyConf.y, 0.05);
      if w <= 1e-6 {
        continue;
      }

      let probeRh = unpack2x16float(raw1.w);
      cur_r += pr * w;
      cur_g += pg * w;
      cur_b += pb * w;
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

  // 2. G7 Layer 1: 6-Face Oriented World-Space Brick SH-L1 Stabilizer (Ambient-Cube basis):
  // Queries up to 3 same-sign principal faces weighted by geoN^2 (axis-aligned walls & corbels
  // read only 1 face = 8 corners; 45-deg bevels blend smoothly across 2 faces with zero normal
  // overwrite from orthogonal corridor walls).
  var hasBrick = false;
  var brick_r = vec4f(0.0);
  var brick_g = vec4f(0.0);
  var brick_b = vec4f(0.0);
  var brickSky = 0.0;
  if gi_brick_params.origin.w != 0 {
    let bPosF = (worldPos + geoN * 0.12) / GI_BRICK_SPACING - vec3f(0.5);
    let bBase = vec3i(floor(bPosF));
    let bFrac = bPosF - vec3f(bBase);
    let axisW = geoN * geoN;
    let axes = array<u32, 3>(
      select(1u, 0u, geoN.x >= 0.0),
      select(3u, 2u, geoN.y >= 0.0),
      select(5u, 4u, geoN.z >= 0.0)
    );
    var bwSum = 0.0;
    for (var k = 0u; k < 3u; k++) {
      let aw = axisW[k];
      if aw < 0.02 {
        continue;
      }
      let faceAxis = axes[k];
      for (var c = 0u; c < 8u; c++) {
        let dx = i32(c & 1u);
        let dy = i32((c >> 1u) & 1u);
        let dz = i32((c >> 2u) & 1u);
        let coord = bBase + vec3i(dx, dy, dz);
        if !gi_brick_in_window(coord, gi_brick_params.origin.xyz) {
          continue;
        }
        let slot = gi_brick_face_slot(coord, faceAxis);
        let bm = gi_brick_meta[slot];
        if bm.w <= 0 || !all(bm.xyz == coord) {
          continue;
        }
        let triW =
          select(1.0 - bFrac.x, bFrac.x, dx == 1) *
          select(1.0 - bFrac.y, bFrac.y, dy == 1) *
          select(1.0 - bFrac.z, bFrac.z, dz == 1);
        if triW <= 1e-5 {
          continue;
        }
        let wBrick = triW * aw * min(f32(bm.w) * 0.25, 1.0);
        if wBrick <= 1e-5 {
          continue;
        }
        let b0 = gi_brick_sh0[slot];
        let b1 = gi_brick_sh1[slot];
        brick_r += vec4f(unpack2x16float(b0.x), unpack2x16float(b0.y)) * wBrick;
        brick_g += vec4f(unpack2x16float(b0.z), unpack2x16float(b0.w)) * wBrick;
        brick_b += vec4f(unpack2x16float(b1.x), unpack2x16float(b1.y)) * wBrick;
        brickSky += unpack2x16float(b1.z).x * wBrick;
        bwSum += wBrick;
      }
    }
    if bwSum > 1e-4 {
      let invB = 1.0 / bwSum;
      brick_r *= invB;
      brick_g *= invB;
      brick_b *= invB;
      brickSky *= invB;
      hasBrick = true;
    }
  }

  var usedWorldFallback = false;
  if hasBrick {
    if !hasCur {
      cur_r = brick_r;
      cur_g = brick_g;
      cur_b = brick_b;
      curSky = brickSky;
      curConf = 0.60;
      hasCur = true;
    } else {
      if gi_px_params.flags.y == 0u && (curHistNorm < 0.15 || curConf < 0.55) {
        let brickLum = dot(max(vec3f(brick_r.x, brick_g.x, brick_b.x), vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
        let curLum = dot(max(vec3f(cur_r.x, cur_g.x, cur_b.x), vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
        let spikeCap = max(brickLum * 4.0, 0.002 * GI_PROBE_INTERNAL_SCALE);
        if curLum > spikeCap {
          let s = spikeCap / curLum;
          cur_r *= s;
          cur_g *= s;
          cur_b *= s;
        }
        curSky = min(curSky, brickSky + 0.08);
      }
      // C1-continuous Brixelizer handoff: brickW -> 1.0 smoothly as probeCover -> 0 so crossing
      // a 16x16 probe boundary never produces a step jump between screen probes and world bricks.
      let probeConv = probeCover * saturate(curHistNorm * 10.0) * saturate((curConf - 0.20) / 0.65);
      let brickW = select(mix(1.0, 0.12, probeConv), 0.15, gi_px_params.flags.y != 0u);
      cur_r = mix(cur_r, brick_r, brickW);
      cur_g = mix(cur_g, brick_g, brickW);
      cur_b = mix(cur_b, brick_b, brickW);
      curSky = mix(curSky, brickSky, brickW);
      curConf = max(curConf, 0.55);
    }
  }

  // 2b. Read-only bilinear world-space irradiance anchor for uncached / beyond-brick surfaces.
  if !hasBrick && (!hasCur || probeCover < 0.85 || curConf < 0.25) {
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
        curConf = 0.45;
        hasCur = true;
        usedWorldFallback = true;
      } else {
        let wCover = 1.0 - probeCover * saturate(curConf / 0.25);
        cur_r = mix(cur_r, wr, wCover);
        cur_g = mix(cur_g, wg, wCover);
        cur_b = mix(cur_b, wb, wCover);
        curSky = mix(curSky, 0.0, wCover * 0.5);
        curConf = max(curConf, 0.40 * wCover);
      }
    }
  }

  // 2c. Last-resort quadratic-outlier-immune relief healer for distant (>14 m) uncached carved reliefs.
  if (!hasCur || probeCover < 0.65) && !hasBrick && !usedWorldFallback && relW > 1e-9 {
    let invR = 1.0 / relW;
    let dc = relDc * invR;
    let rr = vec4f(dc.r, 0.0, 0.0, 0.0);
    let rg = vec4f(dc.g, 0.0, 0.0, 0.0);
    let rb = vec4f(dc.b, 0.0, 0.0, 0.0);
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
  var prevMoments = vec2f(0.0);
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
            let maxRel = select(0.06, 0.10, nDot >= 0.90);
            let relD = abs(pm.b - prevExpectedDepth) / max(prevExpectedDepth, 0.1);
            if relD > maxRel || nDot < 0.78 {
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
            let pmom = textureLoad(gi_prev_px_moments, at, 0);
            prevSky += sc.x * w;
            prevHist += (rh.y * maxHist) * w;
            prevMoments += max(pmom.xy, vec2f(0.0)) * w;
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
          prevMoments *= inv;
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
    // Preserve converged pixel temporal history across 16x16 probe-grid edge crossings when scene
    // lighting is static: only apply wide anti-ghost bounds when full coplanar probe support settled.
    if !lightingResponse && statCnt >= 4u && probeCover >= 0.80 && curHistNorm >= 0.25 {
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
    let responseCap = select(1.5, 4.0, lightingResponseStage >= 2u);
    let effPrevHist = select(prevHist, min(prevHist, responseCap), lightingResponse);
    let histCap = select(maxHist, 2.0, usedWorldFallback && lightingResponse);
    outHist = min(effPrevHist + 1.0, histCap);
    let alpha = 1.0 / max(outHist, 1.0);
    out_r = mix(prev_r, cur_r, alpha);
    out_g = mix(prev_g, cur_g, alpha);
    out_b = mix(prev_b, cur_b, alpha);
    outSky = mix(prevSky, curSky, alpha);
    outConf = select(max(curConf, saturate(outHist / 3.0)), max(curConf, saturate(outHist / 5.0) * 0.85), usedWorldFallback);
    // Only inject FSR3/TAA reactivity during actual dynamic lighting transitions so steady-state
    // probe discontinuities on thin geometry (trusses, racks) never break temporal AA locks.
    reactivity = select(0.0, 0.45, lightingResponse);
  } else if hasCur {
    outHist = 1.0;
    reactivity = select(0.0, 0.35, lightingResponse);
  } else if hasPrev && lightingResponseStage != 1u {
    let rem = prevHist * 0.75 - 1.0;
    if rem >= 1.0 {
      out_r = prev_r;
      out_g = prev_g;
      out_b = prev_b;
      outSky = prevSky;
      outHist = rem;
      outConf = saturate(rem / 3.0) * 0.75;
      reactivity = 0.0;
    } else {
      outConf = 0.0;
    }
  } else {
    outConf = 0.0;
  }

  // SVGF temporal luminance moments (M1, M2) in linear radiance units (safe in rgba16float)
  // plus disocclusion spatial variance boost when history < 4 frames.
  let curLinearL = dot(max(vec3f(cur_r.x, cur_g.x, cur_b.x), vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) * GI_PROBE_INTERNAL_INV_SCALE;
  let outLinearL = dot(max(vec3f(out_r.x, out_g.x, out_b.x), vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) * GI_PROBE_INTERNAL_INV_SCALE;
  var outM1 = outLinearL;
  var outM2 = outLinearL * outLinearL;
  if hasCur && hasPrev {
    let momAlpha = max(1.0 / max(outHist, 1.0), 0.20);
    outM1 = mix(prevMoments.x, curLinearL, momAlpha);
    outM2 = mix(prevMoments.y, curLinearL * curLinearL, momAlpha);
  }
  var outVar = max(outM2 - outM1 * outM1, 0.0);
  if outHist < 4.0 {
    var spatialVar = outLinearL * outLinearL * 0.25;
    if statCnt >= 2u {
      let m1s = (lumSum / f32(statCnt)) * GI_PROBE_INTERNAL_INV_SCALE;
      let m2s = (lumSqSum / f32(statCnt)) * (GI_PROBE_INTERNAL_INV_SCALE * GI_PROBE_INTERNAL_INV_SCALE);
      spatialVar = max(m2s - m1s * m1s, 0.0);
    }
    let disoccBoost = saturate((4.0 - outHist) / 4.0);
    outVar = max(outVar, spatialVar * (1.0 + disoccBoost * 2.0));
  }

  let histNorm = saturate(outHist / maxHist);
  textureStore(gi_cur_px_sh0, outCoord, gi_probe_pack_sh0(out_r, out_g));
  textureStore(gi_cur_px_sh1, outCoord, gi_probe_pack_sh1(out_b, outSky, outConf, reactivity, histNorm));
  textureStore(gi_cur_px_meta, outCoord, select(vec4f(outMeta.xyz, 0.0), outMeta, outConf > 1e-4));
  textureStore(gi_cur_px_moments, outCoord, vec4f(min(outM1, 250.0), min(outM2, 60000.0), min(outVar, 60000.0), outHist));
}
`;
}

/** Pass 5B (step=1 intermediate, step=2 final): SVGF Variance-Guided 3x3 À-Trous Edge-Preserving
 * Spatial Filter. Uses 3x3 Gaussian-prefiltered temporal moments variance to adapt luminance
 * edge-stopping (`phi_l = 4*sigma + 0.02`) alongside strict depth/normal gates. On `finalPass=true`,
 * unscales internal 1024x SH-L1 and writes directly into Anchor A6 output bindings 17/18/19. */
export function giPixelSpatialFilterWgsl(step: 1 | 2 = 2, finalPass: boolean = true): string {
  const stepI = Math.max(1, Math.trunc(step));
  const outAuxName = finalPass ? "gi_out_meta" : "gi_out_moments";
  const scaleExpr = finalPass ? "inv * GI_PROBE_INTERNAL_INV_SCALE" : "inv";
  const auxWriteValid = finalPass
    ? "textureStore(gi_out_meta, center, cMeta);"
    : "textureStore(gi_out_moments, center, vec4f(cMom.xy, min(varAcc * inv * inv, 60000.0), cMom.w));";
  const auxWriteInvalid = finalPass
    ? "textureStore(gi_out_meta, center, vec4f(cMeta.xyz, 0.0));"
    : "textureStore(gi_out_moments, center, vec4f(0.0));";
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
@group(0) @binding(4) var gi_in_moments: texture_2d<f32>;
@group(0) @binding(5) var gi_out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(6) var gi_out_sh1: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(7) var ${outAuxName}: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn gi_pixel_spatial_filter(@builtin(global_invocation_id) id: vec3u) {
  let grid = gi_px_params.pixelGrid.xy;
  if any(id.xy >= grid) {
    return;
  }
  let gridI = vec2i(grid);
  let center = vec2i(id.xy);
  let cMeta = textureLoad(gi_in_meta, center, 0);
  if !(cMeta.a > 0.0 && cMeta.b > 0.0) {
    textureStore(gi_out_sh0, center, vec4u(0u));
    textureStore(gi_out_sh1, center, vec4u(0u));
    ${auxWriteInvalid}
    return;
  }

  let cN = gi_probe_oct_decode(cMeta.xy);
  let cDepth = cMeta.b;
  let invDepth = 1.0 / max(cDepth, 0.1);
  let cMom = textureLoad(gi_in_moments, center, 0);

  // 1. SVGF 3x3 Gaussian variance prefilter around center for stable luminance edge-stopping.
  var filtVarSum = max(cMom.z, 0.0) * 0.25;
  var filtVarW = 0.25;
  for (var vy = -1; vy <= 1; vy++) {
    for (var vx = -1; vx <= 1; vx++) {
      if vx == 0 && vy == 0 { continue; }
      let vp = center + vec2i(vx, vy);
      if any(vp < vec2i(0)) || any(vp >= gridI) { continue; }
      let vm = textureLoad(gi_in_meta, vp, 0);
      if vm.a <= 0.0 || vm.b <= 0.0 { continue; }
      let vRelD = abs(vm.b - cDepth) * invDepth;
      if vRelD > 0.12 { continue; }
      let gk = select(0.0625, 0.125, vx == 0 || vy == 0);
      filtVarSum += max(textureLoad(gi_in_moments, vp, 0).z, 0.0) * gk;
      filtVarW += gk;
    }
  }
  let centerVar = filtVarSum / max(filtVarW, 1e-5);
  let sigmaLum = sqrt(max(centerVar, 0.0));

  var sh_r = vec4f(0.0);
  var sh_g = vec4f(0.0);
  var sh_b = vec4f(0.0);
  var skyAcc = 0.0;
  var confAcc = 0.0;
  var reactAcc = 0.0;
  var histAcc = 0.0;
  var varAcc = 0.0;
  var totalW = 0.0;
  var cLum = 0.0;

  let cr1 = textureLoad(gi_in_sh1, center, 0);
  let csc = unpack2x16float(cr1.z);
  if csc.y > 1e-4 {
    let crh = unpack2x16float(cr1.w);
    let cr0 = textureLoad(gi_in_sh0, center, 0);
    sh_r = vec4f(unpack2x16float(cr0.x), unpack2x16float(cr0.y));
    sh_g = vec4f(unpack2x16float(cr0.z), unpack2x16float(cr0.w));
    sh_b = vec4f(unpack2x16float(cr1.x), unpack2x16float(cr1.y));
    cLum = dot(max(vec3f(sh_r.x, sh_g.x, sh_b.x), vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) * GI_PROBE_INTERNAL_INV_SCALE;
    skyAcc = csc.x;
    confAcc = csc.y;
    reactAcc = crh.x;
    histAcc = crh.y;
    varAcc = max(cMom.z, 0.0);
    totalW = 1.0;
  }

  let phiLum = max(4.0 * sigmaLum, cLum * 0.35) + 1e-4;

  var soft_r = vec4f(0.0);
  var soft_g = vec4f(0.0);
  var soft_b = vec4f(0.0);
  var softSky = 0.0;
  var softConf = 0.0;
  var softReact = 0.0;
  var softHist = 0.0;
  var softW = 0.0;

  // 2. 3x3 B3-spline À-Trous edge-preserving filter (step = ${stepI}).
  let stepI = ${stepI};
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      if dx == 0 && dy == 0 { continue; }
      let p = center + vec2i(dx * stepI, dy * stepI);
      if any(p < vec2i(0)) || any(p >= gridI) { continue; }
      let m = textureLoad(gi_in_meta, p, 0);
      if m.a <= 0.0 || m.b <= 0.0 { continue; }
      let relD = abs(m.b - cDepth) * invDepth;
      if relD >= 0.045 { continue; }
      let nDot = max(dot(gi_probe_oct_decode(m.xy), cN), 0.0);
      let isStrict = nDot > 0.82;
      if !isStrict && (relD >= 0.032 || nDot <= 0.25) { continue; }
      let r1 = textureLoad(gi_in_sh1, p, 0);
      let sc = unpack2x16float(r1.z);
      if sc.y <= 1e-4 { continue; }
      let r0 = textureLoad(gi_in_sh0, p, 0);
      let nr = vec4f(unpack2x16float(r0.x), unpack2x16float(r0.y));
      let ng = vec4f(unpack2x16float(r0.z), unpack2x16float(r0.w));
      let nb = vec4f(unpack2x16float(r1.x), unpack2x16float(r1.y));
      let nLum = dot(max(vec3f(nr.x, ng.x, nb.x), vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) * GI_PROBE_INTERNAL_INV_SCALE;
      let kSpatial = select(0.25, 0.50, dx == 0 || dy == 0);
      let lumW = select(1.0, exp(-abs(cLum - nLum) / phiLum), totalW > 0.5);
      let rh = unpack2x16float(r1.w);
      if isStrict {
        let geoW = smoothstep(0.045, 0.008, relD) * exp(-relD * 32.0) * pow(nDot, 8.0);
        let w = kSpatial * geoW * lumW;
        if w <= 1e-5 { continue; }
        let nVar = max(textureLoad(gi_in_moments, p, 0).z, 0.0);
        sh_r += nr * w;
        sh_g += ng * w;
        sh_b += nb * w;
        skyAcc += sc.x * w;
        confAcc += sc.y * w;
        reactAcc += rh.x * w;
        histAcc += rh.y * w;
        varAcc += nVar * w * w;
        totalW += w;
      } else {
        // Isolated foliage / curved micro-feature same-depth backup (only blended when strict support < 1.35).
        let sw = kSpatial * smoothstep(0.032, 0.004, relD) * exp(-relD * 36.0) * (0.25 + 0.75 * nDot) * lumW;
        if sw <= 1e-5 { continue; }
        soft_r += nr * sw;
        soft_g += ng * sw;
        soft_b += nb * sw;
        softSky += sc.x * sw;
        softConf += sc.y * sw;
        softReact += rh.x * sw;
        softHist += rh.y * sw;
        softW += sw;
      }
    }
  }
  if totalW < 1.35 && softW > 1e-4 {
    let blendW = saturate((1.35 - totalW) * (1.0 / 0.35)) * 0.65;
    let invSoft = blendW / softW;
    sh_r += soft_r * invSoft;
    sh_g += soft_g * invSoft;
    sh_b += soft_b * invSoft;
    skyAcc += softSky * invSoft;
    confAcc += softConf * invSoft;
    reactAcc += softReact * invSoft;
    histAcc += softHist * invSoft;
    totalW += blendW;
  }

  if totalW > 1e-5 {
    let inv = 1.0 / totalW;
    let invOut = ${scaleExpr};
    textureStore(gi_out_sh0, center, gi_probe_pack_sh0(sh_r * invOut, sh_g * invOut));
    textureStore(gi_out_sh1, center, gi_probe_pack_sh1(sh_b * invOut, skyAcc * inv, confAcc * inv, reactAcc * inv, histAcc * inv));
    ${auxWriteValid}
    return;
  }
  textureStore(gi_out_sh0, center, vec4u(0u));
  textureStore(gi_out_sh1, center, vec4u(0u));
  ${auxWriteInvalid}
}
`;
}

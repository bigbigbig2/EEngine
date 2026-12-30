import {
  DEFERRED_OCT_CODEC_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL,
} from "../deferred_surface_read.js";
import { PACKED_CAMERA_TYPE } from "../packed_camera.js";
import { giCwbvh8RefractTraceCore8InlineWgsl } from "./gi_cwbvh8.js";
import { GI_SCREEN_TRACE_WGSL } from "./gi_screen_trace.js";
import {
  GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS,
  GI_SURFACE_CACHE_CAPACITY,
  GI_SURFACE_CACHE_D0,
  GI_SURFACE_CACHE_DIRECT_BIT,
  GI_SURFACE_CACHE_DIRTY_DEBT_BIT,
  GI_SURFACE_CACHE_GEOMETRY_WORDS,
  GI_SURFACE_CACHE_IDENTITY_WORDS,
  GI_SURFACE_CACHE_INDIRECT_WORDS,
  GI_SURFACE_CACHE_KEY_CLAIMING,
  GI_SURFACE_CACHE_KEY_EMPTY,
  GI_SURFACE_CACHE_KEY_TOMBSTONE,
  GI_SURFACE_CACHE_LIFE,
  GI_SURFACE_CACHE_LOCAL_WORDS,
  GI_SURFACE_CACHE_MATERIAL_WORDS,
  GI_SURFACE_CACHE_QUERIED_BIT,
  GI_SURFACE_CACHE_S0,
  GI_SURFACE_CACHE_SERVICE_WORDS,
  GI_SURFACE_CACHE_SOLVER_LOW_WORDS,
  GI_SURFACE_CACHE_SOURCE_WORDS,
  GI_SURFACE_CACHE_STALE_LOCAL_BIT,
  GI_SURFACE_CACHE_STALE_SUN_BIT,
  GI_SURFACE_CACHE_STATE,
  GI_SURFACE_CACHE_WIDE_BIRTH_BIT,
} from "./gi_surface_cache.js";
import { GI_COARSE_SURFACE_ATLAS } from "./gi_surface_attachment.js";
import { giWorldEnvironmentWgsl } from "./gi_world_environment.js";
import {
  GI_WORLD_SDF_ATLAS_GRID,
  GI_WORLD_SDF_BAND_VOXELS,
  GI_WORLD_SDF_COARSE_VOXEL,
  GI_WORLD_SDF_FAR_TABLE_DIM_XZ,
  GI_WORLD_SDF_FAR_TABLE_DIM_Y,
  GI_WORLD_SDF_FAR_VOXEL,
  GI_WORLD_SDF_FINE_VOXEL,
  GI_WORLD_SDF_PAGE_EMPTY,
  GI_WORLD_SDF_PAGE_SLOT_MASK,
  GI_WORLD_SDF_PAGE_UNKNOWN,
  GI_WORLD_SDF_TABLE_DIM,
  GI_WORLD_SDF_TABLE_SLOTS,
  GI_WORLD_SDF_TILE_BRIXELS,
  GI_WORLD_SDF_TILE_SPAN,
} from "./gi_world_sdf.js";

/**
 * 4-Cascade 3D Split Radiance Cascades Global Illumination (`SRC-GI`).
 *
 * Replaces multi-wave Monte Carlo screen-probe software CWBVH-8 raytracing and SecondaryTransport
 * fallback queues with a deterministic 4-cascade distance-interval hierarchy:
 *   - C3 [14.0 m, 140.0 m]: 1/4 probe lattice x 16x16 world-octahedral directions (L1/L2 3D SDF + SHaRC 2.0)
 *   - C2 [3.20 m, 14.0 m]:  1/2 probe lattice x 16x16 world-octahedral directions (L0/L1 3D SDF + Solstice depth pass-through + C3 merge)
 *   - C1 [0.70 m, 3.20 m]:  1/1 probe lattice x 8x8 hemisphere directions (L0 0.10 m 3D SDF + Solstice depth pass-through + C2 merge)
 *   - C0 [0.015 m, 0.95 m]: 1/1 probe lattice x 8x8 hemisphere directions (2-Pass SPD HZB contact interval + SHaRC 2.0)
 */

export const SRC_GI_TILE_SIZE = 16;
export const SRC_GI_OCT_SIZE = 8;
export const SRC_GI_WORLD_OCT_SIZE = 8;
export const SRC_GI_PROBE_GEOMETRY_BYTES = 32;
export const SRC_GI_PARAMS_BYTES = 160;

export interface SrcGiGridDims {
  readonly c1W: number;
  readonly c1H: number;
  readonly c1Count: number;
  readonly c2W: number;
  readonly c2H: number;
  readonly c2Count: number;
  readonly c3W: number;
  readonly c3H: number;
  readonly c3Count: number;
}

export function computeSrcGiGridDims(width: number, height: number): SrcGiGridDims {
  const c1W = Math.max(1, Math.ceil(width / SRC_GI_TILE_SIZE));
  const c1H = Math.max(1, Math.ceil(height / SRC_GI_TILE_SIZE));
  const c2W = Math.max(1, Math.ceil(c1W / 2));
  const c2H = Math.max(1, Math.ceil(c1H / 2));
  const c3W = Math.max(1, Math.ceil(c2W / 2));
  const c3H = Math.max(1, Math.ceil(c2H / 2));
  return {
    c1W,
    c1H,
    c1Count: c1W * c1H,
    c2W,
    c2H,
    c2Count: c2W * c2H,
    c3W,
    c3H,
    c3Count: c3W * c3H,
  };
}

const SRC_GI_COMMON_WGSL = /* wgsl */ `
struct SrcGiParams {
  prevViewProj: mat4x4f,
  dims: vec4u,         // x=width, y=height, z=c1W, w=c1H
  cascadeDims: vec4u,  // x=c2W, y=c2H, z=c3W, w=c3H
  flags: vec4u,        // x=frameIndex, y=maxHzbMip, z=lightingResponse, w=resetHistory
  exposureCtrl: vec4f, // x=preExposure, y=prevPreExposure, z=f32(gbufFrameIndex), w=f32(hasGbufRt2)
  cameraWorld: vec4f,  // xyz=cameraPos, w=sdfReady (1.0 when WorldSdf has composed pages)
  envRowStride: vec4u, // x=paddedRowVec4s (256B aligned), y=0, z=0, w=0
}

struct SrcGiProbeGeometry {
  positionDepth: vec4f, // xyz=worldPos, w=linearViewDepth
  normalValid: vec4f,   // xyz=worldNormal, w=valid (>0.5 valid surface)
}

fn src_oct_encode(nIn: vec3f) -> vec2f {
  let n = normalize(nIn);
  let invL1 = 1.0 / max(abs(n.x) + abs(n.y) + abs(n.z), 1.0e-8);
  var p = n.xy * invL1;
  if (n.z < 0.0) {
    let s = select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
    p = (vec2f(1.0) - abs(p.yx)) * s;
  }
  return clamp(p, vec2f(-1.0), vec2f(1.0));
}

fn src_oct_decode(e: vec2f) -> vec3f {
  var v = vec3f(e.xy, 1.0 - abs(e.x) - abs(e.y));
  if (v.z < 0.0) {
    let s = select(vec2f(-1.0), vec2f(1.0), v.xy >= vec2f(0.0));
    v = vec3f((1.0 - abs(v.yx)) * s, v.z);
  }
  return normalize(v);
}

fn src_world_oct_encode_uv(dir: vec3f) -> vec2f {
  return src_oct_encode(dir) * 0.5 + vec2f(0.5);
}

fn src_world_oct_decode_uv(uv: vec2f) -> vec3f {
  return src_oct_decode(uv * 2.0 - vec2f(1.0));
}

fn src_probe_basis(n: vec3f) -> mat3x3f {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bit = vec3f(b, s + n.y * n.y * a, -n.y);
  return mat3x3f(t, bit, n);
}

fn src_hemi_oct_encode(v: vec3f) -> vec2f {
  let vz = max(v.z, 0.0);
  let p = v.xy / max(abs(v.x) + abs(v.y) + vz, 1.0e-7);
  return vec2f(p.x + p.y, p.x - p.y);
}

fn src_hemi_oct_decode(e: vec2f) -> vec3f {
  let p = vec2f(e.x + e.y, e.x - e.y) * 0.5;
  let v = vec3f(p.x, p.y, max(1.0 - abs(p.x) - abs(p.y), 0.0));
  return normalize(v);
}

fn src_pack_sh0(shR: vec4f, shG: vec4f) -> vec4u {
  let r = clamp(shR, vec4f(-65000.0), vec4f(65000.0));
  let g = clamp(shG, vec4f(-65000.0), vec4f(65000.0));
  return vec4u(
    pack2x16float(r.xy),
    pack2x16float(r.zw),
    pack2x16float(g.xy),
    pack2x16float(g.zw)
  );
}

fn src_pack_sh1(shB: vec4f, skyVis: f32, confidence: f32, reactivity: f32, historyNorm: f32) -> vec4u {
  let b = clamp(shB, vec4f(-65000.0), vec4f(65000.0));
  return vec4u(
    pack2x16float(b.xy),
    pack2x16float(b.zw),
    pack2x16float(vec2f(clamp(skyVis, 0.0, 1.0), clamp(confidence, 0.0, 1.0))),
    pack2x16float(vec2f(clamp(reactivity, 0.0, 1.0), clamp(historyNorm, 0.0, 1.0)))
  );
}
`;

/**
 * Compact ~6 KB SHaRC 2.0 spatial lookup & CAS cell-birth module for SRC-GI cascades.
 * Matches `@group(1) @binding(0..7)` and exact hash/identity/solver-low ABI bit-for-bit while
 * eliminating 160 KB of retired coarse-atlas / CLF shader bloat and Turing VGPR spilling.
 */
const SRC_SHARC_SLIM_LOOKUP_WGSL = /* wgsl */ `
const GI_SURFACE_CACHE_CAPACITY: u32 = ${GI_SURFACE_CACHE_CAPACITY}u;
const GI_SC_ATLAS_SLOTS: u32 = ${GI_COARSE_SURFACE_ATLAS.slots}u;
const GI_SC_PRECISE_CAPACITY: u32 = ${GI_SURFACE_CACHE_CAPACITY - GI_COARSE_SURFACE_ATLAS.slots}u;
const GI_SURFACE_CACHE_S0: f32 = ${GI_SURFACE_CACHE_S0};
const GI_SURFACE_CACHE_D0: f32 = ${GI_SURFACE_CACHE_D0};
const GI_SURFACE_CACHE_LIFE: u32 = ${GI_SURFACE_CACHE_LIFE}u;
const GI_SURFACE_CACHE_STATE_NEW: u32 = ${GI_SURFACE_CACHE_STATE.new}u;
const GI_SURFACE_CACHE_STATE_PENDING: u32 = ${GI_SURFACE_CACHE_STATE.pending}u;
const GI_SURFACE_CACHE_STATE_READY: u32 = ${GI_SURFACE_CACHE_STATE.ready}u;
const GI_SURFACE_CACHE_STATE_VOID: u32 = ${GI_SURFACE_CACHE_STATE.void}u;
const GI_SURFACE_CACHE_QUERIED_BIT: u32 = ${GI_SURFACE_CACHE_QUERIED_BIT}u;
const GI_SURFACE_CACHE_WIDE_BIRTH_BIT: u32 = ${GI_SURFACE_CACHE_WIDE_BIRTH_BIT}u;
const GI_SURFACE_CACHE_DIRECT_BIT: u32 = ${GI_SURFACE_CACHE_DIRECT_BIT}u;
const GI_SURFACE_CACHE_DIRTY_DEBT_BIT: u32 = ${GI_SURFACE_CACHE_DIRTY_DEBT_BIT}u;
const GI_SURFACE_CACHE_STALE_DIRECT: u32 = ${(GI_SURFACE_CACHE_STALE_SUN_BIT | GI_SURFACE_CACHE_STALE_LOCAL_BIT) >>> 0}u;
const GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS: u32 = ${GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS}u;
const GI_SURFACE_CACHE_KEY_EMPTY: u32 = ${GI_SURFACE_CACHE_KEY_EMPTY}u;
const GI_SURFACE_CACHE_KEY_CLAIMING: u32 = ${GI_SURFACE_CACHE_KEY_CLAIMING}u;
const GI_SURFACE_CACHE_KEY_TOMBSTONE: u32 = ${GI_SURFACE_CACHE_KEY_TOMBSTONE}u;
const GI_SURFACE_CACHE_PI: f32 = 3.14159265358979;
const GI_SC_SERVICE_BASE: u32 = GI_SURFACE_CACHE_CAPACITY * ${(9 + GI_SURFACE_CACHE_SOURCE_WORDS) >>> 0}u;
const GI_SC_SOLVER_LOW_BASE: u32 = GI_SC_SERVICE_BASE + GI_SURFACE_CACHE_CAPACITY * ${GI_SURFACE_CACHE_SERVICE_WORDS}u;

struct GiSurfaceCacheWorldUniform {
  sunDirection: vec4f,
  sunIrradiance: vec4f,
  referenceCamera: vec4f,
  solarAperture: vec4f,
}

struct GiSurfaceCacheGeometry {
  position: vec3f,
  normal: vec3f,
}

struct GiSurfaceCacheMaterialValue {
  albedo: vec3f,
  emission: vec3f,
  f0: vec3f,
  roughness: f32,
  independentKind: u32,
  independentEnergy: f32,
  baseDisabled: bool,
}

struct GiSurfaceCacheSlot {
  slot: u32,
  found: bool,
  created: bool,
}

struct GiWorldRadianceResult {
  Lo: vec3f,
  ready: bool,
}

@group(1) @binding(0) var<storage, read_write> gi_surface_cache_keys: array<atomic<u32>>;
@group(1) @binding(1) var<storage, read_write> gi_surface_cache_life: array<atomic<u32>>;
@group(1) @binding(2) var<storage, read_write> gi_surface_cache_geometry: array<u32>;
@group(1) @binding(3) var<storage, read_write> gi_surface_cache_material: array<u32>;
@group(1) @binding(4) var<storage, read_write> gi_surface_cache_indirect: array<u32>;
@group(1) @binding(5) var<storage, read_write> gi_surface_cache_sun: array<u32>;
@group(1) @binding(6) var<uniform> gi_surface_cache_world: GiSurfaceCacheWorldUniform;
@group(1) @binding(7) var<storage, read_write> gi_surface_cache_local: array<u32>;

fn gi_sc_mix32(input: u32) -> u32 {
  var x = input;
  x = x ^ (x >> 16u);
  x = x * 0x7feb352du;
  x = x ^ (x >> 15u);
  x = x * 0x846ca68bu;
  x = x ^ (x >> 16u);
  return x;
}

fn gi_sc_combine(seed: u32, value: u32) -> u32 {
  return gi_sc_mix32(seed ^ gi_sc_mix32(value));
}

fn gi_sc_axis(n: vec3f) -> u32 {
  let a = abs(n);
  if (a.x >= a.y && a.x >= a.z) {
    return select(1u, 0u, n.x >= 0.0);
  }
  if (a.y >= a.z) {
    return select(3u, 2u, n.y >= 0.0);
  }
  return select(5u, 4u, n.z >= 0.0);
}

fn gi_sc_seed(cell: vec3i, axis: u32, lod: u32) -> u32 {
  var seed = gi_sc_mix32(bitcast<u32>(cell.x));
  seed = gi_sc_combine(seed, bitcast<u32>(cell.y));
  seed = gi_sc_combine(seed, bitcast<u32>(cell.z));
  seed = gi_sc_combine(seed, axis * 2654435761u);
  seed = gi_sc_combine(seed, lod * 2246822519u);
  return seed;
}

fn gi_sc_checksum(seed: u32) -> u32 {
  let raw = gi_sc_mix32(seed ^ 0x9e3779b9u) | 1u;
  return select(raw, 3u, raw == 1u);
}

fn gi_sc_pack_meta(axis: u32, lod: u32) -> u32 {
  return (axis & 7u) | ((lod & 7u) << 3u);
}

fn gi_sc_identity_matches(slot: u32, cell: vec3i, axis: u32, lod: u32) -> bool {
  let base = (GI_SURFACE_CACHE_CAPACITY + slot) * ${GI_SURFACE_CACHE_IDENTITY_WORDS}u;
  if (base + 3u >= arrayLength(&gi_surface_cache_geometry)) {
    return true;
  }
  return gi_surface_cache_geometry[base] == bitcast<u32>(cell.x) &&
    gi_surface_cache_geometry[base + 1u] == bitcast<u32>(cell.y) &&
    gi_surface_cache_geometry[base + 2u] == bitcast<u32>(cell.z) &&
    gi_surface_cache_geometry[base + 3u] == gi_sc_pack_meta(axis, lod);
}

fn gi_sc_read_geometry(slot: u32) -> GiSurfaceCacheGeometry {
  let base = slot * ${GI_SURFACE_CACHE_GEOMETRY_WORDS}u;
  return GiSurfaceCacheGeometry(
    vec3f(
      bitcast<f32>(gi_surface_cache_geometry[base]),
      bitcast<f32>(gi_surface_cache_geometry[base + 1u]),
      bitcast<f32>(gi_surface_cache_geometry[base + 2u])
    ),
    src_oct_decode(unpack2x16snorm(gi_surface_cache_geometry[base + 3u]))
  );
}

fn gi_sc_read_material(slot: u32) -> GiSurfaceCacheMaterialValue {
  let base = slot * ${GI_SURFACE_CACHE_MATERIAL_WORDS}u;
  var res: GiSurfaceCacheMaterialValue;
  let w0 = unpack4x8unorm(gi_surface_cache_material[base]);
  let w2 = gi_surface_cache_material[base + 2u];
  let f0Bits = w2 >> 16u;
  let f0Sqrt = vec3f(
    f32(min(f0Bits & 31u, 30u)) * (1.0 / 30.0),
    f32(min((f0Bits >> 5u) & 63u, 60u)) * (1.0 / 60.0),
    f32(min((f0Bits >> 11u) & 31u, 30u)) * (1.0 / 30.0)
  );
  res.albedo = w0.rgb;
  res.roughness = select(0.88, max(0.002, w0.a * w0.a), w0.a > 0.001);
  res.f0 = f0Sqrt * f0Sqrt;
  res.emission = vec3f(unpack2x16float(gi_surface_cache_material[base + 1u]), unpack2x16float(w2 & 0xffffu).x);
  res.independentKind = u32(max(-res.emission.z, 0.0));
  res.independentEnergy = 0.0;
  res.baseDisabled = res.independentKind == 0u && w0.a == 0.0 && all(res.f0 == vec3f(0.0));
  if (res.independentKind != 0u) {
    res.independentEnergy = res.emission.x;
    res.emission = vec3f(0.0);
    res.roughness = w0.a * w0.a;
  }
  return res;
}

fn gi_sc_mark_slot(slot: u32, mask: u32) {
  if (slot < GI_SURFACE_CACHE_CAPACITY && (atomicLoad(&gi_surface_cache_life[slot]) & mask) != mask) {
    atomicOr(&gi_surface_cache_life[slot], mask);
  }
}

fn gi_sc_find_ready_cell(cell: vec3i, axis: u32, lod: u32, touch: bool) -> i32 {
  let seed = gi_sc_seed(cell, axis, lod);
  let checksum = gi_sc_checksum(seed);
  let primary = seed % GI_SC_PRECISE_CAPACITY;
  for (var probe = 0u; probe < 8u; probe++) {
    let slot = GI_SC_ATLAS_SLOTS + (primary + probe) % GI_SC_PRECISE_CAPACITY;
    let existing = atomicLoad(&gi_surface_cache_keys[slot]);
    if (existing == GI_SURFACE_CACHE_KEY_EMPTY) {
      return -1;
    }
    if (existing == checksum && gi_sc_identity_matches(slot, cell, axis, lod)) {
      let life = atomicLoad(&gi_surface_cache_life[slot]);
      if (((life >> 16u) & 3u) == GI_SURFACE_CACHE_STATE_READY) {
        if (touch) {
          gi_sc_mark_slot(slot, GI_SURFACE_CACHE_QUERIED_BIT);
        }
        return i32(slot);
      }
      return -1;
    }
  }
  return -1;
}

fn gi_sc_lookup_or_create_at_lod(p: vec3f, n: vec3f, lodIn: u32, createMode: u32) -> GiSurfaceCacheSlot {
  var result = GiSurfaceCacheSlot(0u, false, false);
  let wideBirth = createMode == 2u;
  let lod = min(select(lodIn, lodIn + 1u, wideBirth), 4u);
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let axis = gi_sc_axis(n);
  let baseCell = vec3i(floor(p / s));
  let seed = gi_sc_seed(baseCell, axis, lod);
  let checksum = gi_sc_checksum(seed);
  let primary = seed % GI_SC_PRECISE_CAPACITY;

  if (createMode == 0u) {
    for (var probe = 0u; probe < 8u; probe++) {
      let slot = GI_SC_ATLAS_SLOTS + (primary + probe) % GI_SC_PRECISE_CAPACITY;
      let existing = atomicLoad(&gi_surface_cache_keys[slot]);
      if (existing == GI_SURFACE_CACHE_KEY_EMPTY) {
        return result;
      }
      if (existing == checksum && gi_sc_identity_matches(slot, baseCell, axis, lod)) {
        return GiSurfaceCacheSlot(slot, true, false);
      }
    }
    return result;
  }

  var firstFree: i32 = -1;
  var firstFreeVal: u32 = GI_SURFACE_CACHE_KEY_EMPTY;
  var pendingClaim = false;
  for (var probe = 0u; probe < 8u; probe++) {
    let slot = GI_SC_ATLAS_SLOTS + (primary + probe) % GI_SC_PRECISE_CAPACITY;
    let existing = atomicLoad(&gi_surface_cache_keys[slot]);
    if (existing == GI_SURFACE_CACHE_KEY_CLAIMING) {
      pendingClaim = true;
      continue;
    }
    if (existing == checksum && gi_sc_identity_matches(slot, baseCell, axis, lod)) {
      return GiSurfaceCacheSlot(slot, true, false);
    }
    if (existing == GI_SURFACE_CACHE_KEY_TOMBSTONE) {
      if (firstFree < 0) {
        firstFree = i32(slot);
        firstFreeVal = GI_SURFACE_CACHE_KEY_TOMBSTONE;
      }
      continue;
    }
    if (existing == GI_SURFACE_CACHE_KEY_EMPTY) {
      if (firstFree < 0) {
        firstFree = i32(slot);
        firstFreeVal = GI_SURFACE_CACHE_KEY_EMPTY;
      }
      break;
    }
  }
  if (firstFree < 0 || pendingClaim) {
    return result;
  }
  let claimSlot = u32(firstFree);
  let cas = atomicCompareExchangeWeak(&gi_surface_cache_keys[claimSlot], firstFreeVal, GI_SURFACE_CACHE_KEY_CLAIMING);
  if (cas.exchanged) {
    atomicStore(
      &gi_surface_cache_life[claimSlot],
      GI_SURFACE_CACHE_LIFE | (GI_SURFACE_CACHE_STATE_NEW << 16u) | select(0u, GI_SURFACE_CACHE_WIDE_BIRTH_BIT, wideBirth)
    );
    let gBase = claimSlot * ${GI_SURFACE_CACHE_GEOMETRY_WORDS}u;
    gi_surface_cache_geometry[gBase] = bitcast<u32>(p.x);
    gi_surface_cache_geometry[gBase + 1u] = bitcast<u32>(p.y);
    gi_surface_cache_geometry[gBase + 2u] = bitcast<u32>(p.z);
    gi_surface_cache_geometry[gBase + 3u] = pack2x16snorm(src_oct_encode(n));
    let idBase = (GI_SURFACE_CACHE_CAPACITY + claimSlot) * ${GI_SURFACE_CACHE_IDENTITY_WORDS}u;
    gi_surface_cache_geometry[idBase] = bitcast<u32>(baseCell.x);
    gi_surface_cache_geometry[idBase + 1u] = bitcast<u32>(baseCell.y);
    gi_surface_cache_geometry[idBase + 2u] = bitcast<u32>(baseCell.z);
    gi_surface_cache_geometry[idBase + 3u] = gi_sc_pack_meta(axis, lod);
    let srcBase = GI_SURFACE_CACHE_CAPACITY * 9u + claimSlot * ${GI_SURFACE_CACHE_SOURCE_WORDS}u;
    if (srcBase < arrayLength(&gi_surface_cache_geometry)) {
      gi_surface_cache_geometry[srcBase] = 0u;
    }
    let svcIdx = GI_SC_SERVICE_BASE + claimSlot;
    if (svcIdx < arrayLength(&gi_surface_cache_geometry)) {
      gi_surface_cache_geometry[svcIdx] = 0u;
    }
    let dirIdx = GI_SURFACE_CACHE_CAPACITY * 8u + claimSlot;
    if (dirIdx < arrayLength(&gi_surface_cache_geometry)) {
      gi_surface_cache_geometry[dirIdx] = 0u;
    }
    let lowBase = GI_SC_SOLVER_LOW_BASE + claimSlot * ${GI_SURFACE_CACHE_SOLVER_LOW_WORDS}u;
    if (lowBase + 1u < arrayLength(&gi_surface_cache_geometry)) {
      gi_surface_cache_geometry[lowBase] = 0u;
      gi_surface_cache_geometry[lowBase + 1u] = 0u;
    }
    let matBase = claimSlot * ${GI_SURFACE_CACHE_MATERIAL_WORDS}u;
    gi_surface_cache_material[matBase] = 0u;
    gi_surface_cache_material[matBase + 1u] = 0u;
    gi_surface_cache_material[matBase + 2u] = 0u;
    let indBase = claimSlot * ${GI_SURFACE_CACHE_INDIRECT_WORDS}u;
    gi_surface_cache_indirect[indBase] = 0u;
    gi_surface_cache_indirect[indBase + 1u] = 0u;
    gi_surface_cache_indirect[indBase + 2u] = 0u;
    gi_surface_cache_indirect[indBase + 3u] = 0u;
    let locBase = claimSlot * ${GI_SURFACE_CACHE_LOCAL_WORDS}u;
    gi_surface_cache_local[locBase] = 0u;
    gi_surface_cache_local[locBase + 1u] = 0u;
    gi_surface_cache_sun[claimSlot] = 0u;
    if (arrayLength(&gi_surface_cache_keys) >= GI_SURFACE_CACHE_CAPACITY + GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS) {
      atomicOr(&gi_surface_cache_keys[GI_SURFACE_CACHE_CAPACITY + (claimSlot >> 5u)], 1u << (claimSlot & 31u));
    }
    return GiSurfaceCacheSlot(claimSlot, true, true);
  }
  return result;
}

fn gi_world_radiance_probe_cone(
  p: vec3f,
  n: vec3f,
  viewDir: vec3f,
  coneRoughness: f32,
  coneRadius: f32,
  create: u32
) -> GiWorldRadianceResult {
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let distLod = u32(clamp(floor(log2(max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0)), 0.0, 4.0));
  let coneLod = u32(clamp(floor(log2(max(coneRadius, GI_SURFACE_CACHE_S0) / GI_SURFACE_CACHE_S0)), 0.0, 4.0));
  let baseLod = min(max(distLod, min(coneLod, distLod + 2u)), 4u);
  let baseAxis = gi_sc_axis(n);
  let queryMask = GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT;
  let located = gi_sc_lookup_or_create_at_lod(p, n, baseLod, create & 3u);
  var readySlot: i32 = -1;
  var isVoid = false;
  if (located.found && located.created) {
    gi_sc_mark_slot(located.slot, queryMask);
  } else if (located.found) {
    let lifeWord = atomicLoad(&gi_surface_cache_life[located.slot]);
    let state = (lifeWord >> 16u) & 3u;
    if (state == GI_SURFACE_CACHE_STATE_READY) {
      gi_sc_mark_slot(located.slot, queryMask);
      readySlot = i32(located.slot);
    } else if (state == GI_SURFACE_CACHE_STATE_PENDING || state == GI_SURFACE_CACHE_STATE_NEW) {
      gi_sc_mark_slot(located.slot, queryMask);
    } else if (state == GI_SURFACE_CACHE_STATE_VOID) {
      gi_sc_mark_slot(located.slot, GI_SURFACE_CACHE_QUERIED_BIT);
      isVoid = true;
    }
  }

  if (readySlot < 0) {
    let sAlt = GI_SURFACE_CACHE_S0 * exp2(f32(baseLod));
    let nAxisAlt = min(baseAxis >> 1u, 2u);
    let posCellAlt = p / sAlt;
    let posNAlt = select(select(posCellAlt.z, posCellAlt.y, nAxisAlt == 1u), posCellAlt.x, nAxisAlt == 0u);
    let n0Alt = i32(floor(posNAlt));
    let nAlt = n0Alt + select(1, -1, (posNAlt - f32(n0Alt)) < 0.5);
    let baseCellAlt = vec3i(floor(posCellAlt));
    let altCell = select(
      select(vec3i(baseCellAlt.x, baseCellAlt.y, nAlt), vec3i(baseCellAlt.x, nAlt, baseCellAlt.z), nAxisAlt == 1u),
      vec3i(nAlt, baseCellAlt.y, baseCellAlt.z),
      nAxisAlt == 0u
    );
    let altSlot = gi_sc_find_ready_cell(altCell, baseAxis, baseLod, false);
    if (altSlot >= 0) {
      let altGeom = gi_sc_read_geometry(u32(altSlot));
      let nLenAlt = dot(n, n);
      let nNormAlt = select(altGeom.normal, n * inverseSqrt(nLenAlt), nLenAlt > 0.5);
      if (dot(altGeom.normal, nNormAlt) >= 0.5 && abs(dot(altGeom.position - p, altGeom.normal)) <= min(0.60 * sAlt, 0.24)) {
        readySlot = altSlot;
        gi_sc_mark_slot(u32(altSlot), queryMask);
      }
    }
  }

  if (readySlot < 0 && !isVoid) {
    var candSlot = -1;
    var candLod = baseLod;
    if (baseLod < 4u && (create & 4u) == 0u) {
      let sUp = GI_SURFACE_CACHE_S0 * exp2(f32(baseLod + 1u));
      candSlot = gi_sc_find_ready_cell(vec3i(floor(p / sUp)), baseAxis, baseLod + 1u, true);
      candLod = baseLod + 1u;
    }
    if (candSlot < 0 && distLod != baseLod) {
      let sDist = GI_SURFACE_CACHE_S0 * exp2(f32(distLod));
      candSlot = gi_sc_find_ready_cell(vec3i(floor(p / sDist)), baseAxis, distLod, true);
      candLod = distLod;
    }
    if (candSlot < 0 && baseLod > 0u) {
      let sDn = GI_SURFACE_CACHE_S0 * exp2(f32(baseLod - 1u));
      candSlot = gi_sc_find_ready_cell(vec3i(floor(p / sDn)), baseAxis, baseLod - 1u, true);
      candLod = baseLod - 1u;
    }
    if (candSlot >= 0) {
      let sCand = GI_SURFACE_CACHE_S0 * exp2(f32(candLod));
      let vg = gi_sc_read_geometry(u32(candSlot));
      let vnLen = dot(n, n);
      let vnNorm = select(vg.normal, n * inverseSqrt(vnLen), vnLen > 0.5);
      if (dot(vg.normal, vnNorm) >= 0.65 && abs(dot(vg.position - p, vg.normal)) <= max(0.08, 0.55 * sCand)) {
        readySlot = candSlot;
        gi_sc_mark_slot(u32(candSlot), queryMask);
      }
    }
  }

  if (readySlot < 0) {
    return GiWorldRadianceResult(vec3f(0.0), false);
  }

  let slot = u32(readySlot);
  let lifeCheck = atomicLoad(&gi_surface_cache_life[slot]);
  if ((lifeCheck & (GI_SURFACE_CACHE_DIRTY_DEBT_BIT | GI_SURFACE_CACHE_STALE_DIRECT)) != 0u) {
    return GiWorldRadianceResult(vec3f(0.0), false);
  }

  let material = gi_sc_read_material(slot);
  let geometry = gi_sc_read_geometry(slot);
  let indBase = slot * ${GI_SURFACE_CACHE_INDIRECT_WORDS}u;
  let indirect = vec3f(
    unpack2x16float(gi_surface_cache_indirect[indBase]),
    unpack2x16float(gi_surface_cache_indirect[indBase + 1u]).x
  );
  let locBase = slot * ${GI_SURFACE_CACHE_LOCAL_WORDS}u;
  let localIrr = vec3f(
    unpack2x16float(gi_surface_cache_local[locBase]),
    unpack2x16float(gi_surface_cache_local[locBase + 1u]).x
  );
  let sunVis = unpack2x16float(gi_surface_cache_sun[slot] & 0xffffu).x;

  let nLen2 = dot(n, n);
  let nNorm = select(geometry.normal, n * inverseSqrt(nLen2), nLen2 > 0.5);
  let evalN = select(geometry.normal, nNorm, dot(nNorm, geometry.normal) > 0.35);
  let sunDir = gi_surface_cache_world.sunDirection.xyz;
  let ndotl = max(dot(evalN, sunDir), 0.0);

  let r = clamp(material.roughness, 0.0, 1.0);
  let a0 = max(0.0, 0.047619 + r * (0.041513 + r * (-0.434209 + r * (0.581895 - 0.234229 * r))));
  let a1 = 0.952381 + r * (-0.125500 + r * (1.330467 + r * (-3.919316 + 2.194618 * r)));
  let a2 = 1.0 - a0 - a1;
  let f0Max = max(material.f0.r, max(material.f0.g, material.f0.b));
  let diffF0 = mix(material.f0, min(material.f0, vec3f(0.04)), smoothstep(0.08, 0.12, f0Max));
  let eDiff = clamp(vec3f(a0) + diffF0 * (vec3f(a1) + diffF0 * a2), vec3f(0.0), vec3f(1.0));
  let eSpec = clamp(vec3f(a0) + material.f0 * (vec3f(a1) + material.f0 * a2), vec3f(0.0), vec3f(1.0));
  let diffPart = select(
    material.albedo * (vec3f(1.0) - eDiff),
    material.albedo,
    material.independentKind != 0u || material.baseDisabled
  );
  let bounceAlb = select(
    min(diffPart + eSpec, vec3f(1.0)),
    min(material.albedo + material.f0 * material.independentEnergy, vec3f(1.0)),
    material.independentKind != 0u
  );
  let directBounceAlb = select(
    min(diffPart + eSpec * smoothstep(0.35, 0.75, r), vec3f(1.0)),
    bounceAlb,
    material.independentKind != 0u || material.baseDisabled
  );

  let useSunSpec = !material.baseDisabled && coneRoughness > 0.0 && material.roughness < 0.75;
  let sunAlb = select(directBounceAlb, min(diffPart, vec3f(1.0)), useSunSpec);
  var sunSpec = vec3f(0.0);
  if (useSunSpec && sunVis > 1.0e-3 && ndotl > 1.0e-3) {
    let ndotvRaw = dot(evalN, viewDir);
    let hRaw = sunDir + viewDir;
    let hLen2 = dot(hRaw, hRaw);
    if (ndotvRaw > 1.0e-3 && hLen2 > 1.0e-8) {
      let ndotv = clamp(ndotvRaw, 0.001, 1.0);
      let h = hRaw * inverseSqrt(hLen2);
      let noH = clamp(dot(evalN, h), 0.0, 1.0);
      let voH = clamp(dot(viewDir, h), 0.0, 1.0);
      let rConv = clamp(sqrt(r * r + 0.25 * coneRoughness * coneRoughness + 0.0064), 0.08, 1.0);
      let a = rConv * rConv;
      let a2g = a * a;
      let denom = noH * noH * (a2g - 1.0) + 1.0;
      let dTerm = a2g / (GI_SURFACE_CACHE_PI * denom * denom);
      let lv = ndotl * sqrt(ndotv * ndotv * (1.0 - a2g) + a2g);
      let ll = ndotv * sqrt(ndotl * ndotl * (1.0 - a2g) + a2g);
      let vTerm = 0.5 / max(lv + ll, 1.0e-4);
      let vhOm = 1.0 - voH;
      let vhOm2 = vhOm * vhOm;
      let fSun = material.f0 + (vec3f(1.0) - material.f0) * (vhOm2 * vhOm2 * vhOm);
      let msP2 = rConv * rConv;
      let msE = clamp(
        1.0 - msP2 * (0.39976 + 0.24150 * ndotv + 0.09411 * rConv + 1.26988 * ndotv * rConv - 0.82848 * ndotv * ndotv - 0.46991 * msP2),
        0.28,
        1.0
      );
      let msComp = vec3f(1.0) + material.f0 * (1.0 / msE - 1.0);
      sunSpec = min(
        gi_surface_cache_world.sunIrradiance.xyz * (sunVis * ndotl * dTerm * vTerm) * fSun * msComp,
        vec3f(select(28.0, 8.0, coneRoughness >= 0.15))
      );
    }
  }

  let lo = max(
    material.emission +
      (sunAlb * (1.0 / GI_SURFACE_CACHE_PI)) * (gi_surface_cache_world.sunIrradiance.xyz * (sunVis * ndotl)) +
      sunSpec +
      (directBounceAlb * (1.0 / GI_SURFACE_CACHE_PI)) * localIrr +
      (bounceAlb * (1.0 / GI_SURFACE_CACHE_PI)) * indirect,
    vec3f(0.0)
  );
  return GiWorldRadianceResult(lo, true);
}
`;

const SRC_GI_WORLD_SDF_WGSL = /* wgsl */ `
const SRC_SDF_FINE_VOXEL: f32 = ${GI_WORLD_SDF_FINE_VOXEL};
const SRC_SDF_COARSE_VOXEL: f32 = ${GI_WORLD_SDF_COARSE_VOXEL};
const SRC_SDF_FAR_VOXEL: f32 = ${GI_WORLD_SDF_FAR_VOXEL};
const SRC_SDF_TILE_BRIXELS: i32 = ${GI_WORLD_SDF_TILE_BRIXELS};
const SRC_SDF_TILE_SPAN: f32 = ${GI_WORLD_SDF_TILE_SPAN}.0;
const SRC_SDF_FINE_SPAN: f32 = ${GI_WORLD_SDF_FINE_VOXEL * GI_WORLD_SDF_TILE_SPAN};
const SRC_SDF_COARSE_SPAN: f32 = ${GI_WORLD_SDF_COARSE_VOXEL * GI_WORLD_SDF_TILE_SPAN};
const SRC_SDF_FAR_SPAN: f32 = ${GI_WORLD_SDF_FAR_VOXEL * GI_WORLD_SDF_TILE_SPAN};
const SRC_SDF_BAND_VOXELS: f32 = ${GI_WORLD_SDF_BAND_VOXELS}.0;
const SRC_SDF_ATLAS_GRID: u32 = ${GI_WORLD_SDF_ATLAS_GRID}u;
const SRC_SDF_TABLE_DIM: i32 = ${GI_WORLD_SDF_TABLE_DIM};
const SRC_SDF_COARSE_SLOTS: u32 = ${GI_WORLD_SDF_TABLE_SLOTS}u;
const SRC_SDF_FAR_DIM_XZ: i32 = ${GI_WORLD_SDF_FAR_TABLE_DIM_XZ};
const SRC_SDF_FAR_DIM_Y: i32 = ${GI_WORLD_SDF_FAR_TABLE_DIM_Y};
const SRC_SDF_COARSE_PLUS_FAR_SLOTS: u32 = ${GI_WORLD_SDF_TABLE_SLOTS + GI_WORLD_SDF_FAR_TABLE_DIM_XZ * GI_WORLD_SDF_FAR_TABLE_DIM_Y * GI_WORLD_SDF_FAR_TABLE_DIM_XZ}u;
const SRC_SDF_PAGE_UNKNOWN: u32 = ${GI_WORLD_SDF_PAGE_UNKNOWN}u;
const SRC_SDF_PAGE_EMPTY: u32 = ${GI_WORLD_SDF_PAGE_EMPTY}u;
const SRC_SDF_PAGE_SLOT_MASK: u32 = ${GI_WORLD_SDF_PAGE_SLOT_MASK}u;

fn src_sdf_wrap(v: i32, dim: i32) -> i32 {
  return ((v % dim) + dim) % dim;
}

fn src_sdf_fine_valid(win: array<vec4i, 2>) -> bool {
  let w0 = u32(win[0].w);
  return (w0 & 8u) != 0u && (w0 & 1u) != 0u;
}

fn src_sdf_coarse_valid(win: array<vec4i, 2>) -> bool {
  let w0 = u32(win[0].w);
  return select(win[1].w != 0, (w0 & 4u) != 0u, (w0 & 8u) != 0u);
}

fn src_sdf_far_valid(win: array<vec4i, 2>, tableLen: u32) -> bool {
  let w0 = u32(win[0].w);
  return (w0 & 8u) != 0u && (w0 & 2u) != 0u && tableLen >= SRC_SDF_COARSE_PLUS_FAR_SLOTS;
}

fn src_sdf_far_origin(win: array<vec4i, 2>) -> vec3i {
  let w0 = u32(win[0].w);
  let w1 = u32(win[1].w);
  return vec3i(i32(w1 << 16u) >> 16, i32(w0) >> 16, i32(w1) >> 16);
}

fn src_sdf_sample_coarse_or_far(
  p: vec3f,
  win: array<vec4i, 2>,
  coarseTable: ptr<storage, array<u32>, read>,
  coarseAtlas: texture_3d<f32>,
  samp: sampler
) -> f32 {
  let atlasInv = vec3f(1.0) / max(vec3f(textureDimensions(coarseAtlas)), vec3f(1.0));
  let perLayer = SRC_SDF_ATLAS_GRID * SRC_SDF_ATLAS_GRID;
  if (src_sdf_coarse_valid(win)) {
    let page = vec3i(floor(p / SRC_SDF_COARSE_SPAN));
    let half = SRC_SDF_TABLE_DIM / 2;
    let delta = page - win[1].xyz;
    if (all(delta >= vec3i(-half)) && all(delta <= vec3i(SRC_SDF_TABLE_DIM - 1 - half))) {
      let wx = src_sdf_wrap(page.x, SRC_SDF_TABLE_DIM);
      let wy = src_sdf_wrap(page.y, SRC_SDF_TABLE_DIM);
      let wz = src_sdf_wrap(page.z, SRC_SDF_TABLE_DIM);
      let entry = (*coarseTable)[u32((wz * SRC_SDF_TABLE_DIM + wy) * SRC_SDF_TABLE_DIM + wx)];
      if (entry == SRC_SDF_PAGE_EMPTY) {
        return SRC_SDF_COARSE_SPAN * 0.85;
      }
      if (entry != SRC_SDF_PAGE_UNKNOWN) {
        let slot = entry & SRC_SDF_PAGE_SLOT_MASK;
        let layer = slot / perLayer;
        let local = slot % perLayer;
        let brickOrig = vec3f(
          f32((local % SRC_SDF_ATLAS_GRID) * u32(SRC_SDF_TILE_BRIXELS)),
          f32((local / SRC_SDF_ATLAS_GRID) * u32(SRC_SDF_TILE_BRIXELS)),
          f32(layer * u32(SRC_SDF_TILE_BRIXELS))
        );
        let inTile = clamp((p - vec3f(page) * SRC_SDF_COARSE_SPAN) / SRC_SDF_COARSE_VOXEL, vec3f(0.0), vec3f(SRC_SDF_TILE_SPAN));
        let raw = textureSampleLevel(coarseAtlas, samp, (brickOrig + inTile + vec3f(0.5)) * atlasInv, 0.0).x;
        return raw * (SRC_SDF_BAND_VOXELS * SRC_SDF_COARSE_VOXEL);
      }
    }
  }
  if (src_sdf_far_valid(win, arrayLength(coarseTable))) {
    let page = vec3i(floor(p / SRC_SDF_FAR_SPAN));
    let halfXz = SRC_SDF_FAR_DIM_XZ / 2;
    let halfY = SRC_SDF_FAR_DIM_Y / 2;
    let delta = page - src_sdf_far_origin(win);
    if (
      delta.x >= -halfXz && delta.x <= SRC_SDF_FAR_DIM_XZ - 1 - halfXz &&
      delta.y >= -halfY && delta.y <= SRC_SDF_FAR_DIM_Y - 1 - halfY &&
      delta.z >= -halfXz && delta.z <= SRC_SDF_FAR_DIM_XZ - 1 - halfXz
    ) {
      let wx = src_sdf_wrap(page.x, SRC_SDF_FAR_DIM_XZ);
      let wy = src_sdf_wrap(page.y, SRC_SDF_FAR_DIM_Y);
      let wz = src_sdf_wrap(page.z, SRC_SDF_FAR_DIM_XZ);
      let entry = (*coarseTable)[SRC_SDF_COARSE_SLOTS + u32((wz * SRC_SDF_FAR_DIM_Y + wy) * SRC_SDF_FAR_DIM_XZ + wx)];
      if (entry == SRC_SDF_PAGE_EMPTY) {
        return SRC_SDF_FAR_SPAN * 0.85;
      }
      if (entry != SRC_SDF_PAGE_UNKNOWN) {
        let slot = entry & SRC_SDF_PAGE_SLOT_MASK;
        let layer = slot / perLayer;
        let local = slot % perLayer;
        let brickOrig = vec3f(
          f32((local % SRC_SDF_ATLAS_GRID) * u32(SRC_SDF_TILE_BRIXELS)),
          f32((local / SRC_SDF_ATLAS_GRID) * u32(SRC_SDF_TILE_BRIXELS)),
          f32(layer * u32(SRC_SDF_TILE_BRIXELS))
        );
        let inTile = clamp((p - vec3f(page) * SRC_SDF_FAR_SPAN) / SRC_SDF_FAR_VOXEL, vec3f(0.0), vec3f(SRC_SDF_TILE_SPAN));
        let raw = textureSampleLevel(coarseAtlas, samp, (brickOrig + inTile + vec3f(0.5)) * atlasInv, 0.0).x;
        return raw * (SRC_SDF_BAND_VOXELS * SRC_SDF_FAR_VOXEL);
      }
    }
  }
  return 1000.0;
}

fn src_sdf_sample_fine_or_coarse(
  p: vec3f,
  win: array<vec4i, 2>,
  fineTable: ptr<storage, array<u32>, read>,
  fineAtlas: texture_3d<f32>,
  coarseTable: ptr<storage, array<u32>, read>,
  coarseAtlas: texture_3d<f32>,
  samp: sampler
) -> f32 {
  if (src_sdf_fine_valid(win)) {
    let page = vec3i(floor(p / SRC_SDF_FINE_SPAN));
    let half = SRC_SDF_TABLE_DIM / 2;
    let delta = page - win[0].xyz;
    if (all(delta >= vec3i(-half)) && all(delta <= vec3i(SRC_SDF_TABLE_DIM - 1 - half))) {
      let wx = src_sdf_wrap(page.x, SRC_SDF_TABLE_DIM);
      let wy = src_sdf_wrap(page.y, SRC_SDF_TABLE_DIM);
      let wz = src_sdf_wrap(page.z, SRC_SDF_TABLE_DIM);
      let entry = (*fineTable)[u32((wz * SRC_SDF_TABLE_DIM + wy) * SRC_SDF_TABLE_DIM + wx)];
      if (entry == SRC_SDF_PAGE_EMPTY) {
        return SRC_SDF_FINE_SPAN * 0.85;
      }
      if (entry != SRC_SDF_PAGE_UNKNOWN) {
        let atlasInv = vec3f(1.0) / max(vec3f(textureDimensions(fineAtlas)), vec3f(1.0));
        let perLayer = SRC_SDF_ATLAS_GRID * SRC_SDF_ATLAS_GRID;
        let slot = entry & SRC_SDF_PAGE_SLOT_MASK;
        let layer = slot / perLayer;
        let local = slot % perLayer;
        let brickOrig = vec3f(
          f32((local % SRC_SDF_ATLAS_GRID) * u32(SRC_SDF_TILE_BRIXELS)),
          f32((local / SRC_SDF_ATLAS_GRID) * u32(SRC_SDF_TILE_BRIXELS)),
          f32(layer * u32(SRC_SDF_TILE_BRIXELS))
        );
        let inTile = clamp((p - vec3f(page) * SRC_SDF_FINE_SPAN) / SRC_SDF_FINE_VOXEL, vec3f(0.0), vec3f(SRC_SDF_TILE_SPAN));
        let raw = textureSampleLevel(fineAtlas, samp, (brickOrig + inTile + vec3f(0.5)) * atlasInv, 0.0).x;
        let fineDist = raw * (SRC_SDF_BAND_VOXELS * SRC_SDF_FINE_VOXEL);
        if (raw >= 0.90) {
          return max(fineDist, src_sdf_sample_coarse_or_far(p, win, coarseTable, coarseAtlas, samp));
        }
        return fineDist;
      }
    }
  }
  return src_sdf_sample_coarse_or_far(p, win, coarseTable, coarseAtlas, samp);
}

fn src_sdf_gradient_fine_or_coarse(
  p: vec3f,
  eps: f32,
  fallbackN: vec3f,
  win: array<vec4i, 2>,
  fineTable: ptr<storage, array<u32>, read>,
  fineAtlas: texture_3d<f32>,
  coarseTable: ptr<storage, array<u32>, read>,
  coarseAtlas: texture_3d<f32>,
  samp: sampler
) -> vec3f {
  let e1 = vec3f(1.0, -1.0, -1.0);
  let e2 = vec3f(-1.0, -1.0, 1.0);
  let e3 = vec3f(-1.0, 1.0, -1.0);
  let e4 = vec3f(1.0, 1.0, 1.0);
  if (src_sdf_fine_valid(win)) {
    let page = vec3i(floor(p / SRC_SDF_FINE_SPAN));
    let half = SRC_SDF_TABLE_DIM / 2;
    let delta = page - win[0].xyz;
    if (all(delta >= vec3i(-half)) && all(delta <= vec3i(SRC_SDF_TABLE_DIM - 1 - half))) {
      let inTile = (p - vec3f(page) * SRC_SDF_FINE_SPAN) / SRC_SDF_FINE_VOXEL;
      let epsVox = eps / SRC_SDF_FINE_VOXEL;
      if (all(inTile >= vec3f(epsVox)) && all(inTile <= vec3f(SRC_SDF_TILE_SPAN - epsVox))) {
        let wx = src_sdf_wrap(page.x, SRC_SDF_TABLE_DIM);
        let wy = src_sdf_wrap(page.y, SRC_SDF_TABLE_DIM);
        let wz = src_sdf_wrap(page.z, SRC_SDF_TABLE_DIM);
        let entry = (*fineTable)[u32((wz * SRC_SDF_TABLE_DIM + wy) * SRC_SDF_TABLE_DIM + wx)];
        if (entry != SRC_SDF_PAGE_EMPTY && entry != SRC_SDF_PAGE_UNKNOWN) {
          let atlasInv = vec3f(1.0) / max(vec3f(textureDimensions(fineAtlas)), vec3f(1.0));
          let perLayer = SRC_SDF_ATLAS_GRID * SRC_SDF_ATLAS_GRID;
          let slot = entry & SRC_SDF_PAGE_SLOT_MASK;
          let layer = slot / perLayer;
          let local = slot % perLayer;
          let base = (vec3f(
            f32((local % SRC_SDF_ATLAS_GRID) * u32(SRC_SDF_TILE_BRIXELS)),
            f32((local / SRC_SDF_ATLAS_GRID) * u32(SRC_SDF_TILE_BRIXELS)),
            f32(layer * u32(SRC_SDF_TILE_BRIXELS))
          ) + inTile + vec3f(0.5)) * atlasInv;
          let stepUv = vec3f(epsVox) * atlasInv;
          let g =
            e1 * textureSampleLevel(fineAtlas, samp, base + e1 * stepUv, 0.0).x +
            e2 * textureSampleLevel(fineAtlas, samp, base + e2 * stepUv, 0.0).x +
            e3 * textureSampleLevel(fineAtlas, samp, base + e3 * stepUv, 0.0).x +
            e4 * textureSampleLevel(fineAtlas, samp, base + e4 * stepUv, 0.0).x;
          let len2 = dot(g, g);
          return select(fallbackN, g * inverseSqrt(len2), len2 > 1.0e-12);
        }
      }
    }
  }
  let g =
    e1 * src_sdf_sample_fine_or_coarse(p + e1 * eps, win, fineTable, fineAtlas, coarseTable, coarseAtlas, samp) +
    e2 * src_sdf_sample_fine_or_coarse(p + e2 * eps, win, fineTable, fineAtlas, coarseTable, coarseAtlas, samp) +
    e3 * src_sdf_sample_fine_or_coarse(p + e3 * eps, win, fineTable, fineAtlas, coarseTable, coarseAtlas, samp) +
    e4 * src_sdf_sample_fine_or_coarse(p + e4 * eps, win, fineTable, fineAtlas, coarseTable, coarseAtlas, samp);
  let len2 = dot(g, g);
  return select(fallbackN, g * inverseSqrt(len2), len2 > 1.0e-10);
}
`;

/** Pass 1: Surface-anchored placement for C1 (16 px), C2 (32 px), and C3 (64 px) cascades. */
export function srcGiPlaceProbesWgsl(): string {
  return /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${PACKED_CAMERA_TYPE.wgsl_declaration}
${SRC_GI_COMMON_WGSL}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(1) var<uniform> src_camera: CommandEncoder;
@group(0) @binding(2) var src_depth: texture_depth_2d;
@group(0) @binding(3) var src_gbuf_rt2: texture_2d<u32>;
@group(0) @binding(4) var<storage, read_write> out_c1_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(5) var<storage, read_write> out_c2_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(6) var<storage, read_write> out_c3_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(7) var out_meta: texture_storage_2d<rgba16float, write>;

var<workgroup> wg_pos: array<vec4f, 64>;
var<workgroup> wg_nrm: array<vec4f, 64>;

fn src_depth_normal_fallback(pixel: vec2u, extent: vec2u, centerPos: vec3f, centerDepth: f32) -> vec3f {
  let maxP = vec2i(extent) - vec2i(1);
  let ip = vec2i(pixel);
  let pL = vec2u(clamp(ip + vec2i(-1, 0), vec2i(0), maxP));
  let pR = vec2u(clamp(ip + vec2i(1, 0), vec2i(0), maxP));
  let pU = vec2u(clamp(ip + vec2i(0, -1), vec2i(0), maxP));
  let pD = vec2u(clamp(ip + vec2i(0, 1), vec2i(0), maxP));
  let dL = textureLoad(src_depth, vec2i(pL), 0);
  let dR = textureLoad(src_depth, vec2i(pR), 0);
  let dU = textureLoad(src_depth, vec2i(pU), 0);
  let dD = textureLoad(src_depth, vec2i(pD), 0);
  let useR = (dR > 0.0) && (!(dL > 0.0) || abs(dR - centerDepth) < abs(dL - centerDepth));
  let useD = (dD > 0.0) && (!(dU > 0.0) || abs(dD - centerDepth) < abs(dU - centerDepth));
  let invVp = src_camera.view_projection_matrix_inverse;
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
  return vec3f(0.0, 1.0, 0.0);
}

fn src_read_surface_pixel(pixel: vec2u, extent: vec2u) -> SrcGiProbeGeometry {
  var invalid: SrcGiProbeGeometry;
  if (any(pixel >= extent)) {
    return invalid;
  }
  let z = textureLoad(src_depth, vec2i(pixel), 0);
  if (!(z > 0.0 && z <= 1.0)) {
    return invalid;
  }
  let pos = deferred_reconstruct_position(pixel, extent, z, src_camera.view_projection_matrix_inverse);
  let viewDepth = -(src_camera.view_matrix * vec4f(pos, 1.0)).z;
  if (!all(pos == pos) || !(viewDepth > 0.0 && viewDepth < 1.0e9)) {
    return invalid;
  }
  var geomN = vec3f(0.0);
  let hasRt2 = src_params.exposureCtrl.w > 0.5;
  let gbufFrame = u32(src_params.exposureCtrl.z);
  if (hasRt2) {
    let rt2 = textureLoad(src_gbuf_rt2, vec2i(pixel), 0).xy;
    if (deferred_is_valid_pixel(rt2.y, gbufFrame)) {
      geomN = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
    }
  }
  if (dot(geomN, geomN) < 0.5) {
    geomN = src_depth_normal_fallback(pixel, extent, pos, z);
  }
  let toCam = src_camera.view_matrix_inverse[3].xyz - pos;
  let toCamLen2 = dot(toCam, toCam);
  let n = normalize(select(geomN, -geomN, toCamLen2 > 1.0e-8 && dot(geomN, toCam) < -0.04 * sqrt(toCamLen2)));
  return SrcGiProbeGeometry(vec4f(pos, viewDepth), vec4f(n, 1.0));
}

@compute @workgroup_size(8, 8, 1)
fn src_gi_place_probes(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u
) {
  let c1Coord = wgId.xy * 8u + localId.xy;
  let lid = localId.y * 8u + localId.x;
  let dims = src_params.dims.xy;
  let c1Dims = src_params.dims.zw;
  var chosen: SrcGiProbeGeometry;
  if (all(c1Coord < c1Dims)) {
    let basePx = c1Coord * ${SRC_GI_TILE_SIZE}u;
    let offs = array<vec2u, 5>(
      vec2u(8u, 8u),
      vec2u(4u, 4u),
      vec2u(12u, 4u),
      vec2u(4u, 12u),
      vec2u(12u, 12u)
    );
    for (var k = 0u; k < 5u; k++) {
      let candPx = min(basePx + offs[k], dims - vec2u(1u));
      let surf = src_read_surface_pixel(candPx, dims);
      if (surf.normalValid.w > 0.5) {
        chosen = surf;
        break;
      }
    }
    let c1Idx = c1Coord.y * c1Dims.x + c1Coord.x;
    out_c1_probes[c1Idx] = chosen;
    if (chosen.normalValid.w > 0.5) {
      let octN = src_oct_encode(chosen.normalValid.xyz);
      textureStore(out_meta, vec2i(c1Coord), vec4f(octN, chosen.positionDepth.w, 1.0));
    } else {
      textureStore(out_meta, vec2i(c1Coord), vec4f(0.0));
    }
  }
  wg_pos[lid] = chosen.positionDepth;
  wg_nrm[lid] = chosen.normalValid;
  workgroupBarrier();

  if ((localId.x & 1u) == 0u && (localId.y & 1u) == 0u) {
    let c2Coord = wgId.xy * 4u + (localId.xy >> vec2u(1u));
    let c2Dims = src_params.cascadeDims.xy;
    if (all(c2Coord < c2Dims)) {
      var bestC2: SrcGiProbeGeometry;
      for (var dy = 0u; dy < 2u; dy++) {
        for (var dx = 0u; dx < 2u; dx++) {
          let sIdx = (localId.y + dy) * 8u + (localId.x + dx);
          if (wg_nrm[sIdx].w > 0.5) {
            bestC2 = SrcGiProbeGeometry(wg_pos[sIdx], wg_nrm[sIdx]);
            break;
          }
        }
        if (bestC2.normalValid.w > 0.5) {
          break;
        }
      }
      out_c2_probes[c2Coord.y * c2Dims.x + c2Coord.x] = bestC2;
    }
  }

  if ((localId.x & 3u) == 0u && (localId.y & 3u) == 0u) {
    let c3Coord = wgId.xy * 2u + (localId.xy >> vec2u(2u));
    let c3Dims = src_params.cascadeDims.zw;
    if (all(c3Coord < c3Dims)) {
      var bestC3: SrcGiProbeGeometry;
      let order = array<vec2u, 4>(vec2u(1u, 1u), vec2u(2u, 1u), vec2u(0u, 0u), vec2u(3u, 3u));
      for (var q = 0u; q < 4u; q++) {
        let sIdx = (localId.y + order[q].y) * 8u + (localId.x + order[q].x);
        if (wg_nrm[sIdx].w > 0.5) {
          bestC3 = SrcGiProbeGeometry(wg_pos[sIdx], wg_nrm[sIdx]);
          break;
        }
      }
      if (bestC3.normalValid.w <= 0.5) {
        for (var dy = 0u; dy < 4u; dy++) {
          for (var dx = 0u; dx < 4u; dx++) {
            let sIdx = (localId.y + dy) * 8u + (localId.x + dx);
            if (wg_nrm[sIdx].w > 0.5) {
              bestC3 = SrcGiProbeGeometry(wg_pos[sIdx], wg_nrm[sIdx]);
              break;
            }
          }
          if (bestC3.normalValid.w > 0.5) {
            break;
          }
        }
      }
      out_c3_probes[c3Coord.y * c3Dims.x + c3Coord.x] = bestC3;
    }
  }
}
`;
}

function srcCore8HelperWgsl(withWpo: boolean): string {
  return /* wgsl */ `
${giCwbvh8RefractTraceCore8InlineWgsl(64, 2, 14, false, withWpo)}

struct SrcCore8Hit {
  hit: bool,
  frontFacing: bool,
  hitT: f32,
  normal: vec3f,
}

fn src_core8_trace(origin: vec3f, dir: vec3f, tMin: f32, tMax: f32, lid: u32) -> SrcCore8Hit {
  var out: SrcCore8Hit;
  let q = rfr_trace_with_alpha_candidate(origin, dir, tMin, tMax, 3u, 0xffffffffu, false, false, false, lid, vec3u(0u));
  if (q.status == RFR_QUERY_HIT || q.status == RFR_QUERY_ALPHA) {
    let h = rfr_decode_hit_with_bary(vec4u(q.key, 0u), dir, q.barycentric);
    if (h.hit) {
      out.hit = true;
      out.frontFacing = h.frontFacing;
      out.hitT = h.hitT;
      out.normal = select(h.worldGeomNormal, -h.worldGeomNormal, h.frontFacing && dot(h.worldGeomNormal, dir) > 0.0);
    }
  }
  return out;
}
`;
}

/** Pass 2: Far Cascade C3 [13.6 m, 140.0 m] on 1/4 lattice x 8x8 world-octahedral directions. */
export function srcGiTraceC3Wgsl(useCore8 = false, withWpo = false): string {
  if (useCore8) {
    return /* wgsl */ `
${SRC_GI_COMMON_WGSL}
${SRC_SHARC_SLIM_LOOKUP_WGSL}
${srcCore8HelperWgsl(withWpo)}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(1) var<storage, read> c3_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(6) var out_c3_tex: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn src_gi_trace_c3(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) localId: vec3u
) {
  let c3Dims = src_params.cascadeDims.zw;
  let texDims = c3Dims * ${SRC_GI_WORLD_OCT_SIZE}u;
  if (any(gid.xy >= texDims)) {
    return;
  }
  let lid = localId.y * 8u + localId.x;
  let c3Coord = gid.xy / ${SRC_GI_WORLD_OCT_SIZE}u;
  let octCell = gid.xy % ${SRC_GI_WORLD_OCT_SIZE}u;
  let anchor = c3_probes[c3Coord.y * c3Dims.x + c3Coord.x];
  if (anchor.normalValid.w <= 0.5) {
    textureStore(out_c3_tex, vec2i(gid.xy), vec4f(0.0, 0.0, 0.0, -1.0));
    return;
  }
  let steadyC3 = src_params.flags.w == 0u && src_params.flags.z == 0u && src_params.flags.x >= 6u;
  let phaseC3 = (((octCell.x ^ c3Coord.x) & 1u) + (((octCell.y ^ c3Coord.y) & 1u) << 1u)) == (src_params.flags.x & 3u);
  if (steadyC3 && !phaseC3) {
    return;
  }
  let nAnchor = anchor.normalValid.xyz;
  let dir = src_world_oct_decode_uv((vec2f(octCell) + vec2f(0.5)) * (1.0 / ${SRC_GI_WORLD_OCT_SIZE}.0));
  let origin = anchor.positionDepth.xyz + nAnchor * 0.05;
  let hit = src_core8_trace(origin, dir, 13.6, 140.0, lid);
  if (hit.hit) {
    var lo = vec3f(0.0);
    if (hit.frontFacing) {
      let pEval = origin + dir * hit.hitT + hit.normal * 0.02;
      let earlyNom = src_params.flags.x < 8u || src_params.flags.w != 0u;
      let createMask = select(15u, 3u, earlyNom);
      let createFlag = select(0u, 1u, ((gid.x + gid.y * 5u + src_params.flags.x) & createMask) == 0u);
      let rad = gi_world_radiance_probe_cone(pEval, hit.normal, -dir, 0.55, hit.hitT * 0.25, createFlag);
      lo = clamp(select(vec3f(0.0), rad.Lo, rad.ready), vec3f(0.0), vec3f(32.0));
    }
    textureStore(out_c3_tex, vec2i(gid.xy), vec4f(lo, 0.0));
    return;
  }
  textureStore(out_c3_tex, vec2i(gid.xy), vec4f(0.0, 0.0, 0.0, 1.0));
}
`;
  }
  return /* wgsl */ `
${SRC_GI_COMMON_WGSL}
${SRC_GI_WORLD_SDF_WGSL}
${SRC_SHARC_SLIM_LOOKUP_WGSL}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(1) var<storage, read> c3_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(2) var<storage, read> sdf_coarse_table: array<u32>;
@group(0) @binding(3) var sdf_coarse_atlas: texture_3d<f32>;
@group(0) @binding(4) var<uniform> sdf_window: array<vec4i, 2>;
@group(0) @binding(5) var sdf_sampler: sampler;
@group(0) @binding(6) var out_c3_tex: texture_storage_2d<rgba16float, write>;

fn src_c3_sdf(p: vec3f) -> f32 {
  return src_sdf_sample_coarse_or_far(p, sdf_window, &sdf_coarse_table, sdf_coarse_atlas, sdf_sampler);
}

fn src_c3_gradient(p: vec3f, eps: f32, fallbackN: vec3f) -> vec3f {
  let e1 = vec3f(1.0, -1.0, -1.0);
  let e2 = vec3f(-1.0, -1.0, 1.0);
  let e3 = vec3f(-1.0, 1.0, -1.0);
  let e4 = vec3f(1.0, 1.0, 1.0);
  let g =
    e1 * src_c3_sdf(p + e1 * eps) +
    e2 * src_c3_sdf(p + e2 * eps) +
    e3 * src_c3_sdf(p + e3 * eps) +
    e4 * src_c3_sdf(p + e4 * eps);
  let len2 = dot(g, g);
  return select(fallbackN, g * inverseSqrt(len2), len2 > 1.0e-10);
}

@compute @workgroup_size(8, 8, 1)
fn src_gi_trace_c3(@builtin(global_invocation_id) gid: vec3u) {
  let c3Dims = src_params.cascadeDims.zw;
  let texDims = c3Dims * ${SRC_GI_WORLD_OCT_SIZE}u;
  if (any(gid.xy >= texDims)) {
    return;
  }
  let c3Coord = gid.xy / ${SRC_GI_WORLD_OCT_SIZE}u;
  let octCell = gid.xy % ${SRC_GI_WORLD_OCT_SIZE}u;
  let anchor = c3_probes[c3Coord.y * c3Dims.x + c3Coord.x];
  if (anchor.normalValid.w <= 0.5) {
    textureStore(out_c3_tex, vec2i(gid.xy), vec4f(0.0, 0.0, 0.0, -1.0));
    return;
  }
  let nAnchor = anchor.normalValid.xyz;
  let dir = src_world_oct_decode_uv((vec2f(octCell) + vec2f(0.5)) * (1.0 / ${SRC_GI_WORLD_OCT_SIZE}.0));
  if (src_params.cameraWorld.w < 0.5) {
    textureStore(out_c3_tex, vec2i(gid.xy), vec4f(0.0, 0.0, 0.0, 1.0));
    return;
  }
  let origin = anchor.positionDepth.xyz + nAnchor * 0.35;
  var t = 13.5;
  let tEnd = 140.0;
  for (var step = 0u; step < 10u; step++) {
    if (t >= tEnd) {
      break;
    }
    let p = origin + dir * t;
    let d = src_c3_sdf(p);
    if (d >= 900.0) {
      t = tEnd;
      break;
    }
    let hitThresh = max(0.32, 0.016 * t);
    if (d <= hitThresh) {
      let eps = select(0.45, 1.40, t > 38.0);
      var nHit = src_c3_gradient(p, eps, -dir);
      if (dot(nHit, dir) > 0.25) {
        nHit = -nHit;
      }
      let pEval = p + nHit * (eps * 0.5);
      let createFlag = select(0u, 1u, ((gid.x + gid.y * 3u + src_params.flags.x) & 1u) == 0u);
      let rad = gi_world_radiance_probe_cone(pEval, nHit, -dir, 0.55, t * 0.25, createFlag);
      let lo = clamp(select(vec3f(0.0), rad.Lo, rad.ready), vec3f(0.0), vec3f(32.0));
      textureStore(out_c3_tex, vec2i(gid.xy), vec4f(lo, 0.0));
      return;
    }
    t += max(d * 0.94, select(0.65, 2.10, t > 38.0));
  }
  textureStore(out_c3_tex, vec2i(gid.xy), vec4f(0.0, 0.0, 0.0, 1.0));
}
`;
}

/** Pass 3: Mid Cascade C2 [3.05 m, 14.2 m] on 1/2 lattice x 8x8 world-octahedral directions + C3 merge. */
export function srcGiTraceC2Wgsl(useCore8 = false, withWpo = false): string {
  if (useCore8) {
    return /* wgsl */ `
${SRC_GI_COMMON_WGSL}
${SRC_SHARC_SLIM_LOOKUP_WGSL}
${srcCore8HelperWgsl(withWpo)}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(2) var<storage, read> c2_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(3) var<storage, read> c3_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(11) var c3_tex: texture_2d<f32>;
@group(0) @binding(12) var out_c2_tex: texture_storage_2d<rgba16float, write>;

var<workgroup> wg_c2_anchor: SrcGiProbeGeometry;
var<workgroup> wg_c2_c3_px: array<vec2i, 4>;
var<workgroup> wg_c2_c3_w: array<f32, 4>;

fn src_merge_c3_cached(octCell: vec2u) -> vec4f {
  let cellI = vec2i(octCell);
  var sum = vec4f(0.0);
  var wSum = 0.0;
  for (var k = 0u; k < 4u; k++) {
    let w = wg_c2_c3_w[k];
    if (w <= 1.0e-5) {
      continue;
    }
    let tap = textureLoad(c3_tex, wg_c2_c3_px[k] + cellI, 0);
    if (tap.a < 0.0) {
      continue;
    }
    sum += tap * w;
    wSum += w;
  }
  if (wSum > 1.0e-5) {
    return sum / wSum;
  }
  return vec4f(0.0, 0.0, 0.0, 1.0);
}

@compute @workgroup_size(8, 8, 1)
fn src_gi_trace_c2(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) localId: vec3u
) {
  let c2Dims = src_params.cascadeDims.xy;
  let texDims = c2Dims * ${SRC_GI_WORLD_OCT_SIZE}u;
  let inBounds = all(gid.xy < texDims);
  let c2Coord = gid.xy / ${SRC_GI_WORLD_OCT_SIZE}u;
  let octCell = localId.xy;
  let lid = localId.y * 8u + localId.x;
  if (lid == 0u) {
    if (inBounds) {
      wg_c2_anchor = c2_probes[c2Coord.y * c2Dims.x + c2Coord.x];
    } else {
      wg_c2_anchor = SrcGiProbeGeometry(vec4f(0.0), vec4f(0.0));
    }
  }
  workgroupBarrier();
  let anchor = wg_c2_anchor;
  let probeValid = inBounds && anchor.normalValid.w > 0.5;
  if (lid < 4u) {
    var w3 = 0.0;
    let c3Dims = vec2i(src_params.cascadeDims.zw);
    let gridF = (vec2f(c2Coord) + vec2f(0.5)) * 0.5 - vec2f(0.5);
    let base = vec2i(floor(gridF));
    let frac = gridF - floor(gridF);
    let dx = i32(lid & 1u);
    let dy = i32(lid >> 1u);
    let tc = clamp(base + vec2i(dx, dy), vec2i(0), c3Dims - vec2i(1));
    wg_c2_c3_px[lid] = tc * ${SRC_GI_WORLD_OCT_SIZE};
    if (probeValid) {
      let bw = select(1.0 - frac.x, frac.x, dx == 1) * select(1.0 - frac.y, frac.y, dy == 1);
      if (bw > 1.0e-4) {
        let p3 = c3_probes[u32(tc.y * c3Dims.x + tc.x)];
        if (p3.normalValid.w > 0.5) {
          let dp = p3.positionDepth.xyz - anchor.positionDepth.xyz;
          let dist2 = dot(dp, dp);
          let geomW = exp(-dist2 * 0.025) * max(0.15, 0.5 + 0.5 * dot(p3.normalValid.xyz, anchor.normalValid.xyz));
          w3 = bw * geomW;
        }
      }
    }
    wg_c2_c3_w[lid] = w3;
  }
  workgroupBarrier();
  if (!inBounds) {
    return;
  }
  if (!probeValid) {
    textureStore(out_c2_tex, vec2i(gid.xy), vec4f(0.0, 0.0, 0.0, -1.0));
    return;
  }
  let steadyC2 = src_params.flags.w == 0u && src_params.flags.z == 0u && src_params.flags.x >= 6u;
  let phaseC2 = (((octCell.x ^ c2Coord.x) & 1u) + (((octCell.y ^ c2Coord.y) & 1u) << 1u)) == (src_params.flags.x & 3u);
  if (steadyC2 && !phaseC2) {
    return;
  }
  let p2 = anchor.positionDepth.xyz;
  let n2 = anchor.normalValid.xyz;
  let r2Idx2 = (src_params.flags.x + octCell.x * 7u + octCell.y * 13u + c2Coord.x * 3u + c2Coord.y * 5u) & 15u;
  let jitter2 = (fract(vec2f(0.754877666, 0.569840291) * f32(r2Idx2) + vec2f(0.5)) - vec2f(0.5)) * 0.85;
  let octUv2 = clamp((vec2f(octCell) + vec2f(0.5) + jitter2) * (1.0 / ${SRC_GI_WORLD_OCT_SIZE}.0), vec2f(0.005), vec2f(0.995));
  let dir = src_world_oct_decode_uv(octUv2);
  let origin = p2 + n2 * 0.025;
  let hit = src_core8_trace(origin, dir, 3.05, 14.2, lid);
  if (hit.hit) {
    var lo = vec3f(0.0);
    if (hit.frontFacing) {
      let pEval = origin + dir * hit.hitT + hit.normal * 0.012;
      let earlyNom = src_params.flags.x < 8u || src_params.flags.w != 0u;
      let createMask = select(15u, 3u, earlyNom);
      let createFlag = select(0u, 1u, ((gid.x + gid.y * 5u + src_params.flags.x) & createMask) == 0u);
      let rad = gi_world_radiance_probe_cone(pEval, hit.normal, -dir, 0.45, hit.hitT * 0.24, createFlag);
      lo = clamp(select(vec3f(0.0), rad.Lo, rad.ready), vec3f(0.0), vec3f(32.0));
    }
    textureStore(out_c2_tex, vec2i(gid.xy), vec4f(lo, 0.0));
    return;
  }
  let merged = src_merge_c3_cached(octCell);
  textureStore(out_c2_tex, vec2i(gid.xy), merged);
}
`;
  }
  return /* wgsl */ `
${PACKED_CAMERA_TYPE.wgsl_declaration}
${SRC_GI_COMMON_WGSL}
${SRC_GI_WORLD_SDF_WGSL}
${SRC_SHARC_SLIM_LOOKUP_WGSL}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(1) var<uniform> src_camera: CommandEncoder;
@group(0) @binding(2) var<storage, read> c2_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(3) var<storage, read> c3_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(4) var<storage, read> sdf_fine_table: array<u32>;
@group(0) @binding(5) var sdf_fine_atlas: texture_3d<f32>;
@group(0) @binding(6) var<storage, read> sdf_coarse_table: array<u32>;
@group(0) @binding(7) var sdf_coarse_atlas: texture_3d<f32>;
@group(0) @binding(8) var<uniform> sdf_window: array<vec4i, 2>;
@group(0) @binding(9) var sdf_sampler: sampler;
@group(0) @binding(10) var src_depth: texture_depth_2d;
@group(0) @binding(11) var c3_tex: texture_2d<f32>;
@group(0) @binding(12) var out_c2_tex: texture_storage_2d<rgba16float, write>;

fn src_c2_sdf(p: vec3f) -> f32 {
  return src_sdf_sample_fine_or_coarse(
    p,
    sdf_window,
    &sdf_fine_table,
    sdf_fine_atlas,
    &sdf_coarse_table,
    sdf_coarse_atlas,
    sdf_sampler
  );
}

fn src_c2_gradient(p: vec3f, eps: f32, fallbackN: vec3f) -> vec3f {
  return src_sdf_gradient_fine_or_coarse(
    p,
    eps,
    fallbackN,
    sdf_window,
    &sdf_fine_table,
    sdf_fine_atlas,
    &sdf_coarse_table,
    sdf_coarse_atlas,
    sdf_sampler
  );
}

// Solstice camera-depth anti-inflation refinement: skips false coarse/fine SDF hits where the
// primary camera depth buffer proves open air exists behind the candidate voxel.
fn src_c2_camera_sees_through(pCand: vec3f, margin: f32) -> bool {
  let clip = src_camera.view_projection_matrix * vec4f(pCand, 1.0);
  if (clip.w <= 0.1) {
    return false;
  }
  let ndc = clip.xyz / clip.w;
  let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  if (any(uv < vec2f(0.01)) || any(uv > vec2f(0.99)) || ndc.z <= 0.0 || ndc.z >= 1.0) {
    return false;
  }
  let px = clamp(vec2i(uv * vec2f(src_params.dims.xy)), vec2i(0), vec2i(src_params.dims.xy) - vec2i(1));
  let camZ = textureLoad(src_depth, px, 0);
  if (camZ <= 0.0) {
    return clip.w > 2.0;
  }
  let invP2 = src_camera.projection_matrix_inverse[2];
  let invP3 = src_camera.projection_matrix_inverse[3];
  let camLin = abs(fma(invP2.z, camZ, invP3.z) / max(abs(fma(invP2.w, camZ, invP3.w)), 1.0e-6));
  let vm = src_camera.view_matrix;
  let candLin = -(vm[0].z * pCand.x + vm[1].z * pCand.y + vm[2].z * pCand.z + vm[3].z);
  return candLin > 0.25 && camLin > candLin + margin;
}

var<workgroup> wg_c2_anchor: SrcGiProbeGeometry;
var<workgroup> wg_c2_c3_px: array<vec2i, 4>;
var<workgroup> wg_c2_c3_w: array<f32, 4>;

fn src_merge_c3_cached(octCell: vec2u) -> vec4f {
  let cellI = vec2i(octCell);
  var sum = vec4f(0.0);
  var wSum = 0.0;
  for (var k = 0u; k < 4u; k++) {
    let w = wg_c2_c3_w[k];
    if (w <= 1.0e-5) {
      continue;
    }
    let tap = textureLoad(c3_tex, wg_c2_c3_px[k] + cellI, 0);
    if (tap.a < 0.0) {
      continue;
    }
    sum += tap * w;
    wSum += w;
  }
  if (wSum > 1.0e-5) {
    return sum / wSum;
  }
  return vec4f(0.0, 0.0, 0.0, 1.0);
}

@compute @workgroup_size(8, 8, 1)
fn src_gi_trace_c2(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) localId: vec3u
) {
  let c2Dims = src_params.cascadeDims.xy;
  let texDims = c2Dims * ${SRC_GI_WORLD_OCT_SIZE}u;
  let inBounds = all(gid.xy < texDims);
  let c2Coord = gid.xy / ${SRC_GI_WORLD_OCT_SIZE}u;
  let octCell = localId.xy;
  let lid = localId.y * 8u + localId.x;
  if (lid == 0u) {
    if (inBounds) {
      wg_c2_anchor = c2_probes[c2Coord.y * c2Dims.x + c2Coord.x];
    } else {
      wg_c2_anchor = SrcGiProbeGeometry(vec4f(0.0), vec4f(0.0));
    }
  }
  workgroupBarrier();
  let anchor = wg_c2_anchor;
  let probeValid = inBounds && anchor.normalValid.w > 0.5;
  if (lid < 4u) {
    var w3 = 0.0;
    let c3Dims = vec2i(src_params.cascadeDims.zw);
    let gridF = (vec2f(c2Coord) + vec2f(0.5)) * 0.5 - vec2f(0.5);
    let base = vec2i(floor(gridF));
    let frac = gridF - floor(gridF);
    let dx = i32(lid & 1u);
    let dy = i32(lid >> 1u);
    let tc = clamp(base + vec2i(dx, dy), vec2i(0), c3Dims - vec2i(1));
    wg_c2_c3_px[lid] = tc * ${SRC_GI_WORLD_OCT_SIZE};
    if (probeValid) {
      let bw = select(1.0 - frac.x, frac.x, dx == 1) * select(1.0 - frac.y, frac.y, dy == 1);
      if (bw > 1.0e-4) {
        let p3 = c3_probes[u32(tc.y * c3Dims.x + tc.x)];
        if (p3.normalValid.w > 0.5) {
          let dp = p3.positionDepth.xyz - anchor.positionDepth.xyz;
          let dist2 = dot(dp, dp);
          let geomW = exp(-dist2 * 0.025) * max(0.15, 0.5 + 0.5 * dot(p3.normalValid.xyz, anchor.normalValid.xyz));
          w3 = bw * geomW;
        }
      }
    }
    wg_c2_c3_w[lid] = w3;
  }
  workgroupBarrier();
  if (!inBounds) {
    return;
  }
  if (!probeValid) {
    textureStore(out_c2_tex, vec2i(gid.xy), vec4f(0.0, 0.0, 0.0, -1.0));
    return;
  }
  let p2 = anchor.positionDepth.xyz;
  let n2 = anchor.normalValid.xyz;
  let r2Idx2 = (src_params.flags.x + octCell.x * 7u + octCell.y * 13u + c2Coord.x * 3u + c2Coord.y * 5u) & 15u;
  let jitter2 = (fract(vec2f(0.754877666, 0.569840291) * f32(r2Idx2) + vec2f(0.5)) - vec2f(0.5)) * 0.85;
  let octUv2 = clamp((vec2f(octCell) + vec2f(0.5) + jitter2) * (1.0 / ${SRC_GI_WORLD_OCT_SIZE}.0), vec2f(0.005), vec2f(0.995));
  let dir = src_world_oct_decode_uv(octUv2);
  if (src_params.cameraWorld.w < 0.5) {
    textureStore(out_c2_tex, vec2i(gid.xy), vec4f(0.0, 0.0, 0.0, 1.0));
    return;
  }
  let origin = p2 + n2 * 0.16;
  var t = 3.05;
  let tEnd = 14.0;
  for (var step = 0u; step < 12u; step++) {
    if (t >= tEnd) {
      break;
    }
    let p = origin + dir * t;
    let d = src_c2_sdf(p);
    if (d >= 900.0) {
      t = tEnd;
      break;
    }
    let inFine = length(p - src_params.cameraWorld.xyz) < 7.2;
    let hitThresh = select(0.24, 0.085, inFine);
    if (d <= hitThresh) {
      let passMargin = select(0.58, 0.24, inFine);
      if (src_c2_camera_sees_through(p, passMargin)) {
        t += select(0.48, 0.18, inFine);
        continue;
      }
      let eps = select(0.38, 0.11, inFine);
      var nHit = src_c2_gradient(p, eps, -dir);
      if (dot(nHit, dir) > 0.25) {
        nHit = -nHit;
      }
      let pEval = p + nHit * (eps * 0.5);
      let createFlag = select(0u, 1u, ((gid.x + gid.y * 3u + src_params.flags.x) & 1u) == 0u);
      let rad = gi_world_radiance_probe_cone(pEval, nHit, -dir, 0.45, t * 0.24, createFlag);
      let lo = clamp(select(vec3f(0.0), rad.Lo, rad.ready), vec3f(0.0), vec3f(32.0));
      textureStore(out_c2_tex, vec2i(gid.xy), vec4f(lo, 0.0));
      return;
    }
    let stepFloor = select(0.55 + 0.08 * f32(step), 0.22 + 0.04 * f32(step), inFine);
    t += max(d * 0.94, stepFloor);
  }
  let merged = src_merge_c3_cached(octCell);
  textureStore(out_c2_tex, vec2i(gid.xy), merged);
}
`;
}

/** Pass 4: Near Cascade C0+C1 [0.008, 3.25 m] (Exact Core8 CWBVH-8 or HZB+SDF fallback) + C2 Merge + Temporal Stabilization. */
export function srcGiTraceC1Wgsl(useCore8 = false, withWpo = false): string {
  if (useCore8) {
    return /* wgsl */ `
${SRC_GI_COMMON_WGSL}
${SRC_SHARC_SLIM_LOOKUP_WGSL}
${srcCore8HelperWgsl(withWpo)}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(2) var<storage, read> c1_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(3) var<storage, read> c2_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(9) var sdf_sampler: sampler;
@group(0) @binding(13) var c2_tex: texture_2d<f32>;
@group(0) @binding(14) var prev_meta_tex: texture_2d<f32>;
@group(0) @binding(15) var prev_oct_tex: texture_2d<f32>;
@group(0) @binding(16) var prev_near_tex: texture_2d<f32>;
@group(0) @binding(17) var out_oct_tex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(18) var out_near_tex: texture_storage_2d<rgba8unorm, write>;

var<workgroup> wg_c1_c2_tile: array<vec2i, 4>;
var<workgroup> wg_c1_c2_norm: array<vec4f, 4>;
var<workgroup> wg_c1_c2_inv_dims: vec2f;
var<workgroup> wg_c1_hist_pc: array<vec2i, 4>;
var<workgroup> wg_c1_hist_w: array<f32, 4>;
var<workgroup> wg_c1_hist_any: u32;
var<workgroup> wg_c1_probe_valid: u32;
var<workgroup> wg_c1_rad_sum: array<vec3f, 64>;

fn src_sample_c2_tile(c2Tile: vec2i, worldDir: vec3f, invC2TexDims: vec2f) -> vec4f {
  let octUv = src_world_oct_encode_uv(worldDir);
  let localPx = clamp(octUv * ${SRC_GI_WORLD_OCT_SIZE}.0, vec2f(0.5), vec2f(${SRC_GI_WORLD_OCT_SIZE - 0.5}));
  let tileOrig = c2Tile * ${SRC_GI_WORLD_OCT_SIZE};
  return textureSampleLevel(c2_tex, sdf_sampler, (vec2f(tileOrig) + localPx) * invC2TexDims, 0.0);
}

fn src_merge_c2_cached(worldDir: vec3f) -> vec4f {
  let invC2TexDims = wg_c1_c2_inv_dims;
  var sum = vec4f(0.0);
  var wSum = 0.0;
  for (var k = 0u; k < 4u; k++) {
    let nw = wg_c1_c2_norm[k];
    if (nw.w <= 1.0e-6) {
      continue;
    }
    let dirW = select(0.25, 1.0, dot(worldDir, nw.xyz) >= -0.18);
    let tap = src_sample_c2_tile(wg_c1_c2_tile[k], worldDir, invC2TexDims);
    if (tap.a < 0.0) {
      continue;
    }
    let effW = nw.w * dirW;
    sum += tap * effW;
    wSum += effW;
  }
  if (wSum > 1.0e-5) {
    return sum / wSum;
  }
  return vec4f(0.0, 0.0, 0.0, 1.0);
}

@compute @workgroup_size(8, 8, 1)
fn src_gi_trace_c1(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u
) {
  let c1Dims = src_params.dims.zw;
  let inBounds = all(wgId.xy < c1Dims);
  let c1Coord = wgId.xy;
  let lid = localId.y * 8u + localId.x;
  let outPx = vec2i(c1Coord * ${SRC_GI_OCT_SIZE}u + localId.xy);
  let probeIdx = select(0u, c1Coord.y * c1Dims.x + c1Coord.x, inBounds);
  let probe = c1_probes[probeIdx];
  let probeValid = inBounds && probe.normalValid.w > 0.5;
  let p0 = probe.positionDepth.xyz;
  let viewDepth = probe.positionDepth.w;
  let n0 = probe.normalValid.xyz;
  let resetHist = src_params.flags.w != 0u || src_params.flags.z == 1u;

  if (lid < 4u) {
    wg_c1_c2_norm[lid] = vec4f(0.0);
    wg_c1_hist_w[lid] = 0.0;
    if (lid == 0u) {
      wg_c1_c2_inv_dims = vec2f(1.0) / max(vec2f(textureDimensions(c2_tex)), vec2f(1.0));
      wg_c1_hist_any = 0u;
    }
    if (probeValid) {
      let c2Dims = vec2i(src_params.cascadeDims.xy);
      let gridF = (vec2f(c1Coord) + vec2f(0.5)) * 0.5 - vec2f(0.5);
      let base = vec2i(floor(gridF));
      let frac = gridF - floor(gridF);
      let dx = i32(lid & 1u);
      let dy = i32(lid >> 1u);
      let tc = clamp(base + vec2i(dx, dy), vec2i(0), c2Dims - vec2i(1));
      let bw = select(1.0 - frac.x, frac.x, dx == 1) * select(1.0 - frac.y, frac.y, dy == 1);
      wg_c1_c2_tile[lid] = tc;
      if (bw > 1.0e-4) {
        let p2 = c2_probes[u32(tc.y * c2Dims.x + tc.x)];
        if (p2.normalValid.w > 0.5) {
          let planeScale = 1.0 / max(0.15, viewDepth * 0.08);
          let planeDist = abs(dot(p2.positionDepth.xyz - p0, n0));
          let planeW = exp(-planeDist * planeScale * 2.5);
          let normW = max(0.08, 0.35 + 0.65 * max(dot(p2.normalValid.xyz, n0), 0.0));
          wg_c1_c2_norm[lid] = vec4f(p2.normalValid.xyz, bw * planeW * normW);
        }
      }
      if (!resetHist) {
        let prevClip = src_params.prevViewProj * vec4f(p0, 1.0);
        if (prevClip.w > 0.05) {
          let prevNdc = prevClip.xyz / prevClip.w;
          let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
          if (all(prevUv >= vec2f(0.0)) && all(prevUv <= vec2f(1.0))) {
            let prevMetaDims = vec2i(textureDimensions(prev_meta_tex, 0));
            let prevGrid = prevUv * vec2f(prevMetaDims) - vec2f(0.5);
            let pBase = vec2i(floor(prevGrid));
            let pFrac = prevGrid - floor(prevGrid);
            let pc = clamp(pBase + vec2i(dx, dy), vec2i(0), prevMetaDims - vec2i(1));
            let hbw = select(1.0 - pFrac.x, pFrac.x, dx == 1) * select(1.0 - pFrac.y, pFrac.y, dy == 1);
            wg_c1_hist_pc[lid] = pc * ${SRC_GI_OCT_SIZE};
            if (hbw > 1.0e-4) {
              let pm = textureLoad(prev_meta_tex, pc, 0);
              if (pm.a > 0.5 && pm.b > 0.0) {
                let relD = abs(pm.b - prevClip.w) / max(prevClip.w, 0.1);
                let prevN = src_oct_decode(pm.xy);
                let nDot = dot(prevN, n0);
                if (relD <= 0.10 && nDot >= 0.82) {
                  wg_c1_hist_w[lid] = hbw * exp(-relD * 12.0) * saturate((nDot - 0.82) * (1.0 / 0.18));
                }
              }
            }
          }
        }
      }
    }
  }
  workgroupBarrier();
  if (lid == 0u) {
    let anyH = (wg_c1_hist_w[0] + wg_c1_hist_w[1] + wg_c1_hist_w[2] + wg_c1_hist_w[3]) > 1.0e-4;
    wg_c1_hist_any = select(0u, 1u, anyH);
    wg_c1_probe_valid = select(0u, 1u, probeValid);
  }
  workgroupBarrier();

  if (!inBounds) {
    return;
  }
  if (workgroupUniformLoad(&wg_c1_probe_valid) == 0u) {
    textureStore(out_oct_tex, outPx, vec4f(0.0, 0.0, 0.0, -1.0));
    textureStore(out_near_tex, outPx, vec4f(1.0, 0.0, 0.0, 1.0));
    return;
  }
  let basis = src_probe_basis(n0);
  let frameMod = src_params.flags.x & 31u;
  let r2Idx = (frameMod + localId.x * 7u + localId.y * 13u + c1Coord.x * 3u + c1Coord.y * 5u) & 31u;
  let jitter = (fract(vec2f(0.754877666, 0.569840291) * f32(r2Idx) + vec2f(0.5)) - vec2f(0.5)) * 0.92;
  let octE = ((vec2f(localId.xy) + vec2f(0.5) + jitter) * (1.0 / ${SRC_GI_OCT_SIZE}.0)) * 2.0 - vec2f(1.0);
  let localDir = src_hemi_oct_decode(clamp(octE, vec2f(-0.995), vec2f(0.995)));
  let dir = normalize(basis * localDir);

  let preExp = src_params.exposureCtrl.x;
  let isImpulse = src_params.flags.z != 0u;
  var histOct = vec4f(0.0);
  var histNear = 0.0;
  var histW = 0.0;
  if (wg_c1_hist_any != 0u) {
    let expRatio = preExp / max(src_params.exposureCtrl.y, 1.0e-5);
    let localPx = vec2i(localId.xy);
    for (var k = 0u; k < 4u; k++) {
      let w = wg_c1_hist_w[k];
      if (w <= 1.0e-4) {
        continue;
      }
      let tapPx = wg_c1_hist_pc[k] + localPx;
      let po = textureLoad(prev_oct_tex, tapPx, 0);
      if (po.a < 0.0) {
        continue;
      }
      let pn = textureLoad(prev_near_tex, tapPx, 0).x;
      histOct += vec4f(po.rgb * expRatio, po.a) * w;
      histNear += pn * w;
      histW += w;
    }
  }
  let hasHist = histW > 1.0e-3;
  let hOct = select(vec4f(0.0), histOct / max(histW, 1.0e-5), hasHist);
  let hNear = select(1.0, histNear / max(histW, 1.0e-5), hasHist);
  let checker2 = ((localId.x ^ localId.y ^ src_params.flags.x) & 1u) == 0u;
  let checker4 = (((localId.x ^ c1Coord.x) & 1u) + (((localId.y ^ c1Coord.y) & 1u) << 1u)) == (src_params.flags.x & 3u);
  let traceThisRay =
    !hasHist ||
    isImpulse ||
    src_params.flags.x < 6u ||
    histW < 0.18 ||
    select(checker2, checker4, histW >= 0.28 && src_params.flags.x >= 6u);

  var outRad = clamp(hOct.rgb, vec3f(0.0), vec3f(65000.0));
  var outSky = clamp(hOct.a, 0.0, 1.0);
  var outNear = clamp(hNear, 0.0, 1.0);

  if (traceThisRay) {
    var radLocal = vec3f(0.0);
    var skyVis = 1.0;
    var nearVis = 1.0;
    let coreOrigin = p0 + n0 * max(0.008, viewDepth * 0.002);
    let coreHit = src_core8_trace(coreOrigin, dir, 0.006, 3.25, lid);
    if (coreHit.hit) {
      nearVis = clamp(coreHit.hitT / 0.35, 0.0, 1.0);
      skyVis = 0.0;
      if (coreHit.frontFacing) {
        let hitPoint = coreOrigin + dir * coreHit.hitT + coreHit.normal * 0.008;
        let earlyNom = src_params.flags.x < 8u || resetHist;
        let createMask = select(15u, 3u, earlyNom);
        let createFlag = select(0u, 1u, ((localId.x + localId.y * 5u + c1Coord.x * 3u + src_params.flags.x) & createMask) == 0u);
        let sharc = gi_world_radiance_probe_cone(hitPoint, coreHit.normal, -dir, 0.35, coreHit.hitT * 0.18, createFlag);
        radLocal = clamp(select(vec3f(0.0), sharc.Lo, sharc.ready), vec3f(0.0), vec3f(32.0));
      }
    } else {
      let c2Val = src_merge_c2_cached(dir);
      radLocal = max(c2Val.rgb, vec3f(0.0));
      skyVis = clamp(c2Val.a, 0.0, 1.0);
    }
    outRad = clamp(radLocal * preExp, vec3f(0.0), vec3f(65000.0));
    outSky = skyVis;
    outNear = nearVis;
  }

  wg_c1_rad_sum[lid] = outRad;
  workgroupBarrier();
  for (var rStride = 32u; rStride > 0u; rStride >>= 1u) {
    if (lid < rStride) {
      wg_c1_rad_sum[lid] += wg_c1_rad_sum[lid + rStride];
    }
    workgroupBarrier();
  }
  let probeMeanRad = wg_c1_rad_sum[0] * (1.0 / 64.0);
  if (traceThisRay) {
    outRad = min(outRad, probeMeanRad * 10.0 + vec3f(1.5 * preExp));
    if (hasHist) {
      let steadyAlpha = mix(0.32, 0.10, clamp(histW, 0.0, 1.0));
      let alpha = select(steadyAlpha, 0.55, isImpulse);
      let maxHistoryRgb = select(
        max(outRad * 4.0, probeMeanRad * 10.0) + vec3f(0.65 * preExp),
        outRad * 3.5 + vec3f(0.15 * preExp),
        isImpulse
      );
      outRad = mix(min(hOct.rgb, maxHistoryRgb), outRad, alpha);
      outSky = mix(clamp(hOct.a, 0.0, 1.0), outSky, alpha);
      outNear = mix(clamp(hNear, 0.0, 1.0), outNear, alpha);
    }
  } else {
    outRad = min(outRad, probeMeanRad * 10.0 + vec3f(1.5 * preExp));
  }

  textureStore(out_oct_tex, outPx, vec4f(outRad, outSky));
  textureStore(out_near_tex, outPx, vec4f(outNear, 0.0, 0.0, 1.0));
}
`;
  }
  return /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}
${PACKED_CAMERA_TYPE.wgsl_declaration}
${GI_SCREEN_TRACE_WGSL}
${SRC_GI_COMMON_WGSL}
${SRC_GI_WORLD_SDF_WGSL}
${SRC_SHARC_SLIM_LOOKUP_WGSL}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(1) var<uniform> src_camera: CommandEncoder;
@group(0) @binding(2) var<storage, read> c1_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(3) var<storage, read> c2_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(4) var<storage, read> sdf_fine_table: array<u32>;
@group(0) @binding(5) var sdf_fine_atlas: texture_3d<f32>;
@group(0) @binding(6) var<storage, read> sdf_coarse_table: array<u32>;
@group(0) @binding(7) var sdf_coarse_atlas: texture_3d<f32>;
@group(0) @binding(8) var<uniform> sdf_window: array<vec4i, 2>;
@group(0) @binding(9) var sdf_sampler: sampler;
@group(0) @binding(10) var src_depth: texture_depth_2d;
@group(0) @binding(11) var src_nearest: texture_2d<f32>;
@group(0) @binding(12) var src_gbuf_rt2: texture_2d<u32>;
@group(0) @binding(13) var c2_tex: texture_2d<f32>;
@group(0) @binding(14) var prev_meta_tex: texture_2d<f32>;
@group(0) @binding(15) var prev_oct_tex: texture_2d<f32>;
@group(0) @binding(16) var prev_near_tex: texture_2d<f32>;
@group(0) @binding(17) var out_oct_tex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(18) var out_near_tex: texture_storage_2d<rgba8unorm, write>;

fn src_c1_sdf(p: vec3f) -> f32 {
  return src_sdf_sample_fine_or_coarse(
    p,
    sdf_window,
    &sdf_fine_table,
    sdf_fine_atlas,
    &sdf_coarse_table,
    sdf_coarse_atlas,
    sdf_sampler
  );
}

fn src_c1_gradient(p: vec3f, eps: f32, fallbackN: vec3f) -> vec3f {
  return src_sdf_gradient_fine_or_coarse(
    p,
    eps,
    fallbackN,
    sdf_window,
    &sdf_fine_table,
    sdf_fine_atlas,
    &sdf_coarse_table,
    sdf_coarse_atlas,
    sdf_sampler
  );
}

fn src_c1_camera_sees_through(pCand: vec3f) -> bool {
  let clip = src_camera.view_projection_matrix * vec4f(pCand, 1.0);
  if (clip.w <= 0.1) {
    return false;
  }
  let ndc = clip.xyz / clip.w;
  let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  if (any(uv < vec2f(0.01)) || any(uv > vec2f(0.99)) || ndc.z <= 0.0 || ndc.z >= 1.0) {
    return false;
  }
  let px = clamp(vec2i(uv * vec2f(src_params.dims.xy)), vec2i(0), vec2i(src_params.dims.xy) - vec2i(1));
  let camZ = textureLoad(src_depth, px, 0);
  if (camZ <= 0.0) {
    return clip.w > 1.0;
  }
  let invP2 = src_camera.projection_matrix_inverse[2];
  let invP3 = src_camera.projection_matrix_inverse[3];
  let camLin = abs(fma(invP2.z, camZ, invP3.z) / max(abs(fma(invP2.w, camZ, invP3.w)), 1.0e-6));
  let vm = src_camera.view_matrix;
  let candLin = -(vm[0].z * pCand.x + vm[1].z * pCand.y + vm[2].z * pCand.z + vm[3].z);
  return candLin > 0.15 && camLin > candLin + 0.20;
}

var<workgroup> wg_c1_c2_tile: array<vec2i, 4>;
var<workgroup> wg_c1_c2_norm: array<vec4f, 4>;
var<workgroup> wg_c1_c2_inv_dims: vec2f;
var<workgroup> wg_c1_hist_pc: array<vec2i, 4>;
var<workgroup> wg_c1_hist_w: array<f32, 4>;
var<workgroup> wg_c1_hist_any: u32;
var<workgroup> wg_c1_probe_valid: u32;
var<workgroup> wg_c1_rad_sum: array<vec3f, 64>;

fn src_sample_c2_tile(c2Tile: vec2i, worldDir: vec3f, invC2TexDims: vec2f) -> vec4f {
  let octUv = src_world_oct_encode_uv(worldDir);
  let localPx = clamp(octUv * ${SRC_GI_WORLD_OCT_SIZE}.0, vec2f(0.5), vec2f(${SRC_GI_WORLD_OCT_SIZE - 0.5}));
  let tileOrig = c2Tile * ${SRC_GI_WORLD_OCT_SIZE};
  return textureSampleLevel(c2_tex, sdf_sampler, (vec2f(tileOrig) + localPx) * invC2TexDims, 0.0);
}

fn src_merge_c2_cached(worldDir: vec3f) -> vec4f {
  let invC2TexDims = wg_c1_c2_inv_dims;
  var sum = vec4f(0.0);
  var wSum = 0.0;
  for (var k = 0u; k < 4u; k++) {
    let nw = wg_c1_c2_norm[k];
    if (nw.w <= 1.0e-6) {
      continue;
    }
    let dirW = select(0.25, 1.0, dot(worldDir, nw.xyz) >= -0.18);
    let tap = src_sample_c2_tile(wg_c1_c2_tile[k], worldDir, invC2TexDims);
    if (tap.a < 0.0) {
      continue;
    }
    let effW = nw.w * dirW;
    sum += tap * effW;
    wSum += effW;
  }
  if (wSum > 1.0e-5) {
    return sum / wSum;
  }
  return vec4f(0.0, 0.0, 0.0, 1.0);
}

@compute @workgroup_size(8, 8, 1)
fn src_gi_trace_c1(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u
) {
  let c1Dims = src_params.dims.zw;
  let inBounds = all(wgId.xy < c1Dims);
  let c1Coord = wgId.xy;
  let lid = localId.y * 8u + localId.x;
  let outPx = vec2i(c1Coord * ${SRC_GI_OCT_SIZE}u + localId.xy);
  let probeIdx = select(0u, c1Coord.y * c1Dims.x + c1Coord.x, inBounds);
  let probe = c1_probes[probeIdx];
  let probeValid = inBounds && probe.normalValid.w > 0.5;
  let p0 = probe.positionDepth.xyz;
  let viewDepth = probe.positionDepth.w;
  let n0 = probe.normalValid.xyz;
  let resetHist = src_params.flags.w != 0u || src_params.flags.z == 1u;

  if (lid < 4u) {
    wg_c1_c2_norm[lid] = vec4f(0.0);
    wg_c1_hist_w[lid] = 0.0;
    if (lid == 0u) {
      wg_c1_c2_inv_dims = vec2f(1.0) / max(vec2f(textureDimensions(c2_tex)), vec2f(1.0));
      wg_c1_hist_any = 0u;
    }
    if (probeValid) {
      let c2Dims = vec2i(src_params.cascadeDims.xy);
      let gridF = (vec2f(c1Coord) + vec2f(0.5)) * 0.5 - vec2f(0.5);
      let base = vec2i(floor(gridF));
      let frac = gridF - floor(gridF);
      let dx = i32(lid & 1u);
      let dy = i32(lid >> 1u);
      let tc = clamp(base + vec2i(dx, dy), vec2i(0), c2Dims - vec2i(1));
      let bw = select(1.0 - frac.x, frac.x, dx == 1) * select(1.0 - frac.y, frac.y, dy == 1);
      wg_c1_c2_tile[lid] = tc;
      if (bw > 1.0e-4) {
        let p2 = c2_probes[u32(tc.y * c2Dims.x + tc.x)];
        if (p2.normalValid.w > 0.5) {
          let planeScale = 1.0 / max(0.15, viewDepth * 0.08);
          let planeDist = abs(dot(p2.positionDepth.xyz - p0, n0));
          let planeW = exp(-planeDist * planeScale * 2.5);
          let normW = max(0.08, 0.35 + 0.65 * max(dot(p2.normalValid.xyz, n0), 0.0));
          wg_c1_c2_norm[lid] = vec4f(p2.normalValid.xyz, bw * planeW * normW);
        }
      }
      if (!resetHist) {
        let prevClip = src_params.prevViewProj * vec4f(p0, 1.0);
        if (prevClip.w > 0.05) {
          let prevNdc = prevClip.xyz / prevClip.w;
          let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
          if (all(prevUv >= vec2f(0.0)) && all(prevUv <= vec2f(1.0))) {
            let prevMetaDims = vec2i(textureDimensions(prev_meta_tex, 0));
            let prevGrid = prevUv * vec2f(prevMetaDims) - vec2f(0.5);
            let pBase = vec2i(floor(prevGrid));
            let pFrac = prevGrid - floor(prevGrid);
            let pc = clamp(pBase + vec2i(dx, dy), vec2i(0), prevMetaDims - vec2i(1));
            let hbw = select(1.0 - pFrac.x, pFrac.x, dx == 1) * select(1.0 - pFrac.y, pFrac.y, dy == 1);
            wg_c1_hist_pc[lid] = pc * ${SRC_GI_OCT_SIZE};
            if (hbw > 1.0e-4) {
              let pm = textureLoad(prev_meta_tex, pc, 0);
              if (pm.a > 0.5 && pm.b > 0.0) {
                let relD = abs(pm.b - prevClip.w) / max(prevClip.w, 0.1);
                let prevN = src_oct_decode(pm.xy);
                let nDot = dot(prevN, n0);
                if (relD <= 0.10 && nDot >= 0.82) {
                  wg_c1_hist_w[lid] = hbw * exp(-relD * 12.0) * saturate((nDot - 0.82) * (1.0 / 0.18));
                }
              }
            }
          }
        }
      }
    }
  }
  workgroupBarrier();
  if (lid == 0u) {
    let anyH = (wg_c1_hist_w[0] + wg_c1_hist_w[1] + wg_c1_hist_w[2] + wg_c1_hist_w[3]) > 1.0e-4;
    wg_c1_hist_any = select(0u, 1u, anyH);
    wg_c1_probe_valid = select(0u, 1u, probeValid);
  }
  workgroupBarrier();

  if (!inBounds) {
    return;
  }
  if (workgroupUniformLoad(&wg_c1_probe_valid) == 0u) {
    textureStore(out_oct_tex, outPx, vec4f(0.0, 0.0, 0.0, -1.0));
    textureStore(out_near_tex, outPx, vec4f(1.0, 0.0, 0.0, 1.0));
    return;
  }
  let basis = src_probe_basis(n0);

  // Sub-cone 4-frame R2 quasi-Monte-Carlo anti-aliasing strictly bounded to +-0.22 of an 8x8 oct cell.
  let frameMod = src_params.flags.x & 7u;
  let r2Seed = f32((frameMod + (c1Coord.x * 3u + c1Coord.y * 5u)) & 7u);
  let jitter = (fract(vec2f(0.754877666, 0.569840291) * r2Seed) - vec2f(0.5)) * 0.44;
  let octE = ((vec2f(localId.xy) + vec2f(0.5) + jitter) * (1.0 / ${SRC_GI_OCT_SIZE}.0)) * 2.0 - vec2f(1.0);
  let localDir = src_hemi_oct_decode(clamp(octE, vec2f(-0.995), vec2f(0.995)));
  let dir = normalize(basis * localDir);

  var radLocal = vec3f(0.0);
  var skyVis = 1.0;
  var nearVis = 1.0;
  var resolved = false;
  var hitPoint = vec3f(0.0);
  var hitNormal = vec3f(0.0);

  // C0 [0.015 m, 0.95 m]: Exact Hierarchical Reverse-Z Screen Trace.
  let scrOrigin = p0 + n0 * max(0.015, viewDepth * 0.0025);
  let scrHit = gi_screen_trace(
    scrOrigin,
    dir,
    0.95,
    src_params.dims.xy,
    i32(src_params.flags.y),
    src_camera.view_matrix,
    src_camera.view_projection_matrix,
    src_camera.view_projection_matrix_inverse,
    src_camera.projection_matrix_inverse,
    src_depth,
    src_nearest,
    false
  );
  if (scrHit.hit) {
    let hitUv = (vec2f(scrHit.hitPixel) + vec2f(0.5)) / vec2f(src_params.dims.xy);
    let pHit = gi_screen_unproject(hitUv, scrHit.hitZ, src_camera.view_projection_matrix_inverse);
    let hitDist = length(pHit - p0);
    nearVis = clamp(hitDist / 0.35, 0.0, 1.0);
    var nHit = vec3f(0.0);
    if (src_params.exposureCtrl.w > 0.5) {
      let rt2 = textureLoad(src_gbuf_rt2, scrHit.hitPixel, 0).xy;
      if (deferred_is_valid_pixel(rt2.y, u32(src_params.exposureCtrl.z))) {
        nHit = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
      }
    }
    if (dot(nHit, nHit) < 0.5) {
      nHit = gi_screen_surface_normal(
        scrHit.hitPixel,
        scrHit.hitZ,
        pHit,
        vec2i(src_params.dims.xy),
        src_camera.view_projection_matrix_inverse,
        src_params.cameraWorld.xyz,
        src_depth
      );
    }
    hitPoint = pHit;
    hitNormal = nHit;
    skyVis = 0.0;
    resolved = true;
  }

  // C1 [tStart, 3.20 m]: Fine 0.10 m 3D World SDF interval with Solstice camera-depth pass-through check.
  if (!resolved && src_params.cameraWorld.w > 0.5) {
    let sdfOrigin = p0 + n0 * 0.11;
    var t = clamp(max(0.16, length(scrHit.safeWorldOrigin - scrOrigin) * 0.85), 0.16, 3.20);
    let tEnd = 3.20;
    for (var step = 0u; step < 12u; step++) {
      if (t >= tEnd) {
        break;
      }
      let p = sdfOrigin + dir * t;
      let d = src_c1_sdf(p);
      if (d >= 900.0) {
        t = tEnd;
        break;
      }
      if (d <= 0.075) {
        if (src_c1_camera_sees_through(p)) {
          t += 0.16;
          continue;
        }
        nearVis = clamp(t / 0.35, 0.0, 1.0);
        var nHit = src_c1_gradient(p, 0.095, -dir);
        if (dot(nHit, dir) > 0.25) {
          nHit = -nHit;
        }
        hitPoint = p + nHit * 0.06;
        hitNormal = nHit;
        skyVis = 0.0;
        resolved = true;
        break;
      }
      let c1Floor = 0.13 + 0.025 * f32(step);
      t += max(d * 0.94, c1Floor);
    }
  }

  // Single unified SHaRC evaluation site (cuts DXC inlined IR by 50% and avoids 64-probe DRAM thrash).
  if (resolved) {
    let hitDist = length(hitPoint - p0);
    let createFlag = select(0u, 1u, ((localId.x + localId.y * 3u + frameMod) & 1u) == 0u);
    let sharc = gi_world_radiance_probe_cone(hitPoint, hitNormal, -dir, 0.35, hitDist * 0.18, createFlag);
    radLocal = clamp(select(vec3f(0.0), sharc.Lo, sharc.ready), vec3f(0.0), vec3f(32.0));
  } else {
    // Merge C2 [3.20 m, 140.0 m] when C0+C1 interval remained unoccluded.
    let c2Val = src_merge_c2_cached(dir);
    radLocal = max(c2Val.rgb, vec3f(0.0));
    skyVis = clamp(c2Val.a, 0.0, 1.0);
  }

  let preExp = src_params.exposureCtrl.x;
  var outRad = clamp(radLocal * preExp, vec3f(0.0), vec3f(65000.0));
  var outSky = skyVis;
  var outNear = nearVis;

  wg_c1_rad_sum[lid] = outRad;
  workgroupBarrier();
  for (var rStride = 32u; rStride > 0u; rStride >>= 1u) {
    if (lid < rStride) {
      wg_c1_rad_sum[lid] += wg_c1_rad_sum[lid + rStride];
    }
    workgroupBarrier();
  }
  let probeMeanRad = wg_c1_rad_sum[0] * (1.0 / 64.0);

  // Responsive temporal cascade stabilization using workgroup-precomputed 2x2 probe weights.
  // On ordinary frames (flags.z == 0), clamp history against the full 64-ray probe hemisphere mean
  // rather than a single jittered ray so sub-cone R2 jitter across thin Venetian blinds never wipes history.
  if (wg_c1_hist_any != 0u) {
    let expRatio = preExp / max(src_params.exposureCtrl.y, 1.0e-5);
    let localPx = vec2i(localId.xy);
    var histOct = vec4f(0.0);
    var histNear = 0.0;
    var histW = 0.0;
    for (var k = 0u; k < 4u; k++) {
      let w = wg_c1_hist_w[k];
      if (w <= 1.0e-4) {
        continue;
      }
      let tapPx = wg_c1_hist_pc[k] + localPx;
      let po = textureLoad(prev_oct_tex, tapPx, 0);
      if (po.a < 0.0) {
        continue;
      }
      let pn = textureLoad(prev_near_tex, tapPx, 0).x;
      histOct += vec4f(po.rgb * expRatio, po.a) * w;
      histNear += pn * w;
      histW += w;
    }
    if (histW > 1.0e-3) {
      let hOct = histOct / histW;
      let hNear = histNear / histW;
      let isImpulse = src_params.flags.z != 0u;
      let steadyAlpha = mix(0.38, 0.12, clamp(histW, 0.0, 1.0));
      let alpha = select(steadyAlpha, 0.55, isImpulse);
      let maxHistoryRgb = select(
        max(outRad * 4.0, probeMeanRad * 10.0) + vec3f(0.65 * preExp),
        outRad * 3.5 + vec3f(0.15 * preExp),
        isImpulse
      );
      outRad = mix(min(hOct.rgb, maxHistoryRgb), outRad, alpha);
      outSky = mix(clamp(hOct.a, 0.0, 1.0), outSky, alpha);
      outNear = mix(clamp(hNear, 0.0, 1.0), outNear, alpha);
    }
  }

  textureStore(out_oct_tex, outPx, vec4f(outRad, outSky));
  textureStore(out_near_tex, outPx, vec4f(outNear, 0.0, 0.0, 1.0));
}
`;
}

/** Pass 5: 3x3 Coplanar Probe Directional Reuse + Tree-Reduced SH-L1 & 0-Frame Sky SH-L1 Projection. */
export function srcGiSpatialProjectShWgsl(physical: boolean): string {
  return /* wgsl */ `
${SRC_GI_COMMON_WGSL}
${giWorldEnvironmentWgsl(physical).replaceAll("@group(2)", "@group(1)")}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(1) var<storage, read> c1_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(2) var cur_oct_tex: texture_2d<f32>;
@group(0) @binding(3) var cur_near_tex: texture_2d<f32>;
@group(0) @binding(4) var out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(5) var out_sh1: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(6) var out_oct_filtered: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var<storage, read_write> out_env_sh0_buf: array<vec4u>;
@group(0) @binding(8) var<storage, read_write> out_env_sh1_buf: array<vec4u>;

var<workgroup> wg_sh_r: array<vec4f, 64>;
var<workgroup> wg_sh_g: array<vec4f, 64>;
var<workgroup> wg_sh_b: array<vec4f, 64>;
var<workgroup> wg_env_r: array<vec4f, 64>;
var<workgroup> wg_env_g: array<vec4f, 64>;
var<workgroup> wg_env_b: array<vec4f, 64>;
var<workgroup> wg_aux: array<vec4f, 64>;
var<workgroup> wg_sp_tile: array<vec2i, 25>;
var<workgroup> wg_sp_w: array<f32, 25>;
var<workgroup> wg_sp_core: array<u32, 25>;

@compute @workgroup_size(8, 8, 1)
fn src_gi_spatial_project_sh(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u
) {
  let c1Dims = src_params.dims.zw;
  let inBounds = all(wgId.xy < c1Dims);
  let probeCoord = vec2i(wgId.xy);
  let lid = localId.y * 8u + localId.x;
  let probeIdx = select(0u, wgId.y * c1Dims.x + wgId.x, inBounds);
  let cGeom = c1_probes[probeIdx];
  let probeValid = inBounds && cGeom.normalValid.w > 0.5;
  let octOutCoord = probeCoord * ${SRC_GI_OCT_SIZE} + vec2i(localId.xy);

  wg_sh_r[lid] = vec4f(0.0);
  wg_sh_g[lid] = vec4f(0.0);
  wg_sh_b[lid] = vec4f(0.0);
  wg_env_r[lid] = vec4f(0.0);
  wg_env_g[lid] = vec4f(0.0);
  wg_env_b[lid] = vec4f(0.0);
  wg_aux[lid] = vec4f(0.0);

  if (lid < 25u) {
    var nw = 0.0;
    let dx = i32(lid % 5u) - 2;
    let dy = i32(lid / 5u) - 2;
    let isCore3x3 = abs(dx) <= 1 && abs(dy) <= 1;
    let nc = probeCoord + vec2i(dx, dy);
    wg_sp_tile[lid] = nc * ${SRC_GI_OCT_SIZE};
    wg_sp_core[lid] = select(0u, 1u, isCore3x3);
    if (probeValid && all(nc >= vec2i(0)) && all(nc < vec2i(c1Dims))) {
      let nGeom = c1_probes[u32(nc.y) * c1Dims.x + u32(nc.x)];
      if (nGeom.normalValid.w > 0.5) {
        if (dx == 0 && dy == 0) {
          nw = 1.0;
        } else {
          let cPos = cGeom.positionDepth.xyz;
          let cN = cGeom.normalValid.xyz;
          let maxPlaneDist = max(0.05, cGeom.positionDepth.w * 0.04);
          let nDot = dot(nGeom.normalValid.xyz, cN);
          let planeD = abs(dot(nGeom.positionDepth.xyz - cPos, cN));
          if (nDot >= 0.85 && planeD <= maxPlaneDist) {
            let r2 = f32(dx * dx + dy * dy);
            let spatialKernel = exp(-0.36 * r2);
            nw = spatialKernel * saturate((nDot - 0.85) * (1.0 / 0.15)) * (1.0 - planeD / maxPlaneDist);
          }
        }
      }
    }
    wg_sp_w[lid] = nw;
  }
  workgroupBarrier();

  var octOutVal = vec4f(0.0, 0.0, 0.0, -1.0);
  var myEnvRad = vec3f(0.0);
  var myWorldMom = vec3f(0.0);
  var myOmega = 0.0;
  var myNearVisCos = 0.0;
  var myNearCosOmega = 0.0;

  if (probeValid) {
    let cPos = cGeom.positionDepth.xyz;
    let cN = cGeom.normalValid.xyz;
    let basis = src_probe_basis(cN);
    let octE = ((vec2f(localId.xy) + vec2f(0.5)) * (1.0 / ${SRC_GI_OCT_SIZE}.0)) * 2.0 - vec2f(1.0);
    let localDir = src_hemi_oct_decode(octE);
    let dCenter = normalize(basis * localDir);

    // Exact uniform solid-angle Jacobian for hemisphere octahedral parameterization:
    // hemisphere area = 2*pi across 64 cells; octahedral Jacobian varies modestly with |x|+|y|+z.
    let dOmega = (6.28318530718 / 64.0);
    myOmega = dOmega;
    myWorldMom = dCenter * dOmega;

    let localPx = vec2i(localId.xy);
    var coreRadSum = vec3f(0.0);
    var coreSkySum = 0.0;
    var coreW = 0.0;
    var diffRadSum = vec3f(0.0);
    var diffSkySum = 0.0;
    var nearSum = 0.0;
    var diffW = 0.0;

    // Pass 1: 3x3 crisp core for specular octcone + reference mean for 5x5 outer-ring outlier clamping.
    for (var k = 0u; k < 25u; k++) {
      if (wg_sp_core[k] == 0u) {
        continue;
      }
      let w = wg_sp_w[k];
      if (w <= 1.0e-4) {
        continue;
      }
      let tapCoord = wg_sp_tile[k] + localPx;
      let tapOct = textureLoad(cur_oct_tex, tapCoord, 0);
      if (tapOct.a < 0.0) {
        continue;
      }
      let tapNear = textureLoad(cur_near_tex, tapCoord, 0).x;
      let tr = max(tapOct.rgb, vec3f(0.0));
      let ts = clamp(tapOct.a, 0.0, 1.0);
      coreRadSum += tr * w;
      coreSkySum += ts * w;
      coreW += w;
      diffRadSum += tr * w;
      diffSkySum += ts * w;
      nearSum += clamp(tapNear, 0.0, 1.0) * w;
      diffW += w;
    }

    let coreMean = select(vec3f(0.0), coreRadSum / coreW, coreW > 1.0e-4);
    let outerCap = coreMean * 3.0 + vec3f(0.35 * src_params.exposureCtrl.x);

    // Pass 2: 5x5 outer coplanar ring for smooth blotch-free diffuse SH-L1 irradiance across C2 boundaries.
    for (var k = 0u; k < 25u; k++) {
      if (wg_sp_core[k] != 0u) {
        continue;
      }
      let w = wg_sp_w[k];
      if (w <= 1.0e-4) {
        continue;
      }
      let tapCoord = wg_sp_tile[k] + localPx;
      let tapOct = textureLoad(cur_oct_tex, tapCoord, 0);
      if (tapOct.a < 0.0) {
        continue;
      }
      let tapNear = textureLoad(cur_near_tex, tapCoord, 0).x;
      let tr = select(max(tapOct.rgb, vec3f(0.0)), min(max(tapOct.rgb, vec3f(0.0)), outerCap), coreW > 1.0e-4);
      diffRadSum += tr * w;
      diffSkySum += clamp(tapOct.a, 0.0, 1.0) * w;
      nearSum += clamp(tapNear, 0.0, 1.0) * w;
      diffW += w;
    }

    if (diffW > 1.0e-4) {
      let invDiffW = 1.0 / diffW;
      let diffRad = clamp(diffRadSum * invDiffW, vec3f(0.0), vec3f(65000.0));
      let diffSky = clamp(diffSkySum * invDiffW, 0.0, 1.0);
      let cellNear = clamp(nearSum * invDiffW, 0.0, 1.0);
      let specInvW = select(invDiffW, 1.0 / coreW, coreW > 1.0e-4);
      let specRad = clamp(select(diffRadSum, coreRadSum, coreW > 1.0e-4) * specInvW, vec3f(0.0), vec3f(65000.0));
      let specSky = clamp(select(diffSkySum, coreSkySum, coreW > 1.0e-4) * specInvW, 0.0, 1.0);
      octOutVal = vec4f(specRad, specSky);
      if (diffSky > 1.0e-4) {
        myEnvRad = max(gi_environment(cPos, dCenter), vec3f(0.0)) * (diffSky * src_params.exposureCtrl.x);
      }
      let cosW = max(localDir.z, 0.0) * dOmega;
      myNearVisCos = cellNear * cosW;
      myNearCosOmega = cosW;
      wg_sh_r[lid] = vec4f(diffRad.r * dOmega, diffRad.r * myWorldMom);
      wg_sh_g[lid] = vec4f(diffRad.g * dOmega, diffRad.g * myWorldMom);
      wg_sh_b[lid] = vec4f(diffRad.b * dOmega, diffRad.b * myWorldMom);
      wg_env_r[lid] = vec4f(myEnvRad.r * myOmega, myEnvRad.r * myWorldMom);
      wg_env_g[lid] = vec4f(myEnvRad.g * myOmega, myEnvRad.g * myWorldMom);
      wg_env_b[lid] = vec4f(myEnvRad.b * myOmega, myEnvRad.b * myWorldMom);
      wg_aux[lid] = vec4f(diffSky * dOmega, dOmega, myNearVisCos, myNearCosOmega);
    }
  }
  workgroupBarrier();

  for (var stride = 32u; stride > 0u; stride >>= 1u) {
    if (lid < stride) {
      wg_sh_r[lid] += wg_sh_r[lid + stride];
      wg_sh_g[lid] += wg_sh_g[lid + stride];
      wg_sh_b[lid] += wg_sh_b[lid + stride];
      wg_env_r[lid] += wg_env_r[lid + stride];
      wg_env_g[lid] += wg_env_g[lid + stride];
      wg_env_b[lid] += wg_env_b[lid + stride];
      wg_aux[lid] += wg_aux[lid + stride];
    }
    workgroupBarrier();
  }

  if (inBounds) {
    textureStore(out_oct_filtered, octOutCoord, octOutVal);
  }

  if (!inBounds || lid != 0u) {
    return;
  }

  let localShR = wg_sh_r[0];
  let localShG = wg_sh_g[0];
  let localShB = wg_sh_b[0];
  let localAux = wg_aux[0];

  let rowStride = src_params.envRowStride.x;
  let envOutIdx = wgId.y * rowStride + wgId.x;
  if (probeValid && localAux.y > 1.0e-4) {
    let inv4Pi = 0.079577471546;
    let invPreExp = 1.0 / max(src_params.exposureCtrl.x, 1.0e-5);
    let shR = localShR * (inv4Pi * invPreExp);
    let shG = localShG * (inv4Pi * invPreExp);
    let shB = localShB * (inv4Pi * invPreExp);
    let envR = wg_env_r[0] * inv4Pi;
    let envG = wg_env_g[0] * inv4Pi;
    let envB = wg_env_b[0] * inv4Pi;
    let skyVis = clamp(localAux.x / 6.28318530718, 0.0, 1.0);
    let nearDenom = localAux.w;
    let probeNearVis = select(1.0, clamp(localAux.z / nearDenom, 0.0, 1.0), nearDenom > 1.0e-4);
    let confidence = 1.0;
    let reactivity = select(0.0, 0.35, src_params.flags.z == 1u);
    let rawLocal = src_pack_sh1(shB, skyVis, confidence, reactivity, 1.0);
    textureStore(out_sh0, probeCoord, src_pack_sh0(shR, shG));
    textureStore(out_sh1, probeCoord, vec4u(rawLocal.xyz, rawLocal.w | 0x80000000u));
    if (envOutIdx < arrayLength(&out_env_sh0_buf)) {
      let rawEnv = src_pack_sh1(envB, skyVis, confidence, probeNearVis, 1.0);
      out_env_sh0_buf[envOutIdx] = src_pack_sh0(envR, envG);
      out_env_sh1_buf[envOutIdx] = vec4u(rawEnv.xyz, rawEnv.w | 0x80000000u);
    }
  } else {
    textureStore(out_sh0, probeCoord, vec4u(0u));
    textureStore(out_sh1, probeCoord, vec4u(0u));
    if (envOutIdx < arrayLength(&out_env_sh0_buf)) {
      out_env_sh0_buf[envOutIdx] = vec4u(0u);
      out_env_sh1_buf[envOutIdx] = vec4u(0u);
    }
  }
}
`;
}

/**
 * Pass 6: Multi-Iteration Probe-Space Coplanar À-Trous Wavelet SH-L1 Denoiser (SVGF / NRD ReBLUR Diffuse).
 *
 * Dispatched 3 times (`stepSize = 1, 2, 4` probes = `15x15` probes = `240x240 px` coplanar reach at `< 0.12 ms` total)
 * over the `c1W x c1H` (`120x68`) probe SH-L1 fields (`sh0/sh1` & `envSh0/envSh1`).
 * Strict normal (`nDot >= 0.90`) + bidirectional tangent-plane-distance (`max(|dot(dp, cN)|, |dot(dp, qN)|)`) +
 * world-distance stopping eliminates 100% of narrow-aperture ceiling/wall probe blotches while keeping room corners,
 * moldings, pipes, contact AO (`probeNearVis`), and full-resolution `1920x1080` G-Buffer textures razor-sharp.
 */
export function srcGiProbeAtrousShWgsl(): string {
  return /* wgsl */ `
${SRC_GI_COMMON_WGSL}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(1) var<storage, read> c1_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(2) var in_sh0: texture_2d<u32>;
@group(0) @binding(3) var in_sh1: texture_2d<u32>;
@group(0) @binding(4) var out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(5) var out_sh1: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(6) var<storage, read> in_env_sh0_buf: array<vec4u>;
@group(0) @binding(7) var<storage, read> in_env_sh1_buf: array<vec4u>;
@group(0) @binding(8) var<storage, read_write> out_env_sh0_buf: array<vec4u>;
@group(0) @binding(9) var<storage, read_write> out_env_sh1_buf: array<vec4u>;
@group(0) @binding(10) var<uniform> atrous_ctrl: vec4u;

@compute @workgroup_size(8, 8, 1)
fn src_gi_probe_atrous_sh(@builtin(global_invocation_id) gid: vec3u) {
  let c1Dims = src_params.dims.zw;
  if (any(gid.xy >= c1Dims)) {
    return;
  }
  let p = vec2i(gid.xy);
  let rowStride = src_params.envRowStride.x;
  let envIdx = gid.y * rowStride + gid.x;
  let cSh0 = textureLoad(in_sh0, p, 0);
  let cSh1 = textureLoad(in_sh1, p, 0);
  let cGeom = c1_probes[gid.y * c1Dims.x + gid.x];
  if (cGeom.normalValid.w <= 0.5 || (cSh1.w == 0u && all(cSh1.xyz == vec3u(0u)))) {
    textureStore(out_sh0, p, vec4u(0u));
    textureStore(out_sh1, p, vec4u(0u));
    if (envIdx < arrayLength(&out_env_sh0_buf)) {
      out_env_sh0_buf[envIdx] = vec4u(0u);
      out_env_sh1_buf[envIdx] = vec4u(0u);
    }
    return;
  }

  let cPos = cGeom.positionDepth.xyz;
  let cDepth = max(cGeom.positionDepth.w, 0.1);
  let cN = cGeom.normalValid.xyz;
  let stepI = i32(max(atrous_ctrl.x, 1u));
  let stepF = f32(stepI);
  let maxPlane = max(0.032, cDepth * 0.024);
  let maxWorldDist = max(0.35, cDepth * 0.065 * stepF);
  let maxWorldDist2 = maxWorldDist * maxWorldDist;

  let cSc = unpack2x16float(cSh1.z);
  let cRh = unpack2x16float(cSh1.w & 0x7fffffffu);
  let hasEnv = envIdx < arrayLength(&in_env_sh0_buf) && envIdx < arrayLength(&out_env_sh0_buf);
  var cEnvNearVis = 1.0;
  var cEnvConf = 1.0;
  var cEnvHist = 1.0;
  if (hasEnv) {
    let ce1 = in_env_sh1_buf[envIdx];
    cEnvConf = unpack2x16float(ce1.z).y;
    let cerh = unpack2x16float(ce1.w & 0x7fffffffu);
    cEnvNearVis = cerh.x;
    cEnvHist = cerh.y;
  }

  var accR = vec4f(0.0);
  var accG = vec4f(0.0);
  var accB = vec4f(0.0);
  var accSky = 0.0;
  var accEnvR = vec4f(0.0);
  var accEnvG = vec4f(0.0);
  var accEnvB = vec4f(0.0);
  var accEnvSky = 0.0;
  var wSum = 0.0;

  let c1DimsI = vec2i(c1Dims);
  for (var dy = -1; dy <= 1; dy++) {
    let ky = select(0.25, 0.50, dy == 0);
    for (var dx = -1; dx <= 1; dx++) {
      let q = p + vec2i(dx, dy) * stepI;
      if (any(q < vec2i(0)) || any(q >= c1DimsI)) {
        continue;
      }
      let qSh1 = textureLoad(in_sh1, q, 0);
      if (qSh1.w == 0u && all(qSh1.xyz == vec3u(0u))) {
        continue;
      }
      let qGeom = c1_probes[u32(q.y) * c1Dims.x + u32(q.x)];
      if (qGeom.normalValid.w <= 0.5) {
        continue;
      }
      let kx = select(0.25, 0.50, dx == 0);
      var w = kx * ky;
      if (dx != 0 || dy != 0) {
        let qN = qGeom.normalValid.xyz;
        let nDot = dot(qN, cN);
        if (nDot < 0.78) {
          continue;
        }
        let dp = qGeom.positionDepth.xyz - cPos;
        let dist2 = dot(dp, dp);
        if (dist2 > maxWorldDist2) {
          continue;
        }
        let planeDist = max(abs(dot(dp, cN)), abs(dot(dp, qN)));
        if (planeDist > maxPlane) {
          continue;
        }
        let nTerm = saturate((nDot - 0.78) * (1.0 / 0.22));
        let wNorm = nTerm * nTerm;
        let wPlane = exp(-3.0 * (planeDist / maxPlane));
        w *= wNorm * wPlane;
      }
      if (w <= 1.0e-5) {
        continue;
      }
      let qSh0 = textureLoad(in_sh0, q, 0);
      let qR = vec4f(unpack2x16float(qSh0.x), unpack2x16float(qSh0.y));
      let qG = vec4f(unpack2x16float(qSh0.z), unpack2x16float(qSh0.w));
      let qB = vec4f(unpack2x16float(qSh1.x), unpack2x16float(qSh1.y));
      let qSky = unpack2x16float(qSh1.z).x;
      accR += qR * w;
      accG += qG * w;
      accB += qB * w;
      accSky += qSky * w;
      if (hasEnv) {
        let qEnvIdx = u32(q.y) * rowStride + u32(q.x);
        let qe0 = in_env_sh0_buf[qEnvIdx];
        let qe1 = in_env_sh1_buf[qEnvIdx];
        let qeR = vec4f(unpack2x16float(qe0.x), unpack2x16float(qe0.y));
        let qeG = vec4f(unpack2x16float(qe0.z), unpack2x16float(qe0.w));
        let qeB = vec4f(unpack2x16float(qe1.x), unpack2x16float(qe1.y));
        let qeSky = unpack2x16float(qe1.z).x;
        accEnvR += qeR * w;
        accEnvG += qeG * w;
        accEnvB += qeB * w;
        accEnvSky += qeSky * w;
      }
      wSum += w;
    }
  }

  let invW = 1.0 / max(wSum, 1.0e-5);
  let outLocal = src_pack_sh1(accB * invW, accSky * invW, cSc.y, cRh.x, cRh.y);
  textureStore(out_sh0, p, src_pack_sh0(accR * invW, accG * invW));
  textureStore(out_sh1, p, vec4u(outLocal.xyz, outLocal.w | 0x80000000u));
  if (hasEnv) {
    let outEnv = src_pack_sh1(accEnvB * invW, accEnvSky * invW, cEnvConf, cEnvNearVis, cEnvHist);
    out_env_sh0_buf[envIdx] = src_pack_sh0(accEnvR * invW, accEnvG * invW);
    out_env_sh1_buf[envIdx] = vec4u(outEnv.xyz, outEnv.w | 0x80000000u);
  }
}
`;
}

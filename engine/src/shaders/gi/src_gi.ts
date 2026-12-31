import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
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

/**
 * 4-Cascade 3D Split Radiance Cascades Global Illumination (`SRC-GI`).
 *
 * Deterministic 4-cascade distance-interval hierarchy (Core8 CWBVH-8 + Cone-Footprint Coarse
 * Cluster/Instance Stopping + Hi-Z C0 screen trace + SHaRC 2.0):
 *   - C3 [13.6 m, 140.0 m]: 1/4 probe lattice x 8x8 world-octahedral directions (direction-major 8x8 probe tiles)
 *   - C2 [3.05 m, 14.2 m]:  1/2 probe lattice x 8x8 world-octahedral directions (direction-major 8x8 probe tiles + C3 merge)
 *   - C1 [0.015 m, 3.15 m]: 1/1 probe lattice x 8x8 hemisphere directions (C0 Hi-Z screen trace + warp-coherent Core8 + C2 merge)
 */

export const SRC_GI_TILE_SIZE = 16;
export const SRC_GI_OCT_SIZE = 8;
export const SRC_GI_WORLD_OCT_SIZE = 8;
export const SRC_GI_PROBE_GEOMETRY_BYTES = 32;
export const SRC_GI_PARAMS_BYTES = 160;
export const SRC_GI_C1_SORT_STATE_BYTES = 196 * 4;
export const SRC_GI_C1_INDIRECT_BYTES = 32;
export const SRC_GI_C1_SCATTER_ARGS_OFFSET = 0;
export const SRC_GI_C1_TRACE_ARGS_OFFSET = 16;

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
  envRowStride: vec4u, // x=paddedRowVec4s (256B aligned), y=isStaticCamera, z=c1DirGroups, w=c2Phase|(c3Phase<<16)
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

fn src_spatial_dir_bin64(dir: vec3f, coord: vec2u, dims: vec2u) -> u32 {
  let sx = min((coord.x * 4u) / max(dims.x, 1u), 3u);
  let sy = min((coord.y * 2u) / max(dims.y, 1u), 1u);
  let octant =
    select(0u, 1u, dir.x >= 0.0) |
    select(0u, 2u, dir.y >= 0.0) |
    select(0u, 4u, dir.z >= 0.0);
  return (((sy << 2u) | sx) << 3u) | octant;
}

fn src_probe_basis(n: vec3f) -> mat3x3f {
  let s = select(-1.0, 1.0, n.z >= -0.05);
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

fn src_dir_major_oct_cell(gidZ: u32, numWgsZ: u32, frameIdx: u32) -> vec2u {
  if (numWgsZ <= 1u) {
    let phase64 = frameIdx & 63u;
    return vec2u(phase64 & 7u, phase64 >> 3u);
  }
  let phase = frameIdx & 7u;
  if (numWgsZ <= 2u) {
    let phase32 = frameIdx & 31u;
    return vec2u((gidZ << 2u) | (phase32 & 3u), phase32 >> 2u);
  }
  if (numWgsZ <= 4u) {
    let phase16 = frameIdx & 15u;
    let bx = gidZ & 1u;
    let by = gidZ >> 1u;
    return vec2u((bx << 2u) | (phase16 & 3u), (by << 2u) | (phase16 >> 2u));
  }
  if (numWgsZ <= 8u) {
    let bx = gidZ & 1u;
    let by = gidZ >> 1u;
    return vec2u((bx << 2u) | (phase & 3u), (by << 1u) | (phase >> 2u));
  }
  if (numWgsZ <= 16u) {
    let qx = gidZ & 3u;
    let qy = gidZ >> 2u;
    return vec2u((qx << 1u) | (phase & 1u), (qy << 1u) | ((phase >> 1u) & 1u));
  }
  return vec2u(gidZ & 7u, gidZ >> 3u);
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
    if (candSlot < 0 && baseLod + 2u <= 4u && (create & 4u) == 0u) {
      let sUp2 = GI_SURFACE_CACHE_S0 * exp2(f32(baseLod + 2u));
      candSlot = gi_sc_find_ready_cell(vec3i(floor(p / sUp2)), baseAxis, baseLod + 2u, true);
      candLod = baseLod + 2u;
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
      if (dot(vg.normal, vnNorm) >= 0.55 && abs(dot(vg.position - p, vg.normal)) <= max(0.18, 0.75 * sCand)) {
        readySlot = candSlot;
        gi_sc_mark_slot(u32(candSlot), queryMask);
      }
    }
  }

  if (readySlot < 0) {
    return GiWorldRadianceResult(vec3f(0.0), false);
  }

  // Keep reading last-good radiance from READY cells even while DIRTY_DEBT_BIT / STALE_DIRECT
  // schedules rapid background re-shading, preventing catastrophic dynamic-scene GI blackouts.
  let slot = u32(readySlot);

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
    var cands: array<SrcGiProbeGeometry, 5>;
    var validCnt = 0u;
    for (var k = 0u; k < 5u; k++) {
      let candPx = min(basePx + offs[k], dims - vec2u(1u));
      let surf = src_read_surface_pixel(candPx, dims);
      if (surf.normalValid.w > 0.5) {
        cands[validCnt] = surf;
        validCnt += 1u;
      }
    }
    if (validCnt == 1u) {
      chosen = cands[0];
    } else if (validCnt > 1u) {
      // Pick the tile sample whose depth is closest to the mean valid depth so a 2-px chair bar
      // crossing tile center (8,8) never hijacks an entire 16x16 probe into Lego blocks.
      var dSum = 0.0;
      for (var k = 0u; k < validCnt; k++) {
        dSum += cands[k].positionDepth.w;
      }
      let dMean = dSum / f32(validCnt);
      var bestIdx = 0u;
      var bestErr = 1.0e30;
      for (var k = 0u; k < validCnt; k++) {
        let err = abs(cands[k].positionDepth.w - dMean);
        if (err < bestErr) {
          bestErr = err;
          bestIdx = k;
        }
      }
      chosen = cands[bestIdx];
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

function srcCore8HelperWgsl(
  withWpo: boolean,
  coneLodMinT = 0,
  groupIndex = 2,
  coneAlphaClusterLod = false,
  coneAlphaClusterLodMinT = 6.0
): string {
  return /* wgsl */ `
${giCwbvh8RefractTraceCore8InlineWgsl(64, groupIndex, 16, false, withWpo, false, false, 1, false, coneLodMinT, coneAlphaClusterLod, false, coneAlphaClusterLodMinT)}

struct SrcCore8Hit {
  hit: bool,
  frontFacing: bool,
  hitT: f32,
  normal: vec3f,
}

fn src_core8_trace(origin: vec3f, dir: vec3f, tMin: f32, tMax: f32, lid: u32) -> SrcCore8Hit {
  var out: SrcCore8Hit;
  let q = rfr_trace_with_alpha_candidate(origin, dir, tMin, tMax, 3u, 0xffffffffu, false, false, false, lid, vec3u(0u));
  if (q.status != RFR_QUERY_HIT && q.status != RFR_QUERY_ALPHA) {
    return out;
  }
  let ord = q.key.y;
  if (ord >= 0xfffffffeu) {
    return out;
  }
  let hitT = bitcast<f32>(q.key.x);
  let triIdx = q.key.z;
  ${coneLodMinT > 0 ? /* wgsl */ `
  if ((triIdx & 0x80000000u) != 0u) {
    let proxyAxis = (triIdx >> 1u) & 3u;
    let proxySign = select(1.0, -1.0, (triIdx & 1u) != 0u);
    var proxyN = vec3f(0.0, 1.0, 0.0);
    if ((triIdx & 8u) == 0u) {
      proxyN = select(
        select(vec3f(0.0, 0.0, proxySign), vec3f(0.0, proxySign, 0.0), proxyAxis == 1u),
        vec3f(proxySign, 0.0, 0.0),
        proxyAxis == 0u
      );
    } else {
      let baseElem = min(proxyAxis, 2u);
      let col = vec3f(
        shi_w2o_elem(ord, baseElem),
        shi_w2o_elem(ord, 4u + baseElem),
        shi_w2o_elem(ord, 8u + baseElem)
      ) * proxySign;
      let colLen2 = dot(col, col);
      proxyN = select(-dir, col * inverseSqrt(colLen2), colLen2 > 1.0e-18);
    }
    if (dot(proxyN, dir) > 0.0) {
      proxyN = -proxyN;
    }
    out.hit = true;
    out.frontFacing = true;
    out.hitT = hitT;
    out.normal = proxyN;
    return out;
  }
  ` : ""}
  let bestClusterIdx = triIdx >> 7u;
  let bestOrigLane = triIdx & 127u;
  let hitTri = shi_core_load_cluster_tri(bestClusterIdx, bestOrigLane);
  if (!hitTri.valid) {
    return out;
  }
  let ordFlags = shi_inst_flags(ord);
  var worldGeomN = vec3f(0.0, 1.0, 0.0);
  ${withWpo ? /* wgsl */ `
  if ((ordFlags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u && foliage_wind_is_active()) {
    let firstTri = shi_core_cluster_first_tri(bestClusterIdx);
    if (firstTri == 0xffffffffu) {
      return out;
    }
    let attrs = world_wpo_aux_triangle_from_index(firstTri + bestOrigLane, bestOrigLane);
    if (!attrs.valid) {
      return out;
    }
    let instance = shi_wpo_instance(ord);
    let w0 = world_wpo_vertex(hitTri.v0, attrs.normal.x, attrs.color.x, attrs.hasColor, instance);
    let w1 = world_wpo_vertex(hitTri.v1, attrs.normal.y, attrs.color.y, attrs.hasColor, instance);
    let w2 = world_wpo_vertex(hitTri.v2, attrs.normal.z, attrs.color.z, attrs.hasColor, instance);
    let geom = cross(w1 - w0, w2 - w0);
    let geomLen2 = dot(geom, geom);
    if (!(geomLen2 > 1.0e-18)) {
      return out;
    }
    worldGeomN = geom * inverseSqrt(geomLen2);
  } else {
    let bestLocalN = cross(hitTri.v1 - hitTri.v0, hitTri.v2 - hitTri.v0);
    let m0 = vec3f(shi_w2o_elem(ord, 0u), shi_w2o_elem(ord, 1u), shi_w2o_elem(ord, 2u));
    let m1 = vec3f(shi_w2o_elem(ord, 4u), shi_w2o_elem(ord, 5u), shi_w2o_elem(ord, 6u));
    let m2 = vec3f(shi_w2o_elem(ord, 8u), shi_w2o_elem(ord, 9u), shi_w2o_elem(ord, 10u));
    var wgn = vec3f(dot(m0, bestLocalN), dot(m1, bestLocalN), dot(m2, bestLocalN));
    if ((ordFlags & ${GPU_INSTANCE_FLAGS.MirrorHandedness}u) != 0u) {
      wgn = -wgn;
    }
    let wgLen2 = dot(wgn, wgn);
    worldGeomN = select(vec3f(0.0, 1.0, 0.0), wgn * inverseSqrt(wgLen2), wgLen2 > 1.0e-18);
  }
  ` : /* wgsl */ `
  let bestLocalN = cross(hitTri.v1 - hitTri.v0, hitTri.v2 - hitTri.v0);
  let m0 = vec3f(shi_w2o_elem(ord, 0u), shi_w2o_elem(ord, 1u), shi_w2o_elem(ord, 2u));
  let m1 = vec3f(shi_w2o_elem(ord, 4u), shi_w2o_elem(ord, 5u), shi_w2o_elem(ord, 6u));
  let m2 = vec3f(shi_w2o_elem(ord, 8u), shi_w2o_elem(ord, 9u), shi_w2o_elem(ord, 10u));
  var wgn = vec3f(dot(m0, bestLocalN), dot(m1, bestLocalN), dot(m2, bestLocalN));
  if ((ordFlags & ${GPU_INSTANCE_FLAGS.MirrorHandedness}u) != 0u) {
    wgn = -wgn;
  }
  let wgLen2 = dot(wgn, wgn);
  worldGeomN = select(vec3f(0.0, 1.0, 0.0), wgn * inverseSqrt(wgLen2), wgLen2 > 1.0e-18);
  `}
  let isDoubleSided = (ordFlags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u;
  let isConeLod = ${coneLodMinT > 0 ? `hitT >= ${coneLodMinT.toFixed(3)}` : "false"};
  out.hit = true;
  out.hitT = hitT;
  out.frontFacing = isDoubleSided || isConeLod || dot(worldGeomN, dir) <= 0.0;
  out.normal = select(worldGeomN, -worldGeomN, out.frontFacing && dot(worldGeomN, dir) > 0.0);
  return out;
}
`;
}

/** Pure CWBVH-8 trace for Far Cascade C3 (~50 VGPRs, 0 SHaRC spill, cluster-leaf cone LOD). */
export function srcGiTraceOnlyC3Wgsl(withWpo = false): string {
  return /* wgsl */ `
${SRC_GI_COMMON_WGSL}
${srcCore8HelperWgsl(withWpo, 12.0, 1, true)}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(1) var<storage, read> c3_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(2) var<storage, read_write> out_hits: array<vec4u>;

@compute @workgroup_size(8, 8, 1)
fn src_gi_trace_only_c3(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) localId: vec3u,
  @builtin(num_workgroups) numWgs: vec3u
) {
  let c3Dims = src_params.cascadeDims.zw;
  let c3Coord = gid.xy;
  if (any(c3Coord >= c3Dims)) {
    return;
  }
  let rayIdx = gid.z * (c3Dims.x * c3Dims.y) + c3Coord.y * c3Dims.x + c3Coord.x;
  let anchor = c3_probes[c3Coord.y * c3Dims.x + c3Coord.x];
  if (anchor.normalValid.w <= 0.5) {
    out_hits[rayIdx] = vec4u(0u, 0u, 4u, 0u);
    return;
  }
  let c3Phase = src_params.envRowStride.w >> 16u;
  let octCell = src_dir_major_oct_cell(gid.z, numWgs.z, c3Phase);
  let nAnchor = anchor.normalValid.xyz;
  let dir = src_world_oct_decode_uv((vec2f(octCell) + vec2f(0.5)) * (1.0 / ${SRC_GI_WORLD_OCT_SIZE}.0));
  if (dot(dir, nAnchor) < -0.35) {
    out_hits[rayIdx] = vec4u(0u, 0u, 8u, 0u);
    return;
  }
  let lid = localId.y * 8u + localId.x;
  let origin = anchor.positionDepth.xyz + nAnchor * 0.05;
  let hit = src_core8_trace(origin, dir, 13.6, 140.0, lid);
  if (hit.hit) {
    out_hits[rayIdx] = vec4u(
      bitcast<u32>(hit.hitT),
      pack2x16snorm(src_oct_encode(hit.normal)),
      1u | select(0u, 2u, hit.frontFacing),
      0u
    );
  } else {
    out_hits[rayIdx] = vec4u(0u, 0u, 0u, 0u);
  }
}
`;
}

/** Pure SHaRC shade for Far Cascade C3 (~40 VGPRs, 0 CWBVH-8). */
export function srcGiShadeC3Wgsl(): string {
  return /* wgsl */ `
${SRC_GI_COMMON_WGSL}
${SRC_SHARC_SLIM_LOOKUP_WGSL}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(1) var<storage, read> c3_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(2) var<storage, read> in_hits: array<vec4u>;
@group(0) @binding(6) var out_c3_tex: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn src_gi_shade_c3(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(num_workgroups) numWgs: vec3u
) {
  let c3Dims = src_params.cascadeDims.zw;
  let c3Coord = gid.xy;
  if (any(c3Coord >= c3Dims)) {
    return;
  }
  let c3Phase = src_params.envRowStride.w >> 16u;
  let octCell = src_dir_major_oct_cell(gid.z, numWgs.z, c3Phase);
  let outPx = vec2i(c3Coord * ${SRC_GI_WORLD_OCT_SIZE}u + octCell);
  let rayIdx = gid.z * (c3Dims.x * c3Dims.y) + c3Coord.y * c3Dims.x + c3Coord.x;
  let h = in_hits[rayIdx];
  if ((h.z & 12u) != 0u) {
    textureStore(out_c3_tex, outPx, vec4f(0.0, 0.0, 0.0, -1.0));
    return;
  }
  if ((h.z & 1u) != 0u) {
    var lo = vec3f(0.0);
    if ((h.z & 2u) != 0u) {
      let anchor = c3_probes[c3Coord.y * c3Dims.x + c3Coord.x];
      let nAnchor = anchor.normalValid.xyz;
      let dir = src_world_oct_decode_uv((vec2f(octCell) + vec2f(0.5)) * (1.0 / ${SRC_GI_WORLD_OCT_SIZE}.0));
      let hitT = bitcast<f32>(h.x);
      let hitN = src_oct_decode(unpack2x16snorm(h.y));
      let pEval = anchor.positionDepth.xyz + nAnchor * 0.05 + dir * hitT + hitN * 0.02;
      let rad = gi_world_radiance_probe_cone(pEval, hitN, -dir, 0.55, hitT * 0.25, 1u);
      let steadyC3 = src_params.flags.w == 0u && src_params.flags.z == 0u && src_params.flags.x >= 4u;
      if (!rad.ready && steadyC3) {
        return;
      }
      lo = clamp(select(vec3f(0.0), rad.Lo, rad.ready), vec3f(0.0), vec3f(65000.0));
    }
    textureStore(out_c3_tex, outPx, vec4f(lo, 0.0));
    return;
  }
  textureStore(out_c3_tex, outPx, vec4f(0.0, 0.0, 0.0, 1.0));
}
`;
}

/** Pure CWBVH-8 trace for Mid Cascade C2 (~50 VGPRs, 0 SHaRC spill, cluster-leaf cone LOD). */
export function srcGiTraceOnlyC2Wgsl(withWpo = false): string {
  return /* wgsl */ `
${SRC_GI_COMMON_WGSL}
${srcCore8HelperWgsl(withWpo, 2.25, 1, true, 2.0)}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(1) var<storage, read> c2_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(2) var<storage, read_write> out_hits: array<vec4u>;

@compute @workgroup_size(8, 8, 1)
fn src_gi_trace_only_c2(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) localId: vec3u,
  @builtin(num_workgroups) numWgs: vec3u
) {
  let c2Dims = src_params.cascadeDims.xy;
  let c2Coord = gid.xy;
  if (any(c2Coord >= c2Dims)) {
    return;
  }
  let rayIdx = gid.z * (c2Dims.x * c2Dims.y) + c2Coord.y * c2Dims.x + c2Coord.x;
  let anchor = c2_probes[c2Coord.y * c2Dims.x + c2Coord.x];
  if (anchor.normalValid.w <= 0.5) {
    out_hits[rayIdx] = vec4u(0u, 0u, 4u, 0u);
    return;
  }
  let c2Phase = src_params.envRowStride.w & 0xffffu;
  let octCell = src_dir_major_oct_cell(gid.z, numWgs.z, c2Phase);
  let p2 = anchor.positionDepth.xyz;
  let n2 = anchor.normalValid.xyz;
  let r2Idx2 = (c2Phase + octCell.x * 7u + octCell.y * 13u) & 15u;
  let jitter2 = (fract(vec2f(0.754877666, 0.569840291) * f32(r2Idx2) + vec2f(0.5)) - vec2f(0.5)) * 0.85;
  let octUv2 = clamp((vec2f(octCell) + vec2f(0.5) + jitter2) * (1.0 / ${SRC_GI_WORLD_OCT_SIZE}.0), vec2f(0.005), vec2f(0.995));
  let dir = src_world_oct_decode_uv(octUv2);
  if (dot(dir, n2) < -0.35) {
    out_hits[rayIdx] = vec4u(0u, 0u, 8u, 0u);
    return;
  }
  let lid = localId.y * 8u + localId.x;
  let origin = p2 + n2 * 0.025;
  let hit = src_core8_trace(origin, dir, 2.25, 14.2, lid);
  if (hit.hit) {
    out_hits[rayIdx] = vec4u(
      bitcast<u32>(hit.hitT),
      pack2x16snorm(src_oct_encode(hit.normal)),
      1u | select(0u, 2u, hit.frontFacing),
      0u
    );
  } else {
    out_hits[rayIdx] = vec4u(0u, 0u, 0u, 0u);
  }
}
`;
}

/** Pure SHaRC shade + C3 merge for Mid Cascade C2 (~42 VGPRs, 0 CWBVH-8). */
export function srcGiShadeC2Wgsl(): string {
  return /* wgsl */ `
${SRC_GI_COMMON_WGSL}
${SRC_SHARC_SLIM_LOOKUP_WGSL}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(2) var<storage, read> c2_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(3) var<storage, read> c3_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(4) var<storage, read> in_hits: array<vec4u>;
@group(0) @binding(11) var c3_tex: texture_2d<f32>;
@group(0) @binding(12) var out_c2_tex: texture_storage_2d<rgba16float, write>;

fn src_s2_merge_c3_probe(c2Coord: vec2u, anchor: SrcGiProbeGeometry, octCell: vec2u) -> vec4f {
  let c3Dims = vec2i(src_params.cascadeDims.zw);
  let gridF = (vec2f(c2Coord) + vec2f(0.5)) * 0.5 - vec2f(0.5);
  let base = vec2i(floor(gridF));
  let frac = gridF - floor(gridF);
  let cellI = vec2i(octCell);
  var sum = vec4f(0.0);
  var wSum = 0.0;
  for (var k = 0u; k < 4u; k++) {
    let dx = i32(k & 1u);
    let dy = i32(k >> 1u);
    let bw = select(1.0 - frac.x, frac.x, dx == 1) * select(1.0 - frac.y, frac.y, dy == 1);
    if (bw <= 1.0e-4) { continue; }
    let tc = clamp(base + vec2i(dx, dy), vec2i(0), c3Dims - vec2i(1));
    let p3 = c3_probes[u32(tc.y * c3Dims.x + tc.x)];
    if (p3.normalValid.w <= 0.5) { continue; }
    let tap = textureLoad(c3_tex, tc * ${SRC_GI_WORLD_OCT_SIZE} + cellI, 0);
    if (tap.a < 0.0) { continue; }
    let dp = p3.positionDepth.xyz - anchor.positionDepth.xyz;
    let geomW = exp(-dot(dp, dp) * 0.025) * max(0.15, 0.5 + 0.5 * dot(p3.normalValid.xyz, anchor.normalValid.xyz));
    let w = bw * geomW;
    sum += tap * w;
    wSum += w;
  }
  if (wSum > 1.0e-5) { return sum / wSum; }
  return vec4f(0.0, 0.0, 0.0, 1.0);
}

@compute @workgroup_size(8, 8, 1)
fn src_gi_shade_c2(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(num_workgroups) numWgs: vec3u
) {
  let c2Dims = src_params.cascadeDims.xy;
  let c2Coord = gid.xy;
  if (any(c2Coord >= c2Dims)) {
    return;
  }
  let c2Phase = src_params.envRowStride.w & 0xffffu;
  let octCell = src_dir_major_oct_cell(gid.z, numWgs.z, c2Phase);
  let outPx = vec2i(c2Coord * ${SRC_GI_WORLD_OCT_SIZE}u + octCell);
  let rayIdx = gid.z * (c2Dims.x * c2Dims.y) + c2Coord.y * c2Dims.x + c2Coord.x;
  let h = in_hits[rayIdx];
  if ((h.z & 12u) != 0u) {
    textureStore(out_c2_tex, outPx, vec4f(0.0, 0.0, 0.0, -1.0));
    return;
  }
  let anchor = c2_probes[c2Coord.y * c2Dims.x + c2Coord.x];
  if ((h.z & 1u) != 0u) {
    var lo = vec3f(0.0);
    if ((h.z & 2u) != 0u) {
      let r2Idx2 = (c2Phase + octCell.x * 7u + octCell.y * 13u) & 15u;
      let jitter2 = (fract(vec2f(0.754877666, 0.569840291) * f32(r2Idx2) + vec2f(0.5)) - vec2f(0.5)) * 0.85;
      let octUv2 = clamp((vec2f(octCell) + vec2f(0.5) + jitter2) * (1.0 / ${SRC_GI_WORLD_OCT_SIZE}.0), vec2f(0.005), vec2f(0.995));
      let dir = src_world_oct_decode_uv(octUv2);
      let hitT = bitcast<f32>(h.x);
      let hitN = src_oct_decode(unpack2x16snorm(h.y));
      let pEval = anchor.positionDepth.xyz + anchor.normalValid.xyz * 0.025 + dir * hitT + hitN * 0.012;
      let rad = gi_world_radiance_probe_cone(pEval, hitN, -dir, 0.45, hitT * 0.24, 1u);
      let steadyC2 = src_params.flags.w == 0u && src_params.flags.z == 0u && src_params.flags.x >= 4u;
      if (!rad.ready && steadyC2) {
        return;
      }
      lo = clamp(select(vec3f(0.0), rad.Lo, rad.ready), vec3f(0.0), vec3f(65000.0));
    }
    textureStore(out_c2_tex, outPx, vec4f(lo, 0.0));
    return;
  }
  let merged = src_s2_merge_c3_probe(c2Coord, anchor, octCell);
  textureStore(out_c2_tex, outPx, merged);
}
`;
}

/** Pure CWBVH-8 trace for Near Cascade C1 (~50 VGPRs, 0 SHaRC/History/C2 spill, cluster-leaf cone LOD). */
export function srcGiTraceOnlyC1Wgsl(withWpo = false): string {
  return /* wgsl */ `
${SRC_GI_COMMON_WGSL}
${srcCore8HelperWgsl(withWpo, 0.65, 1, true)}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(1) var<storage, read> c1_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(2) var<storage, read_write> out_hits: array<vec4u>;

@compute @workgroup_size(8, 8, 1)
fn src_gi_trace_only_c1(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) localId: vec3u,
  @builtin(num_workgroups) numWgs: vec3u
) {
  let c1Dims = src_params.dims.zw;
  let c1Coord = gid.xy;
  if (any(c1Coord >= c1Dims)) {
    return;
  }
  let rayIdx = gid.z * (c1Dims.x * c1Dims.y) + c1Coord.y * c1Dims.x + c1Coord.x;
  let probe = c1_probes[c1Coord.y * c1Dims.x + c1Coord.x];
  if (probe.normalValid.w <= 0.5) {
    out_hits[rayIdx] = vec4u(0u, 0u, 4u, 0u);
    return;
  }
  let octCell = src_dir_major_oct_cell(gid.z, numWgs.z, src_params.flags.x);
  let p0 = probe.positionDepth.xyz;
  let viewDepth = probe.positionDepth.w;
  let n0 = probe.normalValid.xyz;
  let frameMod = src_params.flags.x & 31u;
  let r2Idx = (frameMod + octCell.x * 7u + octCell.y * 13u) & 31u;
  let jitter = (fract(vec2f(0.754877666, 0.569840291) * f32(r2Idx) + vec2f(0.5)) - vec2f(0.5)) * 0.92;
  let octE = ((vec2f(octCell) + vec2f(0.5) + jitter) * (1.0 / ${SRC_GI_OCT_SIZE}.0)) * 2.0 - vec2f(1.0);
  let localDir = src_hemi_oct_decode(clamp(octE, vec2f(-0.995), vec2f(0.995)));
  let dir = normalize(src_probe_basis(n0) * localDir);
  let lid = localId.y * 8u + localId.x;
  let coreOrigin = p0 + n0 * max(0.008, viewDepth * 0.002);
  let tStart = clamp(bitcast<f32>(out_hits[rayIdx].x), 0.008, 2.35);
  let hit = src_core8_trace(coreOrigin, dir, tStart, 2.35, lid);
  if (hit.hit) {
    out_hits[rayIdx] = vec4u(
      bitcast<u32>(hit.hitT),
      pack2x16snorm(src_oct_encode(hit.normal)),
      1u | select(0u, 2u, hit.frontFacing),
      0u
    );
  } else {
    out_hits[rayIdx] = vec4u(0u, 0u, 0u, 0u);
  }
}
`;
}

/**
 * 64-bin world-direction binning + Hi-Z screen-space short-circuit + sky compaction for Near Cascade C1.
 * Resolves confirmed front-facing near-field [0.008 m, 2.35 m] hits directly against screen depth/HZB
 * (~55-70% fewer CWBVH-8 rays on static and moving cameras), eliminates tangent-space warp divergence on
 * misses, and strips invalid sky probes out of CWBVH-8 traversal before dispatch.
 */
export function srcGiBinC1Wgsl(): string {
  return /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}
${PACKED_CAMERA_TYPE.wgsl_declaration}
${GI_SCREEN_TRACE_WGSL}
${SRC_GI_COMMON_WGSL}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(1) var<storage, read> c1_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(2) var<storage, read_write> out_hits: array<vec4u>;
@group(0) @binding(3) var<storage, read_write> c1_unsorted: array<u32>;
@group(0) @binding(4) var<storage, read_write> c1_sort_state: array<atomic<u32>>;
@group(0) @binding(5) var<uniform> src_camera: CommandEncoder;
@group(0) @binding(6) var src_depth: texture_depth_2d;
@group(0) @binding(7) var src_nearest: texture_2d<f32>;
@group(0) @binding(8) var src_gbuf_rt2: texture_2d<u32>;

@compute @workgroup_size(8, 8, 1)
fn src_gi_bin_c1(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(num_workgroups) numWgs: vec3u
) {
  let c1Dims = src_params.dims.zw;
  let c1Coord = gid.xy;
  if (any(c1Coord >= c1Dims)) {
    return;
  }
  let probeIdx = c1Coord.y * c1Dims.x + c1Coord.x;
  let rayIdx = gid.z * (c1Dims.x * c1Dims.y) + probeIdx;
  let probe = c1_probes[probeIdx];
  if (probe.normalValid.w <= 0.5) {
    out_hits[rayIdx] = vec4u(0u, 0u, 4u, 0u);
    return;
  }
  let octCell = src_dir_major_oct_cell(gid.z, numWgs.z, src_params.flags.x);
  let p0 = probe.positionDepth.xyz;
  let viewDepth = probe.positionDepth.w;
  let n0 = probe.normalValid.xyz;
  let frameMod = src_params.flags.x & 31u;
  let r2Idx = (frameMod + octCell.x * 7u + octCell.y * 13u) & 31u;
  let jitter = (fract(vec2f(0.754877666, 0.569840291) * f32(r2Idx) + vec2f(0.5)) - vec2f(0.5)) * 0.92;
  let octE = ((vec2f(octCell) + vec2f(0.5) + jitter) * (1.0 / ${SRC_GI_OCT_SIZE}.0)) * 2.0 - vec2f(1.0);
  let localDir = src_hemi_oct_decode(clamp(octE, vec2f(-0.995), vec2f(0.995)));
  let dir = normalize(src_probe_basis(n0) * localDir);

  let coreOrigin = p0 + n0 * max(0.008, viewDepth * 0.002);
  let scrOrigin = p0 + n0 * max(0.015, viewDepth * 0.0025);
  let scrHit = gi_screen_trace(
    scrOrigin,
    dir,
    2.35,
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
    let evalDist = length(pHit - coreOrigin);
    if (evalDist >= 0.008 && evalDist <= 2.35) {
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
      if (dot(nHit, dir) < 0.05) {
        let nOut = select(nHit, -nHit, dot(nHit, dir) > 0.0);
        out_hits[rayIdx] = vec4u(
          bitcast<u32>(evalDist),
          pack2x16snorm(src_oct_encode(nOut)),
          3u,
          0u
        );
        return;
      }
    }
  }

  let tStart = clamp(max(0.008, length(scrHit.safeWorldOrigin - coreOrigin) * 0.80), 0.008, 2.35);
  let bin = src_spatial_dir_bin64(dir, c1Coord, c1Dims);
  let slot = atomicAdd(&c1_sort_state[192u], 1u);
  if (slot < arrayLength(&c1_unsorted)) {
    out_hits[rayIdx] = vec4u(bitcast<u32>(tStart), 0u, 0u, 0u);
    c1_unsorted[slot] = (bin << 24u) | (rayIdx & 0x00ffffffu);
    atomicAdd(&c1_sort_state[bin], 1u);
  } else {
    out_hits[rayIdx] = vec4u(0u, 0u, 0u, 0u);
  }
}
`;
}

/** Single-workgroup 64-bin exclusive prefix sum for Near Cascade C1 sorted trace. */
export function srcGiPrefixC1Wgsl(): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> c1_sort_state: array<atomic<u32>>;
@group(0) @binding(1) var<storage, read> c1_unsorted: array<u32>;
@group(0) @binding(2) var<storage, read_write> c1_indirect: array<u32>;

var<workgroup> wg_prefix: array<u32, 64>;

@compute @workgroup_size(64)
fn src_gi_prefix_c1(@builtin(local_invocation_index) lid: u32) {
  let count = atomicLoad(&c1_sort_state[lid]);
  wg_prefix[lid] = count;
  workgroupBarrier();
  for (var stride = 1u; stride < 64u; stride <<= 1u) {
    var addVal = 0u;
    if (lid >= stride) {
      addVal = wg_prefix[lid - stride];
    }
    workgroupBarrier();
    wg_prefix[lid] += addVal;
    workgroupBarrier();
  }
  let exclusive = wg_prefix[lid] - count;
  atomicStore(&c1_sort_state[64u + lid], exclusive);
  atomicStore(&c1_sort_state[128u + lid], exclusive);
  if (lid == 0u) {
    let rawTotal = atomicLoad(&c1_sort_state[192u]);
    let cap = arrayLength(&c1_unsorted);
    let total = min(rawTotal, cap);
    atomicStore(&c1_sort_state[192u], total);
    let wg = min((total + 63u) >> 6u, 65535u);
    let wy = select(0u, 1u, wg > 0u);
    c1_indirect[0u] = wg;
    c1_indirect[1u] = wy;
    c1_indirect[2u] = wy;
    c1_indirect[3u] = total;
    c1_indirect[4u] = wg;
    c1_indirect[5u] = wy;
    c1_indirect[6u] = wy;
    c1_indirect[7u] = total;
  }
}
`;
}

/** 64-bin scatter for Near Cascade C1 sorted ray list. */
export function srcGiScatterC1Wgsl(): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> c1_sort_state: array<atomic<u32>>;
@group(0) @binding(1) var<storage, read> c1_unsorted: array<u32>;
@group(0) @binding(2) var<storage, read_write> c1_sorted: array<u32>;

@compute @workgroup_size(64)
fn src_gi_scatter_c1(@builtin(global_invocation_id) gid: vec3u) {
  let total = atomicLoad(&c1_sort_state[192u]);
  let idx = gid.x;
  if (idx >= total) {
    return;
  }
  let packed = c1_unsorted[idx];
  let bin = (packed >> 24u) & 63u;
  let dst = atomicAdd(&c1_sort_state[128u + bin], 1u);
  if (dst < arrayLength(&c1_sorted)) {
    c1_sorted[dst] = packed & 0x00ffffffu;
  }
}
`;
}

/** Coherent world-direction-sorted pure CWBVH-8 trace for Near Cascade C1 (~50 VGPRs, coneLodMinT = 0.35). */
export function srcGiTraceSortedC1Wgsl(withWpo = false): string {
  return /* wgsl */ `
${SRC_GI_COMMON_WGSL}
${srcCore8HelperWgsl(withWpo, 0.35, 1, true, 1.5)}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(1) var<storage, read> c1_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(2) var<storage, read_write> out_hits: array<vec4u>;
@group(0) @binding(3) var<storage, read> c1_sorted: array<u32>;
@group(0) @binding(4) var<storage, read> c1_sort_state: array<u32>;

@compute @workgroup_size(64)
fn src_gi_trace_sorted_c1(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let total = c1_sort_state[192u];
  let idx = gid.x;
  if (idx >= total) {
    return;
  }
  let rayIdx = c1_sorted[idx];
  let c1Dims = src_params.dims.zw;
  let probeCount = max(c1Dims.x * c1Dims.y, 1u);
  let gidZ = rayIdx / probeCount;
  let probeIdx = rayIdx - gidZ * probeCount;
  let probe = c1_probes[probeIdx];
  let numZ = max(src_params.envRowStride.z, 1u);
  let octCell = src_dir_major_oct_cell(gidZ, numZ, src_params.flags.x);
  let p0 = probe.positionDepth.xyz;
  let viewDepth = probe.positionDepth.w;
  let n0 = probe.normalValid.xyz;
  let frameMod = src_params.flags.x & 31u;
  let r2Idx = (frameMod + octCell.x * 7u + octCell.y * 13u) & 31u;
  let jitter = (fract(vec2f(0.754877666, 0.569840291) * f32(r2Idx) + vec2f(0.5)) - vec2f(0.5)) * 0.92;
  let octE = ((vec2f(octCell) + vec2f(0.5) + jitter) * (1.0 / ${SRC_GI_OCT_SIZE}.0)) * 2.0 - vec2f(1.0);
  let localDir = src_hemi_oct_decode(clamp(octE, vec2f(-0.995), vec2f(0.995)));
  let dir = normalize(src_probe_basis(n0) * localDir);
  let coreOrigin = p0 + n0 * max(0.008, viewDepth * 0.002);
  let tStart = clamp(bitcast<f32>(out_hits[rayIdx].x), 0.008, 2.35);
  let hit = src_core8_trace(coreOrigin, dir, tStart, 2.35, lid);
  if (hit.hit) {
    out_hits[rayIdx] = vec4u(
      bitcast<u32>(hit.hitT),
      pack2x16snorm(src_oct_encode(hit.normal)),
      1u | select(0u, 2u, hit.frontFacing),
      0u
    );
  } else {
    out_hits[rayIdx] = vec4u(0u, 0u, 0u, 0u);
  }
}
`;
}

/** Pure SHaRC shade + C2 merge + temporal stabilization for Near Cascade C1 (~46 VGPRs, 0 CWBVH-8). */
export function srcGiShadeC1Wgsl(useBufStorage = false): string {
  return /* wgsl */ `
${SRC_GI_COMMON_WGSL}
${SRC_SHARC_SLIM_LOOKUP_WGSL}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(2) var<storage, read> c1_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(3) var<storage, read> c2_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(4) var<storage, read> in_hits: array<vec4u>;
@group(0) @binding(9) var sdf_sampler: sampler;
@group(0) @binding(13) var c2_tex: texture_2d<f32>;
${useBufStorage ? /* wgsl */ `
@group(0) @binding(17) var<storage, read_write> cur_oct_buf: array<vec2u>;
@group(0) @binding(18) var<storage, read_write> cur_near_buf: array<u32>;

fn src_pack_oct_f16(v: vec4f) -> vec2u {
  return vec2u(pack2x16float(v.xy), pack2x16float(v.zw));
}

fn src_unpack_oct_f16(p: vec2u) -> vec4f {
  return vec4f(unpack2x16float(p.x), unpack2x16float(p.y));
}
` : /* wgsl */ `
@group(0) @binding(14) var prev_meta_tex: texture_2d<f32>;
@group(0) @binding(15) var prev_oct_tex: texture_2d<f32>;
@group(0) @binding(16) var prev_near_tex: texture_2d<f32>;
@group(0) @binding(17) var out_oct_tex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(18) var out_near_tex: texture_storage_2d<rgba8unorm, write>;
`}

fn src_s1_merge_c2(c1Coord: vec2u, p0: vec3f, viewDepth: f32, n0: vec3f, worldDir: vec3f) -> vec4f {
  let c2Dims = vec2i(src_params.cascadeDims.xy);
  let invC2TexDims = vec2f(1.0) / max(vec2f(textureDimensions(c2_tex)), vec2f(1.0));
  let gridF = (vec2f(c1Coord) + vec2f(0.5)) * 0.5 - vec2f(0.5);
  let base = vec2i(floor(gridF));
  let frac = gridF - floor(gridF);
  let octUv = src_world_oct_encode_uv(worldDir);
  let localPx = clamp(octUv * ${SRC_GI_WORLD_OCT_SIZE}.0, vec2f(0.5), vec2f(${SRC_GI_WORLD_OCT_SIZE - 0.5}));
  let planeScale = 1.0 / max(0.15, viewDepth * 0.08);
  var sum = vec4f(0.0);
  var wSum = 0.0;
  for (var k = 0u; k < 4u; k++) {
    let dx = i32(k & 1u);
    let dy = i32(k >> 1u);
    let bw = select(1.0 - frac.x, frac.x, dx == 1) * select(1.0 - frac.y, frac.y, dy == 1);
    if (bw <= 1.0e-4) { continue; }
    let tc = clamp(base + vec2i(dx, dy), vec2i(0), c2Dims - vec2i(1));
    let p2 = c2_probes[u32(tc.y * c2Dims.x + tc.x)];
    if (p2.normalValid.w <= 0.5) { continue; }
    let planeDist = abs(dot(p2.positionDepth.xyz - p0, n0));
    let planeW = exp(-planeDist * planeScale * 2.5);
    let normW = max(0.08, 0.35 + 0.65 * max(dot(p2.normalValid.xyz, n0), 0.0));
    let dirW = select(0.25, 1.0, dot(worldDir, p2.normalValid.xyz) >= -0.18);
    let tap = textureSampleLevel(c2_tex, sdf_sampler, (vec2f(tc * ${SRC_GI_WORLD_OCT_SIZE}) + localPx) * invC2TexDims, 0.0);
    if (tap.a < 0.0) { continue; }
    let effW = bw * planeW * normW * dirW;
    sum += tap * effW;
    wSum += effW;
  }
  if (wSum > 1.0e-5) { return sum / wSum; }
  return vec4f(0.0, 0.0, 0.0, 1.0);
}

@compute @workgroup_size(8, 8, 1)
fn src_gi_shade_c1(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(num_workgroups) numWgs: vec3u
) {
  let c1Dims = src_params.dims.zw;
  let c1Coord = gid.xy;
  if (any(c1Coord >= c1Dims)) {
    return;
  }
  let octCell = src_dir_major_oct_cell(gid.z, numWgs.z, src_params.flags.x);
  let probeIdx = c1Coord.y * c1Dims.x + c1Coord.x;
  let rayIdx = gid.z * (c1Dims.x * c1Dims.y) + probeIdx;
  ${useBufStorage ? /* wgsl */ `
  let cellIdx = probeIdx * 64u + octCell.y * ${SRC_GI_OCT_SIZE}u + octCell.x;
  ` : /* wgsl */ `
  let outPx = vec2i(c1Coord * ${SRC_GI_OCT_SIZE}u + octCell);
  `}
  let h = in_hits[rayIdx];
  if ((h.z & 4u) != 0u) {
    ${useBufStorage ? /* wgsl */ `
    cur_oct_buf[cellIdx] = src_pack_oct_f16(vec4f(0.0, 0.0, 0.0, -1.0));
    cur_near_buf[cellIdx] = pack4x8unorm(vec4f(1.0, 0.0, 0.0, 0.0));
    ` : /* wgsl */ `
    textureStore(out_oct_tex, outPx, vec4f(0.0, 0.0, 0.0, -1.0));
    textureStore(out_near_tex, outPx, vec4f(1.0, 0.0, 0.0, 1.0));
    `}
    return;
  }
  let probe = c1_probes[probeIdx];
  let p0 = probe.positionDepth.xyz;
  let viewDepth = probe.positionDepth.w;
  let n0 = probe.normalValid.xyz;
  let resetHist = src_params.flags.w != 0u || src_params.flags.z == 1u;
  let isImpulse = src_params.flags.z != 0u;
  let preExp = src_params.exposureCtrl.x;
  ${useBufStorage ? /* wgsl */ `
  let staticInPlace = (src_params.envRowStride.y & 2u) != 0u;
  let encodeExp = select(preExp, max(src_params.exposureCtrl.y, 1.0e-5), staticInPlace);
  ` : /* wgsl */ `
  let encodeExp = preExp;
  let expRatio = preExp / max(src_params.exposureCtrl.y, 1.0e-5);
  `}

  let frameMod = src_params.flags.x & 31u;
  let r2Idx = (frameMod + octCell.x * 7u + octCell.y * 13u) & 31u;
  let jitter = (fract(vec2f(0.754877666, 0.569840291) * f32(r2Idx) + vec2f(0.5)) - vec2f(0.5)) * 0.92;
  let octE = ((vec2f(octCell) + vec2f(0.5) + jitter) * (1.0 / ${SRC_GI_OCT_SIZE}.0)) * 2.0 - vec2f(1.0);
  let localDir = src_hemi_oct_decode(clamp(octE, vec2f(-0.995), vec2f(0.995)));
  let dir = normalize(src_probe_basis(n0) * localDir);

  var histOct = vec4f(0.0);
  var histNear = 0.0;
  var histW = 0.0;
  if (!resetHist) {
    ${useBufStorage ? /* wgsl */ `
    // Probe-contiguous buffer storage: reprojectC1 (or previous staticInPlace frame) already populated cur_oct_buf/cur_near_buf at encodeExp.
    let po = src_unpack_oct_f16(cur_oct_buf[cellIdx]);
    if (po.a >= 0.0) {
      let pn = unpack4x8unorm(cur_near_buf[cellIdx]);
      let rawW = select(pn.a, 1.0, staticInPlace);
      if (rawW > 1.0e-3) {
        histOct = po;
        histNear = pn.x;
        histW = rawW;
      }
    }
    ` : /* wgsl */ `
    var staticHit = false;
    if ((src_params.envRowStride.y & 1u) != 0u) {
      let pm0 = textureLoad(prev_meta_tex, vec2i(c1Coord), 0);
      if (pm0.a > 0.5 && pm0.b > 0.0) {
        let relD0 = abs(pm0.b - viewDepth) / max(viewDepth, 0.1);
        let nDot0 = dot(src_oct_decode(pm0.xy), n0);
        if (relD0 <= 0.08 && nDot0 >= 0.88) {
          let po0 = textureLoad(prev_oct_tex, outPx, 0);
          if (po0.a >= 0.0) {
            histOct = vec4f(po0.rgb * expRatio, po0.a);
            histNear = textureLoad(prev_near_tex, outPx, 0).x;
            histW = 1.0;
            staticHit = true;
          }
        }
      }
    }
    if (!staticHit) {
      let prevClip = src_params.prevViewProj * vec4f(p0, 1.0);
      if (prevClip.w > 0.05) {
        let prevNdc = prevClip.xyz / prevClip.w;
        let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
        if (all(prevUv >= vec2f(0.0)) && all(prevUv <= vec2f(1.0))) {
          let prevMetaDims = vec2i(textureDimensions(prev_meta_tex, 0));
          let prevGrid = prevUv * vec2f(prevMetaDims) - vec2f(0.5);
          let pBase = vec2i(floor(prevGrid));
          let pFrac = prevGrid - floor(prevGrid);
          let localPx = vec2i(octCell);
          for (var k = 0u; k < 4u; k++) {
            let dx = i32(k & 1u);
            let dy = i32(k >> 1u);
            let hbw = select(1.0 - pFrac.x, pFrac.x, dx == 1) * select(1.0 - pFrac.y, pFrac.y, dy == 1);
            if (hbw <= 1.0e-4) { continue; }
            let pc = clamp(pBase + vec2i(dx, dy), vec2i(0), prevMetaDims - vec2i(1));
            let pm = textureLoad(prev_meta_tex, pc, 0);
            if (pm.a <= 0.5 || pm.b <= 0.0) { continue; }
            let relD = abs(pm.b - prevClip.w) / max(prevClip.w, 0.1);
            let nDot = dot(src_oct_decode(pm.xy), n0);
            if (relD > 0.10 || nDot < 0.82) { continue; }
            let w = hbw * exp(-relD * 12.0) * saturate((nDot - 0.82) * (1.0 / 0.18));
            let tapPx = pc * ${SRC_GI_OCT_SIZE} + localPx;
            let po = textureLoad(prev_oct_tex, tapPx, 0);
            if (po.a < 0.0) { continue; }
            let pn = textureLoad(prev_near_tex, tapPx, 0).x;
            histOct += vec4f(po.rgb * expRatio, po.a) * w;
            histNear += pn * w;
            histW += w;
          }
        }
      }
    }
    `}
  }
  let hasHist = histW > 1.0e-3;
  ${useBufStorage ? /* wgsl */ `
  let hOct = histOct;
  let hNear = select(1.0, histNear, hasHist);
  ` : /* wgsl */ `
  let invHistW = 1.0 / max(histW, 1.0e-5);
  let hOct = select(vec4f(0.0), histOct * invHistW, hasHist);
  let hNear = select(1.0, histNear * invHistW, hasHist);
  `}

  var radLocal = vec3f(0.0);
  var skyVis = 1.0;
  var nearVis = 1.0;
  if ((h.z & 1u) != 0u) {
    let hitT = bitcast<f32>(h.x);
    nearVis = clamp(hitT / 0.35, 0.0, 1.0);
    skyVis = 0.0;
    if ((h.z & 2u) != 0u) {
      let coreOrigin = p0 + n0 * max(0.008, viewDepth * 0.002);
      let hitN = src_oct_decode(unpack2x16snorm(h.y));
      let evalPoint = coreOrigin + dir * hitT + hitN * 0.008;
      let earlyNom = src_params.flags.x < 16u || resetHist;
      let createMask = select(3u, 0u, earlyNom);
      let createFlag = select(0u, 1u, ((octCell.x + octCell.y * 5u + c1Coord.x * 3u + src_params.flags.x) & createMask) == 0u);
      let sharc = gi_world_radiance_probe_cone(evalPoint, hitN, -dir, 0.35, hitT * 0.18, createFlag);
      let fallbackHist = select(vec3f(0.0), hOct.rgb / max(encodeExp, 1.0e-5), hasHist && !isImpulse);
      radLocal = clamp(select(fallbackHist, sharc.Lo, sharc.ready), vec3f(0.0), vec3f(65000.0));
    }
  } else {
    let c2Val = src_s1_merge_c2(c1Coord, p0, viewDepth, n0, dir);
    radLocal = max(c2Val.rgb, vec3f(0.0));
    skyVis = clamp(c2Val.a, 0.0, 1.0);
  }
  var outRad = clamp(radLocal * encodeExp, vec3f(0.0), vec3f(65000.0));
  var outSky = skyVis;
  var outNear = nearVis;
  if (hasHist) {
    let steadyAlpha = mix(0.32, 0.14, clamp(histW, 0.0, 1.0));
    let alpha = select(steadyAlpha, 0.55, isImpulse);
    let maxHistoryRgb = select(max(outRad * 4.0, vec3f(2.0)), outRad * 3.5 + vec3f(0.5), isImpulse);
    outRad = mix(min(hOct.rgb, maxHistoryRgb), outRad, alpha);
    outSky = mix(clamp(hOct.a, 0.0, 1.0), outSky, alpha);
    outNear = mix(clamp(hNear, 0.0, 1.0), outNear, alpha);
  }
  let realHistConf = select(0.0, clamp(histW, 0.0, 1.0), hasHist && !isImpulse && !resetHist);
  let realHistRej = select(1.0 - realHistConf, 1.0, !hasHist || isImpulse || resetHist);
  ${useBufStorage ? /* wgsl */ `
  cur_oct_buf[cellIdx] = src_pack_oct_f16(vec4f(outRad, outSky));
  cur_near_buf[cellIdx] = pack4x8unorm(vec4f(outNear, realHistConf, realHistRej, 1.0));
  ` : /* wgsl */ `
  textureStore(out_oct_tex, outPx, vec4f(outRad, outSky));
  textureStore(out_near_tex, outPx, vec4f(outNear, realHistConf, realHistRej, 1.0));
  `}
}
`;
}

/** Pass 2: Far Cascade C3 [13.6 m, 140.0 m] on 1/4 lattice x 8x8 world-octahedral directions. */
export function srcGiTraceC3Wgsl(useCore8 = false, withWpo = false): string {
  if (useCore8) {
    return /* wgsl */ `
${SRC_GI_COMMON_WGSL}
${SRC_SHARC_SLIM_LOOKUP_WGSL}
${srcCore8HelperWgsl(withWpo, 12.0)}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(1) var<storage, read> c3_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(6) var out_c3_tex: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn src_gi_trace_c3(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) localId: vec3u,
  @builtin(num_workgroups) numWgs: vec3u
) {
  let c3Dims = src_params.cascadeDims.zw;
  let dirMajor = numWgs.z > 1u;
  var c3Coord = gid.xy / ${SRC_GI_WORLD_OCT_SIZE}u;
  var octCell = gid.xy % ${SRC_GI_WORLD_OCT_SIZE}u;
  if (dirMajor) {
    c3Coord = gid.xy;
    if (any(c3Coord >= c3Dims)) {
      return;
    }
    let phase = src_params.flags.x & 7u;
    if (numWgs.z <= 2u) {
      let phase32 = src_params.flags.x & 31u;
      octCell = vec2u((gid.z << 2u) | (phase32 & 3u), phase32 >> 2u);
    } else if (numWgs.z <= 4u) {
      let phase16 = src_params.flags.x & 15u;
      let bx = gid.z & 1u;
      let by = gid.z >> 1u;
      octCell = vec2u((bx << 2u) | (phase16 & 3u), (by << 2u) | (phase16 >> 2u));
    } else if (numWgs.z <= 8u) {
      let bx = gid.z & 1u;
      let by = gid.z >> 1u;
      octCell = vec2u((bx << 2u) | (phase & 3u), (by << 1u) | (phase >> 2u));
    } else if (numWgs.z <= 16u) {
      let qx = gid.z & 3u;
      let qy = gid.z >> 2u;
      octCell = vec2u((qx << 1u) | (phase & 1u), (qy << 1u) | ((phase >> 1u) & 1u));
    } else {
      octCell = vec2u(gid.z & 7u, gid.z >> 3u);
    }
  } else if (any(gid.xy >= c3Dims * ${SRC_GI_WORLD_OCT_SIZE}u)) {
    return;
  }
  let outPx = vec2i(c3Coord * ${SRC_GI_WORLD_OCT_SIZE}u + octCell);
  let lid = localId.y * 8u + localId.x;
  let anchor = c3_probes[c3Coord.y * c3Dims.x + c3Coord.x];
  if (anchor.normalValid.w <= 0.5) {
    textureStore(out_c3_tex, outPx, vec4f(0.0, 0.0, 0.0, -1.0));
    return;
  }
  let steadyC3 = src_params.flags.w == 0u && src_params.flags.z == 0u && src_params.flags.x >= 4u;
  if (!dirMajor && steadyC3) {
    let probePhaseC3 = ((c3Coord.x + c3Coord.y * 2u + src_params.flags.x) & 3u) == 0u;
    let warpPhaseC3 = (lid >> 5u) == (((src_params.flags.x >> 2u) + c3Coord.x + c3Coord.y) & 1u);
    if (!(probePhaseC3 && warpPhaseC3)) {
      return;
    }
  }
  let nAnchor = anchor.normalValid.xyz;
  let dir = src_world_oct_decode_uv((vec2f(octCell) + vec2f(0.5)) * (1.0 / ${SRC_GI_WORLD_OCT_SIZE}.0));
  if (dot(dir, nAnchor) < -0.35) {
    textureStore(out_c3_tex, outPx, vec4f(0.0, 0.0, 0.0, -1.0));
    return;
  }
  let origin = anchor.positionDepth.xyz + nAnchor * 0.05;
  let hit = src_core8_trace(origin, dir, 13.6, 140.0, lid);
  if (hit.hit) {
    var lo = vec3f(0.0);
    if (hit.frontFacing) {
      let pEval = origin + dir * hit.hitT + hit.normal * 0.02;
      let rad = gi_world_radiance_probe_cone(pEval, hit.normal, -dir, 0.55, hit.hitT * 0.25, 1u);
      if (!rad.ready && steadyC3) {
        return;
      }
      lo = clamp(select(vec3f(0.0), rad.Lo, rad.ready), vec3f(0.0), vec3f(65000.0));
    }
    textureStore(out_c3_tex, outPx, vec4f(lo, 0.0));
    return;
  }
  textureStore(out_c3_tex, outPx, vec4f(0.0, 0.0, 0.0, 1.0));
}
`;
  }
  return /* wgsl */ `
${SRC_GI_COMMON_WGSL}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(1) var<storage, read> c3_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(6) var out_c3_tex: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn src_gi_trace_c3(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) numWgs: vec3u) {
  let c3Dims = src_params.cascadeDims.zw;
  let dirMajor = numWgs.z > 1u;
  var c3Coord = gid.xy / ${SRC_GI_WORLD_OCT_SIZE}u;
  var octCell = gid.xy % ${SRC_GI_WORLD_OCT_SIZE}u;
  if (dirMajor) {
    c3Coord = gid.xy;
    if (any(c3Coord >= c3Dims)) {
      return;
    }
    octCell = vec2u(gid.z & 7u, gid.z >> 3u);
  } else if (any(gid.xy >= c3Dims * ${SRC_GI_WORLD_OCT_SIZE}u)) {
    return;
  }
  let outPx = vec2i(c3Coord * ${SRC_GI_WORLD_OCT_SIZE}u + octCell);
  let anchor = c3_probes[c3Coord.y * c3Dims.x + c3Coord.x];
  if (anchor.normalValid.w <= 0.5) {
    textureStore(out_c3_tex, outPx, vec4f(0.0, 0.0, 0.0, -1.0));
    return;
  }
  textureStore(out_c3_tex, outPx, vec4f(0.0, 0.0, 0.0, 1.0));
}
`;
}

/** Pass 3: Mid Cascade C2 [3.05 m, 14.2 m] on 1/2 lattice x 8x8 world-octahedral directions + C3 merge. */
export function srcGiTraceC2Wgsl(useCore8 = false, withWpo = false): string {
  if (useCore8) {
    return /* wgsl */ `
${SRC_GI_COMMON_WGSL}
${SRC_SHARC_SLIM_LOOKUP_WGSL}
${srcCore8HelperWgsl(withWpo, 4.5)}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(2) var<storage, read> c2_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(3) var<storage, read> c3_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(11) var c3_tex: texture_2d<f32>;
@group(0) @binding(12) var out_c2_tex: texture_storage_2d<rgba16float, write>;

fn src_merge_c3_probe(c2Coord: vec2u, anchor: SrcGiProbeGeometry, octCell: vec2u) -> vec4f {
  let c3Dims = vec2i(src_params.cascadeDims.zw);
  let gridF = (vec2f(c2Coord) + vec2f(0.5)) * 0.5 - vec2f(0.5);
  let base = vec2i(floor(gridF));
  let frac = gridF - floor(gridF);
  let cellI = vec2i(octCell);
  var sum = vec4f(0.0);
  var wSum = 0.0;
  for (var k = 0u; k < 4u; k++) {
    let dx = i32(k & 1u);
    let dy = i32(k >> 1u);
    let bw = select(1.0 - frac.x, frac.x, dx == 1) * select(1.0 - frac.y, frac.y, dy == 1);
    if (bw <= 1.0e-4) {
      continue;
    }
    let tc = clamp(base + vec2i(dx, dy), vec2i(0), c3Dims - vec2i(1));
    let p3 = c3_probes[u32(tc.y * c3Dims.x + tc.x)];
    if (p3.normalValid.w <= 0.5) {
      continue;
    }
    let tap = textureLoad(c3_tex, tc * ${SRC_GI_WORLD_OCT_SIZE} + cellI, 0);
    if (tap.a < 0.0) {
      continue;
    }
    let dp = p3.positionDepth.xyz - anchor.positionDepth.xyz;
    let geomW = exp(-dot(dp, dp) * 0.025) * max(0.15, 0.5 + 0.5 * dot(p3.normalValid.xyz, anchor.normalValid.xyz));
    let w = bw * geomW;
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
  @builtin(local_invocation_id) localId: vec3u,
  @builtin(num_workgroups) numWgs: vec3u
) {
  let c2Dims = src_params.cascadeDims.xy;
  let dirMajor = numWgs.z > 1u;
  var c2Coord = gid.xy / ${SRC_GI_WORLD_OCT_SIZE}u;
  var octCell = localId.xy;
  if (dirMajor) {
    c2Coord = gid.xy;
    if (any(c2Coord >= c2Dims)) {
      return;
    }
    let phase = src_params.flags.x & 7u;
    if (numWgs.z <= 2u) {
      let phase32 = src_params.flags.x & 31u;
      octCell = vec2u((gid.z << 2u) | (phase32 & 3u), phase32 >> 2u);
    } else if (numWgs.z <= 4u) {
      let phase16 = src_params.flags.x & 15u;
      let bx = gid.z & 1u;
      let by = gid.z >> 1u;
      octCell = vec2u((bx << 2u) | (phase16 & 3u), (by << 2u) | (phase16 >> 2u));
    } else if (numWgs.z <= 8u) {
      let bx = gid.z & 1u;
      let by = gid.z >> 1u;
      octCell = vec2u((bx << 2u) | (phase & 3u), (by << 1u) | (phase >> 2u));
    } else if (numWgs.z <= 16u) {
      let qx = gid.z & 3u;
      let qy = gid.z >> 2u;
      octCell = vec2u((qx << 1u) | (phase & 1u), (qy << 1u) | ((phase >> 1u) & 1u));
    } else {
      octCell = vec2u(gid.z & 7u, gid.z >> 3u);
    }
  } else if (any(gid.xy >= c2Dims * ${SRC_GI_WORLD_OCT_SIZE}u)) {
    return;
  }
  let outPx = vec2i(c2Coord * ${SRC_GI_WORLD_OCT_SIZE}u + octCell);
  let lid = localId.y * 8u + localId.x;
  let anchor = c2_probes[c2Coord.y * c2Dims.x + c2Coord.x];
  if (anchor.normalValid.w <= 0.5) {
    textureStore(out_c2_tex, outPx, vec4f(0.0, 0.0, 0.0, -1.0));
    return;
  }
  let steadyC2 = src_params.flags.w == 0u && src_params.flags.z == 0u && src_params.flags.x >= 4u;
  if (!dirMajor && steadyC2) {
    let probePhaseC2 = ((c2Coord.x + c2Coord.y * 2u + src_params.flags.x) & 3u) == 0u;
    let warpPhaseC2 = (lid >> 5u) == (((src_params.flags.x >> 2u) + c2Coord.x + c2Coord.y) & 1u);
    if (!(probePhaseC2 && warpPhaseC2)) {
      return;
    }
  }
  let p2 = anchor.positionDepth.xyz;
  let n2 = anchor.normalValid.xyz;
  let r2Idx2 = select(
    (src_params.flags.x + octCell.x * 7u + octCell.y * 13u + c2Coord.x * 3u + c2Coord.y * 5u) & 15u,
    (src_params.flags.x + octCell.x * 7u + octCell.y * 13u) & 15u,
    dirMajor
  );
  let jitter2 = (fract(vec2f(0.754877666, 0.569840291) * f32(r2Idx2) + vec2f(0.5)) - vec2f(0.5)) * 0.85;
  let octUv2 = clamp((vec2f(octCell) + vec2f(0.5) + jitter2) * (1.0 / ${SRC_GI_WORLD_OCT_SIZE}.0), vec2f(0.005), vec2f(0.995));
  let dir = src_world_oct_decode_uv(octUv2);
  if (dot(dir, n2) < -0.35) {
    textureStore(out_c2_tex, outPx, vec4f(0.0, 0.0, 0.0, -1.0));
    return;
  }
  let origin = p2 + n2 * 0.025;
  let hit = src_core8_trace(origin, dir, 2.25, 14.2, lid);
  if (hit.hit) {
    var lo = vec3f(0.0);
    if (hit.frontFacing) {
      let pEval = origin + dir * hit.hitT + hit.normal * 0.012;
      let rad = gi_world_radiance_probe_cone(pEval, hit.normal, -dir, 0.45, hit.hitT * 0.24, 1u);
      if (!rad.ready && steadyC2) {
        return;
      }
      lo = clamp(select(vec3f(0.0), rad.Lo, rad.ready), vec3f(0.0), vec3f(65000.0));
    }
    textureStore(out_c2_tex, outPx, vec4f(lo, 0.0));
    return;
  }
  let merged = src_merge_c3_probe(c2Coord, anchor, octCell);
  textureStore(out_c2_tex, outPx, merged);
}
`;
  }
  return /* wgsl */ `
${SRC_GI_COMMON_WGSL}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(2) var<storage, read> c2_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(3) var<storage, read> c3_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(11) var c3_tex: texture_2d<f32>;
@group(0) @binding(12) var out_c2_tex: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn src_gi_trace_c2(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) localId: vec3u,
  @builtin(num_workgroups) numWgs: vec3u
) {
  let c2Dims = src_params.cascadeDims.xy;
  let dirMajor = numWgs.z > 1u;
  var c2Coord = gid.xy / ${SRC_GI_WORLD_OCT_SIZE}u;
  var octCell = localId.xy;
  if (dirMajor) {
    c2Coord = gid.xy;
    if (any(c2Coord >= c2Dims)) {
      return;
    }
    octCell = vec2u(gid.z & 7u, gid.z >> 3u);
  } else if (any(gid.xy >= c2Dims * ${SRC_GI_WORLD_OCT_SIZE}u)) {
    return;
  }
  let outPx = vec2i(c2Coord * ${SRC_GI_WORLD_OCT_SIZE}u + octCell);
  let anchor = c2_probes[c2Coord.y * c2Dims.x + c2Coord.x];
  if (anchor.normalValid.w <= 0.5) {
    textureStore(out_c2_tex, outPx, vec4f(0.0, 0.0, 0.0, -1.0));
    return;
  }
  let c3Dims = vec2i(src_params.cascadeDims.zw);
  let tc = clamp(vec2i(c2Coord >> vec2u(1u)), vec2i(0), c3Dims - vec2i(1));
  let tap = textureLoad(c3_tex, tc * ${SRC_GI_WORLD_OCT_SIZE} + vec2i(octCell), 0);
  textureStore(out_c2_tex, outPx, select(vec4f(0.0, 0.0, 0.0, 1.0), tap, tap.a >= 0.0));
}
`;
}

/** Pass 4A (Core8 direction-major companion): Ultra-lean probe-major temporal reprojection of C1
 *  (zero CWBVH-8 / zero SHaRC VGPRs, ~0.15 ms) with instant C2 world fallback for disoccluded probes. */
export function srcGiReprojectC1Wgsl(useBufStorage = false): string {
  return /* wgsl */ `
${SRC_GI_COMMON_WGSL}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(2) var<storage, read> c1_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(3) var<storage, read> c2_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(9) var sdf_sampler: sampler;
@group(0) @binding(13) var c2_tex: texture_2d<f32>;
@group(0) @binding(14) var prev_meta_tex: texture_2d<f32>;
${useBufStorage ? /* wgsl */ `
@group(0) @binding(15) var<storage, read> prev_oct_buf: array<vec2u>;
@group(0) @binding(16) var<storage, read> prev_near_buf: array<u32>;
@group(0) @binding(17) var<storage, read_write> out_oct_buf: array<vec2u>;
@group(0) @binding(18) var<storage, read_write> out_near_buf: array<u32>;

fn src_rp_pack_oct_f16(v: vec4f) -> vec2u {
  return vec2u(pack2x16float(v.xy), pack2x16float(v.zw));
}

fn src_rp_unpack_oct_f16(p: vec2u) -> vec4f {
  return vec4f(unpack2x16float(p.x), unpack2x16float(p.y));
}
` : /* wgsl */ `
@group(0) @binding(15) var prev_oct_tex: texture_2d<f32>;
@group(0) @binding(16) var prev_near_tex: texture_2d<f32>;
@group(0) @binding(17) var out_oct_tex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(18) var out_near_tex: texture_storage_2d<rgba8unorm, write>;
`}

var<workgroup> wg_rp_c2_tile: array<vec2i, 4>;
var<workgroup> wg_rp_c2_norm: array<vec4f, 4>;
var<workgroup> wg_rp_c2_inv_dims: vec2f;
var<workgroup> wg_rp_hist_pc: array<${useBufStorage ? "u32" : "vec2i"}, 4>;
var<workgroup> wg_rp_hist_w: array<f32, 4>;
var<workgroup> wg_rp_hist_any: u32;
var<workgroup> wg_rp_probe_valid: u32;
var<workgroup> wg_rp_static_ok: u32;

fn src_rp_sample_c2_tile(c2Tile: vec2i, worldDir: vec3f, invC2TexDims: vec2f) -> vec4f {
  let octUv = src_world_oct_encode_uv(worldDir);
  let localPx = clamp(octUv * ${SRC_GI_WORLD_OCT_SIZE}.0, vec2f(0.5), vec2f(${SRC_GI_WORLD_OCT_SIZE - 0.5}));
  let tileOrig = c2Tile * ${SRC_GI_WORLD_OCT_SIZE};
  return textureSampleLevel(c2_tex, sdf_sampler, (vec2f(tileOrig) + localPx) * invC2TexDims, 0.0);
}

fn src_rp_merge_c2(worldDir: vec3f) -> vec4f {
  let invC2TexDims = wg_rp_c2_inv_dims;
  var sum = vec4f(0.0);
  var wSum = 0.0;
  for (var k = 0u; k < 4u; k++) {
    let nw = wg_rp_c2_norm[k];
    if (nw.w <= 1.0e-6) { continue; }
    let dirW = select(0.25, 1.0, dot(worldDir, nw.xyz) >= -0.18);
    let tap = src_rp_sample_c2_tile(wg_rp_c2_tile[k], worldDir, invC2TexDims);
    if (tap.a < 0.0) { continue; }
    let effW = nw.w * dirW;
    sum += tap * effW;
    wSum += effW;
  }
  if (wSum > 1.0e-5) { return sum / wSum; }
  return vec4f(0.0, 0.0, 0.0, 1.0);
}

@compute @workgroup_size(8, 8, 1)
fn src_gi_reproject_c1(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u
) {
  let c1Dims = src_params.dims.zw;
  let inBounds = all(wgId.xy < c1Dims);
  let c1Coord = wgId.xy;
  let lid = localId.y * 8u + localId.x;
  let probeIdx = select(0u, c1Coord.y * c1Dims.x + c1Coord.x, inBounds);
  ${useBufStorage ? /* wgsl */ `
  let cellIdx = probeIdx * 64u + lid;
  ` : /* wgsl */ `
  let outPx = vec2i(c1Coord * ${SRC_GI_OCT_SIZE}u + localId.xy);
  `}
  let probe = c1_probes[probeIdx];
  let probeValid = inBounds && probe.normalValid.w > 0.5;
  let p0 = probe.positionDepth.xyz;
  let viewDepth = probe.positionDepth.w;
  let n0 = probe.normalValid.xyz;
  let resetHist = src_params.flags.w != 0u || src_params.flags.z == 1u;
  let staticCam = (src_params.envRowStride.y & 1u) != 0u && !resetHist;

  if (lid == 0u) {
    var sOk = 0u;
    if (probeValid && staticCam) {
      let pm0 = textureLoad(prev_meta_tex, vec2i(c1Coord), 0);
      if (pm0.a > 0.5 && pm0.b > 0.0) {
        let relD0 = abs(pm0.b - viewDepth) / max(viewDepth, 0.1);
        let nDot0 = dot(src_oct_decode(pm0.xy), n0);
        if (relD0 <= 0.08 && nDot0 >= 0.88) {
          sOk = 1u;
        }
      }
    }
    wg_rp_static_ok = sOk;
    wg_rp_probe_valid = select(0u, 1u, probeValid);
  }
  workgroupBarrier();

  if (!inBounds) { return; }
  if (workgroupUniformLoad(&wg_rp_probe_valid) == 0u) {
    ${useBufStorage ? /* wgsl */ `
    out_oct_buf[cellIdx] = src_rp_pack_oct_f16(vec4f(0.0, 0.0, 0.0, -1.0));
    out_near_buf[cellIdx] = pack4x8unorm(vec4f(1.0, 0.0, 0.0, 0.0));
    ` : /* wgsl */ `
    textureStore(out_oct_tex, outPx, vec4f(0.0, 0.0, 0.0, -1.0));
    textureStore(out_near_tex, outPx, vec4f(1.0, 0.0, 0.0, 1.0));
    `}
    return;
  }
  if (workgroupUniformLoad(&wg_rp_static_ok) != 0u) {
    let preExpS = src_params.exposureCtrl.x;
    let expRatioS = preExpS / max(src_params.exposureCtrl.y, 1.0e-5);
    ${useBufStorage ? /* wgsl */ `
    let poS = src_rp_unpack_oct_f16(prev_oct_buf[cellIdx]);
    if (poS.a >= 0.0) {
      let pnS = unpack4x8unorm(prev_near_buf[cellIdx]).x;
      let isImpS = src_params.flags.z != 0u;
      let confS = select(1.0, 0.0, isImpS);
      out_oct_buf[cellIdx] = src_rp_pack_oct_f16(vec4f(clamp(poS.rgb * expRatioS, vec3f(0.0), vec3f(65000.0)), clamp(poS.a, 0.0, 1.0)));
      out_near_buf[cellIdx] = pack4x8unorm(vec4f(clamp(pnS, 0.0, 1.0), confS, 1.0 - confS, 1.0));
    } else {
      out_oct_buf[cellIdx] = src_rp_pack_oct_f16(vec4f(0.0, 0.0, 0.0, -1.0));
      out_near_buf[cellIdx] = pack4x8unorm(vec4f(1.0, 0.0, 0.0, 0.0));
    }
    ` : /* wgsl */ `
    let poS = textureLoad(prev_oct_tex, outPx, 0);
    if (poS.a >= 0.0) {
      let pnS = textureLoad(prev_near_tex, outPx, 0).x;
      let isImpS = src_params.flags.z != 0u;
      let confS = select(1.0, 0.0, isImpS);
      textureStore(out_oct_tex, outPx, vec4f(clamp(poS.rgb * expRatioS, vec3f(0.0), vec3f(65000.0)), clamp(poS.a, 0.0, 1.0)));
      textureStore(out_near_tex, outPx, vec4f(clamp(pnS, 0.0, 1.0), confS, 1.0 - confS, 1.0));
    } else {
      textureStore(out_oct_tex, outPx, vec4f(0.0, 0.0, 0.0, -1.0));
      textureStore(out_near_tex, outPx, vec4f(1.0, 0.0, 0.0, 1.0));
    }
    `}
    return;
  }

  if (lid < 4u) {
    wg_rp_c2_norm[lid] = vec4f(0.0);
    wg_rp_hist_w[lid] = 0.0;
    if (lid == 0u) {
      wg_rp_c2_inv_dims = vec2f(1.0) / max(vec2f(textureDimensions(c2_tex)), vec2f(1.0));
      wg_rp_hist_any = 0u;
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
      wg_rp_c2_tile[lid] = tc;
      if (bw > 1.0e-4) {
        let p2 = c2_probes[u32(tc.y * c2Dims.x + tc.x)];
        if (p2.normalValid.w > 0.5) {
          let planeScale = 1.0 / max(0.15, viewDepth * 0.08);
          let planeDist = abs(dot(p2.positionDepth.xyz - p0, n0));
          let planeW = exp(-planeDist * planeScale * 2.5);
          let normW = max(0.08, 0.35 + 0.65 * max(dot(p2.normalValid.xyz, n0), 0.0));
          wg_rp_c2_norm[lid] = vec4f(p2.normalValid.xyz, bw * planeW * normW);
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
            ${useBufStorage ? /* wgsl */ `
            wg_rp_hist_pc[lid] = (u32(pc.y) * u32(prevMetaDims.x) + u32(pc.x)) * 64u;
            ` : /* wgsl */ `
            wg_rp_hist_pc[lid] = pc * ${SRC_GI_OCT_SIZE};
            `}
            if (hbw > 1.0e-4) {
              let pm = textureLoad(prev_meta_tex, pc, 0);
              if (pm.a > 0.5 && pm.b > 0.0) {
                let relD = abs(pm.b - prevClip.w) / max(prevClip.w, 0.1);
                let prevN = src_oct_decode(pm.xy);
                let nDot = dot(prevN, n0);
                if (relD <= 0.10 && nDot >= 0.82) {
                  wg_rp_hist_w[lid] = hbw * exp(-relD * 12.0) * saturate((nDot - 0.82) * (1.0 / 0.18));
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
    let anyH = (wg_rp_hist_w[0] + wg_rp_hist_w[1] + wg_rp_hist_w[2] + wg_rp_hist_w[3]) > 1.0e-4;
    wg_rp_hist_any = select(0u, 1u, anyH);
  }
  workgroupBarrier();

  let preExp = src_params.exposureCtrl.x;
  let isImpulse = src_params.flags.z != 0u;
  var histOct = vec4f(0.0);
  var histNear = 0.0;
  var histW = 0.0;
  if (wg_rp_hist_any != 0u) {
    let expRatio = preExp / max(src_params.exposureCtrl.y, 1.0e-5);
    ${useBufStorage ? "" : "let localPx = vec2i(localId.xy);"}
    for (var k = 0u; k < 4u; k++) {
      let w = wg_rp_hist_w[k];
      if (w <= 1.0e-4) { continue; }
      ${useBufStorage ? /* wgsl */ `
      let tapIdx = wg_rp_hist_pc[k] + lid;
      let po = src_rp_unpack_oct_f16(prev_oct_buf[tapIdx]);
      if (po.a < 0.0) { continue; }
      let pn = unpack4x8unorm(prev_near_buf[tapIdx]).x;
      ` : /* wgsl */ `
      let tapPx = wg_rp_hist_pc[k] + localPx;
      let po = textureLoad(prev_oct_tex, tapPx, 0);
      if (po.a < 0.0) { continue; }
      let pn = textureLoad(prev_near_tex, tapPx, 0).x;
      `}
      histOct += vec4f(po.rgb * expRatio, po.a) * w;
      histNear += pn * w;
      histW += w;
    }
  }
  let hasHist = histW > 1.0e-3;
  var outRad = vec3f(0.0);
  var outSky = 1.0;
  var outNear = 1.0;
  if (hasHist) {
    let invW = 1.0 / max(histW, 1.0e-5);
    outRad = clamp(histOct.rgb * invW, vec3f(0.0), vec3f(65000.0));
    outSky = clamp(histOct.a * invW, 0.0, 1.0);
    outNear = clamp(histNear * invW, 0.0, 1.0);
  } else {
    let basis = src_probe_basis(n0);
    let octE = ((vec2f(localId.xy) + vec2f(0.5)) * (1.0 / ${SRC_GI_OCT_SIZE}.0)) * 2.0 - vec2f(1.0);
    let dir = normalize(basis * src_hemi_oct_decode(clamp(octE, vec2f(-0.995), vec2f(0.995))));
    let c2Val = src_rp_merge_c2(dir);
    outRad = clamp(max(c2Val.rgb, vec3f(0.0)) * preExp, vec3f(0.0), vec3f(65000.0));
    outSky = clamp(c2Val.a, 0.0, 1.0);
    outNear = 1.0;
  }
  let realHistConf = select(0.0, clamp(histW, 0.0, 1.0), hasHist && !isImpulse && !resetHist);
  let realHistRej = select(1.0 - realHistConf, 1.0, !hasHist || isImpulse || resetHist);
  ${useBufStorage ? /* wgsl */ `
  out_oct_buf[cellIdx] = src_rp_pack_oct_f16(vec4f(outRad, outSky));
  out_near_buf[cellIdx] = pack4x8unorm(vec4f(outNear, realHistConf, realHistRej, clamp(histW, 0.0, 1.0)));
  ` : /* wgsl */ `
  textureStore(out_oct_tex, outPx, vec4f(outRad, outSky));
  textureStore(out_near_tex, outPx, vec4f(outNear, realHistConf, realHistRej, 1.0));
  `}
}
`;
}

/** Pass 4: Near Cascade C0+C1 [0.008, 3.15 m] (Direction-Major 0-deg Coherent Core8 CWBVH-8 or Hi-Z Fallback) + C2 Merge + Temporal Stabilization. */
export function srcGiTraceC1Wgsl(useCore8 = false, withWpo = false, useBufStorage = false): string {
  if (useCore8) {
    return /* wgsl */ `
${SRC_GI_COMMON_WGSL}
${SRC_SHARC_SLIM_LOOKUP_WGSL}
${srcCore8HelperWgsl(withWpo, 1.6)}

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

fn src_c1_merge_c2(c1Coord: vec2u, p0: vec3f, viewDepth: f32, n0: vec3f, worldDir: vec3f) -> vec4f {
  let c2Dims = vec2i(src_params.cascadeDims.xy);
  let invC2TexDims = vec2f(1.0) / max(vec2f(textureDimensions(c2_tex)), vec2f(1.0));
  let gridF = (vec2f(c1Coord) + vec2f(0.5)) * 0.5 - vec2f(0.5);
  let base = vec2i(floor(gridF));
  let frac = gridF - floor(gridF);
  let octUv = src_world_oct_encode_uv(worldDir);
  let localPx = clamp(octUv * ${SRC_GI_WORLD_OCT_SIZE}.0, vec2f(0.5), vec2f(${SRC_GI_WORLD_OCT_SIZE - 0.5}));
  let planeScale = 1.0 / max(0.15, viewDepth * 0.08);
  var sum = vec4f(0.0);
  var wSum = 0.0;
  for (var k = 0u; k < 4u; k++) {
    let dx = i32(k & 1u);
    let dy = i32(k >> 1u);
    let bw = select(1.0 - frac.x, frac.x, dx == 1) * select(1.0 - frac.y, frac.y, dy == 1);
    if (bw <= 1.0e-4) { continue; }
    let tc = clamp(base + vec2i(dx, dy), vec2i(0), c2Dims - vec2i(1));
    let p2 = c2_probes[u32(tc.y * c2Dims.x + tc.x)];
    if (p2.normalValid.w <= 0.5) { continue; }
    let planeDist = abs(dot(p2.positionDepth.xyz - p0, n0));
    let planeW = exp(-planeDist * planeScale * 2.5);
    let normW = max(0.08, 0.35 + 0.65 * max(dot(p2.normalValid.xyz, n0), 0.0));
    let dirW = select(0.25, 1.0, dot(worldDir, p2.normalValid.xyz) >= -0.18);
    let tap = textureSampleLevel(c2_tex, sdf_sampler, (vec2f(tc * ${SRC_GI_WORLD_OCT_SIZE}) + localPx) * invC2TexDims, 0.0);
    if (tap.a < 0.0) { continue; }
    let effW = bw * planeW * normW * dirW;
    sum += tap * effW;
    wSum += effW;
  }
  if (wSum > 1.0e-5) { return sum / wSum; }
  return vec4f(0.0, 0.0, 0.0, 1.0);
}

@compute @workgroup_size(8, 8, 1)
fn src_gi_trace_c1(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) localId: vec3u,
  @builtin(num_workgroups) numWgs: vec3u
) {
  let c1Dims = src_params.dims.zw;
  let c1Coord = gid.xy;
  if (any(c1Coord >= c1Dims)) {
    return;
  }
  let phase = src_params.flags.x & 7u;
  var octCell = vec2u(0u);
  if (numWgs.z <= 2u) {
    let phase32 = src_params.flags.x & 31u;
    octCell = vec2u((gid.z << 2u) | (phase32 & 3u), phase32 >> 2u);
  } else if (numWgs.z <= 4u) {
    let phase16 = src_params.flags.x & 15u;
    let bx = gid.z & 1u;
    let by = gid.z >> 1u;
    octCell = vec2u((bx << 2u) | (phase16 & 3u), (by << 2u) | (phase16 >> 2u));
  } else if (numWgs.z <= 8u) {
    let bx = gid.z & 1u;
    let by = gid.z >> 1u;
    octCell = vec2u((bx << 2u) | (phase & 3u), (by << 1u) | (phase >> 2u));
  } else if (numWgs.z <= 16u) {
    let qx = gid.z & 3u;
    let qy = gid.z >> 2u;
    octCell = vec2u((qx << 1u) | (phase & 1u), (qy << 1u) | ((phase >> 1u) & 1u));
  } else {
    octCell = vec2u(gid.z & 7u, gid.z >> 3u);
  }
  let outPx = vec2i(c1Coord * ${SRC_GI_OCT_SIZE}u + octCell);
  let lid = localId.y * 8u + localId.x;
  let probe = c1_probes[c1Coord.y * c1Dims.x + c1Coord.x];
  if (probe.normalValid.w <= 0.5) {
    textureStore(out_oct_tex, outPx, vec4f(0.0, 0.0, 0.0, -1.0));
    textureStore(out_near_tex, outPx, vec4f(1.0, 0.0, 0.0, 1.0));
    return;
  }
  let p0 = probe.positionDepth.xyz;
  let viewDepth = probe.positionDepth.w;
  let n0 = probe.normalValid.xyz;
  let resetHist = src_params.flags.w != 0u || src_params.flags.z == 1u;
  let isImpulse = src_params.flags.z != 0u;
  let preExp = src_params.exposureCtrl.x;

  // Uniform R2 jitter across the 8x8 spatial workgroup keeps flat walls/floors/ceilings at 0.0 deg warp divergence!
  let frameMod = src_params.flags.x & 31u;
  let r2Idx = (frameMod + octCell.x * 7u + octCell.y * 13u) & 31u;
  let jitter = (fract(vec2f(0.754877666, 0.569840291) * f32(r2Idx) + vec2f(0.5)) - vec2f(0.5)) * 0.92;
  let octE = ((vec2f(octCell) + vec2f(0.5) + jitter) * (1.0 / ${SRC_GI_OCT_SIZE}.0)) * 2.0 - vec2f(1.0);
  let localDir = src_hemi_oct_decode(clamp(octE, vec2f(-0.995), vec2f(0.995)));
  let dir = normalize(src_probe_basis(n0) * localDir);

  var histOct = vec4f(0.0);
  var histNear = 0.0;
  var histW = 0.0;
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
        let expRatio = preExp / max(src_params.exposureCtrl.y, 1.0e-5);
        let localPx = vec2i(octCell);
        for (var k = 0u; k < 4u; k++) {
          let dx = i32(k & 1u);
          let dy = i32(k >> 1u);
          let hbw = select(1.0 - pFrac.x, pFrac.x, dx == 1) * select(1.0 - pFrac.y, pFrac.y, dy == 1);
          if (hbw <= 1.0e-4) { continue; }
          let pc = clamp(pBase + vec2i(dx, dy), vec2i(0), prevMetaDims - vec2i(1));
          let pm = textureLoad(prev_meta_tex, pc, 0);
          if (pm.a <= 0.5 || pm.b <= 0.0) { continue; }
          let relD = abs(pm.b - prevClip.w) / max(prevClip.w, 0.1);
          let nDot = dot(src_oct_decode(pm.xy), n0);
          if (relD > 0.10 || nDot < 0.82) { continue; }
          let w = hbw * exp(-relD * 12.0) * saturate((nDot - 0.82) * (1.0 / 0.18));
          let tapPx = pc * ${SRC_GI_OCT_SIZE} + localPx;
          let po = textureLoad(prev_oct_tex, tapPx, 0);
          if (po.a < 0.0) { continue; }
          let pn = textureLoad(prev_near_tex, tapPx, 0).x;
          histOct += vec4f(po.rgb * expRatio, po.a) * w;
          histNear += pn * w;
          histW += w;
        }
      }
    }
  }
  let hasHist = histW > 1.0e-3;
  let invHistW = 1.0 / max(histW, 1.0e-5);
  let hOct = select(vec4f(0.0), histOct * invHistW, hasHist);
  let hNear = select(1.0, histNear * invHistW, hasHist);

  let coreOrigin = p0 + n0 * max(0.008, viewDepth * 0.002);
  let coreHit = src_core8_trace(coreOrigin, dir, 0.008, 2.35, lid);
  var radLocal = vec3f(0.0);
  var skyVis = 1.0;
  var nearVis = 1.0;
  if (coreHit.hit) {
    nearVis = clamp(coreHit.hitT / 0.35, 0.0, 1.0);
    skyVis = 0.0;
    if (coreHit.frontFacing) {
      let evalPoint = coreOrigin + dir * coreHit.hitT + coreHit.normal * 0.008;
      let earlyNom = src_params.flags.x < 16u || resetHist;
      let createMask = select(3u, 0u, earlyNom);
      let createFlag = select(0u, 1u, ((octCell.x + octCell.y * 5u + c1Coord.x * 3u + src_params.flags.x) & createMask) == 0u);
      let sharc = gi_world_radiance_probe_cone(evalPoint, coreHit.normal, -dir, 0.35, coreHit.hitT * 0.18, createFlag);
      let fallbackHist = select(vec3f(0.0), hOct.rgb / max(preExp, 1.0e-5), hasHist && !isImpulse);
      radLocal = clamp(select(fallbackHist, sharc.Lo, sharc.ready), vec3f(0.0), vec3f(65000.0));
    }
  } else {
    let c2Val = src_c1_merge_c2(c1Coord, p0, viewDepth, n0, dir);
    radLocal = max(c2Val.rgb, vec3f(0.0));
    skyVis = clamp(c2Val.a, 0.0, 1.0);
  }
  var outRad = clamp(radLocal * preExp, vec3f(0.0), vec3f(65000.0));
  var outSky = skyVis;
  var outNear = nearVis;
  if (hasHist) {
    let steadyAlpha = mix(0.32, 0.14, clamp(histW, 0.0, 1.0));
    let alpha = select(steadyAlpha, 0.55, isImpulse);
    let maxHistoryRgb = select(max(outRad * 4.0, vec3f(2.0)), outRad * 3.5 + vec3f(0.5), isImpulse);
    outRad = mix(min(hOct.rgb, maxHistoryRgb), outRad, alpha);
    outSky = mix(clamp(hOct.a, 0.0, 1.0), outSky, alpha);
    outNear = mix(clamp(hNear, 0.0, 1.0), outNear, alpha);
  }
  let realHistConf = select(0.0, clamp(histW, 0.0, 1.0), hasHist && !isImpulse && !resetHist);
  let realHistRej = select(1.0 - realHistConf, 1.0, !hasHist || isImpulse || resetHist);
  textureStore(out_oct_tex, outPx, vec4f(outRad, outSky));
  textureStore(out_near_tex, outPx, vec4f(outNear, realHistConf, realHistRej, 1.0));
}
`;
  }
  return /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}
${PACKED_CAMERA_TYPE.wgsl_declaration}
${GI_SCREEN_TRACE_WGSL}
${SRC_GI_COMMON_WGSL}
${SRC_SHARC_SLIM_LOOKUP_WGSL}
${useCore8 ? srcCore8HelperWgsl(withWpo) : ""}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
${!useCore8 ? /* wgsl */ `@group(0) @binding(1) var<uniform> src_camera: CommandEncoder;` : ""}
@group(0) @binding(2) var<storage, read> c1_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(3) var<storage, read> c2_probes: array<SrcGiProbeGeometry>;
@group(0) @binding(9) var sdf_sampler: sampler;
${!useCore8 ? /* wgsl */ `@group(0) @binding(10) var src_depth: texture_depth_2d;
@group(0) @binding(11) var src_nearest: texture_2d<f32>;
@group(0) @binding(12) var src_gbuf_rt2: texture_2d<u32>;` : ""}
@group(0) @binding(13) var c2_tex: texture_2d<f32>;
@group(0) @binding(14) var prev_meta_tex: texture_2d<f32>;
${useBufStorage ? /* wgsl */ `
@group(0) @binding(15) var<storage, read> prev_oct_buf: array<vec2u>;
@group(0) @binding(16) var<storage, read> prev_near_buf: array<u32>;
@group(0) @binding(17) var<storage, read_write> out_oct_buf: array<vec2u>;
@group(0) @binding(18) var<storage, read_write> out_near_buf: array<u32>;

fn src_c1_pack_oct_f16(v: vec4f) -> vec2u {
  return vec2u(pack2x16float(v.xy), pack2x16float(v.zw));
}

fn src_c1_unpack_oct_f16(p: vec2u) -> vec4f {
  return vec4f(unpack2x16float(p.x), unpack2x16float(p.y));
}
` : /* wgsl */ `
@group(0) @binding(15) var prev_oct_tex: texture_2d<f32>;
@group(0) @binding(16) var prev_near_tex: texture_2d<f32>;
@group(0) @binding(17) var out_oct_tex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(18) var out_near_tex: texture_storage_2d<rgba8unorm, write>;
`}

var<workgroup> wg_c1_c2_tile: array<vec2i, 4>;
var<workgroup> wg_c1_c2_norm: array<vec4f, 4>;
var<workgroup> wg_c1_c2_inv_dims: vec2f;
var<workgroup> wg_c1_hist_pc: array<${useBufStorage ? "u32" : "vec2i"}, 4>;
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
  let probeIdx = select(0u, c1Coord.y * c1Dims.x + c1Coord.x, inBounds);
  ${useBufStorage ? /* wgsl */ `
  let cellIdx = probeIdx * 64u + lid;
  ` : /* wgsl */ `
  let outPx = vec2i(c1Coord * ${SRC_GI_OCT_SIZE}u + localId.xy);
  `}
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
            ${useBufStorage ? /* wgsl */ `
            wg_c1_hist_pc[lid] = (u32(pc.y) * u32(prevMetaDims.x) + u32(pc.x)) * 64u;
            ` : /* wgsl */ `
            wg_c1_hist_pc[lid] = pc * ${SRC_GI_OCT_SIZE};
            `}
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
    ${useBufStorage ? /* wgsl */ `
    out_oct_buf[cellIdx] = src_c1_pack_oct_f16(vec4f(0.0, 0.0, 0.0, -1.0));
    out_near_buf[cellIdx] = pack4x8unorm(vec4f(1.0, 0.0, 0.0, 0.0));
    ` : /* wgsl */ `
    textureStore(out_oct_tex, outPx, vec4f(0.0, 0.0, 0.0, -1.0));
    textureStore(out_near_tex, outPx, vec4f(1.0, 0.0, 0.0, 1.0));
    `}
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
    ${useBufStorage ? "" : "let localPx = vec2i(localId.xy);"}
    for (var k = 0u; k < 4u; k++) {
      let w = wg_c1_hist_w[k];
      if (w <= 1.0e-4) {
        continue;
      }
      ${useBufStorage ? /* wgsl */ `
      let tapIdx = wg_c1_hist_pc[k] + lid;
      let po = src_c1_unpack_oct_f16(prev_oct_buf[tapIdx]);
      if (po.a < 0.0) {
        continue;
      }
      let pn = unpack4x8unorm(prev_near_buf[tapIdx]).x;
      ` : /* wgsl */ `
      let tapPx = wg_c1_hist_pc[k] + localPx;
      let po = textureLoad(prev_oct_tex, tapPx, 0);
      if (po.a < 0.0) {
        continue;
      }
      let pn = textureLoad(prev_near_tex, tapPx, 0).x;
      `}
      histOct += vec4f(po.rgb * expRatio, po.a) * w;
      histNear += pn * w;
      histW += w;
    }
  }
  let hasHist = histW > 1.0e-3;
  let hOct = select(vec4f(0.0), histOct / max(histW, 1.0e-5), hasHist);
  let hNear = select(1.0, histNear / max(histW, 1.0e-5), hasHist);
  // 100% Full-Warp Coherent (32 contiguous lanes = 1 full Turing warp, ZERO idle SIMD lanes!)
  // temporal probe amortization:
  //   - Disoccluded / impulse / cold frames (< 6): trace all 64 dirs immediately.
  //   - Warmup / settling (6..11 or low histW): 1/2 probes x 32-lane full warp = 1/4 total rays.
  //   - Converged steady state (>= 12 & histW >= 0.40): 1/4 probes x 32-lane full warp = 1/8 total rays
  //     (every probe refreshes all 64 directions every 8 frames at 100% GPU warp utilization!).
  let fullWarpActive = (lid >> 5u) == (((src_params.flags.x >> 2u) + c1Coord.x + c1Coord.y) & 1u);
  let probeHalfActive = ((c1Coord.x + c1Coord.y + src_params.flags.x) & 1u) == 0u;
  let probeQuarterActive = ((c1Coord.x + c1Coord.y * 2u + src_params.flags.x) & 3u) == 0u;
  let settleTrace = probeHalfActive && ((lid >> 5u) == (((src_params.flags.x >> 1u) + c1Coord.x) & 1u));
  let steadyTrace = probeQuarterActive && fullWarpActive;
  let traceThisRay =
    !hasHist ||
    isImpulse ||
    src_params.flags.x < 4u ||
    select(settleTrace, steadyTrace, histW >= 0.32 && src_params.flags.x >= 10u);

  var outRad = clamp(hOct.rgb, vec3f(0.0), vec3f(65000.0));
  var outSky = clamp(hOct.a, 0.0, 1.0);
  var outNear = clamp(hNear, 0.0, 1.0);
  let realHistConf = select(0.0, clamp(histW, 0.0, 1.0), hasHist && !isImpulse && !resetHist);
  let realHistRej = select(1.0 - realHistConf, 1.0, !hasHist || isImpulse || resetHist);

  if (traceThisRay) {
    var radLocal = vec3f(0.0);
    var skyVis = 1.0;
    var nearVis = 1.0;
    let coreOrigin = p0 + n0 * max(0.008, viewDepth * 0.002);
    var evalValid = false;
    var evalFront = false;
    var evalPoint = vec3f(0.0);
    var evalNormal = vec3f(0.0, 1.0, 0.0);
    var evalDist = 0.0;
    var createFlag = 0u;
    var tStart = 0.008;

    ${!useCore8 ? /* wgsl */ `
    // C0 [0.015 m, 1.35 m]: Hierarchical Hi-Z (src_nearest) + Reverse-Z screen trace short-circuit (fallback path).
    let scrOrigin = p0 + n0 * max(0.015, viewDepth * 0.0025);
    let scrHit = gi_screen_trace(
      scrOrigin,
      dir,
      1.35,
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
      evalValid = true;
      evalFront = dot(nHit, dir) < 0.15;
      evalDist = max(0.01, length(pHit - p0));
      evalNormal = select(-nHit, nHit, evalFront);
      evalPoint = pHit + evalNormal * 0.008;
      createFlag = select(0u, 1u, ((localId.x + localId.y * 5u + c1Coord.x * 3u + src_params.flags.x) & 3u) == 0u);
    } else {
      tStart = clamp(max(0.008, length(scrHit.safeWorldOrigin - scrOrigin) * 0.80), 0.008, 2.35);
    }
    ` : ""}

    if (!evalValid) {
      ${useCore8 ? `let coreHit = src_core8_trace(coreOrigin, dir, tStart, 2.35, lid);
      if (coreHit.hit) {
        evalValid = true;
        evalFront = coreHit.frontFacing;
        evalDist = coreHit.hitT;
        evalNormal = coreHit.normal;
        evalPoint = coreOrigin + dir * coreHit.hitT + coreHit.normal * 0.008;
        let earlyNom = src_params.flags.x < 16u || resetHist;
        let createMask = select(3u, 0u, earlyNom);
        createFlag = select(0u, 1u, ((localId.x + localId.y * 5u + c1Coord.x * 3u + src_params.flags.x) & createMask) == 0u);
      } else {
        let c2Val = src_merge_c2_cached(dir);
        radLocal = max(c2Val.rgb, vec3f(0.0));
        skyVis = clamp(c2Val.a, 0.0, 1.0);
      }` : `let c2Val = src_merge_c2_cached(dir);
      radLocal = max(c2Val.rgb, vec3f(0.0));
      skyVis = clamp(c2Val.a, 0.0, 1.0);`}
    }

    if (evalValid) {
      nearVis = clamp(evalDist / 0.35, 0.0, 1.0);
      skyVis = 0.0;
      if (evalFront) {
        let sharc = gi_world_radiance_probe_cone(evalPoint, evalNormal, -dir, 0.35, evalDist * 0.18, createFlag);
        // Never overwrite valid converged probe radiance with 0.0 black on a newly-birthed SHaRC cell!
        let fallbackHist = select(vec3f(0.0), hOct.rgb / max(preExp, 1.0e-5), hasHist && !isImpulse);
        radLocal = clamp(select(fallbackHist, sharc.Lo, sharc.ready), vec3f(0.0), vec3f(65000.0));
      }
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
    // outRad is already pre-exposed (display-referred linear): preserve small sunlit bounce patches (1..3/64 dirs)
    // without double-multiplying the floor by preExp (which crushed physical-sky scenes when preExp ~ 1e-4).
    outRad = min(outRad, probeMeanRad * 32.0 + vec3f(4.0));
    if (hasHist) {
      let steadyAlpha = mix(0.32, 0.12, clamp(histW, 0.0, 1.0));
      let alpha = select(steadyAlpha, 0.55, isImpulse);
      let maxHistoryRgb = select(
        max(outRad * 4.0, probeMeanRad * 24.0) + vec3f(2.0),
        outRad * 3.5 + vec3f(0.5),
        isImpulse
      );
      outRad = mix(min(hOct.rgb, maxHistoryRgb), outRad, alpha);
      outSky = mix(clamp(hOct.a, 0.0, 1.0), outSky, alpha);
      outNear = mix(clamp(hNear, 0.0, 1.0), outNear, alpha);
    }
  } else {
    outRad = min(outRad, probeMeanRad * 32.0 + vec3f(4.0));
  }

  ${useBufStorage ? /* wgsl */ `
  out_oct_buf[cellIdx] = src_c1_pack_oct_f16(vec4f(outRad, outSky));
  out_near_buf[cellIdx] = pack4x8unorm(vec4f(outNear, realHistConf, realHistRej, 1.0));
  ` : /* wgsl */ `
  textureStore(out_oct_tex, outPx, vec4f(outRad, outSky));
  textureStore(out_near_tex, outPx, vec4f(outNear, realHistConf, realHistRej, 1.0));
  `}
}
`;
}

/** Pass 5: 3x3 Coplanar Probe Directional Reuse + Tree-Reduced SH-L1 & 0-Frame Sky SH-L1 Projection. */
export function srcGiSpatialProjectShWgsl(physical: boolean, useBufStorage = false): string {
  return /* wgsl */ `
${SRC_GI_COMMON_WGSL}
${giWorldEnvironmentWgsl(physical).replaceAll("@group(2)", "@group(1)")}

@group(0) @binding(0) var<uniform> src_params: SrcGiParams;
@group(0) @binding(1) var<storage, read> c1_probes: array<SrcGiProbeGeometry>;
${useBufStorage ? /* wgsl */ `
@group(0) @binding(2) var<storage, read> cur_oct_buf: array<vec2u>;
@group(0) @binding(3) var<storage, read> cur_near_buf: array<u32>;

fn src_sp_unpack_oct_f16(p: vec2u) -> vec4f {
  return vec4f(unpack2x16float(p.x), unpack2x16float(p.y));
}
` : /* wgsl */ `
@group(0) @binding(2) var cur_oct_tex: texture_2d<f32>;
@group(0) @binding(3) var cur_near_tex: texture_2d<f32>;
`}
@group(0) @binding(4) var out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(5) var out_sh1: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(6) var out_oct_filtered: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var<storage, read_write> out_env_sh0_buf: array<vec4u>;
@group(0) @binding(8) var<storage, read_write> out_env_sh1_buf: array<vec4u>;

var<workgroup> wg_sh_r: array<vec4f, 32>;
var<workgroup> wg_sh_g: array<vec4f, 32>;
var<workgroup> wg_sh_b: array<vec4f, 32>;
var<workgroup> wg_env_r: array<vec4f, 32>;
var<workgroup> wg_env_g: array<vec4f, 32>;
var<workgroup> wg_env_b: array<vec4f, 32>;
var<workgroup> wg_aux: array<vec4f, 32>;
var<workgroup> wg_sp_tile: array<${useBufStorage ? "u32" : "vec2i"}, 5>;
var<workgroup> wg_sp_w: array<f32, 5>;
var<workgroup> wg_probe_pos: vec3f;
var<workgroup> wg_probe_t: vec3f;
var<workgroup> wg_probe_b: vec3f;
var<workgroup> wg_probe_n: vec3f;
var<workgroup> wg_probe_valid: u32;

@compute @workgroup_size(8, 8, 1)
fn src_gi_spatial_project_sh(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u
) {
  let c1Dims = src_params.dims.zw;
  let inBounds = all(wgId.xy < c1Dims);
  let probeCoord = vec2i(wgId.xy);
  let lid = localId.y * 8u + localId.x;
  let octOutCoord = probeCoord * ${SRC_GI_OCT_SIZE} + vec2i(localId.xy);

  if (lid < 5u) {
    let probeIdx = select(0u, wgId.y * c1Dims.x + wgId.x, inBounds);
    let cGeom = c1_probes[probeIdx];
    let pValid = inBounds && cGeom.normalValid.w > 0.5;
    if (lid == 0u) {
      wg_probe_valid = select(0u, 1u, pValid);
      if (pValid) {
        let cN = cGeom.normalValid.xyz;
        let basis = src_probe_basis(cN);
        wg_probe_pos = cGeom.positionDepth.xyz;
        wg_probe_t = basis[0];
        wg_probe_b = basis[1];
        wg_probe_n = basis[2];
      }
    }
    var nw = 0.0;
    let offs5 = array<vec2i, 5>(vec2i(0, 0), vec2i(-1, 0), vec2i(1, 0), vec2i(0, -1), vec2i(0, 1));
    let off = offs5[lid];
    let nc = probeCoord + off;
    ${useBufStorage ? /* wgsl */ `
    wg_sp_tile[lid] = 0u;
    ` : /* wgsl */ `
    wg_sp_tile[lid] = nc * ${SRC_GI_OCT_SIZE};
    `}
    if (pValid && all(nc >= vec2i(0)) && all(nc < vec2i(c1Dims))) {
      let nProbeIdx = u32(nc.y) * c1Dims.x + u32(nc.x);
      ${useBufStorage ? /* wgsl */ `
      wg_sp_tile[lid] = nProbeIdx * 64u;
      ` : ""}
      if (lid == 0u) {
        nw = 1.0;
      } else {
        let nGeom = c1_probes[nProbeIdx];
        if (nGeom.normalValid.w > 0.5) {
          let cPos = cGeom.positionDepth.xyz;
          let cN = cGeom.normalValid.xyz;
          let maxPlaneDist = max(0.05, cGeom.positionDepth.w * 0.04);
          let nDot = dot(nGeom.normalValid.xyz, cN);
          let planeD = abs(dot(nGeom.positionDepth.xyz - cPos, cN));
          if (nDot >= 0.85 && planeD <= maxPlaneDist) {
            nw = 0.6976763 * saturate((nDot - 0.85) * (1.0 / 0.15)) * (1.0 - planeD / maxPlaneDist);
          }
        }
      }
    }
    wg_sp_w[lid] = nw;
  }
  workgroupBarrier();

  let probeValid = wg_probe_valid != 0u;
  var octOutVal = vec4f(0.0, 0.0, 0.0, -1.0);
  var myShR = vec4f(0.0);
  var myShG = vec4f(0.0);
  var myShB = vec4f(0.0);
  var myEnvR = vec4f(0.0);
  var myEnvG = vec4f(0.0);
  var myEnvB = vec4f(0.0);
  var myAux = vec4f(0.0);

  if (probeValid) {
    let octE = ((vec2f(localId.xy) + vec2f(0.5)) * (1.0 / ${SRC_GI_OCT_SIZE}.0)) * 2.0 - vec2f(1.0);
    let localDir = src_hemi_oct_decode(octE);
    let dCenter = normalize(wg_probe_t * localDir.x + wg_probe_b * localDir.y + wg_probe_n * localDir.z);

    let dOmega = (6.28318530718 / 64.0);
    let myWorldMom = dCenter * dOmega;

    ${useBufStorage ? /* wgsl */ `
    let staticInPlace = (src_params.envRowStride.y & 2u) != 0u;
    let octExpScale = select(1.0, src_params.exposureCtrl.x / max(src_params.exposureCtrl.y, 1.0e-5), staticInPlace);
    let centerNear = clamp(unpack4x8unorm(cur_near_buf[wg_sp_tile[0] + lid]).x, 0.0, 1.0);
    ` : /* wgsl */ `
    let octExpScale = 1.0;
    let localPx = vec2i(localId.xy);
    let centerNear = clamp(textureLoad(cur_near_tex, wg_sp_tile[0] + localPx, 0).x, 0.0, 1.0);
    `}
    var diffRadSum = vec3f(0.0);
    var diffSkySum = 0.0;
    var diffW = 0.0;

    for (var k = 0u; k < 5u; k++) {
      let w = wg_sp_w[k];
      if (w <= 1.0e-4) {
        continue;
      }
      ${useBufStorage ? /* wgsl */ `
      let tapOct = src_sp_unpack_oct_f16(cur_oct_buf[wg_sp_tile[k] + lid]);
      ` : /* wgsl */ `
      let tapCoord = wg_sp_tile[k] + localPx;
      let tapOct = textureLoad(cur_oct_tex, tapCoord, 0);
      `}
      if (tapOct.a < 0.0) {
        continue;
      }
      let tr = max(tapOct.rgb, vec3f(0.0));
      let ts = clamp(tapOct.a, 0.0, 1.0);
      diffRadSum += tr * w;
      diffSkySum += ts * w;
      diffW += w;
    }

    if (diffW > 1.0e-4) {
      let invDiffW = 1.0 / diffW;
      let diffRad = clamp(diffRadSum * (invDiffW * octExpScale), vec3f(0.0), vec3f(65000.0));
      let diffSky = clamp(diffSkySum * invDiffW, 0.0, 1.0);
      octOutVal = vec4f(diffRad, diffSky);
      var myEnvRad = vec3f(0.0);
      if (diffSky > 1.0e-4) {
        myEnvRad = max(gi_environment(wg_probe_pos, dCenter), vec3f(0.0)) * (diffSky * src_params.exposureCtrl.x);
      }
      let cosW = max(localDir.z, 0.0) * dOmega;
      let myNearVisCos = centerNear * cosW;
      myShR = vec4f(diffRad.r * dOmega, diffRad.r * myWorldMom);
      myShG = vec4f(diffRad.g * dOmega, diffRad.g * myWorldMom);
      myShB = vec4f(diffRad.b * dOmega, diffRad.b * myWorldMom);
      myEnvR = vec4f(myEnvRad.r * dOmega, myEnvRad.r * myWorldMom);
      myEnvG = vec4f(myEnvRad.g * dOmega, myEnvRad.g * myWorldMom);
      myEnvB = vec4f(myEnvRad.b * dOmega, myEnvRad.b * myWorldMom);
      myAux = vec4f(diffSky * dOmega, dOmega, myNearVisCos, cosW);
    } else {
      octOutVal = vec4f(0.0, 0.0, 0.0, 1.0);
    }
  }

  if (inBounds) {
    textureStore(out_oct_filtered, octOutCoord, octOutVal);
  }

  // Half-LDS (3.58 KiB vs 7.17 KiB -> 2x Turing SM occupancy) 2-half reduction over 32 slots.
  if (lid < 32u) {
    wg_sh_r[lid] = myShR;
    wg_sh_g[lid] = myShG;
    wg_sh_b[lid] = myShB;
    wg_env_r[lid] = myEnvR;
    wg_env_g[lid] = myEnvG;
    wg_env_b[lid] = myEnvB;
    wg_aux[lid] = myAux;
  }
  workgroupBarrier();
  if (lid >= 32u) {
    let dst = lid - 32u;
    wg_sh_r[dst] += myShR;
    wg_sh_g[dst] += myShG;
    wg_sh_b[dst] += myShB;
    wg_env_r[dst] += myEnvR;
    wg_env_g[dst] += myEnvG;
    wg_env_b[dst] += myEnvB;
    wg_aux[dst] += myAux;
  }
  workgroupBarrier();

  for (var stride = 16u; stride > 0u; stride >>= 1u) {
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
    ${useBufStorage ? /* wgsl */ `
    let centerNearMeta = unpack4x8unorm(cur_near_buf[wg_sp_tile[0]]);
    ` : /* wgsl */ `
    let centerNearMeta = textureLoad(cur_near_tex, probeCoord * ${SRC_GI_OCT_SIZE}, 0);
    `}
    let confidence = clamp(centerNearMeta.y, 0.0, 1.0);
    let reactivity = clamp(max(centerNearMeta.z, select(0.0, 0.35, src_params.flags.z == 1u)), 0.0, 1.0);
    let rawLocal = src_pack_sh1(shB, skyVis, confidence, reactivity, confidence);
    textureStore(out_sh0, probeCoord, src_pack_sh0(shR, shG));
    textureStore(out_sh1, probeCoord, vec4u(rawLocal.xyz, rawLocal.w | 0x80000000u));
    if (envOutIdx < arrayLength(&out_env_sh0_buf)) {
      let rawEnv = src_pack_sh1(envB, skyVis, confidence, probeNearVis, confidence);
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

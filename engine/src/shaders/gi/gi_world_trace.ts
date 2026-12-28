import { MESH_SDF_BAND_BRIXELS_V1, MESH_SDF_BRICK_BRIXELS_V1, MESH_SDF_BRICK_SPAN_V1 } from "../../assets/MeshSdfFormatV1.js";
import {
  GI_WORLD_LOCAL_FLAG_DYNAMIC,
  GI_WORLD_LOCAL_FLAG_HAS_MIP0,
  GI_WORLD_LOCAL_FLAG_THIN,
  GI_WORLD_LOCAL_INST_AABB_WORDS,
  GI_WORLD_LOCAL_INST_DATA_BASE,
  GI_WORLD_LOCAL_INST_HEADER_BASE,
  GI_WORLD_LOCAL_INST_MAX,
  GI_WORLD_LOCAL_INST_PAYLOAD_BASE,
  GI_WORLD_LOCAL_INST_PAYLOAD_WORDS,
  GI_WORLD_LOCAL_INST_WORDS,
  GI_WORLD_SDF_ATLAS_DEPTH,
  GI_WORLD_SDF_ATLAS_GRID,
  GI_WORLD_SDF_ATLAS_HEIGHT,
  GI_WORLD_SDF_ATLAS_WIDTH,
  GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS,
  GI_WORLD_SDF_COARSE_VOXEL,
  GI_WORLD_SDF_FAR_TABLE_DIM_XZ,
  GI_WORLD_SDF_FAR_TABLE_DIM_Y,
  GI_WORLD_SDF_FAR_VOXEL,
  GI_WORLD_SDF_FINE_VOXEL,
  GI_WORLD_SDF_PAGE_EMPTY,
  GI_WORLD_SDF_PAGE_PARTIAL_BIT,
  GI_WORLD_SDF_PAGE_PROXY_BIT,
  GI_WORLD_SDF_PAGE_SLOT_MASK,
  GI_WORLD_SDF_PAGE_UNKNOWN,
  GI_WORLD_SDF_TABLE_DIM,
  GI_WORLD_SDF_TABLE_SLOTS,
  GI_WORLD_SDF_TILE_BRIXELS,
  GI_WORLD_SDF_TILE_SPAN,
} from "./gi_world_sdf.js";

/**
 * World sparse SDF tracing (Wave 3 W3.1 — Hardware-Trilinear `r8unorm` 3D SDF +
 * AMD FidelityFX Brixelizer `FfxBrixelizerTraverseRaw` faithful MIT port).
 *
 * Shared WGSL entry point `gi_world_trace(o, d, t_max) -> {kind, t, p, n}` (Anchor A2).
 * Three-state semantics (Anchor A3): Hit (0) / Escape (1) / Unknown (2).
 *
 * Key Wave 3 upgrades over legacy r32uint bit-packed atlas:
 * 1. `[256, 256, 96]` `r8unorm` 3D texture per cascade (`12.00 MiB` total, +-0 VRAM):
 *    single hardware-trilinear `textureSampleLevel` per step (`inTile + 0.5 in [0.5, 7.5]`,
 *    zero cross-brick bleed, mathematically equivalent to 8-corner trilinear).
 * 2. GPU-owned page tables (`fineTable`/`coarseTable`) carry `GI_WORLD_SDF_PAGE_EMPTY`
 *    (`0xfffffffeu`) and `GI_WORLD_SDF_PAGE_UNKNOWN` (`0xffffffffu`) directly: empty-brick
 *    Amanatides-Woo DDA executes strictly in L1/L2 page tables with ZERO 3D texture reads.
 * 3. Brixelizer-style tight in-brick sphere-trace loop + 4-tap tetrahedral in-brick normal
 *    (0 page-table lookups on interior hits, 4 taps vs 24-48 textureLoads previously).
 * 4. Coarse cascade expanded to `0.50 m` (`+-40.25 m`, `80.5 m` box) covering Warehouse/Bistro/Sponza.
 */

const FINE_VOXEL = GI_WORLD_SDF_FINE_VOXEL;
const COARSE_VOXEL = GI_WORLD_SDF_COARSE_VOXEL;
const FAR_VOXEL = GI_WORLD_SDF_FAR_VOXEL;
const FINE_PAGE_SPAN = FINE_VOXEL * GI_WORLD_SDF_TILE_SPAN;
const COARSE_PAGE_SPAN = COARSE_VOXEL * GI_WORLD_SDF_TILE_SPAN;
const FAR_PAGE_SPAN = FAR_VOXEL * GI_WORLD_SDF_TILE_SPAN;
const FINE_RADIUS = (GI_WORLD_SDF_TABLE_DIM / 2) * FINE_PAGE_SPAN;
const COARSE_RADIUS = (GI_WORLD_SDF_TABLE_DIM / 2) * COARSE_PAGE_SPAN;
const FAR_RADIUS = (GI_WORLD_SDF_FAR_TABLE_DIM_XZ / 2) * FAR_PAGE_SPAN;
/** Radius around the reference camera that the fine cascade always covers, whatever page the camera sits in
 * (one page short of FINE_RADIUS, 7.35 m). The surface cache's "fine zone" (ray bias, sun-VSM gate) derives from it. */
export const GI_WORLD_TRACE_FINE_GUARANTEED_RADIUS = (GI_WORLD_SDF_TABLE_DIM / 2 - 1) * FINE_PAGE_SPAN;
export const GI_WORLD_TRACE_FAR_RADIUS = FAR_RADIUS;

export const GI_WORLD_TRACE_S_MAX = 112;
export const GI_WORLD_TRACE_WORKGROUP = 32;
export const GI_WORLD_TRACE_RAY_BYTES = 32;
export const GI_WORLD_TRACE_HIT_BYTES = 48;
export const GI_WORLD_TRACE_KIND = Object.freeze({ hit: 0, escape: 1, unknown: 2, clearToEnd: 3 });
/** Bitmask packed into `GiWorldHit.reserved3` (exact small integer in f32). */
export const GI_WORLD_HIT_FLAGS = Object.freeze({
  proxy: 1,
  partial: 2,
  far: 4,
  dynamic: 8,
  localThin: 16,
});

export interface GiWorldLocalObbRecordCpu {
  readonly worldMin: readonly [number, number, number];
  readonly worldMax: readonly [number, number, number];
  readonly worldToObject: readonly number[]; // 12 floats row-major 3x4
  readonly localMin: readonly [number, number, number];
  readonly localMax: readonly [number, number, number];
  readonly minScale: number;
  readonly flags: number;
}

/**
 * Pure CPU exact mirror of Card F5 analytic ray-OBB intersection for unit & T0 verification.
 * Evaluates in object space while preserving exact world-space ray parameter `t`.
 */
export function giWorldTraceLocalObbCpu(
  origin: readonly [number, number, number],
  direction: readonly [number, number, number],
  tMax: number,
  record: GiWorldLocalObbRecordCpu
): { readonly hit: boolean; readonly t: number; readonly normal: readonly [number, number, number] } {
  const speed = Math.hypot(direction[0], direction[1], direction[2]);
  if (!(speed > 0) || !(tMax > 0)) {
    return { hit: false, t: tMax, normal: [0, 1, 0] };
  }
  const m = record.worldToObject;
  const oLoc: [number, number, number] = [
    m[0]! * origin[0] + m[4]! * origin[1] + m[8]! * origin[2] + m[3]!,
    m[1]! * origin[0] + m[5]! * origin[1] + m[9]! * origin[2] + m[7]!,
    m[2]! * origin[0] + m[6]! * origin[1] + m[10]! * origin[2] + m[11]!,
  ];
  const dLoc: [number, number, number] = [
    m[0]! * direction[0] + m[4]! * direction[1] + m[8]! * direction[2],
    m[1]! * direction[0] + m[5]! * direction[1] + m[9]! * direction[2],
    m[2]! * direction[0] + m[6]! * direction[1] + m[10]! * direction[2],
  ];
  let tEnter = 0;
  let tExit = tMax;
  let enterAxis = 0;
  let enterSign = -1;
  for (let a = 0; a < 3; a++) {
    const bMin = record.localMin[a]! - 1e-4;
    const bMax = record.localMax[a]! + 1e-4;
    const d = dLoc[a]!;
    if (Math.abs(d) <= 1e-12) {
      if (oLoc[a]! < bMin || oLoc[a]! > bMax) {
        return { hit: false, t: tMax, normal: [0, 1, 0] };
      }
      continue;
    }
    const inv = 1 / d;
    const t0 = (bMin - oLoc[a]!) * inv;
    const t1 = (bMax - oLoc[a]!) * inv;
    const tLo = Math.min(t0, t1);
    const tHi = Math.max(t0, t1);
    if (tLo > tEnter) {
      tEnter = tLo;
      enterAxis = a;
      enterSign = d > 0 ? -1 : 1;
    }
    tExit = Math.min(tExit, tHi);
    if (tEnter > tExit) {
      return { hit: false, t: tMax, normal: [0, 1, 0] };
    }
  }
  if (tEnter <= 1e-3 / speed || tEnter > tMax) {
    return { hit: false, t: tMax, normal: [0, 1, 0] };
  }
  const nObj: [number, number, number] = [
    enterAxis === 0 ? enterSign : 0,
    enterAxis === 1 ? enterSign : 0,
    enterAxis === 2 ? enterSign : 0,
  ];
  // World normal = (worldToObject_3x3)^T * nObj
  const nx = m[0]! * nObj[0] + m[1]! * nObj[1] + m[2]! * nObj[2];
  const ny = m[4]! * nObj[0] + m[5]! * nObj[1] + m[6]! * nObj[2];
  const nz = m[8]! * nObj[0] + m[9]! * nObj[1] + m[10]! * nObj[2];
  const nLen = Math.hypot(nx, ny, nz);
  return {
    hit: true,
    t: tEnter,
    normal: nLen > 1e-12 ? [nx / nLen, ny / nLen, nz / nLen] : [0, 1, 0],
  };
}

export const GI_WORLD_TRACE_WGSL = /* wgsl */ `
// Ported traversal & R8_UNORM brick sphere-trace from AMD FidelityFX SDK Brixelizer
// (c6efa6bf7f2027b3ec94f28578bb5965eabb9e55, ffx_brixelizer_trace_ops.h, MIT License).
// Copyright (C) 2024 Advanced Micro Devices, Inc.
const GI_WORLD_TRACE_S_MAX: u32 = ${GI_WORLD_TRACE_S_MAX}u;
const GI_WORLD_TRACE_TABLE_DIM: i32 = ${GI_WORLD_SDF_TABLE_DIM};
const GI_WORLD_TRACE_ATLAS_GRID: u32 = ${GI_WORLD_SDF_ATLAS_GRID}u;
const GI_WORLD_TRACE_TILE_BRIXELS: u32 = ${GI_WORLD_SDF_TILE_BRIXELS}u;
const GI_WORLD_TRACE_TILE_SPAN: f32 = ${GI_WORLD_SDF_TILE_SPAN}.0;
const GI_WORLD_TRACE_BAND_VOXELS: f32 = ${MESH_SDF_BAND_BRIXELS_V1}.0;
const GI_WORLD_TRACE_FINE_VOXEL: f32 = ${FINE_VOXEL};
const GI_WORLD_TRACE_COARSE_VOXEL: f32 = ${COARSE_VOXEL};
const GI_WORLD_TRACE_FAR_VOXEL: f32 = ${FAR_VOXEL};
const GI_WORLD_TRACE_FINE_SPAN: f32 = GI_WORLD_TRACE_TILE_SPAN * GI_WORLD_TRACE_FINE_VOXEL;
const GI_WORLD_TRACE_COARSE_SPAN: f32 = GI_WORLD_TRACE_TILE_SPAN * GI_WORLD_TRACE_COARSE_VOXEL;
const GI_WORLD_TRACE_FAR_SPAN: f32 = GI_WORLD_TRACE_TILE_SPAN * GI_WORLD_TRACE_FAR_VOXEL;
const GI_WORLD_TRACE_FINE_RADIUS: f32 = ${FINE_RADIUS};
const GI_WORLD_TRACE_COARSE_RADIUS: f32 = ${COARSE_RADIUS};
const GI_WORLD_TRACE_FAR_RADIUS: f32 = ${FAR_RADIUS};
const GI_WORLD_TRACE_FAR_DIM_XZ: i32 = ${GI_WORLD_SDF_FAR_TABLE_DIM_XZ};
const GI_WORLD_TRACE_FAR_DIM_Y: i32 = ${GI_WORLD_SDF_FAR_TABLE_DIM_Y};
const GI_WORLD_TRACE_COARSE_SLOTS: u32 = ${GI_WORLD_SDF_TABLE_SLOTS}u;
const GI_WORLD_TRACE_COARSE_PLUS_FAR_SLOTS: u32 = ${GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS}u;
const GI_WORLD_TRACE_PAGE_UNKNOWN: u32 = ${GI_WORLD_SDF_PAGE_UNKNOWN}u;
const GI_WORLD_TRACE_PAGE_EMPTY: u32 = ${GI_WORLD_SDF_PAGE_EMPTY}u;
const GI_WORLD_TRACE_PAGE_SLOT_MASK: u32 = ${GI_WORLD_SDF_PAGE_SLOT_MASK}u;
const GI_WORLD_TRACE_PAGE_PROXY_BIT: u32 = ${GI_WORLD_SDF_PAGE_PROXY_BIT}u;
const GI_WORLD_TRACE_PAGE_PARTIAL_BIT: u32 = ${GI_WORLD_SDF_PAGE_PARTIAL_BIT}u;
const GI_WORLD_FINE_ATLAS_INV: vec3f = vec3f(
  ${1 / GI_WORLD_SDF_ATLAS_WIDTH},
  ${1 / GI_WORLD_SDF_ATLAS_HEIGHT},
  ${1 / GI_WORLD_SDF_ATLAS_DEPTH}
);

struct GiWorldHit {
  kind: u32,
  t: f32,
  steps: u32,
  // 1 = hit resolved in the fine (0.10 m) cascade, 0 = coarse (0.50 m) or no hit (R4a).
  fine_level: u32,
  position: vec3f,
  // Distance from position back to the SDF zero set along -normal (hit stand-off: in-band SDF value plus
  // the thin-wall pull-back's normal component). Consumers project with gi_world_hit_surface (R4a).
  standoff: f32,
  normal: vec3f,
  reserved3: f32,
}

@group(0) @binding(0) var<storage, read> gi_world_fine_table: array<u32>;
@group(0) @binding(1) var<storage, read> gi_world_coarse_table: array<u32>;
@group(0) @binding(2) var gi_world_fine_atlas: texture_3d<f32>;
@group(0) @binding(3) var gi_world_coarse_atlas: texture_3d<f32>;
// Active ring-window page origins:
// - legacy 2-level mode ((window[0].w & 8) == 0): [0] = (fineOrigin.xyz, fineValid), [1] = (coarseOrigin.xyz, coarseValid)
// - 3-level L0/L1/L2 mode ((window[0].w & 8) != 0):
//     window[0].xyz = fineOrigin, window[0].w = (fineValid?1:0) | (farValid?2:0) | (coarseValid?4:0) | 8 | ((farOriginY & 0xffff) << 16)
//     window[1].xyz = coarseOrigin, window[1].w = (farOriginX & 0xffff) | ((farOriginZ & 0xffff) << 16)
@group(0) @binding(4) var<uniform> gi_world_window: array<vec4i, 2>;
@group(0) @binding(7) var gi_world_sdf_sampler: sampler;
@group(0) @binding(8) var<storage, read> gi_world_sdf_blob: array<u32>;

fn gi_world_trace_wrap(v: i32, dim: i32) -> i32 {
  return ((v % dim) + dim) % dim;
}

fn gi_world_trace_ring_slot(coord: vec3i, dim: i32) -> u32 {
  let w = vec3i(
    gi_world_trace_wrap(coord.x, dim),
    gi_world_trace_wrap(coord.y, dim),
    gi_world_trace_wrap(coord.z, dim)
  );
  return u32((w.z * dim + w.y) * dim + w.x);
}

fn gi_world_trace_far_ring_slot(coord: vec3i) -> u32 {
  let wx = gi_world_trace_wrap(coord.x, GI_WORLD_TRACE_FAR_DIM_XZ);
  let wy = gi_world_trace_wrap(coord.y, GI_WORLD_TRACE_FAR_DIM_Y);
  let wz = gi_world_trace_wrap(coord.z, GI_WORLD_TRACE_FAR_DIM_XZ);
  return u32((wz * GI_WORLD_TRACE_FAR_DIM_Y + wy) * GI_WORLD_TRACE_FAR_DIM_XZ + wx);
}

fn gi_world_trace_fine_valid() -> bool {
  let w0 = u32(gi_world_window[0].w);
  return select(gi_world_window[0].w != 0, (w0 & 1u) != 0u, (w0 & 8u) != 0u);
}

fn gi_world_trace_coarse_valid() -> bool {
  let w0 = u32(gi_world_window[0].w);
  return select(gi_world_window[1].w != 0, (w0 & 4u) != 0u, (w0 & 8u) != 0u);
}

fn gi_world_trace_has_far() -> bool {
  let w0 = u32(gi_world_window[0].w);
  return (w0 & 8u) != 0u &&
    (w0 & 2u) != 0u &&
    arrayLength(&gi_world_coarse_table) >= GI_WORLD_TRACE_COARSE_PLUS_FAR_SLOTS;
}

fn gi_world_trace_far_origin() -> vec3i {
  let w0 = u32(gi_world_window[0].w);
  let w1 = u32(gi_world_window[1].w);
  let fx = i32(w1 << 16u) >> 16;
  let fy = i32(w0) >> 16;
  let fz = i32(w1) >> 16;
  return vec3i(fx, fy, fz);
}

fn gi_world_trace_coarse_atlas_inv() -> vec3f {
  return vec3f(1.0) / vec3f(textureDimensions(gi_world_coarse_atlas));
}

/** Texel origin of ring slot \`slot\`'s 8x8x8 brick in the 256x256xZ r8unorm 3D atlas. */
fn gi_world_trace_atlas_origin(slot: u32) -> vec3f {
  let perLayer = GI_WORLD_TRACE_ATLAS_GRID * GI_WORLD_TRACE_ATLAS_GRID;
  let layer = slot / perLayer;
  let local = slot % perLayer;
  return vec3f(
    f32((local % GI_WORLD_TRACE_ATLAS_GRID) * GI_WORLD_TRACE_TILE_BRIXELS),
    f32((local / GI_WORLD_TRACE_ATLAS_GRID) * GI_WORLD_TRACE_TILE_BRIXELS),
    f32(layer * GI_WORLD_TRACE_TILE_BRIXELS)
  );
}

/** Single-tap hardware-trilinear in-brick SDF distance (inTile in [0..7] -> uvw in [0.5..7.5],
 * zero cross-brick bleed, matching Brixelizer FfxBrixelizerSampleBrixelDistance). */
fn gi_world_trace_sample_brick(brickOrigin: vec3f, inTile: vec3f, voxel: f32, fine: bool) -> f32 {
  let texelPos = brickOrigin + clamp(inTile, vec3f(0.0), vec3f(GI_WORLD_TRACE_TILE_SPAN)) + vec3f(0.5);
  var raw: f32;
  if fine {
    raw = textureSampleLevel(gi_world_fine_atlas, gi_world_sdf_sampler, texelPos * GI_WORLD_FINE_ATLAS_INV, 0.0).x;
  } else {
    raw = textureSampleLevel(gi_world_coarse_atlas, gi_world_sdf_sampler, texelPos * gi_world_trace_coarse_atlas_inv(), 0.0).x;
  }
  return raw * (GI_WORLD_TRACE_BAND_VOXELS * voxel);
}

/** Looks up toroidal page table entry with zero 3D texture reads:
 * returns:
 *   - slot (< PAGE_EMPTY): resident occupied brick (with optional PROXY_BIT / PARTIAL_BIT)
 *   - PAGE_EMPTY (0xfffffffe): proven-empty air brick
 *   - PAGE_UNKNOWN (0xffffffff): uncomposed / overflow UNKNOWN brick (Anchor A3)
 *   - 0xfffffffdu: outside active toroidal window (valid window) */
const GI_WORLD_TRACE_OUT_OF_WINDOW: u32 = 0xfffffffdu;

fn gi_world_trace_lookup_page_level(page: vec3i, level: u32) -> u32 {
  if level == 0u {
    if !gi_world_trace_fine_valid() {
      return GI_WORLD_TRACE_PAGE_UNKNOWN;
    }
    let half = GI_WORLD_TRACE_TABLE_DIM / 2;
    let delta = page - gi_world_window[0].xyz;
    if any(delta < vec3i(-half)) || any(delta > vec3i(GI_WORLD_TRACE_TABLE_DIM - 1 - half)) {
      return GI_WORLD_TRACE_OUT_OF_WINDOW;
    }
    return gi_world_fine_table[gi_world_trace_ring_slot(page, GI_WORLD_TRACE_TABLE_DIM)];
  }
  if level == 1u {
    if !gi_world_trace_coarse_valid() {
      return GI_WORLD_TRACE_PAGE_UNKNOWN;
    }
    let half = GI_WORLD_TRACE_TABLE_DIM / 2;
    let delta = page - gi_world_window[1].xyz;
    if any(delta < vec3i(-half)) || any(delta > vec3i(GI_WORLD_TRACE_TABLE_DIM - 1 - half)) {
      return GI_WORLD_TRACE_OUT_OF_WINDOW;
    }
    return gi_world_coarse_table[gi_world_trace_ring_slot(page, GI_WORLD_TRACE_TABLE_DIM)];
  }
  if !gi_world_trace_has_far() {
    return GI_WORLD_TRACE_OUT_OF_WINDOW;
  }
  let halfXZ = GI_WORLD_TRACE_FAR_DIM_XZ / 2;
  let halfY = GI_WORLD_TRACE_FAR_DIM_Y / 2;
  let delta = page - gi_world_trace_far_origin();
  let minBound = vec3i(-halfXZ, -halfY, -halfXZ);
  let maxBound = vec3i(
    GI_WORLD_TRACE_FAR_DIM_XZ - 1 - halfXZ,
    GI_WORLD_TRACE_FAR_DIM_Y - 1 - halfY,
    GI_WORLD_TRACE_FAR_DIM_XZ - 1 - halfXZ
  );
  if any(delta < minBound) || any(delta > maxBound) {
    return GI_WORLD_TRACE_OUT_OF_WINDOW;
  }
  return gi_world_coarse_table[GI_WORLD_TRACE_COARSE_SLOTS + gi_world_trace_far_ring_slot(page)];
}

fn gi_world_trace_lookup_page(page: vec3i, fine: bool) -> u32 {
  return gi_world_trace_lookup_page_level(page, select(1u, 0u, fine));
}

/** World-space hardware-trilinear sample at \`worldPos\` on cascade \`level\` (0=L0, 1=L1, 2=L2).
 * Returns \`-1.0\` on UNKNOWN / out-of-window, \`bandWorld\` on proven-EMPTY bricks. */
fn gi_world_trace_sample_level(worldPos: vec3f, level: u32) -> f32 {
  let fine = level == 0u;
  let voxel = select(select(GI_WORLD_TRACE_COARSE_VOXEL, GI_WORLD_TRACE_FINE_VOXEL, fine), GI_WORLD_TRACE_FAR_VOXEL, level == 2u);
  let span = select(select(GI_WORLD_TRACE_COARSE_SPAN, GI_WORLD_TRACE_FINE_SPAN, fine), GI_WORLD_TRACE_FAR_SPAN, level == 2u);
  let page = vec3i(floor(worldPos / span));
  let entry = gi_world_trace_lookup_page_level(page, level);
  if entry == GI_WORLD_TRACE_PAGE_UNKNOWN || entry == GI_WORLD_TRACE_OUT_OF_WINDOW {
    return -1.0;
  }
  if entry == GI_WORLD_TRACE_PAGE_EMPTY {
    return GI_WORLD_TRACE_BAND_VOXELS * voxel;
  }
  let pageOrigin = vec3f(page) * span;
  let inTile = (worldPos - pageOrigin) / voxel;
  return gi_world_trace_sample_brick(gi_world_trace_atlas_origin(entry & GI_WORLD_TRACE_PAGE_SLOT_MASK), inTile, voxel, fine);
}

fn gi_world_trace_sample(worldPos: vec3f, fine: bool) -> f32 {
  return gi_world_trace_sample_level(worldPos, select(1u, 0u, fine));
}

/** Parametric step \`dt\` from \`worldPos\` along \`direction\` to exit brick \`[pageOrigin, pageOrigin + span]\`. */
fn gi_world_trace_tile_exit(worldPos: vec3f, direction: vec3f, pageOrigin: vec3f, span: f32) -> f32 {
  let pageMax = pageOrigin + vec3f(span);
  var exitDt = 1.0e30;
  if abs(direction.x) > 1.0e-12 {
    let axisTarget = select(pageOrigin.x, pageMax.x, direction.x > 0.0);
    exitDt = min(exitDt, (axisTarget - worldPos.x) / direction.x);
  }
  if abs(direction.y) > 1.0e-12 {
    let axisTarget = select(pageOrigin.y, pageMax.y, direction.y > 0.0);
    exitDt = min(exitDt, (axisTarget - worldPos.y) / direction.y);
  }
  if abs(direction.z) > 1.0e-12 {
    let axisTarget = select(pageOrigin.z, pageMax.z, direction.z > 0.0);
    exitDt = min(exitDt, (axisTarget - worldPos.z) / direction.z);
  }
  return max(exitDt, 0.0);
}

/** 4-tap symmetric tetrahedral in-brick hardware-trilinear SDF gradient normal.
 * On an unsigned SDF |x - x0|, symmetric finite differences have the exact outward-to-air sign
 * even near d=0 (never inverting like one-sided forward differences). Stepping back ONLY along
 * the proven open-air ray segment [0, localT] keeps all taps inside the interior half-space,
 * and keeping +grad(d) unflipped guarantees a near-corner hit NEVER flips onto a sunlit exterior. */
fn gi_world_trace_normal_in_brick(
  brickOrigin: vec3f,
  inTile: vec3f,
  raw0: f32,
  localT: f32,
  voxel: f32,
  direction: vec3f,
  fine: bool
) -> vec3f {
  let unitDir = normalize(direction);
  let dVoxels = raw0 * GI_WORLD_TRACE_BAND_VOXELS;
  let maxBack = min(0.38, max(localT, 0.0) / voxel);
  let backOff = min(maxBack, max(0.0, 0.42 - dVoxels));
  let cBase = inTile - unitDir * backOff;
  let e = select(0.25, clamp(0.5 * dVoxels, 0.08, 0.25), backOff < 0.12);
  let c = clamp(cBase, vec3f(e), vec3f(GI_WORLD_TRACE_TILE_SPAN - e));
  let base = brickOrigin + vec3f(0.5);
  let k0 = vec3f(1.0, -1.0, -1.0);
  let k1 = vec3f(-1.0, -1.0, 1.0);
  let k2 = vec3f(-1.0, 1.0, -1.0);
  let k3 = vec3f(1.0, 1.0, 1.0);
  let atlasInv = select(gi_world_trace_coarse_atlas_inv(), GI_WORLD_FINE_ATLAS_INV, fine);
  let u0 = (base + c + k0 * e) * atlasInv;
  let u1 = (base + c + k1 * e) * atlasInv;
  let u2 = (base + c + k2 * e) * atlasInv;
  let u3 = (base + c + k3 * e) * atlasInv;
  var gradient: vec3f;
  if fine {
    gradient =
      k0 * textureSampleLevel(gi_world_fine_atlas, gi_world_sdf_sampler, u0, 0.0).x +
      k1 * textureSampleLevel(gi_world_fine_atlas, gi_world_sdf_sampler, u1, 0.0).x +
      k2 * textureSampleLevel(gi_world_fine_atlas, gi_world_sdf_sampler, u2, 0.0).x +
      k3 * textureSampleLevel(gi_world_fine_atlas, gi_world_sdf_sampler, u3, 0.0).x;
  } else {
    gradient =
      k0 * textureSampleLevel(gi_world_coarse_atlas, gi_world_sdf_sampler, u0, 0.0).x +
      k1 * textureSampleLevel(gi_world_coarse_atlas, gi_world_sdf_sampler, u1, 0.0).x +
      k2 * textureSampleLevel(gi_world_coarse_atlas, gi_world_sdf_sampler, u2, 0.0).x +
      k3 * textureSampleLevel(gi_world_coarse_atlas, gi_world_sdf_sampler, u3, 0.0).x;
  }
  let gLen2 = dot(gradient, gradient);
  if gLen2 < 1.0e-12 {
    return -unitDir;
  }
  let n = gradient * inverseSqrt(gLen2);
  // Unsigned SDF thin-wall guard: a ray along unitDir can only strike a front-facing surface
  // (dot(n, unitDir) <= 0). If the finite-difference stencil straddled a 0.22 m wall/roof midplane,
  // flip n back to the incident interior face so SurfaceCache never fetches the sunlit exterior.
  return select(n, -n, dot(n, unitDir) > 0.05);
}

/**
 * Shared World trace implementation (Anchor A2). Fine cascade (+-8.05 m, 0.10 m voxel) ->
 * Coarse cascade (+-40.25 m, 0.50 m voxel) handoff keeping exact \`t\`.
 * Strict Anchor A3 three-state semantics: Hit / Escape / Unknown.
 */
fn gi_world_trace_local_enabled() -> bool {
  let w0 = u32(gi_world_window[0].w);
  return (w0 & 8u) != 0u && (w0 & 16u) != 0u &&
    arrayLength(&gi_world_fine_table) >= ${GI_WORLD_LOCAL_INST_DATA_BASE}u;
}

fn gi_world_trace_local_count() -> u32 {
  if !gi_world_trace_local_enabled() {
    return 0u;
  }
  return min(gi_world_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE}u], ${GI_WORLD_LOCAL_INST_MAX}u);
}

fn gi_world_trace_blob_byte(pageBase: u32, byteOffset: u32) -> f32 {
  let q = (gi_world_sdf_blob[pageBase + (byteOffset >> 2u)] >> ((byteOffset & 3u) * 8u)) & 255u;
  return f32(q);
}

/** Samples one asset's cooked mip0 Mesh SDF brick at object-space \`local\` inside \`gi_world_sdf_blob\`.
 * Returns vec4f(dObj, gx, gy, gz) using the same 8 trilinear brick corners (x = -1.0 when outside grid or saturated).
 * Reusing the 8 corners for the analytic trilinear gradient avoids 4x tetrahedral re-lookups and cuts WGSL->DXC compile IR ~5x. */
fn gi_world_trace_asset_mip0_sample(local: vec3f, indexBase: u32, pageBase: u32, wantGrad: bool) -> vec4f {
  if indexBase + 8u > arrayLength(&gi_world_sdf_blob) {
    return vec4f(-1.0, 0.0, 0.0, 0.0);
  }
  let center = bitcast<vec3f>(vec3u(
    gi_world_sdf_blob[indexBase],
    gi_world_sdf_blob[indexBase + 1u],
    gi_world_sdf_blob[indexBase + 2u]
  ));
  let h = bitcast<f32>(gi_world_sdf_blob[indexBase + 3u]);
  if !(h > 1.0e-6) {
    return vec4f(-1.0, 0.0, 0.0, 0.0);
  }
  let dimensions = vec3u(
    gi_world_sdf_blob[indexBase + 4u],
    gi_world_sdf_blob[indexBase + 5u],
    gi_world_sdf_blob[indexBase + 6u]
  );
  let coordinate = (local - center) / h;
  let grid = floor(coordinate / ${MESH_SDF_BRICK_SPAN_V1}.0);
  if any(grid < vec3f(0.0)) || any(grid >= vec3f(dimensions)) {
    return vec4f(-1.0, 0.0, 0.0, 0.0);
  }
  let brick = vec3u(grid);
  let key = (brick.z * dimensions.y + brick.y) * dimensions.x + brick.x;
  var begin = 0u;
  var end = gi_world_sdf_blob[indexBase + 7u];
  while begin < end {
    let middle = (begin + end) >> 1u;
    if gi_world_sdf_blob[indexBase + 8u + 2u * middle] < key {
      begin = middle + 1u;
    } else {
      end = middle;
    }
  }
  if !(begin < gi_world_sdf_blob[indexBase + 7u] && gi_world_sdf_blob[indexBase + 8u + 2u * begin] == key) {
    return vec4f(-1.0, 0.0, 0.0, 0.0);
  }
  let side = ${MESH_SDF_BRICK_BRIXELS_V1}u;
  let baseByte = gi_world_sdf_blob[indexBase + 9u + 2u * begin];
  if pageBase + ((baseByte + side * side * side - 1u) >> 2u) >= arrayLength(&gi_world_sdf_blob) {
    return vec4f(-1.0, 0.0, 0.0, 0.0);
  }
  let inBrick = clamp(coordinate - grid * ${MESH_SDF_BRICK_SPAN_V1}.0, vec3f(0.0), vec3f(${MESH_SDF_BRICK_SPAN_V1}.0));
  let c0 = vec3u(min(floor(inBrick), vec3f(${MESH_SDF_BRICK_SPAN_V1 - 1}.0)));
  let f = inBrick - vec3f(c0);
  let sliceStride = side * side;
  let b000 = baseByte + (c0.z * side + c0.y) * side + c0.x;
  let v000 = gi_world_trace_blob_byte(pageBase, b000);
  let v100 = gi_world_trace_blob_byte(pageBase, b000 + 1u);
  let v010 = gi_world_trace_blob_byte(pageBase, b000 + side);
  let v110 = gi_world_trace_blob_byte(pageBase, b000 + side + 1u);
  let v001 = gi_world_trace_blob_byte(pageBase, b000 + sliceStride);
  let v101 = gi_world_trace_blob_byte(pageBase, b000 + sliceStride + 1u);
  let v011 = gi_world_trace_blob_byte(pageBase, b000 + sliceStride + side);
  let v111 = gi_world_trace_blob_byte(pageBase, b000 + sliceStride + side + 1u);
  let c00 = mix(v000, v100, f.x);
  let c10 = mix(v010, v110, f.x);
  let c01 = mix(v001, v101, f.x);
  let c11 = mix(v011, v111, f.x);
  let interpolated = mix(mix(c00, c10, f.y), mix(c01, c11, f.y), f.z);
  if interpolated >= 254.5 {
    return vec4f(-1.0, 0.0, 0.0, 0.0);
  }
  let dist = interpolated * (${MESH_SDF_BAND_BRIXELS_V1}.0 / 255.0) * h;
  if !wantGrad {
    return vec4f(dist, 0.0, 0.0, 0.0);
  }
  let gx = mix(mix(v100 - v000, v110 - v010, f.y), mix(v101 - v001, v111 - v011, f.y), f.z);
  let gy = mix(mix(v010 - v000, v110 - v100, f.x), mix(v011 - v001, v111 - v101, f.x), f.z);
  let gz = mix(mix(v001 - v000, v101 - v100, f.x), mix(v011 - v010, v111 - v110, f.x), f.y);
  return vec4f(dist, gx, gy, gz);
}

fn gi_world_ordered_u32_to_float(u: u32) -> f32 {
  let mask = select(0x80000000u, 0xffffffffu, (u & 0x80000000u) == 0u);
  return bitcast<f32>(u ^ mask);
}

/** Card F5: 2-stage non-nested OBB filter -> single-candidate mip0 Mesh SDF refinement for 0-frame
 * dynamic occluders (shutter / moving box) and near-field < 10 cm thin static geometry.
 * Global union AABB early-out + single nearest mip0 candidate + deferred normal matrix reload keep
 * Plane-2 Roofline-tight and prevent DXC 2x loop unroll ISA/VGPR inflation across GI/SSSR callers. */
fn gi_world_trace_local_instances(
  origin: vec3f,
  direction: vec3f,
  tMax: f32,
  invSpeed: f32,
  computeNormal: bool
) -> GiWorldHit {
  var best: GiWorldHit;
  best.kind = ${GI_WORLD_TRACE_KIND.clearToEnd}u;
  best.t = tMax;
  let localCount = gi_world_trace_local_count();
  if localCount == 0u {
    return best;
  }
  let hasX = abs(direction.x) > 1.0e-12;
  let hasY = abs(direction.y) > 1.0e-12;
  let hasZ = abs(direction.z) > 1.0e-12;
  let invDirW = vec3f(
    select(0.0, 1.0 / direction.x, hasX),
    select(0.0, 1.0 / direction.y, hasY),
    select(0.0, 1.0 / direction.z, hasZ)
  );
  // Global union AABB early-out (0 loop iterations for rays missing all Plane-2 instances).
  let uMin = vec3f(
    gi_world_ordered_u32_to_float(gi_world_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 4}u]),
    gi_world_ordered_u32_to_float(gi_world_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 5}u]),
    gi_world_ordered_u32_to_float(gi_world_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 6}u])
  );
  let uMax = vec3f(
    gi_world_ordered_u32_to_float(gi_world_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 7}u]),
    gi_world_ordered_u32_to_float(gi_world_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 8}u]),
    gi_world_ordered_u32_to_float(gi_world_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 9}u])
  );
  var uEnter = 0.0;
  var uExit = tMax;
  if hasX {
    let tx0 = (uMin.x - origin.x) * invDirW.x;
    let tx1 = (uMax.x - origin.x) * invDirW.x;
    uEnter = max(uEnter, min(tx0, tx1));
    uExit = min(uExit, max(tx0, tx1));
  } else if origin.x < uMin.x || origin.x > uMax.x {
    return best;
  }
  if hasY {
    let ty0 = (uMin.y - origin.y) * invDirW.y;
    let ty1 = (uMax.y - origin.y) * invDirW.y;
    uEnter = max(uEnter, min(ty0, ty1));
    uExit = min(uExit, max(ty0, ty1));
  } else if origin.y < uMin.y || origin.y > uMax.y {
    return best;
  }
  if hasZ {
    let tz0 = (uMin.z - origin.z) * invDirW.z;
    let tz1 = (uMax.z - origin.z) * invDirW.z;
    uEnter = max(uEnter, min(tz0, tz1));
    uExit = min(uExit, max(tz0, tz1));
  } else if origin.z < uMin.z || origin.z > uMax.z {
    return best;
  }
  if uEnter > uExit {
    return best;
  }

  var tBest = tMax;
  var bestNObj = vec3f(0.0, 1.0, 0.0);
  var bestPayBase = 0xffffffffu;

  // Stage 1 (SoA 32 B AABB scan -> cold 96 B OBB payload only on AABB hit; 4x denser L1 cache lines):
  var candIdx = 0xffffffffu;
  var candEnter = 1.0e30;
  var candExit = 0.0;
  var candFaceN = vec3f(0.0, 1.0, 0.0);

  for (var idx = 0u; idx < localCount; idx++) {
    let aabbBase = ${GI_WORLD_LOCAL_INST_DATA_BASE}u + idx * ${GI_WORLD_LOCAL_INST_AABB_WORDS}u;
    let payBase = ${GI_WORLD_LOCAL_INST_PAYLOAD_BASE}u + idx * ${GI_WORLD_LOCAL_INST_PAYLOAD_WORDS}u;
    if payBase + ${GI_WORLD_LOCAL_INST_PAYLOAD_WORDS}u > arrayLength(&gi_world_fine_table) {
      break;
    }
    let wMin = vec3f(
      bitcast<f32>(gi_world_fine_table[aabbBase + 0u]),
      bitcast<f32>(gi_world_fine_table[aabbBase + 1u]),
      bitcast<f32>(gi_world_fine_table[aabbBase + 2u])
    );
    let wMax = vec3f(
      bitcast<f32>(gi_world_fine_table[aabbBase + 4u]),
      bitcast<f32>(gi_world_fine_table[aabbBase + 5u]),
      bitcast<f32>(gi_world_fine_table[aabbBase + 6u])
    );
    var wEnter = 0.0;
    var wExit = tBest;
    if hasX {
      let tx0 = (wMin.x - origin.x) * invDirW.x;
      let tx1 = (wMax.x - origin.x) * invDirW.x;
      wEnter = max(wEnter, min(tx0, tx1));
      wExit = min(wExit, max(tx0, tx1));
    } else if origin.x < wMin.x || origin.x > wMax.x {
      continue;
    }
    if hasY {
      let ty0 = (wMin.y - origin.y) * invDirW.y;
      let ty1 = (wMax.y - origin.y) * invDirW.y;
      wEnter = max(wEnter, min(ty0, ty1));
      wExit = min(wExit, max(ty0, ty1));
    } else if origin.y < wMin.y || origin.y > wMax.y {
      continue;
    }
    if hasZ {
      let tz0 = (wMin.z - origin.z) * invDirW.z;
      let tz1 = (wMax.z - origin.z) * invDirW.z;
      wEnter = max(wEnter, min(tz0, tz1));
      wExit = min(wExit, max(tz0, tz1));
    } else if origin.z < wMin.z || origin.z > wMax.z {
      continue;
    }
    if wEnter > wExit {
      continue;
    }

    let r0 = vec4f(
      bitcast<f32>(gi_world_fine_table[payBase + 0u]),
      bitcast<f32>(gi_world_fine_table[payBase + 1u]),
      bitcast<f32>(gi_world_fine_table[payBase + 2u]),
      bitcast<f32>(gi_world_fine_table[payBase + 3u])
    );
    let r1 = vec4f(
      bitcast<f32>(gi_world_fine_table[payBase + 4u]),
      bitcast<f32>(gi_world_fine_table[payBase + 5u]),
      bitcast<f32>(gi_world_fine_table[payBase + 6u]),
      bitcast<f32>(gi_world_fine_table[payBase + 7u])
    );
    let r2 = vec4f(
      bitcast<f32>(gi_world_fine_table[payBase + 8u]),
      bitcast<f32>(gi_world_fine_table[payBase + 9u]),
      bitcast<f32>(gi_world_fine_table[payBase + 10u]),
      bitcast<f32>(gi_world_fine_table[payBase + 11u])
    );
    let oLoc = r0.xyz * origin.x + r1.xyz * origin.y + r2.xyz * origin.z + vec3f(r0.w, r1.w, r2.w);
    let dLoc = r0.xyz * direction.x + r1.xyz * direction.y + r2.xyz * direction.z;

    let lMin = vec3f(
      bitcast<f32>(gi_world_fine_table[payBase + 12u]),
      bitcast<f32>(gi_world_fine_table[payBase + 13u]),
      bitcast<f32>(gi_world_fine_table[payBase + 14u])
    ) - vec3f(1.0e-4);
    let lMax = vec3f(
      bitcast<f32>(gi_world_fine_table[payBase + 16u]),
      bitcast<f32>(gi_world_fine_table[payBase + 17u]),
      bitcast<f32>(gi_world_fine_table[payBase + 18u])
    ) + vec3f(1.0e-4);

    var tEnter = 0.0;
    var tExit = tBest;
    var obbFaceN = vec3f(-1.0, 0.0, 0.0);
    if abs(dLoc.x) > 1.0e-12 {
      let invX = 1.0 / dLoc.x;
      let tx0 = (lMin.x - oLoc.x) * invX;
      let tx1 = (lMax.x - oLoc.x) * invX;
      let tLo = min(tx0, tx1);
      if tLo > tEnter {
        tEnter = tLo;
        obbFaceN = vec3f(select(1.0, -1.0, dLoc.x > 0.0), 0.0, 0.0);
      }
      tExit = min(tExit, max(tx0, tx1));
    } else if oLoc.x < lMin.x || oLoc.x > lMax.x {
      continue;
    }
    if abs(dLoc.y) > 1.0e-12 {
      let invY = 1.0 / dLoc.y;
      let ty0 = (lMin.y - oLoc.y) * invY;
      let ty1 = (lMax.y - oLoc.y) * invY;
      let tLo = min(ty0, ty1);
      if tLo > tEnter {
        tEnter = tLo;
        obbFaceN = vec3f(0.0, select(1.0, -1.0, dLoc.y > 0.0), 0.0);
      }
      tExit = min(tExit, max(ty0, ty1));
    } else if oLoc.y < lMin.y || oLoc.y > lMax.y {
      continue;
    }
    if abs(dLoc.z) > 1.0e-12 {
      let invZ = 1.0 / dLoc.z;
      let tz0 = (lMin.z - oLoc.z) * invZ;
      let tz1 = (lMax.z - oLoc.z) * invZ;
      let tLo = min(tz0, tz1);
      if tLo > tEnter {
        tEnter = tLo;
        obbFaceN = vec3f(0.0, 0.0, select(1.0, -1.0, dLoc.z > 0.0));
      }
      tExit = min(tExit, max(tz0, tz1));
    } else if oLoc.z < lMin.z || oLoc.z > lMax.z {
      continue;
    }
    if tEnter > tExit {
      continue;
    }

    let recFlags = gi_world_fine_table[aabbBase + 3u];
    let mip0Index = gi_world_fine_table[payBase + 15u];
    let mip0Page = gi_world_fine_table[payBase + 19u];
    let hasMip0 = (recFlags & ${GI_WORLD_LOCAL_FLAG_HAS_MIP0}u) != 0u &&
      mip0Index != 0xffffffffu && mip0Page != 0xffffffffu &&
      mip0Index + 8u <= arrayLength(&gi_world_sdf_blob);

    if hasMip0 {
      if tEnter < candEnter {
        candIdx = idx;
        candEnter = tEnter;
        candExit = tExit;
        candFaceN = obbFaceN;
      }
    } else if tEnter > 1.0e-3 * invSpeed && tEnter < tBest {
      let isDynamic = (recFlags & ${GI_WORLD_LOCAL_FLAG_DYNAMIC}u) != 0u;
      tBest = tEnter;
      best.kind = ${GI_WORLD_TRACE_KIND.hit}u;
      best.t = tEnter;
      best.steps = 1u;
      best.fine_level = 1u;
      best.position = origin + direction * tEnter;
      best.standoff = 0.0;
      best.reserved3 = f32(select(${GI_WORLD_HIT_FLAGS.localThin}u, ${GI_WORLD_HIT_FLAGS.dynamic}u, isDynamic));
      bestPayBase = payBase;
      bestNObj = obbFaceN;
    }
  }

  // Stage 2 (single nearest mip0 candidate, zero outer loop -> eliminates DXC 2x unroll ISA bloat):
  if candIdx != 0xffffffffu && candEnter < tBest {
    let tExit = min(candExit, tBest);
    if candEnter <= tExit {
      let candAabbBase = ${GI_WORLD_LOCAL_INST_DATA_BASE}u + candIdx * ${GI_WORLD_LOCAL_INST_AABB_WORDS}u;
      let candPayBase = ${GI_WORLD_LOCAL_INST_PAYLOAD_BASE}u + candIdx * ${GI_WORLD_LOCAL_INST_PAYLOAD_WORDS}u;
      let recFlags = gi_world_fine_table[candAabbBase + 3u];
      let minScale = bitcast<f32>(gi_world_fine_table[candAabbBase + 7u]);
      let r0 = vec4f(
        bitcast<f32>(gi_world_fine_table[candPayBase + 0u]),
        bitcast<f32>(gi_world_fine_table[candPayBase + 1u]),
        bitcast<f32>(gi_world_fine_table[candPayBase + 2u]),
        bitcast<f32>(gi_world_fine_table[candPayBase + 3u])
      );
      let r1 = vec4f(
        bitcast<f32>(gi_world_fine_table[candPayBase + 4u]),
        bitcast<f32>(gi_world_fine_table[candPayBase + 5u]),
        bitcast<f32>(gi_world_fine_table[candPayBase + 6u]),
        bitcast<f32>(gi_world_fine_table[candPayBase + 7u])
      );
      let r2 = vec4f(
        bitcast<f32>(gi_world_fine_table[candPayBase + 8u]),
        bitcast<f32>(gi_world_fine_table[candPayBase + 9u]),
        bitcast<f32>(gi_world_fine_table[candPayBase + 10u]),
        bitcast<f32>(gi_world_fine_table[candPayBase + 11u])
      );
      let oLoc = r0.xyz * origin.x + r1.xyz * origin.y + r2.xyz * origin.z + vec3f(r0.w, r1.w, r2.w);
      let dLoc = r0.xyz * direction.x + r1.xyz * direction.y + r2.xyz * direction.z;
      let mip0Index = gi_world_fine_table[candPayBase + 15u];
      let mip0Page = gi_world_fine_table[candPayBase + 19u];
      let hObj = bitcast<f32>(gi_world_sdf_blob[mip0Index + 3u]);
      let dLocLen = max(length(dLoc), 1.0e-6);
      let localHitEpsObj = clamp(0.42 * hObj, 0.002 / max(minScale, 1e-4), 0.035 / max(minScale, 1e-4));
      let minStepObj = max(0.35 * hObj, 0.003 / max(minScale, 1e-4));
      let isDynamic = (recFlags & ${GI_WORLD_LOCAL_FLAG_DYNAMIC}u) != 0u;
      let hitFlagBits = f32(select(${GI_WORLD_HIT_FLAGS.localThin}u, ${GI_WORLD_HIT_FLAGS.dynamic}u, isDynamic));
      var tCur = select(candEnter, max(candEnter, (0.65 * localHitEpsObj) / dLocLen), candEnter <= 1.0e-4);
      for (var s = 0u; s < 8u; s++) {
        if tCur > tExit || tCur >= tBest {
          break;
        }
        let pLoc = oLoc + dLoc * tCur;
        let sample = gi_world_trace_asset_mip0_sample(pLoc, mip0Index, mip0Page, computeNormal);
        let dObj = sample.x;
        if dObj < 0.0 {
          tCur += (minStepObj * 2.0) / dLocLen;
          continue;
        }
        if dObj < localHitEpsObj {
          tBest = tCur;
          best.kind = ${GI_WORLD_TRACE_KIND.hit}u;
          best.t = tCur;
          best.steps = s + 1u;
          best.fine_level = 1u;
          best.position = origin + direction * tCur;
          best.standoff = max(dObj * minScale, 0.0);
          best.reserved3 = hitFlagBits;
          bestPayBase = candPayBase;
          let gObj = sample.yzw;
          bestNObj = select(candFaceN, gObj, dot(gObj, gObj) > 1.0e-8);
          break;
        }
        tCur += max(0.95 * dObj, 0.25 * localHitEpsObj) / dLocLen;
      }
    }
  }
  if computeNormal && best.kind == ${GI_WORLD_TRACE_KIND.hit}u && bestPayBase != 0xffffffffu {
    let br0 = vec3f(
      bitcast<f32>(gi_world_fine_table[bestPayBase + 0u]),
      bitcast<f32>(gi_world_fine_table[bestPayBase + 1u]),
      bitcast<f32>(gi_world_fine_table[bestPayBase + 2u])
    );
    let br1 = vec3f(
      bitcast<f32>(gi_world_fine_table[bestPayBase + 4u]),
      bitcast<f32>(gi_world_fine_table[bestPayBase + 5u]),
      bitcast<f32>(gi_world_fine_table[bestPayBase + 6u])
    );
    let br2 = vec3f(
      bitcast<f32>(gi_world_fine_table[bestPayBase + 8u]),
      bitcast<f32>(gi_world_fine_table[bestPayBase + 9u]),
      bitcast<f32>(gi_world_fine_table[bestPayBase + 10u])
    );
    let nW = vec3f(dot(br0, bestNObj), dot(br1, bestNObj), dot(br2, bestNObj));
    let nLen = length(nW);
    best.normal = select(-direction * invSpeed, nW / nLen, nLen > 1.0e-8);
  }
  return best;
}

fn gi_world_trace_sdf_only_impl(
  origin: vec3f,
  direction: vec3f,
  tMax: f32,
  fineMaxT: f32,
  computeNormal: bool,
  strictBroad: bool
) -> GiWorldHit {
  var hit: GiWorldHit;
  let speed = length(direction);
  if !(speed > 0.0) || !(tMax > 0.0) {
    hit.kind = ${GI_WORLD_TRACE_KIND.unknown}u;
    return hit;
  }
  let invSpeed = 1.0 / speed;
  let traceMaxT = tMax;
  let hasX = abs(direction.x) > 1.0e-12;
  let hasY = abs(direction.y) > 1.0e-12;
  let hasZ = abs(direction.z) > 1.0e-12;
  let invDir = vec3f(
    select(0.0, 1.0 / direction.x, hasX),
    select(0.0, 1.0 / direction.y, hasY),
    select(0.0, 1.0 / direction.z, hasZ)
  );
  let stepDir = vec3i(
    select(-1, 1, direction.x >= 0.0),
    select(-1, 1, direction.y >= 0.0),
    select(-1, 1, direction.z >= 0.0)
  );
  let boundOff = vec3f(
    select(0.0, 1.0, direction.x >= 0.0),
    select(0.0, 1.0, direction.y >= 0.0),
    select(0.0, 1.0, direction.z >= 0.0)
  );

  let maxLevel = select(1u, 2u, gi_world_trace_has_far());
  var t = 0.0;
  var level = 0u;
  var steps = 0u;
  var hasProvenStep = false;
  loop {
    if t >= traceMaxT {
      hit.kind = select(${GI_WORLD_TRACE_KIND.unknown}u, ${GI_WORLD_TRACE_KIND.clearToEnd}u, hasProvenStep);
      hit.t = t;
      hit.steps = steps;
      return hit;
    }
    if steps >= GI_WORLD_TRACE_S_MAX {
      hit.kind = ${GI_WORLD_TRACE_KIND.unknown}u;
      hit.t = t;
      hit.steps = steps;
      return hit;
    }
    let fine = level == 0u;
    let far = level == 2u;
    if strictBroad&&far{hit.kind=${GI_WORLD_TRACE_KIND.unknown}u;hit.t=t;hit.steps=steps;return hit;}
    let fineLimit = min(GI_WORLD_TRACE_COARSE_RADIUS, fineMaxT);
    if fine && t >= fineLimit {
      level = 1u;
      continue;
    }
    let tLimit = select(traceMaxT, min(traceMaxT, fineLimit), fine);
    let worldPos = origin + direction * t;
    let voxel = select(select(GI_WORLD_TRACE_COARSE_VOXEL, GI_WORLD_TRACE_FINE_VOXEL, fine), GI_WORLD_TRACE_FAR_VOXEL, far);
    let span = select(select(GI_WORLD_TRACE_COARSE_SPAN, GI_WORLD_TRACE_FINE_SPAN, fine), GI_WORLD_TRACE_FAR_SPAN, far);
    var page = vec3i(floor(worldPos / span));
    let entry = gi_world_trace_lookup_page_level(page, level);

    if entry == GI_WORLD_TRACE_PAGE_EMPTY {
      // Zero-texture-read Amanatides-Woo 3D per-brick DDA across L0/L1/L2 page table.
      hasProvenStep = true;
      let tDelta = vec3f(
        select(1.0e30, abs(span * invDir.x), hasX),
        select(1.0e30, abs(span * invDir.y), hasY),
        select(1.0e30, abs(span * invDir.z), hasZ)
      );
      let nextBound = (vec3f(page) + boundOff) * span;
      var tMaxAxis = vec3f(
        select(1.0e30, t + max((nextBound.x - worldPos.x) * invDir.x, 0.0), hasX),
        select(1.0e30, t + max((nextBound.y - worldPos.y) * invDir.y, 0.0), hasY),
        select(1.0e30, t + max((nextBound.z - worldPos.z) * invDir.z, 0.0), hasZ)
      );
      var tExit = t;
      loop {
        if tMaxAxis.x <= tMaxAxis.y && tMaxAxis.x <= tMaxAxis.z {
          tExit = tMaxAxis.x;
          tMaxAxis.x += tDelta.x;
          page.x += stepDir.x;
        } else if tMaxAxis.y <= tMaxAxis.z {
          tExit = tMaxAxis.y;
          tMaxAxis.y += tDelta.y;
          page.y += stepDir.y;
        } else {
          tExit = tMaxAxis.z;
          tMaxAxis.z += tDelta.z;
          page.z += stepDir.z;
        }
        steps++;
        if tExit >= tLimit || steps >= GI_WORLD_TRACE_S_MAX {
          break;
        }
        if gi_world_trace_lookup_page_level(page, level) != GI_WORLD_TRACE_PAGE_EMPTY {
          break;
        }
      }
      t = max(t, tExit) + (1.0e-3 * voxel) * invSpeed;
      continue;
    }

    if entry == GI_WORLD_TRACE_OUT_OF_WINDOW {
      if level < maxLevel {
        level++;
        continue;
      }
      hit.kind = select(${GI_WORLD_TRACE_KIND.unknown}u, ${GI_WORLD_TRACE_KIND.escape}u, hasProvenStep);
      hit.t = t;
      hit.steps = steps;
      return hit;
    }

    if entry == GI_WORLD_TRACE_PAGE_UNKNOWN {
      // Anchor A3: never escalate an uncomposed page into a coarser cascade (which culls small blockers)
      // or count it as proven traversal progress toward ESCAPE.
      hit.kind = ${GI_WORLD_TRACE_KIND.unknown}u;
      hit.t = t;
      hit.steps = steps;
      return hit;
    }

    // Occupied brick: Brixelizer-style tight in-brick hardware-trilinear sphere-trace
    // (zero repeated page-table lookups while marching inside the same 8x8x8 brick).
    let partialBrick = (entry & GI_WORLD_TRACE_PAGE_PARTIAL_BIT) != 0u;
    let proxyBrick = (entry & GI_WORLD_TRACE_PAGE_PROXY_BIT) != 0u;
    // Every actually traversed occupied brick, not merely the final hit,
    // must have retained ordinary coverage. Proxy/partial cannot clear a
    // prefix of a later apparently complete source hit.
    if strictBroad&&(partialBrick||proxyBrick){hit.kind=${GI_WORLD_TRACE_KIND.unknown}u;hit.t=t;hit.steps=steps;return hit;}
    let pageOrigin = vec3f(page) * span;
    let brickOrigin = gi_world_trace_atlas_origin(entry & GI_WORLD_TRACE_PAGE_SLOT_MASK);
    let invVoxel = 1.0 / voxel;
    // Fine (0.10 m): 0.60*voxel (0.06 m) waterproofs 0.10-0.20 m thin slabs against Jensen floor.
    // Coarse (0.50 m) & Far (2.00 m): 0.50*voxel waterproofs enclosed room/building slabs against sky tunneling.
    let hitEps = select(0.50 * voxel, 0.60 * voxel, fine);
    let grazeMin = select(0.36 * voxel, 0.45 * voxel, fine);
    let brickExitT = min(tLimit, t + gi_world_trace_tile_exit(worldPos, direction, pageOrigin, span));
    var localT = t;
    var exitedBrick = false;
    for (var inner = 0u; inner < 8u; inner++) {
      if localT >= traceMaxT {
        hit.kind = select(${GI_WORLD_TRACE_KIND.clearToEnd}u, ${GI_WORLD_TRACE_KIND.unknown}u, partialBrick || !hasProvenStep);
        hit.t = localT;
        hit.steps = steps;
        return hit;
      }
      if steps >= GI_WORLD_TRACE_S_MAX {
        hit.kind = ${GI_WORLD_TRACE_KIND.unknown}u;
        hit.t = localT;
        hit.steps = steps;
        return hit;
      }
      let p = origin + direction * localT;
      let inTile = (p - pageOrigin) * invVoxel;
      let distance = gi_world_trace_sample_brick(brickOrigin, inTile, voxel, fine);
      steps++;
      if !(distance >= 0.0 && distance < 1.0e30) {
        hit.kind = ${GI_WORLD_TRACE_KIND.unknown}u;
        hit.t = localT;
        hit.steps = steps;
        return hit;
      }
      if !partialBrick {
        hasProvenStep = true;
      }
      if distance < hitEps {
        // Restrict grazeMin pierce-skip to fine diffuse/cone rays (computeNormal == true) so
        // sun shadow rays (computeNormal == false) stay 100% watertight on 0.22 m thin walls/lintels.
        let nearOriginEscape = localT < 1.5 * hitEps && distance > 0.06 * voxel;
        if nearOriginEscape || (!strictBroad && fine && computeNormal && distance >= grazeMin) {
          let probeWorld = min(0.25 * voxel, 0.5 * distance);
          let probeOffset = (direction * invSpeed) * (probeWorld * invVoxel);
          let probeInTile = inTile + probeOffset;
          var dAhead = -1.0;
          if all(probeInTile >= vec3f(0.0)) && all(probeInTile <= vec3f(GI_WORLD_TRACE_TILE_SPAN)) {
            dAhead = gi_world_trace_sample_brick(brickOrigin, probeInTile, voxel, fine);
          } else if nearOriginEscape {
            dAhead = gi_world_trace_sample_level(p + (direction * invSpeed) * probeWorld, level);
          }
          let minIncrease = select(0.02 * voxel, max(0.001 * voxel, 0.02 * probeWorld), nearOriginEscape);
          if dAhead > distance + minIncrease {
            localT += (0.5 * distance) * invSpeed;
            if localT > brickExitT {
              exitedBrick = true;
              break;
            }
            continue;
          }
        }
        hit.kind = ${GI_WORLD_TRACE_KIND.hit}u;
        hit.t = localT;
        hit.steps = steps;
        hit.fine_level = select(0u, 1u, fine);
        hit.reserved3 = f32(select(0u, 1u, proxyBrick) | select(0u, 2u, partialBrick) | select(0u, 4u, far));
        if computeNormal {
          let raw0 = distance / (GI_WORLD_TRACE_BAND_VOXELS * voxel);
          hit.normal = gi_world_trace_normal_in_brick(brickOrigin, inTile, raw0, localT, voxel, direction, fine);
          // Pull thin-wall hits slightly toward the incident side so SurfaceCache cell lookup stays on the hit face.
          let pullBack = select(0.0, min(0.25 * voxel, localT * 0.25), raw0 * GI_WORLD_TRACE_BAND_VOXELS < 0.30);
          hit.position = p - (direction * invSpeed) * pullBack;
          hit.standoff = max(distance, 0.0) + pullBack * abs(dot(direction * invSpeed, hit.normal));
        } else {
          hit.position = p;
          hit.standoff = max(distance, 0.0);
        }
        return hit;
      }
      localT += 0.99 * distance * invSpeed;
      if localT >= brickExitT {
        exitedBrick = true;
        break;
      }
    }
    if exitedBrick && partialBrick {
      // Anchor A3: a partial brick omitted at least one occluder; never escalate to a coarser
      // cascade where that occluder may be culled into PAGE_EMPTY (localT >= brickExitT also covers tMax).
      hit.kind = ${GI_WORLD_TRACE_KIND.unknown}u;
      hit.t = localT;
      hit.steps = steps;
      return hit;
    }
    t = select(localT, max(localT, brickExitT + (1.0e-3 * voxel) * invSpeed), exitedBrick);
  }
  // Explicit fail-closed result for validators that do not prove the loop is endless.
  hit.kind = ${GI_WORLD_TRACE_KIND.unknown}u;return hit;
}

fn gi_world_trace_sdf_only(origin:vec3f,direction:vec3f,tMax:f32,fineMaxT:f32,computeNormal:bool)->GiWorldHit{
 return gi_world_trace_sdf_only_impl(origin,direction,tMax,fineMaxT,computeNormal,false);
}
fn gi_world_trace_impl(
  origin: vec3f,
  direction: vec3f,
  tMax: f32,
  fineMaxT: f32,
  computeNormal: bool
) -> GiWorldHit {
  let speed = length(direction);
  if !(speed > 0.0) || !(tMax > 0.0) {
    var bad: GiWorldHit;
    bad.kind = ${GI_WORLD_TRACE_KIND.unknown}u;
    return bad;
  }
  let invSpeed = 1.0 / speed;
  // Trace static Plane-1 World SDF first so Plane-2 clamps its tMax to the nearest static wall
  // (eliminates occluded OBB/mip0 work behind walls AND frees 12 live localHit VGPRs during SDF march).
  let sdfHit = gi_world_trace_sdf_only(origin, direction, tMax, fineMaxT, computeNormal);
  let localTMax = select(tMax, sdfHit.t, sdfHit.kind == ${GI_WORLD_TRACE_KIND.hit}u);
  let localHit = gi_world_trace_local_instances(origin, direction, localTMax, invSpeed, computeNormal);
  if localHit.kind == ${GI_WORLD_TRACE_KIND.hit}u && (sdfHit.kind != ${GI_WORLD_TRACE_KIND.hit}u || localHit.t <= sdfHit.t) {
    return localHit;
  }
  return sdfHit;
}

fn gi_world_trace(origin: vec3f, direction: vec3f, tMax: f32) -> GiWorldHit {
  return gi_world_trace_impl(origin, direction, tMax, GI_WORLD_TRACE_FINE_RADIUS, true);
}

/** Diffuse-cone trace variant: keeps 0.10 m fine SDF inside \`fineMaxT\` for near-field contact
 * and hands off to 0.50 m coarse SDF beyond \`fineMaxT\` where wide hemisphere cones exceed 2 m. */
fn gi_world_trace_cone(origin: vec3f, direction: vec3f, tMax: f32, fineMaxT: f32) -> GiWorldHit {
  return gi_world_trace_impl(origin, direction, tMax, fineMaxT, true);
}

/** Broad current-scene SDF hit: never claim whole-scene clear/escape from
 * a finite atlas window. Strictly avoids prior proxy/partial/far coverage
 * and the optional non-origin grazing pierce skip. The caller must also
 * check its actual current excluded-object/Alpha/Glass/dynamic segment
 * bounds and a compatible real current surface-field donor. */
// Strict finite current-scene interval, with no atlas escape accepted.
fn gi_world_trace_coarse_segment_qualified(origin:vec3f,direction:vec3f,tMax:f32,fineMaxT:f32)->GiWorldHit{
 var unknown:GiWorldHit;unknown.kind=${GI_WORLD_TRACE_KIND.unknown}u;
 if !gi_world_trace_local_enabled(){return unknown;}
 let speed=length(direction);if !(speed>0.0&&tMax>0.0){return unknown;}
 let h=gi_world_trace_sdf_only_impl(origin,direction,tMax,fineMaxT,true,true);
 if h.kind!=${GI_WORLD_TRACE_KIND.hit}u&&h.kind!=${GI_WORLD_TRACE_KIND.clearToEnd}u{return unknown;}
 if h.kind==${GI_WORLD_TRACE_KIND.hit}u&&(u32(h.reserved3)!=0u||!(h.t>0.0&&h.t<=tMax)){return unknown;}
 let local=gi_world_trace_local_instances(origin,direction,select(tMax,h.t,h.kind==${GI_WORLD_TRACE_KIND.hit}u),1.0/speed,false);
 if local.kind!=${GI_WORLD_TRACE_KIND.clearToEnd}u{return unknown;}
 return h;
}
fn gi_world_trace_coarse_qualified(origin:vec3f,direction:vec3f,tMax:f32,fineMaxT:f32)->GiWorldHit{
 var unknown:GiWorldHit;unknown.kind=${GI_WORLD_TRACE_KIND.unknown}u;
 if !gi_world_trace_local_enabled(){return unknown;}
 let speed=length(direction);if !(speed>0.0&&tMax>0.0){return unknown;}
 let h=gi_world_trace_sdf_only_impl(origin,direction,tMax,fineMaxT,true,true);
 if h.kind!=${GI_WORLD_TRACE_KIND.hit}u||u32(h.reserved3)!=0u||!(h.t>0.0&&h.t<=tMax){return unknown;}
 let local=gi_world_trace_local_instances(origin,direction,h.t,1.0/speed,false);
 // Local thin/dynamic source is not a broad static surface-field hit.
 if local.kind!=${GI_WORLD_TRACE_KIND.clearToEnd}u{return unknown;}
 return h;
}

/** Coarse-only far continuation trace (skips near-field local OBB/mip0 table for escaping rays). */
fn gi_world_trace_cone_coarse(origin: vec3f, direction: vec3f, tMax: f32) -> GiWorldHit {
  return gi_world_trace_sdf_only(origin, direction, tMax, 0.0, true);
}

/** Visibility-only variant (skips 3-tap 3D normal gradient on shadow / occlusion rays). */
fn gi_world_trace_occluded(origin: vec3f, direction: vec3f, tMax: f32) -> GiWorldHit {
  return gi_world_trace_impl(origin, direction, tMax, GI_WORLD_TRACE_FINE_RADIUS, false);
}

/** Hit normal oriented against the incoming ray (R4a, 2026-12-10). The tracer keeps +grad(d) unflipped,
 * but on thin slabs (0.2–0.3 m floors / ceilings) the field, especially the 0.5 m coarse one, cannot tell
 * which face was hit and the gradient can point along the ray. A front-face hit always faces the ray;
 * SurfaceCache consumers use this for the cell key and the surface projection. */
fn gi_world_hit_facing_normal(hit: GiWorldHit, direction: vec3f) -> vec3f {
  return select(hit.normal, -hit.normal, dot(hit.normal, direction) > 0.0);
}

/** Hit point projected back onto the SDF surface (R4a). SurfaceCache cells must be created on the surface,
 * not at the 0.06 m (fine) / 0.25 m (coarse) stand-off or a further snap-back offset: a cell more than
 * 0.9 s from the surface is missed by its exact birth ray and is born VOID (measured: 51 % of
 * lighting-parity's cache). Projecting along a normal that faces away from the ray pushes the point off
 * the surface instead, hence the facing normal. */
fn gi_world_hit_surface(hit: GiWorldHit, direction: vec3f) -> vec3f {
  let maxStandoff = select(0.30, 1.25, (u32(hit.reserved3 + 0.5) & 4u) != 0u);
  return hit.position - gi_world_hit_facing_normal(hit, direction) * min(hit.standoff, maxStandoff);
}

/** SurfaceCache key point for an SDF hit (R4a): xyz = point on the surface, w = 1 when a cell may be created
 * there. Fine-cascade hits are already within the fine hit epsilon of the surface. Coarse (0.50 m) hits are
 * not: on 0.2–0.3 m slabs the coarse zero set sits 0.3–0.5 m off the real face, and cells created there
 * were born VOID (measured: 95 % of the remaining voids). Refine them with the fine field (resident within
 * +-8 m of the camera); if the fine field cannot place the point on the surface, w = 0 (read-only lookup). */
fn gi_world_hit_cache_point(hit: GiWorldHit, direction: vec3f) -> vec4f {
  let n = gi_world_hit_facing_normal(hit, direction);
  if hit.fine_level == 1u {
    return vec4f(hit.position - n * min(hit.standoff, 0.30), 1.0);
  }
  if (u32(hit.reserved3 + 0.5) & 4u) != 0u {
    // Level-2 far hits (2.0 m voxel, outside L1 +-40.25 m and often beyond +-63 m GiSceneLease BLAS):
    // strictly read-only lookup (w = 0) so on-screen injected LOD 3/4 cells can still be read without
    // spawning doomed out-of-domain exact birth rays that poison the cache with STATE_VOID.
    return vec4f(hit.position - n * min(hit.standoff, 1.25), 0.0);
  }
  var p = hit.position;
  let band = GI_WORLD_TRACE_BAND_VOXELS * GI_WORLD_TRACE_FINE_VOXEL;
  for (var k = 0u; k < 4u; k++) {
    let d = gi_world_trace_sample(p, true);
    if d < 0.0 {
      // Outside the fine window (measured: not a compose backlog): only the coarse estimate exists. Create
      // with a wide (+-0.55 m) exact birth query that snaps the cell onto the real face (w = 2).
      return vec4f(hit.position - n * min(hit.standoff, 0.30), 2.0);
    }
    if d >= 0.95 * band {
      // Fine field proves no surface within the band: a cell here would be born VOID.
      return vec4f(hit.position - n * min(hit.standoff, 0.30), 0.0);
    }
    if d <= 0.25 * GI_WORLD_TRACE_FINE_VOXEL {
      return vec4f(p - n * d, 1.0);
    }
    p -= n * d;
  }
  let d = gi_world_trace_sample(p, true);
  let ok = d >= 0.0 && d <= 0.6 * GI_WORLD_TRACE_FINE_VOXEL;
  return vec4f(p - n * max(d, 0.0), select(0.0, 1.0, ok));
}
`;

/** Validation-only batch wrapper kept strictly out of production shaders so RGA/ISA audits
 * inspect the real production entry points (`gi_surface_cache`, `gi_screen_probe_world_trace`, `sssr_mirror_sdf`). */
export const GI_WORLD_TRACE_BATCH_WGSL = /* wgsl */ `
${GI_WORLD_TRACE_WGSL}

struct GiWorldTraceRay {
  origin: vec3f,
  tMax: f32,
  direction: vec3f,
  reserved: f32,
}
@group(0) @binding(5) var<storage, read> gi_world_trace_rays: array<GiWorldTraceRay>;
@group(0) @binding(6) var<storage, read_write> gi_world_trace_hits: array<GiWorldHit>;

@compute @workgroup_size(${GI_WORLD_TRACE_WORKGROUP})
fn gi_world_trace_batch(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&gi_world_trace_hits) { return; }
  let ray = gi_world_trace_rays[id.x];
  gi_world_trace_hits[id.x] = gi_world_trace(ray.origin, ray.direction, ray.tMax);
}
`;

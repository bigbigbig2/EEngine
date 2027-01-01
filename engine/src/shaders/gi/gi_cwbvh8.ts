import {giRasterSourceDepthWgsl} from "./gi_raster_source_depth.js";
import { OEGPACK_V4_GROUP_HEADER_BYTES } from "../../assets/GeometryAbiV4.js";
import { GEOMETRY_LAYOUT_V5 } from "../../assets/GeometryLayoutV5.generated.js";
import {
  GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES,
  GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES
} from "../../gpu/GeometryQueryDirectory.js";
import {
  QUERY_QUEUE_ABI_WGSL
} from "../../gpu/QueryQueueAbi.js";
import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../../gpu/GeometryQueryInstanceAbi.js";
import {
  GPU_INSTANCE_FLAGS,
  GPU_INSTANCE_RECORD_OFFSETS,
  GPU_INSTANCE_RECORD_STRIDE,
  GPU_INSTANCE_RECORD_WGSL,
} from "../../gpu/GpuInstanceAbi.js";
import { SW_OMM_INSTANCE_TABLE_MAGIC } from "../../geometry/SparseOpacityMicromap.js";
import { swOmmEvalTriN3ForBufferWgsl, swOmmEvalTriN3ForWordsWgsl } from "../foliage/sw_omm.js";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "../geometry_source_decode_v5.js";
import { residentGeometryBanks } from "../resident_geometry.js";
import { giAssetDistanceWgsl } from "./gi_asset_distance.js";
import { giExactLeafWgsl } from "./gi_exact_leaf.js";
import { GI_HIT_FOOTPRINT_WGSL } from "./gi_hit_material.js";
import { GI_SOURCE_HEIGHT_CONTEXT_WGSL,GI_SOURCE_HEIGHT_PACKED_WRITE_WGSL } from "./gi_source_height_context.js";
import { GI_SCENE_RAY_WGSL,GI_SELECTED_EVENT_HEADER_WORDS,GI_CURRENT_ADDRESS_HINT_MAGIC,giCompactFactArenaWgsl } from "./gi_scene_query.js";
import { WINNER_INTERPOLATION_WGSL } from "../winner_interpolation.js";
import { GI_SPAWN_PLANE_WGSL } from "./gi_spawn_plane.js";
import { GI_WATERTIGHT_WGSL } from "./gi_watertight.js";
import { WORLD_WPO_V5_ATTR_WGSL, worldWpoAuxReadWgsl, worldWpoVertexWgsl } from "./gi_world_wpo.js";
import { giShadowTileCandidatesWgsl } from "./gi_shadow_tile_candidates.js";

/**
 * V2 Card H/M5 `Merged-CWBVH-8` GPU Ray Query ABI & Shaders (Turing-optimized, `WG=64`, `0 B` spill):
 * - 80 B quantized 8-wide node (`5 x vec4u`, IEEE-754 biased exponent shifts, merged shared planes).
 * - 16 B compact leaf descriptor (`directory_base, row, first_tri, tri_count`).
 * - 36 B inline local-space triangle (`9 x f32` = `3 x vec3f`, zero padding, -25% vs 48 B `vec4f`).
 * - Pure-register TLAS `uint2` complete-heap trail bit-stack (`0 B` LDS) + `4.00 KiB` transposed
 *   LDS BLAS short stack (`64 lanes x 16 entries x 4 B`, preserving `64 KiB` L1 cache on Turing).
 * - Decoupled `64-Bin` (octant x Morton) ray sort + pure geometry trace (`<= 40 VGPR`) +
 *   post-hit V5 attribute decode pass (`gi_cwbvh8_resolve_attributes`).
 * - Dual-mode short-range shadow entry for H2 (`<= 44 VGPR`, `2.00 KiB` LDS): `[t_min, dist - ray_end_bias]`,
 *   backface `-N_g` bias, instance masks (`OPAQUE | ALPHA_OMM | TRANSPARENT_TINT`), sparse `N=3 SW-OMM`
 *   barycentric lookup (`sw_omm_eval_n3`), and universal dual-interface Fresnel + Beer-Lambert RGB tint.
 */
export const GI_CWBVH8_WORKGROUP = 64;
export const GI_CWBVH8_NODE_BYTES = 80;
export const GI_CWBVH8_NODE_WORDS = 20;
export const GI_CWBVH8_LEAF_BYTES = 16;
export const GI_CWBVH8_LEAF_WORDS = 4;
export const GI_CWBVH8_TRIANGLE_BYTES = 36;
export const GI_CWBVH8_LDS_STACK_DEPTH = 16;
export const GI_CWBVH8_SHADOW_LDS_STACK_DEPTH = 12;
/** Inline shadow & Core8 closest-hit traversal stack depth (`14 * 64 * 4 = 3.5 KiB` + `0.5-1.25 KiB` ctx = `4.0-4.75 KiB` LDS < `16 KiB` WebGPU core limit -> 2-level VG headroom while keeping full Turing SM occupancy). */
export const GI_CWBVH8_INLINE_SHADOW_LDS_STACK_DEPTH = 14;
export const GI_CWBVH8_SORT_BINS = 64;
export const GI_CWBVH8_META_INTERNAL_BIT = 0x20;
export const GI_CWBVH8_META_LEAF_BIT = 0x80;

/** Instance mask bits for H2 dual-mode short-range shadow queries (`gi_cwbvh8_shadow_trace`). */
export const GI_CWBVH8_MASK_OPAQUE = 1;
export const GI_CWBVH8_MASK_ALPHA_OMM = 2;
export const GI_CWBVH8_MASK_TRANSPARENT_TINT = 4;

/** Shadow query status bits (`GiCwbvh8ShadowHit.statusFlags`). */
export const GI_CWBVH8_SHADOW_CLEAR = 0;
export const GI_CWBVH8_SHADOW_OCCLUDED = 1;
export const GI_CWBVH8_SHADOW_TRANSMISSIVE = 2;
export const GI_CWBVH8_SHADOW_ALPHA_FALLBACK = 4;
export const GI_CWBVH8_SHADOW_UNKNOWN = 8;

export const GI_CWBVH8_SHADOW_RAY_BYTES = 64;
export const GI_CWBVH8_SHADOW_HIT_BYTES = 32;
/** Per-material optics for shadow tint and optical transport; SW-OMM is a separate instance-ordinal resource. */
export const GI_CWBVH8_SHADOW_OPTICS_BYTES = 48;

export const GI_COMPACT_HIT_WGSL = /* wgsl */ `
const GI_COMPACT_UNRESOLVED: u32 = 0xfffffffeu;
const GI_COMPACT_ESCAPED: u32 = 0xffffffffu;

fn gi_compact_hit_valid(hit: vec4u) -> bool {
  let distance = bitcast<f32>(hit.x);
  return hit.y < GI_COMPACT_UNRESOLVED && distance > 0.0 && distance <= 3.402823466e+38;
}
`;

const GI_CWBVH8_STRUCTS_WGSL = /* wgsl */ `
struct GiCwbvh8Node {
  p_e_imask: vec4u,
  base_meta: vec4u,
  q_x: vec4u,
  q_y: vec4u,
  q_z: vec4u,
}

struct GiCwbvh8Leaf {
  directoryBase: u32,
  row: u32,
  firstTri: u32,
  triCount: u32,
}
// Full exact variants have no feedback storage. The partial query ABI
// replaces this marker with its actual leaf-ordinal atomic bitset writer.
fn gi_note_missing_leaf(leafIndex:u32) {}


struct GiCwbvh8Tri {
  v0x: f32,
  v0y: f32,
  v0z: f32,
  v1x: f32,
  v1y: f32,
  v1z: f32,
  v2x: f32,
  v2y: f32,
  v2z: f32,
}

struct GiTopNode {
  low: vec3f,
  instance: u32,
  high: vec3f,
  occupied: u32,
}

struct GiSceneAsset {
  key: vec4u,
  ranges: vec4u,
}
`;

const GI_CWBVH8_BOX_HELPERS_WGSL = /* wgsl */ `
fn gi_cwbvh8_finite(value: f32) -> bool {
  return (bitcast<u32>(value) & 0x7f800000u) != 0x7f800000u;
}

fn gi_cwbvh8_affine(matrix: array<f32, 12>, point: vec3f, weight: f32) -> vec3f {
  return vec3f(matrix[0], matrix[1], matrix[2]) * point.x +
    vec3f(matrix[4], matrix[5], matrix[6]) * point.y +
    vec3f(matrix[8], matrix[9], matrix[10]) * point.z +
    vec3f(matrix[3], matrix[7], matrix[11]) * weight;
}

fn gi_cwbvh8_slab(origin: vec3f, direction: vec3f, low: vec3f, high: vec3f, interval: vec2f) -> vec2f {
  let isZero = direction == vec3f(0.0);
  if (any(isZero & ((origin < low) | (origin > high)))) {
    return vec2f(1.0, 0.0);
  }
  let invD = vec3f(1.0) / select(direction, vec3f(1.0), isZero);
  let t0 = (low - origin) * invD;
  let t1 = (high - origin) * invD;
  let tMin = select(min(t0, t1), vec3f(-3.0e38), isZero);
  let tMax = select(max(t0, t1), vec3f(3.0e38), isZero);
  let entry = max(interval.x, max(tMin.x, max(tMin.y, tMin.z)));
  let exit = min(interval.y, min(tMax.x, min(tMax.y, tMax.z)));
  return vec2f(entry, exit);
}

fn gi_cwbvh8_conservative_box(origin: vec3f, direction: vec3f, low: vec3f, high: vec3f, interval: vec2f) -> vec2f {
  let magnitude = max(abs(low), abs(high));
  let padding = max(vec3f(1.0e-6), (magnitude + abs(origin)) * 0.000002);
  return gi_cwbvh8_slab(origin, direction, low - padding, high + padding, interval);
}

fn gi_cwbvh8_key_less(first: vec3u, second: vec3u) -> bool {
  return first.x < second.x || (first.x == second.x &&
    (first.y < second.y || (first.y == second.y && first.z < second.z)));
}
`;

/**
 * Decodes V5 retained cluster vertices into compact 36 B/tri local-space `GiCwbvh8Tri` records and,
 * when `buildConfig.z != 0u` and `triCount > 4u`, runs an in-workgroup 128-element 3D Morton
 * Bitonic Sort in LDS to build a tight 1-or-2-level `<= 4`-tri micro-leaf CWBVH-8 sub-tree
 * (`1` sub-root + up to `4` internal children -> up to `32` micro-leaves) directly on the GPU!
 * Dispatched with `workgroups = outerLeafCount` (`1` WG of `128` lanes per cluster leaf).
 */
/** Bound tail is only present on a missing subtree leaf, never a source
 * triangle. A malformed bound stays conservative over the caller's actual
 * interval instead of becoming a miss. */
export const GI_CWBVH8_CLUSTER_HEADER_WORDS = 8;
export const GI_CWBVH8_CLUSTER_HEADER_BYTES = 32;
export const GI_CLUSTER_HOT_CACHED_BIT = 0x20000000;
export const GI_HOT_TRIANGLE_CACHE_MAX_BYTES = 256 * 1024 * 1024;
export const GI_HOT_TRIANGLE_CACHE_MAX_TRIS = Math.floor(
  GI_HOT_TRIANGLE_CACHE_MAX_BYTES / GI_CWBVH8_TRIANGLE_BYTES
);

export function giSplitResidentBanksWgsl(
  group: number,
  bank0Binding: number,
  extraFirstBinding: number,
  bankCount: number,
  prefix: string
): string {
  if (!Number.isInteger(bankCount) || bankCount < 1 || bankCount > 4) {
    throw new RangeError("Invalid CWBVH-8 resident geometry bank count");
  }
  const declarations: string[] = [
    `@group(${group}) @binding(${bank0Binding}) var<storage, read> ${prefix}_bank_0: array<u32>;`
  ];
  for (let bank = 1; bank < bankCount; bank++) {
    declarations.push(
      `@group(${group}) @binding(${extraFirstBinding + bank - 1}) var<storage, read> ${prefix}_bank_${bank}: array<u32>;`
    );
  }
  if (bankCount === 1) {
    return /* wgsl */ `
${declarations[0]}
fn ${prefix}_bank_len(bank: u32) -> u32 {
  if (bank == 0u) {
    return arrayLength(&${prefix}_bank_0);
  }
  return 0u;
}
fn ${prefix}_bank_word(_bank: u32, word: u32) -> u32 {
  return ${prefix}_bank_0[word];
}
`;
  }
  const lenBranches: string[] = [];
  const wordBranches: string[] = [];
  for (let bank = 0; bank < bankCount; bank++) {
    lenBranches.push(`  if (bank == ${bank}u) {\n    return arrayLength(&${prefix}_bank_${bank});\n  }`);
    wordBranches.push(`  if (bank == ${bank}u) {\n    return ${prefix}_bank_${bank}[word];\n  }`);
  }
  return /* wgsl */ `
${declarations.join("\n")}
fn ${prefix}_bank_len(bank: u32) -> u32 {
${lenBranches.join("\n")}
  return 0u;
}
fn ${prefix}_bank_word(bank: u32, word: u32) -> u32 {
${wordBranches.join("\n")}
  return 0u;
}
`;
}

export function giV5ClusterDecodeHelpersWgsl(
  prefix: string,
  readBankFn: string,
  bankLenFn: string,
  readMetaFn: string,
  metaLenFn: string
): string {
  return /* wgsl */ `
struct ${prefix}_ClusterTri {
  valid: bool,
  v0: vec3f,
  v1: vec3f,
  v2: vec3f,
}

fn ${prefix}_v5_tri_indices(bank: u32, triBaseWord: u32, lane: u32) -> vec4u {
  let w = ${readBankFn}(bank, triBaseWord + lane);
  let rot = (w >> 24u) & 3u;
  if (rot == 3u) {
    return vec4u(0u, 0u, 0u, 0u);
  }
  let i0 = w & 0xffu;
  let i1 = (w >> 8u) & 0xffu;
  let i2 = (w >> 16u) & 0xffu;
  if (rot == 1u) {
    return vec4u(i2, i0, i1, 1u);
  }
  if (rot == 2u) {
    return vec4u(i1, i2, i0, 1u);
  }
  return vec4u(i0, i1, i2, 1u);
}

fn ${prefix}_v5_pos(
  bank: u32,
  posBaseWord: u32,
  isWide: bool,
  posOrigin: vec3i,
  posScale: f32,
  vertex: u32
) -> vec3f {
  var offset: vec3u;
  if (!isWide) {
    let at = posBaseWord + vertex * 2u;
    let xy = ${readBankFn}(bank, at);
    let z = ${readBankFn}(bank, at + 1u);
    offset = vec3u(xy & 0xffffu, xy >> 16u, z & 0xffffu);
  } else {
    let at = posBaseWord + vertex * 3u;
    offset = vec3u(
      ${readBankFn}(bank, at),
      ${readBankFn}(bank, at + 1u),
      ${readBankFn}(bank, at + 2u)
    );
  }
  return vec3f(posOrigin + bitcast<vec3i>(offset)) * posScale;
}

fn ${prefix}_load_cluster_tri(
  dirOrigin: u32,
  metaBase: u32,
  clusterIdx: u32,
  origLane: u32
) -> ${prefix}_ClusterTri {
  var out: ${prefix}_ClusterTri;
  let metaLen = ${metaLenFn}();
  let hdrAt = metaBase + clusterIdx * 8u;
  if (hdrAt >= metaLen || 8u > metaLen - hdrAt) {
    return out;
  }
  let hw1 = ${readMetaFn}(hdrAt + 1u);
  let hw2 = ${readMetaFn}(hdrAt + 2u);
  if ((hw1 & 0x80000000u) == 0u) {
    return out;
  }
  let cTriCnt = (hw2 >> 8u) & 0xffu;
  if (origLane >= cTriCnt) {
    return out;
  }
  let hw0 = ${readMetaFn}(hdrAt);
  let cBank = hw0 >> 30u;
  let cTriBase = hw0 & 0x3fffffffu;
  let cIsWide = (hw1 & 0x40000000u) != 0u;
  let cPosBase = hw1 & 0x1fffffffu;
  let cVertCnt = hw2 & 0xffu;
  if (cVertCnt < 3u) {
    return out;
  }
  let bankWords = ${bankLenFn}(cBank);
  let vertWords = cVertCnt * select(2u, 3u, cIsWide);
  if (
    cTriBase > bankWords ||
    cTriCnt > bankWords - cTriBase ||
    cPosBase > bankWords ||
    vertWords > bankWords - cPosBase
  ) {
    return out;
  }
  let idx = ${prefix}_v5_tri_indices(cBank, cTriBase, origLane);
  if (idx.w == 0u || any(idx.xyz >= vec3u(cVertCnt))) {
    return out;
  }
  let isHotHdr = (hw1 & 0x20000000u) != 0u;
  let cScale = select(
    bitcast<f32>(${readMetaFn}(hdrAt + 3u)),
    exp2(f32(bitcast<i32>(${readMetaFn}(hdrAt + 7u)) >> 24u)),
    isHotHdr
  );
  let cOrigin = vec3i(
    bitcast<i32>(${readMetaFn}(hdrAt + 4u)),
    bitcast<i32>(${readMetaFn}(hdrAt + 5u)),
    bitcast<i32>(${readMetaFn}(hdrAt + 6u))
  );
  out.valid = true;
  out.v0 = ${prefix}_v5_pos(cBank, cPosBase, cIsWide, cOrigin, cScale, idx.x);
  out.v1 = ${prefix}_v5_pos(cBank, cPosBase, cIsWide, cOrigin, cScale, idx.y);
  out.v2 = ${prefix}_v5_pos(cBank, cPosBase, cIsWide, cOrigin, cScale, idx.z);
  return out;
}

fn ${prefix}_cluster_orig_tri(
  dirOrigin: u32,
  metaBase: u32,
  clusterIdx: u32,
  origLane: u32
) -> u32 {
  let metaLen = ${metaLenFn}();
  let hdrAt = metaBase + clusterIdx * 8u;
  if (hdrAt >= metaLen || 8u > metaLen - hdrAt) {
    return 0xffffffffu;
  }
  let hw1 = ${readMetaFn}(hdrAt + 1u);
  let cTriCnt = (${readMetaFn}(hdrAt + 2u) >> 8u) & 0xffu;
  if ((hw1 & 0x80000000u) == 0u || origLane >= cTriCnt) {
    return 0xffffffffu;
  }
  let rawHw7 = ${readMetaFn}(hdrAt + 7u);
  let recRel = select(rawHw7, rawHw7 & 0x00ffffffu, (hw1 & 0x20000000u) != 0u);
  if (recRel >= metaLen - dirOrigin || 20u > metaLen - dirOrigin - recRel) {
    return 0xffffffffu;
  }
  let remapRel = ${readMetaFn}(dirOrigin + recRel + 17u);
  if (remapRel >= metaLen - dirOrigin || origLane >= metaLen - dirOrigin - remapRel) {
    return 0xffffffffu;
  }
  return ${readMetaFn}(dirOrigin + remapRel + origLane);
}

fn ${prefix}_cluster_first_tri(
  dirOrigin: u32,
  metaBase: u32,
  clusterIdx: u32
) -> u32 {
  let metaLen = ${metaLenFn}();
  let hdrAt = metaBase + clusterIdx * 8u;
  if (hdrAt >= metaLen || 8u > metaLen - hdrAt) {
    return 0xffffffffu;
  }
  let hw1 = ${readMetaFn}(hdrAt + 1u);
  if ((hw1 & 0x80000000u) == 0u) {
    return 0xffffffffu;
  }
  let rawHw7 = ${readMetaFn}(hdrAt + 7u);
  let recRel = select(rawHw7, rawHw7 & 0x00ffffffu, (hw1 & 0x20000000u) != 0u);
  if (recRel >= metaLen - dirOrigin || 20u > metaLen - dirOrigin - recRel) {
    return 0xffffffffu;
  }
  return ${readMetaFn}(dirOrigin + recRel + 19u);
}

fn ${prefix}_v5_oct_decode(packed: u32) -> vec3f {
  let e = unpack2x16snorm(packed);
  var v = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (v.z < 0.0) {
    let oldXY = v.xy;
    v.x = (1.0 - abs(oldXY.y)) * select(-1.0, 1.0, oldXY.x >= 0.0);
    v.y = (1.0 - abs(oldXY.x)) * select(-1.0, 1.0, oldXY.y >= 0.0);
  }
  let len2 = dot(v, v);
  if (len2 <= 1.0e-18) {
    return vec3f(0.0);
  }
  return v * inverseSqrt(len2);
}

fn ${prefix}_cluster_smooth_normal(
  metaBase: u32,
  clusterIdx: u32,
  origLane: u32,
  baryUV: vec2f
) -> vec3f {
  let metaLen = ${metaLenFn}();
  let hdrAt = metaBase + clusterIdx * 8u;
  if (hdrAt >= metaLen || 8u > metaLen - hdrAt) {
    return vec3f(0.0);
  }
  let hw0 = ${readMetaFn}(hdrAt);
  let hw1 = ${readMetaFn}(hdrAt + 1u);
  let hw2 = ${readMetaFn}(hdrAt + 2u);
  let aosStride = (hw2 >> 16u) & 0xffu;
  let formatMask = (hw2 >> 24u) & 0xffu;
  if ((hw1 & 0x80000000u) == 0u || aosStride == 0u || (formatMask & 2u) == 0u) {
    return vec3f(0.0);
  }
  let cBank = hw0 >> 30u;
  let cTriBase = hw0 & 0x3fffffffu;
  let cIsWide = (hw1 & 0x40000000u) != 0u;
  let cPosBase = hw1 & 0x1fffffffu;
  let cVertCnt = hw2 & 0xffu;
  let cTriCnt = (hw2 >> 8u) & 0xffu;
  if (origLane >= cTriCnt || cVertCnt < 3u) {
    return vec3f(0.0);
  }
  let attrBase = cPosBase + cVertCnt * select(2u, 3u, cIsWide);
  let attrWords = cVertCnt * aosStride;
  let bankWords = ${bankLenFn}(cBank);
  if (
    cTriBase > bankWords ||
    cTriCnt > bankWords - cTriBase ||
    attrBase > bankWords ||
    attrWords > bankWords - attrBase
  ) {
    return vec3f(0.0);
  }
  let idx = ${prefix}_v5_tri_indices(cBank, cTriBase, origLane);
  if (idx.w == 0u || any(idx.xyz >= vec3u(cVertCnt))) {
    return vec3f(0.0);
  }
  let w0 = ${readBankFn}(cBank, attrBase + idx.x * aosStride);
  let w1 = ${readBankFn}(cBank, attrBase + idx.y * aosStride);
  let w2 = ${readBankFn}(cBank, attrBase + idx.z * aosStride);
  if ((w0 | w1 | w2) == 0u) {
    return vec3f(0.0);
  }
  let vn0 = ${prefix}_v5_oct_decode(w0);
  let vn1 = ${prefix}_v5_oct_decode(w1);
  let vn2 = ${prefix}_v5_oct_decode(w2);
  let baryW = max(0.0, 1.0 - baryUV.x - baryUV.y);
  return vn0 * baryW + vn1 * baryUV.x + vn2 * baryUV.y;
}
`;
}

function missingSubtreeSpanWgsl(array:string,interval:string,staticSpan:string,wpoSpan:string):string {
  return /* wgsl */ `
  var missingSpan=${interval};
  if(leaf.triCount < arrayLength(&${array}) && leaf.triCount+1u < arrayLength(&${array})){
    let lo=${array}[leaf.triCount];
    let hi=${array}[leaf.triCount+1u];
    let missingLo=bitcast<vec3f>(vec3u(lo.directoryBase,lo.row,lo.firstTri));
    let missingHi=bitcast<vec3f>(vec3u(hi.directoryBase,hi.row,hi.firstTri));
    if(all(abs(missingLo)<=vec3f(3.402823466e38))&&all(abs(missingHi)<=vec3f(3.402823466e38))&&all(missingLo<=missingHi)){
      missingSpan=${staticSpan};
      ${wpoSpan}
    }
  }
`;
}

export function giCwbvh8BuildTrianglesWgsl(bankCount = 4): string {
  const bankLenBranches: string[] = [];
  for (let b = 0; b < bankCount; b++) {
    bankLenBranches.push(
      `  if (bank == ${b}u) {\n    return arrayLength(&resident_bank_${b});\n  }`
    );
  }
  return /* wgsl */ `
${residentGeometryBanks(0, 0, bankCount)}
fn gi_bt_bank_len(bank: u32) -> u32 {
${bankLenBranches.join("\n")}
  return 0u;
}
${GI_CWBVH8_STRUCTS_WGSL}

struct GiBuildTrianglesConfig {
  main: vec4u,     // x = outerNodeCount, y = outerLeafCount, z = subdivideEnabled, w = clusterHeaderWordOffset
  hotCache: vec4u, // x = hotTriWordOffset, y = hotTriCapacity, z = baseLeafCount, w = 0
}

@group(0) @binding(4) var<storage, read_write> gi_leaf_directory: array<u32>;
@group(0) @binding(6) var<uniform> buildConfig: GiBuildTrianglesConfig;
@group(0) @binding(7) var<storage, read_write> cwbvh8Nodes: array<GiCwbvh8Node>;
@group(0) @binding(8) var<storage, read_write> cwbvh8Leaves: array<GiCwbvh8Leaf>;

const GI_BT_FORMAT_ADDRESS: u32 = 0x80000000u;
var<private> gi_leaf_bank: u32;
var<private> gi_leaf_format_word: u32;
var<private> gi_leaf_directory_base: u32;

fn gi_leaf_word(word: u32) -> u32 {
  return gi_leaf_directory[gi_leaf_directory_base + word];
}

fn geometry_v5_word(word: u32) -> u32 {
  let formatBase = GI_BT_FORMAT_ADDRESS >> 2u;
  if (word >= formatBase) {
    return gi_leaf_word(gi_leaf_format_word + (word - formatBase));
  }
  return resident_bank_word(gi_leaf_bank, word);
}
${GEOMETRY_SOURCE_DECODE_V5_WGSL}

fn gi_leaf_tri_indices(bank: u32, triBaseWord: u32, primitive: u32) -> vec3u {
  let w = resident_bank_word(bank, triBaseWord + primitive);
  let i0 = w & 0xffu;
  let i1 = (w >> 8u) & 0xffu;
  let i2 = (w >> 16u) & 0xffu;
  let rot = (w >> 24u) & 3u;
  if (rot == 1u) {
    return vec3u(i2, i0, i1);
  }
  if (rot == 2u) {
    return vec3u(i1, i2, i0);
  }
  return vec3u(i0, i1, i2);
}

var<workgroup> wg_v0: array<vec3f, 128>;
var<workgroup> wg_v1: array<vec3f, 128>;
var<workgroup> wg_v2: array<vec3f, 128>;
var<workgroup> wg_rmin: array<vec3f, 128>;
var<workgroup> wg_rmax: array<vec3f, 128>;
var<workgroup> wg_keys: array<u32, 128>;
var<workgroup> wg_build_missing: u32;
var<workgroup> wg_invalid_tri: atomic<u32>;
// Bounded two-level SAH partition: <=8 root children, <=4 internal
// children of <=8 source groups each. 33 positions x 5 inner counts,
// two rolling cost rows; one packed 4-bit predecessor per state/slot.
// This stays under the WebGPU 16 KiB workgroup memory baseline together
// with the existing triangle scratch; no new persistent allocation.
var<workgroup> wg_sahCost:array<f32,330>;
var<workgroup> wg_sahPrev:array<atomic<u32>,186>;
var<workgroup> wg_sahGroupCost:array<f32,256>;
var<workgroup> wg_sahOrder:array<u32,32>;
var<workgroup> wg_sahBestOrder:array<u32,32>;
var<workgroup> wg_sahBestLens:array<u32,8>;
var<workgroup> wg_sahLeafMeta:array<vec2u,32>;
var<workgroup> wg_sahBestSlots:u32;
var<workgroup> wg_sahBestCost:f32;
var<workgroup> wg_sahRootArea:f32;
var<workgroup> wg_sahRun:u32;

fn gi_bt_sah_area(lo:vec3f,hi:vec3f)->f32{
  let d=max(hi-lo,vec3f(0.0));
  return d.x*d.y+d.x*d.z+d.y*d.z;
}

fn gi_bt_select_micro_partition(lane:u32,n:u32,enabled:bool){
  // The source 4-triangle groups and their hot-cache order are unchanged.
  // Evaluate Morton order and each of the three centroid-axis orders.
  if lane==0u{
    wg_sahBestCost=3.0e38;wg_sahBestSlots=0u;wg_sahRun=0u;
    if enabled&&n>0u{
      var lo=vec3f(3.0e38);var hi=vec3f(-3.0e38);
      var validBounds=true;
      for(var i=0u;i<n;i++){
        let low=wg_v0[i];let high=wg_v1[i];
        // Reject NaN/Inf, reversed or unrepresentable individual groups
        // before centroid ranking. Do not assume aggregate min/max exposes
        // a malformed child: ranking must never alias two distinct groups.
        validBounds=validBounds&&all(abs(low)<=vec3f(1.0e30))&&
          all(abs(high)<=vec3f(1.0e30))&&all(low<=high);
        lo=min(lo,low);hi=max(hi,high);wg_sahBestOrder[i]=i;
      }
      wg_sahRootArea=gi_bt_sah_area(lo,hi);
      // Legal exact fallback partition for nonfinite costs/degenerate AABBs.
      let count=select((n+7u)>>3u,n,n<=8u);
      wg_sahBestSlots=count;
      for(var i=0u;i<count;i++){wg_sahBestLens[i]=select(min(8u,n-i*8u),1u,n<=8u);}
      if validBounds&&wg_sahRootArea>0.0&&wg_sahRootArea<3.0e38{wg_sahRun=1u;}
    }
  }
  if workgroupUniformLoad(&wg_sahRun)==0u{return;}
  for(var mode=0u;mode<4u;mode++){
    if lane<n{
      var rank=lane;
      if mode!=0u{
        let axis=mode-1u;
        let x=wg_v0[lane][axis]*0.5+wg_v1[lane][axis]*0.5;
        rank=0u;
        for(var j=0u;j<n;j++){
          let y=wg_v0[j][axis]*0.5+wg_v1[j][axis]*0.5;
          if y<x||(y==x&&j<lane){rank++;}
        }
      }
      wg_sahOrder[rank]=lane;
    }
    workgroupBarrier();
    for(var pair=lane;pair<256u;pair+=128u){
      let start=pair>>3u;let len=(pair&7u)+1u;
      var cost=3.0e38;
      if start+len<=n{
        if len==1u{cost=0.0;}
        else{
          var lo=vec3f(3.0e38);var hi=vec3f(-3.0e38);
          for(var j=0u;j<len;j++){
            let k=wg_sahOrder[start+j];lo=min(lo,wg_v0[k]);hi=max(hi,wg_v1[k]);
          }
          cost=(gi_bt_sah_area(lo,hi)/wg_sahRootArea)*f32(1u+len);
        }
      }
      wg_sahGroupCost[pair]=cost;
    }
    for(var i=lane;i<330u;i+=128u){wg_sahCost[i]=3.0e38;}
    for(var i=lane;i<186u;i+=128u){atomicStore(&wg_sahPrev[i],0u);}
    workgroupBarrier();
    if lane==0u{wg_sahCost[0]=0.0;}
    workgroupBarrier();
    for(var slots=1u;slots<=8u;slots++){
      let row=(slots&1u)*165u;
      let prev=((slots-1u)&1u)*165u;
      for(var state=lane;state<165u;state+=128u){
        let end=state/5u;let inner=state%5u;
        var best=3.0e38;var bestLen=0u;
        if end>0u&&end<=n{
          for(var len=1u;len<=min(8u,end);len++){
            let grouped=select(0u,1u,len>1u);
            if inner>=grouped{
              let before=(end-len)*5u+inner-grouped;
              let cost=wg_sahCost[prev+before]+wg_sahGroupCost[(end-len)*8u+len-1u];
              if cost<best{best=cost;bestLen=len;}
            }
          }
        }
        wg_sahCost[row+state]=best;
        if bestLen!=0u{
          let at=slots*165u+state;
          atomicOr(&wg_sahPrev[at>>3u],bestLen<<((at&7u)*4u));
        }
      }
      workgroupBarrier();
      if lane==0u{
        for(var inner=0u;inner<5u;inner++){
          let cost=wg_sahCost[row+n*5u+inner]+f32(1u+slots);
          if cost<wg_sahBestCost{
            wg_sahBestCost=cost;wg_sahBestSlots=slots;
            for(var i=0u;i<n;i++){wg_sahBestOrder[i]=wg_sahOrder[i];}
            var end=n;var groups=inner;
            for(var k=slots;k>0u;k--){
              let at=k*165u+end*5u+groups;
              let len=(atomicLoad(&wg_sahPrev[at>>3u])>>((at&7u)*4u))&15u;
              wg_sahBestLens[k-1u]=len;end-=len;
              groups-=select(0u,1u,len>1u);
            }
          }
        }
      }
      workgroupBarrier();
    }
  }
}


fn gi_bt_expand5(v_in: u32) -> u32 {
  var x = v_in & 31u;
  x = (x | (x << 8u)) & 0x0300f00fu;
  x = (x | (x << 4u)) & 0x030c30c3u;
  x = (x | (x << 2u)) & 0x09249249u;
  return x;
}

fn gi_bt_quant_exp(extent: f32) -> u32 {
  let stepRaw = max(extent, 1.0e-6) * (1.0 / 255.0);
  let biased = (bitcast<u32>(stepRaw) + 0x007fffffu) >> 23u;
  return clamp(biased, 1u, 254u);
}

fn gi_bt_build_node(
  nodeIdx: u32,
  childNodeBase: u32,
  leafBase: u32,
  count: u32,
  isInternal: bool,
  srcOffset: u32,
  mixedRoot:bool
) -> array<vec3f, 2> {
  var pLow = vec3f(3.0e38);
  var pHigh = vec3f(-3.0e38);
  for (var k = 0u; k < count; k++) {
    pLow = min(pLow, wg_v0[srcOffset + k]);
    pHigh = max(pHigh, wg_v1[srcOffset + k]);
  }
  if (pLow.x > pHigh.x) {
    pLow = vec3f(0.0);
    pHigh = vec3f(0.0);
  }
  let padEps = max(vec3f(1.0e-5), max(abs(pLow), abs(pHigh)) * 4.0e-6);
  pLow -= padEps;
  pHigh += padEps;
  let ext = max(pHigh - pLow, vec3f(1.0e-6));
  let ex = gi_bt_quant_exp(ext.x);
  let ey = gi_bt_quant_exp(ext.y);
  let ez = gi_bt_quant_exp(ext.z);
  let invStep = vec3f(
    1.0 / bitcast<f32>(ex << 23u),
    1.0 / bitcast<f32>(ey << 23u),
    1.0 / bitcast<f32>(ez << 23u)
  );
  var meta0 = 0u;
  var meta1 = 0u;
  var imask = 0u;
  var qLoX0 = 0u; var qLoX1 = 0u; var qHiX0 = 0u; var qHiX1 = 0u;
  var qLoY0 = 0u; var qLoY1 = 0u; var qHiY0 = 0u; var qHiY1 = 0u;
  var qLoZ0 = 0u; var qLoZ1 = 0u; var qHiZ0 = 0u; var qHiZ1 = 0u;
  for (var k = 0u; k < count; k++) {
    let cLow = wg_v0[srcOffset + k] - padEps;
    let cHigh = wg_v1[srcOffset + k] + padEps;
    let qLo = vec3u(clamp(floor((cLow - pLow) * invStep), vec3f(0.0), vec3f(254.0)));
    let qHi = vec3u(clamp(max(vec3f(qLo) + vec3f(1.0), ceil((cHigh - pLow) * invStep)), vec3f(1.0), vec3f(255.0)));
    let sh = (k & 3u) * 8u;
    var slotMeta = select(${GI_CWBVH8_META_LEAF_BIT}u | k, ${GI_CWBVH8_META_INTERNAL_BIT}u | k, isInternal);
    if mixedRoot{slotMeta=wg_keys[k];}
    if ((slotMeta&${GI_CWBVH8_META_INTERNAL_BIT}u)!=0u) {
      imask |= (1u << k);
    }
    if (k < 4u) {
      meta0 |= slotMeta << sh;
      qLoX0 |= qLo.x << sh; qHiX0 |= qHi.x << sh;
      qLoY0 |= qLo.y << sh; qHiY0 |= qHi.y << sh;
      qLoZ0 |= qLo.z << sh; qHiZ0 |= qHi.z << sh;
    } else {
      meta1 |= slotMeta << sh;
      qLoX1 |= qLo.x << sh; qHiX1 |= qHi.x << sh;
      qLoY1 |= qLo.y << sh; qHiY1 |= qHi.y << sh;
      qLoZ1 |= qLo.z << sh; qHiZ1 |= qHi.z << sh;
    }
  }
  cwbvh8Nodes[nodeIdx] = GiCwbvh8Node(
    vec4u(bitcast<u32>(pLow.x), bitcast<u32>(pLow.y), bitcast<u32>(pLow.z), ex | (ey << 8u) | (ez << 16u) | (imask << 24u)),
    vec4u(childNodeBase, leafBase, meta0, meta1),
    vec4u(qLoX0, qLoX1, qHiX0, qHiX1),
    vec4u(qLoY0, qLoY1, qHiY0, qHiY1),
    vec4u(qLoZ0, qLoZ1, qHiZ0, qHiZ1)
  );
  return array<vec3f, 2>(pLow, pHigh);
}

@compute @workgroup_size(128)
fn gi_cwbvh8_build_triangles(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let leafIdx = group.x + group.y * 65535u;
  if (leafIdx >= buildConfig.main.y) {
    return;
  }
  let leaf = cwbvh8Leaves[leafIdx];
  let compactFirstTri = leaf.firstTri;
  let hdrBase = buildConfig.main.w + leafIdx * 8u;
  if (lane == 0u) {
    wg_build_missing = select(0u, 1u, leaf.directoryBase == 0x7ffffffdu);
    atomicStore(&wg_invalid_tri, 0u);
    if (leaf.directoryBase == 0x7ffffffdu && hdrBase + 7u < arrayLength(&gi_leaf_directory)) {
      gi_leaf_directory[hdrBase + 1u] = 0u;
    }
  }
  if (workgroupUniformLoad(&wg_build_missing) != 0u) {
    return;
  }
  let hasDir = leaf.directoryBase != 0xffffffffu;
  let dirBase = select(0u, leaf.directoryBase, hasDir);
  let row = leaf.row;
  gi_leaf_directory_base = dirBase;
  let at = ${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES / 4}u + row * ${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES / 4}u;
  let dirLen = arrayLength(&gi_leaf_directory);
  let validRow = hasDir && dirBase < dirLen && at + 28u <= dirLen - dirBase && row < gi_leaf_word(2u);
  let rawTriCount = select(0u, gi_leaf_word(at + 3u), validRow);
  let triCount = min(rawTriCount, 128u);
  let remapBase = select(0u, gi_leaf_word(at + 18u), validRow);

  var validMeshlet = false;
  var bank = 0u;
  var base = 0u;
  var meshlet: GeometryV5Meshlet;
  var format: GeometryV5Format;
  var posScale = 1.0;
  if (validRow && triCount > 0u && rawTriCount <= 128u) {
    bank = gi_leaf_word(at + 20u);
    base = gi_leaf_word(at + 21u);
    let payload = gi_leaf_word(at + 22u);
    let meshletOff = ${OEGPACK_V4_GROUP_HEADER_BYTES}u + gi_leaf_word(at + 2u) * ${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u;
    if (
      bank < ${bankCount}u &&
      payload >= ${OEGPACK_V4_GROUP_HEADER_BYTES}u &&
      meshletOff + ${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u <= payload
    ) {
      gi_leaf_bank = bank;
      gi_leaf_format_word = at + 24u;
      meshlet = geometry_v5_meshlet_header(base + meshletOff);
      format = geometry_v5_format(GI_BT_FORMAT_ADDRESS);
      let triByte = base + meshlet.triangle_byte_offset;
      let vertByte = base + meshlet.vertex_byte_offset;
      if (
        meshlet.triangle_count == triCount &&
        meshlet.material_id == gi_leaf_word(at + 4u) &&
        (triByte >> 2u) < 0x40000000u &&
        (vertByte >> 2u) < 0x20000000u
      ) {
        posScale = exp2(f32(format.position_step_log2));
        validMeshlet = true;
      }
    }
  }

  let doSubdivide = validMeshlet && triCount > 4u && buildConfig.main.z != 0u;

  var v0 = vec3f(0.0);
  var v1 = vec3f(0.0);
  var v2 = vec3f(0.0);
  if (validMeshlet && lane < triCount) {
    let triBaseWord = (base + meshlet.triangle_byte_offset) >> 2u;
    let vertex = base + meshlet.vertex_byte_offset;
    let posBaseWord = vertex >> 2u;
    let isWide = (meshlet.flags & ${GEOMETRY_LAYOUT_V5.meshletFlags.widePosition}u) != 0u;
    let bankWords = gi_bt_bank_len(bank);
    let vertWords = meshlet.vertex_count * select(2u, 3u, isWide);
    if (
      meshlet.vertex_count < 3u ||
      triBaseWord > bankWords ||
      triCount > bankWords - triBaseWord ||
      posBaseWord > bankWords ||
      vertWords > bankWords - posBaseWord
    ) {
      atomicStore(&wg_invalid_tri, 1u);
    } else {
      let rawTriWord = resident_bank_word(bank, triBaseWord + lane);
      let corners = gi_leaf_tri_indices(bank, triBaseWord, lane);
      if (((rawTriWord >> 24u) & 3u) == 3u || any(corners >= vec3u(meshlet.vertex_count))) {
        atomicStore(&wg_invalid_tri, 1u);
      } else {
        v0 = frame_vertex_position_v5_scaled(vertex, meshlet, format, posScale, corners.x);
        v1 = frame_vertex_position_v5_scaled(vertex, meshlet, format, posScale, corners.y);
        v2 = frame_vertex_position_v5_scaled(vertex, meshlet, format, posScale, corners.z);
      }
    }
  }
  if (doSubdivide && lane < triCount) {
    wg_v0[lane] = v0;
    wg_v1[lane] = v1;
    wg_v2[lane] = v2;
    let cent = (v0 + v1 + v2) * (1.0 / 3.0);
    wg_rmin[lane] = cent;
    wg_rmax[lane] = cent;
  } else {
    wg_rmin[lane] = vec3f(3.0e38);
    wg_rmax[lane] = vec3f(-3.0e38);
  }
  workgroupBarrier();

  let allTrisValid = atomicLoad(&wg_invalid_tri) == 0u;
  let recWord = dirBase + at;
  let canHotCache =
    validMeshlet &&
    allTrisValid &&
    recWord <= 0x00ffffffu &&
    compactFirstTri < buildConfig.hotCache.y &&
    triCount <= buildConfig.hotCache.y - compactFirstTri &&
    buildConfig.hotCache.x <= dirLen &&
    (compactFirstTri + triCount) * 9u <= dirLen - buildConfig.hotCache.x;
  let hotWordBase = buildConfig.hotCache.x + compactFirstTri * 9u;

  if (lane == 0u && hdrBase + 7u < dirLen) {
    if (validMeshlet) {
      let triBaseWord = (base + meshlet.triangle_byte_offset) >> 2u;
      let posBaseWord = (base + meshlet.vertex_byte_offset) >> 2u;
      let isWideBit = select(0u, 0x40000000u, (meshlet.flags & ${GEOMETRY_LAYOUT_V5.meshletFlags.widePosition}u) != 0u);
      let isHotBit = select(0u, 0x20000000u, canHotCache);
      let aosStride = geometry_v5_aos_stride_words(format.mask, meshlet);
      let stepBits = (u32(format.position_step_log2) & 0xffu) << 24u;
      gi_leaf_directory[recWord + 17u] = dirBase + remapBase;
      gi_leaf_directory[hdrBase + 0u] = ((bank & 3u) << 30u) | (triBaseWord & 0x3fffffffu);
      gi_leaf_directory[hdrBase + 1u] = 0x80000000u | isWideBit | isHotBit | (posBaseWord & 0x1fffffffu);
      gi_leaf_directory[hdrBase + 2u] =
        (meshlet.vertex_count & 0xffu) |
        ((triCount & 0xffu) << 8u) |
        ((aosStride & 0xffu) << 16u) |
        ((format.mask & 0xffu) << 24u);
      gi_leaf_directory[hdrBase + 3u] = select(bitcast<u32>(posScale), hotWordBase, canHotCache);
      gi_leaf_directory[hdrBase + 4u] = bitcast<u32>(meshlet.position_origin.x);
      gi_leaf_directory[hdrBase + 5u] = bitcast<u32>(meshlet.position_origin.y);
      gi_leaf_directory[hdrBase + 6u] = bitcast<u32>(meshlet.position_origin.z);
      gi_leaf_directory[hdrBase + 7u] = select(recWord, stepBits | (recWord & 0x00ffffffu), canHotCache);
    } else {
      gi_leaf_directory[hdrBase + 1u] = 0u;
    }

    if (!validMeshlet) {
      cwbvh8Leaves[leafIdx] = GiCwbvh8Leaf(dirBase, row, 0u, 0u);
    } else if (!doSubdivide) {
      if (triCount <= 4u) {
        cwbvh8Leaves[leafIdx] = GiCwbvh8Leaf(dirBase, row, 0x03020100u, ((leafIdx & 0x03ffffffu) << 3u) | triCount);
      } else {
        cwbvh8Leaves[leafIdx] = GiCwbvh8Leaf(dirBase, row, triCount, 0x40000000u | (leafIdx & 0x3fffffffu));
      }
    }
  }

  for (var stride = 64u; stride > 0u; stride >>= 1u) {
    if (lane < stride) {
      wg_rmin[lane] = min(wg_rmin[lane], wg_rmin[lane + stride]);
      wg_rmax[lane] = max(wg_rmax[lane], wg_rmax[lane + stride]);
    }
    workgroupBarrier();
  }

  if (doSubdivide && lane < triCount) {
    let cLo = wg_rmin[0u];
    let cExt = max(wg_rmax[0u] - cLo, vec3f(1.0e-6));
    let cent = (v0 + v1 + v2) * (1.0 / 3.0);
    let u = clamp((cent - cLo) / cExt, vec3f(0.0), vec3f(1.0));
    let q = vec3u(min(u * 31.0 + vec3f(0.5), vec3f(31.0)));
    let m15 = gi_bt_expand5(q.x) | (gi_bt_expand5(q.y) << 1u) | (gi_bt_expand5(q.z) << 2u);
    wg_keys[lane] = (m15 << 7u) | lane;
  } else {
    wg_keys[lane] = 0xffffffffu;
  }
  workgroupBarrier();

  for (var k = 2u; k <= 128u; k <<= 1u) {
    for (var j = k >> 1u; j > 0u; j >>= 1u) {
      let ixj = lane ^ j;
      if (ixj > lane) {
        let a = wg_keys[lane];
        let b = wg_keys[ixj];
        let asc = (lane & k) == 0u;
        if ((asc && a > b) || (!asc && a < b)) {
          wg_keys[lane] = b;
          wg_keys[ixj] = a;
        }
      }
      workgroupBarrier();
    }
  }

  var sv0 = vec3f(0.0);
  var sv1 = vec3f(0.0);
  var sv2 = vec3f(0.0);
  if (doSubdivide && lane < triCount) {
    let origLane = wg_keys[lane] & 127u;
    sv0 = wg_v0[origLane];
    sv1 = wg_v1[origLane];
    sv2 = wg_v2[origLane];
  }
  if (canHotCache && lane < triCount) {
    let hv0 = select(v0, sv0, doSubdivide);
    let hv1 = select(v1, sv1, doSubdivide);
    let hv2 = select(v2, sv2, doSubdivide);
    let tAt = hotWordBase + lane * 9u;
    gi_leaf_directory[tAt + 0u] = bitcast<u32>(hv0.x);
    gi_leaf_directory[tAt + 1u] = bitcast<u32>(hv0.y);
    gi_leaf_directory[tAt + 2u] = bitcast<u32>(hv0.z);
    gi_leaf_directory[tAt + 3u] = bitcast<u32>(hv1.x);
    gi_leaf_directory[tAt + 4u] = bitcast<u32>(hv1.y);
    gi_leaf_directory[tAt + 5u] = bitcast<u32>(hv1.z);
    gi_leaf_directory[tAt + 6u] = bitcast<u32>(hv2.x);
    gi_leaf_directory[tAt + 7u] = bitcast<u32>(hv2.y);
    gi_leaf_directory[tAt + 8u] = bitcast<u32>(hv2.z);
  }
  workgroupBarrier();

  if (doSubdivide && lane < triCount) {
    wg_rmin[lane] = min(sv0, min(sv1, sv2));
    wg_rmax[lane] = max(sv0, max(sv1, sv2));
  }
  workgroupBarrier();

  let numSubLeaves = (triCount + 3u) >> 2u;
  let subNodeBase = buildConfig.main.x + leafIdx * 5u;
  let subLeafBase = max(buildConfig.main.y, buildConfig.hotCache.z) + leafIdx * 32u;

  if (doSubdivide && lane < numSubLeaves) {
    let s0 = lane * 4u;
    let sCnt = min(4u, triCount - s0);
    var bLo = vec3f(3.0e38);
    var bHi = vec3f(-3.0e38);
    var packedLanes = 0u;
    for (var i = 0u; i < sCnt; i++) {
      let origLane = wg_keys[s0 + i] & 127u;
      packedLanes |= origLane << (i * 8u);
      bLo = min(bLo, wg_rmin[s0 + i]);
      bHi = max(bHi, wg_rmax[s0 + i]);
    }
    wg_v0[lane] = bLo;
    wg_v1[lane] = bHi;
    let sLaneBits =
      ((lane & 1u) << 7u) |
      ((lane & 2u) << 14u) |
      ((lane & 4u) << 21u) |
      ((lane & 8u) << 28u);
    let sLaneHi = (lane & 16u) << 25u;
    // Preserve the Morton-sorted hot triangle address encoded in the
    // record even when the leaf record moves to a different parent.
    wg_sahLeafMeta[lane]=vec2u(packedLanes|sLaneBits,sLaneHi|((leafIdx&0x03ffffffu)<<3u)|sCnt);
  }
  workgroupBarrier();

  gi_bt_select_micro_partition(lane,numSubLeaves,doSubdivide);
  // Reorder leaf bounds only. Actual sorted triangle data and all original
  // primitive IDs remain in their original source-local layout.
  if doSubdivide&&lane<numSubLeaves{
    let original=wg_sahBestOrder[lane];wg_rmin[lane]=wg_v0[original];wg_rmax[lane]=wg_v1[original];
  }
  workgroupBarrier();
  if doSubdivide&&lane<numSubLeaves{
    wg_v0[lane]=wg_rmin[lane];wg_v1[lane]=wg_rmax[lane];
  }
  workgroupBarrier();
  if doSubdivide&&lane<wg_sahBestSlots{
    var start=0u;var directCount=0u;var directBefore=0u;var innerBefore=0u;var groupedBefore=0u;
    for(var k=0u;k<wg_sahBestSlots;k++){
      let len=wg_sahBestLens[k];
      if len==1u{directCount++;}
      if k<lane{
        start+=len;
        if len==1u{directBefore++;}else{innerBefore++;groupedBefore+=len;}
      }
    }
    let len=wg_sahBestLens[lane];
    if len==1u{
      let m=wg_sahLeafMeta[wg_sahBestOrder[start]];
      cwbvh8Leaves[subLeafBase+directBefore]=GiCwbvh8Leaf(dirBase,row,m.x,m.y);
      wg_v0[32u+lane]=wg_v0[start];wg_v1[32u+lane]=wg_v1[start];
      wg_keys[lane]=${GI_CWBVH8_META_LEAF_BIT}u|directBefore;
    }else{
      let childLeafBase=subLeafBase+directCount+groupedBefore;
      for(var k=0u;k<len;k++){
        let m=wg_sahLeafMeta[wg_sahBestOrder[start+k]];
        cwbvh8Leaves[childLeafBase+k]=GiCwbvh8Leaf(dirBase,row,m.x,m.y);
      }
      let gBox=gi_bt_build_node(subNodeBase+1u+innerBefore,0u,childLeafBase,len,false,start,false);
      wg_v0[32u+lane]=gBox[0];wg_v1[32u+lane]=gBox[1];
      wg_keys[lane]=${GI_CWBVH8_META_INTERNAL_BIT}u|innerBefore;
    }
  }
  workgroupBarrier();
  if doSubdivide&&lane==0u{
    let _r=gi_bt_build_node(subNodeBase,subNodeBase+1u,subLeafBase,wg_sahBestSlots,false,32u,true);
    cwbvh8Leaves[leafIdx].triCount=0x80000000u|(subNodeBase&0x00ffffffu);
  }
}
`;
}

/**
 * Tightens CWBVH-8 leaf AABBs from GPU cluster directories, patches `directory[base + 19]`
 * primitive prefix offsets, propagates tight parent bounds bottom-up, and quantizes every
 * 80 B `GiCwbvh8Node` with IEEE-754 biased exponent shifts and conservative shared planes.
 */
export const GI_CWBVH8_REFIT_QUANTIZE_WGSL = /* wgsl */ `
${GI_CWBVH8_STRUCTS_WGSL}

struct GiBoundsBox {
  low: vec3f,
  pad0: u32,
  high: vec3f,
  pad1: u32,
}

@group(0) @binding(0) var<storage, read_write> directory: array<u32>;
@group(0) @binding(1) var<storage, read_write> cwbvh8Nodes: array<GiCwbvh8Node>;
@group(0) @binding(2) var<storage, read_write> cwbvh8Leaves: array<GiCwbvh8Leaf>;
@group(0) @binding(3) var<storage, read_write> leafBounds: array<GiBoundsBox>;
@group(0) @binding(4) var<storage, read_write> nodeBounds: array<GiBoundsBox>;
@group(0) @binding(5) var<storage, read> ordered: array<u32>;
@group(0) @binding(6) var<storage, read> segmentPrimitives: array<u32>;

fn gi_segment_primitive(directoryBase: u32) -> u32 {
  var start = 0u;
  var end = segmentPrimitives[0u];
  while (start < end) {
    let middle = (start + end) >> 1u;
    if (segmentPrimitives[1u + middle * 3u] < directoryBase) {
      start = middle + 1u;
    } else {
      end = middle;
    }
  }
  return start;
}

fn gi_quant_exp_byte(extent: f32) -> u32 {
  let stepRaw = max(extent, 1.0e-6) * (1.0 / 255.0);
  let biased = (bitcast<u32>(stepRaw) + 0x007fffffu) >> 23u;
  return clamp(biased, 1u, 254u);
}

@compute @workgroup_size(128)
fn gi_cwbvh8_refit_quantize(@builtin(local_invocation_id) id: vec3u) {
  let leafCount = min(arrayLength(&cwbvh8Leaves), segmentPrimitives[1u + segmentPrimitives[0u] * 3u]);
  for (var li = id.x; li < leafCount; li += 128u) {
    let leaf = cwbvh8Leaves[li];
    if(leaf.directoryBase==0x7ffffffdu){continue;}
    if (leaf.directoryBase == 0xffffffffu) {
      leafBounds[li] = GiBoundsBox(vec3f(3.0e38), 0u, vec3f(-3.0e38), 0u);
      continue;
    }
    let base = leaf.directoryBase + ${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES / 4}u +
      leaf.row * ${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES / 4}u;
    let low = bitcast<vec3f>(vec3u(directory[base + 8u], directory[base + 9u], directory[base + 10u]));
    let high = bitcast<vec3f>(vec3u(directory[base + 11u], directory[base + 12u], directory[base + 13u]));
    let segment = gi_segment_primitive(leaf.directoryBase);
    let firstTri = segmentPrimitives[2u + segment * 3u] + directory[base + 16u] - segmentPrimitives[3u + segment * 3u];
    directory[base + 19u] = firstTri;
    cwbvh8Leaves[li].firstTri = firstTri;
    cwbvh8Leaves[li].triCount = directory[base + 3u];
    leafBounds[li] = GiBoundsBox(low, 0u, high, 0u);
  }
  storageBarrier();

  let numLevels = ordered[0u];
  for (var level = 0u; level < numLevels; level++) {
    let first = ordered[1u + level * 2u];
    let count = ordered[2u + level * 2u];
    for (var lane = id.x; lane < count; lane += 128u) {
      let nodeIdx = ordered[first + lane];
      var node = cwbvh8Nodes[nodeIdx];
      let childNodeBase = node.base_meta.x;
      let leafBase = node.base_meta.y;

      var cLow: array<vec3f, 8>;
      var cHigh: array<vec3f, 8>;
      var cValid: array<bool, 8>;
      var pLow = vec3f(3.0e38);
      var pHigh = vec3f(-3.0e38);
      var imask = 0u;

      for (var k = 0u; k < 8u; k++) {
        let metaWord = select(node.base_meta.w, node.base_meta.z, k < 4u);
        let slotMeta = (metaWord >> ((k & 3u) * 8u)) & 0xffu;
        if (slotMeta == 0u) {
          cValid[k] = false;
          cLow[k] = vec3f(0.0);
          cHigh[k] = vec3f(0.0);
          continue;
        }
        var box: GiBoundsBox;
        if ((slotMeta & ${GI_CWBVH8_META_INTERNAL_BIT}u) != 0u) {
          imask |= (1u << k);
          box = nodeBounds[childNodeBase + (slotMeta & 0x1fu)];
        } else {
          box = leafBounds[leafBase + (slotMeta & 0x1fu)];
        }
        cValid[k] = true;
        cLow[k] = box.low;
        cHigh[k] = box.high;
        pLow = min(pLow, box.low);
        pHigh = max(pHigh, box.high);
      }

      if (pLow.x > pHigh.x) {
        pLow = vec3f(0.0);
        pHigh = vec3f(0.0);
      }
      // Bake conservative bounds padding at build time so runtime CWBVH-8 needs zero pad(3)/adjHi(3) VGPRs.
      let padEps = max(vec3f(1.0e-5), max(abs(pLow), abs(pHigh)) * 4.0e-6);
      pLow -= padEps;
      pHigh += padEps;
      nodeBounds[nodeIdx] = GiBoundsBox(pLow, 0u, pHigh, 0u);

      let ext = max(pHigh - pLow, vec3f(1.0e-6));
      let ex = gi_quant_exp_byte(ext.x);
      let ey = gi_quant_exp_byte(ext.y);
      let ez = gi_quant_exp_byte(ext.z);
      let invStep = vec3f(
        1.0 / bitcast<f32>(ex << 23u),
        1.0 / bitcast<f32>(ey << 23u),
        1.0 / bitcast<f32>(ez << 23u)
      );

      var qLoX0 = 0u;
      var qLoX1 = 0u;
      var qHiX0 = 0u;
      var qHiX1 = 0u;
      var qLoY0 = 0u;
      var qLoY1 = 0u;
      var qHiY0 = 0u;
      var qHiY1 = 0u;
      var qLoZ0 = 0u;
      var qLoZ1 = 0u;
      var qHiZ0 = 0u;
      var qHiZ1 = 0u;

      for (var k = 0u; k < 8u; k++) {
        if (!cValid[k]) {
          continue;
        }
        let qLo = vec3u(clamp(floor((cLow[k] - padEps - pLow) * invStep), vec3f(0.0), vec3f(254.0)));
        let qHi = vec3u(clamp(max(vec3f(qLo) + vec3f(1.0), ceil((cHigh[k] + padEps - pLow) * invStep)), vec3f(1.0), vec3f(255.0)));
        let shift = (k & 3u) * 8u;
        if (k < 4u) {
          qLoX0 |= qLo.x << shift;
          qHiX0 |= qHi.x << shift;
          qLoY0 |= qLo.y << shift;
          qHiY0 |= qHi.y << shift;
          qLoZ0 |= qLo.z << shift;
          qHiZ0 |= qHi.z << shift;
        } else {
          qLoX1 |= qLo.x << shift;
          qHiX1 |= qHi.x << shift;
          qLoY1 |= qLo.y << shift;
          qHiY1 |= qHi.y << shift;
          qLoZ1 |= qLo.z << shift;
          qHiZ1 |= qHi.z << shift;
        }
      }

      node.p_e_imask = vec4u(
        bitcast<u32>(pLow.x),
        bitcast<u32>(pLow.y),
        bitcast<u32>(pLow.z),
        ex | (ey << 8u) | (ez << 16u) | (imask << 24u)
      );
      node.q_x = vec4u(qLoX0, qLoX1, qHiX0, qHiX1);
      node.q_y = vec4u(qLoY0, qLoY1, qHiY0, qHiY1);
      node.q_z = vec4u(qLoZ0, qLoZ1, qHiZ0, qHiZ1);
      cwbvh8Nodes[nodeIdx] = node;
    }
    storageBarrier();
  }
}
`;

/**
 * 64-Bin `(octant << 3) | coarse_morton3(origin)` ray sorter (`O(1)` atomic global bin offsets,
 * `0` loop over workgroups in prefix, `1` LDS atomic in scatter -> `~20x` faster at 262k rays).
 * Layout of `sort_block_hist`: `[0..63]` = global bin totals/bases (cleared to 0 before hist),
 * `[(wg + 1) * 64 .. + 63]` = per-workgroup intra-bin offset.
 */
export const GI_CWBVH8_SORT_RAYS_WGSL = /* wgsl */ `
${GI_SCENE_RAY_WGSL}

@group(0) @binding(0) var<storage, read> sort_rays: array<GiSceneRay>;
@group(0) @binding(1) var<storage, read_write> sort_block_hist: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> sort_indices: array<u32>;
@group(0) @binding(3) var<uniform> sort_params: vec4u; // x = rayCount, y = groupCount

var<workgroup> wg_sort_hist: array<atomic<u32>, ${GI_CWBVH8_SORT_BINS}>;
var<workgroup> wg_sort_offsets: array<u32, ${GI_CWBVH8_SORT_BINS}>;

fn gi_cwbvh8_ray_bin(ray: GiSceneRay) -> u32 {
  let d = ray.directionFar.xyz;
  let oct = (select(0u, 1u, d.x < 0.0)) | (select(0u, 2u, d.y < 0.0)) | (select(0u, 4u, d.z < 0.0));
  let p = ray.originNear.xyz;
  let q = vec3u(vec3i(floor(p * 0.25)) & vec3i(1));
  let m3 = q.x | (q.y << 1u) | (q.z << 2u);
  return (oct << 3u) | m3;
}

@compute @workgroup_size(${GI_CWBVH8_WORKGROUP})
fn gi_cwbvh8_sort_hist(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  atomicStore(&wg_sort_hist[lid], 0u);
  workgroupBarrier();
  let rayIdx = wg.x * ${GI_CWBVH8_WORKGROUP}u + lid;
  if (rayIdx < sort_params.x) {
    let bin = gi_cwbvh8_ray_bin(sort_rays[rayIdx]);
    atomicAdd(&wg_sort_hist[bin], 1u);
  }
  workgroupBarrier();
  let c = atomicLoad(&wg_sort_hist[lid]);
  let blockBase = select(0u, atomicAdd(&sort_block_hist[lid], c), c > 0u);
  atomicStore(&sort_block_hist[(wg.x + 1u) * ${GI_CWBVH8_SORT_BINS}u + lid], blockBase);
}

@compute @workgroup_size(${GI_CWBVH8_SORT_BINS})
fn gi_cwbvh8_sort_prefix(@builtin(local_invocation_index) bin: u32) {
  wg_sort_offsets[bin] = atomicLoad(&sort_block_hist[bin]);
  workgroupBarrier();
  var binBase = 0u;
  for (var b = 0u; b < bin; b++) {
    binBase += wg_sort_offsets[b];
  }
  atomicStore(&sort_block_hist[bin], binBase);
}

@compute @workgroup_size(${GI_CWBVH8_WORKGROUP})
fn gi_cwbvh8_sort_scatter(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let baseOff = atomicLoad(&sort_block_hist[lid]) +
    atomicLoad(&sort_block_hist[(wg.x + 1u) * ${GI_CWBVH8_SORT_BINS}u + lid]);
  atomicStore(&wg_sort_hist[lid], baseOff);
  workgroupBarrier();
  let rayIdx = wg.x * ${GI_CWBVH8_WORKGROUP}u + lid;
  if (rayIdx >= sort_params.x) {
    return;
  }
  let bin = gi_cwbvh8_ray_bin(sort_rays[rayIdx]);
  let dst = atomicAdd(&wg_sort_hist[bin], 1u);
  if (dst < sort_params.x) {
    sort_indices[dst] = rayIdx;
  }
}
`;

/**
 * Pure geometry `Merged-CWBVH-8` ray traversal kernel (`@workgroup_size(64)`, `4.00 KiB` LDS, `0 B` spill):
 * - Cached mode (`cachedTriangles = true`): reads `36 B` `GiCwbvh8Tri` records with ZERO V5 bank bindings
 *   and ZERO attribute decoding (`<= 40 VGPR` target on Turing).
 * - Uncached mode (`cachedTriangles = false`): decodes V5 positions directly from resident banks when the
 *   scene exceeds the admitted triangle cache budget.
 * - Optional `sortedOrder`: consumes `64-Bin` sorted ray indices for warp coherence.
 */
/** Storage bindings used by the standalone trace entry points. Missing-page
 * feedback is packed in the existing leaf binding (read_write), not an
 * additional binding; WPO adds uniforms/textures, not storage. Keep admission
 * and all normal/sorted/continuation pipeline choices on this same ABI. */
export function giCwbvh8TraceStorageBindings(bankCount: number, sortedOrder = false, multiWave = false): number {
  return 11 + bankCount + Number(sortedOrder) + 2 * Number(multiWave);
}

/** A retained immutable topology proof bounds every possible traversal (not a
 * measured distribution). Choose a bounded power-of-two LDS class no larger
 * than the original configured stack, preserving explicit diagnostic limits. */
export function giCertifiedIndirectStackDepth(maximumEntries:number|null,configuredDepth:number,maxWaves:number,leafCount:number):number|null{
  if(maximumEntries===null||!Number.isInteger(maximumEntries)||maximumEntries<0||
     !Number.isInteger(configuredDepth)||configuredDepth<1||configuredDepth>64||maximumEntries>configuredDepth||
     !Number.isInteger(maxWaves)||maxWaves<=1||!Number.isInteger(leafCount)||leafCount<1||leafCount>65536)return null;
  return Math.min(configuredDepth,2**Math.ceil(Math.log2(Math.max(1,maximumEntries))));
}

export type GiExactTraceSpecialization=Readonly<{distance:boolean;domain:boolean;opticalClosest:boolean;accountWork:boolean;prefilledFacts?:boolean}>;
export function giCwbvh8TraceWgsl(
  cachedTriangles: boolean,
  bankCount = 4,
  sortedOrder = false,
  stackDepth = GI_CWBVH8_LDS_STACK_DEPTH,
  multiWave = false,
  withWpo = false,
  solidSpawn = false,
  // The production hit status is authoritative; diagnostic header conservation
  // is optional. Next-wave COUNT, spill writes and indirect args remain required.
  accountQueryHeaders = true,
  screenCandidate = false,
  compactFacts=false,
  specialization?:GiExactTraceSpecialization,
  selectedOrder=false,
  currentAddressHints=false
): string {
  if(selectedOrder&&(sortedOrder||screenCandidate||compactFacts&&(multiWave||!cachedTriangles||specialization?.accountWork!==false)))throw new Error("Invalid selected exact query profile");
  if(currentAddressHints&&(!compactFacts||sortedOrder||selectedOrder||multiWave||!cachedTriangles||specialization?.accountWork!==false||specialization?.opticalClosest!==true||specialization?.prefilledFacts===true))throw new Error("Direct current addresses require an actual certified compact primary profile");
  if(screenCandidate&&(!cachedTriangles||sortedOrder))throw new Error("Screen seed requires current cached exact closest-ray profile");
  const withDistance=specialization?.distance??true,withDomain=specialization?.domain??true;
  const opticalClosest=specialization?.opticalClosest??false,accountWork=specialization?.accountWork??true;
  const prefilledFacts=specialization?.prefilledFacts===true;
  if(prefilledFacts&&(!compactFacts||!cachedTriangles||withDistance||withDomain||accountWork||!opticalClosest))throw new Error("Prefilled facts require certified current compact cached optical profile");
  const effectiveStackDepth = Math.max(1, Math.min(64, Math.floor(stackDepth)));
  const leafSupportWgsl = cachedTriangles
    ? /* wgsl */ `
${giSplitResidentBanksWgsl(0, 0, 1, bankCount, "gi_tr")}
@group(0) @binding(4) var<storage, read> gi_leaf_directory: array<u32>;
fn gi_tr_meta_word(word: u32) -> u32 {
  return gi_leaf_directory[word];
}
fn gi_tr_meta_len() -> u32 {
  return arrayLength(&gi_leaf_directory);
}
${giV5ClusterDecodeHelpersWgsl(
  "gi_tr",
  "gi_tr_bank_word",
  "gi_tr_bank_len",
  "gi_tr_meta_word",
  "gi_tr_meta_len"
)}
fn gi_leaf_finite(value: f32) -> bool {
  return (bitcast<u32>(value) & 0x7f800000u) != 0x7f800000u;
}
${GI_WATERTIGHT_WGSL}
`
    : /* wgsl */ `
${giExactLeafWgsl(0, 0, false, bankCount)}
`;

  const spawnSupport = !solidSpawn ? "" : /* wgsl */`
${GI_SPAWN_PLANE_WGSL}
struct GiSpawnTriangle{points:array<vec3f,3>,valid:bool}
fn gi_spawn_prior_triangle(ray:GiSceneRay${withWpo?",leafWpo:bool,inst:WorldWpoInstance":""})->GiSpawnTriangle{
 var result:GiSpawnTriangle;
 let priorAt=ray.rules.y>>5u;let priorPacked=ray.rules.w;let priorLocal=priorPacked&127u;let priorRow=priorPacked>>7u;
 let localAt=${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+priorRow*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
 if priorAt<localAt||priorAt+27u>=arrayLength(&gi_leaf_directory){return result;}
 let priorDir=priorAt-localAt;if priorDir+2u>=arrayLength(&gi_leaf_directory)||priorRow>=gi_leaf_directory[priorDir+2u]{return result;}let count=gi_leaf_directory[priorAt+3u];if priorLocal>=count||count>128u{return result;}
 ${cachedTriangles?`
 let pBank = gi_leaf_directory[priorAt + 20u];
 let pBase = gi_leaf_directory[priorAt + 21u];
 let pPayload = gi_leaf_directory[priorAt + 22u];
 let pMeshletOff = ${OEGPACK_V4_GROUP_HEADER_BYTES}u + gi_leaf_directory[priorAt + 2u] * ${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u;
 let bankWords = gi_tr_bank_len(pBank);
 if (pBank >= ${bankCount}u || pPayload < ${OEGPACK_V4_GROUP_HEADER_BYTES}u || pMeshletOff + ${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u > pPayload) {
   return result;
 }
 let mWord = (pBase + pMeshletOff) >> 2u;
 if (mWord + 14u > bankWords) {
   return result;
 }
 let m0 = gi_tr_bank_word(pBank, mWord);
 let vCnt = m0 & 0xffu;
 let tCnt = (m0 >> 8u) & 0xffu;
 let isWide = ((m0 >> 16u) & ${GEOMETRY_LAYOUT_V5.meshletFlags.widePosition}u) != 0u;
 let vOff = gi_tr_bank_word(pBank, mWord + 1u);
 let tOff = gi_tr_bank_word(pBank, mWord + 2u);
 let triBaseWord = (pBase + tOff) >> 2u;
 let posBaseWord = (pBase + vOff) >> 2u;
 let vertWords = vCnt * select(2u, 3u, isWide);
 if (tCnt != count || vCnt < 3u || triBaseWord > bankWords || tCnt > bankWords - triBaseWord || posBaseWord > bankWords || vertWords > bankWords - posBaseWord) {
   return result;
 }
 let corners = gi_tr_v5_tri_indices(pBank, triBaseWord, priorLocal);
 if (corners.w == 0u || any(corners.xyz >= vec3u(vCnt))) {
   return result;
 }
 let posStepLog2 = bitcast<i32>((gi_leaf_directory[priorAt + 27u] & 0xffu) << 24u) >> 24u;
 let posScale = exp2(f32(posStepLog2));
 let posOrigin = vec3i(
   bitcast<i32>(gi_tr_bank_word(pBank, mWord + 11u)),
   bitcast<i32>(gi_tr_bank_word(pBank, mWord + 12u)),
   bitcast<i32>(gi_tr_bank_word(pBank, mWord + 13u))
 );
 result.points = array<vec3f, 3>(
   gi_tr_v5_pos(pBank, posBaseWord, isWide, posOrigin, posScale, corners.x),
   gi_tr_v5_pos(pBank, posBaseWord, isWide, posOrigin, posScale, corners.y),
   gi_tr_v5_pos(pBank, posBaseWord, isWide, posOrigin, posScale, corners.z)
 );
 ${withWpo?`if leafWpo{let attrs=world_wpo_aux_triangle(priorDir,priorRow,priorLocal);if !attrs.valid{return result;}
  result.points[0]=world_wpo_vertex(result.points[0],attrs.normal.x,attrs.color.x,attrs.hasColor,inst);
  result.points[1]=world_wpo_vertex(result.points[1],attrs.normal.y,attrs.color.y,attrs.hasColor,inst);
  result.points[2]=world_wpo_vertex(result.points[2],attrs.normal.z,attrs.color.z,attrs.hasColor,inst);
 }`:""}
 result.valid = true;
 `: `
 // Restore the same invocation's current leaf decoder after the prior
 // immutable source triangle has been recovered from its own directory.
 let saveBank=gi_leaf_bank;let saveDir=gi_leaf_directory_base;let saveFormat=gi_leaf_format_word;
 gi_leaf_bank=gi_leaf_directory[priorAt+20u];gi_leaf_directory_base=priorDir;gi_leaf_format_word=localAt+24u;
 let base=gi_leaf_directory[priorAt+21u];let meshlet=geometry_v5_meshlet_header(base+${OEGPACK_V4_GROUP_HEADER_BYTES}u+gi_leaf_directory[priorAt+2u]*${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u);
 let format=geometry_v5_format(GI_LEAF_FORMAT_ADDRESS);
 if meshlet.triangle_count==count{
   let corners=gi_leaf_tri_indices(gi_leaf_bank,(base+meshlet.triangle_byte_offset)>>2u,priorLocal);let vert=base+meshlet.vertex_byte_offset;
   if all(corners<vec3u(meshlet.vertex_count)){
    result.points=array<vec3f,3>(frame_vertex_position_v5(vert,meshlet,format,corners.x),frame_vertex_position_v5(vert,meshlet,format,corners.y),frame_vertex_position_v5(vert,meshlet,format,corners.z));
    ${withWpo?`if leafWpo{
      let color=(format.mask&32u)!=0u;
      for(var k=0u;k<3u;k++){let c=corners[k];result.points[k]=world_wpo_vertex(result.points[k],world_wpo_raw_normal(vert,meshlet,format,c),world_wpo_raw_color(vert,meshlet,format,c),color,inst);}
    }`:""}
    result.valid=true;
   }
 }
 gi_leaf_bank=saveBank;gi_leaf_directory_base=saveDir;gi_leaf_format_word=saveFormat;
 `}
 return result;
}
`;
  const leafTriIntersectWgsl = cachedTriangles
    ? /* wgsl */ `
        let hdrAt = gi_query_limits.z + clusterIdx * 8u;
        let metaLen = arrayLength(&gi_leaf_directory);
        if (hdrAt >= metaLen || 8u > metaLen - hdrAt) {
          gi_record_unres(lid, near, GI_QUERY_INVALID);
        } else {
          let hw1 = gi_leaf_directory[hdrAt + 1u];
          let cTriCnt = (gi_leaf_directory[hdrAt + 2u] >> 8u) & 0xffu;
          let isHot = (hw1 & 0x20000000u) != 0u;
          var tAt = 0u;
          var leafOk = (hw1 & 0x80000000u) != 0u && cTriCnt > 0u;
          if (leafOk && isHot) {
            let hotBase = gi_leaf_directory[hdrAt + 3u];
            let fTri = leaf.firstTri;
            let sLane =
              ((fTri >> 7u) & 1u) |
              ((fTri >> 14u) & 2u) |
              ((fTri >> 21u) & 4u) |
              ((fTri >> 28u) & 8u) |
              ((leaf.triCount >> 25u) & 16u);
            let subOff = select(sLane * 4u, 0u, isFullCluster);
            leafOk =
              subOff < cTriCnt &&
              triangles <= cTriCnt - subOff &&
              hotBase <= metaLen &&
              cTriCnt * 9u <= metaLen - hotBase;
            tAt = hotBase + subOff * 9u;
          }
          if (!leafOk) {
            gi_record_unres(lid, near, GI_QUERY_INVALID);
          } else {
            for (var candidate = 0u; candidate < triangles; candidate++) {
              let origCand = select((leaf.firstTri >> (candidate * 8u)) & 127u, candidate, isFullCluster);
              if (origCand >= cTriCnt) {
                gi_record_unres(lid, near, GI_QUERY_INVALID);
                break;
              }
              var v0: vec3f;
              var v1: vec3f;
              var v2: vec3f;
              if (isHot) {
                v0 = vec3f(
                  bitcast<f32>(gi_leaf_directory[tAt]),
                  bitcast<f32>(gi_leaf_directory[tAt + 1u]),
                  bitcast<f32>(gi_leaf_directory[tAt + 2u])
                );
                v1 = vec3f(
                  bitcast<f32>(gi_leaf_directory[tAt + 3u]),
                  bitcast<f32>(gi_leaf_directory[tAt + 4u]),
                  bitcast<f32>(gi_leaf_directory[tAt + 5u])
                );
                v2 = vec3f(
                  bitcast<f32>(gi_leaf_directory[tAt + 6u]),
                  bitcast<f32>(gi_leaf_directory[tAt + 7u]),
                  bitcast<f32>(gi_leaf_directory[tAt + 8u])
                );
                tAt += 9u;
              } else {
                let coldTri = gi_tr_load_cluster_tri(0u, gi_query_limits.z, clusterIdx, origCand);
                if (!coldTri.valid) {
                  gi_record_unres(lid, near, GI_QUERY_INVALID);
                  break;
                }
                v0 = coldTri.v0;
                v1 = coldTri.v1;
                v2 = coldTri.v2;
              }
              ${withWpo ? /* wgsl */ `
              var hit:GiWatertightHit;
              if leafWpo {
                let attrs=world_wpo_aux_triangle(leaf.directoryBase,leaf.row,origCand);
                if !attrs.valid {gi_record_unres(lid,near,GI_QUERY_MISSING);break;}
                let w0=world_wpo_vertex(v0,attrs.normal.x,attrs.color.x,attrs.hasColor,wpoInstance);
                let w1=world_wpo_vertex(v1,attrs.normal.y,attrs.color.y,attrs.hasColor,wpoInstance);
                let w2=world_wpo_vertex(v2,attrs.normal.z,attrs.color.z,attrs.hasColor,wpoInstance);
                hit=gi_watertight_intersect(w0,w1,w2,gi_watertight_setup(gi_rays[rayIdx].originNear.xyz,gi_rays[rayIdx].directionFar.xyz),near,bestT);
              }else{hit=gi_watertight_intersect(v0,v1,v2,setup,near,bestT);}
              ` : "let hit = gi_watertight_intersect(v0, v1, v2, setup, near, bestT);"}
              ${accountWork?"triTests++;":""}
              if (hit.unknown) {
                gi_record_unres(lid, near, (GI_QUERY_BUDGET | (1u << 8u)));
                break;
              }
              if (hit.accepted) {
                let candSrc = gi_tr_cluster_orig_tri(0u, gi_query_limits.z, clusterIdx, origCand);
                if (candSrc == 0xffffffffu) {
                  gi_record_unres(lid, near, GI_QUERY_INVALID);
                  break;
                }
                let instMeta = wg_tr_ctx[6u * ${GI_CWBVH8_WORKGROUP}u + lid];
                let ordinal = instMeta & 0x0fffffffu;
                let det_neg = (instMeta & 0x10000000u) != 0u;
                ${opticalClosest?"":"let anyOpaque = (instMeta & 0x20000000u) != 0u;"}
                let rulesX = gi_rays[rayIdx].rules.x;
                let rulesW = gi_rays[rayIdx].rules.w;
                let prevMaskOrdPlus1 = rulesX >> 4u;
                let hasPrevMask = prevMaskOrdPlus1 != 0u;
                let prevMaskOrd = select(0u, prevMaskOrdPlus1 - 1u, hasPrevMask);
                ${solidSpawn?`let isSpawn=(gi_rays[rayIdx].rules.y&GI_RAY_SURFACE_SPAWN_BIT)!=0u;`:"let isSpawn=false;"}
${opticalClosest?"let excluded=0xffffffffu;let passesFloor=true;":`                let excluded = select(0xffffffffu, rulesW, !isSpawn && hasPrevMask && ordinal == prevMaskOrd);
                let floorMode = select(
                  0u,
                  select(0u, select(1u, 2u, ordinal == prevMaskOrd), ordinal <= prevMaskOrd),
                  hasPrevMask&&!isSpawn
                );
                let tFloor = gi_rays[rayIdx].originNear.w;
                let passesFloor =
                  floorMode == 0u ||
                  (floorMode == 1u && hit.t > tFloor) ||
                  (floorMode == 2u && (hit.t > tFloor || (hit.t == tFloor && candSrc > excluded)));
`}
                ${solidSpawn?`
 let spawnSameOwner=isSpawn&&hasPrevMask&&ordinal==prevMaskOrd;
 var spawnExcluded=false;
 if spawnSameOwner{
   let sr=gi_rays[rayIdx];let at=dirBase+${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+leaf.row*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
   if (sr.rules.y>>5u)==0x07ffffffu{spawnExcluded=hit.t<=bitcast<f32>(sr.rules.w);}
   else if at==(sr.rules.y>>5u)&&origCand==(sr.rules.w&127u){spawnExcluded=true;}
   else{
     let previous=gi_spawn_prior_triangle(sr${withWpo?",leafWpo,wpoInstance":""});
     if !previous.valid{gi_record_unres(lid,hit.t,GI_QUERY_UNSUPPORTED);spawnExcluded=true;}
     else{
       var actual=array<vec3f,3>(v0,v1,v2);
       ${withWpo?`if leafWpo{let attrs=world_wpo_aux_triangle(dirBase,leaf.row,origCand);if !attrs.valid{gi_record_unres(lid,hit.t,GI_QUERY_UNSUPPORTED);spawnExcluded=true;}else{
       actual[0]=world_wpo_vertex(v0,attrs.normal.x,attrs.color.x,attrs.hasColor,wpoInstance);actual[1]=world_wpo_vertex(v1,attrs.normal.y,attrs.color.y,attrs.hasColor,wpoInstance);actual[2]=world_wpo_vertex(v2,attrs.normal.z,attrs.color.z,attrs.hasColor,wpoInstance);
       }}`:""}
       let relation=gi_spawn_plane_relation(previous.points,actual);
       if relation==2u{gi_record_unres(lid,hit.t,GI_QUERY_UNSUPPORTED);spawnExcluded=true;}
       else if relation==1u{spawnExcluded=true;}
       else{
         let spawnOrigin=${withWpo ? "select(localOrigin, gi_rays[rayIdx].originNear.xyz, leafWpo)" : "localOrigin"};
         let spawnDir=${withWpo ? "select(localDirection, gi_rays[rayIdx].directionFar.xyz, leafWpo)" : "localDirection"};
         spawnExcluded=gi_spawn_shared_boundary_same_parity(previous.points,actual,spawnOrigin,spawnDir,hit.front,hit.t);
       }
     }
   }
 }
 `:"let spawnExcluded=false;"}
                if (candSrc != excluded && passesFloor && !spawnExcluded) {
                  let bestInst = wg_tr_ctx[3u * ${GI_CWBVH8_WORKGROUP}u + lid];
                  let bestPrim = wg_tr_ctx[4u * ${GI_CWBVH8_WORKGROUP}u + lid];
                  let winsTie = ordinal < bestInst || (ordinal == bestInst && candSrc < bestPrim);
                  if (bestInst == 0xffffffffu || hit.t < gi_best_t || (hit.t == gi_best_t && winsTie)) {
                    bestT = hit.t;
                    gi_best_t = hit.t;
                    wg_tr_ctx[3u * ${GI_CWBVH8_WORKGROUP}u + lid] = ordinal;
                    wg_tr_ctx[4u * ${GI_CWBVH8_WORKGROUP}u + lid] = candSrc;
                    gi_hits[rayIdx].surface = vec4f(hit.t, hit.barycentrics, f32(hit.front != (det_neg ${withWpo ? "&& !leafWpo" : ""})));
                    gi_hits[rayIdx].uvUnknown.w = bitcast<f32>(leaf.row * 128u + origCand);
                    gi_hits[rayIdx].work.z = dirBase;
                    ${compactFacts&&!accountWork?`gi_hits[rayIdx].work.y=0x80000000u|clusterIdx;`:""}
${opticalClosest?"":`                    if (anyOpaque) {
                      wg_tr_ctx[7u * ${GI_CWBVH8_WORKGROUP}u + lid] = 0u;
                      earlyOpaque = true;
                      break;
                    }`}
                  }
                }
              }
            }
          }
        }
`
    : /* wgsl */ `
        let at = ${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES / 4}u + leaf.row * ${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES / 4}u;
        gi_leaf_directory_base = dirBase;
        gi_leaf_bank = gi_leaf_directory[dirBase + at + 20u];
        let grpBase = gi_leaf_directory[dirBase + at + 21u];
        let payload = gi_leaf_directory[dirBase + at + 22u];
        let meshletOffset = ${OEGPACK_V4_GROUP_HEADER_BYTES}u +
          gi_leaf_directory[dirBase + at + 2u] * ${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u;
        if (gi_leaf_bank >= 4u || payload < ${OEGPACK_V4_GROUP_HEADER_BYTES}u ||
          meshletOffset + ${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u > payload) {
          gi_record_unres(lid, near, (GI_QUERY_BUDGET | (2u << 8u)));
        } else {
          let meshlet = geometry_v5_meshlet_header(grpBase + meshletOffset);
          gi_leaf_format_word = at + 24u;
          let format = geometry_v5_format(GI_LEAF_FORMAT_ADDRESS);
          if (meshlet.triangle_count != triangles || meshlet.material_id != gi_leaf_directory[dirBase + at + 4u]) {
            gi_record_unres(lid, near, (GI_QUERY_BUDGET | (3u << 8u)));
          } else {
            let leafBank = gi_leaf_bank;
            let triBaseWord = (grpBase + meshlet.triangle_byte_offset) >> 2u;
            let posBaseWord = (grpBase + meshlet.vertex_byte_offset) >> 2u;
            let isWide = (meshlet.flags & ${GEOMETRY_LAYOUT_V5.meshletFlags.widePosition}u) != 0u;
            let posScale = exp2(f32(format.position_step_log2));
            let srcPrimBase = gi_leaf_directory[dirBase + at + 18u];
            for (var candidate = 0u; candidate < triangles; candidate++) {
              let indices = gi_leaf_tri_indices(leafBank, triBaseWord, candidate);
              let v0 = gi_leaf_position_v5(leafBank, posBaseWord, isWide, meshlet.position_origin, posScale, indices.x);
              let v1 = gi_leaf_position_v5(leafBank, posBaseWord, isWide, meshlet.position_origin, posScale, indices.y);
              let v2 = gi_leaf_position_v5(leafBank, posBaseWord, isWide, meshlet.position_origin, posScale, indices.z);
              ${withWpo ? /* wgsl */ `
              var hit:GiWatertightHit;
              if leafWpo {
                let vertexBase=grpBase+meshlet.vertex_byte_offset;
                let hasColor=(format.mask&32u)!=0u;
                let w0=world_wpo_vertex(v0,world_wpo_raw_normal(vertexBase,meshlet,format,indices.x),
                  world_wpo_raw_color(vertexBase,meshlet,format,indices.x),hasColor,wpoInstance);
                let w1=world_wpo_vertex(v1,world_wpo_raw_normal(vertexBase,meshlet,format,indices.y),
                  world_wpo_raw_color(vertexBase,meshlet,format,indices.y),hasColor,wpoInstance);
                let w2=world_wpo_vertex(v2,world_wpo_raw_normal(vertexBase,meshlet,format,indices.z),
                  world_wpo_raw_color(vertexBase,meshlet,format,indices.z),hasColor,wpoInstance);
                hit=gi_watertight_intersect(w0,w1,w2,gi_watertight_setup(gi_rays[rayIdx].originNear.xyz,gi_rays[rayIdx].directionFar.xyz),near,bestT);
              }else{hit=gi_watertight_intersect(v0,v1,v2,setup,near,bestT);}
              ` : "let hit = gi_watertight_intersect(v0, v1, v2, setup, near, bestT);"}
              ${accountWork?"triTests++;":""}
              if (hit.unknown) {
                gi_record_unres(lid, near, (GI_QUERY_BUDGET | (4u << 8u)));
                break;
              }
              if (hit.accepted) {
                let instMeta = wg_tr_ctx[6u * ${GI_CWBVH8_WORKGROUP}u + lid];
                let ordinal = instMeta & 0x0fffffffu;
                let det_neg = (instMeta & 0x10000000u) != 0u;
                ${opticalClosest?"":"let anyOpaque = (instMeta & 0x20000000u) != 0u;"}
                let rulesX = gi_rays[rayIdx].rules.x;
                let rulesW = gi_rays[rayIdx].rules.w;
                let prevMaskOrdPlus1 = rulesX >> 4u;
                let hasPrevMask = prevMaskOrdPlus1 != 0u;
                let prevMaskOrd = select(0u, prevMaskOrdPlus1 - 1u, hasPrevMask);
                ${solidSpawn?`let isSpawn=(gi_rays[rayIdx].rules.y&GI_RAY_SURFACE_SPAWN_BIT)!=0u;`:"let isSpawn=false;"}
                let candSrc = gi_leaf_directory[dirBase + srcPrimBase + candidate];
${opticalClosest?"let excluded=0xffffffffu;let passesFloor=true;":`                let excluded = select(0xffffffffu, rulesW, !isSpawn && hasPrevMask && ordinal == prevMaskOrd);
                let floorMode = select(
                  0u,
                  select(0u, select(1u, 2u, ordinal == prevMaskOrd), ordinal <= prevMaskOrd),
                  hasPrevMask&&!isSpawn
                );
                let tFloor = gi_rays[rayIdx].originNear.w;

                let passesFloor =
                  floorMode == 0u ||
                  (floorMode == 1u && hit.t > tFloor) ||
                  (floorMode == 2u && (hit.t > tFloor || (hit.t == tFloor && candSrc > excluded)));
`}
                ${solidSpawn?`
 let spawnSameOwner=isSpawn&&hasPrevMask&&ordinal==prevMaskOrd;
 var spawnExcluded=false;
 if spawnSameOwner{
   let sr=gi_rays[rayIdx];let at=dirBase+${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+leaf.row*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
   if (sr.rules.y>>5u)==0x07ffffffu{spawnExcluded=hit.t<=bitcast<f32>(sr.rules.w);}
   else if at==(sr.rules.y>>5u)&&candidate==(sr.rules.w&127u){spawnExcluded=true;}
   else{
     let previous=gi_spawn_prior_triangle(sr${withWpo?",leafWpo,wpoInstance":""});
     if !previous.valid{gi_record_unres(lid,hit.t,GI_QUERY_UNSUPPORTED);spawnExcluded=true;}
     else{
       var actual=array<vec3f,3>(v0,v1,v2);
       ${withWpo?`if leafWpo{let vert=grpBase+meshlet.vertex_byte_offset;let color=(format.mask&32u)!=0u;for(var k=0u;k<3u;k++){let c=indices[k];actual[k]=world_wpo_vertex(actual[k],world_wpo_raw_normal(vert,meshlet,format,c),world_wpo_raw_color(vert,meshlet,format,c),color,wpoInstance);}}`:""}
       let relation=gi_spawn_plane_relation(previous.points,actual);
       if relation==2u{gi_record_unres(lid,hit.t,GI_QUERY_UNSUPPORTED);spawnExcluded=true;}
       else if relation==1u{spawnExcluded=true;}
       else{
         let spawnOrigin=${withWpo ? "select(localOrigin, gi_rays[rayIdx].originNear.xyz, leafWpo)" : "localOrigin"};
         let spawnDir=${withWpo ? "select(localDirection, gi_rays[rayIdx].directionFar.xyz, leafWpo)" : "localDirection"};
         spawnExcluded=gi_spawn_shared_boundary_same_parity(previous.points,actual,spawnOrigin,spawnDir,hit.front,hit.t);
       }
     }
   }
 }
 `:"let spawnExcluded=false;"}
                if (candSrc != excluded && passesFloor && !spawnExcluded) {
                  let bestInst = wg_tr_ctx[3u * ${GI_CWBVH8_WORKGROUP}u + lid];
                  let bestPrim = wg_tr_ctx[4u * ${GI_CWBVH8_WORKGROUP}u + lid];
                  let winsTie = ordinal < bestInst || (ordinal == bestInst && candSrc < bestPrim);
                  if (bestInst == 0xffffffffu || hit.t < gi_best_t || (hit.t == gi_best_t && winsTie)) {
                    bestT = hit.t;
                    gi_best_t = hit.t;
                    wg_tr_ctx[3u * ${GI_CWBVH8_WORKGROUP}u + lid] = ordinal;
                    wg_tr_ctx[4u * ${GI_CWBVH8_WORKGROUP}u + lid] = candSrc;
                    gi_hits[rayIdx].surface = vec4f(hit.t, hit.barycentrics, f32(hit.front != (det_neg ${withWpo ? "&& !leafWpo" : ""})));
                    gi_hits[rayIdx].uvUnknown.w = bitcast<f32>(leaf.row * 128u + candidate);
                    gi_hits[rayIdx].work.z = dirBase;
${opticalClosest?"":`                    if (anyOpaque) {
                      wg_tr_ctx[7u * ${GI_CWBVH8_WORKGROUP}u + lid] = 0u;
                      earlyOpaque = true;
                      break;
                    }`}
                  }
                }
              }
            }
          }
        }
`;

  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
${GI_SCENE_RAY_WGSL}
${GI_CWBVH8_STRUCTS_WGSL}
${GI_CWBVH8_BOX_HELPERS_WGSL}
${multiWave ? QUERY_QUEUE_ABI_WGSL : ""}
${leafSupportWgsl}
${spawnSupport}
${withDistance?giAssetDistanceWgsl(0,12):""}

@group(0) @binding(5) var<storage, read> gi_cwbvh8_nodes: array<GiCwbvh8Node>;
@group(0) @binding(6) var<storage, read> gi_instance_cwbvh: array<vec4u>;
@group(0) @binding(7) var<storage, read> gi_instances: array<EEngineInstanceRecord>;
@group(0) @binding(8) var<storage, read> gi_transforms: array<GeometryQueryInstance>;
@group(0) @binding(9) var<storage, read> gi_top: array<GiTopNode>;
@group(0) @binding(10) var<storage, read> gi_rays: array<GiSceneRay>;
@group(0) @binding(11) var<storage, read_write> gi_hits: array<${compactFacts?"GiSceneHitFact":"GiSceneHit"}>;
@group(0) @binding(14) var<uniform> gi_query_limits: vec4u;
@group(0) @binding(15) var<storage, read> gi_cwbvh8_leaves: array<GiCwbvh8Leaf>;
${sortedOrder||selectedOrder ? `@group(0) @binding(16) var<storage, read> gi_sorted_ray_ids: array<u32>;` : ""}
${withDomain?"@group(0) @binding(19) var<uniform> gi_query_domain: array<vec4f, 2>;":""}
${screenCandidate?`@group(0) @binding(24) var<storage,read> gi_screen_candidates:array<vec4u>;
@group(0) @binding(25) var<storage,read> gi_screen_source_rows:array<vec4u>;`:""}
${withWpo ? /* wgsl */ `
${worldWpoVertexWgsl(0,21,22,23)}
fn gi_wpo_instance(ord:u32)->WorldWpoInstance{
  let source=gi_instances[ord];
  return WorldWpoInstance(source.current_affine_0,source.current_affine_1,source.current_affine_2,
    source.bounds_min.xyz,source.bounds_max.xyz,eengine_instance_wind_params_bits(source));
}
${cachedTriangles ? /* wgsl */ `
@group(0) @binding(20) var<uniform> gi_wpo_aux_info: vec4u;
fn gi_wpo_word(at:u32)->u32{return gi_leaf_directory[gi_wpo_aux_info.x+at];}
fn gi_wpo_word_count()->u32{return gi_wpo_aux_info.y;}
${worldWpoAuxReadWgsl("gi_wpo_word","gi_wpo_word_count")}
` : WORLD_WPO_V5_ATTR_WGSL}
` : ""}
${
  multiWave
    ? `
@group(1) @binding(0) var<storage, read_write> gi_query_arena: array<atomic<u32>>;
@group(1) @binding(1) var<storage, read_write> gi_next_wave_args: array<atomic<u32>>;
@group(1) @binding(2) var<uniform> gi_wave_cfg: vec4u;`
    : ""
}

${cachedTriangles ? `const GI_LEAF_CLEAR: u32 = 0u;
const GI_LEAF_HIT: u32 = 1u;
const GI_LEAF_UNKNOWN: u32 = 2u;` : ""}
const GI_QUERY_MISSING: u32 = 1u;
const GI_QUERY_BUDGET: u32 = 2u;
const GI_QUERY_UNSUPPORTED: u32 = 3u;
const GI_QUERY_INVALID: u32 = 4u;

// Transposed LDS BLAS short stack: 64 lanes x stackDepth entries x 4 B (0 bank conflicts).
var<workgroup> wg_blas_stack: array<u32, ${GI_CWBVH8_WORKGROUP * effectiveStackDepth}>;
// 2.00 KiB ultra-compact cold traversal context (8 u32/lane): total LDS = 4.00 + 2.00 = 6.00 KiB
// (<= 6,553 B -> 5 blocks / 10 warps per SM on Turing TU106 32 KiB shared memory!).
// Slots: 0=tlasNode, 1=tlasBitstack, 2=packedWork(topSteps:10 | workNodes:10 | workTris:12),
//        3=bestInst, 4=bestPrim, 5=unresDistBits, 6=instMeta(ord|det|anyOpaque), 7=unresReason.
var<workgroup> wg_tr_ctx: array<u32, ${GI_CWBVH8_WORKGROUP * 8}>;

fn gi_record_unres(lid: u32, distance: f32, reason: u32) {
  let prevReason = wg_tr_ctx[7u * ${GI_CWBVH8_WORKGROUP}u + lid];
  let prevDist = bitcast<f32>(wg_tr_ctx[5u * ${GI_CWBVH8_WORKGROUP}u + lid]);
  if (prevReason == 0u || distance < prevDist) {
    wg_tr_ctx[5u * ${GI_CWBVH8_WORKGROUP}u + lid] = bitcast<u32>(distance);
    wg_tr_ctx[7u * ${GI_CWBVH8_WORKGROUP}u + lid] = reason;
  }
}

fn gi_query_top_span(rayIdx: u32, index: u32, bestT: f32, hasHit: bool) -> vec2f {
  if (gi_top[index].occupied == 0u) {
    return vec2f(1.0, 0.0);
  }
  let rayOrigNear = gi_rays[rayIdx].originNear;
  let rayDirFar = gi_rays[rayIdx].directionFar;
  let distant = (gi_rays[rayIdx].rules.y & 2u) != 0u && !hasHit;
  return gi_cwbvh8_conservative_box(
    rayOrigNear.xyz,
    rayDirFar.xyz,
    gi_top[index].low,
    gi_top[index].high,
    vec2f(rayOrigNear.w, select(bestT, 3.0e30, distant))
  );
}

${screenCandidate?`
// A screen observation is only a search-order upper bound after the current
// query owner proves the exact resident source and intersects its real triangle.
// It can never substitute a screen result for the world traversal or its Unknowns.
fn gi_screen_seed_key_less(a:vec3u,b:vec3u)->bool{
  return a.x<b.x||(a.x==b.x&&(a.y<b.y||(a.y==b.y&&a.z<b.z)));
}
fn gi_try_screen_seed(rayIdx:u32,lid:u32,originalFar:f32)->f32{
  if rayIdx>=arrayLength(&gi_screen_candidates){return originalFar;}
  let c=gi_screen_candidates[rayIdx];
  let ord=c.x;let at=c.y;let row=c.z;
  if c.w==0u||c.w>128u||ord>=gi_query_limits.x||ord>=arrayLength(&gi_instances)||ord>=arrayLength(&gi_transforms)||ord>=arrayLength(&gi_instance_cwbvh){return originalFar;}
  let primitive=c.w-1u;let ray=gi_rays[rayIdx];
  // Same-source spawn exclusion/coplanar boundary remains exclusively the
  // full production path. Never seed an any-opaque or MASK-floor query.
  let spawn=(ray.rules.y&GI_RAY_SURFACE_SPAWN_BIT)!=0u;let prior=ray.rules.x>>4u;
  if (ray.rules.y&8u)==0u||(ray.rules.y&4u)!=0u||(!spawn&&prior!=0u)||(spawn&&(${solidSpawn?"false":"true"}||prior==ord+1u)){return originalFar;}
  let instance=gi_instances[ord];let flags=instance.flags;
  if (flags&${GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry}u)!=${GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry}u||
     (flags&${GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending}u)!=0u{return originalFar;}
  let transform=gi_transforms[ord];let root=gi_instance_cwbvh[ord];
  if transform.shardGenerationMaskFlags[2]==0u||(transform.shardGenerationMaskFlags[3]&0x80000000u)!=0u||
     root.x>=arrayLength(&gi_cwbvh8_nodes)||root.y<gi_query_limits.w||root.y>=gi_query_limits.w*2u||root.y>=arrayLength(&gi_top)||
     gi_top[root.y].instance!=ord||gi_top[root.y].occupied==0u{return originalFar;}
  // The SDF prefix is an independent exact domain route. Don't seed across it.
  ${withDistance?"if (ray.rules.x&7u)!=0u&&root.z!=0xffffffffu{return originalFar;}":""}
  if row>=0x02000000u||at>=gi_query_limits.z||28u>gi_query_limits.z-at{return originalFar;}
  let localAt=${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+row*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
  if at<localAt{return originalFar;}
  let dir=at-localAt;
  if dir+7u>=gi_query_limits.z||gi_leaf_directory[dir]!=0x31445147u||row>=gi_leaf_directory[dir+2u]||
     gi_leaf_directory[dir+4u]!=bitcast<u32>(instance.bounds_min.w)||gi_leaf_directory[at+3u]<=primitive||
     gi_leaf_directory[at+6u]!=5u{return originalFar;}
  let key=vec3u(instance.product_table_slot,bitcast<u32>(instance.bounds_min.w),gi_leaf_directory[at+15u]);
  var lo=0u;var hi=arrayLength(&gi_screen_source_rows)/2u;
  while lo<hi{let mid=lo+((hi-lo)>>1u);let k=gi_screen_source_rows[mid*2u];if gi_screen_seed_key_less(k.xyz,key){lo=mid+1u;}else{hi=mid;}}
  if lo>=arrayLength(&gi_screen_source_rows)/2u{return originalFar;}
  let k=gi_screen_source_rows[lo*2u];let record=gi_screen_source_rows[lo*2u+1u];
  if any(k.xyz!=key)||k.w!=instance.geometry_record_index||record.x!=at||record.y!=row||record.z!=gi_leaf_directory[at+3u]||record.w==0xffffffffu{return originalFar;}
  let cluster=record.w;
  if cluster>=arrayLength(&gi_cwbvh8_leaves)||gi_cwbvh8_leaves[cluster].directoryBase!=dir||gi_cwbvh8_leaves[cluster].row!=row{return originalFar;}
  let hdrAt=gi_query_limits.z+cluster*8u;
  if hdrAt>=arrayLength(&gi_leaf_directory)||8u>arrayLength(&gi_leaf_directory)-hdrAt{return originalFar;}
  let hw1=gi_leaf_directory[hdrAt+1u];let raw=gi_leaf_directory[hdrAt+7u];
  if (hw1&0x80000000u)==0u||select(raw,raw&0x00ffffffu,(hw1&0x20000000u)!=0u)!=at{return originalFar;}
  let tri=gi_tr_load_cluster_tri(0u,gi_query_limits.z,cluster,primitive);
  let sourcePrim=gi_tr_cluster_orig_tri(0u,gi_query_limits.z,cluster,primitive);
  if !tri.valid||sourcePrim==0xffffffffu{return originalFar;}
  let span=gi_cwbvh8_conservative_box(ray.originNear.xyz,ray.directionFar.xyz,gi_top[root.y].low,gi_top[root.y].high,vec2f(ray.originNear.w,originalFar));
  if span.x>span.y{return originalFar;}
  let m0=vec4f(transform.worldToObject[0],transform.worldToObject[1],transform.worldToObject[2],transform.worldToObject[3]);
  let m1=vec4f(transform.worldToObject[4],transform.worldToObject[5],transform.worldToObject[6],transform.worldToObject[7]);
  let m2=vec4f(transform.worldToObject[8],transform.worldToObject[9],transform.worldToObject[10],transform.worldToObject[11]);
  let localOrigin=vec3f(m0.x,m0.y,m0.z)*ray.originNear.x+vec3f(m1.x,m1.y,m1.z)*ray.originNear.y+vec3f(m2.x,m2.y,m2.z)*ray.originNear.z+vec3f(m0.w,m1.w,m2.w);
  let localDirection=vec3f(m0.x,m0.y,m0.z)*ray.directionFar.x+vec3f(m1.x,m1.y,m1.z)*ray.directionFar.y+vec3f(m2.x,m2.y,m2.z)*ray.directionFar.z;
  let det=dot(instance.current_affine_0.xyz,cross(instance.current_affine_1.xyz,instance.current_affine_2.xyz));
  if !gi_cwbvh8_finite(det)||det==0.0||!all(abs(localOrigin)<=vec3f(1.0e30))||!all(abs(localDirection)<=vec3f(1.0e30))||all(localDirection==vec3f(0.0)){return originalFar;}
  let setup=gi_watertight_setup(localOrigin,localDirection);
  if !gi_cwbvh8_finite(setup.shearZ.x)||!gi_cwbvh8_finite(setup.shearZ.y)||!gi_cwbvh8_finite(setup.shearZ.z){return originalFar;}
  let h=gi_watertight_intersect(tri.v0,tri.v1,tri.v2,setup,span.x,span.y);
  ${accountWork?`wg_tr_ctx[2u*${GI_CWBVH8_WORKGROUP}u+lid]=1u<<20u;`:""}
  if h.unknown||!h.accepted||!(h.t<originalFar){return originalFar;}
  // EXACT seed state identical to a real encountered closest triangle. The
  // normal root traversal still runs with inclusive t bounds and complete tie,
  // missing, coverage and domain logic; no ray endpoint is ever rewritten.
  wg_tr_ctx[3u*${GI_CWBVH8_WORKGROUP}u+lid]=ord;
  wg_tr_ctx[4u*${GI_CWBVH8_WORKGROUP}u+lid]=sourcePrim;
  gi_hits[rayIdx].surface=vec4f(h.t,h.barycentrics,f32(h.front!=(det<0.0)));
  gi_hits[rayIdx].uvUnknown.w=bitcast<f32>(row*128u+primitive);
  gi_hits[rayIdx].work.z=dir;
  ${compactFacts&&!accountWork?"gi_hits[rayIdx].work.y=0x80000000u|cluster;":""}
  return h.t;
}`:""}
${prefilledFacts?`
// Only the current canonical GI producer may set this transient marker after
// comparing original ray and lease. Recheck every present physical identity;
// marker clear/invalid/Unknown means the ordinary complete query runs instead.
fn gi_try_prefilled_fact(rayIdx:u32)->bool{
  let ray=gi_rays[rayIdx];
  // Padded lanes may retain old arena words but never carry a live ray.
  if (ray.rules.y&15u)!=11u||(ray.rules.y&GI_RAY_SURFACE_SPAWN_BIT)!=0u||ray.rules.x>>4u!=0u||
    !(ray.originNear.w>=0.0&&ray.directionFar.w>=ray.originNear.w&&gi_cwbvh8_finite(ray.directionFar.w))||
    !all(abs(ray.originNear.xyz)<=vec3f(1.0e30))||!all(abs(ray.directionFar.xyz)<=vec3f(1.0e30))||all(ray.directionFar.xyz==vec3f(0.0)){return false;}
  let f=gi_hits[rayIdx];
  if (f.work.w&0x40000000u)==0u||f.identity.x!=1u||(f.work.y&0x80000000u)==0u||!(f.surface.x>=ray.originNear.w&&f.surface.x<=ray.directionFar.w){return false;}
  let ord=f.identity.y;let cluster=f.work.y&0x7fffffffu;let packed=bitcast<u32>(f.uvUnknown.w);let row=packed>>7u;let local=packed&127u;
  if ord>=gi_query_limits.x||ord>=arrayLength(&gi_instances)||ord>=arrayLength(&gi_transforms)||ord>=arrayLength(&gi_instance_cwbvh)||cluster>=arrayLength(&gi_cwbvh8_leaves){return false;}
  let inst=gi_instances[ord];let tr=gi_transforms[ord];let root=gi_instance_cwbvh[ord];
  if inst.flags!=f.identity.w||inst.material_handle!=f.identity.z||inst.geometry_record_index!=f.work.x||inst.product_table_slot!=f.geometry.x||bitcast<u32>(inst.bounds_min.w)!=f.geometry.y||
    (inst.flags&${GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry}u)!=${GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry}u||(inst.flags&${GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.GeometryPending}u)!=0u||tr.shardGenerationMaskFlags[2]==0u||(tr.shardGenerationMaskFlags[3]&0x80000000u)!=0u||root.x>=arrayLength(&gi_cwbvh8_nodes){return false;}
  let leaf=gi_cwbvh8_leaves[cluster];let dir=f.work.z;
  if leaf.directoryBase!=dir||leaf.row!=row||row>=0x02000000u||dir>=gi_query_limits.z{return false;}
  let at=dir+${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+row*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
  if at>=gi_query_limits.z||28u>gi_query_limits.z-at||gi_leaf_directory[at+15u]!=f.geometry.w||gi_tr_cluster_orig_tri(0u,gi_query_limits.z,cluster,local)!=f.geometry.z{return false;}
  // Consume the private handoff token. Ordinary fact readers never see a
  // persistent marker and know exactly the original physical query status.
  gi_hits[rayIdx].work.w=f.work.w&~0x40000000u;
  return true;
}`:""}
// The selected current geometry producer publishes an address only after
// proving the complete finite competition. Revalidate original ray bits,
// current retained source and exact V5 triangle. This is the same native
// fact owner, not a second traversal or representative-plane intersection.
${(selectedOrder||currentAddressHints)&&compactFacts&&cachedTriangles&&!accountWork?`
fn gi_try_current_address(rayIdx:u32)->bool{
  ${selectedOrder?`if gi_sorted_ray_ids[15u]!=${GI_CURRENT_ADDRESS_HINT_MAGIC}u{return false;}`:""}
  let hint=gi_hits[rayIdx];
  if hint.work.w!=${GI_CURRENT_ADDRESS_HINT_MAGIC}u{return false;}
  // A failed or stale hint cannot survive in the raw fact arena.
  gi_hits[rayIdx].work.w=0u;
  let ray=gi_rays[rayIdx];
  if hint.identity.x!=0u||hint.work.z!=0u||
     any(hint.geometry!=bitcast<vec4u>(ray.originNear))||
     any(bitcast<vec4u>(hint.surface)!=bitcast<vec4u>(ray.directionFar))||
     any(bitcast<vec4u>(hint.uvUnknown)!=ray.rules){return false;}
  let hintedNear=bitcast<f32>(hint.work.x);let hintedFar=bitcast<f32>(hint.work.y);
  if !(hintedNear>=ray.originNear.w&&hintedFar>=hintedNear&&hintedFar<=ray.directionFar.w)||
     !gi_cwbvh8_finite(hintedNear)||!gi_cwbvh8_finite(hintedFar)||
     !(ray.originNear.w>=0.0&&ray.directionFar.w>=ray.originNear.w&&gi_cwbvh8_finite(ray.directionFar.w))||
     !all(abs(ray.originNear.xyz)<=vec3f(1.0e30))||!all(abs(ray.directionFar.xyz)<=vec3f(1.0e30))||
     all(ray.directionFar.xyz==vec3f(0.0))||(ray.rules.y&15u)!=11u{return false;}
  let spawn=(ray.rules.y&GI_RAY_SURFACE_SPAWN_BIT)!=0u;
  let prior=ray.rules.x>>4u;
  let ordinal=hint.identity.y;let cluster=hint.identity.z>>7u;let local=hint.identity.z&127u;
  // Only the original optical domain. A same-owner spawn still needs the
  // actual Core8 adjacency/parity/previous-triangle exclusion, never a
  // source-wide skip. The selected producer can still use other sources.
  if (!spawn&&prior!=0u)||(spawn&&(${solidSpawn?"false":"true"}||prior==0u||prior==ordinal+1u)){return false;}
  if gi_query_limits.w==0u||(gi_query_limits.w&(gi_query_limits.w-1u))!=0u||
     gi_query_limits.w>arrayLength(&gi_top)/2u||gi_query_limits.x>gi_query_limits.w||
     ordinal>=gi_query_limits.x||ordinal>=arrayLength(&gi_instances)||ordinal>=arrayLength(&gi_transforms)||
     ordinal>=arrayLength(&gi_instance_cwbvh)||cluster>=arrayLength(&gi_cwbvh8_leaves){return false;}
  let inst=gi_instances[ordinal];let flags=inst.flags;let transform=gi_transforms[ordinal];let root=gi_instance_cwbvh[ordinal];
  if (flags&${GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry}u)!=${GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry}u||
     (flags&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.MotionInvalid|GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.HasImpostor|GPU_INSTANCE_FLAGS.ImpostorProxyFollower|GPU_INSTANCE_FLAGS.ForceImpostor|GPU_INSTANCE_FLAGS.AuthoredSourceHeight}u)!=0u||
     inst.dynamic_revision!=0u||transform.shardGenerationMaskFlags[2]==0u||
     (transform.shardGenerationMaskFlags[3]&0x80000000u)!=0u||root.x>=arrayLength(&gi_cwbvh8_nodes)||root.x>=0x01000000u||
     root.y<gi_query_limits.w||root.y>=gi_query_limits.w*2u||root.y>=arrayLength(&gi_top)||
     gi_top[root.y].instance!=ordinal||gi_top[root.y].occupied==0u{return false;}
  ${withDistance?"if (ray.rules.x&7u)!=0u&&root.z!=0xffffffffu{return false;}":""}
  let leaf=gi_cwbvh8_leaves[cluster];let dir=leaf.directoryBase;let row=leaf.row;
  if row>=0x02000000u||dir>=gi_query_limits.z||8u>gi_query_limits.z-dir{return false;}
  let localAt=${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+row*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
  let at=dir+localAt;
  if at<dir||at>=gi_query_limits.z||28u>gi_query_limits.z-at||at>=0x07ffffffu||(at&3u)!=0u||
     ((at<<5u)|local)!=hint.identity.w||gi_leaf_directory[dir]!=0x31445147u||
     row>=gi_leaf_directory[dir+2u]||gi_leaf_directory[dir+4u]!=bitcast<u32>(inst.bounds_min.w)||
     gi_leaf_directory[at+6u]!=5u||local>=gi_leaf_directory[at+3u]{return false;}
  let hdrAt=gi_query_limits.z+cluster*8u;
  if hdrAt<gi_query_limits.z||hdrAt>=arrayLength(&gi_leaf_directory)||8u>arrayLength(&gi_leaf_directory)-hdrAt{return false;}
  let hw1=gi_leaf_directory[hdrAt+1u];let raw=gi_leaf_directory[hdrAt+7u];
  if (hw1&0x80000000u)==0u||select(raw,raw&0x00ffffffu,(hw1&0x20000000u)!=0u)!=at{return false;}
  // Re-decode original lane, not hot sorted index. Both the hot cache builder
  // and this canonical helper use the identical V5 integer origin+offset and
  // exact integer exponent scale, including original winding permutation.
  let tri=gi_tr_load_cluster_tri(0u,gi_query_limits.z,cluster,local);
  let original=gi_tr_cluster_orig_tri(0u,gi_query_limits.z,cluster,local);
  if !tri.valid||original==0xffffffffu{return false;}
  let span=gi_cwbvh8_conservative_box(ray.originNear.xyz,ray.directionFar.xyz,gi_top[root.y].low,gi_top[root.y].high,vec2f(ray.originNear.w,ray.directionFar.w));
  if span.x>span.y{return false;}
  let m0=vec4f(transform.worldToObject[0],transform.worldToObject[1],transform.worldToObject[2],transform.worldToObject[3]);
  let m1=vec4f(transform.worldToObject[4],transform.worldToObject[5],transform.worldToObject[6],transform.worldToObject[7]);
  let m2=vec4f(transform.worldToObject[8],transform.worldToObject[9],transform.worldToObject[10],transform.worldToObject[11]);
  let localOrigin=vec3f(m0.x,m0.y,m0.z)*ray.originNear.x+vec3f(m1.x,m1.y,m1.z)*ray.originNear.y+vec3f(m2.x,m2.y,m2.z)*ray.originNear.z+vec3f(m0.w,m1.w,m2.w);
  let localDirection=vec3f(m0.x,m0.y,m0.z)*ray.directionFar.x+vec3f(m1.x,m1.y,m1.z)*ray.directionFar.y+vec3f(m2.x,m2.y,m2.z)*ray.directionFar.z;
  let determinant=dot(inst.current_affine_0.xyz,cross(inst.current_affine_1.xyz,inst.current_affine_2.xyz));
  if !gi_cwbvh8_finite(determinant)||determinant==0.0||!all(abs(localOrigin)<=vec3f(1.0e30))||
     !all(abs(localDirection)<=vec3f(1.0e30))||all(localDirection==vec3f(0.0)){return false;}
  let setup=gi_watertight_setup(localOrigin,localDirection);
  if !gi_cwbvh8_finite(setup.shearZ.x)||!gi_cwbvh8_finite(setup.shearZ.y)||!gi_cwbvh8_finite(setup.shearZ.z){return false;}
  let h=gi_watertight_intersect(tri.v0,tri.v1,tri.v2,setup,span.x,span.y);
  if h.unknown||!h.accepted||!(h.t>=hintedNear&&h.t<=hintedFar){return false;}
  ${withDomain?`if gi_query_domain[0].w!=0.0{
    let domainSpan=gi_cwbvh8_slab(ray.originNear.xyz,ray.directionFar.xyz,gi_query_domain[0].xyz,gi_query_domain[1].xyz,vec2f(-3.0e38,3.0e38));
    let exit=select(0.0,max(domainSpan.y,0.0),domainSpan.x<=0.0&&domainSpan.y>=0.0);
    if exit<ray.directionFar.w&&exit<h.t{return false;}
  }`:""}
  // Same 20-word compact physical hit as native closest query with no
  // unresolved predecessor. Keep the native no-unresolved bit sentinel.
  gi_hits[rayIdx].identity=vec4u(GI_LEAF_HIT,ordinal,inst.material_handle,flags);
  gi_hits[rayIdx].geometry=vec4u(inst.product_table_slot,bitcast<u32>(inst.bounds_min.w),original,gi_leaf_directory[at+15u]);
  gi_hits[rayIdx].surface=vec4f(h.t,h.barycentrics,f32(h.front!=(determinant<0.0)));
  // The native trace's initial unresolved distance and reason are zero
  // (core context words 5 and 7). A certified first hit with no unresolved
  // predecessor publishes that same original compact raw contract.
  gi_hits[rayIdx].uvUnknown=vec4f(0.0,0.0,0.0,bitcast<f32>((row<<7u)|local));
  gi_hits[rayIdx].work=vec4u(inst.geometry_record_index,0x80000000u|cluster,dir,0u);
  return true;
}
`:""}
fn gi_tlas_ascend(lid: u32,rayIdx:u32,bestT:f32) -> bool {
  var tlasNode = wg_tr_ctx[lid];
  var tlasBitstack = wg_tr_ctx[${GI_CWBVH8_WORKGROUP}u + lid];
  loop{
    if (tlasBitstack == 0u) {break;}
    let tz = countTrailingZeros(tlasBitstack);
    tlasNode = (tlasNode >> tz) ^ 1u;
    tlasBitstack = (tlasBitstack >> tz) ^ 1u;
    wg_tr_ctx[lid] = tlasNode;
    wg_tr_ctx[${GI_CWBVH8_WORKGROUP}u + lid] = tlasBitstack;
    ${solidSpawn?`// Every sibling on the seeded root-to-owner path remains pending.
    // Re-test it against the latest real closest hit before visiting it.
    // Missing/unsupported sources keep their original conservative spans.
    if (wg_tr_ctx[6u*${GI_CWBVH8_WORKGROUP}u+lid]&0x40000000u)!=0u{
      let hasHit=wg_tr_ctx[3u*${GI_CWBVH8_WORKGROUP}u+lid]!=0xffffffffu;
      let span=gi_query_top_span(rayIdx,tlasNode,bestT,hasHit);
      if span.x>span.y{continue;}
    }`:""}
    return true;
  }
  // The finite bitstack loop only returns or consumes a sibling. Explicit
  // unreachable return keeps validators which do not infer loop exhaustion
  // from treating this exact bool function as void.
  return false;
}
${
  multiWave
    ? `
fn gi_try_spill_and_yield(
  lid: u32,
  rayIdx: u32,
  giBestT: f32,
  near: f32,
  worldBoxY: f32,
  inBlas: bool,
  nextNodeGroup: u32,
  nextTriGroup: u32,
  sp: u32,
  overflowEntry: u32,
  spillHead: u32,
  remainingBlas: u32
) -> bool {
  let waveIdx = gi_wave_cfg.x;
  let maxWaves = gi_wave_cfg.y;
  let hdrOff = waveIdx * QUERY_HEADER_WORDS;
  if (waveIdx + 1u >= maxWaves) {
    return false;
  }
  let contCapacity = atomicLoad(&gi_query_arena[hdrOff + QUERY_HDR_CAPACITY]);
  let spillCapacity = atomicLoad(&gi_query_arena[hdrOff + QUERY_HDR_SPILL_CAPACITY]);
  let spillNeeded = sp + 1u;
  if (contCapacity == 0u || spillCapacity < spillNeeded) {
    atomicAdd(&gi_query_arena[hdrOff + QUERY_HDR_OVERFLOW], 1u);
    return false;
  }
  let spillBase = atomicAdd(&gi_query_arena[QUERY_HDR_SPILL_USED], spillNeeded);
  if (spillBase + spillNeeded > spillCapacity) {
    atomicAdd(&gi_query_arena[hdrOff + QUERY_HDR_OVERFLOW], 1u);
    return false;
  }
  let nextArgsBase = gi_wave_cfg.w;
  let contSlot = atomicAdd(&gi_next_wave_args[nextArgsBase + 3u], 1u);
  if (contSlot >= contCapacity) {
    atomicAdd(&gi_query_arena[hdrOff + QUERY_HDR_OVERFLOW], 1u);
    return false;
  }
  let spillWordBase = gi_wave_cfg.z;
  var curPrev = spillHead;
  for (var k = 0u; k < sp; k++) {
    let addr = spillWordBase + (spillBase + k) * QUERY_SPILL_WORDS;
    atomicStore(&gi_query_arena[addr], wg_blas_stack[k * ${GI_CWBVH8_WORKGROUP}u + lid]);
    atomicStore(&gi_query_arena[addr + 1u], curPrev);
    curPrev = spillBase + k;
  }
  let topAddr = spillWordBase + (spillBase + sp) * QUERY_SPILL_WORDS;
  atomicStore(&gi_query_arena[topAddr], overflowEntry);
  atomicStore(&gi_query_arena[topAddr + 1u], curPrev);
  let newSpillHead = spillBase + sp;

  let contOutBase = atomicLoad(&gi_query_arena[hdrOff + QUERY_HDR_CONT_BASE]);
  let dst = contOutBase + contSlot * QUERY_CONT_WORDS;
  atomicStore(&gi_query_arena[dst + 0u], rayIdx);
  atomicStore(&gi_query_arena[dst + 1u], wg_tr_ctx[lid]);
  atomicStore(&gi_query_arena[dst + 2u], wg_tr_ctx[${GI_CWBVH8_WORKGROUP}u + lid]);
  atomicStore(&gi_query_arena[dst + 3u], wg_tr_ctx[2u * ${GI_CWBVH8_WORKGROUP}u + lid]);
  atomicStore(&gi_query_arena[dst + 4u], wg_tr_ctx[3u * ${GI_CWBVH8_WORKGROUP}u + lid]);
  atomicStore(&gi_query_arena[dst + 5u], wg_tr_ctx[4u * ${GI_CWBVH8_WORKGROUP}u + lid]);
  atomicStore(&gi_query_arena[dst + 6u], bitcast<u32>(giBestT));
  atomicStore(&gi_query_arena[dst + 7u], wg_tr_ctx[5u * ${GI_CWBVH8_WORKGROUP}u + lid]);
  atomicStore(&gi_query_arena[dst + 8u], wg_tr_ctx[6u * ${GI_CWBVH8_WORKGROUP}u + lid]);
  atomicStore(&gi_query_arena[dst + 9u], nextNodeGroup);
  atomicStore(&gi_query_arena[dst + 10u], nextTriGroup);
  atomicStore(&gi_query_arena[dst + 11u], newSpillHead);
  atomicStore(&gi_query_arena[dst + 12u], bitcast<u32>(near));
  atomicStore(&gi_query_arena[dst + 13u], bitcast<u32>(min(worldBoxY, giBestT)));
  atomicStore(&gi_query_arena[dst + 14u], wg_tr_ctx[7u * ${GI_CWBVH8_WORKGROUP}u + lid]);
  // Actual structural BLAS progress survives rare stack spilling. High31 are
  // bounded by current packed node/leaf storage; low1 remains inBlas.
  atomicStore(&gi_query_arena[dst + 15u], (remainingBlas << 1u) | select(0u, 1u, inBlas));

  let nextGroups = (contSlot + ${GI_CWBVH8_WORKGROUP}u) / ${GI_CWBVH8_WORKGROUP}u;
  atomicMax(&gi_next_wave_args[nextArgsBase], nextGroups);
  let nextHdrOff = (waveIdx + 1u) * QUERY_HEADER_WORDS;
  atomicMax(&gi_query_arena[nextHdrOff + QUERY_HDR_COUNT], contSlot + 1u);
  atomicAdd(&gi_query_arena[hdrOff + QUERY_HDR_CONTINUED], 1u);
  return true;
}
`
    : ""
}

fn gi_cwbvh8_trace_run(
  rayIdx: u32,
  lid: u32,
  initBestT: f32,
  initInBlas: bool,
  initNear: f32,
  initWorldBoxY: f32,
  initNodeGroup: u32,
  initTriGroup: u32,
  initSpillHead: u32,
  initRunLoop: bool,
  initRemainingBlas: u32
) {
  var gi_best_t = initBestT;
  var inBlas = initInBlas;
  var localOrigin = vec3f(0.0);
  var localDirection = vec3f(0.0);
  var localInvDir = vec3f(0.0);
  var near = initNear;
  var worldBoxY = initWorldBoxY;
  var nodeGroup = initNodeGroup;
  var triGroup = initTriGroup;
  var sp = 0u;
  var spillHead = initSpillHead;
  var runLoop = initRunLoop;
  // A complete heap has exactly 2*leafCount-1 visitable nodes. The retained
  // bitstack cursor only moves to a not-yet-visited child/sibling. A stack
  // spill resumes that same cursor, so restarting this structural guard
  // on a rare continuation cannot truncate any valid remaining subtree.
  var remainingTop = gi_query_limits.w * 2u - 1u;
  var remainingBlas = initRemainingBlas;
  let nodeCapacity = arrayLength(&gi_cwbvh8_nodes);
  let leafCapacity = arrayLength(&gi_cwbvh8_leaves);

  if (inBlas && runLoop) {
    let ordinal = wg_tr_ctx[6u * ${GI_CWBVH8_WORKGROUP}u + lid] & 0x0fffffffu;
    let rayOrigNear = gi_rays[rayIdx].originNear;
    let rayDirFar = gi_rays[rayIdx].directionFar;
    let m0 = vec4f(gi_transforms[ordinal].worldToObject[0], gi_transforms[ordinal].worldToObject[1], gi_transforms[ordinal].worldToObject[2], gi_transforms[ordinal].worldToObject[3]);
    let m1 = vec4f(gi_transforms[ordinal].worldToObject[4], gi_transforms[ordinal].worldToObject[5], gi_transforms[ordinal].worldToObject[6], gi_transforms[ordinal].worldToObject[7]);
    let m2 = vec4f(gi_transforms[ordinal].worldToObject[8], gi_transforms[ordinal].worldToObject[9], gi_transforms[ordinal].worldToObject[10], gi_transforms[ordinal].worldToObject[11]);
    localOrigin = vec3f(m0.x, m0.y, m0.z) * rayOrigNear.x + vec3f(m1.x, m1.y, m1.z) * rayOrigNear.y + vec3f(m2.x, m2.y, m2.z) * rayOrigNear.z + vec3f(m0.w, m1.w, m2.w);
    localDirection = vec3f(m0.x, m0.y, m0.z) * rayDirFar.x + vec3f(m1.x, m1.y, m1.z) * rayDirFar.y + vec3f(m2.x, m2.y, m2.z) * rayDirFar.z;
    let safeDir = select(
      localDirection,
      select(vec3f(1.0e-18), vec3f(-1.0e-18), localDirection < vec3f(0.0)),
      abs(localDirection) < vec3f(1.0e-18)
    );
    localInvDir = vec3f(1.0) / safeDir;
  }

  while (runLoop) {
    if (!inBlas) {
      let tlasNode = wg_tr_ctx[lid];
      if (remainingTop == 0u || tlasNode == 0u || tlasNode >= gi_query_limits.w * 2u || tlasNode >= arrayLength(&gi_top)) {
        gi_record_unres(lid, gi_rays[rayIdx].originNear.w, (GI_QUERY_BUDGET | (5u << 8u)));
        break;
      }
      remainingTop -= 1u;
${accountWork?`      let workPack = wg_tr_ctx[2u * ${GI_CWBVH8_WORKGROUP}u + lid];
      let topSteps = workPack & 0x3ffu;
      // Work words are saturating telemetry ONLY, no artificial ray cutoff.
      wg_tr_ctx[2u * ${GI_CWBVH8_WORKGROUP}u + lid] = (workPack & ~0x3ffu) | min(topSteps + 1u,1023u);
`:""}
      var descend = false;
      if (gi_top[tlasNode].occupied != 0u) {
        if (tlasNode >= gi_query_limits.w) {
          let ordinal = gi_top[tlasNode].instance;
          if ordinal>=gi_query_limits.x||ordinal>=arrayLength(&gi_instances)||ordinal>=arrayLength(&gi_transforms)||ordinal>=arrayLength(&gi_instance_cwbvh){
            gi_record_unres(lid,gi_rays[rayIdx].originNear.w,GI_QUERY_INVALID);break;
          }
          let srcFlags = gi_instances[ordinal].flags;
          if ((srcFlags & ${GPU_INSTANCE_FLAGS.Active}u) != 0u) {
            let rayOrigNear = gi_rays[rayIdx].originNear;
            let rayDirFar = gi_rays[rayIdx].directionFar;
            let rayRulesXY = gi_rays[rayIdx].rules.xy;
            let trMaskFlags = gi_transforms[ordinal].shardGenerationMaskFlags;
            if ((srcFlags & ${GPU_INSTANCE_FLAGS.VirtualGeometry}u) == 0u ||
              (trMaskFlags[3] & 0x80000000u) != 0u || trMaskFlags[2] == 0u) {
              gi_record_unres(lid, rayOrigNear.w, GI_QUERY_UNSUPPORTED);
            } else {
              let topLow = gi_top[tlasNode].low;
              let topHigh = gi_top[tlasNode].high;
              let worldBox = gi_cwbvh8_conservative_box(
                rayOrigNear.xyz, rayDirFar.xyz, topLow, topHigh, vec2f(rayOrigNear.w, gi_best_t)
              );
              let hasHit = wg_tr_ctx[3u * ${GI_CWBVH8_WORKGROUP}u + lid] != 0xffffffffu;
              if ((rayRulesXY.y & 2u) != 0u && !hasHit) {
                let beyond = gi_cwbvh8_conservative_box(
                  rayOrigNear.xyz, rayDirFar.xyz, topLow, topHigh, vec2f(rayDirFar.w, 3.0e30)
                );
                if (beyond.x <= beyond.y && beyond.y > rayDirFar.w) {
                  gi_record_unres(lid, rayDirFar.w, GI_QUERY_MISSING);
                }
              }
              if (worldBox.x <= worldBox.y) {
                // Static GI cache gather retains its original exclusion. An actual
                // current optical ray uses the same exact current transform/leaf
                // traversal; transparent material hits remain for the transport
                // consumer to qualify, rather than poisoning clear AABB crossings.
                let currentOptical=${opticalClosest?"true":"(rayRulesXY.y&8u)!=0u"};
                let dynamicOrTransparent=gi_instances[ordinal].dynamic_revision!=0u||(srcFlags&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u;
                let unsupportedWind=currentOptical&&(srcFlags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&${withWpo ? "false" : "true"};
                if ((!currentOptical&&dynamicOrTransparent)||unsupportedWind) {
                  gi_record_unres(lid, worldBox.x, GI_QUERY_UNSUPPORTED);
                } else {
                  let instCwbvh = gi_instance_cwbvh[ordinal];
                  if (instCwbvh.x == 0xffffffffu) {
                    gi_record_unres(lid, worldBox.x, GI_QUERY_MISSING);
                  } else if (instCwbvh.x != 0xfffffffeu) {
                    let m0 = vec4f(gi_transforms[ordinal].worldToObject[0], gi_transforms[ordinal].worldToObject[1], gi_transforms[ordinal].worldToObject[2], gi_transforms[ordinal].worldToObject[3]);
                    let m1 = vec4f(gi_transforms[ordinal].worldToObject[4], gi_transforms[ordinal].worldToObject[5], gi_transforms[ordinal].worldToObject[6], gi_transforms[ordinal].worldToObject[7]);
                    let m2 = vec4f(gi_transforms[ordinal].worldToObject[8], gi_transforms[ordinal].worldToObject[9], gi_transforms[ordinal].worldToObject[10], gi_transforms[ordinal].worldToObject[11]);
                    localOrigin = vec3f(m0.x, m0.y, m0.z) * rayOrigNear.x + vec3f(m1.x, m1.y, m1.z) * rayOrigNear.y + vec3f(m2.x, m2.y, m2.z) * rayOrigNear.z + vec3f(m0.w, m1.w, m2.w);
                    localDirection = vec3f(m0.x, m0.y, m0.z) * rayDirFar.x + vec3f(m1.x, m1.y, m1.z) * rayDirFar.y + vec3f(m2.x, m2.y, m2.z) * rayDirFar.z;
                    let determinant = dot(
                      gi_instances[ordinal].current_affine_0.xyz,
                      cross(gi_instances[ordinal].current_affine_1.xyz, gi_instances[ordinal].current_affine_2.xyz)
                    );
                    if (!gi_cwbvh8_finite(determinant) || determinant == 0.0 ||
                      !all(abs(localOrigin) <= vec3f(1.0e30)) || !all(abs(localDirection) <= vec3f(1.0e30)) ||
                      all(localDirection == vec3f(0.0))) {
                      gi_record_unres(lid, worldBox.x, GI_QUERY_INVALID);
                    } else {
                      near = worldBox.x;
                      worldBoxY = worldBox.y;
${withDistance?`                      let distanceSteps = ${solidSpawn?"select(rayRulesXY.x&15u,rayRulesXY.x&7u,(rayRulesXY.y&GI_RAY_SURFACE_SPAWN_BIT)!=0u)":"rayRulesXY.x&15u"};
                      if (distanceSteps > 0u && instCwbvh.z != 0xffffffffu
                        ${withWpo ? "&& !((srcFlags & " + GPU_INSTANCE_FLAGS.WindAnimated + "u) != 0u && foliage_wind_is_active())" : ""}) {
                        gi_distance_index_base = instCwbvh.z;
                        gi_distance_page_base = instCwbvh.w;
                        near = gi_distance_empty_prefix(localOrigin, localDirection, worldBox, min(distanceSteps, 8u));
                      }
`:""}
                      if (near <= worldBoxY) {
                        // The immutable packed builder owns unique per-asset
                        // outer nodes/leaves; GPU micro trees allocate distinct
                        // node/leaf records. Each popped record is visited at
                        // most once per instance. Actual storage lengths are a
                        // finite conservative structural envelope, not an
                        // arbitrary scene-dependent triangles/nodes cap.
                        if instCwbvh.x>=nodeCapacity||instCwbvh.x>=0x01000000u||nodeCapacity>0x3fffffffu||leafCapacity>0x3fffffffu{
                          gi_record_unres(lid,near,GI_QUERY_INVALID);break;
                        }
                        remainingBlas=nodeCapacity+leafCapacity;
                        let detNegBit = select(0u, 0x10000000u, determinant < 0.0);
                        let anyOpaqueBit = ${opticalClosest?"0u":`select(0u, 0x20000000u, (rayRulesXY.y & 4u) != 0u && (srcFlags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) == 0u)`};
                        let ownerOrder=wg_tr_ctx[6u*${GI_CWBVH8_WORKGROUP}u+lid]&0x40000000u;
                        wg_tr_ctx[6u * ${GI_CWBVH8_WORKGROUP}u + lid] = (ordinal & 0x0fffffffu) | detNegBit | anyOpaqueBit | ownerOrder;
                        let safeDir = select(
                          localDirection,
                          select(vec3f(1.0e-18), vec3f(-1.0e-18), localDirection < vec3f(0.0)),
                          abs(localDirection) < vec3f(1.0e-18)
                        );
                        localInvDir = vec3f(1.0) / safeDir;
                        nodeGroup = (instCwbvh.x & 0x00ffffffu) | (1u << 24u);
                        triGroup = 0u;
                        sp = 0u;
                        spillHead = 0xffffffffu;
                        inBlas = true;
                        descend = true;
                      }
                    }
                  }
                }
              }
            }
          }
        } else {
          let leftIdx = tlasNode * 2u;
          let rightIdx = leftIdx + 1u;
          let hasHit = wg_tr_ctx[3u * ${GI_CWBVH8_WORKGROUP}u + lid] != 0xffffffffu;
          let leftSpan = gi_query_top_span(rayIdx, leftIdx, gi_best_t, hasHit);
          let rightSpan = gi_query_top_span(rayIdx, rightIdx, gi_best_t, hasHit);
          let hitL = leftSpan.x <= leftSpan.y;
          let hitR = rightSpan.x <= rightSpan.y;
          if (hitL && hitR) {
            wg_tr_ctx[${GI_CWBVH8_WORKGROUP}u + lid] = (wg_tr_ctx[${GI_CWBVH8_WORKGROUP}u + lid] << 1u) | 1u;
            wg_tr_ctx[lid] = select(rightIdx, leftIdx, leftSpan.x <= rightSpan.x);
            descend = true;
          } else if (hitL || hitR) {
            wg_tr_ctx[${GI_CWBVH8_WORKGROUP}u + lid] = wg_tr_ctx[${GI_CWBVH8_WORKGROUP}u + lid] << 1u;
            wg_tr_ctx[lid] = select(rightIdx, leftIdx, hitL);
            descend = true;
          }
        }
      }
      if (!descend) {
        runLoop = gi_tlas_ascend(lid,rayIdx,gi_best_t);
      }
    } else if (triGroup >= 0x01000000u) {
      // Branch 1: pop one hit leaf from triGroup and intersect its triangles.
      let leafBase = triGroup & 0x00ffffffu;
      let lMask = triGroup >> 24u;
      let leafBit = countTrailingZeros(lMask);
      triGroup = leafBase | ((lMask & ~(1u << leafBit)) << 24u);

      if remainingBlas==0u||leafBase+leafBit>=leafCapacity{
        gi_record_unres(lid,near,(GI_QUERY_BUDGET | (9u << 8u)));
        inBlas=false;spillHead=0xffffffffu;runLoop=gi_tlas_ascend(lid,rayIdx,gi_best_t);continue;
      }
      remainingBlas-=1u;
      let leaf = gi_cwbvh8_leaves[leafBase + leafBit];
      if(leaf.directoryBase==0x7ffffffdu){
        ${missingSubtreeSpanWgsl("gi_cwbvh8_leaves","vec2f(near,min(worldBoxY,gi_best_t))",
          "gi_cwbvh8_conservative_box(localOrigin,localDirection,missingLo,missingHi,missingSpan)",
          withWpo?`let missingOrdinal=wg_tr_ctx[6u*${GI_CWBVH8_WORKGROUP}u+lid]&0x0fffffffu;
          if((gi_instances[missingOrdinal].flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active()){
            missingSpan=world_wpo_box_span(missingLo,missingHi,gi_wpo_instance(missingOrdinal),
              gi_rays[rayIdx].originNear.xyz,gi_rays[rayIdx].directionFar.xyz,vec2f(near,min(worldBoxY,gi_best_t)));
          }`:"")}
        if(missingSpan.x<=missingSpan.y){gi_note_missing_leaf(leafBase+leafBit);gi_record_unres(lid,missingSpan.x,GI_QUERY_MISSING);}
        continue;
      }
      if ((leaf.triCount & 0x80000000u) != 0u) {
        let subRoot = leaf.triCount & 0x00ffffffu;
        if (nodeGroup >= 0x01000000u) {
          if (sp < ${effectiveStackDepth}u) {
            wg_blas_stack[sp * ${GI_CWBVH8_WORKGROUP}u + lid] = nodeGroup;
            sp++;
          } else {
            ${
              multiWave
                ? `if (gi_try_spill_and_yield(lid, rayIdx, gi_best_t, near, worldBoxY, true, subRoot | (1u << 24u), triGroup, sp, nodeGroup, spillHead, remainingBlas)) {
              return;
            }`
                : ""
            }
            gi_record_unres(lid, near, (GI_QUERY_BUDGET | (6u << 8u)));
          }
        }
        nodeGroup = subRoot | (1u << 24u);
        continue;
      }
      let dirBase = leaf.directoryBase;
      let farLim = min(worldBoxY, gi_best_t);
      if (near > farLim) {
        continue;
      }
      ${cachedTriangles
        ? `let isFullCluster = (leaf.triCount & 0x40000000u) != 0u;
      let clusterIdx = select((leaf.triCount >> 3u) & 0x03ffffffu, leaf.triCount & 0x3fffffffu, isFullCluster);
      let triangles = select(leaf.triCount & 7u, leaf.firstTri & 0xffu, isFullCluster);`
        : "let triangles = leaf.triCount;"}
${accountWork?`      let workPackT = wg_tr_ctx[2u * ${GI_CWBVH8_WORKGROUP}u + lid];
      let workTris = workPackT >> 20u;
`:""}
      // A real leaf contains at most 128 validated source triangles. Test
      // every one; the old 768-total service counter was not geometry truth.
      if (triangles == 0u || triangles > 128u) {
        gi_record_unres(lid, near, (GI_QUERY_BUDGET | (13u << 8u)));
        continue;
      }
      let setup = gi_watertight_setup(localOrigin, localDirection);
      if (!gi_cwbvh8_finite(setup.shearZ.x) || !gi_cwbvh8_finite(setup.shearZ.y) || !gi_cwbvh8_finite(setup.shearZ.z)) {
        gi_record_unres(lid, near, (GI_QUERY_BUDGET | (8u << 8u)));
        continue;
      }
      var bestT = farLim;
      ${accountWork?"var triTests = 0u;":""}
      ${opticalClosest?"":"var earlyOpaque = false;"}
      ${withWpo ? /* wgsl */ `
      let wpoOrdinal=wg_tr_ctx[6u * ${GI_CWBVH8_WORKGROUP}u+lid]&0x0fffffffu;
      let leafWpo=(gi_instances[wpoOrdinal].flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active();
      var wpoInstance:WorldWpoInstance;
      if leafWpo{wpoInstance=gi_wpo_instance(wpoOrdinal);}` : ""}
      ${leafTriIntersectWgsl}
      ${accountWork?`wg_tr_ctx[2u * ${GI_CWBVH8_WORKGROUP}u + lid] = (workPackT & 0x000fffffu) | (min(workTris + triTests, 4095u) << 20u);`:""}
${opticalClosest?"":`      if (earlyOpaque) {
        break;
      }`}
    } else if (nodeGroup >= 0x01000000u) {
      // Branch 2: pop one internal node and intersect its 8 quantized children (sequential X -> Y -> Z loads).
${accountWork?`      let workPackN = wg_tr_ctx[2u * ${GI_CWBVH8_WORKGROUP}u + lid];
      let workNodes = (workPackN >> 10u) & 0x3ffu;
`:""}
      if (remainingBlas == 0u) {
        gi_record_unres(lid, near, (GI_QUERY_BUDGET | (9u << 8u)));
        inBlas = false;
        spillHead = 0xffffffffu;
        runLoop = gi_tlas_ascend(lid,rayIdx,gi_best_t);
        continue;
      }

      let baseNode = nodeGroup & 0x00ffffffu;
      let nMask = nodeGroup >> 24u;
      let nextBit = countTrailingZeros(nMask);
      let remNode = nMask & ~(1u << nextBit);
      if (remNode != 0u) {
        if (sp < ${effectiveStackDepth}u) {
          wg_blas_stack[sp * ${GI_CWBVH8_WORKGROUP}u + lid] = baseNode | (remNode << 24u);
          sp++;
        } else {
          ${
            multiWave
              ? `if (gi_try_spill_and_yield(lid, rayIdx, gi_best_t, near, worldBoxY, true, baseNode | (1u << (24u + nextBit)), 0u, sp, baseNode | (remNode << 24u), spillHead, remainingBlas)) {
            return;
          }`
              : ""
          }
          gi_record_unres(lid, near, (GI_QUERY_BUDGET | (10u << 8u)));
        }
      }
      let curNode = baseNode + nextBit;
      if curNode>=nodeCapacity{
        gi_record_unres(lid,near,GI_QUERY_INVALID);inBlas=false;spillHead=0xffffffffu;runLoop=gi_tlas_ascend(lid,rayIdx,gi_best_t);continue;
      }
      // Commit actual node progress only after a pre-node spill has declined;
      // a resumed node is not charged twice.
      remainingBlas-=1u;
      ${accountWork?`wg_tr_ctx[2u * ${GI_CWBVH8_WORKGROUP}u + lid] = (workPackN & ~(0x3ffu << 10u)) | (min(workNodes + 1u,1023u) << 10u);`:""}
      nodeGroup = 0u;

      let p_e = gi_cwbvh8_nodes[curNode].p_e_imask;
      let bm = gi_cwbvh8_nodes[curNode].base_meta;
      let p = bitcast<vec3f>(p_e.xyz);
      let scale = vec3f(
        bitcast<f32>((p_e.w & 0xffu) << 23u),
        bitcast<f32>(((p_e.w >> 8u) & 0xffu) << 23u),
        bitcast<f32>(((p_e.w >> 16u) & 0xffu) << 23u)
      );
      let adjO = (p - localOrigin) * localInvDir;
      let adjStep = scale * localInvDir;
      let bMax = min(worldBoxY, gi_best_t);
      ${withWpo ? /* wgsl */ `
      let wpoOrdinal=wg_tr_ctx[6u * ${GI_CWBVH8_WORKGROUP}u+lid]&0x0fffffffu;
      let nodeWpo=(gi_instances[wpoOrdinal].flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active();
      var wpoNodeInstance:WorldWpoInstance;
      if nodeWpo{wpoNodeInstance=gi_wpo_instance(wpoOrdinal);}` : ""}
      var hitInternalMask = 0u;
      var hitLeafMask = 0u;
      var bestChildBit = 0u;
      var bestChildT = 3.0e38;

      for (var half = 0u; half < 2u; half++) {
        let metaWord = select(bm.w, bm.z, half == 0u);
        if (metaWord == 0u) {
          continue;
        }
        let isLo4 = half == 0u;
        let qxLo = select(gi_cwbvh8_nodes[curNode].q_x.y, gi_cwbvh8_nodes[curNode].q_x.x, isLo4);
        let qxHi = select(gi_cwbvh8_nodes[curNode].q_x.w, gi_cwbvh8_nodes[curNode].q_x.z, isLo4);
        let qyLo = select(gi_cwbvh8_nodes[curNode].q_y.y, gi_cwbvh8_nodes[curNode].q_y.x, isLo4);
        let qyHi = select(gi_cwbvh8_nodes[curNode].q_y.w, gi_cwbvh8_nodes[curNode].q_y.z, isLo4);
        let qzLo = select(gi_cwbvh8_nodes[curNode].q_z.y, gi_cwbvh8_nodes[curNode].q_z.x, isLo4);
        let qzHi = select(gi_cwbvh8_nodes[curNode].q_z.w, gi_cwbvh8_nodes[curNode].q_z.z, isLo4);
        for (var j = 0u; j < 4u; j++) {
          let sh = j * 8u;
          let slotMeta = (metaWord >> sh) & 0xffu;
          if (slotMeta != 0u) {
            let tx0 = f32((qxLo >> sh) & 0xffu) * adjStep.x + adjO.x;
            let tx1 = f32((qxHi >> sh) & 0xffu) * adjStep.x + adjO.x;
            let ty0 = f32((qyLo >> sh) & 0xffu) * adjStep.y + adjO.y;
            let ty1 = f32((qyHi >> sh) & 0xffu) * adjStep.y + adjO.y;
            let tz0 = f32((qzLo >> sh) & 0xffu) * adjStep.z + adjO.z;
            let tz1 = f32((qzHi >> sh) & 0xffu) * adjStep.z + adjO.z;
            var tNear = max(max(near, min(tx0, tx1)), max(min(ty0, ty1), min(tz0, tz1)));
            var tFar = min(min(bMax, max(tx0, tx1)), min(max(ty0, ty1), max(tz0, tz1))) * 1.00000024;
            ${withWpo ? /* wgsl */ `
            if nodeWpo{
              let qlo=vec3f(f32((qxLo>>sh)&255u),f32((qyLo>>sh)&255u),f32((qzLo>>sh)&255u));
              let qhi=vec3f(f32((qxHi>>sh)&255u),f32((qyHi>>sh)&255u),f32((qzHi>>sh)&255u));
              let span=world_wpo_box_span(p+scale*qlo,p+scale*qhi,wpoNodeInstance,gi_rays[rayIdx].originNear.xyz,gi_rays[rayIdx].directionFar.xyz,vec2f(near,bMax));
              tNear=span.x;tFar=span.y;
            }` : ""}
            if (tNear <= tFar) {
              let off = slotMeta & 0x1fu;
              let kind = slotMeta & 0xe0u;
              if off>=8u||(kind!=${GI_CWBVH8_META_INTERNAL_BIT}u&&kind!=${GI_CWBVH8_META_LEAF_BIT}u){gi_record_unres(lid,near,GI_QUERY_INVALID);continue;}
              if ((slotMeta & ${GI_CWBVH8_META_INTERNAL_BIT}u) != 0u) {
                hitInternalMask |= (1u << off);
                if (tNear < bestChildT) {
                  bestChildT = tNear;
                  bestChildBit = off;
                }
              } else {
                hitLeafMask |= (1u << off);
              }
            }
          }
        }
      }

      if (hitLeafMask != 0u) {
        triGroup = (bm.y & 0x00ffffffu) | (hitLeafMask << 24u);
      }
      if (hitInternalMask != 0u) {
        let remInt = hitInternalMask & ~(1u << bestChildBit);
        let nextNodeGroup = (bm.x & 0x00ffffffu) | (1u << (24u + bestChildBit));
        if (remInt != 0u) {
          if (sp < ${effectiveStackDepth}u) {
            wg_blas_stack[sp * ${GI_CWBVH8_WORKGROUP}u + lid] = (bm.x & 0x00ffffffu) | (remInt << 24u);
            sp++;
          } else {
            ${
              multiWave
                ? `if (gi_try_spill_and_yield(lid, rayIdx, gi_best_t, near, worldBoxY, true, nextNodeGroup, triGroup, sp, (bm.x & 0x00ffffffu) | (remInt << 24u), spillHead, remainingBlas)) {
              return;
            }`
                : ""
            }
            gi_record_unres(lid, near, (GI_QUERY_BUDGET | (11u << 8u)));
          }
        }
        nodeGroup = nextNodeGroup;
      }
    } else if (sp > 0u) {
      sp--;
      nodeGroup = wg_blas_stack[sp * ${GI_CWBVH8_WORKGROUP}u + lid];
    }${
      multiWave
        ? ` else if (spillHead != 0xffffffffu) {
      let spillAddr = gi_wave_cfg.z + spillHead * QUERY_SPILL_WORDS;
      nodeGroup = atomicLoad(&gi_query_arena[spillAddr]);
      spillHead = atomicLoad(&gi_query_arena[spillAddr + 1u]);
    }`
        : ""
    } else {
      inBlas = false;
      runLoop = gi_tlas_ascend(lid,rayIdx,gi_best_t);
    }
  }

  let postDirFar = gi_rays[rayIdx].directionFar;
  let finalBestInst = wg_tr_ctx[3u * ${GI_CWBVH8_WORKGROUP}u + lid];
${withDomain?`  let postOrigNear = gi_rays[rayIdx].originNear;


  if (gi_query_domain[0].w != 0.0 && wg_tr_ctx[7u * ${GI_CWBVH8_WORKGROUP}u + lid] != GI_QUERY_INVALID) {
    let span = gi_cwbvh8_slab(
      postOrigNear.xyz,
      postDirFar.xyz,
      gi_query_domain[0].xyz,
      gi_query_domain[1].xyz,
      vec2f(-3.0e38, 3.0e38)
    );
    let exit = select(0.0, max(span.y, 0.0), span.x <= 0.0 && span.y >= 0.0);
    if (exit < postDirFar.w && (finalBestInst == 0xffffffffu || exit < gi_best_t)) {
      gi_record_unres(lid, max(exit, postOrigNear.w), GI_QUERY_MISSING);
    }
  }

`:""}
  let finalUnresPacked = wg_tr_ctx[7u * ${GI_CWBVH8_WORKGROUP}u + lid];
  let finalUnresReason = finalUnresPacked & 255u;
  let finalUnresDist = bitcast<f32>(wg_tr_ctx[5u * ${GI_CWBVH8_WORKGROUP}u + lid]);
  let finalWorkPack = ${accountWork?`wg_tr_ctx[2u * ${GI_CWBVH8_WORKGROUP}u + lid]`:"0u"};
  let finalWorkNodes = (finalWorkPack >> 10u) & 0x3ffu;
  let finalWorkTris = finalWorkPack >> 20u;

  if (finalUnresReason != 0u && (finalBestInst == 0xffffffffu || finalUnresDist <= gi_best_t)) {
    gi_hits[rayIdx].identity = vec4u(GI_LEAF_UNKNOWN, 0u, 0u, 0u);
    gi_hits[rayIdx].geometry = vec4u(0u);
    gi_hits[rayIdx].surface = vec4f(finalUnresDist, 0.0, 0.0, 0.0);
    gi_hits[rayIdx].uvUnknown = vec4f(0.0, 0.0, finalUnresDist, 0.0);
    gi_hits[rayIdx].work = vec4u(finalWorkNodes, finalWorkTris, (finalWorkPack & 0x3ffu) | ((finalUnresPacked >> 8u) << 10u), finalUnresReason);
    ${multiWave && accountQueryHeaders ? `atomicAdd(&gi_query_arena[gi_wave_cfg.x * QUERY_HEADER_WORDS + QUERY_HDR_EXPLICIT_UNRESOLVED], 1u);` : ""}
  } else if (finalBestInst != 0xffffffffu) {
    let dirBase = gi_hits[rayIdx].work.z;
    let leafRow = bitcast<u32>(gi_hits[rayIdx].uvUnknown.w) >> 7u;
    let at = ${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES / 4}u + leafRow * ${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES / 4}u;
    let clusterId = gi_leaf_directory[dirBase + at + 15u];
    let generation = bitcast<u32>(gi_instances[finalBestInst].bounds_min.w);
    let finalBestPrim = wg_tr_ctx[4u * ${GI_CWBVH8_WORKGROUP}u + lid];
    gi_hits[rayIdx].identity = vec4u(
      GI_LEAF_HIT,
      finalBestInst,
      gi_instances[finalBestInst].material_handle,
      gi_instances[finalBestInst].flags
    );
    gi_hits[rayIdx].geometry = vec4u(
      gi_instances[finalBestInst].product_table_slot,
      generation,
      finalBestPrim,
      clusterId
    );
    gi_hits[rayIdx].uvUnknown.x = 0.0;
    gi_hits[rayIdx].uvUnknown.y = 0.0;
    gi_hits[rayIdx].uvUnknown.z = finalUnresDist;
    gi_hits[rayIdx].work.x = ${compactFacts&&cachedTriangles&&!accountWork?"gi_instances[finalBestInst].geometry_record_index":"finalWorkNodes"};
    ${compactFacts&&cachedTriangles&&!accountWork?"":"gi_hits[rayIdx].work.y = finalWorkTris;"}
    gi_hits[rayIdx].work.w = finalUnresReason;
    ${multiWave && accountQueryHeaders ? `atomicAdd(&gi_query_arena[gi_wave_cfg.x * QUERY_HEADER_WORDS + QUERY_HDR_RESOLVED], 1u);` : ""}
  } else {
    gi_hits[rayIdx].identity = vec4u(0u);
    gi_hits[rayIdx].geometry = vec4u(0u);
    gi_hits[rayIdx].surface = vec4f(postDirFar.w, 0.0, 0.0, 0.0);
    gi_hits[rayIdx].uvUnknown = vec4f(0.0);
    gi_hits[rayIdx].work = vec4u(finalWorkNodes, finalWorkTris, 0u, 0u);
    ${multiWave && accountQueryHeaders ? `atomicAdd(&gi_query_arena[gi_wave_cfg.x * QUERY_HEADER_WORDS + QUERY_HDR_RESOLVED], 1u);` : ""}
  }
}

@compute @workgroup_size(${GI_CWBVH8_WORKGROUP})
fn gi_cwbvh8_trace(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (id.x >= arrayLength(&gi_rays) || id.x >= arrayLength(&gi_hits)) {
    return;
  }
  ${selectedOrder?`if arrayLength(&gi_sorted_ray_ids)<${GI_SELECTED_EVENT_HEADER_WORDS}u||id.x>=gi_sorted_ray_ids[3]||id.x+${GI_SELECTED_EVENT_HEADER_WORDS}u>=arrayLength(&gi_sorted_ray_ids){return;}`:""}
  let rayIdx = ${selectedOrder?`gi_sorted_ray_ids[id.x+${GI_SELECTED_EVENT_HEADER_WORDS}u]`:sortedOrder ? "gi_sorted_ray_ids[id.x]" : "id.x"};
  if (rayIdx >= arrayLength(&gi_rays) || rayIdx >= arrayLength(&gi_hits)) {
    return;
  }
  ${
    multiWave && accountQueryHeaders
      ? `let hdr0Flags = atomicLoad(&gi_query_arena[QUERY_HDR_FLAGS]);
  if ((hdr0Flags & QUERY_HDR_FLAG_INDIRECT_WAVE0) != 0u) {
    atomicAdd(&gi_query_arena[QUERY_HDR_COUNT], 1u);
  }`
      : ""
  }

  ${prefilledFacts?"if gi_try_prefilled_fact(rayIdx){return;}":""}
  ${(selectedOrder||currentAddressHints)&&compactFacts&&cachedTriangles&&!accountWork?"if gi_try_current_address(rayIdx){return;}":""}
  var initBestT = gi_rays[rayIdx].directionFar.w;
  wg_tr_ctx[lid] = 1u;
  wg_tr_ctx[${GI_CWBVH8_WORKGROUP}u + lid] = 0u;
  wg_tr_ctx[2u * ${GI_CWBVH8_WORKGROUP}u + lid] = 0u;
  wg_tr_ctx[3u * ${GI_CWBVH8_WORKGROUP}u + lid] = 0xffffffffu;
  wg_tr_ctx[4u * ${GI_CWBVH8_WORKGROUP}u + lid] = 0xffffffffu;
  wg_tr_ctx[5u * ${GI_CWBVH8_WORKGROUP}u + lid] = 0u;
  wg_tr_ctx[6u * ${GI_CWBVH8_WORKGROUP}u + lid] = 0u;
  wg_tr_ctx[7u * ${GI_CWBVH8_WORKGROUP}u + lid] = 0u;

  {
    let rayOrigNear = gi_rays[rayIdx].originNear;
    let rayDirFar = gi_rays[rayIdx].directionFar;
    if (!(rayOrigNear.w >= 0.0 && rayDirFar.w >= rayOrigNear.w && gi_cwbvh8_finite(rayDirFar.w)) ||
      !all(abs(rayOrigNear.xyz) <= vec3f(1.0e30)) || !all(abs(rayDirFar.xyz) <= vec3f(1.0e30)) ||
      all(rayDirFar.xyz == vec3f(0.0))) {
      gi_record_unres(lid, 0.0, GI_QUERY_INVALID);
    } else if (gi_query_limits.w==0u||(gi_query_limits.w&(gi_query_limits.w-1u))!=0u||gi_query_limits.w>arrayLength(&gi_top)/2u||gi_query_limits.x > gi_query_limits.w) {
      gi_record_unres(lid, rayOrigNear.w, (GI_QUERY_BUDGET | (12u << 8u)));
    }
    ${opticalClosest?`else if (gi_rays[rayIdx].rules.y&8u)==0u||(gi_rays[rayIdx].rules.y&4u)!=0u||
      ((gi_rays[rayIdx].rules.y&GI_RAY_SURFACE_SPAWN_BIT)==0u&&gi_rays[rayIdx].rules.x>>4u!=0u)${solidSpawn?"":"||(gi_rays[rayIdx].rules.y&GI_RAY_SURFACE_SPAWN_BIT)!=0u"}{
      gi_record_unres(lid,rayOrigNear.w,GI_QUERY_UNSUPPORTED);
    }`:""}
  }

  var runLoop = wg_tr_ctx[7u * ${GI_CWBVH8_WORKGROUP}u + lid] == 0u;
  if (runLoop) {
    let rootSpan = gi_query_top_span(rayIdx, 1u, initBestT, false);
    runLoop = rootSpan.x <= rootSpan.y;
  }
  ${solidSpawn?`if runLoop{
    let rules=gi_rays[rayIdx].rules;
    let priorPlusOne=rules.x>>4u;
    if (rules.x&GI_RAY_OWNED_INTERIOR_BIT)!=0u&&(rules.y&GI_RAY_SURFACE_SPAWN_BIT)!=0u&&(rules.y&8u)!=0u&&(rules.y&4u)==0u&&priorPlusOne>0u{
      let ordinal=priorPlusOne-1u;
      if ordinal<gi_query_limits.x&&ordinal<arrayLength(&gi_instance_cwbvh)&&ordinal<arrayLength(&gi_instances){
        let flags=gi_instances[ordinal].flags;
        let leaf=gi_instance_cwbvh[ordinal].y;
        let n=gi_query_limits.w;
        // Current Morton permutation, not ordinal arithmetic. A stale or
        // unavailable hint never substitutes a source and uses root traversal.
        if (flags&${GPU_INSTANCE_FLAGS.Active}u)!=0u&&(flags&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u&&leaf>=n&&leaf<2u*n&&leaf<arrayLength(&gi_top){
          if gi_top[leaf].instance==ordinal&&gi_top[leaf].occupied!=0u{
            let span=gi_query_top_span(rayIdx,leaf,initBestT,false);
            if span.x<=span.y{
              wg_tr_ctx[lid]=leaf;
              // n=2^depth. Every ancestor sibling must still be tested;
              // bitstack=n-1 has exactly depth low bits set. No skipped
              // other source, including at the identical distance.
              wg_tr_ctx[${GI_CWBVH8_WORKGROUP}u+lid]=n-1u;
              wg_tr_ctx[6u*${GI_CWBVH8_WORKGROUP}u+lid]=0x40000000u;
            }
          }
        }
      }
    }
  }`:""}
  ${screenCandidate?"if runLoop{initBestT=gi_try_screen_seed(rayIdx,lid,initBestT);}":""}
  gi_cwbvh8_trace_run(rayIdx, lid, initBestT, false, 0.0, 0.0, 0u, 0u, 0xffffffffu, runLoop, 0u);
}
${
  multiWave && !sortedOrder
    ? `
@compute @workgroup_size(${GI_CWBVH8_WORKGROUP})
fn gi_cwbvh8_trace_continue(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let waveIdx = gi_wave_cfg.x;
  let hdrOff = waveIdx * QUERY_HEADER_WORDS;
  let waveCount = atomicLoad(&gi_query_arena[hdrOff + QUERY_HDR_COUNT]);
  if (id.x >= waveCount) {
    return;
  }
  let contInBase = atomicLoad(&gi_query_arena[hdrOff + QUERY_HDR_BASE]);
  let src = contInBase + id.x * QUERY_CONT_WORDS;
  let rayIdx = atomicLoad(&gi_query_arena[src + 0u]);
  if (rayIdx >= arrayLength(&gi_rays) || rayIdx >= arrayLength(&gi_hits)) {
    ${accountQueryHeaders ? `atomicAdd(&gi_query_arena[hdrOff + QUERY_HDR_EXPLICIT_UNRESOLVED], 1u);` : ""}
    return;
  }
  wg_tr_ctx[lid] = atomicLoad(&gi_query_arena[src + 1u]);
  wg_tr_ctx[${GI_CWBVH8_WORKGROUP}u + lid] = atomicLoad(&gi_query_arena[src + 2u]);
  wg_tr_ctx[2u * ${GI_CWBVH8_WORKGROUP}u + lid] = atomicLoad(&gi_query_arena[src + 3u]);
  wg_tr_ctx[3u * ${GI_CWBVH8_WORKGROUP}u + lid] = atomicLoad(&gi_query_arena[src + 4u]);
  wg_tr_ctx[4u * ${GI_CWBVH8_WORKGROUP}u + lid] = atomicLoad(&gi_query_arena[src + 5u]);
  let bestT = bitcast<f32>(atomicLoad(&gi_query_arena[src + 6u]));
  wg_tr_ctx[5u * ${GI_CWBVH8_WORKGROUP}u + lid] = atomicLoad(&gi_query_arena[src + 7u]);
  wg_tr_ctx[6u * ${GI_CWBVH8_WORKGROUP}u + lid] = atomicLoad(&gi_query_arena[src + 8u]);
  let nodeGroup = atomicLoad(&gi_query_arena[src + 9u]);
  let triGroup = atomicLoad(&gi_query_arena[src + 10u]);
  let spillHead = atomicLoad(&gi_query_arena[src + 11u]);
  let near = bitcast<f32>(atomicLoad(&gi_query_arena[src + 12u]));
  let worldBoxY = min(bitcast<f32>(atomicLoad(&gi_query_arena[src + 13u])), bestT);
  wg_tr_ctx[7u * ${GI_CWBVH8_WORKGROUP}u + lid] = atomicLoad(&gi_query_arena[src + 14u]);
  let state = atomicLoad(&gi_query_arena[src + 15u]);
  let inBlas = (state & 1u) != 0u;
  gi_cwbvh8_trace_run(rayIdx, lid, bestT, inBlas, near, worldBoxY, nodeGroup, triGroup, spillHead, true, state>>1u);
}`
    : ""
}
`;
}

/**
 * Decoupled post-hit attribute decode pass (`@workgroup_size(64)`, `0 B` LDS):
 * Runs only on proven hits (`identity.x == 1u`), decoding V5 `uv0`, world normal, tangent, color,
 * and cone UV0/UV1 footprints so `gi_cwbvh8_trace` stays strictly free of V5 attribute VGPRs.
 */
export function giCwbvh8ResolveAttributesWgsl(bankCount = 4, input?: {
  readonly bindings: string;
  /** Supplies the current ray and mutable hit while clearing inactive tail lanes. */
  readonly load: string;
}, withWpo = false, sourceHeightContext = false,rasterOwnerReplay=false, materialDemand=false): string {
  return /* wgsl */ `
${GEOMETRY_QUERY_INSTANCE_WGSL}
${withWpo ? GPU_INSTANCE_RECORD_WGSL : ""}
${withWpo ? worldWpoVertexWgsl(0, 11, 12, 13) : ""}
${GI_SCENE_RAY_WGSL}
${GI_HIT_FOOTPRINT_WGSL}
${rasterOwnerReplay?"fn gi_leaf_finite(v:f32)->bool{return (bitcast<u32>(v)&0x7f800000u)!=0x7f800000u;}"+GI_WATERTIGHT_WGSL+WINNER_INTERPOLATION_WGSL:""}
${sourceHeightContext ? GI_SOURCE_HEIGHT_CONTEXT_WGSL+GI_SOURCE_HEIGHT_PACKED_WRITE_WGSL : ""}
${residentGeometryBanks(0, 0, bankCount)}
@group(0) @binding(4) var<storage, read> gi_leaf_directory: array<u32>;
@group(0) @binding(5) var<storage, read> gi_transforms: array<GeometryQueryInstance>;
${input?.bindings ?? "@group(0) @binding(6) var<storage, read> gi_rays: array<GiSceneRay>;"}
@group(0) @binding(7) var<storage, read_write> gi_hits: array<GiSceneHit>;
${materialDemand?"@group(0) @binding(8) var<storage,read> gi_attribute_demand:array<u32>;":""}
${rasterOwnerReplay?"@group(0) @binding(8) var<storage,read> seam_map:array<u32>; @group(0) @binding(9) var<uniform> seam_args:vec4u; @group(0) @binding(14) var<storage,read> seam_pixels:array<vec4u>; struct SeamRasterFrame{invVP:mat4x4f,vp:mat4x4f,camera:vec4f,dims:vec4u,batch:vec4u} @group(0) @binding(15) var<uniform> seam_raster:SeamRasterFrame; @group(0) @binding(16) var seam_depth:texture_depth_2d;":""}
${withWpo ? "@group(0) @binding(10) var<storage, read> gi_wpo_source_instances: array<EEngineInstanceRecord>;" : ""}

const GI_LEAF_FORMAT_ADDRESS: u32 = 0x80000000u;
var<private> gi_leaf_bank: u32;
var<private> gi_leaf_format_word: u32;
var<private> gi_leaf_directory_base: u32;

fn gi_leaf_word(word: u32) -> u32 {
  return gi_leaf_directory[gi_leaf_directory_base + word];
}

fn geometry_v5_word(word: u32) -> u32 {
  let formatBase = GI_LEAF_FORMAT_ADDRESS >> 2u;
  if (word >= formatBase) {
    return gi_leaf_word(gi_leaf_format_word + (word - formatBase));
  }
  return resident_bank_word(gi_leaf_bank, word);
}
${GEOMETRY_SOURCE_DECODE_V5_WGSL}
${withWpo ? WORLD_WPO_V5_ATTR_WGSL : ""}

fn gi_attr_tri_indices(bank: u32, triBaseWord: u32, primitive: u32) -> vec3u {
  let w = resident_bank_word(bank, triBaseWord + primitive);
  let i0 = w & 0xffu;
  let i1 = (w >> 8u) & 0xffu;
  let i2 = (w >> 16u) & 0xffu;
  let rot = (w >> 24u) & 3u;
  if (rot == 1u) {
    return vec3u(i2, i0, i1);
  }
  if (rot == 2u) {
    return vec3u(i1, i2, i0);
  }
  return vec3u(i0, i1, i2);
}

fn gi_attr_affine(matrix: array<f32, 12>, point: vec3f, weight: f32) -> vec3f {
  return vec3f(matrix[0], matrix[1], matrix[2]) * point.x +
    vec3f(matrix[4], matrix[5], matrix[6]) * point.y +
    vec3f(matrix[8], matrix[9], matrix[10]) * point.z +
    vec3f(matrix[3], matrix[7], matrix[11]) * weight;
}

${rasterOwnerReplay?`

${giRasterSourceDepthWgsl()}
fn seam_edge_contains_pixel(a:vec3f,b:vec3f,m:array<f32,12>,pixel:vec2u)->bool{
 let dims=seam_raster.dims.xy;
 if any(pixel>=dims)||any(dims>vec2u(65535u)){return false;}
 let x=seam_clip_interval(seam_raster.vp,seam_world_interval(m,a),dims);
 let y=seam_clip_interval(seam_raster.vp,seam_world_interval(m,b),dims);
 // W positive on the source edge: no uncertified near clipping in fallback.
 if !(x[2].lo>0.0&&y[2].lo>0.0){return false;}
 let px=seam_exact(f32(i32(pixel.x)*2+1-i32(dims.x)));
 let py=seam_exact(f32(i32(dims.y)-i32(pixel.y)*2-1));
 let det=seam_projected_edge(x,y,px,py);
 return gi_leaf_finite(det.lo)&&gi_leaf_finite(det.hi)&&det.lo<=0.0&&det.hi>=0.0;
}
`:""}

@compute @workgroup_size(${GI_CWBVH8_WORKGROUP})
fn gi_cwbvh8_resolve_attributes(@builtin(global_invocation_id) ${rasterOwnerReplay?"dispatchId":"id"}: vec3u) {
${rasterOwnerReplay?`if dispatchId.x>=seam_args.w||dispatchId.x>=arrayLength(&seam_map)||dispatchId.x*2u+1u>=arrayLength(&seam_pixels){return;}
 let selected=seam_map[dispatchId.x];let wanted=selected>>24u;let id=vec3u(selected&0xffffffu,0u,0u);`:""}
${input?.load ?? /* wgsl */ `
  if (id.x >= arrayLength(&gi_hits) || id.x >= arrayLength(&gi_rays)) {
    return;
  }
  var hit = gi_hits[id.x];
  let ray = gi_rays[id.x];
`}
  ${sourceHeightContext ? `
  let logicalCount=arrayLength(&gi_rays);
  if(arrayLength(&gi_hits)<logicalCount+(logicalCount+1u)/2u){return;}
  // Inactive/degenerate/missing hits never inherit an old context validity.
  gi_clear_source_height(logicalCount,id.x);
  ` : ""}
  ${rasterOwnerReplay?`
  var silhouetteReplayed=false;
  if hit.identity.x==0u||(hit.identity.x==2u&&(hit.work.w&0xffu)==1u&&hit.surface.x>=ray.directionFar.w){
    // Pure subpixel silhouette miss (zero opaque or transparent hit anywhere in [tNear, tFar]):
    // locate the exact physical resident meshlet in gi_leaf_directory and require both
    // outward interval source-depth proof and outward subpixel edge containment.
    let meta0=seam_pixels[dispatchId.x*2u];
    let meta1=seam_pixels[dispatchId.x*2u+1u];
    let sPixel=vec2u(meta0.x&65535u,meta0.x>>16u);
    let sCluster=meta0.y;
    let sOrdinal=meta0.z;
    let sTriWord=meta0.w&0x3fffffffu;
    let sBank=meta0.w>>30u;
    let sProduct=meta1.x;
    let sGen=meta1.y;
    let sMat=meta1.z;
    let sFlags=meta1.w;
    if sOrdinal>=arrayLength(&gi_transforms)||sBank>=${bankCount}u||
       (sFlags&(${GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending}u))!=0u{
      return;
    }
    var segBase=0u;
    var foundSeg=0xffffffffu;
    var foundRow=0xffffffffu;
    let wantedTriByte=sTriWord<<2u;
    while segBase+8u<=arrayLength(&gi_leaf_directory){
      if gi_leaf_directory[segBase]!=0x31445147u{
        segBase+=4u;continue;
      }
      let segWords=max(4u,((gi_leaf_directory[segBase+3u]+15u)>>4u)*4u);
      let segRows=gi_leaf_directory[segBase+2u];
      for(var r=0u;r<segRows;r++){
        let candAt=${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+r*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
        if segBase+candAt+27u>=arrayLength(&gi_leaf_directory){break;}
        if gi_leaf_directory[segBase+candAt+15u]==sCluster&&gi_leaf_directory[segBase+candAt+20u]==sBank{
          let rBase=gi_leaf_directory[segBase+candAt+21u];
          let rPayload=gi_leaf_directory[segBase+candAt+22u];
          if wantedTriByte>=rBase&&wantedTriByte<rBase+rPayload{
            foundSeg=segBase;foundRow=r;break;
          }
        }
      }
      if foundRow!=0xffffffffu{break;}
      segBase+=segWords;
    }
    if foundRow==0xffffffffu{return;}
    gi_leaf_directory_base=foundSeg;
    let sAt=${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+foundRow*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
    let sBase=gi_leaf_word(sAt+21u);
    let sPayload=gi_leaf_word(sAt+22u);
    let sMeshletOff=${OEGPACK_V4_GROUP_HEADER_BYTES}u+gi_leaf_word(sAt+2u)*${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u;
    if sPayload<${OEGPACK_V4_GROUP_HEADER_BYTES}u||sMeshletOff+${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u>sPayload{return;}
    gi_leaf_bank=sBank;
    gi_leaf_format_word=sAt+24u;
    let sMeshlet=geometry_v5_meshlet_header(sBase+sMeshletOff);
    let sFormat=geometry_v5_format(GI_LEAF_FORMAT_ADDRESS);
    let sSrcPrimBase=gi_leaf_word(sAt+18u);
    if ((sBase+sMeshlet.triangle_byte_offset)>>2u)!=sTriWord||wanted>=sMeshlet.triangle_count||
       foundSeg+sSrcPrimBase+wanted>=arrayLength(&gi_leaf_directory){return;}
    let sCorners=gi_attr_tri_indices(sBank,sTriWord,wanted);
    if any(sCorners>=vec3u(sMeshlet.vertex_count)){return;}
    let sVert=sBase+sMeshlet.vertex_byte_offset;
    var sPoints:array<vec3f,3>;
    for(var k=0u;k<3u;k++){sPoints[k]=frame_vertex_position_v5(sVert,sMeshlet,sFormat,sCorners[k]);}
    let sTransform=gi_transforms[sOrdinal];
    if !seam_source_depth_proved(sPoints,sTransform.objectToWorld,sPixel){return;}
    var certEk=3u;
    for(var ek=0u;ek<3u;ek++){
      if seam_edge_contains_pixel(sPoints[ek],sPoints[(ek+1u)%3u],sTransform.objectToWorld,sPixel){
        certEk=ek;break;
      }
    }
    if certEk>=3u{return;}
    var wp:array<vec3f,3>;var clip:array<vec4f,3>;
    for(var k=0u;k<3u;k++){
      wp[k]=gi_attr_affine(sTransform.objectToWorld,sPoints[k],1.0);clip[k]=seam_raster.vp*vec4f(wp[k],1.0);
      if !(clip[k].w>0.0){return;}
    }
    var baryWeights=vec3f(0.0);
    var haveUnclamped=false;
    let interpolation=winner_interpolate(winner_build_coefficients(clip[0],clip[1],clip[2]),vec2f(sPixel)+0.5,vec2f(seam_raster.dims.xy));
    if (interpolation.flags&WINNER_VALUE_VALID)!=0u{
      var negOk=true;
      for(var k=0u;k<3u;k++){
        if interpolation.weights[k]<0.0&&!seam_edge_contains_pixel(sPoints[(k+1u)%3u],sPoints[(k+2u)%3u],sTransform.objectToWorld,sPixel){negOk=false;}
      }
      if negOk{
        let candPoint=wp[0]*interpolation.weights.x+wp[1]*interpolation.weights.y+wp[2]*interpolation.weights.z;
        let candT=dot(candPoint-ray.originNear.xyz,ray.directionFar.xyz);
        if gi_leaf_finite(candT)&&candT>=ray.originNear.w&&candT<=ray.directionFar.w{
          baryWeights=interpolation.weights;
          haveUnclamped=true;
        }
      }
    }
    if !haveUnclamped{
      // Grazing horizon silhouette triangle (< 0.01 px wide): project onto the
      // certified silhouette edge rather than extrapolating depth off the surface.
      let eb=(certEk+1u)%3u;
      let edgeVec=wp[eb]-wp[certEk];
      let rel=wp[certEk]-ray.originNear.xyz;
      let rd=ray.directionFar.xyz;
      let ee=dot(edgeVec,edgeVec);
      let ed=dot(edgeVec,rd);
      let denom=max(ee-ed*ed,0.0);
      let u=select(0.5,clamp((dot(rel,rd)*ed-dot(rel,edgeVec))/denom,0.0,1.0),denom>1.0e-18);
      baryWeights[certEk]=1.0-u;
      baryWeights[eb]=u;
    }
    let actualPoint=wp[0]*baryWeights.x+wp[1]*baryWeights.y+wp[2]*baryWeights.z;
    let t=dot(actualPoint-ray.originNear.xyz,ray.directionFar.xyz);
    if !gi_leaf_finite(t)||t<ray.originNear.w||t>ray.directionFar.w{return;}
    hit.identity=vec4u(1u,sOrdinal,sMat,sFlags);
    hit.geometry=vec4u(sProduct,sGen,gi_leaf_word(sSrcPrimBase+wanted),sCluster);
    hit.surface=vec4f(t,baryWeights.yz,1.0);
    hit.uvUnknown=vec4f(0.0,0.0,3.402823466e38,bitcast<f32>((foundRow<<7u)|wanted));
    hit.work=vec4u(hit.work.x,hit.work.y,foundSeg,0x80000000u);
    gi_hits[id.x]=hit;
    silhouetteReplayed=true;
  }
  `:""}
  if (hit.identity.x != 1u) {
    return;
  }
  let anyOpaqueHit = (ray.rules.y & 4u) != 0u && (hit.identity.w & ${GPU_INSTANCE_FLAGS.AlphaTested}u) == 0u;
  let wantFullAttrs = (ray.rules.y & 1u) != 0u || (hit.identity.w & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u;
  if (anyOpaqueHit && !wantFullAttrs) {
    gi_hits[id.x].attributes.geometric.w = 0.0;
    return;
  }
  let leafPacked = bitcast<u32>(hit.uvUnknown.w);
  ${rasterOwnerReplay?"var":"let"} row = leafPacked >> 7u;
  ${rasterOwnerReplay?"var":"let"} primitive = leafPacked & 127u;
  gi_leaf_directory_base = hit.work.z;
  ${rasterOwnerReplay?"var":"let"} at = ${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES / 4}u + row * ${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES / 4}u;
  gi_leaf_bank = gi_leaf_word(at + 20u);
  gi_leaf_format_word = at + 24u;
  if (hit.geometry.w == 0xffffffffu) {
    hit.geometry.w = gi_leaf_word(at + 15u);
    gi_hits[id.x].geometry.w = hit.geometry.w;
  }
  ${rasterOwnerReplay?"var":"let"} base = gi_leaf_word(at + 21u);
  ${rasterOwnerReplay?"var":"let"} meshlet = geometry_v5_meshlet_header(
    base + ${OEGPACK_V4_GROUP_HEADER_BYTES}u + gi_leaf_word(at + 2u) * ${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u
  );
  ${rasterOwnerReplay?"var":"let"} format = geometry_v5_format(GI_LEAF_FORMAT_ADDRESS);
  ${rasterOwnerReplay?`
  if !silhouetteReplayed { // Replay locals must not shadow the shared attribute resolver locals.
  // The raster marker is only a candidate. Recompute exact actual retained
  // positions and prove the two source triangles share this actual ray edge,
  // including across adjacent V5 meshlet clusters of the same retained owner.
  let seamMeta=seam_pixels[dispatchId.x*2u];
  let packedPixel=seamMeta.x;
  let wantedCluster=seamMeta.y;
  let pixel=vec2u(packedPixel&65535u,packedPixel>>16u);
  let oldBank=gi_leaf_bank;
  let actualCluster=gi_leaf_word(at+15u);
  var targetRow=row;
  var targetAt=at;
  var targetBank=oldBank;
  var targetBase=base;
  var targetMeshlet=meshlet;
  var targetFormat=format;
  if wantedCluster!=actualCluster{
    let dirRowCount=gi_leaf_word(2u);
    var foundRow=0xffffffffu;
    for(var r=0u;r<dirRowCount;r++){
      let candAt=${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+r*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
      if gi_leaf_directory_base+candAt+27u<arrayLength(&gi_leaf_directory)&&gi_leaf_word(candAt+15u)==wantedCluster{
        foundRow=r;break;
      }
    }
    if foundRow==0xffffffffu{
      gi_hits[id.x].identity.x=2u;gi_hits[id.x].attributes.geometric.w=0.0;return;
    }
    targetRow=foundRow;
    targetAt=${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+targetRow*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
    targetBank=gi_leaf_word(targetAt+20u);
    targetBase=gi_leaf_word(targetAt+21u);
    let targetPayload=gi_leaf_word(targetAt+22u);
    let targetMeshletOff=${OEGPACK_V4_GROUP_HEADER_BYTES}u+gi_leaf_word(targetAt+2u)*${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u;
    if targetBank>=${bankCount}u||targetPayload<${OEGPACK_V4_GROUP_HEADER_BYTES}u||targetMeshletOff+${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u>targetPayload{
      gi_hits[id.x].identity.x=2u;gi_hits[id.x].attributes.geometric.w=0.0;return;
    }
    gi_leaf_bank=targetBank;
    gi_leaf_format_word=targetAt+24u;
    targetMeshlet=geometry_v5_meshlet_header(targetBase+targetMeshletOff);
    targetFormat=geometry_v5_format(GI_LEAF_FORMAT_ADDRESS);
    gi_leaf_bank=oldBank;
    gi_leaf_format_word=at+24u;
  }
  if wanted>=targetMeshlet.triangle_count||primitive>=meshlet.triangle_count||
     (hit.identity.w&${GPU_INSTANCE_FLAGS.AlphaTested}u)!=0u{
    gi_hits[id.x].identity.x=2u;gi_hits[id.x].attributes.geometric.w=0.0;return;
  }
  let oldTriBase=(base+meshlet.triangle_byte_offset)>>2u;
  let newTriBase=(targetBase+targetMeshlet.triangle_byte_offset)>>2u;
  let oldCorners=gi_attr_tri_indices(oldBank,oldTriBase,primitive);
  let newCorners=gi_attr_tri_indices(targetBank,newTriBase,wanted);
  let oldVert=base+meshlet.vertex_byte_offset;
  let newVert=targetBase+targetMeshlet.vertex_byte_offset;
  let transform=gi_transforms[hit.identity.y];
  var oldPoints:array<vec3f,3>;var newPoints:array<vec3f,3>;
  var ro=gi_attr_affine(transform.worldToObject,ray.originNear.xyz,1.0);
  var rd=gi_attr_affine(transform.worldToObject,ray.directionFar.xyz,0.0);
  ${withWpo?`
  let replayWpo=(hit.identity.w&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active();
  if replayWpo{
    if hit.identity.y>=arrayLength(&gi_wpo_source_instances){gi_hits[id.x].identity.x=2u;return;}
    ro=ray.originNear.xyz;rd=ray.directionFar.xyz;
  }
  `:""}
  for(var k=0u;k<3u;k++){
    let a=oldCorners[k];let b=newCorners[k];
    if a>=meshlet.vertex_count||b>=targetMeshlet.vertex_count{gi_hits[id.x].identity.x=2u;return;}
    gi_leaf_bank=oldBank;
    gi_leaf_format_word=at+24u;
    var pa=frame_vertex_position_v5(oldVert,meshlet,format,a);
    ${withWpo?`
    if replayWpo{
      let source=gi_wpo_source_instances[hit.identity.y];
      let inst=WorldWpoInstance(source.current_affine_0,source.current_affine_1,source.current_affine_2,source.bounds_min.xyz,source.bounds_max.xyz,eengine_instance_wind_params_bits(source));
      let oldColor=(format.mask&32u)!=0u;
      pa=world_wpo_vertex(pa,world_wpo_raw_normal(oldVert,meshlet,format,a),world_wpo_raw_color(oldVert,meshlet,format,a),oldColor,inst);
    }
    `:""}
    gi_leaf_bank=targetBank;
    gi_leaf_format_word=targetAt+24u;
    var pb=frame_vertex_position_v5(newVert,targetMeshlet,targetFormat,b);
    ${withWpo?`
    if replayWpo{
      let source=gi_wpo_source_instances[hit.identity.y];
      let inst=WorldWpoInstance(source.current_affine_0,source.current_affine_1,source.current_affine_2,source.bounds_min.xyz,source.bounds_max.xyz,eengine_instance_wind_params_bits(source));
      let newColor=(targetFormat.mask&32u)!=0u;
      pb=world_wpo_vertex(pb,world_wpo_raw_normal(newVert,targetMeshlet,targetFormat,b),world_wpo_raw_color(newVert,targetMeshlet,targetFormat,b),newColor,inst);
    }
    `:""}
    oldPoints[k]=pa;newPoints[k]=pb;
  }
  gi_leaf_bank=oldBank;
  gi_leaf_format_word=at+24u;
  if wantedCluster==actualCluster&&wanted==primitive{
    // Exact same nearest source primitive and current descriptor are already
    // certified by the selective candidate. Verify its source raster depth
    // directly while preserving actual query intersection and barycentrics.
    ${withWpo?"if replayWpo{return;}":""}
    let srcPrimBase=gi_leaf_word(at+18u);
    if gi_leaf_directory_base+srcPrimBase+primitive>=arrayLength(&gi_leaf_directory)||gi_leaf_word(srcPrimBase+primitive)!=hit.geometry.z{return;}
    if seam_source_depth_proved(newPoints,transform.objectToWorld,pixel){hit.work.w|=0x80000000u;gi_hits[id.x]=hit;}else{return;}
  }else{
  // Same actual geometric endpoints, independent of UV/material/meshlet vertex
  // duplication. WPO must agree on the displaced positions too.
  var sharedCount=0u;var edge:array<vec3f,2>;
  for(var a=0u;a<3u;a++){
    var matches=false;
    for(var b=0u;b<3u;b++){if all(oldPoints[a]==newPoints[b]){matches=true;}}
    if matches{if sharedCount<2u{edge[sharedCount]=oldPoints[a];}sharedCount++;}
  }
  let hasSharedEdge=sharedCount==2u&&!all(edge[0]==edge[1]);
  let setup=gi_watertight_setup(ro,rd);
  let oldReplay=gi_watertight_intersect(oldPoints[0],oldPoints[1],oldPoints[2],setup,ray.originNear.w,ray.directionFar.w);
  var newReplay=gi_watertight_intersect(newPoints[0],newPoints[1],newPoints[2],setup,ray.originNear.w,ray.directionFar.w);
  let oldSrcPrimBase=gi_leaf_word(at+18u);
  let targetSrcPrimBase=gi_leaf_word(targetAt+18u);
  if !oldReplay.accepted||oldReplay.unknown||
     gi_leaf_directory_base+oldSrcPrimBase+primitive>=arrayLength(&gi_leaf_directory)||
     gi_leaf_directory_base+targetSrcPrimBase+wanted>=arrayLength(&gi_leaf_directory)||
     gi_leaf_word(oldSrcPrimBase+primitive)!=hit.geometry.z{
    gi_hits[id.x].identity.x=2u;gi_hits[id.x].attributes.geometric.w=0.0;return;
  }
  let depthProved=seam_source_depth_proved(newPoints,transform.objectToWorld,pixel);
  var exactEdgeHit=false;
  if hasSharedEdge{
    let p0=edge[0]-setup.origin;let p1=edge[1]-setup.origin;
    let e0=vec2f(dot(p0,setup.shearX),dot(p0,setup.shearY));let e1=vec2f(dot(p1,setup.shearX),dot(p1,setup.shearY));
    exactEdgeHit=gi_watertight_edge(e0,e1)==0.0&&newReplay.accepted&&!newReplay.unknown;
  }else if !depthProved{
    gi_hits[id.x].identity.x=2u;gi_hits[id.x].attributes.geometric.w=0.0;return;
  }
  if !exactEdgeHit&&!( !hasSharedEdge&&depthProved&&newReplay.accepted&&!newReplay.unknown ){
    // The actual raster's coverage/key/depth already owns the pixel. A
    // direct reconstruction may round to the opposite source triangle or across
    // a subpixel chamfer strip of the same solid owner. Require an outward
    // interval containing a projected edge of the target triangle.
    ${withWpo?"if replayWpo{gi_hits[id.x].identity.x=2u;return;}":""}
    var certEk=3u;
    if hasSharedEdge{
      for(var ek=0u;ek<3u;ek++){
        let ea=newPoints[ek];let eb=newPoints[(ek+1u)%3u];
        if (all(ea==edge[0])&&all(eb==edge[1]))||(all(ea==edge[1])&&all(eb==edge[0])){
          if seam_edge_contains_pixel(edge[0],edge[1],transform.objectToWorld,pixel){certEk=ek;}
          break;
        }
      }
    }else{
      for(var ek=0u;ek<3u;ek++){
        if seam_edge_contains_pixel(newPoints[ek],newPoints[(ek+1u)%3u],transform.objectToWorld,pixel){
          certEk=ek;break;
        }
      }
    }
    if certEk>=3u{gi_hits[id.x].identity.x=2u;gi_hits[id.x].attributes.geometric.w=0.0;return;}
    var wp:array<vec3f,3>;var clip:array<vec4f,3>;
    for(var k=0u;k<3u;k++){
      wp[k]=gi_attr_affine(transform.objectToWorld,newPoints[k],1.0);clip[k]=seam_raster.vp*vec4f(wp[k],1.0);
      if !(clip[k].w>0.0){gi_hits[id.x].identity.x=2u;return;}
    }
    var baryWeights=vec3f(0.0);
    var haveUnclamped=false;
    let interpolation=winner_interpolate(winner_build_coefficients(clip[0],clip[1],clip[2]),vec2f(pixel)+0.5,vec2f(seam_raster.dims.xy));
    if (interpolation.flags&WINNER_VALUE_VALID)!=0u{
      var negOk=true;
      for(var k=0u;k<3u;k++){
        if interpolation.weights[k]<0.0&&!seam_edge_contains_pixel(newPoints[(k+1u)%3u],newPoints[(k+2u)%3u],transform.objectToWorld,pixel){
          negOk=false;
        }
      }
      if negOk{
        let candPoint=wp[0]*interpolation.weights.x+wp[1]*interpolation.weights.y+wp[2]*interpolation.weights.z;
        let candT=dot(candPoint-ray.originNear.xyz,ray.directionFar.xyz);
        if gi_leaf_finite(candT)&&candT>=ray.originNear.w&&candT<=ray.directionFar.w{
          baryWeights=interpolation.weights;
          haveUnclamped=true;
        }
      }
    }
    if !haveUnclamped{
      let eb=(certEk+1u)%3u;
      let edgeVec=wp[eb]-wp[certEk];
      let rel=wp[certEk]-ray.originNear.xyz;
      let rdWorld=ray.directionFar.xyz;
      let ee=dot(edgeVec,edgeVec);
      let ed=dot(edgeVec,rdWorld);
      let denom=max(ee-ed*ed,0.0);
      let u=select(0.5,clamp((dot(rel,rdWorld)*ed-dot(rel,edgeVec))/denom,0.0,1.0),denom>1.0e-18);
      baryWeights[certEk]=1.0-u;
      baryWeights[eb]=u;
    }
    let actualPoint=wp[0]*baryWeights.x+wp[1]*baryWeights.y+wp[2]*baryWeights.z;
    let t=dot(actualPoint-ray.originNear.xyz,ray.directionFar.xyz);
    if !gi_leaf_finite(t)||t<ray.originNear.w||t>ray.directionFar.w{gi_hits[id.x].identity.x=2u;return;}
    newReplay=GiWatertightHit(true,false,oldReplay.front,t,baryWeights.yz);
  }
  // The raster's current source winner owns primary attributes. Exact
  // watertight edge remains preferred; representation-overlap fallback
  // uses the same true projected winner source.
  if depthProved{hit.work.w|=0x80000000u;}
  row=targetRow;
  at=targetAt;
  gi_leaf_bank=targetBank;
  gi_leaf_format_word=targetAt+24u;
  base=targetBase;
  meshlet=targetMeshlet;
  format=targetFormat;
  primitive=wanted;
  hit.geometry.z=gi_leaf_word(targetSrcPrimBase+wanted);
  hit.geometry.w=wantedCluster;
  hit.uvUnknown.w=bitcast<f32>((targetRow<<7u)|wanted);
  hit.surface=vec4f(newReplay.t,newReplay.barycentrics,f32(newReplay.front));
  gi_hits[id.x]=hit;
  } // distinct source primitive seam
  }
  `:""}
  let corners = gi_attr_tri_indices(gi_leaf_bank, (base + meshlet.triangle_byte_offset) >> 2u, primitive);
  let vertex = base + meshlet.vertex_byte_offset;
  let bary = hit.surface.yz;
  let weights = vec3f(1.0 - bary.x - bary.y, bary);

  ${materialDemand?`// A table entry is actual material-publisher proof, never a shading-bin guess.
  var demandProfile=0u;
  if hit.identity.z<arrayLength(&gi_attribute_demand)&&wantFullAttrs&&
      (hit.identity.w&${GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.AuthoredSourceHeight|GPU_INSTANCE_FLAGS.AuthoredSourceObjectPosition}u)==0u{
    let demand=gi_attribute_demand[hit.identity.z];
    if demand==1u||demand==2u||demand==3u{demandProfile=demand;}
  }
  var uv0_0=vec2f(0.0);var uv0_1=vec2f(0.0);var uv0_2=vec2f(0.0);
  if demandProfile==0u{
    uv0_0=frame_vertex_uv_v5(vertex,meshlet,format,corners.x,0u);
    uv0_1=frame_vertex_uv_v5(vertex,meshlet,format,corners.y,0u);
    uv0_2=frame_vertex_uv_v5(vertex,meshlet,format,corners.z,0u);
    let interpUv0=uv0_0*weights.x+uv0_1*weights.y+uv0_2*weights.z;
    gi_hits[id.x].uvUnknown.x=interpUv0.x;
    gi_hits[id.x].uvUnknown.y=interpUv0.y;
  }`:`let uv0_0 = frame_vertex_uv_v5(vertex, meshlet, format, corners.x, 0u);
  let uv0_1 = frame_vertex_uv_v5(vertex, meshlet, format, corners.y, 0u);
  let uv0_2 = frame_vertex_uv_v5(vertex, meshlet, format, corners.z, 0u);
  let interpUv0 = uv0_0 * weights.x + uv0_1 * weights.y + uv0_2 * weights.z;
  gi_hits[id.x].uvUnknown.x = interpUv0.x;
  gi_hits[id.x].uvUnknown.y = interpUv0.y;`}

  if (!wantFullAttrs) {
    gi_hits[id.x].attributes.geometric.w = 0.0;
    return;
  }

  let transform = gi_transforms[hit.identity.y];
  let rayDirection = ray.directionFar.xyz;
  let cone=bitcast<f32>(ray.rules.z);
  // A negative marker denotes a real point integral, not a camera footprint.
  let sourceCardCapture=(ray.rules.y&0x80000000u)!=0u&&(ray.rules.y&GI_RAY_SURFACE_SPAWN_BIT)==0u;
  let radius = select(select(clamp(cone * hit.surface.x, 0.0001, 0.25),0.0,cone<0.0),clamp(cone,0.0001,4.0),sourceCardCapture);
  let p0 = frame_vertex_position_v5(vertex, meshlet, format, corners.x);
  let p1 = frame_vertex_position_v5(vertex, meshlet, format, corners.y);
  let p2 = frame_vertex_position_v5(vertex, meshlet, format, corners.z);
  var first = gi_attr_affine(transform.objectToWorld, p1 - p0, 0.0);
  var second = gi_attr_affine(transform.objectToWorld, p2 - p0, 0.0);
  ${withWpo ? /* wgsl */ `
  if (hit.identity.w & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u && foliage_wind_is_active() {
    if hit.identity.y >= arrayLength(&gi_wpo_source_instances) {
      gi_hits[id.x].attributes.geometric.w = 0.0;
      return;
    }
    let source = gi_wpo_source_instances[hit.identity.y];
    let instance = WorldWpoInstance(source.current_affine_0, source.current_affine_1, source.current_affine_2,
      source.bounds_min.xyz, source.bounds_max.xyz, eengine_instance_wind_params_bits(source));
    let hasColor = (format.mask & 32u) != 0u;
    let w0 = world_wpo_vertex(p0, world_wpo_raw_normal(vertex, meshlet, format, corners.x),
      world_wpo_raw_color(vertex, meshlet, format, corners.x), hasColor, instance);
    let w1 = world_wpo_vertex(p1, world_wpo_raw_normal(vertex, meshlet, format, corners.y),
      world_wpo_raw_color(vertex, meshlet, format, corners.y), hasColor, instance);
    let w2 = world_wpo_vertex(p2, world_wpo_raw_normal(vertex, meshlet, format, corners.z),
      world_wpo_raw_color(vertex, meshlet, format, corners.z), hasColor, instance);
    first = w1 - w0;
    second = w2 - w0;
  }` : ""}
  let footprint = gi_hit_footprint(first, second, rayDirection, radius);
  var attributes: GiSceneAttributes;
  if (!footprint.valid) {
    gi_hits[id.x].attributes = attributes;
    return;
  }
  let crossProduct = normalize(cross(first, second));
  let backFacing = dot(crossProduct, rayDirection) > 0.0;
  let geometric = select(crossProduct, -crossProduct, backFacing);
  // A Core8/refraction candidate may not carry the trace's raw side bit yet.
  // The decoded original winding and actual world ray establish it here too.
  gi_hits[id.x].surface.w = f32(!backFacing);
  let objectNormal = frame_vertex_normal_v5(vertex, meshlet, format, corners.x) * weights.x +
    frame_vertex_normal_v5(vertex, meshlet, format, corners.y) * weights.y +
    frame_vertex_normal_v5(vertex, meshlet, format, corners.z) * weights.z;
  let inverse = transform.worldToObject;
  let rawNormal = vec3f(
    dot(vec3f(inverse[0], inverse[1], inverse[2]), objectNormal),
    dot(vec3f(inverse[4], inverse[5], inverse[6]), objectNormal),
    dot(vec3f(inverse[8], inverse[9], inverse[10]), objectNormal)
  );
  var normal = geometric;
  if (dot(rawNormal, rawNormal) > 1.0e-20) {
    normal = normalize(select(rawNormal, -rawNormal, dot(rawNormal, geometric) < 0.0));
  }
  // Minimal contract still computes the original precise footprint qualification,
  // authored winding, geometric/shading normals and real outgoing direction.
  // Only proven unused channels stay zero, and never carry a stale previous lane.
  ${materialDemand?`if demandProfile==1u{
    attributes.geometric=vec4f(geometric,select(1.0,2.0,bitcast<f32>(ray.rules.z)<0.0));
    attributes.normal=vec4f(normal,-rayDirection.x);
    attributes.uv1Center=vec4f(0.0,0.0,-rayDirection.yz);
    gi_hits[id.x].attributes=attributes;
    return;
  }`:""}
  var finalTangent: vec4f;
  if ((format.mask & 4u) != 0u) {
    let authored = frame_vertex_tangent_v5(vertex, meshlet, format, corners.x) * weights.x +
      frame_vertex_tangent_v5(vertex, meshlet, format, corners.y) * weights.y +
      frame_vertex_tangent_v5(vertex, meshlet, format, corners.z) * weights.z;
    let worldTangent = gi_attr_affine(transform.objectToWorld, authored.xyz, 0.0);
    let orthogonal = worldTangent - normal * dot(normal, worldTangent);
    var tangent = normalize(cross(select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), abs(normal.z) > 0.9), normal));
    if (dot(orthogonal, orthogonal) > 1.0e-20) {
      tangent = normalize(orthogonal);
    }
    let determinant = dot(
      vec3f(inverse[0], inverse[1], inverse[2]),
      cross(vec3f(inverse[4], inverse[5], inverse[6]), vec3f(inverse[8], inverse[9], inverse[10]))
    );
    finalTangent = vec4f(tangent, select(-1.0, 1.0, authored.w * determinant >= 0.0));
  } else {
    let impUvSet = select(1u, 0u, (format.mask & 8u) != 0u);
    let tUv0 = frame_vertex_uv_v5(vertex, meshlet, format, corners.x, impUvSet);
    let tUv1 = frame_vertex_uv_v5(vertex, meshlet, format, corners.y, impUvSet);
    let tUv2 = frame_vertex_uv_v5(vertex, meshlet, format, corners.z, impUvSet);
    finalTangent = frame_implicit_tangent_from_edges_v5(first, second, tUv1 - tUv0, tUv2 - tUv0, normal);
  }
  attributes.geometric = vec4f(geometric, select(1.0,2.0,bitcast<f32>(ray.rules.z)<0.0));
  attributes.normal = vec4f(normal, -rayDirection.x);
  attributes.tangent = finalTangent;
  ${materialDemand?`if demandProfile==2u{
    // Exact tangent for normal maps/anisotropy and actual directed closure;
    // the publisher proved no sampled color/UV/footprint channels are consumed.
    attributes.uv1Center=vec4f(0.0,0.0,-rayDirection.yz);
    gi_hits[id.x].attributes=attributes;
    return;
  }`:""}
  let c0=frame_vertex_color_v5(vertex,meshlet,format,corners.x);
  let c1=frame_vertex_color_v5(vertex,meshlet,format,corners.y);
  let c2=frame_vertex_color_v5(vertex,meshlet,format,corners.z);
  attributes.color = c0 * weights.x + c1 * weights.y + c2 * weights.z;
  ${materialDemand?`if demandProfile==3u{
    // Actual vertex-color-only source still owns its full interpolated RGB/A,
    // exact tangent, normals and directed hit; no UV/gradient product owed.
    attributes.uv1Center=vec4f(0.0,0.0,-rayDirection.yz);
    gi_hits[id.x].attributes=attributes;
    return;
  }`:""}
  var neighbors = footprint.barycentricNeighbors;
  ${sourceHeightContext?`let pointHeight=cone<0.0&&(hit.identity.w&GI_SOURCE_HEIGHT_FLAG)!=0u;
  var pointHeightInvalid=false;
  if pointHeight {let jac=gi_hit_point_jacobian(first,second);if !jac.valid{pointHeightInvalid=true;}else{neighbors=jac.barycentricNeighbors;}}`:""}
  let d0_0 = uv0_1 - uv0_0;
  let d1_0 = uv0_2 - uv0_0;
  attributes.uv0Footprint = vec4f(d0_0 * neighbors.x + d1_0 * neighbors.y, d0_0 * neighbors.z + d1_0 * neighbors.w);
  if((hit.identity.w & ${GPU_INSTANCE_FLAGS.AuthoredSourceObjectPosition}u)!=0u){
    // Exact local triangle position. The private source route is qualified to
    // have no world UV1 consumer; it does not expand the ordinary hit record.
    let local=p0*weights.x+p1*weights.y+p2*weights.z;
    attributes.uv1Center=vec4f(local.xy,-rayDirection.yz);
    attributes.uv1Footprint=vec4f(local.z,0.0,0.0,1.0);
  }else{
    let uv1_0 = frame_vertex_uv_v5(vertex, meshlet, format, corners.x, 1u);
    let uv1_1 = frame_vertex_uv_v5(vertex, meshlet, format, corners.y, 1u);
    let uv1_2 = frame_vertex_uv_v5(vertex, meshlet, format, corners.z, 1u);
    let d0_1 = uv1_1 - uv1_0;
    let d1_1 = uv1_2 - uv1_0;
    attributes.uv1Center = vec4f(uv1_0 + d0_1 * bary.x + d1_1 * bary.y, -rayDirection.yz);
    attributes.uv1Footprint = vec4f(d0_1 * neighbors.x + d1_1 * neighbors.y, d0_1 * neighbors.z + d1_1 * neighbors.w);
  }
  ${sourceHeightContext?`if pointHeightInvalid {attributes.geometric.w=0.0;}`:""}
  gi_hits[id.x].attributes = attributes;
  ${sourceHeightContext ? `
  if((hit.identity.w & GI_SOURCE_HEIGHT_FLAG)!=0u && !pointHeightInvalid) {
    if pointHeight{
      gi_write_source_height(logicalCount,id.x,gi_source_height_point_context(first,second,p0,p1,p2,c0,c1,c2,
        bary,neighbors,normal,transform.objectToWorld,footprint.valid));
    }else{
      gi_write_source_height(logicalCount,id.x,gi_source_height_context(first,second,p0,p1,p2,c0,c1,c2,
        bary,neighbors,normal,transform.objectToWorld,footprint.valid));
    }
  }
  ` : ""}
}
`;
}

/** Selected MASK material coverage uses the canonical full attribute decoder. */
export function giCwbvh8SelectedCoverageAttributesWgsl(bankCount:number,withWpo:boolean):string{
 // One compact coverage hit per selected original ray. Do not decode a
 // rounded stale lane, and never confuse compact material index with the ray.
 return giCwbvh8ResolveAttributesWgsl(bankCount,{
  bindings:`@group(0) @binding(6) var<storage,read> gi_rays:array<GiSceneRay>;
@group(0) @binding(8) var<storage,read> gi_selected:array<u32>;`,
  load:`if id.x>=arrayLength(&gi_hits){return;}
if arrayLength(&gi_selected)<${GI_SELECTED_EVENT_HEADER_WORDS}u||id.x>=gi_selected[3]||id.x+${GI_SELECTED_EVENT_HEADER_WORDS}u>=arrayLength(&gi_selected){gi_hits[id.x].identity.x=0u;return;}
let rayIdx=gi_selected[id.x+${GI_SELECTED_EVENT_HEADER_WORDS}u];
if rayIdx>=arrayLength(&gi_rays){gi_hits[id.x].identity.x=2u;return;}
var hit=gi_hits[id.x];let ray=gi_rays[rayIdx];`
 },withWpo);
}

/** Same production packed geometry decoder, converted into a local material
 * value. This is not another geometry model: all source/footprint/WPO checks
 * are inherited from the exact resolver. Only global hit/height traffic is
 * eliminated. Geometry bindings use the fourth bind group. */
export function giCwbvh8LocalMaterialAttributesWgsl(bankCount:number,withWpo:boolean,sourceHeight:boolean,demand:0|2|3):string {
  let code=giCwbvh8ResolveAttributesWgsl(bankCount,{bindings:"",load:"var hit=gi_hit_fact_full(fact);var heightContext:GiSceneHit;"},withWpo,sourceHeight,false,demand!==0);
  code=code.replace(GI_SCENE_RAY_WGSL,"");
  if(sourceHeight)code=code.replace(GI_SOURCE_HEIGHT_PACKED_WRITE_WGSL,"");
  code=code.replace("@group(0) @binding(7) var<storage, read_write> gi_hits: array<GiSceneHit>;","");
  if(demand!==0){
    code=code.replace("@group(0) @binding(8) var<storage,read> gi_attribute_demand:array<u32>;","");
    const begin=code.indexOf("  var demandProfile=0u;");const end=code.indexOf("  var uv0_0=",begin);
    if(begin<0||end<0)throw new Error("Local exact attribute demand source no longer matches producer");
    const protectedFlags=GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.AuthoredSourceHeight|GPU_INSTANCE_FLAGS.AuthoredSourceObjectPosition;
    code=code.slice(0,begin)+`let demandProfile=select(0u,${demand}u,wantFullAttrs&&(hit.identity.w&${protectedFlags}u)==0u);\n`+code.slice(end);
  }
  const at=code.indexOf("@compute @workgroup_size(");
  if(at<0||code.indexOf("fn gi_cwbvh8_resolve_attributes",at)<0)throw new Error("Local exact geometry entry point unavailable");
  let body=code.slice(code.indexOf("{",code.indexOf("fn gi_cwbvh8_resolve_attributes",at))+1);
  const last=body.lastIndexOf("}");if(last<0)throw new Error("Local exact geometry body malformed");body=body.slice(0,last);
  if(sourceHeight){
    body=body.replace(/let logicalCount=arrayLength\(&gi_rays\);\s*if\(arrayLength\(&gi_hits\)<logicalCount\+\(logicalCount\+1u\)\/2u\)\{return;\}\s*\/\/ Inactive[^\n]*\s*gi_clear_source_height\(logicalCount,id.x\);/,"");
    body=body.replace(/gi_write_source_height\(logicalCount,id.x,(gi_source_height(?:_point)?_context\([\s\S]*?\))\);/g,"heightContext=$1;");
  }
  body=body.replace(/gi_hits\[id.x\]/g,"hit").replace(/\breturn\s*;/g,"return GiCompactResolvedHit(hit,heightContext);");
  if(/\b(?:gi_hits|gi_rays|logicalCount|id\.x|gi_write_source_height|gi_clear_source_height|gi_attribute_demand)\b/.test(body))throw new Error("Unconverted global exact attribute access in compact material resolver");
  return code.slice(0,at).replace(/@group\(0\)/g,"@group(3)")+`
struct GiCompactResolvedHit {hit:GiSceneHit,context:GiSceneHit}
fn gi_compact_resolve_hit(fact:GiSceneHitFact,ray:GiSceneRay)->GiCompactResolvedHit{${body}\nreturn GiCompactResolvedHit(hit,heightContext);\n}`;
}
/** Same authored raster seam proof, compact arena publication. No screen
 * depth becomes an exact hit except where the original source triangle
 * interval/edge witness admitted it. Subsequent Native route owns height. */
export function giCwbvh8CompactRasterReplayWgsl(bankCount:number,withWpo=false):string{
  const load=`let capacity=gi_compact_hit_capacity();if id.x>=capacity||id.x>=arrayLength(&gi_rays){return;}
  var hit=gi_hit_fact_full(gi_compact_fact_load(id.x,capacity));let ray=gi_rays[id.x];`;
  let code=giCwbvh8ResolveAttributesWgsl(bankCount,{bindings:"@group(0) @binding(6) var<storage,read> gi_rays:array<GiSceneRay>;",load},withWpo,false,true,false);
  code=code.replace("@group(0) @binding(7) var<storage, read_write> gi_hits: array<GiSceneHit>;",`@group(0) @binding(7) var<storage,read_write> gi_compact_seams:array<u32>;\n${giCompactFactArenaWgsl("gi_compact_seams",true)}`);
  const at=code.indexOf("var hit=gi_hit_fact_full(gi_compact_fact_load(id.x,capacity));");
  if(at<0)throw new Error("Compact raster replay lost original load boundary");
  let body=code.slice(at);const end=body.lastIndexOf("}");if(end<0)throw new Error("Compact raster replay malformed");body=body.slice(0,end);
  body=body.replace(/gi_hits\[id.x\]/g,"hit").replace(/\breturn\s*;/g,"gi_compact_fact_store(id.x,capacity,hit);return;");
  if(/\bgi_hits\b/.test(body))throw new Error("Unconverted compact raster replay storage access");
  return code.slice(0,at)+body+"\ngi_compact_fact_store(id.x,capacity,hit);\n}\n";
}
/**
 * Specialized short-range shadow traversal entry exposed by `Merged-CWBVH-8` for Card H2 (`V2-H2-Ultra`):
 * - `transmissive = false` (`GI_CWBVH8_SHADOW_OPAQUE_OMM_WGSL`): ultra-lean `OPAQUE | ALPHA_OMM` shadow
 *   hot kernel (`0` Fresnel/`exp()`/glass state VGPRs, `4.00 KiB` total LDS, `<= 56-60 VGPR`, `0 B` spill).
 * - `transmissive = true` (`GI_CWBVH8_SHADOW_TRACE_WGSL`): full dual-mode shadow kernel adding universal
 *   dual-interface Fresnel + Beer-Lambert RGB transmittance (`sigma_a`, `ior`) with entry/exit thickness tracking.
 * - Both read pre-resolved `sh_instance_cwbvh[ordinal]` in `O(1)` (`0` binary search) + LDS-cached `invDir`.
 */
export function giCwbvh8ShadowTraceWgsl(transmissive: boolean, withWpo = false, bankCount = 1): string {
  const ctxSlots = transmissive ? 11 : 8;
  const invSlotX = transmissive ? 8 : 4;
  const invSlotY = transmissive ? 9 : 5;
  const invSlotZ = transmissive ? 10 : 6;
  const fresnelHelper = transmissive
    ? /* wgsl */ `
fn sh_fresnel_transmittance(absCosTheta: f32, ior: f32) -> f32 {
  let eta = max(ior, 1.0);
  let r0 = (eta - 1.0) / (eta + 1.0);
  let f0 = r0 * r0;
  let om = 1.0 - clamp(absCosTheta, 0.0, 1.0);
  let om2 = om * om;
  let f = f0 + (1.0 - f0) * (om2 * om2 * om);
  return clamp(1.0 - f, 0.0, 1.0);
}
`
    : "";
  const glassInit = transmissive
    ? /* wgsl */ `
                wg_sh_ctx[4u * ${GI_CWBVH8_WORKGROUP}u + lid] = bitcast<u32>(-1.0);
                wg_sh_ctx[5u * ${GI_CWBVH8_WORKGROUP}u + lid] = bitcast<u32>(-1.0);
                wg_sh_ctx[6u * ${GI_CWBVH8_WORKGROUP}u + lid] = pack2x16float(vec2f(1.0, 1.0));`
    : "";
  const glassHitTrack = transmissive
    ? /* wgsl */ `
        let nLocal = normalize(cross(v1 - v0, v2 - v0));
        let cosInc = abs(dot(nLocal, normalize(${withWpo ? "hitDirection" : "localDir"})));
        sh_hits[id.x].transmittanceDist.w = min(sh_hits[id.x].transmittanceDist.w, h.x);
        sh_hits[id.x].statusHit.x |= ${GI_CWBVH8_SHADOW_TRANSMISSIVE}u;
        var glassEnterT = bitcast<f32>(wg_sh_ctx[4u * ${GI_CWBVH8_WORKGROUP}u + lid]);
        var glassExitT = bitcast<f32>(wg_sh_ctx[5u * ${GI_CWBVH8_WORKGROUP}u + lid]);
        var gCos = unpack2x16float(wg_sh_ctx[6u * ${GI_CWBVH8_WORKGROUP}u + lid]);
        if (glassEnterT < 0.0 || h.x < glassEnterT) {
          if (glassEnterT >= 0.0 && (glassExitT < 0.0 || glassEnterT > glassExitT)) {
            glassExitT = glassEnterT;
            gCos.y = gCos.x;
          }
          glassEnterT = h.x;
          gCos.x = cosInc;
        } else if (glassExitT < 0.0 || h.x > glassExitT) {
          glassExitT = h.x;
          gCos.y = cosInc;
        }
        wg_sh_ctx[4u * ${GI_CWBVH8_WORKGROUP}u + lid] = bitcast<u32>(glassEnterT);
        wg_sh_ctx[5u * ${GI_CWBVH8_WORKGROUP}u + lid] = bitcast<u32>(glassExitT);
        wg_sh_ctx[6u * ${GI_CWBVH8_WORKGROUP}u + lid] = pack2x16float(gCos);`
    : "";
  const glassExitBlock = transmissive
    ? /* wgsl */ `
      let instPacked = wg_sh_ctx[3u * ${GI_CWBVH8_WORKGROUP}u + lid];
      let ordinal = instPacked & 0x0fffffffu;
      let instClassMask = (instPacked >> 28u) & 7u;
      let glassEnterT = bitcast<f32>(wg_sh_ctx[4u * ${GI_CWBVH8_WORKGROUP}u + lid]);
      if (instClassMask == ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u && glassEnterT >= 0.0) {
        let glassExitT = bitcast<f32>(wg_sh_ctx[5u * ${GI_CWBVH8_WORKGROUP}u + lid]);
        let gCos = unpack2x16float(wg_sh_ctx[6u * ${GI_CWBVH8_WORKGROUP}u + lid]);
        let matSlot = sh_instances[ordinal].material_handle;
        var optSigmaIor = vec4f(0.0, 0.0, 0.0, 1.5);
        var rawSlab = 0.01;
        var trWeight = 0.0;
        var surfAlbedo = vec3f(1.0);
        if (matSlot < arrayLength(&sh_optics)) {
          let optRec = sh_optics[matSlot];
          optSigmaIor = optRec.sigmaAIor;
          rawSlab = max(bitcast<f32>(optRec.optMeta.x), 0.0);
          trWeight = clamp(bitcast<f32>(optRec.optMeta.w), 0.0, 1.0);
          surfAlbedo = unpack4x8unorm(optRec.surfaceMeta.x).rgb;
        }
        let tF0 = sh_fresnel_transmittance(gCos.x, optSigmaIor.w);
        let tF1 = sh_fresnel_transmittance(select(gCos.x, gCos.y, glassExitT > glassEnterT), optSigmaIor.w);
        var atten = vec3f(1.0);
        if (trWeight <= 1.0e-4) {
          let minSlab = max(rawSlab, 0.001);
          let slabDist = select(minSlab, max(glassExitT - glassEnterT, minSlab), glassExitT > glassEnterT);
          let beer = exp(-max(optSigmaIor.rgb, vec3f(0.0)) * slabDist);
          atten = beer * (tF0 * tF1);
        } else if (rawSlab <= 1.0e-5) {
          let f1 = clamp(1.0 - tF0, 0.0, 1.0);
          let tSheet = (1.0 - f1) / max(1.0 + f1, 1.0e-4);
          atten = surfAlbedo * (trWeight * tSheet);
        } else {
          let slabDist = select(rawSlab, max(glassExitT - glassEnterT, rawSlab * 0.25), glassExitT > glassEnterT);
          let beer = exp(-max(optSigmaIor.rgb, vec3f(0.0)) * slabDist);
          // 2-interface transmission weight trWeight^2 matches Principled BSDF (entry trWeight * exit trWeight).
          atten = surfAlbedo * beer * (tF0 * tF1 * trWeight * trWeight);
        }
        let nextT = sh_hits[id.x].transmittanceDist.xyz * atten;
        if (max(nextT.r, max(nextT.g, nextT.b)) <= 1.0e-4) {
          sh_hits[id.x].transmittanceDist = vec4f(0.0, 0.0, 0.0, sh_hits[id.x].transmittanceDist.w);
          sh_hits[id.x].statusHit.x |= ${GI_CWBVH8_SHADOW_OCCLUDED}u;
          sh_hits[id.x].statusHit.y = ordinal;
          break;
        }
        sh_hits[id.x].transmittanceDist = vec4f(nextT, sh_hits[id.x].transmittanceDist.w);
      }`
    : "";

  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
${GI_CWBVH8_STRUCTS_WGSL}
${GI_CWBVH8_BOX_HELPERS_WGSL}

struct GiCwbvh8ShadowRay {
  originTMin: vec4f,      // xyz = world origin, w = t_min
  dirDist: vec4f,         // xyz = unit ray direction, w = light distance (m)
  normalEndBias: vec4f,   // xyz = receiver geometric normal N_g, w = ray_end_bias (m)
  maskBackBias: vec4u,    // x = instance mask (OPAQUE|ALPHA_OMM|TRANSPARENT_TINT), y = bitcast<u32>(backfaceBiasM), z = flags, w = unused
}

struct GiCwbvh8ShadowHit {
  transmittanceDist: vec4f, // rgb = RGB shadow transmittance [0..1], w = nearest blocker distance (m)
  statusHit: vec4u,         // x = status flags, y = blocker instance, z = blocker primitive, w = tests
}

struct GiCwbvh8ShadowOptics {
  sigmaAIor: vec4f,   // rgb = Beer absorption sigma_a (1/m), w = refractive index IOR
  optMeta: vec4u,     // minSlabThickness, legacy reserved word, dispersion, transmission (no material OMM lookup)
  surfaceMeta: vec4u, // x = pack4x8unorm(vec4f(albedo, 1.0)), y = pack_rgb9e5(emissive), z = 0u, w = 0u
}

@group(0) @binding(0) var<storage, read> sh_cwbvh8_nodes: array<GiCwbvh8Node>;
@group(0) @binding(1) var<storage, read> sh_cwbvh8_leaves: array<GiCwbvh8Leaf>;
${giSplitResidentBanksWgsl(0, 2, 17, bankCount, "sh_v5")}
@group(0) @binding(3) var<storage, read> sh_instance_cwbvh: array<vec4u>;
@group(0) @binding(4) var<storage, read> sh_instances: array<EEngineInstanceRecord>;
@group(0) @binding(5) var<storage, read> sh_transforms: array<GeometryQueryInstance>;
@group(0) @binding(6) var<storage, read> sh_top: array<GiTopNode>;
@group(0) @binding(7) var<storage, read> sh_rays: array<GiCwbvh8ShadowRay>;
@group(0) @binding(8) var<storage, read_write> sh_hits: array<GiCwbvh8ShadowHit>;
@group(0) @binding(9) var<storage, read> sh_omm_words: array<u32>;
@group(0) @binding(10) var<storage, read> sh_optics: array<GiCwbvh8ShadowOptics>;
@group(0) @binding(11) var<uniform> sh_limits: vec4u;
@group(0) @binding(12) var<storage, read> sh_cluster_dir: array<u32>;

fn sh_meta_word(word: u32) -> u32 {
  return sh_cluster_dir[word];
}
fn sh_meta_len() -> u32 {
  return arrayLength(&sh_cluster_dir);
}
${giV5ClusterDecodeHelpersWgsl(
  "sh_v5",
  "sh_v5_bank_word",
  "sh_v5_bank_len",
  "sh_meta_word",
  "sh_meta_len"
)}
${withWpo ? /* wgsl */ `
@group(0) @binding(13) var<uniform> sh_wpo_info: vec4u;
${worldWpoVertexWgsl(0,14,15,16)}
fn sh_wpo_word(at:u32)->u32{return sh_cluster_dir[sh_wpo_info.x+at];}
fn sh_wpo_word_count()->u32{return sh_wpo_info.y;}
${worldWpoAuxReadWgsl("sh_wpo_word","sh_wpo_word_count")}
fn sh_wpo_instance(ord:u32)->WorldWpoInstance{
  let source=sh_instances[ord];
  return WorldWpoInstance(source.current_affine_0,source.current_affine_1,source.current_affine_2,
    source.bounds_min.xyz,source.bounds_max.xyz,eengine_instance_wind_params_bits(source));
}
fn sh_wpo_origin(ray:GiCwbvh8ShadowRay)->vec3f{
  return ray.originTMin.xyz+select(vec3f(0.0),-ray.normalEndBias.xyz*bitcast<f32>(ray.maskBackBias.y),
    dot(ray.dirDist.xyz,ray.normalEndBias.xyz)<0.0);
}
fn gi_leaf_finite(value:f32)->bool{return (bitcast<u32>(value)&0x7f800000u)!=0x7f800000u;}
${GI_WATERTIGHT_WGSL}
` : ""}

${swOmmEvalTriN3ForBufferWgsl("sh_omm_words", "sh_omm_eval_n3")}

// 2.00 KiB transposed LDS short stack: 64 lanes x 8 entries x 4 B = 2,048 B.
var<workgroup> wg_sh_stack: array<u32, ${GI_CWBVH8_WORKGROUP * GI_CWBVH8_SHADOW_LDS_STACK_DEPTH}>;
// Transposed cold shadow context (${ctxSlots} u32/lane): spills TLAS, cached invDir${transmissive ? " & glass state" : ""} out of hot BLAS VGPRs.
var<workgroup> wg_sh_ctx: array<u32, ${GI_CWBVH8_WORKGROUP * ctxSlots}>;
${fresnelHelper}
fn sh_top_span(origin: vec3f, dir: vec3f, interval: vec2f, index: u32) -> vec2f {
  if (sh_top[index].occupied == 0u) {
    return vec2f(1.0, 0.0);
  }
  return gi_cwbvh8_conservative_box(origin, dir, sh_top[index].low, sh_top[index].high, interval);
}

fn sh_tlas_ascend(lid: u32) -> bool {
  var tlasNode = wg_sh_ctx[lid];
  var tlasBitstack = wg_sh_ctx[${GI_CWBVH8_WORKGROUP}u + lid];
  if (tlasBitstack == 0u) {
    return false;
  }
  let tz = countTrailingZeros(tlasBitstack);
  tlasNode = (tlasNode >> tz) ^ 1u;
  tlasBitstack = (tlasBitstack >> tz) ^ 1u;
  wg_sh_ctx[lid] = tlasNode;
  wg_sh_ctx[${GI_CWBVH8_WORKGROUP}u + lid] = tlasBitstack;
  return true;
}

// Conservative Möller-Trumbore triangle intersection for shadow rays (0 persistent setup VGPRs,
// -1e-6 barycentric overlap prevents shared-edge light leaks). Returns (t, u, v, hitFlag > 0.5).
fn sh_intersect_tri(
  v0: vec3f,
  v1: vec3f,
  v2: vec3f,
  ro: vec3f,
  rd: vec3f,
  tMin: f32,
  tMax: f32
) -> vec4f {
  let e1 = v1 - v0;
  let e2 = v2 - v0;
  let pvec = cross(rd, e2);
  let det = dot(e1, pvec);
  if (abs(det) <= 1.0e-12) {
    return vec4f(0.0);
  }
  let invDet = 1.0 / det;
  let tvec = ro - v0;
  let u = dot(tvec, pvec) * invDet;
  if (u < -1.0e-6 || u > 1.0 + 1.0e-6) {
    return vec4f(0.0);
  }
  let qvec = cross(tvec, e1);
  let v = dot(rd, qvec) * invDet;
  if (v < -1.0e-6 || u + v > 1.0 + 1.0e-6) {
    return vec4f(0.0);
  }
  let t = dot(e2, qvec) * invDet;
  if (t < tMin || t > tMax) {
    return vec4f(0.0);
  }
  return vec4f(t, clamp(u, 0.0, 1.0), clamp(v, 0.0, 1.0), 1.0);
}

@compute @workgroup_size(${GI_CWBVH8_WORKGROUP})
fn gi_cwbvh8_shadow_trace(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (id.x >= arrayLength(&sh_rays) || id.x >= arrayLength(&sh_hits)) {
    return;
  }
  {
    let rayOrigTMin = sh_rays[id.x].originTMin;
    let rayDirDist = sh_rays[id.x].dirDist;
    let rayNormEnd = sh_rays[id.x].normalEndBias;
    let tMin0 = max(rayOrigTMin.w, 0.0);
    let tMax0 = max(tMin0, rayDirDist.w - max(rayNormEnd.w, 0.0));
    if (sh_limits.w == 0u) {
      sh_hits[id.x] = GiCwbvh8ShadowHit(
        vec4f(1.0, 1.0, 1.0, tMax0),
        vec4u(${GI_CWBVH8_SHADOW_UNKNOWN}u, 0xffffffffu, 0xffffffffu, 0u)
      );
      return;
    }
    if (!gi_cwbvh8_finite(tMax0) || tMax0 <= tMin0 || all(rayDirDist.xyz == vec3f(0.0))) {
      sh_hits[id.x] = GiCwbvh8ShadowHit(vec4f(1.0, 1.0, 1.0, tMax0), vec4u(${GI_CWBVH8_SHADOW_CLEAR}u, 0u, 0u, 0u));
      return;
    }
    sh_hits[id.x] = GiCwbvh8ShadowHit(
      vec4f(1.0, 1.0, 1.0, tMax0),
      vec4u(${GI_CWBVH8_SHADOW_CLEAR}u, 0xffffffffu, 0xffffffffu, 0u)
    );
    let backBiasM = bitcast<f32>(sh_rays[id.x].maskBackBias.y);
    let origin0 = rayOrigTMin.xyz + select(vec3f(0.0), -rayNormEnd.xyz * backBiasM, dot(rayDirDist.xyz, rayNormEnd.xyz) < 0.0);
    let rootSpan = sh_top_span(origin0, rayDirDist.xyz, vec2f(tMin0, tMax0), 1u);
    if (rootSpan.x > rootSpan.y) {
      return;
    }
  }

  wg_sh_ctx[lid] = 1u;
  wg_sh_ctx[${GI_CWBVH8_WORKGROUP}u + lid] = 0u;
  wg_sh_ctx[2u * ${GI_CWBVH8_WORKGROUP}u + lid] = 0u;
  wg_sh_ctx[7u * ${GI_CWBVH8_WORKGROUP}u + lid] = 0u;

  // Flat single-loop TLAS + Ylitie 2017 dual-group BLAS state machine (0 binary search, LDS-cached invDir).
  var missingGeometryT=3.0e38;
  var inBlas = false;
  var localOrigin = vec3f(0.0);
  var localDir = vec3f(0.0);
  var bBounds = vec2f(0.0);
  var nodeGroup = 0u;
  var triGroup = 0u;
  var outerTriGroup = 0u;
  var outerSp = 0u;
  var sp = 0u;
  var blasSteps = 0u;
  var runLoop = true;

  while (runLoop) {
    if (!inBlas) {
      let topLimit = clamp(sh_limits.w * 2u, 128u, 1024u);
      let topSteps = wg_sh_ctx[2u * ${GI_CWBVH8_WORKGROUP}u + lid];
      if (topSteps >= topLimit) {
        sh_hits[id.x].statusHit.x |= ${GI_CWBVH8_SHADOW_UNKNOWN}u;
        break;
      }
      wg_sh_ctx[2u * ${GI_CWBVH8_WORKGROUP}u + lid] = topSteps + 1u;

      let rayOrigTMin = sh_rays[id.x].originTMin;
      let rayDirDist = sh_rays[id.x].dirDist;
      let rayNormEnd = sh_rays[id.x].normalEndBias;
      let rayMaskBack = sh_rays[id.x].maskBackBias;
      let rayDir = rayDirDist.xyz;
      let tMin = max(rayOrigTMin.w, 0.0);
      let tMax = max(tMin, rayDirDist.w - max(rayNormEnd.w, 0.0));
      let origin = rayOrigTMin.xyz + select(vec3f(0.0), -rayNormEnd.xyz * bitcast<f32>(rayMaskBack.y), dot(rayDir, rayNormEnd.xyz) < 0.0);

      let tlasNode = wg_sh_ctx[lid];
      var descend = false;
      if (sh_top[tlasNode].occupied != 0u) {
        if (tlasNode >= sh_limits.w) {
          let ordinal = sh_top[tlasNode].instance;
          let srcFlags = sh_instances[ordinal].flags;
          let isTransparent = (srcFlags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u;
          let isAlpha = (srcFlags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u;
          let instClassMask = select(
            select(${GI_CWBVH8_MASK_OPAQUE}u, ${GI_CWBVH8_MASK_ALPHA_OMM}u, isAlpha),
            ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u,
            isTransparent
          );
          let effMask = ${transmissive ? "rayMaskBack.x" : `(rayMaskBack.x & (${GI_CWBVH8_MASK_OPAQUE}u | ${GI_CWBVH8_MASK_ALPHA_OMM}u))`};
          if ((srcFlags & ${GPU_INSTANCE_FLAGS.Active}u) != 0u && (effMask & instClassMask) != 0u) {
            let worldBox = gi_cwbvh8_conservative_box(origin, rayDir, sh_top[tlasNode].low, sh_top[tlasNode].high, vec2f(tMin, tMax));
            if (worldBox.x <= worldBox.y) {
              let rootNode = sh_instance_cwbvh[ordinal].x;
              let trFlags = sh_transforms[ordinal].shardGenerationMaskFlags;
              let trValid = trFlags[2] != 0u && (trFlags[3] & 0x80000000u) == 0u;
              if (rootNode == 0xffffffffu || !trValid) {
                sh_hits[id.x].statusHit.x |= ${GI_CWBVH8_SHADOW_UNKNOWN}u;
              } else if (rootNode < 0xfffffffeu) {
                let m0 = vec4f(sh_transforms[ordinal].worldToObject[0], sh_transforms[ordinal].worldToObject[1], sh_transforms[ordinal].worldToObject[2], sh_transforms[ordinal].worldToObject[3]);
                let m1 = vec4f(sh_transforms[ordinal].worldToObject[4], sh_transforms[ordinal].worldToObject[5], sh_transforms[ordinal].worldToObject[6], sh_transforms[ordinal].worldToObject[7]);
                let m2 = vec4f(sh_transforms[ordinal].worldToObject[8], sh_transforms[ordinal].worldToObject[9], sh_transforms[ordinal].worldToObject[10], sh_transforms[ordinal].worldToObject[11]);
                localOrigin = vec3f(m0.x, m0.y, m0.z) * origin.x + vec3f(m1.x, m1.y, m1.z) * origin.y + vec3f(m2.x, m2.y, m2.z) * origin.z + vec3f(m0.w, m1.w, m2.w);
                localDir = vec3f(m0.x, m0.y, m0.z) * rayDir.x + vec3f(m1.x, m1.y, m1.z) * rayDir.y + vec3f(m2.x, m2.y, m2.z) * rayDir.z;
                bBounds = worldBox;
                wg_sh_ctx[3u * ${GI_CWBVH8_WORKGROUP}u + lid] = (ordinal & 0x0fffffffu) | (instClassMask << 28u);${glassInit}
                let safeDir = select(
                  localDir,
                  select(vec3f(1.0e-18), vec3f(-1.0e-18), localDir < vec3f(0.0)),
                  abs(localDir) < vec3f(1.0e-18)
                );
                let cachedInvDir = vec3f(1.0) / safeDir;
                wg_sh_ctx[${invSlotX}u * ${GI_CWBVH8_WORKGROUP}u + lid] = bitcast<u32>(cachedInvDir.x);
                wg_sh_ctx[${invSlotY}u * ${GI_CWBVH8_WORKGROUP}u + lid] = bitcast<u32>(cachedInvDir.y);
                wg_sh_ctx[${invSlotZ}u * ${GI_CWBVH8_WORKGROUP}u + lid] = bitcast<u32>(cachedInvDir.z);
                nodeGroup = (rootNode & 0x00ffffffu) | (1u << 24u);
                triGroup = 0u;
                outerTriGroup = 0u;
                outerSp = 0u;
                sp = 0u;
                blasSteps = 0u;
                inBlas = true;
                descend = true;
              }
            }
          }
        } else {
          let li = tlasNode * 2u;
          let ri = li + 1u;
          let ls = sh_top_span(origin, rayDir, vec2f(tMin, tMax), li);
          let rs = sh_top_span(origin, rayDir, vec2f(tMin, tMax), ri);
          let hl = ls.x <= ls.y;
          let hr = rs.x <= rs.y;
          if (hl && hr) {
            wg_sh_ctx[${GI_CWBVH8_WORKGROUP}u + lid] = (wg_sh_ctx[${GI_CWBVH8_WORKGROUP}u + lid] << 1u) | 1u;
            wg_sh_ctx[lid] = select(ri, li, ls.x <= rs.x);
            descend = true;
          } else if (hl || hr) {
            wg_sh_ctx[${GI_CWBVH8_WORKGROUP}u + lid] = wg_sh_ctx[${GI_CWBVH8_WORKGROUP}u + lid] << 1u;
            wg_sh_ctx[lid] = select(ri, li, hl);
            descend = true;
          }
        }
      }
      if (!descend) {
        runLoop = sh_tlas_ascend(lid);
      }
    } else if (triGroup >= 0x01000000u) {
      let shLeafBase = triGroup & 0x00ffffffu;
      let lMask = triGroup >> 24u;
      let lb = countTrailingZeros(lMask);
      triGroup = shLeafBase | ((lMask & ~(1u << lb)) << 24u);

      let leaf = sh_cwbvh8_leaves[shLeafBase + lb];
      if(leaf.directoryBase==0x7ffffffdu){
        ${missingSubtreeSpanWgsl("sh_cwbvh8_leaves","bBounds",
          "gi_cwbvh8_conservative_box(localOrigin,localDir,missingLo,missingHi,bBounds)",
          withWpo?`let missingOrdinal=wg_sh_ctx[3u*${GI_CWBVH8_WORKGROUP}u+lid]&0x0fffffffu;
          if((sh_instances[missingOrdinal].flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active()){
            missingSpan=world_wpo_box_span(missingLo,missingHi,sh_wpo_instance(missingOrdinal),
              sh_wpo_origin(sh_rays[id.x]),sh_rays[id.x].dirDist.xyz,bBounds);
          }`:"")}
        if(missingSpan.x<=missingSpan.y){gi_note_missing_leaf(shLeafBase+lb);missingGeometryT=min(missingGeometryT,missingSpan.x);}
        continue;
      }
      if ((leaf.triCount & 0x80000000u) != 0u) {
        let subRoot = leaf.triCount & 0x00ffffffu;
        if (nodeGroup >= 0x01000000u) {
          if (sp < ${GI_CWBVH8_SHADOW_LDS_STACK_DEPTH}u) {
            wg_sh_stack[sp * ${GI_CWBVH8_WORKGROUP}u + lid] = nodeGroup;
            sp++;
            nodeGroup = 0u;
          } else {
            sh_hits[id.x].statusHit.x |= ${GI_CWBVH8_SHADOW_UNKNOWN}u;
          }
        }
        if (triGroup >= 0x01000000u) {
          outerTriGroup = triGroup;
          outerSp = sp;
          triGroup = 0u;
        }
        nodeGroup = subRoot | (1u << 24u);
        continue;
      }
      let instPacked = wg_sh_ctx[3u * ${GI_CWBVH8_WORKGROUP}u + lid];
      let ordinal = instPacked & 0x0fffffffu;
      let instClassMask = (instPacked >> 28u) & 7u;
      let isFullCluster = (leaf.triCount & 0x40000000u) != 0u;
      let clusterIdx = select((leaf.triCount >> 3u) & 0x03ffffffu, leaf.triCount & 0x3fffffffu, isFullCluster);
      let triCountInLeaf = select(leaf.triCount & 7u, leaf.firstTri & 0xffu, isFullCluster);
      if (triCountInLeaf == 0u) {
        continue;
      }
      let hdrAt = sh_limits.z + clusterIdx * 8u;
      let metaLen = arrayLength(&sh_cluster_dir);
      if (hdrAt >= metaLen || 8u > metaLen - hdrAt) {
        sh_hits[id.x].statusHit.x |= ${GI_CWBVH8_SHADOW_UNKNOWN}u;
        continue;
      }
      let hw1 = sh_cluster_dir[hdrAt + 1u];
      let cTriCnt = (sh_cluster_dir[hdrAt + 2u] >> 8u) & 0xffu;
      let isHot = (hw1 & 0x20000000u) != 0u;
      var tAt = 0u;
      var leafOk = (hw1 & 0x80000000u) != 0u && cTriCnt > 0u;
      if (leafOk && isHot) {
        let hotBase = sh_cluster_dir[hdrAt + 3u];
        let fTri = leaf.firstTri;
        let sLane =
          ((fTri >> 7u) & 1u) |
          ((fTri >> 14u) & 2u) |
          ((fTri >> 21u) & 4u) |
          ((fTri >> 28u) & 8u) |
          ((leaf.triCount >> 25u) & 16u);
        let subOff = select(sLane * 4u, 0u, isFullCluster);
        leafOk =
          subOff < cTriCnt &&
          triCountInLeaf <= cTriCnt - subOff &&
          hotBase <= metaLen &&
          cTriCnt * 9u <= metaLen - hotBase;
        tAt = hotBase + subOff * 9u;
      }
      if (!leafOk) {
        sh_hits[id.x].statusHit.x |= ${GI_CWBVH8_SHADOW_UNKNOWN}u;
        continue;
      }
      var triCountHit = 0u;
      var occluded = false;

      for (var ci = 0u; ci < triCountInLeaf; ci++) {
        let origLane = select((leaf.firstTri >> (ci * 8u)) & 127u, ci, isFullCluster);
        if (origLane >= cTriCnt) {
          sh_hits[id.x].statusHit.x |= ${GI_CWBVH8_SHADOW_UNKNOWN}u;
          continue;
        }
        var v0: vec3f;
        var v1: vec3f;
        var v2: vec3f;
        if (isHot) {
          v0 = vec3f(
            bitcast<f32>(sh_cluster_dir[tAt]),
            bitcast<f32>(sh_cluster_dir[tAt + 1u]),
            bitcast<f32>(sh_cluster_dir[tAt + 2u])
          );
          v1 = vec3f(
            bitcast<f32>(sh_cluster_dir[tAt + 3u]),
            bitcast<f32>(sh_cluster_dir[tAt + 4u]),
            bitcast<f32>(sh_cluster_dir[tAt + 5u])
          );
          v2 = vec3f(
            bitcast<f32>(sh_cluster_dir[tAt + 6u]),
            bitcast<f32>(sh_cluster_dir[tAt + 7u]),
            bitcast<f32>(sh_cluster_dir[tAt + 8u])
          );
          tAt += 9u;
        } else {
          let coldTri = sh_v5_load_cluster_tri(0u, sh_limits.z, clusterIdx, origLane);
          if (!coldTri.valid) {
            sh_hits[id.x].statusHit.x |= ${GI_CWBVH8_SHADOW_UNKNOWN}u;
            continue;
          }
          v0 = coldTri.v0;
          v1 = coldTri.v1;
          v2 = coldTri.v2;
        }
        ${withWpo ? /* wgsl */ `
        var h:vec4f;
        var hitDirection=localDir;
        if (sh_instances[ordinal].flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active(){
          let attrs=world_wpo_aux_triangle(leaf.directoryBase,leaf.row,origLane);
          if !attrs.valid{sh_hits[id.x].statusHit.x|=${GI_CWBVH8_SHADOW_UNKNOWN}u;continue;}
          let instance=sh_wpo_instance(ordinal);
          v0=world_wpo_vertex(v0,attrs.normal.x,attrs.color.x,attrs.hasColor,instance);
          v1=world_wpo_vertex(v1,attrs.normal.y,attrs.color.y,attrs.hasColor,instance);
          v2=world_wpo_vertex(v2,attrs.normal.z,attrs.color.z,attrs.hasColor,instance);
          hitDirection=sh_rays[id.x].dirDist.xyz;
          let exact=gi_watertight_intersect(v0,v1,v2,gi_watertight_setup(sh_wpo_origin(sh_rays[id.x]),hitDirection),bBounds.x,bBounds.y);
          if exact.unknown{sh_hits[id.x].statusHit.x|=${GI_CWBVH8_SHADOW_UNKNOWN}u;continue;}
          h=vec4f(exact.t,exact.barycentrics,f32(exact.accepted));
        }else{h=sh_intersect_tri(v0,v1,v2,localOrigin,localDir,bBounds.x,bBounds.y);}
        ` : "let h = sh_intersect_tri(v0, v1, v2, localOrigin, localDir, bBounds.x, bBounds.y);"}
        triCountHit++;
        if (h.w < 0.5) {
          continue;
        }
        let origTriIdx = sh_v5_cluster_orig_tri(0u, sh_limits.z, clusterIdx, origLane);
        if (origTriIdx == 0xffffffffu) {
          sh_hits[id.x].statusHit.x |= ${GI_CWBVH8_SHADOW_UNKNOWN}u;
          continue;
        }
        if (instClassMask == ${GI_CWBVH8_MASK_OPAQUE}u) {
          let prevDist = sh_hits[id.x].transmittanceDist.w;
          sh_hits[id.x].transmittanceDist = vec4f(0.0, 0.0, 0.0, min(prevDist, h.x));
          sh_hits[id.x].statusHit.x |= ${GI_CWBVH8_SHADOW_OCCLUDED}u;
          sh_hits[id.x].statusHit.y = ordinal;
          sh_hits[id.x].statusHit.z = origTriIdx;
          occluded = true;
          break;
        }
        if (instClassMask == ${GI_CWBVH8_MASK_ALPHA_OMM}u) {
          var ommState = SW_OMM_STATE_UNKNOWN_OPAQUE;
          var ommBase = 0xffffffffu;
          var ommTriBase = 0u;
          let ommWords = arrayLength(&sh_omm_words);
          if (ommWords >= 4u && sh_omm_words[0u] == 0x4f4d4d33u) {
            if (ordinal < min(sh_omm_words[1u], (ommWords - 2u) / 2u)) {
              ommBase = sh_omm_words[2u + ordinal * 2u];
              ommTriBase = sh_omm_words[3u + ordinal * 2u];
            }
          }
          if (ommWords >= 4u && ommBase <= ommWords - 4u && origTriIdx >= ommTriBase) {
            ommState = sh_omm_eval_n3(ommBase, origTriIdx - ommTriBase, h.y, h.z);
          }
          if (ommState == 0u) {
            continue;
          }
          if (ommState == 1u) {
            let prevDist = sh_hits[id.x].transmittanceDist.w;
            sh_hits[id.x].transmittanceDist = vec4f(0.0, 0.0, 0.0, min(prevDist, h.x));
            sh_hits[id.x].statusHit.x |= ${GI_CWBVH8_SHADOW_OCCLUDED}u;
            sh_hits[id.x].statusHit.y = ordinal;
            sh_hits[id.x].statusHit.z = origTriIdx;
            occluded = true;
            break;
          }
          sh_hits[id.x].statusHit.x |= ${GI_CWBVH8_SHADOW_ALPHA_FALLBACK}u;
          sh_hits[id.x].transmittanceDist.w = min(sh_hits[id.x].transmittanceDist.w, h.x);
          sh_hits[id.x].statusHit.y = ordinal;
          sh_hits[id.x].statusHit.z = origTriIdx;
          continue;
        }${glassHitTrack}
      }
      wg_sh_ctx[7u * ${GI_CWBVH8_WORKGROUP}u + lid] += triCountHit;
      if (occluded) {
        break;
      }
    } else if (nodeGroup >= 0x01000000u) {
      if (blasSteps >= sh_limits.y) {
        sh_hits[id.x].statusHit.x |= ${GI_CWBVH8_SHADOW_UNKNOWN}u;
        nodeGroup = 0u;
        sp = 0u;
        continue;
      }
      blasSteps++;

      let baseN = nodeGroup & 0x00ffffffu;
      let nMask = nodeGroup >> 24u;
      let nb = countTrailingZeros(nMask);
      let remN = nMask & ~(1u << nb);
      if (remN != 0u) {
        if (sp < ${GI_CWBVH8_SHADOW_LDS_STACK_DEPTH}u) {
          wg_sh_stack[sp * ${GI_CWBVH8_WORKGROUP}u + lid] = baseN | (remN << 24u);
          sp++;
        } else {
          sh_hits[id.x].statusHit.x |= ${GI_CWBVH8_SHADOW_UNKNOWN}u;
        }
      }
      let curNode = baseN + nb;
      nodeGroup = 0u;

      let invDir = vec3f(
        bitcast<f32>(wg_sh_ctx[${invSlotX}u * ${GI_CWBVH8_WORKGROUP}u + lid]),
        bitcast<f32>(wg_sh_ctx[${invSlotY}u * ${GI_CWBVH8_WORKGROUP}u + lid]),
        bitcast<f32>(wg_sh_ctx[${invSlotZ}u * ${GI_CWBVH8_WORKGROUP}u + lid])
      );
      let p_e = sh_cwbvh8_nodes[curNode].p_e_imask;
      let bm = sh_cwbvh8_nodes[curNode].base_meta;
      let p = bitcast<vec3f>(p_e.xyz);
      let scale = vec3f(
        bitcast<f32>((p_e.w & 0xffu) << 23u),
        bitcast<f32>(((p_e.w >> 8u) & 0xffu) << 23u),
        bitcast<f32>(((p_e.w >> 16u) & 0xffu) << 23u)
      );
      let adjO = (p - localOrigin) * invDir;
      let adjStep = scale * invDir;
      ${withWpo ? /* wgsl */ `
      let wpoOrdinal=wg_sh_ctx[3u*${GI_CWBVH8_WORKGROUP}u+lid]&0x0fffffffu;
      let nodeWpo=(sh_instances[wpoOrdinal].flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active();
      var wpoInstance:WorldWpoInstance;
      if nodeWpo{wpoInstance=sh_wpo_instance(wpoOrdinal);}
      ` : ""}
      var hitIntMask = 0u;
      var hitLeafMask = 0u;
      var bestBit = 0u;
      var bestT = 3.0e38;

      for (var half = 0u; half < 2u; half++) {
        let mw = select(bm.w, bm.z, half == 0u);
        if (mw == 0u) {
          continue;
        }
        let isLo4 = half == 0u;
        let qxLo = select(sh_cwbvh8_nodes[curNode].q_x.y, sh_cwbvh8_nodes[curNode].q_x.x, isLo4);
        let qxHi = select(sh_cwbvh8_nodes[curNode].q_x.w, sh_cwbvh8_nodes[curNode].q_x.z, isLo4);
        let qyLo = select(sh_cwbvh8_nodes[curNode].q_y.y, sh_cwbvh8_nodes[curNode].q_y.x, isLo4);
        let qyHi = select(sh_cwbvh8_nodes[curNode].q_y.w, sh_cwbvh8_nodes[curNode].q_y.z, isLo4);
        let qzLo = select(sh_cwbvh8_nodes[curNode].q_z.y, sh_cwbvh8_nodes[curNode].q_z.x, isLo4);
        let qzHi = select(sh_cwbvh8_nodes[curNode].q_z.w, sh_cwbvh8_nodes[curNode].q_z.z, isLo4);
        for (var j = 0u; j < 4u; j++) {
          let sh = j * 8u;
          let slotMeta = (mw >> sh) & 0xffu;
          if (slotMeta != 0u) {
            let tx0 = f32((qxLo >> sh) & 0xffu) * adjStep.x + adjO.x;
            let tx1 = f32((qxHi >> sh) & 0xffu) * adjStep.x + adjO.x;
            let ty0 = f32((qyLo >> sh) & 0xffu) * adjStep.y + adjO.y;
            let ty1 = f32((qyHi >> sh) & 0xffu) * adjStep.y + adjO.y;
            let tz0 = f32((qzLo >> sh) & 0xffu) * adjStep.z + adjO.z;
            let tz1 = f32((qzHi >> sh) & 0xffu) * adjStep.z + adjO.z;
            var tn = max(max(bBounds.x, min(tx0, tx1)), max(min(ty0, ty1), min(tz0, tz1)));
            var tf = min(min(bBounds.y, max(tx0, tx1)), min(max(ty0, ty1), max(tz0, tz1))) * 1.00000024;
            ${withWpo ? /* wgsl */ `
            if nodeWpo{
              let qlo=vec3f(f32((qxLo>>sh)&255u),f32((qyLo>>sh)&255u),f32((qzLo>>sh)&255u));
              let qhi=vec3f(f32((qxHi>>sh)&255u),f32((qyHi>>sh)&255u),f32((qzHi>>sh)&255u));
              let span=world_wpo_box_span(p+scale*qlo,p+scale*qhi,wpoInstance,
                sh_wpo_origin(sh_rays[id.x]),sh_rays[id.x].dirDist.xyz,bBounds);
              tn=span.x;tf=span.y;
            }` : ""}
            if (tn <= tf) {
              let off = slotMeta & 0x1fu;
              if ((slotMeta & ${GI_CWBVH8_META_INTERNAL_BIT}u) != 0u) {
                hitIntMask |= (1u << off);
                if (tn < bestT) {
                  bestT = tn;
                  bestBit = off;
                }
              } else {
                hitLeafMask |= (1u << off);
              }
            }
          }
        }
      }

      if (hitLeafMask != 0u) {
        triGroup = (bm.y & 0x00ffffffu) | (hitLeafMask << 24u);
      }
      if (hitIntMask != 0u) {
        let rem = hitIntMask & ~(1u << bestBit);
        if (rem != 0u) {
          if (sp < ${GI_CWBVH8_SHADOW_LDS_STACK_DEPTH}u) {
            wg_sh_stack[sp * ${GI_CWBVH8_WORKGROUP}u + lid] = (bm.x & 0x00ffffffu) | (rem << 24u);
            sp++;
          } else {
            sh_hits[id.x].statusHit.x |= ${GI_CWBVH8_SHADOW_UNKNOWN}u;
          }
        }
        nodeGroup = (bm.x & 0x00ffffffu) | (1u << (24u + bestBit));
      }
    } else if (outerTriGroup >= 0x01000000u && sp == outerSp) {
      triGroup = outerTriGroup;
      outerTriGroup = 0u;
    } else if (sp > 0u) {
      sp--;
      nodeGroup = wg_sh_stack[sp * ${GI_CWBVH8_WORKGROUP}u + lid];
    } else {${glassExitBlock}
      inBlas = false;
      runLoop = sh_tlas_ascend(lid);
    }
  }

  // Missing source geometry is distinct from an exact known zero. When
  // measuring distance a nearer/equal unknown still invalidates that result.
  if(missingGeometryT<3.0e38 && ((sh_hits[id.x].statusHit.x&${GI_CWBVH8_SHADOW_OCCLUDED}u)==0u ||
    missingGeometryT<=sh_hits[id.x].transmittanceDist.w)){
    sh_hits[id.x].statusHit.x|=${GI_CWBVH8_SHADOW_UNKNOWN}u;
  }
  sh_hits[id.x].statusHit.w = wg_sh_ctx[7u * ${GI_CWBVH8_WORKGROUP}u + lid];
}
`;
}

export const GI_CWBVH8_SHADOW_OPAQUE_OMM_WGSL = giCwbvh8ShadowTraceWgsl(false);
export const GI_CWBVH8_SHADOW_TRACE_WGSL = giCwbvh8ShadowTraceWgsl(true);

/**
 * Reusable inline `Merged-CWBVH-8` shadow ray function for Card H2 consumers (`SunShadowPass`,
 * `MegaLights`, `SharedShadowVolume`) so they evaluate short-range shadows directly from tile/pixel
 * registers with ZERO 64 B ray / 32 B hit DRAM round-trip and guaranteed `<= 44 VGPR / 0 B spill`.
 *
 * Binds `GiSceneQuery.getShadowInlineGroup()` at `@group(groupIndex)` (10 read-only storage + 1 uniform).
 * Returns `vec4f(T_r, T_g, T_b, nearest_blocker_dist_m)`.
 */
export function giCwbvh8ShadowInlineWgsl(
  transmissive: boolean,
  wgSize = 32,
  groupIndex = 1,
  includeInstanceRecord = true,
  wantHitDist = true,
  hasBackBias = true,
  hasAlphaOmm = true,
  auditCounters = false,
  stackDepth = GI_CWBVH8_INLINE_SHADOW_LDS_STACK_DEPTH,
  opaqueWitness=false,
  tileCandidates=false,
  withWpo=false,
  leanOpaque=false,
  strictStraight=false,
  bankCount=1,
  hasMissingSubtrees=true,
  transOnly=false
): string {
  if(strictStraight&&(wantHitDist||hasBackBias||tileCandidates||opaqueWitness))throw new Error("Strict straight NEE is a visibility-only exact segment");
  if(leanOpaque&&(transmissive||tileCandidates||withWpo||!wantHitDist))throw new Error("Lean opaque nearest requires the exact scalar nontransmissive profile");
  if(transOnly&&(!transmissive||tileCandidates||withWpo||strictStraight||opaqueWitness||leanOpaque))throw new Error("Trans-only shadow inline requires transmissive profile without opaque/WPO/tile candidates");
  if(tileCandidates&&(transmissive||!wantHitDist||!hasBackBias||wgSize!==64))throw new Error("Tile candidate route only supports exact opaque sun nearest queries");
  if(opaqueWitness&&(wantHitDist||hasBackBias))throw new Error("Opaque RGB witness requires a visibility-only exact interval");
  const effectiveStackDepth = Math.max(1, Math.min(64, Math.floor(stackDepth)));
  const ldsReplay = leanOpaque || transOnly || effectiveStackDepth >= 8;
  const fullyBlocked = transmissive ? "all(transmittance == vec3f(0.0))" : "transmittance == 0.0";
  const zeroTransmittance = transmissive ? "vec3f(0.0)" : "0.0";
  // Turing-optimal 2.00 KiB LDS layout for opaque & transOnly (`6 * 64 * 4 = 1536 B` stack + `2 * 64 * 4 = 512 B` TLAS ctx):
  //   0: tlasNode (bits 0..19) | topSteps (bits 20..31)
  //   1: tlasBitstack
  //   2..4 (general transmissive only; transOnly keeps glassEnterT/ExitT/gCos in registers for 2x occupancy!):
  // Keeping `localInvDir` & `instPacked` in registers avoids per-node LDS loads AND halves LDS from 4 KiB -> 2 KiB,
  // doubling Turing SM block occupancy while preserving the full 32 KiB L1 cache for CWBVH-8 node/tri gathers!
  const tintSlab=transmissive&&!strictStraight;
  const glassInRegs = tintSlab && transOnly;
  const ctxSlots = tintSlab && !glassInRegs ? 5 : 2;
  const glassEnterSlot = 2;
  const glassExitSlot = 3;
  const glassCosSlot = 4;
  const effAlphaOmm = hasAlphaOmm && !transOnly;
  const fresnelHelper = tintSlab
    ? /* wgsl */ `
fn sh_inline_fresnel_t(cosTheta: f32, ior: f32) -> f32 {
  let eta = max(ior, 1.0);
  let r0 = (eta - 1.0) / (eta + 1.0);
  let f0 = r0 * r0;
  let om = clamp(1.0 - clamp(cosTheta, 0.0, 1.0), 0.0, 1.0);
  let om2 = om * om;
  let f = f0 + (1.0 - f0) * (om2 * om2 * om);
  return clamp(1.0 - f, 0.0, 1.0);
}
`
    : "";
  const glassInit = glassInRegs
    ? /* wgsl */ `
                regGlassEnterT = -1.0;
                regGlassExitT = -1.0;
                regGlassCos = vec2f(1.0, 1.0);`
    : tintSlab
    ? /* wgsl */ `
                wg_shi_ctx[${glassEnterSlot}u * ${wgSize}u + lid] = bitcast<u32>(-1.0);
                wg_shi_ctx[${glassExitSlot}u * ${wgSize}u + lid] = bitcast<u32>(-1.0);
                wg_shi_ctx[${glassCosSlot}u * ${wgSize}u + lid] = pack2x16float(vec2f(1.0, 1.0));`
    : "";
  const glassHitTrack = strictStraight ? "return vec4f(0.0);" : glassInRegs
    ? /* wgsl */ `
        let nLocal = normalize(cross(e1, e2));
        let cosInc = abs(dot(nLocal, localDir)) * localInvLen;
        ${wantHitDist ? "bestHitDist = min(bestHitDist, h.x);" : ""}
        if (regGlassEnterT < 0.0 || h.x < regGlassEnterT) {
          if (regGlassEnterT >= 0.0 && (regGlassExitT < 0.0 || regGlassEnterT > regGlassExitT)) {
            regGlassExitT = regGlassEnterT;
            regGlassCos.y = regGlassCos.x;
          }
          regGlassEnterT = h.x;
          regGlassCos.x = cosInc;
        } else if (regGlassExitT < 0.0 || h.x > regGlassExitT) {
          regGlassExitT = h.x;
          regGlassCos.y = cosInc;
        }`
    : tintSlab
    ? /* wgsl */ `
        let nLocal = normalize(cross(e1, e2));
        let cosInc = abs(dot(nLocal, normalize(${withWpo ? "hitDirection" : "localDir"})));
        ${wantHitDist ? "bestHitDist = min(bestHitDist, h.x);" : ""}
        var glassEnterT = bitcast<f32>(wg_shi_ctx[${glassEnterSlot}u * ${wgSize}u + lid]);
        var glassExitT = bitcast<f32>(wg_shi_ctx[${glassExitSlot}u * ${wgSize}u + lid]);
        var gCos = unpack2x16float(wg_shi_ctx[${glassCosSlot}u * ${wgSize}u + lid]);
        if (glassEnterT < 0.0 || h.x < glassEnterT) {
          if (glassEnterT >= 0.0 && (glassExitT < 0.0 || glassEnterT > glassExitT)) {
            glassExitT = glassEnterT;
            gCos.y = gCos.x;
          }
          glassEnterT = h.x;
          gCos.x = cosInc;
        } else if (glassExitT < 0.0 || h.x > glassExitT) {
          glassExitT = h.x;
          gCos.y = cosInc;
        }
        wg_shi_ctx[${glassEnterSlot}u * ${wgSize}u + lid] = bitcast<u32>(glassEnterT);
        wg_shi_ctx[${glassExitSlot}u * ${wgSize}u + lid] = bitcast<u32>(glassExitT);
        wg_shi_ctx[${glassCosSlot}u * ${wgSize}u + lid] = pack2x16float(gCos);`
    : "";
  const glassExitBlock = tintSlab
    ? /* wgsl */ `
      let ordinal = instPacked & 0x0fffffffu;
      ${glassInRegs ? "let glassEnterT = regGlassEnterT;" : `let instClassMask = (instPacked >> 28u) & 7u;\n      let glassEnterT = bitcast<f32>(wg_shi_ctx[${glassEnterSlot}u * ${wgSize}u + lid]);`}
      if (${glassInRegs ? "glassEnterT >= 0.0" : `instClassMask == ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u && glassEnterT >= 0.0`}) {
        ${glassInRegs ? "let glassExitT = regGlassExitT;\n        let gCos = regGlassCos;" : `let glassExitT = bitcast<f32>(wg_shi_ctx[${glassExitSlot}u * ${wgSize}u + lid]);\n        let gCos = unpack2x16float(wg_shi_ctx[${glassCosSlot}u * ${wgSize}u + lid]);`}
        let matSlot = shi_instances[ordinal].material_handle;
        var optSigmaIor = vec4f(0.0, 0.0, 0.0, 1.5);
        var rawSlab = 0.01;
        var trWeight = 0.0;
        var surfAlbedo = vec3f(1.0);
        var surfAlpha = 1.0;
        var surfRough = 0.0;
        if (matSlot < arrayLength(&shi_optics)) {
          let optRec = shi_optics[matSlot];
          optSigmaIor = optRec.sigmaAIor;
          rawSlab = max(bitcast<f32>(optRec.optMeta.x), 0.0);
          trWeight = clamp(bitcast<f32>(optRec.optMeta.w), 0.0, 1.0);
          let surfAb = unpack4x8unorm(optRec.surfaceMeta.x);
          surfAlbedo = surfAb.rgb;
          surfAlpha = surfAb.w;
          let rSqrt = unpack4x8unorm(optRec.surfaceMeta.z).w;
          surfRough = rSqrt * rSqrt;
        }
        let tF0 = sh_inline_fresnel_t(gCos.x, optSigmaIor.w);
        let tF1 = sh_inline_fresnel_t(select(gCos.x, gCos.y, glassExitT > glassEnterT), optSigmaIor.w);
        if (trWeight <= 1.0e-4) {
          let minSlab = max(rawSlab, 0.001);
          let slabDist = select(minSlab, max(glassExitT - glassEnterT, minSlab), glassExitT > glassEnterT);
          let beer = exp(-max(optSigmaIor.rgb, vec3f(0.0)) * slabDist);
          transmittance *= beer * (tF0 * tF1);
        } else if (rawSlab <= 1.0e-5) {
          let f1 = clamp(1.0 - tF0, 0.0, 1.0);
          let tSheet = (1.0 - f1) / max(1.0 + f1, 1.0e-4);
          transmittance *= surfAlbedo * (trWeight * tSheet);
        } else {
          let slabDist = select(rawSlab, clamp(glassExitT - glassEnterT, rawSlab * 0.25, max(rawSlab * 2.0, 0.25)), glassExitT > glassEnterT);
          let beer = exp(-max(optSigmaIor.rgb, vec3f(0.0)) * slabDist);
          // Snell's Law optics: parallel window/slab interfaces (|cos_enter - cos_exit| <= 0.08) and thin
          // architectural panes/lampshades (rawSlab < 0.08) transmit direct light cleanly; only thick curved
          // solid lenses/crystals (rawSlab >= 0.08, e.g. Atrium opticalCrystal) deflect rays into caustics.
          let isCurvedLens = rawSlab >= 0.08 && glassExitT > glassEnterT && abs(gCos.x - gCos.y) > 0.08 && slabDist > 0.08;
          let roughPass = select(1.0, smoothstep(0.05, 0.22, surfRough), isCurvedLens && surfAlpha >= 0.99 && trWeight >= 0.95);
          // 2-interface transmission weight trWeight^2 matches Principled BSDF (entry trWeight * exit trWeight; 1^2 = 1 for pure glass).
          transmittance *= surfAlbedo * beer * (tF0 * tF1 * trWeight * trWeight * roughPass);
        }
        ${wantHitDist ? "" : "if (all(transmittance == vec3f(0.0))) { return vec4f(0.0); }"}
      }`
    : "";

  return /* wgsl */ `
${includeInstanceRecord ? GPU_INSTANCE_RECORD_WGSL : ""}
${GEOMETRY_QUERY_INSTANCE_WGSL}
${GI_CWBVH8_STRUCTS_WGSL}
${GI_CWBVH8_BOX_HELPERS_WGSL}

struct GiCwbvh8ShadowOptics {
  sigmaAIor: vec4f,
  optMeta: vec4u,
  surfaceMeta: vec4u,
}

@group(${groupIndex}) @binding(0) var<storage, read> shi_cwbvh8_nodes: array<GiCwbvh8Node>;
@group(${groupIndex}) @binding(1) var<storage, read> shi_cwbvh8_leaves: array<GiCwbvh8Leaf>;
${giSplitResidentBanksWgsl(groupIndex, 2, 16, bankCount, "shi_v5")}
@group(${groupIndex}) @binding(3) var<storage, read> shi_instance_cwbvh: array<vec4u>;
@group(${groupIndex}) @binding(4) var<storage, read> shi_instances: array<EEngineInstanceRecord>;
@group(${groupIndex}) @binding(5) var<storage, read> shi_transforms: array<GeometryQueryInstance>;
@group(${groupIndex}) @binding(6) var<storage, read> shi_top: array<GiTopNode>;
@group(${groupIndex}) @binding(7) var<storage, read> shi_omm_words: array<u32>;
@group(${groupIndex}) @binding(8) var<storage, read> shi_optics: array<GiCwbvh8ShadowOptics>;
@group(${groupIndex}) @binding(9) var<uniform> shi_limits: vec4u;
@group(${groupIndex}) @binding(10) var<storage, read> shi_cluster_dir: array<u32>;

fn shi_meta_word(word: u32) -> u32 {
  return shi_cluster_dir[word];
}
fn shi_meta_len() -> u32 {
  return arrayLength(&shi_cluster_dir);
}
${giV5ClusterDecodeHelpersWgsl(
  "shi_v5",
  "shi_v5_bank_word",
  "shi_v5_bank_len",
  "shi_meta_word",
  "shi_meta_len"
)}
${withWpo ? /* wgsl */ `
@group(${groupIndex}) @binding(11) var<uniform> shi_wpo_info: vec4u;
${worldWpoVertexWgsl(groupIndex,12,13,14)}
fn shi_wpo_word(at:u32)->u32{return shi_cluster_dir[shi_wpo_info.x+at];}
fn shi_wpo_word_count()->u32{return shi_wpo_info.y;}
${worldWpoAuxReadWgsl("shi_wpo_word","shi_wpo_word_count")}
fn shi_wpo_instance(ord:u32)->WorldWpoInstance{
  let source=shi_instances[ord];
  return WorldWpoInstance(source.current_affine_0,source.current_affine_1,source.current_affine_2,
    source.bounds_min.xyz,source.bounds_max.xyz,eengine_instance_wind_params_bits(source));
}
fn gi_leaf_finite(value:f32)->bool{return (bitcast<u32>(value)&0x7f800000u)!=0x7f800000u;}
${GI_WATERTIGHT_WGSL}
` : ""}

${effAlphaOmm ? swOmmEvalTriN3ForBufferWgsl("shi_omm_words", "shi_omm_eval_n3") : ""}

${tileCandidates ? giShadowTileCandidatesWgsl(wgSize) : ""}
var<workgroup> wg_shi_stack: array<u32, ${wgSize * ((leanOpaque || transOnly)?Math.max(8,effectiveStackDepth):effectiveStackDepth)}>;
var<workgroup> wg_shi_ctx: array<u32, ${wgSize * ctxSlots}>;${
    auditCounters
      ? `
var<private> shi_audit_tlas: u32 = 0u;
var<private> shi_audit_blas: u32 = 0u;
var<private> shi_audit_tris: u32 = 0u;
var<private> shi_audit_replays: u32 = 0u;
var<private> shi_audit_replay_slots: u32 = 0u;
var<private> shi_audit_replay_walks: u32 = 0u;`
      : ""
  }
${fresnelHelper}
fn shi_box_span_inv(originInv: vec3f, invDir: vec3f, low: vec3f, high: vec3f, interval: vec2f) -> vec2f {
  let pad = max(max(abs(low), abs(high)), vec3f(1.0)) * 1.0e-5 + vec3f(1.0e-4);
  let bLo = low - pad;
  let bHi = high + pad;
  let neg = invDir < vec3f(0.0);
  let lo = select(bLo, bHi, neg) * invDir - originInv;
  let hi = select(bHi, bLo, neg) * invDir - originInv;
  let tNear = max(interval.x, max(lo.x, max(lo.y, lo.z)));
  let tFar = min(interval.y, min(hi.x, min(hi.y, hi.z))) * 1.00000024;
  return vec2f(tNear, tFar);
}

fn shi_top_span_inv(
  originInv: vec3f,
  invDir: vec3f,
  interval: vec2f,
  alphaClipT: f32,
  index: u32,
  occMask: u32,
  noSceneOmm: bool
) -> vec2f {
  let occ = shi_top[index].occupied;
  if ((occ & 8u) == 0u || (occ & occMask) == 0u) {
    return vec2f(1.0, 0.0);
  }
  let pureUnbackedAlpha = noSceneOmm && (occ & (occMask & 5u)) == 0u;
  let hiT = select(interval.y, min(interval.y, alphaClipT), pureUnbackedAlpha);
  return shi_box_span_inv(originInv, invDir, shi_top[index].low, shi_top[index].high, vec2f(interval.x, hiT));
}

fn shi_tlas_ascend(lid: u32) -> bool {
  let packed0 = wg_shi_ctx[lid];
  var tlasNode = packed0 & 0x000fffffu;
  var tlasBitstack = wg_shi_ctx[${wgSize}u + lid];
  if (tlasBitstack == 0u) {
    return false;
  }
  let tz = countTrailingZeros(tlasBitstack);
  tlasNode = (tlasNode >> tz) ^ 1u;
  tlasBitstack = (tlasBitstack >> tz) ^ 1u;
  wg_shi_ctx[lid] = (packed0 & 0xfff00000u) | (tlasNode & 0x000fffffu);
  wg_shi_ctx[${wgSize}u + lid] = tlasBitstack;
  return true;
}

fn shi_intersect_tri(
  v0: vec3f,
  e1: vec3f,
  e2: vec3f,
  ro: vec3f,
  rd: vec3f,
  tMin: f32,
  tMax: f32
) -> vec4f {
  let pvec = cross(rd, e2);
  let det = dot(e1, pvec);
  if (abs(det) <= 1.0e-12) {
    return vec4f(0.0);
  }
  let invDet = 1.0 / det;
  let tvec = ro - v0;
  let u = dot(tvec, pvec) * invDet;
  if (u < -1.0e-6 || u > 1.0 + 1.0e-6) {
    return vec4f(0.0);
  }
  let qvec = cross(tvec, e1);
  let v = dot(rd, qvec) * invDet;
  if (v < -1.0e-6 || u + v > 1.0 + 1.0e-6) {
    return vec4f(0.0);
  }
  let t = dot(e2, qvec) * invDet;
  if (t < tMin || t > tMax) {
    return vec4f(0.0);
  }
  return vec4f(t, clamp(u, 0.0, 1.0), clamp(v, 0.0, 1.0), 1.0);
}${opaqueWitness?/* wgsl */`
// A current-frame complete opaque triangle is a proof of zero direct RGB,
// never a proof of nearest blocker distance. The candidate ray independently
// intersects the very same triangle and transform using the R2 intersection.
var<private> shi_opaque_witness:vec2u;
fn shi_opaque_witness_zeros(witness:vec2u,origin:vec3f,rayDir:vec3f,near:f32,far:f32,mask:u32)->bool{
  let ordinal=witness.x;let hitRef=witness.y;
  if (mask&${GI_CWBVH8_MASK_OPAQUE}u)==0u || ordinal>=arrayLength(&shi_instances)||ordinal>=arrayLength(&shi_transforms)||ordinal>=arrayLength(&shi_instance_cwbvh){return false;}
  let flags=shi_instances[ordinal].flags;
  if (flags&${GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.CastsShadow}u)!=${GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.CastsShadow}u || (flags&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending}u)!=0u{return false;}
  let root=shi_instance_cwbvh[ordinal].x;let tf=shi_transforms[ordinal];
  if root>=arrayLength(&shi_cwbvh8_nodes)||tf.shardGenerationMaskFlags[2]==0u||(tf.shardGenerationMaskFlags[3]&0x80000000u)!=0u{return false;}
  let tri=shi_v5_load_cluster_tri(0u,shi_limits.z,hitRef>>7u,hitRef&127u);
  if !tri.valid{return false;}
  let r0=vec4f(tf.worldToObject[0],tf.worldToObject[4],tf.worldToObject[8],tf.worldToObject[3]);
  let r1=vec4f(tf.worldToObject[1],tf.worldToObject[5],tf.worldToObject[9],tf.worldToObject[7]);
  let r2=vec4f(tf.worldToObject[2],tf.worldToObject[6],tf.worldToObject[10],tf.worldToObject[11]);
  let ro=vec3f(dot(r0.xyz,origin)+r0.w,dot(r1.xyz,origin)+r1.w,dot(r2.xyz,origin)+r2.w);
  let rd=vec3f(dot(r0.xyz,rayDir),dot(r1.xyz,rayDir),dot(r2.xyz,rayDir));
  let v0=tri.v0;let e1=tri.v1-v0;let e2=tri.v2-v0;
  let h=shi_intersect_tri(v0,e1,e2,ro,rd,near,far);
  let guard=max(abs(h.x)*8.0*1.1920928955078125e-7,1.0e-8);
  return h.w>0.5&&gi_cwbvh8_finite(h.x)&&h.x>near+guard&&h.x<far-guard&&h.y>1.0e-4&&h.z>1.0e-4&&h.y+h.z<1.0-1.0e-4;
}`:""}


/* Rare finite continuation: deterministic path replay rather than a larger LDS stack.
 * CPU outer BLAS builds a median-split tree and then collapses it to 8-wide nodes. The
 * optional per-cluster micro tree adds at most two edges. A 32-slot cursor represents
 * each actual descent (4 bits/slot, 16 B private), with an explicit limit check.
 * The cursor scans each slot once, and reconstructs an ancestor from the exact path
 * only on ascent. No additional GPU buffer, cache, submission or geometry owner. */
const SHI_REPLAY_END: u32 = 0xfffffffeu;
const SHI_REPLAY_UNRESOLVED: u32 = 0xffffffffu;
const SHI_PATH_CAPACITY: u32 = 32u;
struct ShiReplayCursor {
  path: vec4u,
  depth: u32,
  node: u32,
  slot: u32,
  remaining: u32,
}
${ldsReplay ? /* wgsl */ `
// Cursor occupies the dead ordinary stack exclusively during a finite replay.
// Keeps the 8-word replay cursor out of live registers on the ordinary hot path.
fn shi_store_replay(lid:u32,c:ShiReplayCursor){
  wg_shi_stack[0u*${wgSize}u+lid]=c.path.x;wg_shi_stack[1u*${wgSize}u+lid]=c.path.y;
  wg_shi_stack[2u*${wgSize}u+lid]=c.path.z;wg_shi_stack[3u*${wgSize}u+lid]=c.path.w;
  wg_shi_stack[4u*${wgSize}u+lid]=c.depth;wg_shi_stack[5u*${wgSize}u+lid]=c.node;
  wg_shi_stack[6u*${wgSize}u+lid]=c.slot;wg_shi_stack[7u*${wgSize}u+lid]=c.remaining;
}
fn shi_load_replay(lid:u32)->ShiReplayCursor{
  let p=vec4u(wg_shi_stack[0u*${wgSize}u+lid],wg_shi_stack[1u*${wgSize}u+lid],wg_shi_stack[2u*${wgSize}u+lid],wg_shi_stack[3u*${wgSize}u+lid]);
  return ShiReplayCursor(p,wg_shi_stack[4u*${wgSize}u+lid],wg_shi_stack[5u*${wgSize}u+lid],wg_shi_stack[6u*${wgSize}u+lid],wg_shi_stack[7u*${wgSize}u+lid]);
}`:""}
fn shi_path_read(path: vec4u, depth: u32) -> u32 {
  let word = depth >> 3u;
  let w = select(select(path.x, path.y, word == 1u), select(path.z, path.w, word == 3u), word >= 2u);
  return (w >> ((depth & 7u) * 4u)) & 7u;
}
fn shi_path_write(path: vec4u, depth: u32, slot: u32) -> vec4u {
  var p = path;
  let word = depth >> 3u;
  let shift = (depth & 7u) * 4u;
  let mask = ~(0xfu << shift);
  let bits = (slot & 7u) << shift;
  switch (word) {
    case 0u: { p.x = (p.x & mask) | bits; }
    case 1u: { p.y = (p.y & mask) | bits; }
    case 2u: { p.z = (p.z & mask) | bits; }
    default: { p.w = (p.w & mask) | bits; }
  }
  return p;
}
fn shi_node_slot_meta(nodeIdx: u32, slot: u32) -> u32 {
  let mw = select(shi_cwbvh8_nodes[nodeIdx].base_meta.z, shi_cwbvh8_nodes[nodeIdx].base_meta.w, (slot >> 2u) != 0u);
  return (mw >> ((slot & 3u) * 8u)) & 0xffu;
}
fn shi_replay_child(nodeIdx: u32, slot: u32) -> u32 {
  if (nodeIdx >= arrayLength(&shi_cwbvh8_nodes) || slot >= 8u) { return SHI_REPLAY_UNRESOLVED; }
  let slotMeta = shi_node_slot_meta(nodeIdx, slot);
  if (slotMeta == 0u) { return SHI_REPLAY_UNRESOLVED; }
  let off = slotMeta & 0x1fu;
  if ((slotMeta & ${GI_CWBVH8_META_INTERNAL_BIT}u) != 0u) {
    return (shi_cwbvh8_nodes[nodeIdx].base_meta.x & 0x00ffffffu) + off;
  }
  let leafIdx = (shi_cwbvh8_nodes[nodeIdx].base_meta.y & 0x00ffffffu) + off;
  if (leafIdx >= arrayLength(&shi_cwbvh8_leaves)) { return SHI_REPLAY_UNRESOLVED; }
  let count = shi_cwbvh8_leaves[leafIdx].triCount;
  if ((count & 0x80000000u) == 0u) { return SHI_REPLAY_UNRESOLVED; }
  return count & 0x00ffffffu;
}
fn shi_replay_ancestor(root: u32, path: vec4u, depth: u32) -> u32 {
  var n = root;
  for (var d = 0u; d < depth; d++) {${auditCounters ? "\n    shi_audit_replay_walks += 1u;" : ""}
    n = shi_replay_child(n, shi_path_read(path, d));
    if (n >= arrayLength(&shi_cwbvh8_nodes)) { return SHI_REPLAY_UNRESOLVED; }
  }
  return n;
}
fn shi_replay_slot_hit(nodeIdx: u32, slot: u32, localOrigin: vec3f, localInvDir: vec3f, bounds: vec2f
  ${withWpo ? ", ordinal:u32, worldOrigin:vec3f, worldDirection:vec3f" : ""}) -> bool {
  let p_e = shi_cwbvh8_nodes[nodeIdx].p_e_imask;
  let o = (bitcast<vec3f>(p_e.xyz) - localOrigin) * localInvDir;
  let step = vec3f(
    bitcast<f32>((p_e.w & 0xffu) << 23u),
    bitcast<f32>(((p_e.w >> 8u) & 0xffu) << 23u),
    bitcast<f32>(((p_e.w >> 16u) & 0xffu) << 23u)) * localInvDir;
  let upperHalf = (slot >> 2u) != 0u;
  let shift = (slot & 3u) * 8u;
  let qxLo = select(shi_cwbvh8_nodes[nodeIdx].q_x.x, shi_cwbvh8_nodes[nodeIdx].q_x.y, upperHalf);
  let qyLo = select(shi_cwbvh8_nodes[nodeIdx].q_y.x, shi_cwbvh8_nodes[nodeIdx].q_y.y, upperHalf);
  let qzLo = select(shi_cwbvh8_nodes[nodeIdx].q_z.x, shi_cwbvh8_nodes[nodeIdx].q_z.y, upperHalf);
  let qxHi = select(shi_cwbvh8_nodes[nodeIdx].q_x.z, shi_cwbvh8_nodes[nodeIdx].q_x.w, upperHalf);
  let qyHi = select(shi_cwbvh8_nodes[nodeIdx].q_y.z, shi_cwbvh8_nodes[nodeIdx].q_y.w, upperHalf);
  let qzHi = select(shi_cwbvh8_nodes[nodeIdx].q_z.z, shi_cwbvh8_nodes[nodeIdx].q_z.w, upperHalf);
  let lo = vec3f(f32((qxLo >> shift) & 0xffu), f32((qyLo >> shift) & 0xffu), f32((qzLo >> shift) & 0xffu));
  let hi = vec3f(f32((qxHi >> shift) & 0xffu), f32((qyHi >> shift) & 0xffu), f32((qzHi >> shift) & 0xffu));
  ${withWpo ? /* wgsl */ `
  if (shi_instances[ordinal].flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active(){
    let p=bitcast<vec3f>(p_e.xyz);
    let scale=vec3f(bitcast<f32>((p_e.w&255u)<<23u),
      bitcast<f32>(((p_e.w>>8u)&255u)<<23u),bitcast<f32>(((p_e.w>>16u)&255u)<<23u));
    let span=world_wpo_box_span(p+scale*lo,p+scale*hi,shi_wpo_instance(ordinal),worldOrigin,worldDirection,bounds);
    return span.x<=span.y;
  }` : ""}
  let neg = step < vec3f(0.0);
  let sn = select(lo, hi, neg) * step + o;
  let sf = select(hi, lo, neg) * step + o;
  let near = max(bounds.x, max(sn.x, max(sn.y, sn.z)));
  let far = min(bounds.y, min(sf.x, min(sf.y, sf.z))) * 1.00000024;
  return near <= far;
}
fn shi_replay_next_leaf(cursor: ptr<function, ShiReplayCursor>, root: u32, localOrigin: vec3f, localInvDir: vec3f, bounds: vec2f
  ${withWpo ? ", ordinal:u32, worldOrigin:vec3f, worldDirection:vec3f" : ""}) -> u32 {
  // Every visited node has eight candidate slots plus one ascent. Invalid cyclic,
  // missing or excessively deep topology is unresolved, not a forged clear ray.
  loop {
    if ((*cursor).remaining == 0u || (*cursor).node >= arrayLength(&shi_cwbvh8_nodes)) {
      break;
    }
    (*cursor).remaining -= 1u;
    if ((*cursor).slot >= 8u) {
      if ((*cursor).depth == 0u) { return SHI_REPLAY_END; }
      (*cursor).depth -= 1u;
      let slot = shi_path_read((*cursor).path, (*cursor).depth);
      (*cursor).node = shi_replay_ancestor(root, (*cursor).path, (*cursor).depth);
      (*cursor).slot = slot + 1u;
      continue;
    }
    let slot = (*cursor).slot;
    (*cursor).slot += 1u;${auditCounters ? "\n    shi_audit_replay_slots += 1u;\n    if (slot == 0u) { shi_audit_blas += 1u; }" : ""}
    let curNodeIdx = (*cursor).node;
    let slotMeta = shi_node_slot_meta(curNodeIdx, slot);
    if (slotMeta == 0u || !shi_replay_slot_hit(curNodeIdx, slot, localOrigin, localInvDir, bounds ${withWpo ? ",ordinal,worldOrigin,worldDirection" : ""})) { continue; }
    let off = slotMeta & 0x1fu;
    var child: u32;
    if ((slotMeta & ${GI_CWBVH8_META_INTERNAL_BIT}u) != 0u) {
      child = (shi_cwbvh8_nodes[curNodeIdx].base_meta.x & 0x00ffffffu) + off;
    } else {
      let leafIdx = (shi_cwbvh8_nodes[curNodeIdx].base_meta.y & 0x00ffffffu) + off;
      if (leafIdx >= arrayLength(&shi_cwbvh8_leaves)) { return SHI_REPLAY_UNRESOLVED; }
      let count = shi_cwbvh8_leaves[leafIdx].triCount;
      if ((count & 0x80000000u) == 0u) { return leafIdx; }
      child = count & 0x00ffffffu;
    }
    if ((*cursor).depth >= SHI_PATH_CAPACITY || child >= arrayLength(&shi_cwbvh8_nodes)) {
      return SHI_REPLAY_UNRESOLVED;
    }
    (*cursor).path = shi_path_write((*cursor).path, (*cursor).depth, slot);
    (*cursor).depth += 1u;
    (*cursor).node = child;
    (*cursor).slot = 0u;
  }
  return SHI_REPLAY_UNRESOLVED;
}
fn shi_unresolved_visibility() -> vec4f {
  // Negative distance is a dedicated unresolved token, never a valid visibility.
  return vec4f(0.0, 0.0, 0.0, -1.0);
}

var<private> shi_first_alpha_t: f32 = 3.0e38;

fn sh_trace_shadow_ray(
  rayOrigin: vec3f,
  rayDir: vec3f,
  tMinIn: f32,
  tMaxIn: f32,${hasBackBias ? "\n  normalG: vec3f,\n  backBiasM: f32," : ""}
  rayMask: u32,
  lid: u32${tileCandidates ? ",\n  useTileCandidates: bool" : ""}
) -> vec4f {
  let tMin = max(tMinIn, 0.0);
  let tMax = tMaxIn;${opaqueWitness?"\n  shi_opaque_witness=vec2u(0xffffffffu);":""}${
    auditCounters
      ? `
  shi_audit_tlas = 0u;
  shi_audit_blas = 0u;
  shi_audit_tris = 0u;
  shi_audit_replays = 0u;
  shi_audit_replay_slots = 0u;
  shi_audit_replay_walks = 0u;`
      : ""
  }
  if (!gi_cwbvh8_finite(tMinIn) || !gi_cwbvh8_finite(tMax) || tMinIn < 0.0 || tMax < tMin ||
      all(rayDir == vec3f(0.0))) { return shi_unresolved_visibility(); }
  if (tMax == tMin || shi_limits.x == 0u) { return vec4f(1.0, 1.0, 1.0, 65000.0); }
  if (shi_limits.w == 0u || shi_limits.w > arrayLength(&shi_top) / 2u) { return shi_unresolved_visibility(); }
  // A complete heap has precisely 2*leafCount-1 visitable nodes. No 1024-node
  // correctness cap: exhausting this structural budget while still pending is invalid.
  var remainingTop = shi_limits.w * 2u - 1u;
  let origin = ${hasBackBias ? "rayOrigin + select(vec3f(0.0), -normalG * backBiasM, dot(rayDir, normalG) < 0.0)" : "rayOrigin"};
  // Respect caller's exact rayMask (e.g. SunShadow clears bit 2 when sun_ray_hits_trans_aabb == false so opaque
  // shadow rays never descend into transparent TLAS subtrees or load shi_optics).
  let shOccMask = ${transOnly ? `${GI_CWBVH8_MASK_TRANSPARENT_TINT}u` : transmissive ? "(rayMask & 7u)" : "(rayMask & 3u)"};
  {
    let safeWDir = select(
      rayDir,
      select(vec3f(1.0e-18), vec3f(-1.0e-18), rayDir < vec3f(0.0)),
      abs(rayDir) < vec3f(1.0e-18)
    );
    let wInvDir = vec3f(1.0) / safeWDir;
    let rootSpan = shi_top_span_inv(origin * wInvDir, wInvDir, vec2f(tMin, tMax), tMax, 1u, shOccMask, false);
    if (rootSpan.x > rootSpan.y) {
      return vec4f(1.0, 1.0, 1.0, 65000.0);
    }
  }

  wg_shi_ctx[lid] = 1u;
  wg_shi_ctx[${wgSize}u + lid] = 0u;

  ${transmissive ? "var transmittance = vec3f(1.0);" : "var transmittance = 1.0;"}
  ${wantHitDist ? "var bestHitDist = 65000.0;" : ""}
  // Minimum geometric hit requiring the exact Native coverage service. Monotonic,
  // so deterministic traversal replay cannot double-count or lose it.
  var unknownAlphaT = 3.0e38;
  var missingGeometryT=3.0e38;
  var inBlas = false;
  ${tileCandidates ? "var tileCursor = 0u;" : ""}
  var instPacked = 0u;
  var localOrigin = vec3f(0.0);
  var localDir = vec3f(0.0);
  var localInvDir = vec3f(1.0);
  ${glassInRegs ? "var localInvLen = 1.0;\n  var regGlassEnterT = -1.0;\n  var regGlassExitT = -1.0;\n  var regGlassCos = vec2f(1.0, 1.0);" : ""}
  var bBounds = vec2f(0.0);
  var nodeGroup = 0u;
  var triGroup = 0u;
  var outerTriGroup = 0u;
  var outerSp = 0u;
  var sp = 0u;
  var blasSteps = 0u;
  var runLoop = true;
  var replayActive = false;
  var replayRequested = false;
  ${ldsReplay ? "" : "var instanceRoot = 0u;\n  var replayCursor: ShiReplayCursor;"}
  ${leanOpaque ? "" : `${transmissive ? "var instanceStartTrans = vec3f(1.0);" : "var instanceStartTrans = 1.0;"}
  ${wantHitDist ? "var instanceStartBest = 65000.0;" : ""}
  var instanceStartMax = 0.0;`}

  while (runLoop) {
    if (replayRequested) {${auditCounters ? "\n      shi_audit_replays += 1u;" : ""}
      // Roll back only this instance's tentative optical contribution. Already
      // completed instances stay committed. Replay the entire same instance once
      // using the ordered finite cursor, so no partial opacity is counted twice.
      replayRequested = false;
      replayActive = true;
      ${leanOpaque ? "" : `transmittance = instanceStartTrans;
      ${wantHitDist ? "bestHitDist = instanceStartBest;" : ""}
      bBounds.y = select(instanceStartMax, min(instanceStartMax, unknownAlphaT), (instPacked & 0x80000000u) != 0u);`}
      ${ldsReplay ? `let replayRoot = shi_instance_cwbvh[instPacked & 0x0fffffffu].x;
      shi_store_replay(lid, ShiReplayCursor(vec4u(0u), 0u, replayRoot, 0u, arrayLength(&shi_cwbvh8_nodes) * 9u + 1u));` : "replayCursor = ShiReplayCursor(vec4u(0u), 0u, instanceRoot, 0u, arrayLength(&shi_cwbvh8_nodes) * 9u + 1u);"}
      triGroup = 0u;
      outerTriGroup = 0u;
      outerSp = 0u;
      nodeGroup = 0u;
      sp = 0u;${glassInit}
    }
    if (!inBlas) {
      // Compute worldInvDir/worldOriginInv strictly inside TLAS scope (-6 VGPRs across hot BLAS/triangle inner loop).
      let safeWorldDir = select(
        rayDir,
        select(vec3f(1.0e-18), vec3f(-1.0e-18), rayDir < vec3f(0.0)),
        abs(rayDir) < vec3f(1.0e-18)
      );
      let worldInvDir = vec3f(1.0) / safeWorldDir;
      let worldOriginInv = origin * worldInvDir;
      let topTMax = ${wantHitDist ? `select(tMax, min(tMax, bestHitDist), ${fullyBlocked})` : "tMax"};
      let packed0 = wg_shi_ctx[lid];
      var tlasNode = packed0 & 0x000fffffu;
      var tlasBitstack = wg_shi_ctx[${wgSize}u + lid];
      // Tight register-resident TLAS loop (0 LDS reads/writes per TLAS node; saves/restores
      // context to wg_shi_ctx ONLY when entering a BLAS so BLAS VGPR budget stays minimal).
      loop {
        ${tileCandidates ? `if(useTileCandidates){
          if(tileCursor>=shi_tile_count){runLoop=false;break;}
          tlasNode=shi_tile_nodes[tileCursor];tileCursor++;
        }` : ""}
        if (remainingTop == 0u || tlasNode >= arrayLength(&shi_top)) { return shi_unresolved_visibility(); }
        remainingTop -= 1u;${auditCounters ? "\n        shi_audit_tlas += 1u;" : ""}
        var descend = false;
        let topN = shi_top[tlasNode];
        if ((topN.occupied & 8u) != 0u && (topN.occupied & shOccMask) != 0u) {
          if (tlasNode >= shi_limits.w) {
            let worldBox = shi_box_span_inv(worldOriginInv, worldInvDir, topN.low, topN.high, vec2f(tMin, topTMax));
            if (worldBox.x <= worldBox.y) {
              let ordinal = topN.instance;
              if (ordinal >= arrayLength(&shi_instances) || ordinal >= arrayLength(&shi_instance_cwbvh) || ordinal >= arrayLength(&shi_transforms)) { return shi_unresolved_visibility(); }
              let srcFlags = shi_instances[ordinal].flags;
              ${transOnly
                ? `let isTransparent = (srcFlags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u;
              let instClassMask = ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u;
              if (isTransparent &&
                  (srcFlags & ${GPU_INSTANCE_FLAGS.Active}u) != 0u &&
                  (srcFlags & ${GPU_INSTANCE_FLAGS.CastsShadow}u) != 0u) {
                let alphaUnbacked = false;`
                : `let isTransparent = (srcFlags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u;
              let isAlpha = (srcFlags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u;
              let instClassMask = select(
                select(${GI_CWBVH8_MASK_OPAQUE}u, ${GI_CWBVH8_MASK_ALPHA_OMM}u, isAlpha),
                ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u,
                ${strictStraight?"isTransparent && !isAlpha":"isTransparent"}
              );
              let effMask = ${transmissive ? "rayMask" : `(rayMask & (${GI_CWBVH8_MASK_OPAQUE}u | ${GI_CWBVH8_MASK_ALPHA_OMM}u))`};
              if ((srcFlags & ${GPU_INSTANCE_FLAGS.Active}u) != 0u &&
                  (srcFlags & ${GPU_INSTANCE_FLAGS.CastsShadow}u) != 0u &&
                  (effMask & instClassMask) != 0u) {
                var alphaUnbacked = false;
                if (instClassMask == ${GI_CWBVH8_MASK_ALPHA_OMM}u) {
                  alphaUnbacked = true;
                  ${effAlphaOmm ? `let ommLenTop = arrayLength(&shi_omm_words);
                  if (ommLenTop >= 4u && shi_omm_words[0u] == 0x4f4d4d33u && ordinal < min(shi_omm_words[1u], (ommLenTop - 2u) / 2u)) {
                    alphaUnbacked = shi_omm_words[2u + ordinal * 2u] > ommLenTop - 4u;
                  }` : ""}
                }`}
                if (!alphaUnbacked || ${wantHitDist ? "worldBox.x < unknownAlphaT" : "!(unknownAlphaT < 3.0e38)"}) {
                let rootNode = shi_instance_cwbvh[ordinal].x;
                let trMaskFlags = shi_transforms[ordinal].shardGenerationMaskFlags;
                if (rootNode == 0xffffffffu || trMaskFlags[2] == 0u || (trMaskFlags[3] & 0x80000000u) != 0u) {
                  return shi_unresolved_visibility();
                }
                if (rootNode != 0xfffffffeu) {
                  if (rootNode >= arrayLength(&shi_cwbvh8_nodes)) { return shi_unresolved_visibility(); }
                  let r0 = vec4f(shi_transforms[ordinal].worldToObject[0], shi_transforms[ordinal].worldToObject[4], shi_transforms[ordinal].worldToObject[8], shi_transforms[ordinal].worldToObject[3]);
                  localOrigin.x = dot(r0.xyz, origin) + r0.w;
                  localDir.x = dot(r0.xyz, rayDir);
                  let r1 = vec4f(shi_transforms[ordinal].worldToObject[1], shi_transforms[ordinal].worldToObject[5], shi_transforms[ordinal].worldToObject[9], shi_transforms[ordinal].worldToObject[7]);
                  localOrigin.y = dot(r1.xyz, origin) + r1.w;
                  localDir.y = dot(r1.xyz, rayDir);
                  let r2 = vec4f(shi_transforms[ordinal].worldToObject[2], shi_transforms[ordinal].worldToObject[6], shi_transforms[ordinal].worldToObject[10], shi_transforms[ordinal].worldToObject[11]);
                  localOrigin.z = dot(r2.xyz, origin) + r2.w;
                  localDir.z = dot(r2.xyz, rayDir);
                  bBounds = vec2f(worldBox.x, select(worldBox.y, min(worldBox.y, unknownAlphaT), alphaUnbacked));
                  ${ldsReplay ? "" : "instanceRoot = rootNode;"}
                  ${leanOpaque ? "" : `instanceStartTrans = transmittance;
                  ${wantHitDist ? "instanceStartBest = bestHitDist;" : ""}
                  instanceStartMax = bBounds.y;`}
                  replayActive = false;
                  instPacked = (ordinal & 0x0fffffffu) | (instClassMask << 28u) | select(0u, 0x80000000u, alphaUnbacked);${glassInit}
                  let safeDir = select(
                    localDir,
                    select(vec3f(1.0e-18), vec3f(-1.0e-18), localDir < vec3f(0.0)),
                    abs(localDir) < vec3f(1.0e-18)
                  );
                  localInvDir = vec3f(1.0) / safeDir;
                  ${glassInRegs ? "localInvLen = inverseSqrt(max(dot(localDir, localDir), 1.0e-20));" : ""}
                  nodeGroup = (rootNode & 0x00ffffffu) | (1u << 24u);
                  triGroup = 0u;
                  outerTriGroup = 0u;
                  outerSp = 0u;
                  sp = 0u;
                  blasSteps = 0u;
                  wg_shi_ctx[lid] = tlasNode & 0x000fffffu;
                  wg_shi_ctx[${wgSize}u + lid] = tlasBitstack;
                  inBlas = true;
                  break;
                }
                }
              }
            }
          } else {
            let li = tlasNode * 2u;
            let ri = li + 1u;
            let noOmmTop = ${hasAlphaOmm ? "arrayLength(&shi_omm_words) < 4u" : "true"};
            let alphaLimitTop = ${wantHitDist ? "unknownAlphaT" : "select(topTMax, tMin - 1.0, unknownAlphaT < 3.0e38)"};
            let ls = shi_top_span_inv(worldOriginInv, worldInvDir, vec2f(tMin, topTMax), alphaLimitTop, li, shOccMask, noOmmTop);
            let rs = shi_top_span_inv(worldOriginInv, worldInvDir, vec2f(tMin, topTMax), alphaLimitTop, ri, shOccMask, noOmmTop);
            let hl = ls.x <= ls.y;
            let hr = rs.x <= rs.y;
            if (hl && hr) {
              tlasBitstack = (tlasBitstack << 1u) | 1u;
              tlasNode = select(ri, li, ls.x <= rs.x);
              descend = true;
            } else if (hl || hr) {
              tlasBitstack = tlasBitstack << 1u;
              tlasNode = select(ri, li, hl);
              descend = true;
            }
          }
        }
        if (!descend) {
          ${tileCandidates ? "if(useTileCandidates){continue;}" : ""}
          if (tlasBitstack == 0u) {
            runLoop = false;
            break;
          }
          let tz = countTrailingZeros(tlasBitstack);
          tlasNode = (tlasNode >> tz) ^ 1u;
          tlasBitstack = (tlasBitstack >> tz) ^ 1u;
        }
      }
    } else if (replayActive || triGroup >= 0x01000000u) {
      var leafIdx: u32;
      if (replayActive) {
        ${ldsReplay ? `var coldCursor = shi_load_replay(lid);
        let replayRoot = shi_instance_cwbvh[instPacked & 0x0fffffffu].x;
        leafIdx = shi_replay_next_leaf(&coldCursor, replayRoot, localOrigin, localInvDir, bBounds ${withWpo ? ",instPacked&0x0fffffffu,origin,rayDir" : ""});
        shi_store_replay(lid, coldCursor);` : `leafIdx = shi_replay_next_leaf(&replayCursor, instanceRoot, localOrigin, localInvDir, bBounds ${withWpo ? ",instPacked&0x0fffffffu,origin,rayDir" : ""});`}
        if (leafIdx == SHI_REPLAY_END) {
          replayActive = false;
          continue;
        }
        if (leafIdx == SHI_REPLAY_UNRESOLVED) { return shi_unresolved_visibility(); }
      } else {
        let shLeafBase = triGroup & 0x00ffffffu;
        let lMask = triGroup >> 24u;
        let lb = countTrailingZeros(lMask);
        triGroup = shLeafBase | ((lMask & ~(1u << lb)) << 24u);
        leafIdx = shLeafBase + lb;
      }
      if (leafIdx >= arrayLength(&shi_cwbvh8_leaves)) { return shi_unresolved_visibility(); }
      let leaf = shi_cwbvh8_leaves[leafIdx];
      if(leaf.directoryBase==0x7ffffffdu){
        ${missingSubtreeSpanWgsl("shi_cwbvh8_leaves","bBounds",
          "shi_box_span_inv(localOrigin*localInvDir,localInvDir,missingLo,missingHi,bBounds)",
          withWpo?`let missingOrdinal=instPacked&0x0fffffffu;
          if((shi_instances[missingOrdinal].flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active()){
            missingSpan=world_wpo_box_span(missingLo,missingHi,shi_wpo_instance(missingOrdinal),origin,rayDir,bBounds);
          }`:"")}
        if(missingSpan.x<=missingSpan.y){gi_note_missing_leaf(leafIdx);missingGeometryT=min(missingGeometryT,missingSpan.x);}
        continue;
      }
      if ((leaf.triCount & 0x80000000u) != 0u) {
        let subRoot = leaf.triCount & 0x00ffffffu;
        if (nodeGroup >= 0x01000000u) {
          if (sp >= ${effectiveStackDepth}u) { replayRequested = true; continue; }
          wg_shi_stack[sp * ${wgSize}u + lid] = nodeGroup;
          sp++;
          nodeGroup = 0u;
        }
        if (triGroup >= 0x01000000u) {
          outerTriGroup = triGroup;
          outerSp = sp;
          triGroup = 0u;
        }
        nodeGroup = subRoot | (1u << 24u);
        continue;
      }
      let ordinal = instPacked & 0x0fffffffu;
      let instClassMask = (instPacked >> 28u) & 7u;
      let curAlphaUnbacked = (instPacked & 0x80000000u) != 0u;
      let isFullCluster = (leaf.triCount & 0x40000000u) != 0u;
      let clusterIdx = select((leaf.triCount >> 3u) & 0x03ffffffu, leaf.triCount & 0x3fffffffu, isFullCluster);
      let triCountInLeaf = select(leaf.triCount & 7u, leaf.firstTri & 0xffu, isFullCluster);
      if (triCountInLeaf == 0u) {
        continue;
      }
      let hdrAt = shi_limits.z + clusterIdx * 8u;
      let metaLen = arrayLength(&shi_cluster_dir);
      if (hdrAt >= metaLen || 8u > metaLen - hdrAt) {
        return shi_unresolved_visibility();
      }
      let hw1 = shi_cluster_dir[hdrAt + 1u];
      let cTriCnt = (shi_cluster_dir[hdrAt + 2u] >> 8u) & 0xffu;
      let isHot = (hw1 & 0x20000000u) != 0u;
      var tAt = 0u;
      var leafOk = (hw1 & 0x80000000u) != 0u && cTriCnt > 0u;
      if (leafOk && isHot) {
        let hotBase = shi_cluster_dir[hdrAt + 3u];
        let fTri = leaf.firstTri;
        let sLane =
          ((fTri >> 7u) & 1u) |
          ((fTri >> 14u) & 2u) |
          ((fTri >> 21u) & 4u) |
          ((fTri >> 28u) & 8u) |
          ((leaf.triCount >> 25u) & 16u);
        let subOff = select(sLane * 4u, 0u, isFullCluster);
        leafOk =
          subOff < cTriCnt &&
          triCountInLeaf <= cTriCnt - subOff &&
          hotBase <= metaLen &&
          cTriCnt * 9u <= metaLen - hotBase;
        tAt = hotBase + subOff * 9u;
      }
      if (!leafOk) {
        return shi_unresolved_visibility();
      }

      for (var ci = 0u; ci < triCountInLeaf; ci++) {${auditCounters ? "\n        shi_audit_tris += 1u;" : ""}
        let origLane = select((leaf.firstTri >> (ci * 8u)) & 127u, ci, isFullCluster);
        if (origLane >= cTriCnt) {
          return shi_unresolved_visibility();
        }
        var v0: vec3f;
        var p1: vec3f;
        var p2: vec3f;
        if (isHot) {
          v0 = vec3f(
            bitcast<f32>(shi_cluster_dir[tAt]),
            bitcast<f32>(shi_cluster_dir[tAt + 1u]),
            bitcast<f32>(shi_cluster_dir[tAt + 2u])
          );
          p1 = vec3f(
            bitcast<f32>(shi_cluster_dir[tAt + 3u]),
            bitcast<f32>(shi_cluster_dir[tAt + 4u]),
            bitcast<f32>(shi_cluster_dir[tAt + 5u])
          );
          p2 = vec3f(
            bitcast<f32>(shi_cluster_dir[tAt + 6u]),
            bitcast<f32>(shi_cluster_dir[tAt + 7u]),
            bitcast<f32>(shi_cluster_dir[tAt + 8u])
          );
          tAt += 9u;
        } else {
          let coldTri = shi_v5_load_cluster_tri(0u, shi_limits.z, clusterIdx, origLane);
          if (!coldTri.valid) {
            return shi_unresolved_visibility();
          }
          v0 = coldTri.v0;
          p1 = coldTri.v1;
          p2 = coldTri.v2;
        }
        var e1 = p1 - v0;
        var e2 = p2 - v0;
        ${withWpo ? /* wgsl */ `
        var h:vec4f;
        var hitDirection=localDir;
        if (shi_instances[ordinal].flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active(){
          let attrs=world_wpo_aux_triangle(leaf.directoryBase,leaf.row,origLane);
          if !attrs.valid{return shi_unresolved_visibility();}
          let instance=shi_wpo_instance(ordinal);
          let w0=world_wpo_vertex(v0,attrs.normal.x,attrs.color.x,attrs.hasColor,instance);
          let w1=world_wpo_vertex(p1,attrs.normal.y,attrs.color.y,attrs.hasColor,instance);
          let w2=world_wpo_vertex(p2,attrs.normal.z,attrs.color.z,attrs.hasColor,instance);
          v0=w0;e1=w1-w0;e2=w2-w0;hitDirection=rayDir;
          let exact=gi_watertight_intersect(w0,w1,w2,gi_watertight_setup(origin,rayDir),bBounds.x,bBounds.y);
          if exact.unknown{return shi_unresolved_visibility();}
          h=vec4f(exact.t,exact.barycentrics,f32(exact.accepted));
        }else{h=shi_intersect_tri(v0,e1,e2,localOrigin,localDir,bBounds.x,bBounds.y);}
        ` : "let h = shi_intersect_tri(v0, e1, e2, localOrigin, localDir, bBounds.x, bBounds.y);"}
        if (h.w < 0.5) {
          continue;
        }
        ${transOnly
          ? glassHitTrack
          : `if (instClassMask == ${GI_CWBVH8_MASK_OPAQUE}u) {
          ${wantHitDist
            ? `bestHitDist = min(bestHitDist, h.x);
          transmittance = ${zeroTransmittance};
          bBounds.y = min(bBounds.y, bestHitDist);
          continue;`
            : `${opaqueWitness?`if((shi_instances[ordinal].flags&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending}u)==0u){shi_opaque_witness=vec2u(ordinal,(clusterIdx<<7u)|origLane);}`:""}return vec4f(0.0);`}
        }
        if (instClassMask == ${GI_CWBVH8_MASK_ALPHA_OMM}u) {
          var ommState = 3u;${effAlphaOmm ? `
          let origTriIdx = shi_v5_cluster_orig_tri(0u, shi_limits.z, clusterIdx, origLane);
          if (origTriIdx == 0xffffffffu) { return shi_unresolved_visibility(); }
          var ommBase = 0xffffffffu;
          var ommTriBase = 0u;
          let ommWords = arrayLength(&shi_omm_words);
          if (ommWords >= 4u && shi_omm_words[0u] == 0x4f4d4d33u) {
            if (ordinal < min(shi_omm_words[1u], (ommWords - 2u) / 2u)) {
              ommBase = shi_omm_words[2u + ordinal * 2u];
              ommTriBase = shi_omm_words[3u + ordinal * 2u];
            }
          }
          if (ommWords >= 4u && ommBase <= ommWords - 4u && origTriIdx >= ommTriBase) {
            ommState = shi_omm_eval_n3(ommBase, origTriIdx - ommTriBase, h.y, h.z);
          }` : ""}
          if (ommState == 0u) { continue; }
          if (ommState == 1u) {
            ${wantHitDist ? `bestHitDist = min(bestHitDist, h.x);
            transmittance = ${zeroTransmittance};
            bBounds.y = min(bBounds.y, bestHitDist);
            continue;` : "return vec4f(0.0);"}
          }
          unknownAlphaT = min(unknownAlphaT, h.x);
          if (curAlphaUnbacked) {
            ${wantHitDist ? "bBounds.y = min(bBounds.y, unknownAlphaT);" : "triGroup = 0u; outerTriGroup = 0u; outerSp = 0u; nodeGroup = 0u; sp = 0u; replayActive = false; break;"}
          }
          continue;
        }${glassHitTrack}`}
      }
    } else if (nodeGroup >= 0x01000000u) {
      if (blasSteps >= arrayLength(&shi_cwbvh8_nodes)) {
        replayRequested = true;
        continue;
      }
      blasSteps++;${auditCounters ? "\n      shi_audit_blas += 1u;" : ""}

      let baseN = nodeGroup & 0x00ffffffu;
      let nMask = nodeGroup >> 24u;
      let nb = countTrailingZeros(nMask);
      let remN = nMask & ~(1u << nb);
      if (remN != 0u) {
        if (sp >= ${effectiveStackDepth}u) { replayRequested = true; continue; }
        wg_shi_stack[sp * ${wgSize}u + lid] = baseN | (remN << 24u);
        sp++;
      }
      let curNode = baseN + nb;
      if (curNode >= arrayLength(&shi_cwbvh8_nodes)) { return shi_unresolved_visibility(); }
      nodeGroup = 0u;

      var adjO: vec3f;
      var adjStep: vec3f;
      {
        let p_e = shi_cwbvh8_nodes[curNode].p_e_imask;
        adjO = (bitcast<vec3f>(p_e.xyz) - localOrigin) * localInvDir;
        adjStep = vec3f(
          bitcast<f32>((p_e.w & 0xffu) << 23u),
          bitcast<f32>(((p_e.w >> 8u) & 0xffu) << 23u),
          bitcast<f32>(((p_e.w >> 16u) & 0xffu) << 23u)
        ) * localInvDir;
      }

      ${withWpo ? /* wgsl */ `
      let wpoOrdinal=instPacked&0x0fffffffu;
      let nodeWpo=(shi_instances[wpoOrdinal].flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active();
      var wpoInstance:WorldWpoInstance;
      if nodeWpo{wpoInstance=shi_wpo_instance(wpoOrdinal);}
      let wpoPE=shi_cwbvh8_nodes[curNode].p_e_imask;
      let wpoOrigin=bitcast<vec3f>(wpoPE.xyz);
      let wpoStep=vec3f(bitcast<f32>((wpoPE.w&255u)<<23u),
        bitcast<f32>(((wpoPE.w>>8u)&255u)<<23u),bitcast<f32>(((wpoPE.w>>16u)&255u)<<23u));
      ` : ""}
      // Pack hitIntMask (0..7) | hitLeafMask (8..15) | bestBit (16..23) into 1 VGPR.
      // Use direct constant member loads per half (eliminates 6 select-computed VGPR byte addresses!)
      // and sequential X -> Y -> Z slab reduction so <= 2 q-words stay live simultaneously.
      var hitPacked = 0u;
      var bestT = 3.0e38;

      // Pre-swap quantized Lo/Hi words ONCE per half by ray-direction octant sign:
      // eliminates 6 FMNMX per child x 8 children = 48 instructions per CWBVH-8 node!
      let neg_x = adjStep.x < 0.0;
      let neg_y = adjStep.y < 0.0;
      let neg_z = adjStep.z < 0.0;
      for (var half = 0u; half < 2u; half++) {
        let mw = select(shi_cwbvh8_nodes[curNode].base_meta.w, shi_cwbvh8_nodes[curNode].base_meta.z, half == 0u);
        if (mw == 0u) {
          continue;
        }
        var rxLo: u32; var rxHi: u32;
        var ryLo: u32; var ryHi: u32;
        var rzLo: u32; var rzHi: u32;
        if (half == 0u) {
          rxLo = shi_cwbvh8_nodes[curNode].q_x.x; rxHi = shi_cwbvh8_nodes[curNode].q_x.z;
          ryLo = shi_cwbvh8_nodes[curNode].q_y.x; ryHi = shi_cwbvh8_nodes[curNode].q_y.z;
          rzLo = shi_cwbvh8_nodes[curNode].q_z.x; rzHi = shi_cwbvh8_nodes[curNode].q_z.z;
        } else {
          rxLo = shi_cwbvh8_nodes[curNode].q_x.y; rxHi = shi_cwbvh8_nodes[curNode].q_x.w;
          ryLo = shi_cwbvh8_nodes[curNode].q_y.y; ryHi = shi_cwbvh8_nodes[curNode].q_y.w;
          rzLo = shi_cwbvh8_nodes[curNode].q_z.y; rzHi = shi_cwbvh8_nodes[curNode].q_z.w;
        }
        let qx0 = select(rxLo, rxHi, neg_x);
        let qx1 = select(rxHi, rxLo, neg_x);
        let qy0 = select(ryLo, ryHi, neg_y);
        let qy1 = select(ryHi, ryLo, neg_y);
        let qz0 = select(rzLo, rzHi, neg_z);
        let qz1 = select(rzHi, rzLo, neg_z);
        var remSlots = mw;
        var sh = 0u;
        while (remSlots != 0u) {
          let slotMeta = remSlots & 0xffu;
          if (slotMeta != 0u) {
            var tn = max(bBounds.x, f32((qx0 >> sh) & 0xffu) * adjStep.x + adjO.x);
            var tf = min(bBounds.y, f32((qx1 >> sh) & 0xffu) * adjStep.x + adjO.x);
            tn = max(tn, f32((qy0 >> sh) & 0xffu) * adjStep.y + adjO.y);
            tf = min(tf, f32((qy1 >> sh) & 0xffu) * adjStep.y + adjO.y);
            tn = max(tn, f32((qz0 >> sh) & 0xffu) * adjStep.z + adjO.z);
            tf = min(tf, f32((qz1 >> sh) & 0xffu) * adjStep.z + adjO.z) * 1.00000024;
            ${withWpo ? /* wgsl */ `
            if nodeWpo{
              let qlo=vec3f(f32((rxLo>>sh)&255u),f32((ryLo>>sh)&255u),f32((rzLo>>sh)&255u));
              let qhi=vec3f(f32((rxHi>>sh)&255u),f32((ryHi>>sh)&255u),f32((rzHi>>sh)&255u));
              let span=world_wpo_box_span(wpoOrigin+wpoStep*qlo,wpoOrigin+wpoStep*qhi,wpoInstance,origin,rayDir,bBounds);
              tn=span.x;tf=span.y;
            }` : ""}
            if (tn <= tf) {
              let off = slotMeta & 0x1fu;
              if ((slotMeta & ${GI_CWBVH8_META_INTERNAL_BIT}u) != 0u) {
                hitPacked |= (1u << off);
                if (tn < bestT) {
                  bestT = tn;
                  hitPacked = (hitPacked & 0x0000ffffu) | (off << 16u);
                }
              } else {
                hitPacked |= (1u << (off + 8u));
              }
            }
          }
          remSlots >>= 8u;
          sh += 8u;
        }
      }

      let hitLeafMask = (hitPacked >> 8u) & 0xffu;
      let hitIntMask = hitPacked & 0xffu;
      let bestBit = (hitPacked >> 16u) & 0xffu;
      if (hitLeafMask != 0u) {
        let leafBase = shi_cwbvh8_nodes[curNode].base_meta.y & 0x00ffffffu;
        triGroup = leafBase | (hitLeafMask << 24u);
      }
      if (hitIntMask != 0u) {
        let childBase = shi_cwbvh8_nodes[curNode].base_meta.x & 0x00ffffffu;
        let rem = hitIntMask & ~(1u << bestBit);
        if (rem != 0u) {
          if (sp >= ${effectiveStackDepth}u) { replayRequested = true; continue; }
          wg_shi_stack[sp * ${wgSize}u + lid] = childBase | (rem << 24u);
          sp++;
        }
        nodeGroup = childBase | (1u << (24u + bestBit));
      }
    } else if (outerTriGroup >= 0x01000000u && sp == outerSp) {
      triGroup = outerTriGroup;
      outerTriGroup = 0u;
    } else if (sp > 0u) {
      sp--;
      nodeGroup = wg_shi_stack[sp * ${wgSize}u + lid];
    } else {${glassExitBlock}
      inBlas = false;
      ${tileCandidates ? "if(!useTileCandidates){runLoop = shi_tlas_ascend(lid);}" : "runLoop = shi_tlas_ascend(lid);"}
    }
  }

  let knownDist = ${wantHitDist ? "bestHitDist" : "65000.0"};
  if(missingGeometryT<3.0e38 && (!(${fullyBlocked}) ${wantHitDist?"||missingGeometryT<=knownDist":""})){
    return shi_unresolved_visibility();
  }
  // Proved black with a closer known blocker may legitimately finish. Otherwise
  // retain the proven tint and nearest known distance for exact same-frame alpha.
  // Distance <= -2 is separate from the structural -1 sentinel.
  shi_first_alpha_t = unknownAlphaT;
  let needsAlpha = unknownAlphaT < 3.0e38 ${wantHitDist ? `&& (!(${fullyBlocked}) || unknownAlphaT < knownDist)` : ""};
  let resultDist = select(knownDist, -(knownDist + 2.0), needsAlpha);
  return ${transmissive ? "vec4f(transmittance, resultDist)" : "vec4f(vec3f(transmittance), resultDist)"};
}
`;
}

/**
 * Card I/M6 Shared Arbitrary-Triangle-Mesh Closest-Hit Inline CWBVH-8 Traversal
 * (exact dual-interface exit, TIR and caustic entry/exit/receiver queries).
 *
 * ZERO primitive hacks (no sphere/cylinder hardcoding!): intersects exact quantized CWBVH-8 triangles,
 * returns exact world-space geometric normal `(worldToObject_3x3)^T * cross(e1, e2)` oriented against the
 * ray or outward, `hitT`, `instOrdinal`, and `matSlot`, reusing the exact `encodeInlineShadowGroup` bind group!
 * - `filterOrdinal == 0xffffffffu`: intersects all active instances matching `rayMask` (opaque / refractive).
 * - `filterOrdinal != 0xffffffffu`: intersects ONLY triangles of that single solid instance (for exact exit & TIR!).
 */
export interface GiCwbvh8RefractTraceOptions {
  readonly leanOpaque?: boolean;
  readonly needGeoAttrs?: boolean;
  readonly allowAnyHit?: boolean;
  readonly withWpo?: boolean;
  readonly bankCount?: number;
}

export function giCwbvh8RefractTraceInlineWgsl(
  wgSize = 64,
  groupIndex = 1,
  includeInstanceRecord = true,
  stackDepth = GI_CWBVH8_INLINE_SHADOW_LDS_STACK_DEPTH,
  options: GiCwbvh8RefractTraceOptions = {}
): string {
  const leanOpaque = options.leanOpaque === true;
  const needGeoAttrs = options.needGeoAttrs !== false;
  const allowAnyHit = options.allowAnyHit !== false || !leanOpaque;
  const withWpo = options.withWpo === true;
  const bankCount = options.bankCount ?? 1;
  const effectiveStackDepth = Math.max(1, Math.min(64, Math.floor(stackDepth)));
  return /* wgsl */ `
${includeInstanceRecord ? GPU_INSTANCE_RECORD_WGSL : ""}
${GEOMETRY_QUERY_INSTANCE_WGSL}
${GI_CWBVH8_STRUCTS_WGSL}

struct GiCwbvh8ShadowOptics {
  sigmaAIor: vec4f,
  optMeta: vec4u,
  surfaceMeta: vec4u,
}

struct GiCwbvh8RefractHit {
  hit: bool,
  escaped: bool,
  frontFacing: bool,
  hitT: f32,
  ordinal: u32,
  matSlot: u32,
  origTriIdx: u32,
  dirBase: u32,
  leafRow: u32,
  localPrim: u32,
  baryUV: vec2f,
  worldNormal: vec3f,
}

@group(${groupIndex}) @binding(0) var<storage, read> shi_cwbvh8_nodes: array<GiCwbvh8Node>;
@group(${groupIndex}) @binding(1) var<storage, read> shi_cwbvh8_leaves: array<GiCwbvh8Leaf>;
${giSplitResidentBanksWgsl(groupIndex, 2, 16, bankCount, "shi_v5")}
@group(${groupIndex}) @binding(3) var<storage, read> shi_instance_cwbvh: array<vec4u>;
@group(${groupIndex}) @binding(4) var<storage, read> shi_instances: array<EEngineInstanceRecord>;
@group(${groupIndex}) @binding(5) var<storage, read> shi_transforms: array<GeometryQueryInstance>;
@group(${groupIndex}) @binding(6) var<storage, read> shi_top: array<GiTopNode>;
@group(${groupIndex}) @binding(7) var<storage, read> shi_omm_words: array<u32>;
@group(${groupIndex}) @binding(8) var<storage, read> shi_optics: array<GiCwbvh8ShadowOptics>;
@group(${groupIndex}) @binding(9) var<uniform> shi_limits: vec4u;
@group(${groupIndex}) @binding(10) var<storage, read> shi_cluster_dir: array<u32>;

fn shi_meta_word(word: u32) -> u32 {
  return shi_cluster_dir[word];
}
fn shi_meta_len() -> u32 {
  return arrayLength(&shi_cluster_dir);
}
${giV5ClusterDecodeHelpersWgsl(
  "shi_v5",
  "shi_v5_bank_word",
  "shi_v5_bank_len",
  "shi_meta_word",
  "shi_meta_len"
)}
${withWpo ? /* wgsl */ `
@group(${groupIndex}) @binding(11) var<uniform> shi_wpo_info: vec4u;
${worldWpoVertexWgsl(groupIndex,12,13,14)}
fn shi_wpo_word(at:u32)->u32{return shi_cluster_dir[shi_wpo_info.x+at];}
fn shi_wpo_word_count()->u32{return shi_wpo_info.y;}
${worldWpoAuxReadWgsl("shi_wpo_word","shi_wpo_word_count")}
fn shi_wpo_instance(ord:u32)->WorldWpoInstance{
  let source=shi_instances[ord];
  return WorldWpoInstance(source.current_affine_0,source.current_affine_1,source.current_affine_2,
    source.bounds_min.xyz,source.bounds_max.xyz,eengine_instance_wind_params_bits(source));
}
fn gi_leaf_finite(value:f32)->bool{return (bitcast<u32>(value)&0x7f800000u)!=0x7f800000u;}
${GI_WATERTIGHT_WGSL}
` : ""}

${swOmmEvalTriN3ForBufferWgsl("shi_omm_words", "shi_omm_eval_n3")}

var<workgroup> wg_rfr_stack: array<u32, ${wgSize * effectiveStackDepth}>;
var<workgroup> wg_rfr_ctx: array<u32, ${wgSize * 2}>;

fn rfr_box_span_inv(originInv: vec3f, invDir: vec3f, low: vec3f, high: vec3f, interval: vec2f) -> vec2f {
  let pad = max(max(abs(low), abs(high)), vec3f(1.0)) * 1.0e-5 + vec3f(1.0e-4);
  let t0 = (low - pad) * invDir - originInv;
  let t1 = (high + pad) * invDir - originInv;
  let lo = min(t0, t1);
  let hi = max(t0, t1);
  let tNear = max(interval.x, max(lo.x, max(lo.y, lo.z)));
  let tFar = min(interval.y, min(hi.x, min(hi.y, hi.z))) * 1.00000024;
  return vec2f(tNear, tFar);
}

fn rfr_top_span_inv(originInv: vec3f, invDir: vec3f, interval: vec2f, idx: u32, occMask: u32, reqShadow: bool) -> vec2f {
  let node = shi_top[idx];
  if ((node.occupied & occMask) == 0u || (reqShadow && (node.occupied & 8u) == 0u)) {
    return vec2f(1.0, 0.0);
  }
  return rfr_box_span_inv(originInv, invDir, node.low, node.high, interval);
}

fn rfr_tlas_ascend(lid: u32) -> bool {
  let packed0 = wg_rfr_ctx[lid];
  var tlasNode = packed0 & 0x000fffffu;
  var tlasBitstack = wg_rfr_ctx[${wgSize}u + lid];
  if (tlasBitstack == 0u) {
    return false;
  }
  let tz = countTrailingZeros(tlasBitstack);
  tlasNode = (tlasNode >> tz) ^ 1u;
  tlasBitstack = (tlasBitstack >> tz) ^ 1u;
  wg_rfr_ctx[lid] = (packed0 & 0xfff00000u) | (tlasNode & 0x000fffffu);
  wg_rfr_ctx[${wgSize}u + lid] = tlasBitstack;
  return true;
}

fn rfr_intersect_tri(v0: vec3f, e1: vec3f, e2: vec3f, ro: vec3f, rd: vec3f, tMin: f32, tMax: f32) -> vec3f {
  let pvec = cross(rd, e2);
  let det = dot(e1, pvec);
  if (abs(det) <= 1.0e-12) {
    return vec3f(-1.0, 0.0, 0.0);
  }
  let invDet = 1.0 / det;
  let tvec = ro - v0;
  let u = dot(tvec, pvec) * invDet;
  if (u < -1.0e-5 || u > 1.0 + 1.0e-5) {
    return vec3f(-1.0, 0.0, 0.0);
  }
  let qvec = cross(tvec, e1);
  let v = dot(rd, qvec) * invDet;
  if (v < -1.0e-5 || u + v > 1.0 + 1.0e-5) {
    return vec3f(-1.0, 0.0, 0.0);
  }
  let t = dot(e2, qvec) * invDet;
  if (t < tMin || t > tMax) {
    return vec3f(-1.0, 0.0, 0.0);
  }
  return vec3f(t, clamp(u, 0.0, 1.0), clamp(v, 0.0, 1.0));
}

/**
 * Closest-hit arbitrary-triangle-mesh trace on Merged-CWBVH-8.
 * - \`rayMask\`: bit 0 = opaque, bit 1 = alpha, bit 2 = refractive/transparent.
 * - \`filterOrdinal\`: \`0xffffffffu\` = any instance; otherwise restrict strictly to that instance (dual-interface exit!).
 * - \`requireRefractive\`: when true, require \`shi_optics[matSlot].optMeta.w > 0\` (\`transmission > 0\`).
 */
fn rfr_trace_ray(
  rayOrigin: vec3f,
  rayDir: vec3f,
  tMinIn: f32,
  tMaxIn: f32,
  rayMask: u32,
  filterOrdinal: u32,
  requireRefractive: bool,
  anyHit: bool,
  requireCastsShadow: bool,
  lid: u32
) -> GiCwbvh8RefractHit {
  let tMin = max(tMinIn, 1.0e-4);
  var bestT = max(tMin, tMaxIn);
  if (bestT <= tMin || all(rayDir == vec3f(0.0)) || shi_limits.w == 0u) {
    return GiCwbvh8RefractHit(false, false, false, tMaxIn, 0xffffffffu, 0u, 0u, 0u, 0u, 0u, vec2f(0.0), vec3f(0.0, 1.0, 0.0));
  }

  // Register-slim traversal state (-14 VGPRs live across hot BLAS/triangle loop vs keeping
  // worldInvDir/worldOriginInv/bestLocalN/bestMatSlot/geoAttrs live; matches rfr_trace_compact <= 48 VGPR):
  // - bestOrdinal == 0xffffffffu encodes miss (eliminates hitFound).
  // - curInstPack packs curOrdinal[30:0] | (curIsAlpha << 31) (eliminates curMatSlot & curIsAlpha).
  // - bestLocalN, bestMatSlot, and needGeoAttrs (leaf/triOrig) are decoded ONCE post-loop from bestTriIdx/bestLeafIdx.
  var bestOrdinal = 0xffffffffu;
  var bestTriIdx = 0u;
  ${
    needGeoAttrs
      ? `var bestLeafIdx = 0u;
  var bestBaryUV = vec2f(0.0);`
      : ""
  }
  var inBlas = false;
  var curInstPack = 0u;
  var truncated = false;
  var unresT = 3.0e38;
  var localOrigin = vec3f(0.0);
  var localDir = vec3f(0.0);
  var localInvDir = vec3f(1.0);
  var bBounds = vec2f(tMin, bestT);
  var nodeGroup = 0u;
  var triGroup = 0u;
  var outerTriGroup = 0u;
  var outerSp = 0u;
  var sp = 0u;
  var blasSteps = 0u;
  var runLoop = true;

  ${
    leanOpaque
      ? `{
    let occReqMask = rayMask & 7u;
    let reqShadowMask = ${allowAnyHit ? "requireCastsShadow" : "false"};
    let rootN = shi_top[1];
    if ((rootN.occupied & occReqMask) == 0u || (reqShadowMask && (rootN.occupied & 8u) == 0u)) {
      return GiCwbvh8RefractHit(false, false, false, tMaxIn, 0xffffffffu, 0u, 0u, 0u, 0u, 0u, vec2f(0.0), vec3f(0.0, 1.0, 0.0));
    }
    let safeWDir = select(rayDir, select(vec3f(1.0e-18), vec3f(-1.0e-18), rayDir < vec3f(0.0)), abs(rayDir) < vec3f(1.0e-18));
    let wInvDir = vec3f(1.0) / safeWDir;
    let rootSpan = rfr_box_span_inv(rayOrigin * wInvDir, wInvDir, rootN.low, rootN.high, vec2f(tMin, bestT));
    if (rootSpan.x > rootSpan.y) {
      return GiCwbvh8RefractHit(false, true, false, tMaxIn, 0xffffffffu, 0u, 0u, 0u, 0u, 0u, vec2f(0.0), vec3f(0.0, 1.0, 0.0));
    }
    wg_rfr_ctx[lid] = 1u;
    wg_rfr_ctx[${wgSize}u + lid] = 0u;
  }`
      : `if (filterOrdinal != 0xffffffffu) {
    // Fast direct BLAS entry for single-instance dual-interface exit & TIR (0 TLAS traversal!)
    if (filterOrdinal >= arrayLength(&shi_instance_cwbvh)) {
      return GiCwbvh8RefractHit(false, false, false, tMaxIn, 0xffffffffu, 0u, 0u, 0u, 0u, 0u, vec2f(0.0), vec3f(0.0, 1.0, 0.0));
    }
    let rootNode = shi_instance_cwbvh[filterOrdinal].x;
    let trMaskFlags0 = shi_transforms[filterOrdinal].shardGenerationMaskFlags;
    if (rootNode >= 0xfffffffeu || trMaskFlags0[2] == 0u || (trMaskFlags0[3] & 0x80000000u) != 0u) {
      return GiCwbvh8RefractHit(false, false, false, tMaxIn, 0xffffffffu, 0u, 0u, 0u, 0u, 0u, vec2f(0.0), vec3f(0.0, 1.0, 0.0));
    }
    let r0 = vec4f(shi_transforms[filterOrdinal].worldToObject[0], shi_transforms[filterOrdinal].worldToObject[4], shi_transforms[filterOrdinal].worldToObject[8], shi_transforms[filterOrdinal].worldToObject[3]);
    let r1 = vec4f(shi_transforms[filterOrdinal].worldToObject[1], shi_transforms[filterOrdinal].worldToObject[5], shi_transforms[filterOrdinal].worldToObject[9], shi_transforms[filterOrdinal].worldToObject[7]);
    let r2 = vec4f(shi_transforms[filterOrdinal].worldToObject[2], shi_transforms[filterOrdinal].worldToObject[6], shi_transforms[filterOrdinal].worldToObject[10], shi_transforms[filterOrdinal].worldToObject[11]);
    localOrigin = vec3f(dot(r0.xyz, rayOrigin) + r0.w, dot(r1.xyz, rayOrigin) + r1.w, dot(r2.xyz, rayOrigin) + r2.w);
    localDir = vec3f(dot(r0.xyz, rayDir), dot(r1.xyz, rayDir), dot(r2.xyz, rayDir));
    let safeDir = select(localDir, select(vec3f(1.0e-18), vec3f(-1.0e-18), localDir < vec3f(0.0)), abs(localDir) < vec3f(1.0e-18));
    localInvDir = vec3f(1.0) / safeDir;
    let isAlpha0 = (shi_instances[filterOrdinal].flags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u;
    curInstPack = (filterOrdinal & 0x7fffffffu) | select(0u, 0x80000000u, isAlpha0);
    bBounds = vec2f(tMin, bestT);
    nodeGroup = (rootNode & 0x00ffffffu) | (1u << 24u);
    inBlas = true;
  } else {
    let occReqMask = rayMask & 7u;
    let reqShadowMask = ${allowAnyHit ? "requireCastsShadow" : "false"};
    let rootN = shi_top[1];
    if ((rootN.occupied & occReqMask) == 0u || (reqShadowMask && (rootN.occupied & 8u) == 0u)) {
      return GiCwbvh8RefractHit(false, false, false, tMaxIn, 0xffffffffu, 0u, 0u, 0u, 0u, 0u, vec2f(0.0), vec3f(0.0, 1.0, 0.0));
    }
    let safeWDir = select(rayDir, select(vec3f(1.0e-18), vec3f(-1.0e-18), rayDir < vec3f(0.0)), abs(rayDir) < vec3f(1.0e-18));
    let wInvDir = vec3f(1.0) / safeWDir;
    let rootSpan = rfr_box_span_inv(rayOrigin * wInvDir, wInvDir, rootN.low, rootN.high, vec2f(tMin, bestT));
    if (rootSpan.x > rootSpan.y) {
      return GiCwbvh8RefractHit(false, true, false, tMaxIn, 0xffffffffu, 0u, 0u, 0u, 0u, 0u, vec2f(0.0), vec3f(0.0, 1.0, 0.0));
    }
    wg_rfr_ctx[lid] = 1u;
    wg_rfr_ctx[${wgSize}u + lid] = 0u;
  }`
  }

  let topLimit = clamp(shi_limits.w * 2u, 128u, 1024u);

  while (runLoop) {
    if (!inBlas) {
      // Compute worldInvDir / worldOriginInv strictly inside the TLAS scope so 6 VGPRs stay dead during BLAS traversal.
      let safeWorldDir = select(
        rayDir,
        select(vec3f(1.0e-18), vec3f(-1.0e-18), rayDir < vec3f(0.0)),
        abs(rayDir) < vec3f(1.0e-18)
      );
      let worldInvDir = vec3f(1.0) / safeWorldDir;
      let worldOriginInv = rayOrigin * worldInvDir;
      // Tight register-resident TLAS loop (0 LDS reads/writes per TLAS node; spills ctx ONLY on BLAS entry).
      let packed0 = wg_rfr_ctx[lid];
      var tlasNode = packed0 & 0x000fffffu;
      var topSteps = packed0 >> 20u;
      var tlasBitstack = wg_rfr_ctx[${wgSize}u + lid];
      loop {
        if (topSteps >= topLimit) {
          truncated = true;
          unresT = min(unresT, tMin);
          runLoop = false;
          break;
        }
        topSteps++;
        var descend = false;
        let topN = shi_top[tlasNode];
        let occReqMaskLoop = rayMask & 7u;
        let reqShadowLoop = ${allowAnyHit ? "requireCastsShadow" : "false"};
        if ((topN.occupied & occReqMaskLoop) != 0u && (!reqShadowLoop || (topN.occupied & 8u) != 0u)) {
          if (tlasNode >= shi_limits.w) {
            let worldBox = rfr_box_span_inv(worldOriginInv, worldInvDir, topN.low, topN.high, vec2f(tMin, bestT));
            if (worldBox.x <= worldBox.y) {
              let ordinal = topN.instance;
              let srcFlags = shi_instances[ordinal].flags;
              let isTransparent = (srcFlags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u;
              let isAlpha = (srcFlags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u;
              let instClassMask = select(
                select(${GI_CWBVH8_MASK_OPAQUE}u, ${GI_CWBVH8_MASK_ALPHA_OMM}u, isAlpha),
                ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u,
                isTransparent
              );
              ${
                leanOpaque
                  ? `let okRefr = true;`
                  : `var okRefr = true;
              if (requireRefractive) {
                let matSlot = shi_instances[ordinal].material_handle;
                okRefr = matSlot < arrayLength(&shi_optics) && bitcast<f32>(shi_optics[matSlot].optMeta.w) > 0.01;
              }`
              }
              let okShadow = ${allowAnyHit ? `!requireCastsShadow || (srcFlags & ${GPU_INSTANCE_FLAGS.CastsShadow}u) != 0u` : "true"};
              if ((srcFlags & ${GPU_INSTANCE_FLAGS.Active}u) != 0u && okShadow && (rayMask & instClassMask) != 0u && okRefr) {
                let rootNode = shi_instance_cwbvh[ordinal].x;
                let trMaskFlags = shi_transforms[ordinal].shardGenerationMaskFlags;
                let trValid = trMaskFlags[2] != 0u && (trMaskFlags[3] & 0x80000000u) == 0u;
                if (rootNode == 0xffffffffu || !trValid) {
                  unresT = min(unresT, worldBox.x);
                } else if (rootNode < 0xfffffffeu) {
                  let r0 = vec4f(shi_transforms[ordinal].worldToObject[0], shi_transforms[ordinal].worldToObject[4], shi_transforms[ordinal].worldToObject[8], shi_transforms[ordinal].worldToObject[3]);
                  let r1 = vec4f(shi_transforms[ordinal].worldToObject[1], shi_transforms[ordinal].worldToObject[5], shi_transforms[ordinal].worldToObject[9], shi_transforms[ordinal].worldToObject[7]);
                  let r2 = vec4f(shi_transforms[ordinal].worldToObject[2], shi_transforms[ordinal].worldToObject[6], shi_transforms[ordinal].worldToObject[10], shi_transforms[ordinal].worldToObject[11]);
                  localOrigin = vec3f(dot(r0.xyz, rayOrigin) + r0.w, dot(r1.xyz, rayOrigin) + r1.w, dot(r2.xyz, rayOrigin) + r2.w);
                  localDir = vec3f(dot(r0.xyz, rayDir), dot(r1.xyz, rayDir), dot(r2.xyz, rayDir));
                  let safeDir = select(localDir, select(vec3f(1.0e-18), vec3f(-1.0e-18), localDir < vec3f(0.0)), abs(localDir) < vec3f(1.0e-18));
                  localInvDir = vec3f(1.0) / safeDir;
                  curInstPack = (ordinal & 0x7fffffffu) | select(0u, 0x80000000u, isAlpha);
                  bBounds = worldBox;
                  nodeGroup = (rootNode & 0x00ffffffu) | (1u << 24u);
                  triGroup = 0u;
                  outerTriGroup = 0u;
                  outerSp = 0u;
                  sp = 0u;
                  blasSteps = 0u;
                  wg_rfr_ctx[lid] = (topSteps << 20u) | (tlasNode & 0x000fffffu);
                  wg_rfr_ctx[${wgSize}u + lid] = tlasBitstack;
                  inBlas = true;
                  break;
                }
              }
            }
          } else {
            let li = tlasNode * 2u;
            let ri = li + 1u;
            let ls = rfr_top_span_inv(worldOriginInv, worldInvDir, vec2f(tMin, bestT), li, occReqMaskLoop, reqShadowLoop);
            let rs = rfr_top_span_inv(worldOriginInv, worldInvDir, vec2f(tMin, bestT), ri, occReqMaskLoop, reqShadowLoop);
            let hl = ls.x <= ls.y;
            let hr = rs.x <= rs.y;
            if (hl && hr) {
              tlasBitstack = (tlasBitstack << 1u) | 1u;
              tlasNode = select(ri, li, ls.x <= rs.x);
              descend = true;
            } else if (hl || hr) {
              tlasBitstack = tlasBitstack << 1u;
              tlasNode = select(ri, li, hl);
              descend = true;
            }
          }
        }
        if (!descend) {
          if (tlasBitstack == 0u) {
            runLoop = false;
            break;
          }
          let tz = countTrailingZeros(tlasBitstack);
          tlasNode = (tlasNode >> tz) ^ 1u;
          tlasBitstack = (tlasBitstack >> tz) ^ 1u;
        }
      }
    } else if (triGroup >= 0x01000000u) {
      let shLeafBase = triGroup & 0x00ffffffu;
      let lMask = triGroup >> 24u;
      let lb = countTrailingZeros(lMask);
      triGroup = shLeafBase | ((lMask & ~(1u << lb)) << 24u);

      let leafIdx = shLeafBase + lb;
      let leaf = shi_cwbvh8_leaves[leafIdx];
      if(leaf.directoryBase==0x7ffffffdu){
        ${missingSubtreeSpanWgsl("shi_cwbvh8_leaves","vec2f(bBounds.x,min(bBounds.y,bestT))",
          "rfr_box_span_inv(localOrigin*localInvDir,localInvDir,missingLo,missingHi,missingSpan)",
          withWpo?`let missingOrdinal=curInstPack&0x7fffffffu;
          if((shi_instances[missingOrdinal].flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active()){
            missingSpan=world_wpo_box_span(missingLo,missingHi,shi_wpo_instance(missingOrdinal),rayOrigin,rayDir,vec2f(bBounds.x,min(bBounds.y,bestT)));
          }`:"")}
        if(missingSpan.x<=missingSpan.y){gi_note_missing_leaf(leafIdx);unresT=min(unresT,missingSpan.x);}
        continue;
      }
      if ((leaf.triCount & 0x80000000u) != 0u) {
        let subRoot = leaf.triCount & 0x00ffffffu;
        if (nodeGroup >= 0x01000000u) {
          if (sp < ${effectiveStackDepth}u) {
            wg_rfr_stack[sp * ${wgSize}u + lid] = nodeGroup;
            sp++;
            nodeGroup = 0u;
          } else {
            truncated = true;
            unresT = min(unresT, bBounds.x);
          }
        }
        if (triGroup >= 0x01000000u) {
          outerTriGroup = triGroup;
          outerSp = sp;
          triGroup = 0u;
        }
        nodeGroup = subRoot | (1u << 24u);
        continue;
      }
      let curOrd = curInstPack & 0x7fffffffu;
      let curIsAlpha = (curInstPack & 0x80000000u) != 0u;
      let isFullCluster = (leaf.triCount & 0x40000000u) != 0u;
      let clusterIdx = select((leaf.triCount >> 3u) & 0x03ffffffu, leaf.triCount & 0x3fffffffu, isFullCluster);
      let triCountInLeaf = select(leaf.triCount & 7u, leaf.firstTri & 0xffu, isFullCluster);
      if (triCountInLeaf == 0u) {
        continue;
      }
      let hdrAt = shi_limits.z + clusterIdx * 8u;
      let metaLen = arrayLength(&shi_cluster_dir);
      if (hdrAt >= metaLen || 8u > metaLen - hdrAt) {
        unresT = min(unresT, bBounds.x);
        continue;
      }
      let hw1 = shi_cluster_dir[hdrAt + 1u];
      let cTriCnt = (shi_cluster_dir[hdrAt + 2u] >> 8u) & 0xffu;
      let isHot = (hw1 & 0x20000000u) != 0u;
      var tAt = 0u;
      var leafOk = (hw1 & 0x80000000u) != 0u && cTriCnt > 0u;
      if (leafOk && isHot) {
        let hotBase = shi_cluster_dir[hdrAt + 3u];
        let fTri = leaf.firstTri;
        let sLane =
          ((fTri >> 7u) & 1u) |
          ((fTri >> 14u) & 2u) |
          ((fTri >> 21u) & 4u) |
          ((fTri >> 28u) & 8u) |
          ((leaf.triCount >> 25u) & 16u);
        let subOff = select(sLane * 4u, 0u, isFullCluster);
        leafOk =
          subOff < cTriCnt &&
          triCountInLeaf <= cTriCnt - subOff &&
          hotBase <= metaLen &&
          cTriCnt * 9u <= metaLen - hotBase;
        tAt = hotBase + subOff * 9u;
      }
      if (!leafOk) {
        unresT = min(unresT, bBounds.x);
        continue;
      }
      for (var ci = 0u; ci < triCountInLeaf; ci++) {
        let origLane = select((leaf.firstTri >> (ci * 8u)) & 127u, ci, isFullCluster);
        if (origLane >= cTriCnt) {
          unresT = min(unresT, bBounds.x);
          continue;
        }
        var v0: vec3f;
        var p1: vec3f;
        var p2: vec3f;
        if (isHot) {
          v0 = vec3f(
            bitcast<f32>(shi_cluster_dir[tAt]),
            bitcast<f32>(shi_cluster_dir[tAt + 1u]),
            bitcast<f32>(shi_cluster_dir[tAt + 2u])
          );
          p1 = vec3f(
            bitcast<f32>(shi_cluster_dir[tAt + 3u]),
            bitcast<f32>(shi_cluster_dir[tAt + 4u]),
            bitcast<f32>(shi_cluster_dir[tAt + 5u])
          );
          p2 = vec3f(
            bitcast<f32>(shi_cluster_dir[tAt + 6u]),
            bitcast<f32>(shi_cluster_dir[tAt + 7u]),
            bitcast<f32>(shi_cluster_dir[tAt + 8u])
          );
          tAt += 9u;
        } else {
          let coldTri = shi_v5_load_cluster_tri(0u, shi_limits.z, clusterIdx, origLane);
          if (!coldTri.valid) {
            unresT = min(unresT, bBounds.x);
            continue;
          }
          v0 = coldTri.v0;
          p1 = coldTri.v1;
          p2 = coldTri.v2;
        }
        let e1 = p1 - v0;
        let e2 = p2 - v0;
        ${withWpo ? /* wgsl */ `
        var triHit:vec3f;
        if (shi_instances[curOrd].flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active(){
          let attrs=world_wpo_aux_triangle(leaf.directoryBase,leaf.row,origLane);
          if !attrs.valid{unresT=min(unresT,bBounds.x);continue;}
          let instance=shi_wpo_instance(curOrd);
          let w0=world_wpo_vertex(v0,attrs.normal.x,attrs.color.x,attrs.hasColor,instance);
          let w1=world_wpo_vertex(p1,attrs.normal.y,attrs.color.y,attrs.hasColor,instance);
          let w2=world_wpo_vertex(p2,attrs.normal.z,attrs.color.z,attrs.hasColor,instance);
          let exact=gi_watertight_intersect(w0,w1,w2,gi_watertight_setup(rayOrigin,rayDir),bBounds.x,min(bBounds.y,bestT));
          if exact.unknown{unresT=min(unresT,bBounds.x);continue;}
          if !exact.accepted{continue;}
          triHit=vec3f(exact.t,exact.barycentrics);
        }else{triHit=rfr_intersect_tri(v0,e1,e2,localOrigin,localDir,bBounds.x,min(bBounds.y,bestT));}
        ` : "let triHit = rfr_intersect_tri(v0, e1, e2, localOrigin, localDir, bBounds.x, min(bBounds.y, bestT));"}
        if (triHit.x > 0.0 && triHit.x < bestT) {
          if (curIsAlpha) {
            let origTri = shi_v5_cluster_orig_tri(0u, shi_limits.z, clusterIdx, origLane);
            if (origTri == 0xffffffffu) {
              unresT = min(unresT, triHit.x);
              continue;
            }
            var ommState = 3u;
            var ommBase = 0xffffffffu;
            var ommTriBase = 0u;
            let ommWords = arrayLength(&shi_omm_words);
            if (ommWords >= 4u && shi_omm_words[0u] == 0x4f4d4d33u) {
              if (curOrd < min(shi_omm_words[1u], (ommWords - 2u) / 2u)) {
                ommBase = shi_omm_words[2u + curOrd * 2u];
                ommTriBase = shi_omm_words[3u + curOrd * 2u];
              }
            }
            if (ommWords >= 4u && ommBase <= ommWords - 4u && origTri >= ommTriBase) {
              ommState = shi_omm_eval_n3(ommBase, origTri - ommTriBase, triHit.y, triHit.z);
            }
            if (ommState == 0u) {continue;}
            if (ommState != 1u) {
              unresT=min(unresT,triHit.x);
              continue;
            }
          }
          bestT = triHit.x;
          if (${allowAnyHit ? "anyHit" : "false"}) {
            return GiCwbvh8RefractHit(true, false, false, bestT, curOrd, shi_instances[curOrd].material_handle, 0u, 0u, 0u, 0u, vec2f(0.0), vec3f(0.0, 1.0, 0.0));
          }
          bBounds.y = min(bBounds.y, bestT);
          bestOrdinal = curOrd;
          bestTriIdx = (clusterIdx << 7u) | origLane;
          ${
            needGeoAttrs
              ? `bestLeafIdx = leafIdx;
          bestBaryUV = triHit.yz;`
              : ""
          }
        }
      }
    } else if (nodeGroup >= 0x01000000u) {
      if (blasSteps >= max(shi_limits.y, arrayLength(&shi_cwbvh8_nodes))) {
        truncated = true;
        unresT = min(unresT, bBounds.x);
        nodeGroup = 0u;
        outerTriGroup = 0u;
        outerSp = 0u;
        sp = 0u;
        continue;
      }
      blasSteps++;
      let baseN = nodeGroup & 0x00ffffffu;
      let nMask = nodeGroup >> 24u;
      let nb = countTrailingZeros(nMask);
      let remN = nMask & ~(1u << nb);
      if (remN != 0u) {
        if (sp < ${effectiveStackDepth}u) {
          wg_rfr_stack[sp * ${wgSize}u + lid] = baseN | (remN << 24u);
          sp++;
        } else {
          truncated = true;
          unresT = min(unresT, bBounds.x);
        }
      }
      let curNode = baseN + nb;
      nodeGroup = 0u;
      // Scoped direct member loads (matches sh_trace_shadow_ray / rfr_trace_compact): avoids pinning the full
      // 80 B (20 VGPR) CWBVH-8 node struct live across the 2-half slab loop, eliminating Turing register spill.
      var adjO: vec3f;
      var adjStep: vec3f;
      {
        let p_e = shi_cwbvh8_nodes[curNode].p_e_imask;
        adjO = (bitcast<vec3f>(p_e.xyz) - localOrigin) * localInvDir;
        adjStep = vec3f(
          bitcast<f32>((p_e.w & 0xffu) << 23u),
          bitcast<f32>(((p_e.w >> 8u) & 0xffu) << 23u),
          bitcast<f32>(((p_e.w >> 16u) & 0xffu) << 23u)
        ) * localInvDir;
      }
      ${withWpo ? /* wgsl */ `
      let wpoOrdinal=curInstPack&0x7fffffffu;
      let nodeWpo=(shi_instances[wpoOrdinal].flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active();
      var wpoInstance:WorldWpoInstance;
      if nodeWpo{wpoInstance=shi_wpo_instance(wpoOrdinal);}
      let wpoPE=shi_cwbvh8_nodes[curNode].p_e_imask;
      let wpoOrigin=bitcast<vec3f>(wpoPE.xyz);
      let wpoStep=vec3f(bitcast<f32>((wpoPE.w&255u)<<23u),
        bitcast<f32>(((wpoPE.w>>8u)&255u)<<23u),bitcast<f32>(((wpoPE.w>>16u)&255u)<<23u));
      ` : ""}
      let negX = adjStep.x < 0.0;
      let negY = adjStep.y < 0.0;
      let negZ = adjStep.z < 0.0;
      var hitPacked = 0u;
      var nearChildT = 3.0e38;
      let curFar = min(bBounds.y, bestT);
      for (var half = 0u; half < 2u; half++) {
        let mw = select(shi_cwbvh8_nodes[curNode].base_meta.w, shi_cwbvh8_nodes[curNode].base_meta.z, half == 0u);
        if (mw == 0u) {
          continue;
        }
        var qxLo: u32; var qxHi: u32;
        var qyLo: u32; var qyHi: u32;
        var qzLo: u32; var qzHi: u32;
        if (half == 0u) {
          qxLo = shi_cwbvh8_nodes[curNode].q_x.x; qxHi = shi_cwbvh8_nodes[curNode].q_x.z;
          qyLo = shi_cwbvh8_nodes[curNode].q_y.x; qyHi = shi_cwbvh8_nodes[curNode].q_y.z;
          qzLo = shi_cwbvh8_nodes[curNode].q_z.x; qzHi = shi_cwbvh8_nodes[curNode].q_z.z;
        } else {
          qxLo = shi_cwbvh8_nodes[curNode].q_x.y; qxHi = shi_cwbvh8_nodes[curNode].q_x.w;
          qyLo = shi_cwbvh8_nodes[curNode].q_y.y; qyHi = shi_cwbvh8_nodes[curNode].q_y.w;
          qzLo = shi_cwbvh8_nodes[curNode].q_z.y; qzHi = shi_cwbvh8_nodes[curNode].q_z.w;
        }
        // Octant-sign pre-swap eliminates 48 min/max ALU ops per 8-wide BLAS node!
        let qxNear = select(qxLo, qxHi, negX);
        let qxFar  = select(qxHi, qxLo, negX);
        let qyNear = select(qyLo, qyHi, negY);
        let qyFar  = select(qyHi, qyLo, negY);
        let qzNear = select(qzLo, qzHi, negZ);
        let qzFar  = select(qzHi, qzLo, negZ);
        var remSlots = mw;
        var sh = 0u;
        while (remSlots != 0u) {
          let slotMeta = remSlots & 0xffu;
          if (slotMeta != 0u) {
            var tn = max(bBounds.x, fma(f32((qxNear >> sh) & 0xffu), adjStep.x, adjO.x));
            var tf = min(curFar, fma(f32((qxFar >> sh) & 0xffu), adjStep.x, adjO.x));
            tn = max(tn, fma(f32((qyNear >> sh) & 0xffu), adjStep.y, adjO.y));
            tf = min(tf, fma(f32((qyFar >> sh) & 0xffu), adjStep.y, adjO.y));
            tn = max(tn, fma(f32((qzNear >> sh) & 0xffu), adjStep.z, adjO.z));
            tf = min(tf, fma(f32((qzFar >> sh) & 0xffu), adjStep.z, adjO.z)) * 1.00000024;
            ${withWpo ? /* wgsl */ `
            if nodeWpo{
              let qlo=vec3f(f32((qxLo>>sh)&255u),f32((qyLo>>sh)&255u),f32((qzLo>>sh)&255u));
              let qhi=vec3f(f32((qxHi>>sh)&255u),f32((qyHi>>sh)&255u),f32((qzHi>>sh)&255u));
              let span=world_wpo_box_span(wpoOrigin+wpoStep*qlo,wpoOrigin+wpoStep*qhi,wpoInstance,rayOrigin,rayDir,vec2f(bBounds.x,curFar));
              tn=span.x;tf=span.y;
            }` : ""}
            if (tn <= tf) {
              let off = slotMeta & 0x1fu;
              if ((slotMeta & ${GI_CWBVH8_META_INTERNAL_BIT}u) != 0u) {
                hitPacked |= (1u << off);
                if (tn < nearChildT) {
                  nearChildT = tn;
                  hitPacked = (hitPacked & 0x0000ffffu) | (off << 16u);
                }
              } else {
                hitPacked |= (1u << (off + 8u));
              }
            }
          }
          remSlots >>= 8u;
          sh += 8u;
        }
      }
      let hitLeafMask = (hitPacked >> 8u) & 0xffu;
      let hitIntMask = hitPacked & 0xffu;
      let bestBit = (hitPacked >> 16u) & 0xffu;
      if (hitLeafMask != 0u) {
        triGroup = (shi_cwbvh8_nodes[curNode].base_meta.y & 0x00ffffffu) | (hitLeafMask << 24u);
      }
      if (hitIntMask != 0u) {
        let childBase = shi_cwbvh8_nodes[curNode].base_meta.x & 0x00ffffffu;
        let rem = hitIntMask & ~(1u << bestBit);
        if (rem != 0u) {
          if (sp < ${effectiveStackDepth}u) {
            wg_rfr_stack[sp * ${wgSize}u + lid] = childBase | (rem << 24u);
            sp++;
          } else {
            truncated = true;
            unresT = min(unresT, bBounds.x);
          }
        }
        nodeGroup = childBase | (1u << (24u + bestBit));
      }
    } else if (outerTriGroup >= 0x01000000u && sp == outerSp) {
      triGroup = outerTriGroup;
      outerTriGroup = 0u;
    } else if (sp > 0u) {
      sp--;
      nodeGroup = wg_rfr_stack[sp * ${wgSize}u + lid];
    } else {
      ${leanOpaque ? "" : `if (filterOrdinal != 0xffffffffu) { break; }`}
      inBlas = false;
      runLoop = rfr_tlas_ascend(lid);
    }
  }

  // R2.02: Never finalize a candidate hit when finite-stack/step truncation or a missing instance
  // left an unvisited interval at or nearer than bestT; unresolved must never be reported as escaped.
  let unresolvedBeforeBest = unresT < 3.0e38 && (bestOrdinal == 0xffffffffu || unresT <= bestT);
  let hitFound = bestOrdinal != 0xffffffffu && !unresolvedBeforeBest;
  var result: GiCwbvh8RefractHit;
  result.hit = hitFound;
  result.escaped = !hitFound && !truncated && !unresolvedBeforeBest;
  result.frontFacing = false;
  result.hitT = select(tMaxIn, bestT, hitFound);
  result.ordinal = bestOrdinal;
  result.matSlot = 0u;
  result.origTriIdx = 0u;
  result.dirBase = 0u;
  result.leafRow = 0u;
  result.localPrim = 0u;
  result.baryUV = ${needGeoAttrs ? "bestBaryUV" : "vec2f(0.0)"};
  result.worldNormal = vec3f(0.0, 1.0, 0.0);
  if (hitFound) {
    let ord = bestOrdinal;
    let ordFlags = shi_instances[ord].flags;
    result.matSlot = shi_instances[ord].material_handle;
    let bestClusterIdx = bestTriIdx >> 7u;
    let bestOrigLane = bestTriIdx & 127u;
    let hitTri = shi_v5_load_cluster_tri(0u, shi_limits.z, bestClusterIdx, bestOrigLane);
    if (!hitTri.valid) {
      result.hit = false;
      result.escaped = false;
      return result;
    }
    let hv0 = hitTri.v0;
    let he1 = hitTri.v1 - hv0;
    let he2 = hitTri.v2 - hv0;
    let bestLocalN = cross(he1, he2);
    ${
      needGeoAttrs
        ? `let bestLeaf = shi_cwbvh8_leaves[bestLeafIdx];
    let bestOrigTri = shi_v5_cluster_orig_tri(0u, shi_limits.z, bestClusterIdx, bestOrigLane);
    if (bestOrigTri == 0xffffffffu) {
      result.hit = false;
      result.escaped = false;
      return result;
    }
    result.origTriIdx = bestOrigTri;
    result.dirBase = bestLeaf.directoryBase;
    result.leafRow = bestLeaf.row;
    result.localPrim = bestOrigLane;`
        : `if ((ordFlags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u) {
      let bestOrigTri = shi_v5_cluster_orig_tri(0u, shi_limits.z, bestClusterIdx, bestOrigLane);
      if (bestOrigTri == 0xffffffffu) {
        result.hit = false;
        result.escaped = false;
        return result;
      }
      result.origTriIdx = bestOrigTri;
    }`
    }
    let m0 = vec3f(shi_transforms[ord].worldToObject[0], shi_transforms[ord].worldToObject[1], shi_transforms[ord].worldToObject[2]);
    let m1 = vec3f(shi_transforms[ord].worldToObject[4], shi_transforms[ord].worldToObject[5], shi_transforms[ord].worldToObject[6]);
    let m2 = vec3f(shi_transforms[ord].worldToObject[8], shi_transforms[ord].worldToObject[9], shi_transforms[ord].worldToObject[10]);
    var wn = vec3f(dot(m0, bestLocalN), dot(m1, bestLocalN), dot(m2, bestLocalN));
    if ((ordFlags & ${GPU_INSTANCE_FLAGS.MirrorHandedness}u) != 0u) {
      wn = -wn;
    }
    ${withWpo ? /* wgsl */ `
    if (ordFlags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active(){
      let firstTri=shi_v5_cluster_first_tri(0u,shi_limits.z,bestClusterIdx);
      if firstTri==0xffffffffu{result.hit=false;result.escaped=false;return result;}
      let attrs=world_wpo_aux_triangle_from_index(firstTri+bestOrigLane,bestOrigLane);
      if !attrs.valid{result.hit=false;result.escaped=false;return result;}
      let instance=shi_wpo_instance(ord);
      let w0=world_wpo_vertex(hv0,attrs.normal.x,attrs.color.x,attrs.hasColor,instance);
      let w1=world_wpo_vertex(hitTri.v1,attrs.normal.y,attrs.color.y,attrs.hasColor,instance);
      let w2=world_wpo_vertex(hitTri.v2,attrs.normal.z,attrs.color.z,attrs.hasColor,instance);
      wn=cross(w1-w0,w2-w0);
      if !(dot(wn,wn)>1.0e-18){result.hit=false;result.escaped=false;return result;}
    }` : ""}
    let wLen2 = dot(wn, wn);
    result.worldNormal = select(vec3f(0.0, 1.0, 0.0), wn * inverseSqrt(wLen2), wLen2 > 1.0e-18);
    let isDoubleSided = (ordFlags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u;
    result.frontFacing = isDoubleSided || dot(result.worldNormal, rayDir) <= 0.0;
  }
  return result;
}

fn rfr_trace_closest_hit(
  rayOrigin: vec3f,
  rayDir: vec3f,
  tMinIn: f32,
  tMaxIn: f32,
  rayMask: u32,
  filterOrdinal: u32,
  requireRefractive: bool,
  lid: u32
) -> GiCwbvh8RefractHit {
  return rfr_trace_ray(rayOrigin, rayDir, tMinIn, tMaxIn, rayMask, filterOrdinal, requireRefractive, false, false, lid);
}
`;
}

/**
 * WebGPU Core (<= 8 storage buffers per shader stage) inline Merged-CWBVH-8 ray tracer with
 * barycentric smooth vertex-normal interpolation and SW-OMM cutout support.
 *
 * Uses strictly 4 read-only storage buffers (`nodes`, `leaves`, `tris`, `shi_core_meta`) +
 * 1 uniform buffer (`shi_core_cfg`) in `@group(groupIndex)`, leaving >= 4 storage buffers for `@group(0)`.
 */
export function giCwbvh8RefractTraceCore8InlineWgsl(
  wgSize = 64,
  groupIndex = 1,
  stackDepth = GI_CWBVH8_INLINE_SHADOW_LDS_STACK_DEPTH,
  withAlphaCandidateHit = false,
  withWpo = false,
  alphaFrontier = false,
  exactZeroNear = false,
  bankCount = 1,
  canonicalOrdinary = false,
  coneClusterLodMinT = 0,
  coneAlphaClusterLod = false,
  dynamicConeLod = false,
  coneAlphaClusterLodMinT = 6.0
): string {
  if(canonicalOrdinary&&(!withAlphaCandidateHit||withWpo||alphaFrontier))throw new Error("Canonical raw ordinary requires complete zero-Alpha static geometry");
  const effectiveStackDepth = Math.max(1, Math.min(64, Math.floor(stackDepth)));
  const ldsReplay = effectiveStackDepth >= 8;
  const coneMinTExpr = dynamicConeLod ? "rfr_cone_lod_min_t" : coneClusterLodMinT.toFixed(3);
  const coneAlphaMinTExpr = coneAlphaClusterLodMinT.toFixed(3);
  const coneInstRatioExpr = dynamicConeLod
    ? (coneAlphaClusterLod ? "select(rfr_cone_lod_inst_ratio, 0.24, isAlpha)" : "rfr_cone_lod_inst_ratio")
    : (coneAlphaClusterLod ? "select(0.42, 0.24, isAlpha)" : "0.42");
  const coneLeafRatioExpr = dynamicConeLod ? "rfr_cone_lod_leaf_ratio" : "0.45";
  return /* wgsl */ `
${GI_CWBVH8_STRUCTS_WGSL}
${
  dynamicConeLod && coneClusterLodMinT > 0
    ? `
var<private> rfr_cone_lod_min_t: f32 = ${coneClusterLodMinT.toFixed(3)};
var<private> rfr_cone_lod_inst_ratio: f32 = 0.42;
var<private> rfr_cone_lod_leaf_ratio: f32 = 0.45;
`
    : ""
}

struct GiCwbvh8ShadowOptics {
  sigmaAIor: vec4f,
  optMeta: vec4u,
  surfaceMeta: vec4u,
}

struct GiCore8MetaConfig {
  limits: vec4u,   // x = instanceCount, y = maxBlasSteps, z = clusterHeaderRelWordOff, w = leafCount
  offsets0: vec4u, // x = topWordOff, y = instCwbvhWordOff, z = instancesWordOff, w = transformsWordOff
  offsets1: vec4u, // x = opticsWordOff, y = ommWordOff, z = directoryWordOff, w = outerClusterCount
  counts: vec4u,   // x = instCwbvhCount, y = opticsCount, z = ommWordCount, w = smoothNormalsFlag
  offsets2: vec4u, // x = physToOrdWordOff, y = physToOrdCount, z/w = authored profile
  ${withWpo ? "offsets3: vec4u, // x/y = compact WPO aux arena word offset/count" : ""}
}

struct GiCwbvh8RefractHit {
  hit: bool,
  escaped: bool,
  frontFacing: bool,
  hitT: f32,
  ordinal: u32,
  matSlot: u32,
  origTriIdx: u32,
  baryUV: vec2f,
  worldNormal: vec3f,
  worldGeomNormal: vec3f,
}

@group(${groupIndex}) @binding(0) var<storage, read> shi_cwbvh8_nodes: array<GiCwbvh8Node>;
@group(${groupIndex}) @binding(1) var<storage, read> shi_cwbvh8_leaves: array<GiCwbvh8Leaf>;
${giSplitResidentBanksWgsl(groupIndex, 2, 14, bankCount, "shi_core_v5")}
@group(${groupIndex}) @binding(3) var<storage, read> shi_core_meta: array<u32>;
@group(${groupIndex}) @binding(4) var<uniform> shi_core_cfg: GiCore8MetaConfig;

fn shi_core_meta_word(word: u32) -> u32 {
  return shi_core_meta[word];
}
fn shi_core_meta_len() -> u32 {
  return arrayLength(&shi_core_meta);
}
${giV5ClusterDecodeHelpersWgsl(
  "shi_core_v5",
  "shi_core_v5_bank_word",
  "shi_core_v5_bank_len",
  "shi_core_meta_word",
  "shi_core_meta_len"
)}
fn shi_core_meta_base() -> u32 {
  return shi_core_cfg.offsets1.z + shi_core_cfg.limits.z;
}
fn shi_core_load_cluster_tri(clusterIdx: u32, origLane: u32) -> shi_core_v5_ClusterTri {
  if (clusterIdx >= shi_core_cfg.offsets1.w) {
    var invalid: shi_core_v5_ClusterTri;
    return invalid;
  }
  return shi_core_v5_load_cluster_tri(shi_core_cfg.offsets1.z, shi_core_meta_base(), clusterIdx, origLane);
}
fn shi_core_cluster_orig_tri(clusterIdx: u32, origLane: u32) -> u32 {
  if (clusterIdx >= shi_core_cfg.offsets1.w) {
    return 0xffffffffu;
  }
  return shi_core_v5_cluster_orig_tri(shi_core_cfg.offsets1.z, shi_core_meta_base(), clusterIdx, origLane);
}
fn shi_core_cluster_first_tri(clusterIdx: u32) -> u32 {
  if (clusterIdx >= shi_core_cfg.offsets1.w) {
    return 0xffffffffu;
  }
  return shi_core_v5_cluster_first_tri(shi_core_cfg.offsets1.z, shi_core_meta_base(), clusterIdx);
}

${withWpo ? /* wgsl */ `
${worldWpoVertexWgsl(groupIndex,11,12,13)}
fn shi_wpo_word(at:u32)->u32{return shi_core_meta[shi_core_cfg.offsets3.x+at];}
fn shi_wpo_word_count()->u32{return shi_core_cfg.offsets3.y;}
${worldWpoAuxReadWgsl("shi_wpo_word","shi_wpo_word_count")}
fn shi_wpo_affine(ord:u32,word:u32)->vec4f{
  let base=shi_core_cfg.offsets0.z+ord*44u+word;
  return bitcast<vec4f>(vec4u(shi_core_meta[base],shi_core_meta[base+1u],
    shi_core_meta[base+2u],shi_core_meta[base+3u]));
}
fn shi_wpo_instance(ord:u32)->WorldWpoInstance{
  let bmin=shi_wpo_affine(ord,${GPU_INSTANCE_RECORD_OFFSETS.bounds_min/4}u);
  let bmax=shi_wpo_affine(ord,${GPU_INSTANCE_RECORD_OFFSETS.bounds_max/4}u);
  return WorldWpoInstance(
    shi_wpo_affine(ord,${GPU_INSTANCE_RECORD_OFFSETS.current_affine/4}u),
    shi_wpo_affine(ord,${GPU_INSTANCE_RECORD_OFFSETS.current_affine/4+4}u),
    shi_wpo_affine(ord,${GPU_INSTANCE_RECORD_OFFSETS.current_affine/4+8}u),
    bmin.xyz,bmax.xyz,bitcast<u32>(bmax.w));
}
` : ""}
${withWpo||canonicalOrdinary?`fn gi_leaf_finite(value:f32)->bool{return (bitcast<u32>(value)&0x7f800000u)!=0x7f800000u;}
${GI_WATERTIGHT_WGSL}`:""}

fn shi_optics_count() -> u32 {
  return shi_core_cfg.counts.y;
}

fn shi_phys_to_ord(physSlot: u32) -> u32 {
  if (physSlot >= shi_core_cfg.offsets2.y) {
    return 0xffffffffu;
  }
  return shi_core_meta[shi_core_cfg.offsets2.x + physSlot];
}

fn shi_load_optics(slot: u32) -> GiCwbvh8ShadowOptics {
  let b = shi_core_cfg.offsets1.x + slot * 12u;
  return GiCwbvh8ShadowOptics(
    vec4f(
      bitcast<f32>(shi_core_meta[b]),
      bitcast<f32>(shi_core_meta[b + 1u]),
      bitcast<f32>(shi_core_meta[b + 2u]),
      bitcast<f32>(shi_core_meta[b + 3u])
    ),
    vec4u(
      shi_core_meta[b + 4u],
      shi_core_meta[b + 5u],
      shi_core_meta[b + 6u],
      shi_core_meta[b + 7u]
    ),
    vec4u(
      shi_core_meta[b + 8u],
      shi_core_meta[b + 9u],
      shi_core_meta[b + 10u],
      shi_core_meta[b + 11u]
    )
  );
}

fn shi_load_top(idx: u32) -> GiTopNode {
  let b = shi_core_cfg.offsets0.x + idx * 8u;
  return GiTopNode(
    vec3f(
      bitcast<f32>(shi_core_meta[b]),
      bitcast<f32>(shi_core_meta[b + 1u]),
      bitcast<f32>(shi_core_meta[b + 2u])
    ),
    shi_core_meta[b + 3u],
    vec3f(
      bitcast<f32>(shi_core_meta[b + 4u]),
      bitcast<f32>(shi_core_meta[b + 5u]),
      bitcast<f32>(shi_core_meta[b + 6u])
    ),
    shi_core_meta[b + 7u]
  );
}

fn shi_inst_root_node(ord: u32) -> u32 {
  return shi_core_meta[shi_core_cfg.offsets0.y + ord * 4u];
}

fn shi_inst_mat_slot(ord: u32) -> u32 {
  return shi_core_meta[shi_core_cfg.offsets0.z + ord * 44u + 1u];
}

fn shi_inst_flags(ord: u32) -> u32 {
  return shi_core_meta[shi_core_cfg.offsets0.z + ord * 44u + 2u];
}

fn shi_w2o_elem(ord: u32, idx: u32) -> f32 {
  return bitcast<f32>(shi_core_meta[shi_core_cfg.offsets0.w + ord * 32u + 12u + idx]);
}

fn shi_tr_valid(ord: u32) -> bool {
  let b = shi_core_cfg.offsets0.w + ord * 32u + 30u;
  return shi_core_meta[b] != 0u && (shi_core_meta[b + 1u] & 0x80000000u) == 0u;
}

fn sw_omm_word_at(idx: u32) -> u32 {
  if (idx >= shi_core_cfg.counts.z) { return 0u; }
  return shi_core_meta[shi_core_cfg.offsets1.y + idx];
}

fn sw_omm_word_count() -> u32 {
  return shi_core_cfg.counts.z;
}

${swOmmEvalTriN3ForWordsWgsl("shi_omm_eval_core8_n3")}

fn rfr_alpha_omm_state(ordinal: u32, original: u32, barycentric: vec2f) -> u32 {
  let omm_len = shi_core_cfg.counts.z;
  var base = 0xffffffffu;
  var first = 0u;
  if (omm_len >= 4u && sw_omm_word_at(0u) == ${SW_OMM_INSTANCE_TABLE_MAGIC}u) {
    if (ordinal < min(sw_omm_word_at(1u), (omm_len - 2u) / 2u)) {
      base = sw_omm_word_at(2u + ordinal * 2u);
      first = sw_omm_word_at(3u + ordinal * 2u);
    }
  }
  if (omm_len < 4u || base > omm_len - 4u || original < first) {
    return SW_OMM_STATE_UNKNOWN_OPAQUE;
  }
  return shi_omm_eval_core8_n3(base, original - first, barycentric.x, barycentric.y);
}

fn rfr_inst_has_omm(ordinal: u32) -> bool {
  let omm_len = shi_core_cfg.counts.z;
  if (omm_len < 4u || sw_omm_word_at(0u) != ${SW_OMM_INSTANCE_TABLE_MAGIC}u) {
    return false;
  }
  if (ordinal >= min(sw_omm_word_at(1u), (omm_len - 2u) / 2u)) {
    return false;
  }
  return sw_omm_word_at(2u + ordinal * 2u) <= omm_len - 4u;
}

fn shi_oct_decode_snorm(e: vec2f) -> vec3f {
  var v = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (v.z < 0.0) {
    let oldXY = v.xy;
    v.x = (1.0 - abs(oldXY.y)) * select(-1.0, 1.0, oldXY.x >= 0.0);
    v.y = (1.0 - abs(oldXY.x)) * select(-1.0, 1.0, oldXY.y >= 0.0);
  }
  return v;
}

var<workgroup> wg_rfr_stack: array<u32, ${wgSize * effectiveStackDepth}>;
var<workgroup> wg_rfr_ctx: array<u32, ${wgSize * 2}>;

fn rfr_box_span_inv(originInv: vec3f, invDir: vec3f, low: vec3f, high: vec3f, interval: vec2f) -> vec2f {
  let pad = max(max(abs(low), abs(high)), vec3f(1.0)) * 1.0e-5 + vec3f(1.0e-4);
  let t0 = (low - pad) * invDir - originInv;
  let t1 = (high + pad) * invDir - originInv;
  let lo = min(t0, t1);
  let hi = max(t0, t1);
  let tNear = max(interval.x, max(lo.x, max(lo.y, lo.z)));
  let tFar = min(interval.y, min(hi.x, min(hi.y, hi.z))) * 1.00000024;
  return vec2f(tNear, tFar);
}

fn rfr_top_span_inv(
  originInv: vec3f,
  invDir: vec3f,
  tMin: f32,
  bestT: f32,
  alphaClipT: f32,
  idx: u32,
  mask: u32,
  opaqueOnlyMask: u32,
  noSceneOmm: bool,
  reqShadow: bool
) -> vec2f {
  let b = shi_core_cfg.offsets0.x + idx * 8u;
  let occ = shi_core_meta[b + 7u];
  if ((occ & mask) == 0u || (reqShadow && (occ & 8u) == 0u)) {
    return vec2f(1.0, 0.0);
  }
  let pureUnbackedAlpha = noSceneOmm && (occ & opaqueOnlyMask) == 0u;
  let hiT = select(bestT, alphaClipT, pureUnbackedAlpha);
  let low = vec3f(bitcast<f32>(shi_core_meta[b]), bitcast<f32>(shi_core_meta[b + 1u]), bitcast<f32>(shi_core_meta[b + 2u]));
  let high = vec3f(bitcast<f32>(shi_core_meta[b + 4u]), bitcast<f32>(shi_core_meta[b + 5u]), bitcast<f32>(shi_core_meta[b + 6u]));
  return rfr_box_span_inv(originInv, invDir, low, high, vec2f(tMin, hiT));
}

fn rfr_tlas_ascend(lid: u32) -> bool {
  let packed0 = wg_rfr_ctx[lid];
  var tlasNode = packed0 & 0x000fffffu;
  var tlasBitstack = wg_rfr_ctx[${wgSize}u + lid];
  if (tlasBitstack == 0u) {
    return false;
  }
  let tz = countTrailingZeros(tlasBitstack);
  tlasNode = (tlasNode >> tz) ^ 1u;
  tlasBitstack = (tlasBitstack >> tz) ^ 1u;
  wg_rfr_ctx[lid] = (packed0 & 0xfff00000u) | (tlasNode & 0x000fffffu);
  wg_rfr_ctx[${wgSize}u + lid] = tlasBitstack;
  return true;
}

fn rfr_intersect_tri(v0: vec3f, e1: vec3f, e2: vec3f, ro: vec3f, rd: vec3f, tMin: f32, tMax: f32) -> vec3f {
  let pvec = cross(rd, e2);
  let det = dot(e1, pvec);
  if (abs(det) <= 1.0e-12) {
    return vec3f(-1.0, 0.0, 0.0);
  }
  let invDet = 1.0 / det;
  let tvec = ro - v0;
  let u = dot(tvec, pvec) * invDet;
  if (u < -1.0e-5 || u > 1.0 + 1.0e-5) {
    return vec3f(-1.0, 0.0, 0.0);
  }
  let qvec = cross(tvec, e1);
  let v = dot(rd, qvec) * invDet;
  if (v < -1.0e-5 || u + v > 1.0 + 1.0e-5) {
    return vec3f(-1.0, 0.0, 0.0);
  }
  let t = dot(e2, qvec) * invDet;
  if (t < tMin || t > tMax) {
    return vec3f(-1.0, 0.0, 0.0);
  }
  return vec3f(t, clamp(u, 0.0, 1.0), clamp(v, 0.0, 1.0));
}

const RFR_QUERY_HIT: u32 = 0u;
const RFR_QUERY_ALPHA: u32 = 1u;
const RFR_QUERY_UNRESOLVED: u32 = 2u;
const RFR_QUERY_MISS: u32 = 3u;

struct RfrQueryResult {
  // Positive IEEE-754 distance bits, instance ordinal, frame-local cache triangle.
  key: vec3u,
  status: u32,
  barycentric: vec2f,
  directoryBase: u32,
  leafRow: u32,
  originalAndLocal: u32,
  ${canonicalOrdinary?"originalPrimitive:u32,front:u32,":""}
}

${withAlphaCandidateHit ? /* wgsl */ `
fn rfr_alpha_candidate_hit(candidate: RfrQueryResult) -> GiSceneHit {
  var hit: GiSceneHit;
  if ((candidate.status != RFR_QUERY_ALPHA && candidate.status != RFR_QUERY_HIT) || candidate.directoryBase == 0xffffffffu) { return hit; }
  let ordinal = candidate.key.y;
  let instance = shi_core_cfg.offsets0.z + ordinal * ${GPU_INSTANCE_RECORD_STRIDE / 4}u;
  // Known hits retain exact identity/address in the existing record but are not
  // candidates for the Native coverage route.
  hit.identity = vec4u(select(0u,1u,candidate.status==RFR_QUERY_ALPHA), ordinal, shi_inst_mat_slot(ordinal), shi_inst_flags(ordinal));
  hit.geometry = vec4u(
    shi_core_meta[instance + ${GPU_INSTANCE_RECORD_OFFSETS.product_table_slot / 4}u],
    shi_core_meta[instance + ${GPU_INSTANCE_RECORD_OFFSETS.bounds_min / 4 + 3}u],
    candidate.originalAndLocal >> 7u,
    0xffffffffu
  );
  hit.surface = vec4f(bitcast<f32>(candidate.key.x), candidate.barycentric, 0.0);
  hit.uvUnknown.w = bitcast<f32>((candidate.leafRow << 7u) | (candidate.originalAndLocal & 127u));
  hit.work.z = candidate.directoryBase;
  return hit;
}` : ""}

fn rfr_query_without_hit(distance: f32, status: u32) -> RfrQueryResult {
  return RfrQueryResult(vec3u(bitcast<u32>(distance), 0xffffffffu, 0xffffffffu),
    status, vec2f(0.0), 0xffffffffu, 0u, 0u${canonicalOrdinary?",0xffffffffu,0u":""});
}

fn rfr_key_less(a: vec3u, b: vec3u) -> bool {
  return a.x < b.x || (a.x == b.x && (a.y < b.y || (a.y == b.y && a.z < b.z)));
}

const RFR_REPLAY_END:u32=0xffffffffu;
const RFR_REPLAY_UNRESOLVED:u32=0xfffffffeu;
const RFR_PATH_CAPACITY:u32=32u;
struct RfrReplayCursor {path:vec4u,depth:u32,node:u32,slot:u32,remaining:u32}
${ldsReplay ? /* wgsl */ `
fn rfr_store_replay(lid: u32, c: RfrReplayCursor) {
  wg_rfr_stack[0u * ${wgSize}u + lid] = c.path.x;
  wg_rfr_stack[1u * ${wgSize}u + lid] = c.path.y;
  wg_rfr_stack[2u * ${wgSize}u + lid] = c.path.z;
  wg_rfr_stack[3u * ${wgSize}u + lid] = c.path.w;
  wg_rfr_stack[4u * ${wgSize}u + lid] = c.depth;
  wg_rfr_stack[5u * ${wgSize}u + lid] = c.node;
  wg_rfr_stack[6u * ${wgSize}u + lid] = c.slot;
  wg_rfr_stack[7u * ${wgSize}u + lid] = c.remaining;
}
fn rfr_load_replay(lid: u32) -> RfrReplayCursor {
  let p = vec4u(
    wg_rfr_stack[0u * ${wgSize}u + lid],
    wg_rfr_stack[1u * ${wgSize}u + lid],
    wg_rfr_stack[2u * ${wgSize}u + lid],
    wg_rfr_stack[3u * ${wgSize}u + lid]
  );
  return RfrReplayCursor(
    p,
    wg_rfr_stack[4u * ${wgSize}u + lid],
    wg_rfr_stack[5u * ${wgSize}u + lid],
    wg_rfr_stack[6u * ${wgSize}u + lid],
    wg_rfr_stack[7u * ${wgSize}u + lid]
  );
}` : ""}
fn rfr_path_read(path: vec4u, depth: u32) -> u32 {
  let word = depth >> 3u;
  let w = select(select(path.x, path.y, word == 1u), select(path.z, path.w, word == 3u), word >= 2u);
  return (w >> ((depth & 7u) * 4u)) & 7u;
}
fn rfr_path_write(path: vec4u, depth: u32, slot: u32) -> vec4u {
  var p = path;
  let word = depth >> 3u;
  let shift = (depth & 7u) * 4u;
  let mask = ~(0xfu << shift);
  let bits = (slot & 7u) << shift;
  switch (word) {
    case 0u: { p.x = (p.x & mask) | bits; }
    case 1u: { p.y = (p.y & mask) | bits; }
    case 2u: { p.z = (p.z & mask) | bits; }
    default: { p.w = (p.w & mask) | bits; }
  }
  return p;
}
fn rfr_node_slot_meta(nodeIdx: u32, slot: u32) -> u32 {
  let mw = select(shi_cwbvh8_nodes[nodeIdx].base_meta.z, shi_cwbvh8_nodes[nodeIdx].base_meta.w, (slot >> 2u) != 0u);
  return (mw >> ((slot & 3u) * 8u)) & 0xffu;
}
fn rfr_replay_child(nodeIdx: u32, slot: u32) -> u32 {
  if (nodeIdx >= arrayLength(&shi_cwbvh8_nodes) || slot >= 8u) { return RFR_REPLAY_UNRESOLVED; }
  let slotMeta = rfr_node_slot_meta(nodeIdx, slot);
  if (slotMeta == 0u) { return RFR_REPLAY_UNRESOLVED; }
  let off = slotMeta & 0x1fu;
  if ((slotMeta & ${GI_CWBVH8_META_INTERNAL_BIT}u) != 0u) {
    return (shi_cwbvh8_nodes[nodeIdx].base_meta.x & 0x00ffffffu) + off;
  }
  let leafIdx = (shi_cwbvh8_nodes[nodeIdx].base_meta.y & 0x00ffffffu) + off;
  if (leafIdx >= arrayLength(&shi_cwbvh8_leaves)) { return RFR_REPLAY_UNRESOLVED; }
  let count = shi_cwbvh8_leaves[leafIdx].triCount;
  if ((count & 0x80000000u) == 0u) { return RFR_REPLAY_UNRESOLVED; }
  return count & 0x00ffffffu;
}
fn rfr_replay_ancestor(root: u32, path: vec4u, depth: u32) -> u32 {
  var n = root;
  for (var d = 0u; d < depth; d++) {
    n = rfr_replay_child(n, rfr_path_read(path, d));
    if (n >= arrayLength(&shi_cwbvh8_nodes)) { return RFR_REPLAY_UNRESOLVED; }
  }
  return n;
}
fn rfr_replay_slot_hit(nodeIdx: u32, slot: u32, localOrigin: vec3f, localInvDir: vec3f, bounds: vec2f
  ${withWpo ? ", ordinal:u32, worldOrigin:vec3f, worldDirection:vec3f" : ""}) -> bool {
  let p_e = shi_cwbvh8_nodes[nodeIdx].p_e_imask;
  let o = (bitcast<vec3f>(p_e.xyz) - localOrigin) * localInvDir;
  let step = vec3f(
    bitcast<f32>((p_e.w & 0xffu) << 23u),
    bitcast<f32>(((p_e.w >> 8u) & 0xffu) << 23u),
    bitcast<f32>(((p_e.w >> 16u) & 0xffu) << 23u)) * localInvDir;
  let upperHalf = (slot >> 2u) != 0u;
  let shift = (slot & 3u) * 8u;
  let qxLo = select(shi_cwbvh8_nodes[nodeIdx].q_x.x, shi_cwbvh8_nodes[nodeIdx].q_x.y, upperHalf);
  let qyLo = select(shi_cwbvh8_nodes[nodeIdx].q_y.x, shi_cwbvh8_nodes[nodeIdx].q_y.y, upperHalf);
  let qzLo = select(shi_cwbvh8_nodes[nodeIdx].q_z.x, shi_cwbvh8_nodes[nodeIdx].q_z.y, upperHalf);
  let qxHi = select(shi_cwbvh8_nodes[nodeIdx].q_x.z, shi_cwbvh8_nodes[nodeIdx].q_x.w, upperHalf);
  let qyHi = select(shi_cwbvh8_nodes[nodeIdx].q_y.z, shi_cwbvh8_nodes[nodeIdx].q_y.w, upperHalf);
  let qzHi = select(shi_cwbvh8_nodes[nodeIdx].q_z.z, shi_cwbvh8_nodes[nodeIdx].q_z.w, upperHalf);
  let lo = vec3f(f32((qxLo >> shift) & 0xffu), f32((qyLo >> shift) & 0xffu), f32((qzLo >> shift) & 0xffu));
  let hi = vec3f(f32((qxHi >> shift) & 0xffu), f32((qyHi >> shift) & 0xffu), f32((qzHi >> shift) & 0xffu));
  ${withWpo ? /* wgsl */ `
  if (shi_inst_flags(ordinal)&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active(){
    let p=bitcast<vec3f>(p_e.xyz);
    let scale=vec3f(bitcast<f32>((p_e.w&255u)<<23u),
      bitcast<f32>(((p_e.w>>8u)&255u)<<23u),bitcast<f32>(((p_e.w>>16u)&255u)<<23u));
    let span=world_wpo_box_span(p+scale*lo,p+scale*hi,shi_wpo_instance(ordinal),worldOrigin,worldDirection,bounds);
    return span.x<=span.y;
  }` : ""}
  let neg = step < vec3f(0.0);
  let sn = select(lo, hi, neg) * step + o;
  let sf = select(hi, lo, neg) * step + o;
  let near = max(bounds.x, max(sn.x, max(sn.y, sn.z)));
  let far = min(bounds.y, min(sf.x, min(sf.y, sf.z))) * 1.00000024;
  return near <= far;
}
fn rfr_replay_next_leaf(cursor: ptr<function, RfrReplayCursor>, root: u32, localOrigin: vec3f, localInvDir: vec3f, bounds: vec2f
  ${withWpo ? ", ordinal:u32, worldOrigin:vec3f, worldDirection:vec3f" : ""}) -> u32 {
  // Every visited node has eight candidate slots plus one ascent. Invalid cyclic,
  // missing or excessively deep topology is unresolved, not a forged clear ray.
  loop {
    if ((*cursor).remaining == 0u || (*cursor).node >= arrayLength(&shi_cwbvh8_nodes)) {
      break;
    }
    (*cursor).remaining -= 1u;
    if ((*cursor).slot >= 8u) {
      if ((*cursor).depth == 0u) { return RFR_REPLAY_END; }
      (*cursor).depth -= 1u;
      let slot = rfr_path_read((*cursor).path, (*cursor).depth);
      (*cursor).node = rfr_replay_ancestor(root, (*cursor).path, (*cursor).depth);
      (*cursor).slot = slot + 1u;
      continue;
    }
    let slot = (*cursor).slot;
    (*cursor).slot += 1u;
    let curNodeIdx = (*cursor).node;
    let slotMeta = rfr_node_slot_meta(curNodeIdx, slot);
    if (slotMeta == 0u || !rfr_replay_slot_hit(curNodeIdx, slot, localOrigin, localInvDir, bounds ${withWpo ? ",ordinal,worldOrigin,worldDirection" : ""})) { continue; }
    let off = slotMeta & 0x1fu;
    var child: u32;
    if ((slotMeta & ${GI_CWBVH8_META_INTERNAL_BIT}u) != 0u) {
      child = (shi_cwbvh8_nodes[curNodeIdx].base_meta.x & 0x00ffffffu) + off;
    } else {
      let leafIdx = (shi_cwbvh8_nodes[curNodeIdx].base_meta.y & 0x00ffffffu) + off;
      if (leafIdx >= arrayLength(&shi_cwbvh8_leaves)) { return RFR_REPLAY_UNRESOLVED; }
      let count = shi_cwbvh8_leaves[leafIdx].triCount;
      if ((count & 0x80000000u) == 0u) { return leafIdx; }
      child = count & 0x00ffffffu;
    }
    if ((*cursor).depth >= RFR_PATH_CAPACITY || child >= arrayLength(&shi_cwbvh8_nodes)) {
      return RFR_REPLAY_UNRESOLVED;
    }
    (*cursor).path = rfr_path_write((*cursor).path, (*cursor).depth, slot);
    (*cursor).depth += 1u;
    (*cursor).node = child;
    (*cursor).slot = 0u;
  }
  return RFR_REPLAY_UNRESOLVED;
}

fn rfr_trace_with_alpha_candidate(
  rayOrigin: vec3f,
  rayDir: vec3f,
  tMinIn: f32,
  tMaxIn: f32,
  rayMask: u32,
  filterOrdinal: u32,
  requireRefractive: bool,
  anyHit: bool,
  requireCastsShadow: bool,
  lid: u32,
  after: vec3u
) -> RfrQueryResult {
  // The cursor belongs to the same ray and frozen geometry. Keep the bound
  // inclusive so a coplanar candidate with a greater identity can still win.
  ${canonicalOrdinary?`if !(tMinIn>=0.0&&tMaxIn>=tMinIn&&gi_leaf_finite(tMinIn)&&gi_leaf_finite(tMaxIn))||
    !all(abs(rayOrigin)<=vec3f(1.0e30))||!all(abs(rayDir)<=vec3f(1.0e30))||all(rayDir==vec3f(0.0)){return rfr_query_without_hit(tMaxIn,RFR_QUERY_UNRESOLVED);}`:""}
  let tMin = max(max(tMinIn, ${exactZeroNear||canonicalOrdinary ? "0.0" : "5.0e-5"}), bitcast<f32>(after.x));
  var bestT = max(tMin, tMaxIn);
  let leafLimit = shi_core_cfg.limits.w;
  if (bestT ${canonicalOrdinary?"<":"<="} tMin || all(rayDir == vec3f(0.0))) {
    return rfr_query_without_hit(tMaxIn, RFR_QUERY_UNRESOLVED);
  }
  if (leafLimit == 0u || leafLimit>0x80000u || leafLimit*2u*8u>shi_core_cfg.offsets0.y-shi_core_cfg.offsets0.x) {
    return rfr_query_without_hit(tMaxIn, RFR_QUERY_UNRESOLVED);
  }
  let occReqMask = rayMask & 7u;

  var best = rfr_query_without_hit(tMaxIn, RFR_QUERY_MISS);

  var inBlas = false;
  var curInstPack = 0u;
  var truncated = false;
  var unresT = 3.0e38;
  var localOrigin = vec3f(0.0);
  var localDir = vec3f(0.0);
  ${canonicalOrdinary?"var localSetup:GiWatertightSetup;":""}
  var localInvDir = vec3f(1.0);
  var bBounds = vec2f(tMin, bestT);
  var nodeGroup = 0u;
  var triGroup = 0u;
  var outerTriGroup = 0u;
  var outerSp = 0u;
  var sp = 0u;
  var blasSteps = 0u;
  var replayRequested = false;
  var replayActive = false;
  ${ldsReplay ? "" : "var instanceRoot = 0u;\n  var replayCursor: RfrReplayCursor;"}
  var runLoop = true;

  let singleInstanceMode = filterOrdinal < 0x80000000u;
  let excludeMode = filterOrdinal != 0xffffffffu && filterOrdinal >= 0x80000000u;
  let excludedOrdinal = filterOrdinal & 0x7fffffffu;

  if (singleInstanceMode) {
    if (filterOrdinal >= shi_core_cfg.counts.x) {
      return rfr_query_without_hit(tMaxIn, RFR_QUERY_UNRESOLVED);
    }
    let rootNode = shi_inst_root_node(filterOrdinal);
    if (rootNode >= 0xfffffffeu || !shi_tr_valid(filterOrdinal)) {
      return rfr_query_without_hit(tMaxIn, RFR_QUERY_UNRESOLVED);
    }
    let r0 = vec4f(shi_w2o_elem(filterOrdinal, 0u), shi_w2o_elem(filterOrdinal, 4u), shi_w2o_elem(filterOrdinal, 8u), shi_w2o_elem(filterOrdinal, 3u));
    let r1 = vec4f(shi_w2o_elem(filterOrdinal, 1u), shi_w2o_elem(filterOrdinal, 5u), shi_w2o_elem(filterOrdinal, 9u), shi_w2o_elem(filterOrdinal, 7u));
    let r2 = vec4f(shi_w2o_elem(filterOrdinal, 2u), shi_w2o_elem(filterOrdinal, 6u), shi_w2o_elem(filterOrdinal, 10u), shi_w2o_elem(filterOrdinal, 11u));
    localOrigin = vec3f(dot(r0.xyz, rayOrigin) + r0.w, dot(r1.xyz, rayOrigin) + r1.w, dot(r2.xyz, rayOrigin) + r2.w);
    localDir = vec3f(dot(r0.xyz, rayDir), dot(r1.xyz, rayDir), dot(r2.xyz, rayDir));
    ${canonicalOrdinary?"localSetup=gi_watertight_setup(localOrigin,localDir);":""}
    let safeDir = select(localDir, select(vec3f(1.0e-18), vec3f(-1.0e-18), localDir < vec3f(0.0)), abs(localDir) < vec3f(1.0e-18));
    localInvDir = vec3f(1.0) / safeDir;
    let isAlpha0 = (shi_inst_flags(filterOrdinal) & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u;
    let isUnbackedAlpha0 = isAlpha0 && !rfr_inst_has_omm(filterOrdinal);
    curInstPack = (filterOrdinal & 0x3fffffffu) | select(0u, 0x80000000u, isAlpha0) | select(0u, 0x40000000u, isUnbackedAlpha0);
    bBounds = vec2f(tMin, bestT);
    ${ldsReplay ? "" : "instanceRoot = rootNode;"}
    nodeGroup = (rootNode & 0x00ffffffu) | (1u << 24u);
    inBlas = true;
  } else {
    let rootN = shi_load_top(1u);
    if ((rootN.occupied & occReqMask) == 0u || (requireCastsShadow && (rootN.occupied & 8u) == 0u)) {
      return rfr_query_without_hit(tMaxIn, RFR_QUERY_MISS);
    }
    let safeRootDir = select(rayDir, select(vec3f(1.0e-18), vec3f(-1.0e-18), rayDir < vec3f(0.0)), abs(rayDir) < vec3f(1.0e-18));
    let rootInvDir = vec3f(1.0) / safeRootDir;
    let rootSpan = rfr_box_span_inv(rayOrigin * rootInvDir, rootInvDir, rootN.low, rootN.high, vec2f(tMin, bestT));
    if (rootSpan.x > rootSpan.y) {
      return rfr_query_without_hit(tMaxIn, RFR_QUERY_MISS);
    }
    wg_rfr_ctx[lid] = 1u;
    wg_rfr_ctx[${wgSize}u + lid] = 0u;
  }

  var remainingTop=leafLimit*2u-1u;

  while (runLoop) {
    if replayRequested {
      replayRequested = false;
      replayActive = true;
      ${ldsReplay ? `let replayRoot = shi_inst_root_node(curInstPack & 0x3fffffffu);
      rfr_store_replay(lid, RfrReplayCursor(vec4u(0u), 0u, replayRoot, 0u, arrayLength(&shi_cwbvh8_nodes) * 9u + 1u));` : "replayCursor = RfrReplayCursor(vec4u(0u), 0u, instanceRoot, 0u, arrayLength(&shi_cwbvh8_nodes) * 9u + 1u);"}
      nodeGroup = 0u;
      triGroup = 0u;
      outerTriGroup = 0u;
      outerSp = 0u;
      sp = 0u;
    }
    if inBlas && replayActive && triGroup < 0x01000000u {
      ${ldsReplay ? `var coldCursor = rfr_load_replay(lid);
      let replayRoot = shi_inst_root_node(curInstPack & 0x3fffffffu);
      let leafIndex = rfr_replay_next_leaf(&coldCursor, replayRoot, localOrigin, localInvDir, vec2f(bBounds.x, min(bBounds.y, bestT)) ${withWpo ? ",curInstPack&0x3fffffffu,rayOrigin,rayDir" : ""});
      rfr_store_replay(lid, coldCursor);` : `let leafIndex = rfr_replay_next_leaf(&replayCursor, instanceRoot, localOrigin, localInvDir, vec2f(bBounds.x, min(bBounds.y, bestT)) ${withWpo ? ",curInstPack&0x3fffffffu,rayOrigin,rayDir" : ""});`}
      if leafIndex == RFR_REPLAY_UNRESOLVED {
        truncated = true;
        unresT = min(unresT, bBounds.x);
      }
      if leafIndex >= RFR_REPLAY_UNRESOLVED {
        replayActive = false;
        inBlas = false;
        if singleInstanceMode {
          break;
        }
        runLoop = rfr_tlas_ascend(lid);
        continue;
      }
      triGroup = leafIndex | 0x01000000u;
    }
    if (!inBlas) {
      let safeWorldDir = select(rayDir, select(vec3f(1.0e-18), vec3f(-1.0e-18), rayDir < vec3f(0.0)), abs(rayDir) < vec3f(1.0e-18));
      let worldInvDir = vec3f(1.0) / safeWorldDir;
      let worldOriginInv = rayOrigin * worldInvDir;
      let noSceneOmm = shi_core_cfg.counts.z < 4u;
      let opaqueOnlyMask = occReqMask & 5u;
      let alphaClipT = ${alphaFrontier ? "bestT" : "select(bestT, min(bestT, bitcast<f32>(best.key.x)), anyHit && best.status == RFR_QUERY_ALPHA)"};
      let packed0 = wg_rfr_ctx[lid];
      var tlasNode = packed0 & 0x000fffffu;
      var tlasBitstack = wg_rfr_ctx[${wgSize}u + lid];
      loop {
        if (remainingTop==0u||tlasNode==0u||tlasNode>=leafLimit*2u) {
          truncated = true;
          unresT = min(unresT, tMin);
          runLoop = false;
          break;
        }
        remainingTop-=1u;
        var descend = false;
        let topN = shi_load_top(tlasNode);
        if ((topN.occupied & occReqMask) != 0u && (!requireCastsShadow || (topN.occupied & 8u) != 0u)) {
          if (tlasNode >= leafLimit) {
            let ordinal = topN.instance;
            if (!(excludeMode && ordinal == excludedOrdinal)) {
              let leafMaxT = select(bestT, alphaClipT, noSceneOmm && (topN.occupied & opaqueOnlyMask) == 0u);
              let worldBox = rfr_box_span_inv(worldOriginInv, worldInvDir, topN.low, topN.high, vec2f(tMin, leafMaxT));
              if (worldBox.x <= worldBox.y) {
                let srcFlags = shi_inst_flags(ordinal);
                let isTransparent = (srcFlags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u;
                let isAlpha = (srcFlags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u;
                let isUnbackedAlpha = isAlpha && (noSceneOmm || !rfr_inst_has_omm(ordinal));
                let instClippedMaxY = select(worldBox.y, min(worldBox.y, alphaClipT), isUnbackedAlpha);
                let instClassMask = select(
                  select(${GI_CWBVH8_MASK_OPAQUE}u, ${GI_CWBVH8_MASK_ALPHA_OMM}u, isAlpha),
                  ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u,
                  isTransparent
                );
                var okRefr = true;
                if (requireRefractive) {
                  let matSlot = shi_inst_mat_slot(ordinal);
                  okRefr = matSlot < shi_optics_count() && bitcast<f32>(shi_load_optics(matSlot).optMeta.w) > 0.01;
                }
                let okShadow = !requireCastsShadow || (srcFlags & ${GPU_INSTANCE_FLAGS.CastsShadow}u) != 0u;
                if (worldBox.x <= instClippedMaxY && (srcFlags & ${GPU_INSTANCE_FLAGS.Active}u) != 0u && okShadow && (rayMask & instClassMask) != 0u && okRefr) {
                  let rootNode = shi_inst_root_node(ordinal);
                  let trValid = shi_tr_valid(ordinal);
                  if (rootNode == 0xffffffffu || !trValid) {
                    unresT = min(unresT, worldBox.x);
                  } else if (rootNode < 0xfffffffeu) {
                    ${coneClusterLodMinT > 0 && !alphaFrontier && !canonicalOrdinary ? /* wgsl */ `
                    if (!anyHit && !isTransparent && ${coneAlphaClusterLod ? `(!isAlpha || worldBox.x >= ${coneAlphaMinTExpr})` : "!isAlpha"} && worldBox.x >= ${coneMinTExpr}) {
                      let instExt = topN.high - topN.low;
                      if (max(instExt.x, max(instExt.y, instExt.z)) <= worldBox.x * ${coneInstRatioExpr}) {
                        let lodInstT = max(tMin, worldBox.x);
                        if (lodInstT < bestT) {
                          let tSlab0 = (topN.low - rayOrigin) * worldInvDir;
                          let tSlab1 = (topN.high - rayOrigin) * worldInvDir;
                          let tMin3 = min(tSlab0, tSlab1);
                          let slabAxis = select(select(2u, 1u, tMin3.y >= tMin3.x && tMin3.y >= tMin3.z), 0u, tMin3.x >= tMin3.y && tMin3.x >= tMin3.z);
                          let slabNeg = select(0u, 1u, rayDir[slabAxis] > 0.0);
                          let proxyCode = 0x80000000u | (slabAxis << 1u) | slabNeg;
                          best = RfrQueryResult(vec3u(bitcast<u32>(lodInstT), ordinal, proxyCode), RFR_QUERY_HIT, vec2f(0.3333, 0.3333), 0u, 0u, 0u);
                          bestT = lodInstT;
                          if (tlasBitstack == 0u) {
                            runLoop = false;
                            break;
                          }
                          let tzLod = countTrailingZeros(tlasBitstack);
                          tlasNode = (tlasNode >> tzLod) ^ 1u;
                          tlasBitstack = (tlasBitstack >> tzLod) ^ 1u;
                          continue;
                        }
                      }
                    }
                    ` : ""}
                    let r0 = vec4f(shi_w2o_elem(ordinal, 0u), shi_w2o_elem(ordinal, 4u), shi_w2o_elem(ordinal, 8u), shi_w2o_elem(ordinal, 3u));
                    let r1 = vec4f(shi_w2o_elem(ordinal, 1u), shi_w2o_elem(ordinal, 5u), shi_w2o_elem(ordinal, 9u), shi_w2o_elem(ordinal, 7u));
                    let r2 = vec4f(shi_w2o_elem(ordinal, 2u), shi_w2o_elem(ordinal, 6u), shi_w2o_elem(ordinal, 10u), shi_w2o_elem(ordinal, 11u));
                    localOrigin = vec3f(dot(r0.xyz, rayOrigin) + r0.w, dot(r1.xyz, rayOrigin) + r1.w, dot(r2.xyz, rayOrigin) + r2.w);
                    localDir = vec3f(dot(r0.xyz, rayDir), dot(r1.xyz, rayDir), dot(r2.xyz, rayDir));
    ${canonicalOrdinary?"localSetup=gi_watertight_setup(localOrigin,localDir);":""}
                    let safeDir = select(localDir, select(vec3f(1.0e-18), vec3f(-1.0e-18), localDir < vec3f(0.0)), abs(localDir) < vec3f(1.0e-18));
                    localInvDir = vec3f(1.0) / safeDir;
                    curInstPack = (ordinal & 0x3fffffffu) | select(0u, 0x80000000u, isAlpha) | select(0u, 0x40000000u, isUnbackedAlpha);
                    bBounds = vec2f(worldBox.x, instClippedMaxY);
                    ${ldsReplay ? "" : "instanceRoot = rootNode;"}
                    replayActive = false;
                    nodeGroup = (rootNode & 0x00ffffffu) | (1u << 24u);
                    triGroup = 0u;
                    outerTriGroup = 0u;
                    outerSp = 0u;
                    sp = 0u;
                    blasSteps = 0u;
                    wg_rfr_ctx[lid] = tlasNode & 0x000fffffu;
                    wg_rfr_ctx[${wgSize}u + lid] = tlasBitstack;
                    inBlas = true;
                    break;
                  }
                }
              }
            }
          } else {
            let li = tlasNode * 2u;
            let ri = li + 1u;
            let ls = rfr_top_span_inv(worldOriginInv, worldInvDir, tMin, bestT, alphaClipT, li, occReqMask, opaqueOnlyMask, noSceneOmm, requireCastsShadow);
            let rs = rfr_top_span_inv(worldOriginInv, worldInvDir, tMin, bestT, alphaClipT, ri, occReqMask, opaqueOnlyMask, noSceneOmm, requireCastsShadow);
            let hl = ls.x <= ls.y;
            let hr = rs.x <= rs.y;
            if (hl && hr) {
              tlasBitstack = (tlasBitstack << 1u) | 1u;
              tlasNode = select(ri, li, ls.x <= rs.x);
              descend = true;
            } else if (hl || hr) {
              tlasBitstack = tlasBitstack << 1u;
              tlasNode = select(ri, li, hl);
              descend = true;
            }
          }
        }
        if (!descend) {
          if (tlasBitstack == 0u) {
            runLoop = false;
            break;
          }
          let tz = countTrailingZeros(tlasBitstack);
          tlasNode = (tlasNode >> tz) ^ 1u;
          tlasBitstack = (tlasBitstack >> tz) ^ 1u;
        }
      }
    } else if (triGroup >= 0x01000000u) {
      let shLeafBase = triGroup & 0x00ffffffu;
      let lMask = triGroup >> 24u;
      let lb = countTrailingZeros(lMask);
      triGroup = shLeafBase | ((lMask & ~(1u << lb)) << 24u);

      if shLeafBase+lb>=arrayLength(&shi_cwbvh8_leaves){truncated=true;unresT=min(unresT,bBounds.x);continue;}
      let leaf = shi_cwbvh8_leaves[shLeafBase + lb];
      if(leaf.directoryBase==0x7ffffffdu){
        ${missingSubtreeSpanWgsl("shi_cwbvh8_leaves","vec2f(bBounds.x,min(bBounds.y,bestT))",
          "rfr_box_span_inv(localOrigin*localInvDir,localInvDir,missingLo,missingHi,missingSpan)",
          withWpo?`let missingOrdinal=curInstPack&0x3fffffffu;
          if((shi_inst_flags(missingOrdinal)&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active()){
            missingSpan=world_wpo_box_span(missingLo,missingHi,shi_wpo_instance(missingOrdinal),rayOrigin,rayDir,vec2f(bBounds.x,min(bBounds.y,bestT)));
          }`:"")}
        if(missingSpan.x<=missingSpan.y){gi_note_missing_leaf(shLeafBase+lb);unresT=min(unresT,missingSpan.x);}
        continue;
      }
      if ((leaf.triCount & 0x80000000u) != 0u) {
        let subRoot = leaf.triCount & 0x00ffffffu;
        if (nodeGroup >= 0x01000000u) {
          if (sp < ${effectiveStackDepth}u) {
            wg_rfr_stack[sp * ${wgSize}u + lid] = nodeGroup;
            sp++;
            nodeGroup = 0u;
          } else {
            replayRequested=true;continue;
          }
        }
        if (triGroup >= 0x01000000u) {
          outerTriGroup = triGroup;
          outerSp = sp;
          triGroup = 0u;
        }
        nodeGroup = subRoot | (1u << 24u);
        continue;
      }
      let isFullCluster = (leaf.triCount & 0x40000000u) != 0u;
      let clusterIdx = select((leaf.triCount >> 3u) & 0x03ffffffu, leaf.triCount & 0x3fffffffu, isFullCluster);
      let triCountInLeaf = select(leaf.triCount & 7u, leaf.firstTri & 0xffu, isFullCluster);
      if (triCountInLeaf == 0u) {
        continue;
      }
      let metaBase = shi_core_meta_base();
      let hdrAt = metaBase + clusterIdx * 8u;
      let metaLen = arrayLength(&shi_core_meta);
      if (clusterIdx >= shi_core_cfg.offsets1.w || hdrAt >= metaLen || 8u > metaLen - hdrAt) {
        truncated = true;
        unresT = min(unresT, bBounds.x);
        continue;
      }
      let dirOrigin = shi_core_cfg.offsets1.z;
      let hw1 = shi_core_meta[hdrAt + 1u];
      let cTriCnt = (shi_core_meta[hdrAt + 2u] >> 8u) & 0xffu;
      let isHot = (hw1 & 0x20000000u) != 0u;
      var tAt = 0u;
      var leafOk = (hw1 & 0x80000000u) != 0u && cTriCnt > 0u;
      if (leafOk && isHot) {
        let hotRel = shi_core_meta[hdrAt + 3u];
        let fTri = leaf.firstTri;
        let sLane =
          ((fTri >> 7u) & 1u) |
          ((fTri >> 14u) & 2u) |
          ((fTri >> 21u) & 4u) |
          ((fTri >> 28u) & 8u) |
          ((leaf.triCount >> 25u) & 16u);
        let subOff = select(sLane * 4u, 0u, isFullCluster);
        leafOk =
          subOff < cTriCnt &&
          triCountInLeaf <= cTriCnt - subOff &&
          dirOrigin <= metaLen &&
          hotRel <= metaLen - dirOrigin &&
          cTriCnt * 9u <= metaLen - dirOrigin - hotRel;
        tAt = dirOrigin + hotRel + subOff * 9u;
      }
      if (!leafOk) {
        truncated = true;
        unresT = min(unresT, bBounds.x);
        continue;
      }
      let curOrdinal = curInstPack & 0x3fffffffu;
      let curIsAlpha = (curInstPack & 0x80000000u) != 0u;
      let curIsUnbackedAlpha = (curInstPack & 0x40000000u) != 0u;
      for (var ci = 0u; ci < triCountInLeaf; ci++) {
        let origLane = select((leaf.firstTri >> (ci * 8u)) & 127u, ci, isFullCluster);
        if (origLane >= cTriCnt) {
          truncated = true;
          unresT = min(unresT, bBounds.x);
          continue;
        }
        var v0: vec3f;
        var p1: vec3f;
        var p2: vec3f;
        if (isHot) {
          v0 = vec3f(
            bitcast<f32>(shi_core_meta[tAt]),
            bitcast<f32>(shi_core_meta[tAt + 1u]),
            bitcast<f32>(shi_core_meta[tAt + 2u])
          );
          p1 = vec3f(
            bitcast<f32>(shi_core_meta[tAt + 3u]),
            bitcast<f32>(shi_core_meta[tAt + 4u]),
            bitcast<f32>(shi_core_meta[tAt + 5u])
          );
          p2 = vec3f(
            bitcast<f32>(shi_core_meta[tAt + 6u]),
            bitcast<f32>(shi_core_meta[tAt + 7u]),
            bitcast<f32>(shi_core_meta[tAt + 8u])
          );
          tAt += 9u;
        } else {
          let coldTri = shi_core_v5_load_cluster_tri(dirOrigin, metaBase, clusterIdx, origLane);
          if (!coldTri.valid) {
            truncated = true;
            unresT = min(unresT, bBounds.x);
            continue;
          }
          v0 = coldTri.v0;
          p1 = coldTri.v1;
          p2 = coldTri.v2;
        }
        ${canonicalOrdinary?`
        let exact=gi_watertight_intersect(v0,p1,p2,localSetup,bBounds.x,min(bBounds.y,bestT));
        if exact.unknown{unresT=min(unresT,bBounds.x);continue;}
        if !exact.accepted{continue;}
        let triHit=vec3f(exact.t,exact.barycentrics);
        let triFront=u32(exact.front!=((shi_inst_flags(curOrdinal)&${GPU_INSTANCE_FLAGS.MirrorHandedness}u)!=0u));
        `:`
        let e1 = p1 - v0;
        let e2 = p2 - v0;
        ${withWpo ? /* wgsl */ `
        var triHit:vec3f;
        if (shi_inst_flags(curOrdinal)&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u && foliage_wind_is_active(){
          let attrs=world_wpo_aux_triangle(leaf.directoryBase,leaf.row,origLane);
          if !attrs.valid{
            unresT=min(unresT,bBounds.x);
            continue;
          }
          let instance=shi_wpo_instance(curOrdinal);
          let w0=world_wpo_vertex(v0,attrs.normal.x,attrs.color.x,attrs.hasColor,instance);
          let w1=world_wpo_vertex(p1,attrs.normal.y,attrs.color.y,attrs.hasColor,instance);
          let w2=world_wpo_vertex(p2,attrs.normal.z,attrs.color.z,attrs.hasColor,instance);
          let exact=gi_watertight_intersect(w0,w1,w2,gi_watertight_setup(rayOrigin,rayDir),bBounds.x,min(bBounds.y,bestT));
          if exact.unknown{unresT=min(unresT,bBounds.x);continue;}
          if !exact.accepted{continue;}
          triHit=vec3f(exact.t,exact.barycentrics);
        }else{
          triHit=rfr_intersect_tri(v0,e1,e2,localOrigin,localDir,bBounds.x,min(bBounds.y,bestT));
        }` : "let triHit = rfr_intersect_tri(v0, e1, e2, localOrigin, localDir, bBounds.x, min(bBounds.y, bestT));"}

        `}
        if (triHit.x ${canonicalOrdinary?"<":"<="} 0.0 || triHit.x ${canonicalOrdinary?">":">="} tMaxIn) { continue; }
        let hitRef = (clusterIdx << 7u) | origLane;
        let key = vec3u(bitcast<u32>(triHit.x), curOrdinal, hitRef);
        if (${canonicalOrdinary?"any(after!=vec3u(0))&&":""}!rfr_key_less(after, key) ${canonicalOrdinary?"":"|| (!anyHit && !rfr_key_less(key, best.key))"}) { continue; }
        var origTri = 0u;
        if (${canonicalOrdinary || withAlphaCandidateHit ? "true" : "curIsAlpha"}) {
          origTri = shi_core_cluster_orig_tri(clusterIdx, origLane);
          if (origTri == 0xffffffffu) {
            truncated = true;
            unresT = min(unresT, triHit.x);
            continue;
          }
        }
        ${canonicalOrdinary?`// Same actual source tie as the standalone watertight closest query.
        if !anyHit&&(key.x>best.key.x||(key.x==best.key.x&&(key.y>best.key.y||(key.y==best.key.y&&origTri>=best.originalPrimitive)))){continue;}
        `:""}
        var status = RFR_QUERY_HIT;
        if (curIsAlpha) {
          let omm_state = rfr_alpha_omm_state(curOrdinal, origTri, triHit.yz);
          if (omm_state == SW_OMM_STATE_TRANSPARENT) { continue; }
          if (omm_state != SW_OMM_STATE_OPAQUE) { status = RFR_QUERY_ALPHA; }
        }
        if (anyHit && status == RFR_QUERY_ALPHA && !rfr_key_less(key, best.key)) { continue; }
        let candidate = RfrQueryResult(key, status, triHit.yz, leaf.directoryBase, leaf.row,
          (origTri << 7u) | origLane${canonicalOrdinary?",origTri,triFront":""});
        ${alphaFrontier?"if(anyHit&&status==RFR_QUERY_ALPHA){rfr_frontier_append(candidate);continue;}":""}
        if (anyHit && status == RFR_QUERY_HIT) { return candidate; }
        best = candidate;
        if (!anyHit) {
          bestT = triHit.x;
          bBounds.y = min(bBounds.y, bestT);
        } else if (curIsUnbackedAlpha) {
          bBounds.y = min(bBounds.y, triHit.x);
          if ((occReqMask & 5u) == 0u && shi_core_cfg.counts.z < 4u) {
            bestT = triHit.x;
          }
        }
      }
    } else if (nodeGroup >= 0x01000000u) {
      if (blasSteps >= arrayLength(&shi_cwbvh8_nodes)) {replayRequested=true;continue;}
      blasSteps++;
      let baseN = nodeGroup & 0x00ffffffu;
      let nMask = nodeGroup >> 24u;
      let nb = countTrailingZeros(nMask);
      let remN = nMask & ~(1u << nb);
      if (remN != 0u) {
        if (sp < ${effectiveStackDepth}u) {
          wg_rfr_stack[sp * ${wgSize}u + lid] = baseN | (remN << 24u);
          sp++;
        } else {
          replayRequested=true;continue;
        }
      }
      let curNode = baseN + nb;
      if curNode>=arrayLength(&shi_cwbvh8_nodes){truncated=true;unresT=min(unresT,bBounds.x);nodeGroup=0u;continue;}
      nodeGroup = 0u;
      var adjO: vec3f;
      var adjStep: vec3f;
      {
        let p_e = shi_cwbvh8_nodes[curNode].p_e_imask;
        adjO = (bitcast<vec3f>(p_e.xyz) - localOrigin) * localInvDir;
        adjStep = vec3f(
          bitcast<f32>((p_e.w & 0xffu) << 23u),
          bitcast<f32>(((p_e.w >> 8u) & 0xffu) << 23u),
          bitcast<f32>(((p_e.w >> 16u) & 0xffu) << 23u)
        ) * localInvDir;
      }
      ${withWpo ? /* wgsl */ `
      let wpoOrdinal=curInstPack&0x3fffffffu;
      let wpoActive=(shi_inst_flags(wpoOrdinal)&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active();
      var wpoInstance:WorldWpoInstance;
      if wpoActive {wpoInstance=shi_wpo_instance(wpoOrdinal);}
      let wpoPE=shi_cwbvh8_nodes[curNode].p_e_imask;
      let wpoOrigin=bitcast<vec3f>(wpoPE.xyz);
      let wpoStep=vec3f(bitcast<f32>((wpoPE.w&0xffu)<<23u),
        bitcast<f32>(((wpoPE.w>>8u)&0xffu)<<23u),bitcast<f32>(((wpoPE.w>>16u)&0xffu)<<23u));
      ` : ""}
      let negX = adjStep.x < 0.0;
      let negY = adjStep.y < 0.0;
      let negZ = adjStep.z < 0.0;
      var hitPacked = 0u;
      var nearChildT = 3.0e38;
      let curFar = min(bBounds.y, bestT);
      for (var half = 0u; half < 2u; half++) {
        let mw = select(shi_cwbvh8_nodes[curNode].base_meta.w, shi_cwbvh8_nodes[curNode].base_meta.z, half == 0u);
        if (mw == 0u) {
          continue;
        }
        var rxLo: u32; var rxHi: u32;
        var ryLo: u32; var ryHi: u32;
        var rzLo: u32; var rzHi: u32;
        if (half == 0u) {
          rxLo = shi_cwbvh8_nodes[curNode].q_x.x; rxHi = shi_cwbvh8_nodes[curNode].q_x.z;
          ryLo = shi_cwbvh8_nodes[curNode].q_y.x; ryHi = shi_cwbvh8_nodes[curNode].q_y.z;
          rzLo = shi_cwbvh8_nodes[curNode].q_z.x; rzHi = shi_cwbvh8_nodes[curNode].q_z.z;
        } else {
          rxLo = shi_cwbvh8_nodes[curNode].q_x.y; rxHi = shi_cwbvh8_nodes[curNode].q_x.w;
          ryLo = shi_cwbvh8_nodes[curNode].q_y.y; ryHi = shi_cwbvh8_nodes[curNode].q_y.w;
          rzLo = shi_cwbvh8_nodes[curNode].q_z.y; rzHi = shi_cwbvh8_nodes[curNode].q_z.w;
        }
        let qxNear = select(rxLo, rxHi, negX);
        let qxFar  = select(rxHi, rxLo, negX);
        let qyNear = select(ryLo, ryHi, negY);
        let qyFar  = select(ryHi, ryLo, negY);
        let qzNear = select(rzLo, rzHi, negZ);
        let qzFar  = select(rzHi, rzLo, negZ);
        var remSlots = mw;
        var sh = 0u;
        while (remSlots != 0u) {
          let slotMeta = remSlots & 0xffu;
          if (slotMeta != 0u) {
            let tx0 = fma(f32((qxNear >> sh) & 0xffu), adjStep.x, adjO.x);
            let tx1 = fma(f32((qxFar >> sh) & 0xffu), adjStep.x, adjO.x);
            let ty0 = fma(f32((qyNear >> sh) & 0xffu), adjStep.y, adjO.y);
            let ty1 = fma(f32((qyFar >> sh) & 0xffu), adjStep.y, adjO.y);
            let tz0 = fma(f32((qzNear >> sh) & 0xffu), adjStep.z, adjO.z);
            let tz1 = fma(f32((qzFar >> sh) & 0xffu), adjStep.z, adjO.z);
            var tn = max(bBounds.x, max(tx0, max(ty0, tz0)));
            var tf = min(curFar, min(tx1, min(ty1, tz1))) * 1.00000024;
            ${withWpo ? /* wgsl */ `
            if wpoActive {
              let qlo=vec3f(f32((rxLo>>sh)&255u),f32((ryLo>>sh)&255u),f32((rzLo>>sh)&255u));
              let qhi=vec3f(f32((rxHi>>sh)&255u),f32((ryHi>>sh)&255u),f32((rzHi>>sh)&255u));
              let span=world_wpo_box_span(wpoOrigin+wpoStep*qlo,wpoOrigin+wpoStep*qhi,
                wpoInstance,rayOrigin,rayDir,vec2f(bBounds.x,curFar));
              tn=span.x;tf=span.y;
            }` : ""}
            if (tn <= tf) {
              let off = slotMeta & 0x1fu;
              if ((slotMeta & ${GI_CWBVH8_META_INTERNAL_BIT}u) != 0u) {
                hitPacked |= (1u << off);
                if (tn < nearChildT) {
                  nearChildT = tn;
                  hitPacked = (hitPacked & 0x0000ffffu) | (off << 16u);
                }
              } else {
                ${coneClusterLodMinT > 0 && !alphaFrontier && !canonicalOrdinary ? /* wgsl */ `
                if (!anyHit && ${coneAlphaClusterLod ? "true" : "(curInstPack & 0x80000000u) == 0u"} && tn >= ${coneMinTExpr} && (tf - tn) <= tn * ${coneLeafRatioExpr}) {
                  let leafAt = (shi_cwbvh8_nodes[curNode].base_meta.y & 0x00ffffffu) + off;
                  if (leafAt < arrayLength(&shi_cwbvh8_leaves)) {
                    let leafVal = shi_cwbvh8_leaves[leafAt];
                    if (leafVal.directoryBase != 0x7ffffffdu) {
                      let lodT = max(tMin, 0.5 * (tn + tf));
                      if (lodT < bestT) {
                        let localAxis = select(select(2u, 1u, ty0 >= tx0 && ty0 >= tz0), 0u, tx0 >= ty0 && tx0 >= tz0);
                        let localNeg = select(0u, 1u, localDir[localAxis] > 0.0);
                        let proxyCode = 0x80000008u | (localAxis << 1u) | localNeg;
                        let lodKey = vec3u(bitcast<u32>(lodT), curInstPack & 0x3fffffffu, proxyCode);
                        best = RfrQueryResult(lodKey, RFR_QUERY_HIT, vec2f(0.3333, 0.3333), leafVal.directoryBase, leafVal.row, 0u);
                        bestT = lodT;
                        bBounds.y = min(bBounds.y, bestT);
                        remSlots >>= 8u;
                        sh += 8u;
                        continue;
                      }
                    }
                  }
                }
                ` : ""}
                hitPacked |= (1u << (off + 8u));
              }
            }
          }
          remSlots >>= 8u;
          sh += 8u;
        }
      }
      let hitLeafMask = (hitPacked >> 8u) & 0xffu;
      let hitIntMask = hitPacked & 0xffu;
      let bestBit = (hitPacked >> 16u) & 0xffu;
      if (hitLeafMask != 0u) {
        triGroup = (shi_cwbvh8_nodes[curNode].base_meta.y & 0x00ffffffu) | (hitLeafMask << 24u);
      }
      if (hitIntMask != 0u) {
        let childBase = shi_cwbvh8_nodes[curNode].base_meta.x & 0x00ffffffu;
        let rem = hitIntMask & ~(1u << bestBit);
        if (rem != 0u) {
          if (sp < ${effectiveStackDepth}u) {
            wg_rfr_stack[sp * ${wgSize}u + lid] = childBase | (rem << 24u);
            sp++;
          } else {
            replayRequested=true;continue;
          }
        }
        nodeGroup = childBase | (1u << (24u + bestBit));
      }
    } else if (outerTriGroup >= 0x01000000u && sp == outerSp) {
      triGroup = outerTriGroup;
      outerTriGroup = 0u;
    } else if (sp > 0u) {
      sp--;
      nodeGroup = wg_rfr_stack[sp * ${wgSize}u + lid];
    } else {
      if (singleInstanceMode) {
        break;
      }
      inBlas = false;
      runLoop = rfr_tlas_ascend(lid);
    }
  }

  let unresolvedBeforeBest = unresT < 3.0e38 && (best.status == RFR_QUERY_MISS || unresT <= bitcast<f32>(best.key.x));
  if (unresolvedBeforeBest || (truncated && best.status == RFR_QUERY_MISS)) {
    return rfr_query_without_hit(tMaxIn, RFR_QUERY_UNRESOLVED);
  }
  return best;
}

fn rfr_pack_compact(result: RfrQueryResult, tMax: f32) -> vec4u {
  if (result.status == RFR_QUERY_HIT) {
    return vec4u(result.key, pack2x16unorm(result.barycentric));
  }
  return vec4u(bitcast<u32>(tMax), select(0xfffffffeu, 0xffffffffu, result.status == RFR_QUERY_MISS), 0u, 0u);
}

fn rfr_trace_compact(
  rayOrigin: vec3f,
  rayDir: vec3f,
  tMinIn: f32,
  tMaxIn: f32,
  rayMask: u32,
  filterOrdinal: u32,
  requireRefractive: bool,
  anyHit: bool,
  requireCastsShadow: bool,
  lid: u32
) -> vec4u {
  let result = rfr_trace_with_alpha_candidate(
    rayOrigin, rayDir, tMinIn, tMaxIn, rayMask, filterOrdinal, requireRefractive,
    anyHit, requireCastsShadow, lid, vec3u(0u)
  );
  return rfr_pack_compact(result, tMaxIn);
}

fn rfr_decode_hit_with_bary_opts(
  compact: vec4u,
  rayDir: vec3f,
  rawBary: vec2f,
  needOrigTri: bool,
  needSmoothNormal: bool
) -> GiCwbvh8RefractHit {
  let hitFound = compact.y < 0xfffffffeu;
  let bestOrdinal = compact.y;
  let bestTriIdx = compact.z;
  let bestBaryUV = rawBary;
  var result: GiCwbvh8RefractHit;
  result.hit = hitFound;
  result.escaped = compact.y == 0xffffffffu;
  result.frontFacing = false;
  result.hitT = bitcast<f32>(compact.x);
  result.ordinal = select(0xffffffffu, bestOrdinal, hitFound);
  result.matSlot = 0u;
  result.origTriIdx = 0u;
  result.baryUV = bestBaryUV;
  result.worldNormal = vec3f(0.0, 1.0, 0.0);
  result.worldGeomNormal = vec3f(0.0, 1.0, 0.0);
  if (hitFound) {
    let ord = bestOrdinal;
    ${coneClusterLodMinT > 0 ? /* wgsl */ `
    if ((bestTriIdx & 0x80000000u) != 0u) {
      result.matSlot = shi_inst_mat_slot(ord);
      result.frontFacing = true;
      let proxyAxis = (bestTriIdx >> 1u) & 3u;
      let proxySign = select(1.0, -1.0, (bestTriIdx & 1u) != 0u);
      var proxyN = vec3f(0.0, 1.0, 0.0);
      if ((bestTriIdx & 8u) == 0u) {
        proxyN = select(select(vec3f(0.0, 0.0, proxySign), vec3f(0.0, proxySign, 0.0), proxyAxis == 1u), vec3f(proxySign, 0.0, 0.0), proxyAxis == 0u);
      } else {
        let baseElem = min(proxyAxis, 2u);
        let col = vec3f(
          shi_w2o_elem(ord, baseElem),
          shi_w2o_elem(ord, 4u + baseElem),
          shi_w2o_elem(ord, 8u + baseElem)
        ) * proxySign;
        let colLen2 = dot(col, col);
        proxyN = select(-rayDir, col * inverseSqrt(colLen2), colLen2 > 1.0e-18);
      }
      if (dot(proxyN, rayDir) > 0.0) {
        proxyN = -proxyN;
      }
      result.worldGeomNormal = proxyN;
      result.worldNormal = proxyN;
      return result;
    }
    ` : ""}
    let bestClusterIdx = bestTriIdx >> 7u;
    let bestOrigLane = bestTriIdx & 127u;
    let hitTri = shi_core_load_cluster_tri(bestClusterIdx, bestOrigLane);
    if (!hitTri.valid) {
      result.hit = false;
      result.escaped = false;
      return result;
    }
    if (needOrigTri) {
      let origTri = shi_core_cluster_orig_tri(bestClusterIdx, bestOrigLane);
      if (origTri == 0xffffffffu) {
        result.hit = false;
        result.escaped = false;
        return result;
      }
      result.origTriIdx = origTri;
    }
    result.matSlot = shi_inst_mat_slot(ord);
    let ht0 = hitTri.v0;
    let he1 = hitTri.v1 - ht0;
    let he2 = hitTri.v2 - ht0;
    let bestLocalN = cross(he1, he2);
    let ordFlags = shi_inst_flags(ord);
    let m0 = vec3f(shi_w2o_elem(ord, 0u), shi_w2o_elem(ord, 1u), shi_w2o_elem(ord, 2u));
    let m1 = vec3f(shi_w2o_elem(ord, 4u), shi_w2o_elem(ord, 5u), shi_w2o_elem(ord, 6u));
    let m2 = vec3f(shi_w2o_elem(ord, 8u), shi_w2o_elem(ord, 9u), shi_w2o_elem(ord, 10u));
    var wgn = vec3f(dot(m0, bestLocalN), dot(m1, bestLocalN), dot(m2, bestLocalN));
    if ((ordFlags & ${GPU_INSTANCE_FLAGS.MirrorHandedness}u) != 0u) {
      wgn = -wgn;
    }
    let wgLen2 = dot(wgn, wgn);
    result.worldGeomNormal = select(vec3f(0.0, 1.0, 0.0), wgn * inverseSqrt(wgLen2), wgLen2 > 1.0e-18);
    result.worldNormal = result.worldGeomNormal;

    if (needSmoothNormal && shi_core_cfg.counts.w > 0u) {
      let localSmooth = shi_core_v5_cluster_smooth_normal(
        shi_core_meta_base(),
        bestClusterIdx,
        bestOrigLane,
        bestBaryUV
      );
      if (dot(localSmooth, localSmooth) > 1.0e-12) {
        var wsn = vec3f(dot(m0, localSmooth), dot(m1, localSmooth), dot(m2, localSmooth));
        let wsLen2 = dot(wsn, wsn);
        if (wsLen2 > 1.0e-12) {
          wsn *= inverseSqrt(wsLen2);
          if (dot(wsn, result.worldGeomNormal) < 0.0) {
            wsn = -wsn;
          }
          result.worldNormal = wsn;
        }
      }
    }

    ${withWpo ? /* wgsl */ `
    if (ordFlags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u && foliage_wind_is_active(){
      let firstTri=shi_core_cluster_first_tri(bestClusterIdx);
      if firstTri==0xffffffffu{result.hit=false;result.escaped=false;return result;}
      let attrs=world_wpo_aux_triangle_from_index(firstTri+bestOrigLane,bestOrigLane);
      if !attrs.valid{result.hit=false;result.escaped=false;return result;}
      let instance=shi_wpo_instance(ord);
      let w0=world_wpo_vertex(ht0,attrs.normal.x,attrs.color.x,attrs.hasColor,instance);
      let w1=world_wpo_vertex(hitTri.v1,attrs.normal.y,attrs.color.y,attrs.hasColor,instance);
      let w2=world_wpo_vertex(hitTri.v2,attrs.normal.z,attrs.color.z,attrs.hasColor,instance);
      let geom=cross(w1-w0,w2-w0);
      let geomLen2=dot(geom,geom);
      if !(geomLen2>1.0e-18){result.hit=false;result.escaped=false;return result;}
      result.worldGeomNormal=geom*inverseSqrt(geomLen2);
      let baryW=1.0-bestBaryUV.x-bestBaryUV.y;
      let localSmooth=world_wpo_oct_decode(attrs.normal.x)*baryW+
        world_wpo_oct_decode(attrs.normal.y)*bestBaryUV.x+world_wpo_oct_decode(attrs.normal.z)*bestBaryUV.y;
      let wsn=vec3f(dot(m0,localSmooth),dot(m1,localSmooth),dot(m2,localSmooth));
      let wsLen2=dot(wsn,wsn);
      result.worldNormal=result.worldGeomNormal;
      if wsLen2>1.0e-12{
        let unit=wsn*inverseSqrt(wsLen2);
        result.worldNormal=select(unit,-unit,dot(unit,result.worldGeomNormal)<0.0);
      }
    }` : ""}
    let isDoubleSided = (ordFlags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u;
    result.frontFacing = isDoubleSided || dot(result.worldGeomNormal, rayDir) <= 0.0;
  }
  return result;
}

fn rfr_decode_hit_with_bary(compact:vec4u,rayDir:vec3f,rawBary:vec2f)->GiCwbvh8RefractHit {
  return rfr_decode_hit_with_bary_opts(compact, rayDir, rawBary, true, true);
}

fn rfr_decode_compact_hit_fast(compact: vec4u, rayDir: vec3f, needSmoothNormal: bool) -> GiCwbvh8RefractHit {
  return rfr_decode_hit_with_bary_opts(compact, rayDir, unpack2x16unorm(compact.w), false, needSmoothNormal);
}

fn rfr_decode_compact_hit(compact:vec4u,rayDir:vec3f)->GiCwbvh8RefractHit{
  return rfr_decode_hit_with_bary(compact,rayDir,unpack2x16unorm(compact.w));
}
${canonicalOrdinary?`
// The current grid proved a unique retained triangle and excluded every
// closer unrepresented object. Refine its exact physical triangle with the
// same canonical local watertight arithmetic; never synthesize barycentrics
// or attributes from a representative plane. A disagreement stays pending.
fn gi_rfr_addressed_triangle(o:vec3f,d:vec3f,near:f32,far:f32,ord:u32,packed:u32)->RfrQueryResult{
 let pending=rfr_query_without_hit(far,RFR_QUERY_UNRESOLVED);
 let cluster=packed>>7u;let local=packed&127u;
 if ord>=shi_core_cfg.counts.x||cluster>=shi_core_cfg.offsets1.w||cluster>=arrayLength(&shi_cwbvh8_leaves)||!(near>=0.0&&far>=near)||!shi_tr_valid(ord){return pending;}
 let root=shi_inst_root_node(ord);let flags=shi_inst_flags(ord);
 if root>=arrayLength(&shi_cwbvh8_nodes)||(flags&${GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry}u)!=${GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry}u||
    (flags&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.MotionInvalid|GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster|GPU_INSTANCE_FLAGS.AuthoredSourceHeight}u)!=0u{return pending;}
 let leaf=shi_cwbvh8_leaves[cluster];let dir=leaf.directoryBase;
 if leaf.row>=0x02000000u||dir>=shi_core_cfg.limits.z||8u>shi_core_cfg.limits.z-dir{return pending;}
 let dirAt=shi_core_cfg.offsets1.z+dir;let at=dirAt+${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+leaf.row*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
 let instance=shi_core_cfg.offsets0.z+ord*${GPU_INSTANCE_RECORD_STRIDE/4}u;
 if at<dirAt||at>=shi_core_meta_base()||28u>shi_core_meta_base()-at||shi_core_meta[dirAt]!=0x31445147u||
   leaf.row>=shi_core_meta[dirAt+2u]||shi_core_meta[dirAt+4u]!=shi_core_meta[instance+${GPU_INSTANCE_RECORD_OFFSETS.bounds_min/4+3}u]||
   shi_core_meta[at+6u]!=5u||local>=shi_core_meta[at+3u]{return pending;}
 let tri=shi_core_load_cluster_tri(cluster,local);let original=shi_core_cluster_orig_tri(cluster,local);
 if !tri.valid||original==0xffffffffu{return pending;}
 let r0=vec4f(shi_w2o_elem(ord,0u),shi_w2o_elem(ord,4u),shi_w2o_elem(ord,8u),shi_w2o_elem(ord,3u));
 let r1=vec4f(shi_w2o_elem(ord,1u),shi_w2o_elem(ord,5u),shi_w2o_elem(ord,9u),shi_w2o_elem(ord,7u));
 let r2=vec4f(shi_w2o_elem(ord,2u),shi_w2o_elem(ord,6u),shi_w2o_elem(ord,10u),shi_w2o_elem(ord,11u));
 let lo=vec3f(dot(r0.xyz,o)+r0.w,dot(r1.xyz,o)+r1.w,dot(r2.xyz,o)+r2.w);
 let ld=vec3f(dot(r0.xyz,d),dot(r1.xyz,d),dot(r2.xyz,d));
 let h=gi_watertight_intersect(tri.v0,tri.v1,tri.v2,gi_watertight_setup(lo,ld),near,far);
 if h.unknown||!h.accepted{return pending;}
 let face=u32(h.front!=((flags&${GPU_INSTANCE_FLAGS.MirrorHandedness}u)!=0u));
 return RfrQueryResult(vec3u(bitcast<u32>(h.t),ord,packed),RFR_QUERY_HIT,h.barycentrics,dir,leaf.row,(original<<7u)|local,original,face);
}
fn gi_rfr_canonical_fact(q:RfrQueryResult)->GiSceneHitFact{
 var f:GiSceneHitFact;
 f.surface.x=bitcast<f32>(q.key.x);
 if q.status==RFR_QUERY_MISS{return f;}
 f.identity.x=2u;
 if q.status!=RFR_QUERY_HIT||q.key.y>=shi_core_cfg.counts.x||q.directoryBase==0xffffffffu{return f;}
 let ord=q.key.y;let cluster=q.key.z>>7u;let local=q.key.z&127u;
 if cluster>=shi_core_cfg.offsets1.w||cluster>=arrayLength(&shi_cwbvh8_leaves)||q.leafRow>=0x02000000u{return f;}
 let leaf=shi_cwbvh8_leaves[cluster];
 if leaf.directoryBase!=q.directoryBase||leaf.row!=q.leafRow||shi_core_cluster_orig_tri(cluster,local)!=q.originalPrimitive{return f;}
 let at=shi_core_cfg.offsets1.z+q.directoryBase+${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+q.leafRow*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
 if at>=shi_core_meta_base()||28u>shi_core_meta_base()-at{return f;}
 let instance=shi_core_cfg.offsets0.z+ord*${GPU_INSTANCE_RECORD_STRIDE/4}u;
 f.identity=vec4u(1u,ord,shi_inst_mat_slot(ord),shi_inst_flags(ord));
 f.geometry=vec4u(shi_core_meta[instance+${GPU_INSTANCE_RECORD_OFFSETS.product_table_slot/4}u],shi_core_meta[instance+${GPU_INSTANCE_RECORD_OFFSETS.bounds_min/4+3}u],q.originalPrimitive,shi_core_meta[at+15u]);
 f.surface=vec4f(bitcast<f32>(q.key.x),q.barycentric,f32(q.front));
 f.uvUnknown=vec4f(0.0,0.0,3.402823466e38,bitcast<f32>((q.leafRow<<7u)|local));
 f.work=vec4u(shi_core_meta[instance+${GPU_INSTANCE_RECORD_OFFSETS.geometry_record_index/4}u],0x80000000u|cluster,q.directoryBase,0u);
 return f;
}
fn gi_rfr_canonical_hit(q:RfrQueryResult,rd:vec3f,anyHit:bool)->GiCwbvh8RefractHit{
 var result:GiCwbvh8RefractHit;
 result.hitT=bitcast<f32>(q.key.x);result.ordinal=q.key.y;
 result.hit=q.status==RFR_QUERY_HIT;result.escaped=q.status==RFR_QUERY_MISS;
 // Visibility/tangent guards only need a real blocker/miss, never decode
 // another triangle or material context for their any-hit product.
 if anyHit||!result.hit{return result;}
 result=rfr_decode_hit_with_bary(vec4u(q.key,0u),rd,q.barycentric);
 if result.hit{result.frontFacing=q.front!=0u||(shi_inst_flags(q.key.y)&${GPU_INSTANCE_FLAGS.DoubleSided}u)!=0u;}
 return result;
}
`:""}
fn rfr_trace_ray(
  rayOrigin: vec3f,
  rayDir: vec3f,
  tMinIn: f32,
  tMaxIn: f32,
  rayMask: u32,
  filterOrdinal: u32,
  requireRefractive: bool,
  anyHit: bool,
  requireCastsShadow: bool,
  lid: u32
) -> GiCwbvh8RefractHit {
  return rfr_decode_compact_hit(
    rfr_trace_compact(rayOrigin, rayDir, tMinIn, tMaxIn, rayMask, filterOrdinal, requireRefractive, anyHit, requireCastsShadow, lid),
    rayDir
  );
}

fn rfr_trace_closest_compact(
  rayOrigin: vec3f,
  rayDir: vec3f,
  tMinIn: f32,
  tMaxIn: f32,
  rayMask: u32,
  filterOrdinal: u32,
  requireRefractive: bool,
  lid: u32
) -> vec4u {
  return rfr_trace_compact(rayOrigin, rayDir, tMinIn, tMaxIn, rayMask, filterOrdinal, requireRefractive, false, false, lid);
}

fn rfr_trace_closest_hit(
  rayOrigin: vec3f,
  rayDir: vec3f,
  tMinIn: f32,
  tMaxIn: f32,
  rayMask: u32,
  filterOrdinal: u32,
  requireRefractive: bool,
  lid: u32
) -> GiCwbvh8RefractHit {
  return rfr_decode_compact_hit(
    rfr_trace_compact(rayOrigin, rayDir, tMinIn, tMaxIn, rayMask, filterOrdinal, requireRefractive, false, false, lid),
    rayDir
  );
}

fn rfr_trace_any_shadow_blocker(
  rayOrigin: vec3f,
  rayDir: vec3f,
  tMinIn: f32,
  tMaxIn: f32,
  rayMask: u32,
  lid: u32
) -> bool {
  // Anything other than proven miss (0xffffffffu), including unresolved/alpha (0xfffffffeu),
  // must NOT be silently treated as visible.
  return rfr_trace_compact(rayOrigin, rayDir, tMinIn, tMaxIn, rayMask, 0xffffffffu, false, true, true, lid).y != 0xffffffffu;
}
`;
}

/**
 * Stripped, low-VGPR opaque-only closest-hit CWBVH-8 Core8 inline tracer for `Refl/TraceCwbvh8`.
 * Shares the exact Group 1 Core8 bind-group layout (`nodes`, `leaves`, `bank0`, `shi_core_meta`,
 * `shi_core_cfg`) while eliminating replay cursors, OMM/alpha/transparent/refractive/anyHit/
 * single-instance/exclude branches and precomputing world ray reciprocals once outside the loop.
 */
export function giCwbvh8OpaqueMirrorCore8InlineWgsl(
  wgSize = 64,
  groupIndex = 1,
  stackDepth = 12,
  withWpo = false,
  coneClusterLodMinT = 10.0,
  hotOnly = false
): string {
  const effectiveStackDepth = Math.max(4, Math.min(24, Math.floor(stackDepth)));
  const coneMinTExpr = coneClusterLodMinT.toFixed(3);
  return /* wgsl */ `
${GI_CWBVH8_STRUCTS_WGSL}

struct GiCwbvh8ShadowOptics {
  sigmaAIor: vec4f,
  optMeta: vec4u,
  surfaceMeta: vec4u,
}

struct GiCore8MetaConfig {
  limits: vec4u,
  offsets0: vec4u,
  offsets1: vec4u,
  counts: vec4u,
  offsets2: vec4u,
  ${withWpo ? "offsets3: vec4u," : ""}
}

@group(${groupIndex}) @binding(0) var<storage, read> shi_cwbvh8_nodes: array<GiCwbvh8Node>;
@group(${groupIndex}) @binding(1) var<storage, read> shi_cwbvh8_leaves: array<GiCwbvh8Leaf>;
${hotOnly ? "" : giSplitResidentBanksWgsl(groupIndex, 2, 14, 1, "shi_core_v5")}
@group(${groupIndex}) @binding(3) var<storage, read> shi_core_meta: array<u32>;
@group(${groupIndex}) @binding(4) var<uniform> shi_core_cfg: GiCore8MetaConfig;

fn shi_core_meta_base() -> u32 {
  return shi_core_cfg.offsets1.z + shi_core_cfg.limits.z;
}
${
  hotOnly
    ? ""
    : `fn shi_core_meta_word(word: u32) -> u32 {
  return shi_core_meta[word];
}
fn shi_core_meta_len() -> u32 {
  return arrayLength(&shi_core_meta);
}
${giV5ClusterDecodeHelpersWgsl(
  "shi_core_v5",
  "shi_core_v5_bank_word",
  "shi_core_v5_bank_len",
  "shi_core_meta_word",
  "shi_core_meta_len"
)}
fn shi_core_load_cluster_tri(clusterIdx: u32, origLane: u32) -> shi_core_v5_ClusterTri {
  if (clusterIdx >= shi_core_cfg.offsets1.w) {
    var invalid: shi_core_v5_ClusterTri;
    return invalid;
  }
  return shi_core_v5_load_cluster_tri(shi_core_cfg.offsets1.z, shi_core_meta_base(), clusterIdx, origLane);
}`
}

${withWpo ? /* wgsl */ `
${worldWpoVertexWgsl(groupIndex, 11, 12, 13)}
fn shi_wpo_word(at: u32) -> u32 { return shi_core_meta[shi_core_cfg.offsets3.x + at]; }
fn shi_wpo_word_count() -> u32 { return shi_core_cfg.offsets3.y; }
${worldWpoAuxReadWgsl("shi_wpo_word", "shi_wpo_word_count")}
fn shi_wpo_affine(ord: u32, word: u32) -> vec4f {
  let base = shi_core_cfg.offsets0.z + ord * 44u + word;
  return bitcast<vec4f>(vec4u(shi_core_meta[base], shi_core_meta[base + 1u], shi_core_meta[base + 2u], shi_core_meta[base + 3u]));
}
fn shi_wpo_instance(ord: u32) -> WorldWpoInstance {
  let bmin = shi_wpo_affine(ord, ${GPU_INSTANCE_RECORD_OFFSETS.bounds_min / 4}u);
  let bmax = shi_wpo_affine(ord, ${GPU_INSTANCE_RECORD_OFFSETS.bounds_max / 4}u);
  return WorldWpoInstance(
    shi_wpo_affine(ord, ${GPU_INSTANCE_RECORD_OFFSETS.current_affine / 4}u),
    shi_wpo_affine(ord, ${GPU_INSTANCE_RECORD_OFFSETS.current_affine / 4 + 4}u),
    shi_wpo_affine(ord, ${GPU_INSTANCE_RECORD_OFFSETS.current_affine / 4 + 8}u),
    bmin.xyz,
    bmax.xyz,
    bitcast<u32>(bmax.w)
  );
}
fn gi_leaf_finite(value: f32) -> bool { return (bitcast<u32>(value) & 0x7f800000u) != 0x7f800000u; }
${GI_WATERTIGHT_WGSL}
` : ""}

fn shi_optics_count() -> u32 { return shi_core_cfg.counts.y; }
fn shi_load_optics(slot: u32) -> GiCwbvh8ShadowOptics {
  let b = shi_core_cfg.offsets1.x + slot * 12u;
  return GiCwbvh8ShadowOptics(
    vec4f(bitcast<f32>(shi_core_meta[b]), bitcast<f32>(shi_core_meta[b + 1u]), bitcast<f32>(shi_core_meta[b + 2u]), bitcast<f32>(shi_core_meta[b + 3u])),
    vec4u(shi_core_meta[b + 4u], shi_core_meta[b + 5u], shi_core_meta[b + 6u], shi_core_meta[b + 7u]),
    vec4u(shi_core_meta[b + 8u], shi_core_meta[b + 9u], shi_core_meta[b + 10u], shi_core_meta[b + 11u])
  );
}
fn shi_load_top(idx: u32) -> GiTopNode {
  let b = shi_core_cfg.offsets0.x + idx * 8u;
  return GiTopNode(
    vec3f(bitcast<f32>(shi_core_meta[b]), bitcast<f32>(shi_core_meta[b + 1u]), bitcast<f32>(shi_core_meta[b + 2u])),
    shi_core_meta[b + 3u],
    vec3f(bitcast<f32>(shi_core_meta[b + 4u]), bitcast<f32>(shi_core_meta[b + 5u]), bitcast<f32>(shi_core_meta[b + 6u])),
    shi_core_meta[b + 7u]
  );
}
fn shi_inst_root_node(ord: u32) -> u32 { return shi_core_meta[shi_core_cfg.offsets0.y + ord * 4u]; }
fn shi_inst_mat_slot(ord: u32) -> u32 { return shi_core_meta[shi_core_cfg.offsets0.z + ord * 44u + 1u]; }
fn shi_inst_flags(ord: u32) -> u32 { return shi_core_meta[shi_core_cfg.offsets0.z + ord * 44u + 2u]; }
fn shi_w2o_elem(ord: u32, idx: u32) -> f32 { return bitcast<f32>(shi_core_meta[shi_core_cfg.offsets0.w + ord * 32u + 12u + idx]); }
fn shi_tr_valid(ord: u32) -> bool {
  let b = shi_core_cfg.offsets0.w + ord * 32u + 30u;
  return shi_core_meta[b] != 0u && (shi_core_meta[b + 1u] & 0x80000000u) == 0u;
}

var<workgroup> wg_mrr_stack: array<u32, ${wgSize * effectiveStackDepth}>;
var<workgroup> wg_mrr_stack_t: array<f32, ${wgSize * effectiveStackDepth}>;
var<workgroup> wg_mrr_ctx: array<u32, ${wgSize * 2}>;

fn mrr_box_span(originInv: vec3f, invDir: vec3f, low: vec3f, high: vec3f, tMin: f32, tMax: f32) -> vec2f {
  let pad = max(max(abs(low), abs(high)), vec3f(1.0)) * 1.0e-5 + vec3f(1.0e-4);
  let t0 = (low - pad) * invDir - originInv;
  let t1 = (high + pad) * invDir - originInv;
  let lo = min(t0, t1);
  let hi = max(t0, t1);
  return vec2f(max(tMin, max(lo.x, max(lo.y, lo.z))), min(tMax, min(hi.x, min(hi.y, hi.z))) * 1.00000024);
}

fn mrr_top_span(originInv: vec3f, invDir: vec3f, tMin: f32, bestT: f32, idx: u32) -> vec2f {
  let b = shi_core_cfg.offsets0.x + idx * 8u;
  if ((shi_core_meta[b + 7u] & 1u) == 0u) {
    return vec2f(1.0, 0.0);
  }
  let low = vec3f(bitcast<f32>(shi_core_meta[b]), bitcast<f32>(shi_core_meta[b + 1u]), bitcast<f32>(shi_core_meta[b + 2u]));
  let high = vec3f(bitcast<f32>(shi_core_meta[b + 4u]), bitcast<f32>(shi_core_meta[b + 5u]), bitcast<f32>(shi_core_meta[b + 6u]));
  return mrr_box_span(originInv, invDir, low, high, tMin, bestT);
}

fn mrr_tlas_ascend(lid: u32) -> bool {
  let tlasBitstack = wg_mrr_ctx[${wgSize}u + lid];
  if (tlasBitstack == 0u) {
    return false;
  }
  let tz = countTrailingZeros(tlasBitstack);
  wg_mrr_ctx[lid] = (wg_mrr_ctx[lid] >> tz) ^ 1u;
  wg_mrr_ctx[${wgSize}u + lid] = (tlasBitstack >> tz) ^ 1u;
  return true;
}

fn mrr_intersect_tri(v0: vec3f, e1: vec3f, e2: vec3f, ro: vec3f, rd: vec3f, tMin: f32, tMax: f32) -> f32 {
  let pvec = cross(rd, e2);
  let det = dot(e1, pvec);
  let ad = abs(det);
  if (ad <= 1.0e-12) {
    return -1.0;
  }
  let sgn = select(1.0, -1.0, det < 0.0);
  let eps = ad * 1.0e-5;
  let tvec = ro - v0;
  let u = dot(tvec, pvec) * sgn;
  if (u < -eps || u > ad + eps) {
    return -1.0;
  }
  let qvec = cross(tvec, e1);
  let v = dot(rd, qvec) * sgn;
  if (v < -eps || u + v > ad + eps) {
    return -1.0;
  }
  let td = dot(e2, qvec) * sgn;
  if (td < tMin * ad || td > tMax * ad) {
    return -1.0;
  }
  return td / ad;
}

fn mrr_oct_encode(n: vec3f) -> vec2f {
  let inv_l1 = 1.0 / max(abs(n.x) + abs(n.y) + abs(n.z), 1.0e-8);
  var p = n.xy * inv_l1;
  if (n.z < 0.0) {
    let old = p;
    p.x = (1.0 - abs(old.y)) * select(-1.0, 1.0, old.x >= 0.0);
    p.y = (1.0 - abs(old.x)) * select(-1.0, 1.0, old.y >= 0.0);
  }
  return clamp(p, vec2f(-1.0), vec2f(1.0));
}

// Returns vec4u(bitcast<u32>(bestT), bestOrdinal, bestTriOrProxy, bestLocalNOct); bestOrdinal == 0xffffffffu on miss.
fn mrr_trace_opaque_closest(rayOrigin: vec3f, rayDir: vec3f, tMaxIn: f32, lid: u32) -> vec4u {
  let tMin = 5.0e-5;
  var bestT = max(tMin, tMaxIn);
  let leafLimit = shi_core_cfg.limits.w;
  if (bestT <= tMin || leafLimit == 0u || leafLimit > 0x80000u) {
    return vec4u(bitcast<u32>(tMaxIn), 0xffffffffu, 0u, 0u);
  }
  let rootN = shi_load_top(1u);
  if ((rootN.occupied & 1u) == 0u) {
    return vec4u(bitcast<u32>(tMaxIn), 0xffffffffu, 0u, 0u);
  }
  let safeWorldDir = select(rayDir, select(vec3f(1.0e-18), vec3f(-1.0e-18), rayDir < vec3f(0.0)), abs(rayDir) < vec3f(1.0e-18));
  let worldInvDir = vec3f(1.0) / safeWorldDir;
  let worldOriginInv = rayOrigin * worldInvDir;
  let rootSpan = mrr_box_span(worldOriginInv, worldInvDir, rootN.low, rootN.high, tMin, bestT);
  if (rootSpan.x > rootSpan.y) {
    return vec4u(bitcast<u32>(tMaxIn), 0xffffffffu, 0u, 0u);
  }
  wg_mrr_ctx[lid] = 1u;
  wg_mrr_ctx[${wgSize}u + lid] = 0u;

  var bestOrd = 0xffffffffu;
  var bestTri = 0u;
  var bestLocalNOct = 0u;
  var inBlas = false;
  var curOrd = 0u;
  var localOrigin = vec3f(0.0);
  var localDir = vec3f(0.0);
  var localInvDir = vec3f(1.0);
  var bMinT = tMin;
  var nodeGroup = 0u;
  var nodeGroupNearT = tMin;
  var triGroup = 0u;
  var outerTriGroup = 0u;
  var outerSp = 0u;
  var sp = 0u;
  var runLoop = true;
  var remainingTop = leafLimit * 2u - 1u;
  let metaBase = shi_core_meta_base();
  let dirOrigin = shi_core_cfg.offsets1.z;
  let nodeCount = arrayLength(&shi_cwbvh8_nodes);
  let leafCount = arrayLength(&shi_cwbvh8_leaves);

  while (runLoop) {
    if (!inBlas) {
      var tlasNode = wg_mrr_ctx[lid];
      var tlasBitstack = wg_mrr_ctx[${wgSize}u + lid];
      loop {
        if (remainingTop == 0u || tlasNode == 0u || tlasNode >= leafLimit * 2u) {
          runLoop = false;
          break;
        }
        remainingTop -= 1u;
        var descend = false;
        if (tlasNode >= leafLimit) {
          let topN = shi_load_top(tlasNode);
          if ((topN.occupied & 1u) != 0u) {
            let ordinal = topN.instance;
            let worldBox = mrr_box_span(worldOriginInv, worldInvDir, topN.low, topN.high, tMin, bestT);
            if (worldBox.x <= worldBox.y) {
              let srcFlags = shi_inst_flags(ordinal);
              let opaqueActive =
                (srcFlags & (${GPU_INSTANCE_FLAGS.Active}u | ${GPU_INSTANCE_FLAGS.Transparent}u | ${GPU_INSTANCE_FLAGS.AlphaTested}u)) == ${GPU_INSTANCE_FLAGS.Active}u;
              if (opaqueActive) {
                let rootNode = shi_inst_root_node(ordinal);
                if (rootNode < 0xfffffffeu && shi_tr_valid(ordinal)) {
                  ${coneClusterLodMinT > 0 ? /* wgsl */ `
                  if (worldBox.x >= ${coneMinTExpr}) {
                    let instExt = topN.high - topN.low;
                    if (max(instExt.x, max(instExt.y, instExt.z)) <= worldBox.x * 0.42) {
                      let lodT = max(tMin, worldBox.x);
                      if (lodT < bestT) {
                        let tSlab0 = topN.low * worldInvDir - worldOriginInv;
                        let tSlab1 = topN.high * worldInvDir - worldOriginInv;
                        let tMin3 = min(tSlab0, tSlab1);
                        let slabAxis = select(select(2u, 1u, tMin3.y >= tMin3.x && tMin3.y >= tMin3.z), 0u, tMin3.x >= tMin3.y && tMin3.x >= tMin3.z);
                        let slabNeg = select(0u, 1u, rayDir[slabAxis] > 0.0);
                        bestT = lodT;
                        bestOrd = ordinal;
                        bestTri = 0x80000000u | (slabAxis << 1u) | slabNeg;
                        if (tlasBitstack == 0u) {
                          runLoop = false;
                          break;
                        }
                        let tzLod = countTrailingZeros(tlasBitstack);
                        tlasNode = (tlasNode >> tzLod) ^ 1u;
                        tlasBitstack = (tlasBitstack >> tzLod) ^ 1u;
                        continue;
                      }
                    }
                  }` : ""}
                  let r0 = vec4f(shi_w2o_elem(ordinal, 0u), shi_w2o_elem(ordinal, 4u), shi_w2o_elem(ordinal, 8u), shi_w2o_elem(ordinal, 3u));
                  let r1 = vec4f(shi_w2o_elem(ordinal, 1u), shi_w2o_elem(ordinal, 5u), shi_w2o_elem(ordinal, 9u), shi_w2o_elem(ordinal, 7u));
                  let r2 = vec4f(shi_w2o_elem(ordinal, 2u), shi_w2o_elem(ordinal, 6u), shi_w2o_elem(ordinal, 10u), shi_w2o_elem(ordinal, 11u));
                  localOrigin = vec3f(dot(r0.xyz, rayOrigin) + r0.w, dot(r1.xyz, rayOrigin) + r1.w, dot(r2.xyz, rayOrigin) + r2.w);
                  localDir = vec3f(dot(r0.xyz, rayDir), dot(r1.xyz, rayDir), dot(r2.xyz, rayDir));
                  let safeDir = select(localDir, select(vec3f(1.0e-18), vec3f(-1.0e-18), localDir < vec3f(0.0)), abs(localDir) < vec3f(1.0e-18));
                  localInvDir = vec3f(1.0) / safeDir;
                  curOrd = ordinal;
                  bMinT = worldBox.x;
                  nodeGroup = (rootNode & 0x00ffffffu) | (1u << 24u);
                  nodeGroupNearT = worldBox.x;
                  triGroup = 0u;
                  outerTriGroup = 0u;
                  outerSp = 0u;
                  sp = 0u;
                  wg_mrr_ctx[lid] = tlasNode;
                  wg_mrr_ctx[${wgSize}u + lid] = tlasBitstack;
                  inBlas = true;
                  break;
                }
              }
            }
          }
        } else {
          // Root and every descended/sibling TLAS internal node already passed (occupied & 1u) != 0u in parent.
          let li = tlasNode * 2u;
          let ri = li + 1u;
          let ls = mrr_top_span(worldOriginInv, worldInvDir, tMin, bestT, li);
          let rs = mrr_top_span(worldOriginInv, worldInvDir, tMin, bestT, ri);
          let hl = ls.x <= ls.y;
          let hr = rs.x <= rs.y;
          if (hl && hr) {
            tlasBitstack = (tlasBitstack << 1u) | 1u;
            tlasNode = select(ri, li, ls.x <= rs.x);
            descend = true;
          } else if (hl || hr) {
            tlasBitstack = tlasBitstack << 1u;
            tlasNode = select(ri, li, hl);
            descend = true;
          }
        }
        if (!descend) {
          if (tlasBitstack == 0u) {
            runLoop = false;
            break;
          }
          let tz = countTrailingZeros(tlasBitstack);
          tlasNode = (tlasNode >> tz) ^ 1u;
          tlasBitstack = (tlasBitstack >> tz) ^ 1u;
        }
      }
    } else if (triGroup >= 0x01000000u) {
      let shLeafBase = triGroup & 0x00ffffffu;
      let lMask = triGroup >> 24u;
      let lb = countTrailingZeros(lMask);
      triGroup = shLeafBase | ((lMask & ~(1u << lb)) << 24u);
      if (shLeafBase + lb >= leafCount) {
        continue;
      }
      let leaf = shi_cwbvh8_leaves[shLeafBase + lb];
      if (leaf.directoryBase == 0x7ffffffdu) {
        continue;
      }
      if ((leaf.triCount & 0x80000000u) != 0u) {
        let subRoot = leaf.triCount & 0x00ffffffu;
        if (nodeGroup >= 0x01000000u && sp < ${effectiveStackDepth}u) {
          wg_mrr_stack[sp * ${wgSize}u + lid] = nodeGroup;
          wg_mrr_stack_t[sp * ${wgSize}u + lid] = nodeGroupNearT;
          sp += 1u;
          nodeGroup = 0u;
        }
        if (triGroup >= 0x01000000u) {
          outerTriGroup = triGroup;
          outerSp = sp;
          triGroup = 0u;
        }
        nodeGroup = subRoot | (1u << 24u);
        nodeGroupNearT = bMinT;
        continue;
      }
      let isFullCluster = (leaf.triCount & 0x40000000u) != 0u;
      let clusterIdx = select((leaf.triCount >> 3u) & 0x03ffffffu, leaf.triCount & 0x3fffffffu, isFullCluster);
      let triCountInLeaf = select(leaf.triCount & 7u, leaf.firstTri & 0xffu, isFullCluster);
      if (triCountInLeaf == 0u || clusterIdx >= shi_core_cfg.offsets1.w) {
        continue;
      }
      let hdrAt = metaBase + clusterIdx * 8u;
      let hw1 = shi_core_meta[hdrAt + 1u];
      let cTriCnt = (shi_core_meta[hdrAt + 2u] >> 8u) & 0xffu;
      if ((hw1 & 0x80000000u) == 0u || cTriCnt == 0u) {
        continue;
      }
      let isHot = (hw1 & 0x20000000u) != 0u;
      ${hotOnly ? "if (!isHot) { continue; }" : ""}
      var tAt = 0u;
      if (${hotOnly ? "true" : "isHot"}) {
        let hotRel = shi_core_meta[hdrAt + 3u];
        let fTri = leaf.firstTri;
        let sLane =
          ((fTri >> 7u) & 1u) |
          ((fTri >> 14u) & 2u) |
          ((fTri >> 21u) & 4u) |
          ((fTri >> 28u) & 8u) |
          ((leaf.triCount >> 25u) & 16u);
        tAt = dirOrigin + hotRel + select(sLane * 4u, 0u, isFullCluster) * 9u;
      }
      for (var ci = 0u; ci < triCountInLeaf; ci++) {
        let origLane = select((leaf.firstTri >> (ci * 8u)) & 127u, ci, isFullCluster);
        if (origLane >= cTriCnt) {
          continue;
        }
        ${
          hotOnly
            ? `let v0 = vec3f(bitcast<f32>(shi_core_meta[tAt]), bitcast<f32>(shi_core_meta[tAt + 1u]), bitcast<f32>(shi_core_meta[tAt + 2u]));
        let p1 = vec3f(bitcast<f32>(shi_core_meta[tAt + 3u]), bitcast<f32>(shi_core_meta[tAt + 4u]), bitcast<f32>(shi_core_meta[tAt + 5u]));
        let p2 = vec3f(bitcast<f32>(shi_core_meta[tAt + 6u]), bitcast<f32>(shi_core_meta[tAt + 7u]), bitcast<f32>(shi_core_meta[tAt + 8u]));
        tAt += 9u;`
            : `var v0: vec3f;
        var p1: vec3f;
        var p2: vec3f;
        if (isHot) {
          v0 = vec3f(bitcast<f32>(shi_core_meta[tAt]), bitcast<f32>(shi_core_meta[tAt + 1u]), bitcast<f32>(shi_core_meta[tAt + 2u]));
          p1 = vec3f(bitcast<f32>(shi_core_meta[tAt + 3u]), bitcast<f32>(shi_core_meta[tAt + 4u]), bitcast<f32>(shi_core_meta[tAt + 5u]));
          p2 = vec3f(bitcast<f32>(shi_core_meta[tAt + 6u]), bitcast<f32>(shi_core_meta[tAt + 7u]), bitcast<f32>(shi_core_meta[tAt + 8u]));
          tAt += 9u;
        } else {
          let coldTri = shi_core_v5_load_cluster_tri(dirOrigin, metaBase, clusterIdx, origLane);
          if (!coldTri.valid) {
            continue;
          }
          v0 = coldTri.v0;
          p1 = coldTri.v1;
          p2 = coldTri.v2;
        }`
        }
        let e1 = p1 - v0;
        let e2 = p2 - v0;
        ${withWpo ? /* wgsl */ `
        var hitT = -1.0;
        if ((shi_inst_flags(curOrd) & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u && foliage_wind_is_active()) {
          let attrs = world_wpo_aux_triangle(leaf.directoryBase, leaf.row, origLane);
          if (attrs.valid) {
            let instWpo = shi_wpo_instance(curOrd);
            let w0 = world_wpo_vertex(v0, attrs.normal.x, attrs.color.x, attrs.hasColor, instWpo);
            let w1 = world_wpo_vertex(p1, attrs.normal.y, attrs.color.y, attrs.hasColor, instWpo);
            let w2 = world_wpo_vertex(p2, attrs.normal.z, attrs.color.z, attrs.hasColor, instWpo);
            let exact = gi_watertight_intersect(w0, w1, w2, gi_watertight_setup(rayOrigin, rayDir), bMinT, bestT);
            if (!exact.unknown && exact.accepted) {
              hitT = exact.t;
            }
          }
        } else {
          hitT = mrr_intersect_tri(v0, e1, e2, localOrigin, localDir, bMinT, bestT);
        }` : "let hitT = mrr_intersect_tri(v0, e1, e2, localOrigin, localDir, bMinT, bestT);"}
        if (hitT > 0.0 && hitT < bestT) {
          bestT = hitT;
          bestOrd = curOrd;
          bestTri = 0u;
          let ln = cross(e1, e2);
          let ln2 = dot(ln, ln);
          let lnu = select(vec3f(0.0, 1.0, 0.0), ln * inverseSqrt(ln2), ln2 > 1.0e-18);
          bestLocalNOct = pack2x16snorm(mrr_oct_encode(lnu));
        }
      }
    } else if (nodeGroup >= 0x01000000u) {
      if (nodeGroupNearT > bestT) {
        nodeGroup = 0u;
        continue;
      }
      let baseN = nodeGroup & 0x00ffffffu;
      let nMask = nodeGroup >> 24u;
      let nb = countTrailingZeros(nMask);
      let remN = nMask & ~(1u << nb);
      if (remN != 0u && sp < ${effectiveStackDepth}u) {
        wg_mrr_stack[sp * ${wgSize}u + lid] = baseN | (remN << 24u);
        wg_mrr_stack_t[sp * ${wgSize}u + lid] = nodeGroupNearT;
        sp += 1u;
      }
      let curNode = baseN + nb;
      nodeGroup = 0u;
      nodeGroupNearT = bMinT;
      if (curNode >= nodeCount) {
        continue;
      }
      let p_e = shi_cwbvh8_nodes[curNode].p_e_imask;
      let base_meta = shi_cwbvh8_nodes[curNode].base_meta;
      let adjO = (bitcast<vec3f>(p_e.xyz) - localOrigin) * localInvDir;
      let adjStep = vec3f(
        bitcast<f32>((p_e.w & 0xffu) << 23u),
        bitcast<f32>(((p_e.w >> 8u) & 0xffu) << 23u),
        bitcast<f32>(((p_e.w >> 16u) & 0xffu) << 23u)
      ) * localInvDir;
      ${withWpo ? /* wgsl */ `
      let wpoActive = (shi_inst_flags(curOrd) & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u && foliage_wind_is_active();
      var wpoInstance: WorldWpoInstance;
      if (wpoActive) { wpoInstance = shi_wpo_instance(curOrd); }
      let wpoOrigin = bitcast<vec3f>(p_e.xyz);
      let wpoStep = vec3f(
        bitcast<f32>((p_e.w & 0xffu) << 23u),
        bitcast<f32>(((p_e.w >> 8u) & 0xffu) << 23u),
        bitcast<f32>(((p_e.w >> 16u) & 0xffu) << 23u)
      );` : ""}
      let negX = adjStep.x < 0.0;
      let negY = adjStep.y < 0.0;
      let negZ = adjStep.z < 0.0;
      var hitPacked = 0u;
      var nearChildT = 3.0e38;
      var remChildT = 3.0e38;
      var curFar = bestT;
      let qx_v = shi_cwbvh8_nodes[curNode].q_x;
      let qy_v = shi_cwbvh8_nodes[curNode].q_y;
      let qz_v = shi_cwbvh8_nodes[curNode].q_z;
      for (var half = 0u; half < 2u; half++) {
        let mw = select(base_meta.w, base_meta.z, half == 0u);
        if (mw == 0u) {
          continue;
        }
        let rxLo = select(qx_v.y, qx_v.x, half == 0u);
        let rxHi = select(qx_v.w, qx_v.z, half == 0u);
        let ryLo = select(qy_v.y, qy_v.x, half == 0u);
        let ryHi = select(qy_v.w, qy_v.z, half == 0u);
        let rzLo = select(qz_v.y, qz_v.x, half == 0u);
        let rzHi = select(qz_v.w, qz_v.z, half == 0u);
        let qxNear = select(rxLo, rxHi, negX);
        let qxFar  = select(rxHi, rxLo, negX);
        let qyNear = select(ryLo, ryHi, negY);
        let qyFar  = select(ryHi, ryLo, negY);
        let qzNear = select(rzLo, rzHi, negZ);
        let qzFar  = select(rzHi, rzLo, negZ);
        ${[0, 8, 16, 24]
          .map(
            (sh) => `{
          let slotMeta = (mw >> ${sh}u) & 0xffu;
          if (slotMeta != 0u) {
            let tx0 = fma(f32((qxNear >> ${sh}u) & 0xffu), adjStep.x, adjO.x);
            let tx1 = fma(f32((qxFar >> ${sh}u) & 0xffu), adjStep.x, adjO.x);
            let ty0 = fma(f32((qyNear >> ${sh}u) & 0xffu), adjStep.y, adjO.y);
            let ty1 = fma(f32((qyFar >> ${sh}u) & 0xffu), adjStep.y, adjO.y);
            let tz0 = fma(f32((qzNear >> ${sh}u) & 0xffu), adjStep.z, adjO.z);
            let tz1 = fma(f32((qzFar >> ${sh}u) & 0xffu), adjStep.z, adjO.z);
            var tn = max(bMinT, max(tx0, max(ty0, tz0)));
            var tf = min(curFar, min(tx1, min(ty1, tz1))) * 1.00000024;
            ${withWpo ? /* wgsl */ `
            if (wpoActive) {
              let qlo = vec3f(f32((rxLo >> ${sh}u) & 255u), f32((ryLo >> ${sh}u) & 255u), f32((rzLo >> ${sh}u) & 255u));
              let qhi = vec3f(f32((rxHi >> ${sh}u) & 255u), f32((ryHi >> ${sh}u) & 255u), f32((rzHi >> ${sh}u) & 255u));
              let span = world_wpo_box_span(wpoOrigin + wpoStep * qlo, wpoOrigin + wpoStep * qhi, wpoInstance, rayOrigin, rayDir, vec2f(bMinT, curFar));
              tn = span.x; tf = span.y;
            }` : ""}
            if (tn <= tf) {
              let off = slotMeta & 0x1fu;
              if ((slotMeta & ${GI_CWBVH8_META_INTERNAL_BIT}u) != 0u) {
                hitPacked |= (1u << off);
                if (tn < nearChildT) {
                  remChildT = min(remChildT, nearChildT);
                  nearChildT = tn;
                  hitPacked = (hitPacked & 0x0000ffffu) | (off << 16u);
                } else {
                  remChildT = min(remChildT, tn);
                }
              } else {
                ${coneClusterLodMinT > 0 ? /* wgsl */ `
                if (tn >= ${coneMinTExpr} && (tf - tn) <= tn * 0.45) {
                  let lodT = max(tMin, 0.5 * (tn + tf));
                  if (lodT < bestT) {
                    let localAxis = select(select(2u, 1u, ty0 >= tx0 && ty0 >= tz0), 0u, tx0 >= ty0 && tx0 >= tz0);
                    let localNeg = select(0u, 1u, localDir[localAxis] > 0.0);
                    bestT = lodT;
                    curFar = lodT;
                    bestOrd = curOrd;
                    bestTri = 0x80000008u | (localAxis << 1u) | localNeg;
                  } else {
                    hitPacked |= (1u << (off + 8u));
                  }
                } else {
                  hitPacked |= (1u << (off + 8u));
                }` : `hitPacked |= (1u << (off + 8u));`}
              }
            }
          }
        }`
          )
          .join("\n        ")}
      }
      let hitLeafMask = (hitPacked >> 8u) & 0xffu;
      let hitIntMask = hitPacked & 0xffu;
      let bestBit = (hitPacked >> 16u) & 0xffu;
      if (hitLeafMask != 0u) {
        triGroup = (base_meta.y & 0x00ffffffu) | (hitLeafMask << 24u);
      }
      if (hitIntMask != 0u) {
        let childBase = base_meta.x & 0x00ffffffu;
        let rem = hitIntMask & ~(1u << bestBit);
        if (rem != 0u && sp < ${effectiveStackDepth}u) {
          wg_mrr_stack[sp * ${wgSize}u + lid] = childBase | (rem << 24u);
          wg_mrr_stack_t[sp * ${wgSize}u + lid] = remChildT;
          sp += 1u;
        }
        nodeGroup = childBase | (1u << (24u + bestBit));
        nodeGroupNearT = nearChildT;
      }
    } else if (outerTriGroup >= 0x01000000u && sp == outerSp) {
      triGroup = outerTriGroup;
      outerTriGroup = 0u;
    } else if (sp > 0u) {
      sp -= 1u;
      nodeGroup = wg_mrr_stack[sp * ${wgSize}u + lid];
      nodeGroupNearT = wg_mrr_stack_t[sp * ${wgSize}u + lid];
    } else {
      inBlas = false;
      runLoop = mrr_tlas_ascend(lid);
    }
  }
  return vec4u(bitcast<u32>(bestT), bestOrd, bestTri, bestLocalNOct);
}
`;
}

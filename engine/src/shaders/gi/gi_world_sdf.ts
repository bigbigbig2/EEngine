import { MESH_SDF_BAND_BRIXELS_V1, MESH_SDF_BRICK_BRIXELS_V1, MESH_SDF_BRICK_SPAN_V1 } from "../../assets/MeshSdfFormatV1.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../../gpu/GeometryQueryInstanceAbi.js";

/**
 * World sparse SDF composition (G1 step 2, design §3.1 "合成"). One tile == one mesh SDF
 * brick (8 brixels / axis, 7-brixel span): this makes the atlas's byte math match the
 * design's own memory table exactly (16384 tiles x 512 B = 8 MiB).
 *
 * Two independent ring page tables (fine / coarse), each `GI_WORLD_SDF_TABLE_DIM` pages per
 * axis, toroidally addressed by `pageCoord mod dim`. Deliberate simplification vs. the
 * design text: each level gets its OWN dedicated atlas region sized to its own full table
 * (no cross-level slot sharing/eviction). This trades the stated "16k tiles shared" budget
 * for a safe, allocator-free 1:1 page-table-slot <-> atlas-tile-slot mapping — a ring
 * table's own wraparound already reclaims a slot's previous content when a new page
 * coordinate rotates into it, so no separate LRU/eviction code is needed. Flagged for
 * reconciliation once G1 step 5 has real hardware numbers (see docs/history/workstreams/gi-log.md).
 *
 * Second deliberate simplification: the per-candidate asset-local sample reuses the
 * existing `gi_distance_lower_bound` conservative nearest-brixel lookup (already used
 * unchanged elsewhere for SDF empty-space skipping) instead of a new cross-brick trilinear
 * routine. The design calls for true trilinear; this is a precision simplification, not a
 * correctness one (the result is always a valid conservative lower bound), deferred to
 * calibration (G1 step 5) once there is a GPU session to verify a trilinear rewrite against.
 *
 * Third deliberate simplification, REVISED after G1 step 3's real-hardware run: the atlas
 * is `r32uint` (always a core-writable storage-texture format per the WebGPU spec), not
 * `r8unorm` and not the originally-planned `r8uint` either. On real hardware (a 1650
 * Ti-class NVIDIA Turing adapter, G1 step 3's gi-sdf-trace oracle) `r8uint` is rejected at
 * texture creation with `StorageBinding` usage — single-channel 8-bit formats are not in
 * core WebGPU's always-supported storage-texture format list, and requiring the
 * `texture-formats-tier1` feature for a format this fundamental to the design is not
 * worth gating device creation on. Only the low byte of each texel is ever meaningful (the
 * same 0-255 quantised band value the design always intended); the remaining 3 bytes are
 * padding. This is a 4x memory cost over the design's 8 MiB/level estimate — see G1 step
 * 5's memory account for the real total, and docs/history/workstreams/gi-log.md's step 3 entry for
 * the hardware evidence. Step 3's tracer reads with plain `textureLoad` (unfiltered,
 * nearest-voxel: simplification 2 above), never a filtered sampler.
 *
 * KNOWN GAP (not a simplification — fix before step 3): the candidate gather below reads
 * `gi_top`/`gi_query_limits` from `GiSceneQuery.topLevelCandidates`, but that top-level BVH
 * is only actually built as a side effect of `GiSceneQuery.encode()` (its first call per
 * command runs `gi_build_top` + `gi_refit_leaves`). Nothing calls `encode()` today (G1
 * steps 3-4 and G2 are not wired), so `gi_top` stays at its zero-initialised default and
 * every tile's candidate gather finds zero candidates — every composed tile currently
 * resolves to "no nearby surface" regardless of real geometry. This is harmless today
 * (nothing reads the atlas yet) but MUST be fixed — either by forcing a 1-ray
 * `GiSceneQuery.encode()` call once per generation before composing, or by having
 * `GiSceneLease`/`GiSceneQuery` trigger its own build independent of a ray batch — before
 * G1 step 3 relies on this data being real.
 */

export const GI_WORLD_SDF_TILE_BRIXELS = MESH_SDF_BRICK_BRIXELS_V1; // 8 voxels / axis / tile
export const GI_WORLD_SDF_TILE_SPAN = MESH_SDF_BRICK_SPAN_V1; // 7 sample intervals / tile
export const GI_WORLD_SDF_BAND_VOXELS = MESH_SDF_BAND_BRIXELS_V1; // encoded distance band, in voxels
export const GI_WORLD_SDF_FINE_VOXEL = 0.1; // L0 fine cascade voxel size (0.7 m page span, +-8.05 m)
export const GI_WORLD_SDF_COARSE_VOXEL = 0.5; // L1 coarse cascade voxel size (3.5 m page span, +-40.25 m)
export const GI_WORLD_SDF_FAR_VOXEL = 2.0; // L2 far cascade voxel size (14.0 m page span, +-161.0 m XZ, +-63.0 m Y)
export const GI_WORLD_SDF_ATLAS_GRID = 32; // tiles / atlas axis (32x32xN layout -> 256x256xZ r8unorm 3D)
/** Ring table dimension (pages / axis) for L0 and L1 cascades. */
export const GI_WORLD_SDF_TABLE_DIM = 23;
/** Fine cascade guaranteed camera-relative coverage, one page short of the full radius. */
export const GI_WORLD_SDF_FINE_GUARANTEED_RADIUS = (GI_WORLD_SDF_TABLE_DIM / 2 - 1) * (GI_WORLD_SDF_FINE_VOXEL * GI_WORLD_SDF_TILE_SPAN);
export const GI_WORLD_SDF_TABLE_SLOTS = GI_WORLD_SDF_TABLE_DIM ** 3; // 12,167
/** L2 far cascade ring dimensions (23 x 9 x 23 = 4,761 pages -> +-161.0 m horizontal, +-63.0 m vertical). */
export const GI_WORLD_SDF_FAR_TABLE_DIM_XZ = 23;
export const GI_WORLD_SDF_FAR_TABLE_DIM_Y = 9;
export const GI_WORLD_SDF_FAR_TABLE_SLOTS =
  GI_WORLD_SDF_FAR_TABLE_DIM_XZ * GI_WORLD_SDF_FAR_TABLE_DIM_Y * GI_WORLD_SDF_FAR_TABLE_DIM_XZ; // 4,761
export const GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS =
  GI_WORLD_SDF_TABLE_SLOTS + GI_WORLD_SDF_FAR_TABLE_SLOTS; // 16,928
export const GI_WORLD_SDF_ATLAS_WIDTH = GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_TILE_BRIXELS; // 256
export const GI_WORLD_SDF_ATLAS_HEIGHT = GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_TILE_BRIXELS; // 256
export const GI_WORLD_SDF_COARSE_ATLAS_LAYERS = Math.ceil(
  GI_WORLD_SDF_TABLE_SLOTS / (GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_ATLAS_GRID)
); // 12 brick layers = 96 Z-texels
export const GI_WORLD_SDF_ATLAS_DEPTH = GI_WORLD_SDF_COARSE_ATLAS_LAYERS * GI_WORLD_SDF_TILE_BRIXELS; // 96 (6.00 MiB)
/** L2 far cascade brick pool appended at Z >= 96 of `coarseAtlas`: [256, 256, 64] r8unorm = +4.00 MiB (8,192 bricks >= 4,761 L2 slots). */
export const GI_WORLD_SDF_FAR_ATLAS_LAYERS = 8;
export const GI_WORLD_SDF_FAR_ATLAS_DEPTH = GI_WORLD_SDF_FAR_ATLAS_LAYERS * GI_WORLD_SDF_TILE_BRIXELS; // 64 (+4.00 MiB)
export const GI_WORLD_SDF_COARSE_PLUS_FAR_ATLAS_DEPTH =
  GI_WORLD_SDF_ATLAS_DEPTH + GI_WORLD_SDF_FAR_ATLAS_DEPTH; // 160 (10.00 MiB L1+L2, 16.00 MiB L0+L1+L2)
export const GI_WORLD_SDF_FAR_ATLAS_SLOT_BASE =
  GI_WORLD_SDF_COARSE_ATLAS_LAYERS * GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_ATLAS_GRID; // 12,288
export const GI_WORLD_SDF_K_COMPOSE = 256;
export const GI_WORLD_SDF_B_COMPOSE = 512;
// G1 step 5 fix (real-hardware Sponza run): a full 8x8x8=512-invocation workgroup exceeds
// WebGPU's DEFAULT `maxComputeInvocationsPerWorkgroup` (256) -- this adapter (1650 Ti)
// supports up to 1024 via `requiredLimits`, but requesting that limit would be a
// renderer-device-wide change outside this module's scope (every Renderer instance would
// have to request it, GI-enabled or not). Previously this compile failure was silently
// swallowed (`.then(fulfilled, () => undefined)`), so `GiWorldSdf`'s `pipeline` stayed
// null forever with zero trace and `compose()` always no-op'd -- caught only by this
// step's first real end-to-end GPU run. Fixed within budget instead: XY stays 8x8 (one
// thread per brixel column), Z drops to 4 and each invocation processes two z-halves
// (z and z+4) in a loop, at half the dispatch footprint (256 invocations/tile).
export const GI_WORLD_SDF_WORKGROUP = GI_WORLD_SDF_TILE_BRIXELS; // 8 (X/Y only)
export const GI_WORLD_SDF_WORKGROUP_Z = GI_WORLD_SDF_TILE_BRIXELS / 2; // 4 (halved Z)
/** Page-table sentinels (anchor A3-style three-state semantics applied to pages: resident
 * slot index, proven empty, or not yet composed/over budget). */
export const GI_WORLD_SDF_PAGE_UNKNOWN = 0xffffffff;
export const GI_WORLD_SDF_PAGE_EMPTY = 0xfffffffe;
/** High-bit page-table tags on occupied ring slots (< 2^29, Card C C5):
 * - PROXY_BIT: tile is occupied and at least one fine candidate fell back to coarse mip 2 proxy
 * - PARTIAL_BIT: tile is occupied alongside an unrepresented candidate or capped traversal (hits remain valid; brick exit without hit resolves to UNKNOWN) */
export const GI_WORLD_SDF_PAGE_SLOT_MASK = 0x1fffffff;
export const GI_WORLD_SDF_PAGE_PROXY_BIT = 0x20000000;
export const GI_WORLD_SDF_PAGE_PARTIAL_BIT = 0x40000000;
/** Per-page 4 B Plane-1 coverage & reason directory flags (Card C USGRF, < 150 KiB across L0/L1/L2):
 * - bits [0..3]: coverage status (`UNRESOLVED=0`, `PROVEN_EMPTY=1`, `SAMPLABLE=2`, `PROXY_ONLY=3`)
 * - bits [4..15]: diagnostic reason mask (`OVERFLOW`, `INCOMPLETE`, `MISSING_REP`, `MIP2_PROXY`)
 * - bits [16..31]: clamped 16-bit static candidate count evaluated for this brick. */
export const GI_WORLD_SDF_PAGE_STATUS_UNRESOLVED = 0;
export const GI_WORLD_SDF_PAGE_STATUS_PROVEN_EMPTY = 1;
export const GI_WORLD_SDF_PAGE_STATUS_SAMPLABLE = 2;
export const GI_WORLD_SDF_PAGE_STATUS_PROXY_ONLY = 3;
export const GI_WORLD_SDF_PAGE_REASON_OVERFLOW = 1 << 4;
export const GI_WORLD_SDF_PAGE_REASON_INCOMPLETE = 1 << 5;
export const GI_WORLD_SDF_PAGE_REASON_MISSING_REP = 1 << 6;
export const GI_WORLD_SDF_PAGE_REASON_MIP2_PROXY = 1 << 7;
/** One compose request, 8 u32 words (32 B, matches storage buffer alignment conventions
 * used elsewhere in this module): page coordinate (i32 x3), level (0 = L0 fine, 1 = L1 coarse, 2 = L2 far),
 * ring slot, then 3 reserved words (padding only; never read). */
export const GI_WORLD_SDF_REQUEST_WORDS = 8;

/**
 * Card F5 Plane-2 local dynamic + near-field `< 10 cm` thin-geometry instance table appended
 * after Plane 1 of `fineTable` (0 extra storage buffer bindings; +16 KiB total):
 *   Header (12 u32 at GI_WORLD_LOCAL_INST_HEADER_BASE):
 *     [0] = totalCount (0..128), [1] = dynamicCount, [2] = thinCount, [3] = reserved
 *     [4..6] = global union AABB min.xyz (order-preserving u32 float encoding for 0-loop ray early-out)
 *     [7..9] = global union AABB max.xyz (order-preserving u32 float encoding)
 *     [10..11] = reserved
 *   SoA Plane-2A Hot AABB Table (8 u32 = 32 B each, up to 128 records at GI_WORLD_LOCAL_INST_DATA_BASE):
 *     [0..2] = worldMin.xyz (f32), [3] = flags (bit0=dynamic, bit1=thin, bit2=hasMip0)
 *     [4..6] = worldMax.xyz (f32), [7] = minScale (f32)
 *   SoA Plane-2B Cold OBB/Mip0 Payload (24 u32 = 96 B each, at GI_WORLD_LOCAL_INST_PAYLOAD_BASE):
 *     [0..11]  = worldToObject 3x4 row-major affine matrix (12 f32)
 *     [12..14] = localBoundsMin.xyz (f32), [15] = mip0IndexWord (0xffffffff if none)
 *     [16..18] = localBoundsMax.xyz (f32), [19] = mip0PageWord (0xffffffff if none)
 *     [20..22] = worldCenter.xyz (f32), [23] = instanceSlot (u32)
 */
export const GI_WORLD_LOCAL_INST_HEADER_BASE = 2 * GI_WORLD_SDF_TABLE_SLOTS;
export const GI_WORLD_LOCAL_INST_HEADER_WORDS = 12;
export const GI_WORLD_LOCAL_INST_DATA_BASE =
  GI_WORLD_LOCAL_INST_HEADER_BASE + GI_WORLD_LOCAL_INST_HEADER_WORDS;
export const GI_WORLD_LOCAL_INST_AABB_WORDS = 8;
export const GI_WORLD_LOCAL_INST_PAYLOAD_WORDS = 24;
export const GI_WORLD_LOCAL_INST_WORDS = GI_WORLD_LOCAL_INST_AABB_WORDS + GI_WORLD_LOCAL_INST_PAYLOAD_WORDS; // 32
export const GI_WORLD_LOCAL_INST_MAX = 128;
export const GI_WORLD_LOCAL_INST_PAYLOAD_BASE =
  GI_WORLD_LOCAL_INST_DATA_BASE + GI_WORLD_LOCAL_INST_MAX * GI_WORLD_LOCAL_INST_AABB_WORDS;
/** Thin static instances cap at 16 so >= 112 slots remain guaranteed for dynamic occluders and static rooms stay Roofline-tight. */
export const GI_WORLD_LOCAL_INST_THIN_SOFT_CAP = 16;
export const GI_WORLD_FINE_TABLE_TOTAL_WORDS =
  GI_WORLD_LOCAL_INST_DATA_BASE + GI_WORLD_LOCAL_INST_MAX * GI_WORLD_LOCAL_INST_WORDS;
export const GI_WORLD_LOCAL_FLAG_DYNAMIC = 1;
export const GI_WORLD_LOCAL_FLAG_THIN = 2;
export const GI_WORLD_LOCAL_FLAG_HAS_MIP0 = 4;
/** World-space min-axis thickness threshold for sub-voxel thin geometry (< 9.5 cm slips through L0 10 cm SDF voxels). */
export const GI_WORLD_LOCAL_THIN_AXIS_MAX_M = 0.095;
export const GI_WORLD_LOCAL_THIN_NEAR_RADIUS_M = 8.0;

export const GI_WORLD_SDF_ASSET_DIRECTORY_WGSL = /* wgsl */ `
struct GiWorldSdfAssetRow {
  key: vec4u,
  mip0: vec2u,
  mip2: vec2u,
}
@group(0) @binding(1) var<storage, read> gi_world_sdf_directory: array<GiWorldSdfAssetRow>;

fn gi_world_sdf_key_less(a: vec3u, b: vec3u) -> bool {
  return a.x < b.x || (a.x == b.x && (a.y < b.y || (a.y == b.y && a.z < b.z)));
}

/** Binary search mirroring \`gi_query_asset\`'s key space (product, generation, reference),
 * but over this module's own directory — never the shared \`gi_assets\` table. Returns
 * mip0/mip2 == GI_WORLD_SDF_NO_INDEX (both words) when the key is absent. */
fn gi_world_sdf_asset(key: vec3u) -> GiWorldSdfAssetRow {
  var first = 0u;
  var end = arrayLength(&gi_world_sdf_directory);
  while first < end {
    let middle = first + (end - first) / 2u;
    if gi_world_sdf_key_less(gi_world_sdf_directory[middle].key.xyz, key) {
      first = middle + 1u;
    } else {
      end = middle;
    }
  }
  if first < arrayLength(&gi_world_sdf_directory) && all(gi_world_sdf_directory[first].key.xyz == key) {
    return gi_world_sdf_directory[first];
  }
  return GiWorldSdfAssetRow(vec4u(0xffffffffu), vec2u(0xffffffffu), vec2u(0xffffffffu));
}
`;

/**
 * The compose kernel. Group 0 bindings (deliberately its own layout, independent of
 * \`GiSceneQuery\`'s bind group, which this reuses only by sharing GPUBuffer references):
 * 0 requests (read), 1 asset directory (read, see above), 2 world SDF asset index
 * (read), 3 world SDF asset pages (read), 4 \`gi_top\` (read, shared top-level BVH, the
 * design's "现有实例顶层索引"), 5 \`gi_query_limits\`-shaped uniform (read), 6 instance
 * records (read), 7 instance transforms (read), 8 fine atlas (write), 9 coarse atlas
 * (write).
 */
export function giWorldSdfComposeWgsl(): string {
  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
${GI_WORLD_SDF_ASSET_DIRECTORY_WGSL}

struct GiWorldSdfRequest {
  page: vec3i,
  level: u32,
  slot: u32,
  // Three scalar u32 pads (not vec3u, whose 16-byte WGSL alignment would inflate the struct
  // from 32 B / 8 words to 48 B / 12 words and misalign 2/3 of every compose batch).
  pad0: u32,
  pad1: u32,
  pad2: u32,
}
@group(0) @binding(0) var<storage, read> gi_world_sdf_requests: array<GiWorldSdfRequest>;
@group(0) @binding(2) var<storage, read> gi_world_sdf_blob: array<u32>;

struct GiWorldSdfTopNode {
  low: vec3f,
  instance: u32,
  high: vec3f,
  occupied: u32,
}
@group(0) @binding(4) var<storage, read> gi_world_sdf_top: array<GiWorldSdfTopNode>;
@group(0) @binding(5) var<uniform> gi_world_sdf_limits: vec4u;
@group(0) @binding(6) var<storage, read> gi_world_sdf_instances: array<EEngineInstanceRecord>;
@group(0) @binding(7) var<storage, read> gi_world_sdf_transforms: array<GeometryQueryInstance>;
@group(0) @binding(8) var gi_world_sdf_fine_atlas: texture_storage_3d<r8unorm, write>;
@group(0) @binding(9) var gi_world_sdf_coarse_atlas: texture_storage_3d<r8unorm, write>;
@group(0) @binding(10) var<storage, read> gi_world_sdf_dynamic_mask: array<u32>;
@group(0) @binding(11) var<storage, read_write> gi_world_sdf_fine_table: array<u32>;
@group(0) @binding(12) var<storage, read_write> gi_world_sdf_coarse_table: array<u32>;

fn gi_world_sdf_affine(matrix: array<f32, 12>, point: vec3f, weight: f32) -> vec3f {
  return vec3f(matrix[0], matrix[1], matrix[2]) * point.x +
    vec3f(matrix[4], matrix[5], matrix[6]) * point.y +
    vec3f(matrix[8], matrix[9], matrix[10]) * point.z +
    vec3f(matrix[3], matrix[7], matrix[11]) * weight;
}

/** Smallest column length of the instance's object-to-world linear part: the conservative
 * (smallest, never-overestimating) world-per-object-unit scale (design §3.1 "保守最小缩放"). */
fn gi_world_sdf_minimum_scale(matrix: array<f32, 12>) -> f32 {
  let a = length(vec3f(matrix[0], matrix[1], matrix[2]));
  let b = length(vec3f(matrix[4], matrix[5], matrix[6]));
  let c = length(vec3f(matrix[8], matrix[9], matrix[10]));
  return min(a, min(b, c));
}

/** Conservative asset-local distance lookup at \`local\`, within one asset's SDF (\`indexBase\`
 * / \`pageBase\` into \`gi_world_sdf_index\` / \`gi_world_sdf_pages\`). Mirrors
 * \`gi_distance_lower_bound\` (gi_asset_distance.ts) exactly: nearest-brixel lookup with a
 * conservative safety margin, not a true trilinear interpolation (flagged simplification,
 * see file header). Returns a negative value when \`local\` falls outside the asset's band. */
/** World-space distance from \`local\` to one asset's SDF mip (\`indexBase\`/\`pageBase\`),
 * accounting for anisotropic/non-uniform instance scale via the local SDF gradient:
 *   d_world = d_obj / ||(worldToObject)^T * normalize(grad_obj)||
 * Returns -1.0 when \`local\` is outside the asset's grid, in an empty brick, or saturated at
 * the mip's band ceiling (>= 254.5 / 255), so callers can fall back to mip 2 or treat the
 * point as outside this asset's band without shrinking a saturated 4*h ceiling by minScale
 * into a phantom solid wall. */
fn gi_world_sdf_asset_world_distance(local: vec3f, indexBase: u32, pageBase: u32,
  transform: GeometryQueryInstance, minScale: f32, obbWorldDist: f32) -> f32 {
  let word = indexBase;
  if word + 8u > arrayLength(&gi_world_sdf_blob) {
    return -1.0;
  }
  let center = bitcast<vec3f>(vec3u(gi_world_sdf_blob[word], gi_world_sdf_blob[word + 1u], gi_world_sdf_blob[word + 2u]));
  let h = bitcast<f32>(gi_world_sdf_blob[word + 3u]);
  let dimensions = vec3u(gi_world_sdf_blob[word + 4u], gi_world_sdf_blob[word + 5u], gi_world_sdf_blob[word + 6u]);
  let coordinate = (local - center) / h;
  let grid = floor(coordinate / ${MESH_SDF_BRICK_SPAN_V1}.0);
  if any(grid < vec3f(0.0)) || any(grid >= vec3f(dimensions)) {
    return -1.0;
  }
  let brick = vec3u(grid);
  let key = (brick.z * dimensions.y + brick.y) * dimensions.x + brick.x;
  var begin = 0u;
  var end = gi_world_sdf_blob[word + 7u];
  while begin < end {
    let middle = (begin + end) >> 1u;
    if gi_world_sdf_blob[word + 8u + 2u * middle] < key {
      begin = middle + 1u;
    } else {
      end = middle;
    }
  }
  if !(begin < gi_world_sdf_blob[word + 7u] && gi_world_sdf_blob[word + 8u + 2u * begin] == key) {
    return -1.0;
  }
  let side = ${MESH_SDF_BRICK_BRIXELS_V1}u;
  let baseByte = gi_world_sdf_blob[word + 9u + 2u * begin];
  if pageBase + ((baseByte + side * side * side - 1u) >> 2u) >= arrayLength(&gi_world_sdf_blob) {
    return -1.0;
  }
  // In-brick trilinear interpolation: brick has 8 brixels/axis spanning 7 intervals, so
  // c0 in [0..6] and c0 + 1 in [1..7] always live inside the same brick (no cross-brick read).
  let inBrick = clamp(coordinate - grid * ${MESH_SDF_BRICK_SPAN_V1}.0, vec3f(0.0), vec3f(${MESH_SDF_BRICK_SPAN_V1}.0));
  let c0 = vec3u(min(floor(inBrick), vec3f(${MESH_SDF_BRICK_SPAN_V1 - 1}.0)));
  let f = inBrick - vec3f(c0);
  var corners: array<f32, 8>;
  for (var dz = 0u; dz < 2u; dz++) {
    for (var dy = 0u; dy < 2u; dy++) {
      for (var dx = 0u; dx < 2u; dx++) {
        let p = c0 + vec3u(dx, dy, dz);
        let byte = baseByte + (p.z * side + p.y) * side + p.x;
        let q = (gi_world_sdf_blob[pageBase + (byte >> 2u)] >> ((byte & 3u) * 8u)) & 255u;
        corners[(dz << 2u) | (dy << 1u) | dx] = f32(q);
      }
    }
  }
  let c00 = mix(corners[0], corners[1], f.x);
  let c10 = mix(corners[2], corners[3], f.x);
  let c01 = mix(corners[4], corners[5], f.x);
  let c11 = mix(corners[6], corners[7], f.x);
  let interpolated = mix(mix(c00, c10, f.y), mix(c01, c11, f.y), f.z);
  if interpolated >= 254.5 {
    return -1.0;
  }
  let objectDistance = interpolated * (${MESH_SDF_BAND_BRIXELS_V1}.0 / 255.0) * h;
  let gx = mix(mix(corners[1] - corners[0], corners[3] - corners[2], f.y),
               mix(corners[5] - corners[4], corners[7] - corners[6], f.y), f.z);
  let gy = mix(mix(corners[2] - corners[0], corners[3] - corners[1], f.x),
               mix(corners[6] - corners[4], corners[7] - corners[5], f.x), f.z);
  let gz = mix(mix(corners[4] - corners[0], corners[5] - corners[1], f.x),
               mix(corners[6] - corners[2], corners[7] - corners[3], f.x), f.y);
  let gObj = vec3f(gx, gy, gz);
  let gLen2 = dot(gObj, gObj);
  var scale = select(1.0, minScale, minScale > 0.0);
  if gLen2 > 1.0e-8 {
    let nObj = gObj * inverseSqrt(gLen2);
    let inv = transform.worldToObject;
    let nWorld = vec3f(
      dot(vec3f(inv[0], inv[1], inv[2]), nObj),
      dot(vec3f(inv[4], inv[5], inv[6]), nObj),
      dot(vec3f(inv[8], inv[9], inv[10]), nObj)
    );
    let nWorldLen = length(nWorld);
    if nWorldLen > 1.0e-12 {
      scale = 1.0 / nWorldLen;
    }
  }
  return max(objectDistance * scale, obbWorldDist);
}

var<workgroup> gi_world_sdf_candidates: array<u32, ${GI_WORLD_SDF_K_COMPOSE}>;
var<workgroup> gi_world_sdf_cand_rows: array<vec4u, ${GI_WORLD_SDF_K_COMPOSE}>;
var<workgroup> gi_world_sdf_cand_meta: array<vec2f, ${GI_WORLD_SDF_K_COMPOSE}>;
var<workgroup> gi_world_sdf_candidate_count: u32;
var<workgroup> gi_world_sdf_bvh_stack: array<u32, 64>;
var<workgroup> gi_world_sdf_bvh_sp: u32;
var<workgroup> gi_world_sdf_bvh_visited: u32;
var<workgroup> gi_world_sdf_overflow: u32;
var<workgroup> gi_world_sdf_incomplete: atomic<u32>;
var<workgroup> gi_world_sdf_used_proxy: atomic<u32>;
var<workgroup> gi_world_sdf_had_missing_rep: atomic<u32>;
var<workgroup> gi_world_sdf_total_cands: u32;
var<workgroup> gi_world_sdf_tile_occupied: atomic<u32>;

/** Streams up to K_COMPOSE non-deformable instances (anchor A8) per batch whose world AABB
 * overlaps \`low\`..\`high\`, pausing and resuming the 64-entry BVH stack across up to 4 batches
 * (1,024 candidates/tile) so a 257th small sole occluder is never dropped and >32,768-visit /
 * >1,024-candidate truncations explicitly flag \`gi_world_sdf_incomplete\` instead of falsely
 * certifying PAGE_EMPTY. Invocation 0 only. */
fn gi_world_sdf_gather_batch(low: vec3f, high: vec3f, level: u32) {
  let minExtent = select(select(${GI_WORLD_SDF_COARSE_VOXEL * 0.7}, 1.0e-5, level == 0u), 1.25, level == 2u);
  var sp = gi_world_sdf_bvh_sp;
  var visited = gi_world_sdf_bvh_visited;
  var batchCount = 0u;
  while sp != 0u && batchCount < ${GI_WORLD_SDF_K_COMPOSE}u {
    if visited >= 32768u {
      atomicStore(&gi_world_sdf_incomplete, 1u);
      sp = 0u;
      break;
    }
    sp--;
    let index = gi_world_sdf_bvh_stack[sp];
    let node = gi_world_sdf_top[index];
    visited++;
    if any(node.high < low) || any(node.low > high) {
      continue;
    }
    if index >= gi_world_sdf_limits.w {
      if node.occupied == 0u {
        continue;
      }
      let ext = node.high - node.low;
      let maxAxis = max(ext.x, max(ext.y, ext.z));
      if maxAxis < minExtent {
        continue;
      }
      let dynWord = node.instance >> 5u;
      if dynWord < arrayLength(&gi_world_sdf_dynamic_mask) &&
        (gi_world_sdf_dynamic_mask[dynWord] & (1u << (node.instance & 31u))) != 0u {
        continue;
      }
      let instance = gi_world_sdf_instances[node.instance];
      if instance.dynamic_revision != 0u || (instance.flags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u {
        continue;
      }
      let transform = gi_world_sdf_transforms[node.instance];
      if (transform.shardGenerationMaskFlags[3] & 0x80000000u) != 0u || transform.shardGenerationMaskFlags[2] == 0u {
        continue;
      }
      gi_world_sdf_candidates[batchCount] = node.instance;
      batchCount++;
      continue;
    }
    if node.occupied == 0u {
      continue;
    }
    if sp + 2u > 64u {
      atomicStore(&gi_world_sdf_incomplete, 1u);
      continue;
    }
    gi_world_sdf_bvh_stack[sp] = index * 2u;
    gi_world_sdf_bvh_stack[sp + 1u] = index * 2u + 1u;
    sp += 2u;
  }
  gi_world_sdf_bvh_sp = sp;
  gi_world_sdf_bvh_visited = visited;
  gi_world_sdf_candidate_count = batchCount;
}

@compute @workgroup_size(${GI_WORLD_SDF_WORKGROUP}, ${GI_WORLD_SDF_WORKGROUP}, ${GI_WORLD_SDF_WORKGROUP_Z})
fn gi_world_sdf_compose(@builtin(workgroup_id) tile: vec3u, @builtin(local_invocation_id) local: vec3u,
  @builtin(local_invocation_index) flat: u32) {
  let request = gi_world_sdf_requests[tile.x];
  let fine = request.level == 0u;
  let far = request.level == 2u;
  let voxelSize = select(select(${GI_WORLD_SDF_COARSE_VOXEL}, ${GI_WORLD_SDF_FINE_VOXEL}, fine), ${GI_WORLD_SDF_FAR_VOXEL}, far);
  let pageOrigin = vec3f(request.page) * f32(${MESH_SDF_BRICK_SPAN_V1}) * voxelSize;
  let bandWorld = f32(${GI_WORLD_SDF_BAND_VOXELS}) * voxelSize;
  let expand = vec3f(bandWorld);
  let gatherLow = pageOrigin - expand;
  let gatherHigh = pageOrigin + f32(${MESH_SDF_BRICK_SPAN_V1}) * voxelSize + expand;

  if flat == 0u {
    gi_world_sdf_candidate_count = 0u;
    gi_world_sdf_total_cands = 0u;
    gi_world_sdf_bvh_visited = 0u;
    let over = gi_world_sdf_limits.x > gi_world_sdf_limits.w;
    gi_world_sdf_overflow = select(0u, 1u, over);
    atomicStore(&gi_world_sdf_incomplete, 0u);
    atomicStore(&gi_world_sdf_used_proxy, 0u);
    atomicStore(&gi_world_sdf_had_missing_rep, 0u);
    atomicStore(&gi_world_sdf_tile_occupied, 0u);
    if !over && gi_world_sdf_limits.x > 0u {
      gi_world_sdf_bvh_stack[0] = 1u;
      gi_world_sdf_bvh_sp = 1u;
    } else {
      gi_world_sdf_bvh_sp = 0u;
    }
  }
  let overflow = workgroupUniformLoad(&gi_world_sdf_overflow);

  let atlasSlot = select(request.slot, ${GI_WORLD_SDF_FAR_ATLAS_SLOT_BASE}u + request.slot, far);
  let tileOrigin = vec3u(
    (atlasSlot % ${GI_WORLD_SDF_ATLAS_GRID}u) * ${GI_WORLD_SDF_TILE_BRIXELS}u,
    ((atlasSlot / ${GI_WORLD_SDF_ATLAS_GRID}u) % ${GI_WORLD_SDF_ATLAS_GRID}u) * ${GI_WORLD_SDF_TILE_BRIXELS}u,
    (atlasSlot / (${GI_WORLD_SDF_ATLAS_GRID}u * ${GI_WORLD_SDF_ATLAS_GRID}u)) * ${GI_WORLD_SDF_TILE_BRIXELS}u
  );

  let worldPos0 = pageOrigin + vec3f(f32(local.x), f32(local.y), f32(local.z)) * voxelSize;
  let zStepWorld = f32(${GI_WORLD_SDF_WORKGROUP_Z}) * voxelSize;
  var nearest0 = bandWorld;
  var nearest1 = bandWorld;
  var localIncomplete = false;
  var localMissingRep = false;
  var localProxy = false;

  if overflow == 0u {
    for (var batch = 0u; batch < 4u; batch++) {
      if workgroupUniformLoad(&gi_world_sdf_bvh_sp) == 0u {
        break;
      }
      if flat == 0u {
        gi_world_sdf_gather_batch(gatherLow, gatherHigh, request.level);
        gi_world_sdf_total_cands += gi_world_sdf_candidate_count;
      }
      let candidates = min(workgroupUniformLoad(&gi_world_sdf_candidate_count), ${GI_WORLD_SDF_K_COMPOSE}u);
      if flat < candidates {
        let instanceIndex = gi_world_sdf_candidates[flat];
        let source = gi_world_sdf_instances[instanceIndex];
        let transform = gi_world_sdf_transforms[instanceIndex];
        let generation = eengine_instance_geometry_generation(source);
        let row = gi_world_sdf_asset(vec3u(source.product_table_slot, generation, source.geometry_record_index));
        let c0col = vec3f(transform.objectToWorld[0], transform.objectToWorld[1], transform.objectToWorld[2]);
        let c1col = vec3f(transform.objectToWorld[4], transform.objectToWorld[5], transform.objectToWorld[6]);
        let c2col = vec3f(transform.objectToWorld[8], transform.objectToWorld[9], transform.objectToWorld[10]);
        let l0 = length(c0col);
        let l1 = length(c1col);
        let l2 = length(c2col);
        let minScale = min(l0, min(l1, l2));
        let ml0 = max(l0, 1.0e-12);
        let ml1 = max(l1, 1.0e-12);
        let ml2 = max(l2, 1.0e-12);
        let orthogonal = abs(dot(c0col, c1col)) <= 1.0e-3 * ml0 * ml1 &&
                         abs(dot(c0col, c2col)) <= 1.0e-3 * ml0 * ml2 &&
                         abs(dot(c1col, c2col)) <= 1.0e-3 * ml1 * ml2;
        var tryMip0 = fine;
        if !fine && row.mip0.x != 0xffffffffu {
          let mip0HWorld = bitcast<f32>(gi_world_sdf_blob[row.mip0.x + 3u]) * minScale;
          tryMip0 = mip0HWorld >= voxelSize * 0.45;
        }
        let missingRep = row.mip0.x == 0xffffffffu && row.mip2.x == 0xffffffffu && row.key.w != 0u;
        let isProxy = fine && row.mip0.x == 0xffffffffu && row.mip2.x != 0xffffffffu && row.key.w == 2u;
        let flags = select(0u, 1u, tryMip0) |
                    select(0u, 2u, orthogonal) |
                    select(0u, 4u, missingRep) |
                    select(0u, 8u, isProxy);
        gi_world_sdf_cand_rows[flat] = vec4u(row.mip0, row.mip2);
        gi_world_sdf_cand_meta[flat] = vec2f(minScale, bitcast<f32>(flags));
      }
      workgroupBarrier();

      for (var c = 0u; c < candidates; c++) {
        let row = gi_world_sdf_cand_rows[c];
        let candMeta = gi_world_sdf_cand_meta[c];
        let minScale = candMeta.x;
        let flags = bitcast<u32>(candMeta.y);
        let tryMip0 = (flags & 1u) != 0u;
        let orthogonal = (flags & 2u) != 0u;
        let missingRep = (flags & 4u) != 0u;
        let isProxy = (flags & 8u) != 0u;
        if row.x == 0xffffffffu && row.z == 0xffffffffu {
          if missingRep {
            let instanceIndex = gi_world_sdf_candidates[c];
            let source = gi_world_sdf_instances[instanceIndex];
            let transform = gi_world_sdf_transforms[instanceIndex];
            let boundsMin = source.bounds_min.xyz;
            let boundsMax = source.bounds_max.xyz;
            let local0 = gi_world_sdf_affine(transform.worldToObject, worldPos0, 1.0);
            let local1 = local0 + vec3f(transform.worldToObject[8], transform.worldToObject[9], transform.worldToObject[10]) * zStepWorld;
            var overlaps = !orthogonal;
            if orthogonal {
              let out0 = local0 - clamp(local0, boundsMin, boundsMax);
              let out1 = local1 - clamp(local1, boundsMin, boundsMax);
              let d0 = length(gi_world_sdf_affine(transform.objectToWorld, out0, 0.0));
              let d1 = length(gi_world_sdf_affine(transform.objectToWorld, out1, 0.0));
              overlaps = min(d0, d1) <= bandWorld;
            }
            if overlaps {
              localIncomplete = true;
              localMissingRep = true;
            }
          }
          continue;
        }
        let instanceIndex = gi_world_sdf_candidates[c];
        let source = gi_world_sdf_instances[instanceIndex];
        let transform = gi_world_sdf_transforms[instanceIndex];
        let boundsMin = source.bounds_min.xyz;
        let boundsMax = source.bounds_max.xyz;
        let local0 = gi_world_sdf_affine(transform.worldToObject, worldPos0, 1.0);
        let local1 = local0 + vec3f(transform.worldToObject[8], transform.worldToObject[9], transform.worldToObject[10]) * zStepWorld;

        // Half 0 (local.z)
        {
          var obbDist0 = 0.0;
          var skip0 = false;
          if orthogonal {
            let outside0 = local0 - clamp(local0, boundsMin, boundsMax);
            if dot(outside0, outside0) > 0.0 {
              obbDist0 = length(gi_world_sdf_affine(transform.objectToWorld, outside0, 0.0));
              skip0 = obbDist0 >= nearest0;
            }
          }
          if !skip0 {
            var wd0 = -1.0;
            var usedFallback0 = false;
            if tryMip0 && row.x != 0xffffffffu {
              wd0 = gi_world_sdf_asset_world_distance(local0, row.x, row.y, transform, minScale, obbDist0);
            }
            if wd0 < 0.0 && row.z != 0xffffffffu {
              wd0 = gi_world_sdf_asset_world_distance(local0, row.z, row.w, transform, minScale, obbDist0);
              usedFallback0 = isProxy;
            }
            if wd0 >= 0.0 {
              if wd0 < nearest0 && usedFallback0 {
                localProxy = true;
              }
              nearest0 = min(nearest0, wd0);
            } else if !fine && orthogonal && obbDist0 > 0.0 {
              // Keep OBB fallback strictly above hitEps (0.50 * voxelSize) for both L1 and L2 so hollow/concave
              // far buildings never solidify into false OBB walls.
              let minClamp = voxelSize * 0.75;
              nearest0 = min(nearest0, max(obbDist0, minClamp));
            }
          }
        }

        // Half 1 (local.z + 4)
        {
          var obbDist1 = 0.0;
          var skip1 = false;
          if orthogonal {
            let outside1 = local1 - clamp(local1, boundsMin, boundsMax);
            if dot(outside1, outside1) > 0.0 {
              obbDist1 = length(gi_world_sdf_affine(transform.objectToWorld, outside1, 0.0));
              skip1 = obbDist1 >= nearest1;
            }
          }
          if !skip1 {
            var wd1 = -1.0;
            var usedFallback1 = false;
            if tryMip0 && row.x != 0xffffffffu {
              wd1 = gi_world_sdf_asset_world_distance(local1, row.x, row.y, transform, minScale, obbDist1);
            }
            if wd1 < 0.0 && row.z != 0xffffffffu {
              wd1 = gi_world_sdf_asset_world_distance(local1, row.z, row.w, transform, minScale, obbDist1);
              usedFallback1 = isProxy;
            }
            if wd1 >= 0.0 {
              if wd1 < nearest1 && usedFallback1 {
                localProxy = true;
              }
              nearest1 = min(nearest1, wd1);
            } else if !fine && orthogonal && obbDist1 > 0.0 {
              let minClamp = voxelSize * 0.75;
              nearest1 = min(nearest1, max(obbDist1, minClamp));
            }
          }
        }
      }
      workgroupBarrier();
    }
    if flat == 0u && gi_world_sdf_bvh_sp > 0u {
      atomicStore(&gi_world_sdf_incomplete, 1u);
    }
  }
  if localIncomplete {
    atomicStore(&gi_world_sdf_incomplete, 1u);
  }
  if localMissingRep {
    atomicStore(&gi_world_sdf_had_missing_rep, 1u);
  }
  if localProxy {
    atomicStore(&gi_world_sdf_used_proxy, 1u);
  }
  let q0 = u32(round(clamp(nearest0 / bandWorld, 0.0, 1.0) * 255.0));
  let q1 = u32(round(clamp(nearest1 / bandWorld, 0.0, 1.0) * 255.0));
  if q0 < 255u || q1 < 255u {
    atomicStore(&gi_world_sdf_tile_occupied, 1u);
  }
  workgroupBarrier();
  let incomplete = atomicLoad(&gi_world_sdf_incomplete) != 0u;
  let hadMissingRep = atomicLoad(&gi_world_sdf_had_missing_rep) != 0u;
  let usedProxy = atomicLoad(&gi_world_sdf_used_proxy) != 0u;
  let tileEmpty = overflow == 0u && atomicLoad(&gi_world_sdf_tile_occupied) == 0u;
  // GPU-owned page table + Plane-1 4 B coverage & reason directory (Anchor A3, Card C USGRF):
  // - overflow or (tileEmpty && incomplete) -> PAGE_UNKNOWN (UNRESOLVED, never false PAGE_EMPTY)
  // - tileEmpty && !incomplete -> PAGE_EMPTY (PROVEN_EMPTY)
  // - occupied -> atlasSlot | (usedProxy ? PAGE_PROXY_BIT : 0) | (incomplete ? PAGE_PARTIAL_BIT : 0) (SAMPLABLE / PROXY_ONLY)
  if flat == 0u {
    let occupiedEntry =
      atlasSlot |
      select(0u, ${GI_WORLD_SDF_PAGE_PROXY_BIT}u, usedProxy) |
      select(0u, ${GI_WORLD_SDF_PAGE_PARTIAL_BIT}u, incomplete);
    let emptyEntry = select(${GI_WORLD_SDF_PAGE_EMPTY}u, ${GI_WORLD_SDF_PAGE_UNKNOWN}u, incomplete);
    let entry = select(
      select(occupiedEntry, emptyEntry, tileEmpty),
      ${GI_WORLD_SDF_PAGE_UNKNOWN}u,
      overflow != 0u
    );
    let occupiedStatus = select(${GI_WORLD_SDF_PAGE_STATUS_SAMPLABLE}u, ${GI_WORLD_SDF_PAGE_STATUS_PROXY_ONLY}u, usedProxy);
    let statusCode = select(
      select(occupiedStatus, select(${GI_WORLD_SDF_PAGE_STATUS_PROVEN_EMPTY}u, ${GI_WORLD_SDF_PAGE_STATUS_UNRESOLVED}u, incomplete), tileEmpty),
      ${GI_WORLD_SDF_PAGE_STATUS_UNRESOLVED}u,
      overflow != 0u
    );
    let reasonBits =
      select(0u, ${GI_WORLD_SDF_PAGE_REASON_OVERFLOW}u, overflow != 0u) |
      select(0u, ${GI_WORLD_SDF_PAGE_REASON_INCOMPLETE}u, incomplete) |
      select(0u, ${GI_WORLD_SDF_PAGE_REASON_MISSING_REP}u, hadMissingRep) |
      select(0u, ${GI_WORLD_SDF_PAGE_REASON_MIP2_PROXY}u, usedProxy);
    let statusWord = statusCode | reasonBits | (min(gi_world_sdf_total_cands, 65535u) << 16u);
    if fine {
      gi_world_sdf_fine_table[request.slot] = entry;
      if arrayLength(&gi_world_sdf_fine_table) >= ${2 * GI_WORLD_SDF_TABLE_SLOTS}u {
        gi_world_sdf_fine_table[${GI_WORLD_SDF_TABLE_SLOTS}u + request.slot] = statusWord;
      }
    } else if far {
      let farIdx = ${GI_WORLD_SDF_TABLE_SLOTS}u + request.slot;
      if farIdx < arrayLength(&gi_world_sdf_coarse_table) {
        gi_world_sdf_coarse_table[farIdx] = entry;
      }
      if arrayLength(&gi_world_sdf_coarse_table) >= ${2 * GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS}u {
        gi_world_sdf_coarse_table[${GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS}u + farIdx] = statusWord;
      }
    } else {
      gi_world_sdf_coarse_table[request.slot] = entry;
      if arrayLength(&gi_world_sdf_coarse_table) >= ${2 * GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS}u {
        gi_world_sdf_coarse_table[${GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS}u + request.slot] = statusWord;
      } else if arrayLength(&gi_world_sdf_coarse_table) >= ${2 * GI_WORLD_SDF_TABLE_SLOTS}u &&
        arrayLength(&gi_world_sdf_coarse_table) < ${2 * GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS}u {
        gi_world_sdf_coarse_table[${GI_WORLD_SDF_TABLE_SLOTS}u + request.slot] = statusWord;
      }
    }
  }
  if overflow == 0u && !tileEmpty {
    let d0 = f32(q0) * (1.0 / 255.0);
    let d1 = f32(q1) * (1.0 / 255.0);
    let t0 = tileOrigin + local;
    let t1 = tileOrigin + vec3u(local.x, local.y, local.z + ${GI_WORLD_SDF_WORKGROUP_Z}u);
    if fine {
      textureStore(gi_world_sdf_fine_atlas, t0, vec4f(d0, 0.0, 0.0, 1.0));
      textureStore(gi_world_sdf_fine_atlas, t1, vec4f(d1, 0.0, 0.0, 1.0));
    } else {
      textureStore(gi_world_sdf_coarse_atlas, t0, vec4f(d0, 0.0, 0.0, 1.0));
      textureStore(gi_world_sdf_coarse_atlas, t1, vec4f(d1, 0.0, 0.0, 1.0));
    }
  }
}
`;
}

/** Tiny prologue kernel that resets scrolled-in or invalidated toroidal page-table slots to UNKNOWN
 * on GPU without CPU overwriting GPU-written EMPTY sentinels on untouched slots. */
export function giWorldSdfTablePatchWgsl(): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read> gi_world_sdf_patch_slots: array<u32>;
@group(0) @binding(1) var<uniform> gi_world_sdf_patch_count: vec4u;
@group(0) @binding(2) var<storage, read_write> gi_world_sdf_fine_table: array<u32>;
@group(0) @binding(3) var<storage, read_write> gi_world_sdf_coarse_table: array<u32>;

@compute @workgroup_size(64)
fn gi_world_sdf_table_patch(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= gi_world_sdf_patch_count.x {
    return;
  }
  let packed = gi_world_sdf_patch_slots[id.x];
  let level = (packed >> 30u) & 3u;
  let slot = packed & 0x3fffffffu;
  if level == 0u {
    gi_world_sdf_fine_table[slot] = ${GI_WORLD_SDF_PAGE_UNKNOWN}u;
    if arrayLength(&gi_world_sdf_fine_table) >= ${2 * GI_WORLD_SDF_TABLE_SLOTS}u {
      gi_world_sdf_fine_table[${GI_WORLD_SDF_TABLE_SLOTS}u + slot] = ${GI_WORLD_SDF_PAGE_STATUS_UNRESOLVED}u;
    }
  } else if level == 2u {
    let farIdx = ${GI_WORLD_SDF_TABLE_SLOTS}u + slot;
    if farIdx < arrayLength(&gi_world_sdf_coarse_table) {
      gi_world_sdf_coarse_table[farIdx] = ${GI_WORLD_SDF_PAGE_UNKNOWN}u;
    }
    if arrayLength(&gi_world_sdf_coarse_table) >= ${2 * GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS}u {
      gi_world_sdf_coarse_table[${GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS}u + farIdx] = ${GI_WORLD_SDF_PAGE_STATUS_UNRESOLVED}u;
    }
  } else {
    gi_world_sdf_coarse_table[slot] = ${GI_WORLD_SDF_PAGE_UNKNOWN}u;
    if arrayLength(&gi_world_sdf_coarse_table) >= ${2 * GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS}u {
      gi_world_sdf_coarse_table[${GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS}u + slot] = ${GI_WORLD_SDF_PAGE_STATUS_UNRESOLVED}u;
    }
  }
}
`;
}

/**
 * Card F5 GPU builder for Plane 2 of `fineTable`: collects all active dynamic rigid instances
 * (0-frame exact current transform) and near-field `< 10 cm` thin static instances with their
 * `mip0` Mesh SDF directory offsets so `gi_world_trace` intersects them directly in object space.
 */
export function giWorldSdfLocalInstancesWgsl(): string {
  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
${GI_WORLD_SDF_ASSET_DIRECTORY_WGSL}

struct GiWorldLocalBuildParams {
  cameraPosRadius: vec4f, // xyz = referenceCamera, w = maxThinRadiusM
  counts: vec4u,          // x = instanceCount, y = maxLocalInstances, z = thinSoftCap, w = flags
}

@group(0) @binding(0) var<uniform> gi_local_params: GiWorldLocalBuildParams;
@group(0) @binding(2) var<storage, read> gi_local_instances: array<EEngineInstanceRecord>;
@group(0) @binding(3) var<storage, read> gi_local_transforms: array<GeometryQueryInstance>;
@group(0) @binding(4) var<storage, read> gi_local_dynamic_mask: array<u32>;
@group(0) @binding(5) var<storage, read_write> gi_local_fine_table: array<atomic<u32>>;

fn gi_local_float_to_ordered_u32(v: f32) -> u32 {
  let b = bitcast<u32>(v);
  let mask = select(0x80000000u, 0xffffffffu, (b & 0x80000000u) != 0u);
  return b ^ mask;
}

@compute @workgroup_size(1)
fn gi_world_sdf_clear_local_instances() {
  if arrayLength(&gi_local_fine_table) < ${GI_WORLD_LOCAL_INST_DATA_BASE}u {
    return;
  }
  atomicStore(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE}u], 0u);
  atomicStore(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 1}u], 0u);
  atomicStore(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 2}u], 0u);
  atomicStore(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 3}u], 0u);
  // Global union AABB initialized to [+inf, -inf] in order-preserving u32 space for 0-loop ray early-out.
  atomicStore(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 4}u], 0xffffffffu);
  atomicStore(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 5}u], 0xffffffffu);
  atomicStore(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 6}u], 0xffffffffu);
  atomicStore(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 7}u], 0u);
  atomicStore(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 8}u], 0u);
  atomicStore(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 9}u], 0u);
  atomicStore(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 10}u], 0u);
  atomicStore(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 11}u], 0u);
}

@compute @workgroup_size(64)
fn gi_world_sdf_build_local_instances(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  let instCount = min(
    gi_local_params.counts.x,
    min(arrayLength(&gi_local_instances), arrayLength(&gi_local_transforms))
  );
  if slot >= instCount || arrayLength(&gi_local_fine_table) < ${GI_WORLD_FINE_TABLE_TOTAL_WORDS}u {
    return;
  }
  let inst = gi_local_instances[slot];
  if (inst.flags & ${GPU_INSTANCE_FLAGS.Active}u) == 0u ||
     (inst.flags & ${GPU_INSTANCE_FLAGS.Transparent | GPU_INSTANCE_FLAGS.GeometryPending}u) != 0u {
    return;
  }
  let transform = gi_local_transforms[slot];
  if (transform.shardGenerationMaskFlags[3] & 0x80000000u) != 0u || transform.shardGenerationMaskFlags[2] == 0u {
    return;
  }
  let lMin = inst.bounds_min.xyz;
  let lMax = inst.bounds_max.xyz;
  if any(lMax < lMin) || any(abs(lMin) >= vec3f(1e12)) || any(abs(lMax) >= vec3f(1e12)) {
    return;
  }

  let c0 = vec3f(transform.objectToWorld[0], transform.objectToWorld[1], transform.objectToWorld[2]);
  let c1 = vec3f(transform.objectToWorld[4], transform.objectToWorld[5], transform.objectToWorld[6]);
  let c2 = vec3f(transform.objectToWorld[8], transform.objectToWorld[9], transform.objectToWorld[10]);
  let l0 = length(c0);
  let l1 = length(c1);
  let l2 = length(c2);
  let minScale = min(l0, min(l1, l2));
  if !(minScale > 1e-6) {
    return;
  }

  let lExt = max(lMax - lMin, vec3f(0.0));
  let wExtX = l0 * lExt.x;
  let wExtY = l1 * lExt.y;
  let wExtZ = l2 * lExt.z;
  let minAxis = min(wExtX, min(wExtY, wExtZ));
  let maxAxis = max(wExtX, max(wExtY, wExtZ));

  let lCenter = (lMin + lMax) * 0.5;
  let lHalf = lExt * 0.5;
  let o2w = transform.objectToWorld;
  let wCenter = c0 * lCenter.x + c1 * lCenter.y + c2 * lCenter.z + vec3f(o2w[3], o2w[7], o2w[11]);
  let wHalf = abs(c0) * lHalf.x + abs(c1) * lHalf.y + abs(c2) * lHalf.z + vec3f(0.005);
  let wMin = wCenter - wHalf;
  let wMax = wCenter + wHalf;

  let dynWord = slot >> 5u;
  let isDynamic =
    inst.dynamic_revision != 0u ||
    (dynWord < arrayLength(&gi_local_dynamic_mask) &&
      (gi_local_dynamic_mask[dynWord] & (1u << (slot & 31u))) != 0u);

  let cam = gi_local_params.cameraPosRadius.xyz;
  let maxThinDist = gi_local_params.cameraPosRadius.w;
  let closestToCam = clamp(cam, wMin, wMax);
  let camDelta = closestToCam - cam;
  let isNearThin =
    !isDynamic &&
    minAxis < ${GI_WORLD_LOCAL_THIN_AXIS_MAX_M} &&
    maxAxis >= 0.15 &&
    dot(camDelta, camDelta) <= maxThinDist * maxThinDist;

  if !isDynamic && !isNearThin {
    return;
  }

  let generation = eengine_instance_geometry_generation(inst);
  let row = gi_world_sdf_asset(vec3u(inst.product_table_slot, generation, inst.geometry_record_index));
  let hasMip0 = row.mip0.x != 0xffffffffu && row.mip0.y != 0xffffffffu;

  let maxCap = min(gi_local_params.counts.y, ${GI_WORLD_LOCAL_INST_MAX}u);
  let thinCap = min(gi_local_params.counts.z, maxCap);
  if !isDynamic && atomicLoad(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE}u]) >= thinCap {
    return;
  }
  let outIdx = atomicAdd(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE}u], 1u);
  if outIdx >= maxCap {
    atomicMin(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE}u], maxCap);
    return;
  }
  if isDynamic {
    atomicAdd(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 1}u], 1u);
  } else {
    atomicAdd(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 2}u], 1u);
  }
  atomicMin(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 4}u], gi_local_float_to_ordered_u32(wMin.x));
  atomicMin(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 5}u], gi_local_float_to_ordered_u32(wMin.y));
  atomicMin(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 6}u], gi_local_float_to_ordered_u32(wMin.z));
  atomicMax(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 7}u], gi_local_float_to_ordered_u32(wMax.x));
  atomicMax(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 8}u], gi_local_float_to_ordered_u32(wMax.y));
  atomicMax(&gi_local_fine_table[${GI_WORLD_LOCAL_INST_HEADER_BASE + 9}u], gi_local_float_to_ordered_u32(wMax.z));

  // For < 6 cm ultra-thin static sheets/walls/rods, exact OBB intersection is already sub-voxel accurate
  // and avoids 16-step mip0 warp stalls on flat floor mats / table legs; reserve mip0 refinement for
  // dynamic occluders and 6-8 cm potentially hollow static frames.
  let useMip0 = hasMip0 && (isDynamic || minAxis >= 0.06);
  let recFlags =
    select(0u, ${GI_WORLD_LOCAL_FLAG_DYNAMIC}u, isDynamic) |
    select(0u, ${GI_WORLD_LOCAL_FLAG_THIN}u, isNearThin) |
    select(0u, ${GI_WORLD_LOCAL_FLAG_HAS_MIP0}u, useMip0);

  let aabbBase = ${GI_WORLD_LOCAL_INST_DATA_BASE}u + outIdx * ${GI_WORLD_LOCAL_INST_AABB_WORDS}u;
  atomicStore(&gi_local_fine_table[aabbBase + 0u], bitcast<u32>(wMin.x));
  atomicStore(&gi_local_fine_table[aabbBase + 1u], bitcast<u32>(wMin.y));
  atomicStore(&gi_local_fine_table[aabbBase + 2u], bitcast<u32>(wMin.z));
  atomicStore(&gi_local_fine_table[aabbBase + 3u], recFlags);
  atomicStore(&gi_local_fine_table[aabbBase + 4u], bitcast<u32>(wMax.x));
  atomicStore(&gi_local_fine_table[aabbBase + 5u], bitcast<u32>(wMax.y));
  atomicStore(&gi_local_fine_table[aabbBase + 6u], bitcast<u32>(wMax.z));
  atomicStore(&gi_local_fine_table[aabbBase + 7u], bitcast<u32>(minScale));
  let payBase = ${GI_WORLD_LOCAL_INST_PAYLOAD_BASE}u + outIdx * ${GI_WORLD_LOCAL_INST_PAYLOAD_WORDS}u;
  for (var m = 0u; m < 12u; m++) {
    atomicStore(&gi_local_fine_table[payBase + m], bitcast<u32>(transform.worldToObject[m]));
  }
  atomicStore(&gi_local_fine_table[payBase + 12u], bitcast<u32>(lMin.x));
  atomicStore(&gi_local_fine_table[payBase + 13u], bitcast<u32>(lMin.y));
  atomicStore(&gi_local_fine_table[payBase + 14u], bitcast<u32>(lMin.z));
  atomicStore(&gi_local_fine_table[payBase + 15u], select(0xffffffffu, row.mip0.x, hasMip0));
  atomicStore(&gi_local_fine_table[payBase + 16u], bitcast<u32>(lMax.x));
  atomicStore(&gi_local_fine_table[payBase + 17u], bitcast<u32>(lMax.y));
  atomicStore(&gi_local_fine_table[payBase + 18u], bitcast<u32>(lMax.z));
  atomicStore(&gi_local_fine_table[payBase + 19u], select(0xffffffffu, row.mip0.y, hasMip0));
  atomicStore(&gi_local_fine_table[payBase + 20u], bitcast<u32>(wCenter.x));
  atomicStore(&gi_local_fine_table[payBase + 21u], bitcast<u32>(wCenter.y));
  atomicStore(&gi_local_fine_table[payBase + 22u], bitcast<u32>(wCenter.z));
  atomicStore(&gi_local_fine_table[payBase + 23u], slot);
}
`;
}

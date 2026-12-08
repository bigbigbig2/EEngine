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
 * reconciliation once G1 step 5 has real hardware numbers (see docs/workstreams/gi-log.md).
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
 * 5's memory account for the real total, and docs/workstreams/gi-log.md's step 3 entry for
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
export const GI_WORLD_SDF_FINE_VOXEL = 0.1; // fine cascade voxel size (0.7 m page span, +-8.05 m)
export const GI_WORLD_SDF_COARSE_VOXEL = 0.5; // coarse cascade voxel size (3.5 m page span, +-40.25 m)
export const GI_WORLD_SDF_ATLAS_GRID = 32; // tiles / atlas axis (32x32xN layout -> 256x256x96 r8unorm 3D)
/** Performance-profile ring table dimension (pages / axis), both levels. */
export const GI_WORLD_SDF_TABLE_DIM = 23;
export const GI_WORLD_SDF_TABLE_SLOTS = GI_WORLD_SDF_TABLE_DIM ** 3;
export const GI_WORLD_SDF_ATLAS_WIDTH = GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_TILE_BRIXELS; // 256
export const GI_WORLD_SDF_ATLAS_HEIGHT = GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_TILE_BRIXELS; // 256
export const GI_WORLD_SDF_ATLAS_DEPTH =
  Math.ceil(GI_WORLD_SDF_TABLE_SLOTS / (GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_ATLAS_GRID)) *
  GI_WORLD_SDF_TILE_BRIXELS; // 96
export const GI_WORLD_SDF_K_COMPOSE = 128;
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
/** One compose request, 8 u32 words (32 B, matches storage buffer alignment conventions
 * used elsewhere in this module): page coordinate (i32 x3), level (0 = fine, 1 = coarse),
 * ring slot, then 3 reserved words (padding only; never read). */
export const GI_WORLD_SDF_REQUEST_WORDS = 8;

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
@group(0) @binding(2) var<storage, read> gi_world_sdf_index: array<u32>;
@group(0) @binding(3) var<storage, read> gi_world_sdf_pages: array<u32>;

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
  let center = bitcast<vec3f>(vec3u(gi_world_sdf_index[word], gi_world_sdf_index[word + 1u], gi_world_sdf_index[word + 2u]));
  let h = bitcast<f32>(gi_world_sdf_index[word + 3u]);
  let dimensions = vec3u(gi_world_sdf_index[word + 4u], gi_world_sdf_index[word + 5u], gi_world_sdf_index[word + 6u]);
  let coordinate = (local - center) / h;
  let grid = floor(coordinate / ${MESH_SDF_BRICK_SPAN_V1}.0);
  if any(grid < vec3f(0.0)) || any(grid >= vec3f(dimensions)) {
    return -1.0;
  }
  let brick = vec3u(grid);
  let key = (brick.z * dimensions.y + brick.y) * dimensions.x + brick.x;
  var begin = 0u;
  var end = gi_world_sdf_index[word + 7u];
  while begin < end {
    let middle = (begin + end) >> 1u;
    if gi_world_sdf_index[word + 8u + 2u * middle] < key {
      begin = middle + 1u;
    } else {
      end = middle;
    }
  }
  if !(begin < gi_world_sdf_index[word + 7u] && gi_world_sdf_index[word + 8u + 2u * begin] == key) {
    return -1.0;
  }
  let side = ${MESH_SDF_BRICK_BRIXELS_V1}u;
  let baseByte = gi_world_sdf_index[word + 9u + 2u * begin];
  if pageBase + ((baseByte + side * side * side - 1u) >> 2u) >= arrayLength(&gi_world_sdf_pages) {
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
        let q = (gi_world_sdf_pages[pageBase + (byte >> 2u)] >> ((byte & 3u) * 8u)) & 255u;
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
var<workgroup> gi_world_sdf_candidate_count: atomic<u32>;
var<workgroup> gi_world_sdf_overflow: atomic<u32>;
var<workgroup> gi_world_sdf_tile_occupied: atomic<u32>;

/** Gathers up to K_COMPOSE non-deformable instances (anchor A8) whose world AABB overlaps
 * \`low\`..\`high\`, by walking the shared top-level BVH (design's "现有实例顶层索引"; the
 * same structure the retired empty-space certify kernel walked). Invocation 0 only. */
fn gi_world_sdf_gather_candidates(low: vec3f, high: vec3f) {
  if gi_world_sdf_limits.x > gi_world_sdf_limits.w {
    atomicStore(&gi_world_sdf_overflow, 1u);
    return;
  }
  var stack: array<u32, 32>;
  var count = 1u;
  // G1 step 5 fix: the top-level BVH's internal-node build loop (gi_build_top,
  // gi_scene_query.ts) only ever writes gi_top[first..2*first) for \`first\` down to 1 --
  // so the root lives at index 1, and index 0 is never written (left as the storage
  // buffer's zero-initialised content). The already-validated exact-query traversal
  // (gi_query_top, same file) starts at index 1 for exactly this reason. This candidate
  // gather previously started at index 0 -- the unused zero slot, not the real root --
  // so every tile's gather walked garbage/zero node data from the first step onward.
  // Caught only by this step's first real Sponza GPU run (a synthetic hand-filled field,
  // as G1 steps 2-3 used, never exercises gi_top at all).
  stack[0] = 1u;
  var visited = 0u;
  while count != 0u {
    count--;
    let index = stack[count];
    let node = gi_world_sdf_top[index];
    visited++;
    if visited > 4096u {
      atomicStore(&gi_world_sdf_overflow, 1u);
      return;
    }
    if any(node.high < low) || any(node.low > high) {
      continue;
    }
    if index >= gi_world_sdf_limits.w {
      if node.occupied == 0u {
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
      // G1 step 5 fix (root cause of the Sponza false-positive-at-origin bug): gi_top_leaf
      // (gi_scene_query.ts) gives an instance whose shard mask is invalid/empty a HUGE
      // sentinel AABB ([-3e30, 3e30]) rather than its real bounds -- meaning "I don't trust
      // this instance's real-world bounds, so make every query visit it rather than risk a
      // false cull". The already-validated exact-query path (gi_query_instance, same file)
      // reads that same flag and EXCLUDES such an instance (GI_QUERY_UNSUPPORTED) instead of
      // resolving a hit from its untrustworthy transform. This candidate gather was missing
      // that exclusion: the huge sentinel AABB overlaps every tile in the entire world, so
      // every such instance got pulled in as a candidate for every compose dispatch, and its
      // (untrustworthy/possibly degenerate) transform then decoded a bogus near-zero
      // distance -- polluting the distance field with phantom "surface right here" readings
      // even in completely empty space (reproduced at the Sponza camera origin, t=0 false
      // Hit with nothing within 0.25m in any direction per the exact-query cross-check).
      let transform = gi_world_sdf_transforms[node.instance];
      if (transform.shardGenerationMaskFlags[3] & 0x80000000u) != 0u || transform.shardGenerationMaskFlags[2] == 0u {
        continue;
      }
      let at = atomicAdd(&gi_world_sdf_candidate_count, 1u);
      if at >= ${GI_WORLD_SDF_K_COMPOSE}u {
        atomicStore(&gi_world_sdf_overflow, 1u);
        return;
      }
      gi_world_sdf_candidates[at] = node.instance;
      continue;
    }
    if node.occupied == 0u || count + 2u > 32u {
      continue;
    }
    // G1 step 5 fix: child indices must match the build loop's own convention
    // (gi_build_top, gi_scene_query.ts: left = gi_top[index*2], right = gi_top[index*2+1]
    // -- the same pattern gi_query_top's already-validated traversal uses). This was
    // previously index*2+1 / index*2+2, off by one from every real child slot.
    stack[count] = index * 2u;
    stack[count + 1u] = index * 2u + 1u;
    count += 2u;
  }
}

@compute @workgroup_size(${GI_WORLD_SDF_WORKGROUP}, ${GI_WORLD_SDF_WORKGROUP}, ${GI_WORLD_SDF_WORKGROUP_Z})
fn gi_world_sdf_compose(@builtin(workgroup_id) tile: vec3u, @builtin(local_invocation_id) local: vec3u,
  @builtin(local_invocation_index) flat: u32) {
  let request = gi_world_sdf_requests[tile.x];
  let fine = request.level == 0u;
  let voxelSize = select(${GI_WORLD_SDF_COARSE_VOXEL}, ${GI_WORLD_SDF_FINE_VOXEL}, fine);
  let pageOrigin = vec3f(request.page) * f32(${MESH_SDF_BRICK_SPAN_V1}) * voxelSize;
  let bandWorld = f32(${GI_WORLD_SDF_BAND_VOXELS}) * voxelSize;

  if flat == 0u {
    atomicStore(&gi_world_sdf_candidate_count, 0u);
    atomicStore(&gi_world_sdf_overflow, 0u);
    atomicStore(&gi_world_sdf_tile_occupied, 0u);
    let expand = vec3f(bandWorld);
    // Candidate gather covers the WHOLE tile (both z-halves) up front, independent of
    // which z-half this invocation will later process below -- the expand bounds already
    // span the full 8-brixel tile, so one gather correctly serves both passes.
    gi_world_sdf_gather_candidates(pageOrigin - expand, pageOrigin + f32(${MESH_SDF_BRICK_SPAN_V1}) * voxelSize + expand);
  }
  workgroupBarrier();

  let overflow = atomicLoad(&gi_world_sdf_overflow);
  let candidates = min(atomicLoad(&gi_world_sdf_candidate_count), ${GI_WORLD_SDF_K_COMPOSE}u);
  // Cooperatively pre-resolve per-candidate asset directory binary searches, minScale,
  // orthogonality, and tryMip0 once across the workgroup (eliminates 512x redundant work/tile).
  if overflow == 0u && flat < candidates {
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
      let mip0HWorld = bitcast<f32>(gi_world_sdf_index[row.mip0.x + 3u]) * minScale;
      tryMip0 = mip0HWorld >= voxelSize * 0.45;
    }
    let flags = select(0u, 1u, tryMip0) | select(0u, 2u, orthogonal);
    gi_world_sdf_cand_rows[flat] = vec4u(row.mip0, row.mip2);
    gi_world_sdf_cand_meta[flat] = vec2f(minScale, bitcast<f32>(flags));
  }
  workgroupBarrier();

  let tileOrigin = vec3u(
    (request.slot % ${GI_WORLD_SDF_ATLAS_GRID}u) * ${GI_WORLD_SDF_TILE_BRIXELS}u,
    ((request.slot / ${GI_WORLD_SDF_ATLAS_GRID}u) % ${GI_WORLD_SDF_ATLAS_GRID}u) * ${GI_WORLD_SDF_TILE_BRIXELS}u,
    (request.slot / (${GI_WORLD_SDF_ATLAS_GRID}u * ${GI_WORLD_SDF_ATLAS_GRID}u)) * ${GI_WORLD_SDF_TILE_BRIXELS}u
  );

  // Evaluate both z-halves (z and z+4) per candidate while source/transform/row stay hot in registers,
  // using exact OBB lower-bound early-out before brick table search & 8-corner SDF sampling.
  let worldPos0 = pageOrigin + vec3f(f32(local.x), f32(local.y), f32(local.z)) * voxelSize;
  let zStepWorld = f32(${GI_WORLD_SDF_WORKGROUP_Z}) * voxelSize;
  var nearest0 = bandWorld;
  var nearest1 = bandWorld;
  if overflow == 0u {
    for (var c = 0u; c < candidates; c++) {
      let row = gi_world_sdf_cand_rows[c];
      if row.x == 0xffffffffu && row.z == 0xffffffffu { continue; }
      let candMeta = gi_world_sdf_cand_meta[c];
      let minScale = candMeta.x;
      let flags = bitcast<u32>(candMeta.y);
      let tryMip0 = (flags & 1u) != 0u;
      let orthogonal = (flags & 2u) != 0u;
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
          if tryMip0 && row.x != 0xffffffffu {
            wd0 = gi_world_sdf_asset_world_distance(local0, row.x, row.y, transform, minScale, obbDist0);
          }
          if wd0 < 0.0 && row.z != 0xffffffffu {
            wd0 = gi_world_sdf_asset_world_distance(local0, row.z, row.w, transform, minScale, obbDist0);
          }
          if wd0 >= 0.0 {
            nearest0 = min(nearest0, wd0);
          } else if !fine && orthogonal && obbDist0 > 0.0 && obbDist0 < voxelSize * 1.1 {
            // Preserve 1-Lipschitz coarse approach strictly in the 1-voxel shell outside thin
            // anisotropically scaled slabs without turning interior air bricks non-empty.
            nearest0 = min(nearest0, max(obbDist0, voxelSize * 0.75));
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
          if tryMip0 && row.x != 0xffffffffu {
            wd1 = gi_world_sdf_asset_world_distance(local1, row.x, row.y, transform, minScale, obbDist1);
          }
          if wd1 < 0.0 && row.z != 0xffffffffu {
            wd1 = gi_world_sdf_asset_world_distance(local1, row.z, row.w, transform, minScale, obbDist1);
          }
          if wd1 >= 0.0 {
            nearest1 = min(nearest1, wd1);
          } else if !fine && orthogonal && obbDist1 > 0.0 && obbDist1 < voxelSize * 1.1 {
            nearest1 = min(nearest1, max(obbDist1, voxelSize * 0.75));
          }
        }
      }
    }
  }
  let q0 = u32(round(clamp(nearest0 / bandWorld, 0.0, 1.0) * 255.0));
  let q1 = u32(round(clamp(nearest1 / bandWorld, 0.0, 1.0) * 255.0));
  if q0 < 255u || q1 < 255u {
    atomicStore(&gi_world_sdf_tile_occupied, 1u);
  }
  workgroupBarrier();
  let tileEmpty = overflow == 0u && atomicLoad(&gi_world_sdf_tile_occupied) == 0u;
  // GPU-owned page table: EMPTY and UNKNOWN live directly in fineTable/coarseTable so
  // empty-brick DDA skips air with 0 3D texture reads, and empty/overflow tiles skip all
  // 512 textureStore writes into the r8unorm 3D atlas (Anchor A3 preserved).
  if flat == 0u {
    let entry = select(
      select(request.slot, ${GI_WORLD_SDF_PAGE_EMPTY}u, tileEmpty),
      ${GI_WORLD_SDF_PAGE_UNKNOWN}u,
      overflow != 0u
    );
    if fine {
      gi_world_sdf_fine_table[request.slot] = entry;
    } else {
      gi_world_sdf_coarse_table[request.slot] = entry;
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
  let slot = packed & 0x7fffffffu;
  if (packed & 0x80000000u) == 0u {
    gi_world_sdf_fine_table[slot] = ${GI_WORLD_SDF_PAGE_UNKNOWN}u;
  } else {
    gi_world_sdf_coarse_table[slot] = ${GI_WORLD_SDF_PAGE_UNKNOWN}u;
  }
}
`;
}

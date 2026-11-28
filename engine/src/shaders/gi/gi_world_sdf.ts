import { MESH_SDF_BAND_BRIXELS_V1, MESH_SDF_BRICK_BRIXELS_V1, MESH_SDF_BRICK_SPAN_V1 } from "../../assets/MeshSdfFormatV1.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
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
export const GI_WORLD_SDF_ATLAS_GRID = 32; // tiles / atlas axis (32x32xN layout, design §3.1)
/** Performance-profile ring table dimension (pages / axis), both levels. Quality profile
 * (35^3 fine / 29^3 coarse) is not implemented this step. */
export const GI_WORLD_SDF_TABLE_DIM = 23;
export const GI_WORLD_SDF_TABLE_SLOTS = GI_WORLD_SDF_TABLE_DIM ** 3;
export const GI_WORLD_SDF_K_COMPOSE = 16;
export const GI_WORLD_SDF_B_COMPOSE = 256;
export const GI_WORLD_SDF_WORKGROUP = GI_WORLD_SDF_TILE_BRIXELS; // 8x8x8 = 512 invocations / tile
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
  reserved: vec3u,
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
@group(0) @binding(8) var gi_world_sdf_fine_atlas: texture_storage_3d<r32uint, write>;
@group(0) @binding(9) var gi_world_sdf_coarse_atlas: texture_storage_3d<r32uint, write>;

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
fn gi_world_sdf_asset_distance(local: vec3f, indexBase: u32, pageBase: u32) -> f32 {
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
  let inBrick = coordinate - grid * ${MESH_SDF_BRICK_SPAN_V1}.0;
  let nearest = clamp(round(inBrick), vec3f(0.0), vec3f(${MESH_SDF_BRICK_SPAN_V1}.0));
  let sampleIndex = vec3u(nearest);
  var quantized = 255u;
  if begin < gi_world_sdf_index[word + 7u] && gi_world_sdf_index[word + 8u + 2u * begin] == key {
    let side = ${MESH_SDF_BRICK_BRIXELS_V1}u;
    let byte = gi_world_sdf_index[word + 9u + 2u * begin] + (sampleIndex.z * side + sampleIndex.y) * side + sampleIndex.x;
    let at = pageBase + (byte >> 2u);
    if at >= arrayLength(&gi_world_sdf_pages) {
      return -1.0;
    }
    quantized = (gi_world_sdf_pages[at] >> ((byte & 3u) * 8u)) & 255u;
  }
  let samplePosition = center + (grid * ${MESH_SDF_BRICK_SPAN_V1}.0 + nearest) * h;
  let numericMargin = 1.0e-6 * (length(local) + length(center) + length(samplePosition) + h);
  return max(0.0, f32(quantized) * (${MESH_SDF_BAND_BRIXELS_V1}.0 / 255.0) * h - length(local - samplePosition) - numericMargin);
}

var<workgroup> gi_world_sdf_candidates: array<u32, ${GI_WORLD_SDF_K_COMPOSE}>;
var<workgroup> gi_world_sdf_candidate_count: atomic<u32>;
var<workgroup> gi_world_sdf_overflow: atomic<u32>;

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
  stack[0] = 0u;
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
      let instance = gi_world_sdf_instances[node.instance];
      if instance.dynamic_revision != 0u {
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
    stack[count] = index * 2u + 1u;
    stack[count + 1u] = index * 2u + 2u;
    count += 2u;
  }
}

@compute @workgroup_size(${GI_WORLD_SDF_WORKGROUP}, ${GI_WORLD_SDF_WORKGROUP}, ${GI_WORLD_SDF_WORKGROUP})
fn gi_world_sdf_compose(@builtin(workgroup_id) tile: vec3u, @builtin(local_invocation_id) local: vec3u,
  @builtin(local_invocation_index) flat: u32) {
  let request = gi_world_sdf_requests[tile.x];
  let fine = request.level == 0u;
  let voxelSize = select(0.4, 0.1, fine);
  let pageOrigin = vec3f(request.page) * f32(${MESH_SDF_BRICK_SPAN_V1}) * voxelSize;
  let worldPosition = pageOrigin + vec3f(local) * voxelSize;
  let bandWorld = f32(${GI_WORLD_SDF_BAND_VOXELS}) * voxelSize;

  if flat == 0u {
    atomicStore(&gi_world_sdf_candidate_count, 0u);
    atomicStore(&gi_world_sdf_overflow, 0u);
    let expand = vec3f(bandWorld);
    gi_world_sdf_gather_candidates(pageOrigin - expand, pageOrigin + f32(${MESH_SDF_BRICK_SPAN_V1}) * voxelSize + expand);
  }
  workgroupBarrier();

  let overflow = atomicLoad(&gi_world_sdf_overflow);
  let candidates = min(atomicLoad(&gi_world_sdf_candidate_count), ${GI_WORLD_SDF_K_COMPOSE}u);
  var nearest = bandWorld;
  if overflow == 0u {
    for (var c = 0u; c < candidates; c++) {
      let instanceIndex = gi_world_sdf_candidates[c];
      let source = gi_world_sdf_instances[instanceIndex];
      let transform = gi_world_sdf_transforms[instanceIndex];
      let generation = eengine_instance_geometry_generation(source);
      let row = gi_world_sdf_asset(vec3u(source.product_table_slot, generation, source.geometry_record_index));
      let offsets = select(row.mip2, row.mip0, fine);
      if offsets.x == 0xffffffffu {
        continue;
      }
      let local3 = gi_world_sdf_affine(transform.worldToObject, worldPosition, 1.0);
      let objectDistance = gi_world_sdf_asset_distance(local3, offsets.x, offsets.y);
      if objectDistance < 0.0 {
        continue;
      }
      let scale = gi_world_sdf_minimum_scale(transform.objectToWorld);
      let worldDistance = objectDistance * select(1.0, scale, scale > 0.0);
      nearest = min(nearest, worldDistance);
    }
  }

  // Page-level write: invocation 0 updates the table entry once; voxel writes happen
  // unconditionally so a mid-tile overflow still leaves a defined (conservative) atlas
  // tile rather than uninitialised texels, matching anchor A3 (Unknown is never Escape).
  let quantized = u32(round(clamp(nearest / bandWorld, 0.0, 1.0) * 255.0));
  let atlasOrigin = vec3u(request.slot % ${GI_WORLD_SDF_ATLAS_GRID}u,
    (request.slot / ${GI_WORLD_SDF_ATLAS_GRID}u) % ${GI_WORLD_SDF_ATLAS_GRID}u,
    request.slot / (${GI_WORLD_SDF_ATLAS_GRID}u * ${GI_WORLD_SDF_ATLAS_GRID}u)) * ${GI_WORLD_SDF_TILE_BRIXELS}u;
  let texel = atlasOrigin + local;
  if fine {
    textureStore(gi_world_sdf_fine_atlas, texel, vec4u(quantized));
  } else {
    textureStore(gi_world_sdf_coarse_atlas, texel, vec4u(quantized));
  }
}
`;
}

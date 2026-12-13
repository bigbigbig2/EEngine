import { OEGPACK_V4_GROUP_HEADER_BYTES } from "../../assets/GeometryAbiV4.js";
import { GEOMETRY_LAYOUT_V5 } from "../../assets/GeometryLayoutV5.generated.js";
import { GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES, GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES } from "../../gpu/GeometryQueryDirectory.js";
import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../../gpu/GeometryQueryInstanceAbi.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { giAssetDistanceWgsl } from "./gi_asset_distance.js";
import { giExactLeafWgsl } from "./gi_exact_leaf.js";
import { GI_HIT_FOOTPRINT_WGSL } from "./gi_hit_material.js";

/** 1 ray/workgroup for both cached & uncached birth queries: eliminates 15/16 SM starvation on
 * small static batches (8-16 rays) and 32-way SIMT BVH divergence across heterogeneous meshlets
 * while cutting LDS from 12 KiB -> 384 B and holding <= 66 VGPR / 0 B scratch. */
export const GI_SCENE_QUERY_WORKGROUP = 1;
export const GI_SCENE_QUERY_UNCACHED_WORKGROUP = 1;
export const GI_SCENE_RAY_BYTES = 48;
export const GI_SCENE_HIT_BYTES = 192;
/** Fast single-workgroup bitonic top-level threshold; > 512 dispatches multi-pass LBVH (G3c). */
export const GI_SCENE_FAST_TOP_LIMIT = 512;
/** G3c top-level instance limit (2^16 = 65,536 instances). */
export const GI_SCENE_INSTANCE_LIMIT = 65536;

/** Pure CPU 30-bit Morton code matching `gi_spread` in WGSL (exported for unit tests). */
export function giMortonCode30(x: number, y: number, z: number): number {
  const spread = (v: number): number => {
    let bits = (v >>> 0) & 1023;
    bits = (bits | (bits << 16)) & 0x030000ff;
    bits = (bits | (bits << 8)) & 0x0300f00f;
    bits = (bits | (bits << 4)) & 0x030c30c3;
    return ((bits | (bits << 2)) & 0x09249249) >>> 0;
  };
  return (spread(x) | (spread(y) << 1) | (spread(z) << 2)) >>> 0;
}
export const GI_CACHED_TRIANGLE_BYTES = 48;

export function giBuildTrianglesWgsl(bankCount = 4): string {
  return /* wgsl */ `
${giExactLeafWgsl(0, 0, false, bankCount)}
@group(0) @binding(5) var<storage, read_write> cachedTriangles: array<vec4f>;
@group(0) @binding(6) var<uniform> buildRange: vec4u;
@compute @workgroup_size(128)
fn gi_build_triangles(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  gi_leaf_directory_base = buildRange.x;
  let row = group.x;
  let at = ${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES / 4}u + row * ${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES / 4}u;
  if row >= gi_leaf_word(2u) || lane >= gi_leaf_word(at + 3u) { return; }
  gi_leaf_bank = gi_leaf_word(at + 20u);
  gi_leaf_format_word = at + 24u;
  let base = gi_leaf_word(at + 21u);
  let meshlet = geometry_v5_meshlet_header(base + ${OEGPACK_V4_GROUP_HEADER_BYTES}u + gi_leaf_word(at + 2u) * ${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u);
  let format = geometry_v5_format(GI_LEAF_FORMAT_ADDRESS);
  let corners = gi_leaf_tri_indices(gi_leaf_bank, (base + meshlet.triangle_byte_offset) >> 2u, lane);
  let vertex = base + meshlet.vertex_byte_offset;
  let output = (gi_leaf_word(at + 19u) + lane) * 3u;
  cachedTriangles[output] = vec4f(frame_vertex_position_v5(vertex, meshlet, format, corners.x), 0.0);
  cachedTriangles[output + 1u] = vec4f(frame_vertex_position_v5(vertex, meshlet, format, corners.y), 0.0);
  cachedTriangles[output + 2u] = vec4f(frame_vertex_position_v5(vertex, meshlet, format, corners.z), 0.0);
}
`;
}
export const GI_BUILD_TRIANGLES_WGSL = giBuildTrianglesWgsl(4);

export const giSceneRefitWgsl = (wide = false) => /* wgsl */ `
const WIDE_REFIT: bool = ${wide};
struct GiRefitNode {
  low: vec3f,
  first: u32,
  high: vec3f,
  second: u32,
}
@group(0) @binding(0) var<storage, read_write> directory: array<u32>;
@group(0) @binding(1) var<storage, read_write> nodes: array<GiRefitNode>;
@group(0) @binding(2) var<storage, read> ordered: array<u32>;
@group(0) @binding(3) var<storage, read> segmentPrimitives: array<u32>;
fn gi_segment_primitive(directoryBase: u32) -> u32 {
  var start = 0u;
  var end = segmentPrimitives[0u];
  while start < end {
    let middle = (start + end) >> 1u;
    if segmentPrimitives[1u + middle * 3u] < directoryBase {
      start = middle + 1u;
    } else {
      end = middle;
    }
  }
  return start;
}
@compute @workgroup_size(128)
fn gi_refit_leaves(@builtin(local_invocation_id) id: vec3u) {
  for (var level = 0u; level < ordered[0]; level++) {
    let first = ordered[1u + level * 2u];
    let count = ordered[2u + level * 2u];
    for (var lane = id.x; lane < count; lane += 128u) {
      let index = ordered[first + lane];
      let node = nodes[index];
      if level == 0u {
        let base = (node.first & 0x7fffffffu) + ${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES / 4}u +
          node.second * ${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES / 4}u;
        nodes[index].low = bitcast<vec3f>(vec3u(directory[base + 8u], directory[base + 9u], directory[base + 10u]));
        nodes[index].high = bitcast<vec3f>(vec3u(directory[base + 11u], directory[base + 12u], directory[base + 13u]));
        let segment = gi_segment_primitive(node.first & 0x7fffffffu);
        directory[base + 19u] = segmentPrimitives[2u + segment * 3u] + directory[base + 16u] - segmentPrimitives[3u + segment * 3u];
      } else if WIDE_REFIT {
        var low = vec3f(3.0e38);
        var high = vec3f(-3.0e38);
        for (var slot = 0u; slot < 4u; slot++) {
          let child = nodes[node.first * 4u + slot];
          if child.first != 0xffffffffu {
            low = min(low, child.low);
            high = max(high, child.high);
          }
        }
        nodes[index].low = low;
        nodes[index].high = high;
      } else {
        nodes[index].low = min(nodes[node.first].low, nodes[node.second].low);
        nodes[index].high = max(nodes[node.first].high, nodes[node.second].high);
      }
    }
    storageBarrier();
  }
}
`;
export const GI_SCENE_REFIT_WGSL = giSceneRefitWgsl();

export const GI_SCENE_TOP_LEVEL_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
struct GiTopNode {
  low: vec3f,
  instance: u32,
  high: vec3f,
  occupied: u32,
}
@group(0) @binding(0) var<storage, read> gi_bounds: array<vec4f>;
@group(0) @binding(1) var<storage, read> gi_source: array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage, read> gi_transform: array<GeometryQueryInstance>;
@group(0) @binding(3) var<storage, read_write> gi_top: array<GiTopNode>;
@group(0) @binding(4) var<uniform> gi_limits: vec4u;
var<workgroup> gi_order: array<vec2u, ${GI_SCENE_FAST_TOP_LIMIT}>;

fn gi_spread(input: u32) -> u32 {
  var bits = input & 1023u;
  bits = (bits | (bits << 16u)) & 0x030000ffu;
  bits = (bits | (bits << 8u)) & 0x0300f00fu;
  bits = (bits | (bits << 4u)) & 0x030c30c3u;
  return (bits | (bits << 2u)) & 0x09249249u;
}

fn gi_top_leaf(index: u32) -> GiTopNode {
  var leaf = GiTopNode(vec3f(1.0e30), index, vec3f(-1.0e30), 0u);
  if index < gi_limits.x && (gi_source[index].flags & ${GPU_INSTANCE_FLAGS.Active}u) != 0u {
    leaf.occupied = 1u;
    if (gi_transform[index].shardGenerationMaskFlags[3] & 0x80000000u) != 0u ||
      gi_transform[index].shardGenerationMaskFlags[2] == 0u {
      leaf.low = vec3f(-3.0e30);
      leaf.high = vec3f(3.0e30);
    } else {
      leaf.low = gi_bounds[index * 2u].xyz;
      leaf.high = gi_bounds[index * 2u + 1u].xyz;
    }
  }
  return leaf;
}

@compute @workgroup_size(128)
fn gi_build_top(@builtin(local_invocation_id) id: vec3u) {
  let leafCount = gi_limits.w;
  if gi_limits.x > leafCount { return; }
  for (var index = id.x; index < leafCount; index += 128u) {
    let leaf = gi_top_leaf(index);
    let center = clamp((leaf.low * 0.5 + leaf.high * 0.5 + 64.0) * (1023.0 / 128.0), vec3f(0), vec3f(1023));
    let coord = vec3u(center);
    let key = gi_spread(coord.x) | (gi_spread(coord.y) << 1u) | (gi_spread(coord.z) << 2u);
    gi_order[index] = vec2u(select(0xffffffffu, key, leaf.occupied != 0u), index);
  }
  workgroupBarrier();
  for (var run = 2u; run <= leafCount; run *= 2u) {
    for (var stride = run / 2u; stride > 0u; stride /= 2u) {
      for (var index = id.x; index < leafCount; index += 128u) {
        let other = index ^ stride;
        if other > index {
          let left = gi_order[index];
          let right = gi_order[other];
          let greater = left.x > right.x || (left.x == right.x && left.y > right.y);
          if greater == ((index & run) == 0u) {
            gi_order[index] = right;
            gi_order[other] = left;
          }
        }
      }
      workgroupBarrier();
    }
  }
  for (var index = id.x; index < leafCount; index += 128u) {
    gi_top[leafCount + index] = gi_top_leaf(gi_order[index].y);
  }
  storageBarrier();
  for (var first = leafCount / 2u; first > 0u; first /= 2u) {
    for (var index = first + id.x; index < first * 2u; index += 128u) {
      let left = gi_top[index * 2u];
      let right = gi_top[index * 2u + 1u];
      gi_top[index] = GiTopNode(min(left.low, right.low), 0u, max(left.high, right.high), left.occupied | right.occupied);
    }
    storageBarrier();
  }
}
`;

/** G3c Multi-Dispatch LBVH Top-Level Builder (supports 513 .. 65,536 instances).
 * Outputs the exact same `GiTopNode` complete binary heap (`1 .. 2*leafCount-1`) as
 * `gi_build_top`, so `gi_scene_trace`, `gi_exact_leaf`, and `gi_watertight` need 0 changes. */
export const GI_SCENE_LBVH_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
struct GiTopNode {
  low: vec3f,
  instance: u32,
  high: vec3f,
  occupied: u32,
}
struct GiLbvhPass {
  leafCount: u32,
  groupCount: u32,
  shift: u32,
  levelFirst: u32,
}

fn gi_spread30(input: u32) -> u32 {
  var bits = input & 1023u;
  bits = (bits | (bits << 16u)) & 0x030000ffu;
  bits = (bits | (bits << 8u)) & 0x0300f00fu;
  bits = (bits | (bits << 4u)) & 0x030c30c3u;
  return (bits | (bits << 2u)) & 0x09249249u;
}
`;

export const GI_LBVH_MORTON_WGSL = /* wgsl */ `
${GI_SCENE_LBVH_WGSL}
@group(0) @binding(0) var<storage, read> gi_bounds: array<vec4f>;
@group(0) @binding(1) var<storage, read> gi_source: array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage, read> gi_transform: array<GeometryQueryInstance>;
@group(0) @binding(3) var<storage, read_write> gi_keys: array<u32>;
@group(0) @binding(4) var<storage, read_write> gi_vals: array<u32>;
@group(0) @binding(5) var<uniform> gi_limits: vec4u;

@compute @workgroup_size(256)
fn gi_lbvh_morton(@builtin(global_invocation_id) id: vec3u) {
  let index = id.x;
  let leafCount = gi_limits.w;
  if index >= leafCount { return; }
  var key = 0xffffffffu;
  if index < gi_limits.x && (gi_source[index].flags & ${GPU_INSTANCE_FLAGS.Active}u) != 0u {
    var low = vec3f(-3.0e30);
    var high = vec3f(3.0e30);
    if (gi_transform[index].shardGenerationMaskFlags[3] & 0x80000000u) == 0u &&
      gi_transform[index].shardGenerationMaskFlags[2] != 0u {
      low = gi_bounds[index * 2u].xyz;
      high = gi_bounds[index * 2u + 1u].xyz;
    }
    let center = clamp((low * 0.5 + high * 0.5 + 64.0) * (1023.0 / 128.0), vec3f(0.0), vec3f(1023.0));
    let coord = vec3u(center);
    key = gi_spread30(coord.x) | (gi_spread30(coord.y) << 1u) | (gi_spread30(coord.z) << 2u);
  }
  gi_keys[index] = key;
  gi_vals[index] = index;
}
`;

export const GI_LBVH_RADIX_HISTOGRAM_WGSL = /* wgsl */ `
struct GiLbvhPass {
  leafCount: u32,
  groupCount: u32,
  shift: u32,
  levelFirst: u32,
}
@group(0) @binding(0) var<storage, read> in_keys: array<u32>;
@group(0) @binding(1) var<storage, read_write> block_hist: array<u32>;
@group(0) @binding(2) var<uniform> pass_info: GiLbvhPass;
var<workgroup> local_hist: array<atomic<u32>, 256>;

@compute @workgroup_size(256)
fn gi_lbvh_radix_histogram(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(global_invocation_id) gid: vec3u
) {
  atomicStore(&local_hist[lid.x], 0u);
  workgroupBarrier();
  if gid.x < pass_info.leafCount {
    let bucket = (in_keys[gid.x] >> pass_info.shift) & 255u;
    atomicAdd(&local_hist[bucket], 1u);
  }
  workgroupBarrier();
  block_hist[lid.x * pass_info.groupCount + wg.x] = atomicLoad(&local_hist[lid.x]);
}
`;

export const GI_LBVH_RADIX_PREFIX_WGSL = /* wgsl */ `
struct GiLbvhPass {
  leafCount: u32,
  groupCount: u32,
  shift: u32,
  levelFirst: u32,
}
@group(0) @binding(0) var<storage, read_write> block_hist: array<u32>;
@group(0) @binding(1) var<uniform> pass_info: GiLbvhPass;
var<workgroup> bucket_totals: array<u32, 256>;
var<workgroup> bucket_offsets: array<u32, 256>;

@compute @workgroup_size(256)
fn gi_lbvh_radix_prefix(@builtin(local_invocation_id) lid: vec3u) {
  let b = lid.x;
  let gCount = pass_info.groupCount;
  var sum = 0u;
  for (var g = 0u; g < gCount; g++) {
    let idx = b * gCount + g;
    let c = block_hist[idx];
    block_hist[idx] = sum;
    sum += c;
  }
  bucket_totals[b] = sum;
  workgroupBarrier();
  // Exclusive prefix sum over 256 buckets in thread 0 (256 iterations, deterministic).
  if b == 0u {
    var base = 0u;
    for (var i = 0u; i < 256u; i++) {
      bucket_offsets[i] = base;
      base += bucket_totals[i];
    }
  }
  workgroupBarrier();
  let bOff = bucket_offsets[b];
  for (var g = 0u; g < gCount; g++) {
    let idx = b * gCount + g;
    block_hist[idx] += bOff;
  }
}
`;

export const GI_LBVH_RADIX_SCATTER_WGSL = /* wgsl */ `
struct GiLbvhPass {
  leafCount: u32,
  groupCount: u32,
  shift: u32,
  levelFirst: u32,
}
@group(0) @binding(0) var<storage, read> in_keys: array<u32>;
@group(0) @binding(1) var<storage, read> in_vals: array<u32>;
@group(0) @binding(2) var<storage, read> block_hist: array<u32>;
@group(0) @binding(3) var<storage, read_write> out_keys: array<u32>;
@group(0) @binding(4) var<storage, read_write> out_vals: array<u32>;
@group(0) @binding(5) var<uniform> pass_info: GiLbvhPass;
var<workgroup> wg_buckets: array<u32, 256>;

@compute @workgroup_size(256)
fn gi_lbvh_radix_scatter(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(global_invocation_id) gid: vec3u
) {
  let valid = gid.x < pass_info.leafCount;
  let k = select(0u, in_keys[gid.x], valid);
  let v = select(0u, in_vals[gid.x], valid);
  let bucket = select(256u, (k >> pass_info.shift) & 255u, valid);
  wg_buckets[lid.x] = bucket;
  workgroupBarrier();
  if valid {
    // Exact stable intra-workgroup rank (<= 255 comparisons in shared memory).
    var rank = 0u;
    for (var i = 0u; i < lid.x; i++) {
      if wg_buckets[i] == bucket {
        rank += 1u;
      }
    }
    let dst = block_hist[bucket * pass_info.groupCount + wg.x] + rank;
    out_keys[dst] = k;
    out_vals[dst] = v;
  }
}
`;

export const GI_LBVH_WRITE_LEAVES_WGSL = /* wgsl */ `
${GI_SCENE_LBVH_WGSL}
@group(0) @binding(0) var<storage, read> gi_bounds: array<vec4f>;
@group(0) @binding(1) var<storage, read> gi_source: array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage, read> gi_transform: array<GeometryQueryInstance>;
@group(0) @binding(3) var<storage, read> gi_vals: array<u32>;
@group(0) @binding(4) var<storage, read_write> gi_top: array<GiTopNode>;
@group(0) @binding(5) var<uniform> gi_limits: vec4u;

@compute @workgroup_size(256)
fn gi_lbvh_write_leaves(@builtin(global_invocation_id) gid: vec3u) {
  let leafCount = gi_limits.w;
  if gid.x >= leafCount { return; }
  let index = gi_vals[gid.x];
  var leaf = GiTopNode(vec3f(1.0e30), index, vec3f(-1.0e30), 0u);
  if index < gi_limits.x && (gi_source[index].flags & ${GPU_INSTANCE_FLAGS.Active}u) != 0u {
    leaf.occupied = 1u;
    if (gi_transform[index].shardGenerationMaskFlags[3] & 0x80000000u) != 0u ||
      gi_transform[index].shardGenerationMaskFlags[2] == 0u {
      leaf.low = vec3f(-3.0e30);
      leaf.high = vec3f(3.0e30);
    } else {
      leaf.low = gi_bounds[index * 2u].xyz;
      leaf.high = gi_bounds[index * 2u + 1u].xyz;
    }
  }
  gi_top[leafCount + gid.x] = leaf;
}
`;

export const GI_LBVH_REFIT_LEVEL_WGSL = /* wgsl */ `
struct GiTopNode {
  low: vec3f,
  instance: u32,
  high: vec3f,
  occupied: u32,
}
struct GiLbvhPass {
  leafCount: u32,
  groupCount: u32,
  shift: u32,
  levelFirst: u32,
}
@group(0) @binding(0) var<storage, read_write> gi_top: array<GiTopNode>;
@group(0) @binding(1) var<uniform> pass_info: GiLbvhPass;

@compute @workgroup_size(256)
fn gi_lbvh_refit_level(@builtin(global_invocation_id) gid: vec3u) {
  let first = pass_info.levelFirst;
  if gid.x >= first { return; }
  let index = first + gid.x;
  let left = gi_top[index * 2u];
  let right = gi_top[index * 2u + 1u];
  gi_top[index] = GiTopNode(min(left.low, right.low), 0u, max(left.high, right.high), left.occupied | right.occupied);
}
`;

export const GI_SCENE_RAY_WGSL = /* wgsl */ `
struct GiSceneRay {
  originNear: vec4f,
  directionFar: vec4f,
  rules: vec4u,
}

struct GiSceneHit {
  identity: vec4u,
  geometry: vec4u,
  surface: vec4f,
  uvUnknown: vec4f,
  work: vec4u,
  attributes: GiSceneAttributes,
}

struct GiSceneAttributes {
  color: vec4f,
  geometric: vec4f,
  normal: vec4f,
  tangent: vec4f,
  uv0Footprint: vec4f,
  uv1Center: vec4f,
  uv1Footprint: vec4f,
}
`;

/**
 * `wide`: mesh trees are BVH4 groups (four consecutive GiSceneNode children per group,
 * empty child `first == 0xffffffff`); a pending entry is a group index, or a leaf child's
 * node index with bit 31. Same Hit/Unknown contract as the binary walk.
 */
export function giSceneQueryWgsl(cachedTriangles = false, wide = false, bankCount = 4): string {
  const wgSize = cachedTriangles ? GI_SCENE_QUERY_WORKGROUP : GI_SCENE_QUERY_UNCACHED_WORKGROUP;
  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
${giExactLeafWgsl(0, 0, cachedTriangles, bankCount)}
${giAssetDistanceWgsl(0, 12)}
${GI_SCENE_RAY_WGSL}
${GI_HIT_FOOTPRINT_WGSL}

struct GiSceneNode {
  low: vec3f,
  first: u32,
  high: vec3f,
  second: u32,
}

struct GiSceneAsset {
  key: vec4u,
  ranges: vec4u,
}

// Compact 80 B traversal hit kept strictly separate from 112 B GiSceneAttributes so BVH
// traversal never carries 28 dead attribute VGPRs across loops (201 VGPR / 272 B -> <= 88 VGPR / 0 B).
struct GiTraceHit {
  identity: vec4u,
  geometry: vec4u,
  surface: vec4f,
  uvUnknown: vec4f,
  work: vec4u,
}

@group(0) @binding(5) var<storage, read> gi_nodes: array<GiSceneNode>;
@group(0) @binding(6) var<storage, read> gi_assets: array<vec4u>;
@group(0) @binding(7) var<storage, read> gi_instances: array<EEngineInstanceRecord>;
@group(0) @binding(8) var<storage, read> gi_transforms: array<GeometryQueryInstance>;
struct GiTopNode {
  low: vec3f,
  instance: u32,
  high: vec3f,
  occupied: u32,
}
@group(0) @binding(9) var<storage, read> gi_top: array<GiTopNode>;
@group(0) @binding(10) var<storage, read> gi_rays: array<GiSceneRay>;
@group(0) @binding(11) var<storage, read_write> gi_hits: array<GiSceneHit>;
@group(0) @binding(14) var<uniform> gi_query_limits: vec4u;
// Leased geometry domain (B1 production, clipmap-domain leases): [low, w = enabled], [high, 0].
// Geometry outside the lease may be absent, so any segment leaving it is Unknown, never clear.
@group(0) @binding(19) var<uniform> gi_query_domain: array<vec4f, 2>;

const GI_TOP_STACK_CAPACITY: u32 = 20u;
var<private> gi_hit: GiTraceHit;
// Transposed SoA workgroup stacks ([depth * wgSize + lid]): lane lid hits bank lid -> 0 bank conflicts!
// Top-level BVH over up to 65,536 (2^16) overlapping leaves requires 17 stack entries when both children
// intersect along a root-to-leaf spine (Card C C4); 20 entries give headroom plus explicit overflow guards.
var<workgroup> wg_pending_node: array<u32, ${wgSize * 32}>;
var<workgroup> wg_pending_near: array<u32, ${wgSize * 32}>;
var<workgroup> wg_top_node: array<u32, ${wgSize * 20}>;
var<workgroup> wg_top_near: array<u32, ${wgSize * 20}>;

fn gi_query_domain_exit(ray: GiSceneRay) -> f32 {
  let span = gi_leaf_entry(
    ray.originNear.xyz,
    ray.directionFar.xyz,
    gi_query_domain[0].xyz,
    gi_query_domain[1].xyz,
    vec2f(-3.0e38, 3.0e38)
  );
  // An origin outside the lease (or missing the domain box on a zero-direction axis) is unresolved from its start.
  return select(0.0, max(span.y, 0.0), span.x <= 0.0 && span.y >= 0.0);
}

const GI_QUERY_MISSING: u32 = 1u;
const GI_QUERY_BUDGET: u32 = 2u;
const GI_QUERY_UNSUPPORTED: u32 = 3u;
const GI_QUERY_INVALID: u32 = 4u;

fn gi_query_key_less(first: vec3u, second: vec3u) -> bool {
  return first.x < second.x || (first.x == second.x &&
    (first.y < second.y || (first.y == second.y && first.z < second.z)));
}

fn gi_query_asset(key: vec3u) -> GiSceneAsset {
  var first = 0u;
  var end = gi_assets[0].x;
  while first < end {
    let middle = first + (end - first) / 2u;
    if gi_query_key_less(gi_assets[1u + middle * 2u].xyz, key) {
      first = middle + 1u;
    } else {
      end = middle;
    }
  }
  if first < gi_assets[0].x {
    let found = gi_assets[1u + first * 2u];
    if all(found.xyz == key) {
      return GiSceneAsset(found, gi_assets[2u + first * 2u]);
    }
  }
  return GiSceneAsset(vec4u(0xffffffffu), vec4u(0xffffffffu));
}

fn gi_query_conservative_box(origin: vec3f, direction: vec3f, low: vec3f, high: vec3f, interval: vec2f) -> vec2f {
  let magnitude = max(abs(low), abs(high));
  let padding = max(vec3f(1.0e-6), (magnitude + abs(origin)) * 0.000002);
  return gi_leaf_entry(origin, direction, low - padding, high + padding, interval);
}

fn gi_query_unresolved(distance: f32, reason: u32) {
  if gi_hit.work.w == 0u || distance < gi_hit.uvUnknown.z {
    gi_hit.uvUnknown.z = distance;
    gi_hit.work.w = reason;
  }
}

fn gi_query_attributes(directory: u32, row: u32, primitive: u32, barycentrics: vec2f,
  transform: GeometryQueryInstance, rayDirection: vec3f, radius: f32) -> GiSceneAttributes {
  gi_leaf_directory_base = directory;
  let at = ${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES / 4}u + row * ${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES / 4}u;
  gi_leaf_bank = gi_leaf_word(at + 20u);
  gi_leaf_format_word = at + 24u;
  let base = gi_leaf_word(at + 21u);
  let meshlet = geometry_v5_meshlet_header(base + ${OEGPACK_V4_GROUP_HEADER_BYTES}u +
    gi_leaf_word(at + 2u) * ${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u);
  let format = geometry_v5_format(GI_LEAF_FORMAT_ADDRESS);
  let corners = gi_leaf_tri_indices(gi_leaf_bank, (base + meshlet.triangle_byte_offset) >> 2u, primitive);
  let vertex = base + meshlet.vertex_byte_offset;
  let point = frame_vertex_position_v5(vertex, meshlet, format, corners.x);
  let first = gi_leaf_affine(transform.objectToWorld, frame_vertex_position_v5(vertex, meshlet, format, corners.y) - point, 0.0);
  let second = gi_leaf_affine(transform.objectToWorld, frame_vertex_position_v5(vertex, meshlet, format, corners.z) - point, 0.0);
  let footprint = gi_hit_footprint(first, second, rayDirection, radius);
  var attributes: GiSceneAttributes;
  if !footprint.valid {
    return attributes;
  }
  let crossProduct = normalize(cross(first, second));
  let geometric = select(crossProduct, -crossProduct, dot(crossProduct, rayDirection) > 0.0);
  let weights = vec3f(1.0 - barycentrics.x - barycentrics.y, barycentrics);
  let objectNormal = frame_vertex_normal_v5(vertex, meshlet, format, corners.x) * weights.x +
    frame_vertex_normal_v5(vertex, meshlet, format, corners.y) * weights.y +
    frame_vertex_normal_v5(vertex, meshlet, format, corners.z) * weights.z;
  let inverse = transform.worldToObject;
  let rawNormal = vec3f(dot(vec3f(inverse[0], inverse[1], inverse[2]), objectNormal),
    dot(vec3f(inverse[4], inverse[5], inverse[6]), objectNormal), dot(vec3f(inverse[8], inverse[9], inverse[10]), objectNormal));
  var normal = geometric;
  if dot(rawNormal, rawNormal) > 1.0e-20 {
    normal = normalize(select(rawNormal, -rawNormal, dot(rawNormal, geometric) < 0.0));
  }
  var finalTangent: vec4f;
  if (format.mask & 4u) != 0u {
    let tangent0 = frame_vertex_tangent_v5(vertex, meshlet, format, corners.x);
    let tangent1 = frame_vertex_tangent_v5(vertex, meshlet, format, corners.y);
    let tangent2 = frame_vertex_tangent_v5(vertex, meshlet, format, corners.z);
    let authored = tangent0 * weights.x + tangent1 * weights.y + tangent2 * weights.z;
    let worldTangent = gi_leaf_affine(transform.objectToWorld, authored.xyz, 0.0);
    let orthogonal = worldTangent - normal * dot(normal, worldTangent);
    var tangent = normalize(cross(select(vec3f(0, 0, 1), vec3f(0, 1, 0), abs(normal.z) > 0.9), normal));
    if dot(orthogonal, orthogonal) > 1.0e-20 {
      tangent = normalize(orthogonal);
    }
    let determinant = dot(vec3f(inverse[0], inverse[1], inverse[2]),
      cross(vec3f(inverse[4], inverse[5], inverse[6]), vec3f(inverse[8], inverse[9], inverse[10])));
    finalTangent = vec4f(tangent, select(-1.0, 1.0, authored.w * determinant >= 0.0));
  } else {
    let impUvSet = select(1u, 0u, (format.mask & 8u) != 0u);
    let tUv0 = frame_vertex_uv_v5(vertex, meshlet, format, corners.x, impUvSet);
    let tUv1 = frame_vertex_uv_v5(vertex, meshlet, format, corners.y, impUvSet);
    let tUv2 = frame_vertex_uv_v5(vertex, meshlet, format, corners.z, impUvSet);
    finalTangent = frame_implicit_tangent_from_edges_v5(first, second, tUv1 - tUv0, tUv2 - tUv0, normal);
  }
  attributes.geometric = vec4f(geometric, 1.0);
  attributes.normal = vec4f(normal, 0.0);
  attributes.tangent = finalTangent;
  attributes.color = frame_vertex_color_v5(vertex, meshlet, format, corners.x) * weights.x +
    frame_vertex_color_v5(vertex, meshlet, format, corners.y) * weights.y +
    frame_vertex_color_v5(vertex, meshlet, format, corners.z) * weights.z;
  for (var uvSet = 0u; uvSet < 2u; uvSet++) {
    let uv0 = frame_vertex_uv_v5(vertex, meshlet, format, corners.x, uvSet);
    let uv1 = frame_vertex_uv_v5(vertex, meshlet, format, corners.y, uvSet);
    let uv2 = frame_vertex_uv_v5(vertex, meshlet, format, corners.z, uvSet);
    let delta0 = uv1 - uv0;
    let delta1 = uv2 - uv0;
    let neighbors = footprint.barycentricNeighbors;
    let gradients = vec4f(delta0 * neighbors.x + delta1 * neighbors.y, delta0 * neighbors.z + delta1 * neighbors.w);
    if uvSet == 0u {
      attributes.uv0Footprint = gradients;
    } else {
      attributes.uv1Center = vec4f(uv0 + delta0 * barycentrics.x + delta1 * barycentrics.y, 0.0, 0.0);
      attributes.uv1Footprint = gradients;
    }
  }
  return attributes;
}

fn gi_query_instance(ray: GiSceneRay, top: GiTopNode, lid: u32) {
  let ordinal = top.instance;
  var inst_mat_handle = 0u;
  var inst_flags = 0u;
  var inst_prod_slot = 0u;
  var generation = 0u;
  var asset_root = 0xffffffffu;
  var asset_key_w = 0xffffffffu;
  var localOrigin = vec3f(0.0);
  var localDirection = vec3f(0.0);
  var det_neg = false;
  var near = 0.0;
  var worldBoxY = 0.0;
  var anyOpaque = false;

  // Scope heavy 28-VGPR EEngineInstanceRecord & 28-VGPR GeometryQueryInstance strictly before
  // the BVH traversal loop so their live ranges never overlap meshlet/triangle intersection.
  {
    let source = gi_instances[ordinal];
    if (source.flags & ${GPU_INSTANCE_FLAGS.Active}u) == 0u {
      return;
    }
    let origin = ray.originNear.xyz;
    let direction = ray.directionFar.xyz;
    let interval = vec2f(ray.originNear.w, gi_hit.surface.x);
    let transform = gi_transforms[ordinal];
    if !eengine_instance_active(source) || !eengine_instance_virtual_geometry(source) ||
       (transform.shardGenerationMaskFlags[3] & 0x80000000u) != 0u || transform.shardGenerationMaskFlags[2] == 0u {
      gi_query_unresolved(interval.x, GI_QUERY_UNSUPPORTED);
      return;
    }
    let worldBox = gi_query_conservative_box(origin, direction, top.low, top.high, interval);
    if (ray.rules.y & 2u) != 0u && gi_hit.identity.x != GI_LEAF_HIT {
      let beyond = gi_query_conservative_box(origin, direction, top.low, top.high, vec2f(ray.directionFar.w, 3.0e30));
      if beyond.x <= beyond.y && beyond.y > ray.directionFar.w {
        gi_query_unresolved(ray.directionFar.w, GI_QUERY_MISSING);
      }
    }
    if worldBox.x > worldBox.y {
      return;
    }
    if source.dynamic_revision != 0u || (source.flags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u {
      gi_query_unresolved(worldBox.x, GI_QUERY_UNSUPPORTED);
      return;
    }
    generation = eengine_instance_geometry_generation(source);
    let asset = gi_query_asset(vec3u(source.product_table_slot, generation, source.geometry_record_index));
    if asset.key.w == 0xffffffffu {
      gi_query_unresolved(worldBox.x, GI_QUERY_MISSING);
      return;
    }
    if asset.ranges.x == 0xffffffffu {
      return;
    }
    localOrigin = gi_leaf_affine(transform.worldToObject, origin, 1.0);
    localDirection = gi_leaf_affine(transform.worldToObject, direction, 0.0);
    let determinant = dot(source.current_affine_0.xyz, cross(source.current_affine_1.xyz, source.current_affine_2.xyz));
    if !gi_leaf_finite(determinant) || determinant == 0.0 || !all(abs(localOrigin) <= vec3f(1.0e30)) ||
      !all(abs(localDirection) <= vec3f(1.0e30)) || all(localDirection == vec3f(0.0)) {
      gi_query_unresolved(worldBox.x, GI_QUERY_INVALID);
      return;
    }
    near = worldBox.x;
    worldBoxY = worldBox.y;
    det_neg = determinant < 0.0;
    inst_mat_handle = source.material_handle;
    inst_flags = source.flags;
    inst_prod_slot = source.product_table_slot;
    asset_root = asset.ranges.x;
    asset_key_w = asset.key.w;
    anyOpaque = (ray.rules.y & 4u) != 0u && (inst_flags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) == 0u;
    let distanceSteps = ray.rules.x & 15u;
    if distanceSteps > 0u && asset.ranges.y != 0xffffffffu {
      gi_distance_index_base = asset.ranges.y;
      gi_distance_page_base = asset.ranges.z;
      near = gi_distance_empty_prefix(localOrigin, localDirection, worldBox, min(distanceSteps, 8u));
      if near > worldBoxY {
        return;
      }
    }
  }

  wg_pending_node[lid] = asset_root;
  wg_pending_near[lid] = bitcast<u32>(near);
  var count = 1u;
  while count > 0u {
    count--;
    let slotIdx = count * ${wgSize}u + lid;
    let work = vec2u(wg_pending_node[slotIdx], wg_pending_near[slotIdx]);
    let entry = bitcast<f32>(work.y);
    if entry > gi_hit.surface.x {
      continue;
    }
    if gi_hit.work.x >= gi_query_limits.y {
      gi_query_unresolved(entry, GI_QUERY_BUDGET);
      for (var index = 0u; index < count; index++) {
        gi_query_unresolved(bitcast<f32>(wg_pending_near[index * ${wgSize}u + lid]), GI_QUERY_BUDGET);
      }
      break;
    }
    gi_hit.work.x++;
    let node = gi_nodes[${wide ? "work.x & 0x7fffffffu" : "work.x"}];
    if ${wide ? "(work.x & 0x80000000u) != 0u" : "(node.first & 0x80000000u) != 0u"} {
      gi_leaf_directory_base = node.first & 0x7fffffffu;
      let prevMaskOrdPlus1 = ray.rules.x >> 4u;
      let hasPrevMask = prevMaskOrdPlus1 != 0u;
      let prevMaskOrd = select(0u, prevMaskOrdPlus1 - 1u, hasPrevMask);
      let excluded = select(0xffffffffu, ray.rules.w, hasPrevMask && ordinal == prevMaskOrd);
      let floorMode = select(
        0u,
        select(0u, select(1u, 2u, ordinal == prevMaskOrd), ordinal <= prevMaskOrd),
        hasPrevMask
      );
      let candidate = gi_exact_leaf_continuation(node.second, asset_key_w, generation, localOrigin, localDirection,
        vec2f(near, min(worldBoxY, gi_hit.surface.x)), det_neg, gi_query_limits.z - gi_hit.work.y, excluded, anyOpaque,
        ray.originNear.w, floorMode);
      gi_hit.work.y += candidate.tests;
      if candidate.status == GI_LEAF_HIT && anyOpaque {
        gi_hit.identity = vec4u(GI_LEAF_HIT, ordinal, inst_mat_handle, inst_flags);
        gi_hit.surface.x = candidate.t;
        gi_hit.work.w = 0u;
        return;
      }
      let winsTie = ordinal < gi_hit.identity.y || (ordinal == gi_hit.identity.y && candidate.sourcePrimitive < gi_hit.geometry.z);
      if candidate.status == GI_LEAF_UNKNOWN {
        gi_query_unresolved(candidate.t, GI_QUERY_BUDGET);
      } else if candidate.status == GI_LEAF_HIT && (gi_hit.identity.x != GI_LEAF_HIT || candidate.t < gi_hit.surface.x ||
        (candidate.t == gi_hit.surface.x && winsTie)) {
        gi_hit.identity = vec4u(GI_LEAF_HIT, ordinal, inst_mat_handle, inst_flags);
        gi_hit.geometry = vec4u(inst_prod_slot, generation, candidate.sourcePrimitive, candidate.cluster);
        gi_hit.surface = vec4f(candidate.t, candidate.barycentrics, f32(candidate.front));
        gi_hit.uvUnknown = vec4f(candidate.uv0, gi_hit.uvUnknown.z, bitcast<f32>(node.second * 128u + candidate.primitive));
        gi_hit.work.z = gi_leaf_directory_base;
      }
    } else {${wide ? /* wgsl */ `
      // BVH4 node (pmndrs/bvh 6163232 BVH4 walk, from tinybvh BVH4_GPU::Intersect): four child
      // boxes, pushed far to near. Leaf children are pushed as their child slot with bit 31.
      let bounds = vec2f(near, min(worldBoxY, gi_hit.surface.x));
      let c0 = gi_nodes[work.x * 4u + 0u];
      let c1 = gi_nodes[work.x * 4u + 1u];
      let c2 = gi_nodes[work.x * 4u + 2u];
      let c3 = gi_nodes[work.x * 4u + 3u];
      let r0 = select(c0.first, (work.x * 4u + 0u) | 0x80000000u, (c0.first & 0x80000000u) != 0u);
      let r1 = select(c1.first, (work.x * 4u + 1u) | 0x80000000u, (c1.first & 0x80000000u) != 0u);
      let r2 = select(c2.first, (work.x * 4u + 2u) | 0x80000000u, (c2.first & 0x80000000u) != 0u);
      let r3 = select(c3.first, (work.x * 4u + 3u) | 0x80000000u, (c3.first & 0x80000000u) != 0u);
      var s0 = select(gi_query_conservative_box(localOrigin, localDirection, c0.low, c0.high, bounds), vec2f(1.0, 0.0), c0.first == 0xffffffffu);
      var s1 = select(gi_query_conservative_box(localOrigin, localDirection, c1.low, c1.high, bounds), vec2f(1.0, 0.0), c1.first == 0xffffffffu);
      var s2 = select(gi_query_conservative_box(localOrigin, localDirection, c2.low, c2.high, bounds), vec2f(1.0, 0.0), c2.first == 0xffffffffu);
      var s3 = select(gi_query_conservative_box(localOrigin, localDirection, c3.low, c3.high, bounds), vec2f(1.0, 0.0), c3.first == 0xffffffffu);
      for (var round = 0u; round < 4u; round++) {
        var pick = 4u;
        var farthest = -3.0e38;
        var pickRef = 0u;
        if s0.x <= s0.y && s0.x >= farthest { pick = 0u; farthest = s0.x; pickRef = r0; }
        if s1.x <= s1.y && s1.x >= farthest { pick = 1u; farthest = s1.x; pickRef = r1; }
        if s2.x <= s2.y && s2.x >= farthest { pick = 2u; farthest = s2.x; pickRef = r2; }
        if s3.x <= s3.y && s3.x >= farthest { pick = 3u; farthest = s3.x; pickRef = r3; }
        if pick == 4u { break; }
        if count < 32u {
          let pushIdx = count * ${wgSize}u + lid;
          wg_pending_node[pushIdx] = pickRef;
          wg_pending_near[pushIdx] = bitcast<u32>(farthest);
          count++;
        } else {
          gi_query_unresolved(farthest, GI_QUERY_BUDGET);
        }
        if pick == 0u { s0 = vec2f(1.0, 0.0); }
        else if pick == 1u { s1 = vec2f(1.0, 0.0); }
        else if pick == 2u { s2 = vec2f(1.0, 0.0); }
        else { s3 = vec2f(1.0, 0.0); }
      }` : /* wgsl */ `
      let left = gi_nodes[node.first];
      let right = gi_nodes[node.second];
      let bounds = vec2f(near, min(worldBoxY, gi_hit.surface.x));
      let leftSpan = gi_query_conservative_box(localOrigin, localDirection, left.low, left.high, bounds);
      let rightSpan = gi_query_conservative_box(localOrigin, localDirection, right.low, right.high, bounds);
      let leftFirst = leftSpan.x <= rightSpan.x;
      let indices = select(vec2u(node.first, node.second), vec2u(node.second, node.first), leftFirst);
      let far = select(leftSpan, rightSpan, leftFirst);
      let close = select(rightSpan, leftSpan, leftFirst);
      if far.x <= far.y {
        if count < 32u {
          let pushIdx = count * ${wgSize}u + lid;
          wg_pending_node[pushIdx] = indices.x;
          wg_pending_near[pushIdx] = bitcast<u32>(far.x);
          count++;
        } else {
          gi_query_unresolved(far.x, GI_QUERY_BUDGET);
        }
      }
      if close.x <= close.y {
        if count < 32u {
          let pushIdx = count * ${wgSize}u + lid;
          wg_pending_node[pushIdx] = indices.y;
          wg_pending_near[pushIdx] = bitcast<u32>(close.x);
          count++;
        } else {
          gi_query_unresolved(close.x, GI_QUERY_BUDGET);
        }
      }`}
    }
  }
}

fn gi_query_top_span(ray: GiSceneRay, index: u32) -> vec2f {
  let node = gi_top[index];
  if node.occupied == 0u {
    return vec2f(1.0, 0.0);
  }
  let distant = (ray.rules.y & 2u) != 0u && gi_hit.identity.x != GI_LEAF_HIT;
  return gi_query_conservative_box(ray.originNear.xyz, ray.directionFar.xyz, node.low, node.high,
    vec2f(ray.originNear.w, select(gi_hit.surface.x, 3.0e30, distant)));
}

fn gi_query_top(ray: GiSceneRay, lid: u32) {
  wg_top_node[lid] = 1u;
  wg_top_near[lid] = bitcast<u32>(ray.originNear.w);
  var count = 1u;
  var steps = 0u;
  while count > 0u {
    count--;
    let topIdx = count * ${wgSize}u + lid;
    let entry = vec2u(wg_top_node[topIdx], wg_top_near[topIdx]);
    let top = gi_top[entry.x];
    if top.occupied == 0u { continue; }
    let near = bitcast<f32>(entry.y);
    if near > gi_hit.surface.x && ((ray.rules.y & 2u) == 0u || gi_hit.identity.x == GI_LEAF_HIT) { continue; }
    if steps == select(128u, 512u, gi_query_limits.w > 512u) {
      gi_query_unresolved(near, GI_QUERY_BUDGET);
      for (var waiting = 0u; waiting < count; waiting++) {
        gi_query_unresolved(bitcast<f32>(wg_top_near[waiting * ${wgSize}u + lid]), GI_QUERY_BUDGET);
      }
      break;
    }
    steps++;
    if entry.x >= gi_query_limits.w {
      gi_query_instance(ray, top, lid);
      if (ray.rules.y & 4u) != 0u && gi_hit.identity.x == GI_LEAF_HIT &&
        (gi_hit.identity.w & ${GPU_INSTANCE_FLAGS.AlphaTested}u) == 0u {
        return;
      }
      continue;
    }
    let children = vec2u(entry.x * 2u, entry.x * 2u + 1u);
    let left = gi_query_top_span(ray, children.x);
    let right = gi_query_top_span(ray, children.y);
    let leftFirst = left.x <= right.x;
    let order = select(children, children.yx, leftFirst);
    let far = select(left, right, leftFirst);
    let close = select(right, left, leftFirst);
    if far.x <= far.y {
      if count < GI_TOP_STACK_CAPACITY {
        let pushTop = count * ${wgSize}u + lid;
        wg_top_node[pushTop] = order.x;
        wg_top_near[pushTop] = bitcast<u32>(far.x);
        count++;
      } else {
        gi_query_unresolved(far.x, GI_QUERY_BUDGET);
      }
    }
    if close.x <= close.y {
      if count < GI_TOP_STACK_CAPACITY {
        let pushTop = count * ${wgSize}u + lid;
        wg_top_node[pushTop] = order.y;
        wg_top_near[pushTop] = bitcast<u32>(close.x);
        count++;
      } else {
        gi_query_unresolved(close.x, GI_QUERY_BUDGET);
      }
    }
  }
}

@compute @workgroup_size(${wgSize})
fn gi_scene_trace(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if id.x >= arrayLength(&gi_rays) || id.x >= arrayLength(&gi_hits) {
    return;
  }
  let ray = gi_rays[id.x];
  ${cachedTriangles ? "gi_use_triangle_cache = true;" : ""}
  gi_hit = GiTraceHit(vec4u(0u), vec4u(0u), vec4f(ray.directionFar.w, 0.0, 0.0, 0.0), vec4f(0.0), vec4u(0u));
  if !(ray.originNear.w >= 0.0 && ray.directionFar.w >= ray.originNear.w && gi_leaf_finite(ray.directionFar.w)) ||
    !all(abs(ray.originNear.xyz) <= vec3f(1.0e30)) || !all(abs(ray.directionFar.xyz) <= vec3f(1.0e30)) ||
    all(ray.directionFar.xyz == vec3f(0.0)) {
    gi_query_unresolved(0.0, GI_QUERY_INVALID);
  } else if gi_query_limits.x > gi_query_limits.w {
    gi_query_unresolved(ray.originNear.w, GI_QUERY_BUDGET);
  } else {
    gi_query_top(ray, lid);
  }
  // Lease domain: a segment that leaves the leased geometry before its far end (and before
  // any proven hit) is Unknown at the exit; unleased space is never certified as clear.
  if gi_query_domain[0].w != 0.0 && gi_hit.work.w != GI_QUERY_INVALID {
    let exit = gi_query_domain_exit(ray);
    if exit < ray.directionFar.w && (gi_hit.identity.x != GI_LEAF_HIT || exit < gi_hit.surface.x) {
      gi_query_unresolved(max(exit, ray.originNear.w), GI_QUERY_MISSING);
    }
  }
  if gi_hit.work.w != 0u && (gi_hit.identity.x != GI_LEAF_HIT || gi_hit.uvUnknown.z <= gi_hit.surface.x) {
    gi_hit.identity = vec4u(GI_LEAF_UNKNOWN, 0u, 0u, 0u);
    gi_hit.geometry = vec4u(0u);
    gi_hit.surface = vec4f(gi_hit.uvUnknown.z, 0.0, 0.0, 0.0);
  }
  var attrs: GiSceneAttributes;
  if gi_hit.identity.x == GI_LEAF_HIT && ((ray.rules.y & 1u) != 0u || (gi_hit.identity.w & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u) {
    let leaf = bitcast<u32>(gi_hit.uvUnknown.w);
    let radius = clamp(bitcast<f32>(ray.rules.z) * gi_hit.surface.x, 0.0001, 0.25);
    attrs = gi_query_attributes(gi_hit.work.z, leaf >> 7u, leaf & 127u, gi_hit.surface.yz,
      gi_transforms[gi_hit.identity.y], ray.directionFar.xyz, radius);
  }
  gi_hits[id.x] = GiSceneHit(gi_hit.identity, gi_hit.geometry, gi_hit.surface, gi_hit.uvUnknown, gi_hit.work, attrs);
}


`;
}

import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../../gpu/GeometryQueryInstanceAbi.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";

/** Card H/M5: `Merged-CWBVH-8` runs at `WG=64` (`4.00 KiB` LDS short stack, pure-register TLAS `uint2`
 * trail bit-stack, `<= 40 VGPR` pure geometry traversal, `0 B` spill) for both cached (`36 B/tri`) and
 * uncached direct-bank paths. */
export const GI_SCENE_QUERY_WORKGROUP = 64;
export const GI_SCENE_QUERY_UNCACHED_WORKGROUP = 64;
export const GI_SCENE_RAY_BYTES = 48;
export const GI_SCENE_HIT_BYTES = 192;
/** Private true-ray context in previously unused GiSceneHit attribute lanes.
 * The packed record is unchanged (192 B). Read only when geometric.w != 0. */
export const GI_SCENE_HIT_RAY_CONTEXT_WORDS = Object.freeze({
  front: 11, geometric: 24, valid: 27, outgoingX: 31, outgoingY: 42, outgoingZ: 43,
});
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
/** Card H/M5: compact 36 B/tri (`9 x f32` = `3 x vec3f`, zero padding, -25% vs legacy 48 B `vec4f`). */
export const GI_CACHED_TRIANGLE_BYTES = 36;

const GI_TOP_ASSET_RESOLVE_WGSL = /* wgsl */ `
fn gi_top_key_less(a: vec3u, b: vec3u) -> bool {
  return a.x < b.x || (a.x == b.x && (a.y < b.y || (a.y == b.y && a.z < b.z)));
}

// Pre-resolves each active instance's (product_table_slot, generation, geometry_record_index)
// into vec4u(cwbvhRootNode, assetKeyW, distIndexBase, distPageBase) ONCE during TLAS build so
// hot ray-traversal kernels read O(1) with ZERO binary search and ZERO gi_assets binding!
// Sentinel: .x == 0xffffffffu -> GI_QUERY_MISSING; .x == 0xfffffffeu -> valid empty asset.
fn gi_top_resolve_instance_root(index: u32) -> vec4u {
  let key = vec3u(
    gi_source[index].product_table_slot,
    bitcast<u32>(gi_source[index].bounds_min.w),
    gi_source[index].geometry_record_index
  );
  var first = 0u;
  var end = gi_assets[0].x;
  while (first < end) {
    let mid = first + ((end - first) >> 1u);
    if (gi_top_key_less(gi_assets[1u + mid * 2u].xyz, key)) {
      first = mid + 1u;
    } else {
      end = mid;
    }
  }
  if (first < gi_assets[0].x) {
    let found = gi_assets[1u + first * 2u];
    if (all(found.xyz == key)) {
      let r = gi_assets[2u + first * 2u];
      return vec4u(select(r.x, 0xfffffffeu, r.x == 0xffffffffu), found.w, r.y, r.z);
    }
  }
  return vec4u(0xffffffffu);
}
`;

const GI_TOP_LEAF_WGSL = /* wgsl */ `
fn gi_top_leaf(index: u32) -> GiTopNode {
  var leaf = GiTopNode(vec3f(1.0e30), index, vec3f(-1.0e30), 0u);
  if index < gi_limits.x && (gi_source[index].flags & ${GPU_INSTANCE_FLAGS.Active}u) != 0u {
    let instFlags = gi_source[index].flags;
    let isTrans = (instFlags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u;
    let isAlpha = (instFlags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u;
    leaf.occupied = select(select(1u, 2u, isAlpha), 4u, isTrans) |
      select(0u, 8u, (instFlags & ${GPU_INSTANCE_FLAGS.CastsShadow}u) != 0u);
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

`;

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
@group(0) @binding(5) var<storage, read> gi_assets: array<vec4u>;
@group(0) @binding(6) var<storage, read_write> gi_instance_cwbvh: array<vec4u>;
var<workgroup> gi_order: array<vec2u, ${GI_SCENE_FAST_TOP_LIMIT}>;
var<workgroup> gi_bmin: array<vec3f, 128>;
var<workgroup> gi_bmax: array<vec3f, 128>;
${GI_TOP_ASSET_RESOLVE_WGSL}

fn gi_spread(input: u32) -> u32 {
  var bits = input & 1023u;
  bits = (bits | (bits << 16u)) & 0x030000ffu;
  bits = (bits | (bits << 8u)) & 0x0300f00fu;
  bits = (bits | (bits << 4u)) & 0x030c30c3u;
  return (bits | (bits << 2u)) & 0x09249249u;
}

${GI_TOP_LEAF_WGSL}
@compute @workgroup_size(128)
fn gi_build_top(@builtin(local_invocation_id) id: vec3u) {
  let leafCount = gi_limits.w;
  if gi_limits.x > leafCount { return; }
  // Pass 1: resolve per-instance CWBVH-8 root once and reduce tight world AABB across bounded active leaves.
  var lmin = vec3f(1.0e30);
  var lmax = vec3f(-1.0e30);
  for (var index = id.x; index < leafCount; index += 128u) {
    let leaf = gi_top_leaf(index);
    if (index < gi_limits.x) {
      gi_instance_cwbvh[index] = select(vec4u(0xffffffffu), gi_top_resolve_instance_root(index), leaf.occupied != 0u);
    }
    if (leaf.occupied != 0u && leaf.low.x > -1.0e20 && leaf.high.x < 1.0e20) {
      lmin = min(lmin, leaf.low);
      lmax = max(lmax, leaf.high);
    }
  }
  gi_bmin[id.x] = lmin;
  gi_bmax[id.x] = lmax;
  workgroupBarrier();
  for (var s = 64u; s > 0u; s >>= 1u) {
    if (id.x < s) {
      gi_bmin[id.x] = min(gi_bmin[id.x], gi_bmin[id.x + s]);
      gi_bmax[id.x] = max(gi_bmax[id.x], gi_bmax[id.x + s]);
    }
    workgroupBarrier();
  }
  let sceneMin = select(vec3f(-64.0), gi_bmin[0], gi_bmin[0].x <= gi_bmax[0].x);
  let sceneMax = select(vec3f(64.0), gi_bmax[0], gi_bmin[0].x <= gi_bmax[0].x);
  let sceneSpan = max(sceneMax - sceneMin, vec3f(1.0e-3));
  let invSceneSpan = vec3f(1023.0) / sceneSpan;

  // Pass 2: tight scene-bounds 30-bit Morton code (pure spatial coherence; splitting large walls to bit 30
  // inflates both halves to full-room AABBs and doubles TLAS traversal).
  for (var index = id.x; index < leafCount; index += 128u) {
    let leaf = gi_top_leaf(index);
    var sortKey = 0xffffffffu;
    if (leaf.occupied != 0u) {
      let unbounded = leaf.low.x <= -1.0e20 || leaf.high.x >= 1.0e20;
      let center = select(leaf.low * 0.5 + leaf.high * 0.5, (sceneMin + sceneMax) * 0.5, unbounded);
      let coord = vec3u(clamp((center - sceneMin) * invSceneSpan, vec3f(0.0), vec3f(1023.0)));
      sortKey = gi_spread(coord.x) | (gi_spread(coord.y) << 1u) | (gi_spread(coord.z) << 2u);
    }
    gi_order[index] = vec2u(sortKey, index);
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
@group(0) @binding(6) var<storage, read> gi_assets: array<vec4u>;
@group(0) @binding(7) var<storage, read_write> gi_instance_cwbvh: array<vec4u>;
${GI_TOP_ASSET_RESOLVE_WGSL}

@compute @workgroup_size(256)
fn gi_lbvh_write_leaves(@builtin(global_invocation_id) gid: vec3u) {
  let leafCount = gi_limits.w;
  if gid.x >= leafCount { return; }
  let index = gi_vals[gid.x];
  var leaf = GiTopNode(vec3f(1.0e30), index, vec3f(-1.0e30), 0u);
  if index < gi_limits.x && (gi_source[index].flags & ${GPU_INSTANCE_FLAGS.Active}u) != 0u {
    let instFlags = gi_source[index].flags;
    let isTrans = (instFlags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u;
    let isAlpha = (instFlags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u;
    leaf.occupied = select(select(1u, 2u, isAlpha), 4u, isTrans) |
      select(0u, 8u, (instFlags & ${GPU_INSTANCE_FLAGS.CastsShadow}u) != 0u);
    gi_instance_cwbvh[index] = gi_top_resolve_instance_root(index);
    if (gi_transform[index].shardGenerationMaskFlags[3] & 0x80000000u) != 0u ||
      gi_transform[index].shardGenerationMaskFlags[2] == 0u {
      leaf.low = vec3f(-3.0e30);
      leaf.high = vec3f(3.0e30);
    } else {
      leaf.low = gi_bounds[index * 2u].xyz;
      leaf.high = gi_bounds[index * 2u + 1u].xyz;
    }
  } else if index < gi_limits.x {
    gi_instance_cwbvh[index] = vec4u(0xffffffffu);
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

/** Refit the existing Morton order; ordinal, asset root and topology are immutable. */
export const GI_TOP_STABLE_REFIT_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
struct GiTopNode { low: vec3f, instance: u32, high: vec3f, occupied: u32 }
@group(0) @binding(0) var<storage, read> gi_bounds: array<vec4f>;
@group(0) @binding(1) var<storage, read> gi_source: array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage, read> gi_transform: array<GeometryQueryInstance>;
@group(0) @binding(3) var<storage, read_write> gi_top: array<GiTopNode>;
@group(0) @binding(4) var<uniform> gi_limits: vec4u;
${GI_TOP_LEAF_WGSL}
@compute @workgroup_size(256)
fn stable_leaves(@builtin(global_invocation_id) id: vec3u) {
  let n=gi_limits.w;
  if id.x<n { let at=n+id.x; gi_top[at]=gi_top_leaf(gi_top[at].instance); }
}
@compute @workgroup_size(128)
fn stable_small(@builtin(local_invocation_id) id: vec3u) {
  let n=gi_limits.w;
  for(var i=id.x;i<n;i+=128u){let at=n+i; gi_top[at]=gi_top_leaf(gi_top[at].instance);}
  storageBarrier();
  for(var first=n/2u;first>0u;first/=2u){
    for(var i=first+id.x;i<first*2u;i+=128u){
      let l=gi_top[i*2u]; let r=gi_top[i*2u+1u];
      gi_top[i]=GiTopNode(min(l.low,r.low),0u,max(l.high,r.high),l.occupied|r.occupied);
    }
    storageBarrier();
  }
}
`;

// Reuse the discarded radix B key scratch for the inverse leaf permutation.
// This is built lazily only for the first sparse update after a full sort.
export const GI_TOP_INVERSE_LEAF_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage,read> sorted_ordinals:array<u32>;
@group(0) @binding(1) var<storage,read_write> inverse_leaves:array<u32>;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) id:vec3u){
  if id.x<arrayLength(&sorted_ordinals){
    let ordinal=sorted_ordinals[id.x];
    inverse_leaves[ordinal]=arrayLength(&sorted_ordinals)+id.x;
  }
}
`;

// Same exact leaf evaluator, only actual changed leaves and deduplicated
// ancestors. One workgroup provides the required storage visibility per level.
export const GI_TOP_SPARSE_REFIT_WGSL = GI_TOP_STABLE_REFIT_WGSL + /* wgsl */ `
@group(0) @binding(5) var<storage,read> inverse_leaves:array<u32>;
@group(0) @binding(6) var<storage,read> dirty_ordinals:array<u32>;
var<workgroup> parents:array<u32,32>;
@compute @workgroup_size(32)
fn sparse_refit(@builtin(local_invocation_id) id:vec3u){
  let lane=id.x;
  let participating=lane<dirty_ordinals[0];
  var node=0u;
  if participating{
    let ordinal=dirty_ordinals[lane+1u];
    node=inverse_leaves[ordinal];
    gi_top[node]=gi_top_leaf(ordinal);
  }
  storageBarrier();
  for(var level=gi_limits.w;level>1u;level/=2u){
    node/=2u;
    parents[lane]=node;
    workgroupBarrier();
    var owner=participating;
    for(var prior=0u;prior<lane;prior+=1u){
      if parents[prior]==node {owner=false;}
    }
    if owner{
      let left=gi_top[node*2u];let right=gi_top[node*2u+1u];
      gi_top[node]=GiTopNode(min(left.low,right.low),0u,max(left.high,right.high),left.occupied|right.occupied);
    }
    storageBarrier();
    workgroupBarrier();
  }
}
`;
export const GI_SCENE_RAY_WGSL = /* wgsl */ `
// Direction-changing solid spawn only. rules.x high28 = prior ordinal+1,
// rules.y low4 original flags + bit4 spawn; high27 absolute prior source
// directory row address. rules.w original row/local packed identity.
// Unlike Alpha continuation this is not a lexicographic same-t floor.
const GI_RAY_SURFACE_SPAWN_BIT:u32=16u;
struct GiSceneRay {
  originNear: vec4f,
  directionFar: vec4f,
  rules: vec4u,
}

struct GiSceneHit {
  identity: vec4u,
  geometry: vec4u,
  surface: vec4f, // t, barycentric yz, actual authored winding front (0/1)
  uvUnknown: vec4f,
  work: vec4u,
  attributes: GiSceneAttributes,
}

struct GiSceneAttributes {
  color: vec4f,
  geometric: vec4f,
  normal: vec4f, // facing shading normal xyz; true outgoing ray x in old pad
  tangent: vec4f,
  uv0Footprint: vec4f,
  uv1Center: vec4f, // uv1.xy; outgoing ray yz in old pads
  uv1Footprint: vec4f,
}

// The same world ray and authored winding, independent of camera, shading normal,
// one/double-sided material acceptance or proposal direction. Consumers qualify
// the resolved attributes before reading this context.
fn gi_hit_ray_context_valid(hit: GiSceneHit) -> bool {
  let d = vec3f(hit.attributes.normal.w, hit.attributes.uv1Center.zw);
  return hit.identity.x == 1u && hit.attributes.geometric.w != 0.0 && dot(d,d) > 1.0e-20 && dot(d,d) < 1.0e20;
}
fn gi_hit_ray_outgoing(hit: GiSceneHit) -> vec3f {
  return normalize(vec3f(hit.attributes.normal.w, hit.attributes.uv1Center.zw));
}
fn gi_hit_authored_front(hit: GiSceneHit) -> bool {
  return hit.surface.w != 0.0;
}
fn gi_hit_authored_geometric_normal(hit: GiSceneHit) -> vec3f {
  return select(-hit.attributes.geometric.xyz, hit.attributes.geometric.xyz, gi_hit_authored_front(hit));
}
`;

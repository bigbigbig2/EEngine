/**
 * Layer-2 Core-8 Exact Spatial Intersection Primitives (Stage 2 / S2).
 *
 * Operates directly on S1's single unified `world_geometry_arena` + `world_instances`
 * + `world_materials` (0 scene duplication, strictly 5 storage buffers <= Core-8 limit!).
 *
 * Enforces the Three-State Transport Contract:
 *   - `TRANSPORT_STATUS_RESOLVED`    (0): exact opaque hit or valid sky escape inside domain
 *   - `TRANSPORT_STATUS_TRANSPARENT` (1): passed through transparent/transmissive geometry with spectral T
 *   - `TRANSPORT_STATUS_UNRESOLVED`  (2): traversal overflow or exited valid domain (NEVER treated as sky!)
 */

import { PreparedComputePipeline } from "../gpu/PreparedPipeline.js";
import type { ResourceAccounting } from "../gpu/ResourceAccounting.js";
import {
  assertCore8StorageBudget,
  CORE8_WORLD_ABI_WGSL,
  TRANSPORT_STATUS,
  WORLD_BVH_NODE_WORDS,
  WORLD_GEOMETRY_ARENA_HEADER_WORDS,
  WORLD_TRIANGLE_WORDS
} from "../world/Core8WorldAbi.js";
import type { GpuWorldBindings } from "../world/GpuWorld.js";

export const SPATIAL_RAY_STRIDE_BYTES = 32; // origin.xyz + t_min, dir.xyz + t_max
export const SPATIAL_HIT_RESULT_STRIDE_BYTES = 64; // status, t, instance_id, tri_id, bary.xy, pad.xy, transmittance.rgb + pad, hit_normal.xyz + pad
export const SPATIAL_OCCLUSION_RESULT_STRIDE_BYTES = 32; // status, blocking_t, pad, pad, visibility.rgb + pad

export interface ArenaTriangleInput {
  readonly v0: readonly [number, number, number];
  readonly v1: readonly [number, number, number];
  readonly v2: readonly [number, number, number];
  readonly instanceId: number;
  readonly triId: number;
  readonly materialSlot: number;
  readonly flags: number;
}

export interface PackedCore8GeometryArena {
  readonly words: Uint32Array;
  readonly bvhRootNode: number;
  readonly bvhNodeCount: number;
  readonly triangleCount: number;
  readonly domainMin: readonly [number, number, number];
  readonly domainMax: readonly [number, number, number];
}

interface BuildTri {
  readonly src: ArenaTriangleInput;
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
}

interface FlatBvhNode {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  leftOrFirst: number;
  rightOrCount: number; // high bit 0x80000000 => leaf with (rightOrCount & 0x7fffffff) triangles
}

const LEAF_FLAG = 0x80000000;

/**
 * Pack triangle geometry + flat BVH-2 directly into ONE Core-8 `world_geometry_arena` buffer.
 * Zero secondary mirrors, zero redundant copyBufferToBuffer passes.
 */
export function packCore8GeometryArena(triangles: readonly ArenaTriangleInput[]): PackedCore8GeometryArena {
  if (triangles.length === 0) {
    const empty = new Uint32Array(WORLD_GEOMETRY_ARENA_HEADER_WORDS);
    return {
      words: empty,
      bvhRootNode: 0,
      bvhNodeCount: 0,
      triangleCount: 0,
      domainMin: [0, 0, 0],
      domainMax: [0, 0, 0]
    };
  }

  const items: BuildTri[] = triangles.map((t) => {
    const minX = Math.min(t.v0[0], t.v1[0], t.v2[0]);
    const minY = Math.min(t.v0[1], t.v1[1], t.v2[1]);
    const minZ = Math.min(t.v0[2], t.v1[2], t.v2[2]);
    const maxX = Math.max(t.v0[0], t.v1[0], t.v2[0]);
    const maxY = Math.max(t.v0[1], t.v1[1], t.v2[1]);
    const maxZ = Math.max(t.v0[2], t.v1[2], t.v2[2]);
    return {
      src: t,
      minX,
      minY,
      minZ,
      maxX,
      maxY,
      maxZ,
      cx: (minX + maxX) * 0.5,
      cy: (minY + maxY) * 0.5,
      cz: (minZ + maxZ) * 0.5
    };
  });

  const nodes: FlatBvhNode[] = [];
  const ordered: BuildTri[] = [];

  const buildNode = (list: BuildTri[]): number => {
    const nodeIdx = nodes.length;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const tri of list) {
      if (tri.minX < minX) minX = tri.minX;
      if (tri.minY < minY) minY = tri.minY;
      if (tri.minZ < minZ) minZ = tri.minZ;
      if (tri.maxX > maxX) maxX = tri.maxX;
      if (tri.maxY > maxY) maxY = tri.maxY;
      if (tri.maxZ > maxZ) maxZ = tri.maxZ;
    }
    const pad = 1e-4;
    const node: FlatBvhNode = {
      minX: minX - pad,
      minY: minY - pad,
      minZ: minZ - pad,
      maxX: maxX + pad,
      maxY: maxY + pad,
      maxZ: maxZ + pad,
      leftOrFirst: 0,
      rightOrCount: 0
    };
    nodes.push(node);

    if (list.length <= 2) {
      node.leftOrFirst = ordered.length;
      node.rightOrCount = (LEAF_FLAG | list.length) >>> 0;
      for (const tri of list) {
        ordered.push(tri);
      }
      return nodeIdx;
    }

    const ex = maxX - minX;
    const ey = maxY - minY;
    const ez = maxZ - minZ;
    const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
    list.sort((a, b) => (axis === 0 ? a.cx - b.cx : axis === 1 ? a.cy - b.cy : a.cz - b.cz));
    const mid = list.length >> 1;
    const leftIdx = buildNode(list.slice(0, mid));
    const rightIdx = buildNode(list.slice(mid));
    node.leftOrFirst = leftIdx;
    node.rightOrCount = rightIdx;
    return nodeIdx;
  };

  buildNode(items);

  const nodeBaseWord = WORLD_GEOMETRY_ARENA_HEADER_WORDS;
  const triBaseWord = nodeBaseWord + nodes.length * WORLD_BVH_NODE_WORDS;
  const totalWords = triBaseWord + ordered.length * WORLD_TRIANGLE_WORDS;
  const words = new Uint32Array(totalWords);
  const view = new DataView(words.buffer);

  // Arena Header
  view.setUint32(0, nodeBaseWord >>> 0, true);
  view.setUint32(4, nodes.length >>> 0, true);
  view.setUint32(8, triBaseWord >>> 0, true);
  view.setUint32(12, ordered.length >>> 0, true);

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    const off = (nodeBaseWord + i * WORLD_BVH_NODE_WORDS) * 4;
    view.setFloat32(off + 0, n.minX, true);
    view.setFloat32(off + 4, n.minY, true);
    view.setFloat32(off + 8, n.minZ, true);
    view.setUint32(off + 12, n.leftOrFirst >>> 0, true);
    view.setFloat32(off + 16, n.maxX, true);
    view.setFloat32(off + 20, n.maxY, true);
    view.setFloat32(off + 24, n.maxZ, true);
    view.setUint32(off + 28, n.rightOrCount >>> 0, true);
  }

  for (let i = 0; i < ordered.length; i++) {
    const t = ordered[i]!.src;
    const e1x = t.v1[0] - t.v0[0];
    const e1y = t.v1[1] - t.v0[1];
    const e1z = t.v1[2] - t.v0[2];
    const e2x = t.v2[0] - t.v0[0];
    const e2y = t.v2[1] - t.v0[1];
    const e2z = t.v2[2] - t.v0[2];
    const off = (triBaseWord + i * WORLD_TRIANGLE_WORDS) * 4;
    // vec4f 0: v0.xyz, instanceId
    view.setFloat32(off + 0, t.v0[0], true);
    view.setFloat32(off + 4, t.v0[1], true);
    view.setFloat32(off + 8, t.v0[2], true);
    view.setUint32(off + 12, t.instanceId >>> 0, true);
    // vec4f 1: e1.xyz, triId
    view.setFloat32(off + 16, e1x, true);
    view.setFloat32(off + 20, e1y, true);
    view.setFloat32(off + 24, e1z, true);
    view.setUint32(off + 28, t.triId >>> 0, true);
    // vec4f 2: e2.xyz, materialSlot
    view.setFloat32(off + 32, e2x, true);
    view.setFloat32(off + 36, e2y, true);
    view.setFloat32(off + 40, e2z, true);
    view.setUint32(off + 44, t.materialSlot >>> 0, true);
    // vec4f 3: flags, pad, pad, pad
    view.setUint32(off + 48, t.flags >>> 0, true);
    view.setUint32(off + 52, 0, true);
    view.setUint32(off + 56, 0, true);
    view.setUint32(off + 60, 0, true);
  }

  const root = nodes[0]!;
  return {
    words,
    bvhRootNode: 0,
    bvhNodeCount: nodes.length,
    triangleCount: ordered.length,
    domainMin: [root.minX, root.minY, root.minZ],
    domainMax: [root.maxX, root.maxY, root.maxZ]
  };
}

const SPATIAL_QUERY_COMMON_WGSL = /* wgsl */ `
${CORE8_WORLD_ABI_WGSL}

struct SpatialRay {
  origin_tmin: vec4f,
  dir_tmax: vec4f,
}

struct SpatialHitResult {
  status_ids: vec4u,      // x = status, y = hit_found (0|1), z = instance_id, w = tri_id
  t_bary_pad: vec4f,      // x = hit_t, y = bary_u, z = bary_v, w = transparent_hits
  transmittance_pad: vec4f,
  geo_normal_pad: vec4f,
}

struct SpatialOcclusionResult {
  status_and_flags: vec4u, // x = status, y = occluded (0|1), z = transparent_hits, w = steps
  visibility_and_t: vec4f, // xyz = spectral visibility [0,1], w = blocking_t
}

struct QueryDispatchParams {
  ray_count: u32,
  flags: u32,
  pad0: u32,
  pad1: u32,
}

fn intersect_aabb(
  origin: vec3f,
  inv_dir: vec3f,
  bmin: vec3f,
  bmax: vec3f,
  t_min: f32,
  t_max: f32
) -> f32 {
  let t0 = (bmin - origin) * inv_dir;
  let t1 = (bmax - origin) * inv_dir;
  let tsmall = min(t0, t1);
  let tbig = max(t0, t1);
  let enter = max(max(tsmall.x, tsmall.y), max(tsmall.z, t_min));
  let exit_t = min(min(tbig.x, tbig.y), min(tbig.z, t_max));
  return select(-1.0, enter, exit_t >= enter);
}

fn ray_exits_domain(origin: vec3f, dir: vec3f, t_max: f32, dmin: vec3f, dmax: vec3f) -> bool {
  let end_p = origin + dir * t_max;
  let o_out = any(origin < dmin) || any(origin > dmax);
  let e_out = any(end_p < dmin) || any(end_p > dmax);
  return o_out && e_out;
}
`;

const CLOSEST_HIT_WGSL = /* wgsl */ `
${SPATIAL_QUERY_COMMON_WGSL}

// Core-8 compliant: 2 uniforms + 5 storage buffers (<= 8 hard cap).
@group(0) @binding(0) var<uniform> world_hdr: WorldHeader;
@group(0) @binding(1) var<uniform> dispatch_params: QueryDispatchParams;
@group(0) @binding(2) var<storage, read> world_instances: array<WorldInstanceRecord>;
@group(0) @binding(3) var<storage, read> world_materials: array<WorldMaterialRecord>;
@group(0) @binding(4) var<storage, read> geometry_arena: array<u32>;
@group(0) @binding(5) var<storage, read> rays: array<SpatialRay>;
@group(0) @binding(6) var<storage, read_write> results: array<SpatialHitResult>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let ray_idx = gid.x;
  if (ray_idx >= dispatch_params.ray_count) {
    return;
  }

  let ray = rays[ray_idx];
  let origin = ray.origin_tmin.xyz;
  let t_min = max(ray.origin_tmin.w, 1e-5);
  let dir = normalize(ray.dir_tmax.xyz);
  var best_t = ray.dir_tmax.w;
  let inv_dir = vec3f(
    select(1.0 / dir.x, 1e20, abs(dir.x) < 1e-8),
    select(1.0 / dir.y, 1e20, abs(dir.y) < 1e-8),
    select(1.0 / dir.z, 1e20, abs(dir.z) < 1e-8)
  );

  let node_base = geometry_arena[0u];
  let node_count = geometry_arena[1u];
  let tri_base = geometry_arena[2u];

  if (node_count == 0u) {
    results[ray_idx] = SpatialHitResult(
      vec4u(TRANSPORT_STATUS_UNRESOLVED, 0u, 0xffffffffu, 0xffffffffu),
      vec4f(best_t, 0.0, 0.0, 0.0),
      vec4f(1.0, 1.0, 1.0, 0.0),
      vec4f(0.0, 1.0, 0.0, 0.0)
    );
    return;
  }

  var stack: array<u32, 24>;
  var sp: u32 = 0u;
  stack[0u] = world_hdr.bvh_root_node;
  sp = 1u;

  var hit_found = 0u;
  var hit_inst = 0xffffffffu;
  var hit_tri = 0xffffffffu;
  var hit_u = 0.0;
  var hit_v = 0.0;
  var hit_normal = vec3f(0.0, 1.0, 0.0);
  var transmittance = vec3f(1.0);
  var trans_hits: u32 = 0u;
  var overflowed = false;

  while (sp > 0u) {
    sp = sp - 1u;
    let node_idx = stack[sp];
    let n_off = node_base + node_idx * ${WORLD_BVH_NODE_WORDS}u;
    let bmin = vec3f(
      bitcast<f32>(geometry_arena[n_off + 0u]),
      bitcast<f32>(geometry_arena[n_off + 1u]),
      bitcast<f32>(geometry_arena[n_off + 2u])
    );
    let left_or_first = geometry_arena[n_off + 3u];
    let bmax = vec3f(
      bitcast<f32>(geometry_arena[n_off + 4u]),
      bitcast<f32>(geometry_arena[n_off + 5u]),
      bitcast<f32>(geometry_arena[n_off + 6u])
    );
    let right_or_count = geometry_arena[n_off + 7u];

    if (intersect_aabb(origin, inv_dir, bmin, bmax, t_min, best_t) < 0.0) {
      continue;
    }

    if ((right_or_count & 0x80000000u) != 0u) {
      let count = right_or_count & 0x7fffffffu;
      // Pass 1: tighten closest opaque hit inside this leaf first so behind-opaque veils cannot leak.
      for (var i = 0u; i < count; i = i + 1u) {
        let t_off = tri_base + (left_or_first + i) * ${WORLD_TRIANGLE_WORDS}u;
        let v0 = vec3f(
          bitcast<f32>(geometry_arena[t_off + 0u]),
          bitcast<f32>(geometry_arena[t_off + 1u]),
          bitcast<f32>(geometry_arena[t_off + 2u])
        );
        let inst_id = geometry_arena[t_off + 3u];
        let e1 = vec3f(
          bitcast<f32>(geometry_arena[t_off + 4u]),
          bitcast<f32>(geometry_arena[t_off + 5u]),
          bitcast<f32>(geometry_arena[t_off + 6u])
        );
        let tri_id = geometry_arena[t_off + 7u];
        let e2 = vec3f(
          bitcast<f32>(geometry_arena[t_off + 8u]),
          bitcast<f32>(geometry_arena[t_off + 9u]),
          bitcast<f32>(geometry_arena[t_off + 10u])
        );
        let mat_slot = geometry_arena[t_off + 11u];

        let pvec = cross(dir, e2);
        let det = dot(e1, pvec);
        if (abs(det) < 1e-8) {
          continue;
        }
        let inv_det = 1.0 / det;
        let tvec = origin - v0;
        let u = dot(tvec, pvec) * inv_det;
        if (u < 0.0 || u > 1.0) {
          continue;
        }
        let qvec = cross(tvec, e1);
        let v = dot(dir, qvec) * inv_det;
        if (v < 0.0 || u + v > 1.0) {
          continue;
        }
        let t = dot(e2, qvec) * inv_det;
        if (t < t_min || t >= best_t) {
          continue;
        }

        let safe_slot = min(mat_slot, max(world_hdr.material_count, 1u) - 1u);
        let mat = world_materials[safe_slot];
        let mflags = world_material_flags(mat);
        let opacity = clamp(mat.base_color_opacity.w, 0.0, 1.0);
        if ((mflags & WORLD_MATERIAL_FLAG_ALPHA_MASKED) != 0u && opacity < mat.spec_color_cutoff.w) {
          continue;
        }
        if ((mflags & WORLD_MATERIAL_FLAG_ALPHA_BLENDED) != 0u && opacity < 0.999) {
          continue;
        }

        best_t = t;
        hit_found = 1u;
        hit_inst = inst_id;
        hit_tri = tri_id;
        hit_u = u;
        hit_v = v;
        let gn = cross(e1, e2);
        let gn_len = length(gn);
        hit_normal = select(vec3f(0.0, 1.0, 0.0), gn / gn_len, gn_len > 1e-8);
      }

      // Pass 2: accumulate spectral transmittance for alpha-blended triangles strictly in front of best_t.
      for (var i = 0u; i < count; i = i + 1u) {
        let t_off = tri_base + (left_or_first + i) * ${WORLD_TRIANGLE_WORDS}u;
        let mat_slot = geometry_arena[t_off + 11u];
        let safe_slot = min(mat_slot, max(world_hdr.material_count, 1u) - 1u);
        let mat = world_materials[safe_slot];
        let mflags = world_material_flags(mat);
        let opacity = clamp(mat.base_color_opacity.w, 0.0, 1.0);
        if ((mflags & WORLD_MATERIAL_FLAG_ALPHA_BLENDED) == 0u || opacity >= 0.999) {
          continue;
        }
        let v0 = vec3f(
          bitcast<f32>(geometry_arena[t_off + 0u]),
          bitcast<f32>(geometry_arena[t_off + 1u]),
          bitcast<f32>(geometry_arena[t_off + 2u])
        );
        let e1 = vec3f(
          bitcast<f32>(geometry_arena[t_off + 4u]),
          bitcast<f32>(geometry_arena[t_off + 5u]),
          bitcast<f32>(geometry_arena[t_off + 6u])
        );
        let e2 = vec3f(
          bitcast<f32>(geometry_arena[t_off + 8u]),
          bitcast<f32>(geometry_arena[t_off + 9u]),
          bitcast<f32>(geometry_arena[t_off + 10u])
        );
        let pvec = cross(dir, e2);
        let det = dot(e1, pvec);
        if (abs(det) < 1e-8) {
          continue;
        }
        let inv_det = 1.0 / det;
        let tvec = origin - v0;
        let u = dot(tvec, pvec) * inv_det;
        if (u < 0.0 || u > 1.0) {
          continue;
        }
        let qvec = cross(tvec, e1);
        let v = dot(dir, qvec) * inv_det;
        if (v < 0.0 || u + v > 1.0) {
          continue;
        }
        let t = dot(e2, qvec) * inv_det;
        if (t >= t_min && t < best_t) {
          let tint = mix(vec3f(1.0), clamp(mat.base_color_opacity.rgb, vec3f(0.0), vec3f(1.0)), opacity);
          transmittance = transmittance * tint * (1.0 - opacity);
          trans_hits = trans_hits + 1u;
        }
      }
    } else {
      let l_off = node_base + left_or_first * ${WORLD_BVH_NODE_WORDS}u;
      let l_min = vec3f(
        bitcast<f32>(geometry_arena[l_off + 0u]),
        bitcast<f32>(geometry_arena[l_off + 1u]),
        bitcast<f32>(geometry_arena[l_off + 2u])
      );
      let l_max = vec3f(
        bitcast<f32>(geometry_arena[l_off + 4u]),
        bitcast<f32>(geometry_arena[l_off + 5u]),
        bitcast<f32>(geometry_arena[l_off + 6u])
      );
      let r_off = node_base + right_or_count * ${WORLD_BVH_NODE_WORDS}u;
      let r_min = vec3f(
        bitcast<f32>(geometry_arena[r_off + 0u]),
        bitcast<f32>(geometry_arena[r_off + 1u]),
        bitcast<f32>(geometry_arena[r_off + 2u])
      );
      let r_max = vec3f(
        bitcast<f32>(geometry_arena[r_off + 4u]),
        bitcast<f32>(geometry_arena[r_off + 5u]),
        bitcast<f32>(geometry_arena[r_off + 6u])
      );
      let t_l = intersect_aabb(origin, inv_dir, l_min, l_max, t_min, best_t);
      let t_r = intersect_aabb(origin, inv_dir, r_min, r_max, t_min, best_t);
      if (t_l >= 0.0 && t_r >= 0.0) {
        if (sp + 2u > 24u) {
          overflowed = true;
          continue;
        }
        // Push farther child first so nearer child is traversed first.
        if (t_l <= t_r) {
          stack[sp] = right_or_count;
          stack[sp + 1u] = left_or_first;
        } else {
          stack[sp] = left_or_first;
          stack[sp + 1u] = right_or_count;
        }
        sp = sp + 2u;
      } else if (t_l >= 0.0) {
        if (sp + 1u > 24u) {
          overflowed = true;
          continue;
        }
        stack[sp] = left_or_first;
        sp = sp + 1u;
      } else if (t_r >= 0.0) {
        if (sp + 1u > 24u) {
          overflowed = true;
          continue;
        }
        stack[sp] = right_or_count;
        sp = sp + 1u;
      }
    }
  }

  var status = TRANSPORT_STATUS_RESOLVED;
  if (overflowed || (hit_found == 0u && (dispatch_params.flags & 1u) != 0u &&
      ray_exits_domain(origin, dir, best_t, world_hdr.domain_min.xyz, world_hdr.domain_max.xyz))) {
    status = TRANSPORT_STATUS_UNRESOLVED;
  } else if (trans_hits > 0u) {
    status = TRANSPORT_STATUS_TRANSPARENT;
  }

  results[ray_idx] = SpatialHitResult(
    vec4u(status, hit_found, hit_inst, hit_tri),
    vec4f(best_t, hit_u, hit_v, f32(trans_hits)),
    vec4f(transmittance, 0.0),
    vec4f(hit_normal, 0.0)
  );
}
`;

const ANY_HIT_OCCLUSION_WGSL = /* wgsl */ `
${SPATIAL_QUERY_COMMON_WGSL}

// Core-8 compliant: 2 uniforms + 5 storage buffers (<= 8 hard cap).
@group(0) @binding(0) var<uniform> world_hdr: WorldHeader;
@group(0) @binding(1) var<uniform> dispatch_params: QueryDispatchParams;
@group(0) @binding(2) var<storage, read> world_instances: array<WorldInstanceRecord>;
@group(0) @binding(3) var<storage, read> world_materials: array<WorldMaterialRecord>;
@group(0) @binding(4) var<storage, read> geometry_arena: array<u32>;
@group(0) @binding(5) var<storage, read> rays: array<SpatialRay>;
@group(0) @binding(6) var<storage, read_write> results: array<SpatialOcclusionResult>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let ray_idx = gid.x;
  if (ray_idx >= dispatch_params.ray_count) {
    return;
  }

  let ray = rays[ray_idx];
  let origin = ray.origin_tmin.xyz;
  let t_min = max(ray.origin_tmin.w, 1e-5);
  let dir = normalize(ray.dir_tmax.xyz);
  let t_max = ray.dir_tmax.w;
  let inv_dir = vec3f(
    select(1.0 / dir.x, 1e20, abs(dir.x) < 1e-8),
    select(1.0 / dir.y, 1e20, abs(dir.y) < 1e-8),
    select(1.0 / dir.z, 1e20, abs(dir.z) < 1e-8)
  );

  let node_base = geometry_arena[0u];
  let node_count = geometry_arena[1u];
  let tri_base = geometry_arena[2u];
  if (node_count == 0u) {
    results[ray_idx] = SpatialOcclusionResult(
      vec4u(TRANSPORT_STATUS_UNRESOLVED, 0u, 0u, 0u),
      vec4f(1.0, 1.0, 1.0, t_max)
    );
    return;
  }

  var stack: array<u32, 24>;
  var sp: u32 = 1u;
  stack[0u] = world_hdr.bvh_root_node;

  var visibility = vec3f(1.0);
  var blocking_t = t_max;
  var occluded = 0u;
  var trans_hits = 0u;
  var steps = 0u;
  var overflowed = false;

  while (sp > 0u) {
    sp = sp - 1u;
    steps = steps + 1u;
    let node_idx = stack[sp];
    let n_off = node_base + node_idx * ${WORLD_BVH_NODE_WORDS}u;
    let bmin = vec3f(
      bitcast<f32>(geometry_arena[n_off + 0u]),
      bitcast<f32>(geometry_arena[n_off + 1u]),
      bitcast<f32>(geometry_arena[n_off + 2u])
    );
    let left_or_first = geometry_arena[n_off + 3u];
    let bmax = vec3f(
      bitcast<f32>(geometry_arena[n_off + 4u]),
      bitcast<f32>(geometry_arena[n_off + 5u]),
      bitcast<f32>(geometry_arena[n_off + 6u])
    );
    let right_or_count = geometry_arena[n_off + 7u];

    if (intersect_aabb(origin, inv_dir, bmin, bmax, t_min, t_max) < 0.0) {
      continue;
    }

    if ((right_or_count & 0x80000000u) != 0u) {
      let count = right_or_count & 0x7fffffffu;
      for (var i = 0u; i < count; i = i + 1u) {
        let t_off = tri_base + (left_or_first + i) * ${WORLD_TRIANGLE_WORDS}u;
        let v0 = vec3f(
          bitcast<f32>(geometry_arena[t_off + 0u]),
          bitcast<f32>(geometry_arena[t_off + 1u]),
          bitcast<f32>(geometry_arena[t_off + 2u])
        );
        let e1 = vec3f(
          bitcast<f32>(geometry_arena[t_off + 4u]),
          bitcast<f32>(geometry_arena[t_off + 5u]),
          bitcast<f32>(geometry_arena[t_off + 6u])
        );
        let e2 = vec3f(
          bitcast<f32>(geometry_arena[t_off + 8u]),
          bitcast<f32>(geometry_arena[t_off + 9u]),
          bitcast<f32>(geometry_arena[t_off + 10u])
        );
        let mat_slot = geometry_arena[t_off + 11u];

        let pvec = cross(dir, e2);
        let det = dot(e1, pvec);
        if (abs(det) < 1e-8) {
          continue;
        }
        let inv_det = 1.0 / det;
        let tvec = origin - v0;
        let u = dot(tvec, pvec) * inv_det;
        if (u < 0.0 || u > 1.0) {
          continue;
        }
        let qvec = cross(tvec, e1);
        let v = dot(dir, qvec) * inv_det;
        if (v < 0.0 || u + v > 1.0) {
          continue;
        }
        let t = dot(e2, qvec) * inv_det;
        if (t < t_min || t >= t_max) {
          continue;
        }

        let safe_slot = min(mat_slot, max(world_hdr.material_count, 1u) - 1u);
        let mat = world_materials[safe_slot];
        let mflags = world_material_flags(mat);
        let opacity = clamp(mat.base_color_opacity.w, 0.0, 1.0);
        if ((mflags & WORLD_MATERIAL_FLAG_ALPHA_MASKED) != 0u && opacity < mat.spec_color_cutoff.w) {
          continue;
        }
        if ((mflags & WORLD_MATERIAL_FLAG_HAS_TRANSMISSION) != 0u && mat.coat_rough_ior_trans.z > 1e-4) {
          let trans_col = clamp(mat.trans_color_sss_weight.rgb, vec3f(0.0), vec3f(1.0));
          visibility = visibility * mix(vec3f(0.0), trans_col, mat.coat_rough_ior_trans.z);
          trans_hits = trans_hits + 1u;
          blocking_t = min(blocking_t, t);
          continue;
        }
        if ((mflags & WORLD_MATERIAL_FLAG_ALPHA_BLENDED) != 0u && opacity < 0.999) {
          visibility = visibility * (1.0 - opacity);
          trans_hits = trans_hits + 1u;
          blocking_t = min(blocking_t, t);
          continue;
        }

        // Solid opaque blocker: exact early exit.
        visibility = vec3f(0.0);
        occluded = 1u;
        blocking_t = min(blocking_t, t);
        sp = 0u;
        break;
      }
    } else {
      if (sp + 2u > 24u) {
        overflowed = true;
        continue;
      }
      stack[sp] = right_or_count;
      stack[sp + 1u] = left_or_first;
      sp = sp + 2u;
    }
  }

  var status = TRANSPORT_STATUS_RESOLVED;
  if (overflowed) {
    status = TRANSPORT_STATUS_UNRESOLVED;
  } else if (occluded == 0u && trans_hits > 0u) {
    status = TRANSPORT_STATUS_TRANSPARENT;
  }

  results[ray_idx] = SpatialOcclusionResult(
    vec4u(status, occluded, trans_hits, steps),
    vec4f(visibility, blocking_t)
  );
}
`;

export class SpatialQueryPrimitives {
  private readonly device: GPUDevice;
  private readonly accounting?: ResourceAccounting;
  private readonly layout: GPUBindGroupLayout;
  private readonly closestHitPipeline: PreparedComputePipeline;
  private readonly anyHitPipeline: PreparedComputePipeline;
  private readonly paramsBuffer: GPUBuffer;
  private readonly paramsWords = new Uint32Array(4);
  private readonly maxDispatchesPerSubmit = 32;
  private nextDispatchSlot = 0;
  private destroyed = false;

  readonly storageBufferCount = 5;

  constructor(device: GPUDevice, accounting?: ResourceAccounting) {
    this.device = device;
    this.accounting = accounting;
    assertCore8StorageBudget("SpatialQueryPrimitives", this.storageBufferCount);

    this.layout = device.createBindGroupLayout({
      label: "SpatialQueryPrimitives/bgl",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 16 }
        },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
    this.closestHitPipeline = new PreparedComputePipeline(device, {
      label: "SpatialQueryPrimitives/closest-hit",
      layout: pipelineLayout,
      compute: {
        module: device.createShaderModule({ label: "SpatialQueryPrimitives/closest-hit-wgsl", code: CLOSEST_HIT_WGSL }),
        entryPoint: "main"
      }
    });
    this.anyHitPipeline = new PreparedComputePipeline(device, {
      label: "SpatialQueryPrimitives/any-hit-occlusion",
      layout: pipelineLayout,
      compute: {
        module: device.createShaderModule({ label: "SpatialQueryPrimitives/any-hit-wgsl", code: ANY_HIT_OCCLUSION_WGSL }),
        entryPoint: "main"
      }
    });
    this.paramsBuffer = device.createBuffer({
      label: "SpatialQueryPrimitives/params-ring",
      size: this.maxDispatchesPerSubmit * 256,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.accounting?.trackBuffer(this.paramsBuffer, "SpatialQueryPrimitives", "resident");
  }

  async prepare(): Promise<void> {
    await Promise.all([this.closestHitPipeline.prepare(), this.anyHitPipeline.prepare()]);
  }

  private writeDispatchParamsSlot(rayCount: number, flags: number): number {
    const slot = this.nextDispatchSlot % this.maxDispatchesPerSubmit;
    this.nextDispatchSlot = (this.nextDispatchSlot + 1) % this.maxDispatchesPerSubmit;
    const byteOffset = slot * 256;
    this.paramsWords[0] = rayCount >>> 0;
    this.paramsWords[1] = flags >>> 0;
    this.device.queue.writeBuffer(this.paramsBuffer, byteOffset, this.paramsWords);
    return byteOffset;
  }

  encodeClosestHit(
    encoder: GPUCommandEncoder,
    world: GpuWorldBindings,
    raysBuffer: GPUBuffer,
    resultsBuffer: GPUBuffer,
    rayCount: number,
    enforceDomainCheck = false
  ): void {
    if (this.destroyed) {
      throw new Error("SpatialQueryPrimitives has been destroyed");
    }
    if (rayCount <= 0) {
      return;
    }
    const dynamicOffset = this.writeDispatchParamsSlot(rayCount, enforceDomainCheck ? 1 : 0);

    const group = this.device.createBindGroup({
      label: "SpatialQueryPrimitives/closest-hit-bg",
      layout: this.layout,
      entries: [
        { binding: 0, resource: { buffer: world.headerBuffer } },
        { binding: 1, resource: { buffer: this.paramsBuffer, offset: 0, size: 16 } },
        { binding: 2, resource: { buffer: world.instanceBuffer } },
        { binding: 3, resource: { buffer: world.materialBuffer } },
        { binding: 4, resource: { buffer: world.geometryArenaBuffer } },
        { binding: 5, resource: { buffer: raysBuffer } },
        { binding: 6, resource: { buffer: resultsBuffer } }
      ]
    });
    const pass = encoder.beginComputePass({ label: "SpatialQuery/ClosestHit" });
    pass.setPipeline(this.closestHitPipeline.requirePrepared());
    pass.setBindGroup(0, group, [dynamicOffset]);
    pass.dispatchWorkgroups(Math.ceil(rayCount / 64));
    pass.end();
  }

  encodeAnyHitOcclusion(
    encoder: GPUCommandEncoder,
    world: GpuWorldBindings,
    raysBuffer: GPUBuffer,
    resultsBuffer: GPUBuffer,
    rayCount: number
  ): void {
    if (this.destroyed) {
      throw new Error("SpatialQueryPrimitives has been destroyed");
    }
    if (rayCount <= 0) {
      return;
    }
    const dynamicOffset = this.writeDispatchParamsSlot(rayCount, 0);

    const group = this.device.createBindGroup({
      label: "SpatialQueryPrimitives/any-hit-bg",
      layout: this.layout,
      entries: [
        { binding: 0, resource: { buffer: world.headerBuffer } },
        { binding: 1, resource: { buffer: this.paramsBuffer, offset: 0, size: 16 } },
        { binding: 2, resource: { buffer: world.instanceBuffer } },
        { binding: 3, resource: { buffer: world.materialBuffer } },
        { binding: 4, resource: { buffer: world.geometryArenaBuffer } },
        { binding: 5, resource: { buffer: raysBuffer } },
        { binding: 6, resource: { buffer: resultsBuffer } }
      ]
    });
    const pass = encoder.beginComputePass({ label: "SpatialQuery/AnyHitOcclusion" });
    pass.setPipeline(this.anyHitPipeline.requirePrepared());
    pass.setBindGroup(0, group, [dynamicOffset]);
    pass.dispatchWorkgroups(Math.ceil(rayCount / 64));
    pass.end();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.accounting?.destroyedPhysical(this.paramsBuffer);
    this.paramsBuffer.destroy();
  }
}

export { TRANSPORT_STATUS };

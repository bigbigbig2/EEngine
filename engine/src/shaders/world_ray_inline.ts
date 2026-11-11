/* Altered WGSL adaptation of RadeonRays
 * c8890b96b1f976bedd2cd280cc170dff5d655e0a,
 * rr/src/core/src/dx/kernels/{top_level_intersector,intersector_common}.hlsl:
 * near-first child-pair traversal with LDS hot stack and storage spill.
 * Slabs use explicit zero-direction handling; scene traversal uses a checked explicit stack.
 *
 * Copyright (c) 2021 Advanced Micro Devices, Inc. All rights reserved.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */
import { worldRaySourceWgsl } from "./world_ray_geometry.js";
import { WORLD_RAY_INTERSECTION_WGSL } from "./world_ray_intersection.js";
import { WORLD_RAY_ABI, WORLD_RAY_ABI_WGSL } from "../render/rayquery/WorldRayAbi.js";

/** One invocation owns a complete ray and its checked stack. The caller can
 * issue successive queries inside a Surfel's sequential guiding sample loop.
 * Metadata and AS pages are immutable scene publications, never visible lists. */
export function worldRayInlineWgsl(coverage = false, workgroupLanes = 0): string {
  if (workgroupLanes !== 0 && workgroupLanes !== 32) {
    throw new RangeError("Inline WorldRay hot stack requires the explicit 32-lane integration workgroup");
  }
  return /* wgsl */ `
${WORLD_RAY_ABI_WGSL}
@group(0) @binding(0) var<storage, read> world_ray_as: array<u32>;
@group(0) @binding(1) var<storage, read> world_ray_top: array<u32>;
@group(0) @binding(2) var<storage, read> world_ray_directory: array<u32>;
@group(0) @binding(3) var<storage, read_write> world_ray_stack: array<u32>;
@group(0) @binding(6) var<storage, read> world_ray_coverage: array<u32>;
var<private> world_ray_metadata_base: u32;
var<private> world_ray_lane: u32;
var<private> world_ray_depth: u32;
var<private> world_ray_nodes_visited: u32;
var<private> world_ray_triangles_tested: u32;
var<private> world_ray_material_valid: bool;
${workgroupLanes === 0 ? "" : "var<workgroup> world_ray_hot_stack: array<u32, 512>;"}
fn world_ray_metadata(word: u32) -> u32 {
  return world_ray_directory[world_ray_metadata_base + word];
}
${worldRaySourceWgsl(true)}
${WORLD_RAY_INTERSECTION_WGSL}
fn world_ray_push(value: u32) -> bool {
  let at = world_ray_depth * (arrayLength(&world_ray_stack) / 136u) + world_ray_lane;
  if (world_ray_depth >= 136u || at >= arrayLength(&world_ray_stack)) {
    return false;
  }
  ${
    workgroupLanes === 0
      ? "world_ray_stack[at] = value;"
      : `if (world_ray_depth < 16u) {
    world_ray_hot_stack[world_ray_depth * 32u + world_ray_lane % 32u] = value;
  } else { world_ray_stack[at] = value; }`
  }
  world_ray_depth++;
  return true;
}
fn world_ray_pop() -> u32 {
  if (world_ray_depth == 0u) {
    return 0xffffffffu;
  }
  world_ray_depth--;
  ${
    workgroupLanes === 0
      ? ""
      : `if (world_ray_depth < 16u) {
    return world_ray_hot_stack[world_ray_depth * 32u + world_ray_lane % 32u];
  }`
  }
  return world_ray_stack[world_ray_depth * (arrayLength(&world_ray_stack) / 136u) + world_ray_lane];
}
fn world_ray_word(top: bool, word: u32) -> u32 {
  if (top) {
    return world_ray_top[word];
  }
  return world_ray_as[word];
}
fn world_ray_bounds(top: bool, word: u32) -> mat2x3f {
  return mat2x3f(bitcast<vec3f>(vec3u(world_ray_word(top, word), world_ray_word(top, word + 1u),
                                      world_ray_word(top, word + 2u))),
                 bitcast<vec3f>(vec3u(world_ray_word(top, word + 4u), world_ray_word(top, word + 5u),
                                      world_ray_word(top, word + 6u))));
}
fn world_ray_finite(value: vec3f) -> bool {
  return all((bitcast<vec3u>(value) & vec3u(0x7f800000u)) != vec3u(0x7f800000u));
}
fn world_ray_select_geometry(descriptor: u32) {
  let at = world_ray_directory[2] + descriptor * 24u;
  geometry = GeometrySettings(
      world_ray_directory[at], world_ray_directory[at + 1u], world_ray_directory[at + 2u],
      world_ray_directory[at + 3u], world_ray_directory[at + 4u], world_ray_directory[at + 5u],
      world_ray_directory[at + 6u], world_ray_directory[at + 7u], world_ray_directory[at + 8u],
      world_ray_directory[at + 9u], world_ray_directory[at + 10u], world_ray_directory[at + 11u],
      world_ray_directory[at + 12u], world_ray_directory[at + 13u], world_ray_directory[at + 14u],
      world_ray_directory[at + 15u]);
  world_ray_metadata_base = world_ray_directory[at + 22u];
}
fn world_ray_intersection_triangle(descriptor: u32, index: u32) -> QueryTriangle {
  let at = world_ray_directory[2] + descriptor * 24u;
  let begin = world_ray_directory[at + 19u] + index * 12u;
  var triangle: QueryTriangle;
  if (index >= world_ray_directory[at + 5u] || begin + 12u > arrayLength(&world_ray_as)) {
    return triangle;
  }
  triangle.valid = world_ray_as[begin + 3u] != 0u;
  triangle.primitive = world_ray_as[begin + 3u] - 1u;
  triangle.meshlet = world_ray_as[begin + 7u];
  triangle.source_primitive = world_ray_as[begin + 11u];
  triangle.p0 =
      bitcast<vec3f>(vec3u(world_ray_as[begin], world_ray_as[begin + 1u], world_ray_as[begin + 2u]));
  triangle.p1 =
      bitcast<vec3f>(vec3u(world_ray_as[begin + 4u], world_ray_as[begin + 5u], world_ray_as[begin + 6u]));
  triangle.p2 =
      bitcast<vec3f>(vec3u(world_ray_as[begin + 8u], world_ray_as[begin + 9u], world_ray_as[begin + 10u]));
  return triangle;
}
fn worldRayClosest(ray: WorldRay, lane: u32, shadow: bool) -> WorldRayResult {
  var result: WorldRayResult;
  result.distance = ray.t_max;
  result.status = 1u;
  result.instance_primitive_generation_front = vec4u(0xffffffffu);
  world_ray_lane = lane;
  world_ray_depth = 0u;
  world_ray_nodes_visited = 0u;
  world_ray_triangles_tested = 0u;
  let valid_max =
      (bitcast<u32>(ray.t_max) & 0x7f800000u) != 0x7f800000u || bitcast<u32>(ray.t_max) == 0x7f800000u;
  if (!world_ray_finite(ray.origin) || !world_ray_finite(ray.direction) || all(ray.direction == vec3f(0.0)) ||
      (bitcast<u32>(ray.t_min) & 0x7f800000u) == 0x7f800000u || !valid_max || !(ray.t_min <= ray.t_max)) {
    result.status = 5u;
    return result;
  }
  if (world_ray_coverage[0] != 0u) {
    result.status = 2u;
    return result;
  }
  if (world_ray_coverage[7] != 0u) {
    let low = bitcast<vec3f>(vec3u(world_ray_coverage[4], world_ray_coverage[5], world_ray_coverage[6]));
    let high = bitcast<vec3f>(vec3u(world_ray_coverage[8], world_ray_coverage[9], world_ray_coverage[10]));
    let start = ray.origin + ray.direction * ray.t_min;
    let end = ray.origin + ray.direction * ray.t_max;
    if (!world_ray_finite(start) || !world_ray_finite(end) || any(start < low) || any(start > high) ||
        any(end < low) || any(end > high)) {
      result.status = 2u;
      return result;
    }
  }
  var top = true;
  var node = world_ray_top[1];
  var nodes = world_ray_top[${WORLD_RAY_ABI.bvhHeader.nodes}u];
  var count = world_ray_top[0];
  var slot = 0xffffffffu;
  var descriptor = 0u;
  var visits = 0u;
  var top_visits = 0u;
  var origin = ray.origin;
  var direction = ray.direction;
  if (world_ray_top[2] != 0u) {
    result.status = 5u;
    return result;
  }
  if (count == 0u) {
    return result;
  }
  loop {
    if (node == 0xffffffffu) {
      break;
    }
    if (node == 0xfffffffeu) {
      top = true;
      nodes = world_ray_top[${WORLD_RAY_ABI.bvhHeader.nodes}u];
      count = world_ray_top[0];
      origin = ray.origin;
      direction = ray.direction;
      node = world_ray_pop();
      continue;
    }
    world_ray_nodes_visited++;
    if (top) {
      top_visits++;
    } else {
      visits++;
    }
    if (count == 0u || node >= count * 2u - 1u || (top && top_visits > count * 2u - 1u) ||
        (!top && visits > count * 2u - 1u)) {
      result.status = 5u;
      break;
    }
    let at = nodes + node * 16u;
    if (node < count - 1u) {
      let left = world_ray_word(top, at + 3u);
      let right = world_ray_word(top, at + 11u);
      if (left >= count * 2u - 1u || right >= count * 2u - 1u || left == right) {
        result.status = 5u;
        break;
      }
      let l = world_ray_bounds(top, at);
      let r = world_ray_bounds(top, at + 8u);
      let lh = box_hit(origin, direction, l[0], l[1], ray.t_min, result.distance);
      let rh = box_hit(origin, direction, r[0], r[1], ray.t_min, result.distance);
      if (!lh && !rh) {
        node = world_ray_pop();
        continue;
      }
      let ln = box_near(origin, direction, l[0], l[1], ray.t_min);
      let rn = box_near(origin, direction, r[0], r[1], ray.t_min);
      let right_first = !lh || (rh && (rn < ln || (rn == ln && right < left)));
      node = select(left, right, right_first);
      if (lh && rh && !world_ray_push(select(right, left, right_first))) {
        result.status = 5u;
        break;
      }
      continue;
    }
    let primitive = world_ray_word(top, at + 3u);
    if (top) {
      if (primitive >= count) {
        result.status = 5u;
        break;
      }
      let pair = world_ray_top[world_ray_top[${WORLD_RAY_ABI.bvhHeader.references}u] + primitive];
      let leaf = world_ray_top[${WORLD_RAY_ABI.bvhHeader.payload}u] + pair * 4u;
      if (leaf + 4u > arrayLength(&world_ray_top)) {
        result.status = 5u;
        break;
      }
      slot = world_ray_top[leaf];
      descriptor = world_ray_top[leaf + 1u];
      if (slot >= arrayLength(&instances) || descriptor >= world_ray_directory[3]) {
        result.status = 5u;
        break;
      }
      let instance = instances[slot];
      if ((instance.shardGenerationMaskFlags[3] & 0x80000000u) != 0u) {
        result.status = 3u;
        break;
      }
      if (shadow && (instance.shardGenerationMaskFlags[3] & 2u) == 0u) {
        node = world_ray_pop();
        continue;
      }
      let d = world_ray_directory[2] + descriptor * 24u;
      let base = world_ray_directory[d + 16u];
      nodes = base + world_ray_directory[d + 17u];
      if (world_ray_as[base + 2u] != 0u) {
        result.status = 5u;
        break;
      }
      count = world_ray_as[base];
      if (count == 0u || !world_ray_push(0xfffffffeu)) {
        result.status = 5u;
        break;
      }
      top = false;
      node = world_ray_as[base + 1u];
      visits = 0u;
      origin = affine_point(instance.worldToObject, ray.origin, 1.0);
      direction = affine_point(instance.worldToObject, ray.direction, 0.0);
      continue;
    }
    world_ray_triangles_tested++;
    let triangle = world_ray_intersection_triangle(descriptor, primitive);
    if (!triangle.valid) {
      result.status = 2u;
      break;
    }
    let hit = triangle_hit(origin, direction, triangle, ray.t_min, result.distance);
    var accepted = hit.accepted;
    ${
      coverage
        ? `if (accepted) {
      var candidate: WorldRayResult;
      candidate.distance = hit.t; candidate.bary_u = hit.bary.x; candidate.bary_v = hit.bary.y;
      candidate.instance_primitive_generation_front = vec4u(slot, 0u, 0u, 0u);
      let material = world_ray_directory[world_ray_directory[0] + slot];
      if (material >= world_ray_directory[6]) { result.status = 2u; break; }
      let at = world_ray_directory[5] + material * 4u;
      let route = vec4u(world_ray_directory[at], world_ray_directory[at + 1u], world_ray_directory[at + 2u], world_ray_directory[at + 3u]);
      if (route.w == 0u) { result.status = 2u; break; }
      if ((route.w & 2u) != 0u) {
        candidate.descriptor_page_material_flags = vec4u(descriptor, primitive, material, 0u);
        accepted = world_ray_material_coverage(route, worldRayMaterialHit(ray, candidate));
        if (!world_ray_material_valid) { result.status = 2u; break; }
      }
    }`
        : ""
    }
    let stable = world_ray_directory[world_ray_directory[2] + descriptor * 24u + 4u] + primitive;
    let previous_slot = result.instance_primitive_generation_front.x;
    let previous_primitive = result.instance_primitive_generation_front.y;
    if (accepted && (hit.t < result.distance || previous_slot == 0xffffffffu ||
                     (hit.t == result.distance &&
                      (slot < previous_slot || (slot == previous_slot && stable < previous_primitive))))) {
      let d = world_ray_directory[2] + descriptor * 24u;
      result.distance = hit.t;
      result.bary_u = hit.bary.x;
      result.bary_v = hit.bary.y;
      result.status = 0u;
      let affine = instances[slot].objectToWorld;
      let determinant =
          dot(vec3f(affine[0], affine[1], affine[2]),
              cross(vec3f(affine[4], affine[5], affine[6]), vec3f(affine[8], affine[9], affine[10])));
      let front = hit.front ^ select(0u, 1u, determinant < 0.0);
      result.instance_primitive_generation_front = vec4u(slot, stable, world_ray_directory[d + 3u], front);
      result.descriptor_page_material_flags =
          vec4u(descriptor, primitive, world_ray_directory[world_ray_directory[0] + slot], 0u);
      if (shadow) {
        break;
      }
    }
    node = world_ray_pop();
  }
  return result;
}
fn worldRayMaterialHit(ray: WorldRay, result: WorldRayResult) -> WorldRayMaterialInputs {
  world_ray_material_valid = false;
  var inputs: WorldRayMaterialInputs;
  let slot = result.instance_primitive_generation_front.x;
  world_ray_select_geometry(result.descriptor_page_material_flags.x);
  let triangle = query_triangle(result.descriptor_page_material_flags.y);
  if (!triangle.valid) {
    return inputs;
  }
  let weights = vec3f(1.0 - result.bary_u - result.bary_v, result.bary_u, result.bary_v);
  let v0 = frame_triangle_corner(triangle.primitive, 0u);
  let v1 = frame_triangle_corner(triangle.primitive, 1u);
  let v2 = frame_triangle_corner(triangle.primitive, 2u);
  let transform = instances[slot].objectToWorld;
  let a = affine_point(transform, triangle.p0, 1.0);
  let b = affine_point(transform, triangle.p1, 1.0);
  let c = affine_point(transform, triangle.p2, 1.0);
  let face = cross(b - a, c - a);
  if (!world_ray_finite(face) || dot(face, face) <= 1e-20) {
    return inputs;
  }
  var normal = normalize(face);
  normal = select(normal, -normal, dot(normal, ray.direction) > 0.0);
  let uv0 = frame_vertex_uv(v0, 0u) * weights.x + frame_vertex_uv(v1, 0u) * weights.y +
            frame_vertex_uv(v2, 0u) * weights.z;
  let uv1 = frame_vertex_uv(v0, 1u) * weights.x + frame_vertex_uv(v1, 1u) * weights.y +
            frame_vertex_uv(v2, 1u) * weights.z;
  let color = frame_vertex_color(v0) * weights.x + frame_vertex_color(v1) * weights.y +
              frame_vertex_color(v2) * weights.z;
  inputs.position = ray.origin + ray.direction * result.distance;
  inputs.normal = normal;
  inputs.uv0 = uv0;
  inputs.uv1 = uv1;
  inputs.color = color;
  inputs.hash_seed = alpha_hash_instance_seed(instances[slot].slotSetLifetimeRoot[0], instances[slot].slotSetLifetimeRoot[2]);
  inputs.object_position = triangle.p0 * weights.x + triangle.p1 * weights.y + triangle.p2 * weights.z;
  inputs.object_normal = normalize(cross(triangle.p1 - triangle.p0, triangle.p2 - triangle.p0));
  world_ray_material_valid = true;
  return inputs;
}
`;
}

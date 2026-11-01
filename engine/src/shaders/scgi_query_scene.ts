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
import { scgiQueryStackWgsl } from "./scgi_query_stack.js";
import type { ScgiBvhPlan } from "../render/gi/ScgiBvhLayout.js";
import type { NativeMaterialProgram } from "./native_material.js";
import { scgiQuerySourceWgsl, SCGI_QUERY_INTERSECTION_WGSL } from "./scgi_query_geometry.js";
import { VIRTUAL_TEXTURE_FEEDBACK_WGSL } from "./virtual_texture.js";

export function scgiQuerySceneWgsl(
  plan: ScgiBvhPlan,
  program: NativeMaterialProgram | null,
  mode: "trace" | "geometry" | "material",
  unlit: boolean,
  outputStride: number,
  listWord?: number,
  routed = false,
  diagnostics = false,
  capacity = 1,
  pageId = 0
): string {
  const material = mode === "material";
  const attributes = material || (mode === "trace" && program !== null);
  return /* wgsl */ `
${scgiQuerySourceWgsl(program, material, unlit)}
${material && program?.virtualTextures ? VIRTUAL_TEXTURE_FEEDBACK_WGSL : ""}
@group(0) @binding(0) var<uniform> trace: TraceSettings;
@group(0) @binding(2) var<storage, read> arena: array<u32>;
@group(0) @binding(3) var<storage, read> tlas: array<u32>;
@group(0) @binding(5) var<storage, read_write> batch: array<u32>;
@group(0) @binding(7) var<storage, read> scene_coverage: array<u32>;
struct TraceSettings {
  ray_count: u32, result_word: u32, query_kind: u32, merge: u32,
  source_group: u32, bin: u32, reserved: vec2u,
}
${mode !== "trace" ? "@group(2) @binding(0) var<storage, read_write> diffuse_hits: array<vec4f>;" : ""}
${routed ? "@group(2) @binding(2) var<storage, read_write> ray_route: array<atomic<u32>>;" : ""}
${listWord === undefined ? "" : "@group(2) @binding(2) var<storage, read_write> hit_work: array<atomic<u32>>;"}
${
  routed && diagnostics
    ? `fn route_counter_add(word: u32, value: u32) {
  let previous = atomicAdd(&ray_route[word], value);
  // Dispatch arguments have already been copied before traversal. Their high
  // bit is available here as an explicit diagnostic overflow flag.
  if (value > 0xffffffffu - previous) { atomicOr(&ray_route[4], 0x80000000u); }
}`
    : ""
}
fn select_geometry(index: u32) {
  let at = 4u + index * 24u;
  geometry = GeometrySettings(arena[at], arena[at + 1u], arena[at + 2u], arena[at + 3u],
    arena[at + 4u], arena[at + 5u], arena[at + 6u], arena[at + 7u],
    arena[at + 8u], arena[at + 9u], arena[at + 10u], arena[at + 11u],
    arena[at + 12u], arena[at + 13u], arena[at + 14u], arena[at + 15u]);
}
fn intersection_triangle(index: u32, primitive: u32) -> QueryTriangle {
  let at = 4u + index * 24u;
  let begin = arena[at + 19u] + primitive * 12u;
  var triangle: QueryTriangle;
  if (primitive >= arena[at + 5u] || begin + 12u > arrayLength(&arena)) { return triangle; }
  triangle.meshlet = arena[begin + 7u];
  triangle.source_primitive = arena[begin + 11u];
  triangle.primitive = arena[begin + 3u] - 1u;
  triangle.valid = arena[begin + 3u] != 0u;
  triangle.p0 = bitcast<vec3f>(vec3u(arena[begin], arena[begin + 1u], arena[begin + 2u]));
  triangle.p1 = bitcast<vec3f>(vec3u(arena[begin + 4u], arena[begin + 5u], arena[begin + 6u]));
  triangle.p2 = bitcast<vec3f>(vec3u(arena[begin + 8u], arena[begin + 9u], arena[begin + 10u]));
  return triangle;
}
${SCGI_QUERY_INTERSECTION_WGSL}
fn node_word(top: bool, base: u32, word: u32) -> u32 {
  if (top) { return tlas[word]; }
  return arena[base + word];
}
fn child_bounds(top: bool, base: u32, at: u32) -> mat2x3f {
  return mat2x3f(
    bitcast<vec3f>(vec3u(node_word(top, base, at), node_word(top, base, at + 1u), node_word(top, base, at + 2u))),
    bitcast<vec3f>(vec3u(node_word(top, base, at + 4u), node_word(top, base, at + 5u), node_word(top, base, at + 6u))));
}
${mode === "trace" && routed ? scgiQueryStackWgsl(capacity) : ""}
fn finite3(value: vec3f) -> bool {
  return all((bitcast<vec3u>(value) & vec3u(0x7f800000u)) != vec3u(0x7f800000u));
}
${
  mode === "trace"
    ? /* wgsl */ `
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  ${
    routed
      ? `if (id.x >= atomicLoad(&ray_route[0])) { return; }
  let ray_index = atomicLoad(&ray_route[8u + id.x]);`
      : "let ray_index = id.x;"
  }
  if (ray_index >= trace.ray_count) { return; }
  let ray = ray_index * 12u;
  let result = trace.result_word + ray_index * 8u;
  let world_origin = bitcast<vec3f>(vec3u(batch[ray], batch[ray + 1u], batch[ray + 2u]));
  let world_direction = bitcast<vec3f>(vec3u(batch[ray + 4u], batch[ray + 5u], batch[ray + 6u]));
  let t_min = bitcast<f32>(batch[ray + 3u]);
  let t_max = bitcast<f32>(batch[ray + 7u]);
  var status = 1u;
  var best = t_max;
  var best_slot = 0xffffffffu;
  var best_primitive = 0xffffffffu;
  var best_generation = 0u;
  var best_front = 0u;
  var best_bary = vec2f(0.0);
  if (trace.merge != 0u) {
    status = batch[result + 3u];
    if (status > 1u || (trace.query_kind == 1u && status == 0u)) { return; }
    best = bitcast<f32>(batch[result]);
    best_bary = bitcast<vec2f>(vec2u(batch[result + 1u], batch[result + 2u]));
    best_slot = batch[result + 4u]; best_primitive = batch[result + 5u];
    best_generation = batch[result + 6u]; best_front = batch[result + 7u];

  }
  let valid_max = (bitcast<u32>(t_max) & 0x7f800000u) != 0x7f800000u || bitcast<u32>(t_max) == 0x7f800000u;
  if (!finite3(world_origin) || !finite3(world_direction) || all(world_direction == vec3f(0.0)) ||
      (bitcast<u32>(t_min) & 0x7f800000u) == 0x7f800000u || !valid_max || !(t_min <= t_max)) {
    batch[result + 3u] = 5u; return;
  }
  if (scene_coverage[0] != 0u) { batch[result + 3u] = 2u; return; }
  if (scene_coverage[7] != 0u) {
    let low = bitcast<vec3f>(vec3u(scene_coverage[4], scene_coverage[5], scene_coverage[6]));
    let high = bitcast<vec3f>(vec3u(scene_coverage[8], scene_coverage[9], scene_coverage[10]));
    let start = world_origin + world_direction * t_min;
    let end = world_origin + world_direction * t_max;
    if (!finite3(start) || !finite3(end) || any(start < low) || any(start > high) || any(end < low) || any(end > high)) {
      batch[result + 3u] = 2u; return;
    }
  }
  stack_lane = lane;
  stack_ray = id.x;
  stack_depth = 0u;
  stack_local = 0u;
  stack_peak = 0u;
  stack_spills = 0u;
  var best_descriptor = batch[ray + 8u];
  var top = true;
  var node = tlas[1];
  var slot = 0xffffffffu;
  var descriptor = 0u;
  var base = 0u;
  var nodes = ${plan.hierarchy.ranges.nodes!.offset / 4}u;
  var links = ${plan.hierarchy.ranges.links!.offset / 4}u;
  var count = tlas[0];
  var visits = 0u;
  var top_visits = 0u;
  var triangle_tests = 0u;
  var coverage_tests = 0u;
  var node_visits = 0u;
  var origin = world_origin;
  var direction = world_direction;
  if (tlas[2] != 0u) { status = 5u; node = 0xffffffffu; }
  if (count == 0u) { node = 0xffffffffu; }
  loop {
    if (node == 0xffffffffu) { break; }
    if (node == 0xfffffffeu) {
      top = true;
      base = 0u;
      nodes = ${plan.hierarchy.ranges.nodes!.offset / 4}u;
      count = tlas[0];
      origin = world_origin;
      direction = world_direction;
      node = stack_pop();
      continue;
    }
    node_visits++;
    if (top) { top_visits++; } else { visits++; }
    if (count == 0u || node >= count * 2u - 1u ||
        (top && top_visits > count * 2u - 1u) || (!top && visits > count * 2u - 1u)) {
      status = 5u; break;
    }
    let at = nodes + node * 16u;
    if (node < count - 1u) {
      let left = node_word(top, base, at + 3u);
      let right = node_word(top, base, at + 11u);
      if (left >= count * 2u - 1u || right >= count * 2u - 1u || left == right) { status = 5u; break; }
      let l = child_bounds(top, base, at);
      let r = child_bounds(top, base, at + 8u);
      let lh = box_hit(origin, direction, l[0], l[1], t_min, best);
      let rh = box_hit(origin, direction, r[0], r[1], t_min, best);
      if (!lh && !rh) { node = stack_pop(); continue; }
      let ln = box_near(origin, direction, l[0], l[1], t_min);
      let rn = box_near(origin, direction, r[0], r[1], t_min);
      let right_first = !lh || (rh && (rn < ln || (rn == ln && right < left)));
      node = select(left, right, right_first);
      if (lh && rh && !stack_push(select(right, left, right_first))) { status = 5u; break; }
      continue;
    }
    let primitive = node_word(top, base, at + 3u);
    if (top) {
      if (primitive >= count) { status = 5u; break; }
      let pair = tlas[${plan.hierarchy.ranges.references!.offset / 4}u + primitive];
      let leaf_ref = ${plan.hierarchy.bytes / 4}u + pair * 4u;
      if (leaf_ref + 4u > arrayLength(&tlas)) { status = 5u; break; }
      slot = tlas[leaf_ref];
      descriptor = tlas[leaf_ref + 1u];
      if (slot >= arrayLength(&instances) || 4u + descriptor * 24u + 24u > arrayLength(&arena)) { status = 5u; break; }
      let instance = instances[slot];
      if ((instance.shardGenerationMaskFlags[3] & 0x80000000u) != 0u) { status = 3u; break; }
      if (((batch[ray + 10u] & 1u) != 0u && (instance.shardGenerationMaskFlags[3] & 2u) == 0u) ||
          (instance.shardGenerationMaskFlags[2] & batch[ray + 9u]) == 0u) {
        node = stack_pop(); continue;
      }
      let d = 4u + descriptor * 24u;
      base = arena[d + 16u]; nodes = arena[d + 17u];
      if (arena[base + 2u] != 0u) { status = 5u; break; }
      count = arena[base];
      if (count == 0u || !stack_push(0xfffffffeu)) { status = 5u; break; }
      top = false; node = arena[base + 1u]; visits = 0u;
      origin = affine_point(instance.worldToObject, world_origin, 1.0);
      direction = affine_point(instance.worldToObject, world_direction, 0.0);
      continue;
    }
    triangle_tests++;
    let triangle = intersection_triangle(descriptor, primitive);
    if (!triangle.valid) { status = 2u; break; }
    let hit = triangle_hit(origin, direction, triangle, t_min, best);
    var accepted = hit.accepted;
    ${
      attributes
        ? `if (accepted) {
      coverage_tests++;
      select_geometry(descriptor);
      let source_triangle = query_triangle(primitive);
      if (!source_triangle.valid) { status = 2u; break; }
      accepted = query_coverage_hit(slot, source_triangle, hit.bary, hit.t, world_origin, world_direction, ray);
    }`
        : ""
    }
    let d = 4u + descriptor * 24u;
    let stable = arena[d + 4u] + primitive;
    if (accepted && (hit.t < best || best_slot == 0xffffffffu ||
        (hit.t == best && (slot < best_slot || (slot == best_slot && stable < best_primitive))))) {
      best = hit.t; best_bary = hit.bary; best_slot = slot; best_primitive = stable;
      best_generation = arena[d + 3u];
      best_descriptor = descriptor;
      batch[ray + 11u] = ${pageId}u;
      let affine = instances[slot].objectToWorld;
      let determinant = dot(vec3f(affine[0], affine[1], affine[2]), cross(vec3f(affine[4], affine[5], affine[6]), vec3f(affine[8], affine[9], affine[10])));
      best_front = hit.front ^ select(0u, 1u, determinant < 0.0); status = 0u;
      if (trace.query_kind == 1u) { break; }
    }
    node = stack_pop();
  }
  ${
    routed && diagnostics
      ? `route_counter_add(1u, node_visits);
  route_counter_add(2u, triangle_tests);
  route_counter_add(3u, coverage_tests);
  atomicMax(&ray_route[5], stack_peak);
  route_counter_add(6u, stack_spills);`
      : ""
  }
  batch[ray + 8u] = best_descriptor;
  batch[result] = bitcast<u32>(best); batch[result + 1u] = bitcast<u32>(best_bary.x);
  batch[result + 2u] = bitcast<u32>(best_bary.y); batch[result + 3u] = status;
  batch[result + 4u] = best_slot; batch[result + 5u] = best_primitive;
  batch[result + 6u] = best_generation; batch[result + 7u] = best_front;
}`
    : scgiAcceptedHitWgsl(material, outputStride, listWord, diagnostics, pageId)
}
`;
}

function scgiAcceptedHitWgsl(
  material: boolean,
  stride: number,
  listWord?: number,
  diagnostics = false,
  pageId = 0
): string {
  return /* wgsl */ `
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  ${
    listWord === undefined
      ? "let ray_index = id.x;"
      : `
  let bin = trace.bin * 8u;
  if (id.x >= atomicLoad(&hit_work[bin])) { return; }
  let ray_index = atomicLoad(&hit_work[${listWord}u + atomicLoad(&hit_work[bin + 1u]) + id.x]);`
  }
  if (ray_index >= trace.ray_count) { return; }
  let result = trace.result_word + ray_index * 8u;
  if (batch[result + 3u] != 0u) { return; }
  let slot = batch[result + 4u];
  if (slot >= arrayLength(&query_source)) { batch[result + 3u] = 5u; return; }
  let primitive = batch[result + 5u];
  if (batch[ray_index * 12u + 11u] != ${pageId}u) { return; }
  let descriptor = batch[ray_index * 12u + 8u];
  if (4u + descriptor * 24u + 24u > arrayLength(&arena)) { batch[result + 3u] = 5u; return; }
  let at = 4u + descriptor * 24u;
  if (arena[at + 21u] != trace.source_group) { return; }
  select_geometry(descriptor);
  let source = query_source[slot];
  if (geometry.generation != batch[result + 6u]) { batch[result + 3u] = 2u; return; }
  let triangle = ${material ? "query_triangle(primitive - geometry.primitive_begin)" : "intersection_triangle(descriptor, primitive - geometry.primitive_begin)"};
  if (!triangle.valid) { batch[result + 3u] = 2u; return; }
  let bary = bitcast<vec2f>(vec2u(batch[result + 1u], batch[result + 2u]));
  let ray = ray_index * 12u;
  let direction = bitcast<vec3f>(vec3u(batch[ray + 4u], batch[ray + 5u], batch[ray + 6u]));
  let output = ray_index * ${stride / 16}u;
  let position = affine_point(instances[slot].objectToWorld,
    triangle.p0 * (1.0 - bary.x - bary.y) + triangle.p1 * bary.x + triangle.p2 * bary.y, 1.0);
  let world0 = affine_point(instances[slot].objectToWorld, triangle.p0, 1.0);
  let world1 = affine_point(instances[slot].objectToWorld, triangle.p1, 1.0);
  let world2 = affine_point(instances[slot].objectToWorld, triangle.p2, 1.0);
  var flat = normalize(cross(world1 - world0, world2 - world0));
  if (dot(flat, -direction) < 0.0) { flat = -flat; }
  let error = 32.0 * 1.1920928955078125e-7 * max(max(length(position), max(length(world1 - world0), length(world2 - world0))), 1.0);
  ${
    material
      ? `
  if (source.material_handle >= arrayLength(&coverage_directory)) { batch[result + 3u] = 2u; return; }
  let entry = coverage_directory[source.material_handle];
  if (entry.w == 0u || entry.y != trace.bin) { return; }
  let inputs = query_material_inputs(slot, triangle, bary, bitcast<f32>(batch[result]), direction);
  var basis = inputs.basis;
  if ((source.flags & 16u) != 0u && dot(basis[2], -direction) < 0.0) { basis[0] = -basis[0]; basis[2] = -basis[2]; }
  ${listWord === undefined || !diagnostics ? "" : "atomicAdd(&hit_work[bin + 3u], 1u);"}
  let hit = native_diffuse_hit(entry.x, inputs.inputs, basis, -direction);
  diffuse_hits[output] = vec4f(hit.diffuse, hit.occlusion);
  diffuse_hits[output + 1u] = vec4f(hit.emission, hit.underlayer);
  diffuse_hits[output + 2u] = vec4f(hit.normal, f32(hit.valid));`
      : `
  diffuse_hits[output] = vec4f(0.0);
  diffuse_hits[output + 1u] = vec4f(0.0);
  diffuse_hits[output + 2u] = vec4f(flat, 1.0);`
  }
  diffuse_hits[output + 3u] = vec4f(position, bitcast<f32>(source.flags));
  ${
    stride === 96
      ? `
  diffuse_hits[output + 4u] = bitcast<vec4f>(vec4u(geometry.asset, triangle.meshlet, triangle.primitive, triangle.source_primitive));
  diffuse_hits[output + 5u] = vec4f(flat, error);`
      : ""
  }
  if (!finite3(position) || !finite3(flat) || !((bitcast<u32>(error) & 0x7f800000u) != 0x7f800000u)) {
    batch[result + 3u] = 5u;
  }
}
`;
}

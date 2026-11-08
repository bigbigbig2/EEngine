import type { WorldRayBvhPlan } from "../render/rayquery/WorldRayBvhLayout.js";
import { WORLD_RAY_INSTANCE_WGSL } from "../render/rayquery/WorldRayAbi.js";
import { GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES } from "../gpu/GeometryQueryDirectory.js";
import { frameGeometrySourceWgsl, FRAME_ATTRIBUTE_OCT_DECODE_WGSL } from "./geometry_source_decode.js";

/* Altered WGSL adaptation of RadeonRays
 * c8890b96b1f976bedd2cd280cc170dff5d655e0a,
 * src/core/src/dx/kernels/intersector_common.hlsl: triangle intersection.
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

export function worldRaySourceWgsl(inlineMetadata = false): string {
  let code = /* wgsl */ `
${FRAME_ATTRIBUTE_OCT_DECODE_WGSL}
${frameGeometrySourceWgsl(true, true, true)}
${WORLD_RAY_INSTANCE_WGSL}
struct GeometrySettings {
  query_word: u32,
  prefix_word: u32,
  asset: u32,
  generation: u32,
  primitive_begin: u32,
  primitive_count: u32,
  cut_begin: u32,
  cut_count: u32,
  product_slot: u32,
  asset_reference: u32,
  instance_first: u32,
  instance_count: u32,
  group_begin: u32,
  reserved0: u32,
  reserved1: u32,
  reserved2: u32,
}
var<private> geometry: GeometrySettings;
@group(0) @binding(4) var<storage, read> instances: array<WorldRayInstance>;
struct QueryTriangle {
  valid: bool,
  cluster: u32,
  primitive: u32,
  source_primitive: u32,
  meshlet: u32,
  p0: vec3f,
  p1: vec3f,
  p2: vec3f,
}
fn query_triangle(index: u32) -> QueryTriangle {
  var result: QueryTriangle;
  if (index >= geometry.primitive_count || geometry.cut_count == 0u) { return result; }
  let target_primitive = geometry.primitive_begin + index;
  var low = geometry.cut_begin;
  var high = low + geometry.cut_count;
  loop {
    if (low + 1u >= high) { break; }
    let middle = low + (high - low) / 2u;
    if (product_heap[geometry.prefix_word + middle] <= target_primitive) { low = middle; }
    else { high = middle; }
  }
  let at = geometry.query_word + low * ${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES / 4}u;
  let cluster = product_heap[at + 15u];
  let bank = product_heap[at + 20u];
  let group_byte = product_heap[at + 21u];
  let payload = product_heap[at + 22u];
  let local_meshlet = product_heap[at + 2u];
  if (bank >= 4u || product_heap[at + 23u] != geometry.generation ||
      product_heap[at + 7u] != geometry.asset || payload < 64u) { return result; }
  // The segment supplies an immutable physical address; header validation,
  // vertex format and attribute decode remain owned by the raster decoder.
  let location = EEngineGeometryPageLookupV1(true, bank, group_byte, 0u, payload, 0u, 0u, 0u);
  let group = EEngineVirtualGroupV1(true, product_heap[at], 0u, payload, 0u, 0u);
  let format = product_heap[at + 5u];
  let counts = frame_vertex_load_resident(location, group, local_meshlet,
    at + 24u, format + 1u, format);
  let stride = source_format0 & 0xffffu;
  let primitive = target_primitive - product_heap[geometry.prefix_word + low];
  if (counts.x == 0u || counts.x > 128u || primitive >= counts.y ||
      counts.y != product_heap[at + 3u] || stride == 0u ||
      (source_resident_address & 0x3fffffffu) < group_byte ||
      (source_resident_address & 0x3fffffffu) - group_byte > payload ||
      counts.x * stride + select(0u, (counts.x + 7u) / 8u, (source_format2 >> 24u) == 1u) >
        payload - ((source_resident_address & 0x3fffffffu) - group_byte)) {
    return result;
  }
  let v0 = frame_triangle_corner(primitive, 0u);
  let v1 = frame_triangle_corner(primitive, 1u);
  let v2 = frame_triangle_corner(primitive, 2u);
  if (max(max(v0, v1), v2) >= counts.x) { return result; }
  result.valid = true;
  result.cluster = cluster;
  result.primitive = primitive;
  result.source_primitive = product_heap[product_heap[at + 18u] + primitive];
  result.meshlet = (product_heap[at + 1u] - geometry.group_begin) * 128u + local_meshlet;
  result.p0 = frame_vertex_position(v0);
  result.p1 = frame_vertex_position(v1);
  result.p2 = frame_vertex_position(v2);
  return result;
}
fn affine_point(values: array<f32, 12>, point: vec3f, w: f32) -> vec3f {
  return vec3f(values[0], values[1], values[2]) * point.x +
    vec3f(values[4], values[5], values[6]) * point.y +
    vec3f(values[8], values[9], values[10]) * point.z + vec3f(values[3], values[7], values[11]) * w;
}

`;
  if (inlineMetadata) {
    code = code.replace("@group(0) @binding(8) var<storage, read> product_heap: array<u32>;", "");
    const unused = code.indexOf("fn frame_vertex_load_product(");
    const next = code.indexOf("fn frame_vertex_position(", unused);
    if (unused < 0 || next < 0) {
      throw new Error("Inline WorldRay decoder requires the direct Product entry points");
    }
    code = code.slice(0, unused) + code.slice(next);
    code = code.replace(/product_heap\[([^\[\]]+)\]/g, "world_ray_metadata($1)");
    code = code.replace(/product_heap\[([^\[\]]+)\]/g, "world_ray_metadata($1)");
  }
  return code;
}

/** Build-only projection. Exact f32 positions are derived once per content/cut
 * and shared across scene instances. No ray work is performed here. */
export function worldRayGeometryWgsl(plan: WorldRayBvhPlan, writePositions = false): string {
  return /* wgsl */ `
${worldRaySourceWgsl()}
@group(0) @binding(0) var<uniform> source_geometry: GeometrySettings;
@group(0) @binding(1) var<storage, read_write> scratch: array<u32>;
${writePositions ? "@group(0) @binding(13) var<storage, read_write> intersection_positions: array<vec4u>;" : ""}
@compute @workgroup_size(128)
fn bounds(@builtin(global_invocation_id) id: vec3u) {
  geometry = source_geometry;
  if (id.x >= geometry.primitive_count) { return; }
  let triangle = query_triangle(id.x);
  ${
    writePositions
      ? `
  intersection_positions[id.x * 3u] = vec4u(bitcast<vec3u>(triangle.p0), select(0u, triangle.primitive + 1u, triangle.valid));
  intersection_positions[id.x * 3u + 1u] = vec4u(bitcast<vec3u>(triangle.p1), triangle.meshlet);
  intersection_positions[id.x * 3u + 2u] = vec4u(bitcast<vec3u>(triangle.p2), triangle.source_primitive);`
      : ""
  }
  var low = min(min(triangle.p0, triangle.p1), triangle.p2);
  var high = max(max(triangle.p0, triangle.p1), triangle.p2);
  if (!triangle.valid) { low = vec3f(1.0); high = vec3f(-1.0); }
  let at = ${plan.scratch.ranges.primitiveBounds!.offset / 4}u + id.x * 8u;
  for (var axis = 0u; axis < 3u; axis++) {
    scratch[at + axis] = bitcast<u32>(low[axis]);
    scratch[at + 4u + axis] = bitcast<u32>(high[axis]);
  }
  scratch[at + 3u] = id.x;
  scratch[at + 7u] = triangle.primitive;
}
`;
}

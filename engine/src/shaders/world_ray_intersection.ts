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

export const WORLD_RAY_INTERSECTION_WGSL = /* wgsl */ `
// Moller-Trumbore follows RadeonRays intersector_common.hlsl at the fixed
// revision in world_ray_bvh.ts. Parallel and nonfinite cases are explicit;
// the donor's 1e-5 direction replacement is deliberately not used for slabs.
struct TriangleHit {
  accepted: bool,
  t: f32,
  bary: vec2f,
  front: u32,
} fn triangle_hit(origin: vec3f, direction: vec3f, triangle: QueryTriangle, t_min: f32, t_max: f32)
    -> TriangleHit {
  var result: TriangleHit;
  let e1 = triangle.p1 - triangle.p0;
  let e2 = triangle.p2 - triangle.p0;
  let p = cross(direction, e2);
  let determinant = dot(e1, p);
  if (determinant == 0.0) {
    return result;
  }
  let d = origin - triangle.p0;
  let q = cross(d, e1);
  let u = dot(d, p) / determinant;
  let v = dot(direction, q) / determinant;
  let t = dot(e2, q) / determinant;
  if (!(u >= 0.0 && v >= 0.0 && u + v <= 1.0 && t >= t_min && t <= t_max)) {
    return result;
  }
  result = TriangleHit(true, t, vec2f(u, v), select(0u, 1u, determinant > 0.0));
  return result;
}
fn box_hit(origin: vec3f, direction: vec3f, low: vec3f, high: vec3f, t_min: f32, t_max: f32) -> bool {
  var near = t_min;
  var far = t_max;
  for (var axis = 0u; axis < 3u; axis++) {
    if (direction[axis] == 0.0) {
      if (origin[axis] < low[axis] || origin[axis] > high[axis]) {
        return false;
      }
    } else {
      let a = (low[axis] - origin[axis]) / direction[axis];
      let b = (high[axis] - origin[axis]) / direction[axis];
      near = max(near, min(a, b));
      far = min(far, max(a, b));
      if (near > far) {
        return false;
      }
    }
  }
  return near <= far;
}
fn box_near(origin: vec3f, direction: vec3f, low: vec3f, high: vec3f, t_min: f32) -> f32 {
  var near = t_min;
  for (var axis = 0u; axis < 3u; axis++) {
    if (direction[axis] != 0.0) {
      near = max(near, min((low[axis] - origin[axis]) / direction[axis],
                           (high[axis] - origin[axis]) / direction[axis]));
    }
  }
  return near;
}
`;

/** Godot MIT 876b290332ec6f2e6d173d08162a02aa7e6ca46d,
 * scene_forward_aa_inc.glsl. Full two-scale hash/CDF port.
 * Local adaptations: bounded rest domain/grid, finite zero-footprint profile,
 * explicit endpoint, and stable instance phase. No stage-specific derivatives.
 * Copyright/permission notice: alpha_hash-LICENSE.txt. */
export const ALPHA_HASH_WGSL = /* wgsl */ `
/*
Copyright (c) 2014-present Godot Engine contributors (see AUTHORS.md).
Copyright (c) 2007-2014 Juan Linietsky, Ariel Manzur.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
fn alpha_hash_instance_seed(slot: u32, lifetime: u32) -> u32 {
  var seed = slot ^ (lifetime * 0x9e3779b9u);
  seed = (seed ^ (seed >> 16u)) * 0x7feb352du;
  seed = (seed ^ (seed >> 15u)) * 0x846ca68bu;
  return (seed ^ (seed >> 16u)) & 65535u;
}
fn alpha_hash_phase(seed: u32) -> vec3f {
  return vec3f(f32(seed & 255u), f32((seed >> 8u) & 255u), f32((seed * 73u) & 255u));
}
fn alpha_hash_2d(p: vec2f) -> f32 {
  return fract(1e4 * sin(17.0 * p.x + 0.1 * p.y) * (0.1 + abs(sin(13.0 * p.y + p.x))));
}
fn alpha_hash_3d(p: vec3f) -> f32 {
  return alpha_hash_2d(vec2f(alpha_hash_2d(p.xy), p.z));
}
fn alpha_hash_cdf(x: f32, t: f32) -> f32 {
  let a = min(t, 1.0 - t);
  if a == 0.0 {
    return x;
  }
  if x < a {
    return x * x / (2.0 * a * (1.0 - a));
  }
  if x < 1.0 - a {
    return (x - 0.5 * a) / (1.0 - a);
  }
  return 1.0 - (1.0 - x) * (1.0 - x) / (2.0 * a * (1.0 - a));
}
fn alpha_hash_position(position: vec3f, domain: vec4f) -> vec3f {
  return clamp((position - domain.xyz) * domain.w, vec3f(-1.0), vec3f(1.0));
}
fn alpha_hash_threshold(position: vec3f, dx: vec3f, dy: vec3f,
    domain: vec4f, hash_scale: f32, seed: u32) -> f32 {
  let object_position = alpha_hash_position(position, domain);
  let derivative = max(length(dx * domain.w), length(dy * domain.w));
  // Domain spans at most two units. FP32 grid coordinates stay <= 2^20 + phase.
  var log_scale = 20.0;
  if derivative > 0.0 {
    log_scale = clamp(-log2(hash_scale * derivative), -20.0, 20.0);
  }
  let scales = exp2(vec2f(floor(log_scale), ceil(log_scale)));
  let phase = alpha_hash_phase(seed);
  let hashes = vec2f(alpha_hash_3d(floor(scales.x * object_position) + phase),
    alpha_hash_3d(floor(scales.y * object_position) + phase));
  let t = fract(log_scale);
  return clamp(alpha_hash_cdf(mix(hashes.x, hashes.y, t), t), 1e-5, 1.0);
}
// Local point-query profile: no ray differential, existing LOD0 alpha sample.
fn alpha_hash_point_threshold(position: vec3f, domain: vec4f, seed: u32) -> f32 {
  let grid = floor(1048576.0 * alpha_hash_position(position, domain));
  return clamp(alpha_hash_3d(grid + alpha_hash_phase(seed)), 1e-5, 1.0);
}
// Wyman/McGuire extended paper, section 7.2.3. A 16-sample, bit-reversed
// stratification is progressive at 2/4/8/16 samples, unlike ascending i/n.
// The full object hash/CDF above remains the spatial random rotation.
fn alpha_hash_temporal_threshold(threshold: f32, frame: u32) -> f32 {
  let index = reverseBits(frame & 15u) >> 28u;
  return clamp(fract(threshold + f32(index) / 16.0), 1e-5, 1.0);
}
`;

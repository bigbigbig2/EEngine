import { XE_GTAO_NORMAL_MATH_WGSL } from "./xegtao_preparation.js";
import { XE_GTAO_PREP_UNIFORM_WGSL } from "../../render/ao/XeGtaoPreparationAbi.js";
import { XE_GTAO_DIRECTIONAL_WGSL } from "../../render/ao/XeGtaoDirectionalAbi.js";
import { AO_PROFILES, type AmbientOcclusionMode } from "../../render/ao/AmbientOcclusionSettings.js";

export const XE_GTAO_GUIDE_WGSL = /* wgsl */ `
fn xe_guide_normal(bits: u32) -> vec3f {
  return normalize(vec3f(f32(bits & 2047u) / 2047.0, f32((bits >> 11u) & 2047u) / 2047.0,
    f32(bits >> 22u) / 1023.0) * 2.0 - 1.0);
}
fn xe_guide_uv(guide: vec4u) -> vec2f {
  let pixel = vec2u(guide.x % u32(xe.viewport.x), guide.x / u32(xe.viewport.x));
  return (vec2f(pixel) + 0.5) * xe.viewport.zw;
}
fn xe_edge_connection(a: u32, b: u32, delta: vec2i) -> f32 {
  let ea = vec4f(f32((a >> 6u) & 3u), f32((a >> 4u) & 3u),
    f32((a >> 2u) & 3u), f32(a & 3u)) / 3.0;
  let eb = vec4f(f32((b >> 6u) & 3u), f32((b >> 4u) & 3u),
    f32((b >> 2u) & 3u), f32(b & 3u)) / 3.0;
  var weight = 1.0;
  if (delta.x < 0) { weight *= ea.x * eb.y; }
  if (delta.x > 0) { weight *= ea.y * eb.x; }
  if (delta.y < 0) { weight *= ea.z * eb.w; }
  if (delta.y > 0) { weight *= ea.w * eb.z; }
  return weight;
}
fn xe_guide_connection(edges: u32, distance: vec2f) -> f32 {
  let horizontal = select((edges >> 4u) & 3u, (edges >> 6u) & 3u, distance.x > 0.0);
  let vertical = select(edges & 3u, (edges >> 2u) & 3u, distance.y > 0.0);
  return select(f32(horizontal) / 3.0, 1.0, distance.x == 0.0) *
    select(f32(vertical) / 3.0, 1.0, distance.y == 0.0);
}
fn xe_plane_weight(a: vec3f, b: vec3f, normal: vec3f) -> f32 {
  let error = abs(dot(b - a, normal));
  let tolerance = max(0.002 * xe.effect.x, a.z * 0.002);
  if (error > tolerance * 4.0) {
    return 0.0;
  }
  let relative = error / max(tolerance, 1e-10);
  let weight = max(0.0, 1.0 - relative * 0.25);
  return weight * weight;
}
`;
export function xeGtaoFilterWgsl(mode: AmbientOcclusionMode, resolve: boolean): string {
  const profile = AO_PROFILES[mode];
  const load = profile.directional
    ? "xe_decode_directional(textureLoad(signal, pixel, 0).x)"
    : "vec4f(0.0, 0.0, 0.0, textureLoad(signal, pixel, 0).x)";
  const outputFormat = resolve ? profile.format : profile.rawFormat;
  const store = profile.directional ? "vec4u(xe_encode_directional(value.w, direction))" : "vec4f(value.w)";
  const shared = resolve
    ? ""
    : /* wgsl */ `
var<workgroup> shared_signal: array<vec4f, 100>;
var<workgroup> shared_guide: array<vec4u, 100>;
`;
  const body = resolve
    ? /* wgsl */ `
  let full_pixel = id.xy;
  if (any(full_pixel >= vec2u(xe.viewport.xy))) {
    return;
  }
  let source_depth = textureLoad(raw_depth, vec2i(full_pixel), 0);
  var value = vec4f(0.0, 0.0, -1.0, 1.0);
  ${profile.directional ? "var direction = vec3f(0.0, 0.0, -1.0);" : ""}
  if (source_depth > 0.0) {
    let z = xe_view_depth(source_depth);
    let position = xe_view_position((vec2f(full_pixel) + 0.5) * xe.viewport.zw, z);
    ${profile.directional ? /* wgsl */ `
    let at = vec2i(full_pixel);
    let hi = vec2i(xe.viewport.xy) - vec2i(1);
    let left = xe_view_depth(textureLoad(raw_depth, clamp(at + vec2i(-1, 0), vec2i(0), hi), 0));
    let right = xe_view_depth(textureLoad(raw_depth, clamp(at + vec2i(1, 0), vec2i(0), hi), 0));
    let top = xe_view_depth(textureLoad(raw_depth, clamp(at + vec2i(0, -1), vec2i(0), hi), 0));
    let bottom = xe_view_depth(textureLoad(raw_depth, clamp(at + vec2i(0, 1), vec2i(0), hi), 0));
    let full_edges = xe_edges(z, left, right, top, bottom);
    // Select the continuous one-sided derivatives before taking a single
    // cross product. Exact on a plane, edge preserving across depth jumps;
    // no four per-pixel tangent normalizations or extra normal texture.
    let center_uv = (vec2f(full_pixel) + 0.5) * xe.viewport.zw;
    let dx = select(position - xe_view_position(center_uv - vec2f(xe.viewport.z, 0.0), left),
      xe_view_position(center_uv + vec2f(xe.viewport.z, 0.0), right) - position, full_edges.y >= full_edges.x);
    let dy = select(position - xe_view_position(center_uv - vec2f(0.0, xe.viewport.w), top),
      xe_view_position(center_uv + vec2f(0.0, xe.viewport.w), bottom) - position, full_edges.w >= full_edges.z);
    let cross_normal = cross(dx, dy);
    let full_normal = cross_normal * inverseSqrt(max(dot(cross_normal, cross_normal), 1e-20));
    direction = full_normal;
    let full_edge_bits = (u32(round(full_edges.x * 2.9)) << 6u) |
      (u32(round(full_edges.y * 2.9)) << 4u) |
      (u32(round(full_edges.z * 2.9)) << 2u) | u32(round(full_edges.w * 2.9));
    ` : ""}
    // Scalar representatives follow the submitted four-phase cell offset;
    // directional representatives use the preferred top-left source.
    // Map full pixel centers to their actual source lattice before gathering.
    let phase = u32(xe.effect.w) & 3u;
    let offset = ${profile.directional ? "vec2f(0.0)" : "vec2f(f32(phase & 1u), f32(phase >> 1u))"};
    let coordinate = (vec2f(full_pixel) - offset) / ${profile.rate}.0;
    let lower = vec2i(floor(coordinate));
    var total = vec4f(0.0);
    var weight_sum = 0.0;
    ${profile.directional ? "var fallback = vec3f(0.0, 0.0, -1.0);" : ""}
    for (var tap = 0u; tap < 4u; tap++) {
      let pixel = lower + vec2i(i32(tap & 1u), i32(tap >> 1u));
      if (any(pixel < vec2i(0)) || any(pixel >= vec2i(textureDimensions(signal)))) {
        continue;
      }
      let guide = textureLoad(guides, pixel, 0);
      if ((guide.w & 256u) == 0u) {
        continue;
      }
      let source_xy = vec2f(f32(guide.x % u32(xe.viewport.x)), f32(guide.x / u32(xe.viewport.x)));
      let distance = (source_xy - vec2f(full_pixel)) / ${profile.rate}.0;
      let spatial = max(0.0, 1.0 - abs(distance.x)) * max(0.0, 1.0 - abs(distance.y));
      if (spatial <= 0.0) {
        continue;
      }
      let normal = xe_guide_normal(guide.z);
      let representative = xe_view_position((source_xy + 0.5) * xe.viewport.zw, bitcast<f32>(guide.y));
      let source_plane = xe_plane_weight(representative, position, normal);
      ${profile.directional ? /* wgsl */ `
      let connection = xe_edge_connection(full_edge_bits, guide.w, vec2i(sign(distance)));
      let normal_dot = max(dot(full_normal, normal), 0.0);
      let normal2 = normal_dot * normal_dot;
      let normal4 = normal2 * normal2;
      let normal8 = normal4 * normal4;
      let normal_weight = normal8 * normal8;
      let target_plane = xe_plane_weight(position, representative, full_normal);
      let weight = spatial * min(target_plane, source_plane) * normal_weight * mix(0.25, 1.0, connection);
      ` : /* wgsl */ `
      let connection = xe_guide_connection(guide.w, distance);
      let weight = spatial * source_plane * mix(0.25, 1.0, connection);
      `}
      total += ${load} * weight;
      ${profile.directional ? "fallback += normal * weight;" : ""}
      weight_sum += weight;
    }
    if (weight_sum > 1e-6) {
      value = total / weight_sum;
      ${profile.directional ? "direction = normalize(select(fallback, value.xyz, dot(value.xyz, value.xyz) > 1e-8));" : ""}
    }
  }
  ${!profile.directional ? "value.w = max(0.03, pow(clamp(value.w, 0.0, 1.0), xe.main.z));" : ""}
  // Linear scalar accumulation precedes the contrast curve and strength.
  value.w = clamp(1.0 - xe.output_control.x * (1.0 - value.w), 0.0, 1.0);
  textureStore(output_ao, vec2i(full_pixel), ${store});
`
    : /* wgsl */ `
  let size = vec2i(textureDimensions(signal));
  let origin = vec2i(group.xy * 8u) - vec2i(1);
  for (var index = lane; index < 100u; index += 64u) {
    let pixel = clamp(origin + vec2i(i32(index % 10u), i32(index / 10u)), vec2i(0), size - vec2i(1));
    shared_signal[index] = ${load};
    shared_guide[index] = textureLoad(guides, pixel, 0);
  }
  workgroupBarrier();
  if (any(id.xy >= vec2u(size))) {
    return;
  }
  let center_index = (id.y % 8u + 1u) * 10u + id.x % 8u + 1u;
  let center_guide = shared_guide[center_index];
  var value = shared_signal[center_index];
  let normal = xe_guide_normal(center_guide.z);
  ${profile.directional ? "var direction = normal;" : ""}
  if ((center_guide.w & 256u) != 0u) {
    let position = xe_view_position(xe_guide_uv(center_guide), bitcast<f32>(center_guide.y));
    var total = vec4f(0.0);
    var weight_sum = 0.0;
    for (var y = 0u; y < 3u; y++) {
      for (var x = 0u; x < 3u; x++) {
        let sample_index = (id.y % 8u + y) * 10u + id.x % 8u + x;
        let guide = shared_guide[sample_index];
        let sample_value = shared_signal[sample_index];
        var weight = 0.0;
        if ((guide.w & 256u) != 0u) {
          let sample_normal = xe_guide_normal(guide.z);
          let sample_position = xe_view_position(xe_guide_uv(guide), bitcast<f32>(guide.y));
          let distance = vec2f(f32(x) - 1.0, f32(y) - 1.0);
          // Equal weights integrate the nine fixed scalar strata; geometry
          // qualification remains depth-plane/normal aware.
          weight = exp(-0.5 * dot(distance, distance)) *
            min(xe_plane_weight(position, sample_position, normal),
              xe_plane_weight(sample_position, position, sample_normal)) *
            pow(max(dot(normal, sample_normal), 0.0), 16.0) *
            xe_edge_connection(center_guide.w, guide.w, vec2i(i32(x) - 1, i32(y) - 1));
        }
        total += sample_value * weight;
        weight_sum += weight;
      }
    }
    value = total / max(weight_sum, 1e-10);
    ${profile.directional ? "direction = normalize(select(normal, value.xyz, dot(value.xyz, value.xyz) > 1e-8));" : ""}
  }
  textureStore(output_ao, vec2i(id.xy), ${store});
`;
  const referenceResolve = /* wgsl */ `
  if (any(id.xy >= vec2u(xe.viewport.xy))) {
    return;
  }
  let pixel = vec2i(id.xy);
  var value = xe_decode_directional(textureLoad(signal, pixel, 0).x);
  var direction = normalize(value.xyz);
  if (textureLoad(raw_depth, pixel, 0) <= 0.0 || (textureLoad(guides, pixel, 0).w & 256u) == 0u) {
    value.w = 1.0;
    direction = vec3f(0.0, 0.0, -1.0);
  }
  value.w = clamp(1.0 - xe.output_control.x * (1.0 - value.w), 0.0, 1.0);
  textureStore(output_ao, pixel, vec4u(xe_encode_directional(value.w, direction)));
`;
  return /* wgsl */ `
${XE_GTAO_PREP_UNIFORM_WGSL}
${profile.directional ? XE_GTAO_DIRECTIONAL_WGSL : ""}
${XE_GTAO_GUIDE_WGSL}
${resolve ? XE_GTAO_NORMAL_MATH_WGSL : ""}
@group(0) @binding(1) var signal: texture_2d<${profile.directional ? "u32" : "f32"}>;
@group(0) @binding(2) var guides: texture_2d<u32>;
@group(0) @binding(3) var output_ao: texture_storage_2d<${outputFormat}, write>;
${resolve ? "@group(0) @binding(4) var raw_depth: texture_depth_2d;" : ""}
${shared}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(workgroup_id) group: vec3u,
        @builtin(local_invocation_index) lane: u32) {
${resolve && profile.rate === 1 ? referenceResolve : body}
}
`;
}

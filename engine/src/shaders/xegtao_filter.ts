import { XE_GTAO_NORMAL_MATH_WGSL } from "./xegtao_preparation.js";
import { XE_GTAO_PREP_UNIFORM_WGSL } from "../render/ao/XeGtaoPreparationAbi.js";
import { XE_GTAO_DIRECTIONAL_WGSL } from "../render/ao/XeGtaoDirectionalAbi.js";
import { AO_PROFILES, type AmbientOcclusionMode } from "../render/ao/AmbientOcclusionSettings.js";

const GUIDE = /* wgsl */ `
fn xe_guide_normal(bits: u32) -> vec3f {
  return normalize(vec3f(f32(bits & 2047u) / 2047.0, f32((bits >> 11u) & 2047u) / 2047.0,
    f32(bits >> 22u) / 1023.0) * 2.0 - 1.0);
}
fn xe_guide_uv(guide: vec4u) -> vec2f {
  let pixel = vec2u(guide.x % u32(xe.viewport.x), guide.x / u32(xe.viewport.x));
  return (vec2f(pixel) + 0.5) * xe.viewport.zw;
}
fn xe_plane_weight(a: vec3f, b: vec3f, normal: vec3f) -> f32 {
  let error = abs(dot(b - a, normal));
  let tolerance = max(0.001 * xe.effect.x, a.z * 0.005);
  if (error > tolerance * 4.0) {
    return 0.0;
  }
  return exp(-error / max(tolerance, 1e-10));
}
`;
export function xeGtaoFilterWgsl(mode: AmbientOcclusionMode, resolve: boolean): string {
  const profile = AO_PROFILES[mode];
  const load = profile.directional
    ? "xe_decode_directional(textureLoad(signal, pixel, 0).x)"
    : "vec4f(0.0, 0.0, 0.0, textureLoad(signal, pixel, 0).x)";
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
    ${
      profile.directional
        ? `let at = vec2i(full_pixel);
    let hi = vec2i(xe.viewport.xy) - vec2i(1);
    let left = xe_view_depth(textureLoad(raw_depth, clamp(at + vec2i(-1, 0), vec2i(0), hi), 0));
    let right = xe_view_depth(textureLoad(raw_depth, clamp(at + vec2i(1, 0), vec2i(0), hi), 0));
    let top = xe_view_depth(textureLoad(raw_depth, clamp(at + vec2i(0, -1), vec2i(0), hi), 0));
    let bottom = xe_view_depth(textureLoad(raw_depth, clamp(at + vec2i(0, 1), vec2i(0), hi), 0));
    let uv = (vec2f(full_pixel) + 0.5) * xe.viewport.zw;
    let full_normal = xe_normal(position,
      xe_view_position(uv - vec2f(xe.viewport.z, 0.0), left),
      xe_view_position(uv + vec2f(xe.viewport.z, 0.0), right),
      xe_view_position(uv - vec2f(0.0, xe.viewport.w), top),
      xe_view_position(uv + vec2f(0.0, xe.viewport.w), bottom), xe_edges(z, left, right, top, bottom));
    direction = full_normal;`
        : ""
    }
    // Main representatives are the top-left full pixel of each rate cell.
    // Their centers are rate*w + .5, not rate*(w + .5): avoid a quarter
    // work-texel phase error that blurs contacts under reconstruction.
    let coordinate = vec2f(full_pixel) / ${profile.rate}.0;
    let lower = vec2i(floor(coordinate));
    let fraction = fract(coordinate);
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
      let normal = xe_guide_normal(guide.z);
      let representative = xe_view_position(xe_guide_uv(guide), bitcast<f32>(guide.y));
      let spatial = select(1.0 - fraction.x, fraction.x, (tap & 1u) != 0u) *
        select(1.0 - fraction.y, fraction.y, (tap & 2u) != 0u);
      let weight = spatial * xe_plane_weight(position, representative, normal)${profile.directional ? " * pow(max(dot(full_normal, normal), 0.0), 8.0)" : ""};
      total += ${load} * weight;
      ${profile.directional ? "fallback += normal * weight;" : ""}
      weight_sum += weight;
    }
    if (weight_sum > 1e-6) {
      value = total / weight_sum;
      ${profile.directional ? "direction = normalize(select(fallback, value.xyz, dot(value.xyz, value.xyz) > 1e-8));" : ""}
    }
  }
  // Raw and all filters use normalized visibility. Strength is applied once.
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
          weight = ${mode === "fast" ? "1.0" : "exp(-0.5 * dot(distance, distance))"} *
            xe_plane_weight(position, sample_position, normal) * pow(max(dot(normal, sample_normal), 0.0), 8.0);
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
${GUIDE}
${profile.directional && resolve ? XE_GTAO_NORMAL_MATH_WGSL : ""}
@group(0) @binding(1) var signal: texture_2d<${profile.directional ? "u32" : "f32"}>;
@group(0) @binding(2) var guides: texture_2d<u32>;
@group(0) @binding(3) var output_ao: texture_storage_2d<${profile.format}, write>;
${resolve ? "@group(0) @binding(4) var raw_depth: texture_depth_2d;" : ""}
${shared}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(workgroup_id) group: vec3u,
        @builtin(local_invocation_index) lane: u32) {
${resolve && profile.rate === 1 ? referenceResolve : body}
}
`;
}

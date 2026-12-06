import { SSSR_COMMON_WGSL } from "./sssr_common.js";
import { SSSR_INDIRECT_LAYOUT_WGSL } from "../../render/reflections/SssrAbi.js";

export const SSSR_FINISH_WGSL = /* wgsl */ `
${SSSR_COMMON_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
@group(1) @binding(0) var opaque_radiance: texture_2d<f32>;
@group(1) @binding(1) var base_signal: texture_2d<f32>;
@group(1) @binding(2) var coat_signal: texture_2d<f32>;
@group(1) @binding(3) var output_radiance: texture_storage_2d<rgba16float, write>;
@group(1) @binding(4) var identity: texture_2d<u32>;
@group(1) @binding(5) var<storage, read> work_args: SssrIndirectWork;
@group(1) @binding(6) var<storage, read> union_tile_bits: array<u32>;
struct Reconstruction {
  // Confidence-premultiplied hit radiance per lobe and its reconstructed confidence.
  base: vec3f,
  coat: vec3f,
  base_weight: f32,
  coat_weight: f32,
  base_confidence: f32,
  coat_confidence: f32,
}
fn reconstruct(pixel: vec2u, receiver: SssrReceiver) -> Reconstruction {
  var result: Reconstruction;
  let current_id = textureLoad(identity, vec2i(pixel), 0);
  let uv = sssr_uv(vec2i(pixel));
  let position = sssr_unproject(vec3f(uv, sssr_depth(vec2i(pixel))), frame.inv_projection);
  let normal_base = sssr_normalize(receiver.base.xyz);
  let normal_coat = sssr_normalize(receiver.coat.xyz);
  let view_normal = sssr_normalize((frame.view * vec4f(normal_base, 0.0)).xyz);
  let coordinate = (vec2f(pixel) + vec2f(0.5)) / f32(frame.work.z) - vec2f(0.5);
  let lower = vec2i(floor(coordinate));
  let weights = sssr_bilinear_weights(fract(coordinate));
  // Fixed 2x2 joint-bilateral reconstruction. Full-rate degenerates to its
  // exact center. Never interpolate reflection colors across surface IDs.
  for (var tap = 0u; tap < 4u; tap++) {
    let sample_pixel = lower + vec2i(i32(tap & 1u), i32(tap >> 1u));
    if (any(sample_pixel < vec2i(0)) || any(sample_pixel >= vec2i(frame.work.xy))) {
      continue;
    }
    let surface = work_surface[sssr_work_index(vec2u(sample_pixel))];
    if (surface.z <= 0.0 || any(sssr_work_identity(surface) != current_id)) {
      continue;
    }
    let sample_position = sssr_unproject(vec3f(sssr_uv(vec2i(sssr_work_pixel(surface))), surface.z), frame.inv_projection);
    let plane_error = abs(dot(sample_position - position, view_normal));
    let depth_weight = exp(-plane_error / max(frame.settings.y, abs(position.z) * 0.005));
    let base_guide = vec4f(unpack2x16float(surface.base.x), unpack2x16float(surface.base.y));
    let coat_guide = vec4f(unpack2x16float(surface.coat.x), unpack2x16float(surface.coat.y));
    if (base_guide.w >= 0.0 && dot(normal_base, sssr_normalize(base_guide.xyz)) > 0.9 &&
        abs(receiver.base.w - base_guide.w) < 0.1 && plane_error < max(frame.settings.y * 4.0, abs(position.z) * 0.02)) {
      let sample_value = textureLoad(base_signal, sample_pixel, 0);
      // Confidence weights color trust; a zero-confidence (miss) sample carries no
      // radiance and its baseline share is kept, so it never produces a black hole.
      let weight = weights[tap] * depth_weight * pow(max(dot(normal_base, sssr_normalize(base_guide.xyz)), 0.0), 16.0) *
        exp(-abs(receiver.base.w - base_guide.w) * 20.0) * (0.5 + 0.5 * sample_value.a);
      result.base += sample_value.rgb * weight;
      result.base_confidence += saturate(sample_value.a) * weight;
      result.base_weight += weight;
    }
    if (frame.physical.z == 2.0 && coat_guide.w >= 0.0 && dot(normal_coat, sssr_normalize(coat_guide.xyz)) > 0.9 &&
        abs(receiver.coat.w - coat_guide.w) < 0.1 && plane_error < max(frame.settings.y * 4.0, abs(position.z) * 0.02)) {
      let sample_value = textureLoad(coat_signal, sample_pixel, 0);
      let weight = weights[tap] * depth_weight * pow(max(dot(normal_coat, sssr_normalize(coat_guide.xyz)), 0.0), 16.0) *
        exp(-abs(receiver.coat.w - coat_guide.w) * 20.0) * (0.5 + 0.5 * sample_value.a);
      result.coat += sample_value.rgb * weight;
      result.coat_confidence += saturate(sample_value.a) * weight;
      result.coat_weight += weight;
    }
  }
  result.base /= max(result.base_weight, 1e-10);
  result.coat /= max(result.coat_weight, 1e-10);
  result.base_confidence /= max(result.base_weight, 1e-10);
  result.coat_confidence /= max(result.coat_weight, 1e-10);
  return result;
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (!sssr_valid_pixel(id.xy)) {
    return;
  }
  let pixel = vec2i(id.xy);
  let tiles_x = (frame.work.x + 7u) / 8u;
  let work_tile = (id.xy / frame.work.z) >> vec2u(3u);
  let tile_flat = work_tile.y * tiles_x + work_tile.x;
  let tile_active = work_args.total_rays != 0u &&
    ((union_tile_bits[tile_flat >> 5u] & (1u << (tile_flat & 31u))) != 0u);
  if (!tile_active) {
    textureStore(output_radiance, pixel, textureLoad(opaque_radiance, pixel, 0));
    return;
  }
  let rec_index = sssr_index(id.xy);
  let flags = sssr_receiver_flags(rec_index);
  let base_needed = (flags & 3u) == 3u && sssr_receiver_alpha(rec_index, 0u) < frame.settings.x;
  let coat_needed = frame.physical.z == 2.0 && (flags & 5u) == 5u && sssr_receiver_alpha(rec_index, 1u) < frame.settings.x;
  let hdr = textureLoad(opaque_radiance, pixel, 0);
  var color = hdr.rgb;
  if ((base_needed || coat_needed) && textureLoad(identity, pixel, 0).x < 0xfffffffdu) {
    let receiver = sssr_receiver(rec_index);
    let signal = reconstruct(id.xy, receiver);
    // Baseline is a combined Native product. If either demanded lobe lacks a
    // qualified sample, retain the original HDR exactly rather than subtracting
    // an unmatched baseline or evaluating the material BRDF a second time.
    if ((!base_needed || signal.base_weight > 1e-8) && (!coat_needed || signal.coat_weight > 1e-8)) {
      // Signals are confidence-premultiplied hits. Replace only the confident
      // fraction of the Native baseline (which carries GI sky visibility) and keep
      // the rest; a miss therefore never injects the unoccluded environment.
      // Baseline is one combined product, so the replaced fraction is the
      // response-weighted lobe confidence (exact when a single lobe is demanded).
      let replacement = sssr_to2020(receiver.response.xyz * sssr_to709(signal.base) +
        receiver.response.w * sssr_to709(signal.coat));
      let base_share = select(0.0, sssr_luma(receiver.response.xyz), base_needed);
      let coat_share = select(0.0, receiver.response.w, coat_needed);
      let replaced = saturate((base_share * signal.base_confidence + coat_share * signal.coat_confidence) /
        max(base_share + coat_share, 1e-10));
      color += frame.settings.w * (replacement - replaced * receiver.baseline.xyz);
    }
  }
  textureStore(output_radiance, pixel, vec4f(color, hdr.a));
}
`;

import { viewInstanceBindingsWgsl } from "../gpu/ViewInstanceAbi.js";
import { XE_GTAO_PREP_UNIFORM_WGSL } from "../render/ao/XeGtaoPreparationAbi.js";
import { NATIVE_TEMPORAL_SEED_VIEW_WGSL } from "../gpu/FinalPixelAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import { VIEW_INSTANCE_VALUE_WGSL } from "../gpu/ViewInstanceAbi.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../gpu/GpuVisibilityKeyAbi.js";
import { XE_GTAO_GUIDE_WGSL } from "./xegtao_filter.js";
import { XE_GTAO_NORMAL_MATH_WGSL } from "./xegtao_preparation.js";

/** Local scalar AO reconstruction, informed by Falcor SVGF reprojection.
 * Four qualified bilinear history taps, moments, bounded sample count and
 * geometric neighborhood clipping. One 8x8 pass, no atomics/shared storage. */
export const XE_GTAO_TEMPORAL_WGSL = /* wgsl */ `
${XE_GTAO_PREP_UNIFORM_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${VIEW_INSTANCE_VALUE_WGSL}
${GPU_VISIBILITY_KEY_WGSL}
${XE_GTAO_NORMAL_MATH_WGSL}
${XE_GTAO_GUIDE_WGSL}
@group(0) @binding(1) var current_signal: texture_2d<f32>;
@group(0) @binding(2) var current_guide: texture_2d<u32>;
@group(0) @binding(3) var previous_signal: texture_2d<f32>;
@group(0) @binding(4) var previous_guide: texture_2d<u32>;
@group(0) @binding(5) var previous_identity: texture_2d<u32>;
@group(0) @binding(6) var visibility: texture_2d<u32>;
@group(0) @binding(7) var<storage, read> work: ViewClusterQueueRead;
${viewInstanceBindingsWgsl("instances",0,8)}
struct AoTemporalView {
  control: vec4u, // valid, reserved
  previous_inverse_projection: mat4x4f,
  previous_inverse_view: mat4x4f,
}
@group(0) @binding(9) var<uniform> temporal: AoTemporalView;
@group(0) @binding(10) var output_signal: texture_storage_2d<rgba16float, write>;
@group(0) @binding(11) var output_guide: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(12) var output_identity: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(13) var<uniform> seed_view: NativeTemporalSeedView;
fn ao_lineage(instance: EEngineInstanceRecord, instance_slot: u32) -> vec4u {
  return vec4u(instance_slot + 1u, instance.instance_lifetime_generation,
    eengine_instance_geometry_generation(instance), instance.geometry_record_index);
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(current_signal);
  if (any(id.xy >= size)) { return; }
  let pixel = vec2i(id.xy);
  let guide = textureLoad(current_guide, pixel, 0);
  let source_pixel = vec2u(guide.x % u32(xe.viewport.x), guide.x / u32(xe.viewport.x));
  let decoded = eengine_visibility_key_decode(textureLoad(visibility, vec2i(source_pixel), 0).xy);
  if ((guide.w & 256u) == 0u || decoded.valid == 0u || work.control.generation == 0u || work.control.status != 0u) {
    textureStore(output_signal, pixel, vec4f(1.0, 1.0, 0.0, 0.0));
    textureStore(output_guide, pixel, vec4u(0u));
    textureStore(output_identity, pixel, vec4u(0u));
    return;
  }
  if (decoded.instance_slot >= view_instance_count()) {
    textureStore(output_signal, pixel, vec4f(1.0, 1.0, 0.0, 0.0));
    textureStore(output_guide, pixel, vec4u(0u));
    textureStore(output_identity, pixel, vec4u(0u));
    return;
  }
  let slot = decoded.instance_slot;
  if (view_instance_generation(slot) != work.control.generation) {
    textureStore(output_signal, pixel, vec4f(1.0, 1.0, 0.0, 0.0));
    textureStore(output_guide, pixel, vec4u(0u));
    textureStore(output_identity, pixel, vec4u(0u));
    return;
  }
  let instance = world_instance_source(slot);
  let lineage = ao_lineage(instance, decoded.instance_slot);
  let position = xe_view_position(xe_guide_uv(guide), bitcast<f32>(guide.y));
  let current_world = seed_view.current_inverse_view * vec4f(position * vec3f(1.0, 1.0, -1.0), 1.0);
  let previous_world = eengine_instance_previous_from_current(instance) * current_world;
  let previous_view = seed_view.previous_view * previous_world;
  let previous_clip = seed_view.previous_projection * previous_view;
  let normal = xe_guide_normal(guide.z);
  let world_normal = normalize((seed_view.current_inverse_view * vec4f(normal * vec3f(1.0, 1.0, -1.0), 0.0)).xyz);
  // For rigid/affine motion, plane normal maps by inverse-transpose. Reject
  // invalid deformation motion via the shared Instance ABI rather than camera-only motion.
  let motion_x = world_instance_normal(slot, true, 0u);
  let determinant = motion_x.w;
  let previous_normal = normalize((motion_x.xyz * world_normal.x +
    world_instance_normal(slot, true, 1u).xyz * world_normal.y + world_instance_normal(slot, true, 2u).xyz * world_normal.z) /
    select(1.0, determinant, abs(determinant) > 1e-12));
  let current = clamp(textureLoad(current_signal, pixel, 0).x, 0.0, 1.0);
  var minimum = current; var maximum = current;
  var moment1 = 0.0; var moment2 = 0.0; var local_weight = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let at = clamp(pixel + vec2i(x, y), vec2i(0), vec2i(size) - 1);
      let other = textureLoad(current_guide, at, 0);
      if ((other.w & 256u) == 0u) { continue; }
      let other_normal = xe_guide_normal(other.z);
      let other_position = xe_view_position(xe_guide_uv(other), bitcast<f32>(other.y));
      if (dot(normal, other_normal) < 0.9 || xe_plane_weight(position, other_position, normal) < 0.1) { continue; }
      let value = textureLoad(current_signal, at, 0).x;
      minimum = min(minimum, value); maximum = max(maximum, value);
      moment1 += value; moment2 += value * value; local_weight += 1.0;
    }
  }
  let local_mean = moment1 / max(1.0, local_weight);
  let sigma = sqrt(max(0.0, moment2 / max(1.0, local_weight) - local_mean * local_mean));
  var old = vec4f(0.0); var sum = 0.0;
  if (temporal.control.x != 0u && seed_view.control.z != 0u &&
      eengine_instance_motion_valid(instance) && instance.dynamic_revision == 0u && abs(determinant) > 1e-12 &&
      previous_clip.w > 1e-6 && previous_clip.z >= 0.0 && previous_clip.z <= previous_clip.w) {
    let uv = previous_clip.xy / previous_clip.w * vec2f(0.5, -0.5) + 0.5;
    let prior_phase = (u32(xe.effect.w) + 3u) & 3u;
    let prior_offset = vec2f(f32(prior_phase & 1u), f32(prior_phase >> 1u));
    let coordinate = (uv * xe.viewport.xy - 0.5 - prior_offset) * 0.5;
    let lower = vec2i(floor(coordinate)); let fraction = fract(coordinate);
    for (var tap = 0u; tap < 4u; tap++) {
      let at = lower + vec2i(i32(tap & 1u), i32(tap >> 1u));
      if (any(at < vec2i(0)) || any(at >= vec2i(size))) { continue; }
      let prior_guide = textureLoad(previous_guide, at, 0);
      if ((prior_guide.w & 256u) == 0u || any(textureLoad(previous_identity, at, 0) != lineage)) { continue; }
      let depth = bitcast<f32>(prior_guide.y);
      let prior_normal = xe_guide_normal(prior_guide.z);
      let prior_uv = xe_guide_uv(prior_guide);
      let ray = temporal.previous_inverse_projection * vec4f(prior_uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 1.0, 1.0);
      let prior_view_position = vec3f(ray.xy / max(abs(ray.z), 1e-8) * depth, -depth);
      let prior_world_position = temporal.previous_inverse_view * vec4f(prior_view_position, 1.0);
      let plane_error = abs(dot(previous_world.xyz - prior_world_position.xyz, prior_normal));
      let tolerance = max(0.002 * xe.effect.x, -previous_view.z * 0.001);
      if (plane_error > tolerance || dot(previous_normal, prior_normal) < 0.95) { continue; }
      let weight = select(1.0 - fraction.x, fraction.x, (tap & 1u) != 0u) *
        select(1.0 - fraction.y, fraction.y, (tap & 2u) != 0u);
      old += textureLoad(previous_signal, at, 0) * weight; sum += weight;
    }
  }
  var value = current; var second_moment = current * current; var count = 1.0;
  if (sum > 0.01) {
    old /= sum;
    // Keep genuine accumulated sample variation inside a geometry-qualified
    // envelope; reset the count when a dynamic occluder changes the local signal.
    let lower = max(minimum - 0.1, local_mean - 3.0 * sigma - 0.05);
    let upper = min(maximum + 0.1, local_mean + 3.0 * sigma + 0.05);
    let clamped = clamp(old.x, lower, upper);
    count = min(64.0, old.z + 1.0);
    if (abs(clamped - old.x) > 0.05) { count = min(count, 4.0); }
    let alpha = max(1.0 / count, 1.0 / 64.0);
    value = mix(clamped, current, alpha);
    second_moment = mix(old.y, current * current, alpha);
  }
  textureStore(output_signal, pixel, vec4f(value, second_moment, count, sum));
  textureStore(output_guide, pixel, vec4u(guide.xy, xe_pack_normal(world_normal), guide.w));
  textureStore(output_identity, pixel, lineage);
}
`;

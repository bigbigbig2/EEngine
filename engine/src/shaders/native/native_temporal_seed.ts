import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import {
  NATIVE_TEMPORAL_HASHED_COVERAGE_BIT,
  NATIVE_TEMPORAL_SEED_VIEW_WGSL,
  NATIVE_TEMPORAL_SKY_SENTINEL,
  TEMPORAL_SEED_CODEC_WGSL,
  temporalMotionHelperWgsl
} from "../../gpu/FinalPixelAbi.js";

/** Zero-geometry empty-scene writer: stamps sky sentinel into r32uint identity and valid response. */
export const NATIVE_TEMPORAL_SKY_CLEAR_WGSL = /* wgsl */ `
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
@group(0) @binding(0) var<uniform> view: NativeTemporalSeedView;
@group(0) @binding(1) var temporal_response: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(2) var temporal_identity: texture_storage_2d<r32uint, write>;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= view.control.xy)) {
    return;
  }
  let pixel = vec2i(id.xy);
  textureStore(temporal_response, pixel, vec4f(0.0, select(0.0, 1.0, view.control.z != 0u), 0.0, select(16.0 / 255.0, 0.0, view.control.z != 0u)));
  textureStore(temporal_identity, pixel, vec4u(${NATIVE_TEMPORAL_SKY_SENTINEL}u, 0u, 0u, 0u));
}
`;

/**
 * Lossless factorized temporal classification consumer.
 * Reads depth + r32uint identity + ping-pong instance_revs + analytic SeedView (+ optional
 * dynamic_velocity & source_instances for moving/wind/foliage pixels) and preserves exact
 * 128-bit hard/soft revision comparison and 4-neighbour threshold-mask coverage semantics.
 */
export const NATIVE_TEMPORAL_SEED_CLASSIFY_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}
@group(0) @binding(0) var dynamic_velocity: texture_2d<u32>;
@group(0) @binding(1) var response: texture_2d<f32>;
@group(0) @binding(2) var identity: texture_2d<u32>;
@group(0) @binding(3) var previous_identity: texture_2d<u32>;
@group(0) @binding(4) var mask: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(5) var scene_depth: texture_depth_2d;
@group(0) @binding(6) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(7) var<storage, read> instance_revs: array<vec4u>;
@group(0) @binding(8) var<storage, read> source_instances: array<EEngineInstanceRecord>;

${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "dynamic_velocity",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances"
})}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(identity);
  if (any(id.xy >= size)) {
    return;
  }
  let pixel = vec2i(id.xy);
  let depth = textureLoad(scene_depth, pixel, 0);
  let curr_id = textureLoad(identity, pixel, 0).x;
  let reproj = temporal_reproject_pixel(id.xy, depth, curr_id);
  let current_response = textureLoad(response, pixel, 0);
  let valid = current_response.y > 0.5 && reproj.valid;
  var reactive = current_response.x;
  var bits = u32(round(current_response.w * 255.0));
  if (!valid) {
    bits |= 16u;
  }
  var hard = false;
  if (valid) {
    let uv = (vec2f(id.xy) + vec2f(0.5)) / vec2f(size) - reproj.motion;
    let prev_pixel = clamp(vec2i(uv * vec2f(size)), vec2i(0), vec2i(size) - 1);
    let prev_id = textureLoad(previous_identity, prev_pixel, 0).x;
    let current = temporal_identity_expand(curr_id, seed_view.rev_control.x, seed_view.rev_control.z);
    let previous = temporal_identity_expand(prev_id, seed_view.rev_control.y, seed_view.rev_control.z);
    hard = previous.x == current.x && (previous.y != current.y ||
      (previous.w == current.w && previous.z != current.z));
    if (previous.x != current.x) { bits |= 1u; }
    if (previous.y != current.y) { bits |= 2u; }
    if (previous.z != current.z) { bits |= 4u; }
    if (previous.w != current.w) { bits |= 8u; }
  }
  let hashed = current_response.z > 0.25 && current_response.z < 0.75;
  if (hashed) {
    bits |= ${NATIVE_TEMPORAL_HASHED_COVERAGE_BIT}u;
  }
  if (current_response.z > 0.75) {
    let offsets = array<vec2i, 4>(vec2i(-1, 0), vec2i(1, 0), vec2i(0, -1), vec2i(0, 1));
    for (var i = 0u; i < 4u; i++) {
      let neighbor_id = textureLoad(identity, clamp(pixel + offsets[i], vec2i(0), vec2i(size) - 1), 0).x;
      if (neighbor_id != curr_id) {
        reactive = max(reactive, 0.1);
      }
    }
  }
  textureStore(mask, pixel, vec4f(reactive, select(0.0, 1.0, valid),
    select(0.0, 1.0, hard), f32(bits) / 255.0));
}
`;

/** Response-only output for non-deferred Final Pixel Surface bins (unlit, diagnostic, bootstrap). */
export function nativeFinalPixelResponseWgsl(group = 0, binding = 8): string {
  return /* wgsl */ `
@group(${group}) @binding(${binding}) var temporal_response: texture_storage_2d<rgba8unorm, write>;
fn seed_response_write(pixel: vec2u, motion_valid: bool, reactive: f32, coverage_kind: f32) {
  textureStore(
    temporal_response,
    vec2i(pixel),
    vec4f(clamp(reactive, 0.0, 1.0), select(0.0, 1.0, motion_valid), coverage_kind, select(16.0 / 255.0, 0.0, motion_valid))
  );
}
fn seed_response_unassigned(pixel: vec2u, sky: bool) {
  textureStore(
    temporal_response,
    vec2i(pixel),
    vec4f(0.0, select(0.0, 1.0, sky), 0.0, select(16.0 / 255.0, 0.0, sky))
  );
}
`;
}

/** Local response output for isolated Surface fixtures without a Seed consumer. */
export function nativeResponseWgsl(enabled: boolean): string {
  return enabled
    ? `
@group(0) @binding(8) var native_response: texture_storage_2d<rgba8unorm, write>;
fn native_response_write(pixel: vec2i, alpha_mask: bool) {
  textureStore(native_response, pixel, vec4f(0.0, select(0.0, 1.0, alpha_mask), 0.0, 0.0));
}
`
    : "";
}

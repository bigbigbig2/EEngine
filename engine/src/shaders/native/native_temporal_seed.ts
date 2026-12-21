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
 * M6 §2.3 lightweight (< 0.08 ms) pre-GBuffer de-occlusion MIP safety factor `d_safe in [0, 1]`.
 * Compares current depth + r32uint instance identity against reprojected previous_identity & previous_depth:
 * newly revealed / offscreen / ID-mismatched / depth-disoccluded pixels output `0.0` (forcing gradScale = 1.0
 * in deferred/VisBuffer shading so frame-0 disocclusion never aliases), while converged surfaces output `1.0`.
 */
export const NATIVE_TEMPORAL_MIP_DISOCCLUSION_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}

@group(0) @binding(0) var scene_depth: texture_depth_2d;
@group(0) @binding(1) var previous_depth: texture_depth_2d;
@group(0) @binding(2) var current_identity: texture_2d<u32>;
@group(0) @binding(3) var previous_identity: texture_2d<u32>;
@group(0) @binding(4) var dynamic_velocity: texture_2d<u32>;
@group(0) @binding(5) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(6) var<storage, read> instance_revs: array<vec4u>;
@group(0) @binding(7) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(0) @binding(8) var mip_safety_out: texture_storage_2d<r8unorm, write>;

${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "dynamic_velocity",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances"
})}

fn mip_prev_view_depth(d: f32) -> f32 {
  let p22 = seed_view.previous_projection[2].z;
  let p32 = seed_view.previous_projection[3].z;
  let denom = d + p22;
  if (!(d > 0.0) || !(denom > 1e-7) || !(p32 > 0.0)) {
    return 1e9;
  }
  return p32 / denom;
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(current_identity);
  if (any(id.xy >= size)) {
    return;
  }
  let pixel = vec2i(id.xy);
  let max_coord = vec2i(size) - vec2i(1);
  if (seed_view.control.z == 0u) {
    textureStore(mip_safety_out, pixel, vec4f(0.0));
    return;
  }
  let depth = textureLoad(scene_depth, pixel, 0);
  if (!(depth > 0.0)) {
    textureStore(mip_safety_out, pixel, vec4f(1.0));
    return;
  }
  let curr_id = textureLoad(current_identity, pixel, 0).x;
  let reproj = temporal_reproject_pixel(id.xy, depth, curr_id);
  if (!reproj.valid) {
    textureStore(mip_safety_out, pixel, vec4f(0.0));
    return;
  }
  let uv = (vec2f(id.xy) + vec2f(0.5)) / vec2f(size);
  let prev_uv = uv - reproj.motion;
  if (any(prev_uv < vec2f(0.0)) || any(prev_uv >= vec2f(1.0))) {
    textureStore(mip_safety_out, pixel, vec4f(0.0));
    return;
  }
  let prev_pos = prev_uv * vec2f(size) - vec2f(0.5);
  let base = vec2i(floor(prev_pos));
  var id_match = false;
  var best_prev_z = 1e9;
  let exp_z = reproj.expected_depth;
  for (var dy = 0; dy <= 1; dy++) {
    for (var dx = 0; dx <= 1; dx++) {
      let c = clamp(base + vec2i(dx, dy), vec2i(0), max_coord);
      if (textureLoad(previous_identity, c, 0).x == curr_id) {
        id_match = true;
      }
      let pz = mip_prev_view_depth(textureLoad(previous_depth, c, 0));
      if (abs(pz - exp_z) < abs(best_prev_z - exp_z)) {
        best_prev_z = pz;
      }
    }
  }
  if (!id_match) {
    textureStore(mip_safety_out, pixel, vec4f(0.0));
    return;
  }
  let depth_ok = !(exp_z > 0.0) || abs(exp_z - best_prev_z) <= max(0.035 * max(exp_z, best_prev_z), 0.002);
  textureStore(mip_safety_out, pixel, vec4f(select(0.0, 1.0, depth_ok)));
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

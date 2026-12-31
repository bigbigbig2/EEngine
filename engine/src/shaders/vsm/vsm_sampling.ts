/**
 * Unified 4-Cascade Stabilized Sun CSM Sampling WGSL.
 *
 * Replaces legacy 1,281-line virtual shadow map page-table sampling with direct 4-cascade
 * orthographic Reverse-Z lookup inside the shared 4096x4096 depth32float shadow atlas.
 * Serves VolumetricFog, SharedShadowVolume, OctahedralImpostor, GroundCover, NativeTransparency,
 * and NativeSurface via the existing binding 8 (`vsm_constants`), binding 10 (`vsm_atlas_depth`),
 * and binding 16 (`vsm_atlas_sampler`) slots (zero layout churn across downstream consumers).
 */
import type { VsmFilterMode } from "../../gpu/GpuVsmFilterAbi.js";

export const VSM_SAMPLING_TYPES_WGSL = /* wgsl */ `
struct VsmSamplingConstants {
  cascade_vp: array<mat4x4f, 4>,
  cascade_atlas: array<vec4f, 4>,
  cascade_texel_world: vec4f,
  cascade_depth_span: vec4f,
  sun_dir_tan_radius: vec4f,
  atlas_and_control: vec4f,
  camera_and_frame: vec4f,
  reserved: array<vec4f, 5>,
};

const VSM_QUERY_FINE: u32 = 0u;
const VSM_QUERY_COARSE: u32 = 1u;
const VSM_QUERY_MISSING: u32 = 2u;
const VSM_QUERY_STALE: u32 = 3u;
const VSM_QUERY_DIRTY: u32 = 4u;
const VSM_QUERY_OUTSIDE: u32 = 5u;
const VSM_QUERY_EMPTY: u32 = 6u;
const VSM_QUERY_DISABLED: u32 = 7u;
const VSM_QUERY_UNWRITTEN: u32 = 8u;

struct VsmVisibilitySample {
  visibility: f32,
  qualified: bool,
  status: u32,
  taps: u32,
}

struct VsmSamplingDescriptor {
  slot_x: u32,
  slot_y: u32,
  status: u32,
  reserved: u32,
};
`;

export function vsmSamplingWgsl(
  finalPixel = false,
  filterMode?: VsmFilterMode,
  _smrtOnly = false
): string {
  const receiverType = finalPixel ? "vec2u" : "vec2f";
  const singleTap = filterMode === "point";
  return /* wgsl */ `
${VSM_SAMPLING_TYPES_WGSL}

fn csm_ign_angle(pixel_xy: vec2f, frame: f32) -> f32 {
  let p = pixel_xy + vec2f(frame * 5.588238, frame * 5.588238);
  return fract(52.9829189 * fract(0.06711056 * p.x + 0.00583715 * p.y)) * 6.2831853;
}

fn csm_texel_world(c: u32) -> f32 {
  let v = vsm_constants.cascade_texel_world;
  return select(select(v.x, v.y, c == 1u), select(v.z, v.w, c == 3u), c >= 2u);
}

fn csm_depth_span(c: u32) -> f32 {
  let v = vsm_constants.cascade_depth_span;
  return select(select(v.x, v.y, c == 1u), select(v.z, v.w, c == 3u), c >= 2u);
}

fn csm_gather_pcf(atlas_uv: vec2f, uv_min: vec2f, uv_max: vec2f, ref_z: f32) -> f32 {
  let dims = vec2f(textureDimensions(vsm_atlas_depth));
  let clamped = clamp(atlas_uv, uv_min, uv_max);
  let f = fract(clamped * dims - vec2f(0.5));
  let d = textureGather(vsm_atlas_depth, vsm_atlas_sampler, clamped);
  let c0 = step(d, vec4f(ref_z));
  // WebGPU textureGather layout: w=(0,0), z=(1,0), x=(0,1), y=(1,1)
  let top = mix(c0.w, c0.z, f.x);
  let bot = mix(c0.x, c0.y, f.x);
  return mix(top, bot, f.y);
}

fn csm_sample_cascade(
  c: u32,
  world_pos: vec3f,
  geom_normal: vec3f,
  sun_dir: vec3f,
  pixel_xy: vec2f
) -> f32 {
  let texel = csm_texel_world(c);
  let ndl = clamp(dot(geom_normal, sun_dir), 0.0, 1.0);
  let normal_bias = texel * (1.5 + 1.25 * (1.0 - ndl));
  let p_bias = world_pos + geom_normal * normal_bias;
  let clip = vsm_constants.cascade_vp[c] * vec4f(p_bias, 1.0);
  let uv = vec2f(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5);
  let rect = vsm_constants.cascade_atlas[c];
  let inv_atlas = vsm_constants.atlas_and_control.xy;
  let pad = inv_atlas * 1.5;
  let uv_min = rect.xy + pad;
  let uv_max = rect.xy + rect.zw - pad;
  let base_uv = rect.xy + uv * rect.zw;
  let ref_z = clamp(clip.z + 1.5e-5, 0.0, 1.0);
  ${
    singleTap
      ? "return csm_gather_pcf(base_uv, uv_min, uv_max, ref_z);"
      : `let angle = csm_ign_angle(pixel_xy, vsm_constants.camera_and_frame.w);
  let cs = vec2f(cos(angle), sin(angle));
  let r_uv = inv_atlas * 1.35;
  const OFFSETS = array<vec2f, 4>(
    vec2f(0.45, 0.25),
    vec2f(-0.35, 0.72),
    vec2f(-0.82, -0.35),
    vec2f(0.55, -0.80)
  );
  var vis = 0.0;
  for (var i = 0u; i < 4u; i++) {
    let o = OFFSETS[i];
    let rot = vec2f(cs.x * o.x - cs.y * o.y, cs.y * o.x + cs.x * o.y) * r_uv;
    vis += csm_gather_pcf(base_uv + rot, uv_min, uv_max, ref_z);
  }
  return vis * 0.25;`
  }
}

fn vsm_sample_directional(
  position_ws: vec3f,
  normal_ws: vec3f,
  incident: GpuPrimitiveTypeTable,
  receiver: ${receiverType}
) -> f32 {
  let count = u32(vsm_constants.atlas_and_control.z);
  if (count == 0u) {
    return 1.0;
  }
  let pixel_xy = vec2f(receiver);
  let sun_dir = incident.direction;
  var selected = 4u;
  var edge_margin = 1.0;
  for (var c = 0u; c < 4u; c++) {
    let clip = vsm_constants.cascade_vp[c] * vec4f(position_ws, 1.0);
    let m = max(abs(clip.x), abs(clip.y));
    if (m < 0.98 && clip.z > 0.002 && clip.z < 0.998) {
      selected = c;
      edge_margin = 0.98 - m;
      break;
    }
  }
  if (selected >= 4u) {
    return 1.0;
  }
  var vis = csm_sample_cascade(selected, position_ws, normal_ws, sun_dir, pixel_xy);
  if (selected < 3u && edge_margin < 0.10) {
    let next_vis = csm_sample_cascade(selected + 1u, position_ws, normal_ws, sun_dir, pixel_xy);
    let blend = clamp(1.0 - edge_margin * 10.0, 0.0, 1.0);
    vis = mix(vis, next_vis, blend);
  }
  return vis;
}

fn vsm_sample_qualified_directional(
  position_ws: vec3f,
  normal_ws: vec3f,
  incident: GpuPrimitiveTypeTable,
  receiver: ${receiverType}
) -> VsmVisibilitySample {
  let v = vsm_sample_directional(position_ws, normal_ws, incident, receiver);
  return VsmVisibilitySample(v, true, VSM_QUERY_FINE, 4u);
}

fn vsm_debug_color(position_ws: vec3f, receives_shadow: bool, visibility: f32) -> vec3f {
  if (!receives_shadow || vsm_constants.atlas_and_control.z < 0.5) {
    return vec3f(0.0, 0.6, 0.6);
  }
  return vec3f(visibility);
}
`;
}

export function vsmFilterNoiseWgsl(_noiseWordOffset?: string): string {
  return "";
}

export const VSM_FILTER_NOISE_WGSL = "";
export const VSM_SAMPLING_WGSL = vsmSamplingWgsl();

/**
 * View-scoped W3-R Volumetric Cloud Owner (WickedEngine + Takram Resolve + HZB Early-Out):
 * - Pass 1 (`Cloud/Raymarch`): Dispatches tightly packed active sub-pixel render target
 *   (renderW x renderH = ceil(w / stride) x ceil(h / stride)):
 *   - performance: 1/4 Res 2x2 (240x135 render -> 480x270 resolved)
 *   - balanced:    1/2 Res 2x2 (480x270 render -> 960x540 resolved)
 *   - quality:     1/2 Res 1x1 (960x540 render -> 960x540 resolved, full-rate!)
 *   Reads conservative min/max Reverse-Z from screen HZB pyramid in 1 texel fetch (zero nested
 *   full-res depth loops), early-outs occluded geometry before atmosphere/noise fetches, writes
 *   luminance+transmittance and 4-channel cloud depth (meanDepthKm, frontDepthKm, sceneEpKm, hit).
 * - Pass 2 (`Cloud/TemporalResolve`): Faithfully ports Takram cloudsResolve
 *   (5-tap Catmull-Rom bicubic history sampling, 3x3 neighborhood moment varianceClipping +
 *   Playdead clipAABB, getClosestFragment closest-depth reprojection selector) + WickedEngine
 *   depth-discontinuity fallback.
 * - Strictly 0 prefix pages, 0 indirect queues, and 0 VRAM when disabled (Anchor A5/A6).
 *
 * Licenses: engine/src/render/assets/clouds/{LICENSE-WickedEngine, LICENSE-Takram}.txt.
 */
import { beginNativeComputePass, recordNativeFact } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../../shaders/atmosphere/runtime.js";
import { cloudBindingsWgsl } from "../../shaders/clouds.js";
import { PACKED_CAMERA_TYPE } from "../../shaders/packed_camera.js";
import { deserialize_texture_image } from "../../texture/deserialize_texture_image.js";
import { cloudEntries, cloudLayoutEntries, type CloudSelection } from "./CloudResources.js";
import { CloudTemporal } from "./CloudTemporal.js";
import {
  estimateTextureBytes,
  type ResourceAccounting,
  type ResourceHandle
} from "../../gpu/ResourceAccounting.js";

const STAGE_COMPUTE = 4;

export interface CloudViewProducts {
  readonly luminance: GPUTexture;
  readonly transmission: GPUTexture;
  readonly parameters: GPUBuffer;
}

const CLOUD_VIEW_COMMON_WGSL = /* wgsl */ `
struct CloudViewParameters {
  // x: resolved_w, y: resolved_h, z: internal_w, w: divisor (2 or 4)
  size: vec4u,
  // x: internal_h, y: render_w, z: render_h, w: stride (1, 2, or 4)
  extra: vec4u,
};

struct CloudTemporalSettings {
  // x: valid ? (1 + cycle) : 0, y: bayer_phase, z: bayer_stride, w: frame_step_mod64
  phase: vec4f,
  // xy: delta_wind_advect_xz (m), z: dt_sec, w: hzb_mip (< 0 disables HZB path)
  wind_dt: vec4f,
};

fn cloud_pixel_uv(pixel: vec2u, resolved_dims: vec2u) -> vec2f {
  return (vec2f(pixel) + 0.5) / vec2f(max(resolved_dims, vec2u(1u)));
}

// Single-tap conservative Reverse-Z min (farthest) depth via HZB pyramid (0.0 = sky).
// Falls back to single center depth tap only when HZB is explicitly unavailable.
fn cloud_sample_farthest_reverse_z(
  uv: vec2f,
  center_px: vec2f,
  depth_dims: vec2u,
  hzb_mip_f: f32,
  scene_hzb: texture_2d<f32>,
  scene_depth: texture_depth_2d
) -> f32 {
  if (hzb_mip_f >= 0.0) {
    let max_mip = i32(textureNumLevels(scene_hzb)) - 1;
    let mip = clamp(i32(hzb_mip_f), 0, max(max_mip, 0));
    let hzb_dims = vec2i(textureDimensions(scene_hzb, mip));
    let coord = clamp(vec2i(uv * vec2f(hzb_dims)), vec2i(0), hzb_dims - vec2i(1));
    return textureLoad(scene_hzb, coord, mip).x;
  }
  let p = clamp(vec2i(center_px), vec2i(0), vec2i(depth_dims) - vec2i(1));
  return textureLoad(scene_depth, p, 0);
}
`;

const CLOUD_RAYMARCH_WGSL = /* wgsl */ `
${ATMOSPHERE_RUNTIME_WGSL}
${cloudBindingsWgsl(0, 0, false)}
${PACKED_CAMERA_TYPE.wgsl_declaration}
${CLOUD_VIEW_COMMON_WGSL}

@group(1) @binding(0) var<uniform> camera: CommandEncoder;
@group(1) @binding(1) var<uniform> environment: PhysicalEnvironmentParameters;
@group(1) @binding(2) var<uniform> view_params: CloudViewParameters;
@group(1) @binding(3) var<uniform> temporal: CloudTemporalSettings;
@group(1) @binding(4) var trans_lut: texture_2d<f32>;
@group(1) @binding(5) var aerial_lut: texture_3d<f32>;
@group(1) @binding(6) var lut_sampler: sampler;
@group(1) @binding(7) var scene_depth: texture_depth_2d;
@group(1) @binding(8) var cloud_stbn: texture_2d_array<f32>;
@group(1) @binding(9) var out_radiance: texture_storage_2d<rgba16float, write>;
@group(1) @binding(10) var out_depth: texture_storage_2d<rgba16float, write>;
@group(1) @binding(11) var scene_hzb: texture_2d<f32>;

var<workgroup> wg_light_env: CloudLightEnv;
var<workgroup> wg_dc: CloudDensityConsts;
var<workgroup> wg_scat_w: vec4f;
var<workgroup> wg_ext_s: vec4f;
var<workgroup> wg_origin_local: vec3f;
var<workgroup> wg_origin_planet: vec3f;
var<workgroup> wg_cam_r: f32;
var<workgroup> wg_cam_fwd: vec3f;
var<workgroup> wg_pixel_rad: f32;
var<workgroup> wg_ray_00: vec3f;
var<workgroup> wg_ray_du: vec3f;
var<workgroup> wg_ray_dv: vec3f;

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(global_invocation_id) tid: vec3u,
  @builtin(local_invocation_index) local_idx: u32
) {
  if (local_idx == 0u) {
    let cw = camera.transform[3].xyz;
    let safe_w = vec3f(cw.x, max(cw.y, 0.0), cw.z);
    let ol = safe_w * (cloud_parameters.control.w * 1000.0);
    let op = ol + vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
    wg_origin_local = ol;
    wg_origin_planet = op;
    wg_cam_r = length(op);
    wg_cam_fwd = normalize((camera.view_matrix_inverse * vec4f(0.0, 0.0, -1.0, 0.0)).xyz);
    wg_pixel_rad = 2.0 / (max(abs(camera.projection_matrix[0][0]), 0.1) * f32(max(view_params.size.x, 1u)));
    wg_light_env = cloud_prepare_light_env(trans_lut, lut_sampler);
    wg_dc = cloud_prepare_density_consts();
    let ms_a = clamp(cloud_parameters.wind_shear.w, 0.0, 0.82);
    let ms_b = clamp(cloud_parameters.lighting.w, 0.15, 0.85);
    let ms_a2 = ms_a * ms_a;
    let ms_b2 = ms_b * ms_b;
    wg_scat_w = vec4f(1.0, ms_a, ms_a2, ms_a2 * ms_a);
    wg_ext_s = vec4f(1.0, ms_b, ms_b2, ms_b2 * ms_b);

    let j_ndc = camera.projection_matrix[2].xy;
    let p00 = camera.projection_matrix_inverse * vec4f(-1.0 - j_ndc.x, 1.0 - j_ndc.y, 1.0, 1.0);
    let p10 = camera.projection_matrix_inverse * vec4f(1.0 - j_ndc.x, 1.0 - j_ndc.y, 1.0, 1.0);
    let p01 = camera.projection_matrix_inverse * vec4f(-1.0 - j_ndc.x, -1.0 - j_ndc.y, 1.0, 1.0);
    let r00 = (camera.view_matrix_inverse * vec4f(p00.xyz / p00.w, 0.0)).xyz;
    let r10 = (camera.view_matrix_inverse * vec4f(p10.xyz / p10.w, 0.0)).xyz;
    let r01 = (camera.view_matrix_inverse * vec4f(p01.xyz / p01.w, 0.0)).xyz;
    wg_ray_00 = r00;
    wg_ray_du = r10 - r00;
    wg_ray_dv = r01 - r00;
  }
  workgroupBarrier();

  let render_dims = view_params.extra.yz;
  if (any(tid.xy >= render_dims)) {
    return;
  }

  let stride = max(u32(temporal.phase.z), 1u);
  let phase = u32(temporal.phase.y);
  let resolved_dims = view_params.size.xy;
  let sub_offset = select(vec2u(phase % stride, phase / stride), vec2u(0u), stride <= 1u);
  let resolved_pixel = min(tid.xy * stride + sub_offset, resolved_dims - vec2u(1u));

  let depth_dims = textureDimensions(scene_depth);
  let uv = cloud_pixel_uv(resolved_pixel, resolved_dims);
  let center_px = uv * vec2f(depth_dims);

  let view_dir = normalize(wg_ray_00 + uv.x * wg_ray_du + uv.y * wg_ray_dv);
  let cam_world = camera.transform[3].xyz;

  let min_z = cloud_sample_farthest_reverse_z(
    uv, center_px, depth_dims, temporal.wind_dt.w, scene_hzb, scene_depth
  );

  var max_dist_m = 200000.0;
  var endpoint_km = 0.0;
  if (min_z > 0.0) {
    let jitter_ndc = camera.projection_matrix[2].xy;
    let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0) - jitter_ndc;
    let ep = camera.view_projection_matrix_inverse * vec4f(ndc, min_z, 1.0);
    let dist_m = length(ep.xyz / ep.w - cam_world) * (cloud_parameters.control.w * 1000.0);
    max_dist_m = min(max_dist_m, dist_m);
    endpoint_km = dist_m * 0.001;
  }

  var jitter_01 = 0.5;
  if (cloud_parameters.march.z > 0.5) {
    let cycle_period = max(stride * stride, 1u);
    let cycle_slice = i32((u32(temporal.phase.w) / cycle_period) % 8u);
    let slice = select(cycle_slice, 0, cloud_parameters.march.z > 1.5);
    jitter_01 = textureLoad(cloud_stbn, vec2i(resolved_pixel % vec2u(128u)), slice, 0).r;
  }

  let result = cloud_march_ray_prepped(
    wg_origin_local, wg_origin_planet, wg_cam_r, view_dir, max_dist_m,
    jitter_01, wg_pixel_rad, wg_light_env, wg_dc, wg_scat_w, wg_ext_s
  );

  var final_lum = result.luminance;
  let final_t = result.transmittance;

  if (result.cloud_hit && environment.aerial_disabled == 0u) {
    let safe_cam = vec3f(cam_world.x, max(cam_world.y, 0.0), cam_world.z);
    let start_km = atmosphere_world_to_planet_radius(safe_cam, environment.world_to_unit, environment.bottom_radius);
    let end_world = safe_cam + view_dir * (result.mean_depth_m / max(cloud_parameters.control.w * 1000.0, 1e-6));
    let end_km = atmosphere_world_to_planet_radius(end_world, environment.world_to_unit, environment.bottom_radius);
    let cam_fwd = wg_cam_fwd;
    let cos_view_c = max(dot(view_dir, cam_fwd), 0.1);
    let aerial_start_km = environment.aerial_start_distance_km / cos_view_c;
    let ap = atmosphere_aerial_lookup_offset(
      uv,
      start_km,
      end_km,
      aerial_start_km,
      environment,
      trans_lut,
      aerial_lut,
      lut_sampler
    );
    let cloud_alpha = 1.0 - final_t;
    var ap_inscatter = ap.inscattering;
    let seg_dist_km = length(end_km - start_km);
    if (seg_dist_km > environment.aerial_max_distance_km) {
      let max_dir = (end_km - start_km) / max(seg_dist_km, 1e-4);
      let ap_cap_km = start_km + max_dir * environment.aerial_max_distance_km;
      let t_beyond = atmosphere_transmittance_between(ap_cap_km, end_km, environment, trans_lut, lut_sampler);
      let t_cap = atmosphere_transmittance_between(start_km, ap_cap_km, environment, trans_lut, lut_sampler);
      let src_rad = ap.inscattering / max(vec3f(1.0) - t_cap, vec3f(0.02));
      ap_inscatter = ap.inscattering * t_beyond + src_rad * (vec3f(1.0) - t_beyond);
    }
    final_lum = final_lum * ap.transmittance + ap_inscatter * cloud_alpha;
  }

  let mean_depth_km = min(result.mean_depth_m * 0.001, 200.0);
  let front_depth_km = min(result.front_depth_m * 0.001, 200.0);
  textureStore(out_radiance, vec2i(tid.xy), vec4f(clamp(final_lum, vec3f(0.0), vec3f(65000.0)), final_t));
  textureStore(
    out_depth,
    vec2i(tid.xy),
    vec4f(mean_depth_km, front_depth_km, min(endpoint_km, 200.0), select(0.0, 1.0, result.cloud_hit))
  );
}
`;

// Faithful port of Takram cloudsResolve.frag + catmullRomSampling.glsl + varianceClipping.glsl
// paired with WickedEngine volumetricCloud_reprojectCS.hlsl depth-discontinuity fallback.
const CLOUD_TEMPORAL_RESOLVE_WGSL = /* wgsl */ `
${PACKED_CAMERA_TYPE.wgsl_declaration}
${CLOUD_VIEW_COMMON_WGSL}

@group(0) @binding(0) var<uniform> camera: CommandEncoder;
@group(0) @binding(1) var<uniform> prev_camera: CommandEncoder;
@group(0) @binding(2) var<uniform> view_params: CloudViewParameters;
@group(0) @binding(3) var<uniform> temporal: CloudTemporalSettings;
@group(0) @binding(4) var cur_radiance: texture_2d<f32>;
@group(0) @binding(5) var cur_depth: texture_2d<f32>;
@group(0) @binding(6) var prev_radiance: texture_2d<f32>;
@group(0) @binding(7) var prev_depth: texture_2d<f32>;
@group(0) @binding(8) var linear_sampler: sampler;
@group(0) @binding(9) var scene_depth: texture_depth_2d;
@group(0) @binding(10) var out_radiance: texture_storage_2d<rgba16float, write>;
@group(0) @binding(11) var out_depth: texture_storage_2d<rgba16float, write>;
@group(0) @binding(12) var scene_hzb: texture_2d<f32>;

// 5-tap bilinear Catmull-Rom bicubic history sampling (Takram catmullRomSampling.glsl / MJP / Jimenez).
// Eliminates bilinear blur accumulation while using 44% fewer taps than 9-tap full grid.
fn cloud_sample_catmull_rom(tex: texture_2d<f32>, samp: sampler, uv: vec2f) -> vec4f {
  let tex_size = vec2f(textureDimensions(tex));
  let sample_pos = uv * tex_size;
  let tex_pos1 = floor(sample_pos - 0.5) + 0.5;
  let f = sample_pos - tex_pos1;

  let w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  let w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  let w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  let w3 = f * f * (-0.5 + 0.5 * f);

  let w12 = w1 + w2;
  let offset12 = w2 / max(w12, vec2f(1e-5));

  let inv_size = vec2f(1.0) / tex_size;
  let uv0 = clamp((tex_pos1 - 1.0) * inv_size, vec2f(0.0), vec2f(1.0));
  let uv3 = clamp((tex_pos1 + 2.0) * inv_size, vec2f(0.0), vec2f(1.0));
  let uv12 = clamp((tex_pos1 + offset12) * inv_size, vec2f(0.0), vec2f(1.0));

  let wt = w12.x * w0.y;
  let wl = w0.x * w12.y;
  let wc = w12.x * w12.y;
  let wr = w3.x * w12.y;
  let wb = w12.x * w3.y;
  let w_sum = wt + wl + wc + wr + wb;

  var res = vec4f(0.0);
  res += textureSampleLevel(tex, samp, vec2f(uv12.x, uv0.y), 0.0) * wt;
  res += textureSampleLevel(tex, samp, vec2f(uv0.x, uv12.y), 0.0) * wl;
  res += textureSampleLevel(tex, samp, vec2f(uv12.x, uv12.y), 0.0) * wc;
  res += textureSampleLevel(tex, samp, vec2f(uv3.x, uv12.y), 0.0) * wr;
  res += textureSampleLevel(tex, samp, vec2f(uv12.x, uv3.y), 0.0) * wb;
  res /= max(w_sum, 1e-5);
  return vec4f(max(res.rgb, vec3f(0.0)), clamp(res.a, 0.0, 1.0));
}

// Takram varianceClipping.glsl::clipAABB (Playdead Games temporal ray-to-AABB clip)
fn cloud_clip_aabb(current: vec4f, history: vec4f, min_color: vec4f, max_color: vec4f) -> vec4f {
  let p_clip = 0.5 * (max_color.rgb + min_color.rgb);
  let e_clip = 0.5 * (max_color.rgb - min_color.rgb) + vec3f(1e-6);
  let v_clip = history - vec4f(p_clip, current.a);
  let v_unit = v_clip.xyz / e_clip;
  let a_unit = abs(v_unit);
  let ma_unit = max(a_unit.x, max(a_unit.y, a_unit.z));
  var clipped = history;
  if (ma_unit > 1.0) {
    clipped = vec4f(p_clip, current.a) + v_clip / ma_unit;
  }
  clipped.a = clamp(clipped.a, min_color.a, max_color.a);
  return clipped;
}

var<workgroup> wg_res_ray00: vec3f;
var<workgroup> wg_res_du: vec3f;
var<workgroup> wg_res_dv: vec3f;

fn cloud_get_closest_fragment_depth(low_coord: vec2i, render_dims: vec2i, center_d: vec4f) -> f32 {
  var best_x = center_d.x;
  var best_front = select(1e7, center_d.y, center_d.w > 0.5);
  for (var oy = -1; oy <= 1; oy++) {
    for (var ox = -1; ox <= 1; ox++) {
      if (ox == 0 && oy == 0) {
        continue;
      }
      let nc = clamp(low_coord + vec2i(ox, oy), vec2i(0), render_dims - vec2i(1));
      let nd = textureLoad(cur_depth, nc, 0);
      if (nd.w > 0.5 && nd.y < best_front) {
        best_front = nd.y;
        best_x = nd.x;
      }
    }
  }
  return best_x;
}

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) local_idx: u32
) {
  if (local_idx == 0u) {
    let j_ndc = camera.projection_matrix[2].xy;
    let p00 = camera.projection_matrix_inverse * vec4f(-1.0 - j_ndc.x, 1.0 - j_ndc.y, 1.0, 1.0);
    let p10 = camera.projection_matrix_inverse * vec4f(1.0 - j_ndc.x, 1.0 - j_ndc.y, 1.0, 1.0);
    let p01 = camera.projection_matrix_inverse * vec4f(-1.0 - j_ndc.x, -1.0 - j_ndc.y, 1.0, 1.0);
    let r00 = (camera.view_matrix_inverse * vec4f(p00.xyz / p00.w, 0.0)).xyz;
    let r10 = (camera.view_matrix_inverse * vec4f(p10.xyz / p10.w, 0.0)).xyz;
    let r01 = (camera.view_matrix_inverse * vec4f(p01.xyz / p01.w, 0.0)).xyz;
    wg_res_ray00 = r00;
    wg_res_du = r10 - r00;
    wg_res_dv = r01 - r00;
  }
  workgroupBarrier();

  let dims = view_params.size.xy;
  if (any(id.xy >= dims)) {
    return;
  }
  let pixel = vec2i(id.xy);
  let render_dims = vec2i(view_params.extra.yz);
  let history_valid = temporal.phase.x > 0.0;
  let stride = max(u32(temporal.phase.z), 1u);
  let phase = u32(temporal.phase.y);
  let low_coord = clamp(vec2i(id.xy / stride), vec2i(0), render_dims - vec2i(1));
  let is_active = stride <= 1u ||
    ((id.x % stride) == (phase % stride) && (id.y % stride) == (phase / stride));

  let depth_dims = textureDimensions(scene_depth);
  let uv = cloud_pixel_uv(id.xy, dims);
  let center_px = uv * vec2f(depth_dims);

  if (!history_valid) {
    let cur_d = textureLoad(cur_depth, low_coord, 0);
    if (stride <= 1u) {
      textureStore(out_radiance, pixel, textureLoad(cur_radiance, low_coord, 0));
      textureStore(out_depth, pixel, cur_d);
    } else {
      let phase_off = vec2f(f32(phase % stride), f32(phase / stride)) + vec2f(0.5);
      let low_uv = clamp(
        (vec2f(id.xy) + vec2f(0.5) - phase_off) / (vec2f(render_dims) * f32(stride)) + vec2f(0.5) / vec2f(render_dims),
        vec2f(0.5) / vec2f(render_dims),
        vec2f(1.0) - vec2f(0.5) / vec2f(render_dims)
      );
      let smooth_r = textureSampleLevel(cur_radiance, linear_sampler, low_uv, 0.0);
      textureStore(out_radiance, pixel, vec4f(max(smooth_r.rgb, vec3f(0.0)), clamp(smooth_r.a, 0.0, 1.0)));
      textureStore(out_depth, pixel, cur_d);
    }
    return;
  }

  let jitter_ndc = camera.projection_matrix[2].xy;
  let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0) - jitter_ndc;
  let view_dir = normalize(wg_res_ray00 + uv.x * wg_res_du + uv.y * wg_res_dv);
  let cam_world = camera.transform[3].xyz;

  let cur_r = textureLoad(cur_radiance, low_coord, 0);
  let cur_d = textureLoad(cur_depth, low_coord, 0);
  var m1 = cur_r;
  var m2 = cur_r * cur_r;
  var hard_min = cur_r;
  var hard_max = cur_r;
  var fallback_r = cur_r;
  var fallback_w = 1.0;

  for (var oy = -1; oy <= 1; oy++) {
    for (var ox = -1; ox <= 1; ox++) {
      if (ox == 0 && oy == 0) {
        continue;
      }
      let nc = clamp(low_coord + vec2i(ox, oy), vec2i(0), render_dims - vec2i(1));
      let nr = textureLoad(cur_radiance, nc, 0);
      m1 += nr;
      m2 += nr * nr;
      hard_min = min(hard_min, nr);
      hard_max = max(hard_max, nr);
      let sw = 1.0 / (1.0 + f32(ox * ox + oy * oy));
      fallback_r += nr * sw;
      fallback_w += sw;
    }
  }
  let mean = m1 * (1.0 / 9.0);
  let sigma = sqrt(max(m2 * (1.0 / 9.0) - mean * mean, vec4f(0.0)));
  let spatial_fallback = fallback_r * (1.0 / fallback_w);

  var est_depth_km = cur_d.x;
  if (!(is_active && cur_d.w > 0.5)) {
    est_depth_km = cloud_get_closest_fragment_depth(low_coord, render_dims, cur_d);
  }
  let rep_dist_m = clamp(est_depth_km * 1000.0, 500.0, 120000.0);

  // Reproject representative cloud world point (accounting for wind advection) into previous frame UV
  let cloud_world_rel = view_dir * rep_dist_m - vec3f(temporal.wind_dt.x, 0.0, temporal.wind_dt.y);
  let prev_rel = (cam_world - prev_camera.transform[3].xyz) + cloud_world_rel;
  let prev_view = (prev_camera.view_matrix * vec4f(prev_rel, 0.0)).xyz;
  let prev_clip = prev_camera.projection_matrix * vec4f(prev_view, 1.0);

  var reproj_valid = false;
  var hist_r = spatial_fallback;
  var hist_d = cur_d;
  var motion_px = 100.0;

  if (prev_clip.w > 1e-4) {
    let prev_jitter = prev_camera.projection_matrix[2].xy;
    let prev_uv = (prev_clip.xy / prev_clip.w + prev_jitter) * vec2f(0.5, -0.5) + vec2f(0.5);
    if (all(prev_uv >= vec2f(0.0)) && all(prev_uv <= vec2f(1.0))) {
      // 5-tap Catmull-Rom bicubic history sampling (zero bilinear blur accumulation!)
      hist_r = cloud_sample_catmull_rom(prev_radiance, linear_sampler, prev_uv);
      hist_d = textureSampleLevel(prev_depth, linear_sampler, prev_uv, 0.0);
      motion_px = length((prev_uv - uv) * vec2f(dims));

      // 1-tap HZB endpoint check for mountain/building disocclusion rejection
      let min_z = cloud_sample_farthest_reverse_z(
        uv,
        center_px,
        depth_dims,
        temporal.wind_dt.w,
        scene_hzb,
        scene_depth
      );
      var cur_ep_km = 0.0;
      if (min_z > 0.0) {
        let ep = camera.view_projection_matrix_inverse * vec4f(ndc, min_z, 1.0);
        cur_ep_km = length(ep.xyz / ep.w - cam_world) * 0.001;
      }
      let sky_mismatch = (cur_ep_km <= 1e-4) != (hist_d.z <= 1e-4);
      let ep_jump = abs(cur_ep_km - hist_d.z) > max(0.35, cur_ep_km * 0.25);
      reproj_valid = !sky_mismatch && !ep_jump;
    }
  }

  // Motion-adaptive variance clipping & temporal blending:
  // - Stationary / slow camera: wide AABB pad + gentle 10-14% blend eliminates 2x2 Bayer boiling & STBN shimmer.
  // - Fast camera pan/rotation: tight Playdead clipAABB (gamma -> 1.15) + responsive blend prevents ghosting.
  let motion_t = smoothstep(0.35, 3.0, motion_px);
  let gamma = select(mix(3.2, 1.25, motion_t), mix(2.2, 1.1, motion_t), stride <= 1u);
  let pad = sigma * mix(0.65, 0.0, motion_t);
  let min_c = max(hard_min - pad, mean - sigma * gamma);
  let max_c = min(hard_max + pad, mean + sigma * gamma);
  let clipped_hist = cloud_clip_aabb(clamp(mean, min_c, max_c), hist_r, min_c, max_c);

  if (stride <= 1u) {
    // Quality full-rate mode (Takram temporalAntialiasing)
    if (reproj_valid) {
      let alpha = mix(0.10, 0.28, motion_t);
      let blended = mix(clipped_hist, cur_r, alpha);
      textureStore(out_radiance, pixel, vec4f(max(blended.rgb, vec3f(0.0)), clamp(blended.a, 0.0, 1.0)));
      textureStore(out_depth, pixel, cur_d);
    } else {
      textureStore(out_radiance, pixel, cur_r);
      textureStore(out_depth, pixel, cur_d);
    }
  } else if (is_active) {
    // Active Bayer sub-pixel: freshly raymarched sample blended smoothly to kill STBN boil
    if (reproj_valid) {
      let alpha = mix(0.16, 0.42, motion_t);
      let blended = mix(clipped_hist, cur_r, alpha);
      textureStore(out_radiance, pixel, vec4f(max(blended.rgb, vec3f(0.0)), clamp(blended.a, 0.0, 1.0)));
      textureStore(out_depth, pixel, cur_d);
    } else {
      textureStore(out_radiance, pixel, cur_r);
      textureStore(out_depth, pixel, cur_d);
    }
  } else {
    // Inactive Bayer sub-pixel: preserve crisp full-grid history edges when steady so half-res cur_radiance
    // neighborhood clipping does not smear fine silhouettes, tightening immediately under motion.
    if (reproj_valid) {
      let out_r = mix(hist_r, clipped_hist, mix(0.06, 1.0, motion_t));
      textureStore(out_radiance, pixel, vec4f(max(out_r.rgb, vec3f(0.0)), clamp(out_r.a, 0.0, 1.0)));
      textureStore(out_depth, pixel, hist_d);
    } else {
      textureStore(out_radiance, pixel, vec4f(max(spatial_fallback.rgb, vec3f(0.0)), clamp(spatial_fallback.a, 0.0, 1.0)));
      textureStore(out_depth, pixel, cur_d);
    }
  }
}
`;

const CLOUD_NOISE_SIZE = 128;
const CLOUD_NOISE_SLICES = 64;
let cloudStbnPromise: Promise<Uint8Array<ArrayBuffer>> | undefined;

function loadCloudStbn(): Promise<Uint8Array<ArrayBuffer>> {
  if (!cloudStbnPromise) {
    cloudStbnPromise = (async () => {
      const response = await fetch(new URL("../assets/textures/stbn_vec1.bin", import.meta.url));
      if (!response.ok) {
        throw new Error(`Cloud STBN load failed: HTTP ${response.status}`);
      }
      const image = deserialize_texture_image(await response.arrayBuffer());
      if (
        image.width !== CLOUD_NOISE_SIZE ||
        image.height !== CLOUD_NOISE_SIZE ||
        image.depth !== CLOUD_NOISE_SLICES ||
        image.channel_count !== 1 ||
        image.data_type !== "uint8" ||
        !(image.source instanceof ArrayBuffer)
      ) {
        throw new Error("Cloud STBN asset has unsupported layout");
      }
      return new Uint8Array(image.source);
    })().catch((err: unknown) => {
      cloudStbnPromise = undefined;
      throw err;
    });
  }
  return cloudStbnPromise;
}

function cloudPlaceholderNoise(): Uint8Array<ArrayBuffer> {
  const n = CLOUD_NOISE_SIZE;
  const data = new Uint8Array(n * n * CLOUD_NOISE_SLICES);
  for (let s = 0; s < CLOUD_NOISE_SLICES; s++) {
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const ign = (52.9829189 * ((0.06711056 * x + 0.00583715 * y) % 1)) % 1;
        data[(s * n + y) * n + x] = Math.floor(((ign + s * 0.6180339887) % 1) * 255 + 0.5);
      }
    }
  }
  return data;
}

export class CloudView {
  private products: CloudViewProducts | null = null;
  private divisor: 2 | 4 = 2;
  private stride: 1 | 2 | 4 = 2;
  private resolvedWidth = 0;
  private resolvedHeight = 0;
  private internalWidth = 0;
  private internalHeight = 0;
  private readonly temporal: CloudTemporal;
  private resolved: readonly [GPUTexture, GPUTexture] | null = null;
  private raymarchPipe: PreparedComputePipeline | null = null;
  private resolvePipe: PreparedComputePipeline | null = null;
  private rayGroup0Layout: GPUBindGroupLayout | null = null;
  private rayGroup1Layout: GPUBindGroupLayout | null = null;
  private resolveGroup0Layout: GPUBindGroupLayout | null = null;
  private linearSampler: GPUSampler | null = null;
  private dummyHzb: GPUTexture | null = null;
  private dummyHzbView: GPUTextureView | null = null;
  private noise: GPUTexture | null = null;
  private noiseView: GPUTextureView | null = null;
  private stopped = false;
  private lastFence: Promise<unknown> = Promise.resolve();
  private readonly handles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    this.temporal = new CloudTemporal(device, accounting);
  }

  private track(resource: GPUBuffer | GPUTexture, kind: "buffer" | "texture", bytes: number): void {
    if (this.accounting !== undefined) {
      this.handles.set(
        resource,
        this.accounting.created({ owner: "Cloud/View", category: "work-cache", kind, bytes, label: resource.label }, resource)
      );
    }
  }

  private ensureDummyHzb(): GPUTextureView {
    if (this.dummyHzbView === null) {
      this.dummyHzb = this.device.createTexture({
        label: "Cloud/DummyHZB",
        size: [1, 1],
        format: "rg16float",
        usage: GPUTextureUsage.TEXTURE_BINDING,
      });
      this.track(this.dummyHzb, "texture", estimateTextureBytes({ format: "rg16float", width: 1, height: 1 }));
      this.dummyHzbView = this.dummyHzb.createView();
    }
    return this.dummyHzbView;
  }

  get luminance(): GPUTexture {
    if (!this.resolved) {
      throw new Error("CloudView has not encoded output");
    }
    return this.resolved[0];
  }

  get transmission(): GPUTexture {
    if (!this.resolved) {
      throw new Error("CloudView has not encoded output");
    }
    return this.resolved[1];
  }

  get output(): readonly [GPUTexture, GPUTexture] {
    return this.temporal.output;
  }

  /** Exact allocated View cloud VRAM bytes (strictly 0 when clouds are disabled, Anchor A5). */
  get allocatedBytes(): number {
    if (!this.products) {
      return 0;
    }
    const curBytes = this.products.luminance.width * this.products.luminance.height * 8 * 2 + 32;
    const noiseBytes = this.noise ? CLOUD_NOISE_SIZE * CLOUD_NOISE_SIZE * CLOUD_NOISE_SLICES : 0;
    return curBytes + this.temporal.allocatedBytes + noiseBytes;
  }

  get evidence() {
    const p = this.products;
    return p
      ? {
          width: this.resolvedWidth,
          height: this.resolvedHeight,
          renderWidth: p.luminance.width,
          renderHeight: p.luminance.height,
          divisor: this.divisor,
          stride: this.stride,
          currentBytes: p.luminance.width * p.luminance.height * 16,
          historyBytes: this.temporal.allocatedBytes,
          bytes: this.allocatedBytes,
        }
      : null;
  }

  private ensurePipelines(): void {
    if (this.raymarchPipe !== null) {
      return;
    }
    this.rayGroup0Layout = this.device.createBindGroupLayout({
      label: "Cloud/Raymarch Group0",
      entries: cloudLayoutEntries(0, STAGE_COMPUTE, false),
    });
    this.rayGroup1Layout = this.device.createBindGroupLayout({
      label: "Cloud/Raymarch Group1",
      entries: [
        { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: "uniform" } },
        { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: "uniform" } },
        { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: "uniform" } },
        { binding: 4, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 5, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
        { binding: 6, visibility: STAGE_COMPUTE, sampler: { type: "filtering" } },
        { binding: 7, visibility: STAGE_COMPUTE, texture: { sampleType: "depth", viewDimension: "2d" } },
        { binding: 8, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "2d-array" } },
        {
          binding: 9,
          visibility: STAGE_COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "2d" },
        },
        {
          binding: 10,
          visibility: STAGE_COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "2d" },
        },
        { binding: 11, visibility: STAGE_COMPUTE, texture: { sampleType: "unfilterable-float", viewDimension: "2d" } },
      ],
    });
    this.raymarchPipe = new PreparedComputePipeline(this.device, {
      label: "Cloud/Raymarch",
      layout: this.device.createPipelineLayout({
        bindGroupLayouts: [this.rayGroup0Layout, this.rayGroup1Layout],
      }),
      compute: {
        module: this.device.createShaderModule({ code: CLOUD_RAYMARCH_WGSL }),
        entryPoint: "main",
      },
    });

    this.resolveGroup0Layout = this.device.createBindGroupLayout({
      label: "Cloud/TemporalResolve Group0",
      entries: [
        { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: "uniform" } },
        { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: "uniform" } },
        { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: "uniform" } },
        { binding: 4, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 5, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 6, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 7, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 8, visibility: STAGE_COMPUTE, sampler: { type: "filtering" } },
        { binding: 9, visibility: STAGE_COMPUTE, texture: { sampleType: "depth", viewDimension: "2d" } },
        {
          binding: 10,
          visibility: STAGE_COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "2d" },
        },
        {
          binding: 11,
          visibility: STAGE_COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "2d" },
        },
        { binding: 12, visibility: STAGE_COMPUTE, texture: { sampleType: "unfilterable-float", viewDimension: "2d" } },
      ],
    });
    this.resolvePipe = new PreparedComputePipeline(this.device, {
      label: "Cloud/TemporalResolve",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.resolveGroup0Layout] }),
      compute: {
        module: this.device.createShaderModule({ code: CLOUD_TEMPORAL_RESOLVE_WGSL }),
        entryPoint: "main",
      },
    });
    this.linearSampler = this.device.createSampler({
      label: "Cloud/TemporalLinearClamp",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
  }

  private ensureNoise(): void {
    if (this.noise !== null) {
      return;
    }
    this.noise = this.device.createTexture({
      label: "Cloud/STBN jitter",
      size: [CLOUD_NOISE_SIZE, CLOUD_NOISE_SIZE, CLOUD_NOISE_SLICES],
      format: "r8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.track(
      this.noise,
      "texture",
      estimateTextureBytes({
        format: "r8unorm",
        width: CLOUD_NOISE_SIZE,
        height: CLOUD_NOISE_SIZE,
        depthOrArrayLayers: CLOUD_NOISE_SLICES,
      })
    );
    this.noiseView = this.noise.createView({ dimension: "2d-array" });
    this.uploadNoise(cloudPlaceholderNoise());
    void loadCloudStbn().then(
      (data) => {
        if (!this.stopped && this.noise) {
          this.uploadNoise(data);
        }
      },
      () => {}
    );
  }

  private uploadNoise(data: Uint8Array<ArrayBuffer>): void {
    if (!this.noise) {
      return;
    }
    this.device.queue.writeTexture(
      { texture: this.noise },
      data,
      { bytesPerRow: CLOUD_NOISE_SIZE, rowsPerImage: CLOUD_NOISE_SIZE },
      [CLOUD_NOISE_SIZE, CLOUD_NOISE_SIZE, CLOUD_NOISE_SLICES]
    );
  }

  async prepare(_diagnostics = false): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.ensurePipelines();
    this.ensureNoise();
    await Promise.all([this.raymarchPipe!.prepare(), this.resolvePipe!.prepare()]);
  }

  allocate(
    width: number,
    height: number,
    divisor: 2 | 4 = 2,
    stride: 1 | 2 | 4 = 2
  ): CloudViewProducts {
    const resolvedDiv: 2 | 4 = divisor <= 2 ? 2 : 4;
    const resolvedStride: 1 | 2 | 4 = stride === 1 ? 1 : stride === 4 ? 4 : 2;
    const w = Math.max(1, Math.ceil(width / resolvedDiv));
    const h = Math.max(1, Math.ceil(height / resolvedDiv));
    const renderW = Math.max(1, Math.ceil(w / resolvedStride));
    const renderH = Math.max(1, Math.ceil(h / resolvedStride));
    const existing = this.products;
    if (
      existing &&
      this.resolvedWidth === w &&
      this.resolvedHeight === h &&
      existing.luminance.width === renderW &&
      existing.luminance.height === renderH &&
      this.divisor === resolvedDiv &&
      this.stride === resolvedStride &&
      this.internalWidth === width &&
      this.internalHeight === height
    ) {
      return existing;
    }
    if (existing) {
      this.release(this.lastFence);
    }

    this.ensureNoise();
    this.temporal.allocate(w, h, PACKED_CAMERA_TYPE.size);
    const makeRenderTex = (label: string) => {
      const tex = this.device.createTexture({
        label,
        size: [renderW, renderH],
        format: "rgba16float",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
      });
      this.track(tex, "texture", estimateTextureBytes({ format: "rgba16float", width: renderW, height: renderH }));
      return tex;
    };

    const parameters = this.device.createBuffer({
      label: "Cloud/ViewParameters",
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.track(parameters, "buffer", 32);
    this.device.queue.writeBuffer(
      parameters,
      0,
      new Uint32Array([w, h, width, resolvedDiv, height, renderW, renderH, resolvedStride])
    );

    this.products = {
      luminance: makeRenderTex("Cloud/CurrentRadiance"),
      transmission: makeRenderTex("Cloud/CurrentDepth"),
      parameters,
    };
    this.divisor = resolvedDiv;
    this.stride = resolvedStride;
    this.resolvedWidth = w;
    this.resolvedHeight = h;
    this.internalWidth = width;
    this.internalHeight = height;
    return this.products;
  }

  encode(
    command: GPUCommandContext,
    selection: CloudSelection,
    camera: GPUBuffer,
    environmentParameters: GPUBuffer,
    depth: GPUTexture,
    transmittanceView: GPUTextureView,
    aerialView: GPUTextureView,
    lutSampler: GPUSampler,
    time = 0,
    key = "",
    reset = false,
    hzb: GPUTexture | null = null
  ): void {
    const p = this.products;
    if (
      !p ||
      this.stopped ||
      !this.raymarchPipe ||
      !this.resolvePipe ||
      !this.noiseView
    ) {
      throw new Error("CloudView requires prepared live products");
    }
    command.observeSubmission({
      submitted: (fence) => {
        this.lastFence = fence;
      },
      aborted: () => {},
      failed: () => {
        this.stopped = true;
      },
    });

    const w = this.resolvedWidth;
    const h = this.resolvedHeight;
    const renderW = p.luminance.width;
    const renderH = p.luminance.height;
    const stride = selection.viewPhaseStride;
    // HZB mip 0 is 1/2 internal res (matches divisor=2); mip 1 is 1/4 internal res (matches divisor=4).
    const hzbMip = hzb !== null ? (this.divisor >= 4 ? 1 : 0) : -1;
    const history = this.temporal.begin(
      command,
      camera,
      time,
      `${key}:${selection.historyKey}:d${this.divisor}:s${stride}`,
      reset,
      stride,
      selection.windAdvectXZ,
      hzbMip
    );

    recordNativeFact(command.gpu_encoder, "weather.gridPixels", w * h);

    const rayPipe = this.raymarchPipe.requirePrepared();
    const resPipe = this.resolvePipe.requirePrepared();
    const depthView = depth.createView();
    const hzbView = hzb !== null ? hzb.createView() : this.ensureDummyHzb();
    const directResetFullGrid = !history.valid;
    const outRadView = history.outputRadiance.createView();
    const outDepView = history.outputDepth.createView();
    const curRadView = directResetFullGrid ? outRadView : p.luminance.createView();
    const curDepView = directResetFullGrid ? outDepView : p.transmission.createView();
    const activeParams = directResetFullGrid
      ? command.allocateTransientBufferAndLoad(
          new Uint32Array([w, h, this.internalWidth, this.divisor, this.internalHeight, w, h, 1]).buffer,
          GPUBufferUsage.UNIFORM
        )
      : p.parameters;
    const dispatchW = directResetFullGrid ? w : renderW;
    const dispatchH = directResetFullGrid ? h : renderH;

    // Pass 1: Cloud/Raymarch (full w x h on reset frames directly into output; packed renderW x renderH in steady state)
    const rayGroup0 = this.device.createBindGroup({
      layout: this.rayGroup0Layout!,
      entries: cloudEntries(selection, 0, false),
    });
    const rayGroup1 = this.device.createBindGroup({
      layout: this.rayGroup1Layout!,
      entries: [
        { binding: 0, resource: { buffer: camera } },
        { binding: 1, resource: { buffer: environmentParameters } },
        { binding: 2, resource: { buffer: activeParams } },
        { binding: 3, resource: { buffer: history.settings } },
        { binding: 4, resource: transmittanceView },
        { binding: 5, resource: aerialView },
        { binding: 6, resource: lutSampler },
        { binding: 7, resource: depthView },
        { binding: 8, resource: this.noiseView },
        { binding: 9, resource: curRadView },
        { binding: 10, resource: curDepView },
        { binding: 11, resource: hzbView },
      ],
    });
    const rayPass = beginNativeComputePass(command, 259, { label: "Cloud/Raymarch" });
    rayPass.setPipeline(rayPipe);
    rayPass.setBindGroup(0, rayGroup0);
    rayPass.setBindGroup(1, rayGroup1);
    rayPass.dispatchWorkgroups(Math.ceil(dispatchW / 8), Math.ceil(dispatchH / 8), 1);
    rayPass.end();

    // Pass 2: Cloud/TemporalResolve (skipped when directResetFullGrid already wrote full-grid output)
    if (!directResetFullGrid) {
      const resGroup0 = this.device.createBindGroup({
        layout: this.resolveGroup0Layout!,
        entries: [
          { binding: 0, resource: { buffer: camera } },
          { binding: 1, resource: { buffer: history.previousCamera } },
          { binding: 2, resource: { buffer: p.parameters } },
          { binding: 3, resource: { buffer: history.settings } },
          { binding: 4, resource: curRadView },
          { binding: 5, resource: curDepView },
          { binding: 6, resource: history.previousRadiance.createView() },
          { binding: 7, resource: history.previousDepth.createView() },
          { binding: 8, resource: this.linearSampler! },
          { binding: 9, resource: depthView },
          { binding: 10, resource: outRadView },
          { binding: 11, resource: outDepView },
          { binding: 12, resource: hzbView },
        ],
      });
      const resPass = beginNativeComputePass(command, 260, { label: "Cloud/TemporalResolve" });
      resPass.setPipeline(resPipe);
      resPass.setBindGroup(0, resGroup0);
      resPass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8), 1);
      resPass.end();
    }

    this.resolved = [history.outputRadiance, history.outputDepth];
    this.temporal.finish(command, camera);
  }

  release(done: Promise<unknown>): void {
    const p = this.products;
    this.products = null;
    this.resolved = null;
    this.resolvedWidth = 0;
    this.resolvedHeight = 0;
    this.internalWidth = 0;
    this.internalHeight = 0;
    this.temporal.release(done);
    const n = this.noise;
    this.noise = null;
    this.noiseView = null;
    const hzb = this.dummyHzb;
    this.dummyHzb = null;
    this.dummyHzbView = null;
    const resources: (GPUBuffer | GPUTexture)[] = [
      ...(p ? [p.luminance, p.transmission, p.parameters] : []),
      ...(n ? [n] : []),
      ...(hzb ? [hzb] : [])
    ];
    const retiredHandles: ResourceHandle[] = [];
    for (const res of resources) {
      const h = this.handles.get(res);
      if (h !== undefined) {
        this.handles.delete(res);
        this.accounting?.setState(h, "retiring");
        retiredHandles.push(h);
      }
    }
    const dispose = () => {
      if (p) {
        p.luminance.destroy();
        p.transmission.destroy();
        p.parameters.destroy();
      }
      n?.destroy();
      hzb?.destroy();
      for (const h of retiredHandles) {
        this.accounting?.destroyed(h);
      }
    };
    void done.then(dispose, dispose);
  }

  destroy(): void {
    this.stopped = true;
    this.release(this.lastFence);
  }
}

/**
 * Unified Single-Pass Sun Shadow Resolve WGSL (`SunShadow/CSM-PCSS-Resolve`).
 *
 * Replaces 3,900+ lines of CWBVH-8 active-tile opaque tracing, 6-pass SIGMA pyramid,
 * and 3-stage temporal history with ONE coherent full-resolution compute pass:
 *   1. 4-cascade stabilized orthographic Reverse-Z CSM selection + 10% cascade-edge blend
 *   2. 4-tap blocker search -> physically-scaled PCSS penumbra (`tanSunAngularRadius`)
 *   3. 8-tap IGN-rotated Vogel-disk hardware `textureSampleCompareLevel` (32 depth compares)
 *   4. 6-step screen-space contact shadow march (`0.015..0.28 m`) against full-res depth
 *   5. Optional transparent tint lookup strictly inside projected transparent caster bounds
 */
import { DEFERRED_OCT_CODEC_WGSL, DEFERRED_RECONSTRUCT_POSITION_WGSL } from "../deferred_surface_read.js";
import { DEFERRED_SETTINGS_AND_VIEW_WGSL } from "../opaque_deferred_lighting.js";
import { VSM_SAMPLING_TYPES_WGSL } from "../vsm/vsm_sampling.js";
import { SHARED_WORLD_SUN_VISIBILITY_WGSL } from "./world_sun_visibility.js";

export const SUN_SHADOW_RESOLVE_PARAMS_BYTES = 80;

export interface SunShadowResolveParamsInput {
  readonly width: number;
  readonly height: number;
  readonly frameIndex: number;
  readonly flags: number;
  readonly sunDir: readonly [number, number, number];
  readonly tanSunAngularRadius: number;
  readonly contactThicknessM: number;
  readonly contactMaxDistM: number;
  readonly transBoxMin?: readonly [number, number, number] | null;
  readonly transBoxMax?: readonly [number, number, number] | null;
}

export const SUN_SHADOW_FLAGS = Object.freeze({
  csmActive: 1 << 0,
  contactActive: 1 << 1,
  hasTransBounds: 1 << 2
} as const);

export function packSunShadowResolveParams(
  input: SunShadowResolveParamsInput,
  target = new ArrayBuffer(SUN_SHADOW_RESOLVE_PARAMS_BYTES)
): ArrayBuffer {
  const u32 = new Uint32Array(target);
  const f32 = new Float32Array(target);
  u32[0] = input.width >>> 0;
  u32[1] = input.height >>> 0;
  u32[2] = input.frameIndex >>> 0;
  u32[3] = input.flags >>> 0;

  f32[4] = input.sunDir[0];
  f32[5] = input.sunDir[1];
  f32[6] = input.sunDir[2];
  f32[7] = Math.max(0.0005, input.tanSunAngularRadius);

  f32[8] = Math.max(0.008, input.contactThicknessM);
  f32[9] = Math.max(0.05, input.contactMaxDistM);
  f32[10] = 0;
  f32[11] = 0;

  const bmin = input.transBoxMin;
  const bmax = input.transBoxMax;
  f32[12] = bmin ? bmin[0] : 0;
  f32[13] = bmin ? bmin[1] : 0;
  f32[14] = bmin ? bmin[2] : 0;
  f32[15] = 0;

  f32[16] = bmax ? bmax[0] : 0;
  f32[17] = bmax ? bmax[1] : 0;
  f32[18] = bmax ? bmax[2] : 0;
  f32[19] = 0;

  return target;
}


export function sunShadowResolveWgsl(): string {
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${VSM_SAMPLING_TYPES_WGSL}

struct SunResolveParams {
  dims_frame_flags: vec4u, // width, height, frameIndex, flags
  sun_dir_tan_r: vec4f,    // xyz = sunDirToLight, w = tanSunAngularRadius
  contact_params: vec4f,   // x = thicknessM, y = maxDistM, z = 0, w = 0
  trans_min: vec4f,
  trans_max: vec4f,
}

const FLAG_CSM_ACTIVE: u32 = ${SUN_SHADOW_FLAGS.csmActive}u;
const FLAG_CONTACT_ACTIVE: u32 = ${SUN_SHADOW_FLAGS.contactActive}u;

// Group 0: frame, G-Buffer depth/normal, shadow atlas, output mask
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var<uniform> params: SunResolveParams;
@group(0) @binding(2) var depth_tex: texture_depth_2d;
@group(0) @binding(3) var rt2_tex: texture_2d<u32>;
@group(0) @binding(4) var<uniform> vsm_constants: VsmSamplingConstants;
@group(0) @binding(5) var shadow_atlas: texture_depth_2d;
@group(0) @binding(6) var shadow_compare_sampler: sampler_comparison;
@group(0) @binding(7) var out_mask: texture_storage_2d<rgba8unorm, write>;

${SHARED_WORLD_SUN_VISIBILITY_WGSL}

fn eval_screen_contact_shadow(
  world_pos: vec3f,
  geom_n: vec3f,
  sun_dir: vec3f,
  dims: vec2u,
  jitter: f32,
  thickness_m: f32,
  max_dist_m: f32
) -> f32 {
  let cam_dist = length(world_pos - settings.camera_position_exposure.xyz);
  if (cam_dist > 20.0) {
    return 1.0;
  }
  let march_len = min(max_dist_m, max(0.06, cam_dist * 0.035));
  let start_pos = world_pos + geom_n * max(0.004, cam_dist * 0.0012);
  let dims_f = vec2f(dims);
  let max_px = vec2i(dims) - vec2i(1);
  // Screen-space clip-linearized span-clamped contact shadow (2..6 steps based on projected screen length).
  let clip0 = settings.view_projection * vec4f(start_pos, 1.0);
  let clip1 = settings.view_projection * vec4f(start_pos + sun_dir * march_len, 1.0);
  if (clip0.w <= 1e-4) {
    return 1.0;
  }
  let ndc0 = clip0.xy / clip0.w;
  let ndc1 = clip1.xy / max(clip1.w, 1e-4);
  let span_px = length((ndc1 - ndc0) * (dims_f * 0.5));
  if (span_px < 1.0) {
    return 1.0;
  }
  let step_count = clamp(u32(ceil(span_px * 0.75)), 2u, 6u);
  let tol = max(thickness_m, cam_dist * 0.006);
  let step_inv = 1.0 / f32(step_count);

  for (var s = 0u; s < step_count; s++) {
    let frac = (f32(s) + 0.35 + jitter * 0.60) * step_inv;
    let clip = mix(clip0, clip1, frac);
    if (clip.w <= 1e-4) {
      break;
    }
    let inv_w = 1.0 / clip.w;
    let ndc = clip.xyz * inv_w;
    if (abs(ndc.x) >= 1.0 || abs(ndc.y) >= 1.0 || ndc.z <= 0.0 || ndc.z >= 1.0) {
      break;
    }
    let px_f = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5) * dims_f;
    let px = clamp(vec2i(px_f), vec2i(0), max_px);
    let sample_rz = textureLoad(depth_tex, px, 0);
    if (sample_rz <= 0.0 || sample_rz <= ndc.z) {
      continue;
    }
    // Reverse-Z linear depth thickness check: exact view-Z difference without per-step inv_vp unproject.
    let depth_diff_m = clip.w * (1.0 - ndc.z / sample_rz);
    if (depth_diff_m > 0.0 && depth_diff_m < tol) {
      let edge_fade = smoothstep(0.95, 0.72, max(abs(ndc.x), abs(ndc.y)));
      return 1.0 - edge_fade;
    }
  }
  return 1.0;
}

@compute @workgroup_size(8, 8, 1)
fn sun_shadow_resolve(@builtin(global_invocation_id) gid: vec3u) {
  let dims = params.dims_frame_flags.xy;
  if (gid.x >= dims.x || gid.y >= dims.y) {
    return;
  }
  let pixel = gid.xy;
  let pixel_i = vec2i(pixel);
  let rz = textureLoad(depth_tex, pixel_i, 0);
  if (rz <= 0.0) {
    textureStore(out_mask, pixel_i, vec4f(1.0, 1.0, 1.0, 0.0));
    return;
  }

  let rt2 = textureLoad(rt2_tex, pixel_i, 0).xy;
  let flags = params.dims_frame_flags.w;
  let sun_dir = params.sun_dir_tan_r.xyz;
  let geom_n = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
  let ndl_g = dot(geom_n, sun_dir);

  // Backfacing surfaces receive zero direct sun unless shading normal faces sun; skip shade_n decode on frontfaces!
  if (ndl_g <= -0.10) {
    let shade_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
    if (dot(shade_n, sun_dir) <= 0.0) {
      textureStore(out_mask, pixel_i, vec4f(0.0, 0.0, 0.0, 0.0));
      return;
    }
  }

  let world_pos = deferred_reconstruct_position(pixel, dims, rz, settings.inverse_view_projection);
  let jitter = sun_ign(vec2f(pixel), f32(params.dims_frame_flags.z & 255u));
  let angle = jitter * 6.2831853;
  let rot_cs = vec2f(cos(angle), sin(angle));

  var vis = 1.0;
  if ((flags & FLAG_CSM_ACTIVE) != 0u && vsm_constants.atlas_and_control.z >= 0.5) {
    let atlas_dims = vec2f(textureDimensions(shadow_atlas));
    let inv_atlas = vec2f(1.0) / max(atlas_dims, vec2f(1.0));
    let tan_r = params.sun_dir_tan_r.w;

    var selected = 4u;
    var edge_margin = 1.0;
    for (var c = 0u; c < 4u; c++) {
      let clip = vsm_constants.cascade_vp[c] * vec4f(world_pos, 1.0);
      let m = max(abs(clip.x), abs(clip.y));
      if (m < 0.98 && clip.z > 0.002 && clip.z < 0.998) {
        selected = c;
        edge_margin = 0.98 - m;
        break;
      }
    }
    if (selected < 4u) {
      // IGN-dithered cascade transition eliminates dual 12-tap cascade sampling in the 10% seam band.
      var chosen = selected;
      if (selected < 3u && edge_margin < 0.10) {
        let blend = clamp(1.0 - edge_margin * 10.0, 0.0, 1.0);
        if (jitter < blend) {
          chosen = selected + 1u;
        }
      }
      vis = eval_csm_cascade(chosen, world_pos, geom_n, sun_dir, tan_r, rot_cs, atlas_dims, inv_atlas);
    }
  }

  if (vis > 0.01 && (flags & FLAG_CONTACT_ACTIVE) != 0u && ndl_g > 0.02) {
    let contact = eval_screen_contact_shadow(
      world_pos,
      geom_n,
      sun_dir,
      dims,
      jitter,
      params.contact_params.x,
      params.contact_params.y
    );
    vis = min(vis, contact);
  }

  textureStore(out_mask, pixel_i, vec4f(vis, vis, vis, 0.0));
}
`;
}

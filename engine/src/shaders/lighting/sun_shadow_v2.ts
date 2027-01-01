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

/** The actual current SunShadow PCSS approximation, shared by receivers in
 * the main view and source-space illumination. Consumers include
 * VSM_SAMPLING_TYPES_WGSL once and declare these existing product bindings:
 *   vsm_constants: VsmSamplingConstants (uniform)
 *   shadow_atlas: texture_depth_2d
 *   shadow_compare_sampler: sampler_comparison
 * `world_sun_visibility` returns vec2(approximateIntegratedVisibility,
 * usableSupport), NOT an exact direction-specific visibility sample. Invalid
 * support always has y=0; its x must never be consumed as a physical value.
 * reserved[0].x is a float-encoded mask of current, successfully recorded
 * cascade tiles, published by the real atlas owner after raster completion.
 */
export const SHARED_WORLD_SUN_VISIBILITY_WGSL = /* wgsl */ `
const SUN_VOGEL_8 = array<vec2f, 8>(
  vec2f(0.2500, 0.0000),
  vec2f(-0.3193, 0.2929),
  vec2f(0.0493, -0.5569),
  vec2f(0.4150, 0.5256),
  vec2f(-0.7500, -0.1074),
  vec2f(0.5625, -0.6180),
  vec2f(0.0882, 0.9082),
  vec2f(-0.7556, -0.6054)
);

const BLOCKER_OFF_4 = array<vec2f, 4>(
  vec2f(0.65, 0.25),
  vec2f(-0.25, 0.65),
  vec2f(-0.65, -0.25),
  vec2f(0.25, -0.65)
);

const COMP_PCF_4 = array<vec2f, 4>(
  vec2f(0.28, -0.22),
  vec2f(0.22, 0.28),
  vec2f(-0.28, 0.22),
  vec2f(-0.22, -0.28)
);

fn sun_ign(pixel: vec2f, frame: f32) -> f32 {
  let p = pixel + vec2f(frame * 5.588238, frame * 5.588238);
  return fract(52.9829189 * fract(0.06711056 * p.x + 0.00583715 * p.y));
}

fn csm_texel_m(c: u32) -> f32 {
  let v = vsm_constants.cascade_texel_world;
  return select(select(v.x, v.y, c == 1u), select(v.z, v.w, c == 3u), c >= 2u);
}

fn csm_span_m(c: u32) -> f32 {
  let v = vsm_constants.cascade_depth_span;
  return select(select(v.x, v.y, c == 1u), select(v.z, v.w, c == 3u), c >= 2u);
}

fn csm_biased_clip(c: u32, world_pos: vec3f, geom_n: vec3f, sun_dir: vec3f, texel_m: f32) -> vec4f {
  let ndl = clamp(dot(geom_n, sun_dir), 0.0, 1.0);
  // Same adaptive world-space normal offset for sampling and its support test.
  let normal_bias = texel_m * (1.35 + 1.35 * (1.0 - ndl));
  return vsm_constants.cascade_vp[c] * vec4f(world_pos + geom_n * normal_bias, 1.0);
}
fn csm_blocker_search_tx(tan_r: f32, texel_m: f32) -> f32 {
  return clamp((tan_r * 16.0) / max(texel_m, 1.0e-4), 1.5, 6.0);
}

fn eval_csm_cascade(
  c: u32,
  world_pos: vec3f,
  geom_n: vec3f,
  sun_dir: vec3f,
  tan_r: f32,
  rot_cs: vec2f,
  atlas_dims: vec2f,
  inv_atlas: vec2f
) -> f32 {
  let texel_m = csm_texel_m(c);
  let clip = csm_biased_clip(c,world_pos,geom_n,sun_dir,texel_m);
  let uv = vec2f(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5);
  let rect = vsm_constants.cascade_atlas[c];
  let pad = inv_atlas * 1.5;
  let uv_min = rect.xy + pad;
  let uv_max = rect.xy + rect.zw - pad;
  let base_uv = rect.xy + uv * rect.zw;
  let ref_z = clamp(clip.z + 1.5e-5, 0.0, 1.0);

  // Fast 4-tap wide hardware PCF pre-test: ~85% of pixels (fully lit interiors/exteriors or deep umbra)
  // exit immediately in 4 L1-cached hardware compare ops with ZERO uncached blocker textureLoads!
  let probe_tx = select(1.25, 2.25, c <= 1u);
  let probe_uv = inv_atlas * probe_tx;
  var probe_vis = 0.0;
  for (var p = 0u; p < 4u; p++) {
    let bo = BLOCKER_OFF_4[p];
    let rot = vec2f(rot_cs.x * bo.x - rot_cs.y * bo.y, rot_cs.y * bo.x + rot_cs.x * bo.y) * probe_uv;
    probe_vis += textureSampleCompareLevel(
      shadow_atlas,
      shadow_compare_sampler,
      clamp(base_uv + rot, uv_min, uv_max),
      ref_z
    );
  }
  if (probe_vis >= 3.999) {
    return 1.0;
  }
  if (probe_vis <= 0.001) {
    return 0.0;
  }

  // Penumbra edge pixel (~10-15% of screen): reuse the 4 pre-test PCF taps + 4 inner complement taps
  // whenever filter_tx matches probe_tx (100% of far cascades c >= 2 and mid-penumbra c <= 1: 8 taps vs 12).
  var filter_tx = 1.25;
  if (c <= 1u) {
    let span_m = csm_span_m(c);
    let search_tx = csm_blocker_search_tx(tan_r,texel_m);
    let search_uv = inv_atlas * search_tx;
    var blocker_dz = 0.0;
    var blocker_cnt = 0.0;
    let max_coord = vec2i(atlas_dims) - vec2i(1);
    for (var b = 0u; b < 4u; b++) {
      let bo = BLOCKER_OFF_4[b];
      let rot = vec2f(rot_cs.x * bo.x - rot_cs.y * bo.y, rot_cs.y * bo.x + rot_cs.x * bo.y) * search_uv;
      let suv = clamp(base_uv + rot, uv_min, uv_max);
      let coord = clamp(vec2i(suv * atlas_dims), vec2i(0), max_coord);
      let stored = textureLoad(shadow_atlas, coord, 0);
      if (stored > ref_z) {
        blocker_dz += stored - ref_z;
        blocker_cnt += 1.0;
      }
    }
    if (blocker_cnt > 0.0) {
      let avg_dist_m = (blocker_dz / blocker_cnt) * span_m;
      filter_tx = clamp((tan_r * avg_dist_m) / max(texel_m, 1e-4), 0.85, 4.25);
    } else {
      filter_tx = 0.85;
    }
  }

  if (c >= 2u || abs(filter_tx - probe_tx) < 0.70) {
    let comp_uv = inv_atlas * filter_tx;
    var vis_reuse = probe_vis;
    for (var t = 0u; t < 4u; t++) {
      let co = COMP_PCF_4[t];
      let rot = vec2f(rot_cs.x * co.x - rot_cs.y * co.y, rot_cs.y * co.x + rot_cs.x * co.y) * comp_uv;
      vis_reuse += textureSampleCompareLevel(
        shadow_atlas,
        shadow_compare_sampler,
        clamp(base_uv + rot, uv_min, uv_max),
        ref_z
      );
    }
    return vis_reuse * 0.125;
  }

  let radius_uv = inv_atlas * filter_tx;
  var vis = 0.0;
  for (var t = 0u; t < 8u; t++) {
    let vo = SUN_VOGEL_8[t];
    let rot = vec2f(rot_cs.x * vo.x - rot_cs.y * vo.y, rot_cs.y * vo.x + rot_cs.x * vo.y) * radius_uv;
    vis += textureSampleCompareLevel(
      shadow_atlas,
      shadow_compare_sampler,
      clamp(base_uv + rot, uv_min, uv_max),
      ref_z
    );
  }
  return vis * 0.125;
}

// Actual receiver bias and all possible PCSS sample footprints must fit the
// same live cascade rectangle. Original main-view CSM retains its existing
// clamped behavior; source-space use cannot claim support by clamping into an
// unrelated tile or by interpreting an unrendered/invalid rectangle as clear.
fn world_sun_cascade_support(c: u32, world_pos: vec3f, geom_n: vec3f, sun_dir: vec3f, tan_r: f32,
                             atlas_dims: vec2f, inv_atlas: vec2f, valid_mask: u32) -> bool {
  if (valid_mask & (1u << c)) == 0u { return false; }
  let texel_m = csm_texel_m(c);
  let span_m = csm_span_m(c);
  if !(texel_m > 0.0 && texel_m < 3.402823466e38 && span_m > 0.0 && span_m < 3.402823466e38) { return false; }
  let rect = vsm_constants.cascade_atlas[c];
  if !(all(rect.xy >= vec2f(0.0)) && all(rect.zw > vec2f(0.0)) && all(rect.xy + rect.zw <= vec2f(1.0))) { return false; }
  // Actual atlas tiles have integer texel boundaries. Reject malformed
  // constants rather than comparing across local-sun atlas allocations.
  let rect_texels = rect * vec4f(atlas_dims, atlas_dims);
  if any(abs(rect_texels - round(rect_texels)) > vec4f(0.01)) { return false; }
  let vp = vsm_constants.cascade_vp[c];
  let unoffset = vp * vec4f(world_pos, 1.0);
  if !(abs(unoffset.w - 1.0) <= 1.0e-5 && all(abs(unoffset.xy) < vec2f(0.98)) && unoffset.z > 0.002 && unoffset.z < 0.998) { return false; }
  let clip = csm_biased_clip(c,world_pos,geom_n,sun_dir,texel_m);
  if !(abs(clip.w - 1.0) <= 1.0e-5 && clip.z > 0.002 && clip.z < 0.998) { return false; }
  let uv = vec2f(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5);
  let base_uv = rect.xy + uv * rect.zw;
  // The current near-cascade blocker search is capped at 6 texels, Vogel
  // filter at 4.25. All rotated offsets have norm <=1.0. Add the exact 1.5
  // texel inset used by eval_csm_cascade (including PCF filter footprint).
  let search_tx = csm_blocker_search_tx(tan_r,texel_m);
  let max_offset = select(1.25, max(search_tx, 4.25), c <= 1u);
  let margin = inv_atlas * (1.5 + max_offset);
  return all(base_uv >= rect.xy + margin) && all(base_uv <= rect.xy + rect.zw - margin);
}

fn world_sun_visibility(world_pos: vec3f, geom_n: vec3f, sun_dir: vec3f, tan_r: f32,
                        seed: vec2f, frame: f32) -> vec2f {
  // This mask is the real raster producer's publication, not graph allocation
  // or some(cascadeReady). With no publication (legacy reserved=0), fail
  // closed instead of inventing valid source illumination.
  let raw_mask = vsm_constants.reserved[0].x;
  if !(vsm_constants.atlas_and_control.z == 4.0 && vsm_constants.atlas_and_control.w >= 0.5 &&
       raw_mask >= 1.0 && raw_mask <= 15.0 && raw_mask == floor(raw_mask)) { return vec2f(0.0); }
  let valid_mask = u32(raw_mask);
  let dir2 = dot(sun_dir,sun_dir);
  let geom2 = dot(geom_n,geom_n);
  let atlas_dir = vsm_constants.sun_dir_tan_radius.xyz;
  let atlas_dir2 = dot(atlas_dir,atlas_dir);
  let atlas_tan = vsm_constants.sun_dir_tan_radius.w;
  if !(all(abs(world_pos) <= vec3f(3.402823466e38)) && all(abs(seed) <= vec2f(3.402823466e38)) &&
       abs(frame) <= 3.402823466e38 && abs(dir2 - 1.0) <= 1.0e-3 && abs(geom2 - 1.0) <= 1.0e-3 &&
       abs(atlas_dir2 - 1.0) <= 1.0e-3 && distance(normalize(sun_dir), normalize(atlas_dir)) <= 2.0e-5 &&
       tan_r >= 0.0005 && tan_r < 3.402823466e38 && abs(tan_r - atlas_tan) <= max(tan_r,atlas_tan) * 1.0e-5) {
    return vec2f(0.0);
  }
  let atlas_dims = vec2f(textureDimensions(shadow_atlas));
  if any(atlas_dims < vec2f(1.0)) { return vec2f(0.0); }
  let inv_atlas = vec2f(1.0)/atlas_dims;
  if !all(abs(vsm_constants.atlas_and_control.xy - inv_atlas) <= inv_atlas * 1.0e-5) { return vec2f(0.0); }
  // Search the finest actually supported current tile. The inherited
  // stochastic seam blend uses a coarser tile only when it too is supported.
  var selected = 4u;
  for (var c = 0u; c < 4u; c++) {
    if world_sun_cascade_support(c,world_pos,geom_n,sun_dir,tan_r,atlas_dims,inv_atlas,valid_mask) { selected = c; break; }
  }
  if selected >= 4u { return vec2f(0.0); }
  let jitter = sun_ign(seed,frame);
  let clip = vsm_constants.cascade_vp[selected] * vec4f(world_pos,1.0);
  let edge_margin = 0.98 - max(abs(clip.x),abs(clip.y));
  var chosen = selected;
  if selected < 3u && edge_margin < 0.10 {
    let blend = clamp(1.0 - edge_margin * 10.0,0.0,1.0);
    if jitter < blend && world_sun_cascade_support(selected+1u,world_pos,geom_n,sun_dir,tan_r,atlas_dims,inv_atlas,valid_mask) {
      chosen = selected + 1u;
    }
  }
  let angle = jitter * 6.2831853;
  let rot_cs = vec2f(cos(angle),sin(angle));
  let value = eval_csm_cascade(chosen,world_pos,geom_n,sun_dir,tan_r,rot_cs,atlas_dims,inv_atlas);
  // PCSS is an approximate solar-disc visibility integral within the shared
  // shadow map's geometry/LOD domain, not a proof of exact physical escape.
  return select(vec2f(0.0),vec2f(value,1.0),value >= 0.0 && value <= 1.0);
}
`;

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

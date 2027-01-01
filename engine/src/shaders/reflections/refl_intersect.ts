/**
 * Unified Half-Res Hybrid Reflections Trace Shaders (Wave 3.2):
 *   - Pass R1 (`reflUnifiedTraceHizWrfWgsl`): 1-pass Hi-Z screen-space raymarch -> instant
 *     3-cascade `WorldRadianceField` 2-level-mip DDA -> sky IBL, plus compact indirect queue
 *     for near-mirror off-screen misses (`roughness < 0.08`) and inline dual-lobe clearcoat.
 *   - Pass R1b (`reflUnifiedMirrorTraceWgsl` + `reflUnifiedMirrorShadeWgsl`): Decoupled sparse
 *     indirect Core8 CWBVH-8 exact triangle trace + lean hit shade (`SunCSM` + `WorldRadianceField`
 *     multi-bounce GI + GGX sun specular + sky IBL, `0` workgroups when no mirror misses exist).
 *
 * Output `raw_rad` (`r32uint` rgb9e5) is stored in un-exposed Linear Rec.2020 so Pass R1b
 * needs zero exposure buffer and Pass R2 (`Refl/Denoise`) applies `currentExposure` once.
 */
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import {
  REFL_SECONDARY_POOL_WGSL,
  SSSR_RECEIVER_LOBES_WGSL
} from "../../render/reflections/SssrAbi.js";
import { OPAQUE_DEFERRED_FLAG_COAT } from "../deferred_surface_read.js";
import { giCwbvh8OpaqueMirrorCore8InlineWgsl } from "../gi/gi_cwbvh8.js";
import { WRF_COMMON_WGSL, wrfDdaHelpersWgsl, wrfSurfaceLookupHelpersWgsl } from "../gi/world_radiance_field.js";
import { NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL } from "../native/native_environment_sample.js";
import { VSM_SAMPLING_TYPES_WGSL } from "../vsm/vsm_sampling.js";
import { SSSR_FRAME_WGSL, SSSR_MATH_WGSL, SSSR_VNDF_WGSL } from "./refl_common.js";
import { SSSR_SURFACE_LOBES_WGSL } from "./refl_surface_lobes.js";

/** Compact 96-byte reflection lighting, feature control & dynamic-AABB guard uniform. */
export const REFL_LIGHTING_PARAMS_BYTES = 96;

/** Roughness alpha threshold below which off-screen Hi-Z misses escalate to sparse Core8 mirror trace (`r < 0.04`). */
export const REFL_MIRROR_EXACT_MAX_ALPHA = 0.0016;

export const REFL_RAW_AUX_CODEC_WGSL = /* wgsl */ `
const REFL_RAW_AUX_CB_SKIP_BIT: u32 = 1u << 29u;

struct ReflLightingParams {
  sun_dir_active: vec4f, // xyz = unit dir TO sun, w = hasSun (0/1)
  sun_irr_exp: vec4f,    // rgb = linear Rec.709 W/m^2, w = preExposure (for secondary clearcoat)
  cam_wrf: vec4f,        // xyz = camera world pos, w = hasWrf (0/1)
  flags: vec4u,          // x = bit0:hasSunCsm | bit1:hasMirrorCwbvh | bit2:hasPrevHdr | bit3:allowCoat | bit4:secBank, y = frameIndex, z = mirrorCap, w = maxMip
  dyn_box_min: vec4f,    // xyz = merged dynamic AABB min (padded), w = hasDynBox (0/1)
  dyn_box_max: vec4f,    // xyz = merged dynamic AABB max (padded), w = allowMirrorCheckerboard (0/1)
}

fn refl_raw_aux_pack(
  sub: u32,
  lobe: u32,
  is_mirror: bool,
  hit_dist: f32,
  is_sky: bool,
  sky_frac: f32,
  valid: bool,
  rough_r: f32
) -> u32 {
  let d10 = refl_pack_hit_dist10(hit_dist, is_sky);
  let sf5 = u32(round(clamp(sky_frac, 0.0, 1.0) * 31.0)) & 31u;
  let r8 = u32(round(clamp(rough_r, 0.0, 1.0) * 255.0)) & 255u;
  return (sub & 3u) |
    ((lobe & 1u) << 2u) |
    select(0u, 1u << 3u, is_mirror) |
    ((d10 & 1023u) << 4u) |
    (sf5 << 14u) |
    select(0u, 1u << 19u, valid) |
    select(0u, 1u << 20u, is_sky) |
    (r8 << 21u);
}

fn refl_raw_aux_sub(a: u32) -> u32 { return a & 3u; }
fn refl_raw_aux_lobe(a: u32) -> u32 { return (a >> 2u) & 1u; }
fn refl_raw_aux_is_mirror(a: u32) -> bool { return (a & (1u << 3u)) != 0u; }
fn refl_raw_aux_hit_dist(a: u32) -> f32 { return refl_unpack_hit_dist10((a >> 4u) & 1023u); }
fn refl_raw_aux_sky_frac(a: u32) -> f32 { return f32((a >> 14u) & 31u) * (1.0 / 31.0); }
fn refl_raw_aux_valid(a: u32) -> bool { return (a & (1u << 19u)) != 0u; }
fn refl_raw_aux_is_sky(a: u32) -> bool { return (a & (1u << 20u)) != 0u; }
fn refl_raw_aux_rough(a: u32) -> f32 { return f32((a >> 21u) & 255u) * (1.0 / 255.0); }
fn refl_raw_aux_cb_skip(a: u32) -> bool { return (a & REFL_RAW_AUX_CB_SKIP_BIT) != 0u; }
`;

/**
 * Pass R1: Unified Half-Res Hi-Z + WorldRadianceField DDA Reflection Tracer (`@workgroup_size(8, 8)`).
 * Storage buffer count: 6 (4 in Group 0 + 2 in Group 1 <= 8 WebGPU Core limit).
 */
export function reflUnifiedTraceHizWrfWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_VNDF_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL}
${WRF_COMMON_WGSL}
${REFL_RAW_AUX_CODEC_WGSL}

// Group 0: G-Buffer, Hi-Z, previous HDR, sky IBL, outputs, and mirror queue
@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> lighting: ReflLightingParams;
@group(0) @binding(2) var final_depth: texture_depth_2d;
@group(0) @binding(3) var depth_hierarchy: texture_2d<f32>;
@group(0) @binding(4) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(5) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(6) var reflection_lobes: texture_2d<u32>;
@group(0) @binding(7) var prev_hdr: texture_2d<f32>;
@group(0) @binding(8) var prev_depth: texture_depth_2d;
@group(0) @binding(9) var env_spec: texture_2d<f32>;
@group(0) @binding(10) var linear_sampler: sampler;
@group(0) @binding(11) var<storage, read> prev_exposure: array<f32>;
@group(0) @binding(12) var out_raw_rad: texture_storage_2d<r32uint, write>;
@group(0) @binding(13) var out_raw_aux: texture_storage_2d<r32uint, write>;
@group(0) @binding(14) var<storage, read_write> mirror_queue: array<vec2u>;
@group(0) @binding(15) var<storage, read_write> mirror_args: array<atomic<u32>>;
@group(0) @binding(16) var<storage, read_write> secondary_base: array<u32>;

// Group 1: Shared 3-cascade WorldRadianceField read buffers + optional sparse reflective tile list
@group(1) @binding(0) var<uniform> wrf_params: WrfParams;
@group(1) @binding(1) var<storage, read> wrf_occ: array<u32>;
@group(1) @binding(2) var<storage, read> wrf_total: array<u32>;
@group(1) @binding(3) var<storage, read> refl_tile_list: array<u32>;

${wrfDdaHelpersWgsl("wrf_occ", "wrf_total")}

var<workgroup> wg_mirror_count: atomic<u32>;
var<workgroup> wg_mirror_base: u32;

fn refl_blue_xi(coord: vec2u, frame_idx: u32, salt: u32) -> vec2f {
  // Low-discrepancy R2 + IGN hash (0 storage buffer overhead, well-stratified per pixel & frame).
  let p = vec2f(coord);
  let ign = fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
  let t = f32((frame_idx + salt * 17u) & 255u);
  let u0 = fract(ign + 0.7548776662 * t);
  let u1 = fract(refl_hash_u01(coord, frame_idx * 3u + salt) + 0.5698402910 * t);
  return vec2f(u0, u1);
}

fn refl_sample_sky_2020(dir: vec3f, rough: f32) -> vec3f {
  let sky_709 = max(sample_native_environment_atlas(env_spec, linear_sampler, normalize(dir), rough), vec3f(0.0));
  return max(sssr_to2020(sky_709), vec3f(0.0));
}

struct HizHit {
  pos: vec3f,
  valid: bool,
}

fn refl_depth_extent(mip: i32) -> vec2u {
  return max(vec2u(1u), frame.dimensions.xy >> vec2u(u32(mip)));
}

fn refl_depth_minmax_at_mip(px: vec2i, mip: i32) -> vec2f {
  if (mip == 0) {
    let z = textureLoad(final_depth, clamp(px, vec2i(0), vec2i(frame.dimensions.xy) - vec2i(1)), 0);
    return vec2f(z, z);
  }
  let ext = vec2i(refl_depth_extent(mip)) - vec2i(1);
  return textureLoad(depth_hierarchy, clamp(px, vec2i(0), ext), mip - 1).xy;
}

fn refl_march_hiz(origin: vec3f, direction: vec3f, alpha: f32, refl_dir: vec3f) -> HizHit {
  var pos = origin;
  if (!sssr_finite3(direction) || all(direction.xy == vec2f(0.0))) {
    return HizHit(pos, false);
  }
  let floor_off = select(vec2f(1.0), vec2f(0.0), direction.xy < vec2f(0.0));
  let uv_off = (0.005 / vec2f(frame.dimensions.xy)) * select(vec2f(1.0), vec2f(-1.0), direction.xy < vec2f(0.0));
  let dims0 = vec2f(frame.dimensions.xy);
  let inv_dir_x = select(0.0, 1.0 / direction.x, direction.x != 0.0);
  let inv_dir_y = select(0.0, 1.0 / direction.y, direction.y != 0.0);
  let inv_dir_z = select(0.0, 1.0 / direction.z, direction.z < 0.0);
  let init_plane = (floor(origin.xy * dims0) + floor_off) / dims0 + uv_off;
  var init_t = vec2f(3.402823466e38);
  if (direction.x != 0.0) {
    init_t.x = (init_plane.x - origin.x) * inv_dir_x;
  }
  if (direction.y != 0.0) {
    init_t.y = (init_plane.y - origin.y) * inv_dir_y;
  }
  var dist = min(init_t.x, init_t.y);
  pos = origin + dist * direction;

  let is_rough = alpha >= 0.0225;
  let is_mirror = alpha < ${REFL_MIRROR_EXACT_MAX_ALPHA};
  let max_mip = i32(min(frame.dimensions.z, lighting.flags.w));
  var mip = select(min(1, max_mip), min(2, max_mip), is_rough);
  let max_steps = select(select(20u, 56u, is_mirror), 12u, is_rough);

  let p22 = frame.projection[2].z;
  let p32 = frame.projection[3].z;
  let min_delta_uv = 2.0 / dims0;

  for (var iter = 0u; iter < max_steps; iter++) {
    if (!sssr_finite3(pos) || !sssr_inside(pos.xy) || pos.z < 0.0 || pos.z > 1.0) {
      return HizHit(pos, false);
    }
    let dims = vec2f(refl_depth_extent(mip));
    let cell = pos.xy * dims;
    let depth_mm = refl_depth_minmax_at_mip(vec2i(cell), mip);
    let surf_z = depth_mm.y;
    let xy_plane = (floor(cell) + floor_off) / dims + uv_off;
    var isect = vec3f(3.402823466e38);
    if (direction.x != 0.0) {
      isect.x = (xy_plane.x - origin.x) * inv_dir_x;
    }
    if (direction.y != 0.0) {
      isect.y = (xy_plane.y - origin.y) * inv_dir_y;
    }
    if (direction.z < 0.0) {
      isect.z = (surf_z - origin.z) * inv_dir_z;
    }
    let nearest = min(min(isect.x, isect.y), isect.z);
    let above = surf_z < pos.z;
    let skipped = bitcast<u32>(nearest) != bitcast<u32>(isect.z) && above;
    if (above) {
      dist = nearest;
    }
    pos = origin + dist * direction;
    if (skipped) {
      mip = min(mip + 1, max_mip);
    } else {
      if (mip == 0) {
        let cell_step = min(isect.x, isect.y);
        if (!any(abs(pos.xy - origin.xy) >= min_delta_uv)) {
          if (cell_step > dist + 1.0e-7) {
            dist = cell_step;
            pos = origin + dist * direction;
            continue;
          }
          return HizHit(pos, false);
        }
        if (surf_z > 0.0 && p32 > 0.0) {
          let ray_lin = p32 / max(pos.z + p22, 1.0e-6);
          let surf_lin = p32 / max(surf_z + p22, 1.0e-6);
          let thick_tol = clamp(max(frame.settings.y, ray_lin * 0.025), 0.03, 0.35);
          if (ray_lin - surf_lin > thick_tol) {
            // Ray passed behind a thin foreground occluder (e.g. stepping stone / bridge / railing):
            // step past this cell AND bump mip so dual-channel minReverseZ skips the whole occluder tile!
            if (cell_step > dist + 1.0e-7) {
              dist = cell_step;
              pos = origin + dist * direction;
              mip = min(mip + 1, max_mip);
              continue;
            }
            return HizHit(pos, false);
          }
        }
        // Step past backfacing foreground occluders (e.g. stepping-stone/coping edges) instead of
        // terminating early and escalating an on-screen background reflection to Core8 CWBVH-8.
        let hit_px = sssr_clamp(vec2i(pos.xy * dims0));
        let hit_rt2 = textureLoad(gbuf_rt2, hit_px, 0).xy;
        if (deferred_is_valid_pixel(hit_rt2.y, frame.dimensions.w)) {
          let hit_n = deferred_oct_decode(unpack2x16snorm(hit_rt2.x));
          if (dot(hit_n, refl_dir) > 0.22) {
            if (cell_step > dist + 1.0e-7) {
              dist = cell_step;
              pos = origin + dist * direction;
              mip = min(mip + 1, max_mip);
              continue;
            }
            return HizHit(pos, false);
          }
        }
        return HizHit(pos, true);
      }
      // Dual-channel min+max HZB fast foreground-occluder skip:
      // When moving away from camera (direction.z <= 0) and even the FARTHEST depth in this
      // 2^mip x 2^mip tile (depth_mm.x = minReverseZ > 0) lies strictly in front of the ray
      // beyond thick_tol across the entire tile, zero pixels inside can hit -> skip whole tile!
      if (direction.z <= 0.0 && depth_mm.x > 0.0 && pos.z < depth_mm.x && p32 > 0.0) {
        let tile_step = min(isect.x, isect.y);
        if (tile_step > dist + 1.0e-7) {
          let ray_lin_m = p32 / max(pos.z + p22, 1.0e-6);
          let far_lin_m = p32 / max(depth_mm.x + p22, 1.0e-6);
          let exit_z = origin.z + tile_step * direction.z;
          let exit_lin_m = p32 / max(exit_z + p22, 1.0e-6);
          let thick_tol_m = clamp(max(frame.settings.y, exit_lin_m * 0.025), 0.03, 0.35);
          if (ray_lin_m - far_lin_m > thick_tol_m) {
            dist = tile_step;
            pos = origin + dist * direction;
            mip = min(mip + 1, max_mip);
            continue;
          }
        }
      }
      mip -= 1;
    }
  }
  return HizHit(pos, false);
}

fn refl_sample_prev_hdr_unexposed(uv: vec2f, inv_prev_exp: f32, rough: f32, hit_dist: f32) -> vec3f {
  if (rough < 0.08) {
    let c = textureSampleLevel(prev_hdr, linear_sampler, uv, 0.0).rgb;
    return max(c * inv_prev_exp, vec3f(0.0));
  }
  // 4-tap roughness-cone prefiltered gather suppresses MIP-0 emissive-strip point aliasing
  // on brushed metals / glossy surfaces without needing a separate HDR mip chain.
  let dims_f = max(vec2f(frame.dimensions.xy), vec2f(1.0));
  let aspect = dims_f.y / dims_f.x;
  let r_v = clamp(rough * rough * min(max(hit_dist, 0.25), 14.0) * 0.08, 1.0 / dims_f.y, 0.014);
  let o1 = vec2f(r_v * aspect, r_v * 0.42);
  let o2 = vec2f(-r_v * 0.42 * aspect, r_v);
  let lo = vec2f(0.002);
  let hi = vec2f(0.998);
  let c0 = max(textureSampleLevel(prev_hdr, linear_sampler, clamp(uv + o1, lo, hi), 0.0).rgb, vec3f(0.0));
  let c1 = max(textureSampleLevel(prev_hdr, linear_sampler, clamp(uv - o1, lo, hi), 0.0).rgb, vec3f(0.0));
  let c2 = max(textureSampleLevel(prev_hdr, linear_sampler, clamp(uv + o2, lo, hi), 0.0).rgb, vec3f(0.0));
  let c3 = max(textureSampleLevel(prev_hdr, linear_sampler, clamp(uv - o2, lo, hi), 0.0).rgb, vec3f(0.0));
  return 0.25 * (c0 + c1 + c2 + c3) * inv_prev_exp;
}

fn refl_trace_wrf_or_sky(
  world_pos: vec3f,
  geom_n: vec3f,
  ray_dir: vec3f,
  rough: f32,
  has_wrf: bool
) -> vec4f {
  // Returns rgb = linear Rec.2020 un-exposed radiance, a = encoded hit distance (negative = sky).
  if (has_wrf) {
    let dda_ro = wrf_safe_dda_origin(world_pos, geom_n, ray_dir, 0.02);
    let dda = wrf_trace_dda(dda_ro, ray_dir, 0.0, 64.0, 0u, false, true);
    if (dda.hit) {
      return vec4f(max(sssr_to2020(dda.radiance), vec3f(0.0)), max(dda.t, 0.01));
    }
  }
  return vec4f(refl_sample_sky_2020(ray_dir, rough * 0.35), -1.0);
}

@compute @workgroup_size(8, 8)
fn refl_trace_hiz_wrf(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (lid == 0u) {
    atomicStore(&wg_mirror_count, 0u);
  }
  workgroupBarrier();

  let work_dims = frame.work.xy;
  var work_xy = gid.xy;
  var sparse_valid = true;
  if (frame.state.y != 0u) {
    if (wg_id.x < arrayLength(&refl_tile_list)) {
      let packed_t = refl_tile_list[wg_id.x];
      work_xy = vec2u(packed_t & 0xffffu, packed_t >> 16u) * 8u + local_id.xy;
    } else {
      sparse_valid = false;
    }
  }
  let in_bounds = sparse_valid && all(work_xy < work_dims);
  let rate_u = refl_work_rate();
  let allow_coat = (lighting.flags.x & 8u) != 0u;
  let has_wrf = lighting.cam_wrf.w > 0.5;
  let has_mirror_cwbvh = (lighting.flags.x & 2u) != 0u;
  let has_prev_hdr = (lighting.flags.x & 4u) != 0u && frame.state.z != 0u;
  let max_alpha = frame.settings.x;

  var push_mirror = false;
  var mirror_slot_local = 0u;
  var mirror_dir = vec3f(0.0, 1.0, 0.0);
  var mirror_meta_hi = 0u;

  if (in_bounds) {
    // Read the canonical sub = 0 representative pixel directly (1 G-Buffer load instead of 4x on matte walls!).
    let best_sub = 0u;
    let best_px = refl_work_to_full_pixel(work_xy, 0u);
    let best_z = textureLoad(final_depth, vec2i(best_px), 0);
    var found = false;
    var best_rt2 = vec2u(0u);
    var best_lobes = ReflReceiverLobes(vec3f(0.0, 1.0, 0.0), 1.0, false, vec3f(0.0, 1.0, 0.0), 1.0, false);
    if (best_z > 0.0 && best_z <= 1.0) {
      best_rt2 = textureLoad(gbuf_rt2, vec2i(best_px), 0).xy;
      if (deferred_is_valid_pixel(best_rt2.y, frame.dimensions.w)) {
        let rr = deferred_decode_base_roughness(textureLoad(gbuf_rt1, vec2i(best_px), 0).a);
        let base_a_chk = rr * rr;
        let has_coat_bit = allow_coat && (best_rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
        if (base_a_chk < max_alpha || has_coat_bit) {
          let norm = deferred_oct_decode(unpack2x16snorm(best_rt2.x));
          best_lobes = refl_receiver_lobes(best_px, best_rt2.y, norm, base_a_chk, allow_coat, max_alpha);
          found = best_lobes.coat_eligible || best_lobes.base_eligible;
        }
      }
    }

    if (!found) {
      textureStore(out_raw_rad, vec2i(work_xy), vec4u(REFL_RADIANCE_INVALID, 0u, 0u, 0u));
      textureStore(out_raw_aux, vec2i(work_xy), vec4u(0u));
    } else {
      let primary_lobe = select(0u, 1u, best_lobes.coat_eligible);
      let target_n = select(best_lobes.base_normal, best_lobes.coat_normal, best_lobes.coat_eligible);
      let target_a = select(best_lobes.base_alpha, best_lobes.coat_alpha, best_lobes.coat_eligible);
      let target_r = sqrt(max(target_a, 4.0e-6));
      let geom_n = deferred_unpack_oct8((best_rt2.y >> 8u) & 0xffffu);

      let origin_uv = sssr_uv(vec2i(best_px));
      let world_pos = sssr_unproject(vec3f(origin_uv, best_z), frame.inv_view_projection);
      let p22_o = frame.projection[2].z;
      let p32_o = frame.projection[3].z;
      var view_depth = 0.05;
      if (p32_o > 0.0) {
        view_depth = max(p32_o / max(best_z + p22_o, 1.0e-6), 0.05);
      } else {
        view_depth = max(abs(sssr_unproject(vec3f(origin_uv, best_z), frame.inv_projection).z), 0.05);
      }
      let to_cam = lighting.cam_wrf.xyz - world_pos;
      let v_len = max(length(to_cam), 1.0e-5);
      let view_dir = to_cam / v_len;

      let xi = refl_blue_xi(work_xy, lighting.flags.y, 0u);
      var refl_dir = reflect(-view_dir, target_n);
      if (target_a >= 0.0004) {
        // Trim extreme GGX grazing tail on rough single-ray SSR (r >= 0.08) to curb boiling fireflies.
        let xi_bias = vec2f(xi.x * select(1.0, 0.72, target_r >= 0.08), xi.y);
        refl_dir = sssr_reflection(-view_dir, target_n, target_a, xi_bias);
      }
      // Keep sampled reflection ray strictly above the geometric plane to avoid immediate self-hit.
      let r_dot_g = dot(refl_dir, geom_n);
      if (r_dot_g < 0.02) {
        refl_dir = normalize(refl_dir + geom_n * (0.04 - r_dot_g));
      }

      // Stage A: Fast Hi-Z screen-space raymarch for crisp & glossy lobes (r < 0.16), smoothly
      // crossfading brushed/rough metals (r in [0.12, 0.16]) into prefiltered WRF DDA so wide
      // 1-spp GGX cones never boil on sunlit edges; rougher lobes go straight to smooth WRF DDA.
      let is_mirror_lobe = target_a < ${REFL_MIRROR_EXACT_MAX_ALPHA};
      var ssr_rad = vec3f(0.0);
      var ssr_conf = 0.0;
      var ssr_dist = -1.0;

      if (has_prev_hdr && target_r < 0.16) {
        let p_bias = world_pos + geom_n * max(0.012, view_depth * 0.0025);
        // Clip reflection ray end strictly in front of camera near plane in view space so clip.w > 0 always!
        // Use full 64 m world reach for rays moving away from camera so planar pools (e.g. Atrium) resolve
        // on-screen walls & hero geometry in Hi-Z SSR instead of escalating 100k rays to Core8 CWBVH-8.
        let view_row2 = vec4f(frame.view[0].z, frame.view[1].z, frame.view[2].z, frame.view[3].z);
        let v_orig_z = dot(view_row2.xyz, p_bias) + view_row2.w;
        let v_dir_z = dot(view_row2.xyz, refl_dir);
        var ray_len = 64.0;
        if (v_dir_z > 1.0e-4) {
          let max_fwd = (-0.18 - v_orig_z) / v_dir_z;
          ray_len = min(ray_len, max_fwd);
        }
        if (v_orig_z < -0.18 && ray_len > 0.05 && v_dir_z <= select(0.35, 0.65, is_mirror_lobe)) {
        let ss_origin = sssr_project(p_bias, frame.view_projection);
        let ss_far = sssr_project(p_bias + refl_dir * ray_len, frame.view_projection);
        let ss_dir = ss_far - ss_origin;
        if (sssr_inside(ss_origin.xy) && ss_origin.z > 0.0 && ss_origin.z <= 1.0 && dot(ss_dir.xy, ss_dir.xy) > 1.0e-10) {
          let hit = refl_march_hiz(ss_origin, ss_dir, target_a, refl_dir);
          if (hit.valid && sssr_inside(hit.pos.xy) && hit.pos.z > 0.0 && hit.pos.z <= 1.0) {
            let delta = abs(hit.pos.xy - origin_uv);
            if (any(delta >= 2.0 / vec2f(frame.dimensions.xy))) {
              let hpx = sssr_clamp(vec2i(hit.pos.xy * vec2f(frame.dimensions.xy)));
              let hz = textureLoad(final_depth, hpx, 0);
              if (hz > 0.0 && hz <= 1.0) {
                let p22_c = frame.projection[2].z;
                let p32_c = frame.projection[3].z;
                let ray_lin_c = p32_c / max(hit.pos.z + p22_c, 1.0e-6);
                let surf_lin_c = p32_c / max(hz + p22_c, 1.0e-6);
                let err_d = abs(ray_lin_c - surf_lin_c);
                let eff_thick = clamp(max(frame.settings.y, ray_lin_c * 0.025), 0.03, 0.35);
                if (err_d < eff_thick) {
                  let hit_world = sssr_unproject(vec3f(hit.pos.xy, hz), frame.inv_view_projection);
                  let prev_ss = sssr_project(hit_world, frame.previous_view_projection);
                  if (all(prev_ss.xy > vec2f(0.002)) && all(prev_ss.xy < vec2f(0.998)) && prev_ss.z > 0.0) {
                    let prev_px = sssr_clamp(vec2i(prev_ss.xy * vec2f(frame.dimensions.xy)));
                    let pz = textureLoad(prev_depth, prev_px, 0);
                    let rel_pz = abs(pz - prev_ss.z) / max(max(pz, prev_ss.z), 1.0e-5);
                    if (pz > 0.0 && rel_pz < 0.12) {
                      let fov_b = select(0.045, 0.015, is_mirror_lobe) * vec2f(f32(frame.dimensions.y) / f32(frame.dimensions.x), 1.0);
                      let b_xy = smoothstep(vec2f(0.0), fov_b, prev_ss.xy) *
                        (vec2f(1.0) - smoothstep(vec2f(1.0) - fov_b, vec2f(1.0), prev_ss.xy));
                      let thick_w = 1.0 - smoothstep(eff_thick * 0.68, eff_thick, err_d);
                      let inv_pe = 1.0 / max(prev_exposure[0], 1.0e-20);
                      ssr_dist = length(hit_world - world_pos);
                      ssr_rad = refl_sample_prev_hdr_unexposed(prev_ss.xy, inv_pe, target_r, ssr_dist);
                      let rough_ssr_fade = 1.0 - smoothstep(0.12, 0.16, target_r);
                      ssr_conf = b_xy.x * b_xy.y * thick_w * rough_ssr_fade;
                    }
                  }
                }
              }
            }
          }
        }
        }
      }

      // Stage B: Off-screen / occluded miss resolution.
      // Only true mirror lobes (r < 0.04) escalate to sparse Core8 exact triangle trace;
      // static off-screen misses use a dynamic-AABB-guarded 2x1 checkerboard (100% full-rate on F0,
      // whip-pans, and any ray intersecting moving object bounds like Atrium's rotating armillary!).
      var final_rad = ssr_rad;
      var final_dist = ssr_dist;
      var is_sky = false;
      var sky_frac = 0.0;
      var cb_skip = false;

      if (ssr_conf < 0.96) {
        if (is_mirror_lobe && has_mirror_cwbvh && ssr_conf < 0.25) {
          if (lighting.dyn_box_max.w > 0.5 && (((work_xy.x ^ work_xy.y ^ lighting.flags.y) & 1u) != 0u)) {
            var hits_dyn = false;
            if (lighting.dyn_box_min.w > 0.5) {
              let safe_rd = select(refl_dir, select(vec3f(1.0e-6), vec3f(-1.0e-6), refl_dir < vec3f(0.0)), abs(refl_dir) < vec3f(1.0e-6));
              let inv_rd = vec3f(1.0) / safe_rd;
              let t0 = (lighting.dyn_box_min.xyz - world_pos) * inv_rd;
              let t1 = (lighting.dyn_box_max.xyz - world_pos) * inv_rd;
              let tmin = max(max(min(t0.x, t1.x), min(t0.y, t1.y)), min(t0.z, t1.z));
              let tmax = min(min(max(t0.x, t1.x), max(t0.y, t1.y)), max(t0.z, t1.z));
              hits_dyn = tmax >= max(tmin, 0.0);
            }
            if (!hits_dyn) {
              cb_skip = true;
            }
          }
          if (!cb_skip) {
            // Escalate genuine off-screen mirror misses to sparse coherent Core8 exact trace (Pass R1b).
            push_mirror = true;
            mirror_dir = refl_dir;
            let r5 = u32(round(clamp(target_r * 4.0, 0.0, 1.0) * 31.0)) & 31u;
            mirror_meta_hi = (best_sub & 3u) | ((primary_lobe & 1u) << 2u) | (r5 << 3u);
            mirror_slot_local = atomicAdd(&wg_mirror_count, 1u);
          }
        } else {
          let wrf_res = refl_trace_wrf_or_sky(world_pos, geom_n, refl_dir, target_r, has_wrf);
          let fb_is_sky = wrf_res.a < 0.0;
          final_rad = mix(wrf_res.rgb, ssr_rad, ssr_conf);
          final_dist = select(wrf_res.a, ssr_dist, ssr_conf > 0.5);
          is_sky = fb_is_sky && (ssr_conf < 0.5);
          sky_frac = select(0.0, 1.0 - ssr_conf, fb_is_sky);
        }
      }

      textureStore(out_raw_rad, vec2i(work_xy), vec4u(refl_pack_rad_u32(final_rad, !push_mirror && !cb_skip), 0u, 0u, 0u));
      let packed_aux = refl_raw_aux_pack(
        best_sub,
        primary_lobe,
        is_mirror_lobe,
        final_dist,
        is_sky,
        sky_frac,
        true,
        target_r
      ) | select(0u, REFL_RAW_AUX_CB_SKIP_BIT, cb_skip);
      textureStore(out_raw_aux, vec2i(work_xy), vec4u(packed_aux, 0u, 0u, 0u));

      // Inline Dual-Lobe Clearcoat Secondary Base (zero extra continuation passes or tile pools!).
      if (allow_coat && best_lobes.coat_eligible && best_lobes.base_eligible) {
        let base_r = sqrt(max(best_lobes.base_alpha, 4.0e-6));
        let xi_b = refl_blue_xi(work_xy, lighting.flags.y, 7u);
        var r_base = reflect(-view_dir, best_lobes.base_normal);
        if (best_lobes.base_alpha >= 0.0004) {
          r_base = sssr_reflection(-view_dir, best_lobes.base_normal, best_lobes.base_alpha, xi_b);
        }
        let rb_g = dot(r_base, geom_n);
        if (rb_g < 0.02) {
          r_base = normalize(r_base + geom_n * (0.04 - rb_g));
        }
        let base_res = refl_trace_wrf_or_sky(world_pos, geom_n, r_base, base_r, has_wrf);
        let base_exposed = base_res.rgb * max(lighting.sun_irr_exp.w, 1.0e-6);
        let sec_bank = (lighting.flags.x >> 4u) & 1u;
        let hw = refl_secondary_history_word(work_xy, sec_bank);
        let mw = refl_secondary_history_meta_word(work_xy, sec_bank);
        if (hw < arrayLength(&secondary_base) && mw < arrayLength(&secondary_base)) {
          secondary_base[hw] = refl_pack_rad_u32(base_exposed, true);
          let d10_b = refl_pack_hit_dist10(base_res.a, base_res.a < 0.0);
          secondary_base[mw] = refl_secondary_meta_pack(8u, best_sub, 0x3fffu, d10_b, false);
        }
      }
    }
  }

  workgroupBarrier();
  let wgc = atomicLoad(&wg_mirror_count);
  let alloc = (wgc + 31u) & ~31u;
  if (lid == 0u) {
    if (alloc > 0u) {
      // Align every 8x8 tile's mirror queue allocation to 32-lane warp boundaries so partial edge tiles
      // and checkerboard tiles NEVER misalign subsequent tiles or mix unrelated BLAS trees in one warp!
      let base = atomicAdd(&mirror_args[3], alloc);
      wg_mirror_base = base;
      let clamped_end = min(base + alloc, lighting.flags.z);
      if (clamped_end > 0u) {
        atomicMax(&mirror_args[0], (clamped_end + 63u) >> 6u);
      }
    }
  }
  workgroupBarrier();

  if (push_mirror) {
    let dst = wg_mirror_base + mirror_slot_local;
    if (dst < lighting.flags.z && dst < arrayLength(&mirror_queue)) {
      // Pack 12-bit work_x, 12-bit work_y, 2-bit sub, 1-bit lobe, 5-bit rough into entry.x (supports up to 4095x4095 work grid).
      let packed_xy = (work_xy.x & 0xfffu) | ((work_xy.y & 0xfffu) << 12u) | ((mirror_meta_hi & 0xffu) << 24u);
      let packed_dir = pack2x16snorm(deferred_oct_encode(mirror_dir));
      mirror_queue[dst] = vec2u(packed_xy, packed_dir);
    }
  }
  if (lid >= wgc && lid < alloc) {
    let dst = wg_mirror_base + lid;
    if (dst < lighting.flags.z && dst < arrayLength(&mirror_queue)) {
      mirror_queue[dst] = vec2u(0xffffffffu, 0u);
    }
  }
}
`;
}

/** Compact 32-byte trace-to-shade handoff record (`ReflMirrorHit`: pos_t + packed normal/surfaceMeta). */
export const REFL_MIRROR_HIT_BYTES = 32;

const REFL_MIRROR_HIT_STRUCT_WGSL = /* wgsl */ `
struct ReflMirrorHit {
  pos_t: vec4f, // xyz = world hit position, w = hit_t (> 0 hit, < 0 sky/miss)
  surf: vec4u,  // x = oct16 normal, y = albedo rgba8, z = emissive rgb9e5, w = spec4 rgba8
}
`;

/**
 * Pass R1b-1 (`Refl/MirrorTrace`): Lean indirect Core8 CWBVH-8 closest-hit kernel (`@workgroup_size(64)`).
 * Decoupled from SunCSM / WRF / Sky IBL / GGX so peak VGPRs stay low and TU117 occupancy stays high.
 * Storage buffer count: 2 (Group 0: mirror_queue + mirror_hits) + 4 (Group 1 Core8) = 6 (<= 8 WebGPU Core).
 */
export function reflUnifiedMirrorTraceWgsl(withWpo = false, hotOnly = false): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${REFL_RAW_AUX_CODEC_WGSL}
${REFL_MIRROR_HIT_STRUCT_WGSL}
${giCwbvh8OpaqueMirrorCore8InlineWgsl(64, 1, 12, withWpo, 12.0, hotOnly)}

// Group 0: Mirror queue, indirect count (uniform), G-Buffer, hit output
@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> lighting: ReflLightingParams;
@group(0) @binding(2) var<uniform> mirror_count_u: vec4u; // w = mirrorCount
@group(0) @binding(3) var<storage, read> mirror_queue: array<vec2u>;
@group(0) @binding(4) var final_depth: texture_depth_2d;
@group(0) @binding(5) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(6) var<storage, read_write> mirror_hits: array<ReflMirrorHit>;

// Group 1: Core8 CWBVH-8 inline trace resources (declared by giCwbvh8OpaqueMirrorCore8InlineWgsl)

@compute @workgroup_size(64)
fn refl_mirror_trace(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let idx = gid.x;
  let count = min(mirror_count_u.w, min(lighting.flags.z, min(arrayLength(&mirror_queue), arrayLength(&mirror_hits))));
  if (idx >= count) {
    return;
  }

  let entry = mirror_queue[idx];
  let work_xy = vec2u(entry.x & 0xfffu, (entry.x >> 12u) & 0xfffu);
  if (any(work_xy >= frame.work.xy)) {
    return;
  }
  let meta_hi = (entry.x >> 24u) & 0xffu;
  let sub = meta_hi & 3u;

  let full_px = refl_work_to_full_pixel(work_xy, sub);
  let rz = textureLoad(final_depth, vec2i(full_px), 0);
  let rt2 = textureLoad(gbuf_rt2, vec2i(full_px), 0).xy;
  let geom_n = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
  let uv = sssr_uv(vec2i(full_px));
  let world_pos = sssr_unproject(vec3f(uv, rz), frame.inv_view_projection);
  let p22 = frame.projection[2].z;
  let p32 = frame.projection[3].z;
  var view_depth = 0.05;
  if (p32 > 0.0) {
    view_depth = max(p32 / max(rz + p22, 1.0e-6), 0.05);
  } else {
    view_depth = max(abs(sssr_unproject(vec3f(uv, rz), frame.inv_projection).z), 0.05);
  }

  let rd = deferred_oct_decode(unpack2x16snorm(entry.y));
  let ro = world_pos + geom_n * max(0.015, view_depth * 0.0025);

  // Stripped opaque-only Core8 CWBVH-8 closest-hit traversal.
  let hit = mrr_trace_opaque_closest(ro, rd, 40.0, lid);
  if (hit.y >= 0xfffffffeu) {
    mirror_hits[idx] = ReflMirrorHit(vec4f(0.0, 0.0, 0.0, -1.0), vec4u(0u));
    return;
  }

  let ord = hit.y;
  let hit_t = bitcast<f32>(hit.x);
  let tri_idx = hit.z;

  var n_out = -rd;
  if ((tri_idx & 0x80000000u) != 0u) {
    let proxy_axis = (tri_idx >> 1u) & 3u;
    let proxy_sign = select(1.0, -1.0, (tri_idx & 1u) != 0u);
    var proxy_n = vec3f(0.0, 1.0, 0.0);
    if ((tri_idx & 8u) == 0u) {
      proxy_n = select(
        select(vec3f(0.0, 0.0, proxy_sign), vec3f(0.0, proxy_sign, 0.0), proxy_axis == 1u),
        vec3f(proxy_sign, 0.0, 0.0),
        proxy_axis == 0u
      );
    } else {
      let base_elem = min(proxy_axis, 2u);
      let col = vec3f(
        shi_w2o_elem(ord, base_elem),
        shi_w2o_elem(ord, 4u + base_elem),
        shi_w2o_elem(ord, 8u + base_elem)
      ) * proxy_sign;
      let col_l2 = dot(col, col);
      proxy_n = select(-rd, col * inverseSqrt(col_l2), col_l2 > 1.0e-18);
    }
    n_out = select(proxy_n, -proxy_n, dot(proxy_n, rd) > 0.0);
  } else {
    // Winning triangle's local geometric normal is already oct16-packed inside hit.w by mrr_trace_opaque_closest
    // (0 cold V5 cluster/bank loads!).
    let ord_flags = shi_inst_flags(ord);
    let local_n = deferred_oct_decode(unpack2x16snorm(hit.w));
    let m0 = vec3f(shi_w2o_elem(ord, 0u), shi_w2o_elem(ord, 1u), shi_w2o_elem(ord, 2u));
    let m1 = vec3f(shi_w2o_elem(ord, 4u), shi_w2o_elem(ord, 5u), shi_w2o_elem(ord, 6u));
    let m2 = vec3f(shi_w2o_elem(ord, 8u), shi_w2o_elem(ord, 9u), shi_w2o_elem(ord, 10u));
    var wgn = vec3f(dot(m0, local_n), dot(m1, local_n), dot(m2, local_n));
    if ((ord_flags & ${GPU_INSTANCE_FLAGS.MirrorHandedness}u) != 0u) {
      wgn = -wgn;
    }
    let l2 = dot(wgn, wgn);
    if (l2 > 1.0e-18) {
      let wn = wgn * inverseSqrt(l2);
      n_out = select(wn, -wn, dot(wn, rd) > 0.0);
    }
  }

  var surf_x = 0x80808080u;
  var surf_y = 0u;
  var surf_z = 0xd5333333u; // f0 = 0.04 (0.2^2), rough = 0.7 (0.836^2)
  let mat_slot = shi_inst_mat_slot(ord);
  if (mat_slot < shi_optics_count()) {
    let opt = shi_load_optics(mat_slot);
    surf_x = opt.surfaceMeta.x;
    surf_y = opt.surfaceMeta.y;
    surf_z = opt.surfaceMeta.z;
  }

  let hit_pos = ro + rd * hit_t;
  mirror_hits[idx] = ReflMirrorHit(
    vec4f(hit_pos, max(hit_t, 0.01)),
    vec4u(pack2x16snorm(deferred_oct_encode(n_out)), surf_x, surf_y, surf_z)
  );
}
`;
}

/**
 * Pass R1b-2 (`Refl/MirrorShade`): Ultra-lean indirect mirror hit shader (`@workgroup_size(64)`).
 * Zero CWBVH-8 buffers, zero LDS stack, zero G-Buffer / mat4x4 unproject — shades compact
 * `mirror_hits` with 1-tap `SunCSM` + `WorldRadianceField` bounce GI + GGX sun + sky IBL.
 * Storage buffer count: 2 (Group 0: mirror_queue + mirror_hits) + 3 (Group 1 WRF) = 5 (<= 8 WebGPU Core).
 */
export function reflUnifiedMirrorShadeWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL}
${WRF_COMMON_WGSL}
${VSM_SAMPLING_TYPES_WGSL}
${REFL_RAW_AUX_CODEC_WGSL}
${REFL_MIRROR_HIT_STRUCT_WGSL}

// Group 0: Mirror queue, hit records, raw outputs, sky IBL
@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> lighting: ReflLightingParams;
@group(0) @binding(2) var<uniform> mirror_count_u: vec4u; // w = mirrorCount
@group(0) @binding(3) var<storage, read> mirror_queue: array<vec2u>;
@group(0) @binding(4) var<storage, read> mirror_hits: array<ReflMirrorHit>;
@group(0) @binding(5) var out_raw_rad: texture_storage_2d<r32uint, write>;
@group(0) @binding(6) var out_raw_aux: texture_storage_2d<r32uint, write>;
@group(0) @binding(7) var env_spec: texture_2d<f32>;
@group(0) @binding(8) var linear_sampler: sampler;

// Group 1: Shared WorldRadianceField (total + direct -> exact pure multi-bounce GI!) + Sun CSM
@group(1) @binding(0) var<uniform> wrf_params: WrfParams;
@group(1) @binding(1) var<storage, read> wrf_occ: array<u32>;
@group(1) @binding(2) var<storage, read> wrf_total: array<u32>;
@group(1) @binding(3) var<storage, read> wrf_direct: array<u32>;
@group(1) @binding(4) var<uniform> vsm_constants: VsmSamplingConstants;
@group(1) @binding(5) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(6) var vsm_compare_sampler: sampler_comparison;

${wrfSurfaceLookupHelpersWgsl("wrf_occ", "wrf_total")}

fn mirror_wrf_sample_total_and_direct(vIdx: u32, occ: u32, outDir: vec3f) -> mat2x3f {
  let fx = select(1u, 0u, outDir.x >= 0.0);
  let fy = select(3u, 2u, outDir.y >= 0.0);
  let fz = select(5u, 4u, outDir.z >= 0.0);
  let wRaw = outDir * outDir;
  let base = vIdx * 6u;
  var totSum = vec3f(0.0);
  var dirSum = vec3f(0.0);
  var wSum = 0.0;
  if ((occ & (1u << fx)) != 0u && wRaw.x > 1.0e-5) {
    totSum += wrf_unpack_rgb9e5(wrf_total[base + fx]) * wRaw.x;
    dirSum += wrf_unpack_rgb9e5(wrf_direct[base + fx]) * wRaw.x;
    wSum += wRaw.x;
  }
  if ((occ & (1u << fy)) != 0u && wRaw.y > 1.0e-5) {
    totSum += wrf_unpack_rgb9e5(wrf_total[base + fy]) * wRaw.y;
    dirSum += wrf_unpack_rgb9e5(wrf_direct[base + fy]) * wRaw.y;
    wSum += wRaw.y;
  }
  if ((occ & (1u << fz)) != 0u && wRaw.z > 1.0e-5) {
    totSum += wrf_unpack_rgb9e5(wrf_total[base + fz]) * wRaw.z;
    dirSum += wrf_unpack_rgb9e5(wrf_direct[base + fz]) * wRaw.z;
    wSum += wRaw.z;
  }
  if (wSum > 1.0e-5) {
    let invW = 1.0 / wSum;
    let tot = totSum * invW;
    let dir = dirSum * invW;
    return mat2x3f(max(tot - dir, vec3f(0.0)), dir);
  }
  var anyTot = vec3f(0.0);
  var anyDir = vec3f(0.0);
  var anyCount = 0.0;
  for (var f = 0u; f < 6u; f++) {
    if ((occ & (1u << f)) != 0u) {
      anyTot += wrf_unpack_rgb9e5(wrf_total[base + f]);
      anyDir += wrf_unpack_rgb9e5(wrf_direct[base + f]);
      anyCount += 1.0;
    }
  }
  if (anyCount > 0.0) {
    let invC = 1.0 / anyCount;
    let tot = anyTot * invC;
    let dir = anyDir * invC;
    return mat2x3f(max(tot - dir, vec3f(0.0)), dir);
  }
  return mat2x3f(vec3f(0.0), vec3f(0.0));
}

fn mirror_wrf_lookup_bounce_and_direct(worldPos: vec3f, normal: vec3f) -> mat2x3f {
  for (var c = 0u; c < WRF_CASCADES; c++) {
    let info = wrf_cascade_info(c);
    let s = info.w;
    let invS = 1.0 / s;
    let offsets = array<f32, 4>(0.25, -0.05, 0.65, -0.50);
    for (var k = 0u; k < 4u; k++) {
      let rel = (worldPos + normal * (offsets[k] * s) - info.xyz) * invS;
      let vi = vec3i(floor(rel));
      if (vi.x >= 0 && vi.x < i32(WRF_DIM_X) && vi.y >= 0 && vi.y < i32(WRF_DIM_Y) && vi.z >= 0 && vi.z < i32(WRF_DIM_Z)) {
        let ux = u32(vi.x);
        let uy = u32(vi.y);
        let uz = u32(vi.z);
        if (wrf_is_solid_fast(c, ux, uy, uz)) {
          let vIdx = wrf_voxel_index(c, ux, uy, uz);
          return mirror_wrf_sample_total_and_direct(vIdx, wrf_occ[vIdx], normal);
        }
      }
    }
  }
  return mat2x3f(vec3f(-1.0, 0.0, 0.0), vec3f(0.0));
}

fn mirror_try_sun_csm_cascade(
  world_pos: vec3f,
  geom_n: vec3f,
  texel: f32,
  vp: mat4x4f,
  rect: vec4f
) -> f32 {
  let p = world_pos + geom_n * (texel * 2.0);
  let clip = vp * vec4f(p, 1.0);
  if (max(abs(clip.x), abs(clip.y)) < 0.98 && clip.z > 0.002 && clip.z < 0.998) {
    let inv_a = vsm_constants.atlas_and_control.xy;
    let uv = vec2f(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5);
    let base_uv = clamp(rect.xy + uv * rect.zw, rect.xy + inv_a * 1.5, rect.xy + rect.zw - inv_a * 1.5);
    return textureSampleCompareLevel(
      vsm_atlas_depth,
      vsm_compare_sampler,
      base_uv,
      clamp(clip.z + 2.0e-5, 0.0, 1.0)
    );
  }
  return -1.0;
}

fn mirror_sample_sun_csm(world_pos: vec3f, geom_n: vec3f) -> f32 {
  if ((lighting.flags.x & 1u) == 0u || vsm_constants.atlas_and_control.z < 0.5) {
    return 1.0;
  }
  let s0 = mirror_try_sun_csm_cascade(world_pos, geom_n, vsm_constants.cascade_texel_world.x, vsm_constants.cascade_vp[0], vsm_constants.cascade_atlas[0]);
  if (s0 >= 0.0) { return s0; }
  let s1 = mirror_try_sun_csm_cascade(world_pos, geom_n, vsm_constants.cascade_texel_world.y, vsm_constants.cascade_vp[1], vsm_constants.cascade_atlas[1]);
  if (s1 >= 0.0) { return s1; }
  let s2 = mirror_try_sun_csm_cascade(world_pos, geom_n, vsm_constants.cascade_texel_world.z, vsm_constants.cascade_vp[2], vsm_constants.cascade_atlas[2]);
  if (s2 >= 0.0) { return s2; }
  let s3 = mirror_try_sun_csm_cascade(world_pos, geom_n, vsm_constants.cascade_texel_world.w, vsm_constants.cascade_vp[3], vsm_constants.cascade_atlas[3]);
  if (s3 >= 0.0) { return s3; }
  return 1.0;
}

fn mirror_ggx_sun(n: vec3f, v: vec3f, l: vec3f, rough: f32, f0: vec3f) -> vec3f {
  let nl = dot(n, l);
  let nv = dot(n, v);
  if (nl <= 0.0 || nv <= 0.0) {
    return vec3f(0.0);
  }
  let h = normalize(v + l);
  let nh = max(dot(n, h), 0.0);
  let vh = max(dot(v, h), 0.0);
  let a = max(rough * rough, 0.0016);
  let a2 = a * a;
  let denom = nh * nh * (a2 - 1.0) + 1.0;
  let d = a2 / max(3.14159265 * denom * denom, 1.0e-8);
  let k = (rough + 1.0) * (rough + 1.0) * 0.125;
  let g = (nv / max(nv * (1.0 - k) + k, 1.0e-5)) * (nl / max(nl * (1.0 - k) + k, 1.0e-5));
  let f = f0 + (vec3f(1.0) - f0) * pow(1.0 - vh, 5.0);
  return min((d * g * f) / max(4.0 * nv, 1.0e-5), vec3f(32.0));
}

@compute @workgroup_size(64)
fn refl_mirror_shade(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  let count = min(mirror_count_u.w, min(lighting.flags.z, min(arrayLength(&mirror_queue), arrayLength(&mirror_hits))));
  if (idx >= count) {
    return;
  }

  let entry = mirror_queue[idx];
  let work_xy = vec2u(entry.x & 0xfffu, (entry.x >> 12u) & 0xfffu);
  if (any(work_xy >= frame.work.xy)) {
    return;
  }
  let meta_hi = (entry.x >> 24u) & 0xffu;
  let sub = meta_hi & 3u;
  let lobe = (meta_hi >> 2u) & 1u;
  let rough_r = f32((meta_hi >> 3u) & 31u) * (0.25 / 31.0);
  let rd = deferred_oct_decode(unpack2x16snorm(entry.y));

  let mh = mirror_hits[idx];
  var rad_2020 = vec3f(0.0);
  var hit_dist = -1.0;
  var is_sky = true;

  if (mh.pos_t.w > 0.0) {
    let hit_pos = mh.pos_t.xyz;
    let hit_t = mh.pos_t.w;
    let n_out = deferred_oct_decode(unpack2x16snorm(mh.surf.x));
    let albedo = unpack4x8unorm(mh.surf.y).rgb;
    let emissive = wrf_unpack_rgb9e5(mh.surf.z);
    let spec4 = unpack4x8unorm(mh.surf.w);
    let f0 = spec4.rgb * spec4.rgb;
    let hit_rough = max(0.04, spec4.a * spec4.a);

    let has_sun = lighting.sun_dir_active.w > 0.5;
    let sun_dir = lighting.sun_dir_active.xyz;
    let ndl = max(dot(n_out, sun_dir), 0.0);
    var sun_vis = 0.0;
    var sun_max = vec3f(0.0);
    var sun_exact = vec3f(0.0);
    var spec_sun = vec3f(0.0);

    if (has_sun && ndl > 0.0) {
      sun_vis = mirror_sample_sun_csm(hit_pos, n_out);
      sun_max = albedo * (1.0 / 3.14159265) * lighting.sun_irr_exp.rgb * ndl;
      sun_exact = sun_max * sun_vis;
      if (sun_vis > 0.01) {
        spec_sun = mirror_ggx_sun(n_out, -rd, sun_dir, hit_rough, f0) * lighting.sun_irr_exp.rgb * sun_vis;
      }
    }

    var indirect_rad = vec3f(0.0);
    let has_wrf = lighting.cam_wrf.w > 0.5;
    if (has_wrf) {
      let bd = mirror_wrf_lookup_bounce_and_direct(hit_pos, n_out);
      if (bd[0].x >= 0.0) {
        indirect_rad = bd[0];
        if (wrf_params.ctrl.w > 0u) {
          let non_em_dir = max(bd[1] - emissive, vec3f(0.0));
          let sun_leak = sun_vis < 0.05 && ndl > 0.0 && all(non_em_dir >= sun_max * 0.72);
          let sun_sub = select(sun_exact, sun_max, sun_leak);
          let local_est = max(non_em_dir - sun_sub, vec3f(0.0));
          indirect_rad += local_est;
        }
      } else {
        let amb = max(sample_native_environment_atlas(env_spec, linear_sampler, n_out, 0.9), vec3f(0.0));
        indirect_rad = albedo * amb * 0.5;
      }
    } else {
      let amb = max(sample_native_environment_atlas(env_spec, linear_sampler, n_out, 0.9), vec3f(0.0));
      indirect_rad = albedo * amb * 0.5;
    }

    let rad_709 = max(emissive + sun_exact + spec_sun + indirect_rad, vec3f(0.0));
    rad_2020 = max(sssr_to2020(rad_709), vec3f(0.0));
    hit_dist = hit_t;
    is_sky = false;
  } else {
    let sky_709 = max(sample_native_environment_atlas(env_spec, linear_sampler, normalize(rd), rough_r * 0.2), vec3f(0.0));
    rad_2020 = max(sssr_to2020(sky_709), vec3f(0.0));
    hit_dist = -1.0;
    is_sky = true;
  }

  textureStore(out_raw_rad, vec2i(work_xy), vec4u(refl_pack_rad_u32(rad_2020, true), 0u, 0u, 0u));
  textureStore(
    out_raw_aux,
    vec2i(work_xy),
    vec4u(
      refl_raw_aux_pack(
        sub,
        lobe,
        true,
        hit_dist,
        is_sky,
        select(0.0, 1.0, is_sky),
        true,
        rough_r
      ),
      0u,
      0u,
      0u
    )
  );
}
`;
}

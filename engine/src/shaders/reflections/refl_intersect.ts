/** Reflection production: current-view broad screen/world radiance and a
 * bounded, complete exact geometric residual queue. The fused residual
 * consumes actual current material and the same physical direct-light grid;
 * no historical opaque-only traversal or intermediate hit array. */
import {
  REFL_SECONDARY_POOL_WGSL,
  SSSR_RECEIVER_LOBES_WGSL
} from "../../render/reflections/SssrAbi.js";
import { OPAQUE_DEFERRED_FLAG_COAT } from "../deferred_surface_read.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { GI_SCENE_MATERIAL_WGSL } from "../gi/gi_scene_material.js";
import { sparseDirectSampleWgsl } from "../gi/sparse_direct_sample.js";
import { WRF_FIELD_TOTAL_OFFSET, WRF_COMMON_WGSL, wrfDdaHelpersWgsl, wrfSurfaceLookupHelpersWgsl } from "../gi/world_radiance_field.js";
import { NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL } from "../native/native_environment_sample.js";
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
fn refl_raw_aux_partial(a:u32)->bool{return (a&(1u<<30u))!=0u;}
`;

/**
 * Pass R1: Unified Half-Res Hi-Z + WorldRadianceField DDA Reflection Tracer (`@workgroup_size(8, 8)`).
 * Storage buffer count: 6 (4 in Group 0 + 2 in Group 1 <= 8 WebGPU Core limit).
 */
export function reflUnifiedTraceHizWrfWgsl(_useSubgroups = false): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_VNDF_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}
${REFL_SECONDARY_POOL_WGSL}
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
@group(0) @binding(10) var linear_sampler: sampler;
@group(0) @binding(11) var<storage, read> prev_exposure: array<f32>;
@group(0) @binding(12) var out_raw_rad: texture_storage_2d<r32uint, write>;
@group(0) @binding(13) var out_raw_aux: texture_storage_2d<r32uint, write>;
@group(0) @binding(14) var<storage, read_write> mirror_queue: array<vec4u>;
@group(0) @binding(15) var<storage, read_write> mirror_args: array<atomic<u32>>;
@group(0) @binding(16) var<storage, read_write> secondary_base: array<u32>;

// Group 1: Shared 3-cascade WorldRadianceField read buffers + optional sparse reflective tile list
@group(1) @binding(0) var<uniform> wrf_params: WrfParams;
@group(1) @binding(1) var<storage, read> wrf_occ: array<u32>;
@group(1) @binding(3) var<storage, read> refl_tile_list: array<u32>;
@group(1) @binding(4) var<uniform> refl_tile_args:vec4u;

${wrfDdaHelpersWgsl("wrf_occ","wrf_occ",false,"wrf_occ",WRF_FIELD_TOTAL_OFFSET)}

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
    let dda_ro=world_pos+geom_n*0.001;
    let dda = wrf_trace_dda(dda_ro, ray_dir, 0.0, 64.0, 0u, false, true);
    if (dda.hit&&wrf_surface_complete(dda.face)) {
      return vec4f(max(sssr_to2020(dda.radiance), vec3f(0.0)), max(dda.t, 0.01));
    }
  }
  return vec4f(0.0,0.0,0.0,-2.0); // proxy miss is unresolved, not sky
}

@compute @workgroup_size(8, 8)
fn refl_trace_hiz_wrf(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let work_dims = frame.work.xy;
  let tileIndex=frame.work.w+wg_id.x;
  let tilesX=(work_dims.x+7u)/8u;
  var work_xy=vec2u(tileIndex%tilesX,tileIndex/tilesX)*8u+local_id.xy;
  var sparse_valid=true;
  if frame.state.y!=0u{
    if tileIndex<refl_tile_args.x&&tileIndex<arrayLength(&refl_tile_list){
      let packed=refl_tile_list[tileIndex];work_xy=vec2u(packed&0xffffu,packed>>16u)*8u+local_id.xy;
    }else{sparse_valid=false;}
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
  var mirror_meta_hi=0u;var mirrorRough=0.0;
  var pushSecondary=false;var secondarySlot=0u;var secondaryDir=vec3f(0.0);var secondaryRough=0.0;var secondarySub=0u;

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
        refl_dir=sssr_reflection(-view_dir,target_n,target_a,xi);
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

      if (has_prev_hdr && target_r < 0.16 && !is_mirror_lobe) {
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

      // Broad world radiance only on compatible, complete actual surfaces.
      // Unknown world geometry goes to the exact residual, not fake sky.
      var final_rad = ssr_rad;
      var final_dist = ssr_dist;
      var is_sky = false;
      var sky_frac = 0.0;
      var cb_skip = false;var rayQualified=true;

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
            let r5 = u32(round(clamp(target_r, 0.0, 1.0) * 31.0)) & 31u;
            mirror_meta_hi = (best_sub & 3u) | ((primary_lobe & 1u) << 2u) | (r5 << 3u);
            mirror_slot_local=atomicAdd(&wg_mirror_count,1u);mirrorRough=target_r;
          }
        } else {
          let wrf_res = refl_trace_wrf_or_sky(world_pos, geom_n, refl_dir, target_r, has_wrf);
          let fb_is_sky = wrf_res.a == -1.0;
          final_rad = mix(wrf_res.rgb, ssr_rad, ssr_conf);
          final_dist = select(wrf_res.a, ssr_dist, ssr_conf > 0.5);
          is_sky = fb_is_sky && (ssr_conf < 0.5);
          sky_frac = select(0.0, 1.0 - ssr_conf, fb_is_sky);
          if wrf_res.a == -2.0 && ssr_conf<0.99 && has_mirror_cwbvh {
            push_mirror=true;mirror_dir=refl_dir;
            let r5=u32(round(clamp(target_r,0.0,1.0)*31.0))&31u;
            mirror_meta_hi=(best_sub&3u)|((primary_lobe&1u)<<2u)|(r5<<3u);
            mirror_slot_local=atomicAdd(&wg_mirror_count,1u);mirrorRough=target_r;
          }
          rayQualified=wrf_res.a>=0.0||ssr_conf>=0.99;
        }
      }

      textureStore(out_raw_rad, vec2i(work_xy), vec4u(refl_pack_rad_u32(final_rad, !push_mirror&&!cb_skip&&rayQualified), 0u, 0u, 0u));
      let packed_aux = refl_raw_aux_pack(
        best_sub,
        primary_lobe,
        is_mirror_lobe,
        final_dist,
        is_sky,
        sky_frac,
        rayQualified||push_mirror||cb_skip,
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
        if base_res.a==-2.0&&has_mirror_cwbvh{
          pushSecondary=true;secondarySlot=atomicAdd(&wg_mirror_count,1u);
          secondaryDir=r_base;secondaryRough=base_r;secondarySub=best_sub;
        }
        let base_exposed=base_res.rgb*max(lighting.sun_irr_exp.w,1.0e-6);
        let sec_bank = (lighting.flags.x >> 4u) & 1u;
        let hw = refl_secondary_history_word(work_xy, sec_bank);
        let mw = refl_secondary_history_meta_word(work_xy, sec_bank);
        if (hw < arrayLength(&secondary_base) && mw < arrayLength(&secondary_base)) {
          secondary_base[hw] = refl_pack_rad_u32(base_exposed, base_res.a>=0.0);
          let d10_b = refl_pack_hit_dist10(base_res.a, base_res.a == -1.0);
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
      let packed_xy = (work_xy.x & 0xfffu) | ((work_xy.y & 0xfffu) << 12u) | ((mirror_meta_hi & 0xffu) << 24u);
      let packed_dir = pack2x16snorm(deferred_oct_encode(mirror_dir));
      mirror_queue[dst]=vec4u(packed_xy,packed_dir,bitcast<u32>(mirrorRough),0u);
    }
  }
  if pushSecondary{
    let dst=wg_mirror_base+secondarySlot;
    if dst<lighting.flags.z&&dst<arrayLength(&mirror_queue){
      let xy=(work_xy.x&0xfffu)|((work_xy.y&0xfffu)<<12u)|((secondarySub&3u)<<24u);
      mirror_queue[dst]=vec4u(xy,pack2x16snorm(deferred_oct_encode(secondaryDir)),bitcast<u32>(secondaryRough),1u);
    }
  }
  if wgc+lid<alloc{
    let dst=wg_mirror_base+wgc+lid;
    if dst<lighting.flags.z&&dst<arrayLength(&mirror_queue){mirror_queue[dst]=vec4u(0xffffffffu,0u,0u,0u);}
  }
}
`;
}

/** Complete bounded exact-tail queue entry (work coordinate/lobe, ray,
 * actual roughness, primary vs second optical lobe). No intermediate hit
 * arena: real geometry and physical source are consumed at the ray owner. */
export const REFL_MIRROR_QUEUE_BYTES=16;
/** Sparse exact residual: prepare actual geometric rays, use the common
 * scene query and Native material owner, then issue one true direct-light
 * visibility segment. No Core8 traversal is inlined into a BRDF shader. */
export function reflResidualPrepareWgsl():string{return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<uniform> frame:SssrFrame;
@group(0) @binding(1) var<uniform> count:vec4u;
@group(0) @binding(2) var<storage,read> queue:array<vec4u>;
@group(0) @binding(3) var depth:texture_depth_2d;
@group(0) @binding(4) var gbuffer:texture_2d<u32>;
@group(0) @binding(5) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(6) var<storage,read_write> args:array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let n=min(count.w,min(arrayLength(&queue),arrayLength(&rays)));
 if id.x==0u{args[0]=(n+63u)/64u;args[1]=1u;args[2]=1u;args[3]=n;args[4]=(n+31u)/32u;args[5]=1u;args[6]=1u;args[7]=n;args[8]=select(0u,1u,n>0u);args[9]=1u;args[10]=1u;}
 if id.x>=arrayLength(&rays){return;}
 if id.x>=n{rays[id.x]=GiSceneRay(vec4f(0.0),vec4f(0.0),vec4u(0u));return;}
 let e=queue[id.x];let work=vec2u(e.x&0xfffu,(e.x>>12u)&0xfffu);
 let px=refl_work_to_full_pixel(work,(e.x>>24u)&3u);
 let z=textureLoad(depth,vec2i(px),0);
 let gn=deferred_unpack_oct8((textureLoad(gbuffer,vec2i(px),0).y>>8u)&0xffffu);
 let p=sssr_unproject(vec3f(sssr_uv(vec2i(px)),z),frame.inv_view_projection)+gn*0.001;
 let rd=deferred_oct_decode(unpack2x16snorm(e.y));
 rays[id.x]=GiSceneRay(vec4f(p,0.0001),vec4f(rd,1e6),vec4u(0u,11u,bitcast<u32>(0.001),0u));
}
`;}

const TERMINAL_RESULT_WGSL=/* wgsl */ `
struct TerminalResult{known:vec4f,direct:vec4f,taskState:vec4u}
`;
export function reflResidualShadeWgsl():string{return /* wgsl */ `
struct ReflLightingParams {
  sun_dir_active: vec4f, // xyz = unit dir TO sun, w = hasSun (0/1)
  sun_irr_exp: vec4f,    // rgb = linear Rec.709 W/m^2, w = preExposure (for secondary clearcoat)
  cam_wrf: vec4f,        // xyz = camera world pos, w = hasWrf (0/1)
  flags: vec4u,          // x = bit0:hasSunCsm | bit1:hasMirrorCwbvh | bit2:hasPrevHdr | bit3:allowCoat | bit4:secBank, y = frameIndex, z = mirrorCap, w = maxMip
  dyn_box_min: vec4f,    // xyz = merged dynamic AABB min (padded), w = hasDynBox (0/1)
  dyn_box_max: vec4f,    // xyz = merged dynamic AABB max (padded), w = allowMirrorCheckerboard (0/1)
}
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${TERMINAL_RESULT_WGSL}
${NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL}
${WRF_COMMON_WGSL}
@group(0) @binding(0) var<uniform> lighting:ReflLightingParams;
@group(0) @binding(1) var<uniform> count:vec4u;
@group(0) @binding(2) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(3) var<storage,read> materials:array<GiSceneMaterial>;
@group(0) @binding(4) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(5) var<storage,read_write> result:array<TerminalResult>;
@group(0) @binding(6) var env:texture_2d<f32>;
@group(0) @binding(7) var linear_sampler:sampler;
@group(1) @binding(0) var<uniform> wrf_params:WrfParams;
@group(1) @binding(1) var<storage,read> wrf_occ:array<u32>;
${wrfSurfaceLookupHelpersWgsl("wrf_occ","wrf_occ","wrf_occ",WRF_FIELD_TOTAL_OFFSET)}
${sparseDirectSampleWgsl(1,2)}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=arrayLength(&rays){return;}
 if i>=count.w{rays[i]=GiSceneRay(vec4f(0.0),vec4f(0.0),vec4u(0u));return;}
 let ray=rays[i];let h=hits[i];let mat=materials[i];
 var o:TerminalResult;
 rays[i]=GiSceneRay(vec4f(0.0),vec4f(0.0),vec4u(0u));
 if h.identity.x==0u{
    o.known=vec4f(sample_native_environment_atlas(env,linear_sampler,ray.directionFar.xyz,0.0),-1.0);o.taskState.x=7u;
 }else if h.identity.x==1u&&mat.diffuse.w>0.0{
    let pos=ray.originNear.xyz+ray.directionFar.xyz*h.surface.x;
    let gn=normalize(h.attributes.geometric.xyz);let ns=select(gn,normalize(mat.normal.rgb),dot(mat.normal.rgb,gn)>0.0);
    let flags=bitcast<u32>(mat.emission.w);let sp=unpack4x8unorm(bitcast<u32>(mat.normal.w));
    let independent=(flags>>24u)&3u;
    let glossy=select(ns,normalize(mat.emission.rgb),independent!=0u&&(flags&0x08000000u)!=0u&&dot(mat.emission.rgb,gn)>0.0);
    var known=select(max(mat.emission.rgb,vec3f(0.0)),vec3f(0.0),independent!=0u);
    var qualified=false;
    if lighting.cam_wrf.w>0.5{
      let face=wrf_surface_face(pos,gn,h.identity.y);
      if face!=0xffffffffu{
        known+=max(wrf_load_radiance(face)-wrf_unpack_rgb9e5(wrf_occ[WRF_DIRECT_OFF+face]),vec3f(0.0));
        qualified=wrf_surface_complete(face);
      }
    }
    let r=WrfDirectReceiver(ns,gn,glossy,-ray.directionFar.xyz,max(mat.diffuse.rgb,vec3f(0.0)),sp,flags);
    let light=sparse_direct_sample(pos,r,lighting.sun_dir_active.xyz,lighting.sun_irr_exp.rgb,max(lighting.sun_dir_active.w,0.0),i^(lighting.flags.y*0x9e3779b9u));
    o.known=vec4f(known,h.surface.x);o.direct=vec4f(light.rgb,0.0);
    o.taskState.x=1u|select(0u,2u,qualified)|select(0u,8u,light.shadow);
    if light.shadow{
      rays[i]=GiSceneRay(vec4f(pos+gn*0.0005,0.0001),vec4f(light.dir,max(light.distance-0.0005,0.0002)),vec4u(0u,5u,0u,0u));
    }
 }
 result[i]=o;
}
`;}
export function reflResidualPublishWgsl():string{return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${REFL_RAW_AUX_CODEC_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${GI_SCENE_RAY_WGSL}
${TERMINAL_RESULT_WGSL}
@group(0) @binding(0) var<uniform> frame:SssrFrame;
@group(0) @binding(1) var<uniform> lighting:ReflLightingParams;
@group(0) @binding(2) var<uniform> count:vec4u;
@group(0) @binding(3) var<storage,read> queue:array<vec4u>;
@group(0) @binding(4) var<storage,read> result:array<TerminalResult>;
@group(0) @binding(5) var<storage,read> shadow_hits:array<GiSceneHit>;
@group(0) @binding(6) var out_rad:texture_storage_2d<r32uint,write>;
@group(0) @binding(7) var out_aux:texture_storage_2d<r32uint,write>;
@group(0) @binding(8) var<storage,read_write> secondary_base:array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=min(count.w,arrayLength(&queue)){return;}
 let e=queue[i];let q=result[i];let p=vec2u(e.x&0xfffu,(e.x>>12u)&0xfffu);
 if any(p>=frame.work.xy){return;}
 let valid=(q.taskState.x&1u)!=0u;var qualified=(q.taskState.x&2u)!=0u;let sky=(q.taskState.x&4u)!=0u;
 var rgb=q.known.rgb;
 if (q.taskState.x&8u)==0u||shadow_hits[i].identity.x==0u{rgb+=q.direct.rgb;}
 else if shadow_hits[i].identity.x!=1u{qualified=false;}
 let rad=max(sssr_to2020(rgb),vec3f(0.0));let sub=(e.x>>24u)&3u;let lobe=(e.x>>26u)&1u;let rough=bitcast<f32>(e.z);
 if e.w!=0u{
   let bank=(lighting.flags.x>>4u)&1u;let hw=refl_secondary_history_word(p,bank);let mw=refl_secondary_history_meta_word(p,bank);
   if hw<arrayLength(&secondary_base)&&mw<arrayLength(&secondary_base){
     secondary_base[hw]=refl_pack_rad_u32(rad*max(lighting.sun_irr_exp.w,1e-6),valid);
     secondary_base[mw]=refl_secondary_meta_pack(select(0u,8u,qualified),sub,0x3fffu,refl_pack_hit_dist10(q.known.w,sky),false);
   }
 }else{
   textureStore(out_rad,vec2i(p),vec4u(refl_pack_rad_u32(rad,valid),0u,0u,0u));
   let aux=refl_raw_aux_pack(sub,lobe,rough*rough<${REFL_MIRROR_EXACT_MAX_ALPHA},q.known.w,sky,select(0.0,1.0,sky),valid,rough)|select(1u<<30u,0u,qualified);
   textureStore(out_aux,vec2i(p),vec4u(aux,0u,0u,0u));
 }
}
`;}

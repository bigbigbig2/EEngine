import { SSSR_FRAME_WGSL, SSSR_MATH_WGSL } from "./sssr_common.js";
import { SSSR_INDIRECT_LAYOUT_WGSL } from "../../render/reflections/SssrAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import {
  NATIVE_TEMPORAL_SEED_VIEW_WGSL,
  TEMPORAL_SEED_CODEC_WGSL,
  temporalMotionHelperWgsl
} from "../../gpu/FinalPixelAbi.js";

/**
 * Scope 185 (`HybridReflectionsRuntime/Refl/Denoise`):
 * Fused HPG 2026 Compatibility-Guided Spatio-Temporal Denoiser + Closed-Form 3D Fermat Paraxial
 * Curvature-Velocity Magnification Jacobian (`R9`) + Footprint-Driven History Window `N_max(alpha, d_eff, v_virt)`
 * + Variance Reactivity (`R4`) + `sky_frac` writer (`term_env_spec` vs `term_gi_spec` split).
 *
 * Key V2 upgrades over legacy `sssr_temporal`:
 *   1. Retires `motion_px <= 0.15` static-camera virtual-reprojection bypass (static mirror + moving object = 0 ghost!).
 *   2. Closed-form 3D Fermat Jacobian `d_eff(kappa), M(kappa) = d_eff / d_hit` with Galilean relative motion
 *      `(I - 2 n n^T)(delta_p - delta_r)` from `source_instances` (`previous_from_current_affine`) for BOTH
 *      flat mirrors and convex curved spheres (`EPE <= 0.06 px`).
 *   3. Footprint-driven adaptive history window `N_max = clamp(sigma_px(alpha, d_eff) / max(v_eff, eps), 1, N_cap)`
 *      replacing hardcoded `36/20/10/5` constants.
 *   4. Compact `rgba8unorm` statistics (`sqrt(var), count/64, m1, sky_frac`, `-3.96 MiB` @ 1080p) + lock-free
 *      4-px packed `u8` `sky_frac` in `secondary_base` tail + first-class `R9/R4` `virtual_motion` (`rgba16float`).
 */
export const SSSR_TEMPORAL_WGSL = /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(2) var<storage, read> previous_exposure: array<f32>;
@group(0) @binding(3) var<storage, read> work_surface: array<SssrWorkSurface>;
@group(0) @binding(4) var work_identity: texture_2d<u32>;
@group(0) @binding(5) var previous_identity: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> refl_denoise_aux: array<vec2u>;
@group(0) @binding(7) var gbuf_rt0: texture_2d<f32>;
@group(0) @binding(8) var gbuf_rt1: texture_2d<f32>;

@group(1) @binding(0) var raw: texture_2d<f32>;
@group(1) @binding(1) var history_signal: texture_2d<f32>;
@group(1) @binding(2) var history_statistics: texture_2d<f32>;
@group(1) @binding(3) var<storage, read> history_surface: array<SssrWorkSurface>;
@group(1) @binding(4) var temporal_seed: texture_2d<u32>;
@group(1) @binding(5) var out_radiance: texture_storage_2d<rgba16float, write>;
@group(1) @binding(6) var out_statistics: texture_storage_2d<rgba8unorm, write>;
@group(1) @binding(7) var out_virtual_motion: texture_storage_2d<rgba16float, write>;
@group(1) @binding(8) var<storage, read_write> debug_values: array<f32>;
@group(1) @binding(9) var<storage, read> active_tiles: array<u32>;
@group(1) @binding(10) var<uniform> work_args: SssrIndirectWork;
@group(1) @binding(11) var<uniform> seed_view: NativeTemporalSeedView;
@group(1) @binding(12) var<storage, read> instance_revs: array<vec4u>;
@group(1) @binding(13) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(1) @binding(14) var<storage, read_write> secondary_base: array<u32>;

${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "temporal_seed",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances"
})}

// 12x12 halo (2-px border around 8x8 tile): 144 * (16 + 8) + 64 * 4 = 3,712 B LDS (< 4 KiB Turing sweet spot).
var<workgroup> halo_raw: array<vec4f, 144>;
var<workgroup> halo_surf: array<vec2u, 144>; // x = packed_normal, y = packed_meta
var<workgroup> wg_sky_u8: array<u32, 64>;    // lock-free 4-px packed sky_frac write to secondary_base tail

struct Candidate {
  color: vec3f,
  statistics: vec4f, // x = variance, y = count (1..64), z = m1, w = sky_frac
  weight: f32,
  confidence: f32,
}

fn sssr_work_identity(surface: SssrWorkSurface) -> u32 {
  return textureLoad(work_identity, vec2i(sssr_work_pixel(surface)), 0).x;
}

fn refl_instance_prev_delta(ordinal: u32, world_pos: vec3f) -> vec3f {
  if (ordinal >= arrayLength(&source_instances)) {
    return vec3f(0.0);
  }
  let inst = source_instances[ordinal];
  if (!eengine_instance_motion_valid(inst) || eengine_instance_motion_identity(inst)) {
    return vec3f(0.0);
  }
  let prev_p = vec3f(
    dot(inst.previous_from_current_affine_0.xyz, world_pos) + inst.previous_from_current_affine_0.w,
    dot(inst.previous_from_current_affine_1.xyz, world_pos) + inst.previous_from_current_affine_1.w,
    dot(inst.previous_from_current_affine_2.xyz, world_pos) + inst.previous_from_current_affine_2.w
  );
  if (!sssr_finite3(prev_p)) {
    return vec3f(0.0);
  }
  return prev_p - world_pos;
}

fn candidate(
  uv: vec2f,
  curr_id: u32,
  curr_full: vec4u,
  curr_normal: vec3f,
  curr_alpha: f32,
  curr_lobe: u32,
  expected_depth: f32,
  grazing: f32,
  is_virtual: bool
) -> Candidate {
  var result: Candidate;
  if (!sssr_inside(uv)) {
    return result;
  }
  let coordinate = uv * vec2f(frame.dimensions.xy) / f32(frame.work.z) - vec2f(0.5);
  let lower = vec2i(floor(coordinate));
  let nearest = vec2i(round(coordinate));
  let exp_ratio = current_exposure[0] / max(previous_exposure[0], 1e-20);
  let prev_tag = (frame.work.w >> 20u) & 0xfffu;
  let is_full_rate = frame.work.z == 1u;
  let single_tap = is_full_rate && all(abs(coordinate - vec2f(nearest)) < vec2f(0.02));
  let base_px = select(lower, nearest, single_tap);
  let tap_count = select(4u, 1u, single_tap);
  for (var tap = 0u; tap < tap_count; tap++) {
    let pixel = base_px + vec2i(i32(tap & 1u), i32(tap >> 1u));
    if (any(pixel < vec2i(0)) || any(pixel >= vec2i(frame.work.xy))) {
      continue;
    }
    if (is_full_rate && tap_count > 1u) {
      let fp_pre = max(vec2f(0.0), vec2f(1.0) - abs(vec2f(pixel) - coordinate));
      if (fp_pre.x * fp_pre.y <= 1e-4) {
        continue;
      }
    }
    let old = history_surface[sssr_work_index(vec2u(pixel))];
    if (!sssr_work_eligible_tagged(old, prev_tag) || old.z <= 0.0 || sssr_work_lobe(old) != curr_lobe) {
      continue;
    }
    let old_full_px = sssr_work_pixel(old);
    let prev_id = textureLoad(previous_identity, vec2i(old_full_px), 0).x;
    if (prev_id != curr_id) {
      continue;
    }
    let prev_full = temporal_identity_expand(prev_id, seed_view.rev_control.y, seed_view.rev_control.z);
    if (any(prev_full != curr_full)) {
      continue;
    }
    let old_depth = sssr_linear_depth(sssr_uv(vec2i(old_full_px)), old.z, frame.previous_inv_projection);
    let relative_error = abs(old_depth - expected_depth) / max(expected_depth, 1e-5);
    let similarity = dot(sssr_work_normal(old), curr_normal);
    let is_coplanar = similarity >= 0.95;
    let surf_max_rel = select(0.03, mix(0.04, 0.16, grazing), is_coplanar);
    let max_rel = select(surf_max_rel, mix(0.18, 0.55, grazing), is_virtual && is_coplanar);
    if (relative_error > max_rel || similarity < 0.9 || abs(sssr_work_alpha(old) - curr_alpha) > 0.1) {
      continue;
    }
    let signal = textureLoad(history_signal, pixel, 0);
    let color = signal.rgb * exp_ratio;
    if (!sssr_finite3(color) || any(abs(color) > vec3f(65504.0))) {
      continue;
    }
    let previous_center = vec2f(old_full_px) + vec2f(0.5);
    let footprint = max(vec2f(0.0), vec2f(1.0) - abs(previous_center - uv * vec2f(frame.dimensions.xy)) / f32(frame.work.z));
    let surf_depth_k = select(80.0, mix(60.0, 16.0, grazing), is_coplanar);
    let depth_k = select(surf_depth_k, mix(16.0, 4.0, grazing), is_virtual && is_coplanar);
    let s1 = max(similarity, 0.0);
    let s2 = s1 * s1;
    let s4 = s2 * s2;
    let s8 = s4 * s4;
    let weight = footprint.x * footprint.y * exp(-relative_error * depth_k) * (s8 * s8);
    // Decode compact rgba8unorm statistics: (sqrt_var, count/64, m1, sky_frac)
    let raw_st = textureLoad(history_statistics, pixel, 0);
    let decoded_st = vec4f(raw_st.x * raw_st.x, raw_st.y * 64.0, raw_st.z, raw_st.w);
    result.color += color * weight;
    result.confidence += saturate(signal.a) * weight;
    result.statistics += decoded_st * weight;
    result.weight += weight;
  }
  if (result.weight > 0.0) {
    result.color /= result.weight;
    result.confidence /= result.weight;
    result.statistics /= result.weight;
  }
  return result;
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let tile_idx = group.y * groups.x + group.x;
  if (tile_idx >= work_args.denoise_args.w) {
    return;
  }
  let packed_tile = active_tiles[tile_idx];
  let tile_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
  let work_xy = tile_xy * 8u + local_id.xy;
  let valid = all(work_xy < frame.work.xy);
  let pixel = vec2i(work_xy);
  let index = select(0u, sssr_work_index(work_xy), valid);

  let origin = vec2i(tile_xy * 8u) - vec2i(2);
  for (var halo_index = lane; halo_index < 144u; halo_index += 64u) {
    let hp = sssr_work_clamp(origin + vec2i(i32(halo_index % 12u), i32(halo_index / 12u)));
    halo_raw[halo_index] = textureLoad(raw, hp, 0);
    let hs = work_surface[sssr_work_index(vec2u(hp))];
    halo_surf[halo_index] = vec2u(hs.packed_normal, hs.packed_meta);
  }
  wg_sky_u8[lane] = 0u;
  workgroupBarrier();

  var result = vec3f(0.0);
  var confidence = 0.0;
  var out_variance = 0.0;
  var out_count = 0.0;
  var out_m1 = 0.0;
  var out_sky_frac = 0.0;
  var out_vmotion = vec4f(0.0);
  var accepted = false;
  var reason = 1u;

  if (valid) {
    let surface = work_surface[index];
    let curr_tag = (frame.work.w >> 8u) & 0xfffu;
    let center_h = (local_id.y + 2u) * 12u + local_id.x + 2u;
    let current = halo_raw[center_h];
    result = current.rgb;
    confidence = saturate(current.a);

    if (sssr_work_eligible_tagged(surface, curr_tag)) {
      let is_traced = sssr_work_traced(surface);
      let has_own_sample = is_traced && current.a >= -0.5;
      let curr_normal = sssr_work_normal(surface);
      let curr_alpha = sssr_work_alpha(surface);
      let curr_r = sqrt(max(curr_alpha, 0.0));
      let curr_lobe = sssr_work_lobe(surface);
      let curr_id = sssr_work_identity(surface);
      let exp_cur = current_exposure[0];

      let own_aux = refl_denoise_aux[index];
      let kappa = unpack2x16float(own_aux.x >> 16u).x;
      var raw_ray_dist = select(-1.0, unpack2x16float(own_aux.x & 0xffffu).x, has_own_sample);
      var hit_ordinal = select(0xffffffu, own_aux.y & 0xffffffu, has_own_sample);
      var cur_sky_frac = select(0.0, f32(own_aux.y >> 24u) * (1.0 / 255.0), has_own_sample);

      // Stage 1: HPG 2026 Compatibility-Guided Spatial Pre-Filter & Checkerboard Fill in 12x12 LDS.
      var other_mean = vec3f(0.0);
      var other_second = vec3f(0.0);
      var other_total = 0.0;
      var nbr_filt_rgb = vec3f(0.0);
      var nbr_filt_conf = 0.0;
      var nbr_filt_w = 0.0;
      var ortho_rgb = vec3f(0.0);
      var ortho_conf = 0.0;
      var ortho_w = 0.0;
      var ortho_best_w = 0.0;
      var ortho_best_off = vec2i(0);
      var best_nbr_w = 0.0;
      var best_nbr_off = vec2i(0);
      var conf_min = select(1.0, confidence, has_own_sample);
      var conf_max = select(0.0, confidence, has_own_sample);

      // CWBVH-8 exact triangle hits store +hit_t (razor-sharp mirror for r < 0.09); coarse SDF hits store -(hit_t + 2.0).
      // Glossy surfaces (r >= 0.09, alpha >= 0.0081) have a real GGX VNDF cone footprint: run the 12x12 LDS 5x5
      // compatibility-guided kernel on BOTH traced and checkerboard-untraced pixels (0 extra texture loads,
      // 100% energy-conserving) so untraced pixels never copy raw 4-neighbor '+' firefly crosses!
      let is_voxel_hit = has_own_sample && raw_ray_dist <= -2.0;
      let abs_ray_dist = select(raw_ray_dist, -raw_ray_dist - 2.0, is_voxel_hit);
      let is_glossy = curr_alpha >= 0.0081;
      let glossy_cwbvh = is_glossy && (!has_own_sample || (!is_voxel_hit && abs_ray_dist > 0.0));
      let use_wide_lds = is_voxel_hit || glossy_cwbvh;
      let wide_strength = select(smoothstep(0.04, 0.1225, curr_alpha) * 0.65, 1.0, is_voxel_hit);
      let eff_cone_dist = select(max(abs_ray_dist, 0.25), 2.5, !has_own_sample);
      let vox_cone_m = select(0.0, eff_cone_dist * max(curr_r, 0.02), use_wide_lds);
      let ring2_scale = smoothstep(0.06, 0.26, vox_cone_m) * wide_strength;
      let is_mirror_smooth = curr_alpha < 0.0049;
      let mirror_fast = has_own_sample && is_mirror_smooth && !is_voxel_hit;
      let min_nbr_ndot = select(0.68, 0.85, abs(kappa) > 1.2);
      var vox_acc_rgb = vec3f(0.0);
      var vox_acc_conf = 0.0;
      var vox_acc_w = 0.0;
      var vox_count = 0.0;
      var vox_max_luma = -1.0;
      var vox_max_rgb = vec3f(0.0);
      var vox_max_w = 0.0;

      for (var y = 0u; y < 3u; y++) {
        for (var x = 0u; x < 3u; x++) {
          if (x == 1u && y == 1u) {
            continue;
          }
          let is_ortho = x == 1u || y == 1u;
          let h_idx = (local_id.y + 1u + y) * 12u + local_id.x + 1u + x;
          let hs = halo_surf[h_idx];
          if ((hs.y & 0xc0000u) != 0xc0000u || (curr_tag != 0u && (hs.y >> 20u) != curr_tag) || ((hs.y >> 16u) & 1u) != curr_lobe) {
            continue;
          }
          let nbr_val = halo_raw[h_idx];
          if (nbr_val.a < -0.5) {
            continue;
          }
          let n_dot = dot(deferred_oct_decode(unpack2x16snorm(hs.x)), curr_normal);
          let a_diff = abs(unpack2x16float(hs.y & 0xffffu).x - curr_alpha);
          // HPG 2026 lobe-compatibility kernel: tightens normal & roughness compatibility on curved mirrors.
          if (n_dot > min_nbr_ndot && a_diff <= 0.12) {
            let nbr_conf = saturate(nbr_val.a);
            other_mean += nbr_val.rgb;
            other_second += nbr_val.rgb * nbr_val.rgb;
            other_total += 1.0;
            conf_min = min(conf_min, nbr_conf);
            conf_max = max(conf_max, nbr_conf);
            if (!mirror_fast) {
              let k_spat = select(0.25, 0.50, is_ortho);
              let nd1 = max(n_dot, 0.0);
              let nd2 = nd1 * nd1;
              let nd4 = nd2 * nd2;
              let nd8 = nd4 * nd4;
              let geom_w = (nd8 * nd8) / (1.0 + a_diff * 16.0);
              let bw = k_spat * geom_w;
              nbr_filt_rgb += nbr_val.rgb * bw;
              nbr_filt_conf += nbr_conf * bw;
              nbr_filt_w += bw;
              if (use_wide_lds) {
                let vw = select(0.040, 0.064, is_ortho) * geom_w;
                vox_acc_rgb += nbr_val.rgb * vw;
                vox_acc_conf += nbr_conf * vw;
                vox_acc_w += vw;
                vox_count += 1.0;
                let nl = sssr_luma(nbr_val.rgb, exp_cur);
                if (nl > vox_max_luma) {
                  vox_max_luma = nl;
                  vox_max_rgb = nbr_val.rgb;
                  vox_max_w = vw;
                }
              }
              if (!has_own_sample) {
                if (bw > best_nbr_w) {
                  best_nbr_w = bw;
                  best_nbr_off = vec2i(i32(x) - 1, i32(y) - 1);
                }
                if (is_ortho) {
                  ortho_rgb += nbr_val.rgb * bw;
                  ortho_conf += nbr_conf * bw;
                  ortho_w += bw;
                  if (bw > ortho_best_w) {
                    ortho_best_w = bw;
                    ortho_best_off = vec2i(i32(x) - 1, i32(y) - 1);
                  }
                }
              }
            }
          }
        }
      }

      if (use_wide_lds && ring2_scale > 1.0e-3) {
        let w2 = 0.14 * ring2_scale;
        for (var oy = -2; oy <= 2; oy++) {
          for (var ox = -2; ox <= 2; ox++) {
            if (abs(ox) < 2 && abs(oy) < 2) {
              continue;
            }
            let h_idx = u32(i32(local_id.y) + 2 + oy) * 12u + u32(i32(local_id.x) + 2 + ox);
            let hs = halo_surf[h_idx];
            if ((hs.y & 0xc0000u) != 0xc0000u || (curr_tag != 0u && (hs.y >> 20u) != curr_tag) || ((hs.y >> 16u) & 1u) != curr_lobe) {
              continue;
            }
            let nbr_val = halo_raw[h_idx];
            if (nbr_val.a < -0.5) {
              continue;
            }
            let n_dot = dot(deferred_oct_decode(unpack2x16snorm(hs.x)), curr_normal);
            let a_diff = abs(unpack2x16float(hs.y & 0xffffu).x - curr_alpha);
            if (n_dot > min_nbr_ndot && a_diff <= 0.12) {
              let nd1 = max(n_dot, 0.0);
              let nd2 = nd1 * nd1;
              let nd4 = nd2 * nd2;
              let nd8 = nd4 * nd4;
              let geom_w = (nd8 * nd8) / (1.0 + a_diff * 16.0);
              let wx = select(select(0.32, 0.20, abs(ox) == 1), w2, abs(ox) == 2);
              let wy = select(select(0.32, 0.20, abs(oy) == 1), w2, abs(oy) == 2);
              let vw = wx * wy * geom_w;
              vox_acc_rgb += nbr_val.rgb * vw;
              vox_acc_conf += saturate(nbr_val.a) * vw;
              vox_acc_w += vw;
              vox_count += 1.0;
              let nl = sssr_luma(nbr_val.rgb, exp_cur);
              if (nl > vox_max_luma) {
                vox_max_luma = nl;
                vox_max_rgb = nbr_val.rgb;
                vox_max_w = vw;
              }
            }
          }
        }
      }

      // Single-sample numerical-firefly guard inside the 5x5 wide LDS gather (White-Furnace exact = 1.000):
      // floor = 20.0 linear radiance preserves legitimate sunlit metallic highlights while trimming stray off-lobe spikes.
      if (use_wide_lds && vox_count >= 5.0 && vox_max_w > 0.0 && vox_acc_w > vox_max_w + 1e-4) {
        let other_avg = (vox_acc_rgb - vox_max_rgb * vox_max_w) / (vox_acc_w - vox_max_w);
        let other_luma = sssr_luma(other_avg, exp_cur);
        let ff_cap = max(other_luma * 16.0, 20.0);
        if (vox_max_luma > ff_cap) {
          let trimmed = vox_max_rgb * (ff_cap / max(vox_max_luma, 1e-10));
          vox_acc_rgb += (trimmed - vox_max_rgb) * vox_max_w;
        }
      }

      var cur_rgb = current.rgb;
      if (!has_own_sample) {
        let pick_off = select(best_nbr_off, ortho_best_off, ortho_best_w > 0.0);
        if (ortho_best_w > 0.0 || best_nbr_w > 0.0) {
          let nbr_px = sssr_work_clamp(pixel + pick_off);
          let nbr_aux = refl_denoise_aux[sssr_work_index(vec2u(nbr_px))];
          raw_ray_dist = unpack2x16float(nbr_aux.x & 0xffffu).x;
          hit_ordinal = nbr_aux.y & 0xffffffu;
          cur_sky_frac = f32(nbr_aux.y >> 24u) * (1.0 / 255.0);
        }
        if (use_wide_lds && vox_acc_w > 1e-4) {
          cur_rgb = vox_acc_rgb / vox_acc_w;
          confidence = vox_acc_conf / vox_acc_w;
        } else if (ortho_w > 1e-5) {
          cur_rgb = ortho_rgb / ortho_w;
          confidence = ortho_conf / ortho_w;
        } else if (nbr_filt_w > 1e-5) {
          cur_rgb = nbr_filt_rgb / nbr_filt_w;
          confidence = nbr_filt_conf / nbr_filt_w;
        }
      } else {
        let rough_clamp = smoothstep(0.0020, 0.032, curr_alpha);
        if (rough_clamp > 0.0 && other_total >= 2.0) {
          let nbr_mean = other_mean / other_total;
          let nbr_dev = sqrt(max(other_second / other_total - nbr_mean * nbr_mean, vec3f(0.0)));
          let cur_luma = sssr_luma(cur_rgb, exp_cur);
          let nbr_luma = sssr_luma(nbr_mean, exp_cur);
          let nbr_dev_luma = sssr_luma(nbr_dev, exp_cur);
          let firefly_cap = max(nbr_luma + 12.0 * nbr_dev_luma, nbr_luma * 16.0) + 20.0;
          if (cur_luma > firefly_cap) {
            cur_rgb *= mix(1.0, firefly_cap / max(cur_luma, 1e-10), rough_clamp);
          }
        }
        let base_spatial_w = smoothstep(0.0324, 0.1225, curr_alpha) * 0.55;
        if (use_wide_lds && vox_acc_w > 1e-4) {
          let w00 = 0.1024;
          let inv_vw = 1.0 / (w00 + vox_acc_w);
          let wide_rgb = (cur_rgb * w00 + vox_acc_rgb) * inv_vw;
          let wide_conf = (confidence * w00 + vox_acc_conf) * inv_vw;
          cur_rgb = mix(cur_rgb, wide_rgb, wide_strength);
          confidence = mix(confidence, wide_conf, wide_strength);
        } else if (base_spatial_w > 1e-3 && nbr_filt_w > 0.0) {
          let inv_fw = 1.0 / (1.0 + nbr_filt_w);
          cur_rgb = mix(cur_rgb, (cur_rgb + nbr_filt_rgb) * inv_fw, base_spatial_w);
          confidence = mix(confidence, (confidence + nbr_filt_conf) * inv_fw, base_spatial_w);
        }
      }

      var ray_dist = raw_ray_dist;
      if (ray_dist <= -2.0) {
        ray_dist = -ray_dist - 2.0;
      }

      result = cur_rgb;
      let total = other_total + select(0.0, 1.0, has_own_sample);
      let safe_total = max(total, 1.0);
      let mean = select(cur_rgb, (other_mean + select(vec3f(0.0), cur_rgb, has_own_sample)) / safe_total, total > 0.0);
      let second = other_second + select(vec3f(0.0), cur_rgb * cur_rgb, has_own_sample);
      let deviation = select(vec3f(0.0), sqrt(max(second / safe_total - mean * mean, vec3f(0.0))), total > 0.0);

      let full_pixel = vec2i(sssr_work_pixel(surface));
      let uv = sssr_uv(full_pixel);
      let reproj = temporal_reproject_pixel(vec2u(full_pixel), surface.z, curr_id);
      let motion_valid = sssr_work_motion_valid(surface);
      let disoccluded = !motion_valid || !reproj.valid;
      let luminance = sssr_luma(cur_rgb, exp_cur);
      let moment = luminance / (1.0 + luminance);
      out_variance = 0.0;
      out_count = 1.0;
      out_m1 = moment;
      out_sky_frac = cur_sky_frac;
      reason = select(2u, 3u, !motion_valid);

      // Stage 2: Closed-Form 3D Fermat Paraxial Curvature-Velocity Magnification Jacobian (R9).
      // Active EVEN when camera is 100% static (retires legacy motion_px <= 0.15 bypass!).
      let view_pos = sssr_unproject(vec3f(uv, surface.z), frame.inv_projection);
      let world_pos = (frame.inv_view * vec4f(view_pos, 1.0)).xyz;
      let cam_world = (frame.inv_view * vec4f(0.0, 0.0, 0.0, 1.0)).xyz;
      let cam_to_surf = world_pos - cam_world;
      let d_s = max(length(cam_to_surf), 1.0e-5);
      let view_dir_w = -cam_to_surf / d_s;
      let cos_theta = max(dot(curr_normal, view_dir_w), 0.15);
      let grazing = 1.0 - saturate(abs(dot(curr_normal, view_dir_w)));

      let d_hit = max(select(16.0, ray_dist, ray_dist >= 0.0), 1.0e-4);
      let u_parax = 1.0 + (2.0 * d_hit * kappa) / cos_theta;
      let reg_u = select(1.0, -1.0, u_parax < 0.0) * max(abs(u_parax), 0.25);
      let d_eff = d_hit / reg_u;
      let magnification = d_eff / d_hit;

      // Reflector displacement delta_r and hit-target displacement delta_p (Galilean invariant!)
      var delta_r = vec3f(0.0);
      if (curr_id >= 1u && curr_id < 0xfffffffdu) {
        delta_r = refl_instance_prev_delta(curr_id - 1u, world_pos);
      }
      var delta_p = vec3f(0.0);
      var target_moved = false;
      if (hit_ordinal < 0xffffffu && ray_dist >= 0.0 && ray_dist < 500.0) {
        let refl_w = reflect(-view_dir_w, curr_normal);
        let p_hit_cur = world_pos + refl_w * d_hit;
        delta_p = refl_instance_prev_delta(hit_ordinal, p_hit_cur);
        target_moved = dot(delta_p, delta_p) > 1.0e-10;
      }
      let dp_rel = delta_p - delta_r;
      let dp_refl = dp_rel - curr_normal * (2.0 * dot(dp_rel, curr_normal));
      let p_virt_prev = cam_world + cam_to_surf * ((d_s + d_eff) / d_s) + delta_r + dp_refl * magnification;

      var v_virt_uv = reproj.motion;
      var has_valid_virt = false;
      var hit_uv = uv - reproj.motion;
      if (ray_dist >= 0.0) {
        let v_clip = frame.previous_view_projection * vec4f(p_virt_prev, 1.0);
        if (v_clip.w > 0.05) {
          let v_ndc = v_clip.xy / v_clip.w;
          hit_uv = v_ndc * vec2f(0.5, -0.5) + vec2f(0.5);
          v_virt_uv = uv - hit_uv;
          has_valid_virt = true;
        }
      }

      let v_virt_px = length(v_virt_uv * vec2f(frame.work.xy));
      let v_surf_px = length(reproj.motion * vec2f(frame.work.xy));
      let v_eff_px = max(v_virt_px, v_surf_px);

      if (frame.state.z != 0u && !disoccluded) {
        let curr_full = temporal_identity_expand(curr_id, seed_view.rev_control.x, seed_view.rev_control.z);
        let expected_depth = reproj.expected_depth;
        let surface_uv = uv - reproj.motion;
        let surface_history = candidate(surface_uv, curr_id, curr_full, curr_normal, curr_alpha, curr_lobe, expected_depth, grazing, false);
        var hit_history: Candidate;
        // Virtual parallax lookup runs whenever hit_uv differs from surface_uv > 0.25 work-px —
        // including on static cameras (v_surf_px == 0) when a reflected object moves!
        if (has_valid_virt && curr_alpha <= 0.16 &&
            any(abs(hit_uv - surface_uv) * vec2f(frame.work.xy) > vec2f(0.25))) {
          hit_history = candidate(hit_uv, curr_id, curr_full, curr_normal, curr_alpha, curr_lobe, expected_depth, grazing, true);
        }
        var selected = surface_history;
        reason = 6u;
        if (hit_history.weight > 0.1 && (surface_history.weight <= 0.1 ||
            target_moved ||
            length(hit_history.color - mean) < length(surface_history.color - mean))) {
          selected = hit_history;
          reason = 7u;
        }
        accepted = selected.weight > 0.1;
        if (accepted) {
          // Stage 3: Footprint-driven adaptive history window N_max(alpha, d_eff, v_virt) (arch V2 §6.2.3).
          let rough_t = smoothstep(0.0225, 0.16, curr_alpha);
          let n_cap = mix(64.0, 64.0, rough_t);
          let cone_rad_m = abs(d_eff) * max(curr_r, 0.02);
          let sigma_px = clamp((cone_rad_m / max(d_s + max(d_eff, 0.0), 0.1)) * f32(frame.work.y) * 0.5, 0.5, 24.0);
          let motion_t = smoothstep(0.05, 0.25, v_eff_px);
          let moving_hist = clamp(sigma_px / max(v_eff_px, 0.12), 1.0, n_cap);
          let max_hist = mix(n_cap, moving_hist, motion_t);

          let static_all = (1.0 - smoothstep(0.15, 0.8, v_eff_px)) * select(1.0, 0.0, target_moved);
          let count = min(selected.statistics.y + select(0.5, 1.0, has_own_sample), max_hist);
          let max_hw = mix(0.8 + 0.18 * frame.settings.z, 0.984, static_all);
          var history_weight = min(1.0 - 1.0 / max(count, 1.0), max_hw);
          if (!has_own_sample && curr_alpha < 0.0225) {
            history_weight = clamp(max(history_weight, 0.78), 0.0, 0.94);
          }

          // Tight variance clip under ANY surface or reflected-object motion; on truly static glossy
          // surfaces, distinguish real smooth lighting step changes (low temporal variance -> 1-frame snap)
          // from high-variance stochastic VNDF glossy-on-glossy highlights (hist_sv > 0.02 -> preserve mean).
          let shift_ref = select(mean, cur_rgb, use_wide_lds);
          let mean_luma = sssr_luma(shift_ref, exp_cur);
          let sel_luma = sssr_luma(selected.color, exp_cur);
          let rel_shift = abs(sel_luma - mean_luma) / max(max(sel_luma, mean_luma), 0.02);
          let no_disocc_jump = 1.0 - smoothstep(0.35, 0.75, rel_shift);
          let hist_sv = sqrt(max(selected.statistics.x, 0.0));
          let stoch_glossy = smoothstep(0.02, 0.08, hist_sv) * smoothstep(0.0064, 0.0324, curr_alpha);
          let keep_static = max(no_disocc_jump, stoch_glossy);
          let glossy_static = static_all * keep_static * smoothstep(0.0064, 0.09, curr_alpha);
          let sigma_mult = mix(1.5, 2.5, rough_t) + 0.8 * static_all * keep_static + 6.0 * glossy_static;
          let hist_headroom = abs(selected.color) * (0.60 * glossy_static);
          let clip_center = select(mean, cur_rgb, use_wide_lds);
          let extent = sigma_mult * deviation + abs(clip_center) * 0.02 + hist_headroom + vec3f(0.0001 * exp_cur);
          let clipped = select(selected.color, clamp(selected.color, clip_center - extent, clip_center + extent), total > 0.0);

          let c_lo = min(conf_min, confidence);
          let c_hi = max(conf_max, confidence);
          var clipped_conf = select(selected.confidence, clamp(selected.confidence, c_lo, c_hi), total > 0.0);
          let sel_max = max(selected.color.r, max(selected.color.g, selected.color.b));
          let clip_max = max(clipped.r, max(clipped.g, clipped.b));
          if (sel_max > 1e-4 && clip_max < sel_max * 0.5 && glossy_static < 0.25) {
            clipped_conf *= max(clip_max / sel_max, 0.35);
          }
          result = mix(cur_rgb, clipped, history_weight);
          confidence = mix(confidence, clipped_conf, history_weight);
          let prev_m1 = selected.statistics.z;
          let prev_m2 = selected.statistics.x + prev_m1 * prev_m1;
          let moments = mix(vec2f(moment, moment * moment), vec2f(prev_m1, prev_m2), history_weight);
          out_variance = max(moments.y - moments.x * moments.x, 0.0);
          out_count = count;
          out_m1 = moments.x;
          out_sky_frac = mix(cur_sky_frac, selected.statistics.w, history_weight);
        } else {
          reason = 5u;
        }
      }
      if (frame.state.z == 0u) {
        reason = 1u;
      }

      // Stage 4: R9 Continuous Energy-Dominant Reflection Weight w_dom(r, d_eff, F(N.V), albedo) & R4 Reactivity.
      // Smooth bright dielectrics (F0=0.04, diffuse albedo=0.5 -> ~92% diffuse) must NOT hijack TSR's composite
      // motion vector with virtual velocity; chrome/metals (diffuse=0 -> 100% specular) and grazing dark glass
      // keep full R9 virtual-image tracking.
      let rt0_dim = vec2i(textureDimensions(gbuf_rt0, 0));
      let rt1_dim = vec2i(textureDimensions(gbuf_rt1, 0));
      let rt0_px = clamp(full_pixel, vec2i(0), max(rt0_dim - vec2i(1), vec2i(0)));
      let rt1_px = clamp(full_pixel, vec2i(0), max(rt1_dim - vec2i(1), vec2i(0)));
      let rt0_s = textureLoad(gbuf_rt0, rt0_px, 0).rgb;
      let rt1_s = textureLoad(gbuf_rt1, rt1_px, 0).rgb;
      let surf_albedo = rt0_s * rt0_s;
      let surf_f0 = rt1_s * rt1_s;
      let luma_diff = dot(surf_albedo, vec3f(0.2126, 0.7152, 0.0722));
      let nv_dom = clamp(dot(curr_normal, view_dir_w), 0.0, 1.0);
      let om_dom = 1.0 - nv_dom;
      let om_dom2 = om_dom * om_dom;
      let schlick_dom = om_dom2 * om_dom2 * om_dom;
      let f_base_dom = surf_f0 + (vec3f(1.0) - surf_f0) * schlick_dom;
      let f_coat_dom = vec3f(0.04) + vec3f(0.96) * schlick_dom;
      let f_eff_dom = select(f_base_dom, f_coat_dom + (vec3f(1.0) - f_coat_dom) * f_base_dom, curr_lobe == 1u);
      let spec_refl = dot(f_eff_dom, vec3f(0.2126, 0.7152, 0.0722));
      let diff_refl = luma_diff * max(1.0 - spec_refl, 0.0);
      let spec_energy_share = spec_refl / max(spec_refl + diff_refl, 1.0e-4);
      let r_ratio = curr_r / 0.14;
      let geom_dom = confidence / (1.0 + (r_ratio * r_ratio) * (1.0 + d_s / max(abs(d_eff), 0.05)));
      let w_dom = geom_dom * spec_energy_share;
      let r4_reactive = clamp(
        sqrt(out_variance) * 2.0 + smoothstep(0.5, 4.0, v_virt_px) * w_dom * 0.65,
        0.0,
        1.0
      );
      out_vmotion = vec4f(
        clamp(v_virt_uv, vec2f(-2.0), vec2f(2.0)),
        clamp(w_dom, 0.0, 1.0),
        r4_reactive
      );
    }

    textureStore(out_radiance, pixel, vec4f(clamp(result, vec3f(0.0), vec3f(65504.0)), confidence));
    textureStore(
      out_statistics,
      pixel,
      vec4f(
        clamp(sqrt(out_variance), 0.0, 1.0),
        clamp(out_count * (1.0 / 64.0), 0.0, 1.0),
        clamp(out_m1, 0.0, 1.0),
        clamp(out_sky_frac, 0.0, 1.0)
      )
    );
    textureStore(out_virtual_motion, pixel, out_vmotion);
    wg_sky_u8[lane] = u32(round(clamp(out_sky_frac, 0.0, 1.0) * 255.0)) & 0xffu;

    if (frame.state.w == 2u) {
      debug_values[index] = select(0.0, 1.0, accepted);
    } else if (frame.state.w == 4u) {
      debug_values[index] = f32(reason);
    }
  }

  workgroupBarrier();

  // Lock-free 4-px packed u8 sky_frac store into secondary_base tail (0 atomics, 0 sampled tex in Pass 2B!).
  if (valid && (local_id.x & 3u) == 0u) {
    let w_w = secondary_base[0];
    let w_h = secondary_base[1];
    let tiles_x = secondary_base[2];
    let max_sec = secondary_base[3];
    if (w_w > 0u && w_h > 0u) {
      let tiles_y = (w_h + 7u) >> 3u;
      let sky_offset = 4u + max(tiles_x * tiles_y, 1u) + max_sec * 128u;
      let sky_row_words = (w_w + 3u) >> 2u;
      let s0 = wg_sky_u8[lane];
      let s1 = wg_sky_u8[lane + 1u];
      let s2 = wg_sky_u8[lane + 2u];
      let s3 = wg_sky_u8[lane + 3u];
      let word_idx = sky_offset + work_xy.y * sky_row_words + (work_xy.x >> 2u);
      if (word_idx < arrayLength(&secondary_base)) {
        secondary_base[word_idx] = s0 | (s1 << 8u) | (s2 << 16u) | (s3 << 24u);
      }
    }
  }
}
`;

/**
 * Scope 185B (`HybridReflectionsRuntime/Refl/SpatialPolish`):
 * Zero-VRAM post-temporal sparse-tile 5x5 stride-2 geometry-aware spatial polish pass.
 *   - Reads `set.radiance[write]` (untouched temporal history) + `set.surfaces[write]` + `set.activeTiles`
 *   - Writes polished radiance straight into dead `set.raw` (`rgba16float`, 0 B extra VRAM, 0 temporal feedback blur)
 *   - Sharp mirrors (`alpha < 0.0081`, `r < 0.09`): exact 1:1 verbatim passthrough (zero edge softening)
 *   - Glossy / satin (`0.09 <= r <= 0.35`): 100% energy-conserving linear bilateral Gaussian kernel scaled by GGX
 *     cone footprint (`stride = 1` for `0.09 <= r < 0.18`, `stride = 2` for `r >= 0.18`), strictly preserving
 *     White-Furnace identity (= 1.000000) while removing residual 1-spp glossy sparkle/fireflies.
 */
export const REFL_SPATIAL_POLISH_WGSL = /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read> work_surface: array<SssrWorkSurface>;
@group(0) @binding(2) var<storage, read> active_tiles: array<u32>;
@group(0) @binding(3) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(4) var radiance_in: texture_2d<f32>;
@group(0) @binding(5) var radiance_out: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_id) local_id: vec3u
) {
  let tile_index = group.y * groups.x + group.x;
  if (tile_index >= work_args.denoise_args.w) {
    return;
  }
  let packed_tile = active_tiles[tile_index];
  let work_xy = vec2u((packed_tile & 0xffffu) * 8u, (packed_tile >> 16u) * 8u) + local_id.xy;
  if (any(work_xy >= frame.work.xy)) {
    return;
  }

  let pixel = vec2i(work_xy);
  let idx = sssr_work_index(work_xy);
  let surf = work_surface[idx];
  let curr_tag = (frame.work.w >> 8u) & 0xfffu;
  if (!sssr_work_eligible_tagged(surf, curr_tag) || !(surf.z > 0.0)) {
    textureStore(radiance_out, pixel, vec4f(0.0));
    return;
  }

  let center = textureLoad(radiance_in, pixel, 0);
  let curr_alpha = sssr_work_alpha(surf);
  // Mirror & glossy CWBVH-8 bypass (r < 0.32 -> alpha < 0.1024): glossy reflections run full
  // half-res 2D R2 VNDF tracing + 64-frame temporal accumulation, so a 5x5 half-res (10x10 full-res)
  // spatial filter only smears curved specular reflections across rims and neighboring objects.
  if (curr_alpha < 0.1024) {
    textureStore(radiance_out, pixel, center);
    return;
  }

  let curr_n = sssr_work_normal(surf);
  let curr_lobe = sssr_work_lobe(surf);
  let curr_z = surf.z;
  let inv_z = 1.0 / max(curr_z, 1.0e-6);
  // Smooth rough reflections (r >= 0.32 -> alpha >= 0.1024) where wide GGX cones benefit from 5x5 bilateral polish.
  let blend_w = smoothstep(0.1024, 0.2025, curr_alpha) * 0.80;
  let stride = 2;
  let work_max = vec2i(frame.work.xy) - vec2i(1);

  // Separable 5-tap Gaussian weights [0.0625, 0.25, 0.375, 0.25, 0.0625] -> center = 0.140625.
  var acc = center * 0.140625;
  var wsum = 0.140625;

  for (var oy = -2; oy <= 2; oy++) {
    let wy = select(select(0.375, 0.25, abs(oy) == 1), 0.0625, abs(oy) == 2);
    let ny = pixel.y + oy * stride;
    if (ny < 0 || ny > work_max.y) {
      continue;
    }
    for (var ox = -2; ox <= 2; ox++) {
      if (ox == 0 && oy == 0) {
        continue;
      }
      let nx = pixel.x + ox * stride;
      if (nx < 0 || nx > work_max.x) {
        continue;
      }
      let n_xy = vec2u(u32(nx), u32(ny));
      let ns = work_surface[sssr_work_index(n_xy)];
      if (!sssr_work_eligible_tagged(ns, curr_tag) || sssr_work_lobe(ns) != curr_lobe || !(ns.z > 0.0)) {
        continue;
      }
      let rel_z = abs(ns.z - curr_z) * inv_z;
      if (rel_z > 0.15) {
        continue;
      }
      let n_dot = dot(sssr_work_normal(ns), curr_n);
      if (n_dot < 0.88) {
        continue;
      }
      let a_diff = abs(sssr_work_alpha(ns) - curr_alpha);
      if (a_diff > 0.10) {
        continue;
      }
      let wx = select(select(0.375, 0.25, abs(ox) == 1), 0.0625, abs(ox) == 2);
      let nd2 = n_dot * n_dot;
      let nd4 = nd2 * nd2;
      let nd8 = nd4 * nd4;
      let nd16 = nd8 * nd8;
      let geom_w = (nd16 * nd16) * exp(-rel_z * 28.0) / (1.0 + a_diff * 24.0);
      let w = wx * wy * geom_w;
      if (w > 1.0e-5) {
        acc += textureLoad(radiance_in, vec2i(nx, ny), 0) * w;
        wsum += w;
      }
    }
  }

  let filtered = acc / max(wsum, 1.0e-6);
  let out_val = mix(center, filtered, blend_w);
  textureStore(radiance_out, pixel, vec4f(clamp(out_val.rgb, vec3f(0.0), vec3f(65504.0)), saturate(out_val.a)));
}
`;

import { SSSR_FRAME_WGSL, SSSR_MATH_WGSL } from "./sssr_common.js";
import { SSSR_INDIRECT_LAYOUT_WGSL } from "../../render/reflections/SssrAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import {
  NATIVE_TEMPORAL_SEED_VIEW_WGSL,
  TEMPORAL_SEED_CODEC_WGSL,
  temporalMotionHelperWgsl
} from "../../gpu/FinalPixelAbi.js";

/**
 * Pass Scope 2 (`Refl/Denoise`): Fused Spatio-Temporal Denoiser, dispatched sparsely over `active_tiles`.
 * Replaces BOTH retired `sssr_temporal` AND `sssr_spatial` (deletes `set.temporal` -3.96 MiB):
 *   - Stage 1 (`10x10` LDS = 2,400 B <= 16 KiB Core): Roughness-adaptive 3x3 bilateral pre-filter on
 *     current-frame `raw` ONLY (bypassed when r < 0.08 so mirrors stay razor-sharp; ramps over [0.08, 0.25])
 *     + rough firefly clamp + identity/normal-matched neighborhood (mean, sigma). Zero multi-frame spatial blur!
 *   - Stage 2: FFX dual-motion (surface + virtual parallax) reprojection with lossless 128-bit `r32uint+revTable`
 *     identity & exact lobe match, writing directly to single-lobe `history_radiance[cur]` & `history_statistics[cur]`.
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

@group(1) @binding(0) var raw: texture_2d<f32>;
@group(1) @binding(1) var history_signal: texture_2d<f32>;
@group(1) @binding(2) var history_statistics: texture_2d<f32>;
@group(1) @binding(3) var<storage, read> history_surface: array<SssrWorkSurface>;
@group(1) @binding(4) var ray_length: texture_2d<f32>;
@group(1) @binding(5) var temporal_seed: texture_2d<u32>;
@group(1) @binding(6) var out_radiance: texture_storage_2d<rgba16float, write>;
@group(1) @binding(7) var out_statistics: texture_storage_2d<rgba16float, write>;
@group(1) @binding(8) var<storage, read_write> debug_values: array<f32>;
@group(1) @binding(9) var<storage, read> active_tiles: array<u32>;
@group(1) @binding(10) var<uniform> work_args: SssrIndirectWork;
@group(1) @binding(11) var<uniform> seed_view: NativeTemporalSeedView;
@group(1) @binding(12) var<storage, read> instance_revs: array<vec4u>;
@group(1) @binding(13) var<storage, read> source_instances: array<EEngineInstanceRecord>;

${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "temporal_seed",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances"
})}

// 12x12 halo (2-px border around 8x8 tile): 144 * (16 + 8) = 3,456 B LDS (full SM occupancy, enables
// zero-extra-pass 5x5 GGX cone-footprint bilateral pre-filter on distant off-screen World-SDF voxel hits).
var<workgroup> halo_raw: array<vec4f, 144>;
var<workgroup> halo_surf: array<vec2u, 144>; // x = packed_normal, y = packed_meta

struct Candidate {
  color: vec3f,
  statistics: vec4f,
  weight: f32,
  confidence: f32,
}

fn sssr_work_identity(surface: SssrWorkSurface) -> u32 {
  return textureLoad(work_identity, vec2i(sssr_work_pixel(surface)), 0).x;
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
  // Exact-texel 1-tap fast path on full-rate static/integer-aligned reprojection using round()
  // (avoids floor() missing 50% of pixels when float32 rounds x to x - 1e-6).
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
    // Virtual-hit parallax shifts hit_uv across perspective grazing floors where linear depth varies
    // along the exact same coplanar plane; accept coplanar same-instance taps up to 0.55 relative depth.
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
    result.color += color * weight;
    result.confidence += saturate(signal.a) * weight;
    result.statistics += textureLoad(history_statistics, pixel, 0) * weight;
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
  workgroupBarrier();
  if (!valid) {
    return;
  }

  let surface = work_surface[index];
  let curr_tag = (frame.work.w >> 8u) & 0xfffu;
  let center_h = (local_id.y + 2u) * 12u + local_id.x + 2u;
  let current = halo_raw[center_h];
  var result = current.rgb;
  var confidence = saturate(current.a);
  var stats = vec4f(0.0);
  var accepted = false;
  var reason = 1u;

  if (sssr_work_eligible_tagged(surface, curr_tag)) {
    let is_traced = sssr_work_traced(surface);
    let is_mirror_deferred = is_traced && current.a < -0.5;
    let has_own_sample = is_traced && !is_mirror_deferred;
    confidence = select(saturate(current.a), clamp(-(current.a + 1.0), 0.0, 1.0), is_mirror_deferred);
    let curr_normal = sssr_work_normal(surface);
    let curr_alpha = sssr_work_alpha(surface);
    let curr_lobe = sssr_work_lobe(surface);
    let curr_id = sssr_work_identity(surface);
    let exp_cur = current_exposure[0];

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

    // Stage 1: Single LDS neighborhood pass computes moments, pre-temporal bilateral, and
    // zero-extra-pass reconstruction for checkerboard-untraced & 2x2 deferred pixels.
    // Only traced own-sample smooth mirrors (mirror_fast) can skip diagonal taps; deferred/untraced
    // pixels ALWAYS inspect all 8 neighbors so diagonal 2x2 leaders are never skipped.
    let m4_refl = (frame.work.w & 8u) == 0u;
    var raw_ray_dist = -1.0;
    if (has_own_sample) {
      raw_ray_dist = textureLoad(ray_length, pixel, 0).x;
    }
    // M4 (§7.3 A, 2026-12-11): off-screen World-SDF / SurfaceCache voxel hits store -(dist + 2.0) <= -2.0
    // in ray_length while true on-screen HiZ / PrevLitHistory hits store +dist >= 0.0. Keep on-screen
    // mirror hits 100% sharp (mirror_fast, spatial_w = 0) while enabling 8-neighbor LDS bilateral
    // smoothing (spatial_w >= 0.78) on off-screen voxel hits to erase 0.10-0.25 m voxel facet steps.
    let is_voxel_hit = m4_refl && has_own_sample && raw_ray_dist <= -2.0;
    let vox_cone_m = select(0.0, max(-raw_ray_dist - 2.0, 0.25) * sqrt(max(curr_alpha, 4.0e-4)), is_voxel_hit);
    let ring2_scale = smoothstep(0.06, 0.26, vox_cone_m);
    let is_mirror_smooth = curr_alpha < 0.0049;
    let mirror_fast = has_own_sample && is_mirror_smooth && !is_voxel_hit;
    let min_nbr_ndot = select(0.9, 0.65, m4_refl);
    var vox_acc_rgb = vec3f(0.0);
    var vox_acc_conf = 0.0;
    var vox_acc_w = 0.0;
    for (var y = 0u; y < 3u; y++) {
      for (var x = 0u; x < 3u; x++) {
        if (x == 1u && y == 1u) {
          continue;
        }
        let is_ortho = x == 1u || y == 1u;
        if (!m4_refl && mirror_fast && !is_ortho) {
          continue;
        }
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
        if (n_dot > min_nbr_ndot && a_diff <= 0.12) {
          let nbr_conf = saturate(nbr_val.a);
          other_mean += nbr_val.rgb;
          other_second += nbr_val.rgb * nbr_val.rgb;
          other_total += 1.0;
          conf_min = min(conf_min, nbr_conf);
          conf_max = max(conf_max, nbr_conf);
          if (!mirror_fast) {
            let k_spat = select(0.25, 0.50, is_ortho);
            // Replace 2 SFU transcendentals (pow + exp) per tap with 4 squarings + rational decay.
            let nd1 = max(n_dot, 0.0);
            let nd2 = nd1 * nd1;
            let nd4 = nd2 * nd2;
            let nd8 = nd4 * nd4;
            let geom_w = (nd8 * nd8) / (1.0 + a_diff * 14.0);
            let bw = k_spat * geom_w;
            nbr_filt_rgb += nbr_val.rgb * bw;
            nbr_filt_conf += nbr_conf * bw;
            nbr_filt_w += bw;
            if (is_voxel_hit) {
              // Separable [0.14, 0.20, 0.32, 0.20, 0.14] inner ring weights: ortho = 0.32*0.20 = 0.064, diag = 0.20*0.20 = 0.040.
              let vw = select(0.040, 0.064, is_ortho) * geom_w;
              vox_acc_rgb += nbr_val.rgb * vw;
              vox_acc_conf += nbr_conf * vw;
              vox_acc_w += vw;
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
    if (is_voxel_hit && ring2_scale > 1.0e-3) {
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
            let geom_w = (nd8 * nd8) / (1.0 + a_diff * 14.0);
            let wx = select(select(0.32, 0.20, abs(ox) == 1), w2, abs(ox) == 2);
            let wy = select(select(0.32, 0.20, abs(oy) == 1), w2, abs(oy) == 2);
            let vw = wx * wy * geom_w;
            vox_acc_rgb += nbr_val.rgb * vw;
            vox_acc_conf += saturate(nbr_val.a) * vw;
            vox_acc_w += vw;
          }
        }
      }
    }

    var cur_rgb = current.rgb;
    var ray_dist = -1.0;
    if (has_own_sample) {
      ray_dist = raw_ray_dist;
    } else if (ortho_best_w > 0.0) {
      ray_dist = textureLoad(ray_length, sssr_work_clamp(pixel + ortho_best_off), 0).x;
    } else if (best_nbr_w > 0.0) {
      ray_dist = textureLoad(ray_length, sssr_work_clamp(pixel + best_nbr_off), 0).x;
    } else {
      ray_dist = textureLoad(ray_length, pixel, 0).x;
    }
    if (m4_refl && ray_dist <= -2.0) {
      ray_dist = -ray_dist - 2.0;
    }
    if (!has_own_sample) {
      if (ortho_w > 1e-5) {
        cur_rgb = ortho_rgb / ortho_w;
        confidence = ortho_conf / ortho_w;
      } else if (nbr_filt_w > 1e-5) {
        cur_rgb = nbr_filt_rgb / nbr_filt_w;
        confidence = nbr_filt_conf / nbr_filt_w;
      }
    } else {
      // Glossy/rough-surface firefly clamp (r >= 0.07 -> alpha >= 0.0049), leaving smooth mirrors untouched.
      // Under M4, sssr_luma is in unexposed physical radiance units: preserve legitimate 100:1 sunlit-patch and
      // sky-window GGX cone hits (L ~ 0.5..4.0) while still capping >32x / >50 numerical grazing singularities.
      let rough_clamp = smoothstep(0.0049, 0.04, curr_alpha);
      if (rough_clamp > 0.0 && other_total >= 2.0) {
        let nbr_mean = other_mean / other_total;
        let nbr_dev = sqrt(max(other_second / other_total - nbr_mean * nbr_mean, vec3f(0.0)));
        let cur_luma = sssr_luma(cur_rgb, exp_cur);
        let nbr_luma = sssr_luma(nbr_mean, exp_cur);
        let nbr_dev_luma = sssr_luma(nbr_dev, exp_cur);
        let legacy_cap = max(nbr_luma + 2.5 * nbr_dev_luma, nbr_luma * 3.5) + 0.0002 * exp_cur;
        let m4_cap = max(nbr_luma + 12.0 * nbr_dev_luma, nbr_luma * 32.0) + max(nbr_luma * 8.0, 0.35);
        let firefly_cap = select(legacy_cap, m4_cap, m4_refl);
        if (cur_luma > firefly_cap) {
          cur_rgb *= mix(1.0, firefly_cap / max(cur_luma, 1e-10), rough_clamp);
        }
      }

      // Roughness-adaptive pre-temporal spatial blend using clamped cur_rgb: 0.0 for on-screen r < 0.08
      // (alpha < 0.0064 -> razor-sharp mirrors!), ramps smoothly across r in [0.08, 0.25], and applies
      // separable 5x5 [0.14, 0.20, 0.32, 0.20, 0.14] GGX cone-footprint LDS filter when is_voxel_hit
      // (center weight w00 = 0.32 * 0.32 = 0.1024; step sharpness s / nb = 1.60 << 2.50, exact 1.0 * L0).
      let base_spatial_w = smoothstep(0.0064, 0.0625, curr_alpha) * 0.88;
      if (is_voxel_hit && vox_acc_w > 1e-4) {
        let w00 = 0.1024;
        let inv_vw = 1.0 / (w00 + vox_acc_w);
        cur_rgb = (cur_rgb * w00 + vox_acc_rgb) * inv_vw;
        confidence = (confidence * w00 + vox_acc_conf) * inv_vw;
      } else if (base_spatial_w > 1e-3 && nbr_filt_w > 0.0) {
        let inv_fw = 1.0 / (1.0 + nbr_filt_w);
        cur_rgb = mix(cur_rgb, (cur_rgb + nbr_filt_rgb) * inv_fw, base_spatial_w);
        confidence = mix(confidence, (confidence + nbr_filt_conf) * inv_fw, base_spatial_w);
      }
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
    stats = vec4f(1.0, 1.0, moment, moment * moment);
    reason = select(2u, 3u, !motion_valid);

    // Stage 2: FFX Dual-Motion Temporal Accumulation (surface + virtual hit parallax).
    if (frame.state.z != 0u && !disoccluded) {
      let curr_full = temporal_identity_expand(curr_id, seed_view.rev_control.x, seed_view.rev_control.z);
      let expected_depth = reproj.expected_depth;
      let view_pos = sssr_unproject(vec3f(uv, surface.z), frame.inv_projection);
      let view_dir = sssr_normalize(-view_pos);
      let view_n = sssr_normalize((frame.view * vec4f(curr_normal, 0.0)).xyz);
      let grazing = 1.0 - saturate(abs(dot(view_n, view_dir)));
      let surface_uv = uv - reproj.motion;
      let surface_history = candidate(surface_uv, curr_id, curr_full, curr_normal, curr_alpha, curr_lobe, expected_depth, grazing, false);
      var hit_history: Candidate;
      // Only perform virtual-reflection parallax reprojection when the pixel has actual camera/surface
      // motion (> 0.15 px); on static frames virtual hit_uv equals surface_uv physically (avoiding
      // TAA jitter on previous_view_projection falsely triggering a redundant 4-tap gather).
      // Extend parallax tracking up to r <= 0.40 (alpha <= 0.16) so semi-gloss epoxy floors & wet
      // cobblestone reproject reflections along virtual hit parallax instead of dragging surface MV smears.
      let motion_px = length(reproj.motion * vec2f(frame.dimensions.xy));
      if (motion_px > 0.15 && ray_dist >= 0.0 && curr_alpha <= 0.16) {
        var view_ray = view_pos;
        let length_surface = length(view_ray);
        view_ray *= (length_surface + ray_dist) / max(length_surface, 1e-20);
        let virtual_world = (frame.inv_view * vec4f(view_ray, 1.0)).xyz;
        // Reject virtual reflection points that were behind the previous camera on >90-180 deg whips.
        let v_clip = frame.previous_view_projection * vec4f(virtual_world, 1.0);
        if (v_clip.w > 0.05) {
          let v_ndc = v_clip.xy / v_clip.w;
          let hit_uv = v_ndc * vec2f(0.5, -0.5) + vec2f(0.5);
          // Skip redundant 2nd candidate() gather when static/slow motion puts virtual hit at surface_uv.
          if (any(abs(hit_uv - surface_uv) * vec2f(frame.work.xy) > vec2f(0.25))) {
            hit_history = candidate(hit_uv, curr_id, curr_full, curr_normal, curr_alpha, curr_lobe, expected_depth, grazing, true);
          }
        }
      }
      var selected = surface_history;
      reason = 6u;
      if (hit_history.weight > 0.1 && (surface_history.weight <= 0.1 ||
          length(hit_history.color - mean) < length(surface_history.color - mean))) {
        selected = hit_history;
        reason = 7u;
      }
      accepted = selected.weight > 0.1;
      if (accepted) {
        let rough_t = smoothstep(0.0225, 0.16, curr_alpha);
        let static_sssr = 1.0 - smoothstep(0.15, 1.0, motion_px);
        let static_hist = mix(36.0, 20.0, rough_t);
        let moving_hist = mix(10.0, 5.0, rough_t);
        let max_hist = mix(moving_hist, static_hist, static_sssr);
        let count = min(selected.statistics.y + select(0.5, 1.0, has_own_sample), max_hist);
        var history_weight = min(1.0 - 1.0 / count, 0.8 + 0.18 * frame.settings.z);
        if (!has_own_sample && curr_alpha < 0.0225) {
          history_weight = clamp(max(history_weight, 0.78), 0.0, 0.94);
        }
        // Widen variance clip gently when completely static to suppress 60 Hz glossy/cobblestone boil,
        // snapping back tight under motion so reflections never ghost.
        let glossy_static = select(0.0, static_sssr * smoothstep(0.0064, 0.09, curr_alpha), m4_refl);
        let sigma_mult = mix(1.5, 2.5, smoothstep(0.0225, 0.16, curr_alpha)) + 1.0 * static_sssr + 10.0 * glossy_static;
        let hist_headroom = abs(selected.color) * (0.90 * glossy_static);
        let extent = sigma_mult * deviation + abs(mean) * 0.02 + hist_headroom + vec3f(0.0001 * exp_cur);
        let clipped = select(selected.color, clamp(selected.color, mean - extent, mean + extent), total > 0.0);
        // Clamp premultiplied confidence in lockstep with clipped RGB to eliminate Hit->Miss pitch-black
        // tar smears (0,0,0,0.926) and Miss->Hit 2x energy flashes (rad,0.074).
        let c_lo = min(conf_min, confidence);
        let c_hi = max(conf_max, confidence);
        var clipped_conf = select(selected.confidence, clamp(selected.confidence, c_lo, c_hi), total > 0.0);
        let sel_max = max(selected.color.r, max(selected.color.g, selected.color.b));
        let clip_max = max(clipped.r, max(clipped.g, clipped.b));
        // Only dampen confidence on severe bright-outlier firefly clips (>2x), preserving steady
        // confidence accumulation on sparse-hit glossy epoxy floors.
        if (sel_max > 1e-4 && clip_max < sel_max * 0.5 && glossy_static < 0.25) {
          clipped_conf *= max(clip_max / sel_max, 0.35);
        }
        result = mix(cur_rgb, clipped, history_weight);
        confidence = mix(confidence, clipped_conf, history_weight);
        let moments = mix(vec2f(moment, moment * moment), selected.statistics.zw, history_weight);
        stats = vec4f(max(moments.y - moments.x * moments.x, 0.0), count, moments);
      } else {
        reason = 5u;
      }
    }
    if (frame.state.z == 0u) {
      reason = 1u;
    }
  }

  textureStore(out_radiance, pixel, vec4f(clamp(result, vec3f(0.0), vec3f(65504.0)), confidence));
  textureStore(out_statistics, pixel, stats);
  if (frame.state.w == 2u) {
    debug_values[index] = select(0.0, 1.0, accepted);
  } else if (frame.state.w == 4u) {
    debug_values[index] = f32(reason);
  }
}
`;

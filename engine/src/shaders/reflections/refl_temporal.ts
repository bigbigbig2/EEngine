/**
 * Pass R2 (`Refl/Denoise`, Scope 185): Fused LDS Roughness-Guided Spatial Filter + Temporal Resolve.
 *
 * Replaces 4 separate full-res passes (`Refl/Denoise` + `Atrous 1/2/3`) + 3 secondary A-Trous passes
 * with ONE half-res (`960x540`) compute pass using a compact 10x10 LDS tile:
 *   - Smooth mirrors (`roughness < 0.08`): bypass spatial blur completely (razor-sharp reflections!),
 *     apply virtual reflection endpoint parallax reprojection + 3x3 neighborhood variance clip.
 *   - Glossy/rough surfaces (`roughness >= 0.08`): crisp 3x3 depth+normal+lobe edge-stopping spatial
 *     gather directly out of LDS (0 extra global reads) + surface temporal reprojection.
 *   - Writes `out_rad` (Rec.2020 * currentExposure), `out_stats` (packed u16 + primary meta ABI),
 *     `out_vmotion` (`rgba16float` virtual reflection motion for TAA), and lock-free 4-px packed
 *     `sky_frac` in `secondary_base` (exact `term_env_spec` vs `term_gi_spec` split).
 *
 * Storage buffer count: 6 (<= 8 WebGPU Core limit).
 */
import {
  REFL_PRIMARY_META_WGSL,
  REFL_SECONDARY_POOL_WGSL
} from "../../render/reflections/SssrAbi.js";
import { SSSR_FRAME_WGSL, SSSR_MATH_WGSL } from "./refl_common.js";
import { REFL_RAW_AUX_CODEC_WGSL } from "./refl_intersect.js";

export function reflUnifiedTemporalSpatialWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${REFL_PRIMARY_META_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_RAW_AUX_CODEC_WGSL}

// Group 0: Current raw trace + previous temporal history + G-Buffer geometry
@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var raw_rad: texture_2d<u32>;
@group(0) @binding(2) var raw_aux: texture_2d<u32>;
@group(0) @binding(3) var prev_rad: texture_2d<u32>;
@group(0) @binding(4) var final_depth: texture_depth_2d;
@group(0) @binding(5) var prev_depth: texture_depth_2d;
@group(0) @binding(6) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(7) var identity_tex: texture_2d<u32>;
@group(0) @binding(8) var prev_identity_tex: texture_2d<u32>;

// Group 1: Outputs & exposure (out_rad packs rgb9e5 + oct16 normal + reverseZ + packed alpha/age6/sub/lobe/valid
// so Pass 2B preloads 36 coalesced rgba32uint taps and Pass R2 reads prev_age with zero stats buffer fetches!).
@group(1) @binding(0) var out_rad: texture_storage_2d<rgba32uint, write>;
@group(1) @binding(1) var out_vmotion: texture_storage_2d<rgba16float, write>;
@group(1) @binding(2) var<storage, read_write> out_stats: array<u32>;
@group(1) @binding(3) var<storage, read> curr_exposure: array<f32>;
@group(1) @binding(4) var<storage, read> prev_exposure: array<f32>;
@group(1) @binding(5) var<storage, read_write> secondary_base: array<u32>;
@group(1) @binding(6) var<storage, read_write> debug_values: array<f32>;
@group(1) @binding(7) var capture_out: texture_storage_2d<r32uint, write>;
@group(1) @binding(8) var<storage, read> refl_tile_list: array<u32>;

// 12x12 LDS tile for zero-extra-fetch 3x3 / 13-tap roughness-adaptive spatial filter (2.31 KiB <= 4 KiB -> 100% TU117 occupancy).
var<workgroup> wg_rad: array<u32, 144>;
var<workgroup> wg_aux: array<u32, 144>;
var<workgroup> wg_z: array<f32, 144>;
var<workgroup> wg_n_oct: array<u32, 144>;
var<workgroup> wg_sky_u8: array<u32, 64>;
var<workgroup> wg_stat16: array<u32, 64>;
var<workgroup> wg_any_valid: atomic<u32>;

@compute @workgroup_size(8, 8)
fn refl_temporal_spatial(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32,
  @builtin(workgroup_id) wg_id: vec3u
) {
  let work_dims = frame.work.xy;
  let work_max = vec2i(work_dims) - vec2i(1);
  var tile_xy = wg_id.xy;
  var sparse_valid = true;
  if (frame.state.y != 0u) {
    if (wg_id.x < arrayLength(&refl_tile_list)) {
      let packed_t = refl_tile_list[wg_id.x];
      tile_xy = vec2u(packed_t & 0xffffu, packed_t >> 16u);
    } else {
      sparse_valid = false;
    }
  }
  let tile_origin = vec2i(tile_xy * 8u) - vec2i(2);

  if (lid == 0u) {
    atomicStore(&wg_any_valid, 0u);
  }
  workgroupBarrier();

  // Cooperative load of 12x12 work-grid neighborhood into LDS (144 slots by 64 threads).
  for (var slot = lid; slot < 144u; slot += 64u) {
    let sx = i32(slot % 12u);
    let sy = i32(slot / 12u);
    let c = vec2u(clamp(tile_origin + vec2i(sx, sy), vec2i(0), work_max));
    let aux = textureLoad(raw_aux, vec2i(c), 0).x;
    let rad_p = textureLoad(raw_rad, vec2i(c), 0).x;
    wg_rad[slot] = rad_p;
    wg_aux[slot] = aux;
    let slot_valid = refl_raw_aux_valid(aux) && (rad_p != REFL_RADIANCE_INVALID || refl_raw_aux_cb_skip(aux));
    if (slot_valid) {
      if (sx >= 2 && sx < 10 && sy >= 2 && sy < 10) {
        atomicStore(&wg_any_valid, 1u);
      }
      let fpx = refl_work_to_full_pixel(c, refl_raw_aux_sub(aux));
      wg_z[slot] = textureLoad(final_depth, vec2i(fpx), 0);
      wg_n_oct[slot] = textureLoad(gbuf_rt2, vec2i(fpx), 0).x;
    } else {
      wg_z[slot] = 0.0;
      wg_n_oct[slot] = 0u;
    }
  }
  let any_valid_tile = workgroupUniformLoad(&wg_any_valid) != 0u;

  let work_xy = tile_xy * 8u + local_id.xy;
  let in_bounds = sparse_valid && all(work_xy < work_dims);
  let rate_u = refl_work_rate();

  if (!any_valid_tile && frame.state.w == 0u && (frame.work.z & 0xd00u) == 0u) {
    if (in_bounds) {
      textureStore(out_rad, vec2i(work_xy), vec4u(REFL_RADIANCE_INVALID, 0u, 0u, 0u));
      let hdims = refl_half_dims();
      let h_xy = select(work_xy, work_xy >> vec2u(1u), rate_u == 1u);
      let is_half_owner = (rate_u >= 2u) || (((work_xy.x & 1u) == 0u) && ((work_xy.y & 1u) == 0u));
      if (is_half_owner && all(h_xy < hdims)) {
        textureStore(out_vmotion, vec2i(h_xy), vec4f(0.0));
      }
    }
    return;
  }

  let exp_cur = max(curr_exposure[0], 1.0e-20);
  let exp_prev = max(prev_exposure[0], 1.0e-20);
  let inv_exp_prev = 1.0 / exp_prev;

  let c_slot = (local_id.y + 2u) * 12u + (local_id.x + 2u);
  let c_rad_p = wg_rad[c_slot];
  let c_aux = wg_aux[c_slot];
  let c_cb_skip = refl_raw_aux_cb_skip(c_aux) && (c_rad_p == REFL_RADIANCE_INVALID);
  let c_valid = in_bounds && refl_raw_aux_valid(c_aux) && (c_rad_p != REFL_RADIANCE_INVALID || c_cb_skip);

  var sky_byte = 0u;
  var out_stat_val = 0u;

  if (in_bounds) {
    let w_idx = sssr_work_index(work_xy);
    let hdims = refl_half_dims();
    let h_xy = select(work_xy, work_xy >> vec2u(1u), rate_u == 1u);
    let is_half_owner = (rate_u >= 2u) || (((work_xy.x & 1u) == 0u) && ((work_xy.y & 1u) == 0u));

    if (!c_valid) {
      textureStore(out_rad, vec2i(work_xy), vec4u(REFL_RADIANCE_INVALID, 0u, 0u, 0u));
      if (is_half_owner && all(h_xy < hdims)) {
        textureStore(out_vmotion, vec2i(h_xy), vec4f(0.0));
      }
      if (frame.state.w != 0u && w_idx < arrayLength(&debug_values)) {
        debug_values[w_idx] = 0.0;
      }
    } else {
      let c_sub = refl_raw_aux_sub(c_aux);
      let c_lobe = refl_raw_aux_lobe(c_aux);
      let c_mirror = refl_raw_aux_is_mirror(c_aux);
      let c_partial=refl_raw_aux_partial(c_aux);
      var c_dist = refl_raw_aux_hit_dist(c_aux);
      var c_sky = refl_raw_aux_is_sky(c_aux);
      var c_sky_frac = refl_raw_aux_sky_frac(c_aux);
      let c_rough = refl_raw_aux_rough(c_aux);
      sky_byte = u32(round(clamp(c_sky_frac, 0.0, 1.0) * 255.0)) & 255u;

      var c_rgb = select(deferred_unpack_rgb9e5(c_rad_p), vec3f(0.0), c_cb_skip);
      let c_z = wg_z[c_slot];
      let c_n_oct = wg_n_oct[c_slot];
      let c_n = deferred_oct_decode(unpack2x16snorm(c_n_oct));

      // 1. LDS 3x3 / 13-tap diamond roughness-adaptive edge-stopping spatial filter (bypassed for mirrors!) + variance bounds.
      var m1 = select(c_rgb, vec3f(0.0), c_cb_skip);
      var m2 = select(c_rgb * c_rgb, vec3f(0.0), c_cb_skip);
      var m_cnt = select(1.0, 0.0, c_cb_skip);
      let do_spatial = !c_partial && !c_mirror && c_rough >= 0.08;
      let rad_lim = select(1, 2, do_spatial && c_rough >= 0.16);
      let k_rough_scale = smoothstep(0.06, 0.16, c_rough);
      let k_decay = select(0.48, 0.22, c_rough >= 0.18);
      let w_k1 = exp(-k_decay) * k_rough_scale;
      let w_k2 = exp(-2.0 * k_decay) * k_rough_scale;
      let w_k4 = exp(-4.0 * k_decay) * k_rough_scale;
      let karis_strength = select(0.0, smoothstep(0.10, 0.20, c_rough) * 0.45, do_spatial);
      let c_lum = sssr_luma(c_rgb, 1.0);
      let c_w0 = select(1.0 / (1.0 + c_lum * karis_strength), 0.0, c_cb_skip);
      var filt_sum = c_rgb * c_w0;
      var filt_sky_sum = c_sky_frac * c_w0;
      var filt_w = c_w0;
      var cb_dist_sum = 0.0;
      var cb_dist_w = 0.0;
      var cb_sky_cnt = 0.0;

      for (var oy = -rad_lim; oy <= rad_lim; oy++) {
        for (var ox = -rad_lim; ox <= rad_lim; ox++) {
          if (ox == 0 && oy == 0) {
            continue;
          }
          if (rad_lim == 2 && (abs(ox) + abs(oy)) > 2) {
            continue;
          }
          let ns = u32(i32(local_id.y) + 2 + oy) * 12u + u32(i32(local_id.x) + 2 + ox);
          let np = wg_rad[ns];
          let na = wg_aux[ns];
          if (np == REFL_RADIANCE_INVALID || !refl_raw_aux_valid(na) || c_partial || refl_raw_aux_partial(na) || refl_raw_aux_lobe(na) != c_lobe) {
            continue;
          }
          let nz = wg_z[ns];
          let rel_z = abs(nz - c_z) / max(max(nz, c_z), 1.0e-5);
          if (rel_z > 0.12) {
            continue;
          }
          let nd = dot(deferred_oct_decode(unpack2x16snorm(wg_n_oct[ns])), c_n);
          if (nd < 0.72) {
            continue;
          }
          let nrgb = deferred_unpack_rgb9e5(np);
          if (abs(ox) <= 1 && abs(oy) <= 1) {
            m1 += nrgb;
            m2 += nrgb * nrgb;
            m_cnt += 1.0;
            if (c_cb_skip && (abs(ox) + abs(oy) == 1)) {
              let cw = nd * nd;
              filt_sum += nrgb * cw;
              filt_sky_sum += refl_raw_aux_sky_frac(na) * cw;
              filt_w += cw;
              if (refl_raw_aux_is_sky(na)) {
                cb_sky_cnt += cw;
              } else {
                cb_dist_sum += refl_raw_aux_hit_dist(na) * cw;
                cb_dist_w += cw;
              }
            }
          }

          if (do_spatial) {
            let nr = refl_raw_aux_rough(na);
            let w_r = 1.0 / (1.0 + abs(nr - c_rough) * 10.0);
            let w_z = 1.0 / (1.0 + rel_z * 40.0);
            let w_n = nd * nd * nd * nd;
            let d2_i = ox * ox + oy * oy;
            let w_k = select(select(w_k4, w_k2, d2_i == 2), w_k1, d2_i == 1);
            let w_karis = 1.0 / (1.0 + sssr_luma(nrgb, 1.0) * karis_strength);
            let w = w_k * w_r * w_z * w_n * w_karis;
            filt_sum += nrgb * w;
            filt_sky_sum += refl_raw_aux_sky_frac(na) * w;
            filt_w += w;
          }
        }
      }

      if (c_cb_skip) {
        if (filt_w > 1.0e-4) {
          c_rgb = filt_sum / filt_w;
          c_sky_frac = filt_sky_sum / filt_w;
          c_sky = cb_sky_cnt > cb_dist_w;
          c_dist = select(-1.0, cb_dist_sum / max(cb_dist_w, 1.0e-4), !c_sky && cb_dist_w > 1.0e-4);
        } else if (m_cnt > 0.0) {
          c_rgb = m1 / m_cnt;
        }
      }
      let cur_filtered = select(filt_sum / max(filt_w, 1.0e-5), c_rgb, c_cb_skip);
      let cur_sky_filtered = select(filt_sky_sum / max(filt_w, 1.0e-5), c_sky_frac, c_cb_skip);
      sky_byte = u32(round(clamp(cur_sky_filtered, 0.0, 1.0) * 255.0)) & 255u;
      let mean = select(cur_filtered, m1 / max(m_cnt, 1.0), m_cnt > 0.0);
      let std_dev = select(vec3f(0.0), sqrt(max(m2 / max(m_cnt, 1.0) - mean * mean, vec3f(0.0))), m_cnt > 1.0);

      // 2. Compute surface + virtual reflection parallax reprojection UV.
      let full_px = refl_work_to_full_pixel(work_xy, c_sub);
      let uv = sssr_uv(vec2i(full_px));
      let world_pos = sssr_unproject(vec3f(uv, c_z), frame.inv_view_projection);
      let cam_pos = frame.inv_view[3].xyz;
      let cam_to_surf = world_pos - cam_pos;
      let d_surf = max(length(cam_to_surf), 1.0e-4);

      let prev_surf = sssr_project(world_pos, frame.previous_view_projection);
      let surf_mv = uv - prev_surf.xy;

      var reproj_uv = prev_surf.xy;
      var virt_mv = surf_mv;
      var use_virtual = false;
      if (c_rough < 0.12 && c_dist > 0.04 && !c_sky) {
        let p_virt = cam_pos + cam_to_surf * ((d_surf + c_dist) / d_surf);
        let prev_virt = sssr_project(p_virt, frame.previous_view_projection);
        if (prev_virt.z > 0.0 && sssr_inside(prev_virt.xy)) {
          virt_mv = uv - prev_virt.xy;
          reproj_uv = prev_virt.xy;
          use_virtual = true;
        }
      } else if (c_rough < 0.12 && c_sky) {
        let p_sky = cam_pos + cam_to_surf * (512.0 / d_surf);
        let prev_sky = sssr_project(p_sky, frame.previous_view_projection);
        if (prev_sky.z > 0.0 && sssr_inside(prev_sky.xy)) {
          virt_mv = uv - prev_sky.xy;
          reproj_uv = prev_sky.xy;
          use_virtual = true;
        }
      }

      // 3. Validate temporal history via 2x2 depth+normal+lobe-gated bilinear lookup at reproj_uv
      // (prevents foreground stepping-stone LED bleed on virtual parallax & eliminates half-res stair-stepping).
      var resolved = cur_filtered;
      var out_age = 1.0;
      var out_var = dot(std_dev, vec3f(0.299, 0.587, 0.114));
      var accepted = false;
      var reason = 1u;
      var mirror_disagree = 0.0;

      if (!c_partial && frame.state.z != 0u && sssr_inside(reproj_uv) && prev_surf.z > 0.0) {
        let prev_surf_px = sssr_clamp(vec2i(prev_surf.xy * vec2f(frame.dimensions.xy)));
        let curr_id = textureLoad(identity_tex, vec2i(full_px), 0).x;
        let prev_id = textureLoad(prev_identity_tex, prev_surf_px, 0).x;
        let pz = textureLoad(prev_depth, prev_surf_px, 0);
        let rel_pz = abs(pz - prev_surf.z) / max(max(pz, prev_surf.z), 1.0e-5);
        let id_ok = (curr_id == prev_id) && (curr_id != 0u);
        let z_ok = (pz > 0.0) && (rel_pz < 0.08);

        if (id_ok && z_ok) {
          // Exact subpixel-aligned work-grid anchor: for rate=2, sub=0 lives at work_xy + (0.25, 0.25)
          // so static pixels hit fr == (0, 0) with 1 prev_rad tap (4x less DRAM) and zero 0.25-px drift!
          let sub_px_off = select(vec2f(0.0), vec2f(f32(c_sub & 1u), f32((c_sub >> 1u) & 1u)), rate_u == 2u);
          let sub_off = (sub_px_off + vec2f(0.5)) * (vec2f(work_dims) / max(vec2f(frame.dimensions.xy), vec2f(1.0)));
          let f_w = reproj_uv * vec2f(work_dims) - sub_off;
          let p00 = vec2i(floor(f_w));
          let fr = clamp(f_w - vec2f(p00), vec2f(0.0), vec2f(1.0));
          let z_tol_tap = select(0.12, 0.30, use_virtual);
          let n_min_tap = select(0.75, 0.88, use_virtual);

          var prev_acc = vec3f(0.0);
          var prev_age_acc = 0.0;
          var prev_w_sum = 0.0;
          for (var ty = 0; ty <= 1; ty++) {
            for (var tx = 0; tx <= 1; tx++) {
              let bw = select(1.0 - fr.x, fr.x, tx != 0) * select(1.0 - fr.y, fr.y, ty != 0);
              if (bw < 1.0e-4) {
                continue;
              }
              let tc = clamp(p00 + vec2i(tx, ty), vec2i(0), work_max);
              let pr = textureLoad(prev_rad, tc, 0);
              if (pr.x == REFL_RADIANCE_INVALID || (pr.w & 1u) == 0u || (pr.w&2u)!=0u || ((pr.w >> 2u) & 3u) != c_lobe) {
                continue;
              }
              let pn = deferred_oct_decode(unpack2x16snorm(pr.y));
              if (dot(pn, c_n) < n_min_tap) {
                continue;
              }
              let tap_z = bitcast<f32>(pr.z);
              let rel_tz = abs(tap_z - prev_surf.z) / max(max(tap_z, prev_surf.z), 1.0e-5);
              if (!(tap_z > 0.0) || rel_tz > z_tol_tap) {
                continue;
              }
              prev_acc += deferred_unpack_rgb9e5(pr.x) * bw;
              prev_age_acc += f32((pr.w >> 6u) & 63u) * bw;
              prev_w_sum += bw;
            }
          }

          if (prev_w_sum > 1.0e-4) {
            let inv_pw = 1.0 / prev_w_sum;
            let prev_rgb_unexp = (prev_acc * inv_pw) * inv_exp_prev;
            let prev_age = prev_age_acc * inv_pw;
            let mv_px = length((uv - reproj_uv) * vec2f(work_dims));
            let is_moving = smoothstep(0.15, 1.5, mv_px);

            if (c_cb_skip) {
              // Checkerboard-skipped static mirror pixel: exact 1-frame-ago reprojection at 0 blur on static,
              // smoothly variance-bounded against horizontal traced neighbors during camera parallax!
              let cb_gamma = mix(3.25, 1.45, is_moving);
              let cb_lo = max(mean - std_dev * cb_gamma, vec3f(0.0));
              let cb_hi = mean + std_dev * cb_gamma;
              let prev_cb = select(clamp(prev_rgb_unexp, cb_lo, cb_hi), prev_rgb_unexp, mv_px < 0.15);
              out_age = max(prev_age, 1.0);
              resolved = mix(cur_filtered, prev_cb, mix(0.96, 0.84, is_moving));
              accepted = true;
              reason = select(6u, 7u, use_virtual);
            } else {
              // Detect moving reflected objects on static/moving mirror surfaces (e.g. rotating armillary rings)
              // and flush stale reflection history immediately so mirrors never leave double-image ghost trails!
              if (c_mirror) {
                let p_lum = sssr_luma(prev_rgb_unexp, 1.0);
                let c_lum_f = sssr_luma(cur_filtered, 1.0);
                let s_lum = sssr_luma(std_dev, 1.0);
                let d_lum = abs(p_lum - c_lum_f);
                let rel_jump = d_lum / max(max(p_lum, c_lum_f) + 0.08, 0.08);
                if (d_lum > s_lum * 1.35 + 0.025) {
                  mirror_disagree = smoothstep(0.28, 0.65, rel_jump);
                }
              }

              // Tighter variance box for mirrors & during motion -> crisp motion, zero ghosting.
              let gamma = mix(
                mix(0.95, 2.35, smoothstep(0.02, 0.25, c_rough)),
                mix(0.75, 1.55, smoothstep(0.02, 0.25, c_rough)),
                is_moving
              );
              let clamp_lo = max(mean - std_dev * gamma, vec3f(0.0));
              let clamp_hi = mean + std_dev * gamma;
              let prev_clamped = clamp(prev_rgb_unexp, clamp_lo, clamp_hi);

              let max_age = mix(
                mix(14.0, 32.0, smoothstep(0.02, 0.25, c_rough)),
                mix(3.0, 8.0, smoothstep(0.02, 0.25, c_rough)),
                is_moving
              );
              out_age = min(prev_age + 1.0, max_age);
              let max_w = mix(0.88 + 0.08 * frame.settings.z, mix(0.55, 0.78, smoothstep(0.04, 0.20, c_rough)), is_moving);
              var hist_w = min(1.0 - 1.0 / max(out_age, 1.0), max_w);
              hist_w *= (1.0 - mirror_disagree * 0.92);
              out_age = mix(out_age, 1.0, mirror_disagree);
              resolved = mix(cur_filtered, prev_clamped, hist_w);
              accepted = true;
              reason = select(6u, 7u, use_virtual);
            }
          }
        } else {
          reason = 2u;
        }
      }

      // 4. Re-apply current preExposure once on output & pack (rgb9e5, oct16_n, reverse_z, packed(alpha,age6,sub,lobe,valid)).
      let exposed_out = max(resolved * exp_cur, vec3f(0.0));
      let dither = refl_hash_u01(work_xy, frame.state.x);
      let packed_out = refl_pack_rad_u32_dither(exposed_out, true, dither);
      let alpha_hi = pack2x16float(vec2f(0.0, c_rough * c_rough)) & 0xffff0000u;
      let age6 = u32(round(clamp(out_age, 0.0, 63.0))) & 63u;
      let guide_flags = alpha_hi | (age6 << 6u) | ((c_sub & 3u) << 4u) | ((c_lobe & 3u) << 2u) | 1u | select(0u,2u,c_partial);
      textureStore(out_rad, vec2i(work_xy), vec4u(packed_out, c_n_oct, bitcast<u32>(c_z), guide_flags));

      if ((frame.work.z & 0x800u) != 0u) {
        let luma = sssr_luma(exposed_out, exp_cur);
        let m1_norm = luma / (1.0 + luma);
        out_stat_val = refl_pack_stat16(out_var * out_var, out_age, m1_norm);
      }

      if (is_half_owner && all(h_xy < hdims)) {
        let dominance = select(0.0, 0.98, c_mirror && use_virtual && !c_partial);
        let react = select(max(select(0.0, 0.35, !accepted), mirror_disagree*0.78),1.0,c_partial);
        textureStore(out_vmotion, vec2i(h_xy), vec4f(virt_mv, dominance, react));
      }

      if (frame.state.w != 0u && w_idx < arrayLength(&debug_values)) {
        if (frame.state.w == 1u) {
          debug_values[w_idx] = 1.0;
        } else if (frame.state.w == 2u) {
          debug_values[w_idx] = select(0.0, 1.0, accepted);
        } else if (frame.state.w == 3u) {
          debug_values[w_idx] = select(2.0, 4.0, c_lobe == 1u);
        } else if (frame.state.w == 4u) {
          debug_values[w_idx] = f32(reason);
        } else if (frame.state.w == 5u) {
          debug_values[w_idx] = c_dist;
        }
      }
      if ((frame.work.z & 0x100u) != 0u) {
        let raw_exposed = refl_pack_rad_u32(c_rgb * exp_cur, true);
        let cap_val = select(packed_out, raw_exposed, (frame.work.z & 0x200u) != 0u);
        textureStore(capture_out, vec2i(work_xy), vec4u(cap_val, 0u, 0u, 0u));
      }
    }
  }

  // 5. Capture/debug-only LDS pack of sky_frac (0x400u: LightingTermsCapture) & u16 statistics (0x800u: SssrDebug).
  // Completely skipped on 100% of production frames (drops 2nd workgroupBarrier + ~3.6 MB/frame DRAM writes!).
  if ((frame.work.z & 0xc00u) != 0u) {
    wg_sky_u8[lid] = sky_byte;
    wg_stat16[lid] = out_stat_val;
    workgroupBarrier();

    if ((frame.work.z & 0x400u) != 0u && in_bounds && (local_id.x & 3u) == 0u) {
      let base_l = local_id.y * 8u + local_id.x;
      let packed_sky =
        (wg_sky_u8[base_l] & 0xffu) |
        ((wg_sky_u8[base_l + 1u] & 0xffu) << 8u) |
        ((wg_sky_u8[base_l + 2u] & 0xffu) << 16u) |
        ((wg_sky_u8[base_l + 3u] & 0xffu) << 24u);
      let sky_off = refl_secondary_sky_offset_words();
      let sky_row = (secondary_base[0] + 3u) >> 2u;
      let dst_w = sky_off + work_xy.y * sky_row + (work_xy.x >> 2u);
      if (dst_w < arrayLength(&secondary_base)) {
        secondary_base[dst_w] = packed_sky;
      }
    }

    if ((frame.work.z & 0x800u) != 0u && in_bounds && (local_id.x & 1u) == 0u) {
      let hdims = refl_half_dims();
      let is_row_owner = (rate_u >= 2u) || ((local_id.y & 1u) == 0u);
      if (is_row_owner) {
        let h_xy = select(work_xy, work_xy >> vec2u(1u), rate_u == 1u);
        if (all(h_xy < hdims)) {
          let base_l = local_id.y * 8u + local_id.x;
          let lo16 = wg_stat16[base_l] & 0xffffu;
          let hi16 = select(0u, wg_stat16[base_l + 1u] & 0xffffu, (work_xy.x + 1u) < work_dims.x);
          let rw = (hdims.x + 1u) >> 1u;
          let st_w = h_xy.y * rw + (h_xy.x >> 1u);
          if (st_w < arrayLength(&out_stats)) {
            out_stats[st_w] = lo16 | (hi16 << 16u);
          }
        }
      }
    }
  }
}
`;
}

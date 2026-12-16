import { FOG_TYPES_AND_SAMPLING_WGSL } from "../fog.js";
import { CLOSURE_PIXEL_FLAG_SLAB2, SPARSE_CLOSURE_POOL_READ_WGSL } from "../../gpu/SparseTileClosurePoolAbi.js";
import { OPAQUE_DEFERRED_FLAG_COAT } from "../deferred_surface_read.js";
import {
  REFL_HIT_KIND,
  REFL_HIT_LIGHT_MAX_HITS,
  SSSR_INDIRECT_LAYOUT_WGSL
} from "../../render/reflections/SssrAbi.js";
import {
  REFL_OCT8_CODEC_WGSL,
  SSSR_COLOR_WGSL,
  SSSR_FRAME_WGSL,
  SSSR_MATH_WGSL,
  SSSR_VNDF_WGSL
} from "./sssr_common.js";
import {
  REFL_CWBVH_SHADED_WGSL,
  reflCwbvhDirectEvalWgsl,
  reflCwbvhDirectShadowWgsl,
  reflCwbvhResolveAttrsWgsl
} from "./refl_hit_light.js";
import { GI_WORLD_TRACE_KIND, GI_WORLD_TRACE_WGSL } from "../gi/gi_world_trace.js";
import { GI_SURFACE_CACHE_LOOKUP_WGSL } from "../gi/gi_surface_cache.js";
import { giWorldEnvironmentWgsl } from "../gi/gi_world_environment.js";
import {
  GI_CWBVH8_MASK_ALPHA_OMM,
  GI_CWBVH8_MASK_OPAQUE,
  giCwbvh8RefractTraceInlineWgsl
} from "../gi/gi_cwbvh8.js";

export {
  SSSR_VNDF_WGSL,
  REFL_CWBVH_SHADED_WGSL,
  reflCwbvhResolveAttrsWgsl,
  reflCwbvhDirectEvalWgsl,
  reflCwbvhDirectShadowWgsl
};

/**
 * Shared ray-queue layout helper inside unified `ray_queue_buf: array<u32>`:
 *   - `[0 .. cap-1]`           : `sorted_rays` (`work_idx | (is_secondary << 31u)`)
 *   - `[cap .. 3*cap-1]`       : `hit_records` (`vec2u` = 2 u32/ray at `cap + ray_idx * 2u`)
 *   - `[3*cap .. 4*cap-1]`     : `world_miss_queue` (front = sharp CWBVH-8 misses, back = mid-rough SDF misses)
 */
const REFL_QUEUE_LAYOUT_WGSL = /* wgsl */ `
const REFL_HIT_MISS_OCT: u32 = ${REFL_HIT_KIND.missOct}u;
const REFL_HIT_SCREEN: u32 = ${REFL_HIT_KIND.screenHiz}u;
const REFL_HIT_CWBVH8: u32 = ${REFL_HIT_KIND.cwbvh8Tri}u;
const REFL_HIT_SDF: u32 = ${REFL_HIT_KIND.worldSdf}u;
const REFL_HIT_SKY: u32 = ${REFL_HIT_KIND.skyEscape}u;
const REFL_SECONDARY_BIT: u32 = 0x80000000u;
const REFL_WORLD_QUEUED_BIT: u32 = 8u;

fn refl_hit_word_offset(ray_idx: u32) -> u32 {
  return frame.capacity.w + ray_idx * 2u;
}

fn refl_world_miss_offset(slot: u32) -> u32 {
  return frame.capacity.w * 3u + slot;
}

fn refl_secondary_pool_word(
  work_xy: vec2u,
  tiles_x: u32,
  work_h: u32,
  max_sec: u32,
  slot: u32
) -> u32 {
  if (work_h == 0u || max_sec == 0u || slot >= max_sec) {
    return 0u;
  }
  let tiles_y = (work_h + 7u) >> 3u;
  let tiles_total = tiles_x * tiles_y;
  let local_idx = (work_xy.y & 7u) * 8u + (work_xy.x & 7u);
  return 4u + tiles_total + slot * 128u + local_idx * 2u;
}
`;

/**
 * Scope 388 Dispatch 1 (`Refl/ClassifyBinHist`):
 *   - Reads Split-MRT (`RT1/RT2` + `SparseTileClosurePool`) + `final_depth` + `UnifiedDepthPyramid`.
 *   - Split-Regime Dual-Lobe Clearcoat routing:
 *       * Regime 1 (`r_c < 0.22 && r_b' >= 0.22`): 100% primary ray dedicated to sharp coat; broad base
 *         deterministically consumes Pillar 2 decoupled `octFiltered + Bitmask-GGX SO` in Pass 2B.
 *       * Regime 2 (`r_c < 0.22 && r_b' < 0.22`, <=5% dual-sharp metal/lacquer): allocates a sparse tile
 *         slot in `secondary_base` so base `(n_b, r_b')` traces independently through the same pipeline.
 *   - Computes 2x2 intra-quad normal curvature `kappa` in LDS (0 extra texture loads) for R9 Fermat Jacobian.
 *   - Generates Dupuy 2023 Spherical-Cap GGX VNDF ray once, quantizes to 64-Bin `(rough, depth, 16-octant)`,
 *     accumulates workgroup 256 B LDS histogram, and writes `work_surface` + `refl_denoise_aux`.
 */
export function reflClassifyBinHistWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_VNDF_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(2) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(3) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(4) var final_depth: texture_depth_2d;
@group(0) @binding(5) var depth_hierarchy: texture_2d<f32>;
@group(0) @binding(6) var work_identity: texture_2d<u32>;
@group(0) @binding(7) var<storage, read> noise_tables: array<u32>;

@group(1) @binding(0) var<storage, read_write> work_surface_out: array<SssrWorkSurface>;
@group(1) @binding(1) var<storage, read_write> active_tiles_out: array<u32>;
@group(1) @binding(2) var<storage, read_write> refl_denoise_aux: array<vec2u>;
@group(1) @binding(3) var<storage, read_write> counts: array<atomic<u32>>;
@group(1) @binding(4) var raw_out: texture_storage_2d<rgba16float, write>;
@group(1) @binding(5) var virtual_motion_clear: texture_storage_2d<rgba16float, write>;
@group(1) @binding(6) var history_rad_clear: texture_storage_2d<rgba16float, write>;
@group(1) @binding(7) var history_stat_clear: texture_storage_2d<rgba8unorm, write>;
@group(1) @binding(8) var<storage, read_write> secondary_base: array<u32>;
@group(1) @binding(9) var<storage, read_write> debug_values: array<f32>;

var<workgroup> wg_tile_active: atomic<u32>;
var<workgroup> wg_tile_dual_sharp: atomic<u32>;
var<workgroup> wg_sec_slot: u32;
var<workgroup> wg_clear_vmotion: u32;
var<workgroup> wg_bin_hist: array<atomic<u32>, 64>; // 256 B LDS single-pass 64-bin histogram
var<workgroup> wg_pos_v: array<vec4f, 64>;          // 1,024 B LDS: xyz = world_pos, w = valid (0/1)
var<workgroup> wg_norm_z: array<vec4f, 64>;         // 1,024 B LDS: xyz = normal, w = view_depth

struct SssrCandidate {
  normal: vec3f,
  base_normal: vec3f,
  alpha: f32,
  base_alpha_prime: f32,
  z: f32,
  lobe: u32,
  motion_valid: bool,
  eligible: bool,
  dual_sharp: bool,
}

fn sssr_blue_noise(pixel: vec2u, phase: u32) -> vec2f {
  let p = pixel & vec2u(127u);
  let index = (p.x + p.y * 128u) * 8u;
  // 2D Roberts R2 low-discrepancy sequence (plastic constant phi2 = 1.3247179572) shifted by
  // per-pixel spatial blue noise (Cranley-Patterson rotation). Adding a 1D scalar to both
  // coordinates locks (u1, u2) onto a 1D diagonal line u2 - u1 = const and starves 2D GGX VNDF.
  let t = f32(phase & 255u);
  let shift = vec2f(0.7548776662, 0.5698402910) * t;
  let a = (f32(noise_tables[0] ^ noise_tables[65536u + index]) + 0.5) * (1.0 / 256.0);
  let b = (f32(noise_tables[1] ^ noise_tables[65537u + index]) + 0.5) * (1.0 / 256.0);
  return fract(vec2f(a, b) + shift);
}

fn sssr_read_mrt_candidate(pixel: vec2u) -> SssrCandidate {
  var c: SssrCandidate;
  let max_alpha = frame.settings.x;
  let allow_coat = frame.physical.y > 0.5;
  var base_r = 1.0;
  var base_alpha = 1.0;
  if (!allow_coat) {
    base_r = deferred_decode_roughness(textureLoad(gbuf_rt1, vec2i(pixel), 0).a);
    base_alpha = base_r * base_r;
    if (!(base_alpha < max_alpha)) {
      return c;
    }
  }
  let z = textureLoad(final_depth, vec2i(pixel), 0);
  if (!(z > 0.0 && z <= 1.0)) {
    return c;
  }
  let rt2 = textureLoad(gbuf_rt2, vec2i(pixel), 0).xy;
  if (!deferred_is_valid_pixel(rt2.y, frame.dimensions.w)) {
    return c;
  }
  let has_coat_flag = allow_coat && (rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
  if (allow_coat && !has_coat_flag) {
    base_r = deferred_decode_roughness(textureLoad(gbuf_rt1, vec2i(pixel), 0).a);
    base_alpha = base_r * base_r;
    if (!(base_alpha < max_alpha)) {
      return c;
    }
  }
  let id = textureLoad(work_identity, vec2i(pixel), 0).x;
  if (id >= 0xfffffffdu) {
    return c;
  }
  let motion_valid = (rt2.y & 8u) != 0u;
  let base_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
  if (has_coat_flag && closure_pool_active()) {
    let s1 = closure_pool_load_slab1(pixel);
    let coat_w = closure_slab1_coat_weight(s1);
    // RT1.a already stores OpenPBR coat-broadened base roughness r_b' = (r_b^4 + 2 * coat_w * r_c^4)^(1/4)
    // written once in NativeSurface / PacketVisibility (zero duplicate broadening).
    base_r = deferred_decode_roughness(textureLoad(gbuf_rt1, vec2i(pixel), 0).a);
    base_alpha = base_r * base_r;
    if (coat_w > 0.02) {
      let coat_r = closure_slab1_coat_roughness(s1);
      let coat_alpha = coat_r * coat_r;
      if (coat_alpha < max_alpha) {
        c.normal = closure_slab1_coat_normal(s1, base_n);
        c.base_normal = base_n;
        c.alpha = coat_alpha;
        c.base_alpha_prime = base_alpha;
        c.lobe = 1u;
        c.motion_valid = motion_valid;
        c.eligible = true;
        c.z = z;
        // Split-Regime Dual-Lobe Clearcoat: only dual-sharp (r_c < 0.22 && r_b' < 0.22)
        // claims a sparse tile secondary trace slot; broad base (r_b' >= 0.22) reads decoupled octFiltered!
        c.dual_sharp = (coat_r < 0.22) && (base_r < 0.22) && (base_alpha < max_alpha);
        return c;
      }
    }
  }
  if (base_alpha < max_alpha) {
    c.normal = base_n;
    c.base_normal = base_n;
    c.alpha = base_alpha;
    c.base_alpha_prime = base_alpha;
    c.lobe = 0u;
    c.motion_valid = motion_valid;
    c.eligible = true;
    c.z = z;
  }
  return c;
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  atomicStore(&wg_bin_hist[lane], 0u);
  wg_pos_v[lane] = vec4f(0.0);
  wg_norm_z[lane] = vec4f(0.0);
  if (lane == 0u) {
    atomicStore(&wg_tile_active, 0u);
    atomicStore(&wg_tile_dual_sharp, 0u);
    wg_sec_slot = 0xffffffffu;
    wg_clear_vmotion = 0u;
  }
  workgroupBarrier();

  let work_xy = group.xy * 8u + local_id.xy;
  let in_bounds = all(work_xy < frame.work.xy);
  let checkerboard = (frame.work.w & 2u) != 0u;
  let scale = frame.work.z;
  let curr_tag = (frame.work.w >> 8u) & 0xfffu;
  let force_clear = (frame.work.w & 4u) != 0u;
  let m4_refl = (frame.work.w & 8u) == 0u;

  var chosen_pixel = vec2u(0u);
  var chosen: SssrCandidate;
  var work_idx = 0u;
  var traced = false;
  var world_pos = vec3f(0.0);
  var view_origin = vec3f(0.0);
  var view_depth = 0.0;

  if (in_bounds) {
    let base_px = work_xy * scale;
    chosen_pixel = min(base_px, frame.dimensions.xy - vec2u(1u));
    work_idx = sssr_work_index(work_xy);

    let want_trace_slot = !checkerboard || (((work_xy.x ^ work_xy.y ^ frame.state.x) & 1u) == 0u);
    var skip_sky = false;
    var hzb_flat = scale == 1u;
    var flat_block = scale == 1u || (!m4_refl && !want_trace_slot);
    if (scale == 2u) {
      let hzb_dims = textureDimensions(depth_hierarchy, 0);
      if (all(work_xy < hzb_dims)) {
        let hzb = textureLoad(depth_hierarchy, vec2i(work_xy), 0).xy;
        if (!(hzb.y > 0.0)) {
          skip_sky = true;
        } else if (hzb.x > 0.0 && (hzb.y - hzb.x) <= hzb.y * 0.015) {
          hzb_flat = true;
          flat_block = true;
        }
      }
    }

    if (!skip_sky) {
      if (flat_block) {
        // 2x2 temporal sub-pixel anchor on flat half-res mirrors (when history is active) gives TAA full
        // 2x2 edge supersampling instead of locking to top-left base_px (removes r=0.05 stair-stepped jambs).
        if (scale == 2u && hzb_flat && m4_refl && frame.state.z != 0u) {
          let jitter_off = vec2u(frame.state.x & 1u, (frame.state.x >> 1u) & 1u);
          chosen_pixel = min(base_px + jitter_off, frame.dimensions.xy - vec2u(1u));
        }
        chosen = sssr_read_mrt_candidate(chosen_pixel);
      }
      if (!flat_block || (m4_refl && scale == 2u && !chosen.eligible)) {
        var best_z = -1.0;
        var best_alpha = 1e9;
        for (var oy = 0u; oy < 2u; oy++) {
          for (var ox = 0u; ox < 2u; ox++) {
            let px = base_px + vec2u(ox, oy);
            if (all(px < frame.dimensions.xy)) {
              let c = sssr_read_mrt_candidate(px);
              if (c.eligible && (c.z > best_z + 1e-5 || (abs(c.z - best_z) <= 1e-5 && c.alpha < best_alpha))) {
                best_z = c.z;
                best_alpha = c.alpha;
                chosen = c;
                chosen_pixel = px;
              }
            }
          }
        }
      }
    }

    // Full half-res trace across the entire CWBVH-8 glossy metal band (r < 0.30 -> alpha < 0.09)
    // eliminates 1/8-res checkerboard holes and double-blur smearing on curved metallic & brushed-aniso reflectors.
    let force_full_trace = m4_refl && (chosen.alpha < 0.09 || !hzb_flat);
    traced = chosen.eligible && (want_trace_slot || force_full_trace);
    if (chosen.eligible) {
      let uv = sssr_uv(vec2i(chosen_pixel));
      view_origin = sssr_unproject(vec3f(uv, chosen.z), frame.inv_projection);
      world_pos = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
      view_depth = abs(view_origin.z);
      wg_pos_v[lane] = vec4f(world_pos, 1.0);
      wg_norm_z[lane] = vec4f(chosen.normal, view_depth);
      atomicOr(&wg_tile_active, 1u);
      if (chosen.dual_sharp && traced) {
        atomicOr(&wg_tile_dual_sharp, 1u);
      }
      let packed_n = pack2x16snorm(deferred_oct_encode(chosen.normal));
      let packed_m = sssr_pack_work_meta_tagged(chosen.alpha, chosen.lobe, chosen.motion_valid, true, traced, curr_tag);
      work_surface_out[work_idx] = SssrWorkSurface(
        chosen_pixel.y * frame.dimensions.x + chosen_pixel.x,
        chosen.z,
        packed_n,
        packed_m
      );
      if (!traced) {
        textureStore(raw_out, vec2i(work_xy), vec4f(0.0));
      }
    } else if (force_clear) {
      work_surface_out[work_idx].packed_meta = 0u;
      refl_denoise_aux[work_idx] = vec2u(0u, 0u);
      textureStore(raw_out, vec2i(work_xy), vec4f(0.0));
      textureStore(virtual_motion_clear, vec2i(work_xy), vec4f(0.0));
      textureStore(history_rad_clear, vec2i(work_xy), vec4f(0.0));
      textureStore(history_stat_clear, vec2i(work_xy), vec4f(0.0));
      if (frame.state.w == 3u) {
        debug_values[work_idx] = 1.0;
      }
    }
  }

  workgroupBarrier();

  // Compute 2x2 intra-quad signed principal curvature kappa = (dn . dp) / |dp|^2 in LDS (0 extra texture loads)
  // and evaluate Dupuy 2023 Spherical-Cap VNDF + 64-Bin direction-roughness-depth key.
  let tile_idx = group.y * frame.capacity.x + group.x;
  let tiles_x = secondary_base[2];
  let tiles_y = (secondary_base[1] + 7u) >> 3u;
  let tiles_total = tiles_x * tiles_y;
  let max_sec = secondary_base[3];
  if (lane == 0u) {
    let tile_active = atomicLoad(&wg_tile_active) != 0u;
    if (tile_idx < tiles_total) {
      let prev_slot = secondary_base[4u + tile_idx];
      if (tile_active) {
        // Active tiles without a claimed secondary slot store 0x7fffffffu (>= max_sec for all readers,
        // distinct from inactive sentinel 0xffffffffu so active->inactive transitions clear virtual_motion once).
        var sec_slot = 0x7fffffffu;
        if (atomicLoad(&wg_tile_dual_sharp) != 0u) {
          let claimed = atomicAdd(&counts[3], 1u);
          if (claimed < max_sec) {
            sec_slot = claimed;
          }
        }
        secondary_base[4u + tile_idx] = sec_slot;
        wg_sec_slot = sec_slot;
        wg_clear_vmotion = 0u;
      } else {
        let was_active = prev_slot != 0xffffffffu;
        if (was_active) {
          secondary_base[4u + tile_idx] = 0xffffffffu;
        }
        wg_sec_slot = 0xffffffffu;
        wg_clear_vmotion = select(0u, 1u, was_active);
      }
    } else {
      wg_sec_slot = 0xffffffffu;
      wg_clear_vmotion = 0u;
    }
  }
  workgroupBarrier();

  let tile_sec_slot = wg_sec_slot;
  if (in_bounds && !chosen.eligible && !force_clear) {
    if (wg_clear_vmotion != 0u) {
      textureStore(virtual_motion_clear, vec2i(work_xy), vec4f(0.0));
    } else if (tile_sec_slot != 0xffffffffu) {
      // Active mixed tile: explicitly clear ineligible aux so previous frame's f16 store_dist
      // bits [6]/[7] can never trigger ghost ray scatter in BinScatter.
      refl_denoise_aux[work_idx] = vec2u(0u, 0u);
    }
  }

  if (in_bounds && chosen.eligible) {
    var kappa_sum = 0.0;
    var kappa_w = 0.0;
    let max_dp = max(0.35, view_depth * 0.08);
    let max_dp2 = max_dp * max_dp;
    let nbr_x = lane ^ 1u;
    let nbr_y = lane ^ 8u;
    for (var axis = 0u; axis < 2u; axis++) {
      let nl = select(nbr_y, nbr_x, axis == 0u);
      let np = wg_pos_v[nl];
      if (np.w > 0.5) {
        let nn = wg_norm_z[nl];
        let dp = np.xyz - world_pos;
        let dp2 = dot(dp, dp);
        let nd = dot(nn.xyz, chosen.normal);
        if (dp2 > 1.0e-7 && dp2 < max_dp2 && nd > 0.70) {
          let dn = nn.xyz - chosen.normal;
          // Convex sphere (R > 0): n points outward, dn . dp = |dp|^2 / R > 0 -> kappa = +1/R.
          let k_axis = clamp(dot(dn, dp) / dp2, -20.0, 20.0);
          kappa_sum += k_axis;
          kappa_w += 1.0;
        }
      }
    }
    let kappa = select(0.0, kappa_sum / kappa_w, kappa_w > 0.0);
    let kappa_f16 = pack2x16float(vec2f(kappa, 0.0)) & 0xffffu;

    if (traced) {
      let view_normal = sssr_normalize((frame.view * vec4f(chosen.normal, 0.0)).xyz);
      let rnd = sssr_blue_noise(work_xy, frame.state.x);
      var reflected_view: vec3f;
      var used_aniso = false;
      if (chosen.lobe == 0u && closure_pool_active() && deferred_closure_pool[1u].z != 0u) {
        let s1_a = closure_pool_load_slab1(chosen_pixel);
        if (s1_a.valid && (s1_a.pixel_flags & ${CLOSURE_PIXEL_FLAG_SLAB2}u) != 0u) {
          let s2_a = closure_pool_load_slab2(s1_a);
          let aniso_s = closure_slab2_anisotropy_strength(s2_a);
          if (aniso_s > 1.0e-3) {
            let t_world = closure_slab2_aniso_tangent(s2_a, vec3f(0.0));
            let view_t = sssr_normalize((frame.view * vec4f(t_world, 0.0)).xyz);
            reflected_view = sssr_reflection_aniso(sssr_normalize(view_origin), view_normal, view_t, chosen.alpha, aniso_s, rnd);
            used_aniso = true;
          }
        }
      }
      if (!used_aniso) {
        reflected_view = sssr_reflection(sssr_normalize(view_origin), view_normal, chosen.alpha, rnd);
      }
      let world_dir = sssr_normalize((frame.inv_view * vec4f(reflected_view, 0.0)).xyz);
      let bin = refl_64_bin_key(world_dir, view_depth, chosen.alpha);
      atomicAdd(&wg_bin_hist[bin], 1u);

      var sec_flag = 0u;
      if (chosen.dual_sharp && tile_sec_slot < max_sec) {
        let base_vn = sssr_normalize((frame.view * vec4f(chosen.base_normal, 0.0)).xyz);
        let base_rv = sssr_reflection(sssr_normalize(view_origin), base_vn, chosen.base_alpha_prime, vec2f(rnd.y, rnd.x));
        let base_wd = sssr_normalize((frame.inv_view * vec4f(base_rv, 0.0)).xyz);
        let sec_bin = refl_64_bin_key(base_wd, view_depth, chosen.base_alpha_prime);
        atomicAdd(&wg_bin_hist[sec_bin], 1u);
        sec_flag = 0x80u | ((sec_bin & 0x3fu) << 8u);
        // Publish single canonical oct-encoded secondary ray direction in base_word (conf = 0 in base_word + 1u)
        // so TraceHiz, TraceWorldCwbvh8, TraceWorldSdf, ShadeScreen, and ShadeWorld all consume identical world_dir!
        let base_word = 4u + tiles_total + tile_sec_slot * 128u + lane * 2u;
        secondary_base[base_word] = pack2x16snorm(deferred_oct_encode(base_wd));
        secondary_base[base_word + 1u] = 0u;
      }
      let packed_dir = pack2x16snorm(deferred_oct_encode(world_dir));
      // aux.x: [0..5]=primary bin, [6]=traced, [7]=has_secondary, [8..13]=secondary bin, [16..31]=f16 kappa
      refl_denoise_aux[work_idx] = vec2u(
        (bin & 0x3fu) | 0x40u | sec_flag | (kappa_f16 << 16u),
        packed_dir
      );
    } else {
      refl_denoise_aux[work_idx] = vec2u(kappa_f16 << 16u, 0u);
    }
  }

  // Zero-init non-dual-sharp pixels inside claimed sparse secondary clearcoat tiles so Pass 2B sees conf = 0.
  if (in_bounds && tile_sec_slot < max_sec && !(chosen.dual_sharp && traced)) {
    let base_word = 4u + tiles_total + tile_sec_slot * 128u + lane * 2u;
    secondary_base[base_word] = 0u;
    secondary_base[base_word + 1u] = 0u;
  }

  workgroupBarrier();

  let bin_cnt = atomicLoad(&wg_bin_hist[lane]);
  if (bin_cnt > 0u) {
    atomicAdd(&counts[4u + lane], bin_cnt);
  }
  if (lane == 0u && atomicLoad(&wg_tile_active) != 0u) {
    let tile_slot = atomicAdd(&counts[0], 1u);
    if (tile_slot < arrayLength(&active_tiles_out)) {
      active_tiles_out[tile_slot] = (group.x & 0xffffu) | ((group.y & 0xffffu) << 16u);
    }
  }
}
`;
}

/**
 * Scope 388 Dispatch 2 (`Refl/Prefix64`): Single-WG 64-lane exclusive scan over the 64 bin counts
 * and indirect dispatch preparation for `BinScatter`, `TraceHiz`, `ShadeHits`, and `Denoise`.
 */
export function reflPrefix64Wgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read_write> counts: array<u32>;
@group(0) @binding(2) var<storage, read_write> args: SssrIndirectWork;

var<workgroup> wg_scan: array<u32, 64>;

@compute @workgroup_size(64)
fn main(@builtin(local_invocation_index) lane: u32) {
  let c = counts[4u + lane];
  wg_scan[lane] = c;
  workgroupBarrier();

  // Hillis-Steele inclusive scan (6 steps on 64 lanes = 256 B LDS)
  for (var offset = 1u; offset < 64u; offset <<= 1u) {
    var add_val = 0u;
    if (lane >= offset) {
      add_val = wg_scan[lane - offset];
    }
    workgroupBarrier();
    wg_scan[lane] += add_val;
    workgroupBarrier();
  }

  let excl = wg_scan[lane] - c;
  counts[72u + lane] = excl;   // binOffsets[lane]
  counts[136u + lane] = excl;  // binCursors[lane]

  if (lane == 63u) {
    let total_rays = min(wg_scan[63], frame.capacity.w);
    counts[68] = total_rays;

    let max_x = max(frame.capacity.y, 1u);
    let active_tiles = counts[0];
    let dt_x = min(active_tiles, max_x);
    let dt_y = select(0u, (active_tiles + max(dt_x, 1u) - 1u) / max(dt_x, 1u), active_tiles != 0u);
    args.denoise_args = vec4u(dt_x, dt_y, select(0u, 1u, active_tiles != 0u), active_tiles);
    args.scatter_args = vec4u(dt_x, dt_y, select(0u, 1u, active_tiles != 0u), active_tiles);

    let trace_groups = (total_rays + 63u) / 64u;
    let tr_x = min(trace_groups, max_x);
    let tr_y = select(0u, (trace_groups + max(tr_x, 1u) - 1u) / max(tr_x, 1u), trace_groups != 0u);
    args.trace_args = vec4u(tr_x, tr_y, select(0u, 1u, trace_groups != 0u), total_rays);
    args.cwbvh_args = vec4u(0u);
    args.sdf_args = vec4u(0u);
  }
}
`;
}

/**
 * Scope 388 Dispatch 3 (`Refl/BinScatter`): Ultra-lean (~18 VGPR, 512 B LDS) workgroup-batched
 * 64-Bin scatter over `active_tiles` into `ray_queue_buf[0..total_rays-1]`.
 */
export function reflBinScatterWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_QUEUE_LAYOUT_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read> active_tiles: array<u32>;
@group(0) @binding(2) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(3) var<storage, read> refl_denoise_aux: array<vec2u>;
@group(0) @binding(4) var<storage, read_write> counts: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> ray_queue_buf: array<u32>;

var<workgroup> wg_bin_cnt: array<atomic<u32>, 64>;
var<workgroup> wg_bin_base: array<u32, 64>;

@compute @workgroup_size(8, 8)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let tile_idx = group.y * groups.x + group.x;
  if (tile_idx >= work_args.scatter_args.w) {
    return;
  }
  atomicStore(&wg_bin_cnt[lane], 0u);
  wg_bin_base[lane] = 0u;
  workgroupBarrier();

  let packed_tile = active_tiles[tile_idx];
  let tile_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
  let work_xy = tile_xy * 8u + local_id.xy;
  let valid = all(work_xy < frame.work.xy);
  var work_idx = 0u;
  var aux_x = 0u;
  var has_primary = false;
  var has_secondary = false;
  var p_bin = 0u;
  var s_bin = 0u;
  var p_local = 0u;
  var s_local = 0u;

  if (valid) {
    work_idx = sssr_work_index(work_xy);
    aux_x = refl_denoise_aux[work_idx].x;
    has_primary = (aux_x & 0x40u) != 0u;
    has_secondary = (aux_x & 0x80u) != 0u;
    if (has_primary) {
      p_bin = aux_x & 0x3fu;
      p_local = atomicAdd(&wg_bin_cnt[p_bin], 1u);
    }
    if (has_secondary) {
      s_bin = (aux_x >> 8u) & 0x3fu;
      s_local = atomicAdd(&wg_bin_cnt[s_bin], 1u);
    }
  }

  workgroupBarrier();

  let bin_total = atomicLoad(&wg_bin_cnt[lane]);
  if (bin_total > 0u) {
    wg_bin_base[lane] = atomicAdd(&counts[136u + lane], bin_total);
  }
  workgroupBarrier();

  let cap = frame.capacity.w;
  if (has_primary) {
    let dst = wg_bin_base[p_bin] + p_local;
    if (dst < cap) {
      ray_queue_buf[dst] = work_idx;
    }
  }
  if (has_secondary) {
    let dst = wg_bin_base[s_bin] + s_local;
    if (dst < cap) {
      ray_queue_buf[dst] = work_idx | REFL_SECONDARY_BIT;
    }
  }
}
`;
}

/**
 * Scope 184 Dispatch 1 (`Refl/TraceHizGeom`):
 * Pure geometry Hi-Z raymarcher (~36-44 VGPR, 0 B LDS, 0 shading/octFiltered/atmosphere/fog/want_hiz_glint!).
 * Runs on 64-Bin direction-roughness-depth sorted rays (`ray_queue_buf[0..total_rays-1]`), writes compact
 * 8 B `ReflHitRecord`, detects exact projective on-screen sky, and splits unresolved misses cleanly into
 * FRONT (`r < 0.25` sharp -> CWBVH-8) and BACK (`r >= 0.25` mid-rough -> World SDF) of `world_miss_queue`.
 */
export function reflTraceHizGeomWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_VNDF_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_QUEUE_LAYOUT_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(2) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(3) var final_depth: texture_depth_2d;
@group(0) @binding(4) var depth_hierarchy: texture_2d<f32>;

@group(1) @binding(0) var<storage, read> work_surface_in: array<SssrWorkSurface>;
@group(1) @binding(1) var<storage, read> refl_denoise_aux: array<vec2u>;
@group(1) @binding(2) var<storage, read_write> ray_queue_buf: array<u32>;
@group(1) @binding(3) var<storage, read_write> counts: array<atomic<u32>>;
@group(1) @binding(4) var<uniform> work_args: SssrIndirectWork;
@group(1) @binding(5) var<storage, read> secondary_base: array<u32>;

struct SssrHit {
  position: vec3f,
  valid: u32,
  endpoint_valid: u32,
}

fn sssr_depth_extent(mip: i32) -> vec2u {
  return max(vec2u(1u), frame.dimensions.xy >> vec2u(u32(mip)));
}

fn sssr_depth_at_mip(pixel: vec2i, mip: i32) -> f32 {
  if (mip == 0) {
    return textureLoad(final_depth, pixel, 0);
  }
  return textureLoad(depth_hierarchy, pixel, mip - 1).y;
}

fn sssr_march(origin: vec3f, direction: vec3f, alpha: f32) -> SssrHit {
  var position = origin;
  if (!sssr_finite3(direction) || all(direction.xy == vec2f(0.0))) {
    return SssrHit(position, 0u, 0u);
  }
  let floor_offset = select(vec2f(1.0), vec2f(0.0), direction.xy < vec2f(0.0));
  let uv_offset = 0.005 / vec2f(frame.dimensions.xy) *
    select(vec2f(1.0), vec2f(-1.0), direction.xy < vec2f(0.0));
  var dimensions = vec2f(frame.dimensions.xy);
  let initial_plane = (floor(origin.xy * dimensions) + floor_offset) / dimensions + uv_offset;
  var initial_t = vec2f(3.402823466e38);
  if (direction.x != 0.0) {
    initial_t.x = (initial_plane.x - origin.x) / direction.x;
  }
  if (direction.y != 0.0) {
    initial_t.y = (initial_plane.y - origin.y) / direction.y;
  }
  var distance = min(initial_t.x, initial_t.y);
  position = origin + distance * direction;
  let is_rough = alpha >= 0.04;
  var mip = select(0, 1, is_rough && frame.dimensions.z >= 1u);
  let rough_steps = select(frame.capacity.z, 28u, frame.work.z == 1u);
  let max_steps = select(frame.capacity.z, min(frame.capacity.z, rough_steps), is_rough);
  for (var iteration = 0u; iteration < max_steps; iteration++) {
    if (!sssr_finite3(position) || !sssr_inside(position.xy) || position.z < 0.0 || position.z > 1.0) {
      return SssrHit(position, 0u, select(0u, 1u, sssr_finite3(position)));
    }
    dimensions = vec2f(sssr_depth_extent(mip));
    let cell = position.xy * dimensions;
    let surface_z = sssr_depth_at_mip(vec2i(cell), mip);
    let xy_plane = (floor(cell) + floor_offset) / dimensions + uv_offset;
    var intersections = vec3f(3.402823466e38);
    if (direction.x != 0.0) {
      intersections.x = (xy_plane.x - origin.x) / direction.x;
    }
    if (direction.y != 0.0) {
      intersections.y = (xy_plane.y - origin.y) / direction.y;
    }
    if (direction.z < 0.0) {
      intersections.z = (surface_z - origin.z) / direction.z;
    }
    let nearest = min(min(intersections.x, intersections.y), intersections.z);
    let above_surface = surface_z < position.z;
    let skipped_tile = bitcast<u32>(nearest) != bitcast<u32>(intersections.z) && above_surface;
    if (above_surface) {
      distance = nearest;
    }
    position = origin + distance * direction;
    if (skipped_tile) {
      mip = min(mip + 1, i32(frame.dimensions.z));
    } else {
      if (mip == 0) {
        return SssrHit(position, 1u, 1u);
      }
      mip--;
    }
  }
  return SssrHit(position, 0u, select(0u, 1u, sssr_finite3(position)));
}

fn sssr_validate(hit: SssrHit, origin_uv: vec2f, world_direction: vec3f) -> f32 {
  if (hit.valid == 0u || !sssr_finite3(hit.position) || !sssr_inside(hit.position.xy) || hit.position.z < 0.0 || hit.position.z > 1.0) {
    return 0.0;
  }
  let delta = abs(hit.position.xy - origin_uv);
  if (all(delta < 2.0 / vec2f(frame.dimensions.xy))) {
    return 0.0;
  }
  let pixel = vec2i(sssr_clamp(vec2i(hit.position.xy * vec2f(frame.dimensions.xy))));
  let z = textureLoad(final_depth, pixel, 0);
  if (!(z > 0.0 && z <= 1.0)) {
    return 0.0;
  }
  let rt2 = textureLoad(gbuf_rt2, pixel, 0).xy;
  if (deferred_is_valid_pixel(rt2.y, frame.dimensions.w)) {
    let hit_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
    if (dot(hit_normal, world_direction) > 0.0) {
      return 0.0;
    }
  }
  let surface = sssr_unproject(vec3f(hit.position.xy, z), frame.inv_projection);
  let ray_hit = sssr_unproject(hit.position, frame.inv_projection);
  let error_distance = length(surface - ray_hit);
  let fov = 0.05 * vec2f(f32(frame.dimensions.y) / f32(frame.dimensions.x), 1.0);
  let border = smoothstep(vec2f(0.0), fov, hit.position.xy) *
    (1.0 - smoothstep(vec2f(1.0) - fov, vec2f(1.0), hit.position.xy));
  let eff_thickness = max(frame.settings.y, abs(ray_hit.z) * 0.025);
  let confidence = 1.0 - smoothstep(0.0, eff_thickness, error_distance);
  return border.x * border.y * confidence * confidence;
}

fn sssr_endpoint_length(hit: SssrHit, view_origin: vec3f) -> f32 {
  if (hit.endpoint_valid == 0u || !sssr_finite3(hit.position)) {
    return -1.0;
  }
  let world_endpoint = frame.inv_view_projection * vec4f(
    hit.position.xy * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), hit.position.z, 1.0);
  if (!sssr_finite3(world_endpoint.xyz) || !(abs(world_endpoint.w) > 0.0) ||
      !(abs(world_endpoint.w) <= 3.402823466e38)) {
    return -1.0;
  }
  let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
  let distance = length(world_endpoint.xyz / world_endpoint.w - world_origin);
  if (!(distance >= 0.0) || !(distance <= 3.402823466e38)) {
    return -1.0;
  }
  return min(distance, 65000.0);
}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let ray_idx = (group.y * groups.x + group.x) * 64u + lane;
  if (ray_idx >= work_args.trace_args.w || ray_idx >= frame.capacity.w) {
    return;
  }
  let entry = ray_queue_buf[ray_idx];
  let is_secondary = (entry & REFL_SECONDARY_BIT) != 0u;
  let work_idx = entry & ~REFL_SECONDARY_BIT;
  let surf = work_surface_in[work_idx];
  let chosen_pixel = sssr_work_pixel(surf);
  let chosen_z = surf.z;
  let uv = sssr_uv(vec2i(chosen_pixel));
  let origin = vec3f(uv, chosen_z);
  let view_origin = sssr_unproject(origin, frame.inv_projection);

  var chosen_alpha = sssr_work_alpha(surf);
  var world_dir: vec3f;
  if (!is_secondary) {
    let packed_dir = refl_denoise_aux[work_idx].y;
    world_dir = deferred_oct_decode(unpack2x16snorm(packed_dir));
  } else {
    let base_r = deferred_decode_roughness(textureLoad(gbuf_rt1, vec2i(chosen_pixel), 0).a);
    chosen_alpha = base_r * base_r;
    let work_xy = vec2u(work_idx % frame.work.x, work_idx / frame.work.x);
    let tiles_x = secondary_base[2];
    let tile_idx = (work_xy.y >> 3u) * tiles_x + (work_xy.x >> 3u);
    let sec_word = refl_secondary_pool_word(work_xy, tiles_x, secondary_base[1], secondary_base[3], secondary_base[4u + tile_idx]);
    if (sec_word != 0u) {
      world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
    } else {
      let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
      let base_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
      let base_vn = sssr_normalize((frame.view * vec4f(base_n, 0.0)).xyz);
      let rv = reflect(sssr_normalize(view_origin), base_vn);
      world_dir = sssr_normalize((frame.inv_view * vec4f(rv, 0.0)).xyz);
    }
  }
  let reflected_view = sssr_normalize((frame.view * vec4f(world_dir, 0.0)).xyz);

  var ray_step_v = 1.0;
  let min_z_end = min(view_origin.z * 0.5, -0.05);
  if (view_origin.z + reflected_view.z > min_z_end && reflected_view.z > 1e-4) {
    ray_step_v = max((min_z_end - view_origin.z) / reflected_view.z, 1e-3);
  }
  let ray_dir_ss = sssr_project(view_origin + reflected_view * ray_step_v, frame.projection) - origin;

  let hit = sssr_march(origin, ray_dir_ss, chosen_alpha);
  var confidence = sssr_validate(hit, uv, world_dir);
  let distance = sssr_endpoint_length(hit, view_origin);
  if (distance < 0.0) {
    confidence = 0.0;
  }

  let out_off = refl_hit_word_offset(ray_idx);
  let hit_px = vec2u(sssr_clamp(vec2i(hit.position.xy * vec2f(frame.dimensions.xy))));
  let conf_u8 = u32(round(clamp(confidence, 0.0, 1.0) * 255.0)) & 0xffu;
  let dist_f16 = pack2x16float(vec2f(max(distance, 0.0), 0.0)) & 0xffffu;

  let world_flags = u32(frame.physical.w + 0.5);
  let has_sdf = (world_flags & 1u) != 0u;
  let has_cwbvh8 = (world_flags & 2u) != 0u;

  // Outcome A: strong on-screen Hi-Z hit -> direct to Refl/ShadeHits (0 world trace).
  // Exception: when a glossy reflector (r <= 0.30) hits another glossy metallic conductor (F0 > 0.25, r < 0.45),
  // prev_lit stores the camera-view specular lobe rather than the reflection-view lobe (missing local/sun
  // grazing specular inter-reflections); route only those glossy-on-glossy hits to CWBVH-8 exact HitLight.
  var glossy_metal_relight = false;
  if (confidence >= 0.85 && has_cwbvh8 && chosen_alpha < 0.09) {
    let hit_rt1 = textureLoad(gbuf_rt1, vec2i(hit_px), 0);
    let hit_f0_sqrt = max(hit_rt1.r, max(hit_rt1.g, hit_rt1.b));
    let hit_r = deferred_decode_roughness(hit_rt1.a);
    glossy_metal_relight = hit_f0_sqrt > 0.5 && hit_r < 0.45;
  }
  if (confidence >= 0.85 && !glossy_metal_relight) {
    ray_queue_buf[out_off] = (hit_px.x & 0xffffu) | ((hit_px.y & 0xffffu) << 16u);
    ray_queue_buf[out_off + 1u] = REFL_HIT_SCREEN | (conf_u8 << 8u) | (dist_f16 << 16u);
    return;
  }

  // Outcome B: projective frustum-convexity sky check ONLY when no 3D world tracer is leased;
  // when CWBVH-8 or World SDF is active, off-screen ceilings/balconies above camera-visible windows must be 3D-traced!
  if (!has_cwbvh8 && !has_sdf && confidence <= 0.0 && hit.endpoint_valid != 0u && distance >= 32.0 && world_dir.y > 0.01) {
    let far_uv = hit.position.xy;
    if (all(far_uv > vec2f(0.01)) && all(far_uv < vec2f(0.99))) {
      let far_px = sssr_clamp(vec2i(far_uv * vec2f(frame.dimensions.xy)));
      let z0 = textureLoad(final_depth, far_px, 0);
      let z1 = textureLoad(final_depth, sssr_clamp(far_px + vec2i(2, 0)), 0);
      let z2 = textureLoad(final_depth, sssr_clamp(far_px - vec2i(2, 0)), 0);
      let z3 = textureLoad(final_depth, sssr_clamp(far_px + vec2i(0, 2)), 0);
      let z4 = textureLoad(final_depth, sssr_clamp(far_px - vec2i(0, 2)), 0);
      if (max(z0, max(max(z1, z2), max(z3, z4))) <= 0.0) {
        ray_queue_buf[out_off] = pack2x16snorm(deferred_oct_encode(world_dir));
        ray_queue_buf[out_off + 1u] = REFL_HIT_SKY;
        return;
      }
    }
  }

  // Outcome C: dispatch to tiered world trace (front = CWBVH-8 sharp/satin r <= 0.30, back = World SDF mid-rough),
  // keeping glossy satin metals (e.g. Copper r = 0.28, alpha = 0.0784) on exact CWBVH-8 instead of coarse SDF.
  let cap = frame.capacity.w;
  var queued_world = false;
  if (has_cwbvh8 && chosen_alpha < 0.09) {
    let slot = atomicAdd(&counts[1], 1u);
    if (slot < cap) {
      ray_queue_buf[refl_world_miss_offset(slot)] = ray_idx;
      queued_world = true;
    }
  } else if (has_sdf) {
    let back_idx = atomicAdd(&counts[2], 1u);
    if (back_idx < cap) {
      ray_queue_buf[refl_world_miss_offset(cap - 1u - back_idx)] = ray_idx;
      queued_world = true;
    }
  }
  let q_bit = select(0u, REFL_WORLD_QUEUED_BIT, queued_world);
  if (confidence > 0.0) {
    ray_queue_buf[out_off] = (hit_px.x & 0xffffu) | ((hit_px.y & 0xffffu) << 16u);
    ray_queue_buf[out_off + 1u] = REFL_HIT_SCREEN | q_bit | (conf_u8 << 8u) | (dist_f16 << 16u);
  } else {
    ray_queue_buf[out_off] = pack2x16snorm(deferred_oct_encode(world_dir));
    ray_queue_buf[out_off + 1u] = REFL_HIT_MISS_OCT | q_bit;
  }
}
`;
}

/** Scope 184 Dispatch 2 (`Refl/PrepareWorldArgs`): builds indirect args for CWBVH-8, World SDF & ShadeWorld dispatches. */
export function reflPrepareWorldArgsWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read> counts: array<u32>;
@group(0) @binding(2) var<storage, read_write> args: SssrIndirectWork;

@compute @workgroup_size(1)
fn main() {
  let cap = frame.capacity.w;
  let max_x = max(frame.capacity.y, 1u);

  let cwbvh_cnt = min(counts[1], cap);
  let c_groups = (cwbvh_cnt + 63u) / 64u;
  let cx = min(c_groups, max_x);
  let cy = select(0u, (c_groups + max(cx, 1u) - 1u) / max(cx, 1u), c_groups != 0u);
  args.cwbvh_args = vec4u(cx, cy, select(0u, 1u, c_groups != 0u), cwbvh_cnt);

  let sdf_cnt = min(counts[2], cap - cwbvh_cnt);
  let s_groups = (sdf_cnt + 63u) / 64u;
  let sx = min(s_groups, max_x);
  let sy = select(0u, (s_groups + max(sx, 1u) - 1u) / max(sx, 1u), s_groups != 0u);
  args.sdf_args = vec4u(sx, sy, select(0u, 1u, s_groups != 0u), sdf_cnt);

  let world_cnt = cwbvh_cnt + sdf_cnt;
  let w_groups = (world_cnt + 63u) / 64u;
  let wx = min(w_groups, max_x);
  let wy = select(0u, (w_groups + max(wx, 1u) - 1u) / max(wx, 1u), w_groups != 0u);
  args.world_shade_args = vec4u(wx, wy, select(0u, 1u, w_groups != 0u), world_cnt);

  // Single-chunk exact CWBVH-8 Hit Lighting indirect args (@workgroup_size(32), up to 98,304 hits, 0 empty chunks).
  let hl_total = min(cwbvh_cnt, ${REFL_HIT_LIGHT_MAX_HITS}u);
  let hl_g = (hl_total + 31u) / 32u;
  args.hitlight_args = vec4u(hl_g, select(0u, 1u, hl_g != 0u), select(0u, 1u, hl_g != 0u), hl_total);
}
`;
}

/**
 * Scope 184 Dispatch 3A (`Refl/TraceWorldCwbvh8`):
 * Lean exact arbitrary-triangle-mesh Merged-CWBVH-8 closest-hit tracer (2.0 KiB LDS, 0 B spill)
 * for sharp off-screen reflections (`r < 0.25`). Eliminates coarse voxel blockiness on chrome/metallic
 * spheres and exports exact `hit_instance_ordinal` for moving-object R9 Fermat Jacobian!
 */
export function reflTraceWorldCwbvh8Wgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_VNDF_WGSL}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_QUEUE_LAYOUT_WGSL}
${giCwbvh8RefractTraceInlineWgsl(64, 1, true, 12)}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<storage, read> work_surface_in: array<SssrWorkSurface>;
@group(0) @binding(3) var<storage, read_write> refl_denoise_aux: array<vec2u>;
@group(0) @binding(4) var<storage, read_write> ray_queue_buf: array<u32>;
@group(0) @binding(5) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> secondary_base: array<u32>;
@group(0) @binding(7) var<storage, read_write> refl_cwbvh_geo: array<vec4u>;

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let miss_idx = (group.y * groups.x + group.x) * 64u + lane;
  if (miss_idx >= work_args.cwbvh_args.w || miss_idx >= frame.capacity.w) {
    return;
  }
  let ray_idx = ray_queue_buf[refl_world_miss_offset(miss_idx)];
  if (ray_idx >= frame.capacity.w) {
    return;
  }
  let entry = ray_queue_buf[ray_idx];
  let is_secondary = (entry & REFL_SECONDARY_BIT) != 0u;
  let work_idx = entry & ~REFL_SECONDARY_BIT;
  let surf = work_surface_in[work_idx];
  let chosen_pixel = sssr_work_pixel(surf);
  let uv = sssr_uv(vec2i(chosen_pixel));
  let view_origin = sssr_unproject(vec3f(uv, surf.z), frame.inv_projection);
  let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
  var surf_n = sssr_work_normal(surf);
  var world_dir: vec3f;
  if (!is_secondary) {
    world_dir = deferred_oct_decode(unpack2x16snorm(refl_denoise_aux[work_idx].y));
  } else {
    let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
    surf_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
    let work_xy = vec2u(work_idx % frame.work.x, work_idx / frame.work.x);
    let tiles_x = secondary_base[2];
    let tile_idx = (work_xy.y >> 3u) * tiles_x + (work_xy.x >> 3u);
    let sec_word = refl_secondary_pool_word(work_xy, tiles_x, secondary_base[1], secondary_base[3], secondary_base[4u + tile_idx]);
    if (sec_word != 0u) {
      world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
    } else {
      let view_dir = sssr_normalize(-view_origin);
      let view_n = sssr_normalize((frame.view * vec4f(surf_n, 0.0)).xyz);
      let rv = reflect(-view_dir, view_n);
      world_dir = sssr_normalize((frame.inv_view * vec4f(rv, 0.0)).xyz);
    }
  }

  // Exact LOD0 CWBVH-8 triangle origin bias (2 mm + 0.0004*z -> 4.3 mm at 6 m, < 1 px parallax shift vs old 2.7 cm).
  let bias = clamp(0.002 + abs(view_origin.z) * 0.0004, 0.002, 0.025);
  let ray_origin = world_origin + surf_n * bias;
  let ray_mask = ${GI_CWBVH8_MASK_OPAQUE}u | ${GI_CWBVH8_MASK_ALPHA_OMM}u;
  let hit = rfr_trace_closest_hit(ray_origin, world_dir, 0.005, 512.0, ray_mask, 0xffffffffu, false, lane);

  let out_off = refl_hit_word_offset(ray_idx);
  let prev_w1 = ray_queue_buf[out_off + 1u];
  let prev_kind = prev_w1 & 7u;
  let hiz_conf_u8 = select(0u, (prev_w1 >> 8u) & 0xffu, prev_kind == REFL_HIT_SCREEN);

  if (hit.hit) {
    var hit_n = hit.worldNormal;
    if (dot(hit_n, world_dir) > 0.0) {
      hit_n = -hit_n;
    }
    let hit_inst = shi_instances[hit.ordinal];
    let is_dyn = select(0u, 1u, eengine_instance_motion_valid(hit_inst) && !eengine_instance_motion_identity(hit_inst));
    let hit_t_f16 = pack2x16float(vec2f(clamp(hit.hitT, 0.0, 65000.0), 0.0)) & 0xffffu;
    let oct8_n = refl_pack_oct8(hit_n);
    let ord19 = min(hit.ordinal, 0x7ffffu);
    if (miss_idx < arrayLength(&refl_cwbvh_geo)) {
      let packedBary = pack2x16unorm(clamp(hit.baryUV, vec2f(0.0), vec2f(1.0)));
      refl_cwbvh_geo[miss_idx] = vec4u(
        hit.dirBase,
        (hit.leafRow << 7u) | (hit.localPrim & 127u),
        packedBary,
        (hit.ordinal & 0x00ffffffu) | 0x01000000u | (is_dyn << 25u)
      );
    }
    ray_queue_buf[out_off] = hit_t_f16 | (oct8_n << 16u);
    ray_queue_buf[out_off + 1u] =
      REFL_HIT_CWBVH8 | (is_dyn << 3u) | (1u << 4u) | (hiz_conf_u8 << 5u) | (ord19 << 13u);
  } else if (hit.escaped) {
    if (miss_idx < arrayLength(&refl_cwbvh_geo)) {
      refl_cwbvh_geo[miss_idx] = vec4u(0u);
    }
    // Proven full-TLAS sky escape ONLY (truncated/unbuilt queries preserve unresolved prev_w1 fallback!).
    ray_queue_buf[out_off] = pack2x16snorm(deferred_oct_encode(world_dir));
    ray_queue_buf[out_off + 1u] = REFL_HIT_SKY | REFL_WORLD_QUEUED_BIT | (hiz_conf_u8 << 5u);
  } else {
    if (miss_idx < arrayLength(&refl_cwbvh_geo)) {
      refl_cwbvh_geo[miss_idx] = vec4u(0u);
    }
  }
}
`;
}

/**
 * Scope 184 Dispatch 3B (`Refl/TraceWorldSdf`):
 * Lean pure L0/L1/L2 World SDF + Plane-2 dynamic local instances raymarcher (~44-52 VGPR, 0 B LDS, 0 B spill)
 * for mid-rough (`0.25 <= r < 0.55`) off-screen misses (or sharp misses when CWBVH-8 is not leased).
 * ZERO SurfaceCache / PrevLit / Atmosphere shading code inside!
 */
export function reflTraceWorldSdfWgsl(): string {
  return /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_QUEUE_LAYOUT_WGSL}

@group(1) @binding(0) var<uniform> frame: SssrFrame;
@group(1) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(1) @binding(2) var<storage, read> work_surface_in: array<SssrWorkSurface>;
@group(1) @binding(3) var<storage, read> refl_denoise_aux: array<vec2u>;
@group(1) @binding(4) var<storage, read_write> ray_queue_buf: array<u32>;
@group(1) @binding(5) var gbuf_rt2: texture_2d<u32>;
@group(1) @binding(6) var<storage, read> secondary_base: array<u32>;

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let miss_idx = (group.y * groups.x + group.x) * 64u + lane;
  if (miss_idx >= work_args.sdf_args.w || miss_idx >= frame.capacity.w) {
    return;
  }
  let cap = frame.capacity.w;
  let ray_idx = ray_queue_buf[refl_world_miss_offset(cap - 1u - miss_idx)];
  if (ray_idx >= cap) {
    return;
  }
  let entry = ray_queue_buf[ray_idx];
  let is_secondary = (entry & REFL_SECONDARY_BIT) != 0u;
  let work_idx = entry & ~REFL_SECONDARY_BIT;
  let surf = work_surface_in[work_idx];
  let chosen_pixel = sssr_work_pixel(surf);
  let uv = sssr_uv(vec2i(chosen_pixel));
  let view_origin = sssr_unproject(vec3f(uv, surf.z), frame.inv_projection);
  let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
  let chosen_r = sqrt(max(sssr_work_alpha(surf), 0.0));

  var surf_n = sssr_work_normal(surf);
  var world_dir: vec3f;
  if (!is_secondary) {
    world_dir = deferred_oct_decode(unpack2x16snorm(refl_denoise_aux[work_idx].y));
  } else {
    let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
    surf_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
    let work_xy = vec2u(work_idx % frame.work.x, work_idx / frame.work.x);
    let tiles_x = secondary_base[2];
    let tile_idx = (work_xy.y >> 3u) * tiles_x + (work_xy.x >> 3u);
    let sec_word = refl_secondary_pool_word(work_xy, tiles_x, secondary_base[1], secondary_base[3], secondary_base[4u + tile_idx]);
    if (sec_word != 0u) {
      world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
    } else {
      let view_dir = sssr_normalize(-view_origin);
      let view_n = sssr_normalize((frame.view * vec4f(surf_n, 0.0)).xyz);
      let rv = reflect(-view_dir, view_n);
      world_dir = sssr_normalize((frame.inv_view * vec4f(rv, 0.0)).xyz);
    }
  }

  let mirror_bias = clamp(0.085 + abs(view_origin.z) * 0.008, 0.095, 0.16);
  let bias_dir = sssr_normalize(surf_n + world_dir * 0.45);
  let sdf_origin = world_origin + bias_dir * mirror_bias + world_dir * 0.025;
  let mirror_fine_max = mix(GI_WORLD_TRACE_FINE_RADIUS * 3.0, 5.0, smoothstep(0.34, 0.55, chosen_r));
  let trace_t_max = select(144.0, 512.0, gi_world_trace_has_far());
  let cont_t_cap = select(42.0, GI_WORLD_TRACE_FAR_RADIUS, gi_world_trace_has_far());

  var hit: GiWorldHit;
  var trace_origin = sdf_origin;
  var trace_max_t = trace_t_max;
  var trace_fine_max = mirror_fine_max;
  var base_t = 0.0;
  for (var trace_pass = 0u; trace_pass < 2u; trace_pass++) {
    hit = gi_world_trace_sdf_only(trace_origin, world_dir, trace_max_t, trace_fine_max, true);
    hit.t += base_t;
    if (
      trace_pass == 0u &&
      hit.kind == ${GI_WORLD_TRACE_KIND.unknown}u &&
      hit.steps >= GI_WORLD_TRACE_S_MAX &&
      hit.t > 2.0 &&
      hit.t < cont_t_cap
    ) {
      base_t = hit.t;
      trace_origin = sdf_origin + world_dir * base_t;
      trace_max_t = trace_t_max - base_t;
      trace_fine_max = 0.0;
      continue;
    }
    break;
  }
  let local_t_max = select(trace_t_max, hit.t, hit.kind == ${GI_WORLD_TRACE_KIND.hit}u);
  let local_hit = gi_world_trace_local_instances(sdf_origin, world_dir, local_t_max, 1.0, true);
  if (local_hit.kind == ${GI_WORLD_TRACE_KIND.hit}u && (hit.kind != ${GI_WORLD_TRACE_KIND.hit}u || local_hit.t <= hit.t)) {
    hit = local_hit;
  }

  let out_off = refl_hit_word_offset(ray_idx);
  let prev_w1 = ray_queue_buf[out_off + 1u];
  let prev_kind = prev_w1 & 7u;
  let hiz_conf_u8 = select(0u, (prev_w1 >> 8u) & 0xffu, prev_kind == REFL_HIT_SCREEN);

  if (hit.kind == ${GI_WORLD_TRACE_KIND.hit}u) {
    let hit_n = gi_world_hit_facing_normal(hit, world_dir);
    let is_dyn = select(0u, 1u, (u32(hit.reserved3) & 8u) != 0u);
    let fine_bit = select(0u, 1u, hit.fine_level == 1u);
    let hit_t_f16 = pack2x16float(vec2f(clamp(hit.t, 0.0, 60000.0), 0.0)) & 0xffffu;
    let oct8_n = refl_pack_oct8(hit_n);
    ray_queue_buf[out_off] = hit_t_f16 | (oct8_n << 16u);
    ray_queue_buf[out_off + 1u] =
      REFL_HIT_SDF | (is_dyn << 3u) | (fine_bit << 4u) | (hiz_conf_u8 << 5u) | (0x7ffffu << 13u);
  } else if (hit.kind == ${GI_WORLD_TRACE_KIND.escape}u) {
    ray_queue_buf[out_off] = pack2x16snorm(deferred_oct_encode(world_dir));
    ray_queue_buf[out_off + 1u] = REFL_HIT_SKY | REFL_WORLD_QUEUED_BIT | (hiz_conf_u8 << 5u);
  }
}
`;
}

/** Shared bindings & helpers for Scope 389 (`Refl/ShadeHits` = `ShadeScreen` + `ShadeWorld`). */
function reflShadeCommonWgsl(air: boolean, fog: boolean, hasSurfaceCache: boolean): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_QUEUE_LAYOUT_WGSL}
${REFL_CWBVH_SHADED_WGSL}
${hasSurfaceCache ? GI_SURFACE_CACHE_LOOKUP_WGSL : ""}
${giWorldEnvironmentWgsl(air)}
${fog && air ? FOG_TYPES_AND_SAMPLING_WGSL : ""}

struct ReflGiProbeGeom {
  positionDepth: vec4f,
  normalValid: vec4f,
}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(2) var final_depth: texture_depth_2d;
@group(0) @binding(3) var work_identity: texture_2d<u32>;
@group(0) @binding(4) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(5) var<storage, read> work_surface_in: array<SssrWorkSurface>;
@group(0) @binding(6) var<storage, read> ray_queue_buf: array<u32>;
@group(0) @binding(7) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(8) var prev_lit_hdr: texture_2d<f32>;
@group(0) @binding(9) var prev_lit_depth: texture_2d<f32>;
@group(0) @binding(10) var linear_sampler: sampler;
@group(0) @binding(11) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(12) var<storage, read> refl_cwbvh_shaded: array<ReflCwbvhShaded>;

@group(2) @binding(0) var gi_oct_filtered: texture_2d<f32>;
@group(2) @binding(1) var<storage, read> gi_probe_geom: array<ReflGiProbeGeom>;
@group(2) @binding(8) var env_specular_atlas: texture_2d<f32>;
${
  air
    ? `@group(2) @binding(6) var air_aerial_lut: texture_3d<f32>;`
    : ""
}
${
  fog && air
    ? `
@group(2) @binding(9) var<uniform> fog_params: FogParameters;
@group(2) @binding(10) var fog_scatter_3d: texture_3d<f32>;
@group(2) @binding(11) var sky_irradiance_lut: texture_2d<f32>;
`
    : ""
}

@group(3) @binding(0) var raw_out: texture_storage_2d<rgba16float, write>;
@group(3) @binding(1) var<storage, read_write> refl_denoise_aux: array<vec2u>;
@group(3) @binding(2) var<storage, read_write> secondary_base: array<u32>;
@group(3) @binding(3) var<storage, read_write> debug_values: array<f32>;

fn refl_gi_probe_local(n: vec3f, dir: vec3f) -> vec3f {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bit = vec3f(b, s + n.y * n.y * a, -n.y);
  return vec3f(dot(dir, t), dot(dir, bit), max(dot(dir, n), 0.05));
}

fn refl_gi_hemi_oct_encode(v: vec3f) -> vec2f {
  let vz = max(v.z, 0.0);
  let p = v.xy / max(abs(v.x) + abs(v.y) + vz, 1e-7);
  return vec2f(p.x + p.y, p.x - p.y);
}

fn refl_sample_gi_oct(
  full_pixel: vec2u,
  world_pos: vec3f,
  view_depth: f32,
  surface_normal: vec3f,
  reflection_dir: vec3f,
  inv_oct_scale: f32
) -> vec4f {
  let probe_dims = (frame.dimensions.xy + vec2u(15u)) / 16u;
  let oct_dims = textureDimensions(gi_oct_filtered, 0);
  let probe_count = probe_dims.x * probe_dims.y;
  if (
    oct_dims.x <= 1u ||
    probe_dims.x == 0u ||
    probe_dims.y == 0u ||
    oct_dims.x < probe_dims.x * 4u ||
    arrayLength(&gi_probe_geom) < probe_count
  ) {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  let oct_size_f = f32(oct_dims.x / probe_dims.x);
  let p_grid = (vec2f(full_pixel) - vec2f(8.0)) * (1.0 / 16.0);
  let p0 = vec2i(floor(p_grid));
  let pf_lin = clamp(p_grid - vec2f(p0), vec2f(0.0), vec2f(1.0));
  let pf = pf_lin * pf_lin * (vec2f(3.0) - 2.0 * pf_lin);
  let max_probe = vec2i(probe_dims) - vec2i(1);
  let plane_tol = max(0.18, view_depth * 0.04);

  var rad_acc = vec3f(0.0);
  var sky_acc = 0.0;
  var w_acc = 0.0;
  for (var corner = 0u; corner < 4u; corner++) {
    let dx = i32(corner & 1u);
    let dy = i32(corner >> 1u);
    let at = clamp(p0 + vec2i(dx, dy), vec2i(0), max_probe);
    let geom = gi_probe_geom[u32(at.y) * probe_dims.x + u32(at.x)];
    if (geom.normalValid.w <= 0.5) {
      continue;
    }
    let p_n = geom.normalValid.xyz;
    let n_dot = dot(p_n, surface_normal);
    let rel_d = abs(geom.positionDepth.w - view_depth) / max(view_depth, 0.1);
    let plane_d = abs(dot(world_pos - geom.positionDepth.xyz, surface_normal));
    let rel_lim = select(0.16, 0.38, n_dot >= 0.92 && plane_d <= 0.14);
    if (n_dot < 0.52 || rel_d > rel_lim || plane_d > plane_tol) {
      continue;
    }
    let bx = select(1.0 - pf.x, pf.x, dx == 1);
    let by = select(1.0 - pf.y, pf.y, dy == 1);
    let nd2 = n_dot * n_dot;
    let w_geom = smoothstep(0.52, 0.76, n_dot) *
      (1.0 - smoothstep(rel_lim * 0.65, rel_lim, rel_d)) *
      (1.0 - smoothstep(plane_tol * 0.65, plane_tol, plane_d));
    let w = (bx * by) * w_geom * (nd2 * nd2);
    let local_raw = refl_gi_probe_local(p_n, reflection_dir);
    let local_len2 = dot(local_raw, local_raw);
    if (w <= 1e-6 || !(local_len2 > 1e-8)) {
      continue;
    }
    let local_dir = local_raw * inverseSqrt(local_len2);
    let oct_uv = refl_gi_hemi_oct_encode(local_dir) * 0.5 + vec2f(0.5);
    let cell_px = clamp(oct_uv * oct_size_f, vec2f(0.5), vec2f(oct_size_f - 0.5));
    let atlas_uv = (vec2f(at) * oct_size_f + cell_px) / vec2f(oct_dims);
    let oct_val = textureSampleLevel(gi_oct_filtered, linear_sampler, atlas_uv, 0.0);
    let rad709 = clamp(max(oct_val.rgb, vec3f(0.0)) * inv_oct_scale, vec3f(0.0), vec3f(65000.0));
    if (oct_val.a >= 0.0 && sssr_finite3(rad709)) {
      rad_acc += rad709 * w;
      sky_acc += saturate(oct_val.a) * w;
      w_acc += w;
    }
  }
  if (w_acc <= 1e-5) {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  return vec4f(rad_acc / w_acc, saturate(sky_acc / w_acc));
}

fn refl_apply_media(
  world_origin: vec3f,
  hit_world: vec3f,
  hit_uv: vec2f,
  distance: f32,
  rad709_in: vec3f
) -> vec3f {
  var rad = rad709_in;
  ${
    air
      ? `if (atmosphere.aerial_disabled == 0u && atmosphere.diagnostic_mode == 0u && (distance >= 12.0 || (frame.work.w & 1u) != 0u)) {
    var seg_inscatter = vec3f(0.0);
    var seg_trans = vec3f(1.0);
    if (distance >= 12.0) {
      let start_km = atmosphere_world_to_planet_radius(world_origin, atmosphere.world_to_unit, atmosphere.bottom_radius);
      let end_km = atmosphere_world_to_planet_radius(hit_world, atmosphere.world_to_unit, atmosphere.bottom_radius);
      let transport = atmosphere_aerial_lookup_offset(
        clamp(hit_uv, vec2f(0.001), vec2f(0.999)),
        start_km,
        end_km,
        atmosphere.aerial_start_distance_km,
        atmosphere,
        transmittance,
        air_aerial_lut,
        atmosphere_sampler
      );
      seg_inscatter = transport.inscattering * atmosphere.sky_luminance_scale;
      seg_trans = transport.transmittance;
    }
    ${
      fog
        ? `if ((frame.work.w & 1u) != 0u && fog_is_enabled(fog_params)) {
      // Card I/M6 exact camera-translation-invariant off-axis segment (T_RH, S_RH) along R -> H.
      let fog_opt = fog_evaluate_off_axis_segment(
        world_origin,
        hit_world,
        frame.view_projection,
        fog_params,
        atmosphere,
        fog_scatter_3d,
        transmittance,
        sky_irradiance_lut,
        atmosphere_sampler
      );
      seg_inscatter = fog_opt.inscattering + fog_opt.transmittance * seg_inscatter;
      seg_trans *= fog_opt.transmittance;
    }`
        : ""
    }
    rad = seg_inscatter + seg_trans * rad;
  }`
      : ""
  }
  return max(rad, vec3f(0.0));
}

fn refl_sample_prev_lit(
  hit_world: vec3f,
  cone_radius: f32,
  fine_hit: bool
) -> vec4f {
  if (frame.state.y == 0u) {
    return vec4f(0.0);
  }
  let prev_clip = frame.prev_lit_view_projection * vec4f(hit_world, 1.0);
  if (prev_clip.w <= 0.05) {
    return vec4f(0.0);
  }
  let prev_ndc = prev_clip.xyz / prev_clip.w;
  let prev_uv = vec2f(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
  if (!(all(prev_uv >= vec2f(0.002)) && all(prev_uv <= vec2f(0.998)) && prev_ndc.z > 0.0 && prev_ndc.z <= 1.0)) {
    return vec4f(0.0);
  }
  let lit_dims = textureDimensions(prev_lit_hdr, 0);
  let max_cell = vec2i(lit_dims) - vec2i(1);
  let lit_pos = prev_uv * vec2f(lit_dims);
  let rel_tol = select(
    clamp(0.10 + 0.006 * prev_clip.w, 0.10, 0.20),
    clamp(0.06 + 0.0025 * prev_clip.w, 0.06, 0.18),
    fine_hit
  );
  var best_cell = clamp(vec2i(lit_pos), vec2i(0), max_cell);
  var best_err = 1e9;
  let center_pz = textureLoad(prev_lit_depth, best_cell, 0).x;
  if (center_pz > 0.0) {
    best_err = abs(center_pz - prev_ndc.z) / max(center_pz, prev_ndc.z);
  }
  if (best_err > rel_tol) {
    let base_cell = vec2i(floor(lit_pos - vec2f(0.5)));
    for (var corner = 0u; corner < 4u; corner++) {
      let c = clamp(base_cell + vec2i(i32(corner & 1u), i32(corner >> 1u)), vec2i(0), max_cell);
      let pz = textureLoad(prev_lit_depth, c, 0).x;
      if (pz > 0.0) {
        let err = abs(pz - prev_ndc.z) / max(pz, prev_ndc.z);
        if (err < best_err) {
          best_err = err;
          best_cell = c;
        }
      }
    }
  }
  if (best_err > rel_tol) {
    return vec4f(0.0);
  }
  let num_mips = textureNumLevels(prev_lit_hdr);
  let cone_px = (cone_radius / max(prev_clip.w, 0.25)) * f32(lit_dims.y);
  let max_lod = min(2.0, f32(max(num_mips, 1u) - 1u));
  let lod = clamp(log2(max(1.0, cone_px * 0.25)), 0.0, max_lod);
  var s = textureSampleLevel(prev_lit_hdr, linear_sampler, prev_uv, lod);
  let min_a = select(0.35, 0.99, lod < 0.95);
  if (!(s.a >= min_a)) {
    s = textureLoad(prev_lit_hdr, best_cell, 0);
  } else if (lod >= 0.95 && s.a < 0.999) {
    s = vec4f(s.rgb / max(s.a, 0.35), 1.0);
  }
  if (!(s.a > 0.5)) {
    return vec4f(0.0);
  }
  let border = smoothstep(vec2f(0.002), vec2f(0.035), prev_uv) *
    (vec2f(1.0) - smoothstep(vec2f(0.965), vec2f(0.998), prev_uv));
  let w = border.x * border.y * (1.0 - smoothstep(rel_tol * 0.65, rel_tol, best_err));
  return vec4f(max(s.rgb, vec3f(0.0)), clamp(w, 0.0, 1.0));
}

fn refl_write_shade_output(
  is_secondary: bool,
  work_idx: u32,
  work_xy: vec2u,
  surf: SssrWorkSurface,
  kappa_bits: u32,
  rad709: vec3f,
  conf: f32,
  store_dist: f32,
  sky_frac: f32,
  hit_ordinal: u32,
  exp_cur: f32
) {
  let rad2020 = clamp(sssr_to2020(rad709 * exp_cur), vec3f(0.0), vec3f(65504.0));
  if (!is_secondary) {
    textureStore(raw_out, vec2i(work_xy), vec4f(rad2020, conf));
    let dist_f16 = pack2x16float(vec2f(clamp(store_dist, -65000.0, 65000.0), 0.0)) & 0xffffu;
    let sky_u8 = u32(round(clamp(sky_frac, 0.0, 1.0) * 255.0)) & 0xffu;
    refl_denoise_aux[work_idx] = vec2u(
      kappa_bits | dist_f16,
      (hit_ordinal & 0xffffffu) | (sky_u8 << 24u)
    );
    if (frame.state.w == 1u) {
      debug_values[work_idx] = conf;
    } else if (frame.state.w == 3u) {
      debug_values[work_idx] = select(2.0, 4.0, sssr_work_lobe(surf) == 1u);
    } else if (frame.state.w == 5u) {
      debug_values[work_idx] = select(store_dist, -store_dist - 2.0, store_dist <= -2.0);
    }
  } else {
    let tiles_x = secondary_base[2];
    let tiles_y = (secondary_base[1] + 7u) >> 3u;
    let tiles_total = tiles_x * tiles_y;
    let tile_xy = work_xy >> vec2u(3u);
    let tile_idx = tile_xy.y * tiles_x + tile_xy.x;
    let slot = secondary_base[4u + tile_idx];
    if (slot < secondary_base[3]) {
      let local_idx = (work_xy.y & 7u) * 8u + (work_xy.x & 7u);
      let base_word = 4u + tiles_total + slot * 128u + local_idx * 2u;
      secondary_base[base_word] = pack2x16float(rad2020.rg);
      secondary_base[base_word + 1u] = pack2x16float(vec2f(rad2020.b, conf));
    }
  }
}
`;
}

/**
 * Scope 389 Dispatch 3A (`Refl/ShadeScreen`):
 * Ultra-lean coherent screen-hit & on-screen sky shader (~44-52 VGPR, ~18 KB ISA -> fits 32 KiB L1 I-Cache,
 * ZERO gi_world_radiance_cone_ex / ZERO 2x2 SHaRC hash loops!).
 * Evaluates view-dependent sun-glint excess directly from exact 1-px G-buffer `(normal, f0, roughness)` in pure ALU
 * and only performs 1 read-only SHaRC cell lookup for `sun.x` when `max(delta_unshad) > 0.005` (~95-98% DRAM probe cut).
 */
export function reflShadeScreenWgsl(
  air = false,
  fog = false,
  hasSurfaceCache = false
): string {
  return /* wgsl */ `
${reflShadeCommonWgsl(air, fog, hasSurfaceCache)}
${
  hasSurfaceCache
    ? `
fn refl_screen_sun_spec_delta_unshadowed(
  normal: vec3f,
  sunDir: vec3f,
  sunIrrBase: vec3f,
  reflViewDir: vec3f,
  camViewDir: vec3f,
  f0: vec3f,
  roughness: f32,
  coneRoughness: f32
) -> vec3f {
  let ndotl = max(dot(normal, sunDir), 0.0);
  if (!(ndotl > 1.0e-3)) {
    return vec3f(0.0);
  }
  var s_refl = vec3f(0.0);
  var s_cam = vec3f(0.0);
  for (var side = 0u; side < 2u; side++) {
    let viewDir = select(camViewDir, reflViewDir, side == 0u);
    let coneR = select(0.04, coneRoughness, side == 0u);
    let hRaw = sunDir + viewDir;
    let hLen2 = dot(hRaw, hRaw);
    if (hLen2 > 1.0e-8) {
      let ndotv = clamp(dot(normal, viewDir), 0.001, 1.0);
      let h = hRaw * inverseSqrt(hLen2);
      let noH = clamp(dot(normal, h), 0.0, 1.0);
      let voH = clamp(dot(viewDir, h), 0.0, 1.0);
      let rConv = clamp(sqrt(roughness * roughness + 0.25 * coneR * coneR + 0.0064), 0.08, 1.0);
      let a = rConv * rConv;
      let a2 = a * a;
      let denom = noH * noH * (a2 - 1.0) + 1.0;
      let dTerm = a2 / (3.14159265359 * denom * denom);
      let lv = ndotl * sqrt(ndotv * ndotv * (1.0 - a2) + a2);
      let ll = ndotv * sqrt(ndotl * ndotl * (1.0 - a2) + a2);
      let vTerm = 0.5 / max(lv + ll, 1.0e-4);
      let vhOm = 1.0 - voH;
      let vhOm2 = vhOm * vhOm;
      let fSun = f0 + (vec3f(1.0) - f0) * (vhOm2 * vhOm2 * vhOm);
      let msP = clamp(rConv, 0.002, 1.0);
      let msP2 = msP * msP;
      let msE = clamp(
        1.0 - msP2 * (0.39976 + 0.24150 * ndotv + 0.09411 * msP + 1.26988 * ndotv * msP - 0.82848 * ndotv * ndotv - 0.46991 * msP2),
        0.28,
        1.0
      );
      let msComp = vec3f(1.0) + f0 * (1.0 / msE - 1.0);
      let val = min((sunIrrBase * ndotl) * (dTerm * vTerm) * fSun * msComp, vec3f(28.0));
      if (side == 0u) {
        s_refl = val;
      } else {
        s_cam = val;
      }
    }
  }
  return max(s_refl - s_cam, vec3f(0.0));
}
`
    : ""
}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let ray_idx = (group.y * groups.x + group.x) * 64u + lane;
  if (ray_idx >= work_args.trace_args.w || ray_idx >= frame.capacity.w) {
    return;
  }
  let rec_off = refl_hit_word_offset(ray_idx);
  let w1 = ray_queue_buf[rec_off + 1u];
  let hit_kind = w1 & 7u;
  // Mutually exclusive partition: ShadeWorld owns all queued world rays (CWBVH8 / SDF / world SKY / SDF unknown).
  if (hit_kind == REFL_HIT_CWBVH8 || hit_kind == REFL_HIT_SDF || (w1 & REFL_WORLD_QUEUED_BIT) != 0u) {
    return;
  }
  let w0 = ray_queue_buf[rec_off];
  let entry = ray_queue_buf[ray_idx];
  let is_secondary = (entry & REFL_SECONDARY_BIT) != 0u;
  let work_idx = entry & ~REFL_SECONDARY_BIT;
  let work_xy = vec2u(work_idx % frame.work.x, work_idx / frame.work.x);
  let surf = work_surface_in[work_idx];
  let chosen_pixel = sssr_work_pixel(surf);
  let uv = sssr_uv(vec2i(chosen_pixel));
  let view_origin = sssr_unproject(vec3f(uv, surf.z), frame.inv_projection);
  let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
  let cam_world = (frame.inv_view * vec4f(0.0, 0.0, 0.0, 1.0)).xyz;
  let exp_cur = current_exposure[0];

  var chosen_normal = sssr_work_normal(surf);
  var chosen_alpha = sssr_work_alpha(surf);
  var world_dir: vec3f;
  var kappa_bits = 0u;
  if (!is_secondary) {
    let aux = refl_denoise_aux[work_idx];
    kappa_bits = aux.x & 0xffff0000u;
    world_dir = deferred_oct_decode(unpack2x16snorm(aux.y));
  } else {
    let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
    chosen_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
    let base_r = deferred_decode_roughness(textureLoad(gbuf_rt1, vec2i(chosen_pixel), 0).a);
    chosen_alpha = base_r * base_r;
    let tiles_x = secondary_base[2];
    let tile_idx = (work_xy.y >> 3u) * tiles_x + (work_xy.x >> 3u);
    let sec_word = refl_secondary_pool_word(work_xy, tiles_x, secondary_base[1], secondary_base[3], secondary_base[4u + tile_idx]);
    if (sec_word != 0u) {
      world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
    } else {
      let view_dir = sssr_normalize(-view_origin);
      let view_n = sssr_normalize((frame.view * vec4f(chosen_normal, 0.0)).xyz);
      let rv = reflect(-view_dir, view_n);
      world_dir = sssr_normalize((frame.inv_view * vec4f(rv, 0.0)).xyz);
    }
  }
  let chosen_r = sqrt(max(chosen_alpha, 0.0));

  var rad709 = vec3f(0.0);
  var conf = 0.0;
  var store_dist = -1.0;
  var sky_frac = 0.0;
  var hit_ordinal = 0xffffffu;

  if (hit_kind == REFL_HIT_SCREEN) {
    let hit_px = vec2i(i32(w0 & 0xffffu), i32(w0 >> 16u));
    let hiz_conf = f32((w1 >> 8u) & 0xffu) * (1.0 / 255.0);
    let hit_dist = unpack2x16float(w1 >> 16u).x;
    let hit_z = textureLoad(final_depth, hit_px, 0);
    let hit_uv = sssr_uv(hit_px);
    if (hit_z > 0.0 && hit_z <= 1.0) {
      let hit_clip_inv = frame.inv_view_projection * vec4f(
        hit_uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), hit_z, 1.0);
      let hit_world = hit_clip_inv.xyz / hit_clip_inv.w;
      // Physical GGX half-angle cone radius (0.5 * r^2, matching ResolveAttrs): prevents 25x / +4 mip over-blur
      // on sharp chrome/mirror on-screen reflections (e.g. corridor brick wall & checkerboard floor).
      let cone_r = max(hit_dist, 0.05) * (0.5 * chosen_r * chosen_r);
      let prev_s = refl_sample_prev_lit(hit_world, cone_r, true);
      if (prev_s.a > 0.01) {
        var s_rad = prev_s.rgb;
        ${
          hasSurfaceCache
            ? `{
          let sunIrr = gi_surface_cache_world.sunIrradiance.xyz;
          if (max(sunIrr.x, max(sunIrr.y, sunIrr.z)) > 1.0e-4) {
            let sunDir = gi_surface_cache_world.sunDirection.xyz;
            let hit_rt2 = textureLoad(gbuf_rt2, hit_px, 0).xy;
            if (deferred_is_valid_pixel(hit_rt2.y, frame.dimensions.w)) {
              let hit_sn = deferred_oct_decode(unpack2x16snorm(hit_rt2.x));
              if (dot(hit_sn, sunDir) > 0.01) {
                let hRefl = sunDir - world_dir;
                let hLen2 = dot(hRefl, hRefl);
                if (hLen2 > 1.0e-8 && dot(hit_sn, hRefl * inverseSqrt(hLen2)) >= 0.18) {
                  let hit_rt1 = textureLoad(gbuf_rt1, hit_px, 0);
                  let hit_r = deferred_decode_roughness(hit_rt1.a);
                  let hit_f0 = hit_rt1.rgb * hit_rt1.rgb;
                  let to_cam = cam_world - hit_world;
                  let to_cam_dir = to_cam * inverseSqrt(max(dot(to_cam, to_cam), 1.0e-8));
                  let delta_unshad = refl_screen_sun_spec_delta_unshadowed(hit_sn, sunDir, sunIrr, -world_dir, to_cam_dir, hit_f0, hit_r, chosen_r);
                  if (max(delta_unshad.x, max(delta_unshad.y, delta_unshad.z)) > 0.005) {
                    let sun_vis = gi_surface_cache_sample_sun_visibility_readonly(hit_world, gi_surface_cache_axis(hit_sn));
                    s_rad += delta_unshad * sun_vis;
                  }
                }
              }
            }
          }
        }`
            : ""
        }
        rad709 = refl_apply_media(world_origin, hit_world, hit_uv, hit_dist, s_rad);
        conf = hiz_conf;
        store_dist = hit_dist;
        let id = textureLoad(work_identity, hit_px, 0).x;
        if (id >= 1u && id < 0xfffffffdu) {
          hit_ordinal = id - 1u;
        }
      }
    }
  } else if (hit_kind == REFL_HIT_SKY) {
    let sky_dir = deferred_oct_decode(unpack2x16snorm(w0));
    if (textureDimensions(environment_map, 0).x > 1u || ${air ? "true" : "false"}) {
      rad709 = max(gi_environment(world_origin, sky_dir), vec3f(0.0));
    } else if (textureDimensions(env_specular_atlas, 0).x > 1u) {
      rad709 = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, sky_dir, chosen_r), vec3f(0.0));
    }
    conf = 1.0;
    sky_frac = 1.0;
    store_dist = 512.0;
  }

  if (conf < 0.99 && frame.physical.z > 0.5) {
    let inv_oct_scale = 1.0 / clamp(exp_cur, 1.0e-4, 1.0e4);
    let gi_oct = refl_sample_gi_oct(chosen_pixel, world_origin, abs(view_origin.z), chosen_normal, world_dir, inv_oct_scale);
    if (gi_oct.a >= 0.0) {
      let oct_sky = select(
        vec3f(0.0),
        gi_oct.a * sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, chosen_r),
        gi_oct.a > 1.0e-4 && textureDimensions(env_specular_atlas, 0).x > 1u
      );
      let miss_w = 1.0 - conf;
      let prev_tot = max(dot(rad709, vec3f(0.2126, 0.7152, 0.0722)) * conf, 0.0);
      let oct_sky_l = max(dot(oct_sky, vec3f(0.2126, 0.7152, 0.0722)) * miss_w, 0.0);
      let oct_tot_l = max(dot(gi_oct.rgb + oct_sky, vec3f(0.2126, 0.7152, 0.0722)) * miss_w, 0.0);
      rad709 = rad709 * conf + (gi_oct.rgb + oct_sky) * miss_w;
      let denom_l = prev_tot + oct_tot_l;
      sky_frac = select(gi_oct.a * miss_w, clamp((prev_tot * sky_frac + oct_sky_l) / denom_l, 0.0, 1.0), denom_l > 1.0e-6);
      conf = 1.0;
      if (store_dist < 0.0) {
        // Keep sharp mirrors (r < 0.09) positive so Refl/Denoise does not treat a GI-oct screen fallback
        // as a coarse SDF voxel hit (which forced a blurry 5x5 halo around sharp skylight borders).
        store_dist = select(-8.0, 8.0, chosen_alpha < 0.0081);
      }
    }
  }

  refl_write_shade_output(is_secondary, work_idx, work_xy, surf, kappa_bits, rad709, conf, store_dist, sky_frac, hit_ordinal, exp_cur);
}
`;
}

/**
 * Scope 389 Dispatch 3B (`Refl/ShadeWorld`):
 * Compacted off-screen world-hit shader dispatched ONLY over `world_shade_args` (`cwbvh_cnt + sdf_cnt` rays,
 * 100% coherent warps, ZERO idle screen-hit threads!). Evaluates:
 *   - `HIT_CWBVH8` / `HIT_SDF`: front-facing `PrevLitHistory` + de-unrolled `SHaRC 2.0` (`gi_world_radiance_cone_ex`)
 *     + off-axis `(T_RH, S_RH)` fog/aerial media. CWBVH-8 exact hits write `+hit_t`; SDF hits write `-(hit_t + 2)`.
 *   - World-escaped `HIT_SKY`: 0-frame USGRF `SkyCloudField` / `gi_environment` with `sky_frac = 1.0`.
 *   - Rare `SDF unknown` partial `HIT_SCREEN` / `HIT_MISS_OCT`: `PrevLitHistory` + decoupled `octFiltered` fallback.
 */
export function reflShadeWorldWgsl(
  air = false,
  fog = false,
  hasSurfaceCache = false
): string {
  return /* wgsl */ `
${reflShadeCommonWgsl(air, fog, hasSurfaceCache)}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let w_idx = (group.y * groups.x + group.x) * 64u + lane;
  let cap = frame.capacity.w;
  if (w_idx >= work_args.world_shade_args.w || w_idx >= cap) {
    return;
  }
  let cwbvh_cnt = work_args.cwbvh_args.w;
  let q_pos = select(cap - 1u - (w_idx - cwbvh_cnt), w_idx, w_idx < cwbvh_cnt);
  let ray_idx = ray_queue_buf[refl_world_miss_offset(q_pos)];
  if (ray_idx >= cap) {
    return;
  }
  let entry = ray_queue_buf[ray_idx];
  let is_secondary = (entry & REFL_SECONDARY_BIT) != 0u;
  let work_idx = entry & ~REFL_SECONDARY_BIT;
  let work_xy = vec2u(work_idx % frame.work.x, work_idx / frame.work.x);
  let surf = work_surface_in[work_idx];
  let chosen_pixel = sssr_work_pixel(surf);
  let uv = sssr_uv(vec2i(chosen_pixel));
  let view_origin = sssr_unproject(vec3f(uv, surf.z), frame.inv_projection);
  let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
  let cam_world = (frame.inv_view * vec4f(0.0, 0.0, 0.0, 1.0)).xyz;
  let exp_cur = current_exposure[0];

  var chosen_normal = sssr_work_normal(surf);
  var chosen_alpha = sssr_work_alpha(surf);
  var world_dir: vec3f;
  var kappa_bits = 0u;
  if (!is_secondary) {
    let aux = refl_denoise_aux[work_idx];
    kappa_bits = aux.x & 0xffff0000u;
    world_dir = deferred_oct_decode(unpack2x16snorm(aux.y));
  } else {
    let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
    chosen_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
    let base_r = deferred_decode_roughness(textureLoad(gbuf_rt1, vec2i(chosen_pixel), 0).a);
    chosen_alpha = base_r * base_r;
    let tiles_x = secondary_base[2];
    let tile_idx = (work_xy.y >> 3u) * tiles_x + (work_xy.x >> 3u);
    let sec_word = refl_secondary_pool_word(work_xy, tiles_x, secondary_base[1], secondary_base[3], secondary_base[4u + tile_idx]);
    if (sec_word != 0u) {
      world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
    } else {
      let view_dir = sssr_normalize(-view_origin);
      let view_n = sssr_normalize((frame.view * vec4f(chosen_normal, 0.0)).xyz);
      let rv = reflect(-view_dir, view_n);
      world_dir = sssr_normalize((frame.inv_view * vec4f(rv, 0.0)).xyz);
    }
  }
  let chosen_r = sqrt(max(chosen_alpha, 0.0));

  let rec_off = refl_hit_word_offset(ray_idx);
  let w0 = ray_queue_buf[rec_off];
  let w1 = ray_queue_buf[rec_off + 1u];
  let hit_kind = w1 & 7u;

  var rad709 = vec3f(0.0);
  var conf = 0.0;
  var store_dist = -1.0;
  var sky_frac = 0.0;
  var hit_ordinal = 0xffffffu;
  var media_hit_world = world_origin;
  var media_hit_uv = uv;
  var media_hit_dist = 0.0;
  var want_media = false;

  if (hit_kind == REFL_HIT_CWBVH8 || hit_kind == REFL_HIT_SDF) {
    let hit_dist = unpack2x16float(w0 & 0xffffu).x;
    let hit_n = refl_unpack_oct8(w0 >> 16u);
    let is_dyn = (w1 & 8u) != 0u;
    let is_fine = (w1 & 16u) != 0u;
    let ord19 = (w1 >> 13u) & 0x7ffffu;
    if (hit_kind == REFL_HIT_CWBVH8 && ord19 < 0x7ffffu) {
      hit_ordinal = ord19;
    }
    let hit_bias = select(
      clamp(0.085 + abs(view_origin.z) * 0.008, 0.095, 0.16),
      clamp(0.002 + abs(view_origin.z) * 0.0004, 0.002, 0.025),
      hit_kind == REFL_HIT_CWBVH8
    );
    let hit_origin = select(
      world_origin + sssr_normalize(chosen_normal + world_dir * 0.45) * hit_bias + world_dir * 0.025,
      world_origin + chosen_normal * hit_bias,
      hit_kind == REFL_HIT_CWBVH8
    );
    let hit_world = hit_origin + world_dir * hit_dist;
    // Exact CWBVH-8 Hit Lighting path (P1): consumes pixel-exact Native Material (textured albedo,
    // unclamped HDR emissive, 16-bit mapped normal, OpenPBR F0/roughness) + CWBVH-8 shadowed direct sun/local
    // light from Scope 393 (Refl/HitLight) + lean read-only single-LOD SHaRC indirect radiance D = E_ind / PI.
    // Bypasses the 20-32 atomic-probe multi-LOD SHaRC storm, voxel albedo blocks, and R3G3B2 dynamic hack.
    var used_exact_hit = false;
    if (hit_kind == REFL_HIT_CWBVH8 && w_idx < cwbvh_cnt && w_idx < arrayLength(&refl_cwbvh_shaded)) {
      let exact = refl_cwbvh_shaded[w_idx];
      if (exact.mat0 != 0u) {
        used_exact_hit = true;
        let e_rt0 = unpack4x8unorm(exact.mat0);
        let e_albedo = e_rt0.rgb * e_rt0.rgb;
        let disable_emit = (frame.work.w & 16u) != 0u;
        let disable_ind = (frame.work.w & 128u) != 0u;
        let e_emission = select(deferred_unpack_rgb9e5(exact.mat1), vec3f(0.0), disable_emit);
        var e_normal = deferred_oct_decode(unpack2x16snorm(exact.mat2));
        let e_view_dir = -world_dir;
        if (dot(e_normal, e_view_dir) < 0.0) {
          e_normal = -e_normal;
        }
        let e_spec4 = select(vec4f(0.2, 0.2, 0.2, 0.93808315), unpack4x8unorm(exact.mat3), exact.mat3 != 0u);
        let e_f0 = e_spec4.rgb * e_spec4.rgb;
        let e_r = max(0.002, e_spec4.a * e_spec4.a);
        let e_coat4 = select(vec4f(0.0), unpack4x8unorm(exact.coat), exact.coat != 0u);
        let e_coat_w = e_coat4.x;
        let e_coat_r = max(0.002, e_coat4.y * e_coat4.y);
        let e_direct = deferred_unpack_rgb9e5(exact.direct9e5);

        let e_ndotv = clamp(dot(e_normal, e_view_dir), 0.001, 1.0);
        let e_om = 1.0 - e_ndotv;
        let e_om2 = e_om * e_om;
        let e_om5 = e_om2 * e_om2 * e_om;
        let e_g_schlick = (1.0 - e_r) * (1.0 - e_r) * e_om5;
        let e_diff_f0 = min(e_f0, vec3f(0.04));
        let e_fd_env = e_diff_f0 + (vec3f(1.0) - e_diff_f0) * e_g_schlick;
        let e_f_env = e_f0 + (vec3f(1.0) - e_f0) * e_g_schlick;
        let e_coat_g = (1.0 - e_coat_r) * (1.0 - e_coat_r) * e_om5;
        let e_coat_fresnel = (0.04 + 0.96 * e_coat_g) * e_coat_w;

        var e_ind_d = vec3f(0.0);
        var e_sun_vis = 0.0;
        ${
          hasSurfaceCache
            ? `if (!disable_ind) {
          let ind_q = gi_world_indirect_radiance_readonly(hit_world, e_normal, true, !is_dyn);
          if (ind_q.ready) {
            e_ind_d = max(ind_q.diffuse, vec3f(0.0));
          } else {
            // Curved small spheres (e.g. 0.44 m back/side faces) may lack a ready cell on e_normal's
            // axis while their upward (+Y) voxel cell is ready; read-only fallback prevents black blotches.
            let ind_up = gi_world_indirect_radiance_readonly(hit_world, vec3f(0.0, 1.0, 0.0), true, false);
            if (ind_up.ready) {
              e_ind_d = max(ind_up.diffuse, vec3f(0.0));
            }
          }
          if (e_r < 0.65 && max(e_f_env.r, max(e_f_env.g, e_f_env.b)) > 0.12) {
            // Query surface-axis, upward (+Y = axis 2), and sun-facing axis sun visibility so curved
            // outdoor spheres still reflect sky along upward e_refl while closed indoor rooms stay 0% leak.
            e_sun_vis = max(
              gi_surface_cache_sample_sun_visibility_readonly(hit_world, gi_surface_cache_axis(e_normal)),
              max(
                gi_surface_cache_sample_sun_visibility_readonly(hit_world, 2u),
                gi_surface_cache_sample_sun_visibility_readonly(hit_world, gi_surface_cache_axis(gi_surface_cache_world.sunDirection.xyz))
              )
            );
          }
        }`
            : ""
        }
        // Directional sky specular bounce on sunlit outdoor glossy/metallic CWBVH-8 hits:
        // gated strictly on e_sun_vis so closed indoor rooms have 0% sky leak, and exact identity in White Furnace.
        var e_spec_ind = e_ind_d;
        if (e_sun_vis > 0.01 && textureDimensions(env_specular_atlas, 0).x > 1u) {
          let e_refl = reflect(-e_view_dir, e_normal);
          let e_sky_w = e_sun_vis * smoothstep(-0.08, 0.12, e_refl.y) * smoothstep(0.65, 0.15, e_r);
          if (e_sky_w > 0.005) {
            let e_env_spec = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, e_refl, e_r), vec3f(0.0));
            e_spec_ind = mix(e_ind_d, e_env_spec, e_sky_w);
          }
        }
        // White-Furnace identity for dual-lobe OpenPBR:
        // ((albedo*(1 - fd_env)*D + f_env*S) * (1 - coat_fresnel) + coat_fresnel*D) == L0 when D == S == L0.
        let e_base_ind = e_albedo * (vec3f(1.0) - e_fd_env) * e_ind_d + e_f_env * e_spec_ind;
        let e_ind_lo = e_base_ind * (1.0 - e_coat_fresnel) + vec3f(e_coat_fresnel) * e_ind_d;
        rad709 = max(e_emission + e_direct + e_ind_lo, vec3f(0.0));
        conf = 1.0;
      }
    }
    if (!used_exact_hit) {
      let cone_r = max(hit_dist, 0.05) * (0.5 * chosen_r * chosen_r);
      let to_cam = cam_world - hit_world;
      let to_cam_len = length(to_cam);
      var screen_rad = vec3f(0.0);
      var screen_w = 0.0;
      if (frame.state.y != 0u && to_cam_len > 1.0e-4 && dot(hit_n, to_cam / to_cam_len) > 0.04) {
        let push_steps = select(2u, 1u, hit_kind == REFL_HIT_CWBVH8 || is_fine);
        for (var ps = 0u; ps < push_steps; ps++) {
          let cand_p = hit_world - hit_n * (f32(ps) * 0.18);
          let prev_s = refl_sample_prev_lit(cand_p, cone_r, hit_kind == REFL_HIT_CWBVH8 || is_fine);
          if (prev_s.a > screen_w) {
            screen_w = prev_s.a;
            screen_rad = prev_s.rgb;
            ${
              hasSurfaceCache
                ? `screen_rad += gi_world_sun_spec_delta_at_axis(
              cand_p,
              -world_dir,
              to_cam / to_cam_len,
              chosen_r,
              gi_surface_cache_axis(hit_n),
              !is_fine && hit_kind == REFL_HIT_SDF
            );`
                : ""
            }
            if (screen_w >= 0.85) {
              break;
            }
          }
        }
      }
      var cache_rad = vec3f(0.0);
      var cache_ready = false;
      ${
        hasSurfaceCache
          ? `if (screen_w < 0.999 && !is_dyn) {
        let q_create = select(select(2u, 1u, is_fine || hit_kind == REFL_HIT_CWBVH8), 0u, is_dyn);
        let sc = gi_world_radiance_cone_ex(hit_world, hit_n, -world_dir, chosen_r, cone_r, q_create);
        if (sc.ready) {
          cache_rad = max(sc.Lo, vec3f(0.0));
          cache_ready = true;
        }
      }`
          : ""
      }
      if (cache_ready && screen_w > 0.0) {
        rad709 = mix(cache_rad, screen_rad, screen_w);
        conf = 1.0;
      } else if (screen_w > 0.0) {
        rad709 = screen_rad;
        conf = 1.0;
      } else if (cache_ready) {
        rad709 = cache_rad;
        conf = 1.0;
      } else if (is_dyn) {
        rad709 = vec3f(0.0);
        conf = 1.0;
      }
    }
    if (conf > 0.0) {
      let hit_clip = frame.view_projection * vec4f(hit_world, 1.0);
      media_hit_world = hit_world;
      media_hit_uv = select(vec2f(0.5), (hit_clip.xy / max(hit_clip.w, 1e-4)) * vec2f(0.5, -0.5) + vec2f(0.5), hit_clip.w > 1e-4);
      media_hit_dist = hit_dist;
      want_media = true;
      store_dist = select(-(hit_dist + 2.0), hit_dist, hit_kind == REFL_HIT_CWBVH8);
    }
  } else if (hit_kind == REFL_HIT_SKY) {
    let sky_dir = deferred_oct_decode(unpack2x16snorm(w0));
    if (textureDimensions(environment_map, 0).x > 1u || ${air ? "true" : "false"}) {
      rad709 = max(gi_environment(world_origin, sky_dir), vec3f(0.0));
    } else if (textureDimensions(env_specular_atlas, 0).x > 1u) {
      rad709 = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, sky_dir, chosen_r), vec3f(0.0));
    }
    conf = 1.0;
    sky_frac = 1.0;
    store_dist = 512.0;
  } else if (hit_kind == REFL_HIT_SCREEN) {
    // Rare SDF-unknown fallback with partial screen hit.
    let hit_px = vec2i(i32(w0 & 0xffffu), i32(w0 >> 16u));
    let hiz_conf = f32((w1 >> 8u) & 0xffu) * (1.0 / 255.0);
    let hit_dist = unpack2x16float(w1 >> 16u).x;
    let hit_z = textureLoad(final_depth, hit_px, 0);
    let hit_uv = sssr_uv(hit_px);
    if (hit_z > 0.0 && hit_z <= 1.0) {
      let hit_clip_inv = frame.inv_view_projection * vec4f(
        hit_uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), hit_z, 1.0);
      let hit_world = hit_clip_inv.xyz / hit_clip_inv.w;
      // Physical GGX half-angle cone radius (0.5 * r^2, matching ResolveAttrs): prevents 25x / +4 mip over-blur
      // on sharp chrome/mirror on-screen reflections (e.g. corridor brick wall & checkerboard floor).
      let cone_r = max(hit_dist, 0.05) * (0.5 * chosen_r * chosen_r);
      let prev_s = refl_sample_prev_lit(hit_world, cone_r, true);
      if (prev_s.a > 0.01) {
        rad709 = prev_s.rgb;
        media_hit_world = hit_world;
        media_hit_uv = hit_uv;
        media_hit_dist = hit_dist;
        want_media = true;
        conf = hiz_conf;
        store_dist = hit_dist;
        let id = textureLoad(work_identity, hit_px, 0).x;
        if (id >= 1u && id < 0xfffffffdu) {
          hit_ordinal = id - 1u;
        }
      }
    }
  }

  if (want_media) {
    rad709 = refl_apply_media(world_origin, media_hit_world, media_hit_uv, media_hit_dist, rad709);
  }

  if (conf < 0.99 && frame.physical.z > 0.5) {
    let inv_oct_scale = 1.0 / clamp(exp_cur, 1.0e-4, 1.0e4);
    let gi_oct = refl_sample_gi_oct(chosen_pixel, world_origin, abs(view_origin.z), chosen_normal, world_dir, inv_oct_scale);
    if (gi_oct.a >= 0.0) {
      let oct_sky = select(
        vec3f(0.0),
        gi_oct.a * sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, chosen_r),
        gi_oct.a > 1.0e-4 && textureDimensions(env_specular_atlas, 0).x > 1u
      );
      let miss_w = 1.0 - conf;
      let prev_tot = max(dot(rad709, vec3f(0.2126, 0.7152, 0.0722)) * conf, 0.0);
      let oct_sky_l = max(dot(oct_sky, vec3f(0.2126, 0.7152, 0.0722)) * miss_w, 0.0);
      let oct_tot_l = max(dot(gi_oct.rgb + oct_sky, vec3f(0.2126, 0.7152, 0.0722)) * miss_w, 0.0);
      rad709 = rad709 * conf + (gi_oct.rgb + oct_sky) * miss_w;
      let denom_l = prev_tot + oct_tot_l;
      sky_frac = select(gi_oct.a * miss_w, clamp((prev_tot * sky_frac + oct_sky_l) / denom_l, 0.0, 1.0), denom_l > 1.0e-6);
      conf = 1.0;
      if (store_dist < 0.0) {
        // Keep sharp mirrors (r < 0.09) positive so Refl/Denoise does not treat a GI-oct screen fallback
        // as a coarse SDF voxel hit (which forced a blurry 5x5 halo around sharp skylight borders).
        store_dist = select(-8.0, 8.0, chosen_alpha < 0.0081);
      }
    }
  }

  refl_write_shade_output(is_secondary, work_idx, work_xy, surf, kappa_bits, rad709, conf, store_dist, sky_frac, hit_ordinal, exp_cur);
}
`;
}

export const reflShadeHitsWgsl = reflShadeWorldWgsl;

// Legacy compatibility export aliases for existing unit tests inspecting shader strings.
export const reflClassifyWgsl = reflClassifyBinHistWgsl;
export const reflTraceHizWgsl = reflTraceHizGeomWgsl;
export const reflMirrorSdfTraceWgsl = reflTraceWorldSdfWgsl;
export const SSSR_INTERSECT_WGSL = reflTraceHizGeomWgsl();

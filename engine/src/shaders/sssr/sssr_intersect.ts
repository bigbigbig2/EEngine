import { FOG_TYPES_AND_SAMPLING_WGSL } from "../fog.js";
import { CLOSURE_PIXEL_FLAG_SLAB2, SPARSE_CLOSURE_POOL_READ_WGSL } from "../../gpu/SparseTileClosurePoolAbi.js";
import { OPAQUE_DEFERRED_FLAG_COAT } from "../deferred_surface_read.js";
import {
  REFL_FAST_CHUNK_SIZE,
  REFL_TRACE_DIAGNOSTICS,
  REFL_HIT_KIND,
  REFL_HIT_LIGHT_MAX_HITS,
  REFL_HITLIGHT_CHUNK_SIZE,
  REFL_HITLIGHT_MAX_CHUNKS,
  REFL_HYB_TEX_AUX_OFFSET,
  REFL_HYB_TEX_COUNT_OFFSET,
  REFL_HYB_TEX_LIST_OFFSET,
  REFL_L23_TEX_B1_SLOT,
  REFL_L23_TEX_B32_SLOT,
  REFL_L23_TEX_B64_SLOT,
  REFL_L23_TEX_CNT_SLOT,
  REFL_L23_TEX_STATE_SLOT,
  REFL_SECONDARY_POOL_WGSL,
  REFL_TEX_MAX_BATCHES,
  REFL_TEX_MICRO_BATCH,
  SSSR_INDIRECT_LAYOUT_WGSL
} from "../../render/reflections/SssrAbi.js";
import {
  REFL_OCT8_CODEC_WGSL,
  SSSR_FRAME_WGSL,
  SSSR_MATH_WGSL,
  SSSR_VNDF_WGSL
} from "./sssr_common.js";
import {
  REFL_CHUNK_AND_QUEUE_WGSL,
  REFL_CWBVH_SHADED_WGSL,
  reflCwbvhDirectEvalWgsl,
  reflCwbvhDirectShadowWgsl,
  reflCwbvhMirrorBounceWgsl,
  reflCwbvhResolveAttrsWgsl,
  reflScatterTexMatWgsl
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
  reflScatterTexMatWgsl,
  reflCwbvhDirectEvalWgsl,
  reflCwbvhDirectShadowWgsl,
  reflCwbvhMirrorBounceWgsl
};

const REFL_MEDIA_AND_OCT_HELPERS_WGSL = (air: boolean, fog: boolean): string => /* wgsl */ `
struct ReflGiProbeGeom {
  positionDepth: vec4f,
  normalValid: vec4f,
}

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
`;

const REFL_WRITE_OUTPUT_WGSL = /* wgsl */ `
fn refl_write_raw_output(
  is_secondary: bool,
  trace_idx: u32,
  trace_xy: vec2u,
  sub: u32,
  rad709: vec3f,
  conf: f32,
  dist_m: f32,
  is_sky: bool,
  is_sdf: bool,
  sky_frac: f32,
  hit_ordinal: u32,
  exp_cur: f32
) {
  let rad2020 = clamp(sssr_to2020(rad709 * exp_cur), vec3f(0.0), vec3f(65000.0));
  let packed_rad = refl_pack_rad_u32(rad2020, conf > 0.001);
  if (!is_secondary) {
    raw_and_aux[trace_idx] = vec2u(
      packed_rad,
      refl_pack_shade_aux(sub, dist_m, is_sky, is_sdf, sky_frac, hit_ordinal)
    );
  } else {
    let tiles_x = secondary_base[2];
    let tiles_y = (secondary_base[1] + 7u) >> 3u;
    let tiles_total = max(tiles_x * tiles_y, 1u);
    let tile_xy = trace_xy >> vec2u(3u);
    let tile_idx = tile_xy.y * tiles_x + tile_xy.x;
    let bank = refl_sec_write_bank();
    let slot = secondary_base[4u + bank * tiles_total + tile_idx];
    let max_sec = secondary_base[3];
    if (slot < max_sec) {
      let w = refl_secondary_pool_word_bank(trace_xy, tiles_x, secondary_base[1], max_sec, slot, bank);
      if (w != 0u && w < arrayLength(&secondary_base)) {
        secondary_base[w] = packed_rad;
      }
    }
  }
}
`;

/**
 * Scope 388 Dispatch 1 (`Refl/ClassifyBinHist` — M4 Zero-`work_surface`, Full-Rate Interleaved):
 *   - Runs on `trace_dims` (`960x540` @ 1080p 2x2 full-rate, `643x724` @ 0.67x 2x1 full-rate, `960x540` @ 4GB low-rate).
 *   - Checks deterministic jittered `sub_default` first, falling back to remaining pixels in its block on edges/silhouettes.
 *   - Dual-lobe clearcoat `secondary_base` extended to `base_alpha < max_alpha` (not hard-cut at r < 0.22),
 *     stored in lock-free ping-ponged `secondary_tile_map[write_bank]` + `secondary_pool[write_bank]`.
 *   - Compact 32 KiB blue-noise + Dupuy 2023 Bounded Spherical-Cap GGX VNDF + 64-Bin LDS histogram.
 */
export function reflClassifyBinHistWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_VNDF_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(2) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(3) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(4) var final_depth: texture_depth_2d;
@group(0) @binding(5) var depth_hierarchy: texture_2d<f32>;
@group(0) @binding(6) var work_identity: texture_2d<u32>;
@group(0) @binding(7) var<storage, read> noise_tables: array<u32>;

@group(1) @binding(0) var<storage, read_write> active_tiles_out: array<u32>;
@group(1) @binding(1) var<storage, read_write> raw_and_aux: array<vec2u>;
@group(1) @binding(2) var<storage, read_write> counts: array<atomic<u32>>;
@group(1) @binding(3) var virtual_motion_clear: texture_storage_2d<rgba16float, write>;
@group(1) @binding(4) var radiance_clear: texture_storage_2d<r32uint, write>;
@group(1) @binding(5) var<storage, read_write> secondary_base: array<u32>;
@group(1) @binding(6) var<storage, read_write> debug_values: array<f32>;

var<workgroup> wg_tile_active: atomic<u32>;
var<workgroup> wg_tile_dual_sharp: atomic<u32>;
var<workgroup> wg_sec_slot: u32;
var<workgroup> wg_clear_vmotion: u32;
var<workgroup> wg_bin_hist: array<atomic<u32>, 64>; // 256 B LDS single-pass 64-bin histogram

struct SssrCandidate {
  normal: vec3f,
  base_normal: vec3f,
  alpha: f32,
  base_alpha_prime: f32,
  z: f32,
  lobe: u32,
  eligible: bool,
  dual_sharp: bool,
}

fn sssr_read_mrt_candidate(pixel: vec2u, revert_sec_narrow: bool) -> SssrCandidate {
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
  let base_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
  if (has_coat_flag) {
    var s1 = ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
    if (closure_pool_active()) {
      s1 = closure_pool_load_slab1(pixel);
    }
    let wc = deferred_decode_water_coat(rt2.y);
    let coat_w = select(wc.x, closure_slab1_coat_weight(s1), s1.valid);
    base_r = deferred_decode_roughness(textureLoad(gbuf_rt1, vec2i(pixel), 0).a);
    base_alpha = base_r * base_r;
    if (coat_w > 0.02) {
      let coat_r = select(wc.y, closure_slab1_coat_roughness(s1), s1.valid);
      let coat_alpha = coat_r * coat_r;
      if (coat_alpha < max_alpha) {
        c.normal = select(base_n, closure_slab1_coat_normal(s1, base_n), s1.valid);
        c.base_normal = base_n;
        c.alpha = coat_alpha;
        c.base_alpha_prime = base_alpha;
        c.lobe = 1u;
        c.eligible = true;
        c.z = z;
        // M4 Task 5: trace clearcoat secondary_base across full reflection roughness range (not cut at r < 0.22!).
        c.dual_sharp = select(
          base_alpha < max_alpha,
          (coat_r < 0.22) && (base_r < 0.22) && (base_alpha < max_alpha),
          revert_sec_narrow
        );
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
  if (lane == 0u) {
    atomicStore(&wg_tile_active, 0u);
    atomicStore(&wg_tile_dual_sharp, 0u);
    wg_sec_slot = 0xffffffffu;
    wg_clear_vmotion = 0u;
  }
  workgroupBarrier();

  let tdims = refl_trace_dims();
  let trace_xy = group.xy * 8u + local_id.xy;
  let in_bounds = all(trace_xy < tdims);
  let tm = refl_trace_mode();
  let rate = refl_work_rate();
  let force_clear = (frame.work.w & 4u) != 0u;
  let revert_sec_narrow = (frame.work.z & ${REFL_TRACE_DIAGNOSTICS["revert.m4-secondary-producer"]}u) != 0u;

  var chosen_sub = 0u;
  var chosen_pixel = vec2u(0u);
  var chosen: SssrCandidate;
  var trace_idx = 0u;
  var view_origin = vec3f(0.0);
  var view_depth = 0.0;

  if (in_bounds) {
    trace_idx = refl_trace_index(trace_xy);
    chosen_sub = refl_default_sub(trace_xy, frame.state.x);
    chosen_pixel = refl_trace_to_full_pixel(trace_xy, chosen_sub);

    var skip_sky = false;
    if (tm == 2u || rate == 2u) {
      let hzb_dims = textureDimensions(depth_hierarchy, 0);
      if (all(trace_xy < hzb_dims)) {
        let hzb = textureLoad(depth_hierarchy, vec2i(trace_xy), 0).xy;
        if (!(hzb.y > 0.0)) {
          skip_sky = true;
        }
      }
    }

    if (!skip_sky) {
      chosen = sssr_read_mrt_candidate(chosen_pixel, revert_sec_narrow);
      if (!chosen.eligible && (tm >= 1u || rate == 2u)) {
        let sub_limit = select(2u, 4u, tm == 2u || rate == 2u);
        var best_z = -1.0;
        var best_alpha = 1.0e9;
        for (var s = 0u; s < sub_limit; s++) {
          if (s == chosen_sub) {
            continue;
          }
          let cand_px = refl_trace_to_full_pixel(trace_xy, s);
          let c = sssr_read_mrt_candidate(cand_px, revert_sec_narrow);
          if (c.eligible && (c.z > best_z + 1e-5 || (abs(c.z - best_z) <= 1e-5 && c.alpha < best_alpha))) {
            best_z = c.z;
            best_alpha = c.alpha;
            chosen = c;
            chosen_sub = s;
            chosen_pixel = cand_px;
          }
        }
      }
    }

    if (chosen.eligible) {
      let uv = sssr_uv(vec2i(chosen_pixel));
      view_origin = sssr_unproject(vec3f(uv, chosen.z), frame.inv_projection);
      view_depth = abs(view_origin.z);
      atomicOr(&wg_tile_active, 1u);
      if (chosen.dual_sharp) {
        atomicOr(&wg_tile_dual_sharp, 1u);
      }
    } else {
      raw_and_aux[trace_idx] = vec2u(REFL_RADIANCE_INVALID, 0u);
    }
  }

  workgroupBarrier();

  let tile_idx = group.y * frame.capacity.x + group.x;
  let tiles_x = secondary_base[2];
  let tiles_y = (secondary_base[1] + 7u) >> 3u;
  let tiles_total = max(tiles_x * tiles_y, 1u);
  let max_sec = secondary_base[3];
  let w_bank = refl_sec_write_bank();
  let r_bank = 1u - w_bank;

  if (lane == 0u) {
    let tile_active = atomicLoad(&wg_tile_active) != 0u;
    if (tile_idx < tiles_total) {
      let prev_slot = secondary_base[4u + r_bank * tiles_total + tile_idx];
      if (tile_active) {
        var sec_slot = 0x7fffffffu;
        if (atomicLoad(&wg_tile_dual_sharp) != 0u) {
          let claimed = atomicAdd(&counts[3], 1u);
          if (claimed < max_sec) {
            sec_slot = claimed;
            let sky_row_words = (secondary_base[0] + 3u) >> 2u;
            let sky_words = sky_row_words * secondary_base[1];
            let list_off = 4u + tiles_total * 2u + max_sec * 128u + sky_words + claimed;
            if (list_off < arrayLength(&secondary_base)) {
              secondary_base[list_off] = (group.x & 0xffffu) | ((group.y & 0xffffu) << 16u);
            }
          }
        }
        secondary_base[4u + w_bank * tiles_total + tile_idx] = sec_slot;
        wg_sec_slot = sec_slot;
        wg_clear_vmotion = 0u;
      } else {
        secondary_base[4u + w_bank * tiles_total + tile_idx] = 0xffffffffu;
        wg_sec_slot = 0xffffffffu;
        wg_clear_vmotion = select(0u, 1u, prev_slot != 0xffffffffu || force_clear);
      }
    } else {
      wg_sec_slot = 0xffffffffu;
      wg_clear_vmotion = 0u;
    }
  }
  workgroupBarrier();

  let tile_sec_slot = wg_sec_slot;
  let tile_active_flag = atomicLoad(&wg_tile_active) != 0u;
  if (in_bounds && !tile_active_flag && wg_clear_vmotion != 0u) {
    let hdims = refl_half_dims();
    let half_xy = select(trace_xy, vec2u(trace_xy.x, trace_xy.y >> 1u), tm == 1u);
    if (all(half_xy < hdims)) {
      textureStore(virtual_motion_clear, vec2i(half_xy), vec4f(0.0));
    }
    let sub_limit = select(select(1u, 2u, tm == 1u), 4u, tm == 2u);
    for (var s = 0u; s < sub_limit; s++) {
      let w_xy = refl_trace_to_work(trace_xy, s);
      textureStore(radiance_clear, vec2i(w_xy), vec4u(REFL_RADIANCE_INVALID, 0u, 0u, 0u));
      if (frame.state.w == 3u) {
        let w_idx = sssr_work_index(w_xy);
        if (w_idx < arrayLength(&debug_values)) {
          debug_values[w_idx] = 1.0;
        }
      }
    }
  }

  if (in_bounds && chosen.eligible) {
    let view_normal = sssr_normalize((frame.view * vec4f(chosen.normal, 0.0)).xyz);
    let bn_p = chosen_pixel & vec2u(127u);
    let bn_idx = bn_p.y * 128u + bn_p.x;
    let rnd = refl_blue_noise_from_word(noise_tables[bn_idx >> 1u], bn_idx, frame.state.x);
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
      sec_flag = (1u << 9u) | ((sec_bin & 0x3fu) << 10u);
      let sw = refl_secondary_pool_word_bank(trace_xy, tiles_x, secondary_base[1], max_sec, tile_sec_slot, w_bank);
      if (sw != 0u && sw < arrayLength(&secondary_base)) {
        secondary_base[sw] = pack2x16snorm(clamp(deferred_oct_encode(base_wd), vec2f(-1.0), vec2f(1.0)));
      }
    }
    let packed_dir = pack2x16snorm(clamp(deferred_oct_encode(world_dir), vec2f(-1.0), vec2f(1.0)));
    // aux.y before shading: [0..5]=bin, [6..7]=sub, [8]=traced, [9]=has_sec, [10..15]=sec_bin, [16]=is_coat
    raw_and_aux[trace_idx] = vec2u(
      packed_dir,
      (bin & 0x3fu) | ((chosen_sub & 3u) << 6u) | (1u << 8u) | sec_flag | ((chosen.lobe & 1u) << 16u)
    );
  }

  if (in_bounds && tile_sec_slot < max_sec && !(chosen.eligible && chosen.dual_sharp)) {
    let sw = refl_secondary_pool_word_bank(trace_xy, tiles_x, secondary_base[1], max_sec, tile_sec_slot, w_bank);
    if (sw != 0u && sw < arrayLength(&secondary_base)) {
      secondary_base[sw] = REFL_RADIANCE_INVALID;
    }
  }

  workgroupBarrier();

  let bin_cnt = atomicLoad(&wg_bin_hist[lane]);
  if (bin_cnt > 0u) {
    atomicAdd(&counts[4u + lane], bin_cnt);
  }
  if (lane == 0u && tile_active_flag) {
    let tile_slot = atomicAdd(&counts[0], 1u);
    if (tile_slot < arrayLength(&active_tiles_out)) {
      active_tiles_out[tile_slot] = (group.x & 0xffffu) | ((group.y & 0xffffu) << 16u);
    }
  }
}
`;
}

/**
 * Scope 388 Dispatch 2 (`Refl/Prefix64`): Single-WG 64-lane exclusive scan over primary 64-bin counts
 * and indirect dispatch preparation for `BinScatter`, `TraceHiz`, and `Denoise` / `À-Trous`.
 */
export function reflPrefix64Wgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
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
  counts[72u + lane] = excl;
  counts[136u + lane] = excl;

  if (lane == 63u) {
    let total_rays = min(wg_scan[63], frame.capacity.w);
    counts[68] = total_rays;

    let max_x = max(frame.capacity.y, 1u);
    let active_tiles = counts[0];
    let dt_x = min(active_tiles, max_x);
    let dt_y = select(0u, (active_tiles + max(dt_x, 1u) - 1u) / max(dt_x, 1u), active_tiles != 0u);
    let tm = refl_trace_mode();
    let sub_z = select(select(1u, 2u, tm == 1u), 4u, tm == 2u);
    args.denoise_args = vec4u(dt_x, dt_y, select(0u, sub_z, active_tiles != 0u), active_tiles);
    args.scatter_args = vec4u(dt_x, dt_y, select(0u, 1u, active_tiles != 0u), active_tiles);

    let trace_groups = (total_rays + 63u) / 64u;
    let tr_x = min(trace_groups, max_x);
    let tr_y = select(0u, (trace_groups + max(tr_x, 1u) - 1u) / max(tr_x, 1u), trace_groups != 0u);
    args.trace_args = vec4u(tr_x, tr_y, select(0u, 1u, trace_groups != 0u), total_rays);
    args.cwbvh_args = vec4u(0u);
    args.sdf_args = vec4u(0u);
    args.compact_args = vec4u(0u);
    args.world_shade_args = vec4u(0u);
    args.hitlight_args = vec4u(0u);
    let sec_tiles = counts[3];
    let st_x = min(sec_tiles, max_x);
    let st_y = select(0u, (sec_tiles + max(st_x, 1u) - 1u) / max(st_x, 1u), sec_tiles != 0u);
    args.sec_denoise_args = vec4u(st_x, st_y, select(0u, 1u, sec_tiles != 0u), sec_tiles);
  }
}
`;
}

/**
 * Scope 388 Dispatch 3 (`Refl/BinScatter`): Ultra-lean workgroup-batched 64-Bin scatter of self-contained
 * `ray_entry = (trace_idx | sub<<22 | bin64<<24 | sec<<30)` into `ray_miss_buf[0..total_rays-1]`.
 */
export function reflBinScatterWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read> active_tiles: array<u32>;
@group(0) @binding(2) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(3) var<storage, read> raw_and_aux: array<vec2u>;
@group(0) @binding(4) var<storage, read_write> counts: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> ray_miss_buf: array<u32>;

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

  let tdims = refl_trace_dims();
  let packed_tile = active_tiles[tile_idx];
  let tile_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
  let trace_xy = tile_xy * 8u + local_id.xy;
  let valid = all(trace_xy < tdims);
  var trace_idx = 0u;
  var sub = 0u;
  var has_primary = false;
  var has_secondary = false;
  var p_bin = 0u;
  var s_bin = 0u;
  var p_local = 0u;
  var s_local = 0u;

  if (valid) {
    trace_idx = refl_trace_index(trace_xy);
    let aux_y = raw_and_aux[trace_idx].y;
    has_primary = (aux_y & (1u << 8u)) != 0u;
    has_secondary = (aux_y & (1u << 9u)) != 0u;
    sub = (aux_y >> 6u) & 3u;
    if (has_primary) {
      p_bin = aux_y & 0x3fu;
      p_local = atomicAdd(&wg_bin_cnt[p_bin], 1u);
    }
    if (has_secondary) {
      s_bin = (aux_y >> 10u) & 0x3fu;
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
      ray_miss_buf[dst] = refl_pack_ray_entry(trace_idx, sub, p_bin, false);
    }
  }
  if (has_secondary) {
    let dst = wg_bin_base[s_bin] + s_local;
    if (dst < cap) {
      ray_miss_buf[dst] = refl_pack_ray_entry(trace_idx, sub, s_bin, true);
    }
  }
}
`;
}

/**
 * Scope 184 Dispatch 1 (`Refl/TraceHiz` — Fused Hi-Z + Inline Screen Shade + 64-Bin Miss Histogram):
 *   - Eliminates `hit_records` buffer (`4.4 MiB`) and separate `Refl/ShadeScreen` pass!
 *   - Strong on-screen Hi-Z hits shade directly from `prev_lit_hdr` + aerial/fog media into `raw_and_aux`.
 *   - World misses push into `hit_work_unsorted` and accumulate workgroup 64-Bin histogram `counts[200..263]`
 *     so `CompactWorldMiss64Bin` delivers 100% direction-coherent warps to `TraceCwbvh8`!
 *   - Routes ALL eligible misses (`alpha < max_alpha`) to CWBVH-8 when CWBVH-8 is leased (unless `revert.m4-roughness-c1`).
 *   - Strictly 8 storage buffers total (legal on minimum-spec WebGPU devices!).
 */
export function reflTraceHizGeomWgsl(air = false, fog = false): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_VNDF_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${giWorldEnvironmentWgsl(air)}
${fog && air ? FOG_TYPES_AND_SAMPLING_WGSL : ""}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(2) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(3) var final_depth: texture_depth_2d;
@group(0) @binding(4) var depth_hierarchy: texture_2d<f32>;
@group(0) @binding(5) var work_identity: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(7) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(8) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(9) var prev_lit_hdr: texture_2d<f32>;
@group(0) @binding(10) var prev_lit_depth: texture_2d<f32>;
@group(0) @binding(11) var linear_sampler: sampler;
@group(0) @binding(12) var<storage, read> ray_miss_buf: array<u32>;

@group(2) @binding(0) var gi_oct_filtered: texture_2d<f32>;
@group(2) @binding(1) var<storage, read> gi_probe_geom: array<ReflGiProbeGeom>;
@group(2) @binding(8) var env_specular_atlas: texture_2d<f32>;
${air ? `@group(2) @binding(6) var air_aerial_lut: texture_3d<f32>;` : ""}
${
  fog && air
    ? `
@group(2) @binding(9) var<uniform> fog_params: FogParameters;
@group(2) @binding(10) var fog_scatter_3d: texture_3d<f32>;
@group(2) @binding(11) var sky_irradiance_lut: texture_2d<f32>;
`
    : ""
}

@group(3) @binding(0) var<storage, read_write> raw_and_aux: array<vec2u>;
@group(3) @binding(1) var<storage, read_write> hit_work_unsorted: array<u32>;
@group(3) @binding(2) var<storage, read_write> counts: array<atomic<u32>>;
@group(3) @binding(3) var<storage, read_write> secondary_base: array<u32>;

${REFL_MEDIA_AND_OCT_HELPERS_WGSL(air, fog)}
${REFL_WRITE_OUTPUT_WGSL}

var<workgroup> wg_miss_hist: array<atomic<u32>, 64>; // 256 B LDS post-Hi-Z 64-bin miss histogram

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
  let max_steps = select(frame.capacity.z, min(frame.capacity.z, 28u), is_rough);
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
  let has_cwbvh8 = (u32(frame.physical.w + 0.5) & 2u) != 0u;
  let rt2 = textureLoad(gbuf_rt2, pixel, 0).xy;
  if (deferred_is_valid_pixel(rt2.y, frame.dimensions.w)) {
    let hit_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
    let max_ndot = select(0.0, -0.02, has_cwbvh8);
    if (dot(hit_normal, world_direction) > max_ndot) {
      return 0.0;
    }
  }
  let surface = sssr_unproject(vec3f(hit.position.xy, z), frame.inv_projection);
  let ray_hit = sssr_unproject(hit.position, frame.inv_projection);
  let error_distance = length(surface - ray_hit);
  let fov = 0.05 * vec2f(f32(frame.dimensions.y) / f32(frame.dimensions.x), 1.0);
  let border = smoothstep(vec2f(0.0), fov, hit.position.xy) *
    (1.0 - smoothstep(vec2f(1.0) - fov, vec2f(1.0), hit.position.xy));
  // When exact 3D CWBVH-8 fallback is resident, tighten HiZ slab thickness so thin handrails & moldings
  // at 0.67x never accept false distant behind-surface / sky hits; hand marginal misses cleanly to CWBVH-8.
  let eff_thickness = select(
    max(frame.settings.y, abs(ray_hit.z) * 0.025),
    clamp(abs(ray_hit.z) * 0.012, 0.025, 0.12),
    has_cwbvh8
  );
  let confidence = 1.0 - smoothstep(0.0, eff_thickness, error_distance);
  return border.x * border.y * confidence * confidence;
}

fn sssr_endpoint_length(hit: SssrHit, view_origin: vec3f) -> f32 {
  if (hit.endpoint_valid == 0u || !sssr_finite3(hit.position)) {
    return -1.0;
  }
  let world_endpoint = frame.inv_view_projection * vec4f(
    hit.position.xy * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), hit.position.z, 1.0);
  if (!sssr_finite3(world_endpoint.xyz) || !(abs(world_endpoint.w) > 0.0) || !(abs(world_endpoint.w) <= 3.402823466e38)) {
    return -1.0;
  }
  let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
  let distance = length(world_endpoint.xyz / world_endpoint.w - world_origin);
  if (!(distance >= 0.0) || !(distance <= 3.402823466e38)) {
    return -1.0;
  }
  return min(distance, 65000.0);
}

fn refl_sample_prev_lit_hiz(hit_world: vec3f, cone_radius: f32) -> vec4f {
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
  let rel_tol = clamp(0.06 + 0.0025 * prev_clip.w, 0.06, 0.18);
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
  // Depth-guarded 2x2 bilinear on sharp depth edges: prevents BOTH foreground silhouette bleeding AND
  // nearest-neighbor staircase waves on reflected horizontal cove LED strips along stepping stones!
  var s: vec4f;
  if (lod < 0.5 && center_pz > 0.0) {
    let pz_l = textureLoad(prev_lit_depth, clamp(best_cell + vec2i(-1, 0), vec2i(0), max_cell), 0).x;
    let pz_r = textureLoad(prev_lit_depth, clamp(best_cell + vec2i(1, 0), vec2i(0), max_cell), 0).x;
    let pz_u = textureLoad(prev_lit_depth, clamp(best_cell + vec2i(0, -1), vec2i(0), max_cell), 0).x;
    let pz_d = textureLoad(prev_lit_depth, clamp(best_cell + vec2i(0, 1), vec2i(0), max_cell), 0).x;
    let max_dz = max(
      max(abs(pz_l - center_pz) / max(center_pz, pz_l), abs(pz_r - center_pz) / max(center_pz, pz_r)),
      max(abs(pz_u - center_pz) / max(center_pz, pz_u), abs(pz_d - center_pz) / max(center_pz, pz_d))
    );
    if (max_dz > 0.04) {
      let f_lit = lit_pos - vec2f(0.5);
      let c00 = clamp(vec2i(floor(f_lit)), vec2i(0), max_cell);
      let c10 = clamp(c00 + vec2i(1, 0), vec2i(0), max_cell);
      let c01 = clamp(c00 + vec2i(0, 1), vec2i(0), max_cell);
      let c11 = clamp(c00 + vec2i(1, 1), vec2i(0), max_cell);
      let fr = clamp(f_lit - vec2f(c00), vec2f(0.0), vec2f(1.0));
      let d00 = textureLoad(prev_lit_depth, c00, 0).x;
      let d10 = textureLoad(prev_lit_depth, c10, 0).x;
      let d01 = textureLoad(prev_lit_depth, c01, 0).x;
      let d11 = textureLoad(prev_lit_depth, c11, 0).x;
      let w00 = select(0.0, (1.0 - fr.x) * (1.0 - fr.y), d00 > 0.0 && abs(d00 - center_pz) <= max(center_pz, d00) * 0.04);
      let w10 = select(0.0, fr.x * (1.0 - fr.y), d10 > 0.0 && abs(d10 - center_pz) <= max(center_pz, d10) * 0.04);
      let w01 = select(0.0, (1.0 - fr.x) * fr.y, d01 > 0.0 && abs(d01 - center_pz) <= max(center_pz, d01) * 0.04);
      let w11 = select(0.0, fr.x * fr.y, d11 > 0.0 && abs(d11 - center_pz) <= max(center_pz, d11) * 0.04);
      let ws = w00 + w10 + w01 + w11;
      if (ws > 1.0e-5) {
        s = (
          textureLoad(prev_lit_hdr, c00, 0) * w00 +
          textureLoad(prev_lit_hdr, c10, 0) * w10 +
          textureLoad(prev_lit_hdr, c01, 0) * w01 +
          textureLoad(prev_lit_hdr, c11, 0) * w11
        ) / ws;
      } else {
        s = textureLoad(prev_lit_hdr, best_cell, 0);
      }
    } else {
      s = textureSampleLevel(prev_lit_hdr, linear_sampler, prev_uv, lod);
    }
  } else {
    s = textureSampleLevel(prev_lit_hdr, linear_sampler, prev_uv, lod);
  }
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

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  atomicStore(&wg_miss_hist[lane], 0u);
  workgroupBarrier();

  let ray_idx = (group.y * groups.x + group.x) * 64u + lane;
  if (ray_idx < work_args.trace_args.w && ray_idx < frame.capacity.w) {
    let entry = ray_miss_buf[ray_idx];
    let trace_idx = refl_entry_trace_idx(entry);
    let sub = refl_entry_sub(entry);
    let bin64 = refl_entry_bin64(entry);
    let is_secondary = refl_entry_is_secondary(entry);
    let tdims = refl_trace_dims();
    let trace_xy = vec2u(trace_idx % tdims.x, trace_idx / tdims.x);
    let chosen_pixel = refl_trace_to_full_pixel(trace_xy, sub);
    let chosen_z = textureLoad(final_depth, vec2i(chosen_pixel), 0);
    let uv = sssr_uv(vec2i(chosen_pixel));
    let origin = vec3f(uv, chosen_z);
    let view_origin = sssr_unproject(origin, frame.inv_projection);
    let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
    let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
    var chosen_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
    let base_r = deferred_decode_roughness(textureLoad(gbuf_rt1, vec2i(chosen_pixel), 0).a);
    var chosen_alpha = base_r * base_r;
    if (!is_secondary && frame.physical.y > 0.5 && (rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u) {
      var s1 = ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
      if (closure_pool_active()) {
        s1 = closure_pool_load_slab1(chosen_pixel);
      }
      let wc = deferred_decode_water_coat(rt2.y);
      let coat_w = select(wc.x, closure_slab1_coat_weight(s1), s1.valid);
      if (coat_w > 0.02) {
        let coat_r = select(wc.y, closure_slab1_coat_roughness(s1), s1.valid);
        let coat_a = coat_r * coat_r;
        if (coat_a < frame.settings.x) {
          chosen_normal = select(chosen_normal, closure_slab1_coat_normal(s1, chosen_normal), s1.valid);
          chosen_alpha = coat_a;
        }
      }
    }

    var world_dir: vec3f;
    if (!is_secondary) {
      world_dir = deferred_oct_decode(unpack2x16snorm(raw_and_aux[trace_idx].x));
    } else {
      let tiles_x = secondary_base[2];
      let tiles_y = (secondary_base[1] + 7u) >> 3u;
      let tiles_total = max(tiles_x * tiles_y, 1u);
      let tile_idx = (trace_xy.y >> 3u) * tiles_x + (trace_xy.x >> 3u);
      let bank = refl_sec_write_bank();
      let slot = secondary_base[4u + bank * tiles_total + tile_idx];
      let sec_word = refl_secondary_pool_word_bank(trace_xy, tiles_x, secondary_base[1], secondary_base[3], slot, bank);
      if (sec_word != 0u) {
        world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
      } else {
        let base_vn = sssr_normalize((frame.view * vec4f(chosen_normal, 0.0)).xyz);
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

    let hit_px = vec2i(sssr_clamp(vec2i(hit.position.xy * vec2f(frame.dimensions.xy))));
    let world_flags = u32(frame.physical.w + 0.5);
    let has_sdf = (world_flags & 1u) != 0u;
    let has_cwbvh8 = (world_flags & 2u) != 0u;
    let revert_c1 = (frame.work.w & 256u) != 0u;
    let chosen_r = sqrt(max(chosen_alpha, 0.0));
    let exp_cur = current_exposure[0];

    // Conductor hits whose specular BRDF is strongly view-dependent cannot reuse camera-angle prev_lit_hdr:
    //  1) Sharp mirrors (r < 0.22): route to CWBVH-8 HitLight + 4-hop mirror bounce;
    //  2) Sunlit conductors (r < 0.80 & dot(hit_n, sun_dir) > 0.02): route to CWBVH-8 DirectEval + DirectShadow
    //     so direct sun GGX specular is evaluated from the reflection ray's view angle (-world_dir) instead of
    //     camera view angle (fixes grazing reflection loss off sunlit metal panels without relighting shaded mirrors!).
    var glossy_metal_relight = false;
    let cwbvh_eligible = has_cwbvh8 && (!revert_c1 || chosen_alpha < 0.09);
    if (confidence >= 0.85 && cwbvh_eligible) {
      let hit_rt1 = textureLoad(gbuf_rt1, hit_px, 0);
      let hit_f0_sqrt = max(hit_rt1.r, max(hit_rt1.g, hit_rt1.b));
      let hit_r = deferred_decode_roughness(hit_rt1.a);
      var hit_sunlit_metal = false;
      ${
        air
          ? `if (hit_f0_sqrt > 0.5 && hit_r <= 0.95) {
        let hit_rt2 = textureLoad(gbuf_rt2, hit_px, 0).xy;
        if (deferred_is_valid_pixel(hit_rt2.y, frame.dimensions.w)) {
          let hit_n = deferred_oct_decode(unpack2x16snorm(hit_rt2.x));
          hit_sunlit_metal = dot(hit_n, atmosphere.sun_direction_world) > 0.02;
        }
      }`
          : ""
      }
      glossy_metal_relight = hit_f0_sqrt > 0.5 && (hit_r < 0.22 || hit_sunlit_metal || (chosen_r < 0.12 && hit_r <= 0.50));
    }

    var shaded_inline = false;
    var rad709 = vec3f(0.0);
    var out_conf = 0.0;
    var out_dist = -1.0;
    var out_sky = false;
    var out_sky_frac = 0.0;
    var out_ord = 0xffffffu;

    if (confidence >= 0.85 && !glossy_metal_relight) {
      let hit_z = textureLoad(final_depth, hit_px, 0);
      let hit_uv = sssr_uv(hit_px);
      if (hit_z > 0.0 && hit_z <= 1.0) {
        let hit_clip_inv = frame.inv_view_projection * vec4f(hit_uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), hit_z, 1.0);
        let hit_world = hit_clip_inv.xyz / hit_clip_inv.w;
        let cone_r = max(distance, 0.05) * (0.5 * chosen_r * chosen_r);
        let prev_s = refl_sample_prev_lit_hiz(hit_world, cone_r);
        if (prev_s.a > 0.01) {
          rad709 = refl_apply_media(world_origin, hit_world, hit_uv, distance, prev_s.rgb);
          out_conf = confidence;
          out_dist = distance;
          let id = textureLoad(work_identity, hit_px, 0).x;
          if (id >= 1u && id < 0x3ffeu) {
            out_ord = id - 1u;
          }
          shaded_inline = true;
        }
      }
    }

    if (!shaded_inline && !has_cwbvh8 && !has_sdf && confidence <= 0.0 && hit.endpoint_valid != 0u && distance >= 32.0 && world_dir.y > 0.01) {
      let far_uv = hit.position.xy;
      if (all(far_uv > vec2f(0.01)) && all(far_uv < vec2f(0.99))) {
        let far_px = sssr_clamp(vec2i(far_uv * vec2f(frame.dimensions.xy)));
        let z0 = textureLoad(final_depth, far_px, 0);
        let z1 = textureLoad(final_depth, sssr_clamp(far_px + vec2i(2, 0)), 0);
        let z2 = textureLoad(final_depth, sssr_clamp(far_px - vec2i(2, 0)), 0);
        let z3 = textureLoad(final_depth, sssr_clamp(far_px + vec2i(0, 2)), 0);
        let z4 = textureLoad(final_depth, sssr_clamp(far_px - vec2i(0, 2)), 0);
        if (max(z0, max(max(z1, z2), max(z3, z4))) <= 0.0) {
          if (textureDimensions(environment_map, 0).x > 1u || ${air ? "true" : "false"}) {
            rad709 = max(gi_environment(world_origin, world_dir), vec3f(0.0));
          } else if (textureDimensions(env_specular_atlas, 0).x > 1u) {
            rad709 = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, chosen_r), vec3f(0.0));
          }
          out_conf = 1.0;
          out_sky = true;
          out_sky_frac = 1.0;
          out_dist = 512.0;
          shaded_inline = true;
        }
      }
    }

    if (!shaded_inline) {
      let cap = frame.capacity.w;
      var queued_world = false;
      if (cwbvh_eligible) {
        let slot = atomicAdd(&counts[1], 1u);
        if (slot < cap && slot < arrayLength(&hit_work_unsorted)) {
          hit_work_unsorted[slot] = entry;
          atomicAdd(&wg_miss_hist[bin64], 1u);
          queued_world = true;
        }
      } else if (has_sdf) {
        let back_idx = atomicAdd(&counts[2], 1u);
        if (back_idx < cap && (cap - 1u - back_idx) < arrayLength(&hit_work_unsorted)) {
          hit_work_unsorted[cap - 1u - back_idx] = entry;
          queued_world = true;
        }
      }
      if (!queued_world) {
        // No 3D world tracer leased (or queue saturated): shade partial screen hit + GI oct fallback inline.
        if (confidence > 0.0) {
          let hit_z = textureLoad(final_depth, hit_px, 0);
          let hit_uv = sssr_uv(hit_px);
          if (hit_z > 0.0 && hit_z <= 1.0) {
            let hit_clip_inv = frame.inv_view_projection * vec4f(hit_uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), hit_z, 1.0);
            let hit_world = hit_clip_inv.xyz / hit_clip_inv.w;
            let cone_r = max(distance, 0.05) * (0.5 * chosen_r * chosen_r);
            let prev_s = refl_sample_prev_lit_hiz(hit_world, cone_r);
            if (prev_s.a > 0.01) {
              rad709 = refl_apply_media(world_origin, hit_world, hit_uv, distance, prev_s.rgb);
              out_conf = confidence;
              out_dist = distance;
            }
          }
        }
        if (out_conf < 0.99 && frame.physical.z > 0.5) {
          let inv_oct_scale = 1.0 / clamp(exp_cur, 1.0e-4, 1.0e4);
          let gi_oct = refl_sample_gi_oct(chosen_pixel, world_origin, abs(view_origin.z), chosen_normal, world_dir, inv_oct_scale);
          if (gi_oct.a >= 0.0) {
            let oct_sky = select(
              vec3f(0.0),
              gi_oct.a * sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, chosen_r),
              gi_oct.a > 1.0e-4 && textureDimensions(env_specular_atlas, 0).x > 1u
            );
            let miss_w = 1.0 - out_conf;
            let prev_tot = max(dot(rad709, vec3f(0.2126, 0.7152, 0.0722)) * out_conf, 0.0);
            let oct_sky_l = max(dot(oct_sky, vec3f(0.2126, 0.7152, 0.0722)) * miss_w, 0.0);
            let oct_tot_l = max(dot(gi_oct.rgb + oct_sky, vec3f(0.2126, 0.7152, 0.0722)) * miss_w, 0.0);
            rad709 = rad709 * out_conf + (gi_oct.rgb + oct_sky) * miss_w;
            let denom_l = prev_tot + oct_tot_l;
            out_sky_frac = select(gi_oct.a * miss_w, clamp((prev_tot * out_sky_frac + oct_sky_l) / denom_l, 0.0, 1.0), denom_l > 1.0e-6);
            out_conf = 1.0;
            if (out_dist < 0.0) {
              out_dist = 8.0;
            }
          }
        } else if (out_conf > 0.001 && out_conf < 0.99 && frame.physical.z <= 0.5) {
          // GI-off partial screen-edge hit: blend remaining miss weight against prefiltered environment IBL
          // so refl_write_raw_output (binary valid flag) preserves smooth border fade instead of amplifying edge hits.
          var fb_env = vec3f(0.0);
          if (textureDimensions(env_specular_atlas, 0).x > 1u) {
            fb_env = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, chosen_r), vec3f(0.0));
          } else if (textureDimensions(environment_map, 0).x > 1u || ${air ? "true" : "false"}) {
            fb_env = max(gi_environment(world_origin, world_dir), vec3f(0.0));
          }
          let miss_w = 1.0 - out_conf;
          let prev_tot = max(dot(rad709, vec3f(0.2126, 0.7152, 0.0722)) * out_conf, 0.0);
          let env_tot = max(dot(fb_env, vec3f(0.2126, 0.7152, 0.0722)) * miss_w, 0.0);
          rad709 = rad709 * out_conf + fb_env * miss_w;
          let denom_l = prev_tot + env_tot;
          out_sky_frac = select(miss_w, clamp((prev_tot * out_sky_frac + env_tot) / denom_l, 0.0, 1.0), denom_l > 1.0e-6);
          out_conf = 1.0;
        }
        shaded_inline = true;
      }
    }

    if (shaded_inline) {
      refl_write_raw_output(
        is_secondary,
        trace_idx,
        trace_xy,
        sub,
        rad709,
        out_conf,
        out_dist,
        out_sky,
        false,
        out_sky_frac,
        out_ord,
        exp_cur
      );
    }
  }

  workgroupBarrier();
  let m_cnt = atomicLoad(&wg_miss_hist[lane]);
  if (m_cnt > 0u) {
    atomicAdd(&counts[200u + lane], m_cnt);
  }
}
`;
}

/**
 * Scope 184 Dispatch 2 (`Refl/PrepareWorldArgs`):
 *   - 64-lane Hillis-Steele exclusive prefix sum over `counts[200..263]` (`missBinHist[64]`) ->
 *     `counts[264..327]` (`missBinOffsets`) and `counts[328..391]` (`missBinCursors`) for TRUE 64-Bin compaction!
 *   - Populates `compact_args`, `cwbvh_args`, `sdf_args`, `world_shade_args`, and all `REFL_HITLIGHT_MAX_CHUNKS`
 *     indirect triplets (`chunk64`, `chunk32`, `chunk1`) so empty chunks do 0 GPU work!
 */
export function reflPrepareWorldArgsWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read_write> counts: array<u32>;
@group(0) @binding(2) var<storage, read_write> args: SssrIndirectWork;

var<workgroup> wg_scan: array<u32, 64>;

@compute @workgroup_size(64)
fn main(@builtin(local_invocation_index) lane: u32) {
  let c = counts[200u + lane];
  wg_scan[lane] = c;
  workgroupBarrier();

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
  counts[264u + lane] = excl;
  counts[328u + lane] = excl;

  let cap = frame.capacity.w;
  let max_x = max(frame.capacity.y, 1u);
  let cwbvh_cnt = min(counts[1], cap);
  let sdf_cnt = min(counts[2], cap - cwbvh_cnt);

  // All REFL_HITLIGHT_MAX_CHUNKS indirect triplets populated with a stride-64 loop (safe for any chunk count!).
  // Bit 13 of frame.work.w selects 36,864-ray constant-material fast chunks (<= 16 chunks) vs 9,216-ray textured chunks (<= 64).
  let use_fast = (frame.work.w & 8192u) != 0u;
  let c_size = select(REFL_HITLIGHT_CHUNK_SIZE, REFL_FAST_CHUNK_SIZE, use_fast);
  let c_max = select(REFL_HITLIGHT_MAX_CHUNKS, REFL_FAST_MAX_CHUNKS, use_fast);
  for (var ci = lane; ci < ${REFL_HITLIGHT_MAX_CHUNKS}u; ci += 64u) {
    let base = ci * c_size;
    let rem = select(0u, min(cwbvh_cnt - base, c_size), ci < c_max && cwbvh_cnt > base);
    let g64 = (rem + 63u) / 64u;
    let g32 = (rem + 31u) / 32u;
    args.chunk64[ci] = vec4u(g64, select(0u, 1u, g64 != 0u), select(0u, 1u, g64 != 0u), rem);
    args.chunk32[ci] = vec4u(g32, select(0u, 1u, g32 != 0u), select(0u, 1u, g32 != 0u), rem);
    args.chunk1[ci] = vec4u(select(0u, 1u, rem != 0u), select(0u, 1u, rem != 0u), select(0u, 1u, rem != 0u), rem);
  }
  // Slot 31 of chunk64 (unused by use_fast <= 29 chunks) carries the single-dispatch tail overflow args
  // for extreme >40k/82k world-miss scenes, eliminating 60-120 empty per-chunk UAV barriers on normal frames!
  if (lane == 31u) {
    let tail_chunks = (frame.work.w >> 28u) & 15u;
    let tail_base = tail_chunks * REFL_FAST_CHUNK_SIZE;
    let tail_rem = select(0u, cwbvh_cnt - tail_base, use_fast && tail_chunks > 0u && cwbvh_cnt > tail_base);
    let tg = (tail_rem + 63u) / 64u;
    args.chunk64[31] = vec4u(tg, select(0u, 1u, tg != 0u), select(0u, 1u, tg != 0u), tail_rem);
  }

  if (lane == 63u) {
    let c_groups = (cwbvh_cnt + 63u) / 64u;
    let cx = min(c_groups, max_x);
    let cy = select(0u, (c_groups + max(cx, 1u) - 1u) / max(cx, 1u), c_groups != 0u);
    args.cwbvh_args = vec4u(cx, cy, select(0u, 1u, c_groups != 0u), cwbvh_cnt);

    let s_groups = (sdf_cnt + 63u) / 64u;
    let sx = min(s_groups, max_x);
    let sy = select(0u, (s_groups + max(sx, 1u) - 1u) / max(sx, 1u), s_groups != 0u);
    args.sdf_args = vec4u(sx, sy, select(0u, 1u, s_groups != 0u), sdf_cnt);

    let total_miss = cwbvh_cnt + sdf_cnt;
    let m_groups = (total_miss + 63u) / 64u;
    let mx = min(m_groups, max_x);
    let my = select(0u, (m_groups + max(mx, 1u) - 1u) / max(mx, 1u), m_groups != 0u);
    args.compact_args = vec4u(mx, my, select(0u, 1u, m_groups != 0u), total_miss);
    args.world_shade_args = vec4u(sx, sy, select(0u, 1u, s_groups != 0u), sdf_cnt);

    let hl_total = min(cwbvh_cnt, ${REFL_HIT_LIGHT_MAX_HITS}u);
    let hl_g = (hl_total + 31u) / 32u;
    args.hitlight_args = vec4u(hl_g, select(0u, 1u, hl_g != 0u), select(0u, 1u, hl_g != 0u), hl_total);
  }
}
`;
}

/**
 * Scope 184 Dispatch 3 (`Refl/Compact64Bin` — TRUE 64-Bin Post-Hi-Z Miss Compaction, Task 3):
 *   - Workgroup-batched 64-Bin count-prefix-scatter from unsorted `hit_work_unsorted` into `ray_miss_buf`,
 *     guaranteeing every warp in `TraceCwbvh8` traces rays in the exact same octahedral direction & depth bin!
 *   - Also transfers SDF tail misses so `hit_work_unsorted` (`hitWorkBuf`) becomes 100% free for chunked `GiSceneHit`.
 *   - Controlled by `revert.m4-64bin-compact` (bit 9 of `frame.work.w`: flat unsorted copy for exact ABBA).
 */
export function reflCompactWorldMiss64BinWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<storage, read> hit_work_unsorted: array<u32>;
@group(0) @binding(3) var<storage, read_write> counts: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> ray_miss_buf: array<u32>;

var<workgroup> wg_bin_cnt: array<atomic<u32>, 64>;
var<workgroup> wg_bin_base: array<u32, 64>;

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  atomicStore(&wg_bin_cnt[lane], 0u);
  wg_bin_base[lane] = 0u;
  workgroupBarrier();

  let idx = (group.y * groups.x + group.x) * 64u + lane;
  let total_miss = work_args.compact_args.w;
  let cwbvh_cnt = work_args.cwbvh_args.w;
  let cap = frame.capacity.w;
  let revert_64bin = (frame.work.w & 512u) != 0u;

  var is_cwbvh = false;
  var entry = 0u;
  var bin = 0u;
  var local_off = 0u;

  if (idx < total_miss) {
    if (idx < cwbvh_cnt) {
      entry = hit_work_unsorted[idx];
      if (revert_64bin) {
        ray_miss_buf[idx] = entry;
      } else {
        is_cwbvh = true;
        bin = refl_entry_bin64(entry);
        local_off = atomicAdd(&wg_bin_cnt[bin], 1u);
      }
    } else {
      let sdf_i = idx - cwbvh_cnt;
      let tail_pos = cap - 1u - sdf_i;
      if (tail_pos < arrayLength(&hit_work_unsorted) && tail_pos < arrayLength(&ray_miss_buf)) {
        ray_miss_buf[tail_pos] = hit_work_unsorted[tail_pos];
      }
    }
  }

  workgroupBarrier();

  let bin_total = atomicLoad(&wg_bin_cnt[lane]);
  if (bin_total > 0u) {
    wg_bin_base[lane] = atomicAdd(&counts[328u + lane], bin_total);
  }
  workgroupBarrier();

  if (is_cwbvh) {
    let dst = wg_bin_base[bin] + local_off;
    if (dst < cwbvh_cnt && dst < arrayLength(&ray_miss_buf)) {
      ray_miss_buf[dst] = entry;
    }
  }
}
`;
}

/**
 * Scope 390 (`Refl/TraceCwbvh8` — Chunked 64-Bin Coherent Closest-Hit Tracer, WG=32 single-warp, Zero `work_surface`):
 *   - Consumes 64-Bin direction-coherent `ray_miss_buf[chunk_base + local_i]`.
 *   - Single 32-thread warp per workgroup (0 cross-warp barrier tail stall, 1.75 KiB LDS!).
 *   - `hybrid = true`: unified 36,864-ray macro-chunks for mixed constant+textured scenes — constant hits
 *     (`(shi_optics[matSlot].surfaceMeta.w >> 24u) != 0u`) bypass `ResolveAttrs` & `GiSceneMaterials` completely,
 *     while textured hits compact into `texList` (`hit_work_u32`) for `4,608`-ray micro-batching (0 B extra VRAM!).
 *   - Strictly 5 storage buffers in G0 + 10 in G1 = 15 <= 15!
 */
export function reflTraceWorldCwbvh8Wgsl(hybrid = false): string {
  const texListWord = REFL_HYB_TEX_LIST_OFFSET >>> 2;
  const texCountWord = REFL_HYB_TEX_COUNT_OFFSET >>> 2;
  const texAuxWord = REFL_HYB_TEX_AUX_OFFSET >>> 2;
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_VNDF_WGSL}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${giCwbvh8RefractTraceInlineWgsl(64, 1, true, 12, { leanOpaque: true, needGeoAttrs: true, allowAnyHit: false })}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<uniform> chunk: ReflChunkUniform;
@group(0) @binding(3) var<storage, read> raw_and_aux: array<vec2u>;
@group(0) @binding(4) var<storage, read> ray_miss_buf: array<u32>;
@group(0) @binding(5) var<storage, read> secondary_base: array<u32>;
@group(0) @binding(6) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(7) var final_depth: texture_depth_2d;
@group(0) @binding(8) var<storage, read_write> refl_cwbvh_geo: array<vec4u>;
@group(0) @binding(9) var<storage, read_write> hit_work_u32: ${hybrid ? "array<atomic<u32>>" : "array<vec4u>"};
${
  hybrid
    ? `
var<workgroup> wg_tex_cnt: atomic<u32>;
var<workgroup> wg_tex_base: u32;`
    : ""
}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
${
  hybrid
    ? `  if (lane == 0u) {
    atomicStore(&wg_tex_cnt, 0u);
    wg_tex_base = 0u;
  }
  workgroupBarrier();
`
    : ""
}  let local_i = (group.y * groups.x + group.x) * 64u + lane;
  let c_idx = chunk.info.x;
  let chunk_cnt = work_args.chunk64[c_idx].w;
  ${hybrid ? "var is_tex_hit = false;\n  var local_tex_off = 0u;" : ""}
  if (local_i < chunk_cnt && local_i < arrayLength(&refl_cwbvh_geo)) {
    let miss_idx = chunk.info.y + local_i;
    ${hybrid ? `let aux_w = ${texAuxWord}u + local_i * 2u;` : ""}
    if (miss_idx >= arrayLength(&ray_miss_buf)) {
      refl_cwbvh_geo[local_i] = vec4u(0u);
      ${hybrid ? `if ((aux_w + 1u) < arrayLength(&hit_work_u32)) { atomicStore(&hit_work_u32[aux_w + 1u], 0u); }` : ""}
    } else {
      let entry = ray_miss_buf[miss_idx];
      let trace_idx = refl_entry_trace_idx(entry);
      let sub = refl_entry_sub(entry);
      let is_secondary = refl_entry_is_secondary(entry);
      let tdims = refl_trace_dims();
      let trace_xy = vec2u(trace_idx % tdims.x, trace_idx / tdims.x);
      let chosen_pixel = refl_trace_to_full_pixel(trace_xy, sub);
      let chosen_z = textureLoad(final_depth, vec2i(chosen_pixel), 0);
      let uv = sssr_uv(vec2i(chosen_pixel));
      let view_origin = sssr_unproject(vec3f(uv, chosen_z), frame.inv_projection);
      let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
      let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
      let surf_n = deferred_oct_decode(unpack2x16snorm(rt2.x));

      var world_dir: vec3f;
      if (!is_secondary) {
        world_dir = deferred_oct_decode(unpack2x16snorm(raw_and_aux[trace_idx].x));
      } else {
        let tiles_x = secondary_base[2];
        let tiles_y = (secondary_base[1] + 7u) >> 3u;
        let tiles_total = max(tiles_x * tiles_y, 1u);
        let tile_idx = (trace_xy.y >> 3u) * tiles_x + (trace_xy.x >> 3u);
        let bank = refl_sec_write_bank();
        let slot = refl_secondary_read_slot(tile_idx, tiles_total, bank);
        let sec_word = refl_secondary_pool_word_bank(trace_xy, tiles_x, secondary_base[1], secondary_base[3], slot, bank);
        if (sec_word != 0u) {
          world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
        } else {
          let view_n = sssr_normalize((frame.view * vec4f(surf_n, 0.0)).xyz);
          let rv = reflect(sssr_normalize(view_origin), view_n);
          world_dir = sssr_normalize((frame.inv_view * vec4f(rv, 0.0)).xyz);
        }
      }

      let bias = clamp(0.002 + abs(view_origin.z) * 0.0004, 0.002, 0.025);
      let ray_origin = world_origin + surf_n * bias;
      let ray_mask = ${GI_CWBVH8_MASK_OPAQUE}u | ${GI_CWBVH8_MASK_ALPHA_OMM}u;
      let hit = rfr_trace_closest_hit(ray_origin, world_dir, 0.005, 512.0, ray_mask, 0xffffffffu, ${hybrid ? "false" : "chunk.info.w != 0u"}, lane);

      if (hit.hit) {
        let hit_inst = shi_instances[hit.ordinal];
        let is_dyn = select(0u, 1u, eengine_instance_motion_valid(hit_inst) && !eengine_instance_motion_identity(hit_inst));
        ${
          hybrid
            ? `let force_const = (chunk.info.w & 2u) != 0u;
        let is_const = force_const || (hit.matSlot < arrayLength(&shi_optics) && (shi_optics[hit.matSlot].surfaceMeta.w >> 24u) != 0u);
        if (is_const) {
          var hn = hit.worldNormal;
          if (dot(hn, world_dir) > 0.0) {
            hn = -hn;
          }
          refl_cwbvh_geo[local_i] = vec4u(
            bitcast<u32>(clamp(hit.hitT, 0.0, 65000.0)),
            pack2x16snorm(clamp(deferred_oct_encode(hn), vec2f(-1.0), vec2f(1.0))),
            hit.matSlot,
            (hit.ordinal & 0x00ffffffu) | 0x01000000u | (is_dyn << 25u)
          );
          if ((aux_w + 1u) < arrayLength(&hit_work_u32)) {
            atomicStore(&hit_work_u32[aux_w + 1u], 0u);
          }
        } else {
          let packedBary = pack2x16unorm(clamp(hit.baryUV, vec2f(0.0), vec2f(1.0)));
          refl_cwbvh_geo[local_i] = vec4u(
            hit.dirBase,
            (hit.leafRow << 7u) | (hit.localPrim & 127u),
            packedBary,
            (hit.ordinal & 0x00ffffffu) | 0x01000000u | (is_dyn << 25u) | 0x08000000u
          );
          if ((aux_w + 1u) < arrayLength(&hit_work_u32)) {
            atomicStore(&hit_work_u32[aux_w], bitcast<u32>(clamp(hit.hitT, 0.0, 65000.0)));
            atomicStore(&hit_work_u32[aux_w + 1u], 0u);
          }
          is_tex_hit = true;
          local_tex_off = atomicAdd(&wg_tex_cnt, 1u);
        }`
            : `if (chunk.info.w != 0u) {
          var hn = hit.worldNormal;
          if (dot(hn, world_dir) > 0.0) {
            hn = -hn;
          }
          refl_cwbvh_geo[local_i] = vec4u(
            bitcast<u32>(clamp(hit.hitT, 0.0, 65000.0)),
            pack2x16snorm(clamp(deferred_oct_encode(hn), vec2f(-1.0), vec2f(1.0))),
            hit.matSlot,
            (hit.ordinal & 0x00ffffffu) | 0x01000000u | (is_dyn << 25u)
          );
        } else {
          let packedBary = pack2x16unorm(clamp(hit.baryUV, vec2f(0.0), vec2f(1.0)));
          refl_cwbvh_geo[local_i] = vec4u(
            hit.dirBase,
            (hit.leafRow << 7u) | (hit.localPrim & 127u),
            packedBary,
            (hit.ordinal & 0x00ffffffu) | 0x01000000u | (is_dyn << 25u)
          );
          let slot_base = local_i * 12u;
          if ((slot_base + 2u) < arrayLength(&hit_work_u32)) {
            hit_work_u32[slot_base + 2u] = vec4u(bitcast<u32>(clamp(hit.hitT, 0.0, 65000.0)), 0u, 0u, 0u);
          }
        }`
        }
      } else if (hit.escaped) {
        // Bit 26 = proven sky escape (zero HitLight needed, shaded directly via gi_environment in ShadeWorldCwbvh).
        refl_cwbvh_geo[local_i] = vec4u(0u, 0u, 0u, 0x04000000u);
        ${hybrid ? `if ((aux_w + 1u) < arrayLength(&hit_work_u32)) { atomicStore(&hit_work_u32[aux_w + 1u], 0u); }` : ""}
      } else {
        refl_cwbvh_geo[local_i] = vec4u(0u);
        ${hybrid ? `if ((aux_w + 1u) < arrayLength(&hit_work_u32)) { atomicStore(&hit_work_u32[aux_w + 1u], 0u); }` : ""}
      }
    }
  }
${
  hybrid
    ? `
  workgroupBarrier();
  if (lane == 0u) {
    let wg_total = atomicLoad(&wg_tex_cnt);
    if (wg_total > 0u) {
      wg_tex_base = atomicAdd(&hit_work_u32[${texCountWord}u], wg_total);
    }
  }
  workgroupBarrier();
  if (is_tex_hit) {
    let dst = wg_tex_base + local_tex_off;
    if (dst < ${REFL_FAST_CHUNK_SIZE}u) {
      atomicStore(&hit_work_u32[${texListWord}u + dst], local_i);
    }
  }`
    : ""
}
}
`;
}

/**
 * Scope 390B (`Refl/PrepTexBatches` — 1-WG Indirect Prep for Hybrid 36,864-Ray Macro-Chunk Textured Micro-Batches):
 *   - Reads `texCount` from `hit_work_u32[REFL_HYB_TEX_COUNT_WORD]`, resets it to 0 for the next macro-chunk,
 *     and populates 8 micro-batch indirect triplets (`texBatch32`, `texBatch64`, `texBatch1`) in `l23_args[17..40]`
 *     so empty micro-batches execute 0 workgroups across ResolveAttrs, GiSceneMaterials, and ScatterTexMat!
 */
export function reflPrepTexBatchesWgsl(): string {
  const texCountWord = REFL_HYB_TEX_COUNT_OFFSET >>> 2;
  return /* wgsl */ `
struct ReflChunkUniform {
  info: vec4u,
}
@group(0) @binding(0) var<storage, read_write> hit_work_u32: array<u32>;
@group(0) @binding(1) var<storage, read_write> l23_args: array<vec4u>;
@group(0) @binding(2) var<uniform> chunk: ReflChunkUniform;

@compute @workgroup_size(${REFL_TEX_MAX_BATCHES})
fn main(@builtin(local_invocation_index) b: u32) {
  let total_tex = min(hit_work_u32[${texCountWord}u], ${REFL_FAST_CHUNK_SIZE}u);
  let base = b * ${REFL_TEX_MICRO_BATCH}u;
  let rem = select(0u, min(total_tex - base, ${REFL_TEX_MICRO_BATCH}u), total_tex > base);
  let g32 = (rem + 31u) >> 5u;
  let g64 = (rem + 63u) >> 6u;
  let nz = select(0u, 1u, rem != 0u);
  l23_args[${REFL_L23_TEX_B32_SLOT}u + b] = vec4u(g32, nz, nz, rem);
  l23_args[${REFL_L23_TEX_B64_SLOT}u + b] = vec4u(g64, nz, nz, rem);
  l23_args[${REFL_L23_TEX_B1_SLOT}u + b] = vec4u(nz, nz, nz, rem);
  l23_args[${REFL_L23_TEX_CNT_SLOT}u + b] = vec4u(rem, 0u, 0u, 0u);
  workgroupBarrier();
  if (b == 0u) {
    l23_args[${REFL_L23_TEX_STATE_SLOT}u] = vec4u(chunk.info.y, chunk.info.x, total_tex, 0u);
    hit_work_u32[${texCountWord}u] = 0u;
  }
}
`;
}

/**
 * Scope 392A (`Refl/ShadeWorldCwbvh` — M4 Slimmed ShadeWorld, Task 4):
 *   - Split completely from legacy SDF fallback (ZERO `gi_world_radiance_cone_ex`, ZERO `work_surface`).
 *   - Replaces 64-88 hash-lookup `2x gi_world_indirect_radiance_readonly + 3x sun_vis` with bounded <= 9-probe
 *     `gi_world_indirect_radiance_fast(hit_world, e_normal, !is_dyn)` returning `(diffuse_rgb, sun_vis)` together!
 *   - Consumes exact 2nd-bounce sharp-mirror specular from `DirectShadow` (exact sky escape or `indWeight * ind2`).
 *   - Strictly 14 <= 15 storage buffers!
 */
/**
 * Single-dispatch CWBVH-8 + shi_optics tail overflow shader (`args.chunk64[16]`).
 * Handles all world-miss rays beyond the primary full-textured hybrid chunks (`maxHybridChunks * REFL_FAST_CHUNK_SIZE`)
 * in ONE indirect dispatch (0 WGs = ~15 us on normal frames vs 60-120 empty chunk UAV barriers, 0 dropped rays on
 * 100%-mirror stress scenes, 0 B extra VRAM, strictly 13 <= 15 storage buffers!).
 */
export function reflTraceShadeTailWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${giCwbvh8RefractTraceInlineWgsl(64, 1, true, 10, { leanOpaque: true, needGeoAttrs: false, allowAnyHit: false })}

struct ReflTailGiWorld {
  sunDirection: vec4f,
  sunIrradiance: vec4f,
  referenceCamera: vec4f,
}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(3) var final_depth: texture_depth_2d;
@group(0) @binding(4) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(5) var<storage, read> ray_miss_buf: array<u32>;
@group(0) @binding(6) var<uniform> gi_world: ReflTailGiWorld;
@group(0) @binding(7) var env_specular_atlas: texture_2d<f32>;
@group(0) @binding(8) var linear_sampler: sampler;

@group(2) @binding(0) var<storage, read_write> raw_and_aux: array<vec2u>;
@group(2) @binding(1) var<storage, read_write> secondary_base: array<u32>;

${REFL_WRITE_OUTPUT_WGSL}

fn refl_tail_sample_env(dir: vec3f) -> vec3f {
  let d = sssr_normalize(dir);
  let oct = deferred_oct_encode(d) * 0.5 + vec2f(0.5);
  return max(textureSampleLevel(env_specular_atlas, linear_sampler, clamp(oct, vec2f(0.002), vec2f(0.998)), 0.0).rgb, vec3f(0.0));
}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let tail_i = (group.y * groups.x + group.x) * 64u + lane;
  let tail_cnt = work_args.chunk64[31].w;
  if (tail_i >= tail_cnt) {
    return;
  }
  let tail_chunks = (frame.work.w >> 28u) & 15u;
  let miss_idx = tail_chunks * REFL_FAST_CHUNK_SIZE + tail_i;
  if (miss_idx >= arrayLength(&ray_miss_buf)) {
    return;
  }
  let entry = ray_miss_buf[miss_idx];
  let trace_idx = refl_entry_trace_idx(entry);
  let sub = refl_entry_sub(entry);
  let is_secondary = refl_entry_is_secondary(entry);
  let tdims = refl_trace_dims();
  let trace_xy = vec2u(trace_idx % tdims.x, trace_idx / tdims.x);
  let chosen_pixel = refl_trace_to_full_pixel(trace_xy, sub);
  let chosen_z = textureLoad(final_depth, vec2i(chosen_pixel), 0);
  let uv = sssr_uv(vec2i(chosen_pixel));
  let view_origin = sssr_unproject(vec3f(uv, chosen_z), frame.inv_projection);
  let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
  let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
  let surf_n = deferred_oct_decode(unpack2x16snorm(rt2.x));

  var world_dir: vec3f;
  if (!is_secondary) {
    world_dir = deferred_oct_decode(unpack2x16snorm(raw_and_aux[trace_idx].x));
  } else {
    let tiles_x = secondary_base[2];
    let tiles_y = (secondary_base[1] + 7u) >> 3u;
    let tiles_total = max(tiles_x * tiles_y, 1u);
    let tile_idx = (trace_xy.y >> 3u) * tiles_x + (trace_xy.x >> 3u);
    let bank = refl_sec_write_bank();
    let slot = secondary_base[4u + bank * tiles_total + tile_idx];
    let sec_word = refl_secondary_pool_word_bank(trace_xy, tiles_x, secondary_base[1], secondary_base[3], slot, bank);
    if (sec_word != 0u) {
      world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
    } else {
      let view_n = sssr_normalize((frame.view * vec4f(surf_n, 0.0)).xyz);
      let rv = reflect(sssr_normalize(view_origin), view_n);
      world_dir = sssr_normalize((frame.inv_view * vec4f(rv, 0.0)).xyz);
    }
  }

  let bias = clamp(0.002 + abs(view_origin.z) * 0.0004, 0.002, 0.025);
  let ray_origin = world_origin + surf_n * bias;
  let ray_mask = ${GI_CWBVH8_MASK_OPAQUE}u | ${GI_CWBVH8_MASK_ALPHA_OMM}u;
  let hit = rfr_trace_closest_hit(ray_origin, world_dir, 0.005, 512.0, ray_mask, 0xffffffffu, false, lane);
  let exp_cur = current_exposure[0];

  var rad709 = vec3f(0.0);
  var out_dist = 65000.0;
  var is_sky = true;
  var hit_ordinal = 0xffffffu;
  if (hit.hit) {
    is_sky = false;
    out_dist = clamp(hit.hitT, 0.001, 65000.0);
    var hn = hit.worldNormal;
    if (dot(hn, world_dir) > 0.0) {
      hn = -hn;
    }
    var albedo = vec3f(0.5);
    var emissive = vec3f(0.0);
    if (hit.matSlot < arrayLength(&shi_optics)) {
      let sm = shi_optics[hit.matSlot].surfaceMeta;
      albedo = clamp(unpack4x8unorm(sm.x).rgb, vec3f(0.0), vec3f(1.0));
      emissive = deferred_unpack_rgb9e5(sm.y);
    }
    let ndl = max(dot(hn, gi_world.sunDirection.xyz), 0.0);
    let sun_lit = gi_world.sunIrradiance.xyz * ndl * 0.318309886;
    let amb = refl_tail_sample_env(hn) * 0.25;
    rad709 = emissive + albedo * (sun_lit + amb);
  } else {
    rad709 = refl_tail_sample_env(world_dir);
  }
  refl_write_raw_output(is_secondary, trace_idx, trace_xy, sub, rad709, 1.0, out_dist, is_sky, false, select(0.0, 1.0, is_sky), hit_ordinal, exp_cur);
}
`;
}

export function reflShadeWorldCwbvhWgsl(
  air = false,
  fog = false,
  hasSurfaceCache = false
): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${hasSurfaceCache ? GI_SURFACE_CACHE_LOOKUP_WGSL : ""}
${giWorldEnvironmentWgsl(air)}
${fog && air ? FOG_TYPES_AND_SAMPLING_WGSL : ""}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<uniform> chunk: ReflChunkUniform;
@group(0) @binding(3) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(4) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(5) var final_depth: texture_depth_2d;
@group(0) @binding(6) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(7) var<storage, read> ray_miss_buf: array<u32>;
@group(0) @binding(8) var<storage, read> refl_cwbvh_geo_mat: array<vec4u>;
@group(0) @binding(9) var<storage, read> hit_work_u32: array<vec4u>;
@group(0) @binding(10) var linear_sampler: sampler;

@group(2) @binding(0) var gi_oct_filtered: texture_2d<f32>;
@group(2) @binding(1) var<storage, read> gi_probe_geom: array<ReflGiProbeGeom>;
@group(2) @binding(8) var env_specular_atlas: texture_2d<f32>;
${air ? `@group(2) @binding(6) var air_aerial_lut: texture_3d<f32>;` : ""}
${
  fog && air
    ? `
@group(2) @binding(9) var<uniform> fog_params: FogParameters;
@group(2) @binding(10) var fog_scatter_3d: texture_3d<f32>;
@group(2) @binding(11) var sky_irradiance_lut: texture_2d<f32>;
`
    : ""
}

@group(3) @binding(0) var<storage, read_write> raw_and_aux: array<vec2u>;
@group(3) @binding(1) var<storage, read_write> secondary_base: array<u32>;

${REFL_MEDIA_AND_OCT_HELPERS_WGSL(air, fog)}
${REFL_WRITE_OUTPUT_WGSL}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let local_i = (group.y * groups.x + group.x) * 64u + lane;
  let c_idx = chunk.info.x;
  let chunk_cnt = work_args.chunk64[c_idx].w;
  let slot_stride = select(12u, 3u, chunk.info.w != 0u);
  let slot_base = local_i * slot_stride;
  if (
    local_i >= chunk_cnt ||
    local_i >= arrayLength(&refl_cwbvh_geo_mat) ||
    (slot_base + 2u) >= arrayLength(&hit_work_u32)
  ) {
    return;
  }
  let miss_idx = chunk.info.y + local_i;
  if (miss_idx >= arrayLength(&ray_miss_buf)) {
    return;
  }

  let entry = ray_miss_buf[miss_idx];
  let trace_idx = refl_entry_trace_idx(entry);
  let sub = refl_entry_sub(entry);
  let is_secondary = refl_entry_is_secondary(entry);
  let tdims = refl_trace_dims();
  let trace_xy = vec2u(trace_idx % tdims.x, trace_idx / tdims.x);
  let chosen_pixel = refl_trace_to_full_pixel(trace_xy, sub);
  let chosen_z = textureLoad(final_depth, vec2i(chosen_pixel), 0);
  let uv = sssr_uv(vec2i(chosen_pixel));
  let view_origin = sssr_unproject(vec3f(uv, chosen_z), frame.inv_projection);
  let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
  let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
  let chosen_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let chosen_r = deferred_decode_roughness(textureLoad(gbuf_rt1, vec2i(chosen_pixel), 0).a);
  let exp_cur = current_exposure[0];

  var world_dir: vec3f;
  if (!is_secondary) {
    world_dir = deferred_oct_decode(unpack2x16snorm(raw_and_aux[trace_idx].x));
  } else {
    let tiles_x = secondary_base[2];
    let tiles_y = (secondary_base[1] + 7u) >> 3u;
    let tiles_total = max(tiles_x * tiles_y, 1u);
    let tile_idx = (trace_xy.y >> 3u) * tiles_x + (trace_xy.x >> 3u);
    let bank = refl_sec_write_bank();
    let slot = secondary_base[4u + bank * tiles_total + tile_idx];
    let sec_word = refl_secondary_pool_word_bank(trace_xy, tiles_x, secondary_base[1], secondary_base[3], slot, bank);
    if (sec_word != 0u) {
      world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
    } else {
      let view_n = sssr_normalize((frame.view * vec4f(chosen_normal, 0.0)).xyz);
      let rv = reflect(sssr_normalize(view_origin), view_n);
      world_dir = sssr_normalize((frame.inv_view * vec4f(rv, 0.0)).xyz);
    }
  }

  let geo_mat = refl_cwbvh_geo_mat[local_i];
  let s0 = geo_mat;
  let s1 = hit_work_u32[slot_base];
  let s2 = hit_work_u32[slot_base + 1u];
  let s3 = hit_work_u32[slot_base + 2u];

  var rad709 = vec3f(0.0);
  var conf = 0.0;
  var out_dist = -1.0;
  var is_sky = false;
  var is_stoch_b2 = false;
  var sky_frac = 0.0;
  var hit_ordinal = 0xffffffu;

  if (s0.x != 0u) {
    let hit_dist = bitcast<f32>(s2.w);
    let b2_meta = s1.w;
    let b2_kind = b2_meta & 3u;
    let is_dyn = (b2_meta & 4u) != 0u;
    // Forward CWBVH-8 per-instance dynamic flag via sentinel 0x3ffeu (compacted GiSceneLease
    // ordinals are not in GpuScene physical-slot space; avoids looking up a static slot in Temporal).
    hit_ordinal = select(0xffffffu, 0x3ffeu, is_dyn);
    let bias = clamp(0.002 + abs(view_origin.z) * 0.0004, 0.002, 0.025);
    let hit_world = world_origin + chosen_normal * bias + world_dir * hit_dist;

    let e_rt0 = unpack4x8unorm(s0.x);
    let e_albedo = e_rt0.rgb * e_rt0.rgb;
    let disable_emit = (frame.work.w & 16u) != 0u;
    let disable_local = (frame.work.w & 64u) != 0u;
    let disable_ind = (frame.work.w & 128u) != 0u;
    let revert_slim = (frame.work.w & 1024u) != 0u;
    let e_emission = select(deferred_unpack_rgb9e5(s0.y), vec3f(0.0), disable_emit);
    var e_normal = deferred_oct_decode(unpack2x16snorm(s0.z));
    let e_view_dir = -world_dir;
    if (dot(e_normal, e_view_dir) < 0.0) {
      e_normal = -e_normal;
    }
    let e_spec4 = select(vec4f(0.2, 0.2, 0.2, 0.93808315), unpack4x8unorm(s0.w), s0.w != 0u);
    let e_f0 = e_spec4.rgb * e_spec4.rgb;
    let e_r = max(0.002, e_spec4.a * e_spec4.a);
    let e_coat4 = select(vec4f(0.0), unpack4x8unorm(s1.y), s1.y != 0u);
    let e_coat_w = e_coat4.x;
    let e_coat_r = max(0.002, e_coat4.y * e_coat4.y);
    let e_direct = deferred_unpack_rgb9e5(s1.x);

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
    // Skip redundant primary SHaRC query when hitting a pure uncoated mirror with resolved bounce2 (e.g. overflow-hall:
    // e_albedo == 0 & e_coat_w == 0 & b2_kind != 0 -> e_ind_d is multiplied by 0!).
    let need_primary_ind = revert_slim || b2_kind == 0u || dot(e_albedo, vec3f(1.0)) > 1.0e-3 || e_coat_w > 1.0e-3;
    ${
      hasSurfaceCache
        ? `if (!disable_ind && need_primary_ind) {
      if (!revert_slim) {
        // M4 Task 4: continuous 2x2 coplanar bilinear fast lookup (4 taps, returning BOTH diffuse indirect & sun visibility).
        let fast_q = gi_world_indirect_radiance_fast(hit_world, e_normal, !is_dyn);
        if (fast_q.w >= 0.0) {
          e_ind_d = max(fast_q.rgb, vec3f(0.0));
          e_sun_vis = fast_q.w;
        }
      } else {
        let ind_q = gi_world_indirect_radiance_readonly(hit_world, e_normal, true, !is_dyn);
        if (ind_q.ready) {
          e_ind_d = max(ind_q.diffuse, vec3f(0.0));
        } else {
          let ind_up = gi_world_indirect_radiance_readonly(hit_world, vec3f(0.0, 1.0, 0.0), true, false);
          if (ind_up.ready) {
            e_ind_d = max(ind_up.diffuse, vec3f(0.0));
          }
        }
        if (e_r < 0.65 && max(e_f_env.r, max(e_f_env.g, e_f_env.b)) > 0.12) {
          e_sun_vis = max(
            gi_surface_cache_sample_sun_visibility_readonly(hit_world, gi_surface_cache_axis(e_normal)),
            max(
              gi_surface_cache_sample_sun_visibility_readonly(hit_world, 2u),
              gi_surface_cache_sample_sun_visibility_readonly(hit_world, gi_surface_cache_axis(gi_surface_cache_world.sunDirection.xyz))
            )
          );
        }
      }
    }`
        : ""
    }

    var e_spec_ind = e_ind_d;
    if (!disable_ind && !revert_slim && b2_kind == 2u) {
      let b2_dir = bitcast<vec3f>(s2.xyz);
      let b2_rad = deferred_unpack_rgb9e5(s1.z);
      let b2_tp = deferred_unpack_rgb9e5(s3.z);
      var b2_sky = vec3f(0.0);
      if (textureDimensions(environment_map, 0).x > 1u || ${air ? "true" : "false"}) {
        b2_sky = max(gi_environment(hit_world, b2_dir), vec3f(0.0));
      } else if (textureDimensions(env_specular_atlas, 0).x > 1u) {
        b2_sky = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, b2_dir, e_r), vec3f(0.0));
      }
      e_spec_ind = max(b2_rad + b2_tp * b2_sky, vec3f(0.0));
    } else if (!disable_ind && !revert_slim && b2_kind == 1u) {
      let b2_pos = bitcast<vec3f>(s2.xyz);
      let b2_rad = deferred_unpack_rgb9e5(s1.z);
      let b2_ind_w = unpack4x8unorm(s3.x).rgb;
      let b2_n = deferred_oct_decode(unpack2x16snorm(s3.y));
      let b2_tp = deferred_unpack_rgb9e5(s3.z);
      var b2_ind = e_ind_d;
      ${
        hasSurfaceCache
          ? `let b2_q = gi_world_indirect_radiance_1tap_ex(b2_pos, b2_n, !disable_local);
      if (b2_q.w >= 0.0) {
        b2_ind = max(b2_q.rgb, vec3f(0.0));
      }`
          : ""
      }
      e_spec_ind = max(b2_rad + b2_tp * b2_ind_w * b2_ind, vec3f(0.0));
    } else if (e_sun_vis > 0.01 && textureDimensions(env_specular_atlas, 0).x > 1u) {
      let e_refl = reflect(-e_view_dir, e_normal);
      let e_sky_w = e_sun_vis * smoothstep(-0.08, 0.12, e_refl.y) * smoothstep(0.65, 0.15, e_r);
      if (e_sky_w > 0.005) {
        let e_env_spec = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, e_refl, e_r), vec3f(0.0));
        e_spec_ind = mix(e_ind_d, e_env_spec, e_sky_w);
      }
    }

    let e_base_ind = e_albedo * (vec3f(1.0) - e_fd_env) * e_ind_d + e_f_env * e_spec_ind;
    let e_ind_lo = e_base_ind * (1.0 - e_coat_fresnel) + vec3f(e_coat_fresnel) * e_ind_d;
    rad709 = max(e_emission + e_direct + e_ind_lo, vec3f(0.0));
    is_stoch_b2 = !disable_ind && !revert_slim && b2_kind != 0u && e_r >= 0.12 && chosen_r < 0.08;
    let hit_clip = frame.view_projection * vec4f(hit_world, 1.0);
    let hit_uv = select(vec2f(0.5), (hit_clip.xy / max(hit_clip.w, 1e-4)) * vec2f(0.5, -0.5) + vec2f(0.5), hit_clip.w > 1e-4);
    rad709 = refl_apply_media(world_origin, hit_world, hit_uv, hit_dist, rad709);
    conf = 1.0;
    out_dist = hit_dist;
  } else if ((geo_mat.w & 0x04000000u) != 0u) {
    // Proven full-TLAS sky escape.
    if (textureDimensions(environment_map, 0).x > 1u || ${air ? "true" : "false"}) {
      rad709 = max(gi_environment(world_origin, world_dir), vec3f(0.0));
    } else if (textureDimensions(env_specular_atlas, 0).x > 1u) {
      rad709 = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, chosen_r), vec3f(0.0));
    }
    conf = 1.0;
    is_sky = true;
    sky_frac = 1.0;
    out_dist = 512.0;
  }

  // Fallback for truncated BVH / revert.m4-shadeworld-hitlight (>98,304 hits): GI octFiltered.
  if (conf < 0.99 && frame.physical.z > 0.5) {
    let inv_oct_scale = 1.0 / clamp(exp_cur, 1.0e-4, 1.0e4);
    let gi_oct = refl_sample_gi_oct(chosen_pixel, world_origin, abs(view_origin.z), chosen_normal, world_dir, inv_oct_scale);
    if (gi_oct.a >= 0.0) {
      let oct_sky = select(
        vec3f(0.0),
        gi_oct.a * sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, chosen_r),
        gi_oct.a > 1.0e-4 && textureDimensions(env_specular_atlas, 0).x > 1u
      );
      rad709 = gi_oct.rgb + oct_sky;
      sky_frac = gi_oct.a;
      conf = 1.0;
      out_dist = 8.0;
    }
  }

  refl_write_raw_output(
    is_secondary,
    trace_idx,
    trace_xy,
    sub,
    rad709,
    conf,
    out_dist,
    is_sky,
    is_stoch_b2,
    sky_frac,
    hit_ordinal,
    exp_cur
  );
}
`;
}

/**
 * Scope 391 (`Refl/TraceSdf` — Compact 4 B/hit World SDF Fallback when CWBVH-8 is absent or `revert.m4-roughness-c1`):
 *   - Runs AFTER CWBVH-8 chunks complete so `hitWorkBuf` (`sdf_hits: array<u32>`) is 100% free.
 *   - Packs `(dist12 | oct8_n<<12 | is_hit<<28 | is_sky<<29 | is_dyn<<30 | is_fine<<31)` into 1 u32/hit!
 */
export function reflTraceWorldSdfWgsl(): string {
  return /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}

@group(1) @binding(0) var<uniform> frame: SssrFrame;
@group(1) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(1) @binding(2) var<storage, read> raw_and_aux: array<vec2u>;
@group(1) @binding(3) var<storage, read> ray_miss_buf: array<u32>;
@group(1) @binding(4) var<storage, read> secondary_base: array<u32>;
@group(1) @binding(5) var gbuf_rt1: texture_2d<f32>;
@group(1) @binding(6) var gbuf_rt2: texture_2d<u32>;
@group(1) @binding(7) var final_depth: texture_depth_2d;
@group(1) @binding(8) var<storage, read_write> sdf_hits: array<u32>;

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let sdf_idx = (group.y * groups.x + group.x) * 64u + lane;
  if (sdf_idx >= work_args.sdf_args.w || sdf_idx >= arrayLength(&sdf_hits)) {
    return;
  }
  let cap = frame.capacity.w;
  let q_pos = cap - 1u - sdf_idx;
  if (q_pos >= arrayLength(&ray_miss_buf)) {
    sdf_hits[sdf_idx] = 0u;
    return;
  }
  let entry = ray_miss_buf[q_pos];
  let trace_idx = refl_entry_trace_idx(entry);
  let sub = refl_entry_sub(entry);
  let is_secondary = refl_entry_is_secondary(entry);
  let tdims = refl_trace_dims();
  let trace_xy = vec2u(trace_idx % tdims.x, trace_idx / tdims.x);
  let chosen_pixel = refl_trace_to_full_pixel(trace_xy, sub);
  let chosen_z = textureLoad(final_depth, vec2i(chosen_pixel), 0);
  let uv = sssr_uv(vec2i(chosen_pixel));
  let view_origin = sssr_unproject(vec3f(uv, chosen_z), frame.inv_projection);
  let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
  let chosen_r = deferred_decode_roughness(textureLoad(gbuf_rt1, vec2i(chosen_pixel), 0).a);
  let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
  let surf_n = deferred_oct_decode(unpack2x16snorm(rt2.x));

  var world_dir: vec3f;
  if (!is_secondary) {
    world_dir = deferred_oct_decode(unpack2x16snorm(raw_and_aux[trace_idx].x));
  } else {
    let tiles_x = secondary_base[2];
    let tiles_y = (secondary_base[1] + 7u) >> 3u;
    let tiles_total = max(tiles_x * tiles_y, 1u);
    let tile_idx = (trace_xy.y >> 3u) * tiles_x + (trace_xy.x >> 3u);
    let bank = refl_sec_write_bank();
    let slot = refl_secondary_read_slot(tile_idx, tiles_total, bank);
    let sec_word = refl_secondary_pool_word_bank(trace_xy, tiles_x, secondary_base[1], secondary_base[3], slot, bank);
    if (sec_word != 0u) {
      world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
    } else {
      let view_n = sssr_normalize((frame.view * vec4f(surf_n, 0.0)).xyz);
      let rv = reflect(sssr_normalize(view_origin), view_n);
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

  if (hit.kind == ${GI_WORLD_TRACE_KIND.hit}u) {
    let hit_n = gi_world_hit_facing_normal(hit, world_dir);
    let is_dyn = select(0u, 1u, (u32(hit.reserved3) & 8u) != 0u);
    let is_fine = select(0u, 1u, hit.fine_level == 1u);
    let dist12 = 1u + u32(round(clamp(log2(max(hit.t, 0.004) * 250.0) * (4093.0 / 17.0), 0.0, 4093.0)));
    let oct8_n = refl_pack_oct8(hit_n);
    sdf_hits[sdf_idx] = (dist12 & 4095u) | (oct8_n << 12u) | (1u << 28u) | (is_dyn << 30u) | (is_fine << 31u);
  } else if (hit.kind == ${GI_WORLD_TRACE_KIND.escape}u) {
    sdf_hits[sdf_idx] = 4095u | (1u << 29u);
  } else {
    sdf_hits[sdf_idx] = 0u;
  }
}
`;
}

/**
 * Scope 392B (`Refl/ShadeWorldSdf` — Lean Fallback Shader for World SDF Hits Only):
 *   - Runs ONLY when `sdf_args.w > 0` (CWBVH-8 absent or `revert.m4-roughness-c1`).
 */
export function reflShadeWorldSdfWgsl(
  air = false,
  fog = false,
  hasSurfaceCache = false
): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${hasSurfaceCache ? GI_SURFACE_CACHE_LOOKUP_WGSL : ""}
${giWorldEnvironmentWgsl(air)}
${fog && air ? FOG_TYPES_AND_SAMPLING_WGSL : ""}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(3) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(4) var final_depth: texture_depth_2d;
@group(0) @binding(5) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(6) var<storage, read> ray_miss_buf: array<u32>;
@group(0) @binding(7) var<storage, read> sdf_hits: array<u32>;
@group(0) @binding(8) var linear_sampler: sampler;

@group(2) @binding(0) var gi_oct_filtered: texture_2d<f32>;
@group(2) @binding(1) var<storage, read> gi_probe_geom: array<ReflGiProbeGeom>;
@group(2) @binding(8) var env_specular_atlas: texture_2d<f32>;
${air ? `@group(2) @binding(6) var air_aerial_lut: texture_3d<f32>;` : ""}
${
  fog && air
    ? `
@group(2) @binding(9) var<uniform> fog_params: FogParameters;
@group(2) @binding(10) var fog_scatter_3d: texture_3d<f32>;
@group(2) @binding(11) var sky_irradiance_lut: texture_2d<f32>;
`
    : ""
}

@group(3) @binding(0) var<storage, read_write> raw_and_aux: array<vec2u>;
@group(3) @binding(1) var<storage, read_write> secondary_base: array<u32>;

${REFL_MEDIA_AND_OCT_HELPERS_WGSL(air, fog)}
${REFL_WRITE_OUTPUT_WGSL}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let sdf_idx = (group.y * groups.x + group.x) * 64u + lane;
  if (sdf_idx >= work_args.sdf_args.w || sdf_idx >= arrayLength(&sdf_hits)) {
    return;
  }
  let cap = frame.capacity.w;
  let q_pos = cap - 1u - sdf_idx;
  if (q_pos >= arrayLength(&ray_miss_buf)) {
    return;
  }
  let entry = ray_miss_buf[q_pos];
  let trace_idx = refl_entry_trace_idx(entry);
  let sub = refl_entry_sub(entry);
  let is_secondary = refl_entry_is_secondary(entry);
  let tdims = refl_trace_dims();
  let trace_xy = vec2u(trace_idx % tdims.x, trace_idx / tdims.x);
  let chosen_pixel = refl_trace_to_full_pixel(trace_xy, sub);
  let chosen_z = textureLoad(final_depth, vec2i(chosen_pixel), 0);
  let uv = sssr_uv(vec2i(chosen_pixel));
  let view_origin = sssr_unproject(vec3f(uv, chosen_z), frame.inv_projection);
  let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
  let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
  let chosen_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let chosen_r = deferred_decode_roughness(textureLoad(gbuf_rt1, vec2i(chosen_pixel), 0).a);
  let exp_cur = current_exposure[0];

  var world_dir: vec3f;
  if (!is_secondary) {
    world_dir = deferred_oct_decode(unpack2x16snorm(raw_and_aux[trace_idx].x));
  } else {
    let tiles_x = secondary_base[2];
    let tiles_y = (secondary_base[1] + 7u) >> 3u;
    let tiles_total = max(tiles_x * tiles_y, 1u);
    let tile_idx = (trace_xy.y >> 3u) * tiles_x + (trace_xy.x >> 3u);
    let bank = refl_sec_write_bank();
    let slot = secondary_base[4u + bank * tiles_total + tile_idx];
    let sec_word = refl_secondary_pool_word_bank(trace_xy, tiles_x, secondary_base[1], secondary_base[3], slot, bank);
    if (sec_word != 0u) {
      world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
    } else {
      let view_n = sssr_normalize((frame.view * vec4f(chosen_normal, 0.0)).xyz);
      let rv = reflect(sssr_normalize(view_origin), view_n);
      world_dir = sssr_normalize((frame.inv_view * vec4f(rv, 0.0)).xyz);
    }
  }

  let rec = sdf_hits[sdf_idx];
  let is_hit = (rec & (1u << 28u)) != 0u;
  let is_sky_hit = (rec & (1u << 29u)) != 0u;
  let is_dyn = (rec & (1u << 30u)) != 0u;
  let is_fine = (rec & (1u << 31u)) != 0u;

  var rad709 = vec3f(0.0);
  var conf = 0.0;
  var out_dist = -1.0;
  var sky_frac = 0.0;

  if (is_hit) {
    let d_code = rec & 4095u;
    let hit_dist = 0.004 * exp2(f32(max(d_code, 1u) - 1u) * (17.0 / 4093.0));
    let hit_n = refl_unpack_oct8((rec >> 12u) & 0xffffu);
    let mirror_bias = clamp(0.085 + abs(view_origin.z) * 0.008, 0.095, 0.16);
    let hit_origin = world_origin + sssr_normalize(chosen_normal + world_dir * 0.45) * mirror_bias + world_dir * 0.025;
    let hit_world = hit_origin + world_dir * hit_dist;
    let cone_r = max(hit_dist, 0.05) * (0.5 * chosen_r * chosen_r);
    ${
      hasSurfaceCache
        ? `if (!is_dyn) {
      let q_create = select(2u, 1u, is_fine);
      let sc = gi_world_radiance_cone_ex(hit_world, hit_n, -world_dir, chosen_r, cone_r, q_create);
      if (sc.ready) {
        rad709 = max(sc.Lo, vec3f(0.0));
        conf = 1.0;
      }
    }`
        : ""
    }
    if (conf > 0.0) {
      let hit_clip = frame.view_projection * vec4f(hit_world, 1.0);
      let hit_uv = select(vec2f(0.5), (hit_clip.xy / max(hit_clip.w, 1e-4)) * vec2f(0.5, -0.5) + vec2f(0.5), hit_clip.w > 1e-4);
      rad709 = refl_apply_media(world_origin, hit_world, hit_uv, hit_dist, rad709);
      out_dist = hit_dist;
    }
  } else if (is_sky_hit) {
    if (textureDimensions(environment_map, 0).x > 1u || ${air ? "true" : "false"}) {
      rad709 = max(gi_environment(world_origin, world_dir), vec3f(0.0));
    } else if (textureDimensions(env_specular_atlas, 0).x > 1u) {
      rad709 = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, chosen_r), vec3f(0.0));
    }
    conf = 1.0;
    sky_frac = 1.0;
    out_dist = 512.0;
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
      rad709 = gi_oct.rgb + oct_sky;
      sky_frac = gi_oct.a;
      conf = 1.0;
      out_dist = 8.0;
    }
  }

  refl_write_raw_output(
    is_secondary,
    trace_idx,
    trace_xy,
    sub,
    rad709,
    conf,
    out_dist,
    is_sky_hit,
    is_hit,
    sky_frac,
    0xffffffu,
    exp_cur
  );
}
`;
}

// Clean aliases for callers & contract unit tests.
export const reflShadeWorldWgsl = reflShadeWorldCwbvhWgsl;
export const reflShadeHitsWgsl = reflShadeWorldCwbvhWgsl;
export const reflShadeScreenWgsl = reflTraceHizGeomWgsl;
export const reflClassifyWgsl = reflClassifyBinHistWgsl;
export const reflTraceHizWgsl = reflTraceHizGeomWgsl;
export const reflMirrorSdfTraceWgsl = reflTraceWorldSdfWgsl;
export const SSSR_INTERSECT_WGSL = reflTraceHizGeomWgsl();

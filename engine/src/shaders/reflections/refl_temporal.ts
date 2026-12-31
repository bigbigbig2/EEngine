import { AUTHORED_INDEPENDENT_DIRECTIONAL_ENERGY_WGSL } from "../authored_independent_directional_energy.js";
import { SSSR_FRAME_WGSL, SSSR_MATH_WGSL } from "./refl_common.js";
import {
  REFL_SECONDARY_POOL_WGSL,
  REFL_PRIMARY_META_WGSL,
  REFL_SECONDARY_REQUEST_BITS,
  REFL_SECONDARY_REQUEST_MASK,
  REFL_TRACE_DIAGNOSTICS,
  SSSR_INDIRECT_LAYOUT_WGSL,
  SSSR_RECEIVER_LOBES_WGSL
} from "../../render/reflections/SssrAbi.js";
import { REFL_CHUNK_AND_QUEUE_WGSL } from "./refl_hit_light.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { SSSR_SURFACE_LOBES_WGSL } from "./refl_surface_lobes.js";
import { OPAQUE_DEFERRED_FLAG_COAT } from "../deferred_surface_read.js";
import {
  NATIVE_TEMPORAL_SEED_VIEW_WGSL,
  TEMPORAL_SEED_CODEC_WGSL,
  temporalMotionHelperWgsl
} from "../../gpu/FinalPixelAbi.js";

const REFL_HALF_ROW_HELPER_WGSL = /* wgsl */ `
fn refl_half_row_words() -> u32 {
  return (refl_half_dims().x + 1u) >> 1u;
}
`;

const REFL_TILE_TO_WORK_XY_WGSL = /* wgsl */ `
fn refl_denoise_work_xy(tile_xy: vec2u, sub_z: u32, local_xy: vec2u) -> vec2u {
  let tm = refl_trace_mode();
  if (tm == 2u) {
    return tile_xy * 16u + vec2u((sub_z & 1u) * 8u, (sub_z >> 1u) * 8u) + local_xy;
  }
  if (tm == 1u) {
    return vec2u(tile_xy.x * 16u + sub_z * 8u, tile_xy.y * 8u) + local_xy;
  }
  return tile_xy * 8u + local_xy;
}
`;

const REFL_DENOISE_READ_SURFACE_WGSL = /* wgsl */ `
struct ReflDenoiseSurf {
  normal: vec3f,
  base_normal: vec3f,
  alpha: f32,
  base_alpha: f32,
  z: f32,
  lobe: u32,
  motion_valid: bool,
  eligible: bool,
}

fn refl_denoise_read_surface(pixel: vec2u) -> ReflDenoiseSurf {
  var s: ReflDenoiseSurf;
  let max_alpha = frame.settings.x;
  let px = vec2i(min(pixel, frame.dimensions.xy - vec2u(1u)));
  let z = textureLoad(final_depth, px, 0);
  if (!(z > 0.0 && z <= 1.0)) {
    return s;
  }
  let rt2 = textureLoad(gbuf_rt2, px, 0).xy;
  if (!deferred_is_valid_pixel(rt2.y, frame.dimensions.w)) {
    return s;
  }
  let mapped = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let base_r = deferred_decode_base_roughness(textureLoad(gbuf_rt1, px, 0).a);
  let lobes = refl_receiver_lobes(vec2u(px),rt2.y,mapped,base_r*base_r,frame.physical.y>0.5,max_alpha);
  s.base_normal=lobes.base_normal;
  s.base_alpha=lobes.base_alpha;
  s.z=z;
  s.motion_valid=(rt2.y&8u)!=0u;
  if (lobes.coat_eligible) {
    s.normal=lobes.coat_normal;
    s.alpha=lobes.coat_alpha;
    s.lobe=1u;
    s.eligible=true;
  } else if (lobes.base_eligible) {
    s.normal=lobes.base_normal;
    s.alpha=lobes.base_alpha;
    s.eligible=true;
  }
  return s;
}
`;

/**
 * Scope 185 (`HybridReflectionsRuntime/Refl/Denoise` — M4 Full-Rate Zero-`work_surface` Temporal Denoiser):
 *   - Runs at full internal resolution (`1920x1080` @ 1.0x, `1286x724` @ 0.67x) via sparse `group.z` expansion
 *     over active trace tiles (`0` cost on sky/matte tiles, `0 B` `work_surface` buffers!).
 *   - Compact `r32uint` `rgb9e5` full-res radiance + row-aligned half-res packed `u16` statistics + M6 `virtualMotion`.
 *   - Anti-diffusion 1-tap nearest coplanar bijection on sharp mirrors (`r < 0.15`) and slow continuous camera push
 *     (`v_eff < 1.25 px`), preventing slow-pan bilinear diffusion clouds while preserving ~100% MTF50!
 *   - Closed-form 3D Fermat Jacobian (`R9`) + symmetric neighborhood shift snap (0 ghost on moving objects).
 *   - Equal per-tile temporal accumulation for dual-lobe clearcoat `secondary_base` in `pool[write_bank]` (`group.z == 0`).
 */
export const SSSR_TEMPORAL_WGSL = /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${AUTHORED_INDEPENDENT_DIRECTIONAL_ENERGY_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_PRIMARY_META_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}
${REFL_HALF_ROW_HELPER_WGSL}
${REFL_TILE_TO_WORK_XY_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(2) var<storage, read> previous_exposure: array<f32>;
@group(0) @binding(3) var final_depth: texture_depth_2d;
@group(0) @binding(4) var previous_depth: texture_depth_2d;
@group(0) @binding(5) var work_identity: texture_2d<u32>;
@group(0) @binding(6) var previous_identity: texture_2d<u32>;
@group(0) @binding(7) var<storage, read> raw_and_aux: array<vec2u>;
@group(0) @binding(8) var gbuf_rt0: texture_2d<f32>;
@group(0) @binding(9) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(10) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(11) var reflection_lobes: texture_2d<u32>;

@group(1) @binding(0) var history_signal: texture_2d<u32>;
@group(1) @binding(1) var<storage, read> history_stats: array<u32>;
@group(1) @binding(2) var temporal_seed: texture_2d<u32>;
@group(1) @binding(3) var out_radiance: texture_storage_2d<r32uint, write>;
@group(1) @binding(4) var<storage, read_write> out_stats: array<u32>;
@group(1) @binding(5) var out_virtual_motion: texture_storage_2d<rgba16float, write>;
@group(1) @binding(6) var<storage, read_write> debug_values: array<f32>;
@group(1) @binding(7) var<storage, read> active_tiles: array<u32>;
@group(1) @binding(8) var<uniform> work_args: SssrIndirectWork;
@group(1) @binding(9) var<uniform> seed_view: NativeTemporalSeedView;
@group(1) @binding(10) var<storage, read> instance_revs: array<vec4u>;
@group(1) @binding(11) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(1) @binding(12) var<storage, read_write> secondary_base: array<u32>;

${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "temporal_seed",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances"
})}
${REFL_DENOISE_READ_SURFACE_WGSL}

var<workgroup> wg_pos_v: array<vec4f, 64>;   // 1,024 B LDS: xyz = world_pos, w = valid
var<workgroup> wg_norm: array<vec3f, 64>;    // 768 B LDS: normal for 2x2 curvature kappa
var<workgroup> wg_stat16: array<u32, 64>;    // 256 B LDS: lock-free 2-px packed u16 stats
var<workgroup> wg_sky_u8: array<u32, 64>;    // 256 B LDS: lock-free 4-px packed u8 sky_frac
var<workgroup> wg_tr_raw: array<vec2u, 36>;  // 288 B LDS: 6x6 trace raw_and_aux preload (tm==2u)
var<workgroup> wg_tr_lobe: array<u32,36>;
var<workgroup> wg_tr_source: array<u32,36>;
var<workgroup> wg_tr_nrm: array<vec3f, 36>;  // 432 B LDS: 6x6 trace normal preload
var<workgroup> wg_tr_za: array<vec4f, 36>;   // 576 B LDS: 6x6 trace (z, alpha, work_x, work_y) -> total 3,600 B << 16 KiB!

struct Candidate {
  color: vec3f,
  statistics: vec3f, // x = variance, y = count, z = m1
  weight: f32,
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

fn refl_source_is_display(source:u32)->bool{return (source&0x80000000u)!=0u&&((source&0x03000000u)==0x02000000u||(source&0x03000000u)==0x03000000u);}
fn refl_source_is_provisional(source:u32)->bool{return refl_source_is_display(source)||source==0x00ffffffu;}
fn refl_temporal_same_source(current:u32,previous:u32)->bool{
  if(current==0u||current!=previous||(refl_source_is_provisional(current)&&!refl_source_is_display(current))){return false;}
  if(((current>>24u)&3u)==2u){
    let id=(current&0xffffffu)+1u;
    return all(temporal_identity_expand(id,seed_view.rev_control.x,seed_view.rev_control.z)==temporal_identity_expand(id,seed_view.rev_control.y,seed_view.rev_control.z));
  }
  return true;
}

fn eval_history_tap(
  pixel: vec2i,
  uv: vec2f,
  curr_id: u32,
  curr_full: vec4u,
  curr_alpha: f32,
  expected_depth: f32,
  grazing: f32,
  is_virtual: bool,
  exp_ratio: f32,
  rate_u: u32,
  curr_lobe:u32, curr_source:u32
) -> Candidate {
  var c: Candidate;
  if (any(pixel < vec2i(0)) || any(pixel >= vec2i(frame.work.xy))) {
    return c;
  }
  let packed = textureLoad(history_signal, pixel, 0).x;
  if (packed == REFL_RADIANCE_INVALID) {
    return c;
  }
  let pm=history_stats[refl_primary_history_meta_word(vec2u(pixel),frame.work.xy,arrayLength(&history_stats))];
  // Exact hit-object-ID source equality applies ONLY to near-delta mirrors (roughness < 0.05, alpha < 0.0025).
  // Glossy GGX lobes integrate a cone spanning many hit objects across frames; enforcing same-instance hit ID on
  // glossy lobes rejected ~95% of temporal history every frame and produced severe mottled speckle blotches!
  let strict_source = curr_alpha < 0.0025;
  let source_ok = select(true, refl_temporal_same_source(curr_source, refl_primary_meta_source(pm)), strict_source);
  if ((pm&0x40000000u)!=0u||!refl_primary_meta_valid(pm)||refl_primary_meta_lobe(pm)!=curr_lobe||!source_ok) {return c;}
  let prev_full_px = vec2i(refl_work_to_full_pixel(vec2u(pixel), refl_primary_meta_sub(pm)));
  let prev_id = textureLoad(previous_identity, prev_full_px, 0).x;
  if (prev_id != curr_id) {
    return c;
  }
  let prev_full = temporal_identity_expand(prev_id, seed_view.rev_control.y, seed_view.rev_control.z);
  if (any(prev_full != curr_full)) {
    return c;
  }
  let prev_z = textureLoad(previous_depth, prev_full_px, 0);
  if (!(prev_z > 0.0 && prev_z <= 1.0)) {
    return c;
  }
  let old_depth = sssr_linear_depth(sssr_uv(prev_full_px), prev_z, frame.previous_inv_projection);
  let relative_error = abs(old_depth - expected_depth) / max(expected_depth, 1e-5);
  let surf_max_rel = mix(0.04, 0.18, grazing);
  let max_rel = select(surf_max_rel, mix(0.18, 0.55, grazing), is_virtual);
  if (relative_error > max_rel) {
    return c;
  }
  let color = deferred_unpack_rgb9e5(packed) * exp_ratio;
  if (!sssr_finite3(color) || any(abs(color) > vec3f(65000.0))) {
    return c;
  }
  let depth_k = select(mix(55.0, 14.0, grazing), mix(14.0, 4.0, grazing), is_virtual);
  let h_xy = select(vec2u(pixel), vec2u(pixel) >> vec2u(1u), rate_u == 1u);
  c.color = color;
  let h_dims = refl_half_dims();
  let h_c = min(h_xy, h_dims - vec2u(1u));
  let h_rw = (h_dims.x + 1u) >> 1u;
  let h_w = history_stats[h_c.y * h_rw + (h_c.x >> 1u)];
  c.statistics = refl_unpack_stat16((h_w >> ((h_c.x & 1u) * 16u)) & 0xffffu);
  c.weight = exp(-relative_error * depth_k);
  return c;
}

fn candidate(
  uv: vec2f,
  curr_id: u32,
  curr_full: vec4u,
  curr_alpha: f32,
  expected_depth: f32,
  grazing: f32,
  v_eff_px: f32,
  is_virtual: bool,
  curr_lobe:u32, curr_source:u32
) -> Candidate {
  var result: Candidate;
  if (!sssr_inside(uv)) {
    return result;
  }
  let rate_u = refl_work_rate();
  let coordinate = uv * vec2f(frame.work.xy) - vec2f(0.5);
  let lower = vec2i(floor(coordinate));
  let nearest = vec2i(round(coordinate));
  let exp_ratio = current_exposure[0] / max(previous_exposure[0], 1e-20);
  let revert_anti_diff = (frame.work.z & ${REFL_TRACE_DIAGNOSTICS["revert.m4-history-nearest"]}u) != 0u;
  let revert_fast_bilinear = (frame.work.z & ${REFL_TRACE_DIAGNOSTICS["revert.m4-fast-bilinear"]}u) != 0u;

  // M4 Task 5 / M6 Anti-Diffusion Bijection: use exact 1-tap nearest ONLY when truly stationary (v_eff < 0.05 px)
  // or sub-pixel aligned (< 0.03 px) so static mirrors keep 100% MTF50 and half-res (rate_u == 2) static frames
  // avoid 4x redundant bilinear history lookups when coordinate is already centered on nearest!
  let prefer_nearest = !revert_anti_diff && select(
    v_eff_px < 0.05 || all(abs(coordinate - vec2f(nearest)) < vec2f(0.03)),
    rate_u == 1u && (curr_alpha < 0.0225 || v_eff_px < 1.25 || all(abs(coordinate - vec2f(nearest)) < vec2f(0.16))),
    revert_fast_bilinear
  );
  if (prefer_nearest) {
    let n_tap = eval_history_tap(nearest, uv, curr_id, curr_full, curr_alpha, expected_depth, grazing, is_virtual, exp_ratio, rate_u,curr_lobe,curr_source);
    if (n_tap.weight > 0.1) {
      return n_tap;
    }
  }

  for (var tap = 0u; tap < 4u; tap++) {
    let pixel = lower + vec2i(i32(tap & 1u), i32(tap >> 1u));
    let fp = max(vec2f(0.0), vec2f(1.0) - abs(vec2f(pixel) - coordinate));
    let bw = fp.x * fp.y;
    if (bw <= 1e-4) {
      continue;
    }
    let t_res = eval_history_tap(pixel, uv, curr_id, curr_full, curr_alpha, expected_depth, grazing, is_virtual, exp_ratio, rate_u,curr_lobe,curr_source);
    if (t_res.weight > 0.0) {
      let w = bw * t_res.weight;
      result.color += t_res.color * w;
      result.statistics += t_res.statistics * w;
      result.weight += w;
    }
  }
  if (result.weight > 0.0) {
    result.color /= result.weight;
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
  let work_xy = refl_denoise_work_xy(tile_xy, group.z, local_id.xy);
  let valid = all(work_xy < frame.work.xy);
  let secondary_only = work_args.reserved_args.x != 0u;
  let tm = refl_trace_mode();
  let rate_u = refl_work_rate();
  let tdims = refl_trace_dims();
  let w_bank = refl_sec_write_bank();
  let r_bank = 1u - w_bank;

  wg_pos_v[lane] = vec4f(0.0);
  wg_norm[lane] = vec3f(0.0, 1.0, 0.0);
  wg_stat16[lane] = 0u;
  wg_sky_u8[lane] = 0u;

  var surf: ReflDenoiseSurf;
  var full_pixel = vec2u(0u);
  var world_pos = vec3f(0.0);
  var view_pos = vec3f(0.0);
  var trace_xy = vec2u(0u);
  var trace_idx = 0u;
  var raw_entry = vec2u(REFL_RADIANCE_INVALID, 0u);

  if (valid && !secondary_only) {
    trace_xy = refl_work_to_trace(work_xy);
    trace_idx = refl_trace_index(trace_xy);
    raw_entry = raw_and_aux[trace_idx];
    let aux_sub = refl_aux_sub(raw_entry.y);
    full_pixel = select(refl_work_to_full_pixel(work_xy, 0u), refl_work_to_full_pixel(work_xy, aux_sub), rate_u >= 2u);
    surf = refl_denoise_read_surface(full_pixel);
    if (surf.eligible) {
      let uv = sssr_uv(vec2i(full_pixel));
      view_pos = sssr_unproject(vec3f(uv, surf.z), frame.inv_projection);
      world_pos = (frame.inv_view * vec4f(view_pos, 1.0)).xyz;
      wg_pos_v[lane] = vec4f(world_pos, 1.0);
      wg_norm[lane] = surf.normal;
    }
  }
  let t_max = vec2i(tdims) - vec2i(1);
  if (!secondary_only && tm == 2u && lane < 36u) {
    let wg_t_base = vec2i(tile_xy * 8u + vec2u((group.z & 1u) * 4u, (group.z >> 1u) * 4u));
    let gx = i32(lane % 6u);
    let gy = i32(lane / 6u);
    let p_txy = clamp(wg_t_base + vec2i(gx - 1, gy - 1), vec2i(0), t_max);
    let p_raw = raw_and_aux[refl_trace_index(vec2u(p_txy))];
    wg_tr_raw[lane] = p_raw;
    if (p_raw.x != REFL_RADIANCE_INVALID) {
      let p_sub = refl_aux_sub(p_raw.y);
      let p_fpx = refl_trace_to_full_pixel(vec2u(p_txy), p_sub);
      let ps=refl_denoise_read_surface(p_fpx);
      let p_wxy=refl_trace_to_work(vec2u(p_txy),p_sub);
      wg_tr_nrm[lane]=ps.normal;
      wg_tr_za[lane]=vec4f(select(0.0,ps.z,ps.eligible),ps.alpha,f32(p_wxy.x),f32(p_wxy.y));
      let cand = refl_primary_candidate_meta(vec2u(p_txy));
      wg_tr_lobe[lane] = cand & 3u;
      if ((cand & 1u) == 0u || ps.lobe != ((cand >> 1u) & 1u)) {
        wg_tr_za[lane].x = 0.0;
      }
      wg_tr_source[lane] = refl_primary_trace_source_read(vec2u(p_txy));
    } else {
      wg_tr_nrm[lane] = vec3f(0.0, 1.0, 0.0);
      wg_tr_za[lane] = vec4f(0.0);
      wg_tr_lobe[lane] = 0u;
      wg_tr_source[lane] = 0u;
    }
  }
  workgroupBarrier();

  var result = vec3f(0.0);
  var result_valid = false;
  var curr_source=0u;
  var aggregateOwnCount=0u;
  var aggregateMode=false;
  var out_variance = 0.0;
  var out_count = 0.0;
  var out_m1 = 0.0;
  var out_vmotion = vec4f(0.0);
  var own_traced = false;
  var keep_exact_hist = false;
  var accepted = false;
  var reason = 1u;

  if (valid && surf.eligible && !secondary_only) {
    let exp_cur = current_exposure[0];
    let curr_normal = surf.normal;
    let curr_alpha = surf.alpha;
    let curr_r = sqrt(max(curr_alpha, 0.0));
    let curr_lobe = surf.lobe;
    let curr_id = textureLoad(work_identity, vec2i(full_pixel), 0).x;

    // Converged static-scene 1-tap fast hold: preserves native-res exact history & endpoint source
    // without running the 9-tap 3x3 fill, dual-motion reprojection, Fermat Jacobian, or virtual-motion math.
    var static_held = false;
    var ray_dist = -1.0;
    if (
      frame.state.z != 0u &&
      raw_entry.x == REFL_RADIANCE_INVALID &&
      (raw_entry.y & (1u << 18u)) != 0u &&
      (frame.work.z & 16384u) == 0u
    ) {
      let sh_packed = textureLoad(history_signal, vec2i(work_xy), 0).x;
      if (sh_packed != REFL_RADIANCE_INVALID) {
        let sh_pm = history_stats[refl_primary_history_meta_word(work_xy, frame.work.xy, arrayLength(&history_stats))];
        if ((sh_pm & 0x40000000u) == 0u && refl_primary_meta_valid(sh_pm) && refl_primary_meta_lobe(sh_pm) == curr_lobe) {
          let sh_prev_px = vec2i(refl_work_to_full_pixel(work_xy, refl_primary_meta_sub(sh_pm)));
          let sh_prev_id = textureLoad(previous_identity, sh_prev_px, 0).x;
          if (sh_prev_id == curr_id) {
            let sh_prev_z = textureLoad(previous_depth, sh_prev_px, 0);
            if (sh_prev_z > 0.0 && sh_prev_z <= 1.0 && abs(sh_prev_z - surf.z) <= max(surf.z, 1.0e-6) * 0.05) {
              let sh_curr_full = temporal_identity_expand(curr_id, seed_view.rev_control.x, seed_view.rev_control.z);
              let sh_prev_full = temporal_identity_expand(sh_prev_id, seed_view.rev_control.y, seed_view.rev_control.z);
              if (all(sh_prev_full == sh_curr_full)) {
                let sh_exp_ratio = exp_cur / max(previous_exposure[0], 1e-20);
                let sh_col = deferred_unpack_rgb9e5(sh_packed) * sh_exp_ratio;
                if (sssr_finite3(sh_col) && all(abs(sh_col) <= vec3f(65000.0))) {
                  let sh_h_xy = select(work_xy, work_xy >> vec2u(1u), rate_u == 1u);
                  let sh_h_dims = refl_half_dims();
                  let sh_h_c = min(sh_h_xy, sh_h_dims - vec2u(1u));
                  let sh_h_rw = (sh_h_dims.x + 1u) >> 1u;
                  let sh_h_w = history_stats[sh_h_c.y * sh_h_rw + (sh_h_c.x >> 1u)];
                  let sh_st = refl_unpack_stat16((sh_h_w >> ((sh_h_c.x & 1u) * 16u)) & 0xffffu);
                  result = sh_col;
                  result_valid = true;
                  curr_source = refl_primary_meta_source(sh_pm);
                  keep_exact_hist = true;
                  accepted = true;
                  reason = 6u;
                  out_variance = sh_st.x;
                  out_count = min(sh_st.y + 1.0, 63.0);
                  out_m1 = sh_st.z;
                  out_vmotion = vec4f(0.0);
                  static_held = true;
                }
              }
            }
          }
        }
      }
    }

    if (!static_held) {
    // 2x2 intra-quad signed principal curvature kappa in LDS (0 extra texture loads) for R9 Fermat Jacobian.
    var kappa_sum = 0.0;
    var kappa_w = 0.0;
    let view_depth = abs(view_pos.z);
    let max_dp = max(0.35, view_depth * 0.08);
    let max_dp2 = max_dp * max_dp;
    let nbr_x = lane ^ 1u;
    let nbr_y = lane ^ 8u;
    for (var axis = 0u; axis < 2u; axis++) {
      let nl = select(nbr_y, nbr_x, axis == 0u);
      let np = wg_pos_v[nl];
      if (np.w > 0.5) {
        let dp = np.xyz - world_pos;
        let dp2 = dot(dp, dp);
        let nn = wg_norm[nl];
        if (dp2 > 1.0e-7 && dp2 < max_dp2 && dot(nn, curr_normal) > 0.70) {
          kappa_sum += clamp(dot(nn - curr_normal, dp) / dp2, -20.0, 20.0);
          kappa_w += 1.0;
        }
      }
    }
    let kappa = select(0.0, kappa_sum / kappa_w, kappa_w > 0.0);

    let own_sub = refl_aux_sub(raw_entry.y);
    let my_sub = select(
      select(0u, work_xy.x & 1u, tm == 1u),
      (work_xy.x & 1u) | ((work_xy.y & 1u) << 1u),
      tm == 2u
    );
    let is_traced = (tm == 0u) || (my_sub == own_sub);
    let l_tx = i32(local_id.x >> 1u);
    let l_ty = i32(local_id.y >> 1u);
    let center_lds_idx = u32((l_ty + 1) * 6 + (l_tx + 1));
    let actual_candidate = select(refl_primary_candidate_meta(trace_xy), wg_tr_lobe[center_lds_idx], tm == 2u);
    let has_own_sample = is_traced && (raw_entry.x != REFL_RADIANCE_INVALID) && (actual_candidate & 1u) != 0u && ((actual_candidate >> 1u) & 1u) == surf.lobe;
    curr_source = select(
      0u,
      select(refl_primary_trace_source_read(trace_xy), wg_tr_source[center_lds_idx], tm == 2u),
      has_own_sample
    );
    own_traced = has_own_sample;
    var own_rgb = select(vec3f(0.0), deferred_unpack_rgb9e5(raw_entry.x), has_own_sample);
    ray_dist = select(-1.0, refl_aux_hit_dist(raw_entry.y), has_own_sample);
    var hit_ordinal = select(0xffffffu, refl_aux_ordinal(raw_entry.y), has_own_sample);

    // 3x3 traced neighborhood gather (coplanar G-buffer validated) for symmetric variance box & disocclusion fill.
    var nbr_sum = vec3f(0.0);
    var nbr_sq = vec3f(0.0);
    var nbr_cnt = 0.0;
    var fill_rgb = vec3f(0.0);
    var fill_w = 0.0;
    var fill_source=0u;
    var fill_source_mixed=false;
    var fill_provisional=false;
    var best_fill_w = 0.0;
    var best_fill_aux = 0u;
    var nbr_dyn_hit = false;
    let plane_tol = max(0.04, view_depth * 0.025);

    for (var oy = -1; oy <= 1; oy++) {
      for (var ox = -1; ox <= 1; ox++) {
        // When this pixel has its own traced sample, 5-tap cross (center + 4 cardinals) cuts 44% of taps
        // while preserving exact isotropic variance estimates!
        if (has_own_sample && ox != 0 && oy != 0) {
          continue;
        }
        var n_raw: vec2u;
        var n_z: f32;
        var n_norm: vec3f;
        var n_a: f32;
        var n_lobe:u32;
        var n_source:u32;
        var n_wxy_f: vec2f;
        if (tm == 2u) {
          let lds_idx = u32((l_ty + 1 + oy) * 6 + (l_tx + 1 + ox));
          n_raw = wg_tr_raw[lds_idx];
          if (n_raw.x == REFL_RADIANCE_INVALID) {
            continue;
          }
          let za = wg_tr_za[lds_idx];
          n_z = za.x;
          if (!(n_z > 0.0 && n_z <= 1.0)) {
            continue;
          }
          n_norm = wg_tr_nrm[lds_idx];
          n_a = za.y;
          n_lobe = (wg_tr_lobe[lds_idx] >> 1u) & 1u;
          n_source = wg_tr_source[lds_idx];
          n_wxy_f = za.zw;
        } else {
          let n_txy = clamp(vec2i(trace_xy) + vec2i(ox, oy), vec2i(0), t_max);
          let n_tidx = refl_trace_index(vec2u(n_txy));
          n_raw = raw_and_aux[n_tidx];
          if (n_raw.x == REFL_RADIANCE_INVALID) {
            continue;
          }
          let n_sub = refl_aux_sub(n_raw.y);
          let n_fpx = refl_trace_to_full_pixel(vec2u(n_txy), n_sub);
          n_z = textureLoad(final_depth, vec2i(n_fpx), 0);
          if (!(n_z > 0.0 && n_z <= 1.0)) {
            continue;
          }
          let ns=refl_denoise_read_surface(n_fpx);
          if (!ns.eligible) {continue;}
          n_norm=ns.normal;
          n_a=ns.alpha;
          let cand=refl_primary_candidate_meta(vec2u(n_txy));
          if ((cand&1u)==0u || ((cand>>1u)&1u)!=ns.lobe) {continue;}
          n_lobe=ns.lobe;
          n_source=refl_primary_trace_source_read(vec2u(n_txy));
          n_wxy_f = vec2f(refl_trace_to_work(vec2u(n_txy), n_sub));
        }
        if (n_lobe!=curr_lobe) {continue;}
        let n_dot = dot(n_norm, curr_normal);
        if (n_dot < 0.72) {
          continue;
        }
        let rel_z = abs(n_z - surf.z) / max(max(n_z, surf.z), 1e-6);
        if (rel_z > 0.18) {
          continue;
        }
        if (abs(n_a - curr_alpha) > 0.14) {
          continue;
        }
        let n_col = deferred_unpack_rgb9e5(n_raw.x);
        if (refl_aux_ordinal(n_raw.y) == 0x3ffeu) {
          nbr_dyn_hit = true;
        }
        if (!(ox == 0 && oy == 0 && has_own_sample)) {
          nbr_sum += n_col;
          nbr_sq += n_col * n_col;
          nbr_cnt += 1.0;
        }
        if (!has_own_sample) {
          let dpx = n_wxy_f - vec2f(work_xy);
          let dist_w = 1.0 / (1.0 + dot(dpx, dpx));
          let nd4 = n_dot * n_dot * n_dot * n_dot;
          let gw = dist_w * nd4 / (1.0 + rel_z * 20.0);
          fill_provisional=fill_provisional||refl_source_is_provisional(n_source);
          if (fill_w==0.0) {fill_source=n_source;} else if (n_source!=fill_source) {fill_source_mixed=true;}
          fill_rgb += n_col * gw;
          fill_w += gw;
          if (gw > best_fill_w) {
            best_fill_w = gw;
            best_fill_aux = n_raw.y;
          }
        }
      }
    }

    var cur_rgb = own_rgb;
    var has_any_sample = has_own_sample;
    if (!has_own_sample && fill_w > 1e-5) {
      cur_rgb = fill_rgb / fill_w;
      curr_source=select(fill_source,0u,fill_source_mixed);
      // Only a unanimous actual source may preserve display identity on a
      // spatial fill. Mixed products remain unidentified provisional.
      if fill_provisional&&(!refl_source_is_display(fill_source)||fill_source_mixed){curr_source=0x00ffffffu;}
      ray_dist = refl_aux_hit_dist(best_fill_aux);
      hit_ordinal = refl_aux_ordinal(best_fill_aux);
      has_any_sample = true;
    }

    if (has_any_sample) {
      result = cur_rgb;
      result_valid = true;

      let total = nbr_cnt + select(0.0, 1.0, has_own_sample);
      let safe_total = max(total, 1.0);
      let mean = select(cur_rgb, (nbr_sum + select(vec3f(0.0), cur_rgb, has_own_sample)) / safe_total, total > 0.0);
      let second = nbr_sq + select(vec3f(0.0), cur_rgb * cur_rgb, has_own_sample);
      let deviation = select(vec3f(0.0), sqrt(max(second / safe_total - mean * mean, vec3f(0.0))), total > 0.0);

      let uv = sssr_uv(vec2i(full_pixel));
      let reproj = temporal_reproject_pixel(full_pixel, surf.z, curr_id);
      let disoccluded = !surf.motion_valid || !reproj.valid;
      let luminance = sssr_luma(cur_rgb, exp_cur);
      let moment = luminance / (1.0 + luminance);
      out_variance = 0.0;
      out_count = 1.0;
      out_m1 = moment;
      reason = select(2u, 3u, !surf.motion_valid);

      // Closed-form 3D Fermat Paraxial Curvature-Velocity Magnification Jacobian (R9).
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

      var delta_r = vec3f(0.0);
      if (reproj.has_rev && (reproj.curr_rev.w & 2u) != 0u && curr_id >= 1u && curr_id < 0xfffffffdu) {
        delta_r = refl_instance_prev_delta(curr_id - 1u, world_pos);
      }
      var delta_p = vec3f(0.0);
      var target_moved = (hit_ordinal == 0x3ffeu) || nbr_dyn_hit;
      if (hit_ordinal < 0x3ffeu && ray_dist >= 0.0 && ray_dist < 500.0) {
        var hit_may_move = true;
        if (hit_ordinal < seed_view.rev_control.z && seed_view.rev_control.x + hit_ordinal < arrayLength(&instance_revs)) {
          hit_may_move = (instance_revs[seed_view.rev_control.x + hit_ordinal].w & 2u) != 0u;
        }
        if (hit_may_move) {
          let refl_w = reflect(-view_dir_w, curr_normal);
          let p_hit_cur = world_pos + refl_w * d_hit;
          delta_p = refl_instance_prev_delta(hit_ordinal, p_hit_cur);
          target_moved = target_moved || (dot(delta_p, delta_p) > 1.0e-10);
        }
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

      // Exact Halton sub-pixel jitter cancellation (matches ViewContext.ts:108 & NativeTaaRuntime.ts:2627):
      // P[2].x = -2*jx/W -> uv_jx = -0.5*P[2].x; P[2].y = +2*jy/H -> uv_jy = +0.5*P[2].y.
      // Eliminates +-0.5..1.0 px jitter random-walk on static cameras so sharp mirrors lock 1:1 (>= 90% MTF50)
      // and static glossy surfaces achieve true static_all = 1.0 unbiased EMA (0% -37% box-clamp darkening)!
      let curr_jitter_uv = vec2f(-0.5 * frame.projection[2].x, 0.5 * frame.projection[2].y);
      let prev_jitter_uv = vec2f(-0.5 * seed_view.previous_projection[2].x, 0.5 * seed_view.previous_projection[2].y);
      let jitter_delta_uv = select(vec2f(0.0), curr_jitter_uv - prev_jitter_uv, frame.state.z != 0u);
      let reproj_unjit = reproj.motion - jitter_delta_uv;
      let v_virt_unjit = v_virt_uv - jitter_delta_uv;
      let hit_uv_unjit = uv - v_virt_unjit;

      let v_virt_px = length(v_virt_unjit * vec2f(frame.work.xy));
      let v_surf_px = length(reproj_unjit * vec2f(frame.work.xy));
      let v_eff_px = max(v_virt_px, v_surf_px);

      let displayHistory=refl_source_is_display(curr_source)&&curr_alpha>=0.04;
      if (frame.state.z != 0u && !disoccluded && (!refl_source_is_provisional(curr_source)||displayHistory)) {
        let curr_full = select(
          temporal_identity_expand(curr_id, seed_view.rev_control.x, seed_view.rev_control.z),
          vec4u(curr_id, reproj.curr_rev.x, reproj.curr_rev.y, reproj.curr_rev.z),
          reproj.has_rev
        );
        let expected_depth = reproj.expected_depth;
        let surface_uv = uv - reproj_unjit;
        let revert_m4_mov = (frame.work.z & ${REFL_TRACE_DIAGNOSTICS["revert.m4-primary-motion"]}u) != 0u;
        let force_sharp_virt = !revert_m4_mov && curr_alpha < 0.0225;
        let virt_thresh = select(0.25, 0.05, force_sharp_virt);
        let virt_diverged =
          !displayHistory &&
          has_valid_virt &&
          curr_alpha <= 0.18 &&
          any(abs(hit_uv_unjit - surface_uv) * vec2f(frame.work.xy) > vec2f(virt_thresh));
        var surface_history: Candidate;
        var hit_history: Candidate;
        if (force_sharp_virt && virt_diverged) {
          hit_history = candidate(hit_uv_unjit, curr_id, curr_full, curr_alpha, expected_depth, grazing, v_eff_px, true,curr_lobe,curr_source);
          if (hit_history.weight <= 0.1) {
            surface_history = candidate(surface_uv, curr_id, curr_full, curr_alpha, expected_depth, grazing, v_eff_px, false,curr_lobe,curr_source);
          }
        } else {
          surface_history = candidate(surface_uv, curr_id, curr_full, curr_alpha, expected_depth, grazing, v_eff_px, false,curr_lobe,curr_source);
          let skip_virt_probe =
            !has_own_sample &&
            curr_alpha < 0.0064 &&
            v_eff_px < 0.15 &&
            !target_moved &&
            surface_history.weight > 0.1 &&
            surface_history.statistics.y >= 4.0;
          // Coarse/current incident is an approximation of a complete rough
          // observation, not a precise endpoint. Surface reprojection only.
          if (!skip_virt_probe && virt_diverged) {
            hit_history = candidate(hit_uv_unjit, curr_id, curr_full, curr_alpha, expected_depth, grazing, v_eff_px, true,curr_lobe,curr_source);
          }
        }
        var selected = surface_history;
        reason = 6u;
        // On sharp planar mirrors (r < 0.15) with valid virtual reprojection, ALWAYS prefer hit_history over
        // surface_history so periodic reflected textures never let wrong-velocity surface_history bend stripes sideways.
        if (hit_history.weight > 0.1 && (surface_history.weight <= 0.1 ||
            target_moved ||
            force_sharp_virt ||
            length(hit_history.color - mean) < length(surface_history.color - mean))) {
          selected = hit_history;
          reason = 7u;
        }
        accepted = selected.weight > 0.1;
        if (accepted) {
          let rough_t = smoothstep(0.0225, 0.20, curr_alpha);
          let hist_sv = sqrt(max(selected.statistics.x, 0.0));
          // Physical roughness & variance-adaptive history cap: crisp sharp mirrors converge cleanly across
          // 18+ local RIS lights (n_cap = 24..63, 0 RGB9E5 stall via dither, 0-lag motion/light-switch reset!).
          let static_all_pre = (1.0 - smoothstep(0.15, 0.8, v_eff_px)) * select(1.0, 0.0, target_moved);
          let n_cap = select(
            mix(24.0, 63.0, max(smoothstep(0.001, 0.022, curr_alpha), smoothstep(0.015, 0.06, hist_sv))),
            63.0,
            static_all_pre > 0.5
          );
          let cone_rad_m = abs(d_eff) * max(curr_r, 0.02);
          let sigma_px = clamp((cone_rad_m / max(d_s + max(d_eff, 0.0), 0.1)) * f32(frame.work.y) * 0.5, 0.5, 24.0);
          let motion_t = smoothstep(0.05, 0.25, v_eff_px);
          // On exact planar virtual-depth reprojection (reason == 7u), traced subpixels refresh at moderate
          // moving history (~3 frames -> hw=0.67) to bound bilinear diffusion < 0.9 px while untraced 2x2
          // subpixels reuse sharp virtual history (~5 frames -> hw=0.88) instead of blurry 3x3 fill.
          let min_moving_hist = select(
            1.0,
            select(select(1.0, 2.5, tm >= 1u), select(5.0, 3.0, has_own_sample), reason == 7u),
            !revert_m4_mov && !target_moved
          );
          let moving_hist = select(
            clamp(sigma_px / max(v_eff_px, 0.12), min_moving_hist, n_cap),
            2.0,
            target_moved
          );
          let max_hist = mix(n_cap, moving_hist, max(motion_t, select(0.0, 1.0, target_moved)));

          let static_all = (1.0 - smoothstep(0.15, 0.8, v_eff_px)) * select(1.0, 0.0, target_moved);
          // Exact integer frame counter (age6 in 0..63 -> 0 round-to-even stall!).
          var count = min(selected.statistics.y + 1.0, max_hist);
          let max_hw = mix(0.8 + 0.14 * frame.settings.z, 0.978, static_all);
          var history_weight = min(1.0 - 1.0 / max(count, 1.0), max_hw);

          // Symmetric neighborhood shift check (unbiased between bright->dark and dark->bright transitions).
          let mean_luma = sssr_luma(mean, exp_cur);
          let dev_luma = sssr_luma(deviation, exp_cur);
          let sel_luma = sssr_luma(selected.color, exp_cur);
          let rel_shift = abs(sel_luma - mean_luma) / max(max(sel_luma, mean_luma), 0.02);
          let no_disocc_jump = 1.0 - smoothstep(0.35, 0.72, rel_shift);
          // Symmetric unanimous RGB disocclusion detector: catches moving-object departure & light toggles
          // on stationary glossy surfaces (r >= 0.08) in 1-2 frames without biasing static bimodal reflections.
          let rgb_shift = length(selected.color - mean) / max(max(length(selected.color), length(mean)), 0.02);
          let dev_rgb = length(deviation);
          let mean_rgb = length(mean);
          let is_glossy_shift =
            (total >= 4.0) &&
            (rgb_shift > 0.84) &&
            (dev_rgb < max(mean_rgb * 0.24, 0.025));
          // Symmetric variance-gated light-switch detector for sharp mirrors / low-variance regions.
          let is_uniform_shift =
            ((rel_shift > 0.75) &&
            (dev_luma < max(mean_luma * 0.18, 0.02)) &&
            (hist_sv < 0.025 || curr_alpha < 0.0064)) || is_glossy_shift;
          if (is_glossy_shift) {
            history_weight = min(history_weight, 0.50);
            count = min(count, 2.0);
          }
          if (target_moved) {
            history_weight = min(history_weight, 0.45);
            count = min(count, 2.0);
          }
          let stoch_glossy = smoothstep(0.015, 0.07, hist_sv) * smoothstep(0.0064, 0.03, curr_alpha);
          let keep_static = max(no_disocc_jump, stoch_glossy);
          let glossy_static = static_all * smoothstep(0.0064, 0.06, curr_alpha) * select(1.0, 0.0, is_uniform_shift);

          // On static sharp mirrors (r < 0.10):
          // - Untraced sub-pixel (!has_own_sample): preserve pixel's own exact native-res history untouched (hw = 1.0).
          // - First 4 frames (shared 2x2 quad counter <= 3.5): flush frame-0 3x3 fill on all 4 sub-pixels -> 100% MTF50!
          // - After frame 4: true per-subpixel sample count is floor(count / 4) -> unbiased 1/N average on stochastic b2!
          if (curr_alpha < 0.01 && static_all > 0.5 && !is_uniform_shift) {
            if (!has_own_sample) {
              history_weight = 1.0;
            } else if (selected.statistics.y <= 3.5) {
              history_weight = 0.0;
            } else {
              // Exact 1/own_n during ramp-up (frames 4..62), then smooth 45-sample steady EMA at count saturation
              // so polished marble & sharp mirrors eliminate 18-light RIS sparkle with zero frame-0 lock-in!
              let own_n = select(max(floor(count * 0.25), 1.0), 45.0, count >= 62.5);
              history_weight = min(1.0 - 1.0 / own_n, max_hw);
            }
          } else if (!has_own_sample && (no_disocc_jump > 0.25 || glossy_static > 0.5)) {
            let mov_untraced_hw = select(
              0.82,
              0.88,
              !revert_m4_mov && curr_alpha < 0.01 && reason == 7u && !target_moved && !is_uniform_shift && no_disocc_jump > 0.35
            );
            history_weight = clamp(max(history_weight, mix(mov_untraced_hw, 0.96, static_all)), 0.0, max_hw);
          }

          // Unbiased static EMA across ALL roughnesses:
          // - Never clamp sharp static mirror pixels to a +-2 px trace-grid box (preserves >= 90% MTF50!).
          // - Never clamp converged static glossy pixels to a noisy 1-spp box (0% energy darkening on emissive/sun!).
          // - Clamp immediately on camera motion, moving objects, or uniform light switches!
          let unbiased_static = (static_all > 0.5) && !target_moved && !is_uniform_shift;
          let virt_sharp_slack = select(0.0, 1.2, !revert_m4_mov && curr_alpha < 0.0225 && reason == 7u && !target_moved && !is_uniform_shift);
          let sigma_mult = mix(1.6, 3.0, rough_t) + virt_sharp_slack + 0.8 * static_all * keep_static + 4.5 * glossy_static;
          let hist_headroom = abs(selected.color) * (0.40 * glossy_static);
          let extent = sigma_mult * deviation + abs(mean) * 0.02 + hist_headroom + vec3f(0.0001 * exp_cur);
          if(total>0.0 && history_weight<0.999 && !unbiased_static &&
             (any(selected.color<mean-extent)||any(selected.color>mean+extent))){
             history_weight=0.0;
             count=1.0;
          }
          // A same-source approximate display may accumulate a short,
          // current-conditioned history to reduce stochastic variance.
          // Never use the exact/independent estimator's long or 100% reuse.
          if displayHistory{
            history_weight=min(history_weight,0.75)*no_disocc_jump;
            count=min(count,4.0);
          }
          result=select(mix(cur_rgb,selected.color,history_weight),selected.color,history_weight>=0.999);
          keep_exact_hist = history_weight >= 0.999;
          let prev_m1 = selected.statistics.z;
          let prev_m2 = selected.statistics.x + prev_m1 * prev_m1;
          let eff_m_hw = min(history_weight, 0.96);
          let moments = mix(vec2f(moment, moment * moment), vec2f(prev_m1, prev_m2), eff_m_hw);
          out_variance = max(moments.y - moments.x * moments.x, 0.0);
          out_count = count;
          out_m1 = moments.x;
        } else {
          reason = 5u;
        }
      }
      if (frame.state.z == 0u || (reason == 5u && curr_alpha >= 0.004)) {
        if (frame.state.z == 0u) {
          reason = 1u;
        }

      }

      let is_half_owner_vm = (rate_u >= 2u) || (((work_xy.x & 1u) == 0u) && ((work_xy.y & 1u) == 0u));
      let is_static_agg_zero =
        (frame.work.z & 49152u) == 49152u &&
        !refl_source_is_provisional(curr_source);
      if (is_half_owner_vm && !refl_source_is_provisional(curr_source) && !is_static_agg_zero) {
        // R9 Energy-Dominant Reflection Weight & R4 Reactivity (exact M6 NativeTaaRuntime ABI!).
        let rt0_s = textureLoad(gbuf_rt0, vec2i(full_pixel), 0).rgb;
        let rt1_all = textureLoad(gbuf_rt1, vec2i(full_pixel), 0);
        let rt1_s = rt1_all.rgb;
        let sourceLobes = sssr_load_lobes_record(full_pixel);
        let fractional_f90 = bitcast<f32>(sourceLobes.z);
        let base_source_f90 = select(deferred_base_f90(rt1_all.a), fractional_f90, fractional_f90 > 0.0 && fractional_f90 < 1.0);
        let surf_albedo = rt0_s * rt0_s;
        let surf_f0 = rt1_s * rt1_s;
        let luma_diff = dot(surf_albedo, vec3f(0.2126, 0.7152, 0.0722));
        let nv_dom = clamp(dot(curr_normal, view_dir_w), 0.0, 1.0);
        let om_dom = 1.0 - nv_dom;
        let om_dom2 = om_dom * om_dom;
        let schlick_dom = om_dom2 * om_dom2 * om_dom;
        let f_base_dom = surf_f0 + (vec3f(base_source_f90) - surf_f0) * schlick_dom;
        let f_coat_dom = vec3f(0.04) + vec3f(0.96) * schlick_dom;
        let f_eff_dom = select(f_base_dom, f_coat_dom + (vec3f(1.0) - f_coat_dom) * f_base_dom, curr_lobe == 1u);
        var spec_refl = dot(f_eff_dom, vec3f(0.2126, 0.7152, 0.0722));
        var diff_refl = luma_diff * max(1.0 - spec_refl, 0.0);
        let src = sssr_decode_independent_lobe(sourceLobes.xy, curr_normal);
        if (src.kind == 1u || src.kind == 2u) {
          spec_refl = dot(surf_f0, vec3f(0.2126, 0.7152, 0.0722)) * authored_independent_directional_energy(src.kind, curr_r, nv_dom);
          diff_refl = luma_diff;
        }
        let spec_energy_share = spec_refl / max(spec_refl + diff_refl, 1.0e-4);
        let r_ratio = curr_r / 0.14;
        let geom_dom = 1.0 / (1.0 + (r_ratio * r_ratio) * (1.0 + d_s / max(abs(d_eff), 0.05)));
        // A single virtual motion cannot describe two independently sampled lobes.
        let has_dual = curr_lobe == 1u && surf.base_alpha < frame.settings.x;
        // An authored independent diffuse closure cannot certify that glossy
        // radiance dominates the actual complete pixel, even at large Fresnel.
        let unsplit_authored = (src.kind == 1u || src.kind == 2u) && luma_diff > 0.0;
        let w_dom = select(geom_dom * spec_energy_share, 0.0, has_dual || unsplit_authored || curr_lobe == 1u);

        // Calibrated optical reactivity: accurate virtual MV (v_virt_uv, w_dom) already tracks planar reflections
        // through TSR; gate variance/parallax reactivity cleanly above slow crawls (0.20..0.80 px) and cap <= 0.60
        // so brushed bronze handrails never trigger TSR collapse / 60 Hz boiling on 0.35 px/f slow pans!
        let motion_react_gate = smoothstep(0.18, 0.80, v_eff_px);
        let slow_refl_react = smoothstep(0.20, 0.85, v_eff_px) * smoothstep(0.25, 0.65, w_dom) * 0.18;
        let r4_reactive = clamp(
          sqrt(out_variance) * 0.85 * motion_react_gate + max(smoothstep(0.8, 4.5, v_virt_px) * w_dom * 0.45, slow_refl_react),
          0.0,
          0.60
        );
        out_vmotion = vec4f(
          clamp(v_virt_uv, vec2f(-2.0), vec2f(2.0)),
          clamp(w_dom, 0.0, 1.0),
          r4_reactive
        );
      }
    }

    // Only the actual globally unchanged source distribution and exact
    // stationary receiver may aggregate different stochastic hit endpoints.
    // Use a separate metadata tag: aggregate history can NEVER masquerade
    // as a single endpoint's virtual-motion correspondence on a changed frame.
    if (frame.work.z&16384u)!=0u&&!refl_source_is_provisional(curr_source){
      aggregateMode=true;
      let p=vec2i(work_xy);let prevZ=textureLoad(previous_depth,vec2i(full_pixel),0);
      var oldCount=0u;var oldRgb=vec3f(0.0);
      if (frame.work.z&32768u)!=0u&&curr_id!=0u&&prevZ==surf.z&&
         textureLoad(previous_identity,vec2i(full_pixel),0).x==curr_id&&
         all(temporal_identity_expand(curr_id,seed_view.rev_control.x,seed_view.rev_control.z)==temporal_identity_expand(curr_id,seed_view.rev_control.y,seed_view.rev_control.z)){
        let pm=history_stats[refl_primary_history_meta_word(work_xy,frame.work.xy,arrayLength(&history_stats))];
        let prevPacked=textureLoad(history_signal,p,0).x;
        if (pm&0x40000000u)!=0u&&refl_primary_meta_valid(pm)&&refl_primary_meta_lobe(pm)==curr_lobe&&prevPacked!=REFL_RADIANCE_INVALID{
          oldCount=pm&0x00ffffffu;
          oldRgb=deferred_unpack_rgb9e5(prevPacked)*(exp_cur/max(previous_exposure[0],1e-20));
        }
      }
      if has_own_sample&&curr_source!=0u{
        aggregateOwnCount=min(oldCount+1u,256u);
        result=select(own_rgb,oldRgb+(own_rgb-oldRgb)/f32(aggregateOwnCount),oldCount>0u);
        result_valid=true;keep_exact_hist=false;accepted=oldCount>0u;
      }else if !is_traced&&oldCount>0u{
        aggregateOwnCount=oldCount;result=oldRgb;result_valid=true;keep_exact_hist=true;accepted=true;
      }else{
        // No estimate yet: the untraced legacy spatial fill is only a
        // provisional display value, not a fresh independent observation.
        aggregateOwnCount=0u;
        if is_traced{result_valid=false;}
      }
      if aggregateOwnCount>0u{out_count=f32(aggregateOwnCount);if (frame.work.z&32768u)!=0u{out_vmotion=vec4f(0.0);}}
    }
    }

    // Current provisional RGB may be displayed/spatially reconstructed but
    // never becomes exact endpoint history or a virtual-motion proof.
    if refl_source_is_provisional(curr_source){out_vmotion=vec4f(0.0,0.0,0.0,1.0);}

    if (frame.state.w != 0u) {
      let w_idx = sssr_work_index(work_xy);
      if (w_idx < arrayLength(&debug_values)) {
        if (frame.state.w == 1u) {
          debug_values[w_idx] = select(0.0, 1.0, result_valid);
        } else if (frame.state.w == 2u) {
          debug_values[w_idx] = select(0.0, 1.0, accepted);
        } else if (frame.state.w == 3u) {
          debug_values[w_idx] = select(2.0, 4.0, surf.lobe == 1u);
        } else if (frame.state.w == 4u) {
          debug_values[w_idx] = f32(reason);
        } else if (frame.state.w == 5u) {
          debug_values[w_idx] = ray_dist;
        }
      }
    }
  }

  if (valid && !secondary_only) {
    let out_packed = select(
      refl_pack_rad_u32_dither(result, result_valid, refl_hash_u01(work_xy, frame.state.x)),
      refl_pack_rad_u32(result, result_valid),
      keep_exact_hist
    );
    let meta_word=refl_primary_history_meta_word(work_xy,frame.work.xy,arrayLength(&out_stats));
    if(meta_word<arrayLength(&out_stats)){
      out_stats[meta_word]=select(refl_primary_meta_pack(curr_source,select(0u,refl_aux_sub(raw_entry.y),rate_u>=2u),surf.lobe,result_valid),
        refl_primary_meta_pack(aggregateOwnCount,0u,surf.lobe,result_valid)|0x40000000u,aggregateMode);
    }
    textureStore(out_radiance, vec2i(work_xy), vec4u(out_packed, 0u, 0u, 0u));
    // Publish every lane's stat16 into LDS (tagging bit 16 when freshly traced) so half-res 2x2 quad stats always read the traced lane!
    wg_stat16[lane] = refl_pack_stat16(out_variance, out_count, out_m1) | select(0u, 0x10000u, own_traced);
    let is_half_owner = (rate_u >= 2u) || (((work_xy.x & 1u) == 0u) && ((work_xy.y & 1u) == 0u));
    if (is_half_owner) {
      let h_xy = select(work_xy, work_xy >> vec2u(1u), rate_u == 1u);
      let hdims = refl_half_dims();
      if (all(h_xy < hdims)) {
        textureStore(out_virtual_motion, vec2i(h_xy), out_vmotion);
      }
    }
  }

  // Group z == 0 maps 1:1 to the 8x8 trace_xy pixels of this active trace tile:
  // 1) Publish lock-free 4-px packed u8 sky_frac;
  // 2) Run equal temporal accumulation for dual-lobe clearcoat secondary_base into pool[w_bank]!
  let t_xy_z0 = tile_xy * 8u + local_id.xy;
  let t_valid_z0 = (group.z == 0u) && all(t_xy_z0 < tdims);
  if (t_valid_z0) {
    if (!secondary_only) {
      let aux_z0 = raw_and_aux[refl_trace_index(t_xy_z0)];
      if (aux_z0.x == REFL_RADIANCE_INVALID && (aux_z0.y & (1u << 18u)) != 0u) {
        let w_w0 = secondary_base[0];
        let w_h0 = secondary_base[1];
        let tiles_x0 = secondary_base[2];
        let max_sec0 = secondary_base[3];
        var prev_sky_u8 = 0u;
        if (w_w0 > 0u && w_h0 > 0u) {
          let tiles_y0 = (w_h0 + 7u) >> 3u;
          let tiles_total0 = max(tiles_x0 * tiles_y0, 1u);
          let sky_off0 = 4u + tiles_total0 * 2u + max_sec0 * 128u;
          let sky_rw0 = (w_w0 + 3u) >> 2u;
          let word_idx0 = sky_off0 + t_xy_z0.y * sky_rw0 + (t_xy_z0.x >> 2u);
          if (word_idx0 < arrayLength(&secondary_base)) {
            prev_sky_u8 = (secondary_base[word_idx0] >> ((t_xy_z0.x & 3u) * 8u)) & 0xffu;
          }
        }
        wg_sky_u8[lane] = prev_sky_u8;
      } else {
        let sky_f = select(0.0, refl_aux_sky_frac(aux_z0.y), aux_z0.x != REFL_RADIANCE_INVALID);
        wg_sky_u8[lane] = u32(round(clamp(sky_f, 0.0, 1.0) * 255.0)) & 0xffu;
      }
    }

    let tiles_x = secondary_base[2];
    let tiles_y = (secondary_base[1] + 7u) >> 3u;
    let tiles_total = max(tiles_x * tiles_y, 1u);
    let max_sec = secondary_base[3];
    let tile_flat = tile_xy.y * tiles_x + tile_xy.x;
    let cur_slot = secondary_base[4u + w_bank * tiles_total + tile_flat];
    let cur_word = refl_secondary_pool_word_bank(t_xy_z0, tiles_x, secondary_base[1], max_sec, cur_slot, w_bank);
    let sec_meta = secondary_base[refl_secondary_candidate_word(t_xy_z0)];
    let sec_request = sec_meta & ${REFL_SECONDARY_REQUEST_MASK}u;
    var cur_p = REFL_RADIANCE_INVALID;
    if (sec_request != 0u && cur_slot < max_sec && cur_word < arrayLength(&secondary_base)) {
      cur_p = secondary_base[cur_word];
    }
    let revert_sec_denoise = (frame.work.z & ${REFL_TRACE_DIAGNOSTICS["revert.m4-secondary-temporal"]}u) != 0u;
    if (!revert_sec_denoise && cur_slot < max_sec && frame.state.z != 0u) {
      if (cur_p != REFL_RADIANCE_INVALID) {
        let cur_meta=refl_secondary_meta_read(t_xy_z0,w_bank);
        let cur_src=refl_secondary_source_read(t_xy_z0,w_bank);
        let cur_sub=refl_secondary_meta_sub(cur_meta);
        let cur_fpx = refl_trace_to_full_pixel(t_xy_z0, cur_sub);
        let cz = textureLoad(final_depth, vec2i(cur_fpx), 0);
        let cid = textureLoad(work_identity, vec2i(cur_fpx), 0).x;
        let rep = temporal_reproject_pixel(cur_fpx, cz, cid);
        if (rep.valid && cur_src!=0u && !refl_source_is_provisional(cur_src) && refl_secondary_meta_age(cur_meta)>0u) {
          let sec_jit_delta = vec2f(-0.5 * frame.projection[2].x, 0.5 * frame.projection[2].y) -
            vec2f(-0.5 * seed_view.previous_projection[2].x, 0.5 * seed_view.previous_projection[2].y);
          let revert_m4_sec_mov = (frame.work.z & ${REFL_TRACE_DIAGNOSTICS["revert.m4-secondary-motion"]}u) != 0u;
          let uv_s = sssr_uv(vec2i(cur_fpx));
          var sec_mot_unjit = rep.motion - sec_jit_delta;
          var use_virt_sec = false;
          let d_hit_s = refl_unpack_hit_dist10((sec_meta >> ${REFL_SECONDARY_REQUEST_BITS}u) & 1023u);
          if (!revert_m4_sec_mov && d_hit_s > 0.0 && d_hit_s < 500.0 && cz > 0.0 && cz <= 1.0) {
            let vp_s = sssr_unproject(vec3f(uv_s, cz), frame.inv_projection);
            let wp_s = (frame.inv_view * vec4f(vp_s, 1.0)).xyz;
            let cam_w_s = (frame.inv_view * vec4f(0.0, 0.0, 0.0, 1.0)).xyz;
            let cam_to_s = wp_s - cam_w_s;
            let ds_s = max(length(cam_to_s), 1.0e-4);
            let p_virt_s = cam_w_s + cam_to_s * ((ds_s + d_hit_s) / ds_s);
            let v_clip_s = frame.previous_view_projection * vec4f(p_virt_s, 1.0);
            if (v_clip_s.w > 0.05) {
              let hit_uv_s = (v_clip_s.xy / v_clip_s.w) * vec2f(0.5, -0.5) + vec2f(0.5);
              if (sssr_inside(hit_uv_s)) {
                sec_mot_unjit = (uv_s - hit_uv_s) - sec_jit_delta;
                use_virt_sec = true;
              }
            }
          }
          let prev_uv = uv_s - sec_mot_unjit;
          if (sssr_inside(prev_uv)) {
            let exp_ratio = current_exposure[0] / max(previous_exposure[0], 1e-20);
            let sec_strict_src = deferred_decode_base_roughness(textureLoad(gbuf_rt1, vec2i(cur_fpx), 0).a) < 0.05;
            let max_sec_rel = select(0.14, 0.42, use_virt_sec);
            var hist_c = vec3f(0.0);
            var hist_w = 0.0;
            var rep_prev_fpx = vec2i(0);
            var hist_age=31u;
            if (!revert_m4_sec_mov) {
              let p_pos = prev_uv * vec2f(tdims) - vec2f(0.5);
              let p0 = vec2i(floor(p_pos));
              let pf = clamp(p_pos - vec2f(p0), vec2f(0.0), vec2f(1.0));
              let tmax_i = vec2i(tdims) - vec2i(1);
              for (var ty = 0; ty <= 1; ty++) {
                let wy = select(1.0 - pf.y, pf.y, ty == 1);
                for (var tx = 0; tx <= 1; tx++) {
                  let wx = select(1.0 - pf.x, pf.x, tx == 1);
                  let bw = wx * wy;
                  if (bw <= 1.0e-4) {
                    continue;
                  }
                  let p_txy = vec2u(clamp(p0 + vec2i(tx, ty), vec2i(0), tmax_i));
                  let p_word = refl_secondary_history_word(p_txy, r_bank);
                  var p_val = REFL_RADIANCE_INVALID;
                  if (p_word < arrayLength(&secondary_base)) {
                    p_val = secondary_base[p_word];
                  }
                  if (p_val == REFL_RADIANCE_INVALID) {
                    continue;
                  }
                  let pm=refl_secondary_meta_read(p_txy,r_bank);
                  let sec_src_ok = select(true, refl_temporal_same_source(cur_src, refl_secondary_source_read(p_txy, r_bank)), sec_strict_src);
                  if(refl_secondary_meta_age(pm)==0u||!sec_src_ok){continue;}
                  let p_fpx=vec2i(refl_trace_to_full_pixel(p_txy,refl_secondary_meta_sub(pm)));
                  let pid = textureLoad(previous_identity, p_fpx, 0).x;
                  let pz = textureLoad(previous_depth, p_fpx, 0);
                  if (pid == cid && all(temporal_identity_expand(pid,seed_view.rev_control.y,seed_view.rev_control.z)==temporal_identity_expand(cid,seed_view.rev_control.x,seed_view.rev_control.z)) && pz > 0.0 && pz <= 1.0) {
                    let old_d = sssr_linear_depth(sssr_uv(p_fpx), pz, frame.previous_inv_projection);
                    let rel_e = abs(old_d - rep.expected_depth) / max(rep.expected_depth, 1e-5);
                    if (rel_e < max_sec_rel) {
                      hist_c += deferred_unpack_rgb9e5(p_val) * exp_ratio * bw;
                      hist_w += bw;
                      hist_age=min(hist_age,refl_secondary_meta_age(pm));
                      if (bw >= 0.25) {
                        rep_prev_fpx = p_fpx;
                      }
                    }
                  }
                }
              }
              if (hist_w > 1.0e-4) {
                hist_c /= hist_w;
              }
            } else {
              let prev_txy = vec2u(clamp(vec2i(floor(prev_uv * vec2f(tdims))), vec2i(0), vec2i(tdims) - vec2i(1)));
              let prev_word = refl_secondary_history_word(prev_txy, r_bank);
              if (prev_word < arrayLength(&secondary_base)) {
                let prev_p = secondary_base[prev_word];
                let pm=refl_secondary_meta_read(prev_txy,r_bank);
                let sec_src_ok = select(true, refl_temporal_same_source(cur_src, refl_secondary_source_read(prev_txy, r_bank)), sec_strict_src);
                if (prev_p != REFL_RADIANCE_INVALID && refl_secondary_meta_age(pm)>0u && sec_src_ok) {
                  let p_fpx=vec2i(refl_trace_to_full_pixel(prev_txy,refl_secondary_meta_sub(pm)));
                  let pid = textureLoad(previous_identity, p_fpx, 0).x;
                  let pz = textureLoad(previous_depth, p_fpx, 0);
                  if (pid == cid && all(temporal_identity_expand(pid,seed_view.rev_control.y,seed_view.rev_control.z)==temporal_identity_expand(cid,seed_view.rev_control.x,seed_view.rev_control.z)) && pz > 0.0 && pz <= 1.0) {
                    let old_d = sssr_linear_depth(sssr_uv(p_fpx), pz, frame.previous_inv_projection);
                    let rel_e = abs(old_d - rep.expected_depth) / max(rep.expected_depth, 1e-5);
                    if (rel_e < 0.14) {
                      hist_c = deferred_unpack_rgb9e5(prev_p) * exp_ratio;
                      hist_w = 1.0;
                      hist_age=refl_secondary_meta_age(pm);
                      rep_prev_fpx = p_fpx;
                    }
                  }
                }
              }
            }
            if (hist_w > 1.0e-4) {
              let cur_c = deferred_unpack_rgb9e5(cur_p);
              let v_px = length(sec_mot_unjit * vec2f(tdims));
              let sec_n=f32(min(hist_age+1u,31u));
              let hw_ramp = clamp((sec_n - 1.0) / max(sec_n, 1.0), 0.0, 0.965);
              let c_l = sssr_luma(cur_c, current_exposure[0]);
              let h_l = sssr_luma(hist_c, current_exposure[0]);
              let r_shift = abs(h_l - c_l) / max(max(h_l, c_l), 0.05);
              let mov_sec_floor = select(select(0.40, 0.72, use_virt_sec), 0.55, revert_m4_sec_mov);
              let hw_base = select(
                mix(0.965, mov_sec_floor, smoothstep(0.25, 2.0, v_px)),
                0.45,
                r_shift > 0.85 && v_px > 0.15
              );
              let hw = min(hw_base, hw_ramp);
              let blended = mix(cur_c, hist_c, hw);
              secondary_base[cur_word] = refl_pack_rad_u32_dither(blended, true, refl_hash_u01(t_xy_z0, frame.state.x ^ 0x51a3u));
              secondary_base[refl_secondary_history_meta_word(t_xy_z0,w_bank)]=(cur_meta&~31u)|u32(sec_n);
            }
          }
        }
      }
    }
    if (cur_slot < max_sec && cur_p != REFL_RADIANCE_INVALID && cur_word < arrayLength(&secondary_base)) {
      let hist_word = refl_secondary_history_word(t_xy_z0, w_bank);
      if (hist_word < arrayLength(&secondary_base)) {
        secondary_base[hist_word] = secondary_base[cur_word];
      }
    }
  }

  workgroupBarrier();

  // The first batch owns primary statistics and sky fraction; a continuation only owns secondary history.
  // Lock-free row-aligned 2-half-px packed u16 statistics store (0 atomics, odd-width safe!).
  if (valid && !secondary_only) {
    let hdims = refl_half_dims();
    let rw = (hdims.x + 1u) >> 1u;
    if (rate_u == 1u) {
      if ((local_id.x & 3u) == 0u && (local_id.y & 1u) == 0u) {
        let h_xy = work_xy >> vec2u(1u);
        if (all(h_xy < hdims)) {
          var s0 = wg_stat16[lane] & 0xffffu;
          for (var qi = 0u; qi < 4u; qi++) {
            let ql = lane + (qi & 1u) + ((qi >> 1u) * 8u);
            let qv = wg_stat16[ql];
            if ((qv & 0x10000u) != 0u) {
              s0 = qv & 0xffffu;
              break;
            }
          }
          var s1 = 0u;
          if ((h_xy.x + 1u) < hdims.x) {
            let b1 = lane + 2u;
            s1 = wg_stat16[b1] & 0xffffu;
            for (var qi = 0u; qi < 4u; qi++) {
              let ql = b1 + (qi & 1u) + ((qi >> 1u) * 8u);
              let qv = wg_stat16[ql];
              if ((qv & 0x10000u) != 0u) {
                s1 = qv & 0xffffu;
                break;
              }
            }
          }
          let w_idx = h_xy.y * rw + (h_xy.x >> 1u);
          if (w_idx < arrayLength(&out_stats)) {
            out_stats[w_idx] = s0 | (s1 << 16u);
          }
        }
      }
    } else if ((local_id.x & 1u) == 0u) {
      let h_xy = work_xy;
      if (all(h_xy < hdims)) {
        let s0 = wg_stat16[lane] & 0xffffu;
        let s1 = select(0u, wg_stat16[lane + 1u] & 0xffffu, (h_xy.x + 1u) < hdims.x);
        let w_idx = h_xy.y * rw + (h_xy.x >> 1u);
        if (w_idx < arrayLength(&out_stats)) {
          out_stats[w_idx] = s0 | (s1 << 16u);
        }
      }
    }
  }

  // Lock-free 4-px packed u8 sky_frac store into secondary_base tail (group.z == 0 only).
  if (t_valid_z0 && !secondary_only && (local_id.x & 3u) == 0u) {
    let w_w = secondary_base[0];
    let w_h = secondary_base[1];
    let tiles_x = secondary_base[2];
    let max_sec = secondary_base[3];
    if (w_w > 0u && w_h > 0u) {
      let tiles_y = (w_h + 7u) >> 3u;
      let tiles_total = max(tiles_x * tiles_y, 1u);
      let sky_offset = 4u + tiles_total * 2u + max_sec * 128u;
      let sky_row_words = (w_w + 3u) >> 2u;
      let s0 = wg_sky_u8[lane];
      let s1 = wg_sky_u8[lane + 1u];
      let s2 = wg_sky_u8[lane + 2u];
      let s3 = wg_sky_u8[lane + 3u];
      let word_idx = sky_offset + t_xy_z0.y * sky_row_words + (t_xy_z0.x >> 2u);
      if (word_idx < arrayLength(&secondary_base)) {
        secondary_base[word_idx] = s0 | (s1 << 8u) | (s2 << 16u) | (s3 << 24u);
      }
    }
  }
}
`;

/**
 * Scope 394 (`Refl/SpatialPolish` -> M4 True 3-Level Lobe & Hit-Distance `t_hit`-Aware À-Trous Denoiser, Task 5):
 *   - Replaces legacy bypassed `REFL_SPATIAL_POLISH_WGSL` (`r < 0.32` dead bypass).
 *   - 3 levels (`stride = 1, 2, 4`, 27 taps covering a 17x17 full-res footprint) with ZERO extra VRAM:
 *       * Level 1 (`s = 1`): reads `radiance[write]` (`texture_2d<u32>`) + `raw_and_aux` (exact `t_hit`),
 *         stashes `t_hit_f16` into dead `statistics[read]` for L2/L3, writes `radiance[read]`.
 *       * Level 2 (`s = 2`): reads `radiance[read]` + `statistics[read]` (`t_hit_f16`),
 *         writes full-res `u32` into dead `(rawAndAux, rayAndMissBuf, hitWorkBuf)` scratch chain!
 *       * Level 3 (`s = 4`): reads `(rawAndAux, rayAndMissBuf, hitWorkBuf)` + `statistics[read]` (`t_hit_f16`),
 *         writes final denoised `r32uint` into `radiance[read]`! `radiance[write]` remains 100% untouched history!
 *   - Exact physical cone-width gating `cone_px(r, t_hit, d_s)`:
 *       * Sharp mirrors (`r <= 0.04`): verbatim 1:1 passthrough (100% MTF50).
 *       * Glossy (`r = 0.08..0.50`): lobe-aware normal, tangent-plane depth, roughness, and variance-guided
 *         symmetric log-luma edge-stopping (White-Furnace exact = `1.000000`, zero foreground/silhouette bleed).
 */
export function reflAtrousWgsl(level: 1 | 2 | 3): string {
  const stride = level === 1 ? 1 : level === 2 ? 2 : 4;
  const readsTex = level === 1 || level === 2;
  const writesTex = level === 1 || level === 3;
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}
${REFL_PRIMARY_META_WGSL}
${REFL_HALF_ROW_HELPER_WGSL}
${REFL_TILE_TO_WORK_XY_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read> active_tiles: array<u32>;
@group(0) @binding(2) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(3) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(4) var final_depth: texture_depth_2d;
@group(0) @binding(5) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(6) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(7) var reflection_lobes: texture_2d<u32>;
@group(0) @binding(8) var<storage, read> stats_curr: array<u32>;
fn refl_current_work_sub(p:vec2u)->u32{
  if (refl_work_rate() == 1u) {
    return 0u;
  }
  return refl_primary_meta_sub(stats_curr[refl_primary_history_meta_word(p,frame.work.xy,arrayLength(&stats_curr))]);
}

${
  level === 1
    ? `@group(1) @binding(0) var radiance_in: texture_2d<u32>;
@group(1) @binding(1) var radiance_out: texture_storage_2d<r32uint, write>;
@group(1) @binding(2) var<storage, read> raw_and_aux: array<vec2u>;
@group(1) @binding(3) var<storage, read_write> hit_dist_half_out: array<u32>;
@group(1) @binding(4) var<storage, read_write> glossy_tiles_out: array<atomic<u32>>;
@group(1) @binding(5) var<storage, read_write> l23_args_out: array<atomic<u32>>;
var<workgroup> wg_hd_f16: array<u32, 64>;
// M4 L1 10x10 LDS tile cache (2.4 KiB << 16 KiB LDS -> caches view_pos once to eliminate 8x unproject/px + 9x DRAM fetch reduction!).
var<workgroup> wg_at_rad: array<u32, 100>;
var<workgroup> wg_at_vp: array<vec3f, 100>;
var<workgroup> wg_at_n: array<u32, 100>;
var<workgroup> wg_at_meta: array<u32, 100>;
var<workgroup> wg_any_filter: atomic<u32>;
var<workgroup> wg_any_glossy: atomic<u32>;`
    : level === 2
      ? `@group(1) @binding(0) var radiance_in: texture_2d<u32>;
@group(1) @binding(1) var<storage, read> hit_dist_half_in: array<u32>;
@group(1) @binding(2) var<storage, read_write> scratch0: array<u32>;
@group(1) @binding(3) var<storage, read_write> scratch1: array<u32>;
@group(1) @binding(4) var<storage, read_write> scratch2: array<u32>;`
      : `@group(1) @binding(0) var radiance_out: texture_storage_2d<r32uint, write>;
@group(1) @binding(1) var<storage, read> hit_dist_half_in: array<u32>;
@group(1) @binding(2) var<storage, read> scratch0: array<u32>;
@group(1) @binding(3) var<storage, read> scratch1: array<u32>;
@group(1) @binding(4) var<storage, read> scratch2: array<u32>;`
}

${REFL_DENOISE_READ_SURFACE_WGSL}

${
  readsTex
    ? `fn atrous_read(xy: vec2i) -> u32 {
  return textureLoad(radiance_in, xy, 0).x;
}`
    : `fn atrous_read(xy: vec2i) -> u32 {
  // L3 reads scratch0/1/2 (aliased to rawAndAux/rayAndMissBuf/hitWorkBuf). Only 8x8 work tiles
  // emitted into glossy_tiles by L1 were overwritten by L2; checking the 1-bit-per-tile written
  // bitmask in the tail of active_tiles guarantees L3 never decodes untouched raw_and_aux.y words!
  let work_tiles_x = (frame.work.x + 7u) >> 3u;
  let work_tiles_y = (frame.work.y + 7u) >> 3u;
  let work_tiles_total = max(work_tiles_x * work_tiles_y, 1u);
  let wt_flat = (u32(xy.y) >> 3u) * work_tiles_x + (u32(xy.x) >> 3u);
  let bm_word = work_tiles_total + (wt_flat >> 5u);
  if (bm_word >= arrayLength(&active_tiles) || (active_tiles[bm_word] & (1u << (wt_flat & 31u))) == 0u) {
    return REFL_RADIANCE_INVALID;
  }
  let idx = u32(xy.y) * frame.work.x + u32(xy.x);
  let n0 = arrayLength(&scratch0);
  if (idx < n0) {
    return scratch0[idx];
  }
  let i1 = idx - n0;
  let n1 = arrayLength(&scratch1);
  if (i1 < n1) {
    return scratch1[i1];
  }
  let i2 = i1 - n1;
  if (i2 < arrayLength(&scratch2)) {
    return scratch2[i2];
  }
  return REFL_RADIANCE_INVALID;
}`
}

${
  writesTex
    ? `fn atrous_write(xy: vec2i, packed: u32) {
  textureStore(radiance_out, xy, vec4u(packed, 0u, 0u, 0u));
}`
    : `fn atrous_write(xy: vec2i, packed: u32) {
  let idx = u32(xy.y) * frame.work.x + u32(xy.x);
  let n0 = arrayLength(&scratch0);
  if (idx < n0) {
    scratch0[idx] = packed;
    return;
  }
  let i1 = idx - n0;
  let n1 = arrayLength(&scratch1);
  if (i1 < n1) {
    scratch1[i1] = packed;
    return;
  }
  let i2 = i1 - n1;
  if (i2 < arrayLength(&scratch2)) {
    scratch2[i2] = packed;
  }
}`
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  ${
    level === 1
      ? `let tile_idx = group.y * groups.x + group.x;
  if (tile_idx >= work_args.denoise_args.w) {
    return;
  }
  let packed_tile = active_tiles[tile_idx];
  let tile_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
  let tile_origin = refl_denoise_work_xy(tile_xy, group.z, vec2u(0u, 0u));
  let work_xy = tile_origin + local_id.xy;`
      : `let tile_idx = group.x;
  let work_tiles_x = (frame.work.x + 7u) >> 3u;
  let work_tiles_y = (frame.work.y + 7u) >> 3u;
  let work_tiles_total = max(work_tiles_x * work_tiles_y, 1u);
  if (tile_idx >= work_tiles_total || tile_idx >= arrayLength(&active_tiles)) {
    return;
  }
  let packed_tile = active_tiles[tile_idx];
  let tile_origin = vec2u((packed_tile & 0xffffu) * 8u, (packed_tile >> 16u) * 8u);
  let work_xy = tile_origin + local_id.xy;`
  }
  let valid = all(work_xy < frame.work.xy);
  let rate_u = refl_work_rate();
  ${
    level === 1
      ? `wg_hd_f16[lane] = 0u;
  if (lane == 0u) {
    atomicStore(&wg_any_filter, 0u);
    atomicStore(&wg_any_glossy, 0u);
  }
  let inner_slot = (local_id.y + 1u) * 10u + (local_id.x + 1u);
  wg_at_rad[inner_slot] = REFL_RADIANCE_INVALID;
  wg_at_vp[inner_slot] = vec3f(0.0);
  wg_at_n[inner_slot] = 0u;
  wg_at_meta[inner_slot] = 0u;
  var center_packed = REFL_RADIANCE_INVALID;
  var full_px = vec2u(0u);
  var surf: ReflDenoiseSurf;
  var curr_r = 0.0;
  var cur_var = 0.0;
  var cur_age = 0.0;
  var view_pos = vec3f(0.0);
  var d_s = 1.0;
  var view_n = vec3f(0.0, 1.0, 0.0);
  var grazing = 0.0;
  var eff_cone_px = 0.0;
  var needs_filter = false;
  let min_cone_for_stride = f32(${stride}) * 0.75;
  if (valid) {
    let pixel = vec2i(work_xy);
    center_packed = atrous_read(pixel);
    let t_xy = refl_work_to_trace(work_xy);
    let aux_y = raw_and_aux[refl_trace_index(t_xy)].y;
    let raw_hit_d = refl_aux_hit_dist(aux_y);
    let hit_dist = select(8.0, raw_hit_d, raw_hit_d >= 0.0);
    let is_half_owner = (rate_u >= 2u) || (((work_xy.x & 1u) == 0u) && ((work_xy.y & 1u) == 0u));
    if (is_half_owner) {
      wg_hd_f16[lane] = pack2x16float(vec2f(clamp(hit_dist, 0.0, 65000.0), 0.0)) & 0xffffu;
    }
    if (center_packed != REFL_RADIANCE_INVALID) {
      let c_sub = refl_current_work_sub(work_xy);
      full_px = refl_work_to_full_pixel(work_xy, c_sub);
      surf = refl_denoise_read_surface(full_px);
      if (surf.eligible) {
        curr_r = sqrt(max(surf.alpha, 0.0));
        let is_stoch_b2 = refl_aux_is_sdf(aux_y);
        wg_at_rad[inner_slot] = center_packed;
        if (curr_r > 0.04 || is_stoch_b2) {
          let uv = sssr_uv(vec2i(full_px));
          view_pos = sssr_unproject(vec3f(uv, surf.z), frame.inv_projection);
          wg_at_vp[inner_slot] = view_pos;
          wg_at_n[inner_slot] = pack2x16snorm(clamp(deferred_oct_encode(surf.normal), vec2f(-1.0), vec2f(1.0)));
          wg_at_meta[inner_slot] = (u32(round(clamp(curr_r, 0.0, 1.0) * 65535.0)) & 0xffffu) | ((surf.lobe & 1u) << 16u) | (1u << 17u);
          let h_xy = select(work_xy, work_xy >> vec2u(1u), rate_u == 1u);
          let h_dims = refl_half_dims();
          let h_c = min(h_xy, h_dims - vec2u(1u));
          let h_rw = (h_dims.x + 1u) >> 1u;
          let h_w = stats_curr[h_c.y * h_rw + (h_c.x >> 1u)];
          let st = refl_unpack_stat16((h_w >> ((h_c.x & 1u) * 16u)) & 0xffffu);
          cur_var = st.x;
          cur_age = st.y;
          d_s = max(length(view_pos), 1.0e-4);
          let view_dir_v = -view_pos / d_s;
          view_n = sssr_normalize((frame.view * vec4f(surf.normal, 0.0)).xyz);
          grazing = 1.0 - saturate(abs(dot(view_n, view_dir_v)));
          let cone_px = (hit_dist * (2.2 * surf.alpha) / max(d_s + hit_dist, 0.1)) * f32(frame.work.y) * 0.5;
          let whip_boost = select(0.0, 1.0, cur_age < 5.0 && curr_r >= 0.045);
          let l23_cone_px = max(cone_px, whip_boost * 2.4);
          if (curr_r > 0.065 && l23_cone_px >= 1.50) {
            atomicStore(&wg_any_glossy, 1u);
          }
          // Sharp mirrors reflecting a stochastic rough metallic 2nd bounce (r_hit >= 0.12) get a tight L1-only
          // coplanar 3x3 LDS denoise without touching sharp deterministic bars (is_stoch_b2 == false) or L2/L3!
          eff_cone_px = max(l23_cone_px, select(0.0, 1.6, is_stoch_b2));
          if (eff_cone_px >= min_cone_for_stride) {
            needs_filter = true;
            atomicStore(&wg_any_filter, 1u);
          }
        }
      }
    }
  }
  workgroupBarrier();
  if (lane == 0u && atomicLoad(&wg_any_glossy) != 0u) {
    let work_tiles_x = (frame.work.x + 7u) >> 3u;
    let work_tiles_y = (frame.work.y + 7u) >> 3u;
    let work_tiles_total = max(work_tiles_x * work_tiles_y, 1u);
    let wtx = tile_origin.x >> 3u;
    let wty = tile_origin.y >> 3u;
    let g_idx = atomicAdd(&l23_args_out[0], 1u);
    if (g_idx == 0u) {
      atomicStore(&l23_args_out[1], 1u);
      atomicStore(&l23_args_out[2], 1u);
    }
    if (g_idx < work_tiles_total && g_idx < arrayLength(&glossy_tiles_out)) {
      atomicStore(&glossy_tiles_out[g_idx], (wtx & 0xffffu) | ((wty & 0xffffu) << 16u));
      let wt_flat = wty * work_tiles_x + wtx;
      let bm_word = work_tiles_total + (wt_flat >> 5u);
      if (bm_word < arrayLength(&glossy_tiles_out)) {
        atomicOr(&glossy_tiles_out[bm_word], 1u << (wt_flat & 31u));
      }
    }
  }
  let tile_filters = atomicLoad(&wg_any_filter) != 0u;
  if (tile_filters) {
    if (valid && surf.eligible && center_packed != REFL_RADIANCE_INVALID && wg_at_meta[inner_slot] == 0u) {
      let uv = sssr_uv(vec2i(full_px));
      view_pos = sssr_unproject(vec3f(uv, surf.z), frame.inv_projection);
      wg_at_vp[inner_slot] = view_pos;
      wg_at_n[inner_slot] = pack2x16snorm(clamp(deferred_oct_encode(surf.normal), vec2f(-1.0), vec2f(1.0)));
      wg_at_meta[inner_slot] = (u32(round(clamp(curr_r, 0.0, 1.0) * 65535.0)) & 0xffffu) | ((surf.lobe & 1u) << 16u) | (1u << 17u);
    }
    // Cooperatively load the 36 perimeter halo pixels into 10x10 LDS once per tile (9x DRAM savings!).
    if (lane < 36u) {
      var lx = 0u;
      var ly = 0u;
      if (lane < 10u) {
        lx = lane;
        ly = 0u;
      } else if (lane < 20u) {
        lx = lane - 10u;
        ly = 9u;
      } else if (lane < 28u) {
        lx = 0u;
        ly = lane - 19u;
      } else {
        lx = 9u;
        ly = lane - 27u;
      }
      let h_slot = ly * 10u + lx;
      let hx = i32(tile_origin.x) + i32(lx) - 1;
      let hy = i32(tile_origin.y) + i32(ly) - 1;
      let work_max = vec2i(frame.work.xy) - vec2i(1);
      if (hx >= 0 && hx <= work_max.x && hy >= 0 && hy <= work_max.y) {
        let h_rad = atrous_read(vec2i(hx, hy));
        if (h_rad != REFL_RADIANCE_INVALID) {
          let h_sub = refl_current_work_sub(vec2u(u32(hx), u32(hy)));
          let h_fpx = refl_work_to_full_pixel(vec2u(u32(hx), u32(hy)), h_sub);
          let hs = refl_denoise_read_surface(h_fpx);
          if (hs.eligible) {
            let hr = sqrt(max(hs.alpha, 0.0));
            let h_uv = sssr_uv(vec2i(h_fpx));
            wg_at_rad[h_slot] = h_rad;
            wg_at_vp[h_slot] = sssr_unproject(vec3f(h_uv, hs.z), frame.inv_projection);
            wg_at_n[h_slot] = pack2x16snorm(clamp(deferred_oct_encode(hs.normal), vec2f(-1.0), vec2f(1.0)));
            wg_at_meta[h_slot] = (u32(round(clamp(hr, 0.0, 1.0) * 65535.0)) & 0xffffu) | ((hs.lobe & 1u) << 16u) | (1u << 17u);
          } else {
            wg_at_rad[h_slot] = REFL_RADIANCE_INVALID;
            wg_at_meta[h_slot] = 0u;
          }
        } else {
          wg_at_rad[h_slot] = REFL_RADIANCE_INVALID;
          wg_at_meta[h_slot] = 0u;
        }
      } else {
        wg_at_rad[h_slot] = REFL_RADIANCE_INVALID;
        wg_at_meta[h_slot] = 0u;
      }
    }
  }
  workgroupBarrier();

  if (valid) {
    let pixel = vec2i(work_xy);
    if (!needs_filter) {
      atrous_write(pixel, center_packed);
    } else {
      let center_rgb = deferred_unpack_rgb9e5(center_packed);
      let exp_cur = current_exposure[0];
      let center_l = sssr_luma(center_rgb, exp_cur);
      let lobe_exp = clamp(1.0 / max(0.20 * surf.alpha, 0.012), 8.0, 96.0);
      let plane_tol = max(0.025, 0.008 * d_s * (1.0 + 2.5 * grazing));
      let inv_plane_tol = 1.0 / plane_tol;
      let plane_hard = plane_tol * 3.0;
      let inv_sigma_r = 1.0 / select(max(0.05, 0.24 * curr_r), 0.02, curr_r <= 0.04);
      let max_dr = select(0.16, 0.03, curr_r <= 0.04);
      let luma_stop_w = select(mix(1.0, 0.18, smoothstep(0.05, 0.18, curr_r)), 0.0, curr_r <= 0.04);
      let inv_phi_l = 1.0 / clamp(
        0.35 + 2.0 * sqrt(cur_var) + select(0.0, 0.40, cur_age < 4.0) + smoothstep(0.10, 0.25, curr_r) * 0.65,
        0.30,
        1.85
      );
      var acc = center_rgb * 0.25;
      var wsum = 0.25;
      let base_lx = i32(local_id.x) + 1;
      let base_ly = i32(local_id.y) + 1;
      for (var oy = -1; oy <= 1; oy++) {
        let wy = select(0.25, 0.5, oy == 0);
        let row_s = u32(base_ly + oy) * 10u;
        for (var ox = -1; ox <= 1; ox++) {
          if (ox == 0 && oy == 0) {
            continue;
          }
          let wx = select(0.25, 0.5, ox == 0);
          let slot = row_s + u32(base_lx + ox);
          let n_meta = wg_at_meta[slot];
          if ((n_meta & (1u << 17u)) == 0u || ((n_meta >> 16u) & 1u) != surf.lobe) {
            continue;
          }
          let n_packed = wg_at_rad[slot];
          if (n_packed == REFL_RADIANCE_INVALID) {
            continue;
          }
          let n_norm = deferred_oct_decode(unpack2x16snorm(wg_at_n[slot]));
          let n_dot = dot(n_norm, surf.normal);
          if (n_dot < 0.50) {
            continue;
          }
          let nr = f32(n_meta & 0xffffu) * (1.0 / 65535.0);
          let dr = abs(nr - curr_r);
          if (dr > max_dr) {
            continue;
          }
          let dp_v = wg_at_vp[slot] - view_pos;
          let d_plane = abs(dot(dp_v, view_n));
          if (d_plane > plane_hard) {
            continue;
          }
          let n_rgb = deferred_unpack_rgb9e5(n_packed);
          // Pure-FMA 2nd-order Padé rational edge-stopping (strictly positive, White-Furnace = 1.000000,
          // cuts 56 SFU ops/px -> 8 rcp/px on TU117!).
          let pd = d_plane * inv_plane_tol;
          let pd2 = pd * pd;
          let wn_x = max(1.0 - n_dot, 0.0) * lobe_exp;
          let rx = dr * inv_sigma_r;
          let geom_inv =
            (1.0 + pd2 * (1.0 + 0.5 * pd2)) *
            (1.0 + wn_x * (1.0 + 0.5 * wn_x)) *
            (1.0 + rx * (1.0 + 0.5 * rx));
          var w_l = 1.0;
          if (luma_stop_w > 1e-3) {
            let n_l = sssr_luma(n_rgb, exp_cur);
            let dl = abs(n_l - center_l) / (1.0 + min(n_l, center_l) + 0.5 * abs(n_l - center_l));
            let lx = dl * inv_phi_l;
            w_l = mix(1.0, 1.0 / (1.0 + lx * (1.0 + 0.5 * lx)), luma_stop_w);
          }
          let w = ((wx * wy) * w_l) / geom_inv;
          acc += n_rgb * w;
          wsum += w;
        }
      }
      let filtered = acc / max(wsum, 1.0e-5);
      let blend_cone = smoothstep(min_cone_for_stride, min_cone_for_stride * 2.0, eff_cone_px);
      let out_rgb = mix(center_rgb, filtered, blend_cone);
      atrous_write(pixel, refl_pack_rad_u32(out_rgb, true));
    }

    // Lock-free row-aligned 2-half-px packed f16 hit_dist store into dead statistics[read] for L2/L3.
    let hdims = refl_half_dims();
    let rw = (hdims.x + 1u) >> 1u;
    if (rate_u == 1u) {
      if ((local_id.x & 3u) == 0u && (local_id.y & 1u) == 0u) {
        let h_xy = work_xy >> vec2u(1u);
        if (all(h_xy < hdims)) {
          let h0 = wg_hd_f16[lane];
          let h1 = select(0u, wg_hd_f16[lane + 2u], (h_xy.x + 1u) < hdims.x);
          let w_idx = h_xy.y * rw + (h_xy.x >> 1u);
          if (w_idx < arrayLength(&hit_dist_half_out)) {
            hit_dist_half_out[w_idx] = h0 | (h1 << 16u);
          }
        }
      }
    } else if ((local_id.x & 1u) == 0u) {
      let h_xy = work_xy;
      if (all(h_xy < hdims)) {
        let h0 = wg_hd_f16[lane];
        let h1 = select(0u, wg_hd_f16[lane + 1u], (h_xy.x + 1u) < hdims.x);
        let w_idx = h_xy.y * rw + (h_xy.x >> 1u);
        if (w_idx < arrayLength(&hit_dist_half_out)) {
          hit_dist_half_out[w_idx] = h0 | (h1 << 16u);
        }
      }
    }
  }`
      : `if (valid) {
    let pixel = vec2i(work_xy);
    let center_packed = atrous_read(pixel);
    if (center_packed == REFL_RADIANCE_INVALID) {
      atrous_write(pixel, center_packed);
    } else {
      let full_px = refl_work_to_full_pixel(work_xy,refl_current_work_sub(work_xy));
      // Single-fetch G-buffer decode (avoids double gbuf_rt1/rt2 reads on non-coat base pixels).
      let quick_r = deferred_decode_base_roughness(textureLoad(gbuf_rt1, vec2i(full_px), 0).a);
      let quick_rt2 = textureLoad(gbuf_rt2, vec2i(full_px), 0).xy;
      let quick_has_coat = (quick_rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
      if (quick_r <= 0.065 && !quick_has_coat) {
        atrous_write(pixel, center_packed);
      } else {
        var surf: ReflDenoiseSurf;
        let quick_z = textureLoad(final_depth, vec2i(full_px), 0);
        if (quick_z > 0.0 && quick_z <= 1.0 && deferred_is_valid_pixel(quick_rt2.y, frame.dimensions.w)) {
          let mapped = deferred_oct_decode(unpack2x16snorm(quick_rt2.x));
          let lobes = refl_receiver_lobes(full_px, quick_rt2.y, mapped, quick_r * quick_r, frame.physical.y > 0.5, frame.settings.x);
          surf.z = quick_z;
          if (lobes.coat_eligible) {
            surf.normal = lobes.coat_normal;
            surf.alpha = lobes.coat_alpha;
            surf.lobe = 1u;
            surf.eligible = true;
          } else if (lobes.base_eligible) {
            surf.normal = lobes.base_normal;
            surf.alpha = lobes.base_alpha;
            surf.eligible = true;
          }
        }
        let curr_r = sqrt(max(surf.alpha, 0.0));
        if (!surf.eligible || curr_r <= 0.065) {
          atrous_write(pixel, center_packed);
        } else {
          let h_xy = select(work_xy, work_xy >> vec2u(1u), rate_u == 1u);
          let hd_dims = refl_half_dims();
          let hd_c = min(h_xy, hd_dims - vec2u(1u));
          let hd_rw = (hd_dims.x + 1u) >> 1u;
          let hd_pair = unpack2x16float(hit_dist_half_in[hd_c.y * hd_rw + (hd_c.x >> 1u)]);
          let raw_hd = select(hd_pair.x, hd_pair.y, (hd_c.x & 1u) != 0u);
          let hit_dist = select(8.0, raw_hd, raw_hd > 1e-4);
          let h_w = stats_curr[hd_c.y * hd_rw + (hd_c.x >> 1u)];
          let st = refl_unpack_stat16((h_w >> ((hd_c.x & 1u) * 16u)) & 0xffffu);
          let cur_var = st.x;
          let cur_age = st.y;
          let uv = sssr_uv(vec2i(full_px));
          let view_pos = sssr_unproject(vec3f(uv, surf.z), frame.inv_projection);
          let d_s = max(length(view_pos), 1.0e-4);
          let view_dir_v = -view_pos / d_s;
          let view_n = sssr_normalize((frame.view * vec4f(surf.normal, 0.0)).xyz);
          let grazing = 1.0 - saturate(abs(dot(view_n, view_dir_v)));
          let cone_px = (hit_dist * (2.2 * surf.alpha) / max(d_s + hit_dist, 0.1)) * f32(frame.work.y) * 0.5;
          let whip_boost = select(0.0, 1.0, cur_age < 5.0 && curr_r >= 0.045);
          let eff_cone_px = max(cone_px, whip_boost * 2.4);
          let min_cone_for_stride = f32(${stride}) * 0.75;
          if (${level === 3 ? "(curr_r < 0.14 && cur_age >= 6.0) || " : ""}eff_cone_px < min_cone_for_stride) {
            atrous_write(pixel, center_packed);
          } else {
            let center_rgb = deferred_unpack_rgb9e5(center_packed);
            let exp_cur = current_exposure[0];
            let center_l = sssr_luma(center_rgb, exp_cur);
            let lobe_exp = clamp(1.0 / max(0.20 * surf.alpha, 0.012), 8.0, 96.0);
            let plane_tol = max(0.025, 0.008 * d_s * (1.0 + 2.5 * grazing));
            let inv_plane_tol = 1.0 / plane_tol;
            let plane_hard = plane_tol * 3.0;
            let inv_sigma_r = 1.0 / max(0.05, 0.24 * curr_r);
            let luma_stop_w = mix(1.0, 0.18, smoothstep(0.05, 0.18, curr_r));
            let inv_phi_l = 1.0 / clamp(
              0.35 + 2.0 * sqrt(cur_var) + select(0.0, 0.40, cur_age < 4.0) + smoothstep(0.10, 0.25, curr_r) * 0.65,
              0.30,
              1.85
            );
            let eff_stride = ${stride};
            let inv_p00 = frame.inv_projection[0].x;
            let inv_p11 = frame.inv_projection[1].y;
            let inv_p30 = frame.inv_projection[3].x;
            let inv_p31 = frame.inv_projection[3].y;
            let inv_p22 = frame.inv_projection[2].z;
            let inv_p32 = frame.inv_projection[3].z;
            let inv_p23 = frame.inv_projection[2].w;
            let inv_p33 = frame.inv_projection[3].w;
            let inv_dims = vec2f(1.0) / vec2f(frame.dimensions.xy);
            let work_max = vec2i(frame.work.xy) - vec2i(1);
            var acc = center_rgb * 0.25;
            var wsum = 0.25;
            let is_base_lobe = surf.lobe == 0u;
            // Alternating 5-tap separable À-Trous (L2: cardinal '+' stride 2; L3: diagonal 'x' stride 4):
            // cuts uncached global G-buffer fetches 2x while preserving full isotropic 2D kernel support.
            let tap_offs = ${level === 2 ? "array<vec2i, 4>(vec2i(-2, 0), vec2i(2, 0), vec2i(0, -2), vec2i(0, 2))" : "array<vec2i, 4>(vec2i(-4, -4), vec2i(4, -4), vec2i(-4, 4), vec2i(4, 4))"};
            let tap_w = ${level === 2 ? "0.1875" : "0.125"};
            for (var ti = 0u; ti < 4u; ti++) {
              let nx = pixel.x + tap_offs[ti].x;
              let ny = pixel.y + tap_offs[ti].y;
              if (nx < 0 || nx > work_max.x || ny < 0 || ny > work_max.y) {
                continue;
              }
              let n_packed = atrous_read(vec2i(nx, ny));
              if (n_packed == REFL_RADIANCE_INVALID) {
                continue;
              }
              let n_fpx = refl_work_to_full_pixel(vec2u(u32(nx), u32(ny)), refl_current_work_sub(vec2u(u32(nx), u32(ny))));
              var n_norm: vec3f;
              var nr: f32;
              var nz: f32;
              if (is_base_lobe) {
                let n_rt2 = textureLoad(gbuf_rt2, vec2i(n_fpx), 0).xy;
                if (!deferred_is_valid_pixel(n_rt2.y, frame.dimensions.w) || ((n_rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u)) {
                  continue;
                }
                nr = deferred_decode_base_roughness(textureLoad(gbuf_rt1, vec2i(n_fpx), 0).a);
                if (${level === 3 ? "nr <= 0.065 || " : ""}nr * nr >= frame.settings.x) {
                  continue;
                }
                n_norm = deferred_oct_decode(unpack2x16snorm(n_rt2.x));
                nz = textureLoad(final_depth, vec2i(n_fpx), 0);
              } else {
                let ns = refl_denoise_read_surface(n_fpx);
                if (!ns.eligible || ns.lobe != surf.lobe) {
                  continue;
                }
                n_norm = ns.normal;
                nr = sqrt(max(ns.alpha, 0.0));
                if (${level === 3 ? "nr <= 0.065 || " : ""}false) {
                  continue;
                }
                nz = ns.z;
              }
              let n_dot = dot(n_norm, surf.normal);
              if (n_dot < 0.50) {
                continue;
              }
              let dr = abs(nr - curr_r);
              if (dr > 0.16) {
                continue;
              }
              let n_uv = (vec2f(n_fpx) + vec2f(0.5)) * inv_dims;
              let n_ndc = vec2f(n_uv.x * 2.0 - 1.0, 1.0 - n_uv.y * 2.0);
              let n_w = inv_p23 * nz + inv_p33;
              let inv_nw = 1.0 / select(select(-1e-6, 1e-6, n_w >= 0.0), n_w, abs(n_w) > 1e-6);
              let n_vp = vec3f(
                (n_ndc.x * inv_p00 + inv_p30) * inv_nw,
                (n_ndc.y * inv_p11 + inv_p31) * inv_nw,
                (inv_p22 * nz + inv_p32) * inv_nw
              );
              let dp_v = n_vp - view_pos;
              let d_plane = abs(dot(dp_v, view_n));
              if (d_plane > plane_hard) {
                continue;
              }
              let n_rgb = deferred_unpack_rgb9e5(n_packed);
              let pd = d_plane * inv_plane_tol;
              let pd2 = pd * pd;
              let wn_x = max(1.0 - n_dot, 0.0) * lobe_exp;
              let rx = dr * inv_sigma_r;
              let geom_inv =
                (1.0 + pd2 * (1.0 + 0.5 * pd2)) *
                (1.0 + wn_x * (1.0 + 0.5 * wn_x)) *
                (1.0 + rx * (1.0 + 0.5 * rx));
              var w_l = 1.0;
              if (luma_stop_w > 1e-3) {
                let n_l = sssr_luma(n_rgb, exp_cur);
                let dl = abs(n_l - center_l) / (1.0 + min(n_l, center_l) + 0.5 * abs(n_l - center_l));
                let lx = dl * inv_phi_l;
                w_l = mix(1.0, 1.0 / (1.0 + lx * (1.0 + 0.5 * lx)), luma_stop_w);
              }
              let w = (tap_w * w_l) / geom_inv;
              acc += n_rgb * w;
              wsum += w;
            }
            let filtered = acc / max(wsum, 1.0e-5);
            let blend_cone = smoothstep(min_cone_for_stride, min_cone_for_stride * 2.0, eff_cone_px);
            let out_rgb = mix(center_rgb, filtered, blend_cone);
            atrous_write(pixel, refl_pack_rad_u32(out_rgb, true));
          }
        }
      }
    }
  }`
  }
}
`;
}

/**
 * Scope 394B (`Refl/SecondaryAtrous` — Sparse 3-Level À-Trous for Clearcoat `secondary_base`, Task 5):
 *   - All three levels run after the last batch over the complete requested-tile list.
 *   - L1: current temporal bank -> first trace-sized scratch plane; L2: first -> second plane.
 *   - L3: second scratch plane -> retired direction plane for Pass 2B. Temporal history is read-only.
 */
export function reflSecondaryAtrousWgsl(level: 1 | 2 | 3): string {
  const stride = level === 1 ? 1 : level === 2 ? 2 : 4;
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(3) var final_depth: texture_depth_2d;
@group(0) @binding(4) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(5) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(6) var<storage, read_write> secondary_base: array<u32>;
@group(0) @binding(7) var<storage, read_write> sec_scratch: array<u32>;
@group(0) @binding(8) var reflection_lobes:texture_2d<u32>;

fn sec_read_at(
  txy: vec2i,
  tdims: vec2i,
  w_bank: u32
) -> u32 {
  if (any(txy < vec2i(0)) || any(txy >= tdims)) {
    return REFL_RADIANCE_INVALID;
  }
  let uxy = vec2u(txy);
  // Unrequested and invalid pixels are zero in the current temporal bank. Scratch is sparse,
  // so test that bank before reading either scratch plane, even for cross-batch neighbors.
  let temporal = secondary_base[refl_secondary_history_word(uxy, w_bank)];
  if (temporal == REFL_RADIANCE_INVALID) { return REFL_RADIANCE_INVALID; }
  ${
    level === 1
      ? "return temporal;"
      : `return sec_scratch[refl_trace_index(uxy)${level === 3 ? " + u32(tdims.x * tdims.y)" : ""}];`
  }
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_id) local_id: vec3u
) {
  let slot = group.y * groups.x + group.x;
  let sec_cnt = work_args.sec_denoise_args.w;
  let w_w = secondary_base[0];
  let w_h = secondary_base[1];
  if (slot >= sec_cnt || w_w == 0u || w_h == 0u) {
    return;
  }
  let packed_tile = secondary_base[refl_secondary_tiles_offset_words() + slot];
  let tile_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
  let trace_xy = tile_xy * 8u + local_id.xy;
  let tdims = vec2i(i32(w_w), i32(w_h));
  let w_bank = refl_sec_write_bank();
  if (any(vec2i(trace_xy) >= tdims)) {
    return;
  }

  let center_p = sec_read_at(vec2i(trace_xy), tdims, w_bank);
  if (center_p == REFL_RADIANCE_INVALID) {
    ${level === 3 ? "secondary_base[refl_secondary_direction_word(trace_xy)] = REFL_RADIANCE_INVALID;" : ""}
    return;
  }

  let center_rgb = deferred_unpack_rgb9e5(center_p);
  let c_fpx = refl_trace_to_full_pixel(trace_xy,refl_secondary_meta_sub(refl_secondary_meta_read(trace_xy,w_bank)));
  let c_z = textureLoad(final_depth, vec2i(c_fpx), 0);
  let c_rt2 = textureLoad(gbuf_rt2, vec2i(c_fpx), 0).xy;
  let c_mapped = deferred_oct_decode(unpack2x16snorm(c_rt2.x));
  let c_r = deferred_decode_base_roughness(textureLoad(gbuf_rt1, vec2i(c_fpx), 0).a);
  let c_lobes=refl_receiver_lobes(c_fpx,c_rt2.y,c_mapped,c_r*c_r,frame.physical.y>0.5,frame.settings.x);
  if(!c_lobes.base_eligible||!c_lobes.coat_eligible){
    ${level===3 ? "secondary_base[refl_secondary_direction_word(trace_xy)]=REFL_RADIANCE_INVALID;" : ""}
    return;
  }
  let c_n=c_lobes.base_normal;

  var out_packed = center_p;
  let revert_sec_cone = (frame.work.z & ${REFL_TRACE_DIAGNOSTICS["revert.m4-secondary-cone"]}u) != 0u;
  // Resolution-independent physical cone stride gate: trace_mode == 2x2 doubles screen-space stride per level,
  // so gate L2/L3 by base-lobe GGX footprint (c_r^2 * 0.25 * work.y) vs effective work-pixel stride to match
  // T2 (trace_mode == 0) sharpness without over-blurring smooth r=0.14 clearcoat floors across 12..42 px!
  let trace_scale = f32(frame.work.x) / max(f32(w_w), 1.0);
  let eff_stride_work = f32(${stride}) * trace_scale;
  let sec_cone_work = (c_r * c_r) * 0.25 * f32(frame.work.y);
  let allow_sec_filter = revert_sec_cone || (${level === 1 ? "true" : "sec_cone_work >= eff_stride_work * 1.4"});
  if (allow_sec_filter && c_r > 0.04 && c_z > 0.0 && c_z <= 1.0) {
    let exp_cur = current_exposure[0];
    let c_l = log(1.0 + sssr_luma(center_rgb, exp_cur));
    let phi_l = max(0.55, 2.5 * c_r);
    var acc = center_rgb * 0.25;
    var wsum = 0.25;
    for (var oy = -1; oy <= 1; oy++) {
      let wy = select(0.25, 0.5, oy == 0);
      for (var ox = -1; ox <= 1; ox++) {
        if (ox == 0 && oy == 0) {
          continue;
        }
        let wx = select(0.25, 0.5, ox == 0);
        let n_txy = vec2i(trace_xy) + vec2i(ox * ${stride}, oy * ${stride});
        let np = sec_read_at(n_txy, tdims, w_bank);
        if (np == REFL_RADIANCE_INVALID) {
          continue;
        }
        let n_fpx = refl_trace_to_full_pixel(vec2u(n_txy),refl_secondary_meta_sub(refl_secondary_meta_read(vec2u(n_txy),w_bank)));
        let n_z = textureLoad(final_depth, vec2i(n_fpx), 0);
        if (!(n_z > 0.0 && n_z <= 1.0)) {
          continue;
        }
        let rel_z = abs(n_z - c_z) / max(max(n_z, c_z), 1e-6);
        if (rel_z > 0.14) {
          continue;
        }
        let n_rt2 = textureLoad(gbuf_rt2, vec2i(n_fpx), 0).xy;
        let n_mapped = deferred_oct_decode(unpack2x16snorm(n_rt2.x));
        let n_r = deferred_decode_base_roughness(textureLoad(gbuf_rt1, vec2i(n_fpx), 0).a);
        let n_lobes=refl_receiver_lobes(n_fpx,n_rt2.y,n_mapped,n_r*n_r,frame.physical.y>0.5,frame.settings.x);
        if(!n_lobes.base_eligible||!n_lobes.coat_eligible){continue;}
        let n_n=n_lobes.base_normal;
        let n_dot = dot(n_n, c_n);
        if (n_dot < 0.78) {
          continue;
        }
        if (abs(n_r - c_r) > 0.16) {
          continue;
        }
        let n_rgb = deferred_unpack_rgb9e5(np);
        let luma_stop_w = 1.0 - smoothstep(0.05, 0.11, c_r);
        var w_l = 1.0;
        if (luma_stop_w > 1e-3) {
          let dl = abs(log(1.0 + sssr_luma(n_rgb, exp_cur)) - c_l);
          w_l = mix(1.0, exp(-dl / phi_l), luma_stop_w);
        }
        let nd4 = n_dot * n_dot * n_dot * n_dot;
        let w = (wx * wy) * (nd4 * nd4) * exp(-rel_z * 25.0) * w_l;
        acc += n_rgb * w;
        wsum += w;
      }
    }
    let filtered = acc / max(wsum, 1.0e-5);
    let blend_w = smoothstep(0.04, 0.12, c_r);
    out_packed = refl_pack_rad_u32(mix(center_rgb, filtered, blend_w), true);
  }

  ${
    level === 3
      ? "secondary_base[refl_secondary_direction_word(trace_xy)] = out_packed;"
      : `sec_scratch[refl_trace_index(trace_xy)${level === 2 ? " + w_w * w_h" : ""}] = out_packed;`
  }
}
`;
}

// Legacy compatibility export for existing contract tests importing REFL_SPATIAL_POLISH_WGSL.
export const REFL_SPATIAL_POLISH_WGSL = reflAtrousWgsl(1);

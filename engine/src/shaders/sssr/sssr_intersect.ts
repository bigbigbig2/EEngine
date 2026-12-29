import {giBroadUncertainRiskWgsl} from "../gi/gi_broad_uncertain_risk.js";
import {GI_BROAD_MEDIUM_MATH_WGSL} from "../gi/gi_broad_medium.js";
import {ATMOSPHERE_RUNTIME_WGSL} from "../atmosphere/runtime.js";
import {giCurrentLightingFieldWgsl} from "../gi/gi_current_lighting_field.js";
import {GI_CURRENT_LIGHTING_RESPONSE_WGSL,GI_RASTER_FIELD_MATERIAL_WGSL} from "../gi/gi_current_lighting_response.js";
import {LIGHTING_BRDF_TYPES_WGSL,LIGHTING_BRDF_MATH_WGSL} from "../lighting_brdf.js";
import {GI_SECONDARY_MATERIAL_WGSL} from "../gi/gi_secondary_material.js";
import { AUTHORED_INDEPENDENT_DIRECTIONAL_ENERGY_WGSL } from "../authored_independent_directional_energy.js";
import {giInlineShadowAlphaAppendWgsl,giInlineShadowAlphaReadWgsl} from "../gi/gi_inline_shadow_alpha.js";
import {GI_SCENE_RAY_WGSL,giCompactFactArenaWgsl} from "../gi/gi_scene_query.js";
import {GPU_INSTANCE_RECORD_WGSL,GPU_INSTANCE_FLAGS} from "../../gpu/GpuInstanceAbi.js";
import {VIEW_GEOMETRY_WGSL} from "../../gpu/ViewGeometryAbi.js";
import { FOG_TYPES_AND_SAMPLING_WGSL } from "../fog.js";
import {fogOffAxisQualifiedWgsl} from "../atmosphere/height_fog.js";
import { SSSR_SURFACE_LOBES_WGSL } from "./sssr_surface_lobes.js";
import { OPAQUE_DEFERRED_FLAG_COAT } from "../deferred_surface_read.js";
import {
  REFL_TRACE_DIAGNOSTICS,
  REFL_HIT_KIND,
  REFL_HITLIGHT_CHUNK_SIZE,
  REFL_SECONDARY_NOT_REQUESTED,
  REFL_SECONDARY_PENDING,
  REFL_SECONDARY_REQUEST_BITS,
  REFL_SECONDARY_REQUEST_MASK,
  REFL_SECONDARY_POOL_WGSL, REFL_PRIMARY_META_WGSL,
  SSSR_INDIRECT_LAYOUT_WGSL, SSSR_RECEIVER_LOBES_WGSL
} from "../../render/reflections/SssrAbi.js";
import {
  REFL_OCT8_CODEC_WGSL,
  SSSR_FRAME_WGSL,
  SSSR_MATH_WGSL,
  REFL_INDEPENDENT_SAMPLE_WGSL,
  SSSR_VNDF_WGSL
} from "./sssr_common.js";
import { REFL_CHUNK_AND_QUEUE_WGSL } from "./refl_hit_light.js";
import { GI_WORLD_TRACE_KIND, GI_WORLD_TRACE_WGSL } from "../gi/gi_world_trace.js";
import { GI_SURFACE_CACHE_LOOKUP_WGSL } from "../gi/gi_surface_cache.js";
import { giWorldEnvironmentWgsl } from "../gi/gi_world_environment.js";
import {
  GI_CWBVH8_MASK_ALPHA_OMM,
  GI_CWBVH8_MASK_OPAQUE,
  GI_CWBVH8_MASK_TRANSPARENT_TINT,
  giCwbvh8RefractTraceInlineWgsl
} from "../gi/gi_cwbvh8.js";

export { SSSR_VNDF_WGSL };

const REFL_SEGMENT_MEDIA_WGSL = (air: boolean, fog: boolean,rgbExtinction=false,directionalIncident=false): string => /* wgsl */ `
fn refl_apply_media(
  world_origin: vec3f,
  hit_world: vec3f,
  hit_uv: vec2f,
  distance: f32,
  rad709_in: vec3f
) -> vec4f {
  var rad = rad709_in;var media_valid=true;
  ${
    air
      ? `if (atmosphere.diagnostic_mode == 0u && ((atmosphere.aerial_disabled==0u&&distance>=12.0) || (frame.work.w & 1u) != 0u)) {
    var seg_inscatter = vec3f(0.0);
    var seg_trans = vec3f(1.0);
    if (atmosphere.aerial_disabled==0u&&distance >= 12.0) {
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
      let fog_seg = fog_evaluate_off_axis_qualified(
        world_origin,
        hit_world,
        frame.view_projection,
        fog_params,
        atmosphere,
        fog_scatter_3d,${rgbExtinction?"fog_extinction_3d,":""}
        transmittance,
        sky_irradiance_lut,
        ${directionalIncident?"sky_view,":""}
        atmosphere_sampler
      );
      media_valid=fog_seg.valid;
      seg_inscatter = fog_seg.optical.inscattering + fog_seg.optical.transmittance * seg_inscatter;
      seg_trans *= fog_seg.optical.transmittance;
    }`
        : ""
    }
    rad = seg_inscatter + seg_trans * rad;
  }`
      : ""
  }
  return vec4f(max(rad,vec3f(0.0)),f32(media_valid));
}
fn refl_apply_escape_media(origin:vec3f,direction:vec3f,rad:vec3f)->vec4f {
  ${fog&&air?`
  if (frame.work.w&1u)!=0u&&fog_is_enabled(fog_params) {
    let q=fog_evaluate_escape_qualified(origin,direction,fog_params,atmosphere,transmittance,sky_irradiance_lut,atmosphere_sampler);
    return vec4f(max(q.optical.inscattering+q.optical.transmittance*rad,vec3f(0.0)),f32(q.valid));
  }`:""}
  return vec4f(rad,1.0);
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
  source_ordinal:u32, source_kind:u32,
  exp_cur: f32
) {
  let rad2020 = clamp(sssr_to2020(rad709 * exp_cur), vec3f(0.0), vec3f(65000.0));
  let packed_rad = refl_pack_rad_u32(rad2020, conf > 0.001);
  // Kind 4 remains generic provisional incident. Kinds 6/7 carry a
  // current SCREEN/WORLD static source identity for display reconstruction
  // only, with the high bit separating them from exact hit samples in the
  // same private metadata word. Unknown current products stay generic.
  let display_kind=source_kind==6u||source_kind==7u;
  let display_identity=refl_source_pack(source_ordinal,select(2u,3u,source_kind==7u));
  var exact_source=select(refl_source_pack(source_ordinal,select(source_kind,1u,is_sky)),0x00ffffffu,source_kind==4u);
  if display_kind {exact_source=select(0x00ffffffu,display_identity|0x80000000u,display_identity!=0u&&!is_secondary);}
  exact_source=select(0u,exact_source,packed_rad!=REFL_RADIANCE_INVALID);
  if (!is_secondary) {
    let source_word=refl_primary_trace_source_word(trace_xy);
    if source_word<arrayLength(&secondary_base) {secondary_base[source_word]=exact_source;}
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
        let candidate_word = refl_secondary_candidate_word(trace_xy);
        let request = secondary_base[candidate_word] & (0xfff80000u | ${REFL_SECONDARY_REQUEST_MASK}u);
        let d10=refl_pack_hit_dist10(dist_m,is_sky);
        secondary_base[candidate_word] = request | (d10 << ${REFL_SECONDARY_REQUEST_BITS}u);
        let meta_word=refl_secondary_history_meta_word(trace_xy,bank);
        if meta_word<arrayLength(&secondary_base) {
          secondary_base[meta_word]=select(0u,refl_secondary_meta_pack(1u,sub,hit_ordinal,d10,is_sdf),packed_rad!=REFL_RADIANCE_INVALID);
        }
        let source_word=refl_secondary_history_source_word(trace_xy,bank);
        if source_word<arrayLength(&secondary_base) {secondary_base[source_word]=exact_source;}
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
${REFL_SECONDARY_POOL_WGSL}
${REFL_PRIMARY_META_WGSL}
${VIEW_GEOMETRY_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(2) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(3) var reflection_lobes: texture_2d<u32>;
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


${REFL_INDEPENDENT_SAMPLE_WGSL}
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
    base_r = deferred_decode_base_roughness(textureLoad(gbuf_rt1, vec2i(pixel), 0).a);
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
    base_r = deferred_decode_base_roughness(textureLoad(gbuf_rt1, vec2i(pixel), 0).a);
    base_alpha = base_r * base_r;
    if (!(base_alpha < max_alpha)) {
      return c;
    }
  }
  let id = textureLoad(work_identity, vec2i(pixel), 0).x;
  if (id >= 0xfffffffdu) {
    return c;
  }
  let mapped_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let base_n = sssr_read_independent_lobe(pixel,mapped_n).normal;
  if (has_coat_flag) {
    let coat = sssr_read_coat_lobe(pixel, rt2.y, mapped_n);
    base_r = deferred_decode_base_roughness(textureLoad(gbuf_rt1, vec2i(pixel), 0).a);
    base_alpha = base_r * base_r;
    if (!coat.pending && coat.weight > 0.0) {
      let coat_r = coat.roughness;
      let coat_alpha = coat_r * coat_r;
      if (coat_alpha < max_alpha) {
        c.normal = coat.normal;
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
        var sec_slot = ${REFL_SECONDARY_NOT_REQUESTED}u;
        if (atomicLoad(&wg_tile_dual_sharp) != 0u) {
          let claimed = atomicAdd(&counts[3], 1u);
          if (claimed < tiles_total) {
            secondary_base[refl_secondary_tiles_offset_words() + claimed] = (group.x & 0xffffu) | ((group.y & 0xffffu) << 16u);
          }
          if (claimed < max_sec) {
            sec_slot = claimed;
            atomicAdd(&counts[393u], 1u);
          } else {
            sec_slot = ${REFL_SECONDARY_PENDING}u;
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
    var sample_valid=true;
    let kind=sssr_read_independent_lobe(chosen_pixel,chosen.normal).kind;
    if(chosen.lobe==0u && (kind==1u||kind==2u)){
      let q=refl_independent_sample(kind,sssr_normalize(view_origin),view_normal,chosen.alpha,chosen_pixel,frame.state.x);
      reflected_view=q.xyz;
      sample_valid=q.w>0.0;
      used_aniso=true;
    }
    if (chosen.lobe == 0u && !used_aniso) {
      let aniso = sssr_read_anisotropy(chosen_pixel);
      if (aniso.strength > 1.0e-3) {
        let view_t = sssr_normalize((frame.view * vec4f(aniso.tangent, 0.0)).xyz);
        reflected_view = sssr_reflection_aniso(sssr_normalize(view_origin), view_normal, view_t, chosen.alpha, aniso.strength, rnd);
        used_aniso = true;
      }
    }
    if (!used_aniso) {
      reflected_view = sssr_reflection(sssr_normalize(view_origin), view_normal, chosen.alpha, rnd);
    }
    if(sample_valid){
    let world_dir = sssr_normalize((frame.inv_view * vec4f(reflected_view, 0.0)).xyz);
    let bin = refl_64_bin_key(world_dir, view_depth, chosen.alpha);
    atomicAdd(&wg_bin_hist[bin],1u);

    var sec_flag = 0u;
    let primary_meta_word = refl_secondary_candidate_word(trace_xy);
    if primary_meta_word < arrayLength(&secondary_base) {
      secondary_base[primary_meta_word]=((1u|((chosen.lobe&1u)<<1u)|((chosen_sub&3u)<<2u))<<19u);
    }
    if (chosen.dual_sharp) {
      let base_vn = sssr_normalize((frame.view * vec4f(chosen.base_normal, 0.0)).xyz);
      let base_rv = sssr_reflection(sssr_normalize(view_origin), base_vn, chosen.base_alpha_prime, vec2f(rnd.y, rnd.x));
      let base_wd = sssr_normalize((frame.inv_view * vec4f(base_rv, 0.0)).xyz);
      let sec_bin = refl_64_bin_key(base_wd, view_depth, chosen.base_alpha_prime);
      let packed_sec_dir = pack2x16snorm(clamp(deferred_oct_encode(base_wd), vec2f(-1.0), vec2f(1.0)));
      let dir_word = refl_secondary_direction_word(trace_xy);
      if (dir_word < arrayLength(&secondary_base)) {
        secondary_base[dir_word] = packed_sec_dir;
      }
      let candidate_word = refl_secondary_candidate_word(trace_xy);
      if (candidate_word < arrayLength(&secondary_base)) {
        // Lower nine bits are the secondary request. Upper bits retain the
        // actual primary representative for composite and subsequent shade.
        secondary_base[candidate_word] = (((sec_bin << 2u) | chosen_sub) + 1u) | ((1u | ((chosen.lobe&1u)<<1u) | ((chosen_sub&3u)<<2u))<<19u);
      }
      sec_flag = ((sec_bin & 0x3fu) << 10u) | (1u << 17u);
      if (tile_sec_slot < max_sec) {
        atomicAdd(&wg_bin_hist[sec_bin], 1u);
        sec_flag |= 1u << 9u;
        let sw = refl_secondary_pool_word_bank(trace_xy, tiles_x, secondary_base[1], max_sec, tile_sec_slot, w_bank);
        if (sw != 0u && sw < arrayLength(&secondary_base)) {
          secondary_base[sw] = packed_sec_dir;
        }
      }
    }
    let packed_dir = pack2x16snorm(clamp(deferred_oct_encode(world_dir), vec2f(-1.0), vec2f(1.0)));
    // aux.y before shading: [0..5]=bin, [6..7]=sub, [8]=traced, [9]=has_sec, [10..15]=sec_bin, [16]=is_coat
    raw_and_aux[trace_idx] = vec2u(
      packed_dir,
      (bin & 0x3fu) | ((chosen_sub & 3u) << 6u) | (1u << 8u) | sec_flag | ((chosen.lobe & 1u) << 16u)
    );
    }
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
    args.reserved_args = vec4u(0u);
    let sec_tiles = counts[3];
    let st_x = min(sec_tiles, max_x);
    let st_y = select(0u, (sec_tiles + max(st_x, 1u) - 1u) / max(st_x, 1u), sec_tiles != 0u);
    args.sec_denoise_args = vec4u(st_x, st_y, select(0u, 1u, sec_tiles != 0u), sec_tiles);
    args.reserved_args = vec4u(counts[395], 0u, 0u, 0u);
  }
}
`;
}

/**
 * Same-frame continuation loads one bounded batch of pending tiles and counts its persistent secondary requests.
 */
/** One actual GPU admission of all bounded continuation prepare dispatches.
 * Existing per-batch uniform storage has aligned padding for its indirect xyz;
 * empty batches issue zero groups without CPU observation or changing capacity. */
export function reflPlanSecondaryBatchesWgsl(): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage,read> counts:array<u32>;
@group(0) @binding(1) var<storage,read> secondary_base:array<u32>;
@group(0) @binding(2) var<storage,read_write> plan:array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
  let maxSec=secondary_base[3];
  if maxSec==0u{return;}
  let total=secondary_base[2]*((secondary_base[1]+7u)>>3u);
  let batches=(total+maxSec-1u)/maxSec;
  if batches<=1u||id.x>=batches-1u{return;}
  let stride=arrayLength(&plan)/(batches-1u);
  let at=id.x*stride;
  let start=(id.x+1u)*maxSec;
  let requested=min(counts[3],total);
  let n=select(0u,min(maxSec,requested-start),start<requested);
  plan[at]=id.x;
  plan[at+1u]=n;
  plan[at+2u]=select(0u,1u,n!=0u);
  plan[at+3u]=select(0u,1u,n!=0u);
}
`;
}

export function reflPrepareSecondaryBatchWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}

@group(0) @binding(0) var<storage, read_write> counts: array<atomic<u32>>;
@group(0) @binding(1) var<storage, read_write> active_tiles: array<u32>;
@group(0) @binding(3) var<storage, read_write> secondary_base: array<u32>;
@group(0) @binding(4) var<uniform> frame: SssrFrame;
@group(0) @binding(5) var<uniform> secondary_batch_index: u32;

fn refl_secondary_write_bank_local() -> u32 {
  return (frame.work.z >> 6u) & 1u;
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let max_sec = secondary_base[3];
  let tiles_x = secondary_base[2];
  let tiles_y = (secondary_base[1] + 7u) >> 3u;
  let tiles_total = max(tiles_x * tiles_y, 1u);
  let requested_count = atomicLoad(&counts[3]);
  let batch_index = secondary_batch_index;
  let batch_start = (batch_index + 1u) * max_sec;
  let batch_count = select(0u, min(max_sec, requested_count - batch_start), batch_start < requested_count);
  let batch_slot = group.x;
  if (batch_slot >= batch_count) {
    return;
  }

  let packed_tile = secondary_base[refl_secondary_tiles_offset_words() + batch_start + batch_slot];
  let tile_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
  let tile_flat = tile_xy.y * tiles_x + tile_xy.x;
  let w_bank = refl_secondary_write_bank_local();
  if (lane == 0u) {
    active_tiles[batch_slot] = packed_tile;
    if (tile_flat < tiles_total) {
      secondary_base[4u + w_bank * tiles_total + tile_flat] = batch_slot;
    }
    if (batch_slot == 0u) {
      atomicStore(&counts[0], batch_count);
      atomicStore(&counts[393u], batch_count);
      atomicStore(&counts[395u], 1u);
    }
  }
  let trace_xy = tile_xy * 8u + local_id.xy;
  let tdims = refl_trace_dims();
  if (all(trace_xy < tdims)) {
    let dir_word = refl_secondary_direction_word(trace_xy);
    let candidate_word = refl_secondary_candidate_word(trace_xy);
    let pool_word = 4u + tiles_total * 2u + w_bank * max_sec * 64u + batch_slot * 64u +
      ((trace_xy.y & 7u) * 8u + (trace_xy.x & 7u));
    let candidate = secondary_base[candidate_word] & ${REFL_SECONDARY_REQUEST_MASK}u;
    secondary_base[pool_word] = REFL_RADIANCE_INVALID;
    if (candidate != 0u) {
      secondary_base[pool_word] = secondary_base[dir_word];
      atomicAdd(&counts[4u + ((candidate - 1u) >> 2u)], 1u);
    }
  }
}
`;
}

/**
 * Scope 388 Dispatch 3 (`Refl/BinScatter`): scatters full trace IDs and lobe/bin metadata.
 */
export function reflBinScatterWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${REFL_SECONDARY_POOL_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read> active_tiles: array<u32>;
@group(0) @binding(2) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(3) var<storage, read> raw_and_aux: array<vec2u>;
@group(0) @binding(4) var<storage, read_write> counts: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> ray_miss_buf: array<vec2u>;
@group(0) @binding(6) var<storage, read> secondary_base: array<u32>;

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
    if (work_args.reserved_args.x != 0u) {
      let candidate = secondary_base[refl_secondary_candidate_word(trace_xy)] & ${REFL_SECONDARY_REQUEST_MASK}u;
      has_secondary = candidate != 0u;
      if (has_secondary) {
        sub = (candidate - 1u) & 3u;
        s_bin = (candidate - 1u) >> 2u;
      }
    } else {
      let aux_y = raw_and_aux[trace_idx].y;
      has_primary = (aux_y & (1u << 8u)) != 0u;
      has_secondary = (aux_y & (1u << 9u)) != 0u;
      sub = (aux_y >> 6u) & 3u;
      p_bin = aux_y & 0x3fu;
      s_bin = (aux_y >> 10u) & 0x3fu;
    }
    if (has_primary) {
      p_local = atomicAdd(&wg_bin_cnt[p_bin], 1u);
    }
    if (has_secondary) {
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
 *   - Qualified current on-screen source illumination plus actual segment media shades directly into `raw_and_aux`.
 *   - World misses push into `hit_work_unsorted` and accumulate workgroup 64-Bin histogram `counts[200..263]`
 *     so `CompactWorldMiss64Bin` delivers 100% direction-coherent warps to `TraceCwbvh8`!
 *   - Routes all unresolved rays to the current exact world owner when leased.
 *   - Strictly 8 storage buffers total (legal on minimum-spec WebGPU devices!).
 */
export function reflTraceHizGeomWgsl(air = false, fog = false,rgbExtinction=false,directionalIncident=false,currentField=false,detachedMedium=false): string {
  // This profile is called only while no exact world / current screen owner
  // can accept the request. It publishes actual optical debt, never old
  // RGB or fabricated sky, and does not read geometry or march the ray.
  if(!currentField)return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
@group(0) @binding(0) var<uniform> frame:SssrFrame;
@group(0) @binding(8) var<uniform> work_args:SssrIndirectWork;
@group(0) @binding(12) var<storage,read> ray_miss_buf:array<vec2u>;
@group(3) @binding(0) var<storage,read_write> raw_and_aux:array<vec2u>;
@group(3) @binding(2) var<storage,read_write> counts:array<atomic<u32>>;
@group(3) @binding(3) var<storage,read_write> secondary_base:array<u32>;
${REFL_WRITE_OUTPUT_WGSL}
@compute @workgroup_size(64) fn main(@builtin(workgroup_id) g:vec3u,@builtin(num_workgroups) gs:vec3u,@builtin(local_invocation_index) lane:u32){
 let i=(g.y*gs.x+g.x)*64u+lane;if i>=work_args.trace_args.w||i>=frame.capacity.w{return;}
 let e=ray_miss_buf[i];let ti=refl_entry_trace_idx(e);let td=refl_trace_dims();let xy=vec2u(ti%td.x,ti/td.x);
 atomicAdd(&counts[396u],1u);
 refl_write_raw_output(refl_entry_is_secondary(e),ti,xy,refl_entry_sub(e),vec3f(0.0),0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,2u,1.0);
}
`;
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_VNDF_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}
${giWorldEnvironmentWgsl(air)}
${fog && air ? FOG_TYPES_AND_SAMPLING_WGSL+fogOffAxisQualifiedWgsl(rgbExtinction,directionalIncident) : ""}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(2) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(3) var final_depth: texture_depth_2d;
@group(0) @binding(4) var depth_hierarchy: texture_2d<f32>;
@group(0) @binding(5) var work_identity: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(7) var reflection_lobes: texture_2d<u32>;
@group(0) @binding(8) var<uniform> work_args: SssrIndirectWork;
${currentField?`@group(0) @binding(9) var refl_current_winner:texture_2d<u32>;
@group(0) @binding(10) var refl_current_rt0:texture_2d<f32>;`:""}
@group(0) @binding(11) var linear_sampler: sampler;
@group(0) @binding(12) var<storage, read> ray_miss_buf: array<vec2u>;

${air ? `@group(2) @binding(6) var air_aerial_lut: texture_3d<f32>;` : ""}
${
  fog && air
    ? `
@group(2) @binding(9) var<uniform> fog_params: FogParameters;
@group(2) @binding(10) var fog_scatter_3d: texture_3d<f32>;
${rgbExtinction?"@group(2) @binding(12) var fog_extinction_3d:texture_3d<f32>;":""}
${directionalIncident?"@group(2) @binding(13) var<storage,read> fog_incident:array<u32>;":""}
@group(2) @binding(11) var sky_irradiance_lut: texture_2d<f32>;
`
    : ""
}

@group(3) @binding(0) var<storage, read_write> raw_and_aux: array<vec2u>;
@group(3) @binding(1) var<storage, read_write> hit_work_unsorted: array<vec2u>;
@group(3) @binding(2) var<storage, read_write> counts: array<atomic<u32>>;
@group(3) @binding(3) var<storage, read_write> secondary_base: array<u32>;

${REFL_WRITE_OUTPUT_WGSL}
${currentField?`
${GPU_INSTANCE_RECORD_WGSL}
${VIEW_GEOMETRY_WGSL}
const PI:f32=3.141592653589793;
const RECIPROCAL_PI:f32=1.0/PI;
const EPSILON:f32=1.0e-6;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
struct GpuPrimitiveTypeTable {direction:vec3f,color:vec3f,radius:f32,distance:f32}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
@group(1) @binding(0) var<storage,read> refl_current_field:array<u32>;
@group(1) @binding(1) var<storage,read> refl_instances:array<EEngineInstanceRecord>;
@group(1) @binding(2) var<storage,read> refl_ordinals:array<u32>;
@group(1) @binding(3) var<storage,read> refl_support:array<u32>;
@group(1) @binding(4) var<storage,read> refl_screen_risk:array<u32>;
${giBroadUncertainRiskWgsl("refl_screen_risk")}


${giCurrentLightingFieldWgsl("refl_current_field")}
${GI_CURRENT_LIGHTING_RESPONSE_WGSL}
${GI_RASTER_FIELD_MATERIAL_WGSL}
 ${detachedMedium?`${air?"":ATMOSPHERE_RUNTIME_WGSL}
${fog&&air?"":FOG_TYPES_AND_SAMPLING_WGSL}
${GI_BROAD_MEDIUM_MATH_WGSL}
@group(2) @binding(16) var<uniform> currentGas:FogParameters;
@group(2) @binding(17) var<uniform> currentMediumEnv:PhysicalEnvironmentParameters;
@group(2) @binding(18) var currentMediumTrans:texture_2d<f32>;
@group(2) @binding(19) var currentMediumIrr:texture_2d<f32>;
@group(2) @binding(20) var currentMediumMulti:texture_2d<f32>;
@group(2) @binding(21) var currentMediumSampler:sampler;
`:air?`${fog?"":FOG_TYPES_AND_SAMPLING_WGSL}
${GI_BROAD_MEDIUM_MATH_WGSL}
@group(2) @binding(14) var currentIrr:texture_2d<f32>;
@group(2) @binding(15) var currentMulti:texture_2d<f32>;
`:""}
fn refl_apply_current_medium(a:vec3f,b:vec3f,L:vec3f)->vec4f{
 ${detachedMedium?`let m=gi_broad_medium_segment(a,b,currentGas,currentMediumEnv,currentMediumTrans,currentMediumIrr,currentMediumMulti,currentMediumSampler);return vec4f(m.inscattering+m.transmittance*L,f32(m.valid));`:air?`${fog?"let gas=fog_params;":"var gas:FogParameters;"}let m=gi_broad_medium_segment(a,b,gas,atmosphere,transmittance,currentIrr,currentMulti,atmosphere_sampler);return vec4f(m.inscattering+m.transmittance*L,f32(m.valid));`:"return vec4f(L,1);"}
}
fn refl_screen_source_ordinal(px:vec2i)->u32{
 let key=view_geometry_key_decode(textureLoad(refl_current_winner,px,0).xy);
 if !key.valid||key.instance_slot>=arrayLength(&refl_instances)||key.instance_slot>=arrayLength(&refl_ordinals){return 0xffffffffu;}
 let flags=refl_instances[key.instance_slot].flags;
 // A wind-displaced origin cannot use the raw-TLAS outward exemption.
 // Keep every uncertain origin in its actual expanded competitor support.
 if (flags&${GPU_INSTANCE_FLAGS.Active}u)==0u||(flags&${GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.HasImpostor|GPU_INSTANCE_FLAGS.ImpostorProxyFollower|GPU_INSTANCE_FLAGS.ForceImpostor}u)!=0u{return 0xffffffffu;}
 return refl_ordinals[key.instance_slot];
}
fn refl_clear_current_segment(origin:vec3f,endpoint:vec3f,lateral:f32,originOrdinal:u32)->bool{
 if arrayLength(&refl_support)<8u||(refl_support[2]&1u)==0u{return false;}
 let windPad=bitcast<f32>(refl_support[1]);
 if !(windPad>=0.0&&windPad<=16.0)||!(lateral>=0.0&&lateral<=1e12){return false;}
 // A finite, real ray segment; the actual raster endpoint may differ by
 // lateral HiZ residual. Cover that uncertainty as well as authored wind.
 // An uncertain endpoint source is NOT exempted, since a hidden earlier
 // crossing of that source would need independent closest/Alpha facts.
 return gi_broad_uncertain_clear_from_source(origin,endpoint,lateral+windPad,0u,refl_support[3],originOrdinal);
}
fn refl_current_screen_radiance(px:vec2i,originPx:vec2i,origin:vec3f,point:vec3f,rd:vec3f,t:f32,lateral:f32,footprint:f32)->vec4f{
 let key=view_geometry_key_decode(textureLoad(refl_current_winner,px,0).xy);
 if !key.valid||key.instance_slot>=arrayLength(&refl_instances)||key.instance_slot>=arrayLength(&refl_ordinals)||arrayLength(&refl_support)<8u{return vec4f(0);}
 let inst=refl_instances[key.instance_slot];let flags=inst.flags;
 // Negative w is actual exact-first debt, never a radiance. The known
 // endpoint may be dynamic/uncertain; avoid trying the same excluded
 // geometry through an SDF before exact visibility and same-source field.
 if inst.dynamic_revision!=0u||(flags&${GPU_INSTANCE_FLAGS.Active}u)==0u||(flags&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.HasImpostor|GPU_INSTANCE_FLAGS.ImpostorProxyFollower|GPU_INSTANCE_FLAGS.ForceImpostor|GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.MotionInvalid|GPU_INSTANCE_FLAGS.DynamicShadowCaster}u)!=0u{return vec4f(0,0,0,-1);}
 if !(t>0.0&&t<=3.402823466e38)||!refl_clear_current_segment(origin,origin+rd*t,lateral,refl_screen_source_ordinal(originPx)){return vec4f(0,0,0,-1);}
 let slot=inst.material_handle;if slot>=refl_support[0]||8u+slot>=arrayLength(&refl_support){return vec4f(0);}
 let support=refl_support[8u+slot];if support==0u{return vec4f(0);}
 let ordinal=refl_ordinals[key.instance_slot];if ordinal==0xffffffffu{return vec4f(0);}
 let rt2=textureLoad(gbuf_rt2,px,0).xy;if !deferred_is_valid_pixel(rt2.y,frame.dimensions.w)||(rt2.y&${2|4|64|128}u)!=0u{return vec4f(0);}
 let mapped=deferred_oct_decode(unpack2x16snorm(rt2.x));let geom=deferred_unpack_oct8((rt2.y>>8u)&0xffffu);
 let d=textureLoad(refl_current_rt0,px,0);let s=textureLoad(gbuf_rt1,px,0);
 let baseR=deferred_decode_base_roughness(s.a);let f0=s.rgb*s.rgb;
 // One actual current source lookup: prefer a supported broad Lo; if the
 // same source has complete incident only, evaluate the true raster closure.
 // There is no independent visible-incident texture or previous camera RGB.
 let dielectricDiffuse=max(f0.r,max(f0.g,f0.b))<=0.08&&any(d.rgb>vec3f(0.0));
 let bulk=footprint>=.125&&baseR>=select(.7,.5,dielectricDiffuse)&&support==1u&&dot(mapped,geom)>.999;
 let field=gi_current_source_plane_field(point,geom,-rd,vec4u(1u,ordinal,slot,flags),vec4u(eengine_instance_product_table_slot(inst),eengine_instance_geometry_generation(inst),0xffffffffu,0xffffffffu),refl_support[3],footprint,bulk,false);
 if bulk&&field.outgoingValid&&!field.valid{return vec4f(field.outgoingRadiance,2.0);}
 if !field.valid{return vec4f(0);}
 ${air?`if (refl_support[2]&4u)!=0u&&atmosphere.ground_sun_transmittance.w<=0.5&&atmosphere.moon_intensity>0.0&&any(atmosphere_moon_direct_irradiance(point,atmosphere,transmittance,atmosphere_sampler)>vec3f(0)){return vec4f(0);}`:""}
 let m=gi_raster_field_material(d,s,mapped,support-1u);
 let response=gi_current_lighting_response(m,SurfaceGeometry(mapped,geom,point,-rd),field,(refl_support[2]&2u)!=0u,(refl_support[2]&4u)!=0u,${air?"select(0.004675,0.0,atmosphere.ground_sun_transmittance.w>0.5)":"0.0"});
 if !response.valid{return vec4f(0);}
 let staticSource=(flags&${GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.MotionInvalid|GPU_INSTANCE_FLAGS.DynamicShadowCaster}u)==0u;
 return vec4f(response.rgb,1.0+f32(staticSource));
}
`:""}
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
    let mapped_normal=deferred_oct_decode(unpack2x16snorm(rt2.x));
    let base_r=deferred_decode_base_roughness(textureLoad(gbuf_rt1,vec2i(chosen_pixel),0).a);
    let lobes=refl_receiver_lobes(chosen_pixel,rt2.y,mapped_normal,base_r*base_r,frame.physical.y>0.5,frame.settings.x);
    let chosen_normal=refl_receiver_normal(lobes,is_secondary);
    let chosen_alpha=refl_receiver_alpha(lobes,is_secondary);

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
    let has_cwbvh8 = (world_flags & 2u) != 0u;
    // Set only after the complete certified current screen candidate/closest
    // producer and consumer are available in this actual command.
    let screenCurrent=(frame.work.w&0x10000000u)!=0u;
    let exp_cur = current_exposure[0];

    // Current directional source qualification is owned by the actual field,
    // never by camera-angle display radiance. Unresolved rays keep their
    // original full optical direction and enter the leased exact owner.
    let requires_independent_hit=confidence>=0.85&&sssr_read_independent_lobe(vec2u(hit_px),vec3f(0.0,1.0,0.0)).kind!=0u;
    let cwbvh_eligible=has_cwbvh8;

    var shaded_inline = false;
    var medium_pending=false;
    var rad709 = vec3f(0.0);
    var out_conf = 0.0;
    var out_dist = -1.0;
    var out_sky = false;
    var out_sky_frac = 0.0;
    var out_ord = 0xffffffu;

    var currentFieldResponse=false;var currentDisplaySource=false;
    ${currentField?`
    if screenCurrent&&confidence>=0.85&&chosen_alpha>=0.04&&!requires_independent_hit {
      let hit_z=textureLoad(final_depth,hit_px,0);let huv=sssr_uv(hit_px);
      if hit_z>0.0&&hit_z<=1.0{
        let hp=frame.inv_view_projection*vec4f(huv*vec2f(2,-2)+vec2f(-1,1),hit_z,1);
        let p=hp.xyz/hp.w;let t=dot(p-world_origin,world_dir);
        let residual=length(p-world_origin-world_dir*t);
        if t>0.0&&residual<=0.5*chosen_alpha*t {
          let r=refl_current_screen_radiance(hit_px,vec2i(chosen_pixel),world_origin,p,world_dir,t,residual,.5*chosen_alpha*t);
          if r.w>0.5 {let med=refl_apply_current_medium(world_origin,world_origin+world_dir*t,r.rgb);if med.w>0.5 {
            rad709=med.rgb;out_conf=confidence;out_dist=t;shaded_inline=true;currentFieldResponse=true;
            let id=textureLoad(work_identity,hit_px,0).x;
            currentDisplaySource=!is_secondary&&r.w>1.5&&id>=1u&&id<=0xffffffu;
            if currentDisplaySource{out_ord=id-1u;}
          }}
        }
      }
    }
    `:""}
    if (!shaded_inline) {
      let cap = frame.capacity.w;
      var queued_world = false;
      if (cwbvh_eligible) {
        let slot = atomicAdd(&counts[1], 1u);
        if (slot < cap && slot < arrayLength(&hit_work_unsorted)) {
          // A real current raster winner can provide a bounded-query hint.
          // It is not a hit or visibility certificate. Current source triangle
          // validation and complete finite-miss fallback own that decision.
          var queued=entry;
          if confidence>=0.85&&hit.valid!=0u&&textureLoad(work_identity,hit_px,0).x!=0u{
            queued=refl_entry_with_screen_hint(entry,u32(hit_px.y)*frame.dimensions.x+u32(hit_px.x));
          }
          hit_work_unsorted[slot] = queued;
          atomicAdd(&wg_miss_hist[bin64], 1u);
          queued_world = true;
        }
      }
      if(!queued_world){shaded_inline=true;medium_pending=true;out_conf=0.0;}
    }

    if (shaded_inline) {
      if medium_pending {atomicAdd(&counts[396u],1u);}
      // Only a paid current source is a current field response.
      if currentFieldResponse{atomicAdd(&counts[400u],1u);}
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
        out_ord,select(select(2u,4u,currentFieldResponse),6u,currentDisplaySource),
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
 *   - Populates `compact_args`, `cwbvh_args`, `sdf_args`, `world_shade_args`, and the admitted batch records.
 */
export function reflPrepareWorldArgsWgsl(directSorted=false): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read_write> counts: array<u32>;
@group(0) @binding(2) var<storage, read_write> args: SssrIndirectWork;
@group(0) @binding(3) var<storage, read_write> chunk_gates: array<vec4u>;

${directSorted?"":`var<workgroup> wg_scan: array<u32, 64>;

`}
@compute @workgroup_size(64)
fn main(@builtin(local_invocation_index) lane: u32) {
${directSorted?"":`  let c = counts[200u + lane];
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

`}
  let cap = frame.capacity.w;
  let max_x = max(frame.capacity.y, 1u);
  let cwbvh_cnt = min(${directSorted?"args.trace_args.w":"counts[1]"}, cap);
  let sdf_cnt = ${directSorted?"0u":"min(counts[2], cap - cwbvh_cnt)"};

  // Each admitted batch has one indirect record per consumer width.
  // Current exact view selects the actual admitted factor1..128. No fixed
  // historical chunk cap; old flags retain factor=1.
  let chunk_factor=((frame.work.w>>12u)&15u)|(((frame.work.w>>29u)&7u)<<4u);
  let c_size=REFL_HITLIGHT_CHUNK_SIZE*(1u+chunk_factor);
  let c_max = (cap + c_size - 1u) / c_size;
  for (var ci = lane; ci < c_max; ci += 64u) {
    let base = ci * c_size;
    let rem = select(0u, min(cwbvh_cnt - base, c_size), cwbvh_cnt > base);
    let g64 = (rem + 63u) / 64u;
    let g32 = (rem + 31u) / 32u;
    args.chunk64[ci] = vec4u(g64, select(0u, 1u, g64 != 0u), select(0u, 1u, g64 != 0u), rem);
    args.chunk32[ci] = vec4u(g32, select(0u, 1u, g32 != 0u), select(0u, 1u, g32 != 0u), rem);
    // Same existing per-chunk mirror args allocation, separate tail.
    let gate=1u+c_max+ci;
    if gate<arrayLength(&chunk_gates) {chunk_gates[gate]=vec4u(u32(rem!=0u),1u,1u,rem);}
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
    let raw_miss = ${directSorted?"args.trace_args.w":"counts[1] + counts[2]"};
    ${directSorted?"counts[1]=cwbvh_cnt;counts[2]=0u;":""}
    counts[392u] += raw_miss;
    // A certified current source bound may remove host capacity batches. Its
    // independent actual GPU count is still audited: any violation is explicit
    // optical debt, never a silently completed physical contribution.
    let planned=select(cap,min(cap,((frame.work.z>>18u)&2047u)*c_size),(frame.work.z&(1u<<29u))!=0u);
    let served=min(total_miss,planned);
    if (raw_miss > served) {counts[396u] += raw_miss - served;}
    let m_groups = (total_miss + 63u) / 64u;
    let mx = min(m_groups, max_x);
    let my = select(0u, (m_groups + max(mx, 1u) - 1u) / max(mx, 1u), m_groups != 0u);
    args.compact_args = ${directSorted?"vec4u(0u)":"vec4u(mx, my, select(0u, 1u, m_groups != 0u), total_miss)"};
    args.world_shade_args = vec4u(sx, sy, select(0u, 1u, s_groups != 0u), sdf_cnt);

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
@group(0) @binding(2) var<storage, read> hit_work_unsorted: array<vec2u>;
@group(0) @binding(3) var<storage, read_write> counts: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> ray_miss_buf: array<vec2u>;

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
  var entry = vec2u(0u);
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

/** The actual first intersection's stable output identity only. Native hit
 * attributes and source height sidecar are consumed by the shared solver
 * before continuation overwrites its reusable hit/material storage. */
export function reflSharedPrimaryReceiptWgsl(compact=false):string{return /* wgsl */ `
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<storage,read> hits:array<${compact?"u32":"GiSceneHit"}>;
${compact?giCompactFactArenaWgsl("hits"):""}
@group(0) @binding(1) var<uniform> args:vec4u;
@group(0) @binding(2) var<storage,read_write> receipt:array<vec4u>;
@group(0) @binding(3) var<storage,read> rays:array<GiSceneRay>;
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=args.w||i>=${compact?"gi_compact_hit_capacity()":"arrayLength(&hits)"}||i>=arrayLength(&rays)||2u*i+1u>=arrayLength(&receipt){return;}
 ${compact?"if receipt[2u*i].x==4u{return;}":""}
 let hit=${compact?"gi_compact_fact_load(i,gi_compact_hit_capacity())":"hits[i]"};let ray=rays[i];
 receipt[2u*i]=vec4u(hit.identity.x,hit.identity.y,bitcast<u32>(hit.surface.x),0u);
 // True first-hit point or actual escape direction and far. The full
 // primary ray now belongs to the reusable shared ray banks; no per-view copy.
 let point=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
 receipt[2u*i+1u]=bitcast<vec4u>(vec4f(select(ray.directionFar.xyz,point,hit.identity.x==1u),ray.directionFar.w));
}
`;}
export const REFL_SHARED_PRIMARY_RECEIPT_WGSL=reflSharedPrimaryReceiptWgsl();

/** Consume shared current-world outgoing radiance for actual compact
 * reflection work. No secondary shading fork or packed material fallback. */
export function reflShadeExactTransportWgsl(air=false,fog=false,rgbExtinction=false,directionalIncident=false):string{return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${giWorldEnvironmentWgsl(air)}
${fog&&air?FOG_TYPES_AND_SAMPLING_WGSL+fogOffAxisQualifiedWgsl(rgbExtinction,directionalIncident):""}
@group(0) @binding(0) var<uniform> frame:SssrFrame;
@group(0) @binding(1) var<uniform> work_args:SssrIndirectWork;
@group(0) @binding(2) var<uniform> chunk:ReflChunkUniform;
@group(0) @binding(3) var<storage,read> current_exposure:array<f32>;
@group(0) @binding(4) var<storage,read> ray_miss_buf:array<vec2u>;
@group(0) @binding(5) var<storage,read> source_instances:array<EEngineInstanceRecord>;
@group(0) @binding(6) var<storage,read> primary_receipt:array<vec4u>;
@group(0) @binding(8) var<storage,read> outgoing:array<vec4f>;
@group(0) @binding(9) var<storage,read> primary_origins:array<vec4f>;
@group(0) @binding(10) var<uniform> actual_tail:vec4u;
@group(0) @binding(11) var<uniform> current_shade:vec4u;
${air?"@group(2) @binding(6) var air_aerial_lut:texture_3d<f32>;":""}
${fog&&air?`
@group(2) @binding(9) var<uniform> fog_params:FogParameters;
@group(2) @binding(10) var fog_scatter_3d:texture_3d<f32>;
@group(2) @binding(11) var sky_irradiance_lut:texture_2d<f32>;
${rgbExtinction?"@group(2) @binding(12) var fog_extinction_3d:texture_3d<f32>;":""}
${directionalIncident?"@group(2) @binding(13) var<storage,read> fog_incident:array<u32>;":""}
`:""}
@group(3) @binding(0) var<storage,read_write> raw_and_aux:array<vec2u>;
@group(3) @binding(1) var<storage,read_write> secondary_base:array<u32>;
@group(3) @binding(2) var<storage,read_write> medium_counts:array<atomic<u32>>;
${REFL_SEGMENT_MEDIA_WGSL(air&&!fog,false,false,false)}
${REFL_WRITE_OUTPUT_WGSL}
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) group:vec3u,@builtin(num_workgroups) groups:vec3u,@builtin(local_invocation_index) lane:u32){
 let i=(group.y*groups.x+group.x)*64u+lane;
 if i==0u{atomicAdd(&medium_counts[397u],actual_tail.w);}
 if i>=current_shade.w||2u*i+1u>=arrayLength(&primary_receipt){return;}
 let miss=chunk.info.y+i;if miss>=arrayLength(&ray_miss_buf){return;}
 let entry=ray_miss_buf[miss];let trace_idx=refl_entry_trace_idx(entry);let sub=refl_entry_sub(entry);let secondary=refl_entry_is_secondary(entry);
 let dims=refl_trace_dims();let xy=vec2u(trace_idx%dims.x,trace_idx/dims.x);
 let exposure=current_exposure[0];
 // The immutable one-row pending sentinel (status0) intentionally has no
 // primary hit/ray producer. Never read stale query data for a pending lane.
 if i>=arrayLength(&outgoing)||(outgoing[i].w!=2.0&&outgoing[i].w!=3.0){
   atomicAdd(&medium_counts[396u],1u);
   refl_write_raw_output(secondary,trace_idx,xy,sub,vec3f(0.0),0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,3u,exposure);
   return;
 }
 let hit=primary_receipt[2u*i];let endpoint=bitcast<vec4f>(primary_receipt[2u*i+1u]);
 let origin=primary_origins[i].xyz;let validOrigin=primary_origins[i].w==1.0;let d=endpoint.xyz;
 var rad=vec3f(0.0);var ok=false;var sky=false;var distance=-1.0;var source=0xffffffu;var ord=0xffffffu;
 let provisional=outgoing[i].w==3.0;var currentDisplaySource=false;
 if validOrigin&&hit.x==0u && dot(d,d)>0.99{
   // The actual common current exact query owns escape identity.
   if i<arrayLength(&outgoing){
     let result=outgoing[i];
     if (result.w==2.0||result.w==3.0)&&all(result.rgb>=vec3f(0.0))&&all(result.rgb<=vec3f(3.402823466e38)){
       let med=refl_apply_escape_media(origin,d,result.rgb);rad=med.rgb;ok=med.w>0.5;sky=true;distance=endpoint.w;
     }
   }
 }else if validOrigin&&hit.x==4u&&provisional{
   // A completed broad card estimate is deliberately separate from a raw
   // triangle hit. Existing medium presentation still uses its real plane
   // endpoint; no exact temporal primitive/source-motion guide is invented.
   let t=bitcast<f32>(hit.z);let p=endpoint.xyz;
   if t>0.0&&all(abs(p)<=vec3f(3.402823466e38)){
     let clip=frame.view_projection*vec4f(p,1.0);let uv=select(vec2f(.5),(clip.xy/max(clip.w,1e-4))*vec2f(.5,-.5)+vec2f(.5),clip.w>1e-4);
     let med=refl_apply_media(origin,p,uv,length(p-origin),outgoing[i].rgb);rad=med.rgb;ok=med.w>0.5;distance=t;
   }
 }else if validOrigin&&hit.x==1u&&hit.y<arrayLength(&source_instances)&&i<arrayLength(&outgoing){
   let result=outgoing[i];let t=bitcast<f32>(hit.z);
   if (result.w==2.0||result.w==3.0)&&all(result.rgb>=vec3f(0.0))&&all(result.rgb<=vec3f(3.402823466e38))&&t>0.0{
     let p=endpoint.xyz;let clip=frame.view_projection*vec4f(p,1.0);
     let uv=select(vec2f(0.5),(clip.xy/max(clip.w,1e-4))*vec2f(0.5,-0.5)+vec2f(0.5),clip.w>1e-4);
     let med=refl_apply_media(origin,p,uv,length(p-origin),result.rgb);
     rad=med.rgb;ok=med.w>0.5;distance=t;source=hit.y&0x00ffffffu;
     let inst=source_instances[hit.y];ord=select(0xffffffu,0x3ffeu,eengine_instance_motion_valid(inst)&&!eengine_instance_motion_identity(inst));
     currentDisplaySource=provisional&&!secondary&&source<0xffffffu&&eengine_instance_motion_valid(inst)&&eengine_instance_motion_identity(inst);
   }
 }
 ok=ok&&all(rad>=vec3f(0.0))&&all(rad<=vec3f(3.402823466e38))&&exposure>0.0&&exposure<=3.402823466e38;
 if !ok{atomicAdd(&medium_counts[396u],1u);}
 else if provisional{atomicAdd(&medium_counts[400u],1u);}
 refl_write_raw_output(secondary,trace_idx,xy,sub,rad,f32(ok),select(-1.0,distance,ok),sky&&ok,false,select(0.0,1.0,sky&&ok),ord,source,select(select(3u,4u,provisional),7u,currentDisplaySource),exposure);
}
`;}
export const reflShadeScreenWgsl = reflTraceHizGeomWgsl;
export const reflClassifyWgsl = reflClassifyBinHistWgsl;
export const reflTraceHizWgsl = reflTraceHizGeomWgsl;
export const SSSR_INTERSECT_WGSL = reflTraceHizGeomWgsl();

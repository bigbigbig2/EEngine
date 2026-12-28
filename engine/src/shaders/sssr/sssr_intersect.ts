import {giBroadUncertainRiskWgsl} from "../gi/gi_broad_uncertain_risk.js";
import {GI_BROAD_MEDIUM_MATH_WGSL} from "../gi/gi_broad_medium.js";
import {ATMOSPHERE_RUNTIME_WGSL} from "../atmosphere/runtime.js";
import {giVisibleLightingFieldWgsl} from "../gi/gi_visible_lighting_field.js";
import {giCurrentLightingFieldWgsl} from "../gi/gi_current_lighting_field.js";
import {GI_CURRENT_LIGHTING_RESPONSE_WGSL} from "../gi/gi_current_lighting_response.js";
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
import {
  REFL_CHUNK_AND_QUEUE_WGSL,
  REFL_CWBVH_SHADED_WGSL,
  reflCwbvhDirectEvalWgsl,
  reflCwbvhDirectShadowWgsl,
  reflCwbvhDirectAlphaResolveWgsl,
  reflCwbvhMirrorBounceWgsl,
  reflCwbvhResolveAttrsWgsl
} from "./refl_hit_light.js";
import { GI_WORLD_TRACE_KIND, GI_WORLD_TRACE_WGSL } from "../gi/gi_world_trace.js";
import { GI_SURFACE_CACHE_LOOKUP_WGSL } from "../gi/gi_surface_cache.js";
import { giWorldEnvironmentWgsl } from "../gi/gi_world_environment.js";
import {
  GI_CWBVH8_MASK_ALPHA_OMM,
  GI_CWBVH8_MASK_OPAQUE,
  GI_CWBVH8_MASK_TRANSPARENT_TINT,
  giCwbvh8RefractTraceInlineWgsl
} from "../gi/gi_cwbvh8.js";

export {
  SSSR_VNDF_WGSL,
  REFL_CWBVH_SHADED_WGSL,
  reflCwbvhResolveAttrsWgsl,
  reflCwbvhDirectEvalWgsl,
  reflCwbvhDirectShadowWgsl,
  reflCwbvhDirectAlphaResolveWgsl,
  reflCwbvhMirrorBounceWgsl
};

const REFL_MEDIA_AND_OCT_HELPERS_WGSL = (air: boolean, fog: boolean,rgbExtinction=false,directionalIncident=false): string => /* wgsl */ `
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
    let texel_f=cell_px-vec2f(0.5);
    let lo=vec2i(floor(texel_f));
    let frac=fract(texel_f);
    var oct_val=vec4f(0.0);
    var valid_oct=true;
    for(var tap=0u;tap<4u;tap++){
      let d=vec2i(i32(tap&1u),i32(tap>>1u));
      let tw=select(1.0-frac.x,frac.x,d.x!=0)*select(1.0-frac.y,frac.y,d.y!=0);
      if(tw>0.0){
        let p=at*i32(oct_size_f)+clamp(lo+d,vec2i(0),vec2i(i32(oct_size_f)-1));
        let v=textureLoad(gi_oct_filtered,p,0);
        if(!(v.a>=0.0 && v.a<=1.0)){valid_oct=false;}
        oct_val+=v*tw;
      }
    }
    if(!valid_oct){continue;}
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
  var exact_source=select(select(refl_source_pack(source_ordinal,select(source_kind,1u,is_sky)),0x00ffffffu,source_kind==4u),0x00fffffeu,source_kind==5u);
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
export function reflClassifyBinHistWgsl(adaptiveCandidate=false): string {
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
${adaptiveCandidate ? `@group(0) @binding(8) var current_winner:texture_2d<u32>;
@group(0) @binding(9) var<storage,read> pilot_history_stats:array<u32>;
@group(0) @binding(10) var pilot_previous_identity:texture_2d<u32>;
@group(0) @binding(11) var pilot_previous_depth:texture_depth_2d;
` : ``}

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
${adaptiveCandidate ? `// Current same-winner support and an independent full-quarter pilot from the
// immediately preceding even frame. No old radiance ever enters the result.
var<workgroup> wg_stratum_key:array<vec4u,64>;
var<workgroup> wg_stratum_f0:array<vec4u,64>;
var<workgroup> wg_stratum_lobe:array<vec4u,64>;
var<workgroup> wg_stratum_view:array<vec4f,64>;
var<workgroup> wg_stratum_pilot:array<vec4f,64>;
var<workgroup> wg_stratum_decision:array<u32,64>;
var<workgroup> wg_stratum_group_count:atomic<u32>;
var<workgroup> wg_stratum_group_base:u32;
` : ``}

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
${adaptiveCandidate ? `  let adaptive=(frame.work.z&65536u)!=0u&&tm==2u&&rate==1u&&frame.state.z!=0u&&(frame.state.x&1u)!=0u;
  if adaptive{
    if lane==0u{atomicStore(&wg_stratum_group_count,0u);wg_stratum_group_base=0u;}
    wg_stratum_view[lane]=vec4f(0.0);wg_stratum_pilot[lane]=vec4f(0.0);wg_stratum_decision[lane]=0u;
    wg_stratum_key[lane]=vec4u(0u);wg_stratum_f0[lane]=vec4u(0u);wg_stratum_lobe[lane]=vec4u(0u);
  }
  // Only prior real independently traced pilot sample is read before this
  // invocation overwrites its own raw record. Previous estimate is a reject
  // signal, never copied into current radiance.
  var priorRaw=vec2u(REFL_RADIANCE_INVALID,0u);
  if adaptive&&in_bounds{priorRaw=raw_and_aux[refl_trace_index(trace_xy)];}
` : ``}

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
${adaptiveCandidate ? `      // Do not coarsen sharp, independent, coat, anisotropic, mixed winner,
      // grazing or incompletely covered cells. Current full 2x2 pixels, not
      // only the selected representative, must share actual triangle and
      // optical source parameters bitwise. Across four such cells we require
      // the same continuous isotropic lobe and bounded angular footprint.
      if adaptive&&chosen.lobe==0u&&!chosen.dual_sharp&&chosen.alpha>=0.12&&chosen.alpha<frame.settings.x&&
         all(trace_xy*2u+1u<frame.dimensions.xy)&&priorRaw.x!=REFL_RADIANCE_INVALID{
        let p=chosen_pixel;let id=textureLoad(work_identity,vec2i(p),0).x;
        let winner=textureLoad(current_winner,vec2i(p),0).xy;
        let f0=bitcast<vec4u>(textureLoad(gbuf_rt1,vec2i(p),0));
        let rt=textureLoad(gbuf_rt2,vec2i(p),0).xy;let lobes=sssr_load_lobes_record(p);
        let vn=sssr_normalize((frame.view*vec4f(chosen.normal,0.0)).xyz);
        var support=id>0u&&id<0xfffffffdu&&view_geometry_key_decode(winner).valid&&
          (rt.y&${OPAQUE_DEFERRED_FLAG_COAT}u)==0u&&
          sssr_read_independent_lobe(p,chosen.normal).kind==0u&&sssr_read_anisotropy(p).strength==0.0&&
          dot(vn,-sssr_normalize(view_origin))>=0.5&&view_depth>0.0;
        for(var k=0u;k<4u;k++){
          let q=trace_xy*2u+vec2u(k&1u,k>>1u);let z=textureLoad(final_depth,vec2i(q),0);
          let qv=sssr_unproject(vec3f(sssr_uv(vec2i(q)),max(z,1.0e-20)),frame.inv_projection);
          support=support&&z>0.0&&z<=1.0&&textureLoad(work_identity,vec2i(q),0).x==id&&
             all(textureLoad(current_winner,vec2i(q),0).xy==winner)&&
             all(bitcast<vec4u>(textureLoad(gbuf_rt1,vec2i(q),0))==f0)&&
             all(textureLoad(gbuf_rt2,vec2i(q),0).xy==rt)&&all(sssr_load_lobes_record(q)==lobes)&&
             length(qv-view_origin)<=view_depth*chosen.alpha*0.125;
        }
        let prevSub=refl_aux_sub(priorRaw.y);let pp=refl_trace_to_full_pixel(trace_xy,prevSub);
        let pmAt=refl_primary_history_meta_word(pp,frame.work.xy,arrayLength(&pilot_history_stats));
        if pmAt<arrayLength(&pilot_history_stats){
          let pm=pilot_history_stats[pmAt];let ps=refl_primary_meta_source(pm);
          let pz=textureLoad(pilot_previous_depth,vec2i(pp),0);let cz=textureLoad(final_depth,vec2i(pp),0);
          support=support&&refl_primary_meta_valid(pm)&&(pm&0x40000000u)==0u&&refl_primary_meta_lobe(pm)==0u&&
            (ps>>24u)>=1u&&(ps>>24u)<=3u&&
            textureLoad(pilot_previous_identity,vec2i(pp),0).x==id&&pz>0.0&&cz>0.0&&abs(pz-cz)<=max(pz,cz)*0.002;
        }else{support=false;}
        if support{
          wg_stratum_key[lane]=vec4u(winner,rt);wg_stratum_f0[lane]=f0;wg_stratum_lobe[lane]=lobes;
          wg_stratum_view[lane]=vec4f(view_origin,chosen.alpha);
          wg_stratum_pilot[lane]=vec4f(deferred_unpack_rgb9e5(priorRaw.x),1.0);
        }
      }` : ``}

    } else {
      raw_and_aux[trace_idx] = vec2u(REFL_RADIANCE_INVALID, 0u);
    }
  }

  workgroupBarrier();

${adaptiveCandidate ? `  var stratumFollower=false;var stratumOwner=0u;
  if adaptive&&wg_stratum_view[lane].w>0.0{
    let qBase=lane-(local_id.x&1u)-8u*(local_id.y&1u);
    let here=wg_stratum_view[lane];var supported=true;
    var pilotLo=vec3f(3.402823466e38);var pilotHi=vec3f(0.0);
    for(var k=0u;k<4u;k++){
      let q=qBase+(k&1u)+8u*(k>>1u);let v=wg_stratum_view[q];let pilot=wg_stratum_pilot[q];
      supported=supported&&v.w==here.w&&pilot.w==1.0&&all(wg_stratum_key[q]==wg_stratum_key[lane])&&
        all(wg_stratum_f0[q]==wg_stratum_f0[lane])&&all(wg_stratum_lobe[q]==wg_stratum_lobe[lane])&&
        length(v.xyz-here.xyz)<=min(abs(v.z),abs(here.z))*here.w*0.125;
      pilotLo=min(pilotLo,pilot.rgb);pilotHi=max(pilotHi,pilot.rgb);
    }
    // Independent full pilot is a conservative uncertainty reject, not an
    // exact current-radiance error certificate. No historic RGB is reused.
    supported=supported&&all(pilotHi-pilotLo<=max(vec3f(1.0e-7),pilotHi*0.15));
    let phase=(frame.state.x>>2u)+(((trace_xy.x>>1u)*3u)^(trace_xy.y>>1u));
    stratumOwner=phase&3u;
    wg_stratum_decision[lane]=u32(supported);
  }
  if adaptive{
    workgroupBarrier();
    let qBase=lane-(local_id.x&1u)-8u*(local_id.y&1u);
    // All four lanes must agree. One local reservation per eligible group,
    // at most one global atomic per tile. Adapt only as many actual strata
    // as the current single exact repair owner can fully restore. Groups
    // outside this reuse admission retain ALL their original independent
    // rays in the first current batch; there is no cut in physical work.
    if (local_id.x&1u)==0u&&(local_id.y&1u)==0u{
      let groupSupported=(wg_stratum_decision[qBase]&wg_stratum_decision[qBase+1u]&wg_stratum_decision[qBase+8u]&wg_stratum_decision[qBase+9u])!=0u;
      var slot=0xffffffffu;if groupSupported{slot=atomicAdd(&wg_stratum_group_count,1u);}
      wg_stratum_decision[qBase]=slot;
    }
    workgroupBarrier();
    if lane==0u{let groups=atomicLoad(&wg_stratum_group_count);if groups>0u{wg_stratum_group_base=atomicAdd(&counts[405u],groups);}}
    workgroupBarrier();
    let localSlot=wg_stratum_decision[qBase];
    let chunkFactor=((frame.work.w>>12u)&15u)|(((frame.work.w>>29u)&7u)<<4u);
    let maxGroups=min(frame.capacity.w,${REFL_HITLIGHT_CHUNK_SIZE}u*(1u+chunkFactor))/3u;
    stratumFollower=localSlot!=0xffffffffu&&wg_stratum_group_base+localSlot<maxGroups&&((local_id.x&1u)|((local_id.y&1u)<<1u))!=stratumOwner;
  }
` : `  let stratumFollower=false;let stratumOwner=0u;`}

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
${adaptiveCandidate ? `    if !stratumFollower{atomicAdd(&wg_bin_hist[bin], 1u);}else{atomicAdd(&counts[402u],1u);}` : `    atomicAdd(&wg_bin_hist[bin],1u);`}

    var sec_flag = 0u;
    let primary_meta_word = refl_secondary_candidate_word(trace_xy);
    if primary_meta_word < arrayLength(&secondary_base) {
      secondary_base[primary_meta_word]=((1u|((chosen.lobe&1u)<<1u)|((chosen_sub&3u)<<2u))<<19u)|select(0u,(1u<<23u)|(stratumOwner<<24u),stratumFollower);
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
      (bin & 0x3fu) | ((chosen_sub & 3u) << 6u) | select(0u,1u << 8u,!stratumFollower) | sec_flag | ((chosen.lobe & 1u) << 16u)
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

/** Resolve only originally suppressed current quarter-grid requests. A valid
 * exact current representative can reconstruct its proven same-receiver
 * stratum; otherwise compact the ORIGINAL independent sampled ray. The caller
 * services those actual requests before temporal/composite. No old RGB or
 * representative failure may disappear as an empty follower. */
export function reflAdaptiveStratumRepairWgsl():string{return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
@group(0) @binding(0) var<uniform> frame:SssrFrame;
@group(0) @binding(1) var<uniform> work_args:SssrIndirectWork;
@group(0) @binding(2) var<storage,read> active_tiles:array<u32>;
@group(0) @binding(3) var<storage,read_write> raw_and_aux:array<vec2u>;
@group(0) @binding(4) var<storage,read_write> secondary_base:array<u32>;
@group(0) @binding(5) var<storage,read_write> counts:array<atomic<u32>>;
@group(0) @binding(6) var<storage,read_write> ray_miss_buf:array<vec2u>;
@compute @workgroup_size(8,8) fn main(@builtin(workgroup_id) group:vec3u,@builtin(num_workgroups) groups:vec3u,@builtin(local_invocation_id) local:vec3u){
  let tile=group.y*groups.x+group.x;if tile>=work_args.scatter_args.w||tile>=arrayLength(&active_tiles){return;}
  let packed=active_tiles[tile];let xy=vec2u(packed&65535u,packed>>16u)*8u+local.xy;
  if any(xy>=refl_trace_dims()){return;}
  let w=refl_secondary_candidate_word(xy);if w>=arrayLength(&secondary_base){return;}
  let candidate=secondary_base[w];if (candidate&(1u<<23u))==0u{return;}
  let rep=(candidate>>24u)&3u;let repXY=(xy&vec2u(0xfffffffeu))+vec2u(rep&1u,rep>>1u);
  let i=refl_trace_index(xy);let sub=(candidate>>21u)&3u;
  // Preserve exact original seed data; classifying followers never removed
  // its sampled direction or chose an alternate lobe/PDF.
  let original=raw_and_aux[i];
  let other=raw_and_aux[refl_trace_index(repXY)];let source=refl_primary_trace_source_read(repXY);
  let sourceKind=source>>24u;
  let repMeta=refl_primary_candidate_meta(repXY);
  let validRep=other.x!=REFL_RADIANCE_INVALID&&(repMeta&1u)!=0u&&((repMeta>>1u)&1u)==0u&&
    (sourceKind==1u||sourceKind==2u||sourceKind==3u);
  // Do not stack an unqualified incident/legacy estimate on spatial reuse.
  let sourceAt=refl_primary_trace_source_word(xy);
  if validRep&&sourceAt<arrayLength(&secondary_base){
    secondary_base[sourceAt]=0x00fffffdu;
    raw_and_aux[i]=vec2u(other.x,refl_pack_shade_aux(sub,-1.0,false,false,refl_aux_sky_frac(other.y),0xffffffu));
    atomicAdd(&counts[403u],1u);
  }else{
    atomicAdd(&counts[404u],1u);
    let slot=atomicAdd(&counts[1u],1u);
    if slot<frame.capacity.w&&slot<arrayLength(&ray_miss_buf){
      ray_miss_buf[slot]=refl_pack_ray_entry(i,sub,original.y&63u,false);
      raw_and_aux[i]=vec2u(original.x,original.y|(1u<<8u));
    }else{
      // Prefix computes real overflow debt from counts[1] and capacity.
      raw_and_aux[i]=vec2u(REFL_RADIANCE_INVALID,0u);
    }
  }
  // Consume follower marker exactly once; low primary/secondary metadata is
  // retained for the real result (or actual repair shading) that follows.
  secondary_base[w]=candidate&0xfc7fffffu;
}
`;}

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
 *   - Strong on-screen Hi-Z hits shade directly from `prev_lit_hdr` + aerial/fog media into `raw_and_aux`.
 *   - World misses push into `hit_work_unsorted` and accumulate workgroup 64-Bin histogram `counts[200..263]`
 *     so `CompactWorldMiss64Bin` delivers 100% direction-coherent warps to `TraceCwbvh8`!
 *   - Routes ALL eligible misses (`alpha < max_alpha`) to CWBVH-8 when CWBVH-8 is leased (unless `revert.m4-roughness-c1`).
 *   - Strictly 8 storage buffers total (legal on minimum-spec WebGPU devices!).
 */
export function reflTraceHizGeomWgsl(air = false, fog = false,rgbExtinction=false,directionalIncident=false,currentField=false,visibleField=false,detachedMedium=false): string {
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
@group(0) @binding(10) var refl_current_rt0:texture_2d<f32>;`:`@group(0) @binding(9) var prev_lit_hdr:texture_2d<f32>;
@group(0) @binding(10) var prev_lit_depth:texture_2d<f32>;`}
@group(0) @binding(11) var linear_sampler: sampler;
@group(0) @binding(12) var<storage, read> ray_miss_buf: array<vec2u>;

${visibleField?`@group(2) @binding(0) var refl_visible_incident:texture_2d<u32>;`:`@group(2) @binding(0) var gi_oct_filtered:texture_2d<f32>;`}
${visibleField?"":`@group(2) @binding(1) var<storage, read> gi_probe_geom: array<ReflGiProbeGeom>;`}
${visibleField?`@group(2) @binding(8) var refl_visible_solar:texture_2d<u32>;`:`@group(2) @binding(8) var env_specular_atlas:texture_2d<f32>;`}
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

${visibleField?REFL_MEDIA_AND_OCT_HELPERS_WGSL(air,fog,rgbExtinction,directionalIncident).split("fn refl_apply_media(")[1]!==undefined?"fn refl_apply_media("+REFL_MEDIA_AND_OCT_HELPERS_WGSL(air,fog,rgbExtinction,directionalIncident).split("fn refl_apply_media(")[1]:"":REFL_MEDIA_AND_OCT_HELPERS_WGSL(air,fog,rgbExtinction,directionalIncident)}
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
${visibleField?giVisibleLightingFieldWgsl("refl_visible_incident","refl_visible_solar"):""}
${GI_CURRENT_LIGHTING_RESPONSE_WGSL}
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
 if arrayLength(&refl_support)<4u||(refl_support[2]&1u)==0u{return false;}
 let windPad=bitcast<f32>(refl_support[1]);
 if !(windPad>=0.0&&windPad<=16.0)||!(lateral>=0.0&&lateral<=1e12){return false;}
 // A finite, real ray segment; the actual raster endpoint may differ by
 // lateral HiZ residual. Cover that uncertainty as well as authored wind.
 // An uncertain endpoint source is NOT exempted, since a hidden earlier
 // crossing of that source would need independent closest/Alpha facts.
 return gi_broad_uncertain_clear_from_source(origin,endpoint,lateral+windPad,0u,refl_support[3],originOrdinal);
}
fn refl_current_screen_radiance(px:vec2i,originPx:vec2i,origin:vec3f,point:vec3f,rd:vec3f,t:f32,lateral:f32)->vec4f{
 let key=view_geometry_key_decode(textureLoad(refl_current_winner,px,0).xy);
 if !key.valid||key.instance_slot>=arrayLength(&refl_instances)||key.instance_slot>=arrayLength(&refl_ordinals)||arrayLength(&refl_support)<4u{return vec4f(0);}
 let inst=refl_instances[key.instance_slot];let flags=inst.flags;
 // Negative w is actual exact-first debt, never a radiance. The known
 // endpoint may be dynamic/uncertain; avoid trying the same excluded
 // geometry through an SDF before exact visibility and same-source field.
 if inst.dynamic_revision!=0u||(flags&${GPU_INSTANCE_FLAGS.Active}u)==0u||(flags&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.HasImpostor|GPU_INSTANCE_FLAGS.ImpostorProxyFollower|GPU_INSTANCE_FLAGS.ForceImpostor|GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.MotionInvalid|GPU_INSTANCE_FLAGS.DynamicShadowCaster}u)!=0u{return vec4f(0,0,0,-1);}
 if !(t>0.0&&t<=3.402823466e38)||!refl_clear_current_segment(origin,origin+rd*t,lateral,refl_screen_source_ordinal(originPx)){return vec4f(0,0,0,-1);}
 let slot=inst.material_handle;if slot>=refl_support[0]||4u+slot>=arrayLength(&refl_support){return vec4f(0);}
 let support=refl_support[4u+slot];if support==0u{return vec4f(0);}
 let ordinal=refl_ordinals[key.instance_slot];if ordinal==0xffffffffu{return vec4f(0);}
 let rt2=textureLoad(gbuf_rt2,px,0).xy;if !deferred_is_valid_pixel(rt2.y,frame.dimensions.w)||(rt2.y&${2|4|64|128}u)!=0u{return vec4f(0);}
 let mapped=deferred_oct_decode(unpack2x16snorm(rt2.x));let geom=deferred_unpack_oct8((rt2.y>>8u)&0xffffu);
 var field:GiCurrentLightingField;
 ${visibleField?`field=gi_visible_lighting_field(px,mapped,${air?"normalize(atmosphere.sun_direction_world)":"vec3f(0,1,0)"},(refl_support[2]&2u)!=0u,(refl_support[2]&4u)!=0u);`:""}
 if !field.valid {field=gi_current_lighting_field(point,geom,vec4u(1u,ordinal,slot,flags),vec4u(eengine_instance_product_table_slot(inst),eengine_instance_geometry_generation(inst),0u,0u),refl_support[3]);}
 ${visibleField?`else if gi_current_lighting_field_may_have_singular(){
   let sf=gi_current_lighting_field(point,geom,vec4u(1u,ordinal,slot,flags),vec4u(eengine_instance_product_table_slot(inst),eengine_instance_geometry_generation(inst),0u,0u),refl_support[3]);
   field.singularIrradiance=sf.singularIrradiance;field.singularDirection=sf.singularDirection;field.singularNormal=sf.singularNormal;field.singularValid=sf.singularValid;field.singularPending=sf.singularPending;
 }`:""}

 if !field.valid{return vec4f(0);}
 ${air?`if (refl_support[2]&4u)!=0u&&atmosphere.ground_sun_transmittance.w<=0.5&&atmosphere.moon_intensity>0.0&&any(atmosphere_moon_direct_irradiance(point,atmosphere,transmittance,atmosphere_sampler)>vec3f(0)){return vec4f(0);}`:""}
 let d=textureLoad(refl_current_rt0,px,0);let s=textureLoad(gbuf_rt1,px,0);
 var m:StandardMaterial;m.diffuse=d.rgb*d.rgb;m.roughness=deferred_decode_base_roughness(s.a);m.occlusion=d.a;m.specularF0=s.rgb*s.rgb;m.specularF90=deferred_base_f90(s.a);m.energyCompensation=vec3f(1);m.opacity=1.0;m.diffuseRoughness=f32(support-1u)/255.0;m.coatNormal=mapped;m.independentGlossyNormal=mapped;m.f82Tint=vec3f(1);m.coatTint=vec3f(1);m.coatIor=1.5;m.coatDarkening=1.0;m.thinFilmIor=1.3;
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

${currentField?`fn refl_sample_prev_lit_hiz(hit_world:vec3f,cone_radius:f32)->vec4f{return vec4f(0);}`:`fn refl_sample_prev_lit_hiz(hit_world: vec3f, cone_radius: f32) -> vec4f {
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

`}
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
    let has_sdf = (world_flags & 1u) != 0u;
    let has_cwbvh8 = (world_flags & 2u) != 0u;
    let revert_c1 = (frame.work.w & 256u) != 0u;
    // Set only after the complete certified current screen candidate/closest
    // producer and consumer are available in this actual command.
    let screenCurrent=${visibleField?"true":"(frame.work.w&0x10000000u)!=0u"};
    let chosen_r = sqrt(max(chosen_alpha, 0.0));
    let exp_cur = current_exposure[0];

    // Conductor hits whose specular BRDF is strongly view-dependent cannot reuse camera-angle prev_lit_hdr:
    //  1) Sharp mirrors (r < 0.22): route to CWBVH-8 HitLight + 4-hop mirror bounce;
    //  2) Sunlit conductors (r < 0.80 & dot(hit_n, sun_dir) > 0.02): route to CWBVH-8 DirectEval + DirectShadow
    //     so direct sun GGX specular is evaluated from the reflection ray's view angle (-world_dir) instead of
    //     camera view angle (fixes grazing reflection loss off sunlit metal panels without relighting shaded mirrors!).
    var glossy_metal_relight = false;
    // Actual source direction-dependent hit cannot reuse camera-angle HDR,
    // even when weak/rough or no qualified world producer is available yet.
    let requires_independent_hit=confidence>=0.85&&sssr_read_independent_lobe(vec2u(hit_px),vec3f(0.0,1.0,0.0)).kind!=0u;
    let cwbvh_eligible = has_cwbvh8 && (screenCurrent || requires_independent_hit || !revert_c1 || chosen_alpha < 0.09);
    if (confidence >= 0.85 && cwbvh_eligible) {
      let hit_rt1 = textureLoad(gbuf_rt1, hit_px, 0);
      let hit_f0_sqrt = max(hit_rt1.r, max(hit_rt1.g, hit_rt1.b));
      let hit_r = deferred_decode_base_roughness(hit_rt1.a);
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
    var medium_pending=false;
    var rad709 = vec3f(0.0);
    var out_conf = 0.0;
    var out_dist = -1.0;
    var out_sky = false;
    var out_sky_frac = 0.0;
    var out_ord = 0xffffffu;

    var currentFieldResponse=false;var currentDisplaySource=false;var currentExactFirst=screenCurrent&&requires_independent_hit;
    ${currentField?`
    if screenCurrent&&confidence>=0.85&&chosen_alpha>=0.04&&!requires_independent_hit {
      let hit_z=textureLoad(final_depth,hit_px,0);let huv=sssr_uv(hit_px);
      if hit_z>0.0&&hit_z<=1.0{
        let hp=frame.inv_view_projection*vec4f(huv*vec2f(2,-2)+vec2f(-1,1),hit_z,1);
        let p=hp.xyz/hp.w;let t=dot(p-world_origin,world_dir);
        let residual=length(p-world_origin-world_dir*t);
        if t>0.0&&residual<=0.5*chosen_alpha*t {
          let r=refl_current_screen_radiance(hit_px,vec2i(chosen_pixel),world_origin,p,world_dir,t,residual);
          currentExactFirst=r.w<0.0;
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
${visibleField?"":`    if (!screenCurrent && confidence >= 0.85 && !glossy_metal_relight && !requires_independent_hit) {
      let hit_z = textureLoad(final_depth, hit_px, 0);
      let hit_uv = sssr_uv(hit_px);
      if (hit_z > 0.0 && hit_z <= 1.0) {
        let hit_clip_inv = frame.inv_view_projection * vec4f(hit_uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), hit_z, 1.0);
        let hit_world = hit_clip_inv.xyz / hit_clip_inv.w;
        let cone_r = max(distance, 0.05) * (0.5 * chosen_r * chosen_r);
        let prev_s = refl_sample_prev_lit_hiz(hit_world, cone_r);
        if (prev_s.a > 0.01) {
          let media=refl_apply_media(world_origin,hit_world,hit_uv,distance,prev_s.rgb);rad709=media.rgb;medium_pending=media.w<=0.5;
          out_conf = select(confidence,0.0,medium_pending);
          out_dist = distance;
          let id = textureLoad(work_identity, hit_px, 0).x;
          if (id >= 1u && id < 0x3ffeu) {
            out_ord = id - 1u;
          }
          shaded_inline = true;
        }
      }
    }

    if (!screenCurrent && !shaded_inline && !has_cwbvh8 && !has_sdf && confidence <= 0.0 && hit.endpoint_valid != 0u && distance >= 32.0 && world_dir.y > 0.01) {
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
            rad709 = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, 0.0), vec3f(0.0));
          }
          out_conf = 1.0;
          out_sky = true;
          out_sky_frac = 1.0;
          out_dist = 512.0;
          shaded_inline = true;
        }
      }
    }

`}
    if (!shaded_inline) {
      let cap = frame.capacity.w;
      var queued_world = false;
      // The ordinary wide lobe is classified before the exact/legacy world
      // route. The tail has the same actual ray entry and will be compacted
      // into exact work only when the coarse response fails.
      let coarseOrdinary=(world_flags&4u)!=0u&&!currentExactFirst&&chosen_alpha>=0.04&&!is_secondary&&(rt2.y&${2|4|64|128}u)==0u&&sssr_read_independent_lobe(chosen_pixel,mapped_normal).kind==0u;
      if coarseOrdinary {
          let j=atomicAdd(&counts[2],1u);
          if j<cap&&cap-1u-j<arrayLength(&hit_work_unsorted){
            var queued=entry;
            if confidence>=0.85&&hit.valid!=0u&&textureLoad(work_identity,hit_px,0).x!=0u{queued=refl_entry_with_screen_hint(entry,u32(hit_px.y)*frame.dimensions.x+u32(hit_px.x));}
            hit_work_unsorted[cap-1u-j]=queued;queued_world=true;
          }
      } else if (cwbvh_eligible) {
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
      } else if (has_sdf) {
        if (!requires_independent_hit) {
          let back_idx = atomicAdd(&counts[2], 1u);
          if (back_idx < cap && (cap - 1u - back_idx) < arrayLength(&hit_work_unsorted)) {
            hit_work_unsorted[cap - 1u - back_idx] = entry;
            queued_world = true;
          }
        }
      }
      if (!queued_world&&(screenCurrent||requires_independent_hit||(frame.work.w&2048u)!=0u)) {shaded_inline=true;medium_pending=true;out_conf=0.0;}
${visibleField?"":`      else if (!queued_world) {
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
              let media=refl_apply_media(world_origin,hit_world,hit_uv,distance,prev_s.rgb);rad709=media.rgb;medium_pending=media.w<=0.5;
              out_conf = select(confidence,0.0,medium_pending);
              out_dist = distance;
            }
          }
        }
        if (!medium_pending&&out_conf < 0.99 && frame.physical.z > 0.5) {
          let inv_oct_scale = 1.0 / clamp(exp_cur, 1.0e-4, 1.0e4);
          let gi_oct = refl_sample_gi_oct(chosen_pixel, world_origin, abs(view_origin.z), chosen_normal, world_dir, inv_oct_scale);
          if (gi_oct.a >= 0.0) {
            let oct_sky = select(
              vec3f(0.0),
              gi_oct.a * sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, 0.0),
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
        } else if (!medium_pending&&out_conf > 0.001 && out_conf < 0.99 && frame.physical.z <= 0.5) {
          // GI-off partial screen-edge hit: blend remaining miss weight against prefiltered environment IBL
          // so refl_write_raw_output (binary valid flag) preserves smooth border fade instead of amplifying edge hits.
          var fb_env = vec3f(0.0);
          if (textureDimensions(env_specular_atlas, 0).x > 1u) {
            fb_env = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, 0.0), vec3f(0.0));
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
`}
    }

    if (shaded_inline) {
      if medium_pending {atomicAdd(&counts[396u],1u);}
      // Native shared-current transport still has this legacy previous-camera
      // screen reference pending replacement by a proved current endpoint.
      // Its valid display RGB is deliberately not the new incident w3 product.
      let legacyReference=!currentFieldResponse&&(frame.work.w&2048u)!=0u&&out_conf>0.001&&!medium_pending;
      if legacyReference{atomicAdd(&counts[401u],1u);}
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
        out_ord,select(select(select(2u,5u,legacyReference),4u,currentFieldResponse),6u,currentDisplaySource),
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
export function reflPrepareWorldArgsWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read_write> counts: array<u32>;
@group(0) @binding(2) var<storage, read_write> args: SssrIndirectWork;
@group(0) @binding(3) var<storage, read_write> chunk_gates: array<vec4u>;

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
    let raw_miss = counts[1] + counts[2];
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
    args.compact_args = vec4u(mx, my, select(0u, 1u, m_groups != 0u), total_miss);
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

/**
 * Scope 390: 64-lane closest-hit traversal consumes the compacted queue and stores one geometry record per ray.
 * ResolveAttrs and the native hit material evaluator consume the same record for every batch.
 */
export function reflTraceWorldCwbvh8Wgsl(gatherExact=false,withWpo=false): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_VNDF_WGSL}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${gatherExact ? giInlineShadowAlphaAppendWgsl(0,10,11) : giCwbvh8RefractTraceInlineWgsl(64, 1, true, 12, { leanOpaque: true, needGeoAttrs: true, allowAnyHit: false, withWpo })}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<uniform> chunk: ReflChunkUniform;
@group(0) @binding(3) var<storage, read> raw_and_aux: array<vec2u>;
@group(0) @binding(4) var<storage, read> ray_miss_buf: array<vec2u>;
@group(0) @binding(5) var<storage, read> secondary_base: array<u32>;
@group(0) @binding(6) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(7) var final_depth: texture_depth_2d;
@group(0) @binding(8) var<storage, read_write> refl_cwbvh_geo: array<vec4u>;
@group(0) @binding(9) var<storage, read_write> hit_work_u32: array<vec4u>;
${gatherExact ? `@group(0) @binding(12) var exact_rt1:texture_2d<f32>;
@group(0) @binding(13) var reflection_lobes:texture_2d<u32>;
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}` : ""}
@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let local_i = (group.y * groups.x + group.x) * 64u + lane;
  let c_idx = chunk.info.x;
  let chunk_cnt = work_args.chunk64[c_idx].w;
  if (local_i < chunk_cnt && local_i < arrayLength(&refl_cwbvh_geo)) {
    ${gatherExact ? "if (refl_cwbvh_geo[local_i].w & 0x08000000u)==0u {return;}" : ""}
    let miss_idx = chunk.info.y + local_i;
    if (miss_idx >= arrayLength(&ray_miss_buf)) {
      refl_cwbvh_geo[local_i] = vec4u(0u);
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
      let surf_n = deferred_unpack_oct8((rt2.y>>8u)&0xffffu);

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
        } else { return; }
      }

      let bias = clamp(0.002 + abs(view_origin.z) * 0.0004, 0.002, 0.025);
      let ray_origin = world_origin + surf_n * bias;
      let ray_mask = ${GI_CWBVH8_MASK_OPAQUE}u | ${GI_CWBVH8_MASK_ALPHA_OMM}u | ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u;
      ${gatherExact ? `
      // Match the existing ResolveAttrs ray cone, including the primary coat
      // sampling proxy; actual Native coverage still uses the same source UVs.
      let baseR=deferred_decode_base_roughness(textureLoad(exact_rt1,vec2i(chosen_pixel),0).a);
      let lobes=refl_receiver_lobes(chosen_pixel,rt2.y,deferred_oct_decode(unpack2x16snorm(rt2.x)),baseR*baseR,frame.physical.y>0.5,frame.settings.x);
      let alpha=refl_receiver_alpha(lobes,is_secondary);
      let pixelAngle=abs(frame.inv_projection[1][1])*(2.0/max(f32(frame.dimensions.y),1.0));
      let ggx=0.5*alpha;let cone=sqrt(pixelAngle*pixelAngle+ggx*ggx);
      _=shi_append_geometry_exact(ray_origin,world_dir,0.005,512.0,ray_mask,cone,local_i);
      ` : `
      let hit = rfr_trace_closest_hit(ray_origin, world_dir, 0.005, 512.0, ray_mask, 0xffffffffu, false, lane);

      if (hit.hit) {
        let hit_inst = shi_instances[hit.ordinal];
        if (hit_inst.flags&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u {
          // Preserve the actual first optical interface identity. This world
          // shading route has no complete Glass continuation yet.
          refl_cwbvh_geo[local_i]=vec4u(0u,0u,0u,0x08000000u|(hit.ordinal&0x00ffffffu));return;
        }
        let is_dyn = select(0u, 1u, eengine_instance_motion_valid(hit_inst) && !eengine_instance_motion_identity(hit_inst));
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
      } else if (hit.escaped) {
        // Bit 26 = proven sky escape (zero HitLight needed, shaded directly via gi_environment in ShadeWorldCwbvh).
        refl_cwbvh_geo[local_i] = vec4u(0u, 0u, 0u, 0x04000000u);
      } else {
        refl_cwbvh_geo[local_i] = vec4u(0u,0u,0u,0x08000000u);
      }`}
    }
  }
}
`;
}

/** Resolve pending real world-geometry hits from the existing Core8 final
 * compact key and the retained candidate's true directory/local triangle. */
export function reflResolveWorldExactAlphaWgsl():string {
  return /* wgsl */`
${GI_SCENE_RAY_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${giInlineShadowAlphaReadWgsl(1,0,1,2)}
@group(0) @binding(0) var<storage,read_write> geo:array<vec4u>;
@group(0) @binding(1) var<storage,read_write> hit_work:array<vec4u>;
@group(0) @binding(2) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(1) @binding(3) var<storage,read> exact_hit:array<GiSceneHit>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid:vec3u) {
  let slot=gid.x;if slot>=shi_alpha_count.w {return;}
  let dst=shi_alpha_resolve_id(slot);
  if dst>=arrayLength(&geo)||dst*12u+2u>=arrayLength(&hit_work) {return;}
  let key=shi_alpha_state[slot*2u+1u];
  if key.y==0xfffffffeu {return;}
  if key.y==0xffffffffu {geo[dst]=vec4u(0u,0u,0u,0x04000000u);return;}
  let h=exact_hit[slot];
  if key.y>=arrayLength(&instances)||h.identity.y!=key.y||h.work.z==0xffffffffu {return;}
  let inst=instances[key.y];
  if (inst.flags&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u {geo[dst]=vec4u(0u,0u,0u,0x08000000u|(key.y&0x00ffffffu));return;}
  let dynamic=select(0u,1u,eengine_instance_motion_valid(inst)&&!eengine_instance_motion_identity(inst));
  geo[dst]=vec4u(h.work.z,bitcast<u32>(h.uvUnknown.w),key.w,(key.y&0x00ffffffu)|0x01000000u|(dynamic<<25u)|0x10000000u);
  hit_work[dst*12u+2u]=vec4u(key.x,0u,0u,0u);
}
`;
}

export function reflShadeWorldCwbvhWgsl(
  air = false,
  fog = false,
  hasSurfaceCache = false,
  rgbExtinction=false,directionalIncident=false,secondaryExact=false
): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${AUTHORED_INDEPENDENT_DIRECTIONAL_ENERGY_WGSL}
${secondaryExact?GI_SECONDARY_MATERIAL_WGSL:""}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${hasSurfaceCache ? GI_SURFACE_CACHE_LOOKUP_WGSL : ""}
${giWorldEnvironmentWgsl(air)}
${fog && air ? FOG_TYPES_AND_SAMPLING_WGSL+fogOffAxisQualifiedWgsl(rgbExtinction,directionalIncident) : ""}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<uniform> chunk: ReflChunkUniform;
@group(0) @binding(3) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(4) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(5) var final_depth: texture_depth_2d;
@group(0) @binding(6) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(7) var<storage, read> ray_miss_buf: array<vec2u>;
@group(0) @binding(8) var<storage, read> refl_cwbvh_geo_mat: array<vec4u>;
@group(0) @binding(9) var<storage, read> hit_work_u32: array<vec4u>;
@group(0) @binding(10) var linear_sampler: sampler;
@group(0) @binding(11) var reflection_lobes: texture_2d<u32>;
${secondaryExact?"@group(0) @binding(12) var<storage,read> exact_materials:array<GiSecondaryMaterial>;":""}

@group(2) @binding(0) var gi_oct_filtered: texture_2d<f32>;
@group(2) @binding(1) var<storage, read> gi_probe_geom: array<ReflGiProbeGeom>;
@group(2) @binding(8) var env_specular_atlas: texture_2d<f32>;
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
@group(3) @binding(1) var<storage, read_write> secondary_base: array<u32>;
${(fog&&air)||secondaryExact?"@group(3) @binding(2) var<storage,read_write> medium_counts:array<atomic<u32>>;":""}

${REFL_MEDIA_AND_OCT_HELPERS_WGSL(air, fog,rgbExtinction,directionalIncident)}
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
  let slot_stride = 12u;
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
  let mapped_normal=deferred_oct_decode(unpack2x16snorm(rt2.x));
  let base_r=deferred_decode_base_roughness(textureLoad(gbuf_rt1,vec2i(chosen_pixel),0).a);
  let lobes=refl_receiver_lobes(chosen_pixel,rt2.y,mapped_normal,base_r*base_r,frame.physical.y>0.5,frame.settings.x);
  let chosen_normal=refl_receiver_normal(lobes,is_secondary);
  let chosen_r=sqrt(max(refl_receiver_alpha(lobes,is_secondary),0.0));
  let chosen_geom=deferred_unpack_oct8((rt2.y>>8u)&0xffffu);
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
      return;
    }
  }

  let geo_mat = refl_cwbvh_geo_mat[local_i];
  let s0 = geo_mat;
  let s1 = hit_work_u32[slot_base];
  let s2 = hit_work_u32[slot_base + 1u];
  let s3 = hit_work_u32[slot_base + 2u];
  if ((s0.x==0u && (s0.w&0x08000000u)!=0u) || (s0.x!=0u && (s1.w&64u)!=0u)) {
    // Actual material/visibility remains unresolved; do not replace the known
    // hit by a GI oct radiance or publish it as a complete reflection.
    ${(fog&&air)||secondaryExact?"atomicAdd(&medium_counts[396u],1u);":""}refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,vec3f(0.0),0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;
  }

  var rad709 = vec3f(0.0);
  ${hasSurfaceCache&&secondaryExact?"var consumedIncidentSlot=0xffffffffu;":""}
  var conf = 0.0;
  var out_dist = -1.0;
  var is_sky = false;
  var is_stoch_b2 = false;
  var sky_frac = 0.0;
  var hit_ordinal = 0xffffffu;

  if (s0.x != 0u) {
    ${secondaryExact?`let sm=exact_materials[local_i];if !(sm.energy.w==1.0||sm.energy.w==2.0){atomicAdd(&medium_counts[396u],1u);refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,vec3f(0.0),0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}`:""}
    let hit_dist = bitcast<f32>(s2.w);
    let b2_meta = s1.w;
    let b2_kind = b2_meta & 3u;
    let is_dyn = (b2_meta & 4u) != 0u;
    // Forward CWBVH-8 per-instance dynamic flag via sentinel 0x3ffeu (compacted GiSceneLease
    // ordinals are not in GpuScene physical-slot space; avoids looking up a static slot in Temporal).
    hit_ordinal = select(0xffffffu, 0x3ffeu, is_dyn);
    let bias = clamp(0.002 + abs(view_origin.z) * 0.0004, 0.002, 0.025);
    let hit_world = world_origin + chosen_geom * bias + world_dir * hit_dist;

    let e_rt0 = unpack4x8unorm(s0.x);
    let e_albedo = ${secondaryExact?"sm.diffuse.rgb":"e_rt0.rgb * e_rt0.rgb"};
    let disable_emit = (frame.work.w & 16u) != 0u;
    let disable_local = (frame.work.w & 64u) != 0u;
    let disable_ind = (frame.work.w & 128u) != 0u;
    let e_emission = select(${secondaryExact?"sm.emission.rgb":"deferred_unpack_rgb9e5(s0.y)"}, vec3f(0.0), disable_emit);
    // The actual Native material publication certifies a pure authored
    // directional emitter; zero Le is valid black, not a missed terminal.
    if (${secondaryExact?"sm.energy.w==2.0":"(s1.y&0x80000000u)!=0u"}) {
      rad709=e_emission;
    } else {
    let e_kind=${secondaryExact?"bitcast<u32>(sm.glossy.w)":"(s1.y>>24u)&3u"};
    var e_normal = ${secondaryExact?"sm.normal.xyz":"deferred_oct_decode(unpack2x16snorm(s0.z))"};
    let e_view_dir = -world_dir;
    if (e_kind==0u&&dot(e_normal, e_view_dir) < 0.0) {
      e_normal = -e_normal;
    }
    var e_glossy_normal=e_normal;
    if e_kind!=0u {
      e_glossy_normal=${secondaryExact?"sm.glossy.xyz":"deferred_oct_decode(unpack2x16snorm(hit_work_u32[slot_base+7u].x))"};
    }
    let e_spec4 = select(vec4f(0.2, 0.2, 0.2, 0.93808315), unpack4x8unorm(s0.w), s0.w != 0u);
    let e_f0 = ${secondaryExact?"sm.specular.rgb":"e_spec4.rgb * e_spec4.rgb"};
    let e_r = ${secondaryExact?"sm.normal.w":"select(max(0.002,e_spec4.a*e_spec4.a),e_spec4.a*e_spec4.a,e_kind!=0u)"};
    let e_coat4 = select(vec4f(0.0), unpack4x8unorm(s1.y), s1.y != 0u);
    let e_coat_w=${secondaryExact?"0.0":"select(e_coat4.x,0.0,e_kind!=0u)"};
    let e_coat_r = max(0.002, e_coat4.y * e_coat4.y);
    let e_direct = deferred_unpack_rgb9e5(s1.x);

    let e_ndotv = clamp(dot(e_normal, e_view_dir), 0.001, 1.0);
    let e_om = 1.0 - e_ndotv;
    let e_om2 = e_om * e_om;
    let e_om5 = e_om2 * e_om2 * e_om;
    let e_g_schlick = (1.0 - e_r) * (1.0 - e_r) * e_om5;
    let e_diff_f0 = min(e_f0, vec3f(0.04));
    let e_f90=${secondaryExact?"sm.specular.w":"1.0"};
    let e_fd_env = select(e_diff_f0 + (vec3f(e_f90) - e_diff_f0) * e_g_schlick,vec3f(0.0),e_kind!=0u);
    var e_f_env=e_f0+(vec3f(e_f90)-e_f0)*e_g_schlick;
    ${secondaryExact?`e_f_env=bitcast<vec3f>(hit_work_u32[slot_base+7u].xyz);`:`
    if(e_kind!=0u){
      e_f_env=e_f0*authored_independent_directional_energy(e_kind,e_r,dot(e_glossy_normal,e_view_dir));
    }`}
    let e_coat_g = (1.0 - e_coat_r) * (1.0 - e_coat_r) * e_om5;
    let e_coat_fresnel = (0.04 + 0.96 * e_coat_g) * e_coat_w;

    var e_ind_d = vec3f(0.0);
    var e_sun_vis = 0.0;var e_ind_valid=false;
    ${hasSurfaceCache&&secondaryExact?"var qualifiedIncidentSlot=0xffffffffu;":""}
    // Skip redundant primary SHaRC query when hitting a pure uncoated mirror with resolved bounce2 (e.g. overflow-hall:
    // e_albedo == 0 & e_coat_w == 0 & b2_kind != 0 -> e_ind_d is multiplied by 0!).
    let need_primary_ind = b2_kind == 0u || dot(e_albedo, vec3f(1.0)) > 1.0e-3 || e_coat_w > 1.0e-3;
    ${
      hasSurfaceCache
        ? secondaryExact?`if (!disable_ind && need_primary_ind && !is_dyn && any(e_albedo>vec3f(0.0))) {
      // True source incident, not the old neighbor/birth/outgoing mean.
      let identity=hit_work_u32[slot_base+9u];let geometry=hit_work_u32[slot_base+10u];
      let source=gi_surface_cache_lookup_existing(hit_world,e_normal);
      if source.found&&gi_surface_cache_source_matches(source.slot,identity,geometry,chunk.info.w){
        let cacheGeom=gi_surface_cache_read_geometry(source.slot);
        let cone=bitcast<f32>(hit_work_u32[slot_base+3u].w);
        let support=min(0.001,max(1.0e-6,hit_dist*cone*0.25));
        let incident=gi_surface_cache_source_incident(source.slot);
        if incident.w>0.0&&length(hit_world-cacheGeom.position)<=support&&dot(e_normal,cacheGeom.normal)>0.9999&&all(incident.rgb>=vec3f(0.0))&&all(incident.rgb<=vec3f(3.402823466e38)){
          e_ind_d=incident.rgb*(1.0/3.141592653589793);
          // Authored independent Lambert or genuinely non-Fresnel Lambert.
          // Directional dielectric diffuse/EON needs its real directional
          // incident estimator; a hemispherical irradiance cannot certify it.
          e_ind_valid=(e_kind!=0u&&sm.diffuse.w==0.0)||(sm.diffuse.w==0.0&&all(sm.specular.rgb==vec3f(0.0))&&sm.specular.w==0.0);
          if e_ind_valid{qualifiedIncidentSlot=source.slot;}
        }
      }
    }`:`if (!disable_ind && need_primary_ind) {
      let fast_q = gi_world_indirect_radiance_fast(hit_world, e_normal, !is_dyn);
      if (fast_q.w >= 0.0) {
        e_ind_d = max(fast_q.rgb, vec3f(0.0));
        e_sun_vis = fast_q.w;e_ind_valid=true;
      }
    }`
        : ""
    }

    let independentBounceStatus=${secondaryExact?"hit_work_u32[slot_base+7u].w":"select(0u,hit_work_u32[slot_base+7u].y,e_kind!=0u)"};
    if !disable_ind&&(e_kind!=0u||${secondaryExact})&&(independentBounceStatus==3u||(independentBounceStatus==1u&&b2_kind==0u)) {
      ${(fog&&air)||secondaryExact?"atomicAdd(&medium_counts[396u],1u);":""}refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,vec3f(0.0),0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;
    }
    var e_spec_ind=select(e_ind_d,vec3f(0.0),e_kind!=0u||${secondaryExact});
    if (!disable_ind && b2_kind == 2u) {
      let b2_dir = bitcast<vec3f>(s2.xyz);
      let b2_rad = deferred_unpack_rgb9e5(s1.z);
      let b2_tp = deferred_unpack_rgb9e5(s3.z);
      var b2_sky = vec3f(0.0);
      if (textureDimensions(environment_map, 0).x > 1u || ${air ? "true" : "false"}) {
        b2_sky = max(gi_environment(hit_world, b2_dir), vec3f(0.0));
      } else if (textureDimensions(env_specular_atlas, 0).x > 1u) {
        b2_sky = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, b2_dir, e_r), vec3f(0.0));
      }
      let b2_medium=refl_apply_escape_media(hit_world,b2_dir,b2_sky);
      if b2_medium.w<=0.5 {${(fog&&air)||secondaryExact?"atomicAdd(&medium_counts[396u],1u);":""}refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,b2_medium.rgb,0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}
      e_spec_ind = max(b2_rad + b2_tp * b2_medium.rgb, vec3f(0.0));
    } else if (!disable_ind && b2_kind == 1u) {
      ${secondaryExact?"if any(e_f_env>vec3f(0.0)){atomicAdd(&medium_counts[396u],1u);refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,vec3f(0.0),0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}":""}
      let b2_pos = bitcast<vec3f>(s2.xyz);
      let b2_rad = deferred_unpack_rgb9e5(s1.z);
      let b2_ind_w = unpack4x8unorm(s3.x).rgb;
      let b2_n = deferred_oct_decode(unpack2x16snorm(s3.y));
      let b2_tp = deferred_unpack_rgb9e5(s3.z);
      var b2_ind = select(e_ind_d,vec3f(0.0),e_kind!=0u);
      var b2_ind_valid=e_kind==0u;
      ${
        hasSurfaceCache
          ? `let b2_q=gi_world_indirect_radiance_1tap_ex_demand(b2_pos,b2_n,!disable_local,any(b2_tp*b2_ind_w*e_f_env*(1.0-e_coat_fresnel)>vec3f(0.0)));
      if (b2_q.w >= 0.0) {
        b2_ind = max(b2_q.rgb, vec3f(0.0));b2_ind_valid=true;
      }`
          : ""
      }
      if !b2_ind_valid&&any(b2_ind_w>vec3f(0.0)) {
        refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,vec3f(0.0),0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;
      }
      e_spec_ind = max(b2_rad + b2_tp * b2_ind_w * b2_ind, vec3f(0.0));
    } else if (!${secondaryExact} && e_kind==0u && e_sun_vis > 0.01 && textureDimensions(env_specular_atlas, 0).x > 1u) {
      let e_refl = reflect(-e_view_dir, e_glossy_normal);
      let e_sky_w = e_sun_vis * smoothstep(-0.08, 0.12, e_refl.y) * smoothstep(0.65, 0.15, e_r);
      if (e_sky_w > 0.005) {
        let e_env_spec = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, e_refl, e_r), vec3f(0.0));
        e_spec_ind = mix(e_ind_d, e_env_spec, e_sky_w);
      }
    }

    ${secondaryExact?`if !disable_ind&&frame.physical.z>0.5&&any(e_albedo>vec3f(0.0))&&(!e_ind_valid||sm.diffuse.w>0.0){atomicAdd(&medium_counts[396u],1u);refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,vec3f(0.0),0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}`:""}
    let e_diff_support=select(1.0,0.0,e_kind!=0u&&dot(e_normal,e_view_dir)<=0.0);
    let e_base_ind = e_albedo * (vec3f(1.0) - e_fd_env) * e_ind_d * e_diff_support + e_f_env * e_spec_ind;
    let e_ind_lo = e_base_ind * (1.0 - e_coat_fresnel) + vec3f(e_coat_fresnel) * e_ind_d;
    ${hasSurfaceCache&&secondaryExact?`if qualifiedIncidentSlot!=0xffffffffu&&
      any(e_albedo*(vec3f(1.0)-e_fd_env)*e_diff_support*(1.0-e_coat_fresnel)+vec3f(e_coat_fresnel)>vec3f(0.0)){
      consumedIncidentSlot=qualifiedIncidentSlot;
    }`:""}
    rad709 = max(e_emission + e_direct + e_ind_lo, vec3f(0.0));
    is_stoch_b2 = !disable_ind && b2_kind != 0u && e_r >= 0.12 && chosen_r < 0.08;
    }
    let hit_clip = frame.view_projection * vec4f(hit_world, 1.0);
    let hit_uv = select(vec2f(0.5), (hit_clip.xy / max(hit_clip.w, 1e-4)) * vec2f(0.5, -0.5) + vec2f(0.5), hit_clip.w > 1e-4);
    let media=refl_apply_media(world_origin,hit_world,hit_uv,hit_dist,rad709);rad709=media.rgb;
    if media.w<=0.5 {${(fog&&air)||secondaryExact?"atomicAdd(&medium_counts[396u],1u);":""}refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,rad709,0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}
    ${hasSurfaceCache&&secondaryExact?"if consumedIncidentSlot!=0xffffffffu{gi_sc_mark_actual_slot(consumedIncidentSlot,GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);}":""}
    conf = 1.0;
    out_dist = hit_dist;
  } else if ((geo_mat.w & 0x04000000u) != 0u) {
    // Proven full-TLAS sky escape.
    if (textureDimensions(environment_map, 0).x > 1u || ${air ? "true" : "false"}) {
      rad709 = max(gi_environment(world_origin, world_dir), vec3f(0.0));
    } else if (textureDimensions(env_specular_atlas, 0).x > 1u) {
      rad709 = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, 0.0), vec3f(0.0));
    }
    let escape_medium=refl_apply_escape_media(world_origin,world_dir,rad709);rad709=escape_medium.rgb;
    if escape_medium.w<=0.5 {${(fog&&air)||secondaryExact?"atomicAdd(&medium_counts[396u],1u);":""}refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,rad709,0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}
    conf = 1.0;
    is_sky = true;
    sky_frac = 1.0;
    out_dist = 512.0;
  }

  // An actual exact hit demand cannot be replaced by unrelated screen cache.
  ${secondaryExact?"if conf<0.99{atomicAdd(&medium_counts[396u],1u);refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,rad709,0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}":""}
  // Fallback for unresolved legacy world hits: GI octFiltered.
  if (conf < 0.99 && frame.physical.z > 0.5) {
    let inv_oct_scale = 1.0 / clamp(exp_cur, 1.0e-4, 1.0e4);
    let gi_oct = refl_sample_gi_oct(chosen_pixel, world_origin, abs(view_origin.z), chosen_normal, world_dir, inv_oct_scale);
    if (gi_oct.a >= 0.0) {
      let oct_sky = select(
        vec3f(0.0),
        gi_oct.a * sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, 0.0),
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
    select(0xffffffu,hit_work_u32[slot_base+5u].x,s0.x!=0u),3u,
    exp_cur
  );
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
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id:vec3u){
 if(id.x>=args.w||id.x>=${compact?"gi_compact_hit_capacity()":"arrayLength(&hits)"}||id.x>=arrayLength(&receipt)){return;}
 let hit=${compact?"gi_compact_fact_load(id.x,gi_compact_hit_capacity())":"hits[id.x]"};
 receipt[id.x]=vec4u(hit.identity.x,hit.identity.y,bitcast<u32>(hit.surface.x),0u);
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
${GI_SCENE_RAY_WGSL}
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
@group(0) @binding(7) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(8) var<storage,read> outgoing:array<vec4f>;
@group(0) @binding(9) var<storage,read> primary_origins:array<vec4f>;
@group(0) @binding(10) var<uniform> actual_tail:vec4u;
@group(0) @binding(11) var<uniform> current_shade:vec4u;
@group(2) @binding(0) var gi_oct_filtered:texture_2d<f32>;
@group(2) @binding(1) var<storage,read> gi_probe_geom:array<ReflGiProbeGeom>;
@group(2) @binding(8) var env_specular_atlas:texture_2d<f32>;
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
${REFL_MEDIA_AND_OCT_HELPERS_WGSL(air&&!fog,false,false,false)}
${REFL_WRITE_OUTPUT_WGSL}
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) group:vec3u,@builtin(num_workgroups) groups:vec3u,@builtin(local_invocation_index) lane:u32){
 let i=(group.y*groups.x+group.x)*64u+lane;
 if i==0u{atomicAdd(&medium_counts[397u],actual_tail.w);}
 if i>=current_shade.w||i>=arrayLength(&primary_receipt)||i>=arrayLength(&rays){return;}
 let marker=primary_receipt[i].w;
 if marker==0x80000000u{return;} // true retained survivor will publish at the final current-command service edge
 let miss=select(chunk.info.y+i,marker&0x3fffffffu,(marker&0x40000000u)!=0u);if miss>=arrayLength(&ray_miss_buf){return;}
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
 let hit=primary_receipt[i];let ray=rays[i];
 let origin=primary_origins[i].xyz;let validOrigin=primary_origins[i].w==1.0;let d=ray.directionFar.xyz;
 var rad=vec3f(0.0);var ok=false;var sky=false;var distance=-1.0;var source=0xffffffu;var ord=0xffffffu;
 let provisional=outgoing[i].w==3.0;var currentDisplaySource=false;
 if validOrigin&&hit.x==0u && dot(d,d)>0.99{
   // The actual common current exact query owns escape identity.
   if i<arrayLength(&outgoing){
     let result=outgoing[i];
     if (result.w==2.0||result.w==3.0)&&all(result.rgb>=vec3f(0.0))&&all(result.rgb<=vec3f(3.402823466e38)){
       let med=refl_apply_escape_media(origin,d,result.rgb);rad=med.rgb;ok=med.w>0.5;sky=true;distance=ray.directionFar.w;
     }
   }
 }else if validOrigin&&hit.x==1u&&hit.y<arrayLength(&source_instances)&&i<arrayLength(&outgoing){
   let result=outgoing[i];let t=bitcast<f32>(hit.z);
   if (result.w==2.0||result.w==3.0)&&all(result.rgb>=vec3f(0.0))&&all(result.rgb<=vec3f(3.402823466e38))&&t>0.0{
     let p=ray.originNear.xyz+d*t;let clip=frame.view_projection*vec4f(p,1.0);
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
@group(1) @binding(3) var<storage, read> ray_miss_buf: array<vec2u>;
@group(1) @binding(4) var<storage, read> secondary_base: array<u32>;
@group(1) @binding(5) var gbuf_rt1: texture_2d<f32>;
@group(1) @binding(6) var gbuf_rt2: texture_2d<u32>;
@group(1) @binding(7) var final_depth: texture_depth_2d;
@group(1) @binding(8) var<storage, read_write> sdf_hits: array<u32>;
@group(1) @binding(9) var reflection_lobes:texture_2d<u32>;
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}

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
  let base_r=deferred_decode_base_roughness(textureLoad(gbuf_rt1,vec2i(chosen_pixel),0).a);
  let rt2=textureLoad(gbuf_rt2,vec2i(chosen_pixel),0).xy;
  let lobes=refl_receiver_lobes(chosen_pixel,rt2.y,deferred_oct_decode(unpack2x16snorm(rt2.x)),base_r*base_r,frame.physical.y>0.5,frame.settings.x);
  let chosen_r=sqrt(refl_receiver_alpha(lobes,is_secondary));
  let surf_n = deferred_unpack_oct8((rt2.y>>8u)&0xffffu);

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
    } else { return; }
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
  hasSurfaceCache = false,
  rgbExtinction=false,directionalIncident=false
): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${hasSurfaceCache ? GI_SURFACE_CACHE_LOOKUP_WGSL : ""}
${giWorldEnvironmentWgsl(air)}
${fog && air ? FOG_TYPES_AND_SAMPLING_WGSL+fogOffAxisQualifiedWgsl(rgbExtinction,directionalIncident) : ""}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(3) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(4) var final_depth: texture_depth_2d;
@group(0) @binding(5) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(6) var<storage, read> ray_miss_buf: array<vec2u>;
@group(0) @binding(7) var<storage, read> sdf_hits: array<u32>;
@group(0) @binding(8) var linear_sampler: sampler;
@group(0) @binding(9) var reflection_lobes: texture_2d<u32>;

@group(2) @binding(0) var gi_oct_filtered: texture_2d<f32>;
@group(2) @binding(1) var<storage, read> gi_probe_geom: array<ReflGiProbeGeom>;
@group(2) @binding(8) var env_specular_atlas: texture_2d<f32>;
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
@group(3) @binding(1) var<storage, read_write> secondary_base: array<u32>;
${fog&&air?"@group(3) @binding(2) var<storage,read_write> medium_counts:array<atomic<u32>>;":""}

${REFL_MEDIA_AND_OCT_HELPERS_WGSL(air, fog,rgbExtinction,directionalIncident)}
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
  let mapped_normal=deferred_oct_decode(unpack2x16snorm(rt2.x));
  let base_r=deferred_decode_base_roughness(textureLoad(gbuf_rt1,vec2i(chosen_pixel),0).a);
  let lobes=refl_receiver_lobes(chosen_pixel,rt2.y,mapped_normal,base_r*base_r,frame.physical.y>0.5,frame.settings.x);
  let chosen_normal=refl_receiver_normal(lobes,is_secondary);
  let chosen_r=sqrt(max(refl_receiver_alpha(lobes,is_secondary),0.0));
  let chosen_geom=deferred_unpack_oct8((rt2.y>>8u)&0xffffu);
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
      return;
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
    let hit_origin = world_origin + sssr_normalize(chosen_geom + world_dir * 0.45) * mirror_bias + world_dir * 0.025;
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
      let media=refl_apply_media(world_origin,hit_world,hit_uv,hit_dist,rad709);rad709=media.rgb;
      if media.w<=0.5 {${fog&&air?"atomicAdd(&medium_counts[396u],1u);":""}refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,rad709,0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}
      out_dist = hit_dist;
    }
  } else if (is_sky_hit) {
    if (textureDimensions(environment_map, 0).x > 1u || ${air ? "true" : "false"}) {
      rad709 = max(gi_environment(world_origin, world_dir), vec3f(0.0));
    } else if (textureDimensions(env_specular_atlas, 0).x > 1u) {
      rad709 = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, 0.0), vec3f(0.0));
    }
    let escape_medium=refl_apply_escape_media(world_origin,world_dir,rad709);rad709=escape_medium.rgb;
    if escape_medium.w<=0.5 {${fog&&air?"atomicAdd(&medium_counts[396u],1u);":""}refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,rad709,0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}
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
        gi_oct.a * sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, 0.0),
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
    0xffffffu,0u,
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

/** Actual two-ended HiZ unresolved queue: independent capture of count before
 * coarse processing. The original exact front remains logically reserved;
 * coarse failures append after it into the other existing dense buffer. */
export function reflPrepareCoarseArgsWgsl():string{return /* wgsl */`
${SSSR_FRAME_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
@group(0) @binding(0) var<uniform> frame:SssrFrame;
@group(0) @binding(1) var<storage,read_write> counts:array<u32>;
@group(0) @binding(2) var<storage,read_write> args:SssrIndirectWork;
@compute @workgroup_size(1) fn main(){
 let cap=frame.capacity.w;let exact=min(cap,counts[1]);let coarse=min(cap-exact,counts[2]);let n=exact+coarse;
 args.cwbvh_args.w=exact;args.sdf_args.w=coarse;
 let g=(n+63u)/64u;let x=min(g,max(frame.capacity.y,1u));let y=select(0u,(g+max(x,1u)-1u)/max(x,1u),g>0u);
 args.reserved_args=vec4u(x,y,u32(g>0u),n);
 // TraceHiz already records individually out-of-capacity writes. Only the
 // additional front/tail overlap debt belongs here.
 let individuallyLost=(counts[1]-min(cap,counts[1]))+(counts[2]-min(cap,counts[2]));
 counts[396u]+=counts[1]+counts[2]-n-individuallyLost;counts[1]=exact;counts[2]=0u;counts[406u]+=coarse;
}
`;}

/** Current ordinary rough-world route. A qualified coarse query plus actual
 * mature source support can produce a low-frequency incident observation;
 * all source/geometry/optical ambiguity falls to the identical current exact
 * ray entry. Never interpret an uncovered escape as sky. */
export function reflTraceCoarseSceneWgsl(air=false,fog=false,rgbExtinction=false,directionalIncident=false):string{return /* wgsl */`
${GI_WORLD_TRACE_WGSL}
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}
${VIEW_GEOMETRY_WGSL}
${air?ATMOSPHERE_RUNTIME_WGSL+FOG_TYPES_AND_SAMPLING_WGSL+GI_BROAD_MEDIUM_MATH_WGSL:""}
@group(1) @binding(0) var<uniform> frame:SssrFrame;
@group(1) @binding(1) var<uniform> work_args:SssrIndirectWork;
@group(1) @binding(2) var<storage,read_write> raw_and_aux:array<vec2u>;
@group(1) @binding(3) var<storage,read> original_queue:array<vec2u>;
@group(1) @binding(4) var<storage,read_write> ray_miss_buf:array<vec2u>;
@group(1) @binding(5) var<storage,read_write> secondary_base:array<u32>;
@group(1) @binding(6) var<storage,read_write> counts:array<atomic<u32>>;
@group(1) @binding(7) var<storage,read> current_exposure:array<f32>;
@group(1) @binding(8) var gbuf_rt1:texture_2d<f32>;
@group(1) @binding(9) var gbuf_rt2:texture_2d<u32>;
@group(1) @binding(10) var final_depth:texture_depth_2d;
@group(1) @binding(11) var reflection_lobes:texture_2d<u32>;
@group(1) @binding(12) var refl_coarse_winner:texture_2d<u32>;
@group(1) @binding(13) var<storage,read> refl_coarse_ordinals:array<u32>;
@group(3) @binding(0) var<storage,read> refl_coarse_field:array<u32>;
@group(3) @binding(1) var<storage,read> refl_risk:array<u32>;
@group(3) @binding(2) var<storage,read> refl_coarse_support:array<u32>;
${giCurrentLightingFieldWgsl("refl_coarse_field")}

${air?`@group(2) @binding(0) var<uniform> broadEnv:PhysicalEnvironmentParameters;@group(2) @binding(1) var broadTrans:texture_2d<f32>;@group(2) @binding(2) var broadIrr:texture_2d<f32>;@group(2) @binding(3) var broadMulti:texture_2d<f32>;@group(2) @binding(4) var broadSampler:sampler;${fog?"@group(2) @binding(5) var<uniform> broadFog:FogParameters;":""}`:""}
${REFL_WRITE_OUTPUT_WGSL}
${giBroadUncertainRiskWgsl("refl_risk")}
fn refl_coarse_fallback(entry:vec2u){
 let dst=atomicAdd(&counts[1],1u);if dst<frame.capacity.w&&dst<arrayLength(&ray_miss_buf){ray_miss_buf[dst]=entry;}else{atomicAdd(&counts[396u],1u);}atomicAdd(&counts[408u],1u);
}
@compute @workgroup_size(64) fn main(@builtin(workgroup_id) group:vec3u,@builtin(num_workgroups) groups:vec3u,@builtin(local_invocation_index) lane:u32){
 let i=(group.y*groups.x+group.x)*64u+lane;if i>=work_args.reserved_args.w{return;}
 let exact=work_args.cwbvh_args.w;
 if i<exact{if i<arrayLength(&original_queue)&&i<arrayLength(&ray_miss_buf){ray_miss_buf[i]=original_queue[i];}return;}
 let co=i-exact;let cap=frame.capacity.w;let q=cap-1u-co;if q>=arrayLength(&original_queue){atomicAdd(&counts[396u],1u);atomicAdd(&counts[408u],1u);return;}
 let entry=original_queue[q];let ti=refl_entry_trace_idx(entry);let sub=refl_entry_sub(entry);let secondary=refl_entry_is_secondary(entry);
 let td=refl_trace_dims();let xy=vec2u(ti%td.x,ti/td.x);let px=refl_trace_to_full_pixel(xy,sub);
 let z=textureLoad(final_depth,vec2i(px),0);let rt2=textureLoad(gbuf_rt2,vec2i(px),0).xy;let gn=deferred_unpack_oct8((rt2.y>>8u)&65535u);
 let mapped=deferred_oct_decode(unpack2x16snorm(rt2.x));let r=deferred_decode_base_roughness(textureLoad(gbuf_rt1,vec2i(px),0).a);
 let l=refl_receiver_lobes(px,rt2.y,mapped,r*r,frame.physical.y>0.5,frame.settings.x);let alpha=refl_receiver_alpha(l,secondary);
 if secondary||alpha<0.04||!(z>0.0&&z<=1.0)||ti>=arrayLength(&raw_and_aux){refl_coarse_fallback(entry);return;}
 let rd=deferred_oct_decode(unpack2x16snorm(raw_and_aux[ti].x));if dot(rd,gn)<=0.0{refl_coarse_fallback(entry);return;}
 let view=sssr_unproject(vec3f(sssr_uv(vec2i(px)),z),frame.inv_projection);let world=(frame.inv_view*vec4f(view,1)).xyz;
 let bias=clamp(0.002+abs(view.z)*0.0004,0.002,0.025);let origin=world+gn*bias+rd*0.005;
 let pixelAngle=abs(frame.inv_projection[1][1])*(2.0/max(f32(frame.dimensions.y),1.0));let cone=length(vec2f(pixelAngle,0.5*alpha));
 let fineMax=clamp(0.25/max(cone,0.001),2.0,GI_WORLD_TRACE_FINE_RADIUS*3.0);
 let hit=gi_world_trace_coarse_qualified(origin,rd,512.0,fineMax);
 if hit.kind!=${GI_WORLD_TRACE_KIND.hit}u||u32(hit.reserved3+0.5)!=0u||!(hit.t>0.0&&hit.t<=512.0){refl_coarse_fallback(entry);return;}
 let n=gi_world_hit_facing_normal(hit,rd);let point=gi_world_hit_surface(hit,rd);let t=dot(point-world,rd);if !(t>0.0&&t<=512.0){refl_coarse_fallback(entry);return;}let endpoint=world+rd*t;let radius=cone*t;
 let uncertainty=select(0.5,0.1,hit.fine_level==1u);let lateral=length(point-endpoint);
 let winner=view_geometry_key_decode(textureLoad(refl_coarse_winner,vec2i(px),0).xy);
 var receiverOrdinal=0xffffffffu;if winner.valid&&winner.instance_slot<arrayLength(&refl_coarse_ordinals){receiverOrdinal=refl_coarse_ordinals[winner.instance_slot];}
 // Only the actual biased origin already outside the *same* conservative source
 // world AABB and travelling away can exempt its dilated risk footprint.
 if arrayLength(&refl_coarse_support)<4u||refl_coarse_support[3]!=gi_current_lighting_field_lease(){refl_coarse_fallback(entry);return;}
 let windPad=bitcast<f32>(refl_coarse_support[1]);if !(windPad>=0.0&&windPad<=16.0){refl_coarse_fallback(entry);return;}
 if windPad>0.0{receiverOrdinal=0xffffffffu;}
 if radius<uncertainty*0.5||!gi_broad_uncertain_clear_from_source(origin,endpoint,uncertainty+lateral+windPad,0u,gi_current_lighting_field_lease(),receiverOrdinal){refl_coarse_fallback(entry);return;}
 let donor=gi_current_lighting_field_spatial_outgoing(point,n,-rd,uncertainty,gi_current_lighting_field_lease());
 if !donor.valid${air?"||!donor.indirectMediumQualified":""}||!all(donor.rgb>=vec3f(0))||!all(donor.rgb<=vec3f(3.402823466e38)){refl_coarse_fallback(entry);return;}
 var outgoing=donor.rgb;
 ${air?`${fog?"let currentFog=broadFog;":"var currentFog:FogParameters;"}let media=gi_broad_medium_segment(world,endpoint,currentFog,broadEnv,broadTrans,broadIrr,broadMulti,broadSampler);if !media.valid{refl_coarse_fallback(entry);return;}outgoing=media.inscattering+media.transmittance*outgoing;`:""}

 atomicAdd(&counts[407u],1u);atomicAdd(&counts[400u],1u);
 refl_write_raw_output(false,ti,xy,sub,outgoing,1.0,t,false,true,0.0,0xffffffu,donor.identity.y,7u,current_exposure[0]);
}
`;}

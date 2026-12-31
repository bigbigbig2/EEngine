import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { VIEW_GEOMETRY_WGSL } from "../../gpu/ViewGeometryAbi.js";
import { OPAQUE_DEFERRED_FLAG_COAT } from "../deferred_surface_read.js";
import { FOG_ANALYTIC_HOISTED_WGSL, FOG_TYPES_AND_SAMPLING_WGSL } from "../fog.js";
import { fogOffAxisQualifiedWgsl } from "../atmosphere/height_fog.js";
import { SSSR_SURFACE_LOBES_WGSL } from "./refl_surface_lobes.js";
import {
  REFL_PRIMARY_META_WGSL,
  REFL_TRACE_DIAGNOSTICS,
  REFL_HITLIGHT_CHUNK_SIZE,
  REFL_SECONDARY_NOT_REQUESTED,
  REFL_SECONDARY_PENDING,
  REFL_SECONDARY_REQUEST_BITS,
  REFL_SECONDARY_REQUEST_MASK,
  REFL_SECONDARY_POOL_WGSL,
  SSSR_INDIRECT_LAYOUT_WGSL,
  SSSR_RECEIVER_LOBES_WGSL
} from "../../render/reflections/SssrAbi.js";
import {
  SSSR_FRAME_WGSL,
  SSSR_MATH_WGSL,
  REFL_INDEPENDENT_SAMPLE_WGSL,
  SSSR_VNDF_WGSL
} from "./refl_common.js";
import { REFL_CHUNK_AND_QUEUE_WGSL } from "./refl_hit_light.js";
import {
  GI_SURFACE_CACHE_CAPACITY,
  GI_SURFACE_CACHE_D0,
  GI_SURFACE_CACHE_GEOMETRY_WORDS,
  GI_SURFACE_CACHE_IDENTITY_WORDS,
  GI_SURFACE_CACHE_INDIRECT_WORDS,
  GI_SURFACE_CACHE_KEY_EMPTY,
  GI_SURFACE_CACHE_LOCAL_WORDS,
  GI_SURFACE_CACHE_S0,
  GI_SURFACE_CACHE_STATE
} from "../gi/gi_surface_cache.js";
import { GI_COARSE_SURFACE_ATLAS } from "../gi/gi_surface_attachment.js";
import { giWorldEnvironmentWgsl } from "../gi/gi_world_environment.js";
import { giCwbvh8RefractTraceCore8InlineWgsl } from "../gi/gi_cwbvh8.js";
import { giMissingLeafFeedbackWgsl } from "../gi/gi_missing_leaf_feedback.js";

export { SSSR_VNDF_WGSL };

const REFL_SHARC_READONLY_WGSL = (groupIdx: number, enabled: boolean): string =>
  enabled
    ? /* wgsl */ `
struct ReflSharcWorldUniform {
  sunDirection: vec4f,
  sunIrradiance: vec4f,
  referenceCamera: vec4f,
  solarAperture: vec4f,
}
@group(${groupIdx}) @binding(0) var<storage, read> refl_sharc_keys: array<u32>;
@group(${groupIdx}) @binding(1) var<storage, read> refl_sharc_life: array<u32>;
@group(${groupIdx}) @binding(2) var<storage, read> refl_sharc_geometry: array<u32>;
@group(${groupIdx}) @binding(3) var<storage, read> refl_sharc_indirect: array<u32>;
@group(${groupIdx}) @binding(4) var<storage, read> refl_sharc_sun: array<u32>;
@group(${groupIdx}) @binding(5) var<storage, read> refl_sharc_local: array<u32>;
@group(${groupIdx}) @binding(6) var<uniform> refl_sharc_world: ReflSharcWorldUniform;

const REFL_SHARC_CAP: u32 = ${GI_SURFACE_CACHE_CAPACITY}u;
const REFL_SHARC_ATLAS: u32 = ${GI_COARSE_SURFACE_ATLAS.slots}u;
const REFL_SHARC_PRECISE: u32 = ${GI_SURFACE_CACHE_CAPACITY - GI_COARSE_SURFACE_ATLAS.slots}u;

fn refl_sharc_mix32(v: u32) -> u32 {
  var x = v;
  x = x ^ (x >> 16u);
  x = x * 0x7feb352du;
  x = x ^ (x >> 15u);
  x = x * 0x846ca68bu;
  x = x ^ (x >> 16u);
  return x;
}

fn refl_sharc_combine(seed: u32, v: u32) -> u32 {
  return refl_sharc_mix32(seed ^ refl_sharc_mix32(v));
}

fn refl_sharc_axis(n: vec3f) -> u32 {
  let a = abs(n);
  if (a.x >= a.y && a.x >= a.z) {
    return select(1u, 0u, n.x >= 0.0);
  }
  if (a.y >= a.z) {
    return select(3u, 2u, n.y >= 0.0);
  }
  return select(5u, 4u, n.z >= 0.0);
}

fn refl_sharc_find_cell(cell: vec3i, axis: u32, lod: u32) -> i32 {
  var seed = refl_sharc_mix32(bitcast<u32>(cell.x));
  seed = refl_sharc_combine(seed, bitcast<u32>(cell.y));
  seed = refl_sharc_combine(seed, bitcast<u32>(cell.z));
  seed = refl_sharc_combine(seed, axis * 2654435761u);
  seed = refl_sharc_combine(seed, lod * 2246822519u);
  let rawCs = refl_sharc_mix32(seed ^ 0x9e3779b9u) | 1u;
  let checksum = select(rawCs, 3u, rawCs == 1u);
  let primary = seed % REFL_SHARC_PRECISE;
  let axisLodMeta = (axis & 7u) | ((lod & 7u) << 3u);
  let geomLen = arrayLength(&refl_sharc_geometry);
  for (var probe = 0u; probe < 2u; probe++) {
    let slot = REFL_SHARC_ATLAS + (primary + probe) % REFL_SHARC_PRECISE;
    let existing = refl_sharc_keys[slot];
    if (existing == ${GI_SURFACE_CACHE_KEY_EMPTY}u) {
      return -1;
    }
    if (existing == checksum) {
      let idBase = (REFL_SHARC_CAP + slot) * ${GI_SURFACE_CACHE_IDENTITY_WORDS}u;
      if (
        idBase + 3u < geomLen &&
        refl_sharc_geometry[idBase] == bitcast<u32>(cell.x) &&
        refl_sharc_geometry[idBase + 1u] == bitcast<u32>(cell.y) &&
        refl_sharc_geometry[idBase + 2u] == bitcast<u32>(cell.z) &&
        (refl_sharc_geometry[idBase + 3u] & 63u) == axisLodMeta
      ) {
        let state = (refl_sharc_life[slot] >> 16u) & 3u;
        return select(-1, i32(slot), state == ${GI_SURFACE_CACHE_STATE.ready}u);
      }
    }
  }
  return -1;
}

fn refl_sharc_find_at_lod(p: vec3f, axis: u32, lod: u32) -> i32 {
  let s = ${GI_SURFACE_CACHE_S0} * exp2(f32(lod));
  let posCell = p / s;
  let baseCell = vec3i(floor(posCell));
  let slot0 = refl_sharc_find_cell(baseCell, axis, lod);
  if (slot0 >= 0) {
    return slot0;
  }
  let nAxis = min(axis >> 1u, 2u);
  let posN = select(select(posCell.z, posCell.y, nAxis == 1u), posCell.x, nAxis == 0u);
  let n0 = i32(floor(posN));
  let fracN = posN - f32(n0);
  if (abs(fracN - 0.5) <= 0.25) {
    return -1;
  }
  let nAlt = n0 + select(1, -1, fracN < 0.5);
  let altCell = select(
    select(vec3i(baseCell.x, baseCell.y, nAlt), vec3i(baseCell.x, nAlt, baseCell.z), nAxis == 1u),
    vec3i(nAlt, baseCell.y, baseCell.z),
    nAxis == 0u
  );
  return refl_sharc_find_cell(altCell, axis, lod);
}

fn refl_shade_with_sharc(
  p: vec3f,
  n: vec3f,
  viewToEye: vec3f,
  diffAlbedo: vec3f,
  specF0: vec3f,
  hitRough: f32,
  coneAlpha: f32,
  ao: f32,
  emissive: vec3f
) -> vec3f {
  if (arrayLength(&refl_sharc_keys) < REFL_SHARC_CAP) {
    return emissive + diffAlbedo * (0.318309886 * ao) * max(gi_environment(p, n), vec3f(0.0));
  }
  let dist = length(p - refl_sharc_world.referenceCamera.xyz);
  let baseLod = u32(clamp(floor(log2(max(dist, ${GI_SURFACE_CACHE_D0}) / ${GI_SURFACE_CACHE_D0})), 0.0, 4.0));
  let axis = refl_sharc_axis(n);
  var slot = refl_sharc_find_at_lod(p, axis, baseLod);
  if (slot < 0 && baseLod < 4u) {
    let s1 = ${GI_SURFACE_CACHE_S0} * exp2(f32(baseLod + 1u));
    slot = refl_sharc_find_cell(vec3i(floor(p / s1)), axis, baseLod + 1u);
  }
  var eInd = vec3f(0.0);
  var eLoc = vec3f(0.0);
  var sunV = 0.0;
  if (slot >= 0) {
    let idx = u32(slot);
    let iBase = idx * ${GI_SURFACE_CACHE_INDIRECT_WORDS}u;
    eInd = max(vec3f(unpack2x16float(refl_sharc_indirect[iBase]), unpack2x16float(refl_sharc_indirect[iBase + 1u]).x), vec3f(0.0));
    let lBase = idx * ${GI_SURFACE_CACHE_LOCAL_WORDS}u;
    eLoc = max(vec3f(unpack2x16float(refl_sharc_local[lBase]), unpack2x16float(refl_sharc_local[lBase + 1u]).x), vec3f(0.0));
    sunV = clamp(unpack2x16float(refl_sharc_sun[idx] & 0xffffu).x, 0.0, 1.0);
  } else {
    eInd = max(gi_environment(p, n), vec3f(0.0)) * 0.35;
  }
  let sunDir = refl_sharc_world.sunDirection.xyz;
  let sunIrr = refl_sharc_world.sunIrradiance.xyz;
  let ndotl = max(dot(n, sunDir), 0.0);
  let eSun = sunIrr * (sunV * ndotl);
  var specSun = vec3f(0.0);
  if (sunV > 1.0e-3 && ndotl > 1.0e-3) {
    let hRaw = sunDir + viewToEye;
    let hLen2 = dot(hRaw, hRaw);
    let ndotv = clamp(dot(n, viewToEye), 0.001, 1.0);
    if (hLen2 > 1.0e-8) {
      let h = hRaw * inverseSqrt(hLen2);
      let noH = clamp(dot(n, h), 0.0, 1.0);
      let voH = clamp(dot(viewToEye, h), 0.0, 1.0);
      let rConv = clamp(sqrt(hitRough * hitRough + 0.5 * coneAlpha + 0.0064), 0.06, 1.0);
      let a = rConv * rConv;
      let a2 = a * a;
      let denom = noH * noH * (a2 - 1.0) + 1.0;
      let dTerm = a2 / (3.14159265359 * denom * denom);
      let lv = ndotl * sqrt(ndotv * ndotv * (1.0 - a2) + a2);
      let ll = ndotv * sqrt(ndotl * ndotl * (1.0 - a2) + a2);
      let vTerm = 0.5 / max(lv + ll, 1.0e-4);
      let om = 1.0 - voH;
      let om2 = om * om;
      let fSun = specF0 + (vec3f(1.0) - specF0) * (om2 * om2 * om);
      specSun = min(eSun * (dTerm * vTerm) * fSun, vec3f(28.0));
    }
  }
  let invPi = 0.31830988618;
  let ndotv = clamp(dot(n, viewToEye), 0.0, 1.0);
  let omv = 1.0 - ndotv;
  let fEnv = specF0 + (max(vec3f(1.0 - hitRough), specF0) - specF0) * (omv * omv * omv * omv * omv);
  let diffRad = (diffAlbedo * invPi) * (eSun + eLoc + eInd * ao);
  let specBounce = fEnv * (eInd * invPi * ao);
  return max(emissive + diffRad + specSun + specBounce, vec3f(0.0));
}
`
    : /* wgsl */ `
fn refl_shade_with_sharc(
  p: vec3f,
  n: vec3f,
  _viewToEye: vec3f,
  diffAlbedo: vec3f,
  specF0: vec3f,
  _hitRough: f32,
  _coneAlpha: f32,
  ao: f32,
  emissive: vec3f
) -> vec3f {
  let amb = max(gi_environment(p, n), vec3f(0.0)) * (0.318309886 * ao);
  return max(emissive + (diffAlbedo + specF0 * 0.25) * amb, vec3f(0.0));
}
`;

const REFL_SEGMENT_MEDIA_WGSL = (
  air: boolean,
  fog: boolean,
  rgbExtinction = false,
  directionalIncident = false,
  analyticFog = false
): string => {
  const useAnalyticFog = fog && air && analyticFog && !rgbExtinction && !directionalIncident;
  return /* wgsl */ `
${useAnalyticFog ? "var<workgroup> wg_rfog_lit: FogHoistedLighting;" : ""}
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
      useAnalyticFog
        ? `if ((frame.work.w & 1u) != 0u && fog_is_enabled(fog_params)) {
      let fog_dir = (hit_world - world_origin) / max(distance, 1e-6);
      let fog_opt = fog_eval_analytic_hoisted(
        world_origin,
        fog_dir,
        0.0,
        distance,
        false,
        fog_params,
        atmosphere,
        wg_rfog_lit
      );
      seg_inscatter = fog_opt.inscattering + fog_opt.transmittance * seg_inscatter;
      seg_trans *= fog_opt.transmittance;
    }`
        : fog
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
  ${
    useAnalyticFog
      ? `
  if ((frame.work.w & 1u) != 0u && fog_is_enabled(fog_params)) {
    let fog_opt = fog_eval_analytic_hoisted(
      origin,
      direction,
      0.0,
      1.0e20,
      false,
      fog_params,
      atmosphere,
      wg_rfog_lit
    );
    return vec4f(max(fog_opt.inscattering + fog_opt.transmittance * rad, vec3f(0.0)), 1.0);
  }`
      : fog && air
        ? `
  if (frame.work.w&1u)!=0u&&fog_is_enabled(fog_params) {
    let q=fog_evaluate_escape_qualified(origin,direction,fog_params,atmosphere,transmittance,sky_irradiance_lut,atmosphere_sampler);
    return vec4f(max(q.optical.inscattering+q.optical.transmittance*rad,vec3f(0.0)),f32(q.valid));
  }`
        : ""
  }
  return vec4f(rad,1.0);
}
`;
};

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
  let has_lobes_tex = (frame.state.y & 2u) != 0u;
  var lobes_xy = vec2u(0u);
  if (has_lobes_tex) {
    lobes_xy = sssr_load_lobes(pixel);
  }
  let base_n = sssr_decode_independent_lobe(lobes_xy, mapped_n).normal;
  if (has_coat_flag) {
    var coat: SssrCoatLobe;
    if (deferred_is_water_coat(rt2.y)) {
      let water = deferred_decode_water_coat(rt2.y);
      coat = SssrCoatLobe(mapped_n, water.y, water.x, false);
    } else {
      coat = sssr_unpack_coat(lobes_xy, mapped_n);
    }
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

  let tile_hold_phase = ((frame.state.x >> 2u) ^ frame.state.x) & 3u;
  let static_hold_skip =
    in_bounds &&
    chosen.eligible &&
    !chosen.dual_sharp &&
    (frame.state.y & 1u) != 0u &&
    frame.state.z != 0u &&
    frame.state.w == 0u &&
    (((group.x & 1u) | ((group.y & 1u) << 1u)) != tile_hold_phase);
  let classify_checker_skip =
    (frame.state.y & 1u) == 0u &&
    in_bounds &&
    chosen.eligible &&
    !chosen.dual_sharp &&
    frame.state.z != 0u &&
    frame.state.w == 0u &&
    frame.settings.x <= 0.095 &&
    chosen.alpha >= 0.0064 &&
    (((trace_xy.x ^ trace_xy.y ^ frame.state.x) & 1u) != 0u);
  if (static_hold_skip) {
    raw_and_aux[trace_idx] = vec2u(REFL_RADIANCE_INVALID, (chosen_sub & 3u) | (1u << 18u));
  } else if (classify_checker_skip) {
    raw_and_aux[trace_idx] = vec2u(REFL_RADIANCE_INVALID, 0u);
  }
  if (in_bounds && chosen.eligible && !static_hold_skip && !classify_checker_skip) {
    let view_normal = sssr_normalize((frame.view * vec4f(chosen.normal, 0.0)).xyz);
    let bn_p = chosen_pixel & vec2u(127u);
    let bn_idx = bn_p.y * 128u + bn_p.x;
    let rnd = refl_blue_noise_from_word(noise_tables[bn_idx >> 1u], bn_idx, frame.state.x);
    var reflected_view: vec3f;
    var used_aniso = false;
    var sample_valid = true;
    let has_lobes_tex = (frame.state.y & 2u) != 0u;
    if (chosen.lobe == 0u && has_lobes_tex) {
      let lobes_xy = sssr_load_lobes(chosen_pixel);
      let kind = sssr_decode_independent_lobe(lobes_xy, chosen.normal).kind;
      if (kind == 1u || kind == 2u) {
        let q = refl_independent_sample(kind, sssr_normalize(view_origin), view_normal, chosen.alpha, chosen_pixel, frame.state.x);
        reflected_view = q.xyz;
        sample_valid = q.w > 0.0;
        used_aniso = true;
      } else {
        let aniso_strength = unpack4x8unorm(lobes_xy.y).z;
        if (aniso_strength > 1.0e-3) {
          let tangent = deferred_unpack_oct8(lobes_xy.y & 0xffffu);
          let len2 = dot(tangent, tangent);
          let aniso_t = select(vec3f(0.0), tangent * inverseSqrt(max(len2, 1.0e-12)), len2 > 1.0e-8);
          let view_t = sssr_normalize((frame.view * vec4f(aniso_t, 0.0)).xyz);
          reflected_view = sssr_reflection_aniso(sssr_normalize(view_origin), view_normal, view_t, chosen.alpha, aniso_strength, rnd);
          used_aniso = true;
        }
      }
    }
    if (!used_aniso) {
      reflected_view = sssr_reflection(sssr_normalize(view_origin), view_normal, chosen.alpha, rnd);
    }
    if(sample_valid){
    let world_dir = sssr_normalize((frame.inv_view * vec4f(reflected_view, 0.0)).xyz);
    let bin = refl_64_bin_key_spatial(world_dir, trace_xy, tdims);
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
      let sec_bin = refl_64_bin_key_spatial(base_wd, trace_xy, tdims);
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
export function reflTraceHizGeomWgsl(
  air = false,
  fog = false,
  rgbExtinction = false,
  directionalIncident = false,
  hasSharc = false,
  analyticFog = false
): string {
  const useAnalyticFog = fog && air && analyticFog && !rgbExtinction && !directionalIncident;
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
${fog && air ? FOG_TYPES_AND_SAMPLING_WGSL + (useAnalyticFog ? FOG_ANALYTIC_HOISTED_WGSL : fogOffAxisQualifiedWgsl(rgbExtinction, directionalIncident)) : ""}
${REFL_SHARC_READONLY_WGSL(1, hasSharc)}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(2) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(3) var final_depth: texture_depth_2d;
@group(0) @binding(4) var depth_hierarchy: texture_2d<f32>;
@group(0) @binding(5) var work_identity: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(7) var reflection_lobes: texture_2d<u32>;
@group(0) @binding(8) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(9) var prev_hdr: texture_2d<f32>;
@group(0) @binding(10) var gbuf_rt0: texture_2d<f32>;
@group(0) @binding(11) var prev_depth: texture_depth_2d;
@group(0) @binding(12) var<storage, read> ray_miss_buf: array<vec2u>;
@group(0) @binding(13) var<storage, read> previous_exposure: array<f32>;

${air ? `@group(2) @binding(6) var air_aerial_lut: texture_3d<f32>;` : ""}
${
  fog && air
    ? `
@group(2) @binding(9) var<uniform> fog_params: FogParameters;
${useAnalyticFog ? "" : "@group(2) @binding(10) var fog_scatter_3d: texture_3d<f32>;"}
${rgbExtinction ? "@group(2) @binding(12) var fog_extinction_3d: texture_3d<f32>;" : ""}
${directionalIncident ? "@group(2) @binding(13) var<storage, read> fog_incident: array<u32>;" : ""}
@group(2) @binding(11) var sky_irradiance_lut: texture_2d<f32>;
`
    : ""
}

@group(3) @binding(0) var<storage, read_write> raw_and_aux: array<vec2u>;
@group(3) @binding(1) var<storage, read_write> hit_work_unsorted: array<vec2u>;
@group(3) @binding(2) var<storage, read_write> counts: array<atomic<u32>>;
@group(3) @binding(3) var<storage, read_write> secondary_base: array<u32>;

${REFL_SEGMENT_MEDIA_WGSL(air, fog && air, rgbExtinction, directionalIncident, useAnalyticFog)}
${REFL_WRITE_OUTPUT_WGSL}

var<workgroup> wg_miss_hist: array<atomic<u32>, 64>;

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
  let max_steps = select(frame.capacity.z, min(frame.capacity.z, 36u), is_rough);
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
    clamp(abs(ray_hit.z) * 0.022, 0.04, 0.22),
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
  ${
    useAnalyticFog
      ? `if (lane == 0u) {
    let cam_wg = (frame.inv_view * vec4f(0.0, 0.0, 0.0, 1.0)).xyz;
    wg_rfog_lit = fog_hoist_workgroup_irradiance(
      cam_wg,
      fog_params,
      atmosphere,
      transmittance,
      sky_irradiance_lut,
      atmosphere_sampler
    );
  }`
      : ""
  }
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

    let world_flags = u32(frame.physical.w + 0.5);
    let has_cwbvh8 = (world_flags & 2u) != 0u;
    var hit = SssrHit(origin, 0u, 0u);
    var confidence = 0.0;
    var distance = -1.0;
    if (!(has_cwbvh8 && reflected_view.z > 0.65)) {
      var ray_step_v = 1.0;
      let min_z_end = min(view_origin.z * 0.5, -0.05);
      if (view_origin.z + reflected_view.z > min_z_end && reflected_view.z > 1e-4) {
        ray_step_v = max((min_z_end - view_origin.z) / reflected_view.z, 1e-3);
      }
      let ray_dir_ss = sssr_project(view_origin + reflected_view * ray_step_v, frame.projection) - origin;
      hit = sssr_march(origin, ray_dir_ss, chosen_alpha);
      confidence = sssr_validate(hit, uv, world_dir);
      distance = sssr_endpoint_length(hit, view_origin);
      if (distance < 0.0) {
        confidence = 0.0;
      }
    }

    let hit_px = vec2i(sssr_clamp(vec2i(hit.position.xy * vec2f(frame.dimensions.xy))));
    let exp_cur = current_exposure[0];

    var shaded_inline = false;
    var rad709 = vec3f(0.0);
    var out_conf = 0.0;
    var out_dist = -1.0;
    var out_sky = false;
    var out_sky_frac = 0.0;
    var out_ord = 0xffffffu;

    if (confidence >= 0.30 && distance > 0.0) {
      let hit_z = textureLoad(final_depth, hit_px, 0);
      let huv = sssr_uv(hit_px);
      let hit_rt2 = textureLoad(gbuf_rt2, hit_px, 0).xy;
      if (hit_z > 0.0 && hit_z <= 1.0 && deferred_is_valid_pixel(hit_rt2.y, frame.dimensions.w)) {
        let hp = frame.inv_view_projection * vec4f(huv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), hit_z, 1.0);
        let p_hit = hp.xyz / max(hp.w, 1.0e-6);
        var lit709 = vec3f(0.0);
        var used_prev_hdr = false;
        let has_fog_flag = (frame.work.w & 1u) != 0u;
        let prev_hdr_dims = textureDimensions(prev_hdr);
        if (frame.state.z != 0u && prev_hdr_dims.x > 1u && (!has_fog_flag${fog && air ? " || fog_is_enabled(fog_params)" : ""})) {
          let prev_exp = previous_exposure[0];
          if (prev_exp > 1.0e-6) {
            let pclip = frame.previous_view_projection * vec4f(p_hit, 1.0);
            if (pclip.w > 1.0e-4) {
              let pndc = pclip.xy / pclip.w;
              let puv = pndc * vec2f(0.5, -0.5) + vec2f(0.5);
              let prz = pclip.z / pclip.w;
              if (all(puv >= vec2f(0.002)) && all(puv <= vec2f(0.998)) && prz > 0.0 && prz <= 1.0) {
                let pd_dims = textureDimensions(prev_depth);
                let pd_px = clamp(vec2i(puv * vec2f(pd_dims)), vec2i(0), vec2i(pd_dims) - vec2i(1));
                let pd = textureLoad(prev_depth, pd_px, 0);
                if (pd > 0.0 && pd <= 1.0 && abs(pd - prz) <= max(pd * 0.025, 4.0e-5)) {
                  let ph_px = clamp(vec2i(puv * vec2f(prev_hdr_dims)), vec2i(0), vec2i(prev_hdr_dims) - vec2i(1));
                  let prev_rgb2020 = textureLoad(prev_hdr, ph_px, 0).rgb;
                  var cand709 = sssr_to709(prev_rgb2020 / prev_exp);
                  var fog_unwound = !has_fog_flag;
                  ${
                    useAnalyticFog
                      ? `if (has_fog_flag && fog_is_enabled(fog_params)) {
                    let cam_w = (frame.inv_view * vec4f(0.0, 0.0, 0.0, 1.0)).xyz;
                    let cam_hit_dist = length(p_hit - cam_w);
                    if (atmosphere.aerial_disabled != 0u || cam_hit_dist < 12.0) {
                      let cam_fog_opt = fog_eval_analytic_hoisted(
                        cam_w,
                        (p_hit - cam_w) / max(cam_hit_dist, 1e-6),
                        0.0,
                        cam_hit_dist,
                        false,
                        fog_params,
                        atmosphere,
                        wg_rfog_lit
                      );
                      let min_t = min(cam_fog_opt.transmittance.r, min(cam_fog_opt.transmittance.g, cam_fog_opt.transmittance.b));
                      if (min_t > 0.25) {
                        cand709 = max((cand709 - cam_fog_opt.inscattering) / cam_fog_opt.transmittance, vec3f(0.0));
                        fog_unwound = true;
                      }
                    }
                  }`
                      : fog && air
                        ? `if (has_fog_flag && fog_is_enabled(fog_params)) {
                    let cam_w = (frame.inv_view * vec4f(0.0, 0.0, 0.0, 1.0)).xyz;
                    let cam_hit_dist = length(p_hit - cam_w);
                    if (atmosphere.aerial_disabled != 0u || cam_hit_dist < 12.0) {
                      let cam_fog = fog_evaluate_off_axis_qualified(
                        cam_w,
                        p_hit,
                        frame.view_projection,
                        fog_params,
                        atmosphere,
                        fog_scatter_3d,${rgbExtinction ? "fog_extinction_3d," : ""}
                        transmittance,
                        sky_irradiance_lut,
                        ${directionalIncident ? "sky_view," : ""}
                        atmosphere_sampler
                      );
                      let min_t = min(cam_fog.optical.transmittance.r, min(cam_fog.optical.transmittance.g, cam_fog.optical.transmittance.b));
                      if (cam_fog.valid && min_t > 0.25) {
                        cand709 = max((cand709 - cam_fog.optical.inscattering) / cam_fog.optical.transmittance, vec3f(0.0));
                        fog_unwound = true;
                      }
                    }
                  }`
                        : ""
                  }
                  if (fog_unwound && sssr_finite3(cand709)) {
                    lit709 = clamp(cand709, vec3f(0.0), vec3f(256.0));
                    used_prev_hdr = true;
                  }
                }
              }
            }
          }
        }
        if (!used_prev_hdr) {
          let hit_n = deferred_oct_decode(unpack2x16snorm(hit_rt2.x));
          let d0 = textureLoad(gbuf_rt0, hit_px, 0);
          let s1 = textureLoad(gbuf_rt1, hit_px, 0);
          let base_col = d0.rgb * d0.rgb;
          let hit_f0 = s1.rgb * s1.rgb;
          let hit_rough = deferred_decode_base_roughness(s1.a);
          let is_metal = max(hit_f0.r, max(hit_f0.g, hit_f0.b)) > 0.12;
          let diff_albedo = select(base_col, base_col * 0.12, is_metal);
          lit709 = refl_shade_with_sharc(
            p_hit,
            hit_n,
            -world_dir,
            diff_albedo,
            hit_f0,
            hit_rough,
            chosen_alpha,
            d0.a,
            vec3f(0.0)
          );
        }
        let med = refl_apply_media(world_origin, p_hit, hit.position.xy, distance, lit709);
        if (med.w > 0.5) {
          rad709 = med.rgb;
          out_conf = confidence;
          out_dist = distance;
          shaded_inline = true;
          let raw_id = textureLoad(work_identity, hit_px, 0).x;
          if (!is_secondary && raw_id >= 1u && raw_id <= 0xffffffu) {
            out_ord = raw_id - 1u;
          }
        }
      }
    }

    if (!shaded_inline) {
      // Lumen Reflections 3-tier roughness routing:
      // - Tier 1 (r < 0.14, alpha < 0.0196): 100% off-screen Core8 CWBVH-8 + SHaRC world trace.
      // - Tier 2 (0.14 <= r < 0.30, 0.0196 <= alpha < 0.09): 50% rotating checkerboard Core8 world trace
      //   converged via temporal accumulation + A-Trous spatial polish.
      // - Tier 3 (r >= 0.30, alpha >= 0.09): 0 world reflection rays (evaluated directly from SRC-GI octFiltered).
      let checker_skip = chosen_alpha >= 0.0196 && (((trace_xy.x ^ trace_xy.y ^ frame.state.x) & 1u) != 0u);
      let delegate_to_gi_oct = ${hasSharc ? "true" : "false"} && !is_secondary && (chosen_alpha >= 0.09 || checker_skip);
      if (delegate_to_gi_oct) {
        rad709 = vec3f(0.0);
        out_conf = 0.0;
        out_dist = -1.0;
        shaded_inline = true;
      } else {
        let cap = frame.capacity.w;
        var queued_world = false;
        if (has_cwbvh8) {
          let slot = atomicAdd(&counts[1], 1u);
          if (slot < cap && slot < arrayLength(&hit_work_unsorted)) {
            hit_work_unsorted[slot] = entry;
            atomicAdd(&wg_miss_hist[bin64], 1u);
            queued_world = true;
          }
        }
        if (!queued_world) {
          let sky709 = max(gi_environment(world_origin, world_dir), vec3f(0.0));
          let med_sky = refl_apply_escape_media(world_origin, world_dir, sky709);
          rad709 = med_sky.rgb;
          out_conf = 1.0;
          out_dist = 512.0;
          out_sky = true;
          out_sky_frac = 1.0;
          shaded_inline = true;
        }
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
        out_ord,
        2u,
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

/**
 * Scope 392A (`Refl/WorldTraceCore8`):
 * Pure low-VGPR (~50 VGPR) 64-bin coherent CWBVH-8 trace for off-screen specular misses.
 * Outputs 16 B (`vec4u`: hitT, instOrd|sentinel, oct16(n_hit), matSlot) to `world_hits_out`
 * with ZERO SHaRC / Atmosphere / Fog / Exposure register pressure.
 */
export function reflWorldTraceCore8Wgsl(
  withWpo = false,
  partial = false
): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}
${giMissingLeafFeedbackWgsl(giCwbvh8RefractTraceCore8InlineWgsl(64, 1, 8, false, withWpo, false, false, 1, false, 2.2, true, true, 1.5), partial)}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<storage, read> ray_miss_buf: array<vec2u>;
@group(0) @binding(3) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(4) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(5) var final_depth: texture_depth_2d;
@group(0) @binding(6) var reflection_lobes: texture_2d<u32>;
@group(0) @binding(7) var<storage, read> raw_and_aux: array<vec2u>;
@group(0) @binding(8) var<storage, read> secondary_base: array<u32>;
@group(0) @binding(9) var<storage, read_write> world_hits_out: array<vec4u>;

fn refl_oct_encode_u32(n_in: vec3f) -> u32 {
  let n = normalize(n_in);
  let l1 = abs(n.x) + abs(n.y) + abs(n.z);
  var p = n.xy / max(l1, 1.0e-8);
  if (n.z < 0.0) {
    p = (vec2f(1.0) - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  }
  return pack2x16snorm(clamp(p, vec2f(-1.0), vec2f(1.0)));
}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let i = (group.y * groups.x + group.x) * 64u + lane;
  let miss_cnt = min(work_args.cwbvh_args.w, frame.capacity.w);
  if (i >= miss_cnt || i >= arrayLength(&ray_miss_buf) || i >= arrayLength(&world_hits_out)) {
    return;
  }
  let entry = ray_miss_buf[i];
  let trace_idx = refl_entry_trace_idx(entry);
  let sub = refl_entry_sub(entry);
  let is_secondary = refl_entry_is_secondary(entry);
  let tdims = refl_trace_dims();
  let trace_xy = vec2u(trace_idx % tdims.x, trace_idx / tdims.x);
  let chosen_pixel = refl_trace_to_full_pixel(trace_xy, sub);
  let chosen_z = textureLoad(final_depth, vec2i(chosen_pixel), 0);
  if (!(chosen_z > 0.0 && chosen_z <= 1.0)) {
    world_hits_out[i] = vec4u(0u, 0xfffffffdu, 0u, 0u);
    return;
  }
  var ray_o = vec3f(0.0);
  var world_dir = vec3f(0.0, 1.0, 0.0);
  var chosen_alpha = 0.0;
  {
    let uv = sssr_uv(vec2i(chosen_pixel));
    let view_origin = sssr_unproject(vec3f(uv, chosen_z), frame.inv_projection);
    let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
    let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
    let geom_normal = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
    let base_r = deferred_decode_base_roughness(textureLoad(gbuf_rt1, vec2i(chosen_pixel), 0).a);
    let has_coat_flag = (frame.physical.y > 0.5) && ((rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u);
    if (has_coat_flag || is_secondary) {
      let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
      let lobes = refl_receiver_lobes(chosen_pixel, rt2.y, mapped_normal, base_r * base_r, frame.physical.y > 0.5, frame.settings.x);
      chosen_alpha = refl_receiver_alpha(lobes, is_secondary);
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
          let chosen_normal = refl_receiver_normal(lobes, true);
          let base_vn = sssr_normalize((frame.view * vec4f(chosen_normal, 0.0)).xyz);
          let rv = reflect(sssr_normalize(view_origin), base_vn);
          world_dir = sssr_normalize((frame.inv_view * vec4f(rv, 0.0)).xyz);
        }
      }
    } else {
      chosen_alpha = base_r * base_r;
      world_dir = deferred_oct_decode(unpack2x16snorm(raw_and_aux[trace_idx].x));
    }
    let view_depth = max(-view_origin.z, 0.1);
    ray_o = world_origin + geom_normal * max(0.004, view_depth * 0.0012);
  }
  // Physically-grounded GGX ray-cone cluster LOD: preserve exact triangles out to 2.2 m on sharp mirrors
  // (r <= 0.05), smoothly transitioning to cluster/instance proxy LOD for wide glossy cones (r >= 0.18).
  let gloss_t = smoothstep(0.0025, 0.0324, chosen_alpha);
  rfr_cone_lod_min_t = mix(2.2, 0.40, gloss_t);
  rfr_cone_lod_inst_ratio = mix(0.42, 0.68, gloss_t);
  rfr_cone_lod_leaf_ratio = mix(0.45, 0.72, gloss_t);
  let compact_hit = rfr_trace_compact(ray_o, world_dir, 0.004, 1.0e30, 3u, 0xffffffffu, false, false, false, lane);
  let alpha_f16 = pack2x16float(vec2f(chosen_alpha, 0.0)) & 0xffffu;
  if (compact_hit.y < 0xfffffffeu) {
    let need_smooth = chosen_alpha < 0.0036 && bitcast<f32>(compact_hit.x) < 2.5;
    let hit = rfr_decode_compact_hit_fast(compact_hit, world_dir, need_smooth);
    let n_hit = select(hit.worldNormal, -hit.worldNormal, dot(hit.worldNormal, world_dir) > 0.0);
    let mat_slot = shi_inst_mat_slot(compact_hit.y);
    world_hits_out[i] = vec4u(
      bitcast<u32>(hit.hitT),
      compact_hit.y,
      refl_oct_encode_u32(n_hit),
      (mat_slot & 0xffffu) | (alpha_f16 << 16u)
    );
  } else {
    world_hits_out[i] = vec4u(0u, compact_hit.y, 0u, alpha_f16 << 16u);
  }
}
`;
}

/**
 * Scope 392B (`Refl/WorldShadeCore8`):
 * Pure SHaRC 2.0 + sky/fog shade for `Refl/WorldTraceCore8` hits (~42 VGPRs, ZERO CWBVH-8).
 */
export function reflWorldShadeCore8Wgsl(
  air = false,
  fog = false,
  rgbExtinction = false,
  directionalIncident = false,
  hasSharc = false,
  analyticFog = false
): string {
  const useAnalyticFog = fog && air && analyticFog && !rgbExtinction && !directionalIncident;
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}
${giWorldEnvironmentWgsl(air)}
${fog && air ? FOG_TYPES_AND_SAMPLING_WGSL + (useAnalyticFog ? FOG_ANALYTIC_HOISTED_WGSL : fogOffAxisQualifiedWgsl(rgbExtinction, directionalIncident)) : ""}
${REFL_SHARC_READONLY_WGSL(3, hasSharc)}

struct ReflShadowOptics {
  sigmaAIor: vec4f,
  optMeta: vec4u,
  surfaceMeta: vec4u,
}

struct ReflCore8MetaConfig {
  limits: vec4u,
  offsets0: vec4u,
  offsets1: vec4u,
  counts: vec4u,
}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(3) var<storage, read> ray_miss_buf: array<vec2u>;
@group(0) @binding(4) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(5) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(6) var final_depth: texture_depth_2d;
@group(0) @binding(7) var reflection_lobes: texture_2d<u32>;
@group(0) @binding(8) var<storage, read_write> raw_and_aux: array<vec2u>;
@group(0) @binding(9) var<storage, read_write> secondary_base: array<u32>;
@group(0) @binding(10) var<storage, read> world_hits_in: array<vec4u>;

@group(1) @binding(1) var<storage, read> shi_core_meta: array<u32>;
@group(1) @binding(2) var<uniform> shi_core_cfg: ReflCore8MetaConfig;

${air ? "@group(2) @binding(6) var air_aerial_lut: texture_3d<f32>;" : ""}
${
  fog && air
    ? `
@group(2) @binding(9) var<uniform> fog_params: FogParameters;
${useAnalyticFog ? "" : "@group(2) @binding(10) var fog_scatter_3d: texture_3d<f32>;"}
@group(2) @binding(11) var sky_irradiance_lut: texture_2d<f32>;
${rgbExtinction ? "@group(2) @binding(12) var fog_extinction_3d: texture_3d<f32>;" : ""}
${directionalIncident ? "@group(2) @binding(13) var<storage, read> fog_incident: array<u32>;" : ""}
`
    : ""
}

${REFL_SEGMENT_MEDIA_WGSL(air, fog && air, rgbExtinction, directionalIncident, useAnalyticFog)}
${REFL_WRITE_OUTPUT_WGSL}

fn refl_shade_load_optics(slot: u32) -> ReflShadowOptics {
  let b = shi_core_cfg.offsets1.x + slot * 12u;
  return ReflShadowOptics(
    vec4f(0.0),
    vec4u(0u),
    vec4u(
      shi_core_meta[b + 8u],
      shi_core_meta[b + 9u],
      shi_core_meta[b + 10u],
      shi_core_meta[b + 11u]
    )
  );
}

fn refl_unpack_rgb9e5_emissive(v: u32) -> vec3f {
  let rm = f32(v & 0x1ffu);
  let gm = f32((v >> 9u) & 0x1ffu);
  let bm = f32((v >> 18u) & 0x1ffu);
  let expVal = i32((v >> 27u) & 0x1fu) - 24;
  return vec3f(rm, gm, bm) * exp2(f32(expVal));
}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  ${
    useAnalyticFog
      ? `if (lane == 0u) {
    let cam_wg = (frame.inv_view * vec4f(0.0, 0.0, 0.0, 1.0)).xyz;
    wg_rfog_lit = fog_hoist_workgroup_irradiance(
      cam_wg,
      fog_params,
      atmosphere,
      transmittance,
      sky_irradiance_lut,
      atmosphere_sampler
    );
  }
  workgroupBarrier();`
      : ""
  }
  let i = (group.y * groups.x + group.x) * 64u + lane;
  let miss_cnt = min(work_args.cwbvh_args.w, frame.capacity.w);
  if (i >= miss_cnt || i >= arrayLength(&ray_miss_buf) || i >= arrayLength(&world_hits_in)) {
    return;
  }
  let entry = ray_miss_buf[i];
  let trace_idx = refl_entry_trace_idx(entry);
  let sub = refl_entry_sub(entry);
  let is_secondary = refl_entry_is_secondary(entry);
  let tdims = refl_trace_dims();
  let trace_xy = vec2u(trace_idx % tdims.x, trace_idx / tdims.x);
  let exp_cur = current_exposure[0];
  let wh = world_hits_in[i];
  if (wh.y == 0xfffffffdu) {
    refl_write_raw_output(is_secondary, trace_idx, trace_xy, sub, vec3f(0.0), 0.0, -1.0, false, false, 0.0, 0xffffffu, 0xffffffu, 3u, exp_cur);
    return;
  }
  let chosen_pixel = refl_trace_to_full_pixel(trace_xy, sub);
  let chosen_z = textureLoad(final_depth, vec2i(chosen_pixel), 0);
  let chosen_alpha = unpack2x16float(wh.w >> 16u).x;
  var world_origin = vec3f(0.0);
  var ray_o = vec3f(0.0);
  var world_dir = vec3f(0.0, 1.0, 0.0);
  {
    let uv = sssr_uv(vec2i(chosen_pixel));
    let view_origin = sssr_unproject(vec3f(uv, chosen_z), frame.inv_projection);
    world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
    ray_o = world_origin;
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
        let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
        let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
        let base_r = deferred_decode_base_roughness(textureLoad(gbuf_rt1, vec2i(chosen_pixel), 0).a);
        let lobes = refl_receiver_lobes(chosen_pixel, rt2.y, mapped_normal, base_r * base_r, frame.physical.y > 0.5, frame.settings.x);
        let chosen_normal = refl_receiver_normal(lobes, true);
        let base_vn = sssr_normalize((frame.view * vec4f(chosen_normal, 0.0)).xyz);
        let rv = reflect(sssr_normalize(view_origin), base_vn);
        world_dir = sssr_normalize((frame.inv_view * vec4f(rv, 0.0)).xyz);
      }
    }
  }

  var rad709 = vec3f(0.0);
  var out_conf = 1.0;
  var out_dist = 512.0;
  var out_sky = false;
  var out_sky_frac = 0.0;
  var out_ord = 0xffffffu;

  if (wh.y < 0xfffffffeu) {
    let hit_t = bitcast<f32>(wh.x);
    let p_hit = ray_o + world_dir * hit_t;
    let n_hit = deferred_oct_decode(unpack2x16snorm(wh.z));
    let mat_slot = wh.w & 0xffffu;
    var albedo = vec3f(0.70);
    var emissive = vec3f(0.0);
    var f0 = vec3f(0.04);
    var hit_rough = 0.75;
    var metallic = 0.0;
    if (mat_slot < shi_core_cfg.counts.y) {
      let opt = refl_shade_load_optics(mat_slot);
      albedo = unpack4x8unorm(opt.surfaceMeta.x).rgb;
      emissive = refl_unpack_rgb9e5_emissive(opt.surfaceMeta.y);
      let f0r = unpack4x8unorm(opt.surfaceMeta.z);
      f0 = f0r.rgb * f0r.rgb;
      hit_rough = clamp(f0r.w * f0r.w, 0.004, 1.0);
      metallic = unpack4x8unorm(opt.surfaceMeta.w).x;
    }
    let diff_albedo = albedo * (1.0 - metallic);
    let spec_f0 = mix(f0, albedo, metallic);
    let lit709 = refl_shade_with_sharc(
      p_hit,
      n_hit,
      -world_dir,
      diff_albedo,
      spec_f0,
      hit_rough,
      chosen_alpha,
      1.0,
      emissive
    );
    let clip = frame.view_projection * vec4f(p_hit, 1.0);
    let hit_uv = select(vec2f(0.5), (clip.xy / max(clip.w, 1.0e-4)) * vec2f(0.5, -0.5) + vec2f(0.5), clip.w > 1.0e-4);
    let med = refl_apply_media(world_origin, p_hit, hit_uv, hit_t, lit709);
    rad709 = med.rgb;
    out_conf = med.w;
    out_dist = hit_t;
    out_ord = wh.y & 0x00ffffffu;
  } else if (wh.y == 0xffffffffu) {
    let sky709 = max(gi_environment(world_origin, world_dir), vec3f(0.0));
    let med_sky = refl_apply_escape_media(world_origin, world_dir, sky709);
    rad709 = med_sky.rgb;
    out_conf = med_sky.w;
    out_sky = true;
    out_sky_frac = 1.0;
  } else {
    rad709 = vec3f(0.0);
    out_conf = 0.0;
    out_dist = -1.0;
  }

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
    out_ord,
    3u,
    exp_cur
  );
}
`;
}

/**
 * Scope 392 (`Refl/WorldTraceShadeCore8`):
 * Single-dispatch 64-bin coherent CWBVH-8 off-screen specular miss trace + SHaRC 2.0 + sky/fog shade.
 */
export function reflWorldTraceShadeCore8Wgsl(
  air = false,
  fog = false,
  rgbExtinction = false,
  directionalIncident = false,
  hasSharc = false,
  withWpo = false,
  partial = false,
  analyticFog = false
): string {
  const useAnalyticFog = fog && air && analyticFog && !rgbExtinction && !directionalIncident;
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}
${giMissingLeafFeedbackWgsl(giCwbvh8RefractTraceCore8InlineWgsl(64, 1, 8, false, withWpo, false, false, 1, false, 2.2, true, true, 1.5), partial)}
${giWorldEnvironmentWgsl(air)}
${fog && air ? FOG_TYPES_AND_SAMPLING_WGSL + (useAnalyticFog ? FOG_ANALYTIC_HOISTED_WGSL : fogOffAxisQualifiedWgsl(rgbExtinction, directionalIncident)) : ""}
${REFL_SHARC_READONLY_WGSL(3, hasSharc)}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(3) var<storage, read> ray_miss_buf: array<vec2u>;
@group(0) @binding(4) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(5) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(6) var final_depth: texture_depth_2d;
@group(0) @binding(7) var reflection_lobes: texture_2d<u32>;
@group(0) @binding(8) var<storage, read_write> raw_and_aux: array<vec2u>;
@group(0) @binding(9) var<storage, read_write> secondary_base: array<u32>;

${air ? "@group(2) @binding(6) var air_aerial_lut: texture_3d<f32>;" : ""}
${
  fog && air
    ? `
@group(2) @binding(9) var<uniform> fog_params: FogParameters;
${useAnalyticFog ? "" : "@group(2) @binding(10) var fog_scatter_3d: texture_3d<f32>;"}
@group(2) @binding(11) var sky_irradiance_lut: texture_2d<f32>;
${rgbExtinction ? "@group(2) @binding(12) var fog_extinction_3d: texture_3d<f32>;" : ""}
${directionalIncident ? "@group(2) @binding(13) var<storage, read> fog_incident: array<u32>;" : ""}
`
    : ""
}

${REFL_SEGMENT_MEDIA_WGSL(air, fog && air, rgbExtinction, directionalIncident, useAnalyticFog)}
${REFL_WRITE_OUTPUT_WGSL}

fn refl_unpack_rgb9e5_emissive(v: u32) -> vec3f {
  let rm = f32(v & 0x1ffu);
  let gm = f32((v >> 9u) & 0x1ffu);
  let bm = f32((v >> 18u) & 0x1ffu);
  let expVal = i32((v >> 27u) & 0x1fu) - 24;
  return vec3f(rm, gm, bm) * exp2(f32(expVal));
}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  ${
    useAnalyticFog
      ? `if (lane == 0u) {
    let cam_wg = (frame.inv_view * vec4f(0.0, 0.0, 0.0, 1.0)).xyz;
    wg_rfog_lit = fog_hoist_workgroup_irradiance(
      cam_wg,
      fog_params,
      atmosphere,
      transmittance,
      sky_irradiance_lut,
      atmosphere_sampler
    );
  }
  workgroupBarrier();`
      : ""
  }
  let i = (group.y * groups.x + group.x) * 64u + lane;
  let miss_cnt = min(work_args.cwbvh_args.w, frame.capacity.w);
  if (i >= miss_cnt || i >= arrayLength(&ray_miss_buf)) {
    return;
  }
  let entry = ray_miss_buf[i];
  let trace_idx = refl_entry_trace_idx(entry);
  let sub = refl_entry_sub(entry);
  let is_secondary = refl_entry_is_secondary(entry);
  let tdims = refl_trace_dims();
  let trace_xy = vec2u(trace_idx % tdims.x, trace_idx / tdims.x);
  let chosen_pixel = refl_trace_to_full_pixel(trace_xy, sub);
  let chosen_z = textureLoad(final_depth, vec2i(chosen_pixel), 0);
  if (!(chosen_z > 0.0 && chosen_z <= 1.0)) {
    refl_write_raw_output(is_secondary, trace_idx, trace_xy, sub, vec3f(0.0), 0.0, -1.0, false, false, 0.0, 0xffffffu, 0xffffffu, 3u, current_exposure[0]);
    return;
  }
  var world_origin = vec3f(0.0);
  var ray_o = vec3f(0.0);
  var world_dir = vec3f(0.0, 1.0, 0.0);
  var chosen_alpha = 0.0;
  {
    let uv = sssr_uv(vec2i(chosen_pixel));
    let view_origin = sssr_unproject(vec3f(uv, chosen_z), frame.inv_projection);
    world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
    let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
    let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
    let geom_normal = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
    let base_r = deferred_decode_base_roughness(textureLoad(gbuf_rt1, vec2i(chosen_pixel), 0).a);
    let lobes = refl_receiver_lobes(chosen_pixel, rt2.y, mapped_normal, base_r * base_r, frame.physical.y > 0.5, frame.settings.x);
    let chosen_normal = refl_receiver_normal(lobes, is_secondary);
    chosen_alpha = refl_receiver_alpha(lobes, is_secondary);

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

    let view_depth = max(-view_origin.z, 0.1);
    ray_o = world_origin + geom_normal * max(0.004, view_depth * 0.0012);
  }
  let gloss_t = smoothstep(0.0064, 0.0484, chosen_alpha);
  rfr_cone_lod_min_t = mix(3.5, 0.75, gloss_t);
  rfr_cone_lod_inst_ratio = mix(0.42, 0.68, gloss_t);
  rfr_cone_lod_leaf_ratio = mix(0.45, 0.72, gloss_t);
  let compact_hit = rfr_trace_compact(ray_o, world_dir, 0.004, 1.0e30, 3u, 0xffffffffu, false, false, false, lane);
  let exp_cur = current_exposure[0];

  var rad709 = vec3f(0.0);
  var out_conf = 1.0;
  var out_dist = 512.0;
  var out_sky = false;
  var out_sky_frac = 0.0;
  var out_ord = 0xffffffu;

  if (compact_hit.y < 0xfffffffeu) {
    let hit = rfr_decode_compact_hit(compact_hit, world_dir);
    let p_hit = ray_o + world_dir * hit.hitT;
    let n_hit = select(hit.worldNormal, -hit.worldNormal, dot(hit.worldNormal, world_dir) > 0.0);
    let mat_slot = shi_inst_mat_slot(compact_hit.y);
    var albedo = vec3f(0.70);
    var emissive = vec3f(0.0);
    var f0 = vec3f(0.04);
    var hit_rough = 0.75;
    var metallic = 0.0;
    if (mat_slot < shi_optics_count()) {
      let opt = shi_load_optics(mat_slot);
      albedo = unpack4x8unorm(opt.surfaceMeta.x).rgb;
      emissive = refl_unpack_rgb9e5_emissive(opt.surfaceMeta.y);
      let f0r = unpack4x8unorm(opt.surfaceMeta.z);
      f0 = f0r.rgb * f0r.rgb;
      hit_rough = clamp(f0r.w * f0r.w, 0.004, 1.0);
      metallic = unpack4x8unorm(opt.surfaceMeta.w).x;
    }
    let diff_albedo = albedo * (1.0 - metallic);
    let spec_f0 = mix(f0, albedo, metallic);
    let lit709 = refl_shade_with_sharc(
      p_hit,
      n_hit,
      -world_dir,
      diff_albedo,
      spec_f0,
      hit_rough,
      chosen_alpha,
      1.0,
      emissive
    );
    let clip = frame.view_projection * vec4f(p_hit, 1.0);
    let hit_uv = select(vec2f(0.5), (clip.xy / max(clip.w, 1.0e-4)) * vec2f(0.5, -0.5) + vec2f(0.5), clip.w > 1.0e-4);
    let med = refl_apply_media(world_origin, p_hit, hit_uv, hit.hitT, lit709);
    rad709 = med.rgb;
    out_conf = med.w;
    out_dist = hit.hitT;
    out_ord = compact_hit.y & 0x00ffffffu;
  } else if (compact_hit.y == 0xffffffffu) {
    let sky709 = max(gi_environment(world_origin, world_dir), vec3f(0.0));
    let med_sky = refl_apply_escape_media(world_origin, world_dir, sky709);
    rad709 = med_sky.rgb;
    out_conf = med_sky.w;
    out_sky = true;
    out_sky_frac = 1.0;
  } else {
    // 0xfffffffeu (GI_COMPACT_UNRESOLVED): never fabricate escaped sky on unresolved queries.
    rad709 = vec3f(0.0);
    out_conf = 0.0;
    out_dist = -1.0;
  }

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
    out_ord,
    3u,
    exp_cur
  );
}
`;
}

export const reflShadeScreenWgsl = reflTraceHizGeomWgsl;
export const reflClassifyWgsl = reflClassifyBinHistWgsl;
export const reflTraceHizWgsl = reflTraceHizGeomWgsl;
export const SSSR_INTERSECT_WGSL = reflTraceHizGeomWgsl();

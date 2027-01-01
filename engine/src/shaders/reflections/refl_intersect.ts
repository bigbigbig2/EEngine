/**
 * Unified Half-Res Hybrid Reflections Trace Shaders (Wave 3.2):
 *   - Pass R1 (`reflUnifiedTraceHizWrfWgsl`): 1-pass Hi-Z screen-space raymarch -> instant
 *     3-cascade `WorldRadianceField` 2-level-mip DDA -> sky IBL, plus compact indirect queue
 *     for near-mirror off-screen misses (`roughness < 0.08`) and inline dual-lobe clearcoat.
 *   - Pass R1b (`reflUnifiedMirrorTraceWgsl` + `reflUnifiedMirrorShadeWgsl`): Decoupled sparse
 *     indirect Core8 CWBVH-8 exact triangle trace + lean hit shade (`SunCSM` + `WorldRadianceField`
 *     multi-bounce GI + GGX sun specular + sky IBL, `0` workgroups when no mirror misses exist).
 *
 * Output `raw_rad` (`r32uint` rgb9e5) is stored in un-exposed Linear Rec.2020 so Pass R1b
 * needs zero exposure buffer and Pass R2 (`Refl/Denoise`) applies `currentExposure` once.
 */
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import {
  REFL_SECONDARY_POOL_WGSL,
  SSSR_RECEIVER_LOBES_WGSL
} from "../../render/reflections/SssrAbi.js";
import { OPAQUE_DEFERRED_FLAG_COAT, OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW, DEFERRED_RECONSTRUCT_POSITION_WGSL } from "../deferred_surface_read.js";
import { SPARSE_CLOSURE_POOL_READ_WGSL } from "../../gpu/SparseTileClosurePoolAbi.js";
import { PRIMARY_SURFACE_LOOKUP_WGSL } from "../gi/primary_surface_lookup.js";
import { giCwbvh8RefractTraceCore8InlineWgsl } from "../gi/gi_cwbvh8.js";
import { WRF_COMMON_WGSL, WRF_CASCADE_INFO_WGSL,wrfDdaHelpersWgsl,wrfSourceSurfaceLookupWgsl,wrfSourceDemandWgsl } from "../gi/world_radiance_field.js";
import { NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL } from "../native/native_environment_sample.js";
import { VSM_SAMPLING_TYPES_WGSL } from "../vsm/vsm_sampling.js";
import { SSSR_FRAME_WGSL, SSSR_MATH_WGSL, SSSR_VNDF_WGSL } from "./refl_common.js";
import { SSSR_SURFACE_LOBES_WGSL } from "./refl_surface_lobes.js";

/** Compact 96-byte reflection lighting, feature control & dynamic-AABB guard uniform. */
export const REFL_LIGHTING_PARAMS_BYTES = 96;

/** Roughness alpha threshold below which off-screen Hi-Z misses escalate to sparse Core8 mirror trace (`r < 0.04`). */
export const REFL_MIRROR_EXACT_MAX_ALPHA = 0.0016;

export const REFL_RAW_AUX_CODEC_WGSL = /* wgsl */ `
const REFL_RAW_AUX_CB_SKIP_BIT: u32 = 1u << 29u;
const REFL_RAW_AUX_PARTIAL_BIT: u32 = 1u << 30u;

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
fn refl_raw_aux_partial(a: u32) -> bool { return (a & REFL_RAW_AUX_PARTIAL_BIT) != 0u; }
`;

/** Directional solar residual reused at actual primary and off-screen hit
 * surfaces. CSM miss is unknown, never fabricated full visibility. */
const REFL_RECEIVER_SOLAR_WGSL=/* wgsl */ `
fn mirror_try_sun_csm_cascade(
  world_pos: vec3f,
  geom_n: vec3f,
  texel: f32,
  vp: mat4x4f,
  rect: vec4f
) -> f32 {
  let p = world_pos + geom_n * (texel * 2.0);
  let clip = vp * vec4f(p, 1.0);
  if (max(abs(clip.x), abs(clip.y)) < 0.98 && clip.z > 0.002 && clip.z < 0.998) {
    let inv_a = vsm_constants.atlas_and_control.xy;
    let uv = vec2f(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5);
    let base_uv = clamp(rect.xy + uv * rect.zw, rect.xy + inv_a * 1.5, rect.xy + rect.zw - inv_a * 1.5);
    return textureSampleCompareLevel(
      vsm_atlas_depth,
      vsm_compare_sampler,
      base_uv,
      clamp(clip.z + 2.0e-5, 0.0, 1.0)
    );
  }
  return -1.0;
}

fn mirror_sample_sun_csm(world_pos: vec3f, geom_n: vec3f) -> f32 {
  if ((lighting.flags.x & 1u) == 0u || vsm_constants.atlas_and_control.z < 0.5) {
    return -1.0;
  }
  let s0 = mirror_try_sun_csm_cascade(world_pos, geom_n, vsm_constants.cascade_texel_world.x, vsm_constants.cascade_vp[0], vsm_constants.cascade_atlas[0]);
  if (s0 >= 0.0) { return s0; }
  let s1 = mirror_try_sun_csm_cascade(world_pos, geom_n, vsm_constants.cascade_texel_world.y, vsm_constants.cascade_vp[1], vsm_constants.cascade_atlas[1]);
  if (s1 >= 0.0) { return s1; }
  let s2 = mirror_try_sun_csm_cascade(world_pos, geom_n, vsm_constants.cascade_texel_world.z, vsm_constants.cascade_vp[2], vsm_constants.cascade_atlas[2]);
  if (s2 >= 0.0) { return s2; }
  let s3 = mirror_try_sun_csm_cascade(world_pos, geom_n, vsm_constants.cascade_texel_world.w, vsm_constants.cascade_vp[3], vsm_constants.cascade_atlas[3]);
  if (s3 >= 0.0) { return s3; }
  return -1.0;
}

fn mirror_ggx_sun(n: vec3f, v: vec3f, l: vec3f, rough: f32, f0: vec3f) -> vec3f {
  let nl = dot(n, l);
  let nv = dot(n, v);
  if (nl <= 0.0 || nv <= 0.0) {
    return vec3f(0.0);
  }
  let h = normalize(v + l);
  let nh = max(dot(n, h), 0.0);
  let vh = max(dot(v, h), 0.0);
  let a = max(rough * rough, 4.0e-6);
  let a2 = a * a;
  let denom = nh * nh * (a2 - 1.0) + 1.0;
  let d = a2 / max(3.14159265 * denom * denom, 1.0e-8);
  let k = (rough + 1.0) * (rough + 1.0) * 0.125;
  let g = (nv / max(nv * (1.0 - k) + k, 1.0e-5)) * (nl / max(nl * (1.0 - k) + k, 1.0e-5));
  let f = f0 + (vec3f(1.0) - f0) * pow(1.0 - vh, 5.0);
  return (d * g * f) / max(4.0 * nv, 1.0e-5);
}

fn refl_source_solar_spec(hit_pos:vec3f,geom_n:vec3f,shading_n:vec3f,wo:vec3f,rough:f32,f0:vec3f,receives_shadow:bool)->vec4f{
  let sd=lighting.sun_dir_active.xyz;
  if lighting.sun_dir_active.w<=0.5 || dot(shading_n,sd)<=0.0 || !any(f0>vec3f(0.0)){return vec4f(0.0,0.0,0.0,1.0);}
  var vis=1.0;
  if receives_shadow {vis=mirror_sample_sun_csm(hit_pos,geom_n);}
  if vis<0.0 {return vec4f(0.0,0.0,0.0,-1.0);}
  if vis==0.0 {return vec4f(0.0,0.0,0.0,1.0);}
  // For a lobe narrower than the physical solar disk, average actual finite
  // disk directions rather than a delta sun center. Broad lobes retain the
  // existing lean single-direction approximation.
  let alpha=rough*rough;
  if alpha>=0.00465 {return vec4f(mirror_ggx_sun(shading_n,wo,sd,rough,f0)*lighting.sun_irr_exp.rgb*vis,1.0);}
  let up=select(vec3f(0.0,0.0,1.0),vec3f(0.0,1.0,0.0),abs(sd.z)>0.99);
  let t=normalize(cross(up,sd));let b=cross(sd,t);
  var spec=vec3f(0.0);
  for(var i=0u;i<4u;i++){
    let theta=6.28318530718*(f32(i)*0.61803398875+0.125);
    let r=0.00465*sqrt((f32(i)+0.5)*0.25);
    let l=normalize(sd+r*(t*cos(theta)+b*sin(theta)));
    spec+=mirror_ggx_sun(shading_n,wo,l,rough,f0);
  }
  return vec4f(spec*lighting.sun_irr_exp.rgb*(vis*0.25),-1.0);
}
`;

// Source evaluation is scene-linear diffuse direct+emission, plus only
// non-direct field transport and an explicit directional solar spec residual.
// Local spec / extended material / field approximation are not full Lo.
const REFL_PRIMARY_RECEIVER_WGSL=/* wgsl */ `
fn refl_primary_receiver(pixel:vec2i,position:vec3f,geomN:vec3f,rd:vec3f)->vec4f{
  let source=primary_source_at_pixel(pixel,position,geomN,frame.inv_view_projection,frame.dimensions.xy,frame.dimensions.w);
  if source.a==0.0{return source;}
  let rt2=textureLoad(primary_source_rt2,pixel,0).xy;
  let rt1=textureLoad(primary_source_rt1,pixel,0);
  let shadingN=deferred_oct_decode(unpack2x16snorm(rt2.x));
  let spec=refl_source_solar_spec(position,geomN,shadingN,-rd,deferred_decode_base_roughness(rt1.a),rt1.rgb*rt1.rgb,(rt2.y&${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u)!=0u);
  var indirect=vec4f(0.0);
  if lighting.cam_wrf.w>0.5 {indirect=wrf_lookup_source_incident(position,geomN,textureLoad(primary_source_identity,pixel,0).x);}
  let complete=source.a>0.0&&indirect.a>0.0&&spec.a>0.0&&!any(rt1.rgb>vec3f(0.0));
  let diffuse=textureLoad(primary_source_rt0,pixel,0).rgb;
  return vec4f(source.rgb+diffuse*diffuse*indirect.rgb+spec.rgb,select(-1.0,1.0,complete));
}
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
${NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL}
${WRF_COMMON_WGSL}
${REFL_RAW_AUX_CODEC_WGSL}

// Group 0: G-Buffer, Hi-Z, actual current diffuse source, outputs, and mirror queue
@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> lighting: ReflLightingParams;
@group(0) @binding(2) var final_depth: texture_depth_2d;
@group(0) @binding(3) var depth_hierarchy: texture_2d<f32>;
@group(0) @binding(4) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(5) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(6) var reflection_lobes: texture_2d<u32>;
@group(0) @binding(7) var primary_incident: texture_2d<f32>;
@group(0) @binding(8) var primary_source_rt0: texture_2d<f32>;
@group(0) @binding(11) var primary_source_identity: texture_2d<u32>;
@group(0) @binding(12) var out_raw_rad: texture_storage_2d<r32uint, write>;
@group(0) @binding(13) var out_raw_aux: texture_storage_2d<r32uint, write>;
@group(0) @binding(14) var<storage, read_write> mirror_queue: array<vec2u>;
@group(0) @binding(15) var<storage, read_write> mirror_args: array<atomic<u32>>;
@group(0) @binding(16) var<storage, read_write> secondary_base: array<u32>;

// Group 1: Shared 3-cascade WorldRadianceField read buffers + optional sparse reflective tile list
@group(1) @binding(0) var<uniform> wrf_params: WrfParams;
@group(1) @binding(1) var<storage, read> wrf_occ: array<u32>;
@group(1) @binding(2) var<storage, read> wrf_surface: array<u32>;
@group(1) @binding(3) var<storage, read> refl_tile_list: array<u32>;
@group(1) @binding(5) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(1) @binding(6) var<uniform> vsm_constants: VsmSamplingConstants;
@group(1) @binding(7) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(8) var vsm_compare_sampler: sampler_comparison;
${VSM_SAMPLING_TYPES_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${wrfDdaHelpersWgsl("wrf_occ", "wrf_surface")}
${wrfSourceSurfaceLookupWgsl("wrf_occ","wrf_surface")}
${PRIMARY_SURFACE_LOOKUP_WGSL.replaceAll("primary_source_depth","final_depth").replaceAll("primary_source_rt2","gbuf_rt2")}
${REFL_RECEIVER_SOLAR_WGSL}
${REFL_PRIMARY_RECEIVER_WGSL.replaceAll("primary_source_rt2","gbuf_rt2").replaceAll("primary_source_rt1","gbuf_rt1")}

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

// Broad off-screen field estimate: a positive DDA hit is an approximate
// low-frequency source, not the true specular surface. Missing field support
// is unknown, not evidence of geometric escape through the sky.
fn refl_trace_wrf(world_pos:vec3f,geom_n:vec3f,ray_dir:vec3f,has_wrf:bool)->vec4f{
  if has_wrf {
    let dda_ro=wrf_safe_dda_origin(world_pos,geom_n,ray_dir,0.02);
    let dda=wrf_trace_dda(dda_ro,ray_dir,0.0,64.0,0u,false,true);
    if dda.hit&&dda.supported {return vec4f(max(sssr_to2020(dda.radiance),vec3f(0.0)),max(dda.t,0.01));}
  }
  return vec4f(0.0);
}

@compute @workgroup_size(8, 8)
fn refl_trace_hiz_wrf(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let work_dims = frame.work.xy;
  var work_xy = gid.xy;
  var sparse_valid = true;
  if (frame.state.y != 0u) {
    if (wg_id.x < arrayLength(&refl_tile_list)) {
      let packed_t = refl_tile_list[wg_id.x];
      work_xy = vec2u(packed_t & 0xffffu, packed_t >> 16u) * 8u + local_id.xy;
    } else {
      sparse_valid = false;
    }
  }
  let in_bounds = sparse_valid && all(work_xy < work_dims);
  let rate_u = refl_work_rate();
  let allow_coat = (lighting.flags.x & 8u) != 0u;
  let has_wrf = lighting.cam_wrf.w > 0.5;
  let has_mirror_cwbvh = (lighting.flags.x & 2u) != 0u;
  let has_primary = (lighting.flags.x & 32u) != 0u;
  let max_alpha = frame.settings.x;

  var push_mirror = false;
  var mirror_slot_local = 0u;
  var mirror_dir = vec3f(0.0, 1.0, 0.0);
  var mirror_meta_hi = 0u;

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
        refl_dir = sssr_reflection(-view_dir, target_n, target_a, xi);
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
      var ssr_dist = 0.0;
      var ssr_partial = false;

      if (has_primary && target_r < 0.16) {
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
                  let hit_world=deferred_reconstruct_position(vec2u(hpx),frame.dimensions.xy,hz,frame.inv_view_projection);
                  let hit_rt2=textureLoad(gbuf_rt2,hpx,0).xy;
                  if deferred_is_valid_pixel(hit_rt2.y,frame.dimensions.w) {
                    let hit_geom=deferred_unpack_oct8((hit_rt2.y>>8u)&0xffffu);
                    if dot(hit_geom,refl_dir)<0.0 {
                      let source=refl_primary_receiver(hpx,hit_world,hit_geom,refl_dir);
                      if source.a!=0.0 {
                        let thick_w=1.0-smoothstep(eff_thick*0.68,eff_thick,err_d);
                        ssr_dist=length(hit_world-world_pos);
                        ssr_rad=max(sssr_to2020(source.rgb),vec3f(0.0));
                        ssr_conf=thick_w;
                        ssr_partial=source.a<0.0;
                      }
                    }
                  }
                }
              }
            }
          }
        }
        }
      }

      // Stage B: Off-screen / occluded miss resolution.
      // Only true mirror lobes (r < 0.04) escalate to sparse Core8 exact triangle trace;
      // static off-screen misses use a dynamic-AABB-guarded 2x1 checkerboard (100% full-rate on F0,
      // whip-pans, and any ray intersecting moving object bounds like Atrium's rotating armillary!).
      var final_rad = ssr_rad;
      var final_dist = ssr_dist;
      var is_sky = false;
      var sky_frac = 0.0;
      var cb_skip = false;
      var partial=ssr_partial;
      var observed=ssr_conf>0.0;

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
            let r5 = u32(round(clamp(target_r * 4.0, 0.0, 1.0) * 31.0)) & 31u;
            mirror_meta_hi = (best_sub & 3u) | ((primary_lobe & 1u) << 2u) | (r5 << 3u);
            mirror_slot_local = atomicAdd(&wg_mirror_count, 1u);
          }
        } else if !observed && !is_mirror_lobe {
          let wrf_res=refl_trace_wrf(world_pos,geom_n,refl_dir,has_wrf);
          if wrf_res.a>0.0 {
            final_rad=wrf_res.rgb; final_dist=wrf_res.a;
            observed=true;partial=true;
          }
        }
      }

      textureStore(out_raw_rad, vec2i(work_xy), vec4u(refl_pack_rad_u32(final_rad, observed && !push_mirror && !cb_skip), 0u, 0u, 0u));
      let packed_aux = refl_raw_aux_pack(
        best_sub,
        primary_lobe,
        is_mirror_lobe,
        final_dist,
        is_sky,
        sky_frac,
        observed||push_mirror||cb_skip,
        target_r
      ) | select(0u, REFL_RAW_AUX_CB_SKIP_BIT, cb_skip) | select(0u,REFL_RAW_AUX_PARTIAL_BIT,partial);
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
        let base_res = refl_trace_wrf(world_pos, geom_n, r_base, has_wrf);
        let base_exposed = base_res.rgb * max(lighting.sun_irr_exp.w, 1.0e-6);
        let sec_bank = (lighting.flags.x >> 4u) & 1u;
        let hw = refl_secondary_history_word(work_xy, sec_bank);
        let mw = refl_secondary_history_meta_word(work_xy, sec_bank);
        if (hw < arrayLength(&secondary_base) && mw < arrayLength(&secondary_base)) {
          secondary_base[hw] = refl_pack_rad_u32(base_exposed, base_res.a>0.0);
          let d10_b = refl_pack_hit_dist10(base_res.a, false);
          secondary_base[mw] = select(0u,refl_secondary_meta_pack(8u,best_sub,0x3fffu,d10_b,false),base_res.a>0.0);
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
      mirror_queue[dst] = vec2u(packed_xy, packed_dir);
    }
  }
  if (lid >= wgc && lid < alloc) {
    let dst = wg_mirror_base + lid;
    if (dst < lighting.flags.z && dst < arrayLength(&mirror_queue)) {
      mirror_queue[dst] = vec2u(0xffffffffu, 0u);
    }
  }
}
`;
}

/** Compact actual source event including physical identity, true triangle and barycentric coordinates, and material witness. */
export const REFL_MIRROR_HIT_BYTES = 64;

const REFL_MIRROR_HIT_STRUCT_WGSL = /* wgsl */ `
struct ReflMirrorHit {
  px:f32,py:f32,pz:f32,t:f32,
  normal:u32,albedoFlags:u32,emission:u32,specular:u32,identity:u32,
  triangle:u32,baryX:u32,baryY:u32,materialSlot:u32,instanceFlags:u32,directoryBase:u32,leafPacked:u32,
}
fn refl_mirror_hit(p:vec3f,t:f32,s:vec4u,id:u32)->ReflMirrorHit{return ReflMirrorHit(p.x,p.y,p.z,t,s.x,s.y,s.z,s.w,id,0xffffffffu,0u,0u,0xffffffffu,0u,0xffffffffu,0u);}
`;

/**
 * Pass R1b-1 (`Refl/MirrorTrace`): Lean indirect Core8 CWBVH-8 closest-hit kernel (`@workgroup_size(64)`).
 * Decoupled from SunCSM / WRF / Sky IBL / GGX so peak VGPRs stay low and TU117 occupancy stays high.
 * Storage buffer count: 2 (Group 0: mirror_queue + mirror_hits) + 4 (Group 1 Core8) = 6 (<= 8 WebGPU Core).
 */
export function reflUnifiedMirrorTraceWgsl(withWpo = false, _hotOnly = false): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${REFL_RAW_AUX_CODEC_WGSL}
${REFL_MIRROR_HIT_STRUCT_WGSL}
${giCwbvh8RefractTraceCore8InlineWgsl(64,1,8,false,withWpo)}

// Group 0: Mirror queue, indirect count (uniform), G-Buffer, hit output
@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> lighting: ReflLightingParams;
@group(0) @binding(2) var<uniform> mirror_count_u: vec4u; // w = mirrorCount
@group(0) @binding(3) var<storage, read> mirror_queue: array<vec2u>;
@group(0) @binding(4) var final_depth: texture_depth_2d;
@group(0) @binding(5) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(6) var<storage, read_write> mirror_hits: array<ReflMirrorHit>;
@group(0) @binding(7) var primary_source_identity:texture_2d<u32>;

// Group 1: Core8 CWBVH-8 inline trace resources (declared by actual Core8 geometry)

@compute @workgroup_size(64)
fn refl_mirror_trace(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let idx = gid.x;
  let count = min(mirror_count_u.w, min(lighting.flags.z, min(arrayLength(&mirror_queue), arrayLength(&mirror_hits))));
  if (idx >= count) {
    return;
  }

  let entry = mirror_queue[idx];
  let work_xy = vec2u(entry.x & 0xfffu, (entry.x >> 12u) & 0xfffu);
  if (any(work_xy >= frame.work.xy)) {
    return;
  }
  let meta_hi = (entry.x >> 24u) & 0xffu;
  let sub = meta_hi & 3u;

  let full_px = refl_work_to_full_pixel(work_xy, sub);
  let rz = textureLoad(final_depth, vec2i(full_px), 0);
  let rt2 = textureLoad(gbuf_rt2, vec2i(full_px), 0).xy;
  let geom_n = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
  let uv = sssr_uv(vec2i(full_px));
  let world_pos = sssr_unproject(vec3f(uv, rz), frame.inv_view_projection);
  let p22 = frame.projection[2].z;
  let p32 = frame.projection[3].z;
  var view_depth = 0.05;
  if (p32 > 0.0) {
    view_depth = max(p32 / max(rz + p22, 1.0e-6), 0.05);
  } else {
    view_depth = max(abs(sssr_unproject(vec3f(uv, rz), frame.inv_projection).z), 0.05);
  }

  let rd = deferred_oct_decode(unpack2x16snorm(entry.y));
  let ro = world_pos + geom_n * max(0.015, view_depth * 0.0025);

  // Trace the current actual supported world bound, not a fixed 40 m
  // surrogate or a remote bounding-box proxy. Alpha/unknown are never sky.
  let root=shi_load_top(1u);
  let reach=length(max(abs(root.low-ro),abs(root.high-ro)))+1.0;
  let q=rfr_trace_with_alpha_candidate(ro,rd,0.00005,reach,7u,0xffffffffu,false,false,false,lid,vec3u(0u));
  if q.status!=RFR_QUERY_HIT {
    mirror_hits[idx]=refl_mirror_hit(vec3f(0.0),select(-2.0,-1.0,q.status==RFR_QUERY_MISS),vec4u(0u),0u);
    return;
  }
  let h=rfr_decode_hit_with_bary_opts(rfr_pack_compact(q,reach),rd,q.barycentric,true,false);
  if !h.hit || h.matSlot>=shi_optics_count() || (shi_inst_flags(h.ordinal)&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u {
    mirror_hits[idx]=refl_mirror_hit(vec3f(0.0),-2.0,vec4u(0u),0u);return;
  }
  let hit_pos=ro+rd*h.hitT;
  let n_out=select(h.worldGeomNormal,-h.worldGeomNormal,dot(h.worldGeomNormal,rd)>0.0);
  let opt=shi_load_optics(h.matSlot);
  var screen_match=false;
  if (lighting.flags.x&32u)!=0u {
    let ss=sssr_project(hit_pos,frame.view_projection);
    if sssr_inside(ss.xy)&&ss.z>0.0&&ss.z<=1.0 {
      let hp=sssr_clamp(vec2i(ss.xy*vec2f(frame.dimensions.xy)));
      let id=textureLoad(primary_source_identity,hp,0).x;
      if id>0u&&id<0xffffff00u&&shi_phys_to_ord(id-1u)==h.ordinal {
        let z=textureLoad(final_depth,hp,0);
        if z>0.0&&z<=1.0 {
          let actual=sssr_unproject(vec3f(ss.xy,z),frame.inv_view_projection);
          let dx=sssr_unproject(vec3f(ss.xy+vec2f(1.0/f32(frame.dimensions.x),0.0),z),frame.inv_view_projection)-actual;
          let dy=sssr_unproject(vec3f(ss.xy+vec2f(0.0,1.0/f32(frame.dimensions.y)),z),frame.inv_view_projection)-actual;
          screen_match=length(actual-hit_pos)<=2.0*max(length(dx),length(dy))+0.0001;
        }
      }
    }
  }
  // Keep the compact exact-source event. Positive t = same physical raster source;
  // <-2 = actual hit without compatible raster source; -1 true miss; -2 unknown.
  let t_status=select(-2.0-max(h.hitT,0.0001),max(h.hitT,0.0001),screen_match);
  let exact_constant=(opt.surfaceMeta.w>>24u)==255u;
  let receives_shadow=(shi_inst_flags(h.ordinal)&${GPU_INSTANCE_FLAGS.ReceivesShadow}u)!=0u;
  let alb_flags=(opt.surfaceMeta.x&0xffffffu)|select(0u,0x80000000u,exact_constant)|select(0u,0x40000000u,receives_shadow);
  let phys=shi_ord_to_phys(h.ordinal);let id=select(0u,phys+1u,phys!=0xffffffffu);
  var event=refl_mirror_hit(hit_pos,t_status,vec4u(pack2x16snorm(deferred_oct_encode(n_out)),alb_flags,opt.surfaceMeta.y,opt.surfaceMeta.z),id);
  event.triangle=h.origTriIdx;let bary=bitcast<vec2u>(q.barycentric);event.baryX=bary.x;event.baryY=bary.y;event.materialSlot=h.matSlot;event.instanceFlags=shi_inst_flags(h.ordinal);event.directoryBase=q.directoryBase;event.leafPacked=(q.leafRow<<7u)|(q.key.z&127u);
  mirror_hits[idx]=event;
}
`;
}

/**
 * Pass R1b-2 (`Refl/MirrorShade`): Ultra-lean indirect mirror hit shader (`@workgroup_size(64)`).
 * Zero CWBVH-8 buffers, zero LDS stack, zero G-Buffer / mat4x4 unproject — shades compact
 * `mirror_hits` with 1-tap `SunCSM` + `WorldRadianceField` bounce GI + GGX sun + sky IBL.
 * Storage buffer count: 2 (Group 0: mirror_queue + mirror_hits) + 3 (Group 1 WRF) = 5 (<= 8 WebGPU Core).
 */
export function reflUnifiedMirrorShadeWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL}
${WRF_COMMON_WGSL}
${VSM_SAMPLING_TYPES_WGSL}
${REFL_RAW_AUX_CODEC_WGSL}
${REFL_MIRROR_HIT_STRUCT_WGSL}

// Group 0: Mirror queue, hit records, raw outputs, sky IBL
@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> lighting: ReflLightingParams;
@group(0) @binding(2) var<uniform> mirror_count_u: vec4u; // w = mirrorCount
@group(0) @binding(3) var<storage, read> mirror_queue: array<vec2u>;
@group(0) @binding(4) var<storage, read> mirror_hits: array<ReflMirrorHit>;
@group(0) @binding(5) var out_raw_rad: texture_storage_2d<r32uint, write>;
@group(0) @binding(6) var out_raw_aux: texture_storage_2d<r32uint, write>;
@group(0) @binding(7) var env_spec: texture_2d<f32>;
@group(0) @binding(8) var linear_sampler: sampler;
@group(0) @binding(9) var primary_incident:texture_2d<f32>;
@group(0) @binding(10) var primary_source_rt0:texture_2d<f32>;
@group(0) @binding(11) var primary_source_rt1:texture_2d<f32>;
@group(0) @binding(12) var primary_source_rt2:texture_2d<u32>;
@group(0) @binding(13) var primary_source_identity:texture_2d<u32>;
@group(0) @binding(14) var primary_source_depth:texture_depth_2d;

// Group 1: Shared WorldRadianceField (total + direct -> exact pure multi-bounce GI!) + Sun CSM
@group(1) @binding(2) var<storage,read_write> wrf_surface:array<atomic<u32>>;
@group(1) @binding(4) var<uniform> vsm_constants: VsmSamplingConstants;
@group(1) @binding(5) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(6) var vsm_compare_sampler: sampler_comparison;

@group(1) @binding(7) var<storage,read> deferred_closure_pool:array<vec4u>;
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${wrfSourceSurfaceLookupWgsl("wrf_occ","wrf_surface",true)}
${wrfSourceDemandWgsl("wrf_surface")}
${PRIMARY_SURFACE_LOOKUP_WGSL}
${REFL_PRIMARY_RECEIVER_WGSL}

${REFL_RECEIVER_SOLAR_WGSL}
@compute @workgroup_size(64)
fn refl_mirror_shade(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  let count = min(mirror_count_u.w, min(lighting.flags.z, min(arrayLength(&mirror_queue), arrayLength(&mirror_hits))));
  if (idx >= count) {
    return;
  }

  let entry = mirror_queue[idx];
  let work_xy = vec2u(entry.x & 0xfffu, (entry.x >> 12u) & 0xfffu);
  if (any(work_xy >= frame.work.xy)) {
    return;
  }
  let meta_hi = (entry.x >> 24u) & 0xffu;
  let sub = meta_hi & 3u;
  let lobe = (meta_hi >> 2u) & 1u;
  let rough_r = f32((meta_hi >> 3u) & 31u) * (0.25 / 31.0);
  let rd = deferred_oct_decode(unpack2x16snorm(entry.y));

  let mh = mirror_hits[idx];
  var rad_2020=vec3f(0.0);
  var hit_dist=0.0;
  var is_sky=false;
  var observed=false;
  var partial=false;
  if mh.t>0.0||mh.t< -2.0 {
    let pos=vec3f(mh.px,mh.py,mh.pz);
    let n=deferred_oct_decode(unpack2x16snorm(mh.normal));
    hit_dist=select(-mh.t-2.0,mh.t,mh.t>0.0);
    var actual=vec4f(0.0);var srcSlot=0xffffffffu;
    if lighting.cam_wrf.w>0.5&&mh.identity>0u&&mh.triangle!=0xffffffffu{

      {
        var rawDiffuse=(mh.albedoFlags&0xffffffu)|0xff000000u;
        if mh.t>0.0&&(lighting.flags.x&32u)!=0u{
          let hp=sssr_clamp(vec2i(sssr_project(pos,frame.view_projection).xy*vec2f(frame.dimensions.xy)));
          if textureLoad(primary_source_identity,hp,0).x==mh.identity{let native=textureLoad(primary_source_rt0,hp,0).rgb;rawDiffuse=pack4x8unorm(vec4f(native*native,1.0));}
        }
        srcSlot=wrf_source_request(pos,n,mh.identity,mh.triangle,bitcast<vec2f>(vec2u(mh.baryX,mh.baryY)),mh.materialSlot,rawDiffuse,mh.emission,mh.instanceFlags,mh.directoryBase,mh.leafPacked,entry.y);
      }
    }
    if mh.t>0.0&&(lighting.flags.x&32u)!=0u {
      let ss=sssr_project(pos,frame.view_projection);
      let hp=sssr_clamp(vec2i(ss.xy*vec2f(frame.dimensions.xy)));
      actual=refl_primary_receiver(hp,pos,n,rd);
    }
    if actual.a!=0.0 {
      rad_2020=max(sssr_to2020(actual.rgb),vec3f(0.0));
      observed=true;partial=actual.a<0.0;
    } else {
      // Actual hit outside the visible source domain. Only known constant
      // material emission/solar and the non-direct field component may be
      // used. A proxy textured material summary is not an exact terminal.
      var src=vec4f(0.0);
      if srcSlot!=0xffffffffu{src=wrf_source_surface_at(srcSlot);}
      var rad=select(wrf_unpack_rgb9e5(mh.emission),src.rgb,src.a!=0.0);
      var known=src.a!=0.0||any(rad>vec3f(0.0));
      if (mh.albedoFlags&0x80000000u)!=0u {
        let receives_shadow=(mh.albedoFlags&0x40000000u)!=0u;
        let alb=unpack4x8unorm(mh.albedoFlags).rgb;
        let spec4=unpack4x8unorm(mh.specular);known=true;
        if lighting.sun_dir_active.w>0.5&&dot(n,lighting.sun_dir_active.xyz)>0.0{
          // The shared surface estimate already owns diffuse direct; only
          // the independently directional solar residual is added to it.
          if wrf_source_incident_direct_at(srcSlot).a==0.0{var vis=1.0;if receives_shadow{vis=mirror_sample_sun_csm(pos,n);}if vis>=0.0{rad+=alb*lighting.sun_irr_exp.rgb*(dot(n,lighting.sun_dir_active.xyz)*vis*0.31830988618);}}
          let sp=refl_source_solar_spec(pos,n,n,-rd,max(.002,spec4.a*spec4.a),spec4.rgb*spec4.rgb,receives_shadow);rad+=sp.rgb;
        }
      }
      rad_2020=max(sssr_to2020(rad),vec3f(0.0));observed=known;partial=true;
    }
  } else if mh.t== -1.0 {
    let sky=max(sample_native_environment_atlas(env_spec,linear_sampler,normalize(rd),rough_r*0.2),vec3f(0.0));
    rad_2020=max(sssr_to2020(sky),vec3f(0.0));hit_dist=-1.0;is_sky=true;observed=true;
  }

  textureStore(out_raw_rad, vec2i(work_xy), vec4u(refl_pack_rad_u32(rad_2020, observed), 0u, 0u, 0u));
  textureStore(
    out_raw_aux,
    vec2i(work_xy),
    vec4u(
      refl_raw_aux_pack(
        sub,
        lobe,
        true,
        hit_dist,
        is_sky,
        select(0.0, 1.0, is_sky),
        observed,
        rough_r
      ) | select(0u,REFL_RAW_AUX_PARTIAL_BIT,partial),
      0u,
      0u,
      0u
    )
  );
}
`;
}

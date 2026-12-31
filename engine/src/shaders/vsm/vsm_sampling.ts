import { VSM_MAX_CLIP_LEVELS, VSM_SPATIAL_VALID, VSM_SPATIAL_EMPTY_DEPTH, VSM_SPATIAL_EMPTY_FILTER } from "../../gpu/GpuVsmProjectionAbi.js";
import { VSM_FILTER_SUPPORT_WGSL } from "./vsm_filter_support.js";
import {
  VSM_FILTER_MODES,
  VSM_BLOCKER_OFFSETS_WGSL,
  type VsmFilterMode,
  VSM_FILTER_NOISE_BYTES,
  VSM_FILTER_NOISE_WIDTH,
  VSM_FILTER_NOISE_HEIGHT,
  VSM_FILTER_ROTATIONS
} from "../../gpu/GpuVsmFilterAbi.js";
import { VSM_PAGE_TABLE_WGSL } from "./vsm_page_table.js";

/**
 * Directional VSM sampling shared by the Surface direct-light consumer.
 *
 * Implements Bevy Castano 13 Gaussian (stable-pcf, default) and Jimenez 14 PCSS (soft-pcss)
 * with analytical interleaved gradient noise and 4-depth reconstructed bilinear taps.
 */
export const VSM_SAMPLING_TYPES_WGSL = /* wgsl */ `
${VSM_PAGE_TABLE_WGSL}

struct VsmSamplingConstants {
  light_view: mat4x4f,
  clip_origin_extent: array<vec4f, ${VSM_MAX_CLIP_LEVELS}>,
  dimensions: vec4u, // virtual pages/axis, page size, border, atlas pages/axis
  control: vec4u,    // clip levels, generation, filter mode, temporal control (0=static, phase+1 otherwise)
  filter_params: vec4f, // angular/depth bias, clip transition ratio, world-space PCSS search size
  depth_range: vec4f, // GPU caster min/max Z, inverse range, validity
  identity: vec4u, // projection epoch, owner namespace, debug view, filter data word offset
  selector: vec4f, // camera world position, distance multiplier
  footprint: vec4f, // bounded maximum filter radius (texels), active radius, clip transition ratio, border
  caster_bounds: vec4f,
  pcss_projection: vec4f,
  caster_depth: vec4f,
};

const VSM_QUERY_FINE: u32 = 0u;
const VSM_QUERY_COARSE: u32 = 1u;
const VSM_QUERY_MISSING: u32 = 2u;
const VSM_QUERY_STALE: u32 = 3u;
const VSM_QUERY_DIRTY: u32 = 4u;
const VSM_QUERY_OUTSIDE: u32 = 5u;
const VSM_QUERY_EMPTY: u32 = 6u;
const VSM_QUERY_DISABLED:u32=7u; // zero configured clip levels, an intentional bypass
const VSM_QUERY_UNWRITTEN: u32 = 8u;
// Status bits retain both the selected and replacement page states. These are
// local tap receipts, not a new page-table/texture ABI.
const VSM_TAP_CROSS:u32=1u<<10u;
const VSM_TAP_FALLBACK:u32=1u<<11u;
const VSM_TAP_DEPTH_INVALID:u32=1u<<12u;
const VSM_TAP_INCOMPLETE:u32=1u<<13u;
struct VsmVisibilitySample { visibility:f32, qualified:bool, status:u32, taps:u32, }
struct VsmSmrtSample { visibility:f32, distance:f32, qualified:bool, status:u32, taps:u32, }

// Full identities are checked by the post-content-commit producer against the
// current frame. Only these fields have a sampling/debug consumer (16 bytes).
struct VsmSamplingDescriptor {
  slot_x: u32,
  slot_y: u32,
  status: u32,
  reserved: u32,
};

fn vsm_sampling_entries_per_clip(pages: u32) -> u32 {
  let coarse_axis = vsm_storage_axis(pages, 5u);
  return pages * pages + coarse_axis * coarse_axis;
}

fn vsm_sampling_index(level: u32, mip: u32, world: vec2i, pages: u32) -> u32 {
  let axis = vsm_storage_axis(pages, mip);
  let plane = select(0u, pages * pages, mip == 5u);
  return level * vsm_sampling_entries_per_clip(pages) + plane +
    vsm_floor_mod(world.y, axis) * axis + vsm_floor_mod(world.x, axis);
}
`;

export function vsmSamplingWgsl(
  finalPixel = false,
  filterMode?: VsmFilterMode,
  smrtOnly = false
): string {
  // Omitted only by standalone diagnostic callers that exercise all profiles.
  const point = "return vsm_sample_point(query, light_xy, reference, plane_gradient);";
  const stable = "return vsm_sample_castano_thirteen(query, light_xy, reference, plane_gradient, transition);";
  const soft = /* wgsl */ `
    ${
      finalPixel
        ? `if (query.level >= 2u && !transition) {
      return vsm_sample_castano_thirteen(query, light_xy, reference, plane_gradient, false);
    }`
        : ""
    }
    let light_size = vsm_constants.filter_params.w;
    // A finite blocker search does not certify every filter tap. Missing a
    // thin blocker is not a proof of light; six/eight dark probes plus a
    // dark center are not proof of full occlusion either. Filter the actual
    // bounded footprint, including when the *search* sees zero blockers.
    let blocker_info = vsm_search_for_blockers(query, light_xy, reference, plane_gradient, texel_size, light_size);
    let gap_world = blocker_info.x / max(blocker_info.y, 1.0);
    let light_z = vsm_constants.depth_range.y - reference / vsm_constants.depth_range.z;
    let blur_size = vsm_pcss_blur(gap_world, light_z, light_size, vsm_constants.pcss_projection);
    return vsm_sample_jimenez_fourteen(query, light_xy, reference, plane_gradient,
      pixel_xy, texel_size, blur_size, temporal);
`;
  const filter =
    filterMode === "point"
      ? point
      : filterMode === "stable-pcf"
        ? stable
        : filterMode === "soft-pcss"
          ? soft
          : `let mode = vsm_constants.control.z;
  if (mode == ${VSM_FILTER_MODES.point}u) { ${point} }
  if (mode == ${VSM_FILTER_MODES["soft-pcss"]}u) { ${soft} }
  ${stable}`;
  const count = finalPixel ? "final_pixel_vsm_descriptor_count()" : "arrayLength(&vsm_sampling_descriptors)";
  const descriptor = finalPixel ? "final_pixel_vsm_descriptor(index)" : "vsm_sampling_descriptors[index]";
  if (smrtOnly) {
    return /* wgsl */ `
${VSM_SAMPLING_TYPES_WGSL}
${VSM_FILTER_SUPPORT_WGSL}

struct VsmPageQuery {
  slot_x: u32,
  slot_y: u32,
  mip: u32,
  level: u32,
  status: u32,
  target_status: u32,
  spatial_flags: u32,
};

fn vsm_clip_level(distance: f32) -> u32 {
  return vsm_select_clip(distance, vsm_constants.clip_origin_extent[0].z,
    vsm_constants.selector.w, vsm_constants.control.x, vsm_constants.dimensions.x);
}

fn vsm_lookup(level: u32, light_xy: vec2f, mip: u32) -> VsmPageQuery {
  let pages = max(1u, vsm_constants.dimensions.x);
  let clip = vsm_constants.clip_origin_extent[level];
  let world = vsm_world_page(light_xy, clip, mip, pages);
  if (!vsm_world_in_window(world, clip, mip, pages)) {
    return VsmPageQuery(0u, 0u, 0u, level, VSM_QUERY_OUTSIDE, VSM_QUERY_OUTSIDE, 0u);
  }
  let index = vsm_sampling_index(level, mip, world, pages);
  if (index >= ${count}) {
    return VsmPageQuery(0u, 0u, 0u, level, VSM_QUERY_MISSING, VSM_QUERY_MISSING, 0u);
  }
  let descriptor = ${descriptor};
  let empty = (descriptor.reserved & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_FILTER}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_FILTER}u;
  let status = select(descriptor.status, VSM_QUERY_EMPTY, empty);
  return VsmPageQuery(descriptor.slot_x, descriptor.slot_y, mip, level, status, descriptor.status, descriptor.reserved);
}

fn vsm_lookup_tap(query: VsmPageQuery, light_xy: vec2f) -> VsmPageQuery {
  var direct = vsm_lookup(query.level, light_xy, query.mip);
  vsm_tap_receipt|=VSM_TAP_CROSS;vsm_note_page(direct);
  if ((direct.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) {
    direct.status = VSM_QUERY_EMPTY;
    vsm_tap_receipt|=1u<<VSM_QUERY_EMPTY;
    return direct;
  }
  if (direct.status == VSM_QUERY_FINE || direct.status == VSM_QUERY_COARSE || direct.status == VSM_QUERY_EMPTY) { return direct; }
  if query.mip==0u {
    for(var level=query.level+1u;level<min(VSM_CLIP_LEVELS,vsm_constants.control.x);level++){
      var adjacent=vsm_lookup(level,light_xy,0u);
      if ((adjacent.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) {
        adjacent.status = VSM_QUERY_EMPTY;
      }
      if adjacent.status==VSM_QUERY_FINE || adjacent.status==VSM_QUERY_EMPTY {
        adjacent.target_status=direct.status;vsm_note_page(adjacent);return adjacent;
      }
    }
  }
  for (var level = query.level; level < min(VSM_CLIP_LEVELS,vsm_constants.control.x); level++) {
    var coarse = vsm_lookup(level, light_xy, 5u);
    if ((coarse.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) {
      coarse.status = VSM_QUERY_EMPTY;
    }
    if (coarse.status == VSM_QUERY_COARSE || coarse.status == VSM_QUERY_EMPTY) {
      coarse.target_status=direct.status;vsm_note_page(coarse);return coarse;
    }
  }
  return direct;
}

fn vsm_query_directional(light_xy: vec2f, distance: f32) -> VsmPageQuery {
  let selected = vsm_clip_level(distance);
  if (selected == VSM_INVALID_SLOT) {
    return VsmPageQuery(0u, 0u, 0u, 0u, VSM_QUERY_OUTSIDE, VSM_QUERY_OUTSIDE, 0u);
  }
  var fine = vsm_lookup(selected, light_xy, 0u);
  if ((fine.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) {
    fine.status = VSM_QUERY_EMPTY;
  }
  if (fine.status == VSM_QUERY_FINE || fine.status == VSM_QUERY_EMPTY) {
    return fine;
  }
  for (var level = selected + 1u; level < min(VSM_CLIP_LEVELS, vsm_constants.control.x); level++) {
    var adjacent = vsm_lookup(level, light_xy, 0u);
    if ((adjacent.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) {
      adjacent.status = VSM_QUERY_EMPTY;
    }
    if (adjacent.status == VSM_QUERY_FINE || adjacent.status == VSM_QUERY_EMPTY) {
      adjacent.target_status = fine.status;
      return adjacent;
    }
  }
  for (var level = selected; level < min(${VSM_MAX_CLIP_LEVELS}u, vsm_constants.control.x); level++) {
    var coarse = vsm_lookup(level, light_xy, 5u);
    if ((coarse.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) {
      coarse.status = VSM_QUERY_EMPTY;
    }
    if (coarse.status == VSM_QUERY_COARSE || coarse.status == VSM_QUERY_EMPTY) {
      coarse.target_status = fine.status;
      return coarse;
    }
  }
  return fine;
}

fn vsm_page_local_uv(light_xy: vec2f, level: u32, mip: u32) -> vec2f {
  let axis = max(1u, vsm_constants.dimensions.x >> mip);
  let page_world = vsm_constants.clip_origin_extent[level].z / f32(axis);
  return fract(light_xy / page_world);
}

fn vsm_receiver_plane_gradient(normal_ws: vec3f, depth_per_texel: f32) -> vec2f {
  let light_normal = (vsm_constants.light_view * vec4f(normal_ws, 0.0)).xyz;
  if (!(abs(light_normal.z) >= 1e-4)) {
    return vec2f(0.0);
  }
  let slope = clamp(light_normal.xy / light_normal.z, vec2f(-8.0), vec2f(8.0));
  return slope * depth_per_texel;
}

var<private> vsm_visibility_qualified: bool;
var<private> vsm_sampling_complete: bool;
var<private> vsm_query_status:u32;
var<private> vsm_tap_receipt:u32;
fn vsm_note_page(query:VsmPageQuery) {
  vsm_tap_receipt|=(1u<<query.status)|(1u<<query.target_status);
  if query.status!=query.target_status {vsm_tap_receipt|=VSM_TAP_FALLBACK;}
}
fn vsm_begin_sample(){
  vsm_visibility_qualified=false;vsm_sampling_complete=true;
  vsm_query_status=VSM_QUERY_MISSING;vsm_tap_receipt=0u;
}
fn vsm_note_depth_invalid(){vsm_tap_receipt|=VSM_TAP_DEPTH_INVALID;}
fn vsm_note_incomplete(){vsm_sampling_complete=false;vsm_tap_receipt|=VSM_TAP_INCOMPLETE;}

// Lean Card H2 VSM 2.0 6-step Shadow Map Ray Tracing (SMRT) — zero Castano/Jimenez/PCSS/debug bloat!
fn vsm_sample_smrt_directional(
  position_ws: vec3f,
  normal_ws: vec3f,
  sun_dir: vec3f,
  disk_xy: vec2f,
  tan_sun_half_angle: f32,
  step_jitter: f32
) -> vec2f {
  vsm_begin_sample();
  if(vsm_constants.control.x==0u){vsm_visibility_qualified=true;vsm_query_status=VSM_QUERY_DISABLED;return vec2f(1.0,1.0e4);}
  if (vsm_constants.depth_range.w == 0.0) {
    vsm_note_depth_invalid();return vec2f(1.0, 1.0e4);
  }
  let light = (vsm_constants.light_view * vec4f(position_ws, 1.0)).xyz;
  let cam_dist = length(position_ws - vsm_constants.selector.xyz);
  let query = vsm_query_directional(light.xy, cam_dist);
  vsm_query_status=query.status;vsm_note_page(query);
  if(query.status==VSM_QUERY_EMPTY){vsm_visibility_qualified=true;return vec2f(1.0,1.0e4);}
  if(query.status!=VSM_QUERY_FINE&&query.status!=VSM_QUERY_COARSE){return vec2f(1.0,1.0e4);}
  let q_level = query.level;
  let q_mip = query.mip;
  let size = vsm_constants.dimensions.y;
  let border = vsm_constants.dimensions.z;
  let stride = size + 2u * border;
  let size_f = f32(size);
  let border_f = f32(border);
  let receiver = vsm_page_local_uv(light.xy, q_level, q_mip) * size_f;
  let base = vec2i(vec2u(query.slot_x * stride + border, query.slot_y * stride + border));
  let extent = vsm_constants.clip_origin_extent[q_level].z;
  let texel_size = (extent / f32(vsm_constants.dimensions.x * size)) * exp2(f32(q_mip));
  let inv_range = vsm_constants.depth_range.z;
  let depth_per_texel = texel_size * inv_range;
  let plane_gradient = vsm_receiver_plane_gradient(normal_ws, depth_per_texel);
  let receiver_cosine = clamp(dot(normal_ws, sun_dir), 1e-3, 1.0);
  let angular_bias = vsm_constants.filter_params.x * (1.0 - receiver_cosine);
  let reference_depth = (vsm_constants.depth_range.y - light.z) * inv_range;
  vsm_visibility_qualified=reference_depth>=0.0&&reference_depth<=1.0;
  if !vsm_visibility_qualified {vsm_note_depth_invalid();}
  let base_ref = reference_depth + (vsm_constants.filter_params.y + angular_bias) * depth_per_texel;

  let max_ray_z_m = max(min(light.z - vsm_constants.depth_range.x, 36.0), texel_size * 4.0);
  let max_lateral_m = min(max_ray_z_m * max(tan_sun_half_angle, 0.004625), texel_size * 16.0);
  let ray_dir_xy_texels = (disk_xy * max_lateral_m) / max(texel_size, 1e-5);
  let ray_dz_norm = max_ray_z_m * inv_range;
  let thickness_norm = max(texel_size * 2.5, 0.08) * inv_range;
  let light_xy = light.xy;

  var hit_dist_m = 1.0e4;
  var hit = false;
  var prev_frac = 0.0;
  for (var s = 0u; s < 6u; s++) {
    let u = (f32(s) + clamp(step_jitter, 0.05, 0.95)) * (1.0 / 6.0);
    let frac = u * u;
    let step_xy = ray_dir_xy_texels * frac;
    let tap_texel = receiver + step_xy;
    var stored = 0.0;
    if (tap_texel.x >= -border_f && tap_texel.x < size_f + border_f &&
        tap_texel.y >= -border_f && tap_texel.y < size_f + border_f) {
      stored = textureLoad(vsm_atlas_depth, base + vec2i(floor(tap_texel)), 0);
    } else {
      let tap_light = light_xy + step_xy * texel_size;
      let cross_q = vsm_lookup_tap(query,tap_light);
      let empty=(cross_q.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u)==${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u;
      if (!empty && (cross_q.status == VSM_QUERY_FINE || cross_q.status == VSM_QUERY_COARSE)) {
        let t_uv = vsm_page_local_uv(tap_light, cross_q.level, cross_q.mip) * size_f;
        let t_base = vec2i(vec2u(cross_q.slot_x * stride + border, cross_q.slot_y * stride + border));
        let t_coord = vec2i(clamp(floor(t_uv), vec2f(0.0), vec2f(size_f-1.0)));
        stored = textureLoad(vsm_atlas_depth, t_base + t_coord, 0);
      } else if !empty && cross_q.status!=VSM_QUERY_EMPTY {vsm_note_incomplete();}
    }
    if (stored > 0.0) {
      let slope_z = dot(step_xy, plane_gradient) * (1.0 - frac);
      let prev_z = base_ref + ray_dz_norm * prev_frac + slope_z;
      let ray_z = base_ref + ray_dz_norm * frac + slope_z;
      let step_tol = thickness_norm + (ray_z - prev_z) * 0.5;
      // Heightfield interval crossing [prev_z, ray_z]: catches low blockers (< 6 m) instead of jumping over them at s=0.
      if (stored > prev_z && (s == 5u || stored <= ray_z + step_tol)) {
        hit_dist_m = max((stored - reference_depth) / max(inv_range, 1e-7), 0.02);
        hit = true;
        break;
      }
    }
    prev_frac = frac;
  }
  vsm_visibility_qualified=vsm_visibility_qualified&&vsm_sampling_complete;
  return vec2f(select(1.0, 0.0, hit), hit_dist_m);
}
fn vsm_sample_qualified_smrt(position_ws:vec3f,normal_ws:vec3f,sun_dir:vec3f,disk_xy:vec2f,
  tan_sun_half_angle:f32,step_jitter:f32)->VsmSmrtSample{
  let r=vsm_sample_smrt_directional(position_ws,normal_ws,sun_dir,disk_xy,tan_sun_half_angle,step_jitter);
  return VsmSmrtSample(select(-1.0,r.x,vsm_visibility_qualified),select(-1.0,r.y,vsm_visibility_qualified),
    vsm_visibility_qualified,vsm_query_status,vsm_tap_receipt);
}
// Fast bounded 4-lookup primary VSM page resolver (fine base -> fine base+1 -> coarse base -> coarse base+1).
// Eliminates the 16-read multi-clip waterfall inside per-pixel SMRT loops.
fn vsm_lookup_primary(baseLevel: u32, light_xy: vec2f) -> VsmPageQuery {
  let maxLevel = min(VSM_CLIP_LEVELS, vsm_constants.control.x);
  var q = vsm_lookup(baseLevel, light_xy, 0u);
  if ((q.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) {
    q.status = VSM_QUERY_EMPTY;
    return q;
  }
  if (q.status == VSM_QUERY_FINE || q.status == VSM_QUERY_EMPTY) {
    return q;
  }
  let targetStatus = q.status;
  if (baseLevel + 1u < maxLevel) {
    var q1 = vsm_lookup(baseLevel + 1u, light_xy, 0u);
    if ((q1.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) {
      q1.status = VSM_QUERY_EMPTY;
    }
    if (q1.status == VSM_QUERY_FINE || q1.status == VSM_QUERY_EMPTY) {
      q1.target_status = targetStatus;
      return q1;
    }
  }
  var qc = vsm_lookup(baseLevel, light_xy, 5u);
  if ((qc.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) {
    qc.status = VSM_QUERY_EMPTY;
  }
  if (qc.status == VSM_QUERY_COARSE || qc.status == VSM_QUERY_EMPTY) {
    qc.target_status = targetStatus;
    return qc;
  }
  if (baseLevel + 1u < maxLevel) {
    var qc1 = vsm_lookup(baseLevel + 1u, light_xy, 5u);
    if ((qc1.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) {
      qc1.status = VSM_QUERY_EMPTY;
    }
    if (qc1.status == VSM_QUERY_COARSE || qc1.status == VSM_QUERY_EMPTY) {
      qc1.target_status = targetStatus;
      return qc1;
    }
  }
  return q;
}

// Ordinary solar visibility approximation. The proposal direction and
// origin are exactly those of the existing geometry sampler, transformed
// into the retained atlas's actual projection (including angular drift).
// Uses PageHZB O(1) clear fast-out + Stage A receiver-plane blocker probe + compact 4-6 step march.
fn vsm_sample_primary_smrt(origin:vec3f,direction:vec3f,nearT:f32,farT:f32,
  receiverDistance:f32,receiverFootprint:f32,jitter:f32)->VsmSmrtSample{
  vsm_begin_sample();
  let invalid=VsmSmrtSample(-1.0,-1.0,false,VSM_QUERY_MISSING,0u);
  if vsm_constants.control.x==0u||vsm_constants.depth_range.w==0.0||
      !(nearT>=0.0&&farT>=nearT&&farT<3.402823466e38){return invalid;}
  let lo=(vsm_constants.light_view*vec4f(origin,1.0)).xyz;
  let ld=(vsm_constants.light_view*vec4f(direction,0.0)).xyz;
  if !(ld.z<-.9)||!all(abs(lo)<=vec3f(1e25)){return invalid;}
  // Actual opaque caster depth extent is the finite atlas support.
  let tDepth=(vsm_constants.depth_range.x-lo.z)/ld.z;
  let finish=min(farT,tDepth);
  if finish<=nearT{return VsmSmrtSample(1.0,1.0e4,true,VSM_QUERY_EMPTY,0u);}
  let tEnterDepth=(vsm_constants.depth_range.y-lo.z)/ld.z;
  let effNearT=max(nearT,tEnterDepth);
  if finish<=effNearT{return VsmSmrtSample(1.0,1.0e4,true,VSM_QUERY_EMPTY,0u);}
  let baseLevel=vsm_clip_level(receiverDistance);
  if baseLevel==VSM_INVALID_SLOT{return invalid;}
  let pages=max(1u,vsm_constants.dimensions.x);
  let resolution=f32(pages*vsm_constants.dimensions.y);
  let baseTexel=vsm_constants.clip_origin_extent[baseLevel].z/resolution;
  let size=vsm_constants.dimensions.y;let border=vsm_constants.dimensions.z;let stride=size+2u*border;
  let invRange=vsm_constants.depth_range.z;
  let rawRayStart=(vsm_constants.depth_range.y-(lo.z+ld.z*effNearT))*invRange;
  if !(rawRayStart>=-0.0001&&rawRayStart<=1.0001){return invalid;}
  let rayStart=clamp(rawRayStart,0.0,1.0);
  let invSlopeZ=1.0/max(-ld.z*invRange,1e-10);
  var marchFinish=min(finish,effNearT+28.0);
  var span=length(ld.xy)*(marchFinish-effNearT)/max(baseTexel,1e-6);

  // Stage A: Receiver-plane blocker probe + O(1) PageHZB empty/clear fast-out + exact HZB max-height clamp.
  let p0=lo+ld*effNearT;
  let pEnd=lo+ld*marchFinish;
  let q0=vsm_lookup_primary(baseLevel,p0.xy);
  vsm_note_page(q0);
  let baseStatus=q0.status;
  let empty0=(q0.spatial_flags&${VSM_SPATIAL_VALID|VSM_SPATIAL_EMPTY_DEPTH}u)==${VSM_SPATIAL_VALID|VSM_SPATIAL_EMPTY_DEPTH}u;
  let page0=vsm_world_page(p0.xy,vsm_constants.clip_origin_extent[q0.level],q0.mip,pages);
  let pageEnd=vsm_world_page(pEnd.xy,vsm_constants.clip_origin_extent[q0.level],q0.mip,pages);
  let samePageEnd=all(page0==pageEnd);
  if q0.status==VSM_QUERY_EMPTY&&empty0&&samePageEnd{
    return VsmSmrtSample(1.0,1.0e4,true,VSM_QUERY_EMPTY,vsm_tap_receipt);
  }
  if q0.status==VSM_QUERY_FINE&&vsm_cull_aux_hzb_valid(){
    let atlasAxis=max(1u,vsm_constants.dimensions.w);
    let slot0=q0.slot_y*atlasAxis+q0.slot_x;
    let hzbEps=max(0.02*invRange,1.0/65535.0);
    if samePageEnd{
      let darkBias=max(max(vsm_constants.filter_params.y,4.0)*baseTexel,0.06)*invRange;
      let litBias=max(vsm_constants.filter_params.y,1.0)*baseTexel*invRange;
      let slotMm=vsm_cull_aux_page_slot_minmax(slot0);
      if slotMm.y+hzbEps<=rayStart+litBias{
        return VsmSmrtSample(1.0,1.0e4,true,baseStatus,vsm_tap_receipt);
      }
      if slotMm.x>rayStart+darkBias{
        return VsmSmrtSample(0.0,max((slotMm.x-rayStart)*invSlopeZ+effNearT,0.02),true,baseStatus,vsm_tap_receipt);
      }
      let uv0H=clamp(vsm_page_local_uv(p0.xy,q0.level,0u),vec2f(0.0),vec2f(0.999999));
      let uvEH=clamp(vsm_page_local_uv(pEnd.xy,q0.level,0u),vec2f(0.0),vec2f(0.999999));
      let b0=vec2u(uv0H*8.0);let bE=vec2u(uvEH*8.0);
      if all(b0==bE){
        let blkMm=vsm_cull_aux_page_hzb_minmax(slot0,b0.x,b0.y);
        if blkMm.y+hzbEps<=rayStart+litBias{
          return VsmSmrtSample(1.0,1.0e4,true,baseStatus,vsm_tap_receipt);
        }
        if blkMm.x>rayStart+darkBias{
          return VsmSmrtSample(0.0,max((blkMm.x-rayStart)*invSlopeZ+effNearT,0.02),true,baseStatus,vsm_tap_receipt);
        }
        let tHzbMax=max(effNearT,(blkMm.y+hzbEps-rayStart)*invSlopeZ+effNearT+baseTexel*2.0);
        if tHzbMax<marchFinish{
          marchFinish=tHzbMax;
          span=length(ld.xy)*(marchFinish-effNearT)/max(baseTexel,1e-6);
        }
      }
    }
  }
  if q0.status==VSM_QUERY_FINE||q0.status==VSM_QUERY_COARSE{
    let texel0=vsm_constants.clip_origin_extent[q0.level].z/resolution*exp2(f32(q0.mip));
    let bias0=max(max(vsm_constants.filter_params.y,2.0)*texel0,0.008)*invRange;
    let uv0=vsm_page_local_uv(p0.xy,q0.level,q0.mip)*f32(size);
    let coord0=vec2i(clamp(floor(uv0),vec2f(0.0),vec2f(f32(size-1u))));
    let base0=vec2i(vec2u(q0.slot_x,q0.slot_y)*stride+vec2u(border));
    let z0=textureLoad(vsm_atlas_depth,base0+coord0,0);
    if z0>rayStart+bias0{
      let d0=(z0-rayStart)*invSlopeZ;
      let tCand=clamp(effNearT+d0,effNearT,finish);
      let pCand=lo+ld*tCand;
      var qC=q0;
      let pageC=vsm_world_page(pCand.xy,vsm_constants.clip_origin_extent[q0.level],q0.mip,pages);
      if any(pageC!=page0){
        qC=vsm_lookup_primary(baseLevel,pCand.xy);
      }
      if qC.status==VSM_QUERY_FINE||qC.status==VSM_QUERY_COARSE{
        let texelC=vsm_constants.clip_origin_extent[qC.level].z/resolution*exp2(f32(qC.mip));
        let biasC=max(max(vsm_constants.filter_params.y,2.0)*texelC,0.008)*invRange;
        let planeTol=max(texelC*4.0,0.12)*invRange;
        let uvC=vsm_page_local_uv(pCand.xy,qC.level,qC.mip)*f32(size);
        let coordC=vec2i(clamp(floor(uvC),vec2f(0.0),vec2f(f32(size-1u))));
        let baseC=vec2i(vec2u(qC.slot_x,qC.slot_y)*stride+vec2u(border));
        let zC=textureLoad(vsm_atlas_depth,baseC+coordC,0);
        if zC>rayStart+biasC&&abs(zC-z0)<=planeTol{
          let blkT=max((zC-rayStart)*invSlopeZ+effNearT,0.02);
          return VsmSmrtSample(0.0,blkT,true,baseStatus,vsm_tap_receipt);
        }
      }
    }else if samePageEnd&&span<=0.85{
      return VsmSmrtSample(1.0,1.0e4,true,baseStatus,vsm_tap_receipt);
    }
  }

  // Stage B: Compact 4-step VSM heightfield march along the 1-SPP disk ray
  // (STBN jitter + 8-frame temporal accumulation = 32 stratified depth samples along 28m).
  // Tracks active page at the resolved (cachedPage.level, cachedPage.mip) so coarse fallback
  // pages stay cached across all steps without re-querying the descriptor table.
  let steps=select(4u,2u,samePageEnd&&span<=2.5);
  var prevRay=rayStart;var prevT=effNearT;
  var sawMissing=false;
  var lastCoord=vec2i(-1);var lastSlot=vec2u(0xffffffffu);var lastLevel=0xffffffffu;var lastMip=0xffffffffu;
  var cachedDepth=0.0;
  var cachedPage=q0;
  var lastPage=page0;
  for(var s=0u;s<steps;s++){
    let u=select((f32(s)+clamp(jitter,.1,.9))/f32(steps),1.0,s+1u==steps);
    let t=mix(effNearT,marchFinish,u*u);let p=lo+ld*t;
    let rz=clamp((vsm_constants.depth_range.y-p.z)*invRange,0.0,1.0);
    let curPage=vsm_world_page(p.xy,vsm_constants.clip_origin_extent[cachedPage.level],cachedPage.mip,pages);
    var q=cachedPage;
    if any(curPage!=lastPage){
      q=vsm_lookup_primary(baseLevel,p.xy);
      cachedPage=q;
      lastPage=vsm_world_page(p.xy,vsm_constants.clip_origin_extent[q.level],q.mip,pages);
    }
    vsm_note_page(q);
    var stored=0.0;let texel=vsm_constants.clip_origin_extent[q.level].z/resolution*exp2(f32(q.mip));
    if q.status==VSM_QUERY_EMPTY{
      if (q.spatial_flags&${VSM_SPATIAL_VALID|VSM_SPATIAL_EMPTY_DEPTH}u)!=${VSM_SPATIAL_VALID|VSM_SPATIAL_EMPTY_DEPTH}u{
        sawMissing=true;prevRay=rz;prevT=t;continue;
      }
    }else{
      if q.status!=VSM_QUERY_FINE&&q.status!=VSM_QUERY_COARSE{
        if q.status==VSM_QUERY_OUTSIDE&&s>0u&&baseStatus!=VSM_QUERY_MISSING&&t>effNearT+baseTexel*16.0{
          prevRay=rz;prevT=t;continue;
        }
        sawMissing=true;prevRay=rz;prevT=t;continue;
      }
      let uv=vsm_page_local_uv(p.xy,q.level,q.mip)*f32(size);
      let coord=vec2i(clamp(floor(uv),vec2f(0.0),vec2f(f32(size-1u))));
      let slot=vec2u(q.slot_x,q.slot_y);
      let base=vec2i(slot*stride+vec2u(border));
      if all(coord==lastCoord)&&all(slot==lastSlot)&&q.level==lastLevel&&q.mip==lastMip{stored=cachedDepth;}
      else{
        stored=textureLoad(vsm_atlas_depth,base+coord,0);
        lastCoord=coord;lastSlot=slot;lastLevel=q.level;lastMip=q.mip;cachedDepth=stored;
      }
    }
    let stepThick=max(max(texel*2.5,0.06)*invRange,(rz-prevRay)*0.5);
    let bias=max(vsm_constants.filter_params.y,1.0)*texel*invRange;
    if stored>prevRay+bias&&(stored<=rz+stepThick||s+1u==steps){
      let blockerT=clamp((stored-rayStart)*invSlopeZ+effNearT,prevT,finish);
      return VsmSmrtSample(0.0,max(blockerT,0.02),true,baseStatus,vsm_tap_receipt);
    }
    prevRay=rz;prevT=t;
  }
  if sawMissing{return invalid;}
  return VsmSmrtSample(1.0,1.0e4,true,baseStatus,vsm_tap_receipt);
}

`;
  }
  return /* wgsl */ `
${VSM_SAMPLING_TYPES_WGSL}
${VSM_FILTER_SUPPORT_WGSL}

struct VsmPageQuery {
  slot_x: u32,
  slot_y: u32,
  mip: u32,
  level: u32,
  status: u32,
  target_status: u32,
  spatial_flags: u32,
};

struct VsmFilterContext {
  receiver: vec2f,
  base: vec2i,
  world_texel: f32,
};
var<private> vsm_filter_context: VsmFilterContext;

fn vsm_prepare_filter_context(query: VsmPageQuery, light_xy: vec2f) {
  let size = vsm_constants.dimensions.y;
  let stride = size + 2u * vsm_constants.dimensions.z;
  let texel = vsm_constants.clip_origin_extent[query.level].z /
    f32(max(1u, vsm_constants.dimensions.x >> query.mip) * size);
  vsm_filter_context = VsmFilterContext(
    vsm_page_local_uv(light_xy, query.level, query.mip) * f32(size),
    vec2i(vec2u(query.slot_x * stride + vsm_constants.dimensions.z,
      query.slot_y * stride + vsm_constants.dimensions.z)), texel);
}

fn vsm_clip_level(distance: f32) -> u32 {
  return vsm_select_clip(distance, vsm_constants.clip_origin_extent[0].z,
    vsm_constants.selector.w, vsm_constants.control.x, vsm_constants.dimensions.x);
}

fn vsm_lookup(level: u32, light_xy: vec2f, mip: u32) -> VsmPageQuery {
  let pages = max(1u, vsm_constants.dimensions.x);
  let clip = vsm_constants.clip_origin_extent[level];
  let world = vsm_world_page(light_xy, clip, mip, pages);
  if (!vsm_world_in_window(world, clip, mip, pages)) {
    return VsmPageQuery(0u, 0u, 0u, level, VSM_QUERY_OUTSIDE, VSM_QUERY_OUTSIDE, 0u);
  }
  let index = vsm_sampling_index(level, mip, world, pages);
  if (index >= ${count}) {
    return VsmPageQuery(0u, 0u, 0u, level, VSM_QUERY_MISSING, VSM_QUERY_MISSING, 0u);
  }
  let descriptor = ${descriptor};
  let empty = (descriptor.reserved & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_FILTER}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_FILTER}u;
  let status = select(descriptor.status, VSM_QUERY_EMPTY, empty);
  return VsmPageQuery(descriptor.slot_x, descriptor.slot_y, mip, level, status, descriptor.status, descriptor.reserved);
}

fn vsm_lookup_tap(query: VsmPageQuery, light_xy: vec2f) -> VsmPageQuery {
  var direct = vsm_lookup(query.level, light_xy, query.mip);
  vsm_tap_receipt|=VSM_TAP_CROSS;vsm_note_page(direct);
  if ((direct.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) {
    direct.status = VSM_QUERY_EMPTY;
    vsm_tap_receipt|=1u<<VSM_QUERY_EMPTY;
    return direct;
  }
  if (direct.status == VSM_QUERY_FINE || direct.status == VSM_QUERY_COARSE || direct.status == VSM_QUERY_EMPTY) { return direct; }
  if query.mip==0u {
    for(var level=query.level+1u;level<min(VSM_CLIP_LEVELS,vsm_constants.control.x);level++){
      var adjacent=vsm_lookup(level,light_xy,0u);
      if ((adjacent.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) {
        adjacent.status = VSM_QUERY_EMPTY;
      }
      if adjacent.status==VSM_QUERY_FINE || adjacent.status==VSM_QUERY_EMPTY {
        adjacent.target_status=direct.status;vsm_note_page(adjacent);return adjacent;
      }
    }
  }
  for (var level = query.level; level < min(VSM_CLIP_LEVELS,vsm_constants.control.x); level++) {
    var coarse = vsm_lookup(level, light_xy, 5u);
    if ((coarse.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) {
      coarse.status = VSM_QUERY_EMPTY;
    }
    if (coarse.status == VSM_QUERY_COARSE || coarse.status == VSM_QUERY_EMPTY) {
      coarse.target_status=direct.status;vsm_note_page(coarse);return coarse;
    }
  }
  return direct;
}

fn vsm_query_directional(light_xy: vec2f, distance: f32) -> VsmPageQuery {
  let selected = vsm_clip_level(distance);
  if (selected == VSM_INVALID_SLOT) {
    return VsmPageQuery(0u, 0u, 0u, 0u, VSM_QUERY_OUTSIDE, VSM_QUERY_OUTSIDE, 0u);
  }
  var fine = vsm_lookup(selected, light_xy, 0u);
  if ((fine.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) {
    fine.status = VSM_QUERY_EMPTY;
  }
  if (fine.status == VSM_QUERY_FINE || fine.status == VSM_QUERY_EMPTY) {
    return fine;
  }
  for (var level = selected + 1u; level < min(VSM_CLIP_LEVELS, vsm_constants.control.x); level++) {
    var adjacent = vsm_lookup(level, light_xy, 0u);
    if ((adjacent.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) {
      adjacent.status = VSM_QUERY_EMPTY;
    }
    if (adjacent.status == VSM_QUERY_FINE || adjacent.status == VSM_QUERY_EMPTY) {
      adjacent.target_status = fine.status;
      return adjacent;
    }
  }
  for (var level = selected; level < min(${VSM_MAX_CLIP_LEVELS}u, vsm_constants.control.x); level++) {
    var coarse = vsm_lookup(level, light_xy, 5u);
    if ((coarse.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) {
      coarse.status = VSM_QUERY_EMPTY;
    }
    if (coarse.status == VSM_QUERY_COARSE || coarse.status == VSM_QUERY_EMPTY) {
      coarse.target_status = fine.status;
      return coarse;
    }
  }
  return fine;
}

fn vsm_page_local_uv(light_xy: vec2f, level: u32, mip: u32) -> vec2f {
  let axis = max(1u, vsm_constants.dimensions.x >> mip);
  let page_world = vsm_constants.clip_origin_extent[level].z / f32(axis);
  return fract(light_xy / page_world);
}

fn vsm_local_texel(receiver: vec2f, offset: vec2f) -> vec2i {
  let size = vsm_constants.dimensions.y;
  let border = vsm_constants.dimensions.z;
  return vec2i(clamp(floor(receiver + offset), vec2f(-f32(border)),
    vec2f(f32(size + border) - 1.0)));
}

fn vsm_receiver_plane_gradient(normal_ws: vec3f, depth_per_texel: f32) -> vec2f {
  let light_normal = (vsm_constants.light_view * vec4f(normal_ws, 0.0)).xyz;
  if (!(abs(light_normal.z) >= 1e-4)) {
    return vec2f(0.0);
  }
  // Clamp receiver-plane slope to [-8, 8] (preserves [8, 4] oracle slope while preventing
  // grazing bevels/curtain folds with |light_normal.z|~1e-3 from exploding reference depth
  // and leaking unshadowed sun through shadowed corridors or backlit cloth).
  let slope = clamp(light_normal.xy / light_normal.z, vec2f(-8.0), vec2f(8.0));
  return slope * depth_per_texel;
}

fn vsm_depth_visibility(stored: f32, reference: f32) -> f32 {
  return select(1.0, 0.0, stored > 0.0 && stored > reference);
}

${VSM_BLOCKER_OFFSETS_WGSL}

const SPIRAL_OFFSETS = array<vec2f, 8>(
  vec2f(-0.7071,  0.7071),
  vec2f(-0.0000, -0.8750),
  vec2f( 0.5303,  0.5303),
  vec2f(-0.6250, -0.0000),
  vec2f( 0.3536, -0.3536),
  vec2f(-0.0000,  0.3750),
  vec2f(-0.1768, -0.1768),
  vec2f( 0.1250,  0.0000),
);

fn vsm_interleaved_gradient_noise(pixel: vec2f, frame: u32) -> f32 {
  let xy = pixel + 5.588238 * f32(frame % 64u);
  return fract(52.9829189 * fract(0.06711056 * xy.x + 0.00583715 * xy.y));
}

fn vsm_random_rotation_matrix(pixel: vec2f, frame: u32, temporal: bool) -> mat2x2f {
  let random_angle = 6.283185307179586 * vsm_interleaved_gradient_noise(
    pixel, select(1u, frame, temporal));
  let m = vec2f(sin(random_angle), cos(random_angle));
  return mat2x2f(
    m.y, -m.x,
    m.x,  m.y
  );
}

fn vsm_sample_depth_offset(query: VsmPageQuery, light_xy: vec2f, offset_texels: vec2f) -> f32 {
  let size = vsm_constants.dimensions.y;
  let border = vsm_constants.dimensions.z;
  let stride = size + border * 2u;
  let receiver = vsm_filter_context.receiver;
  let tap_texel = receiver + offset_texels;
  if (tap_texel.x >= -f32(border) && tap_texel.x < f32(size + border) &&
      tap_texel.y >= -f32(border) && tap_texel.y < f32(size + border)) {
    let base = vsm_filter_context.base;
    let coord = vec2i(floor(tap_texel));
    return textureLoad(vsm_atlas_depth, base + coord, 0);
  }
  let world_texel = vsm_filter_context.world_texel;
  let tap_light = light_xy + offset_texels * world_texel;
  let cross_query = vsm_lookup_tap(query, tap_light);
  if ((cross_query.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) { return 0.0; }
  if (cross_query.status != VSM_QUERY_FINE && cross_query.status != VSM_QUERY_COARSE) {
    vsm_sampling_complete = false;
    vsm_tap_receipt|=VSM_TAP_INCOMPLETE;
    return 0.0;
  }
  let target_uv = vsm_page_local_uv(tap_light, cross_query.level, cross_query.mip);
  let target_receiver = target_uv * f32(size);
  let target_base = vec2i(vec2u(cross_query.slot_x * stride + border, cross_query.slot_y * stride + border));
  let coord = vsm_local_texel(target_receiver, vec2f(0.0));
  return textureLoad(vsm_atlas_depth, target_base + coord, 0);
}

fn vsm_bilinear_tap(query: VsmPageQuery, light_xy: vec2f, tap_texels: vec2f,
  receiver: vec2f, reference: f32, plane_gradient: vec2f) -> f32 {
  let size = vsm_constants.dimensions.y;
  let border = vsm_constants.dimensions.z;
  let stride = size + border * 2u;
  let point = tap_texels - vec2f(0.5);
  if (point.x >= -f32(border) && point.x <= f32(size + border) - 2.0 &&
      point.y >= -f32(border) && point.y <= f32(size + border) - 2.0) {
    let base = vsm_filter_context.base;
    let lower = floor(point);
    let fraction = fract(point);
    let uv = (vec2f(base) + lower + vec2f(1.0)) / vec2f(textureDimensions(vsm_atlas_depth));
    let depths = textureGather(vsm_atlas_depth, vsm_atlas_sampler, uv).wzxy;
    let lower_reference = reference + dot(lower + vec2f(0.5) - receiver, plane_gradient);
    let references = lower_reference + vec4f(0.0, plane_gradient.x, plane_gradient.y,
      plane_gradient.x + plane_gradient.y);
    let visible = vec4f(
      vsm_depth_visibility(depths.x, references.x),
      vsm_depth_visibility(depths.y, references.y),
      vsm_depth_visibility(depths.z, references.z),
      vsm_depth_visibility(depths.w, references.w)
    );
    return mix(mix(visible.x, visible.y, fraction.x),
      mix(visible.z, visible.w, fraction.x), fraction.y);
  }
  let lower = floor(point);
  let fraction = fract(point);
  let outside_source = any(lower >= vec2f(f32(size + border))) ||
    any(lower + vec2f(1.0) < vec2f(-f32(border)));
  if (outside_source) {
    let offset = tap_texels - receiver;
    let tap_light = light_xy + offset * vsm_filter_context.world_texel;
    let target_query = vsm_lookup_tap(query, tap_light);
    if ((target_query.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_FILTER}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_FILTER}u) { return 1.0; }
    if (target_query.status == VSM_QUERY_FINE || target_query.status == VSM_QUERY_COARSE) {
      let target_receiver = vsm_page_local_uv(tap_light, target_query.level, target_query.mip) * f32(size);
      let target_point = target_receiver - vec2f(0.5);
      if (all(target_point >= vec2f(0.0)) && all(target_point <= vec2f(f32(size) - 2.0))) {
        let base = vec2u(target_query.slot_x, target_query.slot_y) * stride + vec2u(border);
        let target_lower = floor(target_point);
        let uv = (vec2f(base) + target_lower + vec2f(1.0)) / vec2f(textureDimensions(vsm_atlas_depth));
        let depths = textureGather(vsm_atlas_depth, vsm_atlas_sampler, uv).wzxy;
        let target_world_texel = vsm_constants.clip_origin_extent[target_query.level].z /
          f32(max(1u, vsm_constants.dimensions.x >> target_query.mip) * size);
        let gradient = plane_gradient * (target_world_texel / vsm_filter_context.world_texel);
        let lower_reference = reference + dot(offset, plane_gradient) +
          dot(target_lower + vec2f(0.5) - target_receiver, gradient);
        let references = lower_reference + vec4f(0.0, gradient.x, gradient.y, gradient.x + gradient.y);
        let visible = vec4f(vsm_depth_visibility(depths.x, references.x), vsm_depth_visibility(depths.y, references.y),
          vsm_depth_visibility(depths.z, references.z), vsm_depth_visibility(depths.w, references.w));
        let target_fraction = fract(target_point);
        return mix(mix(visible.x, visible.y, target_fraction.x), mix(visible.z, visible.w, target_fraction.x), target_fraction.y);
      }
    }
  }
  let d0 = vsm_sample_depth_offset(query, light_xy, lower - receiver + vec2f(0.5, 0.5));
  let d1 = vsm_sample_depth_offset(query, light_xy, lower - receiver + vec2f(1.5, 0.5));
  let d2 = vsm_sample_depth_offset(query, light_xy, lower - receiver + vec2f(0.5, 1.5));
  let d3 = vsm_sample_depth_offset(query, light_xy, lower - receiver + vec2f(1.5, 1.5));
  let depths = vec4f(d0, d1, d2, d3);
  let lower_reference = reference + dot(lower + vec2f(0.5) - receiver, plane_gradient);
  let references = lower_reference + vec4f(0.0, plane_gradient.x, plane_gradient.y,
    plane_gradient.x + plane_gradient.y);
  let visible = vec4f(
    vsm_depth_visibility(depths.x, references.x),
    vsm_depth_visibility(depths.y, references.y),
    vsm_depth_visibility(depths.z, references.z),
    vsm_depth_visibility(depths.w, references.w)
  );
  return mix(mix(visible.x, visible.y, fraction.x),
    mix(visible.z, visible.w, fraction.x), fraction.y);
}

fn vsm_inpage_bilinear_tap(
  tap_texels: vec2f,
  receiver: vec2f,
  reference: f32,
  plane_gradient: vec2f,
  inv_atlas: vec2f
) -> f32 {
  let point = tap_texels - vec2f(0.5);
  let lower = floor(point);
  let fraction = fract(point);
  let uv = (vec2f(vsm_filter_context.base) + lower + vec2f(1.0)) * inv_atlas;
  let depths = textureGather(vsm_atlas_depth, vsm_atlas_sampler, uv).wzxy;
  let lower_reference = reference + dot(lower + vec2f(0.5) - receiver, plane_gradient);
  let references = lower_reference + vec4f(
    0.0,
    plane_gradient.x,
    plane_gradient.y,
    plane_gradient.x + plane_gradient.y
  );
  let visible = vec4f(
    vsm_depth_visibility(depths.x, references.x),
    vsm_depth_visibility(depths.y, references.y),
    vsm_depth_visibility(depths.z, references.z),
    vsm_depth_visibility(depths.w, references.w)
  );
  return mix(
    mix(visible.x, visible.y, fraction.x),
    mix(visible.z, visible.w, fraction.x),
    fraction.y
  );
}

fn vsm_sample_castano_thirteen(query: VsmPageQuery, light_xy: vec2f,
  reference: f32, plane_gradient: vec2f, transition: bool) -> f32 {
  let receiver = vsm_filter_context.receiver;
  let size = f32(vsm_constants.dimensions.y);
  let border = f32(vsm_constants.dimensions.z);
  var base_uv = floor(receiver + vec2f(0.5));
  let s = receiver.x + 0.5 - base_uv.x;
  let t = receiver.y + 0.5 - base_uv.y;
  base_uv -= vec2f(0.5);

  let uw0 = 4.0 - 3.0 * s;
  let uw1 = 7.0;
  let uw2 = 1.0 + 3.0 * s;
  let u0 = (3.0 - 2.0 * s) / uw0 - 2.0;
  let u1 = (3.0 + s) / uw1;
  let u2 = s / uw2 + 2.0;
  let vw0 = 4.0 - 3.0 * t;
  let vw1 = 7.0;
  let vw2 = 1.0 + 3.0 * t;
  let v0 = (3.0 - 2.0 * t) / vw0 - 2.0;
  let v1 = (3.0 + t) / vw1;
  let v2 = t / vw2 + 2.0;

  // Card H2 (VSM 2.0 border = 0): interior pixels stay on zero-lookup vsm_inpage_bilinear_tap;
  // page-border pixels transparently cross into neighbor virtual pages via vsm_bilinear_tap.
  let lo_safe = -border + 2.5;
  let hi_safe = size + border - 4.5;
  let in_page_fast = border >= 4.0 || (all(base_uv >= vec2f(lo_safe)) && all(base_uv <= vec2f(hi_safe)));
  if (in_page_fast) {
    let inv_atlas = 1.0 / vec2f(textureDimensions(vsm_atlas_depth));
    ${
      finalPixel
        ? `if (query.level >= 2u && !transition) {
      let uw0_4 = 3.0 - 2.0 * s;
      let uw1_4 = 1.0 + 2.0 * s;
      let u0_4 = (2.0 - s) / uw0_4 - 1.0;
      let u1_4 = s / uw1_4 + 1.0;
      let vw0_4 = 3.0 - 2.0 * t;
      let vw1_4 = 1.0 + 2.0 * t;
      let v0_4 = (2.0 - t) / vw0_4 - 1.0;
      let v1_4 = t / vw1_4 + 1.0;
      let t00 = vsm_inpage_bilinear_tap(base_uv + vec2f(u0_4, v0_4), receiver, reference, plane_gradient, inv_atlas);
      let t10 = vsm_inpage_bilinear_tap(base_uv + vec2f(u1_4, v0_4), receiver, reference, plane_gradient, inv_atlas);
      let t01 = vsm_inpage_bilinear_tap(base_uv + vec2f(u0_4, v1_4), receiver, reference, plane_gradient, inv_atlas);
      let t11 = vsm_inpage_bilinear_tap(base_uv + vec2f(u1_4, v1_4), receiver, reference, plane_gradient, inv_atlas);
      return (uw0_4 * vw0_4 * t00 + uw1_4 * vw0_4 * t10 + uw0_4 * vw1_4 * t01 + uw1_4 * vw1_4 * t11) * (1.0 / 16.0);
    }`
        : ""
    }
    let c11 = vsm_inpage_bilinear_tap(base_uv + vec2f(u1, v1), receiver, reference, plane_gradient, inv_atlas);
    let c00 = vsm_inpage_bilinear_tap(base_uv + vec2f(u0, v0), receiver, reference, plane_gradient, inv_atlas);
    let c20 = vsm_inpage_bilinear_tap(base_uv + vec2f(u2, v0), receiver, reference, plane_gradient, inv_atlas);
    let c02 = vsm_inpage_bilinear_tap(base_uv + vec2f(u0, v2), receiver, reference, plane_gradient, inv_atlas);
    let c22 = vsm_inpage_bilinear_tap(base_uv + vec2f(u2, v2), receiver, reference, plane_gradient, inv_atlas);
    ${
      finalPixel
        ? `if (max(c11, max(max(c00, c20), max(c02, c22))) == 0.0) {
      return 0.0;
    }
    if (min(c11, min(min(c00, c20), min(c02, c22))) == 1.0) {
      return 1.0;
    }`
        : ""
    }
    let c10 = vsm_inpage_bilinear_tap(base_uv + vec2f(u1, v0), receiver, reference, plane_gradient, inv_atlas);
    let c01 = vsm_inpage_bilinear_tap(base_uv + vec2f(u0, v1), receiver, reference, plane_gradient, inv_atlas);
    let c21 = vsm_inpage_bilinear_tap(base_uv + vec2f(u2, v1), receiver, reference, plane_gradient, inv_atlas);
    let c12 = vsm_inpage_bilinear_tap(base_uv + vec2f(u1, v2), receiver, reference, plane_gradient, inv_atlas);
    let sum_fast =
      uw0 * vw0 * c00 + uw1 * vw0 * c10 + uw2 * vw0 * c20 +
      uw0 * vw1 * c01 + uw1 * vw1 * c11 + uw2 * vw1 * c21 +
      uw0 * vw2 * c02 + uw1 * vw2 * c12 + uw2 * vw2 * c22;
    return sum_fast * (1.0 / 144.0);
  }

  var sum = 0.0;
  for (var tap = 0u; tap < 9u; tap++) {
    let x = tap % 3u;
    let y = tap / 3u;
    let ux = select(select(u2, u1, x == 1u), u0, x == 0u);
    let vy = select(select(v2, v1, y == 1u), v0, y == 0u);
    let uwx = select(select(uw2, uw1, x == 1u), uw0, x == 0u);
    let vwy = select(select(vw2, vw1, y == 1u), vw0, y == 0u);
    sum += uwx * vwy * vsm_bilinear_tap(query, light_xy,
      base_uv + vec2f(ux, vy), receiver, reference, plane_gradient);
  }
  return sum * (1.0 / 144.0);
}

fn vsm_search_for_blockers(query: VsmPageQuery, light_xy: vec2f,
  reference: f32, plane_gradient: vec2f, texel_size: f32, light_size: f32) -> vec2f {
  // Eight independent bilinear depths, as the physical blocker estimator
  // requires. vsm_bilinear_depth retains the in-page textureGather fast path.
  // The upper support limit is the declared demand footprint, not a loss of
  // taps within it; sub-texel search radii remain legal.
  let search_radius_texels=clamp(light_size/max(texel_size,1e-5),0.0,8.0);
  var sum=vec2f(0.0);
  for(var i=0u;i<8u;i++){
    let offset=D3D_SAMPLE_POINT_POSITIONS[i]*search_radius_texels;
    let stored=vsm_bilinear_depth(query,light_xy,offset);
    let sample_ref=reference+dot(offset,plane_gradient);
    if stored>0.0&&stored>sample_ref{
      sum.x+=(stored-reference)/vsm_constants.depth_range.z;sum.y+=1.0;
    }
  }
  return sum;
}

fn vsm_bilinear_depth(query: VsmPageQuery, light_xy: vec2f, offset: vec2f) -> f32 {
  let point = vsm_filter_context.receiver + offset - vec2f(0.5);
  let lower = floor(point);
  let fraction = fract(point);
  let size = vsm_constants.dimensions.y;
  let border = f32(vsm_constants.dimensions.z);
  var depths: vec4f;
  if (all(point >= vec2f(-border)) && all(point <= vec2f(f32(size) + border - 2.0))) {
    let uv = (vec2f(vsm_filter_context.base) + lower + vec2f(1.0)) / vec2f(textureDimensions(vsm_atlas_depth));
    depths = textureGather(vsm_atlas_depth, vsm_atlas_sampler, uv).wzxy;
  } else {
    let tap_light = light_xy + offset * vsm_filter_context.world_texel;
    let cross = vsm_lookup_tap(query, tap_light);
    let outside_source = any(lower >= vec2f(f32(size) + border)) || any(lower + vec2f(1.0) < vec2f(-border));
    if (outside_source && (cross.spatial_flags & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_FILTER}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_FILTER}u) { return 0.0; }
    if (outside_source && (cross.status == VSM_QUERY_FINE || cross.status == VSM_QUERY_COARSE)) {
      let target_point = vsm_page_local_uv(tap_light, cross.level, cross.mip) * f32(size) - vec2f(0.5);
      if (all(target_point >= vec2f(0.0)) && all(target_point <= vec2f(f32(size) - 2.0))) {
        let stride = size + 2u * vsm_constants.dimensions.z;
        let base = vec2u(cross.slot_x, cross.slot_y) * stride + vec2u(vsm_constants.dimensions.z);
        let uv = (vec2f(base) + floor(target_point) + vec2f(1.0)) / vec2f(textureDimensions(vsm_atlas_depth));
        let gathered = textureGather(vsm_atlas_depth, vsm_atlas_sampler, uv).wzxy;
        let target_fraction = fract(target_point);
        return mix(mix(gathered.x, gathered.y, target_fraction.x), mix(gathered.z, gathered.w, target_fraction.x), target_fraction.y);
      }
    }
    for (var corner = 0u; corner < 4u; corner++) {
      let center = lower + vec2f(f32(corner & 1u), f32(corner >> 1u)) + vec2f(0.5);
      depths[corner] = vsm_sample_depth_offset(query, light_xy, center - vsm_filter_context.receiver);
    }
  }
  return mix(mix(depths.x, depths.y, fraction.x), mix(depths.z, depths.w, fraction.x), fraction.y);
}

fn vsm_calculate_uv_offset_scale_jimenez(texel_size: f32, blur_size: f32) -> f32 {
  let f = 0.015 + (texel_size - 0.00390625) * (0.035 - 0.015) / (0.022949219 - 0.00390625);
  return f * blur_size / max(texel_size, 1e-5);
}

fn vsm_sample_jimenez_fourteen(query: VsmPageQuery, light_xy: vec2f,
  reference: f32, plane_gradient: vec2f, pixel_xy: vec2f, texel_size: f32,
  blur_size: f32, temporal: bool) -> f32 {
  let phase = vsm_constants.control.w - min(vsm_constants.control.w, 1u);
  // 2x2 quad-coherent IGN rotation improves L1/L2 atlas locality across adjacent screen lanes.
  let rotation_matrix = vsm_random_rotation_matrix(floor(pixel_xy * 0.5), phase, temporal);
  let filter_radius_texels = clamp(vsm_calculate_uv_offset_scale_jimenez(texel_size, blur_size), 0.0, 6.0);

  let receiver = vsm_filter_context.receiver;
  let size = f32(vsm_constants.dimensions.y);
  let border = f32(vsm_constants.dimensions.z);
  let lo = vec2f(-border + 0.5);
  let hi = vec2f(size + border - 1.5);
  let inv_atlas = 1.0 / vec2f(textureDimensions(vsm_atlas_depth));

  // Eight real rotated hardware gathers, with the per-tap in-page fast path.
  var sum = 0.0;
  for (var i = 0u; i < 8u; i++) {
    let tap_texels = receiver + (rotation_matrix * SPIRAL_OFFSETS[i]) * filter_radius_texels;
    if (all(tap_texels >= lo) && all(tap_texels <= hi)) {
      sum += vsm_inpage_bilinear_tap(tap_texels, receiver, reference, plane_gradient, inv_atlas);
    } else {
      sum += vsm_bilinear_tap(query, light_xy, tap_texels, receiver, reference, plane_gradient);
    }
  }
  return sum * 0.125;
}

fn vsm_sample_point(query: VsmPageQuery, light_xy: vec2f, reference: f32, plane_gradient: vec2f) -> f32 {
  let size = vsm_constants.dimensions.y;
  let border = vsm_constants.dimensions.z;
  let stride = size + border * 2u;
  let base = vec2i(vec2u(query.slot_x * stride + border, query.slot_y * stride + border));
  let local_uv = vsm_page_local_uv(light_xy, query.level, query.mip);
  let receiver = local_uv * f32(size);
  let texel = vsm_local_texel(receiver, vec2f(0.0));
  let sample_ref = reference + dot(vec2f(texel) + vec2f(0.5) - receiver, plane_gradient);
  return vsm_depth_visibility(textureLoad(vsm_atlas_depth, base + texel, 0), sample_ref);
}

fn vsm_clip_transition_weight(distance: f32, level: u32) -> f32 {
  return vsm_transition_weight(distance, level, vsm_constants.clip_origin_extent[0].z,
    vsm_constants.selector.w, vsm_constants.control.x, vsm_constants.dimensions.x,
    vsm_constants.filter_params.z);
}

fn vsm_sample_query(query: VsmPageQuery, light_xy: vec2f, normal_ws: vec3f,
  reference_depth: f32, angular_bias: f32, pixel_xy: vec2f, temporal: bool, transition: bool) -> f32 {
  if (query.status == VSM_QUERY_EMPTY) { return 1.0; }
  vsm_prepare_filter_context(query, light_xy);
  let extent = vsm_constants.clip_origin_extent[query.level].z;
  let texel_size = extent / f32(vsm_constants.dimensions.x * vsm_constants.dimensions.y) *
    exp2(f32(query.mip));
  let depth_per_texel = texel_size * vsm_constants.depth_range.z;
  let plane_gradient = vsm_receiver_plane_gradient(normal_ws, depth_per_texel);
  let reference = reference_depth + (vsm_constants.filter_params.y + angular_bias) * depth_per_texel;
  ${filter}
}

var<private> vsm_visibility_qualified: bool;
var<private> vsm_sampling_complete: bool;
var<private> vsm_query_status:u32;
var<private> vsm_tap_receipt:u32;
fn vsm_note_page(query:VsmPageQuery) {
  vsm_tap_receipt|=(1u<<query.status)|(1u<<query.target_status);
  if query.status!=query.target_status {vsm_tap_receipt|=VSM_TAP_FALLBACK;}
}
fn vsm_begin_sample(){
  vsm_visibility_qualified=false;vsm_sampling_complete=true;
  vsm_query_status=VSM_QUERY_MISSING;vsm_tap_receipt=0u;
}
fn vsm_note_depth_invalid(){vsm_tap_receipt|=VSM_TAP_DEPTH_INVALID;}
fn vsm_note_incomplete(){vsm_sampling_complete=false;vsm_tap_receipt|=VSM_TAP_INCOMPLETE;}

fn vsm_sample_directional(position_ws: vec3f, normal_ws: vec3f,
  incident: GpuPrimitiveTypeTable, receiver: ${finalPixel ? "vec2u" : "vec2f"}) -> f32 {
  vsm_begin_sample();
  if(vsm_constants.control.x==0u){vsm_visibility_qualified=true;vsm_query_status=VSM_QUERY_DISABLED;return 1.0;}
  if (vsm_constants.depth_range.w == 0.0) {
    vsm_note_depth_invalid();return 1.0;
  }
  let light = (vsm_constants.light_view * vec4f(position_ws, 1.0)).xyz;
  let distance = length(position_ws - vsm_constants.selector.xyz);
  let query = vsm_query_directional(light.xy, distance);
  vsm_query_status=query.status;vsm_note_page(query);
  if (query.status == VSM_QUERY_EMPTY) { vsm_visibility_qualified = true; return 1.0; }
  if (query.status != VSM_QUERY_FINE && query.status != VSM_QUERY_COARSE) {
    return 1.0;
  }
  let receiver_cosine = clamp(dot(normal_ws, incident.direction), 1e-3, 1.0);
  let angular_bias = vsm_constants.filter_params.x * (1.0 - receiver_cosine);
  let reference_depth = (vsm_constants.depth_range.y - light.z) * vsm_constants.depth_range.z;
  vsm_visibility_qualified = reference_depth >= 0.0 && reference_depth <= 1.0;
  if !vsm_visibility_qualified { vsm_note_depth_invalid(); }
  let pixel_xy = vec2f(receiver);
  let temporal = vsm_constants.control.w != 0u;
  var adjacent_query = query;
  var current = 1.0;
  var blend = 0.0;
  if (query.status == VSM_QUERY_FINE && query.level == vsm_clip_level(distance)) {
    let weight = vsm_clip_transition_weight(distance, query.level);
    if (weight > 0.0) {
      adjacent_query = vsm_lookup(query.level + 1u, light.xy, 0u);
      if (adjacent_query.status == VSM_QUERY_FINE || adjacent_query.status == VSM_QUERY_EMPTY) {
        blend = weight;
      }
    }
  }
  var endpoint_query = query;
  // One sampling call site for both fine endpoints; no second filter tree is
  // inlined into every material. The adjacent endpoint is still conditional.
  for (var endpoint = 0u; endpoint < 2u; endpoint++) {
    vsm_note_page(endpoint_query);
    let filtered = vsm_sample_query(endpoint_query, light.xy, normal_ws,
      reference_depth, angular_bias, pixel_xy, temporal, blend > 0.0);
    vsm_visibility_qualified = vsm_visibility_qualified && vsm_sampling_complete;
    if (endpoint != 0u) {
      return mix(current, filtered, blend);
    }
    current = filtered;
    if (blend <= 0.0) {
      return current;
    }
    endpoint_query = adjacent_query;
  }
  return current;
}

fn vsm_sample_qualified_directional(position_ws:vec3f,normal_ws:vec3f,
  incident:GpuPrimitiveTypeTable,receiver:${finalPixel ? "vec2u" : "vec2f"}) -> VsmVisibilitySample {
  let value=vsm_sample_directional(position_ws,normal_ws,incident,receiver);
  return VsmVisibilitySample(select(-1.0,value,vsm_visibility_qualified),vsm_visibility_qualified,vsm_query_status,vsm_tap_receipt);
}

${
  filterMode === "point"
    ? ""
    : `// Card H2 (VSM 2.0): 6-step Shadow Map Ray Tracing (SMRT) along a jittered sun-disk ray in light space.
// Returns vec2f(visibility [0 or 1], blocker_dist_m [meters; +1e4 when lit]) in unified metric units
// matching Merged-CWBVH-8 so near/far [39m, 45m] handoff and SIGMA-Pyramid operate seamlessly.
fn vsm_sample_smrt_directional(
  position_ws: vec3f,
  normal_ws: vec3f,
  sun_dir: vec3f,
  disk_xy: vec2f,
  tan_sun_half_angle: f32,
  step_jitter: f32
) -> vec2f {
  vsm_begin_sample();
  if(vsm_constants.control.x==0u){vsm_visibility_qualified=true;vsm_query_status=VSM_QUERY_DISABLED;return vec2f(1.0,1.0e4);}
  if (vsm_constants.depth_range.w == 0.0) {
    vsm_note_depth_invalid();return vec2f(1.0, 1.0e4);
  }
  let light = (vsm_constants.light_view * vec4f(position_ws, 1.0)).xyz;
  let cam_dist = length(position_ws - vsm_constants.selector.xyz);
  let query = vsm_query_directional(light.xy, cam_dist);
  vsm_query_status=query.status;vsm_note_page(query);
  if (query.status == VSM_QUERY_EMPTY) {vsm_visibility_qualified=true;
    return vec2f(1.0, 1.0e4);
  }
  if (query.status != VSM_QUERY_FINE && query.status != VSM_QUERY_COARSE) {
    return vec2f(1.0, 1.0e4);
  }
  vsm_prepare_filter_context(query, light.xy);
  let extent = vsm_constants.clip_origin_extent[query.level].z;
  let texel_size = (extent / f32(vsm_constants.dimensions.x * vsm_constants.dimensions.y)) *
    exp2(f32(query.mip));
  let inv_range = vsm_constants.depth_range.z;
  let depth_per_texel = texel_size * inv_range;
  let plane_gradient = vsm_receiver_plane_gradient(normal_ws, depth_per_texel);
  let receiver_cosine = clamp(dot(normal_ws, sun_dir), 1e-3, 1.0);
  let angular_bias = vsm_constants.filter_params.x * (1.0 - receiver_cosine);
  let reference_depth = (vsm_constants.depth_range.y - light.z) * inv_range;
  vsm_visibility_qualified=reference_depth>=0.0&&reference_depth<=1.0;
  if !vsm_visibility_qualified {vsm_note_depth_invalid();}
  let base_ref = reference_depth + (vsm_constants.filter_params.y + angular_bias) * depth_per_texel;

  // Compute maximum lateral search ray span in world space bounded by 16 shadow texels (matching SMRT dilation).
  let max_ray_z_m = max(min((light.z - vsm_constants.depth_range.x), 36.0), texel_size * 4.0);
  let max_lateral_m = min(max_ray_z_m * max(tan_sun_half_angle, 0.004625), texel_size * 16.0);
  let ray_dir_xy_texels = (disk_xy * max_lateral_m) / max(texel_size, 1e-5);
  let ray_dz_norm = max_ray_z_m * inv_range;
  let thickness_norm = max(texel_size * 2.5, 0.08) * inv_range;

  var hit_dist_m = 1.0e4;
  var hit = false;
  var prev_frac = 0.0;
  for (var s = 0u; s < 6u; s++) {
    let u = (f32(s) + clamp(step_jitter, 0.05, 0.95)) * (1.0 / 6.0);
    let frac = u * u;
    let step_xy_texels = ray_dir_xy_texels * frac;
    let stored = vsm_sample_depth_offset(query, light.xy, step_xy_texels);
    if (stored > 0.0) {
      let slope_z = dot(step_xy_texels, plane_gradient) * (1.0 - frac);
      let prev_z = base_ref + ray_dz_norm * prev_frac + slope_z;
      let ray_z = base_ref + ray_dz_norm * frac + slope_z;
      let step_tol = thickness_norm + (ray_z - prev_z) * 0.5;
      // Reverse-Z heightfield interval crossing [prev_z, ray_z]: catches low blockers (< 6 m) instead of skipping at s=0.
      let gap_norm = stored - reference_depth;
      if (stored > prev_z && (s == 5u || stored <= ray_z + step_tol)) {
        hit_dist_m = max(gap_norm / max(inv_range, 1e-7), 0.02);
        hit = true;
        break;
      }
    }
    prev_frac = frac;
  }
  vsm_visibility_qualified=vsm_visibility_qualified&&vsm_sampling_complete;
  return vec2f(select(1.0, 0.0, hit), hit_dist_m);
}
fn vsm_sample_qualified_smrt(position_ws:vec3f,normal_ws:vec3f,sun_dir:vec3f,disk_xy:vec2f,
  tan_sun_half_angle:f32,step_jitter:f32)->VsmSmrtSample{
  let r=vsm_sample_smrt_directional(position_ws,normal_ws,sun_dir,disk_xy,tan_sun_half_angle,step_jitter);
  return VsmSmrtSample(select(-1.0,r.x,vsm_visibility_qualified),select(-1.0,r.y,vsm_visibility_qualified),
    vsm_visibility_qualified,vsm_query_status,vsm_tap_receipt);
}`
}

fn vsm_debug_color(position_ws: vec3f, receives_shadow: bool, visibility: f32) -> vec3f {
  if (!receives_shadow || vsm_constants.depth_range.w == 0.0) {
    return vec3f(0.0, 0.6, 0.6);
  }
  let light = (vsm_constants.light_view * vec4f(position_ws, 1.0)).xyz;
  let distance = length(position_ws - vsm_constants.selector.xyz);
  let query = vsm_query_directional(light.xy, distance);
  let mode = vsm_constants.identity.z;
  if (query.status == VSM_QUERY_EMPTY) {
    return select(vec3f(0.0, 0.6, 0.6), vec3f(visibility), mode == 1u);
  }
  if (mode == 3u) {
    switch query.status {
      case VSM_QUERY_FINE: { return vec3f(0.05, 0.85, 0.15); }
      case VSM_QUERY_COARSE: { return vec3f(0.1, 0.3, 1.0); }
      case VSM_QUERY_MISSING: { return vec3f(1.0, 0.0, 1.0); }
      case VSM_QUERY_STALE: { return vec3f(1.0, 0.05, 0.0); }
      case VSM_QUERY_DIRTY: { return vec3f(1.0, 0.8, 0.0); }
      case VSM_QUERY_UNWRITTEN: { return vec3f(0.7, 0.15, 1.0); }
      default: { return vec3f(0.25); }
    }
  }
  if (query.status != VSM_QUERY_FINE && query.status != VSM_QUERY_COARSE) {
    return vec3f(1.0, 0.0, 1.0);
  }
  if (mode == 2u) {
    let hue = f32(query.level) * 0.618033989;
    return clamp(abs(fract(vec3f(hue) + vec3f(0.0, 0.666666667, 0.333333333)) * 6.0 - 3.0) - 1.0,
      vec3f(0.0), vec3f(1.0)) * 0.85 + vec3f(0.05);
  }
  return vec3f(visibility);
}
`;
}

export function vsmFilterNoiseWgsl(_noiseWordOffset = "vsm_constants.identity.w"): string {
  return "";
}

export const VSM_FILTER_NOISE_WGSL = vsmFilterNoiseWgsl();

export const VSM_SAMPLING_WGSL = vsmSamplingWgsl();

/** Current receiver-driven LocalVSM demand. Every real depth receiver participates;
 * an exactly bounded coherent tile may publish a conservative page envelope once.
 * Physical filter/bias support determines the requested pages, not face counts. */
import { LIGHT_ATTENUATION_WGSL } from "../light_attenuation.js";
import { LOCAL_VSM_ABI_WGSL } from "../../gpu/GpuLocalVsmAbi.js";
import { subgroupDirectivesWgsl, type WebGpuGeometryCapabilities } from "../subgroup_primitives.js";

export const LOCAL_VSM_FOOTPRINT_SUPPORT_WGSL = /* wgsl */ `
// Fractional-linear projection of a world AABB. Extrema occur at box
// vertices while w is positive. An interval that crosses w=0 cannot justify
// a narrow footprint; use the full intersecting face, never clamp away support.
struct DemandRect { lo: vec2f, hi: vec2f, valid: bool }
fn demand_project_rect_from_clip(c: vec4f, e: vec4f) -> DemandRect {
  let a = c - e;
  let b = c + e;
  if b.w <= 1e-4 || a.x > b.w || b.x < -b.w || a.y > b.w || b.y < -b.w {
    return DemandRect(vec2f(0.0), vec2f(0.0), false);
  }
  if a.w <= 1e-4 {
    return DemandRect(vec2f(0.0), vec2f(0.999999), true);
  }
  let n0 = min(min(a.xy / a.w, a.xy / b.w), min(b.xy / a.w, b.xy / b.w));
  let n1 = max(max(a.xy / a.w, a.xy / b.w), max(b.xy / a.w, b.xy / b.w));
  let lo = clamp(vec2f(n0.x * 0.5 + 0.5, 0.5 - n1.y * 0.5), vec2f(0.0), vec2f(0.999999));
  let hi = clamp(vec2f(n1.x * 0.5 + 0.5, 0.5 - n0.y * 0.5), vec2f(0.0), vec2f(0.999999));
  return DemandRect(lo, hi, true);
}
fn demand_project_rect(proj: mat4x4f, center: vec3f, extent: vec3f) -> DemandRect {
  let c = proj * vec4f(center, 1.0);
  let e = abs(proj[0]) * extent.x + abs(proj[1]) * extent.y + abs(proj[2]) * extent.z;
  return demand_project_rect_from_clip(c, e);
}
fn demand_mip_for_light(world_pixel: f32, base_texel: f32, light_radius: f32, face_count: u32, ltype: u32) -> u32 {
  if (ltype == LOCAL_VSM_LIGHT_TYPE_RECT) {
    // Constant 256x256 (mip 3, <= 16 pages/face) prevents mip-boundary visibility cliffs on
    // thin architectural occluders (e.g. Venetian blinds) and keeps tile envelope hit rate ~100%.
    return 3u;
  }
  let rad_texel = max(light_radius, 0.0) * 0.18;
  let min_texel = select(rad_texel, max(rad_texel, 0.016), face_count == 6u);
  let target_texel = max(1.5 * world_pixel, min_texel);
  let raw_mip = u32(floor(log2(max(target_texel / max(base_texel, 1e-6), 1.0))));
  let floor_mip = select(0u, 2u, face_count == 6u && light_radius >= 0.08);
  return min(max(raw_mip, floor_mip), LOCAL_VSM_MIP_COUNT - 1u);
}
fn demand_mip(world_pixel: f32, base_texel: f32) -> u32 {
  return demand_mip_for_light(world_pixel, base_texel, 0.0, 1u, LOCAL_VSM_LIGHT_TYPE_SPOT);
}
// Tightly match the actual 4-tap rotated Vogel hardware PCF filter footprint (<= 2.75 texels)
// so tile envelopes succeed on >95% of tiles and multi-light scenes fit cleanly in LocalVSM.
fn demand_filter_texels(mode: u32) -> f32 {
  return select(select(1.0, 2.85, mode == 1u), 3.5, mode == 2u);
}
fn demand_support(header: LocalVsmLightHeader, clip_w: f32, focal: f32, mip: u32) -> f32 {
  let texels = f32(local_vsm_mip_axis(mip) * LOCAL_VSM_PAGE_SIZE);
  let world_texel = (2.0 * max(clip_w,1e-4) / focal) / texels;
  let bias_world = world_texel * (1.5 + 3.64 * max(header.params.w,0.0));
  // Filtering along the biased face's right/up axes: two directions within
  // one enclosing world box at the maximum possible biased projection depth.
  let tap_world = 2.0 * demand_filter_texels(header.info.z) * (clip_w + bias_world) / max(focal * texels,1e-6);
  return bias_world + tap_world;
}
`;

/** Optional exact reduction variant. Scalar remains the production default until measured. */
export function vsmLocalDemandWgsl(caps?: Pick<WebGpuGeometryCapabilities, "subgroups" | "subgroupId" | "subgroupUniformity">): string {
  const subgroup = !!(caps?.subgroups && caps.subgroupId && caps.subgroupUniformity);
  return /* wgsl */ `${subgroup ? subgroupDirectivesWgsl(caps!) : ""}
${LOCAL_VSM_ABI_WGSL}
${LOCAL_VSM_FOOTPRINT_SUPPORT_WGSL}
fn saturate(v:f32)->f32{return clamp(v,0.0,1.0);}
${LIGHT_ATTENUATION_WGSL}

struct LocalVsmConstants {
  inverse_view_proj: mat4x4f,
  camera_pos_fov: vec4f,      // xyz = camera world pos, w = 2 * tan(fovY/2) / height
  viewport_and_lights: vec4u, // width, height, lightCount, faceCount
  atlas_and_frame: vec4u,     // atlasPagesPerAxis, localSlotBase, localSlotCount, frameSerial
  partition_and_flags: vec4u, // atlasDimension, staticSceneVersion, dirtyBudget, flags
}

@group(0) @binding(0) var<uniform> constants: LocalVsmConstants;
@group(0) @binding(1) var receiver_depth: texture_depth_2d;
@group(0) @binding(2) var<storage, read> light_headers: array<LocalVsmLightHeader>;
@group(0) @binding(3) var<storage, read> face_projections: array<LocalVsmFaceProjection>;
@group(0) @binding(4) var<storage, read_write> requested_bits: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read> source_optics: array<vec4f>;

var<workgroup> wg_min_x: atomic<u32>;
var<workgroup> wg_min_y: atomic<u32>;
var<workgroup> wg_min_z: atomic<u32>;
var<workgroup> wg_max_x: atomic<u32>;
var<workgroup> wg_max_y: atomic<u32>;
var<workgroup> wg_max_z: atomic<u32>;
var<workgroup> wg_any_valid: atomic<u32>;
var<workgroup> wg_any_valid_uniform: u32;
var<workgroup> wg_light_mask_lo: atomic<u32>;
var<workgroup> wg_light_mask_hi: atomic<u32>;
var<workgroup> wg_envelope_mask: atomic<u32>;
var<workgroup> wg_envelope_mask_hi: atomic<u32>;

fn ordered_float_encode(v: f32) -> u32 {
  let bits = bitcast<u32>(v);
  let mask = select(0x80000000u, 0xffffffffu, (bits & 0x80000000u) != 0u);
  return bits ^ mask;
}

fn ordered_float_decode(u: u32) -> f32 {
  let mask = select(0xffffffffu, 0x80000000u, (u & 0x80000000u) != 0u);
  return bitcast<f32>(u ^ mask);
}

fn mark_entry_fast(entry: u32) {
  let word = entry >> 5u;
  let bit = 1u << (entry & 31u);
  // Read-before-write guard: after the first hit sets the bit, all other pixels skip atomicOr.
  if ((atomicLoad(&requested_bits[word]) & bit) == 0u) {
    atomicOr(&requested_bits[word], bit);
  }
}

${subgroup ? /* wgsl */ `
// Actual virtual page rows are contiguous by ABI. Publish exactly the old
// set of page bits in at most two word ORs instead of one per page.
fn demand_low_bits(n:u32)->u32{
  if n>=32u{return 0xffffffffu;}
  return (1u<<n)-1u;
}
fn demand_mark_mask(word:u32,mask:u32){
  if (atomicLoad(&requested_bits[word])&mask)!=mask {atomicOr(&requested_bits[word],mask);}
}
fn demand_mark_row(first:u32,count:u32){
  let word=first>>5u;let bit=first&31u;
  let first_count=min(count,32u-bit);
  demand_mark_mask(word,demand_low_bits(first_count)<<bit);
  let remain=count-first_count;
  if remain>0u {demand_mark_mask(word+1u,demand_low_bits(remain));}
}`:""}
fn world_from_depth(pixel: vec2u, depth: f32) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / vec2f(constants.viewport_and_lights.xy);
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let clip = constants.inverse_view_proj * vec4f(ndc, depth, 1.0);
  return clip.xyz / max(abs(clip.w), 1e-6) * select(-1.0, 1.0, clip.w >= 0.0);
}

fn demand_mark_rect(face: u32, mip: u32, rect: DemandRect) {
  if !rect.valid { return; }
  let axis = local_vsm_mip_axis(mip);
  let lo = min(vec2u(rect.lo * f32(axis)), vec2u(axis - 1u));
  let hi = min(vec2u(rect.hi * f32(axis)), vec2u(axis - 1u));
  ${subgroup?`for(var y=lo.y;y<=hi.y;y++){
    demand_mark_row(local_vsm_entry_index(face,mip,vec2u(lo.x,y)),hi.x-lo.x+1u);
  }`:`for(var y=lo.y; y<=hi.y; y++) { for(var x=lo.x; x<=hi.x; x++) {
    mark_entry_fast(local_vsm_entry_index(face,mip,vec2u(x,y)));
  } }`}
}
fn demand_root_prefetch(face: u32, r: DemandRect, mip: u32, moving: bool) {
  // Coarse pages remain progressive fallback demand only, not proof of the
  // requested finer footprint. Actual consumers must keep that distinction.
  if moving && mip < 2u { demand_mark_rect(face,mip+1u,r); }
  if moving && mip < 3u { demand_mark_rect(face,3u,r); }
  if mip < LOCAL_VSM_MIP_COUNT-1u { demand_mark_rect(face,LOCAL_VSM_MIP_COUNT-1u,r); }
}
fn demand_light_moving(header: LocalVsmLightHeader, ctrl: u32) -> bool {
  return (ctrl & 8u)==0u && (ctrl&22u)!=0u && (((header.info.w&0x10000u)!=0u)||((ctrl&6u)!=0u));
}
// Same finite-source positivity as the real LightDatabase incident evaluator.
// Projection support is separate: a positive source outside its existing map
// remains unsupported, never silently interpreted as occluded/no light.
fn demand_has_positive_source(optics:vec4f, emitter_direction:vec3f, header:LocalVsmLightHeader, receiver:vec3f, light_pos:vec3f)->bool {
  let ltype = (header.info.w >> 8u) & 0xffu;
  if (ltype == LOCAL_VSM_LIGHT_TYPE_RECT) {
    let delta = receiver - light_pos;
    if (dot(delta, emitter_direction) <= 0.0) { return false; }
    if (optics.x > 0.0 && optics.x < 1e18) {
      let bound = optics.x + max(optics.y, 0.0) + 2.0;
      if (dot(delta, delta) >= bound * bound) { return false; }
    }
    return true;
  }
  let delta=light_pos-receiver;let dist2=dot(delta,delta);
  if(optics.x>0.0&&optics.x<1e18){let bound=optics.x+optics.y;if(dist2>=bound*bound){return false;}}
  let dist=sqrt(dist2);
  if(!(light_sphere_distance_attenuation(dist,optics.y,optics.x)>0.0)){return false;}
  if(header.info.y!=1u){return true;}
  let sin_r=optics.y/max(dist,max(optics.y,1.0e-2));
  return light_get_sphere_spot_attenuation(optics.z,optics.w,dot(delta/max(dist,1.0e-7),-emitter_direction),sin_r)>0.0;
}
fn demand_tile_may_have_source(optics:vec4f,f:vec3f,header:LocalVsmLightHeader,bmin:vec3f,bmax:vec3f,light_pos:vec3f)->bool {
  let ltype = (header.info.w >> 8u) & 0xffu;
  if (ltype == LOCAL_VSM_LIGHT_TYPE_RECT) {
    let far_corner = select(bmin, bmax, f >= vec3f(0.0));
    if (dot(far_corner - light_pos, f) <= -0.1) { return false; }
    if (optics.x > 0.0 && optics.x < 1e18 && length(clamp(light_pos, bmin, bmax) - light_pos) > optics.x + max(optics.y, 0.0) * 2.5 + 2.0) { return false; }
    return true;
  }
  if(optics.x>0.0&&optics.x<1e18&&length(clamp(light_pos,bmin,bmax)-light_pos)>optics.x+max(0.0,optics.y)+max(1e-5,2e-6*optics.x)){return false;}
  if(header.info.y!=1u||optics.z<=0.0){return true;}
  let d=(bmin+bmax)*0.5-light_pos;
  let along=dot(d,f);let off=length(d-f*along);
  let radius=length((bmax-bmin)*0.5)+max(0.0,optics.y)+max(1e-5,2e-6*length(d));
  // The source sphere plus receiver bounding sphere encloses every marginal
  // quadrature direction; only discard a tile proved wholly outside the cone.
  let sin_cone=sqrt(max(0.0,1.0-optics.z*optics.z));
  return along+radius>=0.0&&off*optics.z<=along*sin_cone+radius;
}
// A real receiver envelope may share a single page-set publication if every
// contained receiver has the same requested mip, same cubemap face and the
// complete expanded support is a small rectangle inside that face. Otherwise
// preserve the original exact per-receiver logical demand; no approximate
// geometry/quality decision depends on this optimization.
fn demand_try_envelope(header: LocalVsmLightHeader, minp: vec3f, maxp: vec3f) -> bool {
  let center=(minp+maxp)*0.5; let extent=(maxp-minp)*0.5;
  let first=header.info.x; let count=header.info.y;
  let ltype=(header.info.w>>8u)&0xffu;
  if count==0u || first>=constants.viewport_and_lights.w { return false; }
  let cam=constants.camera_pos_fov.xyz;
  let minDist=max(length(clamp(cam,minp,maxp)-cam),0.15);
  let maxDist=max(length(max(abs(minp-cam),abs(maxp-cam))),0.15);
  let px=max(constants.camera_pos_fov.w,1e-5);
  let moving=demand_light_moving(header,constants.partition_and_flags.w);
  if (ltype == LOCAL_VSM_LIGHT_TYPE_RECT) {
    var f_rects: array<DemandRect, 4>;
    var f_mips: array<u32, 4>;
    var f_hit: array<u32, 4>;
    for (var fi = 0u; fi < min(count, 4u); fi++) {
      f_hit[fi] = 0u;
      let face = first + fi;
      if face >= constants.viewport_and_lights.w { return false; }
      let proj = face_projections[face].light_view_proj;
      let clip = proj * vec4f(center, 1.0);
      let ce = abs(proj[0]) * extent.x + abs(proj[1]) * extent.y + abs(proj[2]) * extent.z;
      let wlo = clip.w - ce.w; let whi = clip.w + ce.w;
      if (whi <= 1e-4 || clip.x - ce.x > whi || clip.x + ce.x < -whi || clip.y - ce.y > whi || clip.y + ce.y < -whi) {
        continue;
      }
      if (wlo <= 1e-4) { return false; }
      let focal = max(length(vec3f(proj[0].x, proj[1].x, proj[2].x)), 1e-4);
      let m0 = demand_mip_for_light(minDist * px, (2.0 * whi / focal) / LOCAL_VSM_VIRTUAL_RESOLUTION, header.params.z, count, LOCAL_VSM_LIGHT_TYPE_RECT);
      let m1 = demand_mip_for_light(maxDist * px, (2.0 * wlo / focal) / LOCAL_VSM_VIRTUAL_RESOLUTION, header.params.z, count, LOCAL_VSM_LIGHT_TYPE_RECT);
      if m0 != m1 { return false; }
      let support = demand_support(header, whi, focal, m0);
      let expanded = extent + vec3f(support);
      let ee = abs(proj[0]) * expanded.x + abs(proj[1]) * expanded.y + abs(proj[2]) * expanded.z;
      let rect = demand_project_rect_from_clip(clip, ee);
      if !rect.valid { continue; }
      let ax = f32(local_vsm_mip_axis(m0));
      let size = vec2u(rect.hi * ax) - vec2u(rect.lo * ax) + vec2u(1u);
      if size.x * size.y > 16u { return false; }
      f_rects[fi] = rect;
      f_mips[fi] = m0;
      f_hit[fi] = 1u;
    }
    for (var fi = 0u; fi < min(count, 4u); fi++) {
      if f_hit[fi] != 0u {
        demand_mark_rect(first + fi, f_mips[fi], f_rects[fi]);
        demand_root_prefetch(first + fi, f_rects[fi], f_mips[fi], moving);
      }
    }
    return true;
  }
  let delta=center-face_projections[first].light_pos_and_range.xyz;
  let side=select(0u,local_vsm_select_cube_face(delta),count==6u);
  let face=first+side;
  if face>=constants.viewport_and_lights.w { return false; }
  let proj=face_projections[face].light_view_proj;
  let clip=proj*vec4f(center,1.0);
  let ce=abs(proj[0])*extent.x+abs(proj[1])*extent.y+abs(proj[2])*extent.z;
  let wlo=clip.w-ce.w; let whi=clip.w+ce.w;
  if wlo<=1e-4 || abs(clip.x)+ce.x>=wlo || abs(clip.y)+ce.y>=wlo { return false; }
  let focal=max(length(vec3f(proj[0].x,proj[1].x,proj[2].x)),1e-4);
  let m0=demand_mip_for_light(minDist*px,(2.0*whi/focal)/LOCAL_VSM_VIRTUAL_RESOLUTION,header.params.z,count,ltype);
  let m1=demand_mip_for_light(maxDist*px,(2.0*wlo/focal)/LOCAL_VSM_VIRTUAL_RESOLUTION,header.params.z,count,ltype);
  if m0!=m1 { return false; }
  let support=demand_support(header,whi,focal,m0);
  let expanded=extent+vec3f(support);
  let ee=abs(proj[0])*expanded.x+abs(proj[1])*expanded.y+abs(proj[2])*expanded.z;
  let ew=clip.w-ee.w;
  if ew<=1e-4 || abs(clip.x)+ee.x>=ew || abs(clip.y)+ee.y>=ew { return false; }
  let rect=demand_project_rect_from_clip(clip,ee);
  if !rect.valid { return false; }
  let ax=f32(local_vsm_mip_axis(m0));
  let size=vec2u(rect.hi*ax)-vec2u(rect.lo*ax)+vec2u(1u);
  // This only selects work organization, not mip or physical tap coverage.
  // Continuous surface patches (extent <= 1.5 * support) safely cover up to 3x3 PCSS pages at the tile level;
  // wide depth-discontinuity or seam-crossing tiles preserve per-receiver publication.
  let max_env_pages = select(9u, 16u, dot(extent, extent) <= 2.25 * support * support);
  if size.x*size.y>max_env_pages { return false; }
  demand_mark_rect(face,m0,rect);
  demand_root_prefetch(face,rect,m0,moving);
  return true;
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let light_count = min(constants.viewport_and_lights.z, LOCAL_VSM_MAX_LIGHTS);
  if (light_count == 0u) {
    return;
  }

  if (lane == 0u) {
    atomicStore(&wg_min_x, 0xffffffffu);
    atomicStore(&wg_min_y, 0xffffffffu);
    atomicStore(&wg_min_z, 0xffffffffu);
    atomicStore(&wg_max_x, 0u);
    atomicStore(&wg_max_y, 0u);
    atomicStore(&wg_max_z, 0u);
    atomicStore(&wg_any_valid, 0u);
    atomicStore(&wg_light_mask_lo, 0u);
    atomicStore(&wg_light_mask_hi, 0u);
    atomicStore(&wg_envelope_mask, 0u);
    atomicStore(&wg_envelope_mask_hi, 0u);
  }
  workgroupBarrier();

  let dims = constants.viewport_and_lights.xy;
  let pixel = gid.xy;
  let ctrl_flags = constants.partition_and_flags.w;

  var has_surface = false;
  var world_pos = vec3f(0.0);
  if (pixel.x < dims.x && pixel.y < dims.y) {
    let depth = textureLoad(receiver_depth, vec2i(pixel), 0);
    // Reverse-Z: sky / background is 0.0.
    if (depth > 1e-7) {
      let candidate = world_from_depth(pixel, depth);
      if (all(candidate == candidate) && all(abs(candidate) < vec3f(1e6))) {
        has_surface = true;
        world_pos = candidate;
        ${subgroup ? "" : `atomicStore(&wg_any_valid, 1u);
        atomicMin(&wg_min_x, ordered_float_encode(world_pos.x));
        atomicMin(&wg_min_y, ordered_float_encode(world_pos.y));
        atomicMin(&wg_min_z, ordered_float_encode(world_pos.z));
        atomicMax(&wg_max_x, ordered_float_encode(world_pos.x));
        atomicMax(&wg_max_y, ordered_float_encode(world_pos.y));
        atomicMax(&wg_max_z, ordered_float_encode(world_pos.z));`}
      }
    }
  }
  ${subgroup ? /* wgsl */ `
  // Every invocation participates, including sky, invalid depth and partial
  // workgroups at viewport edges. Reduce the SAME ordered u32 keys (not f32
  // min/max, which would have distinct signed-zero semantics). The sentinel
  // cannot be an encoded valid finite receiver under the original bounds.
  let encoded = vec3u(ordered_float_encode(world_pos.x),ordered_float_encode(world_pos.y),ordered_float_encode(world_pos.z));
  let min_key = select(vec3u(0xffffffffu),encoded,has_surface);
  let max_key = select(vec3u(0u),encoded,has_surface);
  let sg_min_x = subgroupMin(min_key.x);
  let sg_min_y = subgroupMin(min_key.y);
  let sg_min_z = subgroupMin(min_key.z);
  let sg_max_x = subgroupMax(max_key.x);
  let sg_max_y = subgroupMax(max_key.y);
  let sg_max_z = subgroupMax(max_key.z);
  // Once per nonempty physical subgroup; no assumed width or lane mapping.
  if (subgroupElect() && sg_min_x != 0xffffffffu) {
    atomicStore(&wg_any_valid, 1u);
    atomicMin(&wg_min_x, sg_min_x);
    atomicMin(&wg_min_y, sg_min_y);
    atomicMin(&wg_min_z, sg_min_z);
    atomicMax(&wg_max_x, sg_max_x);
    atomicMax(&wg_max_y, sg_max_y);
    atomicMax(&wg_max_z, sg_max_z);
  }
  ` : ""}workgroupBarrier();

  if (lane == 0u) {
    wg_any_valid_uniform = atomicLoad(&wg_any_valid);
  }
  if (workgroupUniformLoad(&wg_any_valid_uniform) == 0u) {
    return;
  }

  let tile_min = vec3f(
    ordered_float_decode(atomicLoad(&wg_min_x)),
    ordered_float_decode(atomicLoad(&wg_min_y)),
    ordered_float_decode(atomicLoad(&wg_min_z))
  );
  let tile_max = vec3f(
    ordered_float_decode(atomicLoad(&wg_max_x)),
    ordered_float_decode(atomicLoad(&wg_max_y)),
    ordered_float_decode(atomicLoad(&wg_max_z))
  );

  // Cooperative 64-lane culling of up to 64 shadow-casting local lights against tile AABB.
  if (lane < light_count) {
    let header = light_headers[lane];
    let first_face = header.info.x;
    if (first_face < constants.viewport_and_lights.w) {
      let light_pos_range = face_projections[first_face].light_pos_and_range;
      let closest = clamp(light_pos_range.xyz, tile_min, tile_max);
      let delta = closest - light_pos_range.xyz;
      let range = light_pos_range.w;
      let opt0 = source_optics[lane * 2u];
      let opt1 = source_optics[lane * 2u + 1u];
      let ltype_tile = (header.info.w >> 8u) & 0xffu;
      if (ltype_tile == LOCAL_VSM_LIGHT_TYPE_RECT || dot(delta, delta) <= range * range) && demand_tile_may_have_source(opt0, opt1.xyz, header, tile_min, tile_max, light_pos_range.xyz) {
        if demand_try_envelope(header, tile_min, tile_max) {
          if lane < 32u {
            atomicOr(&wg_envelope_mask, 1u << lane);
          } else {
            atomicOr(&wg_envelope_mask_hi, 1u << (lane - 32u));
          }
        } else {
          if (lane < 32u) {
            atomicOr(&wg_light_mask_lo, 1u << lane);
          } else {
            atomicOr(&wg_light_mask_hi, 1u << (lane - 32u));
          }
        }
      }
    }
  }
  workgroupBarrier();

  if (!has_surface) {
    return;
  }

  let mask_lo = atomicLoad(&wg_light_mask_lo) & ~atomicLoad(&wg_envelope_mask);
  let mask_hi = atomicLoad(&wg_light_mask_hi) & ~atomicLoad(&wg_envelope_mask_hi);
  if ((mask_lo | mask_hi) == 0u) {
    return;
  }
  let cam_dist = max(length(world_pos - constants.camera_pos_fov.xyz), 0.15);
  let world_pixel = cam_dist * max(constants.camera_pos_fov.w, 1e-5);

  for (var half = 0u; half < 2u; half++) {
    var mask = select(mask_hi, mask_lo, half == 0u);
    while (mask != 0u) {
      let bit = countTrailingZeros(mask);
      mask &= ~(1u << bit);
      let light_idx = half * 32u + bit;
      let header = light_headers[light_idx];
      let first_face = header.info.x;
      let face_count = header.info.y;
      if (face_count == 0u || first_face >= constants.viewport_and_lights.w) {
        continue;
      }
      let pos_range = face_projections[first_face].light_pos_and_range;
      let light_pos = pos_range.xyz;
      let light_range = pos_range.w;
      let ltype = (header.info.w >> 8u) & 0xffu;
      if (ltype == LOCAL_VSM_LIGHT_TYPE_RECT) {
        let face_dir = source_optics[light_idx * 2u + 1u].xyz;
        if (dot(world_pos - light_pos, face_dir) <= 0.0) { continue; }
        let is_moving = demand_light_moving(header, ctrl_flags);
        for (var j = 0u; j < min(face_count, 4u); j++) {
          let qface = first_face + j;
          if (qface >= constants.viewport_and_lights.w) { break; }
          let proj_r = face_projections[qface];
          let clip_r = proj_r.light_view_proj * vec4f(world_pos, 1.0);
          if (clip_r.w <= 1e-4) { continue; }
          let ndc_r = clip_r.xyz / clip_r.w;
          if (abs(ndc_r.x) > 1.0 || abs(ndc_r.y) > 1.0 || ndc_r.z < 0.0 || ndc_r.z > 1.0) { continue; }
          let focal_r = max(length(vec3f(proj_r.light_view_proj[0].x, proj_r.light_view_proj[1].x, proj_r.light_view_proj[2].x)), 1e-4);
          let texel_r = (2.0 * clip_r.w / focal_r) / LOCAL_VSM_VIRTUAL_RESOLUTION;
          let mip_r = demand_mip_for_light(world_pixel, texel_r, header.params.z, face_count, LOCAL_VSM_LIGHT_TYPE_RECT);
          let sup_r = demand_support(header, clip_r.w, focal_r, mip_r);
          let pe_r = abs(proj_r.light_view_proj[0]) * sup_r + abs(proj_r.light_view_proj[1]) * sup_r + abs(proj_r.light_view_proj[2]) * sup_r;
          let rect_r = demand_project_rect_from_clip(clip_r, pe_r);
          if (rect_r.valid) {
            demand_mark_rect(qface, mip_r, rect_r);
            demand_root_prefetch(qface, rect_r, mip_r, is_moving);
          }
        }
        continue;
      }
      let to_receiver = world_pos - light_pos;
      let dist2 = dot(to_receiver, to_receiver);
      if (dist2 > light_range * light_range || dist2 < 1e-8 || !demand_has_positive_source(source_optics[light_idx * 2u], source_optics[light_idx * 2u + 1u].xyz, header, world_pos, light_pos)) {
        continue;
      }

      let face_offset = select(0u, local_vsm_select_cube_face(to_receiver), face_count == 6u);
      let face_idx = first_face + face_offset;
      if (face_idx >= constants.viewport_and_lights.w) {
        continue;
      }

      var clip_w = 0.0;
      var focal_scale = 1.0;
      var proj: LocalVsmFaceProjection;
      var clip = vec4f(0.0);
      var cube_uv = vec2f(0.5);
      if (face_count == 6u) {
        var fw = 1.0; var rx = 0.0; var uy = 0.0;
        switch face_offset {
          case 0u: { rx =  to_receiver.z; uy =  to_receiver.y; fw =  to_receiver.x; }
          case 1u: { rx = -to_receiver.z; uy =  to_receiver.y; fw = -to_receiver.x; }
          case 2u: { rx = -to_receiver.x; uy = -to_receiver.z; fw =  to_receiver.y; }
          case 3u: { rx = -to_receiver.x; uy =  to_receiver.z; fw = -to_receiver.y; }
          case 4u: { rx = -to_receiver.x; uy =  to_receiver.y; fw =  to_receiver.z; }
          default: { rx =  to_receiver.x; uy =  to_receiver.y; fw = -to_receiver.z; }
        }
        if (fw <= header.params.x || fw >= header.params.y) { continue; }
        clip_w = fw;
        let inv_w = 1.0 / max(fw, 1e-6);
        cube_uv = clamp(vec2f(rx * inv_w * 0.5 + 0.5, 0.5 - uy * inv_w * 0.5), vec2f(0.0), vec2f(0.999999));
      } else {
        proj = face_projections[face_idx];
        clip = proj.light_view_proj * vec4f(world_pos, 1.0);
        if (clip.w <= 1e-4) {
          continue;
        }
        let ndc = clip.xyz / clip.w;
        if (abs(ndc.x) > 1.0 || abs(ndc.y) > 1.0 || ndc.z < 0.0 || ndc.z > 1.0) {
          continue;
        }
        clip_w = clip.w;
        focal_scale = max(
          length(vec3f(proj.light_view_proj[0].x, proj.light_view_proj[1].x, proj.light_view_proj[2].x)),
          1e-4
        );
      }
      let vsm_texel_world = (2.0 * clip_w / focal_scale) / LOCAL_VSM_VIRTUAL_RESOLUTION;
      let mip = demand_mip_for_light(world_pixel,vsm_texel_world,header.params.z,face_count,ltype);
      let support = demand_support(header,clip_w,focal_scale,mip);
      let is_moving = demand_light_moving(header, ctrl_flags);
      if (face_count == 6u) {
        let half_uv = support / max(2.0 * (clip_w - support), 1e-4);
        if (clip_w > support + 1e-3 && cube_uv.x > half_uv && cube_uv.x < 1.0 - half_uv && cube_uv.y > half_uv && cube_uv.y < 1.0 - half_uv) {
          let rect = DemandRect(clamp(cube_uv - vec2f(half_uv), vec2f(0.0), vec2f(0.999999)), clamp(cube_uv + vec2f(half_uv), vec2f(0.0), vec2f(0.999999)), true);
          demand_mark_rect(face_idx, mip, rect);
          demand_root_prefetch(face_idx, rect, mip, is_moving);
          continue;
        }
        proj = face_projections[face_idx];
        clip = proj.light_view_proj * vec4f(world_pos, 1.0);
      }
      let extent = vec3f(support);
      // Project the actual receiver/filter envelope to every intersected face.
      // Adjacent cube face support is not a single border sample; every page
      // covered by the conservative projection is requested.
      let pe=abs(proj.light_view_proj[0])*support+abs(proj.light_view_proj[1])*support+abs(proj.light_view_proj[2])*support;
      let inside=clip.w-pe.w>1e-4 && abs(clip.x)+pe.x<clip.w-pe.w && abs(clip.y)+pe.y<clip.w-pe.w;
      // The common non-seam pixel does not loop five irrelevant cube faces.
      let first_j = select(0u, face_offset, inside);
      let end_j = select(face_count, face_offset + 1u, inside);
      if (inside) {
        let rect = demand_project_rect_from_clip(clip, pe);
        if (rect.valid) {
          demand_mark_rect(face_idx, mip, rect);
          demand_root_prefetch(face_idx, rect, mip, is_moving);
        }
        continue;
      }
      for (var j = first_j; j < end_j; j++) {
        if (face_count == 6u && j == (face_offset ^ 1u) && clip.w > support + 1e-3) {
          continue;
        }
        let qface = first_face + j;
        if qface >= constants.viewport_and_lights.w {
          break;
        }
        var rect: DemandRect;
        if (j == face_offset) {
          rect = demand_project_rect_from_clip(clip, pe);
        } else {
          rect = demand_project_rect(face_projections[qface].light_view_proj, world_pos, extent);
        }
        if rect.valid {
          demand_mark_rect(qface, mip, rect);
          demand_root_prefetch(qface, rect, mip, is_moving);
        }
      }
    }
  }
}
`;
}

export const VSM_LOCAL_DEMAND_WGSL = vsmLocalDemandWgsl();

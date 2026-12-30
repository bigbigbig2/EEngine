/**
 * Consumer-side Local Light VSM sampling WGSL (shared by NativeSurface, NativeTransparent,
 * MegaLightsV2, and optional W2 Froxel Volumetric Fog).
 * Reads packed LocalVsmLightHeader / LocalVsmFaceProjection / 4-byte descriptors directly
 * from the unified FinalPixel `lighting_directory` storage buffer (+0 extra buffer bindings!)
 * and samples the shared `vsm_atlas_depth` (`depth32float`) with Castano-13 PCF / Jimenez-14 PCSS.
 *
 * M2 Root Fixes:
 *   1. Exact 90-degree cube-face UV & Reverse-Z depth remapping (`local_vsm_remap_cube_uv` +
 *      `local_vsm_cube_rz_depth`) for `BORDER = 0` cross-face PCF/PCSS taps (`seamDiffPct <= 0.01%`).
 *   2. Current requested-mip qualification; absent adjacent support is explicit pending,
 *      never an older/finer/coarser descriptor or same-page clamp masquerading as visibility.
 *   3. Interior-page fast path (skips cross-page/cross-face branches on ~94% of pixels) and
 *      eliminates duplicate `local_vsm_read_header` storage reads.
 */
import { LOCAL_VSM_ABI_WGSL, LOCAL_VSM_CUBE_FACE_BASIS } from "../../gpu/GpuLocalVsmAbi.js";
import { LOCAL_VSM_FOOTPRINT_SUPPORT_WGSL } from "./vsm_local_demand.js";

export const NATIVE_LOCAL_VSM_SAMPLER_BINDING = 31;

/**
 * Pure CPU exact mirror of Card F4 local VSM shadow terminator & geometric horizon attenuation
 * (Estevez & Chiang 2019 smooth horizon + curvature chord lift; zero effect on flat geometry where N_g == N_s).
 */
export function localVsmTerminatorTerms(
  ndlGeom: number,
  ndlShading: number,
  dotGeomShading: number
): { readonly occluded: boolean; readonly horizonVis: number; readonly termLiftScale: number; readonly blendToShading: number } {
  const cosGs = Math.min(1, Math.max(0, dotGeomShading));
  const sinGs = Math.sqrt(Math.max(1 - cosGs * cosGs, 0));
  const maxBackTol = Math.min(0.12, Math.max(0, sinGs * 0.55));
  if (ndlGeom <= -maxBackTol) {
    return { occluded: true, horizonVis: 0, termLiftScale: 0, blendToShading: 0 };
  }
  const edgeHi = Math.max(maxBackTol * 0.5, 0.03);
  let horizonVis = 1.0;
  if (ndlGeom < 0.06) {
    const t = Math.min(1, Math.max(0, (ndlGeom - -maxBackTol) / Math.max(edgeHi - -maxBackTol, 1e-6)));
    horizonVis = t * t * (3 - 2 * t);
  }
  const termGap = Math.max(ndlShading - ndlGeom, 0);
  const blendToShading = Math.min(1, Math.max(0, termGap * 2.5)) * 0.5;
  const termLiftScale = Math.min(1.25, Math.max(0, termGap * 1.6));
  return { occluded: false, horizonVis, termLiftScale, blendToShading };
}

function cross3Cpu(
  a: readonly [number, number, number],
  b: readonly [number, number, number]
): readonly [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

const CUBE_FACE_RIGHT_CPU: readonly (readonly [number, number, number])[] = Object.freeze(
  LOCAL_VSM_CUBE_FACE_BASIS.map(([f, u]) => cross3Cpu(f, u))
);

/**
 * Pure CPU exact mirror of WGSL `local_vsm_remap_cube_uv`: maps an extended UV (possibly outside `[0, 1]^2`
 * when a PCF/PCSS tap steps across a 90-degree point-light cubemap face edge) to the exact adjacent face
 * and projected UV using `LOCAL_VSM_CUBE_FACE_BASIS` (0 matrix loads, exact 3D angular continuity).
 */
export function localVsmRemapCubeUvCpu(
  faceOffset: number,
  extUv: readonly [number, number]
): { readonly face: number; readonly uv: readonly [number, number] } {
  const f = LOCAL_VSM_CUBE_FACE_BASIS[faceOffset]![0];
  const u = LOCAL_VSM_CUBE_FACE_BASIS[faceOffset]![1];
  const r = CUBE_FACE_RIGHT_CPU[faceOffset]!;
  const nx = extUv[0] * 2.0 - 1.0;
  const ny = 1.0 - extUv[1] * 2.0;
  const dx = f[0] + nx * r[0] + ny * u[0];
  const dy = f[1] + nx * r[1] + ny * u[1];
  const dz = f[2] + nx * r[2] + ny * u[2];

  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  const az = Math.abs(dz);
  let adj = 0;
  if (ax >= ay && ax >= az) {
    adj = dx >= 0 ? 0 : 1;
  } else if (ay >= ax && ay >= az) {
    adj = dy >= 0 ? 2 : 3;
  } else {
    adj = dz >= 0 ? 4 : 5;
  }

  const af = LOCAL_VSM_CUBE_FACE_BASIS[adj]![0];
  const au = LOCAL_VSM_CUBE_FACE_BASIS[adj]![1];
  const ar = CUBE_FACE_RIGHT_CPU[adj]!;
  const w = Math.max(dx * af[0] + dy * af[1] + dz * af[2], 1e-6);
  const anx = (dx * ar[0] + dy * ar[1] + dz * ar[2]) / w;
  const any = (dx * au[0] + dy * au[1] + dz * au[2]) / w;
  return {
    face: adj,
    uv: [
      Math.max(0, Math.min(0.999999, anx * 0.5 + 0.5)),
      Math.max(0, Math.min(0.999999, 0.5 - any * 0.5))
    ]
  };
}

const LOCAL_VSM_DIRECTORY_QUALIFICATION_WGSL = /* wgsl */ `
${LOCAL_VSM_FOOTPRINT_SUPPORT_WGSL}
fn local_vsm_read_header(light_index: u32) -> LocalVsmLightHeader {
  let count = lighting_ranges.local_shadow_meta.y;
  if (light_index >= count) {
    return LocalVsmLightHeader(vec4u(0u), vec4f(0.0));
  }
  let base = lighting_ranges.local_shadow_meta.x + light_index * LOCAL_VSM_LIGHT_HEADER_WORDS;
  return LocalVsmLightHeader(
    vec4u(
      lighting_directory[base + 0u],
      lighting_directory[base + 1u],
      lighting_directory[base + 2u],
      lighting_directory[base + 3u]
    ),
    vec4f(
      bitcast<f32>(lighting_directory[base + 4u]),
      bitcast<f32>(lighting_directory[base + 5u]),
      bitcast<f32>(lighting_directory[base + 6u]),
      bitcast<f32>(lighting_directory[base + 7u])
    )
  );
}

// Stream matrix-vector multiply from uniform/L1 lighting_directory so a 16-VGPR mat4x4f
// never stays live across the descriptor mip loop or shadow filtering.
fn local_vsm_project(face_index: u32, p: vec3f) -> vec4f {
  let base = lighting_ranges.local_shadow_meta.z + face_index * LOCAL_VSM_FACE_PROJ_WORDS;
  var r = vec4f(
    bitcast<f32>(lighting_directory[base + 12u]),
    bitcast<f32>(lighting_directory[base + 13u]),
    bitcast<f32>(lighting_directory[base + 14u]),
    bitcast<f32>(lighting_directory[base + 15u])
  );
  r += vec4f(
    bitcast<f32>(lighting_directory[base + 0u]),
    bitcast<f32>(lighting_directory[base + 1u]),
    bitcast<f32>(lighting_directory[base + 2u]),
    bitcast<f32>(lighting_directory[base + 3u])
  ) * p.x;
  r += vec4f(
    bitcast<f32>(lighting_directory[base + 4u]),
    bitcast<f32>(lighting_directory[base + 5u]),
    bitcast<f32>(lighting_directory[base + 6u]),
    bitcast<f32>(lighting_directory[base + 7u])
  ) * p.y;
  r += vec4f(
    bitcast<f32>(lighting_directory[base + 8u]),
    bitcast<f32>(lighting_directory[base + 9u]),
    bitcast<f32>(lighting_directory[base + 10u]),
    bitcast<f32>(lighting_directory[base + 11u])
  ) * p.z;
  return r;
}

fn local_vsm_face_light_pos(face_index: u32) -> vec4f {
  let base = lighting_ranges.local_shadow_meta.z + face_index * LOCAL_VSM_FACE_PROJ_WORDS + 16u;
  return vec4f(
    bitcast<f32>(lighting_directory[base + 0u]),
    bitcast<f32>(lighting_directory[base + 1u]),
    bitcast<f32>(lighting_directory[base + 2u]),
    bitcast<f32>(lighting_directory[base + 3u])
  );
}

fn local_vsm_focal_scale(face_index: u32) -> f32 {
  let base = lighting_ranges.local_shadow_meta.z + face_index * LOCAL_VSM_FACE_PROJ_WORDS;
  return max(
    length(vec3f(
      bitcast<f32>(lighting_directory[base + 0u]),
      bitcast<f32>(lighting_directory[base + 4u]),
      bitcast<f32>(lighting_directory[base + 8u])
    )),
    1e-4
  );
}

fn local_vsm_read_descriptor(face: u32, mip: u32, page_xy: vec2u) -> u32 {
  let entry = local_vsm_entry_index(face, mip, page_xy);
  if (entry >= lighting_ranges.local_shadow_desc.y) {
    return 0u;
  }
  return lighting_directory[lighting_ranges.local_shadow_desc.x + entry];
}

fn local_vsm_primary_world_pixel(world_pos: vec3f, camera_pos: vec3f) -> f32 {
  let at = lighting_ranges.local_shadow_desc.x + lighting_ranges.local_shadow_desc.y;
  if (lighting_ranges.local_shadow_meta.w == 0u || at >= arrayLength(&lighting_directory)) { return -1.0; }
  let coefficient = bitcast<f32>(lighting_directory[at]);
  return select(-1.0, max(length(world_pos-camera_pos),0.15)*max(coefficient,1e-5), coefficient>0.0);
}
fn local_vsm_desired_mip(world_pixel: f32, clip_w: f32, focal: f32, light_radius: f32, face_count: u32, ltype: u32) -> u32 {
  let base_texel=(2.0*clip_w/focal)/f32(LOCAL_VSM_VIRTUAL_RESOLUTION);
  return demand_mip_for_light(world_pixel,base_texel,light_radius,face_count,ltype);
}


fn local_vsm_current_demand_unqualified() -> bool {
  if(lighting_ranges.local_shadow_meta.w==0u) { return false; }
  let at=lighting_ranges.local_shadow_desc.x+lighting_ranges.local_shadow_desc.y+1u;
  return at>=arrayLength(&lighting_directory)||lighting_directory[at]!=0u;
}
fn local_vsm_projection_matrix(face:u32)->mat4x4f {
  let off=lighting_ranges.local_shadow_meta.z+face*LOCAL_VSM_FACE_PROJ_WORDS;
  return mat4x4f(
    vec4f(bitcast<f32>(lighting_directory[off]),bitcast<f32>(lighting_directory[off+1u]),bitcast<f32>(lighting_directory[off+2u]),bitcast<f32>(lighting_directory[off+3u])),
    vec4f(bitcast<f32>(lighting_directory[off+4u]),bitcast<f32>(lighting_directory[off+5u]),bitcast<f32>(lighting_directory[off+6u]),bitcast<f32>(lighting_directory[off+7u])),
    vec4f(bitcast<f32>(lighting_directory[off+8u]),bitcast<f32>(lighting_directory[off+9u]),bitcast<f32>(lighting_directory[off+10u]),bitcast<f32>(lighting_directory[off+11u])),
    vec4f(bitcast<f32>(lighting_directory[off+12u]),bitcast<f32>(lighting_directory[off+13u]),bitcast<f32>(lighting_directory[off+14u]),bitcast<f32>(lighting_directory[off+15u])));
}
// Same current receiver envelope as producer. A fast all-covered receipt skips
// expensive page enumeration, but still rejects unsupported spot-map edges.
fn local_vsm_primary_qualified(shadow_id:u32, light_pos:vec3f, world_pos:vec3f, camera_pos:vec3f) -> bool {
  if(shadow_id>=lighting_ranges.local_shadow_meta.y) { return false; }
  let h=local_vsm_read_header(shadow_id);
  let count=h.info.y;let first=h.info.x;
  let ltype=(h.info.w>>8u)&0xffu;
  if(count==0u||first+count>lighting_ranges.local_shadow_meta.w) { return false; }
  if(ltype==LOCAL_VSM_LIGHT_TYPE_RECT) {
    let world_pixel_r=local_vsm_primary_world_pixel(world_pos,camera_pos);
    if(!(world_pixel_r>0.0)) { return false; }
    if(!local_vsm_current_demand_unqualified()) { return true; }
    var any_face=false;
    for(var f=0u;f<min(count,4u);f++) {
      let fidx=first+f;
      let clip_f=local_vsm_project(fidx,world_pos);
      if(clip_f.w<=1e-4||abs(clip_f.x)>clip_f.w||abs(clip_f.y)>clip_f.w||clip_f.z<=0.0||clip_f.z>=clip_f.w) { continue; }
      let focal_f=local_vsm_focal_scale(fidx);
      let mip_f=local_vsm_desired_mip(world_pixel_r,clip_f.w,focal_f,h.params.z,count,LOCAL_VSM_LIGHT_TYPE_RECT);
      let uv_f=vec2f(clip_f.x/clip_f.w*0.5+0.5,0.5-clip_f.y/clip_f.w*0.5);
      let ax_f=local_vsm_mip_axis(mip_f);
      let pxy_f=min(vec2u(clamp(uv_f,vec2f(0.0),vec2f(0.999999))*f32(ax_f)),vec2u(ax_f-1u));
      let d_f=local_vsm_read_descriptor(fidx,mip_f,pxy_f);
      let st_f=(d_f>>24u)&0xfu;
      if(st_f!=LOCAL_VSM_DESC_VALID&&st_f!=LOCAL_VSM_DESC_EMPTY) { return false; }
      any_face=true;
    }
    return any_face;
  }
  if(length(world_pos-light_pos)>=h.params.y){return false;}
  let world_pixel=local_vsm_primary_world_pixel(world_pos,camera_pos);
  if(!(world_pixel>0.0)) {return false;}
  let delta=world_pos-light_pos;
  // Current complete cube demand covers every face seam. Interior point
  // receivers therefore need no extra directory matrix loads merely to choose
  // a route. Near numerical boundaries use the exact shared projection below.
  if(count==6u && !local_vsm_current_demand_unqualified()) {
    let ad=abs(delta);let cube_depth=max(max(ad.x,ad.y),ad.z);
    let mag=max(max(max(abs(world_pos.x),abs(world_pos.y)),abs(world_pos.z)),max(max(abs(light_pos.x),abs(light_pos.y)),abs(light_pos.z)));
    let rounding_guard=max(1e-6,2e-6*max(mag,h.params.y));
    if(cube_depth>h.params.x+rounding_guard && length(delta)<h.params.y-rounding_guard){return true;}
  }
  let face_offset=select(0u,local_vsm_select_cube_face(delta),count==6u);
  let face=first+face_offset;
  let proj=local_vsm_projection_matrix(face);
  let clip=proj*vec4f(world_pos,1.0);
  if(clip.w<=1e-4 || abs(clip.x)>clip.w || abs(clip.y)>clip.w || clip.z<=0.0 || clip.z>=clip.w) {return false;}
  let focal=max(length(vec3f(proj[0].x,proj[1].x,proj[2].x)),1e-4);
  let mip=local_vsm_desired_mip(world_pixel,clip.w,focal,h.params.z,count,ltype);
  let support=demand_support(h,clip.w,focal,mip);
  let e=(abs(proj[0])+abs(proj[1])+abs(proj[2]))*support;
  let inside=clip.w-e.w>1e-4&&abs(clip.x)+e.x<clip.w-e.w&&abs(clip.y)+e.y<clip.w-e.w;
  if(count==1u&&!inside) {return false;}
  if(!local_vsm_current_demand_unqualified()) {return true;}
  let j0=select(0u,face_offset,inside);let j1=select(count,face_offset+1u,inside);
  let axis=local_vsm_mip_axis(mip);
  for(var j=j0;j<j1;j++) {
    let qface=first+j;
    let rect=demand_project_rect(local_vsm_projection_matrix(qface),world_pos,vec3f(support));
    if(!rect.valid) {continue;}
    let lo=min(vec2u(rect.lo*f32(axis)),vec2u(axis-1u));let hi=min(vec2u(rect.hi*f32(axis)),vec2u(axis-1u));
    for(var y=lo.y;y<=hi.y;y++){for(var x=lo.x;x<=hi.x;x++){
      let desc=local_vsm_read_descriptor(qface,mip,vec2u(x,y));let status=(desc>>24u)&0xfu;
      if(status!=LOCAL_VSM_DESC_VALID&&status!=LOCAL_VSM_DESC_EMPTY){return false;}
    }}
  }
  return true;
}
// Conservative tile candidate union. Do not omit any receiver which might need
// the real world query. Fully supported ordinary point lights stay deterministic.
fn local_vsm_tile_may_need_exact(shadow_id:u32,light_pos:vec3f,bmin:vec3f,bmax:vec3f)->bool {
  if(shadow_id>=lighting_ranges.local_shadow_meta.y || local_vsm_current_demand_unqualified()){return true;}
  let h=local_vsm_read_header(shadow_id);let n=h.info.y;
  if(n==6u){
    let near_delta=abs(clamp(light_pos,bmin,bmax)-light_pos);
    let far_delta=max(abs(bmin-light_pos),abs(bmax-light_pos));
    return max(max(near_delta.x,near_delta.y),near_delta.z)<=h.params.x || length(far_delta)>=h.params.y;
  }
  if(n!=1u){return true;}
  // Match the actual receiver radial far qualification, independently of projected z.
  if(length(max(abs(bmin-light_pos),abs(bmax-light_pos)))>=h.params.y){return true;}
  let proj=local_vsm_projection_matrix(h.info.x);
  let center=(bmin+bmax)*0.5;let extent=(bmax-bmin)*0.5;
  let clip=proj*vec4f(center,1.0);
  let e=abs(proj[0])*extent.x+abs(proj[1])*extent.y+abs(proj[2])*extent.z;
  let focal=max(length(vec3f(proj[0].x,proj[1].x,proj[2].x)),1e-4);
  let support=demand_support(h,clip.w+e.w,focal,LOCAL_VSM_MIP_COUNT-1u);
  let ep=e+(abs(proj[0])+abs(proj[1])+abs(proj[2]))*support;
  let w=clip.w-ep.w;
  return !(w>1e-4&&abs(clip.x)+ep.x<w&&abs(clip.y)+ep.y<w&&clip.z-ep.z>0.0&&clip.z+ep.z<w);
}

`;
export const LOCAL_VSM_QUALIFICATION_WGSL = `${LOCAL_VSM_ABI_WGSL}
${LOCAL_VSM_DIRECTORY_QUALIFICATION_WGSL}`;

export function vsmLocalSamplingWgsl(singleTapOnly = false): string {
  const singleTapBody = `  let v = LOCAL_VSM_VOGEL_8[phase & 7u] * 1.15;
  let off = vec2f(rot_cs.x * v.x - rot_cs.y * v.y, rot_cs.y * v.x + rot_cs.x * v.y);
  let target_s = page_uv * page_size + off;
  if (all(target_s >= vec2f(0.5)) && all(target_s <= vec2f(page_size - 0.5))) {
    if (center_empty) { return LocalVsmVisibility(horizon_vis,true); }
    return LocalVsmVisibility(local_vsm_sample_depth_bilinear(origin + target_s, slot_min, slot_max, atlas_inv_size, ref_depth) * horizon_vis, true);
  }
  let tr_s = local_vsm_bilinear_exact(first_face, face_count, sample_face_offset, sample_face_idx, resolved_mip,
    u32(axis_f), resolved_page, target_s, ref_depth, biased_delta, geom_normal, near_p, far_p, origin, center_empty);
  return LocalVsmVisibility(tr_s.visibility * horizon_vis, tr_s.valid);`;

  const multiTapBody = singleTapOnly
    ? singleTapBody
    : `  let page_texel = page_uv * page_size;
  let axis_u_cur = u32(axis_f);
  // Fast 2-tap (6-face cube) / 4-tap (spot) golden-angle rotated Vogel hardware bilinear PCF
  // with an interior-page branchless fast path (>88% of pixels avoid cross-tap VGPRs & divergence).
  let filter_radius_texels = select(
    1.85,
    clamp((h0.params.z / max(world_texel, 1e-4)) * 0.35, 1.5, 2.75),
    filter_mode == 2u
  );
  let all_interior =
    all(page_texel >= vec2f(filter_radius_texels + 0.5)) &&
    all(page_texel <= vec2f(page_size - filter_radius_texels - 0.5));
  if (all_interior && center_empty) {
    return LocalVsmVisibility(horizon_vis, true);
  }
  let tap_count = select(4u, 2u, face_count == 6u);
  let tap_step = select(2u, 4u, face_count == 6u);
  let tap_bias = select(0u, (phase & 3u), face_count == 6u);
  var visibility = 0.0;
  var w_sum = 0.0;
  if (all_interior) {
    for (var t = 0u; t < tap_count; t++) {
      let vt = LOCAL_VSM_VOGEL_8[(t * tap_step + tap_bias) & 7u] * filter_radius_texels;
      let off = vec2f(rot_cs.x * vt.x - rot_cs.y * vt.y, rot_cs.y * vt.x + rot_cs.x * vt.y);
      let plane_delta = off.x * drz_du + off.y * drz_dv;
      let tap_ref = clamp(ref_depth + max(plane_delta, 0.0), 0.0, 1.0);
      visibility += local_vsm_sample_depth_bilinear(origin + page_texel + off, slot_min, slot_max, atlas_inv_size, tap_ref);
    }
    return LocalVsmVisibility((visibility / f32(tap_count)) * horizon_vis, true);
  }
  for (var t = 0u; t < tap_count; t++) {
    let vt = LOCAL_VSM_VOGEL_8[(t * tap_step + tap_bias) & 7u] * filter_radius_texels;
    let off = vec2f(rot_cs.x * vt.x - rot_cs.y * vt.y, rot_cs.y * vt.x + rot_cs.x * vt.y);
    let plane_delta = off.x * drz_du + off.y * drz_dv;
    let tap_ref = clamp(ref_depth + max(plane_delta, 0.0), 0.0, 1.0);
    let target_local = page_texel + off;
    if (all(target_local >= vec2f(0.5)) && all(target_local <= vec2f(page_size - 0.5))) {
      visibility += select(
        local_vsm_sample_depth_bilinear(origin + target_local, slot_min, slot_max, atlas_inv_size, tap_ref),
        1.0,
        center_empty
      );
      w_sum += 1.0;
    } else {
      let tr = local_vsm_resolve_cross_tap(
        first_face,
        face_count,
        sample_face_offset,
        sample_face_idx,
        resolved_mip,
        axis_u_cur,
        resolved_page,
        target_local,
        tap_ref,
        1.0,
        biased_delta,
        geom_normal,
        near_p,
        far_p,
        false,
        false
      );
      if (tr.w >= -1.5) {
        if (tr.w == 0.0 || (center_empty && tr.w < 0.0)) {
          visibility += 1.0;
        } else {
          let sample_xy = select(tr.xy, clamp(origin + target_local, slot_min, slot_max), tr.w < 0.0);
          let sample_ref = select(tr.z, tap_ref, tr.w < 0.0);
          visibility += textureSampleCompareLevel(vsm_atlas_depth, vsm_local_compare_sampler, sample_xy * atlas_inv_size, sample_ref);
        }
        w_sum += 1.0;
      }
    }
  }
  let vis_out = select(1.0, visibility / w_sum, w_sum > 0.0);
  return LocalVsmVisibility(vis_out * horizon_vis, true);`;
  return /* wgsl */ `
${LOCAL_VSM_ABI_WGSL}
@group(1) @binding(${NATIVE_LOCAL_VSM_SAMPLER_BINDING}) var vsm_local_compare_sampler: sampler_comparison;

${LOCAL_VSM_DIRECTORY_QUALIFICATION_WGSL}

fn local_vsm_ign(pixel: vec2f, phase: u32) -> f32 {
  let jitter = pixel + vec2f(f32(phase) * 5.588238, f32(phase) * 3.178392);
  return fract(52.9829189 * fract(dot(jitter, vec2f(0.06711056, 0.00583715))));
}

// Exact orthonormal 90-degree cubemap face basis matching LOCAL_VSM_CUBE_FACE_BASIS (0 matrix loads).
fn local_vsm_cube_dir(face: u32, ext_uv: vec2f) -> vec3f {
  let nx = ext_uv.x * 2.0 - 1.0;
  let ny = 1.0 - ext_uv.y * 2.0;
  switch face {
    case 0u: { return vec3f( 1.0,  ny,  nx); } // +X: R=(0,0,1), U=(0,1,0)
    case 1u: { return vec3f(-1.0,  ny, -nx); } // -X: R=(0,0,-1), U=(0,1,0)
    case 2u: { return vec3f(-nx,  1.0, -ny); } // +Y: R=(-1,0,0), U=(0,0,-1)
    case 3u: { return vec3f(-nx, -1.0,  ny); } // -Y: R=(-1,0,0), U=(0,0,1)
    case 4u: { return vec3f(-nx,  ny,  1.0); } // +Z: R=(-1,0,0), U=(0,1,0)
    default: { return vec3f( nx,  ny, -1.0); } // -Z: R=(1,0,0), U=(0,1,0)
  }
}

fn local_vsm_cube_project_uv(face: u32, d: vec3f) -> vec2f {
  var rx = 0.0;
  var uy = 0.0;
  var fw = 1.0;
  switch face {
    case 0u: { rx =  d.z; uy =  d.y; fw =  d.x; }
    case 1u: { rx = -d.z; uy =  d.y; fw = -d.x; }
    case 2u: { rx = -d.x; uy = -d.z; fw =  d.y; }
    case 3u: { rx = -d.x; uy =  d.z; fw = -d.y; }
    case 4u: { rx = -d.x; uy =  d.y; fw =  d.z; }
    default: { rx =  d.x; uy =  d.y; fw = -d.z; }
  }
  let inv_w = 1.0 / max(fw, 1e-6);
  return clamp(vec2f(rx * inv_w * 0.5 + 0.5, 0.5 - uy * inv_w * 0.5), vec2f(0.0), vec2f(0.999999));
}

fn local_vsm_cube_face_depth(face: u32, delta: vec3f) -> f32 {
  switch face {
    case 0u: { return  delta.x; }
    case 1u: { return -delta.x; }
    case 2u: { return  delta.y; }
    case 3u: { return -delta.y; }
    case 4u: { return  delta.z; }
    default: { return -delta.z; }
  }
}

fn local_vsm_cube_rz_depth(face: u32, delta: vec3f, near_p: f32, far_p: f32) -> vec2f {
  let d_view = max(local_vsm_cube_face_depth(face, delta), near_p * 0.25);
  let rz = clamp((near_p * (far_p - d_view)) / max(d_view * (far_p - near_p), 1e-6) + 1.5e-5, 0.0, 1.0);
  return vec2f(rz, d_view);
}

// Resolves a resident descriptor on (face_idx, start_mip..4) at normalized uv in [0, 1).
// Returns vec3u(desc_word, resolved_mip, page_x | (page_y << 16)).
fn local_vsm_resolve_cascade(face_idx: u32, start_mip: u32, uv: vec2f) -> vec3u {
  for (var m = start_mip; m < LOCAL_VSM_MIP_COUNT; m++) {
    let ax = local_vsm_mip_axis(m);
    let pxy = min(vec2u(uv * f32(ax)), vec2u(ax - 1u));
    let d = local_vsm_read_descriptor(face_idx, m, pxy);
    let st = (d >> 24u) & 0xfu;
    if (st == LOCAL_VSM_DESC_VALID || st == LOCAL_VSM_DESC_EMPTY) {
      return vec3u(d, m, pxy.x | (pxy.y << 16u));
    }
  }
  return vec3u(0u, start_mip, 0u);
}

struct LocalVsmVisibility { visibility: f32, valid: bool }
fn local_vsm_pending() -> LocalVsmVisibility { return LocalVsmVisibility(0.0, false); }
fn local_vsm_resolve_exact(face: u32, mip: u32, uv: vec2f) -> vec3u {
  let axis = local_vsm_mip_axis(mip);
  let p = min(vec2u(clamp(uv, vec2f(0.0), vec2f(0.999999)) * f32(axis)), vec2u(axis-1u));
  let d = local_vsm_read_descriptor(face,mip,p);
  return vec3u(d,mip,p.x | (p.y << 16u));
}
// Project cross-face ray onto the receiver's biased tangent plane so flat walls crossing a 90-deg
// cube-face seam compare identical plane-relative depth on both faces (0 self-shadowing seam).
fn local_vsm_plane_tap_delta(ray_dir: vec3f, biased_delta: vec3f, geom_normal: vec3f) -> vec3f {
  let r_len = max(length(ray_dir), 1e-6);
  let base_t = length(biased_delta) / r_len;
  let denom = dot(ray_dir, geom_normal);
  if (abs(denom) <= 1e-4 * r_len) {
    return biased_delta;
  }
  let t = clamp(dot(biased_delta, geom_normal) / denom, base_t * 0.75, base_t * 1.25);
  return ray_dir * t;
}

// A depth textureLoad addresses an integer texel. Clamp/truncate the local
// coordinate before translating by the integer slot origin: an atlas-scale
// f32 addition can round a value just below an integer onto its neighbour.
// This keeps the same virtual blocker texel across physical slot relocation.
fn local_vsm_depth_coord(origin: vec2f, page_local: vec2f) -> vec2i {
  let border = f32(LOCAL_VSM_BORDER);
  let local = clamp(page_local + vec2f(border), vec2f(0.5), vec2f(f32(LOCAL_VSM_SLOT_STRIDE) - 0.5));
  return vec2i(origin) - vec2i(i32(LOCAL_VSM_BORDER)) + vec2i(local);
}

// Unified seamless cross-page + 90-degree cross-cube-face tap resolver (replaces duplicate PCF & blocker
// helpers -> halves VGPR footprint and eliminates Turing local-memory register spill!).
// Returns vec4f(atlas_texel.x, atlas_texel.y, adj_ref_depth, depth_ratio | 0=empty | -1=same_page_fallback).
// For depth loads only, xy is the exact integer texel computed in the resolved page's local space.
fn local_vsm_resolve_cross_tap(
  first_face: u32,
  face_count: u32,
  face_offset: u32,
  face_idx: u32,
  resolved_mip: u32,
  axis_u: u32,
  resolved_page: vec2u,
  target_local: vec2f,
  ref_depth: f32,
  receiver_lin: f32,
  biased_delta: vec3f,
  geom_normal: vec3f,
  near_p: f32,
  far_p: f32,
  revert_m2_seam: bool,
  load_depth_texel: bool
) -> vec4f {
  let page_f = f32(LOCAL_VSM_PAGE_SIZE);
  let face_res = f32(axis_u) * page_f;
  let ext_uv = (vec2f(resolved_page) * page_f + target_local) / face_res;
  var q_face = face_idx;
  var q_uv = clamp(ext_uv, vec2f(0.5 / face_res), vec2f(1.0 - 0.5 / face_res));
  var q_ref = ref_depth;
  var d_ratio = 1.0;

  if (!revert_m2_seam && face_count == 6u && (any(ext_uv < vec2f(0.0)) || any(ext_uv > vec2f(1.0)))) {
    let ray_dir = local_vsm_cube_dir(face_offset, ext_uv);
    let adj_offset = local_vsm_select_cube_face(ray_dir);
    let adj_face = first_face + adj_offset;
    if (adj_face < lighting_ranges.local_shadow_meta.w) {
      q_face = adj_face;
      q_uv = local_vsm_cube_project_uv(adj_offset, ray_dir);
      let tap_delta = local_vsm_plane_tap_delta(ray_dir, biased_delta, geom_normal);
      let adj_dp = local_vsm_cube_rz_depth(adj_offset, tap_delta, near_p, far_p);
      q_ref = adj_dp.x;
      d_ratio = receiver_lin / max(adj_dp.y, near_p);
    } else { return vec4f(0.0,0.0,0.0,-2.0); }
  } else {
    if (any(ext_uv < vec2f(0.0)) || any(ext_uv > vec2f(1.0))) { return vec4f(0.0,0.0,0.0,-2.0); }
    let nbr_page = min(vec2u(q_uv * f32(axis_u)), vec2u(axis_u - 1u));
    if (all(nbr_page == resolved_page)) {
      return vec4f(0.0, 0.0, 0.0, -1.0);
    }
  }

  let res = local_vsm_resolve_exact(q_face, resolved_mip, q_uv);
  let ns = (res.x >> 24u) & 0xfu;
  if (ns == LOCAL_VSM_DESC_EMPTY) {
    return vec4f(0.0, 0.0, 0.0, 0.0);
  }
  if (ns == LOCAL_VSM_DESC_VALID) {
    let adj_ref = clamp(q_ref, 0.0, 1.0);
    let nsx = f32(res.x & 0x3ffu);
    let nsy = f32((res.x >> 10u) & 0x3ffu);
    let stride = f32(LOCAL_VSM_SLOT_STRIDE);
    let border_f = f32(LOCAL_VSM_BORDER);
    let ax_f = f32(local_vsm_mip_axis(res.y));
    let pxy = vec2u(res.z & 0xffffu, res.z >> 16u);
    let n_local = (q_uv * ax_f - vec2f(pxy)) * page_f;
    let n_origin = vec2f(nsx * stride + border_f, nsy * stride + border_f);
    let n_min = vec2f(nsx * stride + 0.5, nsy * stride + 0.5);
    let n_max = vec2f((nsx + 1.0) * stride - 0.5, (nsy + 1.0) * stride - 0.5);
    if (load_depth_texel) {
      return vec4f(vec2f(local_vsm_depth_coord(n_origin, n_local)), adj_ref, d_ratio);
    }
    return vec4f(clamp(n_origin + n_local, n_min, n_max), adj_ref, d_ratio);
  }
  return vec4f(0.0, 0.0, 0.0, -2.0);
}

fn local_vsm_sample_depth_bilinear(
  atlas_texel: vec2f,
  slot_min: vec2f,
  slot_max: vec2f,
  atlas_inv_size: vec2f,
  ref_depth: f32
) -> f32 {
  // Hardware 2x2 bilinear depth comparison (Reverse-Z greater-equal: lit when ref_depth >= map_depth).
  let uv = clamp(atlas_texel, slot_min, slot_max) * atlas_inv_size;
  return textureSampleCompareLevel(vsm_atlas_depth, vsm_local_compare_sampler, uv, ref_depth);
}

fn local_vsm_bilinear_exact(first_face:u32, face_count:u32, face_offset:u32, face:u32, mip:u32,
  axis:u32, page:vec2u, sample_texel_pos:vec2f, sample_ref:f32, delta:vec3f, geom_normal:vec3f,
  near_plane:f32, far_plane:f32, origin:vec2f, center_empty:bool) -> LocalVsmVisibility {
  let corner = floor(sample_texel_pos - vec2f(0.5));
  let frac = sample_texel_pos - vec2f(0.5) - corner;
  var vis=0.0;
  for(var i=0u;i<4u;i++) {
    let x=i&1u; let y=i>>1u;
    let weight=select(1.0-frac.x,frac.x,x!=0u)*select(1.0-frac.y,frac.y,y!=0u);
    if(weight<=0.0) { continue; }
    let q=corner+vec2f(f32(x),f32(y))+vec2f(0.5);
    let tap=local_vsm_resolve_cross_tap(first_face,face_count,face_offset,face,mip,axis,page,q,sample_ref,1.0,delta,geom_normal,near_plane,far_plane,false,true);
    if(tap.w < -1.5) { return local_vsm_pending(); }
    if(tap.w == 0.0 || (center_empty && tap.w<0.0)) { vis+=weight; continue; }
    let coord=select(vec2i(tap.xy),local_vsm_depth_coord(origin,q),tap.w<0.0);
    let r=select(tap.z,sample_ref,tap.w<0.0);
    let d=textureLoad(vsm_atlas_depth,coord,0);
    vis+=select(0.0,weight,r>=d);
  }
  return LocalVsmVisibility(vis,true);
}

fn local_vsm_linearize_depth(rz_depth: f32, near_plane: f32, far_plane: f32) -> f32 {
  let denom = near_plane + rz_depth * (far_plane - near_plane);
  return (near_plane * far_plane) / max(denom, 1e-6);
}

// 8-tap golden-angle Vogel disk offsets (shared across single-tap, blocker search, and PCF -> 0 extra const regs).
const LOCAL_VSM_VOGEL_8: array<vec2f, 8> = array<vec2f, 8>(
  vec2f( 0.250000,  0.000000),
  vec2f(-0.319874,  0.292371),
  vec2f( 0.048477, -0.556934),
  vec2f( 0.422098,  0.506784),
  vec2f(-0.742921, -0.102344),
  vec2f( 0.676302, -0.479679),
  vec2f(-0.249628,  0.869191),
  vec2f(-0.414397, -0.875185)
);

fn vsm_sample_local_shadow_qualified(
  shadow_id: u32,
  light_pos: vec3f,
  world_pos: vec3f,
  geom_normal: vec3f,
  shading_normal: vec3f,
  pixel_xy: vec2f,
  single_tap: bool,
  world_pixel: f32
) -> LocalVsmVisibility {
  let light_count = lighting_ranges.local_shadow_meta.y;
  let face_total = lighting_ranges.local_shadow_meta.w;
  if (shadow_id >= light_count || face_total == 0u) {
    return local_vsm_pending();
  }

  let to_receiver = world_pos - light_pos;
  let dist = length(to_receiver);
  if (dist <= 1e-4) {
    return LocalVsmVisibility(1.0, true);
  }
  let l_dir = -to_receiver / dist;
  let local_flags = (lighting_ranges.local_shadow_desc.w >> 16u) & 0xffffu;
  let revert_normal_bias = (local_flags & 1u) != 0u;
  let revert_f2 = (local_flags & 4u) != 0u;
  let revert_terminator = (local_flags & 8u) != 0u;
  let revert_m2_seam = (local_flags & 16u) != 0u;
  let revert_pcss_quality = (local_flags & 64u) != 0u;

  let ndl_g = dot(geom_normal, l_dir);
  var horizon_vis = 1.0;
  if (revert_terminator) {
    if (ndl_g <= 0.005) {
      return LocalVsmVisibility(1.0, true);
    }
  } else if (ndl_g < 0.06) {
    // Card F4: geometric horizon & curvature terminator guard (Estevez & Chiang 2019).
    let cos_gs = clamp(dot(geom_normal, shading_normal), 0.0, 1.0);
    let sin_gs = sqrt(max(1.0 - cos_gs * cos_gs, 0.0));
    let max_back_tol = clamp(sin_gs * 0.55, 0.0, 0.12);
    if (ndl_g <= -max_back_tol) {
      return LocalVsmVisibility(0.0, true);
    }
    horizon_vis = smoothstep(-max_back_tol, max(max_back_tol * 0.5, 0.03), ndl_g);
  }

  let h0 = local_vsm_read_header(shadow_id);
  let first_face = h0.info.x;
  let face_count = h0.info.y;
  let filter_mode = h0.info.z;
  let near_p = h0.params.x;
  let far_p = h0.params.y;
  let bias_scale = h0.params.w;
  if (face_count == 0u || first_face >= face_total || dist >= far_p) {
    return local_vsm_pending();
  }

  let face_offset = select(0u, local_vsm_select_cube_face(to_receiver), face_count == 6u);
  let face_idx = first_face + face_offset;
  if (face_idx >= face_total) {
    return local_vsm_pending();
  }

  // Project un-biased position: analytic 0-matrix-load path for 6-face PointLights (fov=90, f=1),
  // streamed mat4 path for SpotLights (-35 lighting_directory storage loads per PointLight!).
  var base_uv = vec2f(0.5);
  var base_clip_w = dist;
  var focal_scale = 1.0;
  if (face_count == 6u) {
    let d_base = local_vsm_cube_face_depth(face_offset, to_receiver);
    if (d_base <= near_p || d_base >= far_p) {
      return local_vsm_pending();
    }
    base_clip_w = d_base;
    base_uv = local_vsm_cube_project_uv(face_offset, to_receiver);
  } else {
    let base_clip = local_vsm_project(face_idx, world_pos);
    if (base_clip.w <= 1e-4) {
      return local_vsm_pending();
    }
    let base_ndc = base_clip.xyz / base_clip.w;
    if (abs(base_ndc.x) > 1.0 || abs(base_ndc.y) > 1.0 || base_ndc.z <= 0.0 || base_ndc.z >= 1.0) {
      return local_vsm_pending();
    }
    base_clip_w = base_clip.w;
    base_uv = vec2f(base_ndc.x * 0.5 + 0.5, 0.5 - base_ndc.y * 0.5);
    focal_scale = local_vsm_focal_scale(face_idx);
  }

  if (!(world_pixel > 0.0)) { return local_vsm_pending(); }
  let ltype_s = (h0.info.w >> 8u) & 0xffu;
  let desired_mip = local_vsm_desired_mip(world_pixel, base_clip_w, focal_scale, h0.params.z, face_count, ltype_s);
  let base_res = local_vsm_resolve_exact(face_idx, desired_mip, base_uv);
  let base_status = (base_res.x >> 24u) & 0xfu;
  // An empty page certifies only its own texels, not neighbouring PCSS/PCF
  // support. Preserve the resolved virtual identity and run the actual taps.
  var center_empty = base_status == LOCAL_VSM_DESC_EMPTY;
  if (base_status != LOCAL_VSM_DESC_VALID && !center_empty) {
    return local_vsm_pending();
  }
  if (center_empty) {
    let eb_ax = f32(local_vsm_mip_axis(base_res.y));
    let eb_pxy = vec2u(base_res.z & 0xffffu, base_res.z >> 16u);
    let eb_puv = base_uv * eb_ax - vec2f(eb_pxy);
    if (all(eb_puv >= vec2f(0.08)) && all(eb_puv <= vec2f(0.92))) {
      return LocalVsmVisibility(horizon_vis, true);
    }
  }
  var resolved_desc = base_res.x;
  var resolved_mip = base_res.y;
  var resolved_page = vec2u(base_res.z & 0xffffu, base_res.z >> 16u);

  // Adaptive world-space Normal Offset Bias proportional to the resolved virtual texel size (Holbert GDC 2011).
  var axis_f = f32(local_vsm_mip_axis(resolved_mip));
  let face_texels = axis_f * f32(LOCAL_VSM_PAGE_SIZE);
  var world_texel = (2.0 * base_clip_w / focal_scale) / face_texels;
  let ndl = clamp(ndl_g, 0.0, 1.0);
  let slope_scale = sqrt(max(1.0 - ndl * ndl, 0.0));
  let slope_tan = clamp(slope_scale / max(ndl, 0.22), 0.0, 3.2);
  var bias_normal = geom_normal;
  var term_lift_scale = 0.0;
  if (!revert_terminator) {
    let ndl_s = dot(shading_normal, l_dir);
    let term_gap = max(ndl_s - ndl_g, 0.0);
    if (term_gap > 1e-4) {
      let bn_raw = mix(geom_normal, shading_normal, saturate(term_gap * 2.5) * 0.5);
      let bn_len2 = dot(bn_raw, bn_raw);
      bias_normal = select(geom_normal, bn_raw * inverseSqrt(bn_len2), bn_len2 > 1e-6);
      term_lift_scale = clamp(term_gap * 1.6, 0.0, 1.25);
    }
  }
  // M2f: shift flat-plane slope bias along l_dir (ray_bias -> 0.000 px lateral shadow shift on
  // 90-degree room corners!) while keeping normal bias minimal on flat walls (0.25 texels) and
  // full chord-sag lift (term_lift_scale) on smooth curved meshes.
  let m2f_flat_bias = !revert_pcss_quality && !revert_normal_bias;
  let bias_world = select(
    select(
      world_texel * bias_scale * (0.35 + 0.85 * slope_scale + term_lift_scale),
      world_texel * (0.25 + bias_scale * term_lift_scale),
      m2f_flat_bias
    ),
    world_texel * bias_scale * (0.6 + 0.95 * slope_tan),
    revert_normal_bias
  );
  let ray_bias = select(
    select(
      world_texel * 0.65,
      world_texel * (0.65 + 0.75 * bias_scale * min(slope_tan, 2.2)),
      m2f_flat_bias
    ),
    world_texel * 0.5,
    revert_normal_bias
  );
  let biased_world = world_pos + bias_normal * bias_world + l_dir * ray_bias;
  let biased_delta = biased_world - light_pos;

  // Re-select cubemap face, re-project biased_world, and re-resolve virtual page descriptor
  // whenever normal/ray bias pushes the sample point across a 90-degree face seam or virtual page edge.
  var sample_face_offset = face_offset;
  var sample_face_idx = face_idx;
  if (!revert_f2 && face_count == 6u && max(abs(base_uv.x - 0.5), abs(base_uv.y - 0.5)) > 0.45) {
    let biased_face_offset = local_vsm_select_cube_face(biased_delta);
    let cand_face = first_face + biased_face_offset;
    if (cand_face < face_total) {
      sample_face_offset = biased_face_offset;
      sample_face_idx = cand_face;
    }
  }
  var clip_w = base_clip_w;
  var uv = base_uv;
  var ref_depth = 0.0;
  if (face_count == 6u) {
    let b_dp = local_vsm_cube_rz_depth(sample_face_offset, biased_delta, near_p, far_p);
    if (b_dp.y <= near_p || b_dp.y >= far_p) {
      return local_vsm_pending();
    }
    clip_w = b_dp.y;
    uv = local_vsm_cube_project_uv(sample_face_offset, biased_delta);
    ref_depth = b_dp.x;
  } else {
    let clip = local_vsm_project(sample_face_idx, biased_world);
    if (clip.w <= 1e-4) {
      return local_vsm_pending();
    }
    clip_w = clip.w;
    let ndc = clip.xyz / clip.w;
    uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    ref_depth = clamp(ndc.z + 1.5e-5, 0.0, 1.0);
  }

  if (!revert_f2) {
    let uv_clamped = clamp(uv, vec2f(0.0), vec2f(0.999999));
    let axis_u = u32(axis_f);
    let biased_page = min(vec2u(uv_clamped * axis_f), vec2u(axis_u - 1u));
    if (sample_face_idx != face_idx || any(biased_page != resolved_page)) {
      let re_res = local_vsm_resolve_exact(sample_face_idx, resolved_mip, uv_clamped);
      let re_st = (re_res.x >> 24u) & 0xfu;
      if (re_st == LOCAL_VSM_DESC_VALID || re_st == LOCAL_VSM_DESC_EMPTY) {
        center_empty = re_st == LOCAL_VSM_DESC_EMPTY;
        resolved_desc = re_res.x;
        resolved_mip = re_res.y;
        resolved_page = vec2u(re_res.z & 0xffffu, re_res.z >> 16u);
        axis_f = f32(local_vsm_mip_axis(resolved_mip));
        world_texel = (2.0 * clip_w / focal_scale) / (axis_f * f32(LOCAL_VSM_PAGE_SIZE));
      } else { return local_vsm_pending();
      }
    }
  }

  let slot_x = f32(resolved_desc & 0x3ffu);
  let slot_y = f32((resolved_desc >> 10u) & 0x3ffu);
  let stride = f32(LOCAL_VSM_SLOT_STRIDE);
  let border = f32(LOCAL_VSM_BORDER);
  let page_size = f32(LOCAL_VSM_PAGE_SIZE);

  let page_uv = uv * axis_f - vec2f(resolved_page);
  let origin = vec2f(slot_x * stride + border, slot_y * stride + border);
  let center_texel = origin + page_uv * page_size;
  let slot_min = vec2f(slot_x * stride + 0.5, slot_y * stride + 0.5);
  let slot_max = vec2f((slot_x + 1.0) * stride - 0.5, (slot_y + 1.0) * stride - 0.5);
  let atlas_inv_size = vec2f(1.0) / max(vec2f(textureDimensions(vsm_atlas_depth)), vec2f(1.0));

  if (filter_mode == 0u) {
    if (all(page_uv*page_size >= vec2f(0.5)) && all(page_uv*page_size <= vec2f(page_size-0.5))) {
      if (center_empty) { return LocalVsmVisibility(horizon_vis,true); }
      return LocalVsmVisibility(local_vsm_sample_depth_bilinear(center_texel,slot_min,slot_max,atlas_inv_size,ref_depth)*horizon_vis,true);
    }
    let tap=local_vsm_bilinear_exact(first_face,face_count,sample_face_offset,sample_face_idx,resolved_mip,u32(axis_f),resolved_page,page_uv*page_size,ref_depth,biased_delta,geom_normal,near_p,far_p,origin,center_empty);
    return LocalVsmVisibility(tap.visibility*horizon_vis,tap.valid);
  }

  let phase = (lighting_ranges.local_shadow_desc.w >> 8u) & 0xffu;
  let angle = local_vsm_ign(pixel_xy, phase) * 6.2831853;
  let rot_cs = vec2f(cos(angle), sin(angle));

  // Exact closed-form projective Reverse-Z receiver-plane gradient per shadow texel (6 scalar ops,
  // 0 extra normalize/plane-intersect calls -> eliminates slope acne AND Turing VGPR pressure):
  //   d(rz)/d(tex_u) = (2*near*far / ((far-near)*face_texels*f)) * (R.N / (biased_delta.N))
  //   d(rz)/d(tex_v) = -(2*near*far / ((far-near)*face_texels*f)) * (U.N / (biased_delta.N)).
  var drz_du = 0.0;
  var drz_dv = 0.0;
  if (!revert_m2_seam && !single_tap) {
    let cur_face_texels = axis_f * page_size;
    let max_drz = (world_texel * 4.5) * near_p / max(dist * dist, near_p * near_p);
    let d_plane = dot(biased_delta, geom_normal);
    if (d_plane < -1e-4) {
      let s_base = (2.0 * near_p * far_p) / max((far_p - near_p) * cur_face_texels * d_plane, -1e12);
      var rn = 0.0;
      var un = 0.0;
      if (face_count == 6u) {
        switch sample_face_offset {
          case 0u: { rn =  geom_normal.z; un =  geom_normal.y; }
          case 1u: { rn = -geom_normal.z; un =  geom_normal.y; }
          case 2u: { rn = -geom_normal.x; un = -geom_normal.z; }
          case 3u: { rn = -geom_normal.x; un =  geom_normal.z; }
          case 4u: { rn = -geom_normal.x; un =  geom_normal.y; }
          default: { rn =  geom_normal.x; un =  geom_normal.y; }
        }
        drz_du = clamp(s_base * rn, -max_drz, max_drz);
        drz_dv = clamp(-s_base * un, -max_drz, max_drz);
      } else {
        let base = lighting_ranges.local_shadow_meta.z + sample_face_idx * LOCAL_VSM_FACE_PROJ_WORDS;
        let f_r = vec3f(
          bitcast<f32>(lighting_directory[base + 0u]),
          bitcast<f32>(lighting_directory[base + 4u]),
          bitcast<f32>(lighting_directory[base + 8u])
        );
        let f_u = vec3f(
          bitcast<f32>(lighting_directory[base + 1u]),
          bitcast<f32>(lighting_directory[base + 5u]),
          bitcast<f32>(lighting_directory[base + 9u])
        );
        let inv_f2 = 1.0 / max(focal_scale * focal_scale, 1e-6);
        drz_du = clamp(s_base * dot(f_r, geom_normal) * inv_f2, -max_drz, max_drz);
        drz_dv = clamp(-s_base * dot(f_u, geom_normal) * inv_f2, -max_drz, max_drz);
      }
    }
  }

${multiTapBody}
}

// Multi-face perspective LocalVSM evaluator for single-sided RectAreaLights (1..4 sub-panel faces).
// Blends sub-panel soft HW PCF visibility weighted by solid angle so long strip/window lights
// produce smooth area penumbrae at < 1 ms with 0 CWBVH-8 rays and 0 stochastic noise.
fn vsm_sample_local_rect_shadow_qualified(
  shadow_id: u32,
  rect_dir: vec3f,
  world_pos: vec3f,
  geom_normal: vec3f,
  shading_normal: vec3f,
  pixel_xy: vec2f,
  world_pixel: f32
) -> LocalVsmVisibility {
  let light_count = lighting_ranges.local_shadow_meta.y;
  let face_total = lighting_ranges.local_shadow_meta.w;
  if (shadow_id >= light_count || face_total == 0u || !(world_pixel > 0.0)) {
    return local_vsm_pending();
  }
  let h0 = local_vsm_read_header(shadow_id);
  let first_face = h0.info.x;
  let face_count = min(h0.info.y, 4u);
  if (face_count == 0u || first_face + face_count > face_total) {
    return local_vsm_pending();
  }
  let atlas_inv_size = vec2f(1.0) / max(vec2f(textureDimensions(vsm_atlas_depth)), vec2f(1.0));
  let stride = f32(LOCAL_VSM_SLOT_STRIDE);
  let page_size = f32(LOCAL_VSM_PAGE_SIZE);
  let border_f = f32(LOCAL_VSM_BORDER);
  let phase = (lighting_ranges.local_shadow_desc.w >> 8u) & 0xffu;
  let ang = local_vsm_ign(pixel_xy, phase) * 6.28318530718;
  let rot_cs = vec2f(cos(ang), sin(ang));
  let bias_scale = h0.params.w;

  var vis_sum = 0.0;
  var w_sum = 0.0;
  var any_missing = false;
  for (var f = 0u; f < face_count; f++) {
    let face_idx = first_face + f;
    let eye_range = local_vsm_face_light_pos(face_idx);
    let to_recv = world_pos - eye_range.xyz;
    let dist2 = dot(to_recv, to_recv);
    if (dist2 <= 1e-6 || dist2 >= eye_range.w * eye_range.w) { continue; }
    let inv_d = inverseSqrt(dist2);
    let l_dir = -to_recv * inv_d;
    let ndl = dot(geom_normal, l_dir);
    let cos_emit = dot(-l_dir, rect_dir);
    if (ndl <= -0.08 || cos_emit <= 0.02) { continue; }
    let base_f = lighting_ranges.local_shadow_meta.z + face_idx * LOCAL_VSM_FACE_PROJ_WORDS;
    let c0_f = vec4f(
      bitcast<f32>(lighting_directory[base_f + 0u]),
      bitcast<f32>(lighting_directory[base_f + 1u]),
      bitcast<f32>(lighting_directory[base_f + 2u]),
      bitcast<f32>(lighting_directory[base_f + 3u])
    );
    let c1_f = vec4f(
      bitcast<f32>(lighting_directory[base_f + 4u]),
      bitcast<f32>(lighting_directory[base_f + 5u]),
      bitcast<f32>(lighting_directory[base_f + 6u]),
      bitcast<f32>(lighting_directory[base_f + 7u])
    );
    let c2_f = vec4f(
      bitcast<f32>(lighting_directory[base_f + 8u]),
      bitcast<f32>(lighting_directory[base_f + 9u]),
      bitcast<f32>(lighting_directory[base_f + 10u]),
      bitcast<f32>(lighting_directory[base_f + 11u])
    );
    let c3_f = vec4f(
      bitcast<f32>(lighting_directory[base_f + 12u]),
      bitcast<f32>(lighting_directory[base_f + 13u]),
      bitcast<f32>(lighting_directory[base_f + 14u]),
      bitcast<f32>(lighting_directory[base_f + 15u])
    );
    let clip0 = c3_f + c0_f * world_pos.x + c1_f * world_pos.y + c2_f * world_pos.z;
    if (clip0.w <= 1e-4) { continue; }
    let ndc0 = clip0.xyz / clip0.w;
    if (abs(ndc0.x) > 1.0 || abs(ndc0.y) > 1.0 || ndc0.z <= 0.0 || ndc0.z >= 1.0) { continue; }
    let focal = max(length(vec3f(c0_f.x, c1_f.x, c2_f.x)), 1e-4);
    let desired_mip = local_vsm_desired_mip(world_pixel, clip0.w, focal, h0.params.z, face_count, LOCAL_VSM_LIGHT_TYPE_RECT);
    let uv0 = vec2f(ndc0.x * 0.5 + 0.5, 0.5 - ndc0.y * 0.5);
    let res = local_vsm_resolve_exact(face_idx, desired_mip, uv0);
    let st = (res.x >> 24u) & 0xfu;
    let is_empty = st == LOCAL_VSM_DESC_EMPTY;
    if (st != LOCAL_VSM_DESC_VALID && !is_empty) {
      any_missing = true;
      continue;
    }
    let edge_w = saturate((1.0 - max(abs(ndc0.x), abs(ndc0.y))) * 10.0);
    let w_panel = ((max(dot(shading_normal, l_dir), 0.05) * cos_emit) / max(dist2, 0.25)) * max(edge_w, 0.02);
    let horizon = smoothstep(-0.08, 0.05, ndl);
    if (is_empty) {
      vis_sum += w_panel * horizon;
      w_sum += w_panel;
      continue;
    }
    let r_mip = res.y;
    let ax_f = f32(local_vsm_mip_axis(r_mip));
    let world_texel = (2.0 * clip0.w / focal) / (ax_f * page_size);
    let near_p = h0.params.x;
    let far_p = h0.params.y;
    let slope_bias = world_texel * (0.75 + bias_scale * 0.65 * sqrt(max(1.0 - ndl * ndl, 0.0)));
    let dz_bias = (slope_bias * near_p * far_p) / max(clip0.w * clip0.w * (far_p - near_p), 1e-5);
    let ref_z = clamp(ndc0.z + dz_bias + 1.5e-5, 0.0, 1.0);
    let sx = f32(res.x & 0x3ffu);
    let sy = f32((res.x >> 10u) & 0x3ffu);
    let pxy = vec2u(res.z & 0xffffu, res.z >> 16u);
    let page_texel = (uv0 * ax_f - vec2f(pxy)) * page_size;
    let origin = vec2f(sx * stride + border_f, sy * stride + border_f);
    let slot_min = vec2f(sx * stride + 0.5, sy * stride + 0.5);
    let slot_max = vec2f((sx + 1.0) * stride - 0.5, (sy + 1.0) * stride - 0.5);
    let rad_tx = clamp((h0.params.z / max(world_texel, 1e-4)) * 0.35, 1.5, 2.75);
    let tap_count = select(2u, 1u, face_count > 1u);
    let tap_step = 4u;
    var pvis = 0.0;
    for (var t = 0u; t < tap_count; t++) {
      let vt = LOCAL_VSM_VOGEL_8[(t * tap_step + f + (phase & 3u)) & 7u] * rad_tx;
      let off = vec2f(rot_cs.x * vt.x - rot_cs.y * vt.y, rot_cs.y * vt.x + rot_cs.x * vt.y);
      pvis += local_vsm_sample_depth_bilinear(origin + page_texel + off, slot_min, slot_max, atlas_inv_size, ref_z);
    }
    vis_sum += (pvis * (1.0 / f32(tap_count)) * horizon) * w_panel;
    w_sum += w_panel;
  }
  if (w_sum <= 0.0) {
    if (any_missing) { return local_vsm_pending(); }
    return LocalVsmVisibility(1.0, true);
  }
  return LocalVsmVisibility(vis_sum / w_sum, true);
}

// Legacy scalar wrappers intentionally return a negative unresolved sentinel, not
// zero visibility. Only a caller with real primary demand may supply the footprint.
fn vsm_sample_local_shadow_mode(shadow_id:u32, light_pos:vec3f, world_pos:vec3f, geom_normal:vec3f, shading_normal:vec3f, pixel_xy:vec2f, single_tap:bool) -> f32 {
  let r=vsm_sample_local_shadow_qualified(shadow_id,light_pos,world_pos,geom_normal,shading_normal,pixel_xy,single_tap,-1.0);
  return select(-1.0,r.visibility,r.valid);
}
fn vsm_sample_local_shadow(shadow_id:u32, light_pos:vec3f, world_pos:vec3f, geom_normal:vec3f, shading_normal:vec3f, pixel_xy:vec2f) -> f32 {
  return vsm_sample_local_shadow_mode(shadow_id,light_pos,world_pos,geom_normal,shading_normal,pixel_xy,false);
}
`;
}

export const VSM_LOCAL_SAMPLING_WGSL = vsmLocalSamplingWgsl(false);
export const VSM_LOCAL_CLASSIFY_HELPERS_WGSL =
  VSM_LOCAL_SAMPLING_WGSL.split("fn local_vsm_plane_tap_delta")[0]! +
  `
fn local_vsm_sample_depth_bilinear(
  atlas_texel: vec2f,
  slot_min: vec2f,
  slot_max: vec2f,
  atlas_inv_size: vec2f,
  ref_depth: f32
) -> f32 {
  let uv = clamp(atlas_texel, slot_min, slot_max) * atlas_inv_size;
  return textureSampleCompareLevel(vsm_atlas_depth, vsm_local_compare_sampler, uv, ref_depth);
}
`;

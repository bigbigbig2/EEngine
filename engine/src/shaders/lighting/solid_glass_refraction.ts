/**
 * Sparse Active-Tile In-Place Physical Glass & Water Shaders (`Transparency/SolidGlassRefract`, Scope 386).
 *
 * Replaces full-screen pass-through copy of 95% opaque pixels (`49.7 MB/frame` DRAM traffic +
 * `16.6-20.7 MiB` dedicated output textures) with a 3-kernel sparse in-place pipeline:
 *   1. `glass_compact_tiles`: scans `glass_depth` (8x8 tiles), builds 64-bit active glass masks
 *      and indirect 2D dispatch args (stride = 1024); optionally clears standalone `optical_vmotion_out`
 *      when reflections are inactive.
 *   2. `glass_shade_tiles`: `dispatchWorkgroupsIndirect` strictly on active glass tiles (~5% Atrium),
 *      evaluating actual interface Fresnel, nested-medium Beer-Lambert and Snell paths,
 *      channel-stratified dispersion and shared surface radiance at real intersections,
 *      writing FP16-packed color & half-res virtual motion into compact transient tile buffers.
 *   3. `glass_scatter_tiles`: `dispatchWorkgroupsIndirect` strictly on active glass tiles, scattering
 *      ONLY active glass pixels in-place into `opaque_hdr` (`STORAGE_BINDING`) and `optical_vmotion_out`
 *      (in-place into `HybridReflectionsRuntime.virtualMotion` when reflections are active).
 *
 * Only active optical pixels trace; exact interval queries own medium boundaries.
 */
import { NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL } from "../native/native_environment_sample.js";
import { OPTICAL_TRANSPORT_WGSL } from "../working_color.js";
import { giCwbvh8RefractTraceCore8InlineWgsl } from "../gi/gi_cwbvh8.js";
import { WRF_FIELD_TOTAL_OFFSET, WRF_COMMON_WGSL, wrfDdaHelpersWgsl,wrfSharedLocalLightingWgsl } from "../gi/world_radiance_field.js";

export const SOLID_GLASS_PARAMS_BYTES = 256; // 16 x vec4
export const SOLID_GLASS_DISPATCH_X_STRIDE = 16384;
export const SOLID_GLASS_TILE_RECORD_BYTES = 16; // vec4u(packedTile, maskLo, maskHi, 0)
export const SOLID_GLASS_TILE_COLOR_BYTES = 64 * 8; // 64 pixels * vec2u (rgba16float packed)
export const SOLID_GLASS_TILE_VM_BYTES = 16 * 8; // 16 half-res pixels * vec2u (rgba16float packed)

export interface SolidGlassPunctualLightInput {
  readonly position: readonly [number, number, number];
  readonly range: number;
  readonly colorIntensity: readonly [number, number, number];
  readonly isSpot: boolean;
  readonly direction: readonly [number, number, number];
  readonly cosOuter: number;
  readonly invCosRange: number;
  readonly castsShadow: boolean;
  readonly radius?: number;
  readonly smoothM2?: number;
}

export interface SolidGlassParamsInput {
  readonly inverseViewProjection: Float32Array;
  readonly viewProjection: Float32Array;
  readonly prevViewProjection?: Float32Array | null;
  readonly cameraPosition: readonly [number, number, number];
  readonly preExposure: number;
  readonly sunDirection: readonly [number, number, number];
  readonly sunActive: boolean;
  readonly sunIrradiance: readonly [number, number, number];
  readonly skyScale: number;
  readonly width: number;
  readonly height: number;
  readonly frameIndex: number;
  readonly hasWrf: boolean;
  readonly hasSunCsm?: boolean; // retired input, ignored
  readonly writeVirtualMotion: boolean;
  readonly clearStandaloneVirtualMotion: boolean;
  readonly solarRadius?:number;
  readonly opticsCount?:number;
}

export function packSolidGlassParams(
  input: SolidGlassParamsInput,
  target = new ArrayBuffer(SOLID_GLASS_PARAMS_BYTES)
): ArrayBuffer {
  const f32 = new Float32Array(target);
  const u32 = new Uint32Array(target);
  f32.fill(0);

  // 0..15: inv_view_proj
  f32.set(input.inverseViewProjection, 0);
  // 16..31: view_proj
  f32.set(input.viewProjection, 16);
  // 32..47: prev_view_proj
  f32.set(input.prevViewProjection ?? input.viewProjection, 32);

  // 48..51: camera_pos_exposure
  f32[48] = input.cameraPosition[0];
  f32[49] = input.cameraPosition[1];
  f32[50] = input.cameraPosition[2];
  f32[51] = Math.max(input.preExposure, 1e-6);

  // 52..55: sun_dir_active
  f32[52] = input.sunDirection[0];
  f32[53] = input.sunDirection[1];
  f32[54] = input.sunDirection[2];
  f32[55] = input.sunActive ? 1.0 : 0.0;

  // 56..59: sun_irr_sky_scale
  f32[56] = input.sunIrradiance[0];
  f32[57] = input.sunIrradiance[1];
  f32[58] = input.sunIrradiance[2];
  f32[59] = Math.max(input.skyScale, 0.0);

  // 60..63: dims_flags (width, height, flags|(frame<<16), solar radius)
  // bit 0: hasWrf
  // bit 3: writeVirtualMotion
  // bit 4: clearStandaloneVirtualMotion
  let flags = (input.frameIndex & 0xffff) << 16;
  if (input.hasWrf) {
    flags |= 1;
  }
  if (input.writeVirtualMotion) {
    flags |= 8;
  }
  if (input.clearStandaloneVirtualMotion) {
    flags |= 16;
  }
  u32[60] = input.width >>> 0;
  u32[61] = input.height >>> 0;
  u32[62] = flags >>> 0;
  f32[63]=input.solarRadius??0;

  return target;
}

const SOLID_GLASS_PARAMS_STRUCT_WGSL = /* wgsl */ `
struct SolidGlassParams {
  inv_view_proj: mat4x4f,
  view_proj: mat4x4f,
  prev_view_proj: mat4x4f,
  camera_pos_exposure: vec4f,
  sun_dir_active: vec4f,
  sun_irr_sky_scale: vec4f,
  dims_flags: vec4u, // x=width, y=height, z=flags|(frame<<16), w=bitcast solar radius
}
`;

export function glassCompactTilesWgsl(): string {
  return /* wgsl */ `
${SOLID_GLASS_PARAMS_STRUCT_WGSL}

@group(0) @binding(0) var<uniform> params: SolidGlassParams;
@group(0) @binding(1) var glass_depth: texture_depth_2d;
@group(0) @binding(2) var<storage, read_write> active_tiles: array<vec4u>;
@group(0) @binding(3) var<storage, read_write> glass_indirect: array<atomic<u32>>;
@group(0) @binding(4) var optical_vmotion_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var point_sampler: sampler;

// 4x 8x8 sub-tiles per 16x16 workgroup (8 atomic u32s = 32 B LDS); 1 textureGather = 4 depth pixels!
var<workgroup> wg_masks: array<atomic<u32>, 8>;

@compute @workgroup_size(8, 8, 1)
fn glass_compact_tiles(
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  // WGSL §13.3.1 zero-initializes wg_masks before invocation (0 extra barrier).
  let dims = params.dims_flags.xy;
  let px_base = wg_id.xy * 16u + local_id.xy * 2u;
  if (px_base.x < dims.x && px_base.y < dims.y) {
    let gather_uv = (vec2f(px_base) + vec2f(1.0)) / vec2f(dims);
    let g4 = textureGather(glass_depth, point_sampler, gather_uv);
    // WGSL §17.7.10 depth gather order: w=(x,y), z=(x+1,y), x=(x,y+1), y=(x+1,y+1).
    let ok_x1 = px_base.x + 1u < dims.x;
    let ok_y1 = px_base.y + 1u < dims.y;
    let sx = local_id.x >> 2u;
    let sy = local_id.y >> 2u;
    let sub_id = (sy << 1u) | sx;
    let lx0 = (local_id.x & 3u) * 2u;
    let ly0 = (local_id.y & 3u) * 2u;
    let b00 = ((ly0 & 3u) << 3u) | lx0;
    let m4 =
      select(0u, 1u << b00, g4.w > 0.0 && g4.w <= 1.0) |
      select(0u, 1u << (b00 + 1u), ok_x1 && g4.z > 0.0 && g4.z <= 1.0) |
      select(0u, 1u << (b00 + 8u), ok_y1 && g4.x > 0.0 && g4.x <= 1.0) |
      select(0u, 1u << (b00 + 9u), ok_x1 && ok_y1 && g4.y > 0.0 && g4.y <= 1.0);
    if (m4 != 0u) {
      atomicOr(&wg_masks[sub_id * 2u + select(0u, 1u, ly0 >= 4u)], m4);
    }
    if ((params.dims_flags.z & 16u) != 0u) {
      let hp = wg_id.xy * 8u + local_id.xy;
      if (all(hp < textureDimensions(optical_vmotion_out))) {
        textureStore(optical_vmotion_out, vec2i(hp), vec4f(0.0));
      }
    }
  }

  workgroupBarrier();
  if (lid < 4u) {
    let lo = atomicLoad(&wg_masks[lid * 2u]);
    let hi = atomicLoad(&wg_masks[lid * 2u + 1u]);
    if ((lo | hi) != 0u) {
      let tile_xy = wg_id.xy * 2u + vec2u(lid & 1u, lid >> 1u);
      let slot = atomicAdd(&glass_indirect[3u], 1u);
      if (slot < arrayLength(&active_tiles)) {
        let packed_tile = (tile_xy.x & 0xffffu) | ((tile_xy.y & 0xffffu) << 16u);
        active_tiles[slot] = vec4u(packed_tile, lo, hi, 0u);
        atomicMax(&glass_indirect[0u], min(slot + 1u, ${SOLID_GLASS_DISPATCH_X_STRIDE}u));
        atomicMax(&glass_indirect[1u], (slot >> 14u) + 1u);
      }
    }
  }
}
`;
}

export function glassScatterTilesWgsl(): string {
  return /* wgsl */ `
${SOLID_GLASS_PARAMS_STRUCT_WGSL}

@group(0) @binding(0) var<uniform> params: SolidGlassParams;
@group(0) @binding(1) var<uniform> glass_indirect: vec4u;
@group(0) @binding(2) var<storage, read> active_tiles: array<vec4u>;
@group(0) @binding(3) var<storage, read> tile_color: array<vec2u>;
@group(0) @binding(4) var<storage, read> tile_vm: array<vec2u>;
@group(0) @binding(5) var output_hdr: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var optical_vmotion_out: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn glass_scatter_tiles(
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let job = group_id.y * ${SOLID_GLASS_DISPATCH_X_STRIDE}u + group_id.x;
  if (job >= glass_indirect.w || job >= arrayLength(&active_tiles)) {
    return;
  }
  let tile = active_tiles[job];
  let mask_word = select(tile.y, tile.z, lid >= 32u);
  if ((mask_word & (1u << (lid & 31u))) == 0u) {
    return;
  }
  let pixel = vec2u((tile.x & 0xffffu) * 8u + local_id.x, (tile.x >> 16u) * 8u + local_id.y);
  let dims = params.dims_flags.xy;
  if (pixel.x >= dims.x || pixel.y >= dims.y) {
    return;
  }
  let c_packed = tile_color[job * 64u + lid];
  textureStore(output_hdr, vec2i(pixel), vec4f(unpack2x16float(c_packed.x), unpack2x16float(c_packed.y)));

  if (((local_id.x | local_id.y) & 1u) == 0u && (params.dims_flags.z & 8u) != 0u) {
    let hp_vm = pixel >> vec2u(1u);
    if (all(hp_vm < textureDimensions(optical_vmotion_out))) {
      if !pathValid {opt_dom=0.0;opt_react=1.0;}
    let vm_idx = ((local_id.y >> 1u) << 2u) | (local_id.x >> 1u);
      let v_packed = tile_vm[job * 16u + vm_idx];
      textureStore(optical_vmotion_out, vec2i(hp_vm), vec4f(unpack2x16float(v_packed.x), unpack2x16float(v_packed.y)));
    }
  }
}
`;
}

export function unifiedGlassWaterWgsl(lightingTerms=false,withWpo=false):string {
  return /* wgsl */ `
${OPTICAL_TRANSPORT_WGSL}
${NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL}
${WRF_COMMON_WGSL}
${SOLID_GLASS_PARAMS_STRUCT_WGSL}

${giCwbvh8RefractTraceCore8InlineWgsl(64,2,12,false,withWpo)}
// Group 0: G-Buffer, post-sky HDR (read-only), optics, sky IBL, sparse tile buffers
@group(0) @binding(0) var<uniform> params: SolidGlassParams;
@group(0) @binding(1) var glass_gbuf: texture_2d<u32>;
@group(0) @binding(2) var glass_depth: texture_depth_2d;
@group(0) @binding(3) var opaque_hdr: texture_2d<f32>;
@group(0) @binding(4) var opaque_depth: texture_depth_2d;
@group(0) @binding(6) var sky_spec_ibl: texture_2d<f32>;
@group(0) @binding(7) var linear_sampler: sampler;
@group(0) @binding(8) var<uniform> glass_indirect: vec4u;
@group(0) @binding(9) var<storage, read> active_tiles: array<vec4u>;
@group(0) @binding(10) var<storage, read_write> tile_color: array<vec2u>;
@group(0) @binding(11) var<storage, read_write> tile_vm: array<vec2u>;
${lightingTerms ? "@group(0) @binding(12) var<storage, read_write> trans_terms: array<vec2u>;" : ""}

// Group 1: Shared WorldRadianceField + Sun CSM (same world truth as GI & Reflections)
@group(1) @binding(0) var<uniform> wrf_params: WrfParams;
@group(1) @binding(1) var<storage, read> wrf_occ: array<u32>;

${wrfDdaHelpersWgsl("wrf_occ","wrf_occ",false,"wrf_occ",WRF_FIELD_TOTAL_OFFSET)}

fn glass_oct_decode(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  let l2 = dot(n, n);
  return select(vec3f(0.0, 1.0, 0.0), n * inverseSqrt(max(l2, 1.0e-20)), l2 > 1.0e-20);
}

fn glass_reconstruct_world(pixel: vec2u, dims: vec2u, rz: f32) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / max(vec2f(dims), vec2f(1.0));
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let w4 = params.inv_view_proj * vec4f(ndc, rz, 1.0);
  return w4.xyz / max(w4.w, 1.0e-7);
}

${wrfSharedLocalLightingWgsl(1,2)}
fn glass_fresnel_exact(cos_i_in: f32, eta_i: f32, eta_t: f32) -> f32 {
  let ci = clamp(abs(cos_i_in), 0.0, 1.0);
  let sin2_i = max(0.0, 1.0 - ci * ci);
  let eta = eta_i / max(eta_t, 1.0e-6);
  let sin2_t = eta * eta * sin2_i;
  if (sin2_t >= 1.0) {
    return 1.0;
  }
  let ct = sqrt(max(0.0, 1.0 - sin2_t));
  let rs = (eta_i * ci - eta_t * ct) / max(eta_i * ci + eta_t * ct, 1.0e-6);
  let rp = (eta_t * ci - eta_i * ct) / max(eta_t * ci + eta_i * ct, 1.0e-6);
  return clamp(0.5 * (rs * rs + rp * rp), 0.0, 1.0);
}

fn glass_sample_sky_709(dir:vec3f,rough:f32,pre_exp:f32,includeSun:bool)->vec3f{
  let nd = normalize(dir);
  var sky_709=max(
    sample_native_environment_atlas(sky_spec_ibl, linear_sampler, nd, rough) * params.sun_irr_sky_scale.w,
    vec3f(0.0)
  );
  if includeSun&&params.sun_dir_active.w>0.5{sky_709+=wrf_solar_disk(nd,params.sun_dir_active.xyz,params.sun_irr_sky_scale.rgb,bitcast<f32>(params.dims_flags.w));}
  return sky_709*pre_exp;
}

struct GlassPathResult{rgb:vec3f,terminalPosition:vec3f,valid:bool,escaped:bool}
fn glass_hit_radiance(pos:vec3f,n:vec3f,ordinal:u32,mat:u32,dir:vec3f,lid:u32)->GlassPathResult{
 if mat>=shi_optics_count(){return GlassPathResult(vec3f(0.0),pos,false,false);}
 let opt=shi_load_optics(mat);
 let r=unpack4x8unorm(opt.surfaceMeta.z).a;
 let dim=params.dims_flags.xy;
 // A projected hit must agree with actual opaque depth, and only broad
 // outgoing surface radiance may be reused across the different view.
 let clip=params.view_proj*vec4f(pos,1.0);
 if clip.w>0.0&&r*r>=0.4{
   let uv=clip.xy/clip.w*vec2f(0.5,-0.5)+0.5;
   if all(uv>=vec2f(0.0))&&all(uv<vec2f(1.0)){
     let pixel=vec2i(uv*vec2f(dim));let z=textureLoad(opaque_depth,pixel,0);
     if z>0.0{
       let actual=glass_reconstruct_world(vec2u(pixel),dim,z);
       if length(actual-pos)<max(0.005,length(pos-params.camera_pos_exposure.xyz)*0.003){
         return GlassPathResult(eengine_linear_rec2020_to_rec709(textureLoad(opaque_hdr,pixel,0).rgb),pos,true,false);
       }
     }
   }
 }
 var rgb=wrf_unpack_rgb9e5(opt.surfaceMeta.y);
 var kd=unpack4x8unorm(opt.surfaceMeta.x).rgb;var sp=unpack4x8unorm(opt.surfaceMeta.z);
 var ns=n;var glossy=n;var flags=0u;var complete=false;
 if (params.dims_flags.z&1u)!=0u {
   let face=wrf_surface_face(pos,n,ordinal);
   if face!=0xffffffffu{
     let w=WRF_SURFACE_OFF+face*9u;
     ns=wrf_shading_normal(wrf_occ[w+1u]);glossy=wrf_glossy_normal(wrf_occ[w+1u]);
     kd=wrf_unpack_rgb9e5(wrf_occ[w+6u]);sp=unpack4x8unorm(wrf_occ[w+7u]);flags=wrf_occ[w+8u];
     rgb=wrf_unpack_rgb9e5(wrf_occ[w+3u])+max(wrf_load_radiance(face)-wrf_unpack_rgb9e5(wrf_occ[WRF_DIRECT_OFF+face]),vec3f(0.0));
     complete=wrf_surface_complete(face)&&((opt.surfaceMeta.w>>24u)==255u);
   }
 }
 let receiver=WrfDirectReceiver(ns,n,glossy,-dir,kd,sp,flags);
 var pending=false;rgb+=wrf_grid_direct(pos,receiver,lid,&pending);
 let sun=params.sun_dir_active.xyz;
 if params.sun_dir_active.w>0.5&&dot(n,sun)>0.0{
   if wrf_shadow(pos,n,sun,1e6,lid,&pending){rgb+=params.sun_irr_sky_scale.rgb*wrf_direct_response(receiver,sun,bitcast<f32>(params.dims_flags.w));}
 }
 return GlassPathResult(rgb*params.camera_pos_exposure.w,pos,complete&&!pending,false);
}
fn glass_random(seed:u32)->f32 {return f32(wrf_hash32(seed)>>8u)*(1.0/16777216.0);}
fn glass_spectral_ior(ior:f32,disp:f32,channel:u32)->f32{
 if channel>=3u{return ior;}
 return max(1.0,ior+(f32(channel)-1.0)*(ior-1.0)*disp/40.0);
}
fn glass_channel_weight(channel:u32)->vec3f{
 if channel>=3u{return vec3f(1.0);}
 var w=vec3f(0.0);w[channel]=3.0;return w;
}
fn glass_microfacet(n:vec3f,rough:f32,seed:u32)->vec3f{
 if rough<=0.002{return n;}
 let alpha=rough*rough;
 let xi=glass_random(seed);let phi=6.28318530718*glass_random(seed^0x829da4e5u);
 let rad=alpha*sqrt(xi/max(1.0-xi,1e-20));
 let up=select(vec3f(1,0,0),vec3f(0,0,1),abs(n.z)<0.99);
 let t=normalize(cross(up,n));let b=cross(n,t);
 return normalize(n+rad*(t*cos(phi)+b*sin(phi)));
}
fn glass_smith_g1(c:f32,a:f32)->f32{
 let x=abs(c);return 2.0*x/max(x+sqrt(a*a+(1.0-a*a)*x*x),1e-8);
}
fn glass_micro_weight(n:vec3f,m:vec3f,v:vec3f,l:vec3f,rough:f32)->f32{
 if rough<=0.002{return 1.0;}
 let nv=dot(n,v);let vh=dot(v,m);let nh=dot(n,m);
 if nv<=0.0||vh<=0.0||nh<=0.0{return 0.0;}
 let a=rough*rough;
 return glass_smith_g1(nv,a)*glass_smith_g1(dot(n,l),a)*vh/max(nv*nh,1.0e-8);
}
// Real path state: medium stack, actual distance, interface normal and IOR.
// Fresnel branch sampling preserves both transmitted and internal reflected support.
fn glass_continuation(origin0:vec3f,dir0:vec3f,entryOrdinal:u32,entryIor:f32,entrySigma:vec3f,
                      seed:u32,lid:u32,initialWeight:vec3f,includeSun:bool,channel0:u32)->GlassPathResult{
 var origin=origin0;var dir=dir0;var weight=initialWeight;var channel=channel0;
 var media:array<u32,8>;var etas:array<f32,8>;var sigmas:array<vec3f,8>;
 var depth=0u;
 if entryOrdinal!=0xffffffffu{media[0]=entryOrdinal;etas[0]=entryIor;sigmas[0]=entrySigma;depth=1u;}
 for(var bounce=0u;bounce<16u;bounce++){
   if all(weight==vec3f(0.0)){return GlassPathResult(vec3f(0.0),origin,true,false);}
   let q=rfr_trace_with_alpha_candidate(origin,dir,0.0001,1.0e6,7u,0xffffffffu,false,false,false,lid,vec3u(0u));
   if q.status==RFR_QUERY_MISS {
     if depth!=0u{return GlassPathResult(vec3f(0.0),origin,false,false);}
     return GlassPathResult(weight*glass_sample_sky_709(dir,0.0,params.camera_pos_exposure.w,includeSun||bounce>0u),origin+dir*1000.0,true,true);
   }
   if q.status!=RFR_QUERY_HIT{return GlassPathResult(vec3f(0.0),origin,false,false);}
   let h=rfr_decode_hit_with_bary_opts(rfr_pack_compact(q,1.0e6),dir,q.barycentric,false,true);
   if !h.hit||h.matSlot>=shi_optics_count(){return GlassPathResult(vec3f(0.0),origin,false,false);}
   if depth>0u{weight*=exp(-sigmas[depth-1u]*h.hitT);}
   let pos=origin+dir*h.hitT;let opt=shi_load_optics(h.matSlot);
   let gn=h.worldGeomNormal;let front=dot(gn,dir)<0.0;
   let ng=select(-gn,gn,front);let ns=select(-h.worldNormal,h.worldNormal,front);
   let tr=bitcast<f32>(opt.optMeta.w);
   if !(tr>0.0){
      let result=glass_hit_radiance(pos,ng,h.ordinal,h.matSlot,dir,lid);
      return GlassPathResult(result.rgb*weight,result.terminalPosition,result.valid,result.escaped);
   }
   let isThin=bitcast<f32>(opt.optMeta.x)<=1e-5;
   let exiting=depth>0u&&media[depth-1u]==h.ordinal;
   if !front&&!exiting&&!isThin{return GlassPathResult(vec3f(0.0),pos,false,false);}
   let etaI=select(1.0,etas[max(depth,1u)-1u],depth>0u);
   let disp=max(bitcast<f32>(opt.optMeta.z),0.0);
   let bseed=seed^(bounce*0x9e3779b9u);
   if channel>=3u&&disp>0.0&&!exiting{
      channel=min(u32(glass_random(bseed^0x1ba4e5d3u)*3.0),2u);
      weight*=glass_channel_weight(channel);
   }
   var etaT=glass_spectral_ior(max(opt.sigmaAIor.w,1.0),disp,channel);
   if exiting{etaT=select(1.0,etas[max(depth,2u)-2u],depth>1u);}
   let rough0=unpack4x8unorm(opt.surfaceMeta.z).a;
   let rough=rough0*rough0;
   let m=glass_microfacet(ns,rough,bseed);
   let v=-dir;
   if dot(v,m)<=0.0{return GlassPathResult(vec3f(0.0),pos,true,false);}
   let f=glass_fresnel_exact(dot(v,m),etaI,etaT);
   let fr=select(f,2.0*f/max(1.0+f,1e-8),isThin);
   let tWeight=(1.0-fr)*clamp(tr,0.0,1.0);let sum=fr+tWeight;
   if sum<=0.0{return GlassPathResult(vec3f(0.0),pos,true,false);}
   let reflectEvent=glass_random(bseed^0x56c514d3u)<fr/sum;
   var next=reflect(dir,m);
   if !reflectEvent {
      next=select(refract(dir,m,etaI/etaT),-next,isThin);
      if dot(next,next)<=1.0e-12{return GlassPathResult(vec3f(0.0),pos,false,false);}
      if !isThin{
        weight*=vec3f((etaI/etaT)*(etaI/etaT));
        if exiting{depth-=1u;}
        else{
          if depth>=8u{return GlassPathResult(vec3f(0.0),pos,false,false);}
          media[depth]=h.ordinal;etas[depth]=etaT;sigmas[depth]=max(opt.sigmaAIor.rgb,vec3f(0.0));depth+=1u;
        }
      }
      if !exiting||isThin{weight*=unpack4x8unorm(opt.surfaceMeta.x).rgb;}
   }
   if (reflectEvent&&dot(next,ng)<=0.0)||(!reflectEvent&&dot(next,ng)>=0.0){return GlassPathResult(vec3f(0.0),pos,true,false);}
   weight*=sum*glass_micro_weight(ns,m,v,next,rough);
   // Russian roulette is compensated; the finite unresolved tail is not sky.
   if bounce>=4u {
      let survive=clamp(max(weight.x,max(weight.y,weight.z)),0.05,0.95);
      if glass_random(bseed^0xad99bf11u)>=survive{return GlassPathResult(vec3f(0.0),pos,true,false);}
      weight/=survive;
   }
   dir=normalize(next);origin=pos+ng*select(-0.0005,0.0005,reflectEvent);
 }
 return GlassPathResult(vec3f(0.0),origin,false,false);
}

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let job = group_id.y * ${SOLID_GLASS_DISPATCH_X_STRIDE}u + group_id.x;
  if (job >= glass_indirect.w || job >= arrayLength(&active_tiles)) {
    return;
  }
  let tile = active_tiles[job];
  let mask_word = select(tile.y, tile.z, lid >= 32u);
  let pixel = vec2u((tile.x & 0xffffu) * 8u + local_id.x, (tile.x >> 16u) * 8u + local_id.y);
  let dims = params.dims_flags.xy;
  let active_px = ((mask_word & (1u << (lid & 31u))) != 0u) && pixel.x < dims.x && pixel.y < dims.y;

  let px = vec2i(pixel);
  var g0 = vec4u(0u);
  if (active_px) {
    g0 = textureLoad(glass_gbuf, px, 0);
  }
  if (!active_px) {
    return;
  }

  let post_bg = textureLoad(opaque_hdr, px, 0);
  let g_rz = textureLoad(glass_depth, px, 0);
  let mat_slot = g0.w & 0xffffu;
  let br = unpack4x8unorm(g0.z);
  let base_col = max(br.rgb * br.rgb, vec3f(0.0));
  let rough = select(clamp(br.a * br.a, 0.002, 1.0), 0.002, br.a == 0.0);
  let pre_exp = params.camera_pos_exposure.w;
  let cam_pos = params.camera_pos_exposure.xyz;

  let p_entry = glass_reconstruct_world(pixel, dims, g_rz);
  let v_dir = normalize(cam_pos - p_entry);
  let n_sh = glass_oct_decode(unpack2x16snorm(g0.x));
  let n_geom = glass_oct_decode(unpack2x16snorm(g0.y));
  let n1 = select(n_sh, -n_sh, dot(n_sh, v_dir) < 0.0);
  let ng1 = select(n_geom, -n_geom, dot(n_geom, v_dir) < 0.0);

  var ior = 1.5;
  var raw_slab = 0.0;
  var transmission = 1.0;
  var sigma0 = vec3f(0.0);
  var disp0 = 0.0;
  let optics_count=shi_optics_count();
  if mat_slot<optics_count{
    let opt=shi_load_optics(mat_slot);
    sigma0=max(opt.sigmaAIor.rgb,vec3f(0.0));ior=max(opt.sigmaAIor.w,1.0);
    raw_slab=max(bitcast<f32>(opt.optMeta.x),0.0);
    disp0=max(bitcast<f32>(opt.optMeta.z),0.0);
    transmission=clamp(bitcast<f32>(opt.optMeta.w),0.0,1.0);
  }
  let is_thin=raw_slab<=1e-5;
  let seed=wrf_hash32(pixel.x+pixel.y*dims.x+(params.dims_flags.z>>16u)*0x9e3779b9u);
  let m=glass_microfacet(n1,rough,seed);let vdotm=dot(v_dir,m);
  // Select one spectral stratum consistently across both interface branches
  // and retain it through any nested medium; all RGB weighting is in source Rec.709.
  let channel=select(3u,min(u32(glass_random(seed^0x1ba4e5d3u)*3.0),2u),disp0>0.0);
  let eta=glass_spectral_ior(ior,disp0,channel);let dispWeight=glass_channel_weight(channel);
  let f1=glass_fresnel_exact(vdotm,1.0,eta);
  let r_front=select(f1,2.0*f1/max(1.0+f1,1e-8),is_thin);
  let reflected=reflect(-v_dir,m);
  var refl_rad=vec3f(0.0);var pathValid=vdotm>0.0&&mat_slot<optics_count;
  if pathValid&&dot(reflected,ng1)>0.0{
    let path=glass_continuation(p_entry+ng1*0.0005,reflected,0xffffffffu,1.0,vec3f(0.0),seed^0xa2ec115du,lid,dispWeight*glass_micro_weight(n1,m,v_dir,reflected,rough),rough<=0.002,channel);
    refl_rad=path.rgb;pathValid=pathValid&&path.valid;
  }
  var trans_rad=vec3f(0.0);var refract_target_pos=p_entry;var refractTargetValid=false;
  if vdotm>0.0&&transmission>0.0&&r_front<1.0 {
    // Query the actual raster receiver from the real camera ray in the local
    // depth interval. The old 16-bit raster slot is not a world query ordinal.
    let viewT=length(p_entry-cam_pos);
    let eps=max(0.002,viewT*0.0002);
    let entry=rfr_trace_with_alpha_candidate(cam_pos,-v_dir,max(0.0001,viewT-eps),viewT+eps,4u,0xffffffffu,true,false,false,lid,vec3u(0u));
    let ordinal=select(0xffffffffu,entry.key.y,entry.status==RFR_QUERY_HIT);
    let entryValid=entry.status==RFR_QUERY_HIT&&shi_inst_mat_slot(ordinal)==mat_slot;
    var tdir=select(refract(-v_dir,m,1.0/eta),-reflected,is_thin);
    if (is_thin||entryValid)&&dot(tdir,ng1)<0.0&&dot(tdir,tdir)>1e-12{
      tdir=normalize(tdir);
      let etaWeight=select(1.0/(eta*eta),1.0,is_thin);
      let wt=base_col*dispWeight*((1.0-r_front)*transmission*etaWeight*glass_micro_weight(n1,m,v_dir,tdir,rough));
      let path=glass_continuation(p_entry-ng1*0.0005,tdir,select(ordinal,0xffffffffu,is_thin),eta,sigma0,seed^0xa9bad1d3u,lid,wt,true,channel);
      trans_rad=path.rgb;refract_target_pos=path.terminalPosition;refractTargetValid=path.valid&&!path.escaped;
      pathValid=pathValid&&path.valid;
    }else if !is_thin&&!entryValid{pathValid=false;}
  }
  // Primary local lights and finite disk use the same light domain and
  // visibility as world receivers; delta reflection remains the exact path.
  let f0=pow((eta-1.0)/(eta+1.0),2.0);
  let directFlags=select(0u,0x20000000u,rough<=0.002);
  let directSp=vec4f(vec3f(select(sqrt(f0),0.0,rough<=0.002)),sqrt(rough));
  let receiver=WrfDirectReceiver(n1,ng1,n1,v_dir,base_col*(1.0-transmission),directSp,directFlags);
  var directPending=false;
  var direct=wrf_grid_direct(p_entry,receiver,lid,&directPending);
  let sun=params.sun_dir_active.xyz;
  if params.sun_dir_active.w>0.5&&dot(ng1,sun)>0.0{
    if wrf_shadow(p_entry,ng1,sun,1e6,lid,&directPending){direct+=params.sun_irr_sky_scale.rgb*wrf_direct_response(receiver,sun,bitcast<f32>(params.dims_flags.w));}
  }
  pathValid=pathValid&&!directPending;
  var diff_rad=direct*pre_exp*dispWeight;
  if transmission<0.995{
    let irradiance=sample_native_environment_atlas(sky_spec_ibl,linear_sampler,n1,0.95)*params.sun_irr_sky_scale.w;
    diff_rad+=dispWeight*base_col*irradiance*((1.0-r_front)*(1.0-transmission))*pre_exp;
  }

  let final_rgb = eengine_linear_rec709_to_rec2020_fp16_safe(max(refl_rad*r_front+trans_rad+diff_rad,vec3f(0.0)));
  tile_color[job * 64u + lid] = vec2u(pack2x16float(final_rgb.rg), pack2x16float(vec2f(final_rgb.b, post_bg.a)));

  if (((local_id.x | local_id.y) & 1u) == 0u && (params.dims_flags.z & 8u) != 0u) {
    let dims_f_vm = max(vec2f(dims), vec2f(1.0));
    let curr_uv = (vec2f(pixel) + vec2f(0.5)) / dims_f_vm;
    let prev_clip = params.prev_view_proj * vec4f(p_entry, 1.0);
    let prev_valid = prev_clip.w > 1.0e-4;
    let prev_uv = select(curr_uv, vec2f((prev_clip.x / prev_clip.w) * 0.5 + 0.5, 0.5 - (prev_clip.y / prev_clip.w) * 0.5), prev_valid);
    let v_surf = curr_uv - prev_uv;

    var opt_mv = v_surf;
    var opt_dom = select(0.0, 0.96, prev_valid && (r_front > 0.14 || !is_thin));
    var opt_react = clamp(0.18 + 0.25 * r_front, 0.0, 0.45);
    if (!is_thin && refractTargetValid && r_front < 0.35) {
      let prev_ref_clip = params.prev_view_proj * vec4f(refract_target_pos, 1.0);
      if (prev_ref_clip.w > 1.0e-4) {
        let prev_ref_uv = vec2f((prev_ref_clip.x / prev_ref_clip.w) * 0.5 + 0.5, 0.5 - (prev_ref_clip.y / prev_ref_clip.w) * 0.5);
        opt_mv = curr_uv - prev_ref_uv;
        opt_dom = 0.96;
        opt_react = clamp(0.15 + 0.20 * r_front, 0.0, 0.38);
      }
    } else if (!is_thin) {
      opt_react = 0.42;
    }
    if !pathValid {opt_dom=0.0;opt_react=1.0;}
    let vm_idx = ((local_id.y >> 1u) << 2u) | (local_id.x >> 1u);
    tile_vm[job * 16u + vm_idx] = vec2u(pack2x16float(opt_mv), pack2x16float(vec2f(opt_dom, opt_react)));
  }

  ${
    lightingTerms
      ? `{
    let delta_709 = eengine_linear_rec2020_to_rec709(final_rgb - post_bg.rgb) / pre_exp;
    let clamped = clamp(delta_709, vec3f(-65504.0), vec3f(65504.0));
    trans_terms[pixel.y * dims.x + pixel.x] = vec2u(pack2x16float(clamped.rg), pack2x16float(vec2f(clamped.b,select(0.0,1.0,pathValid))));
  }`
      : ""
  }
}
`;
}

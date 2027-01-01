/**
 * Sparse Active-Tile In-Place Physical Glass & Water Shaders (`Transparency/SolidGlassRefract`, Scope 386).
 *
 * Replaces full-screen pass-through copy of 95% opaque pixels (`49.7 MB/frame` DRAM traffic +
 * `16.6-20.7 MiB` dedicated output textures) with a 3-kernel sparse in-place pipeline:
 *   1. `glass_compact_tiles`: scans `glass_depth` (8x8 tiles), builds 64-bit active glass masks
 *      and indirect 2D dispatch args (stride = 1024); optionally clears standalone `optical_vmotion_out`
 *      when reflections are inactive.
 *   2. `glass_shade_tiles`: `dispatchWorkgroupsIndirect` strictly on active glass tiles (~5% Atrium),
 *      evaluating real raster identity and actual instance boundary geometry, multi-medium
 *      Fresnel/Snell/Beer and shared terminal radiance with explicit unknown support,
 *      writing FP16-packed color & half-res virtual motion into compact transient tile buffers.
 *   3. `glass_scatter_tiles`: `dispatchWorkgroupsIndirect` strictly on active glass tiles, scattering
 *      ONLY active glass pixels in-place into `opaque_hdr` (`STORAGE_BINDING`) and `optical_vmotion_out`
 *      (in-place into `HybridReflectionsRuntime.virtualMotion` when reflections are active).
 *
 * Sparse physical geometry only on active translucent receiver pixels.
 */
import { NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL } from "../native/native_environment_sample.js";
import { OPTICAL_TRANSPORT_WGSL } from "../working_color.js";
import { VSM_SAMPLING_TYPES_WGSL } from "../vsm/vsm_sampling.js";
import { WRF_COMMON_WGSL, wrfDdaHelpersWgsl, wrfSourceSurfaceLookupWgsl } from "../gi/world_radiance_field.js";
import { giCwbvh8RefractTraceCore8InlineWgsl } from "../gi/gi_cwbvh8.js";
import { DEFERRED_CODEC_WGSL, DEFERRED_RECONSTRUCT_POSITION_WGSL } from "../deferred_surface_read.js";
import { SPARSE_CLOSURE_POOL_READ_WGSL } from "../../gpu/SparseTileClosurePoolAbi.js";
import { PRIMARY_SURFACE_LOOKUP_WGSL } from "../gi/primary_surface_lookup.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { GLASS_ACCEL_READ_WGSL } from "./glass_geometry_accel.js";
import { GLASS_GEOMETRY_PATH_WGSL } from "./glass_geometry_path.js";

export const SOLID_GLASS_PARAMS_BYTES = 256; // 16 x vec4
export const SOLID_GLASS_DISPATCH_X_STRIDE = 16384;
export const SOLID_GLASS_TILE_RECORD_BYTES = 16; // vec4u(packedTile, maskLo, maskHi, 0)
export const SOLID_GLASS_TILE_COLOR_BYTES = 64 * 8; // 64 pixels * vec2u (rgba16float packed)
export const SOLID_GLASS_TILE_VM_BYTES = 16 * 8; // 16 half-res pixels * vec2u (rgba16float packed)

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
  readonly hasSunCsm: boolean;
  readonly writeVirtualMotion: boolean;
  readonly clearStandaloneVirtualMotion: boolean;
  readonly solarRadius?:number;
  readonly hasPrimarySource?:boolean;
  readonly hasGlassAccel?:boolean;
  readonly temporalStable?:boolean;
  readonly hasPrimaryRt1?:boolean;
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

  // 60..63: dims_flags (width, height, flags|(frame<<16), finite solar angle)
  // bit 0: hasWrf
  // bit 1: hasSunCsm
  // bit 3: writeVirtualMotion
  // bit 4: clearStandaloneVirtualMotion
  // bit 5: same-frame primary source publication
  let flags = (input.frameIndex & 0xffff) << 16;
  if (input.hasWrf) {
    flags |= 1;
  }
  if (input.hasSunCsm) {
    flags |= 2;
  }
  if (input.writeVirtualMotion) {
    flags |= 8;
  }
  if (input.clearStandaloneVirtualMotion) {
    flags |= 16;
  }
  if (input.hasPrimarySource) flags |= 32;
  if (input.hasGlassAccel) flags |= 64;
  if (input.temporalStable) flags |= 128;
  if (input.hasPrimaryRt1) flags |= 256;
  u32[60] = input.width >>> 0;
  u32[61] = input.height >>> 0;
  u32[62] = flags >>> 0;
  f32[63] = Math.max(0,input.solarRadius??0);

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

  let cellBase=(local_id.y&~1u)*8u+(local_id.x&~1u);let cellMask=select(tile.y,tile.z,cellBase>=32u);
  let cellBits=(1u<<(cellBase&31u))|(1u<<((cellBase+1u)&31u))|(1u<<((cellBase+8u)&31u))|(1u<<((cellBase+9u)&31u));
  if ((lid&31u)==countTrailingZeros(cellMask&cellBits) && (params.dims_flags.z & 8u) != 0u) {
    let hp_vm = pixel >> vec2u(1u);
    if (all(hp_vm < textureDimensions(optical_vmotion_out))) {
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
${VSM_SAMPLING_TYPES_WGSL}
${SOLID_GLASS_PARAMS_STRUCT_WGSL}

${giCwbvh8RefractTraceCore8InlineWgsl(64,2,8,false,withWpo)}

// Group 0: G-Buffer, post-sky HDR (read-only), optics, sky IBL, sparse tile buffers
@group(0) @binding(0) var<uniform> params: SolidGlassParams;
@group(0) @binding(1) var glass_gbuf: texture_2d<u32>;
@group(0) @binding(2) var glass_depth: texture_depth_2d;
@group(0) @binding(3) var opaque_hdr: texture_2d<f32>;
@group(0) @binding(4) var opaque_depth: texture_depth_2d;
@group(0) @binding(5) var<storage,read> glass_accel:array<vec4u>;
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
@group(1) @binding(2) var<storage, read> wrf_total: array<u32>;
@group(1) @binding(3) var<uniform> vsm_constants: VsmSamplingConstants;
@group(1) @binding(4) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(5) var vsm_compare_sampler: sampler_comparison;
@group(1) @binding(6) var<storage, read> wrf_source_surface: array<u32>;
@group(1) @binding(7) var primary_incident: texture_2d<f32>;
@group(1) @binding(8) var primary_source_rt0: texture_2d<f32>;
@group(1) @binding(9) var primary_source_rt2: texture_2d<u32>;
@group(1) @binding(10) var primary_source_identity: texture_2d<u32>;
@group(1) @binding(11) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(1) @binding(12) var primary_source_rt1:texture_2d<f32>;

${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${PRIMARY_SURFACE_LOOKUP_WGSL.replaceAll("primary_source_depth","opaque_depth")}
${wrfDdaHelpersWgsl("wrf_occ", "wrf_total", false, "wrf_source_surface")}
${wrfSourceSurfaceLookupWgsl("wrf_occ","wrf_source_surface")}
${GLASS_ACCEL_READ_WGSL}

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

fn glass_environment(dir:vec3f,includeSun:bool)->vec3f{
 let nd=normalize(dir);
 var sky=max(sample_native_environment_atlas(sky_spec_ibl,linear_sampler,nd,0.0)*params.sun_irr_sky_scale.w,vec3f(0.0));
 let radius=bitcast<f32>(params.dims_flags.w);
 if includeSun&&params.sun_dir_active.w>0.5&&radius>0.0&&dot(nd,params.sun_dir_active.xyz)>=cos(radius){
   sky+=params.sun_irr_sky_scale.rgb/max(3.14159265359*sin(radius)*sin(radius),1e-12);
 }
 return sky;
}

fn glass_try_sun_csm_cascade(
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
    return textureSampleCompareLevel(vsm_atlas_depth, vsm_compare_sampler, base_uv, clamp(clip.z + 2.0e-5, 0.0, 1.0));
  }
  return -1.0;
}

fn glass_sample_sun_csm(world_pos: vec3f, geom_n: vec3f) -> f32 {
  if ((params.dims_flags.z & 2u) == 0u || vsm_constants.atlas_and_control.z < 0.5) {
    return 1.0;
  }
  let s0 = glass_try_sun_csm_cascade(world_pos, geom_n, vsm_constants.cascade_texel_world.x, vsm_constants.cascade_vp[0], vsm_constants.cascade_atlas[0]);
  if (s0 >= 0.0) { return s0; }
  let s1 = glass_try_sun_csm_cascade(world_pos, geom_n, vsm_constants.cascade_texel_world.y, vsm_constants.cascade_vp[1], vsm_constants.cascade_atlas[1]);
  if (s1 >= 0.0) { return s1; }
  let s2 = glass_try_sun_csm_cascade(world_pos, geom_n, vsm_constants.cascade_texel_world.z, vsm_constants.cascade_vp[2], vsm_constants.cascade_atlas[2]);
  if (s2 >= 0.0) { return s2; }
  let s3 = glass_try_sun_csm_cascade(world_pos, geom_n, vsm_constants.cascade_texel_world.w, vsm_constants.cascade_vp[3], vsm_constants.cascade_atlas[3]);
  if (s3 >= 0.0) { return s3; }
  return 1.0;
}

fn glass_ggx_spec(n: vec3f, v: vec3f, l: vec3f, rough: f32, f0: f32) -> f32 {
  let nl = dot(n, l);
  let nv = dot(n, v);
  if (nl <= 0.0 || nv <= 0.0) {
    return 0.0;
  }
  let h = normalize(v + l);
  let nh = max(dot(n, h), 0.0);
  let vh = max(dot(v, h), 0.0);
  let a = max(rough * rough, 0.0012);
  let a2 = a * a;
  let denom = nh * nh * (a2 - 1.0) + 1.0;
  let d = a2 / max(3.14159265 * denom * denom, 1.0e-8);
  let k = (rough + 1.0) * (rough + 1.0) * 0.125;
  let g = (nv / max(nv * (1.0 - k) + k, 1.0e-5)) * (nl / max(nl * (1.0 - k) + k, 1.0e-5));
  let f = f0 + (1.0 - f0) * pow(1.0 - vh, 5.0);
  return min((d * g * f) / max(4.0 * nv, 1.0e-5), 64.0);
}

// Shared outgoing-radiance consumer contract: real exact hit, identity,
// actual normal and outgoing direction. Return unexposed source Rec.709.
// A view-dependent HDR sample is never substituted for arbitrary direction.
// The old WRF is only a low-frequency approximation, not complete support.
struct GlassTerminalRadiance{rgb:vec3f,qualified:bool,sampled:bool}
struct GlassBroadRadiance{rgb:vec3f,accepted:bool}
fn glass_eval_terminal(pos:vec3f,geomN:vec3f,rayDir:vec3f,rough:f32,preExposure:f32,ordinal:u32,matSlot:u32)->GlassTerminalRadiance{
 if matSlot>=shi_optics_count(){return GlassTerminalRadiance(vec3f(0.0),false,false);}
 let opt=shi_load_optics(matSlot);let clip=params.view_proj*vec4f(pos,1.0);
 // Current temporal identity is a lossless physical instance slot + 1.
 // The exact geometry query and the real raster winner must map to the
 // same ordinal; special foliage/impostor identities are not instance IDs.
 if (params.dims_flags.z&32u)!=0u&&clip.w>0.0&&clip.z>=0.0&&clip.z<=clip.w{
   let uv=clip.xy/clip.w*vec2f(0.5,-0.5)+0.5;let dim=params.dims_flags.xy;
   if all(uv>=vec2f(0.0))&&all(uv<vec2f(1.0)){
     let ip=clamp(vec2i(uv*vec2f(dim)),vec2i(0),vec2i(dim)-1);
     let id=textureLoad(primary_source_identity,ip,0).x;
     let z=textureLoad(opaque_depth,ip,0);
     if id>0u&&id<0xfffffffdu&&shi_phys_to_ord(id-1u)==ordinal&&z>0.0{
       let q=glass_reconstruct_world(vec2u(ip),dim,z);
       let dp=q-pos;
       // Exact hit and raster pixel lie on the same real local surface.
       // Permit subpixel center offsets only tangentially, never a distant
       // matching-instance parallel face or an occluding front surface.
       if abs(dot(dp,geomN))<=0.001+0.05*length(dp){
         let source=primary_source_at_pixel(ip,pos,geomN,params.inv_view_proj,dim,params.dims_flags.z>>16u);
         if source.a!=0.0{
           var indirect=vec4f(0.0);
           if (params.dims_flags.z&1u)!=0u{indirect=wrf_lookup_source_incident(pos,geomN,id);}
           let albedo=textureLoad(primary_source_rt0,ip,0).rgb;
           // Shared primary product is actual diffuse DIRECT plus emission;
           // WRF contributes ONLY indirect. It does not prove the endpoint's
           // arbitrary outgoing specular/closure nor all indirect light.
           return GlassTerminalRadiance(max(source.rgb+indirect.rgb*albedo*albedo,vec3f(0.0)),false,true);
         }
       }
     }
   }
 }
 // WRF direct already contains emission, so do not add it a second
 // time. Preserve the summary's retained emitter contribution when the
 // coarse face representation loses it. The rest is explicitly partial.
 let knownEmission=wrf_unpack_rgb9e5(opt.surfaceMeta.y);
 if (params.dims_flags.z&1u)!=0u{
   let physical=shi_ord_to_phys(ordinal);
   let lookup=wrf_lookup_source_surface(pos,geomN,select(physical+1u,0xffffffffu,physical==0xffffffffu));
   if lookup.a!=0.0{return GlassTerminalRadiance(max(lookup.rgb,knownEmission),false,true);}
 }
 return GlassTerminalRadiance(knownEmission,false,any(knownEmission>vec3f(0.0))&&(opt.surfaceMeta.w>>24u)==255u);
}
// Same-pixel transmission support: actual camera depth plane and real
// physical instance only address a finite query. A real Core8 triangle
// intersection must then prove the candidate. The single raster layer
// does NOT prove all hidden subpixel geometry; keep optical quality partial.
struct GlassScreenCandidate{ordinal:u32,far:f32,predicted:f32,pixel:vec2i,normal:vec3f}
fn glass_screen_candidate_missing()->GlassScreenCandidate{return GlassScreenCandidate(0xffffffffu,0.0,0.0,vec2i(-1),vec3f(0.0));}
fn glass_screen_transparent_clear(ro:vec3f,rd:vec3f,far:f32)->bool{
 // A small real compact transparent set can test exact same-frame leaf
 // bounds directly. A larger/incomplete set retains the current world TLAS.
 if (params.dims_flags.z&64u)!=0u&&glass_accel[0].y<=16u{
   let count=glass_accel[0].y;let start=GLASS_ACCEL_HEADER+(glass_accel[0].x+3u)/4u;
   for(var i=0u;i<count;i++){
     let ord=glass_accel[start+(i>>2u)][i&3u];let leaf=glass_accel_leaf(ord);
     if leaf==0xffffffffu{return false;}let b=shi_load_top(leaf);
     if glass_accel_box(ro,rd,b.low,b.high,far){return false;}
   }
   return true;
 }
 return !glass_other_bounds_before(ro,rd,far,0xffffffffu,4u);
}
fn glass_try_same_pixel_candidate(ro:vec3f,rd:vec3f)->GlassScreenCandidate{
 if (params.dims_flags.z&288u)!=288u{return glass_screen_candidate_missing();}
 let clip=params.view_proj*vec4f(ro,1.0);let dim=params.dims_flags.xy;
 if !(clip.w>0.0&&clip.z>0.0&&clip.z<clip.w){return glass_screen_candidate_missing();}
 let uv=clip.xy/clip.w*vec2f(.5,-.5)+.5;
 if any(uv<vec2f(0.0))||any(uv>=vec2f(1.0)){return glass_screen_candidate_missing();}
 let ip=vec2i(uv*vec2f(dim));let z=textureLoad(opaque_depth,ip,0);
 if !(z>0.0&&clip.z/clip.w>z){return glass_screen_candidate_missing();}
 let id=textureLoad(primary_source_identity,ip,0).x;if id==0u||id>=0xfffffffdu{return glass_screen_candidate_missing();}
 let ordinal=shi_phys_to_ord(id-1u);
 if ordinal>=shi_core_cfg.counts.x||!shi_tr_valid(ordinal)||(shi_inst_flags(ordinal)&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.AuthoredSourceHeight}u)!=0u{return glass_screen_candidate_missing();}
 let raw=textureLoad(primary_source_rt2,ip,0).xy;if !deferred_is_valid_pixel(raw.y,params.dims_flags.z>>16u){return glass_screen_candidate_missing();}
 let n=deferred_unpack_oct8((raw.y>>8u)&65535u);let cosOut=-dot(n,rd);if cosOut<=1e-6{return glass_screen_candidate_missing();}
 let p=glass_reconstruct_world(vec2u(ip),dim,z);let t=dot(p-ro,n)/dot(rd,n);
 if !(t>1e-4&&t<1e6){return glass_screen_candidate_missing();}
 let q=ro+rd*t;let ct=params.view_proj*vec4f(q,1.0);
 if !(ct.w>0.0&&ct.z>=0.0&&ct.z<=ct.w){return glass_screen_candidate_missing();}
 let puv=ct.xy/ct.w*vec2f(.5,-.5)+.5;
 if any(puv<vec2f(0.0))||any(puv>=vec2f(1.0))||any(vec2i(puv*vec2f(dim))!=ip){return glass_screen_candidate_missing();}
 let sample=textureLoad(primary_incident,ip/2,0);if sample.a<=0.0{return glass_screen_candidate_missing();}
 let sp=textureLoad(primary_source_rt1,ip,0);let f0=sp.rgb*sp.rgb;let al=textureLoad(primary_source_rt0,ip,0).rgb;
 let F=f0+(vec3f(1.0)-f0)*pow(1.0-clamp(cosOut,0.0,1.0),5.0);
 // Shared primary is diffuse. Direction-sensitive dominant endpoints and
 // true delta reflectors remain in the real world path (incomplete optics).
 if max(F.x,max(F.y,F.z))>max(al.x*al.x,max(al.y*al.y,al.z*al.z))||(sp.a==0.0&&any(f0>vec3f(0.0))){return glass_screen_candidate_missing();}
 let far=t+max(.002,t*.005);if !glass_screen_transparent_clear(ro,rd,far){return glass_screen_candidate_missing();}
 return GlassScreenCandidate(ordinal,far,t,ip,n);
}
fn glass_confirm_same_pixel_candidate(ro:vec3f,rd:vec3f,s:GlassScreenCandidate,q:RfrQueryResult)->bool{
 if q.key.y!=s.ordinal{return false;}let t=bitcast<f32>(q.key.x);
 if abs(t-s.predicted)>max(.002,s.predicted*.005){return false;}
 let h=rfr_decode_hit_with_bary_opts(rfr_pack_compact(q,s.far),rd,q.barycentric,false,false);
 if !h.hit{return false;}let n=select(h.worldGeomNormal,-h.worldGeomNormal,dot(h.worldGeomNormal,rd)>0.0);
 if dot(n,s.normal)<.97{return false;}
 let clip=params.view_proj*vec4f(ro+rd*t,1.0);if clip.w<=0.0{return false;}
 let uv=clip.xy/clip.w*vec2f(.5,-.5)+.5;if any(uv<vec2f(0.0))||any(uv>=vec2f(1.0)){return false;}
 return all(vec2i(uv*vec2f(params.dims_flags.xy))==s.pixel);
}
fn glass_try_broad_terminal(ro:vec3f,rd:vec3f,rough:f32)->GlassBroadRadiance{
 if rough<=0.0||(params.dims_flags.z&1u)==0u{return GlassBroadRadiance(vec3f(0.0),false);}
 // A 110m maximum cone that never spans even the finest voxel cannot
 // possibly satisfy the physical footprint test: do not execute dead DDA.
 if rough*rough*110.0<wrf_cascade_info(0u).w{return GlassBroadRadiance(vec3f(0.0),false);}
 let d=wrf_trace_dda(ro,rd,0.0,110.0,0u,false,true);
 // The physical angular footprint must already span the world cache's
 // spatial representation. Foreign transparent bounds require real geometry.
 if d.hit&&rough*rough*d.t>=wrf_voxel_size_at(ro+rd*d.t)&&!glass_other_bounds_before(ro,rd,d.t,0xffffffffu,4u){
   return GlassBroadRadiance(max(d.radiance,vec3f(0.0)),true);
 }
 return GlassBroadRadiance(vec3f(0.0),false);
}

${GLASS_GEOMETRY_PATH_WGSL}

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
  if !active_px{return;}
  let g0=textureLoad(glass_gbuf,px,0);
  let post_bg=textureLoad(opaque_hdr,px,0);
  let g_rz=textureLoad(glass_depth,px,0);
  let pre_exp=params.camera_pos_exposure.w;
  let cam_pos=params.camera_pos_exposure.xyz;
  let ordinal=shi_phys_to_ord(g0.w);
  let cellBase=(local_id.y&~1u)*8u+(local_id.x&~1u);let cellMask=select(tile.y,tile.z,cellBase>=32u);
  let cellBits=(1u<<(cellBase&31u))|(1u<<((cellBase+1u)&31u))|(1u<<((cellBase+8u)&31u))|(1u<<((cellBase+9u)&31u));
  let vm_owner=(lid&31u)==countTrailingZeros(cellMask&cellBits)&&(params.dims_flags.z&8u)!=0u;
  let vm_idx=((local_id.y>>1u)<<2u)|(local_id.x>>1u);
  // A missing or nonqualified same-generation physical-slot mapping is
  // explicitly unavailable. Never invent the source material from a 16-bit
  // raster handle or retrace a primary camera ray to guess the identity.
  if ordinal>=shi_core_cfg.counts.x||!shi_tr_valid(ordinal){
    tile_color[job*64u+lid]=vec2u(pack2x16float(post_bg.rg),pack2x16float(post_bg.ba));
    if vm_owner{tile_vm[job*16u+vm_idx]=vec2u(0u,pack2x16float(vec2f(0.0,1.0)));}
    ${lightingTerms?"trans_terms[pixel.y*dims.x+pixel.x]=vec2u(0u);":""}
    return;
  }
  let mat_slot=shi_inst_mat_slot(ordinal);
  if mat_slot>=shi_optics_count(){
    tile_color[job*64u+lid]=vec2u(pack2x16float(post_bg.rg),pack2x16float(post_bg.ba));
    if vm_owner{tile_vm[job*16u+vm_idx]=vec2u(0u,pack2x16float(vec2f(0.0,1.0)));}
    ${lightingTerms?"trans_terms[pixel.y*dims.x+pixel.x]=vec2u(0u);":""}
    return;
  }
  let opt=shi_load_optics(mat_slot);
  let br=unpack4x8unorm(g0.z);let base_col=max(br.rgb*br.rgb,vec3f(0.0));
  let rough=br.a*br.a;
  let p_entry=glass_reconstruct_world(pixel,dims,g_rz);
  let v_dir=normalize(cam_pos-p_entry);let incoming=-v_dir;
  // Source boundary was captured with true authored side orientation.
  let n_sh=glass_oct_decode(unpack2x16snorm(g0.x));
  let n_geom=glass_oct_decode(unpack2x16snorm(g0.y));
  let entering=dot(n_geom,v_dir)>0.0;
  let ng1=select(-n_geom,n_geom,entering);
  let faceSh=select(-n_sh,n_sh,dot(n_sh,v_dir)>0.0);
  let n1=select(ng1,faceSh,dot(faceSh,ng1)>0.0);
  let ior=max(opt.sigmaAIor.w,1.0);
  let sigma=max(opt.sigmaAIor.rgb,vec3f(0.0));
  // Authored zero thickness selects the actual thin sheet closure; a
  // positive volume thickness NEVER determines the geometric exit.
  let is_thin=bitcast<f32>(opt.optMeta.x)<=1e-5;
  let transmission=clamp(bitcast<f32>(opt.optMeta.w),0.0,1.0);
  let disp=max(bitcast<f32>(opt.optMeta.z),0.0);
  let seed=wrf_hash32(pixel.x+pixel.y*dims.x+((params.dims_flags.z>>16u)*0x9e3779b9u));
  let channel=select(3u,min(u32(glass_rand(seed^0x1ba4e5d3u)*3.0),2u),disp>0.0);
  let eta=glass_channel_eta(ior,disp,channel);
  let etaI=select(eta,1.0,entering||is_thin);
  let etaT=select(1.0,eta,entering||is_thin);
  let m=glass_microfacet(n1,rough,seed);
  let vm=dot(v_dir,m);
  let f1=glass_fresnel_exact(vm,etaI,etaT);
  let r_front=select(f1,2.0*f1/max(1.0+f1,1.0e-8),is_thin);
  let reflectDir=reflect(incoming,m);
  var transDir=refract(incoming,m,etaI/etaT);
  if is_thin{transDir=incoming;if rough>0.0{transDir=reflect(reflect(incoming,m),n1);}}
  let cameraBeer=select(exp(-sigma*length(cam_pos-p_entry)),vec3f(1.0),entering||is_thin);
  let channelWeight=glass_channel_weight(channel)*cameraBeer;
  var reflectionWeight=channelWeight*r_front*glass_micro_weight(n1,m,v_dir,reflectDir,rough);
  var transmissionWeight=channelWeight*(1.0-r_front)*transmission*glass_micro_weight(n1,m,v_dir,transDir,rough);
  if entering||is_thin{transmissionWeight*=base_col;}
  if !is_thin{transmissionWeight*=(etaI/etaT)*(etaI/etaT);}
  if vm<=0.0||dot(reflectDir,ng1)<=0.0{reflectionWeight=vec3f(0.0);}
  if vm<=0.0||dot(transDir,ng1)>=0.0||dot(transDir,transDir)<=1e-12{transmissionWeight=vec3f(0.0);}
  let empty=GlassMedium(GLASS_NO_MEDIUM,1.0,vec3f(0.0));
  let volume=GlassMedium(ordinal,eta,sigma);
  var sourceComplete=transmission>0.0;
  // Back-facing volume means the camera is inside the actual receiver.
  // Without a current unique-containing proof, overlapping foreign media
  // cannot acquire full optical qualification.
  if !entering&&!is_thin&&glass_other_bounds_before(cam_pos,incoming,length(p_entry-cam_pos),ordinal,4u){sourceComplete=false;}
  if is_thin&&rough>0.0{sourceComplete=false;}
  var pathQualified=sourceComplete;var pathReactive=glass_instance_reactive(ordinal);var sampleValid=true;var transContribution=vec3f(0.0);var reflContribution=vec3f(0.0);
  var transPosition=p_entry;var transOrdinal=GLASS_NO_MEDIUM;var transValid=false;
  var sum=vec3f(0.0);
  // Deterministic primary split with one actual geometry path call site;
  // secondary Fresnel events sample inside their own real medium.
  for(var branch=0u;branch<2u;branch++){
    let isRefl=branch==0u;var medium=empty;
    if !is_thin&&((isRefl&&!entering)||(!isRefl&&entering)){medium=volume;}
    let weight=select(transmissionWeight,reflectionWeight,isRefl);
    if all(weight==vec3f(0.0)){continue;}
    let rd=normalize(select(transDir,reflectDir,isRefl));
    let path=glass_trace_path(p_entry,n_geom,rd,medium,weight,channel,rough,
       seed^select(0xa9bad1d3u,0xa2ec115du,isRefl),lid,!isRefl||rough==0.0,!isRefl);
    sum+=path.radiance;pathQualified=pathQualified&&path.qualified;pathReactive=pathReactive||path.reactive;sampleValid=sampleValid&&path.sampled;
    if isRefl{reflContribution=path.radiance;}else{transContribution=path.radiance;}
    if !isRefl&&path.sampled&&!path.escaped{transPosition=path.endpoint;transOrdinal=path.ordinal;transValid=true;}
  }
  // The existing ordinary direct substrate remains explicitly approximate;
  // geometrically exact endpoints do not imply complete lighting.
  let hasSun=params.sun_dir_active.w>0.5;let sun=params.sun_dir_active.xyz;
  var sunVis=0.0;
  if hasSun&&dot(ng1,sun)>0.0{sunVis=glass_sample_sun_csm(p_entry,ng1);}
  if hasSun&&rough>0.0&&sunVis>0.0{
    let f0=pow((etaI-etaT)/max(etaI+etaT,1.0e-8),2.0);
    sum+=channelWeight*params.sun_irr_sky_scale.rgb*glass_ggx_spec(n1,v_dir,sun,rough,f0)*sunVis;
    pathQualified=false;
  }
  if transmission<1.0{
    let irr=max(sample_native_environment_atlas(sky_spec_ibl,linear_sampler,n1,0.95),vec3f(0.0))*params.sun_irr_sky_scale.w*3.14159265+
      params.sun_irr_sky_scale.rgb*max(dot(n1,sun),0.0)*sunVis;
    sum+=cameraBeer*base_col*irr*((1.0-r_front)*(1.0-transmission)/3.14159265);
    pathQualified=false;
  }
  let final_rgb=eengine_linear_rec709_to_rec2020_fp16_safe(max(sum*pre_exp,vec3f(0.0)));
  tile_color[job*64u+lid]=vec2u(pack2x16float(final_rgb.rg),pack2x16float(vec2f(final_rgb.b,post_bg.a)));
  if vm_owner{
    let curr_uv=(vec2f(pixel)+0.5)/vec2f(dims);
    let prev_clip=params.prev_view_proj*vec4f(glass_previous_position(p_entry,ordinal),1.0);
    let prevValid=prev_clip.w>1e-4;
    let prev_uv=select(curr_uv,vec2f(prev_clip.x/prev_clip.w*0.5+0.5,0.5-prev_clip.y/prev_clip.w*0.5),prevValid);
    var mv=curr_uv-prev_uv;var dom=0.0;
    // Two deterministic primary lobes retain all real contributions. A
    // current actual endpoint can be a stable sampled signal even while its
    // complete directional optics remain explicitly unsupported. Swept
    // dynamic geometry/epoch and actual correspondence still invalidate.
    var stable=(params.dims_flags.z&128u)!=0u&&sampleValid&&!pathReactive&&prevValid;
    if transValid&&transOrdinal<shi_core_cfg.counts.x{
      let cp=params.prev_view_proj*vec4f(glass_previous_position(transPosition,transOrdinal),1.0);
      let cc=params.view_proj*vec4f(transPosition,1.0);
      if cp.w>1e-4&&cc.w>1e-4{
        let ep=vec2f(cp.x/cp.w*.5+.5,.5-cp.y/cp.w*.5);let ec=vec2f(cc.x/cc.w*.5+.5,.5-cc.y/cc.w*.5);let endMotion=ec-ep;
        let mismatch=length((endMotion-mv)*vec2f(dims));
        let lum=vec3f(.2126,.7152,.0722);let transmitted=dot(transContribution,lum);let reflected=dot(reflContribution,lum);
        if stable&&rough==0.0&&disp==0.0&&transmitted>=19.0*reflected{mv=endMotion;dom=.96;}
        else{stable=stable&&mismatch<=.5;}
      }else{stable=false;}
    }else{stable=stable&&length(mv*vec2f(dims))<=.5;}
    let react=select(1.0,.12,stable);
    tile_vm[job*16u+vm_idx]=vec2u(pack2x16float(mv),pack2x16float(vec2f(dom,react)));
  }

  ${
    lightingTerms
      ? `{
    let delta_709 = eengine_linear_rec2020_to_rec709(final_rgb - post_bg.rgb) / pre_exp;
    let clamped = clamp(delta_709, vec3f(-65504.0), vec3f(65504.0));
    trans_terms[pixel.y * dims.x + pixel.x] = vec2u(pack2x16float(clamped.rg), pack2x16float(vec2f(clamped.b,select(0.0,1.0,pathQualified))));
  }`
      : ""
  }
}
`;
}

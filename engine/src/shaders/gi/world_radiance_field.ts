import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import {
  GI_LIGHT_GRID_COARSE_SPAN, GI_LIGHT_GRID_COUNTS_OFFSET,
  GI_LIGHT_GRID_INDICES_OFFSET, GI_LIGHT_GRID_TAIL_META_OFFSET, GI_LIGHT_GRID_TAIL_POOL_OFFSET,
} from "../../gpu/GiLightGridAbi.js";
import { LIGHT_ATTENUATION_WGSL } from "../light_attenuation.js";
import { VSM_SAMPLING_TYPES_WGSL } from "../vsm/vsm_sampling.js";
import { giCwbvh8RefractTraceCore8InlineWgsl } from "./gi_cwbvh8.js";
import { GI_SCENE_RAY_WGSL } from "./gi_scene_query.js";
import { LIGHTING_BRDF_TYPES_WGSL,LIGHTING_BRDF_MATH_WGSL } from "../lighting_brdf.js";
import { ENVIRONMENT_BRDF_WGSL } from "../native/native_environment_brdf.js";
import { AUTHORED_INDEPENDENT_DIRECTIONAL_ENERGY_WGSL } from "../authored_independent_directional_energy.js";
import { giWorldEnvironmentAtlasWgsl, giWorldEnvironmentWgsl } from "./gi_world_environment.js";

/**
 * Unified 3-Cascade 6-Face World Radiance Field (`WorldRadianceField`).
 *
 * Replaces the deadlocking SHaRC hash cache and multi-cascade software CWBVH-8 GI tracing
 * with a single world-space 3-cascade toroidal clipmap of 6-directional surface voxels:
 *   - Cascade 0: 64 x 32 x 64 @ 0.25 m/voxel (16 x 8 x 16 m near field)
 *   - Cascade 1: 64 x 32 x 64 @ 0.75 m/voxel (48 x 24 x 48 m mid field)
 *   - Cascade 2: 64 x 32 x 64 @ 2.25 m/voxel (144 x 72 x 144 m far field)
 *
 * Each occupied voxel stores 6 directional faces (+X, -X, +Y, -Y, +Z, -Z) to distinguish facing sides.
 * Voxel discretization and unresolved directional support still require validation. Direct sun + local lighting is injected
 * immediately on Frame 0 (zero PENDING deadlock), followed by 2-level occupancy-mip DDA
 * iterative multi-bounce propagation; convergence needs separate evidence.
 */

export const WRF_CASCADES = 3;
export const WRF_DIM_X = 64;
export const WRF_DIM_Y = 32;
export const WRF_DIM_Z = 64;
export const WRF_CASCADE_VOXELS = WRF_DIM_X * WRF_DIM_Y * WRF_DIM_Z; // 131,072
export const WRF_TOTAL_VOXELS = WRF_CASCADES * WRF_CASCADE_VOXELS; // 393,216

export const WRF_MASK_X = WRF_DIM_X / 4; // 16
export const WRF_MASK_Y = WRF_DIM_Y / 2; // 16
export const WRF_MASK_Z = WRF_DIM_Z / 4; // 16
export const WRF_CASCADE_MASK = WRF_MASK_X * WRF_MASK_Y * WRF_MASK_Z; // 4,096 words = 16 KiB (1 bit/voxel in 4x2x4 blocks)
export const WRF_TOTAL_MASK = WRF_CASCADES * WRF_CASCADE_MASK; // 12,288 words = 49.15 KiB

export const WRF_COARSE_X = WRF_DIM_X / 8; // 8
export const WRF_COARSE_Y = WRF_DIM_Y / 4; // 8
export const WRF_COARSE_Z = WRF_DIM_Z / 8; // 8
export const WRF_CASCADE_COARSE_WORDS = (WRF_COARSE_X * WRF_COARSE_Y * WRF_COARSE_Z) / 32; // 16 words = 64 B (8x4x8 blocks)
export const WRF_TOTAL_COARSE_WORDS = WRF_CASCADES * WRF_CASCADE_COARSE_WORDS; // 48 words = 192 B

export const WRF_OCC_MIP0_OFFSET = 0;
export const WRF_OCC_MASK_OFFSET = WRF_TOTAL_VOXELS;
export const WRF_OCC_COARSE_OFFSET = WRF_TOTAL_VOXELS + WRF_TOTAL_MASK;
export const WRF_OCC_ARENA_WORDS = WRF_OCC_COARSE_OFFSET + WRF_TOTAL_COARSE_WORDS; // 405,552 words = 1.62 MB (49.3 KiB DDA working set!)

export const WRF_FACES = 6;
/** Fast compact-list capacity, not a limit on represented faces. */
export const WRF_MAX_ACTIVE_FACES = 262144;
export const WRF_TOTAL_FACES = WRF_TOTAL_VOXELS * WRF_FACES;
// Anchor depth/geometric normal, shading normal, broad response/status, emission, true ordinal and triangle key.
export const WRF_SURFACE_WORDS = 9;
export const WRF_FIELD_SURFACE_OFFSET = Math.ceil(WRF_OCC_ARENA_WORDS / 64)*64;
export const WRF_FIELD_DIRECT_OFFSET = WRF_FIELD_SURFACE_OFFSET + WRF_TOTAL_FACES*WRF_SURFACE_WORDS;
export const WRF_FIELD_TOTAL_OFFSET = WRF_FIELD_DIRECT_OFFSET + WRF_TOTAL_FACES;
export const WRF_FIELD_QUALITY_OFFSET=WRF_FIELD_TOTAL_OFFSET+WRF_TOTAL_FACES;
export const WRF_FIELD_WORDS=WRF_FIELD_QUALITY_OFFSET+WRF_TOTAL_FACES;
// Ray (12) and target face (1). Actual hit facts and material output have separate WebGPU usage scopes.
// Capacity is a batch partition, never a representation limit.
export const WRF_SAMPLE_WORDS = 13;
export const WRF_ACTIVE_DENSE_FLAG = 0x80000000;
/** A monotonic ray crosses at most dimX+dimY+dimZ planes per cascade, plus cascade transitions. */
export const WRF_DDA_MAX_STEPS = WRF_CASCADES * (WRF_DIM_X + WRF_DIM_Y + WRF_DIM_Z + 2);
export const WRF_VOXEL_SIZES: readonly [number, number, number] = [0.25, 0.75, 2.25];
export const WRF_PARAMS_BYTES = 160; // 10 x vec4

/**
 * Shared WGSL struct, rgb9e5 codec, 6-face helpers, and watertight 3-cascade
 * 2-level-mipmap-accelerated occupancy DDA. Reused by WorldRadianceField direct/bounce
 * passes, ScreenProbeGi, and future unified reflections/glass.
 */
export const WRF_COMMON_WGSL = /* wgsl */ `
const WRF_PI: f32 = 3.14159265358979323846;
const WRF_INV_PI: f32 = 0.31830988618379067154;
const WRF_CASCADES: u32 = ${WRF_CASCADES}u;
const WRF_DIM_X: u32 = ${WRF_DIM_X}u;
const WRF_DIM_Y: u32 = ${WRF_DIM_Y}u;
const WRF_DIM_Z: u32 = ${WRF_DIM_Z}u;
const WRF_CASCADE_VOXELS: u32 = ${WRF_CASCADE_VOXELS}u;
const WRF_MASK_X: u32 = ${WRF_MASK_X}u;
const WRF_MASK_Y: u32 = ${WRF_MASK_Y}u;
const WRF_MASK_Z: u32 = ${WRF_MASK_Z}u;
const WRF_CASCADE_MASK: u32 = ${WRF_CASCADE_MASK}u;
const WRF_CASCADE_COARSE_WORDS: u32 = ${WRF_CASCADE_COARSE_WORDS}u;
const WRF_OCC_MASK_OFF: u32 = ${WRF_OCC_MASK_OFFSET}u;
const WRF_OCC_COARSE_OFF: u32 = ${WRF_OCC_COARSE_OFFSET}u;
const WRF_SOLID_BIT: u32 = 64u;
const WRF_SURFACE_OFF:u32=${WRF_FIELD_SURFACE_OFFSET}u;
const WRF_DIRECT_OFF:u32=${WRF_FIELD_DIRECT_OFFSET}u;
const WRF_TOTAL_OFF:u32=${WRF_FIELD_TOTAL_OFFSET}u;
const WRF_QUALITY_OFF:u32=${WRF_FIELD_QUALITY_OFFSET}u;

struct WrfParams {
  // Per-cascade world origin (min corner in world meters) and voxel size in w.
  cascade0: vec4f,
  cascade1: vec4f,
  cascade2: vec4f,
  sunDirection: vec4f,   // xyz = unit dir TO sun, w = hasSun (1 or 0)
  sunIrradiance: vec4f,  // rgb = W/m^2 linear Rec.709, w = bounceAlpha (0..1)
  cameraWorld: vec4f,    // xyz = camera position, w = activeCascadeMask / misc
  ctrl: vec4u,           // x = frameIndex, y = bouncePassIdx, z = dirtyCascadeMask, w = lightCount
  extra: vec4u,          // x = gbufWidth, y = gbufHeight, z = gbufFrameIndex, w = flags
  pad0: vec4u,
  pad1: vec4u,
}

fn wrf_voxel_index(c: u32, vx: u32, vy: u32, vz: u32) -> u32 {
  return c * WRF_CASCADE_VOXELS + ((vz * WRF_DIM_Y + vy) * WRF_DIM_X + vx);
}

fn wrf_mask_word(c: u32, bx: u32, by: u32, bz: u32) -> u32 {
  return WRF_OCC_MASK_OFF + c * WRF_CASCADE_MASK + ((bz * WRF_MASK_Y + by) * WRF_MASK_X + bx);
}

fn wrf_mask_bit(vx: u32, vy: u32, vz: u32) -> u32 {
  return (vx & 3u) | ((vy & 1u) << 2u) | ((vz & 3u) << 3u);
}

fn wrf_coarse_bit_index(cx: u32, cy: u32, cz: u32) -> u32 {
  return (cz * 8u + cy) * 8u + cx;
}

fn wrf_face_normal(face: u32) -> vec3f {
  switch (face) {
    case 0u: { return vec3f(1.0, 0.0, 0.0); }
    case 1u: { return vec3f(-1.0, 0.0, 0.0); }
    case 2u: { return vec3f(0.0, 1.0, 0.0); }
    case 3u: { return vec3f(0.0, -1.0, 0.0); }
    case 4u: { return vec3f(0.0, 0.0, 1.0); }
    default: { return vec3f(0.0, 0.0, -1.0); }
  }
}

fn wrf_oct_encode(n: vec3f) -> vec2f {
  let p=n.xy/max(abs(n.x)+abs(n.y)+abs(n.z),1.0e-10);
  return select((1.0-abs(p.yx))*select(vec2f(-1.0),vec2f(1.0),p>=vec2f(0.0)),p,n.z>=0.0);
}
fn wrf_oct_decode(p:vec2f)->vec3f {
  var n=vec3f(p,1.0-abs(p.x)-abs(p.y));
  n=vec3f(n.xy+select(vec2f(1.0),vec2f(-1.0),n.xy>=vec2f(0.0))*max(-n.z,0.0),n.z);
  return normalize(n);
}
fn wrf_shading_normal(w:u32)->vec3f{return wrf_oct_decode(unpack4x8snorm(w).xy);}
fn wrf_glossy_normal(w:u32)->vec3f{return wrf_oct_decode(unpack4x8snorm(w).zw);}
fn wrf_pack_anchor(depth:f32,n:vec3f)->u32 {
  let oct=vec2u(round(clamp(wrf_oct_encode(n)*0.5+0.5,vec2f(0.0),vec2f(1.0))*1023.0));
  return u32(round(clamp(depth,0.0,1.0)*4095.0))|(oct.x<<12u)|(oct.y<<22u);
}
fn wrf_anchor_normal(w:u32)->vec3f {
  return wrf_oct_decode(vec2f(f32((w>>12u)&1023u),f32(w>>22u))*(2.0/1023.0)-1.0);
}
fn wrf_anchor_pos(w:u32,center:vec3f,face:u32,size:f32)->vec3f {
  return center+abs(wrf_face_normal(face))*((f32(w&4095u)/4095.0-0.5)*size);
}

fn wrf_pack_rgb9e5(rgbIn: vec3f) -> u32 {
  let rgb = clamp(max(rgbIn, vec3f(0.0)), vec3f(0.0), vec3f(65408.0));
  let maxC = max(rgb.r, max(rgb.g, rgb.b));
  if (!(maxC > 1.0e-7)) {
    return 0u;
  }
  // Zero-SFU IEEE-754 bit-extract shared exponent (0 log2, 0 exp2, 0 div).
  let expShared = u32(clamp(i32((bitcast<u32>(maxC) >> 23u) & 0xffu) - 111, 0, 31));
  let invDenom = bitcast<f32>((151u - expShared) << 23u);
  var r = u32(fma(rgb.r, invDenom, 0.5));
  var g = u32(fma(rgb.g, invDenom, 0.5));
  var b = u32(fma(rgb.b, invDenom, 0.5));
  var e = expShared;
  if (r > 511u || g > 511u || b > 511u) {
    if (e < 31u) {
      e += 1u;
      r = min(r >> 1u, 511u);
      g = min(g >> 1u, 511u);
      b = min(b >> 1u, 511u);
    } else {
      r = min(r, 511u);
      g = min(g, 511u);
      b = min(b, 511u);
    }
  }
  return r | (g << 9u) | (b << 18u) | (e << 27u);
}

fn wrf_unpack_rgb9e5(p: u32) -> vec3f {
  if (p == 0u) {
    return vec3f(0.0);
  }
  let e = (p >> 27u) & 31u;
  let scale = bitcast<f32>((e + 103u) << 23u);
  return vec3f(f32(p & 511u), f32((p >> 9u) & 511u), f32((p >> 18u) & 511u)) * scale;
}

fn wrf_solar_disk(dir:vec3f,sun:vec3f,irr:vec3f,radius:f32)->vec3f{
 if radius<=0.0||dot(dir,sun)<cos(radius){return vec3f(0.0);}
 return irr/max(WRF_PI*sin(radius)*sin(radius),1.0e-12);
}
fn wrf_hash32(vIn: u32) -> u32 {
  var v = vIn * 747796405u + 2891336453u;
  let word = ((v >> ((v >> 28u) + 4u)) ^ v) * 277803737u;
  return (word >> 22u) ^ word;
}

fn wrf_cosine_dir(n: vec3f, xi: vec2f) -> vec3f {
  let r = sqrt(clamp(xi.x, 0.0, 1.0));
  let phi = 2.0 * WRF_PI * xi.y;
  let z = sqrt(max(0.0, 1.0 - xi.x));
  let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(n.z) < 0.99);
  let t = normalize(cross(up, n));
  let b = cross(n, t);
  return normalize(t * (r * cos(phi)) + b * (r * sin(phi)) + n * z);
}
`;

/**
 * Minimal surface radiance lookup helpers (no DDA loop) for shaders that only perform point
 * queries into `WorldRadianceField` (e.g. `Refl/TraceCwbvh8` exact mirror shading).
 */
const WRF_CASCADE_INFO_WGSL = /* wgsl */ `
fn wrf_cascade_info(c: u32) -> vec4f {
  if (c == 0u) {
    return wrf_params.cascade0;
  }
  if (c == 1u) {
    return wrf_params.cascade1;
  }
  return wrf_params.cascade2;
}

`;

function wrfFaceSampleHelpersWgsl(occBuf:string,radBuf:string,radIsAtomic=false,surfaceBuf?:string,radOffset=0):string{
 const loadRad=(idx:string)=>radIsAtomic?`atomicLoad(&${radBuf}[${radOffset}u+${idx}])`:`${radBuf}[${radOffset}u+${idx}]`;
 return /* wgsl */ `
fn wrf_is_solid_fast(c:u32,vx:u32,vy:u32,vz:u32)->bool{
 let mw=${occBuf}[wrf_mask_word(c,vx>>2u,vy>>1u,vz>>2u)];
 return (mw&(1u<<wrf_mask_bit(vx,vy,vz)))!=0u;
}
fn wrf_load_radiance(face:u32)->vec3f{return wrf_unpack_rgb9e5(${loadRad("face")});}
${surfaceBuf===undefined?`
fn wrf_sample_voxel_dir(vIdx:u32,occ:u32,outDir:vec3f)->vec3f{
 let fs=vec3u(select(1u,0u,outDir.x>=0.0),select(3u,2u,outDir.y>=0.0),select(5u,4u,outDir.z>=0.0));
 let ws=outDir*outDir;var rgb=vec3f(0.0);var sum=0.0;
 for(var a=0u;a<3u;a++){if (occ&(1u<<fs[a]))!=0u{rgb+=wrf_load_radiance(vIdx*6u+fs[a])*ws[a];sum+=ws[a];}}
 return rgb/max(sum,1.0e-8);
}`:`
// No cross-surface averaging. A sample is a real surface point, not the
// entire cell. Select compatible normal/plane and, when known, instance.
fn wrf_surface_face(worldPos:vec3f,normal:vec3f,ordinal:u32)->u32{
 let dim=vec3f(f32(WRF_DIM_X),f32(WRF_DIM_Y),f32(WRF_DIM_Z));
 for(var c=0u;c<WRF_CASCADES;c++){
   let info=wrf_cascade_info(c);let s=info.w;
   let loc=(worldPos-info.xyz)/s;
   var best=0xffffffffu;var bestScore=1.0e10;
   // A small offset only selects a candidate cell; check its anchor plane.
   for(var k=0u;k<3u;k++){
     let delta=select(select(0.0,-0.03,k==1u),0.03,k==2u);
     let at=loc+normal*delta;
     if any(at<vec3f(0.0))||any(at>=dim){continue;}
     let vi=vec3u(floor(at));
     if !wrf_is_solid_fast(c,vi.x,vi.y,vi.z){continue;}
     let v=wrf_voxel_index(c,vi.x,vi.y,vi.z);
     let occ=${occBuf}[v];
     let center=vec3f(vi)+vec3f(0.5);
     for(var f=0u;f<6u;f++){
       if (occ&(1u<<f))==0u||dot(wrf_face_normal(f),normal)<=0.0{continue;}
       let fi=v*6u+f;let w=WRF_SURFACE_OFF+fi*9u;
       if ordinal!=0xffffffffu&&${surfaceBuf}[w+4u]!=ordinal{continue;}
       if (${surfaceBuf}[w+2u]>>24u)==0u{continue;}
       let a=${surfaceBuf}[w];let n=wrf_anchor_normal(a);
       let align=dot(n,normal);
       if align<0.65{continue;}
       let diff=loc-wrf_anchor_pos(a,center,f,1.0);
       let plane=abs(dot(diff,n));if plane>0.18{continue;}
       let score=dot(diff,diff)+2.0*plane*plane+(1.0-align);
       if score<bestScore{bestScore=score;best=fi;}
     }
   }
   if best!=0xffffffffu{return best;}
 }
 return 0xffffffffu;
}
fn wrf_surface_complete(face:u32)->bool{return (${surfaceBuf}[WRF_SURFACE_OFF+face*9u+2u]>>24u)>=2u&&(${surfaceBuf}[WRF_QUALITY_OFF+face]&7u)==4u;}
fn wrf_lookup_surface_radiance(worldPos:vec3f,normal:vec3f)->vec4f{
 let f=wrf_surface_face(worldPos,normal,0xffffffffu);
 if f==0xffffffffu{return vec4f(0.0);}
 return vec4f(wrf_load_radiance(f),select(0.25,1.0,wrf_surface_complete(f)));
}
struct WrfCellHit{face:u32,t:f32}
fn wrf_ray_cell(vIdx:u32,occ:u32,vi:vec3u,pl:vec3f,dir:vec3f,maxDt:f32)->WrfCellHit{
 let fs=vec3u(select(0u,1u,dir.x>=0.0),select(2u,3u,dir.y>=0.0),select(4u,5u,dir.z>=0.0));
 var tBest=maxDt+1.0;var best=0xffffffffu;
 for(var i=0u;i<3u;i++){
   let f=fs[i];if (occ&(1u<<f))==0u{continue;}
   let fi=vIdx*6u+f;let w=WRF_SURFACE_OFF+fi*9u;
   if (${surfaceBuf}[w+2u]>>24u)==0u{continue;}
   let a=${surfaceBuf}[w];let gn=wrf_anchor_normal(a);
   let den=dot(gn,dir);if den>=-0.02{continue;}
   let delta=wrf_anchor_pos(a,vec3f(vi)+vec3f(0.5),f,1.0)-pl;
   let t=dot(delta,gn)/den;
   if t>=-0.002&&t<=maxDt+0.002&&t<tBest{tBest=max(t,0.0);best=fi;}
 }
 return WrfCellHit(best,tBest);
}
`}
`;
}
export function wrfSurfaceLookupHelpersWgsl(occBuf:string,radBuf:string,surfaceBuf?:string,radOffset=0):string{
 return WRF_CASCADE_INFO_WGSL+wrfFaceSampleHelpersWgsl(occBuf,radBuf,false,surfaceBuf,radOffset);
}
/** Real current Native direct closure evaluator, using the retained source
 * lobe data at this actual surface. Independent dual normals and EON/coat
 * are consumed by the same BRDF as primary lighting. Unsupported extensions
 * remain bounded by the legacy material qualification, not invented.
 */
export const WRF_MATERIAL_DIRECT_WGSL=/* wgsl */ `
const PI:f32=3.14159265358979323846;
const RECIPROCAL_PI:f32=0.31830988618379067154;
const EPSILON:f32=1.0e-6;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
struct GpuPrimitiveTypeTable{direction:vec3f,color:vec3f,radius:f32,distance:f32}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
struct WrfDirectReceiver{n:vec3f,gn:vec3f,glossy:vec3f,v:vec3f,kd:vec3f,sp:vec4f,flags:u32}
fn wrf_direct_response(r:WrfDirectReceiver,l:vec3f,radius:f32)->vec3f{
 if dot(r.gn,l)<=-sin(max(radius,0.0))||dot(r.gn,r.v)<=0.0{return vec3f(0.0);}
 var m:StandardMaterial;
 m.diffuse=r.kd;m.roughness=max(r.sp.a*r.sp.a,0.002);m.occlusion=1.0;
 m.specularF0=r.sp.rgb*r.sp.rgb;m.specularF90=select(1.0,0.0,(r.flags&0x20000000u)!=0u);
 m.energyCompensation=vec3f(1.0);m.opacity=1.0;m.f82Tint=vec3f(1.0);m.coatTint=vec3f(1.0);
 m.coatNormal=r.n;m.independentGlossyNormal=r.glossy;m.independentKind=(r.flags>>24u)&3u;
 let coat=unpack4x8unorm(r.flags);
 if m.independentKind==0u{
   m.coatFactor=coat.x;m.coatRoughness=max(coat.y*coat.y,0.002);m.coatIor=1.0+1.5*coat.z;
   if (r.flags&0x04000000u)!=0u{m.diffuseRoughness=coat.y;}
 }
 if (r.flags&0xc0000000u)==0xc0000000u{return vec3f(0.0);}
 let g=SurfaceGeometry(r.n,r.gn,vec3f(0.0),r.v);
 var result:ReflectedLight;
 apply_direct_physical(vec3f(1.0),prepare_direct_physical_sphere(l,radius,g,m),&result);
 return result.diffuse+result.specular;
}
`;

/** Exact residual only when the surface representation cannot resolve a ray.
 * Status: 0 unknown, 1 real hit with shared low-frequency radiance, 2 true
 * geometry miss, 3 real hit with only partial source lighting available.
 * Unknown and partial are not sky/qualified transport.
 */
export const WRF_EXACT_RESIDUAL_WGSL=/* wgsl */ `
fn wrf_exact_world_residual(origin:vec3f,dir:vec3f,lid:u32)->vec4f{
 let q=rfr_trace_with_alpha_candidate(origin,dir,0.0001,1.0e6,7u,0xffffffffu,false,false,false,lid,vec3u(0u));
 if q.status==RFR_QUERY_MISS{return vec4f(0.0,0.0,0.0,2.0);}
 if q.status!=RFR_QUERY_HIT{return vec4f(0.0);}
 let hit=rfr_decode_hit_with_bary_opts(rfr_pack_compact(q,1.0e6),dir,q.barycentric,false,false);
 if !hit.hit{return vec4f(0.0);}
 let n=select(hit.worldGeomNormal,-hit.worldGeomNormal,dot(hit.worldGeomNormal,dir)>0.0);
 let pos=origin+dir*hit.hitT;
 let face=wrf_surface_face(pos,n,hit.ordinal);
 if face!=0xffffffffu{return vec4f(wrf_load_radiance(face),select(3.0,1.0,wrf_surface_complete(face)));}
 // Outside the surface field or an unrepresented material: preserve known
 // emitted contribution and a partial direct estimate, explicitly not complete Lo.
 if hit.matSlot>=shi_optics_count(){return vec4f(0.0,0.0,0.0,3.0);}
 let opt=shi_load_optics(hit.matSlot);
 let le=wrf_unpack_rgb9e5(opt.surfaceMeta.y);
 let sun=wrf_params.sunDirection.xyz;let nl=max(dot(n,sun),0.0);
 var direct=vec3f(0.0);
 if wrf_params.sunDirection.w>0.5&&nl>0.0 {
   let sh=rfr_trace_with_alpha_candidate(pos+n*0.0005,sun,0.0001,1.0e6,3u,0xffffffffu,false,true,true,lid,vec3u(0u));
   if sh.status==RFR_QUERY_MISS{direct=unpack4x8unorm(opt.surfaceMeta.x).rgb*wrf_params.sunIrradiance.rgb*(nl*WRF_INV_PI);}
 }
 return vec4f(le+direct,3.0);
}
`;

/**
 * Generates read-only hierarchical 3-cascade DDA functions bound to `occBuf` and optional `radBuf`.
 * Keeps the shader modular so `wrfInjectDirect` (shadow-only), `wrfPropagateBounce`, and `ScreenProbeGi`
 * share the exact same watertight traversal math.
 */
export function wrfDdaHelpersWgsl(
  occBuf: string,
  radBuf: string | null,
  radIsAtomic = false, surfaceBuf?:string, radOffset=0
): string {
  const sampleFaceFn = radBuf !== null
    ? wrfFaceSampleHelpersWgsl(occBuf, radBuf, radIsAtomic, surfaceBuf, radOffset) + /* wgsl */ `
fn wrf_voxel_size_at(worldPos: vec3f) -> f32 {
  let dimF = vec3f(f32(WRF_DIM_X), f32(WRF_DIM_Y), f32(WRF_DIM_Z));
  for (var c = 0u; c < WRF_CASCADES; c++) {
    let info = wrf_cascade_info(c);
    let rel = (worldPos - info.xyz) / info.w;
    if (all(rel >= vec3f(0.0)) && all(rel < dimF)) {
      return info.w;
    }
  }
  return wrf_cascade_info(WRF_CASCADES - 1u).w;
}

fn wrf_safe_dda_base(p0: vec3f, n0: vec3f) -> vec4f {
  let dimF = vec3f(f32(WRF_DIM_X), f32(WRF_DIM_Y), f32(WRF_DIM_Z));
  var cFound = WRF_CASCADES - 1u;
  for (var c = 0u; c < WRF_CASCADES; c++) {
    let info = wrf_cascade_info(c);
    let rel = (p0 - info.xyz) / info.w;
    if (all(rel >= vec3f(0.0)) && all(rel < dimF)) {
      cFound = c;
      break;
    }
  }
  let info = wrf_cascade_info(cFound);
  let s = info.w;
  // Compute exact distance along n0 to exit the voxel containing p0 (matching wrf_voxelize consistent stamp).
  let pIn = p0 + vec3f(1.0e-4);
  let vMin = info.xyz + floor((pIn - info.xyz) / s) * s;
  let vMax = vMin + vec3f(s);
  let bx = select(vMin.x, vMax.x, n0.x > 0.0);
  let by = select(vMin.y, vMax.y, n0.y > 0.0);
  let bz = select(vMin.z, vMax.z, n0.z > 0.0);
  let tx = select(1.0e9, (bx - p0.x) / n0.x, abs(n0.x) > 0.05);
  let ty = select(1.0e9, (by - p0.y) / n0.y, abs(n0.y) > 0.05);
  let tz = select(1.0e9, (bz - p0.z) / n0.z, abs(n0.z) > 0.05);
  let exitN = clamp(min(tx, min(ty, tz)), 0.0, s) + 0.08 * s;
  var pOut = p0 + n0 * exitN;
  // Guard against sub-millimeter reverse-Z depth error at far distances using L1-resident 1-bit bitmask.
  let viOut = vec3i(floor((pOut - info.xyz) / s));
  if (
    viOut.x >= 0 && viOut.x < i32(WRF_DIM_X) &&
    viOut.y >= 0 && viOut.y < i32(WRF_DIM_Y) &&
    viOut.z >= 0 && viOut.z < i32(WRF_DIM_Z)
  ) {
    if (wrf_is_solid_fast(cFound, u32(viOut.x), u32(viOut.y), u32(viOut.z))) {
      pOut += n0 * s;
    }
  }
  return vec4f(pOut, s);
}

fn wrf_safe_dda_origin(p0: vec3f, n0: vec3f, dir: vec3f, tSafe: f32) -> vec3f {
  let b = wrf_safe_dda_base(p0, n0);
  return b.xyz + dir * max(0.06 * b.w, tSafe);
}

${surfaceBuf===undefined?`fn wrf_lookup_surface_radiance(worldPos: vec3f, normal: vec3f) -> vec4f {
  // Query finest cascade containing worldPos using L1-cached 1-bit mask before reading wrf_occ/wrf_total.
  for (var c = 0u; c < WRF_CASCADES; c++) {
    let info = wrf_cascade_info(c);
    let s = info.w;
    let invS = 1.0 / s;
    let offsets = array<f32, 3>(-0.05, -0.55, 0.25);
    for (var k = 0u; k < 3u; k++) {
      let rel = (worldPos + normal * (offsets[k] * s) - info.xyz) * invS;
      let vi = vec3i(floor(rel));
      if (vi.x >= 0 && vi.x < i32(WRF_DIM_X) && vi.y >= 0 && vi.y < i32(WRF_DIM_Y) && vi.z >= 0 && vi.z < i32(WRF_DIM_Z)) {
        let ux = u32(vi.x);
        let uy = u32(vi.y);
        let uz = u32(vi.z);
        if (wrf_is_solid_fast(c, ux, uy, uz)) {
          let vIdx = wrf_voxel_index(c, ux, uy, uz);
          let occ = ${occBuf}[vIdx];
          return vec4f(wrf_sample_voxel_dir(vIdx, occ, normal), 1.0);
        }
      }
    }
  }
  return vec4f(0.0);
}`:""}
`
    : "";

  return /* wgsl */ `
${WRF_CASCADE_INFO_WGSL}
${sampleFaceFn}

struct WrfDdaHit {
  hit:bool,
  t:f32,
  radiance:vec3f,
  face:u32,
}

fn wrf_step_out_of_block3_u(posLocal: vec3f, vi: vec3u, invDir: vec3f, dirPos: vec3<bool>, blockMask: vec3u, blockSize: vec3f) -> f32 {
  let bMin = vec3f(vi & blockMask);
  let nextBound = select(bMin, bMin + blockSize, dirPos);
  let dt = (nextBound - posLocal) * invDir;
  return max(min(dt.x, min(dt.y, dt.z)), 0.0) + 0.002;
}

fn wrf_trace_dda(
  origin: vec3f,
  dirIn: vec3f,
  tMin: f32,
  tMax: f32,
  startCascade: u32,
  shadowOnly: bool,
  skipStartVoxel: bool
) -> WrfDdaHit {
  var result: WrfDdaHit;
  result.hit=false;
  result.face=0xffffffffu;
  result.t=tMax;
  result.radiance = vec3f(0.0);

  let dir = normalize(dirIn);
  let safeDir = vec3f(
    select(dir.x, select(-1.0e-6, 1.0e-6, dir.x >= 0.0), abs(dir.x) < 1.0e-6),
    select(dir.y, select(-1.0e-6, 1.0e-6, dir.y >= 0.0), abs(dir.y) < 1.0e-6),
    select(dir.z, select(-1.0e-6, 1.0e-6, dir.z >= 0.0), abs(dir.z) < 1.0e-6)
  );
  let invDir = vec3f(1.0) / safeDir;
  let dirPos = safeDir > vec3f(0.0);
  let dimF = vec3f(f32(WRF_DIM_X), f32(WRF_DIM_Y), f32(WRF_DIM_Z));

  var t = max(tMin, 0.0);
  var c = startCascade;
  var skippedSelf = !skipStartVoxel;
  // Hoist cascade transform out of the bounded, monotonic grid traversal.
  var curC = 0xffffffffu;
  var s = 0.25;
  var baseLocal = vec3f(0.0);
  var dirLocal = vec3f(0.0);
  // L1/L2-resident 2-level bitmask DDA (192 B coarse 8x4x8 + 49.15 KiB exact 4x2x4 1-bit mask -> 0 mip0 loads on empty/shadow!).
  for (var iter = 0u; iter < ${WRF_DDA_MAX_STEPS}u; iter++) {
    if (t >= tMax || c >= WRF_CASCADES) {
      break;
    }
    if (c != curC) {
      let info = wrf_cascade_info(c);
      s = info.w;
      let invS = 1.0 / s;
      baseLocal = (origin - info.xyz) * invS;
      dirLocal = dir * invS;
      curC = c;
    }
    let pLocal = fma(dirLocal, vec3f(t), baseLocal);
    if (any(pLocal < vec3f(0.0)) || any(pLocal >= dimF)) {
      c += 1u;
      continue;
    }
    let vi = vec3u(clamp(vec3i(pLocal), vec3i(0), vec3i(i32(WRF_DIM_X) - 1, i32(WRF_DIM_Y) - 1, i32(WRF_DIM_Z) - 1)));
    // Level 2 (192 B): 8x4x8 coarse 1-bit empty-space skip
    let cBitIdx = wrf_coarse_bit_index(vi.x >> 3u, vi.y >> 2u, vi.z >> 3u);
    let cWord = ${occBuf}[WRF_OCC_COARSE_OFF + c * WRF_CASCADE_COARSE_WORDS + (cBitIdx >> 5u)];
    if ((cWord & (1u << (cBitIdx & 31u))) == 0u) {
      skippedSelf = true;
      t += wrf_step_out_of_block3_u(pLocal, vi, invDir, dirPos, vec3u(0xfffffff8u, 0xfffffffcu, 0xfffffff8u), vec3f(8.0, 4.0, 8.0)) * s;
      continue;
    }
    // Level 1+0 (49.15 KiB): 4x2x4 exact 1-bit solid occupancy bitmask with 0-load 2x2x2 register sub-mask skip!
    let maskWord = ${occBuf}[wrf_mask_word(c, vi.x >> 2u, vi.y >> 1u, vi.z >> 2u)];
    if (maskWord == 0u) {
      skippedSelf = true;
      t += wrf_step_out_of_block3_u(pLocal, vi, invDir, dirPos, vec3u(0xfffffffcu, 0xfffffffeu, 0xfffffffcu), vec3f(4.0, 2.0, 4.0)) * s;
      continue;
    }
    let sub2x2Mask = select(0x33333333u, 0xccccccccu, (vi.x & 2u) != 0u) &
      select(0x0000ffffu, 0xffff0000u, (vi.z & 2u) != 0u);
    if ((maskWord & sub2x2Mask) == 0u) {
      skippedSelf = true;
      t += wrf_step_out_of_block3_u(pLocal, vi, invDir, dirPos, vec3u(0xfffffffeu, 0xfffffffeu, 0xfffffffeu), vec3f(2.0, 2.0, 2.0)) * s;
      continue;
    }
    if ((maskWord & (1u << wrf_mask_bit(vi.x, vi.y, vi.z))) != 0u) {
      if (!skippedSelf) {
        skippedSelf = true;
        t += wrf_step_out_of_block3_u(pLocal, vi, invDir, dirPos, vec3u(0xffffffffu), vec3f(1.0)) * s;
        continue;
      }
      ${surfaceBuf!==undefined&&radBuf!==null?`if(!shadowOnly){
        let vIdx=wrf_voxel_index(c,vi.x,vi.y,vi.z);
        let dt=wrf_step_out_of_block3_u(pLocal,vi,invDir,dirPos,vec3u(0xffffffffu),vec3f(1.0));
        let surf=wrf_ray_cell(vIdx,${occBuf}[vIdx],vi,pLocal,dir,dt);
        if surf.face!=0xffffffffu{result.hit=true;result.t=t+surf.t*s;result.face=surf.face;result.radiance=wrf_load_radiance(surf.face);return result;}
        skippedSelf=true;t+=dt*s;continue;
      }`:""}
      result.hit=true;result.t=t;
      ${radBuf!==null&&surfaceBuf===undefined?`if(!shadowOnly){let vIdx=wrf_voxel_index(c,vi.x,vi.y,vi.z);result.radiance=wrf_sample_voxel_dir(vIdx,${occBuf}[vIdx],-dir);}`:""}
      return result;
    }
    skippedSelf = true;
    t += wrf_step_out_of_block3_u(pLocal, vi, invDir, dirPos, vec3u(0xffffffffu), vec3f(1.0)) * s;
  }
  return result;
}
`;
}

/**
 * Pass W0: sample the current proxy with centered six-axis multi-hit columns.
 * Full cascade: 16,384 rays. A dirty subregion traces only its projected columns
 * and only the finite interval inside that region; it does not re-stamp neighbors.
 */
// Reuse existing parameter padding for one clipped integer box (exclusive max).
// The full-build fast domain uses the original dimensions by default.
const WRF_REGION_WGSL = /* wgsl */ `
fn wrf_region_min() -> vec3u {
  return select(vec3u(0u), wrf_params.pad0.yzw, wrf_params.pad1.w != 0u);
}
fn wrf_region_max() -> vec3u {
  return select(vec3u(WRF_DIM_X, WRF_DIM_Y, WRF_DIM_Z), wrf_params.pad1.xyz, wrf_params.pad1.w != 0u);
}
`;

/** Reset every field whose ownership changes in one local geometry refresh. */
export function wrfClearRegionWgsl(): string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}
@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage,read_write> field:array<u32>;
@group(0) @binding(2) var<storage,read_write> links:array<u32>;
${WRF_REGION_WGSL}
@compute @workgroup_size(64)
fn wrf_clear_region(@builtin(global_invocation_id) gid: vec3u) {
  let lo = wrf_region_min();
  let n = wrf_region_max() - lo;
  let i = gid.x;
  if (i >= n.x * n.y * n.z) { return; }
  let xyz = lo + vec3u(i % n.x, (i / n.x) % n.y, i / (n.x * n.y));
  let v = wrf_voxel_index(wrf_params.ctrl.z, xyz.x, xyz.y, xyz.z);
  field[v] = 0u;
  for (var f = 0u; f < 6u; f++) {
    let j = v * 6u + f;
    for(var w=0u;w<9u;w++){field[WRF_SURFACE_OFF+j*9u+w]=0u;}
    field[WRF_DIRECT_OFF+j] = 0u;
    field[WRF_TOTAL_OFF+j] = 0u;
    field[WRF_QUALITY_OFF+j]=0u;
    for(var k=0u;k<8u;k++){links[j*8u+k]=0u;}
  }
}
`;
}

export function wrfVoxelizeWgsl(withWpo = false): string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}
${GI_SCENE_RAY_WGSL}
${giCwbvh8RefractTraceCore8InlineWgsl(64, 1, 16, true, withWpo, false, false, 1, false, 0)}

@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage,read_write> wrf_field:array<atomic<u32>>;
@group(0) @binding(3) var<storage,read_write> wrf_samples:array<u32>;
@group(0) @binding(4) var<storage,read_write> wrf_sample_args:array<atomic<u32>>;
@group(0) @binding(5) var<storage,read_write> wrf_sample_hits:array<u32>;
${WRF_CASCADE_INFO_WGSL}
${WRF_REGION_WGSL}
// Each ray owns one face per cell. No camera-dependent or cross-column writes.
fn wrf_store_surface(c:u32,coord:vec3u,face:u32,ro:vec3f,rd:vec3f,q:RfrQueryResult,n:vec3f,s:f32){
 let p=ro+rd*bitcast<f32>(q.key.x);
 let rel=(p-wrf_cascade_info(c).xyz)/s-vec3f(coord);
 let fi=wrf_voxel_index(c,coord.x,coord.y,coord.z)*6u+face;
 let w=WRF_SURFACE_OFF+fi*9u;
 atomicStore(&wrf_field[w],wrf_pack_anchor(dot(abs(rd),rel),n));
 atomicStore(&wrf_field[w+1u],pack4x8snorm(vec4f(wrf_oct_encode(n),wrf_oct_encode(n))));
 atomicStore(&wrf_field[w+2u],0u);atomicStore(&wrf_field[w+3u],0u);
 atomicStore(&wrf_field[w+4u],q.key.y);atomicStore(&wrf_field[w+5u],q.key.z);atomicStore(&wrf_field[w+6u],0u);atomicStore(&wrf_field[w+7u],0u);atomicStore(&wrf_field[w+8u],0u);
 atomicOr(&wrf_field[fi/6u],WRF_SOLID_BIT|(1u<<face));
 // Coarse source optics are explicitly tagged approximate if Native refuses.
 let mat=shi_inst_mat_slot(q.key.y);
 if mat<shi_optics_count(){
   let opt=shi_load_optics(mat);
   atomicStore(&wrf_field[w+2u],pack4x8unorm(vec4f(unpack4x8unorm(opt.surfaceMeta.x).rgb,1.0/255.0)));
   atomicStore(&wrf_field[w+3u],opt.surfaceMeta.y);atomicStore(&wrf_field[w+6u],wrf_pack_rgb9e5(unpack4x8unorm(opt.surfaceMeta.x).rgb));atomicStore(&wrf_field[w+7u],opt.surfaceMeta.z);
 }
 let slot=atomicAdd(&wrf_sample_args[12],1u);
 let cap=wrf_params.extra.z;
 if slot>=cap{atomicAdd(&wrf_sample_args[13],1u);return;}
 let r=slot*12u;let h=slot*48u;
 let ray0=bitcast<vec4u>(vec4f(ro,0.0));let ray1=bitcast<vec4u>(vec4f(rd,bitcast<f32>(q.key.x)+s));
 let ray2=vec4u(1u,0x80000001u,bitcast<u32>(s*0.5),0u);
 var hit=rfr_alpha_candidate_hit(q);hit.identity.x=1u;
 let ht0=bitcast<vec4u>(hit.surface);let ht1=bitcast<vec4u>(hit.uvUnknown);
 for(var i=0u;i<4u;i++){
   wrf_samples[r+i]=ray0[i];wrf_samples[r+4u+i]=ray1[i];wrf_samples[r+8u+i]=ray2[i];
   wrf_sample_hits[h+i]=hit.identity[i];wrf_sample_hits[h+4u+i]=hit.geometry[i];
   wrf_sample_hits[h+8u+i]=ht0[i];wrf_sample_hits[h+12u+i]=ht1[i];wrf_sample_hits[h+16u+i]=hit.work[i];
 }
 for(var i=20u;i<48u;i++){wrf_sample_hits[h+i]=0u;}
 wrf_samples[cap*12u+slot]=fi;
}

@compute @workgroup_size(64)
fn wrf_voxelize(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let c = wrf_params.ctrl.z;
  if (c >= WRF_CASCADES) {
    return;
  }
  let extent = wrf_region_max() - wrf_region_min();
  let axisX = 2u * extent.y * extent.z;
  let axisY = 2u * extent.x * extent.z;
  let axisZ = 2u * extent.x * extent.y;
  let tid = wrf_params.extra.x+gid.x;
  if (tid >= wrf_params.extra.y || tid >= axisX + axisY + axisZ) { return; }
  let info = wrf_cascade_info(c);
  let s = info.w;
  let boxMin = info.xyz + vec3f(wrf_region_min()) * s;
  let boxSize = vec3f(extent) * s;

  var ro = vec3f(0.0);
  var rd = vec3f(0.0);
  var tMax = 0.0;
  if (tid < axisX) {
    let neg = tid & 1u;
    let col = tid >> 1u;
    let y = boxMin.y + (f32(col % extent.y) + 0.5) * s;
    let z = boxMin.z + (f32(col / extent.y) + 0.5) * s;
    ro = vec3f(select(boxMin.x - 0.05 * s, boxMin.x + boxSize.x + 0.05 * s, neg != 0u), y, z);
    rd = vec3f(select(1.0, -1.0, neg != 0u), 0.0, 0.0);
    tMax = boxSize.x + 0.10 * s;
  } else if (tid < axisX + axisY) {
    let local = tid - axisX;
    let neg = local & 1u;
    let col = local >> 1u;
    let x = boxMin.x + (f32(col % extent.x) + 0.5) * s;
    let z = boxMin.z + (f32(col / extent.x) + 0.5) * s;
    ro = vec3f(x, select(boxMin.y - 0.05 * s, boxMin.y + boxSize.y + 0.05 * s, neg != 0u), z);
    rd = vec3f(0.0, select(1.0, -1.0, neg != 0u), 0.0);
    tMax = boxSize.y + 0.10 * s;
  } else {
    let local = tid - axisX - axisY;
    let neg = local & 1u;
    let col = local >> 1u;
    let x = boxMin.x + (f32(col % extent.x) + 0.5) * s;
    let y = boxMin.y + (f32(col / extent.x) + 0.5) * s;
    ro = vec3f(x, y, select(boxMin.z - 0.05 * s, boxMin.z + boxSize.z + 0.05 * s, neg != 0u));
    rd = vec3f(0.0, 0.0, select(1.0, -1.0, neg != 0u));
    tMax = boxSize.z + 0.10 * s;
  }

  // Opaque low-frequency sampling, not a conservative all-geometry coverage certificate.
  var tCur=0.0;let axis=abs(rd);
  var face=0u;
  if axis.x>0.5{face=select(0u,1u,rd.x>0.0);}
  else if axis.y>0.5{face=select(2u,3u,rd.y>0.0);}
  else{face=select(4u,5u,rd.z>0.0);}
  for(var layer=0u;layer<u32(dot(vec3f(extent),axis))+2u;layer++){
    if tCur>=tMax{break;}
    let q=rfr_trace_with_alpha_candidate(ro,rd,tCur,tMax,1u,0xffffffffu,false,false,false,lid,vec3u(0u));
    if q.status!=RFR_QUERY_HIT||q.key.y>=0xfffffffeu{break;}
    let t=bitcast<f32>(q.key.x);let pos=ro+rd*t;
    let vi=vec3i(floor((pos+vec3f(s*0.0001)-info.xyz)/s));
    let valid=all(vi>=vec3i(wrf_region_min()))&&all(vi<vec3i(wrf_region_max()));
    let bound=info.xyz+(vec3f(vi)+select(vec3f(0.0),vec3f(1.0),rd>vec3f(0.0)))*s;
    tCur=max(t+s*0.0002,dot(bound-ro,rd)+s*0.0002);
    if !valid{continue;}
    let tri=shi_core_load_cluster_tri(q.key.z>>7u,q.key.z&127u);
    if !tri.valid{continue;}
    let ord=q.key.y;let localN=cross(tri.v1-tri.v0,tri.v2-tri.v0);
    let m0=vec3f(shi_w2o_elem(ord,0u),shi_w2o_elem(ord,1u),shi_w2o_elem(ord,2u));
    let m1=vec3f(shi_w2o_elem(ord,4u),shi_w2o_elem(ord,5u),shi_w2o_elem(ord,6u));
    let m2=vec3f(shi_w2o_elem(ord,8u),shi_w2o_elem(ord,9u),shi_w2o_elem(ord,10u));
    var n=vec3f(dot(m0,localN),dot(m1,localN),dot(m2,localN));
    let flags=shi_inst_flags(ord);
    if (flags&${GPU_INSTANCE_FLAGS.MirrorHandedness}u)!=0u{n=-n;}
    if dot(n,n)<=1.0e-18{continue;}
    n=normalize(n);
    if dot(n,rd)>0.0{
      if (flags&${GPU_INSTANCE_FLAGS.DoubleSided}u)==0u{continue;}
      n=-n;
    }
    wrf_store_surface(c,vec3u(vi),face,ro,rd,q,n,s);
  }
}
`;
}

/** Actual Native material resolve at the retained source surface, only for compact dirty samples. */
export function wrfSurfaceMaterialWgsl():string {
 return /* wgsl */ `
${WRF_COMMON_WGSL}
${ENVIRONMENT_BRDF_WGSL}
${AUTHORED_INDEPENDENT_DIRECTIONAL_ENERGY_WGSL}
@group(0) @binding(0) var<uniform> wrf_params:WrfParams;
@group(0) @binding(1) var<storage,read_write> wrf_samples:array<u32>;
@group(0) @binding(2) var<storage,read_write> wrf_sample_args:array<atomic<u32>>;
@group(0) @binding(3) var<storage,read_write> wrf_field:array<u32>;
@group(0) @binding(4) var wrf_dfg:texture_2d<f32>;
@group(0) @binding(5) var wrf_sampler:sampler;
@group(0) @binding(6) var<storage,read_write> wrf_sample_materials:array<u32>;
@group(0) @binding(7) var<storage,read_write> wrf_sample_hits:array<u32>;
@compute @workgroup_size(64)
fn wrf_finalize_samples(@builtin(local_invocation_index) lid:u32){
 let cap=wrf_params.extra.z;let count=min(atomicLoad(&wrf_sample_args[12]),cap);
 let n64=(count+63u)/64u;
 if lid==0u {
   wrf_samples[cap*13u]=count;
   atomicStore(&wrf_sample_args[0],n64);atomicStore(&wrf_sample_args[1],1u);atomicStore(&wrf_sample_args[2],1u);
   atomicStore(&wrf_sample_args[4],(count+31u)/32u);atomicStore(&wrf_sample_args[5],1u);atomicStore(&wrf_sample_args[6],1u);
   atomicStore(&wrf_sample_args[8],select(0u,1u,count>0u));atomicStore(&wrf_sample_args[9],1u);atomicStore(&wrf_sample_args[10],1u);
 }
 let tail=count+lid;
 if tail<n64*64u&&tail<cap{wrf_sample_hits[tail*48u]=0u;}
 for(var i=lid;i<n64*64u;i+=64u){wrf_sample_materials[i*12u+3u]=0u;}

}
@compute @workgroup_size(64)
fn wrf_resolve_surface(@builtin(global_invocation_id) gid:vec3u){
 let cap=wrf_params.extra.z;let slot=gid.x;
 if slot>=wrf_samples[cap*13u]{return;}
 let w=WRF_SURFACE_OFF+wrf_samples[cap*12u+slot]*9u;let m=slot*12u;
 let d=bitcast<vec4f>(vec4u(wrf_sample_materials[m],wrf_sample_materials[m+1u],wrf_sample_materials[m+2u],wrf_sample_materials[m+3u]));
 if d.w<=0.0{return;}
 let e=bitcast<vec4f>(vec4u(wrf_sample_materials[m+4u],wrf_sample_materials[m+5u],wrf_sample_materials[m+6u],wrf_sample_materials[m+7u]));
 let n=bitcast<vec3f>(vec3u(wrf_sample_materials[m+8u],wrf_sample_materials[m+9u],wrf_sample_materials[m+10u]));
 let g=wrf_anchor_normal(wrf_field[w]);
 let shade=select(g,normalize(n),dot(n,n)>1.0e-8&&dot(n,g)>0.0);
 let outgoing=-bitcast<vec3f>(vec3u(wrf_samples[slot*12u+4u],wrf_samples[slot*12u+5u],wrf_samples[slot*12u+6u]));
 let nv=clamp(dot(shade,outgoing),0.0,1.0);let b=wrf_sample_materials[m+7u];
 let sp=unpack4x8unorm(wrf_sample_materials[m+11u]);let f0=sp.rgb*sp.rgb;
 let rough=max(sp.a*sp.a,0.002);let coating=unpack4x8unorm(b);
 var kd=max(d.rgb,vec3f(0.0));var spec=vec3f(0.0);var le=max(e.rgb,vec3f(0.0));let independent=(b>>24u)&3u;
 if (b&0xc0000000u)==0xc0000000u{kd=vec3f(0.0);}
 else if independent!=0u{spec=f0*authored_independent_directional_energy(independent,rough,nv);le=vec3f(0.0);}
 else{
   if (b&0x20000000u)==0u{spec=environment_dfg_multi_scatter(sample_environment_dfg(wrf_dfg,wrf_sampler,nv,rough),f0);}
   kd*=environment_ibl_diffuse_energy(spec);
   if coating.x>0.0{
      let coat=environment_clearcoat_dfg_fresnel_ior(wrf_dfg,wrf_sampler,nv,coating.y*coating.y,coating.x,1.0+1.5*coating.z);
      kd*=1.0-coat;spec=spec*(1.0-coat)+vec3f(coat);
   }
 }
 // Directional-hemispheric response under low-frequency incident illumination.
 // Never qualify this as exact sharp specular transport.
 let response=clamp(kd+spec,vec3f(0.0),vec3f(1.0));
 let glossy=select(shade,normalize(e.rgb),independent!=0u&&(b&0x08000000u)!=0u&&dot(e.rgb,g)>0.0);
 wrf_field[w+1u]=pack4x8snorm(vec4f(wrf_oct_encode(shade),wrf_oct_encode(glossy)));
 wrf_field[w+2u]=pack4x8unorm(vec4f(response,select(2.0,3.0,d.w>1.0)/255.0));
 wrf_field[w+3u]=wrf_pack_rgb9e5(le);
 wrf_field[w+6u]=wrf_pack_rgb9e5(max(d.rgb,vec3f(0.0)));wrf_field[w+7u]=wrf_sample_materials[m+11u];wrf_field[w+8u]=b;
}
`;
}

/**
 * Pass W0-Shift: World-aligned cascade reprojection before revoxelizing a shifted cascade.
 * Shifts overlapping voxels of ONE 6-face buffer (`src_buf -> dst_buf`) by `(newOrigin - oldOrigin)`
 * and zeroes newly-entered border slices so single-buffer WRF needs zero extra 9.44 MB ping-pong buffer.
 */
export function wrfShiftCascadeWgsl(): string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}

@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage, read> src_buf: array<u32>;
@group(0) @binding(2) var<storage, read_write> dst_buf: array<u32>;

@compute @workgroup_size(64)
fn wrf_shift_cascade(@builtin(global_invocation_id) gid: vec3u) {
  let localIdx = gid.x;
  if (localIdx >= WRF_CASCADE_VOXELS) {
    return;
  }
  let c = wrf_params.pad0.x;
  if (c >= WRF_CASCADES) {
    return;
  }
  let dx = bitcast<i32>(wrf_params.pad0.y);
  let dy = bitcast<i32>(wrf_params.pad0.z);
  let dz = bitcast<i32>(wrf_params.pad0.w);

  let vx = i32(localIdx % WRF_DIM_X);
  let vy = i32((localIdx / WRF_DIM_X) % WRF_DIM_Y);
  let vz = i32(localIdx / (WRF_DIM_X * WRF_DIM_Y));

  let ox = vx + dx;
  let oy = vy + dy;
  let oz = vz + dz;
  let dstBase = (c * WRF_CASCADE_VOXELS + localIdx) * 6u;

  if (
    ox >= 0 && ox < i32(WRF_DIM_X) &&
    oy >= 0 && oy < i32(WRF_DIM_Y) &&
    oz >= 0 && oz < i32(WRF_DIM_Z)
  ) {
    let srcBase = wrf_voxel_index(c, u32(ox), u32(oy), u32(oz)) * 6u;
    for (var f = 0u; f < 6u; f++) {
      dst_buf[dstBase + f] = src_buf[srcBase + f];
    }
  } else {
    for (var f = 0u; f < 6u; f++) {
      dst_buf[dstBase + f] = 0u;
    }
  }
}
`;
}

/**
 * Pass W1: Build 2-level occupancy mips + compact occupied voxels into `activeVoxels[]` + indirect args.
 */
export function wrfBuildMipsAndCompactWgsl(): string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}

@group(0) @binding(0) var<storage, read_write> wrf_occ: array<u32>;
@group(0) @binding(1) var<storage, read_write> wrf_active: array<u32>;
@group(0) @binding(2) var<storage, read_write> wrf_active_args: array<atomic<u32>>;

@compute @workgroup_size(64)
fn wrf_build_mip1(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= ${WRF_TOTAL_MASK}u) {
    return;
  }
  let c = idx / WRF_CASCADE_MASK;
  let rem = idx - c * WRF_CASCADE_MASK;
  let bx = rem % WRF_MASK_X;
  let by = (rem / WRF_MASK_X) % WRF_MASK_Y;
  let bz = rem / (WRF_MASK_X * WRF_MASK_Y);
  let ox = bx * 4u;
  let oy = by * 2u;
  let oz = bz * 4u;
  var bits = 0u;
  for (var dz = 0u; dz < 4u; dz++) {
    for (var dy = 0u; dy < 2u; dy++) {
      let rowBase = wrf_voxel_index(c, ox, oy + dy, oz + dz);
      for (var dx = 0u; dx < 4u; dx++) {
        if ((wrf_occ[rowBase + dx] & WRF_SOLID_BIT) != 0u) {
          bits |= 1u << (dx | (dy << 2u) | (dz << 3u));
        }
      }
    }
  }
  wrf_occ[WRF_OCC_MASK_OFF + idx] = bits;
}

@compute @workgroup_size(64)
fn wrf_build_mip2(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= ${WRF_TOTAL_COARSE_WORDS}u) {
    return;
  }
  let c = idx / WRF_CASCADE_COARSE_WORDS;
  let w = idx - c * WRF_CASCADE_COARSE_WORDS;
  let baseBit = w * 32u;
  var wordBits = 0u;
  for (var b = 0u; b < 32u; b++) {
    let ci = baseBit + b;
    let cx = ci & 7u;
    let cy = (ci >> 3u) & 7u;
    let cz = ci >> 6u;
    let bx = cx * 2u;
    let by = cy * 2u;
    let bz = cz * 2u;
    var anyMask = 0u;
    for (var dz = 0u; dz < 2u; dz++) {
      for (var dy = 0u; dy < 2u; dy++) {
        let mBase = wrf_mask_word(c, bx, by + dy, bz + dz);
        anyMask |= wrf_occ[mBase] | wrf_occ[mBase + 1u];
      }
    }
    if (anyMask != 0u) {
      wordBits |= 1u << b;
    }
  }
  wrf_occ[WRF_OCC_COARSE_OFF + idx] = wordBits;
}

@compute @workgroup_size(64)
fn wrf_compact_active(@builtin(global_invocation_id) gid: vec3u) {
  let vIdx = gid.x;
  if (vIdx >= ${WRF_TOTAL_VOXELS}u) {
    return;
  }
  let occ = wrf_occ[vIdx];
  let faceMask = occ & 63u;
  if ((occ & WRF_SOLID_BIT) == 0u || faceMask == 0u) {
    return;
  }
  let fCnt = countOneBits(faceMask);
  let baseSlot = atomicAdd(&wrf_active_args[3u], fCnt);
  var slot = baseSlot;
  for (var f = 0u; f < 6u; f++) {
    if ((faceMask & (1u << f)) != 0u) {
      if (slot < ${WRF_MAX_ACTIVE_FACES}u) {
        wrf_active[slot + 1u] = (vIdx << 3u) | f;
      }
      slot += 1u;
    }
  }
}

@compute @workgroup_size(1)
fn wrf_finalize_active_args() {
  let rawCount = atomicLoad(&wrf_active_args[3u]);
  let dense = rawCount > ${WRF_MAX_ACTIVE_FACES}u;
  let count = select(rawCount, ${WRF_TOTAL_FACES}u, dense);
  // Preserve demand in args[3]. Capacity only selects a traversal representation.
  wrf_active[0u] = count | select(0u, ${WRF_ACTIVE_DENSE_FLAG}u, dense);
  // Overflow walks every represented face, culling empty slots before heavy work.
  atomicStore(&wrf_active_args[0u], (count + 63u) >> 6u);
  atomicStore(&wrf_active_args[1u], 1u);
  atomicStore(&wrf_active_args[2u], 1u);
  // Offset 16 B (words 4..6): 100%-SIMD quarter-slice active-face dispatch for steady frames!
  let qCount = (count + 3u) >> 2u;
  atomicStore(&wrf_active_args[4u], (qCount + 63u) >> 6u);
  atomicStore(&wrf_active_args[5u], 1u);
  atomicStore(&wrf_active_args[6u], 1u);
  atomicStore(&wrf_active_args[7u], 0u);
}
`;
}

export const WRF_ACTIVE_FACE_WGSL = /* wgsl */ `
fn wrf_active_face(work: u32) -> u32 {
  let header = wrf_active[0u];
  let count = header & 0x7fffffffu;
  let idx = select((work << 2u) | (wrf_params.ctrl.x & 3u), work, wrf_params.extra.w != 0u);
  if (idx >= count) {
    return 0xffffffffu;
  }
  if ((header & ${WRF_ACTIVE_DENSE_FLAG}u) != 0u) {
    let voxel = idx / 6u;
    let face = idx % 6u;
    let need = WRF_SOLID_BIT | (1u << face);
    return select(0xffffffffu, (voxel << 3u) | face, (wrf_occ[voxel] & need) == need);
  }
  return wrf_active[idx + 1u];
}
`;

/** One physically shared local-light consumer for field, exact reflection and
 * transmissive surface hits. No fixed-prefix light culling; grid and global
 * overflow support is identical at every actual receiver. */
export function wrfSharedLocalLightingWgsl(group:number,offset:number):string{
 return /* wgsl */ `
${LIGHT_ATTENUATION_WGSL}
struct WrfLightGridUniform {
  origin: vec4i,
  counts: vec4u,
}

struct WrfLightRecord {
  posOrDirType: vec4f,
  colorRange: vec4f,
  spotDirCone: vec4f,
  penumbraRadius: vec4f,
}

@group(${group}) @binding(${offset}) var<uniform> wrf_light_uniform:WrfLightGridUniform;
@group(${group}) @binding(${offset+1}) var<storage,read> wrf_lights:array<WrfLightRecord>;
@group(${group}) @binding(${offset+2}) var<storage,read> wrf_light_grid_data:array<u32>;
fn wrf_shadow(pos:vec3f,gn:vec3f,dir:vec3f,distance:f32,lid:u32,pending:ptr<function,bool>)->bool{
 let q=rfr_trace_with_alpha_candidate(pos+gn*0.0005,dir,0.0001,max(distance-0.0005,0.0002),3u,0xffffffffu,false,true,true,lid,vec3u(0u));
 if q.status==RFR_QUERY_ALPHA||q.status==RFR_QUERY_UNRESOLVED{*pending=true;}
 return q.status==RFR_QUERY_MISS;
}
${WRF_MATERIAL_DIRECT_WGSL}
fn wrf_eval_local_light_irr(
  rec: WrfLightRecord,
  pos: vec3f,
  receiver:WrfDirectReceiver,
  lid:u32,pending:ptr<function,bool>
) -> vec3f {
  let rawTag = light_grid_decode_tag(rec.posOrDirType.w);
  let castsShadow = light_grid_casts_shadow(rec.posOrDirType.w);
  let ltype = rawTag & 3u;
  let smoothM2 = light_grid_quadratic_smooth(&wrf_light_grid_data, rec.posOrDirType.w);
  let range = rec.colorRange.w;
  let normal=receiver.n;

  if (ltype == 2u) {
    // Non-sun directional light
    let toLight = normalize(rec.posOrDirType.xyz);
    let ndl = max(dot(normal, toLight), 0.0);
    if (ndl <= 0.0) {
      return vec3f(0.0);
    }
    if (castsShadow) {
      if !wrf_shadow(pos,receiver.gn,toLight,1e6,lid,pending) {
        return vec3f(0.0);
      }
    }
    return rec.colorRange.xyz*wrf_direct_response(receiver,toLight,0.0);
  }

  if (ltype == 3u) {
    // RectAreaLight: 4-tap stratified (2x2) integration for noise-free area direct & soft shadow.
    let dir = rec.spotDirCone.xyz;
    let twoSided = rec.spotDirCone.w < 0.0;
    let halfW = abs(rec.spotDirCone.w);
    let halfH = rec.penumbraRadius.w;
    let right = rec.penumbraRadius.xyz;
    let up = cross(dir, right);
    let toPoint = pos - rec.posOrDirType.xyz;
    if (!twoSided && dot(toPoint, dir) <= 0.0) {
      return vec3f(0.0);
    }
    var rangeWin = 1.0;
    if (range > 0.0 && range < 1.0e18) {
      let cu = clamp(dot(toPoint, right), -halfW, halfW);
      let cv = clamp(dot(toPoint, up), -halfH, halfH);
      let closest = rec.posOrDirType.xyz + right * cu + up * cv;
      let distToRect = length(closest - pos);
      if (distToRect >= range) {
        return vec3f(0.0);
      }
      let ratio = distToRect / range;
      let r2 = ratio * ratio;
      let win = max(1.0 - r2 * r2, 0.0);
      rangeWin = win * win;
    }
    let sides = select(1.0, 2.0, twoSided);
    let hasAuthoredSky = light_grid_has_authored_sky(rec.posOrDirType.w);
    var irrSum = vec3f(0.0);
    let offs = array<vec2f, 4>(
      vec2f(-0.5, -0.5),
      vec2f(0.5, -0.5),
      vec2f(-0.5, 0.5),
      vec2f(0.5, 0.5)
    );
    for (var sIdx = 0u; sIdx < 4u; sIdx++) {
      let o = offs[sIdx];
      let samplePos = rec.posOrDirType.xyz + right * (o.x * halfW) + up * (o.y * halfH);
      let delta = samplePos - pos;
      let dist2 = dot(delta, delta);
      if (dist2 <= 1.0e-5) {
        continue;
      }
      let dist = sqrt(dist2);
      let toLight = delta / dist;
      let ndl = max(dot(normal, toLight), 0.0);
      if (ndl <= 0.0) {
        continue;
      }
      let rawCosL = dot(-toLight, dir);
      let cosL = select(max(rawCosL, 0.0), abs(rawCosL), twoSided);
      if (cosL <= 0.0) {
        continue;
      }
      if castsShadow&&!wrf_shadow(pos,receiver.gn,toLight,dist,lid,pending){continue;}
      let qSmooth = light_quadratic_smooth_factor(dist2, smoothM2);
      if (hasAuthoredSky) {
        let le = light_grid_authored_sky_le(&wrf_light_grid_data, rec.posOrDirType.w, -toLight, dir);
        irrSum+=le*wrf_direct_response(receiver,toLight,0.0)*(4.0*halfW*halfH*cosL*rangeWin*qSmooth/max(dist2,0.04));
      } else {
        let atten = (cosL * rangeWin * qSmooth) / (WRF_PI * sides * max(dist2, 0.04));
        irrSum+=rec.colorRange.xyz*atten*wrf_direct_response(receiver,toLight,0.0);
      }
    }
    return irrSum * 0.25;
  }

  // Point (0) or Spot (1)
  let delta = rec.posOrDirType.xyz - pos;
  let dist2 = dot(delta, delta);
  if (dist2 <= 1.0e-5) {
    return vec3f(0.0);
  }
  let dist = sqrt(dist2);
  let radius = max(rec.penumbraRadius.y, 0.0);
  let cutoff = select(0.0, range, range > 0.0 && range < 1.0e18);
  if (cutoff > 0.0 && dist >= radius + cutoff) {
    return vec3f(0.0);
  }
  let toLight = delta / dist;
  let ndl = max(dot(normal, toLight), 0.0);
  if (ndl <= 0.0) {
    return vec3f(0.0);
  }
  var atten = light_sphere_distance_attenuation(dist, radius, cutoff) * light_quadratic_smooth_factor(dist2, smoothM2);
  if (ltype == 1u) {
    atten *= light_get_sphere_spot_attenuation(
      rec.spotDirCone.w,
      rec.penumbraRadius.x,
      dot(-toLight, rec.spotDirCone.xyz),
      radius / max(dist, max(radius, 0.01))
    );
  }
  if (atten <= 0.0) {
    return vec3f(0.0);
  }
  if castsShadow&&!wrf_shadow(pos,receiver.gn,toLight,max(dist-radius,0.001),lid,pending){return vec3f(0.0);}
  return rec.colorRange.xyz*atten*wrf_direct_response(receiver,toLight,asin(clamp(radius/dist,0.0,1.0)));
}

fn wrf_grid_direct(fpos:vec3f,receiver:WrfDirectReceiver,lid:u32,pending:ptr<function,bool>)->vec3f{
 var irr=vec3f(0.0);
  let totalLights=min(wrf_light_uniform.counts.x,arrayLength(&wrf_lights));
  // The grid's primary and overflow lists are disjoint. Query at the actual
  // face receiver, and use the full light list outside the spatial grid.
  let dim = wrf_light_uniform.counts.w;
  let kLight = wrf_light_uniform.counts.z;
  let globalCount = wrf_light_uniform.counts.y;
  let globalTailCount = light_grid_global_tail_count(wrf_light_uniform.origin.w);
  var useGrid = totalLights > 16u && dim > 0u;
  var pageCount = 0u;
  var pageSlot = 0u;
  var pageTailOffset = 0u;
  var pageTailCount = 0u;
  if (useGrid) {
    let halfDim = i32(dim / 2u);
    let cCoord = vec3i(floor(fpos / ${GI_LIGHT_GRID_COARSE_SPAN}));
    let deltaC = cCoord - wrf_light_uniform.origin.xyz;
    if (all(deltaC >= vec3i(-halfDim)) && all(deltaC <= vec3i(i32(dim) - 1 - halfDim))) {
      let wx = u32(((cCoord.x % i32(dim)) + i32(dim)) % i32(dim));
      let wy = u32(((cCoord.y % i32(dim)) + i32(dim)) % i32(dim));
      let wz = u32(((cCoord.z % i32(dim)) + i32(dim)) % i32(dim));
      pageSlot = (wz * dim + wy) * dim + wx;
      pageCount = wrf_light_grid_data[${GI_LIGHT_GRID_COUNTS_OFFSET}u + pageSlot];
      pageTailOffset = wrf_light_grid_data[${GI_LIGHT_GRID_TAIL_META_OFFSET}u + pageSlot * 2u];
      pageTailCount = wrf_light_grid_data[${GI_LIGHT_GRID_TAIL_META_OFFSET}u + pageSlot * 2u + 1u];
    } else {
      useGrid = false;
    }
  }

  if (totalLights > 0u) {
    if (!useGrid) {
      for (var li = 0u; li < totalLights; li++) {
        irr += wrf_eval_local_light_irr(wrf_lights[li], fpos,receiver,lid,pending);
      }
    } else {
      for (var m = 0u; m < pageCount; m++) {
        let li = wrf_light_grid_data[${GI_LIGHT_GRID_INDICES_OFFSET}u + pageSlot * kLight + m];
        irr += wrf_eval_local_light_irr(wrf_lights[li], fpos,receiver,lid,pending);
      }
      for (var m = 0u; m < globalCount; m++) {
        let li = wrf_light_grid_data[m];
        irr += wrf_eval_local_light_irr(wrf_lights[li], fpos,receiver,lid,pending);
      }
      for (var m = 0u; m < pageTailCount; m++) {
        let li = wrf_light_grid_data[${GI_LIGHT_GRID_TAIL_POOL_OFFSET}u + pageTailOffset + m];
        irr += wrf_eval_local_light_irr(wrf_lights[li], fpos,receiver,lid,pending);
      }
      for (var m = 0u; m < globalTailCount; m++) {
        let li = wrf_light_grid_data[${GI_LIGHT_GRID_TAIL_POOL_OFFSET}u + m];
        irr += wrf_eval_local_light_irr(wrf_lights[li], fpos,receiver,lid,pending);
      }
    }
  }

 return irr;
}
`;
}

/**
 * Pass W3: actual anchored surface direct light and emission. Native closures,
 * shared full light domain and real shadow queries; main CSM only within
 * its projected support. A finite source quadrature is still approximate.
 */
export function wrfInjectDirectWgsl(withWpo=false):string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}
${VSM_SAMPLING_TYPES_WGSL}

@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage,read_write> wrf_occ:array<u32>;
@group(0) @binding(4) var<storage, read> wrf_active: array<u32>;

@group(1) @binding(3) var<uniform> wrf_sun_csm: VsmSamplingConstants;
@group(1) @binding(4) var wrf_sun_atlas: texture_depth_2d;
@group(1) @binding(5) var wrf_sun_compare_sampler: sampler_comparison;

${WRF_CASCADE_INFO_WGSL}
${giCwbvh8RefractTraceCore8InlineWgsl(64,2,8,false,withWpo)}
${wrfSharedLocalLightingWgsl(1,0)}
${WRF_ACTIVE_FACE_WGSL}
fn wrf_csm_texel_world(c: u32) -> f32 {
  let v = wrf_sun_csm.cascade_texel_world;
  return select(select(v.x, v.y, c == 1u), select(v.z, v.w, c == 3u), c >= 2u);
}

fn wrf_sample_sun_csm(worldPos: vec3f, normal: vec3f, sunDir: vec3f, voxelSize: f32) -> f32 {
  if (wrf_sun_csm.atlas_and_control.z < 0.5) {
    return -1.0;
  }
  let ndl = clamp(dot(normal, sunDir), 0.0, 1.0);
  for (var c = 0u; c < 4u; c++) {
    let texel = wrf_csm_texel_world(c);
    let bias = texel * (2.5 + 1.5 * (1.0 - ndl));
    let p = worldPos + normal * bias;
    let clip = wrf_sun_csm.cascade_vp[c] * vec4f(p, 1.0);
    if (max(abs(clip.x), abs(clip.y)) < 0.98 && clip.z > 0.002 && clip.z < 0.998) {
      let rect = wrf_sun_csm.cascade_atlas[c];
      let invAtlas = wrf_sun_csm.atlas_and_control.xy;
      let uv = vec2f(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5);
      let baseUv = rect.xy + uv * rect.zw;
      let pad = invAtlas * 1.5;
      let uvMin = rect.xy + pad;
      let uvMax = rect.xy + rect.zw - pad;
      let refZ = clamp(clip.z + 2.0e-5, 0.0, 1.0);
      let rUv = invAtlas * clamp((0.20 * voxelSize) / max(texel, 1.0e-4), 1.0, 2.25);
      // Deterministic 4-tap rotated cross PCF: zero stochastic oscillation in wrf_direct
      // (prevents max(prevTotal - loDirect, 0) rectifier energy pumping in multi-bounce!).
      let v0 = textureSampleCompareLevel(wrf_sun_atlas, wrf_sun_compare_sampler, clamp(baseUv + vec2f(rUv.x, 0.0), uvMin, uvMax), refZ);
      let v1 = textureSampleCompareLevel(wrf_sun_atlas, wrf_sun_compare_sampler, clamp(baseUv - vec2f(rUv.x, 0.0), uvMin, uvMax), refZ);
      let v2 = textureSampleCompareLevel(wrf_sun_atlas, wrf_sun_compare_sampler, clamp(baseUv + vec2f(0.0, rUv.y), uvMin, uvMax), refZ);
      let v3 = textureSampleCompareLevel(wrf_sun_atlas, wrf_sun_compare_sampler, clamp(baseUv - vec2f(0.0, rUv.y), uvMin, uvMax), refZ);
      return 0.25 * (v0 + v1 + v2 + v3);
    }
  }
  return -1.0;
}

@compute @workgroup_size(64)
fn wrf_inject_direct(@builtin(global_invocation_id) gid:vec3u,@builtin(local_invocation_index) lid:u32){
  let packedFace = wrf_active_face(gid.x);
  if (packedFace == 0xffffffffu) { return; }
  let vIdx = packedFace >> 3u;
  let f = packedFace & 7u;

  let c = vIdx / WRF_CASCADE_VOXELS;
  let rem = vIdx - c * WRF_CASCADE_VOXELS;
  let vx = rem % WRF_DIM_X;
  let vy = (rem / WRF_DIM_X) % WRF_DIM_Y;
  let vz = rem / (WRF_DIM_X * WRF_DIM_Y);
  let info = wrf_cascade_info(c);
  let s = info.w;
  let center = info.xyz + (vec3f(f32(vx), f32(vy), f32(vz)) + vec3f(0.5)) * s;


  let hasSun = wrf_params.sunDirection.w > 0.5;
  let sunDir = wrf_params.sunDirection.xyz;
  let sunIrr = wrf_params.sunIrradiance.xyz;
  let faceIdx = vIdx * 6u + f;
  let anchor=wrf_occ[WRF_SURFACE_OFF+faceIdx*9u];
  let geomN=wrf_anchor_normal(anchor);
  let fnrm=wrf_shading_normal(wrf_occ[WRF_SURFACE_OFF+faceIdx*9u+1u]);
  let fpos=wrf_anchor_pos(anchor,center,f,s);
  let emissive=wrf_unpack_rgb9e5(wrf_occ[WRF_SURFACE_OFF+faceIdx*9u+3u]);

  let sw=WRF_SURFACE_OFF+faceIdx*9u;
  let receiver=WrfDirectReceiver(fnrm,geomN,wrf_glossy_normal(wrf_occ[sw+1u]),wrf_face_normal(f),wrf_unpack_rgb9e5(wrf_occ[sw+6u]),unpack4x8unorm(wrf_occ[sw+7u]),wrf_occ[sw+8u]);
  var pending=false;var irr=vec3f(0.0);

  if (hasSun) {
    let ndl = select(0.0,dot(fnrm,sunDir),dot(geomN,sunDir)>0.0);
    if (ndl > 0.0) {
      let csmVis = wrf_sample_sun_csm(fpos, geomN, sunDir, s);
      if (csmVis >= 0.0) {
        irr+=sunIrr*wrf_direct_response(receiver,sunDir,wrf_params.cameraWorld.w)*csmVis;
      } else {
        if wrf_shadow(fpos,geomN,sunDir,1e6,lid,&pending){irr+=sunIrr*wrf_direct_response(receiver,sunDir,wrf_params.cameraWorld.w);}
      }
    }
  }

  irr+=wrf_grid_direct(fpos,receiver,lid,&pending);

  let loDirect=max(emissive+irr,vec3f(0.0));
  wrf_occ[WRF_QUALITY_OFF+faceIdx]=(wrf_occ[WRF_QUALITY_OFF+faceIdx]&2u)|4u|u32(pending);
  // Rebase against the OLD direct field before replacing it.
  let previousIndirect = max(wrf_unpack_rgb9e5(wrf_occ[WRF_TOTAL_OFF+faceIdx]) - wrf_unpack_rgb9e5(wrf_occ[WRF_DIRECT_OFF+faceIdx]), vec3f(0.0));
  wrf_occ[WRF_DIRECT_OFF+faceIdx] = wrf_pack_rgb9e5(loDirect);
  wrf_occ[WRF_TOTAL_OFF+faceIdx] = wrf_pack_rgb9e5(loDirect + previousIndirect);
}
`;
}

/**
 * Pass W4: immutable previous-sweep snapshot, one writer per destination face.
 * Cross-workgroup in-place sampling has no defined global Gauss-Seidel order.
 * Quarter-slice updates preserve destination faces not selected for this sweep.
 */
export function wrfPropagateBounceWgsl(mode:"atlas"|"phys-fallback"|boolean,withWpo=false):string {
  const envWgsl =
    mode === "atlas"
      ? giWorldEnvironmentAtlasWgsl(2)
      : giWorldEnvironmentWgsl(mode === true || mode === "phys-fallback");
  return /* wgsl */ `
${WRF_COMMON_WGSL}
${envWgsl}

@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage,read_write> wrf_occ:array<u32>;
@group(0) @binding(3) var<storage, read> wrf_active: array<u32>;
@group(0) @binding(6) var<storage, read> wrf_previous_total: array<u32>;
@group(0) @binding(7) var<storage,read_write> wrf_links:array<u32>;

${WRF_CASCADE_INFO_WGSL}
${wrfFaceSampleHelpersWgsl("wrf_occ","wrf_previous_total",false,"wrf_occ")}
${giCwbvh8RefractTraceCore8InlineWgsl(64,1,8,false,withWpo)}
const WRF_LINK_SKY:u32=0x3fffffu;
const WRF_LINK_UNKNOWN:u32=0x3ffffeu;
const WRF_LINK_NULL:u32=0x3ffffdu;
fn wrf_link_ray(origin:vec3f,dir:vec3f,lid:u32)->u32{
 let q=rfr_trace_with_alpha_candidate(origin,dir,0.0001,1e6,7u,0xffffffffu,false,false,false,lid,vec3u(0u));
 if q.status==RFR_QUERY_MISS{return WRF_LINK_SKY;}
 if q.status!=RFR_QUERY_HIT{return WRF_LINK_UNKNOWN;}
 let h=rfr_decode_hit_with_bary_opts(rfr_pack_compact(q,1e6),dir,q.barycentric,false,false);
 if !h.hit{return WRF_LINK_UNKNOWN;}
 let n=select(h.worldGeomNormal,-h.worldGeomNormal,dot(h.worldGeomNormal,dir)>0.0);
 let destination=wrf_surface_face(origin+dir*h.hitT,n,h.ordinal);
 return select(destination+1u,WRF_LINK_UNKNOWN,destination==0xffffffffu);
}
fn wrf_link_direction(n:vec3f,face:u32,slot:u32,seed:u32)->vec3f{
 let h=wrf_hash32(face*31u+seed*0x9e3779b9u);
 let a=vec2f(f32(h&65535u),f32(h>>16u))*(1.0/65536.0);
 let strat=vec2f((f32(slot&1u)+fract(a.x+f32(slot)*0.7548776662))*0.5,(f32(slot>>1u)+fract(a.y+f32(slot)*0.5698402910))*0.25);
 return wrf_cosine_dir(n,strat);
}
fn wrf_link_dirty(origin:vec3f,dir:vec3f)->bool{
 if (wrf_params.extra.x&1u)!=0u{return true;}
 if (wrf_params.extra.x&2u)==0u{return false;}
 let lo=bitcast<vec3f>(wrf_params.pad0.xyz);let hi=bitcast<vec3f>(wrf_params.pad1.xyz);
 let safe=select(dir,select(vec3f(-1.0e-12),vec3f(1.0e-12),dir>=vec3f(0.0)),abs(dir)<vec3f(1.0e-12));
 let t0=(lo-origin)/safe;let t1=(hi-origin)/safe;let a=min(t0,t1);let b=max(t0,t1);
 return min(b.x,min(b.y,b.z))>=max(0.0,max(a.x,max(a.y,a.z)));
}

${WRF_ACTIVE_FACE_WGSL}

@compute @workgroup_size(64)
fn wrf_propagate_bounce(@builtin(global_invocation_id) gid:vec3u,@builtin(local_invocation_index) lid:u32){
  let packedFace = wrf_active_face(gid.x);
  if (packedFace == 0xffffffffu) { return; }
  let vIdx = packedFace >> 3u;
  let f = packedFace & 7u;
  let faceIdx = vIdx * 6u + f;

  let c = vIdx / WRF_CASCADE_VOXELS;
  let rem = vIdx - c * WRF_CASCADE_VOXELS;
  let vx = rem % WRF_DIM_X;
  let vy = (rem / WRF_DIM_X) % WRF_DIM_Y;
  let vz = rem / (WRF_DIM_X * WRF_DIM_Y);
  let info = wrf_cascade_info(c);
  let s = info.w;
  let center = info.xyz + (vec3f(f32(vx), f32(vy), f32(vz)) + vec3f(0.5)) * s;

  let alpha = clamp(wrf_params.sunIrradiance.w, 0.05, 1.0);
  let frameSeed = wrf_params.ctrl.x * 1664525u + wrf_params.ctrl.y * 1013904223u;

  let anchor=wrf_occ[WRF_SURFACE_OFF+faceIdx*9u];
  let geomN=wrf_anchor_normal(anchor);
  let fnrm=wrf_shading_normal(wrf_occ[WRF_SURFACE_OFF+faceIdx*9u+1u]);
  let fpos=wrf_anchor_pos(anchor,center,f,s);
  let albedo = unpack4x8unorm(wrf_occ[WRF_SURFACE_OFF+faceIdx*9u+2u]).rgb;
  let loDirect = wrf_unpack_rgb9e5(wrf_occ[WRF_DIRECT_OFF+faceIdx]);
  let rawPrevTotal = wrf_previous_total[faceIdx];
  let prevTotal = wrf_unpack_rgb9e5(rawPrevTotal);
  let prevInd = max(prevTotal - loDirect, vec3f(0.0));
  let effAlpha = select(alpha, 1.0, rawPrevTotal == 0u);

  let origin=fpos+geomN*(0.001);
  let firstSweep=wrf_params.ctrl.y==0u;
  var radSum=vec3f(0.0);var sampled=0u;var unresolved=false;
  // Each cell owns eight stratified physical transport links. Light changes
  // only re-evaluate radiance; geometry changes invalidate rays intersecting
  // actual old/new swept bounds. One stratified direction is advanced per
  // update to avoid freezing angular quadrature.
  for(var r=0u;r<8u;r++){
    let addr=faceIdx*8u+r;
    var word=wrf_links[addr];var destination=word&0x3fffffu;
    var seed=word>>22u;
    var dir=wrf_link_direction(fnrm,faceIdx,r,seed);
    // Four independent angular strata on first appearance, then one rotating
    // stratum per selected face. Existing links change only when their
    // actual swept region intersects or the scheduled angular refresh occurs.
    let phase=select(wrf_params.ctrl.x>>2u,wrf_params.ctrl.x,wrf_params.extra.w!=0u)&7u;
    let initialHalf=((r+(wrf_hash32(faceIdx)&7u))&7u)<4u;
    let invalidated=destination!=0u&&wrf_link_dirty(origin,dir);
    let refresh=firstSweep&&(invalidated||r==phase||(destination==0u&&initialHalf));
    if refresh{
      seed=wrf_params.ctrl.x&1023u;dir=wrf_link_direction(fnrm,faceIdx,r,seed);
      if dot(geomN,dir)<=0.0{destination=WRF_LINK_NULL;}
      else{destination=wrf_link_ray(origin,dir,lid);}
      word=(seed<<22u)|destination;wrf_links[addr]=word;
    }
    if destination==0u{unresolved=true;continue;}
    sampled+=1u;
    if destination==WRF_LINK_NULL||dot(geomN,dir)<=0.0{continue;}
    if destination==WRF_LINK_SKY{radSum+=max(gi_environment(fpos,dir),vec3f(0.0));}
    else if destination==WRF_LINK_UNKNOWN||destination==0u{unresolved=true;}
    else{radSum+=wrf_load_radiance(destination-1u);}
  }
  wrf_occ[WRF_QUALITY_OFF+faceIdx]=(wrf_occ[WRF_QUALITY_OFF+faceIdx]&5u)|select(0u,2u,unresolved);
  // Cosine-weighted estimator: E = pi * mean(L_in); Lambertian Lo_ind = (albedo / pi) * E = albedo * mean(L_in).
  let indNew = clamp(albedo * (radSum / f32(max(sampled,1u))), vec3f(0.0), vec3f(65000.0));
  let indFinal = mix(prevInd, indNew, effAlpha);
  wrf_occ[WRF_TOTAL_OFF+faceIdx] = wrf_pack_rgb9e5(loDirect + indFinal);
}
`;
}

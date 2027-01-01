import { GPU_INSTANCE_FLAGS,GPU_INSTANCE_RECORD_OFFSETS,GPU_INSTANCE_RECORD_STRIDE } from "../../gpu/GpuInstanceAbi.js";
import {
  GI_LIGHT_GRID_COARSE_SPAN, GI_LIGHT_GRID_COUNTS_OFFSET,
  GI_LIGHT_GRID_INDICES_OFFSET, GI_LIGHT_GRID_TAIL_META_OFFSET, GI_LIGHT_GRID_TAIL_POOL_OFFSET,
} from "../../gpu/GiLightGridAbi.js";
import { DEFERRED_CODEC_WGSL, DEFERRED_OCT_CODEC_WGSL, DEFERRED_RECONSTRUCT_POSITION_WGSL, OPAQUE_DEFERRED_FLAG_EMISSIVE } from "../deferred_surface_read.js";
import { LIGHT_ATTENUATION_WGSL } from "../light_attenuation.js";
import { PACKED_CAMERA_TYPE } from "../packed_camera.js";
import { VSM_SAMPLING_TYPES_WGSL } from "../vsm/vsm_sampling.js";
import { giCwbvh8RefractTraceCore8InlineWgsl } from "./gi_cwbvh8.js";
import { SPARSE_CLOSURE_POOL_READ_WGSL } from "../../gpu/SparseTileClosurePoolAbi.js";
import { GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES,GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES } from "../../gpu/GeometryQueryDirectory.js";
import { GI_SCENE_RAY_WGSL } from "./gi_scene_query.js";
import { GI_SCENE_MATERIAL_WGSL } from "./gi_scene_material.js";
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
/** Compact source arena: stable allocator, face→slot publication, collision-resolved source-cell hash. */
export const WRF_SOURCE_CAPACITY=131072;
export const WRF_SOURCE_HASH_CAPACITY=262144;
export const WRF_SOURCE_HEADER_WORDS=20;
export const WRF_SOURCE_FACE_OFFSET=WRF_SOURCE_HEADER_WORDS;
export const WRF_SOURCE_HASH_OFFSET=WRF_SOURCE_FACE_OFFSET+WRF_TOTAL_FACES;
export const WRF_SOURCE_FREE_OFFSET=WRF_SOURCE_HASH_OFFSET+WRF_SOURCE_HASH_CAPACITY;
export const WRF_SOURCE_RECORD_OFFSET=WRF_SOURCE_FREE_OFFSET+WRF_SOURCE_CAPACITY;
export const WRF_SOURCE_RECORD_WORDS=72;
export const WRF_SOURCE_ARENA_WORDS=WRF_SOURCE_RECORD_OFFSET+WRF_SOURCE_CAPACITY*WRF_SOURCE_RECORD_WORDS;
export const WRF_NATIVE_SOURCE_CAPACITY=4096;
export const WRF_SOURCE_DIRTY_MAX=64;
export const WRF_SOURCE_DIRTY_BYTES=16+WRF_SOURCE_DIRTY_MAX*32*2;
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
const WRF_SOURCE_CAPACITY:u32=${WRF_SOURCE_CAPACITY}u;
const WRF_SOURCE_HASH_CAPACITY:u32=${WRF_SOURCE_HASH_CAPACITY}u;
const WRF_SOURCE_FACE_OFFSET:u32=${WRF_SOURCE_FACE_OFFSET}u;
const WRF_SOURCE_HASH_OFFSET:u32=${WRF_SOURCE_HASH_OFFSET}u;
const WRF_SOURCE_FREE_OFFSET:u32=${WRF_SOURCE_FREE_OFFSET}u;
const WRF_SOURCE_RECORD_OFFSET:u32=${WRF_SOURCE_RECORD_OFFSET}u;
const WRF_SOURCE_RECORD_WORDS:u32=${WRF_SOURCE_RECORD_WORDS}u;
const WRF_SOURCE_RAYS:u32=8u;
const WRF_SOURCE_RAY_BASE:u32=24u;
const WRF_INVALID:u32=0xffffffffu;
const WRF_TOMBSTONE:u32=0xfffffffeu;
const WRF_DIRECT_VALID:u32=1u;
const WRF_INDIRECT_VALID:u32=2u;
const WRF_DIRECT_DIRTY:u32=4u;
const WRF_SCREEN_MATERIAL:u32=8u;
const WRF_NATIVE_MATERIAL:u32=16u;
const WRF_ANCHOR_RECEIVES:u32=1u<<24u;
const WRF_ANCHOR_UNLIT:u32=1u<<25u;
const WRF_SOURCE_CELL:f32=0.25;
fn wrf_source_base(slot:u32)->u32{return WRF_SOURCE_RECORD_OFFSET+slot*WRF_SOURCE_RECORD_WORDS;}
fn wrf_source_ray(slot:u32,stratum:u32)->u32{return wrf_source_base(slot)+WRF_SOURCE_RAY_BASE+stratum*4u;}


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
export const WRF_CASCADE_INFO_WGSL = /* wgsl */ `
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

const WRF_SOURCE_CODEC_WGSL=/* wgsl */`
fn wrf_pack_source_normal(n:vec3f)->u32{let q=vec2u(round(clamp(deferred_oct_encode(n)*0.5+0.5,vec2f(0),vec2f(1))*4095.0));return q.x|(q.y<<12u);}
fn wrf_unpack_source_normal(w:u32)->vec3f{return deferred_oct_decode(vec2f(f32(w&4095u),f32((w>>12u)&4095u))*(2.0/4095.0)-1.0);}
fn wrf_source_cell(p:vec3f)->vec3i{return vec3i(floor(p/WRF_SOURCE_CELL));}
fn wrf_source_hash(id:u32,c:vec3i)->u32{return wrf_hash32(id^wrf_hash32(bitcast<u32>(c.x))^wrf_hash32(bitcast<u32>(c.y)+0x9e3779b9u)^wrf_hash32(bitcast<u32>(c.z)+0x85ebca6bu))&(WRF_SOURCE_HASH_CAPACITY-1u);}
fn wrf_source_plane_compatible(a:vec3f,an:vec3f,p:vec3f,n:vec3f)->bool{
 let d=p-a;let nd=dot(d,an);let t=length(d-an*nd);
 // Actual source xyz is f32, not voxel center or quantized position. Oct12
 // normalized vector error bound 2*sqrt(18)/4095; include FP roundoff.
 return dot(an,n)>0.999&&abs(nd)<=0.00002+0.0021*t+length(p)*0.0000004&&all(wrf_source_cell(a)==wrf_source_cell(p));
}
`;
/** Pure slot consumption; no world params, occupancy or camera dependencies. */
export function wrfSourceReadWgsl(arena:string,atomicAccess=false):string{
 const R=(expr:string)=>atomicAccess?`atomicLoad(&${arena}[${expr}])`:`${arena}[${expr}]`;
 return /* wgsl */`
${WRF_SOURCE_CODEC_WGSL}
fn wrf_src_word(at:u32)->u32{return ${R("at")};}
fn wrf_source_position_at(slot:u32)->vec3f{let j=wrf_source_base(slot);return bitcast<vec3f>(vec3u(wrf_src_word(j+5u),wrf_src_word(j+6u),wrf_src_word(j+7u)));}
fn wrf_source_normal_at(slot:u32)->vec3f{return wrf_unpack_source_normal(wrf_src_word(wrf_source_base(slot)+8u));}
fn wrf_source_generation_at(slot:u32)->u32{if slot>=WRF_SOURCE_CAPACITY{return 0u;}let j=wrf_source_base(slot);return select(0u,wrf_src_word(j+1u),wrf_src_word(j)!=0u);}
fn wrf_source_version(slot:u32)->u32{if slot>=WRF_SOURCE_CAPACITY{return 0u;}let j=wrf_source_base(slot);return select(0u,wrf_src_word(j+2u),wrf_src_word(j)!=0u);}
fn wrf_source_radiance_version_at(slot:u32)->u32{return wrf_source_version(slot);}
fn wrf_source_handle_valid(slot:u32,generation:u32)->bool{return generation!=0u&&wrf_source_generation_at(slot)==generation;}
fn wrf_source_face_slot(face:u32)->u32{let p=wrf_src_word(WRF_SOURCE_FACE_OFFSET+face);return select(p-1u,WRF_INVALID,p==0u||p>WRF_SOURCE_CAPACITY);}
fn wrf_source_incident_direct_at(slot:u32)->vec4f{
 if wrf_source_generation_at(slot)==0u{return vec4f(0);}let j=wrf_source_base(slot);if (wrf_src_word(j+14u)&(WRF_DIRECT_VALID|WRF_DIRECT_DIRTY))!=WRF_DIRECT_VALID{return vec4f(0);}
 return vec4f(wrf_unpack_rgb9e5(wrf_src_word(j+12u)),-1.0);
}
fn wrf_source_incident_at(slot:u32)->vec4f{
 if wrf_source_generation_at(slot)==0u{return vec4f(0);}let j=wrf_source_base(slot);if (wrf_src_word(j+14u)&WRF_INDIRECT_VALID)==0u{return vec4f(0);}
 return vec4f(wrf_unpack_rgb9e5(wrf_src_word(j+13u)),-f32(min(8u,wrf_src_word(j+21u)))*0.125);
}
fn wrf_source_surface_at(slot:u32)->vec4f{
 if wrf_source_generation_at(slot)==0u{return vec4f(0);}let j=wrf_source_base(slot);
 let direct=wrf_source_incident_direct_at(slot);let indirect=wrf_source_incident_at(slot);let em=wrf_unpack_rgb9e5(wrf_src_word(j+11u));
 if direct.a==0.0&&indirect.a==0.0&&!any(em>vec3f(0)){return vec4f(0);}
 return vec4f(unpack4x8unorm(wrf_src_word(j+10u)).rgb*(direct.rgb+indirect.rgb)+em,-1.0);
}
fn wrf_find_source_impl(p:vec3f,n:vec3f,id:u32,tri:u32,mat:u32,exact:bool)->u32{
 if id==0u||id==WRF_INVALID{return WRF_INVALID;}let key=wrf_source_hash(id,wrf_source_cell(p));var found=WRF_INVALID;var best=1e30;var foundMat=WRF_INVALID;
 for(var k=0u;k<64u;k++){
  let h=wrf_src_word(WRF_SOURCE_HASH_OFFSET+((key+k)&(WRF_SOURCE_HASH_CAPACITY-1u)));
  if h==0u{break;}if h==WRF_TOMBSTONE||h==WRF_INVALID||h>WRF_SOURCE_CAPACITY{continue;}
  let slot=h-1u;let j=wrf_source_base(slot);if wrf_src_word(j)!=id{continue;}
  let t=wrf_src_word(j+3u);let m=wrf_src_word(j+4u);if exact&&(t!=tri||m!=mat){continue;}
  let q=wrf_source_position_at(slot);let qn=wrf_source_normal_at(slot);if !wrf_source_plane_compatible(q,qn,p,n){continue;}
  if found!=WRF_INVALID&&m!=foundMat{return WRF_INVALID;}
  let d2=dot(q-p,q-p);if d2<best{best=d2;found=slot;foundMat=m;}
 }
 return found;
}
fn wrf_find_source_anchor(p:vec3f,n:vec3f,id:u32)->u32{return wrf_find_source_impl(p,n,id,0u,0u,false);}
fn wrf_find_source_triangle_anchor(p:vec3f,n:vec3f,id:u32,tri:u32,mat:u32)->u32{return wrf_find_source_impl(p,n,id,tri,mat,true);}
fn wrf_lookup_source_incident(p:vec3f,n:vec3f,id:u32)->vec4f{return wrf_source_incident_at(wrf_find_source_anchor(p,n,id));}
fn wrf_lookup_source_surface(p:vec3f,n:vec3f,id:u32)->vec4f{return wrf_source_surface_at(wrf_find_source_anchor(p,n,id));}
`;}
export function wrfSourceSurfaceLookupWgsl(_occ:string,arena:string,atomicAccess=false):string{return wrfSourceReadWgsl(arena,atomicAccess);}
/** Multiwriter, collision-resolved source birth. Busy means pending, never cross-workgroup spin. */
export function wrfSourceDemandWgsl(arena:string):string{return /* wgsl */`
fn wrf_src_store(at:u32,v:u32){atomicStore(&${arena}[at],v);}
fn wrf_source_alloc_slot()->u32{
 for(var i=0u;i<32u;i++){
  let f=atomicLoad(&${arena}[1u]);if f>0u{
   let r=atomicCompareExchangeWeak(&${arena}[1u],f,f-1u);if r.exchanged{return atomicLoad(&${arena}[WRF_SOURCE_FREE_OFFSET+f-1u]);}
  }else{
   let n=atomicLoad(&${arena}[0u]);if n>=WRF_SOURCE_CAPACITY{atomicAdd(&${arena}[3u],1u);return WRF_INVALID;}
   let r=atomicCompareExchangeWeak(&${arena}[0u],n,n+1u);if r.exchanged{return n;}
  }
 }
 atomicAdd(&${arena}[4u],1u);return WRF_INVALID;
}
fn wrf_source_request(p:vec3f,n:vec3f,id:u32,triangle:u32,bary:vec2f,materialSlot:u32,diffuseWord:u32,emissionWord:u32,flags:u32,directoryBase:u32,leafPacked:u32,rayWord:u32)->u32{
 if id==0u||id==WRF_INVALID||triangle==WRF_INVALID||!all(p==p){return WRF_INVALID;}
 let c=wrf_source_cell(p);let key=wrf_source_hash(id,c);var tomb=WRF_INVALID;
 for(var k=0u;k<64u;k++){
  let at=WRF_SOURCE_HASH_OFFSET+((key+k)&(WRF_SOURCE_HASH_CAPACITY-1u));let h=atomicLoad(&${arena}[at]);
  if h==WRF_INVALID{return WRF_INVALID;} // in-flight writer, retry later rather than duplicate
  if h==WRF_TOMBSTONE{if tomb==WRF_INVALID{tomb=at;}continue;}
  if h==0u{
   let claim=select(at,tomb,tomb!=WRF_INVALID);let expected=select(0u,WRF_TOMBSTONE,tomb!=WRF_INVALID);
   let lock=atomicCompareExchangeWeak(&${arena}[claim],expected,WRF_INVALID);if !lock.exchanged{return WRF_INVALID;}
   let slot=wrf_source_alloc_slot();if slot==WRF_INVALID{wrf_src_store(claim,expected);return WRF_INVALID;}
   let j=wrf_source_base(slot);let gen=atomicAdd(&${arena}[2u],1u)+1u;
   for(var w=0u;w<WRF_SOURCE_RECORD_WORDS;w++){wrf_src_store(j+w,0u);}
   wrf_src_store(j+1u,gen);wrf_src_store(j+2u,1u);wrf_src_store(j+3u,triangle);wrf_src_store(j+4u,materialSlot);
   wrf_src_store(j+5u,bitcast<u32>(p.x));wrf_src_store(j+6u,bitcast<u32>(p.y));wrf_src_store(j+7u,bitcast<u32>(p.z));
   let nf=select(0u,WRF_ANCHOR_RECEIVES,(flags&${GPU_INSTANCE_FLAGS.ReceivesShadow}u)!=0u)|select(0u,WRF_ANCHOR_UNLIT,(flags&${GPU_INSTANCE_FLAGS.Unlit}u)!=0u);
   wrf_src_store(j+8u,wrf_pack_source_normal(n)|nf);wrf_src_store(j+9u,pack2x16unorm(bary));
   wrf_src_store(j+10u,select(diffuseWord,0u,(nf&WRF_ANCHOR_UNLIT)!=0u));wrf_src_store(j+11u,emissionWord);wrf_src_store(j+14u,WRF_DIRECT_DIRTY);
   wrf_src_store(j+15u,atomicLoad(&${arena}[6u]));wrf_src_store(j+16u,claim);
   // Exact representative's original address and unquantized triangle coordinates.
   // Later matching requests must not change the representative witness.
   wrf_src_store(j+64u,directoryBase);wrf_src_store(j+65u,leafPacked);wrf_src_store(j+66u,rayWord);
   wrf_src_store(j+67u,wrf_src_word(16u));wrf_src_store(j+68u,bitcast<u32>(bary.x));wrf_src_store(j+69u,bitcast<u32>(bary.y));
   wrf_src_store(j,id);wrf_src_store(claim,slot+1u);atomicAdd(&${arena}[9u],1u);atomicAdd(&${arena}[18u],1u);return slot;
  }
  if h>WRF_SOURCE_CAPACITY{continue;}
  let slot=h-1u;let j=wrf_source_base(slot);
  if wrf_src_word(j)==id&&wrf_src_word(j+3u)==triangle&&wrf_src_word(j+4u)==materialSlot&&wrf_source_plane_compatible(wrf_source_position_at(slot),wrf_source_normal_at(slot),p,n){let frame=atomicLoad(&${arena}[6u]);if wrf_src_word(j+15u)!=frame{atomicMax(&${arena}[j+15u],frame);}return slot;}
 }
 atomicAdd(&${arena}[5u],1u);return WRF_INVALID;
}
`;}

function wrfFaceSampleHelpersWgsl(occBuf:string,arena:string):string{return /* wgsl */`
fn wrf_is_solid_fast(c:u32,vx:u32,vy:u32,vz:u32)->bool{
 let mw=${occBuf}[wrf_mask_word(c,vx>>2u,vy>>1u,vz>>2u)];return (mw&(1u<<wrf_mask_bit(vx,vy,vz)))!=0u;
}
fn wrf_dda_source(vIdx:u32,occ:u32,outDir:vec3f)->vec4f{
 var value=vec4f(0);var score=0.0;
 for(var f=0u;f<6u;f++){if (occ&(1u<<f))==0u{continue;}
  let slot=wrf_source_face_slot(vIdx*6u+f);if wrf_source_generation_at(slot)==0u{continue;}
  let w=dot(wrf_source_normal_at(slot),outDir);if w<=score{continue;}let v=wrf_source_surface_at(slot);if v.a!=0.0{value=v;score=w;}
 }
 return value;
}
`;}

export function wrfDdaHelpersWgsl(
  occBuf: string,
  radBuf: string | null,
  _radIsAtomic = false,_sourceArena?:string
): string {
  const sampleFaceFn = radBuf !== null
    ? wrfFaceSampleHelpersWgsl(occBuf, radBuf) + /* wgsl */ `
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


`
    : "";

  return /* wgsl */ `
${WRF_CASCADE_INFO_WGSL}
${sampleFaceFn}

struct WrfDdaHit {
  hit: bool,
  t: f32,
  radiance: vec3f,
  supported: bool, // coarse face observation; never an exact visibility certificate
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
  result.hit = false;
  result.t = tMax;
  result.radiance = vec3f(0.0);
  result.supported = false;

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
      result.hit = true;
      result.t = t;
      ${radBuf !== null ? `if (!shadowOnly) { let vIdx = wrf_voxel_index(c, vi.x, vi.y, vi.z); let v=wrf_dda_source(vIdx,${occBuf}[vIdx],-dir); result.supported=v.a!=0.0;result.radiance=v.rgb; }` : ""}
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
export function wrfClearRegionWgsl():string{return /* wgsl */`
${WRF_COMMON_WGSL}
@group(0) @binding(0) var<uniform> wrf_params:WrfParams;
@group(0) @binding(1) var<storage,read_write> occ:array<u32>;
@group(0) @binding(2) var<storage,read_write> wrf_surface:array<u32>;
${WRF_REGION_WGSL}
@compute @workgroup_size(64)
fn wrf_clear_region(@builtin(global_invocation_id) gid:vec3u){
 let lo=wrf_region_min();let n=wrf_region_max()-lo;let i=gid.x;if i>=n.x*n.y*n.z{return;}
 let q=lo+vec3u(i%n.x,(i/n.x)%n.y,i/(n.x*n.y));let v=wrf_voxel_index(wrf_params.ctrl.z,q.x,q.y,q.z);occ[v]=0u;
 for(var f=0u;f<6u;f++){wrf_surface[WRF_SOURCE_FACE_OFFSET+v*6u+f]=0u;}
}
`;}

export function wrfVoxelizeWgsl(withWpo = false): string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}
${giCwbvh8RefractTraceCore8InlineWgsl(64, 1, 16, false, withWpo, false, false, 1, false, 0)}
${DEFERRED_OCT_CODEC_WGSL}


@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage, read_write> wrf_occ: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> wrf_surface: array<atomic<u32>>;


${WRF_CASCADE_INFO_WGSL}
${WRF_REGION_WGSL}
${wrfSourceReadWgsl("wrf_surface",true)}
${wrfSourceDemandWgsl("wrf_surface")}

fn wrf_stamp_hit(c:u32,face:u32,pHit:vec3f,nOut:vec3f,physical:u32,triangle:u32,bary:vec2f,mat:u32,alb:u32,em:u32,flags:u32,dirBase:u32,leafPacked:u32,rayWord:u32){
 let info=wrf_cascade_info(c);let rel=(pHit+vec3f(0.0001)-info.xyz)/info.w;let vi=vec3i(floor(rel));
 if any(vi<vec3i(0))||any(vi>=vec3i(i32(WRF_DIM_X),i32(WRF_DIM_Y),i32(WRF_DIM_Z))){return;}
 let coord=vec3u(vi);if any(coord<wrf_region_min())||any(coord>=wrf_region_max()){return;}
 let v=wrf_voxel_index(c,coord.x,coord.y,coord.z);let mask=1u<<face;let old=atomicOr(&wrf_occ[v],WRF_SOLID_BIT|mask);
 if (old&mask)!=0u{return;}
 let slot=wrf_source_request(pHit,nOut,physical,triangle,bary,mat,alb,em,flags,dirBase,leafPacked,rayWord);
 if slot!=WRF_INVALID{wrf_src_store(WRF_SOURCE_FACE_OFFSET+v*6u+face,slot+1u);}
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
  let tid = gid.x;
  if (tid >= axisX + axisY + axisZ) { return; }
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

  // Sample opaque and certified alpha hits. Finite column/layer sampling is incomplete by design;
  // unresolved alpha and transparent transport never become a certified opaque source.
  let opaqueMask = 3u; // actual opaque and OMM-certified alpha geometry; unresolved alpha is not stamped
  var tCur = 0.0;
  let layerStep = max(1.0e-5, s * 0.0001);
  let face=select(0u,2u,tid>=axisX)+select(0u,2u,tid>=axisX+axisY)+select(0u,1u,(tid&1u)==0u);
  for (var layer = 0u; layer < 16u; layer++) {
    if (tCur >= tMax) {
      break;
    }
    let q = rfr_trace_with_alpha_candidate(ro, rd, tCur, tMax, opaqueMask, 0xffffffffu, false, false, false, lid, vec3u(0u));
    if (q.status != RFR_QUERY_HIT && q.status != RFR_QUERY_ALPHA) {
      break;
    }
    let ord = q.key.y;
    if (ord >= 0xfffffffeu) {
      break;
    }
    let hitT = bitcast<f32>(q.key.x);
    if q.status==RFR_QUERY_ALPHA {tCur=hitT+layerStep;continue;}
    let h=rfr_decode_hit_with_bary_opts(rfr_pack_compact(q,tMax),rd,q.barycentric,true,false);
    if h.hit&&h.frontFacing&&h.matSlot<shi_optics_count(){
      let phys=shi_ord_to_phys(ord);let flags=shi_inst_flags(ord);
      if phys!=0xffffffffu&&(flags&${GPU_INSTANCE_FLAGS.Transparent}u)==0u {
        let opt=shi_load_optics(h.matSlot);
        let n=select(h.worldGeomNormal,-h.worldGeomNormal,dot(h.worldGeomNormal,rd)>0.0);
        let unlit=(flags&${GPU_INSTANCE_FLAGS.Unlit}u)!=0u;

        // surfaceMeta.x is authored diffuse summary; no conductor F0 leakage into diffuse.
        wrf_stamp_hit(c,face,ro+rd*hitT,n,phys+1u,h.origTriIdx,q.barycentric,h.matSlot,select(opt.surfaceMeta.x,0u,unlit),opt.surfaceMeta.y,flags,q.directoryBase,(q.leafRow<<7u)|(q.key.z&127u),pack2x16snorm(deferred_oct_encode(rd)));
      }
    }
    tCur = hitT + layerStep;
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
  let idx = select((work << 2u) | (wrf_params.ctrl.x & 3u), work, (wrf_params.extra.w&1u) != 0u);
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

/**
 * Pass W2: actual current primary source projection, one owner per active geometric anchor.
 * The direct pass consumes this receipt instead of repeating the same analytical-light work.
 */
const WRF_SOURCE_DIRTY_WGSL=/* wgsl */`
struct WrfSourceDirty {ctrl:vec4u,geometry:array<vec4f,${WRF_SOURCE_DIRTY_MAX*2}>,lights:array<vec4f,${WRF_SOURCE_DIRTY_MAX*2}>}
@group(0) @binding(3) var<uniform> wrf_dirty:WrfSourceDirty;
fn wrf_source_box_contains(p:vec3f,b0:vec3f,b1:vec3f,r:f32)->bool{return all(p>=b0-vec3f(r))&&all(p<=b1+vec3f(r));}
fn wrf_source_segment_box(p:vec3f,d:vec3f,tMax:f32,b0:vec3f,b1:vec3f,r:f32)->bool{
 var lo=0.0;var hi=tMax;for(var ax=0u;ax<3u;ax++){
  if abs(d[ax])<1e-9{if p[ax]<b0[ax]-r||p[ax]>b1[ax]+r{return false;}}
  else {let a=(b0[ax]-r-p[ax])/d[ax];let b=(b1[ax]+r-p[ax])/d[ax];lo=max(lo,min(a,b));hi=min(hi,max(a,b));if lo>hi{return false;}}
 }
 return true;
}
fn wrf_source_ray_dirty(p:vec3f,d:vec3f,tMax:f32,r:f32)->bool{
 if (wrf_dirty.ctrl.z&4u)!=0u{return true;}
 for(var k=0u;k<wrf_dirty.ctrl.x;k++){
  let b0=wrf_dirty.geometry[k*2u].xyz;let b1=wrf_dirty.geometry[k*2u+1u].xyz;
  // Direction quantization expansion is bounded at the actual moving box, not at an arbitrary far ray endpoint.
  let pad=r+0.00015*(length((b0+b1)*0.5-p)+length(b1-b0));
  if wrf_source_segment_box(p,d,tMax,b0,b1,pad){return true;}
 }return false;
}
`;
/** Source allocator maintenance before any new births. Destructive operations and allocation are different passes. */
export function wrfSourceLifecycleWgsl():string{return /* wgsl */`
${WRF_COMMON_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
@group(0) @binding(0) var<uniform> wrf_params:WrfParams;
@group(0) @binding(2) var<storage,read_write> wrf_surface:array<atomic<u32>>;
@group(0) @binding(4) var<storage,read_write> wrf_source_args:array<u32>;
${WRF_SOURCE_DIRTY_WGSL}
${wrfSourceReadWgsl("wrf_surface",true)}
${wrfSourceDemandWgsl("wrf_surface")}
@compute @workgroup_size(64)
fn wrf_source_invalidate(@builtin(global_invocation_id) gid:vec3u){
 let slot=gid.x;if slot>=min(wrf_src_word(0u),WRF_SOURCE_CAPACITY)||wrf_source_generation_at(slot)==0u{return;}
 let j=wrf_source_base(slot);let p=wrf_source_position_at(slot);var invalid=(wrf_dirty.ctrl.z&4u)!=0u;
 for(var k=0u;k<wrf_dirty.ctrl.x;k++){if wrf_source_box_contains(p,wrf_dirty.geometry[k*2u].xyz,wrf_dirty.geometry[k*2u+1u].xyz,0.001){invalid=true;break;}}
 // Only under actual capacity pressure can a long-unused record be retired. Its old handle is invalid, not black/sky.
 if wrf_src_word(0u)>=WRF_SOURCE_CAPACITY&&wrf_src_word(1u)<1024u&&wrf_src_word(6u)-wrf_src_word(j+15u)>128u{invalid=true;}
 if !invalid{return;}
 let claim=wrf_src_word(j+16u);if wrf_src_word(claim)==slot+1u{wrf_src_store(claim,WRF_TOMBSTONE);}
 if wrf_src_word(j+70u)==0u{atomicSub(&wrf_surface[18u],1u);}
 wrf_src_store(j,0u);atomicAdd(&wrf_surface[10u],1u);let free=atomicAdd(&wrf_surface[1u],1u);if free<WRF_SOURCE_CAPACITY{wrf_src_store(WRF_SOURCE_FREE_OFFSET+free,slot);}else{atomicAdd(&wrf_surface[3u],1u);}
}
@compute @workgroup_size(1)
fn wrf_source_prepare(){let n=min(wrf_src_word(0u),WRF_SOURCE_CAPACITY);wrf_src_store(7u,n);wrf_source_args[0u]=(n+63u)>>6u;wrf_source_args[1u]=1u;wrf_source_args[2u]=1u;wrf_source_args[4u]=select(0u,(n+63u)>>6u,wrf_src_word(18u)>0u);wrf_source_args[5u]=1u;wrf_source_args[6u]=1u;}
`}
/** Before free-list reuse, remove any dense face pointer to a just-retired source. Geometry occupancy itself remains valid. */
export function wrfSourceCleanFacesWgsl():string{return /* wgsl */`
${WRF_COMMON_WGSL}
@group(0) @binding(0) var<uniform> wrf_params:WrfParams;
@group(0) @binding(1) var<storage,read> wrf_occ:array<u32>;
@group(0) @binding(2) var<storage,read_write> wrf_surface:array<atomic<u32>>;
@group(0) @binding(4) var<storage,read> wrf_active:array<u32>;
${WRF_ACTIVE_FACE_WGSL}
@compute @workgroup_size(64)
fn wrf_clean_faces(@builtin(global_invocation_id) gid:vec3u){
 let f=wrf_active_face(gid.x);if f==WRF_INVALID{return;}let at=WRF_SOURCE_FACE_OFFSET+(f>>3u)*6u+(f&7u);
 let v=atomicLoad(&wrf_surface[at]);if v==0u||v>WRF_SOURCE_CAPACITY{return;}
 if atomicLoad(&wrf_surface[wrf_source_base(v-1u)])==0u{atomicStore(&wrf_surface[at],0u);}
}
`;}

export function wrfInjectGbufWgsl(): string {
 return /* wgsl */`
${WRF_COMMON_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${PACKED_CAMERA_TYPE.wgsl_declaration}
@group(0) @binding(0) var<uniform> wrf_params:WrfParams;
@group(0) @binding(1) var<uniform> wrf_camera:CommandEncoder;
@group(0) @binding(2) var gbuf_depth:texture_depth_2d;
@group(0) @binding(3) var gbuf_rt0:texture_2d<f32>;
@group(0) @binding(4) var gbuf_rt2:texture_2d<u32>;

@group(0) @binding(6) var<storage,read_write> wrf_surface:array<atomic<u32>>;


@group(0) @binding(9) var gbuf_identity:texture_2d<u32>;
@group(0) @binding(10) var primary_incident:texture_2d<f32>;
@group(0) @binding(11) var<storage,read> deferred_closure_pool:array<vec4u>;
${wrfSourceReadWgsl("wrf_surface",true)}
${wrfSourceDemandWgsl("wrf_surface")}
${SPARSE_CLOSURE_POOL_READ_WGSL}
@compute @workgroup_size(64)
fn wrf_inject_gbuf(@builtin(global_invocation_id) gid:vec3u){
 let slot=gid.x;if slot>=wrf_src_word(7u)||wrf_source_generation_at(slot)==0u{return;}
 let j=wrf_source_base(slot);let state=wrf_src_word(j+14u);if (state&WRF_DIRECT_DIRTY)==0u&&((state&WRF_SCREEN_MATERIAL)!=0u||(wrf_params.extra.w&2u)==0u){return;}
 let physical=wrf_src_word(j);if (wrf_src_word(j+8u)&WRF_ANCHOR_UNLIT)!=0u{return;}
 let dims=wrf_params.extra.xy;let pos=wrf_source_position_at(slot);let n=wrf_source_normal_at(slot);let clip=wrf_camera.view_projection_matrix*vec4f(pos,1.0);
 if clip.w<=0.0{return;}let uv=clip.xy/clip.w*vec2f(0.5,-0.5)+0.5;if any(uv<vec2f(0))||any(uv>=vec2f(1)){return;}
 let px=vec2i(uv*vec2f(dims));let z=textureLoad(gbuf_depth,px,0);if z<=0.0||textureLoad(gbuf_identity,px,0).x!=physical{return;}
 let rt2=textureLoad(gbuf_rt2,px,0).xy;if !deferred_is_valid_pixel(rt2.y,wrf_params.extra.z){return;}
 let geom=deferred_unpack_oct8((rt2.y>>8u)&65535u);if dot(n,geom)<0.985{return;}
 let p=deferred_reconstruct_position(vec2u(px),dims,z,wrf_camera.view_projection_matrix_inverse);let delta=p-pos;
 if length(delta)>max(0.002,min(0.025,length(pos-wrf_params.cameraWorld.xyz)*0.0015))||abs(dot(delta,n))>0.00002+0.0021*length(delta)+length(pos)*0.0000004{return;}
 let mn=deferred_oct_decode(unpack2x16snorm(rt2.x));let material=textureLoad(gbuf_rt0,px,0);
 let halfDims=textureDimensions(primary_incident);if any(halfDims!=(dims+vec2u(1u))/2u){return;}
 let cell=px/2;let parity=px&vec2i(1);let dir=select(vec2i(-1),vec2i(1),parity!=vec2i(0));var best=1e30;var picked=vec4f(0);
 for(var i=0u;i<4u;i++){
  let c=clamp(cell+vec2i(select(0,dir.x,(i&1u)!=0u),select(0,dir.y,(i&2u)!=0u)),vec2i(0),vec2i(halfDims)-1);
  let pp=min(c*2,vec2i(dims)-1);let zz=textureLoad(gbuf_depth,pp,0);if zz<=0||textureLoad(gbuf_identity,pp,0).x!=physical{continue;}
  let rr=textureLoad(gbuf_rt2,pp,0).xy;if !deferred_is_valid_pixel(rr.y,wrf_params.extra.z)||dot(geom,deferred_unpack_oct8((rr.y>>8u)&65535u))<0.985||dot(mn,deferred_oct_decode(unpack2x16snorm(rr.x)))<0.98{continue;}
  let q=deferred_reconstruct_position(vec2u(pp),dims,zz,wrf_camera.view_projection_matrix_inverse);let dp=p-q;
  if abs(dot(dp,geom))>0.001+0.15*length(dp)||abs(textureLoad(gbuf_rt0,pp,0).a-material.a)>0.02{continue;}
  let value=textureLoad(primary_incident,c,0);if value.a<=0{continue;}let d2=dot(dp,dp);if d2<best{best=d2;picked=value;}
 }
 if picked.a<=0{return;}
 let slab=closure_pool_load_slab1(vec2u(px));
 if (rt2.y&${OPAQUE_DEFERRED_FLAG_EMISSIVE}u)!=0u&&!slab.valid{return;}
 let em=closure_slab1_emissive(slab);
 // Actual current texture material at the real anchor; never scribble from arbitrary visible voxel neighbors.
 let native=(state&WRF_NATIVE_MATERIAL)!=0u;let alb=select(pack4x8unorm(vec4f(material.rgb*material.rgb,1.0)),wrf_src_word(j+10u),native);let emPacked=select(wrf_pack_rgb9e5(em),wrf_src_word(j+11u),native);let direct=wrf_pack_rgb9e5(max(exp2(picked.rgb)-vec3f(1),vec3f(0)));
 if alb!=wrf_src_word(j+10u)||emPacked!=wrf_src_word(j+11u)||direct!=wrf_src_word(j+12u)||(state&WRF_DIRECT_VALID)==0u{atomicAdd(&wrf_surface[j+2u],1u);}
 wrf_src_store(j+10u,alb);wrf_src_store(j+11u,emPacked);wrf_src_store(j+12u,direct);
 wrf_src_store(j+14u,(state&~WRF_DIRECT_DIRTY)|WRF_DIRECT_VALID|WRF_SCREEN_MATERIAL);atomicAdd(&wrf_surface[15u],1u);
}
`;
}

/**
 * Pass W3: approximate offscreen direct irradiance at the actual source anchor; current raster primary
 * sources are consumed without duplicate analytical-light work. Coarse shadow coverage is partial.
 */
export function wrfInjectDirectWgsl(): string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}
${LIGHT_ATTENUATION_WGSL}
${VSM_SAMPLING_TYPES_WGSL}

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

@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage, read> wrf_occ: array<u32>;
@group(0) @binding(2) var<storage, read_write> wrf_surface: array<atomic<u32>>;

@group(1) @binding(0) var<uniform> wrf_light_uniform: WrfLightGridUniform;
@group(1) @binding(1) var<storage, read> wrf_lights: array<WrfLightRecord>;
@group(1) @binding(2) var<storage, read> wrf_light_grid_data: array<u32>;
@group(1) @binding(3) var<uniform> wrf_sun_csm: VsmSamplingConstants;
@group(1) @binding(4) var wrf_sun_atlas: texture_depth_2d;
@group(1) @binding(5) var wrf_sun_compare_sampler: sampler_comparison;

${wrfDdaHelpersWgsl("wrf_occ", null)}
${DEFERRED_OCT_CODEC_WGSL}
${wrfSourceReadWgsl("wrf_surface",true)}
${wrfSourceDemandWgsl("wrf_surface")}
${WRF_SOURCE_DIRTY_WGSL}

fn wrf_cascade_at_for_source(p:vec3f)->u32{for(var c=0u;c<WRF_CASCADES;c++){let q=wrf_cascade_info(c);let d=(p-q.xyz)/q.w;if all(d>=vec3f(0))&&all(d<vec3f(f32(WRF_DIM_X),f32(WRF_DIM_Y),f32(WRF_DIM_Z))){return c;}}return WRF_CASCADES;}
fn wrf_voxel_size_at_for_source(p:vec3f)->f32{let c=wrf_cascade_at_for_source(p);return wrf_cascade_info(min(c,WRF_CASCADES-1u)).w;}
@compute @workgroup_size(64)
fn wrf_classify_direct(@builtin(global_invocation_id) gid:vec3u){
 let slot=gid.x;if slot>=wrf_src_word(7u)||wrf_source_generation_at(slot)==0u{return;}
 let j=wrf_source_base(slot);let state=wrf_src_word(j+14u);if (state&WRF_DIRECT_DIRTY)!=0u{return;}
 let p=wrf_source_position_at(slot);var dirty=(wrf_dirty.ctrl.z&1u)!=0u||(state&WRF_DIRECT_VALID)==0u;
 if !dirty{for(var k=0u;k<wrf_dirty.ctrl.y;k++){let b0=wrf_dirty.lights[k*2u];let b1=wrf_dirty.lights[k*2u+1u];if wrf_source_box_contains(p,b0.xyz,b1.xyz,max(0.001,b0.w)){dirty=true;break;}}}
 if !dirty&&wrf_dirty.ctrl.x>0u&&(wrf_src_word(j+8u)&WRF_ANCHOR_RECEIVES)!=0u{
  if wrf_params.sunDirection.w>0.5{dirty=wrf_source_ray_dirty(p,normalize(wrf_params.sunDirection.xyz),1.0e6,0.001);}
  let lights=min(wrf_light_uniform.counts.x,arrayLength(&wrf_lights));
  for(var li=0u;li<lights&&!dirty;li++){
   let l=wrf_lights[li];if !light_grid_casts_shadow(l.posOrDirType.w){continue;}let ty=light_grid_decode_tag(l.posOrDirType.w)&3u;
   if ty==2u{dirty=wrf_source_ray_dirty(p,normalize(l.posOrDirType.xyz),1e6,0.001);continue;}
   let d=l.posOrDirType.xyz-p;let dist=length(d);let radius=select(max(l.penumbraRadius.y,0.0),length(vec2f(l.spotDirCone.w,l.penumbraRadius.w)),ty==3u);
   let reach=l.colorRange.w;if reach>0.0&&reach<1e18&&dist>reach+radius{continue;}
   if dist<=1e-5{dirty=true;continue;}dirty=wrf_source_ray_dirty(p,d/dist,dist,radius+0.001);
  }
 }
 if dirty{wrf_src_store(j+14u,state|WRF_DIRECT_DIRTY);atomicAdd(&wrf_surface[j+2u],1u);atomicAdd(&wrf_surface[11u],1u);}
}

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

fn wrf_eval_local_light_irr(
  rec: WrfLightRecord,
  pos: vec3f,
  normal: vec3f,
  voxelSize: f32,
  startCascade: u32,
  receivesShadow:bool
) -> vec3f {
  let rawTag = light_grid_decode_tag(rec.posOrDirType.w);
  let castsShadow = receivesShadow && light_grid_casts_shadow(rec.posOrDirType.w);
  let ltype = rawTag & 3u;
  let smoothM2 = light_grid_quadratic_smooth(&wrf_light_grid_data, rec.posOrDirType.w);
  let range = rec.colorRange.w;
  let normalBias = 0.22 * voxelSize;
  let dirBias = 0.18 * voxelSize;

  if (ltype == 2u) {
    // Non-sun directional light
    let toLight = normalize(rec.posOrDirType.xyz);
    let ndl = max(dot(normal, toLight), 0.0);
    if (ndl <= 0.0) {
      return vec3f(0.0);
    }
    if (castsShadow) {
      if startCascade>=WRF_CASCADES{return vec3f(0.0);}
      let sh = wrf_trace_dda(pos + normal * normalBias + toLight * dirBias, toLight, 0.0, 120.0, startCascade, true, true);
      if (sh.hit) {
        return vec3f(0.0);
      }
    }
    return rec.colorRange.xyz * ndl;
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
      let shadowLen = dist - dirBias - 0.55 * voxelSize;
      if (castsShadow && shadowLen > 0.1 * voxelSize) {
        if startCascade>=WRF_CASCADES{continue;}
        let sh = wrf_trace_dda(pos + normal * normalBias + toLight * dirBias, toLight, 0.0, shadowLen, startCascade, true, true);
        if (sh.hit) {
          continue;
        }
      }
      let qSmooth = light_quadratic_smooth_factor(dist2, smoothM2);
      if (hasAuthoredSky) {
        let le = light_grid_authored_sky_le(&wrf_light_grid_data, rec.posOrDirType.w, -toLight, dir);
        irrSum += le * (4.0 * halfW * halfH * cosL * ndl * rangeWin * qSmooth / max(dist2, 0.04));
      } else {
        let atten = (cosL * ndl * rangeWin * qSmooth) / (WRF_PI * sides * max(dist2, 0.04));
        irrSum += rec.colorRange.xyz * atten;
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
  let shadowLen = dist - dirBias - max(radius, 0.55 * voxelSize);
  if (castsShadow && shadowLen > 0.1 * voxelSize) {
    if startCascade>=WRF_CASCADES{return vec3f(0.0);}
    let sh = wrf_trace_dda(pos + normal * normalBias + toLight * dirBias, toLight, 0.0, shadowLen, startCascade, true, true);
    if (sh.hit) {
      return vec3f(0.0);
    }
  }
  return rec.colorRange.xyz * (atten * ndl);
}

@compute @workgroup_size(64)
fn wrf_inject_direct(@builtin(global_invocation_id) gid: vec3u) {
  let slot=gid.x;if slot>=wrf_src_word(7u)||wrf_source_generation_at(slot)==0u{return;}
  let j=wrf_source_base(slot);let state=wrf_src_word(j+14u);if (state&WRF_DIRECT_DIRTY)==0u{return;}
  let fpos=wrf_source_position_at(slot);let fnrm=wrf_source_normal_at(slot);let af=wrf_src_word(j+8u);
  let receives=(af&WRF_ANCHOR_RECEIVES)!=0u;let hasSun=wrf_params.sunDirection.w>0.5;let sunDir=wrf_params.sunDirection.xyz;let sunIrr=wrf_params.sunIrradiance.xyz;
  let totalLights=min(wrf_light_uniform.counts.x,arrayLength(&wrf_lights));let s=wrf_voxel_size_at_for_source(fpos);let c=wrf_cascade_at_for_source(fpos);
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


  var irr = vec3f(0.0);

  if (hasSun) {
    let ndl = dot(fnrm, sunDir);
    if (ndl > 0.0) {
      var csmVis=1.0;if receives {csmVis=wrf_sample_sun_csm(fpos,fnrm,sunDir,s);}
      if (csmVis >= 0.0) {
        irr += sunIrr * (ndl * csmVis);
      } else if c<WRF_CASCADES {
        let sh = wrf_trace_dda(fpos + fnrm * (0.02 * s) + sunDir * (0.02 * s), sunDir, 0.0, 120.0, c, true, true);
        if (!sh.hit) {
          irr += sunIrr * ndl;
        }
      }
    }
  }

  if (totalLights > 0u) {
    if (!useGrid) {
      for (var li = 0u; li < totalLights; li++) {
        irr += wrf_eval_local_light_irr(wrf_lights[li], fpos, fnrm, s, c, receives);
      }
    } else {
      for (var m = 0u; m < pageCount; m++) {
        let li = wrf_light_grid_data[${GI_LIGHT_GRID_INDICES_OFFSET}u + pageSlot * kLight + m];
        irr += wrf_eval_local_light_irr(wrf_lights[li], fpos, fnrm, s, c, receives);
      }
      for (var m = 0u; m < globalCount; m++) {
        let li = wrf_light_grid_data[m];
        irr += wrf_eval_local_light_irr(wrf_lights[li], fpos, fnrm, s, c, receives);
      }
      for (var m = 0u; m < pageTailCount; m++) {
        let li = wrf_light_grid_data[${GI_LIGHT_GRID_TAIL_POOL_OFFSET}u + pageTailOffset + m];
        irr += wrf_eval_local_light_irr(wrf_lights[li], fpos, fnrm, s, c, receives);
      }
      for (var m = 0u; m < globalTailCount; m++) {
        let li = wrf_light_grid_data[${GI_LIGHT_GRID_TAIL_POOL_OFFSET}u + m];
        irr += wrf_eval_local_light_irr(wrf_lights[li], fpos, fnrm, s, c, receives);
      }
    }
  }

  let directIncident=irr*WRF_INV_PI;let packed=wrf_pack_rgb9e5(directIncident);atomicAdd(&wrf_surface[12u],1u);
  if packed!=wrf_src_word(j+12u)||(state&WRF_DIRECT_VALID)==0u{atomicAdd(&wrf_surface[j+2u],1u);}
  wrf_src_store(j+12u,packed);wrf_src_store(j+14u,(state&~WRF_DIRECT_DIRTY)|WRF_DIRECT_VALID);

}
`;
}

/**
 * Pass W4: immutable previous-sweep snapshot, one writer per destination face.
 * Cross-workgroup in-place sampling has no defined global Gauss-Seidel order.
 * Quarter-slice updates preserve destination faces not selected for this sweep.
 */
export function wrfSourceRayGeometryWgsl(withWpo=false):string{return /* wgsl */`
${WRF_COMMON_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${giCwbvh8RefractTraceCore8InlineWgsl(64,1,8,false,withWpo)}
@group(0) @binding(0) var<uniform> wrf_params:WrfParams;
@group(0) @binding(2) var<storage,read_write> wrf_surface:array<atomic<u32>>;
${WRF_SOURCE_DIRTY_WGSL}
${wrfSourceReadWgsl("wrf_surface",true)}
${wrfSourceDemandWgsl("wrf_surface")}
@compute @workgroup_size(64)
fn wrf_source_ray_geometry(@builtin(global_invocation_id) gid:vec3u,@builtin(local_invocation_index) lid:u32){
 let slot=gid.x;if slot>=wrf_src_word(7u)||wrf_source_generation_at(slot)==0u{return;}
 let j=wrf_source_base(slot);let p=wrf_source_position_at(slot);let n=wrf_source_normal_at(slot);let frame=wrf_src_word(6u);var selected=WRF_INVALID;var invalidated=false;
 for(var str=0u;str<WRF_SOURCE_RAYS;str++){
  let a=wrf_source_ray(slot,str);var targetSlotWord=wrf_src_word(a+1u);
  if targetSlotWord!=0u {
   let dir=deferred_oct_decode(unpack2x16snorm(wrf_src_word(a)));let t=bitcast<f32>(wrf_src_word(a+3u));
   if (targetSlotWord!=WRF_INVALID&&!wrf_source_handle_valid(targetSlotWord-1u,wrf_src_word(a+2u)))||wrf_source_ray_dirty(p,dir,t,0.001){wrf_src_store(a+1u,0u);targetSlotWord=0u;invalidated=true;}
  }
  if targetSlotWord==0u&&selected==WRF_INVALID{selected=str;}
 }
 if invalidated{atomicAnd(&wrf_surface[j+14u],~WRF_INDIRECT_VALID);atomicAdd(&wrf_surface[j+2u],1u);wrf_src_store(j+19u,0u);}
 // One selected stratum per phased source. Existing true geometry connections survive pure light changes.
 if selected==WRF_INVALID{if (slot&63u)!=(frame&63u){return;}selected=(slot+(frame>>6u))&7u;}
 else if (slot&3u)!=(frame&3u){return;}
 wrf_src_store(j+19u,0u);let a=wrf_source_ray(slot,selected);let h0=wrf_hash32(wrf_source_generation_at(slot)^(frame*1664525u)^(selected*0x9e3779b9u));let h1=wrf_hash32(h0^0x85ebca6bu);
 let xi=vec2f((f32(selected&1u)+f32(h0>>8u)*(1.0/16777216.0))*0.5,(f32(selected>>1u)+f32(h1>>8u)*(1.0/16777216.0))*0.25);
 let ray=wrf_cosine_dir(n,xi);let dirWord=pack2x16snorm(deferred_oct_encode(ray));let origin=p+n*0.0002;
 atomicAdd(&wrf_surface[13u],1u);let q=rfr_trace_with_alpha_candidate(origin,ray,0.0001,1.0e6,7u,0xffffffffu,false,false,false,lid,vec3u(0u));
 wrf_src_store(a,dirWord);wrf_src_store(a+1u,0u);wrf_src_store(a+2u,0u);wrf_src_store(a+3u,bitcast<u32>(1.0e6));
 if q.status==RFR_QUERY_MISS{wrf_src_store(a+1u,WRF_INVALID);atomicAdd(&wrf_surface[14u],1u);return;}
 if q.status!=RFR_QUERY_HIT{return;}
 let hit=rfr_decode_hit_with_bary_opts(rfr_pack_compact(q,1.0e6),ray,q.barycentric,true,false);if !hit.hit||hit.matSlot>=shi_optics_count(){return;}
 wrf_src_store(a+3u,bitcast<u32>(hit.hitT));let opt=shi_load_optics(hit.matSlot);
 if bitcast<f32>(opt.optMeta.w)>0.0{return;} // real optical tail remains unresolved, not opaque/sky
 let phys=shi_ord_to_phys(hit.ordinal);if phys==WRF_INVALID{return;}let normal=select(hit.worldGeomNormal,-hit.worldGeomNormal,dot(hit.worldGeomNormal,ray)>0.0);
 let tslot=wrf_source_request(origin+ray*hit.hitT,normal,phys+1u,hit.origTriIdx,q.barycentric,hit.matSlot,opt.surfaceMeta.x,opt.surfaceMeta.y,shi_inst_flags(hit.ordinal),q.directoryBase,(q.leafRow<<7u)|(q.key.z&127u),pack2x16snorm(deferred_oct_encode(ray)));
 if tslot==WRF_INVALID{return;}
 wrf_src_store(a+1u,tslot+1u);wrf_src_store(a+2u,wrf_source_generation_at(tslot));
}
`;}
/** Resolve current exact persistent connections from one immutable source generation; then publish separately. */
export function wrfPropagateBounceWgsl(mode:"atlas"|"phys-fallback"|boolean):string{
 const env=mode==="atlas"?giWorldEnvironmentAtlasWgsl(2):giWorldEnvironmentWgsl(mode===true||mode==="phys-fallback");
 return /* wgsl */`
${WRF_COMMON_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${env}
@group(0) @binding(0) var<uniform> wrf_params:WrfParams;
@group(0) @binding(2) var<storage,read_write> wrf_surface:array<atomic<u32>>;
${wrfSourceReadWgsl("wrf_surface",true)}
${wrfSourceDemandWgsl("wrf_surface")}
@compute @workgroup_size(64)
fn wrf_propagate_bounce(@builtin(global_invocation_id) gid:vec3u){
 let slot=gid.x;if slot>=wrf_src_word(7u)||wrf_source_generation_at(slot)==0u{return;}let j=wrf_source_base(slot);let p=wrf_source_position_at(slot);
 var sum=vec3f(0);var known=0u;var changed=wrf_src_word(j+19u)==0u;
 // Explicit version for each of the eight actual connections. No hash collision can hide a real lighting event.
 for(var str=0u;str<WRF_SOURCE_RAYS;str++){
  let a=wrf_source_ray(slot,str);let targetSlotWord=wrf_src_word(a+1u);let gen=wrf_src_word(a+2u);var version=0u;
  if targetSlotWord==WRF_INVALID{known++;version=wrf_src_word(8u);}
  else if targetSlotWord!=0u&&wrf_source_handle_valid(targetSlotWord-1u,gen){
   version=wrf_source_version(targetSlotWord-1u);let ti=wrf_source_base(targetSlotWord-1u);let state=wrf_src_word(ti+14u);
   if (state&(WRF_DIRECT_VALID|WRF_DIRECT_DIRTY))==WRF_DIRECT_VALID||(state&WRF_INDIRECT_VALID)!=0u||wrf_src_word(ti+11u)!=0u{known++;}
  }
  if version!=wrf_src_word(j+56u+str){changed=true;wrf_src_store(j+56u+str,version);}
 }
 if !changed&&known==wrf_src_word(j+21u){return;}
 known=0u;
 for(var str=0u;str<WRF_SOURCE_RAYS;str++){
  let a=wrf_source_ray(slot,str);let targetSlotWord=wrf_src_word(a+1u);
  if targetSlotWord==WRF_INVALID{sum+=max(gi_environment(p,deferred_oct_decode(unpack2x16snorm(wrf_src_word(a)))),vec3f(0));known++;continue;}
  if targetSlotWord==0u||!wrf_source_handle_valid(targetSlotWord-1u,wrf_src_word(a+2u)){continue;}
  let value=wrf_source_surface_at(targetSlotWord-1u);if value.a==0.0{continue;}sum+=value.rgb;known++;
 }
 // Each real cosine-weighted angular stratum has exactly 1/8th of the integral.
 // Preserve the known contribution, and separately declare missing physical support.
 // Never divide only by the successful strata: that would inflate energy when unknowns are correlated.
 let next=wrf_pack_rgb9e5(sum/f32(WRF_SOURCE_RAYS));
 wrf_src_store(j+17u,next);wrf_src_store(j+18u,0x80000000u|known);
}
@compute @workgroup_size(64)
fn wrf_publish_bounce(@builtin(global_invocation_id) gid:vec3u){
 let slot=gid.x;if slot>=wrf_src_word(7u)||wrf_source_generation_at(slot)==0u{return;}let j=wrf_source_base(slot);let pending=wrf_src_word(j+18u);if (pending&0x80000000u)==0u{return;}
 let n=pending&15u;let value=wrf_src_word(j+17u);let old=wrf_src_word(j+14u);
 if n!=wrf_src_word(j+21u)||value!=wrf_src_word(j+13u)||((old&WRF_INDIRECT_VALID)!=0u)!=(n>0u){atomicAdd(&wrf_surface[j+2u],1u);}
 wrf_src_store(j+13u,value);wrf_src_store(j+14u,(old&~WRF_INDIRECT_VALID)|select(0u,WRF_INDIRECT_VALID,n>0u));wrf_src_store(j+19u,1u);wrf_src_store(j+21u,n);wrf_src_store(j+18u,0u);
}
`;}

/** Sparse Native material birth: exact source witness only, no ray tracing.
 * Native evaluation and attribute resolution use existing production owners. */
export function wrfSourceNativeEventsWgsl():string{return /* wgsl */ `
${WRF_COMMON_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
@group(0) @binding(0) var<storage,read_write> wrf_surface:array<atomic<u32>>;
@group(0) @binding(1) var<storage,read_write> wrf_native_rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read_write> wrf_native_hits:array<GiSceneHit>;
@group(0) @binding(3) var<storage,read_write> wrf_native_map:array<vec2u>;
@group(0) @binding(4) var<storage,read_write> wrf_native_args:array<atomic<u32>>;
@group(0) @binding(5) var<storage,read_write> wrf_native_output:array<GiSceneMaterial>;
@group(0) @binding(6) var<storage,read_write> wrf_native_dispatch:array<u32>;
struct WrfSourceCoreMeta {limits:vec4u,offsets0:vec4u,offsets1:vec4u,counts:vec4u,offsets2:vec4u}
@group(1) @binding(3) var<storage,read> core_meta:array<u32>;
@group(1) @binding(4) var<uniform> core_cfg:WrfSourceCoreMeta;
${wrfSourceReadWgsl("wrf_surface",true)}
fn native_reject_source(j:u32){
 atomicStore(&wrf_surface[j+70u],2u);atomicStore(&wrf_surface[j+71u],wrf_src_word(17u));atomicAdd(&wrf_native_args[3u],1u);atomicAdd(&wrf_native_args[7u],1u);atomicSub(&wrf_surface[18u],1u);
}
@compute @workgroup_size(64)
fn wrf_native_collect(@builtin(global_invocation_id) gid:vec3u){
 let slot=gid.x;if slot>=wrf_src_word(7u)||wrf_source_generation_at(slot)==0u{return;}
 let j=wrf_source_base(slot);let state=wrf_src_word(j+14u);
 // Real representative material updates are once per actual geometry/material birth.
 // Exact visible producer can continue owning its current raster observation.
 if wrf_src_word(j+70u)!=0u{return;}
 atomicAdd(&wrf_native_args[0u],1u);
 let phys=wrf_src_word(j)-1u;
 if wrf_src_word(j+67u)!=wrf_src_word(16u)||phys>=core_cfg.offsets2.y{native_reject_source(j);return;}
 let ordinal=core_meta[core_cfg.offsets2.x+phys];
 if ordinal>=core_cfg.limits.x{native_reject_source(j);return;}
 let ib=core_cfg.offsets0.z+ordinal*${GPU_INSTANCE_RECORD_STRIDE/4}u;
 let mat=core_meta[ib+${GPU_INSTANCE_RECORD_OFFSETS.material_handle/4}u];
 let flags=core_meta[ib+${GPU_INSTANCE_RECORD_OFFSETS.flags/4}u];
 let gen=core_meta[ib+${GPU_INSTANCE_RECORD_OFFSETS.bounds_min/4+3}u];
 if mat!=wrf_src_word(j+4u)||(flags&${GPU_INSTANCE_FLAGS.Active}u)==0u||(flags&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.AuthoredSourceHeight|GPU_INSTANCE_FLAGS.GeometryPending}u)!=0u{native_reject_source(j);return;}
 let dir=wrf_src_word(j+64u);let leaf=wrf_src_word(j+65u);let row=leaf>>7u;let localTri=leaf&127u;
 if dir>=core_cfg.limits.z||core_cfg.limits.z-dir<${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u||row>=0x02000000u{native_reject_source(j);return;}
 let base=core_cfg.offsets1.z+dir;let limit=core_cfg.offsets1.z+core_cfg.limits.z;
 if core_meta[base]!=0x31445147u||row>=core_meta[base+2u]||core_meta[base+4u]!=gen{native_reject_source(j);return;}
 let at=base+${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+row*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
 if at>=limit||limit-at<${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u||core_meta[at+6u]!=5u||localTri>=core_meta[at+3u]{native_reject_source(j);return;}
 let origAt=core_meta[at+18u];
 if origAt>=limit-base||localTri>=limit-base-origAt||core_meta[base+origAt+localTri]!=wrf_src_word(j+3u){native_reject_source(j);return;}
 let bary=bitcast<vec2f>(vec2u(wrf_src_word(j+68u),wrf_src_word(j+69u)));if any(bary<vec2f(-0.00001))||bary.x+bary.y>1.00001||!all(bary==bary){native_reject_source(j);return;}
 let lane=atomicAdd(&wrf_native_args[1u],1u);let cap=atomicLoad(&wrf_native_args[11u]);if lane>=cap{return;}
 var empty:GiSceneMaterial;wrf_native_output[lane]=empty;wrf_native_output[cap+2u*lane]=empty;wrf_native_output[cap+2u*lane+1u]=empty;
 let rd=deferred_oct_decode(unpack2x16snorm(wrf_src_word(j+66u)));
 let p=wrf_source_position_at(slot);
 // Source-card radius mode (real world 0.125m footprint, half source cell),
 // no fabricated camera hit or BVH walk. Actual raw bary/dir/leaf define attributes.
 wrf_native_rays[lane]=GiSceneRay(vec4f(p-rd,0.0),vec4f(rd,2.0),vec4u(0u,0x80000001u,bitcast<u32>(WRF_SOURCE_CELL*.5),0u));
 var h:GiSceneHit;
 h.identity=vec4u(1u,ordinal,mat,flags);
 h.geometry=vec4u(core_meta[ib+${GPU_INSTANCE_RECORD_OFFSETS.product_table_slot/4}u],gen,wrf_src_word(j+3u),core_meta[at+15u]);
 h.surface=vec4f(1.0,bary,0.0);
 h.uvUnknown=vec4f(0.0,0.0,3.402823466e38,bitcast<f32>(leaf));
 h.work=vec4u(core_meta[ib+${GPU_INSTANCE_RECORD_OFFSETS.geometry_record_index/4}u],0u,dir,0u);
 wrf_native_hits[lane]=h;wrf_native_map[lane]=vec2u(slot,wrf_source_generation_at(slot));
}
@compute @workgroup_size(1)
fn wrf_native_finish(){
 let cap=atomicLoad(&wrf_native_args[11u]);let n=min(atomicLoad(&wrf_native_args[1u]),cap);atomicStore(&wrf_native_args[1u],n);
 // Padded invocations may index old scratch: invalidate only the last partial group.
 let end=min(cap,((n+63u)/64u)*64u);for(var i=n;i<end;i++){wrf_native_hits[i].identity=vec4u(0u);}
 atomicStore(&wrf_native_args[4u],(n+63u)/64u);atomicStore(&wrf_native_args[5u],1u);atomicStore(&wrf_native_args[6u],1u);
 atomicStore(&wrf_native_args[8u],(n+31u)/32u);atomicStore(&wrf_native_args[9u],1u);atomicStore(&wrf_native_args[10u],1u);
 wrf_native_dispatch[0u]=(n+63u)/64u;wrf_native_dispatch[1u]=1u;wrf_native_dispatch[2u]=1u;
 wrf_native_dispatch[4u]=(n+31u)/32u;wrf_native_dispatch[5u]=1u;wrf_native_dispatch[6u]=1u;
 wrf_native_dispatch[8u]=u32(n>0u);wrf_native_dispatch[9u]=1u;wrf_native_dispatch[10u]=1u;
}
@compute @workgroup_size(64)
fn wrf_native_publish(@builtin(global_invocation_id) gid:vec3u){
 let lane=gid.x;let cap=atomicLoad(&wrf_native_args[11u]);if lane>=atomicLoad(&wrf_native_args[1u])||lane>=cap{return;}
 let m=wrf_native_map[lane];if !wrf_source_handle_valid(m.x,m.y){atomicAdd(&wrf_native_args[3u],1u);return;}
 let j=wrf_source_base(m.x);let h=wrf_native_hits[lane];let mat=wrf_native_output[lane];
 let card0=wrf_native_output[cap+lane*2u];let card1=wrf_native_output[cap+lane*2u+1u];
 // Ordinary broad, direction-independent actual Native diffuse or pure Le.
 // No promotion of direction-dependent/height/complex lobes.
 let ordinary=card1.diffuse.w==1.0;let pureEmitter=all(mat.diffuse.rgb==vec3f(0))&&any(mat.emission.rgb>vec3f(0));
 let d=select(mat.diffuse.rgb,card0.diffuse.rgb,ordinary);let em=mat.emission.rgb;
 let good=h.identity.x==1u&&h.attributes.geometric.w!=0.0&&mat.diffuse.w==GI_MATERIAL_CACHEABLE&&(ordinary||pureEmitter)&&all(d>=vec3f(0))&&all(d<=vec3f(1))&&all(em>=vec3f(0))&&all(em<=vec3f(65408.0));
 let state=wrf_src_word(j+14u);atomicStore(&wrf_surface[j+70u],select(2u,1u,good));atomicStore(&wrf_surface[j+71u],wrf_src_word(17u));atomicSub(&wrf_surface[18u],1u);
 if !good{atomicAdd(&wrf_native_args[3u],1u);return;}
 atomicStore(&wrf_surface[j+10u],pack4x8unorm(vec4f(d,1.0)));atomicStore(&wrf_surface[j+11u],wrf_pack_rgb9e5(em));
 atomicStore(&wrf_surface[j+14u],(state&~WRF_DIRECT_VALID)|WRF_DIRECT_DIRTY|WRF_NATIVE_MATERIAL);atomicAdd(&wrf_surface[j+2u],1u);
 atomicAdd(&wrf_native_args[2u],1u);
}
`;}

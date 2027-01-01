import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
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
/** Dense face owner: real physical slot+1, original triangle, quantized local position, geometry oct+flags, diffuse, emission. */
export const WRF_ANCHOR_WORDS = 6;
/** Independent E/pi: analytical direct, propagated indirect, observation/support flags. */
export const WRF_INCIDENT_WORDS = 3;
export const WRF_SOURCE_INCIDENT_OFFSET = WRF_TOTAL_FACES*WRF_ANCHOR_WORDS;
export const WRF_SOURCE_ARENA_WORDS = WRF_SOURCE_INCIDENT_OFFSET+WRF_TOTAL_FACES*WRF_INCIDENT_WORDS;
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
const WRF_ANCHOR_WORDS:u32=${WRF_ANCHOR_WORDS}u;
const WRF_INCIDENT_WORDS:u32=${WRF_INCIDENT_WORDS}u;
const WRF_SOURCE_INCIDENT_OFFSET:u32=${WRF_SOURCE_INCIDENT_OFFSET}u;
const WRF_ANCHOR_RECEIVES:u32=1u<<24u;
const WRF_ANCHOR_CONSTANT:u32=1u<<25u;
const WRF_ANCHOR_SCREEN_MATERIAL:u32=1u<<26u;
const WRF_ANCHOR_UNLIT:u32=1u<<27u;
const WRF_INCIDENT_DIRECT:u32=1u;
const WRF_INCIDENT_INDIRECT:u32=2u;
const WRF_INCIDENT_SCREEN:u32=4u;
const WRF_INCIDENT_UNKNOWN:u32=8u;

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

const WRF_ANCHOR_CODEC_WGSL=/* wgsl */`
fn wrf_pack_anchor_normal(n:vec3f)->u32{
 let q=vec2u(round(clamp(deferred_oct_encode(n)*0.5+0.5,vec2f(0),vec2f(1))*4095.0));return q.x|(q.y<<12u);
}
fn wrf_unpack_anchor_normal(w:u32)->vec3f{
 let e=vec2f(f32(w&4095u),f32((w>>12u)&4095u))*(2.0/4095.0)-1.0;return deferred_oct_decode(e);
}
fn wrf_anchor_plane_error(s:f32,tangentSpan:f32,worldPos:vec3f)->f32{
 // 10-bit quantized xyz error <= sqrt(3)*s/(2*1023). The 0.0001m border convention
 // can clamp one coordinate by that amount; bound its vector error too. Oct12 component
 // error <= 1/4095, unnormalized vector error <= sqrt(6)/4095 and normalized
 // direction error <= 2*sqrt(3)*sqrt(6)/4095 = 0.002073. Add world FP roundoff.
 return 0.000847*s+0.00018+0.0021*tangentSpan+max(0.00001,length(worldPos)*0.0000004);
}
`;

/** True geometric source anchors. No view-dependent material/RGB is invented for a coarse cell. */
function wrfAnchorHelpersWgsl(anchor:string):string{return /* wgsl */`
${WRF_ANCHOR_CODEC_WGSL}
fn wrf_anchor_position(face:u32)->vec3f{
 let v=face/6u;let c=v/WRF_CASCADE_VOXELS;let r=v%WRF_CASCADE_VOXELS;
 let xyz=vec3u(r%WRF_DIM_X,(r/WRF_DIM_X)%WRF_DIM_Y,r/(WRF_DIM_X*WRF_DIM_Y));
 let p=${anchor}[face*WRF_ANCHOR_WORDS+2u];
 let q=vec3f(vec3u(p&1023u,(p>>10u)&1023u,(p>>20u)&1023u))/1023.0;
 let info=wrf_cascade_info(c);return info.xyz+(vec3f(xyz)+q)*info.w;
}
fn wrf_anchor_normal(face:u32)->vec3f{return wrf_unpack_anchor_normal(${anchor}[face*WRF_ANCHOR_WORDS+3u]);}
fn wrf_anchor_albedo(face:u32)->vec3f{return unpack4x8unorm(${anchor}[face*WRF_ANCHOR_WORDS+4u]).rgb;}
fn wrf_anchor_emission(face:u32)->vec3f{return wrf_unpack_rgb9e5(${anchor}[face*WRF_ANCHOR_WORDS+5u]);}
`;}
/** Identity-constrained source lookup. Requires WRF common, cascade info, deferred oct codec.
 * The independent indirect E/pi is not inferred from any outgoing radiance. Alpha -1 is a broad
 * partial estimate, 0 means no represented compatible source/observation (never certified sky).
 */
export function wrfSourceSurfaceLookupWgsl(occ:string,anchor:string,incident:string=anchor):string{const offset=incident===anchor?"WRF_SOURCE_INCIDENT_OFFSET+":"";return /* wgsl */`
${wrfAnchorHelpersWgsl(anchor)}
fn wrf_find_source_anchor(worldPos:vec3f,normal:vec3f,physicalIdentity:u32)->u32 {
 if physicalIdentity==0u||physicalIdentity==0xffffffffu{return 0xffffffffu;}
 for(var c=0u;c<WRF_CASCADES;c++){
  let info=wrf_cascade_info(c);let q=vec3i(floor((worldPos+vec3f(0.0001)-info.xyz)/info.w));
  if any(q<vec3i(0))||any(q>=vec3i(i32(WRF_DIM_X),i32(WRF_DIM_Y),i32(WRF_DIM_Z))){continue;}
  let v=wrf_voxel_index(c,u32(q.x),u32(q.y),u32(q.z));let bits=${occ}[v];
  var best=0xffffffffu;var score=1e30;var ambiguous=false;
  for(var f=0u;f<6u;f++){
   let fi=v*6u+f;
   if (bits&(1u<<f))==0u||${anchor}[fi*WRF_ANCHOR_WORDS]!=physicalIdentity{continue;}
   let n=wrf_anchor_normal(fi);if dot(n,normal)<0.999{continue;}
   let p=wrf_anchor_position(fi);let delta=worldPos-p;let nd=dot(delta,n);let tangent=length(delta-n*nd);
   if abs(nd)>wrf_anchor_plane_error(info.w,tangent,worldPos){continue;}
   if best!=0xffffffffu&&${anchor}[fi*WRF_ANCHOR_WORDS+1u]!=${anchor}[best*WRF_ANCHOR_WORDS+1u]{
    let other=wrf_anchor_position(best);let on=wrf_anchor_normal(best);let dd=p-other;let pd=abs(dot(dd,on));
    // Distinguish actually parallel offset surfaces, yet allow coplanar connected triangle samples.
    if pd>2.0*wrf_anchor_plane_error(info.w,length(dd),worldPos){ambiguous=true;}
   }
   let d2=dot(delta,delta);if d2<score{score=d2;best=fi;}
  }
  if ambiguous{return 0xffffffffu;}
  if best!=0xffffffffu{return best;}
 }
 return 0xffffffffu;
}
fn wrf_source_incident_at(fi:u32)->vec4f{
 if fi==0xffffffffu{return vec4f(0);}
 let j=fi*WRF_INCIDENT_WORDS;let m=${incident}[${offset}j+2u];
 if (m&WRF_INCIDENT_INDIRECT)==0u{return vec4f(0);}
 return vec4f(wrf_unpack_rgb9e5(${incident}[${offset}j+1u]),-1.0);
}
fn wrf_source_surface_at(fi:u32)->vec4f{
 if fi==0xffffffffu{return vec4f(0);}
 let j=fi*WRF_INCIDENT_WORDS;let m=${incident}[${offset}j+2u];let e=wrf_anchor_emission(fi);
 if (m&(WRF_INCIDENT_DIRECT|WRF_INCIDENT_INDIRECT))==0u&&!any(e>vec3f(0)){return vec4f(0);}
 let di=select(vec3f(0),wrf_unpack_rgb9e5(${incident}[${offset}j]),(m&WRF_INCIDENT_DIRECT)!=0u);
 let ii=select(vec3f(0),wrf_unpack_rgb9e5(${incident}[${offset}j+1u]),(m&WRF_INCIDENT_INDIRECT)!=0u);
 return vec4f(wrf_anchor_albedo(fi)*(di+ii)+e,-1.0);
}
fn wrf_lookup_source_incident(worldPos:vec3f,normal:vec3f,physicalIdentity:u32)->vec4f{return wrf_source_incident_at(wrf_find_source_anchor(worldPos,normal,physicalIdentity));}
fn wrf_lookup_source_surface(worldPos:vec3f,normal:vec3f,physicalIdentity:u32)->vec4f{return wrf_source_surface_at(wrf_find_source_anchor(worldPos,normal,physicalIdentity));}
`;}

function wrfFaceSampleHelpersWgsl(occBuf: string, radBuf: string, radIsAtomic = false, sourceArena?:string): string {
  const loadRad = (idxExpr: string): string =>
    radIsAtomic ? `atomicLoad(&${radBuf}[${idxExpr}])` : `${radBuf}[${idxExpr}]`;
  return /* wgsl */ `
fn wrf_is_solid_fast(c: u32, vx: u32, vy: u32, vz: u32) -> bool {
  let mw = ${occBuf}[wrf_mask_word(c, vx >> 2u, vy >> 1u, vz >> 2u)];
  return (mw & (1u << wrf_mask_bit(vx, vy, vz))) != 0u;
}

fn wrf_directional_face(vIdx:u32,occ:u32,outDir:vec3f)->u32 {
 var best=0xffffffffu;var w=0.0;
 for(var f=0u;f<6u;f++){
  if (occ&(1u<<f))==0u{continue;}
  ${sourceArena?`let packedN=${sourceArena}[(vIdx*6u+f)*WRF_ANCHOR_WORDS+3u];let e=vec2f(f32(packedN&4095u),f32((packedN>>12u)&4095u))*(2.0/4095.0)-1.0;let n=deferred_oct_decode(e);`:`let n=wrf_face_normal(f);`}
  let c=dot(n,outDir);
  if c>w{w=c;best=f;}
 }
 return best;
}
fn wrf_face_radiance(vIdx:u32,f:u32)->vec3f{return wrf_unpack_rgb9e5(${loadRad("vIdx*6u+f")});}
`;
}

/**
 * Generates read-only hierarchical 3-cascade DDA functions bound to `occBuf` and optional `radBuf`.
 * Keeps the shader modular so `wrfInjectDirect` (shadow-only), `wrfPropagateBounce`, and `ScreenProbeGi`
 * share the exact same watertight traversal math.
 */
export function wrfDdaHelpersWgsl(
  occBuf: string,
  radBuf: string | null,
  radIsAtomic = false,sourceArena?:string
): string {
  const sampleFaceFn = radBuf !== null
    ? wrfFaceSampleHelpersWgsl(occBuf, radBuf, radIsAtomic,sourceArena) + /* wgsl */ `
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
      ${radBuf !== null ? `if (!shadowOnly) { let vIdx = wrf_voxel_index(c, vi.x, vi.y, vi.z); let f=wrf_directional_face(vIdx,${occBuf}[vIdx],-dir); result.supported=f!=0xffffffffu; if result.supported {result.radiance=wrf_face_radiance(vIdx,f);} }` : ""}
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
@group(0) @binding(1) var<storage, read_write> occ: array<u32>;
@group(0) @binding(2) var<storage, read_write> wrf_surface: array<u32>;
@group(0) @binding(5) var<storage, read_write> total: array<u32>;
${WRF_REGION_WGSL}
@compute @workgroup_size(64)
fn wrf_clear_region(@builtin(global_invocation_id) gid: vec3u) {
  let lo = wrf_region_min();
  let n = wrf_region_max() - lo;
  let i = gid.x;
  if (i >= n.x * n.y * n.z) { return; }
  let xyz = lo + vec3u(i % n.x, (i / n.x) % n.y, i / (n.x * n.y));
  let v = wrf_voxel_index(wrf_params.ctrl.z, xyz.x, xyz.y, xyz.z);
  occ[v] = 0u;

  for (var f = 0u; f < 6u; f++) {
    let j = v * 6u + f;
    for(var k=0u;k<WRF_ANCHOR_WORDS;k++){wrf_surface[j*WRF_ANCHOR_WORDS+k]=0u;}
    for(var k=0u;k<WRF_INCIDENT_WORDS;k++){wrf_surface[WRF_SOURCE_INCIDENT_OFFSET+j*WRF_INCIDENT_WORDS+k]=0u;}
    total[j] = 0u;
  }
}
`;
}

export function wrfVoxelizeWgsl(withWpo = false): string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}
${giCwbvh8RefractTraceCore8InlineWgsl(64, 1, 16, false, withWpo, false, false, 1, false, 0)}
${DEFERRED_OCT_CODEC_WGSL}
${WRF_ANCHOR_CODEC_WGSL}

@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage, read_write> wrf_occ: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> wrf_surface: array<u32>;


${WRF_CASCADE_INFO_WGSL}
${WRF_REGION_WGSL}

fn wrf_stamp_hit(c:u32,face:u32,pHit:vec3f,nOut:vec3f,physical:u32,triangle:u32,alb:u32,em:u32,flags:u32){
 let info=wrf_cascade_info(c);let rel=(pHit+vec3f(0.0001)-info.xyz)/info.w;let vi=vec3i(floor(rel));
 if any(vi<vec3i(0))||any(vi>=vec3i(i32(WRF_DIM_X),i32(WRF_DIM_Y),i32(WRF_DIM_Z))){return;}
 let coord=vec3u(vi);if any(coord<wrf_region_min())||any(coord>=wrf_region_max()){return;}
 let v=wrf_voxel_index(c,coord.x,coord.y,coord.z);let j=(v*6u+face)*WRF_ANCHOR_WORDS;
 // One directed cardinal column owns this face, so first front hit in the cell is unique.
 if wrf_surface[j]!=0u{return;}
 let q=vec3u(round(clamp((pHit-info.xyz)/info.w-vec3f(coord),vec3f(0),vec3f(1))*1023.0));
 wrf_surface[j]=physical;wrf_surface[j+1u]=triangle;wrf_surface[j+2u]=q.x|(q.y<<10u)|(q.z<<20u);
 wrf_surface[j+3u]=wrf_pack_anchor_normal(nOut)|flags;wrf_surface[j+4u]=alb;wrf_surface[j+5u]=em;
 atomicOr(&wrf_occ[v],WRF_SOLID_BIT|(1u<<face));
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
        let aFlags=select(0u,WRF_ANCHOR_RECEIVES,(flags&${GPU_INSTANCE_FLAGS.ReceivesShadow}u)!=0u)|select(0u,WRF_ANCHOR_CONSTANT,(opt.surfaceMeta.w>>24u)==255u)|select(0u,WRF_ANCHOR_UNLIT,unlit);
        // surfaceMeta.x is authored diffuse summary; no conductor F0 leakage into diffuse.
        wrf_stamp_hit(c,face,ro+rd*hitT,n,phys+1u,h.origTriIdx,select(opt.surfaceMeta.x,0u,unlit),opt.surfaceMeta.y,aFlags);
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
@group(0) @binding(5) var<storage,read> wrf_occ:array<u32>;
@group(0) @binding(6) var<storage,read_write> wrf_surface:array<u32>;
@group(0) @binding(7) var<storage,read> wrf_active:array<u32>;

@group(0) @binding(9) var gbuf_identity:texture_2d<u32>;
@group(0) @binding(10) var primary_incident:texture_2d<f32>;
@group(0) @binding(11) var<storage,read> deferred_closure_pool:array<vec4u>;
${WRF_CASCADE_INFO_WGSL}
${WRF_ACTIVE_FACE_WGSL}
${wrfAnchorHelpersWgsl("wrf_surface")}
${SPARSE_CLOSURE_POOL_READ_WGSL}
@compute @workgroup_size(64)
fn wrf_inject_gbuf(@builtin(global_invocation_id) gid:vec3u){
 let packedFace=wrf_active_face(gid.x);if packedFace==0xffffffffu{return;}
 let faceIdx=(packedFace>>3u)*6u+(packedFace&7u);let j=faceIdx*WRF_ANCHOR_WORDS;let ij=WRF_SOURCE_INCIDENT_OFFSET+faceIdx*WRF_INCIDENT_WORDS;
 let physical=wrf_surface[j];if physical==0u{return;}
 // Existing screen texture sample is not allowed to certify unchanged direct in a new frame.
 wrf_surface[ij+2u]&=~WRF_INCIDENT_SCREEN;
 if (wrf_surface[j+3u]&WRF_ANCHOR_UNLIT)!=0u{return;}
 let dims=wrf_params.extra.xy;let pos=wrf_anchor_position(faceIdx);let n=wrf_anchor_normal(faceIdx);
 let cas=wrf_cascade_info((packedFace>>3u)/WRF_CASCADE_VOXELS);let clip=wrf_camera.view_projection_matrix*vec4f(pos,1.0);
 if clip.w<=0.0{return;}let uv=clip.xy/clip.w*vec2f(0.5,-0.5)+0.5;if any(uv<vec2f(0))||any(uv>=vec2f(1)){return;}
 let px=vec2i(uv*vec2f(dims));let z=textureLoad(gbuf_depth,px,0);if z<=0.0||textureLoad(gbuf_identity,px,0).x!=physical{return;}
 let rt2=textureLoad(gbuf_rt2,px,0).xy;if !deferred_is_valid_pixel(rt2.y,wrf_params.extra.z){return;}
 let geom=deferred_unpack_oct8((rt2.y>>8u)&65535u);if dot(n,geom)<0.985{return;}
 let p=deferred_reconstruct_position(vec2u(px),dims,z,wrf_camera.view_projection_matrix_inverse);let delta=p-pos;
 if length(delta)>max(0.002,min(cas.w*0.08,length(pos-wrf_params.cameraWorld.xyz)*0.0015))||abs(dot(delta,n))>wrf_anchor_plane_error(cas.w,length(delta-n*dot(delta,n)),pos){return;}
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
 wrf_surface[j+4u]=pack4x8unorm(vec4f(material.rgb*material.rgb,1.0));
 wrf_surface[j+5u]=wrf_pack_rgb9e5(em);wrf_surface[j+3u]|=WRF_ANCHOR_SCREEN_MATERIAL;
 wrf_surface[ij]=wrf_pack_rgb9e5(max(exp2(picked.rgb)-vec3f(1),vec3f(0)));
 wrf_surface[ij+2u]=(wrf_surface[ij+2u]&WRF_INCIDENT_INDIRECT)|WRF_INCIDENT_DIRECT|WRF_INCIDENT_SCREEN|WRF_INCIDENT_UNKNOWN;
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
@group(0) @binding(2) var<storage, read_write> wrf_surface: array<u32>;
@group(0) @binding(4) var<storage, read> wrf_active: array<u32>;
@group(0) @binding(6) var<storage, read_write> wrf_total: array<u32>;

@group(1) @binding(0) var<uniform> wrf_light_uniform: WrfLightGridUniform;
@group(1) @binding(1) var<storage, read> wrf_lights: array<WrfLightRecord>;
@group(1) @binding(2) var<storage, read> wrf_light_grid_data: array<u32>;
@group(1) @binding(3) var<uniform> wrf_sun_csm: VsmSamplingConstants;
@group(1) @binding(4) var wrf_sun_atlas: texture_depth_2d;
@group(1) @binding(5) var wrf_sun_compare_sampler: sampler_comparison;

${wrfDdaHelpersWgsl("wrf_occ", null)}
${WRF_ACTIVE_FACE_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${wrfAnchorHelpersWgsl("wrf_surface")}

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
    let sh = wrf_trace_dda(pos + normal * normalBias + toLight * dirBias, toLight, 0.0, shadowLen, startCascade, true, true);
    if (sh.hit) {
      return vec3f(0.0);
    }
  }
  return rec.colorRange.xyz * (atten * ndl);
}

@compute @workgroup_size(64)
fn wrf_inject_direct(@builtin(global_invocation_id) gid: vec3u) {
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
  let totalLights = min(wrf_light_uniform.counts.x, arrayLength(&wrf_lights));
  let faceIdx = vIdx * 6u + f;
  let fnrm = wrf_anchor_normal(faceIdx);
  let fpos = wrf_anchor_position(faceIdx);
  let albedo = wrf_anchor_albedo(faceIdx);let emissive=wrf_anchor_emission(faceIdx);
  let ij=WRF_SOURCE_INCIDENT_OFFSET+faceIdx*WRF_INCIDENT_WORDS;let af=wrf_surface[faceIdx*WRF_ANCHOR_WORDS+3u];
  let receives=(af&WRF_ANCHOR_RECEIVES)!=0u;
  let priorMask=wrf_surface[ij+2u];
  if (wrf_params.extra.w&2u)!=0u&&(priorMask&WRF_INCIDENT_SCREEN)!=0u {
    let loDirect=emissive+albedo*wrf_unpack_rgb9e5(wrf_surface[ij]);
    wrf_total[faceIdx]=wrf_pack_rgb9e5(loDirect+albedo*wrf_unpack_rgb9e5(wrf_surface[ij+1u]));return;
  }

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


  var irr = vec3f(0.0);

  if (hasSun) {
    let ndl = dot(fnrm, sunDir);
    if (ndl > 0.0) {
      var csmVis=1.0;if receives {csmVis=wrf_sample_sun_csm(fpos,fnrm,sunDir,s);}
      if (csmVis >= 0.0) {
        irr += sunIrr * (ndl * csmVis);
      } else {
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

  let directIncident=irr*WRF_INV_PI;
  wrf_surface[ij]=wrf_pack_rgb9e5(directIncident);
  wrf_surface[ij+2u]=(priorMask&WRF_INCIDENT_INDIRECT)|WRF_INCIDENT_DIRECT|WRF_INCIDENT_UNKNOWN;
  let loDirect=emissive+albedo*directIncident;
  wrf_total[faceIdx]=wrf_pack_rgb9e5(loDirect+albedo*wrf_unpack_rgb9e5(wrf_surface[ij+1u]));
}
`;
}

/**
 * Pass W4: immutable previous-sweep snapshot, one writer per destination face.
 * Cross-workgroup in-place sampling has no defined global Gauss-Seidel order.
 * Quarter-slice updates preserve destination faces not selected for this sweep.
 */
export function wrfPropagateBounceWgsl(_mode?: "atlas" | "phys-fallback" | boolean): string {
  return /* wgsl */ `
${WRF_COMMON_WGSL}
${DEFERRED_OCT_CODEC_WGSL}

@group(0) @binding(0) var<uniform> wrf_params: WrfParams;
@group(0) @binding(1) var<storage, read> wrf_occ: array<u32>;
@group(0) @binding(2) var<storage, read_write> wrf_surface: array<u32>;
@group(0) @binding(3) var<storage, read> wrf_active: array<u32>;
@group(0) @binding(5) var<storage, read_write> wrf_total: array<u32>;
@group(0) @binding(6) var<storage, read> wrf_previous_total: array<u32>;


${wrfDdaHelpersWgsl("wrf_occ", "wrf_previous_total",false,"wrf_surface")}
${WRF_ACTIVE_FACE_WGSL}
${wrfAnchorHelpersWgsl("wrf_surface")}

@compute @workgroup_size(64)
fn wrf_propagate_bounce(@builtin(global_invocation_id) gid: vec3u) {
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

  let fnrm=wrf_anchor_normal(faceIdx);let fpos=wrf_anchor_position(faceIdx);
  let alb=wrf_anchor_albedo(faceIdx);
  let ij=WRF_SOURCE_INCIDENT_OFFSET+faceIdx*WRF_INCIDENT_WORDS;let oldMask=wrf_surface[ij+2u];
  let loDirect=wrf_anchor_emission(faceIdx)+alb*wrf_unpack_rgb9e5(wrf_surface[ij]);
  let h0=wrf_hash32(vIdx*7u+f*31u+frameSeed);let h1=wrf_hash32(h0^0x9e3779b9u);
  let base=vec2f(f32(h0&65535u),f32(h1&65535u))*(1.0/65536.0);
  var known=0u;var sum=vec3f(0);
  for(var r=0u;r<8u;r++){
    let strat=vec2f((f32(r&1u)+fract(base.x+f32(r)*0.754877666))*0.5,
      (f32(r>>1u)+fract(base.y+f32(r)*0.569840291))*0.25);
    let d=wrf_cosine_dir(fnrm,strat);let hit=wrf_trace_dda(fpos+fnrm*(0.015*s),d,0.0,90.0,c,false,true);
    // A proxy miss is unknown, never a certified environment sample. Retain partial support explicitly.
    if hit.hit&&hit.supported{sum+=hit.radiance;known++;}
  }
  let observed=sum*0.125;
  let prior=wrf_unpack_rgb9e5(wrf_surface[ij+1u]);
  let useHistory=(oldMask&WRF_INCIDENT_INDIRECT)!=0u&&(wrf_params.extra.w&1u)==0u;
  let value=select(observed,mix(prior,observed,alpha),useHistory);
  let support=known>0u;
  wrf_surface[ij+1u]=wrf_pack_rgb9e5(value);
  wrf_surface[ij+2u]=(oldMask&~WRF_INCIDENT_INDIRECT)|select(0u,WRF_INCIDENT_INDIRECT,support||useHistory)|WRF_INCIDENT_UNKNOWN;
  wrf_total[faceIdx]=wrf_pack_rgb9e5(loDirect+alb*value);
}
`;
}

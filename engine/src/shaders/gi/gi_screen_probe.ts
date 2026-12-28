import {giBroadUncertainRiskWgsl} from "./gi_broad_uncertain_risk.js";
import {giCurrentLightingFieldWgsl} from "./gi_current_lighting_field.js";
import {giBroadMediumWgsl} from "./gi_broad_medium.js";
import {GI_SCENE_RAY_WGSL,giCompactFactArenaWgsl} from "./gi_scene_query.js";
import { GI_RECEIVER_CURRENT_BODY_WGSL, GI_RECEIVER_CURRENT_GEOMETRY_WGSL } from "./gi_receiver_current.js";
import { GI_RECEIVER_ATLAS_ADDRESS_WGSL } from "./gi_receiver_atlas.js";
import { giTransportDirtyWgsl } from "./gi_transport_dirty.js";
import {giInlineShadowAlphaReplayWgsl} from "./gi_inline_shadow_alpha.js";
import {GI_CURRENT_FIELD_OUTGOING_TAG,GI_F90_DEFERRED_TAG,GI_SOURCE_EXACT_TAG_WGSL} from "./gi_source_exact_tags.js";
import { GPU_INSTANCE_FLAGS,GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import type { GlobalIlluminationProfile } from "../../render/gi/GlobalIlluminationSettings.js";
import { PACKED_CAMERA_TYPE } from "../packed_camera.js";
import {
  DEFERRED_OCT_CODEC_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL,
} from "../deferred_surface_read.js";
import { GI_SCREEN_TRACE_WGSL } from "./gi_screen_trace.js";
import {
  GI_CWBVH8_MASK_ALPHA_OMM,
  GI_CWBVH8_MASK_OPAQUE,
  GI_CWBVH8_MASK_TRANSPARENT_TINT,
  giCwbvh8RefractTraceInlineWgsl,
  giCwbvh8RefractTraceCore8InlineWgsl,
} from "./gi_cwbvh8.js";
import {
  GI_SURFACE_CACHE_CAPACITY,
  GI_SURFACE_CACHE_D0,
  GI_SURFACE_CACHE_FEEDBACK_WGSL,
  GI_SURFACE_CACHE_GEOMETRY_WORDS,
  GI_SURFACE_CACHE_IDENTITY_WORDS,
  GI_SURFACE_CACHE_LOOKUP_WGSL,
  GI_SURFACE_CACHE_S0,
} from "./gi_surface_cache.js";
import {
  giDynamicBounceMathWgsl,
  giDynamicLocalLightEvalWgsl,
} from "./gi_surface_cache_cwbvh8.js";
import { giWorldEnvironmentWgsl } from "./gi_world_environment.js";
import { GI_WORLD_TRACE_KIND, GI_WORLD_TRACE_WGSL } from "./gi_world_trace.js";

/** G6-P screen probe tile size in internal pixels (16x16 grid, 120x68 at 1080p, no checkerboard holes). */
export const GI_SCREEN_PROBE_TILE = 16;
/** G6-P per-probe hemisphere octahedral atlas resolution (8x8 = 64 directional cells per probe). */
export const GI_SCREEN_PROBE_OCT_SIZE = 8;
export const GI_SCREEN_PROBE_OCT_CELLS = GI_SCREEN_PROBE_OCT_SIZE * GI_SCREEN_PROBE_OCT_SIZE;
export const GI_SCREEN_PROBE_GEOMETRY_BYTES = 32; // positionDepth vec4f + normalValid vec4f
export const GI_SCREEN_PROBE_RAY_SAMPLE_BYTES = 8; // vec2u: f16(r*E_pre, g*E_pre), f16(b*E_pre, encodedHitDist)
export const GI_SCREEN_PROBE_RAY_DIR_BYTES = 4; // u32: low 6b octCell, bit6 valid, hi 16b f16(startT)
export const GI_SCREEN_PROBE_QUEUE_ITEM_BYTES = 32; // pos/origin vec3f + rayIndex u32, dir/normal vec3f + flags u32
export const GI_SCREEN_PROBE_CWBVH_HIT_BYTES = 32; // meta vec4u (kind|matSlot, octN, hitT, dynSunVis) + surf vec4u
export const GI_SCREEN_PROBE_PARAMS_BYTES = 208 + 8 * 2 * 16; // prior params + eight optical AABB pairs
export const GI_PIXEL_DENOISE_PARAMS_BYTES = 144; // dims, pixelGrid, flags, prevGrid, mat4x4f, exposureScale vec4f

/** Packed u32 word count for per-cell octahedral auxiliary state:
 * bits 0..15: 2x8-bit snorm octahedral mean escaping sky direction,
 * bits 16..23: u8 directional sky visibility V_oct_sky,
 * bits 24..31: u8 ray-integrated near-field occlusion (1 - V_probe_<0.35; 0-init defaults to unoccluded 1.0).
 * 4 B/cell -> 0 extra VRAM for exact per-ray nearVis without 45 deg hitDist averaging bias. */
export function giScreenProbeOctSkyWords(probeCount: number, octSize: 4 | 8): number {
  return Math.max(1, probeCount) * (octSize * octSize);
}

/** Zero-V5-decode Split Unified MRT RT2 + Depth receiver reader (Wave 3: replaces gi_view_receiver.ts). */
const GI_VIEW_GBUF_READER_WGSL = /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}

struct GiViewReceiver {
  positionDepth: vec4f,
  normalPlane: vec4f,
  key: vec2u,
  pixel: vec2u,
}

${PACKED_CAMERA_TYPE.wgsl_declaration}
@group(0) @binding(0) var<uniform> gi_view_camera: CommandEncoder;
@group(0) @binding(1) var gi_view_gbuf_rt2: texture_2d<u32>;
@group(0) @binding(2) var gi_view_depth: texture_depth_2d;
@group(0) @binding(3) var gi_view_instance_id: texture_2d<u32>;
@group(0) @binding(4) var<uniform> gi_view_gbuf_ctrl: vec4u; // x=gbufFrameIndex, y=hasGbufRt2, z=0, w=0
@group(0) @binding(5) var<storage, read> gi_view_phys_dynamic_mask: array<u32>;

fn gi_view_is_dynamic_instance(rawId: u32) -> bool {
  if rawId == 0u || rawId >= 0xff000000u {
    return false;
  }
  let physSlot = rawId - 1u;
  let word = physSlot >> 5u;
  return word < arrayLength(&gi_view_phys_dynamic_mask) &&
    (gi_view_phys_dynamic_mask[word] & (1u << (physSlot & 31u))) != 0u;
}

fn gi_view_finite3(v: vec3f) -> bool {
  return all(v == v) && all(abs(v) < vec3f(1e20));
}

fn gi_view_fast_key(pixel: vec2u) -> vec2u {
  let id = textureLoad(gi_view_instance_id, vec2i(pixel), 0).x;
  if (gi_view_gbuf_ctrl.y != 0u) {
    let rt2 = textureLoad(gi_view_gbuf_rt2, vec2i(pixel), 0).xy;
    if (deferred_is_valid_pixel(rt2.y, gi_view_gbuf_ctrl.x)) {
      return vec2u(id, (rt2.y >> 8u) & 0xffffu);
    }
  }
  return vec2u(id, 0xffffffffu);
}

fn gi_view_depth_normal_fallback(pixel: vec2u, extent: vec2u, centerPos: vec3f, centerDepth: f32) -> vec3f {
  let maxP = vec2i(extent) - vec2i(1);
  let ip = vec2i(pixel);
  let pL = vec2u(clamp(ip + vec2i(-1, 0), vec2i(0), maxP));
  let pR = vec2u(clamp(ip + vec2i(1, 0), vec2i(0), maxP));
  let pU = vec2u(clamp(ip + vec2i(0, -1), vec2i(0), maxP));
  let pD = vec2u(clamp(ip + vec2i(0, 1), vec2i(0), maxP));
  let dL = textureLoad(gi_view_depth, vec2i(pL), 0);
  let dR = textureLoad(gi_view_depth, vec2i(pR), 0);
  let dU = textureLoad(gi_view_depth, vec2i(pU), 0);
  let dD = textureLoad(gi_view_depth, vec2i(pD), 0);
  let useR = (dR > 0.0) && (!(dL > 0.0) || abs(dR - centerDepth) < abs(dL - centerDepth));
  let useD = (dD > 0.0) && (!(dU > 0.0) || abs(dD - centerDepth) < abs(dU - centerDepth));
  let invVp = gi_view_camera.view_projection_matrix_inverse;
  var dx = vec3f(0.0);
  if (useR && dR > 0.0) {
    dx = deferred_reconstruct_position(pR, extent, dR, invVp) - centerPos;
  } else if (dL > 0.0) {
    dx = centerPos - deferred_reconstruct_position(pL, extent, dL, invVp);
  }
  var dy = vec3f(0.0);
  if (useD && dD > 0.0) {
    dy = deferred_reconstruct_position(pD, extent, dD, invVp) - centerPos;
  } else if (dU > 0.0) {
    dy = centerPos - deferred_reconstruct_position(pU, extent, dU, invVp);
  }
  let nRaw = cross(dy, dx);
  let len2 = dot(nRaw, nRaw);
  if (len2 > 1.0e-12) {
    return nRaw * inverseSqrt(len2);
  }
  let toCam = gi_view_camera.view_matrix_inverse[3].xyz - centerPos;
  let camLen2 = dot(toCam, toCam);
  return select(vec3f(0.0, 1.0, 0.0), toCam * inverseSqrt(camLen2), camLen2 > 1.0e-12);
}

fn gi_view_fast_norm_key(pixel: vec2u) -> u32 {
  if (gi_view_gbuf_ctrl.y != 0u) {
    let rt2 = textureLoad(gi_view_gbuf_rt2, vec2i(pixel), 0).xy;
    if (deferred_is_valid_pixel(rt2.y, gi_view_gbuf_ctrl.x)) {
      return (rt2.y >> 8u) & 0xffffu;
    }
  }
  return 0xffffffffu;
}

fn gi_view_read_winner_known_norm(pixel: vec2u, knownNormKey: u32) -> GiViewReceiver {
  var invalid: GiViewReceiver;
  let extent = textureDimensions(gi_view_depth);
  if any(pixel >= extent) {
    return invalid;
  }
  let depth = textureLoad(gi_view_depth, vec2i(pixel), 0);
  if !(depth > 0.0 && depth <= 1.0) {
    return invalid;
  }
  let instId = textureLoad(gi_view_instance_id, vec2i(pixel), 0).x;
  let position = deferred_reconstruct_position(pixel, extent, depth, gi_view_camera.view_projection_matrix_inverse);
  let viewDepth = -(gi_view_camera.view_matrix * vec4f(position, 1.0)).z;
  if !gi_view_finite3(position) || !(viewDepth > 0.0 && viewDepth < 1.0e12) {
    return invalid;
  }
  var geomN = vec3f(0.0);
  var keyNorm = knownNormKey;
  if (keyNorm != 0xffffffffu) {
    geomN = deferred_unpack_oct8(keyNorm);
  } else {
    geomN = gi_view_depth_normal_fallback(pixel, extent, position, depth);
  }
  let toCam = gi_view_camera.view_matrix_inverse[3].xyz - position;
  let toCamLen2 = dot(toCam, toCam);
  // Prevent 8-bit oct quantization (+-0.4 deg) from flipping ultra-grazing (0.5..2 deg) front-facing
  // walls/boxes inside-out while still flipping genuinely back-facing (> 2.3 deg) double-sided sheets.
  let n = select(geomN, -geomN, toCamLen2 > 1e-8 && dot(geomN, toCam) < -0.04 * sqrt(toCamLen2));
  let plane = vec4f(n, -dot(n, position));
  return GiViewReceiver(vec4f(position, viewDepth), plane, vec2u(instId, keyNorm), pixel);
}

fn gi_view_read_winner(pixel: vec2u) -> GiViewReceiver {
  var invalid: GiViewReceiver;
  let extent = textureDimensions(gi_view_depth);
  if any(pixel >= extent) {
    return invalid;
  }
  let depth = textureLoad(gi_view_depth, vec2i(pixel), 0);
  if !(depth > 0.0 && depth <= 1.0) {
    return invalid;
  }
  let instId = textureLoad(gi_view_instance_id, vec2i(pixel), 0).x;
  let position = deferred_reconstruct_position(pixel, extent, depth, gi_view_camera.view_projection_matrix_inverse);
  let viewDepth = -(gi_view_camera.view_matrix * vec4f(position, 1.0)).z;
  if !gi_view_finite3(position) || !(viewDepth > 0.0 && viewDepth < 1.0e12) {
    return invalid;
  }
  var geomN = vec3f(0.0);
  var keyNorm = 0xffffffffu;
  if (gi_view_gbuf_ctrl.y != 0u) {
    let rt2 = textureLoad(gi_view_gbuf_rt2, vec2i(pixel), 0).xy;
    if (deferred_is_valid_pixel(rt2.y, gi_view_gbuf_ctrl.x)) {
      keyNorm = (rt2.y >> 8u) & 0xffffu;
      geomN = deferred_unpack_oct8(keyNorm);
    }
  }
  if (dot(geomN, geomN) < 0.5) {
    geomN = gi_view_depth_normal_fallback(pixel, extent, position, depth);
  }
  let toCam = gi_view_camera.view_matrix_inverse[3].xyz - position;
  let toCamLen2 = dot(toCam, toCam);
  let n = select(geomN, -geomN, toCamLen2 > 1e-8 && dot(geomN, toCam) < -0.04 * sqrt(toCamLen2));
  let plane = vec4f(n, -dot(n, position));
  return GiViewReceiver(vec4f(position, viewDepth), plane, vec2u(instId, keyNorm), pixel);
}
`;

/** Encoded hitDist thresholds in raySamples & octHistory.a (f16-exact). */
export const GI_OCT_DIST_UNKNOWN = -1.0;
export const GI_OCT_DIST_MAX_HIT = 2048.0;
export const GI_OCT_DIST_SKY_THRESHOLD = 4096.0;
export const GI_OCT_DIST_SKY_VALUE = 8192.0;

export interface GiScreenProbeGrid {
  readonly width: number;
  readonly height: number;
  readonly count: number;
}

export function giScreenProbeGrid(internalWidth: number, internalHeight: number): GiScreenProbeGrid {
  const width = Math.max(1, Math.ceil(internalWidth / GI_SCREEN_PROBE_TILE));
  const height = Math.max(1, Math.ceil(internalHeight / GI_SCREEN_PROBE_TILE));
  return { width, height, count: width * height };
}

/** Fixed finest receiver lattice. Work selection is geometric and local, not
 * a discontinuous viewport-area threshold. Qualified 4x4 interior tiles reuse
 * one history receiver; actual edges and unavailable coarse data resolve fine. */
export function giPixelDenoiseDiv(
  _profile: GlobalIlluminationProfile,
  _internalWidth?: number,
  _internalHeight?: number
): number {
  return 2;
}

export function giPixelDenoiseGrid(
  internalWidth: number,
  internalHeight: number,
  profile: GlobalIlluminationProfile
): GiScreenProbeGrid {
  const div = giPixelDenoiseDiv(profile, internalWidth, internalHeight);
  const width = Math.max(1, Math.ceil(internalWidth / div));
  const height = Math.max(1, Math.ceil(internalHeight / div));
  return { width, height, count: width * height };
}

/** Structured octahedral rays per probe per frame: 8 (perf, paired with G6-W WRC & 3x3 reuse) / 32 (quality). */
export function giScreenProbeRaysPerProbe(profile: GlobalIlluminationProfile): number {
  return profile === "quality" ? 32 : 8;
}

/** M3: unified 8x8 hemisphere octahedral atlas (64 cells, 22.5 deg angular resolution) across both
 * performance (8 spp) and quality (32 spp) profiles: eliminates 45 deg angular aliasing across ribs,
 * 5 cm shelves, and narrow slits, cuts flat-wall probe mottling ~3-4x, and gives 4x sharper octFiltered
 * reflections for glossy/clearcoat surfaces and M4 rough fallback. */
export function giScreenProbeOctSize(_profile: GlobalIlluminationProfile): 4 | 8 {
  return 8;
}

/** Number of probes packed into one 64-thread workgroup for octahedral temporal/spatial passes. */
export function giScreenProbeOctProbesPerWg(octSize: 4 | 8): 1 | 4 {
  return octSize === 4 ? 4 : 1;
}

/** Active rays traced per frame (all probes active every frame; no checkerboard holes). */
export function giScreenProbeRayBudget(
  internalWidth: number,
  internalHeight: number,
  profile: GlobalIlluminationProfile
): number {
  const grid = giScreenProbeGrid(internalWidth, internalHeight);
  return grid.count * giScreenProbeRaysPerProbe(profile);
}

/** Pure CPU mirror of `gi_probe_oct_encode` / `native_gi_oct_decode` (full-sphere normal encoding). */
export function giScreenProbeOctEncode(n: readonly [number, number, number]): readonly [number, number] {
  const sum = Math.abs(n[0]) + Math.abs(n[1]) + Math.abs(n[2]);
  if (sum <= 1e-8) return [0, 0];
  let x = n[0] / sum;
  let y = n[1] / sum;
  if (n[2] < 0) {
    const ox = (1 - Math.abs(y)) * (x >= 0 ? 1 : -1);
    const oy = (1 - Math.abs(x)) * (y >= 0 ? 1 : -1);
    x = ox;
    y = oy;
  }
  return [x, y];
}

export function giScreenProbeOctDecode(e: readonly [number, number]): readonly [number, number, number] {
  let x = e[0];
  let y = e[1];
  const z = 1 - Math.abs(x) - Math.abs(y);
  if (z < 0) {
    const ox = (1 - Math.abs(y)) * (x >= 0 ? 1 : -1);
    const oy = (1 - Math.abs(x)) * (y >= 0 ? 1 : -1);
    x = ox;
    y = oy;
  }
  const len = Math.hypot(x, y, z);
  return len > 1e-8 ? [x / len, y / len, z / len] : [0, 1, 0];
}

/** Pure CPU mirror of `gi_hemi_oct_encode` / `gi_hemi_oct_decode` ([-1, 1]^2 <-> upper hemisphere z >= 0). */
export function giScreenProbeHemiOctEncode(v: readonly [number, number, number]): readonly [number, number] {
  const vz = Math.max(v[2], 0);
  const sum = Math.max(Math.abs(v[0]) + Math.abs(v[1]) + vz, 1e-7);
  const px = v[0] / sum;
  const py = v[1] / sum;
  return [px + py, px - py];
}

export function giScreenProbeHemiOctDecode(e: readonly [number, number]): readonly [number, number, number] {
  const tx = (e[0] + e[1]) * 0.5;
  const ty = (e[0] - e[1]) * 0.5;
  const z = Math.max(1 - Math.abs(tx) - Math.abs(ty), 0);
  const len = Math.hypot(tx, ty, z);
  return len > 1e-8 ? [tx / len, ty / len, z / len] : [0, 0, 1];
}

/** Exact solid angle Jacobian dOmega for a hemisphere octahedral cell at center `e in [-1, 1]^2`. */
export function giScreenProbeHemiOctCellSolidAngle(e: readonly [number, number], octSize = GI_SCREEN_PROBE_OCT_SIZE): number {
  const tx = (e[0] + e[1]) * 0.5;
  const ty = (e[0] - e[1]) * 0.5;
  const z = Math.max(1 - Math.abs(tx) - Math.abs(ty), 0);
  const vLen = Math.hypot(tx, ty, z);
  const cellStep = 2 / octSize;
  const cellArea = cellStep * cellStep;
  return (0.5 * cellArea) / Math.max(vLen * vLen * vLen, 1e-6);
}

/** Exact solid angle and vector moment of one spherical oct bin. Split
 * the square by the two octahedral fold lines, so each edge is the radial
 * projection of one planar line (a great-circle arc). Integrate the spherical
 * polygons by solid-angle triangle formula and vector boundary integral. */
export function giScreenProbeHemiOctCellMoments(x:number,y:number,size:4|8):readonly [number,number,number,number] {
  type P=readonly [number,number];
  type V=readonly [number,number,number];
  const loX=2*x/size-1,hiX=2*(x+1)/size-1,loY=2*y/size-1,hiY=2*(y+1)/size-1;
  const square:P[]=[[loX,loY],[hiX,loY],[hiX,hiY],[loX,hiY]];
  const dot=(a:V,b:V)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
  const cross=(a:V,b:V):V=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
  const clip=(poly:readonly P[],f:(p:P)=>number):P[]=>{
    const out:P[]=[];
    for(let i=0;i<poly.length;i++){
      const a=poly[i]!,b=poly[(i+1)%poly.length]!,fa=f(a),fb=f(b);
      if(fa>=0)out.push(a);
      if((fa<0&&fb>0)||(fa>0&&fb<0)){
        const t=fa/(fa-fb);out.push([a[0]+t*(b[0]-a[0]),a[1]+t*(b[1]-a[1])]);
      }
    }
    return out;
  };
  let mx=0,my=0,mz=0,omega=0;
  // Fold boundaries are shared zero-measure edges, never duplicate area.
  for(const sx of [-1,1])for(const sy of [-1,1]){
    const poly=clip(clip(square,p=>sx*(p[0]+p[1])),p=>sy*(p[0]-p[1]));
    if(poly.length<3)continue;
    const v=poly.map(giScreenProbeHemiOctDecode),a=v[0]!;
    let solid=0;
    for(let i=1;i+1<v.length;i++){
      const b=v[i]!,c=v[i+1]!;
      solid+=2*Math.atan2(dot(a,cross(b,c)),1+dot(a,b)+dot(b,c)+dot(c,a));
    }
    if(Math.abs(solid)<1e-14)continue;
    const sign=Math.sign(solid);
    omega+=Math.abs(solid);
    for(let i=0;i<v.length;i++){
      const u=v[i]!,w=v[(i+1)%v.length]!,c=cross(u,w),l=Math.hypot(...c);
      if(l<1e-14)continue;
      const f=sign*.5*Math.atan2(l,dot(u,w))/l;
      mx+=f*c[0];my+=f*c[1];mz+=f*c[2];
    }
  }
  return [mx,my,mz,omega];
}
const octMomentWgslBySize=new Map<number,string>();
function giOctCellMomentsWgsl(size:4|8):string {
  const prior=octMomentWgslBySize.get(size);if(prior!==undefined)return prior;
  const rows:string[]=[];
  for(let y=0;y<size;y++)for(let x=0;x<size;x++){
    const m=giScreenProbeHemiOctCellMoments(x,y,size);
    rows.push("vec4f("+m.map(v=>v.toFixed(9)).join(", ")+")");
  }
  const code="const GI_OCT_CELL_MOMENTS = array<vec4f, "+(size*size)+">("+rows.join(",\n")+");";
  octMomentWgslBySize.set(size,code);return code;
}
function sharedStructsWgsl(octSize: 4 | 8 = GI_SCREEN_PROBE_OCT_SIZE): string {
  const cellArea = (2.0 / octSize) * (2.0 / octSize);
  return /* wgsl */ `
struct GiScreenProbeParams {
  dims: vec4u,      // x=internalW, y=internalH, z=gridW, w=gridH
  cfg: vec4u,       // x=tileSize, y=spp, z=frameIndex, w=maxMip
  flags: vec4u,     // x=resetHistory, y=lightingResponse, z=hasNoiseTables, w=maxHistory
  prevDims: vec4u,  // x=prevGridW, y=prevGridH, z=lit history valid, w=probe mode/revert bitmask
  prevViewProjection: mat4x4f,
  prevLitViewProjection: mat4x4f,
  exposureScale: vec4f, // x=curPreExposure, y=prevPreExposure, z=0, w=0 (GPU-driven camera pre-exposure)
  opticalBounds:array<vec4f,16>, // current actual refractive boxes, conservatively merged tail
}

struct GiScreenProbeGeometry {
  positionDepth: vec4f, // xyz=worldPos, w=linearViewDepth
  normalValid: vec4f,   // xyz=geometricNormal, w=1.0 if valid else 0.0
}

struct GiScreenProbeQueueItem {
  point: vec3f,         // worldOrigin (miss) or hitWorldPos (screen hit)
  rayIndex: u32,
  vector: vec3f,        // rayDir (miss) or hitNormal (screen hit)
  flags: u32,           // miss raw/final/steps/selfAdvance bytes, or exact bitcast<u32>(hitDist) for screen hit
}

// USGRF Pillar 2: camera pre-exposure scale replaces fixed 1024x multiplier (recovers 65504/E_pre outdoor headroom
// and eliminates f16 subnormal banding in dim interiors; temporal history rescales by curScale / prevScale).
fn gi_probe_scale_cur(expVec: vec4f) -> f32 {
  return clamp(select(1.0, expVec.x, expVec.x > 0.0), 1.0e-4, 1.0e4);
}

fn gi_probe_scale_prev(expVec: vec4f) -> f32 {
  let cur = gi_probe_scale_cur(expVec);
  return clamp(select(cur, expVec.y, expVec.y > 0.0), 1.0e-4, 1.0e4);
}

const GI_OCT_SIZE: u32 = ${octSize}u;
const GI_OCT_CELLS: u32 = ${octSize * octSize}u;
const GI_OCT_SKY_WORDS_PER_PROBE: u32 = ${octSize * octSize}u;
const GI_OCT_CELL_AREA: f32 = ${cellArea};
const GI_OCT_DIST_UNKNOWN: f32 = ${GI_OCT_DIST_UNKNOWN};
const GI_OCT_DIST_MAX_HIT: f32 = ${GI_OCT_DIST_MAX_HIT};
const GI_OCT_DIST_SKY_THRESHOLD: f32 = ${GI_OCT_DIST_SKY_THRESHOLD};
const GI_OCT_DIST_SKY_VALUE: f32 = ${GI_OCT_DIST_SKY_VALUE};

fn gi_probe_oct_encode(n: vec3f) -> vec2f {
  let denom = abs(n.x) + abs(n.y) + abs(n.z);
  if denom <= 1e-7 { return vec2f(0.0); }
  var e = n.xy / denom;
  if n.z < 0.0 {
    let s = select(vec2f(-1.0), vec2f(1.0), e >= vec2f(0.0));
    e = (1.0 - abs(e.yx)) * s;
  }
  return e;
}

fn gi_probe_oct_decode(e: vec2f) -> vec3f {
  var v = vec3f(e.xy, 1.0 - abs(e.x) - abs(e.y));
  if v.z < 0.0 {
    let s = select(vec2f(-1.0), vec2f(1.0), v.xy >= vec2f(0.0));
    v = vec3f((1.0 - abs(v.yx)) * s, v.z);
  }
  return normalize(v);
}

fn gi_probe_dir_bin64(dir: vec3f) -> u32 {
  let oct = gi_probe_oct_encode(dir) * 0.5 + vec2f(0.5);
  let bx = min(u32(clamp(oct.x, 0.0, 0.9999) * 8.0), 7u);
  let by = min(u32(clamp(oct.y, 0.0, 0.9999) * 8.0), 7u);
  return by * 8u + bx;
}

// Branchless orthonormal tangent basis (Duff et al. 2017) for hemisphere octahedral mapping.
fn gi_probe_basis(n: vec3f) -> mat3x3f {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bit = vec3f(b, s + n.y * n.y * a, -n.y);
  return mat3x3f(t, bit, n);
}

// Bijection between [-1, 1]^2 and upper hemisphere local unit vectors (z >= 0).
fn gi_hemi_oct_encode(v: vec3f) -> vec2f {
  let vz = max(v.z, 0.0);
  let p = v.xy / max(abs(v.x) + abs(v.y) + vz, 1e-7);
  return vec2f(p.x + p.y, p.x - p.y);
}

fn gi_hemi_oct_decode(e: vec2f) -> vec3f {
  let t = vec2f(e.x + e.y, e.x - e.y) * 0.5;
  let z = max(1.0 - abs(t.x) - abs(t.y), 0.0);
  return normalize(vec3f(t.x, t.y, z));
}

// Exact differential solid angle dOmega = 0.5 * dEx * dEy / |v|^3 for hemisphere octahedral cell.
fn gi_hemi_oct_cell_solid_angle(e: vec2f) -> f32 {
  let t = vec2f(e.x + e.y, e.x - e.y) * 0.5;
  let z = max(1.0 - abs(t.x) - abs(t.y), 0.0);
  let vLen = length(vec3f(t.x, t.y, z));
  return (0.5 * GI_OCT_CELL_AREA) / max(vLen * vLen * vLen, 1e-6);
}

${giOctCellMomentsWgsl(octSize)}

fn gi_probe_mix32(v: u32) -> u32 {
  var x = v;
  x = x ^ (x >> 16u);
  x = x * 0x7feb352du;
  x = x ^ (x >> 15u);
  x = x * 0x846ca68bu;
  x = x ^ (x >> 16u);
  return x;
}

// Positive full-solid-angle balanced quartet. Every lane marginal is
// uniform in (z, azimuth). Constant radiance integrates DC and first moment
// exactly in every draw; paired rotations occupy distinct oct quadrants.
// Weight and proposal spread are from prior actual observations, before
// any new ray value. candidate frame and actual count are separate.
struct GiBalancedMomentReceipt { r:vec4f,g:vec4f,b:vec4f,identity:vec4u,blend:vec4u }
fn gi_balance_prior_beta(meanO:vec3f,varO:vec3f,meanC:vec3f,varC:vec3f)->vec2f{
 let vO=select(vec3f(0.0),sqrt(varO)/max(meanO,vec3f(1e-20)),meanO>vec3f(0.0));
 let vC=select(vec3f(0.0),sqrt(varC)/max(meanC,vec3f(1e-20)),meanC>vec3f(0.0));
 let q=max(vO,vC);let cv=max(q.x,max(q.y,q.z));
 return vec2f(min(1.0,0.03/max(cv,0.03)),cv);
}
fn gi_balanced_direction(probe:u32,frame:u32,lane:u32)->vec3f{
 let seed=gi_probe_mix32(probe^gi_probe_mix32(frame+0x6b129f41u));
 let u=(f32(gi_probe_mix32(seed^0x5492d51du)&0x7fffffu)+0.5)*(1.0/8388608.0);
 let phi=(f32(gi_probe_mix32(seed^0x9e3779b9u)&0x7fffffu)+0.5)*(6.28318530718/8388608.0);
 let xy=vec2f(cos(phi),sin(phi));
 let z=select(u,1.0-u,lane>=2u);let r=sqrt(max(1.0-z*z,0.0));
 let az=select(xy,vec2f(-xy.y,xy.x),lane>=2u)*select(1.0,-1.0,(lane&1u)!=0u);
 return vec3f(az*r,z);
}
// One independent cosine-hemisphere observation replaces an existing ray.
fn gi_probe_brick_direction(probe:u32,frame:u32)->vec3f{
 let seed=gi_probe_mix32(probe^gi_probe_mix32(frame+0x08c4d539u));
 let u=(f32(gi_probe_mix32(seed^0xaf13cc09u)&0x7fffffu)+.5)*(1.0/8388608.0);
 let phi=(f32(gi_probe_mix32(seed^0x2fd10e57u)&0x7fffffu)+.5)*(6.28318530718/8388608.0);
 let z=sqrt(u);let r=sqrt(1.0-u);
 return vec3f(cos(phi)*r,sin(phi)*r,z);
}
fn gi_probe_pack_ray_sample(radLinear: vec3f, encodedDist: f32, scale: f32) -> vec2u {
  let clean = select(vec3f(0.0), max(radLinear, vec3f(0.0)), all(radLinear == radLinear) && all(abs(radLinear) <= vec3f(3.402823e38)));
  let scaled = clamp(clean * scale, vec3f(0.0), vec3f(65000.0));
  return vec2u(
    pack2x16float(scaled.rg),
    pack2x16float(vec2f(scaled.b, encodedDist))
  );
}

fn gi_probe_pack_unknown_sample() -> vec2u {
  return vec2u(0u, pack2x16float(vec2f(0.0, GI_OCT_DIST_UNKNOWN)));
}

fn gi_probe_pack_sh0(sh_r: vec4f, sh_g: vec4f) -> vec4u {
  let r = clamp(sh_r, vec4f(-65000.0), vec4f(65000.0));
  let g = clamp(sh_g, vec4f(-65000.0), vec4f(65000.0));
  return vec4u(
    pack2x16float(r.xy),
    pack2x16float(r.zw),
    pack2x16float(g.xy),
    pack2x16float(g.zw)
  );
}

fn gi_probe_pack_sh1(sh_b: vec4f, skyVis: f32, confidence: f32, reactivity: f32, historyNorm: f32) -> vec4u {
  let b = clamp(sh_b, vec4f(-65000.0), vec4f(65000.0));
  return vec4u(
    pack2x16float(b.xy),
    pack2x16float(b.zw),
    pack2x16float(vec2f(clamp(skyVis, 0.0, 1.0), clamp(confidence, 0.0, 1.0))),
    pack2x16float(vec2f(clamp(reactivity, 0.0, 1.0), clamp(historyNorm, 0.0, 1.0)))
  );
}
`;
}

const SHARED_STRUCTS_WGSL = sharedStructsWgsl(GI_SCREEN_PROBE_OCT_SIZE);

/** Pass 1: Probe Placement (scope 241).
 * Picks one valid winner pixel per 16x16 tile with R2 interior jitter + coplanar majority vote
 * near depth silhouettes or 90-degree normal creases, writing immutable geometry & metadata. */
export function giScreenProbePlaceWgsl(): string {
  return /* wgsl */ `
${GI_VIEW_GBUF_READER_WGSL}
${SHARED_STRUCTS_WGSL}

@group(1) @binding(0) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(1) @binding(1) var<storage, read_write> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(1) @binding(2) var gi_probe_meta_out: texture_storage_2d<rgba16float, write>;
@group(1) @binding(3) var<storage, read_write> gi_probe_counters: array<u32>;

fn gi_probe_dominant_axis(n: vec3f) -> u32 {
  let a = abs(n);
  if a.x >= a.y && a.x >= a.z {
    return select(1u, 0u, n.x >= 0.0);
  }
  if a.y >= a.z {
    return select(3u, 2u, n.y >= 0.0);
  }
  return select(5u, 4u, n.z >= 0.0);
}

fn gi_probe_neighbor_coplanar(px: vec2u, center: GiViewReceiver, cN: vec3f) -> bool {
  let r = gi_view_read_winner(px);
  if !(r.positionDepth.w > 0.0) {
    return false;
  }
  let cD = center.positionDepth.w;
  let relD = abs(r.positionDepth.w - cD) / max(cD, 0.1);
  let rN = normalize(r.normalPlane.xyz);
  let planeDist = abs(dot(r.positionDepth.xyz - center.positionDepth.xyz, cN));
  return relD <= 0.08 && dot(rN, cN) >= 0.90 && planeDist <= max(0.04, cD * 0.02);
}

fn gi_probe_quad_offset(k: u32, span: i32) -> vec2i {
  let sx = select(span, -span, (k & 1u) == 0u);
  let sy = select(span, -span, (k & 2u) == 0u);
  return vec2i(sx, sy);
}

fn gi_probe_sample_offset(k: u32, q1: u32, q2: u32, q3: u32) -> vec2u {
  // 0:(q2,q2), 1:(q1,q2), 2:(q3,q2), 3:(q2,q1), 4:(q2,q3), 5:(q1,q1), 6:(q3,q1), 7:(q1,q3), 8:(q3,q3)
  let x = select(
    select(q2, q3, k == 2u || k == 6u || k == 8u),
    q1,
    k == 1u || k == 5u || k == 7u
  );
  let y = select(
    select(q2, q3, k == 4u || k == 7u || k == 8u),
    q1,
    k == 3u || k == 5u || k == 6u
  );
  return vec2u(x, y);
}

// Wide-span tile interior coplanarity check: verifies all 4 quadrant centers (4,4)..(12,12)
// agree in 3D plane & normal with tile center (8,8), preventing split tiles from short-circuiting.
fn gi_probe_surface_smooth(px: vec2u, ext: vec2u, center: GiViewReceiver) -> bool {
  let c = textureLoad(gi_view_depth, vec2i(px), 0);
  if !(c > 0.0 && c <= 1.0) {
    return false;
  }
  let cN = normalize(center.normalPlane.xyz);
  let ip = vec2i(px);
  let maxP = vec2i(ext) - vec2i(1);
  let span = 4;
  for (var k = 0u; k < 4u; k++) {
    let np = vec2u(clamp(ip + gi_probe_quad_offset(k, span), vec2i(0), maxP));
    if !gi_probe_neighbor_coplanar(np, center, cN) {
      return false;
    }
  }
  return true;
}

@compute @workgroup_size(8, 8)
fn gi_screen_probe_place(@builtin(global_invocation_id) id: vec3u) {
  if id.x < 8u && id.y < 8u {
    let clid = id.y * 8u + id.x;
    if clid < 4u {
      gi_probe_counters[clid] = 0u;
    }
    gi_probe_counters[4u + clid] = 0u;
  }
  let grid = gi_probe_params.dims.zw;
  if any(id.xy >= grid) {
    return;
  }
  let ext = gi_probe_params.dims.xy;
  let tileSize = gi_probe_params.cfg.x;
  let probeIdx = id.y * grid.x + id.x;

  let tileBase = id.xy * tileSize;
  let frame = gi_probe_params.cfg.z;
  // Deterministic tile-center anchor (zero frame-dependent R2 jumping during motion so split
  // edge/corner tiles never ping-pong between bright and dark surfaces on consecutive frames).
  let halfTile = tileSize / 2u;
  let primary = min(tileBase + vec2u(halfTile), ext - vec2u(1u));
  var receiver = gi_view_read_winner(primary);

  if !(receiver.positionDepth.w > 0.0 && gi_probe_surface_smooth(primary, ext, receiver)) && tileSize >= 8u {
    let q1 = tileSize / 4u;
    let q2 = halfTile;
    let q3 = tileSize - q1;
    // M3 single-pass 3x3 candidate cache: reads the 9 tile pixels ONCE (9 loads instead of 171 across
    // majority + dual-plane + canopy loops), keeping bit-identical dual-plane checkerboard placement.
    var cPosD: array<vec4f, 9>;
    var cNorm: array<vec3f, 9>;
    var cPx: array<vec2u, 9>;
    var validCnt = 0u;
    for (var i = 0u; i < 9u; i++) {
      let candI = min(tileBase + gi_probe_sample_offset(i, q1, q2, q3), ext - vec2u(1u));
      let ri = gi_view_read_winner(candI);
      cPosD[i] = ri.positionDepth;
      cNorm[i] = select(vec3f(0.0, 1.0, 0.0), normalize(ri.normalPlane.xyz), ri.positionDepth.w > 0.0);
      cPx[i] = ri.pixel;
      if ri.positionDepth.w > 0.0 {
        validCnt += 1u;
      }
    }
    var bestSupport = 0u;
    var bestDepth = 1e30;
    var bestAxis = 7u;
    var bestIdx = 0u;
    var bestNorm = vec3f(0.0, 1.0, 0.0);
    for (var i = 0u; i < 9u; i++) {
      let di = cPosD[i].w;
      if !(di > 0.0) {
        continue;
      }
      let pi = cPosD[i].xyz;
      let ni = cNorm[i];
      let maxPlane = max(0.05, di * 0.02);
      var support = 0u;
      for (var j = 0u; j < 9u; j++) {
        let dj = cPosD[j].w;
        if !(dj > 0.0) {
          continue;
        }
        let relD = abs(dj - di) / max(di, 0.1);
        let planeDist = abs(dot(cPosD[j].xyz - pi, ni));
        if relD <= 0.08 && dot(cNorm[j], ni) >= 0.88 && planeDist <= maxPlane {
          support += 1u;
        }
      }
      let ax = gi_probe_dominant_axis(ni);
      let depthGap = abs(di - bestDepth) > 0.02 * min(di, bestDepth);
      let tieWin = select(ax < bestAxis, di < bestDepth, depthGap);
      if support > bestSupport || (support == bestSupport && tieWin) {
        bestSupport = support;
        bestDepth = di;
        bestAxis = ax;
        bestIdx = i;
        bestNorm = ni;
      }
    }
    if bestSupport >= 1u {
      let bestPosD = cPosD[bestIdx];
      let bestPx = cPx[bestIdx];
      // M3 static spatial-checkerboard dual-plane split-tile placement:
      var useSecond = false;
      var secondIdx = bestIdx;
      if (gi_probe_params.prevDims.w & 1024u) == 0u && bestSupport >= 3u && bestSupport <= 7u && ((id.x ^ id.y) & 1u) == 1u {
        let winMaxPlane = max(0.04, bestDepth * 0.015);
        var secondSupport = 0u;
        var secondDepth = 1e30;
        var secondAxis = 7u;
        for (var i = 0u; i < 9u; i++) {
          let di = cPosD[i].w;
          if !(di > 0.0) {
            continue;
          }
          let pi = cPosD[i].xyz;
          let ni = cNorm[i];
          let winRelD = abs(di - bestDepth) / max(bestDepth, 0.1);
          let winPlane = abs(dot(pi - bestPosD.xyz, bestNorm));
          if winRelD <= 0.08 && dot(ni, bestNorm) >= 0.88 && winPlane <= winMaxPlane {
            continue;
          }
          let maxPlaneI = max(0.04, di * 0.015);
          var sup2 = 0u;
          for (var j = 0u; j < 9u; j++) {
            let dj = cPosD[j].w;
            if !(dj > 0.0) {
              continue;
            }
            let relD = abs(dj - di) / max(di, 0.1);
            let planeDist = abs(dot(cPosD[j].xyz - pi, ni));
            if relD <= 0.08 && dot(cNorm[j], ni) >= 0.88 && planeDist <= maxPlaneI {
              sup2 += 1u;
            }
          }
          let ax = gi_probe_dominant_axis(ni);
          let depthGap = abs(di - secondDepth) > 0.02 * min(di, secondDepth);
          let tieWin = select(ax < secondAxis, di < secondDepth, depthGap);
          if sup2 > secondSupport || (sup2 == secondSupport && tieWin) {
            secondSupport = sup2;
            secondDepth = di;
            secondAxis = ax;
            secondIdx = i;
          }
        }
        if secondSupport >= 2u {
          useSecond = true;
        }
      }
      if useSecond {
        receiver.positionDepth = cPosD[secondIdx];
        receiver.normalPlane = vec4f(cNorm[secondIdx], 0.0);
        receiver.pixel = cPx[secondIdx];
      } else {
        var centerMatchesWinner = false;
        if receiver.positionDepth.w > 0.0 {
          let cD = receiver.positionDepth.w;
          let cN = normalize(receiver.normalPlane.xyz);
          let winD = bestPosD.w;
          let pDist = abs(dot(receiver.positionDepth.xyz - bestPosD.xyz, bestNorm));
          centerMatchesWinner = abs(cD - winD) / max(winD, 0.1) <= 0.08 && dot(cN, bestNorm) >= 0.88 && pDist <= max(0.05, winD * 0.02);
        }
        if !centerMatchesWinner {
          receiver.positionDepth = bestPosD;
          receiver.normalPlane = vec4f(bestNorm, 0.0);
          receiver.pixel = bestPx;
        }
      }
      // High-variance depth cluster retains one actual geometric receiver (0 extra texture loads).
      if validCnt >= 5u && bestSupport <= 2u {
        var sameDepthCnt = 0u;
        var outerIdx = bestIdx;
        var outerDepth = bestPosD.w;
        for (var i = 0u; i < 9u; i++) {
          let di = cPosD[i].w;
          if di > 0.0 && abs(di - bestDepth) / max(bestDepth, 0.1) <= 0.08 {
            sameDepthCnt += 1u;
            if di < outerDepth {
              outerDepth = di;
              outerIdx = i;
            }
          }
        }
        if sameDepthCnt >= 4u {
          receiver.positionDepth = cPosD[outerIdx];
          receiver.normalPlane = vec4f(cNorm[outerIdx], 0.0);
          receiver.pixel = cPx[outerIdx];
        }
      }
    }
  }

  if !(receiver.positionDepth.w > 0.0) {
    let stepPx = max(1u, tileSize / 4u);
    var found = false;
    for (var sy = 0u; sy < 4u && !found; sy++) {
      for (var sx = 0u; sx < 4u && !found; sx++) {
        let cand = min(tileBase + vec2u(sx * stepPx + stepPx / 2u, sy * stepPx + stepPx / 2u), ext - vec2u(1u));
        let r = gi_view_read_winner(cand);
        if r.positionDepth.w > 0.0 {
          receiver = r;
          found = true;
        }
      }
    }
  }

  if receiver.positionDepth.w > 0.0 {
    let n = normalize(receiver.normalPlane.xyz);
    let subPx = min(max(vec2i(receiver.pixel) - vec2i(tileBase), vec2i(0)), vec2i(15));
    let probeInstId = textureLoad(gi_view_instance_id, vec2i(receiver.pixel), 0).x;
    let isDynProbe = gi_view_is_dynamic_instance(probeInstId);
    // Bit 8 (+256, exact integer in f16 <= 2048) tags Plane-2 dynamic-mesh probes with 0 B extra VRAM
    // so oct_temporal / world_feedback / edge_stabilize isolate moving objects from static floor history.
    let encodedSub = f32(1 + subPx.y * 16 + subPx.x + select(0, 256, isDynProbe));
    gi_probe_geometry[probeIdx] = GiScreenProbeGeometry(receiver.positionDepth, vec4f(n, encodedSub));
    textureStore(gi_probe_meta_out, vec2i(id.xy), vec4f(gi_probe_oct_encode(n), receiver.positionDepth.w, encodedSub));
  } else {
    gi_probe_geometry[probeIdx] = GiScreenProbeGeometry(vec4f(0.0), vec4f(0.0));
    textureStore(gi_probe_meta_out, vec2i(id.xy), vec4f(0.0));
  }
}
`;
}

/** Pass 2A: Structured 8x8 Hemisphere Octahedral Sampling + Screen HiZ Trace + Bidirectional Compact (scope 232).
 * Zero SDF or Surface Cache bindings (minimal VGPR footprint). Every valid probe traces `spp`
 * rays stratified over 4x4 coarse 2x2 blocks of the 8x8 hemisphere octahedral atlas:
 *   - performance (16 spp): 1 ray per 2x2 block, rotating through all 4 fine cells over 4 frames;
 *   - quality (32 spp): 2 complementary fine cells per 2x2 block, rotating over 2 frames.
 * Emits misses to `rayQueue[0..missCount-1]` and screen hits to `rayQueue[qLen-1..qLen-hitCount]`. */
const GI_SCREEN_PROBE_OPTICAL_SEGMENT_WGSL=/* wgsl */ `
// Conservative current optical broadphase. Source box endpoints are
// outward-rounded on upload. Subtraction gets one outward representable
// step, division four (WGSL permitted division error + rounding). An
// uncertain/infinite operand never certifies clear.
fn gi_probe_bound_up(x:f32)->f32{
 if abs(x)<=1.1754943508222875e-38{return 1.1754943508222875e-38;}
 if !all(abs(vec2f(x))<=vec2f(3.402823466e38)){return x;}
 let b=bitcast<u32>(x);return bitcast<f32>(select(b-1u,b+1u,x>0.0));
}
fn gi_probe_bound_down(x:f32)->f32{return -gi_probe_bound_up(-x);}
fn gi_probe_optical_box(origin:vec3f,d:vec3f,limit:f32,lo:vec3f,hi:vec3f)->bool{
 var near=0.0;var far=limit;
 for(var k=0u;k<3u;k++){
   let v=d[k];
   // FTZ can represent a subnormal direction as zero. Ignore this axis
   // unless even the largest possible subnormal motion cannot reach its box.
   if abs(v)<=1.1754943508222875e-38{
     let reach=gi_probe_bound_up(max(0.0,limit)*1.1754943508222875e-38);
     if gi_probe_bound_down(lo[k]-origin[k])>reach||gi_probe_bound_down(origin[k]-hi[k])>reach{return false;}
     continue;
   }
   let a=gi_probe_bound_down(lo[k]-origin[k]);let b=gi_probe_bound_up(hi[k]-origin[k]);
   var l=select(b/v,a/v,v>0.0);var h=select(a/v,b/v,v>0.0);
   if !all(abs(vec2f(l,h))<=vec2f(3.402823466e38)){return true;}
   for(var j=0u;j<4u;j++){l=gi_probe_bound_down(l);h=gi_probe_bound_up(h);}
   near=max(near,l);far=min(far,h);if near>far{return false;}
 }return true;
}
fn gi_probe_may_cross_optical(origin:vec3f,d:vec3f,limit:f32)->bool{
 let flags=gi_probe_params.prevDims.w;if (flags&32768u)==0u{return false;}
 if (flags&65536u)!=0u{return true;}
 let count=(flags>>17u)&15u;if count>8u{return true;}
 for(var i=0u;i<count;i++){if gi_probe_optical_box(origin,d,limit,gi_probe_params.opticalBounds[2u*i].xyz,gi_probe_params.opticalBounds[2u*i+1u].xyz){return true;}}
 return false;
}
`;
export function giScreenProbeScreenTraceWgsl(
  subgroups: boolean,
  octSize: 4 | 8 = GI_SCREEN_PROBE_OCT_SIZE,
  worldGuiding = false,
  balancedCurrent = false
): string {
  const is4x4 = octSize === 4;
  const useWorldGuiding = worldGuiding && !is4x4;
  const compactEmit = subgroups
    ? /* wgsl */ `
  let qLen = arrayLength(&gi_probe_ray_queue);
  let missCount = subgroupAdd(select(0u, 1u, isMiss));
  let missOff = subgroupExclusiveAdd(select(0u, 1u, isMiss));
  var missBase = 0u;
  if subgroupElect() && missCount > 0u {
    missBase = atomicAdd(&gi_probe_counters[0], missCount);
  }
  let missSlot = subgroupBroadcastFirst(missBase) + missOff;
  if isMiss && missSlot < qLen {
    gi_probe_ray_queue[missSlot] = GiScreenProbeQueueItem(safeOrigin, rayBufIdx, rayDir, missReason);
    atomicAdd(&wg_bin_counts[gi_probe_dir_bin64(rayDir)], 1u);
  }

  let hitCount = subgroupAdd(select(0u, 1u, isScreenHit));
  let hitOff = subgroupExclusiveAdd(select(0u, 1u, isScreenHit));
  var hitBase = 0u;
  if subgroupElect() && hitCount > 0u {
    hitBase = atomicAdd(&gi_probe_counters[1], hitCount);
  }
  let hitSlot = subgroupBroadcastFirst(hitBase) + hitOff;
  if isScreenHit && hitSlot < qLen {
    gi_probe_ray_queue[qLen - 1u - hitSlot] = GiScreenProbeQueueItem(hitWorld,rayBufIdx,select(hitNormal,rayDir,(gi_probe_params.prevDims.w&33554432u)!=0u),select(bitcast<u32>(screenHitDist),screenPixel,(gi_probe_params.prevDims.w&33554432u)!=0u));
  }
  workgroupBarrier();
  let binCnt = atomicLoad(&wg_bin_counts[lid]);
  if binCnt > 0u {
    atomicAdd(&gi_probe_counters[4u + lid], binCnt);
  }
`
    : /* wgsl */ `
  let qLen = arrayLength(&gi_probe_ray_queue);
  if isMiss {
    let missSlot = atomicAdd(&gi_probe_counters[0], 1u);
    if missSlot < qLen {
      gi_probe_ray_queue[missSlot] = GiScreenProbeQueueItem(safeOrigin, rayBufIdx, rayDir, missReason);
      atomicAdd(&wg_bin_counts[gi_probe_dir_bin64(rayDir)], 1u);
    }
  }
  if isScreenHit {
    let hitSlot = atomicAdd(&gi_probe_counters[1], 1u);
    if hitSlot < qLen {
      gi_probe_ray_queue[qLen - 1u - hitSlot] = GiScreenProbeQueueItem(hitWorld,rayBufIdx,select(hitNormal,rayDir,(gi_probe_params.prevDims.w&33554432u)!=0u),select(bitcast<u32>(screenHitDist),screenPixel,(gi_probe_params.prevDims.w&33554432u)!=0u));
    }
  }
  workgroupBarrier();
  let binCnt = atomicLoad(&wg_bin_counts[lid]);
  if binCnt > 0u {
    atomicAdd(&gi_probe_counters[4u + lid], binCnt);
  }
`;

  return /* wgsl */ `
${subgroups ? "enable subgroups;" : ""}
${PACKED_CAMERA_TYPE.wgsl_declaration}
${GI_SCREEN_TRACE_WGSL}
${sharedStructsWgsl(octSize)}

@group(0) @binding(0) var<uniform> gi_cam: CommandEncoder;
@group(0) @binding(1) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(2) var gi_full_depth: texture_depth_2d;
@group(0) @binding(3) var gi_nearest_depth: texture_2d<f32>;
@group(0) @binding(4) var<storage, read> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(0) @binding(5) var<storage, read> gi_noise_tables: array<u32>;
@group(0) @binding(6) var gi_oct_prev: texture_2d<f32>;
@group(0) @binding(7) var gi_prev_meta: texture_2d<f32>;
@group(0) @binding(8) var gi_screen_instance_id: texture_2d<u32>;
@group(0) @binding(9) var<storage, read> gi_phys_dynamic_mask: array<u32>;
${balancedCurrent?`
@group(0) @binding(10) var gi_balanced_prev_identity:texture_2d<u32>;
@group(0) @binding(11) var gi_balanced_prev_age:texture_2d<u32>;
@group(0) @binding(12) var<storage,read> gi_balanced_revs:array<vec4u>;
@group(0) @binding(13) var<storage,read_write> gi_balanced_candidate:array<GiBalancedMomentReceipt>;
fn gi_balanced_same_source(id:u32,prior:vec2i)->bool{
 if id==0u||id>=0xff000000u||any(prior<vec2i(0))||any(prior>=vec2i(textureDimensions(gi_balanced_prev_identity))){return false;}
 if textureLoad(gi_balanced_prev_identity,prior,0).x!=id{return false;}
 let ctrl=gi_probe_params.exposureScale.w;
 let cap=u32(abs(ctrl));let curr=select(0u,cap,ctrl<0.0);let prev=cap-curr;
 let slot=id-1u;if slot>=cap||curr+slot>=arrayLength(&gi_balanced_revs)||prev+slot>=arrayLength(&gi_balanced_revs){return false;}
 let now=gi_balanced_revs[curr+slot];let old=gi_balanced_revs[prev+slot];
 return now.z!=0u&&all(now==old)&&(now.w&7u)==1u;
}
`:""}

@group(1) @binding(0) var<storage, read_write> gi_probe_ray_samples: array<vec2u>;
@group(1) @binding(1) var<storage, read_write> gi_probe_ray_dirs: array<u32>;
@group(1) @binding(2) var<storage, read_write> gi_probe_ray_queue: array<GiScreenProbeQueueItem>;
@group(1) @binding(3) var<storage, read_write> gi_probe_counters: array<atomic<u32>>;
${useWorldGuiding ? `
struct GiScWorldGuidingUniform {
  sunDirection: vec4f,
  sunIrradiance: vec4f,
  referenceCamera: vec4f,
}
@group(2) @binding(0) var<storage, read> gi_sc_g_keys: array<u32>;
@group(2) @binding(1) var<storage, read> gi_sc_g_life: array<u32>;
@group(2) @binding(2) var<storage, read> gi_sc_g_geometry: array<u32>;
@group(2) @binding(3) var<uniform> gi_sc_g_world: GiScWorldGuidingUniform;

const GI_SC_G_CAPACITY: u32 = ${GI_SURFACE_CACHE_CAPACITY}u;
const GI_SC_G_S0: f32 = ${GI_SURFACE_CACHE_S0};
const GI_SC_G_D0: f32 = ${GI_SURFACE_CACHE_D0};
const GI_SC_G_GEOM_W: u32 = ${GI_SURFACE_CACHE_GEOMETRY_WORDS}u;
const GI_SC_G_ID_W: u32 = ${GI_SURFACE_CACHE_IDENTITY_WORDS}u;

fn gi_sc_g_axis(n: vec3f) -> u32 {
  let a = abs(n);
  if a.x >= a.y && a.x >= a.z { return select(1u, 0u, n.x >= 0.0); }
  if a.y >= a.z { return select(3u, 2u, n.y >= 0.0); }
  return select(5u, 4u, n.z >= 0.0);
}

fn gi_sc_g_canon_normal(axis: u32) -> vec3f {
  if axis == 0u { return vec3f(1.0, 0.0, 0.0); }
  if axis == 1u { return vec3f(-1.0, 0.0, 0.0); }
  if axis == 2u { return vec3f(0.0, 1.0, 0.0); }
  if axis == 3u { return vec3f(0.0, -1.0, 0.0); }
  if axis == 4u { return vec3f(0.0, 0.0, 1.0); }
  return vec3f(0.0, 0.0, -1.0);
}

fn gi_sc_g_combine(seed: u32, value: u32) -> u32 {
  return gi_probe_mix32(seed ^ gi_probe_mix32(value));
}

fn gi_sc_g_lookup_cell(cell: vec3i, axis: u32, lod: u32, p: vec3f, n: vec3f, s: f32) -> u32 {
  var seed = gi_probe_mix32(bitcast<u32>(cell.x));
  seed = gi_sc_g_combine(seed, bitcast<u32>(cell.y));
  seed = gi_sc_g_combine(seed, bitcast<u32>(cell.z));
  seed = gi_sc_g_combine(seed, axis * 2654435761u);
  seed = gi_sc_g_combine(seed, lod * 2246822519u);
  let rawC = gi_probe_mix32(seed ^ 0x9e3779b9u) | 1u;
  let checksum = select(rawC, 3u, rawC == 1u);
  let primary = seed % GI_SC_G_CAPACITY;
  let idMeta = (axis & 7u) | ((lod & 7u) << 3u);
  let gLen = arrayLength(&gi_sc_g_geometry);
  let planeTol = max(0.45 * s, 0.08);
  for (var probe = 0u; probe < 8u; probe++) {
    let slot = (primary + probe) % GI_SC_G_CAPACITY;
    let existing = gi_sc_g_keys[slot];
    if existing == 0u { return 0u; }
    if existing == checksum {
      let idBase = (GI_SC_G_CAPACITY + slot) * GI_SC_G_ID_W;
      if idBase + 3u < gLen &&
        gi_sc_g_geometry[idBase] == bitcast<u32>(cell.x) &&
        gi_sc_g_geometry[idBase + 1u] == bitcast<u32>(cell.y) &&
        gi_sc_g_geometry[idBase + 2u] == bitcast<u32>(cell.z) &&
        gi_sc_g_geometry[idBase + 3u] == idMeta {
        if ((gi_sc_g_life[slot] >> 16u) & 3u) != 2u { return 0u; }
        let dirIdx = GI_SC_G_CAPACITY * 8u + slot;
        if dirIdx >= gLen { return 0u; }
        let w = gi_sc_g_geometry[dirIdx];
        if w == 0u { return 0u; }
        let gBase = slot * GI_SC_G_GEOM_W;
        let cp = vec3f(
          bitcast<f32>(gi_sc_g_geometry[gBase]),
          bitcast<f32>(gi_sc_g_geometry[gBase + 1u]),
          bitcast<f32>(gi_sc_g_geometry[gBase + 2u])
        );
        let cn = gi_probe_oct_decode(unpack2x16snorm(gi_sc_g_geometry[gBase + 3u]));
        if dot(cn, n) >= 0.90 && abs(dot(cp - p, n)) <= planeTol {
          return w;
        }
        return 0u;
      }
    }
  }
  return 0u;
}

fn gi_sc_g_lookup_dir(p: vec3f, n: vec3f, axis: u32) -> u32 {
  let dist = length(p - gi_sc_g_world.referenceCamera.xyz);
  let ratio = max(dist, GI_SC_G_D0) / GI_SC_G_D0;
  let baseLod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let s0 = GI_SC_G_S0 * exp2(f32(baseLod));
  let c0 = vec3i(floor(p / s0));
  var w = gi_sc_g_lookup_cell(c0, axis, baseLod, p, n, s0);
  if w != 0u { return w; }
  if baseLod < 4u {
    let lod1 = baseLod + 1u;
    let s1 = s0 * 2.0;
    w = gi_sc_g_lookup_cell(vec3i(floor(p / s1)), axis, lod1, p, n, s1);
    if w != 0u { return w; }
  }
  let nAxis = axis >> 1u;
  let f = fract(p / s0);
  let stepA = select(-1, 1, select(f.x, f.y, nAxis == 0u) >= 0.5);
  let offA = select(vec3i(stepA, 0, 0), vec3i(0, stepA, 0), nAxis == 0u);
  w = gi_sc_g_lookup_cell(c0 + offA, axis, baseLod, p, n, s0);
  if w != 0u { return w; }
  let stepB = select(-1, 1, select(f.z, f.y, nAxis == 2u) >= 0.5);
  let offB = select(vec3i(0, 0, stepB), vec3i(0, stepB, 0), nAxis == 2u);
  return gi_sc_g_lookup_cell(c0 + offB, axis, baseLod, p, n, s0);
}

fn gi_sc_g_reproject_mask16(rawMask: u32, axis: u32, probeBasis: mat3x3f, probeN: vec3f) -> u32 {
  if rawMask == 0u { return 0u; }
  let cn = gi_sc_g_canon_normal(axis);
  let cBasis = gi_probe_basis(cn);
  var outMask = 0u;
  var m = rawMask & 0xffffu;
  while m != 0u {
    let b = countTrailingZeros(m);
    m &= m - 1u;
    let bCenterE = ((vec2f(f32(b & 3u), f32(b >> 2u)) + vec2f(0.5)) * 0.25) * 2.0 - vec2f(1.0);
    let wDir = cBasis * gi_hemi_oct_decode(bCenterE);
    let pz = dot(probeN, wDir);
    if pz > 0.02 {
      let localP = vec3f(dot(probeBasis[0], wDir), dot(probeBasis[1], wDir), pz);
      let pe = gi_hemi_oct_encode(localP);
      let pu = clamp(pe * 0.5 + vec2f(0.5), vec2f(0.0), vec2f(0.9999));
      let pbx = min(u32(pu.x * 4.0), 3u);
      let pby = min(u32(pu.y * 4.0), 3u);
      outMask |= 1u << ((pby << 2u) | pbx);
    }
  }
  return outMask;
}

fn gi_sc_g_pick_best_bit(mask: u32) -> u32 {
  var bestB = 0u;
  var bestCos = -1.0;
  var m = mask & 0xffffu;
  while m != 0u {
    let b = countTrailingZeros(m);
    m &= m - 1u;
    let bCenterE = ((vec2f(f32(b & 3u), f32(b >> 2u)) + vec2f(0.5)) * 0.25) * 2.0 - vec2f(1.0);
    let c = gi_hemi_oct_decode(bCenterE).z;
    if c > bestCos {
      bestCos = c;
      bestB = b;
    }
  }
  return bestB;
}

fn gi_sc_g_nth_bit(mask: u32, nth: u32) -> u32 {
  var m = mask & 0xffffu;
  var k = 0u;
  while m != 0u {
    let b = countTrailingZeros(m);
    if k == nth { return b; }
    m &= m - 1u;
    k += 1u;
  }
  return 0u;
}
` : ""}

var<workgroup> wg_block_lum: array<f32, 128>;
var<workgroup> wg_top_blocks: array<vec4u, 8>;
var<workgroup> wg_prev_tap: array<vec2i, 40>;
${balancedCurrent?`
var<workgroup> wg_balance_ok:array<u32,8>;
var<workgroup> wg_balance_valid:array<u32,64>;
var<workgroup> wg_balance_r:array<vec4f,64>;
var<workgroup> wg_balance_g:array<vec4f,64>;
var<workgroup> wg_balance_b:array<vec4f,64>;
`:""}
var<workgroup> wg_bin_counts: array<atomic<u32>, 64>;

fn gi_probe_blue_noise(bnCoord: vec2u, rayIdx: u32, frame: u32) -> vec2f {
  // Heitz & Belcour (SIGGRAPH 2019) 1-spp Owen-scrambled Sobol blue noise indexed on the active
  // sampling sub-lattice bnCoord (full 128x128x8 = 131,072 scrambling table, zero 65536-wrap aliasing!)
  // + Cranley-Patterson toroidal R2 shift constant across all probes tracing the same oct cell rayIdx
  // so 2D blue-noise anti-correlation is 100% preserved across adjacent probes on Frame 1!
  let tIdx = (frame * 17u + rayIdx) & 4095u;
  let r2 = fract(vec2f(f32(tIdx) * 0.7548776662, f32(tIdx) * 0.5698402910));
  if gi_probe_params.flags.z != 0u {
    let p = bnCoord & vec2u(127u);
    let idx = (p.x + p.y * 128u) * 8u;
    let a = (f32(gi_noise_tables[0] ^ gi_noise_tables[65536u + idx]) + 0.5) * (1.0 / 256.0);
    let b = (f32(gi_noise_tables[1] ^ gi_noise_tables[65537u + idx]) + 0.5) * (1.0 / 256.0);
    return fract(vec2f(a, b) + r2);
  }
  let h = gi_probe_mix32(
    (bnCoord.x * 747796405u) ^
    (bnCoord.y * 2891336453u) ^
    (rayIdx * 1664525u)
  );
  let base = vec2f(f32(h & 0xffffu) * (1.0 / 65536.0), f32(h >> 16u) * (1.0 / 65536.0));
  return fract(base + r2);
}

// 64 threads = 2 full 32-lane warps, evenly divisible by 8 (8 probes), 16 (4 probes), and 32 (2 probes).
${GI_SCREEN_PROBE_OPTICAL_SEGMENT_WGSL}
@compute @workgroup_size(64)
fn gi_screen_probe_screen_trace(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let grid = gi_probe_params.dims.zw;
  let spp = gi_probe_params.cfg.y;
  let frame = gi_probe_params.cfg.z;
  let checkerboard = (gi_probe_params.prevDims.w & 2u) != 0u;
  let probeFrame = select(frame, frame >> 1u, checkerboard);
  let halfW = (grid.x + 1u) >> 1u;
  let activeProbes = select(grid.x * grid.y, halfW * grid.y, checkerboard);
  let totalRays = activeProbes * spp;
  let idx = id.x;

  atomicStore(&wg_bin_counts[lid], 0u);
  if lid < 40u {
    wg_prev_tap[lid] = vec2i(-1);
  }

  let safeSpp = max(spp, 1u);
  let slotInWg = lid / safeSpp;
  let localRay = lid % safeSpp;
  let inBounds = idx < totalRays;
  let slot = select(0u, idx / safeSpp, inBounds);
  var probeCoord = vec2u(slot % grid.x, slot / grid.x);
  if checkerboard {
    let py = slot / halfW;
    let px = (slot % halfW) * 2u + ((py ^ frame) & 1u);
    probeCoord = vec2u(px, py);
  }
  let inGrid = inBounds && probeCoord.x < grid.x && probeCoord.y < grid.y;
  let probeIdx = select(0u, probeCoord.y * grid.x + probeCoord.x, inGrid);
  let rayBufIdx = probeIdx * safeSpp + localRay;
  var geom = GiScreenProbeGeometry(vec4f(0.0), vec4f(0.0));
  if inGrid {
    geom = gi_probe_geometry[probeIdx];
  }
  let probeValid = inGrid && geom.normalValid.w > 0.5;

  // Step 1A/1B/2: Self-excluded neighbor-guided block importance refresh on low-spp performance (spp < 16)
  // AND legacy full-5-tap mode on revert.m3-gi-energy-conservation (bit 1024).
  // Activated only once >= 12/16 coarse blocks have neighbor coverage so Frame 1-2 disoccluded walls
  // retain 100% uniform 16/16 checkerboard coverage, then cuts steady-pan wall variance ~1.45x (0 loads on quality).
  let revertEnergyPrio = (gi_probe_params.prevDims.w & 1024u) != 0u;
  let allowPrioTrace = revertEnergyPrio || spp < 16u;
  if allowPrioTrace {
    // Step 1A: Hoist 5-tap gi_prev_meta coplanar validity into WG LDS (0 = self, 1..4 = axial neighbors).
    let prevGrid = gi_probe_params.prevDims.xy;
    if slotInWg < 8u && localRay < 5u {
      if probeValid && gi_probe_params.flags.x == 0u && prevGrid.x >= 1u && prevGrid.y >= 1u {
        let prevClip = gi_probe_params.prevViewProjection * vec4f(geom.positionDepth.xyz, 1.0);
        if prevClip.w > 0.0 {
          let prevNdc = prevClip.xyz / prevClip.w;
          let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
          if all(prevUv >= vec2f(0.0)) && all(prevUv <= vec2f(1.0)) {
            let pCenter = clamp(vec2i(prevUv * vec2f(prevGrid)), vec2i(0), vec2i(prevGrid) - vec2i(1));
            let off5 = vec2i(
              select(0, select(-1, 1, localRay == 2u), localRay == 1u || localRay == 2u),
              select(0, select(-1, 1, localRay == 4u), localRay == 3u || localRay == 4u)
            );
            let rawCoord = pCenter + off5;
            if all(rawCoord >= vec2i(0)) && all(rawCoord < vec2i(prevGrid)) {
              let pm = textureLoad(gi_prev_meta, rawCoord, 0);
              if pm.a > 0.0 && pm.b > 0.0 {
                let relD = abs(pm.b - prevClip.w) / max(prevClip.w, 0.1);
                let pn = gi_probe_oct_decode(pm.xy);
                if relD <= 0.20 && dot(pn, geom.normalValid.xyz) >= 0.85 && ((pn.z >= 0.0) == (geom.normalValid.z >= 0.0)) {
                  wg_prev_tap[slotInWg * 5u + localRay] = rawCoord;
                }
              }
            }
          }
        }
      }
    }
    workgroupBarrier();

    // Step 1B: Unbiased self-excluded neighbor-guided octahedral priority refresh.
    if slotInWg < 8u && localRay < 16u {
      let tapBase = slotInWg * 5u;
      let hasNbrTap =
        wg_prev_tap[tapBase + 1u].x >= 0 ||
        wg_prev_tap[tapBase + 2u].x >= 0 ||
        wg_prev_tap[tapBase + 3u].x >= 0 ||
        wg_prev_tap[tapBase + 4u].x >= 0;
      let diagFlip = i32((probeFrame + probeCoord.x + probeCoord.y) & 1u);
      for (var bIdx = localRay; bIdx < 16u; bIdx += safeSpp) {
        var bLum = 0.0;
        if probeValid {
          let bx = i32(bIdx & 3u) * ${is4x4 ? "1" : "2"};
          let by = i32(bIdx >> 2u) * ${is4x4 ? "1" : "2"};
          var lSum = 0.0;
          var lCnt = 0.0;
          if revertEnergyPrio {
            for (var tap = 0u; tap < 5u; tap++) {
              let rawCoord = wg_prev_tap[tapBase + tap];
              if rawCoord.x < 0 {
                continue;
              }
              let baseTex = rawCoord * i32(GI_OCT_SIZE) + vec2i(bx, by);
              let v00 = textureLoad(gi_oct_prev, baseTex, 0);
              if v00.a >= 0.0 {
                lSum += dot(max(v00.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) + select(0.0, 0.5, v00.a >= GI_OCT_DIST_SKY_THRESHOLD);
                lCnt += 1.0;
              }${is4x4 ? "" : `
              let v10 = textureLoad(gi_oct_prev, baseTex + vec2i(1, 0), 0);
              if v10.a >= 0.0 {
                lSum += dot(max(v10.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) + select(0.0, 0.5, v10.a >= GI_OCT_DIST_SKY_THRESHOLD);
                lCnt += 1.0;
              }
              let v01 = textureLoad(gi_oct_prev, baseTex + vec2i(0, 1), 0);
              if v01.a >= 0.0 {
                lSum += dot(max(v01.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) + select(0.0, 0.5, v01.a >= GI_OCT_DIST_SKY_THRESHOLD);
                lCnt += 1.0;
              }
              let v11 = textureLoad(gi_oct_prev, baseTex + vec2i(1, 1), 0);
              if v11.a >= 0.0 {
                lSum += dot(max(v11.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) + select(0.0, 0.5, v11.a >= GI_OCT_DIST_SKY_THRESHOLD);
                lCnt += 1.0;
              }`}
            }
          } else {
            let tapStart = select(0u, 1u, hasNbrTap);
            let tapEnd = select(1u, 5u, hasNbrTap);
            let rot = (bIdx + probeFrame) & 1u;
            var sampled = 0u;
            for (var kTap = 0u; kTap < 4u; kTap++) {
              let tap = tapStart + ((kTap + rot * 2u) % (tapEnd - tapStart));
              if tap >= tapEnd || (hasNbrTap && sampled >= 2u) {
                break;
              }
              let rawCoord = wg_prev_tap[tapBase + tap];
              if rawCoord.x < 0 {
                continue;
              }
              let baseTex = rawCoord * i32(GI_OCT_SIZE) + vec2i(bx, by);
              ${is4x4 ? `
              let v0 = textureLoad(gi_oct_prev, baseTex, 0);
              if v0.a >= 0.0 {
                lSum += dot(max(v0.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) + select(0.0, 0.5, v0.a >= GI_OCT_DIST_SKY_THRESHOLD);
                lCnt += 1.0;
              }` : `
              let v0 = textureLoad(gi_oct_prev, baseTex + vec2i(diagFlip, 0), 0);
              if v0.a >= 0.0 {
                lSum += dot(max(v0.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) + select(0.0, 0.5, v0.a >= GI_OCT_DIST_SKY_THRESHOLD);
                lCnt += 1.0;
              }
              let v1 = textureLoad(gi_oct_prev, baseTex + vec2i(1 - diagFlip, 1), 0);
              if v1.a >= 0.0 {
                lSum += dot(max(v1.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) + select(0.0, 0.5, v1.a >= GI_OCT_DIST_SKY_THRESHOLD);
                lCnt += 1.0;
              }`}
              sampled += 1u;
            }
          }
          if lCnt > 0.0 {
            bLum = lSum / lCnt;
          }
        }
        let bCenterE = ((vec2f(f32(bIdx & 3u), f32(bIdx >> 2u)) + vec2f(0.5)) / 4.0) * 2.0 - vec2f(1.0);
        let bCosTheta = max(gi_hemi_oct_decode(bCenterE).z, 0.12);
        wg_block_lum[slotInWg * 16u + bIdx] = bLum * bCosTheta;
      }
    }
    workgroupBarrier();

    // Step 2: Rank top-4 cosine-weighted 2x2 coarse blocks per probe for structured importance
    // ray allocation (zero 1/pdf firefly blowup; exact solid-angle integration in Pass 3B).
    if localRay == 0u && slotInWg < 8u {
      let base = slotInWg * 16u;
      var top0 = 0u;
      var top1 = 1u;
      var top2 = 2u;
      var top3 = 3u;
      var best0 = -1.0;
      var best1 = -1.0;
      var best2 = -1.0;
      var best3 = -1.0;
      var sumW = 0.0;
      var validBlocks = 0u;
      for (var b = 0u; b < 16u; b++) {
        let w = wg_block_lum[base + b];
        if w > 1e-5 {
          validBlocks += 1u;
        }
        sumW += w;
        if w > best0 {
          best3 = best2; top3 = top2;
          best2 = best1; top2 = top1;
          best1 = best0; top1 = top0;
          best0 = w; top0 = b;
        } else if w > best1 {
          best3 = best2; top3 = top2;
          best2 = best1; top2 = top1;
          best1 = w; top1 = b;
        } else if w > best2 {
          best3 = best2; top3 = top2;
          best2 = w; top2 = b;
        } else if w > best3 {
          best3 = w; top3 = b;
        }
      }
      let avgW = sumW * (1.0 / 16.0);
      let blockCoverageOk = revertEnergyPrio || validBlocks >= 12u;
      let usePrio = select(0u, 1u, blockCoverageOk && best0 > 1e-3 && best0 > avgW * 1.25 && top0 != top1);
      let packedTop4 = top0 | (top1 << 4u) | (top2 << 8u) | (top3 << 12u);
      wg_top_blocks[slotInWg] = vec4u(top0, top1, usePrio, packedTop4);
    }
  } else if localRay == 0u && slotInWg < 8u {
    wg_top_blocks[slotInWg] = vec4u(0u, 1u, 0u, 0u);
  }
${useWorldGuiding ? `
  // Step 2B: SHaRC World-Space 16-Block Directional Importance Guiding on disoccluded / low-history probes.
  // Eliminates Frame 1-3 fast-whip 128 px sub-lattice skylight/sunlit clouding with 0 energy bias (exact
  // deterministic solid-angle integration in Pass 3B), 0 thin-wall leak, and 0 overhead on steady quality frames.
  if localRay == 0u && slotInWg < 8u && probeValid && !revertEnergyPrio && wg_top_blocks[slotInWg].z == 0u {
    var wantWorldGuide = spp < 16u;
    if !wantWorldGuide {
      // Quality (32 spp): engage ONLY on freshly disoccluded Frame-1 probes (0 SHaRC lookups on converged frames).
      var hasPrevSelf = false;
      let prevGridQ = gi_probe_params.prevDims.xy;
      if gi_probe_params.flags.x == 0u && prevGridQ.x >= 1u && prevGridQ.y >= 1u {
        let prevClipQ = gi_probe_params.prevViewProjection * vec4f(geom.positionDepth.xyz, 1.0);
        if prevClipQ.w > 0.0 {
          let prevNdcQ = prevClipQ.xyz / prevClipQ.w;
          let prevUvQ = vec2f(prevNdcQ.x * 0.5 + 0.5, 0.5 - prevNdcQ.y * 0.5);
          if all(prevUvQ >= vec2f(0.0)) && all(prevUvQ <= vec2f(1.0)) {
            let pCoordQ = clamp(vec2i(prevUvQ * vec2f(prevGridQ)), vec2i(0), vec2i(prevGridQ) - vec2i(1));
            let pmQ = textureLoad(gi_prev_meta, pCoordQ, 0);
            if pmQ.a > 0.0 && pmQ.b > 0.0 {
              let relDQ = abs(pmQ.b - prevClipQ.w) / max(prevClipQ.w, 0.1);
              let pnQ = gi_probe_oct_decode(pmQ.xy);
              if relDQ <= 0.20 && dot(pnQ, geom.normalValid.xyz) >= 0.85 {
                hasPrevSelf = true;
              }
            }
          }
        }
      }
      wantWorldGuide = !hasPrevSelf;
    }
    if wantWorldGuide {
      let scAxis = gi_sc_g_axis(geom.normalValid.xyz);
      let dirWord = gi_sc_g_lookup_dir(geom.positionDepth.xyz, geom.normalValid.xyz, scAxis);
      if dirWord != 0u {
        let rawSky = dirWord & 0xffffu;
        let rawBright = (dirWord >> 16u) & 0xffffu;
        let pBasis = gi_probe_basis(geom.normalValid.xyz);
        let pSky = select(
          gi_sc_g_reproject_mask16(rawSky, scAxis, pBasis, geom.normalValid.xyz),
          0u,
          countOneBits(rawSky) >= 10u
        );
        let pBright = gi_sc_g_reproject_mask16(rawBright, scAxis, pBasis, geom.normalValid.xyz) & ~pSky;
        let skyCnt = countOneBits(pSky);
        if spp < 16u && skyCnt >= 5u && skyCnt <= 8u {
          // Shaded floor under skylight + colonnade (5..8 sky blocks): checkerboard-split across 1x2 neighbors
          // so every 32x16 px pair covers 100% of all sky blocks while 4 ambient rays sweep the remaining 8..11 blocks.
          var gAll: array<u32, 8>;
          var remS = pSky;
          var nS = 0u;
          while remS != 0u && nS < 8u {
            let bestB = gi_sc_g_pick_best_bit(remS);
            gAll[nS] = bestB;
            remS &= ~(1u << bestB);
            nS += 1u;
          }
          let parity = (probeCoord.x ^ probeCoord.y ^ probeFrame) & 1u;
          var g0 = gAll[0];
          var g1 = gAll[1];
          var g2 = gAll[2];
          var g3 = gAll[3];
          if parity == 1u {
            g0 = gAll[4];
            g1 = select(gAll[0], gAll[5], nS > 5u);
            g2 = select(gAll[select(1u, 0u, nS <= 5u)], gAll[6], nS > 6u);
            g3 = select(gAll[select(2u, select(1u, 0u, nS <= 5u), nS <= 6u)], gAll[7], nS > 7u);
          }
          let packedG = g0 | (g1 << 4u) | (g2 << 8u) | (g3 << 12u);
          wg_top_blocks[slotInWg] = vec4u(4u, pSky, 3u, packedG);
        } else {
          var g0 = 0u;
          var g1 = 0u;
          var g2 = 0u;
          var g3 = 0u;
          var kSlot = 0u;
          var guidedMask = 0u;
          var remS = pSky;
          while remS != 0u && kSlot < 4u {
            let bestB = gi_sc_g_pick_best_bit(remS);
            remS &= ~(1u << bestB);
            if kSlot == 0u { g0 = bestB; }
            else if kSlot == 1u { g1 = bestB; }
            else if kSlot == 2u { g2 = bestB; }
            else { g3 = bestB; }
            guidedMask |= 1u << bestB;
            kSlot += 1u;
          }
          let brightCap = select(select(select(0u, 1u, kSlot == 1u), 2u, kSlot == 0u), 4u - kSlot, spp >= 16u);
          var remB = pBright;
          var bTaken = 0u;
          while remB != 0u && bTaken < brightCap && kSlot < 4u {
            let bestB = gi_sc_g_pick_best_bit(remB);
            remB &= ~(1u << bestB);
            if kSlot == 0u { g0 = bestB; }
            else if kSlot == 1u { g1 = bestB; }
            else if kSlot == 2u { g2 = bestB; }
            else { g3 = bestB; }
            guidedMask |= 1u << bestB;
            kSlot += 1u;
            bTaken += 1u;
          }
          if kSlot >= 1u {
            let packedG = g0 | (g1 << 4u) | (g2 << 8u) | (g3 << 12u);
            wg_top_blocks[slotInWg] = vec4u(kSlot, guidedMask, 2u, packedG);
          }
        }
      }
    }
  }
` : ""}
  workgroupBarrier();

  // Independent prior variance/identity qualification. No current ray
  // result is read here; absent support or dirty/moving source retains
  // the original guided proposal. All barriers are uniform.
  var useBalanced=false;
  ${balancedCurrent?`if (gi_probe_params.prevDims.w&4194304u)!=0u&&spp==8u {
    if localRay==0u&&slotInWg<8u {
      var ok=false;
      if probeValid {
        let pm=textureLoad(gi_prev_meta,vec2i(probeCoord),0);
        let age=unpack2x16float(textureLoad(gi_balanced_prev_age,vec2i(probeCoord),0).x);
        let currSub=u32(max(i32(round(geom.normalValid.w))-1,0));
        let oldSub=u32(max(i32(round(pm.a))-1,0));
        let currP=min(probeCoord*gi_probe_params.cfg.x+vec2u(currSub&15u,(currSub>>4u)&15u),gi_probe_params.dims.xy-vec2u(1u));
        let oldP=min(probeCoord*gi_probe_params.cfg.x+vec2u(oldSub&15u,(oldSub>>4u)&15u),gi_probe_params.dims.xy-vec2u(1u));
        let id=textureLoad(gi_screen_instance_id,vec2i(currP),0).x;
        let prevClip=gi_probe_params.prevViewProjection*vec4f(geom.positionDepth.xyz,1.0);
        ok=pm.a>0.0&&pm.b>0.0&&age.x>=f32(gi_probe_params.flags.w)&&age.y==0.0&&
           (currSub&256u)==0u&&(oldSub&256u)==0u&&dot(gi_probe_oct_decode(pm.xy),geom.normalValid.xyz)>=0.999&&
           prevClip.w>0.0&&abs(pm.b-prevClip.w)<=max(0.001,prevClip.w*0.002)&&
           all(abs(vec2f(currP)-vec2f(oldP))<=vec2f(0.0))&&gi_balanced_same_source(id,vec2i(oldP));
      }
      wg_balance_ok[slotInWg]=u32(ok);
    }
    workgroupBarrier();
    var r=vec4f(0.0);var g=vec4f(0.0);var b=vec4f(0.0);var valid=0u;
    if slotInWg<8u&&wg_balance_ok[slotInWg]!=0u {
      for(var c=localRay;c<64u;c+=8u){
        let q=textureLoad(gi_oct_prev,vec2i(probeCoord*8u+vec2u(c&7u,c>>3u)),0);
        if q.a<0.0 {continue;}
        let m=GI_OCT_CELL_MOMENTS[c];let l=max(q.rgb,vec3f(0.0));
        r+=vec4f(l.r*m.w,l.r*l.r*m.w,l.r*m.z,l.r*l.r*m.z);
        g+=vec4f(l.g*m.w,l.g*l.g*m.w,l.g*m.z,l.g*l.g*m.z);
        b+=vec4f(l.b*m.w,l.b*l.b*m.w,l.b*m.z,l.b*l.b*m.z);valid++;
      }
    }
    wg_balance_r[lid]=r;wg_balance_g[lid]=g;wg_balance_b[lid]=b;wg_balance_valid[lid]=valid;
    workgroupBarrier();
    if localRay==0u&&slotInWg<8u {
      var sr=vec4f(0.0);var sg=vec4f(0.0);var sb=vec4f(0.0);var count=0u;
      for(var j=0u;j<8u;j++){let k=slotInWg*8u+j;sr+=wg_balance_r[k];sg+=wg_balance_g[k];sb+=wg_balance_b[k];count+=wg_balance_valid[k];}
      // Physical prior RMS error budget 3%, independently applied to all
      // channels and both exact solid-angle/cosine measures. No current
      // sample value selects the weight. High contrast retains proportionally
      // more old support; not a hard route switch on measured radiance.
      let meanO=vec3f(sr.x,sg.x,sb.x)*(1.0/6.28318530718);
      let meanC=vec3f(sr.z,sg.z,sb.z)*(1.0/3.14159265359);
      let varO=max(vec3f(sr.y,sg.y,sb.y)*(1.0/6.28318530718)-meanO*meanO,vec3f(0.0));
      let varC=max(vec3f(sr.w,sg.w,sb.w)*(1.0/3.14159265359)-meanC*meanC,vec3f(0.0));
      let qualified=wg_balance_ok[slotInWg]!=0u&&count==64u&&any(meanO>vec3f(0.0));
      let betaCv=gi_balance_prior_beta(meanO,varO,meanC,varC);
      let beta=select(0.0,betaCv.x,qualified&&betaCv.x>0.0&&betaCv.x<=1.0);
      wg_balance_ok[slotInWg]=u32(beta>0.0);
      if inGrid&&probeIdx<arrayLength(&gi_balanced_candidate){
        // A single writer per actual active probe. Inactive age-one data
        // stays immutable until its next active frame. This is not an observation.
        gi_balanced_candidate[probeIdx].blend=vec4u(bitcast<u32>(beta),bitcast<u32>(betaCv.y),frame,0u);
      }
    }
    workgroupBarrier();
    useBalanced=slotInWg<8u&&wg_balance_ok[slotInWg]!=0u&&localRay>=4u;
  }`:""}
  var isMiss = false;
  var isScreenHit = false;
  var missReason = 0u;
  var safeOrigin = vec3f(0.0);
  var rayDir = vec3f(0.0, 1.0, 0.0);
  var hitWorld = vec3f(0.0);
  var hitNormal = vec3f(0.0, 1.0, 0.0);
  var screenHitDist = 0.0;
  var screenPixel=0u;

  if inGrid {
    gi_probe_ray_samples[rayBufIdx] = gi_probe_pack_unknown_sample();

    if probeValid {
      let n = geom.normalValid.xyz;
      let prio = select(vec4u(0u, 1u, 0u, 0u), wg_top_blocks[slotInWg], slotInWg < 8u);
      var blockIdx = localRay & 15u;
      var subIdx = 0u;
      var prioBits = 0u;
      var bnCoord = probeCoord;
      if prio.z >= 2u {
        ${useWorldGuiding ? `
        let kSlot = max(prio.x, 1u);
        let guidedMask = prio.y & 0xffffu;
        let g0 = prio.w & 15u;
        let g1 = (prio.w >> 4u) & 15u;
        let g2 = (prio.w >> 8u) & 15u;
        let g3 = (prio.w >> 12u) & 15u;
        if spp >= 16u {
          let guidedRays = kSlot * 4u;
          if localRay < guidedRays {
            let tier = localRay >> 2u;
            blockIdx = select(select(g0, g1, tier == 1u), select(g2, g3, tier == 3u), tier >= 2u);
            subIdx = localRay & 3u;
            prioBits = 128u;
            bnCoord = probeCoord;
          } else {
            let remMask = (~guidedMask) & 0xffffu;
            let remBlocks = max(countOneBits(remMask), 1u);
            let remIdx = localRay - guidedRays;
            let nth = remIdx % remBlocks;
            let passIdx = remIdx / remBlocks;
            blockIdx = gi_sc_g_nth_bit(remMask, nth);
            let spatialHalf = (probeCoord.x ^ probeCoord.y) & 1u;
            subIdx = (((probeFrame & 1u) ^ spatialHalf) + passIdx * 2u) & 3u;
            prioBits = 256u;
            bnCoord = vec2u(probeCoord.x >> 1u, probeCoord.y);
          }
        } else {
          if localRay < 4u {
            if prio.z == 3u {
              // 5..8 sky blocks split across 1x2 checkerboard: 4x2 Latin-tile subIdx covers 4/4 fine cells with 0 collisions.
              blockIdx = select(select(g0, g1, localRay == 1u), select(g2, g3, localRay == 3u), localRay >= 2u);
              subIdx = (probeCoord.x + 2u * (probeCoord.y >> 1u) + (probeFrame >> 1u) + localRay) & 3u;
              bnCoord = vec2u(probeCoord.x >> 2u, probeCoord.y >> 1u);
            } else if kSlot == 1u {
              blockIdx = g0;
              subIdx = localRay & 3u;
              bnCoord = probeCoord;
            } else if kSlot == 2u {
              let isSecond = localRay >= 2u;
              let subRay = localRay & 1u;
              blockIdx = select(g0, g1, isSecond);
              let diagParity = (probeFrame + probeCoord.x + probeCoord.y + select(0u, 1u, isSecond)) & 1u;
              subIdx = select(select(1u, 2u, subRay == 1u), select(0u, 3u, subRay == 1u), diagParity == 0u);
              bnCoord = vec2u(probeCoord.x >> 1u, probeCoord.y);
            } else if kSlot == 3u {
              if localRay < 2u {
                blockIdx = g0;
                let diagParity = (probeFrame + probeCoord.x + probeCoord.y) & 1u;
                subIdx = select(select(1u, 2u, localRay == 1u), select(0u, 3u, localRay == 1u), diagParity == 0u);
                bnCoord = vec2u(probeCoord.x >> 1u, probeCoord.y);
              } else {
                blockIdx = select(g1, g2, localRay == 3u);
                subIdx = ((probeCoord.x & 1u) + 2u * (probeCoord.y & 1u) + probeFrame + localRay) & 3u;
                bnCoord = vec2u(probeCoord.x >> 1u, probeCoord.y >> 1u);
              }
            } else {
              blockIdx = select(select(g0, g1, localRay == 1u), select(g2, g3, localRay == 3u), localRay >= 2u);
              subIdx = ((probeCoord.x & 1u) + 2u * (probeCoord.y & 1u) + probeFrame + localRay) & 3u;
              bnCoord = vec2u(probeCoord.x >> 1u, probeCoord.y >> 1u);
            }
            prioBits = 128u;
          } else {
            // Stratified 4x4 probe-tile ambient coverage: every 2x2 probe quad visits ALL remaining ambient coarse
            // blocks, and every 4x4 tile (Ring 1 + Ring 2) covers 100% of remaining ambient fine sub-cells!
            let remMask = (~guidedMask) & 0xffffu;
            let remBlocks = max(countOneBits(remMask), 1u);
            let sub2 = (probeCoord.x & 1u) | ((probeCoord.y & 1u) << 1u);
            let quad2 = ((probeCoord.x >> 1u) & 1u) | (((probeCoord.y >> 1u) & 1u) << 1u);
            let tile16 = sub2 + quad2 * 4u;
            let remRays = max(spp - 4u, 1u);
            let linearSlot = tile16 * remRays + (localRay - 4u) + probeFrame * remRays;
            let nth = linearSlot % remBlocks;
            blockIdx = gi_sc_g_nth_bit(remMask, nth);
            let blockPerm = (blockIdx * 3u) & 3u;
            subIdx = ((linearSlot / remBlocks) + blockPerm) & 3u;
            prioBits = 256u;
            bnCoord = vec2u(probeCoord.x >> 2u, probeCoord.y >> 2u);
          }
        }
        ` : ""}
      } else if prio.z != 0u {
        let top0 = prio.w & 15u;
        let top1 = (prio.w >> 4u) & 15u;
        let top2 = (prio.w >> 8u) & 15u;
        let top3 = (prio.w >> 12u) & 15u;
        if spp >= 16u {
          if localRay < 16u {
            let tier = localRay >> 2u;
            blockIdx = select(select(top0, top1, tier == 1u), select(top2, top3, tier == 3u), tier >= 2u);
            subIdx = localRay & 3u;
            prioBits = 128u;
          } else {
            var s0 = min(top0, top1);
            var s1 = max(top0, top1);
            var s2 = min(top2, top3);
            var s3 = max(top2, top3);
            let a0 = min(s0, s2);
            let a3 = max(s1, s3);
            let m0 = max(s0, s2);
            let m1 = min(s1, s3);
            let a1 = min(m0, m1);
            let a2 = max(m0, m1);
            let remRays = max(spp - 16u, 1u);
            let remIdx = localRay - 16u;
            let probePhase = gi_probe_mix32((probeCoord.x * 73856093u) ^ (probeCoord.y * 19349663u)) % 12u;
            let linearSlot = probeFrame * remRays + probePhase + remIdx;
            var rawB = linearSlot % 12u;
            if rawB >= a0 { rawB += 1u; }
            if rawB >= a1 { rawB += 1u; }
            if rawB >= a2 { rawB += 1u; }
            if rawB >= a3 { rawB += 1u; }
            blockIdx = rawB;
            let cycle = linearSlot / 12u;
            let bHash = gi_probe_mix32((probeCoord.x * 19349663u) ^ (probeCoord.y * 83492791u) ^ (blockIdx * 2654435761u));
            subIdx = (cycle + (bHash & 3u)) & 3u;
            prioBits = 256u;
          }
        } else {
          if localRay < 4u {
            ${is4x4 ? `
            blockIdx = select(select(top0, top1, localRay == 1u), select(top2, top3, localRay == 3u), localRay >= 2u);
            subIdx = 0u;
            ` : `
            let isSecond = localRay >= 2u;
            let subRay = localRay & 1u;
            blockIdx = select(top0, top1, isSecond);
            let diagParity = (probeFrame + probeCoord.x + probeCoord.y + select(0u, 1u, isSecond)) & 1u;
            subIdx = select(select(1u, 2u, subRay == 1u), select(0u, 3u, subRay == 1u), diagParity == 0u);
            `}
            prioBits = 128u;
          } else {
            ${is4x4 ? `
            var s0 = min(top0, top1);
            var s1 = max(top0, top1);
            var s2 = min(top2, top3);
            var s3 = max(top2, top3);
            let a0 = min(s0, s2);
            let a3 = max(s1, s3);
            let m0 = max(s0, s2);
            let m1 = min(s1, s3);
            let a1 = min(m0, m1);
            let a2 = max(m0, m1);
            let remRays = max(spp - 4u, 1u);
            let remIdx = localRay - 4u;
            let probePhase = gi_probe_mix32((probeCoord.x * 73856093u) ^ (probeCoord.y * 19349663u)) % 12u;
            let linearSlot = probeFrame * remRays + probePhase + remIdx;
            var rawB = linearSlot % 12u;
            if rawB >= a0 { rawB += 1u; }
            if rawB >= a1 { rawB += 1u; }
            if rawB >= a2 { rawB += 1u; }
            if rawB >= a3 { rawB += 1u; }
            blockIdx = rawB;
            subIdx = 0u;
            ` : `
            let lo = min(top0, top1);
            let hi = max(top0, top1);
            let remRays = max(spp - 4u, 1u);
            let remIdx = localRay - 4u;
            let sub2p = (probeCoord.x & 1u) | ((probeCoord.y & 1u) << 1u);
            let quad2p = ((probeCoord.x >> 1u) & 1u) | (((probeCoord.y >> 1u) & 1u) << 1u);
            let tile16p = sub2p + quad2p * 4u;
            let linearSlot = select(
              tile16p * remRays + remIdx + probeFrame * remRays,
              probeFrame * remRays + (gi_probe_mix32((probeCoord.x * 73856093u) ^ (probeCoord.y * 19349663u)) % 14u) + remIdx,
              revertEnergyPrio
            );
            var rawB = linearSlot % 14u;
            if rawB >= lo { rawB += 1u; }
            if rawB >= hi { rawB += 1u; }
            blockIdx = rawB;
            let cycle = linearSlot / 14u;
            let blockPermP = select((blockIdx * 3u) & 3u, gi_probe_mix32((probeCoord.x * 19349663u) ^ (probeCoord.y * 83492791u) ^ (blockIdx * 2654435761u)) & 3u, revertEnergyPrio);
            subIdx = (cycle + blockPermP) & 3u;
            bnCoord = vec2u(probeCoord.x >> 2u, probeCoord.y >> 2u);
            `}
            prioBits = 256u;
          }
        }
      } else if spp >= 16u {
        // Exact 1x2 / 2x1 checkerboard complementarity: every orthogonal neighbor pair covers 64/64 fine
        // octahedral cells on Frame 1 of rapid camera whips (zero column-duplicate collisions).
        let spatialHalf = (probeCoord.x ^ probeCoord.y) & 1u;
        let subStride = select(0u, 2u, localRay >= 16u);
        subIdx = ((probeFrame & 1u) ^ spatialHalf) + subStride;
      } else {
        // Exact Latin-tile 4x2 / 2x4 stratification (branchless bitwise, 0 B scratch):
        // halfIdx splits the 16 coarse 2x2 blocks across adjacent checkerboard probes, and
        // latinSub = (x + 2*(y>>1) + (f>>1) + blockPerm) & 3 visits all 4 distinct sub-cells inside
        // EVERY 4x2 and 2x4 probe tile -> 64/64 fine octahedral cells covered with 0 collisions on Frame 1!
        let halfIdx = (probeCoord.x ^ probeCoord.y ^ probeFrame) & 1u;
        let probePhase = gi_probe_mix32((probeCoord.x * 73856093u) ^ (probeCoord.y * 19349663u));
        let intraShift = (probePhase >> 1u) & 7u;
        let slotInHalf = ((localRay & 7u) + intraShift) & 7u;
        let sRow = slotInHalf >> 1u;
        let sCol = ((slotInHalf & 1u) << 1u) | ((sRow ^ halfIdx) & 1u);
        blockIdx = (sRow << 2u) | sCol;
        let blockPerm = (blockIdx * 3u) & 3u;
        subIdx = (probeCoord.x + 2u * (probeCoord.y >> 1u) + (probeFrame >> 1u) + blockPerm) & 3u;
      }
      let bx = blockIdx & 3u;
      let by = blockIdx >> 2u;
      let ox = ${is4x4 ? "bx" : "bx * 2u + (subIdx & 1u)"};
      let oy = ${is4x4 ? "by" : "by * 2u + (subIdx >> 1u)"};
      var cellIdx = oy * GI_OCT_SIZE + ox;

      let revertEnergyTrace = (gi_probe_params.prevDims.w & 1024u) != 0u;
      // Index 1-spp blue noise on the EXACT active sub-lattice tracing cellIdx:
      // - world guiding (prio.z >= 2u): bnCoord already matched to exact active sub-lattice above!
      // - uniform 8 spp (4x2 Latin tile): (x >> 2, y >> 1) -> adjacent probes tracing cellIdx are 1 texel apart!
      // - uniform 32 spp (2x1 checkerboard): (x >> 1, y) -> adjacent probes tracing cellIdx are 1 texel apart!
      // - screen prio-traced blocks (every probe traces): raw probeCoord.
      if prio.z < 2u && !(prio.z == 1u && prioBits == 256u && spp < 16u && !revertEnergyTrace) {
        bnCoord = select(
          select(vec2u(probeCoord.x >> 2u, probeCoord.y >> 1u), vec2u(probeCoord.x >> 1u, probeCoord.y), spp >= 16u),
          probeCoord,
          prioBits == 128u
        );
      }
      if revertEnergyTrace {
        bnCoord = probeCoord;
      }
      let jitter = gi_probe_blue_noise(bnCoord, cellIdx, probeFrame);
      let subPos = select(clamp(jitter, vec2f(0.005), vec2f(0.995)), clamp(jitter, vec2f(0.08), vec2f(0.92)), revertEnergyTrace);
      let octE = ((vec2f(f32(ox), f32(oy)) + subPos) / f32(GI_OCT_SIZE)) * 2.0 - vec2f(1.0);
      // M3 exact within-cell cosine-solid-angle importance weight:
      // Uniform (ex, ey) sampling over-weights 0-deg cell corners (cos*J = 0.50) vs 45-deg corners (cos*J = 1.00)
      // by up to 1.74x in 4x4 cells. Packing w_cell = (cos*J) / avg(cos*J) into free bits 9..15 of ray_dirs lets
      // oct_temporal weight alpha linearly by w_cell -> exact 1.0000 stationary mean AND 0 variance in white furnace.
      let tRay = vec2f(octE.x + octE.y, octE.x - octE.y) * 0.5;
      let zRay = max(1.0 - abs(tRay.x) - abs(tRay.y), 0.0);
      let vRay2 = max(dot(vec3f(tRay, zRay), vec3f(tRay, zRay)), 1.0e-6);
      let rayCosJac = (0.5 * zRay) / (vRay2 * vRay2);
      let avgCosJac = max(GI_OCT_CELL_MOMENTS[cellIdx].z / GI_OCT_CELL_AREA, 1.0e-4);
      let relCosW = select(clamp(rayCosJac / avgCosJac, 0.0, 4.0), 1.0, revertEnergyTrace);
      var wCode = min(u32(round(relCosW * 31.75)), 127u) << 9u;
      var localDir = gi_hemi_oct_decode(octE);
      if localDir.z < 0.03 {
        localDir = normalize(vec3f(localDir.xy, 0.03));
      }
      ${balancedCurrent?`if useBalanced {
        localDir=gi_balanced_direction(probeIdx,frame,localRay-4u);
        let e=gi_hemi_oct_encode(localDir);
        let cell=vec2u(clamp((e*0.5+vec2f(0.5))*8.0,vec2f(0.0),vec2f(7.999999)));
        cellIdx=cell.y*8u+cell.x;prioBits=384u;
        // This proposal is uniform solid angle conditional on its cell,
        // so the historical cosine estimator needs cos/(M_z/Omega).
        let m=GI_OCT_CELL_MOMENTS[cellIdx];
        let weight=localDir.z/max(m.z/m.w,1e-6);
        wCode=min(u32(round(clamp(weight,0.0,4.0)*31.75)),127u)<<9u;
      }`:""}
      // Actual independent cosine observation, including rigid dynamic
      // receivers. Current source attachment is validated by gather/apply.
      let brickEdge=(gi_probe_params.prevDims.w&8388608u)!=0u&&localRay==0u;
      if brickEdge {
        localDir=gi_probe_brick_direction(probeIdx,frame);
        let e=gi_hemi_oct_encode(localDir);
        let f=clamp((e*.5+vec2f(.5))*f32(GI_OCT_SIZE),vec2f(0.0),vec2f(f32(GI_OCT_SIZE)-.0001));
        let c=vec2u(f);cellIdx=c.y*GI_OCT_SIZE+c.x;prioBits=0u;wCode=32u<<9u;
      }
      let basis = gi_probe_basis(n);
      rayDir = normalize(basis * localDir);

      // G7 Layer 2 two-stage safe ray origin:
      // 1) Screen HiZ trace uses tight depth-adaptive bias (0.010..0.030 m; gi_screen_trace already requires
      //    deltaPx >= 2 px against self-hit) so low 8 cm curbs/metallic ramp rims stay visible to floor probes.
      // 2) On immediate near-field screen miss (lastClearScreenT == 0), SDF handoff uses 0.072 m
      //    normal bias + 0.015 m ray advance (strictly > 0.06 m fine SDF hit threshold to prevent
      //    t=0 self-intersection while 28% tighter than 0.10 m against thin-corner punching).
      let cwbvh8Active = (gi_probe_params.prevDims.w & 2048u) != 0u;
      let screenBias = clamp(0.010 + 0.002 * geom.positionDepth.w, 0.010, 0.030);
      let screenOrigin = geom.positionDepth.xyz + n * screenBias;
      var startT=0.0;
      if brickEdge{
        let cwbvhBias=clamp(0.008+0.0005*geom.positionDepth.w,0.008,0.025);
        safeOrigin=geom.positionDepth.xyz+n*cwbvhBias;
        startT=cwbvhBias;isMiss=true;missReason=0u;
      }else{
      let hit = gi_screen_trace(
        screenOrigin,
        rayDir,
        48.0,
        gi_probe_params.dims.xy,
        i32(gi_probe_params.cfg.w),
        gi_cam.view_matrix,
        gi_cam.view_projection_matrix,
        gi_cam.view_projection_matrix_inverse,
        gi_cam.projection_matrix_inverse,
        gi_full_depth,
        gi_nearest_depth,
        cwbvh8Active
      );
      var acceptScreenHit = hit.hit&&(gi_probe_params.prevDims.w&67108864u)==0u;
      var finalReason = hit.missReason;
      if acceptScreenHit {
        let uv = (vec2f(hit.hitPixel) + vec2f(0.5)) / vec2f(gi_probe_params.dims.xy);
        hitWorld = gi_screen_unproject(uv, hit.hitZ, gi_cam.view_projection_matrix_inverse);
        hitNormal = gi_screen_surface_normal(
          hit.hitPixel,
          hit.hitZ,
          hitWorld,
          vec2i(gi_probe_params.dims.xy),
          gi_cam.view_projection_matrix_inverse,
          gi_cam.view_matrix_inverse[3].xyz,
          gi_full_depth
        );
        // M3 thin-shelf / backface screen-hit guard: when CWBVH-8 is active, reject grazing or back-facing
        // screen hits (e.g. rays aimed at the sunlit off-screen top of a 5 cm shelf hitting its shadowed front edge)
        // and hand off to exact triangle traversal in Merged-CWBVH-8.
        if cwbvh8Active && dot(hitNormal, rayDir) >= -0.05 {
          acceptScreenHit = false;
          finalReason = 9u;
        }
        // M3 dynamic screen-hit bypass: moving Plane-2 meshes fail static PrevLit depth reprojection and are
        // STATE_VOID in SHaRC (otherwise dropping all on-screen dynamic bounce as UNKNOWN). Hand hits on active
        // dynamic instances directly to exact CWBVH-8 cKind == 2u shading (0 extra cost on static pixels).
        if acceptScreenHit && cwbvh8Active && (gi_probe_params.prevDims.w & 4096u) == 0u && (gi_probe_params.prevDims.w&33554432u)==0u {
          let hitRawId = textureLoad(gi_screen_instance_id, hit.hitPixel, 0).x;
          if hitRawId > 0u && hitRawId < 0xff000000u {
            let hitPhysSlot = hitRawId - 1u;
            let hDynW = hitPhysSlot >> 5u;
            if hDynW < arrayLength(&gi_phys_dynamic_mask) &&
               (gi_phys_dynamic_mask[hDynW] & (1u << (hitPhysSlot & 31u))) != 0u {
              acceptScreenHit = false;
              finalReason = 10u;
            }
          }
        }
      }
      // The opaque screen depth cannot certify a ray crossing actual Glass.
      // Use the same original CWBVH start (no screen advance) and a
      // conservative upper segment length to the accepted screen point.
      let originalWorldStart=geom.positionDepth.xyz+n*clamp(0.008+0.0005*geom.positionDepth.w,0.008,0.025);
      let opticalRisk=(gi_probe_params.prevDims.w&33554432u)==0u&&gi_probe_may_cross_optical(originalWorldStart,rayDir,select(512.0,length(hitWorld-originalWorldStart)+screenBias,acceptScreenHit));
      if opticalRisk{acceptScreenHit=false;finalReason=11u;}
      if acceptScreenHit {
        screenHitDist = min(length(hitWorld - geom.positionDepth.xyz), GI_OCT_DIST_MAX_HIT);
        screenPixel=u32(hit.hitPixel.y)*gi_probe_params.dims.x+u32(hit.hitPixel.x);
        isScreenHit = true;
      } else {
        if cwbvh8Active||opticalRisk {
          // M3 Merged-CWBVH-8 exact triangle handoff: cm-scale bias (0.8..2.5 cm) eliminates 5 cm thin-wall/louver
          // punch-through and self-intersection without coarse SDF stand-off.
          let cwbvhBias = clamp(0.008 + 0.0005 * geom.positionDepth.w, 0.008, 0.025);
          safeOrigin = geom.positionDepth.xyz + n * cwbvhBias;
        } else {
          let screenAdvanced = length(hit.safeWorldOrigin - screenOrigin) > 0.06;
          let handoffNormalDist = dot(hit.safeWorldOrigin - geom.positionDepth.xyz, n);
          // Inside fine SDF (+-8.05 m, 0.10 m voxel, hitEps=0.06 m): tight 0.095 m bias avoids thin-corner punch.
          // Outside fine SDF (> 7.5 m, coarse 0.50 m voxel, hitEps=0.17 m): 0.21 m bias prevents step-0 self-hit without closing arches.
          let outsideFine = geom.positionDepth.w > 7.5;
          let clearBias = select(0.085, 0.20, outsideFine);
          let minBias = select(0.095, 0.21, outsideFine);
          let clearSafeOrigin = hit.safeWorldOrigin + n * max(0.0, clearBias - handoffNormalDist);
          safeOrigin = select(geom.positionDepth.xyz + n * minBias + rayDir * 0.025, clearSafeOrigin, screenAdvanced);
        }
        missReason = hit.missReason | (finalReason << 8u) | (hit.steps << 16u) | (hit.selfAdvance << 24u);
        startT = min(length(safeOrigin - geom.positionDepth.xyz), GI_OCT_DIST_MAX_HIT);
        isMiss = true;
      }
      }
      let packedStartT = pack2x16float(vec2f(0.0, startT)) & 0x7fff0000u;
      gi_probe_ray_dirs[rayBufIdx] = cellIdx | 64u | prioBits | wCode | packedStartT;
    } else {
      gi_probe_ray_dirs[rayBufIdx] = 0u;
    }
  }
${compactEmit}
}
`;
}

/** Pass 2-Prep: 1-workgroup 64-bin direction prefix sum + indirect dispatch builder. */
export function giScreenProbePrepareWgsl(): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> gi_probe_counters: array<u32>;
@group(0) @binding(1) var<storage, read_write> gi_probe_indirect: array<u32>;

var<workgroup> wg_scan: array<u32, 64>;

@compute @workgroup_size(64)
fn gi_screen_probe_prepare(@builtin(local_invocation_index) lid: u32) {
  let count = gi_probe_counters[4u + lid];
  wg_scan[lid] = count;
  workgroupBarrier();
  for (var stride = 1u; stride < 64u; stride <<= 1u) {
    let add = select(0u, wg_scan[lid - stride], lid >= stride);
    workgroupBarrier();
    wg_scan[lid] += add;
    workgroupBarrier();
  }
  gi_probe_counters[68u + lid] = wg_scan[lid] - count;

  if lid == 0u {
    let missCount = gi_probe_counters[0];
    let hitCount = gi_probe_counters[1];
    // Indirect args 0 (offset 0): miss sort & world trace (workgroup_size 64)
    gi_probe_indirect[0] = (missCount + 63u) / 64u;
    gi_probe_indirect[1] = 1u;
    gi_probe_indirect[2] = 1u;
    gi_probe_indirect[3] = missCount;
    // Indirect args 1 (offset 16 B): screen hit resolve (workgroup_size 64)
    gi_probe_indirect[4] = (hitCount + 63u) / 64u;
    gi_probe_indirect[5] = 1u;
    gi_probe_indirect[6] = 1u;
    gi_probe_indirect[7] = hitCount;
  }
}
`;
}

/** Pass 2-Sort (V2-W3): 64-bin octahedral world-ray direction scatter for L1-coherent SDF marching. */
export function giScreenProbeSortMissesWgsl(): string {
  return /* wgsl */ `
${SHARED_STRUCTS_WGSL}

@group(0) @binding(0) var<storage, read> gi_probe_ray_queue: array<GiScreenProbeQueueItem>;
@group(0) @binding(1) var<storage, read_write> gi_probe_counters: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> gi_probe_sorted_miss_queue: array<GiScreenProbeQueueItem>;

var<workgroup> wg_bin_cnt: array<atomic<u32>, 64>;
var<workgroup> wg_bin_base: array<u32, 64>;

@compute @workgroup_size(64)
fn gi_screen_probe_sort_misses(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  atomicStore(&wg_bin_cnt[lid], 0u);
  workgroupBarrier();

  let missCount = atomicLoad(&gi_probe_counters[0]);
  let qLen = arrayLength(&gi_probe_ray_queue);
  let valid = id.x < missCount && id.x < qLen;
  var item = GiScreenProbeQueueItem(vec3f(0.0), 0u, vec3f(0.0, 1.0, 0.0), 0u);
  var bin = 0u;
  var localOff = 0u;
  if valid {
    item = gi_probe_ray_queue[id.x];
    bin = gi_probe_dir_bin64(item.vector);
    localOff = atomicAdd(&wg_bin_cnt[bin], 1u);
  }
  workgroupBarrier();

  let c = atomicLoad(&wg_bin_cnt[lid]);
  if c > 0u {
    wg_bin_base[lid] = atomicAdd(&gi_probe_counters[68u + lid], c);
  }
  workgroupBarrier();

  if valid {
    let dst = wg_bin_base[bin] + localOff;
    if dst < qLen {
      gi_probe_sorted_miss_queue[dst] = item;
    }
  }
}
`;
}

/** Pass 2B0 (M3): Indirect Merged-CWBVH-8 exact-triangle trace over the 64-bin direction-sorted miss queue.
 * 2 bind groups, 14 storage buffers (<= 16), 3.5 KiB LDS (<= 16 KiB). Traces closest-hit opaque/alpha triangles
 * at cm-scale bias (zero 5 cm thin-wall/louver leak) and evaluates exact CWBVH-8 sun shadows + material surfaceMeta
 * for dynamic instances (deleting hardcoded amb.diffuse * 0.35 fake fill). */
/** Audit-only high-word receipt (ordinary shader generation does not include
 * any counter operations). High 14 bits are reserved only in the oracle
 * variant; low 18 preserve kind and <=65535 actual material slot. */
export function decodeGiWorldTraversalAudit(word:number) {
  return {kind:word&3,materialSlot:(word>>>2)&65535,calls:(word>>>18)&31,reasons:(word>>>23)&31,cached:word>>>28};
}
export function giScreenProbeWorldTraceCwbvh8Wgsl(replay:boolean|null=null,audit=false,withWpo=false,canonicalFirst=false,currentFieldWgsl=""): string {
  if(currentFieldWgsl&&!canonicalFirst)throw new Error("current GI field requires canonical first facts");
  return /* wgsl */ `
${SHARED_STRUCTS_WGSL}
${giDynamicBounceMathWgsl()}

struct GiScreenProbeCwbvhHit {
  info: vec4u, // x = kind (0=fallback_sdf, 1=hit_static, 2=hit_dynamic, 3=miss_sky) | (matSlot << 2u), y = oct16(hitN), z = bitcast(hitT), w = oct16(indN) on dynamic hits
  surf: vec4u, // surfaceMeta on dynamic hits; w = dSunVis (b0) | indKind (b1..2) | f16(indT) (b16..31)
}

struct GiScreenProbeWorldSun {
  sunDirection: vec4f,
  sunIrradiance: vec4f,
  referenceCamera: vec4f,
}

@group(0) @binding(0) var<storage, read> gi_probe_ray_queue: array<GiScreenProbeQueueItem>;
@group(0) @binding(1) var<storage, read> gi_probe_counters: array<u32>;
@group(0) @binding(2) var<storage, read_write> gi_probe_cwbvh_hits: array<GiScreenProbeCwbvhHit>;
@group(0) @binding(3) var<storage, read> gi_dynamic_mask: array<u32>;
@group(0) @binding(4) var<uniform> gi_probe_world_sun: GiScreenProbeWorldSun;


${canonicalFirst?`${GI_SCENE_RAY_WGSL}
@group(0) @binding(5) var<storage,read> gi_primary_facts:array<u32>;
${giCompactFactArenaWgsl("gi_primary_facts")}`:""}
${currentFieldWgsl}
${replay===null&&!canonicalFirst?giCwbvh8RefractTraceInlineWgsl(64, 1, true, 10, { leanOpaque: true, needGeoAttrs: false, allowAnyHit: true, withWpo }):giCwbvh8RefractTraceCore8InlineWgsl(64,1,undefined,canonicalFirst,withWpo)}
${replay===null?"":giInlineShadowAlphaReplayWgsl(replay,4)}

${GI_SOURCE_EXACT_TAG_WGSL}
@compute @workgroup_size(64)
fn gi_screen_probe_world_trace_cwbvh8(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let workIndex=${replay===null?"id.x":"replay_begin(id.x)"};
  let count = gi_probe_counters[0];
  if workIndex >= count || workIndex >= arrayLength(&gi_probe_ray_queue) || workIndex >= arrayLength(&gi_probe_cwbvh_hits) {
    return;
  }
  let item = gi_probe_ray_queue[workIndex];
  ${audit?`let auditPrior=${replay===true?'gi_probe_cwbvh_hits[workIndex].info.x':'0u'};
  var auditCalls=(auditPrior>>18u)&31u;
  var auditReasons=(auditPrior>>23u)&31u;
  var auditCached=auditPrior>>28u;`:''}
  let opaqueRayMask = ${GI_CWBVH8_MASK_OPAQUE}u | ${GI_CWBVH8_MASK_ALPHA_OMM}u;
  var curRayMask = opaqueRayMask | ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u;
  var out: GiScreenProbeCwbvhHit;
  out.info = vec4u(0u);
  out.surf = vec4u(0u);
  var waiting=false;

  // Single rfr_trace_ray call site (zero DXC multi-inlining compile stall / VGPR bloat):
  // primaryPhase = true: closest-hit primary miss ray (includes 1-step White-Furnace-conserving
  //   colored-glass transmission tint when crossing a Transparent dielectric, zero cost on opaque scenes);
  // static hits: optional thin-wall T-junction guard, then break;
  // dynamic hits: optional sun shadow ray + 1-bounce cosine-weighted indirect continuation ray.
  let worldTraceFlags = bitcast<u32>(gi_probe_world_sun.sunDirection.w);
  let revertEnergyProbeTrace = (worldTraceFlags & 1u) != 0u;
  var curRo = item.point;
  var curRd = item.vector;
  var curTMax = 512.0;
  var isAnyHit = false;
  var primaryPhase = true;
  var stepIsWallCheck = false;
  var dynPhase = 0u; // 1u = sun shadow ray, 2u = 1-bounce indirect continuation ray

  var savedHitP = vec3f(0.0);
  var savedHitN = vec3f(0.0, 1.0, 0.0);
  var dynBounceDir = vec3f(0.0, 1.0, 0.0);
  var savedS = ${GI_SURFACE_CACHE_S0};
  for (var step = 0u; step < 4u; step++) {
    let curTMin = select(0.004, 0.0005, stepIsWallCheck);
    // The tangent guard is geometric visibility, even for non-shadow-casting surfaces.
    // Only the direct sun shadow query restricts the scene to authored shadow casters.
    let requireShadowCaster = isAnyHit && !stepIsWallCheck;
    if !isAnyHit{curRayMask=opaqueRayMask|${GI_CWBVH8_MASK_TRANSPARENT_TINT}u;}
    ${audit?`let wasCached=${replay===true?'(replay_journal[id.x*REPLAY_STRIDE].y&(1u<<step))!=0u':'false'};
    if wasCached {auditCached=min(auditCached+1u,15u);}else{
      auditCalls=min(auditCalls+1u,31u);
      let reason=select(select(8u,16u,dynPhase==2u),4u,stepIsWallCheck);
      auditReasons|=select(reason,select(2u,1u,step==0u),primaryPhase);
    }`:''}
    ${replay===null?(canonicalFirst?`var hit:GiCwbvh8RefractHit;${currentFieldWgsl?`var fact:GiSceneHitFact;if step==0u{fact=gi_compact_fact_load(workIndex,gi_compact_hit_capacity());hit=gi_compact_hit_to_rfr(fact,curRd);}else{hit=rfr_trace_ray(curRo,curRd,curTMin,curTMax,curRayMask,0xffffffffu,false,isAnyHit,requireShadowCaster,lid);}`:`if step==0u{let fact=gi_compact_fact_load(workIndex,gi_compact_hit_capacity());hit=gi_compact_hit_to_rfr(fact,curRd);}else{hit=rfr_trace_ray(curRo,curRd,curTMin,curTMax,curRayMask,0xffffffffu,false,isAnyHit,requireShadowCaster,lid);}`}`:`let hit = rfr_trace_ray(curRo, curRd, curTMin, curTMax, curRayMask, 0xffffffffu, false, isAnyHit, requireShadowCaster, lid);`):`let exact=replay_query(id.x,workIndex,step,curRo,curRd,curTMin,curTMax,curRayMask,isAnyHit,requireShadowCaster,0.0,lid);let hit=exact.hit;waiting=exact.waiting;`}
    // An unresolved follow-up cannot qualify the original bounce, wall guard, or direct visibility.
    if !hit.hit && !hit.escaped { out.info=vec4u(0u); out.surf=vec4u(0u); break; }
    if !primaryPhase&&!isAnyHit&&hit.hit&&(${replay===null&&!canonicalFirst?"shi_instances[hit.ordinal].flags":"shi_inst_flags(hit.ordinal)"}&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u{out.info=vec4u(0u);out.surf=vec4u(0u);break;}
    if primaryPhase {
      if hit.hit {
        let isTransHit = (${replay===null&&!canonicalFirst?"shi_instances[hit.ordinal].flags":"shi_inst_flags(hit.ordinal)"} & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u;
        if isTransHit{
          let sourceFlags=${replay===null&&!canonicalFirst?"shi_instances[hit.ordinal].flags":"shi_inst_flags(hit.ordinal)"};
          out.info=vec4u(0u,hit.matSlot,bitcast<u32>(hit.hitT),hit.origTriIdx);
          out.surf=vec4u(hit.ordinal,u32((sourceFlags&${GPU_INSTANCE_FLAGS.AuthoredEmitterPlacement}u)!=0u),0u,0x474c4153u);break;
        }
        primaryPhase = false;
        // Reject single-sided backface hits (!hit.frontFacing) so screen probes never seed inside-out cells
        // inside closed spheres/walls while keeping DoubleSided thin foliage/curtains active on both sides.
        if !hit.frontFacing {
          break;
        }
        if ((worldTraceFlags&32u)!=0u${currentFieldWgsl?"||true":""})&&hit.matSlot<${replay===null&&!canonicalFirst?"arrayLength(&shi_optics)":"shi_optics_count()"}{
          let sourceTag=${replay===null&&!canonicalFirst?"shi_optics[hit.matSlot]":"shi_load_optics(hit.matSlot)"}.optMeta.y;
          if gi_source_requires_exact_tag(sourceTag){
            out.info=vec4u(0u,hit.matSlot,bitcast<u32>(hit.hitT),hit.origTriIdx);
            out.surf=vec4u(hit.ordinal,sourceTag,0u,${GI_F90_DEFERRED_TAG}u);break;
          }
        }
        let totalHitT = hit.hitT;
        let hitN = select(hit.worldNormal, -hit.worldNormal, dot(hit.worldNormal, item.vector) > 0.0);
        let dynWord = hit.ordinal >> 5u;
        let isDynamic = dynWord < arrayLength(&gi_dynamic_mask) &&
          (gi_dynamic_mask[dynWord] & (1u << (hit.ordinal & 31u))) != 0u;
        ${currentFieldWgsl?`// Only the actual current canonical hit and broad source-owned field may
        // avoid the separate tangent guard / dynamic visibility work.
        let fieldPoint=item.point+item.vector*totalHitT;
        let field=gi_current_lighting_field(fieldPoint,hitN,fact.identity,fact.geometry,bitcast<u32>(gi_probe_world_sun.sunIrradiance.w));
        if hit.matSlot<shi_optics_count()&&field.valid&&field.outgoingValid&&field.mediumQualified&&all(field.outgoingRadiance>=vec3f(0.0))&&all(field.outgoingRadiance<vec3f(65000.0)){
          out.info=vec4u(1u|(hit.matSlot<<2u),pack2x16snorm(gi_probe_oct_encode(hitN)),bitcast<u32>(totalHitT),0u);
          out.surf=vec4u(bitcast<vec3u>(field.outgoingRadiance),${GI_CURRENT_FIELD_OUTGOING_TAG}u);break;
        }`:""}
        let kind = select(1u, 2u, isDynamic);
        out.info = vec4u(
          kind | (hit.matSlot << 2u),
          pack2x16snorm(gi_probe_oct_encode(hitN)),
          bitcast<u32>(totalHitT),
          0u
        );
        if isDynamic {
          if hit.matSlot < ${replay===null&&!canonicalFirst?"arrayLength(&shi_optics)":"shi_optics_count()"} {
            out.surf = ${replay===null&&!canonicalFirst?"shi_optics[hit.matSlot]":"shi_load_optics(hit.matSlot)"}.surfaceMeta;
          }
          let sourceCode=out.surf.w>>24u;
          out.surf.w = select(0u,sourceCode<<3u,sourceCode>=1u&&sourceCode<=3u)|select(0u,32u,sourceCode==255u&&out.surf.z==0u);
          savedHitP = item.point + item.vector * totalHitT;
          savedHitN = hitN;
          let dynSeed = (item.rayIndex * 747796405u) ^
            bitcast<u32>(item.vector.x) ^
            (bitcast<u32>(item.vector.y) * 2654435761u) ^
            (bitcast<u32>(item.vector.z) * 2246822519u);
          dynBounceDir = gi_dyn_cosine_sample(hitN, dynSeed);
          let sunDir = gi_probe_world_sun.sunDirection.xyz;
          let hasSun = any(gi_probe_world_sun.sunIrradiance.xyz > vec3f(0.0));
          curRayMask = opaqueRayMask;
          if hasSun && dot(hitN, sunDir) > 0.0 {
            dynPhase = 1u;
            curRo = savedHitP + savedHitN * 0.015;
            curRd = sunDir;
            curTMax = 512.0;
            isAnyHit = true;
            continue;
          }
          dynPhase = 2u;
          curRo = savedHitP + savedHitN * 0.015;
          curRd = dynBounceDir;
          curTMax = 256.0;
          isAnyHit = false;
          continue;
        } else if !revertEnergyProbeTrace {
          let hitP = item.point + item.vector * totalHitT + hitN * 0.001;
          let distCam = length(hitP - gi_probe_world_sun.referenceCamera.xyz);
          let lod = u32(clamp(floor(log2(max(distCam, ${GI_SURFACE_CACHE_D0}) / ${GI_SURFACE_CACHE_D0})), 0.0, 4.0));
          let s = ${GI_SURFACE_CACHE_S0} * exp2(f32(lod));
          let cellCenter = (floor(hitP / s) + vec3f(0.5)) * s;
          let toCenter = cellCenter - hitP;
          let tanToCenter = toCenter - dot(toCenter, hitN) * hitN;
          let tanLen = length(tanToCenter);
          if lod < 2u && tanLen > max(0.015, s * 0.04) {
            let tangentOrigin = hitP + hitN * 0.012;
            let tangentDirection = tanToCenter / tanLen;
            stepIsWallCheck = true;
            savedHitP = hitP;
            savedHitN = hitN;
            savedS = s;
            curRo = tangentOrigin;
            curRd = tangentDirection;
            curTMax = tanLen;
            curRayMask = opaqueRayMask;
            // Any-hit short-circuits on the first thin-wall triangle inside tanLen (~2x faster than full closest-hit);
            // escapeDir = -curRd points strictly away from the wall toward the open half of the surface.
            isAnyHit = true;
            continue;
          }
        }
      } else if hit.escaped {
        out.info = vec4u(3u, 0u, 0u, 0u);
      }
      break;
    } else if stepIsWallCheck {
      if hit.hit {
        let escapeDir = -curRd;
        let absE = abs(escapeDir);
        let pDivS = savedHitP / savedS;
        let fracP = pDivS - floor(pDivS);
        var eComp = escapeDir.z;
        var fAxis = fracP.z;
        if absE.x >= absE.y && absE.x >= absE.z {
          eComp = escapeDir.x;
          fAxis = fracP.x;
        } else if absE.y >= absE.z {
          eComp = escapeDir.y;
          fAxis = fracP.y;
        }
        let distToFace = select(fAxis, 1.0 - fAxis, eComp >= 0.0) * savedS / max(abs(eComp), 0.35);
        let shift = min(distToFace + 0.015, savedS * 0.95);
        let safeP = savedHitP + escapeDir * shift;
        out.surf = vec4u(bitcast<u32>(safeP.x), bitcast<u32>(safeP.y), bitcast<u32>(safeP.z), 1u);
      }
      break;
    } else if dynPhase == 1u {
      // R2.02: Only proven-escaped shadow rays grant sun visibility; unresolved stays unlit.
      if hit.escaped {
        out.surf.w |= 1u;
      }
      dynPhase = 2u;
      curRo = savedHitP + savedHitN * 0.015;
      curRd = dynBounceDir;
      curTMax = 256.0;
      isAnyHit = false;
      continue;
    } else {
      if hit.hit && hit.frontFacing {
        let indDynW = hit.ordinal >> 5u;
        let indIsDyn = indDynW < arrayLength(&gi_dynamic_mask) &&
          (gi_dynamic_mask[indDynW] & (1u << (hit.ordinal & 31u))) != 0u;
        if !indIsDyn {
          let indN = select(hit.worldNormal, -hit.worldNormal, dot(hit.worldNormal, dynBounceDir) > 0.0);
          out.info.w = pack2x16snorm(gi_probe_oct_encode(indN));
          let indTHalf = pack2x16float(vec2f(min(hit.hitT, 65000.0), 0.0)) & 0xffffu;
          out.surf.w |= (1u << 1u) | (indTHalf << 16u);
        }
      } else if hit.escaped {
        out.surf.w |= (3u << 1u);
      }
      break;
    }
  }
  ${audit?`if out.info.x>=0x40000u {auditCalls=31u;} // receipt overflow is a hard oracle failure
  out.info.x=(out.info.x&0x3ffffu)|(auditCalls<<18u)|(auditReasons<<23u)|(auditCached<<28u);`:''}
  gi_probe_cwbvh_hits[workIndex] = out;
  ${replay===null?"":"if !waiting { replay_end(id.x); }"}
}
`;
}

/** Pass 2B1-CWBVH8 (M3): Ultra-lean Merged-CWBVH-8 hit shading + Surface Cache lookup (ZERO SDF bindings,
 * ZERO gi_world_trace_cone VGPR bloat). Evaluates static SHaRC radiance at exact cm-scale triangle hits and
 * exact OpenPBR surfaceMeta + CWBVH-8 sun shadows + local lights + 1-bounce indirect for dynamic hits (0 fake 0.35 fill). */
export function giScreenProbeWorldShadeCwbvh8Wgsl(physical = true,resolvedDynamicLocal=false,brickFeedback=false): string {
  return /* wgsl */ `
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${SHARED_STRUCTS_WGSL}
${giDynamicBounceMathWgsl()}
${giDynamicLocalLightEvalWgsl(2, 9, 10, 11)}
${giWorldEnvironmentWgsl(physical)}

struct GiScreenProbeCwbvhHit {
  info: vec4u,
  surf: vec4u,
}

@group(0) @binding(0) var<storage, read> gi_probe_ray_queue: array<GiScreenProbeQueueItem>;
@group(0) @binding(1) var<storage, read> gi_probe_counters: array<u32>;
@group(0) @binding(2) var<storage, read_write> gi_probe_ray_samples: array<vec2u>;
@group(0) @binding(3) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(4) var<storage, read> gi_probe_cwbvh_hits: array<GiScreenProbeCwbvhHit>;
${resolvedDynamicLocal?"@group(0) @binding(5) var<storage,read> gi_probe_dynamic_local:array<vec4f>;":""}
${brickFeedback?"@group(0) @binding(6) var<storage,read_write> gi_brick_ray_dirs:array<u32>;@group(0) @binding(7) var<storage,read_write> gi_brick_packets:array<vec4u>;":""}
fn gi_brick_mark_actual_edge(ray:u32,L:vec3f){
 ${brickFeedback?"if (gi_probe_params.prevDims.w&8388608u)!=0u&&ray<arrayLength(&gi_brick_ray_dirs)&&gi_probe_params.cfg.y>0u&&ray%gi_probe_params.cfg.y==0u&&all(L>=vec3f(0.0))&&all(L<=vec3f(3.402823466e38)){let at=(ray/gi_probe_params.cfg.y)*5u+3u;if at<arrayLength(&gi_brick_packets){gi_brick_packets[at]=vec4u(bitcast<vec3u>(L),0u);gi_brick_ray_dirs[ray]|=0x80000000u;}}":""}
}

fn gi_probe_unpack_rgb9e5(packed: u32) -> vec3f {
  if packed == 0u {
    return vec3f(0.0);
  }
  let scale = exp2(f32(i32((packed >> 27u) & 31u) - 24));
  return vec3f(f32(packed & 511u), f32((packed >> 9u) & 511u), f32((packed >> 18u) & 511u)) * scale;
}

@compute @workgroup_size(64)
fn gi_screen_probe_world_shade_cwbvh8(@builtin(global_invocation_id) id: vec3u) {
  let count = gi_probe_counters[0];
  if id.x >= count || id.x >= arrayLength(&gi_probe_ray_queue) || id.x >= arrayLength(&gi_probe_cwbvh_hits) {
    return;
  }
  let item = gi_probe_ray_queue[id.x];
  let curScale = gi_probe_scale_cur(gi_probe_params.exposureScale);
  let probeSunSpec = (gi_probe_params.prevDims.w & 512u) == 0u;
  let revertDynShading = (gi_probe_params.prevDims.w & 4096u) != 0u;
  let ch = gi_probe_cwbvh_hits[id.x];
  let cKind = ch.info.x & 3u;
  if cKind == 3u {
    if ch.info.w != 0u {
      let skyLo = max(gi_environment(item.point, item.vector), vec3f(0.0));
      gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(
        skyLo,
        GI_OCT_DIST_MAX_HIT,
        curScale
      );
      if (gi_probe_params.prevDims.w&16777216u)!=0u{gi_brick_mark_actual_edge(item.rayIndex,skyLo);}
      return;
    }
    // M3: pack exact escaping 3D sky ray direction into unused RGB lanes of sky-miss ray samples so
    // oct_spatial_sh evaluates physical Hillaire sky at the true mean escaping direction (not fixed dCenter).
    gi_probe_ray_samples[item.rayIndex] = vec2u(
      pack2x16float(item.vector.xy),
      pack2x16float(vec2f(item.vector.z, GI_OCT_DIST_SKY_VALUE))
    );
    ${brickFeedback?"if (gi_probe_params.prevDims.w&16777216u)!=0u&&gi_probe_params.cfg.y>0u&&item.rayIndex%gi_probe_params.cfg.y==0u{gi_brick_mark_actual_edge(item.rayIndex,gi_environment(item.point,item.vector));}":""}
    return;
  }
  if cKind != 1u && cKind != 2u {
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_unknown_sample();
    return;
  }
  let hitT = bitcast<f32>(ch.info.z);
  if cKind==1u&&(ch.surf.w==0x46533930u||ch.surf.w==${GI_CURRENT_FIELD_OUTGOING_TAG}u){
    gi_probe_ray_samples[item.rayIndex]=gi_probe_pack_ray_sample(bitcast<vec3f>(ch.surf.xyz),min(max(hitT,0.0),GI_OCT_DIST_MAX_HIT),curScale);
    gi_brick_mark_actual_edge(item.rayIndex,bitcast<vec3f>(ch.surf.xyz));
    return;
  }
  let hitN = gi_probe_oct_decode(unpack2x16snorm(ch.info.y));
  let hitP = item.point + item.vector * hitT + hitN * 0.001;
  if cKind == 2u {
    let sourceIndependent=(ch.surf.w>>3u)&3u;
    if sourceIndependent==3u {
      // A linked source needs the real dynamic ray material evaluator. Do
      // not substitute the legacy PBR summary or a fabricated valid sample.
      gi_probe_ray_samples[item.rayIndex]=gi_probe_pack_unknown_sample();return;
    }
    var sampleLo = vec3f(0.0);
    if !revertDynShading || sourceIndependent!=0u {
      let dAlb = unpack4x8unorm(ch.surf.x).rgb;
      let dEmissive = gi_probe_unpack_rgb9e5(ch.surf.y);
      let dSpec4 = unpack4x8unorm(ch.surf.z);
      let dF0 = dSpec4.rgb * dSpec4.rgb;
      let dRough = max(select(0.02,0.0,sourceIndependent!=0u), dSpec4.a * dSpec4.a);
      let dynMat = GiSurfaceCacheMaterialValue(dAlb, dEmissive, dF0, dRough,sourceIndependent,ee_cache_independent_energy(sourceIndependent,dRough),(ch.surf.w&32u)!=0u&&sourceIndependent==0u&&dSpec4.a==0.0&&all(dF0==vec3f(0.0)));
      let dynAlbedos = gi_surface_cache_eval_albedos(dynMat);
      let dNdotL = max(dot(hitN, gi_surface_cache_world.sunDirection.xyz), 0.0);
      let dSunVis = select(0.0, 1.0, (ch.surf.w & 1u) != 0u);
      var dSunLo = (dynAlbedos.directBounce / GI_SURFACE_CACHE_PI) * (gi_surface_cache_world.sunIrradiance.xyz * dSunVis * dNdotL);
      if sourceIndependent!=0u {
        let q=cache_authored_independent_directional_disk(sourceIndependent,dAlb,dF0,dRough,hitN,hitN,-item.vector,gi_surface_cache_world.sunDirection.xyz,0.00465);
        dSunLo=(q.diffuse+q.specular)*gi_surface_cache_world.sunIrradiance.xyz*dSunVis;
      }
      let dynSeed = (item.rayIndex * 747796405u) ^
        bitcast<u32>(item.vector.x) ^
        (bitcast<u32>(item.vector.y) * 2654435761u) ^
        (bitcast<u32>(item.vector.z) * 2246822519u);
      ${resolvedDynamicLocal?"var localIncident=GiDynLocalIncident(vec3f(0.0),false);if id.x<arrayLength(&gi_probe_dynamic_local){let q=gi_probe_dynamic_local[id.x];localIncident=GiDynLocalIncident(q.rgb,q.w>=0.0);}":"let localIncident=gi_dyn_eval_local_irradiance(hitP,hitN,dynSeed);"}
      if any(dynAlbedos.directBounce>vec3f(0.0))&&!localIncident.qualified{gi_probe_ray_samples[item.rayIndex]=gi_probe_pack_unknown_sample();return;}
      let dLocalLo=(dynAlbedos.directBounce/GI_SURFACE_CACHE_PI)*localIncident.irradiance;
      let indKind = (ch.surf.w >> 1u) & 3u;
      var dIndLo = vec3f(0.0);
      // A positive bounce requires actual support for this sampled direction.
      // A missing/unfinished hit cannot be replaced by hemispherical irradiance;
      // direct and emissive alone are only a partial sample in that case.
      if !any(dynAlbedos.bounce > vec3f(0.0)) {
        dIndLo = vec3f(0.0);
      } else if indKind == 1u {
        let indT = unpack2x16float(ch.surf.w >> 16u).x;
        let indN = gi_probe_oct_decode(unpack2x16snorm(ch.info.w));
        let wInd = gi_dyn_cosine_sample(hitN, dynSeed);
        let indP = item.point + item.vector * hitT + hitN * 0.015 + wInd * indT + indN * 0.001;
        var indRad = gi_world_radiance_probe_bilinear_only_demand(indP,indN,-wInd,0.0,GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
        if !indRad.ready {
          indRad = gi_world_radiance_probe_ex(indP, indN, -wInd, 0.0, 0u);
        }
        if indRad.ready {
          dIndLo = dynAlbedos.bounce * max(indRad.Lo, vec3f(0.0));
        } else {
          gi_probe_ray_samples[item.rayIndex]=gi_probe_pack_unknown_sample();return;
        }
      } else if indKind == 3u {
        let wInd = gi_dyn_cosine_sample(hitN, dynSeed);
        dIndLo = dynAlbedos.bounce * max(gi_environment(hitP, wInd), vec3f(0.0));
      } else {
        gi_probe_ray_samples[item.rayIndex]=gi_probe_pack_unknown_sample();return;
      }
      sampleLo = dEmissive + dSunLo + dLocalLo + dIndLo;
    } else {
      let rad = gi_world_radiance_bilinear_lookup(hitP, hitN);
      if rad.ready {
        sampleLo = rad.Lo;
      } else {
        gi_probe_ray_samples[item.rayIndex]=gi_probe_pack_unknown_sample();return;
      }
    }
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(
      sampleLo,
      min(max(hitT, 0.0), GI_OCT_DIST_MAX_HIT),
      curScale
    );
    return;
  }
  // Static exact-triangle hit: unified single-path Surface Cache lookup (zero duplicate DXC IR trees).
  let revertEnergyShade = (gi_probe_params.prevDims.w & 1024u) != 0u;
  let wallShifted = !revertEnergyShade && ch.surf.w != 0u;
  let queryP = select(hitP, bitcast<vec3f>(ch.surf.xyz), wallShifted);
  let viewDir = -item.vector;
  let sunSpecRough = select(0.0, 0.32, probeSunSpec);
  var rad = gi_world_radiance_probe_ex(queryP, hitN, viewDir, sunSpecRough, 1u | select(0u, 4u, wallShifted));
  if !rad.ready && !wallShifted && (gi_probe_params.prevDims.w & 128u) == 0u {
    rad = gi_world_radiance_probe_bilinear_only(queryP,hitN,viewDir,sunSpecRough);
  }
  if rad.ready {
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(
      rad.Lo,
      min(max(hitT, 0.0), GI_OCT_DIST_MAX_HIT),
      curScale
    );
  } else {
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_unknown_sample();
  }
}
`;
}

type GiProbeBroadMedium="none"|"air"|"fog";
function giProbeBroadMediumWgsl(mode:GiProbeBroadMedium,group=3):string{
 return mode==="none"?"":giBroadMediumWgsl(group,mode==="fog");
}
/** Current screen winners use their real source and true sampled direction.
 * Rejected screen events append to the original sorted miss buffer; a later
 * ordered pass transfers only actual unresolved events into the exact queue. */
export function giScreenProbeCurrentScreenWgsl(medium:GiProbeBroadMedium):string{return /* wgsl */`
${SHARED_STRUCTS_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
@group(0) @binding(0) var<storage,read> original:array<GiScreenProbeQueueItem>;
@group(0) @binding(1) var<storage,read_write> sorted:array<GiScreenProbeQueueItem>;
@group(0) @binding(2) var<storage,read_write> counts:array<atomic<u32>>;
@group(0) @binding(3) var<storage,read_write> samples:array<vec2u>;
@group(0) @binding(4) var<uniform> gi_probe_params:GiScreenProbeParams;
@group(0) @binding(5) var<storage,read> probes:array<GiScreenProbeGeometry>;
@group(0) @binding(6) var ids:texture_2d<u32>;
@group(0) @binding(7) var gb2:texture_2d<u32>;
@group(0) @binding(8) var<storage,read> ordinals:array<u32>;
@group(0) @binding(9) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(10) var<storage,read_write> dirs:array<u32>;
@group(1) @binding(0) var<storage,read> sceneLighting:array<u32>;
@group(1) @binding(1) var<storage,read> broadRisk:array<u32>;
${giCurrentLightingFieldWgsl("sceneLighting")}
${giBroadUncertainRiskWgsl("broadRisk")}
${giProbeBroadMediumWgsl(medium,2)}
fn owe(item:GiScreenProbeQueueItem,origin:vec3f){
 let at=atomicLoad(&counts[0])+atomicAdd(&counts[3],1u);
 if at<arrayLength(&sorted){sorted[at]=GiScreenProbeQueueItem(origin,item.rayIndex,item.vector,0u);}
 let probe=item.rayIndex/max(1u,gi_probe_params.cfg.y);
 if probe<arrayLength(&probes)&&item.rayIndex<arrayLength(&dirs){let start=length(origin-probes[probe].positionDepth.xyz);dirs[item.rayIndex]=(dirs[item.rayIndex]&65535u)|(pack2x16float(vec2f(0.0,start))&0x7fff0000u);}
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 if id.x>=atomicLoad(&counts[1])||id.x>=arrayLength(&original){return;}
 let item=original[arrayLength(&original)-1u-id.x];
 let probe=item.rayIndex/max(1u,gi_probe_params.cfg.y);
 if probe>=arrayLength(&probes){return;} // impossible producer/consumer identity; existing raw remains UNKNOWN
 let g=probes[probe];let origin=g.positionDepth.xyz+g.normalValid.xyz*clamp(.008+.0005*g.positionDepth.w,.008,.025);
 let screenOrigin=g.positionDepth.xyz+g.normalValid.xyz*clamp(.010+.002*g.positionDepth.w,.010,.030);
 let px=vec2u(item.flags%gi_probe_params.dims.x,item.flags/gi_probe_params.dims.x);
 if any(px>=textureDimensions(ids,0))||any(px>=textureDimensions(gb2,0)){owe(item,origin);return;}
 let raw=textureLoad(ids,vec2i(px),0).x;
 if raw==0u||raw>=0xff000000u||raw-1u>=arrayLength(&ordinals){owe(item,origin);return;}
 let ordinal=ordinals[raw-1u];if ordinal>=arrayLength(&instances){owe(item,origin);return;}
 let inst=instances[ordinal];let flags=inst.flags;
 if inst.dynamic_revision!=0u||(flags&${GPU_INSTANCE_FLAGS.Active}u)==0u||(flags&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.MotionInvalid|GPU_INSTANCE_FLAGS.DynamicShadowCaster|GPU_INSTANCE_FLAGS.HasImpostor|GPU_INSTANCE_FLAGS.ImpostorProxyFollower|GPU_INSTANCE_FLAGS.ForceImpostor}u)!=0u{owe(item,origin);return;}
 let packed=textureLoad(gb2,vec2i(px),0).xy;let n=deferred_unpack_oct8((packed.y>>8u)&65535u);
 let t=dot(item.point-screenOrigin,item.vector);let end=screenOrigin+item.vector*t;
 let residual=length(item.point-end);
 let windPad=gi_probe_params.opticalBounds[15].w;
 if !(t>0.0&&t<=3.402823466e38)||dot(n,-item.vector)<=.05||!(windPad>=0.0&&windPad<=16.0){owe(item,origin);return;}
 let lease=gi_current_lighting_field_lease();
 // Visibility of a current raster endpoint is not proof of the complete
 // sampled world segment. Reject actual overlapping risk before any field
 // lookup. The exact-first queue can then consume its real dynamic hit.
 if !gi_broad_uncertain_clear(screenOrigin,end,residual+windPad,0u,lease){owe(item,origin);return;}
 let field=gi_current_lighting_field(item.point,n,vec4u(1u,ordinal,inst.material_handle,flags),vec4u(eengine_instance_product_table_slot(inst),eengine_instance_geometry_generation(inst),0u,0u),lease);
 if !field.valid||!field.outgoingValid||!field.indirectMediumQualified{owe(item,origin);return;}
 var L=field.outgoingRadiance;
 ${medium!=="none"?`let segment=gi_broad_medium(screenOrigin,end);if !segment.valid{owe(item,origin);return;}L=segment.inscattering+segment.transmittance*L;`:""}
 if !gi_clf_finite_rgb(L)||item.rayIndex>=arrayLength(&samples){owe(item,origin);return;}
 samples[item.rayIndex]=gi_probe_pack_ray_sample(L,min(length(item.point-g.positionDepth.xyz),GI_OCT_DIST_MAX_HIT),gi_probe_scale_cur(gi_probe_params.exposureScale));
}
`;}
export const GI_SCREEN_PROBE_CURRENT_SCREEN_MERGE_WGSL=/*wgsl*/`
@group(0) @binding(0) var<storage,read_write> counts:array<u32>;
@group(0) @binding(1) var<storage,read_write> args:array<u32>;
@compute @workgroup_size(1) fn main(){
 let total=counts[0]+counts[3];args[0]=(total+63u)/64u;args[3]=total;
}
`;

/** Ordinary hemispherical world miss. Resolve actual broad support before
 * the exact material/path arena; retain all unsupported events in a compact
 * current-frame fallback. A coarse distance-field miss never proves sky. */
export function giScreenProbeBroadWorldWgsl(medium:GiProbeBroadMedium,brickFeedback=false):string{return /*wgsl*/`
${GI_WORLD_TRACE_WGSL}
${SHARED_STRUCTS_WGSL}
@group(1) @binding(0) var<storage,read> sceneLighting:array<u32>;
@group(1) @binding(1) var<storage,read> broadRisk:array<u32>;
${giBroadUncertainRiskWgsl("broadRisk")}
${giCurrentLightingFieldWgsl("sceneLighting")}
${giProbeBroadMediumWgsl(medium)}
@group(2) @binding(0) var<storage,read> sortedWorld:array<GiScreenProbeQueueItem>;
@group(2) @binding(1) var<storage,read_write> counts:array<atomic<u32>>;
@group(2) @binding(2) var<storage,read_write> fallbackQueue:array<GiScreenProbeQueueItem>;
@group(2) @binding(3) var<storage,read_write> raySamples:array<vec2u>;
@group(2) @binding(4) var<uniform> gi_probe_params:GiScreenProbeParams;
${brickFeedback?"@group(2) @binding(5) var<storage,read_write> gi_brick_ray_dirs:array<u32>;@group(2) @binding(6) var<storage,read_write> gi_brick_packets:array<vec4u>;":""}
${GI_SCREEN_PROBE_OPTICAL_SEGMENT_WGSL}
fn append_broad_fallback(item:GiScreenProbeQueueItem){
 let dst=atomicAdd(&counts[2],1u);
 if dst<arrayLength(&fallbackQueue){fallbackQueue[dst]=item;}
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let count=atomicLoad(&counts[0]);let extra=select(0u,atomicLoad(&counts[3]),(gi_probe_params.prevDims.w&33554432u)!=0u);if id.x>=count+extra||id.x>=arrayLength(&sortedWorld){return;}
 let item=sortedWorld[id.x];if id.x>=count{append_broad_fallback(item);return;}
 let hit=gi_world_trace_coarse_qualified(item.point,item.vector,512.0,GI_WORLD_TRACE_FINE_RADIUS);
 if hit.kind!=${GI_WORLD_TRACE_KIND.hit}u||!(hit.t>0.004)||item.rayIndex>=arrayLength(&raySamples){append_broad_fallback(item);return;}
 let p=gi_world_hit_cache_point(hit,item.vector).xyz;let n=gi_world_hit_facing_normal(hit,item.vector);
 // True hemisphere angular support; clamp to the actual geometric/radiance
 // spatial representation in the source lookup. This is not a sharp mirror.
 let footprint=select(0.5,0.1,hit.fine_level==1u);
 if hit.t*0.5/f32(${GI_SCREEN_PROBE_OCT_SIZE}u)<footprint*0.5{append_broad_fallback(item);return;}
 if !gi_broad_uncertain_clear(item.point,item.point+item.vector*hit.t,footprint+gi_probe_params.opticalBounds[15].w,0u,gi_current_lighting_field_lease()){append_broad_fallback(item);return;}
 let source=gi_scene_surface_lookup(p,n,footprint,gi_current_lighting_field_lease());
 if !source.valid{append_broad_fallback(item);return;}
 var L=source.Lo;
 ${medium!=="none"?`if !source.indirectMediumQualified{append_broad_fallback(item);return;}
 let segment=gi_broad_medium(item.point,item.point+item.vector*hit.t);
 if !segment.valid{append_broad_fallback(item);return;}L=segment.inscattering+segment.transmittance*L;`:""}
 if !all(L>=vec3f(0.0))||!all(L<=vec3f(3.402823466e38)){append_broad_fallback(item);return;}
 raySamples[item.rayIndex]=gi_probe_pack_ray_sample(L,min(max(hit.t,0.0),GI_OCT_DIST_MAX_HIT),gi_probe_scale_cur(gi_probe_params.exposureScale));
 ${brickFeedback?"if (gi_probe_params.prevDims.w&8388608u)!=0u&&item.rayIndex<arrayLength(&gi_brick_ray_dirs)&&gi_probe_params.cfg.y>0u&&item.rayIndex%gi_probe_params.cfg.y==0u{let at=(item.rayIndex/gi_probe_params.cfg.y)*5u+3u;if at<arrayLength(&gi_brick_packets){gi_brick_packets[at]=vec4u(bitcast<vec3u>(L),0u);gi_brick_ray_dirs[item.rayIndex]|=0x80000000u;}}":""}

}
`;}
export const GI_SCREEN_PROBE_BROAD_FINALIZE_WGSL=/*wgsl*/`
@group(0) @binding(0) var<storage,read_write> counts:array<u32>;
@group(0) @binding(1) var<storage,read_write> args:array<u32>;
@compute @workgroup_size(1) fn main(){
 let original=counts[0];let owed=counts[2];counts[0]=owed;counts[3]=original;
 args[0]=(owed+63u)/64u;args[3]=owed;
 // The screen-hit count, end-of-buffer queue and dispatch are unchanged.
}
`;

/** Pass 2B1-Fallback: Legacy World SDF Trace (64-bin direction-sorted + 4.0 m fine-to-coarse cone) + Surface Cache Lookup.
 * Used when CWBVH-8 is unavailable or reverted via `revert.m3-gi-cwbvh8`. */
export function giScreenProbeWorldTraceWgsl(_physical = true): string {
  return /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${SHARED_STRUCTS_WGSL}

@group(2) @binding(0) var<storage, read> gi_probe_ray_queue: array<GiScreenProbeQueueItem>;
@group(2) @binding(1) var<storage, read> gi_probe_counters: array<u32>;
@group(2) @binding(2) var<storage, read_write> gi_probe_ray_samples: array<vec2u>;
@group(2) @binding(3) var<uniform> gi_probe_params: GiScreenProbeParams;

@compute @workgroup_size(64)
fn gi_screen_probe_world_trace(@builtin(global_invocation_id) id: vec3u) {
  let count = gi_probe_counters[0];
  if id.x >= count || id.x >= arrayLength(&gi_probe_ray_queue) {
    return;
  }
  let item = gi_probe_ray_queue[id.x];
  let curScale = gi_probe_scale_cur(gi_probe_params.exposureScale);
  let probeSunSpec = (gi_probe_params.prevDims.w & 512u) == 0u;
  let hit = gi_world_trace_cone(item.point, item.vector, 512.0, GI_WORLD_TRACE_FINE_RADIUS);
  if hit.kind == ${GI_WORLD_TRACE_KIND.hit}u {
    let hitN = gi_world_hit_facing_normal(hit, item.vector);
    let isDynamicHit = (u32(hit.reserved3) & 8u) != 0u;
    if isDynamicHit {
      let rad = gi_world_radiance_bilinear_lookup(hit.position, hitN);
      if !rad.ready { gi_probe_ray_samples[item.rayIndex]=gi_probe_pack_unknown_sample();return; }
      gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(
        rad.Lo,
        min(max(hit.t, 0.0), GI_OCT_DIST_MAX_HIT),
        curScale
      );
    } else {
      let cacheP = gi_world_hit_cache_point(hit, item.vector);
      let viewDir = -item.vector;
      let sunSpecRough = select(0.0, 0.32, probeSunSpec);
      var rad = GiWorldRadianceResult(vec3f(0.0), false);
      for (var attempt = 0u; attempt < 2u; attempt++) {
        let qP = select(hit.position, cacheP.xyz, attempt == 0u);
        let qCreate = select(0u, u32(cacheP.w + 0.5), attempt == 0u);
        rad = gi_world_radiance_probe_ex(qP, hitN, viewDir, sunSpecRough, qCreate);
        if rad.ready { break; }
      }
      if !rad.ready && (gi_probe_params.prevDims.w & 128u) == 0u {
        rad = gi_world_radiance_probe_bilinear_only_demand(cacheP.xyz,hitN,viewDir,sunSpecRough,GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
      }
      if rad.ready {
        gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(
          rad.Lo,
          min(max(hit.t, 0.0), GI_OCT_DIST_MAX_HIT),
          curScale
        );
      } else {
        gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_unknown_sample();
      }
    }
  } else if hit.kind == ${GI_WORLD_TRACE_KIND.escape}u {
    // USGRF Pillar 2 + M3: record pure sky-escape marker with exact escaping 3D ray direction in RGB lanes.
    gi_probe_ray_samples[item.rayIndex] = vec2u(
      pack2x16float(item.vector.xy),
      pack2x16float(vec2f(item.vector.z, GI_OCT_DIST_SKY_VALUE))
    );
  } else {
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_unknown_sample();
  }
}
`;
}

/** Pass 2B2: Reproject screen hits into shared prev_lit_hdr_half + prev_depth_half with inline
 * Lumen C1 soft-knee firefly compression and far-field (dist > 32 m) SurfaceCache LOD 3/4 injection. */
export function giScreenProbeScreenResolveWgsl(): string {
  return /* wgsl */ `
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${SHARED_STRUCTS_WGSL}

@group(0) @binding(0) var<storage, read> gi_probe_ray_queue: array<GiScreenProbeQueueItem>;
@group(0) @binding(1) var<storage, read> gi_probe_counters: array<u32>;
@group(0) @binding(2) var<storage, read_write> gi_probe_ray_samples: array<vec2u>;
@group(0) @binding(3) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(4) var gi_prev_lit_hdr: texture_2d<f32>;
@group(0) @binding(5) var gi_prev_lit_depth: texture_2d<f32>;
@group(0) @binding(6) var<storage, read> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(0) @binding(7) var<storage,read> gi_transport_boxes:array<u32>;
${giTransportDirtyWgsl("gi_transport_boxes")}

fn gi_lumen_soft_knee(rgb_in: vec3f) -> vec3f {
  var rgb = max(rgb_in, vec3f(0.0));
  let lum = dot(rgb, vec3f(0.2126, 0.7152, 0.0722));
  let peak = max(rgb.r, max(rgb.g, rgb.b));
  let energy = max(lum, peak * 0.65);
  let knee = 8.0;
  let cap = 24.0;
  if energy > knee {
    let excess = energy - knee;
    let cEnergy = knee + (cap - knee) * (excess / (excess + (cap - knee)));
    rgb *= cEnergy / max(energy, 1e-6);
  }
  return rgb;
}

@compute @workgroup_size(64)
fn gi_screen_probe_screen_resolve(@builtin(global_invocation_id) id: vec3u) {
  let count = gi_probe_counters[1];
  let qLen = arrayLength(&gi_probe_ray_queue);
  if id.x >= count || id.x >= qLen {
    return;
  }
  let item = gi_probe_ray_queue[qLen - 1u - id.x];
  let dist = clamp(bitcast<f32>(item.flags), 0.0, GI_OCT_DIST_MAX_HIT);
  let curScale = gi_probe_scale_cur(gi_probe_params.exposureScale);
  let useH31Bias = (gi_probe_params.prevDims.w & 256u) != 0u;
  let probeSunSpec = (gi_probe_params.prevDims.w & 512u) == 0u;
  let safeSpp = max(gi_probe_params.cfg.y, 1u);
  let probeIdx = item.rayIndex / safeSpp;
  var viewDir = item.vector;
  if probeIdx < arrayLength(&gi_probe_geometry) {
    let toProbe = gi_probe_geometry[probeIdx].positionDepth.xyz - item.point;
    let toProbeLen2 = dot(toProbe, toProbe);
    if toProbeLen2 > 1.0e-8 {
      viewDir = toProbe * inverseSqrt(toProbeLen2);
    }
  }

  let frontFacingHit = dot(item.vector, viewDir) > 0.02;
  let hitQueryN = select(-item.vector, item.vector, frontFacingHit);

  var fallbackPrevLit = vec3f(0.0);
  var hasFallbackPrevLit = false;
  let dirtyCount=u32(gi_probe_params.exposureScale.z);
  let changedSource=gi_transport_dirty_receiver(item.point,gi_surface_cache_world.sunDirection.xyz,dirtyCount);
  let hasPrevLit = frontFacingHit && !changedSource && gi_probe_params.prevDims.z != 0u && gi_probe_params.flags.x == 0u && gi_probe_params.flags.y != 1u;
  if hasPrevLit {
    let prevClip = gi_probe_params.prevLitViewProjection * vec4f(item.point, 1.0);
    if prevClip.w > 0.05 {
      let prevNdc = prevClip.xyz / prevClip.w;
      let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
      if all(prevUv >= vec2f(0.0)) && all(prevUv < vec2f(1.0)) && prevNdc.z > 0.0 && prevNdc.z <= 1.0 {
        let litDims = textureDimensions(gi_prev_lit_hdr, 0);
        let litPos = prevUv * vec2f(litDims);
        let baseCell = vec2i(floor(litPos - vec2f(0.5)));
        let maxCell = vec2i(litDims) - vec2i(1);
        // relErr is already dimensionless relative linear-depth error |dz|/max(z); compare directly
        // against a distance-scaled relative tolerance with 2x2 half-res texel disambiguation.
        let relTol = clamp(0.025 + 0.001 * prevClip.w, 0.025, 0.08);
        var bestErr = 1e9;
        var bestCell = clamp(vec2i(litPos), vec2i(0), maxCell);
        for (var dy = 0; dy <= 1; dy++) {
          for (var dx = 0; dx <= 1; dx++) {
            let c = clamp(baseCell + vec2i(dx, dy), vec2i(0), maxCell);
            let pz = textureLoad(gi_prev_lit_depth, c, 0).x;
            if pz > 0.0 {
              let err = abs(pz - prevNdc.z) / max(pz, prevNdc.z);
              if err < bestErr {
                bestErr = err;
                bestCell = c;
              }
            }
          }
        }
        if bestErr <= relTol {
          let sample = textureLoad(gi_prev_lit_hdr, bestCell, 0);
          if sample.a > 0.5 {
            // prev-lit is the shaded colour toward the CAMERA; a diffuse bounce needs the radiance toward this
            // probe. Keep only the view-independent part (alpha = 1 + fraction, PrevLitHistory capture): the
            // camera's sun glint / reflections otherwise enter the bounce (M1 H17: 12-38 % of screen luminance).
            let viewIndependent = select(1.0, saturate(sample.a - 1.0), (gi_probe_params.prevDims.w & 4u) != 0u);
            let rawRad = max(sample.rgb * viewIndependent, vec3f(0.0));
            // Card E H31: unbiased expectation by default (no 8/24 soft-knee darkening on sunlit bounce);
            // prevDims.w bit 256 (revert.gi-h31-bias) restores legacy gi_lumen_soft_knee for A/B.
            let cleanRad = select(vec3f(0.0), clamp(rawRad, vec3f(0.0), vec3f(65000.0)), all(rawRad == rawRad) && all(abs(rawRad) <= vec3f(3.402823e38)));
            let radiance = select(cleanRad, gi_lumen_soft_knee(rawRad), useH31Bias);
            // M3 energy conservation: route specular-bearing surfaces (viewIndependent < 0.97, vs legacy 0.85)
            // to SHaRC Surface Cache so dielectric spheres never lose 4-15% specular bounce energy via
            // sample.rgb * viewIndependent, while preserving zero camera sun-glint leak.
            let viThresh = select(0.97, 0.85, (gi_probe_params.prevDims.w & 1024u) != 0u);
            if viewIndependent >= viThresh {
              var outRad = radiance;
              // M3: rough matte surfaces (r >= 0.75) already preserve their isotropic sun+env specular inside
              // viewIndependent (smoothstep(0.35, 0.75, r) == 1.0); only add directional sunSpec on glossy hits
              // (viewIndependent < 0.999) so rough sunlit walls never double-count sun specular.
              if probeSunSpec && (viewIndependent < 0.999 || (gi_probe_params.prevDims.w & 1024u) != 0u) {
                outRad += gi_world_sun_spec_readonly(item.point, item.vector, viewDir, 0.32);
              }
              if dist > 32.0 {
                gi_surface_cache_inject_far_hit(item.point, item.vector, radiance);
              }
              gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(outRad, dist, curScale);
              return;
            }
            if viewIndependent >= 0.02 {
              fallbackPrevLit = radiance;
              hasFallbackPrevLit = true;
            }
          }
        }
      }
    }
  }

  // Fallback path: off-screen in previous frame, disoccluded, back-facing thin wall, specular-bearing, or cold-start -> Surface Cache.
  // Single unified probe_ex call site (looping snap-back offsets) + bilinear-only fallback cuts DXC compile time 3-4x.
  // M3: never create new SurfaceCache cells on !frontFacingHit (flipped -item.vector would seed inside-out
  // solid-interior cells inside curved spheres/walls); allow read-only lookup only when !frontFacingHit.
  let sunSpecRough = select(0.0, 0.32, probeSunSpec);
  let qNorm = select(item.vector, hitQueryN, probeSunSpec);
  let revertEnergyResolve = (gi_probe_params.prevDims.w & 1024u) != 0u;
  let cwbvh8Resolve = (gi_probe_params.prevDims.w & 2048u) != 0u;
  // M3: when CWBVH-8 is active, never birth unguarded SHaRC cells from screen_resolve (which lacks
  // CWBVH-8 thin-wall T-junction shift); CWBVH-8 world rays already create all needed cells safely.
  let allowCreate0 = (frontFacingHit && !cwbvh8Resolve) || revertEnergyResolve;
  let basePoint = select(item.point + qNorm * 0.001, item.point, revertEnergyResolve);
  var rad = GiWorldRadianceResult(vec3f(0.0), false);
  let snapStep = select(0.025, 0.06, revertEnergyResolve);
  let maxSnap = select(2u, 3u, probeSunSpec);
  for (var snap = 0u; snap < maxSnap; snap++) {
    let offDir = select(select(-qNorm, qNorm, snap == 1u && probeSunSpec), vec3f(0.0), snap == 0u);
    let qPos = basePoint + offDir * snapStep;
    rad = gi_world_radiance_probe_ex(qPos, qNorm, viewDir, sunSpecRough, select(0u, 1u, snap == 0u && allowCreate0));
    if rad.ready { break; }
  }
  if !rad.ready && (gi_probe_params.prevDims.w & 128u) == 0u {
    rad = gi_world_radiance_probe_bilinear_only_demand(basePoint,qNorm,viewDir,sunSpecRough,GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
  }
  if rad.ready {
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(rad.Lo, dist, curScale);
  } else if hasFallbackPrevLit {
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_ray_sample(fallbackPrevLit, dist, curScale);
  } else {
    gi_probe_ray_samples[item.rayIndex] = gi_probe_pack_unknown_sample();
  }
}
`;
}

/** Pass 3A: 8x8 Octahedral Directional Temporal Update (scope 237).
 * 1 workgroup (8x8 = 64 threads) = 1 screen probe, 1 thread = 1 hemisphere octahedral cell.
 * Reprojects previous probe's 8x8 directional atlas, merges this frame's `spp` traced rays into
 * their corresponding directional cells (preserving hit distance & Anchor A3 Unknown semantics),
 * and retires stale probe history after consecutive unresolved frames. */
export function giScreenProbeOctTemporalWgsl(octSize: 4 | 8 = GI_SCREEN_PROBE_OCT_SIZE): string {
  const octCells = octSize * octSize;
  const probesPerWg = giScreenProbeOctProbesPerWg(octSize);
  const totalCells = octCells * probesPerWg;
  const is4x4 = octSize === 4;
  return /* wgsl */ `
${sharedStructsWgsl(octSize)}

@group(0) @binding(0) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(1) var<storage, read> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(0) @binding(2) var<storage, read> gi_probe_ray_samples: array<vec2u>;
@group(0) @binding(3) var<storage, read> gi_probe_ray_dirs: array<u32>;
@group(0) @binding(4) var gi_oct_prev: texture_2d<f32>;
@group(0) @binding(5) var gi_prev_meta: texture_2d<f32>;
@group(0) @binding(6) var gi_prev_age: texture_2d<u32>;
@group(0) @binding(7) var gi_oct_cur: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var gi_cur_age: texture_storage_2d<r32uint, write>;
@group(0) @binding(9) var<storage, read> gi_oct_sky_prev: array<u32>;
@group(0) @binding(10) var<storage, read_write> gi_oct_sky_cur: array<u32>;
@group(0) @binding(11) var<storage,read> gi_transport_boxes:array<u32>;
struct GiTransportWorld { sunDirection:vec4f, sunIrradiance:vec4f, referenceCamera:vec4f }
@group(0) @binding(12) var<uniform> gi_transport_world:GiTransportWorld;
${giTransportDirtyWgsl("gi_transport_boxes")}

var<workgroup> wg_new_rad: array<vec3f, ${totalCells}>;
var<workgroup> wg_new_sky_dir: array<vec3f, ${totalCells}>;
var<workgroup> wg_new_dist: array<f32, ${totalCells}>;
var<workgroup> wg_new_prio: array<u32, ${totalCells}>;
var<workgroup> wg_valid_rays: array<atomic<u32>, ${probesPerWg}>;
var<workgroup> wg_prev_coords: array<vec2i, ${probesPerWg * 4}>;
var<workgroup> wg_prev_normals: array<vec3f, ${probesPerWg * 4}>;
var<workgroup> wg_prev_weights: array<f32, ${probesPerWg * 4}>;
var<workgroup> wg_prev_count: array<u32, ${probesPerWg}>;
var<workgroup> wg_prev_valid: array<u32, ${probesPerWg}>;
var<workgroup> wg_prev_hist: array<f32, ${probesPerWg}>;
var<workgroup> wg_out_hist: array<f32, ${probesPerWg}>;
var<workgroup> wg_out_stale: array<f32, ${probesPerWg}>;
var<workgroup> wg_expire_all: array<u32, ${probesPerWg}>;

struct GiOctCellAux {
  skyDir: vec3f,
  skyVis: f32,
  nearVis: f32,
}

fn gi_oct_aux_unpack(raw: u32, fallbackDir: vec3f) -> GiOctCellAux {
  let skyVis = f32((raw >> 16u) & 255u) * (1.0 / 255.0);
  let nearVis = 1.0 - f32(raw >> 24u) * (1.0 / 255.0);
  var skyDir = fallbackDir;
  if skyVis > 1.0e-4 {
    let octE = unpack4x8snorm(raw & 0xffffu).xy;
    skyDir = gi_probe_oct_decode(octE);
  }
  return GiOctCellAux(skyDir, skyVis, nearVis);
}

fn gi_oct_aux_pack(skyDir: vec3f, skyVis: f32, nearVis: f32) -> u32 {
  var dirBits = 0u;
  let skyU8 = u32(round(saturate(skyVis) * 255.0));
  if skyU8 > 0u {
    let octE = gi_probe_oct_encode(skyDir);
    dirBits = pack4x8snorm(vec4f(octE.x, octE.y, 0.0, 0.0)) & 0xffffu;
  }
  let nearOccU8 = u32(round(saturate(1.0 - nearVis) * 255.0));
  return dirBits | (skyU8 << 16u) | (nearOccU8 << 24u);
}

fn gi_oct_sky_read_prev(pCoord: vec2i, prevGridX: u32, cx: i32, cy: i32, fallbackDir: vec3f) -> GiOctCellAux {
  let pIdx = u32(pCoord.y) * prevGridX + u32(pCoord.x);
  let cell = u32(cy) * GI_OCT_SIZE + u32(cx);
  let wIdx = pIdx * GI_OCT_SKY_WORDS_PER_PROBE + cell;
  if wIdx >= arrayLength(&gi_oct_sky_prev) {
    return GiOctCellAux(fallbackDir, 0.0, 1.0);
  }
  return gi_oct_aux_unpack(gi_oct_sky_prev[wIdx], fallbackDir);
}

@compute @workgroup_size(${octSize}, ${octSize}, ${probesPerWg})
fn gi_screen_probe_oct_temporal(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u
) {
  let grid = gi_probe_params.dims.zw;
  let pSlot = localId.z;
  let cellLid = localId.y * ${octSize}u + localId.x;
  let pBaseCell = pSlot * ${octCells}u;
  let flatCell = pBaseCell + cellLid;
  let pBase4 = pSlot * 4u;
  let probeCoord = vec2u(wgId.x * ${probesPerWg}u + pSlot, wgId.y);
  let inBounds = all(probeCoord < grid);
  let probeIdx = select(0u, probeCoord.y * grid.x + probeCoord.x, inBounds);
  let geom = gi_probe_geometry[probeIdx];
  let octPixel = vec2i(probeCoord * GI_OCT_SIZE + localId.xy);
  let probeValid = inBounds && geom.normalValid.w > 0.5;

  // 1. Initialize shared incoming-ray slots and ingest this frame's spp rays.
  wg_new_rad[flatCell] = vec3f(0.0);
  wg_new_sky_dir[flatCell] = vec3f(0.0);
  wg_new_dist[flatCell] = GI_OCT_DIST_UNKNOWN;
  wg_new_prio[flatCell] = 0u;
  let curScale = gi_probe_scale_cur(gi_probe_params.exposureScale);
  let prevScale = gi_probe_scale_prev(gi_probe_params.exposureScale);
  let expRatio = clamp(curScale / prevScale, 1.0e-3, 1.0e3);
  let useH31Bias = (gi_probe_params.prevDims.w & 256u) != 0u;
  if cellLid == 0u {
    atomicStore(&wg_valid_rays[pSlot], 0u);
    wg_prev_valid[pSlot] = 0u;
    wg_prev_count[pSlot] = 0u;
    wg_prev_hist[pSlot] = 0.0;
    wg_out_hist[pSlot] = 0.0;
    wg_out_stale[pSlot] = 0.0;
    wg_expire_all[pSlot] = 0u;
  }
  workgroupBarrier();

  let spp = gi_probe_params.cfg.y;
  let checkerboard = (gi_probe_params.prevDims.w & 2u) != 0u;
  let probeTraced = !checkerboard || (((probeCoord.x ^ probeCoord.y ^ gi_probe_params.cfg.z) & 1u) == 0u);
  let baseRay = probeIdx * spp;
  if probeValid && probeTraced {
    for (var rayIdx = cellLid; rayIdx < spp; rayIdx += ${octCells}u) {
      let dirInfo = gi_probe_ray_dirs[baseRay + rayIdx];
      if (dirInfo & 64u) != 0u {
        let cellIdx = dirInfo & 63u;
        let balanced=(dirInfo&384u)==384u;
        // Only new quartet/guide collisions need arbitration, chosen by
        // actual identity/availability (never radiance magnitude).
        var skipHistory=false;
        // The independent cosine edge can land in an already sampled cell.
        // Arbitrate the single display cell writer by availability, never
        // radiance magnitude. Its actual raw field observation stays intact.
        if (gi_probe_params.prevDims.w&8388608u)!=0u{
          let ownKnown=unpack2x16float(gi_probe_ray_samples[baseRay+rayIdx].y).y>=0.0;
          let brick=gi_probe_ray_dirs[baseRay];
          let brickKnown=unpack2x16float(gi_probe_ray_samples[baseRay].y).y>=0.0;
          if rayIdx==0u {
            for(var k=1u;k<spp;k++){
              let peer=gi_probe_ray_dirs[baseRay+k];
              if (peer&64u)!=0u&&(peer&63u)==cellIdx&&
                 (unpack2x16float(gi_probe_ray_samples[baseRay+k].y).y>=0.0||!ownKnown){skipHistory=true;}
            }
          }else if !ownKnown&&brickKnown&&(brick&64u)!=0u&&(brick&63u)==cellIdx{
            skipHistory=true;
          }
        }
        if spp==8u&&(gi_probe_ray_dirs[baseRay+4u]&384u)==384u {
          let ownKnown=unpack2x16float(gi_probe_ray_samples[baseRay+rayIdx].y).y>=0.0;
          if balanced {
            for(var k=0u;k<4u;k++){
              let peer=gi_probe_ray_dirs[baseRay+k];
              if (peer&64u)!=0u&&(peer&63u)==cellIdx&&
                (unpack2x16float(gi_probe_ray_samples[baseRay+k].y).y>=0.0||!ownKnown){skipHistory=true;}
            }
          } else if !ownKnown {
            for(var k=4u;k<8u;k++){
              let peer=gi_probe_ray_dirs[baseRay+k];
              if (peer&64u)!=0u&&(peer&63u)==cellIdx&&unpack2x16float(gi_probe_ray_samples[baseRay+k].y).y>=0.0{skipHistory=true;}
            }
          }
        }
        if skipHistory {continue;}
        if cellIdx < ${octCells}u {
          wg_new_prio[pBaseCell + cellIdx] = 1u;
          let startT = unpack2x16float(dirInfo&0x7fffffffu).y;
          let packed = gi_probe_ray_samples[baseRay + rayIdx];
          let rg = unpack2x16float(packed.x);
          let bd = unpack2x16float(packed.y);
          let rawDist = bd.y;
          if rawDist >= 0.0 {
            let isSkySample = rawDist >= GI_OCT_DIST_SKY_THRESHOLD;
            var rad = max(vec3f(rg.x, rg.y, bd.x), vec3f(0.0));
            // Card E H31: 24.0 ray luminance clamp biases bright bounce dark; gated behind revert.gi-h31-bias (bit 256).
            if useH31Bias && !isSkySample {
              let rayLum = dot(rad, vec3f(0.2126, 0.7152, 0.0722));
              let maxLum = 24.0 * curScale;
              if rayLum > maxLum {
                rad *= maxLum / rayLum;
              }
            }
            let totalDist = select(
              min(rawDist + startT, GI_OCT_DIST_MAX_HIT),
              GI_OCT_DIST_SKY_VALUE,
              isSkySample
            );
            let rawSkyDir = vec3f(rg.x, rg.y, bd.x);
            let rawSkyDirLen2 = dot(rawSkyDir, rawSkyDir);
            wg_new_rad[pBaseCell + cellIdx] = select(rad, vec3f(0.0), isSkySample);
            wg_new_sky_dir[pBaseCell + cellIdx] = select(
              vec3f(0.0),
              rawSkyDir * inverseSqrt(max(rawSkyDirLen2, 1.0e-6)),
              isSkySample && rawSkyDirLen2 > 0.1
            );
            wg_new_dist[pBaseCell + cellIdx] = totalDist;
            wg_new_prio[pBaseCell + cellIdx] = (dirInfo & 0xff80u) | 1u;
            atomicAdd(&wg_valid_rays[pSlot], 1u);
          }
        }
      }
    }
  }
  workgroupBarrier();

  let curN = select(vec3f(0.0, 1.0, 0.0), geom.normalValid.xyz, probeValid);
  let curSubRaw = u32(max(i32(round(geom.normalValid.w)) - 1, 0));
  let isDynProbe = probeValid && (curSubRaw & 256u) != 0u;
  let lightingResponseStage = gi_probe_params.flags.y;
  let dirtyCount=u32(gi_probe_params.exposureScale.z);
  let changedReceiver=probeValid && gi_transport_dirty_receiver(geom.positionDepth.xyz,gi_transport_world.sunDirection.xyz,dirtyCount);
  let resetHistory = gi_probe_params.flags.x != 0u || lightingResponseStage == 3u || changedReceiver;
  let lightingResponse = lightingResponseStage != 0u;
  let maxHistory = f32(max(gi_probe_params.flags.w, 1u));

  // 2. Lane 0 of each probe reprojects into previous frame's grid & computes history/retirement state.
  if inBounds && cellLid == 0u {
    if !probeValid {
      wg_expire_all[pSlot] = 1u;
      textureStore(gi_cur_age, vec2i(probeCoord), vec4u(0u));
    } else {
      let prevGrid = gi_probe_params.prevDims.xy;
      if !resetHistory && prevGrid.x >= 1u && prevGrid.y >= 1u {
        let prevClip = gi_probe_params.prevViewProjection * vec4f(geom.positionDepth.xyz, 1.0);
        if prevClip.w > 0.0 {
          let prevNdc = prevClip.xyz / prevClip.w;
          let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
          if all(prevUv >= vec2f(0.0)) && all(prevUv <= vec2f(1.0)) {
            let tileU = max(gi_probe_params.cfg.x, 1u);
            let tileF = f32(tileU);
            let anchorOff = f32(tileU / 2u) + 0.5;
            let prevPx = prevUv * vec2f(gi_probe_params.dims.xy);
            let curSubCode = u32(max(i32(round(geom.normalValid.w)) - 1, 0));
            let curSubOff = vec2f(f32(curSubCode & 15u), f32((curSubCode >> 4u) & 15u));
            let curPxF = vec2f(probeCoord) * tileF + curSubOff + vec2f(0.5);
            var pGridF = (prevPx - vec2f(anchorOff)) / tileF;
            let isStatic = (gi_probe_params.prevDims.w & 1u) != 0u || all(abs(prevPx - curPxF) < vec2f(0.75));
            if isStatic {
              pGridF = vec2f(probeCoord);
            }
            let prevExpectedDepth = prevClip.w;
            var cnt = 0u;
            var wSum = 0.0;
            var histSum = 0.0;

            if isStatic {
              let at = clamp(vec2i(probeCoord), vec2i(0), vec2i(prevGrid) - vec2i(1));
              let pm = textureLoad(gi_prev_meta, at, 0);
              if pm.a > 0.0 && pm.b > 0.0 {
                let prevSubRaw = u32(max(i32(round(pm.a)) - 1, 0));
                let sameDynBit = ((prevSubRaw ^ curSubRaw) & 256u) == 0u;
                let relD = abs(pm.b - prevExpectedDepth) / max(prevExpectedDepth, 0.1);
                let pn = gi_probe_oct_decode(pm.xy);
                let nd = dot(pn, curN);
                let age = unpack2x16float(textureLoad(gi_prev_age, at, 0).x);
                if sameDynBit && relD <= 0.14 && nd >= 0.75 && age.x > 0.0 {
                  wg_prev_coords[pBase4] = at;
                  wg_prev_normals[pBase4] = pn;
                  wg_prev_weights[pBase4] = 1.0;
                  cnt = 1u;
                  wSum = 1.0;
                  histSum = age.x;
                }
              }
            }
            if cnt == 0u {
              // Grazing-aware plane/normal-weighted previous-probe reprojection:
              // Evaluates all 4 taps in the 2x2 quad to preserve history on grazing walls and silhouettes,
              // but commits ONLY the single closest valid coplanar probe (1-tap bijection) unless legacy
              // revert.m3-gi-energy-conservation (bit 1024) is set. Repeated 2x2 bilinear gathering over
              // 14-24 slow-pan frames acts as a spatial diffusion PDE (L = sqrt(0.5*tau) ~ 140-200 px) and
              // virally flood-fills sparse Frame-1 rays into 200 px floating clouds inside probeSh0.
              let legacyBilinearOct = (gi_probe_params.prevDims.w & 1024u) != 0u;
              let prevFwdRaw = vec3f(
                gi_probe_params.prevViewProjection[0].w,
                gi_probe_params.prevViewProjection[1].w,
                gi_probe_params.prevViewProjection[2].w
              );
              let prevFwdLen = length(prevFwdRaw);
              let cosViewN = select(1.0, abs(dot(curN, prevFwdRaw / prevFwdLen)), prevFwdLen > 1e-5);
              let coplanarMaxRel = clamp(0.09 / max(cosViewN, 0.36), 0.10, 0.25);
              let pBase = vec2i(floor(pGridF));
              var bestW = 0.0;
              var bestAt = vec2i(0);
              var bestN = vec3f(0.0, 1.0, 0.0);
              var bestAge = 0.0;
              for (var dy = 0; dy <= 1; dy++) {
                for (var dx = 0; dx <= 1; dx++) {
                  let rawAt = pBase + vec2i(dx, dy);
                  if any(rawAt < vec2i(0)) || any(rawAt >= vec2i(prevGrid)) {
                    continue;
                  }
                  let pm = textureLoad(gi_prev_meta, rawAt, 0);
                  if pm.a <= 0.0 || pm.b <= 0.0 {
                    continue;
                  }
                  let prevSub = u32(max(i32(round(pm.a)) - 1, 0));
                  if ((prevSub ^ curSubRaw) & 256u) != 0u {
                    continue;
                  }
                  let pn = gi_probe_oct_decode(pm.xy);
                  let nd = dot(pn, curN);
                  let maxRel = select(0.06, coplanarMaxRel, nd >= 0.92);
                  let relD = abs(pm.b - prevExpectedDepth) / max(prevExpectedDepth, 0.1);
                  if relD >= maxRel || nd <= 0.78 {
                    continue;
                  }
                  let age = unpack2x16float(textureLoad(gi_prev_age, rawAt, 0).x);
                  if age.x <= 0.0 {
                    continue;
                  }
                  let prevProbePx = vec2f(vec2u(rawAt) * tileU + vec2u(prevSub & 15u, (prevSub >> 4u) & 15u)) + vec2f(0.5);
                  let distTiles = length(prevPx - prevProbePx) / tileF;
                  let tDist = saturate(1.0 - distTiles * (1.0 / 1.40));
                  let wDist = tDist * tDist * (3.0 - 2.0 * tDist);
                  let wDepth = smoothstep(maxRel, 0.01, relD);
                  let tNorm = saturate((nd - 0.78) * (1.0 / 0.22));
                  let w = wDist * wDepth * (tNorm * tNorm) * pow(nd, 6.0);
                  if w > 1e-4 {
                    if legacyBilinearOct {
                      if cnt < 4u {
                        wg_prev_coords[pBase4 + cnt] = rawAt;
                        wg_prev_normals[pBase4 + cnt] = pn;
                        wg_prev_weights[pBase4 + cnt] = w;
                        wSum += w;
                        histSum += age.x * w;
                        cnt += 1u;
                      }
                    } else if w > bestW {
                      bestW = w;
                      bestAt = rawAt;
                      bestN = pn;
                      bestAge = age.x;
                    }
                  }
                }
              }
              if !legacyBilinearOct && bestW > 1e-4 {
                wg_prev_coords[pBase4] = bestAt;
                wg_prev_normals[pBase4] = bestN;
                wg_prev_weights[pBase4] = 1.0;
                cnt = 1u;
                wSum = max(bestW, 0.35);
                histSum = bestAge * bestW;
              }
            }
            if cnt > 0u && wSum > 1e-4 {
              wg_prev_valid[pSlot] = 1u;
              wg_prev_count[pSlot] = cnt;
              // Attenuate preserved history when only weak/barely-accepted taps matched.
              wg_prev_hist[pSlot] = histSum / max(wSum, 0.35);
            }
          }
        }
      }

      let validCount = atomicLoad(&wg_valid_rays[pSlot]);
      let hasPrev = wg_prev_valid[pSlot] != 0u;
      if !probeTraced {
        if hasPrev {
          wg_out_hist[pSlot] = wg_prev_hist[pSlot];
          wg_out_stale[pSlot] = 0.0;
        } else {
          wg_out_hist[pSlot] = 0.0;
          wg_out_stale[pSlot] = 0.0;
          wg_expire_all[pSlot] = 1u;
        }
      } else if validCount > 0u {
        // Discrete lighting step (stage 1) resets history to <= 2.5f (T_95% <= 2f); continuous smooth motion
        // (stage 2) lets converged static walls reach 14f so s4/s8 (+-128 px disocclusion filter) stay off
        // on static walls instead of smearing 8-ray outliers into 100-250 px boiling clouds.
        let responseCap = select(1.5, 13.0, lightingResponseStage >= 2u);
        let effPrev0 = select(wg_prev_hist[pSlot], min(wg_prev_hist[pSlot], responseCap), lightingResponse);
        let effPrev = select(effPrev0, min(effPrev0, 2.5), isDynProbe);
        wg_out_hist[pSlot] = min(select(0.0, effPrev, hasPrev) + 1.0, maxHistory);
        wg_out_stale[pSlot] = 0.0;
      } else if hasPrev {
        let decayRate = select(0.75, 0.50, lightingResponseStage == 1u);
        let rem = wg_prev_hist[pSlot] * decayRate - select(1.0, 0.25, lightingResponseStage == 1u);
        if rem >= 1.0 {
          wg_out_hist[pSlot] = rem;
          wg_out_stale[pSlot] = 1.0;
        } else {
          wg_out_hist[pSlot] = 0.0;
          wg_out_stale[pSlot] = 0.0;
          wg_expire_all[pSlot] = 1u;
        }
      } else {
        wg_out_hist[pSlot] = 0.0;
        wg_out_stale[pSlot] = 0.0;
        wg_expire_all[pSlot] = 1u;
      }
      textureStore(gi_cur_age, vec2i(probeCoord), vec4u(pack2x16float(vec2f(wg_out_hist[pSlot], wg_out_stale[pSlot])), 0u, 0u, 0u));
    }
  }
  workgroupBarrier();

  let octValid = inBounds && probeValid && wg_expire_all[pSlot] == 0u;
  var outRad = vec3f(0.0);
  var outSky = 0.0;
  var outSkyDir = vec3f(0.0);
  var outNearVis = 1.0;
  var outDist = GI_OCT_DIST_UNKNOWN;

  if octValid {
    // 3. Per-cell 2x2 probe bilinear + 2x2 valid-masked octahedral bilinear history gather
    //    (local bounce radiance rescaled by curScale/prevScale + continuous sky visibility V_oct_sky
    //     + mean sky dir + exact ray-level near-field visibility V_probe_<0.35).
    let cellE = ((vec2f(localId.xy) + vec2f(0.5)) / f32(GI_OCT_SIZE)) * 2.0 - vec2f(1.0);
    let curBasis = gi_probe_basis(curN);
    let worldDir = normalize(curBasis * gi_hemi_oct_decode(cellE));
    var prevRad = vec3f(0.0);
    var prevSky = 0.0;
    var prevSkyDir = worldDir;
    var prevNearVis = 1.0;
    var prevDist = GI_OCT_DIST_UNKNOWN;
    let prevGridX = max(gi_probe_params.prevDims.x, 1u);
    // The history bin stores a directional distribution, not an exact center ray. Enclose
    // its entire current/neighbor support and conservative previous reprojection displacement.
    var affectedOct=false;
    if dirtyCount>0u {
      var cosHalf=1.0;
      let cellSpan=3.0/f32(GI_OCT_SIZE);
      for(var cy=-1;cy<=1;cy+=2) { for(var cx=-1;cx<=1;cx+=2) {
        let corner=clamp(cellE+vec2f(f32(cx),f32(cy))*cellSpan,vec2f(-1.0),vec2f(1.0));
        cosHalf=min(cosHalf,dot(worldDir,normalize(curBasis*gi_hemi_oct_decode(corner))));
      } }
      // Old receiver may be a nearby reprojected point; acceptance admits up to 25% depth
      // difference and one adjacent probe. Expand evidence support rather than testing a line.
      // Previous accepted normal can differ by acos(0.75); grow the angular support.
      let cosExpanded=select(cosHalf*0.75-sqrt(max(1.0-cosHalf*cosHalf,0.0))*sqrt(1.0-0.75*0.75),-1.0,cosHalf<=-0.75);
      affectedOct=gi_transport_dirty_cone(geom.positionDepth.xyz,worldDir,cosExpanded,dirtyCount,
        0.25+geom.positionDepth.w*0.35);
    }
    if wg_prev_valid[pSlot] != 0u && !affectedOct {
      let octMax = i32(GI_OCT_SIZE) - 1;
      var accRad = vec3f(0.0);
      var accSky = 0.0;
      var accSkyDir = vec3f(0.0);
      var accNearVis = 0.0;
      var accFiniteDist = 0.0;
      var accFiniteW = 0.0;
      var accSkyW = 0.0;
      var accW = 0.0;
      let pCnt = wg_prev_count[pSlot];
      for (var k = 0u; k < pCnt; k++) {
        let pw = wg_prev_weights[pBase4 + k];
        let pCoord = wg_prev_coords[pBase4 + k];
        let prevN = wg_prev_normals[pBase4 + k];
        let baseTex = pCoord * i32(GI_OCT_SIZE);
        if dot(curN, prevN) >= 0.998 && ((curN.z >= 0.0) == (prevN.z >= 0.0)) {
          let pv = textureLoad(gi_oct_prev, baseTex + vec2i(localId.xy), 0);
          if pv.a >= 0.0 {
            let ps = gi_oct_sky_read_prev(pCoord, prevGridX, i32(localId.x), i32(localId.y), worldDir);
            accRad += max(pv.rgb, vec3f(0.0)) * pw;
            accSky += ps.skyVis * pw;
            accSkyDir += ps.skyDir * (ps.skyVis * pw);
            accNearVis += ps.nearVis * pw;
            if pv.a >= GI_OCT_DIST_SKY_THRESHOLD {
              accSkyW += pw;
            } else {
              accFiniteDist += pv.a * pw;
              accFiniteW += pw;
            }
            accW += pw;
          }
        } else {
          let prevBasis = gi_probe_basis(prevN);
          let prevLocal = vec3f(dot(worldDir, prevBasis[0]), dot(worldDir, prevBasis[1]), dot(worldDir, prevBasis[2]));
          if prevLocal.z > 0.01 {
            let pOctUv = gi_hemi_oct_encode(prevLocal) * 0.5 + vec2f(0.5);
            let fCoord = pOctUv * f32(GI_OCT_SIZE) - vec2f(0.5);
            let c0 = vec2i(floor(fCoord));
            let ff = fCoord - floor(fCoord);
            var cRad = vec3f(0.0);
            var cSky = 0.0;
            var cSkyDir = vec3f(0.0);
            var cNearVis = 0.0;
            var cFiniteDist = 0.0;
            var cFiniteW = 0.0;
            var cSkyW = 0.0;
            var cW = 0.0;
            for (var oy = 0; oy <= 1; oy++) {
              for (var ox = 0; ox <= 1; ox++) {
                let tc = clamp(c0 + vec2i(ox, oy), vec2i(0), vec2i(octMax));
                let bw = select(1.0 - ff.x, ff.x, ox == 1) * select(1.0 - ff.y, ff.y, oy == 1);
                let pv = textureLoad(gi_oct_prev, baseTex + tc, 0);
                if pv.a >= 0.0 && bw > 1e-5 {
                  let ps = gi_oct_sky_read_prev(pCoord, prevGridX, tc.x, tc.y, worldDir);
                  cRad += max(pv.rgb, vec3f(0.0)) * bw;
                  cSky += ps.skyVis * bw;
                  cSkyDir += ps.skyDir * (ps.skyVis * bw);
                  cNearVis += ps.nearVis * bw;
                  if pv.a >= GI_OCT_DIST_SKY_THRESHOLD {
                    cSkyW += bw;
                  } else {
                    cFiniteDist += pv.a * bw;
                    cFiniteW += bw;
                  }
                  cW += bw;
                }
              }
            }
            if cW > 1e-5 {
              let cSkyMean = cSky / cW;
              let cDirNorm = select(worldDir, normalize(cSkyDir), dot(cSkyDir, cSkyDir) > 1.0e-8);
              accRad += (cRad / cW) * pw;
              accSky += cSkyMean * pw;
              accSkyDir += cDirNorm * (cSkyMean * pw);
              accNearVis += (cNearVis / cW) * pw;
              if cFiniteW >= cSkyW && cFiniteW > 1e-5 {
                accFiniteDist += (cFiniteDist / cFiniteW) * pw;
                accFiniteW += pw;
              } else {
                accSkyW += pw;
              }
              accW += pw;
            }
          }
        }
      }
      if accW > 1e-5 {
        prevRad = (accRad / accW) * expRatio;
        prevSky = saturate(accSky / accW);
        prevSkyDir = select(worldDir, normalize(accSkyDir), dot(accSkyDir, accSkyDir) > 1.0e-8);
        prevNearVis = saturate(accNearVis / accW);
        prevDist = select(GI_OCT_DIST_SKY_VALUE, accFiniteDist / accFiniteW, accFiniteW >= accSkyW && accFiniteW > 1e-5);
      }
    }

    let revertEnergyTemp = (gi_probe_params.prevDims.w & 1024u) != 0u;
    let hasPrevCell = prevDist >= 0.0;
    let newRad = wg_new_rad[flatCell];
    let newDist = wg_new_dist[flatCell];
    let hasNew = newDist >= 0.0;
    let newSky = select(0.0, 1.0, newDist >= GI_OCT_DIST_SKY_THRESHOLD);
    // M3 probe-resolved near-field visibility: matches [0.14, 0.35 m] macro corner overlap with VBAO so
    // T3 White Furnace 90-deg room corners cancel cleanly while <12 cm sub-probe contact crevices retain W_micro.
    let newNearVis = select(
      select(smoothstep(0.14, 0.35, newDist), smoothstep(0.18, 0.35, newDist), revertEnergyTemp),
      1.0,
      newDist >= GI_OCT_DIST_SKY_THRESHOLD
    );
    let rawNewSkyDir = wg_new_sky_dir[flatCell];
    let newSkyDir = select(worldDir, rawNewSkyDir, dot(rawNewSkyDir, rawNewSkyDir) > 0.1);

    if hasNew && hasPrevCell {
      let uniformPeriod = max(f32(GI_OCT_CELLS) / f32(max(spp, 1u)), 1.0);
      let packedMeta = wg_new_prio[flatCell];
      let pMode = packedMeta & 384u;
      let wCell = f32((packedMeta >> 9u) & 127u) * (1.0 / 31.75);
      let prioPeriod = ${is4x4 ? "1.0" : "select(2.0, 1.0, spp >= 16u)"};
      let bgCells = ${is4x4 ? "12.0" : "select(56.0, 48.0, spp >= 16u)"};
      let bgRays = ${is4x4 ? "f32(max(spp - 4u, 1u))" : "select(f32(max(spp - 4u, 1u)), f32(max(spp - 16u, 1u)), spp >= 16u)"};
      let legacyPeriod = select(
        select(uniformPeriod, prioPeriod, pMode == 128u),
        max(bgCells / bgRays, 1.0),
        pMode == 256u
      );
      let prioActive = pMode == 128u || pMode == 256u;
      let cellPeriod = select(select(uniformPeriod, legacyPeriod, prioActive || revertEnergyTemp),
        max(6.28318530718/(4.0*GI_OCT_CELL_MOMENTS[cellLid].w),1.0),pMode==384u);
      let isStaticFrame = (gi_probe_params.prevDims.w & 1u) != 0u;
      // M1 probe lag fix (prevDims.w bit 16; revert.gi-probe-lag): with 50 % checkerboard, prio / bg cells receive a
      // sample every 2 / 6 real frames; minAlpha 0.03..0.0375 gave open-loop tau = 67..102 frames (~111 frames closed-
      // loop via prev-lit). On 8x8 @ 8 spp (cellPeriod=8), clamp(cellPeriod / 64.0, 0.06, 0.12) yields ~8.3 samples/cell
      // (~533 effective hemisphere samples/probe) with clean < 0.3% drift over frames 240..360.
      let fastProbeSettle = (gi_probe_params.prevDims.w & 16u) != 0u;
      let staticAlpha = select(
        clamp(cellPeriod / 80.0, 0.03, 0.08),
        ${is4x4 ? "clamp(cellPeriod / 48.0, 0.045, 0.10)" : "clamp(cellPeriod / 160.0, 0.04, 0.05)"},
        fastProbeSettle
      );
      let minAlpha = select(
        clamp(cellPeriod / 100.0, 0.05, 0.09),
        staticAlpha,
        isStaticFrame
      );
      let cellHits = 1.0 + wg_out_hist[pSlot] / cellPeriod;
      let steadyAlpha = clamp(1.0 / cellHits, minAlpha, 1.0);
      // M3 exact within-cell cos*J weighted EMA: lift cap on freshly disoccluded cells (cellHits <= 3)
      // so whip-stop revealed walls converge in 2-3 frames instead of boiling for 9 frames, while keeping
      // steady-state min(steadyAlpha, 0.25) * wCell strictly <= 0.90 (exact 1.0000 stationary mean).
      let steadyCap = select(0.25, 0.65, cellHits <= 3.0);
      let weightedSteadyAlpha = select(clamp(min(steadyAlpha, steadyCap) * wCell, 0.0, 1.0), steadyAlpha, revertEnergyTemp);
      // Discrete lighting steps (stage 1) snap immediately (0.90); continuous dynamic-mesh / smooth-orbit
      // frames (stage 2): stationary camera tracks moving doors/lights briskly (0.70 -> ~2.8f prio response),
      // while moving camera holds a smoother window (0.08..0.16) so fast-whip walls remain spotless.
      let smoothTrackBase = select(
        clamp(cellPeriod * (1.0 / 32.0), 0.08, 0.16),
        0.70,
        isStaticFrame
      );
      let smoothTrackAlpha = select(clamp(smoothTrackBase * wCell, 0.0, 0.85), smoothTrackBase, revertEnergyTemp);
      let respAlpha = select(0.90, smoothTrackAlpha, lightingResponseStage >= 2u);
      let baseAlpha = select(weightedSteadyAlpha, respAlpha, lightingResponse);
      let alpha = select(baseAlpha, max(baseAlpha, select(clamp(0.45 * wCell, 0.0, 0.75), 0.45, revertEnergyTemp)), isDynProbe);
      var blendedNew = newRad;
      // Static-frame spike cap: biased (a sunlit patch is legitimately >> 5x a shadowed one). Off since M1
      // 2026-12-11; prevDims.w bit 8 (revert.gi-probe-clamps) restores it.
      if (gi_probe_params.prevDims.w & 8u) != 0u && !lightingResponse && isStaticFrame && wg_out_hist[pSlot] >= 8.0 {
        let prevLum = dot(prevRad, vec3f(0.2126, 0.7152, 0.0722));
        let newLum = dot(newRad, vec3f(0.2126, 0.7152, 0.0722));
        let spikeCap = max(prevLum * 5.0, 0.12 * curScale);
        if newLum > spikeCap {
          blendedNew *= spikeCap / max(newLum, 1e-6);
        }
      }
      outRad = mix(prevRad, blendedNew, alpha);
      outSky = mix(prevSky, newSky, alpha);
      let skyDirBlend = mix(prevSkyDir * prevSky, newSkyDir * newSky, alpha);
      outSkyDir = select(worldDir, normalize(skyDirBlend), dot(skyDirBlend, skyDirBlend) > 1.0e-8);
      outNearVis = mix(prevNearVis, newNearVis, alpha);
      let prevFinite = prevDist < GI_OCT_DIST_SKY_THRESHOLD;
      let newFinite = newDist < GI_OCT_DIST_SKY_THRESHOLD;
      if prevFinite && newFinite {
        outDist = mix(prevDist, newDist, max(alpha, 0.35));
      } else if newFinite {
        outDist = newDist;
      } else if prevFinite && outSky < 0.75 {
        outDist = prevDist;
      } else {
        outDist = GI_OCT_DIST_SKY_VALUE;
      }
    } else if hasNew {
      outRad = newRad;
      outSky = newSky;
      outSkyDir = newSkyDir;
      outNearVis = newNearVis;
      outDist = newDist;
    } else if hasPrevCell && (wg_new_prio[flatCell] & 1u) == 0u {
      // Expire untraced 8x8 oct cells strictly on discrete lighting shocks (stage 1, T_95% <= 2f).
      // NEVER wipe untraced cells during continuous smooth motion (stage 2): wiping 56/64 cells every frame
      // collapses static walls into 8-ray raw Monte Carlo boiling and 3-5x solid-angle completion flashes.
      if lightingResponseStage == 1u && !revertEnergyTemp && GI_OCT_CELLS > 16u {
        outDist = GI_OCT_DIST_UNKNOWN;
      } else {
        outRad = prevRad;
        outSky = prevSky;
        outSkyDir = prevSkyDir;
        outNearVis = prevNearVis;
        outDist = prevDist;
      }
    }
  }

  if inBounds {
    textureStore(gi_oct_cur, octPixel, vec4f(clamp(outRad, vec3f(0.0), vec3f(65000.0)), outDist));
    let dstIdx = probeIdx * GI_OCT_SKY_WORDS_PER_PROBE + cellLid;
    if dstIdx < arrayLength(&gi_oct_sky_cur) {
      gi_oct_sky_cur[dstIdx] = select(0u, gi_oct_aux_pack(outSkyDir, outSky, outNearVis), octValid && outDist >= 0.0);
    }
  }
}
`;
}

/** Pass 3B: Workgroup Shared-Memory 3x3 Parallax-Corrected Directional Reuse + Exact SH-L1 Integration (scope 241).
 * Always launches 64-thread workgroups: 4x4x4 (4 probes/WG) in performance, 8x8x1 (1 probe/WG) in quality.
 * When `worldFeedback` is enabled, reduces 9-coefficient SH-L2 Clamped-Cosine irradiance (A0=pi, A1=2*pi/3, A2=pi/4)
 * and deterministically feeds converged screen probes back into existing READY world surface-cache cells. */
export function giScreenProbeOctSpatialShWgsl(
  octSize: 4 | 8 = GI_SCREEN_PROBE_OCT_SIZE,
  worldFeedback = false,
  physical: boolean | null = null,
  depthBarrier = false,
  probeClamps = false,
  balancedCurrent = false
): string {
  const octCells = octSize * octSize;
  const probesPerWg = giScreenProbeOctProbesPerWg(octSize);
  const totalCells = octCells * probesPerWg;
  const reduceStart = octCells >> 1;
  const envWgsl =
    physical === null
      ? "fn gi_environment(_position: vec3f, _direction: vec3f) -> vec3f { return vec3f(0.0); }"
      : giWorldEnvironmentWgsl(physical);
  return /* wgsl */ `
${sharedStructsWgsl(octSize)}
${worldFeedback ? `${GI_SURFACE_CACHE_LOOKUP_WGSL}\n${GI_SURFACE_CACHE_FEEDBACK_WGSL}` : ""}
${envWgsl}

@group(0) @binding(0) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(1) var<storage, read> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(0) @binding(2) var gi_oct_cur: texture_2d<f32>;
@group(0) @binding(3) var gi_cur_meta: texture_2d<f32>;
@group(0) @binding(4) var gi_cur_age: texture_2d<u32>;
@group(0) @binding(5) var gi_out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(6) var gi_out_sh1: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(7) var gi_out_meta: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var gi_out_oct: texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var<storage, read> gi_oct_sky_cur: array<u32>;
// Storage buffer (2 x vec4u = 32 B/probe) keeps octSpatialSh strictly at 4 storage textures <= WebGPU Core limit!
@group(0) @binding(10) var<storage, read_write> gi_out_env_sh: array<vec4u>;
${balancedCurrent?`
@group(0) @binding(11) var<storage,read> gi_balanced_samples:array<vec2u>;
@group(0) @binding(12) var<storage,read> gi_balanced_dirs:array<u32>;
@group(1) @binding(0) var gi_balance_cur_id:texture_2d<u32>;
@group(1) @binding(1) var gi_balance_prev_id:texture_2d<u32>;
@group(1) @binding(2) var gi_balance_old_meta:texture_2d<f32>;
@group(1) @binding(3) var<storage,read> gi_balance_revs:array<vec4u>;
struct GiBalanceWorld {sunDirection:vec4f,sunIrradiance:vec4f,referenceCamera:vec4f}
@group(1) @binding(4) var<uniform> gi_balance_world:GiBalanceWorld;
@group(1) @binding(5) var<storage,read_write> gi_balance_receipt:array<GiBalancedMomentReceipt>;
fn gi_balance_identity(c:vec2i,m:vec4f)->u32{
 if m.a<=0.0||m.b<=0.0||any(m!=textureLoad(gi_balance_old_meta,c,0)){return 0u;}
 let sub=u32(max(i32(round(m.a))-1,0));if (sub&256u)!=0u{return 0u;}
 let px=min(vec2u(c)*gi_probe_params.cfg.x+vec2u(sub&15u,(sub>>4u)&15u),gi_probe_params.dims.xy-vec2u(1));
 let id=textureLoad(gi_balance_cur_id,vec2i(px),0).x;
 if id==0u||id>=0xff000000u||textureLoad(gi_balance_prev_id,vec2i(px),0).x!=id{return 0u;}
 let ctrl=gi_probe_params.exposureScale.w;let cap=u32(abs(ctrl));
 let curr=select(0u,cap,ctrl<0.0);let prev=cap-curr;let i=id-1u;
 if i>=cap||curr+i>=arrayLength(&gi_balance_revs)||prev+i>=arrayLength(&gi_balance_revs){return 0u;}
 let a=gi_balance_revs[curr+i];let b=gi_balance_revs[prev+i];
 return select(0u,id,a.z!=0u&&all(a==b)&&(a.w&7u)==1u);
}
`:""}
${depthBarrier ? `@group(2) @binding(8) var gi_view_depth: texture_depth_2d;` : ""}

var<workgroup> wg_nbr_pos: array<vec3f, ${probesPerWg * 9}>;
var<workgroup> wg_nbr_norm: array<vec3f, ${probesPerWg * 9}>;
var<workgroup> wg_nbr_t: array<vec3f, ${probesPerWg * 9}>;
var<workgroup> wg_nbr_b: array<vec3f, ${probesPerWg * 9}>;
var<workgroup> wg_nbr_weight: array<f32, ${probesPerWg * 9}>;
var<workgroup> wg_nbr_iso_weight: array<f32, ${probesPerWg * 9}>;
var<workgroup> wg_nbr_coord: array<vec2i, ${probesPerWg * 9}>;
var<workgroup> wg_center_hist: array<f32, ${probesPerWg}>;
var<workgroup> wg_center_stale: array<f32, ${probesPerWg}>;
var<workgroup> wg_center_meta: array<vec4f, ${probesPerWg}>;
var<workgroup> wg_coplanar_cnt: array<atomic<u32>, ${probesPerWg}>;
var<workgroup> wg_barrier_cnt: array<atomic<u32>, ${probesPerWg}>;

var<workgroup> wg_sh_r: array<vec4f, ${totalCells}>;
var<workgroup> wg_sh_g: array<vec4f, ${totalCells}>;
var<workgroup> wg_sh_b: array<vec4f, ${totalCells}>;
var<workgroup> wg_aux: array<vec2f, ${totalCells}>; // x=skyWeightedOmega, y=validOmega
var<workgroup> wg_direction_count: array<u32, ${totalCells}>; // exact actual directional support, including black

struct GiOctCellAux {
  skyDir: vec3f,
  skyVis: f32,
  nearVis: f32,
}

fn gi_oct_sky_read_cur(pCoord: vec2i, gridX: u32, cx: i32, cy: i32, fallbackDir: vec3f) -> GiOctCellAux {
  let pIdx = u32(pCoord.y) * gridX + u32(pCoord.x);
  let cell = u32(cy) * GI_OCT_SIZE + u32(cx);
  let wIdx = pIdx * GI_OCT_SKY_WORDS_PER_PROBE + cell;
  if wIdx >= arrayLength(&gi_oct_sky_cur) {
    return GiOctCellAux(fallbackDir, 0.0, 1.0);
  }
  let raw = gi_oct_sky_cur[wIdx];
  let skyVis = f32((raw >> 16u) & 255u) * (1.0 / 255.0);
  let nearVis = 1.0 - f32(raw >> 24u) * (1.0 / 255.0);
  var skyDir = fallbackDir;
  if skyVis > 1.0e-4 {
    let octE = unpack4x8snorm(raw & 0xffffu).xy;
    skyDir = gi_probe_oct_decode(octE);
  }
  return GiOctCellAux(skyDir, skyVis, nearVis);
}

// 3x3 coplanar directional gather footprint (+-16 px) paired with R2 QMC SurfaceCache.
const GI_OCT_REUSE_OFFS = array<vec2i, 9>(
  vec2i(0, 0),
  vec2i(-1, 0), vec2i(1, 0), vec2i(0, -1), vec2i(0, 1),
  vec2i(-1, -1), vec2i(1, -1), vec2i(-1, 1), vec2i(1, 1)
);

@compute @workgroup_size(${octSize}, ${octSize}, ${probesPerWg})
fn gi_screen_probe_oct_spatial_sh(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u
) {
  let grid = gi_probe_params.dims.zw;
  let pSlot = localId.z;
  let cellLid = localId.y * ${octSize}u + localId.x;
  let pBaseCell = pSlot * ${octCells}u;
  let flatCell = pBaseCell + cellLid;
  let pBase9 = pSlot * 9u;
  let probeCoordU = vec2u(wgId.x * ${probesPerWg}u + pSlot, wgId.y);
  let inBounds = all(probeCoordU < grid);
  let probeCoord = vec2i(probeCoordU);
  let centerIdx = select(0u, probeCoordU.y * grid.x + probeCoordU.x, inBounds);
  let cGeom = gi_probe_geometry[centerIdx];

  // Lanes 0..8 of each probe cooperatively load the 9-tap neighbor geometries with plane-distance & Reverse-Z depth barriers.
  if cellLid == 0u {
    atomicStore(&wg_coplanar_cnt[pSlot], 0u);
    atomicStore(&wg_barrier_cnt[pSlot], 0u);
    if inBounds {
      wg_center_meta[pSlot] = textureLoad(gi_cur_meta, probeCoord, 0);
      let age = unpack2x16float(textureLoad(gi_cur_age, probeCoord, 0).x);
      wg_center_hist[pSlot] = age.x;
      wg_center_stale[pSlot] = age.y;
    } else {
      wg_center_meta[pSlot] = vec4f(0.0);
      wg_center_hist[pSlot] = 0.0;
      wg_center_stale[pSlot] = 0.0;
    }
  }
  workgroupBarrier();
  let revertRooflineSetup = (gi_probe_params.prevDims.w & 8192u) != 0u;
  // M3 Roofline: on converged static 8x8 probes (hist >= 13, no camera reset/lighting shock), gather the symmetric
  // 5-tap axial cross (center + L/R/U/D, skipping the 4 diagonals = 44% fewer oct loads & depth barriers than 3x3)
  // with zero H/V frame-alternation flicker and 67% lower octFiltered variance on glossy spheres & offscreen bleed.
  let axial5Active = !revertRooflineSetup && ${octSize === 8 ? "true" : "false"} &&
    wg_center_hist[pSlot] >= 13.0 && gi_probe_params.flags.x == 0u && gi_probe_params.flags.y == 0u;
  if cellLid < 9u {
    let nSlot = pBase9 + cellLid;
    let off = GI_OCT_REUSE_OFFS[cellLid];
    let at = probeCoord + off;
    wg_nbr_coord[nSlot] = at;
    wg_nbr_pos[nSlot] = vec3f(0.0);
    wg_nbr_norm[nSlot] = vec3f(0.0, 1.0, 0.0);
    wg_nbr_weight[nSlot] = 0.0;
    wg_nbr_iso_weight[nSlot] = 0.0;
    let skipAltSlot = axial5Active && (cellLid >= 5u);
    if !skipAltSlot && inBounds && cGeom.normalValid.w > 0.5 && all(at >= vec2i(0)) && all(at < vec2i(grid)) {
      let nIdx = u32(at.y) * grid.x + u32(at.x);
      let nGeom = gi_probe_geometry[nIdx];
      if nGeom.normalValid.w > 0.5 {
        if cellLid == 0u {
          let cb = gi_probe_basis(nGeom.normalValid.xyz);
          wg_nbr_pos[nSlot] = nGeom.positionDepth.xyz;
          wg_nbr_norm[nSlot] = nGeom.normalValid.xyz;
          wg_nbr_t[nSlot] = cb[0];
          wg_nbr_b[nSlot] = cb[1];
          wg_nbr_weight[nSlot] = 1.0;
        } else {
          var depthBlocked = false;
          ${
            depthBarrier
              ? `if (gi_probe_params.prevDims.w & 1024u) == 0u {
            let extF = vec2f(gi_probe_params.dims.xy) - vec2f(1.0);
            let extMaxI = vec2i(gi_probe_params.dims.xy) - vec2i(1);
            let tileF = f32(max(gi_probe_params.cfg.x, 1u));
            let cSub = u32(max(i32(round(cGeom.normalValid.w)) - 1, 0));
            let nSub = u32(max(i32(round(nGeom.normalValid.w)) - 1, 0));
            let cPx = clamp(vec2f(probeCoord) * tileF + vec2f(f32(cSub & 15u), f32((cSub >> 4u) & 15u)), vec2f(0.0), extF);
            let nPx = clamp(vec2f(at) * tileF + vec2f(f32(nSub & 15u), f32((nSub >> 4u) & 15u)), vec2f(0.0), extF);
            let cRevZ = textureLoad(gi_view_depth, clamp(vec2i(round(cPx)), vec2i(0), extMaxI), 0);
            let nRevZ = textureLoad(gi_view_depth, clamp(vec2i(round(nPx)), vec2i(0), extMaxI), 0);
            if cRevZ > 0.0 && nRevZ > 0.0 {
              // On flat coplanar walls (nDot >= 0.95), projective 1/z is exact -> tight 1.006 catches >= 4 cm
              // protruding thin walls/shelves/ribs; on curved spheres (nDot < 0.95), allow convex sagitta (1.035).
              let maxRevMul = select(1.035, 1.006, dot(nGeom.normalValid.xyz, cGeom.normalValid.xyz) >= 0.95);
              for (var s = 1u; s <= 3u; s++) {
                let tf = f32(s) * 0.25;
                let midPx = clamp(vec2i(round(mix(cPx, nPx, tf))), vec2i(0), extMaxI);
                let midRevZ = textureLoad(gi_view_depth, midPx, 0);
                let expRevZ = mix(cRevZ, nRevZ, tf);
                if midRevZ <= 0.0 || midRevZ > expRevZ * maxRevMul || midRevZ < expRevZ * 0.985 {
                  depthBlocked = true;
                  break;
                }
              }
            }
          }`
              : ""
          }
          if depthBlocked {
            atomicAdd(&wg_barrier_cnt[pSlot], 1u);
          } else {
            let cPos = cGeom.positionDepth.xyz;
            let cDepth = cGeom.positionDepth.w;
            let cN = cGeom.normalValid.xyz;
            let nPos = nGeom.positionDepth.xyz;
            let nN = nGeom.normalValid.xyz;
            let nDot = dot(nN, cN);
            let relD = abs(nGeom.positionDepth.w - cDepth) / max(cDepth, 0.1);
            let planeDist = abs(dot(nPos - cPos, cN));
            let revertEnergyNbr = (gi_probe_params.prevDims.w & 1024u) != 0u;
            let maxPlane = select(max(0.05, cDepth * 0.014), max(0.12, cDepth * 0.025), revertEnergyNbr);
            let d2 = f32(off.x * off.x + off.y * off.y);
            let spatial = exp(-d2 * 0.12);
            if nDot >= 0.78 && relD <= 0.22 && planeDist <= maxPlane {
              let w = spatial * exp(-planeDist / max(maxPlane * 0.5, 0.04)) * pow(nDot, 6.0);
              let nb = gi_probe_basis(nN);
              wg_nbr_pos[nSlot] = nPos;
              wg_nbr_norm[nSlot] = nN;
              wg_nbr_t[nSlot] = nb[0];
              wg_nbr_b[nSlot] = nb[1];
              wg_nbr_weight[nSlot] = w;
              atomicAdd(&wg_coplanar_cnt[pSlot], 1u);
            } else if nDot >= 0.25 && relD <= 0.075 && length(nPos - cPos) <= max(0.45, cDepth * 0.06) &&
              (revertEnergyNbr || (nDot < 0.85 && planeDist <= max(0.08, cDepth * 0.018))) {
              let isoW = spatial * exp(-relD * 28.0) * (nDot * nDot);
              let nb = gi_probe_basis(nN);
              wg_nbr_pos[nSlot] = nPos;
              wg_nbr_norm[nSlot] = nN;
              wg_nbr_t[nSlot] = nb[0];
              wg_nbr_b[nSlot] = nb[1];
              wg_nbr_iso_weight[nSlot] = isoW;
            }
          }
        }
      }
    }
  }
  workgroupBarrier();

  let probeValid = inBounds && cGeom.normalValid.w > 0.5 && wg_center_meta[pSlot].a > 0.0 && wg_center_meta[pSlot].b > 0.0;
  wg_sh_r[flatCell] = vec4f(0.0);
  wg_sh_g[flatCell] = vec4f(0.0);
  wg_sh_b[flatCell] = vec4f(0.0);
  wg_aux[flatCell] = vec2f(0.0);
  wg_direction_count[flatCell] = 0u;

  let curScale = gi_probe_scale_cur(gi_probe_params.exposureScale);
  let invCurScale = 1.0 / curScale;
  let octOutCoord = probeCoord * i32(GI_OCT_SIZE) + vec2i(localId.xy);
  var octOutVal = vec4f(0.0, 0.0, 0.0, GI_OCT_DIST_UNKNOWN);
  var myEnvRad = vec3f(0.0);
  var myEnvDir = vec3f(0.0);
  var myEnvOmega = 0.0;
  var myNearVisCos = 0.0;
  var myNearCosOmega = 0.0;

  if probeValid {
    let cPos = cGeom.positionDepth.xyz;
    let cN = cGeom.normalValid.xyz;

    let cellE = ((vec2f(localId.xy) + vec2f(0.5)) / f32(GI_OCT_SIZE)) * 2.0 - vec2f(1.0);
    let localDir = gi_hemi_oct_decode(cellE);
    let dCenter = normalize(wg_nbr_t[pBase9] * localDir.x + wg_nbr_b[pBase9] * localDir.y + cN * localDir.z);
    let cellMom = GI_OCT_CELL_MOMENTS[cellLid];
    let dOmega = cellMom.w;
    let worldMom = wg_nbr_t[pBase9] * cellMom.x + wg_nbr_b[pBase9] * cellMom.y + cN * cellMom.z;

    let revertEnergySpatial = (gi_probe_params.prevDims.w & 1024u) != 0u;
    let cVal = textureLoad(gi_oct_cur, probeCoord * i32(GI_OCT_SIZE) + vec2i(localId.xy), 0);
    let cValid = cVal.a >= 0.0;
    let cIsSky = cVal.a >= GI_OCT_DIST_SKY_THRESHOLD;
    let cHitDist = cVal.a;
    var cAux = GiOctCellAux(dCenter, 0.0, 1.0);
    if cValid {
      cAux = gi_oct_sky_read_cur(probeCoord, grid.x, i32(localId.x), i32(localId.y), dCenter);
    }
    let cSkyFrac = cAux.skyVis;
    let cSkyDir = cAux.skyDir;

    // M3 exact ray-integrated near-field visibility (eliminates arithmetic outDist averaging bias in corners/ribs).
    let cNearVis = select(cAux.nearVis, select(smoothstep(0.18, 0.35, cHitDist), 1.0, cIsSky), revertEnergySpatial);
    var radAcc = select(vec3f(0.0), max(cVal.rgb, vec3f(0.0)), cValid);
    var skyAcc = select(0.0, cSkyFrac, cValid);
    var skyDirAcc = select(vec3f(0.0), cSkyDir * cSkyFrac, cValid);
    var nearVisAcc = select(0.0, cNearVis, cValid);
    var wAcc = select(0.0, 1.0, cValid);${
      probeClamps
        ? `
    var tapCount = select(0u, 1u, cValid);
    var maxTapLum = select(0.0, dot(max(cVal.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)), cValid);
    var maxTapRad = select(vec3f(0.0), max(cVal.rgb, vec3f(0.0)), cValid);
    var maxTapSky = select(0.0, cSkyFrac, cValid);
    var maxTapSkyDir = select(vec3f(0.0), cSkyDir, cValid);
    var maxTapW = select(0.0, 1.0, cValid);`
        : ""
    }

    let histT = saturate((wg_center_hist[pSlot] - 4.0) * (1.0 / 12.0));
    let useIsoReuse = atomicLoad(&wg_coplanar_cnt[pSlot]) < 2u;
    let revertRooflineOct = (gi_probe_params.prevDims.w & 8192u) != 0u;
    let useAxial5Loop = axial5Active && cValid;
    let kEnd = select(9u, 5u, useAxial5Loop);
    let nearBarrierOct = atomicLoad(&wg_barrier_cnt[pSlot]) > 0u;
    for (var k = 1u; k < kEnd; k++) {
      let nSlot = pBase9 + k;
      let strictW = wg_nbr_weight[nSlot];
      let isIsoNbr = strictW <= 1e-4;
      let nPos = wg_nbr_pos[nSlot];
      let nN = wg_nbr_norm[nSlot];
      let nCoord = wg_nbr_coord[nSlot];
      // M3: keep non-coplanar / narrow-crevice neighbors razor-sharp (floor 0.06..0.08), while pooling
      // strictly coplanar same-wall neighbors cleanly both on open walls (0.72..0.82) AND along 90-deg
      // floor/ceiling creases (0.42..0.50; perpendicular walls already have strictW == 0 -> 0 corner bleed,
      // eliminating isolated single-probe bright white semi-circle blobs on box-floor & ceiling-wall seams).
      let sameWallCoplanar = !isIsoNbr && dot(nN, cN) >= 0.98 && abs(dot(nPos - cPos, cN)) <= 0.03;
      let flatCoplanar = sameWallCoplanar && !nearBarrierOct;
      let creaseCoplanar = sameWallCoplanar && nearBarrierOct && cNearVis >= 0.55;
      let smoothCurved = isIsoNbr && !nearBarrierOct;
      let flatFloor = select(${octSize === 8 ? "0.72" : "0.75"}, 0.82, useAxial5Loop);
      let creaseFloor = select(${octSize === 8 ? "0.42" : "0.45"}, 0.50, useAxial5Loop);
      let curvedFloor = select(${octSize === 8 ? "0.35" : "0.38"}, 0.48, useAxial5Loop);
      let barrierFloor = select(${octSize === 8 ? "0.06" : "0.18"}, 0.08, useAxial5Loop);
      let histReuseFloor = select(
        select(select(barrierFloor, curvedFloor, smoothCurved), creaseFloor, creaseCoplanar),
        flatFloor,
        flatCoplanar
      );
      let histReuseScale = select(select(1.0, mix(1.0, histReuseFloor, histT), cValid), 1.0, revertEnergySpatial);
      let nw = select(strictW, select(0.0, wg_nbr_iso_weight[nSlot] * 0.75, useIsoReuse), isIsoNbr) * histReuseScale;
      if nw <= 1e-4 {
        continue;
      }

      var dFromNbr = dCenter;
      if cValid && !cIsSky && cHitDist > 0.05 {
        let pHit = cPos + dCenter * cHitDist;
        let toHit = pHit - nPos;
        let toLen = length(toHit);
        if toLen <= 0.05 {
          continue;
        }
        dFromNbr = toHit / toLen;
      }
      if dot(dFromNbr, nN) <= 0.02 {
        continue;
      }

      var nVal = vec4f(0.0, 0.0, 0.0, GI_OCT_DIST_UNKNOWN);
      var nSkyFrac = 0.0;
      var nSkyDir = dFromNbr;
      var nAuxNearVis = 1.0;
      // M3 Roofline: 8x8 oct half-cell width is 11.25 deg (cos=0.9808); 0.990 (8.1 deg) stays strictly inside the same
      // cell while lifting coalesced warp loads on coplanar walls from ~45% to >85%.
      let sameDirCos = select(0.990, 0.998, revertRooflineOct);
      let sameNormCos = select(0.995, 0.998, revertRooflineOct);
      let sameFrame = dot(nN, cN) >= sameNormCos && ((nN.z >= 0.0) == (cN.z >= 0.0)) && dot(dFromNbr, dCenter) >= sameDirCos;
      let nBaseTex = nCoord * i32(GI_OCT_SIZE);
      if sameFrame {
        nVal = textureLoad(gi_oct_cur, nBaseTex + vec2i(localId.xy), 0);
        if nVal.a >= 0.0 {
          let ns = gi_oct_sky_read_cur(nCoord, grid.x, i32(localId.x), i32(localId.y), dCenter);
          nSkyFrac = ns.skyVis;
          nSkyDir = ns.skyDir;
          nAuxNearVis = ns.nearVis;
        }
      } else {
        let nLocal = vec3f(dot(dFromNbr, wg_nbr_t[nSlot]), dot(dFromNbr, wg_nbr_b[nSlot]), dot(dFromNbr, nN));
        if nLocal.z <= 0.01 {
          continue;
        }
        let nOctUv = gi_hemi_oct_encode(nLocal) * 0.5 + vec2f(0.5);
        let fCoord = nOctUv * f32(GI_OCT_SIZE) - vec2f(0.5);
        let octMax = i32(GI_OCT_SIZE) - 1;
        ${
          octSize === 8
            ? `// M3 Roofline: compile-time single nearest-cell fetch on 8x8 oct (dead-strips 2x2 bilinear loop -> -25 VGPRs & sharper sky/wall edges).
        let tc = clamp(vec2i(round(fCoord)), vec2i(0), vec2i(octMax));
        let pv = textureLoad(gi_oct_cur, nBaseTex + tc, 0);
        if pv.a >= 0.0 {
          let ns = gi_oct_sky_read_cur(nCoord, grid.x, tc.x, tc.y, dFromNbr);
          nVal = vec4f(max(pv.rgb, vec3f(0.0)), pv.a);
          nSkyFrac = ns.skyVis;
          nSkyDir = ns.skyDir;
          nAuxNearVis = ns.nearVis;
        }`
            : `let c0 = vec2i(floor(fCoord));
        let ff = fCoord - floor(fCoord);
        var bRad = vec3f(0.0);
        var bSky = 0.0;
        var bSkyDir = vec3f(0.0);
        var bNearVis = 0.0;
        var bFiniteDist = 0.0;
        var bFiniteW = 0.0;
        var bSkyW = 0.0;
        var bW = 0.0;
        for (var oy = 0; oy <= 1; oy++) {
          for (var ox = 0; ox <= 1; ox++) {
            let tc = clamp(c0 + vec2i(ox, oy), vec2i(0), vec2i(octMax));
            let bw = select(1.0 - ff.x, ff.x, ox == 1) * select(1.0 - ff.y, ff.y, oy == 1);
            if bw <= 1e-5 { continue; }
            let pv = textureLoad(gi_oct_cur, nBaseTex + tc, 0);
            if pv.a >= 0.0 {
              let ns = gi_oct_sky_read_cur(nCoord, grid.x, tc.x, tc.y, dFromNbr);
              bRad += max(pv.rgb, vec3f(0.0)) * bw;
              bSky += ns.skyVis * bw;
              bSkyDir += ns.skyDir * (ns.skyVis * bw);
              bNearVis += ns.nearVis * bw;
              if pv.a >= GI_OCT_DIST_SKY_THRESHOLD {
                bSkyW += bw;
              } else {
                bFiniteDist += pv.a * bw;
                bFiniteW += bw;
              }
              bW += bw;
            }
          }
        }
        if bW > 1e-5 {
          let bDist = select(GI_OCT_DIST_SKY_VALUE, bFiniteDist / bFiniteW, bFiniteW >= bSkyW && bFiniteW > 1e-5);
          nVal = vec4f(bRad / bW, bDist);
          nSkyFrac = saturate(bSky / bW);
          nSkyDir = select(dFromNbr, normalize(bSkyDir), dot(bSkyDir, bSkyDir) > 1.0e-8);
          nAuxNearVis = saturate(bNearVis / bW);
        }`
        }
      }
      if nVal.a < 0.0 {
        continue;
      }
      let nIsSky = nVal.a >= GI_OCT_DIST_SKY_THRESHOLD;
      // M3 unbiased symmetric sky/finite & hit-distance consistency (eliminates Chebyshev survivorship bias):
      // For near occluders (< 1.25 m: louvers, ribs, pillars, 5 cm thin walls, sphere contact), strictly reject
      // sky/finite mixing so zero sky leaks past thin geometry. For far apertures (>= 1.25 m: skylights/windows
      // framed by distant walls/ceilings), accept symmetrically with identical parallaxW = 1.0 (w(C,N) == w(N,C),
      // 0% energy bias, 3.8-5.5x lower partial-skylight shot noise before SH projection!).
      let crossSky = cValid && (cIsSky != nIsSky);
      let crossFinDist = select(nVal.a, cHitDist, !cIsSky);
      if !revertEnergySpatial && crossSky && crossFinDist < 1.25 {
        continue;
      }
      var parallaxW = 1.0;
      var nNearVis = select(nAuxNearVis, 1.0, revertEnergySpatial);
      if !nIsSky && !(crossSky && !revertEnergySpatial) {
        let pHitN = nPos + dFromNbr * nVal.a;
        let fromCenter = pHitN - cPos;
        let fcLen = length(fromCenter);
        // P1 unbiased Frame-1 coplanar fill: on open flat walls (!nearBarrierOct && flatCoplanar) when filling
        // an untraced cell (!cValid), accept finite hits >= 0.35 m symmetrically so nearby shaded walls (0.5..2 m)
        // are never selectively dropped while far sunlit walls (8..18 m) survive (+6.8% age=1 whip seam bias).
        let symmetricFlatFill = !revertEnergySpatial && !cValid && flatCoplanar && nVal.a >= 0.35;
        if !isIsoNbr {
          if fcLen <= 0.03 || dot(fromCenter, cN) <= 0.0 {
            continue;
          }
          if !symmetricFlatFill {
            var cosAng = dot(fromCenter / fcLen, dCenter);
            if !revertEnergySpatial && cValid && !cIsSky {
              let dMin = min(cHitDist, nVal.a);
              let dMax = max(cHitDist, nVal.a);
              if (dMin < 0.65 && dMin < 0.55 * dMax) || (dMin < 1.25 && dMin < 0.35 * dMax) {
                continue;
              }
              cosAng = min(cosAng, dot(dFromNbr, dCenter));
            }
            // When filling an untraced Frame-1 empty cell (!cValid), relax the parallax cone to 0.45.
            // For 4x4 performance oct cells (~40 deg wide), use 0.68 (~47 deg) so coplanar 3x3 peers share
            // cleanly instead of rejecting valid neighbor cells and leaving low-frequency wall clouds.
            let minCos = select(${octSize === 4 ? "0.68" : "0.80"}, 0.45, !cValid);
            if cosAng < minCos {
              continue;
            }
            let angNorm = saturate((cosAng - minCos) / max(1.0 - minCos, 1e-4));
            parallaxW = angNorm * angNorm;
          }
        } else if fcLen <= 0.08 {
          continue;
        }
        let fcNear = select(smoothstep(0.14, 0.35, fcLen), smoothstep(0.18, 0.35, fcLen), revertEnergySpatial);
        nNearVis = select(select(min(nAuxNearVis, fcNear), nAuxNearVis, sameFrame), fcNear, revertEnergySpatial);
      }

      let w = nw * parallaxW;
      let tapRad = max(nVal.rgb, vec3f(0.0));
      let tapSky = nSkyFrac;${
        probeClamps
          ? `
      let tapLum = dot(tapRad, vec3f(0.2126, 0.7152, 0.0722));
      if tapLum > maxTapLum {
        maxTapLum = tapLum;
        maxTapRad = tapRad;
        maxTapSky = tapSky;
        maxTapSkyDir = nSkyDir;
        maxTapW = w;
      }`
          : ""
      }
      radAcc += tapRad * w;
      skyAcc += tapSky * w;
      skyDirAcc += nSkyDir * (tapSky * w);
      nearVisAcc += nNearVis * w;
      wAcc += w;${probeClamps ? "\n      tapCount += 1u;" : ""}
    }
    // T2 directional-space Ring-2 (+-2 probes = +-32 px, midpoint-verified via LDS Ring-1) coplanar reuse:
    // Active strictly on open flat walls (!nearBarrierOct && coplanar >= 4) during whips/motion (0.000 ms static
    // converged cost, 0 extra dispatches, 0 B VRAM/LDS). Paired with 4x2 Latin-tile stratification, populates
    // 64/64 fine oct cells directly with 2-3 stratified rays on Frame 1 before SH projection, strictly gating
    // far/sky hits (dist >= 0.80 m) so near-field contact shadows, corners, ribs, and 5 cm thin walls stay razor-sharp.
    let isMovingOrDynOct = (gi_probe_params.prevDims.w & 1u) == 0u || gi_probe_params.flags.y >= 2u;
    // Keep gentle coplanar Ring-2 reuse active on open flat walls & vertical concrete pillars (coplanar >= 2)
    // strictly for far/sky hits (dist >= 0.80 m && !nearBarrierOct) so 8-spp probes never form 16x16 leopard
    // mottling while contact crevices, corners, ribs, and 5 cm thin walls remain razor-sharp.
    let allowRing2Oct = !revertEnergySpatial && !axial5Active && !nearBarrierOct &&
      atomicLoad(&wg_coplanar_cnt[pSlot]) >= 2u &&
      (!cValid || cIsSky || cHitDist >= 0.80);
    if allowRing2Oct {
      let cDynBit = u32(max(i32(round(cGeom.normalValid.w)) - 1, 0)) & 256u;
      let cDepthOct = cGeom.positionDepth.w;
      let ring2Decay = select(
        mix(0.45, 1.0, saturate((16.0 - wg_center_hist[pSlot]) * (1.0 / 10.0))),
        1.0,
        isMovingOrDynOct || !cValid
      );
      let gridI2 = vec2i(grid);
      for (var k2 = 1u; k2 < 9u; k2++) {
        // Free LDS midpoint check: Ring-1 neighbor k2 MUST be strictly coplanar on the same wall!
        let midSlot = pBase9 + k2;
        if wg_nbr_weight[midSlot] <= 1e-4 || dot(wg_nbr_norm[midSlot], cN) < 0.98 ||
           abs(dot(wg_nbr_pos[midSlot] - cPos, cN)) > 0.03 {
          continue;
        }
        let n2Coord = probeCoord + GI_OCT_REUSE_OFFS[k2] * 2;
        if any(n2Coord < vec2i(0)) || any(n2Coord >= gridI2) {
          continue;
        }
        let n2Geom = gi_probe_geometry[u32(n2Coord.y) * grid.x + u32(n2Coord.x)];
        if n2Geom.normalValid.w <= 0.5 {
          continue;
        }
        let n2DynBit = u32(max(i32(round(n2Geom.normalValid.w)) - 1, 0)) & 256u;
        if n2DynBit != cDynBit {
          continue;
        }
        let n2N = n2Geom.normalValid.xyz;
        if dot(n2N, cN) < 0.98 || ((n2N.z >= 0.0) != (cN.z >= 0.0)) {
          continue;
        }
        let n2PlaneD = abs(dot(n2Geom.positionDepth.xyz - cPos, cN));
        let n2RelD = abs(n2Geom.positionDepth.w - cDepthOct) / max(cDepthOct, 0.1);
        if n2PlaneD > 0.03 || n2RelD > 0.18 {
          continue;
        }
        let n2Val = textureLoad(gi_oct_cur, n2Coord * i32(GI_OCT_SIZE) + vec2i(localId.xy), 0);
        if n2Val.a < 0.80 {
          continue;
        }
        let n2IsSky = n2Val.a >= GI_OCT_DIST_SKY_THRESHOLD;
        let crossSky2 = cValid && (cIsSky != n2IsSky);
        let crossFinDist2 = select(n2Val.a, cHitDist, !cIsSky);
        if crossSky2 && crossFinDist2 < 1.25 {
          continue;
        }
        let n2Aux = gi_oct_sky_read_cur(n2Coord, grid.x, i32(localId.x), i32(localId.y), dCenter);
        let w2 = select(0.35, 0.55, k2 <= 4u) * ring2Decay;
        radAcc += max(n2Val.rgb, vec3f(0.0)) * w2;
        skyAcc += n2Aux.skyVis * w2;
        skyDirAcc += n2Aux.skyDir * (n2Aux.skyVis * w2);
        nearVisAcc += n2Aux.nearVis * w2;
        wAcc += w2;
      }
    }${
      probeClamps
        ? `

    // Brightest-tap rejection (> 6x the rest): biased, off since M1 2026-12-11; bit 8 restores it.
    if (gi_probe_params.prevDims.w & 8u) != 0u && tapCount >= 5u && wAcc > maxTapW + 1e-4 {
      let remW = wAcc - maxTapW;
      let remMeanLum = dot(max(radAcc - maxTapRad * maxTapW, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) / remW;
      if maxTapLum > remMeanLum * 6.0 + 0.002 * curScale {
        radAcc -= maxTapRad * maxTapW;
        skyAcc -= maxTapSky * maxTapW;
        skyDirAcc -= maxTapSkyDir * (maxTapSky * maxTapW);
        wAcc = remW;
      }
    }`
        : ""
    }

    if wAcc > 1e-4 {
      let invWAcc = 1.0 / wAcc;
      let cellRad = radAcc * invWAcc;
      let cellSky = clamp(skyAcc * invWAcc, 0.0, 1.0);
      // USGRF Pillar 2: octFiltered.rgb = pure finite-distance local bounce (E_pre scaled),
      // octFiltered.a = smooth directional sky visibility V_oct_sky in [0, 1].
      octOutVal = vec4f(clamp(cellRad, vec3f(0.0), vec3f(65000.0)), cellSky);
      var envRad = vec3f(0.0);
      if cellSky > 1.0e-4 {
        let cellSkyDir = select(
          dCenter,
          normalize(skyDirAcc),
          !revertEnergySpatial && dot(skyDirAcc, skyDirAcc) > 1.0e-8
        );
        envRad = max(gi_environment(cPos, cellSkyDir), vec3f(0.0)) * (cellSky * curScale);
      }
      myEnvRad = envRad;
      myEnvDir = worldMom;
      myEnvOmega = dOmega;
      let cellNearVis = clamp(nearVisAcc * invWAcc, 0.0, 1.0);
      let cosW = max(cellMom.z, 0.0);
      myNearVisCos = cellNearVis * cosW;
      myNearCosOmega = cosW;
      wg_sh_r[flatCell] = vec4f(cellRad.r * dOmega, cellRad.r * worldMom);
      wg_sh_g[flatCell] = vec4f(cellRad.g * dOmega, cellRad.g * worldMom);
      wg_sh_b[flatCell] = vec4f(cellRad.b * dOmega, cellRad.b * worldMom);
      wg_aux[flatCell] = vec2f(cellSky * dOmega, dOmega);
      // A neighboring estimate may reconstruct the display, but is not an
      // observed center direction and therefore cannot certify cache feedback.
      wg_direction_count[flatCell] = select(0u,1u,cValid);
    }
  }
  workgroupBarrier();
  // Pass A tree reduction: zero extra VGPRs (64->1 or 16->1; high Turing register occupancy).
  for (var stride = ${reduceStart}u; stride > 0u; stride >>= 1u) {
    if cellLid < stride {
      wg_sh_r[flatCell] += wg_sh_r[flatCell + stride];
      wg_sh_g[flatCell] += wg_sh_g[flatCell + stride];
      wg_sh_b[flatCell] += wg_sh_b[flatCell + stride];
      wg_aux[flatCell] += wg_aux[flatCell + stride];
      wg_direction_count[flatCell] += wg_direction_count[flatCell + stride];
    }
    workgroupBarrier();
  }

  let coplanarNbrs = atomicLoad(&wg_coplanar_cnt[pSlot]);
  let hasProbeData = wg_center_hist[pSlot] > 0.0 || coplanarNbrs > 0u;
  if inBounds {
    textureStore(gi_out_oct, octOutCoord, octOutVal);
  }

  let local_sh_r_sum = wg_sh_r[pBaseCell];
  let local_sh_g_sum = wg_sh_g[pBaseCell];
  let local_sh_b_sum = wg_sh_b[pBaseCell];
  let saved_aux = wg_aux[pBaseCell];
  let complete_direction_support = wg_direction_count[pBaseCell] == GI_OCT_CELLS;
  workgroupBarrier();

  wg_sh_r[flatCell] = vec4f(myEnvRad.r * myEnvOmega, myEnvRad.r * myEnvDir);
  wg_sh_g[flatCell] = vec4f(myEnvRad.g * myEnvOmega, myEnvRad.g * myEnvDir);
  wg_sh_b[flatCell] = vec4f(myEnvRad.b * myEnvOmega, myEnvRad.b * myEnvDir);
  wg_aux[flatCell] = vec2f(myNearVisCos, myNearCosOmega);
  workgroupBarrier();

  // Pass B tree reduction: 0-frame directional SkyCloudField SH-L1 + cosine-weighted V_probe_<0.35.
  for (var stride = ${reduceStart}u; stride > 0u; stride >>= 1u) {
    if cellLid < stride {
      wg_sh_r[flatCell] += wg_sh_r[flatCell + stride];
      wg_sh_g[flatCell] += wg_sh_g[flatCell + stride];
      wg_sh_b[flatCell] += wg_sh_b[flatCell + stride];
      wg_aux[flatCell] += wg_aux[flatCell + stride];
    }
    workgroupBarrier();
  }

  let env_sh_r_sum = wg_sh_r[pBaseCell];
  let env_sh_g_sum = wg_sh_g[pBaseCell];
  let env_sh_b_sum = wg_sh_b[pBaseCell];
  let near_aux = wg_aux[pBaseCell];

  if !inBounds {
    return;
  }

  if cellLid == 0u {
    let omegaSum = saved_aux.y;
    if probeValid && omegaSum > 1e-4 && hasProbeData {
      let hasCenterHist = wg_center_hist[pSlot] > 0.0;
      let effHist = select(0.5, wg_center_hist[pSlot], hasCenterHist);
      let isFreshIsolated = coplanarNbrs < 2u && effHist < 3.0;
      let cN = cGeom.normalValid.xyz;
      let inv4Pi = 0.079577471546;
      // Fixed hemisphere measure: missing bins remain unobserved, never receive
      // the observed mean. Confidence and the exact oct sentinel preserve support.
      let sh_r = local_sh_r_sum * inv4Pi;
      let sh_g = local_sh_g_sum * inv4Pi;
      let sh_b = local_sh_b_sum * inv4Pi;
      ${balancedCurrent?`if centerIdx<arrayLength(&gi_balance_receipt){
        var sourceId=0u;
        if (gi_probe_params.prevDims.w&4194304u)!=0u&&complete_direction_support {sourceId=gi_balance_identity(probeCoord,wg_center_meta[pSlot]);}
        let frame=gi_probe_params.cfg.z;
        let lease=bitcast<u32>(gi_balance_world.sunIrradiance.w);let sun=bitcast<u32>(gi_balance_world.referenceCamera.w);
        let identity=vec4u(frame,sourceId,lease,sun);
        let old=gi_balance_receipt[centerIdx].identity;
        let activeProbe=(gi_probe_params.prevDims.w&2u)==0u||((probeCoord.x^probeCoord.y^i32(frame))&1)==0;
        if sourceId==0u {gi_balance_receipt[centerIdx].identity=vec4u(0u);}
        else if activeProbe {
          let proposal=gi_balance_receipt[centerIdx].blend;
          let priorBeta=bitcast<f32>(proposal.x);
          gi_balance_receipt[centerIdx].identity=vec4u(0u);
          let base=centerIdx*8u;
          if proposal.z==frame&&proposal.w==0u&&priorBeta>0.0&&priorBeta<=1.0&&base+7u<arrayLength(&gi_balanced_samples)&&base+7u<arrayLength(&gi_balanced_dirs){
          var rr=vec4f(0.0);var gg=vec4f(0.0);var bb=vec4f(0.0);var allKnown=true;
          let basis=gi_probe_basis(cN);
          for(var j=0u;j<4u;j++){
            let at=base+4u+j;let info=gi_balanced_dirs[at];
            let packed=gi_balanced_samples[at];let rg=unpack2x16float(packed.x);let bd=unpack2x16float(packed.y);
            if (info&448u)!=448u||bd.y<0.0{allKnown=false;continue;}
            // Sky is a known zero LOCAL term, not an unknown and not
            // a rejected source; the existing sky product is independent.
            let L=select(max(vec3f(rg,bd.x),vec3f(0.0)),vec3f(0.0),bd.y>=GI_OCT_DIST_SKY_THRESHOLD);
            let dir=normalize(basis*gi_balanced_direction(centerIdx,gi_probe_params.cfg.z,j));
            let m=vec4f(1.0,dir)*0.125;
            rr+=L.r*m;gg+=L.g*m;bb+=L.b*m;
          }
            // Actual four-ray observation; its age and source provenance are
            // separate from the old 64-bin support and directional age.
            if allKnown {gi_balance_receipt[centerIdx]=GiBalancedMomentReceipt(rr*invCurScale,gg*invCurScale,bb*invCurScale,identity,vec4u(proposal.xyz,4u));}
          }
        } else if frame-old.x!=1u||any(old.yzw!=identity.yzw){gi_balance_receipt[centerIdx].identity=vec4u(0u);}
      }`:""}
      let env_r = env_sh_r_sum * inv4Pi;
      let env_g = env_sh_g_sum * inv4Pi;
      let env_b = env_sh_b_sum * inv4Pi;
      let skyVis = clamp(saved_aux.x / 6.28318530718, 0.0, 1.0);
      let fbShR = local_sh_r_sum + env_sh_r_sum;
      let fbShG = local_sh_g_sum + env_sh_g_sum;
      let fbShB = local_sh_b_sum + env_sh_b_sum;
      let fbNormScale = invCurScale;
      let nearCosDenom = near_aux.y;
      let probeNearVis = select(1.0, clamp(near_aux.x / nearCosDenom, 0.0, 1.0), nearCosDenom > 1e-4);
      let coverage = saturate(omegaSum / 6.28318530718);
      let maxHistory = f32(max(gi_probe_params.flags.w, 1u));
      let histNorm = saturate(effHist / maxHistory);
      let staleAtten = select(1.0, 0.5, wg_center_stale[pSlot] > 0.5);
      let isolatedAtten = select(1.0, 0.55, coplanarNbrs < 2u && effHist < 4.0);
      let nbrFillAtten = select(0.65, 1.0, hasCenterHist);
      let observedCoverage=f32(wg_direction_count[pBaseCell])/f32(GI_OCT_CELLS);
      let confidence = saturate(
        min(coverage,observedCoverage) * max(saturate(effHist / 3.0), 0.50) * staleAtten * isolatedAtten * nbrFillAtten
      );
      let reactivity = select(0.0, 0.5, gi_probe_params.flags.y != 0u);
      textureStore(gi_out_sh0, probeCoord, gi_probe_pack_sh0(sh_r, sh_g));
      let rawLocal=gi_probe_pack_sh1(sh_b, skyVis, confidence, reactivity, histNorm);
      // Private local probe history high-half sign is complete directional
      // support, identical meaning to existing raw environment support bit.
      textureStore(gi_out_sh1, probeCoord,vec4u(rawLocal.xyz,rawLocal.w|select(0u,0x80000000u,complete_direction_support)));
      let envShIdx = centerIdx * 2u;
      if envShIdx + 1u < arrayLength(&gi_out_env_sh) {
        gi_out_env_sh[envShIdx] = gi_probe_pack_sh0(env_r, env_g);
        // Card H/M5 zero-VRAM transport: store V_probe_<0.35 in unused 4th scalar (reactivity slot).
        let rawEnv = gi_probe_pack_sh1(env_b, skyVis, confidence, probeNearVis, histNorm);
        // The raw env buffer high-half sign bit is private full-direction identity;
        // all scalar consumers mask it, the low-half near visibility is unchanged.
        gi_out_env_sh[envShIdx + 1u] = vec4u(rawEnv.xyz, rawEnv.w | select(0u, 0x80000000u, complete_direction_support));
      }
      textureStore(gi_out_meta, probeCoord, wg_center_meta[pSlot]);
      ${
        worldFeedback
          ? `if complete_direction_support && !isFreshIsolated &&
        gi_probe_params.flags.x == 0u &&
        effHist >= 4.0 &&
        omegaSum >= 4.2 &&
        confidence >= 0.55 {
        let cPos = cGeom.positionDepth.xyz;
        let cN = cGeom.normalValid.xyz;
        let distance = length(cPos - gi_surface_cache_world.referenceCamera.xyz);
        let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
        let lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
        let axis = gi_surface_cache_axis(cN);
        let slot = gi_surface_cache_find_ready_readonly_at_lod(cPos, axis, lod);
        if slot >= 0 {
          let cellGeom = gi_surface_cache_read_geometry(u32(slot));
          let cellSize = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
          let deltaCell = cellGeom.position - cPos;
          // View-independent coplanarity, cell-footprint & thin-wall edge guard (prevents bright-side edge
          // probes adjacent to a depth barrier from polluting a straddling SHaRC cell across a 5 cm wall).
          let nearDepthBarrier = atomicLoad(&wg_barrier_cnt[pSlot]) > 0u;
          let maxFbDist = select(0.85 * cellSize, 0.22 * cellSize, nearDepthBarrier);
          if dot(cellGeom.normal, cN) >= 0.80 &&
            abs(dot(deltaCell, cN)) <= 0.35 * cellSize &&
            dot(deltaCell, deltaCell) <= maxFbDist * maxFbDist {
            gi_surface_cache_apply_sh2_feedback(
              u32(slot),
              cN,
              fbShR,
              fbShG,
              fbShB,
              vec4f(0.0),
              vec4f(0.0),
              vec4f(0.0),
              vec3f(0.0),
              fbNormScale,
              confidence
            );
          }
        }
      }`
          : ""
      }
    } else {
      textureStore(gi_out_sh0, probeCoord, vec4u(0u));
      textureStore(gi_out_sh1, probeCoord, vec4u(0u));
      let envShIdx = centerIdx * 2u;
      if envShIdx + 1u < arrayLength(&gi_out_env_sh) {
        gi_out_env_sh[envShIdx] = vec4u(0u);
        gi_out_env_sh[envShIdx + 1u] = vec4u(0u);
      }
      // Preserve geometry meta (a=1) for valid surface probes even if Frame-1 rays returned Unknown,
      // signaling missing radiance via confidence=0 so wide À-Trous disocclusion passes can heal them
      // from coplanar converged peers instead of dropping to unoccluded blue sky IBL on fast whips.
      ${balancedCurrent?`if centerIdx<arrayLength(&gi_balance_receipt){gi_balance_receipt[centerIdx].identity=vec4u(0u);}`:""}
      textureStore(gi_out_meta, probeCoord, select(vec4f(wg_center_meta[pSlot].xyz, 0.0), wg_center_meta[pSlot], probeValid));
    }
  }
}
`;
}

/** Pass 3B2 (M3 Roofline): Dedicated 1-thread-per-probe (8,160 threads vs 522,240 threads = 64x fewer lanes)
 * SHaRC World Surface Cache feedback pass. Decoupling this from oct_spatial_sh eliminates GI_SURFACE_CACHE_*
 * VGPR bloat & the 63-idle-lane hash-table stall across all 522,240 threads of oct_spatial_sh. */
export function giScreenProbeWorldFeedbackWgsl(): string {
  return /* wgsl */ `
${SHARED_STRUCTS_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${GI_SURFACE_CACHE_FEEDBACK_WGSL}

@group(0) @binding(0) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(1) var<storage, read> gi_probe_geometry: array<GiScreenProbeGeometry>;
@group(0) @binding(2) var gi_in_sh0: texture_2d<u32>;
@group(0) @binding(3) var gi_in_sh1: texture_2d<u32>;
@group(0) @binding(4) var<storage, read> gi_in_env_sh: array<vec4u>;
@group(0) @binding(5) var gi_cur_age: texture_2d<u32>;

@compute @workgroup_size(8, 8)
fn gi_screen_probe_world_feedback(@builtin(global_invocation_id) id: vec3u) {
  let gridU = gi_probe_params.dims.zw;
  if any(id.xy >= gridU) || gi_probe_params.flags.x != 0u {
    return;
  }
  let centerIdx = id.y * gridU.x + id.x;
  let cGeom = gi_probe_geometry[centerIdx];
  if cGeom.normalValid.w <= 0.5 || (u32(max(i32(round(cGeom.normalValid.w)) - 1, 0)) & 256u) != 0u {
    return;
  }
  let probeCoord = vec2i(id.xy);
  let age = unpack2x16float(textureLoad(gi_cur_age, probeCoord, 0).x);
  if age.x < 4.0 {
    return;
  }
  let raw1 = textureLoad(gi_in_sh1, probeCoord, 0);
  let sc = unpack2x16float(raw1.z);
  let confidence = sc.y;
  let supportIdx = centerIdx * 2u + 1u;
  if supportIdx >= arrayLength(&gi_in_env_sh) || (gi_in_env_sh[supportIdx].w & 0x80000000u) == 0u || confidence < 0.55 {
    return;
  }
  let cPos = cGeom.positionDepth.xyz;
  let cN = cGeom.normalValid.xyz;
  let cDepth = cGeom.positionDepth.w;
  let revertEnergy = (gi_probe_params.prevDims.w & 1024u) != 0u;

  // Geometric thin-wall / corner / depth-discontinuity edge guard over the 4 axial neighbors (0 extra VRAM).
  var nearEdge = false;
  var coplanarCnt = 0u;
  let gridI = vec2i(gridU);
  let offs = array<vec2i, 4>(vec2i(-1, 0), vec2i(1, 0), vec2i(0, -1), vec2i(0, 1));
  for (var k = 0u; k < 4u; k++) {
    let nc = probeCoord + offs[k];
    if any(nc < vec2i(0)) || any(nc >= gridI) {
      nearEdge = true;
      continue;
    }
    let ng = gi_probe_geometry[u32(nc.y) * gridU.x + u32(nc.x)];
    if ng.normalValid.w <= 0.5 {
      nearEdge = true;
      continue;
    }
    let nDot = dot(ng.normalValid.xyz, cN);
    let relD = abs(ng.positionDepth.w - cDepth) / max(cDepth, 0.1);
    let planeD = abs(dot(ng.positionDepth.xyz - cPos, cN));
    if nDot >= 0.85 && relD <= 0.14 && planeD <= max(0.05, cDepth * 0.014) {
      coplanarCnt += 1u;
    } else {
      nearEdge = true;
    }
  }
  if coplanarCnt < 2u && age.x < 3.0 {
    return;
  }

  let distance = length(cPos - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let axis = gi_surface_cache_axis(cN);
  let slot = gi_surface_cache_find_ready_readonly_at_lod(cPos, axis, lod);
  if slot < 0 {
    return;
  }
  let cellGeom = gi_surface_cache_read_geometry(u32(slot));
  let cellSize = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let deltaCell = cellGeom.position - cPos;
  let maxFbDist = select(0.85 * cellSize, 0.22 * cellSize, nearEdge && !revertEnergy);
  if dot(cellGeom.normal, cN) < 0.80 ||
     abs(dot(deltaCell, cN)) > 0.35 * cellSize ||
     dot(deltaCell, deltaCell) > maxFbDist * maxFbDist {
    return;
  }

  let raw0 = textureLoad(gi_in_sh0, probeCoord, 0);
  var shR = vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y));
  var shG = vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w));
  var shB = vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y));
  let envShIdx = centerIdx * 2u;
  if envShIdx + 1u < arrayLength(&gi_in_env_sh) {
    let er0 = gi_in_env_sh[envShIdx];
    let er1 = gi_in_env_sh[envShIdx + 1u];
    shR += vec4f(unpack2x16float(er0.x), unpack2x16float(er0.y));
    shG += vec4f(unpack2x16float(er0.z), unpack2x16float(er0.w));
    shB += vec4f(unpack2x16float(er1.x), unpack2x16float(er1.y));
  }
  let invCurScale = 1.0 / gi_probe_scale_cur(gi_probe_params.exposureScale);
  // oct_spatial_sh stored (local + env) * (1 / 4*pi); multiply by 4*pi to recover exact hemisphere integral.
  let fourPi = 12.56637061436;
  gi_surface_cache_apply_sh2_feedback(
    u32(slot),
    cN,
    shR * fourPi,
    shG * fourPi,
    shB * fourPi,
    vec4f(0.0),
    vec4f(0.0),
    vec4f(0.0),
    vec3f(0.0),
    invCurScale,
    confidence
  );
}
`;
}

/** Current probe injection follows the independent probe-to-brick feedback
 * principle in AMD FidelityFX Brixelizer GI (MIT), but targets the existing
 * real same-source surface row instead of an unrestricted 3-D brick.
 * An actual cosine proposal replaces one existing screen ray; projection
 * happens before any temporal/spatial display reconstruction.
 */
export function giScreenProbeBrickFeedbackWgsl(physical:boolean,octSize:4|8):string{return /* wgsl */ `
${sharedStructsWgsl(octSize)}
${GPU_INSTANCE_RECORD_WGSL}
${giCurrentLightingFieldWgsl("brick_field")}
struct GiProbeEdgePacket{
 p:vec4u,n:vec4u,d:vec4u,L:vec4u,source:vec4u,
}
@group(0) @binding(0) var<uniform> gi_probe_params:GiScreenProbeParams;
@group(0) @binding(1) var<storage,read> probes:array<GiScreenProbeGeometry>;
@group(0) @binding(2) var<storage,read> rays:array<vec2u>;
@group(0) @binding(3) var<storage,read> dirs:array<u32>;
@group(0) @binding(4) var instance_ids:texture_2d<u32>;
@group(0) @binding(5) var<storage,read> ordinals:array<u32>;
@group(0) @binding(6) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(7) var<storage,read> brick_field:array<u32>;
@group(0) @binding(8) var<storage,read_write> packets:array<GiProbeEdgePacket>;
@group(0) @binding(9) var<storage,read_write> wins:array<atomic<u32>>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let count=gi_probe_params.dims.z*gi_probe_params.dims.w;
 let i=id.x;
 if i>=count||i>=arrayLength(&packets){return;}
 // Invalid every inactive/unknown row before inspecting retained buffers.
 packets[i].p.w=0xffffffffu;
 if (gi_probe_params.prevDims.w&8388608u)==0u||i>=arrayLength(&probes)||gi_probe_params.cfg.y==0u{return;}
 let xy=vec2u(i%gi_probe_params.dims.z,i/gi_probe_params.dims.z);
 let traced=(gi_probe_params.prevDims.w&2u)==0u||((xy.x^xy.y^gi_probe_params.cfg.z)&1u)==0u;
 if !traced{return;}
 let q=probes[i];if q.normalValid.w<=.5{return;}
 let sub=u32(max(i32(round(q.normalValid.w))-1,0));
 let px=min(xy*gi_probe_params.cfg.x+vec2u(sub&15u,(sub>>4u)&15u),gi_probe_params.dims.xy-vec2u(1));
 if any(px>=textureDimensions(instance_ids,0)){return;}
 let sourceId=textureLoad(instance_ids,vec2i(px),0).x;
 if sourceId==0u||sourceId>=0xff000000u||sourceId-1u>=arrayLength(&ordinals){return;}
 let ordinal=ordinals[sourceId-1u];if ordinal>=arrayLength(&instances){return;}
 let inst=instances[ordinal];let flags=inst.flags;
 if (flags&${GPU_INSTANCE_FLAGS.Active}u)==0u||(flags&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionInvalid|GPU_INSTANCE_FLAGS.HasImpostor|GPU_INSTANCE_FLAGS.ImpostorProxyFollower|GPU_INSTANCE_FLAGS.ForceImpostor}u)!=0u{return;}
 let p=q.positionDepth.xyz;let n=q.normalValid.xyz;
 let h=gi_clf_header();if h==0u{return;}
 let lease=gi_current_lighting_field_lease();
 let product=eengine_instance_product_table_slot(inst);let generation=eengine_instance_geometry_generation(inst);
 let identity=vec4u(1u,ordinal,inst.material_handle,flags);
 let geometry=vec4u(product,generation,0u,0u);
 let slot=gi_clf_probe_source_slot(p,n,identity,geometry,lease);
 if slot>=GI_CLF_CAPACITY||slot>=arrayLength(&wins){return;}
 let ray=i*gi_probe_params.cfg.y;
 // Producer marks only actual current ray outcomes and true environment,
 // never previous HDR, filtered probes, unknown or stale legacy cache.
 if ray>=arrayLength(&rays)||ray>=arrayLength(&dirs)||(dirs[ray]&0x80000040u)!=0x80000040u{return;}
 let packed=rays[ray];let bd=unpack2x16float(packed.y);
 if !(bd.y>=0.0){return;}
 let d=normalize(gi_probe_basis(n)*gi_probe_brick_direction(i,gi_probe_params.cfg.z));
 // The producer wrote actual full-precision incident RGB before display
 // packing/pre-exposure, so the feedback cannot clip a bright physical ray.
 let L=bitcast<vec3f>(packets[i].L.xyz);
 if !all(L>=vec3f(0.0))||!all(L<=vec3f(3.402823466e38)){return;}
 packets[i]=GiProbeEdgePacket(vec4u(bitcast<vec3u>(p),slot),vec4u(bitcast<vec3u>(n),lease),
   vec4u(bitcast<vec3u>(d),ordinal),vec4u(bitcast<vec3u>(L),inst.material_handle),vec4u(product,generation,flags,brick_field[h+14u]));
 // Concurrent probe collision selects one actual sample without observing
 // its radiance. Apply dispatch rechecks exact row identity and lease.
 atomicMax(&wins[slot],i+1u);
}
`;}

/** Pass 3C / 3D / 3E / 3F: Multi-Scale Coplanar Probe-Space SH-L1 À-Trous Filter (120x68 probes, ~0.02 ms/pass).
 * - step 1 & step 2 (maxGateAge == 0): monotonic B3-spline/Gaussian filter on all probes.
 * - step 4 & step 8 (maxGateAge > 0): strictly history-gated disocclusion scales (0% blur pass-through
 *   on converged probes, expanding to +-240 px strictly inside the coplanar wall barrier on Frame 1 whips). */
export function giScreenProbeShSpatialWgsl(
  step: number,
  maxGateAge = 0,
  envBufferIn = false,
  depthBarrier = false,
  envTemporal = false,
  balancedReceiptInput = false
): string {
  const stepI = Math.max(1, Math.floor(step));
  const gateAgeF = Math.max(0, Math.floor(maxGateAge));
  const isWideDisocc = gateAgeF > 0;
  const loadSh0 = (c: string) =>
    envBufferIn
      ? `gi_in_env_sh[(u32((${c}).y) * gridU.x + u32((${c}).x)) * 2u]`
      : balancedReceiptInput ? `gi_balance_load_sh0(${c})` : `textureLoad(gi_in_sh0, ${c}, 0)`;
  const loadSh1 = (c: string) =>
    envBufferIn
      ? `gi_in_env_sh[(u32((${c}).y) * gridU.x + u32((${c}).x)) * 2u + 1u]`
      : balancedReceiptInput ? `gi_balance_load_sh1(${c})` : `textureLoad(gi_in_sh1, ${c}, 0)`;
  return /* wgsl */ `
${SHARED_STRUCTS_WGSL}

@group(0) @binding(0) var<uniform> gi_probe_params: GiScreenProbeParams;
@group(0) @binding(1) var<storage, read> gi_probe_geometry: array<GiScreenProbeGeometry>;
${
  envBufferIn
    ? `@group(0) @binding(2) var<storage, read> gi_in_env_sh: array<vec4u>;`
    : `@group(0) @binding(2) var gi_in_sh0: texture_2d<u32>;
@group(0) @binding(3) var gi_in_sh1: texture_2d<u32>;`
}
@group(0) @binding(4) var gi_in_meta: texture_2d<f32>;
@group(0) @binding(5) var gi_out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(6) var gi_out_sh1: texture_storage_2d<rgba32uint, write>;
${envBufferIn ? "" : "@group(0) @binding(7) var<storage, read> gi_near_vis_env: array<vec4u>;"}
${
  envTemporal
    ? `@group(0) @binding(8) var gi_prev_env_sh0: texture_2d<u32>;
@group(0) @binding(9) var gi_prev_env_sh1: texture_2d<u32>;
@group(0) @binding(10) var gi_prev_env_meta: texture_2d<f32>;`
    : ""
}
${balancedReceiptInput?`
@group(0) @binding(8) var<storage,read> gi_balance_receipt:array<GiBalancedMomentReceipt>;
fn gi_balance_spatial_valid(c:vec2i)->bool{
 if (gi_probe_params.prevDims.w&4194304u)==0u{return false;}
 let i=u32(c.y)*gi_probe_params.dims.z+u32(c.x);if i>=arrayLength(&gi_balance_receipt){return false;}
 let r=gi_balance_receipt[i].identity;
 let blend=gi_balance_receipt[i].blend;let beta=bitcast<f32>(blend.x);
 return r.y!=0u&&gi_probe_params.cfg.z-r.x<=1u&&blend.z==r.x&&blend.w==4u&&beta>0.0&&beta<=1.0&&(textureLoad(gi_in_sh1,c,0).w&0x80000000u)!=0u;
}
fn gi_balance_load_sh0(c:vec2i)->vec4u{
 if !gi_balance_spatial_valid(c){return textureLoad(gi_in_sh0,c,0);}
 let r=gi_balance_receipt[u32(c.y)*gi_probe_params.dims.z+u32(c.x)];let scale=gi_probe_scale_cur(gi_probe_params.exposureScale);
 let old=textureLoad(gi_in_sh0,c,0);let beta=bitcast<f32>(r.blend.x);
 // Both estimates have the same physical target, with positive coefficients.
 // Conditional on the prior, the new quartet has the correct expectation;
 // the prior weighted term retains its own reconstruction error. The adaptive
 // mixture is not represented as an independent unbiased fresh observation.
 let oR=vec4f(unpack2x16float(old.x),unpack2x16float(old.y));let oG=vec4f(unpack2x16float(old.z),unpack2x16float(old.w));
 return gi_probe_pack_sh0(mix(oR,r.r*scale,beta),mix(oG,r.g*scale,beta));
}
fn gi_balance_load_sh1(c:vec2i)->vec4u{
 let q=textureLoad(gi_in_sh1,c,0);if !gi_balance_spatial_valid(c){return q;}
 let r=gi_balance_receipt[u32(c.y)*gi_probe_params.dims.z+u32(c.x)];let beta=bitcast<f32>(r.blend.x);
 let oldB=vec4f(unpack2x16float(q.x),unpack2x16float(q.y));
 let b=mix(oldB,r.b*gi_probe_scale_cur(gi_probe_params.exposureScale),beta);
 // Low sign is actual stochastic current-moment provenance; high sign
 // remains the old full-direction support, not four new observations.
 return vec4u(pack2x16float(b.xy),pack2x16float(b.zw),q.z,q.w|select(0u,0x8000u,beta==1.0));
}`:""}
${depthBarrier ? `@group(1) @binding(0) var gi_view_depth: texture_depth_2d;` : ""}

${
  depthBarrier
    ? `fn gi_probe_depth_blocked(aCoord: vec2i, aGeom: GiScreenProbeGeometry, bCoord: vec2i, bGeom: GiScreenProbeGeometry) -> bool {
  let extF = vec2f(gi_probe_params.dims.xy) - vec2f(1.0);
  let extMaxI = vec2i(gi_probe_params.dims.xy) - vec2i(1);
  let tileF = f32(max(gi_probe_params.cfg.x, 1u));
  let aSub = u32(max(i32(round(aGeom.normalValid.w)) - 1, 0));
  let bSub = u32(max(i32(round(bGeom.normalValid.w)) - 1, 0));
  let aPx = clamp(vec2f(aCoord) * tileF + vec2f(f32(aSub & 15u), f32((aSub >> 4u) & 15u)), vec2f(0.0), extF);
  let bPx = clamp(vec2f(bCoord) * tileF + vec2f(f32(bSub & 15u), f32((bSub >> 4u) & 15u)), vec2f(0.0), extF);
  let aRevZ = textureLoad(gi_view_depth, clamp(vec2i(round(aPx)), vec2i(0), extMaxI), 0);
  let bRevZ = textureLoad(gi_view_depth, clamp(vec2i(round(bPx)), vec2i(0), extMaxI), 0);
  if !(aRevZ > 0.0 && bRevZ > 0.0) {
    return false;
  }
  let maxRevMul = select(1.035, 1.006, dot(aGeom.normalValid.xyz, bGeom.normalValid.xyz) >= 0.95);
  for (var s = 1u; s <= 3u; s++) {
    let tf = f32(s) * 0.25;
    let midPx = clamp(vec2i(round(mix(aPx, bPx, tf))), vec2i(0), extMaxI);
    let midRevZ = textureLoad(gi_view_depth, midPx, 0);
    let expRevZ = mix(aRevZ, bRevZ, tf);
    if midRevZ <= 0.0 || midRevZ > expRevZ * maxRevMul || midRevZ < expRevZ * 0.985 {
      return true;
    }
  }
  return false;
}`
    : ""
}

fn gi_probe_coplanar_ok(coord: vec2i, grid: vec2i, cPos: vec3f, cN: vec3f, cDepth: f32, maxPlane: f32) -> f32 {
  if any(coord < vec2i(0)) || any(coord >= grid) {
    return 0.0;
  }
  let m = textureLoad(gi_in_meta, coord, 0);
  if m.a <= 0.0 || m.b <= 0.0 {
    return 0.0;
  }
  let idx = u32(coord.y) * u32(grid.x) + u32(coord.x);
  let g = gi_probe_geometry[idx];
  if g.normalValid.w <= 0.5 {
    return 0.0;
  }
  let nDot = dot(g.normalValid.xyz, cN);
  if nDot < 0.90 {
    return 0.0;
  }
  let relD = abs(m.b - cDepth) / max(cDepth, 0.1);
  if relD > 0.32 {
    return 0.0;
  }
  let deltaP = g.positionDepth.xyz - cPos;
  let worldDist = length(deltaP);
  if worldDist > ${isWideDisocc ? "max(2.8, cDepth * 0.65)" : "max(1.2, cDepth * 0.40)"} {
    return 0.0;
  }
  let planeDist = abs(dot(deltaP, cN));
  if planeDist > maxPlane {
    return 0.0;
  }
  return exp(-planeDist / max(maxPlane * 0.5, 1e-3)) * pow(nDot, 8.0);
}

@compute @workgroup_size(8, 8)
fn gi_screen_probe_sh_spatial(@builtin(global_invocation_id) id: vec3u) {
  let gridU = gi_probe_params.dims.zw;
  if any(id.xy >= gridU) {
    return;
  }
  let grid = vec2i(gridU);
  let center = vec2i(id.xy);
  let cMeta = textureLoad(gi_in_meta, center, 0);
  let cRaw0 = ${loadSh0("center")};
  let cRaw1 = ${loadSh1("center")};
  if !(cMeta.a > 0.0 && cMeta.b > 0.0) {
    textureStore(gi_out_sh0, center, cRaw0);
    textureStore(gi_out_sh1, center, cRaw1);
    return;
  }
  let cIdx = id.y * gridU.x + id.x;
  let cGeom = gi_probe_geometry[cIdx];
  if cGeom.normalValid.w <= 0.5 {
    textureStore(gi_out_sh0, center, cRaw0);
    textureStore(gi_out_sh1, center, cRaw1);
    return;
  }
  let cSc = unpack2x16float(cRaw1.z);
  let cHasOwn = cSc.y > 1e-4;

  let revertEnergySh = (gi_probe_params.prevDims.w & 1024u) != 0u;
  let cPos = cGeom.positionDepth.xyz;
  let cN = cGeom.normalValid.xyz;
  let cDepth = cMeta.b;
  let maxPlane = select(max(0.03, cDepth * 0.015), max(0.04, cDepth * 0.02), revertEnergySh);
  let cRh = unpack2x16float(cRaw1.w & 0x7fff7fffu);
  let maxHistory = f32(max(gi_probe_params.flags.w, 1u));
  let cAge = select(0.0, cRh.y * maxHistory, cHasOwn);
  let cNearVis = ${
    envBufferIn
      ? "saturate(cRh.x)"
      : "select(1.0, saturate(unpack2x16float(gi_near_vis_env[cIdx * 2u + 1u].w).x), cIdx * 2u + 1u < arrayLength(&gi_near_vis_env))"
  };
  ${
    isWideDisocc
      ? stepI === 4
        ? `// Step-4 coplanar probe-space smooth (strict midpoint barriers m=1..3 + full-res depth barrier + strictly
  // non-negative B3-spline weights <= 0.50/0.25 -> zero ringing lobes, zero corner/thin-wall/pillar bleed):
  // full strength on disoccluded walls (cAge < ${gateAgeF}); on open walls (cNearVis >= 0.85, 0 blur inside
  // ribs/louvers/pedestals) retain an unbiased geometry-only steady floor for performance 8 spp (0.65 still /
  // 0.85 moving/dyn) and moving quality (0.35), while static quality stays 0.0.
  let isPerfLowSpp = gi_probe_params.cfg.y <= 8u;
  let isMovingOrDyn = (gi_probe_params.prevDims.w & 1u) == 0u || gi_probe_params.flags.y >= 2u;
  // Smooth cNearVis gate (0.45..0.85) lets shadowed flat concrete columns & piers (cNearVis ~ 0.65..0.80)
  // receive strict midpoint-verified coplanar SH smoothing while tight <12 cm contact crevices stay sharp.
  let openVisW = smoothstep(0.45, 0.85, cNearVis);
  let openFloorW = select(
    select(0.0, select(0.35, select(0.65, 0.85, isMovingOrDyn), isPerfLowSpp) * openVisW, isPerfLowSpp || isMovingOrDyn),
    select(0.0, 0.35, isPerfLowSpp),
    revertEnergySh
  );
  if openFloorW <= 1e-4 && cHasOwn && cAge >= ${gateAgeF}.0 {
    textureStore(gi_out_sh0, center, cRaw0);
    textureStore(gi_out_sh1, center, cRaw1);
    return;
  }
  let steadyFloor = openFloorW;
  let disoccGate = select(1.0, max(saturate((${gateAgeF}.0 - cAge) * (1.0 / ${Math.max(1, gateAgeF - 1)}.0)), steadyFloor), cHasOwn);`
        : `// Wide disocclusion scale (step ${stepI}): strict pass-through once probe age reaches ${gateAgeF} frames
  // (never mask high-variance noise with steady +-128 px blur; directional stratification + Ring-2 oct reuse handle smoothness).
  if cHasOwn && cAge >= ${gateAgeF}.0 {
    textureStore(gi_out_sh0, center, cRaw0);
    textureStore(gi_out_sh1, center, cRaw1);
    return;
  }
  let disoccGate = select(1.0, saturate((${gateAgeF}.0 - cAge) * (1.0 / ${Math.max(1, gateAgeF - 1)}.0)), cHasOwn);`
      : `let disoccBoost = select(1.0, saturate((8.0 - cAge) * (1.0 / 7.0)), cHasOwn);`
  }

  let cW = select(0.0, max(cSc.y, 0.15), cHasOwn);
  var allLocalSupport=cHasOwn&&(cRaw1.w&0x80000000u)!=0u;
  // Distinct from complete angular history. Only an actual age0/1
  // stochastic moment, or a mixture consisting entirely of such positive
  // moments, receives this bit. Old center retains its previous fallback.
  let centerCurrentMoment=cHasOwn&&(cRaw1.w&0x8000u)!=0u;
  var allCurrentMoment=centerCurrentMoment;
  var sh_r = select(vec4f(0.0), vec4f(unpack2x16float(cRaw0.x), unpack2x16float(cRaw0.y)) * cW, cHasOwn);
  var sh_g = select(vec4f(0.0), vec4f(unpack2x16float(cRaw0.z), unpack2x16float(cRaw0.w)) * cW, cHasOwn);
  var sh_b = select(vec4f(0.0), vec4f(unpack2x16float(cRaw1.x), unpack2x16float(cRaw1.y)) * cW, cHasOwn);
  var skyAcc = select(0.0, cSc.x * cW, cHasOwn);
  var confAcc = select(0.0, cSc.y * cW, cHasOwn);
  var reactAcc = select(0.0, cRh.x * cW, cHasOwn);
  var totalW = cW;
  var tapCnt = select(0u, 1u, cHasOwn);
  let cUnweightedR = select(vec4f(0.0), vec4f(unpack2x16float(cRaw0.x), unpack2x16float(cRaw0.y)), cHasOwn);
  let cUnweightedG = select(vec4f(0.0), vec4f(unpack2x16float(cRaw0.z), unpack2x16float(cRaw0.w)), cHasOwn);
  let cUnweightedB = select(vec4f(0.0), vec4f(unpack2x16float(cRaw1.x), unpack2x16float(cRaw1.y)), cHasOwn);
  var maxTapLum = select(0.0, dot(max(vec3f(cUnweightedR.x, cUnweightedG.x, cUnweightedB.x), vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)), cHasOwn);
  var maxTapR = cUnweightedR;
  var maxTapG = cUnweightedG;
  var maxTapB = cUnweightedB;
  var maxTapSky = select(0.0, cSc.x, cHasOwn);
  var maxTapConf = select(0.0, cSc.y, cHasOwn);
  var maxTapW = cW;

  let stepI = ${stepI};
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      if dx == 0 && dy == 0 {
        continue;
      }
      let nCoord = center + vec2i(dx * stepI, dy * stepI);
      let geoW = gi_probe_coplanar_ok(nCoord, grid, cPos, cN, cDepth, maxPlane);
      if geoW <= 1e-4 {
        continue;
      }
      let nGeom = gi_probe_geometry[u32(nCoord.y) * gridU.x + u32(nCoord.x)];
      // Midpoint coplanarity + Reverse-Z screen depth barrier: rejects jumping over 5 cm thin walls, shelves, ribs, or pillars.
      // At step 2 (dual-plane checkerboard on narrow grazing faces where m=1 sits on the orthogonal face),
      // allow strictly coplanar peers (nDot >= 0.95, planeDist <= 0.5*maxPlane) whose direct full-res depth
      // ray is unobstructed so narrow grazing box faces smooth cleanly across +-32 px without losing 5 cm wall blocking.
      var pathClear = true;
      var prevHopCoord = center;
      var prevHopGeom = cGeom;
      for (var m = 1; m < stepI; m++) {
        let midCoord = center + vec2i(dx * m, dy * m);
        if gi_probe_coplanar_ok(midCoord, grid, cPos, cN, cDepth, maxPlane) <= 1e-4 {
          let allowDualSkip = ${stepI === 2 && depthBarrier ? "true" : "false"} &&
            !revertEnergySh &&
            dot(nGeom.normalValid.xyz, cN) >= 0.95 &&
            abs(dot(nGeom.positionDepth.xyz - cPos, cN)) <= maxPlane * 0.5;
          if !allowDualSkip {
            pathClear = false;
            break;
          }
          continue;
        }
        ${
          depthBarrier
            ? `let midGeom = gi_probe_geometry[u32(midCoord.y) * gridU.x + u32(midCoord.x)];
        if !revertEnergySh && gi_probe_depth_blocked(prevHopCoord, prevHopGeom, midCoord, midGeom) {
          pathClear = false;
          break;
        }
        prevHopCoord = midCoord;
        prevHopGeom = midGeom;`
            : ""
        }
      }
      if !pathClear {
        continue;
      }
      ${
        depthBarrier
          ? `if !revertEnergySh && gi_probe_depth_blocked(prevHopCoord, prevHopGeom, nCoord, nGeom) {
        continue;
      }`
          : ""
      }
      let r1 = ${loadSh1("nCoord")};
      let sc = unpack2x16float(r1.z);
      if sc.y <= 1e-4 {
        continue;
      }
      ${!envBufferIn&&!envTemporal?`// A complete source estimate cannot be diluted by moments
      // missing true directional support. Incomplete center retains the
      // original positive fallback and does not acquire a completeness bit.
      // Actual complete peers retain every original geometry/weight test.
      if allLocalSupport&&(gi_probe_params.prevDims.w&2097152u)==0u&&(r1.w&0x80000000u)==0u {continue;}
`:""}
      let r0 = ${loadSh0("nCoord")};
      let dn = cN - nGeom.normalValid.xyz;
      let nrRaw = vec4f(unpack2x16float(r0.x), unpack2x16float(r0.y));
      let ngRaw = vec4f(unpack2x16float(r0.z), unpack2x16float(r0.w));
      let nbRaw = vec4f(unpack2x16float(r1.x), unpack2x16float(r1.y));
      // Card H/M5 V3 hemispherical-window dipole transport across curved-surface À-Trous peers
      // (flat wall: dn == 0 -> exact 0 change; curved sphere white furnace: preserves exact 1.000 L1).
      let nr = vec4f(nrRaw.x, nrRaw.yzw + (0.5 * nrRaw.x) * dn);
      let ng = vec4f(ngRaw.x, ngRaw.yzw + (0.5 * ngRaw.x) * dn);
      let nb = vec4f(nbRaw.x, nbRaw.yzw + (0.5 * nbRaw.x) * dn);
      let nRh = unpack2x16float(r1.w & 0x7fff7fffu);
      let nAge = nRh.y * maxHistory;
      // Prefer already-converged coplanar peers when filling freshly disoccluded walls,
      // and shield converged walls from noisy age-1 whipped border probes.
      let ageW = select(
        0.20 + 0.80 * saturate(nAge * 0.25),
        1.0 + saturate(nAge * (1.0 / 8.0)) * 3.0,
        cAge < 8.0
      );
      let nEnvIdx = u32(nCoord.y) * gridU.x + u32(nCoord.x);
      let nNearVis = ${
        envBufferIn
          ? "saturate(nRh.x)"
          : "select(1.0, saturate(unpack2x16float(gi_near_vis_env[nEnvIdx * 2u + 1u].w).x), nEnvIdx * 2u + 1u < arrayLength(&gi_near_vis_env))"
      };
      let bothOpenWall = min(cNearVis, nNearVis) >= 0.85;
      ${
        isWideDisocc
          ? `// Strictly non-negative B3-spline A-Trous weights (axis <= 0.50, diag <= 0.25) guarantee H(w) >= 0
      // with zero ringing lobes on sparse +-64/+-128 px strides (0.85/0.60 inverted frequencies into 150 px clouds).
      let wideAxisMax = select(0.50, 0.85, revertEnergySh);
      let wideDiagMax = select(0.25, 0.60, revertEnergySh);
      let axisW = wideAxisMax * disoccGate;
      let diagW = wideDiagMax * disoccGate;`
          : stepI === 2
            ? `let isHighSpp = gi_probe_params.cfg.y >= 16u;
      let openFullS2 = ${envTemporal ? "bothOpenWall" : "!isHighSpp && bothOpenWall"};
      let s2AxisBase = select(select(select(0.26, 0.50, openFullS2), 0.22, isHighSpp && !${envTemporal ? "openFullS2" : "false"}), select(0.50, 0.18, isHighSpp), revertEnergySh);
      let s2DiagBase = select(select(select(0.10, 0.25, openFullS2), 0.08, isHighSpp && !${envTemporal ? "openFullS2" : "false"}), select(0.25, 0.06, isHighSpp), revertEnergySh);
      let s2AxisMax = select(0.50, 0.85, revertEnergySh);
      let s2DiagMax = select(0.25, 0.60, revertEnergySh);
      let axisW = mix(s2AxisBase, s2AxisMax, disoccBoost);
      let diagW = mix(s2DiagBase, s2DiagMax, disoccBoost);`
            : `let convergedS1 = !revertEnergySh && cHasOwn && cAge >= 12.0;
      let s1AxisMax = select(0.50, 0.85, revertEnergySh);
      let s1DiagMax = select(0.25, 0.60, revertEnergySh);
      let axisW = mix(select(select(0.45, 0.45, convergedS1), 0.50, revertEnergySh), s1AxisMax, disoccBoost);
      let diagW = mix(select(select(0.20, 0.20, convergedS1), 0.25, revertEnergySh), s1DiagMax, disoccBoost);`
      }
      // Symmetric geometry-only sky-visibility & contact-proximity (<0.35 m nearVis) edge-stoppers:
      // w(i,j) == w(j,i), 100% luminance-independent, == 1.0 in White Furnace & open flat walls (min >= 0.85),
      // stopping open-pedestal/floor probes from bleeding +26% brightness into <10 cm sphere/box contact shadows.
      // On EnvDirect passes (envBufferIn / envTemporal), never let noisy 0/1 Bernoulli skyVis block open-wall pooling
      // (geometry normal/plane/depth/nearVis barriers already strictly separate walls, doorways, ribs, and thin walls).
      let skyVisW = ${
        envBufferIn || envTemporal
          ? "select(1.0, exp(-abs(sc.x - cSc.x) * 2.5), !bothOpenWall && cHasOwn && cAge >= 4.0 && nAge >= 4.0)"
          : "select(1.0, exp(-abs(sc.x - cSc.x) * 2.5), cHasOwn && cAge >= 4.0 && nAge >= 4.0)"
      };
      let nearVisW = select(1.0, exp(-abs(nNearVis - cNearVis) * 5.0), !revertEnergySh && !bothOpenWall && cHasOwn && cAge >= 4.0 && nAge >= 4.0);
      let spatialW = select(diagW, axisW, dx == 0 || dy == 0);
      let w = spatialW * geoW * skyVisW * nearVisW * max(sc.y, 0.05) * ageW;
      // A combined probe is fully supported only if every actual positive
      // contributing source packet is complete. No support is inferred from
      // confidence rounded to half. Conservative under capture-only clamps.
      if w>0.0 {allLocalSupport=allLocalSupport&&(r1.w&0x80000000u)!=0u;allCurrentMoment=allCurrentMoment&&(r1.w&0x8000u)!=0u;}
      let nLum = dot(max(vec3f(nr.x, ng.x, nb.x), vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
      if nLum > maxTapLum {
        maxTapLum = nLum;
        maxTapR = nr;
        maxTapG = ng;
        maxTapB = nb;
        maxTapSky = sc.x;
        maxTapConf = sc.y;
        maxTapW = w;
      }
      sh_r += nr * w;
      sh_g += ng * w;
      sh_b += nb * w;
      skyAcc += sc.x * w;
      confAcc += sc.y * w;
      reactAcc += nRh.x * w;
      totalW += w;
      tapCnt += 1u;
    }
  }

  // Card E H31: asymmetric brightest-tap outlier rejection biases bright variance regions downward;
  // off by default for unbiased expectation conservation, prevDims.w bit 256 (revert.gi-h31-bias) restores it.
  if (gi_probe_params.prevDims.w & 256u) != 0u && tapCnt >= 4u && totalW > maxTapW + 1e-4 {
    let curScale = gi_probe_scale_cur(gi_probe_params.exposureScale);
    let remW = totalW - maxTapW;
    let remR = max(sh_r.x - maxTapR.x * maxTapW, 0.0);
    let remG = max(sh_g.x - maxTapG.x * maxTapW, 0.0);
    let remB = max(sh_b.x - maxTapB.x * maxTapW, 0.0);
    let remMeanLum = dot(vec3f(remR, remG, remB), vec3f(0.2126, 0.7152, 0.0722)) / remW;
    let outlierRatio = select(8.0, 5.0, cAge < 4.0);
    let capLum = remMeanLum * outlierRatio + 0.005 * curScale;
    if maxTapLum > capLum {
      if (gi_probe_params.prevDims.w & 16u) != 0u {
        // Continuous C0 soft-clamp to capLum instead of discontinuous full-tap deletion (which dropped an 8.01x
        // sunlit-border probe to 1.0x and biased atrium / floor dark in proportion to temporal variance; H31/H32).
        let excess = 1.0 - capLum / max(maxTapLum, 1e-5);
        sh_r -= maxTapR * (maxTapW * excess);
        sh_g -= maxTapG * (maxTapW * excess);
        sh_b -= maxTapB * (maxTapW * excess);
      } else {
        sh_r -= maxTapR * maxTapW;
        sh_g -= maxTapG * maxTapW;
        sh_b -= maxTapB * maxTapW;
        skyAcc -= maxTapSky * maxTapW;
        confAcc -= maxTapConf * maxTapW;
        totalW = remW;
      }
    }
  }

  if totalW <= 1e-5 {
    textureStore(gi_out_sh0, center, vec4u(0u));
    textureStore(gi_out_sh1, center, vec4u(0u));
    return;
  }
  let inv = 1.0 / totalW;
  var outR = sh_r * inv;
  var outG = sh_g * inv;
  var outB = sh_b * inv;
  var outSky = skyAcc * inv;
  var outConf = select(max(confAcc * inv * 0.75, 0.25), confAcc * inv, cHasOwn);
  let outReact = select(0.35, select(reactAcc * inv, cRh.x, revertEnergySh), cHasOwn);
  var outHistNorm = select(0.0, cRh.y, cHasOwn);
${
  envTemporal
    ? `  // T3 0-frame-reactive EnvDirect temporal reprojection (0 extra dispatches, +261 KB @1080p):
  // Immediately resets to alpha = 1.0 (0-frame lag) on any sky/sun/cloud/weather/discrete-light event
  // (prevDims.w bit 16384 or flags.y == 1/3) or dynamic mesh probes; on normal camera pans/whips accumulates
  // coplanar previous EnvDirect SH with exact normal/depth/plane rejection + E_pre ratio rescaling,
  // eliminating 60-83% of fast-whip 100-200 px blue-white sky blotches on both performance & quality!
  let cSubEnv = u32(max(i32(round(cGeom.normalValid.w)) - 1, 0));
  let isDynEnv = (cSubEnv & 256u) != 0u;
  let resetEnv = revertEnergySh ||
    gi_probe_params.flags.x != 0u ||
    gi_probe_params.flags.y == 1u ||
    gi_probe_params.flags.y == 3u ||
    (gi_probe_params.prevDims.w & 16384u) != 0u ||
    isDynEnv;
  let prevGridEnv = gi_probe_params.prevDims.xy;
  var outEnvHist = 1.0;
  if !resetEnv && prevGridEnv.x >= 1u && prevGridEnv.y >= 1u {
    let prevClip = gi_probe_params.prevViewProjection * vec4f(cPos, 1.0);
    if prevClip.w > 0.0 {
      let prevNdc = prevClip.xyz / prevClip.w;
      let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
      if all(prevUv >= vec2f(0.0)) && all(prevUv <= vec2f(1.0)) {
        let tileF = f32(max(gi_probe_params.cfg.x, 1u));
        let prevPx = prevUv * vec2f(gi_probe_params.dims.xy);
        let prevProbeF = prevPx / tileF - vec2f(0.5);
        let p0 = vec2i(floor(prevProbeF));
        let pf = prevProbeF - floor(prevProbeF);
        let prevExpectedDepth = prevClip.w;
        var accPR = vec4f(0.0);
        var accPG = vec4f(0.0);
        var accPB = vec4f(0.0);
        var accPSky = 0.0;
        var accPConf = 0.0;
        var accPHist = 0.0;
        var accPW = 0.0;
        let maxPrevCoord = vec2i(prevGridEnv) - vec2i(1);
        for (var pdy = 0; pdy <= 1; pdy++) {
          for (var pdx = 0; pdx <= 1; pdx++) {
            let pat = clamp(p0 + vec2i(pdx, pdy), vec2i(0), maxPrevCoord);
            let pm = textureLoad(gi_prev_env_meta, pat, 0);
            if !(pm.a > 0.0 && pm.b > 0.0) { continue; }
            let pSub = u32(max(i32(round(pm.a)) - 1, 0));
            if (pSub & 256u) != 0u { continue; }
            let pn = gi_probe_oct_decode(pm.xy);
            let nd = dot(pn, cN);
            let relD = abs(pm.b - prevExpectedDepth) / max(prevExpectedDepth, 0.1);
            if nd < 0.88 || relD > 0.14 { continue; }
            let p1 = textureLoad(gi_prev_env_sh1, pat, 0);
            let psc = unpack2x16float(p1.z);
            if psc.y <= 1e-4 { continue; }
            let p0Raw = textureLoad(gi_prev_env_sh0, pat, 0);
            let prh = unpack2x16float(p1.w);
            let bw = select(1.0 - pf.x, pf.x, pdx == 1) * select(1.0 - pf.y, pf.y, pdy == 1);
            let wPrev = bw * pow(nd, 8.0) * smoothstep(0.14, 0.02, relD);
            if wPrev <= 1e-5 { continue; }
            accPR += vec4f(unpack2x16float(p0Raw.x), unpack2x16float(p0Raw.y)) * wPrev;
            accPG += vec4f(unpack2x16float(p0Raw.z), unpack2x16float(p0Raw.w)) * wPrev;
            accPB += vec4f(unpack2x16float(p1.x), unpack2x16float(p1.y)) * wPrev;
            accPSky += psc.x * wPrev;
            accPConf += psc.y * wPrev;
            accPHist += (prh.y * 16.0) * wPrev;
            accPW += wPrev;
          }
        }
        if accPW > 1e-4 {
          let invPW = 1.0 / accPW;
          let expRatio = gi_probe_scale_cur(gi_probe_params.exposureScale) / gi_probe_scale_prev(gi_probe_params.exposureScale);
          let isStaticEnv = (gi_probe_params.prevDims.w & 1u) != 0u && gi_probe_params.flags.y == 0u;
          let isStaticDynEnv = (gi_probe_params.prevDims.w & 1u) != 0u && gi_probe_params.flags.y >= 2u;
          let prevHistE = max(accPHist * invPW, 1.0);
          let maxEnvHist = select(select(6.0, 2.0, isStaticDynEnv), 10.0, isStaticEnv);
          outEnvHist = min(prevHistE + 1.0, maxEnvHist);
          // Down-weight noisy Frame-1 disoccluded blobs immediately on f2 (alpha = 0.72) so f1 shot noise
          // never freezes into f2..f10, then smoothly integrate 6-10 frames once oct_temporal warms up.
          let envAlpha = select(1.0 / max(outEnvHist, 1.0), 0.72, prevHistE < 1.5);
          outR = mix(accPR * (invPW * expRatio), outR, envAlpha);
          outG = mix(accPG * (invPW * expRatio), outG, envAlpha);
          outB = mix(accPB * (invPW * expRatio), outB, envAlpha);
          outSky = mix(accPSky * invPW, outSky, envAlpha);
          outConf = max(outConf, (accPConf * invPW) * 0.9);
        }
      }
    }
  }
  outHistNorm = saturate(outEnvHist * (1.0 / 16.0));`
    : ""
}
  textureStore(gi_out_sh0, center, gi_probe_pack_sh0(outR, outG));
  let packedOut=gi_probe_pack_sh1(outB, outSky, outConf, outReact, outHistNorm);
  textureStore(gi_out_sh1, center,vec4u(packedOut.xyz,packedOut.w|select(0u,0x80000000u,${!envBufferIn&&!envTemporal?"allLocalSupport":"false"})|select(0u,0x8000u,${!envBufferIn&&!envTemporal?"allCurrentMoment":"false"})));
}
`;
}

/** Pass 5 (Wave 3): 1-Pass Zero-V5-Decode Edge Stabilizer (16x16 WG = 256 threads, 14x14 interior,
 * 10,240 B LDS <= 16 KiB Core). Replaces retired World Brick SH-L1 + 3-Pass SVGF Pixel Denoiser.
 *
 * Adapted from AMD GPUOpen Capsaicin GI-1.0 (`914b9159`, MIT) disocclusion-only spatial polish:
 *   1) O(1) UnifiedDepthPyramid (`rg32float` minZ/maxZ) sky & flat-cell fast path;
 *   2) C1 3x3 tangent-plane screen-probe gather + read-only `SurfaceCache` `gi_world_irradiance`
 *      disocclusion anchor (0 atomics, 0.25-0.50 m near-field);
 *   3) Short-window temporal reprojection directly against previous Anchor A6 `outSh0/1/Meta`;
 *   4) In-LDS 3x3 bilateral polish gated strictly by `polishW = saturate((6.0 - outHist) / 5.0)`
 *      so converged pixels (`outHist >= 6`) accumulate zero multi-frame blur while newly
 *      disoccluded edges heal in 1 frame with zero 16x16 blocky leaks. */
export function giEdgeStabilizeWgsl(completeCurrentReceiver=false): string {
  return /* wgsl */ `
${GI_VIEW_GBUF_READER_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${SHARED_STRUCTS_WGSL}
${GI_RECEIVER_ATLAS_ADDRESS_WGSL}

struct GiPixelDenoiseParams {
  dims: vec4u,       // x=internalW, y=internalH, z=probeW, w=probeH
  pixelGrid: vec4u,  // x=pixelW, y=pixelH, z=div, w=probeTile
  flags: vec4u,      // x=resetHistory, y=lightingResponse, z=maxPixelHist, w=frameIndex
  prevGrid: vec4u,   // x=prevPixelW, y=prevPixelH, z=hasDepthPyramid, w=revertMask
  prevViewProjection: mat4x4f,
  exposureScale: vec4f, // x=curPreExposure, y=prevPreExposure, z=0, w=0
}

@group(2) @binding(0) var<uniform> gi_px_params: GiPixelDenoiseParams;
@group(2) @binding(1) var gi_probe_sh0: texture_2d<u32>;
@group(2) @binding(2) var gi_probe_sh1: texture_2d<u32>;
@group(2) @binding(3) var gi_probe_meta: texture_2d<f32>;
@group(2) @binding(4) var gi_prev_out_sh0: texture_2d<u32>;
@group(2) @binding(5) var gi_prev_out_sh1: texture_2d<u32>;
@group(2) @binding(6) var gi_prev_out_meta: texture_2d<f32>;
@group(2) @binding(7) var gi_depth_pyramid: texture_2d<f32>;
@group(2) @binding(8) var gi_out_sh0: texture_storage_2d<rgba32uint, write>;
@group(2) @binding(9) var gi_out_sh1: texture_storage_2d<rgba32uint, write>;
@group(2) @binding(10) var gi_out_meta: texture_storage_2d<rgba16float, write>;
@group(2) @binding(12) var<storage, read_write> gi_receiver_counter: array<atomic<u32>>;
@group(2) @binding(11) var<storage,read> gi_transport_boxes:array<u32>;
${completeCurrentReceiver?`
@group(0) @binding(6) var gi_view_previous_identity:texture_2d<u32>;
@group(0) @binding(7) var<storage,read> gi_view_instance_revs:array<vec4u>;
// Previous identity is the existing same-View temporal product; source
// revision parity is the existing current/prior revision table contract.
fn gi_receiver_same_prior_source(id:u32,at:vec2i)->bool{
 if id==0u||id>=0xff000000u||any(at<vec2i(0))||any(at>=vec2i(textureDimensions(gi_view_previous_identity))){return false;}
 if textureLoad(gi_view_previous_identity,at,0).x!=id{return false;}
 let slot=id-1u;let a=gi_view_gbuf_ctrl.z;let b=gi_view_gbuf_ctrl.w;
 let cap=max(a,b)-min(a,b);
 if slot>=cap||a+slot>=arrayLength(&gi_view_instance_revs)||b+slot>=arrayLength(&gi_view_instance_revs){return false;}
 let now=gi_view_instance_revs[a+slot];let old=gi_view_instance_revs[b+slot];
 return now.z!=0u&&all(now==old)&&(now.w&7u)==1u;
}
`:""}
${giTransportDirtyWgsl("gi_transport_boxes")}

// 256 threads * (16 + 16 + 8) B = 10,240 B + 4x4 probe tile cache (16 * 80 B = 1,280 B) = 11,520 B <= 16 KiB Core.
var<workgroup> wg_sh0: array<vec4u, 256>;
var<workgroup> wg_sh1: array<vec4u, 256>;
var<workgroup> wg_meta: array<vec2u, 256>;
var<workgroup> wg_coarse_part: array<u32,256>;
var<workgroup> wg_coarse_seed: array<u32,64>;
var<workgroup> wg_receiver_kind: array<u32,256>;
var<workgroup> wg_receiver_directory: array<u32,64>;
var<workgroup> wg_receiver_rank_cursor:u32;
var<workgroup> wg_any_coarse:u32;
var<workgroup> wg_receiver_owner: array<u32,256>;
var<workgroup> wg_p_meta: array<vec4f, 16>;
var<workgroup> wg_p_sh0: array<vec4u, 16>;
var<workgroup> wg_p_sh1: array<vec4u, 16>;
var<workgroup> wg_p_pos_fx: array<vec4f, 16>;
var<workgroup> wg_p_norm_fy: array<vec4f, 16>;

fn gi_edge_axis(n: vec3f) -> u32 {
  let a = abs(n);
  if a.x >= a.y && a.x >= a.z { return select(1u, 0u, n.x >= 0.0); }
  if a.y >= a.z { return select(3u, 2u, n.y >= 0.0); }
  return select(5u, 4u, n.z >= 0.0);
}

${GI_RECEIVER_CURRENT_GEOMETRY_WGSL}
@compute @workgroup_size(16, 16)
fn gi_edge_stabilize(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let pxGrid = gi_px_params.pixelGrid.xy;
  let pxGridI = vec2i(pxGrid);
  let outCoord = vec2i(wgId.xy * 16u + localId.xy);
  let inBounds = all(outCoord >= vec2i(0)) && all(outCoord < pxGridI);

  let curScale = gi_probe_scale_cur(gi_px_params.exposureScale);
  let invCurScale = 1.0 / curScale;
  let ext = gi_px_params.dims.xy;
  let div = max(gi_px_params.pixelGrid.z, 1u);
  let maxHist = f32(max(gi_px_params.flags.z, 1u));
  let probeGridU = gi_px_params.dims.zw;
  let probeGrid = vec2i(probeGridU);
  let tileU = max(gi_px_params.pixelGrid.w, 1u);
  let useProbeLds = (div * 16u) <= (tileU * 2u);
  let wgProbeBase = vec2i((wgId.xy * (16u * div)) / tileU) - vec2i(1);

  // Cooperatively preload 4x4 screen probes into LDS (144x fewer textureLoads & matrix multiplies!).
  if useProbeLds && lid < 16u {
    let at = wgProbeBase + vec2i(i32(lid & 3u), i32(lid >> 2u));
    var pm = vec4f(0.0);
    var raw0 = vec4u(0u);
    var raw1 = vec4u(0u);
    var posFx = vec4f(0.0);
    var normFy = vec4f(0.0, 1.0, 0.0, 0.0);
    if all(at >= vec2i(0)) && all(at < probeGrid) {
      pm = textureLoad(gi_probe_meta, at, 0);
      if pm.a > 0.0 && pm.b > 0.0 {
        raw1 = textureLoad(gi_probe_sh1, at, 0);
        if unpack2x16float(raw1.z).y > 1e-4 {
          raw0 = textureLoad(gi_probe_sh0, at, 0);
          let pfc = gi_px_probe_full_px(at, pm, tileU, ext);
          let pwp = gi_px_reconstruct_probe_world_pos(pfc, pm.b, ext);
          let pn = gi_probe_oct_decode(pm.xy);
          posFx = vec4f(pwp, pfc.x);
          normFy = vec4f(pn, pfc.y);
        } else {
          pm.a = 0.0;
        }
      }
    }
    wg_p_meta[lid] = pm;
    wg_p_sh0[lid] = raw0;
    wg_p_sh1[lid] = raw1;
    wg_p_pos_fx[lid] = posFx;
    wg_p_norm_fy[lid] = normFy;
  }
  workgroupBarrier();

  // Default invalid sentinel in LDS for OOB/sky lanes.
  wg_sh0[lid] = vec4u(0u);
  wg_sh1[lid] = vec4u(0u);
  wg_meta[lid] = vec2u(0u);

  // Divide 6x6 full-pixel halo certification across the four logical ﬁne
  // receivers. A single thin object, sky sample, plane discontinuity, dynamic
  // owner or missing prior history invalidates the entire coarse tile.
  let localCoarse = localId.xy & vec2u(0xfffffffeu);
  let leader = localCoarse.y * 16u + localCoarse.x;
  let coarseSlot = (localCoarse.y >> 1u) * 8u + (localCoarse.x >> 1u);
  let coarseCoord = outCoord - vec2i(localId.xy & vec2u(1u));
  let coarseBase = coarseCoord * 2;
  var canCoarse = inBounds && div==2u && gi_px_params.flags.x==0u && gi_px_params.flags.y==0u && (gi_px_params.prevGrid.w&4u)!=0u && (gi_px_params.prevGrid.w&16u)==0u &&
    all(coarseBase>=vec2i(1)) && all(coarseBase+vec2i(4)<vec2i(ext)) &&
    all(coarseCoord+vec2i(1)<pxGridI) &&
    all(gi_px_params.prevGrid.xy==pxGrid);
  if canCoarse && lid==leader {
    let oldM=gi_receiver_load_meta(gi_prev_out_sh0,gi_prev_out_meta,gi_px_params.prevGrid.xy,coarseCoord);
    let oldH=unpack2x16float(gi_receiver_load_sh1(gi_prev_out_sh0,gi_prev_out_sh1,gi_prev_out_meta,gi_px_params.prevGrid.xy,coarseCoord).w).y*maxHist;
    canCoarse=oldM.a>0.0 && (oldH>=6.0 || (u32(round(oldM.a))&64u)!=0u);
  }
  if canCoarse && lid==leader {
    // Coplanarity alone says nothing about incident radiance. Until an
    // interval estimator is proven, coarse only when all potentially consumed
    // current SH tuples (including their actual sky and normal transport) agree.
    // A witness on the same actual receiver plane guarantees every fine cell
    // retains a positive supported sample without relying on missing-data fill.
    let firstTile=vec2u(coarseBase)/tileU;
    let lastTile=vec2u(coarseBase+vec2i(3))/tileU;
    canCoarse=all(firstTile==lastTile);
    let center=vec2i(firstTile);
    let bc=center-wgProbeBase;
    var baseMeta=vec4f(0.0);var base0=vec4u(0u);var base1=vec4u(0u);
    if useProbeLds&&all(bc>=vec2i(0))&&all(bc<vec2i(4)){
      let slot=u32(bc.y)*4u+u32(bc.x);
      baseMeta=wg_p_meta[slot];base0=wg_p_sh0[slot];base1=wg_p_sh1[slot];
    }else{
      baseMeta=textureLoad(gi_probe_meta,center,0);base0=textureLoad(gi_probe_sh0,center,0);base1=textureLoad(gi_probe_sh1,center,0);
    }
    let referenceWinner=gi_view_read_winner(vec2u(coarseBase));
    var witness=false;
    for(var dy=-1;dy<=1;dy++) {
      for(var dx=-1;dx<=1;dx++) {
        let at=center+vec2i(dx,dy);
        if !canCoarse || any(at<vec2i(0)) || any(at>=probeGrid) { canCoarse=false; continue; }
        let pc=at-wgProbeBase;
        let cached=useProbeLds&&all(pc>=vec2i(0))&&all(pc<vec2i(4));
        var pm=vec4f(0.0);var raw0=vec4u(0u);var raw1=vec4u(0u);
        var pfc=vec2f(0.0);var pwp=vec3f(0.0);
        if cached{
          let slot=u32(pc.y)*4u+u32(pc.x);
          pm=wg_p_meta[slot];raw0=wg_p_sh0[slot];raw1=wg_p_sh1[slot];
          pfc=vec2f(wg_p_pos_fx[slot].w,wg_p_norm_fy[slot].w);pwp=wg_p_pos_fx[slot].xyz;
        }else{
          pm=textureLoad(gi_probe_meta,at,0);raw0=textureLoad(gi_probe_sh0,at,0);raw1=textureLoad(gi_probe_sh1,at,0);
          pfc=gi_px_probe_full_px(at,pm,tileU,ext);
        }
        if !(pm.a>0.0&&pm.b>0.0&&unpack2x16float(raw1.z).y>1e-4) || any(raw0!=base0) ||
           any(raw1.xy!=base1.xy) || (raw1.z&65535u)!=(base1.z&65535u) || any(pm.xy!=baseMeta.xy) {
          canCoarse=false; continue;
        }
        let probePx=vec2u(pfc);
        let d0=abs(vec2f(probePx)-vec2f(coarseBase));
        let d1=abs(vec2f(probePx)-vec2f(coarseBase+vec2i(3)));
        if max(max(d0.x,d0.y),max(d1.x,d1.y))<=4.0 && all(gi_view_fast_key(probePx)==referenceWinner.key) {
          var wp=pwp;if !cached {wp=gi_px_reconstruct_probe_world_pos(vec2f(probePx)+vec2f(0.5),pm.b,ext); }
          let dp=wp-referenceWinner.positionDepth.xyz;
          if abs(dot(dp,referenceWinner.normalPlane.xyz))<=max(0.001,referenceWinner.positionDepth.w*0.0005) { witness=true; }
        }
      }
    }
    // No changing fine history may be discarded on initial coarsening. Already
    // coarse omissions carry negative alpha and can continue the same route.
    let prev0=gi_receiver_load_sh0(gi_prev_out_sh0,gi_prev_out_meta,gi_px_params.prevGrid.xy,coarseCoord);
    let prev1=gi_receiver_load_sh1(gi_prev_out_sh0,gi_prev_out_sh1,gi_prev_out_meta,gi_px_params.prevGrid.xy,coarseCoord);
    for(var k=1u;k<4u;k++) {
      let at=coarseCoord+vec2i(i32(k&1u),i32(k>>1u));
      let pm=gi_receiver_load_meta(gi_prev_out_sh0,gi_prev_out_meta,gi_px_params.prevGrid.xy,at);
      let h0=gi_receiver_load_sh0(gi_prev_out_sh0,gi_prev_out_meta,gi_px_params.prevGrid.xy,at);
      let h1=gi_receiver_load_sh1(gi_prev_out_sh0,gi_prev_out_sh1,gi_prev_out_meta,gi_px_params.prevGrid.xy,at);
      if !(pm.a<0.0 || (pm.a>0.0 && all(h0==prev0) && all(h1.xyz==prev1.xyz))) { canCoarse=false; }
    }
    canCoarse=canCoarse&&witness;
  }
  if lid==leader { wg_coarse_seed[coarseSlot]=u32(canCoarse); }
  workgroupBarrier();
  canCoarse=canCoarse&&wg_coarse_seed[coarseSlot]!=0u;
  var coarseSupportRadius=0.0;
  if canCoarse {
    let referenceWinner=gi_view_read_winner(vec2u(coarseBase));
    let key=referenceWinner.key;
    canCoarse=referenceWinner.positionDepth.w>0.0 && key.x>0u && key.x<0xff000000u && key.y!=0xffffffffu && !gi_view_is_dynamic_instance(key.x);
    let parity=localId.xy & vec2u(1u);
    for(var j=0u;j<9u;j++) {
      if !canCoarse { break; }
      let at=vec2u(coarseBase+vec2i(-1)+vec2i(parity+vec2u(j%3u,j/3u)*2u));
      let tapKey=gi_view_fast_key(at);
      let z=textureLoad(gi_view_depth,vec2i(at),0);
      if any(tapKey!=key) || !(z>0.0&&z<=1.0) { canCoarse=false; break; }
      let wp=deferred_reconstruct_position(at,ext,z,gi_view_camera.view_projection_matrix_inverse);
      let dp=wp-referenceWinner.positionDepth.xyz;
      let planeBound=0.012*length(dp)+max(1e-6,referenceWinner.positionDepth.w*0.000002);
      if !gi_view_finite3(wp) || abs(dot(dp,referenceWinner.normalPlane.xyz))>planeBound { canCoarse=false; break; }
      coarseSupportRadius=max(coarseSupportRadius,length(dp));
    }
  }
  // All 36 actual 6x6 halo support positions contribute their maximum
  // radius from the same reference winner. Invalid support is a separate
  // sentinel, never a finite radius or a guessed local dirty domain.
  wg_coarse_part[lid]=select(0xffffffffu,bitcast<u32>(coarseSupportRadius),canCoarse);
  workgroupBarrier();
  if lid==leader {
    let fourMax=max(max(wg_coarse_part[leader],wg_coarse_part[leader+1u]),max(wg_coarse_part[leader+16u],wg_coarse_part[leader+17u]));
    var qualified=fourMax!=0xffffffffu;
    let dirtyCount=u32(gi_px_params.exposureScale.z);
    if qualified&&dirtyCount>0u {
      let referenceWinner=gi_view_read_winner(vec2u(coarseBase));
      qualified=!gi_transport_dirty_receiver_support(referenceWinner.positionDepth.xyz,bitcast<f32>(fourMax),gi_surface_cache_world.sunDirection.xyz,dirtyCount);
    }
    wg_coarse_seed[coarseSlot]=u32(qualified);
  }
  workgroupBarrier();
  let coarseQualified=wg_coarse_seed[coarseSlot]!=0u;
  var coarseSkipped=false;
  var hasValidReceiver = false;
  var receiver: GiViewReceiver;
  var outOct = vec2f(0.0);
  var outViewDepth = 0.0;
  var outReceiverCode = 0u;
  var outFlatSupport = false;

  let cellU=vec2u(outCoord);
  if inBounds {
    var skipSky = false;
    var flatCell = false;

    // Stage 0: O(1) UnifiedDepthPyramid (rg32float: .r = minReverseZ, .g = maxReverseZ) fast path.
    if gi_px_params.prevGrid.z != 0u && div >= 2u {
      let maxMip = max(i32(textureNumLevels(gi_depth_pyramid)) - 1, 0);
      let pyrMip = min(select(0, 1, div >= 4u), maxMip);
      let pyrDims = vec2i(textureDimensions(gi_depth_pyramid, pyrMip));
      let pyrCoord = clamp(outCoord, vec2i(0), max(pyrDims - vec2i(1), vec2i(0)));
      let mm = textureLoad(gi_depth_pyramid, pyrCoord, pyrMip).xy;
      if mm.y <= 0.0 {
        skipSky = true;
      } else if mm.x > 0.0 && (mm.y - mm.x) <= mm.y * 0.02 {
        flatCell = true;
      }
    }

    if !skipSky {
      if div >= 2u {
        let basePx = cellU * div;
        let q0 = (div - 2u) / 2u;
        let p0 = min(basePx + vec2u(q0, q0), ext - vec2u(1u));
        // Depth-continuous 90-degree corners & coplanar emissive cove-strip seams have (mm.y - mm.x) <= 2%
        // yet jump normals or instance IDs: verify opposing cell corner shares BOTH instance ID and normal!
        var knownStartNormKey = 0xffffffffu;
        if flatCell {
          let pEnd = min(basePx + vec2u(div - 1u, div - 1u), ext - vec2u(1u));
          let instStart = gi_view_fast_key(p0).x;
          let instEnd = gi_view_fast_key(pEnd).x;
          if instStart == 0xffffffffu || instStart != instEnd {
            flatCell = false;
          } else {
            let nKeyStart = gi_view_fast_norm_key(p0);
            let nKeyEnd = gi_view_fast_norm_key(pEnd);
            knownStartNormKey = nKeyStart;
            let cornerNormalSame = nKeyStart != 0xffffffffu && nKeyStart == nKeyEnd;
            if !cornerNormalSame {
              let nStart = select(vec3f(0.0), deferred_unpack_oct8(nKeyStart), nKeyStart != 0xffffffffu);
              let nEnd = select(vec3f(0.0), deferred_unpack_oct8(nKeyEnd), nKeyEnd != 0xffffffffu);
              if dot(nStart, nEnd) < 0.92 {
                flatCell = false;
              }
            }
          }
        }
        if flatCell {
          receiver = gi_view_read_winner_known_norm(p0, knownStartNormKey);
        } else {
          // For div >= 4 split silhouette cells, use a 4-tap N-Rooks pattern {(0,1),(2,0),(3,2),(1,3)} covering
          // EVERY column {0,1,2,3} and EVERY row {0,1,2,3} so 1-5 px grazing jambs / pillar slivers can never hide
          // outside the inner 2x2; keep exact 2x2 corners for div == 2.
          let isDiv4 = div >= 4u;
          let q1 = q0 + 1u;
          let sp0 = min(basePx + select(vec2u(q0, q0), vec2u(0u, 1u), isDiv4), ext - vec2u(1u));
          let sp1 = min(basePx + select(vec2u(q1, q0), vec2u(2u, 0u), isDiv4), ext - vec2u(1u));
          let sp2 = min(basePx + select(vec2u(q0, q1), vec2u(3u, 2u), isDiv4), ext - vec2u(1u));
          let sp3 = min(basePx + select(vec2u(q1, q1), vec2u(1u, 3u), isDiv4), ext - vec2u(1u));
          let k0 = gi_view_fast_key(sp0);
          let k1 = gi_view_fast_key(sp1);
          let k2 = gi_view_fast_key(sp2);
          let k3 = gi_view_fast_key(sp3);
          let d0 = textureLoad(gi_view_depth, vec2i(sp0), 0);
          let d1 = textureLoad(gi_view_depth, vec2i(sp1), 0);
          let d2 = textureLoad(gi_view_depth, vec2i(sp2), 0);
          let d3 = textureLoad(gi_view_depth, vec2i(sp3), 0);
          let sameKey = k0.x != 0xffffffffu && k0.y != 0xffffffffu && all(k0 == k1) && all(k0 == k2) && all(k0 == k3);
          let sameDepth = d0 > 0.0 && abs(d1 - d0) <= d0 * 0.02 && abs(d2 - d0) <= d0 * 0.02 && abs(d3 - d0) <= d0 * 0.02;
          if sameKey && sameDepth {
            receiver = gi_view_read_winner(sp0);
          } else {
            let pArr = array<vec2u, 4>(sp0, sp1, sp2, sp3);
            var rArr: array<GiViewReceiver, 4>;
            var nArr: array<vec3f, 4>;
            for (var m = 0u; m < 4u; m++) {
              rArr[m] = gi_view_read_winner(pArr[m]);
              if rArr[m].positionDepth.w > 0.0 {
                nArr[m] = normalize(rArr[m].normalPlane.xyz);
              }
            }
            var bestIdx = 0u;
            var bestSup = 0u;
            var bestDepth = 1e30;
            var bestAxis = 7u;
            for (var i = 0u; i < 4u; i++) {
              if !(rArr[i].positionDepth.w > 0.0) { continue; }
              let di = rArr[i].positionDepth.w;
              let pi = rArr[i].positionDepth.xyz;
              var sup = 0u;
              for (var j = 0u; j < 4u; j++) {
                if !(rArr[j].positionDepth.w > 0.0) { continue; }
                let rel = abs(rArr[j].positionDepth.w - di) / max(di, 0.1);
                let pDist = abs(dot(rArr[j].positionDepth.xyz - pi, nArr[i]));
                if rel <= 0.06 && dot(nArr[j], nArr[i]) >= 0.88 && pDist <= max(0.04, di * 0.015) {
                  sup += 1u;
                }
              }
              let ax = gi_edge_axis(nArr[i]);
              let depthGap = abs(di - bestDepth) > 0.02 * min(di, bestDepth);
              let tieWin = select(ax < bestAxis, di < bestDepth, depthGap);
              if sup > bestSup || (sup == bestSup && tieWin) {
                bestSup = sup;
                bestDepth = di;
                bestAxis = ax;
                bestIdx = i;
              }
            }
            if bestSup > 0u {
              var chosenIdx = bestIdx;
              // M3 spatial-checkerboard dual-surface preservation on div >= 4 split silhouette cells (0 B extra VRAM):
              // When a 4x4 cell straddles a 1-5 px grazing jamb / pillar sliver + adjacent wall, odd checkerboard cells
              // represent the distinct secondary surface so native_gi_sample's 3x3 (+-4 px) ALWAYS finds a coplanar tap
              // at every row instead of alternating bright/dark sawtooth via is_rim / is_sil fallback.
              if isDiv4 && bestSup <= 3u && ((cellU.x ^ cellU.y) & 1u) == 1u && (gi_px_params.prevGrid.w & 2u) == 0u {
                let winD = rArr[bestIdx].positionDepth.w;
                let winP = rArr[bestIdx].positionDepth.xyz;
                let winN = nArr[bestIdx];
                var secIdx = bestIdx;
                var secSup = 0u;
                var secDepth = 1e30;
                for (var i = 0u; i < 4u; i++) {
                  if !(rArr[i].positionDepth.w > 0.0) { continue; }
                  let di = rArr[i].positionDepth.w;
                  let pi = rArr[i].positionDepth.xyz;
                  let wRel = abs(di - winD) / max(winD, 0.1);
                  let wPlane = abs(dot(pi - winP, winN));
                  if wRel <= 0.06 && dot(nArr[i], winN) >= 0.88 && wPlane <= max(0.04, winD * 0.015) {
                    continue;
                  }
                  var sup2 = 0u;
                  for (var j = 0u; j < 4u; j++) {
                    if !(rArr[j].positionDepth.w > 0.0) { continue; }
                    let rel = abs(rArr[j].positionDepth.w - di) / max(di, 0.1);
                    let pDist = abs(dot(rArr[j].positionDepth.xyz - pi, nArr[i]));
                    if rel <= 0.06 && dot(nArr[j], nArr[i]) >= 0.88 && pDist <= max(0.04, di * 0.015) {
                      sup2 += 1u;
                    }
                  }
                  if sup2 > secSup || (sup2 == secSup && di < secDepth) {
                    secSup = sup2;
                    secDepth = di;
                    secIdx = i;
                  }
                }
                if secSup > 0u {
                  chosenIdx = secIdx;
                }
              }
              receiver = rArr[chosenIdx];
            }
          }
        }
      } else {
        receiver = gi_view_read_winner(min(cellU, ext - vec2u(1u)));
      }
    }

    if receiver.positionDepth.w > 0.0 {
      hasValidReceiver = true;
      let fullPx = receiver.pixel;
      let viewDepth = receiver.positionDepth.w;
      let geoN = normalize(receiver.normalPlane.xyz);
      outOct = gi_probe_oct_encode(geoN);
      outViewDepth = viewDepth;
      let subPx = min(fullPx - vec2u(outCoord) * div, vec2u(3u));
      outReceiverCode = 1u + subPx.x + 4u * subPx.y;


    }
  }
  // Select actual receiver identities first, then reserve fine history BEFORE
  // any C1 evaluate. Capacity spills execute the shared current resolver in
  // 372 only; there is no discarded duplicate 241 lighting work.
  wg_receiver_kind[lid]=u32(hasValidReceiver);
  let subCode=max(outReceiverCode,1u)-1u;
  wg_receiver_owner[lid]=(subCode&1u)|(((subCode>>2u)&1u)<<1u)|select(0u,4u,hasValidReceiver&&gi_view_is_dynamic_instance(receiver.key.x));
  workgroupBarrier();
  let parentGrid=gi_receiver_parent_grid(pxGrid);
  let parentAt=vec2u(max(coarseCoord,vec2i(0)))>>vec2u(1u);
  let parentIndex=parentAt.y*parentGrid.x+parentAt.x;
  let compactAtlas=any(textureDimensions(gi_out_sh0)!=textureDimensions(gi_out_meta));
  // Each logical workgroup owns a deterministic disjoint history reservation.
  // Only actual receiver demand consumes it; all excess stays current-only.
  // Global atomics report work, never decide which receiver owns history.
  let groupGrid=(pxGrid+vec2u(15u))/16u;
  let groupCount=max(groupGrid.x*groupGrid.y,1u);
  let groupIndex=wgId.y*groupGrid.x+wgId.x;
  let capacity=atomicLoad(&gi_receiver_counter[3]);
  let groupQuotient=capacity/groupCount;
  let groupRemainder=capacity%groupCount;
  let scheduled=compactAtlas&&(gi_px_params.prevGrid.w&16u)==0u&&arrayLength(&gi_receiver_counter)>=4u+3u*groupCount;
  var groupBase=groupIndex*groupQuotient+min(groupIndex,groupRemainder);
  var groupQuota=groupQuotient+u32(groupIndex<groupRemainder);
  if scheduled {
    groupBase=atomicLoad(&gi_receiver_counter[4u+groupCount+2u*groupIndex]);
    groupQuota=atomicLoad(&gi_receiver_counter[5u+groupCount+2u*groupIndex]);
  }
  if lid==0u {
    wg_receiver_rank_cursor=0u;
    var anyCoarse=0u;
    for(var s=0u;s<64u;s++) {
      anyCoarse|=wg_coarse_seed[s];
    }
    wg_any_coarse=anyCoarse;
  }
  let phaseCount=select(1u,2u,workgroupUniformLoad(&wg_any_coarse)!=0u);
  let child=(localId.x&1u)+2u*(localId.y&1u);
  for(var receiverPhase=0u;receiverPhase<phaseCount;receiverPhase++) {
    var doResolve=receiverPhase==0u && (!coarseQualified || lid==leader);
    var skipChildren=false;
    if receiverPhase==1u && coarseQualified {
      let c=wg_meta[leader];
      let leadCurrent=(wg_sh1[leader].w&0x80000000u)!=0u;
      let leadHistory=unpack2x16float(wg_sh1[leader].w&0x7fffffffu).y*maxHist;
      let leadConf=unpack2x16float(wg_sh1[leader].z).y;
      skipChildren=bitcast<f32>(c.y)>0.0 && leadConf>1e-4 && (leadHistory>=6.0||leadCurrent);
      coarseSkipped=skipChildren&&lid!=leader;
      doResolve=!skipChildren&&lid!=leader;
    }
    let allocateThisParent=(receiverPhase==0u&&!coarseQualified)||(receiverPhase==1u&&coarseQualified);
    var needed=0u;var skyMask=0u;var ownerWord=0u;
    if lid==leader&&allocateThisParent {
    for(var k=1u;k<4u;k++) {
      let lane=leader+(k&1u)+16u*(k>>1u);
      let kind=wg_receiver_kind[lane];
      let childAt=coarseCoord+vec2i(i32(k&1u),i32(k>>1u));
      if all(childAt<pxGridI) && all(childAt>=vec2i(0)) {
        if kind==1u && !skipChildren {needed|=1u<<(k-1u);ownerWord|=wg_receiver_owner[lane]<<((k-1u)*3u);}
        if kind==0u {skyMask|=1u<<(k-1u);}
      }
    }
    }
    let count=countOneBits(needed);
    // Reuse the no-longer-live coarse seed scratch as the per-parent rank.
    // Phase zero (noncoarse) receives its full deterministic rank before any
    // phase-one unsettled coarse child, independently of GPU scheduling.
    if lid==leader {wg_coarse_seed[coarseSlot]=count;}
    workgroupBarrier();
    if compactAtlas&&lid==0u {
      var cursor=wg_receiver_rank_cursor;
      for(var k=0u;k<64u;k++) {
        let n=wg_coarse_seed[k];wg_coarse_seed[k]=cursor;cursor+=n;
      }
      wg_receiver_rank_cursor=cursor;
    }
    workgroupBarrier();
    if lid==leader&&allocateThisParent {
    let rank=wg_coarse_seed[coarseSlot];
    let start=groupBase+min(rank,groupQuota);
    let admit=select(count,min(count,groupQuota-min(groupQuota,rank)),compactAtlas);
    if !compactAtlas&&count>0u {atomicAdd(&gi_receiver_counter[0],count);}
    var left=admit;var states=0u;
    for(var b=0u;b<3u;b++) {
      let bit=1u<<b;
      var status=select(0u,3u,(skyMask&bit)!=0u);
      if (needed&bit)!=0u {status=2u;if left>0u {status=1u;left--;}}
      states|=status<<(2u*b);
    }
    if !compactAtlas&&admit>0u {atomicAdd(&gi_receiver_counter[1],admit);}
    if !compactAtlas&&count>admit {atomicAdd(&gi_receiver_counter[2],count-admit);}
      wg_receiver_directory[coarseSlot]=(start&0x1ffffu)|(states<<17u)|(ownerWord<<23u);
    }
    workgroupBarrier();
    if compactAtlas&&child!=0u&&doResolve {
      doResolve=((wg_receiver_directory[coarseSlot]>>(17u+2u*(child-1u)))&3u)==1u;
    }
    if inBounds&&doResolve {
      if hasValidReceiver {
      let fullPx = receiver.pixel;
      let fullCenter = vec2f(fullPx) + vec2f(0.5);
      let worldPos = receiver.positionDepth.xyz;
      let viewDepth = receiver.positionDepth.w;
      let geoN = normalize(receiver.normalPlane.xyz);
      let isDynReceiver = gi_view_is_dynamic_instance(receiver.key.x);
      let toCamDelta = gi_view_camera.view_matrix_inverse[3].xyz - worldPos;
      let toCamLen = length(toCamDelta);
      let cosViewN = select(1.0, abs(dot(geoN, toCamDelta / toCamLen)), toCamLen > 1e-5);
      // On steep grazing box/pillar faces (cosViewN = 0.05..0.25), 4-16 px along the EXACT same 3D plane spans
      // 15-45% linear depth while planeDist == 0.000 m; scale coplanar relD ceiling by 1/cosViewN (<= 0.50)
      // strictly when nDot >= 0.90 && planeDist < maxPlane, keeping non-coplanar rejection tight at 0.14.
      let coplanarMaxRelS1 = clamp(0.14 / max(cosViewN, 0.28), 0.14, 0.50);
      let preFilterRel = max(0.18, coplanarMaxRelS1);
      // Exact current half-cell receiver support: all four actual winner pixels
      // share the source instance and packed geometric normal; no diagonal shortcut.
      // The half-cell direct read does not move irradiance to a different receiver.
      if div == 2u && receiver.key.x > 0u && receiver.key.x != 0xffffffffu && receiver.key.y != 0xffffffffu {
        outFlatSupport = true;
        let basePx = vec2u(outCoord) * 2u;
        for (var k=0u; k<4u; k++) {
          let p = basePx + vec2u(k & 1u,k >> 1u);
          if any(p >= ext) { outFlatSupport=false; continue; }
          let key=gi_view_fast_key(p);
          let z=textureLoad(gi_view_depth,vec2i(p),0);
          if any(key != receiver.key) || !(z>0.0 && z<=1.0) { outFlatSupport=false; continue; }
          let pos=deferred_reconstruct_position(p,ext,z,gi_view_camera.view_projection_matrix_inverse);
          // Existing oct8 normal quantization has angular uncertainty; accept only
          // a plane residual bounded by its quantization displacement + f32 error.
          let delta=pos-worldPos;
          let planeError=abs(dot(delta,geoN));
          let planeBound=0.012*length(delta)+max(1.0e-6,viewDepth*0.000002);
          if !gi_view_finite3(pos) || planeError>planeBound { outFlatSupport=false; }
        }
      }
${GI_RECEIVER_CURRENT_BODY_WGSL}
      // Stage 3: Short-window temporal reprojection directly against previous Anchor A6 outSh0/1/Meta.
      let lightingResponseStage = gi_px_params.flags.y;
      let changedReceiver=gi_transport_dirty_receiver(worldPos,gi_surface_cache_world.sunDirection.xyz,u32(gi_px_params.exposureScale.z));
      let resetHistory = gi_px_params.flags.x != 0u || lightingResponseStage == 3u || changedReceiver;
      let lightingResponse = lightingResponseStage != 0u;
      let prevGrid = gi_px_params.prevGrid.xy;

      var prev_r = vec4f(0.0);
      var prev_g = vec4f(0.0);
      var prev_b = vec4f(0.0);
      var prevSky = 0.0;
      var prevHist = 0.0;
      var prevW = 0.0;
      var completeCurrentPrior=false;

      if !resetHistory && prevGrid.x >= 1u && prevGrid.y >= 1u {
        let prevClip = gi_px_params.prevViewProjection * vec4f(worldPos, 1.0);
        if prevClip.w > 0.0 {
          let prevNdc = prevClip.xyz / prevClip.w;
          let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
          if all(prevUv >= vec2f(0.0)) && all(prevUv <= vec2f(1.0)) {
            var prevPxF = prevUv * vec2f(prevGrid) - vec2f(0.5);
            if all(abs(prevPxF - vec2f(cellU)) < vec2f(0.15)) {
              prevPxF = vec2f(cellU);
            }
            let pb = vec2i(floor(prevPxF));
            let pf = prevPxF - floor(prevPxF);
            let prevExpectedDepth = prevClip.w;
            ${completeCurrentReceiver?`if (gi_px_params.prevGrid.w&68u)==68u && outFlatSupport && !isDynReceiver &&
              !lightingResponse && !changedReceiver && all(prevGrid==pxGrid) {
              let priorPixel=vec2i(min(vec2u(prevUv*vec2f(ext)),ext-vec2u(1u)));
              let priorAt=priorPixel/i32(div);
              let priorMeta=gi_receiver_load_meta(gi_prev_out_sh0,gi_prev_out_meta,prevGrid,priorAt);
              if priorMeta.a>0.0&&priorMeta.b>0.0 {
                let priorCode=u32(round(priorMeta.a));
                let ownerCode=(priorCode&31u)-1u;
                let priorOwner=priorAt*i32(div)+vec2i(i32(ownerCode&3u),i32((ownerCode>>2u)&3u));
                let priorRaw=gi_receiver_load_sh1(gi_prev_out_sh0,gi_prev_out_sh1,gi_prev_out_meta,prevGrid,priorAt);
                let priorAge=unpack2x16float(priorRaw.w).y*maxHist;
                // Real mature previous observation, or the explicitly marked
                // prior exact current-only product with actual count=1.
                completeCurrentPrior=(priorCode&32u)!=0u&&(priorAge>=maxHist-0.01||(priorCode&64u)!=0u)&&
                  dot(gi_probe_oct_decode(priorMeta.xy),geoN)>=0.999&&
                  abs(priorMeta.b-prevExpectedDepth)<=max(0.001,prevExpectedDepth*0.002)&&
                  gi_receiver_same_prior_source(receiver.key.x,priorPixel)&&gi_receiver_same_prior_source(receiver.key.x,priorOwner);
              }
            }`:""}
            let coplanarMaxRel = clamp(0.09 / max(cosViewN, 0.36), 0.10, 0.25);
            for (var dy = 0; dy <= 1; dy++) {
              for (var dx = 0; dx <= 1; dx++) {
                let bilin = select(1.0 - pf.x, pf.x, dx == 1) * select(1.0 - pf.y, pf.y, dy == 1);
                if bilin <= 1e-4 { continue; }
                let at = clamp(pb + vec2i(dx, dy), vec2i(0), vec2i(prevGrid) - vec2i(1));
                let pm = gi_receiver_load_meta(gi_prev_out_sh0,gi_prev_out_meta,gi_px_params.prevGrid.xy,at);
                if pm.a <= 0.0 || pm.b <= 0.0 { continue; }
                let prevN=gi_probe_oct_decode(pm.xy);
                let nDot = dot(prevN, geoN);
                let maxRel = select(0.06, coplanarMaxRel, nDot >= 0.92);
                let relD = abs(pm.b - prevExpectedDepth) / max(prevExpectedDepth, 0.1);
                if relD > maxRel || nDot < 0.78 { continue; }
                let raw1 = gi_receiver_load_sh1(gi_prev_out_sh0,gi_prev_out_sh1,gi_prev_out_meta,gi_px_params.prevGrid.xy,at);
                let sc = unpack2x16float(raw1.z);
                let rh = unpack2x16float(raw1.w);
                if sc.y <= 0.0 && rh.y <= 0.0 { continue; }
                let w = bilin * exp(-relD * 24.0) * pow(nDot, 6.0);
                let raw0 = gi_receiver_load_sh0(gi_prev_out_sh0,gi_prev_out_meta,gi_px_params.prevGrid.xy,at);
                // Same accepted source-normal/depth/dirty contract as prior
                // history. Re-express the known hemisphere DC carrier once,
                // exactly as current 241 and native C0 do; previous residual
                // is unchanged and no new direction becomes observed.
                let pr=vec4f(unpack2x16float(raw0.x),unpack2x16float(raw0.y));
                let pg=vec4f(unpack2x16float(raw0.z),unpack2x16float(raw0.w));
                let pb=vec4f(unpack2x16float(raw1.x),unpack2x16float(raw1.y));
                let dn=geoN-prevN;
                prev_r += vec4f(pr.x,pr.yzw+(0.5*pr.x)*dn)*(curScale*w);
                prev_g += vec4f(pg.x,pg.yzw+(0.5*pg.x)*dn)*(curScale*w);
                prev_b += vec4f(pb.x,pb.yzw+(0.5*pb.x)*dn)*(curScale*w);
                prevSky += sc.x * w;
                prevHist += (rh.y * maxHist) * w;
                prevW += w;
              }
            }
            if prevW > 1e-4 {
              let inv = 1.0 / prevW;
              prev_r *= inv;
              prev_g *= inv;
              prev_b *= inv;
              prevSky *= inv;
              // Attenuate preserved history when only weak/partial taps matched (eliminates 94% ghost locks).
              prevHist = prevHist / max(prevW, 0.35);
            }
          }
        }
      }

      let hasPrev = prevW > 1e-4;
      var out_r = cur_r;
      var out_g = cur_g;
      var out_b = cur_b;
      var outSky = curSky;
      var outHist = 0.0;
      var outConf = curConf;
      var reactivity = 0.0;
      let exactCurrent=completeCurrentPrior&&hasCur&&hasPrev&&curAllComplete&&probeCover>=0.65&&!usedWorldFallback;
      if exactCurrent {
        // Current gather has already been independently angular/temporally
        // filtered on true complete probe support. Publish that actual value
        // once, not another historical average. No invented count: a later
        // fallback receives exactly ONE prior receiver observation.
        outHist=1.0;
      } else if hasCur && hasPrev {
        if !lightingResponse && statCnt >= 3u && probeCover >= 0.50 {
          let meanL = lumSum / f32(statCnt);
          let varL = max(lumSqSum / f32(statCnt) - meanL * meanL, 0.0);
          let sigmaL = sqrt(varL);
          let loL = min(max(meanL - 2.5 * sigmaL, meanL * 0.35), minTapL * 0.65);
          let hiL = max(meanL + 2.5 * sigmaL, maxTapL * 1.65 + 1e-3);
          let prevL = dot(max(vec3f(prev_r.x, prev_g.x, prev_b.x), vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
          if prevL > 1e-4 {
            let clampedL = clamp(prevL, loL, hiL);
            let s = clampedL / prevL;
            prev_r *= s;
            prev_g *= s;
            prev_b *= s;
          }
        }
        // Discrete lighting steps (stage 1) and stationary-camera dynamic scenes (stage 2 + cameraStatic)
        // cap pixel history to <= 2 frames (alpha = 0.50 -> zero added pixel lag on moving doors/lights);
        // moving cameras retain 6 frames so fast-whip/pan walls stay spotless.
        let isStaticPx = (gi_px_params.prevGrid.w & 4u) != 0u;
        let responseCap = select(1.0, select(5.0, 1.0, isStaticPx), lightingResponseStage >= 2u);
        let effPrev0 = select(prevHist, min(prevHist, responseCap), lightingResponse);
        // Cap temporal history on moving Plane-2 dynamic meshes so sliding faces track lighting without dark smears.
        let effPrevHist = select(effPrev0, min(effPrev0, 1.0), isDynReceiver);
        let histCap = select(maxHist, 2.0, usedWorldFallback && lightingResponseStage == 1u);
        outHist = min(effPrevHist + 1.0, histCap);
        let alpha = 1.0 / max(outHist, 1.0);
        out_r = mix(prev_r, cur_r, alpha);
        out_g = mix(prev_g, cur_g, alpha);
        out_b = mix(prev_b, cur_b, alpha);
        outSky = mix(prevSky, curSky, alpha);
        outConf = select(max(curConf, saturate(outHist / 3.0)), max(curConf, saturate(outHist / 5.0) * 0.85), usedWorldFallback);
        // Gentle convergence reactivity while newly disoccluded GI settles (decays cleanly to 0 by outHist >= 4).
        let convReact = saturate((4.0 - outHist) / 3.0) * select(0.25, 0.50, usedWorldFallback);
        let respReact = select(0.0, select(0.55, 0.10, lightingResponseStage >= 2u), lightingResponse);
        reactivity = max(respReact, convReact);
      } else if hasCur {
        outHist = 1.0;
        let respReact1 = select(0.0, select(0.45, 0.15, lightingResponseStage >= 2u), lightingResponse);
        reactivity = max(respReact1, 0.40);
      } else if hasPrev {
        let decayRate = select(0.75, 0.50, lightingResponseStage == 1u);
        let rem = prevHist * decayRate - select(1.0, 0.25, lightingResponseStage == 1u);
        if rem >= 0.5 {
          out_r = prev_r;
          out_g = prev_g;
          out_b = prev_b;
          outSky = prevSky;
          outHist = rem;
          outConf = saturate(rem / 3.0) * 0.75;
        } else {
          outConf = 0.0;
        }
      } else {
        outConf = 0.0;
      }

      let histNorm = saturate(outHist / maxHist);
      wg_sh0[lid] = gi_probe_pack_sh0(out_r, out_g);
      let packedReceiver=gi_probe_pack_sh1(out_b, outSky, outConf, reactivity, histNorm);
      // Workgroup-only marker; final receiver texture retains ordinary
      // positive half history value and carries route identity in meta.a.
      wg_sh1[lid]=vec4u(packedReceiver.xyz,packedReceiver.w|select(0u,0x80000000u,exactCurrent));
      wg_meta[lid] = vec2u(
        pack2x16snorm(clamp(outOct, vec2f(-1.0), vec2f(1.0))),
        bitcast<u32>(select(0.0, viewDepth, outConf > 1e-4))
      );
    }
  }

    workgroupBarrier();
  }
  if compactAtlas&&lid==0u {
    let actual=wg_receiver_rank_cursor;let admitted=min(actual,groupQuota);
    if scheduled {atomicStore(&gi_receiver_counter[4u+groupIndex],actual);}
    if actual>0u {atomicAdd(&gi_receiver_counter[0],actual);}
    if admitted>0u {atomicAdd(&gi_receiver_counter[1],admitted);}
    if actual>admitted {atomicAdd(&gi_receiver_counter[2],actual-admitted);}
  }
  if compactAtlas && lid==leader && (coarseSlot&3u)==0u && parentAt.x<parentGrid.x && parentAt.y<parentGrid.y {
    let d=parentAt.y*((parentGrid.x+3u)/4u)+parentAt.x/4u;
    textureStore(gi_out_sh0,gi_receiver_coord(d,textureDimensions(gi_out_sh0).x),vec4u(wg_receiver_directory[coarseSlot],wg_receiver_directory[coarseSlot+1u],wg_receiver_directory[coarseSlot+2u],wg_receiver_directory[coarseSlot+3u]));
  }
  if !inBounds {return;}
  var outRecordCoord=outCoord;var outSh0Coord=outCoord;
  if compactAtlas {
    let child=(u32(outCoord.x)&1u)+2u*(u32(outCoord.y)&1u);
    var recordIndex=parentIndex;
    if child!=0u {
      let word=wg_receiver_directory[coarseSlot];
      let status=(word>>(17u+2u*(child-1u)))&3u;
      if status!=1u {return;} // coarse/sky or explicit current-only spill
      var offset=0u;for(var k=1u;k<child;k++) {offset+=u32(((word>>(17u+2u*(k-1u)))&3u)==1u);}
      recordIndex=gi_receiver_parent_count(pxGrid)+(word&0x1ffffu)+offset;
    }
    outRecordCoord=gi_receiver_coord(recordIndex,textureDimensions(gi_out_meta).x);
    outSh0Coord=gi_receiver_coord(gi_receiver_directory_texels(pxGrid)+recordIndex,textureDimensions(gi_out_sh0).x);
  } else if coarseSkipped {
    let sampleWinner=gi_view_read_winner(vec2u(outCoord)*2u);
    textureStore(gi_out_sh0,outCoord,vec4u(0u));
    textureStore(gi_out_sh1,outCoord,vec4u(0u));
    textureStore(gi_out_meta,outCoord,vec4f(gi_probe_oct_encode(sampleWinner.normalPlane.xyz),sampleWinner.positionDepth.w,-1.0));
    return;
  }
  if !hasValidReceiver {
    textureStore(gi_out_sh0, outSh0Coord, vec4u(0u));
    textureStore(gi_out_sh1, outRecordCoord, vec4u(0u));
    textureStore(gi_out_meta, outRecordCoord, vec4f(0.0));
    return;
  }

  // Stage 4: Zero-Blur In-LDS 3x3 Disocclusion Bilateral Polish (Capsaicin GI-1.0 weighting).
  // Converged pixels (outHist >= 6) have polishW = 0 -> zero multi-frame temporal blur!
  // Newly disoccluded pixels (outHist < 6) get instant 3x3 bilateral healing with zero extra passes.
  let c0 = wg_sh0[lid];
  let c1 = wg_sh1[lid];
  let cMeta = wg_meta[lid];
  let cDepth = bitcast<f32>(cMeta.y);
  let cSc = unpack2x16float(c1.z);
  let currentOnly=(c1.w&0x80000000u)!=0u;
  let cRh = unpack2x16float(c1.w&0x7fffffffu);
  let cHist = cRh.y * maxHist;
  let cValid = cDepth > 0.0 && cSc.y > 1e-4;

  var final_r = vec4f(unpack2x16float(c0.x), unpack2x16float(c0.y));
  var final_g = vec4f(unpack2x16float(c0.z), unpack2x16float(c0.w));
  var final_b = vec4f(unpack2x16float(c1.x), unpack2x16float(c1.y));
  var finalSky = cSc.x;
  var finalConf = cSc.y;
  var finalReact = cRh.x;
  var finalHistNorm = cRh.y;

  let polishW = select(select(1.0, saturate((6.0 - cHist) / 5.0), cValid),0.0,currentOnly&&cValid);
  if polishW > 1e-3 {
    let cN = gi_probe_oct_decode(outOct);
    let invDepth = 1.0 / max(outViewDepth, 0.1);
    var acc_r = select(vec4f(0.0), final_r, cValid);
    var acc_g = select(vec4f(0.0), final_g, cValid);
    var acc_b = select(vec4f(0.0), final_b, cValid);
    var accSky = select(0.0, finalSky, cValid);
    var accConf = select(0.0, finalConf, cValid);
    var accW = select(0.0, 1.0, cValid);

    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        if dx == 0 && dy == 0 { continue; }
        let nx = i32(localId.x) + dx;
        let ny = i32(localId.y) + dy;
        // Strictly stay within current-frame LDS workgroup neighbors; NEVER read unreprojected
        // previous-frame screen coordinates along 16x16 workgroup borders (eliminates 64x64 grid boxes).
        if nx < 0 || nx > 15 || ny < 0 || ny > 15 {
          continue;
        }
        let nIdx = u32(ny * 16 + nx);
        let nm = wg_meta[nIdx];
        let nDepth = bitcast<f32>(nm.y);
        if nDepth <= 0.0 { continue; }
        let nN = gi_probe_oct_decode(unpack2x16snorm(nm.x));
        let nr0 = wg_sh0[nIdx];
        let nr1 = wg_sh1[nIdx];
        let nScale = 1.0;
        let relD = abs(nDepth - outViewDepth) * invDepth;
        if relD >= 0.055 { continue; }
        let nDot = dot(nN, cN);
        if nDot < 0.80 { continue; }
        let nSc = unpack2x16float(nr1.z);
        if nSc.y <= 1e-4 { continue; }
        let kSpat = select(0.35, 0.65, dx == 0 || dy == 0);
        let geoW = smoothstep(0.055, 0.008, relD) * exp(-relD * 28.0) * pow(nDot, 8.0);
        let w = kSpat * geoW * max(nSc.y, 0.1);
        if w <= 1e-5 { continue; }
        // Same analytically known DC hemisphere carrier as 241 current
        // and previous taps; preserve actual directional residual and weight.
        let nr=vec4f(unpack2x16float(nr0.x),unpack2x16float(nr0.y));
        let ng=vec4f(unpack2x16float(nr0.z),unpack2x16float(nr0.w));
        let nb=vec4f(unpack2x16float(nr1.x),unpack2x16float(nr1.y));
        let dn=cN-nN;
        acc_r += vec4f(nr.x,nr.yzw+(0.5*nr.x)*dn)*(w*nScale);
        acc_g += vec4f(ng.x,ng.yzw+(0.5*ng.x)*dn)*(w*nScale);
        acc_b += vec4f(nb.x,nb.yzw+(0.5*nb.x)*dn)*(w*nScale);
        accSky += nSc.x * w;
        accConf += nSc.y * w;
        accW += w;
      }
    }
    if accW <= 1e-5 && !cValid {
      // Last-resort same-depth LDS neighbor copy for unresolved thin perpendicular rims.
      for (var dy = -1; dy <= 1; dy++) {
        for (var dx = -1; dx <= 1; dx++) {
          if dx == 0 && dy == 0 { continue; }
          let nx = i32(localId.x) + dx;
          let ny = i32(localId.y) + dy;
          if nx < 0 || nx > 15 || ny < 0 || ny > 15 { continue; }
          let nIdx = u32(ny * 16 + nx);
          let nm = wg_meta[nIdx];
          let nDepth = bitcast<f32>(nm.y);
          if nDepth <= 0.0 { continue; }
          let relD = abs(nDepth - outViewDepth) * invDepth;
          if relD >= 0.045 { continue; }
          let nN = gi_probe_oct_decode(unpack2x16snorm(nm.x));
          if dot(nN, cN) < -0.15 { continue; }
          let nr1 = wg_sh1[nIdx];
          let nSc = unpack2x16float(nr1.z);
          if nSc.y <= 1e-4 { continue; }
          let nr0 = wg_sh0[nIdx];
          let w = select(0.35, 0.65, dx == 0 || dy == 0) * smoothstep(0.045, 0.005, relD) * max(nSc.y, 0.1);
          let nDc = max(vec3f(unpack2x16float(nr0.x).x, unpack2x16float(nr0.z).x, unpack2x16float(nr1.x).x), vec3f(0.0));
          acc_r += vec4f(nDc.r, nDc.r * (0.5 * cN)) * w;
          acc_g += vec4f(nDc.g, nDc.g * (0.5 * cN)) * w;
          acc_b += vec4f(nDc.b, nDc.b * (0.5 * cN)) * w;
          accSky += nSc.x * (0.35 * w);
          accConf += nSc.y * w;
          accW += w;
        }
      }
    }
    if accW > 1e-5 {
      let invA = 1.0 / accW;
      if cValid {
        final_r = mix(final_r, acc_r * invA, polishW);
        final_g = mix(final_g, acc_g * invA, polishW);
        final_b = mix(final_b, acc_b * invA, polishW);
        finalSky = mix(finalSky, accSky * invA, polishW);
        finalConf = max(finalConf, accConf * invA * polishW);
      } else {
        final_r = acc_r * invA;
        final_g = acc_g * invA;
        final_b = acc_b * invA;
        finalSky = accSky * invA;
        finalConf = accConf * invA * 0.75;
        finalHistNorm = 1.0 / maxHist;
      }
    }
  }

  if finalConf > 1e-4 {
    textureStore(
      gi_out_sh0,
      outSh0Coord,
      gi_probe_pack_sh0(final_r * invCurScale, final_g * invCurScale)
    );
    textureStore(
      gi_out_sh1,
      outRecordCoord,
      gi_probe_pack_sh1(
        final_b * invCurScale,
        finalSky,
        finalConf,
        finalReact,
        finalHistNorm
      )
    );
    // Publish the actual subpixel owner and a same-cell direct-read certificate.
    // Unsettled/edge receivers retain the existing bilateral fallback.
    let directSupport = outFlatSupport && cValid && polishW <= 1e-3;
    let ownerCode = outReceiverCode | select(0u, 32u, directSupport) | select(0u,64u,currentOnly&&directSupport);
    textureStore(gi_out_meta, outRecordCoord, vec4f(outOct, outViewDepth, f32(ownerCode)));
  } else {
    textureStore(gi_out_sh0, outSh0Coord, vec4u(0u));
    textureStore(gi_out_sh1, outRecordCoord, vec4u(0u));
    textureStore(gi_out_meta, outRecordCoord, vec4f(outOct, outViewDepth, 0.0));
  }
}
`;
}

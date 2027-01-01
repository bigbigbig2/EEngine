import {
  DEFERRED_OCT_CODEC_WGSL,DEFERRED_CODEC_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL,
} from "../deferred_surface_read.js";
import {SPARSE_CLOSURE_POOL_READ_WGSL} from "../../gpu/SparseTileClosurePoolAbi.js";
import {PRIMARY_SURFACE_LOOKUP_WGSL} from "./primary_surface_lookup.js";
import {giCwbvh8RefractTraceCore8InlineWgsl} from "./gi_cwbvh8.js";
import { PACKED_CAMERA_TYPE } from "../packed_camera.js";
import { GI_SCREEN_TRACE_WGSL } from "./gi_screen_trace.js";
import { giWorldEnvironmentAtlasWgsl, giWorldEnvironmentWgsl } from "./gi_world_environment.js";
import { WRF_COMMON_WGSL, WRF_CASCADE_INFO_WGSL,wrfSourceSurfaceLookupWgsl,wrfSourceDemandWgsl,wrfSourceReadWgsl } from "./world_radiance_field.js";

/** Surface-anchored low-frequency illumination estimator. Current visible
 * source incidence is physically independent of the primary outgoing view.
 * Eight full-support angular strata supply real geometric samples; a retained
 * connection can be re-evaluated without tracing when its receiver and swept
 * scene geometry are unchanged. Unknown geometry never implies sky escape.
 * Spatial SH reconstruction is a signal estimator, not reduced output geometry.
 */
export const SCREEN_PROBE_TILE_SIZE = 16;
export const SCREEN_PROBE_OCT_SIZE = 8;
/** Exact spherical solid angles of the existing octahedral hemisphere cells. */
export function probeOctSolidAngles():number[]{
  const normalize=(x:number,y:number):number[]=>{const a=(x+y)*.5,b=(x-y)*.5,c=Math.max(0,1-Math.abs(a)-Math.abs(b)),l=Math.hypot(a,b,c);return [a/l,b/l,c/l];};
  const dot=(a:number[],b:number[])=>a[0]!*b[0]!+a[1]!*b[1]!+a[2]!*b[2]!;
  const tri=(a:number[],b:number[],c:number[])=>2*Math.atan2(Math.abs(a[0]!*(b[1]!*c[2]!-b[2]!*c[1]!)+a[1]!*(b[2]!*c[0]!-b[0]!*c[2]!)+a[2]!*(b[0]!*c[1]!-b[1]!*c[0]!)),1+dot(a,b)+dot(b,c)+dot(c,a));
  // The octahedron is piecewise planar along e.x=+/-e.y. Split each quadrilateral
  // through its centre and four edge midpoints to respect the folds exactly.
  const out:number[]=[];
  for(let y=0;y<8;y++)for(let x=0;x<8;x++){
    const lo=[x*.25-1,y*.25-1],cx=lo[0]!+.125,cy=lo[1]!+.125,c=normalize(cx,cy);
    const a=[[0,0],[.125,0],[.25,0],[.25,.125],[.25,.25],[.125,.25],[0,.25],[0,.125]].map(v=>normalize(lo[0]!+v[0]!,lo[1]!+v[1]!));
    out.push(a.reduce((v,k,i)=>v+tri(c,k,a[(i+1)%8]!),0));
  }return out;
}
export const SCREEN_PROBE_GEOMETRY_BYTES = 32;
export const SCREEN_PROBE_ANCHOR_BYTES=48;
export const SCREEN_PROBE_SAMPLE_BYTES=56;
export const SCREEN_PROBE_RAY_FACT_BYTES=80;
export const SCREEN_PROBE_PARAMS_BYTES = 160;

export interface ScreenProbeGridDims {
  readonly probeW: number;
  readonly probeH: number;
  readonly probeCount: number;
}

export function computeScreenProbeGridDims(width: number, height: number): ScreenProbeGridDims {
  const probeW = Math.max(1, Math.ceil(width / SCREEN_PROBE_TILE_SIZE));
  const probeH = Math.max(1, Math.ceil(height / SCREEN_PROBE_TILE_SIZE));
  return {
    probeW,
    probeH,
    probeCount: probeW * probeH,
  };
}

const SCREEN_PROBE_COMMON_WGSL = /* wgsl */ `
struct ScreenProbeParams {
  prevViewProj: mat4x4f,
  dims: vec4u,         // x=width, y=height, z=probeW, w=probeH
  flags: vec4u,        // x=frameIndex, y=maxHzbMip, z=lightingResponse, w=resetHistory
  exposureCtrl: vec4f, // x=preExposure, y=prevPreExposure, z=f32(gbufFrameIndex), w=f32(hasGbufRt2)
  cameraWorld: vec4f,  // xyz=cameraPos, w=unused
  layoutCtrl: vec4u,   // x=paddedRowVec4s (256B aligned), y=unused, z=unused, w=unused
}

struct ScreenProbeGeometry {
  positionDepth: vec4f, // xyz=worldPos, w=linearViewDepth
  normalValid: vec4f,   // xyz=worldNormal, w=valid (>0.5 valid surface)
}
struct ScreenProbeAnchor{geometry:ScreenProbeGeometry,key:vec4u}
// Stable anchor slots: per-frame scratch only contains tile election/free list.
// Observation geometry and angular samples never move between storage slots.
fn sp_count(p:ScreenProbeParams)->u32{return p.dims.z*p.dims.w;}
fn sp_candidate_at(c:u32,i:u32)->u32{return 4u+i;}
fn sp_used_at(c:u32,i:u32)->u32{return 4u+c+i;}
fn sp_free_at(c:u32,i:u32)->u32{return 4u+2u*c+i;}
fn sp_tile_at(c:u32,i:u32)->u32{return 4u+3u*c+i;}
fn sp_fresh_at(c:u32,i:u32)->u32{return 4u+4u*c+i;}


fn sp_oct_encode(nIn: vec3f) -> vec2f {
  let n = normalize(nIn);
  let invL1 = 1.0 / max(abs(n.x) + abs(n.y) + abs(n.z), 1.0e-8);
  var p = n.xy * invL1;
  if (n.z < 0.0) {
    let s = select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
    p = (vec2f(1.0) - abs(p.yx)) * s;
  }
  return clamp(p, vec2f(-1.0), vec2f(1.0));
}

fn sp_oct_decode(e: vec2f) -> vec3f {
  var v = vec3f(e.xy, 1.0 - abs(e.x) - abs(e.y));
  if (v.z < 0.0) {
    let s = select(vec2f(-1.0), vec2f(1.0), v.xy >= vec2f(0.0));
    v = vec3f((1.0 - abs(v.yx)) * s, v.z);
  }
  return normalize(v);
}

fn sp_probe_basis(n: vec3f) -> mat3x3f {
  let s = select(-1.0, 1.0, n.z >= -0.05);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bit = vec3f(b, s + n.y * n.y * a, -n.y);
  return mat3x3f(t, bit, n);
}

fn sp_hemi_oct_decode(e: vec2f) -> vec3f {
  let p = vec2f(e.x + e.y, e.x - e.y) * 0.5;
  let v = vec3f(p.x, p.y, max(1.0 - abs(p.x) - abs(p.y), 0.0));
  return normalize(v);
}

const SP_OCT_INVALID: u32 = 0xffffffffu;
fn sp_stratum(lid:u32)->u32 {let p=vec2u(lid&7u,lid>>3u);return (p.x>>1u)+(p.y>>2u)*4u;}
fn sp_sample_bin(stratum:u32,probe:u32,frame:u32)->u32 {
  let phase=((frame&3u)*2u+(frame>>2u)+sp_hash32((probe*0x9e3779b9u)^(stratum*0x85ebca6bu)))&7u;
  let x=(stratum&3u)*2u+(phase&1u);let y=(stratum>>2u)*4u+(phase>>1u);return x+y*8u;
}
fn sp_hash32(input:u32)->u32{var h=input;h=(h^(h>>16u))*0x7feb352du;h=(h^(h>>15u))*0x846ca68bu;return h^(h>>16u);}
fn sp_sample_local_direction(lid:u32,coord:vec2u,frame:u32)->vec3f{
  let xy=vec2u(lid&7u,lid>>3u);
  let seed=sp_hash32(coord.x*0x9e3779b9u+coord.y*0x85ebca6bu+lid*0xc2b2ae35u+frame*0x27d4eb2du);
  // Uniform sample of the ENTIRE angular cell, with its actual Jacobian in projection.
  let xi=vec2f(f32(sp_hash32(seed)>>8u),f32(sp_hash32(seed^0x68bc21ebu)>>8u))*(1.0/16777216.0);
  return sp_hemi_oct_decode(((vec2f(xy)+xi)/8.0)*2.0-1.0);
}
fn sp_ray_origin(probe:ScreenProbeGeometry)->vec3f{let p=probe.positionDepth.xyz;return p+probe.normalValid.xyz*max(.0001,max(abs(p.x),max(abs(p.y),abs(p.z)))*4.768371582e-7);}
fn sp_sample_direction(lid:u32,probe:ScreenProbeGeometry,coord:vec2u,frame:u32)->vec3f {
  return normalize(sp_probe_basis(probe.normalValid.xyz)*sp_sample_local_direction(lid,coord,frame));
}
// One compact observed radiance sample and its actual geometric connection.
// The connection is independently invalidated; no radiometric qualification
// ever forces another identical geometric query.
struct ScreenProbeSample{color:u32,packedAux:u32,direction:u32,px:u32,py:u32,pz:u32,normalKind:u32,identity:u32,emission:u32,source:u32,generation:u32,material:u32,frame:u32,triangle:u32}
fn sp_missing_sample()->ScreenProbeSample{return ScreenProbeSample(SP_OCT_INVALID,0u,0u,0u,0u,0u,0u,0u,0u,0xffffffffu,0u,0xffffffffu,0u,0xffffffffu);}
fn sp_sample_pos(s:ScreenProbeSample)->vec3f{return bitcast<vec3f>(vec3u(s.px,s.py,s.pz));}
fn sp_sample_kind(s:ScreenProbeSample)->u32{return s.normalKind>>16u;}

fn sp_pack_rgb9e5(rgbIn: vec3f) -> u32 {
  let rgb = clamp(max(rgbIn, vec3f(0.0)), vec3f(0.0), vec3f(65408.0));
  let maxC = max(rgb.r, max(rgb.g, rgb.b));
  if (!(maxC > 1.0e-7)) {
    return 0u;
  }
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

fn sp_unpack_rgb9e5(p: u32) -> vec3f {
  if (p == 0u || p == SP_OCT_INVALID) {
    return vec3f(0.0);
  }
  let e = (p >> 27u) & 31u;
  let scale = bitcast<f32>((e + 103u) << 23u);
  return vec3f(f32(p & 511u), f32((p >> 9u) & 511u), f32((p >> 18u) & 511u)) * scale;
}

fn sp_pack_oct_cell(rad: vec3f, sky: f32, nearV: f32, conf: f32, extraW: f32) -> vec2u {
  return vec2u(
    sp_pack_rgb9e5(rad),
    pack4x8unorm(vec4f(clamp(sky, 0.0, 1.0), clamp(nearV, 0.0, 1.0), clamp(conf, 0.0, 1.0), clamp(extraW, 0.0, 1.0)))
  );
}

fn sp_pack_sh0(shR: vec4f, shG: vec4f) -> vec4u {
  let r = clamp(shR, vec4f(-65000.0), vec4f(65000.0));
  let g = clamp(shG, vec4f(-65000.0), vec4f(65000.0));
  return vec4u(
    pack2x16float(r.xy),
    pack2x16float(r.zw),
    pack2x16float(g.xy),
    pack2x16float(g.zw)
  );
}

fn sp_pack_sh1(shB: vec4f, skyVis: f32, confidence: f32, reactivity: f32, historyNorm: f32) -> vec4u {
  let b = clamp(shB, vec4f(-65000.0), vec4f(65000.0));
  return vec4u(
    pack2x16float(b.xy),
    pack2x16float(b.zw),
    pack2x16float(vec2f(clamp(skyVis, 0.0, 1.0), clamp(confidence, 0.0, 1.0))),
    pack2x16float(vec2f(clamp(reactivity, 0.0, 1.0), clamp(historyNorm, 0.0, 1.0)))
  );
}
`;

// The retained radiometric connection belongs to its original real world
// point, never to a different receiver merely because it is spatially near.
// The temporal instance journal is the actual lifetime/material/geometry identity.
const PROBE_ANCHOR_REV_WGSL=/* wgsl */ `
fn sp_anchor_key(id:u32)->vec4u{
 if id==0u||id>=0xfffffffdu||sp_params.layoutCtrl.w==0u{return vec4u(0u);}
 let slot=id-1u;let at=sp_params.layoutCtrl.y+slot;
 if slot>=sp_params.layoutCtrl.z||at>=arrayLength(&sp_revisions){return vec4u(0u);}
 let rev=sp_revisions[at];
 return select(vec4u(0u),vec4u(id,rev.xyz),(rev.w&1u)!=0u);
}
fn sp_anchor_static(id:u32)->bool{
 if id==0u||id>=0xfffffffdu||sp_params.layoutCtrl.w==0u{return false;}
 let slot=id-1u;let at=sp_params.layoutCtrl.y+slot;
 if slot>=sp_params.layoutCtrl.z||at>=arrayLength(&sp_revisions){return false;}
 return (sp_revisions[at].w&7u)==1u;
}
`;

/** Forward project actual old samples into the current probe tiles. A current
 * raster surface with identical complete instance revision, compatible actual
 * plane and normal must own the old point. Empty/disoccluded tiles receive
 * fresh native geometry instead. One deterministic winner per destination. */
export function screenProbeRetainAnchorsWgsl():string{return /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${PACKED_CAMERA_TYPE.wgsl_declaration}
${SCREEN_PROBE_COMMON_WGSL}
@group(0) @binding(0) var<uniform> sp_params:ScreenProbeParams;
@group(0) @binding(1) var<uniform> sp_camera:CommandEncoder;
@group(0) @binding(2) var<storage,read> anchors:array<ScreenProbeAnchor>;
@group(0) @binding(4) var sp_identity:texture_2d<u32>;
@group(0) @binding(5) var sp_depth:texture_depth_2d;
@group(0) @binding(6) var sp_rt2:texture_2d<u32>;
@group(0) @binding(7) var<storage,read> sp_revisions:array<vec4u>;
@group(0) @binding(8) var<storage,read_write> anchor_map:array<atomic<u32>>;
${PROBE_ANCHOR_REV_WGSL}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid:vec3u){
 let i=gid.x;let count=sp_params.dims.z*sp_params.dims.w;
 if i>=count||i>=0x1000000u||sp_params.flags.w!=0u||i>=arrayLength(&anchors){return;}
 let old=anchors[i].geometry;let key=anchors[i].key;
 if old.normalValid.w<=.5||key.x==0u||!sp_anchor_static(key.x)||any(sp_anchor_key(key.x)!=key){return;}
 let clip=sp_camera.view_projection_matrix*vec4f(old.positionDepth.xyz,1.0);
 if clip.w<=0.0||clip.z<0.0||clip.z>clip.w{return;}
 let uv=clip.xy/clip.w*vec2f(.5,-.5)+.5;
 if any(uv<vec2f(0.0))||any(uv>=vec2f(1.0))||any(textureDimensions(sp_identity)!=sp_params.dims.xy){return;}
 let fp=uv*vec2f(sp_params.dims.xy);let px=vec2i(fp);
 let rz=textureLoad(sp_depth,px,0);let rr=textureLoad(sp_rt2,px,0).xy;
 if rz<=0.0||textureLoad(sp_identity,px,0).x!=key.x||!deferred_is_valid_pixel(rr.y,u32(sp_params.exposureCtrl.z)){return;}
 let n=deferred_unpack_oct8((rr.y>>8u)&65535u);

 let p=deferred_reconstruct_position(vec2u(px),sp_params.dims.xy,rz,sp_camera.view_projection_matrix_inverse);
 let toCam=sp_camera.view_matrix_inverse[3].xyz-p;let camLen2=dot(toCam,toCam);
 let facing=normalize(select(n,-n,camLen2>1e-8&&dot(n,toCam)<-.04*sqrt(camLen2)));
 if dot(facing,old.normalValid.xyz)<.995{return;}
 // A raster pixel centre and an arbitrary projected point differ tangentially.
 // Compare their actual surface plane (roundoff allowance only), not a loose
 // world position radius or depth heuristic that crosses thin parallel shells.
 let tol=max(.0002,max(abs(p.x),max(abs(p.y),abs(p.z)))*4.768371582e-7);
 if abs(dot(p-old.positionDepth.xyz,n))>tol{return;}
 let tile=vec2u(fp)/16u;let targetTile=tile.y*sp_params.dims.z+tile.x;
 if targetTile>=count{return;}
 let delta=fp-(vec2f(tile)*16.0+8.0);let score=u32(clamp(dot(delta,delta)*1.5,0.0,254.0));
 atomicMax(&anchor_map[sp_candidate_at(count,targetTile)],((255u-score)<<24u)|(0xffffffu-i));
}
`; }

/** Elect already-retained slots, then enumerate precisely the unused slots.
 * Both passes are scalar, one invocation per anchor rather than its 64 cells. */
export function screenProbeAnchorAllocationWgsl():string{return /* wgsl */ `
${SCREEN_PROBE_COMMON_WGSL}
@group(0) @binding(0) var<uniform> sp_params:ScreenProbeParams;
@group(0) @binding(1) var<storage,read_write> anchor_map:array<atomic<u32>>;
@compute @workgroup_size(64)
fn elect(@builtin(global_invocation_id) id:vec3u){let c=sp_count(sp_params);let i=id.x;if i>=c{return;}
 let a=atomicLoad(&anchor_map[sp_candidate_at(c,i)]);
 if a!=0u{let slot=0xffffffu-(a&0xffffffu);if slot<c{atomicStore(&anchor_map[sp_tile_at(c,i)],slot);atomicStore(&anchor_map[sp_used_at(c,slot)],1u);return;}}
 atomicStore(&anchor_map[sp_tile_at(c,i)],0xffffffffu);atomicStore(&anchor_map[sp_fresh_at(c,i)],1u);
}
@compute @workgroup_size(64)
fn free_slots(@builtin(global_invocation_id) id:vec3u){let c=sp_count(sp_params);let i=id.x;if i>=c{return;}
 if atomicLoad(&anchor_map[sp_used_at(c,i)])==0u{let j=atomicAdd(&anchor_map[0],1u);if j<c{atomicStore(&anchor_map[sp_free_at(c,j)],i);}}
}
`;}

/** Pass 1: Surface-anchored placement for the 16x16 screen probe grid. */
export function screenProbePlaceWgsl(): string {
  return /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${PACKED_CAMERA_TYPE.wgsl_declaration}
${SCREEN_PROBE_COMMON_WGSL}

@group(0) @binding(0) var<uniform> sp_params: ScreenProbeParams;
@group(0) @binding(1) var<uniform> sp_camera: CommandEncoder;
@group(0) @binding(2) var sp_depth: texture_depth_2d;
@group(0) @binding(3) var sp_gbuf_rt2: texture_2d<u32>;
@group(0) @binding(4) var<storage, read_write> out_probes: array<ScreenProbeGeometry>;
@group(0) @binding(5) var out_meta: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var<storage,read_write> anchors:array<ScreenProbeAnchor>;
@group(0) @binding(7) var<storage,read_write> anchor_map:array<atomic<u32>>;
@group(0) @binding(8) var sp_identity:texture_2d<u32>;
@group(0) @binding(9) var<storage,read> sp_revisions:array<vec4u>;
${PROBE_ANCHOR_REV_WGSL}


fn sp_depth_normal_fallback(pixel: vec2u, extent: vec2u, centerPos: vec3f, centerDepth: f32) -> vec3f {
  let maxP = vec2i(extent) - vec2i(1);
  let ip = vec2i(pixel);
  let pL = vec2u(clamp(ip + vec2i(-1, 0), vec2i(0), maxP));
  let pR = vec2u(clamp(ip + vec2i(1, 0), vec2i(0), maxP));
  let pU = vec2u(clamp(ip + vec2i(0, -1), vec2i(0), maxP));
  let pD = vec2u(clamp(ip + vec2i(0, 1), vec2i(0), maxP));
  let dL = textureLoad(sp_depth, vec2i(pL), 0);
  let dR = textureLoad(sp_depth, vec2i(pR), 0);
  let dU = textureLoad(sp_depth, vec2i(pU), 0);
  let dD = textureLoad(sp_depth, vec2i(pD), 0);
  let useR = (dR > 0.0) && (!(dL > 0.0) || abs(dR - centerDepth) < abs(dL - centerDepth));
  let useD = (dD > 0.0) && (!(dU > 0.0) || abs(dD - centerDepth) < abs(dU - centerDepth));
  let invVp = sp_camera.view_projection_matrix_inverse;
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
  return vec3f(0.0, 1.0, 0.0);
}

fn sp_read_surface_pixel(pixel: vec2u, extent: vec2u) -> ScreenProbeGeometry {
  var invalid: ScreenProbeGeometry;
  if (any(pixel >= extent)) {
    return invalid;
  }
  let z = textureLoad(sp_depth, vec2i(pixel), 0);
  if (!(z > 0.0 && z <= 1.0)) {
    return invalid;
  }
  let pos = deferred_reconstruct_position(pixel, extent, z, sp_camera.view_projection_matrix_inverse);
  let viewDepth = -(sp_camera.view_matrix * vec4f(pos, 1.0)).z;
  if (!all(pos == pos) || !(viewDepth > 0.0 && viewDepth < 1.0e9)) {
    return invalid;
  }
  var geomN = vec3f(0.0);
  let hasRt2 = sp_params.exposureCtrl.w > 0.5;
  let gbufFrame = u32(sp_params.exposureCtrl.z);
  if (hasRt2) {
    let rt2 = textureLoad(sp_gbuf_rt2, vec2i(pixel), 0).xy;
    if (deferred_is_valid_pixel(rt2.y, gbufFrame)) {
      geomN = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
    }
  }
  if (dot(geomN, geomN) < 0.5) {
    geomN = sp_depth_normal_fallback(pixel, extent, pos, z);
  }
  let toCam = sp_camera.view_matrix_inverse[3].xyz - pos;
  let toCamLen2 = dot(toCam, toCam);
  let n = normalize(select(geomN, -geomN, toCamLen2 > 1.0e-8 && dot(geomN, toCam) < -0.04 * sqrt(toCamLen2)));
  return ScreenProbeGeometry(vec4f(pos, viewDepth), vec4f(n, 1.0));
}

@compute @workgroup_size(8, 8, 1)
fn screen_probe_place(@builtin(global_invocation_id) gid: vec3u) {
  let probeDims = sp_params.dims.zw;
  if (any(gid.xy >= probeDims)) {
    return;
  }
  let dims = sp_params.dims.xy;
  let pIdx=gid.y*probeDims.x+gid.x;
  let count=sp_count(sp_params);var slot=atomicLoad(&anchor_map[sp_tile_at(count,pIdx)]);
  if slot<count&&atomicLoad(&anchor_map[sp_fresh_at(count,pIdx)])==0u{
    let old=anchors[slot].geometry;
    let viewDepth=-(sp_camera.view_matrix*vec4f(old.positionDepth.xyz,1.0)).z;
    out_probes[pIdx]=ScreenProbeGeometry(vec4f(old.positionDepth.xyz,viewDepth),old.normalValid);
    textureStore(out_meta,vec2i(gid.xy),vec4f(sp_oct_encode(old.normalValid.xyz),viewDepth,1.0));
    return;
  }
  let take=atomicAdd(&anchor_map[1],1u);
  if take>=atomicLoad(&anchor_map[0]){var invalid:ScreenProbeGeometry;out_probes[pIdx]=invalid;textureStore(out_meta,vec2i(gid.xy),vec4f(0.0));return;}
  slot=atomicLoad(&anchor_map[sp_free_at(count,take)]);if slot>=count{return;}
  atomicStore(&anchor_map[sp_tile_at(count,pIdx)],slot);
  let basePx = gid.xy * ${SCREEN_PROBE_TILE_SIZE}u;
  let offs = array<vec2u, 5>(
    vec2u(8u, 8u),
    vec2u(4u, 4u),
    vec2u(12u, 4u),
    vec2u(4u, 12u),
    vec2u(12u, 12u)
  );
  // Scalar depth median selection: inspect ONLY the 5 scalar reverse-Z depths first (0 spills,
  // 5x fewer mat4 unprojects & G-Buffer loads), then reconstruct surface geometry once for the winner.
  var candZ: array<f32, 5>;
  var zSum = 0.0;
  var validCnt = 0u;
  var singleIdx = 0u;
  for (var k = 0u; k < 5u; k++) {
    let candPx = min(basePx + offs[k], dims - vec2u(1u));
    let z = textureLoad(sp_depth, vec2i(candPx), 0);
    if (z > 0.0 && z <= 1.0) {
      candZ[k] = z;
      zSum += z;
      validCnt += 1u;
      singleIdx = k;
    } else {
      candZ[k] = -1.0;
    }
  }
  var chosen: ScreenProbeGeometry;var chosenPixel=vec2u(0u);
  if (validCnt == 1u) {
    let winPx = min(basePx + offs[singleIdx], dims - vec2u(1u));
    chosenPixel=winPx;chosen = sp_read_surface_pixel(winPx, dims);
  } else if (validCnt > 1u) {
    let zMean = zSum / f32(validCnt);
    var bestIdx = singleIdx;
    var bestErr = 1.0e30;
    for (var k = 0u; k < 5u; k++) {
      let z = candZ[k];
      if (z > 0.0) {
        let err = abs(z - zMean);
        if (err < bestErr) {
          bestErr = err;
          bestIdx = k;
        }
      }
    }
    let winPx = min(basePx + offs[bestIdx], dims - vec2u(1u));
    chosenPixel=winPx;chosen = sp_read_surface_pixel(winPx, dims);
  }
  out_probes[pIdx] = chosen;
  var anchorKey=vec4u(0u);
  if chosen.normalValid.w>.5&&all(textureDimensions(sp_identity)==dims){anchorKey=sp_anchor_key(textureLoad(sp_identity,vec2i(chosenPixel),0).x);}
  anchors[slot]=ScreenProbeAnchor(chosen,anchorKey);
  if (chosen.normalValid.w > 0.5) {
    let octN = sp_oct_encode(chosen.normalValid.xyz);
    textureStore(out_meta, vec2i(gid.xy), vec4f(octN, chosen.positionDepth.w, 1.0));
  } else {
    textureStore(out_meta, vec2i(gid.xy), vec4f(0.0));
  }
}
`;
}

/** Every retained sample keeps its actual original world direction and
 * receiver. Swept geometry invalidates only true affected segments; radiance
 * is re-evaluated by a separate consumer each frame. No approximate backward
 * reassignment of old directions to a different physical receiver. */
export function screenProbeReprojectCompactWgsl():string{return /* wgsl */ `
${SCREEN_PROBE_COMMON_WGSL}
@group(0) @binding(0) var<uniform> sp_params:ScreenProbeParams;
@group(0) @binding(1) var<storage,read> sp_probes:array<ScreenProbeGeometry>;
@group(0) @binding(2) var<storage,read> anchor_map:array<u32>;
@group(0) @binding(4) var<storage,read_write> out_oct_buf:array<ScreenProbeSample>;
@group(0) @binding(5) var<storage,read_write> active_probes:array<vec2u>;
@group(0) @binding(6) var<storage,read_write> active_args:array<atomic<u32>>;
struct ProbeDirtyGeometry{ctrl:vec4u,bounds:array<vec4f,64>}
@group(0) @binding(8) var<uniform> dirty:ProbeDirtyGeometry;
fn sp_segment_dirty(a:vec3f,b:vec3f)->bool{
 if dirty.ctrl.y!=0u{return true;}
 let d=b-a;
 for(var k=0u;k<dirty.ctrl.x;k++){
   let lo=dirty.bounds[2u*k].xyz;let hi=dirty.bounds[2u*k+1u].xyz;
   var t0=0.0;var t1=1.0;
   for(var i=0u;i<3u;i++){
     if abs(d[i])<1e-12{if a[i]<lo[i]||a[i]>hi[i]{t0=2.0;}}
     else{let x=(lo[i]-a[i])/d[i];let y=(hi[i]-a[i])/d[i];t0=max(t0,min(x,y));t1=min(t1,max(x,y));}
   }
   if t0<=t1{return true;}
 }
 return false;
}
var<workgroup> wg_any_trace:atomic<u32>;var<workgroup> wg_retained:atomic<u32>;
@compute @workgroup_size(8,8)
fn screen_probe_reproject_compact(@builtin(workgroup_id) wg:vec3u,@builtin(local_invocation_index) lid:u32){
 let pi=wg.y*sp_params.dims.z+wg.x;let count=sp_count(sp_params);let slot=anchor_map[sp_tile_at(count,pi)];let validSlot=slot<count;let at=select(0u,slot*64u+lid,validSlot);let probe=sp_probes[pi];let origin=sp_ray_origin(probe);
 if lid==0u{atomicStore(&wg_any_trace,0u);atomicStore(&wg_retained,0u);}
 workgroupBarrier();
 let valid=probe.normalValid.w>.5&&validSlot;let fresh=anchor_map[sp_fresh_at(count,pi)]!=0u;
 var sample=sp_missing_sample();var kept=false;
 if valid&&!fresh&&sp_params.flags.w==0u&&dirty.ctrl.y==0u{
   let prev=out_oct_buf[at];let kind=sp_sample_kind(prev);
   // Only genuine world hit/escape geometry is reusable. Approximate screen
   // connections, unresolved and transmissive unfinished paths are not proof.
   if prev.color!=SP_OCT_INVALID&&(kind==1u||kind==2u||kind==3u){
     let oldDir=normalize(sp_probe_basis(probe.normalValid.xyz)*sp_oct_decode(unpack2x16snorm(prev.direction)));
     let endpoint=select(sp_sample_pos(prev),origin+oldDir*1e6,kind==3u);
     if !sp_segment_dirty(origin,endpoint){sample=prev;kept=true;atomicAdd(&wg_retained,1u);}
   }
 }
 if validSlot&&!kept{out_oct_buf[at]=sample;}
 let frame=sp_params.flags.x;let refresh=(slot&3u)==(frame&3u);
 let selected=sp_sample_bin(sp_stratum(lid),slot,frame)==lid;
 if valid&&selected&&(sample.color==SP_OCT_INVALID||refresh){atomicOr(&wg_any_trace,1u<<sp_stratum(lid));}
 let mask=workgroupUniformLoad(&wg_any_trace);
 if lid==0u{
   atomicAdd(&active_args[3],atomicLoad(&wg_retained));
   if mask!=0u{let activeOrdinal=atomicAdd(&active_args[0],1u);if activeOrdinal<arrayLength(&active_probes){active_probes[activeOrdinal]=vec2u((wg.x&4095u)|((wg.y&4095u)<<12u)|(mask<<24u),slot);}}
 }
}
`; }

/**
 * Pass 2b: Indirect Active-Probe Near-Field Hi-Z Screen Trace + Seamless 3-Cascade WRF DDA.
 * Skips guaranteed-miss toward-camera & far-field screen traces, hoists probe cascade & view row2
 * into LDS, and uses merged 8 B/cell `oct_buf`.
 * Storage buffers: 3 (Group 0) + 2 (Group 1) = 5 (<= 8 WebGPU Core limit).
 */
/** One true geometric sample in each of eight angular strata of an active probe.
 * Four probes per warp; fixed eight actual requests, not sixty-four world rays.
 * Hit facts are consumed by the separate radiance pass, never another traversal.
 */
export function screenProbeGeometryWgsl(withWpo=false):string{return /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}
${PACKED_CAMERA_TYPE.wgsl_declaration}
${GI_SCREEN_TRACE_WGSL}
${SCREEN_PROBE_COMMON_WGSL}
${giCwbvh8RefractTraceCore8InlineWgsl(32,1,8,false,withWpo)}
@group(0) @binding(0) var<uniform> sp_params:ScreenProbeParams;
@group(0) @binding(1) var<uniform> sp_camera:CommandEncoder;
@group(0) @binding(2) var<storage,read> sp_probes:array<ScreenProbeGeometry>;
@group(0) @binding(3) var<storage,read> active_probes:array<vec2u>;
@group(0) @binding(4) var<storage,read> active_args:array<u32>;
@group(0) @binding(5) var sp_depth:texture_depth_2d;
@group(0) @binding(6) var sp_nearest:texture_2d<f32>;
@group(0) @binding(7) var sp_rt2:texture_2d<u32>;
@group(0) @binding(8) var sp_identity:texture_2d<u32>;
struct ProbeRayFact{key:vec4u,data:vec4u,position:vec4u,source:vec4u,bary:vec4u}
@group(0) @binding(9) var<storage,read_write> ray_facts:array<ProbeRayFact>;
fn sp_screen_key(pixel:vec2i)->u32{return u32(pixel.x)|(u32(pixel.y)<<16u);}
@compute @workgroup_size(32)
fn main(@builtin(workgroup_id) wg:vec3u,@builtin(local_invocation_index) lid:u32){
  let activeIndex=wg.x*4u+(lid>>3u);let stratum=lid&7u;
  if activeIndex>=active_args[0]||activeIndex>=arrayLength(&active_probes){return;}
  let entry=active_probes[activeIndex];let pc=entry.x;let anchorSlot=entry.y;let xy=vec2u(pc&4095u,(pc>>12u)&4095u);let pi=xy.y*sp_params.dims.z+xy.x;
  let probe=sp_probes[pi];let bin=sp_sample_bin(stratum,anchorSlot,sp_params.flags.x);let at=pi*8u+stratum;
  var fact=ProbeRayFact(vec4u(0u,bin,0u,0u),vec4u(0u),vec4u(0u),vec4u(0xffffffffu,0u,0u,0u),vec4u(0u));
  if ((pc>>24u)&(1u<<stratum))==0u{fact.key.y=0xffffffffu;ray_facts[at]=fact;return;}
  if probe.normalValid.w<=0.5{ray_facts[at]=fact;return;}
  let dir=sp_sample_direction(bin,probe,vec2u(anchorSlot&65535u,anchorSlot>>16u),sp_params.flags.x);
  let origin=sp_ray_origin(probe);
  let row=vec3f(sp_camera.view_matrix[0].z,sp_camera.view_matrix[1].z,sp_camera.view_matrix[2].z);
  if dot(row,dir)<=0.0{
    let scr=gi_screen_trace(origin,dir,110.0,sp_params.dims.xy,i32(sp_params.flags.y),sp_camera.view_matrix,sp_camera.view_projection_matrix,sp_camera.view_projection_matrix_inverse,sp_camera.projection_matrix_inverse,sp_depth,sp_nearest,false);
    if scr.hit{
      let rr=textureLoad(sp_rt2,scr.hitPixel,0).xy;
      let n=deferred_unpack_oct8((rr.y>>8u)&65535u);
      if deferred_is_valid_pixel(rr.y,u32(sp_params.exposureCtrl.z))&&dot(n,dir)<0.0{
        let pos=gi_screen_unproject((vec2f(scr.hitPixel)+.5)/vec2f(sp_params.dims.xy),scr.hitZ,sp_camera.view_projection_matrix_inverse);
        let t=length(pos-origin);
        if t>max(.001,probe.positionDepth.w*.00004){
          fact.key=vec4u(5u,bin,pack2x16snorm(deferred_oct_encode(n)),sp_screen_key(scr.hitPixel));fact.data.x=bitcast<u32>(t);fact.data.y=bitcast<u32>(scr.hitZ);fact.data.w=textureLoad(sp_identity,scr.hitPixel,0).x;fact.position=vec4u(bitcast<vec3u>(pos),0u);ray_facts[at]=fact;return;
        }
      }
    }
  }
  // An absent screen sample is not escaped sky. Exactly one necessary world geometry query.
  fact.position.w=1u;
  let q=rfr_trace_with_alpha_candidate(origin,dir,.0001,1e6,7u,0xffffffffu,false,false,false,lid,vec3u(0u));
  if q.status==RFR_QUERY_MISS{fact.key.x=3u;ray_facts[at]=fact;return;}
  if q.status!=RFR_QUERY_HIT{ray_facts[at]=fact;return;}
  let h=rfr_decode_hit_with_bary_opts(rfr_pack_compact(q,1e6),dir,q.barycentric,true,false);
  if !h.hit||h.matSlot>=shi_optics_count(){ray_facts[at]=fact;return;}
  let n=select(h.worldGeomNormal,-h.worldGeomNormal,dot(h.worldGeomNormal,dir)>0.0);
  let pos=origin+dir*h.hitT;let opt=shi_load_optics(h.matSlot);
  fact.key=vec4u(2u,bin,pack2x16snorm(deferred_oct_encode(n)),q.directoryBase);let phys=shi_ord_to_phys(h.ordinal);let id=select(0u,phys+1u,phys!=0xffffffffu);fact.data=vec4u(bitcast<u32>(h.hitT),0u,opt.surfaceMeta.y,id);fact.position=vec4u(bitcast<vec3u>(pos),1u);fact.source=vec4u(h.origTriIdx,h.matSlot,opt.surfaceMeta.x,shi_inst_flags(h.ordinal));fact.bary=vec4u(bitcast<vec2u>(q.barycentric),(q.leafRow<<7u)|(q.key.z&127u),pack2x16snorm(deferred_oct_encode(dir)));
  if bitcast<f32>(opt.optMeta.w)>0.0{fact.key.x=4u;ray_facts[at]=fact;return;}
  let clip=sp_camera.view_projection_matrix*vec4f(pos,1.0);
  if clip.w>0.0{
    let uv=clip.xy/clip.w*vec2f(.5,-.5)+.5;
    if all(uv>=vec2f(0.0))&&all(uv<vec2f(1.0)){
      let px=vec2i(uv*vec2f(sp_params.dims.xy));let z=textureLoad(sp_depth,px,0);let id=textureLoad(sp_identity,px,0).x;
      let rr=textureLoad(sp_rt2,px,0).xy;let exactN=deferred_unpack_oct8((rr.y>>8u)&65535u);
      if z>0.0&&id>0u&&id!=0xffffffffu&&shi_phys_to_ord(id-1u)==h.ordinal&&deferred_is_valid_pixel(rr.y,u32(sp_params.exposureCtrl.z))&&dot(n,exactN)>.97{
        let p=gi_screen_unproject((vec2f(px)+.5)/vec2f(sp_params.dims.xy),z,sp_camera.view_projection_matrix_inverse);
        if length(p-pos)<max(.001,length(pos-sp_params.cameraWorld.xyz)*.0015){fact.key.x=1u;fact.data.y=bitcast<u32>(z);fact.data.w=id;}
      }
    }
  }
  ray_facts[at]=fact;
}
`;}

/** Bind only genuinely new geometry observations to their shared source record.
 * This dispatch consumes the compact receiver list; the 64-cell current radiance
 * re-evaluation pass is gone. ProjectSH consumes the current source directly. */
export function screenProbeTraceActiveWgsl(_useSubgroups=false):string{return /* wgsl */ `
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${PACKED_CAMERA_TYPE.wgsl_declaration}
${GI_SCREEN_TRACE_WGSL}
${SCREEN_PROBE_COMMON_WGSL}
${WRF_COMMON_WGSL}
@group(0) @binding(0) var<uniform> sp_params:ScreenProbeParams;
@group(0) @binding(1) var<uniform> sp_camera:CommandEncoder;
@group(0) @binding(3) var<storage,read> anchor_map:array<u32>;
@group(0) @binding(4) var sp_depth:texture_depth_2d;
@group(0) @binding(6) var sp_gbuf_rt2:texture_2d<u32>;
@group(0) @binding(7) var<storage,read_write> out_oct_buf:array<ScreenProbeSample>;
struct ProbeRayFact{key:vec4u,data:vec4u,position:vec4u,source:vec4u,bary:vec4u}
@group(0) @binding(8) var<storage,read> ray_facts:array<ProbeRayFact>;
@group(0) @binding(9) var<storage,read> active_probes:array<vec2u>;
@group(0) @binding(10) var<storage,read> active_args:array<u32>;
@group(1) @binding(2) var<storage,read_write> wrf_surface:array<atomic<u32>>;
@group(2) @binding(0) var primary_incident:texture_2d<f32>;
@group(2) @binding(1) var primary_source_rt0:texture_2d<f32>;
@group(2) @binding(2) var primary_source_identity:texture_2d<u32>;
@group(2) @binding(3) var<storage,read> deferred_closure_pool:array<vec4u>;
${SPARSE_CLOSURE_POOL_READ_WGSL}
${wrfSourceSurfaceLookupWgsl("wrf_occ","wrf_surface",true)}
${wrfSourceDemandWgsl("wrf_surface")}
${PRIMARY_SURFACE_LOOKUP_WGSL.replaceAll("primary_source_depth","sp_depth").replaceAll("primary_source_rt2","sp_gbuf_rt2")}
@compute @workgroup_size(32)
fn screen_probe_trace_active(@builtin(workgroup_id) wg:vec3u,@builtin(local_invocation_index) lidIn:u32){
  let ix=wg.x*4u+(lidIn>>3u);let k=lidIn&7u;if ix>=active_args[0]{return;}let activeEntry=active_probes[ix];let pc=activeEntry.x;if ((pc>>24u)&(1u<<k))==0u{return;}
  let xy=vec2u(pc&4095u,(pc>>12u)&4095u);let pi=xy.y*sp_params.dims.z+xy.x;
  let slot=anchor_map[sp_tile_at(sp_count(sp_params),pi)];if slot>=sp_count(sp_params){return;}
  let fact=ray_facts[pi*8u+k];let lid=fact.key.y;if lid>=64u{return;}
  let idx=slot*64u+lid;let sd=sp_sample_local_direction(lid,vec2u(slot&65535u,slot>>16u),sp_params.flags.x);
  let norm8=deferred_pack_oct8(deferred_oct_decode(unpack2x16snorm(fact.key.z)));
  let status=fact.key.x;var obs=ScreenProbeSample(0u,0u,pack2x16snorm(sp_oct_encode(sd)),fact.position.x,fact.position.y,fact.position.z,(status<<16u)|norm8,fact.data.w,fact.data.z,0xffffffffu,0u,0xffffffffu,sp_params.flags.x,fact.source.x);
  var conf=0.0;var sky=0.0;let nearV=select(1.0,clamp(bitcast<f32>(fact.data.x)/.45,0.0,1.0),status==1u||status==2u||status==5u);
  if status==3u{sky=1.0;conf=1.0;}
  else if status==1u||status==2u||status==5u{
    let n=deferred_oct_decode(unpack2x16snorm(fact.key.z));let pos=sp_sample_pos(obs);
    var source=vec4f(0.0);var diffuse=vec3f(0.0);var rawDiffuse=fact.source.z;
    if obs.identity>0u&&obs.identity!=0xffffffffu{
      let clip=sp_camera.view_projection_matrix*vec4f(pos,1.0);
      if clip.w>0.0{
        let uv=clip.xy/clip.w*vec2f(.5,-.5)+.5;
        if all(uv>=vec2f(0.0))&&all(uv<vec2f(1.0))&&all(textureDimensions(primary_source_identity)==sp_params.dims.xy){
          let px=vec2i(uv*vec2f(sp_params.dims.xy));let z=textureLoad(sp_depth,px,0);
          if z>0.0&&textureLoad(primary_source_identity,px,0).x==obs.identity{
            let p=gi_screen_unproject((vec2f(px)+.5)/vec2f(sp_params.dims.xy),z,sp_camera.view_projection_matrix_inverse);
            if length(p-pos)<max(.001,length(pos-sp_params.cameraWorld.xyz)*.0015){source=primary_source_at_pixel(px,p,n,sp_camera.view_projection_matrix_inverse,sp_params.dims.xy,u32(sp_params.exposureCtrl.z));let rt0=textureLoad(primary_source_rt0,px,0);diffuse=rt0.rgb*rt0.rgb;}
          }
        }
      }
      var a=0xffffffffu;
      if fact.source.x!=0xffffffffu&&status!=5u{
        if source.a!=0.0{rawDiffuse=pack4x8unorm(vec4f(diffuse,1.0));}
        a=wrf_source_request(pos,n,obs.identity,fact.source.x,bitcast<vec2f>(fact.bary.xy),fact.source.y,rawDiffuse,obs.emission,fact.source.w,fact.key.w,fact.bary.z,fact.bary.w);
      }
      else{a=wrf_find_source_anchor(pos,n,obs.identity);}
      if a!=0xffffffffu{obs.source=a;obs.generation=wrf_source_generation_at(a);}
    }
    // The actual camera-visible material is retained as a scene-linear sample.
    // The direct RGB is only an immediate current observation, not a stale world source.
    if source.a!=0.0{obs.color=sp_pack_rgb9e5(source.rgb);obs.material=sp_pack_rgb9e5(diffuse);conf=.125;}
  }
  obs.packedAux=pack4x8unorm(vec4f(sky,nearV,conf,1.0-conf));out_oct_buf[idx]=obs;
}
`;}

export function screenProbeProjectShWgsl(
  mode: "atlas" | "phys-fallback" | boolean,
  useSubgroups = false,
  fused = true
): string {
  const redSlots = useSubgroups ? 8 : 32;
  const envWgsl =
    mode === "atlas"
      ? giWorldEnvironmentAtlasWgsl(1)
      : giWorldEnvironmentWgsl(mode === true || mode === "phys-fallback").replaceAll("@group(2)", "@group(1)");
  return /* wgsl */ `${useSubgroups ? "enable subgroups;\n" : ""}
${SCREEN_PROBE_COMMON_WGSL}
${envWgsl}

@group(0) @binding(0) var<uniform> sp_params: ScreenProbeParams;
@group(0) @binding(1) var<storage, read> sp_probes: array<ScreenProbeGeometry>;
@group(0) @binding(2) var<storage, read> cur_oct_buf: array<ScreenProbeSample>;
@group(0) @binding(8) var<storage,read> anchor_map:array<u32>;
@group(2) @binding(0) var<storage,read> wrf_surface:array<u32>;
${WRF_COMMON_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${wrfSourceReadWgsl("wrf_surface")}
@group(0) @binding(3) var out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(4) var out_sh1: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(5) var out_oct_filtered: texture_storage_2d<rgba16float, write>;${
    fused
      ? ""
      : `
@group(0) @binding(6) var<storage, read_write> out_env_sh0_buf: array<vec4u>;
@group(0) @binding(7) var<storage, read_write> out_env_sh1_buf: array<vec4u>;`
  }

// Reused across SH reduction (fused production runs ONE reduction & 2 barriers total!).
var<workgroup> wg_red0: array<vec4f, ${redSlots}>;
var<workgroup> wg_red1: array<vec4f, ${redSlots}>;
var<workgroup> wg_red2: array<vec4f, ${redSlots}>;
var<workgroup> wg_red3: array<vec4f, ${redSlots}>;
var<workgroup> wg_probe_pos: vec3f;
var<workgroup> wg_probe_t: vec3f;
var<workgroup> wg_probe_b: vec3f;
var<workgroup> wg_probe_n: vec3f;
var<workgroup> wg_probe_valid: u32;
var<workgroup> wg_stratum_count:array<atomic<u32>,8>;var<workgroup> wg_confidence_sum:atomic<u32>;${fused ? "" : "\nvar<workgroup> wg_any_sky: atomic<u32>;"}

@compute @workgroup_size(8, 8, 1)
fn screen_probe_project_sh(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u${useSubgroups ? ",\n  @builtin(subgroup_invocation_id) sgLane: u32,\n  @builtin(subgroup_size) sgSize: u32" : ""}
) {
  let probeDims = sp_params.dims.zw;
  let inBounds = all(wgId.xy < probeDims);
  let probeCoord = vec2i(wgId.xy);
  let lid = localId.y * 8u + localId.x;
  let probeIdx = select(0u, wgId.y * probeDims.x + wgId.x, inBounds);
  let anchorSlot=anchor_map[sp_tile_at(sp_count(sp_params),probeIdx)];
  let octOutCoord = probeCoord * ${SCREEN_PROBE_OCT_SIZE} + vec2i(localId.xy);

  if(lid<8u){atomicStore(&wg_stratum_count[lid],0u);}
  if lid==0u{atomicStore(&wg_confidence_sum,0u);}
  if (lid == 0u) {
    let cGeom = sp_probes[probeIdx];
    let pValid = inBounds && anchorSlot<sp_count(sp_params) && cGeom.normalValid.w > 0.5;
    wg_probe_valid = select(0u, 1u, pValid);${fused ? "" : "\n    atomicStore(&wg_any_sky, 0u);"}
    if (pValid) {
      let basis = sp_probe_basis(cGeom.normalValid.xyz);
      wg_probe_pos = cGeom.positionDepth.xyz;
      wg_probe_t = basis[0];
      wg_probe_b = basis[1];
      wg_probe_n = basis[2];
    }
  }
  workgroupBarrier();

  let probeValid = wg_probe_valid != 0u;
  let actualTap=cur_oct_buf[min(anchorSlot,sp_count(sp_params)-1u)*64u+lid];
  if probeValid&&actualTap.color!=SP_OCT_INVALID{atomicAdd(&wg_stratum_count[sp_stratum(lid)],1u);}
  workgroupBarrier();
  let stratumCount=atomicLoad(&wg_stratum_count[sp_stratum(lid)]);
  var octOutVal = vec4f(0.0, 0.0, 0.0, -1.0);
  var dCenter = vec3f(0.0, 1.0, 0.0);
  var diffSky = 0.0;
  var myShR = vec4f(0.0);
  var myShG = vec4f(0.0);
  var myShB = vec4f(0.0);
  var myAux = vec4f(0.0);
  var centerMeta = vec4f(0.0, 1.0, 0.5, 0.5);
  let actualLocalDir=sp_oct_decode(unpack2x16snorm(actualTap.direction));
  let l1=abs(actualLocalDir.x)+abs(actualLocalDir.y)+abs(actualLocalDir.z);
  let dOmega=(l1*l1*l1/32.0)*8.0/max(f32(stratumCount),1.0);

  if (probeValid) {
    let octE = ((vec2f(localId.xy) + vec2f(0.5)) * (1.0 / ${SCREEN_PROBE_OCT_SIZE}.0)) * 2.0 - vec2f(1.0);
    let localDir=actualLocalDir;
    dCenter=normalize(wg_probe_t*localDir.x+wg_probe_b*localDir.y+wg_probe_n*localDir.z);

    // Single coalesced 8-byte read per lane (512-byte contiguous burst per probe workgroup).
    let tapPacked=actualTap;
    if (tapPacked.color != SP_OCT_INVALID) {
      centerMeta = unpack4x8unorm(tapPacked.packedAux);
      let sampleKind=sp_sample_kind(tapPacked);var linearRadiance=sp_unpack_rgb9e5(tapPacked.emission);
      var current=false;
      if sampleKind==3u{linearRadiance=vec3f(0.0);centerMeta.z=1.0;current=true;}
      else if sampleKind==1u||sampleKind==2u||sampleKind==5u{
        // Stable source address: direct reads, no per-frame geometric/normal/texture lookup.
        // Source lifecycle generations prevent an evicted/reborn face from being mistaken for the old source.
        if wrf_source_handle_valid(tapPacked.source,tapPacked.generation){
          let di=wrf_source_incident_direct_at(tapPacked.source);let ii=wrf_source_incident_at(tapPacked.source);
          if tapPacked.frame==sp_params.flags.x&&tapPacked.material!=0xffffffffu{linearRadiance=sp_unpack_rgb9e5(tapPacked.color)+sp_unpack_rgb9e5(tapPacked.material)*ii.rgb;current=true;centerMeta.z=select(.125,.5,ii.a!=0.0);}
          else if tapPacked.material!=0xffffffffu&&di.a!=0.0{
            linearRadiance=sp_unpack_rgb9e5(tapPacked.material)*(di.rgb+ii.rgb)+sp_unpack_rgb9e5(tapPacked.emission);current=true;centerMeta.z=select(.25,.5,ii.a!=0.0);
          }else{let total=wrf_source_surface_at(tapPacked.source);if total.a!=0.0{linearRadiance=total.rgb;current=true;centerMeta.z=.25;}}
          if !current&&tapPacked.frame==sp_params.flags.x&&tapPacked.material!=0xffffffffu{linearRadiance=sp_unpack_rgb9e5(tapPacked.color)+sp_unpack_rgb9e5(tapPacked.material)*ii.rgb;current=true;centerMeta.z=.125;}
        }else if tapPacked.frame==sp_params.flags.x&&tapPacked.material!=0xffffffffu{linearRadiance=sp_unpack_rgb9e5(tapPacked.color);current=true;centerMeta.z=.125;}
      }
      if !current{centerMeta.z=0.0;}else{atomicAdd(&wg_confidence_sum,u32(clamp(centerMeta.z,0.0,1.0)*255.0));}
      let resolved=current;
      let diffRad=clamp(linearRadiance*sp_params.exposureCtrl.x,vec3f(0.0),vec3f(65000.0));
      diffSky = clamp(centerMeta.x, 0.0, 1.0);${
        fused
          ? `
      var totRad = diffRad;
      if (diffSky > 1.0e-4) {
        let myEnvRad = max(gi_environment(wg_probe_pos, dCenter), vec3f(0.0)) * (diffSky * sp_params.exposureCtrl.x);
        totRad = min(diffRad + myEnvRad, vec3f(65000.0));
      }
      octOutVal=select(vec4f(0.0,0.0,0.0,-1.0),vec4f(totRad,diffSky),resolved);
      let myWorldMom = dCenter * dOmega;
      let cosW = max(localDir.z, 0.0) * dOmega;
      myShR = vec4f(totRad.r * dOmega, totRad.r * myWorldMom);
      myShG = vec4f(totRad.g * dOmega, totRad.g * myWorldMom);
      myShB = vec4f(totRad.b * dOmega, totRad.b * myWorldMom);
      myAux=vec4f(diffSky*dOmega,select(0.0,dOmega,resolved),select(0.0,centerMeta.y*cosW,resolved),select(0.0,cosW,resolved));`
          : `
      if (diffSky > 1.0e-4) {
        atomicStore(&wg_any_sky, 1u);
      }
      octOutVal=select(vec4f(0.0,0.0,0.0,-1.0),vec4f(diffRad,diffSky),resolved);
      let myWorldMom = dCenter * dOmega;
      let cosW = max(localDir.z, 0.0) * dOmega;
      myShR = vec4f(diffRad.r * dOmega, diffRad.r * myWorldMom);
      myShG = vec4f(diffRad.g * dOmega, diffRad.g * myWorldMom);
      myShB = vec4f(diffRad.b * dOmega, diffRad.b * myWorldMom);
      myAux=vec4f(diffSky*dOmega,select(0.0,dOmega,resolved),select(0.0,centerMeta.y*cosW,resolved),select(0.0,cosW,resolved));`
      }
    } else {
      octOutVal = vec4f(0.0, 0.0, 0.0, -1.0);
    }
  }

  if (inBounds) {
    textureStore(out_oct_filtered, octOutCoord, octOutVal);
  }

  // Phase 1: Reduce SH-L1 + aux (in fused production mode, this is the ONLY reduction & 2nd/final barrier!).
  var sumShR = vec4f(0.0);
  var sumShG = vec4f(0.0);
  var sumShB = vec4f(0.0);
  var localAux = vec4f(0.0);
${
  useSubgroups
    ? `  let sgIdx = lid / sgSize;
  let numSg = min((64u + sgSize - 1u) / sgSize, ${redSlots}u);
  let sShR = subgroupAdd(myShR);
  let sShG = subgroupAdd(myShG);
  let sShB = subgroupAdd(myShB);
  let sAux = subgroupAdd(myAux);
  if (sgLane == 0u && sgIdx < ${redSlots}u) {
    wg_red0[sgIdx] = sShR;
    wg_red1[sgIdx] = sShG;
    wg_red2[sgIdx] = sShB;
    wg_red3[sgIdx] = sAux;
  }
  workgroupBarrier();
  if (lid == 0u) {
    for (var s = 0u; s < numSg; s++) {
      sumShR += wg_red0[s];
      sumShG += wg_red1[s];
      sumShB += wg_red2[s];
      localAux += wg_red3[s];
    }
  }${
    fused
      ? ""
      : `

  // Phase 2: Sky SH-L1 — workgroup-uniform skip when probe sees zero sky (capture-only split mode).
  var sumEnvR = vec4f(0.0);
  var sumEnvG = vec4f(0.0);
  var sumEnvB = vec4f(0.0);
  if (workgroupUniformLoad(&wg_any_sky) != 0u) {
    workgroupBarrier();
    var myEnvRad = vec3f(0.0);
    if (probeValid && diffSky > 1.0e-4) {
      myEnvRad = max(gi_environment(wg_probe_pos, dCenter), vec3f(0.0)) * (diffSky * sp_params.exposureCtrl.x);
    }
    let mom4 = vec4f(dOmega, dCenter * dOmega);
    let sEnvR = subgroupAdd(myEnvRad.r * mom4);
    let sEnvG = subgroupAdd(myEnvRad.g * mom4);
    let sEnvB = subgroupAdd(myEnvRad.b * mom4);
    if (sgLane == 0u && sgIdx < ${redSlots}u) {
      wg_red0[sgIdx] = sEnvR;
      wg_red1[sgIdx] = sEnvG;
      wg_red2[sgIdx] = sEnvB;
    }
    workgroupBarrier();
    if (lid == 0u) {
      for (var s = 0u; s < numSg; s++) {
        sumEnvR += wg_red0[s];
        sumEnvG += wg_red1[s];
        sumEnvB += wg_red2[s];
      }
    }
  }`
  }

  if (!inBounds || lid != 0u) {
    return;
  }`
    : `  if (lid < 32u) {
    wg_red0[lid] = myShR;
    wg_red1[lid] = myShG;
    wg_red2[lid] = myShB;
    wg_red3[lid] = myAux;
  }
  workgroupBarrier();
  if (lid >= 32u) {
    let dst = lid - 32u;
    wg_red0[dst] += myShR;
    wg_red1[dst] += myShG;
    wg_red2[dst] += myShB;
    wg_red3[dst] += myAux;
  }
  workgroupBarrier();
  for (var stride = 16u; stride > 0u; stride >>= 1u) {
    if (lid < stride) {
      wg_red0[lid] += wg_red0[lid + stride];
      wg_red1[lid] += wg_red1[lid + stride];
      wg_red2[lid] += wg_red2[lid + stride];
      wg_red3[lid] += wg_red3[lid + stride];
    }
    workgroupBarrier();
  }
  if (lid == 0u) {
    sumShR = wg_red0[0];
    sumShG = wg_red1[0];
    sumShB = wg_red2[0];
    localAux = wg_red3[0];
  }${
    fused
      ? `
  if (!inBounds || lid != 0u) {
    return;
  }`
      : `
  workgroupBarrier();

  // Phase 2: Sky SH-L1 reusing wg_red0..2 (capture-only split mode)
  var myEnvRad = vec3f(0.0);
  if (probeValid && diffSky > 1.0e-4) {
    myEnvRad = max(gi_environment(wg_probe_pos, dCenter), vec3f(0.0)) * (diffSky * sp_params.exposureCtrl.x);
  }
  let mom4 = vec4f(dOmega, dCenter * dOmega);
  let myEnvR = myEnvRad.r * mom4;
  let myEnvG = myEnvRad.g * mom4;
  let myEnvB = myEnvRad.b * mom4;
  if (lid < 32u) {
    wg_red0[lid] = myEnvR;
    wg_red1[lid] = myEnvG;
    wg_red2[lid] = myEnvB;
  }
  workgroupBarrier();
  if (lid >= 32u) {
    let dst = lid - 32u;
    wg_red0[dst] += myEnvR;
    wg_red1[dst] += myEnvG;
    wg_red2[dst] += myEnvB;
  }
  workgroupBarrier();
  for (var stride2 = 16u; stride2 > 0u; stride2 >>= 1u) {
    if (lid < stride2) {
      wg_red0[lid] += wg_red0[lid + stride2];
      wg_red1[lid] += wg_red1[lid + stride2];
      wg_red2[lid] += wg_red2[lid + stride2];
    }
    workgroupBarrier();
  }

  if (!inBounds || lid != 0u) {
    return;
  }
  let sumEnvR = wg_red0[0];
  let sumEnvG = wg_red1[0];
  let sumEnvB = wg_red2[0];`
  }`
}
  ${fused ? "" : "let rowStride = sp_params.layoutCtrl.x;\n  let envOutIdx = wgId.y * rowStride + wgId.x;"}
  if (probeValid && localAux.y > 1.0e-4) {
    let inv4Pi = 0.079577471546;
    let invPreExp = 1.0 / max(sp_params.exposureCtrl.x, 1.0e-5);
    let shR = sumShR * (inv4Pi * invPreExp);
    let shG = sumShG * (inv4Pi * invPreExp);
    let shB = sumShB * (inv4Pi * invPreExp);
    // Known sky contribution uses the predetermined probability measure; unresolved
    // samples do not qualify the missing support nor increase sky visibility.
    let skyVis=clamp(localAux.x/6.28318530718,0.0,1.0);
    var observed=0u;for(var k=0u;k<8u;k++){observed+=atomicLoad(&wg_stratum_count[k]);}
    let confidence=clamp(f32(atomicLoad(&wg_confidence_sum))/max(f32(observed)*255.0,1.0),0.0,1.0 )*sqrt(f32(observed)/64.0)*clamp(localAux.y/6.28318530718,0.0,1.0);
    let reactivity = clamp(max(centerMeta.w, select(0.0, 0.35, sp_params.flags.z == 1u)), 0.0, 1.0);
    let rawLocal = sp_pack_sh1(shB, skyVis, confidence, reactivity, confidence);
    textureStore(out_sh0, probeCoord, sp_pack_sh0(shR, shG));
    // Bit 31 of sh1.w marks fused total (local + sky env) SH so forward/transparent shaders never double-count sky.
    textureStore(out_sh1, probeCoord, vec4u(rawLocal.xyz, ${fused ? "rawLocal.w | 0x80000000u" : "rawLocal.w & 0x7fffffffu"}));${
      fused
        ? ""
        : `
    let envR = sumEnvR * inv4Pi;
    let envG = sumEnvG * inv4Pi;
    let envB = sumEnvB * inv4Pi;
    let probeNearVis = select(1.0, clamp(localAux.z / localAux.w, 0.0, 1.0), localAux.w > 1.0e-4);
    if (envOutIdx < arrayLength(&out_env_sh0_buf)) {
      // Every valid probe has immediate Frame-0 directional sky visibility -> envConfidence = 1.0.
      let rawEnv = sp_pack_sh1(envB,skyVis,confidence,probeNearVis,confidence);
      out_env_sh0_buf[envOutIdx] = sp_pack_sh0(envR, envG);
      out_env_sh1_buf[envOutIdx] = vec4u(rawEnv.xyz, rawEnv.w | 0x80000000u);
    }`
    }
  } else {
    textureStore(out_sh0, probeCoord, vec4u(0u));
    textureStore(out_sh1, probeCoord, vec4u(0u));${
      fused
        ? ""
        : `
    if (envOutIdx < arrayLength(&out_env_sh0_buf)) {
      out_env_sh0_buf[envOutIdx] = vec4u(0u);
      out_env_sh1_buf[envOutIdx] = vec4u(0u);
    }`
    }
  }
}
`;
}

/** Pass 4: Coplanar bilateral probe-space À-Trous SH-L1 wavelet filter. */
export function screenProbeAtrousShWgsl(fused = true): string {
  return /* wgsl */ `
${SCREEN_PROBE_COMMON_WGSL}

@group(0) @binding(0) var<uniform> sp_params: ScreenProbeParams;
@group(0) @binding(1) var<storage, read> sp_probes: array<ScreenProbeGeometry>;
@group(0) @binding(2) var in_sh0: texture_2d<u32>;
@group(0) @binding(3) var in_sh1: texture_2d<u32>;
@group(0) @binding(4) var out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(5) var out_sh1: texture_storage_2d<rgba32uint, write>;${
    fused
      ? `
@group(0) @binding(6) var<uniform> atrous_ctrl: vec4u;`
      : `
@group(0) @binding(6) var<storage, read> in_env_sh0_buf: array<vec4u>;
@group(0) @binding(7) var<storage, read> in_env_sh1_buf: array<vec4u>;
@group(0) @binding(8) var<storage, read_write> out_env_sh0_buf: array<vec4u>;
@group(0) @binding(9) var<storage, read_write> out_env_sh1_buf: array<vec4u>;
@group(0) @binding(10) var<uniform> atrous_ctrl: vec4u;`
  }

@compute @workgroup_size(8, 8, 1)
fn screen_probe_atrous_sh(@builtin(global_invocation_id) gid: vec3u) {
  let probeDims = sp_params.dims.zw;
  if (any(gid.xy >= probeDims)) {
    return;
  }
  let p = vec2i(gid.xy);${fused ? "" : "\n  let rowStride = sp_params.layoutCtrl.x;\n  let envIdx = gid.y * rowStride + gid.x;"}
  let cSh1 = textureLoad(in_sh1, p, 0);
  let cGeom = sp_probes[gid.y * probeDims.x + gid.x];
  if (cGeom.normalValid.w <= 0.5 || (cSh1.w == 0u && all(cSh1.xyz == vec3u(0u)))) {
    textureStore(out_sh0, p, vec4u(0u));
    textureStore(out_sh1, p, vec4u(0u));${
      fused
        ? ""
        : `
    if (envIdx < arrayLength(&out_env_sh0_buf)) {
      out_env_sh0_buf[envIdx] = vec4u(0u);
      out_env_sh1_buf[envIdx] = vec4u(0u);
    }`
    }
    return;
  }

  let cPos = cGeom.positionDepth.xyz;
  let cDepth = max(cGeom.positionDepth.w, 0.1);
  let cN = cGeom.normalValid.xyz;
  let stepI = i32(max(atrous_ctrl.x, 1u));
  let stepF = f32(stepI);
  let maxPlane = max(0.032, cDepth * 0.024);
  let maxWorldDist = max(0.35, cDepth * 0.065 * stepF);
  let maxWorldDist2 = maxWorldDist * maxWorldDist;

  let cSc = unpack2x16float(cSh1.z);
  let cRh = unpack2x16float(cSh1.w & 0x7fffffffu);${
    fused
      ? ""
      : `
  let hasEnv = envIdx < arrayLength(&in_env_sh0_buf) && envIdx < arrayLength(&out_env_sh0_buf);
  var cEnvNearVis = 1.0;
  var cEnvConf = 1.0;
  var cEnvHist = 1.0;
  if (hasEnv) {
    let ce1 = in_env_sh1_buf[envIdx];
    cEnvConf = unpack2x16float(ce1.z).y;
    let cerh = unpack2x16float(ce1.w & 0x7fffffffu);
    cEnvNearVis = cerh.x;
    cEnvHist = cerh.y;
  }`
  }

  var accR = vec4f(0.0);
  var accG = vec4f(0.0);
  var accB = vec4f(0.0);
  var accSky = 0.0;${
    fused
      ? ""
      : `
  var accEnvR = vec4f(0.0);
  var accEnvG = vec4f(0.0);
  var accEnvB = vec4f(0.0);
  var accEnvSky = 0.0;`
  }
  var wSum = 0.0;

  let probeDimsI = vec2i(probeDims);
  for (var dy = -1; dy <= 1; dy++) {
    let ky = select(0.25, 0.50, dy == 0);
    for (var dx = -1; dx <= 1; dx++) {
      let q = p + vec2i(dx, dy) * stepI;
      if (any(q < vec2i(0)) || any(q >= probeDimsI)) {
        continue;
      }
      let qSh1 = textureLoad(in_sh1, q, 0);
      if (qSh1.w == 0u && all(qSh1.xyz == vec3u(0u))) {
        continue;
      }
      let qGeom = sp_probes[u32(q.y) * probeDims.x + u32(q.x)];
      if (qGeom.normalValid.w <= 0.5) {
        continue;
      }
      let kx = select(0.25, 0.50, dx == 0);
      var w = kx * ky;
      if (dx != 0 || dy != 0) {
        let qN = qGeom.normalValid.xyz;
        let nDot = dot(qN, cN);
        if (nDot < 0.78) {
          continue;
        }
        let dp = qGeom.positionDepth.xyz - cPos;
        let dist2 = dot(dp, dp);
        if (dist2 > maxWorldDist2) {
          continue;
        }
        let planeDist = max(abs(dot(dp, cN)), abs(dot(dp, qN)));
        if (planeDist > maxPlane) {
          continue;
        }
        let nTerm = saturate((nDot - 0.78) * (1.0 / 0.22));
        w *= (nTerm * nTerm) * exp(-3.0 * (planeDist / maxPlane));
      }
      if (w <= 1.0e-5) {
        continue;
      }
      let qSh0 = textureLoad(in_sh0, q, 0);
      accR += vec4f(unpack2x16float(qSh0.x), unpack2x16float(qSh0.y)) * w;
      accG += vec4f(unpack2x16float(qSh0.z), unpack2x16float(qSh0.w)) * w;
      accB += vec4f(unpack2x16float(qSh1.x), unpack2x16float(qSh1.y)) * w;
      accSky += unpack2x16float(qSh1.z).x * w;${
        fused
          ? ""
          : `
      if (hasEnv) {
        let qEnvIdx = u32(q.y) * rowStride + u32(q.x);
        let qe0 = in_env_sh0_buf[qEnvIdx];
        let qe1 = in_env_sh1_buf[qEnvIdx];
        accEnvR += vec4f(unpack2x16float(qe0.x), unpack2x16float(qe0.y)) * w;
        accEnvG += vec4f(unpack2x16float(qe0.z), unpack2x16float(qe0.w)) * w;
        accEnvB += vec4f(unpack2x16float(qe1.x), unpack2x16float(qe1.y)) * w;
        accEnvSky += unpack2x16float(qe1.z).x * w;
      }`
      }
      wSum += w;
    }
  }

  let invW = 1.0 / max(wSum, 1.0e-5);
  let outLocal = sp_pack_sh1(accB * invW, accSky * invW, cSc.y, cRh.x, cRh.y);
  textureStore(out_sh0, p, sp_pack_sh0(accR * invW, accG * invW));
  textureStore(out_sh1, p, vec4u(outLocal.xyz, ${fused ? "outLocal.w | 0x80000000u" : "outLocal.w & 0x7fffffffu"}));${
    fused
      ? ""
      : `
  if (hasEnv) {
    let outEnv = sp_pack_sh1(accEnvB * invW, accEnvSky * invW, cEnvConf, cEnvNearVis, cEnvHist);
    out_env_sh0_buf[envIdx] = sp_pack_sh0(accEnvR * invW, accEnvG * invW);
    out_env_sh1_buf[envIdx] = vec4u(outEnv.xyz, outEnv.w | 0x80000000u);
  }`
  }
}
`;
}

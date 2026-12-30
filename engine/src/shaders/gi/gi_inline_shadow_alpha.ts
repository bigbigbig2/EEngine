import { GI_CORE8_ALPHA_FLAGS } from "./gi_core8_alpha.js";
import { GI_CWBVH8_WORKGROUP } from "./gi_cwbvh8.js";
import { GI_SCENE_MATERIAL_WORKGROUP } from "./gi_scene_material.js";

/** One admitted sparse lane: 48 B Core8 ray + 16 B proved RGB/nearest distance.
 * The shared buffer stores all rays contiguously followed by the fallback values.
 * The 32-bit destination ID travels in ray.rules.w; Core8 owns all other fields. */
export const GI_INLINE_SHADOW_ALPHA_REQUEST_BYTES = 64;
export const GI_INLINE_SHADOW_ALPHA_ARGS_BYTES = 48;

/** Both production producers and resolve kernels use the same signed-distance
 * qualifier. Structural invalidity is not an alpha candidate and cannot be
 * cleared by an unrelated exact alpha miss. */
export const GI_INLINE_SHADOW_ALPHA_RESULT_WGSL = /* wgsl */ `
fn shi_alpha_pending(value: vec4f) -> bool {
  return value.w <= -2.0;
}
fn shi_alpha_merge(provisional: vec4f, compact: vec4u) -> vec4f {
  if !shi_alpha_pending(provisional) { return provisional; }
  let knownDist = -provisional.w - 2.0;
  if compact.y == 0xfffffffeu { return vec4f(0.0, 0.0, 0.0, -1.0); }
  if compact.y == 0xffffffffu { return vec4f(provisional.rgb, knownDist); }
  let t = bitcast<f32>(compact.x);
  if !(t >= 0.0 && t <= 3.402823466e38) { return vec4f(0.0, 0.0, 0.0, -1.0); }
  return vec4f(0.0, 0.0, 0.0, min(knownDist, t));
}
`;

/** Append ONLY a native-alpha pending ray from an admitted domain. The caller
 * retaining the destination's pending marker is mandatory when admission fails.
 * Args contain real candidate and overflow counts; never issue invalid dispatch.
 * Exact point coverage uses the negative point marker; Native recovers its real barycentrics,
 * UV transforms, sampler, cutoff, and any resident query texture information. */
export function giInlineShadowAlphaAppendWgsl(group: number, requestsBinding: number, argsBinding: number,includeTransparent=false): string {
  return /* wgsl */ `
${GI_INLINE_SHADOW_ALPHA_RESULT_WGSL}
@group(${group}) @binding(${requestsBinding}) var<storage, read_write> shi_alpha_requests: array<vec4u>;
@group(${group}) @binding(${argsBinding}) var<storage, read_write> shi_alpha_args: array<atomic<u32>>;
fn shi_alpha_store(slot:u32, value:vec4f, origin:vec3f, direction:vec3f, near:f32, far:f32,
  mask:u32, anyHit:bool, castsShadow:bool, destination:u32) {
  let capacity=arrayLength(&shi_alpha_requests)/4u;
  let flags=select(${GI_CORE8_ALPHA_FLAGS.skipQualified}u,(mask & ${includeTransparent?7:3}u) | select(0u,${GI_CORE8_ALPHA_FLAGS.requireCastsShadow}u,castsShadow) |
    select(0u,${GI_CORE8_ALPHA_FLAGS.anyHit}u,anyHit),shi_alpha_pending(value));
  shi_alpha_requests[slot*3u]=bitcast<vec4u>(vec4f(origin,near));
  shi_alpha_requests[slot*3u+1u]=bitcast<vec4u>(vec4f(direction,far));
  // Actual shadow coverage is a point integral. A zero cone would silently
  // select the ordinary minimum finite footprint and skip exact mip0 admission.
  // Geometry/closest replay explicitly replaces this field with its own cone.
  shi_alpha_requests[slot*3u+2u]=vec4u(flags,0xffffffffu,bitcast<u32>(-1.0),destination);
  shi_alpha_requests[capacity*3u+slot]=bitcast<vec4u>(value);
}
fn shi_alpha_admit_end(end:u32) {
  atomicMax(&shi_alpha_args[0u],(end+${GI_CWBVH8_WORKGROUP-1}u)/${GI_CWBVH8_WORKGROUP}u);
  atomicMax(&shi_alpha_args[3u],end);
  atomicMax(&shi_alpha_args[4u],(end+${GI_SCENE_MATERIAL_WORKGROUP-1}u)/${GI_SCENE_MATERIAL_WORKGROUP}u);
}
fn shi_append_alpha(value: vec4f, origin: vec3f, direction: vec3f, near: f32, far: f32,
  mask: u32, anyHit: bool, destination: u32) -> bool {
  if !shi_alpha_pending(value) { return false; }
  let capacity = arrayLength(&shi_alpha_requests) / 4u;
  let slot = atomicAdd(&shi_alpha_args[8u], 1u);
  if slot >= capacity {
    atomicAdd(&shi_alpha_args[9u], 1u);
    return false;
  }
  shi_alpha_store(slot,value,origin,direction,near,far,mask,anyHit,true,destination);
  shi_alpha_admit_end(slot+1u);
  return true;
}
// Two independently qualified components of one froxel retain their pair ID, so
// resolve can combine sun/sky without another full-volume intermediate. Only
// the genuinely pending components have a nonzero Core8 query mask.
fn shi_append_alpha_pair_intervals(sun:vec4f,sky:vec4f,origin:vec3f,sunDir:vec3f,skyDir:vec3f,
  sunMask:u32,skyMask:u32,sunNearFar:vec2f,skyNearFar:vec2f,destination:u32)->bool {
  if !shi_alpha_pending(sun) && !shi_alpha_pending(sky) {return false;}
  let capacity=arrayLength(&shi_alpha_requests)/4u;
  let slot=atomicAdd(&shi_alpha_args[8u],2u);
  if slot+1u>=capacity {atomicAdd(&shi_alpha_args[9u],2u);return false;}
  shi_alpha_store(slot,sun,origin,sunDir,sunNearFar.x,sunNearFar.y,sunMask,true,true,destination);
  shi_alpha_store(slot+1u,sky,origin,skyDir,skyNearFar.x,skyNearFar.y,skyMask,true,true,destination);
  shi_alpha_admit_end(slot+2u);
  return true;
}
fn shi_append_alpha_pair(sun:vec4f,sky:vec4f,origin:vec3f,sunDir:vec3f,skyDir:vec3f,sunMask:u32,skyMask:u32,destination:u32)->bool {
 return shi_append_alpha_pair_intervals(sun,sky,origin,sunDir,skyDir,sunMask,skyMask,vec2f(0.02,48.0),vec2f(0.08,22.0),destination);
}
fn shi_append_geometry_exact(origin:vec3f,direction:vec3f,near:f32,far:f32,mask:u32,coneSlope:f32,destination:u32)->bool {
 let capacity=arrayLength(&shi_alpha_requests)/4u;let slot=atomicAdd(&shi_alpha_args[8u],1u);
 if slot>=capacity {atomicAdd(&shi_alpha_args[9u],1u);return false;}
 shi_alpha_store(slot,vec4f(1.0,1.0,1.0,-2.0),origin,direction,near,far,mask,false,false,destination);
 shi_alpha_requests[slot*3u+2u].z=bitcast<u32>(coneSlope);
 shi_alpha_requests[slot*3u+2u].x|=${GI_CORE8_ALPHA_FLAGS.retainGeometry}u;
 shi_alpha_admit_end(slot+1u);return true;
}
`;
}

/** Compact resolve uses first-dispatch's actual count; its caller owns the
 * destination type so Sun raw history, MegaLights reservoirs, and other consumers
 * need no second full-screen visibility buffer. */
export function giInlineShadowAlphaReadWgsl(group: number, requestsBinding: number, stateBinding: number, argsBinding: number): string {
  return /* wgsl */ `
${GI_INLINE_SHADOW_ALPHA_RESULT_WGSL}
@group(${group}) @binding(${requestsBinding}) var<storage, read> shi_alpha_requests: array<vec4u>;
@group(${group}) @binding(${stateBinding}) var<storage, read> shi_alpha_state: array<vec4u>;
@group(${group}) @binding(${argsBinding}) var<uniform> shi_alpha_count: vec4u;
fn shi_alpha_resolve_id(slot: u32) -> u32 {
  return shi_alpha_requests[slot * 3u + 2u].w;
}
fn shi_alpha_resolve_value(slot: u32) -> vec4f {
  let capacity = arrayLength(&shi_alpha_requests) / 4u;
  let v = bitcast<vec4f>(shi_alpha_requests[capacity * 3u + slot]);
  return shi_alpha_merge(v, shi_alpha_state[slot * 2u + 1u]);
}
`;
}

export const GI_INLINE_SHADOW_ALPHA_RESET_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> args: array<u32>;
@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x != 0u) { return; }
  args[0u] = 0u; args[1u] = 1u; args[2u] = 1u; args[3u] = 0u;
  args[4u] = 0u; args[5u] = 1u; args[6u] = 1u; args[7u] = 0u;
  args[8u] = 0u; args[9u] = 0u; args[10u] = 0u; args[11u] = 0u;
}
`;

/** Count-bound partitioning of an existing request domain. Unit width is the
 * consumer's actual workgroup coverage (1 tile, 32 compact rays, etc); capacity
 * is chosen so every unit can emit its maximum number of exact requests. */
export function giInlineShadowAlphaPartitionWgsl(strideWords: number): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage,read> counts:array<u32>;
@group(0) @binding(1) var<storage,read_write> commands:array<u32>;
@group(0) @binding(2) var<uniform> cfg:vec4u; // domain, chunk capacity, unit width, count index
@group(0) @binding(3) var<uniform> sizing:vec4u; // max dispatch dim, chunk count, 0, 0
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg:vec3u,@builtin(num_workgroups) ext:vec3u,@builtin(local_invocation_index) lid:u32) {
  let i=(wg.x+ext.x*(wg.y+ext.y*wg.z))*64u+lid;
  if(i>=sizing.y){return;}
  var total=cfg.x;
  if(cfg.w!=0xffffffffu) { total=counts[cfg.w]; }
  let first=i*cfg.y;
  var n=0u;
  if total<=cfg.x && total>first {n=min(cfg.y,total-first);}
  let groups=(n+cfg.z-1u)/cfg.z;
  let x=min(groups,sizing.x);
  let rows=(groups+max(x,1u)-1u)/max(x,1u);
  let y=max(1u,min(rows,sizing.x));
  let z=max(1u,(rows+y-1u)/y);
  let dst=i*${strideWords}u;
  commands[dst]=x;commands[dst+1u]=y;commands[dst+2u]=z;commands[dst+3u]=first;
  ${strideWords >= 8 ? "commands[dst+4u]=select(0u,1u,groups>0u);commands[dst+5u]=1u;commands[dst+6u]=1u;commands[dst+7u]=0u;" : ""}
}
`;
}

/** A compact per-request replay journal. Only unqualified paths enter it. The original
 * consumer keeps control of its geometric path and transport; each actual Native Alpha
 * result is remembered by query phase, so a replay cannot again sample a completed hit.
 * The shared journal is partitioned to the same admitted lanes as Core8 and is never
 * a screen/cache sized allocation. A resolved or invalid lane is disabled before reuse. */
/** Reset the next-round high water after publishing exact indirect extent.
 * A completed sparse phase schedules zero subsequent traversal/material lanes. */
export const GI_INLINE_ALPHA_REPLAY_ADVANCE_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage,read_write> args:array<u32>;
@group(0) @binding(1) var<storage,read_write> next:array<u32>;
@compute @workgroup_size(1)
fn main(){
  let high=next[0];let count=next[1];
  args[0]=(high+63u)/64u;args[3]=high;
  args[4]=(high+31u)/32u;
  args[10]=count;args[11]=high;
  next[0]=0u;next[1]=0u;
}
`;

export function giInlineShadowAlphaReplayWgsl(resume:boolean, steps:number, partitioned=true):string {
  const stride=steps+1;
  return /* wgsl */ `
@group(2) @binding(0) var<storage,read_write> replay_requests:array<vec4u>;
${resume?`@group(2) @binding(1) var<uniform> replay_count:vec4u;
@group(2) @binding(2) var<storage,read> replay_exact:array<vec4u>;
@group(2) @binding(5) var<storage,read_write> replay_next:array<atomic<u32>>;`:
`@group(2) @binding(1) var<storage,read_write> replay_args:array<atomic<u32>>;`}
@group(2) @binding(3) var<storage,read_write> replay_journal:array<vec4u>;
${!resume&&partitioned?'@group(2) @binding(4) var<uniform> replay_partition:vec4u;':''}
const REPLAY_STRIDE=${stride}u;
const REPLAY_INVALID=0xffffffffu;
struct QualifiedReplayHit {hit:GiCwbvh8RefractHit,waiting:bool,}
fn replay_begin(lane:u32)->u32 {
  ${resume?`if lane>=replay_count.w || lane>=arrayLength(&replay_journal)/REPLAY_STRIDE {return REPLAY_INVALID;}
  let b=lane*REPLAY_STRIDE;var m=replay_journal[b];
  if m.w!=1u || m.z>=${steps}u {return REPLAY_INVALID;}
  replay_journal[b+1u+m.z]=replay_exact[lane*2u+1u];
  m.y|=1u<<m.z;m.w=0u;replay_journal[b]=m;
  return m.x;`: `return lane${partitioned?'+replay_partition.w':''};`}
}
fn replay_end(lane:u32) {
  ${resume?`replay_requests[lane*3u+2u].x=${GI_CORE8_ALPHA_FLAGS.skipQualified}u;replay_journal[lane*REPLAY_STRIDE].w=0u;`:''}
}
fn replay_query(lane:u32,item:u32,phase:u32,origin:vec3f,direction:vec3f,near:f32,far:f32,
  mask:u32,anyHit:bool,castsShadow:bool,coneSlope:f32,lid:u32)->QualifiedReplayHit {
  ${resume?`let b=lane*REPLAY_STRIDE;
  if (replay_journal[b].y&(1u<<phase))!=0u {
    return QualifiedReplayHit(rfr_decode_compact_hit(replay_journal[b+1u+phase],direction),false);
  }`:''}
  let result=rfr_trace_with_alpha_candidate(origin,direction,near,far,mask,0xffffffffu,false,anyHit,castsShadow,lid,vec3u(0u));
  let hit=rfr_decode_compact_hit(rfr_pack_compact(result,far),direction);
  if result.status!=RFR_QUERY_ALPHA {return QualifiedReplayHit(hit,false);}
  let capacity=arrayLength(&replay_requests)/4u;
  ${resume?'let slot=lane;':`let slot=atomicAdd(&replay_args[8u],1u);
  if slot>=capacity || slot>=arrayLength(&replay_journal)/REPLAY_STRIDE {
    atomicAdd(&replay_args[9u],1u);return QualifiedReplayHit(hit,false);
  }`}
  let jb=slot*REPLAY_STRIDE;
  ${resume?`replay_journal[jb].z=phase;replay_journal[jb].w=1u;atomicMax(&replay_next[0],slot+1u);atomicAdd(&replay_next[1],1u);`:
  `replay_journal[jb]=vec4u(item,0u,phase,1u);`}
  replay_requests[slot*3u]=bitcast<vec4u>(vec4f(origin,near));
  replay_requests[slot*3u+1u]=bitcast<vec4u>(vec4f(direction,far));
  let flags=(mask&7u)|select(0u,${GI_CORE8_ALPHA_FLAGS.anyHit}u,anyHit)|
    select(0u,${GI_CORE8_ALPHA_FLAGS.requireCastsShadow}u,castsShadow);
  replay_requests[slot*3u+2u]=vec4u(flags,0xffffffffu,bitcast<u32>(coneSlope),item);
  ${!resume?`let end=slot+1u;
  atomicMax(&replay_args[0u],(end+${GI_CWBVH8_WORKGROUP-1}u)/${GI_CWBVH8_WORKGROUP}u);
  atomicMax(&replay_args[3u],end);
  atomicMax(&replay_args[4u],(end+${GI_SCENE_MATERIAL_WORKGROUP-1}u)/${GI_SCENE_MATERIAL_WORKGROUP}u);`:''}
  return QualifiedReplayHit(hit,true);
}
`;
}

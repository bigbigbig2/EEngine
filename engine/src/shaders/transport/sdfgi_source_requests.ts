import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { GI_SECONDARY_MATERIAL_WGSL } from "../gi/gi_secondary_material.js";
import { SDFGI_VOXEL_SOURCE_TYPES_WGSL } from "./sdfgi_voxel_sources.js";

// A bounded physical face-source update, not a query per SDF hit. The owner
// retains the compact source map until geometry changes, resets affected
// radiance before reusing slots, and advances the face-address cursor by the
// number of inspected addresses. Lighting/material changes restart that sweep.
// Unsupported addresses and finite misses remain unknown, not black or sky.
export const SDFGI_SOURCE_REQUEST_CAPACITY = 8192;
export const SDFGI_SOURCE_REQUEST_PARAMS_BYTES = 80;
export const SDFGI_SOURCE_REQUEST_FACT_BYTES = 16;

// Real source provenance and the actual Native closure at the sampled point.
// A lighting-only update can restore this exact shading event without any
// geometry/attribute/material solve. The owner invalidates these records when
// the source geometry/material publication changes (including slot reassignment).
// The dense face-address map only holds u32 (index+1), with compact Native
// records allocated for actual qualified source samples. The owner clears the
// map and allocation counters together on identity-invalidating rebuilds.
// An occupied compact index is never reassigned within that lifetime.
// The actual outgoing direction remains implicit in the original face address.
export const SDFGI_SOURCE_NATIVE_FACE_BYTES = 176;
export const SDFGI_SOURCE_NATIVE_EXT_BYTES = 96;
export const SDFGI_SOURCE_NATIVE_MAP_BYTES_PER_FACE = 4;
export const SDFGI_SOURCE_NATIVE_COUNTER_BYTES = 16;
export const SDFGI_SOURCE_NATIVE_FACE_WGSL = /* wgsl */`
struct SdfgiNativeFace {
  identity:vec4u,
  geometry:vec4u,
  pointState:vec4f,  // xyz world point; w=actual usable Native observation
  surface:vec4f,     // t, actual original barycentrics, authored side
  geometric:vec4f,   // actual facing Ng and original material geometry scale
  material:GiSecondaryMaterial,
}
`;

export const SDFGI_SOURCE_REQUEST_WGSL = /* wgsl */`
${GI_SCENE_RAY_WGSL}${GI_SECONDARY_MATERIAL_WGSL}${SDFGI_VOXEL_SOURCE_TYPES_WGSL}${SDFGI_SOURCE_NATIVE_FACE_WGSL}
const CAP:u32=${SDFGI_SOURCE_REQUEST_CAPACITY}u;
struct SourceRequestParams {
  // x: rolling face-address cursor, y: actual sample sequence,
  // z: addresses to inspect (<= CAP), w: reserved.
  window:vec4u,
  // xyz lower cell-boundary world origin, w actual cell side length.
  cascades:array<vec4f,4>,
}
@group(0) @binding(0) var<uniform> p:SourceRequestParams;
@group(0) @binding(1) var<storage,read> records:array<vec2u>;
@group(0) @binding(2) var<storage,read> counters:array<u32,8>;
@group(0) @binding(3) var<storage,read_write> work:array<atomic<u32>>;
@group(0) @binding(4) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(5) var<storage,read> nativeFaces:array<SdfgiNativeFace>;
@group(0) @binding(6) var<storage,read> faceMap:array<u32>;

fn source_hash(v:u32)->u32 {
  var x=v;
  x=(x^(x>>16u))*0x7feb352du;
  x=(x^(x>>15u))*0x846ca68bu;
  return x^(x>>16u);
}
fn source_rand(v:u32)->f32 {
  // Interior of every projected face, avoiding exact tangent edges.
  return (f32(source_hash(v)&0x7fffffu)+0.5)*0.00000011920928955078125;
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u) {
  let count=min(counters[3],arrayLength(&records));
  let total=6u*count;
  let inspect=min(min(p.window.z,CAP),total);
  if id.x==0u {atomicStore(&work[1],total-inspect);atomicStore(&work[2],total);atomicStore(&work[3],inspect);}
  if id.x>=inspect {return;}
  let address=(p.window.x%total+id.x)%total;
  let slot=address/6u;let face=address%6u;let record=records[slot];
  if (record.y&SDFGI_SOURCE_UNKNOWN)!=0u||(record.y&(1u<<face))==0u||address>=arrayLength(&faceMap){return;}
  let encoded=faceMap[address];
  if encoded!=0u&&encoded-1u<arrayLength(&nativeFaces){
    if nativeFaces[encoded-1u].pointState.w==1.0{return;}
  }
  let level=record.x/SDFGI_SOURCE_CELLS;
  if level>=SDFGI_SOURCE_LEVELS{return;}
  let c=record.x%SDFGI_SOURCE_CELLS;
  let cell=vec3f(f32(c&127u),f32((c>>7u)&127u),f32((c>>14u)&127u));
  let grid=p.cascades[level];
  if !(grid.w>0.0&&grid.w<=1.6){return;}
  let lo=grid.xyz+cell*grid.w;
  let axis=face>>1u;let normal=sdfgi_voxel_source_face_normal(face);
  let a=(axis+1u)%3u;let b=(axis+2u)%3u;
  let seed=source_hash(record.x^source_hash(face+1u)^source_hash(p.window.y));
  var uvw=vec3f(0.5);
  uvw[a]=source_rand(seed);uvw[b]=source_rand(seed^0x9e3779b9u);
  uvw[axis]=select(0.0,1.0,(face&1u)==0u);
  let boundary=lo+uvw*grid.w;
  // Start just outside, but exclude the outside segment. At large coordinates
  // use the actual representable origin displacement rather than a guessed t.
  let eps=max(grid.w*0.0001,abs(boundary[axis])*0.00000024);
  let origin=boundary+normal*eps;
  let near=dot(origin-boundary,normal);
  if !(near>0.0&&near<grid.w){return;}
  let farEdge=lo[axis]+select(grid.w,0.0,(face&1u)==0u);
  let far=(origin[axis]-farEdge)*normal[axis];
  if !(far>near){return;}
  let lane=atomicAdd(&work[0],1u);
  // Each inspected address is unique and <= CAP, so no admission clipping.
  atomicStore(&work[8u+lane],address);
  // Native actual finite-segment closest + attributes. No distant/miss sky.
  // Negative slope is an actual point integration event, not camera footprint.
  rays[lane]=GiSceneRay(vec4f(origin,near),vec4f(-normal,far),vec4u(0u,9u,bitcast<u32>(-1.0),0u));
}
`;

// Use this instead of WORLD_PROBE_SCATTER_WGSL for source-face work. Same
// per-span p/work/li/hits/args bindings, plus local rays and transient actual
// hit identity. No identity or sky is manufactured on a finite miss.
export const SDFGI_SOURCE_ENDPOINT_SCATTER_WGSL = /* wgsl */`
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u; // first,n,result word base,count word
@group(0) @binding(1) var<storage,read_write> work:array<u32>;
@group(0) @binding(2) var<storage,read> li:array<vec4f>;
@group(0) @binding(3) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(4) var<storage,read> args:array<u32>;
@group(0) @binding(5) var<storage,read> localRays:array<GiSceneRay>;
@group(0) @binding(6) var<storage,read_write> facts:array<vec4u>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u) {
  let i=id.x;if i>=min(p.y,args[p.w]){return;}
  let lane=p.x+i;let hit=hits[i];let ray=localRays[i];let v=li[i];
  let actual=hit.identity.x==1u&&(hit.identity.w&${GPU_INSTANCE_FLAGS.Transparent}u)==0u&&hit.surface.x>=ray.originNear.w&&hit.surface.x<=ray.directionFar.w;
  let valid=actual&&(v.w==1.0||v.w==2.0||v.w==3.0)&&all(v.rgb>=vec3f(0.0))&&all(v.rgb<=vec3f(3.402823466e38));
  // Surface terminal has unresolved higher order unless explicitly completed
  // elsewhere; the current endpoint contract cannot certify convergence.
  let result=select(vec4f(0.0),vec4f(v.rgb,2.0),valid);
  facts[lane]=select(vec4u(0xffffffffu),vec4u(hit.identity.y,hit.geometry.xyz),valid);
  let at=p.z+lane*4u;let raw=bitcast<vec4u>(result);
  work[at]=raw.x;work[at+1u]=raw.y;work[at+2u]=raw.z;work[at+3u]=raw.w;
}
`;

// Replace sampled source face observations, including failed attempts. Never
// retain an old answer as current after an unresolved refresh. No accumulator
// or stale-view reuse exists here. The actual finite face sample is a coarse
// directional observation, not exact original-triangle outgoing interpolation.
export const SDFGI_SOURCE_PUBLISH_WGSL = /* wgsl */`
${SDFGI_VOXEL_SOURCE_TYPES_WGSL}
const CAP:u32=${SDFGI_SOURCE_REQUEST_CAPACITY}u;
@group(0) @binding(0) var<storage,read> work:array<u32>;
@group(0) @binding(1) var<storage,read> records:array<vec2u>;
@group(0) @binding(2) var<storage,read> facts:array<vec4u>;
@group(0) @binding(3) var<storage,read_write> sources:array<SdfgiVoxelSource>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u) {
  let lane=id.x;if lane>=min(work[0],CAP){return;}
  let address=work[8u+lane];let slot=address/6u;let face=address%6u;
  if slot>=arrayLength(&records)||slot>=arrayLength(&sources){return;}
  let at=8u+3u*CAP+lane*4u;
  let v=bitcast<vec4f>(vec4u(work[at],work[at+1u],work[at+2u],work[at+3u]));
  let qualified=(records[slot].y&(1u<<face))!=0u&&facts[lane].x!=0xffffffffu&&(v.w==1.0||v.w==2.0);
  sources[slot].faces[face]=select(vec4f(0.0),v,qualified);
}
`;

/** Capture immediately after actual Native hit evaluation. Use existing
 * per-span dispatch count and material plane stride (p.y). The extension
 * buffer is only bound for the actual scene profile requiring it. */
export function sdfgiSourceCaptureWgsl(extended:boolean):string {
  return /* wgsl */`
${GI_SCENE_RAY_WGSL}${GI_SECONDARY_MATERIAL_WGSL}${SDFGI_SOURCE_NATIVE_FACE_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u; // first,n,reserved,count word
@group(0) @binding(1) var<storage,read> work:array<u32>;
@group(0) @binding(2) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(3) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(4) var<storage,read> materials:array<GiSecondaryMaterial>;
@group(0) @binding(5) var<storage,read> args:array<u32>;
@group(0) @binding(6) var<storage,read_write> nativeFaces:array<SdfgiNativeFace>;
${extended?"@group(0) @binding(7) var<storage,read_write> extensions:array<GiSecondaryMaterial>;":""}
@group(0) @binding(8) var<storage,read_write> faceMap:array<u32>;
@group(0) @binding(9) var<storage,read_write> allocation:array<atomic<u32>,4>; // high-water, overflow attempts, reserved
@group(0) @binding(10) var<storage,read_write> freeNative:array<atomic<u32>>; // word0 count, remaining compact 0-based released indices
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if i>=min(p.y,args[p.w]){return;}
  let address=work[8u+p.x+i];if address>=arrayLength(&faceMap){atomicAdd(&allocation[1],1u);return;}
  let hit=hits[i];let ray=rays[i];let m=materials[i];
  var out:SdfgiNativeFace;
  let point=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
  let kind=bitcast<u32>(m.glossy.w);
  let valid=hit.identity.x==1u&&(hit.identity.w&${GPU_INSTANCE_FLAGS.Transparent}u)==0u&&hit.surface.x>=ray.originNear.w&&hit.surface.x<=ray.directionFar.w&&hit.attributes.geometric.w!=0.0&&all(abs(point)<vec3f(1e20))&&(m.energy.w==1.0||m.energy.w==2.0);
  let needsExt=kind==5u||kind==6u;
  let usable=valid&&(!needsExt||${extended?"p.y+i<arrayLength(&materials)":"false"});
  let encoded=faceMap[address];
  if !usable {
    // Invalid refresh must invalidate an already retained source, never leak
    // an earlier valid closure. Retain its address ownership for later retries.
    if encoded!=0u&&encoded-1u<arrayLength(&nativeFaces){nativeFaces[encoded-1u]=out;}
    return;
  }
  let capacity=${extended?"min(arrayLength(&nativeFaces),arrayLength(&extensions))":"arrayLength(&nativeFaces)"};
  var index:u32;
  if encoded==0u {
    // Remap has already published freed entries. No push runs concurrently
    // with this pop. Exactly one invocation per current face address owns it.
    var reused=false;
    loop {
      let count=atomicLoad(&freeNative[0]);if count==0u{break;}
      if count>=arrayLength(&freeNative){atomicAdd(&allocation[1],1u);return;}
      if atomicCompareExchangeWeak(&freeNative[0],count,count-1u).exchanged{
        index=atomicLoad(&freeNative[count]);
        if index>=capacity||index>=atomicLoad(&allocation[0]){atomicAdd(&allocation[1],1u);return;}
        reused=true;break;
      }
    }
    if !reused {
      // Clamp actual allocator high-water so overflow never wraps or aliases.
      loop {
        let prior=atomicLoad(&allocation[0]);
        if prior>=capacity{atomicAdd(&allocation[1],1u);return;}
        if atomicCompareExchangeWeak(&allocation[0],prior,prior+1u).exchanged{index=prior;break;}
      }
    }
    faceMap[address]=index+1u;
  }else{
    index=encoded-1u;
    if index>=capacity{atomicAdd(&allocation[1],1u);return;}
  }
  out=SdfgiNativeFace(hit.identity,hit.geometry,vec4f(point,1.0),hit.surface,hit.attributes.geometric,m);
  ${extended?"if needsExt{extensions[index]=materials[p.y+i];}":""}
  nativeFaces[index]=out;
}
`;
}

// Lighting-only sweep: same exact compact face-address scheduling, but only
// admits currently retained valid source points. A prior miss is not a light
// event and is left unresolved for the geometry/material refresh path.
export const SDFGI_SOURCE_RELIGHT_REQUEST_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${GI_SECONDARY_MATERIAL_WGSL}${SDFGI_VOXEL_SOURCE_TYPES_WGSL}${SDFGI_SOURCE_NATIVE_FACE_WGSL}
const CAP:u32=${SDFGI_SOURCE_REQUEST_CAPACITY}u;
@group(0) @binding(0) var<uniform> window:vec4u;
@group(0) @binding(1) var<storage,read> records:array<vec2u>;
@group(0) @binding(2) var<storage,read> counters:array<u32,8>;
@group(0) @binding(3) var<storage,read_write> work:array<atomic<u32>>;
@group(0) @binding(4) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(5) var<storage,read> nativeFaces:array<SdfgiNativeFace>;
@group(0) @binding(6) var<storage,read> faceMap:array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
  let total=6u*min(counters[3],arrayLength(&records));let inspect=min(min(window.z,CAP),total);
  if id.x==0u{atomicStore(&work[1],total-inspect);atomicStore(&work[2],total);atomicStore(&work[3],inspect);}
  if id.x>=inspect{return;}
  let address=(window.x%total+id.x)%total;let face=address%6u;
  if address>=arrayLength(&faceMap)||(records[address/6u].y&(1u<<face))==0u||(records[address/6u].y&SDFGI_SOURCE_UNKNOWN)!=0u{return;}
  let encoded=faceMap[address];if encoded==0u||encoded-1u>=arrayLength(&nativeFaces){return;}
  let retained=nativeFaces[encoded-1u];if retained.pointState.w!=1.0{return;}
  let lane=atomicAdd(&work[0],1u);atomicStore(&work[8u+lane],address);
  // This is a retained shading event, NOT a traversed ray. t=0 denotes the
  // exact stored source world position; the owner skips all geometric query.
  rays[lane]=GiSceneRay(vec4f(retained.pointState.xyz,0.0),vec4f(-sdfgi_voxel_source_face_normal(face),0.0),vec4u(0u,9u,bitcast<u32>(-1.0),0u));
}
`;

/** Restore only what the shared actual lighting endpoint needs. All original
 * material and geometric information used by that evaluator is retained. The
 * restored record is not a general Native geometry/UV hit for arbitrary consumers. */
export function sdfgiSourceRestoreWgsl(extended:boolean):string {
  return /* wgsl */`
${GI_SCENE_RAY_WGSL}${GI_SECONDARY_MATERIAL_WGSL}${SDFGI_VOXEL_SOURCE_TYPES_WGSL}${SDFGI_SOURCE_NATIVE_FACE_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u; // first,n,reserved,count word
@group(0) @binding(1) var<storage,read> work:array<u32>;
@group(0) @binding(2) var<storage,read_write> hits:array<GiSceneHit>;
@group(0) @binding(3) var<storage,read_write> materials:array<GiSecondaryMaterial>;
@group(0) @binding(4) var<storage,read> args:array<u32>;
@group(0) @binding(5) var<storage,read> nativeFaces:array<SdfgiNativeFace>;
${extended?"@group(0) @binding(6) var<storage,read> extensions:array<GiSecondaryMaterial>;":""}
@group(0) @binding(7) var<storage,read> faceMap:array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if i>=p.y{return;}
  var hit:GiSceneHit;var m:GiSecondaryMaterial;var ext:GiSecondaryMaterial;
  if i<args[p.w]{
    let address=work[8u+p.x+i];
    var encoded=0u;if address<arrayLength(&faceMap){encoded=faceMap[address];}
    if encoded!=0u&&encoded-1u<arrayLength(&nativeFaces){
      let index=encoded-1u;let retained=nativeFaces[index];
      if retained.pointState.w==1.0{
        hit.identity=retained.identity;hit.geometry=retained.geometry;
        hit.surface=vec4f(0.0,retained.surface.yzw);hit.attributes.geometric=retained.geometric;
        let wo=sdfgi_voxel_source_face_normal(address%6u);
        hit.attributes.normal=vec4f(retained.material.normal.xyz,wo.x);hit.attributes.uv1Center=vec4f(0.0,0.0,wo.yz);
        m=retained.material;let kind=bitcast<u32>(m.glossy.w);
        if kind==5u||kind==6u{
          ${extended?`if index<arrayLength(&extensions){ext=extensions[index];}else{hit.identity.x=2u;m.energy.w=0.0;}`:"hit.identity.x=2u;m.energy.w=0.0;"}
        }
      }
    }
  }
  hits[i]=hit;materials[i]=m;
  ${extended?"materials[p.y+i]=ext;":""}
}
`;
}


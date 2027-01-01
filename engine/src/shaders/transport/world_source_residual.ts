import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { GI_SECONDARY_MATERIAL_WGSL } from "../gi/gi_secondary_material.js";
import { DEFERRED_OCT_CODEC_WGSL } from "../deferred_surface_read.js";
import { ENVIRONMENT_BRDF_WGSL } from "../native/native_environment_brdf.js";
import { WORLD_INCIDENT_FIELD_WGSL } from "./world_source_lighting.js";
import { worldSurfaceLookupWgsl } from "./world_surface_atlas.js";
import { WORLD_DISTANCE_HIT_WGSL } from "./world_distance_field.js";

// Necessary precise residual for an actual compact source-field direction.
// This is not a second screen GI path: the 16-way source partition bounds
// the actual admitted domain, and only unresolved angular draws enter it.
export const WORLD_SOURCE_RESIDUAL_COMPACT_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${DEFERRED_OCT_CODEC_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u; // capacity, residualCapacity, span, updatesWordOffset
@group(0) @binding(1) var<storage,read> work:array<u32>;
@group(0) @binding(2) var<storage,read> sourceRays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(4) var<storage,read_write> indices:array<u32>;
@group(0) @binding(5) var<storage,read_write> header:array<atomic<u32>>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=work[0]{return;}let status=bitcast<f32>(work[p.w+lane*4u+3u]);
 // status2 already has real source geometry, Native material and current
 // direct illumination. Higher angular debt is owned by the shared field;
 // do not repeat exact geometry and lighting to obtain the same partial term.
 // status0 or status3 still requires the real precise endpoint/visibility.
 if status==1.0||status==2.0{return;}
 let dst=atomicAdd(&header[0],1u);if dst>=p.y{atomicAdd(&header[1],1u);return;}
 let r=sourceRays[lane];let n=deferred_oct_decode(unpack2x16snorm(r.rules.x));
 let magnitude=max(max(abs(r.originNear.x),abs(r.originNear.y)),abs(r.originNear.z));let bias=max(1e-5,magnitude*4.76837158203125e-7);
 // This residual belongs to a real finite surface patch, not a delta
 // optical point. Preserve its physical world footprint through the exact
 // Native endpoint. The actual attributes/VT resolve the corresponding
 // projected derivatives; requesting arbitrary mip0 for every low-frequency
 // direction both misrepresents its bandwidth and starves real VT residency.
 // Only the existing source-footprint marker is set; closest geometry and
 // Alpha still use the original exact low-four-bit rules.
 let origin=select(r.originNear.xyz+n*bias,r.originNear.xyz,(r.rules.y&0x800u)!=0u);
 rays[dst]=GiSceneRay(vec4f(origin,0.0),vec4f(r.directionFar.xyz,1e20),vec4u(0u,0x8000000bu,r.rules.z,0u));
 indices[dst]=lane;
}
`;
export const WORLD_SOURCE_RESIDUAL_DISPATCH_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u;
@group(0) @binding(1) var<storage,read> header:array<u32>;
@group(0) @binding(2) var<storage,read_write> args:array<vec4u>;
@group(0) @binding(3) var<storage,read_write> rays:array<GiSceneRay>;
@compute @workgroup_size(1)fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=arrayLength(&args)/3u{return;}let start=i*p.z;let resident=min(header[0],p.y);let n=min(p.z,resident-min(start,resident));
 for(var j=n;j<min(((n+63u)/64u)*64u,min(p.z,p.y-min(start,p.y)));j++){rays[start+j]=GiSceneRay(vec4f(0.0,0.0,0.0,1.0),vec4f(0.0,0.0,0.0,-1.0),vec4u(0u));}
 args[i*3u]=vec4u((n+31u)/32u,1u,1u,n);args[i*3u+1u]=vec4u((n+63u)/64u,1u,1u,n);args[i*3u+2u]=vec4u(select(0u,1u,n>0u),1u,1u,n);
}
`;
export const WORLD_SOURCE_RESIDUAL_SCATTER_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${WORLD_DISTANCE_HIT_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u; // first, n, updates word offset, actual indirect count word
@group(0) @binding(1) var<storage,read_write> work:array<u32>;
@group(0) @binding(2) var<storage,read> indices:array<u32>;
@group(0) @binding(3) var<storage,read> li:array<vec4f>;
@group(0) @binding(4) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(5) var<storage,read> args:array<u32>;
@group(0) @binding(6) var<storage,read_write> candidates:array<WorldDistanceHit>;
@group(0) @binding(7) var<storage,read_write> sourceRays:array<GiSceneRay>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=min(p.y,args[p.w]){return;}
 let dst=indices[p.x+i];let v=li[i];
 // A finite reflection reconstructor consumes actual endpoint distance and
 // normal, not the former SDF candidate after a true exact residual.
 let r=sourceRays[dst];let h=hits[i];
 if (r.rules.y&0x800u)!=0u{
  // The precise residual restored the full original physical interval.
  // Retire any stale limited screen/prefix facts before reconstruction.
  sourceRays[dst].directionFar.w=1e20;
  sourceRays[dst].rules.y=(r.rules.y&~0x50000000u)|2u;
  let cap=(arrayLength(&work)-8u)/7u;work[8u+2u*cap+dst]=0u;
  if h.identity.x==1u{let ng=h.attributes.geometric.xyz;candidates[dst]=WorldDistanceHit(vec4f(r.originNear.xyz+r.directionFar.xyz*h.surface.x,h.surface.x),vec4f(select(ng,-ng,dot(ng,r.directionFar.xyz)>0.0),0.0),h.identity);}
  else if h.identity.x==0u{candidates[dst]=WorldDistanceHit(vec4f(0.0,0.0,0.0,1e20),vec4f(0.0),vec4u(0u));}
  else{candidates[dst]=WorldDistanceHit(vec4f(0.0),vec4f(0.0),vec4u(2u,0u,0u,0u));}
 }
 if v.w!=1.0||any(v.rgb<vec3f(0.0))||any(v.rgb>vec3f(3.402823466e38)){return;}
 // Physical escape is complete. An opaque exact one-hop terminal solution
 // may lack higher angular information; it is an explicit represented
 // partial contribution, not a completed indirect source.
 let a=select(2.0,1.0,hits[i].identity.x==0u);
 let at=p.z+dst*4u;let raw=bitcast<vec4u>(vec4f(v.rgb,a));work[at]=raw.x;work[at+1u]=raw.y;work[at+2u]=raw.z;work[at+3u]=raw.w;
}
`;

/** Exact terminals evaluate the actual Native material; only the already
 * produced low-frequency incident angular field is reused. No duplicate
 * direct source lighting or approximate camera RGB is added here. This
 * represents the lower-frequency part of the true terminal response. */
export const WORLD_SOURCE_EXACT_TERMINAL_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${GI_SECONDARY_MATERIAL_WGSL}${WORLD_INCIDENT_FIELD_WGSL}${worldSurfaceLookupWgsl(0,6)}${ENVIRONMENT_BRDF_WGSL}
const RECIPROCAL_PI:f32=0.31830988618379067154;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
@group(0) @binding(0) var<uniform> p:vec4u; // current actual world-use epoch and span capacity
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(3) var<storage,read> materials:array<GiSecondaryMaterial>;
@group(0) @binding(4) var<storage,read> field:array<WorldIncidentField>;
@group(0) @binding(5) var<storage,read_write> li:array<vec4f>;
@group(0) @binding(8) var<storage,read_write> lastUse:array<atomic<u32>>;
@group(0) @binding(9) var dfg:texture_2d<f32>;
@group(0) @binding(10) var dfgSampler:sampler;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 // The actual Native material span is fully cleared before its admitted
 // material production. Rounded unadmitted lanes have energy.w=0 and
 // cannot consume a prior stale hit. Reuse the freed binding for real use.
 let i=id.x;if i>=p.y{return;}let h=hits[i];let r=rays[i];let m=materials[i];
 if h.identity.x!=1u||li[i].w!=1.0||m.energy.w!=1.0||bitcast<u32>(m.glossy.w)!=0u{return;}
 let d=r.directionFar.xyz;let wo=-d;let point=r.originNear.xyz+d*h.surface.x;
 let src=worldSurfacePrimaryLookupNormal(h.identity.y,point,d,select(-h.attributes.geometric.xyz,h.attributes.geometric.xyz,dot(h.attributes.geometric.xyz,-d)>0.0));if src.status!=1u||src.index>=arrayLength(&field){return;}
 if src.index<arrayLength(&lastUse){atomicMax(&lastUse[src.index],p.x);}
 let f=field[src.index];if !world_field_available(f){return;}
 let n=m.normal.xyz;let nv=max(dot(n,wo),0.0);let spec=environment_dfg_multi_scatter_f90(sample_environment_dfg(dfg,dfgSampler,nv,m.normal.w),m.specular.xyz,m.specular.w);
 let diff=world_field_irradiance(f,n)*m.diffuse.xyz*RECIPROCAL_PI*environment_eon_diffuse_ratio(m.diffuse.xyz,nv,m.diffuse.w)*environment_ibl_diffuse_energy(spec);
 let glossy=world_field_specular(f,reflect(d,n),m.normal.w)*spec;
 let result=li[i].rgb+diff+glossy;if all(result>=vec3f(0.0))&&all(result<=vec3f(3.402823466e38)){li[i]=vec4f(result,1.0);}
}
`;

/** Actual unresolved source visibility is a finite connection, not a second
 * closest-surface/material solve. Reuse the same compact arena and existing
 * primary visibility service; no new shadow atlas or persistent state. */
export const WORLD_SOURCE_SHADOW_RESIDUAL_COMPACT_WGSL=/* wgsl */ `
${GI_SCENE_RAY_WGSL}
struct SourceDirect{wi:vec4f,incident:vec4f}
@group(0) @binding(0) var<uniform> p:vec4u;
@group(0) @binding(1) var<storage,read> work:array<u32>;
@group(0) @binding(2) var<storage,read> sourceRays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(4) var<storage,read_write> indices:array<u32>;
@group(0) @binding(5) var<storage,read_write> header:array<atomic<u32>>;
@group(0) @binding(6) var<storage,read> direct:array<SourceDirect>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=work[1]{return;}let i=work[8u+p.x+lane];
 if direct[i].incident.w!=0.0{return;}
 let dst=atomicAdd(&header[0],1u);if dst>=p.y{atomicAdd(&header[1],1u);return;}
 let r=sourceRays[lane];rays[dst]=GiSceneRay(vec4f(r.originNear.xyz,max(r.originNear.w,0.0001)),r.directionFar,vec4u(0u,r.rules.y&15u,bitcast<u32>(-1.0),0u));
 indices[dst]=i;
}
`;
export const WORLD_SOURCE_SHADOW_RESIDUAL_GATHER_WGSL=/* wgsl */ `
struct SourceDirect{wi:vec4f,incident:vec4f}
struct State{base:vec4f,direct:vec4f}
@group(0) @binding(0) var<uniform> p:vec4u; // first, n, actual dispatch count word
@group(0) @binding(1) var<storage,read> indices:array<u32>;
@group(0) @binding(2) var<storage,read> direct:array<SourceDirect>;
@group(0) @binding(3) var<storage,read_write> states:array<State>;
@group(0) @binding(4) var<storage,read> args:array<u32>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=p.y{return;}states[lane]=State(vec4f(0.0),vec4f(0.0));if lane>=args[p.z]{return;}
 let i=indices[p.x+lane];states[lane]=State(vec4f(0.0,0.0,0.0,2.0),vec4f(direct[i].incident.rgb,0.0));
}
`;
export const WORLD_SOURCE_SHADOW_RESIDUAL_SCATTER_WGSL=/* wgsl */ `
struct SourceDirect{wi:vec4f,incident:vec4f}
@group(0) @binding(0) var<uniform> p:vec4u;
@group(0) @binding(1) var<storage,read> indices:array<u32>;
@group(0) @binding(2) var<storage,read_write> direct:array<SourceDirect>;
@group(0) @binding(3) var<storage,read> li:array<vec4f>;
@group(0) @binding(4) var<storage,read> args:array<u32>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=min(p.y,args[p.z]){return;}let v=li[lane];
 if v.w==1.0&&all(v.rgb>=vec3f(0.0))&&all(v.rgb<=vec3f(3.402823466e38)){direct[indices[p.x+lane]].incident=v;}
}
`;

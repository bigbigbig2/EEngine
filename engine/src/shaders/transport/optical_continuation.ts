import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { DEFERRED_RECONSTRUCT_POSITION_WGSL } from "../deferred_surface_read.js";
import { GI_DIELECTRIC_DELTA_WGSL,GI_DIELECTRIC_TRANSPORT_WGSL } from "../gi/gi_dielectric_transport.js";
import { LIGHTING_BRDF_TYPES_WGSL,OPENPBR_CLOSURE_MATH_WGSL } from "../lighting_brdf.js";
import { INCIDENT_BRDF_CONSTANTS_WGSL } from "./incident_source_math.js";
import { GI_SECONDARY_MEDIUM_BYTES, GI_SECONDARY_MEDIUM_WGSL } from "../gi/gi_secondary_medium.js";
import { EXACT_OPTICAL_SECONDARY_WGSL, EXACT_OPTICAL_GLASS_EVENTS_WGSL } from "./exact_optical_events.js";
import { WORLD_OPTICAL_VOLUME_WGSL } from "./world_optical_volume.js";

/** Same physical thin lobe sampler and true source spawn for camera and
 * ordinary angular roots. The caller determines whether an actual diffuse
 * estimate was already produced by the shared field. */
export const THIN_OPTICAL_EVENT_WGSL=/* wgsl */`
fn eo_thin_event(ray:GiSceneRay,hit:GiSceneHit,base:GiSecondaryMaterial,tail:GiSecondaryMaterial,
    etaI:f32,seed:u32,diffuseEstimated:bool,far:f32)->ExactOpticalEvent{
 if tail.normal.z!=1.0||tail.normal.y!=0.0||!gi_hit_ray_context_valid(hit)||
    !(hit.surface.x>=ray.originNear.w&&hit.surface.x<=ray.directionFar.w)||!eo_unit(ray.directionFar.xyz){
  return eo_glass_unknown();
 }
 let point=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
 let wo=-ray.directionFar.xyz;var gn=hit.attributes.geometric.xyz;
 if dot(gn,wo)<0.0{gn=-gn;}
 if !eo_unit(gn)||!eo_unit(base.normal.xyz)||!eo_finite_position(point){return eo_glass_unknown();}
 let geom=SurfaceGeometry(base.normal.xyz,gn,point,wo);
 var b=base;if diffuseEstimated{b.diffuse=vec4f(0.0);}
 let sample=dielectric_sample(b,tail,geom,etaI,tail.specular.w,seed,hit.surface.w!=0.0,true);
 if !sample.valid||sample.changesMedium{return eo_glass_unknown();}
 if sample.pdf==0.0{return eo_glass_zero();}
 if !eo_rgb(sample.weight)||!eo_unit(sample.direction){return eo_glass_unknown();}
 return eo_glass_spawn(point,gn,sample.direction,far,sample.weight,sample.transmitted,false);
}
`;

export const OPTICAL_CONTINUATION_SETTINGS_BYTES=128;
export const OPTICAL_CONTINUATION_STATE_BYTES=48+GI_SECONDARY_MEDIUM_BYTES;
export const OPTICAL_CONTINUATION_WORKGROUP=64;
export const OPTICAL_RESULT_UNKNOWN=0;
export const OPTICAL_RESULT_MIRROR=1;
export const OPTICAL_RESULT_GLASS=2;
export const OPTICAL_RESULT_NO_REPLACEMENT=3;
export const OPTICAL_RESULT_PARTIAL_MIRROR=4;
export const OPTICAL_RESULT_PARTIAL_GLASS=5;

// One state per actual live lane, not a full screen or fixed-depth wavefront.
// The owning pass separately accounts for its actual Core8/Native/light scratch.
// It may reuse the existing full initial ray/weight allocation as a ping side
// after all roots have consumed it; these bytes describe two whole live sides.
export function opticalContinuationArenaBytes(capacity:number):number {
  if(!Number.isSafeInteger(capacity)||capacity<1||capacity>=0xfffffffe)
    throw new RangeError("Invalid optical continuation capacity");
  return 2*capacity*(48+OPTICAL_CONTINUATION_STATE_BYTES)+2*16+OPTICAL_CONTINUATION_SETTINGS_BYTES;
}

/**
 * One compact physical continuation per actual unresolved lane. Current span
 * local exact query / Native / endpoint radiance buffers are borrowed. The
 * initial variant reads demand scan weights; subsequent waves read only
 * compact actual states. A non-Glass camera candidate is resolved against
 * the true nearest surface and original raster depth, never treated as Glass.
 *
 * Group 0:
 * 0 uniform 128B (see settings struct)
 * 1 current demand header u32[4] (GPU actual append count at word0)
 * 2 local actual GiSceneRay[localCapacity]
 * 3 local actual GiSceneHit[localCapacity]
 * 4 local Native GiSecondaryMaterial[localCapacity] (+ extended tail)
 * 5 local endpoint Li vec4f[localCapacity] (a=1 iff represented terminal)
 * 6 global initial weights vec4f[] OR current OpticalPathState[]
 * 7 actual WORLD_OPTICAL_VOLUME table (glass=true only)
 * 8 global next GiSceneRay[]
 * 9 global next OpticalPathState[]
 * 10 next header atomic<u32>[4] (attempted, overflow, unknown, completed)
 * 11 global receiver radiance vec4f[], indexed ordinaryCapacity + root
 * 12 current actual 8-word AABB/camera bounds header (initial && glass).
 *
 * Use the existing standard 64-wide indirect span dispatch. All whole-domain
 * roots begin Unknown (clear once before initial dispatch). Reset next header
 * once per wave, NOT per span; next append uses atomic allocation with one
 * unique root per path. A root still active when the caller stops wave
 * scheduling is Unknown, never an absorbed or escaped ray. This kernel uses
 * no emitted source birth, no cache and no branching duplication.
 *
 * Alpha 0 Unknown; 1 represented scene-linear mirror lobe; 2 represented
 * one complete sampled Glass root; 3 actual camera false-positive, retain
 * the original opaque/sky output; 4/5 represented partial mirror/glass contribution. This is not a claim of converged quality
 * or higher-order diffuse terminal illumination.
 */
export function opticalContinuationWgsl(initial:boolean,hasExtended:boolean,glass:boolean=hasExtended,continuousDielectric=false,rasterPrimary=false):string{
  if(glass&&!hasExtended)throw new Error("Glass continuation needs the actual Native dielectric tail");
  return /* wgsl */`
${EXACT_OPTICAL_SECONDARY_WGSL}
${initial?DEFERRED_RECONSTRUCT_POSITION_WGSL:""}
${glass?(continuousDielectric?INCIDENT_BRDF_CONSTANTS_WGSL+LIGHTING_BRDF_TYPES_WGSL+OPENPBR_CLOSURE_MATH_WGSL+GI_DIELECTRIC_TRANSPORT_WGSL:GI_DIELECTRIC_DELTA_WGSL):""}
fn fgi_rgb_valid(v:vec3f)->bool{return eo_rgb(v);}
${GI_SECONDARY_MEDIUM_WGSL}
${glass?EXACT_OPTICAL_GLASS_EVENTS_WGSL:""}
${continuousDielectric&&glass?THIN_OPTICAL_EVENT_WGSL:""}
${glass?WORLD_OPTICAL_VOLUME_WGSL:""}

const OC_UNKNOWN:u32=0u;
const OC_MIRROR:u32=1u;
const OC_GLASS:u32=2u;
const OC_NO_REPLACEMENT:u32=3u;
struct OpticalContinuationSettings {
  inverseVP:mat4x4f,
  range:vec4u, // spanBase, actual bound local record capacity n, input allocation capacity, root allocation capacity
  control:vec4u, // ordinary receiver lane capacity, frame seed, wave step, actual world volume table serial
  view:vec4u, // width, height, next allocation capacity, maximum continuation events
  parameters:vec4f, // authoritative whole-domain far, actual all-thin vacuum
}
struct OpticalPathState {
  lineage:vec4u, // root slot, output mode, actual continuation count, partial-contribution flag
  throughput:vec4f,
  accumulated:vec4f, // actual Le already accumulated along the path
  medium:GiPathMedium,
}
@group(0) @binding(0) var<uniform> p:OpticalContinuationSettings;
@group(0) @binding(1) var<storage,read> currentHeader:array<u32,4>;
@group(0) @binding(2) var<storage,read> localRays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read> localHits:array<GiSceneHit>;
@group(0) @binding(4) var<storage,read> localMaterials:array<GiSecondaryMaterial>;
@group(0) @binding(5) var<storage,read> localEndpointLi:array<vec4f>;
${initial?"@group(0) @binding(6) var<storage,read> currentWeights:array<vec4f>;":"@group(0) @binding(6) var<storage,read> currentPaths:array<OpticalPathState>;"}
${glass?"@group(0) @binding(7) var<storage,read> volumeWords:array<u32>;":""}
@group(0) @binding(8) var<storage,read_write> nextRays:array<GiSceneRay>;
@group(0) @binding(9) var<storage,read_write> nextPaths:array<OpticalPathState>;
@group(0) @binding(10) var<storage,read_write> nextHeader:array<atomic<u32>,4>;
@group(0) @binding(11) var<storage,read_write> rootResults:array<vec4f>;
${initial&&glass&&!rasterPrimary?"@group(0) @binding(12) var<storage,read> cameraBoundsHeader:array<u32,8>;":""}

fn oc_hash(x:u32)->u32 {
  var h=x;h^=h>>16u;h*=0x7feb352du;h^=h>>15u;h*=0x846ca68bu;h^=h>>16u;return h;
}
fn oc_root_valid(root:u32)->bool{
  return root<p.range.w&&p.control.x<arrayLength(&rootResults)&&root<arrayLength(&rootResults)-p.control.x;
}
fn oc_unknown(root:u32){
  if oc_root_valid(root){rootResults[p.control.x+root]=vec4f(0.0);}
  atomicAdd(&nextHeader[2],1u);
}
fn oc_done(state:OpticalPathState,rgb:vec3f){
  if !oc_root_valid(state.lineage.x)||!eo_rgb(rgb)||(state.lineage.y!=OC_MIRROR&&state.lineage.y!=OC_GLASS){
    oc_unknown(state.lineage.x);return;
  }
  // A represented partial path contributes its actual estimate with status 4/5
  // so downstream consumers see incomplete bounce support, while nextHeader[2]
  // strictly counts genuinely unknown/failed physical paths.
  let partial=state.lineage.w!=0u;
  rootResults[p.control.x+state.lineage.x]=vec4f(rgb,f32(state.lineage.y+select(0u,3u,partial)));
  atomicAdd(&nextHeader[3],1u);
}
fn oc_no_replacement(root:u32){
  if !oc_root_valid(root){oc_unknown(root);return;}
  rootResults[p.control.x+root]=vec4f(0.0,0.0,0.0,f32(OC_NO_REPLACEMENT));
  atomicAdd(&nextHeader[3],1u);
}
fn oc_append(s:OpticalPathState,ray:GiSceneRay){
  // A scheduling budget is not a physical termination or an escape.
  if s.lineage.z>p.view.w{oc_unknown(s.lineage.x);return;}
  let dst=atomicAdd(&nextHeader[0],1u);
  let cap=min(p.view.z,min(arrayLength(&nextRays),arrayLength(&nextPaths)));
  if dst>=cap{
    atomicAdd(&nextHeader[1],1u);
    oc_unknown(s.lineage.x);return;
  }
  nextRays[dst]=ray;
  nextPaths[dst]=s;
}
fn oc_continue(s:OpticalPathState,event:ExactOpticalEvent,proposal:f32){
  if event.weight.w==0.0||!(proposal>0.0&&proposal<=1.0){oc_unknown(s.lineage.x);return;}
  if event.weight.w==1.0{oc_done(s,s.accumulated.rgb);return;}
  if event.weight.w!=2.0||!eo_rgb(event.weight.rgb)||!eo_unit(event.ray.directionFar.xyz){
    oc_unknown(s.lineage.x);return;
  }
  var q=s;
  q.throughput=vec4f(s.throughput.rgb*(event.weight.rgb/proposal),0.0);
  if !eo_rgb(q.throughput.rgb){oc_unknown(s.lineage.x);return;}
  if !any(q.throughput.rgb>vec3f(0.0)){oc_done(q,q.accumulated.rgb);return;}
  q.lineage.z+=1u;
  oc_append(q,event.ray);
}
fn oc_primary_delta(ray:GiSceneRay,hit:GiSceneHit,m:GiSecondaryMaterial,s:OpticalPathState){
  var q=s;q.lineage.y=OC_MIRROR;
  // This contributes only the real independent mirror lobe. Primary Native
  // diffuse, direct and emission remain their existing owners.
  oc_continue(q,eo_secondary_delta(ray,hit,m,p.parameters.x),1.0);
}
${glass?`
fn oc_glass(ray:GiSceneRay,hit:GiSceneHit,base:GiSecondaryMaterial,tail:GiSecondaryMaterial,s:OpticalPathState){
  let volume=world_optical_volume_identity(&volumeWords,p.control.w,hit.identity.y,hit.geometry.x,hit.geometry.y,hit.geometry.z);
  if volume.y==0u||gi_medium_is_uncertified_tag(volume.y){oc_unknown(s.lineage.x);return;}
  // Isolated certified convex media are the current supported domain.
  // Nested/overlapping solid IOR ordering is not inferred from a material ID.
  if s.medium.header.x>0u&&(hit.surface.w!=0.0||any(s.medium.boundaries[s.medium.header.x-1u].identity!=volume)){
    oc_unknown(s.lineage.x);return;
  }
  let pair=eo_glass_delta_pair(ray,hit,base,tail,s.medium,volume,p.control.w,p.parameters.x);
  if pair.reflected.weight.w==0.0||pair.transmitted.weight.w==0.0{oc_unknown(s.lineage.x);return;}
  let beer=gi_medium_beer(s.medium,hit.surface.x,p.control.w);
  if beer.w!=1.0||!eo_rgb(base.emission.rgb)||!eo_rgb(beer.rgb){oc_unknown(s.lineage.x);return;}
  var q=s;
  q.accumulated=vec4f(s.accumulated.rgb+s.throughput.rgb*beer.rgb*base.emission.rgb,0.0);
  if !eo_rgb(q.accumulated.rgb){oc_unknown(s.lineage.x);return;}

  let wr=pair.reflected.weight;
  let wt=pair.transmitted.weight;
  let r=max(wr.x,max(wr.y,wr.z));
  let t=max(wt.x,max(wt.y,wt.z));
  if !(r>0.0||t>0.0){oc_done(q,q.accumulated.rgb);return;}
  // Actual discrete branch proposal on a 16-bit uniform sample. Every
  // positive branch has positive probability, including rare Fresnel events.
  // No arbitrary weight cap. Scale before summing to avoid overflow.
  var reflectMass=0u;
  if r>0.0&&t>0.0{
    let scale=max(r,t);
    let probability=(r/scale)/(r/scale+t/scale);
    reflectMass=clamp(u32(round(probability*65536.0)),1u,65535u);
  }else if r>0.0{reflectMass=65536u;}
  let random=oc_hash(q.lineage.x^oc_hash(p.control.y)^oc_hash(q.lineage.z+0x9e3779b9u))&65535u;
  if random<reflectMass{
    oc_continue(q,pair.reflected,f32(reflectMass)/65536.0);
    return;
  }
  if !eo_glass_transition(&q.medium,hit,tail,volume,p.control.w,pair.transmitted){
    oc_unknown(s.lineage.x);return;
  }
  oc_continue(q,pair.transmitted,f32(65536u-reflectMass)/65536.0);
}
`:""}
${continuousDielectric&&glass?`
fn oc_thin(ray:GiSceneRay,hit:GiSceneHit,base:GiSecondaryMaterial,tail:GiSecondaryMaterial,lane:u32,s:OpticalPathState){
 if tail.normal.z!=1.0||tail.normal.y!=0.0||s.medium.header.x!=0u||
    !gi_hit_ray_context_valid(hit)||lane>=arrayLength(&localEndpointLi){oc_unknown(s.lineage.x);return;}
 let i=gi_medium_interface(s.medium,hit,tail,p.control.w,true,vec4u(0u));
 if !i.valid{oc_unknown(s.lineage.x);return;}
 var q=s;
 let li=localEndpointLi[lane];
 if (li.w==1.0||li.w==2.0||li.w==3.0)&&eo_rgb(li.rgb){
  // Actual selected-light response (+ known diffuse field when available).
  // Continuous reflection/BTDF is NOT included in the optical endpoint field
  // variant; sample those kernels exactly once through the true geometry.
  q.accumulated=vec4f(q.accumulated.rgb+q.throughput.rgb*li.rgb,0.0);
  if li.w!=1.0{q.lineage.w=1u;}
 }else{
  q.accumulated=vec4f(q.accumulated.rgb+q.throughput.rgb*base.emission.rgb,0.0);
  q.lineage.w=1u; // actual direct/incident support unresolved, not black.
 }
 if !eo_rgb(q.accumulated.rgb){oc_unknown(q.lineage.x);return;}
 let seed=oc_hash(q.lineage.x^oc_hash(p.control.y)^oc_hash(q.lineage.z+0x9e3779b9u));
 // The shared event already owns the actual VNDF/branch probability.
 oc_continue(q,eo_thin_event(ray,hit,base,tail,i.etaI,seed,li.w==3.0,p.parameters.x),1.0);
}
`:""}
fn oc_trace_endpoint(ray:GiSceneRay,hit:GiSceneHit,m:GiSecondaryMaterial,lane:u32,s:OpticalPathState){
  if hit.identity.x==2u||!gi_medium_valid(s.medium,p.control.w){
    oc_unknown(s.lineage.x);return;
  }
  // A transparent hit with no actually supported optical closure is Unknown.
  ${glass?`
  if hit.identity.x==1u&&(hit.identity.w&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u {
    if m.energy.w!=1.0||p.range.y+lane>=arrayLength(&localMaterials){
      oc_unknown(s.lineage.x);return;
    }
    let materialKind=bitcast<u32>(m.glossy.w);
    let tail=localMaterials[p.range.y+lane];
    ${continuousDielectric?`if materialKind==6u&&tail.normal.z==1.0{
      oc_thin(ray,hit,m,tail,lane,s);return;
    }`:""}
    if materialKind!=7u{oc_unknown(s.lineage.x);return;}
    oc_glass(ray,hit,m,tail,s);
    return;
  }
  `:""}
  if hit.identity.x==1u&&(hit.identity.w&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u{
    oc_unknown(s.lineage.x);return;
  }
  // A pure secondary authored mirror is a true delta continuation. A mixed
  // diffuse+delta terminal would also require its continuous diffuse
  // integral, which the current incident endpoint cannot resolve.
  let kind=bitcast<u32>(m.glossy.w);
  if hit.identity.x==1u&&m.energy.w==1.0&&(kind==1u||kind==2u)&&m.normal.w==0.0&&any(m.specular.rgb>vec3f(0.0)){
    if !eo_rgb(m.diffuse.rgb)||any(m.diffuse.rgb>vec3f(0.0))||!eo_rgb(m.emission.rgb){
      oc_unknown(s.lineage.x);return;
    }
    let beer=gi_medium_beer(s.medium,hit.surface.x,p.control.w);
    if beer.w!=1.0||!eo_rgb(beer.rgb){oc_unknown(s.lineage.x);return;}
    var q=s;
    q.accumulated=vec4f(s.accumulated.rgb+s.throughput.rgb*beer.rgb*m.emission.rgb,0.0);
    q.throughput=vec4f(s.throughput.rgb*beer.rgb,0.0);
    if !eo_rgb(q.accumulated.rgb)||!eo_rgb(q.throughput.rgb){oc_unknown(s.lineage.x);return;}
    oc_continue(q,eo_secondary_delta(ray,hit,m,p.parameters.x),1.0);
    return;
  }
  // An escape while still inside a solid is missing an actual exit. An
  // opaque/non-delta endpoint in a solid needs medium-aware direct transport
  // that the current ordinary endpoint does not provide.
  if s.medium.header.x!=0u||lane>=arrayLength(&localEndpointLi)||
    (hit.identity.x!=0u&&hit.identity.x!=1u)||
    (hit.identity.x==0u&&(ray.rules.y&15u)!=11u){
    oc_unknown(s.lineage.x);return;
  }
  let li=localEndpointLi[lane];
  if (li.w!=1.0&&li.w!=2.0)||!eo_rgb(li.rgb){oc_unknown(s.lineage.x);return;}
  var q=s;if li.w==2.0{q.lineage.w=1u;}
  oc_done(q,q.accumulated.rgb+q.throughput.rgb*li.rgb);
}

${initial&&glass?`
fn oc_camera_first(ray:GiSceneRay,hit:GiSceneHit,mat:GiSecondaryMaterial,lane:u32,w:vec4f,state:OpticalPathState){
  if !(w.x>=0.0&&w.y>=0.0&&w.x<f32(p.view.x)&&w.y<f32(p.view.y)&&w.z>=0.0&&w.z<=1.0){
    oc_unknown(state.lineage.x);return;
  }
  if hit.identity.x==0u {
    let domain=ray.rules.y&15u;
    if (w.z==0.0&&domain==11u)||(w.z>0.0&&domain==9u){oc_no_replacement(state.lineage.x);}
    else{oc_unknown(state.lineage.x);}
    return;
  }
  if hit.identity.x!=1u||!gi_hit_ray_context_valid(hit)||!eo_unit(ray.directionFar.xyz)||
    !(hit.surface.x>=ray.originNear.w&&hit.surface.x<=ray.directionFar.w){
    oc_unknown(state.lineage.x);return;
  }
  let point=ray.originNear.xyz+hit.surface.x*ray.directionFar.xyz;
  if !eo_finite_position(point){oc_unknown(state.lineage.x);return;}
  var depthMatches=w.z==0.0;
  if w.z>0.0{
    let opaque=deferred_reconstruct_position(vec2u(w.xy),p.view.xy,w.z,p.inverseVP);
    if !eo_finite_position(opaque){oc_unknown(state.lineage.x);return;}
    let t=dot(opaque-ray.originNear.xyz,ray.directionFar.xyz);
    let spatial=max(max(abs(opaque.x),abs(opaque.y)),abs(opaque.z));
    // Only numerical reconstruction tolerance, never a material-dependent
    // arbitrary depth window or a replacement of the actual closest hit.
    let eps=max(1e-5,1.9073486328125e-6*max(max(spatial,abs(t)),1.0));
    if !(t>=0.0)||hit.surface.x>t+eps{oc_unknown(state.lineage.x);return;}
    depthMatches=abs(hit.surface.x-t)<=eps;
  }
  if (hit.identity.w&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u{
    var q=state;q.lineage.y=OC_GLASS;
    oc_trace_endpoint(ray,hit,mat,lane,q);return;
  }
  // The actual nearest competing geometry is not glass. Preserve the
  // already visible opaque raster product; any disagreement in a separate
  // LOD/Native context is still reported rather than replacing it with a
  // fabricated glass result. A missing raster surface is not valid sky.
  if w.z==0.0{oc_unknown(state.lineage.x);return;}
  if !depthMatches||!(mat.energy.w==1.0||mat.energy.w==2.0){
    atomicAdd(&nextHeader[2],1u);
    oc_no_replacement(state.lineage.x);return;
  }
  let kind=bitcast<u32>(mat.glossy.w);
  if mat.energy.w==1.0&&(kind==1u||kind==2u)&&mat.normal.w==0.0&&any(mat.specular.rgb>vec3f(0.0)){
    oc_primary_delta(ray,hit,mat,state);return;
  }
  oc_no_replacement(state.lineage.x);
}
`:""}

@compute @workgroup_size(${OPTICAL_CONTINUATION_WORKGROUP})
fn main(@builtin(global_invocation_id) id:vec3u){
  let lane=id.x;
  let n=p.range.y;
  if lane>=n||p.range.x>=p.range.z||lane>=p.range.z-p.range.x{return;}
  let index=p.range.x+lane;
  let activeCount=min(currentHeader[0],p.range.z);
  if index>=activeCount{return;}
  ${initial?`
  let root=index;
  if !oc_root_valid(root)||index>=arrayLength(&currentWeights){oc_unknown(root);return;}
  rootResults[p.control.x+root]=vec4f(0.0);
  let w=currentWeights[index];
  var state:OpticalPathState;
  state.lineage=vec4u(root,OC_MIRROR,0u,0u);
  state.medium=gi_medium_vacuum(p.control.w);
  if w.w==2.0{state.throughput=vec4f(w.rgb,0.0);state.lineage.z=1u;}
  else if w.w==3.0{state.throughput=vec4f(1.0,1.0,1.0,0.0);}
  else{oc_unknown(root);return;}
  if !eo_rgb(state.throughput.rgb){oc_unknown(root);return;}
  ${glass?rasterPrimary?`
  // The source publication admits this complete original camera raster only
  // for actual continuous thin surfaces, which cannot enclose a medium.
  if p.parameters.y!=1.0{oc_unknown(root);return;}
  `:`
  // The other optical domain still needs the actual enclosing camera bounds.
  // An AABB that contains the camera is not a solid-volume membership.
  if p.parameters.y!=1.0&&(cameraBoundsHeader[5]!=0u||cameraBoundsHeader[6]!=0u){oc_unknown(root);return;}
  `:"if w.w==3.0{oc_unknown(root);return;}"}
  `:`
  if index>=arrayLength(&currentPaths){atomicAdd(&nextHeader[2],1u);return;}
  let state=currentPaths[index];
  let root=state.lineage.x;
  if !oc_root_valid(root)||!eo_rgb(state.throughput.rgb)||!eo_rgb(state.accumulated.rgb)||
    !gi_medium_valid(state.medium,p.control.w)||(state.lineage.y!=OC_GLASS&&state.lineage.y!=OC_MIRROR){
    oc_unknown(root);return;
  }
  `}
  if lane>=arrayLength(&localRays)||lane>=arrayLength(&localHits)||lane>=arrayLength(&localMaterials){
    oc_unknown(root);return;
  }
  let ray=localRays[lane];let hit=localHits[lane];let mat=localMaterials[lane];
  if !eo_unit(ray.directionFar.xyz){oc_unknown(root);return;}
  ${initial&&glass?"if w.w==3.0{oc_camera_first(ray,hit,mat,lane,w,state);return;}":""}
  if (ray.rules.y&15u)!=11u{oc_unknown(root);return;}
  oc_trace_endpoint(ray,hit,mat,lane,state);
}
`;
}

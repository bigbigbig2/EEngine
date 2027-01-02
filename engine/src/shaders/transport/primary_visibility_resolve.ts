import { LIGHT_DATABASE_READ_WGSL } from "../../gpu/LightDatabase.js";
import { DEFERRED_OCT_CODEC_WGSL, DEFERRED_RECONSTRUCT_POSITION_WGSL } from "../deferred_surface_read.js";
import { DEFERRED_SETTINGS_AND_VIEW_WGSL } from "../opaque_deferred_lighting.js";
import { GI_CWBVH8_MASK_ALPHA_OMM, GI_CWBVH8_MASK_OPAQUE, GI_CWBVH8_MASK_TRANSPARENT_TINT, giCwbvh8RefractTraceCore8InlineWgsl } from "../gi/gi_cwbvh8.js";
import { giMissingLeafFeedbackWgsl } from "../gi/gi_missing_leaf_feedback.js";
import { giInlineShadowAlphaAppendWgsl, giInlineShadowAlphaReadWgsl } from "../gi/gi_inline_shadow_alpha.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { PRIMARY_VISIBILITY_INCIDENT_WGSL } from "./primary_visibility.js";

export const PRIMARY_VISIBILITY_WORKGROUP = 64;
const straightMask = (directionChangingCasters: boolean) => GI_CWBVH8_MASK_OPAQUE | GI_CWBVH8_MASK_ALPHA_OMM | (directionChangingCasters ? GI_CWBVH8_MASK_TRANSPARENT_TINT : 0);
// Both real selected-light consumers directly query the same packed scene
// facts as exact Native alpha replay. No single-bank visibility prerequisite.
function transportVisibilityWgsl(withWpo:boolean,bankCount:number,mask:number):string {
  return `${giCwbvh8RefractTraceCore8InlineWgsl(PRIMARY_VISIBILITY_WORKGROUP,1,16,true,withWpo,false,true,bankCount)}
fn transport_visibility_finite(v:f32)->bool{return abs(v)<=3.402823466e38;}
fn transport_visibility(origin:vec3f,direction:vec3f,near:f32,far:f32,lid:u32)->vec4f {
  let q=rfr_trace_with_alpha_candidate(origin,direction,near,far,${mask}u,0xffffffffu,false,true,true,lid,vec3u(0u));
  // A qualified direction-changing caster removes this unscattered straight
  // channel only. Its redirected radiance belongs to optical transport.
  if(q.status==RFR_QUERY_HIT){return vec4f(0.0,0.0,0.0,bitcast<f32>(q.key.x));}
  if(q.status==RFR_QUERY_MISS){return vec4f(1.0,1.0,1.0,far);}
  // Native point coverage must resolve the actual candidate; missing geometry
  // is structural unknown and may not be reclassified as transparent.
  if(q.status==RFR_QUERY_ALPHA){return vec4f(1.0,1.0,1.0,-2.0-far);}
  return vec4f(0.0,0.0,0.0,-1.0);
}`;
}

// One per receiver, reconstructed from the same physical source proposal used
// for its contribution. No extra per-pixel ray/normal/closure storage.
// x=0: completed (including no demand); x=0xffffffff: unknown; otherwise tuple+1.
export function primaryVisibilityTraceWgsl(alpha:boolean,withWpo:boolean,partial:boolean,bankCount=1,directionChangingCasters=false):string {
  const mask=straightMask(directionChangingCasters);
  return giMissingLeafFeedbackWgsl(/* wgsl */ `
const PI:f32=3.14159265358979323846;
const RECIPROCAL_PI:f32=0.31830988618379067154;
const EPSILON:f32=1e-6;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${LIGHT_DATABASE_READ_WGSL}
${PRIMARY_VISIBILITY_INCIDENT_WGSL}
${GI_SCENE_RAY_WGSL}
${transportVisibilityWgsl(withWpo,bankCount,mask)}
@group(0) @binding(0) var<storage,read_write> demands:array<vec4u>;
@group(0) @binding(1) var<uniform> settings:NativeSurfaceSettings;
@group(0) @binding(2) var<uniform> shading_view:NativeShadingView;
@group(0) @binding(3) var scene_depth:texture_depth_2d;
@group(0) @binding(4) var deferred_rt2:texture_2d<u32>;
@group(0) @binding(5) var<storage,read> node:array<u32>;
${alpha ? giInlineShadowAlphaAppendWgsl(0,6,7,directionChangingCasters)+"\nstruct ActualPartition{dispatch:vec4u, count:vec4u} @group(0) @binding(8) var<uniform> chunk:ActualPartition;" : ""}

@compute @workgroup_size(${PRIMARY_VISIBILITY_WORKGROUP})
fn main(@builtin(workgroup_id) wg:vec3u,@builtin(num_workgroups) ext:vec3u,@builtin(local_invocation_index) lid:u32) {
  let local=(wg.x+ext.x*(wg.y+ext.y*wg.z))*${PRIMARY_VISIBILITY_WORKGROUP}u+lid;
  ${alpha ? "if(local>=arrayLength(&shi_alpha_requests)/4u||local>=chunk.count.w){return;}" : ""}
  let index=local${alpha ? "+chunk.dispatch.w":""};
  let dims=settings.dimensions.xy;
  if(index>=dims.x*dims.y || index>=arrayLength(&demands)){return;}
  let demand=demands[index];
  if(demand.x==0u||demand.x==0xffffffffu){return;}
  // Mark unresolved before any operation that could fail. Retain original RGB
  // only for a genuinely pending alpha replay in the same command.
  demands[index].x=0xffffffffu;

  if(any(dims!=vec2u(shading_view.width,shading_view.height))){return;}
  let tuple=demand.x-1u;
  if(tuple>>24u>3u){return;}
  let pixel=vec2u(index%dims.x,index/dims.x);
  let reverse_z=textureLoad(scene_depth,vec2i(pixel),0);
  let rt2=textureLoad(deferred_rt2,vec2i(pixel),0).xy;
  if(!(reverse_z>0.0&&reverse_z<=1.0)||!deferred_is_valid_pixel(rt2.y,shading_view.frame_index)){return;}
  let position=deferred_reconstruct_position(pixel,dims,reverse_z,settings.inverse_view_projection);
  let incident=primary_visibility_incident(&node,tuple,position,pixel,shading_view.frame_index);
  let d2=dot(incident.direction,incident.direction);
  if(!(d2>0.99&&d2<1.01)||!(incident.distance>0.0)||!transport_visibility_finite(incident.distance)){return;}
  if(!all(abs(position)<=vec3f(1e30))){return;}
  let gn=deferred_unpack_oct8((rt2.y>>8u)&0xffffu);
  // Offset on the actual outgoing side of the geometric surface. The
  // reconstructed sampled endpoint (not the original center) stays fixed.
  let bias=max(1e-5,9.5367431640625e-7*max(max(abs(position.x),abs(position.y)),abs(position.z)));
  let side=select(-1.0,1.0,dot(gn,incident.direction)>=0.0);
  let origin=position+gn*(bias*side);
  var direction=incident.direction;
  var far=incident.distance;
  if(tuple>>24u!=3u){
    let endpoint_delta=incident.direction*incident.distance-(origin-position);
    let distance=length(endpoint_delta);
    // Degenerate numerical spawn must not manufacture a visibility result.
    if(!(distance>0.0)||!transport_visibility_finite(distance)){return;}
    direction=endpoint_delta/distance;
    far=distance-max(1e-6,distance*2.384185791015625e-7);
    if(!(far>0.0)){return;}
  }
  let v=transport_visibility(origin,direction,0.0,far,lid);
  if(v.w>=0.0){
    demands[index]=vec4u(0u,bitcast<vec3u>(bitcast<vec3f>(demand.yzw)*v.rgb));
  }
  ${alpha ? `else if(shi_alpha_pending(v)){
    _=shi_append_alpha(v,origin,direction,0.0,far,${mask}u,true,index);
  }` : ""}
}
`,partial);
}

export const PRIMARY_VISIBILITY_ALPHA_RESOLVE_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage,read_write> demands:array<vec4u>;
${giInlineShadowAlphaReadWgsl(0,1,2,3)}
@compute @workgroup_size(${PRIMARY_VISIBILITY_WORKGROUP})
fn main(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;
  if(i>=shi_alpha_count.w || i>=arrayLength(&shi_alpha_state)/2u){return;}
  let dst=shi_alpha_resolve_id(i);
  if(dst>=arrayLength(&demands)||demands[dst].x!=0xffffffffu){return;}
  let v=shi_alpha_resolve_value(i);
  if(v.w>=0.0){
    demands[dst]=vec4u(0u,bitcast<vec3u>(bitcast<vec3f>(demands[dst].yzw)*v.rgb));
  }
}
`;


// The low-frequency receiver already owns exact endpoint/material/source
// selection. This variant consumes its one actual shadow segment directly;
// no closest-hit record, attributes, material VM or extra ray buffer.
const ENDPOINT_VISIBILITY_STATE_WGSL = /* wgsl */`
struct IncidentEndpointState {
  base:vec4f,
  direct:vec4f,
}
fn endpoint_visibility_finite(rgb:vec3f)->bool {
  return all(rgb>=vec3f(0.0))&&all(rgb<=vec3f(3.402823466e38));
}
fn endpoint_visibility_resolved(s:IncidentEndpointState,v:vec3f)->vec4f {
  let rgb=s.base.rgb+s.direct.rgb*v;
  if(endpoint_visibility_finite(rgb)){return vec4f(rgb,1.0);}
  return vec4f(0.0);
}
`;
export function endpointVisibilityTraceWgsl(alpha:boolean,withWpo:boolean,partial:boolean,bankCount=1,directionChangingCasters=false):string {
  const mask=straightMask(directionChangingCasters);
  return giMissingLeafFeedbackWgsl(/* wgsl */`
${GI_SCENE_RAY_WGSL}
${ENDPOINT_VISIBILITY_STATE_WGSL}
${transportVisibilityWgsl(withWpo,bankCount,mask)}
@group(0) @binding(0) var<storage,read_write> received:array<vec4f>;
@group(0) @binding(1) var<storage,read> states:array<IncidentEndpointState>;
@group(0) @binding(2) var<storage,read> rays:array<GiSceneRay>;
${alpha ? giInlineShadowAlphaAppendWgsl(0,6,7,directionChangingCasters)+"\nstruct ActualPartition{dispatch:vec4u, count:vec4u} @group(0) @binding(8) var<uniform> chunk:ActualPartition;" : ""}
@compute @workgroup_size(${PRIMARY_VISIBILITY_WORKGROUP})
fn main(@builtin(workgroup_id) wg:vec3u,@builtin(num_workgroups) ext:vec3u,@builtin(local_invocation_index) lid:u32) {
  let local=(wg.x+ext.x*(wg.y+ext.y*wg.z))*${PRIMARY_VISIBILITY_WORKGROUP}u+lid;
  ${alpha ? "if(local>=arrayLength(&shi_alpha_requests)/4u||local>=chunk.count.w){return;}" : ""}
  let index=local${alpha ? "+chunk.dispatch.w":""};
  if(index>=arrayLength(&received)){return;}
  received[index]=vec4f(0.0);
  if(index>=arrayLength(&states)||index>=arrayLength(&rays)){return;}
  let s=states[index];
  if(s.base.w==1.0||s.base.w==3.0){
    if(endpoint_visibility_finite(s.base.rgb)){received[index]=vec4f(s.base.rgb,select(1.0,2.0,s.base.w==3.0));}
    return;
  }
  if(s.base.w!=2.0||!endpoint_visibility_finite(s.base.rgb)||!endpoint_visibility_finite(s.direct.rgb)){return;}
  let ray=rays[index];
  let origin=ray.originNear.xyz;
  let direction=ray.directionFar.xyz;
  let near=ray.originNear.w;
  let far=ray.directionFar.w;
  let d2=dot(direction,direction);
  // Only the actual ordinary finite/distant NEE interval is supported.
  // Other GiSceneRay uses (e.g. interior solid spawn) have different semantics.
  if((ray.rules.y!=9u&&ray.rules.y!=11u)||ray.rules.x!=0u||!(d2>0.99&&d2<1.01)||
    !all(abs(origin)<=vec3f(1e30))||!(near>=0.0&&far>near)||!transport_visibility_finite(far)){return;}
  let v=transport_visibility(origin,direction,near,far,lid);
  if(v.w>=0.0){
    received[index]=endpoint_visibility_resolved(s,v.rgb);
  }
  ${alpha ? `else if(shi_alpha_pending(v)){
    _=shi_append_alpha(v,origin,direction,near,far,${mask}u,true,index);
  }` : ""}
}
`,partial);
}
export const ENDPOINT_VISIBILITY_ALPHA_RESOLVE_WGSL=/* wgsl */`
${ENDPOINT_VISIBILITY_STATE_WGSL}
@group(0) @binding(0) var<storage,read_write> received:array<vec4f>;
@group(0) @binding(4) var<storage,read> states:array<IncidentEndpointState>;
${giInlineShadowAlphaReadWgsl(0,1,2,3)}
@compute @workgroup_size(${PRIMARY_VISIBILITY_WORKGROUP})
fn main(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;
  if(i>=shi_alpha_count.w || i>=arrayLength(&shi_alpha_state)/2u){return;}
  let dst=shi_alpha_resolve_id(i);
  if(dst>=arrayLength(&received)||dst>=arrayLength(&states)||received[dst].w!=0.0){return;}
  let s=states[dst];
  if(s.base.w!=2.0){return;}
  let v=shi_alpha_resolve_value(i);
  if(v.w>=0.0){received[dst]=endpoint_visibility_resolved(s,v.rgb);}
}
`;

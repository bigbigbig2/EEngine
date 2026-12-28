import {GI_SCENE_RAY_WGSL} from "../gi/gi_scene_query.js";
import {GI_SECONDARY_MATERIAL_WGSL} from "../gi/gi_scene_material.js";
import {GI_SECONDARY_NUMERIC_WGSL,GI_SECONDARY_BRDF_WGSL} from "../gi/gi_forward_secondary.js";
import {GI_DIELECTRIC_TRANSPORT_WGSL} from "../gi/gi_dielectric_transport.js";
import {GI_OPTICAL_SAMPLE_WGSL} from "../gi/gi_optical_sample.js";

/** Current reciprocal first-connection, independent of any historical RGB.
 * Two adjacent physical receivers each draw one original fresh path. The
 * other receiver's *one-segment continuous terminal-emitter subdomain*
 * contributes through an actual reciprocal closest query. Every other path
 * keeps its original estimate. Both proposal densities use surface area
 * measure (cos at actual endpoint / distance squared), the actual current
 * dielectric evaluator, and actual reverse visibility. No extra random
 * source choice or altered path estimator outside this narrow candidate. */
const COMMON=GI_OPTICAL_SAMPLE_WGSL+/* wgsl */`
struct ConnectionFrame { invVP:mat4x4f,vp:mat4x4f,camera:vec4f,dims:vec4u,batch:vec4u,prevVP:mat4x4f }
@group(0) @binding(0) var<uniform> cfg:ConnectionFrame;
@group(0) @binding(1) var<uniform> originalArgs:vec4u;
@group(0) @binding(2) var<storage,read_write> guide:array<vec4f>;
fn cc_count()->u32{return cfg.batch.y;}
fn cc_index(b:u32,i:u32)->u32{return gi_optical_sample_index(b,cc_count(),i);}
fn cc_read(b:u32,i:u32)->vec4f{return guide[cc_index(b,i)];}
fn cc_write(b:u32,i:u32,v:vec4f){guide[cc_index(b,i)]=v;}
fn cc_primary(i:u32)->vec4u{return bitcast<vec4u>(cc_read(8u,i));}
fn cc_primary_valid(i:u32)->bool{return (cc_primary(i).w&GI_CONNECTION_PRIMARY_VALID)!=0u;}
fn cc_endpoint(i:u32)->bool{return cc_read(24u,i).w==1.0&&cc_read(22u,i).w>0.0;}
fn cc_finite_rgb(v:vec3f)->bool{return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
fn cc_guide_ready()->bool{return arrayLength(&guide)>=GI_OPTICAL_CONNECTION_BANKS*cc_count();}
`;
export const GLASS_CONNECTION_GENERATE=COMMON+GI_SCENE_RAY_WGSL+/* wgsl */`
@group(0) @binding(3) var<uniform> frontier:vec4u;
@group(0) @binding(4) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(5) var<storage,read_write> map:array<u32>;
@group(0) @binding(6) var<storage,read_write> args:array<atomic<u32>>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid:vec3u){
 let i=gid.x;if i>=originalArgs.w||i>=cc_count()||!cc_guide_ready(){return;}
 cc_write(27u,i,cc_read(0u,i));cc_write(26u,i,vec4f(0.0));cc_write(28u,i,vec4f(0.0));
 // Borrowed continuation storage is not overwritten while any actual
 // survivor is outstanding. The original GPU frontier remains untouched.
 if frontier.w!=0u{return;}
 let j=i^1u;
 if j>=originalArgs.w||j>=cc_count()||!cc_primary_valid(i)||!cc_primary_valid(j)||
    !cc_endpoint(i)||cc_read(0u,i).w!=2.0||cc_read(0u,j).w!=2.0{return;}
 let src=cc_primary(j);let receiver=cc_read(21u,j);
 let x=cc_read(4u,i).xyz;let delta=x-receiver.xyz;let d2=dot(delta,delta);
 if !(d2>0.0&&d2<=3.402823466e38){return;}
 let direction=delta*inverseSqrt(d2);
 if (src.w&GI_CONNECTION_THIN)==0u&&dot(cc_read(7u,j).xyz,direction)<=0.0{return;}
 if !all(abs(direction)<=vec3f(1.0001))||src.x>=0x0fffffffu||src.y>=0x08000000u{return;}
 let slot=atomicAdd(&args[3],1u);if slot>=arrayLength(&rays)||slot>=arrayLength(&map){cc_write(26u,i,vec4f(0.0,0.0,0.0,-1.0));return;}
 rays[slot]=GiSceneRay(vec4f(receiver.xyz,0.0),vec4f(direction,512.0),vec4u(4u|((src.x+1u)<<4u),11u|GI_RAY_SURFACE_SPAWN_BIT|(src.y<<5u),bitcast<u32>(receiver.w),src.z));
 map[slot]=i;cc_write(26u,i,vec4f(0.0,0.0,0.0,-1.0));
 atomicMax(&args[0],(slot+32u)/32u);atomicMax(&args[4],(slot+64u)/64u);atomicMax(&args[7],slot+1u);atomicMax(&args[8],1u);
}
`;
export const GLASS_CONNECTION_RESOLVE=COMMON+GI_SCENE_RAY_WGSL+GI_SECONDARY_MATERIAL_WGSL+
 GI_SECONDARY_NUMERIC_WGSL+GI_SECONDARY_BRDF_WGSL+GI_DIELECTRIC_TRANSPORT_WGSL+/* wgsl */`
@group(0) @binding(3) var<uniform> actual:vec4u;
@group(0) @binding(4) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(5) var<storage,read> map:array<u32>;
@group(0) @binding(6) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(7) var<storage,read> exact:array<GiSecondaryMaterial>;
fn cc_material(i:u32,b:u32)->GiSecondaryMaterial{return GiSecondaryMaterial(cc_read(b,i),cc_read(b+1u,i),cc_read(b+2u,i),cc_read(b+3u,i),cc_read(b+4u,i),cc_read(b+5u,i));}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid:vec3u){
 let lane=gid.x;if lane>=actual.w||lane>=arrayLength(&map)||!cc_guide_ready(){return;}
 let i=map[lane];let j=i^1u;if i>=cc_count()||j>=cc_count(){return;}
 let hit=hits[lane];
 cc_write(28u,i,bitcast<vec4f>(vec4u(hit.identity.x,hit.identity.y,hit.geometry.z,6u)));
 if hit.identity.x>1u{return;} // unknown reciprocal remains explicit
 let source=bitcast<vec4u>(cc_read(5u,i));
 if hit.identity.x!=1u||hit.identity.y!=source.x||any(hit.geometry.xyz!=source.yzw){cc_write(26u,i,vec4f(0.0));cc_write(28u,i,bitcast<vec4f>(vec4u(hit.identity.x,hit.identity.y,hit.geometry.z,2u)));return;}
 // Source triangle identity and a conservative f32 arithmetic interval,
 // never a screen depth heuristic. Both actual barycentric points must
 // remain strictly inside the same true endpoint triangle.
 let ray=rays[lane];let x=cc_read(4u,i).xyz;let p=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
 let error=(abs(ray.originNear.xyz)+abs(ray.directionFar.xyz*hit.surface.x)+abs(x)+vec3f(1.0e-20))*0.0000152587890625;
 if !all(abs(p-x)<=error)||!(hit.surface.y>0.0&&hit.surface.z>0.0&&hit.surface.y+hit.surface.z<1.0){cc_write(26u,i,vec4f(0.0));cc_write(28u,i,bitcast<vec4f>(vec4u(hit.identity.x,hit.identity.y,hit.geometry.z,3u)));return;}
 let terminal=exact[lane];
 if terminal.energy.w<=0.0{cc_write(28u,i,bitcast<vec4f>(vec4u(hit.identity.x,hit.identity.y,hit.geometry.z,4u)));return;}
 if terminal.energy.w!=2.0||bitcast<u32>(terminal.glossy.w)!=4u{cc_write(26u,i,vec4f(0.0));cc_write(28u,i,bitcast<vec4f>(vec4u(hit.identity.x,hit.identity.y,hit.geometry.z,5u)));return;}
 let src=cc_primary(j);let view=cc_read(6u,j);let geometric=cc_read(7u,j);let point=cc_read(21u,j).xyz;
 let base=cc_material(j,9u);let tail=cc_material(j,15u);let geom=SurfaceGeometry(base.normal.xyz,geometric.xyz,point,view.xyz);
 let e=dielectric_eval(base,tail,geom,ray.directionFar.xyz,view.w,geometric.w,(src.w&GI_CONNECTION_ENTERING)!=0u,(src.w&GI_CONNECTION_THIN)!=0u);
 let delta=x-point;let d2=dot(delta,delta);let jac=abs(dot(cc_read(23u,i).xyz,-ray.directionFar.xyz))/d2;
 let pdf=e.pdf*jac;let value=e.value*terminal.emission.rgb*jac;
 if !e.valid||!any(e.value>vec3f(0.0))||!(pdf>0.0&&pdf<=3.402823466e38)||!cc_finite_rgb(value){cc_write(26u,i,vec4f(0.0));cc_write(28u,i,bitcast<vec4f>(vec4u(hit.identity.x,hit.identity.y,hit.geometry.z,5u)));return;}
 cc_write(26u,i,vec4f(value,pdf));cc_write(28u,i,bitcast<vec4f>(vec4u(hit.identity.x,hit.identity.y,hit.geometry.z,1u)));
}
`;
export const GLASS_CONNECTION_BALANCE=COMMON+/* wgsl */`
@group(0) @binding(3) var<uniform> frontier:vec4u;
fn cc_ratio(a:f32,b:f32)->f32{let m=max(a,b);return (a/m)/(a/m+b/m);}
fn cc_integral(f:vec3f,a:f32,b:f32)->vec3f{let m=max(a,b);return (f/m)/(a/m+b/m);}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid:vec3u){
 let i=gid.x;let j=i^1u;
 if frontier.w!=0u||i>=originalArgs.w||j>=originalArgs.w||j>=cc_count()||!cc_guide_ready()||
    !cc_primary_valid(i)||!cc_primary_valid(j){return;}
 let raw=cc_read(27u,i);let other=cc_read(27u,j);let crossI=cc_read(26u,i);let crossJ=cc_read(26u,j);
 if raw.w!=2.0||other.w!=2.0||crossI.w<0.0||crossJ.w<0.0{return;}
 var result=raw.rgb;
 if cc_endpoint(i)&&crossI.w>0.0{
   // Only the eligible continuation is reweighted. Independent current
   // local/emission/NEE and all other actual path contributions remain.
   let own=cc_read(22u,i).w;
   result=cc_read(3u,i).rgb+cc_read(24u,i).rgb*cc_ratio(own,crossI.w);
 }
 if cc_endpoint(j)&&crossJ.w>0.0{result+=cc_integral(crossJ.rgb,cc_read(22u,j).w,crossJ.w);}
 if cc_finite_rgb(result){cc_write(0u,i,vec4f(result,2.0));}
}
`;


/** Actual compact query padding, same 64-lane convention as Secondary. */
export const GLASS_CONNECTION_TAIL=GI_SCENE_RAY_WGSL+/* wgsl */`
@group(0) @binding(0) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(1) var<uniform> actual:vec4u;
@compute @workgroup_size(64) fn main(@builtin(local_invocation_index) lane:u32){
 let i=actual.w+lane;let end=((actual.w+63u)/64u)*64u;
 if i>=end||i>=arrayLength(&rays){return;}var empty:GiSceneRay;rays[i]=empty;
}
`;

import { GI_SECONDARY_MEDIUM_BYTES,GI_SECONDARY_MEDIUM_WGSL } from "./gi_secondary_medium.js";
import { GI_SURFACE_CACHE_LOOKUP_WGSL } from "./gi_surface_cache.js";
import { LIGHT_ATTENUATION_WGSL } from "../light_attenuation.js";
import { GI_SCENE_RAY_WGSL } from "./gi_scene_query.js";
import { GI_SCENE_MATERIAL_WGSL,GI_SECONDARY_MATERIAL_WGSL } from "./gi_scene_material.js";
import { giWorldEnvironmentWgsl } from "./gi_world_environment.js";
import { LIGHTING_BRDF_TYPES_WGSL, LIGHTING_BRDF_MATH_WGSL } from "../lighting_brdf.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";

/** Actual captured forward-receiver arena; one binding shared by the producer
 * and each compute stage. Header/heads clear to zero. Records are appended as
 * true fragment winners, not as samples from the opaque depth behind them. */
export const GI_FORWARD_HEADER_WORDS = 64;
export const GI_FORWARD_HEAD_WORDS = 4;
export const GI_FORWARD_RECORD_WORDS = 36;
export const GI_FORWARD_RECORD_BYTES = GI_FORWARD_RECORD_WORDS * 4;
export const GI_FORWARD_RESULT_TEXELS = 6;
export const GI_FORWARD_MAGIC = 0x45464731;
export const GI_FORWARD_STATE = Object.freeze({ pending:0, disabled:1, ready:2 });
export function giForwardRecordBase(width: number, height: number): number {
  return Math.ceil((GI_FORWARD_HEADER_WORDS + GI_FORWARD_HEAD_WORDS * width * height) / 64) * 64;
}
export const GI_FORWARD_ARENA_WGSL = /* wgsl */ `
const FGI_HEADER:u32=64u;
const FGI_RECORD_WORDS:u32=36u;
const FGI_NULL:u32=0xffffffffu;
fn fgi_record_base(w:u32,h:u32)->u32 { return ((FGI_HEADER+4u*w*h+63u)/64u)*64u; }
fn fgi_record_word(i:u32)->u32 { return fgi_record_base(fgi_word(2u),fgi_word(3u))+i*FGI_RECORD_WORDS; }
fn fgi_read4(at:u32)->vec4u { return vec4u(fgi_word(at),fgi_word(at+1u),fgi_word(at+2u),fgi_word(at+3u)); }
fn fgi_readf(at:u32)->vec4f { return bitcast<vec4f>(fgi_read4(at)); }
fn fgi_count()->u32 { return min(fgi_word(0u),fgi_word(4u)); }
fn fgi_coord(i:u32,size:vec2u)->vec2i {return vec2i(i32(i%size.x),i32(i/size.x));}
fn fgi_rgb_valid(v:vec3f)->bool {return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
`;
export const GI_FORWARD_PUBLISH_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage,read_write> fgi_arena:array<atomic<u32>>;
fn fgi_word(i:u32)->u32{return atomicLoad(&fgi_arena[i]);}
@group(0) @binding(1) var heads:texture_storage_2d<rgba32uint,write>;
@group(0) @binding(2) var records:texture_storage_2d<rgba32uint,write>;
@group(0) @binding(3) var results:texture_storage_2d<rgba32float,write>;
${GI_FORWARD_ARENA_WGSL}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid:vec3u,@builtin(num_workgroups) groups:vec3u) {
 let i=gid.x+gid.y*groups.x*64u;
 let w=fgi_word(2u);let h=fgi_word(3u);let cap=fgi_word(4u);
 let hs=textureDimensions(heads);let rs=textureDimensions(records);let vs=textureDimensions(results);
 if i==0u {
   textureStore(heads,vec2i(0),vec4u(${GI_FORWARD_MAGIC}u,2u,w,h));
   textureStore(heads,fgi_coord(1u,hs),vec4u(fgi_word(6u),cap,fgi_word(8u),fgi_word(9u)));
 }
 if i<w*h {
   let row=fgi_read4(FGI_HEADER+i*4u);
   textureStore(heads,fgi_coord(i+2u,hs),vec4u(select(FGI_NULL,row.x-1u,row.x>0u),row.y,row.z,0u));
 }
 if i>=fgi_count() {return;}
 let p=fgi_record_word(i);
 textureStore(records,fgi_coord(i,rs),fgi_read4(p));
 let direct=fgi_readf(p+32u);
 let alpha=fgi_readf(p+4u).w;
 let b=i*6u;
 for(var j=0u;j<4u;j++){textureStore(results,fgi_coord(b+j,vs),vec4f(0.0));}
 // Authenticated zero-scattering source needs no ray and is independent of the world query. 
 if fgi_word(8u)==0u||((fgi_word(p+19u)&255u)==2u&&all(fgi_readf(p+20u).rgb==vec3f(0.0))&&all(fgi_readf(p+24u)==vec4f(0.0))){
   textureStore(results,fgi_coord(b,vs),vec4f(0.0,0.0,0.0,2.0));
 }
 textureStore(results,fgi_coord(b+4u,vs),direct);
 textureStore(results,fgi_coord(b+5u,vs),vec4f(alpha,0.0,0.0,0.0));
}
`;
export const GI_FORWARD_PREPARE_WGSL=/* wgsl */ `
@group(0) @binding(0) var<storage,read> fgi_arena:array<u32>;
fn fgi_word(i:u32)->u32{return fgi_arena[i];}
@group(0) @binding(1) var<storage,read_write> dispatch:array<u32>;
@group(0) @binding(2) var<uniform> wave:vec4u;
@compute @workgroup_size(1)
fn main(){
 let n=min(min(fgi_arena[0],fgi_arena[4])-min(wave.x,min(fgi_arena[0],fgi_arena[4])),wave.y);
 dispatch[0]=(n+31u)/32u;dispatch[1]=1u;dispatch[2]=1u;dispatch[3]=n;
 dispatch[4]=(n+63u)/64u;dispatch[5]=1u;dispatch[6]=1u;dispatch[7]=n;
 if arrayLength(&dispatch)>8u{dispatch[8]=u32(n>0u);dispatch[9]=1u;dispatch[10]=1u;dispatch[11]=0u;}
}
`;
/** Actual count gated legacy material output clear, not admitted-prefix
 * buffer clear for each empty capacity wave. */
export const GI_FORWARD_MATERIAL_CLEAR_WGSL=/* wgsl */ `
@group(0) @binding(0) var<storage,read_write> words:array<vec4u>;
@group(0) @binding(1) var<uniform> actual:vec4u;
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id:vec3u){
 if id.x>=actual.w||id.x*3u+2u>=arrayLength(&words){return;}
 let at=id.x*3u;words[at]=vec4u(0u);words[at+1u]=vec4u(0u);words[at+2u]=vec4u(0u);
}
`;
export const FGI_SAMPLING_WGSL=/* wgsl */ `
const FGI_PI:f32=3.14159265358979323846;
fn fgi_hash(x:u32)->u32{
 var h=x;h=(h^(h>>16u))*0x7feb352du;h=(h^(h>>15u))*0x846ca68bu;return h^(h>>16u);
}
fn fgi_rand(x:u32)->f32{return (f32(fgi_hash(x)>>9u)+0.5)*(1.0/8388608.0);}
fn fgi_basis(n:vec3f)->mat3x3f{
 let axis=select(vec3f(0.0,0.0,1.0),vec3f(0.0,1.0,0.0),abs(n.z)>0.999);
 let t=normalize(cross(axis,n));return mat3x3f(t,cross(n,t),n);
}
fn fgi_finite_normal(n:vec3f)->bool{let d=dot(n,n);return d>0.999&&d<1.001;}
fn fgi_valid_receiver(p:u32)->bool{
 let r=fgi_readf(p+12u);let wo=fgi_readf(p+16u);let geom=fgi_readf(p+8u);
 let flag=fgi_word(p+19u)&255u;
 return (flag==1u||flag==2u)&&fgi_finite_normal(r.xyz)&&fgi_finite_normal(wo.xyz)&&
  fgi_finite_normal(geom.xyz)&&dot(wo.xyz,geom.xyz)>0.0&&dot(wo.xyz,r.xyz)>0.0&&
  r.w>=0.0&&r.w<=1.0&&fgi_rgb_valid(fgi_readf(p+20u).rgb)&&fgi_rgb_valid(fgi_readf(p+24u).rgb);
}
fn fgi_diffuse_only(p:u32)->bool{
 let f=fgi_readf(p+24u);return all(f==vec4f(0.0));
}
// Full-support NDF reflection + cosine mixture. Reject below geometric
// horizon as a measured zero contribution, never resample the proposal.
fn fgi_sample(p:u32)->vec3f{
 let n=fgi_readf(p+12u).xyz;let v=fgi_readf(p+16u).xyz;
 let k=fgi_read4(p);let seed=fgi_hash(k.y^fgi_hash(k.z)^fgi_hash(k.w)^fgi_hash(fgi_word(p+4u))^fgi_hash(fgi_word(p+5u))^fgi_hash(fgi_word(p+6u))^fgi_hash(fgi_word(6u)));
 let a=fgi_rand(seed);let b=fgi_rand(seed^0x9836f51du);let c=fgi_rand(seed^0x624c7afdu);
 let phi=2.0*FGI_PI*c;let basis=fgi_basis(n);
 if fgi_diffuse_only(p)||a<0.5 {
   let r=sqrt(b);return normalize(basis*vec3f(r*cos(phi),r*sin(phi),sqrt(1.0-b)));
 }
 let rough=fgi_readf(p+12u).w; let alpha=max(rough*rough,1.0e-4);
 let tanSq=alpha*alpha*b/(1.0-b);let z=inverseSqrt(1.0+tanSq);let r=sqrt(max(1.0-z*z,0.0));
 let h=normalize(basis*vec3f(r*cos(phi),r*sin(phi),z));
 return normalize(reflect(-v,h));
}
fn fgi_pdf(p:u32,l:vec3f)->f32{
 let n=fgi_readf(p+12u).xyz;let v=fgi_readf(p+16u).xyz;
 let nl=max(dot(n,l),0.0);let pd=nl/FGI_PI;
 if fgi_diffuse_only(p){return pd;}
 let hv=v+l;let h2=dot(hv,hv);var ps=0.0;
 if h2>1.0e-20 {
   let h=hv*inverseSqrt(h2);let nh=max(dot(n,h),0.0);let vh=dot(v,h);
   if nh>0.0&&vh>0.0 {
       let rough=fgi_readf(p+12u).w;let alpha=max(rough*rough,1.0e-4);
       let a2=alpha*alpha;let tangent=h-n*nh;let denom=dot(tangent,tangent)+a2*nh*nh;
       let d=a2/(FGI_PI*denom*denom);
       ps=d*nh/(4.0*vh);
   }
 }
 return 0.5*(pd+ps);
}
`;
export const GI_FORWARD_GENERATE_WGSL=/* wgsl */ `
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<storage,read> fgi_arena:array<u32>;
fn fgi_word(i:u32)->u32{return fgi_arena[i];}
@group(0) @binding(1) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(2) var<uniform> wave:vec4u;
@group(0) @binding(3) var<storage,read_write> primaryOrigins:array<vec4f>;
${GI_FORWARD_ARENA_WGSL}
${FGI_SAMPLING_WGSL}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=arrayLength(&rays){return;}
 var ray:GiSceneRay;
 var origin=vec4f(0.0);
 let recordIndex=wave.x+i;
 if i<wave.y&&recordIndex<fgi_count() {
   let p=fgi_record_word(recordIndex);
   origin=vec4f(fgi_readf(p+4u).xyz,1.0);
   if fgi_valid_receiver(p)&&(fgi_word(p+19u)&255u)==1u&&fgi_readf(p+28u).w==1.0 {
     let g=fgi_readf(p+8u);
     let l=fgi_sample(p);
     if dot(l,g.xyz)>0.0&&dot(l,fgi_readf(p+12u).xyz)>0.0 {
       // Actual receiver and real sampled ray. rules.y bit1 marks incomplete
       // far-domain as unknown, rather than assigning an unproven sky miss.
       ray.originNear=vec4f(fgi_readf(p+4u).xyz+g.xyz*0.0005,0.0005);
       ray.directionFar=vec4f(l,512.0);
       ray.rules=vec4u(4u,11u,bitcast<u32>(max(g.w,0.0001)),0u);
     }
   }
 }
 rays[i]=ray;primaryOrigins[i]=origin;
}
`;
/** Private compact continuation per original forward record wave. */
export const GI_FORWARD_PATH_BYTES=64;
export function giForwardPathBytes(dielectric=false,medium=false):number{return GI_FORWARD_PATH_BYTES+(dielectric?GI_SECONDARY_MEDIUM_BYTES:0)+(medium?96:0);}
export function giForwardPathWgsl(dielectric=false,medium=false):string{return /* wgsl */ `
${dielectric?GI_SECONDARY_MEDIUM_WGSL:""}
struct FgiPath {state:vec4u,local:vec4f,throughput:vec4f,position:vec4f${dielectric?",medium:GiPathMedium":""}${medium?",segmentS:vec4f,segmentT:vec4f,skySource:vec4f,eventPosition:vec4f,eventCoeff:vec4f,eventDirection:vec4f":""}}
`;}
export const GI_FORWARD_PATH_WGSL=giForwardPathWgsl(false);
/** Shared actual receiver BRDF and current ray proposal. Both first terminal
 * and secondary solved radiance use this one un-preexposed response. */
export const FGI_RECEIVER_RESPONSE_WGSL=/* wgsl */ `
struct FgiReceiverResponse {d:vec3f,s:vec3f,valid:bool}
fn fgi_receiver_response(p:u32,l:vec3f,incoming:vec3f)->FgiReceiverResponse{
 let n=fgi_readf(p+12u).xyz;let g=fgi_readf(p+8u).xyz;let wo=fgi_readf(p+16u).xyz;
 if !fgi_rgb_valid(incoming){return FgiReceiverResponse(vec3f(0.0),vec3f(0.0),false);}
 if dot(l,g)<=0.0||dot(l,n)<=0.0{return FgiReceiverResponse(vec3f(0.0),vec3f(0.0),true);}
 let pdf=fgi_pdf(p,l);if !(pdf>0.0&&pdf<=3.402823466e38){return FgiReceiverResponse(vec3f(0.0),vec3f(0.0),false);}
 var m:StandardMaterial;
 m.diffuse=fgi_readf(p+20u).rgb;m.roughness=fgi_readf(p+12u).w;m.diffuseRoughness=fgi_readf(p+20u).w;
 let f0=fgi_readf(p+24u);m.specularF0=f0.rgb;m.specularF90=f0.w;
 m.energyCompensation=fgi_readf(p+28u).rgb;m.f82Tint=vec3f(1.0);
 let geom=SurfaceGeometry(n,g,fgi_readf(p+4u).xyz,wo);let response=prepare_direct_physical(l,geom,m);
 let d=incoming*(response.diffuse*RECIPROCAL_PI*response.no_l/pdf);
 let s=incoming*(response.specular*response.no_l/pdf);
 return FgiReceiverResponse(d,s,fgi_rgb_valid(d)&&fgi_rgb_valid(s)&&fgi_rgb_valid(d+s));
}
`;
export function giForwardShadeWgsl(physical:boolean,cache:boolean,sourceGrid=false,phase:"plain"|"primary"|"secondary"|"generic-primary"|"generic-secondary"="plain",dielectric=false,medium=false):string{
 const generic=phase==="generic-primary"||phase==="generic-secondary";
 const primary=phase==="primary"||phase==="generic-primary";
 const secondary=phase==="secondary"||phase==="generic-secondary";
 return /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${phase!=="plain"?GI_SECONDARY_MATERIAL_WGSL:""}
${cache?GI_SURFACE_CACHE_LOOKUP_WGSL:""}
${giWorldEnvironmentWgsl(physical)}
${sourceGrid?`
${LIGHT_ATTENUATION_WGSL}
struct FgiGrid {origin:vec4i,counts:vec4u}
struct FgiGridLight {posOrDirType:vec4f,colorRange:vec4f,spotDirCone:vec4f,penumbraRadius:vec4f}
@group(3) @binding(0) var<uniform> sourceGrid:FgiGrid;
@group(3) @binding(1) var<storage,read> sourceRecords:array<FgiGridLight>;
@group(3) @binding(2) var<storage,read> sourceData:array<u32>;
fn fgi_source_matches_placement(rec:FgiGridLight,hitP:vec3f)->bool{
 let dir=rec.spotDirCone.xyz;let right=rec.penumbraRadius.xyz;let up=cross(dir,right);
 let h=hitP-rec.posOrDirType.xyz;let tolerance=0.0001+length(hitP)*1.0e-6;
 return abs(dot(h,dir))<=tolerance&&abs(dot(h,right))<=abs(rec.spotDirCone.w)+tolerance&&abs(dot(h,up))<=rec.penumbraRadius.w+tolerance;
}
// Evaluates analytic emitter surface radiance Le intersected along a Dirac
// delta ray segment (0, lim]. Returns vec4f(totalLe, 1.0) on exact evaluation,
// or vec4f(0.0, 0.0, 0.0, -1.0) when a singular directional overlap or active
// heterogeneous gas segment lacks a finite closed-form density.
fn fgi_delta_source_eval(ray:GiSceneRay,hit:GiSceneHit,gasActive:bool)->vec4f{
 let lim=select(ray.directionFar.w,hit.surface.x,hit.identity.x==1u);let p=ray.originNear.xyz;let d=ray.directionFar.xyz;
 var totalLe=vec3f(0.0);
 for(var i=0u;i<min(sourceGrid.counts.x,arrayLength(&sourceRecords));i++){
   let src=sourceRecords[i];let kind=light_grid_decode_tag(src.posOrDirType.w)&3u;
   if !any(src.colorRange.xyz>vec3f(0.0))&&!light_grid_has_authored_sky(src.posOrDirType.w){continue;}
   if kind==2u{if hit.identity.x==0u&&dot(normalize(src.posOrDirType.xyz),d)>0.9999999{return vec4f(0.0,0.0,0.0,-1.0);}continue;}
   let quadraticSmooth=light_grid_quadratic_smooth(&sourceData,src.posOrDirType.w);
   if kind<2u{
     let r=max(0.0,src.penumbraRadius.y);
     // Singular 0-radius point lights have zero solid-angle measure.
     if !(r>0.0){continue;}
     let centerDistance=length(src.posOrDirType.xyz-p);
     let tHit=light_finite_sphere_ray_hit_t(p,d,src.posOrDirType.xyz,r,quadraticSmooth);
     if !(tHit>0.0&&tHit<=lim){continue;}
     var le=light_finite_sphere_delta_le(centerDistance,tHit,src.colorRange.xyz,r,src.colorRange.w,quadraticSmooth);
     if kind==1u{le*=light_get_spot_attenuation(src.spotDirCone.w,src.penumbraRadius.x,dot(-d,src.spotDirCone.xyz));}
     if !any(le>vec3f(0.0)){continue;}
     if gasActive{return vec4f(0.0,0.0,0.0,-1.0);}
     if !all(le>=vec3f(0.0))||!all(le<=vec3f(3.402823466e38)){return vec4f(0.0,0.0,0.0,-1.0);}
     totalLe+=le;continue;
   }
   let n=src.spotDirCone.xyz;let two=src.spotDirCone.w<0.0;
   let halfW=abs(src.spotDirCone.w);let halfH=src.penumbraRadius.w;
   let a=dot(d,n);if abs(a)<=1.0e-8||(!two&&a>=0.0){continue;}
   let t=dot(src.posOrDirType.xyz-p,n)/a;let q=p+d*t;
   if t>0.0&&t<=lim&&fgi_source_matches_placement(src,q){
     // An actual authored terminal hit with the same placement consumes full
     // Le along the delta branch, no duplicated analytic contribution.
     let idx=light_grid_authored_coverage_record(&sourceData,sourceGrid.origin.w,hit.identity.z,hit.geometry.z);
     if hit.identity.x==1u&&idx==i&&light_grid_has_authored_sky(src.posOrDirType.w)&&abs(t-lim)<0.001{continue;}
     let right=src.penumbraRadius.xyz;let up=cross(n,right);let rel=p-src.posOrDirType.xyz;
     var window=1.0;
     if src.colorRange.w>0.0&&src.colorRange.w<1.0e18{
       let nearest=src.posOrDirType.xyz+right*clamp(dot(rel,right),-halfW,halfW)+up*clamp(dot(rel,up),-halfH,halfH);
       let ratio=dot(nearest-p,nearest-p)/(src.colorRange.w*src.colorRange.w);
       let w=max(0.0,1.0-ratio*ratio);window=w*w;
     }
     let factor=window*light_quadratic_smooth_factor(t*t,quadraticSmooth);
     if !(factor>0.0){continue;}
     let area=4.0*halfW*halfH;
     if !(area>0.0)||gasActive{return vec4f(0.0,0.0,0.0,-1.0);}
     var le=src.colorRange.xyz*(factor/(area*3.141592653589793*select(1.0,2.0,two)));
     if light_grid_has_authored_sky(src.posOrDirType.w){
       le=light_grid_authored_sky_le(&sourceData,src.posOrDirType.w,-d,n)*factor;
     }
     if !all(le>=vec3f(0.0))||!all(le<=vec3f(3.402823466e38)){return vec4f(0.0,0.0,0.0,-1.0);}
     totalLe+=le;
   }
 }
 if !all(totalLe>=vec3f(0.0))||!all(totalLe<=vec3f(3.402823466e38)){return vec4f(0.0,0.0,0.0,-1.0);}
 return vec4f(totalLe,1.0);
}
fn fgi_source_partition(hit:GiSceneHit,receiver:vec3f,hitP:vec3f)->f32{
 let index=light_grid_authored_coverage_record(&sourceData,sourceGrid.origin.w,hit.identity.z,hit.geometry.z);
 if index>=sourceGrid.counts.x||index>=arrayLength(&sourceRecords)||!fgi_source_matches_placement(sourceRecords[index],hitP){
   // An unmatched terminal is FULL indirect only after proving it lies on
   // no actually represented directional-emitter proposal. Ambiguous source
   // coverage is pending, never double-counted or silently deleted.
   for(var i=0u;i<min(sourceGrid.counts.x,arrayLength(&sourceRecords));i++){
     let candidate=sourceRecords[i];
     if light_grid_has_authored_sky(candidate.posOrDirType.w)&&fgi_source_matches_placement(candidate,hitP){return -1.0;}
   }
   return 0.0;
 }
 let rec=sourceRecords[index];let dir=rec.spotDirCone.xyz;let right=rec.penumbraRadius.xyz;let up=cross(dir,right);
 let delta=hitP-receiver;let dist2=dot(delta,delta);
 if dist2<=1e-12||dot(-delta,dir)<=0.0{return 0.0;}
 let range=rec.colorRange.w;var window=1.0;
 if range>0.0&&range<1e18{
   let rel=receiver-rec.posOrDirType.xyz;
   let closest=rec.posOrDirType.xyz+right*clamp(dot(rel,right),-abs(rec.spotDirCone.w),abs(rec.spotDirCone.w))+up*clamp(dot(rel,up),-rec.penumbraRadius.w,rec.penumbraRadius.w);
   let r=length(closest-receiver)/range;let w=max(0.0,1.0-r*r*r*r);window=w*w;
 }
 return window*light_quadratic_smooth_factor(dist2,light_grid_quadratic_smooth(&sourceData,rec.posOrDirType.w));
}
`:""}
const PI:f32=3.14159265358979323846;
const RECIPROCAL_PI:f32=1.0/PI;
const EPSILON:f32=1.0e-6;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
struct GpuPrimitiveTypeTable { direction:vec3f,color:vec3f,radius:f32,distance:f32 }
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${generic?`@group(0) @binding(0) var<uniform> genericCount:vec4u;`:`
@group(0) @binding(0) var<storage,read_write> fgi_arena:array<atomic<u32>>;
fn fgi_word(i:u32)->u32{return atomicLoad(&fgi_arena[i]);}
`}
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(3) var<storage,read> materials:array<GiSceneMaterial>;
@group(0) @binding(4) var<uniform> wave:vec4u;
${generic?`@group(0) @binding(5) var<storage,read_write> outgoing:array<vec4f>;`:`@group(0) @binding(5) var results:texture_storage_2d<rgba32float,write>;`}
${phase!=="plain"?`${giForwardPathWgsl(dielectric,medium)}
@group(0) @binding(6) var<storage,read_write> paths:array<FgiPath>;`:""}
${primary?`@group(0) @binding(7) var<storage,read> exactMaterials:array<GiSecondaryMaterial>;`:""}
${primary&&generic?`@group(0) @binding(8) var<storage,read> primaryOrigins:array<vec4f>;`:""}
${secondary?`@group(0) @binding(7) var<storage,read> pathMap:array<u32>;
@group(0) @binding(8) var<uniform> secondaryCount:vec4u;
@group(0) @binding(9) var<storage,read> exactMaterials:array<GiSecondaryMaterial>;`:""}
${generic?`
fn fgi_rgb_valid(v:vec3f)->bool{return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
fn generic_publish(index:u32,rgb:vec3f){if fgi_rgb_valid(rgb){outgoing[index]=vec4f(rgb,2.0);paths[index].state.x=2u;}}
`:`
${GI_FORWARD_ARENA_WGSL}
${FGI_SAMPLING_WGSL}
${FGI_RECEIVER_RESPONSE_WGSL}
fn fgi_publish(recordIndex:u32,d:vec3f,s:vec3f){
 if !fgi_rgb_valid(d)||!fgi_rgb_valid(s)||!fgi_rgb_valid(d+s){return;}
 let size=textureDimensions(results);let b=6u*recordIndex;
 textureStore(results,fgi_coord(b+1u,size),vec4f(d,0.0));
 textureStore(results,fgi_coord(b+2u,size),vec4f(s,0.0));
 textureStore(results,fgi_coord(b,size),vec4f(d+s,2.0));
 ${phase!=="plain"?`paths[recordIndex-wave.x].state.x=2u;`:""}
}
`}
struct FgiIncident {
  rgb: vec3f,
  ready: bool,
  cachedIndirect: bool,
}
${
  cache && generic
    ? `fn fgi_sample_sharc_indirect_2x2(p: vec3f, n: vec3f, baseAxis: u32, baseLod: u32) -> vec4f {
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(baseLod));
  let posCell = p / s;
  let baseCell = vec3i(floor(posCell));
  let nAxis = min(baseAxis >> 1u, 2u);
  let uAxis = select(0u, 1u, nAxis == 0u);
  let vAxis = select(2u, 1u, nAxis == 2u);
  let posN = posCell[nAxis];
  let n0 = i32(floor(posN));
  let nAlt = n0 + select(1, -1, (posN - f32(n0)) < 0.5);
  let uF = posCell[uAxis] - 0.5;
  let vF = posCell[vAxis] - 0.5;
  let u0 = i32(floor(uF));
  let v0 = i32(floor(vF));
  let fu = uF - f32(u0);
  let fv = vF - f32(v0);
  let planeTol = min(0.55 * s, 0.20);
  var acc = vec3f(0.0);
  var wSum = 0.0;
  let tapMax = select(4u, 0u, baseLod > 4u);
  for (var tap = 0u; tap < tapMax; tap++) {
    let du = i32(tap & 1u);
    let dv = i32(tap >> 1u);
    let bw = select(1.0 - fu, fu, du == 1) * select(1.0 - fv, fv, dv == 1);
    if (bw <= 1.0e-3) {
      continue;
    }
    var c = baseCell;
    c[nAxis] = n0;
    c[uAxis] = u0 + du;
    c[vAxis] = v0 + dv;
    var slot = gi_surface_cache_find_ready_readonly_cell(c, baseAxis, baseLod);
    if (slot < 0) {
      c[nAxis] = nAlt;
      slot = gi_surface_cache_find_ready_readonly_cell(c, baseAxis, baseLod);
    }
    if (slot >= 0) {
      let uSlot = u32(slot);
      let g = gi_surface_cache_read_geometry(uSlot);
      let ind = gi_surface_cache_read_indirect_solver(uSlot);
      if (dot(g.normal, n) >= 0.80 && abs(dot(g.position - p, n)) <= planeTol && ind.w >= 0.95) {
        acc += max(ind.xyz, vec3f(0.0)) * bw;
        wSum += bw;
      }
    }
  }
  if (wSum >= 0.15) {
    return vec4f(acc / wSum, wSum);
  }
  for (var coarseStep = 1u; coarseStep <= 2u; coarseStep++) {
    let coarseLod = baseLod + coarseStep;
    if (coarseLod > 4u) {
      break;
    }
    let slot = gi_surface_cache_find_ready_readonly_at_lod(p, baseAxis, coarseLod);
    if (slot >= 0) {
      let uSlot = u32(slot);
      let g = gi_surface_cache_read_geometry(uSlot);
      let ind = gi_surface_cache_read_indirect_solver(uSlot);
      let coarseTol = min(0.55 * GI_SURFACE_CACHE_S0 * exp2(f32(coarseLod)), 0.20);
      if (dot(g.normal, n) >= 0.85 && abs(dot(g.position - p, n)) <= coarseTol && ind.w >= 0.95) {
        return vec4f(max(ind.xyz, vec3f(0.0)), 0.5);
      }
    }
  }
  return vec4f(0.0);
}`
    : ""
}
fn fgi_incident(
  ray: GiSceneRay,
  hit: GiSceneHit,
  mat: GiSceneMaterial,
  receiver: vec3f,
  lane: u32,
  delta: bool,
  inVacuum: bool
) -> FgiIncident {
 if hit.identity.x==0u {
   ${physical?`// A coincident delta BSDF and delta directional source lacks a
   // finite-density direct sample. Preserve the existing typed directional
   // overlap policy instead of treating that singular source as sky black.
   if delta&&(wave.w&16u)!=0u&&atmosphere.ground_sun_transmittance.w>0.5&&atmosphere.solar_disabled==0u&&any(atmosphere.sun_irradiance>vec3f(0.0))&&dot(normalize(atmosphere.sun_direction_world),ray.directionFar.xyz)>0.9999999{return FgiIncident(vec3f(0.0),false,false);}`:""}
   // Actual authored/none source explicitly owns the raw escape map, even
   // while its separate directional Sun or gas parameters remain bound.
   ${generic?'if (wave.w&2048u)!=0u{return FgiIncident(sample_native_environment_mip(environment_map,ray.directionFar.xyz,0u),true,false);}':""}
   return FgiIncident(gi_environment(ray.originNear.xyz,ray.directionFar.xyz),true,false);
 }
 if hit.identity.x!=1u||hit.attributes.geometric.w==0.0||mat.diffuse.w<=0.0 {return FgiIncident(vec3f(0.0),false,false);}
 if (hit.identity.w & ${GPU_INSTANCE_FLAGS.Transparent}u)!=0u{return FgiIncident(vec3f(0.0),false,false);}
 ${phase!=="plain"?`
 let full=exactMaterials[lane];
 let kind=bitcast<u32>(full.glossy.w);
 // A physically qualified base/independent zero-scattering material is
 // terminal by its actual closure, not by an authored sky name or tag.
 // Positive extensions/dielectric are never inferred from base zeros.
 let zeroScatter=full.energy.w==1.0&&kind<=2u&&all(full.diffuse.rgb==vec3f(0.0))&&all(full.specular==vec4f(0.0));
 let terminal=full.energy.w==2.0||zeroScatter;
 let terminalUnlit=full.energy.w==2.0&&kind==4u;
 let lambert=full.energy.w==1.0&&(kind==1u||kind==2u||(kind==0u&&full.diffuse.w==0.0))&&all(full.specular==vec4f(0.0));
 let materialDiffuse=full.diffuse.rgb;let materialNormal=full.normal.xyz;let materialEmission=full.emission.rgb;
 `:`
 let tag=bitcast<u32>(mat.emission.w);
 let terminal=tag==0xc0000000u&&mat.diffuse.w==GI_MATERIAL_RAY_DEPENDENT;
 let terminalUnlit=false;
 let lambert=(tag&0x10000000u)!=0u&&mat.diffuse.w==GI_MATERIAL_CACHEABLE;
 let materialDiffuse=mat.diffuse.rgb;let materialNormal=mat.normal.xyz;let materialEmission=mat.emission.rgb;
 `}
 // Existing Native exact directionally-evaluated terminal sky.
 if terminal{
   if terminalUnlit||delta{return FgiIncident(materialEmission,true,false);}
   ${sourceGrid?`let hitP=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
   let fraction=fgi_source_partition(hit,receiver,hitP);
   if fraction>=0.0&&fraction<=1.0{return FgiIncident(materialEmission*(1.0-fraction),true,false);}`:`if (wave.w&1u)==0u{return FgiIncident(materialEmission,true,false);}`}
 }
 ${cache?`
 // Only actual source-chart Lambert irradiance with current exact hit
 // provenance. No cached outgoing-direction radiance; no nearby identity
 // substitution or fallback to unrelated opaque receiver support.
 if lambert&&(wave.w&16u)==0u{
   let p=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
   let n=materialNormal;let found=gi_surface_cache_lookup_existing(p,n);
   if found.found&&gi_surface_cache_source_matches(found.slot,hit.identity,hit.geometry,wave.z){
     let slot=found.slot;let life=atomicLoad(&gi_surface_cache_life[slot]);
     let g=gi_surface_cache_read_geometry(slot);let cell=gi_surface_cache_read_material(slot);
     let tolerance=0.5/255.0+1.0e-6;
     // Strict spatial support: source footprint may cover the cache sample,
     // but a plane match alone cannot justify a displaced irradiance field.
     let footprint=min(0.001,max(1.0e-6,bitcast<f32>(ray.rules.z)*0.25));
     if (life&GI_SURFACE_CACHE_STALE_DIRECT)==0u&&dot(g.normal,n)>0.9999&&length(g.position-p)<=footprint&&
        all(abs(cell.albedo-materialDiffuse)<=vec3f(tolerance))&&(cell.baseDisabled||cell.independentKind!=0u)&&all(cell.f0==vec3f(0.0)) {
       let ind=gi_surface_cache_source_incident(slot);let loc=gi_surface_cache_read_local(slot);
       // This source-qualified indirect witness is independent actual complete
       // bounce tuples. The local field is separately current/direct-ready;
       // physical Sun/Moon always uses the actual secondary source path.
       if ind.w>0.0&&((wave.w&2u)==0u||loc.w>0.0){
         let currentLocal=select(vec3f(0.0),loc.xyz,(wave.w&2u)!=0u);
         let incoming=ind.xyz+currentLocal;
         if fgi_rgb_valid(incoming){
           atomicOr(&gi_surface_cache_life[slot],GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
           return FgiIncident(materialEmission+materialDiffuse*RECIPROCAL_PI*incoming,true,false);
         }
       }
     }
   }
 }
 ${
   generic
     ? `
 // W4 demand-driven secondary multi-bounce radiance sharing:
 // Pure read-only reuse (zero cell creation and zero life-word writes, so
 // secondary transport never dilutes GiSurfaceCache's primary update queue).
 // - On non-delta secondary bounces (depth >= 1, !delta), terminates directly
 //   with full SHaRC 2.0 (eSun + eLoc + ind.xyz) + emission.
 // - On primary reflection/glass hits (depth 0) or sharp delta bounces
 //   (e.g. exiting clear glass onto an opaque matte room surface), preserves
 //   100% pixel-exact hit-point NEE direct lighting & shadows in p.direct /
 //   p.continuedDirect, and hands off certified multi-bounce indirect (ind.xyz)
 //   to p.seed / p.continuedSeed to eliminate multi-bounce diffuse tail waves.
 if (
   inVacuum &&
   wave.x >= 24u &&
   full.energy.w == 1.0 &&
   full.emission.w >= 0.0 &&
   full.emission.w <= 1.0 &&
   kind == 0u &&
   full.normal.w >= 0.50 &&
   all(full.specular.rgb <= vec3f(0.08)) &&
   (all(materialEmission == vec3f(0.0)) || (wave.w & 1u) == 0u)
 ) {
   let p = ray.originNear.xyz + ray.directionFar.xyz * hit.surface.x;
   let n = materialNormal;
   let rawGeomN = hit.attributes.geometric.xyz;
   let geomLen2 = dot(rawGeomN, rawGeomN);
   let unitGeomN = select(n, rawGeomN * inverseSqrt(geomLen2), geomLen2 > 1.0e-12);
   let lookupN = select(-unitGeomN, unitGeomN, dot(unitGeomN, -ray.directionFar.xyz) >= 0.0);
   let distCam = length(p - gi_surface_cache_world.referenceCamera.xyz);
   let baseLod = u32(clamp(floor(log2(max(distCam, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0)), 0.0, 4.0));
   let baseAxis = gi_surface_cache_axis(lookupN);
   let aoVis = clamp(full.emission.w, 0.0, 1.0);
   var aoHemiScale = 1.0;
   if (aoVis < 0.99) {
     let omAo = max(1.0000001 - aoVis, 1.0e-7);
     let aoInv = inverseSqrt(omAo);
     let aoUc = clamp(sqrt(omAo) - 0.1, 0.0, 1.0);
     let aoUc2 = aoUc * aoUc;
     aoHemiScale = clamp((1.0 - aoUc2) + aoInv * aoUc2 * ((2.0 / 3.0) * aoUc + 0.1), 0.0, 1.0);
   }
   let noV = saturate(dot(n, -ray.directionFar.xyz));
   var hemiAlbedo = materialDiffuse;
   if (full.specular.w > 0.0 || any(full.specular.rgb > vec3f(0.0))) {
     let diffTrans = openpbr_dielectric_diffuse_trans(
       full.specular.rgb,
       vec3f(0.0),
       noV,
       full.normal.w,
       false,
       false,
       full.specular.w
     );
     let rClamped = clamp(full.normal.w, 0.002, 1.0);
     let r2 = rClamped * rClamped;
     let omv = 1.0 - noV;
     let omv5 = (omv * omv) * (omv * omv) * omv;
     let eNum = max(
       3.8718 - 4.53598 * noV - 8.20863 * rClamped + 16.22648 * noV * rClamped - 3.50057 * noV * noV + 4.36717 * r2,
       0.0
     );
     let eDen = max(1.0 + 1.03728 * noV + 2.49429 * rClamped, 0.1);
     let eGgx = clamp(1.0 / (1.0 + r2 * (eNum / eDen)), 0.25, 1.0);
     let fcDen = max(
       1.0 +
         rClamped * (-0.51682 + 4.28871 * rClamped + 16.67636 * r2 - 2.2332 * noV - 16.02292 * noV * rClamped) +
         0.328 * (rClamped * sqrt(rClamped)) / (noV + 0.05735),
       1.0
     );
     let fc = clamp(omv5 / fcDen, 0.0, eGgx);
     let f0 = clamp(full.specular.rgb, vec3f(0.0), vec3f(1.0));
     let f90 = clamp(full.specular.w, 0.0, 1.0);
     let eSs = select(f0 * (eGgx - fc) + vec3f(f90 * fc), mix(vec3f(fc), vec3f(eGgx), f0), f90 == 1.0);
     let specHemi = clamp(eSs * full.energy.rgb, vec3f(0.0), vec3f(1.0));
     hemiAlbedo = clamp(materialDiffuse * diffTrans + specHemi, vec3f(0.0), vec3f(1.0));
   }
   hemiAlbedo *= aoHemiScale;
   ${
     secondary
       ? `if (!delta && (wave.w & 64u) == 0u) {
     var queryLod = baseLod;
     var readySlot = gi_surface_cache_find_ready_readonly_at_lod(p, baseAxis, baseLod);
     if (readySlot < 0 && baseLod < 4u) {
       readySlot = gi_surface_cache_find_ready_readonly_at_lod(p, baseAxis, baseLod + 1u);
       if (readySlot >= 0) {
         queryLod = baseLod + 1u;
       }
     }
     if (readySlot >= 0) {
       let slot = u32(readySlot);
       let lifeWord = atomicLoad(&gi_surface_cache_life[slot]);
       let cellSize = GI_SURFACE_CACHE_S0 * exp2(f32(queryLod));
       let cellGeom = gi_surface_cache_read_geometry(slot);
       let cellMat = gi_surface_cache_read_material(slot);
       let ind = gi_surface_cache_read_indirect_solver(slot);
       let loc = gi_surface_cache_read_local(slot);
       let sunWord = gi_surface_cache_sun[slot];
       let sunVal = gi_surface_cache_unpack_sun(sunWord);
       let hasSunIrr = (wave.w & 16u) != 0u && any(gi_surface_cache_world.sunIrradiance.xyz > vec3f(0.0));
       let sunOk = !hasSunIrr || (sunWord >> 16u) != 0u;
       let moonClear = ${
         physical
           ? "atmosphere.ground_sun_transmittance.w > 0.5 || (wave.w & 16u) == 0u || !any(atmosphere_moon_direct_irradiance(p, atmosphere, transmittance, atmosphere_sampler) > vec3f(0.0))"
           : "true"
       };
       let locOk = (wave.w & 2u) == 0u || loc.w > 0.0;
       if (
         (lifeWord & GI_SURFACE_CACHE_STALE_DIRECT) == 0u &&
         cellMat.independentKind == 0u &&
         dot(cellGeom.normal, lookupN) >= 0.90 &&
         dot(cellGeom.normal, n) >= 0.25 &&
         abs(dot(cellGeom.position - p, cellGeom.normal)) <= min(0.55 * cellSize, 0.16) &&
         ind.w >= 3.95 &&
         sunOk &&
         moonClear &&
         locOk
       ) {
         let eSun = select(
           vec3f(0.0),
           gi_surface_cache_world.sunIrradiance.xyz * sunVal.x * max(dot(n, gi_surface_cache_world.sunDirection.xyz), 0.0),
           hasSunIrr
         );
         let eLoc = select(vec3f(0.0), loc.xyz, (wave.w & 2u) != 0u);
         let totalIrr = eSun + eLoc + ind.xyz;
         let cachedLo = materialEmission + hemiAlbedo * RECIPROCAL_PI * totalIrr;
         if (fgi_rgb_valid(totalIrr) && fgi_rgb_valid(cachedLo)) {
           return FgiIncident(cachedLo, true, false);
         }
       }
     }
   }`
       : ""
   }
   if (dot(lookupN, n) >= 0.25) {
     let sampledInd = fgi_sample_sharc_indirect_2x2(p, lookupN, baseAxis, baseLod);
     if (sampledInd.w >= 0.15) {
       let cachedInd = hemiAlbedo * RECIPROCAL_PI * sampledInd.xyz;
       if (fgi_rgb_valid(sampledInd.xyz) && fgi_rgb_valid(cachedInd)) {
         return FgiIncident(cachedInd, false, true);
       }
     }
   }
 }
`
     : ""
 }
`:""}

 return FgiIncident(vec3f(0.0),false,false);
}
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id:vec3u){
 ${generic?`
 let lane=id.x;if lane>=genericCount.w||lane>=wave.y{return;}
 ${secondary?`
 if lane>=arrayLength(&pathMap){return;}let index=pathMap[lane];
 if index>=wave.y||index>=arrayLength(&paths)||index>=arrayLength(&outgoing){return;}
 let path=paths[index];if path.state.x!=1u||path.local.w!=1.0||(path.throughput.w!=1.0&&path.throughput.w!=2.0){return;}
 // Intermediate medium requires true common physical T/S. Until its
 // qualified product is available, no clear/black substitution.
 ${medium?"if path.segmentS.w==3.0||(path.segmentS.w!=1.0&&path.segmentS.w!=2.0)||path.segmentT.w!=path.segmentS.w{return;}":"if (wave.w&64u)!=0u{return;"+"}"}
 let ray=rays[lane];let hit=hits[lane];
 var pathLocal=path.local.rgb;
 if path.throughput.w==2.0{
   ${sourceGrid?`let deltaGas=${medium?"path.segmentS.w!=1.0||(wave.w&64u)!=0u":"(wave.w&64u)!=0u"}||${dielectric?"path.medium.header.x>0u":"false"};
   let deltaEval=fgi_delta_source_eval(ray,hit,deltaGas);
   if deltaEval.w<0.0{paths[index].state.x=3u;return;}
   if any(deltaEval.xyz>vec3f(0.0)){
     let nextLocal=pathLocal+path.throughput.rgb*deltaEval.xyz;
     if !fgi_rgb_valid(nextLocal){paths[index].state.x=3u;return;}
     pathLocal=nextLocal;paths[index].local=vec4f(pathLocal,1.0);
   }`:"if (wave.w&2u)!=0u{paths[index].state.x=3u;return;}"}
   ${physical?"if hit.identity.x==0u&&(dot(ray.directionFar.xyz,atmosphere.sun_direction_world)>=cos(0.004675)||dot(ray.directionFar.xyz,atmosphere.moon_direction_world)>=cos(0.00455)){paths[index].state.x=3u;return;}":""}
 }
 var interval=vec3f(1.0);
 ${dielectric?`
 if !gi_medium_valid(path.medium,wave.z){return;}
 if path.medium.header.x>0u{
   if hit.identity.x!=1u{return;} // true solid exit is still owed, not sky
   let hitP=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
   let beer=gi_medium_beer(path.medium,length(hitP-path.position.xyz),wave.z);
   if beer.w!=1.0{return;}interval=beer.rgb;
 }
 `:""}
 var incident=fgi_incident(ray,hit,materials[lane],path.position.xyz,lane,path.throughput.w==2.0,${dielectric ? "path.medium.header.x==0u" : "true"});
 ${medium?`if hit.identity.x==0u&&path.skySource.y==1.0{ ${physical?`if textureDimensions(environment_map,0).x<=1u{
     let planet=atmosphere_world_to_planet_radius(ray.originNear.xyz,atmosphere.world_to_unit,atmosphere.bottom_radius);
     incident.rgb=atmosphere_sky_radiance_lut(planet,ray.directionFar.xyz,atmosphere,transmittance,sky_view,atmosphere_sampler)*atmosphere.sky_luminance_scale*path.skySource.x;
   }else if atmosphere.sky_ibl_scale>0.0{incident.rgb*=path.skySource.x/atmosphere.sky_ibl_scale;}
   else{incident.ready=false;}`:`incident.rgb*=path.skySource.x;`} }`:""}
 if incident.ready&&fgi_rgb_valid(incident.rgb){generic_publish(index,pathLocal+path.throughput.rgb*(${medium?"path.segmentS.rgb+path.segmentT.rgb*":""}interval*incident.rgb));}
 else if incident.cachedIndirect&&fgi_rgb_valid(incident.rgb){outgoing[index]=vec4f(incident.rgb,-2.0);}
 `:`
 if lane>=arrayLength(&paths)||lane>=arrayLength(&outgoing){return;}
 var clear:FgiPath;${dielectric?"clear.medium=paths[lane].medium;":""}${medium?"clear.segmentS=paths[lane].segmentS;clear.segmentT=paths[lane].segmentT;clear.skySource=vec4f(1,0,0,paths[lane].skySource.w);clear.eventPosition=paths[lane].eventPosition;clear.eventCoeff=paths[lane].eventCoeff;clear.eventDirection=paths[lane].eventDirection;":""}paths[lane]=clear;outgoing[lane]=vec4f(0.0);
 ${dielectric?"if !gi_medium_valid(clear.medium,wave.z){return;}":""}
 ${medium?"if clear.segmentS.w==3.0||(clear.segmentS.w!=1.0&&clear.segmentS.w!=2.0)||clear.segmentT.w!=clear.segmentS.w{return;}":"if (wave.w&128u)!=0u{return;}"} // actual primary medium owed by this consumer
 let ray=rays[lane];
 if !all(abs(ray.directionFar.xyz)<=vec3f(1.0001))||dot(ray.directionFar.xyz,ray.directionFar.xyz)<0.99{return;}
 let actualOrigin=primaryOrigins[lane];
 // Exact source partition requires the true physical receiver point, not
 // numerically offset ray origin. Missing origin remains unknown only when
 // relevant represented authored source overlap exists.
 if actualOrigin.w!=1.0&&(wave.w&1u)!=0u{return;}
 let origin=select(ray.originNear.xyz,actualOrigin.xyz,actualOrigin.w==1.0);
 var interval=vec3f(1.0);
 ${dielectric?`
 if clear.medium.header.x>0u{
   if hits[lane].identity.x!=1u{return;}
   if (wave.w&1024u)!=0u{
     let point=ray.originNear.xyz+ray.directionFar.xyz*hits[lane].surface.x;
     let beer=gi_medium_beer(clear.medium,length(point-origin),wave.z);if beer.w!=1.0{return;}interval=beer.rgb;
   }
 }
 `:""}
 let incident=fgi_incident(ray,hits[lane],materials[lane],origin,lane,false,${dielectric ? "clear.medium.header.x==0u" : "true"});
 if incident.ready{generic_publish(lane,${medium?"clear.segmentS.rgb+clear.segmentT.rgb*":""}interval*incident.rgb);}
 else if incident.cachedIndirect&&fgi_rgb_valid(incident.rgb){outgoing[lane]=vec4f(incident.rgb,-2.0);}
 `}
 `:phase==="secondary"?`
 let lane=id.x;if lane>=secondaryCount.w||lane>=arrayLength(&pathMap){return;}
 let i=pathMap[lane];let recordIndex=wave.x+i;
 if i>=wave.y||recordIndex>=fgi_count()||i>=arrayLength(&paths){return;}
 let path=paths[i];if path.state.x!=1u||path.local.w!=1.0||path.throughput.w!=1.0{return;}
 let ray=rays[lane];let incident=fgi_incident(ray,hits[lane],materials[lane],path.position.xyz,lane,false,true);
 if !incident.ready||!fgi_rgb_valid(incident.rgb){return;}
 let receiver=fgi_record_word(recordIndex);let incoming=path.local.rgb+path.throughput.rgb*incident.rgb;
 let response=fgi_receiver_response(receiver,fgi_sample(receiver),incoming);
 if response.valid{fgi_publish(recordIndex,response.d,response.s);}
 `:`
 let i=id.x;let recordIndex=wave.x+i;
 if i>=wave.y||recordIndex>=fgi_count(){return;}
 ${phase==="primary"?`var clear:FgiPath;paths[i]=clear;`:""}
 let p=fgi_record_word(recordIndex);
 if !fgi_valid_receiver(p){return;}
 if (fgi_word(p+19u)&255u)==2u||fgi_readf(p+28u).w!=1.0{return;}
 let l=fgi_sample(p);let n=fgi_readf(p+12u).xyz;let g=fgi_readf(p+8u).xyz;
 if dot(l,g)<=0.0||dot(l,n)<=0.0{fgi_publish(recordIndex,vec3f(0.0),vec3f(0.0));return;}
 let ray=rays[i];if dot(ray.directionFar.xyz,l)<0.99999{return;}
 let incoming=fgi_incident(ray,hits[i],materials[i],fgi_readf(p+4u).xyz,i,false,true);
 if !incoming.ready{return;}
 let response=fgi_receiver_response(p,l,incoming.rgb);
 if response.valid{fgi_publish(recordIndex,response.d,response.s);}
 `}
}
`;
}


// The forward receiver uses the same source geometry and exact Core8 + MASK
// continuation as dynamic GI, but transports actual outgoing material response.
// One uniform draw over the complete published source table has full support;
// unshadowed records are known zero in this residual (already in capture).
import { GI_DYNAMIC_LOCAL_REQUEST_WGSL, giDynamicLocalSamplerWgsl } from "./gi_dynamic_local_shadow.js";
import { NATIVE_SURFACE_OCCLUSION_WGSL } from "../surface_occlusion.js";

export function giForwardDirectGenerateWgsl():string{return /* wgsl */ `
${GI_DYNAMIC_LOCAL_REQUEST_WGSL}
${giDynamicLocalSamplerWgsl(false)}
const PI:f32=3.14159265358979323846;
const RECIPROCAL_PI:f32=1.0/PI;
const EPSILON:f32=1.0e-6;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
struct GpuPrimitiveTypeTable { direction:vec3f,color:vec3f,radius:f32,distance:f32 }
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${NATIVE_SURFACE_OCCLUSION_WGSL}
@group(0) @binding(0) var<storage,read> fgi_arena:array<u32>;
fn fgi_word(i:u32)->u32{return fgi_arena[i];}
@group(0) @binding(1) var<uniform> wave:vec4u;
@group(0) @binding(3) var<storage,read_write> requests:array<DynLocalRequest>;
@group(0) @binding(4) var<storage,read_write> localResults:array<vec4f>;
@group(0) @binding(5) var<storage,read_write> args:array<atomic<u32>>;
${GI_FORWARD_ARENA_WGSL}
${FGI_SAMPLING_WGSL}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;let recordIndex=wave.x+i;
 if i>=wave.y||recordIndex>=fgi_count()||i>=arrayLength(&localResults){return;}
 localResults[i]=vec4f(0.0,0.0,0.0,-1.0);
 let p=fgi_record_word(recordIndex);let flag=fgi_word(p+19u);
 if (flag&256u)==0u{return;}
 if !fgi_valid_receiver(p)||(flag&255u)!=1u{return;}
 let direct=fgi_readf(p+32u);
 if !fgi_rgb_valid(direct.rgb){return;}
 let total=grid.counts.x;
 if total==0u||total>arrayLength(&lights){return;}
 let key=fgi_read4(p);
 let seed=mix32(key.y^mix32(key.z)^mix32(key.w)^mix32(fgi_word(p+4u))^mix32(fgi_word(p+5u))^mix32(fgi_word(p+6u))^mix32(fgi_word(6u))^0x188fc187u);
 let idx=pick_uniform(seed,total);
 if !idx.valid{return;}
 let source=lights[idx.index];
 if !light_grid_casts_shadow(source.posOrDirType.w){
   localResults[i]=vec4f(0.0,0.0,0.0,1.0);return;
 }
 let pos=fgi_readf(p+4u).xyz;let g=fgi_readf(p+8u).xyz;let nr=fgi_readf(p+12u);
 let wo=fgi_readf(p+16u).xyz;let d=fgi_readf(p+20u);let f=fgi_readf(p+24u);let ec=fgi_readf(p+28u);
 let q=sample_incident(source,pos,nr.xyz,vec2f(random01(mix32(seed^0x7592bf21u)),random01(mix32(seed^0x279b13cdu))));
 if !q.valid||!fgi_rgb_valid(q.rgb){return;}
 if !any(q.rgb>vec3f(0.0)){localResults[i]=vec4f(0.0,0.0,0.0,1.0);return;}
 if !fgi_finite_normal(q.direction)||!(q.distance>0.0&&q.distance<1.0e20){return;}
 var m:StandardMaterial;
 m.diffuse=d.rgb;m.diffuseRoughness=d.w;m.roughness=nr.w;
 m.specularF0=f.rgb;m.specularF90=f.w;m.energyCompensation=ec.rgb;m.f82Tint=vec3f(1.0);
 let geom=SurfaceGeometry(nr.xyz,g,pos,wo);
 let response=prepare_direct_physical(q.direction,geom,m);
 let weighted=q.rgb*f32(total)*(response.diffuse*RECIPROCAL_PI+response.specular)*response.no_l;
 if !fgi_rgb_valid(weighted){return;}
 if !any(weighted>vec3f(0.0)){localResults[i]=vec4f(0.0,0.0,0.0,1.0);return;}
 if !(ec.w>=0.0&&ec.w<=1.0){return;}
 let aperture=native_micro_aperture(dot(nr.xyz,q.direction),ec.w);
 if aperture==0.0{localResults[i]=vec4f(0.0,0.0,0.0,1.0);return;}
 let signedG=select(-g,g,dot(q.direction,g)>=0.0);
 let ro=pos+signedG*0.0005;
 let delta=pos+q.direction*q.distance-ro;let t=length(delta);
 let far=bitcast<f32>(bitcast<u32>(t)-1u);
 if !(far>0.0005){return;}
 let slot=atomicAdd(&args[3],1u);
 if slot>=arrayLength(&requests){return;}
 // Negative state carries the actual independent micro-aperture; shared
 // continuation combines it with RGB geometric visibility by min, not product.
 localResults[i]=vec4f(0.0,0.0,0.0,-aperture);
 requests[slot]=DynLocalRequest(vec4f(ro,0.0005),vec4f(delta/t,far),vec4u(bitcast<vec3u>(weighted),i),vec4f(0.0,0.0,0.0,-1.0));
 atomicMax(&args[0],(slot+64u)/64u);
}
`;}

// Store the residual once, preserving captured direct terms even if a different
// demanded effect (e.g. physical Sun) is still pending. Indirect readiness then
// observes this updated record in the same command.
export const GI_FORWARD_DIRECT_MERGE_WGSL=/* wgsl */ `
@group(0) @binding(0) var<storage,read_write> fgi_arena:array<atomic<u32>>;
fn fgi_word(i:u32)->u32{return atomicLoad(&fgi_arena[i]);}
@group(0) @binding(1) var<uniform> wave:vec4u;
@group(0) @binding(2) var<storage,read> directResults:array<vec4f>;
@group(0) @binding(3) var results:texture_storage_2d<rgba32float,write>;
${GI_FORWARD_ARENA_WGSL}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;let recordIndex=wave.x+i;
 if i>=wave.y||recordIndex>=fgi_count()||i>=arrayLength(&directResults){return;}
 let p=fgi_record_word(recordIndex);let flag=fgi_word(p+19u);
 if (flag&256u)==0u||(flag&255u)==2u{return;}
 let direct=fgi_readf(p+32u);let local=directResults[i];
 var value=direct;
 if local.w==1.0&&fgi_rgb_valid(local.rgb)&&fgi_rgb_valid(direct.rgb+local.rgb){
   value=vec4f(direct.rgb+local.rgb,select(0.0,2.0,direct.w==1.0||direct.w==2.0));
 }else if direct.w==2.0{
   value.w=1.0;
 }
 let words=bitcast<vec4u>(value);
 atomicStore(&fgi_arena[p+32u],words.x);atomicStore(&fgi_arena[p+33u],words.y);
 atomicStore(&fgi_arena[p+34u],words.z);atomicStore(&fgi_arena[p+35u],words.w);
 textureStore(results,fgi_coord(recordIndex*6u+4u,textureDimensions(results)),value);
}
`;


/** Startup qualification only: traverse the real published per-pixel chain,
 * reject duplicate exact fragment identity/depth and actual missing statuses.
 * No steady-frame readback or qualification UAV work. */
export const GI_FORWARD_COMPLETE_WGSL=/* wgsl */ `
@group(0) @binding(0) var<storage,read_write> fgi_arena:array<atomic<u32>>;
fn fgi_word(i:u32)->u32{return atomicLoad(&fgi_arena[i]);}
@group(0) @binding(1) var terms:texture_2d<f32>;
${GI_FORWARD_ARENA_WGSL}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid:vec3u,@builtin(num_workgroups) groups:vec3u){
 let pixel=gid.x+gid.y*groups.x*64u;
 if pixel>=fgi_word(2u)*fgi_word(3u){return;}
 let head=fgi_read4(FGI_HEADER+4u*pixel);let n=fgi_count();
 if head.z!=0u||head.y>n{return;}
 var first=select(FGI_NULL,head.x-1u,head.x>0u);var recordIndex=first;
 let size=textureDimensions(terms);
 for(var j=0u;j<head.y;j++){
   if recordIndex>=n{return;}
   let key=fgi_read4(fgi_record_word(recordIndex));
   // The actual compose fragment cannot choose between duplicate identity/depth
   // records; this must block first-complete-frame qualification too.
   var prior=first;
   for(var k=0u;k<j;k++){
     if prior>=n{return;}
     let other=fgi_read4(fgi_record_word(prior));
     if all(other.yzw==key.yzw){return;}
     prior=other.x;
   }
   let b=recordIndex*6u;
   let indirect=textureLoad(terms,fgi_coord(b,size),0);
   let direct=textureLoad(terms,fgi_coord(b+4u,size),0);
   let alpha=textureLoad(terms,fgi_coord(b+5u,size),0).x;
   if indirect.w!=2.0||direct.w!=2.0||!fgi_rgb_valid(indirect.rgb)||!fgi_rgb_valid(direct.rgb)||!(alpha>0.0&&alpha<=1.0){return;}
   recordIndex=key.x;
 }
 if recordIndex!=FGI_NULL{return;}
 atomicAdd(&fgi_arena[7],head.y);
}
`;


/** Actual forward receiver applies the generic current incident once. */
export const GI_FORWARD_APPLY_OUTGOING_WGSL=/* wgsl */ `
@group(0) @binding(0) var<storage,read> fgi_arena:array<u32>;
fn fgi_word(i:u32)->u32{return fgi_arena[i];}
@group(0) @binding(1) var<uniform> wave:vec4u;
@group(0) @binding(2) var<storage,read> outgoing:array<vec4f>;
@group(0) @binding(3) var results:texture_storage_2d<rgba32float,write>;
const PI:f32=3.14159265358979323846;const RECIPROCAL_PI:f32=1.0/PI;const EPSILON:f32=1.0e-6;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
struct GpuPrimitiveTypeTable {direction:vec3f,color:vec3f,radius:f32,distance:f32}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${GI_FORWARD_ARENA_WGSL}
${FGI_SAMPLING_WGSL}
${FGI_RECEIVER_RESPONSE_WGSL}
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;let recordIndex=wave.x+i;if i>=wave.y||recordIndex>=fgi_count()||i>=arrayLength(&outgoing){return;}
 let p=fgi_record_word(recordIndex);if !fgi_valid_receiver(p)||(fgi_word(p+19u)&255u)==2u||fgi_readf(p+28u).w!=1.0{return;}
 let l=fgi_sample(p);let knownZero=dot(l,fgi_readf(p+8u).xyz)<=0.0||dot(l,fgi_readf(p+12u).xyz)<=0.0;
 let source=outgoing[i];if !knownZero&&source.w!=2.0{return;}
 let q=fgi_receiver_response(p,l,select(source.rgb,vec3f(0.0),knownZero));if !q.valid{return;}
 let b=recordIndex*6u;let size=textureDimensions(results);
 textureStore(results,fgi_coord(b+1u,size),vec4f(q.d,0.0));textureStore(results,fgi_coord(b+2u,size),vec4f(q.s,0.0));
 textureStore(results,fgi_coord(b,size),vec4f(q.d+q.s,2.0));
}
`;

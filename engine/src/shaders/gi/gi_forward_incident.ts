import { GI_SECONDARY_MEDIUM_BYTES,GI_SECONDARY_MEDIUM_WGSL } from "./gi_secondary_medium.js";
import { LIGHT_ATTENUATION_WGSL } from "../light_attenuation.js";
import { GI_SCENE_RAY_WGSL,giCompactFactArenaWgsl } from "./gi_scene_query.js";
import { GI_OPTICAL_SAMPLE_WGSL } from "./gi_optical_sample.js";
import { GI_SCENE_MATERIAL_WGSL,GI_SECONDARY_MATERIAL_WGSL,giCompactMaterialArenaWgsl } from "./gi_scene_material.js";
import { giWorldEnvironmentWgsl } from "./gi_world_environment.js";
import { LIGHTING_BRDF_TYPES_WGSL, LIGHTING_BRDF_MATH_WGSL } from "../lighting_brdf.js";
import { giCurrentLightingFieldWgsl,GI_SOURCE_RAY_DEMAND_MASK_WORDS,GI_SOURCE_RAY_DEMAND_RECORD_WGSL } from "./gi_current_lighting_field.js";
import {giFieldDiffuseResidualWgsl} from "./gi_field_diffuse_residual.js";
import { GI_CURRENT_LIGHTING_RESPONSE_WGSL } from "./gi_current_lighting_response.js";
import {giForwardDeltaSourceWgsl,GI_DELTA_SOURCE_ENABLED,GI_DELTA_SOURCE_GRID,GI_DELTA_SOURCE_CELESTIAL,GI_DELTA_SOURCE_CLEAR_SKY} from "./gi_forward_delta_source.js";
import { GPU_INSTANCE_FLAGS,GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import type { SecondaryEventClass } from "./gi_secondary_events.js";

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
export function giForwardPathBytes(dielectric=false,medium=false,uniform=false,mixed=false):number{return GI_FORWARD_PATH_BYTES+(dielectric?(uniform?32:mixed?96:GI_SECONDARY_MEDIUM_BYTES):0)+(medium?64:0);}
export function giForwardPathArenaBytes(capacity:number,dielectric:boolean,medium:boolean,uniform=false,tableCount=0,mixed=false):number{
 return 16+capacity*giForwardPathBytes(dielectric,medium,uniform,mixed)+(dielectric&&(uniform||mixed)?32*tableCount:0);
}
/** One binding, stable PathID common bank, sparse-depth solid stack plane and
 * actual-frontier transient optical interval plane. Full worst-case capacity is
 * provisioned; a complex event never drops because ordinary work used a slot.
 * Gas event payload is not retained across compact frontiers. */
export function giForwardPathWgsl(dielectric=false,medium=false,write=true):string{return /* wgsl */ `
${dielectric?GI_SECONDARY_MEDIUM_WGSL:""}
struct FgiPath {state:vec4u,local:vec4f,throughput:vec4f,position:vec4f${dielectric?",medium:GiPathMedium":""}${medium?",skySource:vec4f,eventPosition:vec4f,eventCoeff:vec4f,eventDirection:vec4f":""}}
// Header: capacity, compact-solid mode, complete frozen table count, table base (vec4 units).
fn fgi_uniform_stack()->bool{return ${dielectric?"(paths[0].y&1u)!=0u":"false"};}
fn fgi_mixed_stack()->bool{return ${dielectric?"(paths[0].y&8u)!=0u":"false"};}
fn fgi_path_capacity()->u32{return paths[0].x;}
fn fgi_common_base(i:u32)->u32{return 1u+4u*i;}
fn fgi_persistent_end()->u32{return 1u+(${dielectric?"select(select(13u,10u,fgi_mixed_stack()),6u,fgi_uniform_stack())":"4u"})*fgi_path_capacity();}
fn fgi_state(i:u32)->vec4u{return paths[fgi_common_base(i)];}
fn fgi_local(i:u32)->vec4f{return bitcast<vec4f>(paths[fgi_common_base(i)+1u]);}
fn fgi_throughput(i:u32)->vec4f{return bitcast<vec4f>(paths[fgi_common_base(i)+2u]);}
// xyz actual previous surface/volume event, w true next-ray angular support (0 for no qualified broad lobe).
fn fgi_position(i:u32)->vec4f{return bitcast<vec4f>(paths[fgi_common_base(i)+3u]);}
${write?`fn fgi_set_state_x(i:u32,v:u32){paths[fgi_common_base(i)].x=v;}
// Explicit failed dependency (not an enqueued survivor, never a solved
// black contribution). Preserve local RGB, throughput and medium state.
fn fgi_set_pending(i:u32,why:u32){paths[fgi_common_base(i)].x=3u;paths[fgi_common_base(i)].y=0xfd000000u|(why&0xffffffu);}
fn fgi_set_local(i:u32,v:vec4f){paths[fgi_common_base(i)+1u]=bitcast<vec4u>(v);}
fn fgi_store_common(i:u32,s:vec4u,l:vec4f,t:vec4f,p:vec4f){
 paths[fgi_common_base(i)]=s;paths[fgi_common_base(i)+1u]=bitcast<vec4u>(l);paths[fgi_common_base(i)+2u]=bitcast<vec4u>(t);paths[fgi_common_base(i)+3u]=bitcast<vec4u>(p);
}`:""}
${dielectric?`
fn fgi_medium_header(i:u32)->vec4u{return paths[1u+4u*fgi_path_capacity()+i];}
fn fgi_boundary_base(i:u32)->u32{return 1u+5u*fgi_path_capacity()+select(select(8u,5u,fgi_mixed_stack()),1u,fgi_uniform_stack())*i;}
fn fgi_medium_table_entry(id:u32)->GiMediumBoundary{
 var b:GiMediumBoundary;
 let h=paths[0];
 if id==0u||id>h.z||h.w>=arrayLength(&paths)||2u*id>arrayLength(&paths)-h.w{return b;}
 let at=h.w+2u*(id-1u);
 b.identity=paths[at];b.optics=bitcast<vec4f>(paths[at+1u]);return b;
}
fn fgi_medium_representable(m:GiPathMedium)->bool{
 if !fgi_uniform_stack()&&!fgi_mixed_stack(){return true;}
 if m.header.x>GI_MEDIUM_MAX_DEPTH{return false;}
 // The raw isolated identity and exact sampled optics occupy the same five
 // vec4 payload as nested certified volume IDs and their sampled optics.
 if fgi_mixed_stack()&&m.header.x==1u&&gi_medium_is_uncertified_tag(m.boundaries[0].identity.y){return true;}
 for(var j=0u;j<m.header.x;j++){
   let b=m.boundaries[j];let t=fgi_medium_table_entry(b.identity.y);
   if b.identity.y==0u||!all(b.identity==t.identity)||(fgi_uniform_stack()&&!all(bitcast<vec4u>(b.optics)==bitcast<vec4u>(t.optics))){return false;}
 }return true;
}
fn fgi_load_medium(i:u32)->GiPathMedium{
 var m:GiPathMedium;m.header=fgi_medium_header(i);
 let base=fgi_boundary_base(i);
 if fgi_uniform_stack()||fgi_mixed_stack(){
  if m.header.x>0u{
   let ids=paths[base];
   if fgi_mixed_stack()&&m.header.x==1u&&gi_medium_is_uncertified_tag(ids.y){
    m.boundaries[0]=GiMediumBoundary(ids,bitcast<vec4f>(paths[base+1u]));
   }else{for(var j=0u;j<min(m.header.x,GI_MEDIUM_MAX_DEPTH);j++){
    m.boundaries[j]=fgi_medium_table_entry(ids[j]);
    if m.boundaries[j].identity.y!=ids[j]||ids[j]==0u{m.header.z=0u;}
    if fgi_mixed_stack(){m.boundaries[j].optics=bitcast<vec4f>(paths[base+1u+j]);}
   }}
  }
 }else{for(var j=0u;j<min(m.header.x,GI_MEDIUM_MAX_DEPTH);j++){
  m.boundaries[j]=GiMediumBoundary(paths[base+2u*j],bitcast<vec4f>(paths[base+2u*j+1u]));
 }}return m;
}
${write?`fn fgi_store_medium(i:u32,m:GiPathMedium){
 let base=fgi_boundary_base(i);
 if fgi_uniform_stack()||fgi_mixed_stack(){
  if !fgi_medium_representable(m){paths[1u+4u*fgi_path_capacity()+i]=vec4u(0);return;}
  if m.header.x>0u{
   if fgi_mixed_stack()&&m.header.x==1u&&gi_medium_is_uncertified_tag(m.boundaries[0].identity.y){
    paths[base]=m.boundaries[0].identity;paths[base+1u]=bitcast<vec4u>(m.boundaries[0].optics);
   }else{
    var ids=vec4u(0);for(var j=0u;j<m.header.x;j++){ids[j]=m.boundaries[j].identity.y;
     if fgi_mixed_stack(){paths[base+1u+j]=bitcast<vec4u>(m.boundaries[j].optics);}
    }paths[base]=ids;
   }
  }
 }else{for(var j=0u;j<min(m.header.x,GI_MEDIUM_MAX_DEPTH);j++){
  paths[base+2u*j]=m.boundaries[j].identity;paths[base+2u*j+1u]=bitcast<vec4u>(m.boundaries[j].optics);
 }}
 paths[1u+4u*fgi_path_capacity()+i]=m.header;
}`:""}
`:""}
${medium?`
fn fgi_sky_index(i:u32)->u32{return fgi_persistent_end()+i;}
fn fgi_segment_base(lane:u32)->u32{return fgi_persistent_end()+fgi_path_capacity()+3u*lane;}
fn fgi_sky_source(i:u32)->vec4f{return bitcast<vec4f>(paths[fgi_sky_index(i)]);}
fn fgi_event_position(lane:u32)->vec4f{return bitcast<vec4f>(paths[fgi_segment_base(lane)+0u]);}
fn fgi_event_coeff(lane:u32)->vec4f{return bitcast<vec4f>(paths[fgi_segment_base(lane)+1u]);}
fn fgi_event_direction(lane:u32)->vec4f{return bitcast<vec4f>(paths[fgi_segment_base(lane)+2u]);}
${write?`
fn fgi_set_sky_source(i:u32,v:vec4f){paths[fgi_sky_index(i)]=bitcast<vec4u>(v);}
fn fgi_set_sky_key(i:u32,v:f32){paths[fgi_sky_index(i)].w=bitcast<u32>(v);}
fn fgi_set_segment_tag(i:u32,tag:f32){paths[fgi_sky_index(i)].z=bitcast<u32>(tag);}
fn fgi_apply_segment(i:u32,s:vec3f,t:vec3f,tag:f32,primary:bool){
 // The only owner of the physical medium prefix; subsequent terminal,
 // direct and seed consumers see accumulated L and beta, not a second S/T.
 let previousL=select(fgi_local(i),vec4f(0,0,0,1),primary);
 let previousBeta=select(fgi_throughput(i),vec4f(1),primary);
 let nextL=previousL.rgb+previousBeta.rgb*s;let nextBeta=previousBeta.rgb*t;
 if !fgi_rgb_valid(nextL)||!fgi_rgb_valid(nextBeta){return;}
 if primary{fgi_store_common(i,vec4u(0),vec4f(nextL,previousL.w),vec4f(nextBeta,previousBeta.w),vec4f(0));}
 else{fgi_set_local(i,vec4f(nextL,previousL.w));paths[fgi_common_base(i)+2u]=bitcast<vec4u>(vec4f(nextBeta,previousBeta.w));}
 fgi_set_segment_tag(i,tag);
}
fn fgi_set_event_position(lane:u32,v:vec4f){paths[fgi_segment_base(lane)+0u]=bitcast<vec4u>(v);}
fn fgi_set_event_coeff(lane:u32,v:vec4f){paths[fgi_segment_base(lane)+1u]=bitcast<vec4u>(v);}
fn fgi_set_event_direction(lane:u32,v:vec4f){paths[fgi_segment_base(lane)+2u]=bitcast<vec4u>(v);}
`:""}
`:""}
fn fgi_load_path(i:u32,lane:u32)->FgiPath{
 var p:FgiPath;p.state=fgi_state(i);p.local=fgi_local(i);p.throughput=fgi_throughput(i);p.position=fgi_position(i);
 ${dielectric?"p.medium=fgi_load_medium(i);":""}
 ${medium?`p.skySource=fgi_sky_source(i);
 if p.skySource.z==3.0{p.eventPosition=fgi_event_position(lane);p.eventCoeff=fgi_event_coeff(lane);p.eventDirection=fgi_event_direction(lane);}`:""}
 return p;
}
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
/** Identical current source response used by the dedicated ordinary front-end
 * and by capability fallback; no second field estimator. Inputs are the actual
 * already evaluated Native closure and original geometry. */
function giForwardFieldResponseBody(physical:boolean,sourceRayDemand:boolean):string{return /*wgsl*/`
 // A broad opaque surface consumes the already produced scene lighting
 // product once. All true medium interfaces, directional emitters, high
 // frequency closures and unqualified source supports continue exactly.
 // Current finite gas transport has already been evaluated above; the
 // shared low-frequency incident field is a production approximation.
 let broad=all(full.specular==vec4f(0.0))||(kind==0u&&full.normal.w*full.normal.w>=0.25);
 let diffuseSupported=any(full.diffuse.rgb>vec3f(0.0));
 if inVacuum&&full.energy.w==1.0&&kind<=2u&&(broad||diffuseSupported)&&full.emission.w>=0.0&&full.emission.w<=1.0&&
    !any(materialEmission>vec3f(0.0))&&((wave.w&18u)==0u||(wave.w&32u)!=0u){
   let p=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
   let atlasOrdinary=gi_clf_coarse_atlas_enabled()&&gi_clf_coarse_surface_eligible(hit.identity);
   var field:GiCurrentLightingField;
   if atlasOrdinary{field=gi_current_coarse_field(p,hitGeometric.xyz,hit.identity,hit.geometry,wave.z,(wave.w&16384u)!=0u);}
   else{field=gi_current_lighting_field(p,hitGeometric.xyz,hit.identity,hit.geometry,wave.z);}
   var fieldKind=1u;
   if field.valid||field.indirectValid||field.singularValid||field.singularPending||field.atlasDirectValid{
     // A real Moon direct request invalidates only full source response.
     ${physical?`let fullDirectSupported=!((wave.w&16u)!=0u&&atmosphere.ground_sun_transmittance.w<=0.5&&atmosphere.moon_intensity>0.0&&any(atmosphere_moon_direct_irradiance(p,atmosphere,transmittance,atmosphere_sampler)>vec3f(0.0)));`:"let fullDirectSupported=true;"}
     var m:StandardMaterial;
     m.diffuse=full.diffuse.rgb;m.diffuseRoughness=full.diffuse.w;
     m.roughness=full.normal.w;m.occlusion=full.emission.w;m.specularF0=full.specular.rgb;m.specularF90=full.specular.w;
     m.energyCompensation=full.energy.rgb;m.f82Tint=vec3f(1.0);
     m.independentKind=kind;m.independentGlossyNormal=full.glossy.xyz;
     let geom=SurfaceGeometry(materialNormal,hitGeometric.xyz,p,-ray.directionFar.xyz);
     var q:GiCurrentLightingResponse;
     // First real world iteration may use already-paid current D before I
     // exists. This is a depth-zero recurrence source, never external Lo.
     if atlasOrdinary&&broad&&(wave.w&16384u)!=0u&&!field.indirectValid&&field.atlasDirectValid&&fullDirectSupported{
       var seed=field;seed.valid=true;seed.indirectMediumQualified=true;seed.mediumQualified=true;
       q=gi_current_lighting_response(m,geom,seed,(wave.w&2u)!=0u,(wave.w&16u)!=0u,${physical?"select(0.004675,0.0,atmosphere.ground_sun_transmittance.w>0.5)":"0.0"});
       if q.valid{return FgiIncident(q.rgb,true,true,1u);}
     }
     if atlasOrdinary&&broad&&field.valid&&((wave.w&16384u)!=0u||field.propagation>=2u){
       // Current indirect response (all broad lobes) is now a finished
       // field product. True current D is *not* in the incident atlas;
       // the existing one actual NEE plan pays it, then this ray exits.
       if field.atlasDirectValid&&fullDirectSupported{
         q=gi_current_lighting_response(m,geom,field,(wave.w&2u)!=0u,(wave.w&16u)!=0u,${physical?"select(0.004675,0.0,atmosphere.ground_sun_transmittance.w>0.5)":"0.0"});
         if q.valid{return FgiIncident(q.rgb,true,true,1u|(min(field.propagation,8u)<<16u));}
       }
       q=gi_current_lighting_response(m,geom,gi_clf_atlas_indirect_only(field),false,false,0.0);
       if q.valid{return FgiIncident(q.rgb,false,true,128u|(min(field.propagation,8u)<<16u));}
     }else if !atlasOrdinary&&broad&&field.valid&&fullDirectSupported{
       q=gi_current_lighting_response(m,geom,field,(wave.w&2u)!=0u,(wave.w&16u)!=0u,${physical?"select(0.004675,0.0,atmosphere.ground_sun_transmittance.w>0.5)":"0.0"});
     }
     if q.valid{
       // This negative control is only on the actual diagnostic observation,
       // and reuses that very donor. No new production ray or forced repair.
       if (wave.w&0x80000000u)!=0u{
         if !gi_current_lighting_field(p,hitGeometric.xyz,hit.identity,hit.geometry,wave.z^1u).valid{fieldKind|=8u;}
       }
       return FgiIncident(q.rgb,true,true,fieldKind);
     }
     if diffuseSupported&&field.indirectValid&&(!atlasOrdinary||field.propagation>=2u||(wave.w&16384u)!=0u){
       let diffuse=gi_independent_diffuse_response(m,geom,field);
       let C=gi_field_singular_response(m,geom,field);
       if diffuse.w==1.0&&C.w==1.0{return FgiIncident(diffuse.xyz+C.xyz,false,true,16u);}
     }
     if field.singularValid||field.singularPending{
       let C=gi_field_singular_response(m,geom,field);
       if C.w==1.0{
         if atlasOrdinary&&broad&&(wave.w&16384u)!=0u&&!field.indirectValid{return FgiIncident(C.xyz,false,true,256u);}
         return FgiIncident(C.xyz,false,true,32u);
       }
       // A real singular source has no backwards probability support;
       // an unresolved directional product is not a complete ordinary ray.
       return FgiIncident(vec3f(0.0),false,false,64u);
     }
   }
   ${sourceRayDemand?`// Current physical path still executes normally. An actually missing
   // broad source nominates the same source owner for tomorrow's service.
   if broad&&kind==0u&&!field.valid&&!field.indirectValid&&!field.singularValid&&!field.singularPending{
     fgi_nominate_current_source(p,hitGeometric.xyz,hit,wave.z);
   }`:""}
   // Only the internal world field update may start the light recurrence
   // from a real direct-only event. External unresolved receivers stay exact.
   if atlasOrdinary&&broad&&(wave.w&16384u)!=0u&&!field.singularValid&&!field.singularPending{
     let h=gi_clf_header();var singular=false;
     if (currentLightingField[h+15u]&8u)!=0u{
       for(var l=0u;l<2u;l++){if gi_clf_known_oriented_slot(p,hitGeometric.xyz,l,h,hit.identity,hit.geometry,5u)<GI_CLF_CAPACITY{singular=true;}}
     }
     if !singular{return FgiIncident(vec3f(0.0),false,true,256u);}
   }
 }
`;}
function giForwardSourceDemandWgsl():string{return /*wgsl*/`${GPU_INSTANCE_RECORD_WGSL}${GI_SOURCE_RAY_DEMAND_RECORD_WGSL}
struct GiSourceRayDemandWriter{header:array<atomic<u32>,4>,selected:array<atomic<u32>,${GI_SOURCE_RAY_DEMAND_MASK_WORDS}>,rows:array<GiSourceRayDemandRecord>}
@group(1) @binding(1) var<storage,read_write> currentSourceDemand:GiSourceRayDemandWriter;
@group(1) @binding(2) var<storage,read> currentSourceInstances:array<EEngineInstanceRecord>;
fn fgi_nominate_current_source(p:vec3f,n:vec3f,hit:GiCompactShadeHit,lease:u32){
 if lease==0u||hit.identity.x!=1u||hit.identity.y>=arrayLength(&currentSourceInstances)||(hit.work.y&0x80000000u)==0u||
    (hit.identity.w&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionInvalid|GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster|GPU_INSTANCE_FLAGS.AuthoredSourceHeight}u)!=0u{return;}
 let source=currentSourceInstances[hit.identity.y];
 if source.material_handle!=hit.identity.z||source.flags!=hit.identity.w||eengine_instance_product_table_slot(source)!=hit.geometry.x||eengine_instance_geometry_generation(source)!=hit.geometry.y||source.geometry_record_index!=hit.work.x{return;}
 let cap=arrayLength(&currentSourceDemand.rows);
 if atomicLoad(&currentSourceDemand.header[3])>=cap{return;}
 let h=gi_clf_header();if h==0u||lease!=currentLightingField[h+2u]{return;}
 let card=gi_clf_card_context(p,n,hit.identity,hit.geometry,h);if !card.valid{return;}
 let camera=gi_clf_rgb(h+4u);let lod=gi_atlas_lod(p,camera);let span=gi_atlas_size(lod);
 let side=gi_clf_axis(card.n);let cell=gi_card_cell(card.q,side,lod);let home=gi_card_home(card,cell,side,lod);
 var unit=home;
 // Actual existing physical chart support if present; otherwise choose its
 // source-exclusive address. Dedup is optional future prefetch only.
 for(var j=0u;j<8u;j++){
   let candidate=gi_card_probe(card,home,j);let at=(GI_CLF_CAPACITY+candidate)*4u;
   if currentLightingField[at+3u]==0u{unit=candidate;break;}
   if gi_clf_card_key_match(candidate,cell,side,lod)&&gi_clf_atlas_support(candidate,cell,p,n,hit.identity,hit.geometry,h,span)>0.0{unit=candidate;break;}
 }
 let mask=1u<<(unit&31u);if (atomicOr(&currentSourceDemand.selected[unit>>5u],mask)&mask)!=0u{return;}
 let slot=atomicAdd(&currentSourceDemand.header[3],1u);if slot>=cap{return;}
 let bary=vec4f(1.0-hit.surface.y-hit.surface.z,hit.surface.yz,hit.surface.w);
 let address=vec4u(hit.work.z,bitcast<u32>(hit.uvUnknown.w),hit.geometry.z,hit.work.x);
 currentSourceDemand.rows[slot]=GiSourceRayDemandRecord(vec4u(bitcast<vec3u>(p),lease),vec4u(bitcast<vec3u>(n),source.instance_lifetime_generation),hit.identity,hit.geometry,bary,address,bitcast<vec4u>(source.current_affine_0),bitcast<vec4u>(source.current_affine_1),bitcast<vec4u>(source.current_affine_2));
 atomicMax(&currentSourceDemand.header[0],(slot+64u)/64u);
}
`;}
/** Current ordinary surface is a terminal transport product, not one of the
 * full path solver's terminal cases. Uses exactly its current Native closure,
 * original geometry, once-paid medium, and the existing source field
 * response. All positive residuals retain the original lane and physical
 * state. No new radiance/material cache or quality switch. */
export const GI_FORWARD_PRIMARY_RESIDUAL_RESET_WGSL=/*wgsl*/`
@group(0) @binding(0) var<storage,read_write> args:array<u32>;
@compute @workgroup_size(1) fn main(){for(var j=0u;j<8u;j++){args[j]=select(0u,1u,(j&3u)==1u||(j&3u)==2u);}if arrayLength(&args)>15u{args[15u]=0u;}}
`;
export function giForwardCurrentFieldOwnerWgsl(physical:boolean,dielectric:boolean,medium:boolean,primary:boolean,sourceRayDemand=false):string{return /*wgsl*/`
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${giForwardPathWgsl(dielectric,medium)}
${GI_OPTICAL_SAMPLE_WGSL}
@group(0) @binding(0) var<uniform> actual:vec4u;
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read> hits:array<u32>;
${giCompactFactArenaWgsl("hits")}
@group(0) @binding(3) var<storage,read_write> fieldDiffuseResidual:array<u32>;
${giFieldDiffuseResidualWgsl("fieldDiffuseResidual",true)}
@group(0) @binding(4) var<uniform> wave:vec4u;
@group(0) @binding(5) var<storage,read_write> outgoing:array<vec4f>;
@group(0) @binding(6) var<storage,read_write> paths:array<vec4u>;
@group(0) @binding(7) var<storage,read> exactMaterials:array<u32>;
${giCompactMaterialArenaWgsl("exactMaterials",false)}
${primary?`@group(0) @binding(8) var<storage,read> primaryOrigins:array<vec4f>;
@group(0) @binding(9) var<storage,read_write> residualLanes:array<vec2u>;
@group(0) @binding(10) var<storage,read_write> residualArgs:array<atomic<u32>>;
var<workgroup> pendingCount:atomic<u32>;var<workgroup> pendingBase:u32;`:
`@group(0) @binding(8) var<storage,read> pathMap:array<u32>;`}
@group(1) @binding(0) var<storage,read> currentLightingField:array<u32>;
${giCurrentLightingFieldWgsl("currentLightingField")}
${sourceRayDemand?giForwardSourceDemandWgsl():""}
${physical?giWorldEnvironmentWgsl(true):""}
const PI:f32=3.14159265358979323846;
const RECIPROCAL_PI:f32=1.0/PI;
const EPSILON:f32=1.0e-6;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
struct GpuPrimitiveTypeTable {direction:vec3f,color:vec3f,radius:f32,distance:f32}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${GI_CURRENT_LIGHTING_RESPONSE_WGSL}
struct FgiIncident {rgb:vec3f,ready:bool,estimated:bool,fieldKind:u32}
fn fgi_rgb_valid(v:vec3f)->bool{return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
fn current_field_response(ray:GiSceneRay,hit:GiCompactShadeHit,full:GiSecondaryMaterial)->FgiIncident{
 let hitGeometric=hit.geometric;let kind=bitcast<u32>(full.glossy.w);
 let materialNormal=full.normal.xyz;let materialEmission=full.emission.rgb;let inVacuum=true;
 ${giForwardFieldResponseBody(physical,sourceRayDemand)}
 return FgiIncident(vec3f(0),false,false,0u);
}
// true means the genuine exact/terminal path remains; false means already
// complete or explicitly pending. Only this owner clears the residual lanes.
fn evaluate_field(lane:u32,index:u32)->bool{
 if index>=wave.y||index>=fgi_path_capacity()||index>=arrayLength(&outgoing)||lane>=arrayLength(&rays)||lane>=gi_compact_hit_capacity()||lane>=gi_compact_material_capacity(){return false;}
 gi_diffuse_residual_clear(lane);
 ${primary?"if (wave.w&32768u)!=0u&&fgi_state(index).x==2u&&fgi_state(index).y==0xfc000001u{return false;}":""}
 ${primary?`let clearLocal=${medium?"fgi_local(index)":"vec4f(0)"};${medium?`let clearBeta=fgi_throughput(index);let clearSky=fgi_sky_source(index);
 fgi_store_common(index,vec4u(0),clearLocal,clearBeta,vec4f(0));fgi_set_sky_source(index,vec4f(1,0,clearSky.z,clearSky.w));`:`fgi_store_common(index,vec4u(0),vec4f(0),vec4f(0),vec4f(0));`}
 outgoing[index]=vec4f(0);
 if (wave.w&GI_OPTICAL_SAMPLE_WAVE_BIT)!=0u&&arrayLength(&outgoing)>=GI_OPTICAL_SAMPLE_BANKS*wave.y{for(var bank=1u;bank<GI_OPTICAL_SAMPLE_BANKS;bank++){outgoing[gi_optical_sample_index(bank,wave.y,index)]=vec4f(0);}}
 ${medium?"if clearSky.z!=1.0&&clearSky.z!=2.0{return false;}":"if (wave.w&128u)!=0u{return false;}"}
 if lane>=arrayLength(&primaryOrigins)||(primaryOrigins[lane].w!=1.0&&(wave.w&1u)!=0u){return false;}`:`if fgi_state(index).x==2u{return false;}
 if fgi_state(index).x!=1u{return true;}
 let priorLocal=fgi_local(index);let priorBeta=fgi_throughput(index);
 if (priorLocal.w!=1.0&&priorLocal.w!=2.0)||(priorBeta.w!=1.0&&priorBeta.w!=2.0){return true;}
 ${medium?"let tag=fgi_sky_source(index).z;if tag!=1.0&&tag!=2.0{return true;}":"if(wave.w&64u)!=0u||priorBeta.w==2.0{return true;}"}`}
 ${dielectric?`let header=fgi_medium_header(index);let eta=bitcast<f32>(header.w);
 if header.z!=1u||header.x>GI_MEDIUM_MAX_DEPTH||!(eta>0.0&&eta<=3.402823466e38){return false;}let vacuum=header.x==0u;`:"let vacuum=true;"}
 let ray=rays[lane];let hit=gi_compact_shade_hit_load(lane,gi_compact_hit_capacity());
 if !all(abs(ray.directionFar.xyz)<=vec3f(1.0001))||dot(ray.directionFar.xyz,ray.directionFar.xyz)<.99{return false;}
 if hit.identity.x==0u{return vacuum;}
 if hit.identity.x!=1u||(hit.identity.w&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u{return false;}
 let full=gi_compact_material_load(lane);
 if hit.geometric.w==0.0{return false;}
 let k=bitcast<u32>(full.glossy.w);
 let terminal=full.energy.w==2.0||(full.energy.w==1.0&&k<=2u&&all(full.diffuse.rgb==vec3f(0))&&all(full.specular==vec4f(0)));
 if terminal{return true;}
 if !vacuum||full.energy.w!=1.0||k>2u{return false;}
 let response=current_field_response(ray,hit,full);
 let reason=response.fieldKind&65535u;
 if (wave.w&16384u)!=0u&&(reason==1u||reason==128u||reason==256u){
   paths[fgi_common_base(index)].y=0xfe000000u|min(8u,(response.fieldKind>>16u)${primary?"":"+fgi_state(index).z"});
 }
 if !response.ready{
  if reason==128u||reason==256u{gi_diffuse_residual_full(lane,response.rgb);}
  else if reason==16u||reason==32u{gi_diffuse_residual_write(lane,response.rgb,reason==16u);}
  if reason==64u{gi_diffuse_residual_pending(lane);fgi_set_pending(index,36u);return false;}
  return false; // Ordinary surface continues via actual source/BSDF, not a full terminal.
 }
 let result=${primary?(medium?"clearLocal.rgb+clearBeta.rgb*response.rgb":"response.rgb"):"priorLocal.rgb+priorBeta.rgb*response.rgb"};
 if !fgi_rgb_valid(result){return true;}
 fgi_set_local(index,vec4f(${primary?"clearLocal.rgb":"priorLocal.rgb"},2.0));
 outgoing[index]=vec4f(result,3.0);fgi_set_state_x(index,2u);
 if (wave.w&0x80000000u)!=0u{paths[fgi_common_base(index)].y=0xfffffff0u|reason;}
 ${!primary?`if (wave.w&GI_OPTICAL_SAMPLE_WAVE_BIT)!=0u&&arrayLength(&outgoing)>=GI_OPTICAL_SAMPLE_BANKS*wave.y{
   let p=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
   outgoing[gi_optical_sample_index(4u,wave.y,index)]=vec4f(p,f32(GI_OPTICAL_ENDPOINT_SURFACE+4u*fgi_state(index).z));
   outgoing[gi_optical_sample_index(5u,wave.y,index)]=bitcast<vec4f>(vec4u(hit.identity.y,hit.geometry.xyz));
 }`:""}
 return false;
}
${primary?`@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
 if lid==0u{atomicStore(&pendingCount,0u);}workgroupBarrier();
 var needs=false;var slot=0u;
 if id.x<actual.w&&id.x<wave.y{needs=evaluate_field(id.x,id.x);if needs{slot=atomicAdd(&pendingCount,1u);}}
 workgroupBarrier();
 if lid==0u{let n=atomicLoad(&pendingCount);pendingBase=atomicAdd(&residualArgs[3],n);
  if n>0u{let end=pendingBase+n;atomicMax(&residualArgs[0],(end+31u)/32u);atomicMax(&residualArgs[4],(end+63u)/64u);atomicMax(&residualArgs[7],end);}}
 workgroupBarrier();
 if needs&&pendingBase+slot<arrayLength(&residualLanes){residualLanes[pendingBase+slot]=vec2u(id.x,id.x);}
}`:`@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 if id.x<actual.w&&id.x<wave.y&&id.x<arrayLength(&pathMap){_=evaluate_field(id.x,pathMap[id.x]);}
}`}
`;}
export function giForwardShadeWgsl(physical:boolean,sourceGrid=false,phase:"plain"|"primary"|"secondary"|"generic-primary"|"generic-secondary"="plain",dielectric=false,medium=false,retiredConnection=false,eventClass:SecondaryEventClass="all",compactHits=false,compactMaterials=false,terminalFrontier=false,lightingField=false,sourceRayDemand=false,fieldResolvedExternally=false,primaryFrontier=false):string{
 const ordinary=eventClass==="ordinary",typed=eventClass!=="all",complexDielectric=dielectric&&!ordinary;
 if(retiredConnection)throw new Error("Historical reciprocal optical candidate retired");
 if(typed&&phase!=="generic-secondary")throw new Error("Typed outgoing requires actual shared continuation");
 const generic=phase==="generic-primary"||phase==="generic-secondary";
 if(lightingField&&!generic)throw new Error("Current scene lighting owns the ordinary terminal product, requires the shared transport");
 if(sourceRayDemand&&(!lightingField||!compactHits||!generic))throw new Error("Current source demand requires actual raw compact source facts");
 if(terminalFrontier&&(!generic||!typed||phase!=="generic-secondary"))throw new Error("Terminal frontier requires typed shared continuation");
 const primary=phase==="primary"||phase==="generic-primary";
 const secondary=phase==="secondary"||phase==="generic-secondary";
 const localField=lightingField&&(!fieldResolvedExternally||(secondary&&!medium));
 return /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${phase!=="plain"?GI_SECONDARY_MATERIAL_WGSL:""}
${localField?`@group(1) @binding(0) var<storage,read> currentLightingField:array<u32>;
${giCurrentLightingFieldWgsl("currentLightingField")}`:""}
${sourceRayDemand&&localField?giForwardSourceDemandWgsl():""}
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
${localField?GI_CURRENT_LIGHTING_RESPONSE_WGSL:""}
${generic?`@group(0) @binding(0) var<uniform> genericCount:vec4u;`:`
@group(0) @binding(0) var<storage,read_write> fgi_arena:array<atomic<u32>>;
fn fgi_word(i:u32)->u32{return atomicLoad(&fgi_arena[i]);}
`}
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read> hits:array<${compactHits?"u32":"GiSceneHit"}>;
${compactHits?giCompactFactArenaWgsl("hits"):""}
${generic?(lightingField?"@group(0) @binding(3) var<storage,read_write> fieldDiffuseResidual:array<u32>;":""):"@group(0) @binding(3) var<storage,read> materials:array<GiSceneMaterial>;"}
@group(0) @binding(4) var<uniform> wave:vec4u;
${lightingField?giFieldDiffuseResidualWgsl("fieldDiffuseResidual",true):""}
${generic?`@group(0) @binding(5) var<storage,read_write> outgoing:array<vec4f>;`:`@group(0) @binding(5) var results:texture_storage_2d<rgba32float,write>;`}
${phase!=="plain"?`${giForwardPathWgsl(dielectric,medium)}
@group(0) @binding(6) var<storage,read_write> paths:array<vec4u>;`:""}
${primary?`@group(0) @binding(7) var<storage,read> exactMaterials:array<${compactMaterials?"u32":"GiSecondaryMaterial"}>;`:""}
${primary&&generic?`@group(0) @binding(8) var<storage,read> primaryOrigins:array<vec4f>;${primaryFrontier?"@group(0) @binding(9) var<storage,read> primaryResidualLanes:array<vec2u>;":""}`:""}
${secondary?`@group(0) @binding(7) var<storage,read> pathMap:array<${typed?"vec2u":"u32"}>;
@group(0) @binding(8) var<uniform> secondaryCount:vec4u;
@group(0) @binding(9) var<storage,read> exactMaterials:array<${compactMaterials?"u32":"GiSecondaryMaterial"}>;`:""}
${phase!=="plain"&&compactMaterials?giCompactMaterialArenaWgsl("exactMaterials",false):""}
${terminalFrontier?`@group(0) @binding(10) var<storage,read_write> scatterLanes:array<vec2u>;
@group(0) @binding(11) var<storage,read_write> scatterArgs:array<atomic<u32>>;`:""}
${ordinary?`struct FgiOrdinaryOutgoingPath {state:vec4u,local:vec4f,throughput:vec4f,position:vec4f${medium?",skySource:vec4f":""}}`:""}
${generic?`
${GI_OPTICAL_SAMPLE_WGSL}
fn fgi_rgb_valid(v:vec3f)->bool{return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
${secondary&&!medium?giForwardDeltaSourceWgsl(GI_DELTA_SOURCE_ENABLED|(sourceGrid?GI_DELTA_SOURCE_GRID:0)|(physical?(GI_DELTA_SOURCE_CELESTIAL|GI_DELTA_SOURCE_CLEAR_SKY):0),complexDielectric,{medium:false,bindGrid:false}):""}
fn generic_publish(index:u32,rgb:vec3f){if fgi_rgb_valid(rgb){outgoing[index]=vec4f(rgb,select(2.0,3.0,fgi_local(index).w==2.0));fgi_set_state_x(index,2u);}}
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
 ${phase!=="plain"?`fgi_set_state_x(recordIndex-wave.x,2u);`:""}
}
`}
// Generic outgoing distinguishes exact physical completion and current
// qualified low-frequency scene estimates (status3); neither is pending.
struct FgiIncident {rgb:vec3f,ready:bool,estimated:bool,fieldKind:u32}
fn fgi_incident(
  ray: GiSceneRay,
  hit: ${generic&&compactHits?"GiCompactShadeHit":"GiSceneHit"},
  ${generic?"":"mat: GiSceneMaterial,"}
  receiver: vec3f,
  lane: u32,
  delta: bool,
  inVacuum: bool
) -> FgiIncident {
 if hit.identity.x==0u {
   // Actual authored/none source explicitly owns the raw escape map, even
   // while its separate directional Sun or gas parameters remain bound.
   ${generic?'if (wave.w&2048u)!=0u{return FgiIncident(sample_native_environment_mip(environment_map,ray.directionFar.xyz,0u),true,false,0u);}':""}
   return FgiIncident(gi_environment(ray.originNear.xyz,ray.directionFar.xyz),true,false,0u);
 }
 let hitGeometric=${generic&&compactHits?"hit.geometric":"hit.attributes.geometric"};
 if hit.identity.x!=1u||hitGeometric.w==0.0${generic?"":"||mat.diffuse.w<=0.0"} {return FgiIncident(vec3f(0.0),false,false,0u);}
 if (hit.identity.w & ${GPU_INSTANCE_FLAGS.Transparent}u)!=0u{return FgiIncident(vec3f(0.0),false,false,0u);}
 ${phase!=="plain"?`
 let full=${compactMaterials?"gi_compact_material_load(lane)":"exactMaterials[lane]"};
 let kind=bitcast<u32>(full.glossy.w);
 // A physically qualified base/independent zero-scattering material is
 // terminal by its actual closure, not by an authored sky name or tag.
 // Positive extensions/dielectric are never inferred from base zeros.
 let zeroScatter=full.energy.w==1.0&&kind<=2u&&all(full.diffuse.rgb==vec3f(0.0))&&all(full.specular==vec4f(0.0));
 let terminal=full.energy.w==2.0||zeroScatter;
 let terminalUnlit=full.energy.w==2.0&&kind==4u;
 let materialNormal=full.normal.xyz;let materialEmission=full.emission.rgb;
 `:`
 let tag=bitcast<u32>(mat.emission.w);
 let terminal=tag==0xc0000000u&&mat.diffuse.w==GI_MATERIAL_RAY_DEPENDENT;
 let terminalUnlit=false;
 let materialNormal=mat.normal.xyz;let materialEmission=mat.emission.rgb;
 `}
 // Existing Native exact directionally-evaluated terminal sky.
 if terminal{
   if terminalUnlit||delta{return FgiIncident(materialEmission,true,false,0u);}
   ${sourceGrid?`let hitP=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
   let fraction=${generic&&compactHits?"fgi_source_partition(gi_compact_shade_to_full(hit,ray),receiver,hitP)":"fgi_source_partition(hit,receiver,hitP)"};
   if fraction>=0.0&&fraction<=1.0{return FgiIncident(materialEmission*(1.0-fraction),true,false,0u);}`:`if (wave.w&1u)==0u{return FgiIncident(materialEmission,true,false,0u);}`}
 }
 ${localField?(fieldResolvedExternally?`if delta{ ${giForwardFieldResponseBody(physical,sourceRayDemand)} }`:giForwardFieldResponseBody(physical,sourceRayDemand)):""}
 return FgiIncident(vec3f(0.0),false,false,0u);
}
${terminalFrontier?"fn terminal_lane(id:vec3u)":"@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u)"}{
 ${generic?`
 let job=id.x;if job>=genericCount.w||job>=wave.y{return;}
 ${secondary?`
 ${typed?`if wave.y>arrayLength(&pathMap){return;}let entry=pathMap[${ordinary?"job":"wave.y-1u-job"}];let lane=entry.x;let index=entry.y;if lane>=wave.y{return;}`:`let lane=job;if lane>=arrayLength(&pathMap){return;}let index=pathMap[lane];`}
 if index>=wave.y||index>=fgi_path_capacity()||index>=arrayLength(&outgoing){return;}
 ${lightingField&&!fieldResolvedExternally?"gi_diffuse_residual_clear(lane);":""}
 ${ordinary?`let path=FgiOrdinaryOutgoingPath(fgi_state(index),fgi_local(index),fgi_throughput(index),fgi_position(index)${medium?",fgi_sky_source(index)":""});`:"let path=fgi_load_path(index,lane);"}if path.state.x!=1u||(path.local.w!=1.0&&path.local.w!=2.0)||(path.throughput.w!=1.0&&path.throughput.w!=2.0){return;}
 // Intermediate medium requires true common physical T/S. Until its
 // qualified product is available, no clear/black substitution.
 ${medium?"if path.skySource.z!=1.0&&path.skySource.z!=2.0{return;}":"if (wave.w&64u)!=0u{return;"+"}"}
 let ray=rays[lane];let hit=${compactHits?"gi_compact_shade_hit_load(lane,gi_compact_hit_capacity())":"hits[lane]"};
 let hitGeometric=${compactHits?"hit.geometric":"hit.attributes.geometric"};
 var pathLocal=path.local.rgb;
 ${!medium?`if path.throughput.w==2.0{
   ${sourceGrid?"":"if (wave.w&2u)!=0u{fgi_set_pending(index,33u);return;}"}
   // No participating-media update ran. The same source evaluator handles
   // actual finite intersections and any actual solid Beer locally.
   let deltaEval=fgi_delta_source_before_medium(index,path.position.xyz,ray,${compactHits?"gi_compact_shade_to_full(hit,ray)":"hit"});
   if deltaEval.w!=1.0{fgi_set_pending(index,34u);return;}
   let nextLocal=pathLocal+path.throughput.rgb*deltaEval.xyz;
   if !fgi_rgb_valid(nextLocal){fgi_set_pending(index,35u);return;}
   pathLocal=nextLocal;fgi_set_local(index,vec4f(pathLocal,path.local.w));
 }`:"// Actual medium route already paid all qualified delta source Le with the pre-segment beta."}
 var interval=vec3f(1.0);
 ${complexDielectric?`
 if !gi_medium_valid(path.medium,wave.z){return;}
 if path.medium.header.x>0u{
   if hit.identity.x!=1u{return;} // true solid exit is still owed, not sky
   let hitP=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
   let beer=gi_medium_beer(path.medium,length(hitP-path.position.xyz),wave.z);
   if beer.w!=1.0{return;}interval=beer.rgb;
 }
 `:""}
 var incident=fgi_incident(ray,hit,path.position.xyz,lane,path.throughput.w==2.0,${complexDielectric ? "path.medium.header.x==0u" : "true"});
 ${medium?`if hit.identity.x==0u&&path.skySource.y==1.0{ ${physical?`if textureDimensions(environment_map,0).x<=1u{
     let planet=atmosphere_world_to_planet_radius(ray.originNear.xyz,atmosphere.world_to_unit,atmosphere.bottom_radius);
     incident.rgb=atmosphere_sky_radiance_lut(planet,ray.directionFar.xyz,atmosphere,transmittance,sky_view,atmosphere_sampler)*atmosphere.sky_luminance_scale*path.skySource.x;
   }else if atmosphere.sky_ibl_scale>0.0{incident.rgb*=path.skySource.x/atmosphere.sky_ibl_scale;}
   else{incident.ready=false;}`:`incident.rgb*=path.skySource.x;`} }`:""}
 ${localField?`let reason=incident.fieldKind&65535u;
 if (wave.w&16384u)!=0u&&(reason==1u||reason==128u||reason==256u){paths[fgi_common_base(index)].y=0xfe000000u|min(8u,(incident.fieldKind>>16u)+fgi_state(index).z);}
 if !incident.ready&&(reason==128u||reason==256u){gi_diffuse_residual_full(lane,incident.rgb);}else if !incident.ready&&(reason==16u||reason==32u){gi_diffuse_residual_write(lane,incident.rgb,reason==16u);}if reason==64u{gi_diffuse_residual_pending(lane);fgi_set_pending(index,36u);return;}`:""}
 if incident.ready&&fgi_rgb_valid(incident.rgb){
   if incident.estimated{fgi_set_local(index,vec4f(pathLocal,2.0));}
   let complete=pathLocal+path.throughput.rgb*interval*incident.rgb;
   generic_publish(index,complete);
   if incident.estimated&&(wave.w&0x80000000u)!=0u&&fgi_state(index).x==2u{paths[fgi_common_base(index)].y=0xfffffff0u|(incident.fieldKind&65535u);}
   if (wave.w&GI_OPTICAL_SAMPLE_WAVE_BIT)!=0u&&arrayLength(&outgoing)>=GI_OPTICAL_SAMPLE_BANKS*wave.y&&fgi_rgb_valid(complete)&&hit.identity.x<=1u{
     // Only the actual terminal event. A roulette/zero/unknown path does
     // not invent a reusable endpoint. Depth is actual sampled prefix.
     let endKind=select(GI_OPTICAL_ENDPOINT_ENVIRONMENT,GI_OPTICAL_ENDPOINT_SURFACE,hit.identity.x==1u);
     let endpoint=select(ray.directionFar.xyz,ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x,hit.identity.x==1u);
     outgoing[gi_optical_sample_index(4u,wave.y,index)]=vec4f(endpoint,f32(endKind+4u*path.state.z));
     outgoing[gi_optical_sample_index(5u,wave.y,index)]=bitcast<vec4f>(vec4u(hit.identity.y,hit.geometry.xyz));

   }
 }
 `:`
 ${primaryFrontier?"if job>=arrayLength(&primaryResidualLanes){return;}let lane=primaryResidualLanes[job].x;":"let lane=job;"}if lane>=fgi_path_capacity()||lane>=arrayLength(&outgoing){return;}
 ${lightingField&&!fieldResolvedExternally?"gi_diffuse_residual_clear(lane);":""}
 let clearLocal=fgi_local(lane);
 ${primaryFrontier?(medium?"let clearBeta=fgi_throughput(lane);let clearSky=fgi_sky_source(lane);":""):(medium?"let clearBeta=fgi_throughput(lane);let clearSky=fgi_sky_source(lane);fgi_store_common(lane,vec4u(0),clearLocal,clearBeta,vec4f(0));fgi_set_sky_source(lane,vec4f(1,0,clearSky.z,clearSky.w));":"fgi_store_common(lane,vec4u(0),vec4f(0),vec4f(0),vec4f(0));")+"outgoing[lane]=vec4f(0.0);"}
 ${primaryFrontier?"":`if (wave.w&GI_OPTICAL_SAMPLE_WAVE_BIT)!=0u&&arrayLength(&outgoing)>=GI_OPTICAL_SAMPLE_BANKS*wave.y{
   for(var bank=1u;bank<GI_OPTICAL_SAMPLE_BANKS;bank++){outgoing[gi_optical_sample_index(bank,wave.y,lane)]=vec4f(0.0);}
 }`}
 ${dielectric?"let clearHeader=fgi_medium_header(lane);let clearEta=bitcast<f32>(clearHeader.w);if clearHeader.z!=1u||clearHeader.x>GI_MEDIUM_MAX_DEPTH||!(clearEta>0.0&&clearEta<=3.402823466e38){return;}":""}
 ${medium?"if clearSky.z!=1.0&&clearSky.z!=2.0{return;}":"if (wave.w&128u)!=0u{return;}"} // actual primary medium owed by this consumer
 let ray=rays[lane];let hit=${compactHits?"gi_compact_shade_hit_load(lane,gi_compact_hit_capacity())":"hits[lane]"};
 if !all(abs(ray.directionFar.xyz)<=vec3f(1.0001))||dot(ray.directionFar.xyz,ray.directionFar.xyz)<0.99{return;}
 let actualOrigin=primaryOrigins[lane];
 // Exact source partition requires the true physical receiver point, not
 // numerically offset ray origin. Missing origin remains unknown only when
 // relevant represented authored source overlap exists.
 if actualOrigin.w!=1.0&&(wave.w&1u)!=0u{return;}
 let origin=select(ray.originNear.xyz,actualOrigin.xyz,actualOrigin.w==1.0);
 var interval=vec3f(1.0);
 ${dielectric?`
 if clearHeader.x>0u{
   let solid=fgi_load_medium(lane);if !gi_medium_valid(solid,wave.z){return;}
   if hit.identity.x!=1u{return;}
   if (wave.w&1024u)!=0u{
     let point=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
     let beer=gi_medium_beer(solid,length(point-origin),wave.z);if beer.w!=1.0{return;}interval=beer.rgb;
   }
 }
 `:""}
 let incident=fgi_incident(ray,hit,origin,lane,false,${dielectric ? "clearHeader.x==0u" : "true"});
 ${localField?`let reason=incident.fieldKind&65535u;
 if (wave.w&16384u)!=0u&&(reason==1u||reason==128u||reason==256u){paths[fgi_common_base(lane)].y=0xfe000000u|min(8u,incident.fieldKind>>16u);}
 if !incident.ready&&(reason==128u||reason==256u){gi_diffuse_residual_full(lane,incident.rgb);}else if !incident.ready&&(reason==16u||reason==32u){gi_diffuse_residual_write(lane,incident.rgb,reason==16u);}if reason==64u{gi_diffuse_residual_pending(lane);fgi_set_pending(lane,36u);return;}`:""}
 if incident.ready{if incident.estimated{fgi_set_local(lane,vec4f(clearLocal.rgb,2.0));}generic_publish(lane,${medium?"clearLocal.rgb+clearBeta.rgb*":""}interval*incident.rgb);if incident.estimated&&(wave.w&0x80000000u)!=0u&&fgi_state(lane).x==2u{paths[fgi_common_base(lane)].y=0xfffffff0u|(incident.fieldKind&65535u);}}
 `}
 `:phase==="secondary"?`
 let lane=id.x;if lane>=secondaryCount.w||lane>=arrayLength(&pathMap){return;}
 let i=pathMap[lane];let recordIndex=wave.x+i;
 if i>=wave.y||recordIndex>=fgi_count()||i>=fgi_path_capacity(){return;}
 let path=fgi_load_path(i,lane);if path.state.x!=1u||path.local.w!=1.0||path.throughput.w!=1.0{return;}
 let ray=rays[lane];let incident=fgi_incident(ray,${compactHits?"gi_compact_hit_load(lane,gi_compact_hit_capacity(),ray)":"hits[lane]"},materials[lane],path.position.xyz,lane,false,true);
 if !incident.ready||!fgi_rgb_valid(incident.rgb){return;}
 let receiver=fgi_record_word(recordIndex);let incoming=path.local.rgb+path.throughput.rgb*incident.rgb;
 let response=fgi_receiver_response(receiver,fgi_sample(receiver),incoming);
 if response.valid{fgi_publish(recordIndex,response.d,response.s);}
 `:`
 let i=id.x;let recordIndex=wave.x+i;
 if i>=wave.y||recordIndex>=fgi_count(){return;}
 ${phase==="primary"?`fgi_store_common(i,vec4u(0),vec4f(0),vec4f(0),vec4f(0));`:""}
 let p=fgi_record_word(recordIndex);
 if !fgi_valid_receiver(p){return;}
 if (fgi_word(p+19u)&255u)==2u||fgi_readf(p+28u).w!=1.0{return;}
 let l=fgi_sample(p);let n=fgi_readf(p+12u).xyz;let g=fgi_readf(p+8u).xyz;
 if dot(l,g)<=0.0||dot(l,n)<=0.0{fgi_publish(recordIndex,vec3f(0.0),vec3f(0.0));return;}
 let ray=rays[i];if dot(ray.directionFar.xyz,l)<0.99999{return;}
 let incoming=fgi_incident(ray,${compactHits?"gi_compact_hit_load(i,gi_compact_hit_capacity(),ray)":"hits[i]"},materials[i],fgi_readf(p+4u).xyz,i,false,true);
 if !incoming.ready{return;}
 let response=fgi_receiver_response(p,l,incoming.rgb);
 if response.valid{fgi_publish(recordIndex,response.d,response.s);}
 `}
 }
${terminalFrontier?`// Actual terminal work publishes only unresolved lanes back to the physical
// scatter frontier. Completed radiance never pays NEE/seed dispatch again.
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let job=id.x;if job>=genericCount.w||job>=wave.y||wave.y>arrayLength(&pathMap){return;}
 let entry=pathMap[${ordinary?"job":"wave.y-1u-job"}];let lane=entry.x;let index=entry.y;
 if lane>=wave.y||index>=wave.y||index>=fgi_path_capacity()||index>=arrayLength(&outgoing){return;}
 terminal_lane(id);
 if fgi_state(index).x==2u{return;}
 let at=atomicAdd(&scatterArgs[3],1u);
 if at>=wave.y||wave.y>arrayLength(&scatterLanes){fgi_set_pending(index,37u);return;}
 scatterLanes[${ordinary?"at":"wave.y-1u-at"}]=entry;
 let end=at+1u;atomicMax(&scatterArgs[0],(end+31u)/32u);atomicMax(&scatterArgs[4],(end+63u)/64u);atomicMax(&scatterArgs[7],end);
}`:""}
`;
}


// The forward receiver uses the same source geometry and exact Core8 + MASK
// continuation as dynamic GI, but transports actual outgoing material response.
// One uniform draw over the complete spatial physical support has full
// support; unshadowed records are known zero in this residual (in capture).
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
 let pos=fgi_readf(p+4u).xyz;let proposal=grid_proposal_domain(pos);
 if !proposal.valid{return;}let total=proposal.count;
 if total==0u{localResults[i]=vec4f(0.0,0.0,0.0,1.0);return;}
 let key=fgi_read4(p);
 let seed=mix32(key.y^mix32(key.z)^mix32(key.w)^mix32(fgi_word(p+4u))^mix32(fgi_word(p+5u))^mix32(fgi_word(p+6u))^mix32(fgi_word(6u))^0x188fc187u);
 let idx=pick_uniform(seed,total);
 if !idx.valid{return;}
 let sourceIndex=grid_proposal_index(proposal,idx.index);if sourceIndex>=arrayLength(&lights){return;}let source=lights[sourceIndex];
 if !light_grid_casts_shadow(source.posOrDirType.w){
   localResults[i]=vec4f(0.0,0.0,0.0,1.0);return;
 }
 let g=fgi_readf(p+8u).xyz;let nr=fgi_readf(p+12u);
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

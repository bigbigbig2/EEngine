import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { WORLD_PROBE_SPATIAL_WGSL, worldProbeSpatialBindingsWgsl, WORLD_PROBE_LIMIT } from "./world_probe_spatial.js";
export const WORLD_INCIDENT_FIELD_BYTES=144;
export const VIEW_INCIDENT_FIELD_BYTES=288;

export const WORLD_PROBE_SETTINGS_BYTES=48;

/** Real SH2 angular moments and conditional directional observations, shared by the world field and its actual receiver. */
export const WORLD_INCIDENT_FIELD_WGSL=/* wgsl */`
struct WorldIncidentField{coeff:array<vec4f,9>}
// Four disjoint angular strata of the SAME actual positive-weight EMA
// estimator (one actual draw updates one stratum; no duplicated rays).
// Raw sample.weightedLi.w is its stratum's probability mass; a represented
// unknown still owns mass and zero known Li. Display picks with that mass
// and publishes its selected draw with w=1. Raw field is SH; display's RGB
// positions own representative integral/kernel response only.
struct IncidentAngularSample{directionState:vec4f,weightedLi:vec4f}
struct ViewIncidentField{field:WorldIncidentField,samples:array<IncidentAngularSample,4>,irradiance:vec4f}
fn incident_sample_hash(x:u32)->u32{var h=x;h^=h>>16u;h*=0x7feb352du;h^=h>>15u;h*=0x846ca68bu;return h^(h>>16u);}
fn incident_sample_rand(x:u32)->f32{return(f32(incident_sample_hash(x)>>8u)+0.5)*(1.0/16777216.0);}

fn world_sh(w:vec3f)->array<f32,9>{
 return array<f32,9>(0.2820947918,0.4886025119*w.y,0.4886025119*w.z,0.4886025119*w.x,
  1.0925484306*w.x*w.y,1.0925484306*w.y*w.z,0.3153915653*(3.0*w.z*w.z-1.0),
  1.0925484306*w.x*w.z,0.5462742153*(w.x*w.x-w.y*w.y));
}
fn world_field_available(f:WorldIncidentField)->bool{return f.coeff[0].w>0.0;}
fn world_field_known(f:WorldIncidentField)->bool{return world_field_available(f)&&f.coeff[1].w==1.0;}
fn world_field_irradiance_signed(f:WorldIncidentField,n:vec3f)->vec3f{
 let y=world_sh(n);var e=f.coeff[0].rgb*y[0]*3.141592653589793;
 for(var i=1u;i<4u;i++){e+=f.coeff[i].rgb*y[i]*2.094395102393195;}
 for(var i=4u;i<9u;i++){e+=f.coeff[i].rgb*y[i]*0.7853981633974483;}
 return e;
}
fn world_field_irradiance(f:WorldIncidentField,n:vec3f)->vec3f{
 // Only the independent local spatial similarity metric uses this low-order estimate.
 return max(world_field_irradiance_signed(f,n),vec3f(0.0));
}
fn world_irradiance_kernel_projected(n:vec3f,wi:vec3f)->f32{
 // SH addition theorem, exactly the three cosine-band factors above.
 let c=dot(n,wi);return 0.25+0.5*c+0.15625*(3.0*c*c-1.0);
}

`;


// Wicked Engine's MIT DDGI ray allocation and field update are adapted here
// to the existing software triangle/Native endpoint service. No surface-card
// address lookup or receiver-born source records. Godot's MIT fine occupancy
// product owns geometry support separately from directional radiance.
export const WORLD_PROBE_RAY_CAPACITY=8192;
export const WORLD_PROBE_RECORD_BYTES=416;
export const WORLD_PROBE_IRRADIANCE_BYTES=64*16;
// Positive projected irradiance, not a second lighting solve. Wicked
// Engine MIT DDGI octahedral receiver directions (67d62580), and the
// Godot MIT oct fold convention. Both estimators consume identical actual
// ray radiance and the same history weights.
const WORLD_PROBE_IRRADIANCE_WGSL=`
fn incident_irradiance_decode(t:vec2f)->vec3f{
 var n=vec3f(t,1.0-abs(t.x)-abs(t.y));
 if n.z<0.0{n=vec3f((vec2f(1.0)-abs(n.yx))*select(vec2f(-1.0),vec2f(1.0),n.xy>=vec2f(0.0)),n.z);}
 return normalize(n);
}
fn incident_irradiance_encode(n:vec3f)->vec2f{
 let p=n/max(1e-20,abs(n.x)+abs(n.y)+abs(n.z));
 return select((vec2f(1.0)-abs(p.yx))*select(vec2f(-1.0),vec2f(1.0),p.xy>=vec2f(0.0)),p.xy,p.z>=0.0);
}
fn incident_irradiance_texel(n:vec2i)->u32{
 var p=n;
 // Each oct edge represents the same hemisphere seam with the other
 // axis reversed. Reflect corners twice; do not clamp to unrelated
 // directions or allocate duplicate border texels.
 if p.x<0{p.x=-p.x-1;p.y=7-p.y;}
 else if p.x>7{p.x=15-p.x;p.y=7-p.y;}
 if p.y<0{p.y=-p.y-1;p.x=7-p.x;}
 else if p.y>7{p.y=15-p.y;p.x=7-p.x;}
 return u32(p.x+8*p.y);
}
`;
export const WORLD_PROBE_RECORD_WGSL=`
struct WorldProbeRecord{
 field:WorldIncidentField,
 samples:array<IncidentAngularSample,8>,
 epochs:vec4u, // actual layout epoch, local geometry epoch, ray sequence, reserved
}
`;

export function worldProbeBindingsWgsl(group:number,binding:number,irradianceBinding=binding+3):string{return /* wgsl */`
${WORLD_PROBE_SPATIAL_WGSL}${worldProbeSpatialBindingsWgsl(group,binding)}
${WORLD_PROBE_RECORD_WGSL}${WORLD_PROBE_IRRADIANCE_WGSL}
@group(${group}) @binding(${binding+2}) var<storage,read> worldProbeRecords:array<WorldProbeRecord>;
@group(${group}) @binding(${irradianceBinding}) var<storage,read> worldProbeIrradiance:array<vec4f>;
fn worldProbeValid(i:u32)->bool{
 if i>=arrayLength(&probeStates)||i>=arrayLength(&worldProbeRecords){return false;}
 let s=probeStates[i];let epochs=worldProbeRecords[i].epochs;
 return s.position.w>0.0&&s.status.y!=0u&&epochs.x==s.status.y&&epochs.y==s.status.x&&
 worldProbeRecords[i].field.coeff[0].w>0.0;
}
fn worldProbeIrradianceSample(i:u32,n:vec3f)->vec3f{
 let xy=(incident_irradiance_encode(n)*0.5+0.5)*8.0-0.5;
 let lo=vec2i(floor(xy));let f=fract(xy);let base=i*64u;
 let a=worldProbeIrradiance[base+incident_irradiance_texel(lo)].rgb;
 let b=worldProbeIrradiance[base+incident_irradiance_texel(lo+vec2i(1,0))].rgb;
 let c=worldProbeIrradiance[base+incident_irradiance_texel(lo+vec2i(0,1))].rgb;
 let d=worldProbeIrradiance[base+incident_irradiance_texel(lo+vec2i(1,1))].rgb;
 return mix(mix(a,b,f.x),mix(c,d,f.x),f.y);
}
fn worldProbeSampleAt(point:vec3f,normal:vec3f,irradianceNormal:vec3f,withMoments:bool)->ViewIncidentField{
 var f:ViewIncidentField;let near=worldProbeInfluence(point,normal);
 var total=0.0;var unsupported=0.0;var known=true;var mass:array<f32,4>;
 let seed=incident_sample_hash(bitcast<u32>(point.x)^incident_sample_hash(bitcast<u32>(point.y))^incident_sample_hash(bitcast<u32>(point.z)));
 for(var j=0u;j<8u;j++){
  let w=near.weight[j];let i=near.index[j];
  if !(w>0.0){continue;}
  if !worldProbeValid(i){unsupported+=w;continue;}
  total+=w;
  f.irradiance=vec4f(f.irradiance.rgb+w*worldProbeIrradianceSample(i,irradianceNormal),0.0);
  if withMoments{
   for(var k=0u;k<9u;k++){f.field.coeff[k]+=w*worldProbeRecords[i].field.coeff[k];}
  }else{
   // Terminal needs actual angular draws and completion metadata, not
   // another nine RGB moment interpolation.
   f.field.coeff[0].w+=w*worldProbeRecords[i].field.coeff[0].w;
   f.field.coeff[6].w+=w*worldProbeRecords[i].field.coeff[6].w;
   f.field.coeff[7].w+=w*worldProbeRecords[i].field.coeff[7].w;
  }
  known=known&&worldProbeRecords[i].field.coeff[1].w==1.0;
  let sequence=worldProbeRecords[i].epochs.z;
  // Stratified mixture of the exact same full-sphere estimator. Adjacent
  // antipodal octants are grouped into four display reservoirs; below-Ng
  // directions keep their probability mass and have zero receiver kernel.
  for(var k=0u;k<8u;k++){
   let q=k%4u;let a=worldProbeRecords[i].samples[k];let wm=w*clamp(a.weightedLi.w,0.0,1.0);
   let m=mass[q]+wm;
   if wm>0.0&&incident_sample_rand(seed^incident_sample_hash(sequence)^incident_sample_hash(i*8u+k))*m<wm{f.samples[q]=a;}
   mass[q]=m;
  }
 }
 if total<=0.0{return f;}
 if withMoments{for(var k=0u;k<9u;k++){f.field.coeff[k]/=total;}}
 else{f.field.coeff[0].w/=total;f.field.coeff[6].w/=total;f.field.coeff[7].w/=total;}
 f.irradiance=vec4f(f.irradiance.rgb/total,1.0);
 for(var k=0u;k<4u;k++){f.samples[k].weightedLi.w=mass[k]/total;}
 f.field.coeff[1].w=select(2.0,1.0,known&&unsupported==0.0);
 f.field.coeff[7].w=max(clamp(f.field.coeff[7].w,0.0,1.0),unsupported/(total+unsupported));
 f.field.coeff[8].w=-1.0;return f;
}
fn worldProbeSample(point:vec3f,normal:vec3f,withMoments:bool)->ViewIncidentField{
 return worldProbeSampleAt(point,normal,normal,withMoments);
}
`;}

export const WORLD_PROBE_SELECT_WGSL=/* wgsl */`
${WORLD_INCIDENT_FIELD_WGSL}${WORLD_PROBE_SPATIAL_WGSL}${WORLD_PROBE_RECORD_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u; // sequence, reset/lighting/moving flags
@group(0) @binding(1) var<storage,read> states:array<WorldProbeState>;
@group(0) @binding(2) var<storage,read_write> records:array<WorldProbeRecord>;
@group(0) @binding(3) var<storage,read_write> work:array<atomic<u32>>;
@group(0) @binding(4) var<storage,read_write> priority:array<u32>;
@group(0) @binding(5) var<storage,read_write> ranges:array<vec4u>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=arrayLength(&records){return;}
 ranges[i]=vec4u(0u);let s=states[i];var r=records[i];
 if !(s.position.w>0.0)||s.status.y==0u{
  if r.epochs.x!=0u{var empty:WorldProbeRecord;records[i]=empty;}return;
 }
 if (p.y&1u)!=0u||r.epochs.x!=s.status.y||r.epochs.y!=s.status.x{
  var empty:WorldProbeRecord;r=empty;r.epochs=vec4u(s.status.y,s.status.x,0u,0u);
 }else if (p.y&6u)!=0u{
  // Global distant illumination may change despite unaltered local geometry.
  // Keep temporal estimates provisional and limit their effective age;
  // genuinely changed local geometry above discards incompatible samples.
  r.field.coeff[2].w=min(r.field.coeff[2].w,8.0);
  r.field.coeff[1].w=2.0;
 }
 records[i]=r;
 let mean=r.field.coeff[3].w;let variance=r.field.coeff[4].w;let age=r.field.coeff[2].w;
 // A newly available page may resolve only probes that actually had
 // missing material/geometry angular observations. Existing valid values
 // keep their physical history, and missing probability mass stays missing.
 let fresh=age<16.0||((p.y&8u)!=0u&&r.field.coeff[6].w>0.0);
 // Variance controls extra work only; every valid probe retains its base bucket.
 let noisy=variance>0.01*max(mean*mean,1e-8)*max(1.0,min(age,256.0));
 let cls=select(select(2u,1u,noisy),0u,fresh);
 let at=atomicAdd(&work[2u+cls],1u);priority[cls*${WORLD_PROBE_LIMIT}u+at]=i;
}
`;

export const WORLD_PROBE_REQUEST_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${WORLD_INCIDENT_FIELD_WGSL}${WORLD_PROBE_SPATIAL_WGSL}${WORLD_PROBE_RECORD_WGSL}
const CAP:u32=${WORLD_PROBE_RAY_CAPACITY}u;
@group(0) @binding(0) var<uniform> p:vec4u;
@group(0) @binding(1) var<storage,read> states:array<WorldProbeState>;
@group(0) @binding(2) var<storage,read> records:array<WorldProbeRecord>;
@group(0) @binding(3) var<storage,read_write> work:array<u32>;
@group(0) @binding(4) var<storage,read> priority:array<u32>;
@group(0) @binding(5) var<storage,read_write> ranges:array<vec4u>;
@group(0) @binding(6) var<storage,read_write> rays:array<GiSceneRay>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let rank=id.x;let fresh=work[2];let noisy=work[3];let n=fresh+noisy+work[4];
 let buckets=CAP/4u;let picked=min(n,buckets);let extra=min(min(picked,buckets-picked),fresh+noisy);
 if rank==0u{work[0]=4u*(picked+extra);work[1]=n-picked;work[5]=picked;}
 if rank>=picked||n==0u{return;}
 // All valid probes get real positive update support. When the grid exceeds
 // budget rotate a compact population (no fixed spatial prefix). Otherwise
 // spend the remaining four-ray buckets on fresh/high-variance probes.
 let offset=select(0u,(p.x*buckets)%max(1u,n),n>buckets);
 let member=(rank+offset)%n;
 var i:u32;
 if member<fresh{i=priority[(member+p.x*max(1u,extra))%fresh];}
 else if member<fresh+noisy{i=priority[${WORLD_PROBE_LIMIT}u+(member-fresh+p.x*max(1u,extra))%noisy];}
 else{i=priority[2u*${WORLD_PROBE_LIMIT}u+(member-fresh-noisy+p.x*max(1u,extra))%max(1u,n-fresh-noisy)];}
 let k=select(4u,8u,rank<extra);
 let first=4u*(rank+min(rank,extra));let r=records[i];
 ranges[i]=vec4u(first,k,0u,0u);
 let seed=incident_sample_hash(i^incident_sample_hash(r.epochs.x));
 for(var j=0u;j<k;j++){
  let seq=r.epochs.z+j;
  let u=fract(incident_sample_rand(seed)+f32(seq)*0.7548776662466927);
  let v=fract(incident_sample_rand(seed^0x9e3779b9u)+f32(seq)*0.5698402909980532);
  let z=1.0-2.0*u;let radius=sqrt(max(0.0,1.0-z*z));let phi=6.28318530718*v;
  let d=normalize(vec3f(radius*cos(phi),radius*sin(phi),z));
  let l=first+j;work[8u+l]=i;
  rays[l]=GiSceneRay(vec4f(states[i].position.xyz,1e-5),vec4f(d,1e20),vec4u(0u,11u,bitcast<u32>(0.25),0u));
 }
}
`;

// The actual compact View dispatch remains a two-record ABI. The single
// shared endpoint owner lowers this count into its exact/material spans.
export const WORLD_PROBE_DISPATCH_WGSL=`
@group(0) @binding(0) var<storage,read> work:array<u32>;
@group(0) @binding(1) var<storage,read_write> args:array<vec4u>;
@compute @workgroup_size(1)fn main(){
 let cap=(arrayLength(&work)-8u)/7u;let n=min(cap,work[0]);
 args[0]=vec4u((n+63u)/64u,1u,1u,n);args[1]=vec4u(0u,1u,1u,0u);
}
`;

// The primary/local dispatch retains its previous ABI. The world-only
// variant publishes actual selected probe workgroups in record 1.
export const WORLD_PROBE_WORLD_DISPATCH_WGSL=`
@group(0) @binding(0) var<storage,read> work:array<u32>;
@group(0) @binding(1) var<storage,read_write> args:array<vec4u>;
@compute @workgroup_size(1)fn main(){
 let cap=(arrayLength(&work)-8u)/7u;let n=min(cap,work[0]);let probes=min(work[5],n/4u);
 args[0]=vec4u((n+63u)/64u,1u,1u,n);args[1]=vec4u(probes,1u,1u,probes);
}
`;

export const WORLD_PROBE_SPAN_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u; // capacity, actual trace span
@group(0) @binding(1) var<storage,read> work:array<u32>;
@group(0) @binding(2) var<storage,read_write> args:array<vec4u>;
@group(0) @binding(3) var<storage,read_write> rays:array<GiSceneRay>;
@compute @workgroup_size(1)fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;let first=i*p.y;let size=min(p.y,p.x-first);
 let total=min(work[0],p.x);let n=min(size,total-min(total,first));
 for(var j=n;j<min(size,((n+63u)/64u)*64u);j++){
  rays[first+j]=GiSceneRay(vec4f(0.0,0.0,0.0,1.0),vec4f(0.0,0.0,0.0,-1.0),vec4u(0u));
 }
 args[3u*i]=vec4u((n+31u)/32u,1u,1u,n);
 args[3u*i+1u]=vec4u((n+63u)/64u,1u,1u,n);
 args[3u*i+2u]=vec4u(select(0u,1u,n>0u),1u,1u,n);
}
`;

export const WORLD_PROBE_SCATTER_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u; // first, n, actual result word base, count word
@group(0) @binding(1) var<storage,read_write> work:array<u32>;
@group(0) @binding(2) var<storage,read> li:array<vec4f>;
@group(0) @binding(3) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(4) var<storage,read> args:array<u32>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=min(p.y,args[p.w]){return;}
 var v=li[i];
 let valid=(v.w==1.0||v.w==2.0)&&all(v.rgb>=vec3f(0.0))&&all(v.rgb<=vec3f(3.402823466e38));
 // Exact physical escape is complete. A surface carries the real known
 // direct/emissive plus available iterative diffuse/glossy field estimate.
 // Its unrepresented higher-order contribution is not a completed escape.
 v=select(vec4f(0.0),vec4f(v.rgb,select(2.0,1.0,hits[i].identity.x==0u&&v.w==1.0)),valid);
 let at=p.z+(p.x+i)*4u;let raw=bitcast<vec4u>(v);
 work[at]=raw.x;work[at+1u]=raw.y;work[at+2u]=raw.z;work[at+3u]=raw.w;
}
`;

export const WORLD_PROBE_PUBLISH_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${WORLD_INCIDENT_FIELD_WGSL}${WORLD_PROBE_RECORD_WGSL}${WORLD_PROBE_IRRADIANCE_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u;
@group(0) @binding(1) var<storage,read> ranges:array<vec4u>;
@group(0) @binding(2) var<storage,read_write> records:array<WorldProbeRecord>;
@group(0) @binding(3) var<storage,read> work:array<u32>;
@group(0) @binding(4) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(5) var<storage,read_write> irradianceAtlas:array<vec4f>;
var<workgroup> batchCount:u32;
var<workgroup> selectedProbe:u32;
var<workgroup> initialAge:f32;
var<workgroup> batchLi:array<vec4f,8>;
var<workgroup> batchDirection:array<vec3f,8>;
@compute @workgroup_size(64)fn main(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){
 // Selected ranks are exactly the actual request's contiguous ray batches.
 // Their identity is already in the compact work list; no full probe scan.
 if lane==0u{
  let rank=group.x;let picked=work[5];
  let extra=min(min(picked,${WORLD_PROBE_RAY_CAPACITY}u/4u-picked),work[2]+work[3]);
  let first=4u*(rank+min(rank,extra));
  let probeIndex=work[8u+first];selectedProbe=probeIndex;batchCount=ranges[probeIndex].y;initialAge=records[probeIndex].field.coeff[2].w;
 }
 let n=workgroupUniformLoad(&batchCount);let i=workgroupUniformLoad(&selectedProbe);
 let range=ranges[i];
 if lane<n{
  let ray=range.x+lane;let at=8u+3u*${WORLD_PROBE_RAY_CAPACITY}u+ray*4u;
  batchLi[lane]=bitcast<vec4f>(vec4u(work[at],work[at+1u],work[at+2u],work[at+3u]));
  batchDirection[lane]=rays[ray].directionFar.xyz;
 }
 workgroupBarrier();
 // Each lane owns one true octahedral directional irradiance texel, with
 // the exact same accepted/unknown observation and temporal weights as SH.
 let normal=incident_irradiance_decode((vec2f(f32(lane%8u),f32(lane/8u))+0.5)*0.25-1.0);
 var ageE=workgroupUniformLoad(&initialAge);
 let atlasIndex=i*64u+lane;
 var e=select(vec3f(0.0),irradianceAtlas[atlasIndex].rgb,ageE>0.0);
 for(var j=0u;j<n;j++){
  let v=batchLi[j];let valid=v.w==1.0||v.w==2.0;
  ageE=min(ageE+1.0,16777214.0);
  let alpha=1.0/min(ageE,select(256.0,32.0,(p.y&6u)!=0u));
  let projected=select(vec3f(0.0),v.rgb*12.566370614359172*max(0.0,dot(normal,batchDirection[j])),valid);
  e=mix(e,projected,alpha);
 }
 irradianceAtlas[atlasIndex]=vec4f(e,1.0);
 // All directional writes belong to this exact selected probe. The
 // original physical age was fetched once before any lane advances it.
 workgroupBarrier();
 if lane!=0u{return;}
 var r=records[i];
 for(var j=0u;j<n;j++){
  let wi=batchDirection[j];let sampleValue=batchLi[j];
  let valid=sampleValue.w==1.0||sampleValue.w==2.0;let unresolved=sampleValue.w!=1.0;
  let age=min(r.field.coeff[2].w+1.0,16777214.0);
  let alpha=1.0/min(age,select(256.0,32.0,(p.y&6u)!=0u));
  let basis=world_sh(wi);let weighted=select(vec3f(0.0),sampleValue.rgb*12.566370614359172,valid);
  let luma=select(0.0,dot(sampleValue.rgb,vec3f(0.2126,0.7152,0.0722)),valid);
  let prior=r.field.coeff[3].w;let mean=mix(prior,luma,alpha);
  let variance=max(0.0,mix(r.field.coeff[4].w,(luma-prior)*(luma-mean),alpha));
  for(var q=0u;q<9u;q++){r.field.coeff[q]=vec4f(mix(r.field.coeff[q].rgb,weighted*basis[q],alpha),r.field.coeff[q].w);}
  let effectiveAge=min(age,select(256.0,32.0,(p.y&6u)!=0u));
  // Physical unknown probability, not the old count, determines retained
  // known mass when a genuine lighting/geometry event changes the age cap.
  let unknown=mix(r.field.coeff[6].w,select(1.0,0.0,valid),alpha);
  r.field.coeff[0].w=effectiveAge*(1.0-clamp(unknown,0.0,1.0));
  r.field.coeff[2].w=age;r.field.coeff[3].w=mean;r.field.coeff[4].w=variance;
  r.epochs.z+=1u;r.field.coeff[5].w=f32(min(r.epochs.z,16777214u));
  r.field.coeff[6].w=unknown;
  r.field.coeff[7].w=mix(r.field.coeff[7].w,select(0.0,1.0,unresolved),alpha);
  r.field.coeff[1].w=select(1.0,2.0,r.field.coeff[7].w>0.0);
  r.field.coeff[8].w=-1.0;
  let sector=select(0u,1u,wi.x>=0.0)+select(0u,2u,wi.y>=0.0)+select(0u,4u,wi.z>=0.0);
  for(var q=0u;q<8u;q++){
   let retained=(1.0-alpha)*clamp(r.samples[q].weightedLi.w,0.0,1.0);
   var mass=retained;
   if q==sector{
    mass+=alpha;
    if retained==0.0||incident_sample_rand(i^incident_sample_hash(r.epochs.z)^incident_sample_hash(q+0x7939b989u))*mass<alpha{
     r.samples[q]=IncidentAngularSample(vec4f(wi,sampleValue.w),vec4f(weighted,mass));
    }
   }
   r.samples[q].weightedLi.w=mass;
  }
 }
 records[i]=r;
}
`;

export const WORLD_PROBE_VIEW_PUBLISH_WGSL= /* wgsl */`
${GI_SCENE_RAY_WGSL}${WORLD_INCIDENT_FIELD_WGSL}
@group(0) @binding(0) var<storage,read> work:array<u32>;
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read_write> field:array<ViewIncidentField>;

@group(0) @binding(5) var<uniform> usageParams:vec4u;
@group(0) @binding(6) var<storage,read> proposalInverse:array<f32>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=work[0]{return;}let index=work[8u+lane];let cap=(arrayLength(&work)-8u)/7u;
 let at=8u+3u*cap+lane*4u;let sampleValue=bitcast<vec4f>(vec4u(work[at],work[at+1u],work[at+2u],work[at+3u]));var old=field[index].field;
 let attempts=min(old.coeff[5].w+1.0,16777214.0);
 // Total physical attempts drive the progressive direction sequence;
 // current geometry/light epoch age drives the estimator. Weight never
 // depends on the sampled radiance (that would bias rare bright events).
 let age=min(old.coeff[2].w+1.0,16777214.0);
 let alpha=1.0/min(age,32.0);
 // Unknown directions belong to the real distribution with zero KNOWN
 // radiance, not completed black and not accepted-only renormalization.
 let e=unpack2x16snorm(rays[lane].rules.x);var ng=vec3f(e,1.0-abs(e.x)-abs(e.y));
 if ng.z<0.0{ng=vec3f((vec2f(1.0)-abs(ng.yx))*select(vec2f(-1.0),vec2f(1.0),ng.xy>=vec2f(0.0)),ng.z);}
 ng=normalize(ng);
 let inversePdf=proposalInverse[lane];
 let pdfValid=inversePdf>0.0&&inversePdf<=25.13275;
 let inverseDensity=select(0.0,inversePdf*(1.0/6.28318530718),pdfValid);
 let valid=pdfValid&&(sampleValue.w==1.0||sampleValue.w==2.0);
 let unresolved=sampleValue.w!=1.0||!pdfValid;
 let c=select(0.0,dot(sampleValue.rgb,vec3f(0.2126,0.7152,0.0722))*inverseDensity,valid);
 let previousMean=select(old.coeff[3].w,0.0,age==1.0);
 let mean=mix(previousMean,c,alpha);
 let variance=max(0.0,mix(select(old.coeff[4].w,0.0,age==1.0),(c-previousMean)*(c-mean),alpha));
 let basis=world_sh(rays[lane].directionFar.xyz);
 for(var j=0u;j<9u;j++){
  let known=select(vec3f(0.0),sampleValue.rgb*(basis[j]*inversePdf),valid);
  old.coeff[j]=vec4f(mix(old.coeff[j].rgb,known,alpha),old.coeff[j].w);
 }
 old.coeff[0].w=min(select(old.coeff[0].w,0.0,age==1.0)+select(0.0,1.0,valid),16777214.0);
 old.coeff[2].w=age;old.coeff[3].w=mean;old.coeff[4].w=variance;old.coeff[5].w=attempts;
 old.coeff[6].w=mix(old.coeff[6].w,select(1.0,0.0,valid),alpha);
 old.coeff[7].w=mix(old.coeff[7].w,select(0.0,1.0,unresolved),alpha);
 old.coeff[1].w=select(1.0,2.0,old.coeff[7].w>0.0);field[index].field=old;field[index].irradiance=vec4f(0.0);
 // Stratified directional reuse: four disjoint hemisphere quadrants.
 // Every actual observation belongs to one stratum. Maintain its exact
 // EMA probability mass and a conditional weighted reservoir; the sum is
 // the same distribution as the raw SH (including actual unknown draws).
 let axis=normalize(cross(select(vec3f(0.0,0.0,1.0),vec3f(0.0,1.0,0.0),abs(ng.z)>0.9),ng));
 let other=cross(ng,axis);let wi=rays[lane].directionFar.xyz;
 let sector=select(0u,1u,dot(axis,wi)>=0.0)+select(0u,2u,dot(other,wi)>=0.0);
 let weighted=select(vec3f(0.0),sampleValue.rgb*inversePdf,valid);
 for(var j=0u;j<4u;j++){
  let old=field[index].samples[j];let retained=(1.0-alpha)*clamp(old.weightedLi.w,0.0,1.0);
  var mass=retained;
  if j==sector{
   mass+=alpha;
   let random=incident_sample_rand(index^incident_sample_hash(usageParams.x)^incident_sample_hash(u32(attempts))^incident_sample_hash(j+0x7939b989u));
   if retained==0.0||random*mass<alpha{
    field[index].samples[j]=IncidentAngularSample(vec4f(wi,select(0.0,sampleValue.w,pdfValid)),vec4f(weighted,mass));
   }
  }
  field[index].samples[j].weightedLi.w=mass;
 }
}
`;


/** Only an uncovered primary request carries the actual receiver Ng and
 * finite source footprint in its private estimator record. Lower that
 * record to the canonical exact query inside the shared span; keep the
 * original direction/Ng unchanged for physical angular integration. */
export const WORLD_PROBE_LOCAL_TRACE_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u;
@group(0) @binding(1) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read> args:array<u32>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=args[p.x]||i>=arrayLength(&rays){return;}
 let r=rays[i];let v=unpack2x16snorm(r.rules.x);
 var n=vec3f(v,1.0-abs(v.x)-abs(v.y));
 if n.z<0.0{n=vec3f((vec2f(1.0)-abs(n.yx))*select(vec2f(-1.0),vec2f(1.0),n.xy>=vec2f(0.0)),n.z);}
 n=normalize(n);
 let magnitude=max(max(abs(r.originNear.x),abs(r.originNear.y)),abs(r.originNear.z));
 let bias=max(1e-5,magnitude*4.76837158203125e-7);
 rays[i]=GiSceneRay(vec4f(r.originNear.xyz+n*bias,0.0),vec4f(r.directionFar.xyz,1e20),vec4u(0u,0x8000000bu,r.rules.z,0u));
}
`;

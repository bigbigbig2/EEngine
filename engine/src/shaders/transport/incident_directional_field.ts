import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { WORLD_PROBE_SPATIAL_WGSL, worldProbeSpatialBindingsWgsl, WORLD_PROBE_LIMIT } from "./world_probe_spatial.js";
export const WORLD_INCIDENT_FIELD_BYTES=144;
export const VIEW_INCIDENT_FIELD_BYTES=272;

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
struct ViewIncidentField{field:WorldIncidentField,samples:array<IncidentAngularSample,4>}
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
 // Source recursion consumes only the represented low-bandwidth term.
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
// Scheduling only: 64 actual octahedral receiver directions with RGB
// long/short/variance, plus compact probe-level temporal summary. The
// production WorldProbeRecord remains exactly 416 bytes.
export const WORLD_PROBE_STATS_BYTES=64*48+32;
const WORLD_PROBE_STATS_WGSL=`
struct WorldProbeDirectionalStat{mean:vec4f,shortMean:vec4f,variance:vec4f}
struct WorldProbeStats{
 summary:vec4f, // worst relative SE, worst inconsistency, valid observations, actual attempts
 weights:vec4f, // long squared weights, consecutive actual known observations, reserved
 directions:array<WorldProbeDirectionalStat,64>,
}
`;
export const WORLD_PROBE_RECORD_WGSL=`
struct WorldProbeRecord{
 field:WorldIncidentField,
 samples:array<IncidentAngularSample,8>,
 epochs:vec4u, // actual layout epoch, local geometry epoch, ray sequence, last actual refresh
}
`;

export function worldProbeBindingsWgsl(group:number,binding:number):string{return /* wgsl */`
${WORLD_PROBE_SPATIAL_WGSL}${worldProbeSpatialBindingsWgsl(group,binding)}
${WORLD_PROBE_RECORD_WGSL}
@group(${group}) @binding(${binding+2}) var<storage,read> worldProbeRecords:array<WorldProbeRecord>;
fn worldProbeValid(i:u32)->bool{
 if i>=arrayLength(&probeStates)||i>=arrayLength(&worldProbeRecords){return false;}
 let s=probeStates[i];let r=worldProbeRecords[i];
 return s.position.w>0.0&&s.status.y!=0u&&r.epochs.x==s.status.y&&r.epochs.y==s.status.x&&
 world_field_available(r.field);
}
fn worldProbeMoments(point:vec3f,normal:vec3f)->WorldIncidentField{
 var f:WorldIncidentField;let near=worldProbeInfluence(point,normal);
 var total=0.0;var unsupported=0.0;var known=true;
 for(var j=0u;j<8u;j++){
  let w=near.weight[j];let i=near.index[j];
  if !(w>0.0){continue;}
  if !worldProbeValid(i){unsupported+=w;continue;}
  let v=worldProbeRecords[i].field;total+=w;
  for(var k=0u;k<9u;k++){f.coeff[k]+=w*v.coeff[k];}
  known=known&&world_field_known(v);
 }
 if total<=0.0{return f;}
 for(var k=0u;k<9u;k++){f.coeff[k]/=total;}
 f.coeff[1].w=select(2.0,1.0,known&&unsupported==0.0);
 f.coeff[7].w=max(clamp(f.coeff[7].w,0.0,1.0),unsupported/(total+unsupported));
 // Full-sphere SH. Native transfer uses the spherical kernel projection;
 // never use a hemisphere-fitted coefficient basis for these moments.
 f.coeff[8].w=-1.0;
 return f;
}
fn worldProbeSample(point:vec3f,normal:vec3f)->ViewIncidentField{
 var f:ViewIncidentField;let near=worldProbeInfluence(point,normal);
 var total=0.0;var unsupported=0.0;var known=true;var mass:array<f32,4>;
 let seed=incident_sample_hash(bitcast<u32>(point.x)^incident_sample_hash(bitcast<u32>(point.y))^incident_sample_hash(bitcast<u32>(point.z)));
 for(var j=0u;j<8u;j++){
  let w=near.weight[j];let i=near.index[j];
  if !(w>0.0){continue;}
  if !worldProbeValid(i){unsupported+=w;continue;}
  let r=worldProbeRecords[i];total+=w;
  for(var k=0u;k<9u;k++){f.field.coeff[k]+=w*r.field.coeff[k];}
  known=known&&world_field_known(r.field);
  // Stratified mixture of the exact same full-sphere estimator. Adjacent
  // antipodal octants are grouped into four display reservoirs; below-Ng
  // directions keep their probability mass and have zero receiver kernel.
  for(var k=0u;k<8u;k++){
   let q=k%4u;let a=r.samples[k];let wm=w*clamp(a.weightedLi.w,0.0,1.0);
   let m=mass[q]+wm;
   if wm>0.0&&incident_sample_rand(seed^incident_sample_hash(r.epochs.z)^incident_sample_hash(i*8u+k))*m<wm{f.samples[q]=a;}
   mass[q]=m;
  }
 }
 if total<=0.0{return f;}
 for(var k=0u;k<9u;k++){f.field.coeff[k]/=total;}
 for(var k=0u;k<4u;k++){f.samples[k].weightedLi.w=mass[k]/total;}
 f.field.coeff[1].w=select(2.0,1.0,known&&unsupported==0.0);
 f.field.coeff[7].w=max(clamp(f.field.coeff[7].w,0.0,1.0),unsupported/(total+unsupported));
 f.field.coeff[8].w=-1.0;return f;
}
`;}

export const WORLD_PROBE_SELECT_WGSL=/* wgsl */`
${WORLD_INCIDENT_FIELD_WGSL}${WORLD_PROBE_SPATIAL_WGSL}${WORLD_PROBE_RECORD_WGSL}${WORLD_PROBE_STATS_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u; // sequence, reset/lighting/moving flags
@group(0) @binding(1) var<storage,read> states:array<WorldProbeState>;
@group(0) @binding(2) var<storage,read_write> records:array<WorldProbeRecord>;
@group(0) @binding(3) var<storage,read_write> work:array<atomic<u32>>;
@group(0) @binding(4) var<storage,read_write> priority:array<u32>;
@group(0) @binding(5) var<storage,read_write> ranges:array<vec4u>;
@group(0) @binding(6) var<storage,read_write> stats:array<WorldProbeStats>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=arrayLength(&records){return;}
 ranges[i]=vec4u(0u);let s=states[i];var r=records[i];
 if !(s.position.w>0.0)||s.status.y==0u{
  if r.epochs.x!=0u{var empty:WorldProbeRecord;records[i]=empty;stats[i].summary=vec4f(0);stats[i].weights=vec4f(0);}return;
 }
 if (p.y&1u)!=0u||r.epochs.x!=s.status.y||r.epochs.y!=s.status.x{
  var empty:WorldProbeRecord;r=empty;r.epochs=vec4u(s.status.y,s.status.x,0u,0u);
  stats[i].summary=vec4f(0);stats[i].weights=vec4f(0);
  records[i]=r;
 }else if (p.y&6u)!=0u{
  // Global distant illumination may change despite unaltered local geometry.
  // Keep temporal estimates provisional and limit their effective age;
  // genuinely changed local geometry above discards incompatible samples.
  r.field.coeff[2].w=min(r.field.coeff[2].w,8.0);
  r.field.coeff[1].w=2.0;
  stats[i].summary=vec4f(0);stats[i].weights=vec4f(0);
  records[i]=r;
 }
 let metric=stats[i].summary;
 // Physical unresolved mass is NEVER changed here. Its EMA can retain a
 // historical missing sample indefinitely even after continuously valid
 // current observations; don't confuse that with ongoing missing support.
 // A full existing 256-observation horizon must be actually known before
 // deferring, with continued positive refresh even then.
 let missing=r.field.coeff[6].w>0.0&&stats[i].weights.y<256.0;
 // Waiting on missing native/visibility information is not convergence.
 // Resource changes explicitly re-admit that work; the separate physical
 // unresolved mass is retained in the actual field.
 let fresh=metric.w<16.0||(p.y&7u)!=0u||((p.y&8u)!=0u&&missing);
 let stable=!fresh&&!missing&&metric.z>=256.0&&stats[i].weights.y>=256.0&&metric.x<=0.1&&metric.y<=0.2;
 // Only a previously measured stable field may defer. The actual last
 // observation, not a fixed spatial phase, determines maximum staleness.
 if stable{
  let error=max(metric.x/0.1,metric.y/0.2);
  let revisit=select(select(4u,3u,error>0.35),2u,error>0.7);
  if p.x-r.epochs.w<revisit{atomicAdd(&work[5],1u);return;}
 }
 let cls=select(select(1u,2u,stable),0u,fresh);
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
 let rank=id.x;let fresh=work[2];let uncertain=work[3];let n=fresh+uncertain+work[4];
 let buckets=CAP/4u;let picked=min(n,buckets);let extra=min(min(picked,buckets-picked),fresh+uncertain);
 if rank==0u{work[0]=4u*(picked+extra);work[1]=n-picked;work[6]=picked;work[7]=extra;}
 if rank>=picked||n==0u{return;}
 // Actual due probes retain positive update support. Stable omitted probes
 // are recorded separately; rotate if actual due work exceeds the budget.
 // Remaining buckets go only to fresh/uncertain work.
 let offset=select(0u,(p.x*buckets)%max(1u,n),n>buckets);
 let member=(rank+offset)%n;
 var i:u32;
 if member<fresh{i=priority[(member+p.x*max(1u,extra))%fresh];}
 else if member<fresh+uncertain{i=priority[${WORLD_PROBE_LIMIT}u+(member-fresh+p.x*max(1u,extra))%uncertain];}
 else{i=priority[2u*${WORLD_PROBE_LIMIT}u+(member-fresh-uncertain+p.x*max(1u,extra))%max(1u,n-fresh-uncertain)];}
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
export function worldProbeDispatchWgsl(compactPublication=false):string{return `
@group(0) @binding(0) var<storage,read> work:array<u32>;
@group(0) @binding(1) var<storage,read_write> args:array<vec4u>;
@compute @workgroup_size(1)fn main(){
 let cap=(arrayLength(&work)-8u)/7u;let n=min(cap,work[0]);
 args[0]=vec4u((n+63u)/64u,1u,1u,n);args[1]=${compactPublication?"vec4u(work[6],1u,1u,work[6])":"vec4u(0u,1u,1u,0u)"};
}
`;}
export const WORLD_PROBE_DISPATCH_WGSL=worldProbeDispatchWgsl();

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
 let valid=v.w==1.0&&all(v.rgb>=vec3f(0.0))&&all(v.rgb<=vec3f(3.402823466e38));
 // Exact physical escape is complete. A surface carries the real known
 // direct/emissive plus available iterative diffuse/glossy field estimate.
 // Its unrepresented higher-order contribution is not a completed escape.
 v=select(vec4f(0.0),vec4f(v.rgb,select(2.0,1.0,hits[i].identity.x==0u)),valid);
 let at=p.z+(p.x+i)*4u;let raw=bitcast<vec4u>(v);
 work[at]=raw.x;work[at+1u]=raw.y;work[at+2u]=raw.z;work[at+3u]=raw.w;
}
`;

export const WORLD_PROBE_PUBLISH_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${WORLD_INCIDENT_FIELD_WGSL}${WORLD_PROBE_RECORD_WGSL}${WORLD_PROBE_STATS_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u;
@group(0) @binding(1) var<storage,read> ranges:array<vec4u>;
@group(0) @binding(2) var<storage,read_write> records:array<WorldProbeRecord>;
@group(0) @binding(3) var<storage,read> work:array<u32>;
@group(0) @binding(4) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(5) var<storage,read_write> stats:array<WorldProbeStats>;
var<workgroup> batchInfo:vec2u;
var<workgroup> batchLi:array<vec4f,8>;
var<workgroup> batchDirection:array<vec3f,8>;
var<workgroup> metricReduction:array<vec2f,64>;
fn probe_metric_normal(lane:u32)->vec3f{
 let t=(vec2f(f32(lane%8u),f32(lane/8u))+0.5)*0.25-1.0;
 var n=vec3f(t,1.0-abs(t.x)-abs(t.y));
 if n.z<0.0{n=vec3f((vec2f(1.0)-abs(n.yx))*select(vec2f(-1.0),vec2f(1.0),n.xy>=vec2f(0.0)),n.z);}
 return normalize(n);
}
@compute @workgroup_size(64)fn main(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){
 // Publish exactly the already scheduled compact probe population. The
 // request producer lays its contiguous buckets in this rank order.
 if lane==0u{
  let first=4u*(group.x+min(group.x,work[7]));
  let probe=work[8u+first];
  batchInfo=vec2u(probe,ranges[probe].y);
 }
 let info=workgroupUniformLoad(&batchInfo);let i=info.x;let n=info.y;if n==0u{return;}
 let range=ranges[i];
 if lane<n{
  let ray=range.x+lane;let at=8u+3u*${WORLD_PROBE_RAY_CAPACITY}u+ray*4u;
  batchLi[lane]=bitcast<vec4f>(vec4u(work[at],work[at+1u],work[at+2u],work[at+3u]));
  batchDirection[lane]=rays[ray].directionFar.xyz;
 }
 workgroupBarrier();
 // Monitor the actual normalized diffuse response in each of 64 octahedral
 // receiver directions, not raw incident radiance's intrinsic angular
 // variation. Each actual observation remains in the integral denominator.
 // The statistics never change the physical estimator's current weight.
 let previousStats=stats[i].summary;let previousWeights=stats[i].weights;
 var d:WorldProbeDirectionalStat;
 if previousStats.w>0.0{d=stats[i].directions[lane];}
 let normal=probe_metric_normal(lane);
 var age=previousStats.w;var physicalCount=previousStats.z;
 var s2=previousWeights.x;var consecutiveKnown=previousWeights.y;
 var inconsistency=d.variance.w;
 const BETA:f32=0.020629638; // 1-(1-.08)^(1/4), per actual observation
 for(var j=0u;j<n;j++){
  let v=batchLi[j];let valid=v.w==1.0||v.w==2.0;
  let y=select(vec3f(0.0),v.rgb*(4.0*max(0.0,dot(normal,batchDirection[j]))),valid);
  age=min(age+1.0,16777214.0);physicalCount=min(physicalCount+select(0.0,1.0,valid),16777214.0);
  let alpha=1.0/min(age,256.0);let beta=select(BETA,1.0,age==1.0);
  let prior=d.mean.rgb;let mean=mix(prior,y,alpha);
  let variance=max(vec3f(0.0),mix(d.variance.rgb,(y-prior)*(y-mean),alpha));
  let short=mix(d.shortMean.rgb,y,beta);
  s2=(1.0-alpha)*(1.0-alpha)*s2+alpha*alpha;
  consecutiveKnown=select(0.0,min(consecutiveKnown+1.0,16777214.0),valid);
  let relative=abs(short-mean)/max(vec3f(1e-6),sqrt(variance));
  let delta=max(relative.x,max(relative.y,relative.z));
  inconsistency=mix(inconsistency,delta,beta);
  d.mean=vec4f(mean,0.0);d.shortMean=vec4f(short,0.0);d.variance=vec4f(variance,inconsistency);
 }
 stats[i].directions[lane]=d;
 // Weighted mean variance uses the actual sum of squared estimator
 // weights; correct the finite-effective-sample second central moment.
 let se=sqrt(max(d.variance.rgb,vec3f(0.0))*s2/max(1e-6,1.0-s2))/max(abs(d.mean.rgb),vec3f(1e-6));
 let maxSE=max(se.x,max(se.y,se.z));
 // Nonfinite diagnostics cannot grant stability.
 metricReduction[lane]=vec2f(select(1e30,maxSE,maxSE>=0.0&&maxSE<1e30),select(1e30,inconsistency,inconsistency>=0.0&&inconsistency<1e30));
 workgroupBarrier();
 for(var stride=32u;stride>0u;stride>>=1u){
  if lane<stride{metricReduction[lane]=max(metricReduction[lane],metricReduction[lane+stride]);}
  workgroupBarrier();
 }
 if lane!=0u{return;}
 stats[i].summary=vec4f(metricReduction[0],physicalCount,age);
 stats[i].weights=vec4f(s2,consecutiveKnown,0.0,0.0);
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
  // Actual unknown probability, not the old capped count, defines known
  // mass when an actual lighting/geometry event changes the age cap.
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
 r.epochs.w=p.x;records[i]=r;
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
 old.coeff[1].w=select(1.0,2.0,old.coeff[7].w>0.0);field[index].field=old;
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

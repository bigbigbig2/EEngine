import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { WORLD_PROBE_SPATIAL_WGSL, worldProbeSpatialBindingsWgsl, WORLD_PROBE_LIMIT,WORLD_PROBE_RECORD_OFFSET_WORDS,WORLD_PROBE_RECORD_BYTES } from "./world_probe_spatial.js";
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
export { WORLD_PROBE_RECORD_BYTES };
export const WORLD_PROBE_RECORD_WGSL=`
struct WorldProbeRecord{
 field:WorldIncidentField,
 samples:array<IncidentAngularSample,8>,
 epochs:vec4u, // actual layout epoch, local geometry epoch, ray sequence, reserved
}
`;

export function worldProbeBindingsWgsl(group:number,binding:number,combined=false,shared=false):string{return /* wgsl */`
${WORLD_PROBE_SPATIAL_WGSL}${worldProbeSpatialBindingsWgsl(group,binding,combined)}
${WORLD_PROBE_RECORD_WGSL}
${combined?`fn wp_record_count()->u32{return ${WORLD_PROBE_LIMIT}u;}
fn wp_raw_record4(a:u32)->vec4u{return vec4u(spatial[a],spatial[a+1u],spatial[a+2u],spatial[a+3u]);}
fn wp_record_epoch(i:u32)->vec4u{return wp_raw_record4(${WORLD_PROBE_RECORD_OFFSET_WORDS}u+i*104u+100u);}
fn wp_record_available(i:u32)->bool{return bitcast<f32>(spatial[${WORLD_PROBE_RECORD_OFFSET_WORDS}u+i*104u+3u])>0.0;}
fn wp_record(i:u32)->WorldProbeRecord{
 let at=${WORLD_PROBE_RECORD_OFFSET_WORDS}u+i*104u;var r:WorldProbeRecord;
 for(var j=0u;j<9u;j++){r.field.coeff[j]=bitcast<vec4f>(wp_raw_record4(at+4u*j));}
 for(var j=0u;j<8u;j++){r.samples[j]=IncidentAngularSample(bitcast<vec4f>(wp_raw_record4(at+36u+j*8u)),bitcast<vec4f>(wp_raw_record4(at+40u+j*8u)));}
 r.epochs=wp_raw_record4(at+100u);return r;
}`:`@group(${group}) @binding(${binding+2}) var<storage,read> worldProbeRecords:array<WorldProbeRecord>;
fn wp_record_count()->u32{return arrayLength(&worldProbeRecords);}
fn wp_record_epoch(i:u32)->vec4u{return worldProbeRecords[i].epochs;}
fn wp_record_available(i:u32)->bool{return world_field_available(worldProbeRecords[i].field);}
fn wp_record(i:u32)->WorldProbeRecord{return worldProbeRecords[i];}`}
fn worldProbeValid(i:u32)->bool{
 if i>=wp_state_count()||i>=wp_record_count(){return false;}
 let s=wp_state(i);let epoch=wp_record_epoch(i);
 return s.position.w>0.0&&s.status.y!=0u&&epoch.x==s.status.y&&epoch.y==s.status.x&&wp_record_available(i);
}
fn worldProbeMoments(point:vec3f,normal:vec3f)->WorldIncidentField{
 var f:WorldIncidentField;let near=worldProbeInfluence(point,normal);
 var total=0.0;var unsupported=0.0;var known=true;
 for(var j=0u;j<8u;j++){
  let w=near.weight[j];let i=near.index[j];
  if !(w>0.0){continue;}
  if !worldProbeValid(i){unsupported+=w;continue;}
  let v=wp_record(i).field;total+=w;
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
${shared?`// Two actual cells for a coherent 8x8 tile. Edge pixels in other real
// cells read their OWN records; the shared cache is never a support limit.
var<workgroup> wp_tile_cells:array<u32,64>;
var<workgroup> wp_tile_first:atomic<u32>;
var<workgroup> wp_tile_second:atomic<u32>;
var<workgroup> wp_tile_keys:array<u32,2>;
var<workgroup> wp_tile_records:array<WorldProbeRecord,16>;
var<workgroup> wp_tile_maxima:array<atomic<u32>,16>;
// The physical per-receiver geometry is computed ONCE for the proposal and
// the actual shading mixture; no second world lookup for cached pixels.
var<workgroup> wp_tile_weights:array<array<f32,8>,64>;
var<workgroup> wp_tile_support:array<vec2f,64>;
struct WorldTileDraw{sample:IncidentAngularSample,source:u32,factor:f32}
var<workgroup> wp_tile_draws:array<WorldTileDraw,8>;
fn wp_tile_index(cell:u32)->u32{
 if cell!=0u&&cell==wp_tile_keys[0]{return 0u;}if cell!=0u&&cell==wp_tile_keys[1]{return 1u;}return 2u;
}
fn wp_tile_prefetch(point:vec3f,normal:vec3f,lane:u32,seed:u32){
 let key=wp_cell(point);wp_tile_cells[lane]=key;
 if lane==0u{atomicStore(&wp_tile_first,64u);atomicStore(&wp_tile_second,64u);wp_tile_keys[0]=0u;wp_tile_keys[1]=0u;}
 workgroupBarrier();
 if key!=0u{atomicMin(&wp_tile_first,lane);}workgroupBarrier();
 let first=atomicLoad(&wp_tile_first);var firstKey=0u;if first<64u{firstKey=wp_tile_cells[first];}
 if key!=0u&&key!=firstKey{atomicMin(&wp_tile_second,lane);}workgroupBarrier();
 let second=atomicLoad(&wp_tile_second);var secondKey=0u;if second<64u{secondKey=wp_tile_cells[second];}
 if lane==0u{wp_tile_keys[0]=firstKey;wp_tile_keys[1]=secondKey;}
 if lane<16u{
  let cell=select(firstKey,secondKey,lane>=8u);var r:WorldProbeRecord;
  if cell!=0u{let d=vec3u(spatial[0],spatial[1],spatial[2]);let pc=wp_coord(cell-1u,d-1u)+wp_corner(lane&7u);
   let slot=spatial[WP_CORNER_MAP+wp_index(pc,d)];if slot>0u&&worldProbeValid(slot-1u){r=wp_record(slot-1u);}}
  wp_tile_records[lane]=r;atomicStore(&wp_tile_maxima[lane],0u);
 }
 workgroupBarrier();
 let tile=wp_tile_index(key);var w:array<f32,8>;var total=0.0;var unknown=0.0;
 if tile<2u{
  let near=worldProbeInfluence(point,normal);
  for(var i=0u;i<8u;i++){if near.weight[i]>0.0{if worldProbeValid(near.index[i]){w[i]=near.weight[i];total+=w[i];}else{unknown+=near.weight[i];}}}
  if total>0.0{for(var i=0u;i<8u;i++){if w[i]>0.0{w[i]/=total;atomicMax(&wp_tile_maxima[tile*8u+i],bitcast<u32>(w[i]));}}}
 }
 wp_tile_weights[lane]=w;wp_tile_support[lane]=vec2f(total,unknown);
 workgroupBarrier();
 // A real max-envelope proposal covers EVERY positive actual receiver
 // mixture in this tile/cell. For each disjoint group, q(i,k) is
 // max_j p_j(i) * storedMass(i,k). The finite integer ticket proposal
 // is compensated exactly for the receiver; it never clips an inverse PDF.
 if lane<8u{
  let c=lane/4u;let group=lane%4u;var ceiling=0.0;
  var q:array<f32,16>;var tickets:array<u32,16>;
  for(var i=0u;i<8u;i++){
   let mx=bitcast<f32>(atomicLoad(&wp_tile_maxima[c*8u+i]));let r=wp_tile_records[c*8u+i];
   for(var j=0u;j<2u;j++){let w=mx*r.samples[group+j*4u].weightedLi.w;q[i*2u+j]=w;ceiling=max(ceiling,w);}
  }
  var total=0u;
  if ceiling>0.0{for(var j=0u;j<16u;j++){if q[j]>0.0{tickets[j]=max(1u,u32(ceil(q[j]/ceiling*1048576.0)));total+=tickets[j];}}}
  var draw:WorldTileDraw;
  if total>0u{
   // Integer tickets guarantee all positive finite proposal support even
   // below the random float's precision; exactly compensate that discrete
   // distribution, not the unquantized ideal. Rejection removes modulo bias.
   let reject=(0u-total)%total;var h=incident_sample_hash(seed^incident_sample_hash(lane+0x8562d1u));
   loop{if h>=reject{break;}h=incident_sample_hash(h+0x9e3779b9u);}
   var u=h%total;
   for(var j=0u;j<16u;j++){
    if u<tickets[j]{let i=j/2u;let sample=wp_tile_records[c*8u+i].samples[group+(j&1u)*4u];
     draw=WorldTileDraw(sample,i,sample.weightedLi.w*f32(total)/f32(tickets[j]));break;}
    u-=tickets[j];
   }
  }
  wp_tile_draws[lane]=draw;
 }
 workgroupBarrier();
}
fn wp_tile_sample(tile:u32,lane:u32)->ViewIncidentField{
 var f:ViewIncidentField;let support=wp_tile_support[lane];if support.x<=0.0{return f;}
 let weights=wp_tile_weights[lane];var known=true;
 for(var j=0u;j<8u;j++){
  let w=weights[j];if !(w>0.0){continue;}let r=wp_tile_records[tile*8u+j];
  for(var k=0u;k<9u;k++){f.field.coeff[k]+=w*r.field.coeff[k];}known=known&&world_field_known(r.field);
 }
 for(var j=0u;j<4u;j++){let draw=wp_tile_draws[tile*4u+j];f.samples[j]=draw.sample;f.samples[j].weightedLi.w=weights[draw.source]*draw.factor;}
 f.field.coeff[1].w=select(2.0,1.0,known&&support.y==0.0);
 f.field.coeff[7].w=max(clamp(f.field.coeff[7].w,0.0,1.0),support.y/(support.x+support.y));f.field.coeff[8].w=-1.0;return f;
}
fn wp_sample_record(i:u32,corner:u32,cell:u32)->WorldProbeRecord{
 if cell!=0u&&cell==wp_tile_keys[0]{return wp_tile_records[corner];}
 if cell!=0u&&cell==wp_tile_keys[1]{return wp_tile_records[8u+corner];}
 return wp_record(i);
}`:`fn wp_sample_record(i:u32,corner:u32,cell:u32)->WorldProbeRecord{return wp_record(i);}`}
fn worldProbeSample(point:vec3f,normal:vec3f)->ViewIncidentField{
 var f:ViewIncidentField;let near=worldProbeInfluence(point,normal);let cell=wp_cell(point);
 var total=0.0;var unsupported=0.0;var known=true;var mass:array<f32,4>;
 let seed=incident_sample_hash(bitcast<u32>(point.x)^incident_sample_hash(bitcast<u32>(point.y))^incident_sample_hash(bitcast<u32>(point.z)));
 for(var j=0u;j<8u;j++){
  let w=near.weight[j];let i=near.index[j];
  if !(w>0.0){continue;}
  if !worldProbeValid(i){unsupported+=w;continue;}
  let r=wp_sample_record(i,j,cell);total+=w;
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
${WORLD_INCIDENT_FIELD_WGSL}${WORLD_PROBE_SPATIAL_WGSL}${WORLD_PROBE_RECORD_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u; // sequence, reset/lighting/moving flags
@group(0) @binding(1) var<storage,read_write> states:array<WorldProbeState>;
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
  r.field.coeff[0].w=min(r.field.coeff[0].w,8.0);
  r.field.coeff[7].w=1.0;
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
 if rank==0u{work[0]=4u*(picked+extra);work[1]=n-picked;}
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
 let valid=(v.w==1.0||v.w==2.0||v.w==3.0)&&all(v.rgb>=vec3f(0.0))&&all(v.rgb<=vec3f(3.402823466e38));
 // Exact physical escape is complete. A surface carries the real known
 // direct/emissive plus available iterative diffuse/glossy field estimate.
 // Its unrepresented higher-order contribution is not a completed escape.
 v=select(vec4f(0.0),vec4f(v.rgb,select(2.0,1.0,hits[i].identity.x==0u&&v.w==1.0)),valid);
 let at=p.z+(p.x+i)*4u;let raw=bitcast<vec4u>(v);
 work[at]=raw.x;work[at+1u]=raw.y;work[at+2u]=raw.z;work[at+3u]=raw.w;
}
`;

export const WORLD_PROBE_PUBLISH_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}${WORLD_INCIDENT_FIELD_WGSL}${WORLD_PROBE_RECORD_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u;
@group(0) @binding(1) var<storage,read> ranges:array<vec4u>;
@group(0) @binding(2) var<storage,read_write> records:array<WorldProbeRecord>;
@group(0) @binding(3) var<storage,read> work:array<u32>;
@group(0) @binding(4) var<storage,read> rays:array<GiSceneRay>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=arrayLength(&records){return;}
 let range=ranges[i];if range.y==0u{return;}var r=records[i];
 for(var j=0u;j<range.y;j++){
  let lane=range.x+j;let wi=rays[lane].directionFar.xyz;
  let at=8u+3u*${WORLD_PROBE_RAY_CAPACITY}u+lane*4u;
  let sampleValue=bitcast<vec4f>(vec4u(work[at],work[at+1u],work[at+2u],work[at+3u]));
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

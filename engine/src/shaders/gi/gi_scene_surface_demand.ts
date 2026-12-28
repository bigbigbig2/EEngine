import {OEGPACK_V4_GROUP_HEADER_BYTES} from "../../assets/GeometryAbiV4.js";
import {GEOMETRY_LAYOUT_V5} from "../../assets/GeometryLayoutV5.generated.js";
import {GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES,GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES,GEOMETRY_QUERY_DIRECTORY_MAGIC} from "../../gpu/GeometryQueryDirectory.js";
import {GPU_INSTANCE_FLAGS,GPU_INSTANCE_RECORD_WGSL} from "../../gpu/GpuInstanceAbi.js";
import {GEOMETRY_SOURCE_DECODE_V5_WGSL} from "../geometry_source_decode_v5.js";
import {residentGeometryBanks} from "../resident_geometry.js";

export const GI_SCENE_SURFACE_SAMPLE_BYTES=96;
export const GI_SCENE_SURFACE_TASK_WORDS=12;
export const GI_SCENE_SURFACE_DYNAMIC_REJECT_FLAGS=GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionInvalid;
export const GI_SCENE_SURFACE_STATIC_REJECT_FLAGS=GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionInvalid;
/** Actual authored surface sample and retained canonical source address.
 * sourceFlags bit0 = actual authored winding front. barycentric.xyz are the
 * restored original triangle weights, w repeats the true side. address =
 * segment word base, packed row/local primitive, real cache leaf, asset ref. */
export const GI_SCENE_SURFACE_SAMPLE_WGSL=/*wgsl*/`
struct GiSceneSurfaceSample{
 position:vec3f,area:f32,
 normal:vec3f,sourceFlags:u32,
 identity:vec4u,geometry:vec4u,
 barycentric:vec4f,address:vec4u,
}
`;
/** Requires GI_SCENE_RAY_WGSL and GI_SCENE_SURFACE_SAMPLE_WGSL in the caller.
 * This is a material-evaluation point on known actual retained geometry,
 * not a closest-hit query, a visibility certificate, or an outgoing light
 * estimate. The normal-incidence local evaluation ray gives the real side
 * and point texture coordinates; no camera footprint is invented. Only
 * previously authenticated view-independent material output may be admitted. */
export const GI_SCENE_SURFACE_KNOWN_HIT_WGSL=/*wgsl*/`
struct GiSceneSurfaceKnownHit{valid:bool,ray:GiSceneRay,hit:GiSceneHit}
fn gi_scene_surface_known_material(s:GiSceneSurfaceSample,span:f32)->GiSceneSurfaceKnownHit{
 var out:GiSceneSurfaceKnownHit;
 let w=s.barycentric.xyz;let n=s.normal;let front=s.barycentric.w;
 if s.identity.x!=1u||(s.identity.w&${GI_SCENE_SURFACE_STATIC_REJECT_FLAGS}u)!=0u||
    !all(abs(s.position)<vec3f(1e25))||!all(abs(n)<=vec3f(1.0001))||dot(n,n)<.999||
    !all(w>=vec3f(0.0))||!all(w<=vec3f(1.0))||abs(w.x+w.y+w.z-1.0)>.00001||
    !(front==0.0||front==1.0)||u32(front)!=(s.sourceFlags&1u)||
    (front==0.0&&(s.identity.w&${GPU_INSTANCE_FLAGS.DoubleSided}u)==0u)||
    s.address.z>=0x7fffffffu||s.address.w==0xffffffffu||s.geometry.z==0xffffffffu||
    !(span>0.0&&span<1e6){return out;}
 out.ray=GiSceneRay(vec4f(s.position+n*span,0.0),vec4f(-n,2.0*span),vec4u(0u,1u,bitcast<u32>(-1.0),0u));
 out.hit.identity=s.identity;out.hit.geometry=s.geometry;
 out.hit.surface=vec4f(span,w.yz,front);
 out.hit.uvUnknown=vec4f(0.0,0.0,0.0,bitcast<f32>(s.address.y));
 out.hit.work=vec4u(s.address.w,0x80000000u|s.address.z,s.address.x,0u);
 // Attributes must still be resolved from the actual retained Native source.
 // Neither geometric.w nor a visibility/proof flag is manufactured.
 out.valid=true;return out;
}
`;
export const GI_SCENE_SURFACE_MAX_TRI_STRATA=8192;
export const GI_SCENE_SURFACE_MAX_CLUSTER_WEIGHT=16384;
/** Decode the existing actual VG source directory, never a screen proxy or
 * independently reconstructed geometry. One workgroup = one real instance /
 * retained fine cluster. The two cold passes size by real world area and then
 * distribute the bounded total sample capacity across all admitted tasks. */
export function giSceneSurfaceDemandWgsl(bankCount:number,emit:boolean,attached=false):string{return /*wgsl*/`
${residentGeometryBanks(0,0,bankCount)}
${GPU_INSTANCE_RECORD_WGSL}
struct Task{identity:vec4u,source:vec4u,address:vec4u}
${GI_SCENE_SURFACE_SAMPLE_WGSL}
struct Params{camera:vec4f,control:vec4u} // task count, sample capacity, stratum phase, source address epoch
@group(0) @binding(4) var<storage,read> directory:array<u32>;
@group(0) @binding(5) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(6) var<storage,read> tasks:array<Task>;
@group(0) @binding(7) var<storage,read_write> receipt:array<atomic<u32>>;
@group(0) @binding(8) var<storage,read_write> weights:array<u32>;
@group(0) @binding(9) var<uniform> params:Params;
${emit?"@group(0) @binding(10) var<storage,read_write> samples:array<GiSceneSurfaceSample>;":""}
const FORMAT_ADDRESS=0x80000000u;
var<private> sourceBank:u32;
var<private> formatWord:u32;
fn geometry_v5_word(word:u32)->u32{
 if word>=FORMAT_ADDRESS/4u{return directory[formatWord+word-FORMAT_ADDRESS/4u];}
 return resident_bank_word(sourceBank,word);
}
${GEOMETRY_SOURCE_DECODE_V5_WGSL}
var<workgroup> va:array<vec4f,128>;
var<workgroup> vb:array<vec4f,128>;
var<workgroup> vc:array<vec4f,128>;
var<workgroup> prefix:array<u32,128>;
var<workgroup> origPrim:array<u32,128>;
var<workgroup> total:u32;
var<workgroup> groupValid:u32;
// Storage reads are semantically the same per task, but WebGPU uniformity
// analysis must also see a collective decision before any later barrier.
fn task_uniform_valid(lid:u32,valid:bool)->bool{
 if lid==0u{groupValid=u32(valid);}
 return workgroupUniformLoad(&groupValid)!=0u;
}
fn mix32(v:u32)->u32{var x=v;x=(x^(x>>16u))*0x7feb352du;x=(x^(x>>15u))*0x846ca68bu;return x^(x>>16u);}
fn finite3(v:vec3f)->bool{return all(abs(v)<vec3f(1e25));}
fn wp(inst:EEngineInstanceRecord,p:vec3f)->vec3f{
 return inst.current_affine_0.xyz*p.x+inst.current_affine_1.xyz*p.y+inst.current_affine_2.xyz*p.z+vec3f(inst.current_affine_0.w,inst.current_affine_1.w,inst.current_affine_2.w);
}
fn desired(a:vec3f,b:vec3f,c:vec3f,area:f32)->u32{
 let lo=min(a,min(b,c));let hi=max(a,max(b,c));
 let d=${attached?"0.0":"length(params.camera.xyz-clamp(params.camera.xyz,lo,hi))"};
 let lod=clamp(floor(log2(max(d,8.0)/8.0)),0.0,4.0);
 let spacing=.125*exp2(lod);
 let edge=max(length(b-a),max(length(c-a),length(c-b)));
 return u32(clamp(ceil(max(area/(spacing*spacing*.75),edge/spacing)),1.0,${GI_SCENE_SURFACE_MAX_TRI_STRATA}.0));
}
@compute @workgroup_size(64) fn main(@builtin(workgroup_id) wg:vec3u,@builtin(local_invocation_index) lid:u32){
 if wg.x>=params.control.x||wg.x>=arrayLength(&tasks){return;}
 let task=tasks[wg.x];let ordinal=task.identity.x;let at=task.identity.y;let row=task.identity.z;let triCount=task.identity.w;
 if !task_uniform_valid(lid,ordinal<arrayLength(&instances)&&at+27u<arrayLength(&directory)&&triCount>0u&&triCount<=128u&&task.address.x<0x7fffffffu){return;}
 let inst=instances[ordinal];
 let rejected=(inst.flags&${attached?GI_SCENE_SURFACE_DYNAMIC_REJECT_FLAGS:GI_SCENE_SURFACE_STATIC_REJECT_FLAGS}u)!=0u||!eengine_instance_active(inst)||
    inst.product_table_slot!=task.source.x||eengine_instance_geometry_generation(inst)!=task.source.y||inst.geometry_record_index!=task.source.w;
 let segmentOffset=${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+row*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
 if !task_uniform_valid(lid,!rejected&&at>=segmentOffset&&directory[at-segmentOffset]==${GEOMETRY_QUERY_DIRECTORY_MAGIC}u&&
    directory[at+6u]==5u&&directory[at+15u]==task.source.z&&directory[at+3u]==triCount){return;}
 let segment=at-segmentOffset;
 sourceBank=directory[at+20u];formatWord=at+24u;
 let groupBase=directory[at+21u];let payload=directory[at+22u];
 let meshletOff=${OEGPACK_V4_GROUP_HEADER_BYTES}u+directory[at+2u]*${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u;
 if !task_uniform_valid(lid,sourceBank<${bankCount}u&&meshletOff+${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u<=payload&&payload<=0x40000000u&&groupBase<=0x40000000u-payload){return;}
 let mesh=geometry_v5_meshlet_header(groupBase+meshletOff);let format=geometry_v5_format(FORMAT_ADDRESS);
 if !task_uniform_valid(lid,mesh.triangle_count==triCount&&mesh.vertex_count>0u&&mesh.vertex_count<=255u&&format.stride>0u&&
    mesh.vertex_byte_offset<=payload&&mesh.vertex_count<=(payload-mesh.vertex_byte_offset)/format.stride&&
    mesh.triangle_byte_offset<=payload&&triCount<=(payload-mesh.triangle_byte_offset)/4u){return;}
 let srcBase=directory[at+18u];
 if !task_uniform_valid(lid,srcBase<=arrayLength(&directory)-segment&&triCount<=arrayLength(&directory)-segment-srcBase){return;}
 let sides=select(1u,2u,(inst.flags&${GPU_INSTANCE_FLAGS.DoubleSided}u)!=0u);
 for(var k=lid;k<128u;k+=64u){
  prefix[k]=0u;origPrim[k]=0xffffffffu;
  if k>=triCount{continue;}
  let tri=resident_bank_word(sourceBank,((groupBase+mesh.triangle_byte_offset)>>2u)+k);
  let i0=tri&255u;let i1=(tri>>8u)&255u;let i2=(tri>>16u)&255u;let rot=(tri>>24u)&3u;
  var idx=vec3u(i0,i1,i2);if rot==1u{idx=vec3u(i2,i0,i1);}if rot==2u{idx=vec3u(i1,i2,i0);}
  if any(idx>=vec3u(mesh.vertex_count)){continue;}
  let vert=groupBase+mesh.vertex_byte_offset;
  let a=${attached?"":"wp(inst,"}frame_vertex_position_v5(vert,mesh,format,idx.x)${attached?"":")"};
  let b=${attached?"":"wp(inst,"}frame_vertex_position_v5(vert,mesh,format,idx.y)${attached?"":")"};
  let c=${attached?"":"wp(inst,"}frame_vertex_position_v5(vert,mesh,format,idx.z)${attached?"":")"};
  let area=.5*length(cross(b-a,c-a));
  if !finite3(a)||!finite3(b)||!finite3(c)||!(area>1e-12&&area<1e24){continue;}
  let prim=directory[segment+srcBase+k];if prim==0xffffffffu{continue;}
  let n=desired(a,b,c,area);prefix[k]=n*sides;origPrim[k]=prim;
  va[k]=vec4f(a,area);vb[k]=vec4f(b,f32(n));vc[k]=vec4f(c,0.0);
 }
 workgroupBarrier();
 if lid==0u{
  var sum=0u;for(var k=0u;k<128u;k++){sum+=prefix[k];prefix[k]=sum;}total=sum;
 }
 let actualTotal=workgroupUniformLoad(&total);
 if actualTotal==0u{return;}
 ${emit?`
 // Keep at least one admitted stratum for every real valid cluster if its
 // full source domain exceeds the output capacity. Allocate the rest from
 // real weighted world area/edge demand; integer floor makes total <= cap.
 let nTasks=atomicLoad(&receipt[1]);let summed=atomicLoad(&receipt[2]);
 let weight=weights[wg.x];
 if weight==0u||nTasks==0u||summed<nTasks{return;}
 let capacity=min(params.control.y,arrayLength(&samples));
 if nTasks>capacity{return;}
 let quota=(capacity-nTasks)*(weight-1u)/max(summed-nTasks,1u);
 let admitted=min(actualTotal,min(weight,1u+quota));
 let seed=mix32(ordinal^mix32(task.source.z)^mix32(task.source.x));
 let span=(actualTotal+admitted-1u)/admitted;
 let phase=(params.control.z+seed)%span;
 if lid==0u{
  atomicAdd(&receipt[3],admitted);
  if admitted<actualTotal{atomicAdd(&receipt[4],1u);}
  if weight<actualTotal{atomicAdd(&receipt[5],1u);}
 }
 for(var k=lid;k<admitted;k+=64u){
  let strata=(k*(actualTotal/admitted)+(k*(actualTotal%admitted))/admitted+phase)%actualTotal;
  var lo=0u;var hi=128u;loop{if lo>=hi{break;}let m=(lo+hi)>>1u;if prefix[m]<=strata{lo=m+1u;}else{hi=m;}}
  if lo>=128u||origPrim[lo]==0xffffffffu{continue;}
  let start=select(0u,prefix[max(1u,lo)-1u],lo>0u);let local=strata-start;
  let n=u32(vb[lo].w);let sampleIndex=local/sides;let reverse=(local%sides)==1u;
  let a=va[lo].xyz;let b=vb[lo].xyz;let c=vc[lo].xyz;
  let u=(f32(sampleIndex)+.5)/f32(n);
  let v=f32((reverseBits(sampleIndex)^mix32(seed^origPrim[lo]))>>8u)*(1.0/16777216.0);
  let root=sqrt(u);let bary=vec3f(1.0-root,root*(1.0-v),root*v);
  let p=a*bary.x+b*bary.y+c*bary.z;
  // Actual world cross already includes the mirrored determinant sign,
  // exactly as gi_cwbvh8 post-hit attribute resolution. Do not flip it twice.
  let normal=normalize(cross(b-a,c-a))*select(1.0,-1.0,reverse);
  let out=atomicAdd(&receipt[0],1u);
  if out>=capacity{atomicAdd(&receipt[6],1u);continue;}
  let area=va[lo].w/f32(n)*f32(actualTotal)/f32(admitted);
  samples[out]=GiSceneSurfaceSample(p,area,normal,u32(!reverse)|${attached?"2u":"0u"},vec4u(1u,ordinal,inst.material_handle,inst.flags),vec4u(task.source.x,task.source.y,origPrim[lo],task.source.z),vec4f(bary,f32(!reverse)),vec4u(segment,(row<<7u)|lo,task.address.x,task.source.w));
 }
 `:`
 if lid==0u{
  let w=min(actualTotal,${GI_SCENE_SURFACE_MAX_CLUSTER_WEIGHT}u);
  weights[wg.x]=w;atomicAdd(&receipt[1],1u);atomicAdd(&receipt[2],w);
 }
 `}
}
`;}
export const GI_SCENE_SURFACE_DEMAND_ARGS_WGSL=/*wgsl*/`
@group(0) @binding(0) var<storage,read> receipt:array<u32>;
@group(0) @binding(1) var<storage,read_write> args:array<u32>;
struct Params{camera:vec4f,control:vec4u}
@group(0) @binding(2) var<uniform> params:Params;
@compute @workgroup_size(1) fn main(){
 let n=min(receipt[0],params.control.y);
 args[0]=(n+63u)/64u;args[1]=1u;args[2]=1u;args[3]=n;
}
`;

/** Local attachment → current true source coordinates. The cofactor gives
 * authored world winding and area Jacobian, including reflected affine.
 * Invalid source/address/transform leaves explicit invalid sample, never
 * previous world coordinates. Actual visibility/lighting is the field owner. */
export const GI_SCENE_SURFACE_REPROJECT_WGSL=/*wgsl*/`
${GPU_INSTANCE_RECORD_WGSL}
${GI_SCENE_SURFACE_SAMPLE_WGSL}
@group(0) @binding(0) var<storage,read> attachedSamples:array<GiSceneSurfaceSample>;
@group(0) @binding(1) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage,read> args:array<u32>;
@group(0) @binding(3) var<storage,read_write> worldSamples:array<GiSceneSurfaceSample>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=args[3]||i>=arrayLength(&worldSamples)||i>=arrayLength(&attachedSamples){return;}
 var s=attachedSamples[i];var invalid:GiSceneSurfaceSample;worldSamples[i]=invalid;
 let ordinal=s.identity.y;
 if s.identity.x!=1u||(s.sourceFlags&2u)==0u||ordinal>=arrayLength(&instances){return;}
 let inst=instances[ordinal];
 if !eengine_instance_active(inst)||(inst.flags&${GI_SCENE_SURFACE_DYNAMIC_REJECT_FLAGS}u)!=0u||
   inst.product_table_slot!=s.geometry.x||eengine_instance_geometry_generation(inst)!=s.geometry.y||inst.geometry_record_index!=s.address.w||
   ((s.sourceFlags&1u)==0u&&(inst.flags&${GPU_INSTANCE_FLAGS.DoubleSided}u)==0u){return;}
 let a=inst.current_affine_0.xyz;let b=inst.current_affine_1.xyz;let c=inst.current_affine_2.xyz;
 let det=dot(a,cross(b,c));if !(abs(det)>1e-12&&abs(det)<1e24){return;}
 let normal=cross(b,c)*s.normal.x+cross(c,a)*s.normal.y+cross(a,b)*s.normal.z;
 let scale=length(normal);
 let position=a*s.position.x+b*s.position.y+c*s.position.z+vec3f(inst.current_affine_0.w,inst.current_affine_1.w,inst.current_affine_2.w);
 if !all(abs(position)<vec3f(1e25))||!(scale>1e-12&&scale<1e24)||!(s.area*scale>0.0&&s.area*scale<1e24){return;}
 s.position=position;s.normal=normal/scale;s.area*=scale;s.identity.z=inst.material_handle;s.identity.w=inst.flags;
 worldSamples[i]=s;
}
`;

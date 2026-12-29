import {OEGPACK_V4_GROUP_HEADER_BYTES} from "../../assets/GeometryAbiV4.js";
import {GEOMETRY_LAYOUT_V5} from "../../assets/GeometryLayoutV5.generated.js";
import {GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES,GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES,GEOMETRY_QUERY_DIRECTORY_MAGIC} from "../../gpu/GeometryQueryDirectory.js";
import {GPU_INSTANCE_FLAGS,GPU_INSTANCE_RECORD_WGSL} from "../../gpu/GpuInstanceAbi.js";
import {GEOMETRY_SOURCE_DECODE_V5_WGSL} from "../geometry_source_decode_v5.js";
import {GI_COARSE_SURFACE_ATLAS_WGSL} from "./gi_surface_attachment.js";
import {residentGeometryBanks} from "../resident_geometry.js";

export const GI_SCENE_SURFACE_SAMPLE_BYTES=96;
export const GI_SCENE_SURFACE_TASK_WORDS=12;
export const GI_SCENE_SURFACE_DYNAMIC_REJECT_FLAGS=GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionInvalid;
export const GI_SCENE_SURFACE_STATIC_REJECT_FLAGS=GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionInvalid;
/** Actual authored surface sample and retained canonical source address.
 * sourceFlags bit0 = actual authored winding front, bit1 dynamic attachment;
 * static high 16 bits = conservative f16 original triangle interior radius.
 * barycentric.xyz are the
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
 * retained fine cluster. Static births rasterize actual source-local chart
 * cells; moving attachments retain their exact local area strata. Both cold
 * passes distribute bounded capacity across admitted tasks. */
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
${attached?"":"@group(0) @binding(11) var<storage,read> sourceCards:array<u32>;"}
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
${attached?"":`
// A meshlet's tiny coplanar triangles frequently cover the same texel.
// Collapse identical physical local-card admission BEFORE global quota; no
// new resident cache/table. Larger triangles and cross-meshlet cases use the
// one authoritative atlas's existing support/claim rules.
var<workgroup> singleCard:array<vec4i,128>;
var<workgroup> singlePoint:array<vec4f,128>;
var<workgroup> singleNormal:array<vec4f,128>;
`}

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
${attached?"":`
${GI_COARSE_SURFACE_ATLAS_WGSL}
// Convex clipping in ORIGINAL barycentric coordinates; only the actual
// triangle contributes. 16 vertices suffice for 3+6 outer-box+2 row+2 column
// +2 axial+1 inner-shell halfspaces. Retain real area, not a footprint proxy.
struct CardPoly{v:array<vec3f,16>,count:u32}
struct CardRep{bary:vec3f,area:f32}
var<private> cardA:vec3f;var<private> cardB:vec3f;var<private> cardC:vec3f;
var<private> cardX:vec4f;var<private> cardY:vec4f;var<private> cardZ:vec4f;
var<private> cardQ0:vec3f;var<private> cardQ1:vec3f;var<private> cardQ2:vec3f;
var<private> cardNormal:vec3f;var<private> cardArea:f32;var<private> cardAxis:u32;
var<private> cardCount:u32;var<private> cardLimited:bool;var<private> cardUnresolved:bool;
var<private> cardLast:vec4i;var<private> cardLastPoint:vec3f;var<private> cardLastRadius:f32;
${emit?`
var<private> cardEmit:bool;
var<private> cardStart:u32;var<private> cardTotal:u32;var<private> cardQuota:u32;var<private> cardNext:u32;
var<private> cardTask:Task;var<private> cardIdentity:vec4u;var<private> cardSegment:u32;var<private> cardRow:u32;var<private> cardTriangle:u32;var<private> cardPrimitive:u32;var<private> cardSides:u32;
fn card_stratum(k:u32)->u32{return k*(cardTotal/cardQuota)+(k*(cardTotal%cardQuota))/cardQuota;}
`:""}
fn card_world(w:vec3f)->vec3f{return cardA*w.x+cardB*w.y+cardC*w.z;}
fn card_metric(p:vec3f)->vec3f{return vec3f(dot(cardX,vec4f(p,1)),dot(cardY,vec4f(p,1)),dot(cardZ,vec4f(p,1)));}
fn card_weights(a:vec3f,b:vec3f,c:vec3f,axis:u32)->vec3f{return vec3f(a[axis],b[axis],c[axis]);}
fn card_clip(poly:CardPoly,values:vec3f,limit:f32,sign:f32)->CardPoly{
 var out:CardPoly;if poly.count==0u{return out;}
 var a=poly.v[poly.count-1u];var da=(dot(a,values)-limit)*sign;
 for(var i=0u;i<poly.count;i++){
   let b=poly.v[i];let db=(dot(b,values)-limit)*sign;
   if (da<0.0&&db>0.0)||(da>0.0&&db<0.0){out.v[out.count]=mix(a,b,clamp(da/(da-db),0.0,1.0));out.count++;}
   if db>=0.0{out.v[out.count]=b;out.count++;}
   a=b;da=db;
 }
 return out;
}
fn card_range(poly:CardPoly,values:vec3f)->vec2f{
 var lo=1e30;var hi=-1e30;for(var i=0u;i<poly.count;i++){let x=dot(poly.v[i],values);lo=min(lo,x);hi=max(hi,x);}return vec2f(lo,hi);
}
fn card_rep(poly:CardPoly)->CardRep{
 var out:CardRep;if poly.count<3u{return out;}
 let a=poly.v[0];var sum=0.0;var center=vec3f(0);
 for(var i=1u;i+1u<poly.count;i++){
   let b=poly.v[i];let c=poly.v[i+1u];let x=b.yz-a.yz;let y=c.yz-a.yz;
   let weight=abs(x.x*y.y-x.y*y.x);sum+=weight;center+=(a+b+c)*(weight/3.0);
 }
 if sum>0.0{out.bary=max(center/sum,vec3f(0));out.bary/=dot(out.bary,vec3f(1));out.area=sum*cardArea;}
 return out;
}
fn card_shell_rep(poly:CardPoly,lod:u32)->CardRep{
 if lod==0u{return card_rep(poly);}
 let r=3.0*exp2(f32(lod-1u));var best:CardRep;
 // Disconnected shell portions in a texel share the same true plane. Pick
 // the largest actual portion, not a centroid in excluded near space.
 for(var a=0u;a<3u;a++){
   let x=card_weights(cardA,cardB,cardC,a);let c=params.camera[a];
   let low=card_rep(card_clip(poly,x,c-r,-1.0));if low.area>best.area&&gi_atlas_lod(card_world(low.bary),params.camera.xyz)==lod{best=low;}
   let high=card_rep(card_clip(poly,x,c+r,1.0));if high.area>best.area&&gi_atlas_lod(card_world(high.bary),params.camera.xyz)==lod{best=high;}
 }
 return best;
}
fn card_init(a:vec3f,b:vec3f,c:vec3f)->bool{
 cardA=a;cardB=b;cardC=c;let crossN=cross(b-a,c-a);cardArea=.5*length(crossN);cardNormal=normalize(crossN);
 cardQ0=card_metric(a);cardQ1=card_metric(b);cardQ2=card_metric(c);
 if !all(abs(cardQ0)<vec3f(1e7))||!all(abs(cardQ1)<vec3f(1e7))||!all(abs(cardQ2)<vec3f(1e7)){return false;}
 let n=abs(normalize(vec3f(dot(cardX.xyz,cardNormal),dot(cardY.xyz,cardNormal),dot(cardZ.xyz,cardNormal))));
 cardAxis=select(select(2u,1u,n.y>=n.z),0u,n.x>=n.y&&n.x>=n.z);return true;
}
fn card_radius(w:vec3f,lod:u32)->f32{
 let edge=vec3f(length(cardC-cardB),length(cardC-cardA),length(cardB-cardA));
 let d=w*(2.0*cardArea)/edge;return max(0.0,min(.5*gi_atlas_size(lod),min(d.x,min(d.y,d.z))));
}
fn card_radius_bits(radius:f32)->u32{
 let bits=pack2x16float(vec2f(radius,0))&65535u;
 // Strictly conservative f16 packing, including subnormal edge distances.
 return select(bits,bits-1u,bits>0u&&unpack2x16float(bits).x>radius)<<16u;
}
fn card_visit(rep:CardRep,lod:u32,cell:vec3i,side:u32){
 if !(rep.area>0.0){return;}
 let p=card_world(rep.bary);let q=card_metric(p);
 if gi_atlas_lod(p,params.camera.xyz)!=lod||any(gi_card_cell(q,side,lod)!=cell){cardUnresolved=true;return;}
 if cardCount>=${GI_SCENE_SURFACE_MAX_TRI_STRATA}u{cardLimited=true;return;}
 let radius=card_radius(rep.bary,lod);
 ${emit?`
 if cardEmit{
   for(var s=0u;s<cardSides;s++){
     let index=cardStart+cardCount*cardSides+s;
     if cardNext<cardQuota&&card_stratum(cardNext)==index{
       cardNext++;
       let capacity=min(params.control.y,arrayLength(&samples));let out=atomicAdd(&receipt[0],1u);
       if out>=capacity{atomicAdd(&receipt[6],1u);continue;}
       let reverse=s==1u;let normal=cardNormal*select(1.0,-1.0,reverse);
       samples[out]=GiSceneSurfaceSample(p,rep.area,normal,u32(!reverse)|card_radius_bits(radius),cardIdentity,vec4u(cardTask.source.x,cardTask.source.y,cardPrimitive,cardTask.source.z),vec4f(rep.bary,f32(!reverse)),vec4u(cardSegment,(cardRow<<7u)|cardTriangle,cardTask.address.x,cardTask.source.w));
     }
   }
 }
 `:""}
 cardLast=vec4i(cell,i32(lod*3u+cardAxis));cardLastPoint=p;cardLastRadius=radius;cardCount++;
}
fn card_scan(){
 cardCount=0u;cardLimited=false;cardUnresolved=false;
 let axis=cardAxis;let u=(axis+1u)%3u;let v=(axis+2u)%3u;let side=axis*2u;
 let qu=card_weights(cardQ0,cardQ1,cardQ2,u);let qv=card_weights(cardQ0,cardQ1,cardQ2,v);let qz=card_weights(cardQ0,cardQ1,cardQ2,axis);
 var tri:CardPoly;tri.count=3u;tri.v[0]=vec3f(1,0,0);tri.v[1]=vec3f(0,1,0);tri.v[2]=vec3f(0,0,1);
 // Small actual triangles normally fit one cell: no clipping or grid scan.
 let lod0=gi_atlas_lod(cardA,params.camera.xyz);let cell0=gi_card_cell(cardQ0,side,lod0);
 if all(gi_card_cell(cardQ1,side,lod0)==cell0)&&all(gi_card_cell(cardQ2,side,lod0)==cell0)&&gi_atlas_lod(cardB,params.camera.xyz)==lod0&&gi_atlas_lod(cardC,params.camera.xyz)==lod0{
   // The near shell is convex only at lod0=0; for higher shells require a
   // common external halfspace for the entire triangle.
   var shell=lod0==0u;let inner=3.0*exp2(f32(lod0)-1.0);
   for(var a=0u;a<3u;a++){let q=card_weights(cardA,cardB,cardC,a)-vec3f(params.camera[a]);shell=shell||all(q>vec3f(inner))||all(q<vec3f(-inner));}
   if shell{card_visit(CardRep(vec3f(1.0/3.0),cardArea),lod0,cell0,side);return;}
 }
 var steps=0u;
 for(var lod=0u;lod<GI_ATLAS_LEVELS;lod++){
   var p=tri;
   if lod+1u<GI_ATLAS_LEVELS{
     let r=3.0*exp2(f32(lod));
     for(var a=0u;a<3u;a++){let x=card_weights(cardA,cardB,cardC,a);p=card_clip(p,x,params.camera[a]-r,1.0);p=card_clip(p,x,params.camera[a]+r,-1.0);}
   }
   if p.count<3u{continue;}
   let span=gi_atlas_size(lod);let ry=vec2i(floor(card_range(p,qv)/span));
   // Scan only intersecting row intervals, then actual axial slabs. A huge
   // thin triangle never traverses its rectangular bounding-box interior.
   for(var y=ry.x;y<=ry.y;y++){
     steps++;if steps>${GI_SCENE_SURFACE_MAX_TRI_STRATA*4}u{cardLimited=true;return;}
     let row=card_clip(card_clip(p,qv,f32(y)*span,1.0),qv,f32(y+1)*span,-1.0);if row.count<3u{continue;}
     let rx=vec2i(floor(card_range(row,qu)/span));
     for(var x=rx.x;x<=rx.y;x++){
       steps++;if steps>${GI_SCENE_SURFACE_MAX_TRI_STRATA*4}u{cardLimited=true;return;}
       let column=card_clip(card_clip(row,qu,f32(x)*span,1.0),qu,f32(x+1)*span,-1.0);if column.count<3u{continue;}
       let rz=vec2i(floor(card_range(column,qz)/span));
       for(var z=rz.x;z<=rz.y;z++){
         steps++;if steps>${GI_SCENE_SURFACE_MAX_TRI_STRATA*4}u{cardLimited=true;return;}
         let cell=card_clip(card_clip(column,qz,f32(z)*span,1.0),qz,f32(z+1)*span,-1.0);
         card_visit(card_shell_rep(cell,lod),lod,vec3i(x,y,z),side);
         if cardLimited{return;}
       }
     }
   }
 }
}
`}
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
 ${attached?"":`
 // The actual descriptor is the existing atlas owner, not an independently
 // rounded affine inverse. Same q and normal axis as gi_clf_card_context.
 if !task_uniform_valid(lid,ordinal<arrayLength(&sourceCards)/16u){return;}
 let desc=ordinal*16u;let base=sourceCards[desc];let mask=sourceCards[desc+1u];
 if !task_uniform_valid(lid,mask>=31u&&mask<GI_ATLAS_SLOTS&&base<GI_ATLAS_SLOTS-mask&&((mask+1u)&mask)==0u&&all(vec2u(sourceCards[desc+2u],sourceCards[desc+3u])==task.source.xy)){return;}
 cardX=bitcast<vec4f>(vec4u(sourceCards[desc+4u],sourceCards[desc+5u],sourceCards[desc+6u],sourceCards[desc+7u]));
 cardY=bitcast<vec4f>(vec4u(sourceCards[desc+8u],sourceCards[desc+9u],sourceCards[desc+10u],sourceCards[desc+11u]));
 cardZ=bitcast<vec4f>(vec4u(sourceCards[desc+12u],sourceCards[desc+13u],sourceCards[desc+14u],sourceCards[desc+15u]));
 `}
 let sides=select(1u,2u,(inst.flags&${GPU_INSTANCE_FLAGS.DoubleSided}u)!=0u);
 for(var k=lid;k<128u;k+=64u){
  prefix[k]=0u;origPrim[k]=0xffffffffu;
  ${attached?"":"singlePoint[k]=vec4f(0);"}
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
  ${attached?"let n=desired(a,b,c,area);":`if !card_init(a,b,c){continue;}
  ${emit?"cardEmit=false;":""}card_scan();let n=cardCount;
  if cardLimited||cardUnresolved{${emit?"atomicAdd(&receipt[7],1u);":""}}
  if n==0u{continue;}
  if n==1u&&!cardLimited&&!cardUnresolved{singleCard[k]=cardLast;singlePoint[k]=vec4f(cardLastPoint,1);singleNormal[k]=vec4f(cardNormal,cardLastRadius);}`}prefix[k]=n*sides;origPrim[k]=prim;
  va[k]=vec4f(a,area);vb[k]=vec4f(b,f32(n));vc[k]=vec4f(c,0.0);
 }
 workgroupBarrier();
 ${attached?"":`
 for(var k=lid;k<triCount;k+=64u){
  let p=singlePoint[k];if p.w==0.0{continue;}let n=singleNormal[k].xyz;let key=singleCard[k];
  // Prefer largest real interior radius for the exact same plane/address.
  // No near-plane equivalence chain, no crossing a thin authored sheet.
  // Independent candidates read immutable data, never another lane's winner.
  for(var prior=0u;prior<triCount;prior++){
   let q=singlePoint[prior];if q.w==0.0||any(singleCard[prior]!=key){continue;}
   let m=singleNormal[prior];let d=p.xyz-q.xyz;
   let radius=singleNormal[k].w;let better=m.w>radius||(m.w==radius&&prior<k);
   if better&&all(n==m.xyz)&&dot(p.xyz,n)==dot(q.xyz,m.xyz)&&abs(dot(d,n))<=.5*min(gi_card_plane_tolerance(p.xyz),gi_card_plane_tolerance(q.xyz)){prefix[k]=0u;origPrim[k]=0xffffffffu;break;}
  }
 }
 workgroupBarrier();
 `}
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
 if lid==0u{
  atomicAdd(&receipt[3],admitted);
  if admitted<actualTotal{atomicAdd(&receipt[4],1u);}
  if weight<actualTotal{atomicAdd(&receipt[5],1u);}
 }
 ${attached?` let seed=mix32(ordinal^mix32(task.source.z)^mix32(task.source.x));
 let span=(actualTotal+admitted-1u)/admitted;
 let phase=(params.control.z+seed)%span;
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
 }`:`
 cardTask=task;cardIdentity=vec4u(1u,ordinal,inst.material_handle,inst.flags);cardSegment=segment;cardRow=row;cardSides=sides;cardTotal=actualTotal;cardQuota=admitted;
 for(var k=lid;k<triCount;k+=64u){
   if origPrim[k]==0xffffffffu{continue;}
   let start=select(0u,prefix[max(k,1u)-1u],k>0u);let end=prefix[k];
   var low=0u;var high=admitted;loop{if low>=high{break;}let m=(low+high)>>1u;if card_stratum(m)<start{low=m+1u;}else{high=m;}}
   if low>=admitted||card_stratum(low)>=end{continue;}
   cardNext=low;cardStart=start;cardTriangle=k;cardPrimitive=origPrim[k];cardEmit=true;
   if card_init(va[k].xyz,vb[k].xyz,vc[k].xyz){card_scan();}
 }
 `}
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

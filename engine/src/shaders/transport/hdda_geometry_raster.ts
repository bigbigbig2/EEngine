/** Sparse hierarchical voxel construction, following Godot HDDAGI's 8/4/4
 * region/bit-block/micro organization (Godot MIT, commit 404787a6a).
 * World triangles and retained identity use the engine's existing Native/VG
 * source decoder. Geometry coverage and source-material capture are separate.
 */
import {GPU_INSTANCE_FLAGS,GPU_INSTANCE_RECORD_WGSL} from "../../gpu/GpuInstanceAbi.js";
import {GEOMETRY_QUERY_INSTANCE_WGSL} from "../../gpu/GeometryQueryInstanceAbi.js";
import {GEOMETRY_LAYOUT_V5} from "../../assets/GeometryLayoutV5.generated.js";
import {OEGPACK_V4_GROUP_HEADER_BYTES} from "../../assets/GeometryAbiV4.js";
import {residentGeometryBanks} from "../resident_geometry.js";
import {GEOMETRY_SOURCE_DECODE_V5_WGSL} from "../geometry_source_decode_v5.js";
export const HDDA_DOMAIN_BYTES=48;
export const HDDA_REGION_WORDS=20;
export const HDDA_MICRO_WORDS=4;
export const HDDA_CANDIDATE_WORDS=6;
export const HDDA_BOUNDS_WORDS=8;
export const HDDA_DIRTY_BYTES=32;
const COMMON=/* wgsl */`
const HDDA_COVERAGE_ERROR:u32=1u;
const HDDA_HASH_OVERFLOW:u32=2u;
const HDDA_COARSE_OVERFLOW:u32=4u;
const HDDA_MISSING_INDEX:u32=0xffffffffu;
const HDDA_ACTIVE:u32=${GPU_INSTANCE_FLAGS.Active}u;
const HDDA_UNKNOWN_FLAGS:u32=${GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending}u;
const HDDA_PARTIAL_FLAGS:u32=${GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.Transparent}u;
struct HddaDomainBuild{originCell:vec4f,regionDimensions:vec4u,control:array<atomic<u32>,4>}
fn hd_finite(v:vec3f)->bool{return all(abs(v)<vec3f(1.0e30));}
fn hd_order(v:f32)->u32{let w=bitcast<u32>(v);return w^select(0x80000000u,0xffffffffu,(w&0x80000000u)!=0u);}
fn hd_unorder(v:u32)->f32{return bitcast<f32>(v^select(0xffffffffu,0x80000000u,(v&0x80000000u)!=0u));}
fn hd_hash(v:u32)->u32{var x=v;x^=x>>16u;x*=0x7feb352du;x^=x>>15u;x*=0x846ca68bu;x^=x>>16u;return x;}
fn hd_index(c:vec3u,d:vec3u)->u32{return c.x+d.x*(c.y+d.y*c.z);}
fn hd_coord(i:u32,d:vec3u)->vec3u{return vec3u(i%d.x,(i/d.x)%d.y,i/(d.x*d.y));}
fn hd_valid(c:vec3i,d:vec3u)->bool{return all(c>=vec3i(0))&&all(c<vec3i(d));}
fn hd_block(c:vec3u)->u32{let b=(c&vec3u(7u))>>vec3u(2u);return b.x+2u*b.y+4u*b.z;}
fn hd_bit(c:vec3u)->u32{let m=c&vec3u(3u);return m.x+4u*m.y+16u*m.z;}
`;
const BOUNDS=/* wgsl */`
fn hd_bounds(i:u32)->mat2x3f{
 let inst=instances[i];
 if (inst.flags&${GPU_INSTANCE_FLAGS.VirtualGeometry}u)!=0u&&i*2u+1u<arrayLength(&bounds){return mat2x3f(bounds[2u*i].xyz,bounds[2u*i+1u].xyz);}
 let m=eengine_instance_current_object_to_world(inst);var lo=vec3f(1.0e30);var hi=vec3f(-1.0e30);
 for(var j=0u;j<8u;j++){let p=select(inst.bounds_min.xyz,inst.bounds_max.xyz,vec3u(j&1u,j&2u,j&4u)!=vec3u(0u));let w=(m*vec4f(p,1.0)).xyz;lo=min(lo,w);hi=max(hi,w);}
 return mat2x3f(lo,hi);
}
`;
export const HDDA_BOUNDS_WGSL=/* wgsl */`
${COMMON}${GPU_INSTANCE_RECORD_WGSL}
@group(0) @binding(0) var<storage,read_write> extrema:array<atomic<u32>,8>;
@group(0) @binding(1) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage,read> bounds:array<vec4f>;
@group(0) @binding(3) var<storage,read_write> domain:HddaDomainBuild;
${BOUNDS}
@compute @workgroup_size(64)fn boundsReduce(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=arrayLength(&instances)||(instances[i].flags&HDDA_ACTIVE)==0u{return;}
 let box=hd_bounds(i);
 if !hd_finite(box[0])||!hd_finite(box[1])||any(box[1]<box[0]){atomicAdd(&extrema[7],1u);return;}
 for(var k=0u;k<3u;k++){atomicMin(&extrema[k],hd_order(box[0][k]));atomicMax(&extrema[4u+k],hd_order(box[1][k]));}
 atomicAdd(&extrema[3],1u);
}
@compute @workgroup_size(1)fn finalizeDomain(){
 domain.originCell=vec4f(0.0,0.0,0.0,0.2);domain.regionDimensions=vec4u(0u);
 atomicStore(&domain.control[1],0u);atomicStore(&domain.control[2],0u);atomicStore(&domain.control[3],0u);
 if atomicLoad(&extrema[7])!=0u||atomicLoad(&extrema[3])==0u{atomicStore(&domain.control[0],HDDA_COVERAGE_ERROR);return;}
 let lo=vec3f(hd_unorder(atomicLoad(&extrema[0])),hd_unorder(atomicLoad(&extrema[1])),hd_unorder(atomicLoad(&extrema[2])));
 let hi=vec3f(hd_unorder(atomicLoad(&extrema[4])),hd_unorder(atomicLoad(&extrema[5])),hd_unorder(atomicLoad(&extrema[6])));
 let margin=max(vec3f(0.2*1e-5),max(abs(lo),abs(hi))*2e-6);
 let span=1.6;let origin=floor((lo-margin)/span)*span;let df=max(vec3f(1.0),ceil((hi+margin-origin)/span));
 // Check the linear key domain without any intermediate u32 wrap.
 if !all(df<vec3f(67108864.0))||df.x*df.y*df.z>4294967040.0{atomicStore(&domain.control[0],HDDA_COVERAGE_ERROR);return;}
 let dims=vec3u(df);
 if dims.x>0xfffffffeu/dims.y||dims.x*dims.y>0xfffffffeu/dims.z{atomicStore(&domain.control[0],HDDA_COVERAGE_ERROR);return;}
 domain.originCell=vec4f(origin,0.2);domain.regionDimensions=vec4u(dims,0u);atomicStore(&domain.control[0],0u);
}
`;
const HASH=/* wgsl */`
fn hd_region(c:vec3u,create:bool)->u32{
 let rd=domain.regionDimensions.xyz;let region=c>>vec3u(3u);
 if any(region>=rd)||arrayLength(&keys)==0u{return HDDA_MISSING_INDEX;}
 let key=1u+hd_index(region,rd);let mask=arrayLength(&keys)-1u;
 if (mask&(mask+1u))!=0u{atomicOr(&domain.control[0],HDDA_HASH_OVERFLOW);return HDDA_MISSING_INDEX;}
 var slot=hd_hash(key)&mask;
 for(var probe=0u;probe<=mask&&probe<256u;probe++){
  var existing=atomicLoad(&keys[slot]);
  if existing==key{return slot;}
  if existing==0u{
   if !create{return HDDA_MISSING_INDEX;}
   loop{
    let result=atomicCompareExchangeWeak(&keys[slot],0u,key);
    if result.exchanged{atomicAdd(&domain.control[2],1u);if slot*20u+19u>=arrayLength(&regionData){atomicOr(&domain.control[0],HDDA_HASH_OVERFLOW);return HDDA_MISSING_INDEX;}atomicStore(&regionData[slot*20u+19u],1u);return slot;}
    existing=result.old_value;
    if existing==key{return slot;}
    if existing!=0u{break;}
   }
  }
  slot=(slot+1u)&mask;
 }
 atomicOr(&domain.control[0],HDDA_HASH_OVERFLOW);return HDDA_MISSING_INDEX;
}
fn hd_mark_coarse(c:vec3u){
 let region=hd_region(c,true);if region==HDDA_MISSING_INDEX{return;}
 let bit=hd_bit(c);let at=region*20u+hd_block(c)*2u+(bit>>5u);
 if at>=arrayLength(&regionData){atomicOr(&domain.control[0],HDDA_HASH_OVERFLOW);return;}
 atomicOr(&regionData[at],1u<<(bit&31u));
}
fn hd_coarse_index(c:vec3u)->u32{
 let r=hd_region(c,false);if r==HDDA_MISSING_INDEX{return r;}
 let at=r*20u;if at+17u>=arrayLength(&regionData){return HDDA_MISSING_INDEX;}
 if (atomicLoad(&regionData[at+17u])&3u)!=1u{return HDDA_MISSING_INDEX;}
 let bit=hd_bit(c);let word=hd_block(c)*2u+(bit>>5u);let m=1u<<(bit&31u);let v=atomicLoad(&regionData[at+word]);
 if (v&m)==0u{return HDDA_MISSING_INDEX;}
 var rank=countOneBits(v&(m-1u));for(var i=0u;i<word;i++){rank+=countOneBits(atomicLoad(&regionData[at+i]));}
 return atomicLoad(&regionData[at+16u])+rank;
}
`;
export const HDDA_COMPACT_WGSL=/* wgsl */`
${COMMON}
@group(0) @binding(0) var<storage,read_write> domain:HddaDomainBuild;
@group(0) @binding(1) var<storage,read> keys:array<u32>;
@group(0) @binding(2) var<storage,read_write> regionData:array<atomic<u32>>;
@group(0) @binding(3) var<storage,read_write> microRecords:array<u32>;
@group(0) @binding(4) var<storage,read_write> coarseCells:array<vec4u>;
@group(0) @binding(5) var<storage,read_write> coarseFaces:array<u32>;
@group(0) @binding(6) var<storage,read_write> candidateFaces:array<u32>;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let r=id.x;if r>=arrayLength(&keys)||keys[r]==0u{return;}
 let at=r*20u;if at+19u>=arrayLength(&regionData){atomicOr(&domain.control[0],HDDA_HASH_OVERFLOW);return;}
 if atomicLoad(&regionData[at+19u])==0u{return;}
 var n=0u;for(var i=0u;i<16u;i++){n+=countOneBits(atomicLoad(&regionData[at+i]));}
 if n==0u{atomicStore(&regionData[at+17u],1u);return;}
 let capacity=min(min(arrayLength(&microRecords)/4u,arrayLength(&coarseCells)),min(arrayLength(&coarseFaces),arrayLength(&candidateFaces)/6u));
 var base=atomicLoad(&regionData[at+16u]);let previousCapacity=atomicLoad(&regionData[at+18u]);
 if n>previousCapacity{
  var reserve=1u;while reserve<n{reserve*=2u;}
  loop{
   let old=atomicLoad(&domain.control[1]);
   if old>capacity||reserve>capacity-old{atomicOr(&domain.control[0],HDDA_COARSE_OVERFLOW);atomicStore(&regionData[at+17u],2u);return;}
   if atomicCompareExchangeWeak(&domain.control[1],old,old+reserve).exchanged{base=old;break;}
  }
  atomicStore(&regionData[at+16u],base);atomicStore(&regionData[at+18u],reserve);
  // Initialize only the newly owned bounded interval. Existing regions were
  // already cleared locally, including their no-longer-active reserved slots.
  for(var k=0u;k<reserve;k++){
   let index=base+k;coarseFaces[index]=0u;coarseCells[index]=vec4u(0u,0u,0u,0xffffffffu);
   for(var j=0u;j<4u;j++){microRecords[index*4u+j]=0u;}
   for(var j=0u;j<6u;j++){candidateFaces[index*6u+j]=0xffffffffu;}
  }
 }
 atomicStore(&regionData[at+17u],1u);
 let origin=hd_coord(keys[r]-1u,domain.regionDimensions.xyz)*8u;var index=base;
 for(var i=0u;i<16u;i++){
  var v=atomicLoad(&regionData[at+i]);let b=i>>1u;let offset=vec3u(b&1u,(b>>1u)&1u,b>>2u)*4u;
  while v!=0u{let bit=firstTrailingBit(v)+(i&1u)*32u;let c=vec3u(bit&3u,(bit>>2u)&3u,bit>>4u);coarseCells[index]=vec4u(origin+offset+c,r);index++;v&=v-1u;}
 }
}
`;
const DIRTY_TYPES=/* wgsl */`
struct HddaDirty{minimum:vec4i,maximum:vec4i}
fn hd_dirty_contains(c:vec3u,dirty:HddaDirty)->bool{return dirty.minimum.w==0||(all(vec3i(c)>=dirty.minimum.xyz)&&all(vec3i(c)<=dirty.maximum.xyz));}
`;
export const HDDA_CLEAR_DIRTY_WGSL=/* wgsl */`
${COMMON}${DIRTY_TYPES}
@group(0) @binding(0) var<storage,read_write> domain:HddaDomainBuild;
@group(0) @binding(1) var<storage,read> keys:array<u32>;
@group(0) @binding(2) var<storage,read_write> regionData:array<atomic<u32>>;
@group(0) @binding(3) var<storage,read_write> microRecords:array<u32>;
@group(0) @binding(4) var<storage,read_write> coarseFaces:array<u32>;
@group(0) @binding(5) var<storage,read_write> candidateFaces:array<u32>;
@group(0) @binding(6) var<storage,read_write> coarseCells:array<vec4u>;
@group(0) @binding(7) var<uniform> dirty:HddaDirty;
@compute @workgroup_size(64)fn main(@builtin(global_invocation_id) id:vec3u){
 let r=id.x;if r>=arrayLength(&keys)||keys[r]==0u{return;}
 let at=r*20u;if at+19u>=arrayLength(&regionData){atomicOr(&domain.control[0],HDDA_HASH_OVERFLOW);return;}
 let region=hd_coord(keys[r]-1u,domain.regionDimensions.xyz);
 if !hd_dirty_contains(region,dirty){atomicStore(&regionData[at+19u],0u);return;}
 for(var k=0u;k<16u;k++){atomicStore(&regionData[at+k],0u);}
 atomicStore(&regionData[at+17u],0u);atomicStore(&regionData[at+19u],1u);
 let base=atomicLoad(&regionData[at+16u]);let count=atomicLoad(&regionData[at+18u]);
 let cap=min(min(arrayLength(&microRecords)/4u,arrayLength(&coarseFaces)),min(arrayLength(&candidateFaces)/6u,arrayLength(&coarseCells)));
 if base>cap||count>cap-base{atomicOr(&domain.control[0],HDDA_COARSE_OVERFLOW);return;}
 for(var k=0u;k<count;k++){
  let index=base+k;coarseFaces[index]=0u;coarseCells[index]=vec4u(0u,0u,0u,0xffffffffu);
  for(var j=0u;j<4u;j++){microRecords[4u*index+j]=0u;}
  for(var j=0u;j<6u;j++){candidateFaces[6u*index+j]=0xffffffffu;}
 }
}
`;
const TRIANGLE=/* wgsl */`
fn hd_affine(m:array<f32,12>,p:vec3f)->vec3f{return vec3f(m[0],m[1],m[2])*p.x+vec3f(m[4],m[5],m[6])*p.y+vec3f(m[8],m[9],m[10])*p.z+vec3f(m[3],m[7],m[11]);}
fn hd_indices(bank:u32,base:u32,primitive:u32)->vec3u{
 let w=resident_bank_word(bank,base+primitive);let a=w&255u;let b=(w>>8u)&255u;let c=(w>>16u)&255u;let rot=(w>>24u)&3u;
 if rot==1u{return vec3u(c,a,b);}if rot==2u{return vec3u(b,c,a);}return vec3u(a,b,c);
}
fn hd_axis(a:vec3f,b:vec3f,c:vec3f,axis:vec3f,h:vec3f)->bool{
 let x=dot(a,axis);let y=dot(b,axis);let z=dot(c,axis);let rad=dot(abs(axis),h);let eps=1e-6*(rad+max(abs(x),max(abs(y),abs(z))))+1e-12;
 return min(x,min(y,z))<=rad+eps&&max(x,max(y,z))>=-rad-eps;
}
fn hd_sat(a0:vec3f,b0:vec3f,c0:vec3f,p:vec3f,h:vec3f)->bool{
 let a=a0-p;let b=b0-p;let c=c0-p;
 if any(min(a,min(b,c))>h)||any(max(a,max(b,c))< -h){return false;}
 let e=array<vec3f,3>(b-a,c-b,a-c);
 if !hd_axis(a,b,c,cross(e[0],e[1]),h){return false;}
 let axes=array<vec3f,3>(vec3f(1,0,0),vec3f(0,1,0),vec3f(0,0,1));
 for(var i=0u;i<3u;i++){for(var j=0u;j<3u;j++){if !hd_axis(a,b,c,cross(e[i],axes[j]),h){return false;}}}return true;
}
fn hd_faces(n:vec3f,flags:u32)->u32{
 var result=0u;
 for(var i=0u;i<3u;i++){
  if abs(n[i])>1e-6{result|=1u<<(2u*i+select(1u,0u,n[i]>0.0));if (flags&${GPU_INSTANCE_FLAGS.DoubleSided}u)!=0u{result|=1u<<(2u*i+select(0u,1u,n[i]>0.0));}}
 }
 return result;
}
fn hd_project(v:vec3f,a:u32)->vec3f{if a==0u{return v.yzx;}if a==1u{return v.zxy;}return v;}
fn hd_project_i(v:vec3i,a:u32)->vec3i{if a==0u{return v.yzx;}if a==1u{return v.zxy;}return v;}
fn hd_unproject(v:vec3u,a:u32)->vec3u{if a==0u{return v.zxy;}if a==1u{return v.yzx;}return v;}
`;
// Keep the exact positive-area rule used by hdda_source_capture's
// source_centroid in the same normalized original coarse cube. Conservative
// SAT is deliberately separate: even a zero-area boundary touch owns micro
// coverage, but can never become a retained source material identity.
const SOURCE_AREA=/* wgsl */`
fn hd_candidate_point(v:array<vec3f,3>,bary:vec3f)->vec3f{return v[0]*bary.x+v[1]*bary.y+v[2]*bary.z;}
// A triangle clipped by six box planes has at most 9 vertices. Barycentric
// edge interpolation preserves true source UV/material coordinates. Area
// centroid of the retained convex polygon is inside the original triangle.
struct HddaCandidatePolygon {bary:array<vec3f,12>,count:u32}
fn hd_candidate_clip_plane(poly:HddaCandidatePolygon,v:array<vec3f,3>,axis:u32,plane:f32,signPlane:f32)->HddaCandidatePolygon{
 var out:HddaCandidatePolygon;
 if poly.count==0u{return out;}
 var previous=poly.bary[poly.count-1u];
 var prevDistance=(hd_candidate_point(v,previous)[axis]-plane)*signPlane;
 for(var i=0u;i<poly.count;i++){
  let current=poly.bary[i];let distance=(hd_candidate_point(v,current)[axis]-plane)*signPlane;
  let prevInside=prevDistance>=0.0;let inside=distance>=0.0;
  if prevInside!=inside&&prevDistance!=0.0&&distance!=0.0{
   if out.count>=12u{return HddaCandidatePolygon(out.bary,0u);}
   let denominator=prevDistance-distance;
   if !(abs(denominator)>0.0){return HddaCandidatePolygon(out.bary,0u);}
   let t=clamp(prevDistance/denominator,0.0,1.0);
   out.bary[out.count]=mix(previous,current,t);out.count++;
  }
  if inside{
   if out.count>=12u{return HddaCandidatePolygon(out.bary,0u);}
   out.bary[out.count]=current;out.count++;
  }
  previous=current;prevDistance=distance;
 }
 return out;
}
fn hd_candidate_centroid(v:array<vec3f,3>)->vec4f{
 var poly:HddaCandidatePolygon;poly.count=3u;
 poly.bary[0]=vec3f(1,0,0);poly.bary[1]=vec3f(0,1,0);poly.bary[2]=vec3f(0,0,1);
 for(var axis=0u;axis<3u;axis++){
  poly=hd_candidate_clip_plane(poly,v,axis,0.0,1.0);
  poly=hd_candidate_clip_plane(poly,v,axis,1.0,-1.0);
 }
 if poly.count<3u{return vec4f(0.0);}
 let root=hd_candidate_point(v,poly.bary[0]);var area=0.0;var sum=vec3f(0.0);
 for(var i=1u;i+1u<poly.count;i++){
  let a=hd_candidate_point(v,poly.bary[i]);let b=hd_candidate_point(v,poly.bary[i+1u]);
  let triangleArea=length(cross(a-root,b-root));
  if !(triangleArea>=0.0&&triangleArea<1e30){return vec4f(0.0);}
  area+=triangleArea;sum+=(poly.bary[0]+poly.bary[i]+poly.bary[i+1u])*(triangleArea/3.0);
 }
 if !(area>0.0&&area<1e30){return vec4f(0.0);}
 let bary=sum/area;let mass=bary.x+bary.y+bary.z;
 if !(mass>0.0)||any(bary<vec3f(0.0))||!hd_finite(bary){return vec4f(0.0);}
 return vec4f(bary/mass,area);
}
`;
export function hddaGeometryRasterWgsl(bankCount:number,micro:boolean):string{return /* wgsl */`
${COMMON}${DIRTY_TYPES}${GEOMETRY_QUERY_INSTANCE_WGSL}${GPU_INSTANCE_RECORD_WGSL}${residentGeometryBanks(0,0,bankCount)}
@group(0) @binding(4) var<storage,read> dirs:array<u32>;
@group(0) @binding(5) var<storage,read> transforms:array<GeometryQueryInstance>;
@group(0) @binding(6) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(7) var<storage,read> tasks:array<u32>;
@group(0) @binding(8) var<storage,read_write> keys:array<atomic<u32>>;
@group(0) @binding(9) var<storage,read_write> regionData:array<atomic<u32>>;
@group(0) @binding(10) var<storage,read_write> domain:HddaDomainBuild;
@group(0) @binding(14) var<uniform> dirty:HddaDirty;
${micro?`@group(0) @binding(11) var<storage,read_write> microRecords:array<atomic<u32>>;
@group(0) @binding(12) var<storage,read_write> coarseFaces:array<atomic<u32>>;
@group(0) @binding(13) var<storage,read_write> candidateFaces:array<atomic<u32>>;`:''}
${HASH}
const FORMAT_ADDRESS:u32=0x80000000u;
var<private> gBank:u32;var<private> gFormat:u32;
fn geometry_v5_word(word:u32)->u32{if word>=FORMAT_ADDRESS>>2u{return dirs[gFormat+word-(FORMAT_ADDRESS>>2u)];}return resident_bank_word(gBank,word);}
${GEOMETRY_SOURCE_DECODE_V5_WGSL}${TRIANGLE}${micro?SOURCE_AREA:''}
fn hd_mark(cell:vec3u,faces:u32,unknown:bool,identity:u32,a:vec3f,b:vec3f,c:vec3f){
 ${micro?`let coarse=cell>>vec3u(2u);let index=hd_coarse_index(coarse);
 if index==HDDA_MISSING_INDEX||index>=arrayLength(&microRecords)/4u||index>=arrayLength(&coarseFaces)||index>=arrayLength(&candidateFaces)/6u{atomicOr(&domain.control[0],HDDA_COARSE_OVERFLOW);return;}
 let bit=hd_bit(cell);let at=index*4u+(bit>>5u)+select(0u,2u,unknown);atomicOr(&microRecords[at],1u<<(bit&31u));
 if unknown{return;}
 var eligible=0u;
 for(var f=0u;f<6u;f++){
  if (faces&(1u<<f))!=0u&&atomicLoad(&candidateFaces[index*6u+f])>identity{eligible|=1u<<f;}
 }
 // A prior qualifying identity has already won these directions. Geometry
 // occupancy was published above, so no repeated expensive clipping is needed.
 if eligible==0u{return;}
 let lo=domain.originCell.xyz+vec3f(coarse)*domain.originCell.w;
 let v=array<vec3f,3>((a-lo)/domain.originCell.w,(b-lo)/domain.originCell.w,(c-lo)/domain.originCell.w);
 if !hd_finite(v[0])||!hd_finite(v[1])||!hd_finite(v[2])||hd_candidate_centroid(v).w<=0.0{return;}
 // Every candidate competing here has real positive area. Concurrent smaller
 // winners can replace it, but a mere expanded SAT touch can no longer mask
 // an available original triangle in the cell.
 for(var f=0u;f<6u;f++){if (eligible&(1u<<f))!=0u{atomicMin(&candidateFaces[index*6u+f],identity);}}
 atomicOr(&coarseFaces[index],eligible);`:`hd_mark_coarse(cell);`}
}
@compute @workgroup_size(128)fn main(@builtin(workgroup_id) group:vec3u,@builtin(num_workgroups) groups:vec3u,@builtin(local_invocation_index) lane:u32){
 let j=group.x+group.y*groups.x;let at=1u+j*4u;
 if j>=tasks[0]||at+3u>=arrayLength(&tasks)||any(domain.regionDimensions.xyz==vec3u(0u)){return;}
 let ordinal=tasks[at];let dir=tasks[at+1u];let row=tasks[at+2u];let count=tasks[at+3u];
 if lane>=count{return;}let r=dir+8u+row*28u;
 if r+27u>=arrayLength(&dirs)||ordinal>=arrayLength(&instances)||ordinal>=arrayLength(&transforms){atomicOr(&domain.control[0],HDDA_COVERAGE_ERROR);return;}
 let inst=instances[ordinal];let transform=transforms[ordinal];
 if (inst.flags&HDDA_UNKNOWN_FLAGS)!=0u{return;} // actual unknown AABB pass owns these instances
 if (transform.shardGenerationMaskFlags[3]&0x80000000u)!=0u{atomicOr(&domain.control[0],HDDA_COVERAGE_ERROR);return;}
 gBank=dirs[r+20u];gFormat=r+24u;if gBank>=${bankCount}u{atomicOr(&domain.control[0],HDDA_COVERAGE_ERROR);return;}
 let base=dirs[r+21u];let payload=dirs[r+22u];let mo=${OEGPACK_V4_GROUP_HEADER_BYTES}u+dirs[r+2u]*${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u;
 if mo+${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u>payload{atomicOr(&domain.control[0],HDDA_COVERAGE_ERROR);return;}
 let meshlet=geometry_v5_meshlet_header(base+mo);let format=geometry_v5_format(FORMAT_ADDRESS);
 if lane>=meshlet.triangle_count{atomicOr(&domain.control[0],HDDA_COVERAGE_ERROR);return;}
 let idx=hd_indices(gBank,(base+meshlet.triangle_byte_offset)>>2u,lane);
 if any(idx>=vec3u(meshlet.vertex_count)){atomicOr(&domain.control[0],HDDA_COVERAGE_ERROR);return;}
 let vertex=base+meshlet.vertex_byte_offset;
 let a=hd_affine(transform.objectToWorld,frame_vertex_position_v5(vertex,meshlet,format,idx.x));
 let b=hd_affine(transform.objectToWorld,frame_vertex_position_v5(vertex,meshlet,format,idx.y));
 let c=hd_affine(transform.objectToWorld,frame_vertex_position_v5(vertex,meshlet,format,idx.z));
 if !hd_finite(a)||!hd_finite(b)||!hd_finite(c){atomicOr(&domain.control[0],HDDA_COVERAGE_ERROR);return;}
 let normal=cross(b-a,c-a);let d2=dot(normal,normal);if !(d2>1e-20){return;}
 let signN=select(1.0,-1.0,(inst.flags&${GPU_INSTANCE_FLAGS.MirrorHandedness}u)!=0u);
 let faces=hd_faces(normal*inverseSqrt(d2)*signN,inst.flags);let unknown=(inst.flags&HDDA_PARTIAL_FLAGS)!=0u||faces==0u;
 if j>=0x1ffffffu{atomicOr(&domain.control[0],HDDA_COVERAGE_ERROR);return;}let identity=j*128u+lane;
 let origin=domain.originCell.xyz;let h=domain.originCell.w*${micro?'0.25':'1.0'};let dim=domain.regionDimensions.xyz*${micro?'32u':'8u'};
 // The same magnitude-dependent expansion in both passes ensures the coarse
 // projection covers every separately rasterized micro cell, including very
 // thin triangles on exact floating-point voxel boundaries.
 let eps=max(vec3f(domain.originCell.w*1e-5),max(abs(a),max(abs(b),abs(c)))*2e-6);
 let lo=vec3i(floor((min(a,min(b,c))-origin-eps)/h));let hi=vec3i(floor((max(a,max(b,c))-origin+eps)/h));
 if any(lo>=vec3i(dim))||any(hi<vec3i(0)){atomicOr(&domain.control[0],HDDA_COVERAGE_ERROR);return;}
 if any(lo<vec3i(0))||any(hi>=vec3i(dim)){atomicOr(&domain.control[0],HDDA_COVERAGE_ERROR);}
 var l=max(lo,vec3i(0));var u=min(hi,vec3i(dim)-1);
 if dirty.minimum.w!=0{let regionStride=${micro?'32':'8'};l=max(l,dirty.minimum.xyz*regionStride);u=min(u,(dirty.maximum.xyz+1)*regionStride-1);}
 if any(l>u){return;}
 let nn=abs(normal);let axis=select(select(2u,1u,nn.y>=nn.z),0u,nn.x>=max(nn.y,nn.z));
 let ap=hd_project(a,axis);let np=hd_project(normal,axis);let op=hd_project(origin,axis);let lp=hd_project_i(l,axis);let up=hd_project_i(u,axis);let ep=hd_project(eps,axis);
 let zr=(abs(np.x)*(0.5*h+ep.x)+abs(np.y)*(0.5*h+ep.y))/abs(np.z)+ep.z+1e-5*h;
 for(var y=lp.y;y<=up.y;y++){for(var x=lp.x;x<=up.x;x++){
  let xy=op.xy+(vec2f(f32(x),f32(y))+0.5)*h;let plane=ap.z-dot(np.xy,xy-ap.xy)/np.z;
  let zl=max(lp.z,i32(floor((plane-zr-op.z)/h)));let zh=min(up.z,i32(floor((plane+zr-op.z)/h)));
  for(var z=zl;z<=zh;z++){let cell=hd_unproject(vec3u(u32(x),u32(y),u32(z)),axis);let center=origin+(vec3f(cell)+0.5)*h;
   if hd_sat(a,b,c,center,vec3f(h*0.5)+eps){hd_mark(cell,faces,unknown,identity,a,b,c);}
  }
 }}
}
`;}
export function hddaUnknownRasterWgsl(micro:boolean):string{return /* wgsl */`
${COMMON}${DIRTY_TYPES}${GPU_INSTANCE_RECORD_WGSL}
@group(0) @binding(0) var<storage,read_write> domain:HddaDomainBuild;
@group(0) @binding(1) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage,read> bounds:array<vec4f>;
@group(0) @binding(3) var<storage,read> coverage:array<u32>;
@group(0) @binding(4) var<storage,read_write> keys:array<atomic<u32>>;
@group(0) @binding(5) var<storage,read_write> regionData:array<atomic<u32>>;
@group(0) @binding(7) var<uniform> dirty:HddaDirty;
${micro?'@group(0) @binding(6) var<storage,read_write> microRecords:array<atomic<u32>>;':''}
${BOUNDS}${HASH}
@compute @workgroup_size(64)fn main(@builtin(workgroup_id) group:vec3u,@builtin(num_workgroups) groups:vec3u,@builtin(local_invocation_index) lane:u32){
 let i=group.x+group.y*groups.x;if i>=arrayLength(&instances)||any(domain.regionDimensions.xyz==vec3u(0u)){return;}
 let flags=instances[i].flags;if (flags&HDDA_ACTIVE)==0u{return;}
 if i>=arrayLength(&coverage){atomicOr(&domain.control[0],HDDA_COVERAGE_ERROR);return;}
 if (coverage[i]==1u||coverage[i]==2u)&&(flags&HDDA_UNKNOWN_FLAGS)==0u{return;}
 let box=hd_bounds(i);if !hd_finite(box[0])||!hd_finite(box[1])||any(box[1]<box[0]){atomicOr(&domain.control[0],HDDA_COVERAGE_ERROR);return;}
 let origin=domain.originCell.xyz;let h=domain.originCell.w;let dim=domain.regionDimensions.xyz*8u;
 let eps=max(vec3f(h*1e-5),max(abs(box[0]),abs(box[1]))*2e-6);
 let lower=vec3i(floor((box[0]-origin-eps)/h));let upper=vec3i(floor((box[1]-origin+eps)/h));
 if any(lower<vec3i(0))||any(upper>=vec3i(dim)){atomicOr(&domain.control[0],HDDA_COVERAGE_ERROR);}
 var l=max(lower,vec3i(0));var u=min(upper,vec3i(dim)-1);
 if dirty.minimum.w!=0{l=max(l,dirty.minimum.xyz*8);u=min(u,(dirty.maximum.xyz+1)*8-1);}
 if any(l>u){return;}
 let n=vec3u(u-l+1);if n.x>0xffffffffu/n.y||n.x*n.y>0xffffffffu/n.z{atomicOr(&domain.control[0],HDDA_COVERAGE_ERROR);return;}
 let total=n.x*n.y*n.z;
 // An unresolved AABB occupies every touched coarse cell. If its real
 // minimum storage requirement alone exceeds the complete allocation,
 // report incomplete coverage instead of dispatching an unbounded fill.
 if (total-1u)/512u>=arrayLength(&keys){atomicOr(&domain.control[0],HDDA_HASH_OVERFLOW);return;}
 ${micro?'if total>arrayLength(&microRecords)/4u{atomicOr(&domain.control[0],HDDA_COARSE_OVERFLOW);return;}':''}
 for(var at=lane;at<total;at+=64u){let c=vec3u(l)+hd_coord(at,n);
  ${micro?`let index=hd_coarse_index(c);if index==HDDA_MISSING_INDEX||index>=arrayLength(&microRecords)/4u{atomicOr(&domain.control[0],HDDA_COARSE_OVERFLOW);continue;}
  let base=origin+vec3f(c)*h;let mh=h*0.25;let a=clamp(vec3i(floor((box[0]-eps-base)/mh)),vec3i(0),vec3i(3));let b=clamp(vec3i(floor((box[1]+eps-base)/mh)),vec3i(0),vec3i(3));
  var lo=0u;var hi=0u;for(var z=a.z;z<=b.z;z++){for(var y=a.y;y<=b.y;y++){for(var x=a.x;x<=b.x;x++){let bit=u32(x+4*y+16*z);if bit<32u{lo|=1u<<bit;}else{hi|=1u<<(bit-32u);}}}}
  atomicOr(&microRecords[index*4u+2u],lo);atomicOr(&microRecords[index*4u+3u],hi);`:`hd_mark_coarse(c);`}
  if total-at<=64u{break;}
 }
}
`;}

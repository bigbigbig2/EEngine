import { OEGPACK_V4_GROUP_HEADER_BYTES } from "../../assets/GeometryAbiV4.js";
import { GEOMETRY_LAYOUT_V5 } from "../../assets/GeometryLayoutV5.generated.js";
import { GPU_INSTANCE_FLAGS as F, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../../gpu/GeometryQueryInstanceAbi.js";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "../geometry_source_decode_v5.js";
import { residentGeometryBanks } from "../resident_geometry.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { HDDA_SPARSE_GEOMETRY_WGSL } from "./hdda_sparse_geometry.js";

/** Actual occupied source faces, not rays fired into a voxel. Work lanes use
 * the existing 8-header + 7*capacity u32 layout and the source target remains
 * coarseSlot*6+face. Unavailable candidates never become black/sky radiance. */
export function hddaSourceRequestWgsl(retained:boolean):string{return /* wgsl */`
${GI_SCENE_RAY_WGSL}${HDDA_SPARSE_GEOMETRY_WGSL}
@group(0) @binding(0) var<uniform> p:vec4u; // cursor,inspect,capacity,reserved
@group(0) @binding(1) var<storage,read> faceMask:array<u32>;
@group(0) @binding(2) var<storage,read> candidates:array<u32>;
@group(0) @binding(3) var<storage,read_write> work:array<atomic<u32>>;
@group(0) @binding(4) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(5) var<uniform> domain:HddaDomain;
${retained?"@group(0) @binding(6) var<storage,read> sourceValid:array<u32>;":""}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let count=min(domain.control.y,min(arrayLength(&faceMask),arrayLength(&candidates)/6u));
 let total=count*6u;let capacity=min(p.z,min(arrayLength(&rays),(arrayLength(&work)-8u)/7u));
 let inspect=min(min(p.y,capacity),total);
 if id.x==0u{atomicStore(&work[1],total-inspect);atomicStore(&work[2],total);atomicStore(&work[3],inspect);}
 if id.x>=inspect{return;}
 let address=(p.x%total+id.x)%total;let face=address%6u;
 if (faceMask[address/6u]&(1u<<face))==0u{return;}
 ${retained?"if address<arrayLength(&sourceValid)&&sourceValid[address]!=0u{return;}":""}
 let candidate=candidates[address];if candidate==0xffffffffu{atomicAdd(&work[4],1u);return;}
 let lane=atomicAdd(&work[0],1u);
 atomicStore(&work[8u+lane],address);
 // Private pre-hit marker only; the actual source hit kernel replaces all
 // fields and does not send this marker through any geometry traversal.
 rays[lane]=GiSceneRay(vec4f(0.0,0.0,0.0,1.0),vec4f(0.0,0.0,0.0,-1.0),vec4u(0u,0u,0u,candidate));
}
`;}
export const HDDA_SOURCE_REQUEST_WGSL=hddaSourceRequestWgsl(false);

/** Original source triangle reconstruction. Same product/directory/row/
 * primitive publication as opticalPrimaryRasterHitWgsl, but actual clipped
 * world-cell surface integral point instead of camera pixel reconstruction.
 * No traversal, pseudo ray hit, sampled camera HDR or arbitrary centre point. */
export function hddaSourceHitWgsl(bankCount:number):string{return /* wgsl */`
${residentGeometryBanks(0,0,bankCount)}
${GPU_INSTANCE_RECORD_WGSL}${GEOMETRY_QUERY_INSTANCE_WGSL}
${GI_SCENE_RAY_WGSL}${HDDA_SPARSE_GEOMETRY_WGSL}
@group(0) @binding(4) var<storage,read> dirs:array<u32>;
@group(0) @binding(5) var<storage,read> transforms:array<GeometryQueryInstance>;
@group(0) @binding(6) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(7) var<storage,read> tasks:array<u32>;
@group(0) @binding(8) var<storage,read> coarseCells:array<vec4u>;
@group(0) @binding(9) var<storage,read> work:array<u32>;
@group(0) @binding(10) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(11) var<storage,read_write> hits:array<GiSceneHit>;
@group(0) @binding(12) var<uniform> span:vec4u; // first,n,count word,reserved
@group(0) @binding(13) var<storage,read> args:array<u32>;
@group(0) @binding(14) var<uniform> domain:HddaDomain;
const FORMAT_ADDRESS:u32=0x80000000u;
var<private> gBank:u32;var<private> gFormat:u32;
fn geometry_v5_word(word:u32)->u32{
 if word>=FORMAT_ADDRESS>>2u{return dirs[gFormat+word-(FORMAT_ADDRESS>>2u)];}
 return resident_bank_word(gBank,word);
}
${GEOMETRY_SOURCE_DECODE_V5_WGSL}
fn source_affine(m:array<f32,12>,a:vec3f)->vec3f{
 return vec3f(m[0],m[1],m[2])*a.x+vec3f(m[4],m[5],m[6])*a.y+vec3f(m[8],m[9],m[10])*a.z+vec3f(m[3],m[7],m[11]);
}
fn source_point(v:array<vec3f,3>,bary:vec3f)->vec3f{return v[0]*bary.x+v[1]*bary.y+v[2]*bary.z;}
// A triangle clipped by six box planes has at most 9 vertices. Barycentric
// edge interpolation preserves true source UV/material coordinates. Area
// centroid of the retained convex polygon is inside the original triangle.
struct SourcePolygon {bary:array<vec3f,12>,count:u32}
fn source_clip_plane(poly:SourcePolygon,v:array<vec3f,3>,axis:u32,plane:f32,signPlane:f32)->SourcePolygon{
 var out:SourcePolygon;
 if poly.count==0u{return out;}
 var previous=poly.bary[poly.count-1u];
 var prevDistance=(source_point(v,previous)[axis]-plane)*signPlane;
 for(var i=0u;i<poly.count;i++){
  let current=poly.bary[i];let distance=(source_point(v,current)[axis]-plane)*signPlane;
  let prevInside=prevDistance>=0.0;let inside=distance>=0.0;
  if prevInside!=inside&&prevDistance!=0.0&&distance!=0.0{
   if out.count>=12u{return SourcePolygon(out.bary,0u);}
   let denominator=prevDistance-distance;
   if !(abs(denominator)>0.0){return SourcePolygon(out.bary,0u);}
   let t=clamp(prevDistance/denominator,0.0,1.0);
   out.bary[out.count]=mix(previous,current,t);out.count++;
  }
  if inside{
   if out.count>=12u{return SourcePolygon(out.bary,0u);}
   out.bary[out.count]=current;out.count++;
  }
  previous=current;prevDistance=distance;
 }
 return out;
}
fn source_centroid(v:array<vec3f,3>)->vec4f{
 var poly:SourcePolygon;poly.count=3u;
 poly.bary[0]=vec3f(1,0,0);poly.bary[1]=vec3f(0,1,0);poly.bary[2]=vec3f(0,0,1);
 for(var axis=0u;axis<3u;axis++){
  poly=source_clip_plane(poly,v,axis,0.0,1.0);
  poly=source_clip_plane(poly,v,axis,1.0,-1.0);
 }
 if poly.count<3u{return vec4f(0.0);}
 let root=source_point(v,poly.bary[0]);var area=0.0;var sum=vec3f(0.0);
 for(var i=1u;i+1u<poly.count;i++){
  let a=source_point(v,poly.bary[i]);let b=source_point(v,poly.bary[i+1u]);
  let triangleArea=length(cross(a-root,b-root));
  if !(triangleArea>=0.0&&triangleArea<1e30){return vec4f(0.0);}
  area+=triangleArea;sum+=(poly.bary[0]+poly.bary[i]+poly.bary[i+1u])*(triangleArea/3.0);
 }
 if !(area>0.0&&area<1e30){return vec4f(0.0);}
 let bary=sum/area;let mass=bary.x+bary.y+bary.z;
 if !(mass>0.0)||any(bary<vec3f(0.0))||!hdda_finite(bary){return vec4f(0.0);}
 return vec4f(bary/mass,area);
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=span.y||lane>=arrayLength(&hits)||lane>=arrayLength(&rays){return;}
 var out:GiSceneHit;
 if span.z>=arrayLength(&args)||lane>=args[span.z]{hits[lane]=out;return;}
 let candidate=rays[lane].rules.w;
 let address=work[8u+span.x+lane];let slot=address/6u;let face=address%6u;
 out.identity.x=2u;hits[lane]=out;
 rays[lane]=GiSceneRay(vec4f(0.0,0.0,0.0,1.0),vec4f(0.0,0.0,0.0,-1.0),vec4u(0u));
 if candidate==0xffffffffu||slot>=arrayLength(&coarseCells){return;}
 let cell=coarseCells[slot].xyz;
 if any(cell>=domain.regionDimensions.xyz*8u)||!(domain.originCell.w>0.0){return;}
 let taskIndex=candidate>>7u;let primitive=candidate&127u;
 let at=1u+taskIndex*4u;
 if taskIndex>=tasks[0]||at>=arrayLength(&tasks)||4u>arrayLength(&tasks)-at{return;}
 let ord=tasks[at];let dir=tasks[at+1u];let row=tasks[at+2u];let count=tasks[at+3u];
 if dir>=arrayLength(&dirs)||8u>arrayLength(&dirs)-dir||row>=dirs[dir+2u]||row>0x1ffffffu||primitive>=count||ord>=arrayLength(&instances)||ord>=arrayLength(&transforms){return;}
 if dirs[dir]!=0x31445147u{return;}
 let r=dir+8u+row*28u;
 if r<dir||r>=arrayLength(&dirs)||28u>arrayLength(&dirs)-r{return;}
 let inst=instances[ord];let tr=transforms[ord];
 if (inst.flags&${(F.Active|F.VirtualGeometry)>>>0}u)!=${(F.Active|F.VirtualGeometry)>>>0}u||
    (inst.flags&${(F.Transparent|F.GeometryPending|F.WindAnimated|F.AlphaTested|F.AuthoredSourceHeight|F.HasImpostor|F.ImpostorProxyFollower|F.ForceImpostor)>>>0}u)!=0u||
    (tr.shardGenerationMaskFlags[3]&0x80000000u)!=0u||tr.shardGenerationMaskFlags[2]==0u||
    dirs[dir+4u]!=bitcast<u32>(inst.bounds_min.w)||dirs[r+23u]!=dirs[dir+4u]||dirs[r+6u]!=5u||primitive>=dirs[r+3u]{return;}
 gBank=dirs[r+20u];gFormat=r+24u;if gBank>=${bankCount}u{return;}
 let base=dirs[r+21u];let payload=dirs[r+22u];let mo=${OEGPACK_V4_GROUP_HEADER_BYTES}u+dirs[r+2u]*${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u;
 if mo+${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u>payload{return;}
 let meshlet=geometry_v5_meshlet_header(base+mo);let format=geometry_v5_format(FORMAT_ADDRESS);
 if primitive>=meshlet.triangle_count{return;}
 let tri=resident_bank_word(gBank,((base+meshlet.triangle_byte_offset)>>2u)+primitive);
 let raw=vec3u(tri&255u,(tri>>8u)&255u,(tri>>16u)&255u);let rot=(tri>>24u)&3u;
 let ids=select(select(raw,raw.zxy,rot==1u),raw.yzx,rot==2u);
 if any(ids>=vec3u(meshlet.vertex_count)){return;}
 let remap=dirs[r+18u];if remap>=arrayLength(&dirs)-dir||primitive>=arrayLength(&dirs)-dir-remap{return;}
 let original=dirs[dir+remap+primitive];if original==0xffffffffu{return;}
 let vertex=base+meshlet.vertex_byte_offset;
 let lo=domain.originCell.xyz+vec3f(cell)*domain.originCell.w;
 var world:array<vec3f,3>;var normalized:array<vec3f,3>;
 for(var k=0u;k<3u;k++){
  world[k]=source_affine(tr.objectToWorld,frame_vertex_position_v5(vertex,meshlet,format,ids[k]));
  if !hdda_finite(world[k]){return;}
  normalized[k]=(world[k]-lo)/domain.originCell.w;
  if !hdda_finite(normalized[k]){return;}
 }
 let wo=hdda_face_normal(face);
 let winding=cross(world[1]-world[0],world[2]-world[0]);let ng2=dot(winding,winding);
 if !(ng2>0.0&&ng2<1e30){return;}
 let side=dot(winding,wo);let authored=side*select(1.0,-1.0,(inst.flags&${F.MirrorHandedness}u)!=0u);
 if side==0.0||((inst.flags&${F.DoubleSided}u)==0u&&authored<=0.0){return;}
 let center=source_centroid(normalized);if center.w<=0.0{return;}
 let bary=center.xyz;let point=source_point(world,bary);
 if !hdda_finite(point){return;}
 // The real point is already known; the ordinary post-hit attribute shader
 // reads the original row/local triangle and barycentrics, with actual wo.
 // t=0, finite source event, equivalent projected disk of the real clipped
 // source area. Native material footprints reuse the existing fixed world
 // footprint path; high-frequency primary/precise rays remain untouched.
 let area=0.5*center.w*domain.originCell.w*domain.originCell.w;
 let radius=sqrt(max(1e-10,area*abs(side)*inverseSqrt(ng2)*0.3183098861837907));
 rays[lane]=GiSceneRay(vec4f(point,0.0),vec4f(-wo,0.0),vec4u(0u,0x80000009u,bitcast<u32>(radius),0u));
 out.identity=vec4u(1u,ord,inst.material_handle,inst.flags);
 out.geometry=vec4u(inst.product_table_slot,bitcast<u32>(inst.bounds_min.w),original,dirs[r+15u]);
 out.surface=vec4f(0.0,bary.yz,f32(side>0.0));
 out.uvUnknown=vec4f(0.0,0.0,0.0,bitcast<f32>((row<<7u)|primitive));
 out.work=vec4u(inst.geometry_record_index,0u,dir,0u);
 hits[lane]=out;
}
`;}

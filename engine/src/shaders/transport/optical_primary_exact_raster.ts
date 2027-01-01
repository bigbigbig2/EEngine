import { OEGPACK_V4_GROUP_HEADER_BYTES } from "../../assets/GeometryAbiV4.js";
import { GEOMETRY_LAYOUT_V5 } from "../../assets/GeometryLayoutV5.generated.js";
import { GPU_INSTANCE_FLAGS as F, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../../gpu/GeometryQueryInstanceAbi.js";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "../geometry_source_decode_v5.js";
import { residentGeometryBanks } from "../resident_geometry.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { GI_WATERTIGHT_WGSL } from "../gi/gi_watertight.js";
import { WINNER_INTERPOLATION_WGSL } from "../winner_interpolation.js";

function opticalSourceGeometryWgsl(bankCount:number):string{return /* wgsl */`
${residentGeometryBanks(0,0,bankCount)}
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
@group(0) @binding(4) var<storage,read> dirs:array<u32>;
@group(0) @binding(5) var<storage,read> transforms:array<GeometryQueryInstance>;
@group(0) @binding(6) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(7) var<storage,read> tasks:array<vec4u>;
struct Params {clipFromWorld:mat4x4f,dimensions:vec4u,nearMin:vec4f,nearMax:vec4f}
const FORMAT_ADDRESS:u32=0x80000000u;
var<private> gBank:u32;var<private> gFormat:u32;
fn geometry_v5_word(word:u32)->u32{
 if word>=FORMAT_ADDRESS>>2u{return dirs[gFormat+word-(FORMAT_ADDRESS>>2u)];}
 return resident_bank_word(gBank,word);
}
${GEOMETRY_SOURCE_DECODE_V5_WGSL}
fn op_finite(v:vec3f)->bool{return all(abs(v)<=vec3f(3.402823466e38));}
fn op_affine(m:array<f32,12>,a:vec3f)->vec3f{
 return vec3f(m[0],m[1],m[2])*a.x+vec3f(m[4],m[5],m[6])*a.y+vec3f(m[8],m[9],m[10])*a.z+vec3f(m[3],m[7],m[11]);
}
fn op_vector(m:array<f32,12>,a:vec3f)->vec3f{
 return vec3f(m[0],m[1],m[2])*a.x+vec3f(m[4],m[5],m[6])*a.y+vec3f(m[8],m[9],m[10])*a.z;
}
struct OpticalSourceTriangle {status:u32,task:vec4u,record:u32,original:u32,points:array<vec3f,3>}
fn op_source_triangle(i:u32)->OpticalSourceTriangle{
 var result:OpticalSourceTriangle;
 if i>=arrayLength(&tasks){return result;}
 let task=tasks[i];let ord=task.x;let dir=task.y;
 if dir>=arrayLength(&dirs)||8u>arrayLength(&dirs)-dir||task.z>=dirs[dir+2u]||task.z>0x1ffffffu||
    ord>=arrayLength(&instances)||ord>=arrayLength(&transforms){return result;}
 let r=dir+8u+task.z*28u;
 if r<dir||r>=arrayLength(&dirs)||28u>arrayLength(&dirs)-r{return result;}
 let inst=instances[ord];let tr=transforms[ord];
 if (inst.flags&${F.Active}u)==0u{result.status=2u;return result;}
 if (inst.flags&${(F.Transparent|F.VirtualGeometry)>>>0}u)!=${(F.Transparent|F.VirtualGeometry)>>>0}u||
    (inst.flags&${(F.GeometryPending|F.WindAnimated|F.AlphaTested|F.AuthoredSourceHeight|F.HasImpostor|F.ImpostorProxyFollower|F.ForceImpostor)>>>0}u)!=0u||
    (tr.shardGenerationMaskFlags[3]&0x80000000u)!=0u||
    dirs[dir+4u]!=bitcast<u32>(inst.bounds_min.w)||dirs[r+23u]!=dirs[dir+4u]||
    dirs[r+6u]!=5u||task.w>=dirs[r+3u]||task.w>=128u{return result;}
 gBank=dirs[r+20u];gFormat=r+24u;if gBank>=${bankCount}u{return result;}
 let base=dirs[r+21u];let payload=dirs[r+22u];let mo=${OEGPACK_V4_GROUP_HEADER_BYTES}u+dirs[r+2u]*${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u;
 if mo+${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u>payload{return result;}
 let meshlet=geometry_v5_meshlet_header(base+mo);let format=geometry_v5_format(FORMAT_ADDRESS);
 if task.w>=meshlet.triangle_count{return result;}
 let tri=resident_bank_word(gBank,((base+meshlet.triangle_byte_offset)>>2u)+task.w);
 let raw=vec3u(tri&255u,(tri>>8u)&255u,(tri>>16u)&255u);
 let rot=(tri>>24u)&3u;
 let ids=select(select(raw,raw.zxy,rot==1u),raw.yzx,rot==2u);
 if any(ids>=vec3u(meshlet.vertex_count)){return result;}
 let remap=dirs[r+18u];if remap>=arrayLength(&dirs)-dir||task.w>=arrayLength(&dirs)-dir-remap{return result;}
 let original=dirs[dir+remap+task.w];if original==0xffffffffu{return result;}
 let vertex=base+meshlet.vertex_byte_offset;
 for(var k=0u;k<3u;k++){
  result.points[k]=frame_vertex_position_v5(vertex,meshlet,format,ids[k]);
  if !op_finite(result.points[k]){return result;}
 }
 result.task=task;result.record=r;result.original=original;result.status=1u;
 return result;
}
`;}
/** Actual current original triangle hardware visibility, no projected boxes.
 * A runtime-invalid retained source covers the whole viewport at depth 1 with
 * an explicit unknown ID: it cannot silently erase unknown physical work. */
export function opticalPrimaryVisibleRasterWgsl(bankCount:number):string{return /* wgsl */`
${opticalSourceGeometryWgsl(bankCount)}
@group(0) @binding(8) var<uniform> p:Params;
struct OpticalVertex {@builtin(position) clip:vec4f,@location(0) @interpolate(flat) winner:u32}
fn op_pending_vertex(v:u32)->OpticalVertex {
 let xy=array<vec2f,3>(vec2f(-1.0,-1.0),vec2f(3.0,-1.0),vec2f(-1.0,3.0));
 return OpticalVertex(vec4f(xy[v],1.0,1.0),0xffffffffu);
}
@vertex fn main(@builtin(vertex_index) v:u32,@builtin(instance_index) i:u32)->OpticalVertex {
 let tri=op_source_triangle(i);
 if tri.status==2u{return OpticalVertex(vec4f(2.0,2.0,0.0,1.0),0u);}
 if tri.status!=1u{return op_pending_vertex(v);}
 let tr=transforms[tri.task.x];
 // All vertices validate the same three points. An invalid point cannot
 // produce a partly rasterized false triangle.
 var clips:array<vec4f,3>;
 for(var k=0u;k<3u;k++){
  let world=op_affine(tr.objectToWorld,tri.points[k]);let clip=p.clipFromWorld*vec4f(world,1.0);
  if !op_finite(world)||!op_finite(clip.xyz)||!(abs(clip.w)<=3.402823466e38){return op_pending_vertex(v);}
  clips[k]=clip;
 }
 return OpticalVertex(clips[v],i+1u);
}
@fragment fn fragment_main(v:OpticalVertex)->@location(0) u32{return v.winner;}
`;}

/** Raster is the main-camera surface owner, not arbitrary ray visibility.
 * The true selected original triangle is resolved with the canonical local
 * watertight kernel; only a real current sample may instead use the renderer's
 * homogeneous interpolation at its recorded pixel. Unsupported reconstruction
 * remains Unknown rather than substituting a fictitious physical hit. */
export function opticalPrimaryRasterHitWgsl(bankCount:number):string{return /* wgsl */`
${opticalSourceGeometryWgsl(bankCount)}
${GI_SCENE_RAY_WGSL}
fn gi_leaf_finite(a:f32)->bool{return abs(a)<=3.402823466e38;}
${GI_WATERTIGHT_WGSL}
${WINNER_INTERPOLATION_WGSL}
@group(0) @binding(8) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(9) var<storage,read_write> hits:array<GiSceneHit>;
@group(0) @binding(10) var<uniform> span:vec4u;
@group(0) @binding(11) var<storage,read> args:array<u32>;
@group(0) @binding(12) var<uniform> p:Params;
fn op_edge_pixel_distance(a:vec4f,b:vec4f,pixel:vec2f,dims:vec2f)->f32{
 if !(a.w>0.0&&b.w>0.0){return 3.402823466e38;}
 let pa=(a.xy/a.w*vec2f(0.5,-0.5)+0.5)*dims;
 let pb=(b.xy/b.w*vec2f(0.5,-0.5)+0.5)*dims;
 let d=pb-pa;let ds=dot(d,d);
 if !all(abs(pa)<vec2f(1e30))||!all(abs(pb)<vec2f(1e30))||!gi_leaf_finite(ds){return 3.402823466e38;}
 return length(pixel-(pa+d*clamp(dot(pixel-pa,d)/max(ds,1e-20),0.0,1.0)));
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;
 if lane>=span.x||lane>=arrayLength(&hits){return;}
 if span.y>=arrayLength(&args)||lane>=args[span.y]||lane>=arrayLength(&rays){hits[lane].identity=vec4u(0u);return;}
 var ray=rays[lane];let candidate=ray.rules.w;let pixelKey=ray.rules.x;
 if candidate==0u{return;}
 // The owner had withheld this lane from the expensive ordinary closest pass.
 // Undo the private root marker before any post-hit physical consumer.
 ray.originNear.w=0.0;ray.rules.w=0u;ray.rules.x=0u;rays[lane]=ray;
 var out:GiSceneHit;out.identity.x=2u;hits[lane]=out;
 let tri=op_source_triangle(candidate-1u);if tri.status!=1u{return;}
 let dims=p.dimensions.xy;if any(dims==vec2u(0u))||pixelKey==0u{return;}
 let pixelIndex=pixelKey-1u;let pix=vec2u(pixelIndex%dims.x,pixelIndex/dims.x);
 if pix.y>=dims.y||!op_finite(ray.originNear.xyz)||!op_finite(ray.directionFar.xyz)||
    !(ray.directionFar.w>0.0&&gi_leaf_finite(ray.directionFar.w))||
    !(abs(dot(ray.directionFar.xyz,ray.directionFar.xyz)-1.0)<1e-4){return;}
 let ord=tri.task.x;let tr=transforms[ord];let inst=instances[ord];
 let localOrigin=op_affine(tr.worldToObject,ray.originNear.xyz);
 let localDir=op_vector(tr.worldToObject,ray.directionFar.xyz);
 let det=dot(inst.current_affine_0.xyz,cross(inst.current_affine_1.xyz,inst.current_affine_2.xyz));
 if !op_finite(localOrigin)||!op_finite(localDir)||all(localDir==vec3f(0.0))||!gi_leaf_finite(det)||det==0.0{return;}
 let setup=gi_watertight_setup(localOrigin,localDir);
 if !op_finite(setup.shearX)||!op_finite(setup.shearY)||!op_finite(setup.shearZ){return;}
 let h=gi_watertight_intersect(tri.points[0],tri.points[1],tri.points[2],setup,0.0,ray.directionFar.w);
 var bary=h.barycentrics;var t=h.t;var front=h.front!=(det<0.0);
 if !h.accepted||h.unknown{
  // Ordinary native hardware visibility also evaluates the true winner at
  // pixel centre with homogeneous weights. Raster edge rounding need not
  // satisfy exact point-ray signs. Permit only a discrepancy within the
  // actual pixel box's half diagonal; no arbitrary expanded surface support.
  var world:array<vec3f,3>;var clip:array<vec4f,3>;
  for(var k=0u;k<3u;k++){
   world[k]=op_affine(tr.objectToWorld,tri.points[k]);clip[k]=p.clipFromWorld*vec4f(world[k],1.0);
   if !op_finite(world[k])||!op_finite(clip[k].xyz)||!gi_leaf_finite(clip[k].w){return;}
  }
  let centre=vec2f(pix)+0.5;
  let interp=winner_interpolate(winner_build_coefficients(clip[0],clip[1],clip[2]),centre,vec2f(dims));
  if (interp.flags&WINNER_VALUE_VALID)==0u{return;}
  for(var k=0u;k<3u;k++){
   if interp.weights[k]<0.0&&op_edge_pixel_distance(clip[(k+1u)%3u],clip[(k+2u)%3u],centre,vec2f(dims))>sqrt(0.5){return;}
  }
  let point=world[0]*interp.weights.x+world[1]*interp.weights.y+world[2]*interp.weights.z;
  let projected=p.clipFromWorld*vec4f(point,1.0);
  t=dot(point-ray.originNear.xyz,ray.directionFar.xyz);
  if !op_finite(point)||!op_finite(projected.xyz)||!(projected.w>0.0&&gi_leaf_finite(projected.w))||
     !(t>=0.0&&t<=ray.directionFar.w){return;}
  let ndc=projected.xyz/projected.w;
  if !(ndc.z>=0.0&&ndc.z<=1.0){return;}
  let projectedPixel=(ndc.xy*vec2f(0.5,-0.5)+0.5)*vec2f(dims);
  // The reconstructed point has to correspond to this very camera sample.
  if any(abs(projectedPixel-centre)>vec2f(0.5)){return;}
  let ng=cross(world[1]-world[0],world[2]-world[0]);let nd=dot(ng,ray.directionFar.xyz);
  if !op_finite(ng)||!gi_leaf_finite(nd)||nd==0.0{return;}
  front=nd<0.0;bary=interp.weights.yz;
 }
 out.identity=vec4u(1u,ord,inst.material_handle,inst.flags);
 out.geometry=vec4u(inst.product_table_slot,bitcast<u32>(inst.bounds_min.w),tri.original,dirs[tri.record+15u]);
 out.surface=vec4f(t,bary,f32(front));
 out.uvUnknown=vec4f(0.0,0.0,0.0,bitcast<f32>((tri.task.z<<7u)|tri.task.w));
 out.work=vec4u(inst.geometry_record_index,0u,tri.task.y,0u);
 hits[lane]=out;
}
`;}

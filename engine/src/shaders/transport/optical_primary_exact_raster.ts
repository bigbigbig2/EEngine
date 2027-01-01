import { OEGPACK_V4_GROUP_HEADER_BYTES } from "../../assets/GeometryAbiV4.js";
import { GEOMETRY_LAYOUT_V5 } from "../../assets/GeometryLayoutV5.generated.js";
import { GPU_INSTANCE_FLAGS as F, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../../gpu/GeometryQueryInstanceAbi.js";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "../geometry_source_decode_v5.js";
import { residentGeometryBanks } from "../resident_geometry.js";

/** Same tile depth target and conservative expansion as optical_primary_bounds.
 * Every task is an original retained triangle. Its projected rectangle only
 * restricts expensive camera-ray demand: it is never itself an optical hit. */
export function opticalPrimaryExactRasterWgsl(bankCount:number):string{return /* wgsl */`
${residentGeometryBanks(0,0,bankCount)}
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
@group(0) @binding(4) var<storage,read> dirs:array<u32>;
@group(0) @binding(5) var<storage,read> transforms:array<GeometryQueryInstance>;
@group(0) @binding(6) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(7) var<storage,read> tasks:array<vec4u>;
struct Params {clipFromWorld:mat4x4f,dimensions:vec4u,nearMin:vec4f,nearMax:vec4f}
@group(0) @binding(8) var<uniform> p:Params;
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
fn op_rect(v:u32,low:vec2f,high:vec2f,z:f32)->vec4f{
 let uv=array<vec2f,6>(vec2f(0,0),vec2f(1,0),vec2f(0,1),vec2f(0,1),vec2f(1,0),vec2f(1,1));
 return vec4f(mix(low,high,uv[v]),z,1.0);
}
fn op_unknown(v:u32)->vec4f{return op_rect(v,vec2f(-1.0),vec2f(1.0),1.0);}
fn op_empty()->vec4f{return vec4f(2.0,2.0,0.0,1.0);}
@vertex fn main(@builtin(vertex_index) v:u32,@builtin(instance_index) i:u32)->@builtin(position) vec4f{
 if i>=arrayLength(&tasks){return op_unknown(v);}
 let task=tasks[i];let ord=task.x;let r=task.y+8u+task.z*28u;
 if r+27u>=arrayLength(&dirs)||ord>=arrayLength(&instances)||ord>=arrayLength(&transforms){return op_unknown(v);}
 let inst=instances[ord];let tr=transforms[ord];
 if (inst.flags&${F.Active}u)==0u{return op_empty();}
 if (inst.flags&${(F.Transparent|F.VirtualGeometry)>>>0}u)!=${(F.Transparent|F.VirtualGeometry)>>>0}u||
    (inst.flags&${(F.GeometryPending|F.WindAnimated|F.AlphaTested|F.AuthoredSourceHeight|F.HasImpostor|F.ImpostorProxyFollower|F.ForceImpostor)>>>0}u)!=0u||
    (tr.shardGenerationMaskFlags[3]&0x80000000u)!=0u{return op_unknown(v);}
 gBank=dirs[r+20u];gFormat=r+24u;if gBank>=${bankCount}u{return op_unknown(v);}
 let base=dirs[r+21u];let payload=dirs[r+22u];let mo=${OEGPACK_V4_GROUP_HEADER_BYTES}u+dirs[r+2u]*${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u;
 if mo+${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u>payload{return op_unknown(v);}
 let meshlet=geometry_v5_meshlet_header(base+mo);let format=geometry_v5_format(FORMAT_ADDRESS);
 if task.w>=meshlet.triangle_count{return op_unknown(v);}
 let tri=resident_bank_word(gBank,((base+meshlet.triangle_byte_offset)>>2u)+task.w);
 let ids=vec3u(tri&255u,(tri>>8u)&255u,(tri>>16u)&255u);
 if any(ids>=vec3u(meshlet.vertex_count)){return op_unknown(v);}
 let vertex=base+meshlet.vertex_byte_offset;
 var lo=vec2f(3.402823466e38);var hi=vec2f(-3.402823466e38);
 var nearest=-3.402823466e38;var minW=3.402823466e38;var maxW=-3.402823466e38;
 for(var k=0u;k<3u;k++){
  let world=op_affine(tr.objectToWorld,frame_vertex_position_v5(vertex,meshlet,format,ids[k]));
  if !op_finite(world){return op_unknown(v);}
  let clip=p.clipFromWorld*vec4f(world,1.0);
  if !(abs(clip.w)<=3.402823466e38)||!op_finite(clip.xyz){return op_unknown(v);}
  minW=min(minW,clip.w);maxW=max(maxW,clip.w);
  if clip.w<=1e-6{continue;}
  let ndc=clip.xyz/clip.w;if !op_finite(ndc){return op_unknown(v);}
  lo=min(lo,ndc.xy);hi=max(hi,ndc.xy);nearest=max(nearest,ndc.z);
 }
 if maxW<=0.0{return op_empty();}
 if minW<=1e-6{return op_unknown(v);}
 if nearest<0.0{return op_empty();}
 let dims=vec2f(p.dimensions.xy);let tiles=vec2f((p.dimensions.xy+vec2u(7u))/8u);
 if any(tiles<=vec2f(0.0)){return op_unknown(v);}
 let px0=(vec2f(lo.x,-hi.y)*0.5+0.5)*dims;
 let px1=(vec2f(hi.x,-lo.y)*0.5+0.5)*dims;
 let tileLo=clamp(floor(px0/8.0)-vec2f(1.0),vec2f(0.0),tiles);
 let tileHi=clamp(ceil(px1/8.0)+vec2f(1.0),vec2f(0.0),tiles);
 if any(tileLo>=tileHi){return op_empty();}
 return op_rect(v,vec2f(2.0*tileLo.x/tiles.x-1.0,1.0-2.0*tileHi.y/tiles.y),
   vec2f(2.0*tileHi.x/tiles.x-1.0,1.0-2.0*tileLo.y/tiles.y),
   clamp(nearest+3.814697265625e-6,1.17549435e-38,1.0));
}
`;}

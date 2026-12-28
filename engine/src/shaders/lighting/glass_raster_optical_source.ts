import {OEGPACK_V4_GROUP_HEADER_BYTES} from "../../assets/GeometryAbiV4.js";
import {GEOMETRY_LAYOUT_V5} from "../../assets/GeometryLayoutV5.generated.js";
import {GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES,GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES} from "../../gpu/GeometryQueryDirectory.js";
import {GPU_INSTANCE_FLAGS,GPU_INSTANCE_RECORD_WGSL} from "../../gpu/GpuInstanceAbi.js";
import {RESIDENT_CLUSTER_WGSL} from "../../gpu/ResidentClusterAbi.js";
import {VIEW_GEOMETRY_WGSL} from "../../gpu/ViewGeometryAbi.js";
import {residentGeometryBanks} from "../resident_geometry.js";
import {GEOMETRY_SOURCE_DECODE_V5_WGSL} from "../geometry_source_decode_v5.js";
import {AUTHORED_SPECULAR_NORMAL_WGSL} from "../authored_height_bump.js";
import {GI_SCENE_RAY_WGSL,giCompactFactArenaWgsl} from "../gi/gi_scene_query.js";
import {GI_SECONDARY_MATERIAL_WGSL,giCompactMaterialArenaWgsl} from "../gi/gi_secondary_material.js";

export const GLASS_RASTER_OPTICAL_PROVENANCE=0x20000000;
export const GLASS_RASTER_OPTICAL_ROW_BYTES=32;
export const GLASS_RASTER_ROUTE_HEADER_BYTES=16;
/** Current camera raster winner supplies a *local* boundary/material fact.
 * No assertion of complete world nearest; the eventual optical result must
 * carry provisional status and an independent reference/repair path. */
export function glassRasterOpticalSourceWgsl(bankCount:number):string{
 if(!Number.isInteger(bankCount)||bankCount<1||bankCount>4)throw new RangeError("Glass raster source requires actual resident bank count");
 return /* wgsl */`
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${RESIDENT_CLUSTER_WGSL}
${VIEW_GEOMETRY_WGSL}
${AUTHORED_SPECULAR_NORMAL_WGSL}
${residentGeometryBanks(0,0,bankCount)}
@group(0) @binding(4) var<storage,read> directory:array<u32>;
@group(0) @binding(5) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(6) var<storage,read> ordinals:array<u32>;
@group(0) @binding(7) var<storage,read> descriptors:array<u32>;
@group(0) @binding(8) var<storage,read> spawnRows:array<vec4u>;
@group(0) @binding(9) var<storage,read> optics:array<vec4f>;
@group(0) @binding(10) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(11) var<storage,read_write> hits:array<u32>;
@group(0) @binding(12) var<storage,read_write> exact:array<u32>;
@group(0) @binding(13) var<storage,read_write> extensionCounter:array<atomic<u32>>;
@group(0) @binding(14) var<storage,read_write> rasterRoute:array<atomic<u32>>;
@group(0) @binding(15) var<storage,read> receiverPixels:array<u32>;
struct GlassSourceFrame {invVP:mat4x4f,vp:mat4x4f,camera:vec4f,dims:vec4u,batch:vec4u,prevVP:mat4x4f}
@group(0) @binding(16) var<uniform> cfg:GlassSourceFrame;
@group(0) @binding(17) var<uniform> args:vec4u;
@group(0) @binding(18) var gbuf:texture_2d<u32>;
@group(0) @binding(19) var depth:texture_depth_2d;
@group(0) @binding(20) var closure:texture_2d<u32>;
${giCompactFactArenaWgsl("hits",true)}
${giCompactMaterialArenaWgsl("exact",true)}
var<private> leafBank:u32;
var<private> formatAt:u32;
fn geometry_v5_word(word:u32)->u32{
 let sentinel=0x20000000u;
 if word>=sentinel{return directory[formatAt+word-sentinel];}
 return resident_bank_word(leafBank,word);
}
${GEOMETRY_SOURCE_DECODE_V5_WGSL}
fn raster_less(a:vec3u,b:vec3u)->bool{return a.x<b.x||(a.x==b.x&&(a.y<b.y||(a.y==b.y&&a.z<b.z)));}
fn raster_oct(word:u32)->vec3f{
 let p=unpack2x16snorm(word);var n=vec3f(p,1.0-abs(p.x)-abs(p.y));
 if n.z<0.0{n=vec3f((1.0-abs(n.yx))*select(vec2f(-1),vec2f(1),n.xy>=vec2f(0)),n.z);}
 return normalize(n);
}
fn raster_optical_lane(i:u32)->bool{
 let cap=gi_compact_hit_capacity();
 if i>=cap||i>=gi_compact_material_capacity()||i>=arrayLength(&rays)||cfg.batch.x+i>=arrayLength(&receiverPixels){return false;}
 let pixelKey=receiverPixels[cfg.batch.x+i];let pixel=vec2u(pixelKey&65535u,pixelKey>>16u);
 if any(pixel>=cfg.dims.xy){return false;}
 let z=textureLoad(depth,vec2i(pixel),0);let g=textureLoad(gbuf,vec2i(pixel),0);let c=textureLoad(closure,vec2i(pixel),0);
 if !(z>0.0&&z<=1.0)||(c.w&0x80000000u)==0u||arrayLength(&descriptors)<4u{return false;}
 let color=bitcast<vec3f>(c.xyz);let rough=bitcast<f32>(c.w&0x7fffffffu);
 if !all(color>=vec3f(0))||!all(color<=vec3f(3.402823466e38))||!(rough>=0.0&&rough<=1.0){return false;}
 let key=view_geometry_key_decode(g.zw);
 if !key.valid||key.instance_slot>=arrayLength(&instances)||key.instance_slot>=arrayLength(&ordinals)||key.descriptor_slot>=descriptors[0]{return false;}
 let inst=instances[key.instance_slot];let ordinal=ordinals[key.instance_slot];
 let reject=${GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.ImpostorProxyFollower|GPU_INSTANCE_FLAGS.ForceImpostor|GPU_INSTANCE_FLAGS.Unlit}u;
 if ordinal>=0x0fffffffu||!eengine_instance_active(inst)||!eengine_instance_virtual_geometry(inst)||(inst.flags&${GPU_INSTANCE_FLAGS.Transparent}u)==0u||(inst.flags&reject)!=0u{return false;}
 let mat=inst.material_handle;
 if mat>=arrayLength(&optics)/2u{return false;}
 let bulk=optics[mat*2u];let optMeta=optics[mat*2u+1u];let kind=u32(optMeta.w);
 if !(optMeta.w==6.0||optMeta.w==7.0)||!(bulk.w>=1.0&&bulk.w<100.0)||!all(bulk.rgb>=vec3f(0))||!all(bulk.rgb<=vec3f(3.402823466e38))||
    !(optMeta.x>0.0&&optMeta.x<=1.0)||!(optMeta.y>=0.0&&optMeta.y<=3.402823466e38)||optMeta.z!=0.0||
    (kind==7u&&(rough!=0.0||optMeta.x!=1.0))||(kind==6u&&rough<0.002){return false;}
 let coldAt=descriptors[2]+key.descriptor_slot*COLD_CLUSTER_META_WORDS;
 let hotAt=key.descriptor_slot*HOT_RASTER_CLUSTER_WORDS;
 if coldAt+3u>=arrayLength(&descriptors)||hotAt+7u>=arrayLength(&descriptors){return false;}
 let desc=cold_cluster_meta_read(&descriptors,key.descriptor_slot);
 let hot=hot_raster_cluster_read(&descriptors,key.descriptor_slot);
 let product=eengine_instance_product_table_slot(inst);let generation=eengine_instance_geometry_generation(inst);
 if desc.generation==0u||cold_cluster_product(desc)!=product||key.primitive>=hot_raster_triangle_count(hot){return false;}
 let wanted=vec3u(product,generation,desc.cluster_id);
 var lo=0u;var hi=arrayLength(&spawnRows)/2u;
 while lo<hi{let mid=lo+((hi-lo)>>1u);if raster_less(spawnRows[mid*2u].xyz,wanted){lo=mid+1u;}else{hi=mid;}}
 if lo>=arrayLength(&spawnRows)/2u{return false;}
 let k=spawnRows[lo*2u];let row=spawnRows[lo*2u+1u];
 if any(k.xyz!=wanted)||k.w!=inst.geometry_record_index||key.primitive>=row.z||row.x>=0x07ffffffu||row.y>=0x02000000u||row.w==0xffffffffu{return false;}
 let relative=${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+row.y*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
 if row.x<relative||row.x+27u>=arrayLength(&directory){return false;}
 let dir=row.x-relative;let at=row.x;
 if dir+7u>=arrayLength(&directory)||directory[dir]!=0x31445147u||row.y>=directory[dir+2u]||directory[dir+4u]!=generation||
    directory[at+15u]!=desc.cluster_id||directory[at+3u]!=row.z||directory[at+6u]!=5u{return false;}
 let bank=directory[at+20u];let base=directory[at+21u];let payload=directory[at+22u];
 let meshletOff=${OEGPACK_V4_GROUP_HEADER_BYTES}u+directory[at+2u]*${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u;
 if bank>=${bankCount}u||bank!=hot_raster_bank(hot)||payload<${OEGPACK_V4_GROUP_HEADER_BYTES}u||meshletOff+${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u>payload{return false;}
 leafBank=bank;formatAt=at+24u;
 let meshlet=geometry_v5_meshlet_header(base+meshletOff);let format=geometry_v5_format(0x80000000u);
 let triWord=(base+meshlet.triangle_byte_offset)>>2u;
 if (hot.tri_word&0x3fffffffu)!=triWord||key.primitive>=meshlet.triangle_count||key.primitive*4u+meshlet.triangle_byte_offset+4u>payload{return false;}
 let srcAt=dir+directory[at+18u]+key.primitive;
 if srcAt>=arrayLength(&directory){return false;}let sourcePrim=directory[srcAt];if sourcePrim==0xffffffffu{return false;}
 let packed=resident_bank_word(bank,triWord+key.primitive);
 let v=vec3u(packed&255u,(packed>>8u)&255u,(packed>>16u)&255u);let rot=(packed>>24u)&3u;
 let corners=select(select(v,v.zxy,rot==1u),v.yzx,rot==2u);
 if any(corners>=vec3u(meshlet.vertex_count)){return false;}
 let vertex=base+meshlet.vertex_byte_offset;
 let a=frame_vertex_position_v5(vertex,meshlet,format,corners.x);
 let b=frame_vertex_position_v5(vertex,meshlet,format,corners.y);
 let cc=frame_vertex_position_v5(vertex,meshlet,format,corners.z);
 let transform=eengine_instance_current_object_to_world(inst);
 let p0=(transform*vec4f(a,1.0)).xyz;
 let e1=(transform*vec4f(b-a,0.0)).xyz;let e2=(transform*vec4f(cc-a,0.0)).xyz;
 let ray=rays[i];
 if !all(abs(ray.directionFar.xyz)<=vec3f(1.0001))||dot(ray.directionFar.xyz,ray.directionFar.xyz)<0.99{return false;}
 // The current hardware depth winner is the camera boundary owner. Its
 // actual retained source row and original primitive above establish geometry,
 // not a second software test of whether the same pixel was covered. The
 // independent reference still solves the exact world ray; this local fact
 // is explicitly provisional and cannot certify an exact directional endpoint.
 let uv=(vec2f(pixel)+0.5)/vec2f(cfg.dims.xy);
 let world=cfg.invVP*vec4f(uv*vec2f(2.0,-2.0)+vec2f(-1.0,1.0),z,1.0);
 let point=world.xyz/world.w;
 let t=dot(point-ray.originNear.xyz,ray.directionFar.xyz);
 if !(t>=ray.originNear.w&&t<=ray.directionFar.w&&t<1.0e20){return false;}
 let raw=cross(e1,e2);let l2=dot(raw,raw);if !(l2>1.0e-20&&l2<1.0e20){return false;}
 let winding=raw*inverseSqrt(l2);let entering=dot(winding,ray.directionFar.xyz)<=0.0;
 let geom=select(-winding,winding,entering);
 // Recover the actual source-plane coordinates from the raster depth, not
 // another ray intersection. At hardware-owned edges, project f32 rounding
 // onto the source simplex. These are not an exact-ray endpoint certificate.
 let delta=(ray.originNear.xyz-p0)+ray.directionFar.xyz*t;
 let uvSource=vec2f(dot(cross(delta,e2),raw),dot(cross(e1,delta),raw))/l2;
 let weight=max(vec3f(1.0-uvSource.x-uvSource.y,uvSource),vec3f(0.0));
 let weightSum=dot(weight,vec3f(1.0));
 if !(weightSum>0.0&&weightSum<3.402823466e38){return false;}
 let bary=weight.yz/weightSum;
 let wo=-ray.directionFar.xyz;var mapped=raster_oct(g.x);
 if dot(mapped,geom)<0.0{mapped=-mapped;}
 mapped=ee_authored_valid_specular_normal(geom,wo,mapped);if !(dot(mapped,wo)>0.0){return false;}
 let extensionSlot=atomicAdd(&extensionCounter[0],1u);
 var tail:GiSecondaryMaterial;
 tail.diffuse=vec4f(color,optMeta.x);tail.specular=bulk;
 tail.normal=vec4f(optMeta.y,optMeta.z,select(0.0,f32(optMeta.y==0.0),kind==6u),0.0);
 if !gi_compact_material_extension_store(i,extensionSlot,tail){return false;}
 let etaF=(bulk.w-1.0)/(bulk.w+1.0);
 let m=GiSecondaryMaterial(vec4f(color*(1.0-optMeta.x),0.0),vec4f(vec3f(etaF*etaF),1.0),vec4f(mapped,rough),vec4f(mapped,bitcast<f32>(kind)),vec4f(0,0,0,1),vec4f(1));
 var h:GiSceneHit;
 h.identity=vec4u(1u,ordinal,mat,inst.flags);h.geometry=vec4u(product,generation,sourcePrim,desc.cluster_id);
 h.surface=vec4f(t,bary,f32(entering));h.uvUnknown=vec4f(0,0,3.402823466e38,bitcast<f32>((row.y<<7u)|key.primitive));
 h.work=vec4u(inst.geometry_record_index,0u,dir,${GLASS_RASTER_OPTICAL_PROVENANCE}u);h.attributes.geometric=vec4f(geom,1.0);
 gi_compact_fact_store(i,cap,h);gi_compact_material_store(i,m);return true;
}
var<workgroup> failCount:atomic<u32>;var<workgroup> successCount:atomic<u32>;var<workgroup> baseFallback:u32;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) local:u32){
 if local==0u{atomicStore(&failCount,0u);atomicStore(&successCount,0u);}workgroupBarrier();
 let i=id.x;let live=i<args.w;
 var accepted=false;var localFallback=0u;
 if live{
   var invalid:GiSceneHit;invalid.identity.x=2u;gi_compact_fact_store(i,gi_compact_hit_capacity(),invalid);
   gi_compact_material_extension_clear(i);
   accepted=raster_optical_lane(i);
   if accepted{atomicAdd(&successCount,1u);}else{
     localFallback=atomicAdd(&failCount,1u);
   }
 }
 workgroupBarrier();
 if local==0u{
   let n=atomicLoad(&failCount);baseFallback=atomicAdd(&rasterRoute[0],n);
   atomicAdd(&rasterRoute[1],atomicLoad(&successCount));
   let capacity=arrayLength(&rasterRoute)-4u;let available=capacity-min(capacity,baseFallback);
   if n>available{atomicAdd(&rasterRoute[2],n-available);}
 }
 workgroupBarrier();
 if live&&!accepted&&baseFallback+localFallback<arrayLength(&rasterRoute)-4u{atomicStore(&rasterRoute[4u+baseFallback+localFallback],i);}
}
`;
}
/** Actual fallback compact count, independent from conservative full receiver capacity. */
export const GLASS_RASTER_FALLBACK_ARGS_WGSL=/* wgsl */`
@group(0) @binding(0) var<storage,read> rasterRoute:array<u32>;
@group(0) @binding(1) var<storage,read_write> args:array<vec4u>;
@group(0) @binding(2) var<storage,read_write> frameRoute:array<atomic<u32>>;
@compute @workgroup_size(1) fn main(){
 let n=min(rasterRoute[0],arrayLength(&rasterRoute)-4u);
 args[0]=vec4u((n+31u)/32u,1u,1u,n);args[1]=vec4u((n+63u)/64u,1u,1u,n);
 atomicAdd(&frameRoute[0],rasterRoute[0]);atomicAdd(&frameRoute[1],rasterRoute[1]);atomicAdd(&frameRoute[2],rasterRoute[2]);
}
`;

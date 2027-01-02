import { GPU_INSTANCE_FLAGS as F, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { HOT_RASTER_CLUSTER_WORDS, COLD_CLUSTER_META_WORDS } from "../../gpu/ResidentClusterAbi.js";
import { VIEW_GEOMETRY_WGSL } from "../../gpu/ViewGeometryAbi.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";

export const OPTICAL_SCREEN_SEED_PARAMS_BYTES=144;

/** Current screen observation is only a proposed exact source address.
 * The existing canonical query re-intersects its original triangle, then
 * preserves complete closest/tie/MASK/missing-domain competition. */
export const OPTICAL_SCREEN_SEED_WGSL=/* wgsl */`
${GPU_INSTANCE_RECORD_WGSL}
const HOT_RASTER_CLUSTER_WORDS:u32=${HOT_RASTER_CLUSTER_WORDS}u;
const COLD_CLUSTER_META_WORDS:u32=${COLD_CLUSTER_META_WORDS}u;
${VIEW_GEOMETRY_WGSL}
${GI_SCENE_RAY_WGSL}
struct Settings{projection:mat4x4f,inverse:mat4x4f,dimensions:vec4u}
@group(0) @binding(0) var<uniform> p:Settings;
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(2) var depth:texture_depth_2d;
@group(0) @binding(3) var visibility:texture_2d<u32>;
@group(0) @binding(4) var<storage,read> resident:array<u32>;
@group(0) @binding(5) var<storage,read> physicalOrdinal:array<u32>;
@group(0) @binding(6) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(7) var<storage,read> rows:array<vec4u>;
@group(0) @binding(8) var<storage,read_write> candidates:array<vec4u>;
@group(0) @binding(9) var<storage,read> args:array<u32>;
fn seed_finite(v:vec4f)->bool{return all(abs(v)<=vec4f(3.402823466e38));}
fn seed_pixel(h:vec4f)->vec2i{
 if !seed_finite(h)||h.w<=0.0{return vec2i(-1);}
 let q=(h.xy/h.w*vec2f(0.5,-0.5)+0.5)*vec2f(p.dimensions.xy);
 if !all(q>=vec2f(0.0))||!all(q<vec2f(p.dimensions.xy)){return vec2i(-1);}
 return vec2i(floor(q));
}
fn seed_less(a:vec3u,b:vec3u)->bool{return a.x<b.x||(a.x==b.x&&(a.y<b.y||(a.y==b.y&&a.z<b.z)));}
fn seed_source(pixel:vec2i)->vec4u{
 let key=view_geometry_key_decode(textureLoad(visibility,pixel,0).xy);
 if !key.valid||key.instance_slot>=arrayLength(&physicalOrdinal)||arrayLength(&resident)<4u{return vec4u(0u);}
 let ord=physicalOrdinal[key.instance_slot];if ord>=arrayLength(&instances){return vec4u(0u);}
 let inst=instances[ord];
 if (inst.flags&${(F.Active|F.VirtualGeometry)>>>0}u)!=${(F.Active|F.VirtualGeometry)>>>0}u||
    (inst.flags&${(F.Transparent|F.AlphaTested|F.WindAnimated|F.GeometryPending|F.AuthoredSourceHeight)>>>0}u)!=0u{return vec4u(0u);}
 let at=key.descriptor_slot*HOT_RASTER_CLUSTER_WORDS;
 let coldAt=resident[2]+key.descriptor_slot*COLD_CLUSTER_META_WORDS;
 if at>=arrayLength(&resident)||HOT_RASTER_CLUSTER_WORDS>arrayLength(&resident)-at||
    coldAt<resident[2]||coldAt>=arrayLength(&resident)||COLD_CLUSTER_META_WORDS>arrayLength(&resident)-coldAt{return vec4u(0u);}
 // Same ABI words as hot_raster_triangle_count / cold_cluster_meta_read.
 let triangles=(resident[at+3u]>>8u)&255u;
 // The same current-frame winner and frozen ResidentClusterHeap produced
 // this address. Cold.generation is a transient descriptor allocation epoch,
 // NOT the immutable geometry product generation. Check actual residency,
 // then use the current physical instance's own generation for source lookup.
 let residentEpoch=resident[coldAt];let cluster=resident[coldAt+1u];
 let coldProduct=resident[coldAt+3u]&65535u;
 let generation=bitcast<u32>(inst.bounds_min.w);
 if triangles==0u||key.primitive>=triangles||residentEpoch==0u||generation==0u||
    coldProduct!=inst.product_table_slot{return vec4u(0u);}
 let sourceKey=vec3u(inst.product_table_slot,generation,cluster);
 var lo=0u;var hi=arrayLength(&rows)/2u;
 while lo<hi{
  let mid=lo+((hi-lo)>>1u);
  if seed_less(rows[mid*2u].xyz,sourceKey){lo=mid+1u;}else{hi=mid;}
 }
 if lo>=arrayLength(&rows)/2u{return vec4u(0u);}
 let rowKey=rows[lo*2u];let address=rows[lo*2u+1u];
 if any(rowKey.xyz!=sourceKey)||rowKey.w!=inst.geometry_record_index||
    address.z!=triangles||address.w==0xffffffffu||key.primitive>=address.z{return vec4u(0u);}
 return vec4u(ord,address.x,address.y,key.primitive+1u);
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=p.dimensions.z||lane>=arrayLength(&candidates){return;}
 candidates[lane]=vec4u(0u);
 if p.dimensions.w>=arrayLength(&args)||lane>=args[p.dimensions.w]||lane>=arrayLength(&rays)||
    any(p.dimensions.xy==vec2u(0u))||any(textureDimensions(depth)!=p.dimensions.xy)||
    any(textureDimensions(visibility)!=p.dimensions.xy){return;}
 let ray=rays[lane];
 if bitcast<f32>(ray.rules.z)!=GI_RAY_THIN_TRANSMISSION||
    (ray.rules.y&8u)==0u||(ray.rules.y&4u)!=0u||
    (ray.rules.y&GI_RAY_SURFACE_SPAWN_BIT)!=0u||(ray.rules.x>>4u)!=0u||
    !seed_finite(ray.originNear)||!seed_finite(ray.directionFar)||
    !(ray.originNear.w>=0.0&&ray.directionFar.w>ray.originNear.w){return;}
 let a=p.projection*vec4f(ray.originNear.xyz,1.0);
 let b=p.projection*vec4f(ray.directionFar.xyz,0.0);
 var pixel=seed_pixel(a+b*ray.originNear.w);
 for(var k=0u;k<3u;k++){
  if any(pixel<vec2i(0)){return;}
  let z=textureLoad(depth,pixel,0);
  if !(z>0.0&&z<=1.0){return;}
  // Reconstruct actual current visible position. The candidate ray parameter
  // is the intersection with that sample's view-depth plane in homogeneous
  // space, not a guessed world distance or a camera RGB lookup.
  let uv=(vec2f(pixel)+0.5)/vec2f(p.dimensions.xy);
  let h=p.inverse*vec4f(uv*vec2f(2.0,-2.0)+vec2f(-1.0,1.0),z,1.0);
  if !seed_finite(h)||h.w==0.0||!all(abs(h.xyz/h.w)<=vec3f(3.402823466e38)){return;}
  let denominator=b.z-z*b.w;
  if denominator==0.0{return;}
  let t=(z*a.w-a.z)/denominator;
  if !(t>=ray.originNear.w&&t<=ray.directionFar.w){return;}
  let next=seed_pixel(a+b*t);
  if any(next<vec2i(0)){return;}
  if all(next==pixel){candidates[lane]=seed_source(pixel);return;}
  pixel=next;
 }
 // Failed convergence gives no seed; canonical closest still consumes the ray.
}
`;

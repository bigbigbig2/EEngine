import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { GI_SECONDARY_MATERIAL_WGSL } from "../gi/gi_scene_material.js";
import { AUTHORED_SPECULAR_NORMAL_WGSL } from "../authored_height_bump.js";
import { RESIDENT_CLUSTER_WGSL } from "../../gpu/ResidentClusterAbi.js";
import { GPU_INSTANCE_FLAGS,GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { VIEW_GEOMETRY_WGSL } from "../../gpu/ViewGeometryAbi.js";

const PARAMS=/* wgsl */`
struct GlassSourceFrame {
 invVP:mat4x4f, vp:mat4x4f, camera:vec4f, dims:vec4u, batch:vec4u,
}
@group(0) @binding(0) var<uniform> cfg:GlassSourceFrame;
fn glass_world(p:vec2f,z:f32)->vec3f{
 let uv=p/vec2f(cfg.dims.xy);let h=cfg.invVP*vec4f(uv*vec2f(2,-2)+vec2f(-1,1),z,1);
 return h.xyz/h.w;
}
fn glass_decode_oct(p:u32)->vec3f{
 let e=unpack2x16snorm(p);var n=vec3f(e,1.0-abs(e.x)-abs(e.y));
 if n.z<0.0 {n=vec3f((1.0-abs(n.yx))*select(vec2f(-1),vec2f(1),n.xy>=vec2f(0)),n.z);}
 return normalize(n);
}
`;
export const GLASS_SECONDARY_CLASSIFY=PARAMS+/* wgsl */`
@group(0) @binding(1) var depth:texture_depth_2d;
@group(0) @binding(2) var<storage,read_write> tiles:array<u32>;
@group(0) @binding(3) var<storage,read_write> count:array<atomic<u32>>;
@group(0) @binding(4) var reflection_motion:texture_2d<f32>;
@group(0) @binding(5) var optical_motion:texture_storage_2d<rgba16float,write>;
var<workgroup> wgPixels:atomic<u32>;
@compute @workgroup_size(8,8) fn main(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_id) local:vec3u,@builtin(local_invocation_index) lid:u32){
 if lid==0u{atomicStore(&wgPixels,0u);}workgroupBarrier();
 let p=group.xy*8u+local.xy;
 if all(p<cfg.dims.xy){
  let z=textureLoad(depth,vec2i(p),0);let isGlass=z>0.0&&z<=1.0;
  if isGlass{atomicAdd(&wgPixels,1u);}
  var motion=vec4f(0);
  if !isGlass&&cfg.dims.w!=0u {let scale=vec2f(textureDimensions(reflection_motion))/vec2f(cfg.dims.xy);motion=textureLoad(reflection_motion,vec2i((vec2f(p)+0.5)*scale),0);}
  // No fabricated virtual displacement through an as-yet unqualified path.
  if all(p<textureDimensions(optical_motion)){textureStore(optical_motion,vec2i(p),motion);}
 }
 workgroupBarrier();
 if lid==0u{
  let px=atomicLoad(&wgPixels);
  if px!=0u{
   let slot=atomicAdd(&count[0],1u);
   atomicAdd(&count[1],px);
   let tileCap=min(cfg.batch.z,arrayLength(&tiles));
   if slot<tileCap{tiles[slot]=(group.y<<16u)|group.x;}
   else{atomicAdd(&count[2],px);}
  }
 }
}
`;
export const GLASS_SECONDARY_ARGS=PARAMS+/* wgsl */`
@group(0) @binding(1) var<storage,read> count:array<u32>;
@group(0) @binding(2) var<storage,read_write> args:array<u32>;
@group(0) @binding(3) var<storage,read_write> pending:array<atomic<u32>>;
@compute @workgroup_size(1) fn main(){
 let tileCount=count[0];
 let admitted=min(tileCount,cfg.batch.z);
 let n=min(admitted-min(admitted,cfg.batch.x),cfg.batch.y)*64u;
 args[0]=(n+31u)/32u;args[1]=1u;args[2]=1u;args[3]=n;
 args[4]=(n+63u)/64u;args[5]=1u;args[6]=1u;args[7]=n;
 if arrayLength(&args)>8u{args[8]=u32(n>0u);args[9]=1u;args[10]=1u;args[11]=0u;}
 if cfg.batch.x==0u&&count[2]>0u{atomicAdd(&pending[0],count[2]);}
}
`;
const PIXEL=/* wgsl */`
fn glass_pixel(lane:u32)->vec2u{
 let tile=tiles[cfg.batch.x+lane/64u];
 return vec2u(tile&65535u,tile>>16u)*8u+vec2u(lane&7u,(lane>>3u)&7u);
}
`;
export const GLASS_SECONDARY_SEED=PARAMS+GI_SCENE_RAY_WGSL+/* wgsl */`
@group(0) @binding(1) var depth:texture_depth_2d;
@group(0) @binding(2) var<storage,read> tiles:array<u32>;
@group(0) @binding(3) var<uniform> args:vec4u;
@group(0) @binding(4) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(5) var<storage,read_write> origins:array<vec4f>;
`+PIXEL+/* wgsl */`
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=arrayLength(&rays){return;}
 var invalid:GiSceneRay;rays[i]=invalid;origins[i]=vec4f(0);
 if i>=args.w{return;}let p=glass_pixel(i);if any(p>=cfg.dims.xy){return;}
 let z=textureLoad(depth,vec2i(p),0);if !(z>0.0&&z<=1.0){return;}
 let center=vec2f(p)+0.5;let near=glass_world(center,1.0);let point=glass_world(center,z);
 let origin=select(cfg.camera.xyz,near,cfg.dims.z!=0u);
 let direction=normalize(select(point-origin,glass_world(center,0.001)-near,cfg.dims.z!=0u));
 let dist=dot(point-origin,direction);let nearDist=max(0.0,dot(near-origin,direction));
 if !(dist>=nearDist&&dist<1.0e20){return;}
 let dx=glass_world(center+vec2f(1,0),z)-point;let dy=glass_world(center+vec2f(0,1),z)-point;
 let cone=max(length(dx),length(dy))/max(dist,1.0e-5);
 let tError=max(5.0e-5,dist*0.00018310546875);
 let tNearWindow=max(5.0e-4,max(tError*2.0,dist*0.0005));
 rays[i]=GiSceneRay(vec4f(origin,max(0.0,max(nearDist-tError,dist-tNearWindow))),vec4f(direction,dist+tError),vec4u(4u,11u,bitcast<u32>(cone),0u));
 origins[i]=vec4f(origin,1);
}
`;
export const GLASS_SECONDARY_QUALIFY=PARAMS+GI_SCENE_RAY_WGSL+GI_SECONDARY_MATERIAL_WGSL+AUTHORED_SPECULAR_NORMAL_WGSL+RESIDENT_CLUSTER_WGSL+VIEW_GEOMETRY_WGSL+GPU_INSTANCE_RECORD_WGSL+/* wgsl */`
@group(0) @binding(1) var depth:texture_depth_2d;
@group(0) @binding(2) var<storage,read> tiles:array<u32>;
@group(0) @binding(3) var<uniform> args:vec4u;
@group(0) @binding(4) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(5) var<storage,read_write> hits:array<GiSceneHit>;
@group(0) @binding(6) var<storage,read_write> exact:array<GiSecondaryMaterial>;
@group(0) @binding(7) var gbuf:texture_2d<u32>;
@group(0) @binding(8) var<storage,read> descriptors:array<u32>;
@group(0) @binding(9) var<storage,read> ordinals:array<u32>;
@group(0) @binding(10) var<storage,read> source_instances:array<EEngineInstanceRecord>;
`+PIXEL+/* wgsl */`
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=args.w{return;}let p=glass_pixel(i);if any(p>=cfg.dims.xy){return;}
 let z=textureLoad(depth,vec2i(p),0);if !(z>0.0&&z<=1.0){return;}
 let g=textureLoad(gbuf,vec2i(p),0);let key=view_geometry_key_decode(g.zw);let hit=hits[i];let m=exact[i];
 // Invalid primary records already fail closed. The work vector is no longer
 // consumed as geometry on this route; retain qualification provenance without
 // changing any accepted hit, exact material, tolerance or spawned transport.
 var why=0u;var expected=0u;var depthPair=vec2u(0u);
 if !key.valid{why=1u;}
 else if hit.identity.x!=1u{why=2u;expected=hit.work.w;}
 else if m.energy.w!=1.0{why=3u;expected=bitcast<u32>(m.energy.w);}
 else if key.instance_slot>=arrayLength(&ordinals)||key.instance_slot>=arrayLength(&source_instances)||key.descriptor_slot>=descriptors[0]{why=4u;}
 let kind=bitcast<u32>(m.glossy.w);
 if why==0u&&kind!=6u&&kind!=7u{why=5u;expected=kind;}
 if why==0u{
  let metaAt=descriptors[2]+key.descriptor_slot*COLD_CLUSTER_META_WORDS;
  if metaAt+3u>=arrayLength(&descriptors){why=6u;expected=metaAt;}
  else{
   let descriptorMeta=cold_cluster_meta_read(&descriptors,key.descriptor_slot);
   let instance=source_instances[key.instance_slot];
   if descriptorMeta.generation==0u{why=7u;}
   else if hit.identity.y!=ordinals[key.instance_slot]{why=8u;expected=ordinals[key.instance_slot];}
   else if hit.geometry.x!=cold_cluster_product(descriptorMeta){why=9u;expected=cold_cluster_product(descriptorMeta);}
   else if hit.geometry.x!=eengine_instance_product_table_slot(instance){why=10u;expected=eengine_instance_product_table_slot(instance);}
   else if hit.geometry.y!=eengine_instance_geometry_generation(instance){why=11u;expected=eengine_instance_geometry_generation(instance);}
   else if hit.geometry.w!=descriptorMeta.cluster_id{why=12u;expected=descriptorMeta.cluster_id;}
   else if (bitcast<u32>(hit.uvUnknown.w)&127u)!=key.primitive{why=13u;expected=key.primitive;}
  }
 }
 if why==0u{
  let point=rays[i].originNear.xyz+rays[i].directionFar.xyz*hit.surface.x;
  let clip=cfg.vp*vec4f(point,1);let zz=clip.z/clip.w;
  let a=bitcast<u32>(z);let b=bitcast<u32>(zz);let error=max(a,b)-min(a,b);
  let depth_matches = zz > 0.0 && zz <= 1.0 && error <= 32u;
  let source_depth_proved = (hit.work.w & 0x80000000u) != 0u;
  if !depth_matches && !source_depth_proved {
    why = 14u;
    depthPair = vec2u(a, b);
    expected = error;
  }
 }
 if why!=0u{
  // For depth failures XY are actual raster/queried depth bits; otherwise
  // XY are the exact raster key words. Z is the failing expected scalar.
  let pair=select(g.zw,depthPair,why==14u);
  hits[i].work=vec4u(pair,expected,0x474c0000u|((hit.identity.x&255u)<<8u)|why);
  hits[i].identity.x=2u;exact[i].energy.w=0.0;return;
 }
 let facing=normalize(hit.attributes.geometric.xyz);
 let wi=-rays[i].directionFar.xyz;
 var mapped=glass_decode_oct(g.x);
 if dot(mapped,facing)<0.0{mapped=-mapped;}
 if dot(facing,wi)>0.0{mapped=ee_authored_valid_specular_normal(facing,wi,mapped);}
 if dot(mapped,wi)<=0.0{
  hits[i].work=vec4u(g.zw,bitcast<u32>(dot(mapped,wi)),0x474c010fu);
  hits[i].identity.x=2u;exact[i].energy.w=0.0;return;
 }
 exact[i].normal=vec4f(mapped,m.normal.w);
}
`;
export const GLASS_SECONDARY_APPLY=PARAMS+/* wgsl */`
@group(0) @binding(1) var depth:texture_depth_2d;
@group(0) @binding(2) var<storage,read> tiles:array<u32>;
@group(0) @binding(3) var<uniform> args:vec4u;
@group(0) @binding(4) var<storage,read> outgoing:array<vec4f>;
@group(0) @binding(5) var output_hdr:texture_storage_2d<rgba16float,write>;
@group(0) @binding(6) var opaque_hdr:texture_2d<f32>;
@group(0) @binding(7) var<storage,read_write> pending:array<atomic<u32>>;
@group(0) @binding(8) var<uniform> tailArgs:vec4u;
`+PIXEL+/* wgsl */`
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;
 if i==0u&&tailArgs.w>0u{atomicAdd(&pending[2],tailArgs.w);}
 if i>=args.w{return;}let p=glass_pixel(i);if any(p>=cfg.dims.xy){return;}
 let z=textureLoad(depth,vec2i(p),0);if !(z>0.0&&z<=1.0){return;}
 if i>=arrayLength(&outgoing){atomicAdd(&pending[0],1u);return;}
 let li=outgoing[i];if li.w!=2.0||!all(li.xyz>=vec3f(0))||!all(li.xyz<=vec3f(3.402823466e38)){atomicAdd(&pending[0],1u);return;}
 atomicAdd(&pending[1],1u);
 textureStore(output_hdr,vec2i(p),vec4f(li.xyz*cfg.camera.w,textureLoad(opaque_hdr,vec2i(p),0).a));
}
`;

/** Before actual Native material eval, compact only true same-source
 * raster/world primitive disagreements. The retained world replay must
 * independently prove the exact shared edge, not accept this marker. */
export const GLASS_SECONDARY_SEAM_MARK=PARAMS+GI_SCENE_RAY_WGSL+RESIDENT_CLUSTER_WGSL+VIEW_GEOMETRY_WGSL+GPU_INSTANCE_RECORD_WGSL+/* wgsl */`
@group(0) @binding(1) var depth:texture_depth_2d;
@group(0) @binding(2) var<storage,read> tiles:array<u32>;
@group(0) @binding(3) var<uniform> args:vec4u;
@group(0) @binding(4) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(5) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(6) var gbuf:texture_2d<u32>;
@group(0) @binding(7) var<storage,read> descriptors:array<u32>;
@group(0) @binding(8) var<storage,read> ordinals:array<u32>;
@group(0) @binding(9) var<storage,read> source_instances:array<EEngineInstanceRecord>;
@group(0) @binding(10) var<storage,read_write> seam_map:array<u32>;
@group(0) @binding(11) var<storage,read_write> seam_args:array<atomic<u32>>;
@group(0) @binding(12) var<storage,read_write> seam_pixels:array<vec4u>;
`+PIXEL+/* wgsl */`
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=args.w||i>=arrayLength(&hits)||i>=arrayLength(&rays)||i>=0x01000000u{return;}
 let p=glass_pixel(i);if any(p>=cfg.dims.xy)||any(p>=vec2u(65536u)){return;}
 let z=textureLoad(depth,vec2i(p),0);if !(z>0.0&&z<=1.0){return;}
 let g=textureLoad(gbuf,vec2i(p),0);let key=view_geometry_key_decode(g.zw);let hit=hits[i];
 if !key.valid{return;}
 if key.instance_slot>=arrayLength(&ordinals)||key.instance_slot>=arrayLength(&source_instances)||key.descriptor_slot>=descriptors[0]{return;}
 let off=descriptors[2]+key.descriptor_slot*COLD_CLUSTER_META_WORDS;
 let hotOff=key.descriptor_slot*HOT_RASTER_CLUSTER_WORDS;
 if off+3u>=arrayLength(&descriptors)||hotOff+7u>=arrayLength(&descriptors){return;}
 let desc=cold_cluster_meta_read(&descriptors,key.descriptor_slot);
 let hot=hot_raster_cluster_read(&descriptors,key.descriptor_slot);
 let source=source_instances[key.instance_slot];
 let wantedOrdinal=ordinals[key.instance_slot];
 let wantedProduct=cold_cluster_product(desc);
 let wantedGen=eengine_instance_geometry_generation(source);
 // Replay must not bypass actual MASK coverage or any closer opaque world hit.
 if desc.generation==0u||wantedProduct!=eengine_instance_product_table_slot(source)||
    (source.flags&${GPU_INSTANCE_FLAGS.Active}u)==0u||
    (source.flags&${GPU_INSTANCE_FLAGS.Transparent}u)==0u||
    (source.flags&(${GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.GeometryPending}u))!=0u{return;}
 let pureSilhouetteMiss=
  hit.identity.x==0u||
  (hit.identity.x==2u&&(hit.work.w&0xffu)==1u&&hit.surface.x>=rays[i].directionFar.w);
 if !pureSilhouetteMiss{
  if hit.identity.x!=1u||(hit.identity.w&${GPU_INSTANCE_FLAGS.AlphaTested}u)!=0u||
     hit.identity.y!=wantedOrdinal||hit.geometry.x!=wantedProduct||hit.geometry.y!=wantedGen{return;}
  let point=rays[i].originNear.xyz+rays[i].directionFar.xyz*hit.surface.x;let clip=cfg.vp*vec4f(point,1);let zz=clip.z/clip.w;
  let a=bitcast<u32>(z);let b=bitcast<u32>(zz);let oldDepthQualified=zz>0.0&&zz<=1.0&&max(a,b)-min(a,b)<=32u;
  let samePrimitive=hit.geometry.w==desc.cluster_id&&key.primitive==(bitcast<u32>(hit.uvUnknown.w)&127u);
  if samePrimitive&&oldDepthQualified{return;}
 }else if (source.flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u||hot.tri_word>=0x40000000u{
  return;
 }
 let slot=atomicAdd(&seam_args[3],1u);if slot>=arrayLength(&seam_map)||slot*2u+1u>=arrayLength(&seam_pixels){return;}
 seam_map[slot]=i|(key.primitive<<24u);
 seam_pixels[slot*2u]=vec4u(p.x|(p.y<<16u),desc.cluster_id,wantedOrdinal,(hot.tri_word&0x3fffffffu)|(hot_raster_bank(hot)<<30u));
 seam_pixels[slot*2u+1u]=vec4u(wantedProduct,wantedGen,source.material_handle,source.flags);
 atomicMax(&seam_args[0],(slot+64u)/64u);
}
`;

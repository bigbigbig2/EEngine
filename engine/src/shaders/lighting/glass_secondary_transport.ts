import { GI_SCENE_RAY_WGSL,giCompactFactArenaWgsl } from "../gi/gi_scene_query.js";
import { GI_SECONDARY_MATERIAL_WGSL,giCompactMaterialArenaWgsl } from "../gi/gi_scene_material.js";
import { GI_OPTICAL_SAMPLE_WGSL } from "../gi/gi_optical_sample.js";
import { AUTHORED_SPECULAR_NORMAL_WGSL } from "../authored_height_bump.js";
import { RESIDENT_CLUSTER_WGSL } from "../../gpu/ResidentClusterAbi.js";
import { GPU_INSTANCE_FLAGS,GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { VIEW_GEOMETRY_WGSL } from "../../gpu/ViewGeometryAbi.js";

const PARAMS=/* wgsl */`
struct GlassSourceFrame {
 invVP:mat4x4f, vp:mat4x4f, camera:vec4f, dims:vec4u, batch:vec4u,
 prevVP:mat4x4f,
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
// Independent current spatial qualification / production roles. A frozen
// current Native uniform optical-surface proof is mandatory; equal packed
// raster normals/triangle alone never prove untextured closure values.
const ADAPTIVE_MATERIAL=/* wgsl */`
fn glass_uniform_receiver(p:vec2u)->bool{
 let key=view_geometry_key_decode(textureLoad(glass_gbuf,vec2i(p),0).zw);
 if !key.valid||key.instance_slot>=arrayLength(&raster_instances)||arrayLength(&adaptive_descriptors)<4u||key.descriptor_slot>=adaptive_descriptors[0]{return false;}
 let hotAt=key.descriptor_slot*HOT_RASTER_CLUSTER_WORDS;
 let metaAt=adaptive_descriptors[2]+key.descriptor_slot*COLD_CLUSTER_META_WORDS;
 if hotAt+7u>=arrayLength(&adaptive_descriptors)||metaAt+3u>=arrayLength(&adaptive_descriptors){return false;}
 let hot=hot_raster_cluster_read(&adaptive_descriptors,key.descriptor_slot);
 let cluster=cold_cluster_meta_read(&adaptive_descriptors,key.descriptor_slot);
 if (hot_raster_attr_mask(hot)&32u)!=0u||key.primitive>=hot_raster_triangle_count(hot)||cluster.generation==0u{return false;}
 let inst=raster_instances[key.instance_slot];
 if cold_cluster_product(cluster)!=eengine_instance_product_table_slot(inst)||!eengine_instance_active(inst)||(inst.flags&${GPU_INSTANCE_FLAGS.Transparent}u)==0u||
 (inst.flags&${GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.ForceImpostor|GPU_INSTANCE_FLAGS.ImpostorProxyFollower}u)!=0u{return false;}
 let handle=inst.material_handle;let n=min(uniform_slots[0],arrayLength(&uniform_slots)-1u);
 var lo=0u;var hi=n;
 while lo<hi{let mid=lo+((hi-lo)>>1u);if uniform_slots[mid+1u]<handle{lo=mid+1u;}else{hi=mid;}}
 return lo<n&&uniform_slots[lo+1u]==handle;
}
fn glass_pilot_role(p:vec2u)->u32{
 // A predefined rotating checkerboard services every physical receiver in
 // two of four phases. A follower cannot be permanently omitted by parity.
 // Qualification/production identities remain disjoint in every frame.
 let phase=(cfg.batch.w>>8u)&3u;let q=(p&vec2u(1u))^vec2u(phase&1u,phase>>1u);
 if all(q==vec2u(0u)){return 1u;}
 if all(q==vec2u(1u)){return 2u;}return 0u;
}
`;
const ADAPTIVE_RECORD=/* wgsl */`
struct GlassPilotCell{
 qualification:vec4f, first:vec4f, endpoint:vec4f, identity:vec4u, normal:vec4f,
 production:vec4f,
}
fn glass_cell_index(p:vec2u)->u32{return (p.y/2u)*((cfg.dims.x+1u)/2u)+p.x/2u;}
fn glass_pilot_rgb(v:vec3f)->bool{return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
fn glass_pilot_stamp()->f32{return f32((cfg.batch.w>>16u)+1u);}
`;
// All actual fresh receivers are compacted once, by one global reservation
// per 8x8 workgroup. The list contains packed *pixel* coordinates, not tile
// addresses. Its capacity is the existing conservative receiver bound; overflow
// is counted as genuine unfinished work, not dropped or reconstructed.
function glassSecondaryClassifyWgsl(adaptive:boolean){return PARAMS+(adaptive?VIEW_GEOMETRY_WGSL+GPU_INSTANCE_RECORD_WGSL+RESIDENT_CLUSTER_WGSL:"")+/* wgsl */`
@group(0) @binding(1) var depth:texture_depth_2d;
@group(0) @binding(2) var<storage,read_write> tiles:array<u32>;
@group(0) @binding(3) var<storage,read_write> count:array<atomic<u32>>;
@group(0) @binding(4) var reflection_motion:texture_2d<f32>;
@group(0) @binding(5) var optical_motion:texture_storage_2d<rgba16float,write>;
${adaptive?`
@group(0) @binding(6) var glass_gbuf:texture_2d<u32>;
@group(0) @binding(7) var<storage,read> raster_instances:array<EEngineInstanceRecord>;
@group(0) @binding(8) var<storage,read> uniform_slots:array<u32>;
@group(0) @binding(9) var<storage,read> adaptive_descriptors:array<u32>;
${ADAPTIVE_MATERIAL}
var<workgroup> wgActual:atomic<u32>;
`:""}
var<workgroup> wgPixels:atomic<u32>;
var<workgroup> wgBase:u32;
@compute @workgroup_size(8,8) fn main(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_id) local:vec3u,@builtin(local_invocation_index) lid:u32){
 if lid==0u{atomicStore(&wgPixels,0u);wgBase=0u;${adaptive?"atomicStore(&wgActual,0u);":""}}workgroupBarrier();
 let p=group.xy*8u+local.xy;var fresh=false;var localSlot=0u;
 if all(p<cfg.dims.xy){
  let z=textureLoad(depth,vec2i(p),0);let actual=z>0.0&&z<=1.0;fresh=actual;
  ${adaptive?"if actual{atomicAdd(&wgActual,1u);fresh=!glass_uniform_receiver(p)||glass_pilot_role(p)!=0u;}":""}
  if fresh{localSlot=atomicAdd(&wgPixels,1u);}
  var motion=vec4f(0);
  if !actual&&cfg.dims.w!=0u {let scale=vec2f(textureDimensions(reflection_motion))/vec2f(cfg.dims.xy);motion=textureLoad(reflection_motion,vec2i((vec2f(p)+0.5)*scale),0);}
  if all(p<textureDimensions(optical_motion)){textureStore(optical_motion,vec2i(p),motion);}
 }
 workgroupBarrier();
 let cap=min(cfg.batch.z,arrayLength(&tiles));
 if lid==0u{
  let px=atomicLoad(&wgPixels);
  ${adaptive?"atomicAdd(&count[1],atomicLoad(&wgActual));":""}
  if px!=0u{
   wgBase=atomicAdd(&count[0],px);${adaptive?"":"atomicAdd(&count[1],px);"}
   let admitted=min(px,cap-min(cap,wgBase));
   if admitted<px{atomicAdd(&count[2],px-admitted);}
  }
 }
 workgroupBarrier();
 if fresh&&wgBase+localSlot<cap{tiles[wgBase+localSlot]=(p.y<<16u)|p.x;}
}
`;}
export const GLASS_SECONDARY_CLASSIFY=glassSecondaryClassifyWgsl(false);
export const GLASS_SECONDARY_CLASSIFY_PILOTS=glassSecondaryClassifyWgsl(true);
// Independent pilot / production streams for an unchanged physical distribution.
// A pilot never enters the displayed production estimator and production RGB
// never controls its own sampling calendar. 64B, one sparse receiver owner.
const STATIC_HISTORY=/* wgsl */`
struct GlassStaticHistory { meanCount:vec4f,key:vec4u,pilotMeanCount:vec4f,pilotVarianceDepth:vec4f }
fn history_tile_index(p:vec2u)->u32{
 return 1u+(p.y/8u)*((cfg.dims.x+7u)/8u)+p.x/8u;
}
fn history_receiver_index(slot:u32,p:vec2u)->u32{
 return (slot-1u)*64u+(p.y&7u)*8u+(p.x&7u);
}
fn glass_history_finite(v:vec3f)->bool{return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
fn glass_history_compatible(h:GlassStaticHistory,key:vec4u,z:f32)->bool{
 return h.meanCount.w>=0.0&&h.meanCount.w<=256.0&&h.pilotMeanCount.w>=0.0&&h.pilotMeanCount.w<=256.0&&
 (h.meanCount.w+h.pilotMeanCount.w)>0.0&&all(h.key==key)&&h.pilotVarianceDepth.w==z&&
 glass_history_finite(h.meanCount.rgb)&&glass_history_finite(h.pilotMeanCount.rgb)&&glass_history_finite(h.pilotVarianceDepth.rgb);
}
fn glass_history_pilot(h:GlassStaticHistory,p:vec2u)->bool{
 let observations=h.meanCount.w+h.pilotMeanCount.w;
 // Deterministic eight-observation warmup, four independent pilot draws;
 // after warmup the pilot always receives one of each eight frame phases.
 if observations<8.0{return (u32(observations)&1u)==0u;}
 let phase=(cfg.batch.w>>8u)&7u;let lanePhase=(p.x+3u*p.y)&7u;
 return lanePhase==phase;
}
fn glass_history_refresh(h:GlassStaticHistory,key:vec4u,z:f32,p:vec2u)->bool{
 if !glass_history_compatible(h,key,z)||h.meanCount.w+h.pilotMeanCount.w<8.0||h.pilotMeanCount.w<4.0||glass_history_pilot(h,p){return true;}
 // Scheduling depends only on the pilot. Its fixed calendar does not depend
 // on its own observed RGB, and it cannot enter the production sample mean.
 let stderr=sqrt(h.pilotVarianceDepth.rgb/h.pilotMeanCount.w);
 let tolerance=max(abs(h.pilotMeanCount.rgb)*0.03,vec3f(1.0e-7));
 let phase=(cfg.batch.w>>8u)&3u;let lanePhase=(p.x+3u*p.y)&3u;
 if all(stderr<=tolerance){return lanePhase==phase;}
 if all(stderr<=2.0*tolerance){return (lanePhase&1u)==(phase&1u);}
 return true;
}
`;
export const GLASS_SECONDARY_CLASSIFY_HISTORY=PARAMS+STATIC_HISTORY+/* wgsl */`
@group(0) @binding(1) var depth:texture_depth_2d;
@group(0) @binding(2) var<storage,read_write> tiles:array<u32>;
@group(0) @binding(3) var<storage,read_write> count:array<atomic<u32>>;
@group(0) @binding(4) var reflection_motion:texture_2d<f32>;
@group(0) @binding(5) var optical_motion:texture_storage_2d<rgba16float,write>;
@group(0) @binding(6) var<storage,read_write> directory:array<atomic<u32>>;
@group(0) @binding(7) var<storage,read_write> history:array<GlassStaticHistory>;
@group(0) @binding(8) var glass_gbuf:texture_2d<u32>;
@group(0) @binding(9) var output_hdr:texture_storage_2d<rgba16float,write>;
@group(0) @binding(10) var opaque_hdr:texture_2d<f32>;
var<workgroup> wgPixels:atomic<u32>;
var<workgroup> wgFresh:atomic<u32>;
var<workgroup> wgSlot:u32;
var<workgroup> wgBase:u32;
@compute @workgroup_size(8,8) fn main(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_id) local:vec3u,@builtin(local_invocation_index) lid:u32){
 if lid==0u{atomicStore(&wgPixels,0u);atomicStore(&wgFresh,0u);wgSlot=0u;wgBase=0u;}
 workgroupBarrier();
 let p=group.xy*8u+local.xy;let inView=all(p<cfg.dims.xy);var isGlass=false;var z=0.0;
 if inView{
   z=textureLoad(depth,vec2i(p),0);isGlass=z>0.0&&z<=1.0;
   if isGlass{atomicAdd(&wgPixels,1u);}
   var motion=vec4f(0);
   if !isGlass&&cfg.dims.w!=0u{let scale=vec2f(textureDimensions(reflection_motion))/vec2f(cfg.dims.xy);motion=textureLoad(reflection_motion,vec2i((vec2f(p)+0.5)*scale),0);}
   if all(p<textureDimensions(optical_motion)){textureStore(optical_motion,vec2i(p),motion);}
 }
 workgroupBarrier();
 if lid==0u{
   let dir=history_tile_index(p);var slot=atomicLoad(&directory[dir]);
   if slot==0u&&atomicLoad(&wgPixels)>0u{
     let next=atomicAdd(&directory[0],1u)+1u;
     if next<=arrayLength(&history)/64u{atomicStore(&directory[dir],next);slot=next;}
   }
   wgSlot=slot;
 }
 workgroupBarrier();
 let slot=wgSlot;var fresh=isGlass;var localSlot=0u;
 if inView&&slot>0u{
   let hi=history_receiver_index(slot,p);
   // A receiver that disappears is not qualified when it returns.
   if !isGlass{history[hi].meanCount=vec4f(0.0);history[hi].pilotMeanCount=vec4f(0.0);}
   else{
     let h=history[hi];let key=textureLoad(glass_gbuf,vec2i(p),0);
     fresh=glass_history_refresh(h,key,z,p);
     if !fresh{
       textureStore(output_hdr,vec2i(p),vec4f(h.meanCount.rgb*cfg.camera.w,textureLoad(opaque_hdr,vec2i(p),0).a));
       // Aggregate radiance has no single optical endpoint. Negative dominance
       // is the private already-reconstructed signal; TAA must not reuse it again.
       if all(p<textureDimensions(optical_motion)){textureStore(optical_motion,vec2i(p),vec4f(0.0,0.0,-1.0,1.0));}
     }
   }
 }
 if fresh{localSlot=atomicAdd(&wgFresh,1u);}
 workgroupBarrier();
 let cap=min(cfg.batch.z,arrayLength(&tiles));
 if lid==0u{
   let px=atomicLoad(&wgPixels);let work=atomicLoad(&wgFresh);
   if px>0u{
     atomicAdd(&count[1],px);atomicAdd(&count[3],px-work);
     wgBase=atomicAdd(&count[0],work);
     let admitted=min(work,cap-min(cap,wgBase));
     if admitted<work{atomicAdd(&count[2],work-admitted);}
   }
 }
 workgroupBarrier();
 if fresh{
   if wgBase+localSlot<cap{tiles[wgBase+localSlot]=(p.y<<16u)|p.x;}
   else if slot>0u{let hi=history_receiver_index(slot,p);history[hi].meanCount=vec4f(0.0);history[hi].pilotMeanCount=vec4f(0.0);}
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
 let n=min(admitted-min(admitted,cfg.batch.x),cfg.batch.y);
 args[0]=(n+31u)/32u;args[1]=1u;args[2]=1u;args[3]=n;
 args[4]=(n+63u)/64u;args[5]=1u;args[6]=1u;args[7]=n;
 if arrayLength(&args)>8u{args[8]=u32(n>0u);args[9]=1u;args[10]=1u;args[11]=0u;}
 if cfg.batch.x==0u{atomicAdd(&pending[0],count[2]);atomicAdd(&pending[3],count[3]);}
}
`;
/** Actual receiver identity per current view; both producer and sink derive
 * the same packed source pixel key even when shared scratch lanes are reused.
 * Domain and sample ordinal are supplied by GlassReceiverBatch (glass,0).
 * This is identity only: it does not select the physical BSDF/RNG. */
export const GLASS_RECEIVER_PIXEL_KEY_WGSL=/* wgsl */`
fn glass_receiver_key(lane:u32)->u32{return tiles[cfg.batch.x+lane];}
fn glass_pixel(lane:u32)->vec2u{
 let packed=glass_receiver_key(lane);
 return vec2u(packed&65535u,packed>>16u);
}
`;
const PIXEL=GLASS_RECEIVER_PIXEL_KEY_WGSL;
function glassSecondarySeedWgsl(candidate:boolean){return PARAMS+GI_SCENE_RAY_WGSL+(candidate?RESIDENT_CLUSTER_WGSL+VIEW_GEOMETRY_WGSL+GPU_INSTANCE_RECORD_WGSL:"")+/* wgsl */`
@group(0) @binding(1) var depth:texture_depth_2d;
@group(0) @binding(2) var<storage,read> tiles:array<u32>;
@group(0) @binding(3) var<uniform> args:vec4u;
@group(0) @binding(4) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(5) var<storage,read_write> origins:array<vec4f>;
${candidate?`
@group(0) @binding(6) var gbuf:texture_2d<u32>;
@group(0) @binding(7) var<storage,read> descriptors:array<u32>;
@group(0) @binding(8) var<storage,read> ordinals:array<u32>;
@group(0) @binding(9) var<storage,read> source_instances:array<EEngineInstanceRecord>;
@group(0) @binding(10) var<storage,read> spawn_rows:array<vec4u>;
@group(0) @binding(11) var<storage,read_write> candidates:array<vec4u>;
fn candidate_key_less(a:vec3u,b:vec3u)->bool{
 return a.x<b.x||(a.x==b.x&&(a.y<b.y||(a.y==b.y&&a.z<b.z)));
}
// A hint, not a visibility or geometry result. The current world closest
// traversal re-intersects the actual packed primitive and visits all possible
// nearer/equal/unknown candidates. Never use raster depth as an intersection.
fn glass_screen_candidate(p:vec2u)->vec4u{
 let key=view_geometry_key_decode(textureLoad(gbuf,vec2i(p),0).zw);
 if !key.valid||key.instance_slot>=arrayLength(&ordinals)||key.instance_slot>=arrayLength(&source_instances)||arrayLength(&descriptors)<4u{return vec4u(0u);}
 let ordinal=ordinals[key.instance_slot];let instance=source_instances[key.instance_slot];
 if ordinal>=0x0fffffffu||!eengine_instance_active(instance)||!eengine_instance_virtual_geometry(instance)||
   (instance.flags&${GPU_INSTANCE_FLAGS.Transparent}u)==0u||
   (instance.flags&${GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.ImpostorProxyFollower|GPU_INSTANCE_FLAGS.ForceImpostor}u)!=0u||
   key.descriptor_slot>=descriptors[0]{return vec4u(0u);}
 let metaAt=descriptors[2]+key.descriptor_slot*COLD_CLUSTER_META_WORDS;
 let hotAt=key.descriptor_slot*HOT_RASTER_CLUSTER_WORDS;
 if metaAt+3u>=arrayLength(&descriptors)||hotAt+7u>=arrayLength(&descriptors){return vec4u(0u);}
 let cluster=cold_cluster_meta_read(&descriptors,key.descriptor_slot);
 let product=eengine_instance_product_table_slot(instance);
 if cluster.generation==0u||cold_cluster_product(cluster)!=product||key.primitive>=hot_raster_triangle_count(hot_raster_cluster_read(&descriptors,key.descriptor_slot)){return vec4u(0u);}
 let wanted=vec3u(product,eengine_instance_geometry_generation(instance),cluster.cluster_id);
 var lo=0u;var hi=arrayLength(&spawn_rows)/2u;
 while lo<hi{let mid=lo+((hi-lo)>>1u);if candidate_key_less(spawn_rows[mid*2u].xyz,wanted){lo=mid+1u;}else{hi=mid;}}
 if lo>=arrayLength(&spawn_rows)/2u{return vec4u(0u);}
 let k=spawn_rows[lo*2u];let row=spawn_rows[lo*2u+1u];
 if any(k.xyz!=wanted)||k.w!=instance.geometry_record_index||key.primitive>=row.z||row.x>=0x07ffffffu||row.y>=0x02000000u||row.w==0xffffffffu{return vec4u(0u);}
 return vec4u(ordinal,row.x,row.y,key.primitive+1u);
}
`:""}
`+PIXEL+/* wgsl */`
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=arrayLength(&rays){return;}
 var invalid:GiSceneRay;rays[i]=invalid;origins[i]=vec4f(0);
 ${candidate?"if i>=arrayLength(&candidates){return;} candidates[i]=vec4u(0u);":""}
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
 ${candidate?"candidates[i]=glass_screen_candidate(p);":""}
}
`;}
export const GLASS_SECONDARY_SEED=glassSecondarySeedWgsl(false);
export const GLASS_SECONDARY_SEED_CANDIDATE=glassSecondarySeedWgsl(true);
function glassSecondaryQualifyWgsl(compact:boolean){return PARAMS+GI_SCENE_RAY_WGSL+GI_SECONDARY_MATERIAL_WGSL+AUTHORED_SPECULAR_NORMAL_WGSL+RESIDENT_CLUSTER_WGSL+VIEW_GEOMETRY_WGSL+GPU_INSTANCE_RECORD_WGSL+/* wgsl */`
@group(0) @binding(1) var depth:texture_depth_2d;
@group(0) @binding(2) var<storage,read> tiles:array<u32>;
@group(0) @binding(3) var<uniform> args:vec4u;
@group(0) @binding(4) var<storage,read> rays:array<GiSceneRay>;
${compact?"@group(0) @binding(5) var<storage,read_write> hits:array<u32>; @group(0) @binding(6) var<storage,read_write> exact:array<u32>;":"@group(0) @binding(5) var<storage,read_write> hits:array<GiSceneHit>; @group(0) @binding(6) var<storage,read_write> exact:array<GiSecondaryMaterial>;"}
${compact?giCompactFactArenaWgsl("hits",true)+giCompactMaterialArenaWgsl("exact",true):""}
@group(0) @binding(7) var gbuf:texture_2d<u32>;
@group(0) @binding(8) var<storage,read> descriptors:array<u32>;
@group(0) @binding(9) var<storage,read> ordinals:array<u32>;
@group(0) @binding(10) var<storage,read> source_instances:array<EEngineInstanceRecord>;
`+PIXEL+/* wgsl */`
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=args.w${compact?"||i>=gi_compact_hit_capacity()||i>=gi_compact_material_capacity()":""}{return;}let p=glass_pixel(i);if any(p>=cfg.dims.xy){return;}
 let z=textureLoad(depth,vec2i(p),0);if !(z>0.0&&z<=1.0){return;}
 let g=textureLoad(gbuf,vec2i(p),0);let key=view_geometry_key_decode(g.zw);
 ${compact?"var hit=gi_compact_fact_load(i,gi_compact_hit_capacity());let geometric=gi_compact_geometric_load(i,gi_compact_hit_capacity());var m=gi_compact_material_load(i);":"let hit=hits[i];let m=exact[i];"}
 // Invalid primary records already fail closed. The work vector is no longer
 // consumed as geometry on this route; retain qualification provenance without
 // changing any accepted hit, exact material, tolerance or spawned transport.
 var why=0u;var expected=0u;var depthPair=vec2u(0u);
 if !key.valid{why=1u;}
 else if hit.identity.x!=1u{why=2u;expected=hit.work.w;}
 else if m.energy.w!=1.0${compact?"||geometric.w==0.0||!(dot(rays[i].directionFar.xyz,rays[i].directionFar.xyz)>1.0e-20&&dot(rays[i].directionFar.xyz,rays[i].directionFar.xyz)<1.0e20)||!gi_compact_material_extension_valid(i)":""}{why=3u;expected=bitcast<u32>(m.energy.w);}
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
  // Actual same-command Native raster source independently verified its
  // current retained triangle/pixel/depth above. Never require a second
  // fixed-ULP projection equality of that same certified local source.
  let source_depth_proved = (hit.work.w & 0xa0000000u) != 0u;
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
  ${compact?`hit.work=vec4u(pair,expected,0x474c0000u|((hit.identity.x&255u)<<8u)|why);hit.identity.x=2u;m.energy.w=0.0;
  gi_compact_fact_put(i*20u,hit.identity);gi_compact_fact_put(i*20u+16u,hit.work);gi_compact_material_put4(i*24u+20u,m.energy);`:`hits[i].work=vec4u(pair,expected,0x474c0000u|((hit.identity.x&255u)<<8u)|why);
  hits[i].identity.x=2u;exact[i].energy.w=0.0;`}return;
 }
 let facing=normalize(${compact?"geometric.xyz":"hit.attributes.geometric.xyz"});
 let wi=-rays[i].directionFar.xyz;
 var mapped=glass_decode_oct(g.x);
 if dot(mapped,facing)<0.0{mapped=-mapped;}
 if dot(facing,wi)>0.0{mapped=ee_authored_valid_specular_normal(facing,wi,mapped);}
 if dot(mapped,wi)<=0.0{
  ${compact?`hit.work=vec4u(g.zw,bitcast<u32>(dot(mapped,wi)),0x474c010fu);hit.identity.x=2u;m.energy.w=0.0;
  gi_compact_fact_put(i*20u,hit.identity);gi_compact_fact_put(i*20u+16u,hit.work);gi_compact_material_put4(i*24u+20u,m.energy);`:`hits[i].work=vec4u(g.zw,bitcast<u32>(dot(mapped,wi)),0x474c010fu);
  hits[i].identity.x=2u;exact[i].energy.w=0.0;`}return;
 }
 // Only the actual raster-authenticated normal changes. Compact extension
 // owner mapping, geometric fact, all other physical closure words and arena
 // footer remain unchanged.
 ${compact?"gi_compact_material_put4(i*24u+8u,vec4f(mapped,m.normal.w));":"exact[i].normal=vec4f(mapped,m.normal.w);"}
}
`;}
export const GLASS_SECONDARY_QUALIFY=glassSecondaryQualifyWgsl(false);
export const GLASS_SECONDARY_QUALIFY_COMPACT=glassSecondaryQualifyWgsl(true);

function glass_secondary_apply(withHistory:boolean){return PARAMS+GI_OPTICAL_SAMPLE_WGSL+VIEW_GEOMETRY_WGSL+GPU_INSTANCE_RECORD_WGSL+/* wgsl */`
@group(0) @binding(1) var depth:texture_depth_2d;
@group(0) @binding(2) var<storage,read> tiles:array<u32>;
@group(0) @binding(3) var<uniform> args:vec4u;
@group(0) @binding(4) var<storage,read> outgoing:array<vec4f>;
@group(0) @binding(5) var output_hdr:texture_storage_2d<rgba16float,write>;
@group(0) @binding(6) var opaque_hdr:texture_2d<f32>;
@group(0) @binding(7) var<storage,read_write> pending:array<atomic<u32>>;
@group(0) @binding(8) var<uniform> tailArgs:vec4u;
@group(0) @binding(9) var optical_motion:texture_storage_2d<rgba16float,write>;
@group(0) @binding(10) var glass_gbuf:texture_2d<u32>;
@group(0) @binding(11) var<storage,read> raster_instances:array<EEngineInstanceRecord>;
@group(0) @binding(12) var<storage,read> world_instances:array<EEngineInstanceRecord>;
`+(withHistory?STATIC_HISTORY+/* wgsl */`
@group(0) @binding(13) var<storage,read> directory:array<u32>;
@group(0) @binding(14) var<storage,read_write> history:array<GlassStaticHistory>;
fn glass_history_resolve(p:vec2u,li:vec4f,valid:bool)->vec3f{
 let slot=directory[history_tile_index(p)];
 if slot==0u{return li.xyz;}
 let id=history_receiver_index(slot,p);
 if !valid{history[id].meanCount=vec4f(0.0);history[id].pilotMeanCount=vec4f(0.0);return li.xyz;}
 let key=textureLoad(glass_gbuf,vec2i(p),0);let z=textureLoad(depth,vec2i(p),0);
 var old=history[id];
 if !glass_history_compatible(old,key,z){old=GlassStaticHistory(vec4f(0.0),key,vec4f(li.xyz,1.0),vec4f(0.0,0.0,0.0,z));history[id]=old;return li.xyz;}
 if glass_history_pilot(old,p){
   let n=min(old.pilotMeanCount.w+1.0,256.0);
   let delta=li.xyz-old.pilotMeanCount.xyz;let mean=old.pilotMeanCount.xyz+delta/n;
   let variance=max(vec3f(0.0),old.pilotVarianceDepth.rgb+(delta*(li.xyz-mean)-old.pilotVarianceDepth.rgb)/n);
   if !glass_history_finite(mean)||!glass_history_finite(variance){history[id]=GlassStaticHistory(vec4f(0.0),key,vec4f(li.xyz,1.0),vec4f(0.0,0.0,0.0,z));return li.xyz;}
   old.pilotMeanCount=vec4f(mean,n);old.pilotVarianceDepth=vec4f(variance,z);
   history[id]=old;
   // Pilot RGB is shown only before the first production observation, and
   // never contributes to the production sample mean.
   return select(li.xyz,old.meanCount.rgb,old.meanCount.w>0.0);
 }
 let n=min(old.meanCount.w+1.0,256.0);
 let mean=old.meanCount.xyz+(li.xyz-old.meanCount.xyz)/n;
 if !glass_history_finite(mean){history[id]=GlassStaticHistory(vec4f(0.0),key,vec4f(li.xyz,1.0),vec4f(0.0,0.0,0.0,z));return li.xyz;}
 old.meanCount=vec4f(mean,n);history[id]=old;return mean;
}
fn glass_history_aggregate(p:vec2u)->bool{
 let slot=directory[history_tile_index(p)];if slot==0u{return false;}
 let h=history[history_receiver_index(slot,p)];
 // Once the independent production stream exists, even on pilot frames
 // there is no claim that its published mean is the latest endpoint.
 return h.meanCount.w>0.0;
}
`:/* wgsl */`
fn glass_history_resolve(p:vec2u,li:vec4f,valid:bool)->vec3f{return li.xyz;}
fn glass_history_aggregate(p:vec2u)->bool{return false;}
`)+PIXEL+/* wgsl */`
fn optical_uv(clip:vec4f)->vec3f{
 if !(clip.w>0.0&&all(abs(clip)<=vec4f(3.402823466e38))){return vec3f(0.0);}
 return vec3f(clip.xy/clip.w*vec2f(0.5,-0.5)+0.5,1.0);
}
fn glass_optical_guide(p:vec2u,i:u32,li:vec3f)->vec4f{
 let n=cfg.batch.y; // same logical lane count as the shared path owner
 if (cfg.batch.w&7u)!=3u||arrayLength(&outgoing)<GI_OPTICAL_SAMPLE_BANKS*n||i>=n{return vec4f(0.0);}
 let first=outgoing[gi_optical_sample_index(1u,n,i)];let normal=outgoing[gi_optical_sample_index(2u,n,i)];
 let local=outgoing[gi_optical_sample_index(3u,n,i)];let endpoint=outgoing[gi_optical_sample_index(4u,n,i)];
 if !(first.w>=1.0&&first.w<=4.0&&normal.w>0.0&&endpoint.w>=1.0){return vec4f(0.0);}
 let depth=u32(endpoint.w)>>2u;let kind=u32(endpoint.w)&3u;
 let key=view_geometry_key_decode(textureLoad(glass_gbuf,vec2i(p),0).zw);
 if !key.valid||key.instance_slot>=arrayLength(&raster_instances){return vec4f(0.0,0.0,0.0,1.0);}
 let receiver=raster_instances[key.instance_slot];
 if !eengine_instance_active(receiver)||!eengine_instance_motion_valid(receiver)||(receiver.flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u{return vec4f(0.0,0.0,0.0,1.0);}
 let oldPoint=(eengine_instance_previous_from_current(receiver)*vec4f(first.xyz,1.0)).xyz;
 var oldEndpoint=endpoint.xyz;var pointW=0.0;
 if kind==GI_OPTICAL_ENDPOINT_SURFACE{
   let id=bitcast<vec4u>(outgoing[gi_optical_sample_index(5u,n,i)]);
   if id.x>=arrayLength(&world_instances){return vec4f(0.0,0.0,0.0,1.0);}
   let endOwner=world_instances[id.x];
   if !eengine_instance_active(endOwner)||!eengine_instance_motion_valid(endOwner)||
      endOwner.product_table_slot!=id.y||eengine_instance_geometry_generation(endOwner)!=id.z||
      (endOwner.flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u{return vec4f(0.0,0.0,0.0,1.0);}
   oldEndpoint=(eengine_instance_previous_from_current(endOwner)*vec4f(endpoint.xyz,1.0)).xyz;
   pointW=1.0;
 }else if kind!=GI_OPTICAL_ENDPOINT_ENVIRONMENT{return vec4f(0.0);}
 let currUV=(vec2f(p)+0.5)/vec2f(cfg.dims.xy);
 let curSurface=optical_uv(cfg.vp*vec4f(first.xyz,1.0));let prevSurface=optical_uv(cfg.prevVP*vec4f(oldPoint,1.0));
 if curSurface.z==0.0||prevSurface.z==0.0{return vec4f(0.0,0.0,0.0,1.0);}
 let currentEnd=optical_uv(cfg.vp*vec4f(endpoint.xyz,pointW));let prevEnd=optical_uv(cfg.prevVP*vec4f(oldEndpoint,pointW));
 // Rough/transmitted/multiple-event paths do not have a mirror
 // correspondence. Actual endpoint-vs-receiver displacement is only a
 // reconstruction rejection signal, never a substitute virtual velocity.
 var react=0.0;
 if currentEnd.z==1.0&&prevEnd.z==1.0{
   let mismatch=(currentEnd.xy-prevEnd.xy)-(curSurface.xy-prevSurface.xy);
   react=clamp(length(mismatch*vec2f(cfg.dims.xy)),0.0,1.0);
 }else if !all(oldEndpoint==endpoint.xyz)||!all(oldPoint==first.xyz){react=1.0;}
 // A single exact delta reflection whose actual shading normal equals the
 // geometric face and whose receiver did not transform can use its true
 // reflected endpoint. Reject all other paths (including refraction) from
 // the explicit virtual correspondence, even if they happen to look similar.
 if u32(first.w)==GI_OPTICAL_REFLECT_DELTA&&kind==GI_OPTICAL_ENDPOINT_SURFACE&&depth==1u&&local.w==1.0&&eengine_instance_motion_identity(receiver){
   let tail=li-local.rgb;
   if all(tail>=vec3f(0.0)){
     let N=normal.xyz;
     let cv=endpoint.xyz-2.0*N*dot(endpoint.xyz-first.xyz,N);
     let pv=oldEndpoint-2.0*N*dot(oldEndpoint-first.xyz,N);
     let current=optical_uv(cfg.vp*vec4f(cv,1.0));let previous=optical_uv(cfg.prevVP*vec4f(pv,1.0));
     let pp=current.xy*vec2f(cfg.dims.xy);
     if current.z==1.0&&previous.z==1.0&&all(pp>=vec2f(p))&&all(pp<vec2f(p)+1.0)&&all(previous.xy>=vec2f(0.0))&&all(previous.xy<=vec2f(1.0)){
       let lum=vec3f(0.2126,0.7152,0.0722);let sum=dot(li,lum);
       if sum>0.0{
         let dominance=clamp(dot(tail,lum)/sum,0.0,1.0);
         return vec4f(currUV-previous.xy,dominance,1.0-dominance);
       }
     }
   }
 }
 return vec4f(0.0,0.0,0.0,react);
}
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;
 if i==0u&&tailArgs.w>0u{atomicAdd(&pending[2],tailArgs.w);}
 if i>=args.w{return;}let p=glass_pixel(i);if any(p>=cfg.dims.xy){return;}
 let z=textureLoad(depth,vec2i(p),0);if !(z>0.0&&z<=1.0){return;}
 if i>=arrayLength(&outgoing){let unused=glass_history_resolve(p,vec4f(0.0),false);atomicAdd(&pending[0],1u);return;}
 let li=outgoing[i];if (li.w!=2.0&&li.w!=3.0)||!all(li.xyz>=vec3f(0))||!all(li.xyz<=vec3f(3.402823466e38)){let unused=glass_history_resolve(p,li,false);atomicAdd(&pending[0],1u);return;}
 let provisional=li.w==3.0;
 // A reconstructed incident is a real current completed sample, but not the
 // independent exact observation required by the sparse pilot/production mean.
 let resolved=glass_history_resolve(p,li,!provisional);
 let exposed=resolved*cfg.camera.w;
 if !(cfg.camera.w>0.0&&cfg.camera.w<=3.402823466e38&&all(exposed>=vec3f(0.0))&&all(exposed<=vec3f(65504.0))){
   let unused=glass_history_resolve(p,li,false);atomicAdd(&pending[0],1u);return;
 }
 atomicAdd(&pending[1],1u);
 if provisional{atomicAdd(&pending[4],1u);}
 textureStore(output_hdr,vec2i(p),vec4f(exposed,textureLoad(opaque_hdr,vec2i(p),0).a));
 if all(p<textureDimensions(optical_motion)){
   // A true optical endpoint proves geometry, not a current directional
   // radiance value. Until the field owns qualified signal motion and
   // invalidation, provisional observations must not claim virtual motion.
   var signal=vec4f(0.0,0.0,-1.0,1.0);
   if provisional{signal=vec4f(0.0,0.0,0.0,1.0);}
   else if !glass_history_aggregate(p){signal=glass_optical_guide(p,i,li.xyz);}
   textureStore(optical_motion,vec2i(p),signal);
 }
}
`;}
export const GLASS_SECONDARY_APPLY=glass_secondary_apply(false);
export const GLASS_SECONDARY_APPLY_HISTORY=glass_secondary_apply(true);

/** Before actual Native material eval, compact only true same-source
 * raster/world primitive disagreements. The retained world replay must
 * independently prove the exact shared edge, not accept this marker. */
function glassSecondarySeamMarkWgsl(compact:boolean){return PARAMS+GI_SCENE_RAY_WGSL+RESIDENT_CLUSTER_WGSL+VIEW_GEOMETRY_WGSL+GPU_INSTANCE_RECORD_WGSL+/* wgsl */`
@group(0) @binding(1) var depth:texture_depth_2d;
@group(0) @binding(2) var<storage,read> tiles:array<u32>;
@group(0) @binding(3) var<uniform> args:vec4u;
@group(0) @binding(4) var<storage,read> rays:array<GiSceneRay>;
${compact?"@group(0) @binding(5) var<storage,read> hits:array<u32>;":"@group(0) @binding(5) var<storage,read> hits:array<GiSceneHit>;"}
${compact?giCompactFactArenaWgsl("hits"):""}
@group(0) @binding(6) var gbuf:texture_2d<u32>;
@group(0) @binding(7) var<storage,read> descriptors:array<u32>;
@group(0) @binding(8) var<storage,read> ordinals:array<u32>;
@group(0) @binding(9) var<storage,read> source_instances:array<EEngineInstanceRecord>;
@group(0) @binding(10) var<storage,read_write> seam_map:array<u32>;
@group(0) @binding(11) var<storage,read_write> seam_args:array<atomic<u32>>;
@group(0) @binding(12) var<storage,read_write> seam_pixels:array<vec4u>;
`+PIXEL+/* wgsl */`
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=args.w||i>=${compact?"gi_compact_hit_capacity()":"arrayLength(&hits)"}||i>=arrayLength(&rays)||i>=0x01000000u{return;}
 let p=glass_pixel(i);if any(p>=cfg.dims.xy)||any(p>=vec2u(65536u)){return;}
 let z=textureLoad(depth,vec2i(p),0);if !(z>0.0&&z<=1.0){return;}
 let g=textureLoad(gbuf,vec2i(p),0);let key=view_geometry_key_decode(g.zw);let hit=${compact?"gi_compact_fact_load(i,gi_compact_hit_capacity())":"hits[i]"};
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
  // A local current raster producer proved this exact source and
  // depth already; seam repair must not overwrite its Native prefill.
  if samePrimitive&&(oldDepthQualified||(hit.work.w&0x20000000u)!=0u){return;}
 }else if (source.flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u||hot.tri_word>=0x40000000u{
  return;
 }
 let slot=atomicAdd(&seam_args[3],1u);if slot>=arrayLength(&seam_map)||slot*2u+1u>=arrayLength(&seam_pixels){return;}
 seam_map[slot]=i|(key.primitive<<24u);
 seam_pixels[slot*2u]=vec4u(p.x|(p.y<<16u),desc.cluster_id,wantedOrdinal,(hot.tri_word&0x3fffffffu)|(hot_raster_bank(hot)<<30u));
 seam_pixels[slot*2u+1u]=vec4u(wantedProduct,wantedGen,source.material_handle,source.flags);
 atomicMax(&seam_args[0],(slot+64u)/64u);
}
`;}
export const GLASS_SECONDARY_SEAM_MARK=glassSecondarySeamMarkWgsl(false);
export const GLASS_SECONDARY_SEAM_MARK_COMPACT=glassSecondarySeamMarkWgsl(true);

/** Actual current, independent roles; no prior RGB and no proof from a single
 * favorable sample. Read only after the initial full solver/apply has finished. */
export const GLASS_ADAPTIVE_PILOT_PUBLISH=PARAMS+GI_OPTICAL_SAMPLE_WGSL+ADAPTIVE_RECORD+PIXEL+/* wgsl */`
@group(0) @binding(2) var<storage,read> tiles:array<u32>;
@group(0) @binding(3) var<uniform> args:vec4u;
@group(0) @binding(4) var<storage,read> outgoing:array<vec4f>;
@group(0) @binding(5) var<storage,read_write> records:array<GlassPilotCell>;
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;let n=cfg.batch.y;
 if i>=args.w||i>=n||arrayLength(&outgoing)<9u*n{return;}
 let p=glass_pixel(i);let q=p&vec2u(1u);let cell=glass_cell_index(p);
 if cell>=arrayLength(&records){return;}
 let li=outgoing[i];
 if li.w!=2.0||!glass_pilot_rgb(li.rgb){return;}
 if all(q==vec2u(1u)){
   // Production RGB is independent of the qualification stream. No amplitude
   // selection: its valid completed mixed-lobe sample contributes as drawn.
   records[cell].production=vec4f(li.rgb,glass_pilot_stamp());return;
 }
 if !all(q==vec2u(0u)){return;}
 let first=outgoing[gi_optical_sample_index(1u,n,i)];
 let endpoint=outgoing[gi_optical_sample_index(6u,n,i)];
 let identity=bitcast<vec4u>(outgoing[gi_optical_sample_index(7u,n,i)]);
 let normal=outgoing[gi_optical_sample_index(8u,n,i)];
 if first.w!=f32(GI_OPTICAL_TRANSMIT_CONTINUOUS)&&first.w!=f32(GI_OPTICAL_REFLECT_CONTINUOUS){return;}
 if endpoint.w!=1.0||normal.w!=1.0||!all(abs(first.xyz)<=vec3f(3.402823466e38))||
 !all(abs(endpoint.xyz)<=vec3f(3.402823466e38))||!(dot(normal.xyz,normal.xyz)>0.99&&dot(normal.xyz,normal.xyz)<1.01){return;}
 records[cell].first=first;records[cell].endpoint=endpoint;records[cell].identity=identity;records[cell].normal=normal;
 records[cell].qualification=vec4f(li.rgb,glass_pilot_stamp());
}
`;

export const GLASS_ADAPTIVE_REPAIR=PARAMS+VIEW_GEOMETRY_WGSL+GPU_INSTANCE_RECORD_WGSL+RESIDENT_CLUSTER_WGSL+ADAPTIVE_MATERIAL+ADAPTIVE_RECORD+/* wgsl */`
@group(0) @binding(1) var depth:texture_depth_2d;
@group(0) @binding(2) var<storage,read_write> tiles:array<u32>;
@group(0) @binding(3) var<storage,read_write> count:array<atomic<u32>>;
@group(0) @binding(4) var glass_gbuf:texture_2d<u32>;
@group(0) @binding(5) var<storage,read> raster_instances:array<EEngineInstanceRecord>;
@group(0) @binding(6) var<storage,read> uniform_slots:array<u32>;
@group(0) @binding(7) var<storage,read> records:array<GlassPilotCell>;
@group(0) @binding(8) var opaque_depth:texture_depth_2d;
@group(0) @binding(9) var opaque_hdr:texture_2d<f32>;
@group(0) @binding(10) var output_hdr:texture_storage_2d<rgba16float,write>;
@group(0) @binding(11) var optical_motion:texture_storage_2d<rgba16float,write>;
@group(0) @binding(12) var<storage,read> adaptive_descriptors:array<u32>;
var<workgroup> wgCount:atomic<u32>;
var<workgroup> wgReconstructed:atomic<u32>;
var<workgroup> wgBase:u32;
// Actual source support in the current opaque view. This is only a
// discontinuity guard for a provisional reconstruction, never a substitute
// for world closest visibility or an asserted follower endpoint.
fn opaque_support(p:vec3f,n:vec3f)->bool{
 let clip=cfg.vp*vec4f(p,1.0);if !(clip.w>0.0){return false;}
 let uv=clip.xy/clip.w*vec2f(0.5,-0.5)+0.5;
 let q=vec2i(floor(uv*vec2f(cfg.dims.xy)));
 if any(q<vec2i(1))||any(q+vec2i(1)>=vec2i(cfg.dims.xy)){return false;}
 let footprint=max(0.001,length(p-cfg.camera.xyz)*0.0005);
 // Camera background is only an independently current edge rejection
 // signal: never use its RGB as the reconstructed optical estimate.
 let centerColor=textureLoad(opaque_hdr,q,0).rgb;
 if !glass_pilot_rgb(centerColor){return false;}
 for(var y=-1;y<=1;y++){for(var x=-1;x<=1;x++){
   let c=q+vec2i(x,y);let z=textureLoad(opaque_depth,c,0);
   if !(z>0.0&&z<=1.0){return false;}
   let w=glass_world(vec2f(c)+0.5,z);
   let color=textureLoad(opaque_hdr,c,0).rgb;
   if abs(dot(w-p,n))>footprint||!glass_pilot_rgb(color)||
      any(abs(color-centerColor)>max(max(color,centerColor)*0.06,vec3f(1e-6))){return false;}
 }}
 return true;
}
fn reconstruct(p:vec2u)->vec4f{
 let g=textureLoad(glass_gbuf,vec2i(p),0);let z=textureLoad(depth,vec2i(p),0);
 let wp=glass_world(vec2f(p)+0.5,z);let n=glass_decode_oct(g.y);
 let at=vec2i(p/2u);let quadrant=vec2i(p&vec2u(1u));let step=select(vec2i(-1),vec2i(1),quadrant==vec2i(1));
 var mean=vec3f(0);var mean2=vec3f(0);var prod=vec3f(0);var endMean=vec3f(0);var endNormal=vec3f(0);
 var commonId=vec4u(0);var commonLobe=0.0;var referenceEnd=vec3f(0);
 let footprint=max(0.001,length(wp-cfg.camera.xyz)*0.0005);
 for(var y=0;y<=1;y++){for(var x=0;x<=1;x++){
   let cell=at+vec2i(x,y)*step;let q=cell*2;
   if any(q<vec2i(0))||any(q+vec2i(1)>=vec2i(cfg.dims.xy)){return vec4f(0);}
   // Every source pixel in all four strata stays on the same exact
   // raster primitive and frozen uniform optical closure.
   for(var uy=0;uy<=1;uy++){for(var ux=0;ux<=1;ux++){
     let v=q+vec2i(ux,uy);let vz=textureLoad(depth,v,0);
     if !(vz>0.0&&vz<=1.0)||any(textureLoad(glass_gbuf,v,0)!=g){return vec4f(0);}
     let vw=glass_world(vec2f(v)+0.5,vz);
     if abs(dot(vw-wp,n))>footprint{return vec4f(0);}
   }}
   let row=glass_cell_index(vec2u(q));if row>=arrayLength(&records){return vec4f(0);}
   let r=records[row];
   if r.qualification.w!=glass_pilot_stamp()||r.production.w!=glass_pilot_stamp()||r.endpoint.w!=1.0||r.normal.w!=1.0||
      !glass_pilot_rgb(r.qualification.rgb)||!glass_pilot_rgb(r.production.rgb){return vec4f(0);}
   if x==0&&y==0{commonId=r.identity;commonLobe=r.first.w;referenceEnd=r.endpoint.xyz;endNormal=r.normal.xyz;}
   if any(r.identity!=commonId)||r.first.w!=commonLobe||dot(endNormal,r.normal.xyz)<0.9999||
      abs(dot(r.endpoint.xyz-referenceEnd,endNormal))>max(0.001,length(referenceEnd-cfg.camera.xyz)*0.0005)||
      !opaque_support(r.endpoint.xyz,r.normal.xyz){return vec4f(0);}
   let qRgb=r.qualification.rgb;mean+=qRgb*0.25;mean2+=qRgb*qRgb*0.25;
   prod+=r.production.rgb*0.25;endMean+=r.endpoint.xyz*0.25;
 }}
 // Independent pilot spatial uncertainty: same longstanding 3% local
 // optical standard-error guard (not a new final quality threshold).
 let stderr=sqrt(max(vec3f(0),mean2-mean*mean)/3.0);
 if !all(stderr<=max(abs(mean)*0.03,vec3f(1e-7)))||!opaque_support(endMean,endNormal)||
 !glass_pilot_rgb(prod){return vec4f(0);}
 let exposed=prod*cfg.camera.w;
 if !(cfg.camera.w>0.0&&all(exposed>=vec3f(0))&&all(exposed<=vec3f(65504))){return vec4f(0);}
 return vec4f(exposed,1.0);
}
@compute @workgroup_size(8,8) fn main(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_id) local:vec3u,@builtin(local_invocation_index) lid:u32){
 if lid==0u{atomicStore(&wgCount,0u);atomicStore(&wgReconstructed,0u);wgBase=0u;}workgroupBarrier();
 let p=group.xy*8u+local.xy;var repair=false;var localSlot=0u;
 if all(p<cfg.dims.xy){
   let z=textureLoad(depth,vec2i(p),0);
   if z>0.0&&z<=1.0&&glass_pilot_role(p)==0u&&glass_uniform_receiver(p){
     let q=reconstruct(p);
     if q.w==1.0{
       textureStore(output_hdr,vec2i(p),vec4f(q.rgb,textureLoad(opaque_hdr,vec2i(p),0).a));
       if all(p<textureDimensions(optical_motion)){textureStore(optical_motion,vec2i(p),vec4f(0,0,0,1));}
       atomicAdd(&wgReconstructed,1u);
     }else{repair=true;localSlot=atomicAdd(&wgCount,1u);}
   }
 }
 workgroupBarrier();let cap=min(cfg.batch.z,arrayLength(&tiles));
 if lid==0u{
   let n=atomicLoad(&wgCount);let reused=atomicLoad(&wgReconstructed);
   if reused>0u{atomicAdd(&count[3],reused);}
   if n>0u{wgBase=atomicAdd(&count[0],n);let admitted=min(n,cap-min(cap,wgBase));if admitted<n{atomicAdd(&count[2],n-admitted);}}
 }
 workgroupBarrier();if repair&&wgBase+localSlot<cap{tiles[wgBase+localSlot]=(p.y<<16u)|p.x;}
}
`;
export const GLASS_ADAPTIVE_MERGE_COUNTS=/* wgsl */`
@group(0) @binding(0) var<storage,read> pilots:array<u32>;
@group(0) @binding(1) var<storage,read_write> total:array<u32>;
@compute @workgroup_size(1) fn main(){
 total[0]+=pilots[0];total[1]=pilots[1];total[2]+=pilots[2];
}
`;

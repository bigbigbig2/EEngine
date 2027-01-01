import { LIGHTING_BRDF_TYPES_WGSL, LIGHTING_BRDF_MATH_WGSL } from "../lighting_brdf.js";
import { DEFERRED_LOCAL_UNPACK_WGSL, OPAQUE_DEFERRED_FLAG_COAT, OPAQUE_DEFERRED_FLAG_CANOPY, OPAQUE_DEFERRED_FLAG_TRANSLUCENT } from "../deferred_surface_read.js";
import { CLOSURE_PIXEL_FLAG_SLAB2, SPARSE_CLOSURE_POOL_META_V4, SPARSE_CLOSURE_TILE_HEADER_V4 } from "../../gpu/SparseTileClosurePoolAbi.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { INCIDENT_BRDF_CONSTANTS_WGSL } from "./incident_source_math.js";
import { FINITE_SPECULAR_SAMPLING_WGSL } from "./finite_specular_sampling.js";

/** View-local finite reflection demand, not a second world query owner.
 * Actual current Native lobe, projected receiver footprint, and geometrical
 * identity determine representative density; exact mirror/Glass stay with
 * their independent existing producers. Shared entries are spatial
 * reconstruction candidates, never exact visibility or final radiance.
 * */
export const FINITE_SPECULAR_DEMAND_SETTINGS_BYTES=112;
export const FINITE_SPECULAR_DEMAND_HEADER_BYTES=16;
export const FINITE_SPECULAR_DEMAND_META_BYTES=32;
export const FINITE_SPECULAR_DEMAND_TILE_SIZE=8;
export const FINITE_SPECULAR_MAP_NONE=0xffffffff;
export const FINITE_SPECULAR_MAP_UNKNOWN=0xfffffffe;
export const FINITE_SPECULAR_MAP_DELTA=0xfffffffd;
export const FINITE_SPECULAR_MAP_ZERO=0xfffffffc;
export const FINITE_SPECULAR_MAP_PENDING=0xfffffffb;
export const FINITE_SPECULAR_PHASE_COUNT=16;
export const FINITE_SPECULAR_MAP_SHARED=0x80000000;
export const FINITE_SPECULAR_LANE_MASK=0x7fffffff;

/** Uniform 112 B: inverseVP 0..63; dims/frame/cap 64..79; cameraXYZ 80..91
 * (camera.w is unused); limits = {actual ray far, sequence bits as f32,
 * unused, unused} at 96..111. Use bitcast<u32>(limits.y) for sequence.
 * bindings: 0 params, 1 depth, 2 visibility, 3 RT0, 4 RT1, 5 RT2,
 * 6 actual sparse closure pool, 7 slot→published ordinal, 8 map r32uint,
 * 9 compact actual GiSceneRay (48 B), 10 meta (32 B), 11 atomic header (16 B).
 * Clear header before dispatch(ceil(width/8), ceil(height/8), 1).
 * header: actual positive ray requests incl overflow; overflow; unsupported /
 * unobserved samples; physical zero representative count. Size capacity from
 * actual prior demand, capped by allocation/binding limits, not a quality cutoff.
 * Exactly one out of 16 physical tiles in each complete 4x4 tile region
 * is active per committed sequence. Inactive receivers are PENDING, never
 * a physical zero or a new history sample. Each tile is visited once per cycle.
 */
export const FINITE_SPECULAR_DEMAND_WGSL=/* wgsl */`
${INCIDENT_BRDF_CONSTANTS_WGSL}
struct GpuPrimitiveTypeTable{direction:vec3f,color:vec3f,radius:f32,distance:f32}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${DEFERRED_LOCAL_UNPACK_WGSL}
${GI_SCENE_RAY_WGSL}
${FINITE_SPECULAR_SAMPLING_WGSL}
const FD_NONE=0xffffffffu;
const FD_UNKNOWN=0xfffffffeu;
const FD_DELTA=0xfffffffdu;
const FD_ZERO=0xfffffffcu;
const FD_PENDING=0xfffffffbu;
const FD_SHARED=0x80000000u;
struct FiniteDemandParams{
 inverseVP:mat4x4f,
 dims:vec4u,
 camera:vec4f,
 limits:vec4f,
}
struct FiniteDemandMeta{
 throughputPdf:vec4f, // GENERATING representative BRDF*cos/pdf and p_omega
 info:vec4u, // pixelLinear, sample status=2, side, conservative minimum reconnect distance as f32 bits
}
@group(0) @binding(0) var<uniform> p:FiniteDemandParams;
@group(0) @binding(1) var depth:texture_depth_2d;
@group(0) @binding(2) var visibility:texture_2d<u32>;
@group(0) @binding(3) var deferred_rt0:texture_2d<f32>;
@group(0) @binding(4) var deferred_rt1:texture_2d<f32>;
@group(0) @binding(5) var deferred_rt2:texture_2d<u32>;
@group(0) @binding(6) var<storage,read> deferred_closure_pool:array<vec4u>;
@group(0) @binding(7) var<storage,read> slotToOrdinal:array<u32>;
@group(0) @binding(8) var mapOut:texture_storage_2d<r32uint,write>;
@group(0) @binding(9) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(10) var<storage,read_write> metadata:array<FiniteDemandMeta>;
@group(0) @binding(11) var<storage,read_write> header:array<atomic<u32>,4>;
struct FiniteReceiver{
 posFootprint:vec4f, // actual world origin and one pixel world depth-plane chord
 geomViewDistance:vec4f,
 axisCone:vec4f, // reflected axis and conservative narrowest central half-angle
 lobeNormalAlpha:vec4f,
 lobeAxisAlpha:vec4f, // tangent of two anisotropic axes and larger alpha
 f0F90:vec4f,
 identity:vec4u, // raw key.x,y (no MRT bit), kind and current classification
}
var<workgroup> receiver:array<FiniteReceiver,64>;
var<workgroup> failCell:array<atomic<u32>,21>;
var<workgroup> reachCell:array<atomic<u32>,21>;
var<workgroup> laneMap:array<u32,64>;
fn fd_hash(x:u32)->u32{var h=x;h^=h>>16u;h*=0x7feb352du;h^=h>>15u;h*=0x846ca68bu;return h^(h>>16u);}
fn fd_random(x:u32)->f32{return (f32(fd_hash(x)>>9u)+0.5)*(1.0/8388608.0);}
fn fd_local(i:u32)->vec2u{return vec2u(i%8u,i/8u);}
fn fd_index(q:vec2u)->u32{return q.y*8u+q.x;}
fn fd_cell(q:vec2u,side:u32)->u32{
 if side==8u{return 0u;}
 if side==4u{return 1u+(q.y/4u)*2u+q.x/4u;}
 return 5u+(q.y/2u)*4u+q.x/2u;
}
// Deterministic cell permutation independent of generated BRDF directions.
// Missing representatives cause subdivision, never a fake supported sample.
fn fd_rep(q:vec2u,side:u32,seed:u32)->u32 {
 let phase=fd_hash(seed^(fd_cell(q,side)*0x9e3779b9u)^side)%(side*side);
 return fd_index((q/side)*side+vec2u(phase%side,phase/side));
}
fn fd_abs_finite(v:vec3f)->bool{return all(abs(v)<vec3f(3.402823466e38));}
fn fd_slab(pixel:vec2u)->ClosureSlab1Load {
 var s=ClosureSlab1Load(false,vec4u(0u),0u,0u,0u);
 if closure_pool_active(){s=closure_pool_load_slab1(pixel);}
 return s;
}
fn fd_read(pixel:vec2u)->FiniteReceiver {
 var r:FiniteReceiver;
 r.identity.w=FD_NONE;
 if any(pixel>=p.dims.xy){return r;}
 let xy=vec2i(pixel);
 let rt2=textureLoad(deferred_rt2,xy,0).xy;
 if !deferred_is_valid_pixel(rt2.y,p.dims.z){return r;}
 r.identity.w=FD_UNKNOWN;
 let key=textureLoad(visibility,xy,0).xy;
 let descriptor=key.y&0xffffffu;
 if key.x>=arrayLength(&slotToOrdinal)||descriptor==0u||descriptor==0xffffffu||slotToOrdinal[key.x]==0u{return r;}
 let s=fd_slab(pixel);
 // The host must schedule after the actual Native closure replay. If a
 // published bit has no resident record, that closure remains unresolved.
 if closure_pool_active(){
  let tiles=deferred_closure_pool[0u].x;
  let hidx=${SPARSE_CLOSURE_POOL_META_V4}u+((pixel.y>>3u)*tiles+(pixel.x>>3u))*${SPARSE_CLOSURE_TILE_HEADER_V4}u;
  if hidx>=arrayLength(&deferred_closure_pool){return r;}
  let hdr=deferred_closure_pool[hidx];
  let bit=((pixel.y&7u)<<3u)|(pixel.x&7u);
  if closure_mask_has_bit(hdr.x,hdr.y,bit)&&!s.valid{return r;}
  if s.valid&&(s.pixel_flags&${CLOSURE_PIXEL_FLAG_SLAB2}u)!=0u&&!closure_pool_load_slab2(s).valid{return r;}
 }
 let native=deferred_surface_unpack_local_with_s1(pixel,rt2,s);
 var m=native.material;m.opacity=1.0; // this producer is current opaque Native
 if closure_slab1_independent_delta(s){r.identity.w=FD_DELTA;return r;}
 // Complex closure support is not silently reduced to a base-only lobe.
 if (rt2.y&${OPAQUE_DEFERRED_FLAG_COAT|OPAQUE_DEFERRED_FLAG_CANOPY|OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u)!=0u{return r;}
 if m.thinFilmWeight!=0.0||m.fuzzWeight!=0.0||m.translucencyWeight!=0.0{return r;}
 if (!any(m.specularF0>vec3f(0.0)))&&(m.independentKind!=0u||m.specularF90==0.0) {
  r.identity.w=FD_ZERO;return r;
 }
 let z=textureLoad(depth,xy,0);
 if !(z>0.0&&z<=1.0){return r;}
 let uv=(vec2f(pixel)+0.5)/vec2f(p.dims.xy);
 let h=p.inverseVP*vec4f(uv.x*2.0-1.0,1.0-uv.y*2.0,z,1.0);
 let hx=h+p.inverseVP[0]*(2.0/f32(p.dims.x));
 let hy=h-p.inverseVP[1]*(2.0/f32(p.dims.y));
 let point=h.xyz/h.w;
 let footprint=max(length(hx.xyz/hx.w-point),length(hy.xyz/hy.w-point));
 let vraw=p.camera.xyz-point;
 let vdist=length(vraw);
 if !fd_abs_finite(point)||!(footprint>0.0&&footprint<3.402823466e38)||
    !(vdist>0.0&&vdist<3.402823466e38){return r;}
 let g=SurfaceGeometry(native.mapped_normal,native.geometry_normal,point,vraw/vdist);
 let f=fs_frame(m,g);
 if !f.valid{return r;}
 if !(dot(g.geometric_normal,g.view_direction)>0.0&&f.v.z>0.0){r.identity.w=FD_ZERO;return r;}
 // A GGX NDF has median half-angle atan(alpha); Beckmann has
 // atan(alpha*sqrt(ln 2)). The narrow view-projected reflection footprint
 // scales as cos(theta_v) near grazing. This is a sharing tolerance only,
 // NOT a roughness cutoff or proof of radiance band limitation.
 let alphaMin=min(f.a.x,f.a.y);
 let k=select(1.0,0.8325546112,f.kind==2u);
 let cone=2.0*atan(alphaMin*k)*f.v.z;
 if !(cone>0.0){return r;}
 r.posFootprint=vec4f(point,footprint);
 r.geomViewDistance=vec4f(g.geometric_normal,vdist);
 r.axisCone=vec4f(reflect(-g.view_direction,f.n),cone);
 r.lobeNormalAlpha=vec4f(f.n,alphaMin);
 r.lobeAxisAlpha=vec4f(f.t,max(f.a.x,f.a.y));
 r.f0F90=vec4f(m.specularF0,m.specularF90);
 r.identity=vec4u(key.x,key.y&0x7fffffffu,f.kind,1u);
 return r;
}
// Eligibility is determined BEFORE sampling. No selected hit, brightness,
// or stochastic direction can increase/decrease a cell's sampling support.
fn fd_compatible(a:FiniteReceiver,b:FiniteReceiver,side:u32)->bool{
 if a.identity.w!=1u||b.identity.w!=1u||any(a.identity.xyz!=b.identity.xyz){return false;}
 let ng0=a.geomViewDistance.xyz;let ng1=b.geomViewDistance.xyz;
 if dot(ng0,ng1)<0.999{return false;}
 let d=a.posFootprint.xyz-b.posFootprint.xyz;
 let chord=length(d);
 let numeric=max(1e-5,2e-6*max(length(a.posFootprint.xyz),length(b.posFootprint.xyz)));
 let planeTol=numeric+0.01*chord;
 if max(abs(dot(d,ng0)),abs(dot(d,ng1)))>planeTol{return false;}
 let cone=min(a.axisCone.w,b.axisCone.w);
 let footprintAngle=f32(side)*max(a.posFootprint.w/a.geomViewDistance.w,b.posFootprint.w/b.geomViewDistance.w);
 // Angular differences must be small relative to the actual narrower
 // projected BRDF footprint (not a fixed view direction or roughness).
 let budget=0.25*cone;
 if footprintAngle>budget||length(a.axisCone.xyz-b.axisCone.xyz)>budget||
    length(a.lobeNormalAlpha.xyz-b.lobeNormalAlpha.xyz)>budget*0.5{return false;}
 if max(a.lobeNormalAlpha.w,b.lobeNormalAlpha.w)>1.125*min(a.lobeNormalAlpha.w,b.lobeNormalAlpha.w)||
    max(a.lobeAxisAlpha.w,b.lobeAxisAlpha.w)>1.125*min(a.lobeAxisAlpha.w,b.lobeAxisAlpha.w){return false;}
 if max(a.lobeAxisAlpha.w/a.lobeNormalAlpha.w,b.lobeAxisAlpha.w/b.lobeNormalAlpha.w)>1.001&&
    abs(dot(a.lobeAxisAlpha.xyz,b.lobeAxisAlpha.xyz))<0.995{return false;}
 if any(abs(a.f0F90-b.f0F90)>vec4f(0.04)){return false;}
 return true;
}
fn fd_test_cell(q:vec2u,i:u32,side:u32,seed:u32){
 let cell=fd_cell(q,side);
 let rep=fd_rep(q,side,seed);
 let a=receiver[i];let b=receiver[rep];
 if !fd_compatible(a,b,side){atomicOr(&failCell[cell],1u);return;}
 // A near hit may lie in a materially different parallax/visibility
 // support even on a perfectly planar receiver. Publish minimum supported
 // hit distance for *later* reconstruction eligibility. A real connection
 // still must be checked there; this is not a visibility certificate.
 let chord=distance(a.posFootprint.xyz,b.posFootprint.xyz)+max(a.posFootprint.w,b.posFootprint.w);
 let angle=0.25*min(a.axisCone.w,b.axisCone.w);
 let reach=chord/max(1e-12,tan(angle));
 if !(reach>=0.0&&reach<3.402823466e38){atomicOr(&failCell[cell],1u);return;}
 atomicMax(&reachCell[cell],bitcast<u32>(reach));
}
fn fd_write(pixel:vec2u,v:u32){textureStore(mapOut,vec2i(pixel),vec4u(v,0u,0u,0u));}
fn fd_generate(pixel:vec2u,r:FiniteReceiver,side:u32,reach:u32,seed:u32)->u32{
 let rt2=textureLoad(deferred_rt2,vec2i(pixel),0).xy;
 var m=deferred_surface_unpack_local_with_s1(pixel,rt2,fd_slab(pixel)).material;
 m.opacity=1.0;
 let point=r.posFootprint.xyz;
 let v=(p.camera.xyz-point)/r.geomViewDistance.w;
 let geom=r.geomViewDistance.xyz;
 let g=SurfaceGeometry(deferred_oct_decode(unpack2x16snorm(rt2.x)),geom,point,v);
 let keySeed=fd_hash(seed^fd_hash(pixel.y*p.dims.x+pixel.x)^r.identity.x^fd_hash(r.identity.y));
 let u=vec2f(fd_random(keySeed),fd_random(keySeed^0x85ebca6bu));
 let sample=finite_specular_sample(m,g,u);
 if sample.status==0u{atomicAdd(&header[2],1u);return FD_UNKNOWN;}
 if sample.status==1u{atomicAdd(&header[3],1u);return FD_ZERO;}
 if !(p.limits.x>0.0&&p.limits.x<3.402823466e38){atomicAdd(&header[2],1u);return FD_UNKNOWN;}
 let lane=atomicAdd(&header[0],1u);
 let cap=min(min(p.dims.w,arrayLength(&rays)),min(arrayLength(&metadata),0x7ffffffbu));
 if lane>=cap{atomicAdd(&header[1],1u);return FD_PENDING;}
 let bias=max(1e-5,max(max(abs(point.x),abs(point.y)),abs(point.z))*4.76837158203125e-7);
 let origin=point+geom*bias;
 // Only the numerical origin bias shifts the ray. The finite flag and
 // quantized angular support communicate the bounded low-frequency SDF
 // approximation domain; the query owner must still check actual support.
 // q=0 explicitly means no finite-lobe cone approximation.
 let q=u32(clamp(round(r.axisCone.w*(4095.0/PI)),0.0,4095.0));
 let rayFlags=11u|0x20000000u|0x800u|(q<<12u);
 let worldFootprint=r.posFootprint.w*f32(side);
 rays[lane]=GiSceneRay(vec4f(origin,0.0),vec4f(sample.direction,p.limits.x),
   vec4u(pack2x16snorm(deferred_oct_encode(geom)),rayFlags,bitcast<u32>(worldFootprint),slotToOrdinal[r.identity.x]));
 metadata[lane]=FiniteDemandMeta(vec4f(sample.weight,sample.pdf),
   vec4u(pixel.y*p.dims.x+pixel.x,2u,side,reach));
 return lane;
}
@compute @workgroup_size(8,8)
fn main(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) i:u32){
 let grid=(p.dims.xy+7u)/8u;
 if any(grid==vec2u(0u))||any(group.xy>=grid){return;}
 let sequence=bitcast<u32>(p.limits.y);
 let epoch=sequence>>4u;
 let tileCount=grid.x*grid.y;
 // A bijective cyclic offset changes which physical tiles reach the
 // atomic append first. GPU scheduling is not assumed to be ordered.
 // This removes the fixed dispatch prefix starvation mode on overflow.
 let flat=(group.y*grid.x+group.x+fd_hash(sequence^0xa511e9b3u)%tileCount)%tileCount;
 let tile=vec2u(flat%grid.x,flat/grid.x);
 let q=fd_local(i);let pixel=tile*8u+q;
 // Stratified permutation in each 4x4 tile macro-region, independently
 // scrambled each 16-sequence epoch. Odd multiplier is invertible mod16.
 // Every actual tile is scheduled exactly once, including boundary tiles.
 let macroTile=tile/4u;
 let scramble=fd_hash(macroTile.x^fd_hash(macroTile.y)^fd_hash(epoch^0x9e3779b9u));
 let local=(tile.x&3u)+4u*(tile.y&3u);
 let phase=(local*((scramble&7u)*2u+1u)+(scramble>>8u))&15u;
 if phase!=(sequence&15u){
  // This branch is uniform over the workgroup. Do not even evaluate the
  // sparse closure/material for the 15 unselected strata. A pending
  // finite signal is not black/zero and does not feed a sample to history.
  if all(pixel<p.dims.xy){
   let flags=textureLoad(deferred_rt2,vec2i(pixel),0).y;
   fd_write(pixel,select(FD_NONE,FD_PENDING,deferred_is_valid_pixel(flags,p.dims.z)));
  }
  return;
 }
 // Selection and BRDF sample random numbers are separate deterministic
 // streams; none depend on the preceding radiance/history/variance.
 let seed=fd_hash(tile.x^fd_hash(tile.y)^fd_hash(epoch^0x632be59bu));
 let sampleSeed=fd_hash(seed^fd_hash(sequence^0x85ebca6bu));
 if i<21u{atomicStore(&failCell[i],0u);atomicStore(&reachCell[i],0u);}
 receiver[i]=fd_read(pixel);
 laneMap[i]=FD_UNKNOWN;
 workgroupBarrier();
 fd_test_cell(q,i,8u,seed);fd_test_cell(q,i,4u,seed);fd_test_cell(q,i,2u,seed);
 workgroupBarrier();
 var side=1u;var rep=i;var reach=0u;
 let r=receiver[i];
 if r.identity.w==1u{
  for(var k=8u;k>=2u;k=k/2u){let c=fd_cell(q,k);
   if atomicLoad(&failCell[c])==0u{side=k;rep=fd_rep(q,k,seed);reach=atomicLoad(&reachCell[c]);break;}
  }
  if rep==i{laneMap[i]=fd_generate(pixel,r,side,reach,sampleSeed);}
 }else{laneMap[i]=r.identity.w;if r.identity.w==FD_UNKNOWN{atomicAdd(&header[2],1u);}}
 workgroupBarrier();
 if any(pixel>=p.dims.xy){return;}
 let chosen=laneMap[rep];
 if rep==i{fd_write(pixel,chosen);return;}
 // An actual zero at the sampled representative is NOT a proven zero at
 // another origin. Unknown/zero generated representatives remain pending
 // for neighbours (no resampling based on the outcome, no fake black).
 if chosen>=FD_SHARED{
  // Capacity denial is pending, not an actual unsupported/zero sample.
  if chosen==FD_PENDING{fd_write(pixel,FD_PENDING);return;}
  fd_write(pixel,FD_UNKNOWN);atomicAdd(&header[2],1u);return;
 }
 fd_write(pixel,chosen|FD_SHARED);
}
`;

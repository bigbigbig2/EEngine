import { GPU_INSTANCE_FLAGS as F } from "../../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL,GPU_WORLD_INSTANCE_BOUNDS_WGSL } from "../../gpu/GpuFrameInstanceAbi.js";
import { LINEAR_REC709_TO_REC2020_WGSL } from "../working_color.js";
import { NATIVE_LIGHTING_RECORD_WORDS } from "../../gpu/GpuNativeMaterialPublication.js";

/** Conservative primary optical work demand only. A projected real world AABB
 * cannot create a hit, material or physical transmittance. One depth texel
 * covers an 8x8 pixel tile and stores the maximum possible current Reverse-Z
 * across all glass candidates. The actual exact camera query decides the
 * intersection; uncertain source bounds conservatively request more work. */
export const OPTICAL_PRIMARY_TILE=8;
export const OPTICAL_BOUNDS_HEADER_BYTES=32;
export const OPTICAL_BOUNDS_RECORD_BYTES=32;
export const OPTICAL_BOUNDS_PARAMS_BYTES=112;
export const OPTICAL_BOUNDS_INITIAL_ARGS=new Uint32Array([6,1,0,0,0,0,0,0]);
const RECT_WGSL=/* wgsl */`
struct Rect {clip:vec4f, depth:vec4f}
struct Params {clipFromWorld:mat4x4f,dimensions:vec4u,nearMin:vec4f,nearMax:vec4f}
fn full_rect()->Rect{return Rect(vec4f(-1.0,-1.0,1.0,1.0),vec4f(1.0,0.0,0.0,0.0));}
`;
export const OPTICAL_PRIMARY_BOUNDS_WGSL=/* wgsl */`
${GPU_FRAME_INSTANCE_WGSL}
${GPU_WORLD_INSTANCE_BOUNDS_WGSL}
${RECT_WGSL}
struct Candidate {header:array<atomic<u32>,8>,rects:array<Rect>}
@group(0) @binding(0) var<uniform> p:Params;
@group(0) @binding(1) var<storage,read> activeSlots:array<u32>;
@group(0) @binding(2) var<storage,read> instances:array<EEngineFrameInstanceRecord>;
@group(0) @binding(3) var<storage,read> worldBounds:array<EEngineWorldInstanceBounds>;
@group(0) @binding(4) var<storage,read> optics:array<u32>;
@group(0) @binding(5) var<storage,read_write> out:Candidate;
fn appendRect(rect:Rect){
 let i=atomicAdd(&out.header[4],1u);
 if i>=min(p.dimensions.w,arrayLength(&out.rects)){atomicStore(&out.header[5],1u);return;}
 out.rects[i]=rect;atomicAdd(&out.header[1],1u);
}
fn unknownRect(){atomicStore(&out.header[6],1u);appendRect(full_rect());}
fn finite3(x:vec3f)->bool{return all(abs(x)<=vec3f(3.402823466e38));}
@compute @workgroup_size(64) fn classify(@builtin(global_invocation_id) id:vec3u,@builtin(num_workgroups) groups:vec3u){
 let index=id.x+id.y*groups.x*64u;if index>=p.dimensions.z{return;}
 // If the current actual source publication disagrees, do not lose a possible
 // glass intersection. One unconditional conservative tile mask is safe.
 if index>=arrayLength(&activeSlots){atomicStore(&out.header[5],1u);atomicStore(&out.header[6],1u);return;}
 let slot=activeSlots[index];if slot>=arrayLength(&instances)||slot>=arrayLength(&worldBounds){atomicStore(&out.header[5],1u);atomicStore(&out.header[6],1u);return;}
 let inst=instances[slot];let wb=worldBounds[slot];let flags=world_bounds_flags(wb);
 if inst.generation!=bitcast<u32>(wb.origin_yz_pad.w){unknownRect();return;}
 if (flags&${F.Active}u)==0u||(flags&${F.Transparent}u)==0u{return;}
 let mat=hot_instance_material(inst);
 if mat>=arrayLength(&optics)/${NATIVE_LIGHTING_RECORD_WORDS}u {unknownRect();return;}
 let trans=bitcast<f32>(optics[mat*${NATIVE_LIGHTING_RECORD_WORDS}u+7u]);
 if !(trans>=0.0&&trans<=1.0){unknownRect();return;}
 if trans==0.0{return;}
 // The geometry publication bounds are conservative for rigid affine data;
 // uncertain geometry/WPO/proxy domains may exceed these bounds. Fail-open
 // for the demand mask only, never for physical visibility or optical output.
 if world_bounds_unbounded(wb)||!finite3(wb.aabb_center_flags.xyz)||!finite3(wb.aabb_extent_radius.xyz)||
    (flags&${(F.GeometryPending|F.WindAnimated|F.HasImpostor|F.ImpostorProxyFollower|F.ForceImpostor)>>>0}u)!=0u{unknownRect();return;}
 let boundsLo=wb.aabb_center_flags.xyz-wb.aabb_extent_radius.xyz;
 let boundsHi=wb.aabb_center_flags.xyz+wb.aabb_extent_radius.xyz;
 if !finite3(p.nearMin.xyz)||!finite3(p.nearMax.xyz)||(all(boundsLo<=p.nearMax.xyz)&&all(boundsHi>=p.nearMin.xyz)){atomicStore(&out.header[6],1u);}
 var lo=vec2f(3.402823466e38);var hi=vec2f(-3.402823466e38);var nearest=-3.402823466e38;var minW=3.402823466e38;var maxW=-3.402823466e38;
 for(var corner=0u;corner<8u;corner++){
  let sign=vec3f(select(-1.0,1.0,(corner&1u)!=0u),select(-1.0,1.0,(corner&2u)!=0u),select(-1.0,1.0,(corner&4u)!=0u));
  let world=wb.aabb_center_flags.xyz+sign*wb.aabb_extent_radius.xyz;
  let clip=p.clipFromWorld*vec4f(world,1.0);
  // Clip W crossing zero can project a near-plane-containing AABB over the
  // whole view. Both perspective and orthographic matrices are valid here.
  if !(abs(clip.w)<=3.402823466e38)||!finite3(clip.xyz){unknownRect();return;}
  minW=min(minW,clip.w);maxW=max(maxW,clip.w);
  if clip.w<=1e-6{continue;}
  let ndc=clip.xyz/clip.w;if !finite3(ndc){appendRect(full_rect());return;}
  lo=min(lo,ndc.xy);hi=max(hi,ndc.xy);nearest=max(nearest,ndc.z);
 }
 // Positive W means each projected linear-fractional coordinate reaches its
 // extrema at box corners. Convert to tile boundary coordinates; expand by
 // one tile in both directions to cover raster/float rounding and partial tiles.
 if maxW<=0.0{return;}
 if minW<=1e-6{appendRect(full_rect());return;}
 if nearest<0.0{return;}
 let dims=vec2f(p.dimensions.xy);let tiles=vec2f((p.dimensions.xy+vec2u(7u))/8u);
 let px0=(vec2f(lo.x,-hi.y)*0.5+0.5)*dims;
 let px1=(vec2f(hi.x,-lo.y)*0.5+0.5)*dims;
 let tileLo=clamp(floor(px0/8.0)-vec2f(1.0),vec2f(0.0),tiles);
 let tileHi=clamp(ceil(px1/8.0)+vec2f(1.0),vec2f(0.0),tiles);
 if any(tileLo>=tileHi){return;}
 let low=vec2f(2.0*tileLo.x/tiles.x-1.0,1.0-2.0*tileHi.y/tiles.y);
 let high=vec2f(2.0*tileHi.x/tiles.x-1.0,1.0-2.0*tileLo.y/tiles.y);
 // Bias only the conservative candidate depth, not any actual geometry query.
 appendRect(Rect(vec4f(low,high),vec4f(clamp(nearest+3.814697265625e-6,1.17549435e-38,1.0),0.0,0.0,0.0)));
}
`;
export const OPTICAL_PRIMARY_BOUNDS_RASTER_WGSL=/* wgsl */`
${RECT_WGSL}
struct ReadCandidate {header:array<u32,8>,rects:array<Rect>}
@group(0) @binding(0) var<storage,read> input:ReadCandidate;
@vertex fn main(@builtin(vertex_index) v:u32,@builtin(instance_index) i:u32)->@builtin(position) vec4f{
 var rect:Rect;
 // Instance 0 is reserved for a full-view conservative fail-open if actual
 // transparent bounds count was larger than the admitted rect storage.
 if i==0u {if input.header[5]==0u{return vec4f(2.0,2.0,0.0,1.0);}rect=full_rect();}
 else {if i-1u>=arrayLength(&input.rects){return vec4f(2.0,2.0,0.0,1.0);}rect=input.rects[i-1u];}
 let uv=array<vec2f,6>(vec2f(0,0),vec2f(1,0),vec2f(0,1),vec2f(0,1),vec2f(1,0),vec2f(1,1));
 return vec4f(mix(rect.clip.xy,rect.clip.zw,uv[v]),rect.depth.x,1.0);
}
`;

/** Only actual qualified optical root results replace scene color. The mask
 * itself is never a surface. Until a true optical motion product exists,
 * changed/undefined optical pixels explicitly decline temporal history. */
export const OPTICAL_PRIMARY_COMPOSITE_WGSL=/* wgsl */`
${LINEAR_REC709_TO_REC2020_WGSL}
@group(0) @binding(0) var opticalMap:texture_2d<u32>;
@group(0) @binding(1) var<storage,read> radiance:array<vec4f>;
@group(0) @binding(2) var<uniform> domain:vec4u;
@group(0) @binding(3) var<storage,read> exposure:array<f32>;
@vertex fn vertex(@builtin(vertex_index) i:u32)->@builtin(position) vec4f{
 let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0.0,1.0);
}
struct Out{@location(0) rgb:vec4f,@location(1) response:vec4f}
@fragment fn fragment(@builtin(position) position:vec4f)->Out{
 let pixel=vec2i(position.xy);let lane=textureLoad(opticalMap,pixel,0).x;
 if lane==0xffffffffu{discard;}
 var color=vec3f(1.0,0.0,1.0); // unresolved, not a false sky/zero
 if lane<0xfffffffeu&&lane<arrayLength(&radiance)-min(domain.x,arrayLength(&radiance)){
  let result=radiance[domain.x+lane];
  if result.w==1.0||result.w==4.0||result.w==3.0{discard;} // mirror already material-resolved / true non-glass
  if result.w==2.0||result.w==5.0 {color=eengine_linear_rec709_to_rec2020_fp16_safe(result.rgb)*exposure[0];}
 }
 return Out(vec4f(color,1.0),vec4f(1.0,0.0,1.0,16.0/255.0));
}
`;

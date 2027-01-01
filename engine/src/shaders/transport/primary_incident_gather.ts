import { DEFERRED_OCT_CODEC_WGSL } from "../deferred_surface_read.js";
import { worldSurfaceLookupWgsl } from "./world_surface_atlas.js";

export const PRIMARY_PROBE_BYTES=64;
export const PRIMARY_PROBE_TILE_SIZE=8;
export const PRIMARY_PROBE_ADAPTIVE_SIZE=4;
export const PRIMARY_PROBE_HEADER_BYTES=32;
export const PRIMARY_PROBE_DISPATCH_OFFSET=0;
export const PRIMARY_PROBE_RECORD_WGSL=/* wgsl */`
struct PrimaryProbeRecord {
 positionRadius:vec4f, // xyz current true raster position; w measured spatial support
 geometric:vec4f, // xyz current actual oriented Ng; w pixel world footprint
 identity:vec4u, // ordinal+1, raw visibility key, pixel linear, raw visibility slot+1 (0 unknown)
 worldGather:vec4u, // actual chart interpolation, low18 source+1, high14 raw weight
}
`;

/** Scene radiance remains owned by the world source products. A small number
 * of genuine current primary surfaces sample them; the screen map only
 * publishes compact adaptive tile indices; main shading interpolates the actual representatives. No per-pixel map or world lookup. */
export const PRIMARY_INCIDENT_GATHER_WGSL=/* wgsl */`
${DEFERRED_OCT_CODEC_WGSL}
${PRIMARY_PROBE_RECORD_WGSL}
${worldSurfaceLookupWgsl(0,9)}
struct ViewParams{inverse:mat4x4f,dimensions:vec4u}
@group(0) @binding(0) var<uniform> p:ViewParams;
@group(0) @binding(1) var depth:texture_depth_2d;
@group(0) @binding(2) var visibility:texture_2d<u32>;
@group(0) @binding(3) var nativeSurface:texture_2d<u32>;
@group(0) @binding(4) var<storage,read> slotToOrdinal:array<u32>;
@group(0) @binding(5) var<storage,read_write> probes:array<PrimaryProbeRecord>;
@group(0) @binding(6) var<storage,read_write> subcellMap:array<u32>;
@group(0) @binding(7) var<storage,read_write> header:array<atomic<u32>>;
@group(0) @binding(8) var out:texture_storage_2d<rgba32uint,write>;
@group(0) @binding(11) var<storage,read_write> extentArgs:vec4u;

fn pg_grid()->vec2u{return (p.dimensions.xy+7u)/8u;}
fn pg_base_count()->u32{let g=pg_grid();return g.x*g.y;}
fn pg_capacity()->u32{return min(min(p.dimensions.w,arrayLength(&probes)),0x3ffffu);}
fn pg_unproject(pixel:vec2f,z:f32)->vec3f{
 let uv=(pixel+0.5)/vec2f(p.dimensions.xy);
 let h=p.inverse*vec4f(uv.x*2.0-1.0,1.0-uv.y*2.0,z,1.0);
 return h.xyz/h.w;
}
fn pg_ray(pixel:vec2u)->vec3f{
 let nearPoint=pg_unproject(vec2f(pixel),1.0);let farPoint=pg_unproject(vec2f(pixel),0.001);
 return normalize(farPoint-nearPoint);
}
fn pg_empty()->PrimaryProbeRecord{
 return PrimaryProbeRecord(vec4f(0.0),vec4f(0.0),vec4u(0u),vec4u(0u));
}
fn pg_pixel(pixel:vec2u)->PrimaryProbeRecord{
 var r=pg_empty();
 if any(pixel>=p.dimensions.xy){return r;}
 let xy=vec2i(pixel);let z=textureLoad(depth,xy,0);let flags=textureLoad(nativeSurface,xy,0).y;
 let key=textureLoad(visibility,xy,0).xy;let descriptor=key.y&0xffffffu;
 if !deferred_is_valid_pixel(flags,p.dimensions.z)||!(z>0.0&&z<=1.0)||
    key.x>=arrayLength(&slotToOrdinal)||descriptor==0u||descriptor==0xffffffu{return r;}
 let ordinal=slotToOrdinal[key.x];if ordinal==0u{return r;}
 let uv=(vec2f(pixel)+0.5)/vec2f(p.dimensions.xy);
 let h=p.inverse*vec4f(uv.x*2.0-1.0,1.0-uv.y*2.0,z,1.0);
 let hx=h+p.inverse[0]*(2.0/f32(p.dimensions.x));let hy=h-p.inverse[1]*(2.0/f32(p.dimensions.y));
 let w=h.xyz/h.w;let dx=hx.xyz/hx.w-w;let dy=hy.xyz/hy.w-w;
 let footprint=max(length(dx),length(dy));let ng=deferred_unpack_oct8((flags>>8u)&0xffffu);
 if !ws_finite(w)||!ws_finite(ng)||!(footprint>0.0&&footprint<3.402823466e38){return r;}
 r.positionRadius=vec4f(w,footprint);
 r.geometric=vec4f(ng,footprint);
 r.identity=vec4u(ordinal,key.y,pixel.y*p.dimensions.x+pixel.x,key.x+1u);
 return r;
}
// Same actual current instance, oriented surface, and tangent support. A
// parallel different depth layer is not accepted by a screen-space distance
// threshold. Numerical/oct8 and observed local curvature tolerances are tied
// to the actual geometric chord, not an arbitrary world cell radius.
fn pg_compatible(a:PrimaryProbeRecord,b:PrimaryProbeRecord)->bool{
 if a.identity.w==0u||b.identity.w==0u||a.identity.x!=b.identity.x{return false;}
 let n0=a.geometric.xyz;let n1=b.geometric.xyz;let normalDot=dot(n0,n1);
 if normalDot<0.97{return false;}
 let delta=b.positionRadius.xyz-a.positionRadius.xyz;let span=length(delta);
 let numeric=max(1e-5,2e-6*max(1.0,max(max(abs(a.positionRadius.x),abs(a.positionRadius.y)),abs(a.positionRadius.z))));
 let angular=sqrt(max(0.0,1.0-normalDot*normalDot));
 let tolerance=numeric+(0.015+0.5*angular)*span;
 return abs(dot(delta,n0))<=tolerance&&abs(dot(delta,n1))<=tolerance;
}

var<workgroup> pg_tile:array<PrimaryProbeRecord,64>;
var<workgroup> pg_base_candidate:atomic<u32>;
var<workgroup> pg_sub_candidate:array<atomic<u32>,4>;
var<workgroup> pg_radius:array<atomic<u32>,5>;
var<workgroup> pg_adaptive_indices:array<u32,4>;
fn pg_local_pixel(i:u32)->vec2i{return vec2i(i32(i%8u),i32(i/8u));}
fn pg_score(i:u32,center2:vec2i)->u32{
 let d=pg_local_pixel(i)*2-center2;
 return u32(d.x*d.x+d.y*d.y)*64u+i;
}
@compute @workgroup_size(8,8) fn place(
 @builtin(workgroup_id) group:vec3u,@builtin(local_invocation_id) local:vec3u,
 @builtin(local_invocation_index) lane:u32
){
 let pix=group.xy*8u+local.xy;let r=pg_pixel(pix);pg_tile[lane]=r;
 if lane==0u{atomicStore(&pg_base_candidate,0xffffffffu);}
 if lane<4u{atomicStore(&pg_sub_candidate[lane],0xffffffffu);}
 if lane<5u{atomicStore(&pg_radius[lane],0u);}
 if lane<4u{pg_adaptive_indices[lane]=0u;}
 workgroupBarrier();
 if r.identity.w!=0u{atomicMin(&pg_base_candidate,pg_score(lane,vec2i(7)));}
 workgroupBarrier();
 let grid=pg_grid();let tile=group.y*grid.x+group.x;let cap=pg_capacity();let baseCount=pg_base_count();
 let chosen=atomicLoad(&pg_base_candidate);
 if lane<4u{subcellMap[tile*4u+lane]=0u;}
 let usable=chosen!=0xffffffffu&&tile<cap;
 let base=pg_tile[chosen&63u];let sub=local.x/4u+(local.y/4u)*2u;
 let baseCompatible=usable&&pg_compatible(base,r);
 if usable&&r.identity.w!=0u{
  if baseCompatible{
   let rad=distance(base.positionRadius.xyz,r.positionRadius.xyz)+r.geometric.w*0.5;
   atomicMax(&pg_radius[0],bitcast<u32>(rad));
  }else{
   let center2=vec2i(i32(sub%2u)*8+3,i32(sub/2u)*8+3);
   atomicMin(&pg_sub_candidate[sub],pg_score(lane,center2));
  }
 }
 workgroupBarrier();
 let subSelected=atomicLoad(&pg_sub_candidate[sub]);
 if usable&&r.identity.w!=0u&&subSelected!=0xffffffffu{
  let sample=pg_tile[subSelected&63u];
  if pg_compatible(sample,r){
   let rad=distance(sample.positionRadius.xyz,r.positionRadius.xyz)+r.geometric.w*0.5;
   atomicMax(&pg_radius[sub+1u],bitcast<u32>(rad));
  }
 }
 workgroupBarrier();
 if usable{
  if lane==0u{
   var b=base;b.positionRadius.w=bitcast<f32>(atomicLoad(&pg_radius[0]));
   probes[tile]=b;atomicAdd(&header[2],1u);
  }
  if lane<4u{
   let selected=atomicLoad(&pg_sub_candidate[lane]);
   if selected!=0xffffffffu{
    let ticket=atomicAdd(&header[0],1u);let index=baseCount+ticket;
    if index>=cap{atomicAdd(&header[1],1u);}
    else{
     var sample=pg_tile[selected&63u];sample.positionRadius.w=bitcast<f32>(atomicLoad(&pg_radius[lane+1u]));
     probes[index]=sample;subcellMap[tile*4u+lane]=index+1u;
     pg_adaptive_indices[lane]=index+1u;
     atomicAdd(&header[3],1u);
    }
   }
  }
 }else if lane==0u{
  if tile<cap{probes[tile]=pg_empty();}
  else if chosen!=0xffffffffu{atomicAdd(&header[1],1u);}
 }
 // One texel per real 8x8 tile. Main shading knows base index from the
 // tile's linear address and independently validates/interpolates nearby
 // representatives. Zero means that subcell has no admitted representative.
 workgroupBarrier();
 if lane==0u{textureStore(out,vec2i(group.xy),vec4u(pg_adaptive_indices[0],pg_adaptive_indices[1],pg_adaptive_indices[2],pg_adaptive_indices[3]));}
}
@compute @workgroup_size(1) fn dispatch_args(){
 let extent=min(pg_capacity(),pg_base_count()+atomicLoad(&header[3]));
 let groups=(extent+63u)/64u;
 atomicStore(&header[4],groups);atomicStore(&header[5],1u);atomicStore(&header[6],1u);atomicStore(&header[7],extent);
 extentArgs=vec4u(groups,1u,1u,extent);
}
@compute @workgroup_size(64) fn world_gather(@builtin(global_invocation_id) id:vec3u){
 let index=id.x;if index>=atomicLoad(&header[7]){return;}
 var r=probes[index];if r.identity.w==0u||r.identity.x==0u{return;}
 let pix=vec2u(r.identity.z%p.dimensions.x,r.identity.z/p.dimensions.x);let d=pg_ray(pix);
 if !ws_finite(d){r.worldGather=vec4u(0u);probes[index]=r;return;}
 r.worldGather=worldSurfacePrimaryGatherDescriptor(r.identity.x-1u,r.positionRadius.xyz,d,r.geometric.xyz,r.identity.y&0xffffffu);
 probes[index]=r;
}

`;

import { DEFERRED_OCT_CODEC_WGSL } from "../deferred_surface_read.js";
import { WORLD_INCIDENT_FIELD_WGSL,worldProbeBindingsWgsl } from "./incident_directional_field.js";

export const PRIMARY_PROBE_BYTES=48;
export const PRIMARY_PROBE_TILE_SIZE=8;
export const PRIMARY_PROBE_MACRO_SIZE=16;
export const PRIMARY_PROBE_ADAPTIVE_SIZE=4;
export const PRIMARY_PROBE_HEADER_BYTES=32;
export const PRIMARY_PROBE_DISPATCH_OFFSET=0;
export const PRIMARY_PROBE_RECORD_WGSL=/* wgsl */`
struct PrimaryProbeRecord {
 positionRadius:vec4f, // xyz current true raster position; w measured spatial support
 geometric:vec4f, // xyz current actual oriented Ng; w pixel world footprint
 identity:vec4u, // ordinal+1, raw visibility key, pixel linear, raw visibility slot+1 (0 unknown)
}
`;

/** Six compact representative addresses per 8x8 tile, each index+1.
 * Slot 0 is the 16x16 coarse sample, 1 is this tile's fine sample,
 * and slots 2..5 are its four 4x4 children. Zero means absent. */
export const PRIMARY_PROBE_MAP_WGSL=/* wgsl */`
fn primary_probe_map_index(packed:vec4u,slot:u32)->u32{
 if slot>=6u{return 0u;}
 let bit=slot*18u;let word=bit>>5u;let shift=bit&31u;
 var v=packed[word]>>shift;
 if shift>14u{v|=packed[word+1u]<<(32u-shift);}
 return v&0x3ffffu;
}
`;

/** Scene radiance remains owned by the world source products. A small number
 * of genuine current primary surfaces sample them; the independent current View probes own their actual ray directions and
 * publish compact adaptive tile indices; main shading interpolates the actual representatives. No per-pixel map or world lookup. */
export const PRIMARY_INCIDENT_GATHER_WGSL=/* wgsl */`
${DEFERRED_OCT_CODEC_WGSL}
${PRIMARY_PROBE_RECORD_WGSL}
${WORLD_INCIDENT_FIELD_WGSL}${worldProbeBindingsWgsl(0,12)}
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
fn pg_capacity()->u32{return min(min(p.dimensions.w,arrayLength(&probes)),0x3ffffu);}
fn pg_finite(v:vec3f)->bool{return all(abs(v)<=vec3f(3.402823466e38));}
fn pg_empty()->PrimaryProbeRecord{
 return PrimaryProbeRecord(vec4f(0.0),vec4f(0.0),vec4u(0u));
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
 if !pg_finite(w)||!pg_finite(ng)||!(footprint>0.0&&footprint<3.402823466e38){return r;}
 // The direct opaque consumer uses precisely this existing level/corner
 // geometry and actual field availability. Only truly uncovered receivers
 // create a view-owned independent angular estimate; world data is never
 // expanded into an additional screen representative history/display bank.
 let support=worldProbeInfluence(w,ng);for(var i=0u;i<8u;i++){if support.weight[i]>0.0&&worldProbeValid(support.index[i]){return r;}}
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

// 256*48 + 21*12 = 12540 bytes, below the WebGPU 16 KiB minimum.
var<workgroup> pg_tile:array<PrimaryProbeRecord,256>;
var<workgroup> pg_candidate:array<atomic<u32>,21>;
var<workgroup> pg_radius:array<atomic<u32>,21>;
var<workgroup> pg_indices:array<u32,21>;
fn pg_local_pixel(i:u32)->vec2i{return vec2i(i32(i%16u),i32(i/16u));}
fn pg_score(i:u32,center2:vec2i)->u32{let d=pg_local_pixel(i)*2-center2;return u32(d.x*d.x+d.y*d.y)*256u+i;}
fn pg_support(i:u32,r:PrimaryProbeRecord)->bool{
 let candidate=atomicLoad(&pg_candidate[i]);if candidate==0xffffffffu{return false;}
 let sample=pg_tile[candidate&255u];
 if !pg_compatible(sample,r){return false;}
 let rad=distance(sample.positionRadius.xyz,r.positionRadius.xyz)+r.geometric.w*0.5;
 atomicMax(&pg_radius[i],bitcast<u32>(rad));return true;
}
fn pg_pack(a:u32,b:u32,c:u32,d:u32,e:u32,f:u32)->vec4u{
 return vec4u(a|(b<<18u),(b>>14u)|(c<<4u)|(d<<22u),(d>>10u)|(e<<8u)|(f<<26u),f>>6u);
}
@compute @workgroup_size(16,16)fn place(
 @builtin(workgroup_id) group:vec3u,@builtin(local_invocation_id) local:vec3u,
 @builtin(local_invocation_index) lane:u32){
 let pix=group.xy*16u+local.xy;let r=pg_pixel(pix);pg_tile[lane]=r;
 if lane<21u{atomicStore(&pg_candidate[lane],0xffffffffu);atomicStore(&pg_radius[lane],0u);pg_indices[lane]=0u;}
 workgroupBarrier();
 let valid=r.identity.w!=0u;
 if valid{atomicMin(&pg_candidate[0],pg_score(lane,vec2i(15)));}
 workgroupBarrier();
 let fine=local.x/8u+(local.y/8u)*2u;let fineSlot=1u+fine;
 let child=(local.x%8u)/4u+((local.y%8u)/4u)*2u;let childSlot=5u+fine*4u+child;
 var coarseCompatible=false;
 if valid{
  coarseCompatible=pg_support(0u,r);
  if !coarseCompatible{atomicMin(&pg_candidate[fineSlot],pg_score(lane,vec2i(i32(fine%2u)*16+7,i32(fine/2u)*16+7)));}
 }
 workgroupBarrier();
 var fineCompatible=false;
 if valid&&!coarseCompatible{
  fineCompatible=pg_support(fineSlot,r);
  if !fineCompatible{atomicMin(&pg_candidate[childSlot],pg_score(lane,vec2i(i32(fine%2u)*16+i32(child%2u)*8+3,i32(fine/2u)*16+i32(child/2u)*8+3)));}
 }
 workgroupBarrier();
 if valid&&!coarseCompatible&&!fineCompatible{_ = pg_support(childSlot,r);}
 workgroupBarrier();
 if lane<21u{
  let chosen=atomicLoad(&pg_candidate[lane]);
  if chosen!=0xffffffffu{
   let index=atomicAdd(&header[0],1u);
   if index>=pg_capacity(){atomicAdd(&header[1],1u);}
   else{
    var sample=pg_tile[chosen&255u];sample.positionRadius.w=bitcast<f32>(atomicLoad(&pg_radius[lane]));
    probes[index]=sample;pg_indices[lane]=index+1u;
    atomicAdd(&header[select(3u,2u,lane==0u)],1u);
   }
  }
 }
 workgroupBarrier();
 if lane<4u{
  let grid=pg_grid();let tile=group.xy*2u+vec2u(lane%2u,lane/2u);
  if all(tile<grid){
   let c=5u+lane*4u;let packed=pg_pack(pg_indices[0],pg_indices[1u+lane],pg_indices[c],pg_indices[c+1u],pg_indices[c+2u],pg_indices[c+3u]);
   let base=(tile.y*grid.x+tile.x)*4u;for(var i=0u;i<4u;i++){subcellMap[base+i]=packed[i];}
   textureStore(out,vec2i(tile),packed);
  }
 }
}
@compute @workgroup_size(1) fn dispatch_args(){
 let extent=min(pg_capacity(),atomicLoad(&header[0]));
 let groups=(extent+63u)/64u;
 atomicStore(&header[4],groups);atomicStore(&header[5],1u);atomicStore(&header[6],1u);atomicStore(&header[7],extent);
 extentArgs=vec4u(groups,1u,1u,extent);
}
`;

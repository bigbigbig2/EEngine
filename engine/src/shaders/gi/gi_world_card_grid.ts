import { OEGPACK_V4_GROUP_HEADER_BYTES } from "../../assets/GeometryAbiV4.js";
import { GEOMETRY_LAYOUT_V5 } from "../../assets/GeometryLayoutV5.generated.js";
import { GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES, GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES, GEOMETRY_QUERY_DIRECTORY_MAGIC } from "../../gpu/GeometryQueryDirectory.js";
import { GPU_INSTANCE_FLAGS as F, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../../gpu/GeometryQueryInstanceAbi.js";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "../geometry_source_decode_v5.js";
import { residentGeometryBanks } from "../resident_geometry.js";
import { GI_SCENE_SURFACE_SAMPLE_WGSL } from "./gi_scene_surface_demand.js";

/** A geometry-only clip grid: no replicated triangles or radiance. The four
 * atomic extremal words encode exact source ownership and a non-hashed,
 * quantized oriented plane bucket. A fifth word is the surface product's
 * direct front-side row selection (not owned by the geometry producer). Eight further
 * words initially retain the raw f32 physical plane bits and their complemented
 * maxima, so a shared bucket (especially coarse 8 m cells) cannot merge
 * different actual layer planes into a closest-hit claim. After all actual
 * triangles publish, a cold seal retains the four raw plane words and a
 * validity word, and reuses two former extrema as the exact-projection
 * 8x8 fully-covered microtile mask. The next word
 * is the independent real back-side row selection. During cold geometry
 * rasterization these two address words temporarily hold extrema of the
 * actual owner-local triangle key; the sealed spare word 12 contains that
 * full key plus one only for a unique original triangle. Word 15 retains
 * that same certified original source in the actual merged leaf cluster
 * address space (also plus one); word 14 is a
 * current singular-support marker independent of those persistent addresses. */
export const GI_WORLD_CARD_GRID = Object.freeze({
  magic: 0x43475236, dimension: 32, levels: 3, sizes: [0.5, 2, 8] as const,
  headerWords: 32, cellWords: 16, cellsPerLevel: 32 ** 3, unknownWords: 4096,
  coverageReady: 0x80000000, noCell: 0xffffffff
});
const G = GI_WORLD_CARD_GRID;
export const GI_WORLD_CARD_GRID_LAYOUT=GI_WORLD_CARD_GRID;
export const GI_WORLD_CARD_GRID_COVERAGE_OFFSET = G.headerWords + G.levels * G.cellsPerLevel * G.cellWords;
export const GI_WORLD_CARD_GRID_REJECT = F.GeometryPending | F.Transparent | F.AlphaTested | F.WindAnimated |
  F.MotionNonIdentity | F.DynamicShadowCaster | F.Unlit | F.MotionInvalid | F.HasImpostor |
  F.ImpostorProxyFollower | F.ForceImpostor | F.AuthoredSourceHeight;
export function giWorldCardGridBytes(sourceCapacity: number): number {
  return (GI_WORLD_CARD_GRID_COVERAGE_OFFSET + sourceCapacity + G.unknownWords) * 4;
}

/** Shared geometry address and plane ABI. The 20-bit oct normal and 12-bit
 * signed local plane distance are independent fields, never a lossy hash.
 * The candidate interval bounds normal quantization (less than 0.02 cell
 * widths over its cube) and distance quantization, then adds f32 roundoff.
 * Two incompatible owners or buckets are unknown, not a fabricated hit. */
function geometryGridFunctions(bufferName: string, atomic: boolean): string {
  return /* wgsl */`
const GI_WCG_DIM:u32=${G.dimension}u;
const GI_WCG_LEVELS:u32=${G.levels}u;
const GI_WCG_HEADER:u32=${G.headerWords}u;
const GI_WCG_ROW:u32=${G.cellWords}u;
const GI_WCG_LEVEL_CELLS:u32=${G.cellsPerLevel}u;
const GI_WCG_COVERAGE:u32=${GI_WORLD_CARD_GRID_COVERAGE_OFFSET}u;
const GI_WCG_UNKNOWN_WORDS:u32=${G.unknownWords}u;
const GI_WCG_INVALID:u32=4294967295u;
const GI_WCG_PLANE_READY:u32=0x504c414eu;
fn gi_wcg_word(i:u32)->u32 { return ${atomic?`atomicLoad(&${bufferName}[i])`:`${bufferName}[i]`}; }
fn gi_world_card_grid_level_count()->u32 { return GI_WCG_LEVELS; }
fn gi_world_card_grid_size(level:u32)->f32 { return 0.5 * exp2(f32(level * 2u)); }
fn gi_wcg_center()->vec3f { return bitcast<vec3f>(vec3u(gi_wcg_word(4u),gi_wcg_word(5u),gi_wcg_word(6u))); }
fn gi_wcg_min(level:u32)->vec3f { return gi_wcg_center() - vec3f(16.0 * gi_world_card_grid_size(level)); }
fn gi_wcg_coord(p:vec3f,level:u32)->vec3i { return vec3i(floor((p-gi_wcg_min(level))/gi_world_card_grid_size(level))); }
fn gi_wcg_inside(q:vec3i)->bool { return all(q>=vec3i(0))&&all(q<vec3i(32)); }
fn gi_wcg_address(q:vec3i,level:u32)->u32 {
  if level>=GI_WCG_LEVELS || !gi_wcg_inside(q) { return GI_WCG_INVALID; }
  return GI_WCG_HEADER+(level*GI_WCG_LEVEL_CELLS+u32(q.x)+GI_WCG_DIM*(u32(q.y)+GI_WCG_DIM*u32(q.z)))*GI_WCG_ROW;
}
fn gi_world_card_grid_cell(p:vec3f,level:u32)->u32 {
  if level>=GI_WCG_LEVELS||!all(abs(p)<vec3f(1e20)) {return GI_WCG_INVALID;}
  let relative=(p-gi_wcg_min(level))/gi_world_card_grid_size(level);
  if !all(relative>=vec3f(0))||!all(relative<vec3f(32)) {return GI_WCG_INVALID;}
  return gi_wcg_address(vec3i(floor(relative)),level);
}
fn gi_wcg_cell_center(cell:u32,level:u32)->vec3f {
  let index=(cell-GI_WCG_HEADER)/GI_WCG_ROW-level*GI_WCG_LEVEL_CELLS;
  let coord=vec3u(index%GI_WCG_DIM,(index/GI_WCG_DIM)%GI_WCG_DIM,index/(GI_WCG_DIM*GI_WCG_DIM));
  return gi_wcg_min(level)+(vec3f(coord)+vec3f(0.5))*gi_world_card_grid_size(level);
}
fn gi_world_card_grid_cell_center(cell:u32,level:u32)->vec3f{return gi_wcg_cell_center(cell,level);}
fn gi_wcg_normal_sign(n:vec3f)->vec3f {
  let a=abs(n);
  let axis=select(select(2u,1u,a.y>=a.z),0u,a.x>=max(a.y,a.z));
  return select(-n,n,n[axis]>=0.0);
}
fn gi_wcg_dominant(n:vec3f)->u32{
  let a=abs(n);return select(select(2u,1u,a.y>=a.z),0u,a.x>=max(a.y,a.z));
}
fn gi_wcg_oct(n:vec3f)->vec2f {
  let s=n/(abs(n.x)+abs(n.y)+abs(n.z));
  if s.z>=0.0 { return s.xy; }
  return (vec2f(1.0)-abs(s.yx))*select(vec2f(-1.0),vec2f(1.0),s.xy>=vec2f(0.0));
}
fn gi_wcg_bucket_normal(plane:u32)->vec3f {
  let v=vec2f(f32(plane&1023u),f32((plane>>10u)&1023u))*(2.0/1023.0)-vec2f(1);
  var n=vec3f(v,1.0-abs(v.x)-abs(v.y));
  if n.z<0.0 { n=vec3f((vec2f(1)-abs(n.yx))*select(vec2f(-1.0),vec2f(1.0),n.xy>=vec2f(0.0)),n.z); }
  return normalize(n);
}
fn gi_world_card_grid_plane(n0:vec3f,p:vec3f,cell:u32,level:u32)->u32 {
  if cell<GI_WCG_HEADER||cell>=GI_WCG_COVERAGE||level>=GI_WCG_LEVELS||
    ((cell-GI_WCG_HEADER)/GI_WCG_ROW)/GI_WCG_LEVEL_CELLS!=level||
    !all(abs(n0)<=vec3f(1.001))||abs(dot(n0,n0)-1.0)>0.002 {return 0u;}
  let n=gi_wcg_normal_sign(n0);
  let q=vec2u(round(clamp(gi_wcg_oct(n)*0.5+vec2f(0.5),vec2f(0),vec2f(1))*1023.0));
  let local=dot(n,p-gi_wcg_cell_center(cell,level))/gi_world_card_grid_size(level);
  if !(abs(local)<=1.99) {return 0u;}
  let depth=u32(round((local*0.25+0.5)*4095.0));
  return q.x|(q.y<<10u)|(depth<<20u);
}
fn gi_wcg_raw_plane(n0:vec3f,p:vec3f,cell:u32,level:u32)->vec4u {
  let oriented=gi_wcg_normal_sign(n0);
  // Canonical zero removes only the IEEE sign of zero, not any physical
  // normal or depth bit. The signed distance is local and in world metres.
  let n=select(oriented,vec3f(0),oriented==vec3f(0));
  let local=p-gi_wcg_cell_center(cell,level);
  let distance=dot(n,local);
  return bitcast<vec4u>(vec4f(n,select(distance,0.0,distance==0.0)));
}
fn gi_world_card_grid_exact_plane(cell:u32,level:u32)->vec4f {
  if cell<GI_WCG_HEADER||cell>=GI_WCG_COVERAGE||cell+12u>=GI_WCG_COVERAGE||cell+12u>=arrayLength(&${bufferName})||
    (cell-GI_WCG_HEADER)%GI_WCG_ROW!=0u||level>=GI_WCG_LEVELS||
    ((cell-GI_WCG_HEADER)/GI_WCG_ROW)/GI_WCG_LEVEL_CELLS!=level{return vec4f(0);}
  let raw=vec4u(gi_wcg_word(cell+5u),gi_wcg_word(cell+6u),gi_wcg_word(cell+7u),gi_wcg_word(cell+8u));
  if gi_wcg_word(cell+9u)!=GI_WCG_PLANE_READY{return vec4f(0);}
  let plane=bitcast<vec4f>(raw);
  if !all(abs(plane.xyz)<=vec3f(1.001))||abs(dot(plane.xyz,plane.xyz)-1.0)>0.002||
     !(abs(plane.w)<=1.99*gi_world_card_grid_size(level)){return vec4f(0);}
  return plane;
}
// An actual source triangle's projection must completely contain every
// indicated microtile. Geometry coverage is NOT a material or radiance
// coverage assertion; callers still need the real source/material footprint.
// This returns only a conservative projected-disc coverage (bounding square
// includes the entire disc). The caller must use the actual raw plane hit.
fn gi_world_card_grid_geometry_covered(cell:u32,level:u32,p:vec3f,radius:f32)->bool{
  let plane=gi_world_card_grid_exact_plane(cell,level);
  if !(dot(plane.xyz,plane.xyz)>0.99)||!all(abs(p)<vec3f(1e20))||!(radius>=0.0&&radius<1e20){return false;}
  let span=gi_world_card_grid_size(level);let center=gi_wcg_cell_center(cell,level);
  let w=gi_wcg_dominant(plane.xyz);let u=(w+1u)%3u;let v=(w+2u)%3u;
  let q=vec2f(p[u]-center[u],p[v]-center[v]);
  let pad=max(1e-6*span,2e-7*max(abs(p[u]),abs(p[v])));
  let low=(q-vec2f(radius+pad))/span*8.0+vec2f(4);
  let high=(q+vec2f(radius+pad))/span*8.0+vec2f(4);
  if !all(low>=vec2f(0))||!all(high<vec2f(8)){return false;}
  let a=vec2u(floor(low));let b=vec2u(floor(high));
  let mask0=gi_wcg_word(cell+10u);let mask1=gi_wcg_word(cell+11u);
  for(var y=a.y;y<=b.y;y++){for(var x=a.x;x<=b.x;x++){
    let bit=y*8u+x;let word=select(mask0,mask1,bit>=32u);
    if (word&(1u<<(bit&31u)))==0u{return false;}
  }}
  return true;
}
fn gi_world_card_grid_owner(cell:u32)->u32 {
  if cell<GI_WCG_HEADER||cell>=GI_WCG_COVERAGE||cell+12u>=GI_WCG_COVERAGE||cell+12u>=arrayLength(&${bufferName})||
    (cell-GI_WCG_HEADER)%GI_WCG_ROW!=0u {return 0u;}
  let owner=gi_wcg_word(cell);let plane=gi_wcg_word(cell+2u);
  if owner==0u||gi_wcg_word(cell+1u)!=~owner||plane==0u||gi_wcg_word(cell+3u)!=~plane {return 0u;}
  let level=((cell-GI_WCG_HEADER)/GI_WCG_ROW)/GI_WCG_LEVEL_CELLS;
  let exact=gi_world_card_grid_exact_plane(cell,level);
  if !(dot(exact.xyz,exact.xyz)>0.99){return 0u;}
  return owner;
}
fn gi_wcg_coverage(ordinal:u32)->bool {
  return ordinal<gi_wcg_word(2u)&&GI_WCG_COVERAGE+ordinal<arrayLength(&${bufferName})&&gi_wcg_word(GI_WCG_COVERAGE+ordinal)==0x80000000u;
}
fn gi_wcg_valid(lease:u32)->bool {
  return arrayLength(&${bufferName})>=GI_WCG_COVERAGE+GI_WCG_UNKNOWN_WORDS&&
    gi_wcg_word(0u)==${G.magic}u&&lease!=0u&&gi_wcg_word(1u)==lease&&
    gi_wcg_word(2u)<=gi_wcg_word(3u)&&gi_wcg_word(3u)<=arrayLength(&${bufferName})-GI_WCG_COVERAGE-GI_WCG_UNKNOWN_WORDS;
}
`;
}
export function giWorldCardGridAtomicWgsl(bufferName:string):string {
  return geometryGridFunctions(bufferName,true);
}
export function giWorldCardGridGeometryWgsl(bufferName:string):string {
  return geometryGridFunctions(bufferName,false);
}

// Single cold seal between geometry raster and representative emission.
// No additional resident allocation, no re-read of geometry or radiance.
export const GI_WORLD_CARD_GRID_SEAL_WGSL=/* wgsl */`
@group(0) @binding(0) var<storage,read_write> grid:array<atomic<u32>>;
${giWorldCardGridAtomicWgsl("grid")}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 if id.x>=GI_WCG_LEVELS*GI_WCG_LEVEL_CELLS{return;}
 let cell=GI_WCG_HEADER+id.x*GI_WCG_ROW;
 var owner=gi_wcg_word(cell);let bucket=gi_wcg_word(cell+2u);
 // All three raster levels cover the actual same geometry. Independently
 // roundoff cannot allow an empty ancestor to erase a nonempty child:
 // explicitly close that condition from *raw* finer occupancy in the
 // overlapping aligned domains. A contradiction is unknown, never a hit.
 let level=id.x/GI_WCG_LEVEL_CELLS;
 if owner==0u&&level>0u{
   let span=gi_world_card_grid_size(level);let center=gi_wcg_cell_center(cell,level);
   for(var finer=0u;finer<level&&owner==0u;finer++){
     if gi_world_card_grid_cell(center,finer)==GI_WCG_INVALID{continue;}
     let childSpan=gi_world_card_grid_size(finer);
     let first=vec3i(round((center-vec3f(span*.5)-gi_wcg_min(finer))/childSpan));
     let count=i32(round(span/childSpan));
     for(var z=0;z<count&&owner==0u;z++){for(var y=0;y<count&&owner==0u;y++){for(var x=0;x<count&&owner==0u;x++){
       let child=gi_wcg_address(first+vec3i(x,y,z),finer);
       if child==GI_WCG_INVALID||gi_wcg_word(child)!=0u{owner=GI_WCG_INVALID;}
     }}}
   }
   if owner==GI_WCG_INVALID{atomicStore(&grid[cell],owner);}
 }
 let raw=vec4u(gi_wcg_word(cell+5u),gi_wcg_word(cell+6u),gi_wcg_word(cell+7u),gi_wcg_word(cell+8u));
 let inverse=vec4u(gi_wcg_word(cell+9u),gi_wcg_word(cell+10u),gi_wcg_word(cell+11u),gi_wcg_word(cell+12u));
 let valid=owner!=0u&&gi_wcg_word(cell+1u)==~owner&&bucket!=0u&&gi_wcg_word(cell+3u)==~bucket&&all(raw==~inverse)&&gi_wcg_coverage(owner-1u);
 atomicStore(&grid[cell+9u],select(0u,GI_WCG_PLANE_READY,valid));
 let source=gi_wcg_word(cell+4u);let unique=valid&&source!=0xffffffffu&&source==~gi_wcg_word(cell+13u);
 let merged=gi_wcg_word(cell+14u);let mergedUnique=unique&&merged!=0xffffffffu&&merged==~gi_wcg_word(cell+15u);
 atomicStore(&grid[cell+14u],0u);atomicStore(&grid[cell+15u],select(0u,merged+1u,mergedUnique));
 atomicStore(&grid[cell+4u],0u);atomicStore(&grid[cell+13u],0u);
 atomicStore(&grid[cell+10u],0u);atomicStore(&grid[cell+11u],0u);atomicStore(&grid[cell+12u],select(0u,source+1u,unique));
}
`;

/** Query returns one candidate *geometry interval*, not a fabricated hit or
 * sampled light. The real card's actual bounded disk/side/source must
 * intersect that interval; an occupied incompatible cell is exact debt.
 * Every candidate or finite clear segment still requires current
 * unrepresented-source competition (giWorldCardGridRiskWgsl). */
export function giWorldCardGridWgsl(bufferName:string):string {
  return geometryGridFunctions(bufferName,false)+/* wgsl */`
struct GiWorldCardGridHit {kind:u32,cell:u32,owner:u32,tEnter:f32,tExit:f32,plane:u32,level:u32}
fn gi_wcg_unknown()->GiWorldCardGridHit {return GiWorldCardGridHit(0u,GI_WCG_INVALID,0u,0.0,0.0,0u,0u);}
fn gi_world_card_grid_query(o:vec3f,d:vec3f,tMin:f32,tMax:f32,lease:u32)->GiWorldCardGridHit {return gi_world_card_grid_query_spawn(o,d,tMin,tMax,lease,0u,0u,-1.0,false);}
// sourceOwner and packed are the actual certified Core8 prior source rule.
// The self-floor sentinel retains its original same-owner extent only.
fn gi_world_card_grid_query_spawn(o:vec3f,d:vec3f,tMin:f32,tMax:f32,lease:u32,sourceOwner:u32,packed:u32,selfFloor:f32,exactSpawn:bool)->GiWorldCardGridHit {
  if !gi_wcg_valid(lease)||!all(abs(o)<vec3f(1e20))||!all(abs(d)<=vec3f(1.001))||
    abs(dot(d,d)-1.0)>0.002||!(tMin>=0.0&&tMax>tMin&&tMax<1e20) {return gi_wcg_unknown();}
  var t=tMin;var limit=tMax;var domainComplete=true;
  if gi_wcg_word(10u)!=0u {
    let low=bitcast<vec3f>(vec3u(gi_wcg_word(12u),gi_wcg_word(13u),gi_wcg_word(14u)));
    let high=bitcast<vec3f>(vec3u(gi_wcg_word(16u),gi_wcg_word(17u),gi_wcg_word(18u)));
    let start=o+d*tMin;
    if !all(start>=low)||!all(start<=high){return gi_wcg_unknown();}
    for(var a=0u;a<3u;a++){
      if d[a]>0.0 {limit=min(limit,(high[a]-o[a])/d[a]);}
      if d[a]<0.0 {limit=min(limit,(low[a]-o[a])/d[a]);}
    }
    domainComplete=limit>=tMax;
  }
  // At most ~96 cell boundary crossings per level through a 32^3 cube.
  // The finite guard is not a miss; uncompleted work is exact debt.
  for(var step=0u;step<384u;step++){
    if t>=limit {if domainComplete{return GiWorldCardGridHit(2u,GI_WCG_INVALID,0u,tMin,tMax,0u,0u);}return gi_wcg_unknown();}
    let p=o+d*t;
    var level=GI_WCG_LEVELS;var cell=GI_WCG_INVALID;var coord=vec3i(0);
    // Traverse coarse-to-fine, not finest-first DDA. Each coarse cell is
    // independently rasterized from all real covered source triangles; an
    // empty one proves the corresponding full interval can be skipped.
    // The centered nested domains are aligned to their coarser cell edges
    // (32 cells at 0.5/2/8 m), so an empty parent cannot skip a finer clip
    // domain's occupied segment. The actual TLAS uncovered-source check
    // remains required before any final hit or clear segment is consumed.
    for(var tier=GI_WCG_LEVELS;tier>0u;tier--){
      let l=tier-1u;
      let span=gi_world_card_grid_size(l);
      // Select the entering cell on floating-point boundary ties. Source
      // raster boxes are expanded outward by at least this rounding envelope.
      let q=(p-gi_wcg_min(l))/span;
      if !all(abs(q)<vec3f(64)) {continue;}
      let face=round(q);
      let near=abs(q-face)<=vec3f(0.00001)+4.0e-7*abs(p)/span;
      let c=vec3i(select(floor(q),face-select(vec3f(0),vec3f(1),d<vec3f(0)),near));
      let at=gi_wcg_address(c,l);
      if at!=GI_WCG_INVALID {
        level=l;cell=at;coord=c;
        if gi_wcg_word(at)==0u{break;}
      }
    }
    if cell==GI_WCG_INVALID {return gi_wcg_unknown();}
    let span=gi_world_card_grid_size(level);
    let low=gi_wcg_min(level)+vec3f(coord)*span;
    let upper=low+vec3f(span);
    var exit=limit;
    for(var a=0u;a<3u;a++){
      if d[a]>0.0 {exit=min(exit,(upper[a]-o[a])/d[a]);}
      if d[a]<0.0 {exit=min(exit,(low[a]-o[a])/d[a]);}
    }
    if !(exit>t) {return gi_wcg_unknown();}
    let occupied=gi_wcg_word(cell);
    if occupied!=0u {
      let owner=gi_world_card_grid_owner(cell);
      if owner==0u||!gi_wcg_coverage(owner-1u) {return gi_wcg_unknown();}
      let plane=gi_wcg_word(cell+2u);
      let n=gi_wcg_bucket_normal(plane);
      let local=(f32(plane>>20u)*(4.0/4095.0)-2.0)*span;
      let center=gi_wcg_cell_center(cell,level);
      // The normal/distance buckets bound the actual triangles. No ray can
      // skip an occupied cell unless it misses this entire conservative slab.
      let pad=0.02*span+max(0.0001,2.0e-6*max(abs(center.x),max(abs(center.y),abs(center.z))));
      let h=dot(n,o-center)-local;
      let denom=dot(n,d);var a=t;var b=exit;
      if abs(denom)<=1e-8 {
        if abs(h+denom*t)>pad+abs(denom)*(exit-t) {t=exit;continue;}
      } else {
        let p0=(-pad-h)/denom;let p1=(pad-h)/denom;
        a=max(a,min(p0,p1));b=min(b,max(p0,p1));
        if a>b {t=exit;continue;}
      }
      // Strictly unique original triangle: Core8 excludes this exact source,
      // not all triangles of the same instance or same physical plane.
      if exactSpawn&&owner==sourceOwner&&packed!=0xffffffffu&&gi_wcg_word(cell+12u)==packed+1u{t=exit;continue;}
      if sourceOwner==owner&&selfFloor>=tMin&&b<=selfFloor{t=exit;continue;}
      // Only the actual sealed F32 plane can prove this conservative slab
      // contains no physical intersection. Bound roundoff from all input
      // points (cell claim permits 32 spans), world origin and evaluation.
      let ep=gi_world_card_grid_exact_plane(cell,level);
      let s0=select(t,max(t,selfFloor),sourceOwner==owner&&selfFloor>=tMin);
      if s0>=exit{t=exit;continue;}
      let dp0=o+d*s0-center;let dp1=o+d*exit-center;
      let maxWorld=max(abs(o),max(abs(center),max(abs(o+d*s0),abs(o+d*exit))));
      let eps=0.00003*span+0.000008*max(maxWorld.x,max(maxWorld.y,maxWorld.z));
      let p0=dot(ep.xyz,dp0)-ep.w;let p1=dot(ep.xyz,dp1)-ep.w;
      if (p0>eps&&p1>eps)||(p0< -eps&&p1< -eps){t=exit;continue;}
      return GiWorldCardGridHit(1u,cell,owner,a,b,plane,level);
    }
    t=exit;
  }
  return gi_wcg_unknown();
}
`;
}

/** Uses the same immutable resident VG exact source and V5 geometry decode as
 * GiSceneSurfaceDemand. No per-triangle persistent record. Each workgroup
 * corresponds to one full actual instance-cluster task, and completion is
 * published only after every real triangle was decoded and rasterized. */
export function giWorldCardGridBuildWgsl(bankCount:number,emit=false):string {
  return /* wgsl */`
${residentGeometryBanks(0,0,bankCount)}
${GPU_INSTANCE_RECORD_WGSL}
@group(0) @binding(4) var<storage,read> directory:array<u32>;
@group(0) @binding(5) var<storage,read> instances:array<EEngineInstanceRecord>;
struct Task {identity:vec4u,source:vec4u,address:vec4u}
@group(0) @binding(6) var<storage,read> tasks:array<Task>;
@group(0) @binding(7) var<storage,read_write> grid:array<atomic<u32>>;
@group(0) @binding(8) var<uniform> params:vec4u;
@group(0) @binding(9) var<storage,read_write> winners:array<atomic<u32>>;
${emit?`${GI_SCENE_SURFACE_SAMPLE_WGSL}
@group(0) @binding(10) var<storage,read_write> samples:array<GiSceneSurfaceSample>;
@group(0) @binding(11) var<storage,read_write> receipt:array<atomic<u32>>;
@group(0) @binding(12) var<storage,read_write> cellIds:array<u32>;`:""}
var<private> representativeIdentity:vec4u;
var<private> representativeGeometry:vec4u;
var<private> representativeAddress:vec4u;
var<private> representativeTriangle:u32;

${giWorldCardGridAtomicWgsl("grid")}
const FORMAT_ADDRESS=0x80000000u;
var<private> sourceBank:u32;
var<private> formatWord:u32;
fn geometry_v5_word(word:u32)->u32 {
 if word>=FORMAT_ADDRESS/4u{return directory[formatWord+word-FORMAT_ADDRESS/4u];}
 return resident_bank_word(sourceBank,word);
}
fn bank_words(bank:u32)->u32 {
 ${Array.from({length:bankCount},(_,i)=>`if bank==${i}u{return arrayLength(&resident_bank_${i});}`).join("")}
 return 0u;
}
${GEOMETRY_SOURCE_DECODE_V5_WGSL}
var<workgroup> failed:atomic<u32>;
var<workgroup> collectiveOk:u32;
fn uniform_ok(lid:u32,ok:bool)->bool{if lid==0u{collectiveOk=u32(ok); }return workgroupUniformLoad(&collectiveOk)!=0u;}
fn wp(inst:EEngineInstanceRecord,p:vec3f)->vec3f {
 return inst.current_affine_0.xyz*p.x+inst.current_affine_1.xyz*p.y+inst.current_affine_2.xyz*p.z+
   vec3f(inst.current_affine_0.w,inst.current_affine_1.w,inst.current_affine_2.w);
}
fn claim(at:u32,owner:u32,plane:u32,raw:vec4u,stable:bool) {
 let sourceAt=representativeAddress.x+${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+(representativeAddress.y>>7u)*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
 let source=select(0xffffffffu,(sourceAt<<5u)|(representativeAddress.y&127u),sourceAt>=representativeAddress.x&&sourceAt<0x07ffffffu&&(sourceAt&3u)==0u);
 atomicMax(&grid[at+4u],source);atomicMax(&grid[at+13u],~source);
 let merged=select(0xffffffffu,(representativeAddress.z<<7u)|(representativeAddress.y&127u),representativeAddress.z<0x02000000u);
 atomicMax(&grid[at+14u],merged);atomicMax(&grid[at+15u],~merged);
 atomicMax(&grid[at],owner);atomicMax(&grid[at+1u],~owner);
 atomicMax(&grid[at+2u],plane);atomicMax(&grid[at+3u],~plane);
  for(var i=0u;i<4u;i++){
    // An inaccurate/uncertifiable raw plane invalidates this cell no
    // matter which other actual triangles claim it concurrently.
    atomicMax(&grid[at+5u+i],select(0xffffffffu,raw[i],stable));
    atomicMax(&grid[at+9u+i],select(0xffffffffu,~raw[i],stable));
  }
}
// Conservative triangle/box SAT, incl. plane and nine cross-edge axes.
// A near-zero axis is not an independent separating plane.
fn separates(axis:vec3f,a:vec3f,b:vec3f,c:vec3f,half:f32)->bool {
 let length1=abs(axis.x)+abs(axis.y)+abs(axis.z);
 if !(length1>1e-15&&length1<1e30) {return false;}
 let v=axis/length1;let p=vec3f(dot(v,a),dot(v,b),dot(v,c));
 let r=half+2e-6*max(abs(p.x),max(abs(p.y),abs(p.z)));
 return min(p.x,min(p.y,p.z))>r||max(p.x,max(p.y,p.z))< -r;
}
fn intersects(a0:vec3f,b0:vec3f,c0:vec3f,center:vec3f,n:vec3f,half:f32)->bool {
 let a=a0-center;let b=b0-center;let c=c0-center;
 let low=min(a,min(b,c));let high=max(a,max(b,c));
 if any(low>vec3f(half))||any(high<vec3f(-half))||separates(n,a,b,c,half){return false;}
 let edges=array<vec3f,3>(b-a,c-b,a-c);
 for(var i=0u;i<3u;i++){
  let e=edges[i];
  if separates(vec3f(0,e.z,-e.y),a,b,c,half)||
     separates(vec3f(-e.z,0,e.x),a,b,c,half)||
     separates(vec3f(e.y,-e.x,0),a,b,c,half){return false;}
 }
 return true;
}
${emit?`
fn cross2(a:vec2f,b:vec2f)->f32{return a.x*b.y-a.y*b.x;}
fn projected_inside(p:vec2f,a:vec2f,b:vec2f,c:vec2f,orientation:f32,margin:f32)->bool{
 return orientation*cross2(b-a,p-a)>margin&&orientation*cross2(c-b,p-b)>margin&&orientation*cross2(a-c,p-c)>margin;
}
fn fully_covered(a:vec2f,b:vec2f,c:vec2f,lo:vec2f,hi:vec2f,orientation:f32,margin:f32)->bool{
 return projected_inside(lo,a,b,c,orientation,margin)&&projected_inside(vec2f(lo.x,hi.y),a,b,c,orientation,margin)&&
  projected_inside(vec2f(hi.x,lo.y),a,b,c,orientation,margin)&&projected_inside(hi,a,b,c,orientation,margin);
}
fn cover_microtiles(a0:vec3f,b0:vec3f,c0:vec3f,n:vec3f,center:vec3f,size:f32,at:u32,level:u32,owner:u32){
 // All raw extrema were resolved in the prior ordered seal. This function
 // never publishes coverage in conflicted/unknown/partial sources.
 if gi_world_card_grid_owner(at)!=owner{return;}
 let plane=gi_world_card_grid_exact_plane(at,level);
 if any(gi_wcg_raw_plane(n,a0,at,level)!=bitcast<vec4u>(plane)){return;}
 let w=gi_wcg_dominant(plane.xyz);let u=(w+1u)%3u;let v=(w+2u)%3u;
 let a=vec2f(a0[u]-center[u],a0[v]-center[v]);
 let b=vec2f(b0[u]-center[u],b0[v]-center[v]);
 let c=vec2f(c0[u]-center[u],c0[v]-center[v]);
 let signedArea=cross2(b-a,c-a);
 let orientation=select(-1.0,1.0,signedArea>0.0);
 let magnitude=max(length(a),max(length(b),length(c)))+size;
 let edge=max(length(b-a),max(length(c-b),length(a-c)));
 // Padded inside test excludes uncertain edge/vertex ties and covers the
 // floating-point area-product error in each local 2D edge equation.
 let margin=max(1e-12*size*size,1e-5*magnitude*edge);
 if !(abs(signedArea)>margin){return;}
 let half=size*.5;let unit=size*.125;
 if fully_covered(a,b,c,vec2f(-half),vec2f(half),orientation,margin){
   atomicOr(&grid[at+10u],0xffffffffu);atomicOr(&grid[at+11u],0xffffffffu);return;
 }
 let low=min(a,min(b,c));let high=max(a,max(b,c));
 let mn=vec2i(clamp(floor((low+vec2f(half))/unit),vec2f(0),vec2f(7)));
 let mx=vec2i(clamp(floor((high+vec2f(half))/unit),vec2f(0),vec2f(7)));
 var mask=vec2u(0);
 for(var y=mn.y;y<=mx.y;y++){for(var x=mn.x;x<=mx.x;x++){
   let lo=vec2f(f32(x),f32(y))*unit-vec2f(half);let hi=lo+vec2f(unit);
   // Four actual projected corners strictly inside one actual triangle
   // certify the complete convex microtile. Multiple triangles contribute
   // by OR; adjacent partial tiles are deliberately not fabricated as full.
   if fully_covered(a,b,c,lo,hi,orientation,margin){
     let bit=u32(y*8+x);mask[bit>>5u]|=1u<<(bit&31u);
   }
 }}
 if mask.x!=0u{atomicOr(&grid[at+10u],mask.x);}
 if mask.y!=0u{atomicOr(&grid[at+11u],mask.y);}
}`:""}
struct CardPoly{v:array<vec3f,12>,count:u32}
fn clip_card(poly:CardPoly,values:vec3f,bound:f32,sign:f32)->CardPoly{
 var out:CardPoly; if poly.count==0u{return out;}
 var a=poly.v[poly.count-1u];var da=(dot(a,values)-bound)*sign;
 for(var i=0u;i<poly.count;i++){
  let b=poly.v[i];let db=(dot(b,values)-bound)*sign;
  if (da<0.0&&db>0.0)||(da>0.0&&db<0.0){if out.count>=12u{return CardPoly(array<vec3f,12>(),0u);}out.v[out.count]=mix(a,b,clamp(da/(da-db),0.0,1.0));out.count++;}
  if db>=0.0{if out.count>=12u{return CardPoly(array<vec3f,12>(),0u);}out.v[out.count]=b;out.count++;}
  a=b;da=db;
 }
 return out;
}
fn representative(a:vec3f,b:vec3f,c:vec3f,n:vec3f,center:vec3f,size:f32,at:u32,level:u32,owner:u32,plane:u32){
 // Only the actual finest active clip shell supplies birth; coarse overlap
 // is entirely covered by the finer level and does not duplicate samples.
 if level>0u&&gi_world_card_grid_cell(center,level-1u)!=GI_WCG_INVALID{return;}
 if representativeTriangle>=0x00fffffeu{return;}
 var poly:CardPoly;poly.count=3u;poly.v[0]=vec3f(1,0,0);poly.v[1]=vec3f(0,1,0);poly.v[2]=vec3f(0,0,1);
 for(var k=0u;k<3u;k++){
  let values=vec3f(a[k],b[k],c[k]);
  poly=clip_card(clip_card(poly,values,center[k]-size*.5,1.0),values,center[k]+size*.5,-1.0);
 }
 if poly.count<3u{return;}
 var w=vec3f(0);var sum=0.0;let p0=poly.v[0];
 for(var k=1u;k+1u<poly.count;k++){
  let p1=poly.v[k];let p2=poly.v[k+1u];let v=p1.yz-p0.yz;let z=p2.yz-p0.yz;
  let area=abs(v.x*z.y-v.y*z.x);sum+=area;w+=(p0+p1+p2)*(area/3.0);
 }
 if !(sum>0.0){return;}
 w=max(w/sum,vec3f(0));w/=dot(w,vec3f(1));
 let p=a*w.x+b*w.y+c*w.z;
 let twoArea=length(cross(b-a,c-a));
 let edge=vec3f(length(c-b),length(c-a),length(b-a));
 let d=w*twoArea/edge;
 let radius=max(0.0,min(size*.5,min(d.x,min(d.y,d.z))));
 if !(radius>0.0&&radius<=size*.5)||!all(abs(p)<vec3f(1e20)){return;}
 // Exact winner identity, not a hash. The 8-bit rank favors actual
 // interior support; the remaining 24 bits select a full task/triangle.
 let rank=max(1u,u32(round(clamp(radius/(size*.5),0.0,1.0)*255.0)));
 let candidate=(rank<<24u)|(0x00ffffffu-representativeTriangle);
 let slot=(at-GI_WCG_HEADER)/GI_WCG_ROW;
 ${emit?`
 if atomicLoad(&winners[slot])!=candidate||gi_world_card_grid_owner(at)!=owner||gi_wcg_word(at+2u)!=plane||!gi_wcg_coverage(owner-1u){return;}
 let cap=min(params.z,min(arrayLength(&samples),arrayLength(&cellIds)));let sides=select(1u,2u,(representativeIdentity.w&${F.DoubleSided}u)!=0u);
 let bits=pack2x16float(vec2f(radius,0))&65535u;
 let conservativeRadius=select(bits,bits-1u,bits>0u&&unpack2x16float(bits).x>radius)<<16u;
 for(var side=0u;side<sides;side++){
  let out=atomicAdd(&receipt[0],1u);if out>=cap{atomicAdd(&receipt[6],1u);continue;}
  let front=side==0u;
  samples[out]=GiSceneSurfaceSample(p,sum*twoArea*.5,n*select(-1.0,1.0,front),u32(front)|conservativeRadius,
    representativeIdentity,representativeGeometry,vec4f(w,f32(front)),representativeAddress);
  cellIds[out]=at;
 }
 `:"atomicMax(&winners[slot],candidate);"}
}
fn raster(a:vec3f,b:vec3f,c:vec3f,n:vec3f,owner:u32) {
 let an=abs(n);let w=select(select(2u,1u,an.y>=an.z),0u,an.x>=max(an.y,an.z));
 let u=(w+1u)%3u;let v=(w+2u)%3u;
 let low=min(a,min(b,c));let high=max(a,max(b,c));
 // Padding includes local decode/affine f32 rounding and DDA boundary tie.
 let magnitude=max(abs(low),abs(high));
 let round=max(0.0001,4e-6*max(magnitude.x,max(magnitude.y,magnitude.z)));
 for(var level=0u;level<GI_WCG_LEVELS;level++){
   let size=gi_world_card_grid_size(level);let origin=gi_wcg_min(level);
   let first=(low-origin-vec3f(round))/size;let last=(high-origin+vec3f(round))/size;
   if any(first>=vec3f(32))||any(last<vec3f(0)) {continue;}
   let mn=vec3i(clamp(floor(first),vec3f(0),vec3f(31)));
   let mx=vec3i(clamp(floor(last),vec3f(0),vec3f(31)));
   let half=size*.5+round;
   // Dominant-axis planar scan: no volume-size loop for a huge triangle.
   // All columns of its conservative projection are visited; depth bound
   // contains its entire plane over the padded column.
   for(var i=mn[u];i<=mx[u];i++){
    for(var j=mn[v];j<=mx[v];j++){
      var q=vec3i(0);q[u]=i;q[v]=j;
      var center=origin+(vec3f(q)+vec3f(.5))*size;
      let depth=a[w]-(n[u]*(center[u]-a[u])+n[v]*(center[v]-a[v]))/n[w];
      let r=(abs(n[u])+abs(n[v]))*half/abs(n[w])+round;
      let z0=max(mn[w],i32(clamp(floor((depth-r-origin[w])/size),0.0,31.0)));
      let z1=min(mx[w],i32(clamp(floor((depth+r-origin[w])/size),0.0,31.0)));
      for(var k=z0;k<=z1;k++){
       q[w]=k;center[w]=origin[w]+(f32(k)+.5)*size;
       if intersects(a,b,c,center,n,half){
        let at=gi_wcg_address(q,level);let plane=gi_world_card_grid_plane(n,a,at,level);
        ${emit?"":`let raw=gi_wcg_raw_plane(n,a,at,level);
        // Require the same raw local physical plane at every actual vertex.
        // Non-coplanar triangles and even f32-dependent inconsistent plane
        // reconstruction stay exact. Use an explicit local arithmetic bound
        // for the source points (32 cell widths), not a bucket-depth epsilon.
        // The roundoff on the dot is at most ~32*size*3*2^-23 ≈ 1.15e-5*size;
        // within that source arithmetic precision there is no coarser merge.
        let extent=max(abs(a-center),max(abs(b-center),abs(c-center)));
        let stable=all(extent<=vec3f(32.0*size))&&
          all(raw==gi_wcg_raw_plane(n,b,at,level))&&all(raw==gi_wcg_raw_plane(n,c,at,level));
        claim(at,owner,plane,raw,stable);`}
        ${emit?"cover_microtiles(a,b,c,n,center,size,at,level,owner);":""}
        representative(a,b,c,n,center,size,at,level,owner,plane);
       }
      }
    }
   }
 }
}
@compute @workgroup_size(64) fn main(@builtin(workgroup_id) wg:vec3u,@builtin(local_invocation_index) lid:u32) {
 if wg.x>=params.x||wg.x>=arrayLength(&tasks){return;}
 let t=tasks[wg.x];let ordinal=t.identity.x;let at=t.identity.y;let row=t.identity.z;let count=t.identity.w;
 if !uniform_ok(lid,ordinal<gi_wcg_word(2u)&&ordinal<arrayLength(&instances)&&at<arrayLength(&directory)&&
   arrayLength(&directory)-at>=28u&&count>0u&&count<=128u&&t.address.x<0x7fffffffu){return;}
 let inst=instances[ordinal];
 if !uniform_ok(lid,eengine_instance_active(inst)&&(inst.flags&${GI_WORLD_CARD_GRID_REJECT}u)==0u&&
  (inst.flags&${F.VirtualGeometry}u)!=0u&&inst.dynamic_revision==0u&&
  inst.product_table_slot==t.source.x&&eengine_instance_geometry_generation(inst)==t.source.y&&inst.geometry_record_index==t.source.w){return;}
 let segmentOffset=${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4}u+row*${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4}u;
 if !uniform_ok(lid,at>=segmentOffset&&directory[at-segmentOffset]==${GEOMETRY_QUERY_DIRECTORY_MAGIC}u&&
    directory[at+6u]==5u&&directory[at+15u]==t.source.z&&directory[at+3u]==count){return;}
 let segment=at-segmentOffset;sourceBank=directory[at+20u];formatWord=at+24u;
 let groupBase=directory[at+21u];let payload=directory[at+22u];
 let meshletOff=${OEGPACK_V4_GROUP_HEADER_BYTES}u+directory[at+2u]*${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u;
 if !uniform_ok(lid,sourceBank<${bankCount}u&&meshletOff+${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u<=payload&&
   payload<=0x40000000u&&groupBase<=0x40000000u-payload&&groupBase/4u<=bank_words(sourceBank)&&
   (payload+3u)/4u<=bank_words(sourceBank)-groupBase/4u){return;}
 let mesh=geometry_v5_meshlet_header(groupBase+meshletOff);let format=geometry_v5_format(FORMAT_ADDRESS);
 if !uniform_ok(lid,mesh.triangle_count==count&&mesh.vertex_count>0u&&mesh.vertex_count<=255u&&format.stride>0u&&
  mesh.vertex_byte_offset<=payload&&mesh.vertex_count<=(payload-mesh.vertex_byte_offset)/max(format.stride,1u)&&
  mesh.triangle_byte_offset<=payload&&count<=(payload-mesh.triangle_byte_offset)/4u){return;}
 let srcBase=directory[at+18u];
 if !uniform_ok(lid,srcBase<=arrayLength(&directory)-segment&&count<=arrayLength(&directory)-segment-srcBase){return;}
 if lid==0u{atomicStore(&failed,0u);}
 workgroupBarrier();
 for(var k=lid;k<count;k+=64u){
   let tri=resident_bank_word(sourceBank,((groupBase+mesh.triangle_byte_offset)>>2u)+k);
   // Winding is unchanged in the resident triplet rotation. Geometric
   // position/plane coverage is independent of the source attribute order.
   let orig=vec3u(tri&255u,(tri>>8u)&255u,(tri>>16u)&255u);let rot=(tri>>24u)&3u;
   var idx=orig;if rot==1u{idx=orig.zxy;}if rot==2u{idx=orig.yzx;}
   if any(idx>=vec3u(mesh.vertex_count))||directory[segment+srcBase+k]==0xffffffffu{
     atomicOr(&failed,1u);continue;
   }
   let vert=groupBase+mesh.vertex_byte_offset;
   let a=wp(inst,frame_vertex_position_v5(vert,mesh,format,idx.x));
   let b=wp(inst,frame_vertex_position_v5(vert,mesh,format,idx.y));
   let c=wp(inst,frame_vertex_position_v5(vert,mesh,format,idx.z));
   let crossN=cross(b-a,c-a);let len=length(crossN);
   if !all(abs(a)<vec3f(1e20))||!all(abs(b)<vec3f(1e20))||!all(abs(c)<vec3f(1e20))||!(len>1e-12&&len<1e24){
     atomicOr(&failed,1u);continue;
   }
   representativeIdentity=vec4u(1u,ordinal,inst.material_handle,inst.flags);
   representativeGeometry=vec4u(t.source.xy,directory[segment+srcBase+k],t.source.z);
   representativeAddress=vec4u(segment,(row<<7u)|k,t.address.x,t.source.w);
   representativeTriangle=select(0xffffffffu,(params.y+wg.x)*128u+k,params.y+wg.x<131071u);
   raster(a,b,c,crossN/len,ordinal+1u);
 }
 workgroupBarrier();
 if ${emit?"false":"lid==0u&&atomicLoad(&failed)==0u"} {
   // Remaining actual task count was seeded by CPU only for fully covered
   // current cut assets. A failed task leaves a nonzero debt on this source.
   let old=atomicLoad(&grid[GI_WCG_COVERAGE+ordinal]);
   if (old&0x80000000u)!=0u&&old!=0x80000000u{atomicSub(&grid[GI_WCG_COVERAGE+ordinal],1u);}
 }
}
`;
}

/** Marks only unrepresented/unsafe actual TLAS leaves and their ancestry in
 * a compact bitset. Current risk packets include dynamic, omitted and
 * incomplete geometry. No copy of the heap and no per-ray full TLAS walk. */
export const GI_WORLD_CARD_GRID_MARK_WGSL=/* wgsl */`
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
@group(0) @binding(0) var<storage,read_write> grid:array<atomic<u32>>;
@group(0) @binding(1) var<storage,read> risk:array<u32>;
@group(0) @binding(2) var<storage,read> sources:array<EEngineInstanceRecord>;
@group(0) @binding(3) var<storage,read> transforms:array<GeometryQueryInstance>;
${giWorldCardGridAtomicWgsl("grid")}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 if !gi_wcg_valid(gi_wcg_word(1u))||arrayLength(&risk)<20u||risk[1]!=2u||risk[2]!=gi_wcg_word(1u){return;}
 let limit=risk[3];let count=risk[0];
 if limit==0u||limit>65536u||(limit&(limit-1u))!=0u||count!=limit*2u||count>(arrayLength(&risk)-4u)/8u{return;}
 if id.x==0u{atomicStore(&grid[8u],count);atomicStore(&grid[9u],risk[2]);}
 if id.x>=limit{return;}
 let node=limit+id.x;let at=4u+node*8u;let flags=risk[at+7u];
 if (flags&1u)==0u{return;}
 let ordinal=risk[at+3u];
 // The legacy risk bit also includes small and thin opaque geometry because
 // that geometry was excluded from the previous SDF representation. Actual
 // triangle coverage makes size irrelevant here, but never authorizes a
 // current malformed transform or a moving/transparent/alpha source.
 if gi_wcg_coverage(ordinal)&&ordinal<arrayLength(&sources)&&ordinal<arrayLength(&transforms){
   let s=sources[ordinal];let t=transforms[ordinal];
   if eengine_instance_active(s)&&(s.flags&${GI_WORLD_CARD_GRID_REJECT}u)==0u&&s.dynamic_revision==0u&&
     (t.shardGenerationMaskFlags[3]&0x80000000u)==0u&&t.shardGenerationMaskFlags[2]!=0u&&
     (flags&4u)==0u{return;}
 }
 let base=GI_WCG_COVERAGE+gi_wcg_word(3u);
 var n=node;
 while n>0u{
   let bit=1u<<(n&31u);
   let old=atomicOr(&grid[base+(n>>5u)],bit);
   if (old&bit)!=0u{break;}
   n>>=1u;
 }
}
`;

/** Requires the READ-ONLY geometry grid helpers above. Returns true only for
 * the current bounded segment when there is no competing actual uncovered
 * source; complete known occupancy is still separately required by query.
 * Ries/unknown/malformed packets never become sky. */
export function giWorldCardGridRiskWgsl(gridName:string,riskName:string):string {
 return /* wgsl */`
fn gi_wcg_next(n:u32)->u32{
 var j=n;
 loop{if j<=1u{return 0u;}if (j&1u)==0u{return j+1u;}j>>=1u;}
 return 0u;
}
fn gi_world_card_grid_unrepresented_clear(o:vec3f,d:vec3f,t0:f32,t1:f32,lease:u32)->bool{
 if !gi_wcg_valid(lease)||gi_wcg_word(9u)!=lease||arrayLength(&${riskName})<20u||
    ${riskName}[1]!=2u||${riskName}[2]!=lease||!(t0>=0.0&&t1>=t0&&t1<1e20)||
    !all(abs(o)<vec3f(1e20))||!all(abs(d)<=vec3f(1.001)){return false;}
 let count=${riskName}[0];let limit=${riskName}[3];
 if limit==0u||limit>65536u||(limit&(limit-1u))!=0u||count!=limit*2u||count!=gi_wcg_word(8u)||
    count>(arrayLength(&${riskName})-4u)/8u{return false;}
 let base=GI_WCG_COVERAGE+gi_wcg_word(3u);
 if base+GI_WCG_UNKNOWN_WORDS>arrayLength(&${gridName}){return false;}
 let round=bitcast<vec3f>(vec3u(${riskName}[4],${riskName}[5],${riskName}[6]));
 if !all(round>=vec3f(0))||!all(round<vec3f(3.402823466e38)){return false;}
 var node=1u;
 loop{
  if node==0u{break;}
  if node>=count{return false;}
  let bit=1u<<(node&31u);
  if (${gridName}[base+(node>>5u)]&bit)==0u{node=gi_wcg_next(node);continue;}
  let at=4u+node*8u;
  let lo=bitcast<vec3f>(vec3u(${riskName}[at],${riskName}[at+1u],${riskName}[at+2u]))-round;
  let hi=bitcast<vec3f>(vec3u(${riskName}[at+4u],${riskName}[at+5u],${riskName}[at+6u]))+round;
  if !all(lo<=hi)||!all(abs(lo)<=vec3f(3.402823466e38))||!all(abs(hi)<=vec3f(3.402823466e38)){return false;}
  var a=t0;var b=t1;
  for(var k=0u;k<3u;k++){
   let p=max(.0001,1.907348633e-6*max(abs(o[k]),max(abs(lo[k]),abs(hi[k]))));
   if abs(d[k])<1e-9{
    if o[k]<lo[k]-p||o[k]>hi[k]+p{a=2.0;b=1.0;break;}
   }else{
    let x=(lo[k]-p-o[k])/d[k];let y=(hi[k]+p-o[k])/d[k];
    a=max(a,min(x,y));b=min(b,max(x,y));if a>b{break;}
   }
  }
  if a>b{node=gi_wcg_next(node);continue;}
  if node>=limit{return false;}
  node*=2u;
 }
 return true;
}
`;
}

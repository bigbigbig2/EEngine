/**
 * Scene-local cascaded voxel distance and traversal.
 * The cascade arrangement follows Godot's MIT SDFGI. The separable integer
 * Manhattan distance transform and conservative traversal below are independent
 * implementations; unlike a nearest-seed JFA approximation they cannot skip a
 * cell marked occupied or unknown merely because a nearer seed was missed.
 */
export const SDFGI_CASCADE_SIDE=128;
export const SDFGI_CASCADE_CELL_COUNT=128*128*128;
export const SDFGI_CASCADE_COUNT=4;
export const SDFGI_DISTANCE_TRANSFORM_WGSL=/* wgsl */`
const SD_SIDE:u32=128u;
const SD_INF:u32=0x3fffffffu;
// srcOffset, dstOffset, occupancyOffset, reserved (all offsets in u32 cells).
@group(0) @binding(0) var<uniform> sdParams:vec4u;
@group(0) @binding(1) var<storage,read> sdOccupancy:array<u32>;
@group(0) @binding(2) var<storage,read> sdInput:array<u32>;
@group(0) @binding(3) var<storage,read_write> sdOutput:array<u32>;
fn sd_line(line:u32,axis:u32)->vec2u{
 let a=line%SD_SIDE;let b=line/SD_SIDE;
 if axis==0u{return vec2u(a*SD_SIDE+b*SD_SIDE*SD_SIDE,1u);}
 if axis==1u{return vec2u(a+b*SD_SIDE*SD_SIDE,SD_SIDE);}
 return vec2u(a+b*SD_SIDE,SD_SIDE*SD_SIDE);
}
// Each invocation owns one complete line and all its output elements.
// Independent lines have no inter-invocation write/read dependency.
@compute @workgroup_size(64) fn transformX(@builtin(global_invocation_id) id:vec3u){
 if id.x>=SD_SIDE*SD_SIDE{return;}
 let line=sd_line(id.x,0u);var d=SD_INF;
 for(var j=0u;j<SD_SIDE;j++){
  let cell=line.x+j;let seed=sdOccupancy[sdParams.z+cell]!=0u;
  d=select(min(d+1u,SD_INF),0u,seed);sdOutput[sdParams.y+cell]=d;
 }
 d=SD_INF;
 for(var j=SD_SIDE;j>0u;j--){
  let cell=line.x+j-1u;let at=sdParams.y+cell;
  d=min(min(d+1u,SD_INF),sdOutput[at]);sdOutput[at]=d;
 }
}
fn sd_transform_axis(lineIndex:u32,axis:u32){
 if lineIndex>=SD_SIDE*SD_SIDE{return;}
 let line=sd_line(lineIndex,axis);var d=SD_INF;
 for(var j=0u;j<SD_SIDE;j++){
  let cell=line.x+j*line.y;d=min(min(d+1u,SD_INF),sdInput[sdParams.x+cell]);
  sdOutput[sdParams.y+cell]=d;
 }
 d=SD_INF;
 for(var j=SD_SIDE;j>0u;j--){
  let cell=line.x+(j-1u)*line.y;let at=sdParams.y+cell;
  d=min(min(d+1u,SD_INF),sdOutput[at]);sdOutput[at]=d;
 }
}
@compute @workgroup_size(64) fn transformY(@builtin(global_invocation_id) id:vec3u){sd_transform_axis(id.x,1u);}
@compute @workgroup_size(64) fn transformZ(@builtin(global_invocation_id) id:vec3u){sd_transform_axis(id.x,2u);}
`;

export const SDFGI_DISTANCE_WGSL=/* wgsl */`
const SDFGI_SIDE:u32=128u;
const SDFGI_CELL_COUNT:u32=2097152u;
const SDFGI_CASCADES:u32=4u;
const SDFGI_UNKNOWN_BIT:u32=0x40u;
const SDFGI_TRACE_CLEAR:u32=0u;
const SDFGI_TRACE_OCCUPIED:u32=1u;
const SDFGI_TRACE_UNKNOWN:u32=2u;
const SDFGI_TRACE_OUTSIDE:u32=3u;
const SDFGI_NO_CELL:u32=0xffffffffu;
const SDFGI_FAR:f32=1.0e30;
struct SdfgiCascade{originCell:vec4f} // xyz=min world corner, w=voxel world size
struct SdfgiTraceResult{
 positionT:vec4f, // world position and distance along normalized direction
 cell:vec4u, // status, cascade, linear global voxel index, actual occupancy bits
}
fn sdfgiCellIndex(c:vec3u)->u32{return c.x+c.y*SDFGI_SIDE+c.z*SDFGI_SIDE*SDFGI_SIDE;}
fn sdfgiGridPoint(c:SdfgiCascade,p:vec3f)->vec3f{return (p-c.originCell.xyz)/c.originCell.w;}
// Half-open directed membership: when a ray lies exactly on a grid plane it
// belongs to the cell on the forward side. A tangential ray keeps floor().
fn sdfgiDirectedCell(q:vec3f,c:SdfgiCascade,origin:vec3f,d:vec3f,t:f32)->vec3i{
 var index=vec3i(floor(q));
 // Reconstruct the entering/exiting plane times using the same absolute ray
 // equation as the stepper. This prevents rounding at a cell or cascade
 // boundary from assigning the old cell repeatedly (or stepping past a cell).
 for(var a=0u;a<3u;a++){
  if d[a]==0.0{continue;}
  let lo=c.originCell[a]+f32(index[a])*c.originCell.w;
  let hi=c.originCell[a]+f32(index[a]+1)*c.originCell.w;
  if d[a]>0.0{
   if t>=(hi-origin[a])/d[a]{index[a]++;}
   else if t<(lo-origin[a])/d[a]{index[a]--;}
  }else{
   if t>=(lo-origin[a])/d[a]{index[a]--;}
   else if t<(hi-origin[a])/d[a]{index[a]++;}
  }
 }
 return index;
}
fn sdfgiCellValid(c:vec3i)->bool{return all(c>=vec3i(0))&&all(c<vec3i(128));}
fn sdfgiBoxInterval(p:vec3f,d:vec3f,lo:vec3f,hi:vec3f)->vec2f{
 var enter=-SDFGI_FAR;var exit=SDFGI_FAR;
 for(var a=0u;a<3u;a++){
  if d[a]==0.0{
   if p[a]<lo[a]||p[a]>=hi[a]{return vec2f(SDFGI_FAR,-SDFGI_FAR);}
  }else{
   let t0=(lo[a]-p[a])/d[a];let t1=(hi[a]-p[a])/d[a];
   enter=max(enter,min(t0,t1));exit=min(exit,max(t0,t1));
  }
 }
 return vec2f(enter,exit);
}
fn sdfgiCellExit(origin:vec3f,d:vec3f,c:SdfgiCascade,cell:vec3i)->f32{
 // Absolute t matches the membership calculation at the grid planes.
 var exit=SDFGI_FAR;
 for(var a=0u;a<3u;a++){
  if d[a]!=0.0{
   let face=select(cell[a],cell[a]+1,d[a]>0.0);
   let boundary=c.originCell[a]+f32(face)*c.originCell.w;
   exit=min(exit,(boundary-origin[a])/d[a]);
  }
 }
 return exit;
}
fn sdfgiResult(p:vec3f,t:f32,status:u32,cascade:u32,index:u32,bits:u32)->SdfgiTraceResult{
 return SdfgiTraceResult(vec4f(p,t),vec4u(status,cascade,index,bits));
}
`;

/** Two consecutive readonly bindings; global voxel index is cascade*2^21+cell. */
export function sdfgiDistanceBindingsWgsl(group:number,firstBinding:number):string{return /* wgsl */`
@group(${group}) @binding(${firstBinding}) var<storage,read> sdfgiOccupancy:array<u32>;
@group(${group}) @binding(${firstBinding+1}) var<storage,read> sdfgiDistance:array<u32>;
// A finite segment [tMin,tMax) can be called clear only if its entire length
// was inside published cascade data. Leaving the volume is OUTSIDE, not sky.
// Occupancy bit 6 takes precedence over known surface bits in mixed cells.
// Caller must publish fresh layouts/geometry and verify any physical escape
// against authoritative world bounds/coverage separately.
fn sdfgiTrace(cascades:array<SdfgiCascade,4>,origin:vec3f,direction:vec3f,tMin:f32,tMax:f32)->SdfgiTraceResult{
 let d2=dot(direction,direction);
 if !(d2>0.0&&d2<1.0e30&&tMax>=tMin&&tMin>=0.0&&tMax<SDFGI_FAR){
  return sdfgiResult(origin,0.0,SDFGI_TRACE_UNKNOWN,SDFGI_NO_CELL,SDFGI_NO_CELL,SDFGI_UNKNOWN_BIT);
 }
 let d=direction*inverseSqrt(d2);var t=tMin;
 // A successful distance skip is not required: exact empty-cell stepping is
 // always valid. The bound is the Manhattan distance to any nonzero voxel,
 // converted to a Euclidean lower bound and reduced by BOTH voxel half-box
 // extent and the actual query point's offset from its voxel centre.
 for(var iteration=0u;iteration<4096u;iteration++){
  let p=origin+d*t;
  if t>=tMax{return sdfgiResult(p,t,SDFGI_TRACE_CLEAR,SDFGI_NO_CELL,SDFGI_NO_CELL,0u);}
  var level=SDFGI_NO_CELL;var cell=vec3i(0);var q=vec3f(0.0);
  for(var c=0u;c<SDFGI_CASCADES;c++){
   let cascade=cascades[c];if !(cascade.originCell.w>0.0){continue;}
   let cq=sdfgiGridPoint(cascade,p);let ci=sdfgiDirectedCell(cq,cascade,origin,d,t);
   if sdfgiCellValid(ci){level=c;cell=ci;q=cq;break;}
  }
  if level==SDFGI_NO_CELL{return sdfgiResult(p,t,SDFGI_TRACE_OUTSIDE,level,SDFGI_NO_CELL,0u);}
  let cascade=cascades[level];let size=cascade.originCell.w;
  let index=level*SDFGI_CELL_COUNT+sdfgiCellIndex(vec3u(cell));
  if index>=arrayLength(&sdfgiOccupancy)||index>=arrayLength(&sdfgiDistance){
   return sdfgiResult(p,t,SDFGI_TRACE_UNKNOWN,level,index,SDFGI_UNKNOWN_BIT);
  }
  let bits=sdfgiOccupancy[index];
  if bits!=0u{
   let status=select(SDFGI_TRACE_OCCUPIED,SDFGI_TRACE_UNKNOWN,(bits&SDFGI_UNKNOWN_BIT)!=0u||(bits&~0x7fu)!=0u);
   return sdfgiResult(p,t,status,level,index,bits);
  }
  let lo=cascade.originCell.xyz;let hi=lo+vec3f(size*128.0);
  var limit=sdfgiBoxInterval(origin,d,lo,hi).y;
  // Never skip into a finer cascade with a distinct occupancy representation.
  for(var c=0u;c<level;c++){
   let finer=cascades[c];let small=finer.originCell.w;
   if !(small>0.0){continue;}
   let interval=sdfgiBoxInterval(origin,d,finer.originCell.xyz,finer.originCell.xyz+vec3f(128.0*small));
   if interval.x>t&&interval.x<interval.y{limit=min(limit,interval.x);}
  }
  
  let cellExit=sdfgiCellExit(origin,d,cascade,cell);
  let roundMargin=max(size*1.0e-5,max(max(abs(p.x),abs(p.y)),max(abs(p.z),abs(t)))*2.0e-7);
  let dist=(f32(sdfgiDistance[index])*0.57735026919-length(q-vec3f(cell)-vec3f(0.5))-0.86602540379)*size;
  // Both quantities independently certify an empty segment, so take their
  // maximum. Clamp at cascade transitions; no cross-level skip is inferred.
  let next=min(min(max(cellExit,t+max(0.0,dist-roundMargin)),limit),tMax);

  if !(next>t){
   return sdfgiResult(p,t,SDFGI_TRACE_UNKNOWN,level,index,SDFGI_UNKNOWN_BIT);
  }
  t=next;
 }
 return sdfgiResult(origin+d*t,t,SDFGI_TRACE_UNKNOWN,SDFGI_NO_CELL,SDFGI_NO_CELL,SDFGI_UNKNOWN_BIT);
}
`;}


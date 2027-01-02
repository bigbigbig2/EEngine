import {HDDA_SPARSE_GEOMETRY_WGSL,hddaSparseGeometryBindingsWgsl} from "./hdda_sparse_geometry.js";

// A 16k hash's slots are the actual probe identities. Only corners of
// represented geometry regions become active; no dense volume of probes.
export const WORLD_PROBE_LIMIT=16384;
export const WORLD_PROBE_GRID_HEADER=32;
export const WORLD_PROBE_STATE_BYTES=32;
export const WORLD_PROBE_DIRECTION_WORDS=27;
export const WORLD_PROBE_SPATIAL_WORDS=WORLD_PROBE_GRID_HEADER+WORLD_PROBE_LIMIT*(2+WORLD_PROBE_DIRECTION_WORDS);
export const WORLD_PROBE_SPATIAL_WGSL=/* wgsl */`
struct WorldProbeState {position:vec4f,status:vec4u}
struct WorldProbeInfluence {index:array<u32,8>,weight:array<f32,8>}
const WP_CAP:u32=${WORLD_PROBE_LIMIT}u;
const WP_KEYS:u32=${WORLD_PROBE_GRID_HEADER}u;
const WP_ACTIVE:u32=WP_KEYS+WP_CAP;
const WP_DIST:u32=WP_ACTIVE+WP_CAP;
const WP_DIRECTION_WORDS:u32=${WORLD_PROBE_DIRECTION_WORDS}u;
const WP_NONE:u32=0xffffffffu;
fn wp_index(c:vec3u,d:vec3u)->u32{return c.x+d.x*(c.y+d.y*c.z);}
fn wp_coord(i:u32,d:vec3u)->vec3u{return vec3u(i%d.x,(i/d.x)%d.y,i/(d.x*d.y));}
fn wp_hash(value:u32)->u32{
 var v=value;v=(v^(v>>16u))*0x7feb352du;v=(v^(v>>15u))*0x846ca68bu;return v^(v>>16u);
}
fn wp_direction_index(v:vec3f)->u32{
 let m=max(abs(v.x),max(abs(v.y),abs(v.z)));
 let c=vec3i(select(vec3f(0.0),sign(v),abs(v)>=vec3f(m*0.5)));
 return u32(c.x+1+3*(c.y+1)+9*(c.z+1));
}
`;
export function worldProbeSpatialBindingsWgsl(group:number,firstBinding:number):string{return /* wgsl */`
@group(${group}) @binding(${firstBinding}) var<storage,read> spatial:array<u32>;
@group(${group}) @binding(${firstBinding+1}) var<storage,read> probeStates:array<WorldProbeState>;

// This is the actual address range; sparse inactive slots are inspected only
// by the probe selector, not considered valid illumination sources.
fn wp_probe_count()->u32{return select(0u,min(WP_CAP,arrayLength(&probeStates)),spatial[8]==1u);}
fn wp_grid_coord(i:u32)->vec3u{
 let key=spatial[WP_KEYS+i];
 if key==0u{return vec3u(0u);}
 return wp_coord(key-1u,vec3u(spatial[0],spatial[1],spatial[2]));
}
fn wp_state(i:u32)->WorldProbeState{return probeStates[i];}
fn wp_find_probe(key:u32)->u32{
 var slot=wp_hash(key)&(WP_CAP-1u);
 for(var attempt=0u;attempt<256u;attempt++){
  let k=spatial[WP_KEYS+slot];if k==key{return slot;}if k==0u{return WP_NONE;}
  slot=(slot+1u)&(WP_CAP-1u);
 }
 return WP_NONE;
}
// Approximate directional depth support, sampled by actual finite HDDAGI
// queries only at fresh/dirty probes. This is not a visibility certificate.
// Negative means unresolved geometry/domain, distinct from zero distance.
fn wp_direction_distance(i:u32,delta:vec3f)->f32{
 if dot(delta,delta)<1.0e-15{return bitcast<f32>(spatial[7]);}
 let direction=wp_direction_index(delta);
 return bitcast<f32>(spatial[WP_DIST+i*WP_DIRECTION_WORDS+direction]);
}
fn worldProbeInfluence(point:vec3f,normal:vec3f)->WorldProbeInfluence{
 var out:WorldProbeInfluence;
 if wp_probe_count()==0u{return out;}
 let origin=bitcast<vec3f>(vec3u(spatial[4],spatial[5],spatial[6]));
 let spacing=bitcast<f32>(spatial[7]);let dims=vec3u(spatial[0],spatial[1],spatial[2]);
 let q=(point-origin)/spacing;
 if !(spacing>0.0)||!all(abs(q)<vec3f(1e30))||any(q<vec3f(0.0))||any(q>=vec3f(dims-1u)){return out;}
 let base=vec3u(floor(q));let a=fract(q);
 for(var k=0u;k<8u;k++){
  let corner=vec3u(k&1u,(k>>1u)&1u,(k>>2u)&1u);let c=base+corner;
  let tri=select(vec3f(1.0)-a,a,corner!=vec3u(0u));let trilinear=tri.x*tri.y*tri.z;
  let i=wp_find_probe(1u+wp_index(c,dims));out.index[k]=WP_NONE;
  // Missing or unplaced corners contribute explicit unsupported weight.
  var delta=origin+vec3f(c)*spacing-point;
  let valid=i<wp_probe_count()&&spatial[WP_ACTIVE+i]==spatial[12]&&probeStates[i].position.w>0.0&&probeStates[i].status.y==spatial[13];
  if valid{delta=probeStates[i].position.xyz-point;}
  let ds=dot(delta,delta);
  let n=select(1.0,max(0.0,dot(normal,delta*inverseSqrt(max(ds,1e-20)))),ds>1e-10);
  let baseWeight=trilinear*n;
  if !valid{out.weight[k]=baseWeight;continue;}
  let depth=wp_direction_distance(i,-delta);
  if depth<0.0{out.weight[k]=baseWeight;continue;}
  let distance=sqrt(ds);let micro=spacing/32.0;
  // A receiver can lie on the actual occupied micro surface. Admit a
  // micro-sized endpoint transition; suppress geometry behind the measured
  // nearest voxel. Directional interpolation is approximate, never exact.
  let support=1.0-smoothstep(max(0.0,depth-micro),depth+micro*1.7320508,distance);
  out.index[k]=i;out.weight[k]=baseWeight*support;
 }
 return out;
}
`;}

export const WORLD_PROBE_BUILD_WGSL=/* wgsl */`
${WORLD_PROBE_SPATIAL_WGSL}
${HDDA_SPARSE_GEOMETRY_WGSL}
${hddaSparseGeometryBindingsWgsl(0,3,7)}
struct ProbeUpdate {
 control:vec4u, // actual update epoch, layout epoch, full flag, reserved
 dirtyMinimum:vec4i,
 dirtyMaximum:vec4i,
}
@group(0) @binding(0) var<uniform> domain:HddaDomain;
@group(0) @binding(1) var<storage,read_write> probeSpatial:array<atomic<u32>>;
@group(0) @binding(2) var<storage,read_write> states:array<WorldProbeState>;
@group(0) @binding(6) var<uniform> update:ProbeUpdate;

@compute @workgroup_size(1)
fn initialize(){
 let d=domain.regionDimensions.xyz+vec3u(1u);
 let shape=all(domain.regionDimensions.xyz>vec3u(0u))&&all(d>domain.regionDimensions.xyz);
 var valid=false;
 if shape{
  valid=d.x<=0xfffffffeu/d.y&&d.x*d.y<=0xfffffffeu/d.z&&domain.originCell.w>0.0&&(domain.control.x&9u)==0u;
 }
 atomicStore(&probeSpatial[0],d.x);atomicStore(&probeSpatial[1],d.y);atomicStore(&probeSpatial[2],d.z);
 atomicStore(&probeSpatial[3],WP_CAP);
 for(var i=0u;i<3u;i++){atomicStore(&probeSpatial[4u+i],bitcast<u32>(domain.originCell[i]));}
 atomicStore(&probeSpatial[7],bitcast<u32>(domain.originCell.w*8.0));
 atomicStore(&probeSpatial[8],select(0u,1u,valid));
 atomicStore(&probeSpatial[9],0u); // actual active unique corners
 atomicStore(&probeSpatial[10],0u); // failed insertions
 atomicStore(&probeSpatial[11],0u); // real free placed probes
 atomicStore(&probeSpatial[12],update.control.x);
 atomicStore(&probeSpatial[13],update.control.y);
 atomicStore(&probeSpatial[14],domain.control.x);
}

// Reclaim only probe keys with no currently occupied adjacent region.
// Tombstones preserve the hash search chain; stable unaffected keys survive.
@compute @workgroup_size(64)
fn prune_corners(@builtin(global_invocation_id) id:vec3u){
 let slot=id.x;if slot>=WP_CAP||slot>=arrayLength(&states)||atomicLoad(&probeSpatial[8])!=1u{return;}
 let key=atomicLoad(&probeSpatial[WP_KEYS+slot]);
 if key==0u||key==WP_NONE{return;}
 let dims=domain.regionDimensions.xyz;
 let corner=vec3i(wp_coord(key-1u,dims+vec3u(1u)));
 for(var k=0u;k<8u;k++){
  let off=vec3i(i32(k&1u),i32((k>>1u)&1u),i32((k>>2u)&1u));
  let r=corner-off;
  if any(r<vec3i(0))||any(r>=vec3i(dims)){continue;}
  let found=hdda_find_region(domain,hdda_region_key(vec3u(r),dims));
  if found.y!=0u{return;} // unresolved publication, never assert no consumer
  if found.x==HDDA_NONE{continue;}
  let at=found.x*HDDA_REGION_WORDS;
  if (hdda_regions[at+17u]&3u)!=1u{return;}
  var anyOccupied=0u;
  for(var q=0u;q<16u;q++){anyOccupied|=hdda_regions[at+q];}
  if anyOccupied!=0u{return;}
 }
 atomicStore(&probeSpatial[WP_KEYS+slot],WP_NONE);
 atomicStore(&probeSpatial[WP_ACTIVE+slot],0u);
 states[slot]=WorldProbeState(vec4f(0.0),vec4u(0u));
}

fn activate_corner(slot:u32){
 let prior=atomicExchange(&probeSpatial[WP_ACTIVE+slot],update.control.x);
 if prior!=update.control.x{atomicAdd(&probeSpatial[9],1u);}
}
fn add_corner(key:u32){
 // Search through tombstones for the unique existing key before attempting
 // reuse. CAS races retry from the same hash origin, never duplicate a key.
 for(var retry=0u;retry<32u;retry++){
  var slot=wp_hash(key)&(WP_CAP-1u);var candidate=WP_NONE;var expectedValue=WP_NONE;
  for(var attempt=0u;attempt<256u;attempt++){
   let old=atomicLoad(&probeSpatial[WP_KEYS+slot]);
   if old==key{activate_corner(slot);return;}
   if old==WP_NONE&&candidate==WP_NONE{candidate=slot;expectedValue=WP_NONE;}
   if old==0u{
    if candidate==WP_NONE{candidate=slot;expectedValue=0u;}
    break;
   }
   slot=(slot+1u)&(WP_CAP-1u);
  }
  if candidate==WP_NONE{break;}
  let insertion=atomicCompareExchangeWeak(&probeSpatial[WP_KEYS+candidate],expectedValue,key);
  if insertion.exchanged||insertion.old_value==key{activate_corner(candidate);return;}
 }
 atomicAdd(&probeSpatial[10],1u);
}
@compute @workgroup_size(64)
fn emit_corners(@builtin(global_invocation_id) id:vec3u){
 let r=id.x;
 if atomicLoad(&probeSpatial[8])!=1u||r>=arrayLength(&hdda_keys)||r>=arrayLength(&hdda_regions)/HDDA_REGION_WORDS{return;}
 let key=hdda_keys[r];if key==0u||key==HDDA_NONE{return;}
 let at=r*HDDA_REGION_WORDS;let flags=hdda_regions[at+17u];
 if (flags&3u)!=1u{return;}
 var anyOccupied=0u;
 for(var i=0u;i<16u;i++){anyOccupied|=hdda_regions[at+i];}
 if anyOccupied==0u{return;}
 let region=wp_coord(key-1u,domain.regionDimensions.xyz);
 if any(region>=domain.regionDimensions.xyz){return;}
 let dims=domain.regionDimensions.xyz+vec3u(1u);
 for(var k=0u;k<8u;k++){
  let corner=vec3u(k&1u,(k>>1u)&1u,(k>>2u)&1u);
  add_corner(1u+wp_index(region+corner,dims));
 }
}

// Probe candidate point must demonstrably lie in a real free micro-voxel.
// The tiny finite segment checks its actual occupancy without touching the
// next cell. Unknown or outside domain cannot be interpreted as free.
fn actual_free(p:vec3f,micro:f32)->bool{
 let h=hdda_trace(domain,p,vec3f(1.0,0.0,0.0),0.0,micro*0.125);
 return h.cell.x==HDDA_CLEAR;
}
fn dirty_neighbour(c:vec3u)->bool{
 if update.control.z!=0u||update.dirtyMinimum.w==0{return true;}
 // The far end of a 26-direction sample remains within the region-corner
 // interpolation support radius. Dirty geometry within two regions can
 // change that local visibility even if the corner itself did not move.
 let p=vec3i(c);return all(p+vec3i(2)>=update.dirtyMinimum.xyz)&&all(p-vec3i(2)<=update.dirtyMaximum.xyz);
}
@compute @workgroup_size(64)
fn place(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=WP_CAP||i>=arrayLength(&states){return;}
 let occupiedSlot=atomicLoad(&probeSpatial[8])==1u&&atomicLoad(&probeSpatial[WP_ACTIVE+i])==update.control.x;
 if !occupiedSlot{if states[i].position.w!=0.0{states[i]=WorldProbeState(vec4f(0.0),vec4u(0u));}return;}
 let key=atomicLoad(&probeSpatial[WP_KEYS+i]);
 let corner=wp_coord(key-1u,domain.regionDimensions.xyz+vec3u(1u));
 let old=states[i];
 if old.position.w>0.0&&old.status.y==update.control.y&&old.status.z==key&&!dirty_neighbour(corner){
  atomicAdd(&probeSpatial[11],1u);return;
 }
 let spacing=domain.originCell.w*8.0;
 let micro=domain.originCell.w*0.25;
 let ideal=domain.originCell.xyz+vec3f(corner)*spacing;
 var found=false;var position=ideal;
 // One of the eight actual touching micro-cell centres; never relocate
 // across an arbitrary solid layer toward a distant convenient sample.
 for(var k=0u;k<8u;k++){
  let side=vec3f(select(-1.0,1.0,(k&1u)!=0u),select(-1.0,1.0,(k&2u)!=0u),select(-1.0,1.0,(k&4u)!=0u));
  let candidate=ideal+side*(micro*0.5);
  if actual_free(candidate,micro){position=candidate;found=true;break;}
 }
 if !found{
  states[i]=WorldProbeState(vec4f(0.0),vec4u(0u));return;
 }
 atomicAdd(&probeSpatial[11],1u);
 let maxDistance=spacing*1.7320508+micro;
 // Store real local geometric distances in 26 directions. Actual uncertain
 // intervals stay unsupported. These are low-resolution directional depth
 // samples, not a certification of visibility between arbitrary endpoints.
 for(var k=0u;k<27u;k++){
  if k==13u{atomicStore(&probeSpatial[WP_DIST+i*WP_DIRECTION_WORDS+k],bitcast<u32>(-1.0));continue;}
  let dir=normalize(vec3f(vec3i(wp_coord(k,vec3u(3u)))-vec3i(1)));
  let hit=hdda_trace(domain,position,dir,0.0,maxDistance);
  var depth=-1.0;
  if hit.cell.x==HDDA_CLEAR||hit.cell.x==HDDA_OCCUPIED{depth=hit.positionT.w;}
  // Starting from the proved interior probe, a known exit from the full
  // convex scene bounds cannot meet another authored surface farther along
  // this direction. Incomplete geometry cannot certify an exit.
  if hit.cell.x==HDDA_OUTSIDE&&domain.control.x==0u{depth=maxDistance;}
  atomicStore(&probeSpatial[WP_DIST+i*WP_DIRECTION_WORDS+k],bitcast<u32>(depth));
 }
 states[i]=WorldProbeState(vec4f(position,spacing),vec4u(update.control.x,update.control.y,key,1u));
}
`;

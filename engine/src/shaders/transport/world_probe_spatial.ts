/* Godot Engine SDFGI occlusion wavefront reference (4.3-stable):
 * https://github.com/godotengine/godot/blob/4.3-stable/servers/rendering/renderer_rd/shaders/environment/sdfgi_preprocess.glsl
 * Copyright (c) 2014-present Godot Engine contributors (see AUTHORS.md).
 * Copyright (c) 2007-2014 Juan Linietsky, Ariel Manzur.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../../gpu/GeometryQueryInstanceAbi.js";
import { GEOMETRY_LAYOUT_V5 } from "../../assets/GeometryLayoutV5.generated.js";
import { OEGPACK_V4_GROUP_HEADER_BYTES } from "../../assets/GeometryAbiV4.js";
import { residentGeometryBanks } from "../resident_geometry.js";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "../geometry_source_decode_v5.js";
export const WORLD_PROBE_LIMIT=4096;
export const WORLD_PROBE_FINE_CELLS=WORLD_PROBE_LIMIT*512;
export const WORLD_PROBE_GRID_HEADER=32;
export const WORLD_PROBE_STATE_BYTES=32;
// Brixelizer-style integer voxel -> physical brick indirection. Only actual
// geometry cells and their shared corners own fine occupancy/radiance storage.
// The bounded dense directory is addresses only, not a dense world light field.
export const WORLD_PROBE_DIRECTORY_CELLS=262144;
export const WORLD_PROBE_CELL_MAP=WORLD_PROBE_GRID_HEADER;
export const WORLD_PROBE_CORNER_MAP=WORLD_PROBE_CELL_MAP+WORLD_PROBE_DIRECTORY_CELLS;
export const WORLD_PROBE_CELL_FLAGS=WORLD_PROBE_CORNER_MAP+WORLD_PROBE_DIRECTORY_CELLS;
export const WORLD_PROBE_CORNER_FLAGS=WORLD_PROBE_CELL_FLAGS+WORLD_PROBE_DIRECTORY_CELLS;
export const WORLD_PROBE_CELL_REVERSE=WORLD_PROBE_CORNER_FLAGS+WORLD_PROBE_DIRECTORY_CELLS;
export const WORLD_PROBE_CORNER_REVERSE=WORLD_PROBE_CELL_REVERSE+WORLD_PROBE_LIMIT;
export const WORLD_PROBE_FREE_CELLS=WORLD_PROBE_CORNER_REVERSE+WORLD_PROBE_LIMIT;
export const WORLD_PROBE_FREE_CORNERS=WORLD_PROBE_FREE_CELLS+WORLD_PROBE_LIMIT;
export const WORLD_PROBE_NEW_BRICKS=WORLD_PROBE_FREE_CORNERS+WORLD_PROBE_LIMIT;
export const WORLD_PROBE_PACKED_VISIBILITY=WORLD_PROBE_NEW_BRICKS+WORLD_PROBE_LIMIT;
export const WORLD_PROBE_SPATIAL_WORDS=WORLD_PROBE_PACKED_VISIBILITY+WORLD_PROBE_FINE_CELLS;
export const WORLD_PROBE_RECORD_BYTES=416;
// One real scene GPU allocation. Typed producer subranges use WebGPU
// binding offsets; the opaque consumer reads the identical packed allocation
// through a single binding, not another radiance or geometry copy.
export const WORLD_PROBE_STATE_OFFSET_WORDS=Math.ceil(WORLD_PROBE_SPATIAL_WORDS/64)*64;
export const WORLD_PROBE_RECORD_OFFSET_WORDS=Math.ceil((WORLD_PROBE_STATE_OFFSET_WORDS+WORLD_PROBE_LIMIT*WORLD_PROBE_STATE_BYTES/4)/64)*64;
export const WORLD_PROBE_DATA_BYTES=WORLD_PROBE_RECORD_OFFSET_WORDS*4+WORLD_PROBE_LIMIT*WORLD_PROBE_RECORD_BYTES;
export const WORLD_PROBE_SPATIAL_WGSL=/* wgsl */`
struct WorldProbeState {position:vec4f,status:vec4u}
struct WorldProbeInfluence {index:array<u32,8>,weight:array<f32,8>}
const WP_DIRECTORY:u32=${WORLD_PROBE_DIRECTORY_CELLS}u;
const WP_CELL_MAP:u32=${WORLD_PROBE_CELL_MAP}u;
const WP_CORNER_MAP:u32=${WORLD_PROBE_CORNER_MAP}u;
const WP_CELL_FLAGS:u32=${WORLD_PROBE_CELL_FLAGS}u;
const WP_CORNER_FLAGS:u32=${WORLD_PROBE_CORNER_FLAGS}u;
const WP_CELL_REVERSE:u32=${WORLD_PROBE_CELL_REVERSE}u;
const WP_CORNER_REVERSE:u32=${WORLD_PROBE_CORNER_REVERSE}u;
const WP_FREE_CELLS:u32=${WORLD_PROBE_FREE_CELLS}u;
const WP_FREE_CORNERS:u32=${WORLD_PROBE_FREE_CORNERS}u;
const WP_NEW_BRICKS:u32=${WORLD_PROBE_NEW_BRICKS}u;
const WP_PACKED:u32=${WORLD_PROBE_PACKED_VISIBILITY}u;
fn wp_index(c:vec3u,d:vec3u)->u32{return c.x+d.x*(c.y+d.y*c.z);}
fn wp_coord(i:u32,d:vec3u)->vec3u{return vec3u(i%d.x,(i/d.x)%d.y,i/(d.x*d.y));}
fn wp_corner(k:u32)->vec3u{return vec3u(k&1u,(k>>1u)&1u,(k>>2u)&1u);}
`;
export function worldProbeSpatialBindingsWgsl(group:number,firstBinding:number,combined=false):string{return /* wgsl */`
@group(${group}) @binding(${firstBinding}) var<storage,read> spatial:array<u32>;
${combined?`fn wp_state_count()->u32{return ${WORLD_PROBE_LIMIT}u;}
fn wp_state(i:u32)->WorldProbeState{let at=${WORLD_PROBE_STATE_OFFSET_WORDS}u+i*8u;return WorldProbeState(bitcast<vec4f>(vec4u(spatial[at],spatial[at+1u],spatial[at+2u],spatial[at+3u])),vec4u(spatial[at+4u],spatial[at+5u],spatial[at+6u],spatial[at+7u]));}`:`@group(${group}) @binding(${firstBinding+1}) var<storage,read> probeStates:array<WorldProbeState>;
fn wp_state_count()->u32{return arrayLength(&probeStates);}
fn wp_state(i:u32)->WorldProbeState{return probeStates[i];}`}
fn wp_probe_count()->u32{return select(0u,wp_state_count(),spatial[8]==1u);}
fn wp_grid_coord(i:u32)->vec3u{return wp_coord(spatial[WP_CORNER_REVERSE+i]-1u,vec3u(spatial[0],spatial[1],spatial[2]));}
fn wp_cell(point:vec3f)->u32{
 if spatial[8]!=1u{return 0u;}
 let origin=bitcast<vec3f>(vec3u(spatial[4],spatial[5],spatial[6]));let spacing=bitcast<f32>(spatial[7]);let d=vec3u(spatial[0],spatial[1],spatial[2])-1u;
 let q=(point-origin)/spacing;
 if !all(abs(q)<vec3f(3.402823466e38))||any(q<vec3f(0.0))||any(q>=vec3f(d)){return 0u;}
 let i=wp_index(vec3u(floor(q)),d);return select(0u,i+1u,spatial[WP_CELL_MAP+i]>0u);
}
struct WorldProbeVisibilityBlock{fraction:vec3f,packed:array<u32,8>}
fn wp_visibility_block(q:vec3f,brick:u32)->WorldProbeVisibilityBlock{
 // A brick's eight channels belong to its own actual shared corner probes.
 // Do not fabricate visibility from an unallocated neighbouring brick at
 // the boundary; use the nearest cell-centre support in this same brick.
 let pos=clamp(fract(q)*8.0-0.5,vec3f(0.0),vec3f(7.0));
 let base=vec3u(floor(pos));let hi=min(vec3u(7u),base+1u);
 var out:WorldProbeVisibilityBlock;out.fraction=fract(pos);
 for(var k=0u;k<8u;k++){
  let cell=select(base,hi,wp_corner(k)!=vec3u(0u));
  out.packed[k]=spatial[WP_PACKED+brick*512u+wp_index(cell,vec3u(8u))];
 }
 return out;
}
fn wp_occlusion_sample(block:WorldProbeVisibilityBlock,probe:vec3u)->f32{
 let parity=(probe.x&1u)+2u*(probe.y&1u)+4u*(probe.z&1u);var value=0.0;
 for(var k=0u;k<8u;k++){
  let a=select(vec3f(1.0)-block.fraction,block.fraction,wp_corner(k)!=vec3u(0u));
  value+=a.x*a.y*a.z*f32((block.packed[k]>>(4u*parity))&15u)/15.0;
 }return value;
}
fn worldProbeInfluence(point:vec3f,normal:vec3f)->WorldProbeInfluence{
 var out:WorldProbeInfluence;let cell=wp_cell(point);if cell==0u{return out;}
 let origin=bitcast<vec3f>(vec3u(spatial[4],spatial[5],spatial[6]));let spacing=bitcast<f32>(spatial[7]);let d=vec3u(spatial[0],spatial[1],spatial[2]);
 let q=(point-origin)/spacing;let b=wp_coord(cell-1u,d-1u);let a=fract(q);let block=wp_visibility_block(q,spatial[WP_CELL_MAP+cell-1u]-1u);
 for(var k=0u;k<8u;k++){
  let corner=wp_corner(k);let key=spatial[WP_CORNER_MAP+wp_index(b+corner,d)];if key==0u{continue;}let i=key-1u;out.index[k]=i;
  if i>=wp_probe_count(){continue;}let state=wp_state(i);if state.position.w<=0.0||state.status.y!=spatial[13]{continue;}
  let delta=state.position.xyz-point;let ds=dot(delta,delta);
  let n=select(1.0,max(0.0,dot(normal,delta*inverseSqrt(max(ds,1e-20)))),ds>1e-10);
  let tri=select(vec3f(1.0)-a,a,corner!=vec3u(0u));
  out.weight[k]=tri.x*tri.y*tri.z*n*wp_occlusion_sample(block,b+corner);
 }
 return out;
}
`;}
const COMMON=/* wgsl */`
const WP_LIMIT:u32=4096u;
const WP_UNKNOWN:u32=64u;
const WP_ACTIVE:u32=${GPU_INSTANCE_FLAGS.Active}u;
const WP_PARTIAL:u32=${GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.Transparent}u;
fn wp_finite(v:vec3f)->bool{return all(abs(v)<vec3f(1e30));}
fn wp_order(v:f32)->u32{let w=bitcast<u32>(v);return w^select(0x80000000u,0xffffffffu,(w&0x80000000u)!=0u);}
fn wp_unorder(v:u32)->f32{return bitcast<f32>(v^select(0xffffffffu,0x80000000u,(v&0x80000000u)!=0u));}
`;
export function worldProbeRasterWgsl(bankCount:number):string{return /* wgsl */`
${WORLD_PROBE_SPATIAL_WGSL}
${COMMON}
${GEOMETRY_QUERY_INSTANCE_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${residentGeometryBanks(0,0,bankCount)}
@group(0) @binding(4) var<storage,read> dirs:array<u32>;
@group(0) @binding(5) var<storage,read> transforms:array<GeometryQueryInstance>;
@group(0) @binding(6) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(7) var<storage,read> tasks:array<u32>;
@group(0) @binding(8) var<storage,read_write> voxels:array<atomic<u32>>;
@group(0) @binding(9) var<storage,read_write> grid:array<atomic<u32>>;
const FORMAT_ADDRESS:u32=0x80000000u;
var<private> gBank:u32;var<private> gFormat:u32;
fn geometry_v5_word(word:u32)->u32{
 if word>=FORMAT_ADDRESS>>2u{return dirs[gFormat+word-(FORMAT_ADDRESS>>2u)];}
 return resident_bank_word(gBank,word);
}
${GEOMETRY_SOURCE_DECODE_V5_WGSL}
fn wp_affine(m:array<f32,12>,p:vec3f)->vec3f{
 return vec3f(m[0],m[1],m[2])*p.x+vec3f(m[4],m[5],m[6])*p.y+vec3f(m[8],m[9],m[10])*p.z+vec3f(m[3],m[7],m[11]);
}
fn wp_triangle_indices(bank:u32,triBase:u32,primitive:u32)->vec3u{
 let w=resident_bank_word(bank,triBase+primitive);let a=w&255u;let b=(w>>8u)&255u;let c=(w>>16u)&255u;let rot=(w>>24u)&3u;
 if rot==1u{return vec3u(c,a,b);}if rot==2u{return vec3u(b,c,a);}return vec3u(a,b,c);
}
fn wp_sat_axis(a:vec3f,b:vec3f,c:vec3f,axis:vec3f,h:vec3f)->bool{
 let x=dot(a,axis);let y=dot(b,axis);let z=dot(c,axis);let radius=dot(abs(axis),h);
 let eps=1e-6*(radius+max(abs(x),max(abs(y),abs(z))))+1e-12;
 return min(x,min(y,z))<=radius+eps&&max(x,max(y,z))>=-radius-eps;
}
fn wp_triangle_box(a0:vec3f,b0:vec3f,c0:vec3f,p:vec3f,h:vec3f)->bool{
 let a=a0-p;let b=b0-p;let c=c0-p;
 if any(min(a,min(b,c))>h)||any(max(a,max(b,c))< -h){return false;}
 let edges=array<vec3f,3>(b-a,c-b,a-c);
 if !wp_sat_axis(a,b,c,cross(edges[0],edges[1]),h){return false;}
 let axes=array<vec3f,3>(vec3f(1,0,0),vec3f(0,1,0),vec3f(0,0,1));
 for(var i=0u;i<3u;i++){for(var j=0u;j<3u;j++){if !wp_sat_axis(a,b,c,cross(edges[i],axes[j]),h){return false;}}}
 return true;
}
fn wp_flags(n:vec3f,flags:u32)->u32{
 if (flags&WP_PARTIAL)!=0u{return WP_UNKNOWN;}
 var mask=0u;for(var k=0u;k<3u;k++){if abs(n[k])>1e-6{mask|=1u<<(k+select(3u,0u,n[k]>0.0));}}
 if (flags&${GPU_INSTANCE_FLAGS.DoubleSided}u)!=0u{return 63u;}
 return select(mask,WP_UNKNOWN,mask==0u);
}
fn wp_project(v:vec3f,a:u32)->vec3f{if a==0u{return v.yzx;}if a==1u{return v.zxy;}return v;}
fn wp_project_i(v:vec3i,a:u32)->vec3i{if a==0u{return v.yzx;}if a==1u{return v.zxy;}return v;}
fn wp_unproject(v:vec3u,a:u32)->vec3u{if a==0u{return v.zxy;}if a==1u{return v.yzx;}return v;}
@compute @workgroup_size(128)fn raster(@builtin(workgroup_id) group:vec3u,@builtin(num_workgroups) groups:vec3u,@builtin(local_invocation_index) lane:u32){
 let j=group.x+group.y*groups.x;let at=1u+j*4u;
 if j>=tasks[0]||at+3u>=arrayLength(&tasks)||atomicLoad(&grid[8])!=1u{return;}
 let ordinal=tasks[at];let dir=tasks[at+1u];let row=tasks[at+2u];let count=tasks[at+3u];
 if lane>=count{return;}let r=dir+8u+row*28u;
 if r+27u>=arrayLength(&dirs)||ordinal>=arrayLength(&instances)||ordinal>=arrayLength(&transforms){atomicStore(&grid[8],0u);return;}
 let inst=instances[ordinal];let transform=transforms[ordinal];
 if (transform.shardGenerationMaskFlags[3]&0x80000000u)!=0u{atomicStore(&grid[8],0u);return;}
 gBank=dirs[r+20u];gFormat=r+24u;if gBank>=${bankCount}u{atomicStore(&grid[8],0u);return;}
 let base=dirs[r+21u];let payload=dirs[r+22u];let mo=${OEGPACK_V4_GROUP_HEADER_BYTES}u+dirs[r+2u]*${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u;
 if mo+${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u>payload{atomicStore(&grid[8],0u);return;}
 let meshlet=geometry_v5_meshlet_header(base+mo);let format=geometry_v5_format(FORMAT_ADDRESS);
 if lane>=meshlet.triangle_count{atomicStore(&grid[8],0u);return;}
 let idx=wp_triangle_indices(gBank,(base+meshlet.triangle_byte_offset)>>2u,lane);
 if any(idx>=vec3u(meshlet.vertex_count)){atomicStore(&grid[8],0u);return;}
 let vertex=base+meshlet.vertex_byte_offset;
 let a=wp_affine(transform.objectToWorld,frame_vertex_position_v5(vertex,meshlet,format,idx.x));
 let b=wp_affine(transform.objectToWorld,frame_vertex_position_v5(vertex,meshlet,format,idx.y));
 let c=wp_affine(transform.objectToWorld,frame_vertex_position_v5(vertex,meshlet,format,idx.z));
 if !wp_finite(a)||!wp_finite(b)||!wp_finite(c){atomicStore(&grid[8],0u);return;}
 let normal=cross(b-a,c-a);let d2=dot(normal,normal);if !(d2>1e-20){return;}
 let signN=select(1.0,-1.0,(inst.flags&${GPU_INSTANCE_FLAGS.MirrorHandedness}u)!=0u);
 let flags=wp_flags(normal*inverseSqrt(d2)*signN,inst.flags);
 let origin=bitcast<vec3f>(vec3u(atomicLoad(&grid[4]),atomicLoad(&grid[5]),atomicLoad(&grid[6])));
 let coarse=atomicLoad(&grid[24])!=0u;
 let h=bitcast<f32>(atomicLoad(&grid[7]))/select(8.0,1.0,coarse);
 let dim=vec3u(atomicLoad(&grid[9]),atomicLoad(&grid[10]),atomicLoad(&grid[11]))/select(1u,8u,coarse);
 let eps=max(vec3f(1e-5*h),max(abs(a),max(abs(b),abs(c)))*2e-6);
 let lo=vec3i(floor((min(a,min(b,c))-origin-eps)/h));let hi=vec3i(floor((max(a,max(b,c))-origin+eps)/h));
 if any(lo>=vec3i(dim))||any(hi<vec3i(0)){return;}
 let l=max(lo,vec3i(0));let u=min(hi,vec3i(dim)-1);
 // Rasterize the dominant plane projection before the exact conservative
 // triangle-box SAT. A thin diagonal triangle must never visit the volume
 // of its entire AABB merely to find its surface voxels.
 let nn=abs(normal);let axis=select(select(2u,1u,nn.y>=nn.z),0u,nn.x>=max(nn.y,nn.z));
 let ap=wp_project(a,axis);let np=wp_project(normal,axis);let op=wp_project(origin,axis);
 let lp=wp_project_i(l,axis);let up=wp_project_i(u,axis);let ep=wp_project(eps,axis);
 let zr=(abs(np.x)*(0.5*h+ep.x)+abs(np.y)*(0.5*h+ep.y))/abs(np.z)+ep.z+1e-5*h;
 for(var y=lp.y;y<=up.y;y++){for(var x=lp.x;x<=up.x;x++){
  let xy=op.xy+(vec2f(f32(x),f32(y))+0.5)*h;
  let plane=ap.z-dot(np.xy,xy-ap.xy)/np.z;
  let zl=max(lp.z,i32(floor((plane-zr-op.z)/h)));
  let zh=min(up.z,i32(floor((plane+zr-op.z)/h)));
  for(var z=zl;z<=zh;z++){
   let cell=wp_unproject(vec3u(u32(x),u32(y),u32(z)),axis);
   let center=origin+(vec3f(cell)+0.5)*h;
   if wp_triangle_box(a,b,c,center,vec3f(h*0.5)+eps){if coarse{atomicOr(&grid[WP_CELL_FLAGS+wp_index(cell,dim)],atomicLoad(&grid[25]));}
    else{
     let id=atomicLoad(&grid[WP_CELL_MAP+wp_index(cell/8u,dim/8u)]);
     if id==0u{atomicStore(&grid[8],0u);}else{atomicOr(&voxels[(id-1u)*512u+wp_index(cell%8u,vec3u(8u))],flags);}
    }}
  }
 }}
}
`;}

/** Godot SDFGI preprocessing (MIT): eight monotone wavefronts; actual
 * geometry occupancy and explicit unknown remain distinct. */
export const WORLD_PROBE_BUILD_WGSL=/* wgsl */`
${WORLD_PROBE_SPATIAL_WGSL}
${COMMON}
${GPU_INSTANCE_RECORD_WGSL}
@group(0) @binding(0) var<storage,read_write> grid:array<atomic<u32>>;
@group(0) @binding(1) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage,read> bounds:array<vec4f>;
@group(0) @binding(3) var<storage,read> coverage:array<u32>;
@group(0) @binding(4) var<storage,read_write> occ:array<atomic<u32>>;
@group(0) @binding(5) var<storage,read_write> staticOcc:array<u32>;
@group(0) @binding(6) var<storage,read_write> dynamicOcc:array<u32>;
@group(0) @binding(7) var<storage,read_write> states:array<WorldProbeState>;
struct BuildConfig {words:vec4u,dirtyMin:vec4f,dirtyMax:vec4f}
@group(0) @binding(8) var<uniform> cfg:BuildConfig;
fn wp_dims()->vec3u{return vec3u(atomicLoad(&grid[0]),atomicLoad(&grid[1]),atomicLoad(&grid[2]));}
fn wp_fine_dims()->vec3u{return vec3u(atomicLoad(&grid[9]),atomicLoad(&grid[10]),atomicLoad(&grid[11]));}
fn wp_origin()->vec3f{return bitcast<vec3f>(vec3u(atomicLoad(&grid[4]),atomicLoad(&grid[5]),atomicLoad(&grid[6])));}
fn wp_spacing()->f32{return bitcast<f32>(atomicLoad(&grid[7]));}
fn wp_bounds(i:u32)->mat2x3f{
 let inst=instances[i];
 if (inst.flags&${GPU_INSTANCE_FLAGS.VirtualGeometry}u)!=0u&&i*2u+1u<arrayLength(&bounds){return mat2x3f(bounds[i*2u].xyz,bounds[i*2u+1u].xyz);}
 let m=eengine_instance_current_object_to_world(inst);var lo=vec3f(1e30);var hi=vec3f(-1e30);
 for(var j=0u;j<8u;j++){let p=select(inst.bounds_min.xyz,inst.bounds_max.xyz,vec3u(j&1u,j&2u,j&4u)!=vec3u(0));let w=(m*vec4f(p,1)).xyz;lo=min(lo,w);hi=max(hi,w);}
 return mat2x3f(lo,hi);
}
@compute @workgroup_size(64)fn bounds_reduce(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=cfg.words.x||i>=arrayLength(&instances)||(instances[i].flags&WP_ACTIVE)==0u{return;}
 let box=wp_bounds(i);if !wp_finite(box[0])||!wp_finite(box[1])||any(box[1]<box[0]){atomicStore(&grid[20],1u);return;}
 for(var k=0u;k<3u;k++){atomicMin(&grid[14u+k],wp_order(box[0][k]));atomicMax(&grid[17u+k],wp_order(box[1][k]));}
 atomicAdd(&grid[21],1u);
}
@compute @workgroup_size(1)fn domain(){
 if atomicLoad(&grid[20])!=0u||atomicLoad(&grid[21])==0u{atomicStore(&grid[8],0u);return;}
 let lo=vec3f(wp_unorder(atomicLoad(&grid[14])),wp_unorder(atomicLoad(&grid[15])),wp_unorder(atomicLoad(&grid[16])));
 let hi=vec3f(wp_unorder(atomicLoad(&grid[17])),wp_unorder(atomicLoad(&grid[18])),wp_unorder(atomicLoad(&grid[19])));
 var spacing=2.0;var d=vec3u(0);var origin=vec3f(0);
 // Directory extent, not the number of physical radiance probes, controls
 // addressability. Integer-aligned coordinates survive actual local motion.
 for(var k=0u;k<32u;k++){
  let margin=max(vec3f(1e-4),max(abs(lo),abs(hi))*4e-6);
  let a=floor((lo-margin)/spacing);let b=ceil((hi+margin)/spacing);let extent=b-a+vec3f(1.0);
  if all(extent<=vec3f(f32(WP_DIRECTORY))){
   let n=max(vec3u(2),vec3u(extent));
   if n.x<=WP_DIRECTORY/n.y&&n.x*n.y<=WP_DIRECTORY/n.z{d=n;origin=a*spacing;break;}
  }
  spacing*=2.0;
 }
 if any(d<vec3u(2)){atomicStore(&grid[8],0u);return;}
 let fine=(d-1u)*8u;let bits=bitcast<vec3u>(origin);
 for(var k=0u;k<3u;k++){atomicStore(&grid[k],d[k]);atomicStore(&grid[4u+k],bits[k]);atomicStore(&grid[9u+k],fine[k]);}
 atomicStore(&grid[3],d.x*d.y*d.z);atomicStore(&grid[7],bitcast<u32>(spacing));atomicStore(&grid[13],cfg.words.z);
 let cells=d-1u;atomicStore(&grid[22],cells.x*cells.y*cells.z);atomicStore(&grid[23],d.x*d.y*d.z);atomicStore(&grid[8],1u);
}
// Actual occupied cells allocate one fine brick; occupied-cell corners own
// one shared physical probe. Brixelizer's stable indirection/free-pool model
// avoids moving unaffected directional histories when geometry moves.
@compute @workgroup_size(64)fn clear_dynamic(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i<atomicLoad(&grid[22]){atomicAnd(&grid[WP_CELL_FLAGS+i],1u);}
}
@compute @workgroup_size(64)fn mark_corners(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=atomicLoad(&grid[22])||atomicLoad(&grid[WP_CELL_FLAGS+i])==0u{return;}
 let d=wp_dims();let c=wp_coord(i,d-1u);atomicAdd(&grid[30],1u);
 for(var j=0u;j<8u;j++){atomicStore(&grid[WP_CORNER_FLAGS+wp_index(c+wp_corner(j),d)],1u);}
}
@compute @workgroup_size(64)fn recycle(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;
 if i<atomicLoad(&grid[22])&&atomicLoad(&grid[WP_CELL_FLAGS+i])==0u{
  let slot=atomicExchange(&grid[WP_CELL_MAP+i],0u);if slot!=0u{atomicStore(&grid[WP_CELL_REVERSE+slot-1u],0u);}
 }
 if i<atomicLoad(&grid[23]){
  if atomicLoad(&grid[WP_CORNER_FLAGS+i])==0u{
   let slot=atomicExchange(&grid[WP_CORNER_MAP+i],0u);if slot!=0u{atomicStore(&grid[WP_CORNER_REVERSE+slot-1u],0u);states[slot-1u]=WorldProbeState(vec4f(0),vec4u(0));}
  }else{atomicAdd(&grid[31],1u);}
 }
}
@compute @workgroup_size(64)fn enumerate_free(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=WP_LIMIT{return;}
 if atomicLoad(&grid[WP_CELL_REVERSE+i])==0u{let j=atomicAdd(&grid[26],1u);atomicStore(&grid[WP_FREE_CELLS+j],i);}
 if atomicLoad(&grid[WP_CORNER_REVERSE+i])==0u{let j=atomicAdd(&grid[28],1u);atomicStore(&grid[WP_FREE_CORNERS+j],i);}
 atomicStore(&grid[WP_NEW_BRICKS+i],0u);
}
@compute @workgroup_size(64)fn assign_sparse(@builtin(global_invocation_id) id:vec3u){
 // No race/order-dependent prefix can become a valid partial world layout.
 // The exact local solver remains responsible until the capacity can serve
 // an entire geometry-derived layout.
 if atomicLoad(&grid[30])>WP_LIMIT||atomicLoad(&grid[31])>WP_LIMIT{atomicStore(&grid[8],0u);return;}
 let i=id.x;
 if i<atomicLoad(&grid[22])&&atomicLoad(&grid[WP_CELL_FLAGS+i])!=0u&&atomicLoad(&grid[WP_CELL_MAP+i])==0u{
  let take=atomicAdd(&grid[27],1u);if take>=atomicLoad(&grid[26]){atomicStore(&grid[8],0u);return;}
  let slot=atomicLoad(&grid[WP_FREE_CELLS+take]);atomicStore(&grid[WP_CELL_MAP+i],slot+1u);atomicStore(&grid[WP_CELL_REVERSE+slot],i+1u);atomicStore(&grid[WP_NEW_BRICKS+slot],1u);
 }
 if i<atomicLoad(&grid[23])&&atomicLoad(&grid[WP_CORNER_FLAGS+i])!=0u&&atomicLoad(&grid[WP_CORNER_MAP+i])==0u{
  let take=atomicAdd(&grid[29],1u);if take>=atomicLoad(&grid[28]){atomicStore(&grid[8],0u);return;}
  let slot=atomicLoad(&grid[WP_FREE_CORNERS+take]);atomicStore(&grid[WP_CORNER_MAP+i],slot+1u);atomicStore(&grid[WP_CORNER_REVERSE+slot],i+1u);states[slot]=WorldProbeState(vec4f(0),vec4u(0));
 }
}
@compute @workgroup_size(128)fn clear_new_bricks(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){
 let slot=group.x;if slot>=WP_LIMIT||atomicLoad(&grid[WP_NEW_BRICKS+slot])==0u{return;}
 for(var j=lane;j<512u;j+=128u){let at=slot*512u+j;staticOcc[at]=0u;dynamicOcc[at]=0u;atomicStore(&grid[WP_PACKED+at],0u);}
}
@compute @workgroup_size(64)fn unknown_bounds(@builtin(workgroup_id) group:vec3u,@builtin(num_workgroups) groups:vec3u,@builtin(local_invocation_index) lane:u32){
 let i=group.x+group.y*groups.x;if i>=cfg.words.x||i>=arrayLength(&coverage)||atomicLoad(&grid[8])!=1u||coverage[i]!=cfg.words.y{return;}
 let box=wp_bounds(i);if !wp_finite(box[0])||!wp_finite(box[1])||any(box[1]<box[0]){atomicStore(&grid[8],0u);return;}
 let coarse=atomicLoad(&grid[24])!=0u;let h=wp_spacing()/select(8.0,1.0,coarse);let origin=wp_origin();let dim=wp_fine_dims()/select(1u,8u,coarse);
 let l=max(vec3i(0),vec3i(floor((box[0]-origin-vec3f(h*1e-5))/h)));let u=min(vec3i(dim)-1,vec3i(floor((box[1]-origin+vec3f(h*1e-5))/h)));
 if any(l>u){return;}let n=vec3u(u-l+1);let total=n.x*n.y*n.z;
 for(var at=lane;at<total;at+=64u){let cell=vec3u(l)+wp_coord(at,n);
  if coarse{atomicOr(&grid[WP_CELL_FLAGS+wp_index(cell,dim)],atomicLoad(&grid[25]));}
  else{let slot=atomicLoad(&grid[WP_CELL_MAP+wp_index(cell/8u,dim/8u)]);if slot==0u{atomicStore(&grid[8],0u);}else{atomicOr(&occ[(slot-1u)*512u+wp_index(cell%8u,vec3u(8u))],WP_UNKNOWN);}}
 }
}
fn wp_read_occ(c:vec3i,d:vec3u)->u32{
 // Actual active scene AABBs, including unknown geometry, are enclosed.
 // Exterior neighbour cells do not block a boundary anchor; this is
 // not a physical sky-escape result.
 if any(c<vec3i(0))||any(c>=vec3i(d)){return 0u;}
 let v=vec3u(c);let key=wp_index(v/8u,d/8u);let slot=atomicLoad(&grid[WP_CELL_MAP+key]);
 if slot==0u{return select(0u,WP_UNKNOWN,atomicLoad(&grid[WP_CELL_FLAGS+key])!=0u);}
 let i=(slot-1u)*512u+wp_index(v%8u,vec3u(8u));return staticOcc[i]|dynamicOcc[i];
}
var<workgroup> wave:array<f32,4096>;
fn wp_wave_index(rel:vec3i)->u32{
 if any(rel<vec3i(-8))||any(rel>vec3i(7)){return 0xffffffffu;}
 let bit=select(vec3u(0u),vec3u(1u),rel>=vec3i(0));let a=vec3u(select(-rel-1,rel,rel>=vec3i(0)));
 let oct=bit.x+2u*bit.y+4u*bit.z;
 return oct*512u+a.x+8u*(a.y+8u*a.z);
}
fn wp_wave_read(rel:vec3i)->f32{let at=wp_wave_index(rel);if at==0xffffffffu{return 0.0;}return wave[at];}
@compute @workgroup_size(64)fn sweep(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){
 let i=group.x;let d=max(wp_dims(),vec3u(1));let fine=wp_fine_dims();let spacing=wp_spacing();
 let reverse=atomicLoad(&grid[WP_CORNER_REVERSE+i]);
 let valid=atomicLoad(&grid[8])==1u&&reverse!=0u&&i<arrayLength(&states);
 let pc=wp_coord(max(reverse,1u)-1u,d);let pos=wp_origin()+vec3f(pc)*spacing;
 let dirty=states[i].status.y!=atomicLoad(&grid[13])||(cfg.words.w&1u)!=0u||(!any(pos+vec3f(spacing)<cfg.dirtyMin.xyz)&&!any(pos-vec3f(spacing)>cfg.dirtyMax.xyz));
 if lane==0u{wave[0]=select(0.0,1.0,valid&&dirty);if !valid&&i<arrayLength(&states){states[i]=WorldProbeState(vec4f(0),vec4u(0));}}
 if workgroupUniformLoad(&wave[0])==0.0{return;}
 let center=vec3i(pc*8u);
 // A deterministic within-voxel relocation to a real free cell; only
 // connected free-side seeds are admitted. No relocation crosses a solid
 // or unknown voxel. Grid indexing remains at the original lattice point.
 var freeMask=0u;
 for(var k=0u;k<8u;k++){
  let off=vec3i(i32(k&1u),i32((k>>1u)&1u),i32((k>>2u)&1u))-1;let cc=center+off;
  if wp_read_occ(cc,fine)==0u{freeMask|=1u<<k;}
 }
 let anchorFree=freeMask!=0u;
 var actualPos=pos;var connected=freeMask;
 if freeMask!=255u&&anchorFree{
  let seed=firstTrailingBit(freeMask);let off=vec3f(f32(seed&1u),f32((seed>>1u)&1u),f32((seed>>2u)&1u))-0.5;
  actualPos=pos+off*(spacing/8.0);connected=1u<<seed;
  for(var step=0u;step<8u;step++){
   for(var k=0u;k<8u;k++){
    if (connected&(1u<<k))!=0u{connected|=freeMask&((1u<<(k^1u))|(1u<<(k^2u))|(1u<<(k^4u)));}
   }
  }
 }
 if lane==0u{states[i]=WorldProbeState(vec4f(actualPos,select(0.0,1.0,anchorFree)),vec4u(select(0u,cfg.words.w>>1u,anchorFree),atomicLoad(&grid[13]),0u,0u));}
 let x=lane%8u;let y=lane/8u;
 // Actual Godot SDFGI MODE_OCCLUSION major-axis predecessor solution.
 // At a Cartesian plane, advance the major axis before reading across
 // the plane. Every such read belongs to the previous wave step.
 for(var step=0u;step<22u;step++){
  if step>=x+y&&step-x-y<8u{
   let z=step-x-y;let proc=vec3u(x,y,z);
   for(var oct=0u;oct<8u;oct++){
    let bits=vec3i(i32(oct&1u),i32((oct>>1u)&1u),i32((oct>>2u)&1u));
    let direction=bits*2-1;let rel=vec3i(proc)*direction-(vec3i(1)-bits);
    let at=oct*512u+x+8u*(y+8u*z);let facing=wp_read_occ(center+rel,fine);
    var inbound=select(0.0,1.0,(connected&(1u<<oct))!=0u);
    if step>0u{
     var major:u32;
     if proc.x<proc.y{major=select(2u,1u,proc.z<proc.y);}else{major=select(2u,0u,proc.z<proc.x);}
     var sum=0.0;var count=0.0;
     for(var axis=0u;axis<3u;axis++){
      var prev=rel;prev[axis]-=direction[axis];
      if proc[axis]==0u{prev[major]-=direction[major];}
      if wp_wave_index(prev)==0xffffffffu{continue;}
      if wp_read_occ(center+prev,fine)==0u{sum+=wp_wave_read(prev);count+=1.0;}
      else if proc[axis]!=0u{count+=1.0;}
     }
     inbound=sum/max(1.0,count);
    }
    wave[at]=select(inbound,0.0,facing!=0u);
   }
  }
  workgroupBarrier();
 }
 let parity=(pc.x&1u)+2u*(pc.y&1u)+4u*(pc.z&1u);
 let shift=parity*4u;
 // Godot's physical solid-face reconstruction: only actually free
 // facing sides/edges/corners contribute to a solid receiver voxel.
 for(var z=0u;z<8u;z++){
  let proc=vec3u(x,y,z);
  for(var oct=0u;oct<8u;oct++){
   let bits=vec3i(i32(oct&1u),i32((oct>>1u)&1u),i32((oct>>2u)&1u));
   let direction=bits*2-1;let rel=vec3i(proc)*direction-(vec3i(1)-bits);
   let coord=center+rel;if any(coord<vec3i(0))||any(coord>=vec3i(fine)){continue;}
   let facing=wp_read_occ(coord,fine);var visible=wp_wave_read(rel);
   if facing!=0u{
    visible=0.0;
    if (facing&WP_UNKNOWN)==0u{
     var mask=0u;
     for(var axis=0u;axis<3u;axis++){
      let face=1u<<(axis+select(0u,3u,bits[axis]>0));
      if (facing&face)!=0u{mask|=1u<<axis;}
     }
     var sum=0.0;var count=0.0;
     for(var subset=1u;subset<8u;subset++){
      if (subset&~mask)!=0u{continue;}
      var prev=rel;
      for(var axis=0u;axis<3u;axis++){if (subset&(1u<<axis))!=0u{prev[axis]-=direction[axis];}}
      if wp_wave_index(prev)!=0xffffffffu&&wp_read_occ(center+prev,fine)==0u{sum+=wp_wave_read(prev);count+=1.0;}
     }
     visible=sum/max(1.0,count);
    }
   }else{
    // Preserve actual neighboring surface orientation for free voxels
    // next to occluders. Unknown coverage is never a visible face.
    var faces=0.0;var good=0.0;
    for(var axis=0u;axis<3u;axis++){
     let d=direction[axis];var next=rel;next[axis]+=d;
     if wp_wave_index(next)!=0xffffffffu{
      let near=wp_read_occ(center+next,fine);
      if near!=0u{faces+=1.0;let face=1u<<(axis+select(0u,3u,d>0));if (near&WP_UNKNOWN)==0u&&(near&face)!=0u{good+=1.0;}}
     }
     if proc[axis]==0u{
      next=rel;next[axis]-=d;
      if wp_wave_index(next)!=0xffffffffu{
       let near=wp_read_occ(center+next,fine);
       if near!=0u{faces+=1.0;let face=1u<<(axis+select(0u,3u,d<0));if (near&WP_UNKNOWN)==0u&&(near&face)!=0u{good+=1.0;}}
      }
     }
    }
    if faces>0.0{visible*=good/faces;}
   }
   let cell=vec3u(coord);let slot=atomicLoad(&grid[WP_CELL_MAP+wp_index(cell/8u,fine/8u)]);if slot==0u{continue;}
   let at=WP_PACKED+(slot-1u)*512u+wp_index(cell%8u,vec3u(8u));
   let value=u32(floor(clamp(visible,0.0,1.0)*15.0+0.5));
   atomicAnd(&grid[at],~(15u<<shift));atomicOr(&grid[at],value<<shift);
  }
 }
}
`;

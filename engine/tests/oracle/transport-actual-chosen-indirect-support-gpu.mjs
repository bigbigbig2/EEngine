import {GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES} from "../../../engine/.test-dist/shaders/gi/gi_surface_direct_abi.js";
// Optional one-dispatch exact chosen support control; copy into engine/tests/oracle
// or .local/validation/R4-R5, both existing relative import paths work.
import {GI_SURFACE_CACHE_LOOKUP_WGSL,GI_SURFACE_CACHE_CAPACITY,GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS,
 GI_SURFACE_CACHE_GEOMETRY_WORDS,GI_SURFACE_CACHE_IDENTITY_WORDS,GI_SURFACE_CACHE_SOURCE_WORDS,
 GI_SURFACE_CACHE_SOURCE_INCIDENT_WORDS,GI_SURFACE_CACHE_SERVICE_WORDS,GI_SURFACE_CACHE_INDIRECT_WORDS,
 GI_SURFACE_CACHE_QUERIED_BIT,GI_SURFACE_CACHE_DIRECT_BIT} from "../../../engine/.test-dist/shaders/gi/gi_surface_cache.js";
export async function runActualChosenIndirectSupportControl(device){
 const C=GI_SURFACE_CACHE_CAPACITY,words=C*(GI_SURFACE_CACHE_GEOMETRY_WORDS+GI_SURFACE_CACHE_IDENTITY_WORDS+1+GI_SURFACE_CACHE_SOURCE_WORDS+GI_SURFACE_CACHE_SOURCE_INCIDENT_WORDS+GI_SURFACE_CACHE_SERVICE_WORDS);
 const module=device.createShaderModule({label:"actual positive support selection",code:GI_SURFACE_CACHE_LOOKUP_WGSL+`
 @group(0) @binding(0) var<storage,read_write> result:array<vec4u>;
 fn install(c:vec3i,axis:u32,lod:u32,p:vec3f,e:f32,count:f32)->u32{
  let seed=gi_surface_cache_seed(c,axis,lod);let key=gi_surface_cache_checksum(seed);let primary=seed%GI_SURFACE_CACHE_CAPACITY;
  for(var i=0u;i<8u;i++){
   let slot=(primary+i)%GI_SURFACE_CACHE_CAPACITY;
   if atomicLoad(&gi_surface_cache_keys[slot])!=0u{continue;}
   gi_surface_cache_write_identity(slot,c,axis,lod);
   gi_surface_cache_write_geometry(slot,p,vec3f(0.0,0.0,1.0));
   gi_surface_cache_write_indirect(slot,vec3f(e),count);
   atomicStore(&gi_surface_cache_life[slot],GI_SURFACE_CACHE_STATE_READY<<16u);
   atomicStore(&gi_surface_cache_keys[slot],key);return slot;
  }
  return 0xffffffffu;
 }
 @compute @workgroup_size(1) fn actual_support_control(){
  let p=vec3f(0.0625,0.0625,0.0);let n=vec3f(0.0,0.0,1.0);let axis=gi_surface_cache_axis(n);
  // LOD0 single outer tap: true positive, but insufficient coverage and
  // rejected by better coarse LOD. No speculative source service debt.
  let fine=install(vec3i(-1,-1,0),axis,0u,vec3f(-0.0625,-0.0625,0.0),4.0,20.0);
  let rejected=install(vec3i(0,0,0),axis,1u,vec3f(0.125,0.125,0.0),100.0,1.0);
  let chosen=install(vec3i(0,0,-1),axis,1u,vec3f(0.125,0.125,0.0),2.0,8.0);
  // Pure seed lookup must not create actual output service debt.
  let pure=gi_surface_cache_sample_indirect_readonly_at_lod(p,n,axis,1u);
  let mask=GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT;
  result[0]=vec4u(fine,rejected,chosen,atomicLoad(&gi_surface_cache_life[chosen])&mask);
  let actual=gi_world_irradiance(p,n);
  result[1]=vec4u(u32(actual.ready),bitcast<u32>(actual.diffuse.x),bitcast<u32>(actual.coverage),bitcast<u32>(pure.x));
  result[2]=vec4u(atomicLoad(&gi_surface_cache_life[fine])&mask,atomicLoad(&gi_surface_cache_life[rejected])&mask,atomicLoad(&gi_surface_cache_life[chosen])&mask,mask);
  // Packed exact identity boundaries, including highest slot, are lossless.
  var support:GiScIndirectSupport;
  for(var i=0u;i<16u;i++){gi_sc_indirect_support_add(&support,select((i*17477u)&0x3ffffu,0x3ffffu,i==15u));}
  let last=gi_sc_indirect_support_slot(&support,15u);
  var bad=0u;for(var i=0u;i<16u;i++){bad+=u32(gi_sc_indirect_support_slot(&support,i)!=select((i*17477u)&0x3ffffu,0x3ffffu,i==15u));}
  result[3]=vec4u(support.count,last,bad,0u);
 }`});
 const pipe=await device.createComputePipelineAsync({label:"actual chosen indirect support",layout:"auto",compute:{module,entryPoint:"actual_support_control"}});
 const create=(label,size,usage=GPUBufferUsage.STORAGE)=>device.createBuffer({label,size,usage:usage|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});
 const keys=create("actual cache keys",(C+GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS)*4),life=create("actual selected demand",C*4),
 geometry=create("actual selected geometry",words*4),ind=create("actual independent irradiance",C*GI_SURFACE_CACHE_INDIRECT_WORDS*4),
 world=create("actual world uniform",GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES,GPUBufferUsage.UNIFORM),result=create("actual selected support result",64);
 const read=device.createBuffer({size:64,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
 try{
  const g0=device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:result}}]});
  const g1=device.createBindGroup({layout:pipe.getBindGroupLayout(1),entries:[{binding:0,resource:{buffer:keys}},{binding:1,resource:{buffer:life}},{binding:2,resource:{buffer:geometry}},{binding:4,resource:{buffer:ind}},{binding:6,resource:{buffer:world}}]});
  const cmd=device.createCommandEncoder(),pass=cmd.beginComputePass();pass.setPipeline(pipe);pass.setBindGroup(0,g0);pass.setBindGroup(1,g1);pass.dispatchWorkgroups(1);pass.end();cmd.copyBufferToBuffer(result,0,read,0,64);device.queue.submit([cmd.finish()]);
  await read.mapAsync(GPUMapMode.READ);const bytes=read.getMappedRange().slice(0);read.unmap();const u=new Uint32Array(bytes),f=new Float32Array(bytes);
  const mask=GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT;
  if(u[3]!==0||u[4]!==1||Math.abs(f[5]-2/Math.PI)>1e-5||f[6]<.25||Math.abs(f[7]-2)>1e-5||
     u[8]!==0||u[9]!==0||u[10]!==mask||u[11]!==mask||u[12]!==16||u[13]!==0x3ffff||u[14]!==0)throw Error("actual selected support "+JSON.stringify({u:[...u],f:[...f]}));
  return {actualGPU:true,baseRejected:u[0],planeRejected:u[1],chosen:u[2],coverage:f[6],irradiance:f[5],chosenOnlyMarked:true,pureSeedUnchanged:true,packedIdentityExact:true};
 }finally{for(const b of [keys,life,geometry,ind,world,result,read])b.destroy();}
}

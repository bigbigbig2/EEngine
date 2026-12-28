import {GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES} from "../../../engine/.test-dist/shaders/gi/gi_surface_direct_abi.js";
import {
 GI_SURFACE_CACHE_LOOKUP_WGSL,GI_SURFACE_CACHE_CAPACITY,GI_SURFACE_CACHE_GEOMETRY_WORDS,
 GI_SURFACE_CACHE_IDENTITY_WORDS,GI_SURFACE_CACHE_SOURCE_WORDS,GI_SURFACE_CACHE_SOURCE_INCIDENT_WORDS,
 GI_SURFACE_CACHE_MATERIAL_WORDS
} from "../../../engine/.test-dist/shaders/gi/gi_surface_cache.js";
export async function runCurrentSourceIncidentControl(device){
 const words=GI_SURFACE_CACHE_CAPACITY*(GI_SURFACE_CACHE_GEOMETRY_WORDS+GI_SURFACE_CACHE_IDENTITY_WORDS+1+GI_SURFACE_CACHE_SOURCE_WORDS+GI_SURFACE_CACHE_SOURCE_INCIDENT_WORDS);
 const mod=device.createShaderModule({label:"actual independent current source incident",code:GI_SURFACE_CACHE_LOOKUP_WGSL+`
 @group(0) @binding(0) var<storage,read_write> result:array<vec4f>;
 @compute @workgroup_size(1) fn source_incident_control(){
  let slot=1u;
  gi_surface_cache_geometry[gi_surface_cache_source_base(slot)]=7u;
  gi_surface_cache_observe_source_incident(slot,vec3f(1.0,2.0,3.0),1.0,false,4.0);
  result[0]=gi_surface_cache_source_incident(slot);
  gi_surface_cache_observe_source_incident(slot,vec3f(4.0),3.0,false,4.0);
  result[1]=gi_surface_cache_source_incident(slot);
  gi_surface_cache_observe_source_incident(slot,vec3f(0.0),1.0,false,4.0);
  result[2]=gi_surface_cache_source_incident(slot);
  // Actual dirty source reset: known black retains genuine observed mass.
  gi_surface_cache_observe_source_incident(slot,vec3f(0.0),1.0,true,4.0);
  result[3]=gi_surface_cache_source_incident(slot);
  // Obsolete geometry lease may not create any current raw observation.
  gi_surface_cache_geometry[gi_surface_cache_source_base(slot)]=8u;
  gi_surface_cache_observe_source_incident(slot,vec3f(100.0),1.0,false,4.0);
  result[4]=gi_surface_cache_source_incident(slot);
 }`});
 const pipe=await device.createComputePipelineAsync({label:"actual source incident estimator",layout:"auto",compute:{module:mod,entryPoint:"source_incident_control"}});
 const make=(label,size,usage=GPUBufferUsage.STORAGE)=>device.createBuffer({label,size,usage:usage|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});
 const result=make("actual source mean",80),geom=make("real source geometry and observation layout",words*4),
 mat=make("true diffuse material metadata",GI_SURFACE_CACHE_MATERIAL_WORDS*4*2),world=make("actual source lease",GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES,GPUBufferUsage.UNIFORM);
 const read=device.createBuffer({size:80,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
 try{
  const w=new Uint32Array(12);w[7]=7;device.queue.writeBuffer(world,0,w);
  const g0=device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:result}}]});
  const g1=device.createBindGroup({layout:pipe.getBindGroupLayout(1),entries:[{binding:2,resource:{buffer:geom}},{binding:3,resource:{buffer:mat}},{binding:6,resource:{buffer:world}}]});
  const cmd=device.createCommandEncoder(),pass=cmd.beginComputePass();pass.setPipeline(pipe);pass.setBindGroup(0,g0);pass.setBindGroup(1,g1);pass.dispatchWorkgroups(1);pass.end();cmd.copyBufferToBuffer(result,0,read,0,80);device.queue.submit([cmd.finish()]);
  await read.mapAsync(GPUMapMode.READ);const actual=[...new Float32Array(read.getMappedRange().slice(0))];read.unmap();
  const expected=[1,2,3,1,3.25,3.5,3.75,4,2.4375,2.625,2.8125,4,0,0,0,1,0,0,0,1];
  for(let i=0;i<expected.length;i++)if(Math.abs(actual[i]-expected[i])>1e-6||!Number.isFinite(actual[i]))throw Error("source incident "+i+": "+actual[i]+" != "+expected[i]);
  return {actual,expected,currentRawOnly:true,knownBlack:true,effectiveMass:true,sourceIdentity:true};
 }finally{for(const b of [result,geom,mat,world,read])b.destroy();}
}



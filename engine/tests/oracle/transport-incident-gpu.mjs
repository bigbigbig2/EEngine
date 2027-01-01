import assert from "node:assert/strict";
import {incidentReceiverBaseWgsl,incidentReceiverAssignWgsl,incidentReceiverGenerateWgsl,incidentReceiverReduceWgsl} from "../../.test-dist/shaders/transport/incident_receiver.js";
import {incidentEndpointWgsl} from "../../.test-dist/shaders/transport/incident_endpoint.js";
import {primaryVisibilityTraceWgsl,PRIMARY_VISIBILITY_ALPHA_RESOLVE_WGSL,endpointVisibilityTraceWgsl,ENDPOINT_VISIBILITY_ALPHA_RESOLVE_WGSL} from "../../.test-dist/shaders/transport/primary_visibility_resolve.js";
import {opaqueDeferredLocalLightWgsl,opaqueDeferredEnvironmentWgsl} from "../../.test-dist/shaders/opaque_deferred_lighting.js";

/** Independent constant-incident hemisphere integral and explicit missing
 * sample negative. Same production reduce shader, no fake rendering baseline.
 * Validate current source variants before opening a normal scene. */
export async function runTransportIncidentGpu(device){
  const profile={physicalSun:true,sunShadows:true,localLights:true,localShadows:true,hasRectAreaLights:true,ambientOcclusion:"off",primaryVisibility:true,incidentTransport:true,hasIndependentSourceClosures:true};
  const variants=[
    ["receiver base",incidentReceiverBaseWgsl()],
    ["receiver assign",incidentReceiverAssignWgsl()],
    ["receiver generate",incidentReceiverGenerateWgsl()],
    ["receiver reduce",incidentReceiverReduceWgsl()],
    ...[false,true].flatMap(ext=>[false,true].map(physical=>[`endpoint ${Number(ext)}/${Number(physical)}`,incidentEndpointWgsl(ext,physical)])),
    ...[false,true].flatMap(alpha=>[false,true].flatMap(wpo=>[false,true].map(partial=>[`visibility ${+alpha}/${+wpo}/${+partial}`,primaryVisibilityTraceWgsl(alpha,wpo,partial)]))),
    ...[false,true].flatMap(alpha=>[false,true].flatMap(wpo=>[false,true].map(partial=>[`endpoint visibility ${+alpha}/${+wpo}/${+partial}`,endpointVisibilityTraceWgsl(alpha,wpo,partial)]))),
    ["visibility alpha resolve",PRIMARY_VISIBILITY_ALPHA_RESOLVE_WGSL],
    ["endpoint visibility alpha resolve",ENDPOINT_VISIBILITY_ALPHA_RESOLVE_WGSL],
    ["real deferred local source proposal",opaqueDeferredLocalLightWgsl(profile)],
    ...["none","fast","ext"].map(split=>[`real deferred resolve ${split}`,opaqueDeferredEnvironmentWgsl(profile,false,split)])
  ];
  const errors=[];let reduce=null;
  for(const [label,code] of variants){
    device.pushErrorScope("validation");
    const module=device.createShaderModule({label,code});
    const info=await module.getCompilationInfo();
    const validation=await device.popErrorScope();
    const fail=info.messages.filter(m=>m.type==="error");
    if(fail.length||validation)errors.push({label,validation:validation?.message??null,messages:fail.map(m=>({line:m.lineNum,offset:m.offset,message:m.message,source:code.split("\n")[m.lineNum-1]}))});
    if(label==="receiver reduce")reduce=module;
  }
  assert.equal(errors.length,0,JSON.stringify(errors));
  const pipe=await device.createComputePipelineAsync({label:"Actual incident integral",layout:"auto",compute:{module:reduce,entryPoint:"reduce"}});
  const own=[];const buffer=(array,usage)=>{
    const b=device.createBuffer({size:array.byteLength,usage:usage|GPUBufferUsage.COPY_DST});device.queue.writeBuffer(b,0,array);own.push(b);return b;
  };
  const params=new ArrayBuffer(96);new Uint32Array(params).set([32,16,0,2],16);
  const rays=new Float32Array(8*12);
  for(let i=0;i<8;i++){const phi=(i%4)*Math.PI/2;rays.set([Math.sqrt(.75)*Math.cos(phi),.5,Math.sqrt(.75)*Math.sin(phi),100],i*12+4);}
  const rec=new Float32Array(2*16);
  for(let i=0;i<2;i++){rec.set([0,0,0,1/Math.PI,0,1,0,1,0,1,0,1],i*16);}
  const received=new Float32Array(8*4);
  for(let i=0;i<8;i++)received.set([2,3,5,i===7?0:1],i*4);
  const b0=buffer(params,GPUBufferUsage.UNIFORM),b4=buffer(rays,GPUBufferUsage.STORAGE),b5=buffer(rec,GPUBufferUsage.STORAGE),b6=buffer(received,GPUBufferUsage.STORAGE),b7=buffer(new Float32Array(8),GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC),b8=buffer(new Float32Array(8).fill(.5/Math.PI),GPUBufferUsage.STORAGE),b9=buffer(new Uint32Array(8),GPUBufferUsage.STORAGE);
  const staging=device.createBuffer({size:32,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});own.push(staging);
  try{
    const bg=device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[[0,b0],[4,b4],[5,b5],[6,b6],[7,b7],[8,b8],[9,b9]].map(([binding,buffer])=>({binding,resource:{buffer}}))});
    const enc=device.createCommandEncoder();const pass=enc.beginComputePass();pass.setPipeline(pipe);pass.setBindGroup(0,bg);pass.dispatchWorkgroups(1);pass.end();enc.copyBufferToBuffer(b7,0,staging,0,32);device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);const result=Array.from(new Float32Array(staging.getMappedRange()));staging.unmap();
    for(let i=0;i<3;i++)assert.ok(Math.abs(result[i]-[2,3,5][i]*Math.PI)<1e-4,`real irradiance ${i}: ${result[i]}`);
    assert.equal(result[3],4);assert.ok(result[7]<0,"unknown incident must not become valid black");
    return {shaderVariants:variants.length,integral:result.slice(0,4),missing:result.slice(4),scope:"directional constant incident integration only; no product image or complete frame timing"};
  }finally{for(const b of own)b.destroy();}
}

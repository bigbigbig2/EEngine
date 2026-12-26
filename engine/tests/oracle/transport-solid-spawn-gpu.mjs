import assert from "node:assert/strict";
import {GraphicsContext} from "../../.test-dist/gpu/GraphicsContext.js";
import {GPUCommandContext} from "../../.test-dist/framegraph/GPUCommandContext.js";
import {GeometryProductMultiRuntimeV1} from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import {GPU_INSTANCE_FLAGS,GPU_INSTANCE_RECORD_STRIDE,packGpuInstanceRecord} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {geometryQueryTransformsWgsl} from "../../.test-dist/shaders/geometry_query_instances.js";
import {GI_SCENE_HIT_BYTES,GI_SCENE_RAY_BYTES} from "../../.test-dist/shaders/gi/gi_scene_query.js";
import {GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES,GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES} from "../../.test-dist/gpu/GeometryQueryDirectory.js";
import {GiSceneQuery} from "../../.test-dist/render/gi/GiSceneQuery.js";
import {createDefaultWebGeometryCookerModule,encodeWebCanonicalGeometryV1,encodeWebGeometryCookRecipeV1,WEB_GEOMETRY_ATTRIBUTE_POSITION,WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS,WEB_GEOMETRY_MESHLET_OPAQUE} from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import {cookWasmGeometryProductRevisionV1} from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
const T=Math.pow(2,-12),EDGE=Math.pow(2,-14);
const points=[[0,0,0],[0,1,0],[0,1,1],[0,0,1],[T,0,0],[T,1,0],[T,1,1],[T,0,1]];
const faces=[0,2,1,0,3,2, 4,5,6,4,6,7, 0,4,7,0,7,3, 1,2,6,1,6,5, 0,1,5,0,5,4, 3,7,6,3,6,2];
const s=Math.SQRT1_2;
const controls=[
 {label:"actual diagonal same interface then thin exit",yz:[.5,.5],dir:[1,0,0],status:1,t:T},
 {label:"actual adjacent side exit below old bias",yz:[EDGE,.25],dir:[s,-s,0],status:1,t:EDGE/s},
 {label:"actual exact noncoplanar shared edge exit at zero",yz:[0,.25],dir:[s,-s,0],status:1,t:0},
 {label:"actual diagonal reflection cannot rehit same plane",yz:[.5,.5],dir:[-1,0,0],status:0,t:2}
];
export async function runTransportSolidSpawnGpu(device){
 const graphics=new GraphicsContext(device),products=new GeometryProductMultiRuntimeV1(device,{metadataBytes:1024*1024,residency:{configuredCapacityBytes:4*1024*1024}});
 const buffers=[],queries=[];let lease;const storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST;
 const buffer=(label,size,usage,data)=>{const b=device.createBuffer({label,size,usage});buffers.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
 try{
  const vertices=new Float32Array(points.length*WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);points.forEach((p,i)=>vertices.set(p,i*WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS));
  const canonical=encodeWebCanonicalGeometryV1([{materialId:7,vertices,indices:new Uint32Array(faces),generateNormals:true,meshletFlags:WEB_GEOMETRY_MESHLET_OPAQUE,attributeMask:WEB_GEOMETRY_ATTRIBUTE_POSITION}]);
  const cooked=await cookWasmGeometryProductRevisionV1(await createDefaultWebGeometryCookerModule(),canonical,encodeWebGeometryCookRecipeV1({},-16),{producerId:"transport-solid-spawn",producerVersion:"1",revision:0,sourceIdentityKind:"content-sha256",sourceIdentityHash:new Uint8Array(32),maxDecodedProductBytes:4*262144});
  const product=await products.load({descriptor:cooked.product,readPage:cooked.readPage.bind(cooked),release:cooked.release.bind(cooked)});lease=product.residency.retainQueryGeometry(undefined,4096);
  const model=new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]);
  const sourceBytes=new Uint8Array(GPU_INSTANCE_RECORD_STRIDE);sourceBytes.set(packGpuInstanceRecord({geometryRecordIndex:lease.assetReferenceBegin,geometryGeneration:lease.productGeneration,productTableSlot:lease.productTableSlot,instanceLifetimeGeneration:5,materialHandle:31,flags:GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry|GPU_INSTANCE_FLAGS.Transparent,debugId:1,boundsSphere:[T/2,.5,.5,1],boundsMin:[0,0,0],boundsMax:[T,1,1],currentObjectToWorld:model,previousObjectToWorld:model}));
  const source={sourceSnapshot:buffer("solid source",sourceBytes.byteLength,storage,sourceBytes),count:1,records:buffer("solid affines",128,storage),bounds:buffer("solid world bounds",32,storage)};
  const identity=buffer("solid lineage",16,storage,Uint32Array.of(1,5,0,1));
  const transformPipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:geometryQueryTransformsWgsl()}),entryPoint:"main"}});
  const group=device.createBindGroup({layout:transformPipeline.getBindGroupLayout(0),entries:[source.sourceSnapshot,identity,source.records,source.bounds].map((b,binding)=>({binding,resource:{buffer:b}}))});
  for(const cached of [true,false]){const q=await GiSceneQuery.create(device,source,[lease],1024*1024,undefined,graphics.resource_accounting,cached,false);queries.push(q);await q.ensureSolidSpawnTrace();assert.ok(q.solidSpawnTraceReady,"actual solid spawn pipeline unavailable");}
  const count=controls.length,rayWords=GI_SCENE_RAY_BYTES/4,hitWords=GI_SCENE_HIT_BYTES/4,bytes=count*GI_SCENE_HIT_BYTES;
  const input=new Float32Array(count*rayWords),iw=new Uint32Array(input.buffer);
  controls.forEach((c,i)=>{const j=i*rayWords;input.set([-1,...c.yz,0,1,0,0,2],j);iw[j+8]=4;iw[j+9]=11;input[j+10]=.01;});
  const rays=buffer("actual source front rays",input.byteLength,storage,input),hits=buffer("actual closest hit",bytes,storage|GPUBufferUsage.COPY_SRC),read=buffer("actual front readback",bytes*2,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
  const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");try{
   const pass=cmd.gpu_encoder.beginComputePass();pass.setPipeline(transformPipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroups(1);pass.end();
   queries.forEach((q,i)=>{q.encode(cmd,rays,hits,count);cmd.copyBufferToBuffer(hits,0,read,i*bytes,bytes);});cmd.finish();await cmd.gpuDone;
  }finally{if(!cmd.closed)cmd.abort();}
  await read.mapAsync(GPUMapMode.READ);const front=new Uint32Array(read.getMappedRange().slice(0));read.unmap();const ff=new Float32Array(front.buffer);
  const spawnBuffers=[];const cases=[];
  for(let qi=0;qi<queries.length;qi++){
   const data=new Float32Array(count*rayWords),u=new Uint32Array(data.buffer);
   controls.forEach((c,i)=>{
    const h=(qi*count+i)*hitWords,j=i*rayWords;assert.equal(front[h],1,c.label+" actual current front");assert.equal(ff[h+11],1,c.label+" actual front winding");assert.ok(Math.abs(ff[h+8]-1)<1e-6);
    const actualPoint=[Math.fround(-1+ff[h+8]),...c.yz];const packed=front[h+15],dir=front[h+18],row=packed>>>7;
    const at=dir+GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4+row*GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4;assert.ok(at<0x08000000);
    data.set([...actualPoint,0,...c.dir,2],j);u[j+8]=4|((front[h+1]+1)<<4);u[j+9]=(at<<5)|11|16;data[j+10]=.01;u[j+11]=packed;
   });spawnBuffers.push(buffer("actual physical origin/source spawn",data.byteLength,storage,data));
  }
  const probe=GPUCommandContext.create(graphics,"Renderer/visibility-frame");try{
   queries.forEach((q,i)=>{q.encode(probe,spawnBuffers[i],hits,count,0,0,undefined,undefined,0,0,undefined,false,undefined,true);probe.copyBufferToBuffer(hits,0,read,i*bytes,bytes);});probe.finish();await probe.gpuDone;
  }finally{if(!probe.closed)probe.abort();}
  await read.mapAsync(GPUMapMode.READ);const result=new Uint32Array(read.getMappedRange().slice(0));read.unmap();const f=new Float32Array(result.buffer);
  for(let qi=0;qi<queries.length;qi++)for(let i=0;i<count;i++){
   const c=controls[i],h=(qi*count+i)*hitWords,actual={label:c.label,profile:qi?"uncached":"cached",status:result[h],t:f[h+8],front:f[h+11],source:result[h+6],prior:front[h+6]};
   assert.equal(actual.status,c.status,JSON.stringify(actual));assert.ok(Math.abs(actual.t-c.t)<2e-6,JSON.stringify(actual));
   if(c.status===1){assert.equal(result[h+1],front[h+1]);assert.equal(result[h+2],front[h+2]);assert.equal(result[h+4],front[h+4]);assert.equal(result[h+5],front[h+5]);assert.notEqual(actual.source,actual.prior,"must hit actual different physical interface");assert.equal(actual.front,0,"actual outgoing exit winding");}
   cases.push(actual);
  }
  return {ok:true,scope:"actual cooked closed solid with exact dyadic sub-bias thickness, actual source front identity, cached/uncached spawn, same plane exclusion and physical adjacent corner at t=0",thickness:T,edge:EDGE,cases};
 }finally{for(const q of queries)await q.retire();lease?.release();for(const b of buffers)b.destroy();products.destroy();graphics.destroy();}
}

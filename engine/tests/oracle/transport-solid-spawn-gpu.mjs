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
 {label:"actual diagonal reflection cannot rehit same plane",yz:[.5,.5],dir:[-1,0,0],status:0,t:2},
 {label:"other opaque source at closer interior boundary",yz:[2.5,.5],dir:[1,0,0],status:1,t:T/2,other:2},
 {label:"equal-distance lower ordinal sibling owns nearest tie",yz:[4.5,.5],dir:[1,0,0],status:1,t:T,other:3},
 {label:"missing other source before owner exit stays unknown",yz:[6.5,.5],dir:[1,0,0],status:2,t:T*.75}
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
  // The ordering hint must never skip a closer sibling, tie, or pending
  // source. Deliberately shuffle physical ordinals versus Morton order.
  const instances=[
   {x:0,y:0,solid:true}, {x:0,y:2,solid:true}, {x:T/2,y:2,solid:false},
   {x:T,y:4,solid:false}, {x:0,y:4,solid:true}, {x:T*.75,y:6,solid:false,missing:true}, {x:0,y:6,solid:true},
   {x:50,y:-40,solid:false}
  ];
  const sourceBytes=new Uint8Array(instances.length*GPU_INSTANCE_RECORD_STRIDE),lineage=new Uint32Array(instances.length*4);
  instances.forEach((row,i)=>{
   const model=new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,row.x,row.y,0,1]);
   sourceBytes.set(packGpuInstanceRecord({geometryRecordIndex:lease.assetReferenceBegin+(row.missing?12345:0),geometryGeneration:lease.productGeneration,productTableSlot:lease.productTableSlot,instanceLifetimeGeneration:5,materialHandle:31+i,flags:GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry|(row.solid?GPU_INSTANCE_FLAGS.Transparent:0),debugId:i+1,boundsSphere:[T/2,.5,.5,1],boundsMin:[0,0,0],boundsMax:[T,1,1],currentObjectToWorld:model,previousObjectToWorld:model}),i*GPU_INSTANCE_RECORD_STRIDE);
   lineage.set([i+1,5,0,1],i*4);
  });
  const source={sourceSnapshot:buffer("solid source",sourceBytes.byteLength,storage,sourceBytes),count:instances.length,records:buffer("solid affines",128*instances.length,storage),bounds:buffer("solid world bounds",32*instances.length,storage)};
  const identity=buffer("solid lineage",lineage.byteLength,storage,lineage);
  const transformPipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:geometryQueryTransformsWgsl()}),entryPoint:"main"}});
  const group=device.createBindGroup({layout:transformPipeline.getBindGroupLayout(0),entries:[source.sourceSnapshot,identity,source.records,source.bounds].map((b,binding)=>({binding,resource:{buffer:b}}))});
  for(const cached of [true,false]){const q=await GiSceneQuery.create(device,source,[lease],1024*1024,undefined,graphics.resource_accounting,cached,false);queries.push(q);await q.ensureSolidSpawnTrace();assert.ok(q.solidSpawnTraceReady,"actual solid spawn pipeline unavailable");}
  const count=controls.length,rayWords=GI_SCENE_RAY_BYTES/4,hitWords=GI_SCENE_HIT_BYTES/4,bytes=count*GI_SCENE_HIT_BYTES;
  const input=new Float32Array(count*rayWords),iw=new Uint32Array(input.buffer);
  controls.forEach((c,i)=>{const j=i*rayWords;input.set([-1,...c.yz,0,1,0,0,2],j);iw[j+8]=4;iw[j+9]=11;input[j+10]=.01;});
  const rays=buffer("actual source front rays",input.byteLength,storage,input),hits=buffer("actual closest hit",bytes,storage|GPUBufferUsage.COPY_SRC),read=buffer("actual front readback",bytes*2,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
  const mapReads=queries.map(q=>({roots:buffer("current pre-resolved roots+inverse leaf",q.instanceCwbvh.size,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST),top:buffer("current Morton TLAS",q.top.size,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST)}));
  const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");try{
   const pass=cmd.gpu_encoder.beginComputePass();pass.setPipeline(transformPipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroups(1);pass.end();
   queries.forEach((q,i)=>{q.encode(cmd,rays,hits,count);cmd.copyBufferToBuffer(hits,0,read,i*bytes,bytes);cmd.copyBufferToBuffer(q.instanceCwbvh,0,mapReads[i].roots,0,q.instanceCwbvh.size);cmd.copyBufferToBuffer(q.top,0,mapReads[i].top,0,q.top.size);});cmd.finish();await cmd.gpuDone;
  }finally{if(!cmd.closed)cmd.abort();}
  await read.mapAsync(GPUMapMode.READ);const front=new Uint32Array(read.getMappedRange().slice(0));read.unmap();const ff=new Float32Array(front.buffer);
  const inverseMaps=[];
  for(const map of mapReads){
   await map.roots.mapAsync(GPUMapMode.READ);const roots=new Uint32Array(map.roots.getMappedRange().slice(0));map.roots.unmap();
   await map.top.mapAsync(GPUMapMode.READ);const top=new Uint32Array(map.top.getMappedRange().slice(0));map.top.unmap();
   const n=top.length/16,addresses=instances.map((_,i)=>roots[i*4+1]);
   assert.equal(new Set(addresses).size,instances.length);
   assert.ok(addresses.some((v,i)=>v!==n+i),"actual Morton layout differs from ordinal permutation");
   addresses.forEach((address,i)=>{assert.ok(address>=n&&address<2*n);assert.equal(top[address*8+3],i,"actual inverse path selects current source");});
   inverseMaps.push(addresses);
  }
  const spawnBuffers=[],ownedBuffers=[];const cases=[];
  for(let qi=0;qi<queries.length;qi++){
   const data=new Float32Array(count*rayWords),u=new Uint32Array(data.buffer);
   controls.forEach((c,i)=>{
    const h=(qi*count+i)*hitWords,j=i*rayWords;assert.equal(front[h],1,c.label+" actual current front");assert.equal(ff[h+11],1,c.label+" actual front winding");assert.ok(Math.abs(ff[h+8]-1)<1e-6);
    const actualPoint=[Math.fround(-1+ff[h+8]),...c.yz];const packed=front[h+15],dir=front[h+18],row=packed>>>7;
    const at=dir+GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4+row*GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4;assert.ok(at<0x08000000);
    data.set([...actualPoint,0,...c.dir,2],j);u[j+8]=4|((front[h+1]+1)<<4);u[j+9]=(at<<5)|11|16;data[j+10]=.01;u[j+11]=packed;
   });spawnBuffers.push(buffer("actual physical origin/source spawn",data.byteLength,storage,data));
   // A direction-order hint is not a geometry or medium replacement. Even
   // a deliberately inconsistent hint on the outward edge must stay exact.
   for(let i=0;i<count;i++)u[i*rayWords+8]|=8;
   ownedBuffers.push(buffer("same actual origin with owner-first hint",data.byteLength,storage,data));
  }
  const ownedRead=buffer("actual owner-first result",bytes*2,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
  const probe=GPUCommandContext.create(graphics,"Renderer/visibility-frame");try{
   queries.forEach((q,i)=>{q.encode(probe,spawnBuffers[i],hits,count,0,0,undefined,undefined,0,0,undefined,false,undefined,true);probe.copyBufferToBuffer(hits,0,read,i*bytes,bytes);
     q.encode(probe,ownedBuffers[i],hits,count,0,0,undefined,undefined,0,0,undefined,false,undefined,true);probe.copyBufferToBuffer(hits,0,ownedRead,i*bytes,bytes);});probe.finish();await probe.gpuDone;
  }finally{if(!probe.closed)probe.abort();}
  await read.mapAsync(GPUMapMode.READ);const result=new Uint32Array(read.getMappedRange().slice(0));read.unmap();const f=new Float32Array(result.buffer);
  await ownedRead.mapAsync(GPUMapMode.READ);const ordered=new Uint32Array(ownedRead.getMappedRange().slice(0));ownedRead.unmap();
  const closestFields=(d,h)=>[...d.slice(h,h+12),...(d[h]===1?[...d.slice(h+12,h+14),d[h+15],d[h+18],...d.slice(h+20,h+hitWords)]:[])];
  for(let qi=0;qi<queries.length;qi++)for(let i=0;i<count;i++){
   const c=controls[i],h=(qi*count+i)*hitWords,actual={label:c.label,profile:qi?"uncached":"cached",status:result[h],t:f[h+8],front:f[h+11],source:result[h+6],prior:front[h+6]};
   assert.equal(actual.status,c.status,JSON.stringify(actual));assert.ok(Math.abs(actual.t-c.t)<2e-6,JSON.stringify(actual));
   if(c.status===1){
     if(c.other===undefined){assert.equal(result[h+1],front[h+1]);assert.equal(result[h+2],front[h+2]);assert.equal(result[h+4],front[h+4]);assert.equal(result[h+5],front[h+5]);assert.notEqual(actual.source,actual.prior,"must hit actual different physical interface");assert.equal(actual.front,0,"actual outgoing exit winding");}
     else{assert.equal(result[h+1],c.other,"actual physically nearest competing source and lower-ordinal tie");assert.equal(actual.front,1);}
   }
   assert.deepEqual(closestFields(ordered,h),closestFields(result,h),"prior-owner order preserves all physical closest-hit fields: "+JSON.stringify(actual));
   // The pending result retains actual top-step telemetry. The physically
   // same unresolved sibling must still be visited, without the root path.
   const topWork=c.status===2?{before:result[h+18]&1023,after:ordered[h+18]&1023}:null;
   if(topWork)assert.ok(topWork.after<topWork.before,"actual owner-first route did not activate: "+JSON.stringify(topWork));
   cases.push({...actual,ownerFirstBitwise:true,topWork,oldBlas:[result[h+16],result[h+17]],newBlas:[ordered[h+16],ordered[h+17]]});
  }
  return {ok:true,scope:"actual cooked solid, cached/uncached owner-first vs root closest; exact sub-bias and corner, competing opaque nearer/tied source, missing sibling",thickness:T,edge:EDGE,inverseMaps,cases};
 }finally{for(const q of queries)await q.retire();lease?.release();for(const b of buffers)b.destroy();products.destroy();graphics.destroy();}
}

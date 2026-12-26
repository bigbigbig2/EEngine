import assert from "node:assert/strict";
import {GraphicsContext} from "../../.test-dist/gpu/GraphicsContext.js";
import {GPUCommandContext} from "../../.test-dist/framegraph/GPUCommandContext.js";
import {GeometryProductMultiRuntimeV1} from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import {GPU_INSTANCE_FLAGS,GPU_INSTANCE_RECORD_STRIDE,packGpuInstanceRecord} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {createDefaultWebGeometryCookerModule,encodeWebCanonicalGeometryV1,encodeWebGeometryCookRecipeV1,WEB_GEOMETRY_ATTRIBUTE_POSITION,WEB_GEOMETRY_MESHLET_OPAQUE,WEB_GEOMETRY_MESHLET_CASTS_SHADOW,WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS} from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import {cookWasmGeometryProductRevisionV1} from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import {geometryQueryTransformsWgsl} from "../../.test-dist/shaders/geometry_query_instances.js";
import {giSurfaceCacheSplitCwbvh8TraceWgsl} from "../../.test-dist/shaders/gi/gi_surface_cache_cwbvh8.js";
import {GiSceneQuery} from "../../.test-dist/render/gi/GiSceneQuery.js";
import {GiDynamicLocalShadow,giDynamicLocalQueryLayout} from "../../.test-dist/render/gi/GiDynamicLocalShadow.js";
import {GiLightGrid} from "../../.test-dist/render/gi/GiLightGrid.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {PointLight} from "../../.test-dist/light/PointLight.js";
import {evaluationImageKernels} from "./texture-fixture.mjs";

/** Independent actual GPU control: a real cooked receiver and blocker, real
 * dynamic primary GI shader hit, one finite shadowed source with both
 * blocked and clear receivers. The selected source endpoint is not forced. */
export async function runGiDynamicLocalShadowGpu(device){
 const graphics=new GraphicsContext(device,undefined,{},undefined,undefined,await evaluationImageKernels());
 const products=new GeometryProductMultiRuntimeV1(device,{metadataBytes:2*1024*1024,residency:{configuredCapacityBytes:8*1024*1024}});
 const owned=[],storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
 const make=(label,bytes,usage,data)=>{const b=device.createBuffer({label,size:Math.max(16,bytes),usage});owned.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
 let lease,query,local,grid;
 const read=async(buffer)=>{const b=make("dynamic local receipt",buffer.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");cmd.copyBufferToBuffer(buffer,0,b,0,buffer.size);cmd.finish();await cmd.gpuDone;await b.mapAsync(GPUMapMode.READ);const bytes=b.getMappedRange().slice(0);b.unmap();return bytes;};
 try{
  const vertices=new Float32Array(3*WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);
  [[-.5,-.5,0],[.5,-.5,0],[0,.5,0]].forEach((p,i)=>vertices.set(p,i*WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS));
  const cooker=await createDefaultWebGeometryCookerModule();
  const cooked=await cookWasmGeometryProductRevisionV1(cooker,encodeWebCanonicalGeometryV1([{materialId:0,vertices,indices:Uint32Array.of(0,1,2),generateNormals:true,meshletFlags:WEB_GEOMETRY_MESHLET_OPAQUE|WEB_GEOMETRY_MESHLET_CASTS_SHADOW,attributeMask:WEB_GEOMETRY_ATTRIBUTE_POSITION}]),encodeWebGeometryCookRecipeV1(),{producerId:"core-tc3-dynamic-local",producerVersion:"1",revision:1,sourceIdentityKind:"content-sha256",sourceIdentityHash:new Uint8Array(32).fill(0x73),maxDecodedProductBytes:2*1024*1024});
  const loaded=await products.load({descriptor:cooked.product,readPage:cooked.readPage.bind(cooked),release:cooked.release.bind(cooked)});
  lease=loaded.residency.retainQueryGeometry(undefined,1024*1024);
  const bytes=new Uint8Array(2*GPU_INSTANCE_RECORD_STRIDE);
  for(let i=0;i<2;i++){
   const m=Float32Array.of(1,0,0,0,0,1,0,0,0,0,1,0,i===0?0:-.35,0,i===0?0:.5,1);
   bytes.set(packGpuInstanceRecord({geometryRecordIndex:lease.assetReferenceBegin,geometryGeneration:lease.productGeneration,productTableSlot:lease.productTableSlot,
    instanceLifetimeGeneration:1,materialHandle:0,flags:GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry|GPU_INSTANCE_FLAGS.CastsShadow|GPU_INSTANCE_FLAGS.DoubleSided,
    debugId:i+1,boundsSphere:[0,0,0,1],boundsMin:[-.5,-.5,0],boundsMax:[.5,.5,0],currentObjectToWorld:m,previousObjectToWorld:m}),i*GPU_INSTANCE_RECORD_STRIDE);
  }
  const source={sourceSnapshot:make("true dynamic receiver instances",bytes.byteLength,storage,bytes),count:2,
    records:make("true affine instances",2*128,storage),bounds:make("true bounds",2*32,storage)};
  const lineage=make("true lifetimes",32,storage,Uint32Array.of(1,1,0,1,2,1,0,1));
  const pipe=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:geometryQueryTransformsWgsl()}),entryPoint:"main"}});
  const group=device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[source.sourceSnapshot,lineage,source.records,source.bounds].map((buffer,binding)=>({binding,resource:{buffer}}))});
  const transform=GPUCommandContext.create(graphics,"Renderer/visibility-frame");const p=transform.gpu_encoder.beginComputePass();p.setPipeline(pipe);p.setBindGroup(0,group);p.dispatchWorkgroups(1);p.end();transform.finish();await transform.gpuDone;
  query=await GiSceneQuery.create(device,source,[lease],4*1024*1024,undefined,undefined,true,true);
  const optics=new Uint32Array(12);optics[8]=0xffffffff;optics[10]=0xff000000; // actual fixture white Lambertian, zero emission/F0
  query.setShadowResources({optics:make("actual fixture material optics",48,storage,optics)});
  const primaryData=Float32Array.of(-.25,-.25,.25,0,0,0,-1,1,.25,-.25,.25,0,0,0,-1,1);
  const primary=make("actual dynamic bounce primary rays",64,storage,primaryData),sorted=make("primary identities",16,storage,Uint32Array.of(0,1));
  const counts=make("actual primary count",16,storage,Uint32Array.of(2)),hits=make("actual production dynamic hits",64,storage);
  const mask=make("receiver ordinal dynamic control",16,storage,Uint32Array.of(1)); // only actual receiver is dynamic
  const sun=make("black sun world input",48,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Float32Array.of(0,1,0,0,0,0,0,0,0,0,.25,0));
  const primaryGroup=device.createBindGroupLayout({entries:Array.from({length:6},(_,binding)=>({binding,visibility:GPUShaderStage.COMPUTE,buffer:{type:binding===5?"uniform":binding===3?"storage":"read-only-storage"}}))});
  const primaryLayout=device.createPipelineLayout({bindGroupLayouts:[primaryGroup,giDynamicLocalQueryLayout(device)]});
  const primaryPipe=await device.createComputePipelineAsync({layout:primaryLayout,compute:{module:device.createShaderModule({code:giSurfaceCacheSplitCwbvh8TraceWgsl()}),entryPoint:"gi_sc_split_cwbvh8_trace"}});
  const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
  const g0=device.createBindGroup({layout:primaryPipe.getBindGroupLayout(0),entries:[primary,sorted,counts,hits,mask,sun].map((buffer,binding)=>({binding,resource:{buffer}}))});
  const g1=query.encodeInlineShadowGroup(cmd,primaryPipe.getBindGroupLayout(1));assert.ok(g1);
  const cp=cmd.gpu_encoder.beginComputePass();cp.setPipeline(primaryPipe);cp.setBindGroup(0,g0);cp.setBindGroup(1,g1);cp.dispatchWorkgroups(1);cp.end();cmd.finish();await cmd.gpuDone;
  const rawHit=await read(hits),hitWords=new Uint32Array(rawHit),hitFloat=new Float32Array(rawHit);
  assert.deepEqual([hitWords[0]&3,hitWords[8]&3],[2,2],"actual closest dynamic receiver route");
  assert.ok([hitFloat[2],hitFloat[10]].every(t=>Math.abs(t-.25)<2e-4),"true receiver geometry");
  const scene=new Scene(),light=new PointLight();
  light.position.set(0,-.25,1);light.color.setRGB(1,1,1);light.intensity=1;light.radius=.08;light.distance=4;light.casts_shadow=true;light.updateMatrices();light.notifyChanged();scene.add(light);
  grid=new GiLightGrid(device);grid.sync({source:scene.lights,publicationRevision:1},[0,0,0]);assert.equal(grid.resources.hasShadowedSources,true);
  local=await GiDynamicLocalShadow.create(device,2,query);
  const indirect=make("two actual primary lanes",16,GPUBufferUsage.INDIRECT|GPUBufferUsage.COPY_DST,Uint32Array.of(1,1,1));
  const lc=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
  const plan=local.prepare(lc,{domain:"world",query,primary,hits,counts,lightGrid:grid.resources,dispatch:indirect,dispatchOffset:0,capacity:2});
  assert.ok(plan,"actual source and geometry ready");
  const pass=lc.gpu_encoder.beginComputePass();plan.encode(pass);pass.end();lc.finish();await lc.gpuDone;
  const data=local.diagnosticResources, args=new Uint32Array(await read(data.args));
  assert.equal(args[3],2,"one actual positive source per dynamic receiver");
  const requests=await read(data.requests),ru=new Uint32Array(requests),rf=new Float32Array(requests),result=new Float32Array(await read(data.results));
  const rows=[];
  for(let i=0;i<2;i++){
   const o=i*16,dst=ru[o+11],ro=[...rf.slice(o,o+3)],dir=[...rf.slice(o+4,o+7)],t=rf[o+7],weighted=[...rf.slice(o+8,o+11)],vis=[...rf.slice(o+12,o+16)];
   const endpoint=ro.map((v,k)=>v+dir[k]*t),physical=[dst===0?-.25:.25,-.25,0];
   const delta=endpoint.map((v,k)=>v-physical[k]),distance=Math.hypot(...delta),wi=delta.map(v=>v/distance),centerDistance=Math.hypot(.25,1);
   assert.ok(Math.abs(Math.hypot(endpoint[0],endpoint[1]+.25,endpoint[2]-1)-.08)<2e-4,"actual sampled finite emitter point, not center");
   const omega=2*Math.PI*(1-Math.sqrt(1-(.08/centerDistance)**2));
   const window=(1-(((centerDistance-.08)/4)**4))**2;
   const expected=omega/(Math.PI*.08*.08)*window*wi[2];
   assert.ok(weighted.every(v=>Math.abs(v-expected)<2e-4),JSON.stringify({weighted,expected}));
   assert.ok(vis[3]>=0,"actual current segment qualified");
   assert.ok(dst===0?vis.slice(0,3).every(v=>v<1e-5):vis.slice(0,3).every(v=>v>.99999),"real blocker vs clear");
   assert.equal(result[dst*4+3],1,"actual same-index consumer incident qualified");
   assert.ok(result.subarray(dst*4,dst*4+3).every(v=>Math.abs(v-(dst===0?0:expected))<2e-4));
   rows.push({dst,endpoint,weighted,expected,vis,result:[...result.subarray(dst*4,dst*4+4)]});
  }
  // Move only the coarse index. Neither the emitter nor either true hit
  // moves. With one source its stratum, RNG and physical endpoint are fixed.
  const beforeShift = grid.rebuilds;
  const shifted = grid.sync({source:scene.lights,publicationRevision:1}, [1024,0,0]);
  assert.equal(grid.rebuilds, beforeShift + 1);
  assert.equal(shifted.changed, false, "moving only the index must preserve light identity");
  assert.equal(grid.resources.lightCount, 1);
  const outside = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
  const outsidePlan = local.prepare(outside, {
    domain:"world", query, primary, hits, counts, lightGrid:grid.resources,
    dispatch:indirect, dispatchOffset:0, capacity:2
  });
  assert.ok(outsidePlan);
  const outsidePass = outside.gpu_encoder.beginComputePass();
  outsidePlan.encode(outsidePass);
  outsidePass.end();
  outside.finish();
  await outside.gpuDone;
  const outsideArgs = new Uint32Array(await read(data.args));
  const outsideResult = new Float32Array(await read(data.results));
  assert.equal(outsideArgs[3], 2, "out-of-grid finite source lost support");
  assert.deepEqual(outsideResult, result, "receiver-indexed blocked/clear incident changed with index origin");
  return {passed:true,actualDynamicHits:2,actualCompactRequests:args[3],rows,sharedCurrentQuery:true,
    outsideRequests:outsideArgs[3], outsideResult:[...outsideResult]};
 }finally{await device.queue.onSubmittedWorkDone();await local?.retire();await query?.retire();lease?.release();grid?.destroy();for(const b of owned)b.destroy();products.destroy();}
}

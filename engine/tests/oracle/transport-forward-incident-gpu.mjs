import assert from "node:assert/strict";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_STRIDE, packGpuInstanceRecord } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { createDefaultWebGeometryCookerModule, encodeWebCanonicalGeometryV1, encodeWebGeometryCookRecipeV1,
  WEB_GEOMETRY_ATTRIBUTE_POSITION, WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS, WEB_GEOMETRY_MESHLET_OPAQUE,WEB_GEOMETRY_MESHLET_CASTS_SHADOW } from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import { geometryQueryTransformsWgsl } from "../../.test-dist/shaders/geometry_query_instances.js";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";
import { GI_SCENE_HIT_BYTES,GI_SCENE_RAY_BYTES } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import { GiSceneMaterials } from "../../.test-dist/render/gi/GiSceneMaterials.js";
import { giResolveHitMaterialBindings } from "../../.test-dist/render/gi/GiHitMaterial.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import { encodeFloat16 } from "../../.test-dist/core/Float16.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { ForwardIncident } from "../../.test-dist/render/gi/ForwardIncident.js";
import { giForwardRecordBase,GI_FORWARD_HEADER_WORDS,GI_FORWARD_RECORD_WORDS } from "../../.test-dist/shaders/gi/gi_forward_incident.js";

/** Actual cooked world query + actual ForwardIncident compute, analytic
 * constant sky Lambert response and known unsupported world-hit negative.
 * A diagnostic receiver producer creates the precise source contract here;
 * this does NOT establish native raster capture correctness. */
export async function runTransportForwardIncidentGpu(device){
 const graphics=new GraphicsContext(device),products=new GeometryProductMultiRuntimeV1(device,{metadataBytes:4*1024*1024,residency:{configuredCapacityBytes:16*1024*1024}});
 const owner=new ForwardIncident(graphics),buffers=[],rw=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
 let lease,query,materials,exactMaterials,rrQuery,rrMaterials,controlMaterials,environment;
 const make=(name,size,usage=rw,data)=>{const b=device.createBuffer({label:name,size,usage});buffers.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
 try{
   const pts=[[-1,-1000,-1000],[-1,1000,-1000],[-1,0,1000]];
   const verts=new Float32Array(3*WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);
   pts.forEach((p,i)=>verts.set(p,i*WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS));
   const canonical=encodeWebCanonicalGeometryV1([{materialId:0,vertices:verts,indices:Uint32Array.of(0,1,2),generateNormals:true,
      meshletFlags:WEB_GEOMETRY_MESHLET_OPAQUE|WEB_GEOMETRY_MESHLET_CASTS_SHADOW,attributeMask:WEB_GEOMETRY_ATTRIBUTE_POSITION}]);
   const cooker=await createDefaultWebGeometryCookerModule();
   const cooked=await cookWasmGeometryProductRevisionV1(cooker,canonical,encodeWebGeometryCookRecipeV1(),{
      producerId:"transport-forward-incident",producerVersion:"1",revision:1,sourceIdentityKind:"content-sha256",sourceIdentityHash:new Uint8Array(32).fill(0x63),maxDecodedProductBytes:8*1024*1024});
   const loaded=await products.load({descriptor:cooked.product,readPage:cooked.readPage.bind(cooked),release:cooked.release.bind(cooked)});
   lease=loaded.residency.retainQueryGeometry(undefined,4*1024*1024);
   const flags=GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry|GPU_INSTANCE_FLAGS.DoubleSided|GPU_INSTANCE_FLAGS.CastsShadow;
   const matrix=Float32Array.of(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1);
   const instance=packGpuInstanceRecord({geometryRecordIndex:lease.assetReferenceBegin,geometryGeneration:lease.productGeneration,productTableSlot:lease.productTableSlot,
     instanceLifetimeGeneration:1,materialHandle:0,flags,debugId:1,boundsSphere:[-1,0,0,1415],boundsMin:[-1,-1000,-1000],boundsMax:[-1,1000,1000],currentObjectToWorld:matrix,previousObjectToWorld:matrix});
   // Actual current transparent moving geometry, far from the positive
   // world/point fixture. A slanted AABB crosses a clear outward ray.
   const c=Math.SQRT1_2,s=Math.SQRT1_2;
   const shifted=Float32Array.of(c,s,0,0,-s,c,0,0,0,0,1,0,c,5000+s,0,1);
   const transparentFlags=(flags&~GPU_INSTANCE_FLAGS.CastsShadow)|GPU_INSTANCE_FLAGS.Transparent;
   const secondInstance=packGpuInstanceRecord({geometryRecordIndex:lease.assetReferenceBegin,geometryGeneration:lease.productGeneration,productTableSlot:lease.productTableSlot,
     instanceLifetimeGeneration:1,materialHandle:0,flags:transparentFlags,dynamicRevision:1,debugId:2,boundsSphere:[-1,0,0,1415],boundsMin:[-1,-1000,-1000],boundsMax:[-1,1000,1000],currentObjectToWorld:shifted,previousObjectToWorld:shifted});
   const instances=new Uint8Array(2*GPU_INSTANCE_RECORD_STRIDE);instances.set(instance);instances.set(secondInstance,GPU_INSTANCE_RECORD_STRIDE);
   const source={sourceSnapshot:make("actual static and current transparent source",instances.byteLength,rw,instances),count:2,records:make("transforms",256),bounds:make("bounds",64),
     geometryKeys:Uint32Array.of(lease.productTableSlot,lease.productGeneration,lease.assetReferenceBegin,lease.productTableSlot,lease.productGeneration,lease.assetReferenceBegin),instanceFlags:Uint32Array.of(flags,transparentFlags),physicalSlots:Uint32Array.of(0,1)};
   const lineage=make("lineage",32,rw,Uint32Array.of(1,1,0,1,2,1,0,1));
   const transforms=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:geometryQueryTransformsWgsl()}),entryPoint:"main"}});
   const tg=device.createBindGroup({layout:transforms.getBindGroupLayout(0),entries:[source.sourceSnapshot,lineage,source.records,source.bounds].map((buffer,binding)=>({binding,resource:{buffer}}))});
   query=await GiSceneQuery.create(device,source,[lease],8*1024*1024,undefined,undefined,true,true,undefined,"forward incident exact",true);
   const optics=new Uint32Array(12);optics[8]=0xffffffff;optics[10]=0xff000000;
   query.setShadowResources({optics:make("actual source shadow material optics",48,rw,optics)});
   const sourceMaterial=new StandardMaterial();sourceMaterial.metallic_factor=1;sourceMaterial.roughness_factor=.2;
   const graph=compileCanonicalMaterial(sourceMaterial).appearance;
   const materialSource={graph,bindingSet:{id:1,generation:1,bankDescriptors:[],textureBanks:[]},textureRoutingRefs:new Map(),textureMipRanges:new Map(),texturePublications:new Map(),obtainSampler:()=>{throw Error("analytic fixture no sampler");},group:1};
   const bound=giResolveHitMaterialBindings(materialSource,false),fullBound=giResolveHitMaterialBindings(materialSource,false,true);
   assert.equal(bound.ok,true);assert.equal(fullBound.ok,true);
   materials=await GiSceneMaterials.create(device,{publication:{materialSlotCount:1},valid:true,release(){},releaseAfter:()=>Promise.resolve()},
     [{slot:0,bindingSet:1,material:bound.material,materialConstants:Float32Array.from([...bound.material.program.constants,0,0]),coverage:null,coverageConstants:null,emissionBound:0}],2,4*1024*1024);
   const route=r=>[{slot:0,bindingSet:1,material:r.material,materialConstants:Float32Array.from([...r.material.program.constants,0,0]),coverage:null,coverageConstants:null,emissionBound:0}];
   exactMaterials=await GiSceneMaterials.create(device,{publication:{materialSlotCount:1},valid:true,release(){},releaseAfter:()=>Promise.resolve()},
     route(bound),2,4*1024*1024,undefined,false,route(fullBound));
   assert.equal(exactMaterials.secondaryExact,true,exactMaterials.secondaryUnavailableReason??"actual exact Native profile unavailable");
   // One real query verifies default static-cache refusal, current optical
   // clear outward from a slanted moving transparent AABB, and true reverse hit.
   await query.ensureStandaloneTrace();
   const testRays=new ArrayBuffer(3*GI_SCENE_RAY_BYTES),trf=new Float32Array(testRays),tru=new Uint32Array(testRays);
   for(let i=0;i<3;i++){const at=i*GI_SCENE_RAY_BYTES/4,sign=i===2?-1:1;
     trf.set([c*.01,5000+s*.01,0,.0005,sign*c,sign*s,0,.1],at);tru[at+8]=4;tru[at+9]=i===0?1:9;trf[at+10]=.01;}
   const opticsRays=make("actual dynamic transparent control rays",testRays.byteLength,rw,new Uint8Array(testRays));
   const opticsHits=make("actual dynamic transparent control hits",3*GI_SCENE_HIT_BYTES);
   const opticsRead=make("actual dynamic transparent receipt",3*GI_SCENE_HIT_BYTES,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
   const tc=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
   const tp=tc.gpu_encoder.beginComputePass();tp.setPipeline(transforms);tp.setBindGroup(0,tg);tp.dispatchWorkgroups(1);tp.end();
   query.encode(tc,opticsRays,opticsHits,3);tc.copyBufferToBuffer(opticsHits,0,opticsRead,0,opticsHits.size);tc.finish();await tc.gpuDone;
   await opticsRead.mapAsync(GPUMapMode.READ);const opticalWords=new Uint32Array(opticsRead.getMappedRange().slice(0));opticsRead.unmap();
   const strideHit=GI_SCENE_HIT_BYTES/4;assert.deepEqual([opticalWords[0],opticalWords[strideHit],opticalWords[2*strideHit]],[2,0,1],"actual current optical geometry vs static default");
   assert.ok((opticalWords[2*strideHit+3]&GPU_INSTANCE_FLAGS.Transparent)!==0,"actual reverse transparent physical hit remains identifiable");
   environment=device.createTexture({label:"true uniform sky",size:[1,1],format:"rgba16float",usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});
   device.queue.writeTexture({texture:environment},Uint16Array.from([2,1,0.5,1],encodeFloat16),{bytesPerRow:8},[1,1]);
   // All actual receiver records fit; material owner capacity2 deliberately
   // exercises wave2 of 3 actual entries (no fixed-prefix false success).
   const w=3,h=1,n=3,base=giForwardRecordBase(w,h),rawSize=(base+n*GI_FORWARD_RECORD_WORDS)*4;
   const words=new Uint32Array(rawSize/4),f=new Float32Array(words.buffer);
   const frameIndex=17;
   words.set([n,0,w,h,n,2,frameIndex,0,1,1]);
   for(let i=0;i<n;i++){
     words.set([i+1,1,0,0],GI_FORWARD_HEADER_WORDS+4*i);
     const p=base+i*GI_FORWARD_RECORD_WORDS;
     words.set([0xffffffff,i,0,0x3f000000],p);
     f.set([0,0,0,0.5],p+4);
     const x=i===1?-1:1;
     f.set([x,0,0,0.01],p+8);
     f.set([x,0,0,0.5],p+12);
     f.set([x,0,0,0],p+16);words[p+19]=i===2?2:1;
     f.set(i===2?[0,0,0,0]:[0.25,0.5,0.75,0],p+20);
     f.set([0,0,0,0],p+24);
     f.set([1,1,1,1],p+28);
     f.set([0.1,0.2,0.3,2],p+32);
   }
   const staging=make("receiver terms readback",256*18,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
   // Actual async pipelines are prepared through owner, no artificial ready
   // mutation. Each attempt uses a complete real command.
   let result=null,receipt=false;
   for(let attempt=0;attempt<90;attempt++){
     const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
     try{
       const frame=owner.beginFrame(cmd,w,h,frameIndex,n,true);
       if(!frame){cmd.abort();if(owner.failure)throw owner.failure;await new Promise(r=>setTimeout(r,40));continue;}
       assert.equal(frame.capacity,n);
       const pass=cmd.gpu_encoder.beginComputePass();pass.setPipeline(transforms);pass.setBindGroup(0,tg);pass.dispatchWorkgroups(1);pass.end();
       const upload=cmd.allocateStagingSlice(words);cmd.copyBufferToBuffer(upload.buffer,upload.offset,frame.arena,0,rawSize);
       const active={command:cmd,ready:true,epochsConsistent:true,query,fullMaterials:{materials,acquireVtQueryFeedback:()=>undefined}};
       // Actual exact query/material backend with controlled true environment;
       // no opaque probe or cache can answer these receiver samples.
       const gi={input:{physical:null,authoredEnvironment:environment.createView(),lights:{hasPublishedAuthoredRectSources:false,hasAuthoredSourceRadiometry:false}},owner:{reflectionWorldFallback:null}};
       const encoded=owner.encode(cmd,frame,{worldQuery:active,gi,lights:gi.input.lights,indirectEnabled:true,referenceCamera:[0,0,0]});
       if(encoded.incidentEncoded){
         const proof=owner.qualify(cmd,frame);
         const tex=frame.resultsTexture;const stride=Math.ceil(tex.width*16/256)*256;
         cmd.gpu_encoder.copyTextureToBuffer({texture:tex},{buffer:staging,bytesPerRow:stride,rowsPerImage:tex.height},[tex.width,tex.height,1]);
         cmd.finish();await cmd.gpuDone;receipt=await proof;await staging.mapAsync(GPUMapMode.READ);
         const values=new Float32Array(staging.getMappedRange().slice(0));staging.unmap();
         result=[];for(let j=0;j<18;j++){const x=j%tex.width,y=Math.floor(j/tex.width),offset=y*(stride/4)+x*4;result.push(Array.from(values.slice(offset,offset+4)));}
         break;
       }
       cmd.finish();await cmd.gpuDone;if(owner.failure)throw owner.failure;await new Promise(r=>setTimeout(r,40));
     }finally{if(!cmd.closed)cmd.abort();}
   }
   assert.ok(result,"actual incident production did not prepare");
   assert.equal(result[0][3],2,"actual sky direction qualified");
   const expected=[0.5,0.5,0.375];expected.forEach((v,i)=>assert.ok(Math.abs(result[0][i]-v)<2e-4,"constant sky analytic Lambert"));
   assert.equal(result[6][3],0,"actual standard world hit remains unsupported, not false sky");
   assert.equal(result[12][3],2,"wave 2 zero scattering receiver was not truncated");
   assert.equal(result[4][3],2);assert.equal(result[10][3],2);assert.equal(result[16][3],2);
   assert.equal(result[5][0],0.5);assert.equal(receipt,false,"actual unresolved hit prevents startup qualification");
   // Same physical source, now with actual unquantized ordinary metallic
   // closure and compact secondary sampled direction. No diffuse mean.
   const exactWords=new Uint32Array(giForwardRecordBase(1,1)+GI_FORWARD_RECORD_WORDS),ef=new Float32Array(exactWords.buffer);
   exactWords.set([1,0,1,1,1,2,frameIndex,0,1,1]);exactWords.set([1,1,0,0],GI_FORWARD_HEADER_WORDS);
   const ep=giForwardRecordBase(1,1);exactWords.set([0xffffffff,1,0,0x3f000000],ep);
   ef.set([0,0,0,.5],ep+4);ef.set([-1,0,0,.01],ep+8);ef.set([-1,0,0,.5],ep+12);ef.set([-1,0,0,0],ep+16);exactWords[ep+19]=1;
   ef.set([.25,.5,.75,0],ep+20);ef.set([0,0,0,0],ep+24);ef.set([1,1,1,1],ep+28);ef.set([.1,.2,.3,2],ep+32);
   const pathRead=make("actual compact ordinary secondary path",256,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
   let secondaryResult=null,secondaryRaw=null;
   for(let attempt=0;attempt<90;attempt++){
     const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
     try{
       const frame=owner.beginFrame(cmd,1,1,frameIndex,1,true,true,true);
       if(!frame){cmd.abort();await new Promise(r=>setTimeout(r,40));continue;}
       const upload=cmd.allocateStagingSlice(exactWords);cmd.copyBufferToBuffer(upload.buffer,upload.offset,frame.arena,0,exactWords.byteLength);
       const active={command:cmd,ready:true,epochsConsistent:true,query,inlineQuery:query,fullMaterials:{materials:exactMaterials,acquireVtQueryFeedback:()=>undefined}};
       const lights={hasPublishedAuthoredRectSources:false,hasAuthoredSourceRadiometry:false};
       const gi={input:{physical:null,authoredEnvironment:environment.createView(),lights},owner:{reflectionWorldFallback:null}};
       owner.encode(cmd,frame,{worldQuery:active,gi,lights,indirectEnabled:true,visibilityEnabled:true,referenceCamera:[0,0,0],diagnosticSecondary:(ctx,actual)=>{
         ctx.copyBufferToBuffer(actual.paths,0,pathRead,0,64);ctx.copyBufferToBuffer(actual.primaryRays,0,pathRead,64,48);
         ctx.copyBufferToBuffer(actual.secondaryRays,0,pathRead,112,48);ctx.copyBufferToBuffer(actual.secondaryArgs,0,pathRead,160,32);
       }});
       const proof=owner.qualify(cmd,frame);const tex=frame.resultsTexture;const stride=Math.ceil(tex.width*16/256)*256;
       cmd.gpu_encoder.copyTextureToBuffer({texture:tex},{buffer:staging,bytesPerRow:stride,rowsPerImage:tex.height},[tex.width,tex.height,1]);
       cmd.finish();await cmd.gpuDone;const qualified=await proof;
       if(qualified){
         await staging.mapAsync(GPUMapMode.READ);const values=new Float32Array(staging.getMappedRange().slice(0));staging.unmap();
         secondaryResult=[];for(let j=0;j<6;j++){const off=Math.floor(j/tex.width)*(stride/4)+(j%tex.width)*4;secondaryResult.push(Array.from(values.slice(off,off+4)));}
         await pathRead.mapAsync(GPUMapMode.READ);secondaryRaw=pathRead.getMappedRange().slice(0);pathRead.unmap();break;
       }
       if(owner.failure)throw owner.failure;await new Promise(r=>setTimeout(r,40));
     }finally{if(!cmd.closed)cmd.abort();}
   }
   assert.ok(secondaryResult&&secondaryRaw,"ordinary actual glossy world hit must complete through true secondary ray");
   const su=new Uint32Array(secondaryRaw),sf=new Float32Array(secondaryRaw);assert.equal(su[43],1,"one actual compact secondary query");
   const v=[-sf[20],-sf[21],-sf[22]],l=[sf[32],sf[33],sf[34]];
   assert.ok(v[0]>0&&l[0]>0,"actual world reflected directions on correct physical hemisphere");
   const hv=v.map((x,i)=>x+l[i]),hn=Math.hypot(...hv),half=hv.map(x=>x/hn),vh=v.reduce((sum,x,i)=>sum+x*half[i],0);
   const rough=.2,alpha=rough*rough,a2=alpha*alpha,nv=v[0],nl=l[0];
   const vis=.5/(nl*Math.sqrt(nv*nv*(1-a2)+a2)+nv*Math.sqrt(nl*nl*(1-a2)+a2));
   const msE=Math.max(.28,Math.min(1,1-rough*rough*(.39976+.24150*nv+.09411*rough+1.26988*nv*rough-.82848*nv*nv-.46991*rough*rough)));
   const expectedWeight=4*vh*vis*nl/half[0]/msE;
   assert.ok(expectedWeight>0&&Math.abs(sf[8]-expectedWeight)<.003*Math.max(1,expectedWeight),"actual unquantized GGX sample/PDF response");
   [0.5,0.5,.375].forEach((x,i)=>assert.ok(Math.abs(secondaryResult[0][i]-x*sf[8+i])<3e-4*Math.max(1,x*sf[8+i]),"actual secondary sky then exact forward receiver once"));
   // Independent direct-only actual source: one receiver's selected true
   // endpoint crosses the cooked cast-shadow plane, the other reaches the
   // same point without a blocker. No GI frame or full-material dependency.
   const scene=new Scene(),point=new PointLight();
   point.position.set(-2,0,0);point.color.setRGB(1,1,1);point.intensity=2;
   point.radius=0;point.distance=0;point.casts_shadow=true;point.updateMatrices();point.notifyChanged();scene.add(point);
   const directLights={source:scene.lights,publicationRevision:1,hasShadowedLocalSources:true};
   const directWords=new Uint32Array((giForwardRecordBase(2,1)+2*GI_FORWARD_RECORD_WORDS)),directFloats=new Float32Array(directWords.buffer);
   directWords.set([2,0,2,1,2,2,frameIndex+1,0,0,1]);
   for(let i=0;i<2;i++){
     directWords.set([i+1,1,0,0],GI_FORWARD_HEADER_WORDS+4*i);
     const p=giForwardRecordBase(2,1)+i*GI_FORWARD_RECORD_WORDS;const x=i===0?-1:1;
     directWords.set([0xffffffff,i,0,0x3f000000],p);
     directFloats.set([i===0?0:-3,0,0,0.5],p+4);
     directFloats.set([x,0,0,0.01],p+8);directFloats.set([x,0,0,0.5],p+12);
     directFloats.set([x,0,0,0],p+16);directWords[p+19]=257;
     directFloats.set([0.25,0.5,0.75,0],p+20);directFloats.set([0,0,0,0],p+24);
     directFloats.set([1,1,1,1],p+28);directFloats.set([0.1,0.2,0.3,1],p+32);
   }
   let directResult=null;
   for(let attempt=0;attempt<90;attempt++){
     const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
     try{
       const frame=owner.beginFrame(cmd,2,1,frameIndex+1,2,true,false,true);
       if(!frame){cmd.abort();await new Promise(r=>setTimeout(r,40));continue;}
       const upload=cmd.allocateStagingSlice(directWords);cmd.copyBufferToBuffer(upload.buffer,upload.offset,frame.arena,0,directWords.byteLength);
       const active={command:cmd,ready:true,epochsConsistent:true,query,inlineQuery:query,fullMaterials:null};
       const encoded=owner.encode(cmd,frame,{worldQuery:active,gi:null,lights:directLights,indirectEnabled:false,visibilityEnabled:true,referenceCamera:[0,0,0]});
       assert.equal(encoded.published,true);
       const proof=owner.qualify(cmd,frame);const tex=frame.resultsTexture;const stride=Math.ceil(tex.width*16/256)*256;
       cmd.gpu_encoder.copyTextureToBuffer({texture:tex},{buffer:staging,bytesPerRow:stride,rowsPerImage:tex.height},[tex.width,tex.height,1]);
       cmd.finish();await cmd.gpuDone;const qualified=await proof;
       if(qualified){
         await staging.mapAsync(GPUMapMode.READ);const values=new Float32Array(staging.getMappedRange().slice(0));staging.unmap();
         directResult=[];for(let j=0;j<12;j++){const off=Math.floor(j/tex.width)*(stride/4)+(j%tex.width)*4;directResult.push(Array.from(values.slice(off,off+4)));}
         break;
       }
       if(owner.failure)throw owner.failure;await new Promise(r=>setTimeout(r,40));
     }finally{if(!cmd.closed)cmd.abort();}
   }
   assert.ok(directResult,"actual direct-only source continuation did not qualify");
   assert.deepEqual(directResult[0],[0,0,0,2]);assert.deepEqual(directResult[6],[0,0,0,2]);
   [0.1,0.2,0.3].forEach((v,i)=>assert.ok(Math.abs(directResult[4][i]-v)<2e-5,"cooked shadow plane keeps known direct"));
   [0.1,0.2,0.3].forEach((v,i)=>assert.ok(Math.abs(directResult[10][i]-v-2*[0.25,0.5,0.75][i]/Math.PI)<2e-4,"actual clear point BRDF and inverse probability"));
   assert.equal(directResult[4][3],2);assert.equal(directResult[10][3],2);
   // Fixed actual two-wall closed transport, no forced random winners.
   // Metallic source emission is accrued at each measured hit. At least
   // one ordinary roulette termination must publish the accumulated energy
   // instead of returning black at a hard bounce cutoff.
   const rn=16,rrMaterial=new StandardMaterial();rrMaterial.metallic_factor=1;rrMaterial.roughness_factor=.1;
   rrMaterial.diffuse_color.setRGB(.5,.5,.5);rrMaterial.emissive_factor.setRGB(.1,.2,.3);
   const rrSource={...materialSource,graph:compileCanonicalMaterial(rrMaterial).appearance};
   const rb=giResolveHitMaterialBindings(rrSource,false),re=giResolveHitMaterialBindings(rrSource,false,true);
   assert.equal(rb.ok,true);assert.equal(re.ok,true);
   rrMaterials=await GiSceneMaterials.create(device,{publication:{materialSlotCount:1},valid:true,release(){},releaseAfter:()=>Promise.resolve()},route(rb),rn,4*1024*1024,undefined,false,route(re));
   assert.equal(rrMaterials.secondaryExact,true);
   const rightMatrix=Float32Array.of(1,0,0,0,0,1,0,0,0,0,1,0,2,0,0,1);
   const right=packGpuInstanceRecord({geometryRecordIndex:lease.assetReferenceBegin,geometryGeneration:lease.productGeneration,productTableSlot:lease.productTableSlot,
     instanceLifetimeGeneration:1,materialHandle:0,flags,debugId:2,boundsSphere:[-1,0,0,1415],boundsMin:[-1,-1000,-1000],boundsMax:[-1,1000,1000],currentObjectToWorld:rightMatrix,previousObjectToWorld:rightMatrix});
   const rrInstances=new Uint8Array(2*GPU_INSTANCE_RECORD_STRIDE);rrInstances.set(instance);rrInstances.set(right,GPU_INSTANCE_RECORD_STRIDE);
   const rrGeometry={sourceSnapshot:make("actual closed roulette walls",rrInstances.byteLength,rw,rrInstances),count:2,records:make("roulette transforms",256),bounds:make("roulette bounds",64),
     geometryKeys:source.geometryKeys,instanceFlags:Uint32Array.of(flags,flags),physicalSlots:Uint32Array.of(0,1)};
   const rrTransforms=device.createBindGroup({layout:transforms.getBindGroupLayout(0),entries:[rrGeometry.sourceSnapshot,lineage,rrGeometry.records,rrGeometry.bounds].map((buffer,binding)=>({binding,resource:{buffer}}))});
   rrQuery=await GiSceneQuery.create(device,rrGeometry,[lease],8*1024*1024,undefined,undefined,true,true,undefined,"forward actual closed roulette",true);
   await rrQuery.ensureStandaloneTrace();
   const rc0=GPUCommandContext.create(graphics,"Renderer/visibility-frame");const rt=rc0.gpu_encoder.beginComputePass();rt.setPipeline(transforms);rt.setBindGroup(0,rrTransforms);rt.dispatchWorkgroups(1);rt.end();rc0.finish();await rc0.gpuDone;
   const rrBase=giForwardRecordBase(rn,1),rrWords=new Uint32Array(rrBase+rn*GI_FORWARD_RECORD_WORDS),rrf=new Float32Array(rrWords.buffer);
   const rrFrame=29;rrWords.set([rn,0,rn,1,rn,2,rrFrame,0,1,1]);
   for(let i=0;i<rn;i++){
     rrWords.set([i+1,1,0,0],GI_FORWARD_HEADER_WORDS+4*i);const p=rrBase+i*GI_FORWARD_RECORD_WORDS;
     rrWords.set([0xffffffff,i+11,0,0x3f000000],p);rrf.set([0,0,0,.5],p+4);
     rrf.set([-1,0,0,.01],p+8);rrf.set([-1,0,0,.5],p+12);rrf.set([-1,0,0,0],p+16);rrWords[p+19]=1;
     rrf.set([.25,.5,.75,0],p+20);rrf.set([0,0,0,0],p+24);rrf.set([1,1,1,1],p+28);rrf.set([0,0,0,2],p+32);
   }
   const rrRaw=make("actual closed roulette path receipt",rn*64,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
   let rrResult=null,rrState=null,rrQualified=false;
   for(let attempt=0;attempt<90;attempt++){
     const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
     try{
       const frame=owner.beginFrame(cmd,rn,1,rrFrame,rn,true,true,true);
       if(!frame){cmd.abort();await new Promise(r=>setTimeout(r,40));continue;}
       const upload=cmd.allocateStagingSlice(rrWords);cmd.copyBufferToBuffer(upload.buffer,upload.offset,frame.arena,0,rrWords.byteLength);
       const active={command:cmd,ready:true,epochsConsistent:true,query:rrQuery,inlineQuery:rrQuery,fullMaterials:{materials:rrMaterials,acquireVtQueryFeedback:()=>undefined}};
       const lights={hasPublishedAuthoredRectSources:false,hasAuthoredSourceRadiometry:false};
       const gi={input:{physical:null,authoredEnvironment:environment.createView(),lights},owner:{reflectionWorldFallback:null}};
       let actualSeed=false;const actualRows=new Set();owner.encode(cmd,frame,{worldQuery:active,gi,lights,indirectEnabled:true,visibilityEnabled:true,referenceCamera:[0,0,0],diagnosticSecondary:()=>{actualSeed=true;},diagnosticCompleted:(ctx,actual)=>{
         assert.equal(actual.pathBytes,64,"ordinary actual path ABI");
         const count=Math.min(actual.recordCount,rn-actual.recordStart);if(count<=0)return;
         for(let j=0;j<count;j++){assert.ok(!actualRows.has(actual.recordStart+j),"actual unique receiver row");actualRows.add(actual.recordStart+j);}
         ctx.copyBufferToBuffer(actual.paths,actual.pathOffset,rrRaw,actual.recordStart*actual.pathBytes,count*actual.pathBytes);
       }});
       const proof=owner.qualify(cmd,frame);const tex=frame.resultsTexture,stride=Math.ceil(tex.width*16/256)*256;
       cmd.gpu_encoder.copyTextureToBuffer({texture:tex},{buffer:staging,bytesPerRow:stride,rowsPerImage:tex.height},[tex.width,tex.height,1]);
       if(actualSeed)assert.equal(actualRows.size,rn,"actual complete split receiver receipt");cmd.finish();await cmd.gpuDone;const qualified=await proof;
       if(actualSeed){ // Exactly one actual sampled control after readiness; never repeat a stochastic failure.
         rrQualified=qualified;await rrRaw.mapAsync(GPUMapMode.READ);rrState=rrRaw.getMappedRange().slice(0);rrRaw.unmap();
         await staging.mapAsync(GPUMapMode.READ);const values=new Float32Array(staging.getMappedRange().slice(0));staging.unmap();
         rrResult=[];for(let j=0;j<rn;j++){const k=j*6,off=Math.floor(k/tex.width)*(stride/4)+(k%tex.width)*4;rrResult.push(Array.from(values.slice(off,off+4)));}break;
       }
       if(owner.failure)throw owner.failure;await new Promise(r=>setTimeout(r,40));
     }finally{if(!cmd.closed)cmd.abort();}
   }
   assert.ok(rrResult&&rrState,"actual closed roulette fixture not prepared");
   const rru=new Uint32Array(rrState),rrv=new Float32Array(rrState),roulette=[];
   const hash=x=>{let v=x>>>0;v=Math.imul(v^(v>>>16),0x7feb352d)>>>0;v=Math.imul(v^(v>>>15),0x846ca68b)>>>0;return (v^(v>>>16))>>>0;};
   let pending=0;
   for(let i=0;i<rn;i++){const at=i*16,state=rru[at],decision=rru[at+1],depth=rru[at+2],seed=rru[at+3],sample=rrResult[i];
     if(state===2&&decision===0xfffffffe){
       const q=rrv[at+15],u=((hash(seed^0xf34789bd)>>>9)+.5)/8388608;assert.ok(depth>=2&&q>=.0999&&q<=.8501&&u>=q,"actual roulette termination, exact independent RNG and survival probability");
       [0.25,0.5,0.75].forEach((v,j)=>assert.ok(Math.abs(sample[j]-v*rrv[at+4+j])<3e-4*Math.max(1,sample[j]),"actual complete accumulated outgoing instead of depth black"));
       assert.ok(sample[3]===2&&sample[0]>0&&rrv[at+4]>.1,"actual multi-hit emitted energy retained");
       roulette.push({i,depth,q,u,accumulated:Array.from(rrv.slice(at+4,at+7))});
     }else if(sample[3]!==2){pending++;assert.ok(sample[3]===0,"remaining survivor stays pending");}
   }
   assert.ok(roulette.length>0,"actual fixed closed-wall source must exercise legitimate roulette termination");
   assert.equal(rrQualified,pending===0,"true actual survivor budget controls same-frame receipt");
   // Same actual closed-world source and exact seed, split the common internal
   // frontier service into 1 + 15 instead of 16. No fresh primary evaluations,
   // no new RNG event, no changed roulette probability or material state.
   const splitCountRead=make("actual split frontier counts",rn*8,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
   const transport=owner.transport,encodeTransport=transport.encode;let splitCalls=0,splitState=null,splitResult=null,splitQualified=false;
   const splitCmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
   try{
     const frame=owner.beginFrame(splitCmd,rn,1,rrFrame,rn,true,true,true);assert.ok(frame,"retained actual source ready for split service");
     const upload=splitCmd.allocateStagingSlice(rrWords);splitCmd.copyBufferToBuffer(upload.buffer,upload.offset,frame.arena,0,rrWords.byteLength);
     const active={command:splitCmd,ready:true,epochsConsistent:true,query:rrQuery,inlineQuery:rrQuery,fullMaterials:{materials:rrMaterials,acquireVtQueryFeedback:()=>undefined}};
     const lights={hasPublishedAuthoredRectSources:false,hasAuthoredSourceRadiometry:false};
     const gi={input:{physical:null,authoredEnvironment:environment.createView(),lights},owner:{reflectionWorldFallback:null}};
     transport.encode=function(ctx,input,...rest){const first=encodeTransport.call(this,ctx,{...input,serviceWaves:1},...rest);assert.equal(first.serviceWaves,1);assert.ok(first.resumeCurrent&&first.survivorQueue,"true borrowed frontier before reuse");assert.ok(splitCalls<rn);const at=splitCalls++*8;ctx.copyBufferToBuffer(first.survivorQueue.args,12,splitCountRead,at,4);const resumed=first.resumeCurrent(15);assert.equal(resumed.serviceWaves,16);assert.ok(resumed.survivorQueue);ctx.copyBufferToBuffer(resumed.survivorQueue.args,12,splitCountRead,at+4,4);return resumed;};
     const actualRows=new Set();owner.encode(splitCmd,frame,{worldQuery:active,gi,lights,indirectEnabled:true,visibilityEnabled:true,referenceCamera:[0,0,0],diagnosticCompleted:(ctx,actual)=>{assert.equal(actual.pathBytes,64);const count=Math.min(actual.recordCount,rn-actual.recordStart);if(count<=0)return;for(let j=0;j<count;j++){assert.ok(!actualRows.has(actual.recordStart+j));actualRows.add(actual.recordStart+j);}ctx.copyBufferToBuffer(actual.paths,actual.pathOffset,rrRaw,actual.recordStart*actual.pathBytes,count*actual.pathBytes);}});
     assert.ok(splitCalls>0);assert.equal(actualRows.size,rn);const proof=owner.qualify(splitCmd,frame),tex=frame.resultsTexture,stride=Math.ceil(tex.width*16/256)*256;
     splitCmd.gpu_encoder.copyTextureToBuffer({texture:tex},{buffer:staging,bytesPerRow:stride,rowsPerImage:tex.height},[tex.width,tex.height,1]);splitCmd.finish();await splitCmd.gpuDone;splitQualified=await proof;
     await rrRaw.mapAsync(GPUMapMode.READ);splitState=rrRaw.getMappedRange().slice(0);rrRaw.unmap();await staging.mapAsync(GPUMapMode.READ);const values=new Float32Array(staging.getMappedRange().slice(0));staging.unmap();splitResult=[];for(let j=0;j<rn;j++){const k=j*6,off=Math.floor(k/tex.width)*(stride/4)+(k%tex.width)*4;splitResult.push(Array.from(values.slice(off,off+4)));}
   }finally{transport.encode=encodeTransport;if(!splitCmd.closed)splitCmd.abort();}
   assert.deepEqual(splitResult,rrResult,"split continuity retains actual outgoing and exact pending identity");assert.equal(splitQualified,rrQualified);
   const a=new Uint32Array(rrState),b=new Uint32Array(splitState);for(let i=0;i<rn;i++)for(let word=0;word<16;word++){// compact queue slot can legally differ in independent command atomic ordering, never the original receiver map or physical state
     if(word===1&&a[i*16]===1&&b[i*16]===1)continue;assert.equal(b[i*16+word],a[i*16+word],`same actual path ${i} word ${word}`);
   }
   await splitCountRead.mapAsync(GPUMapMode.READ);const splitCounts=Array.from(new Uint32Array(splitCountRead.getMappedRange()).slice(0,2*splitCalls));splitCountRead.unmap();
   assert.ok(splitCounts.filter((_,i)=>i%2===0).some(x=>x>0),"actual positive retained frontier, not empty-resume control");for(let i=0;i<splitCounts.length;i+=2)assert.ok(splitCounts[i+1]<=splitCounts[i],"actual frontier cannot create duplicate paths");
   // Same real geometry and receiver cohort, independently qualified
   // emitting Lambert source. No artificial incoming radiance or win.
   const controlMaterial=new StandardMaterial();controlMaterial.metallic_factor=0;controlMaterial.specular_factor=0;
   controlMaterial.roughness_factor=1;controlMaterial.diffuse_color.setRGB(.5,.5,.5);controlMaterial.emissive_factor.setRGB(.5,.5,.5);
   const controlSource={...materialSource,graph:compileCanonicalMaterial(controlMaterial).appearance};
   const cb=giResolveHitMaterialBindings(controlSource,false),ce=giResolveHitMaterialBindings(controlSource,false,true);
   assert.equal(cb.ok,true);assert.equal(ce.ok,true);
   controlMaterials=await GiSceneMaterials.create(device,{publication:{materialSlotCount:1},valid:true,release(){},releaseAfter:()=>Promise.resolve()},route(cb),rn,4*1024*1024,undefined,false,route(ce));
   assert.equal(controlMaterials.secondaryExact,true);
   let controlResult=null,controlState=null,controlQualified=false;
   for(let attempt=0;attempt<90;attempt++){
     const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
     try{
       const frame=owner.beginFrame(cmd,rn,1,rrFrame,rn,true,true,true);
       if(!frame){cmd.abort();await new Promise(r=>setTimeout(r,40));continue;}
       const upload=cmd.allocateStagingSlice(rrWords);cmd.copyBufferToBuffer(upload.buffer,upload.offset,frame.arena,0,rrWords.byteLength);
       const active={command:cmd,ready:true,epochsConsistent:true,query:rrQuery,inlineQuery:rrQuery,fullMaterials:{materials:controlMaterials,acquireVtQueryFeedback:()=>undefined}};
       const lights={hasPublishedAuthoredRectSources:false,hasAuthoredSourceRadiometry:false};
       const gi={input:{physical:null,authoredEnvironment:environment.createView(),lights},owner:{reflectionWorldFallback:null}};
       let actualSeed=false;const actualRows=new Set();owner.encode(cmd,frame,{worldQuery:active,gi,lights,indirectEnabled:true,visibilityEnabled:true,referenceCamera:[0,0,0],diagnosticSecondary:()=>{actualSeed=true;},diagnosticCompleted:(ctx,actual)=>{
         assert.equal(actual.pathBytes,64,"ordinary actual path ABI");
         const count=Math.min(actual.recordCount,rn-actual.recordStart);if(count<=0)return;
         for(let j=0;j<count;j++){assert.ok(!actualRows.has(actual.recordStart+j));actualRows.add(actual.recordStart+j);}
         ctx.copyBufferToBuffer(actual.paths,actual.pathOffset,rrRaw,actual.recordStart*actual.pathBytes,count*actual.pathBytes);
       }});
       const proof=owner.qualify(cmd,frame);const tex=frame.resultsTexture,stride=Math.ceil(tex.width*16/256)*256;
       cmd.gpu_encoder.copyTextureToBuffer({texture:tex},{buffer:staging,bytesPerRow:stride,rowsPerImage:tex.height},[tex.width,tex.height,1]);
       if(actualSeed)assert.equal(actualRows.size,rn,"actual complete split source-control receipt");cmd.finish();await cmd.gpuDone;const qualified=await proof;
       if(actualSeed){controlQualified=qualified;await rrRaw.mapAsync(GPUMapMode.READ);controlState=rrRaw.getMappedRange().slice(0);rrRaw.unmap();
         await staging.mapAsync(GPUMapMode.READ);const values=new Float32Array(staging.getMappedRange().slice(0));staging.unmap();
         controlResult=[];for(let j=0;j<rn;j++){const k=j*6,off=Math.floor(k/tex.width)*(stride/4)+(k%tex.width)*4;controlResult.push(Array.from(values.slice(off,off+4)));}break;}
       if(owner.failure)throw owner.failure;await new Promise(r=>setTimeout(r,40));
     }finally{if(!cmd.closed)cmd.abort();}
   }
   assert.ok(controlResult&&controlState,"actual emitting diffuse RR control did not prepare");
   const cu=new Uint32Array(controlState),cv=new Float32Array(controlState),sourceControl=[];let controlPending=0,controlEscaped=0;
   for(let i=0;i<rn;i++){
     const at=i*16,state=cu[at],decision=cu[at+1],depth=cu[at+2],seed=cu[at+3],sample=controlResult[i];
     if(state===2&&decision===0xfffffffe){
       const q=cv[at+15],u=((hash(seed^0xf34789bd)>>>9)+.5)/8388608;
       assert.ok(depth>=2&&Math.abs(q-.5)<2e-4&&u>=q,"actual independent Lambert roulette event");
       [0.25,.5,.75].forEach((v,j)=>{assert.ok(Math.abs(cv[at+4+j]-1)<3e-4,"actual zero-variance local emitting Lambert transport");assert.ok(Math.abs(sample[j]-v)<3e-4,"actual receiver consumes finished control once");});
       assert.equal(sample[3],2);sourceControl.push({i,depth,q,u,sample});
     }else if(sample[3]!==2){controlPending++;assert.equal(sample[3],0,"positive survivor remains unknown");}else controlEscaped++;
   }
   assert.ok(sourceControl.length>0&&sourceControl.some(x=>x.depth>2),"real source must exercise actual survival and termination, no forced coin");
   assert.equal(controlQualified,controlPending===0,"true source-control receipt qualification");

   // Actual cooked world wall + canonical material graph, preserving the
   // same seed/receiver and real sampled direction while changing only
   // authored material AO. Probe the first continuation before subsequent
   // exact work can overwrite scratch or roulette alter the weight.
   const aoProof=[];
   // Preserve the actual receiver draw/frame29. For this no-light/no-medium
   // source oracle only, select the continuation's independent RNG phase
   // analytically: from previous actual seed 207289803, invert the known
   // bijective fgi_hash, remove hash(29), and mix hash(34). Predicted actual
   // seed 1832409864 yields cos(theta)=.551714978, strictly inside both
   // authored aperture curves. No forced direction or GPU seed search.
   const aoPhase=34,aoExpectedSeed=1832409864,aoExpectedCos=.5517149782011345;
   for(const ao of [1,.35,0]){
     const graphBuilder=new AppearanceGraphBuilder();
     for(const [name,value] of Object.entries({baseColor:[.5,.5,.5],metallic:0,roughness:1,specularWeight:0,emissive:[.1,.2,.3]}))
       graphBuilder.output(name,graphBuilder.constant(value));
     graphBuilder.output("occlusion",graphBuilder.parameter("fixture source AO",ao,{low:0,high:1}));
     const aoSource={...materialSource,graph:compileAppearanceGraph(graphBuilder.build())};
     const ab=giResolveHitMaterialBindings(aoSource,false),ae=giResolveHitMaterialBindings(aoSource,false,true);
     assert.ok(ab.ok&&ae.ok,"actual source AO graph qualifies");
     const am=await GiSceneMaterials.create(device,{publication:{materialSlotCount:1},valid:true,release(){},releaseAfter:()=>Promise.resolve()},route(ab),rn,4*1024*1024,undefined,false,route(ae));
     assert.equal(am.secondaryExact,true);
     const ar=make("actual first source AO path and compact rays "+ao,64+rn*GI_SCENE_RAY_BYTES,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
     let captured=false,first=null;
     try{
       for(let attempt=0;attempt<90;attempt++){
         const cmd=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
         try{
           const frame=owner.beginFrame(cmd,rn,1,rrFrame,rn,true,true,true);
           if(!frame){cmd.abort();await new Promise(r=>setTimeout(r,40));continue;}
           const upload=cmd.allocateStagingSlice(rrWords);cmd.copyBufferToBuffer(upload.buffer,upload.offset,frame.arena,0,rrWords.byteLength);
           const active={command:cmd,ready:true,epochsConsistent:true,query:rrQuery,inlineQuery:rrQuery,fullMaterials:{materials:am,acquireVtQueryFeedback:()=>undefined}};
           const lights={hasPublishedAuthoredRectSources:false,hasAuthoredSourceRadiometry:false};
           const gi={input:{physical:null,authoredEnvironment:environment.createView(),lights},owner:{reflectionWorldFallback:null}};
           const oldEncode=owner.transport.encode;
           owner.transport.encode=function(ctx,input,...rest){return oldEncode.call(this,ctx,{...input,frameIndex:aoPhase,serviceWaves:1},...rest);};
           try{owner.encode(cmd,frame,{worldQuery:active,gi,lights,indirectEnabled:true,visibilityEnabled:true,referenceCamera:[0,0,0],diagnosticSecondary:(ctx,x)=>{
             if(captured)return;captured=true;
             ctx.copyBufferToBuffer(x.paths,0,ar,0,64);
             ctx.copyBufferToBuffer(x.secondaryRays,0,ar,64,Math.min(x.secondaryRays.size,rn*GI_SCENE_RAY_BYTES));
           }});}finally{owner.transport.encode=oldEncode;}
           cmd.finish();await cmd.gpuDone;
           if(captured){await ar.mapAsync(GPUMapMode.READ);first=ar.getMappedRange().slice(0);ar.unmap();break;}
           if(owner.failure)throw owner.failure;await new Promise(r=>setTimeout(r,40));
         }finally{if(!cmd.closed)cmd.abort();}
       }
       assert.ok(first,"actual source AO initial physical continuation ready");
       const af=new Float32Array(first),au=new Uint32Array(first);
       assert.equal(au[0],1,"actual nonunity AO remains a real positive continuation");assert.ok(au[1]<rn);
       const off=16+au[1]*GI_SCENE_RAY_BYTES/4,dir=Array.from(af.slice(off+4,off+7));
       const cosine=Math.abs(dir[0]);assert.equal(au[3],aoExpectedSeed,"actual analytically selected physical continuation seed");
       assert.ok(Math.abs(cosine-aoExpectedCos)<3e-5,"actual deterministic interior physical cosine");
       const proposalPdf=cosine/Math.PI;assert.ok(proposalPdf>0);

       const aperture=ao===1?1:Math.max(0,Math.min(1,(cosine+.1)/Math.sqrt(1.0000001-ao)));
       if(ao<1)assert.ok(aperture>0&&aperture<.9,"nontrivial actual authored attenuation; saturating control is inadmissible");
       for(let c=0;c<3;c++){
         assert.ok(Math.abs(af[8+c]-.5*aperture)<3e-4,"actual physical continuation source aperture once");
         assert.ok(Math.abs(af[4+c]-[.1,.2,.3][c])<3e-4,"prior actual emission remains unchanged");
       }
       if(aoProof.length){assert.deepEqual(dir,aoProof[0].direction,"same actual physical draw when AO alone changes");assert.equal(au[3],aoProof[0].seed);}
       if(aoProof.length){
         for(let c=0;c<3;c++)assert.ok(Math.abs(af[8+c]/aoProof[0].throughput[c]-aperture)<3e-4,"independent actual throughput ratio once");
         assert.equal(proposalPdf,aoProof[0].proposalPdf,"unchanged actual cosine proposal density");
       }
       aoProof.push({ao,direction:dir,seed:au[3],continuationPhase:aoPhase,proposalPdf,aperture,throughput:Array.from(af.slice(8,11)),local:Array.from(af.slice(4,7))});
     }finally{am.destroy();}
   }
   return {status:"PASS",scope:"actual current world/transparent geometry, compact exact glossy and RR, direct-only blocked/clear",aoProof,result,receipt,directResult,secondaryResult,opticalStates:[opticalWords[0],opticalWords[strideHit],opticalWords[2*strideHit]],expectedWeight,roulette,pending,rrQualified,splitService:{splitCalls,splitCounts,splitQualified,identity:"same path physics/RNG and original receiver outputs"},sourceControl,controlPending,controlEscaped,controlQualified};
 }finally{owner.retire();materials?.destroy();exactMaterials?.destroy();rrMaterials?.destroy();controlMaterials?.destroy();rrQuery?.destroy();query?.destroy();lease?.release();environment?.destroy();for(const b of buffers)b.destroy();products.destroy();graphics.destroy();}
}


import assert from "node:assert/strict";
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {Geometry} from "../../.test-dist/geometry/Geometry.js";
import {GeometryBuilder} from "../../.test-dist/geometry/GeometryBuilder.js";
import {Attribute} from "../../.test-dist/geometry/Attribute.js";
import {GeometryAttribute} from "../../.test-dist/geometry/GeometryAttribute.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {PointLight} from "../../.test-dist/light/PointLight.js";
import {SecondaryTransport} from "../../.test-dist/render/gi/SecondaryTransport.js";
import {SecondaryMediumSegment} from "../../.test-dist/render/gi/SecondaryMediumSegment.js";
import {GiExactTrace} from "../../.test-dist/render/gi/GiExactTrace.js";
import {giEffectiveSssrSettings} from "../../.test-dist/render/gi/GlobalIlluminationSettings.js";
import {screenSpaceReflectionsMaxAlpha} from "../../.test-dist/render/reflections/ScreenSpaceReflectionsSettings.js";
import {GI_CURRENT_ADDRESS_HINT_MAGIC as HINT,GI_SCENE_HIT_FACT_BYTES as FACT_BYTES,GI_SCENE_RAY_BYTES as RAY_BYTES} from "../../.test-dist/shaders/gi/gi_scene_query.js";
import {GPU_INSTANCE_RECORD_STRIDE as INSTANCE_BYTES,GPU_INSTANCE_RECORD_OFFSETS as IO} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES as DIR_HEADER,GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES as DIR_CLUSTER} from "../../.test-dist/gpu/GeometryQueryDirectory.js";
import {evaluationImageKernels} from "./texture-fixture.mjs";
import {WIDE_REJECTION_REASONS,wideRejectionDiagnosticWgsl} from "./optical-wide-rejection-diagnostic.mjs";

function triangle(name,points,sign){
 const b=new GeometryBuilder();b.name=name;
 b.index=Attribute.from(Uint32Array.of(0,sign>0?1:2,sign>0?2:1),1,"index");
 b.addAttribute(Attribute.from(new Float32Array(points.flat()),3,GeometryAttribute.Position));
 b.addAttribute(Attribute.from(Float32Array.of(0,0,sign,0,0,sign,0,0,sign),3,GeometryAttribute.Normal));
 b.addAttribute(Attribute.from(Float32Array.of(0,0,1,0,.5,1),2,GeometryAttribute.Uv0));
 b.computeTangents();return new Geometry(b.toSourceGeometry({sourceId:name}));
}

/** Real 64x48 Renderer wiring smoke, not a throughput/quality measurement.
 * Public reflection roughness range selected explicitly for the ordinary
 * broad-lobe case. No overrides, artificial card rows, or synthetic receipts. */
export async function runOpticalCardRendererSmokeGpu(){return runOpticalCardRenderer(false);}
/** Actual default SSR roughness domain: exact retained triangle addressing. */
export async function runOpticalCardRendererNarrowSmokeGpu(){return runOpticalCardRenderer(true);}
/** Same real default reflection with the natural atrium's actual gas profile. */
export async function runOpticalCardRendererNarrowMediumGpu(){return runOpticalCardRenderer(true,false,true);}
/** One actual current frame, untimed read-only rejection census; not an acceptance or performance run. */
export async function runOpticalCardRendererWideRejectionGpu(){return runOpticalCardRenderer(false,true);}
async function runOpticalCardRenderer(narrow,diagnose=false,withMedium=false){
 const W=64,H=48,MAX_ACCEPTED=diagnose?24:48,deadline=performance.now()+160000;
 const renderer=new Renderer({imageTextureKernels:await evaluationImageKernels(),enableVsm:true,enablePhysicalEnvironment:true,autoExposure:false,fixedExposure:1,
  globalIllumination:{enabled:true,...(narrow?{}:{sssrMaxRoughness:.85})},ambientOcclusion:{enabled:false},
  screenSpaceReflections:{enabled:true,reflectionResolution:"full-rate",...(narrow?{}:{maxRoughness:.85,roughnessFadeEnd:.9})},
  requiredLimits:{maxStorageBuffersPerShaderStage:16}});
 const original=SecondaryTransport.prototype.encode,originalTrace=GiExactTrace.prototype.traceCompact,originalBinding=SecondaryTransport.prototype.bindingGroup,originalMedium=SecondaryMediumSegment.prototype.encode,errors=[],rows=[],staging=[];
 let device,target,countPipeline,reasonPipeline,diagnosticIssued=false,accepted=0,last=null,reflectionCalls=0,fieldCalls=0,canonicalCalls=0,actualTotal=0,activePrimary=null,actualPrimaryGas=0;
 function release(row){for(const b of row.buffers)b.destroy();}
 async function words(buffer){await buffer.mapAsync(GPUMapMode.READ);const a=new Uint32Array(buffer.getMappedRange().slice(0));buffer.unmap();return a;}
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});device=renderer.device;
  const effectiveAlpha=screenSpaceReflectionsMaxAlpha(giEffectiveSssrSettings(renderer.screenSpaceReflectionsSettings,true,renderer.globalIlluminationSettings));
  assert.equal(effectiveAlpha<.25,narrow,"actual public GI-coupled roughness domain must select requested production route");
  device.addEventListener("uncapturederror",e=>errors.push(String(e.error?.message??e)));
  countPipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:"@group(0) @binding(0) var<storage,read> actual:array<u32>;@group(0) @binding(1) var<storage,read_write> out:array<u32>;@compute @workgroup_size(1) fn main(){for(var k=0u;k<4u;k++){out[k]=actual[k];}}"})}});
  if(diagnose)reasonPipeline=await device.createComputePipelineAsync({label:"Independent current wide rejection census",layout:"auto",compute:{module:device.createShaderModule({code:wideRejectionDiagnosticWgsl()}),entryPoint:"main"}});
  renderer.resize(W,H);renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;renderer.setToneMapping("neutral");
  target=device.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING});
  const scene=new Scene();scene.volumetrics.configureHeight(withMedium?{enabled:true,froxelEnabled:false,scattering:[.0012,.00115,.00105],extinction:[.0014,.00135,.00125],g:.68,baseHeight:0,heightFalloff:.06,maxDistance:48,solarLighting:true,localLighting:false,shadows:false,noiseStrength:0,skyContribution:.32,maxOpacity:.10,inscatterColor:[1,.95,.88]}:{enabled:false,froxelEnabled:false});
  scene.physical_environment.setSun([0,0,-1],[0,0,0]);scene.physical_environment.setSkyLuminanceScale(.1);
  const mirror=new StandardMaterial();mirror.diffuse_color.set(.82,.85,.9,1);mirror.metallic_factor=1;mirror.roughness_factor=narrow?.30:.58;
  const reflector=Mesh.from(triangle("optical-card-smoke-reflector",[[-4,-3,0],[4,-3,0],[0,5,0]],1),mirror);scene.add(reflector);
  const matte=new StandardMaterial();matte.diffuse_color.set(.72,.48,.28,1);matte.metallic_factor=0;matte.roughness_factor=.9;
  // One real source surface rather than a thin double-layer box. Camera is
  // between the receiver and this offscreen wall, so SSR cannot supply it.
  const wall=Mesh.from(triangle("optical-card-smoke-offscreen-wall",[[-14,-10,5],[14,-10,5],[0,16,5]],-1),matte);scene.add(wall);
  const light=new PointLight();light.position.set(0,2,2.5);light.intensity=55;light.distance=14;light.radius=.05;light.casts_shadow=false;light.updateMatrices();light.notifyChanged();scene.add(light);
  const camera=new PerspectiveCamera({aspect:W/H,near:.05,far:40});camera.fovDegrees=45;camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:0});camera.update();
  const view=renderer.createView({scene,camera,target,fixedExposure:1,renderScale:1,temporal:false,jitter:false});await renderer.prepare(scene);
  if(diagnose)SecondaryTransport.prototype.bindingGroup=function(pipe,index,descriptor){
    const a=activePrimary;
    if(a?.diag){
      const entries=descriptor.entries;
      if(index===0&&entries.some(e=>e.binding===11&&e.resource.buffer===a.input.primaryTraceDeferred.receipt)&&entries.some(e=>e.binding===12&&e.resource.buffer===a.input.primaryHits)){a.cardPipe=pipe;a.card0=entries;}
      if(index===1&&pipe===a.cardPipe)a.card1=entries;
    }
    return originalBinding.apply(this,arguments);
  };
  if(narrow||diagnose)GiExactTrace.prototype.traceCompact=function(command,query,rays,facts,count,indirect,offset,solidSpawn,screenCandidates,externalPass,allowPrefilledFacts,selectedIndices,currentAddressHints=false){
    const a=activePrimary;
    if(!a||a.command!==command||rays!==a.input.primaryRays||facts!==a.input.primaryHits||a.primarySeen)return originalTrace.apply(this,arguments);
    a.primarySeen=true; // later ping-pong waves may reuse these exact buffers
    if(diagnose){
      if(!a.diag||!selectedIndices||!a.card0||!a.card1)return originalTrace.apply(this,arguments);
      const size=WIDE_REJECTION_REASONS.length*4;
      const counters=device.createBuffer({size,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
      const result=device.createBuffer({size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
      const buffers=[a.diag.seed,counters,result];
      try{
        const entries=a.card0.filter(e=>e.binding!==10&&e.binding!==12).map(e=>e.binding===11?{binding:11,resource:{buffer:a.diag.seed,size:count*32}}:e);
        entries.push({binding:13,resource:{buffer:counters}});
        const pass=command.beginComputePass({label:"Untimed independent wide rejection census"},400);
        pass.setPipeline(reasonPipeline);
        pass.setBindGroup(0,device.createBindGroup({layout:reasonPipeline.getBindGroupLayout(0),entries}));
        pass.setBindGroup(1,device.createBindGroup({layout:reasonPipeline.getBindGroupLayout(1),entries:a.card1}));
        pass.dispatchWorkgroupsIndirect(a.input.primaryArgs,16);pass.end();
        command.copyBufferToBuffer(counters,0,result,0,size);
        const row={diagnostic:true,buffers,result,aborted:false,sourceFrame:a.input.frameIndex,commandId:command.id};
        a.diag.submitted=true;diagnosticIssued=true;staging.push(row);
        command.onAborted.addOne(()=>{row.aborted=true;diagnosticIssued=false;release(row);});
      }catch(e){counters.destroy();result.destroy();throw e;}
      return originalTrace.apply(this,arguments);
    }
    if(!currentAddressHints)return originalTrace.apply(this,arguments);
    assert.equal(selectedIndices,undefined,"default exact-only primary must not build a selected queue");assert.equal(indirect,a.input.primaryArgs,"actual original direct primary dispatch");assert.equal(offset,16);assert.ok(!externalPass&&!allowPrefilledFacts,"explicit direct current geometry profile");
    const buffers=[];const copy=(src,size)=>{assert.ok((src.usage&GPUBufferUsage.COPY_SRC)!==0,"real primary diagnostic buffer "+src.label);const b=device.createBuffer({size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});buffers.push(b);command.copyBufferToBuffer(src,0,b,0,size);return b;};
    const countBuffer=device.createBuffer({size:16,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});buffers.push(countBuffer);
    const cp=command.beginComputePass({label:"Read actual uncompressed optical primary count only"},400);cp.setPipeline(countPipeline);cp.setBindGroup(0,device.createBindGroup({layout:countPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:a.input.primaryArgs}},{binding:1,resource:{buffer:countBuffer}}]}));cp.dispatchWorkgroups(1);cp.end();
    const row={buffers,aborted:false,sourceFrame:a.input.frameIndex,commandId:command.id,count,args:copy(countBuffer,16),rays:copy(rays,count*RAY_BYTES),before:copy(facts,count*FACT_BYTES),instances:copy(query.instanceSource.sourceSnapshot,query.instanceSource.sourceSnapshot.size),screenSeed:!!screenCandidates};
    try{const r=originalTrace.apply(this,arguments);row.after=copy(facts,count*FACT_BYTES);
      // Independent existing unselected compact Core8 path, same immutable
      // current scene, same original rays and indirect producer. Do not
      // time this diagnostic or use any of its output in actual rendering.
      assert.ok(query.compactFactTraceReady(solidSpawn,false,false,false),"independent original raw profile ready");
      const reference=device.createBuffer({size:count*FACT_BYTES,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});buffers.push(reference);
      query.encode(command,rays,reference,count,0,0,undefined,a.input.primaryArgs,16,16,undefined,false,
        undefined,solidSpawn,false,false,undefined,undefined,true,false);
      row.reference=copy(reference,count*FACT_BYTES);
      staging.push(row);command.onAborted.addOne(()=>{row.aborted=true;release(row);});return r;}catch(e){release(row);throw e;}
  };
  if(withMedium)SecondaryMediumSegment.prototype.encode=function(command,input){
    const result=originalMedium.apply(this,arguments),a=activePrimary;
    if(a&&a.command===command&&input.primary&&input.rays===a.input.primaryRays&&input.hits===a.input.primaryHits){
      assert.equal(input.applyPrimaryMedium,true);assert.equal(input.fog.enabled,true);assert.equal(result,true,"original current primary gas segment must still be encoded");actualPrimaryGas++;
    }
    return result;
  };
  SecondaryTransport.prototype.encode=function(command,input,scratch){
   const prior=activePrimary;let localDiag=null;if(narrow&&input.consumerDomain==="reflection")activePrimary={command,input};
   if(diagnose&&!diagnosticIssued&&accepted>=17&&input.consumerDomain==="reflection"&&input.primaryTraceDeferred&&!input.primaryTraceDeferred.exactGeometryOnly&&input.lightingField?.directWorldCards?.grid.commandId===command.id){
     const seed=device.createBuffer({size:input.count*32,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
     command.copyBufferToBuffer(input.primaryTraceDeferred.receipt,0,seed,0,input.count*32);
     localDiag={seed,submitted:false};activePrimary={command,input,diag:localDiag};
   }
   let result;try{result=original.call(this,command,input,scratch);}finally{
     const d=localDiag;if(d&&!d.submitted){const free=()=>d.seed.destroy();command.observeSubmission({submitted:f=>{void f.then(free,free)},aborted:free,failed:free});}
     activePrimary=prior;
   }
   if(input.consumerDomain!=="reflection")return result;
   reflectionCalls++;const publication=input.lightingField?.directWorldCards;
   const current=!!publication&&publication.grid.commandId===command.id&&publication.grid.lease===input.worldQuery.epochs.leaseSerial;
   if(current)fieldCalls++;
   if(current&&input.primaryTraceDeferred)assert.equal(input.primaryTraceDeferred.exactGeometryOnly,narrow,"actual effective current-view product has requested roughness domain");
   const route=this.lastCommandReceipt?.commandId===command.id?this.lastCommandReceipt.broadReadiness?.reflection:null;
   const evidence=renderer.pipelinePreparationEvidence();last={accepted,sourceFrame:input.frameIndex,command:command.id,field:current,route,reason:result.reason,encoded:result.encoded,medium:scratch?.medium,compactFacts:scratch?.compactFacts,compactMaterials:scratch?.compactMaterials,primaryDeferred:!!input.primaryTraceDeferred,effectiveAlpha,giCap:renderer.globalIlluminationSettings.sssrMaxRoughness,psos:{active:evidence.active,queued:evidence.queued,failed:evidence.failed}};
   if(!current||!(narrow?route?.canonicalPrimaryAddress:route?.canonicalPrimaryEndpoint)||!input.primaryTraceDeferred||!result.encoded||!result.paths||!result.outgoing)return result;
   canonicalCalls++;assert.equal(input.primaryTraceDeferred.exactGeometryOnly,narrow,"actual published reflection roughness specialization");if(withMedium){assert.equal(route.primaryAddressRealMedium,true);assert.equal(input.mediumEnabled,true);assert.equal(scratch.medium,true);assert.equal(route.canonicalPrimaryEndpoint,false,"gas cannot terminate through the vacuum-only card radiance branch");}if(narrow||diagnose)return result;
   const buffers=[],copy=(src,size)=>{assert.ok((src.usage&GPUBufferUsage.COPY_SRC)!==0,"actual diagnostic buffer copy support "+src.label);const b=device.createBuffer({size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});buffers.push(b);command.copyBufferToBuffer(src,0,b,0,size);return b;};
   // Read real original receipt and PathID state immediately before the
   // caller can reuse scratch or process the next admitted reflection slice.
   const countBuffer=device.createBuffer({size:16,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});buffers.push(countBuffer);
   const cp=command.beginComputePass({label:"Read actual optical primary count only"},400);cp.setPipeline(countPipeline);cp.setBindGroup(0,device.createBindGroup({layout:countPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:input.primaryArgs}},{binding:1,resource:{buffer:countBuffer}}]}));cp.dispatchWorkgroups(1);cp.end();
   const row={buffers,aborted:false,sourceFrame:input.frameIndex,commandId:command.id,
    args:copy(countBuffer,16),receipt:copy(input.primaryTraceDeferred.receipt,input.count*32),
    paths:copy(result.paths,16+input.count*64),out:copy(result.outgoing,input.count*16)};
   staging.push(row);command.onAborted.addOne(()=>{row.aborted=true;release(row);});return result;
  };
  while(accepted<MAX_ACCEPTED&&performance.now()<deadline){
   const start=renderer.frame_count;
   while(renderer.frame_count===start&&performance.now()<deadline){renderer.render(view,1/60);if(renderer.frame_count===start)await new Promise(resolve=>setTimeout(resolve,12));}
   if(renderer.frame_count===start)break;accepted++;
   await device.queue.onSubmittedWorkDone();assert.deepEqual(errors,[]);
   let positives=0,count=0,hintCandidates=0,intervalRejected=0,identityRejected=0,rawMismatches=0;const samples=[],rawFailures=[],rejectedHints=[];
   for(const row of staging.splice(0)){
    if(row.aborted)continue;
    try{
      if(row.diagnostic){const x=await words(row.result),reasons=Object.fromEntries(WIDE_REJECTION_REASONS.map((k,i)=>[k,x[i]]));assert.ok(reasons.issued>0,"diagnosis requires actual current primary rays");return {diagnosticOnly:true,sourceFrame:row.sourceFrame,commandId:row.commandId,effectiveAlpha,acceptedFrames:accepted,canonicalCalls,reasons,last};}
      if(narrow){
        const [args,rays,before,after,reference,instances]=await Promise.all([row.args,row.rays,row.before,row.after,row.reference,row.instances].map(words));
        const actual=args[3];assert.ok(actual<=row.count);count+=actual;actualTotal+=actual;
        const bf=new Float32Array(before.buffer),af=new Float32Array(after.buffer);
        for(let lane=0;lane<actual;lane++){
          const k=lane*FACT_BYTES/4,r=lane*RAY_BYTES/4;const expected=[...reference.slice(k,k+20)],observed=[...after.slice(k,k+20)];
          const originalRay=[...rays.slice(r,r+12)],proposal=[...before.slice(k,k+20)];
          const detail=()=>JSON.stringify({lane,sourceFrame:row.sourceFrame,commandId:row.commandId,originalHeader:[...args],directPrimary:true,screenSeed:row.screenSeed,originalRay,proposal,observed,expected,t:af[k+8],lo:bf[k+16],hi:bf[k+17]});
          if(!observed.every((x,j)=>x===expected[j])){rawMismatches++;if(rawFailures.length<4)rawFailures.push(JSON.parse(detail()));}
          if(before[k+19]!==HINT)continue;
          hintCandidates++;
          assert.equal(before[k],0);assert.equal(before[k+18],0);
          assert.deepEqual([...before.slice(k+4,k+16)],[...rays.slice(r,r+12)],"actual original full ray bits unchanged");
          const ordinal=before[k+1],packed=before[k+2],absolute=before[k+3],t=af[k+8],lo=bf[k+16],hi=bf[k+17],loc=after[k+15]&127,rowId=after[k+15]>>>7;
          assert.ok(Number.isFinite(lo)&&Number.isFinite(hi)&&hi>=lo&&lo>=new Float32Array(rays.buffer)[r+3]&&hi<=new Float32Array(rays.buffer)[r+7],"finite original candidate interval: "+detail());
          const at=after[k+18]+DIR_HEADER/4+rowId*DIR_CLUSTER/4;
          const compatible=after[k]===1&&after[k+1]===ordinal&&after[k+17]===((0x80000000|(packed>>>7))>>>0)&&loc===(packed&127)&&(((at<<5)|loc)>>>0)===absolute;
          // This is only a candidate until watertight actual intersection.
          // A boundary or competing-source rejection is legal because that
          // lane stays on exact Core8; independent raw equality above is
          // required for every lane, not merely the ones in the interval.
          if(!compatible||!(t>=lo&&t<=hi)){if(compatible)intervalRejected++;else identityRejected++;if(rejectedHints.length<4)rejectedHints.push(JSON.parse(detail()));continue;}
          positives++;
          assert.notEqual(after[k+19],HINT,"transient hint consumed");
          const src=ordinal*INSTANCE_BYTES/4;assert.ok(src+INSTANCE_BYTES/4<=instances.length);
          assert.equal(after[k+2],instances[src+IO.material_handle/4],"real source material identity");assert.equal(after[k+3],instances[src+IO.flags/4]);
          assert.equal(after[k+4],instances[src+IO.product_table_slot/4]);assert.equal(after[k+5],instances[src+IO.geometry_generation/4]);assert.equal(after[k+16],instances[src+IO.geometry_record_index/4]);
          assert.notEqual(after[k+6],0xffffffff,"actual original primitive for Native material");
          const u=af[k+9],v=af[k+10],face=af[k+11];assert.ok(Number.isFinite(u)&&Number.isFinite(v)&&u>=-1e-6&&v>=-1e-6&&u+v<=1+1e-6&&(face===0||face===1),"real exact barycentric attributes and facing");
          if(samples.length<4)samples.push({lane,ordinal,cluster:packed>>>7,local:loc,originalPrimitive:after[k+6],material:after[k+2],t,lo,hi,bary:[1-u-v,u,v],face,sourceFrame:row.sourceFrame,commandId:row.commandId});
        }
        continue;
      }
      const [args,receipt,path,out]=await Promise.all([row.args,row.receipt,row.paths,row.out].map(words));
      const actual=args[3];assert.ok(actual<=receipt.length/8&&actual<=path[0]);count+=actual;actualTotal+=actual;const f=new Float32Array(out.buffer),rf=new Float32Array(receipt.buffer);
      for(let lane=0;lane<actual;lane++){
        if(receipt[lane*8]!==4)continue;positives++;
        assert.equal(path[4+16*lane],2,"actual addressed card path is terminal");
        assert.equal(path[5+16*lane],0xfc000001,"actual primary owner marker retained");
        assert.equal(f[4*lane+3],3,"card is provisional outgoing, not exact raw hit");
        const rgb=[...f.slice(lane*4,lane*4+3)],p=[...rf.slice(lane*8+4,lane*8+7)];
        assert.ok(rgb.every(v=>Number.isFinite(v)&&v>=0)&&rgb.some(v=>v>0),"actual current positive outgoing");
        assert.ok(Number.isFinite(rf[lane*8+2])&&rf[lane*8+2]>0&&p.every(Number.isFinite),"actual card endpoint");
        if(samples.length<4)samples.push({lane,rgb,p,t:rf[lane*8+2],source:receipt[lane*8+1],sourceFrame:row.sourceFrame,commandId:row.commandId});
      }
    }finally{release(row);}
   }
   rows.push({accepted,reflectionCalls,fieldCalls,canonicalCalls,actual:count,...(narrow?{exactAddressLanes:positives,hintCandidates,intervalRejected,identityRejected,rawMismatches}:{cardLanes:positives})});
   if(rawMismatches!==0)throw Error("actual direct original compact facts differ "+JSON.stringify({rawMismatches,hintCandidates,intervalRejected,identityRejected,rawFailures,rejectedHints}));
   if(positives>0){if(withMedium)assert.ok(actualPrimaryGas>0,"actual original primary medium must remain in production");return {correctnessOnly:true,withMedium,actualPrimaryGas,effectiveAlpha,giCap:renderer.globalIlluminationSettings.sssrMaxRoughness,acceptedFrames:accepted,reflectionCalls,fieldCalls,canonicalCalls,actualTotal,...(narrow?{actualExactAddressLanes:positives,independentRawWordsMatched:count*20,totalIndependentRawWordsMatched:actualTotal*20,selectedQueueUsed:false,hintCandidates,intervalRejected,identityRejected,rejectedHints,bvhBypassCountNotMeasured:true}:{actualCardLanes:positives}),samples,rows};}
   let q=renderer.pipelinePreparationEvidence();while((q.active||q.queued)&&performance.now()<deadline){if(q.failed)throw Error(JSON.stringify(q));await new Promise(r=>setTimeout(r,120));q=renderer.pipelinePreparationEvidence();}
  }
  const report={accepted,reflectionCalls,fieldCalls,canonicalCalls,actualTotal,rows,last,errors,deferral:renderer._lastFrameDeferral};
  console.log("OPTICAL_CARD_RENDERER_SMOKE "+JSON.stringify(report));throw Error((narrow?"actual default narrow Renderer address route did not execute ":"actual normal Renderer card route did not execute ")+JSON.stringify(report));
 }finally{SecondaryTransport.prototype.encode=original;SecondaryTransport.prototype.bindingGroup=originalBinding;GiExactTrace.prototype.traceCompact=originalTrace;SecondaryMediumSegment.prototype.encode=originalMedium;for(const row of staging)if(!row.aborted)release(row);target?.destroy();renderer.destroy();}
}

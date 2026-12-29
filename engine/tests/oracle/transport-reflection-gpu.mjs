/** Actual unified secondary transport on the original r214/r030 scenes.
 * Captures the real Native sidecar, same actual query/ray, actual completed
 * outgoing and actual pre-denoise product. No legacy HitLight branch. */
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {Geometry} from "../../.test-dist/geometry/Geometry.js";
import {BoxGeometry} from "../../.test-dist/geometry/BoxGeometry.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {TransparencyMode,DrawSide} from "../../.test-dist/material/enums.js";
import {HybridReflectionsRuntime} from "../../.test-dist/render/reflections/HybridReflectionsRuntime.js";
import {REFL_CHUNK64_ARGS_OFFSET,REFL_MEDIUM_PENDING_OFFSET} from "../../.test-dist/render/reflections/SssrAbi.js";
import {authoredTexture,evaluationImageKernels,releaseFixtureTexture} from "./texture-fixture.mjs";

const check=(v,msg)=>{if(!v)throw new Error(msg);};
function plane(id,halfW,halfH) {
  return new Geometry({sourceId:id,indices:new Uint16Array([0,2,1,0,3,2]),attributes:[
    {semantic:"position",data:new Float32Array([-halfW,-halfH,0,halfW,-halfH,0,halfW,halfH,0,-halfW,halfH,0]),componentCount:3},
    {semantic:"normal",data:new Float32Array([0,0,-1,0,0,-1,0,0,-1,0,0,-1]),componentCount:3},
    {semantic:"uv0",data:new Float32Array([0,0,1,0,1,1,0,1]),componentCount:2}
  ]});
}
async function readRegion(device,texture,W,H) {
  const pitch=Math.ceil(W*4/256)*256;
  const buffer=device.createBuffer({size:pitch*H,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  const enc=device.createCommandEncoder();enc.copyTextureToBuffer({texture},{buffer,bytesPerRow:pitch,rowsPerImage:H},[W,H]);
  device.queue.submit([enc.finish()]);await buffer.mapAsync(GPUMapMode.READ);const bytes=new Uint8Array(buffer.getMappedRange());
  const roi=(cx)=>{let r=0,g=0,b=0,n=0;for(let y=Math.floor(H/2)-8;y<Math.floor(H/2)+8;y++)for(let x=cx-8;x<cx+8;x++){
    const i=y*pitch+x*4;r+=bytes[i]/255;g+=bytes[i+1]/255;b+=bytes[i+2]/255;n++;
  }return {r:r/n,g:g/n,b:b/n};};
  const res={left:roi(Math.floor(W/4)),right:roi(Math.floor(W*3/4))};buffer.unmap();buffer.destroy();return res;
}
import {SecondaryTransport} from "../../.test-dist/render/gi/SecondaryTransport.js";
import {GiDynamicLocalShadow} from "../../.test-dist/render/gi/GiDynamicLocalShadow.js";
import {GI_SCENE_HIT_BYTES,GI_SCENE_RAY_BYTES} from "../../.test-dist/shaders/gi/gi_scene_query.js";
import {GI_SECONDARY_MATERIAL_BYTES} from "../../.test-dist/shaders/gi/gi_scene_material.js";
import {GPU_INSTANCE_FLAGS} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {TextureImage,Texture} from "../../.test-dist/texture/Texture.js";
import {portalMaterial} from "./r030-directional-material-gpu.mjs";

async function readCenter(device,target,W,H){
  const pitch=Math.ceil(W*4/256)*256,b=device.createBuffer({size:pitch*H,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  const e=device.createCommandEncoder();e.copyTextureToBuffer({texture:target},{buffer:b,bytesPerRow:pitch},[W,H]);device.queue.submit([e.finish()]);await device.queue.onSubmittedWorkDone();await b.mapAsync(GPUMapMode.READ);
  let a=[0,0,0],n=0;const u=new Uint8Array(b.getMappedRange());for(let y=H/2-8;y<H/2+8;y++)for(let x=W/2-8;x<W/2+8;x++){for(let k=0;k<3;k++)a[k]+=u[y*pitch+x*4+k]/255;n++}b.unmap();b.destroy();return a.map(v=>v/n);
}

const pause=ms=>new Promise(r=>setTimeout(r,ms));
function rawCopy(device,encoder,parts){let cursor=0;const offsets=parts.map(([_,size])=>{const o=cursor;cursor+=size;return o;});
  const buffer=device.createBuffer({size:cursor,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  parts.forEach(([src,size,offset=0],i)=>encoder.copyBufferToBuffer(src,offset,buffer,offsets[i],size));
  return {buffer,offsets,parts};
}
async function mapped(raw){await raw.buffer.mapAsync(GPUMapMode.READ);const out=new Uint32Array(raw.buffer.getMappedRange()).slice();raw.buffer.unmap();raw.buffer.destroy();raw.buffer=null;return out;}
function cleanup(c){c?.pointBuffer?.destroy();if(c)c.pointBuffer=null;for(const field of ["primary","outgoing","source","raw","pathFinal"])c?.[field]?.buffer?.destroy();for(const wave of c?.waves??[])wave.buffer?.destroy();}
function unpack(raw,words){return raw.offsets.map((o,i)=>words.slice(o/4,(o+raw.parts[i][1])/4));}
function stats(source){if(!source)return {requests:0,alphaCandidates:0,alphaResolved:0};const [args,requests,results]=source;
 const n=Math.min(args[3],requests.length/16),r=new Float32Array(requests.buffer,requests.byteOffset,requests.length),v=new Float32Array(results.buffer,results.byteOffset,results.length);
 let alphaCandidates=0,alphaResolved=0,positive=0;
 for(let i=0;i<n;i++){const dst=requests[i*16+11];if(r[i*16+15]<=-2){alphaCandidates++;if(dst*4+3<v.length&&v[dst*4+3]===1){alphaResolved++;if(v[dst*4]+v[dst*4+1]+v[dst*4+2]>0)positive++;}}}
 return {requests:n,alphaCandidates,alphaResolved,positive};
}
function primaryStats(primary,outgoing,source,directional){
 const [args,hits,exact,rays,origins,firstReceipt]=primary,n=Math.min(args[3],hits.length/(GI_SCENE_HIT_BYTES/4));
 let compactReceiptMismatch=0;
 const receiptF=new Float32Array(firstReceipt.buffer,firstReceipt.byteOffset,firstReceipt.length),rayF=new Float32Array(rays.buffer,rays.byteOffset,rays.length),hitF=new Float32Array(hits.buffer,hits.byteOffset,hits.length);
 for(let i=0;i<n;i++){
   const h=i*GI_SCENE_HIT_BYTES/4,r=i*8,di=i*12;
   compactReceiptMismatch+=Number(firstReceipt[r]!==hits[h]||firstReceipt[r+1]!==hits[h+1]||firstReceipt[r+2]!==hits[h+8]||firstReceipt[r+3]!==0||firstReceipt[r+7]!==rays[di+7]);
   for(let k=0;k<3;k++){const expected=hits[h]===1?Math.fround(Math.fround(rayF[di+4+k]*hitF[h+8])+rayF[di+k]):rayF[di+4+k];
      compactReceiptMismatch+=Number(Math.abs(receiptF[r+4+k]-expected)>Math.max(1e-6,Math.abs(expected)*2e-6));}
 }
 check(compactReceiptMismatch===0,"Current actual compact first hit receipt differs from physical primary raw");
 const h=new Float32Array(hits.buffer,hits.byteOffset,hits.length),m=new Float32Array(exact.buffer,exact.byteOffset,exact.length),d=new Float32Array(rays.buffer,rays.byteOffset,rays.length),o=new Float32Array(outgoing.buffer,outgoing.byteOffset,outgoing.length),p=new Float32Array(origins.buffer,origins.byteOffset,origins.length);
 let geometryResolved=0,alphaAccepted=0,red=0,green=0,qualified=0,matched=0,maxError=0,hitKinds={},rangeR=[Infinity,-Infinity],validOrigins=0;const sourceIdentities=new Set(),samples=[];
 for(let i=0;i<n;i++){
  const hi=i*48,mi=i*24,di=i*12;
  if(p[i*4+3]===1)validOrigins++;
  hitKinds[hits[hi]]=(hitKinds[hits[hi]]??0)+1;if(hits[hi]!==1)continue;geometryResolved++;sourceIdentities.add(hits[hi+1]);
  if((hits[hi+3]&GPU_INSTANCE_FLAGS.AlphaTested)!==0)alphaAccepted++;
  if(o[i*4+3]===2)qualified++;
  const emission=Array.from(m.slice(mi+16,mi+19));
  if(emission[0]>emission[1]*4&&emission[0]>.5)red++;
  if(emission[1]>emission[0]*4&&emission[1]>.5)green++;
  const tag=exact[mi+15],status=m[mi+23];
  const zeroScatter=status===1&&tag<=2&&[0,1,2,4,5,6,7].every(k=>m[mi+k]===0);
  if(!directional||!(status===2&&tag===3||zeroScatter))continue;
  const wo=Array.from(d.slice(di+4,di+7)).map(x=>-x);
  const expected=[.5+.25*wo[0],.6+.2*wo[1],.9+.15*wo[2]];
  const actual=emission,emitted=Array.from(o.slice(i*4,i*4+3));
  const err=Math.max(...actual.map((v,k)=>Math.abs(v-expected[k])),...emitted.map((v,k)=>Math.abs(v-expected[k])));
  if(o[i*4+3]!==2)continue;matched++;maxError=Math.max(maxError,err);rangeR=[Math.min(rangeR[0],actual[0]),Math.max(rangeR[1],actual[0])];
  if(samples.length<8)samples.push({lane:i,source: hits[hi+1],wo,actual,emitted,expected,err});
 }
 return {count:n,geometryResolved,alphaAccepted,red,green,qualified,validOrigins,sourceIdentities:[...sourceIdentities],matched,maxError,hitKinds,rangeR,samples,direct:stats(source)};
}
export async function runSharedReflectionAlphaGpu(){return run(false);}
export async function runSharedDirectionalReflectionGpu(){return run(true);}
export async function runSharedAuthoredEnvironmentReflectionGpu(){return run(true,true);}
async function run(directional,authoredSource=false){
 const W=directional?128:192,H=directional?96:128;
 const renderer=new Renderer({imageTextureKernels:await evaluationImageKernels(),enableVsm:true,enablePhysicalEnvironment:!directional||authoredSource,
   autoExposure:false,fixedExposure:1,globalIllumination:{enabled:false},ambientOcclusion:{enabled:false}});
 const originalRefl=HybridReflectionsRuntime.prototype.encode,originalPrepare=HybridReflectionsRuntime.prototype.prepare,originalShared=SecondaryTransport.prototype.encode,originalLocal=GiDynamicLocalShadow.prototype.prepareCustom;
 let device=null,target=null,alphaTex=null,originalCreate=null,active=null,capture=null,insideShared=false,sourcePending=null,mode=null,pointPipe=null;
 const errors=[],ctx={},trials=[],coldEvidence=[],extentEvidence=[],authoredTrials=[];let frames=0,last=null;
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});
  device=renderer.device;device.addEventListener("uncapturederror",e=>errors.push(e.error.message));
  if(!directional)pointPipe=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:`
@group(0) @binding(0) var<storage,read> args:array<u32>;
@group(0) @binding(1) var<storage,read> requests:array<vec4u>;
@group(0) @binding(2) var<storage,read> state:array<vec4u>;
@group(0) @binding(3) var<storage,read_write> counts:array<atomic<u32>>;
@compute @workgroup_size(64) fn main(@builtin(local_invocation_index) lane:u32){
 for(var i=lane;i<min(args[3],arrayLength(&requests)/4u);i+=64u){
  atomicAdd(&counts[0],1u);
  if bitcast<f32>(requests[i*3u+2u].z)!=-1.0{atomicAdd(&counts[1],1u);}
  let v=state[i*2u+1u].y;
  if v==0xffffffffu{atomicAdd(&counts[2],1u);}else if v!=0xfffffffeu{atomicAdd(&counts[3],1u);}
 }
}`}),entryPoint:"main"}});
  originalCreate=device.createBuffer;
  device.createBuffer=function(desc){return originalCreate.call(this,/exact secondary Native closures|shared actual primary rays|shared actual primary count/.test(desc.label??"")?{...desc,usage:desc.usage|GPUBufferUsage.COPY_SRC}:desc);};
  renderer.resize(W,H);renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;
  renderer.setToneMapping("neutral");renderer.setGlobalIlluminationSettings({enabled:false});renderer.setScreenSpaceReflectionsSettings({enabled:true,reflectionResolution:"full-rate",maxRoughness:.45,temporalStability:0,strength:1});
  target=device.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
  if(directional){
    const scene=new Scene();ctx.scene=scene;scene.physical_environment.setSource("authored");scene.physical_environment.setSolarEnabled(authoredSource);if(authoredSource)scene.physical_environment.setSun([0,0,-1],[3,1,0]);const black=new TextureImage();black.width=black.height=8;black.depth=1;black.data_type="float32";black.color_space=2;const b=new Float32Array(256);for(let i=0;i<64;i++){if(authoredSource)b.set([.08,.16,.32,1],i*4);else b[i*4+3]=1;}black.source=b.buffer;scene.lights.environment=Texture.from(black);
    const mir=new StandardMaterial();mir.diffuse_color.set(1,1,1,1);mir.metallic_factor=1;mir.roughness_factor=.002;
    const mirror=Mesh.from(new BoxGeometry(11,9,.2),mir);mirror.position.set(0,0,-.1);mirror.castShadow=false;scene.add(mirror);
    if(authoredSource){
      // A real offscreen Lambert receiver on only one half of the mirror's
      // reflection domain. Other world rays genuinely escape to the map.
      const diffuse=new StandardMaterial();diffuse.diffuse_color.set(.5,.5,.5,1);diffuse.specular_factor=0;diffuse.roughness_factor=0;
      const wall=Mesh.from(plane("authored-sun-offscreen-lambert",2.7,4.5),diffuse);wall.position.set(2.7,0,6);wall.castShadow=true;scene.add(wall);
    }else{
    const mat=portalMaterial(true);const panel=Mesh.from(new Geometry({sourceId:"r030-offscreen-directional-portal",indices:new Uint16Array([0,1,2,0,2,3]),attributes:[
      {semantic:"position",data:new Float32Array([-5.8,-4.5,0,5.8,-4.5,0,5.8,4.5,0,-5.8,4.5,0]),componentCount:3},
      {semantic:"normal",data:new Float32Array([0,0,1,0,0,1,0,0,1,0,0,1]),componentCount:3},
      {semantic:"uv0",data:new Float32Array([0,0,1,0,1,1,0,1]),componentCount:2}
    ]}),mat);panel.position.set(0,0,6);panel.castShadow=false;scene.add(panel);
    }

  }else{
    const scene=new Scene();ctx.scene=scene;scene.physical_environment.setSource("physical");
    scene.physical_environment.setSun([0.16,0.05,-0.985],[9,9,9]);scene.physical_environment.setSkyLuminanceScale(0.05);
    const mir=new StandardMaterial();mir.diffuse_color.set(1,1,1,1);mir.metallic_factor=1;mir.roughness_factor=0.002;
    const mirror=Mesh.from(new BoxGeometry(11,9,0.2),mir);mirror.position.set(0,0,-0.1);mirror.castShadow=false;scene.add(mirror);
    const mask=new StandardMaterial();mask.diffuse_color.set(0.6,0.04,0.04,1);mask.emissive_factor.set(2.0,0.01,0.01);mask.roughness_factor=0.8;
    alphaTex=await authoredTexture("base-color-srgb",(x,y,size)=>[255,255,255,x<size/2?255:0],32);
    mask.texture_albedo=alphaTex;mask.transparency_mode=TransparencyMode.AlphaTested;mask.alpha_cutoff=0.5;mask.draw_side=DrawSide.Double;
    const panel=Mesh.from(plane("r214-exact-mirror-mask",5.8,4.5),mask);panel.position.set(0,0,6);panel.castShadow=true;scene.add(panel);
    const back=new StandardMaterial();back.diffuse_color.set(0.03,0.7,0.03,1);back.emissive_factor.set(0.01,2.0,0.01);back.roughness_factor=0.8;
    const wall=Mesh.from(plane("r214-exact-mirror-wall",7,6),back);wall.position.set(0,0,7.5);wall.castShadow=true;scene.add(wall);

  }
  const scene=ctx.scene;
  const camera=new PerspectiveCamera({aspect:W/H,fov:45,near:.1,far:100});camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:0});camera.update();
  const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});
  // A single frozen actual source phase only for this diagnostic cohort.
  HybridReflectionsRuntime.prototype.prepare=function(input){this.submittedPhase=23;const ok=originalPrepare.call(this,input);if(capture)capture.extent=this.lastExtentAdmissionReceipt;return ok;};
  HybridReflectionsRuntime.prototype.encode=function(encoder){
   const prior=active;active=this;const set=this.pending?.set,begin=encoder.beginComputePass.bind(encoder);
   encoder.beginComputePass=desc=>{
    if(capture&&set&&desc?.label==="Refl/Denoise"&&!capture.raw){
      const rawBytes=set.capacity.tracePixels*8,chunkBytes=set.capacity.ordinaryChunks*16;
      capture.raw=rawCopy(device,encoder,[[set.rawAndAux,rawBytes],[set.args,chunkBytes,REFL_CHUNK64_ARGS_OFFSET],[set.counts,4,REFL_MEDIUM_PENDING_OFFSET],...(capture.pointBuffer?[[capture.pointBuffer,16]]:[])]);
    }return begin(desc);
   };
   try{const product=originalRefl.call(this,encoder);if(capture)capture.optical={route:product.opticalWorldRoute,core8Required:product.opticalCore8Required};return product;}finally{if(capture)capture.receipt=this.lastSharedTransportReceipt;encoder.beginComputePass=begin;active=prior;}
  };
  GiDynamicLocalShadow.prototype.prepareCustom=function(command,input){
   const plan=originalLocal.call(this,command,input);
   if(plan&&insideShared&&capture&&!capture.source&&!sourcePending){sourcePending=this.diagnosticResources;}
   if(!plan||!insideShared||!capture||!pointPipe)return plan;
   const local=this,frameCapture=capture;
   return {...plan,encode(pass){
     const prior=local.diagnosticAlphaReplay;
     local.diagnosticAlphaReplay=(cmd,actualPass,e)=>{
       prior?.(cmd,actualPass,e);if(!e.admitted)return;
       frameCapture.pointBuffer??=device.createBuffer({size:16,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
       actualPass.setPipeline(pointPipe);actualPass.setBindGroup(0,device.createBindGroup({layout:pointPipe.getBindGroupLayout(0),
         entries:[e.alphaArgs,e.alphaRequests,e.alphaState,frameCapture.pointBuffer].map((buffer,binding)=>({binding,resource:{buffer}}))}));actualPass.dispatchWorkgroups(1);
     };
     try{plan.encode(pass);}finally{local.diagnosticAlphaReplay=prior;}
   }};
  };
  SecondaryTransport.prototype.encode=function(command,input,borrowed){
   const set=active?.pending?.set,own=!!(capture&&set&&input.consumerDomain==="reflection");
   if(!own)return originalShared.call(this,command,input,borrowed);
   const first=!capture.primary;
   if(first){
     const count=input.count;
     capture.primary=rawCopy(device,command.gpu_encoder,[[input.primaryArgs,16],[input.primaryHits,count*GI_SCENE_HIT_BYTES],[input.primaryExactMaterials,count*GI_SECONDARY_MATERIAL_BYTES],[input.primaryRays,count*GI_SCENE_RAY_BYTES],[input.primaryOrigins,count*16],[set.hitWorkBuf,count*32]]);
     capture.sourceProfile={environmentSource:input.environmentSource,directEnvironment:input.directEnvironment,runtime:input.physical!==null,authoredMap:input.authoredEnvironment!==null};
     capture.primaryStorage={aliasedHits:input.primaryHits===borrowed?.hits,aliasedMaterial:input.primaryExactMaterials===borrowed?.exactMaterials,reflectionLegacySidecarBytes:set.hlSecondary?.size??0,aliasedPrimaryRay:input.primaryRays===borrowed?.rays[0],reflectionHitWorkBytes:set.hitWorkBuf.size,commonHitBytes:input.primaryHits.size,commonMaterialBytes:input.primaryExactMaterials.size,count};
     capture.query={hasAlphaTestedGeometry:input.query.hasAlphaTestedGeometry,hasAlphaTestedShadowCasters:input.query.hasAlphaTestedShadowCasters,standalone:input.query.standaloneTraceReady,fullMaterials:!!input.worldQuery.fullMaterials,coverageMaterials:!!input.worldQuery.coverageMaterials,primaryLegacyStatus:input.primaryLegacyStatus.size};
     capture.waves=[];
   }
   const oldBegin=command.beginComputePass.bind(command);insideShared=first&&(!directional||authoredSource);let wave=0;
   command.beginComputePass=(desc,...rest)=>{
    if(sourcePending&&capture&&!capture.source&&desc?.label==="Shared secondary compact physical continuation"){
      const x=sourcePending;capture.source=rawCopy(device,command.gpu_encoder,[[x.args,16],[x.requests,x.requests.size],[x.results,x.results.size]]);sourcePending=null;
    }
    if(first&&!directional&&borrowed&&desc?.label==="Shared secondary actual outgoing response"){
      const i=(wave+(input.primaryRays===borrowed.rays[0]?1:0))&1;wave++;
      const n=input.count;
      capture.waves.push(rawCopy(device,command.gpu_encoder,[[borrowed.args[i],16],[borrowed.maps[i],n*4],[borrowed.hits,n*GI_SCENE_HIT_BYTES],[borrowed.exactMaterials,n*input.materials.secondaryRecordBytes],[borrowed.rays[i],n*GI_SCENE_RAY_BYTES]]));
    }
    return oldBegin(desc,...rest);
   };
   try{
     const result=originalShared.call(this,command,{...input,frameIndex:23,gateActualCountClear:mode??true},borrowed);
     if(first){capture.reason=result.reason;capture.clearMode=result.clearMode;
       if(result.encoded&&result.outgoing){
         capture.outgoing=rawCopy(device,command.gpu_encoder,[[result.outgoing,input.count*16]]);
         if(result.paths&&borrowed){capture.pathStride=result.paths.size/borrowed.capacity/4;capture.pathFinal=rawCopy(device,command.gpu_encoder,[[result.paths,input.count*capture.pathStride*4]]);}
       }}
     return result;
   }finally{insideShared=false;sourcePending=null;command.beginComputePass=oldBegin;}
  };
  await renderer.prepare(scene);
  const deadline=performance.now()+(directional?75000:70000);
  while(performance.now()<deadline){
   const serial=renderer.frame_count;capture={primary:null,outgoing:null,source:null,raw:null,receipt:null,reason:null,clearMode:null};
   while(renderer.frame_count===serial&&performance.now()<deadline){renderer.render(view);await pause(4);}
   if(renderer.frame_count===serial){
    const query=renderer.worldStates.get(scene)?.worldQuery;
    throw new Error("Current reflection startup frame not admitted: "+JSON.stringify({frames,inline:!!query?.activeInlineQuery,worldReady:!!query?.activeInlineQuery?.shadowInlineReady,startup:renderer.startup,last,reason:capture.reason}));
   }
   await device.queue.onSubmittedWorkDone();frames++;check(errors.length===0,"GPU errors: "+errors.join(";"));
   if(capture.extent){
     const e=capture.extent;check(e.allocatedChunkSize>=e.retainedChunkSize,"Retained compatible reflection extent shrank during a current source transition");
     if(e.currentAdmitted===0){
       check(!capture.primary&&!capture.outgoing&&(!capture.receipt||capture.receipt.encodedChunks===0),"No admitted current source must never encode a shared optical chunk");
       check(capture.optical?.core8Required&&capture.optical.route!=="cwbvh","Cold actual exact world route must not claim the complete current optical product");
       extentEvidence.push({frames,phase:"current-source-pending",...e,optical:capture.optical,receipt:capture.receipt});
     }
     if(capture.receipt?.encodedChunks>0){
       check(Math.min(capture.receipt.effectiveChunkSize,e.rayQueueCapacity)<=e.currentAdmitted&&capture.receipt.effectiveChunkSize<=e.allocatedChunkSize,"Actual ready reflection used nonadmitted extent");
       extentEvidence.push({frames,phase:"current-source-ready",...e,optical:capture.optical,receipt:capture.receipt});
     }
   }
   if(capture.receipt?.coldSkippedChunks>0&&capture.receipt.encodedChunks===0&&capture.raw){
     check(!capture.primary&&!capture.outgoing,"cold common solver must skip actual discarded primary production");
     const [,args,pending]=unpack(capture.raw,await mapped(capture.raw));
     let actualQueued=0;for(let i=0;i<Math.min(args.length/4,capture.receipt.coldSkippedChunks);i++)actualQueued+=args[i*4+3];
     check(pending[0]>=actualQueued,"cold reflection must preserve actual world demand and publish real pending per queued lane");
     coldEvidence.push({frames,actualQueued,pending:pending[0],receipt:capture.receipt});
   }
   if(!capture.primary||!capture.outgoing||!capture.raw||!capture.receipt||capture.receipt.encodedChunks===0||capture.receipt.unresolvedChunks!==0){
     last={frames,receipt:capture.receipt,reason:capture.reason,startup:renderer.startup?.lastOpticalReceipt};cleanup(capture);continue;
   }
   const [primary,outgoing,source,raw]=await Promise.all([mapped(capture.primary),mapped(capture.outgoing),capture.source?mapped(capture.source):null,mapped(capture.raw)]);
   const [rawWords,args,pending,pointProof]=unpack(capture.raw,raw),physical=primaryStats(unpack(capture.primary,primary),outgoing,source?unpack(capture.source,source):null,directional);
   if(capture.pointBuffer){capture.pointBuffer.destroy();capture.pointBuffer=null;}
   if(!directional)physical.direct.truePointReplay=pointProof?Array.from(pointProof):null;
   let debt=null;
   if(capture.pathFinal){
     const pw=await mapped(capture.pathFinal),ow=new Float32Array(outgoing.buffer,outgoing.byteOffset,outgoing.length);
     const rows=unpack(capture.primary,primary)[0][3],actualStride=capture.pathStride;
     const lastWave=new Map(),waves=[];
     for(const w of capture.waves??[]){
       const data=unpack(w,await mapped(w)),[args,map,hits,mat,rays]=data,n=args[3],mstride=mat.length/map.length;
       const summary={count:n,hitKinds:{},matKinds:{}};const mf=new Float32Array(mat.buffer,mat.byteOffset,mat.length),rf=new Float32Array(rays.buffer,rays.byteOffset,rays.length),hf=new Float32Array(hits.buffer,hits.byteOffset,hits.length);
       for(let lane=0;lane<n;lane++){const row=map[lane],hk=hits[lane*48],mk=mat[lane*mstride+15],status=mf[lane*mstride+23];
         summary.hitKinds[hk]=(summary.hitKinds[hk]??0)+1;summary.matKinds[mk+"/"+status]=(summary.matKinds[mk+"/"+status]??0)+1;
         if(ow[row*4+3]!==2)lastWave.set(row,{wave:waves.length+1,hit:hk,instance:hits[lane*48+1],flags:hits[lane*48+3],material:mk,status,geometric:Array.from(hf.slice(lane*48+24,lane*48+28)),normal:Array.from(mf.slice(lane*mstride+8,lane*mstride+12)),direction:Array.from(rf.slice(lane*12+4,lane*12+7))});
       }
       waves.push(summary);
     }
     const counts={},examples={};for(let row=0;row<rows;row++)if(ow[row*4+3]!==2){const i=row*actualStride;const last=lastWave.get(row);const key=[pw[i],pw[i+2],last?.wave,last?.hit,last?.material,last?.status].join("/");counts[key]=(counts[key]??0)+1;examples[key]??={row,state:Array.from(pw.slice(i,i+4)),last};}
     debt={counts,examples,waves};
   }
   check(capture.primaryStorage.aliasedHits&&capture.primaryStorage.aliasedMaterial&&capture.primaryStorage.aliasedPrimaryRay&&capture.primaryStorage.reflectionLegacySidecarBytes===0,"Shared reflection retained duplicate primary Native storage");
   const roi=await readRegion(device,target,W,H);const chunkCounts=Array.from({length:args.length/4},(_,i)=>args[i*4+3]);
   last={frames,...physical,roi,pending:pending[0],coldEvidence,extentEvidence,receipt:capture.receipt,primaryStorage:capture.primaryStorage,clearMode:capture.clearMode,query:capture.query,debt,chunkCounts,giEnabled:renderer.globalIlluminationSettings.enabled};
   // A real admitted route with the same frozen seed is a decisive result.
   // No repeated stochastic frame search to hide a true C failure.
   if(authoredSource){
     const solar=authoredTrials.length===0,rawPrimary=unpack(capture.primary,primary),[a,h,m]=rawPrimary,n=a[3],mat=new Float32Array(m.buffer,m.byteOffset,m.length),ow=new Float32Array(outgoing.buffer,outgoing.byteOffset,outgoing.length);
     let escapes=0,escapeError=0,wall=0,validDirect=0,directError=0;
     const ds=source?unpack(capture.source,source)[2]:null,dr=ds?new Float32Array(ds.buffer,ds.byteOffset,ds.length):null;
     for(let i=0;i<n;i++){
       if(h[i*48]===0&&ow[i*4+3]===2){escapes++;escapeError=Math.max(escapeError,Math.abs(ow[i*4]-.08),Math.abs(ow[i*4+1]-.16),Math.abs(ow[i*4+2]-.32));}
       if(h[i*48]!==1)continue;wall++;
       if(solar&&dr&&dr[i*4+3]===1){
         const mi=i*24,nl=Math.max(0,-mat[mi+10]);const want=[3,1,0].map((v,k)=>v*mat[mi+k]*nl/Math.PI);
         if(want[0]>.01){validDirect++;directError=Math.max(directError,...want.map((v,k)=>Math.abs(v-dr[i*4+k])));}
       }
     }
     const row={...last,solar,sourceProfile:capture.sourceProfile,escapes,escapeError,wall,validDirect,directError};
     check(capture.sourceProfile.environmentSource==="authored"&&capture.sourceProfile.authoredMap&&capture.sourceProfile.directEnvironment===solar&&capture.sourceProfile.runtime===solar,"Actual authored source profile incorrect: "+JSON.stringify(row));
     check(escapes>=100&&escapeError<.002&&wall>=100,"Actual authored sky map/geometry escape failed: "+JSON.stringify(row));
     if(solar)check(validDirect>=100&&directError<.004,"Actual authored directional irradiance/visibility failed: "+JSON.stringify(row));
     else check(!source,"Disabled authored Sun must not create a source visibility pass in no-local scene");
     authoredTrials.push(row);
     if(solar){scene.physical_environment.setSolarEnabled(false);continue;}
     return {ok:true,scope:"Actual shared Reflection authored sky map + exact directional Sun and disabled negative; same source geometry and fixed phase",trials:authoredTrials,gpuErrors:errors};
   }
   if(directional){
     const final=await readCenter(device,target,W,H);last.final=final;check(physical.matched>=100&&physical.matched===physical.geometryResolved&&physical.maxError<.0002&&physical.rangeR[1]-physical.rangeR[0]>.01&&pending[0]===0&&final[2]>.12&&final[2]>final[0],"Current directional product failed: "+JSON.stringify(last));
     return {ok:true,...last,gpuErrors:errors};
   }
   check(physical.geometryResolved>100&&physical.alphaAccepted>0&&physical.red>0&&physical.green>0&&physical.sourceIdentities.length>=2&&physical.direct.alphaCandidates>0&&physical.direct.alphaResolved===physical.direct.alphaCandidates&&pending[0]===0&&roi.left.r>roi.left.g*1.3&&roi.right.g>roi.right.r*1.3,"Current physical alpha product failed: "+JSON.stringify(last));
   check(pointProof&&pointProof[0]>=physical.direct.alphaCandidates&&pointProof[1]===0&&pointProof[2]>0&&pointProof[3]>0,
     "Actual admitted local MASK rays must use true point marker, with covered and rejected results: "+JSON.stringify(last));
   if(mode===null){mode=false;continue;}
   check(capture.clearMode===(mode?"actual-count":"admitted-capacity"),"Current source count-clear ablation absent: "+JSON.stringify(last));
   check(chunkCounts[0]>0&&chunkCounts.slice(1).some(x=>x===0),"Actual nonempty→empty chunk proof absent: "+JSON.stringify(last));
   trials.push({raw:rawWords,physical:last});if(trials.length===2)mode=true;
   if(trials.length===3){
    const mismatch=(a,b)=>a.reduce((n,v,i)=>n+Number(v!==b[i]),0);
    const aa=mismatch(trials[0].raw,trials[1].raw),ab=mismatch(trials[0].raw,trials[2].raw);
    check(aa===0&&ab===0,"Actual same-phase full raw A/A/B differed: "+JSON.stringify({aa,ab,trials:trials.map(x=>x.physical)}));
    return {ok:true,aa,ab,rawWords:rawWords.length,trials:trials.map(x=>x.physical),gpuErrors:errors};
   }
  }
  throw new Error("Current shared reflection profile did not qualify: "+JSON.stringify(last));
 }finally{
  HybridReflectionsRuntime.prototype.encode=originalRefl;HybridReflectionsRuntime.prototype.prepare=originalPrepare;SecondaryTransport.prototype.encode=originalShared;GiDynamicLocalShadow.prototype.prepareCustom=originalLocal;
  cleanup(capture);if(device&&originalCreate)device.createBuffer=originalCreate;target?.destroy();renderer.destroy();if(alphaTex)releaseFixtureTexture(alphaTex);
 }
}

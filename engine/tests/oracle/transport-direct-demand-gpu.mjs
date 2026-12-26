/** TRANSPORT C: actual hybrid deterministic + stochastic direct consumer,
 * fixed per-view source/phase and old/full vs skip selector. The Smooth
 * punctual is a real authored finite source; no forced request or mock work. */
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import {NativeSurface} from "../../.test-dist/render/surface/NativeSurface.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { setInternalLightRadiometry } from "../../.test-dist/light/InternalLightRadiometry.js";
import { armCaptureOverrides,clearCaptureOverrides } from "../../.test-dist/devtools/CaptureOverrides.js";
import { readTransportDirectDemandReceiptGpu } from "./transport-direct-estimator-gpu.mjs";
import { evaluationImageKernels } from "./texture-fixture.mjs";

export async function runTransportDirectDemandGpuOracle(){
 const W=192,H=128,PHASES=8,errors=[],failures=[],rows=[],deadline=performance.now()+75000;
 const check=(ok,msg)=>{if(!ok)failures.push(msg);};
 const scene=new Scene();scene.physical_environment.setSun([0,-1,0],[0,0,0]);scene.physical_environment.setSkyLuminanceScale(.001);
 const mat=new StandardMaterial();mat.diffuse_color.set(.45,.45,.45,1);mat.roughness_factor=.85;mat.metallic_factor=0;mat.specular_factor=0;
 const floor=Mesh.from(new BoxGeometry(1,1,1),mat);floor.position.set(0,-.5,0);floor.localTransform.scale.set(12,1,12);floor.updateMatrices();scene.add(floor);
 const broad=new PointLight();broad.position.set(0,4,0);broad.color.setRGB(1,.8,.6);broad.intensity=150;broad.distance=0;broad.radius=.1;broad.casts_shadow=false;broad.updateMatrices();broad.notifyChanged();scene.add(broad);
 const local=new PointLight();local.position.set(-1.5,1.1,0);local.color.setRGB(.3,.7,1);local.intensity=70;local.distance=1.65;local.radius=.15;local.casts_shadow=false;setInternalLightRadiometry(local,{kind:"quadratic-smooth",smooth:.6});local.updateMatrices();local.notifyChanged();scene.add(local);
 const context=new OffscreenCanvas(W,H).getContext("webgpu");
 const renderer=new Renderer({enableVsm:false,enablePhysicalEnvironment:true,ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false},globalIllumination:{enabled:false},autoExposure:false,fixedExposure:1,renderScale:1,imageTextureKernels:await evaluationImageKernels(),requiredLimits:{maxStorageBuffersPerShaderStage:16}});
 let device,readPipeline,historyReadPipeline;const targets=[],encoded=new WeakMap(),accepted=new WeakMap(),originalResolve=NativeSurface.prototype.encodeDeferredResolve;
 const state=v=>renderer.viewStates.get(v),surface=v=>state(v).surface;
 function makeView(){
   const camera=new PerspectiveCamera({aspect:W/H,near:.1,far:30});camera.fovDegrees=50;camera.position.set(0,3.5,5.5);camera.lookAt({x:0,y:0,z:0});camera.update();
   const target=device.createTexture({size:[W,H],format:"bgra8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC});targets.push(target);
   return renderer.createView({scene,camera,target,renderScale:1,temporal:false,jitter:false,fixedExposure:1});
 }
 async function frame(view,old){
   armCaptureOverrides(old?["revert.transport-direct-demand-skip"]:[]);
   const start=state(view)?.frameCount??0,startGlobal=renderer.frame_count,frameDeadline=Math.min(deadline,performance.now()+15000);
   if(state(view)?.surface)encoded.delete(surface(view));
   while((state(view)?.frameCount??0)===start){
     if(performance.now()>frameDeadline)throw Error("actual hybrid frame timeout "+renderer._lastFrameDeferral);
     renderer.render(view,1/60);
     if((state(view)?.frameCount??0)===start)await new Promise(r=>setTimeout(r,10));else {let timer;try{await Promise.race([device.queue.onSubmittedWorkDone(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("actual hybrid GPU fence timeout")),Math.max(1,frameDeadline-performance.now()));})]);}finally{clearTimeout(timer);}}
   }
   if(state(view).frameCount!==start+1||renderer.frame_count!==startGlobal+1)throw Error("actual View/global accepted clock mismatch");
   accepted.set(view,{globalFrame:startGlobal,viewFrame:start,phase:Math.max(0,start-state(view).samplePhaseBase)});
 }
 function witness(view,old){
   const v=state(view),s=v?.surface,r=s?.deferredLighting?.lastDirectDemandReceipt,clock=accepted.get(view),actual=s&&encoded.get(s);
   const expected=clock?.phase;
   return {ready:!!r?.active&&r.hybrid&&r.detProducer&&!r.allStoch&&r.revertDemandSkip===old&&r.commandId!==null&&r.frameIndex===expected&&
      !!actual&&actual.commandId===r.commandId&&actual.phase===expected&&actual.globalFrame===clock?.globalFrame&&s.currentFrameIndex===clock?.globalFrame&&v.frameCount===clock?.viewFrame+1,
     expected,clock,actual,surfaceFrame:s?.currentFrameIndex,receipt:r?{...r,buffer:!!r.buffer}:null};
 }
 async function readLocal(texture){
   const b=device.createBuffer({size:W*H*16,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
   const stage=device.createBuffer({size:W*H*16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
   try{const e=device.createCommandEncoder(),p=e.beginComputePass();p.setPipeline(readPipeline);p.setBindGroup(0,device.createBindGroup({layout:readPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:texture.createView()},{binding:1,resource:{buffer:b}}]}));p.dispatchWorkgroups(Math.ceil(W/8),Math.ceil(H/8));p.end();e.copyBufferToBuffer(b,0,stage,0,b.size);device.queue.submit([e.finish()]);await stage.mapAsync(GPUMapMode.READ);const data=new Float32Array(stage.getMappedRange().slice(0));stage.unmap();return data;}finally{b.destroy();stage.destroy();}
 }
 async function capture(view,old){
   const s=surface(view),w=witness(view,old);if(!w.ready)throw Error("actual current View demand route missing "+JSON.stringify(w));
   const r=await readTransportDirectDemandReceiptGpu(device,s,w.expected,old);
   const product=s.lastProducts?.deferredLocalDirect;if(!product||product.width!==W||product.height!==H)throw Error("actual local product missing");
   return {r,raw:await readLocal(product)};
 }
 // Read the actual currently active local-estimator history by a diagnostic
 // storage copy, not altered renderer data or an extra history update.
 async function readHistory(view){
   const owner=surface(view).deferredLighting,src=(owner.megaV2Ping&1)?owner.megaV2HistB:owner.megaV2HistA;
   if(!src||!owner.megaV2HistoryValid)throw Error("actual active local history unavailable");
   if(!historyReadPipeline){historyReadPipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:`@group(0) @binding(0) var<storage,read> src:array<u32>;@group(0) @binding(1) var<storage,read_write> dst:array<u32>;@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){if(id.x<arrayLength(&src)){dst[id.x]=src[id.x];}}`})}});}
   const tmp=device.createBuffer({size:src.size,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC}),stage=device.createBuffer({size:src.size,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
   try{const e=device.createCommandEncoder(),p=e.beginComputePass();p.setPipeline(historyReadPipeline);p.setBindGroup(0,device.createBindGroup({layout:historyReadPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:src}},{binding:1,resource:{buffer:tmp}}]}));p.dispatchWorkgroups(Math.ceil(src.size/256));p.end();e.copyBufferToBuffer(tmp,0,stage,0,src.size);device.queue.submit([e.finish()]);await stage.mapAsync(GPUMapMode.READ);const words=new Uint32Array(stage.getMappedRange().slice(0));stage.unmap();return {words,staticFrames:owner.megaV2StaticFrames,preExposure:owner.megaV2LastPreExposure,topology:owner.megaV2LastTopologyRevision,lightRevision:owner.megaV2LastLightRevision};}finally{tmp.destroy();stage.destroy();}
 }
 try{
   NativeSurface.prototype.encodeDeferredResolve=function(encoder,resolve){encoded.set(this,{commandId:resolve?.command?.id??null,phase:resolve?.frameIndex??null,globalFrame:this.currentFrameIndex});return originalResolve.call(this,encoder,resolve);};
   await renderer.initialize({context});device=renderer.device;device.addEventListener("uncapturederror",e=>errors.push(String(e.error?.message??e)));
   renderer.devtools.setMode("off");renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;renderer.resize(W,H);await renderer.prepare(scene);
   readPipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:`@group(0) @binding(0) var src:texture_2d<f32>;@group(0) @binding(1) var<storage,read_write> dst:array<vec4f>;@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) p:vec3u){let d=textureDimensions(src);if(all(p.xy<d)){dst[p.y*d.x+p.x]=textureLoad(src,vec2i(p.xy),0);}}`})}});
   // A completed global renderer frame is not a current receipt for this
   // particular View. Both independent View owners must actually publish
   // their own deterministic producer at the same accepted source phase.
   const a=makeView(),b=makeView();let warmPairs=0,postResetPairs=0;
   async function readyPair(afterReset){
     let last;
     for(let i=0;i<20;i++){
       await frame(a,true);await frame(b,true);
       if(afterReset)postResetPairs++;else warmPairs++;
       const wa=witness(a,true),wb=witness(b,true);last={wa,wb};
       if(wa.ready&&wb.ready&&wa.expected===wb.expected)return;
       await new Promise(r=>setTimeout(r,50));
     }
     throw Error("paired actual current-source route not ready "+JSON.stringify(last));
   }
   await readyPair(false);
   renderer.invalidateTemporalHistory();
   // The reset can trigger a bootstrap/partial frame with no actual direct
   // encode. Do not consume its stale prior receipt. Prepare both with the
   // same old route, then prove exact active history before switching.
   await readyPair(true);
   const initialA=await capture(a,true),initialB=await capture(b,true),ha=await readHistory(a),hb=await readHistory(b);
   const sameInitialBits=initialA.r.bits.length===initialB.r.bits.length&&initialA.r.bits.every((x,i)=>x===initialB.r.bits[i]);
   const sameInitialHistory=ha.words.length===hb.words.length&&ha.words.every((x,i)=>x===hb.words[i])&&ha.staticFrames===hb.staticFrames&&ha.preExposure===hb.preExposure&&ha.topology===hb.topology&&ha.lightRevision===hb.lightRevision;
   const sameInitialOutput=initialA.raw.every((x,i)=>x===initialB.raw[i]);
   if(!sameInitialBits||!sameInitialHistory||!sameInitialOutput)throw Error("actual A/A histories or product differ before B "+JSON.stringify({sameInitialBits,sameInitialHistory,sameInitialOutput,frame:initialA.r.frameIndex,warmPairs,postResetPairs}));
   const phaseBase=Math.max(0,state(a).frameCount-state(a).samplePhaseBase);
   if(phaseBase!==Math.max(0,state(b).frameCount-state(b).samplePhaseBase))throw Error("local sample phase bases differ");
   for(let phase=0;phase<PHASES;phase++){
     await frame(a,true);const A=await capture(a,true);
     await frame(b,false);const B=await capture(b,false);
     const sameFrame=A.r.frameIndex===B.r.frameIndex&&A.r.frameIndex===phaseBase+phase;
     const sameBits=A.r.bits.length===B.r.bits.length&&A.r.bits.every((x,i)=>x===B.r.bits[i]);
     let changed=0,max=0,invalid=0,noDemandLit=0,demandLit=0;
     for(let i=0;i<W*H;i++){
       const demand=((A.r.bits[i>>>5]>>>(i&31))&1)!==0,at=i*4;
       if(A.raw[at+3]<0||B.raw[at+3]<0||!Number.isFinite(A.raw[at]+A.raw[at+1]+A.raw[at+2]+A.raw[at+3]+B.raw[at]+B.raw[at+1]+B.raw[at+2]+B.raw[at+3]))invalid++;
       if(Math.max(A.raw[at],A.raw[at+1],A.raw[at+2])>0){if(demand)demandLit++;else noDemandLit++;}
       for(let c=0;c<4;c++){const v=Math.abs(A.raw[at+c]-B.raw[at+c]);if(v!==0)changed++;max=Math.max(max,v);}
     }
     const {bits:ignoredA,...ar}=A.r,{bits:ignoredB,...br}=B.r;
     rows.push({phase,sameFrame,sameBits,changed,max,invalid,noDemandLit,demandLit,a:ar,b:br});
     check(sameFrame&&A.r.commandId!==B.r.commandId,"actual immutable phase identity "+phase);
     check(sameBits&&A.r.activePixels>0&&A.r.noDemandPixels>0&&A.r.positiveGroups>0&&A.r.zeroGroups>0,"actual mixed positive and zero demand group proof "+phase);
     check(noDemandLit>0&&demandLit>0,"deterministic known work present in both domains "+phase);
     check(changed===0&&invalid===0,"actual old/full vs skip local output not bitwise identical "+phase);
   }
   check(errors.length===0,errors.join("|"));
   const report={kind:"T-C actual hybrid direct demand C",phases:PHASES,phaseBase,warmPairs,postResetPairs,sameInitialBits,sameInitialHistory,sameInitialOutput,rows,failures,errors};console.log("TRANSPORT_DIRECT_DEMAND "+JSON.stringify(report));if(failures.length)throw Error(JSON.stringify(report));return report;
 }finally{NativeSurface.prototype.encodeDeferredResolve=originalResolve;clearCaptureOverrides();for(const t of targets)t.destroy();renderer.destroy();}
}


/** Real GI world & screen probe alpha-path replay. The camera sees a diffuse
 * floor from below an unbacked perforated canopy; GI rays really hit the canopy
 * or escape through its holes. Journal capture follows the actual consumer pass. */
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {Geometry} from "../../.test-dist/geometry/Geometry.js";
import {BoxGeometry} from "../../.test-dist/geometry/BoxGeometry.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {TransparencyMode,DrawSide} from "../../.test-dist/material/enums.js";
import {GPUCommandContext} from "../../.test-dist/framegraph/GPUCommandContext.js";
import {GiInlineShadowAlphaBatch} from "../../.test-dist/render/gi/GiInlineShadowAlphaBatch.js";
import {GiRenderer} from "../../.test-dist/render/gi/GiRenderer.js";
import {NativeSurface} from "../../.test-dist/render/surface/NativeSurface.js";
import {NATIVE_SURFACE_DEBUG_WORDS} from "../../.test-dist/debug/NativeSurfaceDebug.js";
import {authoredTexture,evaluationImageKernels,releaseFixtureTexture} from "./texture-fixture.mjs";

const W=160,H=112;
function canopy() {
  return new Geometry({sourceId:"r214-real-gi-canopy",indices:new Uint16Array([0,2,1,0,3,2]),attributes:[
    {semantic:"position",data:new Float32Array([-8,0,-8,8,0,-8,8,0,8,-8,0,8]),componentCount:3},
    {semantic:"normal",data:new Float32Array([0,-1,0,0,-1,0,0,-1,0,0,-1,0]),componentCount:3},
    {semantic:"uv0",data:new Float32Array([0,0,1,0,1,1,0,1]),componentCount:2}
  ]});
}
function check(ok,msg){if(!ok)throw new Error(msg);}
export async function runR214GiAlphaReplayGpu(options={}){
  const startupAudit=options?.startupAudit===true;
  const giFrames=[],surfaceFrames=[],startupRows=[],seenCommands=new Set(),scopeByRaw=new WeakMap(),rawByCommand=new WeakMap(),surfacePrepared=new WeakMap();
  let firstMark=null,firstFullFade=null;
  const originalGiPrepare=GiRenderer.prototype.prepareFrame,originalSurfacePrepare=NativeSurface.prototype.prepareFrameNow,originalRawPass=GPUCommandEncoder.prototype.beginComputePass,originalGBufferEncode=NativeSurface.prototype.encodeGBuffer;
  const renderer=new Renderer({imageTextureKernels:await evaluationImageKernels(),enableVsm:true,enablePhysicalEnvironment:true,
    autoExposure:false,fixedExposure:1,globalIllumination:{enabled:true,profile:"performance"},ambientOcclusion:{enabled:false},
    screenSpaceReflections:{enabled:false}});
  const errors=[],captures=[],plans=new WeakMap(),best={world:null,screen:null};
  let target=null,texture=null,active=false;
  const originalJournal=GiInlineShadowAlphaBatch.prototype.prepareReplayJournal;
  const originalPass=GPUCommandContext.prototype.beginComputePass;
  try{
    if(startupAudit){
      GPUCommandEncoder.prototype.beginComputePass=function(desc){const pass=originalRawPass.call(this,desc);if(desc?.label){let tags=scopeByRaw.get(this);if(!tags){tags=[];scopeByRaw.set(this,tags);}tags.push(desc.label);}return pass;};
      GiRenderer.prototype.prepareFrame=function(input){const frame=originalGiPrepare.call(this,input);rawByCommand.set(frame.command,frame.command.gpu_encoder);giFrames.push(frame);return frame;};
      NativeSurface.prototype.prepareFrameNow=function(frame){const result=originalSurfacePrepare.call(this,frame);const bits=this.settingsWords[NATIVE_SURFACE_DEBUG_WORDS.borders]>>>16;const row={serial:frame.frameIndex,command:frame.command,raw:null,giWorldCandidate:frame.giWorldCandidate,giFade:frame.giFade,encodedFade:bits/65535,encodedBits:bits};surfaceFrames.push(row);surfacePrepared.set(this,row);return result;};
      NativeSurface.prototype.encodeGBuffer=function(encoder){const row=surfacePrepared.get(this);if(row)row.raw=encoder;return originalGBufferEncode.call(this,encoder);};
    }
    await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});
    const device=renderer.device;device.addEventListener("uncapturederror",e=>errors.push(e.error.message));
    renderer.resize(W,H);renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;
    renderer.setToneMapping("neutral");
    target=device.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
    const scene=new Scene();scene.physical_environment.setSource("physical");
    scene.physical_environment.setSun([0,1,0],[8,8,8]);scene.physical_environment.setSkyLuminanceScale(0.5);
    const floorMat=new StandardMaterial();floorMat.diffuse_color.set(0.65,0.65,0.65,1);floorMat.roughness_factor=0.9;
    const floor=Mesh.from(new BoxGeometry(14,0.2,14),floorMat);floor.position.set(0,-0.1,0);scene.add(floor);
    const mask=new StandardMaterial();mask.diffuse_color.set(0.7,0.08,0.05,1);mask.roughness_factor=0.8;
    texture=await authoredTexture("base-color-srgb",(x,y,n)=>[255,255,255,(x<n/2)===(y<n/2)?255:0],32);
    mask.texture_albedo=texture;mask.transparency_mode=TransparencyMode.AlphaTested;mask.alpha_cutoff=0.5;mask.draw_side=DrawSide.Double;
    const panel=Mesh.from(canopy(),mask);panel.position.set(0,2.7,0);panel.castShadow=true;scene.add(panel);
    const camera=new PerspectiveCamera({aspect:W/H,fov:58,near:0.1,far:60});
    camera.position.set(0,1.8,3);camera.lookAt({x:0,y:0,z:0});camera.update();
    const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});
    GiInlineShadowAlphaBatch.prototype.prepareReplayJournal=function(cmd,steps){
      const journal=originalJournal.call(this,cmd,steps);
      let map=plans.get(cmd);if(!map){map=new Map();plans.set(cmd,map);}
      map.set(steps,{journal,batch:this,steps});
      return journal;
    };
    GPUCommandContext.prototype.beginComputePass=function(desc,id){
      const pass=originalPass.call(this,desc,id);
      const kind=desc?.label==="GI/World trace & apply"?"world":desc?.label==="GI/ScreenProbes"?"screen":null;
      if(active&&kind){
        const plan=plans.get(this)?.get(kind==="world"?3:4);
        if(plan){
          const end=pass.end.bind(pass),ctx=this;
          pass.end=function(){
            end();
            const bytes=plan.batch.capacity*(plan.steps+1)*16;
            const b=device.createBuffer({size:bytes+48,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
            ctx.copyBufferToBuffer(plan.journal,0,b,0,bytes);ctx.copyBufferToBuffer(plan.batch.args,0,b,bytes,48);
            captures.push({kind,b,bytes,capacity:plan.batch.capacity,steps:plan.steps});
          };
        }
      }
      return pass;
    };
    await renderer.prepare(scene);active=true;
    const deadline=performance.now()+90000;
    let frames=0;
    while(performance.now()<deadline){
      const serial=renderer.frame_count;
      while(renderer.frame_count===serial){renderer.render(view);await new Promise(r=>setTimeout(r,4));check(performance.now()<deadline,"GI replay frame timeout");}
      await device.queue.onSubmittedWorkDone();frames++;
      if(startupAudit){
        await Promise.resolve();
        const submitted=giFrames.filter(g=>g.command.submittedAtMs!=null&&!seenCommands.has(g.command));
        for(const g of submitted){seenCommands.add(g.command);const rawEncoder=rawByCommand.get(g.command),surface=surfaceFrames.filter(x=>x.raw===rawEncoder&&x.serial===g.serial).at(-1);const scopes=scopeByRaw.get(rawByCommand.get(g.command))??[];
          const row={frame:renderer.frame_count,serial:g.serial,submitMs:g.command.submittedAtMs,active:g.active,fade:g.fade,computeReady:g.computeReady,lightingResponse:g.lightingResponse,
            worldReady:renderer.globalIlluminationEvidence(scene)?.worldReady,firstFullMaterial:renderer.startup.firstFullMaterialCompletedAtMs,firstFullOptical:renderer.startup.firstFullOpticalCompletedAtMs,
            actualNativeSurface:surface?{serial:surface.serial,giWorldCandidate:surface.giWorldCandidate,giFade:surface.giFade,encodedFade:surface.encodedFade,encodedBits:surface.encodedBits,sameCommand:surface.raw===rawEncoder}:null,
            receipt:renderer.startup.lastOpticalReceipt,actualGIResolve:scopes.includes("Opaque deferred/GI half-res resolve"),actualDeferredEnv:scopes.includes("Opaque deferred/GI & environment")};startupRows.push(row);
          if(row.firstFullOptical!=null&&!firstMark)firstMark=row;
          if(startupRows.length<=20 || (firstMark===row))console.log("R112_GI_ACTUAL "+JSON.stringify(row));
          if(g.active&&g.fade===1&&row.actualDeferredEnv&&row.actualNativeSurface?.encodedBits===65535&&!firstFullFade)firstFullFade=row;
        }
      }
      check(errors.length===0,"GPU validation errors "+errors.join(";"));
      for(const c of captures.splice(0)){
        await c.b.mapAsync(GPUMapMode.READ);
        const u=new Uint32Array(c.b.getMappedRange()),base=c.bytes/4,requested=u[base+8],overflow=u[base+9],count=requested-overflow,remainingHigh=u[base+3],remaining=u[base+10];
        const report={count,requested,overflow,remaining,remainingHigh,capacity:c.capacity,phases:0,hit:0,miss:0,unresolved:0,unfinished:0,multiPhase:0};
        for(let j=0;j<Math.min(count,c.capacity);j++){
          const b=j*(c.steps+1)*4,mask=u[b+1],state=u[b+3];
          if(state!==0)report.unfinished++;
          let phases=0;
          for(let s=0;s<c.steps;s++)if(mask&(1<<s)){
            phases++;const ord=u[b+4+s*4+1];if(ord===0xffffffff)report.miss++;
            else if(ord===0xfffffffe)report.unresolved++;else report.hit++;
          }
          report.phases+=phases;if(phases>1)report.multiPhase++;
        }
        c.b.unmap();c.b.destroy();
        if(count>0&&report.phases>0&&(!best[c.kind]||report.count>best[c.kind].count))best[c.kind]=report;
      }
      const a=best.world,b=best.screen;
      if(a&&b&&a.count>0&&b.count>0&&a.hit+b.hit>0&&a.miss+b.miss>0){
        for(const [key,r] of Object.entries(best))check(r.count===r.requested&&r.overflow===0&&r.remaining===0&&r.remainingHigh===0&&r.unfinished===0&&r.unresolved===0&&r.phases>=r.count,
          "Native GI replay incomplete "+key+" "+JSON.stringify(r));
        if(!startupAudit)return {ok:true,frames,...best,gpuErrors:errors};
        if(firstMark&&firstFullFade){
          const early=!!(firstMark&&firstFullFade&&firstMark.serial<firstFullFade.serial&&firstMark.active&&firstMark.fade<1&&firstMark.actualDeferredEnv&&firstMark.actualNativeSurface?.encodedBits<65535&&firstMark.actualNativeSurface?.sameCommand);
          check(!early && firstMark.serial>=firstFullFade.serial && firstMark.actualGIResolve && firstMark.actualNativeSurface?.encodedBits===65535 && firstMark.actualNativeSurface.sameCommand, "first complete optical mark lacks actual full GI consumption "+JSON.stringify({firstMark,firstFullFade}));
          check(firstMark.receipt?.complete && firstMark.receipt.frameIndex===firstMark.serial && firstMark.receipt.consumed.includes("gi"), "missing fenced current GI receipt");
          return {ok:true,frames,...best,gpuErrors:errors,startupAudit:{firstMark,firstFullFade,observedPrematureFullOptical:early,gateClosed:true,rows:startupRows}};
        }
      }
    }
    throw new Error("Production GI alpha replay controls not established: "+JSON.stringify(best));
  }finally{
    active=false;GiInlineShadowAlphaBatch.prototype.prepareReplayJournal=originalJournal;GPUCommandContext.prototype.beginComputePass=originalPass;
    GiRenderer.prototype.prepareFrame=originalGiPrepare;NativeSurface.prototype.prepareFrameNow=originalSurfacePrepare;GPUCommandEncoder.prototype.beginComputePass=originalRawPass;NativeSurface.prototype.encodeGBuffer=originalGBufferEncode;
    for(const c of captures)c.b.destroy();target?.destroy();renderer.destroy();if(texture)releaseFixtureTexture(texture);
  }
}

async function checkFrameZeroAndAbort(){
  const renderer=new Renderer({enableVsm:false,enablePhysicalEnvironment:false,autoExposure:false,fixedExposure:1,globalIllumination:{enabled:false},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false}});
  let target=null,otherTarget=null;const errors=[];const original=GPUCommandContext.prototype.encodeCompiledGraph;let abort=true,abortedCommand=null;
  try{
    await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});renderer.resize(W,H);renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;const d=renderer.device;d.addEventListener("uncapturederror",e=>errors.push(e.error.message));
    const createScene=()=>{const scene=new Scene(),m=new StandardMaterial();m.diffuse_color.set(.5,.5,.5,1);scene.add(Mesh.from(new BoxGeometry(1,1,1),m));return scene;};const scene=createScene(),other=createScene(),camera=new PerspectiveCamera({aspect:W/H,fov:58,near:.1,far:60});camera.position.set(0,0,4);camera.lookAt({x:0,y:0,z:0});camera.update();
    const tex=()=>d.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});target=tex();otherTarget=tex();const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false}),replacement=renderer.createView({scene:other,camera,target:otherTarget,fixedExposure:1,temporal:false});await renderer.prepare(scene);await renderer.prepare(other);
    GPUCommandContext.prototype.encodeCompiledGraph=function(compiled,bindings){const v=original.call(this,compiled,bindings);if(abort&&bindings.startupOpticalReceipt){abort=false;abortedCommand=this;throw Error("R112 injected completed-graph abort");}return v;};
    const deadline=performance.now()+45000;let caught=false;while(abort&&performance.now()<deadline){try{renderer.render(view);}catch(e){check(e.message.includes("R112 injected completed-graph abort"),String(e));caught=true;}await new Promise(r=>setTimeout(r,4));}check(caught&&abortedCommand?.submittedAtMs==null&&renderer.startup.firstFullOpticalCompletedAtMs===null,"aborted real command falsely completed startup");
    while(renderer.frame_count===0&&performance.now()<deadline){renderer.render(replacement);await new Promise(r=>setTimeout(r,4));}check(renderer.frame_count===1,"replacement first real frame not submitted");await d.queue.onSubmittedWorkDone();await Promise.resolve();const ev=renderer.initializationEvidence(other);check(ev.firstFullOpticalCompletedAtMs!==null&&ev.lastOpticalReceipt?.complete&&ev.lastOpticalReceipt.frameIndex===0&&ev.lastOpticalReceipt.demanded.length===0,"zero-demand replacement frame zero not certified "+JSON.stringify(ev.lastOpticalReceipt));check(!errors.length,errors.join(";"));return {abortedCommandNotSubmitted:true,replacementFrameZero:ev.lastOpticalReceipt,firstFullOptical:ev.firstFullOpticalCompletedAtMs,gpuErrors:errors};
  }finally{GPUCommandContext.prototype.encodeCompiledGraph=original;target?.destroy();otherTarget?.destroy();renderer.destroy();}
}
/** Delay only delivery of the genuine first command's fence, never GPU execution or contents. */
async function checkLateReplacementFence(){
 const renderer=new Renderer({enableVsm:false,enablePhysicalEnvironment:false,autoExposure:false,fixedExposure:1,globalIllumination:{enabled:false},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false}});
 let target=null,otherTarget=null,oldCommand=null,gated=null;const errors=[];
 const proto=GPUCommandContext.prototype,originalEncode=proto.encodeCompiledGraph,originalFence=Object.getOwnPropertyDescriptor(proto,"gpuDone");
 let release;const gate=new Promise(r=>release=r);
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});renderer.resize(W,H);renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;
  const d=renderer.device;d.addEventListener("uncapturederror",e=>errors.push(e.error.message));
  const createScene=()=>{const scene=new Scene(),m=new StandardMaterial();m.diffuse_color.set(.5,.5,.5,1);scene.add(Mesh.from(new BoxGeometry(1,1,1),m));return scene;};
  const a=createScene(),b=createScene(),camera=new PerspectiveCamera({aspect:W/H,fov:58,near:.1,far:60});camera.position.set(0,0,4);camera.lookAt({x:0,y:0,z:0});camera.update();
  const tex=()=>d.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});target=tex();otherTarget=tex();
  const first=renderer.createView({scene:a,camera,target,fixedExposure:1,temporal:false}),replacement=renderer.createView({scene:b,camera,target:otherTarget,fixedExposure:1,temporal:false});
  await renderer.prepare(a);await renderer.prepare(b);
  proto.encodeCompiledGraph=function(compiled,bindings){if(!oldCommand&&bindings.startupOpticalReceipt?.scope.scene===a)oldCommand=this;return originalEncode.call(this,compiled,bindings);};
  Object.defineProperty(proto,"gpuDone",{...originalFence,get(){const real=originalFence.get.call(this);return this===oldCommand?(gated??=real.then(()=>gate)):real;}});
  const deadline=performance.now()+45000;
  async function tick(view){const serial=renderer.frame_count;while(renderer.frame_count===serial){renderer.render(view);await new Promise(r=>setTimeout(r,4));check(performance.now()<deadline,"late replacement frame not admitted");}await d.queue.onSubmittedWorkDone();await Promise.resolve();}
  await tick(first);
  check(oldCommand?.submittedAtMs!=null&&gated&&renderer.startup.firstFullOpticalCompletedAtMs===null,"old actual command fence not held");
  await tick(replacement);
  const mark=renderer.startup.firstFullOpticalCompletedAtMs,receipt=renderer.startup.lastOpticalReceipt;
  check(mark!==null&&receipt?.complete&&receipt.frameIndex===1,"replacement did not certify its own real frame "+JSON.stringify(receipt));
  release();await gated;await Promise.resolve();check(renderer.startup.firstFullOpticalCompletedAtMs===mark&&renderer.startup.lastOpticalReceipt===receipt,"late old actual fence incorrectly certified replacement");check(!errors.length,errors.join(";"));
  return{oldActualGpuSubmitted:true,replacement:receipt,lateOldFenceRejected:true,gpuErrors:errors};
 }finally{release();proto.encodeCompiledGraph=originalEncode;Object.defineProperty(proto,"gpuDone",originalFence);target?.destroy();otherTarget?.destroy();renderer.destroy();}
}
export async function runR112FirstOpticalGiFadeGpu(){const gi=await runR214GiAlphaReplayGpu({startupAudit:true});return {...gi,frameZeroAbort:await checkFrameZeroAndAbort(),lateReplacementFence:await checkLateReplacementFence()};}

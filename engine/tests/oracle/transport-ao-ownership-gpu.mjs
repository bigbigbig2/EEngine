/** T-C4 actual 372/345 source ownership. No synthetic GI override or
 * shader replacement. Fixed same receiver; per-frame raw bounds remove
 * independent stochastic sample variation from this ownership test. */
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {BoxGeometry} from "../../.test-dist/geometry/BoxGeometry.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {decodeFloat16} from "../../.test-dist/core/Float16.js";
import {setLightingTermsCapture} from "../../.test-dist/devtools/LightingTermsCapture.js";
import {constantEnvironment} from "./reference/gi-scene-reference.mjs";
import {evaluationImageKernels} from "./texture-fixture.mjs";
const W=192,H=128,half=(u,k)=>decodeFloat16((u>>>(16*k))&65535);
export async function runTransportAoOwnershipGpuOracle(){
  const errors=[],failures=[],checks=[];
  const started=performance.now(),deadline=started+90000;
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const bounded=async(p,label,limit=deadline)=>{let timer;const ms=Math.max(1,limit-performance.now());try{return await Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("AO bounded wait "+label+" after "+Math.round(performance.now()-started)+"ms")),ms);})]);}finally{clearTimeout(timer);}};
  const stage=label=>console.log("TRANSPORT_AO_STAGE "+JSON.stringify({label,elapsedMs:Math.round(performance.now()-started)}));
  const check=(p,m)=>{if(!p)failures.push(m);};
  const scene=new Scene(),mat=new StandardMaterial(),geom=new BoxGeometry();
  mat.diffuse_color.set(.45,.45,.45,1);mat.roughness_factor=1;mat.metallic_factor=0;mat.specular_factor=0;
  const box=(sx,sy,sz,x,y,z)=>{const m=Mesh.from(geom,mat,[sx,0,0,0,0,sy,0,0,0,0,sz,0,x,y,z,1]);scene.add(m);return m;};
  box(6,.2,6,0,-.1,0);box(6,2.8,.2,0,1.4,-1.3);
  const bar=box(1.4,.06,.09,.5,.14,.1);box(.12,.3,.12,-.7,.15,-.4);
  scene.lights.environment=constantEnvironment([.5,.5,.5]);scene.physical_environment.setSource("authored");scene.physical_environment.setSolarEnabled(false);
  const renderer=new Renderer({autoExposure:false,fixedExposure:1,renderScale:1,enablePhysicalEnvironment:true,enableVsm:false,
    ambientOcclusion:{enabled:true,strength:1,radiusMeters:.35,finalValuePower:1},globalIllumination:{enabled:true,profile:"performance",contactOcclusion:0},screenSpaceReflections:{enabled:false},
    requiredLimits:{maxStorageBuffersPerShaderStage:16},imageTextureKernels:await evaluationImageKernels()});
  const context=new OffscreenCanvas(W,H).getContext("webgpu");let device,target,view,originalEncoder;let currentLabels=new Set(),encoded345=null,acceptedGlobal=-1;const pipes=new Map();
  const viewState=()=>renderer.viewStates?.get(view);
  const surface=()=>viewState()?.surface;
  async function frame(){
    const start=viewState()?.frameCount??0,startGlobal=renderer.frame_count,frameDeadline=Math.min(deadline,performance.now()+15000);
    while((viewState()?.frameCount??0)===start){
      if(performance.now()>frameDeadline)throw Error("actual AO View frame timeout "+renderer._lastFrameDeferral);
      currentLabels=new Set();encoded345=null;renderer.render(view,1/60);
      if((viewState()?.frameCount??0)===start)await sleep(10);else await bounded(device.queue.onSubmittedWorkDone(),"accepted View frame GPU fence",frameDeadline);
    }
    if(viewState().frameCount!==start+1||renderer.frame_count!==startGlobal+1)throw Error("actual AO View/global accepted clock mismatch");
    acceptedGlobal=startGlobal;
  }
  function acceptedFade(){
    const s=surface();
    return encoded345?.frame===acceptedGlobal&&s?.currentFrameIndex===acceptedGlobal?encoded345.fade:null;
  }
  async function readBuffer(src,bytes=src.size){
    const b=device.createBuffer({size:bytes,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
    try{const e=device.createCommandEncoder();e.copyBufferToBuffer(src,0,b,0,bytes);device.queue.submit([e.finish()]);await b.mapAsync(GPUMapMode.READ);const result=new Uint32Array(b.getMappedRange().slice(0));b.unmap();return result;}finally{b.destroy();}
  }
  async function readTexture(tex){
    const fmt=tex.format,dep=fmt==="depth32float",ui=fmt==="rg32uint",fp=fmt==="rgba16float",stride=ui||fp?2:1;
    if(!dep&&!ui&&!fp&&fmt!=="rgba8unorm")throw Error("actual texture format "+fmt);
    if(!pipes.has(fmt)){const type=dep?"texture_depth_2d":ui?"texture_2d<u32>":"texture_2d<f32>",write=dep?"out[i]=bitcast<u32>(v);":ui?"out[i*2u]=v.x;out[i*2u+1u]=v.y;":fp?"out[i*2u]=pack2x16float(v.xy);out[i*2u+1u]=pack2x16float(v.zw);":"out[i]=pack4x8unorm(v);";
      pipes.set(fmt,await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:"@group(0) @binding(0) var src:"+type+";@group(0) @binding(1) var<storage,read_write> out:array<u32>;@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) p:vec3u){let d=textureDimensions(src);if(any(p.xy>=d)){return;}let i=p.y*d.x+p.x;let v=textureLoad(src,vec2i(p.xy),0);"+write+"}"})}}));
    }
    const b=device.createBuffer({size:tex.width*tex.height*stride*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
    try{const e=device.createCommandEncoder(),p=e.beginComputePass(),pipe=pipes.get(fmt);p.setPipeline(pipe);p.setBindGroup(0,device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[{binding:0,resource:tex.createView()},{binding:1,resource:{buffer:b}}]}));p.dispatchWorkgroups(Math.ceil(tex.width/8),Math.ceil(tex.height/8));p.end();device.queue.submit([e.finish()]);return await readBuffer(b);}finally{b.destroy();}
  }
  async function capture(gi,ao){
    let s,p,a,t,aoTex,ready=false;
    const observed=[];
    // Actual AO mode change can temporarily enter bootstrap and re-start
    // GI's declared 4 warmup + 8 fade frames. -7 is the AO-OFF leg:
    // 377/texture absent is the correct negative, while 372 returned with
    // fade=10240,20736. Do not mistake that real fade progress for failure.
    // No raw radiometry is inspected until the first complete requested
    // route. Each pending PSO consumes wall time, not extra sample frames.
    const stageDeadline=Math.min(deadline,performance.now()+22000);
    const declaredGiWarmFade=4+8,routeTransitionAllowance=8;
    let producerFrames=0,admissionFrames=0;
    while(performance.now()<stageDeadline&&producerFrames<=declaredGiWarmFade+routeTransitionAllowance&&admissionFrames<=routeTransitionAllowance){
      await frame();s=surface();p=s.lastProducts;a=p.deferredLightingAudit;t=a.lightingTerms;aoTex=s.deferredLighting.vbaoHalfTexture;
      const labels=[...currentLabels],got345=labels.includes("Opaque deferred/GI & environment");
      const got372=labels.some(x=>/Opaque deferred\/.*(?:half-res GI|HalfGI|Half GI|GI half)/i.test(x));
      const got377=labels.includes("Opaque deferred/VBAO half-res");
      const giEvidence=gi?renderer.globalIlluminationEvidence(scene):null;
      observed.push({frame:s.currentFrameIndex,fade:acceptedFade(),producerFrames,admissionFrames,worldReady:giEvidence?.worldReady??false,terms:!!t?.buffer,ext:!!t?.extBuffer,width:t?.width,height:t?.height,got345,got372,got377,aoTex:!!aoTex,labels:labels.filter(x=>/Opaque deferred/i.test(x))});
      ready=!!t?.buffer&&!!t.extBuffer&&t.width===W&&t.height===H&&got345&&
        (gi?acceptedFade()===65535&&got372&&!!a.halfGiDiff&&!!a.halfGiMeta:acceptedFade()===0&&!got372)&&
        (ao?got377&&!!aoTex:!got377&&!aoTex);
      if(ready)break;
      // -6 raw captured actual full fade while the exact capture-only
      // "GI half-res resolve/f16/terms" PSO was still active. A complete
      // GI world is not a compiled 372 consumer. Await THIS owner entry,
      // not arbitrary extra accepted samples or a global queue.
      const owner=s.deferredLighting;
      const half=gi?owner.halfResGiTermsPipeline:null;
      let waitingPSO=false;
      if(half&&!half.pipeline){waitingPSO=true;stage("await actual 372 terms PSO");await bounded(half.ready,"372 terms PSO",stageDeadline);}
      // If 372 just became ready, the next actual frame selects true GI
      // environment profile; await only this Surface's requested PSOs.
      const envPending=[...owner.envPipelines.values()].filter(x=>!x.pipeline).map(x=>x.ready);
      if(envPending.length){waitingPSO=true;stage("await actual 345 profile PSO");await bounded(Promise.all(envPending),"345 requested Surface PSO",stageDeadline);}
      const aoPending=ao?[...owner.vbaoHalfPipelines.values()].filter(x=>!x.pipeline).map(x=>x.ready):[];
      if(aoPending.length){waitingPSO=true;stage("await actual 377 AO profile PSO");await bounded(Promise.all(aoPending),"377 Surface PSO",stageDeadline);}
      if(!waitingPSO){if(gi&&(giEvidence?.worldReady&&giEvidence.screens>0||got372)){producerFrames++;}else admissionFrames++;}
      await sleep(10);
    }
    if(!ready)throw Error("actual requested 372/345/377 route did not become ready "+JSON.stringify({gi,ao,producerFrames,admissionFrames,observed}));
    const [rt0,rt1,rt2,z,terms,diff,meta,vbao]=await bounded(Promise.all([readTexture(p.deferredGbuf.rt0),readTexture(p.deferredGbuf.rt1),readTexture(p.deferredGbuf.rt2),readTexture(p.depth),readBuffer(t.buffer),gi?readTexture(a.halfGiDiff):null,gi?readTexture(a.halfGiMeta):null,ao?readTexture(aoTex):null]),"actual receipt readback");
    return {frame:s.currentFrameIndex,rt0,rt1,rt2,z:new Float32Array(z.buffer),terms,diff,meta,vbao,hw:Math.ceil(W/2),hh:Math.ceil(H/2),fade:acceptedFade(),termsFrame:t.frame};
  }
  const taps=(raw,x,y)=>{const bx=((x+1)>>1)-1,by=((y+1)>>1)-1,indices=[];for(let dy=0;dy<2;dy++)for(let dx=0;dx<2;dx++)indices.push(Math.max(0,Math.min(raw.hh-1,by+dy))*raw.hw+Math.max(0,Math.min(raw.hw-1,bx+dx)));return indices;};
  const rgbTerm=(raw,i)=>[half(raw.terms[15*i+4],1),half(raw.terms[15*i+5],0),half(raw.terms[15*i+5],1)];
  const quant=v=>Math.max(2**-24,2**(Math.floor(Math.log2(Math.max(Math.abs(v),2**-14)))-10));
  function actualReceiver(raw,i){const flags=raw.rt2[2*i+1],g=(flags>>>8)&65535;return (flags&1)!==0&&(flags>>>25)===(raw.frame&127)&&raw.z[i]>0&&raw.z[i]<=1&&(g&255)>=126&&(g&255)<=128&&(g>>>8)>=253&&(raw.rt0[i]>>>24)===255&&(raw.rt1[i]&0xffffff)===0&&half(raw.terms[15*i+7],1)===1;}
  function bound(raw,x,y){
    const i=y*W+x;if(!actualReceiver(raw,i))return null;
    const ids=taps(raw,x,y),values=[[],[],[]];let nearMin=1,aoMax=0;
    for(const h of ids){const m=raw.meta[h*2],z=half(raw.meta[h*2+1],0),valid=half(raw.diff[h*2+1],1);
      if(!(z>0&&valid>0&&(m&255)>=126&&(m&255)<=129&&((m>>>8)&255)>=253))return null;
      values[0].push(half(raw.diff[h*2],0));values[1].push(half(raw.diff[h*2],1));values[2].push(half(raw.diff[h*2+1],0));nearMin=Math.min(nearMin,half(raw.meta[h*2+1],1));if(raw.vbao)aoMax=Math.max(aoMax,(raw.vbao[2*h]&255)/255);
    }
    const actual=rgbTerm(raw,i);let pass=true,tight=true;
    for(let c=0;c<3;c++){const albedo=(((raw.rt0[i]>>>(8*c))&255)/255)**2,lo=Math.min(...values[c])*albedo,hi=Math.max(...values[c])*albedo,tol=3*Math.max(quant(lo),quant(hi),quant(actual[c]));if(lo<=0||hi-lo>lo*.2)tight=false;if(actual[c]<lo-tol||actual[c]>hi+tol)pass=false;}
    return {i,pass,tight,nearMin,aoMax,actual};
  }
  try{
    stage("initialize");await bounded(renderer.initialize({context}),"initialize");device=renderer.device;originalEncoder=device.createCommandEncoder;
    device.createCommandEncoder=function(desc){
      const e=originalEncoder.call(this,desc),begin=e.beginComputePass;
      e.beginComputePass=function(p){
        if(p?.label)currentLabels.add(p.label);
        if(p?.label==="Opaque deferred/GI & environment"){
          const s=surface();
          // preparedGiFadeWord is intentionally valid DURING preparation/
          // encoding. NativeSurface.finish clears preparedState; reading
          // that getter AFTER the accepted fence always returns zero.
          if(s?.preparedState)encoded345={frame:s.currentFrameIndex,fade:s.preparedGiFadeWord};
        }
        return begin.call(this,p);
      };return e;
    };
    device.addEventListener("uncapturederror",e=>errors.push(String(e.error?.message??e)));
    renderer.devtools.setMode("off");renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;renderer.resize(W,H);setLightingTermsCapture(true);stage("prepare scene");await bounded(renderer.prepare(scene),"scene prepare");stage("scene prepared");
    const camera=new PerspectiveCamera({aspect:W/H,near:.1,far:30});camera.fovDegrees=50;camera.position.set(0,1.35,2.2);camera.lookAt({x:0,y:.05,z:-.5});camera.update();
    target=device.createTexture({size:[W,H],format:"bgra8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC});view=renderer.createView({scene,camera,target,renderScale:1,temporal:false,jitter:false,fixedExposure:1});
    // Read-only actual owner/queue state plus real frames. Compilation may
    // be dependent on native material/world admission; no queue-wide await.
    const readyDeadline=Math.min(deadline-12000,performance.now()+75000);
    let readinessFrames=0,liveOwnerFrames=0,lastSignature="",lastLog=0,lastReceipt=null;
    stage("actual GI admission begin");
    for(;;){
      const world=renderer.worldStates?.get(scene),owner=world?.gi;
      const gi=renderer.globalIlluminationEvidence(scene),q=renderer.pipelinePreparationEvidence(),snap=world?.worldQuery?.currentSnapshot;
      const activeGi=q.compilations?.filter(x=>(x.phase==="gi-world"||/GI\//i.test(x.label))&&x.finishedAt===null).map(x=>({label:x.label,status:x.status,phase:x.phase})).slice(0,16)??[];
      const observed={readinessFrames,elapsedMs:Math.round(performance.now()-started),fade:acceptedFade(),liveOwnerFrames,
        configured:renderer.globalIlluminationSettings?.enabled,worldReady:gi?.worldReady??false,screens:gi?.screens??0,screenBytes:gi?.screenBytes??0,
        backlog:gi?.buildBacklog??null,lease:gi?.leaseGeneration??null,worldUpdates:gi?.worldUpdates??null,
        worldSdfReady:owner?.worldSdf?.ready??false,cacheReady:owner?.surfaceCache?.ready??false,screenOwnerReady:owner?.screenProbes?.ready??false,
        snapshotReady:snap?.ready??false,inlineReady:snap?.inlineReady??false,fullMaterials:!!snap?.fullMaterials,
        active:q.active,queued:q.queued,activeLabel:q.activeLabel,failed:q.failed,activeGi};
      lastReceipt=observed;
      const signature=JSON.stringify({...observed,readinessFrames:0,elapsedMs:0,worldUpdates:0});
      if(signature!==lastSignature||performance.now()-lastLog>=5000){console.log("TRANSPORT_AO_GI_READY "+JSON.stringify(observed));lastSignature=signature;lastLog=performance.now();}
      if(observed.fade===65535&&observed.worldReady&&observed.screens>=1&&observed.screenBytes>0)break;
      if(observed.worldReady&&observed.screens>=1&&observed.screenBytes>0){liveOwnerFrames++;if(liveOwnerFrames>20)throw Error("live GI owner did not publish full fade after declared warmup "+JSON.stringify(observed));}
      if(owner?.failure)throw Error("actual GI owner failed "+String(owner.failure)+" "+JSON.stringify(observed));
      if(performance.now()>readyDeadline)throw Error("actual GI admission timeout "+JSON.stringify(lastReceipt));
      // Always permit an actual frame to publish material/geometry or drive
      // world/probe owner work. Slow polls during compile-only admission
      // avoid dozens of useless GPU frames, but do not stop producer progress.
      await frame();readinessFrames++;
      if(!observed.worldReady)await sleep(activeGi.length>0?150:40);
    }
    stage("actual GI full fade");
    const on=await capture(true,true);stage("GI AO-on acquired");renderer.setAmbientOcclusionSettings({enabled:false});const off=await capture(true,false);stage("GI AO-off acquired");
    let common=0,violations=0;const contact=[];
    for(let y=2;y<H-2;y++)for(let x=2;x<W-2;x++){
      const a=bound(on,x,y),b=bound(off,x,y);if(!a||!b||!a.tight||!b.tight||a.aoMax>.92||a.nearMin-a.aoMax<.08||on.z[a.i]!==off.z[a.i])continue;
      common++;if(!a.pass||!b.pass)violations++;contact.push(a.i);
    }
    check(common>=4,"insufficient actual same-plane AO/near GI discriminating receivers");check(violations===0,"actual sampled GI left per-frame convex incident bounds");
    renderer.setGlobalIlluminationSettings({enabled:false});const envOff=await capture(false,false);stage("analytic AO-off acquired");renderer.setAmbientOcclusionSettings({enabled:true});const envOn=await capture(false,true);stage("analytic AO-on acquired");
    let envControl=0,envDarker=0;for(const i of contact){if(!actualReceiver(envOff,i)||!actualReceiver(envOn,i)||envOff.z[i]!==envOn.z[i])continue;const a=rgbTerm(envOff,i),b=rgbTerm(envOn,i);if(a[0]>0){envControl++;if(b[0]<a[0]-3*quant(a[0]))envDarker++;}}
    check(envControl>=4&&envDarker>0,"analytic no-GI contact did not darken under actual AO");
    checks.push({common,violations,envControl,envDarker,readinessFrames,liveOwnerFrames,onFrame:on.frame,offFrame:off.frame,giFade:on.fade,aoRawContrast:common>0});check(errors.length===0,errors.join("|"));
    const report={kind:"T-C4 actual 372/345 AO ownership",checks,failures,errors};console.log("TRANSPORT_AO_OWNERSHIP "+JSON.stringify(report));if(failures.length)throw Error(JSON.stringify(report));return report;
  }finally{setLightingTermsCapture(false);if(device&&originalEncoder)device.createCommandEncoder=originalEncoder;target?.destroy();renderer.destroy();}
}


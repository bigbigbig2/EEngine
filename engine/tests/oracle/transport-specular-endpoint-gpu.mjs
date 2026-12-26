/** Actual private RT1 F90 endpoint source controls. One scene and one qualified
 * frame; actual ordinary Direct and environment terms, no shader overrides. */
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {BoxGeometry} from "../../.test-dist/geometry/BoxGeometry.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {PointLight} from "../../.test-dist/light/PointLight.js";
import {decodeFloat16} from "../../.test-dist/core/Float16.js";
import {setLightingTermsCapture} from "../../.test-dist/devtools/LightingTermsCapture.js";
import {constantEnvironment} from "./reference/gi-scene-reference.mjs";
import {evaluationImageKernels} from "./texture-fixture.mjs";
const W=192,H=128,half=(u,k)=>decodeFloat16((u>>>(16*k))&65535);
export async function runTransportSpecularEndpointGpuOracle({fractional=false,mega=false}={}){
  const errors=[],failures=[],checks=[];
  const started=performance.now(),deadline=started+90000;
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const bounded=async(p,label,limit=deadline)=>{let timer;const ms=Math.max(1,limit-performance.now());try{return await Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("AO bounded wait "+label+" after "+Math.round(performance.now()-started)+"ms")),ms);})]);}finally{clearTimeout(timer);}};
  const stage=label=>console.log("TRANSPORT_AO_STAGE "+JSON.stringify({label,elapsedMs:Math.round(performance.now()-started)}));
  const check=(p,m)=>{if(!p)failures.push(m);};
  const scene=new Scene(),geom=new BoxGeometry();
  const sources=fractional?[
    {name:"ordinary-base",r:.04,weight:1,specColor:1,coat:0,rough:.32,selector:0},
    {name:"fraction-grazing",r:.16,weight:.35,specColor:0,coat:0,rough:1,selector:1},
    {name:"fraction-emissive-aniso",r:.36,weight:.10,specColor:1,coat:0,rough:.32,emissive:.015,aniso:.3,selector:2},
    {name:"fraction-coat-aniso",r:.64,weight:.72,specColor:1,coat:.5,rough:.32,emissive:.015,aniso:.3,selector:3},
    {name:"grazing-control",r:.80,weight:1,specColor:0,coat:0,rough:1,selector:0},
    {name:"tiny-positive",r:.94,weight:1e-15,specColor:0,coat:0,rough:1,selector:1},
  ]:[
    {name:"absent-base",r:.04,weight:0,specColor:1,coat:0},
    {name:"grazing-only",r:.16,weight:1,specColor:0,coat:0},
    {name:"ordinary-base",r:.36,weight:1,specColor:1,coat:0},
    {name:"independent-coat",r:.64,weight:0,specColor:1,coat:1},
  ];
  for(let j=0;j<sources.length;j++){
    const v=sources[j],m=new StandardMaterial();
    m.diffuse_color.set(v.r,.45,.45,1);m.roughness_factor=v.rough??1;m.metallic_factor=0;
    m.specular_factor=v.weight;m.specular_color_factor.set(v.specColor,v.specColor,v.specColor);
    m.clearcoat_factor=v.coat;m.clearcoat_roughness_factor=fractional?.30:.6;
    if(fractional){m.emissive_factor.setRGB(v.emissive??0,v.emissive??0,v.emissive??0);m.anisotropy_strength=v.aniso??0;}
    const mesh=Mesh.from(geom,m,[fractional?1.1:1.6,0,0,0,0,.12,0,0,0,0,2.2,0,fractional?(j-2.5)*1.15:(j-1.5)*1.65,-.06,0,1]);scene.add(mesh);
  }
  const light=new PointLight();light.position.set(0,1.15,-4.5);light.color.setRGB(1,1,1);light.intensity=1800;light.distance=15;light.radius=.01;light.casts_shadow=false;light.updateMatrices();light.notifyChanged();scene.add(light);
  // Actual independent additional sources trigger the real 17-light Mega
  // router if this leg is requested. Mirror positions preserve source parity.
  if(mega)for(let j=0;j<8;j++)for(const side of [-1,1]){
    const q=new PointLight();q.position.set(side*(j+1)*.12,1.15,-4.5);
    q.color.setRGB(1,1,1);q.intensity=112.5;q.distance=15;q.radius=.01;q.casts_shadow=false;q.updateMatrices();q.notifyChanged();scene.add(q);
  }
  scene.lights.environment=constantEnvironment([.5,.5,.5]);scene.physical_environment.setSource("authored");scene.physical_environment.setSolarEnabled(false);
  const renderer=new Renderer({autoExposure:false,fixedExposure:1,renderScale:1,enablePhysicalEnvironment:true,enableVsm:false,
    ambientOcclusion:{enabled:false},globalIllumination:{enabled:false},screenSpaceReflections:{enabled:fractional},
    requiredLimits:{maxStorageBuffersPerShaderStage:16},imageTextureKernels:await evaluationImageKernels()});
  const context=new OffscreenCanvas(W,H).getContext("webgpu");let device,target,view,originalEncoder;let currentLabels=new Set(),encoded345=null,acceptedGlobal=-1,wave0=null;const pipes=new Map();
  const viewState=()=>renderer.viewStates?.get(view);
  const surface=()=>viewState()?.surface;
  async function frame(){
    const start=viewState()?.frameCount??0,startGlobal=renderer.frame_count,frameDeadline=Math.min(deadline,performance.now()+15000);
    while((viewState()?.frameCount??0)===start){
      if(performance.now()>frameDeadline)throw Error("actual AO View frame timeout "+renderer._lastFrameDeferral);
      currentLabels=new Set();encoded345=null;wave0?.destroy();wave0=null;renderer.render(view,1/60);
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
    const fmt=tex.format,dep=fmt==="depth32float",ui=fmt==="rg32uint"||fmt==="rgba32uint",ui4=fmt==="rgba32uint",fp=fmt==="rgba16float",stride=ui4?4:ui||fp?2:1;
    if(!dep&&!ui&&!fp&&fmt!=="rgba8unorm")throw Error("actual texture format "+fmt);
    if(!pipes.has(fmt)){const type=dep?"texture_depth_2d":ui?"texture_2d<u32>":"texture_2d<f32>",write=dep?"out[i]=bitcast<u32>(v);":ui4?"out[i*4u]=v.x;out[i*4u+1u]=v.y;out[i*4u+2u]=v.z;out[i*4u+3u]=v.w;":ui?"out[i*2u]=v.x;out[i*2u+1u]=v.y;":fp?"out[i*2u]=pack2x16float(v.xy);out[i*2u+1u]=pack2x16float(v.zw);":"out[i]=pack4x8unorm(v);";
      pipes.set(fmt,await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:"@group(0) @binding(0) var src:"+type+";@group(0) @binding(1) var<storage,read_write> out:array<u32>;@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) p:vec3u){let d=textureDimensions(src);if(any(p.xy>=d)){return;}let i=p.y*d.x+p.x;let v=textureLoad(src,vec2i(p.xy),0);"+write+"}"})}}));
    }
    const b=device.createBuffer({size:tex.width*tex.height*stride*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
    try{const e=device.createCommandEncoder(),p=e.beginComputePass(),pipe=pipes.get(fmt);p.setPipeline(pipe);p.setBindGroup(0,device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[{binding:0,resource:tex.createView()},{binding:1,resource:{buffer:b}}]}));p.dispatchWorkgroups(Math.ceil(tex.width/8),Math.ceil(tex.height/8));p.end();device.queue.submit([e.finish()]);return await readBuffer(b);}finally{b.destroy();}
  }
  async function capture(gi,ao){
    let s,p,a,t,aoTex,ready=false;
    const observed=[],awaitedOptical=new WeakSet();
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
      const v=viewState(),refl=v?.reflection,world=renderer.worldStates?.get(scene),queryOwner=world?.worldQuery;
      const actualGbuf=s.state?.deferredGbuf??s.preparedState?.deferredGbuf;
      const actualReflFormat=actualGbuf?.rt2===p?.deferredGbuf?.rt2?actualGbuf?.reflectionLobes?.format??null:null;
      const actualReflPass=labels.includes("Refl/Denoise");
      observed.push({reflectionFormat:actualReflFormat,wave0:!!wave0,actualReflPass,
        reflectionRequested:renderer.screenSpaceReflectionsSettings?.enabled===true,reflectionRuntime:!!refl,
        reflectionPending:!!v?.reflectionReady,reflectionError:String(v?.reflectionError??""),
        reflectionLastCommitted:v?.reflection?.lastCommittedTag??null,
        committedReflection:v?.lastReadyHotToggles?.reflectionEnabled??null,fallbackReflection:v?.activeFallbackHotToggles?.reflectionEnabled??null,
        reflectionLabels:labels.filter(x=>/^Refl\//.test(x)),frame:s.currentFrameIndex,fade:acceptedFade(),producerFrames,admissionFrames,worldReady:giEvidence?.worldReady??false,terms:!!t?.buffer,ext:!!t?.extBuffer,width:t?.width,height:t?.height,got345,got372,got377,aoTex:!!aoTex,labels:labels.filter(x=>/Opaque deferred/i.test(x))});
      ready=!!t?.buffer&&!!t.extBuffer&&t.width===W&&t.height===H&&got345&&labels.includes(mega?"MegaLights/PrepAndDirect":"Opaque deferred/local lights & VSM")&&
        (!fractional||(actualReflFormat==="rgba32uint"&&actualReflPass&&wave0!==null))&&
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
      const directPending=[...owner.localPipelines.values(),...owner.localFastPipelines.values(),...owner.localExtPipelines.values()].filter(x=>!x.pipeline).map(x=>x.ready);
      if(directPending.length){waitingPSO=true;stage("await actual 344 local terms PSO");await bounded(Promise.all(directPending),"344 requested local PSO",stageDeadline);}
      const envPending=[...owner.envPipelines.values()].filter(x=>!x.pipeline).map(x=>x.ready);
      if(envPending.length){waitingPSO=true;stage("await actual 345 profile PSO");await bounded(Promise.all(envPending),"345 requested Surface PSO",stageDeadline);}
      const aoPending=ao?[...owner.vbaoHalfPipelines.values()].filter(x=>!x.pipeline).map(x=>x.ready):[];
      if(aoPending.length){waitingPSO=true;stage("await actual 377 AO profile PSO");await bounded(Promise.all(aoPending),"377 Surface PSO",stageDeadline);}
      if(fractional&&!actualReflPass){
        if(v?.reflectionError)throw v.reflectionError;
        // Accepted ordinary fallback frames do not qualify the requested
        // optical product. Drain only the actual requested reflection owner,
        // its current query publication and this View's pipeline readiness;
        // never increment a sample/admission budget for those cold jobs.
        const jobs=[v?.reflectionReady,queryOwner?.materialsPending,queryOwner?.queryDemandPending,queryOwner?.inlineAlphaPending,
          ...(refl?.programs?.preparation?.values?.()??[]),...(refl?.opticalPreparation?.values?.()??[]),
          ...(refl?.exactGeometryPreparation?.values?.()??[]),...(refl?.exactMaterialPreparation?.values?.()??[]),
          refl?.rrSeedPending,...(refl?.rrShadePending?.values?.()??[]),
          ...Array.from(renderer.scenePipelineReadiness?.get(v)?.values?.()??[],e=>e.pending)
        ].filter(job=>job&&typeof job.then==="function"&&!awaitedOptical.has(job));
        if(jobs.length){for(const job of jobs)awaitedOptical.add(job);waitingPSO=true;stage("await actual fractional reflection owner/query PSOs");await bounded(Promise.all(jobs),"requested fractional reflection pipeline",stageDeadline);}
      }
      if(!waitingPSO){if(gi&&(giEvidence?.worldReady&&giEvidence.screens>0||got372)){producerFrames++;}else admissionFrames++;}
      await sleep(10);
    }
    if(!ready)throw Error("actual requested native/lighting/reflection route did not become ready "+JSON.stringify({gi,ao,fractional,mega,producerFrames,admissionFrames,observed,preparation:renderer.pipelinePreparationEvidence().compilations?.filter(x=>x.status==="active"||x.status==="queued")}));
    const [rt0,rt1,rt2,z,terms,extTerms,diff,meta,vbao]=await bounded(Promise.all([readTexture(p.deferredGbuf.rt0),readTexture(p.deferredGbuf.rt1),readTexture(p.deferredGbuf.rt2),readTexture(p.depth),readBuffer(t.buffer),readBuffer(t.extBuffer),gi?readTexture(a.halfGiDiff):null,gi?readTexture(a.halfGiMeta):null,ao?readTexture(aoTex):null]),"actual receipt readback");
    const [lobes,poolFirst,poolLast]=fractional?await bounded(Promise.all([readTexture((s.state?.deferredGbuf??s.preparedState?.deferredGbuf).reflectionLobes),readBuffer(wave0),readBuffer(p.deferredGbuf.closurePool)]),"actual fractional lobe/wave source readback"):[null,null,null];
    return {frame:s.currentFrameIndex,rt0,rt1,rt2,z:new Float32Array(z.buffer),terms,extTerms,diff,meta,vbao,lobes,poolFirst,poolLast,hw:Math.ceil(W/2),hh:Math.ceil(H/2),fade:acceptedFade(),termsFrame:t.frame};
  }
  try{
    stage("initialize");await bounded(renderer.initialize({context}),"initialize");device=renderer.device;originalEncoder=device.createCommandEncoder;
    device.createCommandEncoder=function(desc){
      const e=originalEncoder.call(this,desc),begin=e.beginComputePass;
      e.beginComputePass=function(p){
        if(p?.label)currentLabels.add(p.label);
        if(fractional&&!wave0&&p?.label===(mega?"MegaLights/PrepAndDirect":"Opaque deferred/local lights & VSM")){
          const pool=surface()?.preparedState?.deferredGbuf?.closurePool;
          if(pool){
            wave0=device.createBuffer({size:pool.size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});
            e.copyBufferToBuffer(pool,0,wave0,0,pool.size);
          }
        }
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
    const camera=new PerspectiveCamera({aspect:W/H,near:.1,far:30});camera.fovDegrees=65;camera.position.set(0,1.5,5);camera.lookAt({x:0,y:0,z:0});camera.update();
    target=device.createTexture({size:[W,H],format:"bgra8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC});view=renderer.createView({scene,camera,target,renderScale:1,temporal:false,jitter:false,fixedExposure:1});
    const raw=await capture(false,false);
    const rows=sources.map(v=>({...v,matched:0,markerMismatch:0,positiveDirectDiffuse:0,positiveDirectSpec:0,positiveIblSpec:0,nonfinite:0,maxDirectSpec:0,maxIblSpec:0,rt1Codes:{},minGrazingSpecDiffuseRatio:null,grazingRatioChecks:0,exactF90:0,badF90:0,selectorChecks:0,badSelector:0}));
    const paired=new Map(),f32bits=x=>new Uint32Array(new Float32Array([x]).buffer)[0];
    const pop=x=>{let n=0;for(x>>>=0;x;x=(x&(x-1))>>>0)n++;return n;};
    function sparseRecord(pool,i){const x=i%W,y=Math.floor(i/W),tile=Math.floor(y/8)*pool[0]+Math.floor(x/8),bit=(y%8)*8+x%8,h=pool[2]+tile*8,lo=pool[h],hi=pool[h+1];if(!pool[h+3]||!((bit<32?lo:hi)&(1<<(bit%32))))return null;const index=pool[h+2]+(bit<32?pop(lo&((2**bit-1)>>>0)):pop(lo)+pop(hi&((2**(bit-32)-1)>>>0)));if(index>=pool[4])return null;const b=pool[3]+index*4,flags=pool[b+2]>>>24,selector=(pool[b+2]>>>16)&255;if(!flags||(flags&16))return null;const value=selector===1?pool[b]:selector===2?pool[b+1]:selector===3&&pool[14]>1?pool[pool[14]+index]:0;return {selector,value};}
    // RT0 is actual encoded sqrt-linear diffuse, used only for the unique
    // source identity; current RT2 frame+geometry must also qualify. Actual
    // packed 345 separate local direct and IBL attribution is decoded below.
    for(let i=0;i<W*H;i++){
      const flags=raw.rt2[2*i+1],geom=(flags>>>8)&65535;
      if(!(flags&1)||(flags>>>25)!==(raw.frame&127)||!(raw.z[i]>0&&raw.z[i]<=1)||(geom&255)<126||(geom&255)>129||(geom>>>8)<253||(raw.rt0[i]>>>24)!==255||half(raw.terms[15*i+7],1)!==1)continue;
      const red=raw.rt0[i]&255,green=(raw.rt0[i]>>>8)&255,blue=(raw.rt0[i]>>>16)&255;
      if(Math.abs(green-Math.round(Math.sqrt(.45)*255))>2||Math.abs(blue-Math.round(Math.sqrt(.45)*255))>2)continue;
      const row=rows.find(v=>Math.abs(red-Math.round(Math.sqrt(v.r)*255))<=2);if(!row)continue;
      row.matched++;
      const rt1=raw.rt1[i],rgb=rt1&0xffffff,code=rt1>>>24;
      row.rt1Codes[rt1.toString(16)]=(row.rt1Codes[rt1.toString(16)]??0)+1;
      if((row.weight===0?code!==0:code===0)||((fractional?row.specColor!==0:row.name==="ordinary-base")?rgb===0:rgb!==0))row.markerMismatch++;
      if(fractional){
        const expected=f32bits(row.weight<1?row.weight:0);
        if(raw.lobes[4*i+2]===expected)row.exactF90++;else row.badF90++;
        for(const pool of [raw.poolFirst,raw.poolLast]){
          const rec=sparseRecord(pool,i);if(!rec)continue;
          row.selectorChecks++;
          if(rec.selector!==row.selector||(row.selector!==0&&rec.value!==expected))row.badSelector++;
        }
      }
      const ld=[half(raw.terms[15*i+9],1),half(raw.terms[15*i+10],0),half(raw.terms[15*i+10],1)];
      const ls=[half(raw.terms[15*i+12],0),half(raw.terms[15*i+12],1),half(raw.terms[15*i+13],0)];
      const ibl=[half(raw.extTerms[9*i+6],0),half(raw.extTerms[9*i+6],1),half(raw.extTerms[9*i+7],0)];
      if([...ld,...ls,...ibl].some(x=>!Number.isFinite(x)||x<0))row.nonfinite++;
      if(ld.some(x=>x>0))row.positiveDirectDiffuse++;
      if(ls.some(x=>x>0))row.positiveDirectSpec++;
      // Independent conservative physical bound, not a required half-float
      // nonzero at nearly co-linear V/L. The actual grazing receiver is the
      // top of the center -0.825 box, x in [-1.625,-.025], z in [-1.1,1.1].
      // Camera=(0,1.5,5), point=(0,1.15,-4.5). The maximum V.L numerator
      // is -16.374375, max length product <40; therefore VoH < .55
      // throughout this box. F0=0,F90=1 => F >= .45^5. Rough=1 => D=1/pi,
      // V=.5/(NoL+NoV)>=.25, diffuse green<=.46/pi before attenuation.
      // Thus linear spec/diff green >= .45^5/(4*.46) > .0100. .008
      // leaves room for actual half packing/codec rounding, not a fit.
      if(fractional&&(row.name==="fraction-grazing"||row.name==="grazing-control"))paired.set(i,{name:row.name,direct:ls[1],ibl:ibl[1]});
      if(!fractional&&row.name==="grazing-only"&&ld[1]>0){
        const ratio=ls[1]/ld[1];row.grazingRatioChecks++;
        row.minGrazingSpecDiffuseRatio=row.minGrazingSpecDiffuseRatio===null?ratio:Math.min(row.minGrazingSpecDiffuseRatio,ratio);
      }
      if(ibl.some(x=>x>0))row.positiveIblSpec++;
      row.maxDirectSpec=Math.max(row.maxDirectSpec,...ls);row.maxIblSpec=Math.max(row.maxIblSpec,...ibl);
    }
    for(const row of rows){
      check(row.matched>=8,row.name+": actual material receiver absent");
      check(row.markerMismatch===0,row.name+": actual RT1 endpoint/source collision");
      check(row.nonfinite===0,row.name+": actual direct/IBL nonfinite");
      check(row.positiveDirectDiffuse>=8,row.name+": actual local light not active");
      if(row.name==="absent-base")check(row.positiveDirectSpec===0&&row.positiveIblSpec===0,row.name+": false specular energy");
      else if(row.name!=="tiny-positive")check(row.positiveDirectSpec>=8&&row.positiveIblSpec>=8,row.name+": true supported specular source lost");
      if(fractional){
        check(row.exactF90===row.matched&&row.badF90===0,row.name+": actual pre-spill exact F90 source lost");
        if(row.selector!==0)check(row.selectorChecks>=8&&row.badSelector===0,row.name+": actual sparse selector/value or wave ownership mismatch");
      }
      if(row.name==="grazing-only")check(row.grazingRatioChecks>=8&&row.minGrazingSpecDiffuseRatio>=.008,row.name+": authored positive grazing BRDF lower bound lost");
    }
    let mirroredPairs=0,maxDirectRatioError=0,maxIblRatioError=0;
    if(fractional){
      for(const [i,a] of paired){if(a.name!=="fraction-grazing")continue;const x=i%W,y=Math.floor(i/W),b=paired.get(y*W+W-1-x);
        if(!b||b.name!=="grazing-control"||b.direct<.001||b.ibl<.001)continue;
        mirroredPairs++;maxDirectRatioError=Math.max(maxDirectRatioError,Math.abs(a.direct/b.direct-.35));
        maxIblRatioError=Math.max(maxIblRatioError,Math.abs(a.ibl/b.ibl-.35));
      }
      // Source F0=0; both mirrored receivers have otherwise identical green
      // closure and projected source geometry. The Schlick/F82 direct and
      // integrated IBL response must be linear in F90, independently of
      // intensity, camera exposure, and actual BRDF sample amplitude.
      check(mirroredPairs>=8,"actual mirrored source pair missing");
      check(maxDirectRatioError<=.015,"actual direct fractional endpoint ratio");
      check(maxIblRatioError<=.015,"actual IBL fractional endpoint ratio");
      check(raw.poolLast[12]>=2,"actual mixed source spill wave absent");
      check(raw.poolFirst[14]>1,"actual admitted rare F90 tail missing");
    }
    check(errors.length===0,errors.join("|"));
    const report={kind:fractional?"T-C1 exact fractional source, mixed sparse closure and direct/IBL": "T-C1 actual RT1 F90 source endpoint control",mega,mirroredPairs,maxDirectRatioError,maxIblRatioError,spillWaves:raw.poolLast?.[12]??0,tailWordBase:raw.poolFirst?.[14]??0,frame:raw.frame,termsFrame:raw.termsFrame,actualLocal344:currentLabels.has("Opaque deferred/local lights & VSM"),actualMega:currentLabels.has("MegaLights/PrepAndDirect"),actualReflectionTemporal:currentLabels.has("Refl/Denoise"),actualEnv345:currentLabels.has("Opaque deferred/GI & environment"),rows,failures,errors};
    console.log("TRANSPORT_SPECULAR_ENDPOINT "+JSON.stringify(report));if(failures.length)throw Error(JSON.stringify(report));return report;
  }finally{setLightingTermsCapture(false);if(device&&originalEncoder)device.createCommandEncoder=originalEncoder;wave0?.destroy();target?.destroy();renderer.destroy();}
}

export async function runTransportSpecularFractionalGpuOracle(){return runTransportSpecularEndpointGpuOracle({fractional:true});}
export async function runTransportSpecularFractionalMegaGpuOracle(){return runTransportSpecularEndpointGpuOracle({fractional:true,mega:true});}

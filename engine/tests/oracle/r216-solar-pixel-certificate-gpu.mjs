/** R2.16: independent analytic geometry reference for the ACTUAL per-pixel
 * certificate decisions, including short-circuits hidden within mixed UNKNOWN
 * tiles. Forced same-kernel trace is only a separate differential control. */
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {BoxGeometry} from "../../.test-dist/geometry/BoxGeometry.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {TransparencyMode} from "../../.test-dist/material/enums.js";
import {decodeFloat16} from "../../.test-dist/core/Float16.js";
import {SUN_CERT_PIXEL_AUDIT_HEADER_WORDS as HEADER,SUN_CERT_PIXEL_AUDIT_STRIDE_WORDS as STRIDE,
 SUN_CERT_PIXEL_AUDIT_FLAGS as F,unpackSunShadowTileEvidenceCpu} from "../../.test-dist/shaders/lighting/sun_shadow_v2.js";
const W=256,H=192,N=W*H,PHASE=17;
const check=(ok,msg)=>{if(!ok)throw new Error(msg);};
async function read(dev,src,bytes=src.size){
 const out=dev.createBuffer({size:bytes,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
 const enc=dev.createCommandEncoder();enc.copyBufferToBuffer(src,0,out,0,bytes);dev.queue.submit([enc.finish()]);
 await out.mapAsync(GPUMapMode.READ);const result=out.getMappedRange().slice(0);out.unmap();out.destroy();return result;
}
// Independent double-precision closed-box ray reference. Does not use query
// BVH, atlas, certificate, or forced trace. Box positions are authored here.
function intersect(origin,dir,near,far,box){
 let lo=near,hi=far;
 for(let k=0;k<3;k++){
  if(Math.abs(dir[k])<1e-14){if(origin[k]<box.min[k]||origin[k]>box.max[k])return Infinity;continue;}
  const a=(box.min[k]-origin[k])/dir[k],b=(box.max[k]-origin[k])/dir[k];
  lo=Math.max(lo,Math.min(a,b));hi=Math.min(hi,Math.max(a,b));if(lo>hi)return Infinity;
 }
 return lo;
}
/** First actual box surface, not the solid overlap start: a ray originating
 * inside a closed mesh, or entering before tNear, intersects the exit face. */
function intersectSurface(origin,dir,near,far,box){
 let lo=-Infinity,hi=Infinity;
 for(let k=0;k<3;k++){
  if(Math.abs(dir[k])<1e-14){if(origin[k]<box.min[k]||origin[k]>box.max[k])return Infinity;continue;}
  const a=(box.min[k]-origin[k])/dir[k],b=(box.max[k]-origin[k])/dir[k];
  lo=Math.max(lo,Math.min(a,b));hi=Math.min(hi,Math.max(a,b));if(lo>hi)return Infinity;
 }
 return lo>=near&&lo<=far?lo:hi>=near&&hi<=far?hi:Infinity;
}
function classify(record,raw,tileBytes,boxes){
 const u=new Uint32Array(record),f=new Float32Array(record);
 const report={pixels:N,eligible:0,excluded:0,short:0,queued:0,stage2:0,traced:0,handed:0,finalPending:0,routePending:0,routeLost:0,transparentExact:0,transparentTinted:0,
   shortLit:0,shortDark:0,mixedUnknownTiles:0,mixedShort:0,falseLit:0,falseGlassSelf:0,falseGlassExternal:0,falseDark:0,shortWithoutProof:0,
   shortFinalWrong:0,eligibleLost:0,duplicate:0,queueUnseen:0,referenceTraced:0,traceFalseClear:0,traceFalseDark:0,distancePromoted:0,promotedDistanceCompared:0,promotedDistanceError:0,promotedProofError:0,promotedDistanceMaxAbsM:0,
   firstErrors:[],actualTriangleTests:u[4],actualTlasNodes:u[2],actualBlasNodes:u[3]};
 const tilesX=Math.ceil(W/8),tilesY=Math.ceil(H/8),mix=new Uint32Array(tilesX*tilesY*2),detail=[];
 const error=(kind,i,origin,dir,hit,glass,vis,flags)=>{
  if(report.firstErrors.length<12)report.firstErrors.push({kind,x:i%W,y:Math.floor(i/W),origin,dir,hit:Number.isFinite(hit)?hit:null,glass,vis,flags,reason:u[HEADER+i*STRIDE+1]});
 };
 for(let i=0;i<N;i++){
  const b=HEADER+i*STRIDE,flags=u[b],vis=decodeFloat16(raw[i]&0x7fff),pending=!!(raw[i]&0x80000000);
  const eligible=!!(flags&F.eligible),excluded=!!(flags&F.excluded),short=!!(flags&F.short),queued=!!(flags&F.queued);
  const routePending=!!(flags&F.routePending);if(routePending){report.routePending++;if(!pending)report.routeLost++;}
  if(eligible)report.eligible++;if(excluded)report.excluded++;if(short)report.short++;if(queued)report.queued++;
  if(flags&F.distancePromoted)report.distancePromoted++;if(flags&F.stage2)report.stage2++;if(flags&F.traced)report.traced++;if(flags&F.handoff)report.handed++;if(pending)report.finalPending++;
  if(eligible===excluded)report.eligibleLost++;
  if(eligible&&Number(short)+Number(queued)+Number(routePending)!==1)report.eligibleLost++;
  if(short&&(flags&(F.stage2|F.traced)))report.duplicate++;
  if(queued&&!(flags&F.stage2))report.queueUnseen++;
  const tile=(Math.floor(i/W)>>3)*tilesX+((i%W)>>3);
  if(short&&eligible)mix[tile*2]++;
  if(queued&&eligible)mix[tile*2+1]++;
  if(!eligible||!(short||(flags&F.traced)))continue;
  const origin=[f[b+2],f[b+3],f[b+4]],near=f[b+5],dir=[f[b+6],f[b+7],f[b+8]],far=f[b+9];
  let hit=Infinity,glass=false,glassSelf=false;
  for(const box of boxes){const t=intersect(origin,dir,near,far,box);if(box.glass){glass||=Number.isFinite(t);glassSelf||=Number.isFinite(t)&&origin.every((x,k)=>x>=box.min[k]&&x<=box.max[k]);}else hit=Math.min(hit,t);}
  const blocked=Number.isFinite(hit);
  if((flags&F.distancePromoted)&&(!blocked||pending||vis>.001)){report.promotedProofError++;error("promoted black certificate",i,origin,dir,hit,glass,vis,flags);}
  if((flags&F.distancePromoted)&&!pending&&!glass&&blocked&&(flags&F.traced)){
    const surface=Math.min(...boxes.filter(b=>!b.glass).map(b=>intersectSurface(origin,dir,near,far,b)));const distance=decodeFloat16((raw[i]>>>16)&0x7fff),d=Math.abs(distance-surface);
    report.promotedDistanceCompared++;report.promotedDistanceMaxAbsM=Math.max(report.promotedDistanceMaxAbsM,d);
    if(d>Math.max(.006,.001*surface)||!Number.isFinite(surface)){report.promotedDistanceError++;error("promoted nearest distance",i,origin,dir,surface,glass,vis,flags);}
  }
  if(!short&&glass&&!glassSelf&&!blocked&&(flags&F.traced)&&!pending){
    report.transparentExact++;
    const tint=u[b+11],r=tint&255,g=(tint>>>8)&255,blue=(tint>>>16)&255;
    if(Math.max(r,g,blue)-Math.min(r,g,blue)>10)report.transparentTinted++;
  }
  if(short){
   if(flags&F.proofLit){
    report.shortLit++;
    if(blocked||glass){report.falseLit++;if(glass){if(glassSelf)report.falseGlassSelf++;else report.falseGlassExternal++;}error("falseLit",i,origin,dir,hit,glass,vis,flags);}
    if(pending||vis<.999){report.shortFinalWrong++;error("lit output",i,origin,dir,hit,glass,vis,flags);}
   }else if(flags&F.proofDark){
    report.shortDark++;if(!blocked){report.falseDark++;error("falseDark",i,origin,dir,hit,glass,vis,flags);}
    if(pending||vis>.001){report.shortFinalWrong++;error("dark output",i,origin,dir,hit,glass,vis,flags);}
   }else {report.shortWithoutProof++;error("uncertified shortcut",i,origin,dir,hit,glass,vis,flags);}
   detail.push({i,blocked,glass,vis,origin,dir,tint:u[b+11]});
  }else if((flags&F.traced)&&!pending&&!glass) {
   report.referenceTraced++;
   if(blocked&&vis>.001){report.traceFalseClear++;error("traced false clear",i,origin,dir,hit,glass,vis,flags);}
   if(!blocked&&vis<.999){report.traceFalseDark++;error("traced false dark",i,origin,dir,hit,glass,vis,flags);}
  }
 }
 for(let j=0;j<tilesX*tilesY;j++){
  const tile=unpackSunShadowTileEvidenceCpu(tileBytes,j);
  if(tile.certState===0&&mix[j*2]>0&&mix[j*2+1]>0){report.mixedUnknownTiles++;report.mixedShort+=mix[j*2];}
 }
 return {report,detail};
}
export async function runR216SolarPixelCertificateGpu(candidateOnly=false){
 const renderer=new Renderer({enableVsm:true,enablePhysicalEnvironment:true,autoExposure:false,fixedExposure:1,
   vsmResourceBudget:{atlasMiB:64},globalIllumination:{enabled:false},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false}});
 const errs=[];let target;
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});
  const dev=renderer.device;dev.addEventListener("uncapturederror",e=>errs.push(e.error.message));
  renderer.resize(W,H);renderer.fsr3_enabled=false;renderer.bloom_enabled=false;renderer.temporal_jitter_enabled=false;
  renderer.setVsmSettings({filterMode:"stable-pcf",dirtyPageBudget:48,adaptiveDirtyPageBudget:false,lightSize:1});
  target=dev.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
  const scene=new Scene();scene.physical_environment.setSource("physical");const v=[.36,.88,.31],l=Math.hypot(...v);
  scene.physical_environment.setSun(v.map(x=>x/l),[10,10,10]);scene.contactShadows.enabled=true;
  const matte=new StandardMaterial();matte.diffuse_color.set(.7,.7,.7,1);matte.roughness_factor=.9;
  const floor=Mesh.from(new BoxGeometry(32,.2,32),matte);floor.position.set(0,-.1,0);floor.castShadow=false;floor.receiveShadow=true;scene.add(floor);
  const boxes=[];
  const addBox=(name,center,dims,mat=matte,glass=false)=>{
   const mesh=Mesh.from(new BoxGeometry(...dims),mat);mesh.name=name;mesh.position.set(...center);mesh.castShadow=true;mesh.receiveShadow=true;scene.add(mesh);
   const ref={name,min:center.map((x,i)=>x-dims[i]/2),max:center.map((x,i)=>x+dims[i]/2),glass};boxes.push(ref);return {mesh,ref,dims};
  };
  addBox("blocker",[-1.5,1.6,-.5],[2.8,3.2,2.5]);
  addBox("thin rod",[1.8,1.2,.4],[.10,2.4,.10]);
  const mover=addBox("movable",[3.2,.9,-2.0],[1.3,1.8,1.1]);
  addBox("low ledge",[.6,.25,2.1],[2,.5,.22]);
  // The cooperative domain must have enough actual TLAS leaves. Additional
  // authored closed casters are part of the independent analytic reference.
  if(candidateOnly===true)for(let i=0;i<8;i++)addBox("coherent candidate "+i,[-4.5+(i%4)*3,.5,-4.5+Math.floor(i/4)*8.0],[.22,1,.22]);
  const camera=new PerspectiveCamera({aspect:W/H,fov:55,near:0.1,far:130});camera.position.set(0,7,8);camera.lookAt({x:0,y:0,z:0});camera.update();
  const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});
  const sun=renderer._sunShadowPass;sun.certPixelAuditEnabled=true;sun.traceAuditEnabled=true;
  let routing=null;
  const original=sun.encode;sun.encode=function(cmd,input){
   const result=original.call(this,cmd,{...input,frameIndex:PHASE});
   if(result)routing={queryTrans:input.shadowQuery?.hasTransparentShadowCasters??false,
    hasBounds:input.transparentCasterBounds!==null&&input.transparentCasterBounds!==undefined,
    bounds:input.transparentCasterBounds,rawTint:!!this.rawTint,queryReady:input.shadowQuery?.shadowInlineReady??false};
   return result;
  };
  const renderN=async(n=1)=>{
   await renderer.prepare(scene);const goal=renderer.frame_count+n,deadline=performance.now()+45000;
   while(renderer.frame_count<goal){renderer.render(view);await new Promise(r=>setTimeout(r,4));check(performance.now()<deadline,"Solar certificate frame timeout");}
   await dev.queue.onSubmittedWorkDone();check(errs.length===0,"GPU validation "+errs.join(";"));
  };
  const capture=async()=>{
   const a=sun.tileEvidenceAudit;if(!(a.traceAuditBuffer?.size>HEADER*4&&a.rawVisDistBuffer&&a.tileEvidenceBuffer))return null;
   const [audit,raw,tile]=await Promise.all([read(dev,a.traceAuditBuffer),read(dev,a.rawVisDistBuffer,N*4),read(dev,a.tileEvidenceBuffer,a.tileCount*16)]);
   return {audit,raw:new Uint32Array(raw),tile};
  };
  const compare=async(name)=>{
   sun.certAuditForceTrace=false;let normal=null,judgment=null;let cold=null;
   const deadline=performance.now()+50000;
   for(let k=0;k<2000&&performance.now()<deadline;k++){await renderN(1);normal=await capture();if(!normal)continue;
    judgment=classify(normal.audit,normal.raw,normal.tile,boxes);
    if(judgment.report.short>0&&judgment.report.mixedShort>0){
      if(cold===null)cold={routing,report:judgment.report};
      if(name!=="mixed-transparent"||routing?.rawTint)break;
    }
   }
   check(judgment!==null,"Pixel audit never became available; actual owner="+JSON.stringify({size:sun.tileEvidenceAudit.traceAuditBuffer?.size,enabled:sun.certPixelAuditEnabled,ownerSame:renderer._sunShadowPass===sun,routing}));
   const n=judgment.report;const normalRouting=routing;
   // Forced result is deliberately NOT the oracle for certificate correctness.
   sun.certAuditForceTrace=true;await renderN(2);const forced=await capture();check(forced!==null,"Forced audit unavailable");const fr=classify(forced.audit,forced.raw,forced.tile,boxes).report;
   let forcedDisagreement=0,forcedMissing=0,forcedTintDisagreement=0;
   const fu=new Uint32Array(forced.audit);
   for(const item of judgment.detail){
    const j=item.i*STRIDE+HEADER,vis=decodeFloat16(forced.raw[item.i]&0x7fff);
    if(!(fu[j]&F.traced)&&!(fu[j]&F.handoff))forcedMissing++;
    if((forced.raw[item.i]&0x80000000)||Math.abs(item.vis-vis)>.001)forcedDisagreement++;
    if(fu[j+11]!==item.tint)forcedTintDisagreement++;
   }
   sun.certAuditForceTrace=false;
   const report={name,normal:n,forced:fr,normalRouting,cold,forcedRouting:routing,forcedDisagreement,forcedTintDisagreement,forcedMissing,traceSavings:fr.traced-n.traced,triangleSavings:fr.actualTriangleTests-n.actualTriangleTests};
   check(n.short>0&&n.mixedShort>0,"Mixed UNKNOWN tile short-circuit control absent "+JSON.stringify(report));
   check(n.eligibleLost===0&&n.duplicate===0&&n.queueUnseen===0&&n.routeLost===0&&n.falseLit===0&&n.falseDark===0&&n.shortWithoutProof===0&&n.shortFinalWrong===0&&n.promotedDistanceError===0&&n.promotedProofError===0&&n.traceFalseClear===0&&n.traceFalseDark===0&&forcedDisagreement===0&&forcedTintDisagreement===0,
     "Actual certificate failure against independent authored geometry "+JSON.stringify(report));
   return report;
  };
  await renderN(12);
  const opaque=await compare("opaque-static");
  if(candidateOnly===true){
    // Same real current receiver/source/ray phase in the original production
    // renderer. Force tracing only in this correctness fixture, never ordinary P.
    sun.certAuditForceTrace=true;
    sun.tileCandidateTraversalEnabled=false;
    await renderN(2);const a0=await capture();
    await renderN(1);const a1=await capture();
    check(a0&&a1,"Exact current ordinary traversal control absent");
    let aa=0;for(let i=0;i<N;i++)aa+=Number(a0.raw[i]!==a1.raw[i]);
    check(aa===0,"Current exact A/A raw is not stable; cannot judge candidate: "+aa);
    sun.tileCandidateTraversalEnabled=true;
    await renderN(1);
    const candidatePipelines=[...sun.cwbvhPipelines.entries()].filter(([key])=>key.split("/")[6]==="1");
    check(candidatePipelines.length>0,"Cooperative exact shader was not requested by the real production query");
    await Promise.all(candidatePipelines.map(([,entry])=>entry.ready));
    check(candidatePipelines.every(([,entry])=>entry.pipeline!==undefined),"Cooperative exact pipeline not ready");
    await renderN(2);
    const candidate=await capture();check(candidate,"Cooperative candidate receipt absent");
    const u=new Uint32Array(candidate.audit);
    let used=0,rawMismatch=0,pending=0;
    for(let i=0;i<N;i++){
      const flags=u[HEADER+i*STRIDE];used+=Number((flags&F.tileCandidateUsed)!==0);
      rawMismatch+=Number(candidate.raw[i]!==a1.raw[i]);pending+=Number((candidate.raw[i]&0x80000000)!==0);
    }
    const reference=classify(candidate.audit,candidate.raw,candidate.tile,boxes).report;
    const controlAudit=new Uint32Array(a1.audit);
    const result={kind:"real candidate correctness only",used,rawMismatch,aa,pending,reference,compiledCandidateKeys:candidatePipelines.map(([key])=>key),
      exactControlTlas:controlAudit[2],candidateTlas:u[2],exactControlTriangles:controlAudit[4],candidateTriangles:u[4]};
    console.log("CORE_GV_SOLAR_TILE "+JSON.stringify(result));
    check(used>0&&rawMismatch===0&&pending===0&&reference.traceFalseClear===0&&reference.traceFalseDark===0,
      "Actual candidate exact source mismatch or inactive "+JSON.stringify(result));
    sun.tileCandidateTraversalEnabled=false;sun.certAuditForceTrace=false;sun.encode=original;
    return result;
  }
  // Change the same object's physical transform, not a replacement fixture.
  mover.mesh.position.set(2.2,.9,-1.4);const center=[2.2,.9,-1.4];mover.ref.min=center.map((x,i)=>x-mover.dims[i]/2);mover.ref.max=center.map((x,i)=>x+mover.dims[i]/2);
  await renderN(1);const moving=await compare("moving-opaque");check(opaque.normal.promotedDistanceCompared>0&&moving.normal.promotedDistanceCompared>0,"No actual promoted distance positive control");
  const glassMat=new StandardMaterial();glassMat.diffuse_color.set(1,.05,.05,.35);glassMat.transparency_mode=TransparencyMode.Transparent;
  glassMat.roughness_factor=.05;glassMat.ior_factor=1.5;glassMat.attenuation_color.set(1,.02,.02);glassMat.attenuation_distance=.18;glassMat.thickness_factor=.2;
  addBox("colored slab",[-3.4,1.3,1.4],[1.8,.22,1.8],glassMat,true);await renderN(6);
  // Preserve actual demand while making only the transmissive PSO temporarily
  // unavailable, as in the naturally observed cold false certificate.
  const ensure=sun.ensureCwbvhPipeline;let forcedCold=null;
  sun.ensureCwbvhPipeline=function(transmissive,...args){
    const r=ensure.call(this,transmissive,...args);return transmissive?{...r,pipeline:undefined}:r;
  };
  try{
    const deadline=performance.now()+45000;
    while(performance.now()<deadline){
      await renderN(1);const c=await capture();if(!c)continue;
      const n=classify(c.audit,c.raw,c.tile,boxes).report;
      if(routing?.queryTrans&&routing?.hasBounds&&n.routePending>0){
        forcedCold={routing,report:n};
        check(n.falseLit===0&&n.falseDark===0&&n.routeLost===0&&n.eligibleLost===0&&n.short>0&&n.mixedShort>0&&n.finalPending>=n.routePending,
          "Cold transparent region false certificate "+JSON.stringify(forcedCold));break;
      }
    }
    check(forcedCold!==null,"No actual cold transparent route pending control: "+JSON.stringify(routing));
  }finally{sun.ensureCwbvhPipeline=ensure;}
  const glass=await compare("mixed-transparent");
  check(glass.normal.transparentExact>0&&glass.normal.transparentTinted>0,"Real warm transparent exact tint absent "+JSON.stringify(glass.normal));
  camera.position.set(0,52,21);camera.lookAt({x:0,y:0,z:0});camera.update();
  // Near/far handoff must not silently remove a real colored blocker.
  let far=null;const farDeadline=performance.now()+45000;
  while(performance.now()<farDeadline){
    await renderN(1);const c=await capture();if(!c)continue;
    const n=classify(c.audit,c.raw,c.tile,boxes).report;
    if(n.transparentTinted>0&&n.routePending===0){far=n;break;}
  }
  check(far!==null&&far.falseLit===0&&far.falseDark===0&&far.routeLost===0,"No qualified far transparent path "+JSON.stringify(far));
  // Recompute *net* production cost on the corrected glass scene, not on
  // the diagnostic pixel-audit kernels. Fixed phase, identical camera and
  // geometry, with real hardware timestamps around the whole Sun owner.
  camera.position.set(0,7,8);camera.lookAt({x:0,y:0,z:0});camera.update();
  sun.certPixelAuditEnabled=false;sun.traceAuditEnabled=false;sun.certAuditForceTrace=false;
  await renderN(8);
  let timing=null;
  if(dev.features.has("timestamp-query")){
    const qset=dev.createQuerySet({type:"timestamp",count:2}),resolve=dev.createBuffer({size:16,usage:GPUBufferUsage.QUERY_RESOLVE|GPUBufferUsage.COPY_SRC}),
      readback=dev.createBuffer({size:16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
    const savedFactory=dev.createCommandEncoder.bind(dev),frozenEncode=sun.encode;
    let track=null;
    dev.createCommandEncoder=function(desc){
      const encoder=savedFactory(desc),finish=encoder.finish.bind(encoder);
      encoder.finish=function(args){
        if(track?.stamped&&track.encoder===encoder){encoder.resolveQuerySet(qset,0,2,resolve,0);encoder.copyBufferToBuffer(resolve,0,readback,0,16);}
        return finish(args);
      };
      return encoder;
    };
    sun.encode=function(cmd,input){
      if(!track||track.stamped)return frozenEncode.call(this,cmd,input);
      const encoder=cmd.gpu_encoder;
      encoder.beginComputePass({timestampWrites:{querySet:qset,beginningOfPassWriteIndex:0}}).end();
      const start=performance.now(),ok=frozenEncode.call(this,cmd,input);const cpu=performance.now()-start;
      encoder.beginComputePass({timestampWrites:{querySet:qset,endOfPassWriteIndex:1}}).end();
      if(ok)Object.assign(track,{stamped:true,encoder,cpu});
      return ok;
    };
    const measure=async(leg)=>{
      sun.certAuditForceTrace=leg==="B";
      for(let attempt=0;attempt<20;attempt++){
        track={stamped:false};
        await renderN(1);
        if(!track.stamped)continue;
        await readback.mapAsync(GPUMapMode.READ);const ticks=new BigUint64Array(readback.getMappedRange().slice(0));readback.unmap();
        const ms=Number(ticks[1]-ticks[0])/1e6,cpu=track.cpu;track=null;
        if(ms>=0&&ms<1000)return {leg,ms,cpu};
      }
      throw new Error("Actual hardware timestamp scope unavailable");
    };
    try{
      const noise=[],abba=[];
      for(const leg of ["A","A","A","A"])noise.push(await measure(leg));
      for(const leg of ["A","B","B","A","A","B","B","A","A","B","B","A"])abba.push(await measure(leg));
      const median=a=>{const s=[...a].sort((a,b)=>a-b);return (s[(s.length-1)>>1]+s[s.length>>1])/2;};
      const a=median(abba.filter(x=>x.leg==="A").map(x=>x.ms)),b=median(abba.filter(x=>x.leg==="B").map(x=>x.ms));
      const baseNoise= Math.max(...noise.map(x=>x.ms))-Math.min(...noise.map(x=>x.ms));
      timing={selectiveMs:a,forcedMs:b,savedMs:b-a,aaRangeMs:baseNoise,noise,abba,diagnosticAuditBytes:sun.tileEvidenceAudit.traceAuditBuffer?.size??0};
      check(timing.diagnosticAuditBytes===0,"Net-cost timing included a cold audit");
    }finally{track=null;sun.encode=frozenEncode;dev.createCommandEncoder=savedFactory;qset.destroy();resolve.destroy();readback.destroy();}
  }
  sun.certAuditForceTrace=false;sun.encode=original;
  return {ok:true,opaque,moving,forcedCold,glass,far,timing,phase:PHASE,reference:"independent double precision ray-AABB on actual authored closed boxes",gpuErrors:errs};
 }finally{target?.destroy();renderer.destroy();}
}

export function runCoreGvSolarTileGpu(){return runR216SolarPixelCertificateGpu(true);}

/** Actual WorldSceneQuery current source and GiExactTrace old/new control.
 * Test-only fixed rays on the live source command; no synthetic source flags.
 * Positive non-shadow-casting MASK and a new-command unknown certificate remain
 * full production coverage. */
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {Geometry} from "../../.test-dist/geometry/Geometry.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {TransparencyMode,DrawSide} from "../../.test-dist/material/enums.js";
import {WorldSceneQuery} from "../../.test-dist/render/WorldSceneQuery.js";
import {GiExactTrace} from "../../.test-dist/render/gi/GiExactTrace.js";
import {GPUCommandContext} from "../../.test-dist/framegraph/GPUCommandContext.js";
import {GPU_INSTANCE_FLAGS} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {GI_SCENE_RAY_BYTES,GI_SCENE_HIT_BYTES} from "../../.test-dist/shaders/gi/gi_scene_query.js";
import {armCaptureOverrides,clearCaptureOverrides,captureOverrideState} from "../../.test-dist/devtools/CaptureOverrides.js";
import {authoredTexture,evaluationImageKernels,releaseFixtureTexture} from "./texture-fixture.mjs";
import {constantEnvironment} from "./reference/gi-scene-reference.mjs";
const W=96,H=64;
function plane(id){return new Geometry({sourceId:id,indices:new Uint16Array([0,1,2,0,2,3]),attributes:[
 {semantic:"position",data:Float32Array.of(-1,-1,0,1,-1,0,1,1,0,-1,1,0),componentCount:3},
 {semantic:"normal",data:Float32Array.of(0,0,1,0,0,1,0,0,1,0,0,1),componentCount:3},
 {semantic:"uv0",data:Float32Array.of(0,0,1,0,1,1,0,1),componentCount:2}]});}
export async function runTransportExactZeroAlphaGpuOracle(){
 const errors=[],failures=[],alloc=[],rows=[],started=performance.now(),deadline=started+90000,sleep=ms=>new Promise(r=>setTimeout(r,ms));
 const check=(c,m)=>{if(!c)failures.push(m);};
 const renderer=new Renderer({imageTextureKernels:await evaluationImageKernels(),enableVsm:false,enablePhysicalEnvironment:true,autoExposure:false,fixedExposure:1,
 globalIllumination:{enabled:true,profile:"performance"},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false},requiredLimits:{maxStorageBuffersPerShaderStage:16}});
 const original=WorldSceneQuery.prototype.encodeFrame,oldOverrides=captureOverrideState().off;
 let target,texture,device,trace,scene,view,phase="absent",receipt=null,latest=null,heightPending=null,heightOwner=null;
 const count=4,hitBytes=count*GI_SCENE_HIT_BYTES*2;
 const make=(label,size,usage)=>{const b=device.createBuffer({label,size,usage});alloc.push(b);return b;};
 let rayBuf;
 function encodeLeg(command,query,materials,revert,stage,existingHits=null,oldStaging=false,rayCount=count){
   const names=["stagingRequests","stagingUploads","stagingBytesUploaded","stagingCopies","stagingCopyBytes"];
   const before=query.lastExactQueryBindingEvidence?.commandId===command.id?{...query.lastExactQueryBindingEvidence}:{};
   const previous=captureOverrideState().off,begin=command.beginComputePass,labels=[];
   command.beginComputePass=function(desc,...args){if(desc?.label)labels.push(desc.label);return begin.call(this,desc,...args);};
   try{
     armCaptureOverrides([...revert?["revert.transport-exact-zero-alpha"]:[],...oldStaging?["revert.transport-exact-query-staging"]:[]]);
     const hits=existingHits??make("zero-alpha actual hits "+stage,hitBytes,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST);
     // Explicit diagnostic reset prevents same-buffer reuse from hiding an unwritten hit.
     command.clearBuffer(hits,0,hitBytes);
     const read=make("zero-alpha receipt "+stage,hitBytes,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
     trace.trace(command,query,materials,rayBuf,hits,rayCount,undefined,stage,undefined,0,0,true);
     command.copyBufferToBuffer(hits,0,read,0,hitBytes);
     const after=query.lastExactQueryBindingEvidence,staging=Object.fromEntries(names.map(n=>[n,after[n]-(before[n]??0)]));
     return {stage,command:command.id,certificate:query.hasQualifiedZeroAlphaGeometry(command),labels,mask:labels.filter(x=>/MASK/.test(x)).length,height:labels.includes("GI final source height hit attributes"),oldStaging,rayCount,staging,read,hitBuffer:hits};
   }finally{command.beginComputePass=begin;armCaptureOverrides(previous);}
 }
 async function readLeg(leg){
   await leg.read.mapAsync(GPUMapMode.READ);const words=new Uint32Array(leg.read.getMappedRange().slice(0));leg.read.unmap();
   const f=new Float32Array(words.buffer),hitWords=GI_SCENE_HIT_BYTES/4;
   const result={...leg,read:undefined,hitBuffer:undefined,words,hits:Array.from({length:leg.rayCount},(_,i)=>{const j=i*hitWords;return {status:words[j],instance:words[j+1],material:words[j+2],flags:words[j+3],distance:f[j+8]};})};rows.push({...result,words:Array.from(words)});return result;
 }
 async function frame(){const old=renderer.viewStates?.get(view)?.frameCount??0;while((renderer.viewStates?.get(view)?.frameCount??0)===old){if(performance.now()>deadline)throw Error("zero-alpha current View timeout "+renderer._lastFrameDeferral);renderer.render(view,1/60);if((renderer.viewStates?.get(view)?.frameCount??0)===old)await sleep(20);}await device.queue.onSubmittedWorkDone();}
 async function waitForReceipt(){while(!receipt){if(performance.now()>deadline)throw Error("zero-alpha actual source publication timeout "+JSON.stringify(latest));await frame();if(!receipt)await sleep(30);}return receipt;}
 const equal=(a,b)=>a.words.length===b.words.length&&a.words.every((x,i)=>x===b.words[i]);
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});device=renderer.device;device.addEventListener("uncapturederror",e=>errors.push(String(e.error?.message??e)));
  renderer.resize(W,H);renderer.fsr3_enabled=false;renderer.bloom_enabled=false;renderer.temporal_jitter_enabled=false;
  const rays=new Float32Array(count*GI_SCENE_RAY_BYTES/4),u=new Uint32Array(rays.buffer);
  for(const [i,x] of [-.5,.5,2,.2].entries()){const j=i*GI_SCENE_RAY_BYTES/4;rays.set([x,.13,2,.01,0,0,-1,i===3?1:6],j);u[j+9]=1;rays[j+10]=.01;}
  rayBuf=make("zero-alpha fixed physical rays",rays.byteLength,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);device.queue.writeBuffer(rayBuf,0,rays);
  trace=await GiExactTrace.create(device,count);
  scene=new Scene();scene.physical_environment.setSource("authored");scene.physical_environment.setSolarEnabled(false);scene.lights.environment=constantEnvironment([.5,.5,.5]);
  const backMat=new StandardMaterial();backMat.draw_side=DrawSide.Double;backMat.diffuse_color.set(.2,.6,.2,1);
  const back=Mesh.from(plane("transport-zero-alpha-opaque"),backMat);back.position.set(0,0,-1);scene.add(back);
  const mask=new StandardMaterial();mask.draw_side=DrawSide.Double;mask.transparency_mode=TransparencyMode.AlphaTested;mask.alpha_cutoff=.5;mask.diffuse_color.set(.6,.2,.2,1);
  texture=await authoredTexture("base-color-srgb",(x,y,n)=>[255,255,255,x<n/2?255:0],32);mask.texture_albedo=texture;
  const panel=Mesh.from(plane("transport-zero-alpha-positive-mask"),mask);panel.castShadow=false;
  target=device.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
  const camera=new PerspectiveCamera({aspect:W/H,near:.1,far:30});camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:-1});camera.update();
  view=renderer.createView({scene,camera,target,temporal:false,jitter:false,fixedExposure:1});
  WorldSceneQuery.prototype.encodeFrame=function(command,input){
    const s=original.call(this,command,input);
    if(receipt||!s.query||!s.generation||!s.ready||!s.fullMaterials)return s;
    const q=s.query,source=s.generation.source,m=s.fullMaterials.materials;
    const activeMask=source.instanceFlags.reduce((n,f)=>n+Number((f&(GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.AlphaTested))===(GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.AlphaTested)),0);
    latest={phase,sourceCount:source.count,activeMask,geometryRevision:s.epochs.geometryRevision,serial:s.generation.serial,heightReady:q.sourceHeightContextReady,qualified:q.hasQualifiedZeroAlphaGeometry(command),coverage:m.hasCoverage};
    if((phase==="absent"&&activeMask!==0)||(phase==="positive"&&(activeMask===0||!m.hasCoverage)))return s;
    if(!q.sourceHeightContextReady){if(heightOwner!==q){heightOwner=q;heightPending=q.prepareSourceHeightContext().catch(e=>{errors.push(String(e));return false;});}return s;}
    const legs=phase==="absent"?(()=>{
      const a=encodeLeg(command,q,m,true,"zero A old",null,true),h=a.hitBuffer;
      const stagingOld=encodeLeg(command,q,m,false,"same-route staging A",h,true);
      const b=encodeLeg(command,q,m,false,"same-route staging B",h);
      const repeat=encodeLeg(command,q,m,false,"same-shape repeated staging B",h);
      const shapeOld=encodeLeg(command,q,m,false,"two-ray shape staging A",h,true,2);
      const shapeNew=encodeLeg(command,q,m,false,"two-ray shape staging B",h,false,2);
      return [a,b,stagingOld,repeat,shapeOld,shapeNew];
    })():[encodeLeg(command,q,m,false,"positive B")];
    const bindingEvidence={...q.lastExactQueryBindingEvidence};
    receipt={phase,sourceCount:source.count,activeMask,geometryRevision:s.epochs.geometryRevision,serial:s.generation.serial,query:q,materials:m,legs,command,bindingEvidence};
    return s;
  };
  await renderer.prepare(scene);
  const absent=await waitForReceipt();
  const [a,b,stagingOld,repeat,shapeOld,shapeNew]=await Promise.all(absent.legs.map(readLeg));
  check(a.certificate&&b.certificate&&a.command===b.command,"actual same-command absent certificate");
  check(a.mask>0&&b.mask===0&&a.height&&b.height,"zero-alpha old/new actual MASK/height work distinction");
  const bind=absent.bindingEvidence;
  check(bind.commandId===a.command&&bind.requests>bind.creations&&bind.queryRequests>bind.queryCreations&&bind.attributeRequests>bind.attributeCreations&&bind.peakEntries<=128,"actual same-command exact descriptor reuse not observed "+JSON.stringify(bind));
  check(equal(a,b)&&a.hits[0].status===1&&a.hits[1].status===1&&a.hits[2].status===0&&a.hits[3].status===0,"actual zero-alpha hit/miss+all context equivalence");
  const so=stagingOld.staging,sb=b.staging,sr=repeat.staging,sho=shapeOld.staging,shn=shapeNew.staging;
  const copiesEqual=(x,y)=>x.stagingCopies===y.stagingCopies&&x.stagingCopyBytes===y.stagingCopyBytes;
  check(stagingOld.mask===0&&repeat.mask===0&&stagingOld.command===b.command&&repeat.command===b.command&&equal(stagingOld,b)&&equal(b,repeat),"same-route immutable staging A/B/repeat physical equivalence");
  check(so.stagingCopies>=3&&so.stagingUploads===so.stagingRequests&&so.stagingUploads===so.stagingCopies&&copiesEqual(so,sb)&&copiesEqual(sb,sr)&&sb.stagingUploads<so.stagingUploads&&sb.stagingBytesUploaded<so.stagingBytesUploaded&&sr.stagingUploads===0&&sr.stagingBytesUploaded===0,"actual reset copies unchanged; immutable staging upload saving/reuse "+JSON.stringify({so,sb,sr}));
  check(equal(shapeOld,shapeNew)&&shapeNew.hits.length===2&&shapeNew.hits.every(h=>h.status===1)&&copiesEqual(sho,shn)&&shn.stagingUploads>0&&shn.stagingUploads<sho.stagingUploads,"changed true count must upload distinct header and preserve both hits "+JSON.stringify({sho,shn}));
  check(bind.stagingPeakEntries>0&&bind.stagingPeakEntries<=128,"actual bounded staging cache");
  const fresh=GPUCommandContext.create(renderer.graphics,"Renderer/visibility-frame");let unknown,unknownBinding;
  try{unknown=encodeLeg(fresh,absent.query,absent.materials,false,"unknown fresh command B",absent.legs[0].hitBuffer);unknownBinding={...absent.query.lastExactQueryBindingEvidence};fresh.finish();await fresh.gpuDone;}finally{if(!fresh.closed)fresh.abort();}
  const c=await readLeg(unknown);check(unknownBinding.commandId===c.command&&unknownBinding.commandId!==bind.commandId&&unknownBinding.creations>0&&c.staging.stagingUploads>0,"fresh command improperly retained bind groups or staging slice");check(!c.certificate&&c.mask>0&&c.height&&equal(a,c),"unknown command must retain exact coverage and same hits");
  phase="positive";receipt=null;scene.add(panel);
  const present=await waitForReceipt();const d=await readLeg(present.legs[0]);
  check(present.activeMask===1&&!d.certificate&&d.mask>0&&d.height,"actual non-shadow MASK must not obtain negative certificate");
  const both=d.hits.slice(0,2);const masked=both.filter(x=>(x.flags&GPU_INSTANCE_FLAGS.AlphaTested)!==0);
  check(both.every(x=>x.status===1)&&masked.length===1&&Math.abs(masked[0].distance-2)<.001&&both.some(x=>Math.abs(x.distance-3)<.001),"actual solid texel and cutout->back witness");
  check(errors.length===0,errors.join("|"));
  const report={kind:"T actual qualified-zero MASK elimination",absent:{count:absent.sourceCount,serial:absent.serial,revision:absent.geometryRevision,bindingEvidence:bind,unknownBindingEvidence:unknownBinding},present:{count:present.sourceCount,activeMask:present.activeMask,serial:present.serial,revision:present.geometryRevision,bindingEvidence:present.bindingEvidence},rows,failures,errors};
  console.log("TRANSPORT_EXACT_ZERO_ALPHA "+JSON.stringify(report));if(failures.length)throw Error(JSON.stringify(report));return report;
 }finally{WorldSceneQuery.prototype.encodeFrame=original;armCaptureOverrides(oldOverrides);if(trace)await trace.retire();for(const b of alloc)b.destroy();if(texture)releaseFixtureTexture(texture);target?.destroy();renderer.destroy();}
}

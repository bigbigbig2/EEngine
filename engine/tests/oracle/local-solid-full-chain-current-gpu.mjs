import assert from 'node:assert/strict';
import {Renderer} from '../../.test-dist/render/pipeline/RendererCore.js';
import {Scene} from '../../.test-dist/scene/Scene.js';
import {Mesh} from '../../.test-dist/scene/Mesh.js';
import {BoxGeometry} from '../../.test-dist/geometry/BoxGeometry.js';
import {PerspectiveCamera} from '../../.test-dist/camera/PerspectiveCamera.js';
import {StandardMaterial} from '../../.test-dist/material/StandardMaterial.js';
import {DrawSide} from '../../.test-dist/material/enums.js';
import {PointLight} from '../../.test-dist/light/PointLight.js';
import {SecondaryTransport} from '../../.test-dist/render/gi/SecondaryTransport.js';
import {evaluationImageKernels} from './texture-fixture.mjs';

/** Full production same-command A/B of one actual closed source. Reference
 * removes only the optional frozen-scalar certificate; it still runs the
 * exact same source-local geometry and original Native + media + event path.
 * Immutable primary inputs and absolute frame seed are restored before B;
 * the renderer consumes B. No natural full-frame performance measurement. */
export async function runLocalSolidFullChainCurrentGpu(){
 const W=64,H=48,renderer=new Renderer({imageTextureKernels:await evaluationImageKernels(),enableVsm:true,autoExposure:false,fixedExposure:1,globalIllumination:{enabled:true},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false}});
 const original=SecondaryTransport.prototype.encode;
 let device,target,frame=0,lastRoute=null,lastReference=null,sourceReady=false,captures=[],last=null;const errors=[];
 function dispose(row){for(const r of row.buffers)r.destroy();}
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext('webgpu')});device=renderer.device;device.addEventListener('uncapturederror',e=>errors.push(e.error.message));
  renderer.resize(W,H);renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;renderer.setToneMapping('neutral');
  target=device.createTexture({size:[W,H],format:'rgba8unorm',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING});
  const scene=new Scene();scene.volumetrics.configureHeight({enabled:true,froxelEnabled:false,noiseStrength:0,scattering:[.00015,.00015,.00015],extinction:[.0002,.0002,.0002]});
  const glass=new StandardMaterial();glass.diffuse_color.set(.94,.98,.97,1);glass.metallic_factor=0;glass.roughness_factor=.018;glass.transmission_factor=.93;glass.ior_factor=1.52;glass.thickness_factor=.25;glass.attenuation_color.set(.88,.96,.94,1);glass.attenuation_distance=1.8;glass.draw_side=DrawSide.Double;
  scene.add(Mesh.from(new BoxGeometry(1.6,1.6,.25),glass));
  const matte=new StandardMaterial();matte.diffuse_color.set(.65,.55,.5,1);matte.roughness_factor=.85;matte.draw_side=DrawSide.Double;
  const wall=Mesh.from(new BoxGeometry(4,4,.02),matte);wall.position.set(0,0,-1);scene.add(wall);
  const light=new PointLight();light.position.set(.25,.2,-.65);light.intensity=18;light.distance=8;light.casts_shadow=true;scene.add(light);
  const camera=new PerspectiveCamera({aspect:W/H,fov:50,near:.05,far:30});camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:0});camera.update();
  const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});await renderer.prepare(scene);
  SecondaryTransport.prototype.encode=function(command,input,scratch){
    if(input.consumerDomain!=='glass'||!scratch)return original.call(this,command,input,scratch);
    const solids=input.mediumBounds?.uniformSolids??[];const current=solids.some(s=>s.surface);
    if(!current||!sourceReady||captures.length||!lastRoute?.localSolidSources){const r=original.call(this,command,input,scratch);sourceReady=current;lastRoute=this.lastCommandReceipt?.broadReadiness?.glass??lastRoute;return r;}
    const buffers=[];const make=(size,usage)=>{const b=device.createBuffer({size,usage});buffers.push(b);return b;};
    const COPY_SRC=GPUBufferUsage.COPY_SRC,COPY_DST=GPUBufferUsage.COPY_DST,READ=COPY_DST|GPUBufferUsage.MAP_READ;
    const copy=(buffer,size=buffer.size)=>{const r=make(size,READ);command.copyBufferToBuffer(buffer,0,r,0,size);return r;};
    const originals=new Set([input.primaryRays,input.primaryHits,input.primaryExactMaterials,input.primaryLegacyStatus.buffer,input.primaryOrigins,input.primaryArgs,scratch.extensionCounter,scratch.paths,...(input.primaryMedium?[input.primaryMedium]:[])]);
    const saved=[];
    for(const b of originals){assert.ok((b.usage&(COPY_SRC|COPY_DST))===(COPY_SRC|COPY_DST),`immutable primary or persistent input needs copy usage ${b.label}`);const c=make(b.size,COPY_SRC|COPY_DST);command.copyBufferToBuffer(b,0,c,0,b.size);saved.push([b,c]);}
    const initialCount=copy(input.primaryArgs,16),a=[],b=[];
    const options=(base,rows)=>({...base,serviceWaves:16,diagnosticLocalRoute:(cmd,x)=>{if(x.depth!==1)return;rows.push({type:'local',wh:copy(x.localDebt??x.world,64),ah:copy(x.actual,16),mh:copy(x.material,16),map:copy(x.map),rays:copy(x.rays),facts:copy(x.hits),debtResults:x.localDebtResults?copy(x.localDebtResults):null});},diagnosticCensus:(cmd,x)=>{rows.push({type:'wave',depth:x.depth,paths:copy(x.paths),out:copy(x.outgoing),args:copy(x.nextArgs,16)});}});
    // Surface certificate controls ONLY the source-local material fusion.
    // All actual optical bulk, bounds, material sources and ray seeds are unchanged.
    const refBounds={...input.mediumBounds,uniformSolids:solids.map(({surface,...s})=>s)};
    let ra=original.call(this,command,options({...input,mediumBounds:refBounds},a),scratch);
    if(ra.encoded&&!ra.reason&&ra.resumeCurrent)ra=ra.resumeCurrent(16);
    lastReference=this.lastCommandReceipt?.broadReadiness?.glass??null;
    const snap=r=>r.outgoing&&r.paths?{out:copy(r.outgoing),paths:copy(r.paths),survivors:r.survivorQueue?{args:copy(r.survivorQueue.args,16),map:copy(r.survivorQueue.map),rays:copy(r.survivorQueue.rays)}:null}:null;
    const sa=snap(ra);for(const [dst,src] of saved)command.copyBufferToBuffer(src,0,dst,0,dst.size);
    let rb=original.call(this,command,options(input,b),scratch);if(rb.encoded&&!rb.reason&&rb.resumeCurrent)rb=rb.resumeCurrent(16);const sb=snap(rb);lastRoute=this.lastCommandReceipt?.broadReadiness?.glass??null;
    const row={frame,sourceFrame:input.frameIndex,ra:{encoded:ra.encoded,reason:ra.reason,waves:ra.serviceWaves},rb:{encoded:rb.encoded,reason:rb.reason,waves:rb.serviceWaves},referenceRoute:lastReference,currentRoute:lastRoute,initialCount,a,b,sa,sb,buffers,aborted:false};captures.push(row);command.onAborted.addOne(()=>{row.aborted=true;dispose(row);});return rb;
  };
  let result=null;const until=performance.now()+200000;
  while(!result&&frame<96&&performance.now()<until){
   const before=renderer.frame_count;while(renderer.frame_count===before&&performance.now()<until){renderer.render(view);await new Promise(r=>setTimeout(r,4));}
   assert.ok(renderer.frame_count>before);await device.queue.onSubmittedWorkDone();frame++;assert.deepEqual(errors,[]);
   // Real actual in-flight PSOs, not blind frame padding.
   let q=renderer.pipelinePreparationEvidence();while((q.active||q.queued)&&performance.now()<until){if(q.failed)throw Error(JSON.stringify(q));await new Promise(r=>setTimeout(r,250));q=renderer.pipelinePreparationEvidence();}
   const rows=captures;captures=[];
   for(const row of rows){if(row.aborted)continue;const la=row.a.find(x=>x.type==='local'),lb=row.b.find(x=>x.type==='local');last={frame:row.frame,sourceFrame:row.sourceFrame,referenceRoute:row.referenceRoute,currentRoute:row.currentRoute,ra:row.ra,rb:row.rb,actualLocal:!!lb,referenceLocal:!!la};
    try{
     if(!row.referenceRoute?.localPrepared||row.referenceRoute.localSolidSources!==0||!row.currentRoute?.localSolidSources||!la||!lb||!row.ra.encoded||row.ra.reason||!row.rb.encoded||row.rb.reason||!row.sa||!row.sb)continue;
     const read=async buffer=>{await buffer.mapAsync(GPUMapMode.READ);const a=new Uint32Array(buffer.getMappedRange().slice(0));buffer.unmap();return a;};
     const n=(await read(row.initialCount))[3],wa=await read(la.wh),wb=await read(lb.wh);
     last={...last,n,localReference:wa[13],localPrefixPaths:wb[13],localPhysicalEvents:wb[12],directDebt:wb[7]};assert.ok(wb[12]>0,`actual active certified local prefix must execute, not silently fall back: ${JSON.stringify(last)}`);
     assert.ok(wb[12]>wb[13],"at least one actual path processes multiple physical interfaces in its one local work unit");assert.equal(wa[12],0);assert.ok(wb[7]>0,"actual source candidates are evaluated independently at the local physical events");
     assert.ok(lb.debtResults);const debt=new Float32Array((await read(lb.debtResults)).buffer);let positiveDebt=0;
     for(let i=0;i<wb[7];i++){assert.equal(debt[i*4+3],1,`actual finite local source event ${i}`);if(debt[i*4]>0||debt[i*4+1]>0||debt[i*4+2]>0)positiveDebt++;}
     assert.ok(positiveDebt>0,"actual positive source direct energy is paid, not discarded or inferred black");
     // A prefix may finish multiple real physical interfaces per global wave.
     // Compare the complete path at its own actual final physical depth, not
     // the arbitrary outer service-wave index or queue compaction position.
     const [pa,pb,oa,ob]=await Promise.all([row.sa.paths,row.sb.paths,row.sa.out,row.sb.out].map(read));
     const cap=pa[0];assert.equal(cap,pb[0]);let positive=0,terminal=0,physicalDiffs=0;const samples=[];
     const compare=(i,label,a,b)=>{if(a.length===b.length&&a.every((x,j)=>x===b[j]))return;physicalDiffs++;if(samples.length<12)samples.push({path:i,field:label,reference:Array.from(a),prefix:Array.from(b)});};
     for(let i=0;i<n;i++){
       const at=4+i*16;compare(i,"actual terminal",[pa[at],pb[at]],[2,2]);
       // Slot y is an execution address for an ordinary terminal and differs
       // after compaction. Real terminal sentinels still have to match.
       if(pa[at+1]>=cap||pb[at+1]>=cap)compare(i,"actual terminal sentinel",pa.subarray(at+1,at+2),pb.subarray(at+1,at+2));
       compare(i,"physical state (depth/seed/L/beta/position)",pa.subarray(at+2,at+16),pb.subarray(at+2,at+16));
       compare(i,"actual outgoing",oa.subarray(i*4,i*4+4),ob.subarray(i*4,i*4+4));
       if((pa[1]&2)!==0){const at=4+cap*16+i*4;compare(i,"actual medium",pa.subarray(at,at+4),pb.subarray(at,at+4));const depth=pa[at];if(depth){const stride=(pa[1]&1)?1:(pa[1]&8)?5:8;const at2=4+cap*20+i*stride*4;compare(i,"actual boundary",pa.subarray(at2,at2+(stride===8?depth*8:stride===5?4+depth*4:4)),pb.subarray(at2,at2+(stride===8?depth*8:stride===5?4+depth*4:4)));}}
       if((pa[1]&4)!==0){const at=4+cap*((pa[1]&1)?6:(pa[1]&8)?10:13)*4+i*4;compare(i,"actual gas prefix",pa.subarray(at,at+4),pb.subarray(at,at+4));}
       if(oa[i*4]||oa[i*4+1]||oa[i*4+2])positive++;terminal+=Number(pa[4+i*16]===2&&pb[4+i*16]===2);
     }
     const [survivorsA,survivorsB]=await Promise.all([row.sa.survivors.args,row.sb.survivors.args].map(read));compare(-1,"actual unresolved survivors",[survivorsA[3],survivorsB[3]],[0,0]);
     assert.equal(physicalDiffs,0,JSON.stringify({actual:n,terminal,positive,localPhysicalEvents:wb[12],localPrefixPaths:wb[13],actualSourceDebt:wb[7],positiveSourceDebt:positiveDebt,physicalDiffs,samples}));
     const wavesA=[],wavesB=[];for(const [rows,out] of [[row.a,wavesA],[row.b,wavesB]])for(const x of rows.filter(x=>x.type==='wave'))out.push((await read(x.args))[3]);
     result={correctnessOnly:true,sourceFrame:row.sourceFrame,actual:n,localPhysicalEvents:wb[12],localPrefixPaths:wb[13],actualSourceDebt:wb[7],positiveSourceDebt:positiveDebt,samePrimary:true,sameFinalPhysicalDepthSeedMediumOutgoing:true,terminal,positive,survivors:[0,0],referenceSurvivors:wavesA,prefixSurvivors:wavesB};
    }finally{dispose(row);}
   }
  }
  assert.ok(result,`same-command real closed-source control unavailable ${JSON.stringify(last)}`);return result;
 }finally{SecondaryTransport.prototype.encode=original;for(const row of captures)if(!row.aborted)dispose(row);target?.destroy();renderer.destroy();}
}

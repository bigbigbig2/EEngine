/** Local R5.05 production receipt; copy into engine/tests/oracle and register.
 * Real GI screen->world ray queue, actual TLAS/BLAS, unchanged world shader.
 */
import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { GiScreenProbes } from "../../.test-dist/render/gi/GiScreenProbes.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { armCaptureOverrides,clearCaptureOverrides,captureOverrideState } from "../../.test-dist/devtools/CaptureOverrides.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { readDevToolsFrames } from "../../.test-dist/devtools/FrameQueries.js";
import { prepareRendererProfile } from "../../.test-dist/devtools/RendererInstrumentation.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { DrawSide } from "../../.test-dist/material/enums.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { constantEnvironment } from "./reference/gi-scene-reference.mjs";
import { awaitWithin,awaitR5ActualReady } from "./reference/r5-ready.mjs";
const W=1280,H=720,MARK=0x52353035;
function plane(id,half,down=false){
 return new Geometry({sourceId:id,indices:new Uint16Array(down?[0,2,1,0,3,2]:[0,1,2,0,2,3]),attributes:[
  {semantic:"position",data:new Float32Array([-half,0,-half,-half,0,half,half,0,half,half,0,-half]),componentCount:3},
  {semantic:"normal",data:new Float32Array(Array.from({length:4},()=>[0,down?-1:1,0]).flat()),componentCount:3},
  {semantic:"uv0",data:new Float32Array([0,0,0,1,1,1,1,0]),componentCount:2}
 ]});
}
function matte(){let m=new StandardMaterial();m.diffuse_color.set(.6,.6,.6,1);m.roughness_factor=1;m.specular_factor=0;m.draw_side=DrawSide.Front;return m;}
async function read(device,buffer,bytes){const b=device.createBuffer({size:bytes,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});const c=device.createCommandEncoder();c.copyBufferToBuffer(buffer,0,b,0,bytes);device.queue.submit([c.finish()]);await b.mapAsync(GPUMapMode.READ);const u=new Uint32Array(b.getMappedRange().slice(0));b.unmap();b.destroy();return u;}
export async function runR505TangentClearanceGpu(options={}){
 const requestOrdinary=options.ordinary===true;
 const renderer=new Renderer({autoExposure:false,fixedExposure:1,ambientOcclusion:{enabled:false},imageTextureKernels:await evaluationImageKernels(),globalIllumination:{enabled:true,profile:"performance",contactOcclusion:0}});
 const errors=[];const scene=new Scene();
 const oldEncode=GiScreenProbes.prototype.encode,oldPass=GPUCommandContext.prototype.beginComputePass,priorOverride=captureOverrideState();
 let frozen=false,querySet,queryResolve,queryRead,encodedScope=0,actualScreen=null;const readiness=[];
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});const device=renderer.device;device.addEventListener("uncapturederror",e=>errors.push(e.error.message));
  renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;renderer.bloom_enabled=false;renderer.resize(W,H);renderer.devtools.setMode("off");
  if(device.features.has("timestamp-query")){
   querySet=device.createQuerySet({type:"timestamp",count:2});
   queryResolve=device.createBuffer({size:256,usage:GPUBufferUsage.QUERY_RESOLVE|GPUBufferUsage.COPY_SRC});
   queryRead=device.createBuffer({size:16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  }
  GPUCommandContext.prototype.beginComputePass=function(desc,scopeId){
   if(frozen&&scopeId===241&&querySet){encodedScope++;return oldPass.call(this,{...desc,timestampWrites:{querySet,beginningOfPassWriteIndex:0,endOfPassWriteIndex:1}},scopeId);}
   return oldPass.call(this,desc,scopeId);
  };
  GiScreenProbes.prototype.encode=function(command,input){
   const before=encodedScope,ok=oldEncode.call(this, command, frozen?{...input,frameIndex:246,resetHistory:true}:input);
   if(ok)actualScreen={submittedFrame:renderer.frame_count+1,params:Array.from(new Uint32Array(this.paramsData.slice(0))),physical:input.physical!==null};
   if(ok&&frozen&&querySet&&encodedScope>before){assert.equal(encodedScope,before+1);command.gpu_encoder.resolveQuerySet(querySet,0,2,queryResolve,0);command.gpu_encoder.copyBufferToBuffer(queryResolve,0,queryRead,0,16);}
   return ok;
  };
  scene.lights.environment=constantEnvironment([.2,.2,.2]);scene.physical_environment.setSource("authored");scene.physical_environment.setSolarEnabled(false);
  const floorMat=matte(),ceilMat=matte();const floor=Mesh.from(plane("r505-floor",6),floorMat),ceil=Mesh.from(plane("r505-ceiling",6,true),ceilMat);ceil.position.set(0,2,0);scene.add(floor);scene.add(ceil);
  const camera=new PerspectiveCamera({aspect:W/H,fovDegrees:65,near:.03,far:30});camera.position.set(0,1.1,2);camera.lookAt({x:0,y:0,z:0});camera.update();await renderer.prepare(scene);
  async function frame(deadline=performance.now()+120000){const before=renderer.frame_count;while(renderer.frame_count===before&&performance.now()<deadline){renderer.render(scene,camera,1/60);if(renderer.frame_count===before)await new Promise(r=>setTimeout(r,2));if(errors.length)throw Error(errors.join(";"));}assert.equal(renderer.frame_count,before+1,"actual renderer submit");await awaitWithin(device.queue.onSubmittedWorkDone(),deadline,"R505 GPU fence");}
  async function ready(label){const r=await awaitR5ActualReady({renderer,scene,frame,actualScreen:()=>actualScreen,label});readiness.push(r);return r;}
  async function warm(n=8){for(let i=0;i<n;i++){await frame();assert.ok(actualScreen?.submittedFrame===renderer.frame_count&&(actualScreen.params[15]&2048)!==0,"fixed warm must remain actual CWBVH");}}
  async function receipt(raw=false){const g=renderer.globalIlluminationEvidence(scene);if(!g?.worldReady||!g.screens||!actualScreen||actualScreen.submittedFrame!==renderer.frame_count||!(actualScreen.params[15]&2048))return null;
   const res=renderer.globalIlluminationOracleWorldState(scene).screenProbes.oracleViewResources();if(!res)return null;
   const cnt=await read(device,res.counters,16);if(cnt[0]===0)return null;assert.ok(cnt[0]<=res.maxRays);
   const hits=await read(device,res.cwbvhHits,cnt[0]*32),q=await read(device,res.sortedMissQueue,cnt[0]*32);let staticHits=0,certified=0,shifted=0,dynamic=0,unknown=0;const marked=[],certifiedIds=[];
   for(let i=0;i<cnt[0];i++){const at=i*8,kind=hits[at]&3;if(kind===1){staticHits++;if(hits[at+7]!==0)shifted++;if(hits[at+5]===MARK&&hits[at+7]===0){certified++;certifiedIds.push(q[at+3]);if(marked.length<24)marked.push({id:q[at+3],slot:hits[at]>>>2,hitTBits:hits[at+2],normalBits:hits[at+1]});}}else if(kind===2)dynamic++;else if(kind===0)unknown++;}
   const result={misses:cnt[0],accepted:cnt[1],staticHits,certified,shifted,dynamic,unknown,marked};
   if(raw)result.certifiedIds=certifiedIds.sort((a,b)=>a-b);
   if(raw){result.rows=Array.from({length:cnt[0]},(_,i)=>{const at=i*8,a=Array.from(q.slice(at,at+8)),b=Array.from(hits.slice(at,at+8));if((b[0]&3)===1&&b[5]===MARK&&b[7]===0)b[5]=0;return {id:a[3],input:a,result:b};}).sort((a,b)=>a.id-b.id);}
   return result;
  }
  await ready("R505 original two-plane world");await warm();
  const positive=[];for(let i=0;i<3;i++){await frame();const r=await receipt();assert.ok(r,"qualified source frame disappeared");positive.push(r);}
  assert.ok(positive.some(r=>r.certified>0),"no actual certified tangent skip on two connected planar source faces: "+JSON.stringify(positive.slice(-4)));
  // Cost comparator: identical actual frozen ray inputs, source/camera,
  // same scope-241 producer/consumer. Only capture-only exact guard revert
  // changes. No timing or quality claim if any actual queue differs.
  const comparison=[],qualityLegs=[];let baseline=null,eligibleMarks=[];frozen=true;
  for(const leg of ["A","B","B","A","A","B","B","A"]){
   armCaptureOverrides(leg==="A"?["gi.screen-probe-checkerboard","revert.r5-tangent-certificate"]:["gi.screen-probe-checkerboard"]);
   const before=encodedScope;await frame();const r=await receipt(true);assert.ok(r?.rows.length>0,"same physical comparator actual world queue");
   if(!baseline){baseline=r.rows;console.log("R505_QUALITY_RAW_BASELINE_ROWS="+baseline.length);}
   else {
    const prior=new Map(baseline.map(v=>[v.id,v])),current=new Map(r.rows.map(v=>[v.id,v]));let mismatchCount=0;const mismatch=[];
    for(const id of new Set([...prior.keys(),...current.keys()])){const a=prior.get(id),b=current.get(id);if(JSON.stringify(a)!==JSON.stringify(b)){mismatchCount++;if(mismatch.length<32)mismatch.push({id,baseline:a,actual:b});}}
    if(mismatchCount){const witness={leg,frame:renderer.frame_count,baselineCount:baseline.length,actualCount:r.rows.length,mismatchCount,mismatch,actualCertifiedIds:r.certifiedIds};console.log("R505_QUALITY_MISMATCH="+JSON.stringify(witness));assert.fail("actual per-ray input/output mismatch: "+JSON.stringify(witness));}
   }
   qualityLegs.push({leg,frame:renderer.frame_count,actualCertifiedIds:r.certifiedIds});
   if(leg==="A")assert.equal(r.certified,0,"revert must execute original query");else {assert.ok(r.certified>0,"candidate must skip actual guards");eligibleMarks=r.marked;}
   let gpuScope241Ns=null;if(querySet){assert.equal(encodedScope,before+1);await queryRead.mapAsync(GPUMapMode.READ);const q=new BigUint64Array(queryRead.getMappedRange());gpuScope241Ns=Number(q[1]-q[0]);queryRead.unmap();assert.ok(gpuScope241Ns>0);}
   delete r.rows;delete r.certifiedIds;comparison.push({leg,frame:renderer.frame_count,frozenProbeFrame:246,gpuScope241Ns,...r});
  }
  // Actual other-leaf negative: choose a *captured* certified world ray,
  // derive its original tangent segment verbatim, and add a tiny opaque
  // blocker at the midpoint with clearance from the incoming primary ray.
  const f32=u=>new Float32Array(new Uint32Array([u]).buffer)[0];
  const add=(a,b)=>a.map((x,i)=>x+b[i]),sub=(a,b)=>a.map((x,i)=>x-b[i]),mul=(a,f)=>a.map(x=>x*f),dot=(a,b)=>a.reduce((v,x,i)=>v+x*b[i],0);
  const oct=w=>{let x=Math.max(-1,(w<<16>>16)/32767),y=Math.max(-1,(w>>16)/32767),z=1-Math.abs(x)-Math.abs(y);if(z<0){const ox=x;x=(1-Math.abs(y))*(x>=0?1:-1);y=(1-Math.abs(ox))*(y>=0?1:-1);}return mul([x,y,z],1/Math.hypot(x,y,z));};
  let blockerWitness=null;
  for(const marked of eligibleMarks){const row=baseline.find(r=>r.id===marked.id);if(!row)continue;
   const ro=row.input.slice(0,3).map(f32),rd=row.input.slice(4,7).map(f32),n=oct(marked.normalBits),t=f32(marked.hitTBits),rawHit=add(ro,mul(rd,t)),p=add(rawHit,mul(n,.001));
   const c=p.map(v=>(Math.floor(v/.125)+.5)*.125),toward=sub(c,p),tan=sub(toward,mul(n,dot(toward,n))),len=Math.hypot(...tan);
   const point=add(add(p,mul(n,.012)),mul(tan,.5)),relative=sub(point,ro),rd2=dot(rd,rd),incomingClear=Math.hypot(...sub(relative,mul(rd,dot(relative,rd)/rd2)));
   if(len>.04&&incomingClear>.012){blockerWitness={id:row.id,input:row.input,rawHit,point,len,incomingClear,slot:marked.slot,hitTBits:marked.hitTBits,normalBits:marked.normalBits};break;}
  }
  assert.ok(blockerWitness,"no captured real tangent segment with safe primary separation for other-leaf control");
  const bp=blockerWitness.point,blocker=Mesh.from(new BoxGeometry(),matte(),[.006,0,0,0,0,.006,0,0,0,0,.006,0,...bp,1]);scene.add(blocker);await renderer.prepare(scene);
  armCaptureOverrides(["gi.screen-probe-checkerboard"]);await ready("R505 actual other-leaf source publication");await warm();let otherLeaf=null;
  for(let i=0;i<18;i++){await frame();const r=await receipt(true);if(!r)continue;const q=r.rows.find(v=>v.id===blockerWitness.id);if(!q||q.input.some((v,j)=>v!==blockerWitness.input[j]))continue;
   if((q.result[0]&3)!==1||q.result[0]>>>2!==blockerWitness.slot||q.result[2]!==blockerWitness.hitTBits)continue;
   if(q.result[7]!==0){otherLeaf={frame:renderer.frame_count,actualRay:q,world:r.misses,witness:blockerWitness};break;}
  }
  assert.ok(otherLeaf,"actual other leaf must reject same certified primary hit and produce original wall shift");scene.remove(blocker);await renderer.prepare(scene);
  frozen=false;clearCaptureOverrides();
  // Same actual geometry, now a new material sidedness publication. Even if
  // the patch remains geometrically planar, the source-role cert must expire.
  floorMat.draw_side=DrawSide.Double;ceilMat.draw_side=DrawSide.Double;await renderer.prepare(scene);
  await ready("R505 revised double-sided source publication");await warm(12);const negative=[];for(let i=0;i<8;i++){await frame();const r=await receipt();if(r?.staticHits>0)negative.push(r);}
  assert.ok(negative.length>0&&negative.every(r=>r.certified===0),"double-sided revised material must retain exact tangent guard: "+JSON.stringify(negative));
  let ordinary=null;
  if(requestOrdinary){
   // Restore true source; timing uses ordinary renderer, no debug shader,
   // raw buffers, forced phase, custom timestamps or capture readbacks.
   floorMat.draw_side=DrawSide.Front;ceilMat.draw_side=DrawSide.Front;await renderer.prepare(scene);
   await ready("R505 ordinary restored original source");await warm();
   GiScreenProbes.prototype.encode=oldEncode;GPUCommandContext.prototype.beginComputePass=oldPass;
   const target=device.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
   const legs=[];const rows=()=>readDevToolsFrames(renderer.devtools,100).filter(x=>x.context.rendererFrameIndex!==null&&x.timings.some(t=>t.scopeId===227));
   async function ordinaryFrame(view,phase){const before=renderer.frame_count;for(let i=0;i<4000&&renderer.frame_count===before;i++){renderer.render(view,1/60);if(renderer.frame_count===before)await new Promise(r=>setTimeout(r,2));if(errors.length)throw Error(errors.join(";"));}assert.equal(renderer.frame_count,before+1);await device.queue.onSubmittedWorkDone();const state=renderer.viewStates.get(view);assert.ok(state&&state.frameCount===phase+1,"actual fresh ordinary view phase");return before;}
   try{
    // Shader qualification was established before timing. Prewarm ordinary
    // fixed source scene, then each declared leg gets a fresh real View so
    // normal sampleFrameIndex restarts without writing private counters.
    assert.ok(device.features.has("timestamp-query"),"no real command timestamp support");
    for(let block=0;block<6;block++)for(const role of block%2?["B","A1","A0"]:["A0","A1","B"]){
     const reverse=role!=="B",off=reverse?["revert.r5-tangent-certificate"]:[];armCaptureOverrides(off);
     const profile=prepareRendererProfile(renderer.devtools,{mode:"live",timestampEveryAttempts:1,commandSpan:true,producerGroups:[]});renderer.devtools.selectProfile(profile);renderer.devtools.setMode("live");
     const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false,jitter:false});const expected=[];
     try{
      for(let phase=0;phase<8;phase++)await ordinaryFrame(view,phase);
      await renderer.waitForPendingPipelines();
      for(let phase=8;phase<16;phase++){const i=await ordinaryFrame(view,phase);assert.equal(JSON.stringify(captureOverrideState().off),JSON.stringify(off));expected.push({index:i,phase});}
      let actual=[];const ids=new Set(expected.map(v=>v.index));for(let wait=0;wait<60;wait++){actual=rows().filter(x=>ids.has(x.context.rendererFrameIndex));if(actual.length===8&&actual.every(x=>x.timings.find(t=>t.scopeId===227)?.status==="available"))break;await new Promise(r=>setTimeout(r,20));}
      assert.equal(actual.length,8,"missing ordinary command227 samples");
      const measured=expected.map(p=>{const x=actual.find(v=>v.context.rendererFrameIndex===p.index);assert.ok(x&&!x.incompleteReasons?.length&&x.timings.find(t=>t.scopeId===227)?.status==="available");return{rendererIndex:p.index,phase:p.phase,session:x.key.sessionId+":"+x.key.deviceEpoch,instrumented:false,incomplete:false,scopes:x.timings.filter(t=>t.status==="available").map(t=>({id:t.scopeId,ms:t.durationMs,start:t.rawStartNs,end:t.rawEndNs}))};});
      legs.push({block,role,warmAccepted:8,qualityIdentityVerified:true,activationWitness:{pass:true,provenCertified:comparison.filter(x=>x.leg==="B").map(x=>x.certified),baseline:reverse},rows:measured});
     }finally{view.dispose();await device.queue.onSubmittedWorkDone();}
    }
    ordinary={status:"MEASURED",decision:"r505",fixedBlocks:6,legs,sourceScope:"same original two planar meshes, fresh real View per leg, fixed dt/camera/phase; ordinary command227 and owner scopes. Judge via R4-R5/strict-paired.mjs, never scope241 alone."};
   }finally{target.destroy();renderer.devtools.setMode("off");clearCaptureOverrides();}
  }
  return {ok:true,scope:"real GI world queue, actual source planar faces, current TLAS/BLAS clearance and material revision negative; cost only via ordinary strict paired judge",readiness,positive,negative,otherLeaf,comparison,qualityRaw:{baseline,legs:qualityLegs,normalization:"Only certified static surf.y marker excluded (w=0); all other sorted input and result words preserved."},ordinary,scope241TimestampAvailable:!!querySet,errors};
 }finally{GiScreenProbes.prototype.encode=oldEncode;GPUCommandContext.prototype.beginComputePass=oldPass;
  if(priorOverride.armed)armCaptureOverrides(priorOverride.off);else clearCaptureOverrides();queryRead?.destroy();queryResolve?.destroy();querySet?.destroy();renderer.destroy();}
}

export const runR505TangentClearanceOrdinaryGpu=()=>runR505TangentClearanceGpu({ordinary:true});

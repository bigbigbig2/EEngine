import assert from 'node:assert/strict';
import {Renderer} from '../../.test-dist/render/pipeline/RendererCore.js';
import {Scene} from '../../.test-dist/scene/Scene.js';
import {PerspectiveCamera} from '../../.test-dist/camera/PerspectiveCamera.js';
import {Mesh} from '../../.test-dist/scene/Mesh.js';
import {BoxGeometry} from '../../.test-dist/geometry/BoxGeometry.js';
import {StandardMaterial} from '../../.test-dist/material/StandardMaterial.js';
import {FogView} from '../../.test-dist/render/environment/FogView.js';
import {PhysicalEnvironmentRuntime} from '../../.test-dist/render/environment/PhysicalEnvironmentRuntime.js';
import {GPUCommandContext} from '../../.test-dist/framegraph/GPUCommandContext.js';
import {SecondaryMediumSegment,secondaryUsesAnalyticDensity} from '../../.test-dist/render/gi/SecondaryMediumSegment.js';
import {giForwardPathArenaBytes} from '../../.test-dist/shaders/gi/gi_forward_incident.js';
import {giCompactFactArenaLayout,giCompactFactArenaFooter} from '../../.test-dist/shaders/gi/gi_scene_query.js';
import {secondaryMediumSegmentWgsl as oldShader} from './reference/media-before-slim-segment.mjs';
import {GI_CURRENT_FIELD_ENDPOINT_TAG,GI_CURRENT_FIELD_OUTGOING_TAG,GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG} from "../../.test-dist/shaders/gi/gi_source_exact_tags.js";
import {giScreenProbeWorldMediumResolveWgsl} from './reference/gi-inline-field-legacy.mjs';
import {giScreenProbeScreenResolveWgsl} from '../../.test-dist/shaders/gi/gi_screen_probe.js';
import {evaluationImageKernels} from './texture-fixture.mjs';
/** Actual named current host and actual authored FogFrame/physical Air,
 * each compared per live lane to the frozen independent previous shader.
 * No natural frame benchmark, no sampling until favorable. */
export async function runAnalyticMediumOwnerGpu(){
 const W=80,H=48,n=129,lease=73,frameIndex=17,profile=15;
 const renderer=new Renderer({autoExposure:false,fixedExposure:1,globalIllumination:{enabled:false},ambientOcclusion:{enabled:false},imageTextureKernels:await evaluationImageKernels()});
 const stage=FogView.prototype.stage,select=PhysicalEnvironmentRuntime.prototype.selectView;
 let target,owner,seenFog,seenEnv;const all=[],errors=[];
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext('webgpu')});renderer.resize(W,H);renderer.temporal_jitter_enabled=false;renderer.bloom_enabled=false;renderer.fsr3_enabled=false;
  const d=renderer.device;d.addEventListener('uncapturederror',e=>errors.push(e.error.message));const scene=new Scene();scene.physical_environment.setSolarEnabled(true);scene.physical_environment.setSun([0,1,0],[1,1,1]);
  scene.volumetrics.configureHeight({enabled:true,froxelEnabled:false,scattering:[.032,.028,.024],extinction:[.04,.035,.03],heightFalloff:.12,baseHeight:0,startDistance:0,maxOpacity:1,emissiveColor:[.1,.2,.3],skyContribution:.32,solarLighting:true,localLighting:false,shadows:false,g:.58,noiseStrength:0});
  const box=Mesh.from(new BoxGeometry(1,1,1),new StandardMaterial());box.position.set(0,0,-4);scene.add(box);
  const camera=new PerspectiveCamera({aspect:W/H,fov:60,near:.1,far:30});camera.position.set(0,1,4);camera.lookAt({x:0,y:0,z:-4});camera.update();
  target=d.createTexture({size:[W,H],format:'rgba8unorm',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING});const view=renderer.createView({scene,camera,target,temporal:false,fixedExposure:1});
  FogView.prototype.stage=function(...args){const q=stage.apply(this,args);if(q.enabled)seenFog=q;return q;};
  PhysicalEnvironmentRuntime.prototype.selectView=function(...args){const q=select.apply(this,args);if(q)seenEnv=q;return q;};
  await renderer.prepare(scene);const until=performance.now()+90000;while(!seenFog||!seenEnv){renderer.render(view);await new Promise(r=>setTimeout(r,8));assert.ok(performance.now()<until,'actual current fog/Air source unavailable');}
  await d.queue.onSubmittedWorkDone();assert.equal(secondaryUsesAnalyticDensity(seenFog,false),true);assert.equal(seenFog.froxelEnabled,false);
  const fog=seenFog,physical=seenEnv;const U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
  const make=(data,usage=U)=>{const b=d.createBuffer({size:typeof data==='number'?data:data.byteLength,usage});all.push(b);if(typeof data!=='number')d.queue.writeBuffer(b,0,data);return b;};
  const b=(binding,buffer)=>({binding,resource:{buffer}}),tex=(binding,resource)=>({binding,resource});
  const arg=make(Uint32Array.of(Math.ceil(n/32),1,1,n),GPUBufferUsage.UNIFORM|GPUBufferUsage.INDIRECT|GPUBufferUsage.COPY_DST);
  const cfg=new ArrayBuffer(80);new Float32Array(cfg).set(fog.viewProjection);new Uint32Array(cfg).set([1,1,lease,frameIndex],16);const cfgB=make(new Uint8Array(cfg),GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
  const ray=new Float32Array(n*12),ru=new Uint32Array(ray.buffer),origins=new Float32Array(n*4),map=Uint32Array.from({length:n},(_,i)=>n-1-i);
  const hLayout=giCompactFactArenaLayout(n,d.limits.minStorageBufferOffsetAlignment),h=new Uint32Array(hLayout.bytes/4),hf=new Float32Array(h.buffer);h.set(giCompactFactArenaFooter(hLayout),hLayout.footerOffset/4);
  const paths=new Uint32Array(giForwardPathArenaBytes(n,true,true)/4),pf=new Float32Array(paths.buffer);paths.set([n,6,0,1+17*n]);
  const common=i=>4+16*i,header=i=>4+16*n+4*i,boundary=i=>4+20*n+32*i,sky=i=>4+52*n+4*i,event=i=>4+56*n+12*i;
  for(let i=0;i<n;i++){
   const idx=map[i],escape=i%11===0,solid=i%7===0,dir=escape?[0,1,0]:[1,0,0],p=[0,1+i*.01,0];const distance=3+(i%9)*6;
   ray.set([...p,0,...dir,512],12*i);ru.set([4,11,0,0],12*i+8);origins.set([...p,1],i*4);
   h.set([escape?0:1,i,0,0,1,2,i,0],20*i);hf.set([distance,.25,.25,1],20*i+8);
   paths.set([1,0,2,123+i],common(idx));pf.set([.1,.2,.3,1,.6,.7,.8,i%3===0?2:1,...p,0],common(idx)+4);
   paths.set([solid?1:0,lease,1,0x3f800000],header(idx));if(solid){paths.set([i,5,1,2],boundary(idx));pf.set([.08,.1,.12,1.45],boundary(idx)+4);}
   pf.set([1,0,0,i%5===0?1:0],sky(idx));
  }
  const rb=make(ray),hb=make(h),ob=make(origins),mb=make(map);
  // One real finite Rect source, actual Le and distance. The old shader and
  // current selected Dirac event consume the same complete source table.
  const grid={uniform:make(Uint32Array.of(0,0,0,0,1,0,0,0),GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST),records:make(Float32Array.of(2,1,0,3,10,7,4,100,-1,0,0,10,0,1,0,10)),gridData:make(new Uint32Array(16))};
  owner=new SecondaryMediumSegment(renderer.graphics);
  const stats=[];
  for(const primary of [true,false]){
   const oldPaths=make(paths),currentPaths=make(paths),ref=d.createShaderModule({code:oldShader(fog.rgbExtinction,fog.directionalIncident,true,primary,false,true,false,primary?0:profile)});
   const inf=await ref.getCompilationInfo();assert.equal(inf.messages.filter(x=>x.type==='error').length,0,inf.messages.map(x=>x.message).join('\n'));
   const pipe=await d.createComputePipelineAsync({layout:'auto',compute:{module:ref,entryPoint:'main'}});
   const enc=d.createCommandEncoder();const p=enc.beginComputePass();p.setPipeline(pipe);
   p.setBindGroup(0,d.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[b(0,arg),b(1,rb),b(2,hb),b(3,oldPaths),b(4,primary?ob:mb),b(5,cfgB)]}));
   p.setBindGroup(1,d.createBindGroup({layout:pipe.getBindGroupLayout(1),entries:[b(0,fog.parametersBuffer),b(1,physical.parameters),tex(2,fog.scatterView),tex(3,physical.luts.views.transmittance),tex(4,physical.luts.views.irradiance),tex(5,physical.luts.sampler),...(fog.rgbExtinction?[tex(6,fog.scatterExtinctionView)]:[]),...(fog.directionalIncident?[b(7,fog.incidentBuffer),tex(8,physical.atmosphereView?.skyView??physical.luts.views.worldSkyView)]:[]),b(9,fog.volumesBuffer),b(10,physical.wind.uniform),tex(11,physical.wind.gustView),tex(12,physical.wind.sampler),tex(13,physical.luts.views.multiScattering)]}));
   if(!primary)p.setBindGroup(2,d.createBindGroup({layout:pipe.getBindGroupLayout(2),entries:[b(0,grid.uniform),b(1,grid.records),b(2,grid.gridData)]}));
   p.dispatchWorkgroupsIndirect(arg,0);p.end();d.queue.submit([enc.finish()]);
   const command=GPUCommandContext.create(renderer.graphics,'Renderer/visibility-frame');const input={rays:rb,hits:hb,paths:currentPaths,map:primary?null:mb,args:arg,count:n,dielectric:true,primaryOrigins:ob,primary,applyPrimaryMedium:true,compactHits:true,deltaGrid:grid,deltaProfile:primary?0:profile,fog,physical,leaseSerial:lease,frameIndex};
   const until=performance.now()+90000;while(!owner.canEncode(command,input)){await new Promise(r=>setTimeout(r,15));assert.ok(performance.now()<until,'actual current analytic profile not ready');}
   assert.ok(owner.encode(command,input));command.finish();await command.gpuDone;
   const ra=make(paths.byteLength,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST),rbk=make(paths.byteLength,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);const C=d.createCommandEncoder();C.copyBufferToBuffer(oldPaths,0,ra,0,paths.byteLength);C.copyBufferToBuffer(currentPaths,0,rbk,0,paths.byteLength);d.queue.submit([C.finish()]);await Promise.all([ra.mapAsync(GPUMapMode.READ),rbk.mapAsync(GPUMapMode.READ)]);
   const au=new Uint32Array(ra.getMappedRange()),bu=new Uint32Array(rbk.getMappedRange()),af=new Float32Array(au.buffer),bf=new Float32Array(bu.buffer);let maxErr=0,mismatches=0,qualified=0,events=0,deltaPositive=0;
   const eq=(i)=>{if(au[i]!==bu[i]){mismatches++;const e=Math.abs(af[i]-bf[i]);maxErr=Math.max(maxErr,e);assert.ok(Number.isFinite(e)&&e<=2e-5*(1+Math.abs(af[i])),`primary=${primary}, word=${i}, ${af[i]} / ${bf[i]}`);}};
   for(let i=0;i<n;i++){
    const idx=primary?i:map[i];assert.equal(au[common(idx)],bu[common(idx)],'actual same path terminal state');assert.equal(au[sky(idx)+2],bu[sky(idx)+2],'actual same gas event qualification');assert.equal(au[sky(idx)+3],bu[sky(idx)+3],'same hero/RGB source key');
    for(let k=4;k<16;k++)eq(common(idx)+k);for(let k=0;k<4;k++)eq(sky(idx)+k);
    if(af[sky(idx)+2]>0)qualified++;if(af[sky(idx)+2]===3){events++;for(let k=0;k<12;k++)eq(event(i)+k);}
    if(!primary&&i%3===0&&af[common(idx)+4]>.101)deltaPositive++;
   }
   assert.ok(qualified>n*.8);assert.ok(events>0,'fixture must sample true gas scattering');if(!primary)assert.ok(deltaPositive>0,'true finite Dirac source not exercised');stats.push({primary,qualified,events,deltaPositive,wordDifferences:mismatches,maxError:maxErr});ra.unmap();rbk.unmap();
  }
  // Compile the actual screen source consumer, including the full authored fog+Air group.
  const code=giScreenProbeScreenResolveWgsl(true);const shader=d.createShaderModule({code});const info=await shader.getCompilationInfo();assert.equal(info.messages.filter(x=>x.type==='error').length,0,info.messages.map(x=>x.message).join('\n'));await d.createComputePipelineAsync({layout:'auto',compute:{module:shader,entryPoint:'gi_screen_probe_screen_resolve'}});
  const ns=3,screenRays=new Float32Array(ns*8),screenHit=new Uint32Array(ns*8),sf=new Float32Array(screenHit.buffer),fl=giCompactFactArenaLayout(ns,d.limits.minStorageBufferOffsetAlignment),raw=new Uint32Array(fl.bytes/4),rawF=new Float32Array(raw.buffer);raw.set(giCompactFactArenaFooter(fl),fl.footerOffset/4);
  for(let i=0;i<ns;i++){
   const t=i===1?512:3,point=[0,1,0],dir=i===1?[0,1,0]:[1,0,0];screenRays.set([...point,i,...dir,0],i*8);screenHit.set([1|(2<<2),0,0,104,0,0,0,GI_CURRENT_FIELD_ENDPOINT_TAG],i*8);sf.set([1,2,3],8*i+4);sf[i*8+2]=t;
   raw.set([1,i,2,1,3,4,i===2?105:104,5],i*20);rawF.set([t,.25,.25,1],20*i+8);raw[i*20+17]=0x80000000;
  }
  const sr=make(screenRays),sh=make(screenHit),facts=make(raw),counts=make(Uint32Array.of(ns,0,0,0));const sc=d.createShaderModule({code:giScreenProbeWorldMediumResolveWgsl()});const si=await sc.getCompilationInfo();assert.equal(si.messages.filter(x=>x.type==='error').length,0,si.messages.map(x=>x.message).join('\n'));
  const sp=await d.createComputePipelineAsync({layout:'auto',compute:{module:sc,entryPoint:'main'}});const senc=d.createCommandEncoder(),sm=senc.beginComputePass();sm.setPipeline(sp);sm.setBindGroup(0,d.createBindGroup({layout:sp.getBindGroupLayout(0),entries:[b(0,sr),b(1,counts),b(2,sh),b(3,facts)]}));sm.setBindGroup(1,d.createBindGroup({layout:sp.getBindGroupLayout(1),entries:[b(0,physical.parameters),tex(1,physical.luts.views.transmittance),tex(2,physical.luts.views.irradiance),tex(3,physical.luts.views.multiScattering),tex(4,physical.luts.sampler),b(5,fog.parametersBuffer)]}));sm.dispatchWorkgroups(1);sm.end();const out=make(sh.size,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);senc.copyBufferToBuffer(sh,0,out,0,sh.size);d.queue.submit([senc.finish()]);await out.mapAsync(GPUMapMode.READ);const su=new Uint32Array(out.getMappedRange()),so=new Float32Array(su.buffer);assert.equal(su[7],GI_CURRENT_FIELD_OUTGOING_TAG);assert.equal(su[15],GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG);assert.equal(su[12],1);assert.equal(su[8],0);assert.equal(su[16],0);assert.equal(su[23],0);const screenRadiance=[...so.slice(4,7)];assert.ok(screenRadiance.every(x=>x>=0&&Number.isFinite(x))&&screenRadiance.some((x,i)=>Math.abs(x-(i+1))>.005));out.unmap();
  assert.equal(errors.length,0,errors.join(';'));return {ok:true,count:n,stats,screenMedium:{complete:1,preciseTail:1,wrongPrimitiveRejected:1,screenRadiance},actualFog:{froxel:fog.froxelEnabled,volumeCount:fog.volumeCount},actualPhysicalAir:true,gpuErrors:errors};
 }finally{FogView.prototype.stage=stage;PhysicalEnvironmentRuntime.prototype.selectView=select;await owner?.retire();for(const x of all)x.destroy();target?.destroy();renderer.destroy();}
}

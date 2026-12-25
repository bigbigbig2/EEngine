/** Isolated high-solid-angle real source GI fixture. Independent of the already
 * proven R030 direct/world tests; reports actual receiver work even on RED. */
import {Renderer} from '../../.test-dist/render/pipeline/RendererCore.js';
import {Scene} from '../../.test-dist/scene/Scene.js';
import {Mesh} from '../../.test-dist/scene/Mesh.js';
import {Geometry} from '../../.test-dist/geometry/Geometry.js';
import {PerspectiveCamera} from '../../.test-dist/camera/PerspectiveCamera.js';
import {StandardMaterial} from '../../.test-dist/material/StandardMaterial.js';
import {DrawSide} from '../../.test-dist/material/enums.js';
import {Texture,TextureImage} from '../../.test-dist/texture/Texture.js';
import {createAuthoredDirectionalSky} from '../../.test-dist/material/InternalAuthoredDirectionalSky.js';
import {configureAuthoredPortalMaterial} from '../../.test-dist/material/InternalAuthoredPortalMaterial.js';
import {evaluationImageKernels} from './texture-fixture.mjs';
import {GiSurfaceCache} from '../../.test-dist/render/gi/GiSurfaceCache.js';
import {GiExactTrace} from '../../.test-dist/render/gi/GiExactTrace.js';
import {GPUCommandContext} from '../../.test-dist/framegraph/GPUCommandContext.js';
import {GI_SCENE_RAY_BYTES,GI_SCENE_HIT_BYTES,GI_SCENE_HIT_RAY_CONTEXT_WORDS} from '../../.test-dist/shaders/gi/gi_scene_query.js';
import {GI_SCENE_MATERIAL_BYTES} from '../../.test-dist/shaders/gi/gi_scene_material.js';
import {GI_SURFACE_CACHE_CAPACITY,GI_SURFACE_CACHE_GEOMETRY_WORDS,GI_SURFACE_CACHE_MATERIAL_WORDS,GI_SURFACE_CACHE_LIFE,GI_SURFACE_CACHE_STATE,giSurfaceCacheAxis,giSurfaceCacheCellSize,giSurfaceCacheChecksum,giSurfaceCacheHash,giSurfaceCacheLod,giSurfaceCacheQuantize,giSurfaceCacheSeed} from '../../.test-dist/shaders/gi/gi_surface_cache.js';
import {SURFACE_WEATHER_UNIFORM_BYTES} from '../../.test-dist/shaders/atmosphere/precipitation.js';
import {GI_SURFACE_WEATHER_UNIFORM_BINDING,GI_SURFACE_WEATHER_OCCLUSION_BINDING} from '../../.test-dist/shaders/native/native_surface_weather.js';
import {installR301StaticAuthoredAudit} from './r301-static-authored-source-gpu.mjs';
const W=96,H=64,sourceHalf=.25,receiverHalf=.18,sourceZ=.06;
function plane(id,h){return new Geometry({sourceId:id,indices:new Uint16Array([0,1,2,0,2,3]),attributes:[{semantic:'position',data:Float32Array.of(-h,-h,0,h,-h,0,h,h,0,-h,h,0),componentCount:3},{semantic:'normal',data:Float32Array.of(0,0,1,0,0,1,0,0,1,0,0,1),componentCount:3},{semantic:'uv0',data:Float32Array.of(0,0,1,0,1,1,0,1),componentCount:2}]});}
const sourceHit=p=>Math.abs(p[0])<=sourceHalf+.001&&Math.abs(p[1])<=sourceHalf+.001&&Math.abs(p[2]-sourceZ)<.001;
const receiverSupport=({origin,dir})=>{const eligible=Math.abs(origin[0])<receiverHalf+.01&&Math.abs(origin[1])<receiverHalf+.01&&origin[2]>.001&&origin[2]<sourceZ-.004;
 const t=dir[2]>0?(sourceZ-origin[2])/dir[2]:-1,p=origin.map((x,k)=>x+dir[k]*t),expectedSourceIntersection=eligible&&t>.0041&&Math.abs(p[0])<sourceHalf-.001&&Math.abs(p[1])<sourceHalf-.001;
 return {eligible,expectedSourceIntersection};};
/** Authenticate receiver via the actual World closest-hit/Native material
 * path, then admit the exact geometry to a controlled test cache through the
 * actual birthApply pipeline. This bypasses only R5 cell scheduling, never
 * the physical receiver/material/source-hit evaluator. */
async function seedCertifiedReceiver(renderer,scene,device,state){
 const cache=state.surfaceCache,res=cache.lookupResources,alloc=[],make=(label,size,usage,data)=>{const b=device.createBuffer({label,size,usage});alloc.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
 const storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST;
 const trace=await GiExactTrace.create(device,1);let row;
 try{
  const origin=[0,0,.8],direction=[0,0,-1],ray=new Float32Array(GI_SCENE_RAY_BYTES/4),rayU=new Uint32Array(ray.buffer);ray.set([...origin,0,...direction,2]);rayU[9]=1;ray[10]=.01;
  const rayBuf=make('R301 real receiver query',ray.byteLength,storage,ray),hits=make('R301 actual receiver hit',GI_SCENE_HIT_BYTES,storage|GPUBufferUsage.COPY_SRC),products=make('R301 actual receiver material',GI_SCENE_MATERIAL_BYTES,storage|GPUBufferUsage.COPY_SRC),read=make('R301 receiver truth',hits.size+products.size,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
  const a=GPUCommandContext.create(renderer.graphics,'Renderer/visibility-frame');try{trace.trace(a,state.generation.query,state.materials,rayBuf,hits,1);state.materials.encode(a,hits,products,false,undefined,1);a.copyBufferToBuffer(hits,0,read,0,hits.size);a.copyBufferToBuffer(products,0,read,hits.size,products.size);a.finish();await a.gpuDone;}finally{if(!a.closed)a.abort();}
  await read.mapAsync(GPUMapMode.READ);const data=read.getMappedRange(),u=new Uint32Array(data),f=new Float32Array(data),m=hits.size/4,ctx=GI_SCENE_HIT_RAY_CONTEXT_WORDS;
  const hitT=f[8],position=origin.map((v,i)=>v+direction[i]*hitT),normal=Array.from(f.slice(ctx.geometric,ctx.geometric+3)),valid=f[m+3],diffuse=Array.from(f.slice(m,m+3));
  row={status:u[0],instance:u[1],material:u[2],flags:u[3],product:u[4],generation:u[5],primitive:u[6],hitT,position,normal,front:f[ctx.front],valid,diffuse};read.unmap();
  if(row.status!==1||Math.abs(position[2])>.001||normal[2]<.999||row.front!==1||valid<.5||diffuse.some(x=>x<.2))return {passed:false,reason:'actual receiver geometry/material was not certified',row};
  const distance=Math.hypot(...position.map((v,i)=>v-origin[i])),lod=giSurfaceCacheLod(distance),cell=giSurfaceCacheQuantize(position,giSurfaceCacheCellSize(distance)),axis=giSurfaceCacheAxis(normal),seed=giSurfaceCacheSeed(cell,axis,lod),slot=giSurfaceCacheHash(seed),checksum=giSurfaceCacheChecksum(seed);
  // Exact actual plane normal is +Z; oct16 stores [0,0] exactly, not a fitted normal.
  const geom=new Float32Array([position[0],position[1],position[2],0]),identity=Uint32Array.of(cell[0],cell[1],cell[2],(axis&7)|((lod&7)<<3));
  const q=new Uint32Array(64).fill(0xffffffff);q[0]=slot;const queue=make('R301 controlled birth lane',q.byteLength,storage,q),weather=make('R301 actual clear weather',SURFACE_WEATHER_UNIFORM_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST),weatherOcc=make('R301 neutral weather occlusion',4,storage),birthRead=make('R301 receiver admitted cell',32,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
  const pipe=cache.coreByPhysical.get(false)?.birthApply??[...cache.coreByPhysical.values()][0]?.birthApply;if(!pipe)return {passed:false,reason:'actual birthApply pipeline not ready',row};
  const tr=state.worldSdf.tracingResources,g0=device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:tr.fineTable}},{binding:1,resource:{buffer:tr.coarseTable}},{binding:2,resource:tr.fineAtlasView},{binding:3,resource:tr.coarseAtlasView},{binding:4,resource:{buffer:tr.window}},{binding:7,resource:tr.linearSampler},{binding:8,resource:{buffer:tr.sdfBlob}}]});
  const g1=device.createBindGroup({layout:pipe.getBindGroupLayout(1),entries:[[0,res.keys],[1,res.life],[2,res.geometry],[3,res.material],[4,res.indirect],[6,res.worldUniform]].map(([binding,buffer])=>({binding,resource:{buffer}}))}),g2=device.createBindGroup({layout:pipe.getBindGroupLayout(2),entries:[]}),g3=device.createBindGroup({layout:pipe.getBindGroupLayout(3),entries:[[0,queue],[6,hits],[7,products],[11,res.dynamicMask],[GI_SURFACE_WEATHER_UNIFORM_BINDING,weather],[GI_SURFACE_WEATHER_OCCLUSION_BINDING,weatherOcc]].map(([binding,buffer])=>({binding,resource:{buffer}}))});
  const b=GPUCommandContext.create(renderer.graphics,'Renderer/visibility-frame');const write=(buffer,offset,v)=>b.writeBuffer(buffer,offset,v.buffer,v.byteOffset,v.byteLength);
  try{cache.invalidateFull(b);write(res.keys,slot*4,Uint32Array.of(checksum));write(res.life,slot*4,Uint32Array.of(GI_SURFACE_CACHE_LIFE|(GI_SURFACE_CACHE_STATE.new<<16)));write(res.geometry,slot*GI_SURFACE_CACHE_GEOMETRY_WORDS*4,geom);write(res.geometry,(GI_SURFACE_CACHE_CAPACITY+slot)*16,identity);
   const pass=b.beginComputePass({label:'R301 receiver actual production birthApply'});pass.setPipeline(pipe);pass.setBindGroup(0,g0);pass.setBindGroup(1,g1);pass.setBindGroup(2,g2);pass.setBindGroup(3,g3);pass.dispatchWorkgroups(1);pass.end();
   b.copyBufferToBuffer(res.life,slot*4,birthRead,0,4);b.copyBufferToBuffer(res.geometry,slot*16,birthRead,4,16);b.copyBufferToBuffer(res.material,slot*GI_SURFACE_CACHE_MATERIAL_WORDS*4,birthRead,20,12);b.finish();await b.gpuDone;
  }finally{if(!b.closed)b.abort();}
  await birthRead.mapAsync(GPUMapMode.READ);const v=new Uint32Array(birthRead.getMappedRange()),fv=new Float32Array(v.buffer),life=v[0],birth={life,state:(life>>>16)&3,position:[...fv.slice(1,4)],packedNormal:v[4],material:[...v.slice(5,8)]};birthRead.unmap();
  return {passed:birth.state===GI_SURFACE_CACHE_STATE.pending&&birth.material.some(x=>x!==0),row,birth,cell,slot,axis,lod,seed,checksum,pipeline:pipe.label};
 }finally{await trace.retire();for(const b of alloc)b.destroy();}
}
/** Fix exactly three real production raygen intervals (4 samples per
 * interval), with the certified cache cell as the only update lane. It does
 * not seed a winner/ray/hit; all actual rays, alpha replay, trace and shade
 * are the owner's existing production kernels. */
function installFixedReceiverQueue(cache,slot){
 const original=GiSurfaceCache.prototype.step,queue=new Uint32Array(cache.lookupResources.updateQueue.size/4).fill(0xffffffff);queue[0]=slot;const dispatch=Uint32Array.of(1,1,1);let issued=0;const intervals=[];
 GiSurfaceCache.prototype.step=function(command,...args){if(this!==cache||issued>=3)return original.call(this,command,...args);const begin=command.beginComputePass,owner=this;
  command.beginComputePass=function(desc,...rest){if(desc?.label==='GI/World update'&&issued<3){const control=owner.frameControlScratch.slice();control[0]=issued;control[3]=(control[3]&~0xff)|4;const put=(buffer,offset,v)=>command.writeBuffer(buffer,offset,v.buffer,v.byteOffset,v.byteLength);put(cache.lookupResources.updateQueue,0,queue);put(cache.lookupResources.counters,96,dispatch);put(owner.frameControl,0,control);intervals.push({frame:issued,kRays:4,slot,control:[...control]});issued++;}return begin.call(this,desc,...rest);};
  try{return original.call(this,command,...args);}finally{command.beginComputePass=begin;}
 };
 return {intervals,uninstall(){GiSurfaceCache.prototype.step=original;}};
}
export async function runR301UnboundSourceGiGpuOracle(){
 const fixture=await(await fetch(new URL('../fixtures/r030-authored-sky-source.json',import.meta.url))).json(),profile=createAuthoredDirectionalSky(fixture.profile);
 const renderer=new Renderer({imageTextureKernels:await evaluationImageKernels(),enableVsm:true,enablePhysicalEnvironment:true,autoExposure:false,fixedExposure:1,globalIllumination:{enabled:true,profile:'performance'},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false}});
 let target,device,audit,fixed,originalCreateBuffer;const errors=[],deferrals={};let frames=0,raw=[];
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext('webgpu')});device=renderer.device;originalCreateBuffer=device.createBuffer;device.createBuffer=function(d){return originalCreateBuffer.call(this,d.label==="GI/surface cache/update queue"?{...d,usage:d.usage|GPUBufferUsage.COPY_DST}:d);};device.addEventListener('uncapturederror',e=>errors.push(e.error.message));renderer.resize(W,H);renderer.fsr3_enabled=false;renderer.bloom_enabled=false;renderer.temporal_jitter_enabled=false;
  target=device.createTexture({size:[W,H],format:'rgba8unorm',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
  const scene=new Scene();scene.physical_environment.setSource('authored');scene.physical_environment.setSolarEnabled(false);scene.physical_environment.setSkyLuminanceScale(0);
  const black=new TextureImage();black.width=black.height=4;black.depth=1;black.data_type='float32';black.color_space=2;const pixels=new Float32Array(16*4);for(let i=0;i<16;i++)pixels[i*4+3]=1;black.source=pixels.buffer;scene.lights.environment=Texture.from(black);
  const emitterMat=new StandardMaterial();configureAuthoredPortalMaterial(emitterMat,profile,true);const emitter=Mesh.from(plane('r301-unbound-source-independent-plane',sourceHalf),emitterMat);emitter.position.set(0,0,sourceZ);emitter.castShadow=true;
  const receiverMat=new StandardMaterial();receiverMat.diffuse_color.set(.8,.8,.8,1);receiverMat.specular_factor=0;receiverMat.roughness_factor=1;receiverMat.draw_side=DrawSide.Double;const receiver=Mesh.from(plane('r301-unbound-source-real-visible-white-receiver',receiverHalf),receiverMat);scene.add(emitter,receiver); // no analytical light proposal anywhere
  const camera=new PerspectiveCamera({aspect:W/H,fov:55,near:.01,far:10});camera.position.set(0,0,.8);camera.lookAt({x:0,y:0,z:0});camera.update();const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});
  await renderer.prepare(scene);
  const nextFrame=async()=>{const old=renderer.frame_count,deadline=performance.now()+15000;while(renderer.frame_count===old&&performance.now()<deadline){renderer.render(view);const why=renderer._lastFrameDeferral??'unknown';deferrals[why]=(deferrals[why]??0)+1;await new Promise(r=>setTimeout(r,4));}if(renderer.frame_count===old)return false;await device.queue.onSubmittedWorkDone();frames++;return true;};
  const deadline=performance.now()+60000;while(performance.now()<deadline&&!renderer.globalIlluminationEvidence(scene)?.worldReady&&!errors.length){if(!await nextFrame())break;}
  const ready=renderer.globalIlluminationEvidence(scene)?.worldReady===true;
  if(!ready||errors.length)return {passed:false,reason:'actual GI world did not become ready',frames,deferrals,errors,evidence:renderer.globalIlluminationEvidence(scene)};
  let state=renderer.globalIlluminationOracleWorldState(scene);
  // Wait only for actual exact source alpha replay PSO qualification, not
  // natural random receiver births. No samples are accepted before this.
  const pipelineDeadline=performance.now()+60000;
  while(performance.now()<pipelineDeadline&&(!state?.surfaceCache?.splitAlphaReplay||!state?.materials?.hasCoverage)&&!errors.length){if(!await nextFrame())break;state=renderer.globalIlluminationOracleWorldState(scene);}
  if(!state?.surfaceCache?.splitAlphaReplay||!state?.materials?.hasCoverage)return {passed:false,reason:'actual Core8 alpha replay not ready',frames,deferrals,errors};
  const receiverProof=await seedCertifiedReceiver(renderer,scene,device,state);if(!receiverProof.passed)return {passed:false,reason:'actual receiver certification/birth failed',receiverProof,frames,deferrals,errors};
  if((state.surfaceCache.lookupResources.updateQueue.usage&GPUBufferUsage.COPY_DST)===0)return {passed:false,reason:'controlled test update queue lacks COPY_DST',receiverProof};
  audit=installR301StaticAuthoredAudit({maximumCaptures:3});fixed=installFixedReceiverQueue(state.surfaceCache,receiverProof.slot);
  for(let i=0;i<6&&audit.captureCount<3&&!errors.length;i++){if(!await nextFrame())break;}
  fixed.uninstall();const intervals=fixed.intervals;fixed=null;
  raw=await audit.read({unboundNormalAt:({hitP})=>sourceHit(hitP)?[0,0,1]:undefined,receiverSupport,blackEnvironment:true});
  const demand=raw.flatMap(x=>x.receiverRays),support=demand.filter(x=>x.expectedSourceIntersection),hits=demand.filter(x=>x.actualSource&&sourceHit(x.actualHit.hitP)),matched=support.filter(x=>x.actualSource&&sourceHit(x.actualHit.hitP));
  const tuples=raw.flatMap(x=>x.blackMixedTuples),worst=hits.reduce((m,x)=>Math.max(m,x.actualHit.scaledError??Infinity),0),tupleError=tuples.reduce((m,x)=>Math.max(m,...x.actual.map((v,k)=>Math.abs(v-x.expected[k])/Math.max(1,Math.abs(x.expected[k])))),0);
  const passed=raw.length===3&&intervals.length===3&&demand.length===12&&support.length>0&&matched.length===support.length&&hits.length>0&&hits.every(x=>!x.actualHit.registered&&Math.max(...x.actualHit.actual)>0)&&worst<=1e-4&&tuples.length>0&&tupleError<1e-5&&errors.length===0;
  return {passed,receiverProof,intervals,reason:passed?'actual independent source and complete cosine normalization':'see actual receiver ray domain, independent geometric support and raw actual hits before adjudication',frames,deferrals,errors,waves:raw.length,receiverRays:demand.length,expectedSourceHits:support.length,actualSourceHits:hits.length,matchedSupport:matched.length,maximumLeScaledError:worst,completeTupleCount:tuples.length,maximumTupleError:tupleError,raw,evidence:renderer.globalIlluminationEvidence(scene)};
 }finally{fixed?.uninstall();audit?.uninstall();if(device&&originalCreateBuffer)device.createBuffer=originalCreateBuffer;target?.destroy();renderer.destroy();}
}

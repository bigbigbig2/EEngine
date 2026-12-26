import assert from "node:assert/strict";
import {GiSourceExactFallback,setGiSourceExactReceiptCapture} from "../../.test-dist/render/gi/GiSourceExactFallback.js";
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {BoxGeometry} from "../../.test-dist/geometry/BoxGeometry.js";
import {AppearanceGraphBuilder,snapshotAppearanceTexture} from "../../.test-dist/material/AppearanceGraph.js";
import {configureAuthoredDeltaGlass} from "../../.test-dist/material/InternalAuthoredHeightMaterial.js";
import {DrawSide} from "../../.test-dist/material/enums.js";
import {configureAuthoredIndependentClosure} from "../../.test-dist/material/InternalAuthoredSourceGraph.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {NATIVE_F90_SOURCE_POINT,NATIVE_F90_SOURCE_TEXTURE_POINT,NATIVE_F90_SOURCE_FOOTPRINT,NATIVE_INDEPENDENT_SOURCE_POINT,NATIVE_INDEPENDENT_SOURCE_TEXTURE_POINT,NATIVE_INDEPENDENT_SOURCE_FOOTPRINT} from "../../.test-dist/gpu/GpuNativeMaterialPublication.js";
import {boxMesh,constantEnvironment} from "./reference/gi-scene-reference.mjs";
import {authoredTexture,evaluationImageKernels} from "./texture-fixture.mjs";

/** One natural current-frame GI route. The real floor gathers off-screen
 * ceiling sources; no manufactured hit, forced winner, or fake derivative. */
export async function runTransportGiFractionalSourceGpuOracle({independent=false,glass=false}={}){
  const W=192,H=128,scene=new Scene(),geom=new BoxGeometry();
  const floor=new StandardMaterial();floor.diffuse_color.set(.5,.5,.5,1);floor.specular_factor=0;
  if(independent)floor.emissive_factor.setRGB(.25,.25,.25);
  const a=new StandardMaterial(),b=new StandardMaterial();
  for(const m of [a,b]){
    m.diffuse_color.set(0,0,0,1);m.specular_color_factor.set(0,0,0);
    m.specular_factor=1;m.roughness_factor=.32;m.emissive_factor.setRGB(.25,.25,.25);
  }
  b.diffuse_color.set(.2,.2,.2,1);
  b.texture_albedo=await authoredTexture("base-color-srgb",(x,y,n)=>[(x+y)%2?255:64,128,64,255],16);
  // Real closed-cavity control. Ordinary inward-facing walls are required
  // to admit world-cache receiver cells; exact fractional screen hits alone
  // never create a direction-independent cache cell.
  scene.add(boxMesh(geom,floor,[-3.6,-.6,-3.6],[3.6,0,3.6]));
  scene.add(boxMesh(geom,a,[-3.6,2.5,-3.6],[0,3.1,3.6]));
  scene.add(boxMesh(geom,b,[0,2.5,-3.6],[3.6,3.1,3.6]));
  for(const [lo,hi] of [
    [[-3.6,0,-3.6],[-3,2.5,3.6]],[[3,0,-3.6],[3.6,2.5,3.6]],
    [[-3,0,-3.6],[3,2.5,-3]], [[-3,0,3],[3,2.5,3.6]]
  ])scene.add(boxMesh(geom,floor,lo,hi));
  scene.lights.environment=constantEnvironment([0,0,0]);
  scene.physical_environment.setSource("authored");scene.physical_environment.setSolarEnabled(false);
  const camera=new PerspectiveCamera();camera.aspect=W/H;camera.fovDegrees=48;camera.near=.1;camera.far=50;
  camera.position.set(0,1.6,2.1);camera.lookAt({x:0,y:0,z:0});camera.update();
  const renderer=new Renderer({enableVsm:false,enablePhysicalEnvironment:true,autoExposure:false,fixedExposure:1,renderScale:1,
    globalIllumination:{enabled:true,profile:"performance"},screenSpaceReflections:{enabled:false},ambientOcclusion:{enabled:false},
    requiredLimits:{maxStorageBuffersPerShaderStage:16},imageTextureKernels:await evaluationImageKernels()});
  const context=new OffscreenCanvas(W,H).getContext("webgpu");
  const errors=[],rows=[],seen=new Set(),awaited=new WeakSet(),routeEvidence=[],worldDiagnostics=[];
  let device,target,view,originalEncoder,originalSourceEncode,diagPipe,diagCounters,labels=new Set();
  let diagCapture=null,diagCommand=-1,diagnosticSourceActive=false;
  const diagCode=`
struct Ray {origin:vec3f,owner:u32,dir:vec3f,far:f32}
struct Hit {info:vec4u,surf:vec4u}
@group(0) @binding(0) var<storage,read> rays:array<Ray>;
@group(0) @binding(1) var<storage,read> hits:array<Hit>;
@group(0) @binding(2) var<storage,read> counts:array<u32>;
@group(0) @binding(3) var<storage,read> optics:array<u32>;
@group(0) @binding(4) var<storage,read_write> histogram:array<atomic<u32>>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=counts[0]||i>=arrayLength(&rays)||i>=arrayLength(&hits){return;}
 let ray=rays[i];if (ray.owner&3u)!=0u{atomicAdd(&histogram[1],1u);return;}
 atomicAdd(&histogram[0],1u);
 let kind=hits[i].info.x&3u;atomicAdd(&histogram[2u+kind],1u);if(hits[i].surf.w==0x474c4153u){atomicAdd(&histogram[9],1u);}
 if ray.dir.y>=0.0{atomicAdd(&histogram[10],1u);}else{atomicAdd(&histogram[11],1u);}
 if ray.origin.y<.1&&ray.dir.y>0.0{atomicAdd(&histogram[12],1u);}
 if max(abs(ray.origin.x),abs(ray.origin.z))>2.8{atomicAdd(&histogram[13],1u);}
 if ray.origin.y>2.4&&ray.dir.y<0.0{atomicAdd(&histogram[14],1u);}
 if kind!=1u&&kind!=2u{return;}
 let slot=hits[i].info.x>>2u;
 if slot>=arrayLength(&optics)/12u{atomicAdd(&histogram[9],1u);return;}
 let tag=optics[slot*12u+5u];
 if tag==${NATIVE_F90_SOURCE_POINT}u||tag==${NATIVE_INDEPENDENT_SOURCE_POINT}u{atomicAdd(&histogram[6],1u);}
 else if tag==${NATIVE_F90_SOURCE_TEXTURE_POINT}u||tag==${NATIVE_INDEPENDENT_SOURCE_TEXTURE_POINT}u{atomicAdd(&histogram[7],1u);}
 else if tag==${NATIVE_F90_SOURCE_FOOTPRINT}u||tag==${NATIVE_INDEPENDENT_SOURCE_FOOTPRINT}u{atomicAdd(&histogram[15],1u);}
 else{atomicAdd(&histogram[8],1u);}
}`;
  const sleep=ms=>new Promise(r=>setTimeout(r,ms));
  const state=()=>renderer.viewStates?.get(view);
  const deadline=performance.now()+120000;
  const primaryReadiness=[],seenPrimary=new Set();
  async function tick(){
    const before=state()?.frameCount??0,until=Math.min(deadline,performance.now()+15000);
    while((state()?.frameCount??0)===before){
      if(performance.now()>until||errors.length||renderer.deviceLost)throw Error("current GI frame: "+JSON.stringify({deferral:renderer._lastFrameDeferral,errors}));
      labels=new Set();renderer.render(view,1/60);
      if((state()?.frameCount??0)===before)await sleep(10);
    }
    await device.queue.onSubmittedWorkDone();await sleep(1);
    if(diagCapture){
      const {buffer,commandId}=diagCapture;diagCapture=null;
      try{
        await buffer.mapAsync(GPUMapMode.READ);const raw=new Uint32Array(buffer.getMappedRange().slice(0));buffer.unmap();
        worldDiagnostics.push({commandId,histogram:Array.from(raw.slice(0,16)),splitCounts:Array.from(raw.slice(16,20)),
          dispatch:Array.from(raw.slice(20,24)),cacheCounters:Array.from(raw.slice(24,56)),updateQueueFirst8:Array.from(raw.slice(56,64))});
      }finally{buffer.destroy();}
    }
    const owner=state()?.secondaryTransport;
    for(const [kind,r] of owner?.sourceExactReceipts??[]){
      const k=kind+":"+r.commandId;if(!seen.has(k)){seen.add(k);rows.push({...r});}
    }
    const current=[];
    for(const [kind,receipt] of owner?.sourceExactPrimaryReadiness??[]){
      const id=kind+":"+receipt.commandId;if(seenPrimary.has(id))continue;seenPrimary.add(id);
      const row={kind,...receipt};current.push(row);primaryReadiness.push(row);
    }
    if(current.some(x=>x.skippedColdPrimary)){
      assert.ok(labels.has("GI exact fractional actual source demand"),"actual cold source demand still marked");
      if(!current.some(x=>x.profileReady)){
        assert.ok(!labels.has("GI fractional actual compact arguments"),"cold PSO must not dispatch discarded primary arguments");
        assert.ok(!labels.has("GI fractional clear actual material lanes"),"cold PSO must not dispatch discarded material work");
      }
    }
    return {owner,source:renderer.globalIlluminationEvidence(scene),labels:[...labels]};
  }
  async function waitOwner(){
    const world=renderer.worldStates?.get(scene),gi=world?.gi,query=world?.worldQuery;
    const jobs=[gi?.worldSdfPending,gi?.surfaceCachePending,gi?.screenProbesPending,
      query?.materialsPending,query?.queryDemandPending,query?.inlineAlphaPending,
      ...(gi?.screenProbes?.pendingJobs??[]),
      ...Array.from(renderer.scenePipelineReadiness?.get(state())?.values?.()??[],e=>e.pending)
    ].filter(x=>x&&typeof x.then==="function"&&!awaited.has(x));
    let waited=false;
    if(jobs.length){
      waited=true;for(const j of jobs)awaited.add(j);
      let timer;try{await Promise.race([Promise.all(jobs),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("actual GI owner PSO/readiness timeout")),Math.max(1,deadline-performance.now()));})]);}finally{clearTimeout(timer);}
    }
    // Further world-query compilation is queued by actual runtime jobs
    // (instance index, merged CWBVH, continuation, build), not necessarily
    // represented by the owner promises above. Drain this device's real queue
    // before another frame. No extra random frame is used as a compiler wait.
    while(true){
      const evidence=renderer.pipelinePreparationEvidence().compilations??[];
      const failed=evidence.filter(x=>x.status==="failed");
      if(failed.length)throw Error("actual pipeline preparation failed "+JSON.stringify(failed.map(x=>({id:x.jobId,label:x.label,caller:x.caller}))));
      const active=evidence.filter(x=>x.status==="active"||x.status==="queued");
      if(!active.length)return waited;
      waited=true;
      if(performance.now()>=deadline||errors.length||renderer.deviceLost)throw Error("actual device pipeline readiness timeout "+JSON.stringify({active:active.map(x=>({id:x.jobId,label:x.label,status:x.status})),errors}));
      await sleep(20);
    }
  }
  try{
    await renderer.initialize({context});device=renderer.device;
    device.addEventListener("uncapturederror",e=>errors.push(e.error.message));
    originalEncoder=device.createCommandEncoder;
    device.createCommandEncoder=function(d){const e=originalEncoder.call(this,d),begin=e.beginComputePass;
      e.beginComputePass=function(p){if(p?.label)labels.add(p.label);return begin.call(this,p);};return e;};
    // Diagnostic only, before actual source adapter mutates its current world
    // hit array. No manufactured rays or writes to any production resource.
    diagPipe=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:diagCode}),entryPoint:"main"}});
    diagCounters=device.createBuffer({size:64,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});
    originalSourceEncode=GiSourceExactFallback.prototype.encode;
    GiSourceExactFallback.prototype.encode=function(command,domain,context,transport){
      const afterScreen=rows.some(r=>r.domain==="screen"&&r.solved>0);
      if(diagnosticSourceActive&&domain.domain==="world"&&diagCommand!==command.id&&!diagCapture&&
         (worldDiagnostics.length<2||(afterScreen&&worldDiagnostics.length<4))){
        const cache=renderer.worldStates?.get(scene)?.gi?.surfaceCache, optics=context.worldQuery.shadowOpticsBuffer;
        if(cache?.counters&&cache.updateQueue&&optics){
          diagCommand=command.id;
          const buffer=device.createBuffer({size:256,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
          command.clearBuffer(diagCounters);
          const pass=command.beginComputePass({label:"GI fractional actual pre-compact diagnostic"},400);pass.setPipeline(diagPipe);
          pass.setBindGroup(0,device.createBindGroup({layout:diagPipe.getBindGroupLayout(0),
            entries:[domain.rays,domain.hits,domain.counts,optics,diagCounters].map((buffer,binding)=>({binding,resource:{buffer}}))}));
          pass.dispatchWorkgroupsIndirect(domain.dispatch,0);pass.end();
          command.copyBufferToBuffer(diagCounters,0,buffer,0,64);
          command.copyBufferToBuffer(domain.counts,0,buffer,64,16);
          command.copyBufferToBuffer(domain.dispatch,0,buffer,80,16);
          command.copyBufferToBuffer(cache.counters,0,buffer,96,128);
          command.copyBufferToBuffer(cache.updateQueue,0,buffer,224,32);
          diagCapture={buffer,commandId:command.id};
          command.observeSubmission({submitted:()=>{},aborted:()=>{if(diagCapture?.buffer===buffer)diagCapture=null;buffer.destroy();},failed:()=>{if(diagCapture?.buffer===buffer)diagCapture=null;buffer.destroy();}});
        }
      }
      return originalSourceEncode.call(this,command,domain,context,transport);
    };
    renderer.devtools.setMode("off");renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;renderer.resize(W,H);
    await renderer.prepare(scene);
    target=device.createTexture({size:[W,H],format:"bgra8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC});
    view=renderer.createView({scene,camera,target,renderScale:1,temporal:false,jitter:false,fixedExposure:1});
    // Ordinary control must actually execute GI. No optional adapter ever
    // created, no source compact dispatch. The same geometry remains.
    let ordinary=null,qualifiedOrdinary=0;
    while(performance.now()<deadline&&qualifiedOrdinary<16){
      const f=await tick();const source=f.source;
      routeEvidence.push({ordinary:true,worldReady:source?.worldReady,screens:source?.screens,labels:f.labels.filter(x=>x.startsWith("GI/"))});
      assert.equal(f.owner?.sourceExactReceipts,null);assert.ok(!f.labels.some(x=>x.includes("fractional")));
      if(source?.worldReady&&source.screens>0&&f.labels.some(x=>x.startsWith("GI/ScreenProbes"))){ordinary=f;break;}
      if(!await waitOwner())qualifiedOrdinary++;
    }
    assert.ok(ordinary,"ordinary real GI screen route not admitted "+JSON.stringify({routeEvidence,preparation:renderer.pipelinePreparationEvidence().compilations?.filter(x=>x.status==="active"||x.status==="queued")}));
    if(glass){
      // Actual closed absorbing delta slab under the source ceiling. A floor
      // receiver can see the far source in screen depth, but its integration
      // ray must meet the slab first on both actual GI producers.
      const g=new StandardMaterial();g.diffuse_color.set(1,1,1,1);g.draw_side=DrawSide.Double;g.roughness_factor=0;g.transmission_factor=1;g.ior_factor=1.5;
      g.thickness_factor=.25;g.attenuation_color.set(Math.exp(-2),Math.exp(-.2),Math.exp(-1),1);g.attenuation_distance=1;configureAuthoredDeltaGlass(g);
      scene.add(boxMesh(geom,g,[-2.9,2.05,-2.9],[2.9,2.30,2.9]));
    }else if(independent){
      // Real independent diffuse + positive Beckmann/GGX closure. The constant
      // source deliberately exercises the legacy exactConstant early return;
      // the textured one exercises an actual linked Native source graph.
      for(const [material,texture,kind] of [[a,null,2],[b,b.texture_albedo,1]]){
        material.emissive_factor.setRGB(0,0,0);const g=new AppearanceGraphBuilder();
        let diffuse=g.constant([.55,.55,.55]);
        if(texture){
          const uv=g.input("uv0",2,"surface",undefined,"uv0");
          diffuse=g.operation("multiply",g.swizzle(g.texture(snapshotAppearanceTexture(texture,"srgb-rgb",[0,0],[1,1]),uv),[0,1,2]),g.constant(.55));
        }
        g.output("_eeClosureDiffuse",diffuse);g.output("_eeClosureGlossy",g.constant([.09,.07,.05]));
        g.output("_eeClosureRoughness",g.constant(.32));g.output("_eeClosureDistribution",g.constant(kind));
        configureAuthoredIndependentClosure(material,g.build());
      }
    }else{a.specular_factor=.35;b.specular_factor=.72;}
    const positiveLower=glass?.01:independent?.01:.25-1e-5;
    await renderer.prepare(scene);setGiSourceExactReceiptCapture(true);diagnosticSourceActive=true;
    // Only accept actual eligible optical source outcomes, not warmup frames.
    // A fixed small admission envelope, no sample inflation on failure.
    let accepted=0;
    while(performance.now()<deadline&&accepted<24){
      const f=await tick();routeEvidence.push({ordinary:false,worldReady:f.source?.worldReady,screens:f.source?.screens,labels:f.labels.filter(x=>x.startsWith("GI/"))});
      if(!await waitOwner())accepted++;
      const qualified=kind=>rows.some(x=>x.domain===kind&&x.pointRequests>0&&x.solved>0&&x.maxSolvedRadiance>=positiveLower&&(!glass||(x.glassProof?.positive>0&&x.glassProof.exactIdentity===x.glassProof.boundary&&x.glassProof.exactClosure===x.glassProof.boundary)));
      const texture=kind=>rows.some(x=>x.domain===kind&&x.textureSolved>0);
      if(qualified("world")&&qualified("screen")&&(glass||texture("world")&&texture("screen")))break;
    }
    const checks=[];
    for(const kind of ["world","screen"]){
      const eligible=rows.filter(x=>x.domain===kind);
      checks.push({kind,pointSolved:eligible.some(x=>x.pointRequests>0&&x.solved>0&&x.maxSolvedRadiance>=positiveLower),
        textureSolved:eligible.some(x=>x.textureSolved>0),
        immutablePrimary:eligible.some(x=>x.solved>0&&x.primaryProof?.checked===Math.min(x.pointRequests,x.capacity)&&x.primaryProof.qualified>=x.solved)&&
          eligible.every(x=>x.primaryProof?.duplicateHitBytes===0&&x.primaryProof.checked===x.primaryProof.qualified+x.primaryProof.rejected&&
            x.solved<=x.primaryProof.qualified&&(x.primaryProof.checked===0||x.primaryProof.sharedHitBytes>0)),
        glassPositive:!glass||eligible.some(x=>x.glassProof?.positive>0),
        glassPrimaryIdentity:!glass||eligible.some(x=>x.glassProof?.boundary>0)&&eligible.filter(x=>x.glassProof?.boundary>0).every(x=>x.glassProof.exactIdentity===x.glassProof.boundary&&x.glassProof.materialMatch===x.glassProof.boundary&&x.glassProof.ordinalMatch===x.glassProof.boundary&&x.glassProof.primitiveMatch===x.glassProof.boundary&&x.glassProof.mismatchCount===0),
        glassInitialClosure:!glass||eligible.some(x=>x.glassProof?.boundary>0)&&eligible.filter(x=>x.glassProof?.boundary>0).every(x=>x.glassProof.exactClosure===x.glassProof.boundary),
        partition:eligible.every(x=>x.requested===x.pointRequests+x.footprintPending&&x.solved+x.overflow<=x.pointRequests),
        finite:eligible.every(x=>Number.isFinite(x.maxSolvedRadiance))});
    }
    assert.ok(["world","screen"].every(kind=>primaryReadiness.some(x=>x.kind===kind&&x.profileReady)),"actual current ready profile used in both eligible domains");
    for(const cold of primaryReadiness.filter(x=>x.skippedColdPrimary)){
      const actual=rows.find(r=>r.domain===cold.kind&&r.commandId===cold.commandId);
      if(actual){assert.equal(actual.solved,0,"cold current source must not publish fake solved result");assert.equal(actual.primaryProof.checked,0,"cold current source must never reuse stale proof");}
    }
    const pass=errors.length===0&&checks.every(x=>x.pointSolved&&(glass||x.textureSolved)&&x.partition&&x.finite&&x.immutablePrimary&&x.glassPositive&&x.glassPrimaryIdentity&&x.glassInitialClosure);
    assert.ok(pass,"actual fractional source oracle failed "+JSON.stringify({checks,accepted,rows,errors,worldDiagnostics,routeEvidence:routeEvidence.slice(-4)}));
    return {status:"PASS",checks,ordinaryNoAllocation:true,accepted,rows,errors,routeEvidence,worldDiagnostics,primaryReadiness,coldObserved:primaryReadiness.some(x=>x.skippedColdPrimary),
      worldHistogramLayout:["bounce","shadow","unknown","static","dynamic","sky","pointTag","textureTag","otherTag","invalidSlot","up","down","floorUp","side","ceilingDown","footprintTag"],
      scope:glass?"Actual closed absorbing Glass boundary replay on current world and screen GI domains; hit identity/t and physical source solved receipts.":independent?"Actual independent positive glossy authored constant/linked no-height source via current world+screen exact solver; ordinary emissive cavity provides physical incident radiance.":"Actual existing world-cache split and screen world-miss point-evaluable fractional source only; actual linked source texture point mip0; real derivative-dependent source tested separately."};
  }finally{
    setGiSourceExactReceiptCapture(false);if(originalSourceEncode)GiSourceExactFallback.prototype.encode=originalSourceEncode;diagCapture?.buffer.destroy();diagCounters?.destroy();if(device&&originalEncoder)device.createCommandEncoder=originalEncoder;
    target?.destroy();renderer.destroy();
  }
}

export function runTransportGiIndependentSourceGpuOracle(){return runTransportGiFractionalSourceGpuOracle({independent:true});}

export function runTransportGiGlassSourceGpuOracle(){return runTransportGiFractionalSourceGpuOracle({glass:true});}

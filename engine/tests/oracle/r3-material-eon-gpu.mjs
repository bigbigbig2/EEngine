/** R3.03 focused actual Renderer oracle. Old d1dc6ada engine is built once in
 * an isolated, authenticated local baseline (the same device and real scene).
 * Production timing uses only the existing native timestamp scope; raw closure
 * and HDR readbacks are a separate cold step, never included in the timings.
 */
import assert from "node:assert/strict";
import { authoredTexture, releaseFixtureTexture } from "./texture-fixture.mjs";
const W=1024,H=512,FRAMES=24,WARM=8;
const NEW="/engine/.test-dist/",OLD="/.local/validation/R3.03-baseline-d1dc6ada/engine/.test-dist/";
async function modules(base){
  const load=path=>import(base+path);
  const [r,s,m,g,c,t,b,def,params,queries,kernel,half,instrumentation]=await Promise.all([
    load("render/pipeline/RendererCore.js"),load("scene/Scene.js"),load("scene/Mesh.js"),load("geometry/Geometry.js"),load("camera/PerspectiveCamera.js"),load("texture/Texture.js"),load("material/AppearanceGraph.js"),load("material/AppearanceMaterialDefinition.js"),load("material/StandardMaterial.js"),load("devtools/FrameQueries.js"),load("gpu/ImageTextureTranscoder.js"),load("core/Float16.js"),load("devtools/RendererInstrumentation.js")]);
  return {...r,...s,...m,...g,...c,...t,...b,...def,...params,...queries,...kernel,...half,...instrumentation};
}
function quad(m,id,w,h){return new m.Geometry({sourceId:id,indices:new Uint32Array([0,1,2,0,2,3]),attributes:[
  {semantic:"position",componentCount:3,data:new Float32Array([-w/2,-h/2,0,w/2,-h/2,0,w/2,h/2,0,-w/2,h/2,0])},
  {semantic:"normal",componentCount:3,data:new Float32Array([0,0,1,0,0,1,0,0,1,0,0,1])},
  {semantic:"uv",componentCount:2,data:new Float32Array([0,0,1,0,1,1,0,1])}]});}
const transform=x=>[1,0,0,0,0,1,0,0,0,0,1,0,x,0,0,1];
function environment(m){const im=new m.TextureImage();im.width=im.height=7;im.depth=1;im.data_type="float32";im.color_space=2;const a=new Float32Array(7*7*4);for(let i=0;i<49;i++)a.set([.15,.2,.27,1],4*i);im.source=a.buffer;return m.Texture.from(im);}
function baseMaterial(m,r=0){const mat=new m.StandardMaterial();mat.diffuse_color.set(.35,.44,.63,1);mat.roughness_factor=.61;mat.diffuse_roughness_factor=r;mat.weather_response=false;return mat;}
function textureMaterial(m,tex){const mat=baseMaterial(m),g=new m.AppearanceGraphBuilder(),one=g.constant(1),zero=g.constant(0),uv=g.input("uv0",2,"surface",{low:0,high:1},"uv0");const sample=g.texture(m.snapshotAppearanceTexture(tex,"linear-rgb"),uv);
  for(const [key,value] of Object.entries({baseColor:g.constant([.35,.44,.63]),alpha:one,metallic:zero,roughness:g.constant(.61),occlusion:one,emissive:g.constant([0,0,0]),normalTS:g.constant([0,0,1]),ior:g.constant(1.5),specularWeight:one,specularColor:g.constant([1,1,1]),coatWeight:zero,coatRoughness:g.constant(.08),coatNormalTS:g.constant([0,0,1]),diffuseRoughness:g.swizzle(sample,[0])}))g.output(key,value);
  mat.appearance_definition=new m.AppearanceMaterialDefinition(g.build());return mat;
}
async function buildScene(m,mode,tex){const scene=new m.Scene();scene.lights.environment=environment(m);scene.physical_environment.setSource("authored");scene.physical_environment.setSolarEnabled(true);scene.physical_environment.setSun([.25,.4,.882], [3.2,3.1,2.9]);scene.weather.setPreset("clear",{syncTimeOfDay:false,syncSurface:true});scene.weather.configure({cloudsEnabled:false,fogEnabled:false,lightShaftsEnabled:false,precipitationEnabled:false,surfaceWeatherEnabled:false,timeSpeed:0});
  if(mode==='mixed'){
    const a=baseMaterial(m,.47),b=textureMaterial(m,tex),film=baseMaterial(m,.33),coat=baseMaterial(m,.7),independent=baseMaterial(m),none=baseMaterial(m);
    film.thin_film_weight=1;film.thin_film_thickness_nm=310;film.thin_film_ior=1.3;coat.clearcoat_factor=.5;coat.clearcoat_roughness_factor=.15;
    const {configureAuthoredIndependentClosure}=await import(NEW+"material/InternalAuthoredSourceGraph.js");const g=new m.AppearanceGraphBuilder();g.output("_eeClosureDiffuse",g.constant([.13,.19,.24]));g.output("_eeClosureGlossy",g.constant([.26,.17,.08]));g.output("_eeClosureRoughness",g.constant(.35));g.output("_eeClosureDistribution",g.constant(2));configureAuthoredIndependentClosure(independent,g.build());
    [a,b,film,coat,independent,none].forEach((mat,i)=>scene.add(m.Mesh.from(quad(m,`r3-eon-mixed-${i}`,0.7,5),mat,transform((i-2.5)*.7))));
  }else{const mat=mode==='texture'?textureMaterial(m,tex):baseMaterial(m,mode==='ordinary'?0:.47);scene.add(m.Mesh.from(quad(m,`r3-eon-${mode}`,8,5),mat,transform(0)));}
  return scene;
}
async function rendererFor(m,device,adapter,dense=false){const renderer=new m.Renderer({imageTextureKernels:m.BUILTIN_MIT_IMAGE_KERNELS,diagnosticExperiment:dense?{closurePoolDense:true}:undefined,enableVsm:false,enablePhysicalEnvironment:true,ambientOcclusion:{enabled:false},globalIllumination:{enabled:false},screenSpaceReflections:{enabled:false},autoExposure:false,fixedExposure:1,requiredLimits:{maxStorageBuffersPerShaderStage:16}});const canvas=new OffscreenCanvas(W,H);await renderer.initialize({context:canvas.getContext("webgpu"),adapter,device});renderer.fsr3_enabled=false;renderer.bloom_enabled=false;renderer.setResolutionScale(1);renderer.resize(W,H);return renderer;}
function viewFor(m,r,scene){const camera=new m.PerspectiveCamera({aspect:W/H,near:.1,far:50});camera.fovDegrees=50;camera.position.set(0,0,2.2);camera.lookAt({x:0,y:0,z:0});camera.update();const target=r.device.createTexture({label:"r3-eon-target",size:[W,H,1],format:"bgra8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});return {target,view:r.createView({scene,camera,target,renderScale:1,temporal:false,jitter:false,fixedExposure:1})};}
function surface(r,view){return r.viewStates?.get(view)?.surface??r._defaultViewState?.surface??r.viewStates?.values().next().value?.surface;}
async function pump(r,view,count){const goal=r.frame_count+count,deadline=performance.now()+120000;while(r.frame_count<goal){assert.ok(performance.now()<deadline,`r3 eon first frame did not converge: ${r._lastFrameDeferral}`);const f=r.frame_count;r.render(view,1/60);if(r.frame_count!==f)await r.device.queue.onSubmittedWorkDone();else await new Promise(resolve=>setTimeout(resolve,10));}}
async function readBuffer(device,src,bytes){const b=device.createBuffer({size:bytes,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});try{const e=device.createCommandEncoder();e.copyBufferToBuffer(src,0,b,0,bytes);device.queue.submit([e.finish()]);await b.mapAsync(GPUMapMode.READ);const out=new Uint32Array(b.getMappedRange().slice(0));b.unmap();return out;}finally{b.destroy();}}
async function readHdr(device,tex){assert.ok(tex&&tex.format==='rgba16float'&&(tex.usage&GPUTextureUsage.COPY_SRC),"actual native HDR must be readable");const bpr=Math.ceil(tex.width*8/256)*256,b=device.createBuffer({size:bpr*tex.height,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});try{const e=device.createCommandEncoder();e.copyTextureToBuffer({texture:tex},{buffer:b,bytesPerRow:bpr,rowsPerImage:tex.height},[tex.width,tex.height,1]);device.queue.submit([e.finish()]);await b.mapAsync(GPUMapMode.READ);const raw=new Uint16Array(b.getMappedRange());const data=new Uint16Array(tex.width*tex.height*4);for(let y=0;y<tex.height;y++)data.set(raw.subarray(y*bpr/2,y*bpr/2+tex.width*4),y*tex.width*4);b.unmap();return data;}finally{b.destroy();}}
async function rawEvidence(label,name,data){
  if(!data||typeof globalThis.__r3EonRaw!=="function")return;
  const bytes=new Uint8Array(data.buffer,data.byteOffset,data.byteLength);
  for(let offset=0;offset<bytes.length;offset+=192*1024){
    const end=Math.min(offset+192*1024,bytes.length);let ascii="";
    for(let j=offset;j<end;j+=8192)ascii+=String.fromCharCode(...bytes.subarray(j,Math.min(j+8192,end)));
    await globalThis.__r3EonRaw(label,name,offset,btoa(ascii));
  }
}
function binPop(x){x>>>=0;x=x-((x>>>1)&0x55555555);x=(x&0x33333333)+((x>>>2)&0x33333333);return (((x+(x>>>4))&0xf0f0f0f)*0x1010101)>>>24;}
function pixel(raw,plan,x,y){const tx=(y>>3)*plan.tilesX+(x>>3),bit=(y&7)*8+(x&7),h=plan.headersWordBase+tx*8,lo=raw[h],hi=raw[h+1],b=bit<32?(lo>>>(bit&31))&1:(hi>>>(bit&31))&1;let flags=0,kind=0,eon=0;if(b&&plan.slab1Cap>0&&raw[h+3]!==0){const before=bit<32?binPop(lo&((2**bit-1)>>>0)):binPop(lo)+binPop(hi&((2**(bit-32)-1)>>>0));const at=plan.slab1WordBase+4*(raw[h+2]+before)+2;flags=raw[at]>>>24;kind=(raw[at]>>>16)&255;if(!plan.eonBytes&&flags&16)eon=kind;}if(plan.eonBytes){const w=raw[plan.eonWordBase+tx*16+(bit>>2)];eon=(w>>>((bit&3)*8))&255;}return{flags,kind,eon};}
async function audit(r,view){const surf=surface(r,view),x=surf.deferredClosurePoolAuditInfo,p=x.plan;const result={enabled:x.enabled,poolBytes:x.poolAllocatedBytes,slab1Cap:x.slab1Cap,slab2Cap:x.slab2Cap,eonBytes:p?.eonBytes??0,maxWaves:p?.maxWaves??0,resourcePeak:r._graphics?.resource_accounting?.peakTotalBytes??null};if(!x.closurePool)return {...result,meta:null,raw:null,plan:p};const raw=await readBuffer(r.device,x.closurePool,x.poolAllocatedBytes);return {...result,raw,plan:p,meta:Array.from(raw.slice(0,16))};}
async function timingLeg(m,r,scene,label){
  const {target,view}=viewFor(m,r,scene);
  const commandOf=row=>row.timings.find(q=>q.scopeId===227);
  const read=()=>m.readDevToolsFrames(r.devtools,FRAMES+WARM+40).filter(row=>row.context.rendererFrameIndex!==null&&commandOf(row));
  try {
    await pump(r,view,WARM);const before=r.frame_count;
    // A renderer's public count is incremented after submission, while the
    // capture can store the actual pre-increment frame index. Calibrate from
    // the last warm command of this very leg; never assume an offset or count
    // a warm/aborted attempt as a timed frame.
    let warm=null;
    for(let w=0;w<30;w++){
      warm=read().at(-1)??null;
      if(warm&&[before,before-1].includes(warm.context.rendererFrameIndex))break;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.ok(warm&&[before,before-1].includes(warm.context.rendererFrameIndex),`${label} no warm frame identity before=${before}, actual=${warm?.context.rendererFrameIndex}`);
    const first=warm.context.rendererFrameIndex+1,lastExpected=first+FRAMES-1;
    await pump(r,view,FRAMES);const after=r.frame_count;assert.equal(after-before,FRAMES);
    let rows=[];
    for(let i=0;i<30;i++){
      rows=read().filter(row=>row.context.rendererFrameIndex>=first&&row.context.rendererFrameIndex<=lastExpected);
      if(rows.length===FRAMES&&!rows.some(row=>commandOf(row).status==='pending'))break;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    const observed=rows.map(row=>({index:row.context.rendererFrameIndex,key:row.key,status:commandOf(row).status,start:commandOf(row).rawStartNs,end:commandOf(row).rawEndNs,ms:commandOf(row).durationMs}));
    const identity={before,after,warmIndex:warm.context.rendererFrameIndex,first,lastExpected,observed};
    const valid=rows.length===FRAMES&&rows.every((row,i)=>row.context.rendererFrameIndex===first+i&&commandOf(row).status==='available'&&commandOf(row).durationMs>0&&commandOf(row).rawStartNs!==null&&commandOf(row).rawEndNs!==null);
    if(!valid){const invalid={label,status:'INVALID',identity};if(typeof globalThis.__r3EonLeg==='function')await globalThis.__r3EonLeg(label,invalid);throw Object.assign(new Error(`${label} ordinary frame identity failed ${JSON.stringify(identity)}`),{oracleSummary:invalid});}
    const command=observed.map(row=>({ms:row.ms,start:row.start,end:row.end,index:row.index}));
    const productionScopes=rows.map(row=>({frame:row.context.rendererFrameIndex,scopes:row.timings.filter(t=>[364,365,376].includes(t.scopeId)).map(t=>({scopeId:t.scopeId,status:t.status,durationMs:t.durationMs,start:t.rawStartNs,end:t.rawEndNs}))}));
    const result={label,status:'PASS',hasTimestampQuery:r.device.features.has('timestamp-query'),identity,frameSamplesMs:command.map(x=>x.ms),rawCommandTimestamps:command,productionScopes,resourcePeak:r._graphics?.resource_accounting?.peakTotalBytes??null};
    if(typeof globalThis.__r3EonLeg==='function')await globalThis.__r3EonLeg(label,result);return result;
  }finally{view.dispose();target.destroy();}
}
function selectTiming(m,r){const profile=m.prepareRendererProfile(r.devtools,{mode:'live',timestampEveryAttempts:1,commandSpan:true,producerGroups:[]});r.devtools.selectProfile(profile);r.devtools.setMode('live');}
function compact(x){const {raw,plan,...rest}=x;return rest;}
async function remainingC(b,device,adapter){let C,tex;try{
    tex=await authoredTexture('data-rgb',(x,y,n)=>x<n/2?[64,64,64,255]:[192,192,192,255],64);const cRows={};for(const mode of ['ordinary','texture','mixed']){C=await rendererFor(b,device,adapter,true);C.devtools.setMode('off');const scene=await buildScene(b,mode,tex);await C.prepare(scene);const v=viewFor(b,C,scene);await pump(C,v.view,1);const x=await audit(C,v.view);await rawEvidence(mode,"closure-pool-u32",x.raw);if(mode==='ordinary'){assert.equal(x.poolBytes,0);}if(mode==='texture'){assert.equal(x.slab1Cap,0);assert.equal(x.slab2Cap,0);const hist=new Map();for(let y=0;y<H;y++)for(let i=0;i<W;i++){const q=pixel(x.raw,x.plan,i,y);hist.set(q.eon,(hist.get(q.eon)??0)+1);}assert.ok(hist.size>2&&[...hist.keys()].some(k=>k>150)&&[...hist.keys()].some(k=>k>0&&k<100));cRows.textureHistogram=Object.fromEntries(hist);}
      if(mode==='mixed'){const centers=[.08,.25,.42,.58,.75,.92].map(f=>Math.floor(f*W));const vals=centers.map(i=>pixel(x.raw,x.plan,i,H>>1));assert.equal(vals[0].eon,120);assert.equal(vals[0].flags,0);assert.equal(vals[2].eon,Math.round(.33*255));assert.ok(vals[2].flags&32);assert.equal(vals[3].eon,Math.round(.7*255));assert.ok(vals[3].flags&2);assert.equal(vals[4].eon,0);assert.equal(vals[4].kind,2);assert.ok(vals[4].flags&16);assert.equal(vals[5].flags,0);assert.equal(vals[5].eon,0);cRows.mixedValues=vals;}
      cRows[mode]=compact(x);v.view.dispose();v.target.destroy();C.destroy();C=null;}
    return cRows;
  }finally{C?.destroy();if(tex)releaseFixtureTexture(tex);}}
export async function runR3MaterialEonGpuOracle(){const adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'});assert.ok(adapter);const req=['timestamp-query','texture-compression-bc','texture-formats-tier1'];for(const f of req)assert.ok(adapter.features.has(f),f);for(const f of ['primitive-index','subgroups'])if(adapter.features.has(f))req.push(f);const device=await adapter.requestDevice({requiredFeatures:req,requiredLimits:{maxStorageBuffersPerShaderStage:Math.min(16,adapter.limits.maxStorageBuffersPerShaderStage)}});const errors=[];device.addEventListener('uncapturederror',e=>errors.push(String(e.error?.message??e)));const cOnly=globalThis.__r3EonCOnly===true;const [a,b]=await Promise.all([cOnly?Promise.resolve(null):modules(OLD),modules(NEW)]);let A,B;try{
    if(cOnly){const cRows=await remainingC(b,device,adapter);assert.equal(errors.length,0,errors.join("; "));return {status:"PASS",cOnly:true,cRows};}
    A=await rendererFor(a,device,adapter);B=await rendererFor(b,device,adapter);const sceneA=await buildScene(a,'constant'),sceneB=await buildScene(b,'constant');await A.prepare(sceneA);await B.prepare(sceneB);
    const resume=globalThis.__r3EonTimingOnly===true;
    let quality=null,old=null,cur=null;
    if(!resume){
    // Cold quality comparison. Readbacks and validation are outside ordinary P legs.
    const qa=viewFor(a,A,sceneA),qb=viewFor(b,B,sceneB);A.devtools.setMode('off');B.devtools.setMode('off');await pump(A,qa.view,1);await pump(B,qb.view,1);
    old=await audit(A,qa.view);cur=await audit(B,qb.view);await rawEvidence("A-old","closure-pool-u32",old.raw);await rawEvidence("B-current","closure-pool-u32",cur.raw);assert.ok(old.slab1Cap>0&&cur.slab1Cap===0&&cur.slab2Cap===0);assert.equal(cur.eonBytes,W*H);assert.ok(cur.poolBytes+cur.plan.ctrlBytes<old.poolBytes+old.plan.ctrlBytes);
    let pure=0,oldValid=0;for(let y=0;y<H;y++)for(let x=0;x<W;x++){const n=pixel(cur.raw,cur.plan,x,y);assert.equal(n.eon,120);assert.equal(n.flags,0);pure++;const o=pixel(old.raw,old.plan,x,y);if(o.flags&16){assert.equal(o.eon,120);oldValid++;}}assert.ok(oldValid>0,'old Slab1 EON witness must exist');
    const hdrA=await readHdr(device,surface(A,qa.view).lastProducts.hdr),hdrB=await readHdr(device,surface(B,qb.view).lastProducts.hdr);await rawEvidence("A-old","hdr-rgba16float",hdrA);await rawEvidence("B-current","hdr-rgba16float",hdrB);assert.equal(hdrA.length,hdrB.length);let maxAbs=0,maxRel=0,maxUlp=0;for(let i=0;i<hdrA.length;i++){const x=a.decodeFloat16(hdrA[i]),y=b.decodeFloat16(hdrB[i]);assert.ok(Number.isFinite(x)&&Number.isFinite(y));maxAbs=Math.max(maxAbs,Math.abs(x-y));maxRel=Math.max(maxRel,Math.abs(x-y)/Math.max(.01,Math.abs(x)));maxUlp=Math.max(maxUlp,Math.abs(hdrA[i]-hdrB[i]));}quality={maxAbs,maxRel,maxUlp,pixelCount:pure,oldValid};qa.view.dispose();qa.target.destroy();qb.view.dispose();qb.target.destroy();assert.ok(maxUlp<=1,`same authored constant EON HDR changed ${JSON.stringify(quality)}`);
    }
    // Identical-arms null and ABBA: each leg a fresh view, 8 settled frames,
    // 24 hardware-timed frames. Both versions share the same physical device.
    selectTiming(a,A);selectTiming(b,B);const aa=[];for(const label of ['A1-null','A2-null','A3-null','A4-null'])aa.push(await timingLeg(a,A,sceneA,label));const abba=[];for(const [m,r,s,l] of [[a,A,sceneA,'A1'],[b,B,sceneB,'B1'],[b,B,sceneB,'B2'],[a,A,sceneA,'A2']])abba.push(await timingLeg(m,r,s,l));A.destroy();A=null;B.destroy();B=null;
    // Actual production C, not included in P. Dense capacity only so raw
    // per-pixel slab identity can be read simultaneously for all mixed bins.
    const cRows=await remainingC(b,device,adapter);
    assert.equal(errors.length,0,errors.join('; '));return {status:'PASS',baseline:'d1dc6ada',resume,priorColdQualityIdentity:resume?(globalThis.__r3EonPriorColdQuality??null):null,quality,old:old?compact(old):null,current:cur?compact(cur):null,aa,abba,cRows,notes:'PASS = source/format/actual HDR correctness; net-win requires host abbaNetWin/clock/null validation from the retained raw legs.'};
  }finally{B?.destroy();A?.destroy();device.destroy();}}

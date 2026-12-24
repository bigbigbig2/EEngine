/** Real renderer VSM atlas and current publication. A sub-page caster straddles
 * an actual page boundary; independent light-space rectangle geometry predicts
 * the point samples. Then move content under a real page budget, remove the
 * last caster, and check physical WPO movement in the *actual* atlas taps. */
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {Geometry} from "../../.test-dist/geometry/Geometry.js";
import {BoxGeometry} from "../../.test-dist/geometry/BoxGeometry.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {DrawSide} from "../../.test-dist/material/enums.js";
import {vsmSamplingWgsl} from "../../.test-dist/shaders/vsm/vsm_sampling.js";
import {VSM_DIMENSIONS_WORD,VSM_CONTROL_WORD,VSM_SELECTOR_WORD,VSM_DEPTH_RANGE_BYTE_OFFSET} from "../../.test-dist/gpu/GpuVsmProjectionAbi.js";
const W=256,H=192,CROSS=1<<10,FALLBACK=1<<11;
const check=(ok,msg)=>{if(!ok)throw new Error(msg);};
async function readBuffer(dev,buffer,size=buffer.size){
 const b=dev.createBuffer({size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
 const enc=dev.createCommandEncoder();enc.copyBufferToBuffer(buffer,0,b,0,size);dev.queue.submit([enc.finish()]);
 await b.mapAsync(GPUMapMode.READ);const r=b.getMappedRange().slice(0);b.unmap();b.destroy();return r;
}
async function readMask(dev,viewState){
 const tex=viewState?.surface?.lastProducts?.deferredLightingAudit?.sunShadowMask;
 if(!tex)return {pending:0,available:false};
 const stride=Math.ceil(W*4/256)*256,b=dev.createBuffer({size:stride*H,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
 const enc=dev.createCommandEncoder();enc.copyTextureToBuffer({texture:tex},{buffer:b,bytesPerRow:stride},[W,H]);dev.queue.submit([enc.finish()]);
 await b.mapAsync(GPUMapMode.READ);const a=new Uint8Array(b.getMappedRange());let pending=0;
 for(let y=0;y<H;y++)for(let x=0;x<W;x++){const v=a[y*stride+x*4+3];if(v>0&&v<128)pending++;}
 b.unmap();b.destroy();return {pending,available:true};
}
function geometry(id,vertices,indices){
 return new Geometry({sourceId:id,indices:new Uint16Array(indices),attributes:[
  {semantic:"position",data:new Float32Array(vertices.flat()),componentCount:3},
  {semantic:"normal",data:new Float32Array(vertices.flatMap(()=>[0,1,0])),componentCount:3},
  {semantic:"uv0",data:new Float32Array(vertices.flatMap((_,i)=>[i&1,(i>>1)&1])),componentCount:2}
 ]});
}
export async function runR215RealVsmTapsGpu(){
 const renderer=new Renderer({autoExposure:false,fixedExposure:1,enableVsm:true,enablePhysicalEnvironment:true,
  vsmResourceBudget:{atlasMiB:64},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false},globalIllumination:{enabled:false}});
 const errors=[];let target;
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});
  const dev=renderer.device;dev.addEventListener("uncapturederror",e=>errors.push(e.error.message));
  renderer.resize(W,H);renderer.fsr3_enabled=false;renderer.bloom_enabled=false;renderer.temporal_jitter_enabled=false;
  renderer.setVsmSettings({filterMode:"point",dirtyPageBudget:48,adaptiveDirtyPageBudget:false,separateStaticDynamicCache:true,wpoDisableDistance:35});
  target=dev.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
  const scene=new Scene();scene.physical_environment.setSource("physical");scene.physical_environment.setSun([0,1,0],[8,8,8]);
  const material=new StandardMaterial();material.diffuse_color.set(.65,.65,.65,1);material.roughness_factor=.9;material.draw_side=DrawSide.Double;
  const floor=Mesh.from(new BoxGeometry(30,0.2,30),material);floor.position.set(0,-0.1,0);floor.castShadow=false;floor.receiveShadow=true;scene.add(floor);
  const seed=Mesh.from(new BoxGeometry(1,0.1,1),material);seed.position.set(5,1.2,5);seed.castShadow=true;scene.add(seed);
  const camera=new PerspectiveCamera({aspect:W/H,fov:58,near:0.1,far:100});camera.position.set(0,6,3);
  camera.lookAt({x:0,y:0,z:0});camera.update();const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});
  const renderN=async(n=1)=>{
   await renderer.prepare(scene);const goal=renderer.frame_count+n,deadline=performance.now()+45000;
   while(renderer.frame_count<goal){renderer.render(view);await new Promise(r=>setTimeout(r,4));check(performance.now()<deadline,"VSM real frame timeout");}
   await dev.queue.onSubmittedWorkDone();check(errors.length===0,"GPU errors "+errors.join(";"));
  };
  const resources=()=>renderer.worldStates.get(scene)?.vsm;
  await renderN(5);
  const v0=resources();check(v0?.pageConstants&&v0?.getBuffer("samplingDescriptors")&&v0?.atlasDepthView,"Real VSM owner missing");
  const projection=await readBuffer(dev,v0.pageConstants),f=new Float32Array(projection),u=new Uint32Array(projection);
  const pages=u[VSM_DIMENSIONS_WORD],size=u[VSM_DIMENSIONS_WORD+1],levels=u[VSM_CONTROL_WORD];
  check(pages>2&&size>0&&levels>1,"VSM projection incomplete");
  const dist=Math.hypot(f[VSM_SELECTOR_WORD],f[VSM_SELECTOR_WORD+1],f[VSM_SELECTOR_WORD+2]);
  const base=f[18]*0.5*(pages-2)/pages;
  const level=Math.min(levels-1,Math.max(1,Math.ceil(Math.log2(Math.max(dist,1e-10)/base*f[VSM_SELECTOR_WORD+3]))));
  const pageWorld=f[16+4*level+2]/pages,texel=pageWorld/size;
  const edgeX=Math.round(f[12]/pageWorld)*pageWorld,edgeY=Math.round(f[13]/texel)*texel+3.25*texel;
  const worldAt=(lx,ly,y)=>{
   const a=lx-f[12]-f[4]*y,b=ly-f[13]-f[5]*y,det=f[0]*f[9]-f[8]*f[1];
   check(Math.abs(det)>0.1,"Unexpected overhead projection");
   return [(a*f[9]-f[8]*b)/det,y,(f[0]*b-a*f[1])/det];
  };
  const plate=(id,lx,ly,sx,sy)=>{
   const verts=[[-1,-1],[1,-1],[1,1],[-1,1]].map(([a,b])=>worldAt(lx+a*sx,ly+b*sy,1.2));
   const m=Mesh.from(geometry(id,verts,[0,2,1,0,3,2]),material);m.castShadow=true;m.receiveShadow=false;scene.add(m);return m;
  };
  scene.remove(seed);
  const caster=plate("r215-thin-real-boundary",edgeX,edgeY,3*texel,5*texel);
  let positions=[];
  for(const dy of [-1.2,0.2,1.2])for(const dx of [-7,-5,-2,-1,-.35,.35,1,2,5,7]){
   positions.push({p:worldAt(edgeX+dx*texel,edgeY+dy*texel,.001),dx,dy});
  }
  const pipelines=new Map();
  const sample=async(points,mode)=>{
   const v=resources();check(v?.pageConstants&&v?.atlasDepthView,"No actual sampler product");
   let pipeline=pipelines.get(mode);
   if(!pipeline){
    const mod=dev.createShaderModule({code:`
struct GpuPrimitiveTypeTable {direction:vec3f,color:vec3f,}
${vsmSamplingWgsl(false,mode)}
@group(0) @binding(0) var<uniform> vsm_constants:VsmSamplingConstants;
@group(0) @binding(1) var<storage,read> vsm_sampling_descriptors:array<VsmSamplingDescriptor>;
@group(0) @binding(2) var vsm_atlas_depth:texture_depth_2d;
@group(0) @binding(3) var vsm_atlas_sampler:sampler;
@group(0) @binding(4) var<storage,read> p:array<vec4f>;
@group(0) @binding(5) var<storage,read_write> out:array<vec4u>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 if id.x>=arrayLength(&p){return;}
 var inc:GpuPrimitiveTypeTable;inc.direction=normalize(vec3f(-vsm_constants.light_view[0].z,-vsm_constants.light_view[1].z,-vsm_constants.light_view[2].z));inc.color=vec3f(1);
 let q=vsm_sample_qualified_directional(p[id.x].xyz,vec3f(0,1,0),inc,vec2f(0.5));
 out[id.x]=vec4u(bitcast<u32>(q.visibility),u32(q.qualified),q.status,q.taps);
}`});
    pipeline=await dev.createComputePipelineAsync({layout:"auto",compute:{module:mod,entryPoint:"main"}});pipelines.set(mode,pipeline);
   }
   const data=new Float32Array(points.flatMap(q=>[...q.p,0]));
   const input=dev.createBuffer({size:data.byteLength,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
   const out=dev.createBuffer({size:data.byteLength,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
   dev.queue.writeBuffer(input,0,data);
   const group=dev.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[
    {binding:0,resource:{buffer:v.pageConstants}},{binding:1,resource:{buffer:v.getBuffer("samplingDescriptors")}},
    {binding:2,resource:v.atlasDepthView},...(mode==="point"?[]:[{binding:3,resource:dev.createSampler()}]),
    {binding:4,resource:{buffer:input}},{binding:5,resource:{buffer:out}}]});
   const enc=dev.createCommandEncoder();const pass=enc.beginComputePass();pass.setPipeline(pipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroups(Math.ceil(points.length/64));pass.end();dev.queue.submit([enc.finish()]);
   const result=await readBuffer(dev,out);input.destroy();out.destroy();const w=new Uint32Array(result),r=new Float32Array(result);
   return points.map((p,i)=>({dx:p.dx,dy:p.dy,vis:r[i*4],qualified:w[i*4+1],status:w[i*4+2],taps:w[i*4+3]}));
  };
  const summarize=list=>({count:list.length,qualified:list.filter(x=>x.qualified).length,unqualified:list.filter(x=>!x.qualified).length,
    blocked:list.filter(x=>x.qualified&&x.vis<.001).length,clear:list.filter(x=>x.qualified&&x.vis>.999).length,
    cross:list.filter(x=>x.taps&CROSS).length,fallback:list.filter(x=>x.taps&FALLBACK).length,
    falseQualified:list.filter(x=>!x.qualified&&x.vis!==-1).length});
  let before=null;
  for(let frame=0;frame<24;frame++){
   await renderN(1);const point=await sample(positions,"point"),pcf=await sample(positions,"stable-pcf");
   before={point:summarize(point),pcf:summarize(pcf),inner:point.filter(x=>Math.abs(x.dx)<=1),outer:point.filter(x=>Math.abs(x.dx)>=5)};
   if(before.inner.every(x=>x.qualified&&x.vis<.001)&&before.outer.every(x=>x.qualified&&x.vis>.999)&&before.pcf.cross>0&&before.pcf.qualified>0)break;
  }
  check(before.inner.every(x=>x.qualified&&x.vis<.001)&&before.outer.every(x=>x.qualified&&x.vis>.999)&&before.pcf.cross>0,
    "Real thin caster across page boundary did not establish point/tap reference: "+JSON.stringify(before));
  // Forced causal negative on the REAL Sun consumer, after its actual VSM
  // producer and before sampling. Only this fixture frame has invalid depth
  // extent; the next ordinary producer must republish it.
  const sunOwner=renderer._sunShadowPass,originalSun=sunOwner.encode;
  let forceCalls=0;
  sunOwner.encode=function(cmd,input){
    if(input.vsmActive&&input.vsmFilter==="point"){
      cmd.writeBuffer(resources().pageConstants,VSM_DEPTH_RANGE_BYTE_OFFSET+12,new Float32Array([0]).buffer,0,4);
      forceCalls++;
    }
    return originalSun.call(this,cmd,input);
  };
  let forced;
  try{
    await renderN(1);
    const raw=new Uint32Array(await readBuffer(dev,sunOwner.tileEvidenceAudit.rawVisDistBuffer,W*H*4));
    const mask=await readMask(dev,renderer.viewStates.get(view));
    const pending=raw.filter(x=>(x&0x80000000)!==0).length;
    const invalid=raw.filter(x=>(x&0x8000)!==0).length;
    forced={forceCalls,pending,invalid,outputPending:mask.pending};
    check(forceCalls>0&&pending>0&&pending===invalid&&pending===mask.pending,
      "Real point Sun consumer lost invalid VSM receipt "+JSON.stringify(forced));
  }finally{sunOwner.encode=originalSun;}
  await renderN(1);
  forced.recoveredMask=await readMask(dev,renderer.viewStates.get(view));
  check(forced.recoveredMask.available&&forced.recoveredMask.pending===0,"VSM invalid receipt survived ordinary producer "+JSON.stringify(forced));

  renderer.setVsmSettings({dirtyPageBudget:1,adaptiveDirtyPageBudget:false});
  caster.position.set(...(()=>{const a=worldAt(edgeX,edgeY,0),b=worldAt(edgeX+5*texel,edgeY,0);return [b[0]-a[0],0,b[2]-a[2]];})());
  const extras=[];
  for(let i=0;i<8;i++)extras.push(plate("r215-dirty-caster-"+i,edgeX+(i%4-1.5)*pageWorld,edgeY+(i<4?-1:1)*pageWorld,0.27*pageWorld,0.28*pageWorld));
  scene.physical_environment.setSun([.05,Math.sqrt(1-.05*.05),0],[8,8,8]);
  await renderN(1);
  const restricted=await sample(positions,"stable-pcf"),debt=new Uint32Array(await readBuffer(dev,resources().overflowCounters,128));
  const dirty={...summarize(restricted),pendingPages:debt[7],sampledMissing:debt[14],sampledUnresolved:debt[15],mask:await readMask(dev,renderer.viewStates.get(view))};
  check(dirty.falseQualified===0&&dirty.pendingPages>0&&(dirty.unqualified>0||dirty.fallback>0||dirty.mask.pending>0),
    "Restricted real budget did not exercise a qualified alternate or pending tap: "+JSON.stringify(dirty));
  for(const m of extras)scene.remove(m);scene.remove(caster);
  renderer.setVsmSettings({dirtyPageBudget:48});
  scene.physical_environment.setSun([0,1,0],[8,8,8]);
  let removed=null;
  for(let frame=0;frame<20;frame++){
   await renderN(1);let r=await sample(positions,"stable-pcf");removed={...summarize(r),empty:r.filter(x=>x.status===6).length};
   if(removed.clear===positions.length&&removed.empty>0)break;
  }
  check(removed.clear===positions.length&&removed.empty>0,"Real last-caster removal left a stale shadow "+JSON.stringify(removed));
  // Actual WPO top canopy bends independently from a small base. Use fixed
  // world taps and no changing camera/light, and inspect real dynamic raster work.
  const windMat=new StandardMaterial();windMat.diffuse_color.set(.2,.65,.2,1);windMat.draw_side=DrawSide.Double;windMat.wind_strength=2.4;windMat.wind_flutter=.25;
  const windGeom=geometry("r215-real-wpo-canopy",[[-.05,0,-.05],[.05,0,-.05],[0,0,.05],[-.65,3,-.65],[.65,3,-.65],[.65,3,.65],[-.65,3,.65]],[0,2,1,3,5,4,3,6,5]);
  const wind=Mesh.from(windGeom,windMat);wind.castShadow=true;scene.add(wind);
  scene.wind.configure({direction:[1,.25],speed:14,gust:2.6,gustFrequency:.08,gustSpeed:5.5,maxDisplacement:2.2,trunkStiffness:.6,flutterAmplitude:.14,timeSeconds:0});
  const grid=[];for(let y=-18;y<=18;y++)for(let x=-18;x<=18;x++)grid.push({p:[x*.1,.001,y*.1],dx:x,dy:y});
  await renderN(6);let prior=await sample(grid,"point"),wpo=null;
  for(const time of [.65,1.3,1.95,2.6]){
   scene.wind.configure({timeSeconds:time});await renderN(1);const now=await sample(grid,"point");
   const raster=new Uint32Array(await readBuffer(dev,resources().rasterStatus,80));
   const different=now.filter((q,i)=>q.qualified&&prior[i].qualified&&Math.abs(q.vis-prior[i].vis)>.9).length;
   wpo={time,different,previous:summarize(prior),current:summarize(now),dynamicPages:raster[15],dynamicTriangles:raster[17],failure:raster[0]};
   if(different>0&&raster[17]>0&&raster[0]===0&&wpo.current.falseQualified===0)break;
  }
  check(wpo.different>0&&wpo.dynamicTriangles>0&&wpo.failure===0,"Actual WPO atlas movement did not reach sampled taps "+JSON.stringify(wpo));
  return {ok:true,pageWorld,texel,clipLevel:level,pages,size,edge:[edgeX,edgeY],before,forced,dirty,removed,wpo,gpuErrors:errors};
 }finally{target?.destroy();renderer.destroy();}
}

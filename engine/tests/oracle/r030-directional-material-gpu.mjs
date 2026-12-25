/** Actual Native graph + GiSceneQuery/GiExactTrace/GiSceneMaterials directional input contract.
 * This analytic fixture is a contract oracle, NOT an approximation of the authored Blender sky. */
import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { TextureImage, Texture } from "../../.test-dist/texture/Texture.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { AppearanceMaterialDefinition } from "../../.test-dist/material/AppearanceMaterialDefinition.js";
import { TransparencyMode, DrawSide } from "../../.test-dist/material/enums.js";
import { RAY_MATERIAL_INPUT } from "../../.test-dist/shaders/native/native_ray_material_context.js";
import { GI_SCENE_RAY_BYTES, GI_SCENE_HIT_BYTES, GI_SCENE_HIT_RAY_CONTEXT_WORDS } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import { GPU_INSTANCE_FLAGS } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { GI_SCENE_MATERIAL_BYTES, GI_SCENE_MATERIAL_STATUS } from "../../.test-dist/shaders/gi/gi_scene_material.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { NativeSurface } from "../../.test-dist/render/surface/NativeSurface.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { GI_SURFACE_CACHE_MATERIAL_WORDS, GI_SURFACE_CACHE_STATE } from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import { SURFACE_WEATHER_UNIFORM_BYTES } from "../../.test-dist/shaders/atmosphere/precipitation.js";
import { GI_SURFACE_WEATHER_UNIFORM_BINDING, GI_SURFACE_WEATHER_OCCLUSION_BINDING } from "../../.test-dist/shaders/native/native_surface_weather.js";
import { GiExactTrace } from "../../.test-dist/render/gi/GiExactTrace.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
const materialName="r030-private-ray-material";
const W=144,H=96;
export function portalMaterial(cameraInvisible=false){
  const m=new StandardMaterial();m.name=materialName+(cameraInvisible?"-camera-invisible":"");m.transparency_mode=TransparencyMode.AlphaTested;
  m.draw_side=DrawSide.Double;m.alpha_cutoff=.5;m.weather_response=false;
  const b=new AppearanceGraphBuilder(), one=b.constant(1), zero=b.constant(0);
  const range={low:-1,high:1}, outgoing=b.input(RAY_MATERIAL_INPUT.outgoing,3,"geometry",range),
    n=b.input(RAY_MATERIAL_INPUT.geometricNormal,3,"geometry",range),
    front=b.input(RAY_MATERIAL_INPUT.front,1,"geometry",{low:0,high:1});
  const add=(a,c)=>b.operation("add",a,c), mul=(a,c)=>b.operation("multiply",a,c),
    ch=(x,i)=>b.swizzle(x,[i]), back=b.operation("subtract",one,front);
  const alpha=cameraInvisible?mul(back,b.operation("subtract",one,b.input(RAY_MATERIAL_INPUT.primary,1,"geometry",{low:0,high:1}))):back;
  const offset=(x,c)=>mul(ch(outgoing,x),b.constant(c));
  const emission=b.combine(
    mul(back,add(add(b.constant(.4),offset(0,.25)),mul(ch(n,2),b.constant(.1)))),
    mul(back,add(b.constant(.6),offset(1,.2))),
    mul(back,add(b.constant(.9),offset(2,.15))));
  for(const [key,value] of Object.entries({baseColor:b.constant([0,0,0]),alpha,metallic:zero,
    roughness:b.constant(.8),occlusion:one,emissive:emission,normalTS:b.constant([0,0,1]),ior:one,
    specularWeight:zero,specularColor:b.constant([0,0,0]),coatWeight:zero,coatRoughness:b.constant(.1),
    coatNormalTS:b.constant([0,0,1])}))b.output(key,value);
  m.appearance_definition=new AppearanceMaterialDefinition(b.build());return m;
}
function plane(id,reverse=false,half=.9){
  return new Geometry({sourceId:id, indices:new Uint16Array(reverse?[0,2,1,0,3,2]:[0,1,2,0,2,3]),attributes:[
    {semantic:"position",data:new Float32Array([-half,-half,0,half,-half,0,half,half,0,-half,half,0]),componentCount:3},
    {semantic:"normal",data:new Float32Array(Array.from({length:4},()=>[0,0,reverse?-1:1]).flat()),componentCount:3},
    {semantic:"uv0",data:new Float32Array([0,0,1,0,1,1,0,1]),componentCount:2}
  ]});
}
function normalize(a){const l=Math.hypot(...a);return a.map(v=>v/l)}
function aimed(name,p,d,t,near=0){const direction=normalize(d);return {name,origin:p.map((v,i)=>v-t*direction[i]),direction,near,limit:near===0?5:5}}
function expected(wo,n){return [.4+.25*wo[0]+.1*n[2],.6+.2*wo[1],.9+.15*wo[2]]}
async function auditBirthEntry(device,state,hits,products) {
  // Exact production owner pipeline + actual material/hit GPU products from
  // GiExactTrace, with an isolated cache containing deliberately stale Le.
  // This tests qualification independently of the stochastic birth scheduler.
  const cache=state.surfaceCache,res=cache.lookupResources;
  const pipeline=cache.coreByPhysical.get(false)?.birthApply??[...cache.coreByPhysical.values()][0]?.birthApply;
  assert.ok(pipeline,"live surface cache owner has no compiled production birth entry");
  const tr=state.worldSdf.tracingResources;
  const g0=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:tr.fineTable}},{binding:1,resource:{buffer:tr.coarseTable}},{binding:2,resource:tr.fineAtlasView},{binding:3,resource:tr.coarseAtlasView},{binding:4,resource:{buffer:tr.window}},{binding:7,resource:tr.linearSampler},{binding:8,resource:{buffer:tr.sdfBlob}}]});
  const g2=device.createBindGroup({layout:pipeline.getBindGroupLayout(2),entries:[]});
  const bs=[],make=(label,size,usage,data)=>{const x=device.createBuffer({label,size,usage});bs.push(x);if(data)device.queue.writeBuffer(x,0,data);return x;};
  try{
    const count=4,storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST;
    const queueData=new Uint32Array(64).fill(0xffffffff);for(let i=0;i<count;i++)queueData[i]=i;
    const queue=make("cache test isolated birth queue",queueData.byteLength,storage,queueData);
    const hitInput=make("cache test actual hits",count*GI_SCENE_HIT_BYTES,storage);
    const matInput=make("cache test actual materials",count*GI_SCENE_MATERIAL_BYTES,storage);
    const keys=make("isolated keys",256,storage),life=make("isolated life",count*4,storage|GPUBufferUsage.COPY_SRC,new Uint32Array(count).fill(2<<16|32));
    const geometry=make("isolated geometry",256,storage);
    const initialPacked=new Uint32Array(count*GI_SURFACE_CACHE_MATERIAL_WORDS).fill(0x43214321);
    const material=make("isolated stale emission",initialPacked.byteLength,storage|GPUBufferUsage.COPY_SRC,initialPacked);
    const indirect=make("isolated indirect",256,storage);
    const weather=make("isolated clear weather",SURFACE_WEATHER_UNIFORM_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
    const weatherOcc=make("isolated weather occlusion",4,storage);
    const read=make("isolated cache qualification",count*16,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
    const g1=device.createBindGroup({layout:pipeline.getBindGroupLayout(1),entries:[
      [0,keys],[1,life],[2,geometry],[3,material],[4,indirect],[6,res.worldUniform]].map(([binding,buffer])=>({binding,resource:{buffer}}))});
    const g3=device.createBindGroup({layout:pipeline.getBindGroupLayout(3),entries:[
      [0,queue],[6,hitInput],[7,matInput],[11,res.dynamicMask],[GI_SURFACE_WEATHER_UNIFORM_BINDING,weather],[GI_SURFACE_WEATHER_OCCLUSION_BINDING,weatherOcc]].map(([binding,buffer])=>({binding,resource:{buffer}}))});
    const enc=device.createCommandEncoder();
    enc.copyBufferToBuffer(hits,2*GI_SCENE_HIT_BYTES,hitInput,0,hitInput.size);
    enc.copyBufferToBuffer(products,2*GI_SCENE_MATERIAL_BYTES,matInput,0,matInput.size);
    const pass=enc.beginComputePass({label:"fixture actual birth-apply qualification"});pass.setPipeline(pipeline);
    pass.setBindGroup(0,g0);pass.setBindGroup(1,g1);pass.setBindGroup(2,g2);pass.setBindGroup(3,g3);pass.dispatchWorkgroups(1);pass.end();
    enc.copyBufferToBuffer(life,0,read,0,life.size);enc.copyBufferToBuffer(material,0,read,life.size,material.size);
    device.queue.submit([enc.finish()]);await device.queue.onSubmittedWorkDone();await read.mapAsync(GPUMapMode.READ);const v=new Uint32Array(read.getMappedRange());
    const rows=Array.from({length:count},(_,i)=>({inputRay:i+2,life:v[i],state:(v[i]>>>16)&3,oldPacked:0x43214321,cacheWords:Array.from(v.slice(count+i*3,count+i*3+3))}));read.unmap();
    for(const r of rows){assert.equal(r.state,GI_SURFACE_CACHE_STATE.void,"ray-dependent Le cannot be READY");assert.ok(r.cacheWords.every(x=>x===0),"stale packed Le was not discarded");}
    return {pipeline:pipeline.label,scope:"actual production birth entry; controlled cache slots, real directional hit/material GPU copies",rows};
  }finally{for(const b of bs)b.destroy();}
}
async function readHdrRois(device,tex){
  assert.ok(tex&&tex.format==="rgba16float","real NativeSurface HDR capture");const pitch=Math.ceil(tex.width*8/256)*256;const b=device.createBuffer({size:pitch*tex.height,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  const e=device.createCommandEncoder();e.copyTextureToBuffer({texture:tex},{buffer:b,bytesPerRow:pitch},[tex.width,tex.height]);device.queue.submit([e.finish()]);await device.queue.onSubmittedWorkDone();await b.mapAsync(GPUMapMode.READ);const v=new DataView(b.getMappedRange());
  const roi=(cx,cy)=>{const a=[0,0,0];let n=0;for(let y=cy-2;y<=cy+2;y++)for(let x=cx-2;x<=cx+2;x++){for(let k=0;k<3;k++)a[k]+=decodeFloat16(v.getUint16(y*pitch+x*8+k*2,true));n++;}const [r,g,bl]=a.map(x=>x/n);return {raw:[r,g,bl],rgb709:[1.660490394*r-.587639093*g-.072851598*bl,-.12454997*r+1.13289988*g-.008347965*bl,-.018151119*r-.100578725*g+1.11872983*bl]};};
  const result={size:[tex.width,tex.height],through:roi(53,48),reverse:roi(94,48),hidden:roi(72,48)};b.unmap();b.destroy();return result;
}
function close(a,b,t,msg){assert.ok(Math.abs(a-b)<t,msg+": "+a+" / "+b);}
export async function runR030DirectionalMaterialGpu({materialFactory=portalMaterial,expectedEmission=expected,verifyPrimaryBack=rgb=>rgb[2]>.2&&rgb[2]>rgb[0]*2,setupScene,auditScene}={}){
  const renderer=new Renderer({imageTextureKernels:await evaluationImageKernels(),enableVsm:true,
    autoExposure:false,fixedExposure:1,globalIllumination:{enabled:true,profile:"performance"},
    ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false}});
  const allocations=[];let trace=null,target=null,latestHdr=null;const errors=[];
  const oldEncode=NativeSurface.prototype.encode,oldResolve=NativeSurface.prototype.encodeDeferredResolve;let oldCreateTexture=null,oldCreateShaderModule=null,device=null;const shaderInfo=[];
  try{
    await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});
    device=renderer.device;device.addEventListener("uncapturederror",e=>errors.push(e.error.message));
    oldCreateShaderModule=device.createShaderModule;device.createShaderModule=function(desc){const module=oldCreateShaderModule.call(this,desc);shaderInfo.push(module.getCompilationInfo().then(info=>info.messages.filter(m=>m.type==="error").map(m=>({label:desc.label,message:m.message,line:m.lineNum,column:m.linePos}))));return module;};
    oldCreateTexture=device.createTexture;device.createTexture=function(desc){return oldCreateTexture.call(this,{...desc,usage:desc.usage|GPUTextureUsage.COPY_SRC});};
    NativeSurface.prototype.encode=function(encoder){if(this.preparedState?.hdr)latestHdr=this.preparedState.hdr;return oldEncode.call(this,encoder);};
    NativeSurface.prototype.encodeDeferredResolve=function(encoder,resolve){if(this.preparedState?.hdr)latestHdr=this.preparedState.hdr;return oldResolve.call(this,encoder,resolve);};
    renderer.resize(W,H);renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;
    renderer.setToneMapping("neutral");
    target=device.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
    const scene=new Scene();scene.physical_environment.setSource("authored");
    const black=new TextureImage();black.width=black.height=8;black.depth=1;black.data_type="float32";black.color_space=2;
    const blackPixels=new Float32Array(8*8*4);for(let i=0;i<64;i++)blackPixels[i*4+3]=1;black.source=blackPixels.buffer;scene.lights.environment=Texture.from(black);
    const portal=materialFactory();
    const window=Mesh.from(plane("r030-window-plus"),portal);window.position.set(-1.2,0,0);window.castShadow=true;scene.add(window);
    const reverse=Mesh.from(plane("r030-window-reversed",true),portal);reverse.position.set(1.2,0,0);reverse.castShadow=true;scene.add(reverse);
    const witnessMat=new StandardMaterial();witnessMat.name="r030-witness";witnessMat.diffuse_color.set(0,0,0,1);
    witnessMat.emissive_factor.set(1.6,.22,.08,1);witnessMat.roughness_factor=1;witnessMat.specular_factor=0;witnessMat.draw_side=DrawSide.Double;
    const witness=Mesh.from(plane("r030-witness-geometry"),witnessMat);witness.position.set(-1.2,0,-1);scene.add(witness);
    const hidden=Mesh.from(plane("r030-hidden-camera-portal",true,.23),materialFactory(true));hidden.position.set(0,0,0);hidden.castShadow=false;scene.add(hidden);
    const green=new StandardMaterial();green.name="r030-hidden-camera-witness";green.diffuse_color.set(0,0,0,1);green.emissive_factor.set(.05,1.3,.08,1);green.specular_factor=0;green.roughness_factor=1;green.draw_side=DrawSide.Double;
    const centerWitness=Mesh.from(plane("r030-hidden-camera-witness-geometry",false,.31),green);centerWitness.position.set(0,0,-1);scene.add(centerWitness);
    const camera=new PerspectiveCamera({aspect:W/H,fov:55,near:.1,far:60});camera.position.set(0,0,5);camera.lookAt({x:0,y:0,z:0});camera.update();
    const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});
    await setupScene?.({renderer,scene,device,window,reverse,hidden});
    await renderer.prepare(scene);
    let state=null,frames=0;const deadline=performance.now()+100000;
    while(performance.now()<deadline){
      const old=renderer.frame_count;while(renderer.frame_count===old&&performance.now()<deadline){renderer.render(view);await new Promise(r=>setTimeout(r,4));}
      assert.ok(renderer.frame_count>old,"frame submit timeout");await device.queue.onSubmittedWorkDone();frames++;
      assert.equal(errors.length,0,errors.join(";"));
      state=renderer.globalIlluminationOracleWorldState(scene);
      if(state?.materials&&state?.surfaceCache?.coreByPhysical.size>0&&renderer.globalIlluminationEvidence(scene)?.worldReady)break;
    }
    assert.ok(state?.materials&&renderer.globalIlluminationEvidence(scene)?.worldReady,"actual world not ready");
    assert.equal(state.materials.unresolvedSlots.size,0,"world material unresolved: "+JSON.stringify([...state.materials.unresolvedSlots]));
    assert.ok(state.materials.hasCoverage,"actual directional coverage did not publish");
    const primaryWithWindow=await readHdrRois(device,latestHdr);
    const p=[-1.2,0,0], q=[1.2,0,0];
    const reqs=[
      aimed("front-through",p,[0,0,-1],2),
      aimed("front-with-window-outside-interval",p,[0,0,-1],2,2.01),
      aimed("back-normal",p,[0,0,1],.5),
      aimed("back-oblique-x",p,[.5,0,1],.5),
      aimed("back-oblique-y",p,[0,.5,1],.5),
      aimed("reversed-winding-same-camera-direction",q,[0,0,-1],2),
      aimed("reversed-front",q,[0,0,1],.5),
      aimed("camera-hidden-real-noncamera-from-camera-direction",[0,0,0],[0,0,-1],2),
      aimed("camera-hidden-real-noncamera-front",[0,0,0],[0,0,1],.5),
    ];
    const rays=new Float32Array(reqs.length*GI_SCENE_RAY_BYTES/4), rayU=new Uint32Array(rays.buffer);
    for(const [i,r]of reqs.entries()){const at=i*GI_SCENE_RAY_BYTES/4;rays.set([...r.origin,r.near,...r.direction,r.limit],at);rayU[at+9]=1;rays[at+10]=.01;}
    function buf(label,size,usage,data){const b=device.createBuffer({label,size,usage});allocations.push(b);if(data)device.queue.writeBuffer(b,0,data);return b}
    const storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST;
    const rayBuf=buf("actual directional rays",rays.byteLength,storage,rays);
    const hits=buf("actual closest directional hits",reqs.length*GI_SCENE_HIT_BYTES,storage|GPUBufferUsage.COPY_SRC);
    const products=buf("actual directional material outputs",reqs.length*GI_SCENE_MATERIAL_BYTES,storage|GPUBufferUsage.COPY_SRC);
    const read=buf("actual directional readback",hits.size+products.size,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
    trace=await GiExactTrace.create(device,reqs.length);
    const cmd=GPUCommandContext.create(renderer.graphics,"Renderer/visibility-frame");
    try{
      trace.trace(cmd,state.generation.query,state.materials,rayBuf,hits,reqs.length);
      state.materials.encode(cmd,hits,products,false,undefined,reqs.length);
      cmd.copyBufferToBuffer(hits,0,read,0,hits.size);cmd.copyBufferToBuffer(products,0,read,hits.size,products.size);
      cmd.finish();await cmd.gpuDone;
    }finally{if(!cmd.closed)cmd.abort()}
    await read.mapAsync(GPUMapMode.READ);
    const data=read.getMappedRange(),u=new Uint32Array(data),f=new Float32Array(data),mo=hits.size/4;
    const ctx=GI_SCENE_HIT_RAY_CONTEXT_WORDS,rows=reqs.map((r,i)=>{
      const at=i*GI_SCENE_HIT_BYTES/4,o=mo+i*GI_SCENE_MATERIAL_BYTES/4;
      const front=f[at+ctx.front]===1,n=Array.from(f.slice(at+ctx.geometric,at+ctx.geometric+3)).map(v=>front?v:-v);
      return {name:r.name,status:u[at],instance:u[at+1],material:u[at+2],product:u[at+4],generation:u[at+5],primitive:u[at+6],flags:u[at+3],distance:f[at+8],front,outgoing:[f[at+ctx.outgoingX],f[at+ctx.outgoingY],f[at+ctx.outgoingZ]],authoredNormal:n,valid:u[at]===1?f[at+ctx.valid]:0,rawAttributesValid:f[at+ctx.valid],lightingValid:f[o+3],emission:Array.from(f.slice(o+4,o+7)),diffuse:Array.from(f.slice(o,o+3))};
    });
    read.unmap();
    assert.equal(rows[0].status,1,JSON.stringify(rows));assert.equal(rows[1].status,1);
    for(const field of ["instance","material","product","generation","primitive"])assert.equal(rows[0][field],rows[1][field],"transparent front witness "+field);
    for(let k=0;k<3;k++){close(rows[0].emission[k],rows[1].emission[k],.0001,"front witness/interval RGB");close(rows[0].emission[k],[1.6,.22,.08][k],.0001,"authored colored witness");}
    close(rows[0].distance,3,.0001,"front-through exact distance");
    for(let i=2;i<=5;i++){
      const row=rows[i],n=i===5?[0,0,-1]:[0,0,1],wo=reqs[i].direction.map(v=>-v);
      assert.equal(row.status,1,JSON.stringify(row));assert.equal(row.valid,1);assert.equal(row.lightingValid,GI_SCENE_MATERIAL_STATUS.rayDependent,"exact but cannot be baked into a direction-independent GI cell");
      assert.equal(row.front,false,"physical back side "+row.name);
      row.expectedEmission=expectedEmission(wo,n);
      for(let k=0;k<3;k++){close(row.authoredNormal[k],n[k],1e-4,"authored winding");close(row.outgoing[k],wo[k],1e-5,"actual direction");close(row.emission[k],row.expectedEmission[k],1e-4,"actual directional native emission");close(row.diffuse[k],0,1e-4,"no diffuse leakage");}
    }
    assert.equal(rows[6].status,0,"reversed front should pass through");
    const hiddenHit=rows[7];assert.equal(hiddenHit.status,1,"real noncamera must see camera-hidden emitter");assert.equal(hiddenHit.lightingValid,GI_SCENE_MATERIAL_STATUS.rayDependent);assert.equal(hiddenHit.front,false);assert.equal(hiddenHit.flags & GPU_INSTANCE_FLAGS.CastsShadow,0,"authored shadow invisibility preserved");
    const hideExpected=expectedEmission([0,0,1],[0,0,-1]);hideExpected.forEach((v,k)=>close(hiddenHit.emission[k],v,1e-4,"noncamera ray hidden emitter exact Le"));assert.equal(rows[8].status,0,"hidden emitter primary class must not make actual world front opaque");assert.ok(rows[3].emission[0]!==rows[4].emission[0],"different same-point direction must differ");assert.equal(errors.length,0,errors.join(";"));
    const cacheAudit=await auditBirthEntry(device,state,hits,products);
    const authoredRectAudit=await auditScene?.({renderer,scene,device,rows,reqs,state,view});
    scene.remove(window);scene.remove(hidden);let baselineFrames=0;const primaryDeadline=performance.now()+25000;while(baselineFrames<8&&performance.now()<primaryDeadline){const serial=renderer.frame_count;while(renderer.frame_count===serial&&performance.now()<primaryDeadline){renderer.render(view);await new Promise(r=>setTimeout(r,4));}assert.ok(renderer.frame_count>serial,"actual removed-window frame submit");await device.queue.onSubmittedWorkDone();baselineFrames++;}assert.equal(baselineFrames,8);
    const primaryWithoutWindow=await readHdrRois(device,latestHdr);
    const before=primaryWithWindow.through.rgb709,after=primaryWithoutWindow.through.rgb709,back=primaryWithWindow.reverse.rgb709;
    const hiddenBefore=primaryWithWindow.hidden.rgb709,hiddenAfter=primaryWithoutWindow.hidden.rgb709;assert.ok(hiddenBefore[1]>.6&&hiddenBefore[1]>5*hiddenBefore[0],"actual camera-hidden witness must be visible "+JSON.stringify(primaryWithWindow.hidden));for(let k=0;k<3;k++)close(hiddenBefore[k],hiddenAfter[k],.025,"actual camera hidden emitter retained world geometry but not camera hit");
    assert.ok(before[0]>.8&&before[0]>before[2]*5,"actual front witness not visible "+JSON.stringify(primaryWithWindow));
    assert.ok(verifyPrimaryBack(back),"actual reverse directional radiance not visible "+JSON.stringify(primaryWithWindow));
    for(let k=0;k<3;k++)close(before[k],after[k],.025,"same actual primary front witness with/without window");
    return {ok:true,frames,rows,cacheAudit,authoredRectAudit,primaryWithWindow,primaryWithoutWindow,baselineFrames,worldSource:"Actual live GiSceneQuery/NativeMaterial/GiExactTrace, not an isolated shader or authored sky equivalence",gpuErrors:errors};
  }catch(error){const messages=(await Promise.all(shaderInfo)).flat();if(messages.length)throw new Error(String(error)+"\n"+JSON.stringify(messages),{cause:error});throw error;
  }finally{if(device&&oldCreateShaderModule)device.createShaderModule=oldCreateShaderModule;NativeSurface.prototype.encode=oldEncode;NativeSurface.prototype.encodeDeferredResolve=oldResolve;if(device&&oldCreateTexture)device.createTexture=oldCreateTexture;if(trace)await trace.retire();for(const b of allocations)b.destroy();target?.destroy();renderer.destroy();}
}

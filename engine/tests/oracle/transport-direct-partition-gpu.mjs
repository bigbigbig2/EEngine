/** Current map/ordinary/exact partition, using the actual renderer and original
 * selected source records. The historical estimator and demand fixtures are
 * retained unchanged. Fixed phases; no forcing of requests or shadow flags. */
import assert from "node:assert/strict";
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {BoxGeometry} from "../../.test-dist/geometry/BoxGeometry.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {PointLight} from "../../.test-dist/light/PointLight.js";
import {setInternalLightRadiometry} from "../../.test-dist/light/InternalLightRadiometry.js";
import {localLightId} from "../../.test-dist/gpu/GpuLocalLightWorkAbi.js";
import {MEGALIGHTS_V2_REQ_FLAGS as F,megaLightsRadianceBufferBytes} from "../../.test-dist/shaders/lighting/megalights_v2.js";
import {evaluationImageKernels} from "./texture-fixture.mjs";

export async function runTransportDirectPartitionGpuOracle(){
 const W=160,H=128,N=W*H,errors=[],rows=[];
 const scene=new Scene();scene.physical_environment.setSun([0,-1,0],[0,0,0]);scene.physical_environment.setSkyLuminanceScale(.001);
 const mat=new StandardMaterial();mat.diffuse_color.set(.5,.5,.5,1);mat.roughness_factor=1;mat.metallic_factor=0;mat.specular_factor=0;
 const floor=Mesh.from(new BoxGeometry(1,1,1),mat);floor.position.set(0,-.5,0);floor.localTransform.scale.set(12,1,12);floor.updateMatrices();scene.add(floor);
 const lights=Array.from({length:18},(_,i)=>{const l=new PointLight();l.position.set(0,3,0);l.color.setRGB(1,.8,.6);l.intensity=i<16?2:12;l.distance=12;l.radius=.025;l.near_clip_distance=.08;l.casts_shadow=false;l.updateMatrices();l.notifyChanged();scene.add(l);return l;});
 const map=lights[16],exact=lights[17];setInternalLightRadiometry(exact,{kind:"quadratic-smooth",smooth:.6});exact.notifyChanged();
 const r=new Renderer({enableVsm:true,enablePhysicalEnvironment:true,ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false},globalIllumination:{enabled:false},autoExposure:false,fixedExposure:1,renderScale:1,imageTextureKernels:await evaluationImageKernels(),requiredLimits:{maxStorageBuffersPerShaderStage:16}});
 let device,target,view,original,capture=null;
 const state=()=>r.viewStates.get(view)??r._defaultViewState;
 function stage(e,src){const dst=device.createBuffer({size:src.size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});e.copyBufferToBuffer(src,0,dst,0,src.size);return dst;}
 async function words(b){try{await b.mapAsync(GPUMapMode.READ);const out=new Uint32Array(b.getMappedRange().slice(0));b.unmap();return out;}finally{b.destroy();}}
 async function pump(n){const deadline=performance.now()+90000,goal=r.frame_count+n;while(r.frame_count<goal){if(performance.now()>deadline)throw Error("direct partition frame timeout "+r._lastFrameDeferral);const pre=r.frame_count;r.render(view,1/60);if(pre===r.frame_count)await new Promise(a=>setTimeout(a,15));else await device.queue.onSubmittedWorkDone();}}
 let texRead;
 async function readLocal(tex){const b=device.createBuffer({size:N*16,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});const e=original.call(device),p=e.beginComputePass();p.setPipeline(texRead);p.setBindGroup(0,device.createBindGroup({layout:texRead.getBindGroupLayout(0),entries:[{binding:0,resource:tex.createView()},{binding:1,resource:{buffer:b}}]}));p.dispatchWorkgroups(Math.ceil(W/8),Math.ceil(H/8));p.end();const s=stage(e,b);device.queue.submit([e.finish()]);try{return new Float32Array((await words(s)).buffer);}finally{b.destroy();}}
 try{
  await r.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});device=r.device;device.addEventListener("uncapturederror",e=>errors.push(String(e.error?.message??e)));
  original=device.createCommandEncoder;device.createCommandEncoder=function(desc){const e=original.call(this,desc),begin=e.beginComputePass;e.beginComputePass=function(pd){if(pd?.label==="MegaLights/ShadeLitStoch"){const owner=state()?.surface?.deferredLighting;if(owner?.megaV2RayReqBuffer&&owner?.megaV2DetBuffer){capture?.req.destroy();capture?.det.destroy();capture={req:stage(this,owner.megaV2RayReqBuffer),det:stage(this,owner.megaV2DetBuffer),frame:r.frame_count};}}return begin.call(this,pd);};return e;};
  texRead=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:`@group(0) @binding(0) var src:texture_2d<f32>;@group(0) @binding(1) var<storage,read_write> dst:array<vec4f>;@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u){let d=textureDimensions(src);if all(id.xy<d){dst[id.y*d.x+id.x]=textureLoad(src,vec2i(id.xy),0);}}`})}});
  r.devtools.setMode("off");r.bloom_enabled=false;r.fsr3_enabled=false;r.temporal_jitter_enabled=false;r.resize(W,H);await r.prepare(scene);
  const camera=new PerspectiveCamera({aspect:W/H,near:.1,far:30});camera.fovDegrees=50;camera.position.set(0,3,5);camera.lookAt({x:0,y:0,z:0});camera.update();
  target=device.createTexture({size:[W,H],format:"bgra8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC});view=r.createView({scene,camera,target,renderScale:1,temporal:false,jitter:false,fixedExposure:1});
  // A dense ordinary-only configuration must not route through Mega.
  const oldExact=exact.intensity;exact.intensity=0;exact.notifyChanged();await pump(5);
  const ordinary=state().surface.lastProducts;assert.ok(ordinary?.deferredLocalDirect);assert.equal(ordinary.deferredLightingAudit?.directDemand?.active??false,false,"dense unshadowed lights should not enter residual");
  async function readyMixed(label){const deadline=performance.now()+45000;let receipt;while(performance.now()<deadline){await pump(1);receipt=state()?.surface?.lastProducts?.deferredLightingAudit?.directDemand;if(receipt?.active&&receipt.hybrid&&receipt.detProducer&&!receipt.allStoch&&capture?.frame===r.frame_count-1)return;await new Promise(resolve=>setTimeout(resolve,50));}throw Error(label+" source-dependent actual PSO/route not ready "+JSON.stringify({receipt:receipt?{...receipt,buffer:!!receipt.buffer}:null,shadowIds:[map._gpu_shadowmap_id,exact._gpu_shadowmap_id],lastDeferral:r._lastFrameDeferral,frame:r.frame_count,errors}));}
  exact.intensity=oldExact;exact.notifyChanged();await r.prepare(scene);await readyMixed("baseline smooth");await pump(5);
  const base=await readLocal(state().surface.lastProducts.deferredLocalDirect);
  // Same physical emission, now add actual map and exact shadow consumers.
  map.casts_shadow=true;exact.casts_shadow=true;map.notifyChanged();exact.notifyChanged();await r.prepare(scene);await readyMixed("mixed map + exact");await pump(5);
  const observed=state().surface.lastProducts,receipt=observed?.deferredLightingAudit?.directDemand;
  assert.ok(receipt?.active&&receipt.hybrid&&receipt.detProducer&&!receipt.allStoch,"actual mixed production inactive");
  assert.equal(receipt.demandOffsetBytes,megaLightsRadianceBufferBytes(N));
  assert.ok(capture&&capture.frame===r.frame_count-1,"same-frame selected requests missing");
  const raw=capture;capture=null;const req=await words(raw.req),det=await words(raw.det);
  const mapSlot=map._gpu_shadowmap_id;assert.ok(mapSlot>=0&&mapSlot<8,"true map source not admitted");
  const ids=Array.from(scene.lights.elements).filter(l=>l.isPointLight===true).map((l,i)=>({light:l,id:localLightId(i,0)}));
  const mapId=ids.find(x=>x.light===map).id,exactId=ids.find(x=>x.light===exact).id;
  const baseMask=2*N+Math.ceil(N/2),demandWord=receipt.demandOffsetBytes/4;
  let mapped=0,both=0,selected=0,exactSelected=0,wrong=0,pending=0,mapDouble=0;
  for(let pi=0;pi<N;pi++){const part=(det[baseMask+(pi>>1)]>>>((pi&1)*16))&65535;if((part&0x8000)&&(part&(1<<mapSlot))){mapped++;if(det[demandWord+(pi>>>5)]&(1<<(pi&31)))both++;}}
  const compact=req.length===Math.ceil(W/2)*Math.ceil(H/2)*4,halfW=Math.ceil(W/2),phase=receipt.frameIndex;
  for(let i=0;i<req.length;i+=4){const flags=req[i+1];if(!(flags&F.hasStoch)||req[i+3]===0)continue;
   selected++;if(flags&F.visibilityPending)pending++;const id=req[i+2],hx=(i/4)%halfW,hy=Math.floor(i/4/halfW);
   const px=hx*2+((phase^hy)&1),py=compact?hy*2+(((phase>>1)^hx)&1):hy,pi=py*W+px;
   const part=(det[baseMask+(pi>>1)]>>>((pi&1)*16))&65535;
   if(id===exactId)exactSelected++;else if(id===mapId){if((part&0x8000)&&(part&(1<<mapSlot)))mapDouble++;}else wrong++;
  }
  const mixed=await readLocal(observed.deferredLocalDirect);
  let common=0,l1=0,denom=0,invalid=0;for(let i=0;i<base.length;i+=4){if(mixed[i+3]<0||!Array.from(mixed.slice(i,i+4)).every(Number.isFinite))invalid++;if(base[i]<=0||mixed[i]<=0)continue;common++;for(let k=0;k<3;k++){l1+=Math.abs(base[i+k]-mixed[i+k]);denom+=Math.abs(base[i+k]);}}
  const relativeL1=l1/Math.max(1e-8,denom);rows.push({mapped,both,selected,exactSelected,wrong,pending,mapDouble,mapSlot,compact,common,relativeL1,invalid});
  console.log("TRANSPORT_DIRECT_PARTITION "+JSON.stringify({rows,errors}));
  assert.ok(mapped>100&&both>100,"no actual mapped + residual receiver support");
  assert.ok(exactSelected>0&&wrong===0&&pending===0&&mapDouble===0,"source membership duplicated, lost, or pending");
  assert.ok(common>100&&relativeL1<.08&&invalid===0,"same source emission loses or duplicates energy");
  assert.equal(errors.length,0);return {kind:"actual map + deterministic + exact residual partition",rows,errors};
 }finally{if(device&&original)device.createCommandEncoder=original;capture?.req.destroy();capture?.det.destroy();target?.destroy();r.destroy();}
}

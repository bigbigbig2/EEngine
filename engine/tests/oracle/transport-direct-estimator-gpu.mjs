/** T-C1/T-C4 native real source -> actual Mega proposal/visibility/Shade/
 * temporal/Reblur output. All selected sources are identical within each
 * configuration: the discrete inverse probability can be tested without
 * waiting for a rare random winner or forcing any GPU request. */
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { MEGALIGHTS_V2_REQ_FLAGS, megaLightsUnpackRadianceCpu } from "../../.test-dist/shaders/lighting/megalights_v2.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";

/** Diagnostic only: snapshot the actual producer bitset from an already
 * accepted frame. No capture work is encoded in normal measured frames. */
export async function readTransportDirectDemandReceiptGpu(device,surface,expectedFrame,expectedRevert){
  const r=surface.lastProducts?.deferredLightingAudit?.directDemand;
  if(!r?.active||!r.hybrid||!r.detProducer||r.allStoch||r.commandId===null||r.frameIndex!==expectedFrame||r.revertDemandSkip!==expectedRevert||!r.buffer)
    throw Error("actual hybrid demand receipt mismatch "+JSON.stringify({...r,buffer:!!r?.buffer}));
  const np=r.width*r.height;
  if(r.demandWords!==Math.ceil(np/32)||r.demandOffsetBytes!==8*np+4*Math.ceil(np/2)||r.demandOffsetBytes+r.demandWords*4>r.buffer.size)throw Error("actual demand tail layout mismatch");
  const stage=device.createBuffer({size:r.demandWords*4,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  try{
    const e=device.createCommandEncoder({label:"diagnostic-only actual transport demand tail"});
    e.copyBufferToBuffer(r.buffer,r.demandOffsetBytes,stage,0,r.demandWords*4);
    device.queue.submit([e.finish()]);await stage.mapAsync(GPUMapMode.READ);
    const bits=new Uint32Array(stage.getMappedRange().slice(0));stage.unmap();
    let active=0;const groupsX=Math.ceil(r.width/16),groupsY=Math.ceil(r.height/16),groups=new Uint8Array(groupsX*groupsY);
    let hash=2166136261;
    for(let i=0;i<np;i++){if(((bits[i>>>5]>>> (i&31))&1)===0)continue;active++;
      groups[Math.floor((i/r.width|0)/16)*groupsX+Math.floor((i%r.width)/16)]=1;
    }
    for(const word of bits){hash=Math.imul(hash^word,16777619)>>>0;}
    const positiveGroups=groups.reduce((a,b)=>a+b,0);
    return {...r,buffer:undefined,activePixels:active,noDemandPixels:np-active,positiveGroups,zeroGroups:groups.length-positiveGroups,hash,bits};
  }finally{stage.destroy();}
}
export async function runTransportDirectEstimatorGpuOracle(){
  const width=160,height=128,errors=[],failures=[],rows=[];
  const check=(ok,msg)=>{if(!ok)failures.push(msg);};
  const scene=new Scene();
  scene.physical_environment.setSun([0,-1,0],[0,0,0]);
  scene.physical_environment.setSkyLuminanceScale(0.001);
  const mat=new StandardMaterial();
  mat.diffuse_color.set(.05,.05,.05,1);
  mat.roughness_factor=1;mat.metallic_factor=0;mat.specular_factor=0;
  const floor=Mesh.from(new BoxGeometry(1,1,1),mat);
  floor.position.set(0,-.5,0);floor.localTransform.scale.set(8,1,8);floor.updateMatrices();scene.add(floor);
  const lights=Array.from({length:64},()=>{
    const l=new PointLight();
    l.position.set(0,2,0);l.color.setRGB(1,0.8,0.5);
    l.intensity=1000000/64;l.distance=0;l.radius=0.02;l.casts_shadow=false;
    l.updateMatrices();l.notifyChanged();scene.add(l);return l;
  });
  const kernels=await evaluationImageKernels();
  const canvas=new OffscreenCanvas(width,height),context=canvas.getContext("webgpu");
  const renderer=new Renderer({enableVsm:false,enablePhysicalEnvironment:true,
    ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false},globalIllumination:{enabled:false},
    autoExposure:false,fixedExposure:1,renderScale:1,imageTextureKernels:kernels,requiredLimits:{maxStorageBuffersPerShaderStage:16}});
  let device=null,target=null,view=null,originalEncoder=null,capture=null,captureArmed=false;
  const state=()=>renderer.viewStates?.get(view)??renderer._defaultViewState;
  async function pump(n){
    const goal=renderer.frame_count+n,deadline=performance.now()+90000;
    while(renderer.frame_count<goal){
      if(performance.now()>deadline)throw Error("actual frame timeout "+renderer._lastFrameDeferral);
      const before=renderer.frame_count;renderer.render(view,1/60);
      if(renderer.frame_count===before)await new Promise(r=>setTimeout(r,15));
      else await device.queue.onSubmittedWorkDone();
    }
  }
  async function mapWords(buffer,copy){
    let stage=buffer;
    if(copy){
      stage=device.createBuffer({size:buffer.size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
      const e=originalEncoder.call(device);e.copyBufferToBuffer(buffer,0,stage,0,buffer.size);device.queue.submit([e.finish()]);
    }
    try{await stage.mapAsync(GPUMapMode.READ);const data=new Uint32Array(stage.getMappedRange().slice(0));stage.unmap();return data;}finally{stage.destroy();}
  }
  let readPipeline;
  async function readLocal(texture){
    const output=device.createBuffer({size:width*height*16,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
    const e=originalEncoder.call(device),p=e.beginComputePass();
    p.setPipeline(readPipeline);p.setBindGroup(0,device.createBindGroup({layout:readPipeline.getBindGroupLayout(0),entries:[
      {binding:0,resource:texture.createView()},{binding:1,resource:{buffer:output}}]}));
    p.dispatchWorkgroups(Math.ceil(width/8),Math.ceil(height/8));p.end();device.queue.submit([e.finish()]);
    try{const data=await mapWords(output,true);return new Float32Array(data.buffer);}finally{output.destroy();}
  }
  try{
    await renderer.initialize({context});device=renderer.device;
    device.addEventListener("uncapturederror",ev=>errors.push(String(ev.error?.message??ev)));
    originalEncoder=device.createCommandEncoder;
    device.createCommandEncoder=function(desc){
      const e=originalEncoder.call(this,desc),begin=e.beginComputePass;
      e.beginComputePass=function(pd){
        if(captureArmed&&pd?.label==="MegaLights/ShadeLitStoch"){
          const src=state()?.surface?.deferredLighting?.megaV2RayReqBuffer;
          if(src){
            capture?.buffer.destroy();
            const buffer=device.createBuffer({size:src.size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
            this.copyBufferToBuffer(src,0,buffer,0,src.size);
            capture={buffer,source:src,frame:renderer.frame_count};
          }
        }
        return begin.call(this,pd);
      };
      return e;
    };
    const readCode="@group(0) @binding(0) var src:texture_2d<f32>;"+
      "@group(0) @binding(1) var<storage,read_write> dst:array<vec4f>;"+
      "@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) p:vec3u){let d=textureDimensions(src);"+
      "if(all(p.xy<d)){dst[p.y*d.x+p.x]=textureLoad(src,vec2i(p.xy),0);}}";
    readPipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:readCode}),entryPoint:"main"}});
    renderer.devtools.setMode("off");renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;
    renderer.resize(width,height);await renderer.prepare(scene);
    const camera=new PerspectiveCamera({aspect:width/height,near:.1,far:30});
    camera.fovDegrees=40;camera.position.set(0,3,4);camera.lookAt({x:0,y:0,z:0});camera.update();
    target=device.createTexture({size:[width,height],format:"bgra8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC});
    view=renderer.createView({scene,camera,target,renderScale:1,temporal:false,jitter:false,fixedExposure:1});
    async function measure(n){
      for(let i=0;i<lights.length;i++){lights[i].intensity=i<n?1000000/n:0;lights[i].notifyChanged();}
      // Fixed four quad phases + one final source-identity receipt, not a
      // sample-count extension based on a favorable measured result.
      captureArmed=true;await pump(5);captureArmed=false;
      const products=state()?.surface?.lastProducts;
      const req=products?.deferredLightingAudit?.megaLightsV2RayReq;
      if(!req||!capture||capture.source!==req||capture.frame!==renderer.frame_count-1)throw Error("same-frame actual Mega request missing");
      const rawCapture=capture;capture=null;
      const before=await mapWords(rawCapture.buffer,false),after=await mapWords(req,true);
      const bits=new DataView(new ArrayBuffer(4));
      let selected=0,extended=0,wrongPdf=0,wrongIdentity=0,pending=0,peak=0;
      for(let i=0;i<before.length;i+=4){
        const flags=before[i+1];
        if(!(flags&MEGALIGHTS_V2_REQ_FLAGS.hasStoch)||before[i+3]===0)continue;
        selected++;bits.setUint32(0,before[i+3],true);const inv=bits.getFloat32(0,true);
        if(Math.abs(inv-n)>n*1e-5)wrongPdf++;
        if(before[i+2]>=n)wrongIdentity++;
        if(after[i+1]&MEGALIGHTS_V2_REQ_FLAGS.visibilityPending)pending++;
        const scale=after[i+1]&255;
        if(scale!==0)extended++;
        const decoded=megaLightsUnpackRadianceCpu(after[i+2],scale);
        peak=Math.max(peak,...decoded);
      }
      const pixels=await readLocal(products.deferredLocalDirect);
      let positive=0,invalid=0,maxHdr=0,sum=0;
      for(let i=0;i<pixels.length;i+=4){
        if(pixels[i+3]<0||!Array.from(pixels.slice(i,i+4)).every(Number.isFinite))invalid++;
        const l=pixels[i]*.2126+pixels[i+1]*.7152+pixels[i+2]*.0722;
        if(l>0){positive++;sum+=l;maxHdr=Math.max(maxHdr,l);}
      }
      const row={lightCount:n,selected,wrongPdf,wrongIdentity,pending,extended,peak,positive,invalid,maxHdr,mean:sum/Math.max(positive,1)};
      rows.push(row);
      check(selected>0&&wrongPdf===0&&wrongIdentity===0,"actual selected source probability/identity wrong "+n);
      check(extended>0&&peak>32768,"actual compensated source never exceeded old codec range "+n);
      check(pending===0&&invalid===0&&positive>0,"actual direct product unresolved "+n);
      check(maxHdr<65000,"final physical sample saturates fixture; cannot distinguish codec "+n);
      return pixels;
    }
    const a=await measure(64),b=await measure(17);
    let common=0,absSum=0,sumA=0,maxError=0;
    for(let i=0;i<a.length;i+=4){
      if(a[i]<=0||b[i]<=0)continue;
      common++;
      for(let k=0;k<3;k++){sumA+=Math.abs(a[i+k]);absSum+=Math.abs(a[i+k]-b[i+k]);maxError=Math.max(maxError,Math.abs(a[i+k]-b[i+k])/Math.max(a[i+k],1));}
    }
    check(common>100,"insufficient common physical receiver samples");
    check(absSum/Math.max(sumA,1e-8)<.015,"equal total source radiometry estimator differs >1.5%");
    check(maxError<.08,"actual worst common receiver exceeds 8% (fixed phase tail)");
    check(errors.length===0,"WebGPU errors "+errors.join("|"));
    const report={kind:"T-C1 actual production duplicate-source estimator",rows,common,relativeL1:absSum/Math.max(sumA,1e-8),maxError,failures,errors};
    console.log("TRANSPORT_DIRECT_ESTIMATOR "+JSON.stringify(report));
    if(failures.length)throw Error(JSON.stringify(report));return report;
  }finally{if(device&&originalEncoder)device.createCommandEncoder=originalEncoder;capture?.buffer.destroy();target?.destroy();renderer.destroy();}
}

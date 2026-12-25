/** Actual reflection HitLight native material evaluation of a camera-hidden directional emitter.
 * Validate production compact ray directions and actual material products before ShadeWorld. */
import assert from "node:assert/strict";
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {Geometry} from "../../.test-dist/geometry/Geometry.js";
import {BoxGeometry} from "../../.test-dist/geometry/BoxGeometry.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {TextureImage,Texture} from "../../.test-dist/texture/Texture.js";
import {HybridReflectionsRuntime} from "../../.test-dist/render/reflections/HybridReflectionsRuntime.js";
import {REFL_CHUNK64_ARGS_OFFSET} from "../../.test-dist/render/reflections/SssrAbi.js";
import {GI_SCENE_MATERIAL_BYTES,GI_SCENE_MATERIAL_STATUS} from "../../.test-dist/shaders/gi/gi_scene_material.js";
import {portalMaterial} from "./r030-directional-material-gpu.mjs";
import {evaluationImageKernels} from "./texture-fixture.mjs";
const W=128,H=96;
function decodeOct(w){
  const sn=x=>Math.max(-1,(x<<16>>16)/32767),x=sn(w&65535),y=sn(w>>>16),z=1-Math.abs(x)-Math.abs(y);
  const n=z<0?[(1-Math.abs(y))*(x>=0?1:-1),(1-Math.abs(x))*(y>=0?1:-1),z]:[x,y,z],l=Math.hypot(...n);return n.map(v=>v/l);
}
async function readCenter(device,target){
  const pitch=Math.ceil(W*4/256)*256,b=device.createBuffer({size:pitch*H,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  const e=device.createCommandEncoder();e.copyTextureToBuffer({texture:target},{buffer:b,bytesPerRow:pitch},[W,H]);device.queue.submit([e.finish()]);await device.queue.onSubmittedWorkDone();await b.mapAsync(GPUMapMode.READ);
  let a=[0,0,0],n=0;const u=new Uint8Array(b.getMappedRange());for(let y=H/2-8;y<H/2+8;y++)for(let x=W/2-8;x<W/2+8;x++){for(let k=0;k<3;k++)a[k]+=u[y*pitch+x*4+k]/255;n++}b.unmap();b.destroy();return a.map(v=>v/n);
}
export async function runR030DirectionalReflectionGpu(){
  const renderer=new Renderer({imageTextureKernels:await evaluationImageKernels(),enableVsm:true,
    autoExposure:false,fixedExposure:1,globalIllumination:{enabled:false},ambientOcclusion:{enabled:false}});
  const originalEncode=HybridReflectionsRuntime.prototype.encode;let originalCreate=null,device=null,target=null,capture=null;const errors=[];
  try{
    await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});
    device=renderer.device;device.addEventListener("uncapturederror",e=>errors.push(e.error.message));
    originalCreate=device.createBuffer;device.createBuffer=function(desc){return originalCreate.call(this,desc.label?.includes("chunked cwbvh geo/mat")?{...desc,usage:desc.usage|GPUBufferUsage.COPY_SRC}:desc)};
    renderer.resize(W,H);renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;renderer.setToneMapping("neutral");
    renderer.setGlobalIlluminationSettings({enabled:false});renderer.setScreenSpaceReflectionsSettings({enabled:true,reflectionResolution:"full-rate",maxRoughness:.45,temporalStability:0,strength:1});
    target=device.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
    const scene=new Scene();scene.physical_environment.setSource("authored");const black=new TextureImage();black.width=black.height=8;black.depth=1;black.data_type="float32";black.color_space=2;const b=new Float32Array(256);for(let i=0;i<64;i++)b[i*4+3]=1;black.source=b.buffer;scene.lights.environment=Texture.from(black);
    const mir=new StandardMaterial();mir.diffuse_color.set(1,1,1,1);mir.metallic_factor=1;mir.roughness_factor=.002;
    const mirror=Mesh.from(new BoxGeometry(11,9,.2),mir);mirror.position.set(0,0,-.1);mirror.castShadow=false;scene.add(mirror);
    const mat=portalMaterial(true);const panel=Mesh.from(new Geometry({sourceId:"r030-offscreen-directional-portal",indices:new Uint16Array([0,1,2,0,2,3]),attributes:[
      {semantic:"position",data:new Float32Array([-5.8,-4.5,0,5.8,-4.5,0,5.8,4.5,0,-5.8,4.5,0]),componentCount:3},
      {semantic:"normal",data:new Float32Array([0,0,1,0,0,1,0,0,1,0,0,1]),componentCount:3},
      {semantic:"uv0",data:new Float32Array([0,0,1,0,1,1,0,1]),componentCount:2}
    ]}),mat);panel.position.set(0,0,6);panel.castShadow=false;scene.add(panel);
    const camera=new PerspectiveCamera({aspect:W/H,fov:45,near:.1,far:100});camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:0});camera.update();
    const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});
    HybridReflectionsRuntime.prototype.encode=function(enc){
      const oldBegin=enc.beginComputePass.bind(enc),set=this.pending?.set;
      enc.beginComputePass=(desc)=>{
        if(capture&&set&&desc?.label==="Refl/ShadeWorld"&&!capture.copied){
          const sizes=[set.hlChunkCap*GI_SCENE_MATERIAL_BYTES,set.rawAndAux.size,set.rayAndMissBuf.size,16],offsets=[0,sizes[0],sizes[0]+sizes[1],sizes[0]+sizes[1]+sizes[2]];
          const read=device.createBuffer({size:offsets[3]+16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
          enc.copyBufferToBuffer(set.hlScratch,set.hlTexGeoBytes,read,offsets[0],sizes[0]);enc.copyBufferToBuffer(set.rawAndAux,0,read,offsets[1],sizes[1]);
          enc.copyBufferToBuffer(set.rayAndMissBuf,0,read,offsets[2],sizes[2]);enc.copyBufferToBuffer(set.args,REFL_CHUNK64_ARGS_OFFSET,read,offsets[3],16);
          Object.assign(capture,{copied:true,read,sizes,offsets,cap:set.hlChunkCap});
        }return oldBegin(desc);
      };try{return originalEncode.call(this,enc)}finally{enc.beginComputePass=oldBegin;}
    };
    await renderer.prepare(scene);const deadline=performance.now()+75000;let last=null,frames=0;
    while(performance.now()<deadline){
      const serial=renderer.frame_count;capture={copied:false,read:null};while(renderer.frame_count===serial){renderer.render(view);await new Promise(r=>setTimeout(r,4));assert.ok(performance.now()<deadline,"reflection frame timeout")}await device.queue.onSubmittedWorkDone();frames++;assert.equal(errors.length,0,errors.join(";"));
      if(!capture.copied)continue;
      const {read,offsets,sizes,cap}=capture;await read.mapAsync(GPUMapMode.READ);const data=read.getMappedRange(),u=new Uint32Array(data),f=new Float32Array(data);const n=Math.min(u[offsets[3]/4+3],cap);let matched=0,maxError=0,minR=100,maxR=0;const sample=[];
      for(let i=0;i<n;i++){const matAt=i*GI_SCENE_MATERIAL_BYTES/4;if(f[matAt+3]!==GI_SCENE_MATERIAL_STATUS.rayDependent)continue;
        const rayAt=offsets[2]/4+2*i,trace=u[rayAt];if((u[rayAt+1]&0x100)!==0 ||trace*8>=sizes[1])continue;
        const wo=decodeOct(u[offsets[1]/4+trace*2]).map(v=>-v),exp=[.5+.25*wo[0],.6+.2*wo[1],.9+.15*wo[2]],actual=Array.from(f.slice(matAt+4,matAt+7));const err=Math.max(...actual.map((v,k)=>Math.abs(v-exp[k])));
        maxError=Math.max(maxError,err);minR=Math.min(minR,actual[0]);maxR=Math.max(maxR,actual[0]);matched++;
        if(sample.length<8)sample.push({lane:i,trace,actualRayOutgoing:wo,actualEmission:actual,expected:exp,error:err});
      }
      read.unmap();read.destroy();capture.read=null;const final=await readCenter(device,target);
      last={frames,count:n,matched,maxError,rangeR:[minR,maxR],sample,final,giEnabled:renderer.globalIlluminationSettings.enabled};
      if(matched>=100&&maxError<.0002&&maxR-minR>.01&&final[2]>.12&&final[2]>final[0])return {ok:true,...last,gpuErrors:errors};
    }
    throw new Error("Actual reflection directional material controls not established: "+JSON.stringify(last));
  }finally{HybridReflectionsRuntime.prototype.encode=originalEncode;if(device&&originalCreate)device.createBuffer=originalCreate;if(capture?.read)capture.read.destroy();target?.destroy();renderer.destroy()}
}

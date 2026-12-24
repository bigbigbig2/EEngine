/** Actual renderer: off-screen MASK in a mirror, geometry and direct-light
 * continuation with GI OFF. Existing per-chunk HitLight work captured after
 * the real shadow pass, before the actual ShadeWorld consumer. */
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {Geometry} from "../../.test-dist/geometry/Geometry.js";
import {BoxGeometry} from "../../.test-dist/geometry/BoxGeometry.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {TransparencyMode,DrawSide} from "../../.test-dist/material/enums.js";
import {HybridReflectionsRuntime} from "../../.test-dist/render/reflections/HybridReflectionsRuntime.js";
import {REFL_CHUNK64_ARGS_OFFSET} from "../../.test-dist/render/reflections/SssrAbi.js";
import {authoredTexture,evaluationImageKernels,releaseFixtureTexture} from "./texture-fixture.mjs";
const W=128,H=96;
const check=(v,msg)=>{if(!v)throw new Error(msg);};
function plane(id,halfW,halfH) {
  return new Geometry({sourceId:id,indices:new Uint16Array([0,2,1,0,3,2]),attributes:[
    {semantic:"position",data:new Float32Array([-halfW,-halfH,0,halfW,-halfH,0,halfW,halfH,0,-halfW,halfH,0]),componentCount:3},
    {semantic:"normal",data:new Float32Array([0,0,-1,0,0,-1,0,0,-1,0,0,-1]),componentCount:3},
    {semantic:"uv0",data:new Float32Array([0,0,1,0,1,1,0,1]),componentCount:2}
  ]});
}
async function readRegion(device,texture) {
  const pitch=Math.ceil(W*4/256)*256;
  const buffer=device.createBuffer({size:pitch*H,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  const enc=device.createCommandEncoder();enc.copyTextureToBuffer({texture},{buffer,bytesPerRow:pitch,rowsPerImage:H},[W,H]);
  device.queue.submit([enc.finish()]);await buffer.mapAsync(GPUMapMode.READ);const bytes=new Uint8Array(buffer.getMappedRange());
  const roi=(cx)=>{let r=0,g=0,b=0,n=0;for(let y=40;y<56;y++)for(let x=cx-8;x<cx+8;x++){
    const i=y*pitch+x*4;r+=bytes[i]/255;g+=bytes[i+1]/255;b+=bytes[i+2]/255;n++;
  }return {r:r/n,g:g/n,b:b/n};};
  const res={left:roi(32),right:roi(96)};buffer.unmap();buffer.destroy();return res;
}
export async function runR214ReflectionAlphaGpu() {
  const renderer=new Renderer({imageTextureKernels:await evaluationImageKernels(),enableVsm:true,enablePhysicalEnvironment:true,
    autoExposure:false,fixedExposure:1,globalIllumination:{enabled:false},ambientOcclusion:{enabled:false}});
  const errors=[];let target=null,alphaTex=null,capture=null;
  const original=HybridReflectionsRuntime.prototype.encode;
  try {
    await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});
    const device=renderer.device;device.addEventListener("uncapturederror",e=>errors.push(e.error.message));
    renderer.resize(W,H);renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;
    renderer.setToneMapping("neutral");renderer.setGlobalIlluminationSettings({enabled:false});
    renderer.setScreenSpaceReflectionsSettings({enabled:true,reflectionResolution:"full-rate",maxRoughness:0.45,temporalStability:0.0,strength:1});
    target=device.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
    const scene=new Scene();scene.physical_environment.setSource("physical");
    scene.physical_environment.setSun([0.16,0.05,-0.985],[9,9,9]);scene.physical_environment.setSkyLuminanceScale(0.05);
    const mir=new StandardMaterial();mir.diffuse_color.set(1,1,1,1);mir.metallic_factor=1;mir.roughness_factor=0.002;
    const mirror=Mesh.from(new BoxGeometry(11,9,0.2),mir);mirror.position.set(0,0,-0.1);mirror.castShadow=false;scene.add(mirror);
    const mask=new StandardMaterial();mask.diffuse_color.set(0.6,0.04,0.04,1);mask.emissive_factor.set(2.0,0.01,0.01);mask.roughness_factor=0.8;
    alphaTex=await authoredTexture("base-color-srgb",(x,y,size)=>[255,255,255,x<size/2?255:0],32);
    mask.texture_albedo=alphaTex;mask.transparency_mode=TransparencyMode.AlphaTested;mask.alpha_cutoff=0.5;mask.draw_side=DrawSide.Double;
    const panel=Mesh.from(plane("r214-exact-mirror-mask",5.8,4.5),mask);panel.position.set(0,0,6);panel.castShadow=true;scene.add(panel);
    const back=new StandardMaterial();back.diffuse_color.set(0.03,0.7,0.03,1);back.emissive_factor.set(0.01,2.0,0.01);back.roughness_factor=0.8;
    const wall=Mesh.from(plane("r214-exact-mirror-wall",7,6),back);wall.position.set(0,0,7.5);wall.castShadow=true;scene.add(wall);
    const camera=new PerspectiveCamera({aspect:W/H,fov:45,near:0.1,far:100});camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:0});camera.update();
    const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});
    HybridReflectionsRuntime.prototype.encode=function(enc){
      const origBegin=enc.beginComputePass.bind(enc);const set=this.pending?.set;
      enc.beginComputePass=(desc)=>{
        if(capture&&set&&desc?.label==="Refl/ShadeWorld"&&!capture.copied){
          const size=set.hlChunkCap*192;
          capture.data=device.createBuffer({size:size+16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
          capture.cap=set.hlChunkCap;capture.copied=true;
          enc.copyBufferToBuffer(set.hitWorkBuf,0,capture.data,0,size);
          enc.copyBufferToBuffer(set.args,REFL_CHUNK64_ARGS_OFFSET,capture.data,size,16);
        }
        return origBegin(desc);
      };
      try{return original.call(this,enc);}finally{enc.beginComputePass=origBegin;}
    };
    await renderer.prepare(scene);
    let last=null;
    const deadline=performance.now()+70000;
    while(performance.now()<deadline){
      const serial=renderer.frame_count;capture={copied:false,data:null,cap:0};
      while(renderer.frame_count===serial){
        renderer.render(view);await new Promise(r=>setTimeout(r,4));
        check(performance.now()<deadline,"R2.14 reflection frame timeout");
      }
      await device.queue.onSubmittedWorkDone();
      check(errors.length===0,"WebGPU errors: "+errors.join(";"));
      if(!capture.copied)continue;
      await capture.data.mapAsync(GPUMapMode.READ);
      const words=new Uint32Array(capture.data.getMappedRange());const count=words[capture.cap*48+3];
      let geometryResolved=0,alphaDirect=0,pending=0,primaryHit=0;
      for(let i=0;i<Math.min(count,capture.cap);i++){
        const off=i*48,meta=words[off+3];
        if(words[off+14]===1)geometryResolved++;
        if(meta&128)alphaDirect++;
        if(meta&64)pending++;
        if(meta!==0||words[off]!==0)primaryHit++;
      }
      capture.data.unmap();capture.data.destroy();capture.data=null;
      const roi=await readRegion(device,target);
      const world=renderer.worldStates.get(scene)?.worldQuery;
      last={count,geometryResolved,alphaDirect,pending,primaryHit,roi,giEnabled:renderer.globalIlluminationSettings.enabled,
        alphaCasters:world?.activeInlineQuery?.hasAlphaTestedShadowCasters,hasOmm:world?.activeInlineQuery?.hasAlphaOmmShadowCasters};
      if(geometryResolved>100&&alphaDirect>0&&pending===0&&roi.left.r>roi.left.g*1.3&&roi.right.g>roi.right.r*1.3)
        return {ok:true,...last,gpuErrors:errors};
    }
    throw new Error("R2.14 reflection exact production controls not established: "+JSON.stringify(last));
  } finally {
    HybridReflectionsRuntime.prototype.encode=original;
    if(capture?.data)capture.data.destroy();
    target?.destroy();renderer.destroy();if(alphaTex)releaseFixtureTexture(alphaTex);
  }
}

/** Actual L2/L3 mirror continuation through two unbacked MASK layers. The
 * visible mirror looks at an angled off-screen mirror, which sees the panel
 * and far wall. Audit the real sparse journal before ShadeWorld reads HitLight. */
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {Geometry} from "../../.test-dist/geometry/Geometry.js";
import {BoxGeometry} from "../../.test-dist/geometry/BoxGeometry.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {TransparencyMode,DrawSide} from "../../.test-dist/material/enums.js";
import {HybridReflectionsRuntime} from "../../.test-dist/render/reflections/HybridReflectionsRuntime.js";
import {GiInlineShadowAlphaBatch} from "../../.test-dist/render/gi/GiInlineShadowAlphaBatch.js";
import {REFL_CHUNK64_ARGS_OFFSET} from "../../.test-dist/render/reflections/SssrAbi.js";
import {authoredTexture,evaluationImageKernels,releaseFixtureTexture} from "./texture-fixture.mjs";
const W=128,H=96;
function plane(id,u,halfW,halfH) {
  const nx=u[2],nz=-u[0],pts=[];
  for(const [x,y] of [[-1,-1],[1,-1],[1,1],[-1,1]])pts.push(x*halfW*u[0],y*halfH,x*halfW*u[2]);
  return new Geometry({sourceId:id,indices:new Uint16Array([0,2,1,0,3,2]),attributes:[
    {semantic:"position",data:new Float32Array(pts),componentCount:3},
    {semantic:"normal",data:new Float32Array([nx,0,nz,nx,0,nz,nx,0,nz,nx,0,nz]),componentCount:3},
    {semantic:"uv0",data:new Float32Array([0,0,1,0,1,1,0,1]),componentCount:2}
  ]});
}
function check(ok,msg){if(!ok)throw new Error(msg);}
export async function runR214SecondaryAlphaGpu(){
  const renderer=new Renderer({imageTextureKernels:await evaluationImageKernels(),enableVsm:true,enablePhysicalEnvironment:true,
    autoExposure:false,fixedExposure:1,globalIllumination:{enabled:false},ambientOcclusion:{enabled:false}});
  const errors=[];let target=null,tex=null,plan=null,capture=null;
  const original=HybridReflectionsRuntime.prototype.encode;
  const originalJournal=GiInlineShadowAlphaBatch.prototype.prepareReplayJournal;
  try{
    await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});
    const dev=renderer.device;dev.addEventListener("uncapturederror",e=>errors.push(e.error.message));
    renderer.resize(W,H);renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;
    renderer.setToneMapping("neutral");renderer.setGlobalIlluminationSettings({enabled:false});
    renderer.setScreenSpaceReflectionsSettings({enabled:true,reflectionResolution:"full-rate",maxRoughness:0.45,temporalStability:0.0,strength:1});
    target=dev.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
    const scene=new Scene();scene.physical_environment.setSource("physical");scene.physical_environment.setSun([-0.8,0.6,0],[9,9,9]);
    scene.physical_environment.setSkyLuminanceScale(0.1);
    const mir=new StandardMaterial();mir.diffuse_color.set(1,1,1,1);mir.metallic_factor=1;mir.roughness_factor=0.002;mir.draw_side=DrawSide.Double;
    const first=Mesh.from(new BoxGeometry(11,9,0.2),mir);first.position.set(0,0,-0.1);first.castShadow=false;scene.add(first);
    const second=Mesh.from(plane("r214-secondary-angled",[Math.SQRT1_2,0,Math.SQRT1_2],6,5),mir);
    second.position.set(0,0,6);second.castShadow=false;scene.add(second);
    const mask=new StandardMaterial();mask.diffuse_color.set(0.6,0.04,0.04,1);mask.emissive_factor.set(2,0.01,0.01);mask.roughness_factor=0.8;
    tex=await authoredTexture("base-color-srgb",(x,y,n)=>[255,255,255,x<n/2?255:0],32);
    mask.texture_albedo=tex;mask.transparency_mode=TransparencyMode.AlphaTested;mask.alpha_cutoff=0.5;mask.draw_side=DrawSide.Double;
    for(const [i,x] of [5.4,6.0].entries()){
      const panel=Mesh.from(plane("r214-secondary-mask-"+i,[0,0,-1],9,6),mask);panel.position.set(x,0,6);panel.castShadow=true;scene.add(panel);
    }
    const back=new StandardMaterial();back.diffuse_color.set(0.03,0.7,0.03,1);back.emissive_factor.set(0.01,2,0.01);back.roughness_factor=0.8;back.draw_side=DrawSide.Double;
    const wall=Mesh.from(plane("r214-secondary-wall",[0,0,-1],10,7),back);wall.position.set(8,0,6);wall.castShadow=true;scene.add(wall);
    const camera=new PerspectiveCamera({aspect:W/H,fov:45,near:0.1,far:100});camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:0});camera.update();
    const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});
    GiInlineShadowAlphaBatch.prototype.prepareReplayJournal=function(cmd,steps){
      const b=originalJournal.call(this,cmd,steps);if(steps===6)plan={batch:this,journal:b,steps};return b;
    };
    HybridReflectionsRuntime.prototype.encode=function(enc){
      plan=null;
      const origBegin=enc.beginComputePass.bind(enc),set=this.pending?.set;
      enc.beginComputePass=desc=>{
        if(capture&&set&&plan&&desc?.label==="Refl/ShadeWorld"&&!capture.buffer){
          const bytes=plan.batch.capacity*7*16,workBytes=set.hlChunkCap*192;
          const buffer=dev.createBuffer({size:bytes+48+workBytes+16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
          enc.copyBufferToBuffer(plan.journal,0,buffer,0,bytes);enc.copyBufferToBuffer(plan.batch.args,0,buffer,bytes,48);
          enc.copyBufferToBuffer(set.hitWorkBuf,0,buffer,bytes+48,workBytes);
          enc.copyBufferToBuffer(set.args,REFL_CHUNK64_ARGS_OFFSET,buffer,bytes+48+workBytes,16);
          Object.assign(capture,{buffer,bytes,workBytes,capacity:plan.batch.capacity,workCap:set.hlChunkCap});
        }
        return origBegin(desc);
      };
      try{return original.call(this,enc);}finally{enc.beginComputePass=origBegin;}
    };
    await renderer.prepare(scene);
    let last=null,frames=0;const deadline=performance.now()+90000;
    while(performance.now()<deadline){
      const serial=renderer.frame_count;capture={buffer:null};
      while(renderer.frame_count===serial){renderer.render(view);await new Promise(r=>setTimeout(r,4));check(performance.now()<deadline,"Secondary alpha frame timeout");}
      await dev.queue.onSubmittedWorkDone();frames++;check(errors.length===0,"GPU errors "+errors.join(";"));
      if(!capture.buffer)continue;
      const c=capture;await c.buffer.mapAsync(GPUMapMode.READ);
      const u=new Uint32Array(c.buffer.getMappedRange()),base=c.bytes/4,requested=u[base+8],overflow=u[base+9],count=requested-overflow,remainingHigh=u[base+3],remaining=u[base+10];
      let phases=0,hit=0,miss=0,unresolved=0,unfinished=0,multiPhase=0,mirrorHits=0,pending=0;
      for(let j=0;j<Math.min(count,c.capacity);j++){
        const k=j*28,mask=u[k+1];if(u[k+3]!==0)unfinished++;let n=0;
        for(let s=0;s<6;s++)if(mask&(1<<s)){
          n++;const ord=u[k+4+s*4+1];if(ord===0xffffffff)miss++;else if(ord===0xfffffffe)unresolved++;else hit++;
        }
        phases+=n;if(n>1)multiPhase++;
      }
      const wb=(c.bytes+48)/4,workCount=u[wb+c.workBytes/4+3];
      for(let j=0;j<Math.min(workCount,c.workCap);j++){
        const meta=u[wb+j*48+3];if((meta&3)>0)mirrorHits++;if(meta&64)pending++;
      }
      c.buffer.unmap();c.buffer.destroy();capture.buffer=null;
      last={frames,count,requested,overflow,remaining,remainingHigh,phases,hit,miss,unresolved,unfinished,multiPhase,mirrorHits,pending,workCount};
      if(count>100&&hit>0&&mirrorHits>100&&count===requested&&overflow===0&&remaining===0&&remainingHigh===0&&unresolved===0&&unfinished===0&&pending===0&&phases>=count)
        return {ok:true,...last,maskLayers:2,gpuErrors:errors};
    }
    throw new Error("Actual secondary MASK replay incomplete "+JSON.stringify(last));
  }finally{
    HybridReflectionsRuntime.prototype.encode=original;GiInlineShadowAlphaBatch.prototype.prepareReplayJournal=originalJournal;
    capture?.buffer?.destroy();target?.destroy();renderer.destroy();if(tex)releaseFixtureTexture(tex);
  }
}

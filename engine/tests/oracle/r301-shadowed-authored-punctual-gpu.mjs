/** Actual production no-VSM-atlas configuration, global shadow visibility unchanged.
 * One finite Smooth point, ordinary diffuse receiver; off-camera-axis blocker
 * covers the complete source solid angle, then moves back out of support. */
import {Renderer} from '../../.test-dist/render/pipeline/RendererCore.js';
import {Scene} from '../../.test-dist/scene/Scene.js';
import {PerspectiveCamera} from '../../.test-dist/camera/PerspectiveCamera.js';
import {Mesh} from '../../.test-dist/scene/Mesh.js';
import {BoxGeometry} from '../../.test-dist/geometry/BoxGeometry.js';
import {StandardMaterial} from '../../.test-dist/material/StandardMaterial.js';
import {PointLight} from '../../.test-dist/light/PointLight.js';
import {LIGHT_FLAG_SOURCE_SHADOW} from '../../.test-dist/gpu/LightDatabase.js';
import {setInternalLightRadiometry} from '../../.test-dist/light/InternalLightRadiometry.js';
import {OpaqueDeferredLightingPass} from '../../.test-dist/render/lighting/OpaqueDeferredLightingPass.js';
import {decodeFloat16} from '../../.test-dist/core/Float16.js';
import {evaluationImageKernels} from './texture-fixture.mjs';
export async function runR301ShadowedAuthoredPunctualGpuOracle(){
 const W=96,H=64,scene=new Scene(),errors=[],rows=[],deferrals={};let device,target,origCreateTexture,capture=null,reset=false;
 // Deliberately exercise the real supported no-VSM-atlas device configuration,
 // NOT shadowVisibilityEnabled=false, NOT altered light shadow IDs/selection.
 const renderer=new Renderer({enablePhysicalEnvironment:true,enableVsm:false,autoExposure:false,fixedExposure:1,globalIllumination:{enabled:false},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false},imageTextureKernels:await evaluationImageKernels()});
 const o=OpaqueDeferredLightingPass.prototype,oe=o.encode;
 const releaseCapture=()=>{capture?.local?.destroy();capture?.depth?.destroy();capture=null;};
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext('webgpu')});device=renderer.device;origCreateTexture=device.createTexture;device.createTexture=function(d){return origCreateTexture.call(this,d.label==='NativeSurface/deferred local direct FP16'?{...d,usage:d.usage|GPUTextureUsage.COPY_SRC}:d);};device.addEventListener('uncapturederror',e=>errors.push(e.error.message));renderer.resize(W,H);renderer.fsr3_enabled=false;renderer.bloom_enabled=false;renderer.temporal_jitter_enabled=false;
  target=device.createTexture({size:[W,H],format:'rgba8unorm',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
  scene.physical_environment.setSource('physical');scene.physical_environment.setSolarEnabled(false);scene.physical_environment.setSkyLuminanceScale(0);scene.physical_environment.weather.configure({enabled:false});
  const material=new StandardMaterial();material.diffuse_color.set(.8,.8,.8,1);material.roughness_factor=1;material.specular_factor=0;
  const receiver=Mesh.from(new BoxGeometry(1.1,1.1,.1),material);scene.add(receiver);
  const blockMaterial=new StandardMaterial();blockMaterial.diffuse_color.set(0,0,0,1);blockMaterial.is_unlit=true;
  const blocker=Mesh.from(new BoxGeometry(.5,.65,.14),blockMaterial);blocker.castShadow=true;blocker.position.set(3,0,.6);scene.add(blocker);
  const light=new PointLight();light.name='R301-cast-shadow-authored-smooth-no-slot';light.position.set(.9,0,1.2);light.radius=.06;light.distance=4;light.intensity=40;light.casts_shadow=true;setInternalLightRadiometry(light,{kind:'quadratic-smooth',smooth:1});scene.add(light);
  const camera=new PerspectiveCamera({aspect:W/H,fov:55,near:.05,far:8});camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:0});camera.update();const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});
  const next=async()=>{const old=renderer.frame_count,deadline=performance.now()+90000;while(renderer.frame_count===old&&performance.now()<deadline){renderer.render(view);const why=renderer._lastFrameDeferral??'none';deferrals[why]=(deferrals[why]??0)+1;await new Promise(r=>setTimeout(r,8));if(errors.length)return false;}if(renderer.frame_count===old)return false;await device.queue.onSubmittedWorkDone();return !errors.length;};
  let armed=false,lastRoute=null;
  o.encode=function(encoder,frame){if(reset){this.megaV2HistoryValid=false;reset=false;}const result=oe.call(this,encoder,frame);if(!armed)return result;
   lastRoute={authored:frame.hasAuthoredSourceRadiometry,shadowRequired:frame.authoredSourceShadowsRequired,independent:frame.hasIndependentSourceClosures,world:result?.opticalLocalWorld,local:Boolean(result?.opticalLocal),frame:frame.frameIndex};
   if(result?.opticalLocal&&result?.opticalLocalWorld){releaseCapture();const local=device.createBuffer({size:4*256,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ}),depthRow=Math.ceil(frame.depth.width*4/256)*256,depth=device.createBuffer({size:depthRow*frame.depth.height,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
    // 4x4 actual HDR local product. Full depth subresource to comply with
    // depth32float copy rules; center receiver depth must remain bit-identical.
    const x=Math.floor(result.opticalLocal.width/2)-2,y=Math.floor(result.opticalLocal.height/2)-2;
    encoder.copyTextureToBuffer({texture:result.opticalLocal,origin:[x,y]}, {buffer:local,bytesPerRow:256},[4,4]);
    encoder.copyTextureToBuffer({texture:frame.depth,aspect:'depth-only'}, {buffer:depth,bytesPerRow:depthRow},[frame.depth.width,frame.depth.height]);capture={local,depth,depthRow,x,y,route:lastRoute};
   }return result;};
  await renderer.prepare(scene);
  for(const [name,x] of [['clear-before',3],['all-source-rays-blocked',.43],['clear-after',3]]){
   releaseCapture();blocker.position.set(x,0,.6);blocker.updateMatrices();scene.updateMatrices();armed=true;reset=true;let settled=0,attempts=0;
   // Require actual local+world product readiness before accumulating four
   // production half-resolution phases. No repeated arbitrary random looking.
   for(;attempts<16&&settled<4;attempts++){releaseCapture();if(!await next())break;if(capture)settled++;else settled=0;}
   if(settled<4||!capture)return{passed:false,reason:'actual world-qualified local product not ready',name,settled,attempts,lastRoute,rows,errors,deferrals};
   const db=renderer._environments.get(scene)?.lights,stats=renderer.localVsmStats;if(db?.activeLocalLightIds.length!==1)return{passed:false,reason:'not the single requested actual source',rows,errors,deferrals};
   const tuple=db.activeLocalLightIds[0],record=db.pointLights.get(tuple&0xffffff);
   await capture.local.mapAsync(GPUMapMode.READ);const local16=new Uint16Array(capture.local.getMappedRange()),pixels=Array.from({length:16},(_,i)=>Array.from(local16.slice(Math.floor(i/4)*128+(i%4)*4,Math.floor(i/4)*128+(i%4+1)*4),decodeFloat16));capture.local.unmap();
   await capture.depth.mapAsync(GPUMapMode.READ);const ud=new Uint32Array(capture.depth.getMappedRange()),receiverDepthBits=Array.from({length:16},(_,i)=>ud[(capture.y+Math.floor(i/4))*capture.depthRow/4+capture.x+(i%4)]);capture.depth.unmap();
   rows.push({name,source:{tuple,record:JSON.parse(JSON.stringify(record)),slot:light._gpu_shadowmap_id,authored:db.hasAuthoredSourceRadiometry,shadowed:db.hasShadowedAuthoredRadiometry,revision:db.publicationRevision,sourceFlags:record.flags},route:capture.route,vsm:{active:stats.active,lightCount:stats.lightCount,faceCount:stats.faceCount,allocatedBytes:stats.allocatedBytes},globalShadows:renderer.shadowVisibilityEnabled,receiverDepthBits,pixels,settled,attempts});releaseCapture();
  }
  const lum=p=>p[0]+p[1]+p[2],energy=rows.map(r=>r.pixels.map(lum));const depthEqual=rows[0].receiverDepthBits.every(x=>x!==0)&&rows.every(r=>r.receiverDepthBits.every((x,i)=>x===rows[0].receiverDepthBits[i]));
  const routes=rows.every(r=>r.globalShadows===true&&r.route.authored===true&&r.route.shadowRequired===true&&r.route.independent!==true&&r.route.local&&r.route.world&&r.source.authored&&r.source.shadowed&&(r.source.sourceFlags&LIGHT_FLAG_SOURCE_SHADOW)!==0&&(r.source.tuple>>>24)===0&&r.source.record.quadratic_smooth===1&&Math.abs(r.source.record.radius-.06)<1e-6&&r.source.record.distance===4&&!r.vsm.active&&r.vsm.lightCount===0&&r.vsm.faceCount===0&&(r.source.record.shadow_id>>>0)>=0x7fffffff);
  return{passed:routes&&depthEqual&&energy[0].every(v=>v>1e-4)&&energy[1].every(v=>Math.abs(v)<1e-5)&&energy[2].every(v=>v>1e-4)&&errors.length===0,routes,depthEqual,energy,rows,errors,deferrals,scope:'actual single source, ordinary deferred local, real no-VSM-slot mode, true global shadows and Core8 world trace, geometry blocks all finite emitter directions without covering receiver ROI'};
 }finally{o.encode=oe;releaseCapture();if(device&&origCreateTexture)device.createTexture=origCreateTexture;target?.destroy();renderer.destroy();}
}

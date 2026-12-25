/** Same real authored Smooth Rect -> ordinary opaque, native OIT and fog.
 * Control independent scene light edits outside the three actual consumers.
 * No replacement shader, center sample, or random rare-event wait. */
import {Renderer} from '../../.test-dist/render/pipeline/RendererCore.js';
import {Scene} from '../../.test-dist/scene/Scene.js';
import {PerspectiveCamera} from '../../.test-dist/camera/PerspectiveCamera.js';
import {Mesh} from '../../.test-dist/scene/Mesh.js';
import {BoxGeometry} from '../../.test-dist/geometry/BoxGeometry.js';
import {StandardMaterial} from '../../.test-dist/material/StandardMaterial.js';
import {RectAreaLight} from '../../.test-dist/light/RectAreaLight.js';
import {setInternalLightRadiometry} from '../../.test-dist/light/InternalLightRadiometry.js';
import {OpaqueDeferredLightingPass} from '../../.test-dist/render/lighting/OpaqueDeferredLightingPass.js';
import {NativeTransparency} from '../../.test-dist/render/surface/NativeTransparency.js';
import {decodeFloat16} from '../../.test-dist/core/Float16.js';
import {evaluationImageKernels} from './texture-fixture.mjs';
export async function runR301CrossConsumerSourceGpuOracle(){
 const W=96,H=64,scene=new Scene(),errors=[],rows=[],deferrals={};let target,device,origCreateTexture;
 const renderer=new Renderer({enablePhysicalEnvironment:true,enableVsm:true,autoExposure:false,fixedExposure:1,ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false},globalIllumination:{enabled:false},imageTextureKernels:await evaluationImageKernels()});
 const o=OpaqueDeferredLightingPass.prototype,t=NativeTransparency.prototype,oe=o.encode,te=t.encode;
 let capture=null,reset=false;
 const read=async buffer=>{await buffer.mapAsync(GPUMapMode.READ);const f=Array.from(new Uint16Array(buffer.getMappedRange(),0,4),decodeFloat16);buffer.unmap();buffer.destroy();return f;};
 const copy=(encoder,texture,label)=>{const b=device.createBuffer({label,size:256,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});encoder.copyTextureToBuffer({texture,origin:[Math.floor(texture.width/2),Math.floor(texture.height/2)]},{buffer:b,bytesPerRow:256},[1,1]);return b;};
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext('webgpu')});device=renderer.device;origCreateTexture=device.createTexture;device.createTexture=function(d){return origCreateTexture.call(this,d.label==='NativeSurface/deferred local direct FP16'?{...d,usage:d.usage|GPUTextureUsage.COPY_SRC}:d);};device.addEventListener('uncapturederror',e=>errors.push(e.error.message));renderer.resize(W,H);renderer.fsr3_enabled=false;renderer.bloom_enabled=false;renderer.temporal_jitter_enabled=false;
  target=device.createTexture({size:[W,H],format:'rgba8unorm',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_SRC});
  scene.physical_environment.setSource('physical');scene.physical_environment.setSolarEnabled(false);scene.physical_environment.setSkyLuminanceScale(0);scene.physical_environment.weather.configure({enabled:false});
  scene.volumetrics.configureHeight({enabled:false,froxelEnabled:true,froxelQuality:'performance',froxelNear:.25,froxelMaxDistance:6,scattering:[0,0,0],extinction:[0,0,0],solarLighting:false,localLighting:true,skyContribution:0,temporalBlend:0,spatialFilter:false,noiseStrength:0,shadows:false});
  scene.volumetrics.add({particle_spec:{scattering:[.25,.25,.25],extinction:[.3,.3,.3],radius:0,g:0},transform:{matrix:new Float32Array([1,0,0,0,0,1,0,0,0,0,.3,0,0,0,-.4,1])},fade_distance:.05,density:1});
  const mat=new StandardMaterial();mat.diffuse_color.set(.8,.8,.8,1);mat.roughness_factor=1;mat.specular_factor=0;const box=Mesh.from(new BoxGeometry(.8,.8,.1),mat);box.position.set(0,0,-.16);scene.add(box);
  const oit=new StandardMaterial();oit.diffuse_color.set(.8,.8,.8,.5);oit.roughness_factor=1;oit.specular_factor=0;oit.transparency_mode=2;oit.transparency_order='oit';oit.draw_side=1;const glass=Mesh.from(new BoxGeometry(.6,.6,.1),oit);scene.add(glass);
  const light=new RectAreaLight();light.name='R301-same-source-unshadowed-smooth-rect';light.position.set(0,0,1.3);light.quaternion.set(0,1,0,0);light.width=.12;light.height=.12;light.distance=5;light.casts_shadow=false;light.twoSided=false;light.areaRole='direct';light.radiance=120;setInternalLightRadiometry(light,{kind:'quadratic-smooth',smooth:1});scene.add(light);
  const camera=new PerspectiveCamera({aspect:W/H,near:.05,far:8});camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:0});camera.update();const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});
  const oneFrame=async()=>{const old=renderer.frame_count,deadline=performance.now()+90000;while(renderer.frame_count===old&&performance.now()<deadline){renderer.render(view);const d=renderer._lastFrameDeferral??'none';deferrals[d]=(deferrals[d]??0)+1;await new Promise(r=>setTimeout(r,8));if(errors.length)return false;}if(renderer.frame_count===old)return false;await device.queue.onSubmittedWorkDone();return !errors.length;};
  o.encode=function(encoder,frame){if(reset){this.megaV2HistoryValid=false;reset=false;}const result=oe.call(this,encoder,frame);if(capture&&result?.opticalLocal){capture.deferred?.destroy();capture.deferred=copy(encoder,result.opticalLocal,'R301 actual ordinary opaque local');capture.flags={authored:frame.hasAuthoredSourceRadiometry,independent:frame.hasIndependentSourceClosures,world:result.opticalLocalWorld};}return result;};
  t.encode=function(command,frame){te.call(this,command,frame);if(capture){capture.oit?.destroy();capture.oit=copy(command.gpu_encoder,frame.nearColor,'R301 actual OIT');}};
  await renderer.prepare(scene);
  const cases=[['direct',()=>{}],['role-ambientFill',()=>light.areaRole='ambientFill'],['finite-range-out',()=>light.distance=.1],['single-back',()=>{light.distance=5;light.quaternion.set(0,0,0,1);}],['two-sided-back',()=>{light.twoSided=true;light.radiance=120;}]];
  for(const [name,edit] of cases){edit();scene.updateMatrices();capture={};reset=true;for(let i=0;i<4;i++){if(!await oneFrame())return {passed:false,reason:'actual frame not ready',name,rows,deferrals,errors};}
   const owner=[...renderer.viewStates.values()].find(x=>x.fog?.volumeSet),db=renderer._environments.get(scene)?.lights;
   if(!capture.deferred||!capture.oit||!owner||!db)return{passed:false,reason:'missing actual requested consumer',name,rows,flags:capture.flags,deferrals,errors};
   const texture=owner.fog.volumeSet.integrated,d=texture.depthOrArrayLayers,b=device.createBuffer({size:d*256,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});const enc=device.createCommandEncoder();enc.copyTextureToBuffer({texture,origin:[Math.floor(texture.width/2),Math.floor(texture.height/2),0]},{buffer:b,bytesPerRow:256,rowsPerImage:1},[1,1,d]);device.queue.submit([enc.finish()]);await b.mapAsync(GPUMapMode.READ);const view16=new Uint16Array(b.getMappedRange());const fog=Array.from({length:d},(_,i)=>Array.from(view16.slice(i*128,i*128+4),decodeFloat16));b.unmap();b.destroy();
   const tuple=db.activeLocalLightIds[0],record=db.rectAreaLights.get(tuple&0xffffff);rows.push({name,flags:capture.flags,source:{tuple,revision:db.publicationRevision,authored:db.hasAuthoredSourceRadiometry,shadowed:db.hasShadowedAuthoredRadiometry,record},opaque:await read(capture.deferred),oit:await read(capture.oit),fog});capture=null;
  }
  const lum=v=>v[0]+v[1]+v[2],energy=r=>[lum(r.opaque),lum(r.oit),Math.max(...r.fog.map(lum))],v=rows.map(energy),eps=1e-5;
  const rolesEqual=JSON.stringify(rows[0].source.record)===JSON.stringify(rows[1].source.record)&&rows[0].source.tuple===rows[1].source.tuple;
  const flags=rows.every(r=>r.flags.authored===true&&r.flags.independent!==true&&r.source.authored===true&&!r.source.shadowed);
  return{passed:flags&&rolesEqual&&v[0].every(x=>x>eps)&&v[1].every(x=>x>eps)&&v[2].every(x=>Math.abs(x)<eps)&&v[3].every(x=>Math.abs(x)<eps)&&v[4].every(x=>x>eps)&&errors.length===0,energies:v,rolesEqual,flags,rows,deferrals,errors,scope:'actual ordinary opaque sampled source, OIT and FogView integrated RGB; source record role invariance, true finite range and sidedness controls; no claim on shadowed OIT or R6 full media integration'};
 }finally{o.encode=oe;t.encode=te;capture?.deferred?.destroy();capture?.oit?.destroy();if(device&&origCreateTexture)device.createTexture=origCreateTexture;target?.destroy();renderer.destroy();}
}

/** Actual main-frame pure authored Glass; source-geometry support and the
 * complete physical typed light directory are audited in one small scene.
 * No shader replacement, no fixed random rare-event frames. */
import assert from 'node:assert/strict';
import {Renderer} from '../../.test-dist/render/pipeline/RendererCore.js';
import {Scene} from '../../.test-dist/scene/Scene.js';
import {Mesh} from '../../.test-dist/scene/Mesh.js';
import {BoxGeometry} from '../../.test-dist/geometry/BoxGeometry.js';
import {PerspectiveCamera} from '../../.test-dist/camera/PerspectiveCamera.js';
import {StandardMaterial} from '../../.test-dist/material/StandardMaterial.js';
import {DrawSide} from '../../.test-dist/material/enums.js';
import {PointLight} from '../../.test-dist/light/PointLight.js';
import {RectAreaLight} from '../../.test-dist/light/RectAreaLight.js';
import {DirectionalLight} from '../../.test-dist/light/DirectionalLight.js';
import {configureAuthoredDeltaGlass} from '../../.test-dist/material/InternalAuthoredHeightMaterial.js';
import {SolidGlassRefractionPass} from '../../.test-dist/render/lighting/SolidGlassRefractionPass.js';
import {GLASS_SOURCE_FOOTER_MAGIC,GLASS_SOURCE_RECORD_VEC4S} from '../../.test-dist/render/lighting/GlassSourcePublication.js';
import {TextureImage,Texture} from '../../.test-dist/texture/Texture.js';
import {decodeFloat16} from '../../.test-dist/core/Float16.js';
import {evaluationImageKernels} from './texture-fixture.mjs';
const W=64,H=48,PITCH=256*Math.ceil(W*8/256),STRIDE=GLASS_SOURCE_RECORD_VEC4S*4;
const lum=v=>.2126*v[0]+.7152*v[1]+.0722*v[2];
export async function runR301GlassCompleteSourceGpuOracle(){
 const renderer=new Renderer({imageTextureKernels:await evaluationImageKernels(),enableVsm:true,enablePhysicalEnvironment:true,autoExposure:false,fixedExposure:1,globalIllumination:{enabled:false},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false}});
 const originalEncode=SolidGlassRefractionPass.prototype.encode;let device,target,originalTexture,capture=null,want=false;const errors=[],cases=[],failures=[];let reference=null,ratios=[];
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext('webgpu')});device=renderer.device;device.addEventListener('uncapturederror',e=>errors.push(e.error.message));
  originalTexture=device.createTexture;device.createTexture=function(d){return originalTexture.call(this,{...d,usage:d.usage|GPUTextureUsage.COPY_SRC});};
  SolidGlassRefractionPass.prototype.encode=function(input){const ok=originalEncode.call(this,input);if(!ok||!want||capture||!this.glassSourceDirectory||!this.traceRecordsBuf)return ok;
   const sourceBytes=this.glassSourceDirectory.words.byteLength,raw=device.createBuffer({size:sourceBytes,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST}),hdr=device.createBuffer({size:PITCH*H,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST}),pre=device.createBuffer({size:PITCH*H,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
   const enc=input.command.gpu_encoder;enc.copyBufferToBuffer(this.traceRecordsBuf,this.traceRecordsBuf.size-sourceBytes,raw,0,sourceBytes);enc.copyTextureToBuffer({texture:input.outputHdr},{buffer:hdr,bytesPerRow:PITCH},[W,H]);enc.copyTextureToBuffer({texture:input.preFogOpaqueHdr??input.opaqueHdr},{buffer:pre,bytesPerRow:PITCH},[W,H]);
   capture={raw,hdr,pre,sourceBytes,bufferBytes:this.traceRecordsBuf.size,ownerRevision:input.lightCollection?.publicationRevision,telemetry:this.lastAlphaContinuationTelemetry};return ok;
  };
  renderer.resize(W,H);renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;
  target=device.createTexture({size:[W,H],format:'rgba8unorm',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
  const scene=new Scene();scene.physical_environment.setSource('authored');scene.physical_environment.setSolarEnabled(false);scene.physical_environment.setSkyLuminanceScale(0);
  const black=new TextureImage();black.width=black.height=4;black.depth=1;black.data_type='float32';black.color_space=2;const pixels=new Float32Array(16*4);for(let i=0;i<16;i++)pixels[4*i+3]=1;black.source=pixels.buffer;scene.lights.environment=Texture.from(black);
  const glassMat=new StandardMaterial();glassMat.diffuse_color.set(1,1,1,1);glassMat.transmission_factor=1;glassMat.roughness_factor=0;glassMat.ior_factor=1.5;glassMat.draw_side=DrawSide.Double;glassMat.thickness_factor=0;glassMat.attenuation_color.set(1,1,1,1);glassMat.attenuation_distance=100;configureAuthoredDeltaGlass(glassMat);
  const glass=Mesh.from(new BoxGeometry(1.8,1.8,.1),glassMat);scene.add(glass);
  const matte=new StandardMaterial();matte.diffuse_color.set(0,0,0,1);matte.roughness_factor=1;matte.specular_factor=0;matte.draw_side=DrawSide.Double;
  const witness=Mesh.from(new BoxGeometry(.18,.18,.18),matte);witness.position.set(1.2,0,0);scene.add(witness);
  const blocker=Mesh.from(new BoxGeometry(.8,.8,.08),matte);blocker.position.set(8,0,-1);scene.add(blocker);
  const point=(pos,radius,intensity)=>{const l=new PointLight();l.position.set(...pos);l.radius=radius;l.distance=0;l.intensity=intensity;l.casts_shadow=true;l.updateMatrices();scene.add(l);return l;};
  for(let i=0;i<3;i++)point([20+i*3,0,1],.15,10);
  const rare=point([0,0,-2],.2,0),remote=point([0,0,-50],3,0),zero=point([.04,0,-2],0,0);
  const rect=new RectAreaLight();rect.position.set(0,0,-2);rect.width=rect.height=.5;rect.distance=0;rect.radiance=0;rect.casts_shadow=true;rect.updateMatrices();scene.add(rect);
  const dir=new DirectionalLight();dir.radius=.05;dir.casts_shadow=false;dir.intensity=0;dir.updateMatrices();scene.add(dir);
  const camera=new PerspectiveCamera({aspect:W/H,fov:55,near:.05,far:120});camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:0});camera.update();
  const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});await renderer.prepare(scene);
  const roi=data=>{const d=new DataView(data),sum=[0,0,0];let n=0;for(let y=H/2-1;y<=H/2;y++)for(let x=W/2-1;x<=W/2;x++){const b=y*PITCH+x*8;for(let k=0;k<3;k++)sum[k]+=decodeFloat16(d.getUint16(b+2*k,true));n++;}return sum.map(x=>x/n);};
  const one=async(label)=>{
   capture=null;want=true;const end=performance.now()+60000;let submitted=0;
   while(!capture&&performance.now()<end){const old=renderer.frame_count;while(renderer.frame_count===old&&performance.now()<end){renderer.render(view);await new Promise(r=>setTimeout(r,4));}if(renderer.frame_count>old)submitted++;await device.queue.onSubmittedWorkDone();if(errors.length)throw new Error(errors.join(';'));}
   want=false;assert.ok(capture,label+': did not encode actual Glass source frame');const {raw,hdr,pre,sourceBytes,bufferBytes,ownerRevision,telemetry}=capture;
   try{await Promise.all([raw,hdr,pre].map(b=>b.mapAsync(GPUMapMode.READ)));const rawData=raw.getMappedRange().slice(0),u=new Uint32Array(rawData),f=new Float32Array(rawData),footer=[...u.slice(-4)];assert.equal(footer[3],GLASS_SOURCE_FOOTER_MAGIC);assert.equal(footer[1]*16,bufferBytes-sourceBytes);const traceLimit=footer[2]&0x7fffffff;assert.ok((footer[2]&0x80000000)!==0,"actual authored delta direction sidecar absent");assert.ok(traceLimit+traceLimit/5<=footer[1],"source suffix overlaps exact ray direction sidecar");assert.ok(ownerRevision!==undefined,label+': actual shared typed light owner absent');
    const sources=Array.from({length:footer[0]},(_,i)=>{const b=i*STRIDE;return {id:u[b+19],type:f[b+7],position:[...f.slice(b,b+3)],range:f[b+3],color:[...f.slice(b+4,b+7)],radius:f[b+15],flags:u[b+23]};});
    const postRgb=roi(hdr.getMappedRange()),preRgb=roi(pre.getMappedRange());return {label,sources,footer,ownerRevision,telemetry,postRgb,preRgb,luma:lum(postRgb),submitted};
   }finally{for(const b of [raw,hdr,pre]){b.unmap();b.destroy();}capture=null;}
  };
  const record=async label=>{const result=await one(label);cases.push(result);return result;};
  const baseline=await record('three analytic distractors, no real ray support');
  rare.intensity=1e-5;const rareHit=await record('fourth active weak point, actual direct ray support');
  blocker.position.set(0,0,-1);blocker.updateMatrices();const blocked=await record('same weak source with true world blocker');
  rare.casts_shadow=false;const explicitlyUnshadowed=await record('explicit no-shadow weak source through blocker');
  rare.intensity=0;blocker.position.set(8,0,-1);blocker.updateMatrices();remote.intensity=10;const far=await record('fifth source beyond camera 48m, actual direct ray support');
  remote.intensity=0;zero.intensity=1;const truePoint=await record('true zero-radius no invented finite disk');
  zero.intensity=0;rect.radiance=1;const rectHit=await record('analytic rectangle actual transmitted ray hit');
  rect.radiance=0;dir.intensity=.2;const dirHit=await record('non-sun directional real finite angular disk');
  const source=(r,id)=>r.sources.find(x=>x.id===id),check=(ok,label)=>{if(!ok)failures.push(label);};
  const rareSource=source(rareHit,3),farSource=source(far,4),zeroSource=source(truePoint,5),rectSource=rectHit.sources.find(x=>x.type===2),dirSource=dirHit.sources.find(x=>x.type===3);
  check(baseline.sources.length===3,'baseline actual count');
  check(rareHit.sources.length===4&&rareSource?.color[0]>0&&rareSource.color[0]<1e-4&&rareSource.range===0,'actual fourth weak input');
  check(far.sources.length===4&&farSource?.position[2]===-50,'actual remote input');check(zeroSource?.radius===0,'actual zero radius');check(Boolean(rectSource)&&Boolean(dirSource),'actual Rect/Directional source records');
  check(rareHit.luma>baseline.luma+1e-5,'weak fourth actual radiance missing');check(blocked.luma<rareHit.luma*.2+1e-6,'actual world blocker failed');check(explicitlyUnshadowed.luma>blocked.luma+1e-5,'explicit source no-shadow ignored');
  check(far.luma>baseline.luma+.02,'remote actual radiance missing');check(truePoint.luma<baseline.luma+1e-5,'zero radius invented finite source');check(rectHit.luma>baseline.luma+.05&&dirHit.luma>baseline.luma+.05,'Rect/directional actual ray support missing');
  check(rareSource&&(rareSource.flags&8)!==0&&source(explicitlyUnshadowed,3)&&(source(explicitlyUnshadowed,3).flags&8)===0,'actual source participation flag did not change');
  // At near-normal incidence, the first true paired air/glass interfaces
  // transmit (1-F)^2=.9216, F=.04. The incoherent internal-reflection
  // sum is .9230769; 2% encompasses both without a one-interface shortcut.
  if(rareSource&&farSource&&rectSource&&dirSource){
   const rareLe=lum(rareSource.color)/(Math.PI*rareSource.radius**2),farLe=lum(farSource.color)/(Math.PI*farSource.radius**2);
   reference={F:.04,pairedTransmission:.9216,rareLe,farLe,rectLe:lum(rectSource.color),directionalLe:lum(dirSource.color)/(Math.PI*Math.sin(dirSource.radius)**2)};
   ratios=[rareHit,explicitlyUnshadowed,far,rectHit,dirHit].map((x,i)=>({label:x.label,ratio:(x.luma-baseline.luma)/[reference.rareLe,reference.rareLe,reference.farLe,reference.rectLe,reference.directionalLe][i]}));
   check(ratios.every(x=>Math.abs(x.ratio-reference.pairedTransmission)<.02),'actual zero-width paired Glass source energy mismatch');
  }else failures.push('source energy reference unavailable from actual typed records');
  return {passed:failures.length===0,failures,reference,ratios,scope:'same actual Renderer pure Glass, finite source geometry, complete typed source suffix + blocker/participation and zero-radius controls',cases,errors};
 }catch(error){return {passed:false,reason:String(error),failures,reference,ratios,cases,errors};
 }finally{want=false;SolidGlassRefractionPass.prototype.encode=originalEncode;if(device&&originalTexture)device.createTexture=originalTexture;for(const b of [capture?.raw,capture?.hdr,capture?.pre])b?.destroy();target?.destroy();renderer.destroy();}
}

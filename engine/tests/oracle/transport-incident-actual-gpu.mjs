/** Actual current renderer: enclosed constant radiance terminal surface and
 * an ordinary Lambert receiver, no screen-space source or retired transport.
 * The independent test computes each definite sample integral from actual
 * geometrical directions, not from the production reduce implementation. */
import {Renderer} from '../../.test-dist/render/pipeline/RendererCore.js';
import {Scene} from '../../.test-dist/scene/Scene.js';
import {PerspectiveCamera} from '../../.test-dist/camera/PerspectiveCamera.js';
import {Mesh} from '../../.test-dist/scene/Mesh.js';
import {BoxGeometry} from '../../.test-dist/geometry/BoxGeometry.js';
import {StandardMaterial} from '../../.test-dist/material/StandardMaterial.js';
import {DrawSide} from '../../.test-dist/material/enums.js';
import {OpaqueDeferredLightingPass} from '../../.test-dist/render/lighting/OpaqueDeferredLightingPass.js';
import {decodeFloat16} from '../../.test-dist/core/Float16.js';
import {IncidentTransportPass} from '../../.test-dist/render/transport/IncidentTransportPass.js';
import {INCIDENT_RECEIVER_DIRECTIONS,INCIDENT_RECEIVER_TILE_SIZE} from '../../.test-dist/shaders/transport/incident_receiver.js';
import {evaluationImageKernels} from './texture-fixture.mjs';
export async function runTransportIncidentActualGpu(){
 const W=96,H=64,Le=[.25,.5,.75],scene=new Scene(),errors=[],readiness=[];
 const renderer=new Renderer({enablePhysicalEnvironment:true,enableVsm:false,autoExposure:false,fixedExposure:1,globalIllumination:{enabled:true},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false},imageTextureKernels:await evaluationImageKernels()});
 let device,target,capture=null,armed=false;
 const proto=IncidentTransportPass.prototype,encode=proto.encode,envProto=OpaqueDeferredLightingPass.prototype,envEncode=envProto.encode;
 const drop=()=>{if(capture){for(const b of Object.values(capture))if(b instanceof GPUBuffer)b.destroy();capture=null;}};
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext('webgpu')});device=renderer.device;device.addEventListener('uncapturederror',e=>errors.push(e.error.message));renderer.resize(W,H);renderer.fsr3_enabled=false;renderer.bloom_enabled=false;renderer.temporal_jitter_enabled=false;
  target=device.createTexture({size:[W,H],format:'rgba8unorm',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
  scene.physical_environment.setSource('physical');scene.physical_environment.setSolarEnabled(false);scene.physical_environment.setSkyLuminanceScale(0);scene.physical_environment.weather.configure({enabled:false});
  const receiverMat=new StandardMaterial();receiverMat.diffuse_color.set(.8,.8,.8,1);receiverMat.roughness_factor=1;receiverMat.specular_factor=0;
  scene.add(Mesh.from(new BoxGeometry(1.1,1.1,.1),receiverMat));
  const terminal=new StandardMaterial();terminal.diffuse_color.set(...Le,1);terminal.is_unlit=true;terminal.draw_side=DrawSide.Double;
  scene.add(Mesh.from(new BoxGeometry(10,10,10),terminal));
  const camera=new PerspectiveCamera({aspect:W/H,fov:55,near:.05,far:16});camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:0});camera.update();const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});
  proto.encode=function(input){encode.call(this,input);if(!armed)return;drop();const arena=this.current,tiles=Math.ceil(input.width/INCIDENT_RECEIVER_TILE_SIZE)*Math.ceil(input.height/INCIDENT_RECEIVER_TILE_SIZE),lanes=tiles*INCIDENT_RECEIVER_DIRECTIONS;
   if((input.width!==W||input.height!==H)||!arena)throw new Error('Actual incident domain unavailable');
   const c=(src,size)=>{const dst=device.createBuffer({size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});input.command.gpu_encoder.copyBufferToBuffer(src,0,dst,0,size);return dst;};
   capture={rays:c(arena.rays,lanes*48),representatives:c(arena.receiver,tiles*64),received:c(arena.radiance,lanes*16),summary:c(arena.summary,tiles*16),tiles,lanes,geometry:input.snapshot.support,serial:input.snapshot.generation?.serial??null};
  };
  envProto.encode=function(encoder,frame){const result=envEncode.call(this,encoder,frame);if(capture&&frame.incidentSamples&&result){
   const origin=[W/2-2,H/2-2],copy=texture=>{const dst=device.createBuffer({size:4*256,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});encoder.copyTextureToBuffer({texture,origin},{buffer:dst,bytesPerRow:256},[4,4]);return dst;};
   capture.hdr=copy(frame.hdr);capture.representativeMap=copy(frame.incidentSamples.representativeMap);capture.preExposure=frame.preExposure??1;
  }return result;};
  await renderer.prepare(scene);armed=true;
  const tx=Math.ceil(W/INCIDENT_RECEIVER_TILE_SIZE),ty=Math.ceil(H/INCIDENT_RECEIVER_TILE_SIZE),centerTiles=[(ty/2-1)*tx+tx/2-1,(ty/2-1)*tx+tx/2,ty/2*tx+tx/2-1,ty/2*tx+tx/2];
  const deadline=performance.now()+120000;let frames=0;
  while(performance.now()<deadline&&frames<12){const previous=renderer.frame_count;renderer.render(view);await new Promise(r=>setTimeout(r,8));if(errors.length)break;if(renderer.frame_count===previous)continue;await device.queue.onSubmittedWorkDone();if(!capture)continue;
   const geometry=capture.geometry,snap=renderer.worldStates.get(scene)?.worldQuery?.currentSnapshot;readiness.push({frame:renderer.frame_count,geometry,serial:capture.serial,missing:snap?.query?.missingFeedbackEvidence??null});frames++;
   // Only current actual endpoint readiness, not scene-wide completeness or
   // measured source energy, is permitted to decide which frame is qualified.
   await capture.received.mapAsync(GPUMapMode.READ);const current=new Float32Array(capture.received.getMappedRange());
   const statuses=centerTiles.flatMap(tile=>Array.from({length:INCIDENT_RECEIVER_DIRECTIONS},(_,d)=>current[(tile*INCIDENT_RECEIVER_DIRECTIONS+d)*4+3]));capture.received.unmap();readiness[readiness.length-1].statuses=statuses;
   if(statuses.every(x=>x===1))break;
   if(frames>=12)break;drop();await new Promise(r=>setTimeout(r,150));
  }
  if(!capture)return{pass:false,reason:'actual representative source did not complete geometry precondition',readiness,errors};
  const floats=async buffer=>{await buffer.mapAsync(GPUMapMode.READ);const data=new Float32Array(buffer.getMappedRange().slice(0));buffer.unmap();return data;};
  const rays=await floats(capture.rays),rep=await floats(capture.representatives),li=await floats(capture.received),sums=await floats(capture.summary);
  // Interior central receiver tiles are unambiguously planar, one actual
  // surface, no arbitrary image selection by result. Each is completely
  // enclosed by the constant Le source. No analytic comparison is applied to
  // background/unlit shell representatives.
  const rows=[];
  for(const tile of centerTiles){
   const norm=Array.from(rep.slice(tile*16+8,tile*16+11)),pdf=rep[tile*16+3],valid=rep[tile*16+11],expected=[0,0,0],radiance=[];
   for(let d=0;d<INCIDENT_RECEIVER_DIRECTIONS;d++){
    const lane=tile*INCIDENT_RECEIVER_DIRECTIONS+d,wi=Array.from(rays.slice(lane*12+4,lane*12+7)),sample=Array.from(li.slice(lane*4,lane*4+4));radiance.push({wi,sample});
    const cos=Math.max(0,norm.reduce((v,n,i)=>v+n*wi[i],0)),geom=Array.from(rep.slice(tile*16+4,tile*16+7)),geomCos=Math.max(0,geom.reduce((v,n,i)=>v+n*wi[i],0)),density=geomCos/Math.PI;for(let c=0;c<3;c++)expected[c]+=Le[c]*cos/(INCIDENT_RECEIVER_DIRECTIONS*density);
   }
   const actual=Array.from(sums.slice(tile*4,tile*4+4)),sourceOkay=radiance.every(r=>r.sample[3]===1&&Le.every((x,i)=>Math.abs(x-r.sample[i])<.002));
   rows.push({tile,valid,norm,pdfNormalization:pdf,actual,expected,sourceOkay,radiance,constantError:Math.max(...Le.map((x,i)=>Math.abs(x*Math.PI-actual[i]))),error:Math.max(...expected.map((x,i)=>Math.abs(x-actual[i])))});
  }
  const hdrPixels=[],mapValues=[];
  if(capture.hdr&&capture.representativeMap){
   await capture.hdr.mapAsync(GPUMapMode.READ);const half=new Uint16Array(capture.hdr.getMappedRange());
   for(let y=0;y<4;y++)for(let x=0;x<4;x++)hdrPixels.push(Array.from(half.slice(y*128+x*4,y*128+x*4+3),decodeFloat16));capture.hdr.unmap();
   await capture.representativeMap.mapAsync(GPUMapMode.READ);const words=new Uint32Array(capture.representativeMap.getMappedRange());for(let y=0;y<4;y++)for(let x=0;x<4;x++)mapValues.push(words[y*64+x]);capture.representativeMap.unmap();
  }
  // Independent linear Rec.709 -> linear Rec.2020 display-primary matrix.
  // NativeSurface HDR is wide-gamut before post/tonemap; compare like units.
  const matrix=[[.627404,.329283,.043313],[.069097,.919540,.011362],[.016391,.088013,.895595]],expectedHdr=matrix.map(row=>row.reduce((v,m,i)=>v+m*.8*Le[i],0));
  const materialConsumer=hdrPixels.length===16&&mapValues.length===16&&mapValues.every(x=>x>0&&x!==0xffffffff)&&hdrPixels.every(p=>expectedHdr.every((v,i)=>Math.abs(p[i]/capture.preExposure-v)<.004));
  const pass=materialConsumer&&errors.length===0&&rows.every(r=>r.valid===1&&r.sourceOkay&&r.actual[3]===INCIDENT_RECEIVER_DIRECTIONS&&r.error<.003&&r.constantError<.003);
  return{pass,rows,readiness,errors,materialConsumer,hdrPixels,mapValues,expectedHdr,preExposure:capture.preExposure,scope:'actual production closest geometry+Native terminal Le+sampled receiver integration, one constant source scene; no ordinary performance or full-quality claim'};
 }finally{proto.encode=encode;envProto.encode=envEncode;drop();target?.destroy();renderer.destroy();}
}

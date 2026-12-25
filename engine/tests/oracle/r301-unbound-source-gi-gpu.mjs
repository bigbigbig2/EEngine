/** Isolated high-solid-angle real source GI fixture. Independent of the already
 * proven R030 direct/world tests; reports actual receiver work even on RED. */
import {Renderer} from '../../.test-dist/render/pipeline/RendererCore.js';
import {Scene} from '../../.test-dist/scene/Scene.js';
import {Mesh} from '../../.test-dist/scene/Mesh.js';
import {Geometry} from '../../.test-dist/geometry/Geometry.js';
import {PerspectiveCamera} from '../../.test-dist/camera/PerspectiveCamera.js';
import {StandardMaterial} from '../../.test-dist/material/StandardMaterial.js';
import {DrawSide} from '../../.test-dist/material/enums.js';
import {Texture,TextureImage} from '../../.test-dist/texture/Texture.js';
import {createAuthoredDirectionalSky} from '../../.test-dist/material/InternalAuthoredDirectionalSky.js';
import {configureAuthoredPortalMaterial} from '../../.test-dist/material/InternalAuthoredPortalMaterial.js';
import {evaluationImageKernels} from './texture-fixture.mjs';
import {installR301StaticAuthoredAudit} from './r301-static-authored-source-gpu.mjs';
const W=96,H=64,sourceHalf=.25,receiverHalf=.18,sourceZ=.06;
function plane(id,h){return new Geometry({sourceId:id,indices:new Uint16Array([0,1,2,0,2,3]),attributes:[{semantic:'position',data:Float32Array.of(-h,-h,0,h,-h,0,h,h,0,-h,h,0),componentCount:3},{semantic:'normal',data:Float32Array.of(0,0,1,0,0,1,0,0,1,0,0,1),componentCount:3},{semantic:'uv0',data:Float32Array.of(0,0,1,0,1,1,0,1),componentCount:2}]});}
const sourceHit=p=>Math.abs(p[0])<=sourceHalf+.001&&Math.abs(p[1])<=sourceHalf+.001&&Math.abs(p[2]-sourceZ)<.001;
const receiverSupport=({origin,dir})=>{const eligible=Math.abs(origin[0])<receiverHalf+.01&&Math.abs(origin[1])<receiverHalf+.01&&origin[2]>.001&&origin[2]<sourceZ-.004;
 const t=dir[2]>0?(sourceZ-origin[2])/dir[2]:-1,p=origin.map((x,k)=>x+dir[k]*t),expectedSourceIntersection=eligible&&t>.0041&&Math.abs(p[0])<sourceHalf-.001&&Math.abs(p[1])<sourceHalf-.001;
 return {eligible,expectedSourceIntersection};};
export async function runR301UnboundSourceGiGpuOracle(){
 const fixture=await(await fetch(new URL('../fixtures/r030-authored-sky-source.json',import.meta.url))).json(),profile=createAuthoredDirectionalSky(fixture.profile);
 const renderer=new Renderer({imageTextureKernels:await evaluationImageKernels(),enableVsm:true,enablePhysicalEnvironment:true,autoExposure:false,fixedExposure:1,globalIllumination:{enabled:true,profile:'performance'},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false}});
 let target,device,audit;const errors=[],deferrals={};let frames=0,raw=[];
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext('webgpu')});device=renderer.device;device.addEventListener('uncapturederror',e=>errors.push(e.error.message));renderer.resize(W,H);renderer.fsr3_enabled=false;renderer.bloom_enabled=false;renderer.temporal_jitter_enabled=false;
  target=device.createTexture({size:[W,H],format:'rgba8unorm',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
  const scene=new Scene();scene.physical_environment.setSource('authored');scene.physical_environment.setSolarEnabled(false);scene.physical_environment.setSkyLuminanceScale(0);
  const black=new TextureImage();black.width=black.height=4;black.depth=1;black.data_type='float32';black.color_space=2;const pixels=new Float32Array(16*4);for(let i=0;i<16;i++)pixels[i*4+3]=1;black.source=pixels.buffer;scene.lights.environment=Texture.from(black);
  const emitterMat=new StandardMaterial();configureAuthoredPortalMaterial(emitterMat,profile,true);const emitter=Mesh.from(plane('r301-unbound-source-independent-plane',sourceHalf),emitterMat);emitter.position.set(0,0,sourceZ);emitter.castShadow=true;
  const receiverMat=new StandardMaterial();receiverMat.diffuse_color.set(.8,.8,.8,1);receiverMat.specular_factor=0;receiverMat.roughness_factor=1;receiverMat.draw_side=DrawSide.Double;const receiver=Mesh.from(plane('r301-unbound-source-real-visible-white-receiver',receiverHalf),receiverMat);scene.add(emitter,receiver); // no analytical light proposal anywhere
  const camera=new PerspectiveCamera({aspect:W/H,fov:55,near:.01,far:10});camera.position.set(0,0,.8);camera.lookAt({x:0,y:0,z:0});camera.update();const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});
  await renderer.prepare(scene);
  const nextFrame=async()=>{const old=renderer.frame_count,deadline=performance.now()+15000;while(renderer.frame_count===old&&performance.now()<deadline){renderer.render(view);const why=renderer._lastFrameDeferral??'unknown';deferrals[why]=(deferrals[why]??0)+1;await new Promise(r=>setTimeout(r,4));}if(renderer.frame_count===old)return false;await device.queue.onSubmittedWorkDone();frames++;return true;};
  const deadline=performance.now()+60000;while(performance.now()<deadline&&!renderer.globalIlluminationEvidence(scene)?.worldReady&&!errors.length){if(!await nextFrame())break;}
  const ready=renderer.globalIlluminationEvidence(scene)?.worldReady===true;
  if(!ready||errors.length)return {passed:false,reason:'actual GI world did not become ready',frames,deferrals,errors,evidence:renderer.globalIlluminationEvidence(scene)};
  audit=installR301StaticAuthoredAudit({maximumCaptures:3});for(let i=0;i<6&&audit.captureCount<3&&!errors.length;i++){if(!await nextFrame())break;}
  raw=await audit.read({unboundNormalAt:({hitP})=>sourceHit(hitP)?[0,0,1]:undefined,receiverSupport,blackEnvironment:true});
  const demand=raw.flatMap(x=>x.receiverRays),support=demand.filter(x=>x.expectedSourceIntersection),hits=demand.filter(x=>x.actualSource&&sourceHit(x.actualHit.hitP)),matched=support.filter(x=>x.actualSource&&sourceHit(x.actualHit.hitP));
  const tuples=raw.flatMap(x=>x.blackMixedTuples),worst=hits.reduce((m,x)=>Math.max(m,x.actualHit.scaledError??Infinity),0),tupleError=tuples.reduce((m,x)=>Math.max(m,...x.actual.map((v,k)=>Math.abs(v-x.expected[k])/Math.max(1,Math.abs(x.expected[k])))),0);
  const passed=raw.length===3&&demand.length>0&&support.length>0&&matched.length===support.length&&hits.length>0&&hits.every(x=>!x.actualHit.registered&&Math.max(...x.actualHit.actual)>0)&&worst<=1e-4&&tuples.length>0&&tupleError<1e-5&&errors.length===0;
  return {passed,reason:passed?'actual independent source and complete cosine normalization':'see actual receiver ray domain, independent geometric support and raw actual hits before adjudication',frames,deferrals,errors,waves:raw.length,receiverRays:demand.length,expectedSourceHits:support.length,actualSourceHits:hits.length,matchedSupport:matched.length,maximumLeScaledError:worst,completeTupleCount:tuples.length,maximumTupleError:tupleError,raw,evidence:renderer.globalIlluminationEvidence(scene)};
 }finally{audit?.uninstall();target?.destroy();renderer.destroy();}
}

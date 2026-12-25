/** Deterministic positive independent R5.01 grazing control.
 * Install temporarily under engine/tests/oracle; real renderer, actual
 * source floor ray and actual slanted plane, no injected flags/shader.
 */
import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { DrawSide } from "../../.test-dist/material/enums.js";
import { GiScreenProbes } from "../../.test-dist/render/gi/GiScreenProbes.js";
import { decodeGiScreenMiss,GI_SCREEN_REASON } from "../../.test-dist/shaders/gi/gi_screen_trace.js";
import { armCaptureOverrides,clearCaptureOverrides,captureOverrideState } from "../../.test-dist/devtools/CaptureOverrides.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { constantEnvironment } from "./reference/gi-scene-reference.mjs";
import { awaitWithin,awaitR5ActualReady } from "./reference/r5-ready.mjs";
const W=480,H=320,PROBE_FRAME=246;
const add=(a,b)=>a.map((x,i)=>x+b[i]),sub=(a,b)=>a.map((x,i)=>x-b[i]),mul=(a,f)=>a.map(x=>x*f),dot=(a,b)=>a.reduce((v,x,i)=>v+x*b[i],0),norm=a=>mul(a,1/Math.hypot(...a));
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const xyz=v=>[v.x,v.y,v.z];
function project(m,p){const q=[0,1,2,3].map(i=>m[i]*p[0]+m[i+4]*p[1]+m[i+8]*p[2]+m[i+12]);return {x:(q[0]/q[3]*.5+.5)*W,y:(.5-q[1]/q[3]*.5)*H,w:q[3],z:q[2]/q[3]};}
function quad(id,p,u,v,n){const corners=[[-1,-1],[1,-1],[1,1],[-1,1]].flatMap(([a,b])=>add(p,add(mul(u,a),mul(v,b))));return new Geometry({sourceId:id,indices:new Uint16Array([0,1,2,0,2,3]),attributes:[{semantic:"position",data:new Float32Array(corners),componentCount:3},{semantic:"normal",data:new Float32Array([...n,...n,...n,...n]),componentCount:3},{semantic:"uv0",data:new Float32Array([0,0,1,0,1,1,0,1]),componentCount:2}]});}
function matte(){let m=new StandardMaterial();m.diffuse_color.set(.6,.6,.6,1);m.roughness_factor=1;m.specular_factor=0;m.draw_side=DrawSide.Front;return m;}
async function read(device,buffer,bytes){const b=device.createBuffer({size:bytes,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});const c=device.createCommandEncoder();c.copyBufferToBuffer(buffer,0,b,0,bytes);device.queue.submit([c.finish()]);await b.mapAsync(GPUMapMode.READ);const u=new Uint32Array(b.getMappedRange().slice(0));b.unmap();b.destroy();return u;}
export async function runR501GrazingControlGpu(){
 const renderer=new Renderer({autoExposure:false,fixedExposure:1,ambientOcclusion:{enabled:false},imageTextureKernels:await evaluationImageKernels(),globalIllumination:{enabled:true,profile:"performance",contactOcclusion:0}});
 const oldEncode=GiScreenProbes.prototype.encode,previous=captureOverrideState(),errors=[];const scene=new Scene();let actualParams=null,actualScreen=null;const readiness=[];
 GiScreenProbes.prototype.encode=function(command,input){const ok=oldEncode.call(this,command,{...input,frameIndex:PROBE_FRAME,resetHistory:true});if(ok){actualParams=new Uint32Array(this.paramsData.slice(0));actualScreen={submittedFrame:renderer.frame_count+1,params:Array.from(actualParams),physical:input.physical!==null};}return ok;};
 try{
  armCaptureOverrides(["gi.screen-probe-checkerboard"]);
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});const device=renderer.device;device.addEventListener("uncapturederror",e=>errors.push(e.error.message));renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;renderer.bloom_enabled=false;renderer.resize(W,H);renderer.devtools.setMode("off");
  scene.lights.environment=constantEnvironment([.2,.2,.2]);scene.physical_environment.setSource("authored");scene.physical_environment.setSolarEnabled(false);
  scene.add(Mesh.from(quad("r501-grazing-floor",[0,0,0],[8,0,0],[0,0,-8],[0,1,0]),matte()));
  const camera=new PerspectiveCamera({aspect:W/H,fovDegrees:55,near:.03,far:30});camera.position.set(0,1.5,3);camera.lookAt({x:0,y:0,z:0});camera.update();await renderer.prepare(scene);
  async function frame(deadline=performance.now()+120000){const before=renderer.frame_count;while(renderer.frame_count===before&&performance.now()<deadline){renderer.render(scene,camera,1/60);if(renderer.frame_count===before)await new Promise(r=>setTimeout(r,2));if(errors.length)throw Error(errors.join(";"));}assert.equal(renderer.frame_count,before+1,"actual renderer submit");await awaitWithin(device.queue.onSubmittedWorkDone(),deadline,"R501 GPU fence");}
  async function ready(label){const r=await awaitR5ActualReady({renderer,scene,frame,actualScreen:()=>actualScreen,label});readiness.push(r);return r;}
  async function warm(){for(let i=0;i<8;i++){await frame();assert.ok(actualScreen?.submittedFrame===renderer.frame_count&&(actualScreen.params[15]&2048)!==0,"fixed warm must remain actual CWBVH");}}
  async function receipt(){if(!renderer.globalIlluminationEvidence(scene)?.worldReady)return null;const owner=renderer.globalIlluminationOracleWorldState(scene).screenProbes,res=owner.oracleViewResources();if(!res||!actualParams||actualScreen?.submittedFrame!==renderer.frame_count||!(actualParams[15]&2048))return null;
   const counts=await read(device,res.counters,16);if(!counts[0])return null;assert.ok(counts[0]+counts[1]<=res.maxRays);const miss=await read(device,res.missQueue,counts[0]*32),geom=await read(device,res.probeGeometry,res.gridW*res.gridH*32);const raw={},final={};for(let i=0;i<counts[0];i++){const r=decodeGiScreenMiss(miss[i*8+7]);raw[r.raw]=(raw[r.raw]??0)+1;final[r.final]=(final[r.final]??0)+1;}
   const hit=counts[1]?await (async()=>{const b=device.createBuffer({size:counts[1]*32,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});const c=device.createCommandEncoder();c.copyBufferToBuffer(res.hitQueue,(res.maxRays-counts[1])*32,b,0,b.size);device.queue.submit([c.finish()]);await b.mapAsync(GPUMapMode.READ);const a=new Uint32Array(b.getMappedRange().slice(0));b.unmap();b.destroy();return a;})():new Uint32Array();
   return {res,counts,miss,geom,raw,final,hit,frame:renderer.frame_count,params:Array.from(actualParams.slice(0,16))};}
  await ready("R501 actual floor source");await warm();await frame();const base=await receipt();assert.ok(base,"actual ready floor world rays unavailable");
  const m=new Float32Array(base.miss.buffer),g=new Float32Array(base.geom.buffer),cpos=xyz(camera.position);let candidate=null;
  for(let i=0;i<base.counts[0];i++){
   const q=i*8,id=base.miss[q+3],r=decodeGiScreenMiss(base.miss[q+7]);if(![GI_SCREEN_REASON.offscreen,GI_SCREEN_REASON.rangeEnd,GI_SCREEN_REASON.budget].includes(r.raw))continue;
   const dir=Array.from(m.slice(q+4,q+7)),vz=camera.viewMatrix[2]*dir[0]+camera.viewMatrix[6]*dir[1]+camera.viewMatrix[10]*dir[2];if(vz>-.20)continue;
   const b=Math.floor(id/base.res.spp)*8,nr=Array.from(g.slice(b+4,b+7)),receiver=Array.from(g.slice(b,b+3));if(g[b+7]<.5||nr[1]<.95)continue;
   const origin=add(receiver,mul(nr,Math.min(.03,Math.max(.01,.01+.002*g[b+3])))),start=project(camera.viewProjectionMatrix,origin);
   // Actual CWBVH missQueue origin is receiver+normal bias, NOT the HiZ
   // last-cleared point. Floor-only analytic clear interval: origin.y > 0
   // and dir.y > 0, so no geometry exists along the forward ray before plate.
   if(origin[1]<=0||dir[1]<=0.22)continue;
   // Near screen crossing, not the previous furthest-visible t=2 selection.
   // Pixel-dominant displacement is exactly the production 2px guard's domain.
   for(let t=.025;t<=.45;t+=.005){const point=add(origin,mul(dir,t)),pr=project(camera.viewProjectionMatrix,point);if(pr.w<=0||pr.z<=0||pr.z>=1||pr.x<10||pr.x>W-10||pr.y<10||pr.y>H-10)continue;
    const screenDx=pr.x-start.x,screenDy=pr.y-start.y,dominantX=Math.abs(screenDx)>=Math.abs(screenDy);
    const distancePx=Math.max(Math.abs(screenDx),Math.abs(screenDy));if(distancePx<7||distancePx>11)continue;
    const view=norm(sub(cpos,point)),perp=sub(view,mul(dir,dot(view,dir)));if(Math.hypot(...perp)<.5)continue;
    const normal=norm(add(mul(norm(perp),Math.sqrt(1-.02*.02)),mul(dir,-.02)));if(dot(normal,view)<.5)continue;
    const along=norm(sub(dir,mul(normal,dot(dir,normal)))),across=norm(cross(normal,along)),pixelWorld=2*pr.w*Math.tan(camera.fovRadians/2)/H;
    const u=mul(along,pixelWorld*3),v=mul(across,pixelWorld*3);
    const corners=[[-1,-1],[1,-1],[1,1],[-1,1]].map(([a,b])=>add(point,add(mul(u,a),mul(v,b))));
    if(corners.some(p=>p[1]<=.001))continue; // standalone real plate, not floor intersection
    const projected=corners.map(p=>project(camera.viewProjectionMatrix,p));
    const axis=dominantX?"x":"y",sign=Math.sign(dominantX?screenDx:screenDy);
    const minGuard=Math.min(...projected.map(p=>(p[axis]-start[axis])*sign));
    if(minGuard<2.5)continue; // entire plate beyond original screen self guard
    // Verify four-neighbor geometric normal recovery can use actual plate
    // interior: a 3x3 center-pixel cross plus conservative half-pixel margin.
    const inside=(x,y)=>{const c=projected.map((p,i)=>{const q=projected[(i+1)%4];return(q.x-p.x)*(y-p.y)-(q.y-p.y)*(x-p.x);});return c.every(v=>v>0)||c.every(v=>v<0);};
    if(![[-1.5,-1.5],[-1.5,1.5],[1.5,1.5],[1.5,-1.5]].every(([x,y])=>inside(Math.floor(pr.x)+.5+x,Math.floor(pr.y)+.5+y)))continue;
    // Plane is real and receiver remains exposed; select shortest admissible
    // screen travel deterministically. This is a geometric fixture, not an
    // assertion of an observed GPU raw hit until the production oracle runs.
    const score=-distancePx;
    if(!candidate||score>candidate.score)candidate={id,dir,origin,receiver,nr,point,normal,u,v,score,viewZ:vz,t,distancePx,minGuard,clearFloor:Math.min(origin[1],point[1]),sourceDot:dot(normal,dir),inputBits:Array.from(base.miss.slice(q,q+8))};
   }
  }
  assert.ok(candidate,"no physical forward candidate with visible receiver and independent projected slanted plate");
  console.log("R501_GRAZING_SOURCE="+JSON.stringify({frame:base.frame,counts:Array.from(base.counts),raw:base.raw,final:base.final,candidate}));
  const plate=Mesh.from(quad("r501-grazing-actual-plate",candidate.point,candidate.u,candidate.v,candidate.normal),matte());scene.add(plate);await renderer.prepare(scene);await ready("R501 actual constructed static grazing plate");await warm();
  // One fixed scene construction, bounded actual readiness; no searching
  // for favourable new random seeds or moving the plane after capture.
  const actual=[];let positive=null;for(let i=0;i<18;i++){await frame();const r=await receipt();if(!r)continue;const q=Array.from({length:r.counts[0]},(_,j)=>j*8).find(at=>r.miss[at+3]===candidate.id);let target=null;
   if(q!==undefined){const rr=decodeGiScreenMiss(r.miss[q+7]),f=new Float32Array(r.miss.buffer),dir=Array.from(f.slice(q+4,q+7));target={raw:rr.raw,final:rr.final,steps:rr.steps,dir,dot:dot(dir,candidate.normal),sameDir:dir.every((v,k)=>Math.abs(v-candidate.dir[k])<1e-6)};if(target.sameDir&&rr.raw===0&&rr.final===GI_SCREEN_REASON.grazing)positive=target;}
   else {const h=Array.from({length:r.counts[1]},(_,j)=>j*8).find(at=>r.hit[at+3]===candidate.id);if(h!==undefined){const f=new Float32Array(r.hit.buffer);target={accepted:true,normal:Array.from(f.slice(h+4,h+7)),point:Array.from(f.slice(h,h+3)),dot:dot(Array.from(f.slice(h+4,h+7)),candidate.dir)};}}
   actual.push({frame:r.frame,counts:Array.from(r.counts),raw:r.raw,final:r.final,target});if(positive)break;
  }
  console.log("R501_GRAZING_ACTUAL="+JSON.stringify({candidate,actual,positive}));
  assert.ok(positive,"deterministic real grazing target did not yield raw0/final9: "+JSON.stringify({candidate,actual}));assert.equal(errors.length,0);
  return{ok:true,scope:"actual forward floor ray, physically constructed static slanted planar source, same true direction raw hit0/final grazing9; no altered threshold/mask",candidate,readiness,base:{frame:base.frame,raw:base.raw,final:base.final,counts:Array.from(base.counts)},actual,positive};
 }finally{GiScreenProbes.prototype.encode=oldEncode;if(previous.armed)armCaptureOverrides(previous.off);else clearCaptureOverrides();renderer.destroy();}
}

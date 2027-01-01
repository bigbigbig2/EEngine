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
import {AppearanceGraphBuilder} from '../../.test-dist/material/AppearanceGraph.js';
import {configureAuthoredDeltaGlass} from '../../.test-dist/material/InternalAuthoredHeightMaterial.js';
import {configureAuthoredIndependentClosure} from '../../.test-dist/material/InternalAuthoredSourceGraph.js';
import {DrawSide} from '../../.test-dist/material/enums.js';
import {OpaqueDeferredLightingPass} from '../../.test-dist/render/lighting/OpaqueDeferredLightingPass.js';
import {decodeFloat16} from '../../.test-dist/core/Float16.js';
import {IncidentTransportPass} from '../../.test-dist/render/transport/IncidentTransportPass.js';
import {INCIDENT_RECEIVER_DIRECTIONS,INCIDENT_RECEIVER_TILE_SIZE} from '../../.test-dist/shaders/transport/incident_receiver.js';
import {evaluationImageKernels} from './texture-fixture.mjs';
import {OPTICAL_PRIMARY_BOUNDS_WGSL,OPTICAL_PRIMARY_BOUNDS_RASTER_WGSL,OPTICAL_PRIMARY_COMPOSITE_WGSL} from '../../.test-dist/shaders/transport/optical_primary_bounds.js';
import {exactOpticalDemandWgsl,EXACT_OPTICAL_DISPATCH_WGSL} from '../../.test-dist/shaders/transport/exact_optical_events.js';
import {opticalContinuationWgsl} from '../../.test-dist/shaders/transport/optical_continuation.js';
async function runEnclosure(mode){
 const repairMode=mode==="repair",mirrorMode=mode==="mirror";if(repairMode)mode="lambert";
 const W=96,H=64,Le=[.25,.5,.75],scene=new Scene(),errors=[],readiness=[];
 const renderer=new Renderer({enablePhysicalEnvironment:true,enableVsm:false,autoExposure:false,fixedExposure:1,globalIllumination:{enabled:true},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false},imageTextureKernels:await evaluationImageKernels()});
 let device,target,capture=null,armed=false;
 const proto=IncidentTransportPass.prototype,encode=proto.encode,envProto=OpaqueDeferredLightingPass.prototype,envEncode=envProto.encode;
 const drop=()=>{if(capture){for(const b of Object.values(capture))if(b instanceof GPUBuffer)b.destroy();capture=null;}};
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext('webgpu')});device=renderer.device;device.addEventListener('uncapturederror',e=>errors.push(e.error.message));renderer.resize(W,H);renderer.fsr3_enabled=false;renderer.bloom_enabled=false;renderer.temporal_jitter_enabled=false;
  target=device.createTexture({size:[W,H],format:'rgba8unorm',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
  scene.physical_environment.setSource('physical');scene.physical_environment.setSolarEnabled(false);if(mirrorMode)scene.physical_environment.setCelestial({moonIntensity:0});scene.physical_environment.setSkyLuminanceScale(0);scene.physical_environment.setLightingDiagnostic("all",false);scene.physical_environment.weather.configure({enabled:false});
  const receiverMat=new StandardMaterial();receiverMat.diffuse_color.set(.8,.8,.8,1);receiverMat.roughness_factor=mode==="glossy"?.45:1;receiverMat.specular_factor=mode==="glossy"?1:0;receiverMat.metallic_factor=mode==="glossy"?1:0;receiverMat.diffuse_roughness_factor=mode==="eon"?.65:0;
  const independent=mode==="independent"||mirrorMode;
  if(independent){const g=new AppearanceGraphBuilder();g.output("_eeClosureDiffuse",g.constant(mirrorMode?[0,0,0]:[.13,.19,.24]));g.output("_eeClosureGlossy",g.constant([.26,.17,.08]));g.output("_eeClosureRoughness",g.constant(mirrorMode?0:.45));g.output("_eeClosureDistribution",g.constant(mirrorMode?1:2));configureAuthoredIndependentClosure(receiverMat,g.build());}
  scene.add(Mesh.from(new BoxGeometry(1.1,1.1,.1),receiverMat));
  if(repairMode){for(const [x,y] of [[-.92,.47],[-.84,-.45],[.83,.46],[.94,-.38]]){const small=Mesh.from(new BoxGeometry(.13,.13,.04),receiverMat);small.position.set(x,y,0);small.updateMatrices();scene.add(small);}}
  const terminal=new StandardMaterial();terminal.diffuse_color.set(...Le,1);terminal.is_unlit=true;terminal.draw_side=DrawSide.Double;
  scene.add(Mesh.from(new BoxGeometry(10,10,10),terminal));
  const camera=new PerspectiveCamera({aspect:W/H,near:.05,far:16});camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:0});camera.update();const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});
  proto.encode=function(input){encode.call(this,input);if(!armed)return;drop();const arena=this.current,tiles=Math.ceil(input.width/INCIDENT_RECEIVER_TILE_SIZE)*Math.ceil(input.height/INCIDENT_RECEIVER_TILE_SIZE),lanes=tiles*INCIDENT_RECEIVER_DIRECTIONS;
   if((input.width!==W||input.height!==H)||!arena)throw new Error('Actual incident domain unavailable');
   const c=(src,size,offset=0)=>{const dst=device.createBuffer({size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});input.command.gpu_encoder.copyBufferToBuffer(src,offset,dst,0,size);return dst;};
   capture={rays:c(arena.rays,lanes*48),representatives:c(arena.receiver,tiles*64),received:c(arena.radiance,lanes*16),proposalPdf:c(arena.proposalPdf,lanes*4),summary:c(arena.summary,tiles*16),demand:c(arena.receiverDemand,32),allSummary:repairMode?c(arena.summary,arena.summary.size):null,capacity:arena.capacity/INCIDENT_RECEIVER_DIRECTIONS,actualFrameIndex:input.frameIndex,tiles,lanes,geometry:input.snapshot.support,serial:input.snapshot.generation?.serial??null};
   if(mirrorMode&&arena.optical){capture.opticalCap=arena.opticalCapacity;capture.opticalHeader=c(arena.optical.header,16);capture.opticalRays=c(arena.optical.rays,arena.opticalCapacity*48);capture.opticalResult=c(arena.radiance,arena.opticalCapacity*16,arena.capacity*16);}
  };
  envProto.encode=function(encoder,frame){const result=envEncode.call(this,encoder,frame);if(capture&&frame.incidentSamples&&result){
   const origin=[W/2-2,H/2-2],copy=texture=>{const dst=device.createBuffer({size:4*256,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});encoder.copyTextureToBuffer({texture,origin},{buffer:dst,bytesPerRow:256},[4,4]);return dst;};
   capture.hdr=copy(frame.hdr);capture.representativeMap=copy(frame.incidentSamples.representativeMap);capture.rt0=copy(frame.deferredGbuf.rt0);capture.rt1=copy(frame.deferredGbuf.rt1);capture.preExposure=frame.preExposure??1;
   if(mirrorMode&&frame.incidentSamples.opticalMap)capture.opticalMap=copy(frame.incidentSamples.opticalMap);
   if(repairMode){const row=Math.ceil(W*4/256)*256,rt2row=Math.ceil(W*8/256)*256;capture.mapRow=row;capture.rt2Row=rt2row;
    const copyFull=(texture,bytesPerRow)=>{const buf=device.createBuffer({size:bytesPerRow*H,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});encoder.copyTextureToBuffer({texture},{buffer:buf,bytesPerRow},[W,H]);return buf;};
    capture.fullMap=copyFull(frame.incidentSamples.representativeMap,row);capture.fullRt2=copyFull(frame.deferredGbuf.rt2,rt2row);
   }
  }return result;};
  await renderer.prepare(scene);armed=true;
  const tx=Math.ceil(W/INCIDENT_RECEIVER_TILE_SIZE),ty=Math.ceil(H/INCIDENT_RECEIVER_TILE_SIZE),centerTiles=[(ty/2-1)*tx+tx/2-1,(ty/2-1)*tx+tx/2,ty/2*tx+tx/2-1,ty/2*tx+tx/2];
  const deadline=performance.now()+120000;let frames=0;
  while(performance.now()<deadline&&frames<12){const previous=renderer.frame_count;renderer.render(view);await new Promise(r=>setTimeout(r,8));if(errors.length)break;if(renderer.frame_count===previous)continue;await device.queue.onSubmittedWorkDone();if(!capture)continue;
   const geometry=capture.geometry,snap=renderer.worldStates.get(scene)?.worldQuery?.currentSnapshot;readiness.push({frame:renderer.frame_count,geometry,serial:capture.serial,missing:snap?.query?.missingFeedbackEvidence??null});frames++;
   if(mirrorMode){
    if(!capture.opticalHeader||!capture.opticalMap){readiness.at(-1).missingOptical=true;drop();await new Promise(r=>setTimeout(r,150));continue;}
    await capture.opticalHeader.mapAsync(GPUMapMode.READ);const header=Array.from(new Uint32Array(capture.opticalHeader.getMappedRange()));capture.opticalHeader.unmap();
    await capture.opticalResult.mapAsync(GPUMapMode.READ);const v=new Float32Array(capture.opticalResult.getMappedRange());let valid=0;for(let i=0;i<Math.min(header[0],capture.opticalCap);i++)if(v[i*4+3]===1)valid++;capture.opticalResult.unmap();
    readiness.at(-1).optical={header,capacity:capture.opticalCap,valid};if(header[0]>0&&header[1]===0&&header[2]===0&&valid===header[0])break;
    if(frames>=12)break;drop();await new Promise(r=>setTimeout(r,150));continue;
   }
   // Only current actual endpoint readiness, not scene-wide completeness or
   // measured source energy, is permitted to decide which frame is qualified.
   await capture.received.mapAsync(GPUMapMode.READ);const current=new Float32Array(capture.received.getMappedRange());
   const statuses=centerTiles.flatMap(tile=>Array.from({length:INCIDENT_RECEIVER_DIRECTIONS},(_,d)=>current[(tile*INCIDENT_RECEIVER_DIRECTIONS+d)*4+3]));capture.received.unmap();
   await capture.proposalPdf.mapAsync(GPUMapMode.READ);const pdfs=new Float32Array(capture.proposalPdf.getMappedRange());const known=centerTiles.flatMap(tile=>Array.from({length:INCIDENT_RECEIVER_DIRECTIONS},(_,d)=>pdfs[tile*INCIDENT_RECEIVER_DIRECTIONS+d]<0));capture.proposalPdf.unmap();readiness[readiness.length-1].statuses=statuses.map((status,i)=>known[i]?"outside-geometry":status);
   await capture.demand.mapAsync(GPUMapMode.READ);const demand=Array.from(new Uint32Array(capture.demand.getMappedRange()));capture.demand.unmap();readiness[readiness.length-1].demand=demand;readiness[readiness.length-1].capacity=capture.capacity;
   let allRepairSamples=true;
   if(repairMode&&demand[2]===0&&demand[3]===0&&capture.fullMap&&capture.allSummary){
    await capture.fullMap.mapAsync(GPUMapMode.READ);await capture.allSummary.mapAsync(GPUMapMode.READ);const currentMap=new Uint32Array(capture.fullMap.getMappedRange()),currentSums=new Float32Array(capture.allSummary.getMappedRange());let pendingCount=0;
    for(let y=0;y<H;y++)for(let x=0;x<W;x++){const id=currentMap[y*capture.mapRow/4+x];if(id===0xffffffff||(id>0&&(id>capture.capacity||currentSums[(id-1)*4+3]!==4)))pendingCount++;}
    capture.fullMap.unmap();capture.allSummary.unmap();allRepairSamples=pendingCount===0;readiness[readiness.length-1].pendingReceiverSamples=pendingCount;
   }
   if(statuses.every((x,i)=>x===1||known[i])&&(!repairMode||(demand[2]===0&&demand[3]===0&&allRepairSamples)))break;
   if(frames>=12)break;drop();await new Promise(r=>setTimeout(r,150));
  }
  if(!capture)return{pass:false,reason:'actual representative source did not complete geometry precondition',readiness,errors};
  const floats=async buffer=>{await buffer.mapAsync(GPUMapMode.READ);const data=new Float32Array(buffer.getMappedRange().slice(0));buffer.unmap();return data;};
  if(mirrorMode){
   if(!capture.opticalHeader||!capture.opticalMap||!capture.hdr)return{pass:false,reason:"actual authored delta product missing",readiness,errors};
   const rays=await floats(capture.opticalRays),result=await floats(capture.opticalResult);const uints=async b=>{await b.mapAsync(GPUMapMode.READ);const r=new Uint32Array(b.getMappedRange().slice(0));b.unmap();return r;};
   const header=await uints(capture.opticalHeader),ordinary=await uints(capture.demand),map=await uints(capture.opticalMap);await capture.hdr.mapAsync(GPUMapMode.READ);let hdr=new Uint16Array(capture.hdr.getMappedRange().slice(0));capture.hdr.unmap();await capture.rt1.mapAsync(GPUMapMode.READ);let f0=new Uint8Array(capture.rt1.getMappedRange().slice(0));capture.rt1.unmap();
   const refs=[],mat=[[.627404,.329283,.043313],[.069097,.919540,.011362],[.016391,.088013,.895595]];
   for(let y=0;y<4;y++)for(let x=0;x<4;x++){
    const idx=map[y*64+x],actual=Array.from(hdr.slice(y*128+x*4,y*128+x*4+3),decodeFloat16),wi=Array.from(rays.slice(idx*12+4,idx*12+7)),li=Array.from(result.slice(idx*4,idx*4+4)),weight=Array.from(f0.slice(y*256+x*4,y*256+x*4+3),a=>(a/255)**2),raw=Le.map((c,i)=>c*weight[i]),expected=mat.map(row=>row.reduce((sum,a,i)=>sum+a*raw[i],0)),px=W/2-2+x,py=H/2-2+y,v=[(px+.5-W/2)/(H/2)*Math.tan(camera.fovRadians/2),-(py+.5-H/2)/(H/2)*Math.tan(camera.fovRadians/2),1],len=Math.hypot(...v),direction=v.map(x=>x/len);
    const ok=idx<capture.opticalCap&&li[3]===1&&raw.every((v,i)=>Math.abs(v-li[i])<.002)&&expected.every((v,i)=>Math.abs(v-actual[i]/capture.preExposure)<.004)&&direction.every((v,i)=>Math.abs(v-wi[i])<.004);refs.push({idx,li,actual,expected,wi,direction,ok});
   }
   return{mode,pass:errors.length===0&&header[0]>0&&header[1]===0&&header[2]===0&&ordinary[0]===0&&ordinary[1]===0&&ordinary[4]===0&&refs.every(r=>r.ok),header:Array.from(header),ordinary:Array.from(ordinary),refs,readiness,errors,scope:"actual authored delta reflection of known world terminal, sparse exact production; no virtual analytic emitter or multibounce proof"};
  }
  const rays=await floats(capture.rays),rep=await floats(capture.representatives),li=await floats(capture.received),sums=await floats(capture.summary),proposal=await floats(capture.proposalPdf);
  // Interior central receiver tiles are unambiguously planar, one actual
  // surface, no arbitrary image selection by result. Each is completely
  // enclosed by the constant Le source. No analytic comparison is applied to
  // background/unlit shell representatives.
  const dot=(a,b)=>a.reduce((sum,v,i)=>sum+v*b[i],0),normalize=a=>{const l=Math.hypot(...a);return a.map(v=>v/l);},woAt=(x,y)=>normalize([-(x+.5-W/2)/(H/2)*Math.tan(camera.fovRadians/2),(y+.5-H/2)/(H/2)*Math.tan(camera.fovRadians/2),1]);
  const ggx=(n,wo,wi,alpha,F0)=>{const nl=Math.max(dot(n,wi),0),nv=Math.max(dot(n,wo),0),h=normalize(wo.map((x,i)=>x+wi[i])),nh=dot(n,h),vh=dot(wo,h),a2=alpha*alpha;
   if(nv<=0||nh<=0||vh<=0)return{projected:0,pdf:0};const t=h.map((x,i)=>x-n[i]*nh),denom=dot(t,t)+a2*nh*nh,D=a2/(Math.PI*denom*denom),pdf=D/(2*(nv+Math.sqrt(nv*nv*(1-a2)+a2)));if(nl<=0)return{projected:0,pdf};const G=1/(2*(nl*Math.sqrt(nv*nv*(1-a2)+a2)+nv*Math.sqrt(nl*nl*(1-a2)+a2))),F=F0+(1-F0)*Math.pow(1-vh,5);return{projected:F*D*G*nl,pdf};};
  const eon=(albedo,r,nl,nv,lv)=>{const g=mu=>{const x=1-Math.max(0,Math.min(1,mu));return x*(.0571085289+x*(.491881867+x*(-.332181442+x*.0714429953)));},a=1/(1+.2877934092*r),b=r*a,s=lv-nl*nv,t=s>0?Math.max(nl,nv,1e-5):1,el=a+b*g(nl),ev=a+b*g(nv),ea=a+b*.0725007729,rms=albedo*albedo*ea/Math.max(1-albedo*(1-ea),1e-4);return Math.max(0,albedo*(a+b*s/t)+rms*(1-el)*(1-ev)/Math.max(1-ea,1e-5));};
  const rows=[];
  for(const tile of centerTiles){
   const norm=Array.from(rep.slice(tile*16+8,tile*16+11)),pdf=rep[tile*16+3],valid=rep[tile*16+11],expected=[0,0,0],radiance=[];
   for(let d=0;d<INCIDENT_RECEIVER_DIRECTIONS;d++){
    const lane=tile*INCIDENT_RECEIVER_DIRECTIONS+d,wi=Array.from(rays.slice(lane*12+4,lane*12+7)),sample=Array.from(li.slice(lane*4,lane*4+4));radiance.push({wi,sample,actualPdf:proposal[lane]});
    const cos=Math.max(0,dot(norm,wi)),geom=Array.from(rep.slice(tile*16+4,tile*16+7)),geomCos=dot(geom,wi),cosPdf=Math.max(geomCos,0)/Math.PI,words=new Uint32Array(rep.buffer),rp=tile*16+12,wo=woAt(words[rp+2],words[rp+3]),r=Math.pow(Math.round(Math.sqrt(.45)*255)/255,2),density=(mode==="glossy"||independent)?.5*(cosPdf+ggx(norm,wo,wi,r*r,.8).pdf):cosPdf;
    radiance[radiance.length-1].expectedPdf=geomCos<=0?-density:density;
    if(geomCos>0&&density>0){for(let c=0;c<3;c++)expected[c]+=Le[c]*cos/(INCIDENT_RECEIVER_DIRECTIONS*density);}
   }
   const actual=Array.from(sums.slice(tile*4,tile*4+4)),sourceOkay=radiance.every(r=>(r.actualPdf<0||(r.sample[3]===1&&Le.every((x,i)=>Math.abs(x-r.sample[i])<.002)))&&Math.abs(r.actualPdf-r.expectedPdf)<1e-5+.003*Math.abs(r.expectedPdf));
   rows.push({tile,valid,norm,pdfNormalization:pdf,actual,expected,sourceOkay,radiance,constantError:Math.max(...Le.map((x,i)=>Math.abs(x*Math.PI-actual[i]))),error:Math.max(...expected.map((x,i)=>Math.abs(x-actual[i])))});
  }
  const hdrPixels=[],mapValues=[],rt0Pixels=[],rt1Pixels=[];
  if(capture.hdr&&capture.representativeMap){
   await capture.hdr.mapAsync(GPUMapMode.READ);const half=new Uint16Array(capture.hdr.getMappedRange());
   for(let y=0;y<4;y++)for(let x=0;x<4;x++)hdrPixels.push(Array.from(half.slice(y*128+x*4,y*128+x*4+3),decodeFloat16));capture.hdr.unmap();
   await capture.representativeMap.mapAsync(GPUMapMode.READ);const words=new Uint32Array(capture.representativeMap.getMappedRange());for(let y=0;y<4;y++)for(let x=0;x<4;x++)mapValues.push(words[y*64+x]);capture.representativeMap.unmap();
   for(const [buffer,out] of [[capture.rt0,rt0Pixels],[capture.rt1,rt1Pixels]]){await buffer.mapAsync(GPUMapMode.READ);const bytes=new Uint8Array(buffer.getMappedRange());for(let y=0;y<4;y++)for(let x=0;x<4;x++)out.push(Array.from(bytes.slice(y*256+x*4,y*256+x*4+4),v=>v/255));buffer.unmap();}
  }
  // Independent linear Rec.709 -> linear Rec.2020 display-primary matrix.
  // NativeSurface HDR is wide-gamut before post/tonemap; compare like units.
  const matrix=[[.627404,.329283,.043313],[.069097,.919540,.011362],[.016391,.088013,.895595]],color2020=rgb=>matrix.map(row=>dot(row,rgb));
  const expectedHdr=[];let authoredDomain=true;
  for(let p=0;p<16;p++){
   if(!rt0Pixels[p]||!rt1Pixels[p]||!mapValues[p]||mapValues[p]===0xffffffff){authoredDomain=false;break;}
   const base=rt0Pixels[p].slice(0,3).map(x=>x*x),f0=rt1Pixels[p].slice(0,3).map(x=>x*x),r=rt1Pixels[p][3]**2,wo=woAt(W/2-2+p%4,H/2-2+Math.floor(p/4)),norm=[0,0,1],tile=mapValues[p]-1,row=rows.find(x=>x.tile===tile),rgb=[0,0,0];
   if(!row){authoredDomain=false;break;}
   if(mode==="lambert"){authoredDomain&&=rt1Pixels[p][3]===0&&base.every(c=>Math.abs(c-.8)<.009);for(let c=0;c<3;c++)rgb[c]=Le[c]*.8;}
   else if(mode==="eon"){
    authoredDomain&&=rt1Pixels[p][3]===0&&base.every(c=>Math.abs(c-.8)<.009);for(const q of row.radiance){if(q.actualPdf<=0)continue;const nl=Math.max(dot(norm,q.wi),0),nv=Math.max(dot(norm,wo),0);for(let c=0;c<3;c++)rgb[c]+=Le[c]*eon(base[c],Math.round(.65*255)/255,nl,nv,dot(q.wi,wo))*nl/(4*Math.PI*q.actualPdf);}
   }else if(independent){
    authoredDomain&&=rt1Pixels[p][3]>0&&base.every((c,i)=>Math.abs(c-[.13,.19,.24][i])<.008)&&f0.every((c,i)=>Math.abs(c-[.26,.17,.08][i])<.008);
    // Independent projected Beckmann response, no base Fresnel or DFG weight.
    const a2=r**4,lambda=mu=>{const t=a2*Math.max(1/(mu*mu)-1,0);if(t<.39)return 0;const a=1/Math.sqrt(t);return ((.396*a-1.259)*a+1)/((2.181*a+3.535)*a);};
    for(const q of row.radiance){if(q.actualPdf<=0)continue;let nl=Math.max(dot(norm,q.wi),0),nv=Math.max(dot(norm,wo),0),nh=Math.max(dot(norm,normalize(wo.map((x,i)=>x+q.wi[i]))),0);if(!nl||!nv||!nh)continue;let D=Math.exp(-(1-nh*nh)/(a2*nh*nh))/(Math.PI*a2*nh**4),projected=D/(4*nv*(1+lambda(nv)+lambda(nl)));for(let c=0;c<3;c++)rgb[c]+=Le[c]*(base[c]*nl/Math.PI+f0[c]*projected)/(4*q.actualPdf);}
   }else{
    authoredDomain&&=rt1Pixels[p][3]>0&&base.every(c=>c<.005)&&f0.every(c=>Math.abs(c-.8)<.009);
    // Independent midpoint quadrature integrates unit-Fresnel single-scatter
    // energy over the true hemisphere, rather than reading the engine DFG LUT.
    // This is the matching multi-scatter compensation reference for this finite
    // rough lobe, not an image-derived target or a fitted coefficient.
    let E=0;const nz=80,np=96;for(let z=0;z<nz;z++)for(let a=0;a<np;a++){const mu=(z+.5)/nz,phi=(a+.5)*2*Math.PI/np,wi=[Math.sqrt(1-mu*mu)*Math.cos(phi),Math.sqrt(1-mu*mu)*Math.sin(phi),mu];E+=ggx(norm,wo,wi,r*r,1).projected;}E*=2*Math.PI/(nz*np);
    for(const q of row.radiance){if(q.actualPdf<=0)continue;for(let c=0;c<3;c++)rgb[c]+=Le[c]*ggx(norm,wo,q.wi,r*r,f0[c]).projected*(1+f0[c]*(1/E-1))/(4*q.actualPdf);}
   }
   expectedHdr.push(color2020(rgb));
  }
  const materialConsumer=authoredDomain&&hdrPixels.length===16&&expectedHdr.length===16&&hdrPixels.every((p,at)=>expectedHdr[at].every((v,i)=>Math.abs(p[i]/capture.preExposure-v)<((mode==="glossy"||independent)?.015:mode==="eon"?.008:.004)));
  let repair=null;
  if(repairMode&&capture.fullMap&&capture.fullRt2){
   await capture.fullMap.mapAsync(GPUMapMode.READ);await capture.fullRt2.mapAsync(GPUMapMode.READ);const map=new Uint32Array(capture.fullMap.getMappedRange()),rt2=new Uint32Array(capture.fullRt2.getMappedRange());let native=0,mapped=0,uncovered=0,invalid=0;const used=new Set();
   for(let y=0;y<H;y++)for(let x=0;x<W;x++){const flag=rt2[y*capture.rt2Row/4+x*2+1],id=map[y*capture.mapRow/4+x];if(((flag&1)!==0||(flag&5)===4)&&(flag>>>25)===(capture.actualFrameIndex&127)){native++;if(!id||id===0xffffffff){uncovered++;}else if(id>capture.capacity){invalid++;}else{mapped++;used.add(id);}}}
   capture.fullMap.unmap();capture.fullRt2.unmap();const header=readiness.at(-1).demand,grew=readiness.some(r=>r.demand[2]>0)&&readiness.at(-1).capacity>readiness[0].capacity;
   repair={native,mapped,uncovered,invalid,usedRepresentatives:used.size,header,grew,overflowSeen:readiness.some(r=>r.demand[2]>0),pass:native>0&&mapped===native&&uncovered===0&&invalid===0&&header[0]>0&&header[2]===0&&header[3]===0&&readiness.at(-1).pendingReceiverSamples===0&&grew};
  }
  const pass=(!repairMode||repair?.pass===true)&&materialConsumer&&errors.length===0&&rows.every(r=>r.valid===1&&r.sourceOkay&&r.actual[3]===INCIDENT_RECEIVER_DIRECTIONS&&r.error<.003&&(mode==="glossy"||independent||r.constantError<.003));
  return{mode,repair,pass,rows,readiness,errors,materialConsumer,hdrPixels,mapValues,expectedHdr,rt0Pixels,rt1Pixels,preExposure:capture.preExposure,scope:'actual production closest geometry+Native terminal Le+sampled receiver integration, one constant source scene; no ordinary performance or full-quality claim'};
 }finally{proto.encode=encode;envProto.encode=envEncode;drop();target?.destroy();renderer.destroy();}
}

export async function runTransportIncidentActualGpu(){return runEnclosure("lambert");}
export async function runTransportIncidentEonActualGpu(){return runEnclosure("eon");}
export async function runTransportIncidentGlossyActualGpu(){return runEnclosure("glossy");}

export async function runTransportIncidentRepairActualGpu(){return runEnclosure("repair");}

export async function runTransportIncidentIndependentActualGpu(){return runEnclosure("independent");}

export async function runTransportIncidentMirrorActualGpu(){return runEnclosure("mirror");}

/** Real camera candidate -> exact closest -> actual Native Glass -> certified
 * volume entry/exit -> actual terminal. Independent analytic slab reference
 * evaluates the *actual drawn discrete branch*, no search for good random frames. */
export async function runTransportGlassActualGpu(probeDevice){
 const variants=[['bounds',OPTICAL_PRIMARY_BOUNDS_WGSL],['tile raster',OPTICAL_PRIMARY_BOUNDS_RASTER_WGSL],['composite',OPTICAL_PRIMARY_COMPOSITE_WGSL],['glass demand',exactOpticalDemandWgsl(true,false)],['mixed demand',exactOpticalDemandWgsl(true,true)],['dispatch',EXACT_OPTICAL_DISPATCH_WGSL],...([true,false].map(initial=>[`continuation ${+initial}`,opticalContinuationWgsl(initial,true,true)]))];
 const compileErrors=[];for(const [label,code] of variants){probeDevice.pushErrorScope('validation');const module=probeDevice.createShaderModule({label,code});const info=await module.getCompilationInfo(),error=await probeDevice.popErrorScope();if(error||info.messages.some(m=>m.type==='error'))compileErrors.push({label,error:error?.message??null,messages:info.messages.filter(m=>m.type==='error').map(m=>({message:m.message,line:m.lineNum,source:code.split('\n')[m.lineNum-1]}))});}
 if(compileErrors.length)return{pass:false,reason:'actual optical shader preflight failed',compileErrors};
 const W=96,H=64,Le=[.25,.5,.75],scene=new Scene(),errors=[],readiness=[],eta=1.5;
 const renderer=new Renderer({enablePhysicalEnvironment:true,enableVsm:false,autoExposure:false,fixedExposure:1,globalIllumination:{enabled:true},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false},imageTextureKernels:await evaluationImageKernels()});
 let device,target,capture=null,armed=false;
 const proto=IncidentTransportPass.prototype,encode=proto.encode,compose=proto.compositeGlass;
 const drop=()=>{if(capture){for(const v of Object.values(capture))if(v instanceof GPUBuffer)v.destroy();capture=null;}};
 try{
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext('webgpu')});device=renderer.device;device.addEventListener('uncapturederror',e=>errors.push(e.error.message));renderer.resize(W,H);renderer.fsr3_enabled=false;renderer.bloom_enabled=false;renderer.temporal_jitter_enabled=false;
  target=device.createTexture({size:[W,H],format:'rgba8unorm',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
  scene.physical_environment.setSource('physical');scene.physical_environment.setSolarEnabled(false);scene.physical_environment.setCelestial({moonIntensity:0});scene.physical_environment.setSkyLuminanceScale(0);scene.physical_environment.setLightingDiagnostic('all',false);scene.physical_environment.weather.configure({enabled:false});
  const glass=new StandardMaterial();glass.diffuse_color.set(1,1,1,1);glass.roughness_factor=0;glass.transmission_factor=1;glass.ior_factor=eta;glass.thickness_factor=0;glass.draw_side=DrawSide.Double;configureAuthoredDeltaGlass(glass);
  scene.add(Mesh.from(new BoxGeometry(1.1,1.1,.1),glass));
  const terminal=new StandardMaterial();terminal.diffuse_color.set(...Le,1);terminal.is_unlit=true;terminal.draw_side=DrawSide.Double;scene.add(Mesh.from(new BoxGeometry(10,10,10),terminal));
  const camera=new PerspectiveCamera({aspect:W/H,near:.05,far:16});camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:0});camera.update();const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});
  proto.encode=function(input){encode.call(this,input);if(!armed)return;drop();const a=this.current;if(!a?.optical||!a.glass)throw Error('Actual glass path owner missing');const c=(src,size,offset=0)=>{const b=device.createBuffer({size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});input.command.gpu_encoder.copyBufferToBuffer(src,offset,b,0,size);return b;};
   capture={rootCapacity:a.opticalCapacity,pathCapacity:a.pathCapacity,frame:input.frameIndex,geometry:input.snapshot.support,serial:input.snapshot.opticalVolumes?.serial??null,header:c(a.optical.header,16),pathFeedback:c(a.glass.feedback,a.glass.feedback.size),bounds:c(a.glass.bounds,32),rays:c(a.optical.rays,a.opticalCapacity*48),result:c(a.radiance,a.opticalCapacity*16,a.capacity*16)};
  };
  proto.compositeGlass=function(cmd,map,hdr,response,exposure){compose.call(this,cmd,map,hdr,response,exposure);if(!capture)return;const c=(texture)=>{const b=device.createBuffer({size:4*256,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});cmd.gpu_encoder.copyTextureToBuffer({texture,origin:[W/2-2,H/2-2]},{buffer:b,bytesPerRow:256},[4,4]);return b;};capture.map=c(map);capture.hdr=c(hdr);capture.exposure=device.createBuffer({size:4,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});cmd.gpu_encoder.copyBufferToBuffer(exposure,0,capture.exposure,0,4);};
  const read=async(buffer,Ctor)=>{await buffer.mapAsync(GPUMapMode.READ);const a=new Ctor(buffer.getMappedRange().slice(0));buffer.unmap();return a;};
  await renderer.prepare(scene);armed=true;
  const deadline=performance.now()+120000;let frames=0;
  while(performance.now()<deadline&&frames<14){const prev=renderer.frame_count;renderer.render(view);await new Promise(r=>setTimeout(r,8));if(errors.length)break;if(renderer.frame_count===prev)continue;await device.queue.onSubmittedWorkDone();if(!capture?.map)continue;frames++;
   const header=Array.from(await read(capture.header,Uint32Array)),feedback=Array.from(await read(capture.pathFeedback,Uint32Array)),bounds=Array.from(await read(capture.bounds,Uint32Array));
   const statuses=Array.from(await read(capture.result,Float32Array));const counts=[0,0,0,0];for(let i=0;i<Math.min(header[0],capture.rootCapacity);i++){const status=statuses[i*4+3];if(Number.isInteger(status)&&status>=0&&status<=3)counts[status]++;}
   readiness.push({frame:capture.frame,geometry:capture.geometry,serial:capture.serial,header,feedback,bounds,rootCapacity:capture.rootCapacity,pathCapacity:capture.pathCapacity,counts});
   const overflow=feedback.filter((_,i)=>i%4===1).reduce((a,b)=>a+b,0);
   // Qualification is actual geometry/source and capacity readiness, independent
   // of Monte-Carlo branch value. This is not a beauty-frame search.
   if(capture.geometry?.scope==='global-exact-assets'&&capture.serial!==null&&header[0]>0&&header[1]===0&&overflow===0&&bounds[5]===0&&bounds[6]===0)break;
   if(frames>=14)break;drop();await new Promise(r=>setTimeout(r,120));
  }
  if(!capture?.map)return{pass:false,reason:'no actual current glass composite',readiness,errors};
  const root=await read(capture.result,Float32Array),rays=await read(capture.rays,Float32Array),map=await read(capture.map,Uint32Array),pixels=await read(capture.hdr,Uint16Array),exposure=(await read(capture.exposure,Float32Array))[0];
  const hash=x=>{x>>>=0;x^=x>>>16;x=Math.imul(x,0x7feb352d);x^=x>>>15;x=Math.imul(x,0x846ca68b);x^=x>>>16;return x>>>0;};
  const matrix=[[.627404,.329283,.043313],[.069097,.919540,.011362],[.016391,.088013,.895595]];
  const reference=(idx,d)=>{let throughput=1,inside=false,step=0;const branches=[];for(;step<8;step++){
   const ei=inside?eta:1,et=inside?1:eta,ratio=ei/et,ci=Math.abs(d[2]),st2=ratio*ratio*Math.max(0,1-ci*ci),ct=Math.sqrt(Math.max(0,1-st2)),rs=(ei*ci-et*ct)/(ei*ci+et*ct),rp=(et*ci-ei*ct)/(et*ci+ei*ct),F=st2>=1?1:.5*(rs*rs+rp*rp),r=F,t=(1-F)*ratio*ratio;
   const mass=r>0&&t>0?Math.max(1,Math.min(65535,Math.round(r/(r+t)*65536))):r>0?65536:0;const random=hash(idx^hash(capture.frame)^hash((step+0x9e3779b9)>>>0))&65535;
   if(random<mass){throughput*=r/(mass/65536);d=[d[0],d[1],-d[2]];branches.push('R');}
   else{throughput*=t/((65536-mass)/65536);d=[d[0]*ratio,d[1]*ratio,Math.sign(d[2])*ct];inside=!inside;branches.push('T');}
   if(!inside)return{rgb:Le.map(x=>x*throughput),branches};
  }return {rgb:null,branches};};
  const refs=[];for(let y=0;y<4;y++)for(let x=0;x<4;x++){
   const idx=map[y*64+x],actual=Array.from(pixels.slice(y*128+x*4,y*128+x*4+3),decodeFloat16),d=Array.from(rays.slice(idx*12+4,idx*12+7)),value=Array.from(root.slice(idx*4,idx*4+4)),expected=d.length===3?reference(idx,d):{rgb:null,branches:[]};
   const wide=expected.rgb?matrix.map(row=>row.reduce((a,b,i)=>a+b*expected.rgb[i],0)):null;
   const ok=idx<capture.rootCapacity&&value[3]===2&&expected.rgb&&expected.rgb.every((c,i)=>Math.abs(c-value[i])<.008)&&wide.every((c,i)=>Math.abs(c-actual[i]/exposure)<.01);
   refs.push({idx,actual,value,d,reference:expected,wide,ok:!!ok});
  }
  const last=readiness.at(-1);return{pass:!!last&&errors.length===0&&last.geometry?.scope==='global-exact-assets'&&last.serial!==null&&last.header[1]===0&&last.bounds[6]===0&&refs.every(r=>r.ok),readiness,refs,errors,scope:'actual glass camera candidate, exact two-interface stochastic Fresnel/throughput and true closed volume, constant unlit world; no caustic, dynamic or product claim'};
 }finally{proto.encode=encode;proto.compositeGlass=compose;drop();target?.destroy();renderer.destroy();}
}

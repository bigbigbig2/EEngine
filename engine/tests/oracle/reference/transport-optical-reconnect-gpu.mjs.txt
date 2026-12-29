import assert from "node:assert/strict";
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {Geometry} from "../../.test-dist/geometry/Geometry.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {DrawSide} from "../../.test-dist/material/enums.js";
import {TextureImage,Texture} from "../../.test-dist/texture/Texture.js";
import {GlassSecondaryTransport} from "../../.test-dist/render/lighting/GlassSecondaryTransport.js";
import {SecondaryTransport} from "../../.test-dist/render/gi/SecondaryTransport.js";
import {armCaptureOverrides,clearCaptureOverrides,captureOverrideState} from "../../.test-dist/devtools/CaptureOverrides.js";
import {GI_OPTICAL_CONNECTION_BANKS,GI_OPTICAL_CONNECTION_BYTES} from "../../.test-dist/shaders/gi/gi_optical_sample.js";
import {decodeFloat16} from "../../.test-dist/core/Float16.js";
import {evaluationImageKernels} from "./texture-fixture.mjs";
const W=96,H=64,PITCH=256*Math.ceil(W*8/256),MAX=16384;
function rect(id,w,h){
 return new Geometry({sourceId:id,indices:new Uint16Array([0,1,2,0,2,3]),attributes:[
  {semantic:"position",data:new Float32Array([-w,-h,0,w,-h,0,w,h,0,-w,h,0]),componentCount:3},
  {semantic:"normal",data:new Float32Array([0,0,1,0,0,1,0,0,1,0,0,1]),componentCount:3},
  {semantic:"uv0",data:new Float32Array([0,0,1,0,1,1,0,1]),componentCount:2}
 ]});
}
const dot=(a,b)=>a.reduce((s,x,i)=>s+x*b[i],0),sub=(a,b)=>a.map((x,i)=>x-b[i]),add=(a,b)=>a.map((x,i)=>x+b[i]),mul=(a,t)=>a.map(x=>x*t),norm=a=>mul(a,1/Math.hypot(...a)),rgb=a=>a.slice(0,3);
const close=(a,b,t=.002)=>Math.abs(a-b)<=Math.max(2e-6,t*Math.max(Math.abs(a),Math.abs(b)));
/** Independent double-precision thin-GGX continuous proposal & response,
 * using real current Native material rows; no engine WGSL reuse. */
function expected(get,bits,receiver,x,nEnd){
 const v=rgb(get(6,receiver)),g=rgb(get(7,receiver)),n=rgb(get(11,receiver)),rough=get(11,receiver)[3],etaI=get(6,receiver)[3],etaT=get(7,receiver)[3];
 const tail=get(15,receiver),base=get(9,receiver),spec=get(10,receiver),t=tail[3];
 const p=rgb(get(21,receiver)),delta=sub(x,p),d2=dot(delta,delta),l=norm(delta);
 assert.ok(dot(n,v)>0&&dot(g,v)>0&&get(18,receiver)[3]===0&&rough>0,"fixture ordinary thin source");
 assert.equal(bits(8,receiver)[3]&2,2,"fixture thin measure");
 const d=Math.max(...rgb(base)),s=Math.max(...rgb(tail))*t+Math.max(...rgb(spec));
 const hasD=d>0,hasS=t>0||spec.some(z=>z>0);
 const pd=hasD&&hasS?d/(d+s):hasD?1:0;
 const nv=dot(n,v),nl=dot(n,l),gl=dot(g,l),same=nl>0&&gl>0;
 const folded=same?l:sub(l,mul(n,2*nl)),h=norm(add(v,folded)),vh=dot(v,h),nh=dot(n,h);
 if(!(vh>0&&nh>0&&((same)||(gl<0&&nl<0))))return {p:0,f:0,j:0};
 const ci=Math.min(1,Math.abs(vh)),st2=(etaI/etaT)**2*(1-ci*ci),ct=Math.sqrt(Math.max(0,1-st2));
 const fr=st2>=1?1:.5*(((etaI*ci-etaT*ct)/(etaI*ci+etaT*ct))**2+((etaT*ci-etaI*ct)/(etaT*ci+etaI*ct))**2);
 const a=rough*rough,a2=a*a,tan=sub(h,mul(n,nh)),D=a2/(Math.PI*(dot(tan,tan)+a2*nh*nh)**2);
 const total=fr+(1-fr)*t,pr=fr/total,pt=(1-fr)*t/total;
 const pdf=same?pd*nl/Math.PI+(1-pd)*pr*D*nh/(4*vh):(1-pd)*pt*D*nh/(4*vh);
 const lambda=c=>.5*(Math.sqrt(1+a2*Math.max(1/(c*c)-1,0))-1);
 const G1=(hh,dd)=>dd!==0&&hh/dd>0?1/(1+lambda(Math.abs(dd))):0;
 const G=G1(vh,nv)*G1(dot(l,h),nl);
 const value=same?fr*D*G/(4*nv):(1-fr)*t*D*G/(4*nv);
 const jac=Math.abs(dot(nEnd,l))/d2;
 return {p:pdf*jac,f:value*jac,j:jac,same,pd,tint:rgb(tail)};
}
export async function runTransportOpticalReconnectGpu(){
 const renderer=new Renderer({imageTextureKernels:await evaluationImageKernels(),enableVsm:true,autoExposure:false,fixedExposure:1,
  globalIllumination:{enabled:false},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false}});
 const oldGlass=GlassSecondaryTransport.prototype.encode,oldSecondary=SecondaryTransport.prototype.encode;
 let device,create,compileAsync,target,read,metaRead,tileRead,hdrRead,captured=0,last=null,active=false;const errors=[];const witness={glassAttempts:0,secondaryAttempts:0,requestGuide:0,requestConnection:0,actualGuide:0,actualConnection:0,lastContext:null,lastSecondary:null,pipelines:{}};
 try{
   armCaptureOverrides(["candidate.transport-optical-reconnect"]);
   await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});device=renderer.device;
   device.addEventListener("uncapturederror",e=>errors.push(e.error.message));
   create=device.createTexture;device.createTexture=function(d){return create.call(this,{...d,usage:d.usage|GPUTextureUsage.COPY_SRC});};
   compileAsync=device.createComputePipelineAsync;device.createComputePipelineAsync=function(d){
     const p=compileAsync.call(this,d);if(String(d.label).toLowerCase().includes("connection")){
       const row=witness.pipelines[d.label]??={attempts:0,ready:0,failures:[]};row.attempts++;p.then(()=>row.ready++,e=>row.failures.push(String(e?.message??e)));
     }return p;
   };
   read=device.createBuffer({size:MAX*GI_OPTICAL_CONNECTION_BYTES,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
   metaRead=device.createBuffer({size:64,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
   tileRead=device.createBuffer({size:W*H*4,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
   hdrRead=device.createBuffer({size:PITCH*H,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
   SecondaryTransport.prototype.encode=function(cmd,input,scratch){
     const result=oldSecondary.call(this,cmd,active?{...input,frameIndex:23}:input,scratch);
     if(active){witness.secondaryAttempts++;witness.requestGuide+=Number(input.requestOpticalSamples===true);witness.requestConnection+=Number(input.requestOpticalConnection===true);witness.actualGuide+=Number(result.opticalSamples===true);witness.actualConnection+=Number(result.opticalConnection===true);witness.lastSecondary={reason:result.reason,encoded:result.encoded,guide:input.requestOpticalSamples,request:input.requestOpticalConnection,actual:result.opticalConnection};}return result;
   };
   GlassSecondaryTransport.prototype.encode=function(input,...args){
     const ctx=args[0],q0=ctx.worldQuery?.query,m0=ctx.worldQuery?.fullMaterials?.materials;
     witness.glassAttempts++;witness.lastContext={candidate:captureOverrideState(),motion:!!input.opticalVirtualMotionOut,revert:input.revertOpticalVmotion,sourceCurrent:ctx.currentAuthoredOpticalContent,cache:!!ctx.cache,physical:!!ctx.physical,direct:ctx.directEnvironment,environment:ctx.environmentSource,medium:ctx.mediumEnabled,fog:ctx.fog?.enabled,wind:q0?.hasWindGeometry,missing:q0?.hasMissingSubtrees,alpha:q0?.hasAlphaTestedGeometry,vt:m0?.virtual,secondaryVt:m0?.secondaryVirtual,height:m0?.hasSourceHeight};
     active=true;let ok;try{ok=oldGlass.call(this,input,...args);}finally{active=false;}
     const q=this.lastOpticalConnectionReceipt;if(!ok||!q||q.commandId!==input.command.id)return ok;
     assert.equal(input.width,W);assert.equal(input.height,H);assert.ok(q.logicalCount<=MAX&&this.tiles.size<=tileRead.size);
     const enc=input.command.gpu_encoder;
     enc.copyBufferToBuffer(q.guide,0,read,0,q.logicalCount*GI_OPTICAL_CONNECTION_BYTES);
     enc.copyBufferToBuffer(q.args,0,metaRead,0,16);enc.copyBufferToBuffer(q.originalArgs,0,metaRead,16,16);
     enc.copyBufferToBuffer(q.frontier,0,metaRead,32,16);enc.copyBufferToBuffer(this.count,0,metaRead,48,16);
     enc.copyBufferToBuffer(this.tiles,0,tileRead,0,this.tiles.size);
     enc.copyTextureToBuffer({texture:input.outputHdr},{buffer:hdrRead,bytesPerRow:PITCH},[W,H]);
     last={lanes:q.logicalCount,preExposure:input.preExposure};captured++;return ok;
   };
   renderer.resize(W,H);renderer.bloom_enabled=false;renderer.fsr3_enabled=false;renderer.temporal_jitter_enabled=false;renderer.setToneMapping("neutral");
   target=device.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
   const scene=new Scene();scene.physical_environment.setSource("authored");scene.physical_environment.setSolarEnabled(false);
   const black=new TextureImage();black.width=black.height=8;black.depth=1;black.data_type="float32";black.color_space=2;
   const pixels=new Float32Array(8*8*4);for(let i=0;i<64;i++)pixels[i*4+3]=1;black.source=pixels.buffer;scene.lights.environment=Texture.from(black);
   const pane=new StandardMaterial();pane.diffuse_color.set(1,1,1,1);pane.draw_side=DrawSide.Double;pane.metallic_factor=0;pane.roughness_factor=.30;pane.transmission_factor=1;pane.ior_factor=1.5;pane.thickness_factor=0;
   const glass=Mesh.from(rect("reciprocal-actual-thin-glass",1.4,1.1),pane);scene.add(glass);
   const unlit=(id,x,z,w,h,color)=>{const m=new StandardMaterial();m.is_unlit=true;m.diffuse_color.set(...color,1);m.draw_side=DrawSide.Double;const mesh=Mesh.from(rect(id,w,h),m);mesh.position.set(x,0,z);mesh.castShadow=false;scene.add(mesh);return mesh;};
   unlit("reciprocal-actual-red-endpoint",-1.6,-.8,1.6,2.6,[1,.22,.13]);
   unlit("reciprocal-actual-blue-endpoint",1.6,-.8,1.6,2.6,[.15,.42,1]);
   unlit("reciprocal-actual-blocking-blade",.025,-.28,.035,2.2,[0,0,0]);
   const camera=new PerspectiveCamera({aspect:W/H,fov:35,near:.05,far:30});camera.position.set(0,0,2);camera.lookAt({x:0,y:0,z:0});camera.update();
   const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:false});await renderer.prepare(scene);
   const results=[];
   for(let phase=0;phase<2;phase++){
     if(phase===1){camera.position.set(.075,0,2);camera.lookAt({x:.075,y:0,z:0});camera.update();}
     const deadline=performance.now()+70000;let result=null;
     while(performance.now()<deadline){
       const c=captured,frame=renderer.frame_count;
       while(renderer.frame_count===frame&&performance.now()<deadline){renderer.render(view);await new Promise(r=>setTimeout(r,4));}
       await device.queue.onSubmittedWorkDone();assert.equal(errors.length,0,errors.join(";"));if(captured===c)continue;
       const buffers=[read,metaRead,tileRead,hdrRead];await Promise.all(buffers.map(b=>b.mapAsync(GPUMapMode.READ)));
       const n=last.lanes,raw=read.getMappedRange(0,n*GI_OPTICAL_CONNECTION_BYTES).slice(0),f=new Float32Array(raw),u=new Uint32Array(raw);
       const m=Array.from(new Uint32Array(metaRead.getMappedRange())),tiles=new Uint32Array(tileRead.getMappedRange().slice(0)),hdr=new DataView(hdrRead.getMappedRange().slice(0));
       for(const b of buffers)b.unmap();
       const actual=m[7],queryCount=m[3],frontier=m[11],freshDemand=m[12];
       if(actual===0||queryCount===0||frontier!==0||actual!==freshDemand){continue;}
       const get=(bank,i)=>Array.from(f.slice((bank*n+i)*4,(bank*n+i+1)*4));
       const bits=(bank,i)=>Array.from(u.slice((bank*n+i)*4,(bank*n+i+1)*4));
       let primary=0,endpoints=0,supported=0,blocked=0,uncertain=0,expectedRaw=0,changed=0;
       let maxPdfRel=0,maxCrossRel=0,maxHdr=0,sourceUnknown=0,terminalColorCases=0;const reasons={};
       const epssum=(a,b)=>{const q=Math.max(a,b);return a/q/(a/q+b/q);};
       for(let i=0;i<actual;i++){
         const rawI=get(27,i),actualI=get(0,i),j=i^1;const pri=(bits(8,i)[3]&1)!==0,other=j<actual&&(bits(8,j)[3]&1)!==0;
         if(pri)primary++;if(pri&&rawI[3]!==2)sourceUnknown++;
         const e=get(24,i)[3]===1,ej=j<actual&&get(24,j)[3]===1,cross=get(26,i),crossJ=j<actual?get(26,j):[0,0,0,0],reason=bits(28,i)[3];
         if(reason)reasons[reason]=(reasons[reason]??0)+1;
         if(e){
           endpoints++;
           const x=rgb(get(4,i)),p=rgb(get(21,i)),normal=rgb(get(23,i)),d=sub(x,p),D2=dot(d,d);
           const pdf=get(2,i)[3],own=get(22,i)[3],ex=pdf*Math.abs(dot(normal,norm(d)))/D2;
           maxPdfRel=Math.max(maxPdfRel,Math.abs(own-ex)/Math.max(1e-6,ex));
           assert.ok(close(own,ex,.003),"actual canonical PDF area conversion "+JSON.stringify({i,own,ex}));
         }
         if(cross[3]>0){
           supported++;assert.equal(reason,1);assert.ok(e&&other);
           const source=bits(5,i),q=bits(28,i);assert.equal(q[0],1);assert.equal(q[1],source[0]);assert.equal(q[2],source[3]);
           const ex=expected(get,bits,j,rgb(get(4,i)),rgb(get(23,i)));
           maxCrossRel=Math.max(maxCrossRel,Math.abs(cross[3]-ex.p)/Math.max(1e-6,ex.p));
           assert.ok(close(cross[3],ex.p,.003),"actual reciprocal physical PDF/Jacobian "+JSON.stringify({i,cross,ex}));
           if(ex.pd===0){
             const Le=rgb(get(22,i)),tint=ex.same?[1,1,1]:ex.tint,expectedF=Le.map((z,k)=>z*tint[k]*ex.f);
             assert.ok(expectedF.every((z,k)=>close(cross[k],z,.004)),"current exact endpoint radiance and reciprocal BSDF "+JSON.stringify({i,cross,expectedF}));
             terminalColorCases++;
           }
         }
         if(reason===2&&bits(28,i)[0]===1&&bits(28,i)[1]!==bits(5,i)[0])blocked++;
         if(cross[3]<0)uncertain++;
         let value=rgb(rawI);
         if(pri&&other&&rawI[3]===2&&get(27,j)[3]===2&&cross[3]>=0&&crossJ[3]>=0){
           if(e&&cross[3]>0)value=add(rgb(get(3,i)),mul(rgb(get(24,i)),epssum(get(22,i)[3],cross[3])));
           if(ej&&crossJ[3]>0)value=add(value,mul(rgb(crossJ),1/(get(22,j)[3]+crossJ[3])));
         }
         assert.equal(actualI[3],rawI[3]);assert.ok(value.every((x,k)=>close(actualI[k],x,4e-6)),"same-current reciprocal estimator output "+JSON.stringify({i,value,actualI}));
         if(rawI[3]===2){expectedRaw++;changed+=Number(actualI.some((x,k)=>x!==rawI[k]));
           const packed=tiles[i],px=packed&65535,py=packed>>>16;
           if(px<W&&py<H){const off=py*PITCH+px*8;for(let k=0;k<3;k++){
             const actualHdr=decodeFloat16(hdr.getUint16(off+2*k,true)),expectedHdr=actualI[k]*last.preExposure;
             maxHdr=Math.max(maxHdr,Math.abs(actualHdr-expectedHdr));assert.ok(close(actualHdr,expectedHdr,.0015),"actual candidate consumed by Glass HDR");
           }}
         }
       }
       assert.ok(primary>1000&&endpoints>500&&supported>300&&changed>100&&terminalColorCases>200,JSON.stringify({primary,endpoints,supported,changed,terminalColorCases,reasons}));
       assert.equal(sourceUnknown,0,"actual narrow source complete");assert.equal(uncertain,0,"actual reciprocal query qualification");
       result={phase,logical:n,actual,frontier,queryCount,primary,endpoints,supported,blocked,uncertain,sourceUnknown,changed,expectedRaw,terminalColorCases,maxPdfRel,maxCrossRel,maxHdr,reasons};break;
     }
     assert.ok(result,"actual current reciprocal product unavailable "+JSON.stringify({phase,captured,last,errors,witness,frames:renderer.frame_count}));results.push(result);
   }
   assert.ok(results.some(r=>r.blocked>0),"actual nearer competing source must zero the reciprocal proposal");
   return {ok:true,scope:"actual current reciprocal one-segment continuous thin Glass terminal emitter subdomain; independent double GGX/area PDF, real competing-source visibility, balance and actual HDR; two camera states; fresh paths retained, not a performance claim",results};
 }finally{
   clearCaptureOverrides();GlassSecondaryTransport.prototype.encode=oldGlass;SecondaryTransport.prototype.encode=oldSecondary;
   if(device&&create)device.createTexture=create;if(device&&compileAsync)device.createComputePipelineAsync=compileAsync;for(const b of [read,metaRead,tileRead,hdrRead])b?.destroy();target?.destroy();renderer.destroy();
 }
}

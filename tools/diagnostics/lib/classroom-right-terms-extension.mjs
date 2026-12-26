import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
const hash=x=>createHash("sha256").update(x).digest("hex");
// Called ONLY from an already-authorized, ready Classroom single-frame capture.
// Does not launch a browser, rebuild, change scene/camera, or run another scene.
export async function captureClassroomRightOpeningTerms(session,captureChannels,outDir,guard=()=>{}){
 fs.mkdirSync(outDir,{recursive:true});
 const roi={x:1280,y:0,width:640,height:1080};
 const receipt={protocol:"classroom-right-opening-same-frame-v1",roi,terms:{},geometry:{},raw:{},qualification:"INVALID"};
 guard(); await session.ecp("session","pause");
 await session.ecp("visual","set_lighting_terms",{on:true});
 try{
  const raw=await session.page.evaluate(async()=>{
   const b=globalThis.__EENGINE_ECP__,r=b.renderer,device=r.device,deadline=performance.now()+30000;
   const stageRows=[80,140,200,320,440,560,620,740,860,980],x0=800,nx=160;
   let records=null,prep=null,vis=null,params=null,sourceIdentity=null,attemptIndex=0;
   const eProto=GPUCommandEncoder.prototype,old=Object.getOwnPropertyDescriptor(eProto,"beginComputePass"),begin=eProto.beginComputePass;
   const owner=()=>r._defaultViewState.surface.deferredLighting;
   const copyReq=(encoder,what)=>{
    const o=owner(),buf=o.megaV2RayReqBuffer;if(!buf)return null;
    const quad=buf.label.includes("quad-res"),half=r._defaultViewState,halfW=Math.ceil(half.width/2),sampleH=quad?Math.ceil(half.height/2):half.height;
    if(half.width!==1920||half.height!==1080||(!quad&&!buf.label.includes("half-res"))||buf.size!==halfW*sampleH*16||!(buf.usage&GPUBufferUsage.COPY_SRC))throw Error("unexpected active MegaLights request ABI/grid "+JSON.stringify({label:buf.label,size:buf.size,width:half.width,height:half.height,halfW,sampleH}));
    const ys=[...new Set(stageRows.flatMap(y=>[y-2,y-1,y,y+1].map(v=>quad?Math.floor(v/2):v)))].filter(y=>y>=0&&y<sampleH);
    const extent=nx*16,stage=device.createBuffer({size:ys.length*extent,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ,label:"Classroom ROI actual "+what});
    for(let i=0;i<ys.length;i++)encoder.copyBufferToBuffer(buf,(ys[i]*halfW+x0)*16,stage,i*extent,extent);
    const out={stage,quad,halfW,sampleH,ys,x0,nx,sourceLabel:buf.label,sourceBytes:buf.size};
    return out;
   };
   eProto.beginComputePass=function(d,...args){
    if(d?.label==="MegaLights/ShadeLitStoch"&&prep&&!vis)vis=copyReq(this,"preShade actual visibility");
    const pass=begin.call(this,d,...args);
    if(d?.label==="MegaLights/PrepAndDirect"){
      const enc=this,endDescriptor=Object.getOwnPropertyDescriptor(pass,"end"),end=pass.end;
      pass.end=function(...a){try{const result=end.apply(this,a);
       if(!prep){
        prep=copyReq(enc,"postPrep actual sample");
        params=Array.from(new Uint32Array(owner().megaV2ParamsData.slice(0)));
        const contexts=[...r._environments.contexts.values()];
        if(contexts.length===1){
         const lights=contexts[0].lights,ids=Array.from(lights.activeLocalLightIds);
         sourceIdentity={activeIds:ids,records:ids.map(id=>{const kind=id>>>24,slot=id&0xffffff,table=kind===2?lights.rectAreaLights:kind===1?lights.spotLights:lights.pointLights;return{id,kind,slot,record:table.get(slot)};})};
        }
       }
       return result;}finally{if(endDescriptor)Object.defineProperty(this,"end",endDescriptor);else delete this.end;}};
    }
    return pass;
   };
   const read=async x=>{
    if(!x)return null;await x.stage.mapAsync(GPUMapMode.READ);const a=Array.from(new Uint32Array(x.stage.getMappedRange().slice(0)));x.stage.unmap();x.stage.destroy();const {stage,...meta}=x;return{...meta,words:a};
   };
   try{
    for(;;){
     prep=vis=null;params=null;sourceIdentity=null;
     const before=r.frameSubmissionEvidence()?.renderedFrameCount??0;
     await b.invoke("session","step",{count:1,dt:1/60});
     const after=r.frameSubmissionEvidence()?.renderedFrameCount??0;
     await device.queue.onSubmittedWorkDone();
     const audit=r.inspectAuditProducts(),terms=audit?.surface?.deferredLightingAudit?.lightingTerms;
     if(after===before+1&&prep&&vis&&terms&&terms.width===1920&&terms.height===1080){
       if(!sourceIdentity?.activeIds?.length||!Number.isInteger(terms.frame))throw Error("missing actual source/lighting serial publication");
       if(prep.sourceLabel!==vis.sourceLabel||prep.sourceBytes!==vis.sourceBytes||prep.ys.join(",")!==vis.ys.join(","))throw Error("mixed MegaLights request grid");
       const start=await read(prep),shadow=await read(vis);prep=vis=null;
       // Read actual Native winner attachments, crop only right opening.
       const enc=device.createCommandEncoder(),gb=audit.surface.deferredGbuf,geoCopies=[];
       const fullYS=[...new Set(start.ys.flatMap(y=>start.quad?[2*y,2*y+1]:[y]))].filter(y=>y<1080),gx=start.x0*2,gw=start.nx*2;
       if(!gb)throw Error("Native GBuffer missing");
       for(const [name,t,bpp] of [["rt0",gb.rt0,4],["rt1",gb.rt1,4],["rt2",gb.rt2,8]]){
        if(!(t.usage&GPUTextureUsage.COPY_SRC))throw Error("actual winner attachment not COPY_SRC "+name);
        const pitch=Math.ceil(gw*bpp/256)*256,stage=device.createBuffer({size:pitch*fullYS.length,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
        for(let yi=0;yi<fullYS.length;yi++)enc.copyTextureToBuffer({texture:t,origin:{x:gx,y:fullYS[yi]}},{buffer:stage,offset:yi*pitch,bytesPerRow:pitch,rowsPerImage:1},{width:gw,height:1,depthOrArrayLayers:1});
        geoCopies.push({name,stage,pitch,bpp,format:t.format});
       }
       device.queue.submit([enc.finish()]);await device.queue.onSubmittedWorkDone();
       const geometry={};for(const c of geoCopies){
        await c.stage.mapAsync(GPUMapMode.READ);const inBytes=new Uint8Array(c.stage.getMappedRange()),outBytes=new Uint8Array(gw*fullYS.length*c.bpp);
        for(let y=0;y<fullYS.length;y++)outBytes.set(inBytes.subarray(y*c.pitch,y*c.pitch+gw*c.bpp),y*gw*c.bpp);
        c.stage.unmap();c.stage.destroy();geometry[c.name]={format:c.format,x0:gx,width:gw,rows:fullYS,words:Array.from(new Uint32Array(outBytes.buffer))};
       }
       const {buffer,...route}=owner().lastAuditProducts.directDemand;
       return {viewFrame:audit.frameIndex,lightingSerial:terms.frame,renderedFrameCount:after,params,sourceIdentity,start,shadow,geometry,route,submission:r.frameSubmissionEvidence(),actualGraph:r.mainFrameGraphEvidence()?.program?.stages};
     }
     if(prep){prep.stage.destroy();prep=null;}if(vis){vis.stage.destroy();vis=null;}
     if(performance.now()>deadline)throw Error("no actual Classroom term+MegaLights same-frame publication");
     attemptIndex++;
     await r.waitForPendingPipelines();
     await new Promise(x=>setTimeout(x,50));
    }
   }finally{if(old)Object.defineProperty(eProto,"beginComputePass",old);else delete eProto.beginComputePass;}
  });
  const {start,shadow,route,geometry,...rest}=raw;receipt.actual={...rest,route};
  for(const [name,g] of Object.entries(geometry)){
   const buf=Buffer.from(Uint32Array.from(g.words).buffer),file=name+".u32";fs.writeFileSync(path.join(outDir,file),buf);
   receipt.geometry[name]={path:file,format:g.format,x0:g.x0,width:g.width,rows:g.rows,bytes:buf.length,sha256:hash(buf)};
  }
  for(const [phase,x] of [["prep",start],["visibility",shadow]]){
   const {words,...meta}=x,buf=Buffer.from(Uint32Array.from(words).buffer),name=phase+".u32";
   fs.writeFileSync(path.join(outDir,name),buf);receipt.raw[phase]={...meta,path:name,bytes:buf.length,sha256:hash(buf)};
  }
  // Existing actual ECP channels. Read one at a time, crop only ROI, no additional frames.
  const names=["term_total","term_emit","term_sun","term_sun_diff","term_sun_spec","term_local","term_local_diff","term_local_spec","term_diff_ind","term_spec_ind","term_env_diff","term_gi_diff","term_env_spec","term_gi_spec","instance_id"];
  for(const name of names){guard();
   const c=(await captureChannels(session,[name],{float32:false}))[name];
   if(!c?.available){receipt.terms[name]={available:false,meta:c?.meta};continue;}
   if(c.width!==1920||c.height!==1080||c.meta?.viewFrame!==raw.viewFrame)throw Error("stale term "+name+" "+JSON.stringify(c.meta));
   if(name.startsWith("term_")&&c.meta?.lightingSerial!==raw.lightingSerial)throw Error("lighting serial mismatch "+name);
   const data=c.words??c.data,stride=data.length/(c.width*c.height),crop=c.words?new Uint32Array(roi.width*roi.height*stride):new Float32Array(roi.width*roi.height*stride);
   for(let y=0;y<roi.height;y++)crop.set(data.subarray(((y+roi.y)*c.width+roi.x)*stride,((y+roi.y)*c.width+roi.x+roi.width)*stride),y*roi.width*stride);
   const buf=Buffer.from(crop.buffer),filename=name+(c.words?".u32":".f32");fs.writeFileSync(path.join(outDir,filename),buf);
   receipt.terms[name]={available:true,stride,meta:c.meta,path:filename,bytes:buf.length,sha256:hash(buf)};
  }
  for(const name of ["term_total","term_sun","term_local","term_diff_ind","term_spec_ind","instance_id"])if(!receipt.terms[name]?.available)throw Error("required actual channel missing "+name);
  guard(); receipt.qualification="ACTUAL_SAME_FRAME_RIGHT_OPENING_TERM_AND_SELECTED_SOURCE";
  return receipt;
 }finally{
  await session.ecp("visual","set_lighting_terms",{on:false}).catch(()=>{});
  fs.writeFileSync(path.join(outDir,"receipt.json"),JSON.stringify(receipt,null,2));
 }
}

/** R2.18: actual event F0 versus same-current-sample reset F0.
 * Only the oracle injects a fixed STBN phase and comparative reset. The GPU
 * readback pass samples the real production buffers before aliasing, including
 * ID, depth, raw/history RGB, N_eff, and the actual resolved mask. */
import {Renderer} from "../../.test-dist/render/pipeline/RendererCore.js";
import {Scene} from "../../.test-dist/scene/Scene.js";
import {PerspectiveCamera} from "../../.test-dist/camera/PerspectiveCamera.js";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {BoxGeometry} from "../../.test-dist/geometry/BoxGeometry.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {TransparencyMode} from "../../.test-dist/material/enums.js";
import {decodeFloat16} from "../../.test-dist/core/Float16.js";
import {NATIVE_TEMPORAL_SEED_VIEW_WGSL} from "../../.test-dist/gpu/FinalPixelAbi.js";
import {GPU_INSTANCE_RECORD_STRIDE,GPU_INSTANCE_RECORD_OFFSETS} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {setLightingTermsCapture} from "../../.test-dist/devtools/LightingTermsCapture.js";
const W=256,H=192,N=W*H,S=12,PHASE=17;
const check=(ok,msg)=>{if(!ok)throw new Error(msg);};
const read=async(dev,b,bytes=b.size)=>{
 const out=dev.createBuffer({size:bytes,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
 const c=dev.createCommandEncoder();c.copyBufferToBuffer(b,0,out,0,bytes);dev.queue.submit([c.finish()]);
 await out.mapAsync(GPUMapMode.READ);const x=out.getMappedRange().slice(0);out.unmap();out.destroy();return x;
};
const rgb=w=>[w&255,(w>>>8)&255,(w>>>16)&255].map(x=>x/255);
const d3=(a,b)=>Math.max(...a.map((x,i)=>Math.abs(x-b[i])));
const vis=w=>decodeFloat16(w&0x7fff);
const neff=w=>(w>>>26)/4;
const hist=w=>(w&4095)/4095;
const sun=(terms,i)=>[terms[i*15+1]>>>16,terms[i*15+2]&65535,terms[i*15+2]>>>16].map(decodeFloat16);
const attributed=(terms,i)=>decodeFloat16(terms[i*15+7]>>>16)>.5;
const PIXEL_WGSL=NATIVE_TEMPORAL_SEED_VIEW_WGSL+[
 "@group(0) @binding(0) var<storage,read> raw:array<u32>;",
 "@group(0) @binding(1) var<storage,read> raw_t:array<u32>;",
 "@group(0) @binding(2) var<storage,read> history:array<u32>;",
 "@group(0) @binding(3) var<storage,read> history_t:array<u32>;",
 "@group(0) @binding(4) var<storage,read> tiles:array<u32>;",
 "@group(0) @binding(5) var<storage,read_write> dst:array<u32>;",
 "@group(0) @binding(6) var cz:texture_depth_2d;",
 "@group(0) @binding(7) var pz:texture_depth_2d;",
 "@group(0) @binding(8) var ci:texture_2d<u32>;",
 "@group(0) @binding(9) var pi:texture_2d<u32>;",
 "@group(0) @binding(10) var mask:texture_2d<f32>;",
 "@group(0) @binding(11) var<uniform> seed:NativeTemporalSeedView;",
 "@group(0) @binding(12) var<uniform> cfg:vec4u;",
 "@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g:vec3u){",
 " let dims=vec2u(cfg.x,cfg.y);if(any(g.xy>=dims)){return;}",
 " let p=vec2i(g.xy);let i=g.y*dims.x+g.x;let o=i*12u;",
 " let t=(g.y>>3u)*((dims.x+7u)>>3u)+(g.x>>3u);",
 " let tf=tiles[t];let ht=tiles[(1u+cfg.z)*cfg.w+t];",
 " let z=textureLoad(cz,p,0);let id=textureLoad(ci,p,0).x;",
 " dst[o]=raw[i];dst[o+1u]=select(0xffffffffu,raw_t[i],(tf&64u)!=0u&&raw_t[i]!=0u);",
 " dst[o+2u]=history[i];dst[o+3u]=select(0xffffffffu,history_t[i],(ht&4u)!=0u&&history_t[i]!=0u);",
 " dst[o+4u]=id;dst[o+5u]=bitcast<u32>(z);dst[o+6u]=textureLoad(pi,p,0).x;dst[o+7u]=bitcast<u32>(textureLoad(pz,p,0));",
 " dst[o+8u]=pack4x8unorm(textureLoad(mask,p,0));dst[o+9u]=tf;dst[o+10u]=ht;",
 " var count=0u;var in_prev=false;let ndc=vec4f((vec2f(g.xy)+.5)/vec2f(dims)*vec2f(2,-2)+vec2f(-1,1),z,1);",
 " let w=dot(seed.curr_inv_proj_row3,ndc);if(abs(w)>1e-12){let clip=(seed.prev_clip_from_curr_ndc*ndc)/w;",
 " if(clip.w>1e-6&&clip.z>=0&&clip.z<=clip.w){let uv=(clip.xy/clip.w*vec2f(.5,-.5)+.5)*vec2f(dims)-.5;",
 " in_prev=all(uv>=vec2f(-.5))&&all(uv<vec2f(dims)-.5);if(in_prev){let base=vec2i(floor(uv));let rz=clip.z/clip.w;",
 " for(var y=0;y<2;y++){for(var x=0;x<2;x++){let q=clamp(base+vec2i(x,y),vec2i(0),vec2i(dims)-1);let d=textureLoad(pz,q,0);",
 " if(textureLoad(pi,q,0).x==id&&d>0&&abs(d-rz)/max(rz,1e-5)<.035){count++;}}}}}}",
 " dst[o+11u]=count|select(0u,8u,in_prev);",
 "}"
].join("\n");

function analyze(name,a,b,c){
 const r={name,actualF0:b.route,resetF0:c.route,matching:0,rawMismatch:0,identityDepthMismatch:0,repeatRawMismatch:0,repeatIDMismatch:0,repeatMaskMismatch:0,rawTintChanged:0,rawTintedBefore:0,rawTintedNow:0,pending:0,
  baselineChanged:0,brightToDark:0,darkToBright:0,gbOnly:0,firstReveal:0,rodStop:0,stableNonreset:0,stableHistory:0,
  groups:{},examples:[]};
 const rec=(key,i)=>{
  const g=r.groups[key]??={n:0,maskMae:0,maskMax:0,maskGt32:0,historyMax:0,rgbHistoryMax:0,nonUnitWeight:0,sunMae:0,sunMax:0,consumed:0,consumedDelta:0};
  const j=i*S,dm=d3(rgb(b.u[j+8]),rgb(b.ref[j+8])),dh=Math.abs(hist(b.u[j+2])-hist(b.ref[j+2])),
   dt=d3(rgb(b.u[j+3]),rgb(b.ref[j+3])),ds=d3(sun(b.terms,i),sun(c.terms,i));
  g.n++;g.maskMae+=dm;g.maskMax=Math.max(g.maskMax,dm);g.maskGt32+=Number(dm>32/255);g.historyMax=Math.max(g.historyMax,dh);
  g.rgbHistoryMax=Math.max(g.rgbHistoryMax,dt);g.nonUnitWeight+=Number(neff(b.u[j+2])>1.01);
  if(b.u[j]===c.u[j]&&b.u[j+1]===c.u[j+1]&&b.u[j+4]===c.u[j+4]&&b.u[j+5]===c.u[j+5]&&b.ref[j+8]===c.u[j+8]&&attributed(b.terms,i)&&attributed(c.terms,i)){g.consumed++;g.sunMae+=ds;g.sunMax=Math.max(g.sunMax,ds);g.consumedDelta+=Number(ds>.001);}
  if(dm>.08&&r.examples.length<12)r.examples.push({key,x:i%W,y:Math.floor(i/W),prior:rgb(a.u[j+8]),F0:rgb(b.u[j+8]),reset:rgb(b.ref[j+8]),raw:rgb(b.u[j+1]),acc:rgb(b.u[j+3]),n:neff(b.u[j+2]),id:b.u[j+4],z:b.f[j+5],prevId:b.u[j+6],prevZ:b.f[j+7],reproj:b.u[j+11],sun:sun(b.terms,i),resetSun:sun(c.terms,i)});
 };
 for(let i=0;i<N;i++){
  const j=i*S;if(!b.u[j+4]||b.f[j+5]<=0)continue;
  if(b.u[j+4]!==b.ref[j+4]||b.u[j+5]!==b.ref[j+5]){r.identityDepthMismatch++;continue;}
  if(b.u[j]!==b.ref[j]||b.u[j+1]!==b.ref[j+1]){r.rawMismatch++;continue;}
  if(b.u[j]!==c.u[j]||b.u[j+1]!==c.u[j+1])r.repeatRawMismatch++;
  if(b.u[j+4]!==c.u[j+4]||b.u[j+5]!==c.u[j+5])r.repeatIDMismatch++;
  if(b.ref[j+8]!==c.u[j+8])r.repeatMaskMismatch++;
  if((b.u[j]&0x80000000)!==0){r.pending++;continue;}
  r.matching++;
  const same=a.u[j+4]===b.u[j+4]&&Math.abs(a.f[j+5]-b.f[j+5])/Math.max(1e-6,b.f[j+5])<.001;
  const changed=Math.abs(vis(a.u[j])-vis(b.u[j]))>.5;
  const ta=rgb(a.u[j+1]),tb=rgb(b.u[j+1]);
  if(d3(ta,[1,1,1])>.03)r.rawTintedBefore++;if(d3(tb,[1,1,1])>.03)r.rawTintedNow++;if(d3(ta,tb)>.03)r.rawTintChanged++;
  const gb=same&&Math.abs(ta[0]-tb[0])<=1/255&&Math.max(Math.abs(ta[1]-tb[1]),Math.abs(ta[2]-tb[2]))>.12&&Math.abs(vis(a.u[j])-vis(b.u[j]))<.01&&vis(b.u[j])>.25;
  const reveal=name.startsWith("camera-reveal")&&(b.u[j+11]&7)===0;
  if(same&&changed&&!name.startsWith("camera-reveal")){r.baselineChanged++;const k=vis(b.u[j])<.1?"brightToDark":vis(b.u[j])>.9?"darkToBright":null;
   if(k){r[k]++;rec(k,i);const x=i%W,y=Math.floor(i/W);
    rec(x%8===0||x%8===7||y%8===0||y%8===7?"haloBoundary":"haloInterior",i);
   }
  }
  if(gb){r.gbOnly++;rec("gbOnly",i);}
  if(reveal){r.firstReveal++;rec("firstReveal",i);rec(((b.u[j+9]>>2)&3)===0?"firstRevealUnknown":"firstRevealCertified",i);}
  if(name==="rod-stop"&&same&&changed){r.rodStop++;rec("rodStop",i);}
  if(same&&!changed&&!gb&&b.u[j]===a.u[j]&&d3(ta,tb)===0&&neff(b.u[j+2])>1.01){r.stableHistory++;if(neff(b.ref[j+2])<=1.01)r.stableNonreset++;}
 }
 for(const g of Object.values(r.groups)){g.maskMae/=g.n;g.sunMae/=Math.max(1,g.consumed);}
 return r;
}
export async function runR218SolarFirstExposureGpu(options={}){
 const giEnabled=options.giEnabled===true;
 const renderer=new Renderer({enableVsm:true,enablePhysicalEnvironment:true,autoExposure:false,fixedExposure:1,vsmResourceBudget:{atlasMiB:64},
  globalIllumination:{enabled:giEnabled},ambientOcclusion:{enabled:false},screenSpaceReflections:{enabled:false}});
 const errs=[]; let target,out,outRef,cfg,refMask;const refBuffers=new Map();
 try{
  setLightingTermsCapture(true);
  await renderer.initialize({context:new OffscreenCanvas(W,H).getContext("webgpu")});
  const dev=renderer.device;dev.addEventListener("uncapturederror",e=>errs.push(e.error.message));
  renderer.resize(W,H);renderer.fsr3_enabled=true;renderer.bloom_enabled=false;renderer.temporal_jitter_enabled=false;
  renderer.setVsmSettings({filterMode:"stable-pcf",dirtyPageBudget:48,adaptiveDirtyPageBudget:false,lightSize:2});
  target=dev.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC|GPUTextureUsage.TEXTURE_BINDING});
  out=dev.createBuffer({size:N*S*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
  cfg=dev.createBuffer({size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
  outRef=dev.createBuffer({size:N*S*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
  refMask=dev.createTexture({size:[W,H],format:"rgba8unorm",usage:GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.TEXTURE_BINDING});
  const inj=await dev.createComputePipelineAsync({layout:"auto",compute:{module:dev.createShaderModule({code:[
    "@group(0) @binding(0) var<storage,read_write> hist:array<u32>;", "@group(0) @binding(1) var<storage,read_write> tint:array<u32>;",
    "@group(0) @binding(2) var<storage,read_write> tiles:array<u32>;", "@group(0) @binding(3) var<uniform> cfg:vec4u;",
    "@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g:vec3u){let i=g.x;if(i<cfg.x*cfg.y){hist[i]=1515u|(16383u<<12u)|(32u<<26u);tint[i]=0xff33ee11u;}if(i<cfg.w){tiles[(1u+cfg.z)*cfg.w+i]=7u;}}"
  ].join("\n")}),entryPoint:"main"}});
  const pip=await dev.createComputePipelineAsync({layout:"auto",compute:{module:dev.createShaderModule({code:PIXEL_WGSL}),entryPoint:"main"}});
  const scene=new Scene();scene.physical_environment.setSource("physical");const v=[.36,.88,.31],l=Math.hypot(...v);
  scene.physical_environment.setSun(v.map(x=>x/l),[10,10,10]);scene.contactShadows.enabled=true;
  const mat=new StandardMaterial();mat.diffuse_color.set(.7,.7,.7,1);mat.roughness_factor=.9;
  const box=(center,dims,m=mat,cast=true)=>{const o=Mesh.from(new BoxGeometry(...dims),m);o.position.set(...center);o.castShadow=cast;o.receiveShadow=true;scene.add(o);return o;};
  box([0,-.1,0],[32,.2,32],mat,false);
  box([-1.6,1.25,-2.8],[.65,2.5,1.3]);
  const mover=box([2.6,1.2,-.8],[1.4,2.4,1.4]);
  const rod=box([.8,1.1,2],[.14,2.2,.14]);
  const glassMat=(g,b)=>{const m=new StandardMaterial();m.diffuse_color.set(1,.05,.05,.35);m.transparency_mode=TransparencyMode.Transparent;
  m.roughness_factor=.05;m.ior_factor=1.5;m.attenuation_color.set(1,g,b);m.attenuation_distance=.18;m.thickness_factor=.2;return m;};
  const glassmat=glassMat(.02,.04),glassNew=glassMat(.65,.35),glassCasterNew=glassMat(.35,.25);
  const glassMesh=box([-3.1,1.3,1.2],[1.9,.22,1.8],glassmat);
  box([60,1.3,60],[.2,.2,.2],glassNew,false);
  if(giEnabled){const mask=new StandardMaterial();mask.transparency_mode=TransparencyMode.AlphaTested;mask.diffuse_color.set(.33,.7,.14,.8);mask.alpha_cutoff=.5;box([3.4,1.4,2.3],[.5,2.8,1.1],mask);}
  const camera=new PerspectiveCamera({aspect:W/H,fovDegrees:55,near:.1,far:130});
  const cam=x=>{camera.position.set(x,6.5,8);camera.lookAt({x:x*.35,y:0,z:0});camera.update();};cam(0);
  const view=renderer.createView({scene,camera,target,fixedExposure:1,temporal:true});
  const owner=renderer._sunShadowPass,orig=owner.encode;let capture=false,reset=false,inject=false,route=null,lastOwner=null,materialSources=null;
  owner.encode=function(cmd,input){
   // The second comparison runs only the actual Stage 3 pipelines against
   // precisely the *same* raw visibility, tint, depth, and identity. No reray,
   // no new VSM sample. Clone writable intermediates to leave production intact.
   const desc=new Map(),create=dev.createBindGroup;
   if(inject&&this.historyA&&this.tintA){const idx=this.historyIndex,a=this.tileEvidenceAudit;cmd.writeBuffer(cfg,0,new Uint32Array([W,H,idx,a.tileCount]).buffer,0,16);
    const p=cmd.beginComputePass({label:"R2.18 injected invalid history control"});p.setPipeline(inj);p.setBindGroup(0,dev.createBindGroup({layout:inj.getBindGroupLayout(0),entries:[idx?this.historyB:this.historyA,idx?this.tintB:this.tintA,a.tileFlagsBuffer,cfg].map((buffer,binding)=>({binding,resource:{buffer}}))}));p.dispatchWorkgroups(Math.ceil(N/64));p.end();}
   if(capture)dev.createBindGroup=function(d){if(d.label?.startsWith("SunShadow/"))desc.set(d.label,d);return create.call(this,d);};
   let result;
   try{result=orig.call(this,cmd,{...input,frameIndex:PHASE,temporalReset:reset||input.temporalReset});}finally{if(capture)dev.createBindGroup=create;}
   lastOwner={result,tint:!!this.rawTint,currId:!!input.currentIdentityTexture,prevId:!!input.previousIdentityTexture,prevDepth:!!input.previousDepthTexture,reset:!!input.temporalReset};
   if(!result||!capture||!this.rawTint||!input.currentIdentityTexture||!input.previousIdentityTexture||!input.previousDepthTexture)return result;
   const idx=this.historyIndex,params=new Uint32Array(this.paramsData),pf=new Float32Array(this.paramsData),a=this.tileEvidenceAudit;
   const ws=renderer.worldStates.get(scene)?.worldQuery?.currentSnapshot;
   route={world:ws?{ready:ws.ready,inlineReady:ws.inlineReady,coverage:!!ws.coverageMaterials,full:!!ws.fullMaterials,coverageRevision:ws.coverageMaterials?.revision??null,fullRevision:ws.fullMaterials?.revision??null,fullContentRevision:ws.fullMaterials?.contentRevision??null,coverageLeaseCurrent:ws.coverageMaterials?.materials.lease.isCurrent(cmd)??null,fullLeaseCurrent:ws.fullMaterials?.materials.lease.isCurrent(cmd)??null,sameCommand:ws.command===cmd,epochs:ws.epochs}:null,frame:renderer.frame_count,resetInput:!!input.temporalReset,forcedReset:reset,injected:inject,hasMoving:!!input.hasMovingInstances,
    movingBounds:input.movingCasterBounds??null,queryTrans:!!input.shadowQuery?.hasTransparentShadowCasters,opticsEpoch:input.shadowQuery?.shadowOpticsEpoch,
    flags:params[13],phase:params[12],maxNeff:pf[19],idx,format:input.outputTexture.format};
   const tx=t=>t.createView(),buf=b=>({buffer:b});
   const q=input.shadowQuery;materialSources=q?.instanceSource&&q.shadowOpticsBuffer?{source:q.instanceSource.sourceSnapshot,physical:Array.from(q.instanceSource.physicalSlots??[]),current:input.sourceInstancesBuffer,optics:q.shadowOpticsBuffer,cache:q.instanceSource.count}:null;
   cmd.writeBuffer(cfg,0,new Uint32Array([W,H,idx,a.tileCount]).buffer,0,16);
   const diag=(dst,hist,tint,flags,mask)=>{
    const resources=[buf(a.rawVisDistBuffer),buf(this.rawTint),buf(hist),buf(tint),buf(flags),buf(dst),
     tx(input.contactDepthTexture),tx(input.previousDepthTexture),tx(input.currentIdentityTexture),tx(input.previousIdentityTexture),tx(mask),buf(input.temporalSeedView),buf(cfg)];
    const group=dev.createBindGroup({layout:pip.getBindGroupLayout(0),entries:resources.map((resource,binding)=>({binding,resource}))});
    const pass=cmd.beginComputePass({label:"R2.18 same-current actual F0 diagnostic"});pass.setPipeline(pip);pass.setBindGroup(0,group);pass.dispatchWorkgroups(W/8,H/8);pass.end();
   };
   const h=idx?this.historyB:this.historyA,t=idx?this.tintB:this.tintA;
   diag(out,h,t,a.tileFlagsBuffer,input.outputTexture);
   const clone=(key,old,usage)=>{
    let x=refBuffers.get(key);if(!x||x.size!==old.size){x?.destroy();x=dev.createBuffer({size:old.size,usage});refBuffers.set(key,x);}return x;
   };
   const st=GPUBufferUsage.STORAGE,cp=GPUBufferUsage.COPY_DST;
   const hp=clone("params",this.paramsBuffer,GPUBufferUsage.UNIFORM|cp);
   const hh=clone("history",h,st),tt=clone("tint",t,st);
   const ff=clone("flags",a.tileFlagsBuffer,st|cp),dm=clone("meta",this.dilatedMeta,st);
   const p0=clone("p0",this.pyr0,st),p1=clone("p1",this.pyr1,st),p2=clone("p2",this.pyr2,st);
   const at=clone("active",this.activeTilesBuffer,st|cp),si=clone("indirect",this.sigmaIndirectBuffer,st|cp|GPUBufferUsage.INDIRECT);
   const refParams=this.paramsData.slice(0);new Uint32Array(refParams)[13]&=~((1<<6)|(1<<13));
   cmd.writeBuffer(hp,0,refParams,0,refParams.byteLength);
   cmd.copyBufferToBuffer(a.tileFlagsBuffer,0,ff,0,ff.size);
   cmd.clearBuffer(at);
   cmd.writeBuffer(si,0,new Uint32Array([0,1,1,0]).buffer,0,16);
   const replacement=new Map([[this.paramsBuffer,hp],[h,hh],[t,tt],[a.tileFlagsBuffer,ff],[this.dilatedMeta,dm],
    [this.pyr0,p0],[this.pyr1,p1],[this.pyr2,p2],[this.activeTilesBuffer,at],[this.sigmaIndirectBuffer,si]]);
   const stages=[
    ["SunShadow/temporal-g0",[...this.temporalPipelines.values()],W/8,H/8,-1],
    ["SunShadow/dilate-pyr0-g0",[...this.dilatePyr0Pipelines.values()],W/8,H/8,5],
    ["SunShadow/pyr1-g0",[this.pyrDownPipeline],Math.ceil(this.pyrDims[2]/8),Math.ceil(this.pyrDims[3]/8),-1],
    ["SunShadow/pyr2-g0",[this.pyrDownPipeline],Math.ceil(this.pyrDims[4]/8),Math.ceil(this.pyrDims[5]/8),-1],
    ["SunShadow/sigma-g0",[...this.sigmaPipelines.values()],0,0,10]
   ];
   const pass=cmd.beginComputePass({label:"R2.18 same Stage3 reset F0 fork"});
   for(const [label,entries,x,y,maskBinding] of stages){
    const d=desc.get(label),entry=entries.find(e=>e?.layouts?.[0]===d?.layout&&e?.pipeline);
    check(d&&entry,"missing actual production Stage3 descriptor "+label);
    const bindings=d.entries.map(e=>({binding:e.binding,resource:e.binding===maskBinding?tx(refMask):
      replacement.has(e.resource.buffer)?buf(replacement.get(e.resource.buffer)):e.resource}));
    pass.setPipeline(entry.pipeline);pass.setBindGroup(0,dev.createBindGroup({layout:d.layout,entries:bindings}));
    if(x===0)pass.dispatchWorkgroupsIndirect(si,0);else pass.dispatchWorkgroups(x,y);
   }
   pass.end();diag(outRef,hh,tt,ff,refMask);
   return result;
  };
  const renderN=async(n=1)=>{
   await renderer.prepare(scene);const goal=renderer.frame_count+n,end=performance.now()+45000;let attempts=0,deferred=0;
   while(renderer.frame_count<goal){const old=renderer.frame_count;attempts++;renderer.render(view);if(renderer.frame_count===old)deferred++;await new Promise(r=>setTimeout(r,3));check(performance.now()<end,"frame deadline");}
   await dev.queue.onSubmittedWorkDone();check(!errs.length,"GPU validation: "+errs.join(";"));return {attempts,deferred,accepted:n};
  };
  const take=async(force=false,stale=false)=>{
   capture=true;reset=force;inject=stale;route=null;
   try{const admission=await renderN();check(route,"actual solar temporal input unavailable "+JSON.stringify(lastOwner));route.admission=admission;
    if(giEnabled)route.gi=renderer.globalIlluminationEvidence(scene);
    const products=[...renderer.viewStates.values()].at(-1).surface.lastProducts;
    const terms=products?.deferredLightingAudit?.lightingTerms;
    check(terms?.buffer&&terms.width===W&&terms.height===H,"real lighting terms unavailable");
    const [ab,rb,tb]=await Promise.all([read(dev,out),read(dev,outRef),read(dev,terms.buffer,N*15*4)]);
    if(materialSources){const o=GPU_INSTANCE_RECORD_OFFSETS,st=GPU_INSTANCE_RECORD_STRIDE,m=materialSources;
     const [qb,cb,ob]=await Promise.all([read(dev,m.source,m.cache*st),read(dev,m.current,(Math.max(...m.physical)+1)*st),read(dev,m.optics)]);
     const qv=new DataView(qb),cv=new DataView(cb),of=new Float32Array(ob);
     const rec=(v,p)=>({slot:v.getUint32(p+o.material_handle,true),flags:v.getUint32(p+o.flags,true),id:v.getUint32(p+o.debug_id,true),center:[0,4,8].map(x=>v.getFloat32(p+o.bounds_sphere+x,true))});
     route.materialAudit={rows:m.physical.map((id,i)=>({physical:id,query:rec(qv,i*st),current:rec(cv,id*st)})),optics:Array.from({length:of.length/12},(_,i)=>({slot:i,sigma:[of[i*12],of[i*12+1],of[i*12+2]],ior:of[i*12+3],thickness:of[i*12+4],transmission:of[i*12+7]}))};
    }
    return {u:new Uint32Array(ab),f:new Float32Array(ab),ref:new Uint32Array(rb),terms:new Uint32Array(tb),route};
   }finally{capture=false;reset=false;inject=false;}
  };
  await renderN(20); for(let k=0;k<150&&!(lastOwner?.result&&lastOwner?.tint&&lastOwner?.prevDepth&&lastOwner?.prevId&&[...renderer.viewStates.values()].at(-1)?.surface?.lastProducts?.deferredLightingAudit?.lightingTerms);k++)await renderN();
  // Production, ordinary scene updates. Only the second leg explicitly resets history.
  const pair=async(name,A,B,warm=12,beforeEvent=null,stop=false,stale=false)=>{
   A();await renderN(warm);if(beforeEvent)await beforeEvent();const a=await take();B();if(stop)await renderN();const b=await take(false,stale);
   const f1=await take(),f2=await take();
   A();await renderN(warm);if(beforeEvent)await beforeEvent();B();if(stop)await renderN();const c=await take(true);
   const r=analyze(name,a,b,c);r.prior=a.route;r.F1=analyze(name,a,f1,f1);r.F2=analyze(name,a,f2,f2);return r;
  };
  if(giEnabled){
    let ready=false;for(let k=0;k<240;k++){const w=renderer.worldStates.get(scene)?.worldQuery?.currentSnapshot,e=renderer.globalIlluminationEvidence(scene);if(w?.coverageMaterials&&w.fullMaterials&&w.inlineReady&&e.worldReady&&e.worldUpdates>0){ready=true;break;}await renderN();}
    check(ready,"actual GI and MASK query material warmup unavailable");
    if(options.continuous===true){
      const prior=await take(),slot=prior.route.materialAudit.rows.find(x=>x.query.id===4).query.slot,frames=[];
      const native=renderer.graphics.render_world.runtime(scene).nativeMaterials,initialOptics=native.publication.shadowOpticsBuffer,initialBytes=native.evidence().allocatedBytes;
      const beforePipelines=renderer.pipelinePreparationEvidence().totalEnqueued,prepare=native.prepareFrame;let opticalUploads=[];
      native.prepareFrame=function(command,...args){
        const upload=command.uploadRegions;
        command.uploadRegions=function(regions){for(const r of regions)if(r.destination===initialOptics)opticalUploads.push({slot:r.destinationOffset/48,bytes:r.bytes.byteLength});return upload.call(this,regions);};
        try{return prepare.call(this,command,...args);}finally{command.uploadRegions=upload;}
      };
      try{for(let index=0;index<8;index++){
        const g=.25+.04*index,b=.15+.03*index;
        glassmat.attenuation_color.set(1,g,b);
        route=null;capture=true;opticalUploads=[];const before=renderer.frame_count;
        const probe=()=>{const n=renderer.graphics.render_world.runtime(scene)?.nativeMaterials;return n?{dirty:n.dirty,onlyFast:n.onlyFastOpticalChanges,stale:n.staleTransparentLighting.size,active:n.active?.revision,candidate:n.candidate?.revision,candidateReady:n.candidate?.ready,activeReady:n.activeSnapshotReady,deferral:renderer._lastFrameDeferral}:null;};
        const beforeState=probe();
        try{
          const encodeAt=performance.now();renderer.render(view);const accepted=renderer.frame_count===before+1;
          const entry={index,accepted,g,b,frameBefore:before,frameAfter:renderer.frame_count,route:null,sigma:null,wrong:false,beforeState,afterState:probe(),encodeMs:performance.now()-encodeAt};
          if(accepted){
            await dev.queue.onSubmittedWorkDone();check(route&&materialSources&&route.world?.sameCommand,"accepted optical animation missing actual route");
            const optical=new Float32Array(await read(dev,materialSources.optics));
            entry.sigma=Array.from(optical.slice(slot*12,slot*12+3));entry.route={opticsEpoch:route.opticsEpoch,world:route.world,sameOpticsBuffer:materialSources.optics===initialOptics,materialBytes:native.evidence().allocatedBytes,opticalUploads:[...opticalUploads]};
            entry.wrong=Math.abs(entry.sigma[1]+Math.log(g)/.18)>1e-5||Math.abs(entry.sigma[2]+Math.log(b)/.18)>1e-5||!route.world.coverage||!route.world.full;
          }
          frames.push(entry);
        }finally{capture=false;}
        // One real proposed animation frame per event, not wait/retry the old sample.
        await new Promise(r=>setTimeout(r,17));
      }}finally{native.prepareFrame=prepare;}
      const afterPipelines=renderer.pipelinePreparationEvidence(),newJobs=afterPipelines.compilations.slice(beforePipelines).map(x=>({label:x.label,caller:x.caller,phase:x.phase,status:x.status}));
      const materialJobs=newJobs.filter(x=>/AppearanceProgramRegistry|GpuNativeMaterialScene|WorldSceneQuery.syncMaterials|GiSceneMaterials|Native (?:forward|transparency)|native hit/i.test(x.label+' '+x.caller));
      const result={ok:true,frames,accepted:frames.filter(x=>x.accepted).length,wrong:frames.filter(x=>x.wrong).length,initialBytes,actualPipelineJobsAdded:newJobs.length,newJobs,materialJobs,gpuErrors:errs};
      console.log("R1.12 continuous optical F0 "+JSON.stringify(result));
      check(result.accepted===frames.length&&result.wrong===0&&result.materialJobs.length===0&&frames.every(f=>f.route?.sameOpticsBuffer&&f.route.materialBytes===initialBytes&&f.route.opticalUploads.length===1&&f.route.opticalUploads[0].slot===slot&&f.route.opticalUploads[0].bytes===48),"continuous optical value edits starve, submit stale samples or rebuild unchanged ownership "+JSON.stringify(result));
      return result;
    }
    const inPlace=await pair("gb-in-place-publication",()=>glassmat.attenuation_color.set(1,.02,.04),()=>glassmat.attenuation_color.set(1,.65,.35));
    const evidence={ok:true,giEnabled,inPlace,gpuErrors:errs};console.log("R1.12 GI MASK optical F0 "+JSON.stringify(evidence));
    const frames=[inPlace.prior,inPlace.actualF0,inPlace.F1.actualF0,inPlace.F2.actualF0];
    check(frames[0].world.coverage&&frames[0].world.full&&frames[0].gi.worldReady,"GI/MASK real prior routes absent");
    check(frames[1].opticsEpoch>frames[0].opticsEpoch&&frames.slice(1).every(q=>q.opticsEpoch===frames[1].opticsEpoch),"actual F0 optics epoch not published");
    check(inPlace.gbOnly>0&&inPlace.rawTintChanged>0&&inPlace.groups.gbOnly?.maskGt32===0,"actual in-place RGB optical event mismatch");
    check(frames.slice(1).every(q=>q.world?.sameCommand&&q.world.coverage&&q.world.full&&q.world.coverageLeaseCurrent&&q.world.fullLeaseCurrent&&q.gi.worldReady),"same-frame GI/MASK evaluator lost on optical value-only publication "+JSON.stringify(frames.map(q=>({world:q.world,gi:q.gi,admission:q.admission}))));
    return evidence;
  }
  const reports=[];
  reports.push(await pair("mover",()=>mover.position.set(2.6,1.2,-.8),()=>mover.position.set(.2,1.2,-.5)));
  const inPlace=await pair("gb-in-place-publication",()=>glassmat.attenuation_color.set(1,.02,.04),()=>glassmat.attenuation_color.set(1,.65,.35));
  glassmat.attenuation_color.set(1,.02,.04);
  reports.push(await pair("gb-only",()=>glassMesh.material=glassmat,()=>glassMesh.material=glassNew));
  const moverSlow=await pair("mover-1x",()=>mover.position.set(2.6,1.2,-.8),()=>mover.position.set(2.0,1.2,-.725));
  // A second native material is an authored, off-camera casting mesh; the
  // visible glass receiver/caster retains the same geometry and transform.
  box([59,1.3,58],[.2,.2,.2],glassCasterNew,true);await renderN(12);
  const gbColored=await pair("gb-colored",()=>glassMesh.material=glassmat,()=>glassMesh.material=glassCasterNew);
  reports.push(await pair("camera-reveal",()=>cam(-1.4),()=>cam(1.4)));
  const injected=await pair("camera-reveal-stale",()=>cam(-1.4),()=>cam(1.4),12,null,false,true);
  // A rod ends a real movement sequence. A final raw shadow change is checked
  // in the last moving frame, then the first static frame is separately compared.
  const travel=async()=>{for(const x of [.65,.32,0,-.32]){rod.position.set(x,1.1,2);await renderN();}};
  reports.push(await pair("rod-stop",()=>rod.position.set(.98,1.1,2),()=>rod.position.set(-.65,1.1,2),12,travel,true));
  const steady=await take();
  const rodStatic=await take();
  const rodStable={moving:steady.route.hasMoving,stopped:rodStatic.route.hasMoving,stableCount:0};
  for(let i=0;i<N;i++)if(steady.u[i*S]===rodStatic.u[i*S]&&neff(rodStatic.u[i*S+2])>1)rodStable.stableCount++;
  console.log("R2.18 evidence "+JSON.stringify({reports,moverSlow,inPlace,gbColored,injected,rodStable,gpuErrors:errs}));
  check(reports.every(r=>r.matching>0&&r.rawMismatch===0&&r.identityDepthMismatch===0),"different current samples cannot isolate history "+JSON.stringify(reports));
  check(reports[0].brightToDark>0&&reports[0].darkToBright>0&&reports[1].gbOnly>0&&reports[2].firstReveal>0&&reports[3].rodStop>0,
    "required real event ROI missing "+JSON.stringify(reports));
  check(reports.every(r=>r.matching>0&&r.stableNonreset>0),"event artificially reset entire history "+JSON.stringify(reports));
  check(reports.every(r=>Object.values(r.groups).every(g=>g.consumed>0)),"actual deferred consumption absent "+JSON.stringify(reports));
  check(injected.groups.firstRevealUnknown?.maskGt32===0&&injected.groups.firstRevealUnknown?.rgbHistoryMax<=2/255&&injected.groups.firstRevealUnknown?.nonUnitWeight===0,"injected stale history accepted by first reveal "+JSON.stringify(injected));
  const remapOk=r=>[r.prior,r.actualF0,r.resetF0,r.F1.actualF0,r.F2.actualF0].every(q=>q.materialAudit?.rows.length>0&&q.materialAudit.rows.every(x=>x.query.id===x.current.id&&x.query.slot===x.current.slot));
  check(remapOk(reports[1])&&remapOk(gbColored)&&remapOk(inPlace),"actual material slot/identity remap lost "+JSON.stringify([reports[1],gbColored,inPlace]));
  const opticalFrames=[inPlace.prior,inPlace.actualF0,inPlace.F1.actualF0,inPlace.F2.actualF0];
  const glassRows=opticalFrames.map(q=>q.materialAudit.rows.find(x=>x.query.id===4));
  check(glassRows.every(x=>x?.query.slot===glassRows[0].query.slot),"in-place edit replaced the material slot");
  check(opticalFrames[1].opticsEpoch>opticalFrames[0].opticsEpoch&&opticalFrames.slice(1).every(q=>q.opticsEpoch===opticalFrames[1].opticsEpoch),"in-place optical epoch not committed exactly before F0 "+JSON.stringify(opticalFrames));
  for(let i=1;i<opticalFrames.length;i++){
    const q=opticalFrames[i],opt=q.materialAudit.optics.find(x=>x.slot===glassRows[i].query.slot);
    check(opt&&Math.abs(opt.sigma[1]+Math.log(.65)/.18)<1e-5&&Math.abs(opt.sigma[2]+Math.log(.35)/.18)<1e-5,"accepted in-place frame consumed stale GPU sigma");
  }
  check(inPlace.gbOnly>0&&inPlace.rawTintChanged>0&&inPlace.groups.gbOnly?.rgbHistoryMax<=2/255&&inPlace.groups.gbOnly?.maskGt32===0&&inPlace.stableNonreset>0&&inPlace.identityDepthMismatch===0&&inPlace.rawMismatch===0,"in-place actual optical F0 mismatch "+JSON.stringify(inPlace));
  for(const [r,g,b] of [[reports[1],.65,.35],[gbColored,.35,.25]]){const q=r.actualF0.materialAudit;const glass=q.rows.find(x=>x.query.id===4);const opt=q.optics.find(x=>x.slot===glass.query.slot);check(opt&&Math.abs(opt.sigma[1]+Math.log(g)/.18)<1e-5&&Math.abs(opt.sigma[2]+Math.log(b)/.18)<1e-5,"actual optical coefficients do not match authored G/B");}
  check(moverSlow.brightToDark>0&&moverSlow.darkToBright>0&&moverSlow.groups.brightToDark.maskGt32===0&&moverSlow.groups.darkToBright.maskGt32===0,"1x actual motion control failed "+JSON.stringify(moverSlow));
  check(gbColored.gbOnly>0&&gbColored.rawTintedNow>0&&gbColored.groups.gbOnly?.rgbHistoryMax<=2/255&&gbColored.groups.gbOnly?.maskGt32===0,"real colored optical event unresolved "+JSON.stringify(gbColored));
  for(const r of reports){for(const [key,g] of Object.entries(r.groups)){if(key==="gbOnly"||key==="firstReveal"||key==="firstRevealUnknown"||key==="brightToDark"||key==="darkToBright"||key==="rodStop"||key.startsWith("halo"))check(g.rgbHistoryMax<=2/255&&g.maskGt32===0,"first exposure stale RGB "+JSON.stringify(r));}}
  return {ok:true,phase:PHASE,reports,moverSlow,inPlace,gbColored,injected,rodStable,gpuErrors:errs};
 }finally{setLightingTermsCapture(false);out?.destroy();outRef?.destroy();refMask?.destroy();for(const b of refBuffers.values())b.destroy();cfg?.destroy();target?.destroy();await renderer.shutdown();}
}

export function runR218SameSlotOpticsGiGpu(){return runR218SolarFirstExposureGpu({giEnabled:true});}

export function runR218ContinuousOpticsGiGpu(){return runR218SolarFirstExposureGpu({giEnabled:true,continuous:true});}

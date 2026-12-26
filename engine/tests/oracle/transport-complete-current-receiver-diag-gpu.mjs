// Copy to .local/validation/R4-R5 before import. Actual production edge
// shader; controlled previous observation/identity, no synthetic output.
import assert from "node:assert/strict";
import {giEdgeStabilizeWgsl} from "../../../engine/.test-dist/shaders/gi/gi_screen_probe.js";
import {PACKED_CAMERA_TYPE} from "../../../engine/.test-dist/shaders/packed_camera.js";
import {OPAQUE_DEFERRED_FLAG_VALID,OPAQUE_DEFERRED_FRAME_TAG_SHIFT} from "../../../engine/.test-dist/shaders/deferred_surface_read.js";
import {GI_SURFACE_CACHE_CAPACITY,GI_SURFACE_CACHE_SOURCE_WORDS,GI_SURFACE_CACHE_SOURCE_INCIDENT_WORDS} from "../../../engine/.test-dist/shaders/gi/gi_surface_cache.js";
import {encodeFloat16,decodeFloat16} from "../../../engine/.test-dist/core/Float16.js";
export async function runCompleteCurrentReceiverControl(device,diagnostic=false){
 const owned=[],W=8,H=8,L=4,C=GI_SURFACE_CACHE_CAPACITY;
 const S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC,U=GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,T=GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.COPY_SRC;
 const buf=(size,usage,data)=>{let b=device.createBuffer({size,usage});owned.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
 const tex=(format,size,usage=T)=>{let t=device.createTexture({format,size,usage});owned.push(t);return t;};
 const write=(t,data)=>device.queue.writeTexture({texture:t},data,{bytesPerRow:data.byteLength/t.height},[t.width,t.height]);
 const group=(pipe,index,rows)=>device.createBindGroup({layout:pipe.getBindGroupLayout(index),entries:rows.map(([binding,r])=>({binding,resource:r instanceof GPUBuffer?{buffer:r}:r.createView()}))});
 const p2=(a,b)=>(encodeFloat16(a)|(encodeFloat16(b)<<16))>>>0;
 const read=async(t,bpp)=>{let b=buf(t.height*256,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),e=device.createCommandEncoder();e.copyTextureToBuffer({texture:t},{buffer:b,bytesPerRow:256,rowsPerImage:t.height},[t.width,t.height]);device.queue.submit([e.finish()]);await b.mapAsync(GPUMapMode.READ);let a=new Uint8Array(t.width*t.height*bpp),v=new Uint8Array(b.getMappedRange());for(let y=0;y<t.height;y++)a.set(v.subarray(y*256,y*256+t.width*bpp),y*t.width*bpp);b.unmap();return a.buffer;};
 try {
  const I=[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1],P=[1,0,0,0,0,1,0,0,0,0,.25,0,0,0,1,1],Pi=[1,0,0,0,0,1,0,0,0,0,4,0,0,0,-4,1];
  const bytes=new ArrayBuffer(PACKED_CAMERA_TYPE.size),words=new Float32Array(bytes);
  for(const [name,m]of Object.entries({transform:I,transform_inverse:I,view_matrix:I,view_matrix_inverse:I,projection_matrix:P,projection_matrix_inverse:Pi,view_projection_matrix:P,view_projection_matrix_inverse:Pi}))words.set(m,PACKED_CAMERA_TYPE.fields.find(f=>f.name===name).offset/4);
  const cam=buf(bytes.byteLength,U,bytes),ctrl=buf(16,U,Uint32Array.of(1,1,1,0)),mask=buf(16,S),revs=buf(32,S);
  const depth=tex("depth32float",[W,H],GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.RENDER_ATTACHMENT);
  const rt2=tex("rg32uint",[W,H],GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST),id=tex("r32uint",[W,H],GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST),oldId=tex("r32uint",[W,H],GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST);
  const packed=new Uint32Array(W*H*2);for(let i=0;i<W*H;i++){packed[2*i]=0;packed[2*i+1]=(OPAQUE_DEFERRED_FLAG_VALID|(0x7f7f<<8)|(1<<OPAQUE_DEFERRED_FRAME_TAG_SHIFT))>>>0;}
  write(rt2,packed);write(id,new Uint32Array(W*H).fill(1));
  const enc=device.createCommandEncoder(),rp=enc.beginRenderPass({colorAttachments:[],depthStencilAttachment:{view:depth.createView(),depthClearValue:.5,depthLoadOp:"clear",depthStoreOp:"store"}});rp.end();device.queue.submit([enc.finish()]);
  const pd=new ArrayBuffer(144),pu=new Uint32Array(pd),pf=new Float32Array(pd);pu.set([W,H,1,1,L,L,2,16,0,0,8,1,L,L,0,68]);
  // Same projected plane as P, exact previous clip.w = linear depth 2 at all
  // source points, i.e. the existing temporal receiver depth contract.
  pf.set(P.map(x=>2*x),16);pf.set([1,1,0,0],32);
  const params=buf(144,U,pd),probe0=tex("rgba32uint",[1,1]),probe1=tex("rgba32uint",[1,1]),probeMeta=tex("rgba16float",[1,1]),pyr=tex("rg32float",[1,1],GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST);
  const prev0=tex("rgba32uint",[L,L]),prev1=tex("rgba32uint",[L,L]),prevMeta=tex("rgba16float",[L,L]);
  const out0=tex("rgba32uint",[L,L]),out1=tex("rgba32uint",[L,L]),outMeta=tex("rgba16float",[L,L]),counter=buf(16,S);
  const keys=buf(C*4,S),life=buf(C*4,S),geom=buf(C*(9+GI_SURFACE_CACHE_SOURCE_WORDS+GI_SURFACE_CACHE_SOURCE_INCIDENT_WORDS)*4,S),ind=buf(C*16,S),world=buf(48,U),dirty=buf(33328,S);
  let code=giEdgeStabilizeWgsl(true);
  if(diagnostic){
   // Fixture-only branch witnesses. No altered qualification or lighting.
   const replace=(a,b)=>{assert.equal(code.split(a).length,2,a);code=code.replace(a,b);};
   replace("var outFlatSupport = false;","var outFlatSupport = false;var auditCurrent=0u;var auditPrior=0u;");
   replace("let exactCurrent=completeCurrentPrior&&hasCur&&hasPrev&&curAllComplete&&probeCover>=0.65&&!usedWorldFallback;",
    "let exactCurrent=completeCurrentPrior&&hasCur&&hasPrev&&curAllComplete&&probeCover>=0.65&&!usedWorldFallback;auditCurrent=select(0u,1u,completeCurrentPrior)|select(0u,2u,hasCur)|select(0u,4u,hasPrev)|select(0u,8u,curAllComplete)|select(0u,16u,probeCover>=0.65)|select(0u,32u,usedWorldFallback)|select(0u,64u,outFlatSupport)|select(0u,128u,exactCurrent);");
   replace("let priorPixel=vec2i(min(vec2u(prevUv*vec2f(ext)),ext-vec2u(1u)));","auditPrior|=1u;let priorPixel=vec2i(min(vec2u(prevUv*vec2f(ext)),ext-vec2u(1u)));");
   replace("let priorCode=u32(round(priorMeta.a));","auditPrior|=2u;let priorCode=u32(round(priorMeta.a));");
   replace("completeCurrentPrior=(priorCode&32u)!=0u&&(priorAge>=maxHist-0.01||(priorCode&64u)!=0u)&&","auditPrior|=select(0u,4u,(priorCode&32u)!=0u)|select(0u,8u,priorAge>=maxHist-0.01||(priorCode&64u)!=0u)|select(0u,16u,dot(gi_probe_oct_decode(priorMeta.xy),geoN)>=0.999)|select(0u,32u,abs(priorMeta.b-prevExpectedDepth)<=max(0.001,prevExpectedDepth*0.002))|select(0u,64u,gi_receiver_same_prior_source(receiver.key.x,priorPixel))|select(0u,128u,gi_receiver_same_prior_source(receiver.key.x,priorOwner));completeCurrentPrior=(priorCode&32u)!=0u&&(priorAge>=maxHist-0.01||(priorCode&64u)!=0u)&&");
   replace("textureStore(gi_out_meta, outRecordCoord, vec4f(outOct, outViewDepth, f32(ownerCode)));","textureStore(gi_out_meta,outRecordCoord,vec4f(f32(auditCurrent),f32(auditPrior),outViewDepth,f32(ownerCode)));");
  }
  const pipe=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"gi_edge_stabilize"}});
  const g0=group(pipe,0,[[0,cam],[1,rt2],[2,depth],[3,id],[4,ctrl],[5,mask],[6,oldId],[7,revs]]);
  const g1=group(pipe,1,[[0,keys],[1,life],[2,geom],[4,ind],[6,world]]);
  const g2=group(pipe,2,[[0,params],[1,probe0],[2,probe1],[3,probeMeta],[4,prev0],[5,prev1],[6,prevMeta],[7,pyr],[8,out0],[9,out1],[10,outMeta],[11,dirty],[12,counter]]);
  const fill=(v,n)=>Uint32Array.from({length:n*4},(_,i)=>v[i%4]);
  function field(t0,t1,L,n,complete=true,history=1){
   write(t0,fill([p2(L,0),p2(0,L*.5),p2(L,0),p2(0,L*.5)],n));
   write(t1,fill([p2(L,0),p2(0,L*.5),p2(0,1),(p2(0,history)|(complete?0x80000000:0))>>>0],n));
  }
  field(probe0,probe1,.75,1);write(probeMeta,Uint16Array.of(0,0,encodeFloat16(2),encodeFloat16(52)));
  async function run(name,{current=.75,complete=true,priorValue=.25,priorCurrent=false,priorInstance=1,revision=true,dynamic=false,response=0,active=true,reset=false,dirtyEdit=false}={}){
   field(probe0,probe1,current,1,complete);field(prev0,prev1,priorValue,L*L,false,priorCurrent?1/8:1);
   write(prevMeta,Uint16Array.from({length:L*L*4},(_,i)=>[0,0,encodeFloat16(2),encodeFloat16(33|(priorCurrent?64:0))][i%4]));
   write(oldId,new Uint32Array(W*H).fill(priorInstance));device.queue.writeBuffer(mask,0,Uint32Array.of(dynamic?1:0,0,0,0));
   device.queue.writeBuffer(revs,0,Uint32Array.of(17,29,1,1,revision?17:18,29,1,1));
   pu[8]=reset?1:0;pu[9]=response;pu[15]=4|(active?64:0);pf[34]=dirtyEdit?1:0;device.queue.writeBuffer(params,0,pd);
   const db=new ArrayBuffer(33328),du=new Uint32Array(db),df=new Float32Array(db);if(dirtyEdit){du[3]=1;df.set([-10,-10,-10,1,10,10,10,1],8324);}device.queue.writeBuffer(dirty,0,db);
   device.queue.writeBuffer(counter,0,Uint32Array.of(0,0,0,L*L));
   const e=device.createCommandEncoder(),pass=e.beginComputePass();pass.setPipeline(pipe);pass.setBindGroup(0,g0);pass.setBindGroup(1,g1);pass.setBindGroup(2,g2);pass.dispatchWorkgroups(1);pass.end();device.queue.submit([e.finish()]);
   const a=new Uint32Array(await read(out0,16)),b=new Uint32Array(await read(out1,16)),m=new Uint16Array(await read(outMeta,8));
   const result=[];for(let i=0;i<L*L;i++){const q=4*i,code=decodeFloat16(m[q+3]);assert.ok(code>0,name+" actual receiver valid");result.push({value:decodeFloat16(a[q]&65535),history:decodeFloat16(b[q+3]>>>16),route:(Math.round(code)&64)!==0,...(diagnostic?{auditCurrent:decodeFloat16(m[q]),auditPrior:decodeFloat16(m[q+1]),code,depth:decodeFloat16(m[q+2])}:{})});}
   return {name,result};
  }
  const ref=await run("actual first-current",{reset:true,active:false});
  const good=await run("mature exact identity");
  if(diagnostic)return {diagnostic:true,ref,good};
  assert.ok(good.result.every((x,i)=>x.route&&x.value===ref.result[i].value&&x.history===.125),"actual complete current equals first-current, actual count1: "+JSON.stringify({ref,good}));
  const again=await run("continued current-only",{priorCurrent:true});
  assert.ok(again.result.every((x,i)=>x.route&&x.value===ref.result[i].value&&x.history===.125));
  const black=await run("known black current",{current:0});
  assert.ok(black.result.every(x=>x.route&&x.value===0&&x.history===.125));
  const dark=await run("negative source transition",{current:.25,priorValue:.75});
  assert.ok(dark.result.every(x=>x.route&&Math.abs(x.value-.25)<.002&&x.history===.125));
  const fallback=[];
  for(const [name,values]of [["incomplete",{complete:false}],["other instance",{priorInstance:2}],["revision",{revision:false}],["dynamic",{dynamic:true}],["response",{response:2}],["dirty",{dirtyEdit:true}],["control off",{active:false}]]){const q=await run(name,values);assert.ok(q.result.every(x=>!x.route),name+" must not acquire current-only certificate");fallback.push(q);}
  const transition=await run("current-to-fallback count",{priorCurrent:true,complete:false});
  assert.ok(transition.result.every(x=>!x.route&&Math.abs(x.history-.25)<.01),"fallback uses actual prior count1, never mature synthetic history");
  return {passed:true,actualProductionEdge:true,ref,good,again,black,dark,fallback,transition};
 }finally{await device.queue.onSubmittedWorkDone();for(const r of owned)r.destroy();}
}

export async function runCompleteCurrentReceiverDiagnostic(device){return runCompleteCurrentReceiverControl(device,true);}

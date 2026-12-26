import assert from 'node:assert/strict';
import {giScreenProbeShSpatialWgsl,GI_SCREEN_PROBE_PARAMS_BYTES} from '../../../engine/.test-dist/shaders/gi/gi_screen_probe.js';
import {encodeFloat16,decodeFloat16} from '../../../engine/.test-dist/core/Float16.js';
export async function runBalancedCurrentSpatialControl(device){
 const owned=[],S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST,U=GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST;
 const W=3,H=1,T=GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.COPY_SRC;
 const buf=(size,usage,data)=>{const b=device.createBuffer({size,usage});owned.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
 const tex=(format,size,usage=T)=>{const t=device.createTexture({format,size,usage});owned.push(t);return t;};
 const write=(t,a)=>device.queue.writeTexture({texture:t},a,{bytesPerRow:a.byteLength/t.height},[t.width,t.height]);
 const p2=(a,b)=>(encodeFloat16(a)|(encodeFloat16(b)<<16))>>>0;
 const read=async t=>{const b=buf(256,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),e=device.createCommandEncoder();e.copyTextureToBuffer({texture:t},{buffer:b,bytesPerRow:256,rowsPerImage:1},[W,H]);device.queue.submit([e.finish()]);await b.mapAsync(GPUMapMode.READ);const a=new Uint32Array(b.getMappedRange().slice(0,W*16));b.unmap();return a;};
 try{
  const pd=new ArrayBuffer(GI_SCREEN_PROBE_PARAMS_BYTES),pu=new Uint32Array(pd),pf=new Float32Array(pd);pu.set([48,16,W,H,16,8,934,0,0,0,0,40,W,H,1,1|16|4194304]);pf[48]=pf[49]=1;
  const params=buf(pd.byteLength,U,pd),geom=buf(W*32,S,new Float32Array([-.2,0,-2,2,0,0,1,1, 0,0,-2,2,0,0,1,1, .2,0,-2,2,0,0,1,1]));
  const in0=tex('rgba32uint',[W,H]),in1=tex('rgba32uint',[W,H]),meta=tex('rgba16float',[W,H]),out0=tex('rgba32uint',[W,H]),out1=tex('rgba32uint',[W,H]),final0=tex('rgba32uint',[W,H]),final1=tex('rgba32uint',[W,H]);
  write(meta,Uint16Array.from({length:W*4},(_,i)=>[0,0,encodeFloat16(2),encodeFloat16(1)][i%4]));
  const env=new Uint32Array(W*8);for(let i=0;i<W;i++)env[i*8+7]=p2(1,1);
  const envBuf=buf(env.byteLength,S,env),rec=buf(W*80,S),depth=tex('depth32float',[48,16],GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.RENDER_ATTACHMENT);
  const enc=device.createCommandEncoder(),rp=enc.beginRenderPass({colorAttachments:[],depthStencilAttachment:{view:depth.createView(),depthClearValue:.5,depthLoadOp:'clear',depthStoreOp:'store'}});rp.end();device.queue.submit([enc.finish()]);
  const pipe=await device.createComputePipelineAsync({layout:'auto',compute:{module:device.createShaderModule({code:giScreenProbeShSpatialWgsl(1,0,false,true,false,true)}),entryPoint:'gi_screen_probe_sh_spatial'}});
  const p2pipe=await device.createComputePipelineAsync({layout:'auto',compute:{module:device.createShaderModule({code:giScreenProbeShSpatialWgsl(2,0,false,true)}),entryPoint:'gi_screen_probe_sh_spatial'}});
  const g=(p,src0,src1,dst0,dst1,receipt)=>device.createBindGroup({layout:p.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:params}},{binding:1,resource:{buffer:geom}},{binding:2,resource:src0.createView()},{binding:3,resource:src1.createView()},{binding:4,resource:meta.createView()},{binding:5,resource:dst0.createView()},{binding:6,resource:dst1.createView()},{binding:7,resource:{buffer:envBuf}},...(receipt?[{binding:8,resource:{buffer:rec}}]:[])]});
  const g0=g(pipe,in0,in1,out0,out1,true),g2=g(p2pipe,out0,out1,final0,final1,false);
  const gd=p=>device.createBindGroup({layout:p.getBindGroupLayout(1),entries:[{binding:0,resource:depth.createView()}]}); const g1=gd(pipe),g3=gd(p2pipe);
  async function run(name,rows){
   const a=new Uint32Array(W*4),b=new Uint32Array(W*4),d=new ArrayBuffer(W*80),f=new Float32Array(d),u=new Uint32Array(d);
   for(let i=0;i<W;i++){const [L,conf,complete,cur,age,beta=1]=rows[i];a.set([p2(L,0),p2(0,L*.5),p2(L,0),p2(0,L*.5)],i*4);b.set([p2(L,0),p2(0,L*.5),p2(0,conf),(p2(0,1)|(complete?0x80000000:0))>>>0],i*4);if(cur!==null){for(let k=0;k<3;k++)f.set([cur,0,0,cur*.5],i*20+k*4);u.set([934-age,1,9,3],i*20+12);f.set([beta,beta===1?0:.03/beta],i*20+16);u.set([934-age,4],i*20+18);}}
   write(in0,a);write(in1,b);device.queue.writeBuffer(rec,0,d);pu[15]=1|16|4194304;device.queue.writeBuffer(params,0,pd);
   const e=device.createCommandEncoder(),p=e.beginComputePass();p.setPipeline(pipe);p.setBindGroup(0,g0);p.setBindGroup(1,g1);p.dispatchWorkgroups(1);p.setPipeline(p2pipe);p.setBindGroup(0,g2);p.setBindGroup(1,g3);p.dispatchWorkgroups(1);p.end();device.queue.submit([e.finish()]);
   const get=async(a,b)=>{const aa=await read(a),bb=await read(b);return Array.from({length:W},(_,i)=>({L:decodeFloat16(aa[i*4]&65535),complete:(bb[i*4+3]>>>31)!==0,current:!!(bb[i*4+3]&0x8000),words:[...aa.slice(i*4,i*4+4),...bb.slice(i*4,i*4+4)]}))};return {name,first:await get(out0,out1),final:await get(final0,final1)};
  }
  const c=[.2,1,true,.5,0],n=[.3,1,true,.75,1],absent=[0,0,false,null,0],old=[4,1,true,null,0],expired=[4,1,true,12,2],partial=[4,1,true,.5,0,.5];
  const ref=await run('old peer absent, actual age0/1 current',[absent,c,n]);
  const mix=await run('complete old-history peer stays in correct spatial mixture',[old,c,n]);
  const expiredPeer=await run('expired age2 contributes actual old history only',[expired,c,n]);
  const partialPeer=await run('positive partial beta peer cannot certify pure current',[partial,c,n]);
  const bracket=(exact,actual)=>{const bits=encodeFloat16(exact),v=decodeFloat16(bits),lo=v<=exact?v:decodeFloat16(bits-1),hi=v>=exact?v:decodeFloat16(bits+1);assert.ok(actual===lo||actual===hi,`${actual} outside exact half bracket ${lo}..${hi}`)};
  bracket(67/116,ref.first[1].L);assert.ok(ref.first[1].current&&ref.first[1].complete);
  // Both positive axis peers retain the original .45 weight, independent of actual source age.
  const expected=(.5+.45*4+.45*.75)/(1+.45+.45);bracket(expected,mix.first[1].L);
  assert.deepEqual(expiredPeer.first[1].words,mix.first[1].words);assert.ok(!mix.first[1].current&&mix.first[1].complete);assert.ok(!mix.final[1].current&&mix.final[1].complete);assert.ok(!mix.first[0].current&&!mix.final[0].current);
  bracket((.5+.45*2.25+.45*.75)/(1+.45+.45),partialPeer.first[1].L);assert.ok(!partialPeer.first[1].current&&partialPeer.first[1].complete);
  const pureZero=await run('stochastic zero pure actual quartet',[absent,[.2,1,true,0,0],[.3,1,true,0,1]]);assert.equal(pureZero.first[1].L,0);assert.ok(pureZero.first[1].current);
  const mixedZero=await run('stochastic zero retains positive complete old peer',[old,[.2,1,true,0,0],[.3,1,true,0,1]]);bracket(.45*4/(1+.45+.45),mixedZero.first[1].L);assert.ok(!mixedZero.first[1].current&&mixedZero.first[1].complete);
  return {passed:true,actualProductionSpatial:true,expected,ref,mix,expiredPeer,partialPeer,pureZero,mixedZero};
 }finally{await device.queue.onSubmittedWorkDone();for(const r of owned)r.destroy();}
}

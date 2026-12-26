import assert from 'node:assert/strict';
import {giScreenProbeOctSpatialShWgsl,giScreenProbeShSpatialWgsl,giScreenProbeScreenTraceWgsl,GI_SCREEN_PROBE_PARAMS_BYTES} from '../../../engine/.test-dist/shaders/gi/gi_screen_probe.js';
import {encodeFloat16,decodeFloat16} from '../../../engine/.test-dist/core/Float16.js';
export async function runBalancedPriorMixtureControl(device){
 const owned=[],S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC,U=GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,T=GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.COPY_SRC;
 const buf=(size,usage,data)=>{const b=device.createBuffer({size,usage});owned.push(b);if(data)device.queue.writeBuffer(b,0,data);return b};
 const tex=(format,size)=>{const t=device.createTexture({format,size,usage:T});owned.push(t);return t};
 const write=(t,a)=>device.queue.writeTexture({texture:t},a,{bytesPerRow:a.byteLength/t.height},[t.width,t.height]);
 const p2=(a,b)=>(encodeFloat16(a)|(encodeFloat16(b)<<16))>>>0;
 const read=async b=>{const dst=buf(b.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),e=device.createCommandEncoder();e.copyBufferToBuffer(b,0,dst,0,b.size);device.queue.submit([e.finish()]);await dst.mapAsync(GPUMapMode.READ);const arr=dst.getMappedRange().slice(0);dst.unmap();return arr};
 const readTex=async t=>{const dst=buf(256,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),e=device.createCommandEncoder();e.copyTextureToBuffer({texture:t},{buffer:dst,bytesPerRow:256},[1,1]);device.queue.submit([e.finish()]);await dst.mapAsync(GPUMapMode.READ);const arr=new Uint32Array(dst.getMappedRange().slice(0,16));dst.unmap();return arr};
 const mk=async(code,entry)=>{const module=device.createShaderModule({code});const info=await module.getCompilationInfo();assert.deepEqual(info.messages.filter(x=>x.type==='error').map(x=>`${x.lineNum}:${x.message}`),[]);return device.createComputePipelineAsync({layout:'auto',compute:{module,entryPoint:entry}})};
 try{
  const screenModule=device.createShaderModule({code:giScreenProbeScreenTraceWgsl(device.features.has('subgroups'),8,true,true)});const info=await screenModule.getCompilationInfo();assert.deepEqual(info.messages.filter(x=>x.type==='error').map(x=>`${x.lineNum}:${x.message}`),[]);
  const priorControlCode=giScreenProbeScreenTraceWgsl(device.features.has("subgroups"),8,true,true)+`
@group(3) @binding(0) var<storage,read_write> test_beta:array<vec2f>;
@compute @workgroup_size(1) fn test_prior_beta(){
 test_beta[0]=gi_balance_prior_beta(vec3f(1),vec3f(0),vec3f(1),vec3f(0));
 test_beta[1]=gi_balance_prior_beta(vec3f(1),vec3f(0.0036),vec3f(1),vec3f(0));
 test_beta[2]=gi_balance_prior_beta(vec3f(1),vec3f(0),vec3f(2),vec3f(0.0144));
}`;
  const bp=await mk(priorControlCode,"test_prior_beta"),bbuf=buf(24,S),bg=device.createBindGroup({layout:bp.getBindGroupLayout(3),entries:[{binding:0,resource:{buffer:bbuf}}]});
  {const e=device.createCommandEncoder(),pass=e.beginComputePass();pass.setPipeline(bp);for(let i=0;i<3;i++)pass.setBindGroup(i,device.createBindGroup({layout:bp.getBindGroupLayout(i),entries:[]}));pass.setBindGroup(3,bg);pass.dispatchWorkgroups(1);pass.end();device.queue.submit([e.finish()]);}
  const priorBeta=[...new Float32Array(await read(bbuf))];assert.equal(priorBeta[0],1);assert.equal(priorBeta[1],0);assert.ok(Math.abs(priorBeta[2]-.5)<1e-6&&Math.abs(priorBeta[3]-.06)<1e-6);assert.ok(Math.abs(priorBeta[4]-.5)<1e-6&&Math.abs(priorBeta[5]-.06)<1e-6);
  const data=new ArrayBuffer(GI_SCREEN_PROBE_PARAMS_BYTES),u=new Uint32Array(data),f=new Float32Array(data);u.set([16,16,1,1,16,8,4,0,0,0,0,40,1,1,1,1|2|4194304]);f[48]=f[49]=1;f[51]=1;
  const params=buf(data.byteLength,U,data),geom=buf(32,S,new Float32Array([0,0,-2,2,0,0,1,1]));
  const oct=tex('rgba16float',[8,8]),cur=tex('rgba16float',[1,1]),old=tex('rgba16float',[1,1]),age=tex('r32uint',[1,1]);
  const meta=Uint16Array.from([0,0,encodeFloat16(2),encodeFloat16(1)]);write(cur,meta);write(old,meta);write(age,new Uint32Array([p2(40,0)]));
  write(oct,Uint16Array.from({length:64*4},(_,i)=>encodeFloat16(i%4===3?1:0.5)));
  const out0=tex('rgba32uint',[1,1]),out1=tex('rgba32uint',[1,1]),outMeta=tex('rgba16float',[1,1]),outOct=tex('rgba16float',[8,8]),tmp0=tex('rgba32uint',[1,1]),tmp1=tex('rgba32uint',[1,1]);
  const sky=buf(64*4,S),env=buf(32,S),samples=buf(64,S),dirs=buf(32,S),receipt=buf(80,S),world=buf(48,U,new Uint32Array([0,0,0,0,0,0,0,9,0,0,0,3]));
  const ids=tex('r32uint',[16,16]),prior=tex('r32uint',[16,16]);write(ids,new Uint32Array(256).fill(1));write(prior,new Uint32Array(256).fill(1));const rev=buf(32,S,new Uint32Array([1,1,1,1,1,1,1,1]));
  const p=await mk(giScreenProbeOctSpatialShWgsl(8,false,null,false,false,true),'gi_screen_probe_oct_spatial_sh');
  const b=(binding,buffer)=>({binding,resource:{buffer}}),t=(binding,texture)=>({binding,resource:texture.createView()});
  const g0=device.createBindGroup({layout:p.getBindGroupLayout(0),entries:[b(0,params),b(1,geom),t(2,oct),t(3,cur),t(4,age),t(5,out0),t(6,out1),t(7,outMeta),t(8,outOct),b(9,sky),b(10,env),b(11,samples),b(12,dirs)]});
  const g1=device.createBindGroup({layout:p.getBindGroupLayout(1),entries:[t(0,ids),t(1,prior),t(2,old),b(3,rev),b(4,world),b(5,receipt)]});
  const sh=await mk(giScreenProbeShSpatialWgsl(1,0,false,false,false,true),'gi_screen_probe_sh_spatial');
  const sg=device.createBindGroup({layout:sh.getBindGroupLayout(0),entries:[b(0,params),b(1,geom),t(2,out0),t(3,out1),t(4,outMeta),t(5,tmp0),t(6,tmp1),b(7,env),b(8,receipt)]});
  function rays(L,missing=false){const a=new Uint32Array(16),d=new Uint32Array(8);for(let i=4;i<8;i++){const l=Array.isArray(L)?L[i-4]:L;a[i*2]=p2(l,l);a[i*2+1]=p2(l,missing&&i===7?-1:1);d[i]=448|i;}device.queue.writeBuffer(samples,0,a);device.queue.writeBuffer(dirs,0,d)}
  async function run(frame,flags=1|2|4194304,beta=1){if((frame&1)===0){const cand=new ArrayBuffer(16);new Float32Array(cand).set([beta,beta===1?0:.03/beta]);new Uint32Array(cand).set([frame,0],2);device.queue.writeBuffer(receipt,64,cand)}u[6]=frame;u[15]=flags;device.queue.writeBuffer(params,0,data);const e=device.createCommandEncoder(),pass=e.beginComputePass();pass.setPipeline(p);pass.setBindGroup(0,g0);pass.setBindGroup(1,g1);pass.dispatchWorkgroups(1);pass.setPipeline(sh);pass.setBindGroup(0,sg);pass.dispatchWorkgroups(1);pass.end();device.queue.submit([e.finish()]);const r=await read(receipt),words=new Uint32Array(r),mom=new Float32Array(r);return {identity:[...words.slice(12,16)],blend:[...words.slice(16,20)],beta:mom[16],cv:mom[17],mom:[...mom.slice(0,12)],raw:[...await readTex(out0)],sh0:[...await readTex(tmp0)],sh1:[...await readTex(tmp1)]}}
  rays(.75);const current=await run(4);assert.deepEqual(current.identity,[4,1,9,3]);for(let i=0;i<12;i+=4){assert.ok(Math.abs(current.mom[i]-.375)<1e-6);assert.ok(Math.abs(current.mom[i+3]-.1875)<1e-6);assert.ok(Math.abs(current.mom[i+1])<1e-6&&Math.abs(current.mom[i+2])<1e-6)}
  assert.ok(current.sh1[3]&0x8000);assert.notDeepEqual(current.raw,current.sh0);
  const priorFrame=await run(5);assert.deepEqual(priorFrame.identity,current.identity);assert.deepEqual(priorFrame.mom,current.mom);
  const expired=await run(7);assert.equal(expired.identity[1],0);assert.equal(expired.sh1[3]&0x8000,0);
  rays(.75,true);const missing=await run(8);assert.equal(missing.identity[1],0);assert.equal(missing.sh1[3]&0x8000,0);
  rays(0);const zero=await run(10);assert.deepEqual(zero.identity,[10,1,9,3]);assert.ok(zero.mom.every(x=>x===0));assert.ok(zero.sh1[3]&0x8000); // stochastic zero, distinct from old structural history
  const dirty=await run(11,1|2);assert.equal(dirty.identity[1],0);
  const expectMix=(r,beta)=>{const prior=decodeFloat16(r.raw[0]&65535),fresh=r.mom[0],expected=prior*(1-beta)+fresh*beta;const nearest=encodeFloat16(expected),v=decodeFloat16(nearest),lo=v<=expected?v:decodeFloat16(nearest-1),hi=v>=expected?v:decodeFloat16(nearest+1);const actual=decodeFloat16(r.sh0[0]&65535);assert.ok(actual===lo||actual===hi);assert.equal(r.sh1[3]&0x8000,0);assert.equal(r.blend[3],4);return expected};
  rays(.75);const partial=await run(14,1|2|4194304,.5);assert.equal(partial.beta,.5);assert.equal(partial.blend[2],14);const partialExpected=expectMix(partial,.5);const partialAge1=await run(15);assert.deepEqual(partialAge1.blend,partial.blend);expectMix(partialAge1,.5);
  rays([.25,.5,.75,1]);const angular=await run(16,1|2|4194304,.5);assert.equal(angular.mom[0],.3125);const angularExpected=expectMix(angular,.5);assert.ok(Math.hypot(...angular.mom.slice(1,4))<=angular.mom[0]+1e-6);
  rays(0);const partialZero=await run(18,1|2|4194304,.5);assert.equal(partialZero.mom[0],0);assert.ok(expectMix(partialZero,.5)>0);
  rays(.75,true);const partialMissing=await run(20,1|2|4194304,.5);assert.equal(partialMissing.identity[1],0);assert.equal(partialMissing.sh1[3]&0x8000,0);
  rays(.75);await run(22);write(prior,new Uint32Array(256).fill(2));const changed=await run(23);assert.equal(changed.identity[1],0);
  return {passed:true,actualProduction:true,actualFourRays:true,priorBeta,partial,partialExpected,partialAge1,angular,angularExpected,partialZero,partialMissing,current,priorFrame,expired,missing,zero,dirty,changed};
 }finally{await device.queue.onSubmittedWorkDone();for(const r of owned)r.destroy()}
}


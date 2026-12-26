import assert from "node:assert/strict";
import { reflectionRetainedFrontierLayout,REFL_RETAINED_CAPTURE_WGSL,REFL_RETAINED_RESTORE_WGSL } from "../../.test-dist/shaders/sssr/refl_retained_frontier.js";
import {giForwardPathBytes} from "../../.test-dist/shaders/gi/gi_forward_incident.js";
/** Actual private producer/consumer alias contract. Distinct two physical
 * chunk identities; complete path payload, original ray, source receipt and
 * true origin must survive overwrite and dense remapping. Actual continuation
 * execution itself is independently covered by transport-forward-incident. */
export async function runReflectionRetainedFrontierGpu(device){
 const n=128,pathBytes=giForwardPathBytes(true,true),words=pathBytes/4,align=device.limits.minStorageBufferOffsetAlignment;
 const stride=pathBytes+128,start=Math.ceil(n*16/align)*align,total=start+64+3*stride;
 const layout=reflectionRetainedFrontierLayout(total,n,pathBytes,align);
 assert.deepEqual(layout,{offset:start,capacity:3,stride});
 assert.equal(reflectionRetainedFrontierLayout(start+63,n,pathBytes,align).capacity,0);
 const usage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST;
 const buffers=[];const make=(size,flags=usage)=>{const b=device.createBuffer({size,usage:flags});buffers.push(b);return b;};
 const dataBuf=(data,flags=usage)=>{const b=make(data.byteLength,flags);device.queue.writeBuffer(b,0,data);return b;};
 const hitWork=make(total,usage|GPUBufferUsage.INDIRECT),paths=make(n*pathBytes),map=make(n*4),next=make(n*48),primary=make(n*48),origins=make(n*16),outgoing=make(n*16),counts=make(400*4),args=make(48,usage|GPUBufferUsage.UNIFORM|GPUBufferUsage.INDIRECT);
 const capture=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:REFL_RETAINED_CAPTURE_WGSL}),entryPoint:"main"}});
 const restore=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:REFL_RETAINED_RESTORE_WGSL}),entryPoint:"main"}});
 const encoder=device.createCommandEncoder(),header=new Uint32Array(16);header.set([0,1,1,0,0,1,1,0,0,1,1,0]);
 encoder.copyBufferToBuffer(dataBuf(header),0,hitWork,start,64);encoder.clearBuffer(counts);
 const retained={buffer:hitWork,offset:start,size:64+3*stride},receipts={buffer:hitWork,size:n*16};
 const expected=new Map();
 const copy=(data,dst,offset=0)=>encoder.copyBufferToBuffer(dataBuf(data),0,dst,offset,data.byteLength);
 const markers=[make(n*16,GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC),make(n*16,GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC)];
 for(const [batch,ids] of [[0,[5,9]],[1,[2,6]],[2,[]]]){
   const values=(length,salt)=>Uint32Array.from({length},(_,j)=>(0x3f000000+batch*0x10000+salt*0x1000+j)>>>0);
   const p=values(n*words,1),r=values(n*12,2),o=values(n*4,3),hr=values(n*4,4),nr=values(n*12,5),m=new Uint32Array(n);
   for(let i=0;i<n;i++)hr[i*4+3]=0;
   for(let j=0;j<ids.length;j++){const original=ids[j];m[j]=original;p[original*words]=1;p[original*words+1]=j;expected.set(batch*n+original,{path:p.slice(original*words,(original+1)*words),next:nr.slice(j*12,(j+1)*12),primary:r.slice(original*12,(original+1)*12),origin:o.slice(original*4,(original+1)*4),receipt:hr.slice(original*4,(original+1)*4)});}
   copy(p,paths);copy(r,primary);copy(o,origins);copy(hr,hitWork);copy(nr,next);copy(m,map);
   const a=new Uint32Array([Math.ceil(ids.length/32),1,1,ids.length,Math.ceil(ids.length/64),1,1,ids.length,Number(ids.length>0),1,1,0]);copy(a,args);
   const chunk=dataBuf(new Uint32Array([batch,batch*n,n,7]),GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
   const resources=[{buffer:args,size:16},{buffer:map},{buffer:next},{buffer:paths},{buffer:primary},{buffer:origins},receipts,retained,{buffer:chunk},{buffer:counts}];
   const pass=encoder.beginComputePass();pass.setPipeline(capture);pass.setBindGroup(0,device.createBindGroup({layout:capture.getBindGroupLayout(0),entries:resources.map((resource,binding)=>({binding,resource}))}));pass.dispatchWorkgroupsIndirect(args,16);pass.end();
   if(batch<2)encoder.copyBufferToBuffer(hitWork,0,markers[batch],0,n*16);
 }
 // Third empty batch has overwritten all primary and path storage. Restore
 // retained actual rows only, at a new dense index and original source key.
 encoder.copyBufferToBuffer(hitWork,start,args,0,48);
 const restored=[retained,{buffer:map},{buffer:next},{buffer:paths},{buffer:primary},{buffer:origins},receipts,{buffer:outgoing}];
 const pass=encoder.beginComputePass();pass.setPipeline(restore);pass.setBindGroup(0,device.createBindGroup({layout:restore.getBindGroupLayout(0),entries:restored.map((resource,binding)=>({binding,resource}))}));pass.dispatchWorkgroupsIndirect(args,16);pass.end();
 const captures=[[args,0,48],[counts,397*4,12],[hitWork,0,n*16],[paths,0,n*pathBytes],[next,0,n*48],[primary,0,n*48],[origins,0,n*16],[map,0,n*4],[outgoing,0,n*16],[markers[0],0,n*16],[markers[1],0,n*16],[hitWork,start,64]];
 const output=[];for(const [src,offset,size] of captures){const b=make(size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);encoder.copyBufferToBuffer(src,offset,b,0,size);output.push(b);}
 device.queue.submit([encoder.finish()]);await device.queue.onSubmittedWorkDone();
 const raw=[];for(const b of output){await b.mapAsync(GPUMapMode.READ);raw.push(new Uint32Array(b.getMappedRange().slice(0)));b.unmap();}
 try{
 const [a,debt,rec,p,nr,pr,o,m,lo,m0,m1,h]=raw;
 assert.equal(a[3],3);assert.equal(a[7],3);assert.equal(a[8],1);assert.equal(h[12],4);assert.deepEqual([...debt],[1,1,3]);
 const captured=[];for(let i=0;i<3;i++){
  const key=rec[i*4+3]&0x3fffffff;assert.ok(rec[i*4+3]&0x40000000);assert.ok(!captured.includes(key));captured.push(key);
  const x=expected.get(key);assert.ok(x);const path=x.path.slice();path[1]=i;
  assert.deepEqual(p.slice(i*words,(i+1)*words),path);assert.deepEqual(nr.slice(i*12,(i+1)*12),x.next);
  assert.deepEqual(pr.slice(i*12,(i+1)*12),x.primary);assert.deepEqual(o.slice(i*4,(i+1)*4),x.origin);
  assert.deepEqual(rec.slice(i*4,i*4+3),x.receipt.slice(0,3));assert.equal(m[i],i);assert.deepEqual(lo.slice(i*4,(i+1)*4),new Uint32Array(4));
 }
 for(const [batch,source] of [[0,m0],[1,m1]])for(const key of expected.keys())if(Math.floor(key/n)===batch)assert.equal(source[(key%n)*4+3]===0x80000000,captured.includes(key));
 assert.ok(nr.slice(3*12,64*12).every(v=>v===0),"actual padding cleared, no stale ray work");
 return {captured:captured.sort((x,y)=>x-y),requested:4,admitted:3,explicitDebt:1,exactPathWords:words,originalReceiverIdentity:true,actualPaddingZero:true};
 }finally{for(const b of buffers)b.destroy();}
}

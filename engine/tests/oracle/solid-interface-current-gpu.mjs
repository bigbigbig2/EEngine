import assert from 'node:assert/strict';
import {giSecondaryEventResetWgsl,giSecondaryEventTailWgsl,giSecondarySolidScatterPartitionWgsl,giSecondaryEventPartitionWgsl} from '../../.test-dist/shaders/gi/gi_secondary_events.js';
import {glassLocalOpticalInterfaceWgsl,glassLocalOpticalResolveWgsl} from '../../.test-dist/shaders/lighting/glass_local_interface.js';
import {giForwardSecondarySeedWgsl,giForwardSecondaryDirectWgsl} from '../../.test-dist/shaders/gi/gi_forward_secondary.js';
import {giForwardPathArenaBytes} from '../../.test-dist/shaders/gi/gi_forward_incident.js';
import {giCompactFactArenaLayout,giCompactFactArenaFooter} from '../../.test-dist/shaders/gi/gi_scene_query.js';
import {giCompactMaterialArenaLayout,giCompactMaterialArenaFooter} from '../../.test-dist/shaders/gi/gi_scene_material.js';
import {GPU_INSTANCE_FLAGS as F} from '../../.test-dist/gpu/GpuInstanceAbi.js';

// Actual production solid cohort and strict direct support. The exact Native
// closure packet preserves rough, delta, diffuse, and mixed unsupported lanes;
// only the certified source shell removes straight links that must cross it.
export async function runSolidInterfaceCurrentGpu(device){
 const count=65,lease=79,all=[];
 const S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST,A=S|GPUBufferUsage.INDIRECT|GPUBufferUsage.UNIFORM,U=GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST;
 const make=(size,usage=S,data=null)=>{const b=device.createBuffer({size,usage});all.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
 const initArgs=n=>new Uint32Array([Math.ceil(n/32),1,1,n,Math.ceil(n/64),1,1,n,0,1,1,0]);
 const args=(n=0)=>make(48,A,initArgs(n));
 const ch=giCompactFactArenaLayout(count,device.limits.minStorageBufferOffsetAlignment),cm=giCompactMaterialArenaLayout(count,count);
 const h=new Uint32Array(ch.bytes/4),hf=new Float32Array(h.buffer),m=new Uint32Array(cm.bytes/4),mf=new Float32Array(m.buffer);
 h.set(giCompactFactArenaFooter(ch),ch.footerOffset/4);m.set(giCompactMaterialArenaFooter(cm),cm.footerOffset/4);
 const path=new Uint32Array(giForwardPathArenaBytes(count,true,false)/4),pf=new Float32Array(path.buffer);
 path.set([count,2,0,1+13*count]);
 const common=i=>4+i*16,head=i=>4+count*16+i*4,bound=i=>4+count*20+i*32;
 const rd=new Float32Array(count*12),orig=new Float32Array(count*4),complex=new Uint32Array(count*2);
 const cert=new Uint32Array(4*(1+count*2+count*5)),cf=new Float32Array(cert.buffer);
 cert.set([count,1,lease,count]);
 let front=0,back=0;const expected=new Set(),residue=new Set(),skipped=new Set();
 for(let i=0;i<count;i++){
   const inside=i%2===1,x=i*.03125,rough=i%5===0?0:.018,kind=rough===0?7:6,t=kind===7?1:.93;
   const fl=F.Active|F.Transparent|F.CastsShadow|F.ReceivesShadow;
   h.set([1,i,13,fl,1,2,i,0],i*20);hf.set([1,.25,.25,Number(!inside)],i*20+8);hf.set([0,0,1,1],ch.geometricOffset/4+i*4);
   rd.set([x,0,1,0,0,0,-1,512],i*12);orig.set([x,0,1,1],i*4);
   const a=i*24,b=cm.extensionOffset/4+i*24;
   mf.set([.94*(1-t),.98*(1-t),.97*(1-t),0,.0426,.0426,.0426,1,0,0,1,rough,0,0,1,0,0,0,0,1,1,1,1,1],a);m[a+15]=kind;
   mf.set([.94,.98,.97,t,.2,.3,.4,1.52,.04,0,0,0,0,0,1,0,0,0,0,0,0,0,0,0],b);m[cm.mapOffset/4+i]=i;
   path.set([Number(inside),lease,1,0x3f800000],head(i));if(inside){path.set([i,i+1,1,2],bound(i));pf.set([.2,.3,.4,1.52],bound(i)+4);}
   const box=4+i*8,ca=4*(1+count*2+i*5);
   cf.set([x-1,-1,-1,0,x+1,1,1,0],box);cert[box+3]=(i|0x80000000)>>>0;cert[box+7]=ca/4;
   cert.set([i,13,1,2,i,1,count,i],ca);cf.set([.2,.3,.4,1.52],ca+8);cert.set([i+1,1,1,0,0,count,0,0],ca+12);
   // Controls retain true mixed complex material (thin coat, invalid Native,
   // absent extension). They are not allowed into specialized solid shader.
   if(i%11===0){mf[b+10]=1;mf[b+15]=.3;mf[b+19]=.2;residue.add(i);}
   else if(i%13===0){mf[a+23]=0;residue.add(i);}
   else if(i%17===0){m[cm.mapOffset/4+i]=0xffffffff;residue.add(i);}
   else if(i%19===0){path[common(i)]=2;skipped.add(i);}
   else{expected.add(i);if(inside)back++;else front++;}
   complex[(count-1-i)*2]=i;complex[(count-1-i)*2+1]=i;
 }
 const sourceArgs=args(count),sourceLanes=make(complex.byteLength,S,complex),optical=make(count*8),solidArgs=args(),resArgs=args();
 const rays=make(rd.byteLength,S,rd),hits=make(h.byteLength,S,h),mt=make(m.byteLength,S,m),origins=make(orig.byteLength,S,orig),bounds=make(cert.byteLength,S,cert),wave=make(16,U,new Uint32Array([23,count,lease,1024])),zero=make(count*16);
 const branch=()=>({paths:make(path.byteLength,S,path),rays:make(count*48),map:make(count*4),args:args(),out:make(count*16)});
 const baseline=branch(),candidate=branch();
 const p=(code,label)=>device.createComputePipelineAsync({label,layout:'auto',compute:{module:device.createShaderModule({code,label}),entryPoint:'main'}});
 const codes=[
  [giSecondarySolidScatterPartitionWgsl(false),'Actual solid partition'],
  [giForwardSecondarySeedWgsl(false,true,true,true,false,false,'complex',true,true),'Original complete solid seed'],
  [giForwardSecondarySeedWgsl(false,true,false,true,false,false,'solid',true,true),'Dedicated solid seed'],
  [giForwardSecondaryDirectWgsl(false,false,false,true,false,true,false,'solid',true,true),'Dedicated solid direct'],
  [giForwardSecondarySeedWgsl(true,true,false,true,true,false,'solid',true,true),'Dedicated solid continuing gas-enabled seed'],
  [giForwardSecondaryDirectWgsl(true,true,true,true,false,true,true,'solid',true,true),'Dedicated gas-enabled direct'],
  [giSecondarySolidScatterPartitionWgsl(true),'Actual gas-aware solid partition'],
  [giSecondaryEventResetWgsl(true,true,true,true),'Actual local/solid active reset'],
  [giSecondaryEventTailWgsl(true,true,true),'Actual local/solid tail'],
  [glassLocalOpticalInterfaceWgsl(1,true),'Actual one-bank closed solid direct event source'],
  [glassLocalOpticalInterfaceWgsl(3,true),'Actual three-bank closed solid direct event source'],
  [glassLocalOpticalResolveWgsl(true),'Actual medium local prefix debt resolve'],
  [glassLocalOpticalResolveWgsl(false),'Actual vacuum local prefix debt resolve'],
  [giForwardSecondaryDirectWgsl(true,true,true,true,false,true,true,'solid',true,true,true),'Actual physical/cloud/gas local prefix debt direct'],
  [giForwardSecondaryDirectWgsl(false,false,true,true,false,true,false,'solid',true,true,true),'Actual vacuum local prefix debt direct'],
 ];
 const ps=await Promise.all(codes.map(([code,label])=>p(code,label))),[split,oldSeed,solidSeed,solidDirect]=ps;
 const E=(binding,buffer,size)=>({binding,resource:{buffer,...(size?{size}:{})}}),g=(p,entries)=>device.createBindGroup({layout:p.getBindGroupLayout(0),entries});
 const enc=device.createCommandEncoder(),pass=enc.beginComputePass();
 const dispatch=(p,entries,indirect)=>{pass.setPipeline(p);pass.setBindGroup(0,g(p,entries));pass.dispatchWorkgroupsIndirect(indirect,16);};
 dispatch(split,[E(0,sourceArgs,16),E(1,wave),E(2,candidate.paths),E(3,mt),E(4,sourceLanes),E(5,optical),E(6,solidArgs),E(7,resArgs)],sourceArgs);
 const seed=(p,b,l,ac)=>dispatch(p,[E(1,wave),E(2,rays),E(3,hits),E(4,mt),E(5,zero),E(6,b.paths),E(7,b.rays),E(8,b.map),E(9,b.args),E(10,b.out),E(11,l),E(12,ac,16),E(13,origins),E(14,bounds)],ac);
 seed(oldSeed,baseline,sourceLanes,sourceArgs);seed(solidSeed,candidate,optical,solidArgs);seed(oldSeed,candidate,optical,resArgs);pass.end();
 const readbacks=[];const read=b=>{const q=make(b.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);enc.copyBufferToBuffer(b,0,q,0,b.size);readbacks.push(q);return q;};
 const sr=read(solidArgs),rr=read(resArgs),lr=read(optical),a=[baseline.paths,baseline.rays,baseline.map,baseline.args,baseline.out].map(read),b=[candidate.paths,candidate.rays,candidate.map,candidate.args,candidate.out].map(read);
 device.queue.submit([enc.finish()]);await device.queue.onSubmittedWorkDone();for(const r of readbacks)await r.mapAsync(GPUMapMode.READ);
 const w=q=>new Uint32Array(q.getMappedRange());assert.equal(w(sr)[3],expected.size);assert.equal(w(rr)[3],residue.size);const ls=w(lr);const seen=new Set();
 for(let i=0;i<expected.size;i++){const j=ls[i*2];assert.ok(expected.has(j)&&!seen.has(j));seen.add(j);}
 for(let i=0;i<residue.size;i++){const j=ls[(count-1-i)*2];assert.ok(residue.has(j)&&!seen.has(j));seen.add(j);}
 const [ap,ar,am,aa,ao]=a.map(w),[bp,br,bm,ba,bo]=b.map(w),map=new Map();assert.equal(aa[3],ba[3]);
 for(let i=0;i<ba[3];i++)map.set(bm[i],i);
 for(let i=0;i<aa[3];i++){const j=map.get(am[i]);assert.ok(j!==undefined);for(let k=0;k<12;k++)assert.equal(ar[i*12+k],br[j*12+k],`actual ray ${am[i]}/${k}`);}
 let positive=0;for(let i of expected){assert.ok(ap[common(i)]===1||ap[common(i)]===2);if(ap[common(i)]===1)positive++;}
 for(let i=0;i<count;i++){const c=common(i),hb=head(i);for(let k=0;k<16;k++){if(k===1&&ap[c]===1)continue;assert.equal(ap[c+k],bp[c+k],`path ${i}/${k}`);}for(let k=0;k<4;k++)assert.equal(ap[hb+k],bp[hb+k]);for(let k=0;k<32;k++)assert.equal(ap[bound(i)+k],bp[bound(i)+k]);for(let k=0;k<4;k++)assert.equal(ao[i*4+k],bo[i*4+k]);}
 const solved=aa[3];for(const q of readbacks)q.unmap();
 // Real positive directional light: exterior-facing rough interfaces issue
 // true direct requests; an inside-facing source of the certified shell
 // cannot directly reach infinity. Same exact old direct path requested it.
 const directWave=make(16,U,new Uint32Array([23,count,lease,32]));
 const initial=make(path.byteLength,S,path),grid=make(32,U,new Uint32Array([0,0,0,0,1,0,0,1])),gd=make(256),light=make(64,S,new Float32Array([0,0,1,2,1,2,3,0,0,0,0,0,0,0,0,0]));
 const oldDirect=await p(giForwardSecondaryDirectWgsl(false,false,false,true,true,true,false,'complex',true,true),'Original true strict direct');
 const local=(pipe,lanes,ac)=>{const requests=make(count*64),result=make(count*16),a=args();const e=device.createCommandEncoder(),c=e.beginComputePass();c.setPipeline(pipe);c.setBindGroup(0,g(pipe,[E(1,directWave),E(2,rays),E(3,requests),E(4,result),E(5,a),E(6,grid),E(7,light),E(8,gd),E(9,hits),E(10,mt),E(11,initial),E(12,lanes),E(13,ac,16),E(14,bounds)]));c.dispatchWorkgroupsIndirect(ac,16);c.end();const out=make(result.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),nr=make(a.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);e.copyBufferToBuffer(result,0,out,0,out.size);e.copyBufferToBuffer(a,0,nr,0,nr.size);device.queue.submit([e.finish()]);return {out,nr};};
 const newD=local(solidDirect,optical,solidArgs);
 // Feed the same actual selected solid membership in the complete shader's
 // reverse queue convention; not all mixed/residual lanes.
 const rev=new Uint32Array(count*2);let j=0;for(const i of expected){rev.set([i,i],(count-1-j++)*2);}const reverse=make(rev.byteLength,S,rev),oldD=local(oldDirect,reverse,solidArgs);
 await device.queue.onSubmittedWorkDone();for(const x of [newD,oldD]){await x.out.mapAsync(GPUMapMode.READ);await x.nr.mapAsync(GPUMapMode.READ);}
 let excluded=0,external=0;const nd=new Float32Array(newD.out.getMappedRange()),od=new Float32Array(oldD.out.getMappedRange());
 for(const i of expected){if(i%2===1){assert.equal(nd[i*4+3],1);assert.equal(nd[i*4],0);if(od[i*4+3]<0)excluded++;}else if(od[i*4+3]<0){assert.equal(nd[i*4+3],od[i*4+3]);external++;}}
 assert.ok(excluded>0&&external>0&&positive>0);
 const oldReq=w(oldD.nr)[3],newReq=w(newD.nr)[3];assert.equal(oldReq-newReq,excluded);
 for(const q of [newD,oldD]){q.out.unmap();q.nr.unmap();}
 // Real continuing partition: a local owner marks the actual current lane,
 // not a replacement PathID. Its qualified scalar solid bypasses terminal;
 // a genuine prior delta source still reaches the terminal frontier. The
 // original actual mixture and all ordinary residuals remain represented.
 const localSet=new Set(),deltaSet=new Set(),tagMap=new Uint32Array(count),partPath=path.slice(),partF=new Float32Array(partPath.buffer);
 for(let i=0;i<count;i++){tagMap[i]=i;if(!skipped.has(i)){partPath[common(i)]=1;partF[common(i)+11]=1;}
   if(expected.has(i)&&i%5===0){deltaSet.add(i);partF[common(i)+11]=2;}else if(expected.has(i)&&i%2===1){localSet.add(i);tagMap[i]=(i|0x80000000)>>>0;}}
 const partition=await p(giSecondaryEventPartitionWgsl(true,true,false,false,true,true,false,false),'Actual local solid marker to shared scatter');
 const pe=make(partPath.byteLength,S,partPath),pm=make(tagMap.byteLength,S,tagMap),ev=make(count*8),oa=args(),ca=args(),term=make(count*8),ta=args(),tc=args(),outL=make(count*8),sa=args(),ra=args();
 const c2=device.createCommandEncoder(),p2=c2.beginComputePass();p2.setPipeline(partition);p2.setBindGroup(0,g(partition,[E(0,sourceArgs,16),E(1,wave),E(2,pe),E(3,mt),E(4,ev),E(5,oa),E(6,ca),E(7,pm),E(9,hits),E(10,term),E(11,ta),E(12,tc)]));p2.dispatchWorkgroupsIndirect(sourceArgs,16);
 p2.setPipeline(split);p2.setBindGroup(0,g(split,[E(0,ca,16),E(1,wave),E(2,pe),E(3,mt),E(4,ev),E(5,outL),E(6,sa),E(7,ra)]));p2.dispatchWorkgroupsIndirect(ca,16);p2.end();
 const rb=[ev,ca,term,tc,outL,sa,ra].map(v=>{const q=make(v.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);c2.copyBufferToBuffer(v,0,q,0,v.size);return q;});device.queue.submit([c2.finish()]);for(const r of rb)await r.mapAsync(GPUMapMode.READ);const [el,cc,tl,tt,sl,sc,rc]=rb.map(w);
 const tags=new Set();for(let i=0;i<cc[3];i++){const at=(count-1-i)*2,j=el[at+1];assert.equal(el[at]&0x7fffffff,j);if(el[at]>>>31)tags.add(j);}
 assert.deepEqual([...tags].sort((a,b)=>a-b),[...localSet].sort((a,b)=>a-b));const delta=new Set();for(let i=0;i<tt[3];i++)delta.add(tl[(count-1-i)*2+1]);assert.deepEqual([...delta].sort((a,b)=>a-b),[...deltaSet].sort((a,b)=>a-b));
 assert.equal(sc[3],expected.size-deltaSet.size);assert.equal(rc[3],residue.size);const final=new Set();for(let i=0;i<sc[3];i++){assert.equal(sl[i*2],sl[i*2+1]);assert.ok(expected.has(sl[i*2])&&!deltaSet.has(sl[i*2]));final.add(sl[i*2]);}for(const j of localSet)assert.ok(final.has(j));for(const r of rb)r.unmap();for(const x of all)x.destroy();
 return {count,solid:expected.size,residual:residue.size,skipped:skipped.size,front,back,positive,solved,bitwisePath:true,directOld:oldReq,directNew:newReq,certifiedExteriorExcluded:excluded,exteriorPositiveRetained:external,localDirectEventCount:localSet.size,realDeltaTerminalRetained:deltaSet.size,actualLocalTagStripped:true,compiledActualProfiles:ps.length,correctnessOnly:true};
}

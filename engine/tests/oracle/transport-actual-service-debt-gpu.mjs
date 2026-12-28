import {GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES} from "../../../engine/.test-dist/shaders/gi/gi_surface_direct_abi.js";
// Copy to .local/validation/R4-R5 before importing. Actual shipped reset,
// active-bitset decay, bounded compaction and apply, not a scheduler replica.
import {
 giSurfaceCacheOwnerWgsl,GI_SURFACE_CACHE_CAPACITY,GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS,
 GI_SURFACE_CACHE_GEOMETRY_WORDS,GI_SURFACE_CACHE_IDENTITY_WORDS,GI_SURFACE_CACHE_SOURCE_WORDS,
 GI_SURFACE_CACHE_SOURCE_INCIDENT_WORDS,GI_SURFACE_CACHE_SERVICE_WORDS,GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS,
 GI_SURFACE_CACHE_SERVICE_DEBT_BIT,GI_SURFACE_CACHE_SERVICE_PHYSICAL_BIT,GI_SURFACE_CACHE_QUEUE_FIX_BIT,
 GI_SURFACE_CACHE_CAMERA_STILL_BIT,GI_SURFACE_CACHE_LIFE,GI_SURFACE_CACHE_STATE,
 GI_SURFACE_CACHE_QUERIED_BIT,GI_SURFACE_CACHE_DIRECT_BIT,GI_SURFACE_CACHE_DIRTY_DEBT_BIT,
 GI_SURFACE_CACHE_N_BIRTH,GI_SURFACE_CACHE_U_CELLS_RESPONSE,GI_SURFACE_CACHE_WORKGROUP
} from "../../../engine/.test-dist/shaders/gi/gi_surface_cache.js";
export async function runActualServiceDebtControl(device){
 const C=GI_SURFACE_CACHE_CAPACITY,budget=2048,cap=GI_SURFACE_CACHE_U_CELLS_RESPONSE,
 serviceBase=C*(GI_SURFACE_CACHE_GEOMETRY_WORDS+GI_SURFACE_CACHE_IDENTITY_WORDS+1+GI_SURFACE_CACHE_SOURCE_WORDS+GI_SURFACE_CACHE_SOURCE_INCIDENT_WORDS),
 sourceBase=C*(GI_SURFACE_CACHE_GEOMETRY_WORDS+GI_SURFACE_CACHE_IDENTITY_WORDS+1),
 count=GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS,slots=2050,unqueried=2049,DEBT=1<<16,DIRECT=1<<17;
 const mode=budget|GI_SURFACE_CACHE_QUEUE_FIX_BIT|GI_SURFACE_CACHE_CAMERA_STILL_BIT|GI_SURFACE_CACHE_SERVICE_DEBT_BIT|GI_SURFACE_CACHE_SERVICE_PHYSICAL_BIT;
 const mod=device.createShaderModule({label:"actual world service debt scheduler",code:giSurfaceCacheOwnerWgsl(false)});
 const [reset,decay,compact,apply]=await Promise.all(["gi_surface_cache_reset_queues","gi_surface_cache_decay","gi_surface_cache_compact_queues","gi_surface_cache_apply"].map(entryPoint=>device.createComputePipelineAsync({label:entryPoint,layout:"auto",compute:{module:mod,entryPoint}})));
 const make=(label,size,usage=GPUBufferUsage.STORAGE)=>device.createBuffer({label,size,usage:usage|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});
 const keys=make("actual keys and bitset",(C+GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS)*4),life=make("actual life",C*4),
 geom=make("actual geometry and service data",(serviceBase+C*GI_SURFACE_CACHE_SERVICE_WORDS)*4),
 mat=make("actual material",C*12),ind=make("independent filter E/weight",C*16),sun=make("actual sun",C*4),local=make("actual local",C*8),
 world=make("actual source generation",GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES,GPUBufferUsage.UNIFORM),birth=make("actual birth queue",GI_SURFACE_CACHE_N_BIRTH*4),
 q=make("actual update and overflow queues",cap*4),counters=make("actual counters incl age",count*4),
 dec=make("actual decay control",16,GPUBufferUsage.UNIFORM),frame=make("actual frame control",16,GPUBufferUsage.UNIFORM),
 dirty=make("no dirty boxes",65536),staging=make("actual transport tuples",cap*48);
 const read=device.createBuffer({size:cap*4+count*4+slots*8,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
 const entries=(pairs)=>pairs.map(([binding,buffer])=>({binding,resource:{buffer}}));
 const g1=(pipe)=>device.createBindGroup({layout:pipe.getBindGroupLayout(1),entries:entries([[0,keys],[1,life],[2,geom],...(pipe===apply?[[3,mat]]:[]),[4,ind],[5,sun],[6,world],[7,local]])});
 const g3=(pipe,pairs)=>device.createBindGroup({layout:pipe.getBindGroupLayout(3),entries:entries(pairs)});
 const resetG=g3(reset,[[0,birth],[1,q],[2,counters],[3,dec]]),decayG=g3(decay,[[0,birth],[1,q],[2,counters],[3,dec],[10,dirty]]),compactG=g3(compact,[[1,q],[2,counters],[3,dec]]),applyG=g3(apply,[[1,q],[8,staging],[9,frame]]),decay1=g1(decay),apply1=g1(apply);
 const keyData=new Uint32Array(C+GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS),lifeData=new Uint32Array(slots),serviceData=new Uint32Array(slots),materials=new Uint32Array(slots*3),energy=new Uint32Array(slots*4);
 const ready=GI_SURFACE_CACHE_LIFE|(GI_SURFACE_CACHE_STATE.ready<<16);
 for(let i=0;i<slots;i++){
  keyData[i]=3;keyData[C+(i>>>5)]|=1<<(i&31);
  lifeData[i]=ready|(i<2049?GI_SURFACE_CACHE_QUERIED_BIT:0)|(i<1100?GI_SURFACE_CACHE_DIRECT_BIT:0)|(i===0?GI_SURFACE_CACHE_DIRTY_DEBT_BIT:0);
  // The radiance filter is deliberately cold (weight2), but true completed
  // physical source service is mature. The unrelated background is cold in
  // both systems and is never requested.
  serviceData[i]=i<2049?8:0;materials[i*3]=0x00ffffff;
  energy[i*4]=0x40004000;energy[i*4+1]=i<2049?0x40004000:0x00004000;
 }
 const provenance=new Uint32Array(slots*GI_SURFACE_CACHE_SOURCE_WORDS);
 for(let i=0;i<slots;i++)provenance[i*GI_SURFACE_CACHE_SOURCE_WORDS]=1;
 const w=new Uint32Array(12);w[7]=1;w[11]=0;
 device.queue.writeBuffer(keys,0,keyData);device.queue.writeBuffer(life,0,lifeData);device.queue.writeBuffer(geom,serviceBase*4,serviceData);device.queue.writeBuffer(geom,sourceBase*4,provenance);
 device.queue.writeBuffer(mat,0,materials);device.queue.writeBuffer(ind,0,energy);device.queue.writeBuffer(world,0,w);
 async function snapshot(cmd){
  cmd.copyBufferToBuffer(q,0,read,0,cap*4);cmd.copyBufferToBuffer(counters,0,read,cap*4,count*4);
  cmd.copyBufferToBuffer(geom,serviceBase*4,read,(cap+count)*4,slots*4);cmd.copyBufferToBuffer(life,0,read,(cap+count+slots)*4,slots*4);
  device.queue.submit([cmd.finish()]);await read.mapAsync(GPUMapMode.READ);const a=new Uint32Array(read.getMappedRange().slice(0));read.unmap();
  return {q:a.subarray(0,cap),c:a.subarray(cap,cap+count),service:a.subarray(cap+count,cap+count+slots),life:a.subarray(cap+count+slots)};
 }
 async function schedule(tick){
  device.queue.writeBuffer(dec,0,new Uint32Array([tick*2048,0,0,mode]));
  const cmd=device.createCommandEncoder(),pass=cmd.beginComputePass();pass.setPipeline(reset);pass.setBindGroup(3,resetG);pass.dispatchWorkgroups(Math.ceil(cap/GI_SURFACE_CACHE_WORKGROUP));
  pass.setPipeline(decay);pass.setBindGroup(1,decay1);pass.setBindGroup(3,decayG);pass.dispatchWorkgroups(Math.ceil(GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS/GI_SURFACE_CACHE_WORKGROUP));
  pass.setPipeline(compact);pass.setBindGroup(3,compactG);pass.dispatchWorkgroups(1);pass.end();return snapshot(cmd);
 }
 async function fulfill(s,tick,unknownSlot=-1){
  const data=new Float32Array(cap*8);
  for(let i=0;i<s.c[27];i++){
   if(s.q[i]===unknownSlot)continue;
   data[i*8]=4|32|(1<<8);data[i*8+1]=data[i*8+2]=data[i*8+3]=2/Math.PI;
  }
  device.queue.writeBuffer(staging,0,data);device.queue.writeBuffer(frame,0,new Uint32Array([tick,0,mode,1]));
  const cmd=device.createCommandEncoder(),pass=cmd.beginComputePass();pass.setPipeline(apply);pass.setBindGroup(1,apply1);pass.setBindGroup(3,applyG);pass.dispatchWorkgroups(Math.ceil(s.c[27]/GI_SURFACE_CACHE_WORKGROUP));pass.end();return snapshot(cmd);
 }
 const ensure=(condition,label)=>{if(!condition)throw Error(label);};
 try{
  const first=await schedule(1),selected=[...first.q.slice(0,first.c[27])],selectedSet=new Set(selected);
  ensure(first.c[27]===budget&&selectedSet.size===budget,"actual cap+1 not full or duplicate");
  ensure(!selectedSet.has(unqueried)&&selectedSet.has(0),"unrequested cold stole real demand or dirty missed");
  const missing=Array.from({length:2049},(_,i)=>i).find(i=>!selectedSet.has(i));
  ensure(missing!==undefined&&(first.service[missing]&DEBT)!==0,"actual unserved cap+1 debt disappeared");
  ensure((first.life[0]&GI_SURFACE_CACHE_DIRTY_DEBT_BIT)!==0,"dirty debt retired on enqueue");
  const completed=await fulfill(first,1,0);
  for(const i of selected)ensure(i===0?((completed.service[i]&255)===8&&(completed.service[i]&DEBT)!==0):(completed.service[i]===9),"actual complete/unknown maturity "+i+" "+completed.service[i]);
  ensure((completed.life[0]&GI_SURFACE_CACHE_DIRTY_DEBT_BIT)!==0,"dirty unknown retired on apply");
  ensure((completed.service[missing]&DEBT)!==0&&completed.service[unqueried]===0,"unserved/cold actual debt mismatch");
  // Actual disocclusion query on previously unrelated cold source, no
  // current sample for old unpaid dependencies. They must still be served.
  device.queue.writeBuffer(life,unqueried*4,new Uint32Array([ready|GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT]));
  const second=await schedule(2),next=[...second.q.slice(0,second.c[27])].sort((a,b)=>a-b),expected=[0,missing,unqueried].sort((a,b)=>a-b);
  ensure(JSON.stringify(next)===JSON.stringify(expected),"actual persistent debt/disocclusion "+JSON.stringify({next,expected}));
  ensure(((second.service[0]>>>8)&255)>=2&&((second.service[missing]>>>8)&255)>=2,"unserved actual age was reset");
  const done=await fulfill(second,2);
  ensure(done.service[0]===9&&done.service[missing]===9&&done.service[unqueried]===1,"actual observed maturity not independent of filter");
  ensure((done.life[0]&GI_SURFACE_CACHE_DIRTY_DEBT_BIT)===0,"actual complete dirty debt not paid");
  const third=await schedule(3);
  ensure(third.c[27]===0,"unrequested low filter history repeated "+third.c[27]);
  // True previously measured age histogram: 1488 saturated oldest direct
  // debts and 561 seven/31-tick direct debts. Oldest live at higher slots to
  // expose the exact former min(7,age) atomic-order starvation.
  const oldestStart=561;
  for(let i=0;i<2049;i++){serviceData[i]=8|((i>=oldestStart?255:(i&1?7:31))<<8)|DEBT|DIRECT;lifeData[i]=ready;}
  serviceData[unqueried]=0;lifeData[unqueried]=ready;
  device.queue.writeBuffer(geom,serviceBase*4,serviceData);device.queue.writeBuffer(life,0,lifeData);
  const prior=new Uint32Array(count);prior[2]=1488;prior[15]=561;prior[16]=64;prior[17]=1488;prior[27]=2048;
  prior[32]=561;prior[39]=1488;device.queue.writeBuffer(counters,0,prior);
  const ageCase=await schedule(4),agedSelected=new Set(ageCase.q.slice(0,ageCase.c[27]));
  ensure(ageCase.c[27]===2048&&agedSelected.size===2048&&ageCase.c[48]===7,"full age actual queue threshold or budget");
  for(let i=oldestStart;i<2049;i++)ensure(agedSelected.has(i),"saturated actual debt starved behind seven/31-tick "+i);
  const agedMissing=Array.from({length:2049},(_,i)=>i).find(i=>!agedSelected.has(i));
  ensure(agedMissing<oldestStart,"newer debt must yield to oldest");
  return {actualGPU:true,oldestAge255Served:1488,newerAge7Or31Missing:agedMissing,ageThreshold:ageCase.c[48],cap:2048,capPlusOne:2049,firstSelected:first.c[27],missing,agedUnknown:second.service[0],agedCapPlusOne:second.service[missing],disocclusion:unqueried,secondActual:next,thirdActual:third.c[27],histogram:[...first.c.slice(32,48)],thresholds:[...second.c.slice(48,50)],unknownHeld:true,physicalDirtyPaidOnlyOnActual:true};
 }finally{for(const b of [keys,life,geom,mat,ind,sun,local,world,birth,q,counters,dec,frame,dirty,staging,read])b.destroy();}
}

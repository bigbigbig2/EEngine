// Real current cache queue compaction control.
// and import runQueuePriorityControl(device) from a consolidated current-source GPU capture.
import {giSurfaceCacheOwnerWgsl,GI_SURFACE_CACHE_COUNTER_WORDS,GI_SURFACE_CACHE_U_CELLS_RESPONSE} from "../../.test-dist/shaders/gi/gi_surface_cache.js";
export async function runQueuePriorityControl(device){
 const capacity=GI_SURFACE_CACHE_U_CELLS_RESPONSE, budget=2048, sentinel=0xffffffff;
 if(capacity!==8192||GI_SURFACE_CACHE_COUNTER_WORDS!==32)throw Error("unexpected actual queue layout");
 const src=giSurfaceCacheOwnerWgsl(false),module=device.createShaderModule({label:"actual cache compaction dependency control",code:src});
 const pipe=await device.createComputePipelineAsync({label:"actual cache compaction",layout:"auto",compute:{module,entryPoint:"gi_surface_cache_compact_queues"}});
 const results=[];
 for(const [name,t0,t1,c0,c1,c2,direct,hop,bg] of [
   ["full",64,1488,64,1488,496,2048,2048,2048],
   ["overflow",64,1488,0,750,496,1500,500,100],
   ["underfill",64,1488,0,100,25,7,3,33],
   ["cap-plus-one",64,1488,64,1488,495,1,1,1],
 ]){
  const q=new Uint32Array(capacity);q.fill(sentinel);
  const ids=(base,n)=>Array.from({length:n},(_,i)=>base+i);
  const p0=ids(10000,c0),p1=ids(20000,c1),p2=ids(30000,c2),warm=ids(40000,direct),dep=ids(50000,hop),back=ids(60000,bg);
  q.set(p0,0);q.set(p1,t0);q.set(p2,t0+t1);q.set(warm,budget);q.set(dep,2*budget);q.set(back,3*budget);
  const counters=new Uint32Array(GI_SURFACE_CACHE_COUNTER_WORDS);counters[1]=c0;counters[2]=c1;counters[3]=c2;counters[7]=0x80000000|direct;counters[16]=t0;counters[17]=t1;counters[28]=0x80000000|hop;counters[29]=bg;
  const primary=[...p0,...p1,...p2],free=budget-primary.length;
  const dr=Math.min(free,direct,t1-c1),h=Math.min(free-dr,hop),de=Math.min(free-dr-h,direct-dr),b=Math.min(free-dr-h-de,bg);
  const expected=[...primary,...warm.slice(0,dr),...dep.slice(0,h),...warm.slice(dr,dr+de),...back.slice(0,b)];
  const mk=(label,data,usage)=>{const buf=device.createBuffer({label,size:data.byteLength,usage:usage|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});device.queue.writeBuffer(buf,0,data);return buf;};
  const queue=mk("queue",q,GPUBufferUsage.STORAGE),count=mk("counters",counters,GPUBufferUsage.STORAGE),params=mk("control",new Uint32Array([0,0,0,budget]),GPUBufferUsage.UNIFORM);
  const read=device.createBuffer({size:q.byteLength+counters.byteLength,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  try{
    const group=device.createBindGroup({layout:pipe.getBindGroupLayout(3),entries:[{binding:1,resource:{buffer:queue}},{binding:2,resource:{buffer:count}},{binding:3,resource:{buffer:params}}]});
    const cmd=device.createCommandEncoder();const pass=cmd.beginComputePass();pass.setPipeline(pipe);pass.setBindGroup(3,group);pass.dispatchWorkgroups(1);pass.end();cmd.copyBufferToBuffer(queue,0,read,0,q.byteLength);cmd.copyBufferToBuffer(count,0,read,q.byteLength,counters.byteLength);device.queue.submit([cmd.finish()]);
    await read.mapAsync(GPUMapMode.READ);const arr=new Uint32Array(read.getMappedRange().slice(0));read.unmap();const result=arr.subarray(0,capacity),c=arr.subarray(capacity);
    if(c[27]!==expected.length||c[30]!==h||c[31]!==b||((c[7]>>>16)&0x7fff)!==dr+de)throw Error(name+" actual count mismatch "+JSON.stringify(Array.from(c)));
    for(let i=0;i<budget;i++)if(result[i]!== (expected[i]??sentinel))throw Error(name+" actual queue mismatch "+i);
    if(new Set(result.subarray(0,c[27])).size!==c[27])throw Error(name+" duplicate actual consumer");
    results.push({name,selected:c[27],directReserve:dr,secondOverflow:h,directExtra:de,background:b,exactQueue:true});
  }finally{for(const x of [queue,count,params,read])x.destroy();}
 }
 return results;
}


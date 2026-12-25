import assert from "node:assert/strict";
import { VSM_LOCAL_ALLOCATE_WGSL } from "../../.test-dist/shaders/vsm/vsm_local_allocate.js";
import { LOCAL_VSM_OVERLAY_STATE_BASE_WORDS as BASE, LOCAL_VSM_OVERLAY_STATE_WORDS } from "../../.test-dist/render/vsm/LocalVsmResources.js";
import {
  LOCAL_VSM_PAGE_FLAGS as flags, LOCAL_VSM_WORK_UNIFIED, LOCAL_VSM_DESCRIPTOR_STATUS as status, localVsmCompositeSlotQuota,
  packLocalVsmDescriptor, unpackLocalVsmDescriptor
} from "../../.test-dist/gpu/GpuLocalVsmAbi.js";

// Exact production allocation and batch-reset shaders on legal synthetic
// cull-produced boundary states; actual raster/consumer checks are separate.
export async function runR209OverlayQuotaGpu(device) {
  const slots=64, cap=localVsmCompositeSlotQuota(slots), axis=8, frame=5;
  const module=device.createShaderModule({code:VSM_LOCAL_ALLOCATE_WGSL});
  const pipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module,entryPoint:"prepare_dynamic_overlay"}});
  const reset=await device.createComputePipelineAsync({layout:"auto",compute:{module,entryPoint:"reset_batch_state"}});
  const indices=n=>Array.from({length:n},(_,i)=>i);
  async function probe(n,{batches=[indices(n)],fullPool=false,oldPair=false}={}){
    const kept=[];
    const make=(data,uniform=false)=>{
      const b=device.createBuffer({size:data.byteLength,usage:(uniform?GPUBufferUsage.UNIFORM:GPUBufferUsage.STORAGE)|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});
      device.queue.writeBuffer(b,0,data);kept.push(b);return b;
    };
    const c=new Uint32Array(32);c[22]=1;c[23]=1;c[24]=axis;c[25]=0;c[26]=slots;c[27]=frame;c[29]=1;c[30]=slots|(cap<<16);
    const pages=new Uint32Array(slots*2), descriptors=new Uint32Array(slots), meta=new Uint32Array(slots*8);
    const dirty=new Uint32Array(4+slots*8), mask=new Uint32Array(BASE+LOCAL_VSM_OVERLAY_STATE_WORDS);
    const args=new Uint32Array(64), diagnostics=new Uint32Array(16);
    const clean=flags.allocated|flags.valid|flags.staticCached;
    dirty[0]=n;dirty[2]=n;
    for(let i=0;i<n;i++){
      const x=i%axis,y=(i/axis)|0,px=i%32,py=(i/32)|0;
      pages.set([i|(clean<<16),0],i*2);
      descriptors[i]=packLocalVsmDescriptor(x,y,0,status.valid);
      meta.set([i,(px<<20)|(py<<26),frame,clean,1,1,0,0],i*8);
      dirty.set([0,0,px|(py<<16),x|(y<<16),i,i,clean|flags.dynamicOnly,1],4+i*8);
    }
    if(fullPool)for(let i=n;i<slots;i++)meta.set([i,0,frame,clean,1,1,0,0],i*8);
    if(oldPair){
      const i=n-1,comp=slots-1;
      meta.set([i,0,frame,flags.allocated|flags.valid|flags.compositeSlot,1,1,i,0],comp*8);
      meta[i*8+6]=comp+1;dirty[4+i*8+4]=i|((comp+1)<<16);
      descriptors[i]=packLocalVsmDescriptor(comp%axis,(comp/axis)|0,0,status.valid);
    }
    const batchWords=new Uint32Array(32),frameWords=new Uint32Array(32);
    const setBatch=(ids)=>{
      batchWords.fill(0);
      for(const i of ids){assert.ok(i<n);batchWords[i>>5]|=1<<(i&31);frameWords[i>>5]|=1<<(i&31);}
    };
    setBatch(batches[0]);mask.set(batchWords,BASE+4);mask.set(frameWords,BASE+36);
    const buf=new Map([[0,make(c,true)],[2,make(pages)],[3,make(descriptors)],[4,make(meta)],[7,make(dirty)],[8,make(mask)],[10,make(args)],[11,make(diagnostics)]]);
    const bind=(p,bindings)=>device.createBindGroup({layout:p.getBindGroupLayout(0),entries:bindings.map(binding=>({binding,resource:{buffer:buf.get(binding)}}))});
    const group=bind(pipeline,[...buf.keys()]),resetGroup=bind(reset,[8,10]);
    const results=[];
    try{
      for(let batch=0;batch<batches.length;batch++){
        if(batch){
          const e=device.createCommandEncoder(),p=e.beginComputePass();
          p.setPipeline(reset);p.setBindGroup(0,resetGroup);p.dispatchWorkgroups(1);p.end();device.queue.submit([e.finish()]);
          // Test-only upload of the next legal cull mask, ordered after the
          // actual reset/seed pass; all work/descriptor/meta comes from GPU.
          setBatch(batches[batch]);
          device.queue.writeBuffer(buf.get(8),(BASE+4)*4,batchWords);
          device.queue.writeBuffer(buf.get(8),(BASE+36)*4,frameWords);
        }
        const enc=device.createCommandEncoder(),pass=enc.beginComputePass({label:"LocalVSM/prepare_dynamic_overlay quota witness"});
        pass.setPipeline(pipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroups(1);pass.end();
        const read=new Map();
        for(const k of [2,3,4,7,8,10,11]){
          const b=buf.get(k),r=device.createBuffer({size:b.size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
          kept.push(r);enc.copyBufferToBuffer(b,0,r,0,b.size);read.set(k,r);
        }
        device.queue.submit([enc.finish()]);
        const values=new Map();
        for(const [k,r]of read){await r.mapAsync(GPUMapMode.READ);values.set(k,new Uint32Array(r.getMappedRange().slice(0)));r.unmap();}
        const m=values.get(8),d=values.get(7),des=values.get(3),mt=values.get(4),pt=values.get(2);
        const activeCount=m[BASE],active=[...m.slice(BASE+100,BASE+100+activeCount)];
        const rows=Array.from({length:n},(_,i)=>{
          const unified=Boolean(d[4+i*8+6]&LOCAL_VSM_WORK_UNIFIED);
          const descriptor=unpackLocalVsmDescriptor(des[i]);
          return {page:i,active:active.includes(i),unified,compInWork:d[4+i*8+4]>>>16,compInMeta:mt[i*8+6],
            staticCached:Boolean(mt[i*8+3]&flags.staticCached),pageStaticCached:Boolean((pt[i*2]>>>16)&flags.staticCached),
            workStaticCached:Boolean(d[4+i*8+6]&flags.staticCached),descriptor,originalSlot:descriptor.slotX===i%axis&&descriptor.slotY===((i/axis)|0)};
        });
        const qualifiedUnified=r=>r.unified&&!r.compInWork&&!r.compInMeta&&!r.staticCached&&!r.pageStaticCached&&!r.workStaticCached&&r.originalSlot&&r.descriptor.status===status.valid;
        const qualifiedOverlay=r=>r.active&&!r.unified&&r.compInWork&&r.compInWork===r.compInMeta&&!r.originalSlot&&r.descriptor.status===status.valid;
        const uncovered=rows.filter(r=>batches[batch].includes(r.page)&&!qualifiedUnified(r)&&!qualifiedOverlay(r));
        results.push({batch,n,slots,cap,activeCount,active,copyFlushArgs:[values.get(10)[17],values.get(10)[32]],
          diagnostics:[...values.get(11)],uncovered,rows,oldPairFree:oldPair?mt[(slots-1)*8+3]===0:null});
      }
      return results;
    }finally{for(const b of kept)b.destroy();}
  }
  const atCap=(await probe(cap))[0];
  const plusOne=(await probe(cap+1,{oldPair:true}))[0];
  const overTwo=(await probe(cap*2+1))[0];
  const pool=(await probe(cap,{fullPool:true}))[0];
  const multi=await probe(cap*2+1,{batches:[indices(cap).map(i=>i+cap),[...indices(cap),cap,cap*2]]});
  const all=[atCap,plusOne,overTwo,pool,...multi];
  const failures=all.filter(r=>r.uncovered.length||r.activeCount>cap||r.copyFlushArgs.some(n=>n!==r.activeCount)||r.diagnostics[6]!==0);
  const count=r=>r.rows.filter(x=>x.unified).length;
  if(failures.length||atCap.activeCount!==cap||count(atCap)!==0||count(plusOne)!==1||!plusOne.oldPairFree||
      count(overTwo)!==cap+1||pool.activeCount!==0||count(pool)!==cap||
      count(multi[1])!==cap+1||multi[1].rows.slice(cap,cap*2).some(r=>r.unified||r.compInWork!==multi[0].rows[r.page].compInWork)){
    const error=new Error("LocalVSM dirty page routing lost bounded overlay or exact unified fallback qualification");
    error.oracleSummary={scope:"production shader legal synthesized dirty/cull ABI, not full scene",atCap,plusOne,overTwo,pool,multi};throw error;
  }
  return {passed:true,scope:"production allocation and reset shaders; cap/no-pair and sticky multi-batch work qualification only",atCap,plusOne,overTwo,pool,multi};
}


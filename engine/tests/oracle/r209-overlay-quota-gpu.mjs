import assert from "node:assert/strict";
import { VSM_LOCAL_ALLOCATE_WGSL } from "../../.test-dist/shaders/vsm/vsm_local_allocate.js";
import { LOCAL_VSM_OVERLAY_STATE_BASE_WORDS as BASE, LOCAL_VSM_OVERLAY_STATE_WORDS } from "../../.test-dist/render/vsm/LocalVsmResources.js";
import {
  LOCAL_VSM_PAGE_FLAGS as flags, LOCAL_VSM_DESCRIPTOR_STATUS as status, localVsmCompositeSlotQuota,
  packLocalVsmDescriptor, unpackLocalVsmDescriptor
} from "../../.test-dist/gpu/GpuLocalVsmAbi.js";

// Exact production prepare_dynamic_overlay pipeline on a synthesized legal
// cull-produced boundary state: every dirty page has a real dynamic draw.
// This isolates page qualification, not whole-scene timing/visibility quality.
export async function runR209OverlayQuotaGpu(device) {
  const slots=64, cap=localVsmCompositeSlotQuota(slots), axis=8, frame=5;
  const module=device.createShaderModule({code:VSM_LOCAL_ALLOCATE_WGSL});
  const pipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module,entryPoint:"prepare_dynamic_overlay"}});
  async function probe(n){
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
      const x=i%axis,y=(i/axis)|0, px=i%32,py=(i/32)|0;
      pages.set([i|(clean<<16),0],i*2);
      descriptors[i]=packLocalVsmDescriptor(x,y,0,status.valid);
      meta.set([i,(px<<20)|(py<<26),frame,clean,1,1,0,0],i*8);
      dirty.set([0,0,px|(py<<16),x|(y<<16),i,i,clean|flags.dynamicOnly,1],4+i*8);
      mask[BASE+4+(i>>5)]|=1<<(i&31);
      mask[BASE+36+(i>>5)]|=1<<(i&31);
    }
    const buf=new Map([[0,make(c,true)],[2,make(pages)],[3,make(descriptors)],[4,make(meta)],[7,make(dirty)],[8,make(mask)],[10,make(args)],[11,make(diagnostics)]]);
    try{
      const group=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[...buf].map(([binding,buffer])=>({binding,resource:{buffer}}))});
      const enc=device.createCommandEncoder(),pass=enc.beginComputePass({label:"LocalVSM/prepare_dynamic_overlay quota witness"});
      pass.setPipeline(pipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroups(1);pass.end();
      const read=new Map();
      for(const k of [3,4,7,8,10,11]){
        const b=buf.get(k),r=device.createBuffer({size:b.size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
        kept.push(r);enc.copyBufferToBuffer(b,0,r,0,b.size);read.set(k,r);
      }
      device.queue.submit([enc.finish()]);
      const values=new Map();
      for(const [k,r]of read){await r.mapAsync(GPUMapMode.READ);values.set(k,new Uint32Array(r.getMappedRange().slice(0)));r.unmap();}
      const m=values.get(8),d=values.get(7),des=values.get(3),mt=values.get(4);
      const activeCount=m[BASE],active=[...m.slice(BASE+100,BASE+100+activeCount)];
      const rows=Array.from({length:n},(_,i)=>({
        page:i,active:active.includes(i),compInWork:d[4+i*8+4]>>>16,compInMeta:mt[i*8+6],
        descriptor:unpackLocalVsmDescriptor(des[i]),initialStaticDescriptor:des[i]===descriptors[i],
      }));
      const uncovered=rows.filter(r=>!r.active && r.descriptor.status===status.valid);
      return {n,slots,cap,activeCount,active,copyFlushArgs:[values.get(10)[17],values.get(10)[32]],diagnostics:[...values.get(11)],uncovered,rows};
    }finally{for(const b of kept)b.destroy();}
  }
  const atCap=await probe(cap);
  assert.equal(atCap.activeCount,cap);
  assert.equal(atCap.uncovered.length,0);
  const plusOne=await probe(cap+1);
  if(plusOne.uncovered.length){
    const error=new Error("LocalVSM marked a dynamic-hit page VALID without any copy/flush active-list qualification at legal overlay quota+1");
    error.oracleSummary={scope:"production prepare_dynamic_overlay compute, legal synthetic dirty/cull ABI state; full-scene allocation overflow not certified",atCap,plusOne};throw error;
  }
  return {passed:true,atCap,plusOne};
}


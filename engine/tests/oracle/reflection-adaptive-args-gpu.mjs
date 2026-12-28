// E-only fixture preview. Copy into .local/validation/R4-R5 for consolidated GPU.
import {reflPrepareWorldArgsWgsl} from "../../../engine/.test-dist/shaders/sssr/sssr_intersect.js";
import {SSSR_UNIFORM_BYTES,SSSR_COUNT_BYTES,SSSR_INDIRECT_ARGS_BYTES,REFL_HITLIGHT_CHUNK_SIZE,
 REFL_CHUNK64_ARGS_OFFSET,REFL_CHUNK32_ARGS_OFFSET,reflectionChunkCount,reflectionAlphaGateArgsOffset,
 planSssrCapacity,reflectionSharedChunkSize} from "../../../engine/.test-dist/render/reflections/SssrAbi.js";
export async function runAdaptiveReflectionArgsControl(device){
 const results=[];
 const module=device.createShaderModule({label:"actual reflection chunk preparation",code:reflPrepareWorldArgsWgsl()});
 const pipe=await device.createComputePipelineAsync({layout:"auto",compute:{module,entryPoint:"main"}});
 const base=REFL_HITLIGHT_CHUNK_SIZE;
 const capacity=planSssrCapacity(1920,1080,device.limits,{maxBytes:384*1048576,ownerMaxBytes:768*1048576},false,1,false,"low-rate",true,true,true,true,4*base);
 const cap=capacity.rayQueueCapacity,slots=capacity.ordinaryChunks;
 if(slots!==reflectionChunkCount(cap)||capacity.hitLightChunkSize!==4*base)throw Error("actual shared allocation geometry mismatch");
 const names=["empty","cap","cap+1","multiple","over-cap"];
 for(const factor of [1,4,17,43]){
  const stride=base*factor,active=reflectionChunkCount(cap,stride);
  if(reflectionSharedChunkSize(stride)!==stride)throw Error("CPU stride mismatch");
  for(let j=0;j<names.length;j++){
   const desired=[0,stride,stride+1,Math.floor(stride*2.5),cap+17][j],c=Math.min(desired,cap),s=Math.min(123,cap-c);
   const frame=new Uint32Array(SSSR_UNIFORM_BYTES/4);frame[13]=device.limits.maxComputeWorkgroupsPerDimension;frame[15]=cap;
   frame[23]=(0x5ab<<16)|(((factor-1)&15)<<12)|((((factor-1)>>>4)&7)<<29)|2048|512|4; // original flags/real phase coexist
   const counts=new Uint32Array(SSSR_COUNT_BYTES/4);counts[1]=desired;counts[2]=123;
   // Positive bin scan input on actual main; cwbvh and sdf total counts still independently bounded.
   counts[200]=c;
   const args=new Uint32Array(SSSR_INDIRECT_ARGS_BYTES/4);args.fill(0xdeadbeef);
   const gate=new Uint32Array(reflectionAlphaGateArgsOffset(slots,slots)/4);gate.fill(0xdeadbeef);
   const mk=(data,usage)=>{const b=device.createBuffer({size:data.byteLength,usage:usage|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST});device.queue.writeBuffer(b,0,data);return b;};
   const uniform=mk(frame,GPUBufferUsage.UNIFORM),cb=mk(counts,GPUBufferUsage.STORAGE),ab=mk(args,GPUBufferUsage.STORAGE),gb=mk(gate,GPUBufferUsage.STORAGE);
   const read=device.createBuffer({size:args.byteLength+gate.byteLength,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
   try{
    const group=device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[uniform,cb,ab,gb].map((buffer,binding)=>({binding,resource:{buffer}}))});
    const cmd=device.createCommandEncoder(),pass=cmd.beginComputePass();pass.setPipeline(pipe);pass.setBindGroup(0,group);pass.dispatchWorkgroups(1);pass.end();
    cmd.copyBufferToBuffer(ab,0,read,0,args.byteLength);cmd.copyBufferToBuffer(gb,0,read,args.byteLength,gate.byteLength);device.queue.submit([cmd.finish()]);await read.mapAsync(GPUMapMode.READ);
    const result=new Uint32Array(read.getMappedRange().slice(0));read.unmap();
    const ia=result.subarray(0,args.length),ig=result.subarray(args.length);let served=0;
    if(ia[3]!==c||ia[7]!==s)throw Error("actual world counts out of bounds");
    for(let i=0;i<active;i++){
     const rem=Math.max(0,Math.min(stride,c-i*stride)),g64=Math.ceil(rem/64),g32=Math.ceil(rem/32);
     const r64=REFL_CHUNK64_ARGS_OFFSET/4+i*4,r32=REFL_CHUNK32_ARGS_OFFSET/4+i*4,g=reflectionAlphaGateArgsOffset(active,i)/4;
     const want64=[g64,Number(g64!==0),Number(g64!==0),rem],want32=[g32,Number(g32!==0),Number(g32!==0),rem],wantGate=[Number(rem>0),1,1,rem];
     for(let k=0;k<4;k++)if(ia[r64+k]!==want64[k]||ia[r32+k]!==want32[k]||ig[g+k]!==wantGate[k])throw Error("actual chunk/gate mismatch "+JSON.stringify({factor,j,i,k,r64,r32,g}));
     served+=ia[r64+3];
    }
    if(served!==c)throw Error("actual chunk capacity dropped demand");
    results.push({factor,case:names[j],desired,cwbvh:c,sdf:s,slots:active,served});
   }finally{for(const b of [uniform,cb,ab,gb,read])b.destroy();}
  }
 }
 return {capacity:cap,maxSlots:slots,results};
}


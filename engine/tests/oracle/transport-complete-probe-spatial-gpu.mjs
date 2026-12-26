// Actual local SH-spatial production shader, same depth/normal/positive weights.
// Copy into .local/validation/R4-R5 before importing.
import assert from "node:assert/strict";
import {giScreenProbeShSpatialWgsl,GI_SCREEN_PROBE_PARAMS_BYTES} from "../../../engine/.test-dist/shaders/gi/gi_screen_probe.js";
import {encodeFloat16,decodeFloat16} from "../../../engine/.test-dist/core/Float16.js";
export async function runCompleteProbeSpatialControl(device){
 const owned=[],S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST,U=GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST;
 const W=3,H=1,T=GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.COPY_SRC;
 const buf=(size,usage,data)=>{const b=device.createBuffer({size,usage});owned.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
 const tex=(format,size,usage=T)=>{const t=device.createTexture({format,size,usage});owned.push(t);return t;};
 const write=(t,a)=>device.queue.writeTexture({texture:t},a,{bytesPerRow:a.byteLength/t.height},[t.width,t.height]);
 const p2=(a,b)=>(encodeFloat16(a)|(encodeFloat16(b)<<16))>>>0;
 const read=async t=>{const b=buf(256,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),e=device.createCommandEncoder();e.copyTextureToBuffer({texture:t},{buffer:b,bytesPerRow:256,rowsPerImage:1},[W,H]);device.queue.submit([e.finish()]);await b.mapAsync(GPUMapMode.READ);const a=new Uint32Array(b.getMappedRange().slice(0,W*16));b.unmap();return a;};
 try{
  const pd=new ArrayBuffer(GI_SCREEN_PROBE_PARAMS_BYTES),pu=new Uint32Array(pd);pu.set([48,16,W,H,16,8,934,0,0,0,0,40,W,H,1,1|16]);
  const params=buf(pd.byteLength,U,pd);
  const geom=buf(W*32,S,new Float32Array([-.2,0,-2,2,0,0,1,1, 0,0,-2,2,0,0,1,1, .2,0,-2,2,0,0,1,1]));
  const in0=tex("rgba32uint",[W,H]),in1=tex("rgba32uint",[W,H]),meta=tex("rgba16float",[W,H]),out0=tex("rgba32uint",[W,H]),out1=tex("rgba32uint",[W,H]);
  write(meta,Uint16Array.from({length:W*4},(_,i)=>[0,0,encodeFloat16(2),encodeFloat16(1)][i%4]));
  const env=new Uint32Array(W*8);for(let i=0;i<W;i++)env[i*8+7]=p2(1,1);
  const envBuf=buf(env.byteLength,S,env),depth=tex("depth32float",[48,16],GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.RENDER_ATTACHMENT);
  const enc=device.createCommandEncoder(),rp=enc.beginRenderPass({colorAttachments:[],depthStencilAttachment:{view:depth.createView(),depthClearValue:.5,depthLoadOp:"clear",depthStoreOp:"store"}});rp.end();device.queue.submit([enc.finish()]);
  const pipe=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:giScreenProbeShSpatialWgsl(1,0,false,true)}),entryPoint:"gi_screen_probe_sh_spatial"}});
  const g0=device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:params}},{binding:1,resource:{buffer:geom}},{binding:2,resource:in0.createView()},{binding:3,resource:in1.createView()},{binding:4,resource:meta.createView()},{binding:5,resource:out0.createView()},{binding:6,resource:out1.createView()},{binding:7,resource:{buffer:envBuf}}]});
  const g1=device.createBindGroup({layout:pipe.getBindGroupLayout(1),entries:[{binding:0,resource:depth.createView()}]});
  async function run(name,rows,revert=false){
   const a=new Uint32Array(W*4),b=new Uint32Array(W*4);for(let i=0;i<W;i++){const [L,conf,complete]=rows[i];a.set([p2(L,0),p2(0,L*.5),p2(L,0),p2(0,L*.5)],i*4);b.set([p2(L,0),p2(0,L*.5),p2(0,conf),(p2(0,1)|(complete?0x80000000:0))>>>0],i*4);}
   write(in0,a);write(in1,b);pu[15]=1|16|(revert?2097152:0);device.queue.writeBuffer(params,0,pd);
   const e=device.createCommandEncoder(),p=e.beginComputePass();p.setPipeline(pipe);p.setBindGroup(0,g0);p.setBindGroup(1,g1);p.dispatchWorkgroups(1);p.end();device.queue.submit([e.finish()]);
   const aa=await read(out0),bb=await read(out1),r=Array.from({length:W},(_,i)=>({L:decodeFloat16(aa[i*4]&65535),complete:(bb[i*4+3]>>>31)!==0,words:[...aa.slice(i*4,i*4+4),...bb.slice(i*4,i*4+4)]}));return {name,r};
  }
  const full=[.5,1,true],neighbor=[.75,1,true],strong=[8,.5,false],dark=[0,.5,false],absent=[0,0,false];
  const control=await run("actual absent incomplete peer",[absent,full,neighbor]);
  const bright=await run("actual incomplete bright peer",[strong,full,neighbor]);
  const darkPeer=await run("actual incomplete dark peer",[dark,full,neighbor]);
  // Positive actual spatial peer remains, exact expected axis weight .45
  // from steady coplanar S1 with equal confidence, no barriers or nearVis diff.
  // Exact rational center: (.5 + .45*.75)/(1 + .45) = 67/116.
  // The two neighboring binary16 values are the only permitted finite
  // bracketing encodings for directed/nearest float-to-half conversion.
  // No arbitrary tolerance: all incomplete/complete route comparisons
  // below still require every actual packed output word to match.
  const expectedExact=67/116,nearestBits=encodeFloat16(expectedExact);
  const nearest=decodeFloat16(nearestBits);
  const expectedLo=nearest<=expectedExact?nearest:decodeFloat16(nearestBits-1);
  const expectedHi=nearest>=expectedExact?nearest:decodeFloat16(nearestBits+1);
  assert.ok(expectedLo<expectedExact&&expectedExact<expectedHi);
  assert.ok(control.r[1].L===expectedLo||control.r[1].L===expectedHi,
   "actual weighted center must be an adjacent representable half of exact 67/116");
  assert.ok(control.r[1].complete);
  assert.deepEqual(bright.r[1].words,control.r[1].words);assert.deepEqual(darkPeer.r[1].words,control.r[1].words);
  const black=await run("known black complete center",[strong,[0,1,true],[0,1,true]]);
  assert.equal(black.r[1].L,0);assert.ok(black.r[1].complete);
  const incompleteRows=[strong,[.25,.5,false],neighbor];
  const incomplete=await run("incomplete center unchanged",incompleteRows);
  const oldIncomplete=await run("old incomplete center comparator",incompleteRows,true);
  assert.deepEqual(incomplete.r[1].words,oldIncomplete.r[1].words);assert.ok(!incomplete.r[1].complete);
  const oldBright=await run("old full contaminated comparator",[strong,full,neighbor],true);
  assert.ok(!oldBright.r[1].complete&&oldBright.r[1].L>bright.r[1].L);
  return {passed:true,actualProductionSpatial:true,expectedExact,expectedLo,expectedHi,control,bright,darkPeer,black,incomplete,oldIncomplete,oldBright};
 }finally{await device.queue.onSubmittedWorkDone();for(const r of owned)r.destroy();}
}

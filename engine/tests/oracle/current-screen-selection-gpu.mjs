import assert from 'node:assert/strict';
import {GI_SCREEN_PROBE_PARAMS_BYTES,GI_SCREEN_SELECTION_WGSL,giScreenProbeScreenTraceWgsl,giScreenProbePrepareWgsl} from '../../.test-dist/shaders/gi/gi_screen_probe.js';
import {PACKED_CAMERA_TYPE} from '../../.test-dist/shaders/packed_camera.js';

/** Actual production ray generator, empty analytic view + exact world debt.
 * All 4096 physical observations are retained bitwise when screen marching
 * changes from all groups to one rotating group; no estimator change. The
 * primary raster-positive/cold/sharp cases belong to coarse-atlas-current. */
export async function runCurrentScreenSelectionGpu(device){
 const G=16,spp=16,n=G*G*spp,W=256,H=256,frame=9,all=[];
 const S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC,U=GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST;
 const b=(data,usage=S)=>{const x=device.createBuffer({size:typeof data==='number'?data:data.byteLength,usage});all.push(x);if(typeof data!=='number')device.queue.writeBuffer(x,0,data);return x;};
 const t=(format,size,usage=GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST)=>{const x=device.createTexture({format,size,usage});all.push(x);return x;};
 const mk=async(code,entry)=>{const module=device.createShaderModule({code});const log=await module.getCompilationInfo();assert.deepEqual(log.messages.filter(m=>m.type==='error').map(m=>m.message),[]);return device.createComputePipelineAsync({layout:'auto',compute:{module,entryPoint:entry}});};
 const group=(p,i,items)=>device.createBindGroup({layout:p.getBindGroupLayout(i),entries:items.map((x,binding)=>({binding,resource:x instanceof GPUBuffer?{buffer:x}:x.createView()}))});
 try{
  // Real prior counts from the native diagnostic; positive screen support,
  // sparse re-entry, incomplete world and malformed receipts are independent.
  const cases=[[65268,63866,1414,65280,1,1],[3072,3072,1024,4096,1,0],[2046,1536,512,0x80000200,1,1],[2016,1536,512,0x80000200,1,0],[10,11,4,4096,1,0],[65268,63866,1414,65280,0,0],[511,511,0,511,1,0]];
  const caseData=b(Uint32Array.from(cases.flatMap(c=>c.slice(0,5)))),policyResults=b((cases.length+64*2)*4);
  const policy=await mk(GI_SCREEN_SELECTION_WGSL+`
@group(0) @binding(0) var<storage,read> cases:array<u32>;
@group(0) @binding(1) var<storage,read_write> out:array<u32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let n=arrayLength(&cases)/5u;
 if id.x<n{let at=id.x*5u;out[id.x]=u32(gi_screen_selection_next(cases[at],cases[at+1u],cases[at+2u],cases[at+3u],cases[at+4u]!=0u));return;}
 let i=id.x-n;if i>=128u{return;}let block=i/64u;let f=i%64u;var count=0u;var selected=0xffffffffu;
 for(var j=0u;j<64u;j++){let g=block*64u+j;if gi_screen_selection_group(g,f){count++;selected=g;}}
 out[id.x]=select(0xffffffffu,selected,count==1u);
}`,'main');
  const I=[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1],P=[1,0,0,0,0,1,0,0,0,0,.25,0,0,0,1,1],Pi=[1,0,0,0,0,1,0,0,0,0,4,0,0,0,-4,1];
  const cb=new Float32Array(PACKED_CAMERA_TYPE.size/4);for(const [name,m] of Object.entries({transform:I,transform_inverse:I,view_matrix:I,view_matrix_inverse:I,projection_matrix:P,projection_matrix_inverse:Pi,view_projection_matrix:P,view_projection_matrix_inverse:Pi}))cb.set(m,PACKED_CAMERA_TYPE.fields.find(f=>f.name===name).offset/4);
  const camera=b(cb,U),pd=new Uint32Array(GI_SCREEN_PROBE_PARAMS_BYTES/4);pd.set([W,H,G,G,16,spp,frame,1,0,0,0,24,0,0,0,2048|32768]);new Float32Array(pd.buffer)[48]=1;
  const params=b(pd,U),geom=b(Float32Array.from({length:G*G*8},(_,i)=>[0,0,-2,2,0,0,1,1][i%8])),noise=b(16),dynamic=b(16);
  const depth=t('depth32float',[W,H],GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.RENDER_ATTACHMENT),nearest=t('rg16float',[W/2,H/2]),oct=t('rgba16float',[1,1]),meta=t('rgba16float',[1,1]),ids=t('r32uint',[W,H]);
  const cmd=device.createCommandEncoder();const render=cmd.beginRenderPass({colorAttachments:[],depthStencilAttachment:{view:depth.createView(),depthClearValue:0,depthLoadOp:'clear',depthStoreOp:'store'}});render.end();
  let pass=cmd.beginComputePass();pass.setPipeline(policy);pass.setBindGroup(0,group(policy,0,[caseData,policyResults]));pass.dispatchWorkgroups(Math.ceil((cases.length+128)/64));pass.end();
  const prep=await mk(giScreenProbePrepareWgsl(),'gi_screen_probe_prepare');
  const results=[];
  for(const subgroup of device.features.has('subgroups')?[false,true]:[false]){
   const trace=await mk(giScreenProbeScreenTraceWgsl(subgroup,8,false,false),'gi_screen_probe_screen_trace');
   const g0=group(trace,0,[camera,params,depth,nearest,geom,noise,oct,meta,ids,dynamic]);
   for(const sparse of [false,true]){
    const samples=b(n*8),dirs=b(n*4),queue=b(n*32),counters=b(Uint32Array.from({length:132},(_,i)=>i===3&&sparse?0x80000000:0)),indirect=b(128),read=b(n*32+n*4+16,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
    pass=cmd.beginComputePass();pass.setPipeline(trace);pass.setBindGroup(0,g0);pass.setBindGroup(1,group(trace,1,[samples,dirs,queue,counters]));pass.dispatchWorkgroups(n/64);
    pass.setPipeline(prep);pass.setBindGroup(0,group(prep,0,[counters,indirect]));pass.dispatchWorkgroups(1);pass.end();
    cmd.copyBufferToBuffer(queue,0,read,0,n*32);cmd.copyBufferToBuffer(dirs,0,read,n*32,n*4);cmd.copyBufferToBuffer(counters,0,read,n*36,16);results.push({subgroup,sparse,read});
   }
  }
  const pr=b(policyResults.size,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);cmd.copyBufferToBuffer(policyResults,0,pr,0,pr.size);device.queue.submit([cmd.finish()]);await pr.mapAsync(GPUMapMode.READ);
  const v=new Uint32Array(pr.getMappedRange());assert.deepEqual([...v.slice(0,cases.length)],cases.map(c=>c[5]));for(let i=0;i<2;i++)assert.deepEqual([...v.slice(cases.length+i*64,cases.length+(i+1)*64)].sort((a,b)=>a-b),Array.from({length:64},(_,j)=>i*64+j));pr.unmap();
  const raw=[];let previous;
  for(const x of results){await x.read.mapAsync(GPUMapMode.READ);const w=new Uint32Array(x.read.getMappedRange()),counts=Array.from(w.subarray(n*9,n*9+4));assert.deepEqual(counts.slice(0,3),[n,0,n]);const attempted=counts[3]&0x7fffffff;assert.equal(attempted,x.sparse?64:n);assert.equal(counts[3]>>>31,Number(x.sparse));
   const actual=new Uint32Array(n*7);const seen=new Set();for(let i=0;i<n;i++){const at=i*8,index=w[at+3];assert.ok(index<n&&!seen.has(index));seen.add(index);actual.set(w.subarray(at,at+7),index*7);}
   const dirs=w.slice(n*8,n*9);if(!x.sparse)previous={actual,dirs};else{assert.deepEqual(actual,previous.actual,'all actual exact world ray origins, keys and directions are bitwise unchanged');assert.deepEqual(dirs,previous.dirs,'all actual radiometric sample weights are bitwise unchanged');}
   raw.push({subgroups:x.subgroup,sparse:x.sparse,actualWorld:n,screenAttempted:attempted,bitwiseSameWorld:x.sparse});x.read.unmap();
  }
  return {correctnessOnly:true,actualPolicyCases:cases.length,rotationEveryGroup:true,scalarAndSubgroup:raw,actualRayCountRetained:n};
 }finally{for(const x of all)x.destroy();}
}

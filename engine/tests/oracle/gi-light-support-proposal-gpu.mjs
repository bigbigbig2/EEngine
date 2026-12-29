/** Real current GiLightGrid publication and actual Secondary proposal decoder.
 * No random-frame waits: enumerate each record and rank, with exact positive
 * physical source samples as an independent no-false-exclusion challenge. */
import assert from "node:assert/strict";
import {giBuildLightGridCpu,GI_LIGHT_TYPE_POINT,GI_LIGHT_TYPE_SPOT,GI_LIGHT_TYPE_RECT_AREA,GI_LIGHT_TYPE_DIRECTIONAL} from "../../.test-dist/render/gi/GiLightGrid.js";
import {giWorldSdfRingSlot} from "../../.test-dist/render/gi/GiWorldSdf.js";
import {giDynamicLocalSamplerWgsl} from "../../.test-dist/shaders/gi/gi_dynamic_local_shadow.js";
import {giForwardSecondaryDirectWgsl} from "../../.test-dist/shaders/gi/gi_forward_secondary.js";
import {giForwardDirectGenerateWgsl} from "../../.test-dist/shaders/gi/gi_forward_incident.js";
const span=3.5,dim=7,k=32,slots=dim**3,origin=[0,0,0];
const point=(id,pos,range,radius=0)=>({id,type:GI_LIGHT_TYPE_POINT,posOrDir:pos,colorIntensity:[1,2,3],range,spotDir:[1,0,0],coneCos:-1,penumbraCos:-1,radius,importance:id+1});
const spot=(id,pos,axis,angle,range,radius)=>({...point(id,pos,range,radius),type:GI_LIGHT_TYPE_SPOT,spotDir:axis,coneCos:Math.cos(angle),penumbraCos:Math.cos(angle*.5)});
const rect=(id,pos,axis,right,twoSided)=>({...point(id,pos,10,1),type:GI_LIGHT_TYPE_RECT_AREA,spotDir:axis,rectRight:right,rectHalfW:1,rectHalfH:.4,twoSided});
const dir=id=>({...point(id,[0,1,0],0),type:GI_LIGHT_TYPE_DIRECTIONAL});
function lights(){
 return [
  ...Array.from({length:40},(_,i)=>point(i,[1.1,.9,1.2],1.7,.1)),
  ...Array.from({length:70},(_,i)=>dir(100+i)),
  spot(200,[0,0,0],[1,0,0],.22,14,.45),
  spot(201,[0,0,0],[-1,0,0],.4,14,.4),
  spot(202,[3.5,.01,0],[0,1,0],.3,10,0),
  spot(203,[-3.5,0,0],[0,-1,0],.7,8,.25),
  rect(210,[0,0,0],[1,0,0],[0,1,0],false),
  rect(211,[0,0,0],[1,0,0],[0,1,0],true),
  rect(212,[3.5,0,0],[-1,0,0],[0,1,0],false),
  ...Array.from({length:12},(_,i)=>point(300+i,[25+i,0,0],2)),
 ];
}
const positions=[
 [1.2,.8,1.3],[-1.2,-.4,.1],[4.2,.1,.1],[-4.2,0,0],[9.4,2.0,0],[9.4,-2.0,0],
 [.000001,0,0],[-.000001,0,0],[3.4999998,.2,0],[3.5000002,.2,0],[-3.5000002,-.12,0],[-3.4999998,-.12,0],
 [0,4,.3],[0,-4,.3],[6.9,3.49,3.49],[7.01,3.51,3.51],[10.49,10.49,10.49],[-10.49,-10.49,-10.49],
 [12.249,0,0],[12.251,0,0],[28.1,0,0],[0,28.1,0],[-28.1,0,0]
];
export async function runGiLightSupportProposalGpu(device){
 const sources=lights(),n=sources.length,b=giBuildLightGridCpu(sources,origin,dim,k,64);
 const tm=64+slots*(1+k),tb=tm+slots*2,data=new Uint32Array(tb+b.tailPool.length+b.profileData.length);
 data.set(b.globalIndices,0);data.set(b.pageCounts,64);data.set(b.pageIndices,64+slots);data.set(b.pageTailMeta,tm);data.set(b.tailPool,tb);
 data.set(new Uint32Array(b.profileData.buffer,b.profileData.byteOffset,b.profileData.length),tb+b.tailPool.length);
 const uniform=new Uint32Array([0,0,0,b.globalTailCount,n,b.globalCount,k,dim]);
 const pos=Float32Array.from(positions.flatMap(p=>[...p,0]));
 const actualPositions=positions.map((_,j)=>Array.from(pos.subarray(j*4,j*4+3)));
 const expectedInPage=slot=>{
  const a=b.pageCounts[slot],o=b.pageTailMeta[slot*2],z=b.pageTailMeta[slot*2+1];
  return [...b.pageIndices.subarray(slot*k,slot*k+a),...b.globalIndices.subarray(0,b.globalCount),...b.tailPool.subarray(o,o+z),...b.tailPool.subarray(0,b.globalTailCount)];
 };
 // GPU division may be lowered to a rounded reciprocal. At an exactly
 // adjacent f32 page boundary either cell index is legal; BOTH producer
 // cells must retain all actual positive contributions. Record the actual
 // GPU address, then separately prove it is one of the adjacent cells.
 function allowedPages(p){
  const options=p.map(v=>{
   const q=v/span,base=Math.floor(q),near=Math.round(q),margin=Math.max(1e-4,Math.abs(v)*2e-6)/span;
   return Math.abs(q-near)<=margin?[near-1,near]:[base];
  }),out=new Set();
  for(const x of options[0])for(const y of options[1])for(const z of options[2]){
   const c=[x,y,z];out.add(c.some((v,i)=>v<origin[i]-3||v>origin[i]+3)?-1:giWorldSdfRingSlot(c,dim));
  }return out;
 }
 const code=`${giDynamicLocalSamplerWgsl(false)}
 @group(1) @binding(0) var<storage,read> positions:array<vec4f>;
 @group(1) @binding(1) var<storage,read_write> receipt:array<vec4u>;
 @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
   let sourceN=grid.counts.x;let j=id.x/sourceN;let i=id.x%sourceN;if j>=arrayLength(&positions){return;}
   let p=positions[j].xyz;let proposal=grid_proposal_domain(p);let record=grid_proposal_index(proposal,i);
   var positive=0u;var invalid=0u;
   for(var n=0u;n<9u;n++){
     let xi=(vec2f(f32(n%3u),f32(n/3u))+vec2f(.25,.75))/3.0;
     let a=sample_incident(lights[i],p,vec3f(0,1,0),xi);
     if !a.valid{invalid++;}else if any(a.rgb>vec3f(0.0)){positive++;}
   }
   receipt[id.x]=vec4u(record,proposal.count,positive|(invalid<<16u),u32(proposal.valid)|select(0u,2u,proposal.indexed)|(proposal.page<<2u));
 }`;
 const checks=[
  ["secondary ordinary exact",giForwardSecondaryDirectWgsl(true,false,false,true,false,false,false,"ordinary",true,true)],
  ["secondary media/complex continuation",giForwardSecondaryDirectWgsl(true,true,true,true,true,true,true,"complex",true,true)],
  ["solid local prefix exact debt",giForwardSecondaryDirectWgsl(true,true,true,true,false,true,true,"solid",true,true,true)],
  ["forward residual",giForwardDirectGenerateWgsl()]
 ];
 for(const [label,shader] of checks){
  const m=device.createShaderModule({label,code:shader}),info=await m.getCompilationInfo(),errors=info.messages.filter(x=>x.type==="error");
  assert.equal(errors.length,0,label+" "+errors.map(x=>x.message).join("\n"));
 }
 const create=(label,data,usage)=>{const buf=device.createBuffer({label,size:data.byteLength,usage:usage|GPUBufferUsage.COPY_DST});device.queue.writeBuffer(buf,0,data);return buf;};
 const u=create("actual GI grid parameters",uniform,GPUBufferUsage.UNIFORM),l=create("actual GI light records",b.recordData,GPUBufferUsage.STORAGE),g=create("actual page global lossless tail",data,GPUBufferUsage.STORAGE),p=create("adversarial receiver positions",pos,GPUBufferUsage.STORAGE);
 const out=device.createBuffer({size:positions.length*n*16,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC}),read=device.createBuffer({size:positions.length*n*16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
 try{
  const pipe=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({label:"actual source support rank enumeration and physical samples",code}),entryPoint:"main"}});
  const group=(i,bs)=>device.createBindGroup({layout:pipe.getBindGroupLayout(i),entries:bs.map(([binding,buffer])=>({binding,resource:{buffer}}))});
  const cmd=device.createCommandEncoder(),pass=cmd.beginComputePass();pass.setPipeline(pipe);pass.setBindGroup(0,group(0,[[6,u],[7,l],[8,g]]));pass.setBindGroup(1,group(1,[[0,p],[1,out]]));pass.dispatchWorkgroups(Math.ceil(n*positions.length/64));pass.end();cmd.copyBufferToBuffer(out,0,read,0,out.size);device.queue.submit([cmd.finish()]);await read.mapAsync(GPUMapMode.READ);
  const got=new Uint32Array(read.getMappedRange()),errors=[];let eligibleSources=0,actualPositive=0,omittedPositive=0,duplicates=0,rankMismatch=0,excludedZero=0,outside=0,invalidPage=0;
  for(let j=0;j<positions.length;j++){
   const address=got[j*n*4+3],indexed=(address&2)!==0,page=indexed?address>>>2:-1;
   if(!allowedPages(actualPositions[j]).has(page)){invalidPage++;errors.push({j,page,allowed:[...allowedPages(actualPositions[j])]});}
   const e=indexed?expectedInPage(page):Array.from(sources.keys()),seen=new Set();
   eligibleSources+=e.length;if(!indexed)outside++;
   for(let i=0;i<n;i++){
    const at=(j*n+i)*4,g=got[at],count=got[at+1],positive=got[at+2]&0xffff,valid=got[at+3]&1;
    actualPositive+=positive;
    if(i<e.length){if(seen.has(g))duplicates++;seen.add(g);}
    if(!valid||g!==(e[i]??0xffffffff)||count!==e.length){rankMismatch++;if(errors.length<12)errors.push({j,i,g,expected:e[i],count,valid});}
    if(!e.includes(i)){if(positive){omittedPositive+=positive;if(errors.length<12)errors.push({j,record:i,positive});}else excludedZero++;}
   }
  }
  const passed=invalidPage===0&&rankMismatch===0&&duplicates===0&&omittedPositive===0&&actualPositive>0&&excludedZero>0&&b.pageOverflows>0&&b.globalOverflows>0&&outside>0;
  const report={passed,invalidPage,sourceCount:n,receiverPositions:positions.length,rankChecks:n*positions.length,actualPositive,omittedPositive,excludedZero,duplicates,rankMismatch,eligibleSources,fullSources:n*positions.length,actualPageOverflow:b.pageOverflows,globalTail:b.globalTailCount,outside,compiledProduction:checks.map(x=>x[0]),errors};
  assert.ok(passed,JSON.stringify(report));return report;
 }finally{if(read.mapState==="mapped")read.unmap();for(const a of [u,l,g,p,out,read])a.destroy();}
}

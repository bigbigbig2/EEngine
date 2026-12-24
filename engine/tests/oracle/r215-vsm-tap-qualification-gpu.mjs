/** Actual GPU page publication and raster-depth taps, not descriptor-centre
 * inference. A thin single texel blocker is reached only after crossing the
 * source gutter. The lean production SMRT and full filter route must agree
 * on qualification and actual distance across dirty/stale/unwritten/missing,
 * legal coarse and adjacent-clip substitutes, and proven empty controls. */
import {vsmSamplingWgsl} from "../../.test-dist/shaders/vsm/vsm_sampling.js";
import {VSM_SAMPLING_PUBLICATION_WGSL} from "../../.test-dist/shaders/vsm/vsm_sampling_publication.js";
import {VSM_PROJECTION_CONSTANT_BYTES,VSM_DIMENSIONS_WORD,VSM_CONTROL_WORD,VSM_PARAMETERS_WORD,
  VSM_DEPTH_RANGE_BYTE_OFFSET,VSM_IDENTITY_BYTE_OFFSET,VSM_SELECTOR_WORD,VSM_FOOTPRINT_WORD,VSM_SPATIAL_HEADER_WORDS}
  from "../../.test-dist/gpu/GpuVsmProjectionAbi.js";

const check=(ok,msg)=>{if(!ok)throw new Error(msg);};
const mod=(x,n)=>((x%n)+n)%n;
const pages=4,levels=3,perClip=20,count=perClip*levels,words=Math.ceil(count/32);
const index=(l,m,x,y)=>l*perClip+(m===5?16:0)+mod(y,m===5?2:4)*(m===5?2:4)+mod(x,m===5?2:4);
const source=index(1,0,0,0),target=index(1,0,1,0),coarse=index(1,5,0,0),adjacent=index(2,0,0,0);
const bit=(status)=>1<<status;
const CROSS=1<<10,FALLBACK=1<<11,INCOMPLETE=1<<13;
export async function runR215VsmTapQualificationGpu(device){
  const owned=[];const buf=(size,usage)=>{const b=device.createBuffer({size,usage});owned.push(b);return b;};
  const S=GPUBufferUsage.STORAGE,U=GPUBufferUsage.UNIFORM,D=GPUBufferUsage.COPY_DST,C=GPUBufferUsage.COPY_SRC;
  try{
    const constants=new Float32Array(VSM_PROJECTION_CONSTANT_BYTES/4),u=new Uint32Array(constants.buffer);
    constants.set([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]);
    constants.set([-8,-8,16,1,-16,-16,32,1,-32,-32,64,1],16);
    u.set([pages,8,1,4,levels,11,1,0],VSM_DIMENSIONS_WORD);
    constants.set([0,0,0,2],VSM_PARAMETERS_WORD);
    constants.set([0,32,1/32,1],VSM_DEPTH_RANGE_BYTE_OFFSET/4);
    u.set([3,9,0,0],VSM_IDENTITY_BYTE_OFFSET/4);
    constants.set([7.9,0.5,16,1],VSM_SELECTOR_WORD);
    constants.set([8,8,0,1],VSM_FOOTPRINT_WORD);
    const uniform=buf(constants.byteLength,U|D);device.queue.writeBuffer(uniform,0,constants);
    const table=buf(count*48,S|D),descriptors=buf(count*16,S|C);
    const mutations=buf(4*(4+words+4),S|D);
    const spatial=buf(4*(VSM_SPATIAL_HEADER_WORDS+2*words),S|D);
    const requested=buf(words*4,S|D),counters=buf(128,S|D|C);
    const output=buf(64,S|C),read=buf(64+128+count*16,GPUBufferUsage.MAP_READ|D);
    const atlas=device.createTexture({size:[40,10],format:"depth32float",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING});owned.push(atlas);
    const raster=device.createRenderPipeline({layout:"auto",vertex:{module:device.createShaderModule({code:`
      @vertex fn vs(@builtin(vertex_index)i:u32)->@builtin(position) vec4f{
        return vec4f(array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i],0,1);
      }`}),entryPoint:"vs"},fragment:{module:device.createShaderModule({code:`
      @fragment fn fs(@builtin(position)p:vec4f)->@builtin(frag_depth) f32{
        let xy=vec2u(p.xy);
        // Independent actual thin blocker at the exact addressed fine, coarse,
        // and next-clip texel. Everything around it, including gutters, is empty.
        if xy.y==1u&&(xy.x==12u||xy.x==23u||xy.x==35u){return 0.57;}
        return 0.0;
      }`}),entryPoint:"fs",targets:[]},primitive:{topology:"triangle-list"},
      depthStencil:{format:"depth32float",depthWriteEnabled:true,depthCompare:"always"}});
    const render=device.createCommandEncoder();const rp=render.beginRenderPass({colorAttachments:[],depthStencilAttachment:{view:atlas.createView(),depthLoadOp:"clear",depthClearValue:0,depthStoreOp:"store"}});
    rp.setPipeline(raster);rp.draw(3);rp.end();device.queue.submit([render.finish()]);
    const publishModule=device.createShaderModule({code:VSM_SAMPLING_PUBLICATION_WGSL});
    const pub=await device.createComputePipelineAsync({layout:"auto",compute:{module:publishModule,entryPoint:"main",constants:{initialize:1,refresh_spatial:1}}});
    const audit=await device.createComputePipelineAsync({layout:"auto",compute:{module:publishModule,entryPoint:"audit_sampled_debt"}});
    const pubGroup=device.createBindGroup({layout:pub.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:uniform}},{binding:1,resource:{buffer:table}},{binding:2,resource:{buffer:descriptors}},
      {binding:3,resource:{buffer:mutations}},{binding:4,resource:{buffer:spatial}}]});
    const auditGroup=device.createBindGroup({layout:audit.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:uniform}},{binding:2,resource:{buffer:descriptors}},{binding:5,resource:{buffer:requested}},{binding:6,resource:{buffer:counters}}]});
    const variants=[];
    for(const lean of [true,false]){
      const code=`
struct GpuPrimitiveTypeTable {direction:vec3f,color:vec3f,}
${vsmSamplingWgsl(false,"stable-pcf",lean)}
@group(0) @binding(0) var<uniform> vsm_constants:VsmSamplingConstants;
@group(0) @binding(1) var<storage,read> vsm_sampling_descriptors:array<VsmSamplingDescriptor>;
@group(0) @binding(2) var vsm_atlas_depth:texture_depth_2d;
@group(0) @binding(3) var vsm_atlas_sampler:sampler;
@group(0) @binding(4) var<storage,read_write> out:array<vec4u>;
@compute @workgroup_size(1) fn main(){
  let r=vsm_sample_qualified_smrt(vec3f(7.9,0.5,16),vec3f(0,0,1),vec3f(0,0,1),vec2f(1,0),0.4,0.95);
  out[${lean?0:1}]=vec4u(bitcast<u32>(r.visibility),bitcast<u32>(r.distance),u32(r.qualified),r.taps);
  ${lean?"":`var inc:GpuPrimitiveTypeTable;inc.direction=vec3f(0,0,1);inc.color=vec3f(1);
  let q=vsm_sample_qualified_directional(vec3f(12,0.5,16),vec3f(0,0,1),inc,vec2f(0.5));
  out[2]=vec4u(bitcast<u32>(q.visibility),u32(q.qualified),q.status,q.taps);`}
}`;
      const pipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"main"}});
      const group=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[
        {binding:0,resource:{buffer:uniform}},{binding:1,resource:{buffer:descriptors}},{binding:2,resource:atlas.createView()},
        ...(!lean?[{binding:3,resource:device.createSampler()}]:[]),{binding:4,resource:{buffer:output}}]});
      variants.push({pipeline,group});
    }
    const makePage=(arr,l,m,x,y,slot,flags=9,content=1,generation=11)=>{
      arr.set([slot,0,m,flags,generation,0,content,3,x>>>0,y>>>0,9,0],index(l,m,x,y)*12);
    };
    const testCases=[
      {name:"fine-thin-blocker",status:0,block:true},
      {name:"dirty",status:4},
      {name:"stale",status:3},
      {name:"unwritten",status:8},
      {name:"missing",status:2},
      {name:"missing-coarse",status:2,coarse:true,block:true},
      {name:"missing-adjacent-clip",status:2,adjacent:true,block:true},
      {name:"last-caster-empty-proof",status:2,empty:true,clear:true},
      {name:"depth-only-empty-not-filter",status:2,depthOnly:true,clear:true},
      {name:"invalid-depth-range",status:0,invalid:true}
    ];
    const reports=[];
    for(const tc of testCases){
      const tableWords=new Uint32Array(count*12);
      makePage(tableWords,1,0,0,0,0);
      if(tc.status===0)makePage(tableWords,1,0,1,0,1);
      if(tc.status===4)makePage(tableWords,1,0,1,0,1,11,3);
      if(tc.status===3)makePage(tableWords,1,0,1,0,1,9,3,10);
      if(tc.status===8)makePage(tableWords,1,0,1,0,1,11,0);
      if(tc.coarse)makePage(tableWords,1,5,0,0,2);
      if(tc.adjacent)makePage(tableWords,2,0,0,0,3);
      const s=new Uint32Array(VSM_SPATIAL_HEADER_WORDS+2*words);s.fill(0xffffffff,VSM_SPATIAL_HEADER_WORDS);
      if(tc.empty||tc.depthOnly){
        s[VSM_SPATIAL_HEADER_WORDS+(target>>>5)]&=~(1<<(target&31));
        if(tc.empty)s[VSM_SPATIAL_HEADER_WORDS+words+(target>>>5)]&=~(1<<(target&31));
      }
      const req=new Uint32Array(words);req[target>>>5]=1<<(target&31);
      constants[VSM_DEPTH_RANGE_BYTE_OFFSET/4+3]=tc.invalid?0:1;
      device.queue.writeBuffer(uniform,0,constants);device.queue.writeBuffer(table,0,tableWords);
      device.queue.writeBuffer(spatial,0,s);device.queue.writeBuffer(requested,0,req);
      const enc=device.createCommandEncoder();enc.clearBuffer(counters);const pass=enc.beginComputePass();
      pass.setPipeline(pub);pass.setBindGroup(0,pubGroup);pass.dispatchWorkgroups(1);
      pass.setPipeline(audit);pass.setBindGroup(0,auditGroup);pass.dispatchWorkgroups(1);
      for(const v of variants){pass.setPipeline(v.pipeline);pass.setBindGroup(0,v.group);pass.dispatchWorkgroups(1);}
      pass.end();enc.copyBufferToBuffer(output,0,read,0,64);enc.copyBufferToBuffer(counters,0,read,64,128);
      enc.copyBufferToBuffer(descriptors,0,read,192,count*16);device.queue.submit([enc.finish()]);
      await read.mapAsync(GPUMapMode.READ);const data=read.getMappedRange().slice(0);read.unmap();
      const w=new Uint32Array(data),f=new Float32Array(data);
      const lean={vis:f[0],distance:f[1],qualified:w[2],taps:w[3]},full={vis:f[4],distance:f[5],qualified:w[6],taps:w[7]};
      const center={vis:f[8],qualified:w[9],status:w[10],taps:w[11]},descriptor=w[48+target*4+2],flags=w[48+target*4+3];
      const report={name:tc.name,lean,full,center,descriptor,flags,sampledMissing:w[16+14],sampledUnresolved:w[16+15]};
      check(descriptor===tc.status,"Real publication status "+JSON.stringify(report));
      check(lean.qualified===full.qualified&&lean.vis===full.vis&&Math.abs(lean.distance-full.distance)<1e-5,"Lean/full mismatch "+JSON.stringify(report));
      if(tc.block){check(lean.qualified===1&&lean.vis===0&&Math.abs(lean.distance-2.24)<0.001,"Cross-page blocker lost "+JSON.stringify(report));}
      else if(tc.clear){check(lean.qualified===1&&lean.vis===1,"Empty proof not honored "+JSON.stringify(report));}
      else check(lean.qualified===0&&lean.vis===-1&&lean.distance===-1,"Unqualified tap became visible "+JSON.stringify(report));
      if(!tc.invalid){check((lean.taps&CROSS)!==0,"No actual cross tap "+JSON.stringify(report));}
      if(tc.coarse||tc.adjacent)check((lean.taps&FALLBACK)!==0&&(lean.taps&bit(2))!==0,"Replacement provenance lost "+JSON.stringify(report));
      if(!tc.block&&!tc.clear&&!tc.invalid)check((lean.taps&INCOMPLETE)!==0&&(lean.taps&bit(tc.status))!==0,"Tap debt status lost "+JSON.stringify(report));
      if(tc.depthOnly)check(report.sampledMissing===1&&report.sampledUnresolved===1&&center.qualified===0,
        "Depth-only emptiness accepted for filter footprint "+JSON.stringify(report));
      if(tc.empty)check(report.sampledMissing===0&&report.sampledUnresolved===0,"True empty not discharged "+JSON.stringify(report));
      reports.push(report);
    }
    return {ok:true,thinBlockerWorldDistance:2.24,cases:reports};
  }finally{for(const item of owned.reverse())item.destroy();}
}

import assert from "node:assert/strict";
import {giEdgeStabilizeWgsl} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import {giReceiverCurrentOnlyWgsl} from "../../.test-dist/shaders/gi/gi_receiver_current.js";
import {GI_RECEIVER_ATLAS_ADDRESS_WGSL,giReceiverAtlasLayout} from "../../.test-dist/shaders/gi/gi_receiver_atlas.js";
import {PACKED_CAMERA_TYPE} from "../../.test-dist/shaders/packed_camera.js";
import {DEFERRED_OCT_CODEC_WGSL,OPAQUE_DEFERRED_FLAG_VALID,OPAQUE_DEFERRED_FRAME_TAG_SHIFT} from "../../.test-dist/shaders/deferred_surface_read.js";
import {GI_SURFACE_CACHE_CAPACITY,GI_SURFACE_CACHE_SOURCE_WORDS,GI_SURFACE_CACHE_SOURCE_INCIDENT_WORDS} from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import {encodeFloat16,decodeFloat16} from "../../.test-dist/core/Float16.js";

/** Same immutable current radiance field, actual production 241 dense and
 * zero-fine-capacity atlas, then actual 372 current-only C1 resolver on each
 * real spilled dynamic receiver. This is a first-current field control, not
 * an ordinary timing or stochastic history comparison. */
export async function runGiReceiverCapacityGpu(device){
 const owned=[],W=8,H=8,L=4,cap=GI_SURFACE_CACHE_CAPACITY;
 const S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC,U=GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST;
 const tUse=GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.COPY_SRC;
 const buf=(size,usage,data)=>{const b=device.createBuffer({size,usage});owned.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
 const tex=(format,size,usage=tUse)=>{const t=device.createTexture({format,size,usage});owned.push(t);return t;};
 const write=(t,data)=>device.queue.writeTexture({texture:t},data,{bytesPerRow:data.byteLength/t.height},[t.width,t.height]);
 const entries=rows=>rows.map(([binding,r])=>({binding,resource:r instanceof GPUBuffer?{buffer:r}:r.createView()}));
 const group=(p,i,rows)=>device.createBindGroup({layout:p.getBindGroupLayout(i),entries:entries(rows)});
 const readBuffer=async b=>{const r=buf(b.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),e=device.createCommandEncoder();e.copyBufferToBuffer(b,0,r,0,b.size);device.queue.submit([e.finish()]);await r.mapAsync(GPUMapMode.READ);const a=r.getMappedRange().slice(0);r.unmap();return a;};
 const readTexture=async(t,bpp)=>{const r=buf(t.height*256,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),e=device.createCommandEncoder();e.copyTextureToBuffer({texture:t},{buffer:r,bytesPerRow:256,rowsPerImage:t.height},[t.width,t.height]);device.queue.submit([e.finish()]);await r.mapAsync(GPUMapMode.READ);const a=new Uint8Array(t.width*t.height*bpp),v=new Uint8Array(r.getMappedRange());for(let y=0;y<t.height;y++)a.set(v.subarray(y*256,y*256+t.width*bpp),y*t.width*bpp);r.unmap();return a.buffer;};
 const pipeline=async(code,entryPoint)=>device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint}});
 const p2=(a,b)=>(encodeFloat16(a)|(encodeFloat16(b)<<16))>>>0;
 try{
  // Analytic reversed orthographic plane z=-2 projects to depth=.5, view camera origin.
  const I=[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1],P=[1,0,0,0,0,1,0,0,0,0,.25,0,0,0,1,1],Pi=[1,0,0,0,0,1,0,0,0,0,4,0,0,0,-4,1];
  const cameraBytes=new ArrayBuffer(PACKED_CAMERA_TYPE.size),cameraWords=new Float32Array(cameraBytes);
  for(const [name,m] of Object.entries({transform:I,transform_inverse:I,view_matrix:I,view_matrix_inverse:I,projection_matrix:P,projection_matrix_inverse:Pi,view_projection_matrix:P,view_projection_matrix_inverse:Pi}))cameraWords.set(m,PACKED_CAMERA_TYPE.fields.find(f=>f.name===name).offset/4);
  const camera=buf(cameraBytes.byteLength,U,cameraBytes),ctrl=buf(16,U,Uint32Array.of(1,1,0,0)),mask=buf(16,S,Uint32Array.of(1));
  const depth=tex("depth32float",[W,H],GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.RENDER_ATTACHMENT);
  const rt2=tex("rg32uint",[W,H],GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST),id=tex("r32uint",[W,H],GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST);
  const packed=new Uint32Array(W*H*2);for(let i=0;i<W*H;i++){packed[2*i]=0;packed[2*i+1]=(OPAQUE_DEFERRED_FLAG_VALID|(0x7f7f<<8)|(1<<OPAQUE_DEFERRED_FRAME_TAG_SHIFT))>>>0;}
  write(rt2,packed);write(id,new Uint32Array(W*H).fill(1));
  const enc=device.createCommandEncoder(),rp=enc.beginRenderPass({colorAttachments:[],depthStencilAttachment:{view:depth.createView(),depthClearValue:.5,depthLoadOp:"clear",depthStoreOp:"store"}});rp.end();device.queue.submit([enc.finish()]);
  const pData=new ArrayBuffer(144);new Uint32Array(pData).set([W,H,1,1,L,L,2,16,1,0,8,1,L,L,0,0]);new Float32Array(pData,64).set(P);new Float32Array(pData,128).set([1,1,0,0]);
  const params=buf(144,U,pData),probe0=tex("rgba32uint",[1,1]),probe1=tex("rgba32uint",[1,1]),probeMeta=tex("rgba16float",[1,1]),pyr=tex("rg32float",[1,1],GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST);
  const prev0=tex("rgba32uint",[L,L]),prev1=tex("rgba32uint",[L,L]),prevMeta=tex("rgba16float",[L,L]);
  const keys=buf(cap*4,S),life=buf(cap*4,S),geometry=buf(cap*(9+GI_SURFACE_CACHE_SOURCE_WORDS+GI_SURFACE_CACHE_SOURCE_INCIDENT_WORDS)*4,S),indirect=buf(cap*16,S),world=buf(48,U),dirty=buf(128,S);
  const cacheRows=[[0,keys],[1,life],[2,geometry],[4,indirect],[6,world]];
  const edge=await pipeline(giEdgeStabilizeWgsl(),"gi_edge_stabilize");
  const edge0=group(edge,0,[[0,camera],[1,rt2],[2,depth],[3,id],[4,ctrl],[5,mask]]),edge1=group(edge,1,cacheRows);
  // Read exact production directory owner, then invoke the exact production C1
  // overflow resolver using the true selected full pixel on this plane.
  const currentSource=giReceiverCurrentOnlyWgsl()+DEFERRED_OCT_CODEC_WGSL+GI_RECEIVER_ATLAS_ADDRESS_WGSL+`
fn native_gi_oct_decode(e:vec2f)->vec3f{return deferred_oct_decode(e);}
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
@group(0) @binding(0) var atlas:texture_2d<u32>;
@group(0) @binding(1) var atlasGuide:texture_2d<f32>;
@group(0) @binding(2) var<storage,read_write> out:array<vec4f>;
@compute @workgroup_size(16) fn main(@builtin(global_invocation_id) id:vec3u){
 let at=vec2u(id.x%4u,id.x/4u);
 let info=gi_receiver_spill_info(atlas,atlasGuide,vec2u(4,4),at);
 let full=at*2u+vec2u(info.y&1u,(info.y>>1u)&1u);
 let i=id.x*5u;out[i]=vec4f(f32(info.x),f32(info.y),0.0,0.0);
 if info.x==0u{return;}
 let uv=(vec2f(full)+.5)/8.0;
 let position=vec3f(2.0*uv.x-1.0,1.0-2.0*uv.y,-2.0);
 let q=gi_receiver_current_only(full,position,2.0,vec3f(0,0,1),(info.y&4u)!=0u);
 out[i+1u]=q.r;out[i+2u]=q.g;out[i+3u]=q.b;out[i+4u]=vec4f(q.vis.xyz,q.valid);
}`;
  const spill=await pipeline(currentSource,"main"),spillEmpty=device.createBindGroup({layout:spill.getBindGroupLayout(1),entries:[]}),spill2=group(spill,2,cacheRows),spill3=group(spill,3,[[0,params],[1,camera],[2,probe0],[3,probe1],[4,probeMeta],[5,pyr]]);
  const shape=giReceiverAtlasLayout(W,H,0),makeField=(dense)=>({sh0:tex("rgba32uint",dense?[L,L]:[shape.atlasWidth,shape.sh0Height]),sh1:tex("rgba32uint",dense?[L,L]:[shape.atlasWidth,shape.recordHeight]),meta:tex("rgba16float",dense?[L,L]:[shape.atlasWidth,shape.recordHeight]),counter:buf(16,S,Uint32Array.of(0,0,0,dense?L*L:0))});
  const a=makeField(false),b=makeField(true),out=buf(L*L*5*16,S);
  const edge2=f=>group(edge,2,[[0,params],[1,probe0],[2,probe1],[3,probeMeta],[4,prev0],[5,prev1],[6,prevMeta],[7,pyr],[8,f.sh0],[9,f.sh1],[10,f.meta],[11,dirty],[12,f.counter]]);
  const results=[];
  for(const [name,radiance,confidence] of [["positive",.75,1],["known-black",0,1],["unknown",0,0]]){
   write(probe0,Uint32Array.of(p2(radiance,0),p2(0,radiance*.5),p2(radiance,0),p2(0,radiance*.5)));
   write(probe1,Uint32Array.of(p2(radiance,0),p2(0,radiance*.5),p2(0,confidence),p2(0,1)));
   write(probeMeta,Uint16Array.of(0,0,encodeFloat16(2),encodeFloat16(52)));
   device.queue.writeBuffer(a.counter,0,Uint32Array.of(0,0,0,0));device.queue.writeBuffer(b.counter,0,Uint32Array.of(0,0,0,L*L));device.queue.writeBuffer(out,0,new Float32Array(L*L*5*4));
   const e=device.createCommandEncoder(),pass=e.beginComputePass();pass.setPipeline(edge);pass.setBindGroup(0,edge0);pass.setBindGroup(1,edge1);for(const f of [a,b]){pass.setBindGroup(2,edge2(f));pass.dispatchWorkgroups(1);}pass.setPipeline(spill);pass.setBindGroup(0,group(spill,0,[[0,a.sh0],[1,a.meta],[2,out]]));pass.setBindGroup(1,spillEmpty);pass.setBindGroup(2,spill2);pass.setBindGroup(3,spill3);pass.dispatchWorkgroups(1);pass.end();device.queue.submit([e.finish()]);
   const ac=[...new Uint32Array(await readBuffer(a.counter))],bc=[...new Uint32Array(await readBuffer(b.counter))],r=new Float32Array(await readBuffer(out));
   const dense0=new Uint32Array(await readTexture(b.sh0,16)),dense1=new Uint32Array(await readTexture(b.sh1,16)),dm=new Uint16Array(await readTexture(b.meta,8));
   assert.deepEqual(ac,[12,0,12,0],"all actual fine dynamic demand spills in A");assert.deepEqual(bc,[12,12,0,16],"identical requested fine work all admitted in B");
   let spillCount=0,maxError=0;
   for(let i=0;i<L*L;i++){const k=i*20;if(r[k]===0)continue;spillCount++;assert.ok((r[k+1]&4)!==0,"actual spill receiver dynamic identity");const o=i*4,valid=decodeFloat16(dm[o+3])>0;
    assert.equal(valid,confidence>0,"dense preserves positive/known black and never invents missing support");assert.equal(r[k+19]>0,valid,"current-only actual spill support matches dense");
    if(valid){const words=[dense0[o],dense0[o+1],dense0[o+2],dense0[o+3],dense1[o],dense1[o+1]],coeff=words.flatMap(w=>[decodeFloat16(w&65535),decodeFloat16(w>>>16)]);for(let j=0;j<12;j++)maxError=Math.max(maxError,Math.abs(coeff[j]-r[k+4+j]));}
   }
   assert.equal(spillCount,12);assert.ok(maxError<=.002,"same constant physical field first-current coefficient within half storage, including known black");
   results.push({name,requested:bc[0],admitted:bc[1],spilledA:ac[2],maxError});
  }
  return {passed:true,actualCurrentField:true,results};
 }finally{await device.queue.onSubmittedWorkDone();for(const r of owned)r.destroy();}
}

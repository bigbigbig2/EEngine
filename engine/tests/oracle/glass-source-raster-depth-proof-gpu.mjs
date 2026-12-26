import assert from "node:assert/strict";
import {giCwbvh8ResolveAttributesWgsl} from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
/** Actual production interval evaluator, not a reimplementation or an ULP threshold.
 * Synthetic projected triangle controls isolate the proof; natural Glass
 * continues to exercise actual raster owner/lease/trace/material integration. */
export async function runGlassSourceRasterDepthProofGpu(device){
 const source=giCwbvh8ResolveAttributesWgsl(4,undefined,false,false,true);
 const begin=source.indexOf('struct SeamInterval{'),end=source.indexOf('fn seam_edge_contains_pixel(',begin);
 assert.ok(begin>=0&&end>begin);
 const module=device.createShaderModule({label:'Glass actual source depth interval proof oracle',code:`
struct SeamRasterFrame{invVP:mat4x4f,vp:mat4x4f,camera:vec4f,dims:vec4u,batch:vec4u}
@group(0) @binding(15) var<uniform> seam_raster:SeamRasterFrame;
@group(0) @binding(16) var seam_depth:texture_depth_2d;
@group(0) @binding(0) var<storage,read_write> output:array<u32>;
fn gi_leaf_finite(v:f32)->bool{return (bitcast<u32>(v)&0x7f800000u)!=0x7f800000u;}
${source.slice(begin,end)}
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id:vec3u){
 let p=select(vec2u(32u,32u),vec2u(1u,1u),id.x==1u);
 let tri=array<vec3f,3>(vec3f(-0.5,-0.5,0.3),vec3f(0.5,-0.5,0.3),vec3f(0.0,0.5,0.3));
 let m=array<f32,12>(1,0,0,0,0,1,0,0,0,0,1,0);
 output[id.x]=u32(seam_source_depth_proved(tri,m,p));
}`});
 const pipeline=await device.createComputePipelineAsync({layout:'auto',compute:{module,entryPoint:'main'}});
 const params=device.createBuffer({size:176,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
 const u=new Float32Array(44);for(const start of [0,16])for(let j=0;j<4;j++)u[start+j*5]=1;const ui=new Uint32Array(u.buffer);ui[36]=64;ui[37]=64;device.queue.writeBuffer(params,0,u);
 const read=device.createBuffer({size:16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
 const output=device.createBuffer({size:8,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
 const depth=device.createTexture({size:[64,64,1],format:'depth32float',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING});const view=depth.createView();
 try{
 const e=device.createCommandEncoder(),group=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:output}},{binding:15,resource:{buffer:params}},{binding:16,resource:view}]});
 for(const [index,z] of [0.3,0.31].entries()){
  const render=e.beginRenderPass({colorAttachments:[],depthStencilAttachment:{view,depthClearValue:z,depthLoadOp:'clear',depthStoreOp:'store'}});render.end();
  const pass=e.beginComputePass();pass.setPipeline(pipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroups(2);pass.end();e.copyBufferToBuffer(output,0,read,index*8,8);
 }
 device.queue.submit([e.finish()]);await read.mapAsync(GPUMapMode.READ);const observed=Array.from(new Uint32Array(read.getMappedRange()));read.unmap();assert.deepEqual(observed,[1,0,0,0]);return {actualIntervalMath:true,matchingDepthInside:1,matchingDepthOutside:0,wrongDepthInside:0,wrongDepthOutside:0};
 }finally{params.destroy();read.destroy();output.destroy();depth.destroy();}
}

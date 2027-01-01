import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import { GiExactTrace } from "./GiExactTrace.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";
import type { ActiveWorldMaterials } from "../WorldSceneQuery.js";
import { GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GI_SCENE_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import { giSourceHeightHitBytes } from "../../shaders/gi/gi_source_height_context.js";

/** Shared serial exact physical work, never a full-frame transport wavefront.
 * A caller partitions its real demand into this bounded scratch; the same
 * actual Core8 / MASK / Native owner is used for all consumers in command
 * order. No persistent per-consumer hit or path arena.
 */
export const SPARSE_WORLD_BATCH_CAPACITY=65536;
const ZERO_ARGS=new Uint32Array([0,1,1,0,0,1,1,0,0,1,1,0,SPARSE_WORLD_BATCH_CAPACITY,0,0,0]);

export class SparseWorldBatch extends GiGpuOwner {
 readonly rays:GPUBuffer;
 readonly hits:GPUBuffer;
 readonly material:GPUBuffer;
 readonly args:GPUBuffer;
 readonly result:GPUBuffer;
 static allocationBytes(cap:number):number{
   return cap*(GI_SCENE_RAY_BYTES+GI_SCENE_MATERIAL_BYTES+48)+giSourceHeightHitBytes(cap,true)+64+GiExactTrace.allocationBytes(cap);
 }
 private constructor(device:GPUDevice,private readonly exact:GiExactTrace,private readonly pad:GPUComputePipeline,private readonly clearMaterial:GPUComputePipeline,readonly capacity:number,accounting?:ResourceAccounting){
   const cap=capacity;
   super(device,"Shared sparse physical query",cap*(GI_SCENE_RAY_BYTES+GI_SCENE_MATERIAL_BYTES+48)+giSourceHeightHitBytes(cap,true)+64,accounting);
   const rw=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST;
   this.rays=this.allocate("current requested rays",cap*GI_SCENE_RAY_BYTES,rw);
   this.hits=this.allocate("current exact hit facts and attributes",giSourceHeightHitBytes(cap,true),rw);
   this.material=this.allocate("current Native result",cap*GI_SCENE_MATERIAL_BYTES,rw);
   this.result=this.allocate("current physical terminal contribution",cap*48,rw);
   this.args=this.allocate("actual ray/material/nonempty dispatch",64,rw|GPUBufferUsage.INDIRECT|GPUBufferUsage.UNIFORM);
   this.releases.push(()=>{void exact.retire();});
 }
 static async create(device:GPUDevice,accounting?:ResourceAccounting,capacity=SPARSE_WORLD_BATCH_CAPACITY):Promise<SparseWorldBatch>{
   const exact=await GiExactTrace.create(device,capacity,accounting);
   try{
     const pad=await device.createComputePipelineAsync({label:"Sparse physical query tail",layout:"auto",compute:{
       module:device.createShaderModule({code:`
@group(0) @binding(0) var<storage,read_write> rays:array<u32>;
@group(0) @binding(1) var<uniform> count:vec4u;
@group(0) @binding(2) var<storage,read_write> hits:array<u32>;
@compute @workgroup_size(64) fn main(@builtin(local_invocation_index) lid:u32){
 let i=count.w+lid;if i>=count.x*64u||i*12u+11u>=arrayLength(&rays){return;}
 for(var w=0u;w<12u;w++){rays[i*12u+w]=0u;}if i*48u<arrayLength(&hits){hits[i*48u]=0u;}
}`}),entryPoint:"main"}});
     const clearMaterial=await device.createComputePipelineAsync({label:"Clear actual sparse material result",layout:"auto",compute:{
       module:device.createShaderModule({code:`
@group(0) @binding(0) var<storage,read_write> material:array<u32>;
@group(0) @binding(1) var<uniform> count:vec4u;
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=count.w||i*12u+11u>=arrayLength(&material){return;}
 for(var w=0u;w<12u;w++){material[i*12u+w]=0u;}
}`}),entryPoint:"main"}});
     return new SparseWorldBatch(device,exact,pad,clearMaterial,capacity,accounting);
   }catch(e){void exact.retire();throw e;}
 }
 capacityFor(materials:ActiveWorldMaterials):number{
   return Math.floor(Math.min(this.capacity,materials.materials.capacity)/64)*64;
 }
 readyFor(query:GiSceneQuery,materials:ActiveWorldMaterials,shade:boolean):boolean{
   if(!this.valid||!query.standaloneTraceReady||this.capacityFor(materials)<64)return false;
   if(shade&&materials.materials.hasSourceHeight&&!query.sourceHeightContextReady){
     void query.prepareSourceHeightContext().catch(()=>undefined);return false;
   }
   return materials.materials.valid;
 }
 reset(command:GPUCommandContext,capacity=this.capacity):void{
   this.observe(command);const data=new Uint32Array(ZERO_ARGS);data[12]=capacity;command.writeBuffer(this.args,0,data.buffer,0,data.byteLength);
 }
 finishRays(command:GPUCommandContext):void{
   this.observe(command);
   const pass=command.beginComputePass({label:"Pad actual sparse ray tail"},391);
   pass.setPipeline(this.pad);pass.setBindGroup(0,this.device.createBindGroup({layout:this.pad.getBindGroupLayout(0),entries:[
     {binding:0,resource:{buffer:this.rays}},{binding:1,resource:{buffer:this.args,offset:0,size:16}},{binding:2,resource:{buffer:this.hits}}
   ]}));pass.dispatchWorkgroups(1);pass.end();
 }
 setCount(command:GPUCommandContext,count:number):void{
   this.observe(command);
   const data=new Uint32Array([Math.ceil(count/64),1,1,count,Math.ceil(count/32),1,1,count,Number(count>0),1,1,0]);
   command.writeBuffer(this.args,0,data.buffer,0,data.byteLength);
 }
 private clearMaterialActual(command:GPUCommandContext):void{
   const pass=command.beginComputePass({label:"Clear only actual sparse Native results"},391);
   pass.setPipeline(this.clearMaterial);pass.setBindGroup(0,this.device.createBindGroup({layout:this.clearMaterial.getBindGroupLayout(0),entries:[
     {binding:0,resource:{buffer:this.material}},{binding:1,resource:{buffer:this.args,offset:0,size:16}}
   ]}));pass.dispatchWorkgroupsIndirect(this.args,16);pass.end();
 }
 replay(command:GPUCommandContext,query:GiSceneQuery,materials:ActiveWorldMaterials,count:number):void{
   if(!this.readyFor(query,materials,true)||count>this.capacityFor(materials))throw new Error("Unadmitted actual terminal replay");
   this.observe(command);const native=materials.materials,sourceHeight=native.hasSourceHeight;
   const feedback=materials.acquireVtQueryFeedback(command);
   if(native.virtual&&!feedback)throw new Error("Current Native VT feedback unavailable");
   const pass=command.beginComputePass({label:"Sparse actual terminal attributes"},391);
   query.encodeHitAttributes(command,this.rays,this.hits,count,pass,0,0,this.args,0,sourceHeight);
   pass.end();
   this.clearMaterialActual(command);
   native.encode(command,this.hits,this.material,false,feedback,count,undefined,this.args,16,391,
     "Sparse actual terminal",undefined,0,0,this.args,32,sourceHeight);
 }
 trace(command:GPUCommandContext,query:GiSceneQuery,materials:ActiveWorldMaterials,count:number,shade:boolean):void{
   if(!this.readyFor(query,materials,shade)||count>this.capacityFor(materials))throw new Error("Unadmitted current sparse world query");
   this.observe(command);
   const native=materials.materials,sourceHeight=shade&&native.hasSourceHeight;
   const feedback=materials.acquireVtQueryFeedback(command);
   if(native.virtual&&!feedback)throw new Error("Current Native VT feedback is unavailable");
   this.exact.trace(command,query,native,this.rays,this.hits,count,undefined,"sparse physical demand",
     this.args,16,0,sourceHeight,feedback,true,{buffer:this.args,offset:32},false,undefined,true);
   if(shade){
      this.clearMaterialActual(command);
      native.encode(command,this.hits,this.material,false,feedback,count,undefined,this.args,16,
        391,"Sparse actual terminal",undefined,0,0,this.args,32,sourceHeight);
   }
 }
}

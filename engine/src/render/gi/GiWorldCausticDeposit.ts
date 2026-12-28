import type {GPUCommandContext} from "../../framegraph/GPUCommandContext.js";
import type {ResourceAccounting} from "../../gpu/ResourceAccounting.js";
import {PipelineCompilationQueue,PipelineCompilationPriority} from "../../gpu/PipelineCompilationQueue.js";
import type {CausticWorldPhotonProduct} from "../lighting/RefractiveCausticsPass.js";
import {CAUSTIC_WORLD_EVENT_BYTES,CAUSTIC_WORLD_HEADER_BYTES} from "../../shaders/lighting/caustic_world_product.js";
import {GI_WORLD_CAUSTIC_DEPOSIT_WGSL,GI_WORLD_CAUSTIC_SCRATCH_WORDS,GI_WORLD_CAUSTIC_RECEIPT} from "../../shaders/gi/gi_world_caustic_deposit.js";
import {GiGpuOwner} from "./GiGpuOwner.js";

export interface GiWorldCausticDepositBudget {readonly underPressure:boolean;readonly currentBytes:number;readonly ceiling:number}
export interface GiWorldCausticDepositReceipt {
 readonly commandId:number;readonly lease:number;readonly geometry:GPUBuffer;
 readonly receipt:GPUBuffer;readonly offsetBytes:0;readonly receiptBytes:64;
 readonly fields:typeof GI_WORLD_CAUSTIC_RECEIPT;
}
type Pipelines={scatter:GPUComputePipeline;args:GPUComputePipeline;publish:GPUComputePipeline;publishMaterial:GPUComputePipeline};
const scratchBytes=GI_WORLD_CAUSTIC_SCRATCH_WORDS*4;
const argsBytes=16;

/** Actual world photon endpoint deposit. The sole persistent output is the
 * optional bank in the existing current surface field. Scratch is allocated
 * only on actual admitted event demand; no private submission/readback. */
export class GiWorldCausticDeposit extends GiGpuOwner{
 private compiling:Promise<boolean>|null=null;
 private pipelines:Pipelines|null=null;
 private scratch:GPUBuffer|null=null;
 private publishArgs:GPUBuffer|null=null;
 constructor(device:GPUDevice,maximumBytes:number,accounting?:ResourceAccounting){super(device,"GI/world caustic deposit",maximumBytes,accounting);}
 prepare():Promise<boolean>{
   if(!this.valid)return Promise.resolve(false);
   if(this.pipelines)return Promise.resolve(true);
   if(this.compiling)return this.compiling;
   const d=this.device,q=PipelineCompilationQueue.forDevice(d);
   const module=d.createShaderModule({label:"World physical photon density",code:GI_WORLD_CAUSTIC_DEPOSIT_WGSL});
   const run=(entryPoint:string)=>q.run(()=>d.createComputePipelineAsync({label:"World photon "+entryPoint,layout:"auto",compute:{module,entryPoint}}),"World photon "+entryPoint,PipelineCompilationPriority.Normal);
   this.compiling=Promise.all([run("scatter"),run("args"),run("publish"),run("publish_with_material")]).then(([scatter,args,publish,publishMaterial])=>{
     if(!this.valid)return false;this.pipelines={scatter,args,publish,publishMaterial};return true;
   },()=>false).finally(()=>{this.compiling=null;});
   return this.compiling;
 }
 encode(command:GPUCommandContext,geometry:GPUBuffer,product:CausticWorldPhotonProduct,budget?:GiWorldCausticDepositBudget,material?:GPUBuffer):GiWorldCausticDepositReceipt|null{
   if(!this.valid||command.closed||product.commandId!==command.id||!Number.isSafeInteger(product.leaseSerial)||product.leaseSerial<=0||
      product.eventsOffsetBytes<CAUSTIC_WORLD_HEADER_BYTES||product.eventsOffsetBytes%this.device.limits.minStorageBufferOffsetAlignment!==0||product.events!==product.args||
      !Number.isSafeInteger(product.capacity)||product.capacity<=0)return null;
   const d=this.device,size=product.capacity*CAUSTIC_WORLD_EVENT_BYTES;
   if(product.eventsOffsetBytes+size>product.events.size||Math.max(size,geometry.size,scratchBytes)>d.limits.maxStorageBufferBindingSize||
      (product.args.usage&GPUBufferUsage.INDIRECT)===0||(product.events.usage&GPUBufferUsage.STORAGE)===0||
      (geometry.usage&GPUBufferUsage.STORAGE)===0)return null;
   const p=this.pipelines;if(!p){void this.prepare();return null;}
   if(!this.scratch||!this.publishArgs){
     const required=scratchBytes+argsBytes;
     if(required>this.maximumBytes||budget&&(budget.underPressure||budget.currentBytes+required>budget.ceiling))return null;
     try{
       this.scratch=this.allocate("transient actual row sums and touched IDs",scratchBytes,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC);
       this.publishArgs=this.allocate("sparse actual touched dispatch",argsBytes,GPUBufferUsage.STORAGE|GPUBufferUsage.INDIRECT);
     }catch{
       if(this.scratch){this.releaseUnsubmitted([this.scratch]);this.scratch=null;}
       return null;
     }
   }
   const scratch=this.scratch,args=this.publishArgs;
   this.observe(command);command.clearBuffer(scratch,0,scratchBytes);
   const lease=command.allocateStagingSlice(new Uint32Array([product.leaseSerial]),4,65536);
   command.copyBufferToBuffer(lease.buffer,lease.offset,scratch,11*4,4);
   const bind=(pipeline:GPUComputePipeline,entries:GPUBindGroupEntry[])=>d.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries});
   const geom={buffer:geometry},header={buffer:product.args,size:CAUSTIC_WORLD_HEADER_BYTES},events={buffer:product.events,offset:product.eventsOffsetBytes,size},temp={buffer:scratch},dispatch={buffer:args};
   let pass=command.beginComputePass({label:"GI/World physical photon density scatter"},326);
   pass.setPipeline(p.scatter);pass.setBindGroup(0,bind(p.scatter,[{binding:0,resource:geom},{binding:1,resource:header},{binding:2,resource:temp},{binding:4,resource:events}]));
   pass.dispatchWorkgroupsIndirect(product.args,0);pass.end();
   pass=command.beginComputePass({label:"GI/World actual photon touched args"},326);
   pass.setPipeline(p.args);pass.setBindGroup(0,bind(p.args,[{binding:1,resource:header},{binding:2,resource:temp},{binding:3,resource:dispatch}]));
   pass.dispatchWorkgroups(1);pass.end();
   pass=command.beginComputePass({label:"GI/World sparse photon field publish"},326);
   const actualMaterial=material&&(material.usage&GPUBufferUsage.STORAGE)!==0&&material.size>=12&&material.size<=d.limits.maxStorageBufferBindingSize?material:null;
   const publish=actualMaterial?p.publishMaterial:p.publish;
   const entries:GPUBindGroupEntry[]=[{binding:0,resource:geom},{binding:2,resource:temp}];
   if(actualMaterial)entries.push({binding:5,resource:{buffer:actualMaterial}});
   pass.setPipeline(publish);pass.setBindGroup(0,bind(publish,entries));
   pass.dispatchWorkgroupsIndirect(args,0);pass.end();
   return Object.freeze({commandId:command.id,lease:product.leaseSerial,geometry,receipt:scratch,offsetBytes:0,receiptBytes:64,fields:GI_WORLD_CAUSTIC_RECEIPT});
 }
}

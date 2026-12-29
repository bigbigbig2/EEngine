import type {GPUCommandContext} from "../../framegraph/GPUCommandContext.js";
import type {ResourceAccounting} from "../../gpu/ResourceAccounting.js";
import {PipelineCompilationQueue} from "../../gpu/PipelineCompilationQueue.js";
import {FOG_UNIFORM_BYTES} from "../../shaders/atmosphere/height_fog.js";
import {GI_WORLD_CARD_GRID} from "../../shaders/gi/gi_world_card_grid.js";
import {GI_CURRENT_LIGHTING_FIELD_CAPACITY} from "../../shaders/gi/gi_current_lighting_field.js";
import {GI_WORLD_CARD_ADDRESS_WGSL,GI_WORLD_CARD_RESIDUAL_WORDS,giWorldCardRadianceWgsl} from "../../shaders/gi/gi_world_card_radiance.js";
import type {PhysicalEnvironmentView} from "../environment/PhysicalEnvironmentRuntime.js";
import type {FogFrame} from "../environment/FogView.js";
import type {GiBroadUncertainRiskResources} from "./GiBroadUncertainRisk.js";
import type {GiWorldCardGridResources} from "./GiWorldCardGrid.js";
import {GiGpuOwner} from "./GiGpuOwner.js";

export interface GiWorldCardRadianceContext {
  readonly grid:GiWorldCardGridResources;
  readonly risk:GiBroadUncertainRiskResources;
  readonly field:GPUBuffer;
  readonly keys:GPUBuffer;
  readonly life:GPUBuffer;
  readonly physical:PhysicalEnvironmentView|null;
  readonly fog:FogFrame|null;
  readonly includeLocal:boolean;
  readonly includeSun:boolean;
  readonly singularActive:boolean;
}
export interface GiWorldCardRouteInput {
  readonly rays:GPUBuffer;
  readonly counts:GPUBuffer;
  readonly hits:GPUBuffer;
  readonly capacity:number;
  readonly screen?:{readonly directions:GPUBuffer;readonly probes:GPUBuffer;readonly spp:number;readonly octSize:number};
  readonly world?:{readonly receiverSlots:GPUBuffer};
}
export interface GiWorldCardRoute {
  readonly residual:GPUBuffer;
  encode(command:GPUCommandContext,dispatch:GPUBuffer,offset?:number):void;
}
type AddressPipes={clear:GPUComputePipeline;publish:GPUComputePipeline};
type RoutePipes={route:GPUComputePipeline;finish:GPUComputePipeline};
type Budget={currentBytes:number;ceiling:number;underPressure:boolean};
type Publication={command:GPUCommandContext;context:GiWorldCardRadianceContext};

/** The world cell's fifth word directly names an existing physical lighting
 * row. Only an ephemeral residual-index buffer is added, reused by the two
 * ordinary GI domains after their actual serial primary queries. */
export class GiWorldCardRadiance extends GiGpuOwner {
  private addressPipes:AddressPipes|null=null;
  private compilingAddresses=false;
  private readonly routePipes=new Map<string,RoutePipes>();
  private readonly compilingRoutes=new Set<string>();
  private publication:Publication|null=null;
  private lastSingular=true;
  private residual:GPUBuffer|null=null;
  private readonly parameters:GPUBuffer;
  private readonly clearFog:GPUBuffer;
  constructor(device:GPUDevice,accounting?:ResourceAccounting) {
    super(device,"GI direct addressed card radiance",device.limits.maxStorageBufferBindingSize+FOG_UNIFORM_BYTES+16,accounting);
    this.parameters=this.allocate("current original ray domain",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
    this.clearFog=this.allocate("actual disabled authored fog",FOG_UNIFORM_BYTES,GPUBufferUsage.UNIFORM);
  }
  private prepareAddresses():AddressPipes|null {
    if(this.addressPipes||this.compilingAddresses||!this.valid)return this.addressPipes;
    this.compilingAddresses=true;
    const d=this.device,q=PipelineCompilationQueue.forDevice(d);
    const module=d.createShaderModule({label:"GI existing source row addresses",code:GI_WORLD_CARD_ADDRESS_WGSL});
    const compile=(entryPoint:string)=>q.run(()=>d.createComputePipelineAsync({label:"GI card "+entryPoint,layout:"auto",compute:{module,entryPoint}}),"GI card "+entryPoint);
    void Promise.all([compile("clear_addresses"),compile("publish_addresses")]).then(([clear,publish])=>{
      if(this.valid)this.addressPipes={clear,publish};
    },error=>{console.error("GI card address preparation failed",error);}).finally(()=>{this.compilingAddresses=false;});
    return null;
  }
  publish(command:GPUCommandContext,context:GiWorldCardRadianceContext):boolean {
    const {grid,risk,field,keys}=context;
    if(!this.valid||command.closed||grid.commandId!==command.id||risk.commandId!==command.id||grid.lease!==risk.lease||
      grid.lease===0||Math.max(grid.size,risk.size,field.size,keys.size)>this.device.limits.maxStorageBufferBindingSize)return false;
    this.observe(command);
    // A static lighting address was written by actual sample admission.
    // Only possible singular contributions need a transient shadow bitset.
    const needsClear=this.lastSingular||context.singularActive;
    if(needsClear){
    const pipes=this.prepareAddresses();if(!pipes)return false;
    const bind=(pipeline:GPUComputePipeline,entries:GPUBindGroupEntry[])=>this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries});
    const b=(binding:number,buffer:GPUBuffer,size?:number)=>({binding,resource:{buffer,...size!==undefined?{size}:{}}});
    const pass=command.beginComputePass({label:"GI current geometry to existing radiance address"},326);
    pass.setPipeline(pipes.clear);
    pass.setBindGroup(0,bind(pipes.clear,[b(0,grid.buffer,grid.size)]));
    pass.dispatchWorkgroups(Math.ceil(GI_WORLD_CARD_GRID.levels*GI_WORLD_CARD_GRID.cellsPerLevel/64));
    if(context.singularActive){
      pass.setPipeline(pipes.publish);
      pass.setBindGroup(0,bind(pipes.publish,[b(0,grid.buffer,grid.size),b(1,field),b(2,keys)]));
      pass.dispatchWorkgroups(Math.ceil(GI_CURRENT_LIGHTING_FIELD_CAPACITY/32/64));
    }
    pass.end();
    }
    this.lastSingular=context.singularActive;
    const publication={command,context};this.publication=publication;
    command.onAborted.addOne(()=>{if(this.publication===publication){this.publication=null;this.lastSingular=true;}});
    return true;
  }
  private prepareRoute(screen:boolean,physical:boolean):RoutePipes|null {
    const key=screen+"/"+physical;const old=this.routePipes.get(key);
    if(old)return old;if(this.compilingRoutes.has(key)||!this.valid)return null;
    this.compilingRoutes.add(key);
    const d=this.device,q=PipelineCompilationQueue.forDevice(d);
    const module=d.createShaderModule({label:"GI directed physical card resolve "+key,code:giWorldCardRadianceWgsl(screen,physical)});
    const compile=(entryPoint:string)=>q.run(()=>d.createComputePipelineAsync({label:"GI card "+entryPoint+" "+key,layout:"auto",compute:{module,entryPoint}}),"GI card "+entryPoint+" "+key);
    void Promise.all([compile("route_world_cards"),compile("finish_world_cards")]).then(([route,finish])=>{
      if(this.valid)this.routePipes.set(key,{route,finish});
    },error=>console.error("GI addressed card route preparation failed "+key,error)).finally(()=>this.compilingRoutes.delete(key));
    return null;
  }
  private ensureResidual(capacity:number,budget?:Budget|null):GPUBuffer|null {
    const bytes=(4+capacity*GI_WORLD_CARD_RESIDUAL_WORDS)*4;
    if(this.residual&&this.residual.size>=bytes)return this.residual;
    if(bytes>Math.min(this.device.limits.maxStorageBufferBindingSize,this.device.limits.maxBufferSize)||
      (budget&&(budget.underPressure||budget.currentBytes+bytes>budget.ceiling)))return null;
    const prior=this.residual;
    try{
      const next=this.allocate("actual unresolved original indices",bytes,GPUBufferUsage.STORAGE|GPUBufferUsage.INDIRECT|GPUBufferUsage.COPY_DST);
      this.residual=next;if(prior)this.deferRelease([prior]);return next;
    }catch{return null;}
  }
  prepare(command:GPUCommandContext,input:GiWorldCardRouteInput,budget?:Budget|null):GiWorldCardRoute|null {
    if(!this.valid||command.closed||this.publication?.command!==command||!Number.isSafeInteger(input.capacity)||input.capacity<=0||
      Boolean(input.screen)===Boolean(input.world)||input.rays.size<input.capacity*32||input.hits.size<input.capacity*32||
      this.device.limits.maxStorageBuffersPerShaderStage<9)return null;
    const {context}=this.publication;
    if(context.fog?.enabled===true&&!context.physical)return null;
    if(input.world&&context.grid.sources.size>this.device.limits.maxStorageBufferBindingSize)return null;
    const pipes=this.prepareRoute(Boolean(input.screen),context.physical!==null);
    if(!pipes)return null;
    const residual=this.ensureResidual(input.capacity,budget);if(!residual)return null;
    this.observe(command);
    const d=this.device,bind=(pipeline:GPUComputePipeline,entries:GPUBindGroupEntry[])=>d.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries});
    const b=(binding:number,buffer:GPUBuffer,size?:number)=>({binding,resource:{buffer,...size!==undefined?{size}:{}}});
    const group=bind(pipes.route,[b(0,input.rays),b(1,input.counts),b(2,input.hits),b(3,context.grid.buffer,context.grid.size),
      b(4,residual),b(5,context.field),b(6,context.risk.buffer,context.risk.size),b(7,this.parameters),
      ...(input.screen?[b(8,input.screen.directions),b(9,input.screen.probes)]:[b(8,input.world!.receiverSlots),b(11,context.grid.sources)]),b(10,context.life)]);
    const finish=bind(pipes.finish,[b(4,residual)]);
    const v=context.physical;
    const air=v?d.createBindGroup({layout:pipes.route.getBindGroupLayout(1),entries:[
      b(0,v.parameters),{binding:1,resource:v.luts.views.transmittance},{binding:2,resource:v.luts.views.irradiance},
      {binding:3,resource:v.luts.views.multiScattering},{binding:4,resource:v.luts.sampler},b(5,context.fog?.parametersBuffer??this.clearFog)
    ]}):null;
    const payload=new Uint32Array([context.grid.lease,input.screen?input.screen.spp|(input.screen.octSize<<8):0,
      Number(context.includeLocal)|(Number(context.includeSun)<<1),input.capacity]);
    return {residual,encode:(current,dispatch,offset=0)=>{
      if(current!==command||current.closed)throw Error("Stale current card route");
      current.clearBuffer(residual,0,16);
      const staged=current.allocateStagingSlice(payload,4,65536);
      current.copyBufferToBuffer(staged.buffer,staged.offset,this.parameters,0,16);
      const pass=current.beginComputePass({label:"GI ordinary addressed source, compact actual precision debt"},326);
      pass.setPipeline(pipes.route);pass.setBindGroup(0,group);if(air)pass.setBindGroup(1,air);
      pass.dispatchWorkgroupsIndirect(dispatch,offset);
      pass.setPipeline(pipes.finish);pass.setBindGroup(0,finish);pass.dispatchWorkgroups(1);pass.end();
    }};
  }
}

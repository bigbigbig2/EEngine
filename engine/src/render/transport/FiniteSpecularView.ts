import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { GpuVramGovernor } from "../../gpu/GpuVramGovernor.js";
import type { WorldSourceLighting, WorldSourceLightingInput } from "./WorldSourceLighting.js";
import { GpuGeometryDemandReadbackRingV1 } from "../../gpu/GeometryDemandReadbackRing.js";
import { PipelineCompilationQueue, PipelineCompilationPriority } from "../../gpu/PipelineCompilationQueue.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import { GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { WORLD_DISTANCE_HIT_BYTES } from "./WorldDistanceField.js";
import { WORLD_SOURCE_SETTINGS_BYTES } from "../../shaders/transport/world_source_lighting.js";
import {
 FINITE_SPECULAR_DEMAND_WGSL,FINITE_SPECULAR_DEMAND_SETTINGS_BYTES,FINITE_SPECULAR_DEMAND_HEADER_BYTES,
 FINITE_SPECULAR_DEMAND_META_BYTES,FINITE_SPECULAR_DEMAND_TILE_SIZE
} from "../../shaders/transport/finite_specular_demand.js";
import {
 FINITE_SPECULAR_RECONSTRUCT_WGSL,FINITE_SPECULAR_RECONSTRUCT_SETTINGS_BYTES,FINITE_SPECULAR_RECONSTRUCT_HISTORY_BYTES_PER_PIXEL
} from "../../shaders/transport/finite_specular_reconstruct.js";

/** Exactly the shared directional transport work ABI, without an unrelated
 * target field. The scene transport producer resolves its outgoing radiance;
 * this View evaluates the original finite BRDF and owns reconstruction. */
export interface WorldDirectionWork{
 readonly rays:GPUBuffer;
 readonly hits:GPUBuffer;
 readonly work:GPUBuffer;
 readonly args:GPUBuffer;
 readonly count:number;
 readonly params:GPUBuffer;
}
export type FiniteSpecularViewInput=WorldSourceLightingInput&{
 readonly cameraPosition:readonly number[];
 readonly cameraCut?:boolean;
};

/** The actual finite demand count, not capacity, drives shared work. The
 * first dispatch writes only the separate indirect record. The next uses
 * it to initialize admitted work lanes, never writable indirect/storage
 * use of the same buffer in one GPU scope. */
const INIT_WORLD_DIRECTION_WGSL=/* wgsl */`
@group(0) @binding(0) var<storage,read> demand:array<u32>;
@group(0) @binding(1) var<storage,read_write> work:array<u32>;
@group(0) @binding(2) var<storage,read_write> args:array<vec4u>;
@compute @workgroup_size(1)
fn prepare_args(){
 let cap=(arrayLength(&work)-8u)/7u;
 let count=min(cap,demand[0]);
 for(var j=0u;j<8u;j++){work[j]=0u;}work[0]=count;
 args[0]=vec4u((count+63u)/64u,1u,1u,count);args[1]=vec4u(0u,1u,1u,0u);
}
@compute @workgroup_size(64)
fn initialize_lanes(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=work[0]{return;}let cap=(arrayLength(&work)-8u)/7u;
 work[8u+lane]=lane;work[8u+cap+lane]=0u;work[8u+2u*cap+lane]=0u;
 let at=8u+3u*cap+lane*4u;
 work[at]=0u;work[at+1u]=0u;work[at+2u]=0u;work[at+3u]=0u;
}
`;

type Programs={demand:GPUComputePipeline;prepare:GPUComputePipeline;initialize:GPUComputePipeline;reconstruct:GPUComputePipeline};
const pipelines=new WeakMap<GPUDevice,Promise<Programs>>();
function programs(device:GPUDevice):Promise<Programs>{
 const old=pipelines.get(device);if(old)return old;
 const queue=PipelineCompilationQueue.forDevice(device);
 const compile=(module:GPUShaderModule,entryPoint:string,label:string)=>queue.run(()=>device.createComputePipelineAsync({
  label:"FiniteSpecular/"+label,layout:"auto",compute:{module,entryPoint}
 }),"FiniteSpecular/"+label,PipelineCompilationPriority.Normal);
 const demand=device.createShaderModule({label:"FiniteSpecular/current actual lobe demand",code:FINITE_SPECULAR_DEMAND_WGSL});
 const init=device.createShaderModule({label:"FiniteSpecular/shared outgoing compact ABI",code:INIT_WORLD_DIRECTION_WGSL});
 const reconstruct=device.createShaderModule({label:"FiniteSpecular/current physical estimator and history",code:FINITE_SPECULAR_RECONSTRUCT_WGSL});
 const p=Promise.all([compile(demand,"main","actual adaptive demand"),compile(init,"prepare_args","actual direction count"),compile(init,"initialize_lanes","actual outgoing lanes"),compile(reconstruct,"main","finite physical reconstruction")])
 .then(([demand,prepare,initialize,reconstruct])=>({demand:demand!,prepare:prepare!,initialize:initialize!,reconstruct:reconstruct!}));
 pipelines.set(device,p);void p.catch(()=>pipelines.delete(device));return p;
}

const align=(n:number)=>Math.max(16,Math.ceil(n/4)*4);
function sizes(capacity:number):number[]{
 return [capacity*GI_SCENE_RAY_BYTES,capacity*FINITE_SPECULAR_DEMAND_META_BYTES,
 capacity*WORLD_DISTANCE_HIT_BYTES,FINITE_SPECULAR_DEMAND_HEADER_BYTES,(8+7*capacity)*4,32].map(align);
}
function imageBytes(width:number,height:number):number{return width*height*(4+2*FINITE_SPECULAR_RECONSTRUCT_HISTORY_BYTES_PER_PIXEL);}
function workBytes(capacity:number):number{return sizes(capacity).reduce((a,b)=>a+b,0);}
type TextureFact={resource:GPUTexture;view:GPUTextureView;handle?:ResourceHandle};
type History={radiance:TextureFact;identity:TextureFact;stats:TextureFact};
/** Scratch size follows actual compact demand and can grow without a second
 * full-resolution image allocation or invalidating otherwise valid history. */
class FiniteAllocation extends GiGpuOwner{
 readonly rays:GPUBuffer;readonly metadata:GPUBuffer;readonly hits:GPUBuffer;readonly demand:GPUBuffer;readonly work:GPUBuffer;readonly args:GPUBuffer;
 constructor(device:GPUDevice,accounting:ResourceAccounting|undefined,readonly width:number,readonly height:number,readonly capacity:number){
  const bytes=sizes(capacity);
  super(device,"Transport/finite specular work",workBytes(capacity),accounting);
  const S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
  try{
   this.rays=this.allocate("actual compact finite directions",bytes[0]!,S);
   this.metadata=this.allocate("generating lobe and parallax support",bytes[1]!,S);
   this.hits=this.allocate("actual shared world terminal candidates",bytes[2]!,S);
   this.demand=this.allocate("actual finite demand and overflow",bytes[3]!,S);
   this.work=this.allocate("shared outgoing work and real Li",bytes[4]!,S);
   this.args=this.allocate("actual finite indirect dispatch",bytes[5]!,S|GPUBufferUsage.INDIRECT);
  }catch(error){void this.retire();throw error;}
 }
}
class FiniteImages extends GiGpuOwner{
 readonly map:TextureFact;readonly histories:readonly [History,History];
 private textureBytes=0;
 private readonly textures:TextureFact[]=[];
 override get byteLength():number{return this.textureBytes;}
 constructor(device:GPUDevice,accounting:ResourceAccounting|undefined,readonly width:number,readonly height:number){
  super(device,"Transport/finite specular view",imageBytes(width,height),accounting);
  try{
   const texture=(name:string,format:GPUTextureFormat,bpp:number,history:boolean):TextureFact=>{
    const label=this.owner+"/"+name;
    const resource=device.createTexture({label,size:[width,height,1],format,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.COPY_SRC});
    const size=width*height*bpp;
    let handle:ResourceHandle|undefined;
    try{
     handle=accounting?.created({kind:"texture",owner:this.owner,category:history?"history":"work-cache",bytes:size,label},resource);
     const fact:TextureFact={resource,view:resource.createView(),...(handle?{handle}:{})};
     this.textures.push(fact);this.textureBytes+=size;
     this.releases.push(()=>{resource.destroy();this.textureBytes-=size;if(handle)accounting!.destroyed(handle);});
     return fact;
    }catch(error){resource.destroy();if(handle)accounting!.destroyed(handle);throw error;}
   };
   this.map=texture("current finite representative mapping","r32uint",4,false);
   const history=(name:string):History=>({
    radiance:texture(name+" current RGB and physical status","rgba16float",8,true),
    identity:texture(name+" real source identity material Ng depth","rgba32uint",16,true),
    stats:texture(name+" attempt count and unresolved fraction","r32uint",4,true)
   });
   this.histories=[history("A"),history("B")];
  }catch(error){void this.retire();throw error;}
 }
 override retire():Promise<void>{
  if(this.valid)for(const f of this.textures)if(f.handle)this.accounting?.setRetired(f.handle,true);
  return super.retire();
 }
}
type Publication={readonly images:FiniteImages;readonly index:0|1;readonly source:WorldSourceLighting;
 readonly physical:string;readonly lighting:string;readonly geometryRevision:number;readonly vp:Float32Array<ArrayBuffer>;
 readonly camera:readonly number[];readonly epoch:number;readonly frameIndex:number};
type Pending=Publication&{readonly command:GPUCommandContext};
export interface FiniteSpecularDemandEvidence{readonly requested:number;readonly overflow:number;readonly unknown:number;readonly zero:number;readonly capacity:number}

/** View-local finite (non-delta) specular product. All geometry/light/Native
 * outgoing transport is provided by the same scene resolver. Each actual
 * history bank's RGB texture is also the final finite specular texture, with
 * no duplicate full-resolution output resource. */
export class FiniteSpecularView{
 private programs:Programs|null=null;
 private compiling:Promise<void>|null=null;
 private allocation:FiniteAllocation|null=null;
 private images:FiniteImages|null=null;
 private pending:Promise<void>|null=null;
 private retiring:Promise<void>=Promise.resolve();
 private published:Publication|null=null;
 private encoding:Pending|null=null;
 private stopped=false;
 private failure:unknown=null;
 private blocked:string|null=null;
 private sequence=0;
 private epoch=0;
 private serial=0;
 private width=0;
 private height=0;
 private requested=0;
 private ring:GpuGeometryDemandReadbackRingV1|null=null;
 private lastDemand:FiniteSpecularDemandEvidence|null=null;
 constructor(private readonly device:GPUDevice,private readonly accounting?:ResourceAccounting,
  private readonly governor?:GpuVramGovernor,private readonly wakeup?:()=>void){void device.lost.then(()=>this.destroy());}
 get capacity():number{return this.failure!==null||!this.images?.valid?0:(this.allocation?.capacity??0);}
 get pendingWork():Promise<void>|null{return this.pending??this.compiling;}
 get byteLength():number{return (this.allocation?.byteLength??0)+(this.images?.byteLength??0);}
 get error():unknown{return this.failure;}
 get resourceBlocked():string|null{return this.blocked;}
 get demandEvidence():FiniteSpecularDemandEvidence|null{return this.lastDemand;}
 private release(a:GiGpuOwner):void{
  this.retiring=Promise.all([this.retiring,a.retire()]).then(()=>undefined);
  void this.retiring.then(()=>this.wakeup?.());
 }
 private allocate(width:number,height:number,capacity:number):void{
  const old=this.allocation,oldImages=this.images;
  const sameImages=!!oldImages?.valid&&oldImages.width===width&&oldImages.height===height;
  const bytes=workBytes(capacity)+(sameImages?0:imageBytes(width,height));
  const create=async()=>{
   const images=sameImages?oldImages!:new FiniteImages(this.device,this.accounting,width,height);
   try{return {work:new FiniteAllocation(this.device,this.accounting,width,height,capacity),images};}
   catch(error){if(images!==oldImages)void images.retire();throw error;}
  };
  const task=this.governor?this.governor.createTransportOwner(bytes,create):create();
  this.pending=task.then(next=>{
   if(this.stopped){this.release(next.work);if(next.images!==oldImages)this.release(next.images);return;}
   this.allocation=next.work;this.images=next.images;this.blocked=null;
   if(old)this.release(old);
   if(next.images!==oldImages){this.published=null;if(oldImages)this.release(oldImages);}
  });
  void this.pending.then(()=>{this.pending=null;this.wakeup?.();},error=>{
   this.pending=null;this.failure=error;this.blocked="Finite specular allocation failed";this.wakeup?.();
  });
 }
 prepare(width:number,height:number):boolean{
  if(this.stopped||!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1)return false;
  if(this.failure!==null){if(!this.allocation)this.blocked??="Finite specular producer unavailable";return true;}
  if(!this.programs&&!this.compiling){
   this.compiling=programs(this.device).then(p=>{if(!this.stopped)this.programs=p;}).finally(()=>{this.compiling=null;});
   void this.compiling.then(()=>this.wakeup?.(),error=>{this.failure=error;this.blocked="Finite specular pipeline unavailable";this.wakeup?.();});
  }
  if(this.pending||this.encoding)return false;
  if(width!==this.width||height!==this.height){this.width=width;this.height=height;this.requested=0;this.lastDemand=null;}
  const tileX=Math.ceil(width/FINITE_SPECULAR_DEMAND_TILE_SIZE),tileY=Math.ceil(height/FINITE_SPECULAR_DEMAND_TILE_SIZE);
  const base=tileX*tileY,pixels=width*height;
  const old=this.allocation,images=this.images;
  const sameImages=!!images?.valid&&images.width===width&&images.height===height;
  const compatible=old?.valid&&old.width===width&&old.height===height&&sameImages;
  const limits=this.device.limits,limit=Math.min(limits.maxStorageBufferBindingSize,limits.maxBufferSize);
  const supported=Number.isSafeInteger(pixels)&&width<=limits.maxTextureDimension2D&&height<=limits.maxTextureDimension2D&&
    tileX<=limits.maxComputeWorkgroupsPerDimension&&tileY<=limits.maxComputeWorkgroupsPerDimension&&
    limits.maxStorageBuffersPerShaderStage>=5&&limits.maxStorageTexturesPerShaderStage>=3&&limits.maxSampledTexturesPerShaderStage>=9;
  if(!supported){if(old&&!compatible){this.allocation=null;this.published=null;this.release(old);}if(images&&!sameImages){this.images=null;this.release(images);}this.blocked="Finite specular requires actual texture/storage/dispatch support";return true;}
  const desired=Math.max(base,this.requested,compatible?old.capacity:0);
  const maxCap=Math.min(pixels,0x7ffffffc,Math.floor(limit/GI_SCENE_RAY_BYTES),Math.floor(limit/WORLD_DISTANCE_HIT_BYTES),
    Math.floor(limit/FINITE_SPECULAR_DEMAND_META_BYTES),Math.floor((limit-32)/28),limits.maxComputeWorkgroupsPerDimension*64);
  let capacity=Math.min(desired,maxCap);
  if(this.governor){
   const free=this.governor.transportAvailableBytes;
   const fixed=sameImages?0:imageBytes(width,height);
   // Fixed history cost is charged even when the actual compact rays are
   // small. Never lower the effective render resolution to obtain a claim.
   const fit=Math.max(0,Math.floor((free-fixed)/156));
   capacity=Math.min(capacity,fit);
   while(capacity>0&&fixed+workBytes(capacity)>free)capacity--;
  }
  if(capacity<1){
   if(compatible){this.blocked="Additional finite demand exceeds current GPU budget";return !!this.programs;}
   if(old?.valid){this.allocation=null;this.published=null;this.release(old);}
   if(images&&!sameImages){this.images=null;this.release(images);}
   this.blocked="Finite specular history and compact work exceed current GPU budget";return true;
  }
  if(compatible&&capacity<=old.capacity){
   this.blocked=desired>old.capacity?"Additional finite demand exceeds current admitted budget":null;
   return !!this.programs;
  }
  this.allocate(width,height,capacity);return false;
 }
 private observeDemand(command:GPUCommandContext,a:FiniteAllocation):void{
  const ring=this.ring??=new GpuGeometryDemandReadbackRingV1({device:this.device,bytesPerSlot:FINITE_SPECULAR_DEMAND_HEADER_BYTES});
  const serial=++this.serial,slot=ring.encode(command.gpu_encoder,a.demand,serial,FINITE_SPECULAR_DEMAND_HEADER_BYTES);
  if(slot===undefined)return;
  command.observeSubmission({
   submitted:fence=>{
    if(this.stopped){ring.cancel(slot);return;}ring.commit(slot);
    void fence.then(()=>this.stopped?[]:ring.poll(serial+1)).then(rows=>{
     if(this.stopped)return;
     for(const row of rows){try{
      if(row.frameIndex!==serial||this.width!==a.width||this.height!==a.height)continue;
      const h=new Uint32Array(row.bytes);
      this.lastDemand=Object.freeze({requested:h[0]!,overflow:h[1]!,unknown:h[2]!,zero:h[3]!,capacity:a.capacity});
      if(h[0]!>this.requested){this.requested=h[0]!;if(h[0]!>a.capacity)this.wakeup?.();}
     }finally{ring.release(row.slotIndex);}}
    },error=>{if(!this.stopped){this.failure=error;this.blocked="Finite specular demand feedback failed";this.wakeup?.();}});
   },aborted:()=>ring.cancel(slot),failed:()=>ring.cancel(slot)
  });
 }
 encode(input:FiniteSpecularViewInput,source:WorldSourceLighting,resolve:(work:WorldDirectionWork)=>void):GPUTexture|undefined{
  const {command,width,height}=input;
  if(this.stopped||this.failure!==null||command.closed||input.snapshot.command!==command||
     input.inverseViewProjection.length!==16||input.viewProjection.length!==16||input.cameraPosition.length!==3||
     !Array.from(input.cameraPosition).every(Number.isFinite))return undefined;
  const a=this.allocation,p=this.programs,images=this.images;
  if(!a?.valid||a.width!==width||a.height!==height||!images?.valid||images.width!==width||images.height!==height||!p||this.pending)return undefined;
  if(this.encoding){return this.encoding.command===command&&this.encoding.frameIndex===input.frameIndex?images.histories[this.encoding.index].radiance.resource:undefined;}
  const previous=this.published;
  const physical=source.physicalIdentity,lighting=source.lightingIdentity,geometryRevision=source.geometryRevision;
  const history=!!previous&&previous.images===images&&previous.source===source&&previous.physical===physical&&
    previous.lighting===lighting&&previous.geometryRevision===geometryRevision&&input.cameraCut!==true;
  const epoch=history?previous!.epoch:(this.epoch+1)>>>0;
  const index:0|1=previous?.index===0?1:0;
  const current=images.histories[index],old=images.histories[index===0?1:0];
  a.observe(command);images.observe(command);source.observe(command);
  const b=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
  const t=(binding:number,resource:GPUTextureView):GPUBindGroupEntry=>({binding,resource});
  const dispatch=(name:string,pipeline:GPUComputePipeline,entries:GPUBindGroupEntry[],x:number,y=1,indirect=false)=>{
   const pass=command.beginComputePass({label:"FiniteSpecular/"+name},420);
   pass.setPipeline(pipeline);pass.setBindGroup(0,this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries}));
   if(indirect)pass.dispatchWorkgroupsIndirect(a.args,0);else pass.dispatchWorkgroups(x,y);
   pass.end();
  };
  const demandSettings=new ArrayBuffer(FINITE_SPECULAR_DEMAND_SETTINGS_BYTES),df=new Float32Array(demandSettings),du=new Uint32Array(demandSettings);
  df.set(input.inverseViewProjection,0);du.set([width,height,input.frameIndex>>>0,a.capacity],16);df.set(input.cameraPosition,20);
  df[24]=1e20;du[25]=this.sequence;
  const demandParams=command.allocateTransientBufferAndLoad(demandSettings,GPUBufferUsage.UNIFORM);
  command.clearBuffer(a.demand);
  const gx=Math.ceil(width/FINITE_SPECULAR_DEMAND_TILE_SIZE),gy=Math.ceil(height/FINITE_SPECULAR_DEMAND_TILE_SIZE);
  dispatch("current actual adaptive material lobe demand",p.demand,[b(0,demandParams),t(1,input.depth),t(2,input.visibility),t(3,input.rt0),t(4,input.rt1),t(5,input.rt2),
    b(6,input.closurePool),b(7,source.slotToOrdinal),t(8,images.map.view),b(9,a.rays),b(10,a.metadata),b(11,a.demand)],gx,gy);
  dispatch("actual finite compact direction count",p.prepare,[b(0,a.demand),b(1,a.work),b(2,a.args)],1);
  dispatch("actual shared outgoing lanes",p.initialize,[b(1,a.work)],0,1,true);
  const parameters=new ArrayBuffer(WORLD_SOURCE_SETTINGS_BYTES),f=new Float32Array(parameters),u=new Uint32Array(parameters);
  u.set([source.capacity,this.sequence,input.lights.activeLocalLightIds.length,Number(input.solarEnabled)],0);
  f.set(input.sunDirection,4);f[7]=input.sunCosHalfAngle;f[8]=input.sunTanAngularRadius;
  f[9]=Number(!!previous&&previous.geometryRevision!==geometryRevision);f[10]=Number(input.physicalEpoch.hasMovingInstances===true);f[11]=a.capacity;
  const params=command.allocateTransientBufferAndLoad(parameters,GPUBufferUsage.UNIFORM);
  resolve({rays:a.rays,hits:a.hits,work:a.work,args:a.args,count:a.capacity,params});
  const reconstructSettings=new ArrayBuffer(FINITE_SPECULAR_RECONSTRUCT_SETTINGS_BYTES),rf=new Float32Array(reconstructSettings),ru=new Uint32Array(reconstructSettings);
  rf.set(input.inverseViewProjection,0);if(history)rf.set(previous!.vp,16);
  ru.set([width,height,input.frameIndex>>>0,a.capacity],32);rf.set(input.cameraPosition,36);if(history)rf.set(previous!.camera,40);
  ru.set([Number(history),epoch,history?previous!.epoch:0,0],44);
  const reconstructParams=command.allocateTransientBufferAndLoad(reconstructSettings,GPUBufferUsage.UNIFORM);
  dispatch("current finite physical reconstruction and actual compatible history",p.reconstruct,[
    b(0,reconstructParams),t(1,input.depth),t(2,input.visibility),t(3,input.rt0),t(4,input.rt1),t(5,input.rt2),b(6,input.closurePool),t(7,images.map.view),
    b(8,a.rays),b(9,a.metadata),b(10,a.work),b(11,a.hits),t(12,old.radiance.view),t(13,old.identity.view),t(14,old.stats.view),
    t(15,current.radiance.view),t(16,current.identity.view),t(17,current.stats.view)
  ],gx,gy);
  this.observeDemand(command,a);
  const receipt:Pending={images,index,source,physical,lighting,geometryRevision,vp:Float32Array.from(input.viewProjection),
    camera:Array.from(input.cameraPosition),epoch,frameIndex:input.frameIndex,command};
  this.encoding=receipt;
  command.observeSubmission({
   submitted:()=>{if(this.encoding===receipt){this.published=receipt;this.encoding=null;this.epoch=epoch;this.sequence=(this.sequence+1)>>>0;}},
   aborted:()=>{if(this.encoding===receipt)this.encoding=null;},
   failed:()=>{if(this.encoding===receipt){this.encoding=null;this.published=null;}}
  });
  return current.radiance.resource;
 }
 destroy():void{
  if(this.stopped)return;this.stopped=true;const a=this.allocation,images=this.images,ring=this.ring;
  this.allocation=null;this.images=null;this.published=null;this.encoding=null;this.ring=null;
  if(a)this.release(a);if(images)this.release(images);void this.retiring.then(()=>ring?.destroy());
 }
 async retire():Promise<void>{const pending=this.pending;this.destroy();await pending?.catch(()=>undefined);await this.retiring;}
}

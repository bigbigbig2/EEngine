import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GpuVramGovernor } from "../../gpu/GpuVramGovernor.js";
import type { WorldSourceLighting, WorldSourceLightingInput, WorldSourceUnknownWork, ScreenIncidentHistory } from "./WorldSourceLighting.js";
import { GpuGeometryDemandReadbackRingV1 } from "../../gpu/GeometryDemandReadbackRing.js";
import { PipelineCompilationQueue, PipelineCompilationPriority } from "../../gpu/PipelineCompilationQueue.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import { GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { WORLD_DISTANCE_HIT_BYTES } from "./WorldDistanceField.js";
import { WORLD_INCIDENT_FIELD_BYTES,WORLD_SOURCE_SETTINGS_BYTES,WORLD_SOURCE_DISPATCH_WGSL } from "../../shaders/transport/world_source_lighting.js";
import { PRIMARY_INCIDENT_GATHER_WGSL } from "../../shaders/transport/primary_incident_gather.js";
import { PRIMARY_PROBE_FIELD_WGSL } from "../../shaders/transport/primary_probe_field.js";
import { PRIMARY_PROBE_SPATIAL_WGSL } from "../../shaders/transport/primary_probe_spatial.js";

const PROBE_BYTES=64;
const HEADER_BYTES=32;
const TILE=8;
const PARTITION=16;
const PROBE_MAX_ADAPTIVE=4;

type Programs={place:GPUComputePipeline;extent:GPUComputePipeline;gather:GPUComputePipeline;initialize:GPUComputePipeline;request:GPUComputePipeline;dispatch:GPUComputePipeline;provisional:GPUComputePipeline;spatial:GPUComputePipeline};
const programCache=new WeakMap<GPUDevice,Promise<Programs>>();
function obtainPrograms(device:GPUDevice):Promise<Programs>{
 const existing=programCache.get(device);if(existing)return existing;
 const q=PipelineCompilationQueue.forDevice(device);
 const placement=device.createShaderModule({label:"PrimaryIncident/physical placement and gather",code:PRIMARY_INCIDENT_GATHER_WGSL});
 const field=device.createShaderModule({label:"PrimaryIncident/physical current/history field",code:PRIMARY_PROBE_FIELD_WGSL});
 const args=device.createShaderModule({label:"PrimaryIncident/actual angular dispatch",code:WORLD_SOURCE_DISPATCH_WGSL});
 const spatial=device.createShaderModule({label:"PrimaryIncident/physical compatible angular reconstruction",code:PRIMARY_PROBE_SPATIAL_WGSL});
 const compile=(module:GPUShaderModule,entryPoint:string)=>q.run(()=>device.createComputePipelineAsync({label:"PrimaryIncident/"+entryPoint,layout:"auto",compute:{module,entryPoint}}),"PrimaryIncident/"+entryPoint,PipelineCompilationPriority.Normal);
 const p=Promise.all([compile(placement,"place"),compile(placement,"dispatch_args"),compile(placement,"world_gather"),compile(field,"initialize"),compile(field,"request"),compile(args,"main"),compile(field,"provisional"),compile(spatial,"main")]).then(([place,extent,gather,initialize,request,dispatch,provisional,spatial])=>({place:place!,extent:extent!,gather:gather!,initialize:initialize!,request:request!,dispatch:dispatch!,provisional:provisional!,spatial:spatial!}));
 programCache.set(device,p);void p.catch(()=>programCache.delete(device));return p;
}

type HistoryBuffers={probes:GPUBuffer;subcells:GPUBuffer;field:GPUBuffer;header:GPUBuffer};
function bufferSizes(base:number,capacity:number):number[]{
 const phase=Math.ceil(capacity/PARTITION);
 return [capacity*PROBE_BYTES,base*16,capacity*WORLD_INCIDENT_FIELD_BYTES,HEADER_BYTES,
  capacity*PROBE_BYTES,base*16,capacity*WORLD_INCIDENT_FIELD_BYTES,HEADER_BYTES,
  phase*GI_SCENE_RAY_BYTES,phase*WORLD_DISTANCE_HIT_BYTES,(8+7*phase)*4,32,16];
}
class ViewAllocation extends GiGpuOwner{
 readonly histories:readonly [HistoryBuffers,HistoryBuffers];
 readonly rays:GPUBuffer;readonly hits:GPUBuffer;readonly work:GPUBuffer;readonly args:GPUBuffer;readonly extent:GPUBuffer;
 readonly base:number;readonly phaseCapacity:number;
 constructor(device:GPUDevice,accounting:ResourceAccounting|undefined,readonly width:number,readonly height:number,readonly capacity:number){
  const base=Math.ceil(width/TILE)*Math.ceil(height/TILE),sizes=bufferSizes(base,capacity);
  super(device,"Transport/primary incident gather",sizes.reduce((sum,x)=>sum+Math.max(16,x),0),accounting);
  this.base=base;this.phaseCapacity=Math.ceil(capacity/PARTITION);
  const S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
  try{
   const history=(name:string):HistoryBuffers=>({
    probes:this.allocate(name+" actual compatible surface probes",capacity*PROBE_BYTES,S),
    subcells:this.allocate(name+" adaptive source placement",base*16,S),
    field:this.allocate(name+" actual current incident SH",capacity*WORLD_INCIDENT_FIELD_BYTES,S),
    header:this.allocate(name+" real placement extent and overflow",HEADER_BYTES,S)
   });
   this.histories=[history("A"),history("B")];
   this.rays=this.allocate("actual compact uncovered probe connections",this.phaseCapacity*GI_SCENE_RAY_BYTES,S);
   this.hits=this.allocate("actual shared query candidates",this.phaseCapacity*WORLD_DISTANCE_HIT_BYTES,S);
   this.work=this.allocate("actual uncovered angular work and radiance", (8+7*this.phaseCapacity)*4,S);
   this.args=this.allocate("actual uncovered angular dispatch",32,S|GPUBufferUsage.INDIRECT);
   // Separate indirect record: world_gather reads atomic RW header[7] and
   // WebGPU prohibits a buffer being writable storage and indirect input
   // within the same compute pass, even if the bytes are disjoint.
   this.extent=this.allocate("actual placement indirect extent",16,GPUBufferUsage.STORAGE|GPUBufferUsage.INDIRECT);
  }catch(error){void this.retire();throw error;}
 }
}

export type PrimaryIncidentGatherInput=WorldSourceLightingInput & {readonly representativeMap:GPUTextureView;readonly cameraCut?:boolean};
export interface PrimaryIncidentConnectionWork{
 readonly rays:GPUBuffer;readonly hits:GPUBuffer;readonly work:GPUBuffer;readonly args:GPUBuffer;readonly extent:GPUBuffer;
 readonly count:number;readonly field:GPUBuffer;readonly params:GPUBuffer;
}

type Publication={readonly allocation:ViewAllocation;readonly index:0|1;readonly source:WorldSourceLighting;readonly physical:string;readonly lighting:string;readonly geometryRevision:number;readonly sequence:number;readonly vp:Float32Array<ArrayBuffer>;readonly frameIndex:number};
type PendingPublication=Publication&{readonly command:GPUCommandContext};

/** One real View owner. Placement is a fixed 8x8 base grid plus only actual
 * incompatible 4x4 domains. History is world-reprojected, not previous pixel
 * RGB. The actual missing low-frequency directions use the scene's existing
 * angular solve callback; no independent geometry/light/Native path exists. */
export class PrimaryIncidentGather{
 private programs:Programs|null=null;
 private compile:Promise<void>|null=null;
 private allocation:ViewAllocation|null=null;
 private pending:Promise<void>|null=null;
 private retired:Promise<void>=Promise.resolve();
 private published:Publication|null=null;
 private encoding:PendingPublication|null=null;
 private failure:unknown=null;
 private stopped=false;
 private demand=0;
 private currentWidth=0;
 private currentHeight=0;
 private serial=0;
 private ring:GpuGeometryDemandReadbackRingV1|null=null;
 private evidence:Readonly<{attempted:number;overflow:number;validBase:number;adaptive:number;extent:number}>|null=null;
 get pendingWork():Promise<void>|null{return this.pending??this.compile;}
 get byteLength():number{return this.allocation?.byteLength??0;}
 get capacity():number{return this.allocation?.capacity??0;}
 get phaseCapacity():number{return this.allocation?.phaseCapacity??0;}
 get error():unknown{return this.failure;}
 get demandEvidence(){return this.evidence;}
 constructor(private readonly device:GPUDevice,private readonly accounting?:ResourceAccounting,
  private readonly governor?:GpuVramGovernor,private readonly wakeup?:()=>void){void device.lost.then(()=>this.destroy());}
 private release(a:ViewAllocation):void{
  this.retired=Promise.all([this.retired,a.retire()]).then(()=>undefined);
  void this.retired.then(()=>this.wakeup?.());
 }
 private startAllocation(width:number,height:number,capacity:number):void{
  const old=this.allocation;
  const bytes=bufferSizes(Math.ceil(width/TILE)*Math.ceil(height/TILE),capacity).reduce((sum,x)=>sum+Math.max(16,x),0);
  const create=async()=>new ViewAllocation(this.device,this.accounting,width,height,capacity);
  const task=this.governor?this.governor.createTransportOwner(bytes,create):create();
  this.pending=task.then(next=>{
   if(this.stopped){this.release(next);return;}
   this.allocation=next;this.published=null;
   if(old)this.release(old);
  });
  void this.pending.then(()=>{this.pending=null;this.wakeup?.();},error=>{this.pending=null;this.failure=error;this.wakeup?.();});
 }
 prepare(width:number,height:number):boolean{
  if(this.stopped||!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<=0||height<=0)return false;
  if(this.failure!==null)throw this.failure;
  if(!this.programs&&!this.compile){
   this.compile=obtainPrograms(this.device).then(p=>{if(!this.stopped)this.programs=p;}).finally(()=>{this.compile=null;});
   void this.compile.then(()=>this.wakeup?.(),error=>{this.failure=error;this.wakeup?.();});
  }
  if(this.pending||this.encoding)return false;
  if(width!==this.currentWidth||height!==this.currentHeight){
   this.currentWidth=width;this.currentHeight=height;this.demand=0;this.evidence=null;
  }
  const gx=Math.ceil(width/TILE),gy=Math.ceil(height/TILE),base=gx*gy;
  if(!Number.isSafeInteger(base)||gx>this.device.limits.maxComputeWorkgroupsPerDimension||gy>this.device.limits.maxComputeWorkgroupsPerDimension)return false;
  const old=this.allocation,compatible=old?.valid&&old.width===width&&old.height===height;
  const limit=Math.min(this.device.limits.maxStorageBufferBindingSize,this.device.limits.maxBufferSize);
  const possible=base*(1+PROBE_MAX_ADAPTIVE);
  // Initial adaptive storage is one per base tile; grow only on real GPU
  // demand, to the full representable four adaptive subcells when required.
  const desired=Math.max(compatible?old.capacity:0,base+Math.max(base,Math.min(PROBE_MAX_ADAPTIVE*base,this.demand)));
  let capacity=Math.min(0x3ffff,possible,desired,Math.floor(limit/WORLD_INCIDENT_FIELD_BYTES),Math.floor(limit/PROBE_BYTES),this.device.limits.maxComputeWorkgroupsPerDimension*64);
  if(capacity<base||bufferSizes(base,capacity).some(x=>Math.max(16,x)>limit))return false;
  const bytes=(n:number)=>bufferSizes(base,n).reduce((sum,x)=>sum+Math.max(16,x),0);
  if(this.governor){
   const free=this.governor.transportAvailableBytes;
   while(capacity>base&&bytes(capacity)>free)capacity=Math.max(base,Math.floor(capacity*0.8));
   if(bytes(capacity)>free&&(!compatible||old.capacity<base)){
    // Release old incompatible dimensions behind their actual users before
    // retrying; never allocate both at once under a tight governor.
    if(old?.valid){this.allocation=null;this.published=null;this.release(old);}
    return false;
   }
  }
  if(compatible&&capacity<=old.capacity)return !!this.programs;
  if(!compatible||capacity>old.capacity){this.startAllocation(width,height,capacity);return false;}
  return !!this.programs;
 }
 private observeDemand(command:GPUCommandContext,a:ViewAllocation,header:GPUBuffer):void{
  const ring=this.ring??=new GpuGeometryDemandReadbackRingV1({device:this.device,bytesPerSlot:HEADER_BYTES});
  const serial=++this.serial,slot=ring.encode(command.gpu_encoder,header,serial,HEADER_BYTES);if(slot===undefined)return;
  command.observeSubmission({submitted:fence=>{
   if(this.stopped){ring.cancel(slot);return;}ring.commit(slot);
   void fence.then(()=>this.stopped?[]:ring.poll(serial+1)).then(rows=>{
    if(this.stopped)return;
    for(const row of rows){try{
     const h=new Uint32Array(row.bytes);
     if(this.currentWidth!==a.width||this.currentHeight!==a.height)continue;
     this.evidence=Object.freeze({attempted:h[0]!,overflow:h[1]!,validBase:h[2]!,adaptive:h[3]!,extent:h[7]!});
     if(h[0]!>this.demand){this.demand=h[0]!;if(a.base+this.demand>a.capacity)this.wakeup?.();}
    }finally{ring.release(row.slotIndex);}}
   },error=>{if(!this.stopped){this.failure=error;this.wakeup?.();}});
  },aborted:()=>ring.cancel(slot),failed:()=>ring.cancel(slot)});
 }
 screenHistory(input:Pick<PrimaryIncidentGatherInput,"cameraCut"|"width"|"height">,source:WorldSourceLighting):ScreenIncidentHistory|undefined{
  const prev=this.published,a=this.allocation;
  if(!prev||!a?.valid||prev.allocation!==a||prev.source!==source||prev.physical!==source.physicalIdentity||input.cameraCut||a.width!==input.width||a.height!==input.height)return undefined;
  const h=a.histories[prev.index];
  return{probes:h.probes,subcells:h.subcells,field:h.field,previousVP:prev.vp,provisional:prev.lighting!==source.lightingIdentity||prev.geometryRevision!==source.geometryRevision};
 }
 currentScreenField(source:WorldSourceLighting):ScreenIncidentHistory|undefined{
  const current=this.encoding;if(!current||current.source!==source)return undefined;
  const a=current.allocation,h=a.histories[current.index];
  // Finite/high-frequency solve follows this View's ordinary incident solve.
  // Its endpoint may consume the actual current directional field instead
  // of an already shaded camera RGB or the preceding stale world solution.
  return{probes:h.probes,subcells:h.subcells,field:h.field,previousVP:current.vp,provisional:false};
 }
 encode(input:PrimaryIncidentGatherInput,source:WorldSourceLighting,resolveUnknown:(work:WorldSourceUnknownWork)=>void):{field:GPUBuffer}|undefined{
  const {command,width,height}=input;
  if(this.stopped||command.closed||input.snapshot.command!==command||input.viewProjection.length!==16||input.inverseViewProjection.length!==16)return undefined;
  const a=this.allocation,p=this.programs;if(!a?.valid||a.width!==width||a.height!==height||!p||this.pending)return undefined;
  if(this.encoding)return undefined;
  const previous=this.published,physical=source.physicalIdentity,lighting=source.lightingIdentity,geometryRevision=source.geometryRevision;
  const history=!!previous&&previous.allocation===a&&previous.source===source&&previous.physical===physical&&input.cameraCut!==true;
  const provisional=history&&(previous!.lighting!==lighting||previous!.geometryRevision!==geometryRevision);
  const sequence=history?(previous!.sequence+1)>>>0:0;
  const index:0|1=previous?.index===0?1:0;
  const cur=a.histories[index],old=a.histories[index===0?1:0];
  a.observe(command);source.observe(command);
  const b=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
  const t=(binding:number,resource:GPUTextureView):GPUBindGroupEntry=>({binding,resource});
  const dispatch=(name:string,program:GPUComputePipeline,entries:GPUBindGroupEntry[],x:number,y=1,indirect?:Readonly<{buffer:GPUBuffer;offset:number}>)=>{
   const pass=command.beginComputePass({label:"PrimaryIncident/"+name},414);
   pass.setPipeline(program);pass.setBindGroup(0,this.device.createBindGroup({layout:program.getBindGroupLayout(0),entries}));
   if(indirect)pass.dispatchWorkgroupsIndirect(indirect.buffer,indirect.offset);else pass.dispatchWorkgroups(x,y);
   pass.end();
  };
  const view=new ArrayBuffer(80),vf=new Float32Array(view),vu=new Uint32Array(view);
  vf.set(input.inverseViewProjection,0);vu.set([width,height,input.frameIndex>>>0,a.capacity],16);
  const vp=command.allocateTransientBufferAndLoad(view,GPUBufferUsage.UNIFORM);
  command.clearBuffer(cur.header);command.clearBuffer(a.work,0,32);
  const tileX=Math.ceil(width/TILE),tileY=Math.ceil(height/TILE);
  dispatch("actual base and adaptive physical probes and local support",p.place,[b(0,vp),t(1,input.depth),t(2,input.visibility),t(3,input.rt2),b(4,source.slotToOrdinal),b(5,cur.probes),b(6,cur.subcells),b(7,cur.header),t(8,input.representativeMap)],tileX,tileY);
  dispatch("actual compact placement extent",p.extent,[b(0,vp),b(5,cur.probes),b(7,cur.header),b(11,a.extent)],1);
  const extent={buffer:a.extent,offset:0};
  dispatch("world field source support at actual probes",p.gather,[b(0,vp),b(5,cur.probes),b(7,cur.header),b(9,source.surfaces),b(10,source.hash)],0,1,extent);
  const h=new ArrayBuffer(96),hf=new Float32Array(h),hu=new Uint32Array(h);
  if(history)hf.set(previous!.vp,0);
  hu.set([width,height,a.capacity,sequence],16);hu.set([Number(history),Number(provisional),a.phaseCapacity,source.usageEpoch],20);
  const hp=command.allocateTransientBufferAndLoad(h,GPUBufferUsage.UNIFORM);
  dispatch("one current compatible incident field per probe",p.initialize,[b(0,hp),b(1,cur.probes),b(2,old.probes),b(3,old.subcells),b(4,source.field),b(5,old.field),b(6,cur.field),b(7,cur.header),b(10,source.usage)],0,1,extent);
  dispatch("only uncovered actual probe angular requests",p.request,[b(0,hp),b(1,cur.probes),b(6,cur.field),b(7,cur.header),b(8,a.work),b(9,a.rays)],0,1,extent);
  dispatch("actual compact uncovered angular count",p.dispatch,[b(0,a.work),b(1,a.args)],1);
  const parameters=new ArrayBuffer(WORLD_SOURCE_SETTINGS_BYTES),f=new Float32Array(parameters),u=new Uint32Array(parameters);
  u.set([source.capacity,sequence,input.lights.activeLocalLightIds.length,Number(input.solarEnabled)],0);
  f.set(input.sunDirection,4);f[7]=input.sunCosHalfAngle;f[8]=input.sunTanAngularRadius;
  f[9]=Number(provisional);f[10]=Number(input.physicalEpoch.hasMovingInstances===true);f[11]=a.phaseCapacity;
  const params=command.allocateTransientBufferAndLoad(parameters,GPUBufferUsage.UNIFORM);
  source.resolveAngularConnections({...input,screenHistory:this.screenHistory(input,source)},{rays:a.rays,hits:a.hits,work:a.work,args:a.args,count:a.phaseCapacity,field:cur.field,params},resolveUnknown);
  dispatch("known partial world display for failed local draws",p.provisional,[b(0,hp),b(1,cur.probes),b(4,source.field),b(6,cur.field),b(7,cur.header)],0,1,extent);
  // All reads of the previous independent field have finished. Reuse that
  // bank as this frame's display-only spatial reconstruction, keeping cur
  // untouched for the next independent physical/history solve.
  const sp=command.allocateTransientBufferAndLoad(Uint32Array.of(width,height,a.capacity,Number(history&&!provisional)).buffer,GPUBufferUsage.UNIFORM);
  dispatch("geometry-compatible directional spatial reconstruction",p.spatial,[b(0,sp),b(1,cur.probes),b(2,cur.subcells),b(3,cur.header),b(4,cur.field),b(5,old.field)],0,1,extent);
  this.observeDemand(command,a,cur.header);


  const receipt:PendingPublication={allocation:a,index,source,physical,lighting,geometryRevision,sequence,vp:Float32Array.from(input.viewProjection),frameIndex:input.frameIndex,command};
  this.encoding=receipt;
  command.observeSubmission({
   submitted:()=>{if(this.encoding===receipt){this.published=receipt;this.encoding=null;}},
   aborted:()=>{if(this.encoding===receipt)this.encoding=null;},
   failed:()=>{if(this.encoding===receipt){this.published=null;this.encoding=null;}}
  });
  return{field:old.field};
 }
 destroy():void{
  if(this.stopped)return;this.stopped=true;const a=this.allocation,ring=this.ring;
  this.allocation=null;this.published=null;this.encoding=null;this.ring=null;
  if(a)this.release(a);void this.retired.then(()=>ring?.destroy());
 }
 async retire():Promise<void>{const task=this.pending;this.destroy();await task?.catch(()=>undefined);await this.retired;}
}

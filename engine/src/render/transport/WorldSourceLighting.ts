import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GpuVramGovernor } from "../../gpu/GpuVramGovernor.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import { PipelineCompilationQueue, PipelineCompilationPriority } from "../../gpu/PipelineCompilationQueue.js";
import { SHADOW_COMPARISON_SAMPLER_DESCRIPTOR } from "../../gpu/GPUSamplerCache.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import { WorldSurfaceAtlas } from "./WorldSurfaceAtlas.js";
import { WorldDistanceField, WORLD_DISTANCE_HIT_BYTES } from "./WorldDistanceField.js";
import { IncidentScreenTrace } from "./IncidentScreenTrace.js";
import { acquireIncidentTransfer } from "./IncidentTransferResource.js";
import { GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { worldScreenSourceWgsl,WORLD_SCREEN_SOURCE_PRIOR_WGSL } from "../../shaders/transport/world_screen_source.js";
import {
  WORLD_INCIDENT_FIELD_BYTES, WORLD_SOURCE_DIRECT_BYTES, WORLD_SOURCE_SETTINGS_BYTES,
  WORLD_SOURCE_SELECT_WGSL, WORLD_SOURCE_REQUEST_WGSL, WORLD_SOURCE_DISPATCH_WGSL, worldSourceDirectWgsl,
  WORLD_SOURCE_SHADOW_RESOLVE_WGSL, WORLD_SOURCE_SCREEN_BOUND_WGSL,
  WORLD_SOURCE_BOUNCE_WGSL, WORLD_SOURCE_FIELD_PUBLISH_WGSL,worldSourceFieldPublishWgsl
} from "../../shaders/transport/world_source_lighting.js";

export interface WorldSourceShadowUnknownWork{readonly rays:GPUBuffer;readonly work:GPUBuffer;readonly direct:GPUBuffer;readonly args:GPUBuffer;readonly count:number;}
export interface WorldSourceUnknownWork{
  /** Actual selected source angular rays. Screen upper bounds may shorten
   * far/rules; an independent exact residual must restore the original
   * distant domain and exact GiSceneRay ABI before testing an unresolved lane. */
  readonly rays:GPUBuffer;
  /** Header work[0]=actual selected; source indices at word 8. */
  readonly work:GPUBuffer;
  /** Four u32 bitcast-float words per lane inside work; w!=1 is unresolved. */
  readonly updatesWordOffset:number;
  readonly usageEpoch:number;
  /** Offset zero: groups64,1,1, actual selected count. */
  readonly args:GPUBuffer;
  readonly count:number;
}
export interface ScreenIncidentHistory{
  readonly probes:GPUBuffer;readonly subcells:GPUBuffer;readonly field:GPUBuffer;
  readonly previousVP:ArrayLike<number>;readonly provisional:boolean;
}
export interface WorldSourceLightingInput{
  readonly command:GPUCommandContext;
  readonly snapshot:WorldSceneQuerySnapshot;
  readonly lights:GPULightCollection;
  readonly environment:PhysicalEnvironmentView|null;
  readonly physical:boolean;
  readonly solarEnabled:boolean;
  readonly sunDirection:readonly number[];
  readonly sunCosHalfAngle:number;
  readonly sunTanAngularRadius:number;
  readonly viewProjection:ArrayLike<number>;
  readonly inverseViewProjection:ArrayLike<number>;
  readonly physicalEpoch:Readonly<{
    casterRevision:number;materialIdentity:number;materialRevision:number;
    textureRevision?:number;environmentRevision:number;sunRevision:number;
    movingBounds?:Readonly<{min:readonly number[];max:readonly number[]}>|null;
    hasMovingInstances?:boolean;
  }>;
  readonly frameIndex:number;
  readonly width:number;
  readonly height:number;
  readonly depth:GPUTextureView;
  readonly rt2:GPUTextureView;
  readonly rt0:GPUTextureView;
  readonly rt1:GPUTextureView;
  readonly closurePool:GPUBuffer;
  readonly sunMask?:GPUTextureView;
  readonly screenHistory?:ScreenIncidentHistory;
  readonly visibility:GPUTextureView;
  readonly hzb?:GPUTextureView;
  readonly sunShadow?:Readonly<{constants:GPUBuffer;atlas:GPUTextureView}>;
  readonly textureRevision?:number;
  readonly resolveUnknown?:(work:WorldSourceUnknownWork)=>void;
  readonly resolveShadowUnknown?:(work:WorldSourceShadowUnknownWork)=>void;
}

type Pipeline={promise:Promise<GPUComputePipeline>;value?:GPUComputePipeline;error?:unknown};
const pipelinesByDevice=new WeakMap<GPUDevice,Map<string,Pipeline>>();
function program(device:GPUDevice,name:string,source:string):Pipeline{
  let map=pipelinesByDevice.get(device);if(!map){map=new Map();pipelinesByDevice.set(device,map);}
  const old=map.get(name);if(old)return old;
  const label="WorldSourceLighting/"+name;
  const promise=PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({
    label,layout:"auto",compute:{module:device.createShaderModule({label,code:source}),entryPoint:"main"}
  }),label,PipelineCompilationPriority.Normal);
  const entry:Pipeline={promise};map.set(name,entry);
  void promise.then(value=>{entry.value=value;},error=>{entry.error=error;});
  return entry;
}
type Programs={select:Pipeline;request:Pipeline;dispatch:Pipeline;direct:Pipeline;shadow:Pipeline;screen:Pipeline;bounce:Pipeline;screenSource:Pipeline;screenSourceMask:Pipeline;screenPrior:Pipeline;publish:Pipeline;publishView:Pipeline};
function programs(device:GPUDevice,physical:boolean,csm:boolean):Programs{
  const screenSource=program(device,"current raster physical source/"+Number(physical),worldScreenSourceWgsl(physical,false));
  return {
    select:program(device,"actual source angular demand",WORLD_SOURCE_SELECT_WGSL),
    request:program(device,"actual selected angular anchors",WORLD_SOURCE_REQUEST_WGSL),
    dispatch:program(device,"compact actual work",WORLD_SOURCE_DISPATCH_WGSL),
    direct:program(device,"direct/"+Number(physical)+"/"+Number(csm),worldSourceDirectWgsl(physical,csm)),
    shadow:program(device,"actual selected source visibility",WORLD_SOURCE_SHADOW_RESOLVE_WGSL),
    screen:program(device,"actual screen nearer bound",WORLD_SOURCE_SCREEN_BOUND_WGSL),
    bounce:program(device,"actual offscreen angular source transport",WORLD_SOURCE_BOUNCE_WGSL),
    screenSource,
    screenSourceMask:physical?program(device,"current raster physical source/verified mask",worldScreenSourceWgsl(true,true)):screenSource,
    screenPrior:program(device,"current raster prior compatible angular source",WORLD_SCREEN_SOURCE_PRIOR_WGSL),
    publish:program(device,"world incident field publication",WORLD_SOURCE_FIELD_PUBLISH_WGSL),
    publishView:program(device,"view actual shared angular sample publication",worldSourceFieldPublishWgsl(true))
  };
}
function align(n:number){return Math.max(16,Math.ceil(n/4)*4);}
function allocationSizes(cap:number,slots:number,lights:number):number[]{
  const work=Math.ceil(cap/16);
  return [cap*WORLD_INCIDENT_FIELD_BYTES,cap*WORLD_SOURCE_DIRECT_BYTES,
    work*GI_SCENE_RAY_BYTES,work*GI_SCENE_RAY_BYTES,work*WORLD_DISTANCE_HIT_BYTES,
    (8+7*work)*4,32,slots*4,lights*4,cap*8,cap*4].map(align);
}
class LightingAllocation extends GiGpuOwner {
  readonly field:GPUBuffer;readonly direct:GPUBuffer;readonly rays:GPUBuffer;readonly shadowRays:GPUBuffer;
  readonly hits:GPUBuffer;readonly work:GPUBuffer;readonly args:GPUBuffer;
  readonly slotToOrdinal:GPUBuffer;readonly localLights:GPUBuffer;readonly lastUse:GPUBuffer;readonly priority:GPUBuffer;
  get workCapacity():number{return Math.ceil(this.capacity/16);}
  constructor(device:GPUDevice,accounting:ResourceAccounting|undefined,
    readonly capacity:number,readonly slotCapacity:number,readonly lightCapacity:number){
    const sizes=allocationSizes(capacity,slotCapacity,lightCapacity);
    super(device,"Transport/world source directional lighting",sizes.reduce((sum,x)=>sum+x,0),accounting);
    const S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
    try{
      this.field=this.allocate("physical world incident SH and history",sizes[0]!,S);
      this.direct=this.allocate("one actual selected direct-light fact per source",sizes[1]!,S);
      this.rays=this.allocate("compact angular source connections",sizes[2]!,S);
      this.shadowRays=this.allocate("compact unresolved direct visibility",sizes[3]!,S);
      // Shadow resolve, screen bound and ordinary nearest world candidates
      // occur in that order; no parallel persistent hit arrays.
      this.hits=this.allocate("shared actual compact geometry candidates",sizes[4]!,S);
      this.work=this.allocate("actual source/shadow indices and angular results",sizes[5]!,S);
      this.args=this.allocate("actual compact source/shadow dispatch records",sizes[6]!,S|GPUBufferUsage.INDIRECT);
      this.slotToOrdinal=this.allocate("actual physical slot to compact world ordinal",sizes[7]!,S);
      this.localLights=this.allocate("actual active local light tuples",sizes[8]!,S);
      this.lastUse=this.allocate("actual source and canonical angular consumer epochs",sizes[9]!,S);
      this.priority=this.allocate("actual consumed angular anchor demand",sizes[10]!,S);
    }catch(error){void this.retire();throw error;}
  }
}
type Publication={readonly allocation:LightingAllocation;readonly frame:number;readonly sourceSequence:number;readonly epoch:string;readonly lightingEpoch:string;readonly geometryRevision:number;readonly slots:Uint32Array};
type PendingPublication=Publication&{readonly command:GPUCommandContext};
const sameSlots=(a:Uint32Array|undefined,b:Uint32Array)=>a!==undefined&&a.length===b.length&&a.every((v,i)=>v===b[i]);
function equalEpoch(input:WorldSourceLightingInput,atlas:WorldSurfaceAtlas):string{
  const e=input.physicalEpoch,m=input.snapshot.fullMaterials;
  // Atlas generation covers actual topology/index changes. Texture physical
  // mapping revisions are deliberately omitted (atlas retries only unresolved
  // material records). Geometry, authored source and lighting changes cannot
  // authored topology/light changes cannot retain an unrelated field. Rigid
  // motion advances physical source anchors and keeps temporal estimates;
  // geometry revision separately guards concurrent view consistency.
  return [atlas.generation,e.casterRevision,e.materialIdentity,e.materialRevision,
    m?.identity??0,m?.revision??0,m?.contentRevision??0].join("/");
}
function lightingEpoch(input:WorldSourceLightingInput):string{
  const e=input.physicalEpoch;
  return [input.lights.publicationRevision,input.physical?0:input.lights.authoredIbl.publicationRevision,
    e.environmentRevision,e.sunRevision,Number(input.physical),Number(input.solarEnabled),
    ...input.sunDirection,input.sunCosHalfAngle,input.sunTanAngularRadius].join("/");
}

/** One scene-owned directional product. A world source has one physical
 * outgoing lighting fact, sampled on its actual surface support; all views
 * consume this product through independently rebuilt primary maps. */
export class WorldSourceLighting{
  readonly atlas:WorldSurfaceAtlas;
  readonly distance:WorldDistanceField;
  private readonly screen:IncidentScreenTrace;
  private readonly compareSampler:GPUSampler;
  private transferLease:ReturnType<typeof acquireIncidentTransfer>|null=null;
  private transfer:Awaited<ReturnType<typeof acquireIncidentTransfer>["promise"]>|null=null;
  private transferPending:Promise<void>|null=null;
  get transferView():GPUTextureView{
    if(!this.transfer?.valid)throw new Error("Actual Native angular transfer unavailable");
    return this.transfer.view;
  }
  private allocation:LightingAllocation|null=null;
  private pending:Promise<void>|null=null;
  private published:Publication|null=null;
  private encoding:PendingPublication|null=null;
  private watched=new Set<Pipeline>();
  private currentPrograms:Programs|null=null;
  private failure:unknown=null;
  private stopped=false;
  private readyState=false;
  private retiring:Promise<void>=Promise.resolve();
  get ready():boolean{return this.readyState&&!this.stopped;}
  get pendingWork():Promise<void>|null{
    if(this.stopped)return null;
    if(this.pending)return this.pending;
    if(this.transferPending)return this.transferPending;
    const distance=this.distance.pendingWork;if(distance)return distance;
    const p=this.currentPrograms,pending=p?Object.values(p).filter(x=>x.value===undefined&&x.error===undefined):[];
    return pending.length?Promise.all(pending.map(x=>x.promise)).then(()=>undefined):null;
  }
  get error():unknown{return this.failure??this.distance.error??null;}
  get capacity():number{return this.atlas.capacity;}
  get surfaces():GPUBuffer{return this.atlas.surfaces;}
  get materials():GPUBuffer{return this.atlas.materials;}
  get hash():GPUBuffer{return this.atlas.hash;}
  get field():GPUBuffer{return this.require().field;}
  get usage():GPUBuffer{return this.require().lastUse;}
  get usageEpoch():number{return (((this.encoding??this.published)?.sourceSequence??0)+1)>>>0;}
  get direct():GPUBuffer{return this.require().direct;}
  get slotToOrdinal():GPUBuffer{return this.require().slotToOrdinal;}
  get physicalIdentity():string{return (this.encoding??this.published)?.epoch??"";}
  get lightingIdentity():string{return (this.encoding??this.published)?.lightingEpoch??"";}
  get currentIdentity():string{return this.physicalIdentity+"/"+this.lightingIdentity;}
  get geometryRevision():number{return (this.encoding??this.published)?.geometryRevision??-1;}
  get byteLength():number{return (this.allocation?.byteLength??0)+this.atlas.byteLength+this.distance.allocatedBytes;}
  constructor(private readonly device:GPUDevice,private readonly accounting?:ResourceAccounting,
    private readonly governor?:GpuVramGovernor,private readonly wakeup?:()=>void){
    this.atlas=new WorldSurfaceAtlas(device,accounting,governor,wakeup);
    this.distance=new WorldDistanceField(device,accounting,undefined,wakeup);
    this.screen=new IncidentScreenTrace(device);
    this.compareSampler=device.createSampler(SHADOW_COMPARISON_SAMPLER_DESCRIPTOR);
    void device.lost.then(()=>this.destroy());
  }
  private require():LightingAllocation{
    if(!this.allocation?.valid)throw new Error("World source lighting product unavailable");
    return this.allocation;
  }
  private checkPrograms(p:Programs):boolean{
    let ready=true;
    for(const value of Object.values(p)){
      if(value.error!==undefined){this.failure=value.error;throw value.error;}
      if(value.value===undefined){
        ready=false;
        if(!this.watched.has(value)){this.watched.add(value);void value.promise.then(()=>this.wakeup?.(),()=>this.wakeup?.());}
      }
    }
    return ready;
  }
  private retireAllocation(a:LightingAllocation):void{
    this.retiring=Promise.all([this.retiring,a.retire()]).then(()=>undefined);void this.retiring.then(()=>this.wakeup?.());
  }
  prepare(snapshot:WorldSceneQuerySnapshot,physical:boolean,csm:boolean,localCount:number,textureRevision=0):boolean{
    this.readyState=false;
    if(this.stopped||!snapshot.generation||!snapshot.query||!snapshot.epochsConsistent||!Number.isSafeInteger(localCount)||localCount<0)return false;
    if(this.failure!==null)throw this.failure;
    if(this.distance.error!==null)throw this.distance.error;
    if(this.device.limits.maxStorageBuffersPerShaderStage<8)return false;
    if(!this.transferLease){
      const lease=acquireIncidentTransfer(this.device,this.accounting);this.transferLease=lease;
      this.transferPending=lease.promise.then(owner=>{if(!this.stopped)this.transfer=owner;},error=>{this.failure=error;}).finally(()=>{this.transferPending=null;this.wakeup?.();});
    }
    const ps=programs(this.device,physical,physical&&csm);this.currentPrograms=ps;
    const psReady=this.checkPrograms(ps);
    const surfaceReady=this.atlas.prepare(snapshot,textureRevision);
    const distanceReady=this.distance.prepare(snapshot);
    this.screen.prepare(); // optional current view first-hit candidate; world product is independently complete
    if(!surfaceReady)return false;
    const cap=this.atlas.capacity,slots=snapshot.generation.source.physicalSlots;
    let maxSlot=0;for(const slot of slots)maxSlot=Math.max(maxSlot,slot+1);
    const capacity=Math.max(1,cap),slotCapacity=Math.max(1,maxSlot),lightCapacity=Math.max(1,localCount);
    const old=this.allocation;
    if(!old?.valid||old.capacity!==capacity||old.slotCapacity<slotCapacity||old.lightCapacity<lightCapacity){
      if(this.pending||this.encoding)return false;
      const slotCap=Math.max(old?.slotCapacity??0,slotCapacity),lightCap=Math.max(old?.lightCapacity??0,lightCapacity);
      const sizes=allocationSizes(capacity,slotCap,lightCap),limit=Math.min(this.device.limits.maxStorageBufferBindingSize,this.device.limits.maxBufferSize);
      if(sizes.some(n=>!Number.isSafeInteger(n)||n>limit))return false;
      const bytes=sizes.reduce((sum,n)=>sum+n,0);
      if(this.governor&&bytes>this.governor.transportAvailableBytes){
        // The old allocation cannot serve the new source address domain.
        // Release it behind its submitted fences rather than double memory.
        if(old){this.retireAllocation(old);this.allocation=null;this.published=null;}
        return false;
      }
      const create=async()=>{await this.retiring;return new LightingAllocation(this.device,this.accounting,capacity,slotCap,lightCap);};
      const job=this.governor?this.governor.createTransportOwner(bytes,create):create();
      this.pending=job.then(next=>{
        if(this.stopped){this.retireAllocation(next);return;}
        const previous=this.allocation;this.allocation=next;this.published=null;
        if(previous)this.retireAllocation(previous);
      });
      void this.pending.then(()=>{this.pending=null;this.wakeup?.();},error=>{this.pending=null;this.failure=error;this.wakeup?.();});
      return false;
    }
    this.readyState=psReady&&distanceReady&&!!this.transfer?.valid;
    return this.readyState;
  }
  encode(input:WorldSourceLightingInput):{field:GPUBuffer}|undefined{
    const {command,snapshot,physical}=input;
    if(command!==snapshot.command||command.closed||input.inverseViewProjection.length!==16||
      input.viewProjection.length!==16||input.sunDirection.length!==3||
      !Number.isSafeInteger(input.width)||input.width<1||!Number.isSafeInteger(input.height)||input.height<1)return undefined;
    const textureRevision=input.textureRevision??input.physicalEpoch.textureRevision??0;
    const csm=physical&&input.sunShadow!==undefined;
    const active=input.lights.activeLocalLightIds;
    if(!this.prepare(snapshot,physical,csm,active.length,textureRevision)||!snapshot.generation||!snapshot.query||!this.currentPrograms)return undefined;
    const sky=physical?input.environment?.ibl:input.lights.authoredIbl;
    if(!sky||(physical&&!input.environment))return undefined;
    const a=this.require(),p=this.currentPrograms;
    const epoch=equalEpoch(input,this.atlas),lightEpoch=lightingEpoch(input),frame=input.frameIndex>>>0,geometryRevision=snapshot.epochs.geometryRevision;
    // Unsubmitted foreign encoders cannot read mutable scene fields.
    if(this.encoding&&this.encoding.command!==command)return undefined;
    const pending=this.encoding;
    if(pending&&(pending.frame!==frame||pending.epoch!==epoch||pending.lightingEpoch!==lightEpoch||pending.geometryRevision!==geometryRevision||pending.allocation!==a))return undefined;
    const published=this.published;
    if(!pending&&published?.frame===frame&&(published.epoch!==epoch||published.lightingEpoch!==lightEpoch||published.geometryRevision!==geometryRevision))return undefined;
    const update=!pending&&(!published||published.frame!==frame||published.allocation!==a);
    const slots=snapshot.generation.source.physicalSlots;
    const reference=pending??published;
    if(!update&&!sameSlots(reference?.slots,slots))return undefined;
    a.observe(command);this.atlas.observe(command);
    const b=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
    const t=(binding:number,resource:GPUTextureView|GPUSampler):GPUBindGroupEntry=>({binding,resource});
    const dispatch=(name:string,prog:Pipeline,entries:GPUBindGroupEntry[],x:number,y=1,offset?:number)=>{
      const pp=prog.value!;const scope=name.startsWith("current primary")?414:name.startsWith("one selected")||name.startsWith("resolve selected")||name.startsWith("actual directional")?417:408;
      const pass=command.beginComputePass({label:"WorldSourceLighting/"+name},scope);
      pass.setPipeline(pp);pass.setBindGroup(0,this.device.createBindGroup({layout:pp.getBindGroupLayout(0),entries}));
      if(offset!==undefined)pass.dispatchWorkgroupsIndirect(a.args,offset);else pass.dispatchWorkgroups(x,y);
      pass.end();
    };
    if(update){
      // Scene geometry publication and native VT source values are produced
      // before lighting consumes them. No other view re-runs these producers.
      snapshot.query.observe(command);snapshot.query.ensureTopLevelBuilt(command);
      this.atlas.encode(command,snapshot,textureRevision);
      const reset=!published||published.epoch!==epoch||published.allocation!==a||published.sourceSequence===0xfffffffe;
      const changed=!reset&&!!published&&(published.lightingEpoch!==lightEpoch||published.geometryRevision!==geometryRevision);
      if(reset){command.clearBuffer(a.field);command.clearBuffer(a.lastUse);}
      // Moving lights/occluders must not make an old selected visibility fact
      // current. Keep the prior angular moments as explicit provisional
      // temporal evidence; actual phased new samples replace them. No full
      // source re-birth or global history clear on each dynamic frame.
      if(reset||changed)command.clearBuffer(a.direct);
      if(!sameSlots(published?.slots,slots)||published?.allocation!==a){
        const table=new Uint32Array(a.slotCapacity);
        slots.forEach((slot,ordinal)=>{table[slot]=ordinal+1;});
        command.writeBuffer(a.slotToOrdinal,0,table.buffer,0,table.byteLength);
      }
      if(active.length){
        const tuples=Uint32Array.from(active);
        command.writeBuffer(a.localLights,0,tuples.buffer,0,tuples.byteLength);
      }
      const data=new ArrayBuffer(WORLD_SOURCE_SETTINGS_BYTES),f=new Float32Array(data),u=new Uint32Array(data);
      // Phase is advanced only by a real submitted source-field update.
      // The renderer's attempted View frame counter may jump while GPU/asset
      // work is pending and cannot guarantee even source coverage.
      const sourceSequence=reset?0:(published!.sourceSequence+1)>>>0;
      u.set([a.capacity,sourceSequence,active.length,Number(input.solarEnabled)|(changed?2:0)],0);
      f.set(input.sunDirection,4);f[7]=input.sunCosHalfAngle;f[8]=input.sunTanAngularRadius;
      f[9]=Number(!!published&&published.epoch===epoch&&published.geometryRevision!==geometryRevision);
      f[10]=Number(input.physicalEpoch.hasMovingInstances===true);f[11]=a.workCapacity;
      const params=command.allocateTransientBufferAndLoad(data,GPUBufferUsage.UNIFORM);
      command.clearBuffer(a.work,0,32);
      const pp=p.select.value!,select=command.beginComputePass({label:"WorldSourceLighting/actual world source work"},408);
      select.setPipeline(pp);select.setBindGroup(0,this.device.createBindGroup({layout:pp.getBindGroupLayout(0),entries:[
        b(0,params),b(1,this.atlas.surfaces),b(3,this.atlas.dispatchArgs),b(4,a.field),b(5,a.work),b(6,a.priority),b(7,a.lastUse)
      ]}));select.dispatchWorkgroupsIndirect(this.atlas.dispatchArgs,0);select.end();
      dispatch("actual prioritized world angular anchors",p.request,[b(0,params),b(1,this.atlas.surfaces),b(3,a.field),b(4,a.work),b(5,a.rays),b(6,a.priority)],Math.ceil(a.workCapacity/64));
      dispatch("compact angular work",p.dispatch,[b(0,a.work),b(1,a.args)],1);
      // Current consumed source-light facts are independent of the much
      // slower indirect angular phase. The same direct owner resolves new
      // demand immediately (no duplicate material/geometry source probe).
      const direct=p.direct.value!,directPass=command.beginComputePass({label:"WorldSourceLighting/current consumed source direct"},408);
      directPass.setPipeline(direct);directPass.setBindGroup(0,this.device.createBindGroup({layout:direct.getBindGroupLayout(0),entries:[
        b(0,params),b(1,this.atlas.surfaces),b(2,a.work),b(3,a.direct),b(4,input.lights.buffer_data),b(5,a.localLights),b(6,a.shadowRays),
        ...(physical?[b(7,input.environment!.parameters)]:[]),
        ...(csm?[b(8,input.sunShadow!.constants),t(9,input.sunShadow!.atlas),t(10,this.compareSampler)]:[]),
        b(11,a.lastUse),b(12,this.atlas.dispatchArgs)
      ]}));directPass.dispatchWorkgroupsIndirect(this.atlas.dispatchArgs,0);directPass.end();
      dispatch("compact unresolved direct visibility",p.dispatch,[b(0,a.work),b(1,a.args)],1);
      if(!this.distance.encode(command,snapshot,a.shadowRays,a.hits,a.workCapacity,a.args,16))
        throw new Error("Actual world source shadow distance route unavailable");
      dispatch("resolve selected direct visibility from physical source support",p.shadow,[
        b(0,params),b(1,a.work),b(2,a.shadowRays),b(3,a.hits),b(4,a.direct),b(6,this.atlas.surfaces),b(7,this.atlas.hash)
      ],0,1,16);
      input.resolveShadowUnknown?.({rays:a.shadowRays,work:a.work,direct:a.direct,args:a.args,count:a.workCapacity});
      const currentScreenInput={...input,screenHistory:reset?undefined:input.screenHistory&&{...input.screenHistory,provisional:input.screenHistory.provisional||changed}};
      this.resolveAngularConnections(currentScreenInput,{rays:a.rays,hits:a.hits,work:a.work,args:a.args,count:a.workCapacity,field:a.field,params},input.resolveUnknown,sourceSequence+1);
      const receipt:PendingPublication={allocation:a,epoch,frame,sourceSequence,lightingEpoch:lightEpoch,geometryRevision,slots:slots.slice(),command};this.encoding=receipt;
      command.observeSubmission({
        submitted:()=>{if(this.encoding===receipt){this.published=receipt;this.encoding=null;}},
        aborted:()=>{if(this.encoding===receipt)this.encoding=null;},
        failed:()=>{if(this.encoding===receipt){this.published=null;this.encoding=null;}}
      });
    }
    command.diagnostics?.hostFact("transport.sourceCapacity",a.capacity);command.diagnostics?.hostFact("transport.sourcePhaseCapacity",a.workCapacity);
    command.diagnostics?.hostFact("transport.sourceAtlasBytes",this.atlas.byteLength);command.diagnostics?.hostFact("transport.sourceLightingBytes",a.byteLength);
    return{field:a.field};
  }
  /** One common real angular solver for world-source updates and necessary
   * uncovered primary probe demands. Same current HiZ, world geometry,
   * physical source radiance and precise residual, no duplicate world field. */
  resolveAngularConnections(input:WorldSourceLightingInput,work:Readonly<{rays:GPUBuffer;hits:GPUBuffer;work:GPUBuffer;args:GPUBuffer;count:number;field:GPUBuffer;params:GPUBuffer;viewField?:boolean;proposalInverse?:GPUBuffer}>,resolveUnknown?: (work:WorldSourceUnknownWork)=>void,usageEpoch=this.usageEpoch):void{
    const {command,snapshot}=input,p=this.currentPrograms,a=this.require(),sky=input.physical?input.environment?.ibl:input.lights.authoredIbl;
    if(!p||!sky||snapshot.command!==command||!this.readyState||!this.transfer?.valid||(work.viewField&&!work.proposalInverse))throw new Error("Current shared angular transport unavailable");
    this.transfer.observe(command);
    const b=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
    const t=(binding:number,resource:GPUTextureView|GPUSampler):GPUBindGroupEntry=>({binding,resource});
    const dispatch=(label:string,prog:Pipeline,entries:GPUBindGroupEntry[],scope:number)=>{
      const ps=prog.value!;const pass=command.beginComputePass({label},scope);
      pass.setPipeline(ps);pass.setBindGroup(0,this.device.createBindGroup({layout:ps.getBindGroupLayout(0),entries}));pass.dispatchWorkgroupsIndirect(work.args,0);pass.end();
    };
    if(input.hzb&&this.screen.ready){
      if(!this.screen.encode(command,{rays:work.rays,hits:work.hits,count:work.count,viewProjection:input.viewProjection,inverseViewProjection:input.inverseViewProjection,
        frameIndex:input.frameIndex,hzb:input.hzb,depth:input.depth,visibility:input.visibility,rt2:input.rt2,actualDispatch:{buffer:work.args,offset:0}}))throw new Error("Actual screen angular candidate unavailable");
      dispatch("World source/physical screen finite upper bound",p.screen,[b(0,work.params),b(1,work.work),b(2,work.rays),b(3,work.hits),b(4,a.slotToOrdinal)],408);
    }
    if(!this.distance.encode(command,snapshot,work.rays,work.hits,work.count,work.args,0))throw new Error("Actual shared world distance angular route unavailable");
    dispatch("World source/actual directional angular source integration",p.bounce,[b(0,work.params),b(1,work.work),b(2,work.rays),b(3,work.hits),b(4,this.atlas.materials),b(5,a.direct),b(6,a.field),b(8,this.atlas.surfaces),b(9,this.atlas.hash),t(10,sky.views.specular),t(11,sky.sampler),t(12,sky.views.dfg),t(13,this.transferView)],417);
    if(input.hzb&&this.screen.ready){
      // Actual current Native color/closure and the same already produced
      // physical Sun visibility are sampled at the confirmed screen endpoint.
      // A view-lit RGB is never interpreted as outgoing radiance.
      const sp=new ArrayBuffer(80),sf=new Float32Array(sp),su=new Uint32Array(sp);
      sf.set(input.inverseViewProjection,0);su.set([input.width,input.height,input.frameIndex,0],16);
      const viewParams=command.allocateTransientBufferAndLoad(sp,GPUBufferUsage.UNIFORM);
      const mask=input.physical&&input.sunMask;
      dispatch("World source/current raster actual material and direct",mask?p.screenSourceMask:p.screenSource,
        [b(0,work.params),b(1,work.work),b(2,work.rays),b(3,work.hits),b(4,input.lights.buffer_data),b(5,a.localLights),b(6,input.closurePool),b(7,viewParams),t(8,input.depth),t(9,input.rt0),t(10,input.rt1),t(11,input.rt2),t(12,input.visibility),b(13,a.slotToOrdinal),...(mask?[t(14,mask)]:[]),...(input.physical?[b(15,input.environment!.parameters)]:[])],417);
      const history=input.screenHistory;
      if(history){
        const hp=new ArrayBuffer(144),hf=new Float32Array(hp),hu=new Uint32Array(hp);
        hf.set(input.inverseViewProjection,0);hf.set(history.previousVP,16);hu.set([input.width,input.height,input.frameIndex,Number(history.provisional)],32);
        const priorParams=command.allocateTransientBufferAndLoad(hp,GPUBufferUsage.UNIFORM);
        dispatch("World source/current raster compatible directional prior",p.screenPrior,
          [b(0,work.params),b(1,work.work),b(2,work.rays),b(3,history.probes),b(4,history.subcells),b(5,history.field),b(6,input.closurePool),b(7,priorParams),t(8,input.depth),t(9,input.rt0),t(10,input.rt1),t(11,input.rt2),t(12,input.visibility),b(13,a.slotToOrdinal),t(14,sky.views.dfg),t(15,sky.sampler),t(16,this.transferView)],417);
      }
    }
    resolveUnknown?.({rays:work.rays,work:work.work,args:work.args,count:work.count,updatesWordOffset:8+3*work.count,usageEpoch});
    const usageParams=command.allocateTransientBufferAndLoad(Uint32Array.of(usageEpoch,0,0,0).buffer,GPUBufferUsage.UNIFORM);
    dispatch("World source/publish actual angular field",(work.viewField?p.publishView:p.publish),[b(0,work.work),b(1,work.rays),b(3,work.field),b(4,a.lastUse),b(5,usageParams),...(work.viewField?[b(6,work.proposalInverse!)]:[]),b(7,this.atlas.surfaces),b(8,this.atlas.hash)],408);
  }
  observe(command:GPUCommandContext):void{this.require().observe(command);this.atlas.observe(command);}
  destroy():void{
    if(this.stopped)return;this.stopped=true;this.readyState=false;
    this.transferLease?.release();this.transferLease=null;this.transfer=null;this.atlas.destroy();this.distance.destroy();const a=this.allocation;this.allocation=null;this.published=null;this.encoding=null;
    if(a)this.retireAllocation(a);
  }
  async retire():Promise<void>{
    const pending=this.pending;this.destroy();
    await pending?.catch(()=>undefined);await Promise.all([this.retiring,this.distance.retire()]);
  }
}

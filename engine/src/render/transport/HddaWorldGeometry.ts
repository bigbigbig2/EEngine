import type {GPUCommandContext} from "../../framegraph/GPUCommandContext.js";
import type {ResourceAccounting} from "../../gpu/ResourceAccounting.js";
import type {GpuVramGovernor} from "../../gpu/GpuVramGovernor.js";
import {PipelineCompilationPriority,PipelineCompilationQueue} from "../../gpu/PipelineCompilationQueue.js";
import {GpuGeometryDemandReadbackRingV1} from "../../gpu/GeometryDemandReadbackRing.js";
import {GPU_INSTANCE_FLAGS} from "../../gpu/GpuInstanceAbi.js";
import {GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES,GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES} from "../../gpu/GeometryQueryDirectory.js";
import {geometryQueryIndex,geometryQueryClusterGroup,GEOMETRY_QUERY_CLUSTER_BYTES,GEOMETRY_QUERY_GROUP_BYTES} from "../../assets/geometry-product/GeometryQueryProduct.js";
import {GiGpuOwner} from "../gi/GiGpuOwner.js";
import type {WorldSceneQuerySnapshot} from "../WorldSceneQuery.js";
import {HDDA_BOUNDS_WGSL,HDDA_INITIALIZE_WGSL,HDDA_CLEAR_DIRTY_WGSL,HDDA_DIRTY_TASKS_WGSL,HDDA_DIRTY_TASK_ARGS_WGSL,hddaGeometryRasterWgsl,HDDA_UNKNOWN_COARSE_WGSL,HDDA_DOMAIN_BYTES,HDDA_REGION_WORDS,HDDA_MICRO_WORDS,HDDA_CANDIDATE_WORDS} from "../../shaders/transport/hdda_geometry_raster.js";

const BAD=0xffffffff;
const F=GPU_INSTANCE_FLAGS;
const UNKNOWN=F.GeometryPending|F.WindAnimated|F.AuthoredSourceHeight|F.HasImpostor|F.ImpostorProxyFollower|F.ForceImpostor;
const TOPOLOGY_FLAGS=(F.Active|F.VirtualGeometry|F.Transparent|F.AlphaTested|F.DoubleSided|F.MirrorHandedness|UNKNOWN)>>>0;
const INITIAL_HASH=8192,INITIAL_COARSE=524288;
type Leaf={cluster:number;dir:number;row:number;count:number};
type GeometryPlan={
 tasks:Uint32Array<ArrayBuffer>;logical:Uint32Array<ArrayBuffer>;coverage:Uint32Array<ArrayBuffer>;
 flags:Uint32Array<ArrayBuffer>;geometryKeys:Uint32Array;physicalSlots:Uint32Array;leaseSerial:number;taskCapacityWords:number;
};
type Epoch=Readonly<{casterRevision:number;movingBounds?:Readonly<{min:readonly number[];max:readonly number[]}>|null;hasMovingInstances?:boolean}>;
const same=(a:Uint32Array,b:Uint32Array)=>a.length===b.length&&a.every((v,i)=>v===b[i]);
const identity=(slot:number,generation:number,asset:number)=>slot+"/"+generation+"/"+asset;
const finite=(a:readonly number[])=>a.length>=3&&a.slice(0,3).every(Number.isFinite);

// The CPU product directory is complete independently of streaming residency.
// Admit the actual original leaf envelope once, rather than repeatedly
// destroying the geometry cache as previously missing pages become available.
const leafCountCache=new WeakMap<object,Uint32Array>();
function allOriginalLeafCounts(descriptor:Parameters<typeof geometryQueryIndex>[0]):Uint32Array{
 const old=leafCountCache.get(descriptor);if(old)return old;
 const ix=geometryQueryIndex(descriptor),counts=new Uint32Array(ix.assetCount);
 for(let group=0;group<ix.groupCount;group++){
  const at=ix.groups+group*GEOMETRY_QUERY_GROUP_BYTES,asset=ix.view.getUint32(at+4,true),begin=ix.view.getUint32(at+8,true),n=ix.view.getUint32(at+12,true);
  for(let c=begin;c<begin+n;c++){if(ix.view.getUint32(ix.clusters+c*GEOMETRY_QUERY_CLUSTER_BYTES,true)===BAD)counts[asset]!++;}
 }
 leafCountCache.set(descriptor,counts);return counts;
}
/** Retain actual original leaf rows only. A partial/missing/LOD asset stays an
 * unknown bound, even when some of its leaf triangles happen to be available.
 * Logical cluster order is independent of the current directory address. */
function makePlan(snapshot:WorldSceneQuerySnapshot):GeometryPlan{
 const g=snapshot.generation!,s=g.source,assets=new Map<string,Leaf[]>(),invalid=new Set<string>(),expected=new Map<string,number>();
 const potential=new Map<string,number>();
 for(const product of g.products){const leaves=allOriginalLeafCounts(product.descriptor);for(let local=0;local<leaves.length;local++)potential.set(identity(product.productTableSlot,product.productGeneration,product.assetReferenceBegin+local),leaves[local]!);}
 let dirBytes=0;
 for(const lease of g.leases){
  const cut=lease.cut,ix=geometryQueryIndex(cut.descriptor);
  const assetRecords=new DataView(cut.descriptor.assetRecords.buffer,cut.descriptor.assetRecords.byteOffset,cut.descriptor.assetRecords.byteLength);
  const missing=new Set((cut.missingGroups??[]).map(group=>ix.view.getUint32(ix.groups+group*GEOMETRY_QUERY_GROUP_BYTES+4,true)));
  let begin=0;
  for(const segment of lease.segments){
   const rows=(segment.queryTrianglePrefixWordOffset*4-GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES)/GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES;
   if(!Number.isInteger(rows)||rows<0||begin+rows>cut.clusters.length||segment.queryAssets.length!==ix.assetCount)
    throw new Error("HDDAGI retained geometry directory disagrees with exact cut");
   for(let local=0;local<segment.queryAssets.length;local++){
    const id=identity(lease.productTableSlot,lease.productGeneration,lease.assetReferenceBegin+local);
    const asset=segment.queryAssets[local]!,demand=cut.assets[local];
    if(!demand?.active||demand.domain!==null||missing.has(local)||asset.cutBegin+asset.cutCount>rows){invalid.add(id);continue;}
    const sourceTriangles=assetRecords.getUint32(local*128+104,true);
    if(expected.has(id)&&expected.get(id)!==sourceTriangles){invalid.add(id);continue;}
    expected.set(id,sourceTriangles);
    const list=assets.get(id)??[];let triangleCount=0;
    for(let row=asset.cutBegin;row<asset.cutBegin+asset.cutCount;row++){
     const cluster=cut.clusters[begin+row]!,at=ix.clusters+cluster*GEOMETRY_QUERY_CLUSTER_BYTES;
     const group=ix.groups+geometryQueryClusterGroup(ix,cluster)*GEOMETRY_QUERY_GROUP_BYTES;
     const n=ix.view.getUint32(at+4,true)&65535;
     if(ix.view.getUint32(at,true)!==BAD||n<1||n>128||ix.view.getUint32(group+4,true)!==local){invalid.add(id);continue;}
     triangleCount+=n;list.push({cluster,dir:dirBytes/4,row,count:n});
    }
    if(triangleCount!==asset.primitiveCount)invalid.add(id);
    if(list.length)assets.set(id,list);
   }
   begin+=rows;dirBytes+=segment.metadata.size;
  }
  if(begin!==cut.clusters.length)throw new Error("HDDAGI incomplete retained geometry directory");
 }
 for(const [id,list] of assets){
  list.sort((a,b)=>a.cluster-b.cluster);
  if(invalid.has(id)||list.reduce((n,r)=>n+r.count,0)!==expected.get(id)||list.some((r,i)=>i>0&&r.cluster===list[i-1]!.cluster))assets.delete(id);
 }
 const coverage=new Uint32Array(s.count),flags=Uint32Array.from(s.instanceFlags,f=>(f&TOPOLOGY_FLAGS)>>>0),tasks:number[]=[0],logical:number[]=[];
 let potentialRows=0;
 for(let ordinal=0;ordinal<s.count;ordinal++){
  const f=flags[ordinal]!;
  if((f&F.Active)===0)continue;
  const at=ordinal*3,id=identity(s.geometryKeys[at]!,s.geometryKeys[at+1]!,s.geometryKeys[at+2]!),ls=assets.get(id);
  if((f&F.VirtualGeometry)!==0)potentialRows+=potential.get(id)??0;
  if((f&F.VirtualGeometry)===0||(f&UNKNOWN)!==0||!ls?.length){coverage[ordinal]=3;continue;}
  coverage[ordinal]=1;
  for(const r of ls){tasks.push(ordinal,r.dir,r.row,r.count);logical.push(ordinal,r.cluster,r.count);tasks[0]!++;}
 }
 if(tasks[0]!>0x1ffffff)throw new RangeError("HDDAGI raw original-triangle address exceeds u32");
 const taskCapacityWords=Math.max(tasks.length,1+4*potentialRows);
 if(!Number.isSafeInteger(taskCapacityWords)||potentialRows>0x1ffffff)throw new RangeError("HDDAGI complete original leaf task envelope exceeds u32 source identity");
 return{tasks:Uint32Array.from(tasks),logical:Uint32Array.from(logical),coverage,flags,geometryKeys:s.geometryKeys.slice(),physicalSlots:s.physicalSlots.slice(),leaseSerial:g.serial,taskCapacityWords};
}
function planMatchesSource(plan:GeometryPlan,snapshot:WorldSceneQuerySnapshot):boolean{
 const s=snapshot.generation!.source;
 return plan.leaseSerial===snapshot.generation!.serial&&plan.flags.length===s.instanceFlags.length&&plan.flags.every((f,i)=>f===((s.instanceFlags[i]!&TOPOLOGY_FLAGS)>>>0))&&same(plan.geometryKeys,s.geometryKeys)&&same(plan.physicalSlots,s.physicalSlots);
}
function sameIdentity(a:GeometryPlan,b:GeometryPlan):boolean{
 return same(a.logical,b.logical)&&same(a.coverage,b.coverage)&&same(a.flags,b.flags)&&same(a.geometryKeys,b.geometryKeys)&&same(a.physicalSlots,b.physicalSlots);
}

type Programs=Readonly<{bounds:GPUComputePipeline;domain:GPUComputePipeline;initialize:GPUComputePipeline;raster:GPUComputePipeline;unknown:GPUComputePipeline;clearDirty:GPUComputePipeline;dirtyTasks:GPUComputePipeline;dirtyArgs:GPUComputePipeline}>;
const programCache=new WeakMap<GPUDevice,Map<number,Promise<Programs>>>();
function compile(device:GPUDevice,banks:number):Promise<Programs>{
 let byBank=programCache.get(device);if(!byBank){byBank=new Map();programCache.set(device,byBank);}
 const old=byBank.get(banks);if(old)return old;
 const queue=PipelineCompilationQueue.forDevice(device);
 const mod=(label:string,code:string)=>device.createShaderModule({label:"HDDAGI/"+label,code});
 const entry=(label:string,module:GPUShaderModule,entryPoint="main")=>queue.run(()=>device.createComputePipelineAsync({label:"HDDAGI/"+label,layout:"auto",compute:{module,entryPoint}}),"HDDAGI/"+label,PipelineCompilationPriority.Normal);
 const b=mod("Actual scene bounds",HDDA_BOUNDS_WGSL);
 const pending=Promise.all([
  entry("Actual bounds reduction",b,"boundsReduce"),entry("Actual domain",b,"finalizeDomain"),
  entry("Initialize unique sparse geometry",mod("Initialize",HDDA_INITIALIZE_WGSL)),
  entry("Single actual micro geometry raster",mod("Micro raster",hddaGeometryRasterWgsl(banks))),
  entry("Independent unknown coarse bounds",mod("Unknown bounds",HDDA_UNKNOWN_COARSE_WGSL)),
  entry("Invalidate actual moving regions",mod("Dirty regions",HDDA_CLEAR_DIRTY_WGSL)),
  entry("Actual dirty retained task IDs",mod("Dirty tasks",HDDA_DIRTY_TASKS_WGSL)),
  entry("Actual dirty indirect dispatch",mod("Dirty task args",HDDA_DIRTY_TASK_ARGS_WGSL))
 ]).then(([bounds,domain,initialize,raster,unknown,clearDirty,dirtyTasks,dirtyArgs])=>({bounds,domain,initialize,raster,unknown,clearDirty,dirtyTasks,dirtyArgs}));
 byBank.set(banks,pending);void pending.catch(()=>byBank!.delete(banks));return pending;
}
const size=(bytes:number)=>Math.max(16,Math.ceil(bytes/4)*4);
const bufferSizes=(hash:number,coarse:number,taskWords:number,ordinals:number)=>[
 HDDA_DOMAIN_BYTES,32,hash*4,hash*HDDA_REGION_WORDS*4,coarse*HDDA_MICRO_WORDS*4,
 coarse*4,coarse*HDDA_CANDIDATE_WORDS*4,coarse*16,(coarse+4)*4,(4+8*ordinals)*4,taskWords*4,ordinals*4,(4+Math.ceil((taskWords-1)/4))*4,16
].map(size);
class GeometryAllocation extends GiGpuOwner{
 readonly domain:GPUBuffer;readonly extrema:GPUBuffer;readonly keys:GPUBuffer;readonly regionData:GPUBuffer;readonly microRecords:GPUBuffer;
 readonly coarseFaces:GPUBuffer;readonly candidateFaces:GPUBuffer;readonly coarseCells:GPUBuffer;readonly dirtySlots:GPUBuffer;readonly unresolvedBounds:GPUBuffer;readonly dirtyTaskIds:GPUBuffer;readonly dirtyTaskArgs:GPUBuffer;readonly tasks:GPUBuffer;readonly coverage:GPUBuffer;
 constructor(device:GPUDevice,accounting:ResourceAccounting|undefined,readonly hashCapacity:number,readonly coarseCapacity:number,readonly taskWords:number,readonly ordinalCapacity:number){
  super(device,"Transport/HDDAGI sparse original geometry",bufferSizes(hashCapacity,coarseCapacity,taskWords,ordinalCapacity).reduce((a,b)=>a+b,0),accounting);
  const S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
  try{
   this.domain=this.allocate("actual world grid domain",HDDA_DOMAIN_BYTES,S|GPUBufferUsage.UNIFORM);
   this.extrema=this.allocate("actual world extrema",32,S);
   this.keys=this.allocate("sparse region hash",hashCapacity*4,S);
   this.regionData=this.allocate("8^3 unique region occupancy and directory",hashCapacity*HDDA_REGION_WORDS*4,S);
   this.microRecords=this.allocate("actual unique coarse hash and 4^3 micro masks",coarseCapacity*HDDA_MICRO_WORDS*4,S);
   this.coarseFaces=this.allocate("actual coarse facing mask",coarseCapacity*4,S);
   this.candidateFaces=this.allocate("actual original triangle face candidates",coarseCapacity*HDDA_CANDIDATE_WORDS*4,S);
   this.coarseCells=this.allocate("actual unique coarse hash addresses",coarseCapacity*16,S);
   this.dirtySlots=this.allocate("actual removed coarse slot addresses",(coarseCapacity+4)*4,S);
   this.unresolvedBounds=this.allocate("actual unresolved original instance bounds",(4+8*ordinalCapacity)*4,S);
   this.tasks=this.allocate("deterministic retained original leaf rows",taskWords*4,S);
   this.coverage=this.allocate("actual unsupported source identity flags",ordinalCapacity*4,S);
   this.dirtyTaskIds=this.allocate("actual dirty canonical task indices",(4+Math.ceil((taskWords-1)/4))*4,S);
   this.dirtyTaskArgs=this.allocate("actual dirty canonical task dispatch",16,S|GPUBufferUsage.INDIRECT);
  }catch(error){void this.retire();throw error;}
 }
}
type DomainEvidence=Readonly<{origin:readonly number[];cell:number;dimensions:readonly number[];errorFlags:number;coarseCount:number;regionCount:number;unresolvedCount:number;unresolvedOverflow:number;serial:number;allocationVersion:number}>;
type Publication=Readonly<{allocation:GeometryAllocation;plan:GeometryPlan;revision:number;casterRevision:number;serial:number;generation:number;full:boolean;dirty:Int32Array<ArrayBuffer>}>;
const b=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
/** Scene-owned sparse geometry. No view, radiance, Native material or probe
 * resources here. Region reservations and original primitive addresses survive
 * rigid updates when the underlying retained leaf identity is unchanged. */
export class HddaWorldGeometry{
 private allocation:GeometryAllocation|null=null;private programs:Programs|null=null;private compiling:Promise<void>|null=null;
 private pending:Promise<void>|null=null;private failure:unknown=null;private stopped=false;
 private retired=Promise.resolve();private bankCount=0;
 private plan:GeometryPlan|null=null;private prepared:GPUCommandContext|null=null;
 private published:Publication|null=null;private encoding:{command:GPUCommandContext;publication:Publication}|null=null;
 private readback:GpuGeometryDemandReadbackRingV1|null=null;
 private readbackMeta=new Map<number,{allocation:GeometryAllocation;allocationVersion:number;domainVersion:number;full:boolean}>();
 private readbackSequence=0;private lastEvidence:DomainEvidence|null=null;
 private allocationEpoch=0;private generation=0;private domainEpoch=0;private forceFull=false;
 constructor(private readonly device:GPUDevice,private readonly accounting?:ResourceAccounting,private readonly governor?:GpuVramGovernor,private readonly wakeup?:()=>void){void device.lost.then(()=>this.destroy());}
 private require():GeometryAllocation{if(!this.allocation?.valid)throw new Error("HDDAGI geometry unavailable");return this.allocation;}
 get error(){return this.failure;}
 get pendingWork():Promise<void>|null{return this.pending??this.compiling;}
 get byteLength(){return this.allocation?.byteLength??0;}
 get geometryGeneration(){return this.encoding?.publication.generation??this.published?.generation??0;}
 get allocationVersion(){return this.allocationEpoch;}
 get epoch(){return this.geometryGeneration;}
 get fullRebuild(){return this.encoding?.publication.full??false;}
 get dirtyRegion(){return this.encoding?.publication.dirty.slice()??new Int32Array(8);}
 get domainEvidence(){return this.lastEvidence;}
 get evidence(){return this.lastEvidence;}
 get domain(){return this.require().domain;}
 get keys(){return this.require().keys;}
 get regionData(){return this.require().regionData;}
 get microRecords(){return this.require().microRecords;}
 get coarseFaces(){return this.require().coarseFaces;}
 get candidateFaces(){return this.require().candidateFaces;}
 get coarseCells(){return this.require().coarseCells;}
 get dirtySlots(){return this.require().dirtySlots;}
 get unresolvedBounds(){return this.require().unresolvedBounds;}
 get tasks(){return this.require().tasks;}
 get hashCapacity(){return this.require().hashCapacity;}
 get coarseCapacity(){return this.require().coarseCapacity;}
 get taskCount(){return this.plan?.tasks[0]??0;}
 observe(command:GPUCommandContext){this.require().observe(command);}
 private release(a:GeometryAllocation){this.retired=Promise.all([this.retired,a.retire()]).then(()=>undefined);}
 private startAllocation(hash:number,coarse:number,words:number,ordinals:number):void{
  const sizes=bufferSizes(hash,coarse,words,ordinals),bytes=sizes.reduce((a,b)=>a+b,0);
  const max=Math.min(this.device.limits.maxStorageBufferBindingSize,this.device.limits.maxBufferSize);
  if(sizes.some(n=>!Number.isSafeInteger(n)||n>max)){this.failure=new RangeError("HDDAGI actual demanded allocation exceeds device buffer limits");return;}
  const old=this.allocation;
  if(this.governor&&bytes>this.governor.transportAvailableBytes+(old?.byteLength??0)){
   this.failure=new RangeError("HDDAGI actual demanded allocation exceeds scene transport capacity");return;
  }
  if(old){this.allocation=null;this.published=null;this.lastEvidence=null;this.release(old);}
  const create=async()=>new GeometryAllocation(this.device,this.accounting,hash,coarse,words,ordinals);
  const pending=this.retired.then(()=>this.governor?this.governor.createTransportOwner(bytes,create):create()).then(a=>{
   if(this.stopped){this.release(a);return;}
   this.allocation=a;this.allocationEpoch++;this.forceFull=true;this.prepared=null;
  });
  this.pending=pending.then(()=>undefined,e=>{if(!this.stopped)this.failure=e;}).finally(()=>{this.pending=null;this.wakeup?.();});
 }
 prepare(snapshot:WorldSceneQuerySnapshot):boolean{
  if(this.stopped||this.failure||!snapshot.generation||!snapshot.query||!snapshot.epochsConsistent||snapshot.command.device!==this.device)return false;
  const geo=snapshot.query.geometryAttributeResources;
  if(!geo||geo.bankCount<1)return false;
  if(this.device.limits.maxStorageBuffersPerShaderStage<geo.bankCount+12||
     this.device.limits.maxComputeInvocationsPerWorkgroup<128){
   this.failure=new Error("HDDAGI conservative geometry construction exceeds this device's actual storage/workgroup support");return false;
  }
  if(this.bankCount!==geo.bankCount||!this.programs){
   if(!this.compiling){this.bankCount=geo.bankCount;this.programs=null;this.compiling=compile(this.device,this.bankCount).then(p=>{if(!this.stopped)this.programs=p;},e=>{this.failure=e;}).finally(()=>{this.compiling=null;this.wakeup?.();});}
   return false;
  }
  if(this.prepared===snapshot.command&&this.plan&&this.allocation?.valid)return true;
  if(this.encoding&&this.encoding.command!==snapshot.command)return false;
  if(!this.plan||!planMatchesSource(this.plan,snapshot))this.plan=makePlan(snapshot);
  const words=Math.max(1+4*INITIAL_COARSE,this.plan.taskCapacityWords),ordinals=Math.max(4,snapshot.generation.source.count);
  const a=this.allocation;
  if(!a?.valid||a.taskWords<words||a.ordinalCapacity<ordinals){
   if(!this.pending)this.startAllocation(INITIAL_HASH,INITIAL_COARSE,Math.max(words,a?.taskWords??0),Math.max(ordinals,a?.ordinalCapacity??0));
   return false;
  }
  this.prepared=snapshot.command;return true;
 }
 /** Dirty conversion uses the actual GPU-published domain, never camera bounds.
  * Expand one region for shared boundary coverage. Outside or absent actual
  * domain means a full rebuilt domain rather than clipped geometry. */
 private dirtyFor(epoch:Epoch):Int32Array<ArrayBuffer>|null{
  const e=this.lastEvidence,d=epoch.movingBounds;
  if(!e||e.allocationVersion!==this.allocationEpoch||e.errorFlags!==0||!d||!finite(d.min)||!finite(d.max)||d.min.slice(0,3).some((n,i)=>n>d.max[i]!))return null;
  const span=e.cell*8;if(!(span>0)||e.dimensions.some(n=>n<=0))return null;
  const result=new Int32Array(8);result[3]=1;
  for(let axis=0;axis<3;axis++){
   const lo=e.origin[axis]!,extent=e.dimensions[axis]!,hi=lo+span*extent;
   if(d.min[axis]!<lo||d.max[axis]!>=hi)return null;
   result[axis]=Math.max(0,Math.floor((d.min[axis]!-lo)/span)-1);
   result[4+axis]=Math.min(extent-1,Math.floor((d.max[axis]!-lo)/span)+1);
  }
  return result;
 }
 private observeDemand(command:GPUCommandContext,a:GeometryAllocation,full:boolean):void{
  const ring=this.readback??=new GpuGeometryDemandReadbackRingV1({device:this.device,bytesPerSlot:HDDA_DOMAIN_BYTES+16});
  const serial=++this.readbackSequence;
  const slot=ring.encodeRegions(command.gpu_encoder,serial,[{source:a.domain,sourceOffset:0,byteLength:HDDA_DOMAIN_BYTES},{source:a.unresolvedBounds,sourceOffset:0,byteLength:16}]);if(slot===undefined)return;
  this.readbackMeta.set(serial,{allocation:a,allocationVersion:this.allocationEpoch,domainVersion:this.domainEpoch,full});
  const cancel=()=>{ring.cancel(slot);this.readbackMeta.delete(serial);};
  command.observeSubmission({submitted:fence=>{
   if(this.stopped){cancel();return;}ring.commit(slot);
   void fence.then(()=>this.stopped?[]:ring.poll(serial+1)).then(rows=>{
    if(this.stopped)return;
    for(const row of rows){try{
     const meta=this.readbackMeta.get(row.frameIndex);this.readbackMeta.delete(row.frameIndex);
     if(!meta||meta.allocation!==this.allocation||meta.allocationVersion!==this.allocationEpoch||meta.domainVersion!==this.domainEpoch||row.frameIndex<=(this.lastEvidence?.serial??0))continue;
     const u=new Uint32Array(row.bytes),f=new Float32Array(row.bytes);
     const ev:DomainEvidence={origin:Array.from(f.subarray(0,3)),cell:f[3]!,dimensions:Array.from(u.subarray(4,7)),errorFlags:u[8]!,coarseCount:u[9]!,regionCount:u[10]!,unresolvedCount:u[12]!,unresolvedOverflow:u[13]!,serial:row.frameIndex,allocationVersion:meta.allocationVersion};
     this.lastEvidence=ev;this.wakeup?.();
     // A real allocation or coverage fault is an explicit failed candidate,
     // never a reason to loop complete builds or silently increase memory.
     if(ev.errorFlags!==0||ev.unresolvedOverflow!==0){
      this.failure=new Error("HDDAGI geometry publication failed: flags="+ev.errorFlags+", actual coarse="+ev.coarseCount+"/"+a.coarseCapacity+", actual regions="+ev.regionCount+"/"+a.hashCapacity+", unresolved="+ev.unresolvedCount+", failed unresolved bounds="+ev.unresolvedOverflow);
      this.wakeup?.();
     }    }finally{ring.release(row.slotIndex);}}
   },error=>{if(!this.stopped){this.failure=error;this.wakeup?.();}});
  },aborted:cancel,failed:cancel});
 }
 encode(command:GPUCommandContext,snapshot:WorldSceneQuerySnapshot,physicalEpoch:Epoch,_frameIndex:number):boolean{
  if(command!==snapshot.command||command.closed||!this.prepare(snapshot)||!this.plan||!this.programs||!this.allocation||!snapshot.generation||!snapshot.query)return false;
  if(this.encoding?.command===command)return true;if(this.encoding)return false;
  const a=this.allocation,p=this.programs,g=snapshot.generation,geo=snapshot.query.geometryAttributeResources!,plan=this.plan,previous=this.published;
  const changed=!previous||previous.revision!==snapshot.epochs.geometryRevision||previous.casterRevision!==physicalEpoch.casterRevision;
  let full=this.forceFull||!previous||previous.allocation!==a||!sameIdentity(previous.plan,plan);
  let dirty:Int32Array<ArrayBuffer>|null=null;
  if(changed&&!full){
   // Do not continually rebase a moving scene before the previous full
   // GPU domain has been observed. Such a loop would never acquire a
   // usable domain identity. A not-yet-ready result remains unavailable.
   if(!this.lastEvidence&&Array.from(this.readbackMeta.values()).some(m=>m.allocation===a&&m.domainVersion===this.domainEpoch))return false;
   // A geometry transform delta without a swept bound is not partially
   // reconstructible; the world domain may have expanded.
   dirty=this.dirtyFor(physicalEpoch);if(!dirty)full=true;
  }
  const geometryChanged=full||changed;
  this.observe(command);snapshot.query.observe(command);
  if(!previous||previous.allocation!==a||!same(previous.plan.tasks,plan.tasks)){
   command.writeBuffer(a.tasks,0,plan.tasks.buffer,plan.tasks.byteOffset,plan.tasks.byteLength);
  }
  if(!previous||previous.allocation!==a||!same(previous.plan.coverage,plan.coverage)){
   if(plan.coverage.byteLength)command.writeBuffer(a.coverage,0,plan.coverage.buffer,plan.coverage.byteOffset,plan.coverage.byteLength);
  }
  const dirtyWords=full?new Int32Array(8):(dirty??new Int32Array(8));
  if(geometryChanged){
   const max=this.device.limits.maxComputeWorkgroupsPerDimension;
   const dispatch=(label:string,pipeline:GPUComputePipeline,entries:GPUBindGroupEntry[],groups:number,twoDimensional=false,indirect?:GPUBuffer)=>{
    if(groups===0&&!indirect)return;
    if(!indirect&&!twoDimensional&&groups>max)throw new RangeError("HDDAGI linear dispatch exceeds actual limits");
    const x=Math.min(Math.max(groups,1),max),y=Math.ceil(groups/x);if(y>max)throw new RangeError("HDDAGI dispatch exceeds actual limits");
    const pass=command.beginComputePass({label:"HDDAGI/"+label},415);
    pass.setPipeline(pipeline);pass.setBindGroup(0,this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries}));
    if(indirect)pass.dispatchWorkgroupsIndirect(indirect,0);else pass.dispatchWorkgroups(x,y);pass.end();
   };
   const d=command.allocateTransientBufferAndLoad(dirtyWords.buffer,GPUBufferUsage.UNIFORM);
   if(full){
    this.domainEpoch++;this.lastEvidence=null;
    dispatch("Initialize bounded unique world hash",p.initialize,[b(0,a.domain),b(1,a.keys),b(2,a.regionData),b(3,a.microRecords),b(4,a.coarseFaces),b(5,a.candidateFaces),b(6,a.coarseCells),b(7,a.dirtySlots)],Math.ceil(Math.max(a.hashCapacity,a.coarseCapacity)/64));
    const values=Uint32Array.of(BAD,BAD,BAD,0,0,0,0,0);
    command.writeBuffer(a.extrema,0,values.buffer,0,values.byteLength);
    dispatch("Actual global geometry bounds",p.bounds,[b(0,a.extrema),b(1,geo.sourceSnapshot),b(2,g.transforms.bounds)],Math.ceil(g.source.count/64));
    dispatch("Publish actual world domain",p.domain,[b(0,a.extrema),b(3,a.domain)],1);
   }else{
    command.clearBuffer(a.dirtySlots,0,16);
    dispatch("Remove actual swept geometry regions",p.clearDirty,[b(0,a.domain),b(1,a.keys),b(2,a.regionData),b(3,a.microRecords),b(4,a.coarseFaces),b(5,a.candidateFaces),b(6,a.coarseCells),b(7,d),b(8,a.dirtySlots)],Math.ceil(a.hashCapacity/64));
   }
   const actual=[...geo.banks.map((buffer,i)=>b(i,buffer)),b(4,geo.directories),b(5,geo.transforms),b(6,geo.sourceSnapshot),b(7,a.tasks),b(8,a.keys),b(9,a.regionData),b(10,a.domain),b(11,a.microRecords),b(12,a.coarseFaces),b(13,a.candidateFaces),b(14,d),b(15,a.coarseCells),b(16,a.dirtyTaskIds)];
   const unknown=[b(0,a.domain),b(1,geo.sourceSnapshot),b(2,g.transforms.bounds),b(3,a.coverage),b(4,a.unresolvedBounds)];
   if(full){
    dispatch("Single actual triangle micro and coarse occupancy",p.raster,actual,plan.tasks[0]!,true);
   }else{
    command.clearBuffer(a.dirtyTaskIds,0,16);
    dispatch("Compact actual dirty canonical task IDs",p.dirtyTasks,[b(0,a.domain),b(1,a.tasks),b(2,g.transforms.bounds),b(3,d),b(4,a.dirtyTaskIds)],Math.ceil(plan.tasks[0]!/64));
    dispatch("Publish actual dirty task dispatch",p.dirtyArgs,[b(0,a.dirtyTaskIds),b(1,a.dirtyTaskArgs)],1);
    dispatch("Only actual dirty original micro triangles",p.raster,actual,0,true,a.dirtyTaskArgs);
   }
   command.clearBuffer(a.unresolvedBounds,0,16);
   dispatch("Actual unresolved compact instance bounds",p.unknown,unknown,Math.ceil(g.source.count/64));   this.observeDemand(command,a,full);
  }
  const publication:Publication={allocation:a,plan,revision:snapshot.epochs.geometryRevision,casterRevision:physicalEpoch.casterRevision,serial:snapshot.frameSerial,generation:geometryChanged?++this.generation:previous!.generation,full:full&&geometryChanged,dirty:dirtyWords};
  const pending={command,publication};this.encoding=pending;
  if(geometryChanged)this.forceFull=false;
  command.observeSubmission({submitted:()=>{
   if(this.encoding===pending){this.published=publication;this.encoding=null;}
  },aborted:()=>{if(this.encoding===pending){this.encoding=null;this.forceFull=true;this.prepared=null;}},failed:()=>{
   if(this.encoding===pending){this.encoding=null;this.published=null;this.forceFull=true;this.prepared=null;this.lastEvidence=null;}
  }});
  return true;
 }
 destroy():void{
  if(this.stopped)return;this.stopped=true;this.readback?.destroy();this.readback=null;this.readbackMeta.clear();
  const a=this.allocation;this.allocation=null;this.published=null;this.encoding=null;this.programs=null;
  if(a)this.release(a);
 }
 async retire():Promise<void>{const pending=this.pending;this.destroy();await Promise.all([pending,this.retired]);await this.retired;}
}

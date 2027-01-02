import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GpuVramGovernor } from "../../gpu/GpuVramGovernor.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES, GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES } from "../../gpu/GeometryQueryDirectory.js";
import { geometryQueryIndex, GEOMETRY_QUERY_CLUSTER_BYTES } from "../../assets/geometry-product/GeometryQueryProduct.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import { WORLD_PROBE_LIMIT, WORLD_PROBE_FINE_CELLS, WORLD_PROBE_GRID_HEADER, WORLD_PROBE_STATE_BYTES, WORLD_PROBE_BUILD_WGSL, WORLD_PROBE_SPATIAL_WORDS, WORLD_PROBE_STATE_OFFSET_WORDS, WORLD_PROBE_RECORD_OFFSET_WORDS, WORLD_PROBE_DATA_BYTES, WORLD_PROBE_RECORD_BYTES, WORLD_PROBE_DIRECTORY_CELLS, WORLD_PROBE_CORNER_FLAGS, worldProbeRasterWgsl } from "../../shaders/transport/world_probe_spatial.js";

const BAD=0xffffffff;
const DYNAMIC=GPU_INSTANCE_FLAGS.DynamicShadowCaster|GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.WindAnimated;
const UNKNOWN=GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.AuthoredSourceHeight;
type Leaf={dir:number;row:number;count:number};
type Assets=Map<string,Leaf[]>;
type Plan={coverage:Uint32Array<ArrayBuffer>;staticTasks:Uint32Array<ArrayBuffer>;dynamicTasks:Uint32Array<ArrayBuffer>;flags:Uint32Array;geometryKeys:Uint32Array;physicalSlots:Uint32Array;revision:number};
type Epoch=Readonly<{casterRevision:number;movingBounds?:Readonly<{min:readonly number[];max:readonly number[]}>|null;hasMovingInstances?:boolean}>;
const key=(slot:number,gen:number,ref:number)=>slot+"/"+gen+"/"+ref;
const same=(a:Uint32Array,b:Uint32Array)=>a.length===b.length&&a.every((v,i)=>v===b[i]);
function completeAssets(snapshot:WorldSceneQuerySnapshot):Assets{
 const g=snapshot.generation!,assets:Assets=new Map(),invalid=new Set<string>();
 let dirBytes=0;
 for(const lease of g.leases){
  const cut=lease.cut,index=geometryQueryIndex(cut.descriptor);
  const missing=new Set((cut.missingGroups??[]).map(group=>index.view.getUint32(index.groups+group*64+4,true)));
  let begin=0;
  for(const segment of lease.segments){
   const count=(segment.queryTrianglePrefixWordOffset*4-GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES)/GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES;
   if(!Number.isInteger(count)||count<0||begin+count>cut.clusters.length)throw new Error("Probe spatial disagrees with retained geometry directory");
   for(let local=0;local<segment.queryAssets.length;local++){
    const asset=segment.queryAssets[local]!,demand=cut.assets[local],id=key(lease.productTableSlot,lease.productGeneration,lease.assetReferenceBegin+local);
    if(!demand?.active||demand.domain!==null||missing.has(local)){invalid.add(id);continue;}
    const list=assets.get(id)??[];
    for(let row=asset.cutBegin;row<asset.cutBegin+asset.cutCount;row++){
     const cluster=cut.clusters[begin+row]!;
     if(index.view.getUint32(index.clusters+cluster*GEOMETRY_QUERY_CLUSTER_BYTES,true)!==BAD){invalid.add(id);continue;}
     const n=index.view.getUint32(index.clusters+cluster*GEOMETRY_QUERY_CLUSTER_BYTES+4,true)&65535;
     if(n===0||n>128){invalid.add(id);continue;}
     list.push({dir:dirBytes/4,row,count:n});
    }
    if(list.length)assets.set(id,list);
   }
   begin+=count;dirBytes+=segment.metadata.size;
  }
 }
 for(const id of invalid)assets.delete(id);
 return assets;
}
function makePlan(snapshot:WorldSceneQuerySnapshot,assets:Assets,moved:Set<number>):Plan{
 const s=snapshot.generation!.source,coverage=new Uint32Array(s.count),flags=Uint32Array.from(s.instanceFlags);
 const st:number[]=[0],dy:number[]=[0];
 for(let i=0;i<s.count;i++){
  const f=flags[i]!;
  if((f&GPU_INSTANCE_FLAGS.Active)===0)continue;
  if((f&DYNAMIC)!==0)moved.add(i);
  const dynamic=moved.has(i);
  const at=i*3,ls=assets.get(key(s.geometryKeys[at]!,s.geometryKeys[at+1]!,s.geometryKeys[at+2]!));
  if((f&GPU_INSTANCE_FLAGS.VirtualGeometry)===0||(f&UNKNOWN)!==0||!ls?.length){coverage[i]=dynamic?4:3;continue;}
  coverage[i]=dynamic?2:1;
  const list=dynamic?dy:st;
  for(const leaf of ls){list.push(i,leaf.dir,leaf.row,leaf.count);list[0]!++;}
 }
 return{staticTasks:Uint32Array.from(st),dynamicTasks:Uint32Array.from(dy),coverage,flags,geometryKeys:s.geometryKeys.slice(),physicalSlots:s.physicalSlots.slice(),revision:snapshot.epochs.geometryRevision};
}
type Programs=Readonly<{bounds:GPUComputePipeline;domain:GPUComputePipeline;unknown:GPUComputePipeline;raster:GPUComputePipeline;sweep:GPUComputePipeline;
 clearDynamic:GPUComputePipeline;markCorners:GPUComputePipeline;recycle:GPUComputePipeline;enumerateFree:GPUComputePipeline;assignSparse:GPUComputePipeline;clearNew:GPUComputePipeline}>;
const programCache=new WeakMap<GPUDevice,Map<number,Promise<Programs>>>();
function compile(device:GPUDevice,banks:number):Promise<Programs>{
 let m=programCache.get(device);if(!m){m=new Map();programCache.set(device,m);}
 const old=m.get(banks);if(old)return old;
 const queue=PipelineCompilationQueue.forDevice(device);
 const b=device.createShaderModule({label:"WorldProbeSpatial/domain and geometry visibility",code:WORLD_PROBE_BUILD_WGSL});
 const g=device.createShaderModule({label:"WorldProbeSpatial/retained triangle SAT",code:worldProbeRasterWgsl(banks)});
 const p=(module:GPUShaderModule,entryPoint:string)=>queue.run(()=>device.createComputePipelineAsync({label:"WorldProbeSpatial/"+entryPoint,layout:"auto",compute:{module,entryPoint}}),"WorldProbeSpatial/"+entryPoint,PipelineCompilationPriority.Normal);
 const all=Promise.all([p(b,"bounds_reduce"),p(b,"domain"),p(b,"unknown_bounds"),p(g,"raster"),p(b,"sweep"),p(b,"clear_dynamic"),p(b,"mark_corners"),p(b,"recycle"),p(b,"enumerate_free"),p(b,"assign_sparse"),p(b,"clear_new_bricks")]).then(([bounds,domain,unknown,raster,sweep,clearDynamic,markCorners,recycle,enumerateFree,assignSparse,clearNew])=>({bounds,domain,unknown,raster,sweep,clearDynamic,markCorners,recycle,enumerateFree,assignSparse,clearNew}));
 m.set(banks,all);void all.catch(()=>m!.delete(banks));return all;
}
const SPATIAL_BYTES=WORLD_PROBE_SPATIAL_WORDS*4;
const OCC_BYTES=WORLD_PROBE_FINE_CELLS*4;
const STATES_BYTES=WORLD_PROBE_LIMIT*WORLD_PROBE_STATE_BYTES;
const allocationBytes=(tasks:number,ordinals:number)=>WORLD_PROBE_DATA_BYTES+2*OCC_BYTES+2*Math.max(16,tasks*4)+Math.max(16,ordinals*4)+48;
class Allocation extends GiGpuOwner{
 readonly spatial:GPUBuffer;readonly staticOcc:GPUBuffer;readonly dynamicOcc:GPUBuffer;
 readonly staticTasks:GPUBuffer;readonly dynamicTasks:GPUBuffer;readonly coverage:GPUBuffer;readonly config:GPUBuffer;
 constructor(device:GPUDevice,accounting:ResourceAccounting|undefined,readonly taskWords:number,readonly ordinals:number){
  super(device,"Transport/world probe spatial",allocationBytes(taskWords,ordinals),accounting);
  const S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
  try{
   this.spatial=this.allocate("actual sparse geometry directory, shared probe states and directional records",WORLD_PROBE_DATA_BYTES,S);
   this.staticOcc=this.allocate("immutable rigid triangle coverage",OCC_BYTES,S);
   this.dynamicOcc=this.allocate("changed moving triangle coverage",OCC_BYTES,S);
   this.staticTasks=this.allocate("retained exact static leaf tasks",taskWords*4,S);
   this.dynamicTasks=this.allocate("retained exact dynamic leaf tasks",taskWords*4,S);
   this.coverage=this.allocate("actual instance coverage policy",ordinals*4,S);
   this.config=this.allocate("current geometry update controls",48,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
  }catch(e){void this.retire();throw e;}
 }
}
const binding=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
/** Single scene geometry visibility owner. No ray tracing, surface cards,
 * material copies or independent renderer. Static occupancy is rebuilt only
 * for a new retained/geometry layout; actual moving occupancy is independent.
 */
export class WorldProbeSpatial{
 private allocation:Allocation|null=null;private programs:Programs|null=null;private compiling:Promise<void>|null=null;
 private pending:Promise<void>|null=null;private bankCount=0;private stopped=false;private failure:unknown=null;
 private retirement=Promise.resolve();private assets:Assets|null=null;private sourceSerial=-1;private moved=new Set<number>();
 private current:Plan|null=null;private prepared:{snapshot:WorldSceneQuerySnapshot;plan:Plan;full:boolean;dynamic:boolean}|null=null;
 private encoded:GPUCommandContext|null=null;private layoutEpoch=0;private geometryEpoch=0;
 constructor(private readonly device:GPUDevice,private readonly accounting?:ResourceAccounting,private readonly governor?:GpuVramGovernor,private readonly wakeup?:()=>void){void device.lost.then(()=>this.destroy());}
 get error(){return this.failure;}
 get pendingWork():Promise<void>|null{return this.pending??this.compiling;}
 get byteLength(){return this.allocation?.byteLength??0;}
 get layoutGeneration(){return this.layoutEpoch;}
 get data():GPUBuffer{if(!this.allocation)throw new Error("World physical data unavailable");return this.allocation.spatial;}
 get spatialBinding():GPUBufferBinding{return{buffer:this.data,size:SPATIAL_BYTES};}
 get stateBinding():GPUBufferBinding{return{buffer:this.data,offset:WORLD_PROBE_STATE_OFFSET_WORDS*4,size:STATES_BYTES};}
 get fieldBinding():GPUBufferBinding{return{buffer:this.data,offset:WORLD_PROBE_RECORD_OFFSET_WORDS*4,size:WORLD_PROBE_LIMIT*WORLD_PROBE_RECORD_BYTES};}
 observe(command:GPUCommandContext){this.allocation?.observe(command);}
 prepare(snapshot:WorldSceneQuerySnapshot):boolean{
  if(this.stopped||this.failure||!snapshot.generation||!snapshot.query||!snapshot.epochsConsistent||snapshot.command.device!==this.device)return false;
  const g=snapshot.generation,resource=snapshot.query.geometryAttributeResources;
  if(!resource||resource.bankCount<1||this.device.limits.maxComputeWorkgroupStorageSize<16384||this.device.limits.maxStorageBuffersPerShaderStage<resource.bankCount+6)return false;
  if(this.bankCount!==resource.bankCount||!this.programs){
   if(!this.compiling){this.bankCount=resource.bankCount;this.programs=null;this.compiling=compile(this.device,this.bankCount).then(p=>{this.programs=p;},e=>{this.failure=e;}).finally(()=>{this.compiling=null;this.wakeup?.();});}
   return false;
  }
  if(this.prepared?.snapshot.command===snapshot.command)return true;
  // A retained geometry directory may be rebased or republished without
  // changing any authored triangle or transform. Actual complete asset
  // coverage, physical instance identities and geometry journal determine
  // occupancy invalidation, not an arbitrary new buffer address/lease.
  const newLease=this.sourceSerial!==g.serial||!this.assets;
  let full=!this.current;
  if(newLease){
   this.sourceSerial=g.serial;this.assets=completeAssets(snapshot);
   if(!this.current)this.moved=new Set<number>();
  }
  const delta=g.source.deltaFor(snapshot.command);
  const geometryChanged=!!this.current&&this.current.revision!==snapshot.epochs.geometryRevision;
  if(!full&&geometryChanged){
   if(delta?.transformOrdinals)for(const i of delta.transformOrdinals)this.moved.add(i);
   else if(delta?.transformOrdinals===null||newLease||!delta)full=true;
  }
  let plan=this.current;
  if(full||newLease||!plan||geometryChanged||!same(plan.flags,g.source.instanceFlags)){
   plan=makePlan(snapshot,this.assets!,this.moved);
   if(!this.current||!same(plan.coverage,this.current.coverage)||
      !same(plan.geometryKeys,this.current.geometryKeys)||!same(plan.physicalSlots,this.current.physicalSlots)||
      !same(plan.flags,this.current.flags))full=true;
  }
  if(!plan)return false;
  const dynamic=full||geometryChanged;
  const required=Math.max(4,plan.staticTasks.length+plan.dynamicTasks.length);
  const a=this.allocation;
  if(!a?.valid||a.taskWords<required||a.ordinals<g.source.count){
   if(this.pending)return false;
   const bytes=allocationBytes(required,g.source.count),limit=Math.min(this.device.limits.maxStorageBufferBindingSize,this.device.limits.maxBufferSize);
   if(WORLD_PROBE_DATA_BYTES>limit||required*4>limit||g.source.count*4>limit){this.failure=new RangeError("World probe spatial exceeds buffer limits");return false;}
   if(a){this.allocation=null;this.current=null;this.prepared=null;this.retirement=Promise.all([this.retirement,a.retire()]).then(()=>undefined);}
   const create=async()=>{await this.retirement;return new Allocation(this.device,this.accounting,required,g.source.count);};
   const job=this.governor?this.governor.createTransportOwner(bytes,create):create();
   this.pending=job.then(n=>{if(this.stopped)void n.retire();else{this.allocation=n;this.current=null;}},e=>{this.failure=e;}).finally(()=>{this.pending=null;this.wakeup?.();});
   return false;
  }
  this.prepared={snapshot,plan,full,dynamic};return true;
 }
 encode(command:GPUCommandContext,snapshot:WorldSceneQuerySnapshot,physicalEpoch:Epoch,_frameIndex:number):boolean{
  if(command!==snapshot.command||!this.prepare(snapshot)||!this.prepared||!this.allocation||!this.programs)return false;
  if(this.encoded===command)return true;
  const a=this.allocation,p=this.programs,g=snapshot.generation!,geo=snapshot.query!.geometryAttributeResources!,prep=this.prepared;
  let full=prep.full,dynamic=prep.dynamic;
  // Wind/unknown bounds are already swept conservatively; ordinary static
  // frames need no occupancy work. Changed rigid transforms affect dynamic.
  if(!full&&!dynamic){this.current=prep.plan;this.encoded=command;this.observe(command);return true;}
  this.observe(command);snapshot.query!.observe(command);
  const dispatch=(name:string,program:GPUComputePipeline,entries:GPUBindGroupEntry[],groups:number)=>{
   if(groups===0)return;const max=this.device.limits.maxComputeWorkgroupsPerDimension,x=Math.min(groups,max),y=Math.ceil(groups/x);
   if(y>max)throw new RangeError("World probe geometry dispatch exceeds limits");
   const pass=command.beginComputePass({label:"WorldProbeSpatial/"+name},name==="eight visibility octants"?416:415);pass.setPipeline(program);
   pass.setBindGroup(0,this.device.createBindGroup({layout:program.getBindGroupLayout(0),entries}));pass.dispatchWorkgroups(x,y);pass.end();
  };
  const write=(buffer:GPUBuffer,words:Uint32Array<ArrayBuffer>)=>{if(words.byteLength)command.writeBuffer(buffer,0,words.buffer,0,words.byteLength);};
  const plan=prep.plan;const groups=Math.ceil(g.source.count/64);const epoch=++this.geometryEpoch;
  if(full)++this.layoutEpoch;
  const moving=physicalEpoch.movingBounds;
  const localDirty=!full&&moving&&[...moving.min,...moving.max].every(Number.isFinite)&&moving.min.length>=3&&moving.max.length>=3&&moving.min.slice(0,3).every((v,i)=>v<=moving.max[i]!);
  const configure=(classId:number)=>{
   const cfg=new ArrayBuffer(48),u=new Uint32Array(cfg),f=new Float32Array(cfg);
   u.set([g.source.count,classId,this.layoutEpoch,(epoch<<1)|Number(!localDirty)]);
   if(localDirty){f.set(moving!.min.slice(0,3),4);f.set(moving!.max.slice(0,3),8);}
   command.writeBuffer(a.config,0,cfg,0,48);
  };
  if(full){
   command.clearBuffer(a.spatial);command.clearBuffer(a.staticOcc);
   const header=new Uint32Array(WORLD_PROBE_GRID_HEADER);header.set([BAD,BAD,BAD,0,0,0],14);write(a.spatial,header);
   configure(0);
   dispatch("bounds",p.bounds,[{binding:0,resource:this.spatialBinding},binding(1,geo.sourceSnapshot),binding(2,g.transforms.bounds),binding(8,a.config)],groups);
   dispatch("domain",p.domain,[{binding:0,resource:this.spatialBinding},binding(8,a.config)],1);
  }
  write(a.coverage,plan.coverage);
  if(full)write(a.staticTasks,plan.staticTasks);if(dynamic)write(a.dynamicTasks,plan.dynamicTasks);
  const raster=(tasks:Uint32Array<ArrayBuffer>,buffer:GPUBuffer,occ:GPUBuffer,classId:number)=>{
   dispatch("actual triangle SAT",p.raster,[...geo.banks.map((b,i)=>binding(i,b)),binding(4,geo.directories),binding(5,geo.transforms),binding(6,geo.sourceSnapshot),binding(7,buffer),binding(8,occ),{binding:9,resource:this.spatialBinding}],tasks[0]!);
   configure(classId);
   dispatch("explicit unavailable geometry bounds",p.unknown,[{binding:0,resource:this.spatialBinding},binding(1,geo.sourceSnapshot),binding(2,g.transforms.bounds),binding(3,a.coverage),binding(4,occ),binding(8,a.config)],g.source.count);
  };
  const directoryGroups=Math.ceil(WORLD_PROBE_DIRECTORY_CELLS/64),slotGroups=Math.ceil(WORLD_PROBE_LIMIT/64);
  const mode=(coarse:boolean,dynamicClass:boolean)=>command.writeBuffer(a.spatial,24*4,Uint32Array.of(Number(coarse),dynamicClass?2:1).buffer,0,8);
  // Mark coarse geometry occupancy and allocate only the physically used
  // fine bricks. This is a geometry event, never a per-view or per-frame
  // whole-space radiance population. The old dense geometry field is gone.
  if(full){mode(true,false);raster(plan.staticTasks,a.staticTasks,a.staticOcc,3);}
  if(dynamic){
   if(!full)dispatch("retire old dynamic cell coverage",p.clearDynamic,[{binding:0,resource:this.spatialBinding}],directoryGroups);
   mode(true,true);raster(plan.dynamicTasks,a.dynamicTasks,a.dynamicOcc,4);
  }
  command.clearBuffer(a.spatial,WORLD_PROBE_CORNER_FLAGS*4,WORLD_PROBE_DIRECTORY_CELLS*4);
  command.clearBuffer(a.spatial,26*4,24);
  dispatch("actual occupied cells mark shared corners",p.markCorners,[{binding:0,resource:this.spatialBinding}],directoryGroups);
  dispatch("retire unowned cell and corner addresses",p.recycle,[{binding:0,resource:this.spatialBinding},{binding:7,resource:this.stateBinding}],directoryGroups);
  dispatch("available physical slot pool",p.enumerateFree,[{binding:0,resource:this.spatialBinding}],slotGroups);
  dispatch("assign actual sparse cell and corner addresses",p.assignSparse,[{binding:0,resource:this.spatialBinding},{binding:7,resource:this.stateBinding}],directoryGroups);
  dispatch("initialize newly assigned physical bricks",p.clearNew,[{binding:0,resource:this.spatialBinding},binding(5,a.staticOcc),binding(6,a.dynamicOcc)],WORLD_PROBE_LIMIT);
  if(full){mode(false,false);raster(plan.staticTasks,a.staticTasks,a.staticOcc,3);}
  if(dynamic){command.clearBuffer(a.dynamicOcc);mode(false,true);raster(plan.dynamicTasks,a.dynamicTasks,a.dynamicOcc,4);}
  configure(0);
  dispatch("eight visibility octants",p.sweep,[{binding:0,resource:this.spatialBinding},binding(5,a.staticOcc),binding(6,a.dynamicOcc),{binding:7,resource:this.stateBinding},binding(8,a.config)],WORLD_PROBE_LIMIT);
  this.current=plan;this.encoded=command;
  command.observeSubmission({submitted:()=>{},aborted:()=>{this.current=null;this.prepared=null;this.encoded=null;},failed:()=>{this.current=null;this.prepared=null;this.encoded=null;}});
  return true;
 }
 destroy():void{
  if(this.stopped)return;this.stopped=true;const a=this.allocation;this.allocation=null;this.programs=null;
  if(a)this.retirement=Promise.all([this.retirement,a.retire()]).then(()=>undefined);
 }
 async retire():Promise<void>{const pending=this.pending;this.destroy();await Promise.all([pending,this.retirement]);}
}

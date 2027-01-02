import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GpuVramGovernor } from "../../gpu/GpuVramGovernor.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES, GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES } from "../../gpu/GeometryQueryDirectory.js";
import { geometryQueryIndex, GEOMETRY_QUERY_CLUSTER_BYTES } from "../../assets/geometry-product/GeometryQueryProduct.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import { WORLD_PROBE_LIMIT, WORLD_PROBE_FINE_CELLS, WORLD_FINE_CELLS_PER_CASCADE, WORLD_PROBE_SPATIAL_WORDS, WORLD_PROBE_CASCADES, WORLD_PROBES_PER_CASCADE, WORLD_PROBE_GRID_HEADER, WORLD_PROBE_STATE_BYTES, WORLD_PROBE_BUILD_WGSL, worldProbeRasterWgsl } from "../../shaders/transport/world_probe_spatial.js";

import {SDFGI_DISTANCE_TRANSFORM_WGSL} from "../../shaders/transport/sdfgi_distance.js";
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
type Programs=Readonly<{bounds:GPUComputePipeline;unknown:GPUComputePipeline;raster:GPUComputePipeline;sweep:GPUComputePipeline;merge:GPUComputePipeline;scroll:GPUComputePipeline;distanceX:GPUComputePipeline;distanceY:GPUComputePipeline;distanceZ:GPUComputePipeline}>;
const programCache=new WeakMap<GPUDevice,Map<number,Promise<Programs>>>();
function compile(device:GPUDevice,banks:number):Promise<Programs>{
 let m=programCache.get(device);if(!m){m=new Map();programCache.set(device,m);}
 const old=m.get(banks);if(old)return old;
 const queue=PipelineCompilationQueue.forDevice(device);
 const b=device.createShaderModule({label:"WorldProbeSpatial/domain and geometry visibility",code:WORLD_PROBE_BUILD_WGSL});
 const g=device.createShaderModule({label:"WorldProbeSpatial/retained triangle SAT",code:worldProbeRasterWgsl(banks)});
 const p=(module:GPUShaderModule,entryPoint:string)=>queue.run(()=>device.createComputePipelineAsync({label:"WorldProbeSpatial/"+entryPoint,layout:"auto",compute:{module,entryPoint}}),"WorldProbeSpatial/"+entryPoint,PipelineCompilationPriority.Normal);
 const d=device.createShaderModule({label:"SDFGI/conservative distance transform",code:SDFGI_DISTANCE_TRANSFORM_WGSL});
 const all=Promise.all([p(b,"bounds_reduce"),p(b,"unknown_bounds"),p(g,"raster"),p(b,"sweep"),p(b,"merge_occupancy"),p(b,"scroll_occupancy"),p(d,"transformX"),p(d,"transformY"),p(d,"transformZ")]).then(([bounds,unknown,raster,sweep,merge,scroll,distanceX,distanceY,distanceZ])=>({bounds,unknown,raster,sweep,merge,scroll,distanceX,distanceY,distanceZ}));
 m.set(banks,all);void all.catch(()=>m!.delete(banks));return all;
}
const SPATIAL_BYTES=WORLD_PROBE_SPATIAL_WORDS*4;
const LEVEL_SPATIAL_BYTES=(WORLD_PROBE_GRID_HEADER+WORLD_FINE_CELLS_PER_CASCADE)*4;
const LEVEL_OCC_BYTES=WORLD_FINE_CELLS_PER_CASCADE*4;
const OCC_BYTES=WORLD_PROBE_FINE_CELLS*4;
const STATES_BYTES=WORLD_PROBE_LIMIT*WORLD_PROBE_STATE_BYTES;
const allocationBytes=(tasks:number,ordinals:number)=>SPATIAL_BYTES+5*OCC_BYTES+STATES_BYTES+2*Math.max(16,tasks*4)+Math.max(16,ordinals*4)+128;
class Allocation extends GiGpuOwner{
 readonly spatial:GPUBuffer;readonly states:GPUBuffer;readonly staticOcc:GPUBuffer;readonly dynamicOcc:GPUBuffer;
 readonly staticTasks:GPUBuffer;readonly dynamicTasks:GPUBuffer;readonly coverage:GPUBuffer;readonly config:GPUBuffer;
 readonly occupancy:GPUBuffer;readonly distance:GPUBuffer;readonly distanceScratch:GPUBuffer;readonly cascades:GPUBuffer;
 constructor(device:GPUDevice,accounting:ResourceAccounting|undefined,readonly taskWords:number,readonly ordinals:number){
  super(device,"Transport/world probe spatial",allocationBytes(taskWords,ordinals),accounting);
  const S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
  try{
   this.spatial=this.allocate("actual octant packed visibility and domain",SPATIAL_BYTES,S);
   this.states=this.allocate("actual probe geometry states",STATES_BYTES,S);
   this.staticOcc=this.allocate("immutable rigid triangle coverage",OCC_BYTES,S);
   this.dynamicOcc=this.allocate("changed moving triangle coverage",OCC_BYTES,S);
   this.staticTasks=this.allocate("retained exact static leaf tasks",taskWords*4,S);
   this.dynamicTasks=this.allocate("retained exact dynamic leaf tasks",taskWords*4,S);
   this.coverage=this.allocate("actual instance coverage policy",ordinals*4,S);
   this.config=this.allocate("previous cascade validity",64,S);
   this.occupancy=this.allocate("actual merged cascaded occupancy",OCC_BYTES,S);
   this.distance=this.allocate("conservative cascaded distance",OCC_BYTES,S);
   this.distanceScratch=this.allocate("dirty distance transform scratch",OCC_BYTES,S);
   this.cascades=this.allocate("camera-local cascade geometry",64,S|GPUBufferUsage.UNIFORM);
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
 private levelEpoch=new Uint32Array(WORLD_PROBE_CASCADES);private origins:Float32Array|null=null;
 private changed=false;private resetSources=false;private lastShift=new Int32Array(WORLD_PROBE_CASCADES*4);
 constructor(private readonly device:GPUDevice,private readonly accounting?:ResourceAccounting,private readonly governor?:GpuVramGovernor,private readonly wakeup?:()=>void){void device.lost.then(()=>this.destroy());}
 get error(){return this.failure;}
 get pendingWork():Promise<void>|null{return this.pending??this.compiling;}
 get byteLength(){return this.allocation?.byteLength??0;}
 get layoutGeneration(){return this.layoutEpoch;}
 get geometryGeneration(){return this.geometryEpoch;}
 get geometryChanged(){return this.changed;}
 get sourceReset(){return this.resetSources;}
 get cascadeOriginCells(){return this.origins?.slice()??new Float32Array(16);}
 get cascadeShift(){return this.lastShift.slice();}
 get occupancy(){if(!this.allocation)throw new Error("SDFGI occupancy unavailable");return this.allocation.occupancy;}
 get distance(){if(!this.allocation)throw new Error("SDFGI distance unavailable");return this.allocation.distance;}
 get cascades(){if(!this.allocation)throw new Error("SDFGI cascades unavailable");return this.allocation.cascades;}
 get spatial(){if(!this.allocation)throw new Error("World probe spatial unavailable");return this.allocation.spatial;}
 get states(){if(!this.allocation)throw new Error("World probe geometry states unavailable");return this.allocation.states;}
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
   if(SPATIAL_BYTES>limit||OCC_BYTES>limit||required*4>limit||g.source.count*4>limit){this.failure=new RangeError("World probe spatial exceeds buffer limits");return false;}
   if(a){this.allocation=null;this.current=null;this.prepared=null;this.retirement=Promise.all([this.retirement,a.retire()]).then(()=>undefined);}
   const create=async()=>{await this.retirement;return new Allocation(this.device,this.accounting,required,g.source.count);};
   const job=this.governor?this.governor.createTransportOwner(bytes,create):create();
   this.pending=job.then(n=>{if(this.stopped)void n.retire();else{this.allocation=n;this.current=null;}},e=>{this.failure=e;}).finally(()=>{this.pending=null;this.wakeup?.();});
   return false;
  }
  this.prepared={snapshot,plan,full,dynamic};return true;
 }
 encode(command:GPUCommandContext,snapshot:WorldSceneQuerySnapshot,physicalEpoch:Epoch,_frameIndex:number,camera:readonly number[]):boolean{
  if(command!==snapshot.command||!this.prepare(snapshot)||!this.prepared||!this.allocation||!this.programs||camera.length<3||!camera.slice(0,3).every(Number.isFinite))return false;
  if(this.encoded===command)return true;
  const a=this.allocation,p=this.programs,g=snapshot.generation!,geo=snapshot.query!.geometryAttributeResources!,prep=this.prepared;
  const next=new Float32Array(16);const shifted:boolean[]=[];this.lastShift.fill(0);
  for(let level=0;level<WORLD_PROBE_CASCADES;level++){
   const cell=.2*2**level,spacing=cell*8;
   for(let k=0;k<3;k++)next[level*4+k]=Math.floor(camera[k]!/spacing)*spacing-64*cell;
   next[level*4+3]=cell;
   const move=!this.origins||[0,1,2].some(k=>this.origins![level*4+k]!==next[level*4+k]);shifted.push(move);
   for(let k=0;k<3;k++)this.lastShift[level*4+k]=this.origins?Math.round((next[level*4+k]!-this.origins[level*4+k]!)/cell):128;
   this.lastShift[level*4+3]=Number(move);
  }
  const full=prep.full||!this.origins,dynamic=prep.dynamic;this.changed=full||dynamic||shifted.some(Boolean);
  this.observe(command);snapshot.query!.observe(command);
  if(!this.changed){this.current=prep.plan;this.encoded=command;return true;}
  const dispatch=(name:string,program:GPUComputePipeline,entries:GPUBindGroupEntry[],groups:number)=>{
   if(groups===0)return;const max=this.device.limits.maxComputeWorkgroupsPerDimension,x=Math.min(groups,max),y=Math.ceil(groups/x);
   if(y>max)throw new RangeError("SDFGI geometry dispatch exceeds limits");
   const pass=command.beginComputePass({label:"SDFGI/"+name},name==="actual visibility octants"?416:415);pass.setPipeline(program);
   pass.setBindGroup(0,this.device.createBindGroup({layout:program.getBindGroupLayout(0),entries}));pass.dispatchWorkgroups(x,y);pass.end();
  };
  const write=(buffer:GPUBuffer,words:Uint32Array<ArrayBuffer>)=>{if(words.byteLength)command.writeBuffer(buffer,0,words.buffer,0,words.byteLength);};
  const plan=prep.plan;const groups=Math.ceil(g.source.count/64);const epoch=++this.geometryEpoch;
  if(full||shifted.some(Boolean))++this.layoutEpoch;
  command.writeBuffer(a.cascades,0,next.buffer,0,next.byteLength);
  const moving=physicalEpoch.movingBounds;
  const localDirty=!full&&moving&&[...moving.min,...moving.max].every(Number.isFinite)&&moving.min.length>=3&&moving.max.length>=3&&moving.min.slice(0,3).every((v,i)=>v<=moving.max[i]!);
  this.resetSources=full||(dynamic&&!localDirty);
  const config=(level:number,classId:number,all:boolean,shift:readonly number[]=[128,128,128])=>{
   const cfg=new ArrayBuffer(64),u=new Uint32Array(cfg),f=new Float32Array(cfg);
   u.set([g.source.count,classId,this.levelEpoch[level]!,(epoch<<1)|Number(all||!localDirty)]);u[12]=level;new Int32Array(cfg).set(shift.slice(0,3),13);
   if(localDirty){f.set(moving!.min.slice(0,3),4);f.set(moving!.max.slice(0,3),8);}
   return command.allocateTransientBufferAndLoad(cfg,GPUBufferUsage.UNIFORM);
  };
  if(full||shifted.some(Boolean)){write(a.staticTasks,plan.staticTasks);write(a.dynamicTasks,plan.dynamicTasks);}
  else if(dynamic)write(a.dynamicTasks,plan.dynamicTasks);
  write(a.coverage,plan.coverage);
  for(let level=0;level<WORLD_PROBE_CASCADES;level++){
   const newLevel=full||!!shifted[level],doDynamic=dynamic||newLevel;
   if(!newLevel&&!doDynamic)continue;
   if(newLevel){
    this.levelEpoch[level]!++;
    command.copyBufferToBuffer(a.spatial,level*LEVEL_SPATIAL_BYTES+8*4,a.config,level*4,4);
    command.clearBuffer(a.spatial,level*LEVEL_SPATIAL_BYTES,LEVEL_SPATIAL_BYTES);
    command.clearBuffer(a.states,level*WORLD_PROBES_PER_CASCADE*WORLD_PROBE_STATE_BYTES,WORLD_PROBES_PER_CASCADE*WORLD_PROBE_STATE_BYTES);
    if(full)command.clearBuffer(a.staticOcc,level*LEVEL_OCC_BYTES,LEVEL_OCC_BYTES);
    else{
     const shift=Array.from(this.lastShift.subarray(level*4,level*4+3));
     dispatch("scroll retained exact geometry",p.scroll,[binding(5,a.staticOcc),binding(8,config(level,0,true,shift)),binding(9,a.occupancy),binding(10,a.config)],WORLD_FINE_CELLS_PER_CASCADE/256);
     command.copyBufferToBuffer(a.occupancy,level*LEVEL_OCC_BYTES,a.staticOcc,level*LEVEL_OCC_BYTES,LEVEL_OCC_BYTES);
    }
    const header=new Uint32Array(WORLD_PROBE_GRID_HEADER),f=new Float32Array(header.buffer);
    header.set([17,17,17,WORLD_PROBES_PER_CASCADE]);f.set(next.subarray(level*4,level*4+3),4);f[7]=next[level*4+3]!*8;
    header.set([1,128,128,128],8);header[13]=this.levelEpoch[level]!;
    if(level===0)header.set([BAD,BAD,BAD,0,0,0],14);
    command.writeBuffer(a.spatial,level*LEVEL_SPATIAL_BYTES,header.buffer,0,header.byteLength);
   }
   const raster=(tasks:Uint32Array<ArrayBuffer>,buffer:GPUBuffer,occ:GPUBuffer,classId:number)=>{
    const shift=classId===3&&!full?Array.from(this.lastShift.subarray(level*4,level*4+3)):[128,128,128];
    const rr=command.allocateTransientBufferAndLoad(Int32Array.of(level,...shift).buffer,GPUBufferUsage.UNIFORM);
    dispatch("actual retained triangle coverage",p.raster,[...geo.banks.map((b,i)=>binding(i,b)),binding(4,geo.directories),binding(5,geo.transforms),binding(6,geo.sourceSnapshot),binding(7,buffer),binding(8,occ),binding(9,a.spatial),binding(10,rr),binding(11,a.config)],tasks[0]!);
    dispatch("explicit unknown geometry",p.unknown,[binding(0,a.spatial),binding(1,geo.sourceSnapshot),binding(2,g.transforms.bounds),binding(3,a.coverage),binding(4,occ),binding(8,config(level,classId,newLevel,shift)),binding(10,a.config)],g.source.count);
   };
   if(newLevel)raster(plan.staticTasks,a.staticTasks,a.staticOcc,3);
   if(doDynamic){command.clearBuffer(a.dynamicOcc,level*LEVEL_OCC_BYTES,LEVEL_OCC_BYTES);raster(plan.dynamicTasks,a.dynamicTasks,a.dynamicOcc,4);}
   const cfg=config(level,0,newLevel);
   dispatch("actual visibility octants",p.sweep,[binding(0,a.spatial),binding(5,a.staticOcc),binding(6,a.dynamicOcc),binding(7,a.states),binding(8,cfg)],WORLD_PROBES_PER_CASCADE);
   dispatch("merge actual geometry",p.merge,[binding(5,a.staticOcc),binding(6,a.dynamicOcc),binding(8,cfg),binding(9,a.occupancy)],WORLD_FINE_CELLS_PER_CASCADE/256);
   const off=level*WORLD_FINE_CELLS_PER_CASCADE,dp=command.allocateTransientBufferAndLoad(Uint32Array.of(off,off,off,0).buffer,GPUBufferUsage.UNIFORM);
   dispatch("distance X",p.distanceX,[binding(0,dp),binding(1,a.occupancy),binding(3,a.distance)],256);
   dispatch("distance Y",p.distanceY,[binding(0,dp),binding(2,a.distance),binding(3,a.distanceScratch)],256);
   dispatch("distance Z",p.distanceZ,[binding(0,dp),binding(2,a.distanceScratch),binding(3,a.distance)],256);
  }
  // Actual global scene bounds are independently reduced; cascade exit alone is never sky.
  if(full||dynamic||shifted[0]){
   const boundsHeader=Uint32Array.of(BAD,BAD,BAD,0,0,0,0,0);
   command.writeBuffer(a.spatial,14*4,boundsHeader.buffer,0,boundsHeader.byteLength);
   dispatch("actual scene escape bounds",p.bounds,[binding(0,a.spatial),binding(1,geo.sourceSnapshot),binding(2,g.transforms.bounds),binding(8,config(0,0,true))],groups);
  }
  this.current=plan;this.origins=next;this.encoded=command;
  command.observeSubmission({submitted:()=>{},aborted:()=>{this.current=null;this.prepared=null;this.encoded=null;this.origins=null;},failed:()=>{this.current=null;this.prepared=null;this.encoded=null;this.origins=null;}});
  return true;
 }
 destroy():void{
  if(this.stopped)return;this.stopped=true;const a=this.allocation;this.allocation=null;this.programs=null;
  if(a)this.retirement=Promise.all([this.retirement,a.retire()]).then(()=>undefined);
 }
 async retire():Promise<void>{const pending=this.pending;this.destroy();await Promise.all([pending,this.retirement]);}
}

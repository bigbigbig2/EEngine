import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES, GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES } from "../../gpu/GeometryQueryDirectory.js";
import { geometryQueryIndex, GEOMETRY_QUERY_CLUSTER_BYTES } from "../../assets/geometry-product/GeometryQueryProduct.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import { WORLD_DISTANCE_FIELD_WGSL,WORLD_UNION_BUILD_WGSL,worldUnionDecodeWgsl,WORLD_DISTANCE_HIT_BYTES,
 WORLD_DISTANCE_WORKGROUP,WORLD_UNION_HEADER_WORDS,WORLD_UNION_TRIANGLE_BYTES } from "../../shaders/transport/world_distance_field.js";
export { WORLD_DISTANCE_HIT_BYTES,WORLD_DISTANCE_HIT_WGSL,WORLD_DISTANCE_SHADOW_BIT } from "../../shaders/transport/world_distance_field.js";

const BAD=0xffffffff;
const DEFAULT_BYTES=64*1024*1024;
const INVALID_GEOMETRY=GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.AuthoredSourceHeight;
const DYNAMIC=GPU_INSTANCE_FLAGS.DynamicShadowCaster|GPU_INSTANCE_FLAGS.MotionNonIdentity;
const same=(a:Uint32Array,b:Uint32Array)=>a.length===b.length&&a.every((v,i)=>v===b[i]);
type Leaf=Readonly<{dir:number;row:number;count:number;cluster:number}>;
type CompleteAssets=ReadonlyMap<string,readonly Leaf[]>;
const key=(slot:number,gen:number,ref:number)=>slot+"/"+gen+"/"+ref;
/** Only complete exact original-leaf cuts enter the world union. All other
 * actual ordinals remain in the precise scene query's unknown competition.
 * A region-restricted cut cannot prove that offscreen triangles are absent. */
function completeAssets(snapshot:WorldSceneQuerySnapshot):CompleteAssets{
 const g=snapshot.generation!,assets=new Map<string,Leaf[]>(),invalid=new Set<string>();
 let dirBytes=0;
 for(const lease of g.leases){
  const cut=lease.cut,index=geometryQueryIndex(cut.descriptor);
  const missing=new Set((cut.missingGroups??[]).map(group=>index.view.getUint32(index.groups+group*64+4,true)));
  let begin=0;
  for(const segment of lease.segments){
   const count=(segment.queryTrianglePrefixWordOffset*4-GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES)/GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES;
   if(!Number.isInteger(count)||count<0||begin+count>cut.clusters.length)throw new Error("World union disagrees with the actual retained triangle directory");
   for(let local=0;local<segment.queryAssets.length;local++){
    const asset=segment.queryAssets[local]!,demand=cut.assets[local],id=key(lease.productTableSlot,lease.productGeneration,lease.assetReferenceBegin+local);
    if(!demand?.active||demand.domain!==null||missing.has(local)){invalid.add(id);continue;}
    const list=assets.get(id)??[];
    for(let row=asset.cutBegin;row<asset.cutBegin+asset.cutCount;row++){
     const cluster=cut.clusters[begin+row]!;
     if(index.view.getUint32(index.clusters+cluster*GEOMETRY_QUERY_CLUSTER_BYTES,true)!==BAD){invalid.add(id);continue;}
     const n=index.view.getUint32(index.clusters+cluster*GEOMETRY_QUERY_CLUSTER_BYTES+4,true)&65535;
     if(n===0||n>128){invalid.add(id);continue;}
     list.push({dir:dirBytes/4,row,count:n,cluster});
    }
    if(list.length)assets.set(id,list);
   }
   begin+=count;dirBytes+=segment.metadata.size;
  }
 }
 for(const id of invalid)assets.delete(id);
 return assets;
}
type Plan={staticTasks:Uint32Array<ArrayBuffer>;dynamicTasks:Uint32Array<ArrayBuffer>;staticTriangles:number;dynamicTriangles:number;coverage:Uint32Array<ArrayBuffer>;flags:Uint32Array;revision:number};
function makePlan(snapshot:WorldSceneQuerySnapshot,assets:CompleteAssets,moved:Set<number>):Plan{
 const g=snapshot.generation!,s=g.source,coverage=new Uint32Array(s.count),flags=Uint32Array.from(s.instanceFlags);
 const st:number[]=[],dy:number[]=[];let ns=0,nd=0;
 for(let i=0;i<s.count;i++){
  const f=flags[i]!;
  if((f&GPU_INSTANCE_FLAGS.Active)===0)continue;
  if((f&DYNAMIC)!==0)moved.add(i);
  if((f&GPU_INSTANCE_FLAGS.VirtualGeometry)===0||(f&INVALID_GEOMETRY)!==0)continue;
  const at=i*3,ls=assets.get(key(s.geometryKeys[at]!,s.geometryKeys[at+1]!,s.geometryKeys[at+2]!));if(!ls?.length)continue;
  const dynamic=moved.has(i),list=dynamic?dy:st;coverage[i]=dynamic?2:1;
  for(const leaf of ls){
   const first=dynamic?nd:ns;
   list.push(i,leaf.dir,leaf.row,leaf.count,first,leaf.cluster);
   if(dynamic)nd+=leaf.count;else ns+=leaf.count;
  }
 }
 return{staticTasks:Uint32Array.from(st),dynamicTasks:Uint32Array.from(dy),staticTriangles:ns,dynamicTriangles:nd,coverage,flags,revision:snapshot.epochs.geometryRevision};
}
type Layout={n:number;coarse:number;brickCap:number;refCap:number;head:number;refs:number;edtA:number;edtB:number;words:number;bytes:number;triangles:number;tasks:number};
function gridLayout(triangles:number,tasks:number,budget:number):Layout|null{
 const ti=Math.max(WORLD_UNION_TRIANGLE_BYTES,triangles*WORLD_UNION_TRIANGLE_BYTES),taskBytes=Math.max(24,tasks*24);
 if(!Number.isSafeInteger(triangles)||triangles<0||ti+taskBytes+128>budget)return null;
 if(triangles===0)return{n:4,coarse:0,brickCap:0,refCap:0,head:32,refs:32,edtA:32,edtB:32,words:32,bytes:ti+taskBytes+128,triangles,tasks};
 // A grid cell contains exact geometry refs. This changes cost only, not
 // geometric resolution or the set of possible physical contributions.
 for(const n of (triangles>=65536?[128,64,32]:triangles>=8192?[64,32]:[32,16])){
  const coarse=(n/4)**3,brickCap=coarse,head=WORLD_UNION_HEADER_WORDS+coarse;
  const refs=head+brickCap*64;
  const refCap=Math.min(Math.max(65536,triangles*8),Math.floor((budget-ti-taskBytes-(refs+coarse*2)*4)/8));
  if(refCap<Math.max(1024,triangles))continue;
  const edtA=refs+2*refCap,edtB=edtA+coarse,words=edtB+coarse;
  return{n,coarse,brickCap,refCap,head,refs,edtA,edtB,words,bytes:words*4+ti+taskBytes,triangles,tasks};
 }
 return null;
}
type Programs={query:GPUComputePipeline;decode:GPUComputePipeline;domain:GPUComputePipeline;mark:GPUComputePipeline;allocate:GPUComputePipeline;fill:GPUComputePipeline;edtX:GPUComputePipeline;edtY:GPUComputePipeline;edtZ:GPUComputePipeline};
const cache=new WeakMap<GPUDevice,Map<number,Promise<Programs>>>();
function programs(device:GPUDevice,banks:number):Promise<Programs>{
 let map=cache.get(device);if(!map){map=new Map();cache.set(device,map);}const old=map.get(banks);if(old)return old;
 const queue=PipelineCompilationQueue.forDevice(device),q=device.createShaderModule({label:"Transport/world union trace",code:WORLD_DISTANCE_FIELD_WGSL});
 const d=device.createShaderModule({label:"Transport/world union actual retained triangles",code:worldUnionDecodeWgsl(banks)});
 const b=device.createShaderModule({label:"Transport/world union brick construction",code:WORLD_UNION_BUILD_WGSL});
 const compile=(module:GPUShaderModule,entryPoint:string)=>queue.run(()=>device.createComputePipelineAsync({
  label:"WorldUnion/"+entryPoint,layout:"auto",compute:{module,entryPoint}
 }),"WorldUnion/"+entryPoint,PipelineCompilationPriority.Normal);
 const p=Promise.all([compile(q,"main"),compile(d,"decode"),compile(b,"domain"),compile(b,"mark"),compile(b,"allocate"),compile(b,"fill"),compile(b,"edt_x"),compile(b,"edt_y"),compile(b,"edt_z")]).then(([query,decode,domain,mark,allocate,fill,edtX,edtY,edtZ])=>({query:query!,decode:decode!,domain:domain!,mark:mark!,allocate:allocate!,fill:fill!,edtX:edtX!,edtY:edtY!,edtZ:edtZ!}));
 map.set(banks,p);void p.catch(()=>map!.delete(banks));return p;
}
class GridShard extends GiGpuOwner{
 readonly arena:GPUBuffer;readonly triangles:GPUBuffer;readonly tasks:GPUBuffer;
 dirty=true;
 constructor(device:GPUDevice,accounting:ResourceAccounting|undefined,readonly layout:Layout,readonly sourceTasks:Uint32Array<ArrayBuffer>,readonly name:string){
  super(device,"Transport/world union "+name,layout.bytes,accounting);
  const S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
  try{
   this.arena=this.allocate("sparse brick reference and lower distance",layout.words*4,S);
   this.triangles=this.allocate("true retained triangle geometry",Math.max(WORLD_UNION_TRIANGLE_BYTES,layout.triangles*WORLD_UNION_TRIANGLE_BYTES),S);
   this.tasks=this.allocate("retained source tasks",Math.max(24,sourceTasks.byteLength),S);
   if(sourceTasks.length)device.queue.writeBuffer(this.tasks,0,sourceTasks);
  }catch(error){void this.retire();throw error;}
 }
 encode(command:GPUCommandContext,snapshot:WorldSceneQuerySnapshot,p:Programs):void{
  this.observe(command);
  if(!this.dirty)return;
  const l=this.layout,header=new Uint32Array(WORLD_UNION_HEADER_WORDS);
  header.set([l.n,l.brickCap,l.refCap,l.triangles,0,0,0,Number(l.triangles===0),BAD,BAD,BAD,0,0,0],0);
  header.set([l.coarse,l.tasks,l.head,l.refs,l.edtA,l.edtB],18);
  command.clearBuffer(this.arena);command.writeBuffer(this.arena,0,header.buffer,0,header.byteLength);
  if(l.triangles===0){this.dirty=false;command.observeSubmission({submitted:()=>{},aborted:()=>{this.dirty=true;},failed:()=>{this.dirty=true;}});return;}
  const b=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
  const geo=snapshot.query!.geometryAttributeResources!;
  const dispatch=(label:string,program:GPUComputePipeline,entries:GPUBindGroupEntry[],groups:number)=>{
   if(groups===0)return;const max=this.device.limits.maxComputeWorkgroupsPerDimension,x=Math.min(groups,max),y=Math.ceil(groups/x);
   const pass=command.beginComputePass({label:"WorldUnion/"+this.name+"/"+label},415);
   pass.setPipeline(program);pass.setBindGroup(0,this.device.createBindGroup({layout:program.getBindGroupLayout(0),entries}));pass.dispatchWorkgroups(x,y);pass.end();
  };
  dispatch("actual retained triangle decode",p.decode,[...geo.banks.map((buffer,i)=>b(i,buffer)),b(4,geo.directories),b(5,geo.transforms),b(6,geo.sourceSnapshot),b(7,this.tasks),b(8,this.triangles),b(9,this.arena)],l.tasks);
  dispatch("actual source bounds",p.domain,[b(0,this.arena)],1);
  const triangleGroups=Math.ceil(l.triangles/64),coarseGroups=Math.ceil(l.coarse/64);
  dispatch("conservative occupied bricks",p.mark,[b(0,this.arena),b(1,this.triangles)],triangleGroups);
  dispatch("sparse brick allocation",p.allocate,[b(0,this.arena)],coarseGroups);
  dispatch("complete local triangle references",p.fill,[b(0,this.arena),b(1,this.triangles)],triangleGroups);
  dispatch("coarse distance X",p.edtX,[b(0,this.arena)],coarseGroups);
  dispatch("coarse distance Y",p.edtY,[b(0,this.arena)],coarseGroups);
  dispatch("coarse distance Z",p.edtZ,[b(0,this.arena)],coarseGroups);
  this.dirty=false;
  command.observeSubmission({submitted:()=>{},aborted:()=>{this.dirty=true;},failed:()=>{this.dirty=true;}});
 }
}
class Control extends GiGpuOwner{
 readonly coverage:GPUBuffer;readonly uniform:GPUBuffer;readonly emptyDispatch:GPUBuffer;
 constructor(device:GPUDevice,accounting:ResourceAccounting|undefined,readonly capacity:number){
  super(device,"Transport/world union shared control",Math.max(16,capacity*4)+32,accounting);
  this.coverage=this.allocate("actual supported static/dynamic ordinals",capacity*4,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);
  this.uniform=this.allocate("current query dispatch",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
  this.emptyDispatch=this.allocate("non-indirect route",16,GPUBufferUsage.STORAGE);
 }
}
type Indirect=GPUBuffer|Readonly<{buffer:GPUBuffer;offset:number}>;
/** One world union geometry product. Static bricks survive rigid motion of
 * other instances. Actually moved ordinals transfer to the dynamic shard;
 * only that shard rebuilds when its transforms change. There is no retained
 * per-asset SDF tracer or second ordinary geometry architecture. */
export class WorldDistanceField{
 private currentPrograms:Programs|null=null;
 private bankCount=0;
 private compilation:Promise<void>|null=null;
 private pipelineError:unknown=null;
 private control:Control|null=null;
 private staticShard:GridShard|null=null;
 private dynamicShard:GridShard|null=null;
 private assets:CompleteAssets|null=null;
 private generation=-1;
 private plan:Plan|null=null;
 private moved=new Set<number>();
 private coverageDirty=true;
 private unknownCount=0;
 private pending:Promise<void>|null=null;
 private retiring:Promise<void>=Promise.resolve();
 private stopped=false;
 private readonly maximumBytes:number;
 get allocatedBytes(){return (this.control?.byteLength??0)+(this.staticShard?.byteLength??0)+(this.dynamicShard?.byteLength??0);}
 get error():unknown{return this.pipelineError;}
 get pendingWork():Promise<void>|null{return this.pending??this.compilation;}
 constructor(private readonly device:GPUDevice,private readonly accounting?:ResourceAccounting,maximumBytes=DEFAULT_BYTES,private readonly wakeup?:()=>void){
  this.maximumBytes=Math.floor(Math.min(maximumBytes,device.limits.maxStorageBufferBindingSize,device.limits.maxBufferSize)/4)*4;
  void device.lost.then(()=>this.destroy());
 }
 prepare(snapshot:WorldSceneQuerySnapshot):boolean{
  if(this.stopped||snapshot.command.device!==this.device||!snapshot.generation||!snapshot.query||!snapshot.epochsConsistent||this.pipelineError!==null)return false;
  const g=snapshot.generation,geo=snapshot.query.geometryAttributeResources;
  if(!geo||this.device.limits.maxStorageBuffersPerShaderStage<10)return false;
  if(this.bankCount!==geo.bankCount||!this.currentPrograms){
   if(!this.compilation){
    const banks=geo.bankCount;this.bankCount=banks;this.currentPrograms=null;
    this.compilation=programs(this.device,banks).then(p=>{if(!this.stopped)this.currentPrograms=p;},e=>{this.pipelineError=e;}).finally(()=>{this.compilation=null;this.wakeup?.();});
   }return false;
  }
  if(this.pending)return false;
  const isNew=g.serial!==this.generation;
  if(isNew){this.generation=g.serial;this.assets=completeAssets(snapshot);this.moved.clear();}
  const revision=snapshot.epochs.geometryRevision,delta=g.source.deltaFor(snapshot.command);
  const previous=this.plan;
  const changed=isNew||!previous||previous.revision!==revision;
  if(!changed&&this.control&&this.staticShard&&this.dynamicShard)return true;
  if(!isNew&&delta?.transformOrdinals)for(const ordinal of delta.transformOrdinals)this.moved.add(ordinal);
  const next=makePlan(snapshot,this.assets!,this.moved);
  const priorS=this.staticShard,priorD=this.dynamicShard,priorC=this.control;
  const staticChanged=!priorS||!previous||isNew||!same(previous.staticTasks,next.staticTasks);
  const dynamicChanged=!priorD||!previous||isNew||!same(previous.dynamicTasks,next.dynamicTasks);
  const controlChanged=!priorC||priorC.capacity!==next.coverage.length;
  if(!staticChanged&&priorS&&previous){
   if(!delta||delta.transformOrdinals===null||next.flags.some((f,i)=>next.coverage[i]===1&&f!==previous.flags[i]))priorS.dirty=true;
  }
  if(priorD&&changed)priorD.dirty=true;
  this.plan=next;this.coverageDirty=true;
  // The two field shards share a bounded budget. Their resolution is an
  // accelerator property, never a geometric representation shortcut.
  const overhead=Math.max(16,next.coverage.length*4)+32;
  const free=this.maximumBytes-overhead;
  const sum=next.staticTriangles+next.dynamicTriangles;
  const dynamicBudget=next.dynamicTriangles===0?256:Math.min(Math.max(3*1024*1024,Math.floor(free*next.dynamicTriangles/Math.max(1,sum))),free-256);
  let ls=gridLayout(next.staticTriangles,next.staticTasks.length/6,free-dynamicBudget);
  let ld=gridLayout(next.dynamicTriangles,next.dynamicTasks.length/6,dynamicBudget);
  if(!ls){for(let i=0;i<next.coverage.length;i++)if(next.coverage[i]===1)next.coverage[i]=0;ls=gridLayout(0,0,256)!;}
  if(!ld){for(let i=0;i<next.coverage.length;i++)if(next.coverage[i]===2)next.coverage[i]=0;ld=gridLayout(0,0,256)!;}
  this.unknownCount=next.flags.reduce((n,f,i)=>n+Number((f&GPU_INSTANCE_FLAGS.Active)!==0&&next.coverage[i]===0),0);
  const replaceS=staticChanged||!priorS||priorS.layout.triangles!==ls.triangles||priorS.layout.bytes!==ls.bytes;
  const replaceD=dynamicChanged||!priorD||priorD.layout.triangles!==ld.triangles||priorD.layout.bytes!==ld.bytes;
  if(!replaceS&&!replaceD&&!controlChanged)return true;
  const retired:Promise<void>[]=[];
  if(replaceS&&priorS){this.staticShard=null;retired.push(priorS.retire());}
  if(replaceD&&priorD){this.dynamicShard=null;retired.push(priorD.retire());}
  if(controlChanged&&priorC){this.control=null;retired.push(priorC.retire());}
  const sLayout=ls,dLayout=ld;
  this.pending=Promise.all(retired).then(()=>{
   if(this.stopped)return;
   if(replaceS)this.staticShard=new GridShard(this.device,this.accounting,sLayout,sLayout.triangles?next.staticTasks:new Uint32Array(0),"static");
   if(replaceD)this.dynamicShard=new GridShard(this.device,this.accounting,dLayout,dLayout.triangles?next.dynamicTasks:new Uint32Array(0),"dynamic");
   if(controlChanged)this.control=new Control(this.device,this.accounting,next.coverage.length);
  }).catch(e=>{this.pipelineError=e;}).finally(()=>{this.pending=null;this.wakeup?.();});
  return false;
 }
 encode(command:GPUCommandContext,snapshot:WorldSceneQuerySnapshot,rays:GPUBuffer,hits:GPUBuffer,count:number,actualDispatch?:Indirect,offset=0):boolean{
  if(!Number.isSafeInteger(count)||count<0)return false;if(count===0)return true;
  if(command!==snapshot.command||!this.prepare(snapshot)||!snapshot.query||!this.currentPrograms||!this.control||!this.staticShard||!this.dynamicShard||!this.plan)return false;
  if(rays.size<count*48||hits.size<count*WORLD_DISTANCE_HIT_BYTES||rays.size>this.device.limits.maxStorageBufferBindingSize||hits.size>this.device.limits.maxStorageBufferBindingSize)return false;
  const c=this.control,p=this.currentPrograms,stat=this.staticShard,dyn=this.dynamicShard;
  c.observe(command);snapshot.query.observe(command);snapshot.query.ensureTopLevelBuilt(command);
  if(this.coverageDirty){
   const data=this.plan.coverage;if(data.length)command.writeBuffer(c.coverage,0,data.buffer,0,data.byteLength);
   this.coverageDirty=false;command.observeSubmission({submitted:()=>{},aborted:()=>{this.coverageDirty=true;},failed:()=>{this.coverageDirty=true;}});
  }
  stat.encode(command,snapshot,p);dyn.encode(command,snapshot,p);
  let args=c.emptyDispatch,word=BAD;
  if(actualDispatch!==undefined){if("buffer" in actualDispatch){args=actualDispatch.buffer;offset=actualDispatch.offset;}else args=actualDispatch;
   if(offset<0||offset%4!==0||offset+16>args.size)return false;word=offset/4+3;}
  const max=this.device.limits.maxComputeWorkgroupsPerDimension,groups=Math.ceil(count/WORLD_DISTANCE_WORKGROUP),x=Math.min(groups,max),y=Math.ceil(groups/x);
  if(y>max||(actualDispatch!==undefined&&groups>max))return false;
  const cfg=Uint32Array.of(count,word,this.unknownCount,x*WORLD_DISTANCE_WORKGROUP);
  command.writeBuffer(c.uniform,0,cfg.buffer,0,16);
  const k=snapshot.query.topLevelCandidates,pass=command.beginComputePass({label:"Transport/world sparse union physical query"},415);
  pass.setPipeline(p.query);pass.setBindGroup(0,this.device.createBindGroup({layout:p.query.getBindGroupLayout(0),entries:[
   {binding:0,resource:{buffer:k.top}},{binding:1,resource:{buffer:k.limits,size:16}},{binding:2,resource:{buffer:k.instances}},
   {binding:3,resource:{buffer:c.coverage}},{binding:4,resource:{buffer:stat.arena}},{binding:5,resource:{buffer:stat.triangles}},
   {binding:6,resource:{buffer:dyn.arena}},{binding:7,resource:{buffer:dyn.triangles}},{binding:8,resource:{buffer:rays}},
   {binding:9,resource:{buffer:hits}},{binding:10,resource:{buffer:args}},{binding:11,resource:{buffer:c.uniform}}]}));
  if(actualDispatch!==undefined)pass.dispatchWorkgroupsIndirect(args,offset);else pass.dispatchWorkgroups(x,y);pass.end();
  command.diagnostics?.hostFact("transport.worldUnionStaticTriangles",stat.layout.triangles);
  command.diagnostics?.hostFact("transport.worldUnionDynamicTriangles",dyn.layout.triangles);
  command.diagnostics?.hostFact("transport.worldUnionBytes",this.allocatedBytes);
  command.diagnostics?.hostFact("transport.worldUnionUnsupportedOrdinals",this.unknownCount);
  return true;
 }
 destroy():void{
  if(this.stopped)return;this.stopped=true;const fields=[this.staticShard,this.dynamicShard,this.control];this.staticShard=null;this.dynamicShard=null;this.control=null;this.currentPrograms=null;
  this.retiring=Promise.all([this.retiring,...fields.map(f=>f?.retire())]).then(()=>undefined);
 }
 async retire():Promise<void>{const p=this.pending;this.destroy();await Promise.all([p,this.retiring]);}
}

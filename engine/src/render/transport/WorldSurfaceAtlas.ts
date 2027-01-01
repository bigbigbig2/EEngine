import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GpuVramGovernor } from "../../gpu/GpuVramGovernor.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES, GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES } from "../../gpu/GeometryQueryDirectory.js";
import { geometryQueryIndex, geometryQueryClusterGroup, GEOMETRY_QUERY_CLUSTER_BYTES } from "../../assets/geometry-product/GeometryQueryProduct.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import { sourceSurfaceEligible } from "../gi/GiSceneLease.js";
import { GI_SCENE_RAY_BYTES, GI_SCENE_HIT_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GI_SCENE_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import { GI_SECONDARY_MATERIAL_BYTES } from "../../shaders/gi/gi_secondary_material.js";
import {
  WORLD_SURFACE_HEADER_WORDS, WORLD_SURFACE_CARD_WORDS, WORLD_SURFACE_TRIANGLE_WORDS, WORLD_SURFACE_TRANSFORM_WORDS,
  WORLD_SURFACE_RECORD_BYTES, WORLD_SURFACE_FACT_BYTES, WORLD_SURFACE_DISPATCH_BYTES,
  worldSurfaceCaptureWgsl, WORLD_SURFACE_MATERIAL_WGSL, WORLD_SURFACE_MOTION_WGSL
} from "../../shaders/transport/world_surface_atlas.js";

type Programs=Readonly<{
 init:GPUComputePipeline;cards:GPUComputePipeline;mark:GPUComputePipeline;cardLayout:GPUComputePipeline;depth:GPUComputePipeline;winner:GPUComputePipeline;capture:GPUComputePipeline;
 compact:GPUComputePipeline;activeArgs:GPUComputePipeline;prepare:GPUComputePipeline;gather:GPUComputePipeline;publish:GPUComputePipeline;moveCards:GPUComputePipeline;moveTransforms:GPUComputePipeline;
}>;
const programCache=new WeakMap<GPUDevice,Map<number,Promise<Programs>>>();
function programsFor(device:GPUDevice,banks:number):Promise<Programs>{
 let cache=programCache.get(device);if(!cache){cache=new Map();programCache.set(device,cache);}
 let p=cache.get(banks);if(p)return p;
 const q=PipelineCompilationQueue.forDevice(device);
 const geometry=device.createShaderModule({label:"SourceSurface/actual card raster",code:worldSurfaceCaptureWgsl(banks)});
 const material=device.createShaderModule({label:"SourceSurface/actual Native publication",code:WORLD_SURFACE_MATERIAL_WGSL});
 const motion=device.createShaderModule({label:"SourceSurface/rigid source motion",code:WORLD_SURFACE_MOTION_WGSL});
 const compile=(module:GPUShaderModule,entryPoint:string)=>q.run(()=>device.createComputePipelineAsync({
  label:"SourceSurface/"+entryPoint,layout:"auto",compute:{module,entryPoint}
 }),"SourceSurface/"+entryPoint,PipelineCompilationPriority.Material);
 p=Promise.all([compile(geometry,"init"),compile(geometry,"cards"),compile(geometry,"mark"),compile(geometry,"allocate_cards"),compile(geometry,"depth"),compile(geometry,"winner"),compile(geometry,"capture"),
  compile(material,"compact"),compile(material,"active_args"),compile(material,"prepare"),compile(material,"gather"),compile(material,"publish"),compile(motion,"move_cards"),compile(motion,"move_transforms")]).then(([init,cards,mark,cardLayout,depth,winner,capture,compact,activeArgs,prepare,gather,publish,moveCards,moveTransforms])=>
   Object.freeze({init:init!,cards:cards!,mark:mark!,cardLayout:cardLayout!,depth:depth!,winner:winner!,capture:capture!,compact:compact!,activeArgs:activeArgs!,prepare:prepare!,gather:gather!,publish:publish!,moveCards:moveCards!,moveTransforms:moveTransforms!}));
 cache.set(banks,p);void p.catch(()=>cache!.delete(banks));return p;
}

interface SourcePlan {
 readonly tasks:Uint32Array<ArrayBuffer>;readonly admitted:Uint32Array<ArrayBuffer>;readonly eligible:Uint32Array<ArrayBuffer>;
 readonly flags:Uint32Array<ArrayBuffer>;readonly ordinalCount:number;readonly totalPrimitives:number;
 readonly ordinalRanges:Uint32Array<ArrayBuffer>;readonly descriptors:Uint32Array<ArrayBuffer>;readonly nodes:Uint32Array<ArrayBuffer>;
}
type Leaf={row:number;count:number;descriptor:number;lo:number[];hi:number[];base:number};
function sourcePlan(snapshot:WorldSceneQuerySnapshot):SourcePlan{
 const g=snapshot.generation!;
 const perAsset=new Map<string,Leaf[]>();
 let directoryBytes=0;
 for(const lease of g.leases){
   const index=geometryQueryIndex(lease.cut.descriptor);
   const pageFirst=new Uint32Array(index.pageCount).fill(0xffffffff);
   for(let group=0;group<index.groupCount;group++){
    const at=index.groups+group*64,page=index.view.getUint32(at,true);
    pageFirst[page]=Math.min(pageFirst[page]!,index.view.getUint32(at+8,true));
   }
   const locations=new Map(lease.pages.map(page=>[page.pageId,page.location]));
   let begin=0;
   for(const segment of lease.segments){
     const rowCount=(segment.queryTrianglePrefixWordOffset*4-GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES)/GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES;
     if(!Number.isInteger(rowCount)||rowCount<0||begin+rowCount>lease.cut.clusters.length)throw new Error("Source charts disagree with retained segment");
     for(let local=0;local<segment.queryAssets.length;local++){
       const asset=segment.queryAssets[local]!;if(asset.cutCount===0)continue;
       const key=`${lease.productTableSlot}/${lease.productGeneration}/${lease.assetReferenceBegin+local}`;
       const rows=perAsset.get(key)??[];
       for(let row=asset.cutBegin;row<asset.cutBegin+asset.cutCount;row++){
         const cluster=lease.cut.clusters[begin+row]!;
         if(index.view.getUint32(index.clusters+cluster*GEOMETRY_QUERY_CLUSTER_BYTES,true)!==0xffffffff)continue;
         const count=index.view.getUint32(index.clusters+cluster*GEOMETRY_QUERY_CLUSTER_BYTES+4,true)&65535;
         if(count===0||count>128)continue;
         const at=index.groups+geometryQueryClusterGroup(index,cluster)*64;
         const page=index.view.getUint32(at,true),location=locations.get(page);
         const offset=cluster-pageFirst[page]!;
         const descriptor=location?.descriptorFirst!==undefined&&offset<(location.descriptorCount??0)?location.descriptorFirst+offset:0;
         const lo=Array.from({length:3},(_,axis)=>index.view.getFloat32(at+32+axis*4,true));
         const hi=Array.from({length:3},(_,axis)=>index.view.getFloat32(at+44+axis*4,true));
         rows.push({row,count,descriptor,lo,hi,base:directoryBytes/4});
       }
       if(rows.length)perAsset.set(key,rows);
     }
     begin+=rowCount;directoryBytes+=segment.metadata.size;
   }
 }
 const source=g.source,words:number[]=[],descriptors:number[]=[],nodeWords:number[]=[];let totalPrimitives=0;
 const ranges=new Uint32Array(source.count*4),admitted=new Uint32Array(source.count),eligible=new Uint32Array(source.count),flags=Uint32Array.from(source.instanceFlags);
 const bits=new Float32Array(1),uint=new Uint32Array(bits.buffer);const f32=(x:number)=>{bits[0]=x;return uint[0]!;};
 // Node is local bounds (6 floats), escape index, and task+1 (0 internal).
 // Group bounds are conservative for every true leaf; capture separately
 // uses the actual leaf bounds from the retained triangle directory.
 const build=(leaves:{leaf:Leaf;task:number}[]):void=>{
   const at=nodeWords.length/8;
   const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity];
   for(const {leaf} of leaves)for(let k=0;k<3;k++){lo[k]=Math.min(lo[k]!,leaf.lo[k]!);hi[k]=Math.max(hi[k]!,leaf.hi[k]!);}
   nodeWords.push(f32(lo[0]!),f32(lo[1]!),f32(lo[2]!),0,f32(hi[0]!),f32(hi[1]!),f32(hi[2]!),leaves.length===1?leaves[0]!.task+1:0);
   if(leaves.length>1){
     let axis=0;for(let k=1;k<3;k++)if(hi[k]!-lo[k]!>hi[axis]!-lo[axis]!)axis=k;
     leaves.sort((a,b)=>(a.leaf.lo[axis]!+a.leaf.hi[axis]!)-(b.leaf.lo[axis]!+b.leaf.hi[axis]!)||a.task-b.task);
     const mid=leaves.length>>1;build(leaves.slice(0,mid));build(leaves.slice(mid));
   }
   nodeWords[at*8+3]=nodeWords.length/8;
 };
 for(let ordinal=0;ordinal<source.count;ordinal++){
   if(!sourceSurfaceEligible(source.instanceFlags[ordinal]!))continue;
   eligible[ordinal]=1;const at=ordinal*3;
   const matches=perAsset.get(`${source.geometryKeys[at]}/${source.geometryKeys[at+1]}/${source.geometryKeys[at+2]}`);
   if(!matches)continue;
   admitted[ordinal]=1;const begin=words.length/4;
   const leaves=[...matches].sort((a,b)=>a.descriptor-b.descriptor||a.base-b.base||a.row-b.row).map(leaf=>{
    const task=words.length/4;words.push(ordinal,leaf.base,leaf.row,leaf.count);descriptors.push(leaf.descriptor,ordinal);totalPrimitives+=leaf.count;return {leaf,task};
   });
   const nodeBegin=nodeWords.length/8;build(leaves);
   ranges.set([begin,leaves.length,nodeBegin,nodeWords.length/8],ordinal*4);
 }
 if(words.length/4>0x01ffffff)throw new RangeError("Source chart primitive ticket exceeds u32");
 return Object.freeze({tasks:Uint32Array.from(words),admitted,eligible,flags,ordinalCount:source.count,totalPrimitives,
   ordinalRanges:ranges,descriptors:Uint32Array.from(descriptors),nodes:Uint32Array.from(nodeWords)});
}

function align4(n:number){return Math.max(16,Math.ceil(n/4)*4);}
const bankBytes= WORLD_SURFACE_RECORD_BYTES+GI_SECONDARY_MATERIAL_BYTES+WORLD_SURFACE_FACT_BYTES+
 WORLD_SURFACE_TRIANGLE_WORDS*4+8+8+4;
function allocationBytes(cap:number,span:number,ordinals:number,tasks:number,extended:boolean):number{
 const atlas=(WORLD_SURFACE_HEADER_WORDS+tasks*(6*WORLD_SURFACE_CARD_WORDS+2+16)+ordinals*(WORLD_SURFACE_TRANSFORM_WORDS+4)+cap*(2+WORLD_SURFACE_TRIANGLE_WORDS))*4;
 return align4(atlas)+align4(cap*WORLD_SURFACE_RECORD_BYTES)+align4(cap*GI_SECONDARY_MATERIAL_BYTES)+align4(cap*WORLD_SURFACE_FACT_BYTES)+
 align4(cap*8)+align4((cap+4)*4)+align4(tasks*16)+align4(Math.max(ordinals,tasks)*4)+
 align4(Math.ceil(cap/span)*WORLD_SURFACE_DISPATCH_BYTES)+
 align4(span*GI_SCENE_RAY_BYTES)+align4(span*GI_SCENE_HIT_BYTES)+align4(span*GI_SCENE_MATERIAL_BYTES)+
 align4(span*GI_SECONDARY_MATERIAL_BYTES*(extended?2:1))+48;
}
class SourceAllocation extends GiGpuOwner {
 readonly surfaces:GPUBuffer;readonly materials:GPUBuffer;readonly hash:GPUBuffer;readonly dispatchArgs:GPUBuffer;
 readonly depthOwner:GPUBuffer;readonly facts:GPUBuffer;readonly tasks:GPUBuffer;
 readonly dirty:GPUBuffer;readonly batchArgs:GPUBuffer;readonly captureSettings:GPUBuffer;readonly materialSettings:GPUBuffer;
 readonly rays:GPUBuffer;readonly hits:GPUBuffer;readonly compatibility:GPUBuffer;readonly localMaterials:GPUBuffer;
 readonly mapBase:number;readonly triBase:number;readonly transformBase:number;readonly ordinalBase:number;readonly descriptorBase:number;readonly bvhBase:number;readonly moved:GPUBuffer;
 constructor(device:GPUDevice,accounting:ResourceAccounting|undefined,readonly capacity:number,readonly span:number,
  readonly ordinalCount:number,readonly taskCapacity:number,readonly extended:boolean,readonly banks:number){
  super(device,"Transport/actual source surface",allocationBytes(capacity,span,ordinalCount,taskCapacity,extended),accounting);
  const S=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
  const U=GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST;
  this.transformBase=WORLD_SURFACE_HEADER_WORDS+taskCapacity*6*WORLD_SURFACE_CARD_WORDS;
  this.ordinalBase=this.transformBase+ordinalCount*WORLD_SURFACE_TRANSFORM_WORDS;
  this.descriptorBase=this.ordinalBase+ordinalCount*4;
  this.bvhBase=this.descriptorBase+taskCapacity*2;
  this.mapBase=this.bvhBase+taskCapacity*16;this.triBase=this.mapBase+2*capacity;
  this.hash=this.allocate("actual card index and retained triangle support",4*(this.triBase+capacity*WORLD_SURFACE_TRIANGLE_WORDS),S);
  this.surfaces=this.allocate("actual source records",capacity*WORLD_SURFACE_RECORD_BYTES,S);
  this.materials=this.allocate("actual Native source closures",capacity*GI_SECONDARY_MATERIAL_BYTES,S);
  this.facts=this.allocate("actual source identity and footprint facts",capacity*WORLD_SURFACE_FACT_BYTES,S);
  this.depthOwner=this.allocate("card capture depth and primitive ownership",capacity*8,S);
  this.tasks=this.allocate("actual retained cluster instance capture tasks",taskCapacity*16,S);
  this.moved=this.allocate("actual changed geometry owners",Math.max(ordinalCount,taskCapacity)*4,S);
  this.dirty=this.allocate("actual dirty Native source records",(capacity+4)*4,S);
  this.dispatchArgs=this.allocate("actual active source records",16,S|GPUBufferUsage.INDIRECT);
  this.batchArgs=this.allocate("counted Native capture batches",Math.ceil(capacity/span)*WORLD_SURFACE_DISPATCH_BYTES,S|GPUBufferUsage.INDIRECT);
  this.captureSettings=this.allocate("source capture domain",16,U);
  this.materialSettings=this.allocate("Native capture span",16,U);
  this.rays=this.allocate("actual source footprint directions",span*GI_SCENE_RAY_BYTES,S);
  this.hits=this.allocate("actual source Native geometry attributes",span*GI_SCENE_HIT_BYTES,S);
  this.compatibility=this.allocate("actual Native source evaluation state",span*GI_SCENE_MATERIAL_BYTES,S);
  this.localMaterials=this.allocate("actual capture Native base and required extension",span*GI_SECONDARY_MATERIAL_BYTES*(extended?2:1),S);
 }
}
function sameCapturedGeometry(previous:WorldSceneQuerySnapshot,current:WorldSceneQuerySnapshot):boolean{
 const a=previous.generation,b=current.generation;if(!a||!b)return false;if(a===b)return true;
 const x=a.source,y=b.source;if(x.count!==y.count||a.leases.length!==b.leases.length)return false;
 if(!x.physicalSlots.every((v,i)=>v===y.physicalSlots[i])||!x.geometryKeys.every((v,i)=>v===y.geometryKeys[i]))return false;
 // A fresh address lease does not change the already captured world surface.
 // The original cluster identity and actual directory row layout must match
 // so still-unresolved Native source records can be evaluated in the new lease.
 return a.leases.every((l,i)=>{const r=b.leases[i]!;
  return l.productTableSlot===r.productTableSlot&&l.productGeneration===r.productGeneration&&l.assetReferenceBegin===r.assetReferenceBegin&&
   l.pages.length===r.pages.length&&l.pages.every((page,j)=>page.pageId===r.pages[j]!.pageId&&page.location.descriptorFirst===r.pages[j]!.location.descriptorFirst&&page.location.descriptorGeneration===r.pages[j]!.location.descriptorGeneration)&&
   l.cut.clusters.length===r.cut.clusters.length&&l.cut.clusters.every((v,j)=>v===r.cut.clusters[j])&&
   l.segments.length===r.segments.length&&l.segments.every((segment,j)=>{const next=r.segments[j]!;
    return segment.metadata.size===next.metadata.size&&segment.queryTrianglePrefixWordOffset===next.queryTrianglePrefixWordOffset&&
     segment.queryAssets.length===next.queryAssets.length&&segment.queryAssets.every((asset,k)=>asset.cutBegin===next.queryAssets[k]!.cutBegin&&asset.cutCount===next.queryAssets[k]!.cutCount);});
 });
}
type Prepared={readonly snapshot:WorldSceneQuerySnapshot;readonly plan:SourcePlan;readonly key:string;readonly revision:number;readonly rebuild:boolean;readonly textureRevision:number;readonly generation:number;readonly motion:Uint32Array<ArrayBuffer>};

/** Scene-owned source surface product. Actual rigid source identities survive affine motion. Physical source data are created only
 * when retained geometry/material content changes; ordinary frames consume the
 * identical source records. A physical VT remap only retries still-unknown
 * material samples, never recaptures or reorders real source geometry. */
export class WorldSurfaceAtlas {
 private allocation:SourceAllocation|null=null;
 private pending:Promise<void>|null=null;
 private built:Programs|null=null;
 private compiling:number|null=null;
 private builtBanks=0;
 private failure:unknown=null;
 private stopped=false;
 private published:Prepared|null=null;
 private prepared:Prepared|null=null;
 private encodedCommand:GPUCommandContext|null=null;
 private nextGeneration=1;
 constructor(private readonly device:GPUDevice,private readonly accounting?:ResourceAccounting,private readonly governor?:GpuVramGovernor,private readonly wakeup?:()=>void){}
 private require():SourceAllocation{
   if(!this.allocation?.valid)throw new Error("Actual WorldSurfaceAtlas unavailable");return this.allocation;
 }
 get surfaces():GPUBuffer{return this.require().surfaces;}
 get materials():GPUBuffer{return this.require().materials;}
 get hash():GPUBuffer{return this.require().hash;}
 get capacity():number{return this.require().capacity;}
 get activeCount():GPUBuffer{return this.require().hash;}
 /** u32 active count in word 3, dispatch is the first 3 words (64 lanes). */
 get dispatchArgs():GPUBuffer{return this.require().dispatchArgs;}
 get activeCountByteOffset():number{return 8;}
 get generation():number{return this.prepared?.generation??this.published?.generation??0;}
 get sourceRevision():number{return this.generation;}
 get geometryRevision():number{return this.prepared?.revision??this.published?.revision??-1;}
 get byteLength():number{return this.allocation?.byteLength??0;}

 prepare(snapshot:WorldSceneQuerySnapshot,textureRevision=0):boolean{
  if(this.stopped||!snapshot.generation||!snapshot.query||!snapshot.fullMaterials||!snapshot.epochsConsistent||!snapshot.standaloneReady)return false;
  if(this.failure!==null)throw this.failure;
  const geom=snapshot.query.geometryAttributeResources;if(!geom)return false;
  const banks=geom.bankCount;
  if(this.device.limits.maxStorageBuffersPerShaderStage<banks+8)return false;
  if(!this.built||this.builtBanks!==banks){
   if(this.compiling===null){this.compiling=banks;void programsFor(this.device,banks).then(p=>{
    if(!this.stopped){this.built=p;this.builtBanks=banks;this.compiling=null;this.wakeup?.();}
   },err=>{this.failure=err;this.compiling=null;this.wakeup?.();});}
   return false;
  }
  const source=snapshot.generation.source;
  const revision=snapshot.epochs.geometryRevision;
  const m=snapshot.fullMaterials;
  const key=`${m.identity}/${m.revision}/${m.contentRevision}`;
  const prior=this.published;
  let rebuild=prior===null||prior.key!==key||!sameCapturedGeometry(prior.snapshot,snapshot)||prior.plan.ordinalCount!==source.count||
   (prior.snapshot.generation!==snapshot.generation&&prior.plan.flags.some((v,i)=>sourceSurfaceEligible(v)!==sourceSurfaceEligible(source.instanceFlags[i]??0)));
  let motion=Uint32Array.of();
  if(!rebuild&&prior!.revision!==revision){
   const delta=source.deltaFor(snapshot.command);
   const changed=delta?.transformOrdinals===null||delta?.transformOrdinals===undefined?null:new Set(delta.transformOrdinals);
   rebuild=!delta||source!==prior!.snapshot.generation?.source||delta.wpoMembershipChanged||delta.ordinals===null||changed===null||
     delta.ordinals.some(o=>!changed.has(o)||Boolean(prior!.plan.eligible[o])!==sourceSurfaceEligible(source.instanceFlags[o]??0)||
      ((prior!.plan.flags[o]!^(source.instanceFlags[o]??0))&~(GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster|GPU_INSTANCE_FLAGS.MotionInvalid))!==0);
   if(!rebuild)motion=Uint32Array.from([...changed!].filter(o=>prior!.plan.admitted[o]!==0));
  }
  const plan=rebuild?sourcePlan(snapshot):prior!.plan;
  const extended=m.materials.secondaryExtended;
  const taskCount=plan.tasks.length/4;
  let a=this.allocation;
  if(!a?.valid||a.ordinalCount!==plan.ordinalCount||a.taskCapacity<taskCount||(taskCount===0&&a.capacity!==1)||(taskCount>0&&a.capacity===1)||a.extended!==extended||a.banks!==banks||
    a.span>m.materials.secondaryDirectSpanCapacity){
   if(this.pending)return false;
   const limit=Math.min(this.device.limits.maxStorageBufferBindingSize,this.device.limits.maxBufferSize);
   const meta=(WORLD_SURFACE_HEADER_WORDS+taskCount*(6*WORLD_SURFACE_CARD_WORDS+2+16)+plan.ordinalCount*(WORLD_SURFACE_TRANSFORM_WORDS+4))*4;
   const budget=Math.min(this.governor?.transportAvailableBytes??64*1024*1024,64*1024*1024);
   let cap=Math.max(1,Math.min(131072,Math.floor((limit-meta)/(4*(2+WORLD_SURFACE_TRIANGLE_WORDS))),Math.floor(limit/GI_SECONDARY_MATERIAL_BYTES),
     Math.floor(limit/WORLD_SURFACE_FACT_BYTES),Math.floor((budget-meta-taskCount*16-Math.max(taskCount,plan.ordinalCount)*4)/bankBytes)));
   if(taskCount===0)cap=1;
   let span=Math.max(1,Math.min(cap,m.materials.secondaryDirectSpanCapacity,32768,Math.floor(limit/GI_SCENE_HIT_BYTES)));
   while(cap>1&&allocationBytes(cap,span,plan.ordinalCount,taskCount,extended)>budget){cap=Math.max(1,Math.floor(cap*0.8));span=Math.min(span,cap);}
   const bytes=allocationBytes(cap,span,plan.ordinalCount,taskCount,extended);
   if(bytes>budget||meta+cap*(2+WORLD_SURFACE_TRIANGLE_WORDS)*4>limit||taskCount*16>limit||plan.ordinalCount*4>limit||
      m.materials.secondaryDirectSpanCapacity<1)return false;
   const make=async()=>new SourceAllocation(this.device,this.accounting,cap,span,plan.ordinalCount,taskCount,extended,banks);
   const job=this.governor?this.governor.createTransportOwner(bytes,make):make();
   this.pending=job.then(next=>{
    if(this.stopped){void next.retire();return;}
    const old=this.allocation;this.allocation=next;this.published=null;this.prepared=null;if(old)void old.retire();
   });
   void this.pending.then(()=>{this.pending=null;this.wakeup?.();},err=>{this.pending=null;this.failure=err;this.wakeup?.();});
   return false;
  }
  if(this.prepared?.snapshot.command===snapshot.command&&this.prepared.key===key&&this.prepared.revision===revision)return true;
  this.prepared={snapshot,plan,key,revision,rebuild,textureRevision,generation:rebuild?this.nextGeneration++:prior!.generation,motion};
  return true;
 }

 encode(command:GPUCommandContext,snapshot:WorldSceneQuerySnapshot,textureRevision=0):void{
  const a=this.require(),p=this.built,plan=this.prepared,m=snapshot.fullMaterials,query=snapshot.query;
  if(!p||!plan||plan.snapshot.command!==command||snapshot.command!==command||!snapshot.epochsConsistent||!m||!query||!snapshot.generation)
   throw new Error("World source capture requires its actual prepared geometry and material publication");
  if(this.encodedCommand===command)return;
  this.encodedCommand=command;a.observe(command);
  const b=(binding:number,buffer:GPUBuffer):GPUBindGroupEntry=>({binding,resource:{buffer}});
  const write=(buffer:GPUBuffer,data:Uint32Array<ArrayBuffer>)=>command.writeBuffer(buffer,0,data.buffer,0,data.byteLength);
  const dispatch=(label:string,pipeline:GPUComputePipeline,entries:GPUBindGroupEntry[],x:number,y=1)=>{
   if(x===0||y===0)return;
   const pass=command.beginComputePass({label:"SourceSurface/"+label},label.startsWith("publish actual source and Native")?418:416);
   pass.setPipeline(pipeline);pass.setBindGroup(0,this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries}));
   pass.dispatchWorkgroups(x,y);pass.end();
  };
  const indirect=(label:string,pipeline:GPUComputePipeline,entries:GPUBindGroupEntry[],offset:number,args=a.batchArgs)=>{
   const pass=command.beginComputePass({label:"SourceSurface/"+label},418);
   pass.setPipeline(pipeline);pass.setBindGroup(0,this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries}));
   pass.dispatchWorkgroupsIndirect(args,offset);pass.end();
  };
  if(plan.rebuild){
   command.clearBuffer(a.hash);command.clearBuffer(a.materials);command.clearBuffer(a.dispatchArgs);
   write(a.hash,Uint32Array.of(a.capacity,0,0,0,a.ordinalCount,a.mapBase,a.triBase,a.transformBase,a.ordinalBase,a.descriptorBase,a.bvhBase,plan.plan.tasks.length/4));
   if(plan.plan.tasks.length>0){
    write(a.tasks,plan.plan.tasks);
    const writeAt=(at:number,data:Uint32Array<ArrayBuffer>)=>command.writeBuffer(a.hash,at*4,data.buffer,0,data.byteLength);
    writeAt(a.ordinalBase,plan.plan.ordinalRanges);writeAt(a.descriptorBase,plan.plan.descriptors);writeAt(a.bvhBase,plan.plan.nodes);
   }
   write(a.captureSettings,Uint32Array.of(a.capacity,a.ordinalCount,plan.plan.tasks.length/4,a.mapBase));
   dispatch("initialize actual card depth",p.init,[b(9,a.depthOwner),b(12,a.captureSettings)],Math.ceil(a.capacity/64));
   const geo=query.geometryAttributeResources!;
   const group=[...geo.banks.map((buffer,i)=>b(i,buffer)),b(4,geo.directories),b(5,geo.transforms),b(6,geo.sourceSnapshot),b(7,a.tasks),b(8,a.hash),b(9,a.depthOwner),b(10,a.surfaces),b(11,a.facts),b(12,a.captureSettings)];
   const tasks=plan.plan.tasks.length/4,gx=Math.min(tasks,this.device.limits.maxComputeWorkgroupsPerDimension);
   const gy=gx===0?0:Math.ceil(tasks/gx);
   if(gy>this.device.limits.maxComputeWorkgroupsPerDimension)throw new RangeError("Source raster task dispatch exceeds negotiated dimensions");
   dispatch("allocate local leaf chart bounds",p.cards,[b(4,geo.directories),b(5,geo.transforms),b(7,a.tasks),b(8,a.hash),b(12,a.captureSettings)],Math.ceil(tasks*6/64));
   dispatch("activate only actual triangle side charts",p.mark,group,gx,gy);
   dispatch("deterministic actual card footprint allocation",p.cardLayout,[b(8,a.hash),b(12,a.captureSettings)],1);
   dispatch("actual nearest card depth",p.depth,group,gx,gy);
   dispatch("actual primitive tie competition",p.winner,group,gx,gy);
   dispatch("publish true world triangle samples",p.capture,group,gx,gy);
   dispatch("actual active world source count",p.activeArgs,[b(0,a.hash),b(5,a.dispatchArgs)],1);
  }else if(plan.motion.length>0){
   const movedTasks:number[]=[];
   for(const ordinal of plan.motion){const begin=plan.plan.ordinalRanges[ordinal*4]!,n=plan.plan.ordinalRanges[ordinal*4+1]!;for(let j=0;j<n;j++)movedTasks.push(begin+j);}
   write(a.moved,Uint32Array.from(movedTasks));write(a.captureSettings,Uint32Array.of(movedTasks.length,0,0,0));
   const cards=movedTasks.length*6,gx=Math.min(cards,this.device.limits.maxComputeWorkgroupsPerDimension),gy=Math.ceil(cards/gx);
   if(gy>this.device.limits.maxComputeWorkgroupsPerDimension)throw new RangeError("Rigid source owner dispatch exceeds negotiated dimensions");
   const records=snapshot.generation.transforms.records;
   dispatch("advance actual changed rigid source cards",p.moveCards,[b(0,a.hash),b(1,a.surfaces),b(2,a.facts),b(3,a.materials),b(4,records),b(5,a.moved),b(6,a.captureSettings),b(7,snapshot.generation.source.sourceSnapshot)],gx,gy);
   write(a.moved,plan.motion);write(a.captureSettings,Uint32Array.of(plan.motion.length,0,0,0));
   dispatch("publish changed source transforms",p.moveTransforms,[b(0,a.hash),b(4,records),b(5,a.moved),b(6,a.captureSettings)],Math.ceil(plan.motion.length/64));
  }
  const update=plan.rebuild||this.published?.textureRevision!==textureRevision;
  if(update&&plan.plan.tasks.length>0){
   // Actual still-unknown source records are retried; a known physical
   // Native value does not depend on its physical VT page address.
   const eligible=m.materials.worldSurfaceSourceDemand(command);
   if(!eligible)throw new Error("Actual Native source direction-independence contract unavailable");
   command.clearBuffer(a.dirty,0,16);
   indirect("compact only unresolved physical sources",p.compact,[b(0,a.hash),b(1,a.surfaces),b(3,a.materials),b(4,a.dirty),b(12,eligible)],0,a.dispatchArgs);
   const batches=Math.ceil(a.capacity/a.span);
   write(a.materialSettings,Uint32Array.of(0,a.span,batches,Number(a.extended)));
   dispatch("publish actual source and Native work counts",p.prepare,[b(0,a.hash),b(4,a.dirty),b(6,a.batchArgs),b(7,a.materialSettings)],Math.ceil(batches/64));
   const feedback=m.acquireVtQueryFeedback(command);
   for(let first=0;first<a.capacity;first+=a.span){
    const n=Math.min(a.span,a.capacity-first),off=(first/a.span)*WORLD_SURFACE_DISPATCH_BYTES;
    write(a.materialSettings,Uint32Array.of(first,n,batches,Number(a.extended)));
    indirect("gather actual geometry source sample",p.gather,[b(1,a.surfaces),b(2,a.facts),b(4,a.dirty),b(7,a.materialSettings),b(8,a.rays),b(9,a.hits),b(10,a.compatibility),b(11,a.localMaterials)],off+16);
    const attr=command.beginComputePass({label:"SourceSurface/resolve actual source attributes"},418);
    query.encodeHitAttributes(command,a.rays,a.hits,n,attr,0,0,a.batchArgs,off+16,false);attr.end();
    m.materials.encode(command,a.hits,a.compatibility,false,feedback,n,undefined,a.batchArgs,off,418,"SourceSurface",undefined,0,0,a.batchArgs,off+32,false,a.localMaterials);
    indirect("publish actual supported Native closure",p.publish,[b(0,a.hash),b(1,a.surfaces),b(2,a.facts),b(3,a.materials),b(4,a.dirty),b(7,a.materialSettings),b(11,a.localMaterials)],off+16);
   }
  }
  const committed={...plan,textureRevision};
  command.observeSubmission({submitted:()=>{this.published=committed;},aborted:()=>{this.prepared=null;this.encodedCommand=null;},failed:()=>{this.published=null;this.prepared=null;this.encodedCommand=null;}});
 }
 observe(command:GPUCommandContext):void{this.require().observe(command);}
 destroy():void{
  this.stopped=true;this.prepared=null;this.published=null;const a=this.allocation;this.allocation=null;if(a)void a.retire();
 }
}

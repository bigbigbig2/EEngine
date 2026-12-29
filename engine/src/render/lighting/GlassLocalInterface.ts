import type {GraphicsContext} from "../../gpu/GraphicsContext.js";
import type {GPUCommandContext} from "../../framegraph/GPUCommandContext.js";
import {PipelineCompilationQueue} from "../../gpu/PipelineCompilationQueue.js";
import {GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES,GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES} from "../../gpu/GeometryQueryDirectory.js";
import type {GiSceneQuery} from "../gi/GiSceneQuery.js";
import type {SecondaryMediumBounds,SecondaryUniformSolid} from "../gi/SecondaryMediumBounds.js";
import type {GiBroadUncertainRiskResources} from "../gi/GiBroadUncertainRisk.js";
import type {PackedSolidCertificate} from "../gi/SecondaryPackedSolidCertificate.js";
import {GiGpuOwner} from "../gi/GiGpuOwner.js";
import {GLASS_LOCAL_INTERFACE_WGSL,glassLocalOpticalInterfaceWgsl,glassLocalOpticalResolveWgsl} from "../../shaders/lighting/glass_local_interface.js";

const bitsBuffer=new ArrayBuffer(4),fb=new Float32Array(bitsBuffer),ub=new Uint32Array(bitsBuffer);
function bits(x:number):number{fb[0]=x;return ub[0]!;}
export interface GlassLocalNode {readonly min:readonly number[];readonly max:readonly number[];readonly escape:number;readonly triangles:readonly number[]}
/** One small private stackless acceleration projection of the actual immutable
 * per-solid decoded triangles. Exact geometry is unchanged; leaf order is
 * never used as source primitive identity. */
export function buildGlassLocalNodes(triangles:Float32Array):GlassLocalNode[]|null{
 if(triangles.length===0||triangles.length%9!==0||!Array.from(triangles).every(Number.isFinite))return null;
 const bounds=Array.from({length:triangles.length/9},(_,i)=>{
   const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity];
   for(let v=0;v<3;v++)for(let a=0;a<3;a++){const x=triangles[i*9+v*3+a]!;lo[a]=Math.min(lo[a]!,x);hi[a]=Math.max(hi[a]!,x);}
   return {lo,hi};
 });
 const nodes:GlassLocalNode[]=[];
 const emit=(ids:number[])=>{
   const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
   for(const id of ids)for(let a=0;a<3;a++){min[a]=Math.min(min[a]!,bounds[id]!.lo[a]!);max[a]=Math.max(max[a]!,bounds[id]!.hi[a]!);}
   const index=nodes.length;nodes.push({min,max,escape:0,triangles:[]});
   if(ids.length<=4){nodes[index]={min,max,escape:nodes.length,triangles:ids};return;}
   // Centroid split along the actual longest occupied axis.
   let axis=0;for(let a=1;a<3;a++)if(max[a]!-min[a]!>max[axis]!-min[axis]!)axis=a;
   ids.sort((a,b)=>(bounds[a]!.lo[axis]!+bounds[a]!.hi[axis]!)-(bounds[b]!.lo[axis]!+bounds[b]!.hi[axis]!)||a-b);
   const mid=ids.length>>>1;emit(ids.slice(0,mid));emit(ids.slice(mid));
   nodes[index]={min,max,escape:nodes.length,triangles:[]};
 };
 emit(Array.from({length:bounds.length},(_,i)=>i));return nodes;
}

type SourceAddress={at:number;packed:number;leaf:number;cluster:number;segment:number};
export function appendGlassLocalOwner(words:number[],solid:SecondaryUniformSolid,cert:PackedSolidCertificate,rows:Uint32Array):boolean{
 // This profile is a low-cost alternative, not a support or geometry cap:
 // more complex closed shells retain exactly the regular BVH/native route.
 if(cert.componentCount!==1||solid.mirror===true||!cert.localTriangles||cert.triangles>256||!cert.clusters?.length)return false;
 const nodes=buildGlassLocalNodes(cert.localTriangles);if(!nodes)return false;
 const byLeaf=new Map<number,number>();for(let k=0;k<rows.length;k+=8)if(rows[k]===solid.product&&rows[k+1]===solid.generation&&rows[k+3]===solid.reference)byLeaf.set(rows[k+7]!,k);
 const addresses:SourceAddress[]=[];const ranges:{at:number;count:number;begin:number}[]=[];
 for(const leaf of cert.clusters){
  const off=byLeaf.get(leaf.cluster);if(off===undefined||rows[off+6]!==leaf.count||leaf.cluster>=0x7fffffff)return false;
  const at=rows[off+4]!,row=rows[off+5]!,segment=at-GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES/4-row*GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES/4;
  if(segment<0)return false;ranges.push({at,count:leaf.count,begin:addresses.length});
  for(let local=0;local<leaf.count;local++)addresses.push({at,packed:(row<<7)|local,leaf:leaf.cluster,cluster:rows[off+2]!,segment});
 }
 if(addresses.length!==cert.triangles||cert.localTriangles.length!==addresses.length*9)return false;
 const entry=words.length;words.push(0,0,0,0,solid.material,solid.product,solid.generation,solid.reference);
 // Exact frozen scalar interface payload, absent for every unproven source.
 // Original local geometry offsets point beyond it; no extra per-ray resource.
 const surface=solid.surface;words.push(Number(!!surface),...Array.from({length:7},(_,i)=>bits(surface?.[i]??0)),...(solid.optics??[0,0,0,0]).map(bits));
 const nodeStart=words.length;words.push(...Array(nodes.length*12).fill(0));
 const rowStart=words.length;words.push(...Array(ranges.length*4).fill(0));
 const triAddress=new Uint32Array(addresses.length);
 for(let i=0;i<nodes.length;i++){
  const node=nodes[i]!,at=nodeStart+i*12,start=words.length;
  words[at]=bits(node.min[0]!);words[at+1]=bits(node.min[1]!);words[at+2]=bits(node.min[2]!);words[at+3]=node.escape;
  words[at+4]=bits(node.max[0]!);words[at+5]=bits(node.max[1]!);words[at+6]=bits(node.max[2]!);words[at+7]=node.triangles.length;
  words[at+8]=start;
  for(const t of node.triangles){
   triAddress[t]=words.length;const a=addresses[t]!,q=t*9;const tri=cert.localTriangles;
   words.push(bits(tri[q]!),bits(tri[q+1]!),bits(tri[q+2]!),a.at,
              bits(tri[q+3]!),bits(tri[q+4]!),bits(tri[q+5]!),a.packed,
              bits(tri[q+6]!),bits(tri[q+7]!),bits(tri[q+8]!),a.leaf,
              a.cluster,a.segment,0,0);
  }
 }
 for(let r=0;r<ranges.length;r++){const q=ranges[r]!,at=rowStart+r*4;
  words[at]=q.at;words[at+1]=q.count;words[at+2]=words.length;
  for(let k=0;k<q.count;k++)words.push(triAddress[q.begin+k]!);
 }
 words[entry]=nodeStart;words[entry+1]=nodes.length;words[entry+2]=rowStart;words[entry+3]=ranges.length;
 words[4+solid.ordinal]=entry;return true;
}
type LocalInterfacePipelines={local:GPUComputePipeline;resolve:GPUComputePipeline|null};
type Task={ready:LocalInterfacePipelines|null,promise:Promise<LocalInterfacePipelines>};
const pipelines=new WeakMap<GPUDevice,Map<number,Task>>();
function pipeline(device:GPUDevice,banks:number,medium:boolean):Task{
 let cache=pipelines.get(device);if(!cache){cache=new Map();pipelines.set(device,cache);}
 const key=banks+(medium?4:0);let p=cache.get(key);if(!p){const label=banks>0?"Glass current local exact interface and native scalar closure":"Glass current local exact interface producer";
  const queue=PipelineCompilationQueue.forDevice(device);
  const compile=(name:string,code:string)=>queue.run(()=>device.createComputePipelineAsync({label:name,layout:"auto",compute:{module:device.createShaderModule({label:name,code}),entryPoint:"main"}}),name);
  const promise=Promise.all([compile(label,banks>0?glassLocalOpticalInterfaceWgsl(banks,medium):GLASS_LOCAL_INTERFACE_WGSL),banks>0?compile("Local actual solid prefix source resolution",glassLocalOpticalResolveWgsl(medium)):Promise.resolve(null)]).then(([local,resolve])=>({local,resolve}));
  p={ready:null,promise};const task=p;promise.then(v=>{task.ready=v;},()=>{if(cache!.get(key)===task)cache!.delete(key);});cache.set(key,p);}
 return p;
}
class TableOwner extends GiGpuOwner{
 readonly data:GPUBuffer;private current:Uint32Array|null=null;
 constructor(graphics:GraphicsContext,bytes:number){super(graphics.device,"Glass actual closed-source geometry publication",bytes,graphics.resource_accounting);this.data=this.allocate("current source local nodes and triangles",bytes,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);}
 publish(command:GPUCommandContext,words:Uint32Array):void{
  if(this.current!==words){const upload=command.allocateStagingSlice(words,4,65536);command.copyBufferToBuffer(upload.buffer,upload.offset,this.data,0,words.byteLength);this.current=words;
   command.onAborted.addOne(()=>{if(this.current===words)this.current=null;});}
  this.observe(command);
 }
}
export interface GlassLocalInterfaceBuffers{
 readonly rays:GPUBuffer;readonly args:GPUBuffer;readonly map:GPUBuffer;readonly paths:GPUBuffer;readonly hits:GPUBuffer;readonly worldSelected:GPUBuffer;readonly materialSelected:GPUBuffer;readonly routeBytes:number;readonly wave:GPUBuffer;readonly exactMaterials:GPUBuffer;readonly extensionCounter:GPUBuffer;
}
export interface GlassLocalInterfacePrepared{
 readonly sourceCount:number;readonly materialSourceCount:number;readonly prefix:boolean;
 encode(command:GPUCommandContext,input:GlassLocalInterfaceBuffers,sharedPass?:GPUComputePassEncoder):void;
 resolve(command:GPUCommandContext,input:GlassLocalInterfaceBuffers,results:GPUBuffer,outgoing:GPUBuffer,sharedPass?:GPUComputePassEncoder):void;
}
export class GlassLocalInterface{
 private table:TableOwner|null=null;
 private sourcePlan:{query:GiSceneQuery,key:string,readyKey:string,pending:boolean,words:Uint32Array,sourceCount:number;materialSourceCount:number}|null=null;
 private readonly retired:Promise<void>[]=[];
 constructor(private readonly graphics:GraphicsContext){}
 prepare(command:GPUCommandContext,query:GiSceneQuery,mediumBounds:SecondaryMediumBounds|undefined,allSceneBounds:GiBroadUncertainRiskResources|undefined,lease:number,optical:boolean,medium:boolean):GlassLocalInterfacePrepared|null{
  if(command.closed||!query.valid||lease===0||!allSceneBounds||allSceneBounds.commandId!==command.id||allSceneBounds.lease!==lease||!mediumBounds?.uniformSolids?.length)return null;
  const geometry=query.geometryAttributeResources;if(!geometry)return null;
  const banks=optical&&mediumBounds.uniformSolids.some(s=>!!s.surface)&&geometry.bankCount+13<=this.graphics.device.limits.maxStorageBuffersPerShaderStage?geometry.bankCount:0;
  const p=pipeline(this.graphics.device,banks,medium&&banks>0);if(!p.ready)return null;
  const rows=query.sceneSurfaceRows;if(!rows)return null;
  const solids=mediumBounds.uniformSolids;const sourceCount=query.instanceSource.count;
  const key=lease+"|"+sourceCount+"|"+solids.map(s=>[s.ordinal,s.material,s.product,s.generation,s.reference,Number(s.mirror),...s.optics,...(s.surface??[])].join(",")).join(";");
  let plan=this.sourcePlan;
  if(!plan||plan.query!==query||plan.key!==key||plan.pending){
   const ready:{solid:SecondaryUniformSolid;certificate:PackedSolidCertificate}[]=[];let pending=false;
   for(const s of solids){
    if(s.ordinal<0||s.ordinal>=sourceCount)continue;const actual=query.packedSolidCertificateStatus(command,s);
    if(actual.status==="pending"){pending=true;continue;}
    if(actual.status==="certified")ready.push({solid:s,certificate:actual.certificate});
   }
   const readyKey=ready.map(r=>r.solid.ordinal).join(",");
   // Exact topology certificates are immutable within this source query.
   // Rebuild only when the actual admitted source set changes, not while
   // another source's certificate is still pending on a subsequent frame.
   if(plan?.query===query&&plan.key===key&&plan.readyKey===readyKey)plan={...plan,pending};
   else{
    const words=Array(4+sourceCount).fill(0) as number[];words[0]=sourceCount;words[1]=lease;let accepted=0,materialSourceCount=0;
    for(const r of ready)if(appendGlassLocalOwner(words,r.solid,r.certificate,rows)){accepted++;materialSourceCount+=Number(!!r.solid.surface);}
    words[2]=words.length;words[3]=accepted;plan={query,key,readyKey,pending,words:Uint32Array.from(words),sourceCount:accepted,materialSourceCount};
   }
   this.sourcePlan=plan;
  }
  if(plan.sourceCount===0)return null;
  const bytes=plan.words.byteLength;if(bytes>this.graphics.device.limits.maxStorageBufferBindingSize)return null;
  if(!this.table||!this.table.valid||this.table.data.size<bytes){if(this.table)this.retired.push(this.table.retire());this.table=new TableOwner(this.graphics,Math.max(16,2**Math.ceil(Math.log2(bytes))));}
  this.table.publish(command,plan.words);query.observe(command);
  const device=this.graphics.device,pipe=p.ready.local,resolve=p.ready.resolve,table=this.table.data;
  const g1=device.createBindGroup({layout:pipe.getBindGroupLayout(1),entries:[
   {binding:0,resource:{buffer:table,size:bytes}},{binding:1,resource:{buffer:allSceneBounds.buffer,size:allSceneBounds.size}},
   {binding:2,resource:{buffer:geometry.sourceSnapshot}},{binding:3,resource:{buffer:geometry.transforms}},
   {binding:4,resource:{buffer:geometry.directories}}
  ]});
  const g2=banks>0?device.createBindGroup({layout:pipe.getBindGroupLayout(2),entries:geometry.banks.map((buffer,binding)=>({binding,resource:{buffer}}))}):null;
  return {sourceCount:plan.sourceCount,materialSourceCount:banks>0?plan.materialSourceCount:0,prefix:resolve!==null,encode:(cmd,x,sharedPass)=>{
   if(cmd!==command||cmd.closed)throw new Error("stale exact local interface publication");
   const group=device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[
    {binding:0,resource:{buffer:x.args,size:16}},{binding:1,resource:{buffer:x.wave,size:16}},
    {binding:2,resource:{buffer:x.rays}},{binding:3,resource:{buffer:x.map}},{binding:4,resource:{buffer:x.paths}},
    {binding:5,resource:{buffer:x.hits}},{binding:6,resource:{buffer:x.worldSelected,size:x.routeBytes}},...(banks>0?[{binding:8,resource:{buffer:x.exactMaterials}}]:[{binding:7,resource:{buffer:x.materialSelected,size:x.routeBytes}}])
   ]});
   const pass=sharedPass??cmd.beginComputePass({label:"Current exact local optical interface"},400);
   pass.setPipeline(pipe);pass.setBindGroup(0,group);pass.setBindGroup(1,g1);if(g2)pass.setBindGroup(2,g2);pass.dispatchWorkgroupsIndirect(x.args,16);
   if(!sharedPass)pass.end();
  },resolve:(cmd,x,results,outgoing,sharedPass)=>{
   if(!resolve||cmd!==command||cmd.closed)throw new Error("stale actual local prefix resolve");
   const group=device.createBindGroup({layout:resolve.getBindGroupLayout(0),entries:[
    {binding:0,resource:{buffer:x.args,size:16}},{binding:1,resource:{buffer:x.wave,size:16}},
    {binding:2,resource:{buffer:x.map}},{binding:3,resource:{buffer:x.paths}},{binding:4,resource:{buffer:x.exactMaterials}},
    {binding:5,resource:{buffer:x.worldSelected,size:x.routeBytes}},{binding:6,resource:{buffer:x.materialSelected,size:x.routeBytes}},
    {binding:7,resource:{buffer:results}},{binding:8,resource:{buffer:outgoing}},{binding:9,resource:{buffer:x.rays}},{binding:10,resource:{buffer:x.hits}}
   ]});
   const pass=sharedPass??cmd.beginComputePass({label:"Actual paid local prefix residual world frontier"},400);
   pass.setPipeline(resolve);pass.setBindGroup(0,group);pass.dispatchWorkgroupsIndirect(x.args,16);if(!sharedPass)pass.end();
  }};
 }
 retire():Promise<void>{const pending=[...this.retired];if(this.table)pending.push(this.table.retire());this.table=null;this.sourcePlan=null;return Promise.all(pending).then(()=>undefined);}
}


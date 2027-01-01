import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { GeometryMeshSdfSourceV1 } from "../../assets/geometry-product/GeometryMeshSdfSourceV1.js";
import { MESH_SDF_BRICK_BYTES_V1, MESH_SDF_BRICKS_PER_PAGE_V1, meshSdfPageBricksV1 } from "../../assets/MeshSdfFormatV1.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import { WORLD_DISTANCE_FIELD_WGSL, WORLD_DISTANCE_HIT_BYTES, WORLD_DISTANCE_WORKGROUP } from "../../shaders/transport/world_distance_field.js";
export { WORLD_DISTANCE_HIT_BYTES, WORLD_DISTANCE_HIT_WGSL, WORLD_DISTANCE_DEPARTURE_BIT, WORLD_DISTANCE_SHADOW_BIT } from "../../shaders/transport/world_distance_field.js";

const BAD=0xffffffff;
const BRICK_WORDS=MESH_SDF_BRICK_BYTES_V1/4;
const DEFAULT_BYTES=64*1024*1024;
type Capture={keys:Uint32Array; products:readonly VirtualGeometryResidency[]};
type Plan={source:GeometryMeshSdfSourceV1; local:number; base:number; table:number; capacity:number; pages:number; first:number; count:number; valid:boolean};
const hash=(k:number)=>{let v=k>>>0;v=Math.imul(v^(v>>>16),0x7feb352d);v=Math.imul(v^(v>>>15),0x846ca68b);return (v^(v>>>16))>>>0;};
const same=(a:Capture|null,b:Capture)=>a!==null&&a.keys.length===b.keys.length&&a.products.length===b.products.length&&
  a.products.every((p,i)=>p===b.products[i])&&a.keys.every((k,i)=>k===b.keys[i]);
const key=(slot:number,gen:number,ref:number)=>slot+"/"+gen+"/"+ref;

/** Pack only the world ordinals' actual mip0 asset bricks; each product is
 * read once, no BLAS dependencies or global voxelization. Empty hash entries
 * are legal out-of-band only for fully authenticated selected assets.
 * Product generation (not page residency or frame revision) owns the SDF.
 * Unsupported/missing pages invalidate entire affected asset, never become
 * an empty part of the field. */
async function loadAtlas(capture:Capture,maximumBytes:number,signal:AbortSignal):Promise<Uint32Array<ArrayBuffer>>{
  const count=capture.keys.length/3;const directoryWords=Math.max(16,count*4);
  if(directoryWords*4>maximumBytes)throw new RangeError("World distance field ordinal directory exceeds buffer admission");
  let words=directoryWords;
  const needed=new Map<VirtualGeometryResidency,Set<number>>();
  const products=new Map(capture.products.map(p=>[p.productTableSlot,p]));
  for(let i=0;i<count;i++){
    const slot=capture.keys[3*i]!,gen=capture.keys[3*i+1]!,ref=capture.keys[3*i+2]!;
    const p=products.get(slot);if(p===undefined||p.productGeneration!==gen||ref<p.assetReferenceBegin)continue;
    let n=needed.get(p);if(!n){n=new Set();needed.set(p,n);}n.add(ref-p.assetReferenceBegin);
  }
  const plans=new Map<string,Plan>();const sources=new Map<GeometryMeshSdfSourceV1,Plan[]>();
  for(const [product,indices] of needed){
    signal.throwIfAborted();
    let source:GeometryMeshSdfSourceV1|null=null;
    try{source=await product.openMeshSdf(signal);}catch{signal.throwIfAborted();continue;}
    if(source===null)continue;
    for(const local of indices){
      const a=source.section.assets[local];if(!a)continue;
      const first=a.firstBrick[0]!,brickCount=a.brickCount[0]!,dims=a.gridBricks[0]!;
      if(!brickCount||!dims.every(x=>x>0)||dims[0]*dims[1]*dims[2]>=BAD)continue;
      // Load <= 50% occupancy, O(1) expected brick lookup instead of a
      // binary search at every distance step. Full collision termination.
      const capacity=2**Math.ceil(Math.log2(Math.max(2,brickCount*2)));
      const required=12+capacity*2+brickCount*BRICK_WORDS;
      if(!Number.isSafeInteger(required)||(words+required)*4>maximumBytes)continue;
      const plan:Plan={source,local,base:words,table:words+12,capacity,pages:words+12+capacity*2,first,count:brickCount,valid:true};
      words+=required;
      plans.set(key(product.productTableSlot,product.productGeneration,product.assetReferenceBegin+local),plan);
      let list=sources.get(source);if(!list){list=[];sources.set(source,list);}list.push(plan);
    }
  }
  const buffer=new ArrayBuffer(words*4),u=new Uint32Array(buffer),f=new Float32Array(buffer),bytes=new Uint8Array(buffer);
  for(let i=0;i<count;i++)u[i*4]=BAD;
  for(const [source,list] of sources){
    const pageTargets=new Map<number,{plan:Plan;brick:number;destination:number}[]>();
    for(const p of list){
      const a=source.section.assets[p.local]!,dim=a.gridBricks[0]!;
      f.set(a.origin,p.base);f[p.base+3]=a.brixelSize;u.set(dim,p.base+4);u[p.base+7]=a.flags;
      u[p.base+8]=p.table;u[p.base+9]=p.capacity-1;u.fill(BAD,p.table,p.pages);
      for(let j=0;j<p.count;j++){
        const brick=p.first+j,x=source.section.brickCoords[brick*3]!,y=source.section.brickCoords[brick*3+1]!,z=source.section.brickCoords[brick*3+2]!;
        const k=(z*dim[1]+y)*dim[0]+x,dst=p.pages+j*BRICK_WORDS;
        let h=hash(k)&(p.capacity-1);
        while(u[p.table+2*h]!==BAD)h=(h+1)&(p.capacity-1);
        u[p.table+2*h]=k;u[p.table+2*h+1]=dst;
        const page=Math.floor(brick/MESH_SDF_BRICKS_PER_PAGE_V1);
        let target=pageTargets.get(page);if(!target){target=[];pageTargets.set(page,target);}
        target.push({plan:p,brick,destination:dst});
      }
    }
    // Each decoded page is consumed once then released. Do not retain all
    // CPU pages, and keep I/O concurrency bounded independently of ray work.
    const pages=[...pageTargets.entries()];
    for(let first=0;first<pages.length;first+=8){
      signal.throwIfAborted();
      await Promise.all(pages.slice(first,first+8).map(async ([page,targets])=>{
        try{
          const data=await source.readPage(page,signal);
          if(data.byteLength!==meshSdfPageBricksV1(source.section.brickCount,page)*MESH_SDF_BRICK_BYTES_V1)throw new RangeError("Incomplete mesh SDF page");
          for(const {brick,destination} of targets){
            const off=(brick%MESH_SDF_BRICKS_PER_PAGE_V1)*MESH_SDF_BRICK_BYTES_V1;
            bytes.set(data.subarray(off,off+MESH_SDF_BRICK_BYTES_V1),destination*4);
          }
        }catch{signal.throwIfAborted();for(const {plan} of targets)plan.valid=false;}
      }));
    }
  }
  for(let i=0;i<count;i++){
    const slot=capture.keys[3*i]!,gen=capture.keys[3*i+1]!,ref=capture.keys[3*i+2]!;
    const plan=plans.get(key(slot,gen,ref));u.set([plan?.valid?plan.base:BAD,slot,gen,ref],4*i);
  }
  return u;
}

class DistanceAtlas extends GiGpuOwner {
  readonly atlas:GPUBuffer;readonly control:GPUBuffer;readonly emptyDispatch:GPUBuffer;
  constructor(device:GPUDevice,words:Uint32Array<ArrayBuffer>,accounting?:ResourceAccounting){
    super(device,"Transport/world SDF",words.byteLength+32,accounting);
    try{
      this.atlas=this.allocate("authenticated sparse mip0 bricks",words.byteLength,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);
      this.control=this.allocate("current distance route control",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
      this.emptyDispatch=this.allocate("non-indirect route",16,GPUBufferUsage.STORAGE);
      device.queue.writeBuffer(this.atlas,0,words);
    }catch(error){void this.retire();throw error;}
  }
}

type Indirect=GPUBuffer|Readonly<{buffer:GPUBuffer;offset:number}>;
/** Ordinary low-frequency geometry producer. Never invokes exact BLAS or
 * publishes a material or lighting claim. Uses the existing current TLAS and
 * affine scene publication; immutable asset field data is loaded off-frame. */
export class WorldDistanceField{
  private pipeline:GPUComputePipeline|null=null;
  private compiling=false;
  private compilation:Promise<void>|null=null;
  private pipelineError:unknown=null;
  private failedCapture:{capture:Capture;error:unknown}|null=null;
  private current:{capture:Capture;owner:DistanceAtlas}|null=null;
  private pending:{capture:Capture;abort:AbortController;task:Promise<void>}|null=null;
  private dead=false;
  private retirement:Promise<void>=Promise.resolve();
  private readonly maximumBytes:number;
  get allocatedBytes(){return this.current?.owner.byteLength??0;}
  get error():unknown{return this.pipelineError??this.failedCapture?.error??null;}
  get pendingWork():Promise<void>|null{return this.pending?.task??this.compilation;}
  constructor(private readonly device:GPUDevice,private readonly accounting?:ResourceAccounting,maximumBytes=DEFAULT_BYTES,private readonly wakeup?:()=>void){
    this.maximumBytes=Math.floor(Math.min(maximumBytes,device.limits.maxStorageBufferBindingSize,device.limits.maxBufferSize)/4)*4;
    void device.lost.then(()=>this.destroy());
  }
  prepare(snapshot:WorldSceneQuerySnapshot):boolean{
    if(this.dead||snapshot.command.device!==this.device||!snapshot.generation||!snapshot.query||!snapshot.epochsConsistent)return false;
    if(this.device.limits.maxStorageBuffersPerShaderStage<7||this.maximumBytes<96||this.pipelineError!==null)return false;
    if(!this.compiling&&!this.pipeline&&!this.pipelineError){
      this.compiling=true;
      const module=this.device.createShaderModule({label:"Transport/world sparse SDF",code:WORLD_DISTANCE_FIELD_WGSL});
      this.compilation=PipelineCompilationQueue.forDevice(this.device).run(()=>this.device.createComputePipelineAsync({
        label:"Transport/world sparse SDF",layout:"auto",compute:{module,entryPoint:"main"}
      }),"Transport/world sparse SDF",PipelineCompilationPriority.Normal).then(p=>{if(!this.dead)this.pipeline=p;},e=>{this.pipelineError=e;}).finally(()=>{this.compiling=false;this.compilation=null;this.wakeup?.();});
    }
    const g=snapshot.generation;
    const capture:Capture={keys:g.source.geometryKeys,products:g.products};
    if(this.current&&same(this.current.capture,capture))return this.pipeline!==null&&this.current.owner.valid;
    if(this.pending&&same(this.pending.capture,capture))return false;
    if(this.failedCapture&&same(this.failedCapture.capture,capture))return false;
    if(this.pending){
      // Do not start another decode arena while an abandoned load is alive.
      this.pending.abort.abort();return false;
    }
    const saved:Capture={keys:capture.keys.slice(),products:[...capture.products]},abort=new AbortController();
    const old=this.current;this.current=null;this.failedCapture=null;
    if(old)this.retirement=Promise.all([this.retirement,old.owner.retire()]).then(()=>undefined);
    const retired=this.retirement;
    const task=loadAtlas(saved,this.maximumBytes-32,abort.signal).then(async words=>{
      await retired;
      if(this.dead||abort.signal.aborted)return;
      const next=new DistanceAtlas(this.device,words,this.accounting);
      this.current={capture:saved,owner:next};
    }).catch(error=>{if(!abort.signal.aborted)this.failedCapture={capture:saved,error};}).finally(()=>{
      if(this.pending?.abort===abort)this.pending=null;this.wakeup?.();
    });
    this.pending={capture:saved,abort,task};
    return false;
  }
  encode(command:GPUCommandContext,snapshot:WorldSceneQuerySnapshot,rays:GPUBuffer,hits:GPUBuffer,count:number,actualDispatch?:Indirect,offset=0):boolean{
    if(!Number.isSafeInteger(count)||count<0)return false;
    if(count===0)return true;
    if(command!==snapshot.command||!this.prepare(snapshot)||!this.current||!this.pipeline||!snapshot.query||!snapshot.generation)return false;
    if(rays.size<count*48||hits.size<count*WORLD_DISTANCE_HIT_BYTES||
      rays.size>this.device.limits.maxStorageBufferBindingSize||hits.size>this.device.limits.maxStorageBufferBindingSize)return false;
    const field=this.current.owner;field.observe(command);
    let args:GPUBuffer=field.emptyDispatch,word=BAD;
    if(actualDispatch!==undefined){
      if("buffer" in actualDispatch){args=actualDispatch.buffer;offset=actualDispatch.offset;}else args=actualDispatch;
      if(offset<0||offset%4!==0||offset+16>args.size)return false;
      word=offset/4+3;
    }
    snapshot.query.observe(command);
    snapshot.query.ensureTopLevelBuilt(command);
    const candidates=snapshot.query.topLevelCandidates;
    // Both current TLAS builders preserve every active ordinal, including
    // invalid/non-VG rows as unbounded leaves. No extra CPU scene scan.
    const maximum=this.device.limits.maxComputeWorkgroupsPerDimension;
    const groups=Math.ceil(count/WORLD_DISTANCE_WORKGROUP),x=Math.min(groups,maximum),y=Math.ceil(groups/x);
    if(y>maximum)return false;
    if(actualDispatch!==undefined&&groups>maximum)return false;
    const cfg=Uint32Array.of(count,word,0,x*WORLD_DISTANCE_WORKGROUP);
    command.writeBuffer(field.control,0,cfg.buffer,0,16);
    const pass=command.beginComputePass({label:"Transport/world distance field"},400);
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0,this.device.createBindGroup({layout:this.pipeline.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:candidates.top}},{binding:1,resource:{buffer:candidates.limits,size:16}},
      {binding:2,resource:{buffer:candidates.instances}},{binding:3,resource:{buffer:candidates.transforms}},
      {binding:4,resource:{buffer:field.atlas}},{binding:5,resource:{buffer:rays}},{binding:6,resource:{buffer:hits}},
      {binding:7,resource:{buffer:args}},{binding:8,resource:{buffer:field.control}}
    ]}));
    if(actualDispatch!==undefined)pass.dispatchWorkgroupsIndirect(args,offset);
    else pass.dispatchWorkgroups(x,y);
    pass.end();return true;
  }
  destroy():void{
    if(this.dead)return;this.dead=true;this.pending?.abort.abort();
    if(this.current)this.retirement=Promise.all([this.retirement,this.current.owner.retire()]).then(()=>undefined);this.current=null;this.pipeline=null;
  }
  async retire():Promise<void>{
    const p=this.pending;this.destroy();
    await Promise.all([p?.task,this.retirement]);
  }
}


import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { GPU_INSTANCE_FLAGS as F } from "../../gpu/GpuInstanceAbi.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";
import type { GiBroadUncertainRiskResources } from "./GiBroadUncertainRisk.js";
import { giSceneSurfaceTaskRows } from "./GiSceneSurfaceDemand.js";
import { GI_SCENE_SURFACE_TASK_WORDS, GI_SCENE_SURFACE_SAMPLE_BYTES } from "../../shaders/gi/gi_scene_surface_demand.js";
import {
  GI_WORLD_CARD_GRID, GI_WORLD_CARD_GRID_COVERAGE_OFFSET, GI_WORLD_CARD_GRID_REJECT,
  GI_WORLD_CARD_GRID_MARK_WGSL, GI_WORLD_CARD_GRID_SEAL_WGSL, giWorldCardGridBuildWgsl, giWorldCardGridBytes
} from "../../shaders/gi/gi_world_card_grid.js";

const G = GI_WORLD_CARD_GRID;
const CELL_COUNT=G.levels*G.cellsPerLevel;
const SAMPLE_CAPACITY=32768;
const SAMPLE_ARGS_WGSL=/* wgsl */`
@group(0) @binding(0) var<storage,read> receipt:array<u32>;
@group(0) @binding(1) var<storage,read_write> args:array<u32>;
@compute @workgroup_size(1) fn main(){
 let n=min(receipt[0],${SAMPLE_CAPACITY}u);
 args[0]=(n+63u)/64u;args[1]=1u;args[2]=1u;args[3]=n;
}
`;
export interface GiWorldCardGridResources {
  readonly buffer: GPUBuffer;
  readonly size: number;
  readonly lease: number;
  readonly commandId: number;
  /** Actual current instance owners, not flags copied into an aged card. */
  readonly sources:GPUBuffer;
  readonly surfaceSamples: import("./GiSceneSurfaceDemand.js").GiSceneSurfaceDemandResources & {readonly cellIds:GPUBuffer};
}
export interface GiWorldCardGridPlan {
  readonly tasks: Uint32Array;
  readonly sourceDebt: Uint32Array;
}
/** Membership uses the same true instance/cluster rows as retained surface
 * capture, plus the complete-cut witness. A mere partial row set never
 * certifies empty world cells. GPU completion decrements the task debt only
 * after every real triangle has been decoded and published. */
export function planGiWorldCardGrid(
  rows: Uint32Array, geometryKeys: Uint32Array, flags: Uint32Array, count: number,
  completeAssets: ReadonlySet<string>, packedDynamicMask?: Uint32Array
): GiWorldCardGridPlan {
  const raw = giSceneSurfaceTaskRows(rows, geometryKeys, flags, count, packedDynamicMask);
  const accepted: number[] = [];
  const sourceDebt = new Uint32Array(count);
  for (let i=0;i<raw.length;i+=GI_SCENE_SURFACE_TASK_WORDS) {
    const ordinal=raw[i]!;
    const sourceFlags=flags[ordinal]!;
    const key=geometryKeys[ordinal*3]+":"+geometryKeys[ordinal*3+1]+":"+geometryKeys[ordinal*3+2];
    if (ordinal>=count||(sourceFlags&F.VirtualGeometry)===0||
        (sourceFlags&GI_WORLD_CARD_GRID_REJECT)!==0||!completeAssets.has(key)) continue;
    for (let j=0;j<GI_SCENE_SURFACE_TASK_WORDS;j++) accepted.push(raw[i+j]!);
    sourceDebt[ordinal]=(sourceDebt[ordinal]??0)+1;
  }
  for (let i=0;i<count;i++) if (sourceDebt[i]!==0) sourceDebt[i]=(sourceDebt[i]!|G.coverageReady)>>>0;
  return {tasks:Uint32Array.from(accepted),sourceDebt};
}

function equal(a:Uint32Array|undefined,b:Uint32Array|undefined):boolean {
  if (a===b) return true;
  return a!==undefined&&b!==undefined&&a.length===b.length&&a.every((w,i)=>w===b[i]);
}

/** Geometry query accelerator for ordinary world/screen transport. Existing
 * exact geometry remains the sole authoritative representation. One bounded
 * 3-level cell grid and one bitset derived from the existing current TLAS
 * packet; no additional radiance or material owner. */
export class GiWorldCardGrid extends GiGpuOwner {
  private readonly grid:GPUBuffer;
  private readonly tasks:GPUBuffer;
  private readonly params:GPUBuffer;
  private readonly winners:GPUBuffer;
  private readonly samples:GPUBuffer;
  private readonly sampleCellIds:GPUBuffer;
  private readonly receipt:GPUBuffer;
  private readonly args:GPUBuffer;
  private sampleRevision=0;
  private plan:GiWorldCardGridPlan|null=null;
  private planQuery:GiSceneQuery|null=null;
  private revision=-1;
  private priorDynamic:Uint32Array|undefined;
  private priorFlags:Uint32Array|undefined;
  private version:{query:GiSceneQuery;plan:GiWorldCardGridPlan;lease:number;key:string;addressEpoch:number;revision:number}|null=null;
  private lastCommand:GPUCommandContext|null=null;
  private lastPublication:GiWorldCardGridResources|null=null;

  static allocationBytes(sourceCapacity=65536,taskCapacity=16384):number {
    return giWorldCardGridBytes(sourceCapacity)+taskCapacity*GI_SCENE_SURFACE_TASK_WORDS*4+16+CELL_COUNT*4+SAMPLE_CAPACITY*(GI_SCENE_SURFACE_SAMPLE_BYTES+4)+48;
  }
  private constructor(
    device:GPUDevice,accounting:ResourceAccounting|undefined,readonly bankCount:number,
    readonly sourceCapacity:number,readonly taskCapacity:number,
    private readonly build:GPUComputePipeline,private readonly mark:GPUComputePipeline,private readonly emit:GPUComputePipeline,private readonly finalize:GPUComputePipeline,private readonly seal:GPUComputePipeline
  ) {
    super(device,"GI current world card geometry grid",GiWorldCardGrid.allocationBytes(sourceCapacity,taskCapacity),accounting);
    this.grid=this.allocate("conservative geometry cells + current uncovered subtree mask",giWorldCardGridBytes(sourceCapacity),
      GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC);
    this.tasks=this.allocate("real instance cluster window",taskCapacity*GI_SCENE_SURFACE_TASK_WORDS*4,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);
    this.params=this.allocate("real task count",16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
    const storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST;
    this.winners=this.allocate("actual representative triangle selection",CELL_COUNT*4,storage);
    this.samples=this.allocate("actual cell representative source samples",SAMPLE_CAPACITY*GI_SCENE_SURFACE_SAMPLE_BYTES,storage);
    this.sampleCellIds=this.allocate("actual cell representative absolute grid addresses",SAMPLE_CAPACITY*4,storage);
    this.receipt=this.allocate("actual representative capacity receipt",32,storage|GPUBufferUsage.COPY_SRC);
    this.args=this.allocate("actual representative compact dispatch",16,storage|GPUBufferUsage.INDIRECT);
  }
  static async create(
    device:GPUDevice,accounting:ResourceAccounting|undefined,bankCount:number,sourceCapacity=65536,taskCapacity=16384
  ):Promise<GiWorldCardGrid|null> {
    if (!Number.isSafeInteger(sourceCapacity)||sourceCapacity<1||sourceCapacity>65536||
        !Number.isSafeInteger(taskCapacity)||taskCapacity<1||taskCapacity>device.limits.maxComputeWorkgroupsPerDimension||
        !Number.isInteger(bankCount)||bankCount<1||bankCount>4||
        device.limits.maxStorageBuffersPerShaderStage<bankCount+8||
        giWorldCardGridBytes(sourceCapacity)>Math.min(device.limits.maxBufferSize,device.limits.maxStorageBufferBindingSize)||
        taskCapacity*GI_SCENE_SURFACE_TASK_WORDS*4>Math.min(device.limits.maxBufferSize,device.limits.maxStorageBufferBindingSize)) return null;
    const queue=PipelineCompilationQueue.forDevice(device);
    const compile=(name:string,code:string)=>queue.run(()=>device.createComputePipelineAsync({
      label:name,layout:"auto",compute:{module:device.createShaderModule({label:name,code}),entryPoint:"main"}
    }),name);
    const [build,mark,emit,finalize,seal]=await Promise.all([
      compile("GI actual VG world card geometry raster",giWorldCardGridBuildWgsl(bankCount)),
      compile("GI actual uncovered TLAS subtree mask",GI_WORLD_CARD_GRID_MARK_WGSL),
      compile("GI actual cell representative source sample capture",giWorldCardGridBuildWgsl(bankCount,true)),
      compile("GI actual cell representative compact count",SAMPLE_ARGS_WGSL),
      compile("GI actual raw cell plane seal",GI_WORLD_CARD_GRID_SEAL_WGSL)
    ]);
    return new GiWorldCardGrid(device,accounting,bankCount,sourceCapacity,taskCapacity,build,mark,emit,finalize,seal);
  }

  encode(
    command:GPUCommandContext,query:GiSceneQuery,camera:readonly[number,number,number],
    lease:number,sourceRevision:number,packedDynamicMask?:Uint32Array,risk?:GiBroadUncertainRiskResources|null
  ):GiWorldCardGridResources|null {
    if (!this.valid||command.closed||!query.valid||!query.leasesValid||query.residentBankCount!==this.bankCount||
        !Number.isSafeInteger(lease)||lease<=0||lease>0xffffffff||!Number.isSafeInteger(sourceRevision)||
        !camera.every(x=>Number.isFinite(x)&&Math.abs(x)<2**20))return null;
    if(this.lastCommand===command&&this.lastPublication?.lease===lease)return this.lastPublication;
    const source=query.instanceSource,geometry=query.geometryAttributeResources;
    if (!geometry||!source.geometryKeys||!source.instanceFlags||source.count>this.sourceCapacity)return null;
    if(this.planQuery!==query||this.revision!==sourceRevision||this.plan===null||
       !equal(this.priorDynamic,packedDynamicMask)||!equal(this.priorFlags,source.instanceFlags)){
      const rows=query.sceneSurfaceRows,complete=query.sceneSurfaceGridCompleteAssets;
      if(!rows||!complete)return null;
      const next=planGiWorldCardGrid(rows,source.geometryKeys,source.instanceFlags,source.count,complete,packedDynamicMask);
      if(!this.plan||!equal(this.plan.tasks,next.tasks)||!equal(this.plan.sourceDebt,next.sourceDebt))this.plan=next;
      this.planQuery=query;this.revision=sourceRevision;
      this.priorDynamic=packedDynamicMask?.slice();this.priorFlags=source.instanceFlags.slice();
    }
    const plan=this.plan!;
    const center=camera.map(v=>Math.floor(v/8)*8);
    const key=center.join("/");
    if (!this.version||this.version.query!==query||this.version.plan!==plan||this.version.lease!==lease||
      this.version.key!==key||this.version.revision!==sourceRevision||this.version.addressEpoch!==query.addressEpoch) {
      const header=new Uint32Array(G.headerWords);
      const f=new Float32Array(header.buffer);
      header.set([G.magic,lease,source.count,this.sourceCapacity]);
      f.set(center,4);
      if(query.domain){
        const {low,high}=query.domain;
        if(!low.every((v,i)=>Number.isFinite(v)&&Number.isFinite(high[i])&&v<=high[i]!))return null;
        header[10]=1;f.set(low,12);f.set(high,16);
      }
      // Retire stale geometry and metadata together. GPU publisher owns the
      // candidate column after this encode, never a stale lighting slot.
      command.clearBuffer(this.grid);command.clearBuffer(this.winners);command.clearBuffer(this.receipt);
      const write=(data:Uint32Array,target:GPUBuffer,offset=0)=>{
        if(data.length===0)return;
        const staged=command.allocateStagingSlice(data,4,65536);
        command.copyBufferToBuffer(staged.buffer,staged.offset,target,offset,data.byteLength);
      };
      write(header,this.grid);
      write(plan.sourceDebt,this.grid,GI_WORLD_CARD_GRID_COVERAGE_OFFSET*4);
      const entry=(binding:number,buffer:GPUBuffer)=>({binding,resource:{buffer}});
      const baseEntries=[
        ...geometry.banks.map((b,i)=>entry(i,b)),entry(4,geometry.directories),entry(5,geometry.sourceSnapshot),
        entry(6,this.tasks),entry(7,this.grid),entry(8,this.params),entry(9,this.winners)];
      const groups=[
        this.device.createBindGroup({layout:this.build.getBindGroupLayout(0),entries:baseEntries}),
        this.device.createBindGroup({layout:this.emit.getBindGroupLayout(0),entries:[...baseEntries,entry(10,this.samples),entry(11,this.receipt),entry(12,this.sampleCellIds)]})
      ];
      const stride=this.taskCapacity*GI_SCENE_SURFACE_TASK_WORDS;
      // Complete every actual task in bounded dispatch windows. No fixed
      // prefix can be promoted to a valid empty cell.
      for(let phase=0;phase<2;phase++){
        if(phase===1){
          // Every actual cluster has completed its extrema and source debt.
          // Reuse the prior complement words in-place for covered microtiles.
          const seal=command.beginComputePass({label:"GI actual raw cell plane seal"},326);
          seal.setPipeline(this.seal);seal.setBindGroup(0,this.device.createBindGroup({layout:this.seal.getBindGroupLayout(0),entries:[entry(0,this.grid)]}));
          seal.dispatchWorkgroups(Math.ceil(CELL_COUNT/64));seal.end();
        }
        for(let first=0;first<plan.tasks.length;first+=stride){
        const rows=plan.tasks.subarray(first,Math.min(plan.tasks.length,first+stride));
        write(rows,this.tasks);write(Uint32Array.of(rows.length/GI_SCENE_SURFACE_TASK_WORDS,first/GI_SCENE_SURFACE_TASK_WORDS,SAMPLE_CAPACITY,0),this.params);
        const pass=command.beginComputePass({label:"GI actual world card geometry raster"},326);
        pass.setPipeline(phase===0?this.build:this.emit);pass.setBindGroup(0,groups[phase]!);pass.dispatchWorkgroups(rows.length/GI_SCENE_SURFACE_TASK_WORDS);pass.end();
        }
      }
      const finish=command.beginComputePass({label:"GI actual cell representative dispatch"},326);
      finish.setPipeline(this.finalize);finish.setBindGroup(0,this.device.createBindGroup({layout:this.finalize.getBindGroupLayout(0),entries:[entry(0,this.receipt),entry(1,this.args)]}));
      finish.dispatchWorkgroups(1);finish.end();this.sampleRevision++;
      const version={query,plan,lease,key,addressEpoch:query.addressEpoch,revision:sourceRevision};
      this.version=version;
      const revoke=()=>{if(this.version===version)this.version=null;};
      command.observeSubmission({submitted:fence=>{void fence.catch(revoke);},aborted:revoke,failed:revoke});
    }
    // Current unsupported geometry is not inferred from the existence of the
    // static grid. No valid current risk publication means no clear segment.
    command.clearBuffer(this.grid,8*4,8);
    command.clearBuffer(this.grid,(GI_WORLD_CARD_GRID_COVERAGE_OFFSET+this.sourceCapacity)*4,G.unknownWords*4);
    if(risk&&risk.commandId===command.id&&risk.lease===lease&&risk.size>=80&&risk.size<=risk.buffer.size&&
       (risk.size-16)%64===0&&risk.size<=this.device.limits.maxStorageBufferBindingSize){
      const count=(risk.size-16)/64;
      if(count>0&&count<=65536&&(count&(count-1))===0){
        const group=this.device.createBindGroup({layout:this.mark.getBindGroupLayout(0),entries:[
          {binding:0,resource:{buffer:this.grid}},
          {binding:1,resource:{buffer:risk.buffer,size:risk.size}},
          {binding:2,resource:{buffer:source.sourceSnapshot}},
          {binding:3,resource:{buffer:query.topLevelCandidates.transforms}}
        ]});
        const pass=command.beginComputePass({label:"GI actual uncovered world geometry mask"},326);
        pass.setPipeline(this.mark);pass.setBindGroup(0,group);pass.dispatchWorkgroups(Math.ceil(count/64));pass.end();
      }
    }
    const publication={buffer:this.grid,size:this.grid.size,lease,commandId:command.id,sources:source.sourceSnapshot,
      surfaceSamples:{samples:this.samples,cellIds:this.sampleCellIds,args:this.args,receipt:this.receipt,capacity:SAMPLE_CAPACITY,staticRevision:this.sampleRevision}};
    this.lastCommand=command;this.lastPublication=publication;
    const revokePublication=()=>{if(this.lastPublication===publication){this.lastCommand=null;this.lastPublication=null;}};
    command.observeSubmission({submitted:fence=>{void fence.catch(revokePublication);},aborted:revokePublication,failed:revokePublication});
    this.observe(command);query.observe(command);
    return publication;
  }
}

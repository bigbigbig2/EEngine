import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationQueue,PipelineCompilationPriority } from "../../gpu/PipelineCompilationQueue.js";

// Startup-only physical completion evidence. Each source is the same-frame
// ordinary product, before history can turn unresolved work into a value.
// One small readback on the existing submission fence, never CPU->GPU.
type Kind = "local-direct" | "sun-raw";
type Entry={pipeline?:GPUComputePipeline;ready:Promise<void>};
const pipelines = new WeakMap<GPUDevice,Map<Kind,Entry>>();
function prepare(device:GPUDevice,kind:Kind):Entry {
  let map=pipelines.get(device);
  if(!map){map=new Map();pipelines.set(device,map);}
  const prior=map.get(kind);if(prior)return prior;
  const local=kind==="local-direct";
  const code=local?`
@group(0) @binding(0) var source:texture_2d<f32>;
@group(0) @binding(1) var<storage,read_write> pending:atomic<u32>;
var<workgroup> wgPending:atomic<u32>;
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lane:u32){
  if lane==0u{atomicStore(&wgPending,0u);}workgroupBarrier();
  if all(id.xy<textureDimensions(source,0)) {
    if !(textureLoad(source,vec2i(id.xy),0).a>=0.0){atomicStore(&wgPending,1u);}
  }
  workgroupBarrier();if lane==0u&&atomicLoad(&wgPending)!=0u{atomicStore(&pending,1u);}
}`:`
@group(0) @binding(0) var<storage,read> source:array<u32>;
@group(0) @binding(1) var<storage,read_write> pending:atomic<u32>;
var<workgroup> wgPending:atomic<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u,@builtin(num_workgroups) dims:vec3u,@builtin(local_invocation_index) lane:u32){
  if lane==0u{atomicStore(&wgPending,0u);}workgroupBarrier();
  let index=id.y*dims.x*64u+id.x;
  if index<arrayLength(&source) {
    if (source[index]&0x80000000u)!=0u{atomicStore(&wgPending,1u);}
  }
  workgroupBarrier();if lane==0u&&atomicLoad(&wgPending)!=0u{atomicStore(&pending,1u);}
}`;
  const result:Entry={ready:Promise.resolve()};
  result.ready=PipelineCompilationQueue.forDevice(device).run(()=>device.createComputePipelineAsync({label:"Startup physical "+kind,layout:"auto",
    compute:{module:device.createShaderModule({code}),entryPoint:"main"}}),"Startup physical "+kind,PipelineCompilationPriority.Background).then(p=>{result.pipeline=p;});
  map.set(kind,result);return result;
}

export async function prepareStartupGeometryQualification(device:GPUDevice):Promise<void>{
  await Promise.all([prepare(device,"local-direct").ready,prepare(device,"sun-raw").ready]);
}
function qualify(command:GPUCommandContext,kind:Kind,source:GPUBindingResource,x:number,y:number):Promise<boolean>{
  const device=command.device;
  const entry=prepare(device,kind);const p=entry.pipeline;
  if(!p){void entry.ready.catch(()=>undefined);return Promise.resolve(false);}
  const counter=device.createBuffer({label:"Startup pending bit",size:4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST});
  const staging=device.createBuffer({label:"Startup pending readback",size:4,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  const cleanup=()=>{counter.destroy();staging.destroy();};
  command.clearBuffer(counter);
  const bg=device.createBindGroup({layout:p.getBindGroupLayout(0),entries:[{binding:0,resource:source},{binding:1,resource:{buffer:counter}}]});
  const pass=command.gpu_encoder.beginComputePass({label:"Actual "+kind+" startup qualification"});
  pass.setPipeline(p);pass.setBindGroup(0,bg);pass.dispatchWorkgroups(x,y);pass.end();
  command.copyBufferToBuffer(counter,0,staging,0,4);
  return new Promise<boolean>(resolve=>{
    command.observeSubmission({
      submitted:fence=>{void fence.then(async()=>{
        try{await staging.mapAsync(GPUMapMode.READ);const ok=new Uint32Array(staging.getMappedRange())[0]===0;staging.unmap();resolve(ok);}
        catch{resolve(false);}finally{cleanup();}
      },()=>{cleanup();resolve(false);});},
      aborted:()=>{cleanup();resolve(false);},
      failed:()=>{cleanup();resolve(false);}
    });
  });
}
export function qualifyLocalDirect(command:GPUCommandContext,source:GPUTexture):Promise<boolean>{
  return qualify(command,"local-direct",source.createView(),Math.ceil(source.width/8),Math.ceil(source.height/8));
}
export function qualifySunRaw(command:GPUCommandContext,source:GPUBuffer,pixels:number):Promise<boolean>{
  const groups=Math.ceil(pixels/64),x=Math.min(groups,command.device.limits.maxComputeWorkgroupsPerDimension);
  return qualify(command,"sun-raw",{buffer:source,size:pixels*4},x,Math.ceil(groups/x));
}

/** Read only the true current producer's pending bit on its existing fence.
 * No CPU control of the emitting frame and no dispatch/readback in steady frames. */
export function qualifyNativeOit(command:GPUCommandContext,source:GPUBuffer,pixels:number):Promise<boolean>{
  const legacyWords=4*pixels;const headerWords=Math.ceil((legacyWords+4+pixels+Math.ceil(pixels/32))/4)*4;
  if(source.size<headerWords*4)return Promise.resolve(false);
  const staging=command.device.createBuffer({label:"Startup exact transparent fragment pending",size:4,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  command.copyBufferToBuffer(source,(legacyWords+1)*4,staging,0,4);
  return new Promise<boolean>(resolve=>{
    const cleanup=()=>staging.destroy();
    command.observeSubmission({submitted:fence=>{void fence.then(async()=>{
      try{await staging.mapAsync(GPUMapMode.READ);const ok=new Uint32Array(staging.getMappedRange())[0]===0;staging.unmap();resolve(ok);}catch{resolve(false);}finally{cleanup();}
    },()=>{cleanup();resolve(false);});},aborted:()=>{cleanup();resolve(false);},failed:()=>{cleanup();resolve(false);}});
  });
}

/** Same already submitted command, a true owner-produced pending counter. */
export function qualifyCounterZero(command:GPUCommandContext,source:GPUBuffer,offset=0):Promise<boolean>{
  if(offset<0||offset+4>source.size)return Promise.resolve(false);
  const staging=command.device.createBuffer({label:"Startup actual pending count",size:4,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  command.copyBufferToBuffer(source,offset,staging,0,4);
  return new Promise<boolean>(resolve=>{
    const cleanup=()=>staging.destroy();
    command.observeSubmission({submitted:fence=>{void fence.then(async()=>{
      try{await staging.mapAsync(GPUMapMode.READ);const ok=new Uint32Array(staging.getMappedRange())[0]===0;staging.unmap();resolve(ok);}catch{resolve(false);}finally{cleanup();}
    },()=>{cleanup();resolve(false);});},aborted:()=>{cleanup();resolve(false);},failed:()=>{cleanup();resolve(false);}});
  });
}

/** Reads multiple u32 counter slices from the same command on its existing
 * submission fence with zero same-frame GPU->CPU->GPU synchronization. */
export function readQualifiedCounterSlices(
  command: GPUCommandContext,
  label: string,
  slices: readonly Readonly<{ source: GPUBuffer; offset: number; wordCount: number }>[]
): Promise<Uint32Array | null> {
  if (command.closed || slices.length === 0) {
    return Promise.resolve(null);
  }
  let totalWords = 0;
  for (const slice of slices) {
    const byteLength = slice.wordCount * 4;
    if (
      !Number.isSafeInteger(slice.offset) ||
      slice.offset < 0 ||
      (slice.offset & 3) !== 0 ||
      !Number.isSafeInteger(slice.wordCount) ||
      slice.wordCount <= 0 ||
      slice.offset + byteLength > slice.source.size
    ) {
      return Promise.resolve(null);
    }
    totalWords += slice.wordCount;
  }
  const staging = command.device.createBuffer({
    label,
    size: totalWords * 4,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  let dstByteOffset = 0;
  for (const slice of slices) {
    const byteLength = slice.wordCount * 4;
    command.copyBufferToBuffer(slice.source, slice.offset, staging, dstByteOffset, byteLength);
    dstByteOffset += byteLength;
  }
  return new Promise<Uint32Array | null>((resolve) => {
    const cleanup = (): void => {
      staging.destroy();
    };
    command.observeSubmission({
      submitted: (fence) => {
        void fence.then(
          async () => {
            try {
              await staging.mapAsync(GPUMapMode.READ);
              const out = new Uint32Array(staging.getMappedRange().slice(0));
              staging.unmap();
              resolve(out);
            } catch {
              resolve(null);
            } finally {
              cleanup();
            }
          },
          () => {
            cleanup();
            resolve(null);
          }
        );
      },
      aborted: () => {
        cleanup();
        resolve(null);
      },
      failed: () => {
        cleanup();
        resolve(null);
      }
    });
  });
}
